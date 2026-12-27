import { createHash, randomUUID, type Hash } from 'node:crypto'
import type {
  SessionHistoryPage,
  SessionHistoryPageRequest
} from '../../../shared/sessionHistoryTypes'
import { manifestStatEquals, statManifestFile, type ManifestStatStamp } from './manifest-cache'
import { digestSessionEventLogPrefix, iterateSessionEventLogRecords } from './session-event-log'
import type { PhiSessionManifest, StoredSessionEvent } from './session-store'

const MIN_EVENTS = 100
const MAX_INDEXED_EVENTS = 250_000
const MAX_INDEX_ID_COST = 48 * 1024 * 1024
const PREFIX_ID_BYTES = 1 << 20
const MAX_HISTORY_INDEX_COST = 8 * 1024 * 1024
const MAX_HISTORY_INDEX_ENTRIES = 16
// One selected snapshot owns a mutable Bloom/hash copy. Include that copy in
// the retained-index estimate; the temporary exact validation set is separate.
const ACTIVE_INDEX_RESERVE = PREFIX_ID_BYTES + 512
const MAX_PAGE_EVENTS = 200
const MAX_PAGE_TURNS = 20
const MAX_PAGE_BYTES = 1024 * 1024
const FILE_EVENTS = new Set(['files_presented', 'workspace_changes'])
const TEXT_EVENTS = new Set(['assistant_message_finalized', 'assistant_thinking_completed'])
const NOTICE_EVENTS = new Set([
  'context_compacted',
  'context_shaken',
  'context_compaction_failed',
  'context_maintenance_notice',
  'model_fallback',
  'model_selection_migrated',
  'mcp_servers_skipped',
  'remote_skill_sync_failed'
])
const APPROVAL_DECISIONS = new Set(['approval_approved', 'approval_denied', 'approval_cancelled'])

type Range = { start: number; end: number; count: number }
type PageRange = Range & { turns: number }
type Turn = Range & {
  runId: string
  started: boolean
  completed: boolean
  tools: Set<string>
  approvals: Set<string>
  agents: Set<string>
}
type HistoryIdentity = Pick<SessionHistoryPageRequest, 'path' | 'sessionGeneration'>

/** Only the canonical switch's Phi-only authority is eligible. A runtime alias,
 * recovery diagnostic or remote attachment must use the original full protocol. */
function canonicalPageSession(manifest: PhiSessionManifest): boolean {
  return (
    manifest.messageCount >= MIN_EVENTS &&
    manifest.messageCount <= MAX_INDEXED_EVENTS &&
    !manifest.runtimeSessionPath &&
    !manifest.runtimeRef &&
    !manifest.remoteRuntime &&
    !manifest.runtimeRecoveryError &&
    manifest.projectLocation?.kind !== 'ssh' &&
    manifest.kernelRuntimeRef?.host.kind !== 'ssh' &&
    !manifest.openAgentExecutions?.length
  )
}

export function canPageSessionHistory(manifest: PhiSessionManifest): boolean {
  return (
    canonicalPageSession(manifest) &&
    !manifest.currentRunId &&
    (manifest.status === 'idle' || manifest.status === 'completed_unread')
  )
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
}

type IdNamespace = 'event' | 'run' | 'chat' | 'approval'
type IdRegistry = { add(namespace: IdNamespace, value: string): boolean }
const ID_NAMESPACES: readonly IdNamespace[] = ['event', 'run', 'chat', 'approval']
const ID_NAMESPACE_SEED: Record<IdNamespace, number> = { event: 1, run: 2, chat: 3, approval: 4 }

/** A fixed-size conservative membership witness for a frozen prefix and its
 * observed new turns. Collisions cause a safe full fallback, never acceptance
 * of an old identity. The exact set is needed only during initial validation. */
class PrefixIds implements IdRegistry {
  constructor(private readonly bits = new Uint8Array(PREFIX_ID_BYTES)) {}

  copy(): PrefixIds {
    return new PrefixIds(this.bits.slice())
  }

