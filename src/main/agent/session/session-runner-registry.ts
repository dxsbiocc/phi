import {
  appendSessionEvent,
  findPhiSessionById,
  getSessionDir,
  updateSessionManifest,
  type LastRunOutcome,
  type SessionManifestPatch,
  type SessionStatus,
  type SessionEventInput,
  type StoredSessionEvent
} from './session-store'
import { writeAppLog } from '../app-logger'
import { mergeProviderErrorDetails, type ProviderErrorDetail } from '../../../shared/providerErrors'
import type { ResearchPauseIdentity } from '../../../shared/planRunTypes'
import { claimApprovalDeniedPersistence } from './session-event-persistence'
import {
  clearPendingRemoteAutoPlanAfterTurn,
  readPendingRemoteAutoPlan
} from './pending-remote-auto-plan'
import type { RemoteKernelDeploymentProgress } from '../engine/kernel-client/remote'
import {
  RemoteDeploymentProgressThrottle,
  type RemoteDeploymentProgressPayload
} from './remote-deployment-progress-throttle'
import {
  createStopReason,
  failureFields,
  queuedRunUpdatedEvent,
  redactedErrorMessage,
  runDurationMs,
  type QueuedRunPosition
} from './session-runner-helpers'

export { queuedRunUpdatedEvent, type QueuedRunPosition }

export interface SessionRunContext {
  signal: AbortSignal
}

export type RecordedRunFailure =
  | string
  | {
      readonly message: string
      readonly errorCode?: string
      readonly providerError?: ProviderErrorDetail
    }

export interface StartSessionRunInput {
  sessionId: string
  runId: string
  loadedSkills?: readonly string[]
  researchPauses?: readonly ResearchPauseIdentity[]
  execute: (context: SessionRunContext) => Promise<void>
  getRecordedFailure?: () => RecordedRunFailure | null | undefined
  wasInterrupted?: () => boolean
}

export interface SessionRun {
  readonly sessionId: string
  readonly runId: string
  readonly signal: AbortSignal
  readonly startedAt: string
  readonly done: Promise<void>
  status: Extract<SessionStatus, 'queued' | 'running' | 'needs_approval' | 'needs_input'>
  outcome?: LastRunOutcome
}

interface MutableSessionRun extends SessionRun {
  controller: AbortController
  startedAt: string
  startedAtMs: number
  done: Promise<void>
}
interface QueuedSessionRun {
  readonly input: StartSessionRunInput
  readonly run: MutableSessionRun
  readonly resolveDone: () => void
}
interface RunApprovalState {
  pending: Set<string>
  terminal: Set<string>
  mainPending: Set<string>
}

export interface SessionRunnerRegistryOptions {
  maxActiveRuns?: number
  maxQueuedRuns?: number
  remoteDeploymentProgressIntervalMs?: number
  onSessionEvent?: (sessionId: string, event: StoredSessionEvent) => void
  onQueueChanged?: (entries: readonly QueuedRunPosition[]) => void
  onRunSettled?: (sessionId: string) => void
}

const DEFAULT_MAX_ACTIVE_RUNS = 4
const DEFAULT_MAX_QUEUED_RUNS = 0

export class SessionRunnerRegistry {
  private maxActiveRuns: number
  private readonly maxQueuedRuns: number
  private readonly activeRuns = new Map<string, MutableSessionRun>()
  private readonly queuedRuns = new Map<string, QueuedSessionRun>()
  private readonly approvalStates = new WeakMap<SessionRun, RunApprovalState>()
  private readonly pendingInputs = new WeakMap<SessionRun, Set<string>>()
  private readonly deploymentProgress: RemoteDeploymentProgressThrottle<SessionRun>
  private readonly onSessionEvent?: (sessionId: string, event: StoredSessionEvent) => void
  private readonly onQueueChanged?: (entries: readonly QueuedRunPosition[]) => void
  private readonly onRunSettled?: (sessionId: string) => void

