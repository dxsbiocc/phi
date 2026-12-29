import {
  protocolErrorCodes,
  type JsonValue,
  type ProtocolError,
  type ProtocolErrorCode
} from '../../shared/kernel-protocol'

const protocolErrorCodeSet = new Set<string>(protocolErrorCodes)
const DESKTOP_CREDENTIAL_BROKER_REASON = 'desktop_credential_broker_not_connected'
const DESKTOP_CREDENTIAL_BROKER_MESSAGE = 'The desktop credential broker is not connected.'

const safeHandlerErrorMessages: Record<ProtocolErrorCode, string> = {
  VERSION_UNSUPPORTED: 'The requested protocol version is unsupported.',
  NOT_NEGOTIATED: 'The connection has not completed protocol negotiation.',
  STALE_GENERATION: 'The request belongs to an inactive controller generation.',
  NOT_CONTROLLER: 'The connection is not the active controller.',
  UNKNOWN_METHOD: 'The requested kernel method is unknown.',
  INVALID_FRAME: 'The request frame is invalid.',
  INVALID_PARAMS: 'The request parameters are invalid.',
  FRAME_TOO_LARGE: 'The request frame is too large.',
  DUPLICATE_REQUEST: 'The request id was already used on this connection.',
  SESSION_NOT_FOUND: 'The requested session was not found.',
  SESSION_BUSY: 'The requested session already has an active run.',
  MODEL_UNAVAILABLE: 'The requested model is unavailable.',
  MODEL_UNREACHABLE: 'Model access is temporarily unreachable.',
  MODEL_UNAUTHENTICATED: 'The requested model provider is not authenticated.',
  MODEL_CONNECTION_LOST: 'The model connection was lost after the response started.',
  CAPABILITY_UNAVAILABLE: 'The requested capability is unavailable.',
  REPLAY_GAP: 'The requested event range is no longer available.',
  CANCELLED: 'The request was cancelled.',
  INTERNAL: 'The kernel method failed internally.'
}

/**
 * A lock another kernel holds is not an active run here. Each reason keeps its own text, since
 * handler errors otherwise all read as the code's generic message.
 */
export const WRITER_BUSY_MESSAGES = {
  older_kernel_busy: 'An older Phi kernel is still running a task in this session.',
  other_kernel_owner: 'Another Phi kernel is using this session.'
} as const
type WriterBusyReason = keyof typeof WRITER_BUSY_MESSAGES

/**
 * Closed list of safe, actionable plan-action errors exposed across the kernel wire protocol.
 * Any unrecognized error continues to redact to INTERNAL so paths and internal state never leak.
 */
export const PLAN_ACTION_ERROR_MESSAGES = {
  conversation_streaming:
    'Wait for the current conversation turn or plan review to finish before replanning.',
  plan_not_paused: 'The plan must be fully paused before replanning.',
  operation_in_progress: 'A plan run operation is already in progress.',
  replan_in_progress: 'A replan is already in progress.',
  replan_limit_reached: 'Plan replan limit has been reached.',
  replan_unavailable: 'Plan replan mode is unavailable.',
  plan_not_active: 'The plan run is no longer active.',
  step_not_retryable: 'This step cannot be retried in the current plan state.',
  step_not_skippable: 'This step cannot be skipped in the current plan state.'
} as const
export type PlanActionErrorReason = keyof typeof PLAN_ACTION_ERROR_MESSAGES
export type PlanActionKind = 'enterPlan' | 'replan' | 'retryStep' | 'skipStep' | 'stop'

const PLAN_STEP_TRANSITION_ERROR = /^Plan step "[^"]+" (?:cannot transition from |does not exist\.)/

const exactPlanActionErrors: Readonly<
  Record<string, { code: 'SESSION_BUSY' | 'INVALID_PARAMS'; reason: PlanActionErrorReason }>
