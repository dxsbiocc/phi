import type {
  HomeActivityDay,
  HomeActivityPeriodSummary,
  HomeActivitySummary
} from '../../../shared/homeActivityTypes'
import {
  activityChangesSince,
  activityIndexRevision,
  CompactActivityEvents,
  MAX_ACTIVITY_CACHE_COST,
  MAX_ACTIVITY_PROJECTIONS,
  sameActivityEvent,
  SessionActivityProjection,
  type SessionActivityEvent
} from './session-activity-index'
import { listSessionDirIds } from './manifest-file'
import { getMessagesPath, getPhiSessionsDir, readSessionActivityEvents } from './session-store'
import { manifestStatEquals, statManifestFile, type ManifestStatStamp } from './manifest-cache'

const CALENDAR_DAYS = 53 * 7
const periodNames = ['week', 'month', 'year'] as const

type PeriodName = (typeof periodNames)[number]
interface PeriodState extends HomeActivityPeriodSummary {
  start: number
  dayCounts: Map<number, number>
}
interface ActivityAggregate {
  clockKey: string
  byDate: Map<number, HomeActivityDay>
  end: number
  periods: Record<PeriodName, PeriodState>
  safeInteger: boolean
  durationMs: number
}
interface ActivitySnapshot {
  aggregate: ActivityAggregate
  ids: symbol[]
  revision: number
  orderDependent: boolean
}
let snapshot: ActivitySnapshot | undefined

// Overflow histories cannot retain the entire run index. Keep only one complete
// aggregate for an unchanged ordered set of files, with a bounded stamp vector.
const MAX_OVERFLOW_STAMPS = 4096
const MAX_OVERFLOW_STAMP_COST = 2 * 1024 * 1024
type ActivityFileStamp = { path: string; stat: ManifestStatStamp }
let overflowSnapshot: { aggregate: ActivityAggregate; files: ActivityFileStamp[] } | undefined

function readActivityFileStamps(sessions: readonly string[]): ActivityFileStamp[] | undefined {
  if (sessions.length > MAX_OVERFLOW_STAMPS) return undefined
  const files: ActivityFileStamp[] = []
  let cost = 0
  for (const id of sessions) {
    const path = getMessagesPath(id)
    cost += 256 + path.length * 2
    if (cost > MAX_OVERFLOW_STAMP_COST) return undefined
    try {
      files.push({ path, stat: statManifestFile(path) })
    } catch {
      // Missing logs still mean empty history to the reader; they do not,
      // however, establish a stable witness (absent/present/absent is possible).
      return undefined
    }
  }
  return files
}

function sameActivityFiles(
  left: readonly ActivityFileStamp[],
  right: readonly ActivityFileStamp[]
): boolean {
  return (
    left.length === right.length &&
    left.every(({ path, stat }, index) => {
      const other = right[index]
      return path === other.path && manifestStatEquals(stat, other.stat)
    })
  )
}

function startOfLocalDay(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate())
}

function addDays(value: Date, days: number): Date {
  const next = new Date(value)
  next.setDate(next.getDate() + days)
  return next
}

