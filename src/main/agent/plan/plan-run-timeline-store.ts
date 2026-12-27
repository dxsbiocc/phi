import type {
  PlanRunFinishedEvent,
  PlanRunState,
  PlanRunTimelineSnapshot,
  ResearchPlanPausedEvent
} from '../../../shared/planRunTypes'
import type { SessionEventInput, StoredSessionEvent } from '../session/session-store'
import { isRecord } from '../../../shared/guards'

export interface PlanRunTimelineStoreDeps {
  timeline: {
    read(sessionId: string): readonly StoredSessionEvent[]
    append(sessionId: string, event: SessionEventInput): StoredSessionEvent
  }
  /** Bounded snapshot the renderer already knows how to draw in the transcript. */
  snapshot(state: PlanRunState): PlanRunTimelineSnapshot
}

export interface PlanRunTimelineStore {
  /**
   * Appends the finished-plan transcript card once per run. The kernel broadcasts the same
   * finish again after a reconnect, so the persisted run id, not the broadcast, is the receipt.
   */
  appendFinished(sessionId: string, event: PlanRunFinishedEvent): FinishedPlanReceipt
  settleDelivery(sessionId: string, runId: string): void
  invalidateReceipts(sessionId: string): void
  hasResearchPauseReceipt(sessionId: string, event: ResearchPlanPausedEvent): boolean
  dismissResearchPause(sessionId: string, event: ResearchPlanPausedEvent): void
}

interface FinishedPlanReceipt {
  recorded: boolean
  deliverySettled: boolean
  presentedDeliverables: string[]
}

function eventRunId(event: StoredSessionEvent): string | undefined {
  if (event.type !== 'plan_run_finished') return undefined
  if (typeof event.runId === 'string' && event.runId) return event.runId
  const state = event.state
  return state !== null && typeof state === 'object' && !Array.isArray(state)
    ? ((state as { id?: unknown }).id as string | undefined)
    : undefined
}

interface IndexedPlanReceipt {
  finished: boolean
  settled: boolean
  // Only unsettled deliveries need to retain path identities.
  presented?: Set<string>
  researchPauses?: Set<string>
}

function researchPauseKey(stepId: string, attempt: number): string {
  return `${stepId}\0${attempt}`
}

type ReceiptIndex = Map<string, IndexedPlanReceipt>
const MAX_CACHED_SESSIONS = 8

function receiptFor(index: ReceiptIndex, runId: string): IndexedPlanReceipt {
  let receipt = index.get(runId)
  if (!receipt) {
    receipt = { finished: false, settled: false }
    index.set(runId, receipt)
  }
  return receipt
}

function recordResearchPause(index: ReceiptIndex, candidate: unknown): void {
  if (!isRecord(candidate)) return
  if (
    typeof candidate.runId === 'string' &&
    candidate.runId &&
    typeof candidate.stepId === 'string' &&
    typeof candidate.attempt === 'number'
  ) {
    const receipt = receiptFor(index, candidate.runId)
    ;(receipt.researchPauses ??= new Set()).add(
      researchPauseKey(candidate.stepId, candidate.attempt)
    )
  }
}

function recordDeliveredFiles(index: ReceiptIndex, runId: string, files: readonly unknown[]): void {
  const receipt = receiptFor(index, runId)
  if (receipt.settled) return
  const delivered = (receipt.presented ??= new Set())
  for (const file of files) {
    if (isRecord(file) && typeof file.displayPath === 'string' && file.displayPath) {
      delivered.add(file.displayPath)
    }
  }
}

function indexPlanReceipts(events: readonly StoredSessionEvent[]): ReceiptIndex {
  const index: ReceiptIndex = new Map()
  for (const event of events) {
    const finishedId = eventRunId(event)
    if (finishedId) {
      receiptFor(index, finishedId).finished = true
      continue
    }
    if (event.type === 'research_plan_paused') {
      recordResearchPause(index, event)
      continue
    }
    if (event.type === 'run_started' && Array.isArray(event.researchPauses)) {
      for (const pause of event.researchPauses) recordResearchPause(index, pause)
      continue
    }
    if (typeof event.runId !== 'string' || !event.runId) continue
    if (event.type === 'plan_delivery_settled') {
      const receipt = receiptFor(index, event.runId)
      receipt.settled = true
      delete receipt.presented
      continue
    }
    if (
      event.type === 'files_presented' &&
      event.toolCallId === 'plan-deliverables' &&
      Array.isArray(event.files)
    ) {
      recordDeliveredFiles(index, event.runId, event.files)
    }
  }
  return index
}