  add(namespace: IdNamespace, value: string): boolean {
    const seed = ID_NAMESPACE_SEED[namespace]
    let first = 0x811c9dc5 ^ seed
    let step = 0x9e3779b9 ^ seed
    for (let index = 0; index < value.length; index += 1) {
      const unit = value.charCodeAt(index)
      first = Math.imul(first ^ unit, 0x01000193)
      step = Math.imul(step ^ unit, 0x5bd1e995)
    }
    step |= 1
    const mask = this.bits.length * 8 - 1
    let alreadyPossible = true
    for (let index = 0; index < 4; index += 1) {
      const position = (first + Math.imul(step, index)) & mask
      const offset = position >>> 3
      const bit = 1 << (position & 7)
      const previous = this.bits[offset]
      if ((previous & bit) === 0) alreadyPossible = false
      this.bits[offset] = previous | bit
    }
    return !alreadyPossible
  }
}

/** Bound even temporary validation indexes; estimates are conservative, not RSS. */
class HistoryIdIndex implements IdRegistry {
  private readonly ids: Record<IdNamespace, Set<string>> = {
    event: new Set(),
    run: new Set(),
    chat: new Set(),
    approval: new Set()
  }
  private cost = 0

  add(namespace: IdNamespace, value: string): boolean {
    const ids = this.ids[namespace]
    const cost = 96 + (namespace.length + 1 + value.length) * 2
    if (ids.has(value) || this.cost + cost > MAX_INDEX_ID_COST) return false
    ids.add(value)
    this.cost += cost
    return true
  }

  witness(): PrefixIds {
    const witness = new PrefixIds()
    for (const namespace of ID_NAMESPACES) {
      for (const value of this.ids[namespace]) witness.add(namespace, value)
    }
    return witness
  }
}

/** Only independently projectable complete turns may be paged. Unknown events,
 * retries, cross-run updates, agent/shell jobs and unresolved requests fall back
 * to the complete reader. */
function acceptToolEvent(event: StoredSessionEvent, turn: Turn, ids: IdRegistry): boolean {
  if (!validId(event.toolCallId)) return false
  if (event.type === 'tool_call_completed') return turn.tools.delete(event.toolCallId)
  if (!ids.add('chat', event.toolCallId) || !ids.add('chat', `ui-blocks-${event.toolCallId}`))
    return false
  turn.tools.add(event.toolCallId)
  return true
}

function acceptApprovalEvent(event: StoredSessionEvent, turn: Turn, ids: IdRegistry): boolean {
  // Reserve decision IDs as well: a malformed decision can render independently.
  if (!validId(event.approvalId) || !ids.add('chat', event.eventId)) return false
  if (APPROVAL_DECISIONS.has(event.type)) return turn.approvals.delete(event.approvalId)
  if (!ids.add('approval', event.approvalId)) return false
  turn.approvals.add(event.approvalId)
  return true
}

function acceptAgentEvent(event: StoredSessionEvent, turn: Turn, ids: IdRegistry): boolean {
  if (!validId(event.toolCallId)) return false
  if (event.type === 'agent_execution_started') {
    if (!ids.add('chat', event.toolCallId)) return false
    turn.agents.add(event.toolCallId)
    return true
  }
  if (event.type === 'agent_execution_step' || event.type === 'agent_execution_steered') {
    return turn.agents.has(event.toolCallId)
  }
  if (event.type === 'agent_execution_completed') {
    return turn.agents.delete(event.toolCallId)
  }
  return false
}