  constructor(options: SessionRunnerRegistryOptions = {}) {
    this.maxActiveRuns = options.maxActiveRuns ?? DEFAULT_MAX_ACTIVE_RUNS
    this.maxQueuedRuns = Math.max(0, Math.floor(options.maxQueuedRuns ?? DEFAULT_MAX_QUEUED_RUNS))
    this.deploymentProgress = new RemoteDeploymentProgressThrottle({
      intervalMs: options.remoteDeploymentProgressIntervalMs
    })
    this.onSessionEvent = options.onSessionEvent
    this.onQueueChanged = options.onQueueChanged
    this.onRunSettled = options.onRunSettled
  }

  private appendEvent(
    sessionId: string,
    event: SessionEventInput,
    manifestPatch?: SessionManifestPatch
  ): StoredSessionEvent {
    const stored = appendSessionEvent(sessionId, event, manifestPatch)
    this.onSessionEvent?.(sessionId, stored)
    return stored
  }

  get activeCount(): number {
    return this.activeRuns.size
  }

  get queuedCount(): number {
    return this.queuedRuns.size
  }

  getMaxActiveRuns(): number {
    return this.maxActiveRuns
  }

  setMaxActiveRuns(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error('maxActiveRuns must be a positive integer')
    }
    if (this.maxActiveRuns === limit) return
    this.maxActiveRuns = limit
    const drained = this.drainQueue()
    if (!drained) {
      this.notifyQueuePositions()
    }
  }

  getQueuePosition(sessionId: string): number | undefined {
    let position = 0
    for (const queuedSessionId of this.queuedRuns.keys()) {
      position += 1
      if (queuedSessionId === sessionId) return position
    }
    return undefined
  }

  private notifyQueuePositions(): void {
    if (!this.onQueueChanged || this.queuedRuns.size === 0) return
    const entries: QueuedRunPosition[] = []
    let position = 0
    for (const [sessionId, queued] of this.queuedRuns) {
      position += 1
      entries.push({
        sessionId,
        runId: queued.run.runId,
        queuePosition: position,
        maxActiveRuns: this.maxActiveRuns
      })
    }
    this.onQueueChanged(entries)
  }

  getActiveRun(sessionId: string): SessionRun | null {
    return this.activeRuns.get(sessionId) ?? this.queuedRuns.get(sessionId)?.run ?? null
  }

  getActiveRuns(): SessionRun[] {
    if (this.queuedRuns.size === 0) return [...this.activeRuns.values()]
    return [
      ...this.activeRuns.values(),
      ...Array.from(this.queuedRuns.values(), (entry) => entry.run)
    ]
  }

  private emitRemoteKernelDeployment(
    sessionId: string,
    run: MutableSessionRun,
    payload: RemoteDeploymentProgressPayload
  ): void {
    if (this.activeRuns.get(sessionId) !== run || run.signal.aborted) return
    this.appendEvent(sessionId, {
      type: 'remote_kernel_deployment_progress',
      runId: run.runId,
      ...payload
    })
  }

  private flushDeploymentProgress(run: MutableSessionRun): void {
    if (run.signal.aborted) {
      this.deploymentProgress.clear(run)
      return
    }
    this.deploymentProgress.flush(run)
  }

  /** Persist pre-session kernel deployment progress against the Phi run that is waiting for it. */
  reportRemoteKernelDeployment(sessionId: string, progress: RemoteKernelDeploymentProgress): void {
    const run = this.activeRuns.get(sessionId)
    if (!run || run.signal.aborted) return
    this.deploymentProgress.report(run, progress, (payload) => {
      this.emitRemoteKernelDeployment(sessionId, run, payload)
    })
  }

  /** State only: the foreground facade owns the single durable child approval record. */
  setChildApprovalState(
    parent: SessionRun,
    approvalId: string,
    type: 'approval_requested' | 'approval_approved' | 'approval_denied' | 'approval_cancelled'
  ): void {
    if (this.activeRuns.get(parent.sessionId) !== parent || parent.signal.aborted) return
    let state = this.approvalStates.get(parent)
    if (type === 'approval_requested') {
      if (!state) {
        state = this.approvalState(parent)
      }
      if (state.terminal.has(approvalId) || state.pending.has(approvalId)) return
      state.pending.add(approvalId)
    } else {
      if (!state?.pending.delete(approvalId)) return
      state.terminal.add(approvalId)
    }
    this.applyApprovalState(parent, state)
  }
  private approvalState(parent: SessionRun): RunApprovalState {
    let state = this.approvalStates.get(parent)
    if (!state) {
      state = { pending: new Set(), terminal: new Set(), mainPending: new Set() }
      this.approvalStates.set(parent, state)
    }
    return state
  }
  private approvalManifestPatch(
    parent: SessionRun,
    state: RunApprovalState | undefined
  ): SessionManifestPatch | undefined {
    if (this.activeRuns.get(parent.sessionId) !== parent || parent.signal.aborted) return undefined
    const patch = this.computeWaitManifestPatch(parent, state)
    parent.status = patch.status
    return patch
  }
  private applyApprovalState(parent: SessionRun, state: RunApprovalState): void {
    const previousStatus = parent.status
    const patch = this.approvalManifestPatch(parent, state)
    if (patch && patch.status !== previousStatus) {
      updateSessionManifest(parent.sessionId, patch)
    }
  }

  private recordRecordedRunFailure(
    input: StartSessionRunInput,
    run: MutableSessionRun,
    recordedFailureMessage: string,
    recordedFailureCode?: string,
    recordedFailureProviderError?: ProviderErrorDetail
  ): StoredSessionEvent {
    const failedAtMs = Date.now()
    const failedAt = new Date(failedAtMs).toISOString()
    const errorText = redactedErrorMessage(recordedFailureMessage)
    const durationMs = runDurationMs(run, failedAtMs)
    run.outcome = 'failed'
    const terminalEvent = this.appendEvent(
      input.sessionId,
      {
        type: 'run_failed',
        runId: input.runId,
        createdAt: failedAt,
        durationMs,
        errorMessage: errorText,
        ...(recordedFailureCode ? { errorCode: recordedFailureCode } : {}),
        ...(recordedFailureProviderError ? { providerError: recordedFailureProviderError } : {})
      },
      {
        status: 'failed',
        currentRunId: undefined,
        currentRunStartedAt: undefined,
        unreadKind: 'failed',
        lastRunOutcome: run.outcome
      }
    )
    writeAppLog({
      level: 'error',
      event: 'run_failed',
      sessionId: input.sessionId,
      runId: input.runId,
      metadata: this.runFailureLogMetadata(input.sessionId, errorText, durationMs)
    })
    return terminalEvent
  }

  private extractRecordedFailure(
    input: StartSessionRunInput,
    run: MutableSessionRun,
    interrupted: boolean
  ): { message: string; errorCode?: string; providerError?: ProviderErrorDetail } | null {
    if (run.signal.aborted || interrupted) return null
    const recorded = input.getRecordedFailure?.()
    if (!recorded) return null
    if (typeof recorded === 'string') return { message: recorded }
    return recorded.message
      ? {
          message: recorded.message,
          errorCode: recorded.errorCode,
          providerError: recorded.providerError
        }
      : null
  }

  private settleRunSuccess(
    input: StartSessionRunInput,
    run: MutableSessionRun
  ): StoredSessionEvent {
    this.flushDeploymentProgress(run)
    const interrupted = !run.signal.aborted && input.wasInterrupted?.() === true
    const failure = this.extractRecordedFailure(input, run, interrupted)
    if (failure) {
      return this.recordRecordedRunFailure(
        input,
        run,
        failure.message,
        failure.errorCode,
        failure.providerError
      )
    }

    const completedAtMs = Date.now()
    const completedAt = new Date(completedAtMs).toISOString()
    run.outcome = run.signal.aborted ? 'stopped' : interrupted ? 'interrupted' : 'completed'
    const isCompleted = run.outcome === 'completed'
    const eventType = isCompleted ? 'run_completed' : 'run_interrupted'
    const terminalEvent = this.appendEvent(
      input.sessionId,
      {
        type: eventType,
        runId: input.runId,
        createdAt: completedAt,
        durationMs: runDurationMs(run, completedAtMs)
      },
      {
        status: isCompleted ? 'completed_unread' : 'idle',
        currentRunId: undefined,
        currentRunStartedAt: undefined,
        unreadKind: isCompleted ? 'completed' : null,
        lastRunOutcome: run.outcome
      }
    )
    writeAppLog({ event: eventType, sessionId: input.sessionId, runId: input.runId })
    return terminalEvent
  }

  private settleRunError(
    input: StartSessionRunInput,
    run: MutableSessionRun,
    error: unknown
  ): StoredSessionEvent {
    this.flushDeploymentProgress(run)
    const completedAtMs = Date.now()
    const completedAt = new Date(completedAtMs).toISOString()
    const errorText = redactedErrorMessage(error)
    const interrupted = !run.signal.aborted && input.wasInterrupted?.() === true
    run.outcome = run.signal.aborted ? 'stopped' : interrupted ? 'interrupted' : 'failed'
    const isInterrupted = run.outcome === 'stopped' || run.outcome === 'interrupted'
    const durationMs = run.status === 'queued' ? 0 : runDurationMs(run, completedAtMs)
    const fields = failureFields(error)
    const allowRecordedProviderError = !fields.errorCode || fields.errorCode === 'PROVIDER_ERROR'
    const recorded =
      isInterrupted || !allowRecordedProviderError
        ? null
        : this.extractRecordedFailure(input, run, false)
    const providerError = mergeProviderErrorDetails(fields.providerError, recorded?.providerError)
    const terminalEvent = this.appendEvent(
      input.sessionId,
      {
        type: isInterrupted ? 'run_interrupted' : 'run_failed',
        runId: input.runId,
        createdAt: completedAt,
        durationMs,
        errorMessage: errorText,
        ...fields,
        ...(providerError ? { providerError } : {})
      },
      {
        status: run.outcome === 'failed' ? 'failed' : 'idle',
        currentRunId: undefined,
        currentRunStartedAt: undefined,
        unreadKind: run.outcome === 'failed' ? 'failed' : null,
        lastRunOutcome: run.outcome
      }
    )
    writeAppLog({
      level: run.outcome === 'failed' ? 'error' : 'info',
      event: isInterrupted ? 'run_interrupted' : 'run_failed',
      sessionId: input.sessionId,
      runId: input.runId,
      metadata:
        run.outcome === 'failed'
          ? this.runFailureLogMetadata(input.sessionId, errorText, durationMs)
          : undefined
    })
    return terminalEvent
  }

  private runFailureLogMetadata(
    sessionId: string,
    errorText: string,
    durationMs: number
  ): Record<string, unknown> {
    const manifest = findPhiSessionById(sessionId)
    const metadata: Record<string, unknown> = { error: errorText, durationMs }
    if (!manifest) return metadata
    if (manifest.model) {
      metadata.providerId = manifest.model.providerId
      metadata.modelId = manifest.model.modelId
    }
    if (manifest.thinkingLevel) metadata.thinkingLevel = manifest.thinkingLevel
    if (manifest.projectLocation) metadata.projectKind = manifest.projectLocation.kind
    if (manifest.contextUsage) {
      metadata.contextTokens = manifest.contextUsage.tokens
      metadata.contextPercent = Math.round(manifest.contextUsage.percent * 10) / 10
    }
    return metadata
  }

  private clearPendingRemoteAutoPlanIfPresent(
    input: StartSessionRunInput,
    run: MutableSessionRun,
    terminalEvent: StoredSessionEvent
  ): void {
    // The terminal event and settled manifest are durable before the planning taint is removed.
    // Fast-path skip acquiring the marker lock and fsyncing the session directory when no
    // matching remote automatic plan marker exists on disk.
    try {
      const directory = getSessionDir(input.sessionId)
      const pendingMarker = readPendingRemoteAutoPlan(directory)
      if (
        pendingMarker.state !== 'pending' ||
        pendingMarker.marker.phiSessionId !== input.sessionId ||
        pendingMarker.marker.runId !== input.runId
      ) {
        return
      }
      const settled = findPhiSessionById(input.sessionId)
      if (!settled || settled.lastRunOutcome !== run.outcome) return
      clearPendingRemoteAutoPlanAfterTurn({
        directory,
        phiSessionId: input.sessionId,
        runId: input.runId,
        settledRunId: settled.currentRunId,
        terminalEventRunId: terminalEvent.runId ?? ''
      })
    } catch {
      // A retained marker safely constrains recovery; settlement must still finish.
    }
  }

  private finalizeRun(
    input: StartSessionRunInput,
    run: MutableSessionRun,
    terminalEvent: StoredSessionEvent | undefined,
    options: { drain?: boolean } = {}
  ): void {
    if (terminalEvent) {
      this.clearPendingRemoteAutoPlanIfPresent(input, run, terminalEvent)
    }
    this.deploymentProgress.clear(run)
    this.approvalStates.delete(run)
    this.pendingInputs.delete(run)
    if (this.activeRuns.get(input.sessionId) === run) {
      this.activeRuns.delete(input.sessionId)
    }
    try {
      this.onRunSettled?.(input.sessionId)
    } catch {
      // A sidebar update must never turn a completed run into a rejected promise.
    }
    if (options.drain !== false) {
      this.drainQueue()
    }
  }

  private executeRun(
    input: StartSessionRunInput,
    run: MutableSessionRun,
    onDone?: () => void
  ): void {
    this.activeRuns.set(input.sessionId, run)
    let terminalEvent: StoredSessionEvent | undefined
    const execution = Promise.resolve()
      .then(() => {
        if (run.controller.signal.aborted) {
          throw run.controller.signal.reason ?? createStopReason()
        }
        return input.execute({ signal: run.controller.signal })
      })
      .then(() => {
        try {
          terminalEvent = this.settleRunSuccess(input, run)
        } catch {
          // A deleted or unwritable session manifest must not turn run settlement into an unhandled rejection.
        }
      })
      .catch((error) => {
        try {
          terminalEvent = this.settleRunError(input, run, error)
        } catch {
          // A deleted or unwritable session manifest must not turn run settlement into an unhandled rejection.
        }
      })
      .finally(() => {
        this.finalizeRun(input, run, terminalEvent)
        onDone?.()
      })
    if (!onDone) {
      run.done = execution
    }
  }

  private drainQueue(): boolean {
    let dequeuedAny = false
    while (this.activeRuns.size < this.maxActiveRuns && this.queuedRuns.size > 0) {
      const nextEntry = this.queuedRuns.entries().next().value as
        [string, QueuedSessionRun] | undefined
      if (!nextEntry) break
      const [sessionId, queued] = nextEntry
      this.queuedRuns.delete(sessionId)
      if (queued.run.signal.aborted) continue
      const dequeuedAtMs = Date.now()
      const dequeuedAt = new Date(dequeuedAtMs).toISOString()
      queued.run.status = 'running'
      queued.run.startedAtMs = dequeuedAtMs
      queued.run.startedAt = dequeuedAt
      this.activeRuns.set(sessionId, queued.run)
      try {
        this.appendEvent(
          sessionId,
          {
            type: 'run_dequeued',
            runId: queued.run.runId,
            createdAt: dequeuedAt
          },
          {
            status: 'running',
            currentRunId: queued.run.runId,
            currentRunStartedAt: dequeuedAt,
            unreadKind: null
          }
        )
      } catch (error) {
        this.activeRuns.delete(sessionId)
        let terminalEvent: StoredSessionEvent | undefined
        try {
          terminalEvent = this.settleRunError(queued.input, queued.run, error)
        } catch {
          // Best-effort settlement when persistence itself threw.
        }
        this.finalizeRun(queued.input, queued.run, terminalEvent, { drain: false })
        queued.resolveDone()
        dequeuedAny = true
        continue
      }
      writeAppLog({
        event: 'run_dequeued',
        sessionId,
        runId: queued.run.runId,
        metadata: {
          activeCount: this.activeRuns.size,
          remainingQueued: this.queuedRuns.size
        }
      })
      dequeuedAny = true
      this.executeRun(queued.input, queued.run, queued.resolveDone)
    }
    if (dequeuedAny) {
      this.notifyQueuePositions()
    }
    return dequeuedAny
  }

  private enqueueRun(
    input: StartSessionRunInput,
    controller: AbortController,
    startedAt: string,
    startedAtMs: number
  ): SessionRun {
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const run: MutableSessionRun = {
      sessionId: input.sessionId,
      runId: input.runId,
      signal: controller.signal,
      controller,
      startedAt,
      startedAtMs,
      status: 'queued',
      done
    }
    this.queuedRuns.set(input.sessionId, { input, run, resolveDone })
    const queuePosition = this.queuedRuns.size
    try {
      this.appendEvent(
        input.sessionId,
        {
          type: 'run_started',
          runId: input.runId,
          queued: true,
          queuePosition,
          maxActiveRuns: this.maxActiveRuns,
          ...(input.loadedSkills ? { loadedSkills: [...input.loadedSkills] } : {}),
          ...(input.researchPauses?.length ? { researchPauses: input.researchPauses } : {}),
          createdAt: startedAt
        },
        {
          status: 'queued',
          currentRunId: input.runId,
          currentRunStartedAt: startedAt,
          unreadKind: null
        }
      )
    } catch (error) {
      this.queuedRuns.delete(input.sessionId)
      throw error
    }
    writeAppLog({
      event: 'run_queued',
      sessionId: input.sessionId,
      runId: input.runId,
      metadata: {
        activeCount: this.activeRuns.size,
        queuedCount: this.queuedRuns.size,
        maxActiveRuns: this.maxActiveRuns
      }
    })
    return run
  }

  startRun(input: StartSessionRunInput): SessionRun {
    if (this.activeRuns.has(input.sessionId) || this.queuedRuns.has(input.sessionId)) {
      throw new Error('会话正在运行')
    }
    const shouldQueue = this.activeRuns.size >= this.maxActiveRuns || this.queuedRuns.size > 0
    if (shouldQueue && (this.maxQueuedRuns <= 0 || this.queuedRuns.size >= this.maxQueuedRuns)) {
      throw new Error('运行中的会话已达上限')
    }

    const controller = new AbortController()
    const startedAtMs = Date.now()
    const startedAt = new Date(startedAtMs).toISOString()

    if (shouldQueue) {
      return this.enqueueRun(input, controller, startedAt, startedAtMs)
    }

    const run: MutableSessionRun = {
      sessionId: input.sessionId,
      runId: input.runId,
      signal: controller.signal,
      controller,
      startedAt,
      startedAtMs,
      status: 'running',
      done: Promise.resolve()
    }
    this.activeRuns.set(input.sessionId, run)
    try {
      this.appendEvent(
        input.sessionId,
        {
          type: 'run_started',
          runId: input.runId,
          ...(input.loadedSkills ? { loadedSkills: [...input.loadedSkills] } : {}),
          ...(input.researchPauses?.length ? { researchPauses: input.researchPauses } : {}),
          createdAt: startedAt
        },
        {
          status: 'running',
          currentRunId: input.runId,
          currentRunStartedAt: startedAt,
          unreadKind: null
        }
      )
    } catch (error) {
      this.activeRuns.delete(input.sessionId)
      throw error
    }

    writeAppLog({
      event: 'run_started',
      sessionId: input.sessionId,
      runId: input.runId
    })

    this.executeRun(input, run)
    return run
  }

  private resolveAttributedRun(
    sessionId: string,
    approvalId: string,
    stage: 'approval_requested' | 'approval_approved' | 'approval_denied' | 'approval_cancelled',
    requestRunId?: string
  ): MutableSessionRun | undefined {
    const run = this.activeRuns.get(sessionId)
    if (!run) {
      writeAppLog({
        level: 'warn',
        event: 'approval_attribution_skipped',
        sessionId,
        ...(requestRunId ? { runId: requestRunId } : {}),
        metadata: {
          approvalId,
          stage,
          reason: 'no_active_run',
          ...(requestRunId ? { requestRunId } : {})
        }
      })
      return undefined
    }
    if (requestRunId && requestRunId !== run.runId) {
      writeAppLog({
        level: 'warn',
        event: 'approval_attribution_mismatch',
        sessionId,
        runId: run.runId,
        metadata: {
          approvalId,
          stage,
          reason: 'run_id_mismatch',
          requestRunId,
          activeRunId: run.runId
        }
      })
      return undefined
    }
    return run
  }

  markNeedsApproval(
    sessionId: string,
    approvalId: string,
    metadata: { toolName?: string; summary?: string; runId?: string } = {}
  ): void {
    const { runId: requestRunId, ...eventMetadata } = metadata
    const run = this.resolveAttributedRun(sessionId, approvalId, 'approval_requested', requestRunId)
    if (!run) return
    this.flushDeploymentProgress(run)

    const state = this.approvalState(run)
    state.mainPending.add(approvalId)
    const patch = this.approvalManifestPatch(run, state)
    this.appendEvent(
      sessionId,
      {
        type: 'approval_requested',
        runId: run.runId,
        approvalId,
        ...eventMetadata
      },
      patch
    )
    writeAppLog({
      event: 'approval_requested',
      sessionId,
      runId: run.runId,
      metadata: {
        approvalId,
        toolName: eventMetadata.toolName,
        stage: 'ledger'
      }
    })
  }

  private resolveApprovalDecision(
    sessionId: string,
    approvalId: string,
    type: 'approval_approved' | 'approval_denied' | 'approval_cancelled',
    level?: 'warn',
    requestRunId?: string
  ): void {
    const run = this.resolveAttributedRun(sessionId, approvalId, type, requestRunId)
    if (!run) return
    const state = this.approvalStates.get(run)
    state?.mainPending.delete(approvalId)
    const patch = this.approvalManifestPatch(run, state)
    if (
      type === 'approval_denied' &&
      !claimApprovalDeniedPersistence(sessionId, run.runId, approvalId)
    ) {
      if (patch) updateSessionManifest(sessionId, patch)
      return
    }
    this.appendEvent(
      sessionId,
      {
        type,
        runId: run.runId,
        approvalId
      },
      patch
    )
    writeAppLog({
      ...(level ? { level } : {}),
      event: type,
      sessionId,
      runId: run.runId,
      metadata: { approvalId, stage: 'ledger' }
    })
  }

  markApprovalApproved(sessionId: string, approvalId: string, options?: { runId?: string }): void {
    this.resolveApprovalDecision(
      sessionId,
      approvalId,
      'approval_approved',
      undefined,
      options?.runId
    )
  }

  markApprovalDenied(sessionId: string, approvalId: string, options?: { runId?: string }): void {
    this.resolveApprovalDecision(sessionId, approvalId, 'approval_denied', 'warn', options?.runId)
  }

  markApprovalCancelled(sessionId: string, approvalId: string, options?: { runId?: string }): void {
    this.resolveApprovalDecision(
      sessionId,
      approvalId,
      'approval_cancelled',
      undefined,
      options?.runId
    )
  }

  private computeWaitManifestPatch(
    run: SessionRun,
    explicitApprovalState?: RunApprovalState
  ): {
    status: 'needs_approval' | 'needs_input' | 'running'
    unreadKind: 'approval' | 'input' | null
  } {
    const approvalState = explicitApprovalState ?? this.approvalStates.get(run)
    const hasPendingApprovals = Boolean(
      approvalState && approvalState.pending.size + approvalState.mainPending.size > 0
    )
    const hasPendingInputs = (this.pendingInputs.get(run)?.size ?? 0) > 0
    if (hasPendingApprovals) return { status: 'needs_approval', unreadKind: 'approval' }
    if (hasPendingInputs) return { status: 'needs_input', unreadKind: 'input' }
    return { status: 'running', unreadKind: null }
  }

  markNeedsInput(
    sessionId: string,
    interactionId: string,
    metadata: { kind?: string; message?: string } = {}
  ): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return
    this.flushDeploymentProgress(run)

    const set = this.pendingInputs.get(run) ?? new Set<string>()
    set.add(interactionId)
    this.pendingInputs.set(run, set)
    const patch = this.computeWaitManifestPatch(run)
    run.status = patch.status
    this.appendEvent(
      sessionId,
      {
        type: 'input_requested',
        runId: run.runId,
        interactionId,
        ...metadata
      },
      patch
    )
    writeAppLog({
      event: 'input_requested',
      sessionId,
      runId: run.runId,
      metadata: {
        interactionId,
        kind: metadata.kind,
        message: metadata.message
      }
    })
  }

  private resolveInputDecision(
    sessionId: string,
    interactionId: string,
    type: 'input_answered' | 'input_cancelled'
  ): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return

    const set = this.pendingInputs.get(run)
    set?.delete(interactionId)
    const patch = this.computeWaitManifestPatch(run)
    run.status = patch.status
    this.appendEvent(
      sessionId,
      {
        type,
        runId: run.runId,
        interactionId
      },
      patch
    )
    writeAppLog({
      event: type,
      sessionId,
      runId: run.runId,
      metadata: { interactionId }
    })
  }

  markInputAnswered(sessionId: string, interactionId: string): void {
    this.resolveInputDecision(sessionId, interactionId, 'input_answered')
  }

  markInputCancelled(sessionId: string, interactionId: string): void {
    this.resolveInputDecision(sessionId, interactionId, 'input_cancelled')
  }

  markRunning(sessionId: string): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return
    this.flushDeploymentProgress(run)

    run.status = 'running'
    this.appendEvent(
      sessionId,
      { type: 'run_resumed', runId: run.runId },
      {
        status: 'running',
        unreadKind: null
      }
    )
  }

  private cancelQueuedRun(queued: QueuedSessionRun): void {
    if (!queued.run.signal.aborted) {
      queued.run.controller.abort(createStopReason())
    }
    let terminalEvent: StoredSessionEvent | undefined
    try {
      terminalEvent = this.settleRunError(queued.input, queued.run, createStopReason())
    } catch {
      // A deleted or unwritable session manifest must not abort stopAll() or hang queued.run.done.
    }
    this.finalizeRun(queued.input, queued.run, terminalEvent, { drain: false })
    queued.resolveDone()
  }

  stopRun(sessionId: string): void {
    const queued = this.queuedRuns.get(sessionId)
    if (queued) {
      this.queuedRuns.delete(sessionId)
      this.cancelQueuedRun(queued)
      this.notifyQueuePositions()
      return
    }
    const run = this.activeRuns.get(sessionId)
    if (!run || run.signal.aborted) return
    this.deploymentProgress.clear(run)
    run.controller.abort(createStopReason())
  }

  stopAll(): void {
    // Detach every queued run upfront so cancelling them neither fires O(N^2) queue updates
    // nor races with active runs draining the queue during shutdown.
    const queuedEntries = [...this.queuedRuns.values()]
    this.queuedRuns.clear()
    for (const queued of queuedEntries) {
      this.cancelQueuedRun(queued)
    }
    for (const run of this.activeRuns.values()) {
      this.deploymentProgress.clear(run)
      if (!run.signal.aborted) {
        run.controller.abort(createStopReason())
      }
    }
  }
}
