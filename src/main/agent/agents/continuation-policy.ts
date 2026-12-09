import type { AgentRunFinishedEvent } from '../../../shared/agentRunNotice'
import type { ShellJobFinishedEvent } from '../../../shared/backgroundJobTypes'
import type { PlanRunFinishedEvent, ResearchPlanPausedEvent } from '../../../shared/planRunTypes'
import type { UiLanguage } from '../../../shared/uiLanguage'
import type { WrapperRunFinishedEvent } from '../../../shared/wrapperRunNotice'

export const MAX_AUTOMATIC_CONTINUATIONS = 12
export const MAX_CONSECUTIVE_FAILURE_CONTINUATIONS = 3
export const DEFAULT_CONTINUATION_COALESCE_MS = 150

export type ContinuationEvent =
  | WrapperRunFinishedEvent
  | AgentRunFinishedEvent
  | PlanRunFinishedEvent
  | ResearchPlanPausedEvent
  | ShellJobFinishedEvent

export type ContinuationLimitReason = 'limit' | 'failure_limit'

export interface ContinuationBudgetState {
  totalCount: number
  consecutiveFailureCount: number
  limitNoticeSent: boolean
}

export type ContinuationBudgetCheck =
  { allowed: true } | { allowed: false; reason: ContinuationLimitReason }

export interface ContinuationLimitReachedInfo {
  reason: ContinuationLimitReason
  totalCount: number
  consecutiveFailureCount: number
  event?: ContinuationEvent
}

export interface ContinuationSchedulerOptions {
  /** Idle coalescing window in ms (default 150). Set 0 for synchronous flush in tests. */
  coalesceMs?: number
  isSessionBusy(phiSessionId: string): boolean
  /** Return false when nothing was delivered so continuation budget is not consumed. */
  deliver(phiSessionId: string, events: readonly ContinuationEvent[]): boolean | void
  filterDeliverable?(
    phiSessionId: string,
    events: readonly ContinuationEvent[]
  ): ContinuationEvent[]
  onDiscarded?(phiSessionId: string, events: readonly ContinuationEvent[]): void
  onLimitReached?(phiSessionId: string, info: ContinuationLimitReachedInfo): void
}

export function isFailureContinuationEvent(event: ContinuationEvent): boolean {
  switch (event.type) {
    case 'agent_run_finished':
      return event.state === 'error'
    case 'wrapper_run_finished':
      return event.state === 'failed'
    case 'shell_job_finished':
      return event.shellJob.state === 'failed'
    case 'plan_run_finished':
      return (event.state.status as string) === 'failed'
    case 'research_plan_paused':
      return false
  }
}

export function checkContinuationBudget(
  totalCount: number,
  consecutiveFailureCount = 0
): ContinuationBudgetCheck {
  if (consecutiveFailureCount >= MAX_CONSECUTIVE_FAILURE_CONTINUATIONS) {
    return { allowed: false, reason: 'failure_limit' }
  }
  if (totalCount >= MAX_AUTOMATIC_CONTINUATIONS) return { allowed: false, reason: 'limit' }
  return { allowed: true }
}

export function continuationLimitNoticeMessage(
  info: Pick<ContinuationLimitReachedInfo, 'reason' | 'totalCount' | 'consecutiveFailureCount'>,
  language: UiLanguage = 'zh-CN'
): string {
  if (info.reason === 'failure_limit') {
    const count = info.consecutiveFailureCount || MAX_CONSECUTIVE_FAILURE_CONTINUATIONS
    return language === 'en'
      ? `Background tasks failed ${count} times in a row. Phi paused automatic continuation — review the results and reply to continue.`
      : `已连续发生 ${count} 次后台任务失败，Phi 已暂停自动续跑，请查看结果后回复继续。`
  }
  return language === 'en'
    ? `Automatic continuation reached the limit of ${MAX_AUTOMATIC_CONTINUATIONS} wake-ups. Background tasks have finished — reply to continue.`
    : `自动续跑已达 ${MAX_AUTOMATIC_CONTINUATIONS} 次上限，后台任务已完成，请回复继续。`
}