function acceptTurnContent(event: StoredSessionEvent, turn: Turn, ids: IdRegistry): boolean {
  if (TEXT_EVENTS.has(event.type))
    return typeof event.content === 'string' && ids.add('chat', event.eventId)
  if (NOTICE_EVENTS.has(event.type)) return ids.add('chat', event.eventId)
  if (event.type === 'tool_call_started' || event.type === 'tool_call_completed')
    return acceptToolEvent(event, turn, ids)
  if (
    event.type === 'agent_execution_started' ||
    event.type === 'agent_execution_step' ||
    event.type === 'agent_execution_steered' ||
    event.type === 'agent_execution_completed'
  ) {
    return acceptAgentEvent(event, turn, ids)
  }
  if (event.type === 'approval_requested' || APPROVAL_DECISIONS.has(event.type))
    return acceptApprovalEvent(event, turn, ids)
  if (event.type === 'run_dequeued') return ids.add('chat', `run-${event.eventId}`)
  if (
    event.type !== 'run_completed' &&
    event.type !== 'run_failed' &&
    event.type !== 'run_interrupted'
  ) {
    return false
  }
  if (event.type === 'run_failed' && !ids.add('chat', event.eventId)) return false
  if (event.type === 'run_interrupted' && !ids.add('chat', `interrupted-${event.eventId}`)) {
    return false
  }
  turn.completed = true
  return (
    turn.tools.size === 0 &&
    turn.approvals.size === 0 &&
    turn.agents.size === 0 &&
    ids.add('chat', `run-${event.eventId}`)
  )
}

function acceptTurnEvent(event: StoredSessionEvent, turn: Turn, ids: IdRegistry): boolean {
  if (event.runId !== turn.runId) return false
  // Local workspace capture occurs after the terminal run event. Receipts refer
  // to this run and have stable event IDs, so retain them in the same page.
  if (turn.started && FILE_EVENTS.has(event.type)) {
    return Array.isArray(event.files) && ids.add('chat', event.eventId)
  }
  if (turn.completed) return false
  if (event.type === 'run_started') {
    if (turn.started || (Array.isArray(event.researchPauses) && event.researchPauses.length > 0))
      return false
    turn.started = true
    return ids.add('chat', `run-${event.eventId}`)
  }
  return turn.started && acceptTurnContent(event, turn, ids)
}

function appendTurn(pages: PageRange[], turn: Turn): void {
  const page = pages[pages.length - 1]
  if (
    !page ||
    page.turns >= MAX_PAGE_TURNS ||
    page.count + turn.count > MAX_PAGE_EVENTS ||
    turn.end - page.start > MAX_PAGE_BYTES
  ) {
    pages.push({ start: turn.start, end: turn.end, count: turn.count, turns: 1 })
  } else {
    page.end = turn.end
    page.count += turn.count
    page.turns += 1
  }
}

function validHistoryEvent(
  event: StoredSessionEvent,
  sessionId: string,
  previousTimestamp: string
): event is StoredSessionEvent & { runId: string } {
  return (
    !!event &&
    event.sessionId === sessionId &&
    validId(event.eventId) &&
    validId(event.runId) &&
    typeof event.createdAt === 'string' &&
    Number.isFinite(Date.parse(event.createdAt)) &&
    previousTimestamp.localeCompare(event.createdAt) <= 0
  )
}

function startTurn(
  event: StoredSessionEvent & { runId: string },
  start: number,
  end: number,
  ids: IdRegistry
): Turn | null {
  if (
    event.type !== 'user_message' ||
    typeof event.content !== 'string' ||
    !ids.add('run', event.runId) ||
    !ids.add('chat', event.eventId)
  )
    return null
  return {
    start,
    end,
    count: 1,
    runId: event.runId,
    started: false,
    completed: false,
    tools: new Set(),
    approvals: new Set(),
    agents: new Set()
  }
}

type HistoryIndex = {
  readonly pages: readonly Readonly<PageRange>[]
  readonly ids: PrefixIds
  readonly digest: Hash
  readonly lastTimestamp: string
}

type CachedHistoryIndex = {
  readonly sessionId: string
  readonly stamp: ManifestStatStamp
  readonly messageCount: number
  readonly index: HistoryIndex | null
  readonly cost: number
}

// An index is never authoritative merely because it is cached: its complete
// filesystem identity and manifest event count must still match. Negative
// entries only shortcut deterministic semantic failures, not failed reads.
const historyIndices = new Map<string, CachedHistoryIndex>()
let historyIndexCost = 0

function forgetHistoryIndex(file: string): void {
  const previous = historyIndices.get(file)
  if (!previous) return
  historyIndexCost -= previous.cost
  historyIndices.delete(file)
}

