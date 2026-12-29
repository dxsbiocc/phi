import {
  classifyLocalDatabaseError,
  classifyProviderError,
  isGenericProviderErrorMessage,
  mergeProviderErrorDetails,
  parseProviderErrorDetail,
  type ProviderErrorDetail,
  type ProviderErrorKind
} from '../../../shared/providerErrors'
import { providerErrorCopy } from './providerErrorCopy'

export type ProviderErrorAction = 'providerSettings' | null

export interface ProviderErrorDisplay {
  title: string
  description: string
  rawMessage: string
  showRawMessage: boolean
  /** Redacted diagnostic text for the collapsed-by-default technical details drawer. */
  technicalDetails?: string
  action: ProviderErrorAction
  actionLabel?: string
}

const SENSITIVE_ERROR_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp
  readonly replacement: string
}> = [
  { pattern: /\borg-[A-Za-z0-9_-]+(?:<[^>\s]+>)?/g, replacement: '[redacted]' },
  { pattern: /\bak-[A-Za-z0-9_-]{8,}\b/g, replacement: '[redacted]' },
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replacement: '[redacted]' },
  { pattern: /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: '$1[redacted]' },
  {
    pattern:
      /\b([A-Za-z0-9_-]*(?:api[-_]?key|token|secret|password))(\s*[:=]\s*)(["']?)[^\s"',;)]+/gi,
    replacement: '$1$2$3[redacted]'
  }
]

export function redactProviderErrorMessage(message: string): string {
  return SENSITIVE_ERROR_PATTERNS.reduce(
    (current, { pattern, replacement }) => current.replace(pattern, replacement),
    message
  )
}

export function isProviderBillingError(message: string): boolean {
  return classifyProviderError({ message })?.kind === 'billing'
}

function buildTechnicalDetails(
  rawMessage: string,
  detail: ProviderErrorDetail | undefined,
  includeRawMessage: boolean
): string | undefined {
  const lines: string[] = []
  const metaParts: string[] = []
  if (detail?.provider) metaParts.push(`Provider: ${detail.provider}`)
  if (detail?.model) metaParts.push(`Model: ${detail.model}`)
  if (detail?.httpStatus !== undefined) metaParts.push(`HTTP ${detail.httpStatus}`)
  if (metaParts.length > 0) lines.push(metaParts.join(' · '))
  if (includeRawMessage && rawMessage && !isGenericProviderErrorMessage(rawMessage)) {
    lines.push(rawMessage)
  }
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** Kernel lock contention (src/kernel/protocol/errors.ts WRITER_BUSY_MESSAGES). */
function kernelLockDisplay(rawMessage: string): ProviderErrorDisplay | undefined {
  const olderKernelBusy = rawMessage.includes('An older Phi kernel is still running a task')
  if (!olderKernelBusy && !rawMessage.includes('Another Phi kernel is using this session')) {
    return undefined
  }
  return {
    title: providerErrorCopy.otherKernelTitle,
    description: olderKernelBusy
      ? providerErrorCopy.olderKernelBusyBody
      : providerErrorCopy.otherKernelBody,
    rawMessage,
    showRawMessage: false,
    action: null
  }
}

function kernelRestartedDisplay(rawMessage: string): ProviderErrorDisplay | undefined {
  if (
    !/Kernel instance changed from .+ to .+; in-flight run outcome is unconfirmed\./i.test(
      rawMessage
    )
  ) {
    return undefined
  }
  return {
    title: providerErrorCopy.kernelRestartedTitle,
    description: providerErrorCopy.kernelRestartedBody,
    rawMessage,
    showRawMessage: true,
    technicalDetails: rawMessage,
    action: null
  }
}

function remoteConnectionDisplay(rawMessage: string): ProviderErrorDisplay | undefined {
  if (
    !/Kernel recovery failed:|SSH connection (?:failed|timed out)|SSH server is unreachable|SSH jump host or proxy connection failed|Non-interactive SSH authentication failed|The SSH host key|SSH 连接中断|TRANSPORT_LOST/i.test(
      rawMessage
    )
  ) {
    return undefined
  }
  return {
    title: providerErrorCopy.remoteConnectionTitle,
    description: providerErrorCopy.remoteConnectionBody,
    rawMessage,
    showRawMessage: true,
    technicalDetails: rawMessage,
    action: null
  }
}

export function unwrapFailedResearchError(message: string): string {
  const trimmed = message.trim()
  const candidate = trimmed.startsWith('{')
    ? trimmed
    : trimmed.replace(/^(?:(?:[A-Za-z_$][\w$]*)?Error:\s*)+/u, '').trim()
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return trimmed
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.status === 'failed' &&
      typeof parsed.originalQuestion === 'string' &&
      typeof parsed.answer === 'string' &&
      parsed.answer.trim()
    ) {
      return parsed.answer.trim()
    }
  } catch {
    // Keep original error message when it is not a failed research handoff JSON.
  }
  return trimmed
}