> = {
  [PLAN_ACTION_ERROR_MESSAGES.conversation_streaming]: {
    code: 'SESSION_BUSY',
    reason: 'conversation_streaming'
  },
  [PLAN_ACTION_ERROR_MESSAGES.plan_not_paused]: {
    code: 'SESSION_BUSY',
    reason: 'plan_not_paused'
  },
  'Remaining steps can be replaced only while paused.': {
    code: 'SESSION_BUSY',
    reason: 'plan_not_paused'
  },
  'Only a running plan can be paused.': {
    code: 'SESSION_BUSY',
    reason: 'plan_not_paused'
  },
  [PLAN_ACTION_ERROR_MESSAGES.operation_in_progress]: {
    code: 'SESSION_BUSY',
    reason: 'operation_in_progress'
  },
  'Approved plan replacement is already in progress.': {
    code: 'SESSION_BUSY',
    reason: 'operation_in_progress'
  },
  'An unresolved launch cannot be stopped safely.': {
    code: 'SESSION_BUSY',
    reason: 'operation_in_progress'
  },
  'An unknown remote launch must be reconciled before changing plan steps.': {
    code: 'SESSION_BUSY',
    reason: 'operation_in_progress'
  },
  'An unknown remote launch must be reconciled before replanning.': {
    code: 'SESSION_BUSY',
    reason: 'operation_in_progress'
  },
  [PLAN_ACTION_ERROR_MESSAGES.replan_in_progress]: {
    code: 'SESSION_BUSY',
    reason: 'replan_in_progress'
  },
  'A replan is in progress for this plan run.': {
    code: 'SESSION_BUSY',
    reason: 'replan_in_progress'
  },
  'Plan replan mode is already active in a conversation.': {
    code: 'SESSION_BUSY',
    reason: 'replan_in_progress'
  },
  [PLAN_ACTION_ERROR_MESSAGES.replan_limit_reached]: {
    code: 'INVALID_PARAMS',
    reason: 'replan_limit_reached'
  },
  [PLAN_ACTION_ERROR_MESSAGES.replan_unavailable]: {
    code: 'INVALID_PARAMS',
    reason: 'replan_unavailable'
  },
  'Plan replan mode cannot be cancelled.': {
    code: 'INVALID_PARAMS',
    reason: 'replan_unavailable'
  },
  'The conversation runtime is not running; open the conversation to continue the plan.': {
    code: 'INVALID_PARAMS',
    reason: 'replan_unavailable'
  },
  'Plan execution mode requires a structured proposal handler': {
    code: 'INVALID_PARAMS',
    reason: 'replan_unavailable'
  },
  'Plan mode requires the built-in write tool': {
    code: 'INVALID_PARAMS',
    reason: 'replan_unavailable'
  },
  [PLAN_ACTION_ERROR_MESSAGES.plan_not_active]: {
    code: 'INVALID_PARAMS',
    reason: 'plan_not_active'
  },
  'Plan review is no longer active.': {
    code: 'INVALID_PARAMS',
    reason: 'plan_not_active'
  },
  'Plan replan request is no longer active for this conversation.': {
    code: 'INVALID_PARAMS',
    reason: 'plan_not_active'
  },
  'Plan replan request was cancelled.': {
    code: 'INVALID_PARAMS',
    reason: 'plan_not_active'
  },
  [PLAN_ACTION_ERROR_MESSAGES.step_not_retryable]: {
    code: 'INVALID_PARAMS',
    reason: 'step_not_retryable'
  },
  'A step can retry only while paused.': {
    code: 'INVALID_PARAMS',
    reason: 'step_not_retryable'
  },
  [PLAN_ACTION_ERROR_MESSAGES.step_not_skippable]: {
    code: 'INVALID_PARAMS',
    reason: 'step_not_skippable'
  }
}

export function writerBusyProtocolError(error: Error): ProtocolError {
  const olderBusy =
    'olderKernelBusy' in error &&
    error.olderKernelBusy !== null &&
    typeof error.olderKernelBusy === 'object'
      ? (error.olderKernelBusy as {
          reason?: unknown
          holderPid?: unknown
          holderStartedAt?: unknown
          otherLockedSessions?: unknown
        })
      : undefined
  const reason: WriterBusyReason =
    error.message === WRITER_BUSY_MESSAGES.older_kernel_busy ||
    olderBusy?.reason === 'older_kernel_busy'
      ? 'older_kernel_busy'
      : 'other_kernel_owner'
  if (
    reason === 'older_kernel_busy' &&
    typeof olderBusy?.holderPid === 'number' &&
    Number.isSafeInteger(olderBusy.holderPid) &&
    olderBusy.holderPid > 0 &&
    typeof olderBusy.holderStartedAt === 'string' &&
    olderBusy.holderStartedAt.length > 0
  ) {
    return makeProtocolError('SESSION_BUSY', WRITER_BUSY_MESSAGES[reason], {
      reason,
      holderPid: olderBusy.holderPid,
      holderStartedAt: olderBusy.holderStartedAt,
      otherLockedSessions:
        typeof olderBusy.otherLockedSessions === 'number' &&
        Number.isSafeInteger(olderBusy.otherLockedSessions) &&
        olderBusy.otherLockedSessions >= 0
          ? olderBusy.otherLockedSessions
          : 0
    })
  }
  return makeProtocolError('SESSION_BUSY', WRITER_BUSY_MESSAGES[reason], { reason })
}