function cachedHistoryIndex(
  file: string,
  sessionId: string,
  messageCount: number,
  stamp: ManifestStatStamp
): CachedHistoryIndex | undefined {
  const entry = historyIndices.get(file)
  if (!entry) return undefined
  if (
    entry.sessionId !== sessionId ||
    entry.messageCount !== messageCount ||
    !manifestStatEquals(entry.stamp, stamp)
  ) {
    forgetHistoryIndex(file)
    return undefined
  }
  historyIndices.delete(file)
  historyIndices.set(file, entry)
  return entry
}

function estimatedHistoryIndexCost(
  file: string,
  sessionId: string,
  index: HistoryIndex | null
): number {
  return (
    512 +
    2 * (file.length + sessionId.length) +
    (index ? PREFIX_ID_BYTES + 128 * index.pages.length + 512 : 0)
  )
}

function rememberHistoryIndex(
  file: string,
  sessionId: string,
  messageCount: number,
  stamp: ManifestStatStamp,
  index: HistoryIndex | null
): void {
  forgetHistoryIndex(file)
  const cost = estimatedHistoryIndexCost(file, sessionId, index)
  if (cost + ACTIVE_INDEX_RESERVE > MAX_HISTORY_INDEX_COST) return
  historyIndices.set(file, { sessionId, messageCount, stamp, index, cost })
  historyIndexCost += cost
  while (
    historyIndices.size > MAX_HISTORY_INDEX_ENTRIES ||
    historyIndexCost + ACTIVE_INDEX_RESERVE > MAX_HISTORY_INDEX_COST
  ) {
    const oldest = historyIndices.keys().next().value
    if (oldest === undefined) break
    forgetHistoryIndex(oldest)
  }
}

/** Store only the page ranges, never the event bodies. Validate the complete
 * log once; pages then read by byte range without parsing unrelated history. */
function indexHistory(path: string, sessionId: string, expectedCount: number): HistoryIndex | null {
  const ids = new HistoryIdIndex()
  const hash = createHash('sha256')
  let count = 0
  const pages: PageRange[] = []
  let previousTimestamp = ''
  let turn: Turn | undefined
  for (const { event, start, end } of iterateSessionEventLogRecords(
    path,
    sessionId,
    undefined,
    (bytes) => hash.update(bytes)
  )) {
    if (
      !validHistoryEvent(event, sessionId, previousTimestamp) ||
      !ids.add('event', event.eventId) ||
      ++count > expectedCount
    )
      return null
    previousTimestamp = event.createdAt
    if (!turn || event.type === 'user_message') {
      if (turn && !turn.completed) return null
      if (turn) appendTurn(pages, turn)
      const next = startTurn(event, start, end, ids)
      if (!next) return null
      turn = next
      continue
    }
    if (!acceptTurnEvent(event, turn, ids)) return null
    turn.count += 1
    turn.end = end
  }
  if (!turn?.completed) return null
  appendTurn(pages, turn)
  if (count !== expectedCount || pages.length <= 1) return null
  return { pages, ids: ids.witness(), digest: hash, lastTimestamp: previousTimestamp }
}

interface HistorySnapshot {
  identity: HistoryIdentity
  sessionId: string
  file: string
  stamp: ManifestStatStamp
  verifiedDigestStamp: ManifestStatStamp
  digest: Hash
  version: string
  pages: readonly Readonly<PageRange>[]
  messageCount: number
  ids: PrefixIds
  lastTimestamp: string
  tail?: Turn
}

interface HistoryAppendWitness {
  file: string
  before: ManifestStatStamp | undefined
  after: ManifestStatStamp
  event: StoredSessionEvent
  line: string
  separator: string
}

type HistoryObservation = {
  file: string
  append(witness: HistoryAppendWitness): void
  invalidate(): void
}

let historyObservation: HistoryObservation | undefined

/** Called only after the app's actual append and stat validation; a single
 * selected snapshot observes writes, never a global journal of conversations. */