function environmentBindingDisplay(rawMessage: string): ProviderErrorDisplay | undefined {
  if (
    !/\b(?:Environment binding failed:|Remote environment\b[^\n]*\b(?:has not been created|is not ready)|environments\.bindSession\b)/i.test(
      rawMessage
    )
  ) {
    return undefined
  }
  return {
    title: providerErrorCopy.environmentBindingTitle,
    description: providerErrorCopy.environmentBindingBody,
    rawMessage,
    showRawMessage: true,
    technicalDetails: rawMessage,
    action: null
  }
}

function localDatabaseDisplay(rawMessage: string): ProviderErrorDisplay | undefined {
  const kind = classifyLocalDatabaseError(rawMessage)
  if (!kind) return undefined
  return {
    title:
      kind === 'locked'
        ? providerErrorCopy.localDatabaseLockedTitle
        : providerErrorCopy.localDatabaseTitle,
    description:
      kind === 'locked'
        ? providerErrorCopy.localDatabaseLockedBody
        : providerErrorCopy.localDatabaseBody,
    rawMessage,
    showRawMessage: true,
    technicalDetails: rawMessage,
    action: null
  }
}

function runtimeTerminationDisplay(
  rawMessage: string,
  detail: ProviderErrorDetail | undefined
): ProviderErrorDisplay | undefined {
  if (
    rawMessage.includes('模型陷入重复或超长思考循环') ||
    /\bthinking[- ]loop\b|repetitive or excessively long thinking loop/i.test(rawMessage)
  ) {
    return {
      title: providerErrorCopy.thinkingLoopTitle,
      description: providerErrorCopy.thinkingLoopBody,
      rawMessage,
      showRawMessage: false,
      technicalDetails: buildTechnicalDetails(rawMessage, detail, true),
      action: null
    }
  }
  if (rawMessage.includes('模型输出达到长度上限被截断')) {
    return {
      title: providerErrorCopy.outputLengthLimitTitle,
      description: providerErrorCopy.outputLengthLimitBody,
      rawMessage,
      showRawMessage: false,
      technicalDetails: buildTechnicalDetails(rawMessage, detail, true),
      action: null
    }
  }
  if (rawMessage.includes('模型响应意外中断，未完成当前任务')) {
    return {
      title: providerErrorCopy.unexpectedAbortTitle,
      description: providerErrorCopy.unexpectedAbortBody,
      rawMessage,
      showRawMessage: false,
      technicalDetails: buildTechnicalDetails(rawMessage, detail, true),
      action: null
    }
  }
  return undefined
}

interface ProviderErrorKindSpec {
  readonly title: (provider?: string) => string
  readonly description: () => string
  readonly includeRaw: boolean
  readonly openSettings?: boolean
}

const PROVIDER_ERROR_SPECS: Record<ProviderErrorKind, ProviderErrorKindSpec> = {
  cursor_limit: {
    title: () => providerErrorCopy.cursorLimitTitle,
    description: () => providerErrorCopy.cursorLimitBody,
    includeRaw: false
  },
  cursor_transport: {
    title: () => providerErrorCopy.cursorTransportTitle,
    description: () => providerErrorCopy.cursorTransportBody,
    includeRaw: false
  },
  billing: {
    title: (p) =>
      p ? providerErrorCopy.billingTitleForProvider(p) : providerErrorCopy.billingTitle,
    description: () => providerErrorCopy.billingBody,
    includeRaw: false,
    openSettings: true
  },
  rate_limit: {
    title: (p) =>
      p ? providerErrorCopy.rateLimitTitleForProvider(p) : providerErrorCopy.rateLimitTitle,
    description: () => providerErrorCopy.rateLimitBody,
    includeRaw: true
  },
  authentication: {
    title: (p) =>
      p
        ? providerErrorCopy.authenticationTitleForProvider(p)
        : providerErrorCopy.authenticationTitle,
    description: () => providerErrorCopy.authenticationBody,
    includeRaw: true,
    openSettings: true
  },
  context_length: {
    title: () => providerErrorCopy.contextLengthTitle,
    description: () => providerErrorCopy.contextLengthBody,
    includeRaw: true
  },
  configuration: {
    title: (p) =>
      p ? providerErrorCopy.configurationTitleForProvider(p) : providerErrorCopy.configurationTitle,
    description: () => providerErrorCopy.configurationBody,
    includeRaw: true,
    openSettings: true
  },
  service_unavailable: {
    title: (p) =>
      p
        ? providerErrorCopy.serviceUnavailableTitleForProvider(p)
        : providerErrorCopy.serviceUnavailableTitle,
    description: () => providerErrorCopy.serviceUnavailableBody,
    includeRaw: true
  },
  network: {
    title: (p) =>
      p ? providerErrorCopy.networkTitleForProvider(p) : providerErrorCopy.networkTitle,
    description: () => providerErrorCopy.networkBody,
    includeRaw: true
  },
  unknown: {
    title: () => providerErrorCopy.requestFailed,
    description: () => providerErrorCopy.requestFailedBody,
    includeRaw: true
  }
}

