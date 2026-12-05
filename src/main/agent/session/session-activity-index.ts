import { appendFileSync } from 'node:fs'
import { manifestStatEquals, statManifestFile, type ManifestStatStamp } from './manifest-cache'
import type { StoredSessionEvent } from './session-store'
import { recoverSessionEventAppendBoundary } from './session-event-log'
import { invalidateSessionHistoryFile, notifySessionHistoryAppend } from './session-history-page'

const terminalRunTypes = ['run_completed', 'run_failed', 'run_interrupted'] as const
type TerminalRunType = (typeof terminalRunTypes)[number]
const TERMINAL_RUN_TYPES = new Set<string>(terminalRunTypes)

function isTerminalRunType(value: string): value is TerminalRunType {
  return TERMINAL_RUN_TYPES.has(value)
}

/** Home statistics need neither the content nor the tool output of a terminal run. */
export interface SessionActivityEvent {
  key: string
  type: TerminalRunType
  createdAt: string
  durationMs: number
}

// A conservative cache cost estimate, rather than a claim about V8 object sizes.
export const MAX_ACTIVITY_CACHE_COST = 48 * 1024 * 1024
export const MAX_ACTIVITY_PROJECTIONS = 512
const MAX_ACTIVITY_CHANGES = 1024
const MAX_ACTIVITY_CHANGE_COST = 1024 * 1024

function eventCost(event: SessionActivityEvent): number {
  if (typeof event.createdAt !== 'string') return MAX_ACTIVITY_CACHE_COST + 1
  return 192 + 2 * (event.key.length + event.type.length + event.createdAt.length)
}

export function sameActivityEvent(
  left: SessionActivityEvent | undefined,
  right: SessionActivityEvent | undefined
): boolean {
  return (
    left === right ||
    (!!left &&
      !!right &&
      left.createdAt === right.createdAt &&
      left.type === right.type &&
      left.durationMs === right.durationMs)
  )
}

const ACTIVITY_BLOCK_ROWS = 4096
interface ActivityBlock {
  /** Preserve the exact original values, including malformed legacy JSON values. */
  createdAt: string[]
  durationMs: Float64Array
  kinds: Uint8Array
}

/** Exact insertion-ordered winners with one dense slot per distinct key. The
 * key lives only in the Map; timestamps remain original values, while finite
 * duration and terminal kind occupy nine packed bytes per row. Event objects
 * are materialized only at the public get/iteration boundary. */
export class CompactActivityEvents {
  private readonly slots = new Map<string, number>()
  private readonly blocks: ActivityBlock[] = []

  get size(): number {
    return this.slots.size
  }

  private valueAt(key: string, slot: number): SessionActivityEvent {
    const block = this.blocks[Math.floor(slot / ACTIVITY_BLOCK_ROWS)]
    const offset = slot % ACTIVITY_BLOCK_ROWS
    return {
      key,
      type: terminalRunTypes[block.kinds[offset]],
      createdAt: block.createdAt[offset],
      durationMs: block.durationMs[offset]
    }
  }

  get(key: string): SessionActivityEvent | undefined {
    const slot = this.slots.get(key)
    return slot === undefined ? undefined : this.valueAt(key, slot)
  }

  *values(): IterableIterator<SessionActivityEvent> {
    for (const [key, slot] of this.slots) yield this.valueAt(key, slot)
  }

  private writableBlock(index: number, offset: number): ActivityBlock {
    const existing = this.blocks[index]
    if (existing && offset < existing.durationMs.length) return existing
    // A tiny session does not pay for a full block. Only the first block grows
    // geometrically; subsequent fixed blocks are allocated on demand.
    const size = existing
      ? Math.min(ACTIVITY_BLOCK_ROWS, existing.durationMs.length * 2)
      : index === 0
        ? 16
        : ACTIVITY_BLOCK_ROWS
    const next = {
      createdAt: existing?.createdAt ?? [],
      durationMs: new Float64Array(size),
      kinds: new Uint8Array(size)
    }
    if (existing) {
      next.durationMs.set(existing.durationMs)
      next.kinds.set(existing.kinds)
    }
    this.blocks[index] = next
    return next
  }

