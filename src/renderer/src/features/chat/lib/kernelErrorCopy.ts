import type { ProtocolErrorCode } from '../../../../../shared/kernel-protocol'
import { defineCopy } from '../../../lib/i18n'

export type KernelRecoveryAction = 'retry' | 'reopen' | 'reconnect' | 'refresh'

export interface KernelErrorPresentation {
  readonly code: ProtocolErrorCode
  readonly message: string
  readonly action: KernelRecoveryAction
  readonly actionLabel: string
}

const copy = defineCopy(
  {
    messages: {
      VERSION_UNSUPPORTED: 'This version of Phi cannot use the selected kernel.',
      NOT_NEGOTIATED: 'The kernel connection was not ready.',
      STALE_GENERATION: 'This request belongs to an older kernel connection.',
      NOT_CONTROLLER: 'Another connection currently controls this kernel.',
      UNKNOWN_METHOD: 'The running kernel does not support this operation.',
      INVALID_FRAME: 'The kernel received an invalid request.',
      INVALID_PARAMS: 'The kernel could not use these request parameters.',
      FRAME_TOO_LARGE: 'This request is too large for the kernel.',
      DUPLICATE_REQUEST: 'This request was already accepted.',
      SESSION_NOT_FOUND: 'The kernel session is no longer open.',
      SESSION_BUSY: 'This chat already has an active kernel operation.',
      MODEL_UNAVAILABLE: 'The selected model is unavailable.',
      MODEL_UNREACHABLE: 'Model access is temporarily unreachable.',
      MODEL_UNAUTHENTICATED: 'The selected model provider needs authentication.',
      MODEL_CONNECTION_LOST: 'The model connection was lost after output began.',
      CAPABILITY_UNAVAILABLE: 'This kernel capability is unavailable for the chat.',
      REPLAY_GAP: 'Some kernel events are no longer available for replay.',
      CANCELLED: 'The kernel operation was cancelled.',
      INTERNAL: 'The kernel could not complete the operation.'
    },
    actions: {
      retry: 'Try again.',
      reopen: 'Reopen the chat.',
      reconnect: 'Reconnect to the execution host.',
      refresh: 'Refresh the chat state.'
    }
  },
  {
    messages: {
      VERSION_UNSUPPORTED: '当前 Phi 版本无法使用所选内核。',
      NOT_NEGOTIATED: '内核连接尚未就绪。',
      STALE_GENERATION: '这次请求属于旧的内核连接。',
      NOT_CONTROLLER: '当前由另一个连接控制此内核。',
      UNKNOWN_METHOD: '正在运行的内核不支持此操作。',
      INVALID_FRAME: '内核收到的请求格式无效。',
      INVALID_PARAMS: '内核无法使用这些请求参数。',
      FRAME_TOO_LARGE: '这次请求超过了内核大小限制。',
      DUPLICATE_REQUEST: '这次请求已经被接受。',
      SESSION_NOT_FOUND: '内核会话已不再打开。',
      SESSION_BUSY: '此会话已有正在进行的内核操作。',
      MODEL_UNAVAILABLE: '所选模型当前不可用。',
      MODEL_UNREACHABLE: '暂时无法连接模型服务。',
      MODEL_UNAUTHENTICATED: '所选模型 Provider 需要重新认证。',
      MODEL_CONNECTION_LOST: '模型开始返回内容后连接中断。',
      CAPABILITY_UNAVAILABLE: '此会话当前无法使用该内核能力。',
      REPLAY_GAP: '部分内核事件已无法重放。',
      CANCELLED: '内核操作已取消。',
      INTERNAL: '内核未能完成此次操作。'
    },
    actions: {
      retry: '请重试。',
      reopen: '请重新打开会话。',
      reconnect: '请重新连接执行主机。',
      refresh: '请刷新会话状态。'
    }
  }
)

export const kernelRecoveryActions: Readonly<Record<ProtocolErrorCode, KernelRecoveryAction>> = {
  VERSION_UNSUPPORTED: 'reopen',
  NOT_NEGOTIATED: 'reconnect',
  STALE_GENERATION: 'reopen',
  NOT_CONTROLLER: 'reconnect',
  UNKNOWN_METHOD: 'refresh',
  INVALID_FRAME: 'refresh',
  INVALID_PARAMS: 'retry',
  FRAME_TOO_LARGE: 'retry',
  DUPLICATE_REQUEST: 'refresh',
  SESSION_NOT_FOUND: 'reopen',
  SESSION_BUSY: 'retry',
  MODEL_UNAVAILABLE: 'retry',
  MODEL_UNREACHABLE: 'reconnect',
  MODEL_UNAUTHENTICATED: 'retry',
  MODEL_CONNECTION_LOST: 'refresh',
  CAPABILITY_UNAVAILABLE: 'reopen',
  REPLAY_GAP: 'refresh',
  CANCELLED: 'retry',
  INTERNAL: 'retry'
}