export function continuationLimitNoticeEvent(
  info: ContinuationLimitReachedInfo,
  language: UiLanguage = 'zh-CN'
): Record<string, unknown> & { type: 'notice'; level: 'warning'; message: string } {
  return {
    type: 'notice',
    level: 'warning',
    noticeSource: 'continuation_policy',
    reason: info.reason,
    totalCount: info.totalCount,
    consecutiveFailureCount: info.consecutiveFailureCount,
    message: continuationLimitNoticeMessage(info, language)
  }
}

export class ContinuationScheduler {
  private readonly budgets = new Map<string, ContinuationBudgetState>()
  private readonly pending = new Map<string, ContinuationEvent[]>()
  private readonly coalescing = new Map<string, ContinuationEvent[]>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly coalesceMs: number

  constructor(private readonly options: ContinuationSchedulerOptions) {
    this.coalesceMs = options.coalesceMs ?? DEFAULT_CONTINUATION_COALESCE_MS
  }

  getBudget(phiSessionId: string): Readonly<ContinuationBudgetState> {
    const s = this.budgets.get(phiSessionId)
    return s ? { ...s } : { totalCount: 0, consecutiveFailureCount: 0, limitNoticeSent: false }
  }

  checkBudget(phiSessionId: string): ContinuationBudgetCheck {
    const s = this.budgets.get(phiSessionId)
    return checkContinuationBudget(s?.totalCount ?? 0, s?.consecutiveFailureCount ?? 0)
  }

  recordUserMessage(phiSessionId: string): void {
    this.budgets.delete(phiSessionId)
    this.drainCoalescingToPending(phiSessionId)
  }

  recordDelivered(phiSessionId: string, events: readonly ContinuationEvent[]): void {
    if (events.length === 0) return
    const state = this.ensureBudget(phiSessionId)
    state.totalCount += 1
    state.consecutiveFailureCount = events.every(isFailureContinuationEvent)
      ? state.consecutiveFailureCount + 1
      : 0
  }

  notifyLimitReached(
    phiSessionId: string,
    reason: ContinuationLimitReason,
    event?: ContinuationEvent
  ): void {
    const state = this.ensureBudget(phiSessionId)
    if (state.limitNoticeSent) return
    state.limitNoticeSent = true
    this.options.onLimitReached?.(phiSessionId, {
      reason,
      totalCount: state.totalCount,
      consecutiveFailureCount: state.consecutiveFailureCount,
      ...(event ? { event } : {})
    })
  }

  schedule(phiSessionId: string, event: ContinuationEvent): boolean {
    const budget = this.checkBudget(phiSessionId)
    if (!budget.allowed) {
      this.notifyLimitReached(phiSessionId, budget.reason, event)
      return false
    }
    if (this.options.isSessionBusy(phiSessionId)) {
      this.drainCoalescingToPending(phiSessionId)
      this.pushTo(this.pending, phiSessionId, event)
      return true
    }
    if (this.coalesceMs <= 0) return this.deliverBatch(phiSessionId, [event])
    this.pushTo(this.coalescing, phiSessionId, event)
    if (!this.timers.has(phiSessionId)) {
      const timer = setTimeout(() => this.onCoalesceTimeout(phiSessionId), this.coalesceMs)
      timer.unref?.()
      this.timers.set(phiSessionId, timer)
    }
    return true
  }

  flushPending(phiSessionId: string, runWasCancelled: boolean): void {
    this.drainCoalescingToPending(phiSessionId)
    const queued = this.pending.get(phiSessionId)
    if (!queued) return
    this.pending.delete(phiSessionId)
    const events = this.options.filterDeliverable
      ? this.options.filterDeliverable(phiSessionId, queued)
      : queued
    if (runWasCancelled) {
      if (events.length > 0) this.options.onDiscarded?.(phiSessionId, events)
      return
    }
    if (events.length > 0) this.deliverFiltered(phiSessionId, events)
  }

