import type { AgentEventSummary, SessionRuntimeState } from '../types'

export function sessionStatusIsBusy(
  session: Pick<SessionRuntimeState, 'status'> | null | undefined
): boolean {
  return (
    session?.status === 'queued' ||
    session?.status === 'running' ||
    session?.status === 'needs_approval' ||
    session?.status === 'needs_input'
  )
}

export function idleSessionRuntimeState(): SessionRuntimeState {
  return { status: 'idle', unreadKind: null }
}

export function sessionRuntimeStateFrom(
  input: Partial<SessionRuntimeState> | null | undefined
): SessionRuntimeState {
  const status = input?.status ?? 'idle'
  return {
    status,
    unreadKind: input?.unreadKind ?? null,
    lastRunOutcome: input?.lastRunOutcome,
    currentRunId: input?.currentRunId,
    currentRunStartedAt: input?.currentRunStartedAt,
    queuePosition: status === 'queued' ? input?.queuePosition : undefined,
    lastActivityAt: input?.lastActivityAt
  }
}

export function sessionRuntimeStateIsBusy(state: SessionRuntimeState | null | undefined): boolean {
  return sessionStatusIsBusy(state)
}

export function sessionRuntimeStatePausesQueue(
  state: SessionRuntimeState | null | undefined
): boolean {
  return (
    state?.lastRunOutcome === 'failed' ||
    state?.lastRunOutcome === 'stopped' ||
    state?.lastRunOutcome === 'interrupted'
  )
}

export function sessionRuntimeStateNeedsAcknowledgement(
  state: Pick<SessionRuntimeState, 'unreadKind'> | null | undefined
): boolean {
  return state?.unreadKind === 'completed' || state?.unreadKind === 'failed'
}

function sessionRuntimeStateHasTerminalSignal(state: SessionRuntimeState): boolean {
  return (
    state.status === 'failed' ||
    state.status === 'completed_unread' ||
    state.unreadKind === 'failed' ||
    state.unreadKind === 'completed' ||
    state.lastRunOutcome === 'completed' ||
    state.lastRunOutcome === 'failed' ||
    state.lastRunOutcome === 'interrupted' ||
    state.lastRunOutcome === 'stopped'
  )
}

export function mergeSessionRuntimeState(
  previous: SessionRuntimeState | null | undefined,
  incoming: Partial<SessionRuntimeState> | null | undefined,
  options: { preserveBusy?: boolean } = {}
): SessionRuntimeState {
  const next = sessionRuntimeStateFrom(incoming)
  if (!previous) return next

  const current = sessionRuntimeStateFrom(previous)
  const sameRun =
    !current.currentRunId || !next.currentRunId || current.currentRunId === next.currentRunId
  if (
    options.preserveBusy !== false &&
    sessionRuntimeStateIsBusy(current) &&
    !sessionRuntimeStateIsBusy(next)
  ) {
    if (sameRun && !sessionRuntimeStateHasTerminalSignal(next)) {
      return current
    }
  }
  // Never let a stale queued snapshot regress a run that has already dequeued into execution.
  if (
    options.preserveBusy !== false &&
    sameRun &&
    current.status !== 'queued' &&
    sessionRuntimeStateIsBusy(current) &&
    next.status === 'queued'
  ) {
    return current
  }
  // Preserve live queue position when a persisted refresh omits the in-memory rank for the same run.
  if (
    sameRun &&
    current.status === 'queued' &&
    next.status === 'queued' &&
    next.queuePosition === undefined &&
    current.queuePosition !== undefined
  ) {
    return { ...next, queuePosition: current.queuePosition }
  }

  return next
}

export function sessionRuntimeStatesEqual(
  left: SessionRuntimeState | null | undefined,
  right: SessionRuntimeState | null | undefined
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.status === right.status &&
    left.unreadKind === right.unreadKind &&
    left.lastRunOutcome === right.lastRunOutcome &&
    left.currentRunId === right.currentRunId &&
    left.currentRunStartedAt === right.currentRunStartedAt &&
    left.queuePosition === right.queuePosition &&
    left.lastActivityAt === right.lastActivityAt
  )
}

const RUNNING_RESUME_EVENTS = new Set([
  'approval_approved',
  'approval_denied',
  'run_resumed',
  'input_answered',
  'input_cancelled'
])

const WAIT_EVENT_STATES: Record<
  string,
  { status: SessionRuntimeState['status']; unreadKind: SessionRuntimeState['unreadKind'] }
> = {
  approval_requested: { status: 'needs_approval', unreadKind: 'approval' },
  input_requested: { status: 'needs_input', unreadKind: 'input' }
}

const TERMINAL_EVENT_STATES: Record<
  string,
  {
    status: SessionRuntimeState['status']
    unreadKind: SessionRuntimeState['unreadKind']
    lastRunOutcome: SessionRuntimeState['lastRunOutcome']
  }
> = {
  run_failed: { status: 'failed', unreadKind: 'failed', lastRunOutcome: 'failed' },
  run_completed: {
    status: 'completed_unread',
    unreadKind: 'completed',
    lastRunOutcome: 'completed'
  }
}

export function reduceSessionRuntimeState(
  previous: SessionRuntimeState,
  event: AgentEventSummary
): SessionRuntimeState {
  const timestamp = typeof event.createdAt === 'string' ? event.createdAt : previous.lastActivityAt
  const runId = typeof event.runId === 'string' ? event.runId : previous.currentRunId

  if (event.type === 'run_started') {
    const isQueued = event.queued === true
    const queuePosition =
      isQueued && typeof event.queuePosition === 'number' && Number.isFinite(event.queuePosition)
        ? event.queuePosition
        : undefined
    return {
      status: isQueued ? 'queued' : 'running',
      unreadKind: null,
      currentRunId: runId,
      currentRunStartedAt: timestamp,
      ...(queuePosition !== undefined ? { queuePosition } : {}),
      lastActivityAt: timestamp
    }
  }

  if (event.type === 'run_dequeued') {
    return {
      status: 'running',
      unreadKind: null,
      currentRunId: runId,
      currentRunStartedAt: timestamp,
      lastActivityAt: timestamp
    }
  }

  if (event.type === 'run_queue_updated') {
    if (
      previous.status === 'queued' &&
      (!runId || !previous.currentRunId || previous.currentRunId === runId) &&
      typeof event.queuePosition === 'number' &&
      Number.isFinite(event.queuePosition)
    ) {
      return {
        ...previous,
        queuePosition: event.queuePosition
      }
    }
    return previous
  }

  const waitState = WAIT_EVENT_STATES[event.type]
  if (waitState) {
    return {
      ...previous,
      ...waitState,
      queuePosition: undefined,
      currentRunId: runId,
      lastActivityAt: timestamp
    }
  }

  if (RUNNING_RESUME_EVENTS.has(event.type)) {
    return {
      ...previous,
      status: 'running',
      unreadKind: null,
      queuePosition: undefined,
      currentRunId: runId,
      lastActivityAt: timestamp
    }
  }

  const terminalState = TERMINAL_EVENT_STATES[event.type]
  if (terminalState) {
    return { ...terminalState, lastActivityAt: timestamp }
  }

  if (event.type === 'run_interrupted' || event.type === 'approval_cancelled') {
    return {
      status: 'idle',
      unreadKind: null,
      lastRunOutcome: event.type === 'run_interrupted' ? 'interrupted' : previous.lastRunOutcome,
      lastActivityAt: timestamp
    }
  }

  return previous
}