  set(event: SessionActivityEvent): void {
    const key = event.key
    let slot = this.slots.get(key)
    if (slot === undefined) {
      slot = this.slots.size
      this.slots.set(key, slot)
    }
    const offset = slot % ACTIVITY_BLOCK_ROWS
    const block = this.writableBlock(Math.floor(slot / ACTIVITY_BLOCK_ROWS), offset)
    block.createdAt[offset] = event.createdAt
    block.durationMs[offset] = event.durationMs
    block.kinds[offset] = event.type === 'run_completed' ? 0 : event.type === 'run_failed' ? 1 : 2
  }
}

/** Stable identity with lookup by run key; no caller holds a copy of the history. */
export class SessionActivityProjection implements Iterable<SessionActivityEvent> {
  readonly id = Symbol('activity-projection')
  private events = new CompactActivityEvents()
  private retained = false
  cost = 256;

  [Symbol.iterator](): IterableIterator<SessionActivityEvent> {
    return this.events.values()
  }

  get(key: string): SessionActivityEvent | undefined {
    return this.events.get(key)
  }

  setCacheRetained(retained: boolean): void {
    this.retained = retained
  }

  /** Home's overflow merge may consume its first, already evicted one-shot
   * projection. Never change a projection still owned by the activity cache. */
  takeUnretainedEvents(): CompactActivityEvents | undefined {
    if (this.retained) return undefined
    const events = this.events
    this.events = new CompactActivityEvents()
    this.cost = 256
    return events
  }

  record(event: StoredSessionEvent, reportChange = true): ActivityChange | undefined {
    if (!isTerminalRunType(event.type)) return undefined
    const key =
      typeof event.runId === 'string' ? event.runId : `${event.sessionId}:${event.eventId}`
    const previous = this.events.get(key)
    if (previous && !(previous.createdAt <= event.createdAt)) return undefined
    const duration = event.durationMs
    const next: SessionActivityEvent = {
      key,
      type: event.type,
      createdAt: event.createdAt,
      durationMs:
        typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0
    }
    if (sameActivityEvent(previous, next)) return undefined
    this.events.set(next)
    this.cost += eventCost(next) - (previous ? eventCost(previous) : 0)
    return reportChange ? { projectionId: this.id, key, previous } : undefined
  }
}

interface ActivityChange {
  projectionId: symbol
  key: string
  previous: SessionActivityEvent | undefined
}

interface ActivityEntry {
  stamp: ManifestStatStamp
  projection: SessionActivityProjection
}

// The timeline on disk is authoritative. Eviction only discards derived facts.
const activityIndex = new Map<string, ActivityEntry>()
let cacheCost = 0
// A bounded journal lets Home update the aggregate for changed run keys. Falling
// behind it causes an exact rebuild, never loss or truncation of history.
const changes: Array<ActivityChange & { cost: number }> = []
let changeCost = 0
let activityRevision = 0
// Normal appends must not retain an activity projection for every session.
const MAX_VERIFIED_APPEND_BOUNDARIES = 64
const verifiedAppendBoundaries = new Map<string, ManifestStatStamp>()

export function activityIndexRevision(): number {
  return activityRevision
}

export function activityChangesSince(revision: number): readonly ActivityChange[] | undefined {
  const count = activityRevision - revision
  if (count < 0 || count > changes.length) return undefined
  return changes.slice(changes.length - count)
}

function rememberChange(change: ActivityChange): void {
  activityRevision += 1
  const cost = 96 + 2 * change.key.length + (change.previous ? eventCost(change.previous) : 0)
  changes.push({ ...change, cost })
  changeCost += cost
  while (changes.length > MAX_ACTIVITY_CHANGES || changeCost > MAX_ACTIVITY_CHANGE_COST) {
    changeCost -= changes.shift()!.cost
  }
}

function dropProjection(path: string): void {
  const entry = activityIndex.get(path)
  if (!entry) return
  cacheCost -= entry.projection.cost
  entry.projection.setCacheRetained(false)
  activityIndex.delete(path)
}

function enforceCacheBudget(): void {
  while (cacheCost > MAX_ACTIVITY_CACHE_COST || activityIndex.size > MAX_ACTIVITY_PROJECTIONS) {
    const oldest = activityIndex.keys().next().value
    if (oldest === undefined) break
    dropProjection(oldest)
  }
}