function isProtocolError(value: unknown): value is ProtocolError {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as Partial<ProtocolError>
  return (
    typeof candidate.code === 'string' &&
    protocolErrorCodeSet.has(candidate.code) &&
    typeof candidate.message === 'string' &&
    candidate.message.length > 0
  )
}

export function planActionProtocolError(
  error: unknown,
  action?: PlanActionKind
): ProtocolError | undefined {
  if (isProtocolError(error)) return error
  const message =
    error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : ''
  if (!message) return undefined
  const exact = Object.hasOwn(exactPlanActionErrors, message)
    ? exactPlanActionErrors[message]
    : undefined
  if (exact) {
    return makeProtocolError(exact.code, PLAN_ACTION_ERROR_MESSAGES[exact.reason], {
      reason: exact.reason
    })
  }
  if (message.startsWith('Plan run not found:') || message.startsWith('Plan run is already ')) {
    return makeProtocolError('INVALID_PARAMS', PLAN_ACTION_ERROR_MESSAGES.plan_not_active, {
      reason: 'plan_not_active'
    })
  }
  if (PLAN_STEP_TRANSITION_ERROR.test(message)) {
    const reason: PlanActionErrorReason =
      action === 'skipStep' ? 'step_not_skippable' : 'step_not_retryable'
    return makeProtocolError('INVALID_PARAMS', PLAN_ACTION_ERROR_MESSAGES[reason], { reason })
  }
  return undefined
}

function writerBusyMessage(detail: JsonValue | undefined): string | undefined {
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return undefined
  const reason = detail.reason
  return typeof reason === 'string' && Object.hasOwn(WRITER_BUSY_MESSAGES, reason)
    ? WRITER_BUSY_MESSAGES[reason as WriterBusyReason]
    : undefined
}

function planActionMessage(detail: JsonValue | undefined): string | undefined {
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return undefined
  const reason = detail.reason
  return typeof reason === 'string' && Object.hasOwn(PLAN_ACTION_ERROR_MESSAGES, reason)
    ? PLAN_ACTION_ERROR_MESSAGES[reason as PlanActionErrorReason]
    : undefined
}

export function makeProtocolError(
  code: ProtocolErrorCode,
  message: string,
  detail?: JsonValue
): ProtocolError {
  return detail === undefined ? { code, message } : { code, message, detail }
}

export function sanitizedRunFailureDetail(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value)
  const sanitized = message
    .replace(/(?:[A-Za-z]:[\\/]|\/)(?:[^\s:]+[\\/])*[^\s:]*/g, '<path>')
    .trim()
  return (sanitized || 'Run failed before completion.').slice(0, 1024)
}

function disabledCauseMessage(detail: JsonValue | undefined): string | undefined {
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return undefined
  if (Object.keys(detail).length !== 1 || typeof detail.disabledCause !== 'string') return undefined
  const cleaned = detail.disabledCause
    .replace(/(^|[\s"'([{=])(?:[A-Za-z]:[\\/]|\/)(?:[^\s:"')\]}]+[\\/])*[^\s:"')\]}]+/g, '$1<path>')
    .trim()
    .slice(0, 256)
  return cleaned || undefined
}

export function normalizeHandlerError(value: unknown): ProtocolError | undefined {
  if (!isProtocolError(value)) return undefined
  const error = value
  const detail = error.detail
  const brokerDisconnected =
    error.code === 'MODEL_UNAUTHENTICATED' &&
    detail !== null &&
    typeof detail === 'object' &&
    !Array.isArray(detail) &&
    Object.keys(detail).length === 1 &&
    detail.reason === DESKTOP_CREDENTIAL_BROKER_REASON
  const disabledCause =
    error.code === 'MODEL_UNAUTHENTICATED' ? disabledCauseMessage(detail) : undefined
  const reasonMessage =
    error.code === 'SESSION_BUSY'
      ? (writerBusyMessage(detail) ?? planActionMessage(detail))
      : error.code === 'INVALID_PARAMS'
        ? planActionMessage(detail)
        : undefined
  return {
    ...error,
    message: brokerDisconnected
      ? DESKTOP_CREDENTIAL_BROKER_MESSAGE
      : (disabledCause ?? reasonMessage ?? safeHandlerErrorMessages[error.code])
  }
}