function receiptsForSession(
  deps: PlanRunTimelineStoreDeps,
  cache: Map<string, ReceiptIndex>,
  sessionId: string
): ReceiptIndex {
  const existing = cache.get(sessionId)
  const receipts = existing ?? indexPlanReceipts(deps.timeline.read(sessionId))
  // LRU bound by sessions; the index contains only plan identities, flags and pending paths.
  cache.delete(sessionId)
  cache.set(sessionId, receipts)
  if (cache.size > MAX_CACHED_SESSIONS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return receipts
}

export function createPlanRunTimelineStore(deps: PlanRunTimelineStoreDeps): PlanRunTimelineStore {
  // Only this store writes finish/settlement receipts. File receipts are written by its
  // delivery callback; failures invalidate the index so a partial append is recovered.
  const cachedReceipts = new Map<string, ReceiptIndex>()
  function hasResearchPauseReceipt(sessionId: string, event: ResearchPlanPausedEvent): boolean {
    const receipt = receiptsForSession(deps, cachedReceipts, sessionId).get(event.runId)
    if (receipt?.finished) return true
    if (receipt?.researchPauses?.has(researchPauseKey(event.stepId, event.attempt))) return true
    // Re-read once on miss because external timeline writers (e.g. run_started admission)
    // may have appended a researchPauses receipt since this session was cached.
    cachedReceipts.delete(sessionId)
    const refreshed = receiptsForSession(deps, cachedReceipts, sessionId).get(event.runId)
    if (!refreshed) return false
    if (refreshed.finished) return true
    return refreshed.researchPauses?.has(researchPauseKey(event.stepId, event.attempt)) ?? false
  }
  return {
    hasResearchPauseReceipt,
    dismissResearchPause(sessionId, event) {
      const { runId, stepId, attempt } = event
      if (!hasResearchPauseReceipt(sessionId, event)) {
        try {
          deps.timeline.append(sessionId, {
            type: 'research_plan_paused',
            runId,
            stepId,
            attempt,
            dismissed: true
          })
          const index = cachedReceipts.get(sessionId)
          if (index) {
            ;(receiptFor(index, runId).researchPauses ??= new Set()).add(
              researchPauseKey(stepId, attempt)
            )
          }
        } catch (error) {
          cachedReceipts.delete(sessionId)
          throw error
        }
      }
    },
    appendFinished(sessionId, event) {
      const runId = event.runId || event.state.id
      if (!runId) return { recorded: false, deliverySettled: true, presentedDeliverables: [] }
      const indexed = receiptFor(receiptsForSession(deps, cachedReceipts, sessionId), runId)
      const recorded = !indexed.finished
      if (recorded) {
        try {
          deps.timeline.append(sessionId, {
            type: 'plan_run_finished',
            runId,
            state: deps.snapshot(event.state),
            createdAt: event.state.updatedAt
          })
          indexed.finished = true
        } catch (error) {
          cachedReceipts.delete(sessionId)
          throw error
        }
      }
      return {
        recorded,
        deliverySettled: indexed.settled,
        presentedDeliverables: [...(indexed.presented ?? [])]
      }
    },
    settleDelivery(sessionId, runId) {
      try {
        deps.timeline.append(sessionId, { type: 'plan_delivery_settled', runId })
      } catch (error) {
        cachedReceipts.delete(sessionId)
        throw error
      }
      // A cache eviction while delivery was in flight must not force another history read.
      const index = cachedReceipts.get(sessionId)
      if (!index) return
      const receipt = receiptFor(index, runId)
      receipt.settled = true
      delete receipt.presented
    },
    invalidateReceipts(sessionId) {
      cachedReceipts.delete(sessionId)
    }
  }
}