function fileStamp(path: string): ManifestStatStamp | undefined {
  try {
    return statManifestFile(path)
  } catch {
    return undefined
  }
}

function freshActivity(
  path: string,
  stamp: ManifestStatStamp | undefined
): ActivityEntry | undefined {
  const cached = activityIndex.get(path)
  if (stamp && cached && manifestStatEquals(stamp, cached.stamp)) {
    activityIndex.delete(path)
    activityIndex.set(path, cached)
    return cached
  }
  dropProjection(path)
  return undefined
}

function hasVerifiedAppendBoundary(path: string, stamp: ManifestStatStamp): boolean {
  const verified = verifiedAppendBoundaries.get(path)
  return verified !== undefined && manifestStatEquals(stamp, verified)
}

function rememberVerifiedAppendBoundary(path: string, stamp: ManifestStatStamp): void {
  verifiedAppendBoundaries.delete(path)
  verifiedAppendBoundaries.set(path, stamp)
  if (verifiedAppendBoundaries.size > MAX_VERIFIED_APPEND_BOUNDARIES) {
    const oldest = verifiedAppendBoundaries.keys().next().value
    if (oldest !== undefined) verifiedAppendBoundaries.delete(oldest)
  }
}

function matchesAppendSize(
  before: ManifestStatStamp | undefined,
  after: ManifestStatStamp,
  bytes: number
): boolean {
  if (before && (after.ino !== before.ino || after.dev !== before.dev)) return false
  return after.size === (before?.size ?? 0n) + BigInt(bytes)
}

/** Cache only if the file is unchanged for the entire read. A different inode,
 * same-size rewrite, truncation or external append requires a fresh projection. */
export function readSessionActivityIndex(
  path: string,
  readEvents: () => Iterable<StoredSessionEvent>
): SessionActivityProjection {
  const before = fileStamp(path)
  const cached = freshActivity(path, before)
  if (cached) return cached.projection
  const projection = new SessionActivityProjection()
  for (const event of readEvents()) projection.record(event, false)
  const after = fileStamp(path)
  if (
    before &&
    after &&
    manifestStatEquals(before, after) &&
    projection.cost <= MAX_ACTIVITY_CACHE_COST
  ) {
    projection.setCacheRetained(true)
    activityIndex.set(path, { stamp: after, projection })
    cacheCost += projection.cost
    enforceCacheBudget()
  }
  return projection
}

/** When the in-process writer adds an event, update a warm projection without
 * re-reading historical messages; do not change the existing append durability. */
export function appendIndexedSessionEvent(path: string, event: StoredSessionEvent): void {
  let before = fileStamp(path)
  let cached = freshActivity(path, before)
  const boundary =
    before && !hasVerifiedAppendBoundary(path, before)
      ? recoverSessionEventAppendBoundary(path, before, event.sessionId)
      : { separator: '', repaired: false }
  if (boundary.repaired) {
    cached = undefined
    invalidateSessionActivityFile(path)
    before = fileStamp(path)
  }
  const line = `${boundary.separator}${JSON.stringify(event)}\n`
  appendFileSync(path, line, 'utf-8')

  const after = fileStamp(path)
  if (!after || !matchesAppendSize(before, after, Buffer.byteLength(line))) {
    invalidateSessionActivityFile(path)
    return
  }
  notifySessionHistoryAppend({
    file: path,
    before,
    after,
    event,
    line,
    separator: boundary.separator
  })
  if (cached) {
    const previousCost = cached.projection.cost
    const change = cached.projection.record(event)
    cacheCost += cached.projection.cost - previousCost
    if (change) rememberChange(change)
    cached.stamp = after
    enforceCacheBudget()
  }
  rememberVerifiedAppendBoundary(path, after)
}

export function retainSessionActivityFiles(paths: ReadonlySet<string>): void {
  for (const path of activityIndex.keys()) {
    if (!paths.has(path)) dropProjection(path)
  }
}

export function invalidateSessionActivityFile(path: string): void {
  dropProjection(path)
  verifiedAppendBoundaries.delete(path)
  invalidateSessionHistoryFile(path)
}
