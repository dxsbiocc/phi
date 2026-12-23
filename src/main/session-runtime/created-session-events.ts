import type { ContextUsageSnapshot } from '../../shared/contextUsageTypes'
import { classifyProviderError } from '../../shared/providerErrors'
import type { PhiAgentEvent } from '../agent/engine/types'
import { captureAndPersistSessionContextUsage } from '../agent/session/context-usage-persistence'
import type { SessionSnapshot } from '../agent/session/session-lifecycle'
import {
  persistSessionEvent as persistSessionEventWithDeps,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../agent/session/session-event-persistence'
import { persistHostAgentExecutionEvent } from '../agent/session/host-agent-execution-persistence'
import {
  StreamingEventCoalescer,
  type StreamingEventCoalescerOptions
} from './streaming-event-coalescer'

function hasValidIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))
}

type CreatedSessionRun = SessionEventPersistenceRun

interface CreatedSessionLifecycle {
  isCurrentGeneration(generation: number): boolean
}

export interface CreatedSessionContext {
  sessionKey: string
  generation: number
  snapshot: SessionSnapshot
  lifecycle: CreatedSessionLifecycle
}

export interface CreatedSessionInstance<TEvent extends PhiAgentEvent = PhiAgentEvent> {
  sessionFile?: string
  subscribe(listener: (event: TEvent) => void): () => void
  getContextUsage?(): Promise<ContextUsageSnapshot | null>
}

export interface CreatedSessionResult<
  TSession extends CreatedSessionInstance<TEvent>,
  TEvent extends PhiAgentEvent = PhiAgentEvent
> {
  session: TSession
}

export interface CreatedSessionEventsDeps<
  TRun extends CreatedSessionRun,
  TSession extends CreatedSessionInstance<TEvent>,
  TEvent extends PhiAgentEvent = PhiAgentEvent
> {
  state: {
    promptRuns: { activeRun(sessionKey: string): TRun | undefined }
    sessionKeys: { phiSessionIdFor(sessionKey: string): string | undefined }
  }
  persistence: {
    storage: SessionEventPersistenceDeps['storage']
    extractAssistantText(message: unknown): string
    redactStructuredValue(value: unknown): unknown
    persistContextUsage?(phiSessionId: string, usage: ContextUsageSnapshot): void
  }
  runtime: {
    redactSensitiveText(message: string): string
    abortSessionWithoutCancellingApprovals(session: TSession): Promise<void>
    phiOnlySessionPath(sessionId: string): string
  }
  events: {
    publish(payload: Record<string, unknown>): void
    logUnexpectedError(error: unknown): void
  }
  coalesceIntervalMs?: number
  coalescer?: Pick<StreamingEventCoalescerOptions, 'now' | 'setTimer' | 'clearTimer'>
}

export interface CreatedSessionEvents<
  TRun extends CreatedSessionRun,
  TSession extends CreatedSessionInstance<TEvent>,
  TEvent extends PhiAgentEvent = PhiAgentEvent
> {
  stopCreatedSessionForPermanentProviderError(
    run: TRun | undefined,
    summary: PhiAgentEvent,
    session: TSession
  ): void
  handleCreatedSessionEvent(
    context: CreatedSessionContext,
    result: CreatedSessionResult<TSession, TEvent>,
    rawSummary: TEvent
  ): void
  subscribeToCreatedSession(
    context: CreatedSessionContext,
    result: CreatedSessionResult<TSession, TEvent>
  ): void
  flushPendingEvents(): void
  flushPendingSessionEvents(sessionKey: string): void
}

class CreatedSessionEventsService<
  TRun extends CreatedSessionRun,
  TSession extends CreatedSessionInstance<TEvent>,
  TEvent extends PhiAgentEvent = PhiAgentEvent