  hasPendingForSession(phiSessionId: string): boolean {
    return this.pending.has(phiSessionId) || this.coalescing.has(phiSessionId)
  }

  hasQueued(phiSessionId: string, predicate: (event: ContinuationEvent) => boolean): boolean {
    return (
      this.pending.get(phiSessionId)?.some(predicate) === true ||
      this.coalescing.get(phiSessionId)?.some(predicate) === true
    )
  }

  pruneQueued(phiSessionId: string, keep: (event: ContinuationEvent) => boolean): void {
    for (const queue of [this.pending, this.coalescing]) {
      const items = queue.get(phiSessionId)
      if (!items) continue
      const next = items.filter(keep)
      if (next.length > 0) queue.set(phiSessionId, next)
      else queue.delete(phiSessionId)
    }
    if (!this.coalescing.has(phiSessionId)) this.cancelTimer(phiSessionId)
  }

  clearQueued(phiSessionId: string): void {
    this.cancelTimer(phiSessionId)
    this.coalescing.delete(phiSessionId)
    this.pending.delete(phiSessionId)
  }

  clearSession(phiSessionId: string): void {
    this.clearQueued(phiSessionId)
    this.budgets.delete(phiSessionId)
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.coalescing.clear()
    this.pending.clear()
    this.budgets.clear()
  }

  private ensureBudget(phiSessionId: string): ContinuationBudgetState {
    let state = this.budgets.get(phiSessionId)
    if (!state) {
      state = { totalCount: 0, consecutiveFailureCount: 0, limitNoticeSent: false }
      this.budgets.set(phiSessionId, state)
    }
    return state
  }

  private pushTo(
    queue: Map<string, ContinuationEvent[]>,
    phiSessionId: string,
    event: ContinuationEvent
  ): void {
    const existing = queue.get(phiSessionId)
    if (existing) existing.push(event)
    else queue.set(phiSessionId, [event])
  }

  private cancelTimer(phiSessionId: string): void {
    const timer = this.timers.get(phiSessionId)
    if (!timer) return
    clearTimeout(timer)
    this.timers.delete(phiSessionId)
  }

  private drainCoalescingToPending(phiSessionId: string): void {
    this.cancelTimer(phiSessionId)
    const buffered = this.coalescing.get(phiSessionId)
    if (!buffered || buffered.length === 0) return
    this.coalescing.delete(phiSessionId)
    const existing = this.pending.get(phiSessionId)
    this.pending.set(phiSessionId, existing ? [...buffered, ...existing] : buffered)
  }

  private onCoalesceTimeout(phiSessionId: string): void {
    this.timers.delete(phiSessionId)
    const buffered = this.coalescing.get(phiSessionId)
    this.coalescing.delete(phiSessionId)
    if (!buffered || buffered.length === 0) return
    if (this.options.isSessionBusy(phiSessionId)) {
      const existing = this.pending.get(phiSessionId)
      this.pending.set(phiSessionId, existing ? [...buffered, ...existing] : buffered)
      return
    }
    this.deliverBatch(phiSessionId, buffered)
  }

  private deliverBatch(phiSessionId: string, events: readonly ContinuationEvent[]): boolean {
    const filtered = this.options.filterDeliverable
      ? this.options.filterDeliverable(phiSessionId, events)
      : events
    return filtered.length > 0 ? this.deliverFiltered(phiSessionId, filtered) : false
  }

  private deliverFiltered(phiSessionId: string, events: readonly ContinuationEvent[]): boolean {
    const budget = this.checkBudget(phiSessionId)
    if (!budget.allowed) {
      this.notifyLimitReached(phiSessionId, budget.reason, events[events.length - 1])
      return false
    }
    if (this.options.deliver(phiSessionId, events) === false) return false
    this.recordDelivered(phiSessionId, events)
    return true
  }
}
