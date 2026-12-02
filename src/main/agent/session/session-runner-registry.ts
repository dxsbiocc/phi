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
import type { ResearchPauseIdentity } from '../../../shared/planRunTypes'
import { redactSensitiveText } from '../redaction'
import {
  errorCodeOf,
  errorMessage,
  isRetryable,
  type RemoteOmpFailureDetail
} from '../../../shared/errorCodes'
import { remoteOmpFailureDetailForPersistence } from './session-event-payload-projection'
import { clearPendingRemoteAutoPlanAfterTurn } from './pending-remote-auto-plan'
import type { RemoteKernelDeploymentProgress } from '../engine/kernel-client/remote'

export interface SessionRunContext {
  signal: AbortSignal
}

export interface StartSessionRunInput {
  sessionId: string
  runId: string
  loadedSkills?: readonly string[]
  researchPauses?: readonly ResearchPauseIdentity[]
  execute: (context: SessionRunContext) => Promise<void>
  getRecordedFailure?: () => string | null | undefined
}

export interface SessionRun {
  readonly sessionId: string
  readonly runId: string
  readonly signal: AbortSignal
  readonly startedAt: string
  readonly done: Promise<void>
  status: Extract<SessionStatus, 'running' | 'needs_approval' | 'needs_input'>
  outcome?: LastRunOutcome
}

interface MutableSessionRun extends SessionRun {
  controller: AbortController
  done: Promise<void>
}
interface RunApprovalState {
  pending: Set<string>
  terminal: Set<string>
  mainPending: Set<string>
}

export interface SessionRunnerRegistryOptions {
  maxActiveRuns?: number
  onSessionEvent?: (sessionId: string, event: StoredSessionEvent) => void
  onRunSettled?: (sessionId: string) => void
}

const DEFAULT_MAX_ACTIVE_RUNS = 4

/** Shared text plus redaction: these messages reach the persisted timeline. */
function redactedErrorMessage(error: unknown): string {
  return redactSensitiveText(errorMessage(error))
}

/** Additive failure classification for the persisted event; uncoded errors stay as before. */
function failureFields(error: unknown): {
  errorCode?: string
  retryable?: boolean
  errorDetail?: RemoteOmpFailureDetail
} {
  const errorCode = errorCodeOf(error)
  if (errorCode === 'UNKNOWN') return {}
  const candidate =
    errorCode === 'REMOTE_OMP_DOWNLOAD_FAILED' || errorCode === 'REMOTE_OMP_HASH_MISMATCH'
      ? remoteOmpFailureDetailForPersistence(error)
      : undefined
  const errorDetail =
    (errorCode === 'REMOTE_OMP_HASH_MISMATCH' && candidate?.cause === 'checksum') ||
    (errorCode === 'REMOTE_OMP_DOWNLOAD_FAILED' && candidate?.cause !== 'checksum')
      ? candidate
      : undefined
  return {
    errorCode,
    retryable: isRetryable(error),
    ...(errorDetail ? { errorDetail } : {})
  }
}

function createStopReason(): Error {
  return new Error('运行已停止')
}

function runDurationMs(run: SessionRun, endedAt: string): number {
  const started = Date.parse(run.startedAt)
  const ended = Date.parse(endedAt)
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return 0
  return Math.max(0, ended - started)
}

export class SessionRunnerRegistry {
  private readonly maxActiveRuns: number
  private readonly activeRuns = new Map<string, MutableSessionRun>()
  private readonly approvalStates = new WeakMap<SessionRun, RunApprovalState>()
  private readonly onSessionEvent?: (sessionId: string, event: StoredSessionEvent) => void
  private readonly onRunSettled?: (sessionId: string) => void