> {
  private readonly sessionEventPersistenceDeps: SessionEventPersistenceDeps
  private readonly coalescer: StreamingEventCoalescer
  private readonly capturingContextUsageSessions = new Set<string>()
  private readonly pendingContextUsageCaptures = new Map<
    string,
    { context: CreatedSessionContext; session: TSession }
  >()

  constructor(private readonly deps: CreatedSessionEventsDeps<TRun, TSession, TEvent>) {
    this.sessionEventPersistenceDeps = {
      storage: deps.persistence.storage,
      shared: {
        createdAtFromSummary: this.createdAtFromSummary,
        extractAssistantText: deps.persistence.extractAssistantText,
        persistSdkCompactionNotice: this.persistSdkCompactionNotice,
        persistSdkShakeEvent: this.persistSdkShakeEvent,
        redactStructuredValue: deps.persistence.redactStructuredValue
      }
    }
    this.coalescer = new StreamingEventCoalescer({
      onEmit: deps.events.publish,
      intervalMs: deps.coalesceIntervalMs,
      ...deps.coalescer
    })
  }
  private readonly createdAtFromSummary = (
    summary: Record<string, unknown>
  ): { createdAt: string } | Record<string, never> =>
    hasValidIsoTimestamp(summary.createdAt) ? { createdAt: summary.createdAt } : {}

  private readonly withEventTimestamp = (summary: TEvent): PhiAgentEvent =>
    hasValidIsoTimestamp(summary.createdAt)
      ? summary
      : { ...summary, createdAt: new Date().toISOString() }

  private readonly persistSdkCompactionNotice = (
    phiSessionId: string,
    runId: string | undefined,
    summary: Record<string, unknown>
  ): Record<string, unknown> | null => {
    if (
      summary.type !== 'notice' ||
      summary.source !== 'compaction' ||
      typeof summary.message !== 'string'
    ) {
      return null
    }
    const stored = this.deps.persistence.storage.appendSessionEvent(phiSessionId, {
      type: 'context_maintenance_notice',
      ...(runId ? { runId } : {}),
      ...this.createdAtFromSummary(summary),
      noticeLevel:
        summary.level === 'error' ? 'error' : summary.level === 'warning' ? 'warning' : 'info',
      noticeText: this.deps.runtime.redactSensitiveText(summary.message).slice(0, 1000)
    })
    return { source: 'phi', ...stored }
  }

  private readonly persistSdkShakeEvent = (
    phiSessionId: string,
    runId: string | undefined,
    summary: Record<string, unknown>,
    reason?: string
  ): Record<string, unknown> | null => {
    if (summary.type !== 'auto_compaction_end' || summary.action !== 'shake' || summary.skipped) {
      return null
    }
    const stored = this.deps.persistence.storage.appendSessionEvent(phiSessionId, {
      type:
        summary.aborted || summary.errorMessage ? 'context_maintenance_notice' : 'context_shaken',
      ...(runId ? { runId } : {}),
      action: 'shake',
      ...this.createdAtFromSummary(summary),
      ...(reason ? { reason } : {}),
      ...(summary.aborted || summary.errorMessage
        ? {
            noticeLevel: summary.aborted ? 'info' : 'warning',
            noticeText:
              typeof summary.errorMessage === 'string'
                ? this.deps.runtime.redactSensitiveText(summary.errorMessage).slice(0, 1000)
                : '自动精简已取消'
          }
        : {}),
      ...(typeof summary.tokensAfter === 'number' &&
      Number.isFinite(summary.tokensAfter) &&
      summary.tokensAfter >= 0
        ? { tokensAfter: summary.tokensAfter }
        : {})
    })
    return { source: 'phi', ...stored }
  }

  private readonly persistSessionEvent = (
    run: TRun,
    summary: PhiAgentEvent
  ): Record<string, unknown> =>
    persistSessionEventWithDeps(run, summary, this.sessionEventPersistenceDeps)

  private readonly isPermanentProviderRegionError = (message: unknown): message is string =>
    typeof message === 'string' &&
    /(?:not\s+(?:supported|available)|unavailable)\s+in\s+your\s+(?:region|country|territory)/i.test(
      message
    )

  readonly stopCreatedSessionForPermanentProviderError = (
    run: TRun | undefined,
    summary: PhiAgentEvent,
    session: TSession
  ): void => {
    if (
      run &&
      summary.type === 'auto_retry_start' &&
      this.isPermanentProviderRegionError(summary.errorMessage) &&
      !run.stoppingPermanentProviderError
    ) {
      run.stoppingPermanentProviderError = true
      run.recordedFailureMessage = this.deps.runtime.redactSensitiveText(summary.errorMessage)
      const classified = classifyProviderError({ message: summary.errorMessage })
      if (classified && classified.kind !== 'unknown') {
        run.recordedFailureProviderError = classified
      } else {
        delete run.recordedFailureProviderError
      }
      void this.deps.runtime.abortSessionWithoutCancellingApprovals(session).catch((error) => {
        this.deps.events.logUnexpectedError(error)
      })
    }
  }

  private readonly buildPublishPayload = (
    persistedSummary: Record<string, unknown>,
    phiSessionId: string | undefined,
    context: CreatedSessionContext,
    result: CreatedSessionResult<TSession, TEvent>
  ): Record<string, unknown> => {
    const sessionPath = phiSessionId
      ? this.deps.runtime.phiOnlySessionPath(phiSessionId)
      : (result.session.sessionFile ?? context.snapshot.path ?? null)
    if (phiSessionId) {
      return {
        ...persistedSummary,
        phiSessionId,
        sessionGeneration: context.generation,
        sessionPath,
        cwd: context.snapshot.cwd
      }
    }
    return {
      ...persistedSummary,
      sessionGeneration: context.generation,
      sessionPath,
      cwd: context.snapshot.cwd
    }
  }

  private readonly runContextUsageCapture = (
    phiSessionId: string,
    context: CreatedSessionContext,
    session: TSession
  ): void => {
    this.capturingContextUsageSessions.add(phiSessionId)
    void captureAndPersistSessionContextUsage(phiSessionId, session, {
      shouldPersist: () => context.lifecycle.isCurrentGeneration(context.generation),
      persist: this.deps.persistence.persistContextUsage
    }).finally(() => {
      this.capturingContextUsageSessions.delete(phiSessionId)
      const pending = this.pendingContextUsageCaptures.get(phiSessionId)
      if (!pending) return
      this.pendingContextUsageCaptures.delete(phiSessionId)
      if (!pending.context.lifecycle.isCurrentGeneration(pending.context.generation)) return
      this.runContextUsageCapture(phiSessionId, pending.context, pending.session)
    })
  }

  private readonly captureContextUsageIfSettled = (
    phiSessionId: string | undefined,
    summary: PhiAgentEvent,
    context: CreatedSessionContext,
    session: TSession
  ): void => {
    if (
      !phiSessionId ||
      typeof session.getContextUsage !== 'function' ||
      (summary.type !== 'turn_end' &&
        summary.type !== 'agent_end' &&
        summary.type !== 'agent_pause' &&
        summary.type !== 'auto_compaction_end' &&
        summary.type !== 'manual_compaction_end')
    ) {
      return
    }
    if (this.capturingContextUsageSessions.has(phiSessionId)) {
      this.pendingContextUsageCaptures.set(phiSessionId, { context, session })
      return
    }
    this.runContextUsageCapture(phiSessionId, context, session)
  }

  readonly handleCreatedSessionEvent = (
    context: CreatedSessionContext,
    result: CreatedSessionResult<TSession, TEvent>,
    rawSummary: TEvent
  ): void => {
    if (!context.lifecycle.isCurrentGeneration(context.generation)) {
      this.coalescer.flushSession(context.sessionKey, context.generation)
      return
    }
    const summary = this.withEventTimestamp(rawSummary)
    const run = this.deps.state.promptRuns.activeRun(context.sessionKey)
    this.stopCreatedSessionForPermanentProviderError(run, summary, result.session)
    const phiSessionId =
      run?.phiSessionId ?? this.deps.state.sessionKeys.phiSessionIdFor(context.sessionKey)
    const hostExecutionSummary = phiSessionId
      ? persistHostAgentExecutionEvent(phiSessionId, run?.runId, summary, {
          storage: this.deps.persistence.storage,
          redactSensitiveText: this.deps.runtime.redactSensitiveText,
          redactStructuredValue: this.deps.persistence.redactStructuredValue,
          createdAtFromSummary: this.createdAtFromSummary
        })
      : null
    const persistedSummary =
      hostExecutionSummary ??
      (run
        ? this.persistSessionEvent(run, summary)
        : phiSessionId
          ? (this.persistSdkCompactionNotice(phiSessionId, undefined, summary) ??
            this.persistSdkShakeEvent(phiSessionId, undefined, summary) ??
            summary)
          : summary)
    this.captureContextUsageIfSettled(phiSessionId, summary, context, result.session)
    this.coalescer.publish(
      this.buildPublishPayload(persistedSummary, phiSessionId, context, result),
      context.sessionKey
    )
  }

  readonly subscribeToCreatedSession = (
    context: CreatedSessionContext,
    result: CreatedSessionResult<TSession, TEvent>
  ): void => {
    this.coalescer.flushSession(context.sessionKey)
    result.session.subscribe((rawSummary) => {
      this.handleCreatedSessionEvent(context, result, rawSummary)
    })
  }

  readonly flushPendingEvents = (): void => {
    this.coalescer.flush()
  }

  readonly flushPendingSessionEvents = (sessionKey: string): void => {
    this.coalescer.flushSession(sessionKey)
  }
}

export function createCreatedSessionEvents<
  TRun extends CreatedSessionRun,
  TSession extends CreatedSessionInstance<TEvent>,
  TEvent extends PhiAgentEvent = PhiAgentEvent
>(
  deps: CreatedSessionEventsDeps<TRun, TSession, TEvent>
): CreatedSessionEvents<TRun, TSession, TEvent> {
  const service = new CreatedSessionEventsService(deps)
  return {
    stopCreatedSessionForPermanentProviderError:
      service.stopCreatedSessionForPermanentProviderError,
    handleCreatedSessionEvent: service.handleCreatedSessionEvent,
    subscribeToCreatedSession: service.subscribeToCreatedSession,
    flushPendingEvents: service.flushPendingEvents,
    flushPendingSessionEvents: service.flushPendingSessionEvents
  }
}