export function notifySessionHistoryAppend(witness: HistoryAppendWitness): void {
  forgetHistoryIndex(witness.file)
  if (historyObservation?.file === witness.file) historyObservation.append(witness)
}

export function invalidateSessionHistoryFile(file: string): void {
  forgetHistoryIndex(file)
  if (historyObservation?.file === file) historyObservation.invalidate()
}

function snapshotMatchesManifest(
  snapshot: HistorySnapshot,
  manifest: PhiSessionManifest,
  busy: boolean
): boolean {
  if (!canonicalPageSession(manifest) || manifest.messageCount !== snapshot.messageCount)
    return false
  const tail = snapshot.tail
  if (!busy && canPageSessionHistory(manifest)) return !tail || tail.completed
  if (!tail) return false
  if (manifest.currentRunId) {
    return (
      tail.started &&
      !tail.completed &&
      manifest.currentRunId === tail.runId &&
      (manifest.status === 'queued' ||
        manifest.status === 'running' ||
        manifest.status === 'needs_approval' ||
        manifest.status === 'needs_input')
    )
  }
  // A queued prompt before run_started and a completed run awaiting cleanup
  // are admitted only if its actual persisted new turn has been witnessed.
  return busy && canPageSessionHistory(manifest) && (!tail.started || tail.completed)
}

/** One bounded snapshot belongs to the selected session, so navigation cannot
 * pin arbitrary histories. Opaque cursor indices are not filesystem offsets. */
export class SessionHistoryPager {
  private snapshot?: HistorySnapshot
  private observation?: HistoryObservation

  clear(): void {
    this.snapshot = undefined
    if (historyObservation === this.observation) historyObservation = undefined
    this.observation = undefined
  }

  private observeAppend({
    file,
    before,
    after,
    event,
    line,
    separator
  }: HistoryAppendWitness): void {
    const snapshot = this.snapshot
    if (!snapshot || snapshot.file !== file) return
    try {
      if (
        !before ||
        separator ||
        !manifestStatEquals(snapshot.stamp, before) ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        after.size > BigInt(Number.MAX_SAFE_INTEGER) ||
        after.size !== before.size + BigInt(Buffer.byteLength(line)) ||
        !validHistoryEvent(event, snapshot.sessionId, snapshot.lastTimestamp) ||
        snapshot.messageCount >= MAX_INDEXED_EVENTS ||
        !snapshot.ids.add('event', event.eventId)
      ) {
        this.clear()
        return
      }
      const tail = snapshot.tail
      if (!tail || event.type === 'user_message') {
        if (tail && !tail.completed) return this.clear()
        const next = startTurn(event, Number(before.size), Number(after.size), snapshot.ids)
        if (!next) return this.clear()
        snapshot.tail = next
      } else if (!acceptTurnEvent(event, tail, snapshot.ids)) {
        return this.clear()
      }
      // The exact bytes, including whitespace/UTF-8, are part of the witness.
      // Advance only after the caller's successful file write and stat checks.
      snapshot.digest.update(line, 'utf-8')
      snapshot.stamp = after
      snapshot.messageCount += 1
      snapshot.lastTimestamp = event.createdAt
    } catch {
      // A history optimization must not block the actual append.
      this.clear()
    }
  }