  constructor(options: SessionRunnerRegistryOptions = {}) {
    this.maxActiveRuns = options.maxActiveRuns ?? DEFAULT_MAX_ACTIVE_RUNS
    this.onSessionEvent = options.onSessionEvent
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

  getActiveRun(sessionId: string): SessionRun | null {
    return this.activeRuns.get(sessionId) ?? null
  }

  getActiveRuns(): SessionRun[] {
    return [...this.activeRuns.values()]
  }

  /** Persist pre-session kernel deployment progress against the Phi run that is waiting for it. */
  reportRemoteKernelDeployment(sessionId: string, progress: RemoteKernelDeploymentProgress): void {
    const run = this.activeRuns.get(sessionId)
    if (!run || run.signal.aborted) return
    this.appendEvent(sessionId, {
      type: 'remote_kernel_deployment_progress',
      runId: run.runId,
      phase: progress.phase,
      ...(progress.file ? { file: progress.file } : {}),
      ...(progress.variant ? { variant: progress.variant } : {}),
      ...(progress.bytesTransferred !== undefined
        ? { bytesTransferred: progress.bytesTransferred }
        : {}),
      ...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {})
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
      if (state.terminal.has(approvalId)) return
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
    state: RunApprovalState
  ): SessionManifestPatch | undefined {
    if (this.activeRuns.get(parent.sessionId) !== parent || parent.signal.aborted) return undefined
    const pending = state.pending.size + state.mainPending.size > 0
    parent.status = pending ? 'needs_approval' : 'running'
    return {
      status: parent.status,
      unreadKind: pending ? 'approval' : null
    }
  }
  private applyApprovalState(parent: SessionRun, state: RunApprovalState): void {
    const patch = this.approvalManifestPatch(parent, state)
    if (patch) updateSessionManifest(parent.sessionId, patch)
  }

  private settleRunSuccess(
    input: StartSessionRunInput,
    run: MutableSessionRun
  ): StoredSessionEvent {
    const recordedFailure = run.signal.aborted ? undefined : input.getRecordedFailure?.()
    if (recordedFailure) {
      const failedAt = new Date().toISOString()
      const errorText = redactedErrorMessage(recordedFailure)
      run.outcome = 'failed'
      const terminalEvent = this.appendEvent(
        input.sessionId,
        {
          type: 'run_failed',
          runId: input.runId,
          createdAt: failedAt,
          durationMs: runDurationMs(run, failedAt),
          errorMessage: errorText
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
        metadata: { error: errorText }
      })
      return terminalEvent
    }

    const completedAt = new Date().toISOString()
    run.outcome = run.signal.aborted ? 'stopped' : 'completed'
    const terminalEvent = this.appendEvent(
      input.sessionId,
      {
        type: run.outcome === 'stopped' ? 'run_interrupted' : 'run_completed',
        runId: input.runId,
        createdAt: completedAt,
        durationMs: runDurationMs(run, completedAt)
      },
      {
        status: run.outcome === 'completed' ? 'completed_unread' : 'idle',
        currentRunId: undefined,
        currentRunStartedAt: undefined,
        unreadKind: run.outcome === 'completed' ? 'completed' : null,
        lastRunOutcome: run.outcome
      }
    )
    writeAppLog({
      event: run.outcome === 'stopped' ? 'run_interrupted' : 'run_completed',
      sessionId: input.sessionId,
      runId: input.runId
    })
    return terminalEvent
  }

  private settleRunError(
    input: StartSessionRunInput,
    run: MutableSessionRun,
    error: unknown
  ): StoredSessionEvent {
    const completedAt = new Date().toISOString()
    const errorText = redactedErrorMessage(error)
    run.outcome = run.signal.aborted ? 'stopped' : 'failed'
    const terminalEvent = this.appendEvent(
      input.sessionId,
      {
        type: run.outcome === 'stopped' ? 'run_interrupted' : 'run_failed',
        runId: input.runId,
        createdAt: completedAt,
        durationMs: runDurationMs(run, completedAt),
        errorMessage: errorText,
        ...failureFields(error)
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
      event: run.outcome === 'stopped' ? 'run_interrupted' : 'run_failed',
      sessionId: input.sessionId,
      runId: input.runId,
      metadata: run.outcome === 'failed' ? { error: errorText } : undefined
    })
    return terminalEvent
  }

  private finalizeRun(
    input: StartSessionRunInput,
    run: MutableSessionRun,
    terminalEvent: StoredSessionEvent | undefined
  ): void {
    // The terminal event and settled manifest are durable before the planning taint is removed.
    // A crash or failed cleanup leaves the marker in place and recovery read-only.
    if (terminalEvent) {
      try {
        const settled = findPhiSessionById(input.sessionId)
        if (settled && settled.lastRunOutcome === run.outcome) {
          clearPendingRemoteAutoPlanAfterTurn({
            directory: getSessionDir(input.sessionId),
            phiSessionId: input.sessionId,
            runId: input.runId,
            settledRunId: settled.currentRunId,
            terminalEventRunId: terminalEvent.runId ?? ''
          })
        }
      } catch {
        // A retained marker safely constrains recovery; settlement must still finish.
      }
    }
    this.approvalStates.delete(run)
    if (this.activeRuns.get(input.sessionId) === run) {
      this.activeRuns.delete(input.sessionId)
    }
    try {
      this.onRunSettled?.(input.sessionId)
    } catch {
      // A sidebar update must never turn a completed run into a rejected promise.
    }
  }

  startRun(input: StartSessionRunInput): SessionRun {
    if (this.activeRuns.has(input.sessionId)) {
      throw new Error('会话正在运行')
    }
    if (this.activeRuns.size >= this.maxActiveRuns) {
      throw new Error('运行中的会话已达上限')
    }

    const controller = new AbortController()
    const startedAt = new Date().toISOString()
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
    writeAppLog({
      event: 'run_started',
      sessionId: input.sessionId,
      runId: input.runId
    })

    const run: MutableSessionRun = {
      sessionId: input.sessionId,
      runId: input.runId,
      signal: controller.signal,
      controller,
      startedAt,
      status: 'running',
      done: Promise.resolve()
    }

    let terminalEvent: StoredSessionEvent | undefined
    run.done = Promise.resolve()
      .then(() => input.execute({ signal: controller.signal }))
      .then(() => {
        terminalEvent = this.settleRunSuccess(input, run)
      })
      .catch((error) => {
        terminalEvent = this.settleRunError(input, run, error)
      })
      .finally(() => {
        this.finalizeRun(input, run, terminalEvent)
      })

    this.activeRuns.set(input.sessionId, run)
    return run
  }

  markNeedsApproval(
    sessionId: string,
    approvalId: string,
    metadata: { toolName?: string; summary?: string } = {}
  ): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return

    const state = this.approvalState(run)
    state.mainPending.add(approvalId)
    const patch = this.approvalManifestPatch(run, state)
    this.appendEvent(
      sessionId,
      {
        type: 'approval_requested',
        runId: run.runId,
        approvalId,
        ...metadata
      },
      patch
    )
    writeAppLog({
      event: 'approval_requested',
      sessionId,
      runId: run.runId,
      metadata: {
        approvalId,
        toolName: metadata.toolName,
        summary: metadata.summary
      }
    })
  }

  markApprovalApproved(sessionId: string, approvalId: string): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return

    const state = this.approvalState(run)
    state.mainPending.delete(approvalId)
    const patch = this.approvalManifestPatch(run, state)
    this.appendEvent(
      sessionId,
      {
        type: 'approval_approved',
        runId: run.runId,
        approvalId
      },
      patch
    )
    writeAppLog({
      event: 'approval_approved',
      sessionId,
      runId: run.runId,
      metadata: { approvalId }
    })
  }