function displayForProviderErrorKind(
  kind: ProviderErrorKind,
  rawMessage: string,
  detail: ProviderErrorDetail | undefined
): ProviderErrorDisplay {
  const spec = PROVIDER_ERROR_SPECS[kind] ?? PROVIDER_ERROR_SPECS.unknown
  const hasNonGenericRaw = !isGenericProviderErrorMessage(rawMessage)
  return {
    title: spec.title(detail?.provider),
    description: spec.description(),
    rawMessage,
    showRawMessage: spec.includeRaw && hasNonGenericRaw,
    technicalDetails: buildTechnicalDetails(rawMessage, detail, spec.includeRaw),
    action: spec.openSettings ? 'providerSettings' : null,
    ...(spec.openSettings ? { actionLabel: providerErrorCopy.configureProvider } : {})
  }
}

export interface ProviderErrorNoticeView {
  readonly title: string
  readonly detail: string
  readonly expandedBodyText: string | null
  readonly technicalDetails?: string
  readonly defaultExpandTechnicalDetails: boolean
  readonly action: ProviderErrorAction
  readonly actionLabel?: string
}

function firstLineTrimmed(text: string): string {
  return (text.trim().split('\n', 1)[0] ?? '').trim()
}

/**
 * Pure presentation view-model selector for error `NoticeRow` rendering in `ChatBubble`,
 * separating disclosure state derivation from JSX components.
 */
export function resolveProviderErrorNoticeView(
  message: string,
  structured?: ProviderErrorDetail
): ProviderErrorNoticeView {
  const display = getProviderErrorDisplay(message, structured)
  const detail = firstLineTrimmed(display.description)
  const trimmedRaw = display.rawMessage.trim()
  const trimmedDesc = display.description.trim()
  const hasDistinctRaw = display.showRawMessage && Boolean(trimmedRaw) && trimmedRaw !== trimmedDesc
  const isSingleLineDescription = trimmedDesc === detail
  const surfaceRawDirectlyOnExpand = isSingleLineDescription && hasDistinctRaw
  const trimmedTech = display.technicalDetails?.trim()
  const showTechnicalDrawer =
    Boolean(trimmedTech) && (!surfaceRawDirectlyOnExpand || trimmedTech !== trimmedRaw)
  const omitShortDuplicateDescription =
    isSingleLineDescription &&
    detail.length <= 42 &&
    !surfaceRawDirectlyOnExpand &&
    showTechnicalDrawer

  return {
    title: display.title,
    detail,
    expandedBodyText: omitShortDuplicateDescription
      ? null
      : surfaceRawDirectlyOnExpand
        ? display.rawMessage
        : display.description,
    ...(showTechnicalDrawer && display.technicalDetails
      ? { technicalDetails: display.technicalDetails }
      : {}),
    defaultExpandTechnicalDetails: true,
    action: display.action,
    ...(display.actionLabel ? { actionLabel: display.actionLabel } : {})
  }
}

export function getProviderErrorDisplay(
  message: string,
  structured?: ProviderErrorDetail
): ProviderErrorDisplay {
  const rawMessage = redactProviderErrorMessage(
    unwrapFailedResearchError(message) || providerErrorCopy.requestFailed
  )

  if (rawMessage.startsWith('AI 没有生成可插入内容')) {
    return {
      title: providerErrorCopy.notebookEmptyTitle,
      description: providerErrorCopy.notebookEmptyBody,
      rawMessage,
      showRawMessage: true,
      technicalDetails: rawMessage,
      action: null
    }
  }

  const parsedStructured = parseProviderErrorDetail(structured)
  const kernelDisplay =
    runtimeTerminationDisplay(rawMessage, parsedStructured) ??
    environmentBindingDisplay(rawMessage) ??
    localDatabaseDisplay(rawMessage) ??
    kernelLockDisplay(rawMessage) ??
    kernelRestartedDisplay(rawMessage) ??
    remoteConnectionDisplay(rawMessage)
  if (kernelDisplay) return kernelDisplay

  if (parsedStructured && parsedStructured.kind !== 'unknown') {
    return displayForProviderErrorKind(parsedStructured.kind, rawMessage, parsedStructured)
  }

  const classified = classifyProviderError({ message: rawMessage })
  const mergedDetail = mergeProviderErrorDetails(parsedStructured, classified)
  return displayForProviderErrorKind(mergedDetail?.kind ?? 'unknown', rawMessage, mergedDetail)
}