const prefix = /\[PHI_KERNEL:([A-Z_]+)\]/u
const remoteModelUnavailableDetail = 'Selected remote kernel model is unavailable.'
const remoteModelUnavailableCopy = defineCopy(
  {
    message: `${remoteModelUnavailableDetail} Choose another model for this remote project.`
  },
  {
    message: `所选模型不适用于远程项目，请选择其他模型。详细信息：${remoteModelUnavailableDetail}`
  }
)

const historyMissingCopy = defineCopy(
  {
    message: (recordedUnder: string) =>
      `This conversation's history was not found in the current data directory. It was recorded under ${recordedUnder}.`
  },
  {
    message: (recordedUnder: string) =>
      `在当前数据目录中找不到这段对话的历史记录（原记录位于 ${recordedUnder}）。`
  }
)

const planActionCopy = defineCopy(
  {
    'Wait for the current conversation turn or plan review to finish before replanning.':
      'Wait for the current conversation turn or plan review to finish before replanning.',
    'The plan must be fully paused before replanning.':
      'The plan must be fully paused before replanning.',
    'A plan run operation is already in progress.': 'A plan run operation is already in progress.',
    'A replan is already in progress.': 'A replan is already in progress.',
    'Plan replan limit has been reached.': 'Plan replan limit has been reached.',
    'Plan replan mode is unavailable.': 'Plan replan mode is unavailable.',
    'The plan run is no longer active.': 'The plan run is no longer active.',
    'This step cannot be retried in the current plan state.':
      'This step cannot be retried in the current plan state.',
    'This step cannot be skipped in the current plan state.':
      'This step cannot be skipped in the current plan state.'
  },
  {
    'Wait for the current conversation turn or plan review to finish before replanning.':
      '请等待当前对话轮次或计划审核完成后再重新规划。',
    'The plan must be fully paused before replanning.': '请先等待计划完全暂停后再重新规划。',
    'A plan run operation is already in progress.': '当前已有计划操作正在进行中，请稍后再试。',
    'A replan is already in progress.': '当前已有重新规划正在进行中。',
    'Plan replan limit has been reached.': '已达到计划重新规划次数上限。',
    'Plan replan mode is unavailable.': '当前无法进入计划重新规划模式。',
    'The plan run is no longer active.': '该计划执行已结束或不再处于活动状态。',
    'This step cannot be retried in the current plan state.': '当前计划状态下无法重试此步骤。',
    'This step cannot be skipped in the current plan state.': '当前计划状态下无法跳过此步骤。'
  }
)

type PlanActionCopyKey = keyof typeof planActionCopy

const planActionPrefix = /\[PHI_KERNEL:(SESSION_BUSY|INVALID_PARAMS)\]\s+(.+)$/u

// The main process appends this machine token because IPC carries only the error message.
const historyMissingMarker = /\[reason:kernel_history_missing\](?: \[recorded:([^\]\s]+)\])?/u

/** Dedicated copy for a local kernel history recorded under a different data directory. */
export function localizeKernelHistoryMissingMessage(message: string): string | undefined {
  const match = historyMissingMarker.exec(message)
  const encodedRecordedUnder = match?.[1]
  if (!encodedRecordedUnder) return undefined
  let recordedUnder: string
  try {
    recordedUnder = decodeURIComponent(encodedRecordedUnder)
  } catch {
    return undefined
  }
  return historyMissingCopy.message(recordedUnder)
}

function localizePlanActionKernelMessage(message: string): string | undefined {
  const detail = planActionPrefix.exec(message)?.[2]?.trim()
  if (!detail || !Object.hasOwn(planActionCopy, detail)) return undefined
  return planActionCopy[detail as PlanActionCopyKey]
}

export function kernelErrorPresentationFromCode(
  code: unknown
): KernelErrorPresentation | undefined {
  if (typeof code !== 'string' || !Object.hasOwn(kernelRecoveryActions, code)) return undefined
  const typed = code as ProtocolErrorCode
  const action = kernelRecoveryActions[typed]
  return {
    code: typed,
    message: copy.messages[typed],
    action,
    actionLabel: copy.actions[action]
  }
}

export function kernelErrorPresentation(error: unknown): KernelErrorPresentation | undefined {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const base = kernelErrorPresentationFromCode(message.match(prefix)?.[1])
  if (!base) return undefined
  const planAction = localizePlanActionKernelMessage(message)
  return planAction ? { ...base, message: planAction } : base
}

export function localizeKernelError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const historyMissing = localizeKernelHistoryMissingMessage(message)
  if (historyMissing) return new Error(historyMissing)
  const planAction = localizePlanActionKernelMessage(message)
  if (planAction) return new Error(planAction)
  const presentation = kernelErrorPresentation(error)
  if (presentation) return new Error(`${presentation.message} ${presentation.actionLabel}`)
  return message.endsWith(remoteModelUnavailableDetail)
    ? new Error(remoteModelUnavailableCopy.message)
    : error
}