function dateKey(value: Date): string {
  const year = value.getFullYear()
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// Local calendar identity, independent of the length of the day or UTC offset.
// For a valid Date, month * 32 + day is less than 512, so this is exact
// even across year boundaries (including negative years).
function dayIdentity(value: Date): number {
  return value.getFullYear() * 512 + value.getMonth() * 32 + value.getDate()
}

function blankPeriod(start: Date): PeriodState {
  return {
    start: start.getTime(),
    durationMs: 0,
    completedRuns: 0,
    totalRuns: 0,
    activeDays: 0,
    dayCounts: new Map()
  }
}

function emptyAggregate(today: Date, clockKey: string): ActivityAggregate {
  const end = addDays(today, 1)
  end.setMilliseconds(-1)
  const calendarStart = addDays(today, -(CALENDAR_DAYS - 1))
  const byDate = new Map<number, HomeActivityDay>()
  for (let dayIndex = 0; dayIndex < CALENDAR_DAYS; dayIndex += 1) {
    const day = addDays(calendarStart, dayIndex)
    byDate.set(dayIdentity(day), {
      date: dateKey(day),
      durationMs: 0,
      completedRuns: 0,
      totalRuns: 0
    })
  }
  return {
    clockKey,
    byDate,
    end: end.getTime(),
    periods: {
      week: blankPeriod(addDays(today, -((today.getDay() + 6) % 7))),
      month: blankPeriod(new Date(today.getFullYear(), today.getMonth(), 1)),
      year: blankPeriod(new Date(today.getFullYear(), 0, 1))
    },
    safeInteger: true,
    durationMs: 0
  }
}

function addCounts(
  counts: HomeActivityDay | PeriodState,
  event: SessionActivityEvent,
  direction: 1 | -1
): void {
  counts.totalRuns += direction
  if (event.type === 'run_completed') counts.completedRuns += direction
  counts.durationMs += direction * event.durationMs
}

function contribute(
  aggregate: ActivityAggregate,
  event: SessionActivityEvent,
  direction: 1 | -1
): void {
  const completedAt = new Date(event.createdAt)
  const timestamp = completedAt.getTime()
  if (!Number.isFinite(timestamp) || timestamp > aggregate.end) return
  const date = dayIdentity(completedAt)
  const day = aggregate.byDate.get(date)
  if (day) addCounts(day, event, direction)
  let relevant = !!day
  for (const name of periodNames) {
    const period = aggregate.periods[name]
    if (timestamp < period.start) continue
    addCounts(period, event, direction)
    const count = (period.dayCounts.get(date) ?? 0) + direction
    if (count > 0) period.dayCounts.set(date, count)
    else period.dayCounts.delete(date)
    period.activeDays = period.dayCounts.size
    relevant = true
  }
  if (!relevant) return
  aggregate.durationMs += direction * event.durationMs
  // Exact integer arithmetic permits subtract/add, regardless of the historical
  // order. Preserve the original summation for fractional/overflowing durations.
  aggregate.safeInteger &&=
    Number.isSafeInteger(event.durationMs) && Number.isSafeInteger(aggregate.durationMs)
}

/** Preserve the previous cross-session winner rule: latest timestamp, then last
 * session in registry order. Equal (or incomparable) dates can make order matter. */
function orderDependentPair(previous: SessionActivityEvent, event: SessionActivityEvent): boolean {
  if (sameActivityEvent(previous, event)) return false
  return (
    typeof previous.createdAt !== 'string' ||
    typeof event.createdAt !== 'string' ||
    previous.createdAt === event.createdAt
  )
}

interface MergedActivity {
  events: CompactActivityEvents
  orderDependent: boolean
}

function mergeSource(merged: MergedActivity, source: Iterable<SessionActivityEvent>): void {
  for (const event of source) {
    const previous = merged.events.get(event.key)
    if (typeof event.createdAt !== 'string' || (previous && orderDependentPair(previous, event))) {
      merged.orderDependent = true
    }
    if (!previous || previous.createdAt <= event.createdAt) merged.events.set(event)
  }
}

/** Adopt the first source only, preserving the historical insertion order even
 * for fractional sums. Later projections and cache-owned maps are never mutated. */
function overflowMerge(projections: SessionActivityProjection[]): MergedActivity {
  const first = projections[0]
  const adopted = first?.takeUnretainedEvents()
  const merged: MergedActivity = {
    events: adopted ?? new CompactActivityEvents(),
    orderDependent: false
  }
  for (let i = adopted ? 1 : 0; i < projections.length; i++) {
    mergeSource(merged, projections[i])
  }
  projections.length = 0
  return merged
}

function buildAggregate(
  events: Iterable<SessionActivityEvent>,
  today: Date,
  clockKey: string
): ActivityAggregate {
  const aggregate = emptyAggregate(today, clockKey)
  for (const event of events) contribute(aggregate, event, 1)
  return aggregate
}

type PreviousEvents = Map<symbol, Map<string, SessionActivityEvent | undefined>>

function selectWinner(
  projections: readonly SessionActivityProjection[],
  key: string,
  previous?: PreviousEvents
): { event?: SessionActivityEvent; orderDependent: boolean } {
  let winner: SessionActivityEvent | undefined
  let orderDependent = false
  for (const projection of projections) {
    const oldEvents = previous?.get(projection.id)
    const event = oldEvents?.has(key) ? oldEvents.get(key) : projection.get(key)
    if (!event) continue
    if (typeof event.createdAt !== 'string' || (winner && orderDependentPair(winner, event))) {
      orderDependent = true
    }
    if (!winner || winner.createdAt <= event.createdAt) winner = event
  }
  return { event: winner, orderDependent }
}

function clonePeriod(period: PeriodState): PeriodState {
  return { ...period, dayCounts: new Map(period.dayCounts) }
}

function cloneAggregate(aggregate: ActivityAggregate): ActivityAggregate {
  return {
    ...aggregate,
    byDate: new Map([...aggregate.byDate].map(([date, day]) => [date, { ...day }])),
    periods: {
      week: clonePeriod(aggregate.periods.week),
      month: clonePeriod(aggregate.periods.month),
      year: clonePeriod(aggregate.periods.year)
    }
  }
}

function applyChanges(
  existing: ActivitySnapshot,
  projections: readonly SessionActivityProjection[],
  oldOrder: readonly SessionActivityProjection[],
  previous: PreviousEvents,
  keys: ReadonlySet<string>
): Pick<ActivitySnapshot, 'aggregate' | 'orderDependent'> | undefined {
  const { aggregate } = existing
  let { orderDependent } = existing
  if (keys.size === 0) return { aggregate, orderDependent }
  if (!aggregate.safeInteger) return undefined
  const next = cloneAggregate(aggregate)
  const additions: SessionActivityEvent[] = []
  for (const key of keys) {
    const before = selectWinner(oldOrder, key, previous).event
    const after = selectWinner(projections, key)
    orderDependent ||= after.orderDependent
    if (sameActivityEvent(before, after.event)) continue
    if (before) contribute(next, before, -1)
    if (after.event) additions.push(after.event)
  }
  // Remove previous winners before adding replacements to avoid overflow from
  // intermediate sums even when the final aggregate fits a safe integer.
  for (const event of additions) contribute(next, event, 1)
  return next.safeInteger ? { aggregate: next, orderDependent } : undefined
}

function reconcileOrder(
  existing: ActivitySnapshot,
  byId: ReadonlyMap<symbol, SessionActivityProjection>
): SessionActivityProjection[] | undefined {
  const { ids, aggregate, orderDependent } = existing
  // Reordering equivalent run facts is safe only if winner selection and numeric
  // summation were order independent. Registry additions/removals rebuild exactly.
  if (orderDependent || !aggregate.safeInteger || byId.size !== ids.length) return undefined
  const oldOrder = ids.map((id) => byId.get(id))
  return oldOrder.every((projection) => projection !== undefined) &&
    new Set(ids).size === ids.length
    ? oldOrder
    : undefined
}

function advanceSnapshot(
  existing: ActivitySnapshot,
  projections: readonly SessionActivityProjection[],
  clockKey: string
): ActivitySnapshot | undefined {
  const { ids, aggregate } = existing
  if (aggregate.clockKey !== clockKey || ids.length !== projections.length) return undefined
  const sameOrder = ids.every((id, index) => id === projections[index].id)
  if (sameOrder && existing.revision === activityIndexRevision()) return existing
  const byId = new Map(projections.map((projection) => [projection.id, projection]))
  const oldOrder = sameOrder ? projections : reconcileOrder(existing, byId)
  if (!oldOrder) return undefined
  const changes = activityChangesSince(existing.revision)
  if (!changes) return undefined
  const previous: PreviousEvents = new Map()
  const keys = new Set<string>()
  for (const change of changes) {
    if (!byId.has(change.projectionId)) continue
    let events = previous.get(change.projectionId)
    if (!events) previous.set(change.projectionId, (events = new Map()))
    if (!events.has(change.key)) events.set(change.key, change.previous)
    keys.add(change.key)
  }
  const updated = applyChanges(existing, projections, oldOrder, previous, keys)
  return updated
    ? {
        ...updated,
        ids: projections.map((projection) => projection.id),
        revision: activityIndexRevision()
      }
    : undefined
}

function loadActivitySources(sessions: readonly string[]): {
  projections: SessionActivityProjection[]
  overflow: Iterable<SessionActivityEvent> | undefined
  readCount: number
} {
  const projections: SessionActivityProjection[] = []
  let cost = 0
  let readCount = 0
  let merged: MergedActivity | undefined
  // Do not retain a global run map. When projections exceed the cache budget,
  // consume a temporary exact merge and discard it after this query.
  for (const source of readSessionActivityEvents(sessions)) {
    readCount += 1
    if (
      !merged &&
      source instanceof SessionActivityProjection &&
      cost + source.cost <= MAX_ACTIVITY_CACHE_COST &&
      projections.length < MAX_ACTIVITY_PROJECTIONS
    ) {
      projections.push(source)
      cost += source.cost
      continue
    }
    if (!merged) {
      // The first source might itself be oversized and was never cached.
      if (!projections.length && source instanceof SessionActivityProjection) {
        projections.push(source)
        merged = overflowMerge(projections)
        continue
      }
      merged = overflowMerge(projections)
    }
    mergeSource(merged, source)
  }
  return { projections, overflow: merged?.events.values(), readCount }
}

function aggregateActivity(today: Date, clockKey: string): ActivityAggregate {
  const sessions = listSessionDirIds(getPhiSessionsDir())
  let before: ActivityFileStamp[] | undefined
  if (overflowSnapshot) {
    before = readActivityFileStamps(sessions)
    if (
      before &&
      overflowSnapshot.aggregate.clockKey === clockKey &&
      sameActivityFiles(overflowSnapshot.files, before)
    )
      return overflowSnapshot.aggregate
    overflowSnapshot = undefined
  }
  // Avoid extra stats on the normal incremental path. On the first transition
  // from warm projections to overflow, the next cold query establishes this
  // stricter all-source witness rather than caching an unwitnessed result.
  if (
    !before &&
    (!snapshot ||
      snapshot.ids.length !== sessions.length ||
      snapshot.aggregate.clockKey !== clockKey)
  ) {
    before = readActivityFileStamps(sessions)
  }
  const { projections, overflow, readCount } = loadActivitySources(sessions)
  if (overflow) {
    snapshot = undefined
    const aggregate = buildAggregate(overflow, today, clockKey)
    // This is reuse of a witnessed result, not a simultaneous cross-file DB
    // snapshot. A skipped/corrupt/changed source never establishes a witness.
    if (before && readCount === sessions.length) {
      const after = readActivityFileStamps(sessions)
      if (after && sameActivityFiles(before, after)) overflowSnapshot = { aggregate, files: after }
    }
    return aggregate
  }
  if (snapshot) {
    const advanced = advanceSnapshot(snapshot, projections, clockKey)
    if (advanced) {
      snapshot = advanced
      return advanced.aggregate
    }
  }
  // The one-session case is already in the final insertion/winner order;
  // use the projection directly instead of allocating a second run index.
  let aggregate: ActivityAggregate
  let orderDependent = false
  if (projections.length <= 1) {
    aggregate = buildAggregate(projections[0] ?? [], today, clockKey)
  } else {
    const merged: MergedActivity = { events: new CompactActivityEvents(), orderDependent: false }
    for (const projection of projections) mergeSource(merged, projection)
    aggregate = buildAggregate(merged.events.values(), today, clockKey)
    orderDependent = merged.orderDependent
  }
  snapshot = {
    aggregate,
    ids: projections.map((projection) => projection.id),
    revision: activityIndexRevision(),
    orderDependent
  }
  return aggregate
}

function resultPeriod(period: PeriodState): HomeActivityPeriodSummary {
  const { durationMs, completedRuns, totalRuns, activeDays } = period
  return { durationMs, completedRuns, totalRuns, activeDays }
}

export function getHomeActivity(now = new Date()): HomeActivitySummary {
  const today = startOfLocalDay(now)
  const clockKey = `${today.getTime()}\0${Intl.DateTimeFormat().resolvedOptions().timeZone}`
  const aggregate = aggregateActivity(today, clockKey)
  return {
    generatedAt: now.toISOString(),
    dayBuckets: [...aggregate.byDate.values()].map((day) => ({ ...day })),
    periods: {
      week: resultPeriod(aggregate.periods.week),
      month: resultPeriod(aggregate.periods.month),
      year: resultPeriod(aggregate.periods.year)
    }
  }
}