  markApprovalDenied(sessionId: string, approvalId: string): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return
    const state = this.approvalState(run)
    state.mainPending.delete(approvalId)
    const patch = this.approvalManifestPatch(run, state)

    this.appendEvent(
      sessionId,
      {
        type: 'approval_denied',
        runId: run.runId,
        approvalId
      },
      patch
    )
    writeAppLog({
      level: 'warn',
      event: 'approval_denied',
      sessionId,
      runId: run.runId,
      metadata: { approvalId }
    })
  }

  markApprovalCancelled(sessionId: string, approvalId: string): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return
    const state = this.approvalState(run)
    state.mainPending.delete(approvalId)
    const patch = this.approvalManifestPatch(run, state)

    this.appendEvent(
      sessionId,
      {
        type: 'approval_cancelled',
        runId: run.runId,
        approvalId
      },
      patch
    )
    writeAppLog({
      event: 'approval_cancelled',
      sessionId,
      runId: run.runId,
      metadata: { approvalId }
    })
  }

  markNeedsInput(
    sessionId: string,
    interactionId: string,
    metadata: { kind?: string; message?: string } = {}
  ): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return

    run.status = 'needs_input'
    this.appendEvent(
      sessionId,
      {
        type: 'input_requested',
        runId: run.runId,
        interactionId,
        ...metadata
      },
      {
        status: 'needs_input',
        unreadKind: 'input'
      }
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

  markInputAnswered(sessionId: string, interactionId: string): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return

    run.status = 'running'
    this.appendEvent(
      sessionId,
      {
        type: 'input_answered',
        runId: run.runId,
        interactionId
      },
      {
        status: 'running',
        unreadKind: null
      }
    )
    writeAppLog({
      event: 'input_answered',
      sessionId,
      runId: run.runId,
      metadata: { interactionId }
    })
  }

  markInputCancelled(sessionId: string, interactionId: string): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return

    run.status = 'running'
    this.appendEvent(
      sessionId,
      {
        type: 'input_cancelled',
        runId: run.runId,
        interactionId
      },
      {
        status: 'running',
        unreadKind: null
      }
    )
    writeAppLog({
      event: 'input_cancelled',
      sessionId,
      runId: run.runId,
      metadata: { interactionId }
    })
  }

  markRunning(sessionId: string): void {
    const run = this.activeRuns.get(sessionId)
    if (!run) return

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

  stopRun(sessionId: string): void {
    const run = this.activeRuns.get(sessionId)
    if (!run || run.signal.aborted) return
    run.controller.abort(createStopReason())
  }

  stopAll(): void {
    for (const run of this.activeRuns.values()) {
      if (!run.signal.aborted) {
        run.controller.abort(createStopReason())
      }
    }
  }
}