  begin(
    identity: HistoryIdentity,
    manifest: PhiSessionManifest,
    file: string
  ): SessionHistoryPage | null {
    this.clear()
    if (!canPageSessionHistory(manifest)) return null
    try {
      const stamp = statManifestFile(file)
      const cached = cachedHistoryIndex(file, manifest.sessionId, manifest.messageCount, stamp)
      const index = cached
        ? cached.index
        : indexHistory(file, manifest.sessionId, manifest.messageCount)
      if (!manifestStatEquals(stamp, statManifestFile(file))) {
        forgetHistoryIndex(file)
        return null
      }
      if (!index) {
        if (!cached)
          rememberHistoryIndex(file, manifest.sessionId, manifest.messageCount, stamp, null)
        return null
      }
      if (
        estimatedHistoryIndexCost(file, manifest.sessionId, index) + ACTIVE_INDEX_RESERVE >
        MAX_HISTORY_INDEX_COST
      ) {
        rememberHistoryIndex(file, manifest.sessionId, manifest.messageCount, stamp, null)
        return null
      }
      this.snapshot = {
        identity,
        sessionId: manifest.sessionId,
        file,
        stamp,
        verifiedDigestStamp: stamp,
        version: randomUUID(),
        pages: index.pages,
        ids: index.ids.copy(),
        digest: index.digest.copy(),
        lastTimestamp: index.lastTimestamp,
        messageCount: manifest.messageCount
      }
      const first = this.read(index.pages.length - 1)
      if (first) {
        if (!cached)
          rememberHistoryIndex(file, manifest.sessionId, manifest.messageCount, stamp, index)
        historyObservation?.invalidate()
        this.observation = {
          file,
          append: (witness) => this.observeAppend(witness),
          invalidate: () => this.clear()
        }
        historyObservation = this.observation
      }
      return first
    } catch {
      // Do not mask history damage; the old full reader is authoritative.
      forgetHistoryIndex(file)
      this.clear()
      return null
    }
  }

  page(
    request: SessionHistoryPageRequest,
    manifest: PhiSessionManifest,
    busy = false
  ): SessionHistoryPage | null {
    const snapshot = this.snapshot
    if (
      !snapshot ||
      request.version !== snapshot.version ||
      request.path !== snapshot.identity.path ||
      request.sessionGeneration !== snapshot.identity.sessionGeneration ||
      manifest.sessionId !== snapshot.sessionId ||
      !snapshotMatchesManifest(snapshot, manifest, busy)
    )
      return null
    const index = Number(request.before)
    if (
      !Number.isSafeInteger(index) ||
      String(index) !== request.before ||
      index < 0 ||
      index >= snapshot.pages.length - 1
    ) {
      return null
    }
    try {
      return this.read(index)
    } catch {
      forgetHistoryIndex(snapshot.file)
      this.clear()
      return null
    }
  }

  private read(index: number): SessionHistoryPage | null {
    const snapshot = this.snapshot
    if (!snapshot) return null
    if (!manifestStatEquals(snapshot.stamp, statManifestFile(snapshot.file))) {
      forgetHistoryIndex(snapshot.file)
      this.clear()
      return null
    }
    const range = snapshot.pages[index]
    const fileRange = { start: BigInt(range.start), end: BigInt(range.end) }
    let expectedRangeDigest: string | undefined
    if (!manifestStatEquals(snapshot.verifiedDigestStamp, snapshot.stamp)) {
      // An append may race an external same-length overwrite. Recheck the
      // entire witnessed byte sequence once per changed stamp before serving
      // any old page; use a streaming hash, never a full JSON parse.
      const witnessed = digestSessionEventLogPrefix(snapshot.file, snapshot.stamp.size, fileRange)
      if (
        witnessed.digest !== snapshot.digest.copy().digest('hex') ||
        !manifestStatEquals(snapshot.stamp, statManifestFile(snapshot.file))
      ) {
        forgetHistoryIndex(snapshot.file)
        this.clear()
        return null
      }
      expectedRangeDigest = witnessed.rangeDigest
      snapshot.verifiedDigestStamp = snapshot.stamp
    }
    const rangeHash = expectedRangeDigest ? createHash('sha256') : undefined
    const messages = Array.from(
      iterateSessionEventLogRecords(
        snapshot.file,
        snapshot.sessionId,
        fileRange,
        rangeHash ? (bytes) => rangeHash.update(bytes) : undefined
      ),
      ({ event }) => ({ ...event, preferPhiTimeline: true, source: 'phi' })
    )
    if (
      messages.length !== range.count ||
      (rangeHash && rangeHash.digest('hex') !== expectedRangeDigest) ||
      !manifestStatEquals(snapshot.stamp, statManifestFile(snapshot.file))
    ) {
      forgetHistoryIndex(snapshot.file)
      this.clear()
      return null
    }
    return {
      messages,
      historyPage: { version: snapshot.version, before: index > 0 ? String(index - 1) : null }
    }
  }
}
