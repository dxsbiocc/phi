import { errorMessage } from '../../../shared/errorCodes'
import {
  classifyProviderError,
  isGenericProviderErrorMessage,
  parseProviderErrorDetail,
  type ProviderErrorDetail,
  type ProviderErrorKind
} from '../../../shared/providerErrors'
import { getUiLanguage } from './i18n'
import {
  getProviderErrorDisplay,
  redactProviderErrorMessage,
  unwrapFailedResearchError
} from './providerErrors'
import { userFacingErrorCopy } from './userFacingErrorCopy'

const REMOTE_METHOD_PREFIX = /^Error invoking remote method ['"][^'"]+['"]:\s*/u
const ERROR_PREFIX = /^(?:(?:[A-Za-z_$][\w$]*)?Error:\s*)+/u
const STACK_TRACE_TAIL = /\r?\n\s+at\s+[\s\S]*$/u

const TRANSLATABLE_PROVIDER_KINDS = new Set<ProviderErrorKind>([
  'billing',
  'cursor_limit',
  'cursor_transport',
  'rate_limit',
  'authentication',
  'configuration',
  'context_length',
  'service_unavailable',
  'network'
])

const INTERNAL_RUNTIME_ERROR_PATTERN =
  /\b(?:Cannot read properties of|Cannot set properties of|is not a function|is not defined|Maximum call stack size exceeded|Object has been destroyed|ERR_IPC_CHANNEL_CLOSED|EISDIR|ENOTDIR|EBUSY|EMFILE)\b/i

const SYSTEM_ERROR_RULES: ReadonlyArray<{
  readonly pattern: RegExp
  readonly message: () => string
}> = [
  {
    pattern: /\b(?:ECONNREFUSED|EHOSTUNREACH)\b/i,
    message: () => userFacingErrorCopy.connectionRefused
  },
  {
    pattern: /\b(?:ENOTFOUND|EAI_AGAIN)\b/i,
    message: () => userFacingErrorCopy.hostNotFound
  },
  {
    pattern: /\b(?:ETIMEDOUT|AbortError)\b|request\s+timed?\s*out/i,
    message: () => userFacingErrorCopy.timedOut
  },
  {
    pattern: /\b(?:ECONNRESET|EPIPE)\b|fetch\s+failed|socket\s+hang\s+up|network\s+error/i,
    message: () => userFacingErrorCopy.networkInterrupted
  },
  {
    pattern: /\b(?:EACCES|EPERM)\b/i,
    message: () => userFacingErrorCopy.permissionDenied
  },
  {
    pattern: /\bENOENT\b/i,
    message: () => userFacingErrorCopy.notFound
  },
  {
    pattern: /\bENOSPC\b/i,
    message: () => userFacingErrorCopy.diskFull
  },
  {
    pattern:
      /Unexpected\s+token\b|Unexpected\s+end\s+of\s+JSON\s+input|JSON\.parse|is\s+not\s+valid\s+JSON/i,
    message: () => userFacingErrorCopy.invalidResponseFormat
  },
  {
    pattern: /\bSQLITE_BUSY\b|database\s+is\s+locked/i,
    message: () => userFacingErrorCopy.localDatabaseLocked
  },
  {
    pattern:
      /\bSQLiteError\b|\bSQLITE_[A-Z_]+\b|Database\s+"[^"]+"\s*:|no\s+such\s+(?:table|column)\s*:|unable\s+to\s+open\s+database\s+file|database\s+disk\s+image\s+is\s+malformed|malformed\s+database\s+schema/i,
    message: () => userFacingErrorCopy.localDatabaseError
  }
]

function extractRawMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (typeof cause === 'string') return cause
  if (cause === null || cause === undefined) return ''
  return errorMessage(cause)
}

function stripIpcAndStack(raw: string): string {
  return raw.trim().replace(STACK_TRACE_TAIL, '').replace(REMOTE_METHOD_PREFIX, '').trim()
}

function stripErrorClassPrefixes(raw: string): string {
  return raw.replace(ERROR_PREFIX, '').trim()
}

function structuredProviderErrorFromCause(cause: unknown): ProviderErrorDetail | undefined {
  if (!cause || typeof cause !== 'object') return undefined
  return parseProviderErrorDetail((cause as Record<string, unknown>).providerError)
}

function formatProviderDisplay(title: string, description: string): string {
  const separator = getUiLanguage() === 'zh-CN' ? '：' : ': '
  return `${title}${separator}${description}`
}

function formatStructuredProviderError(cleaned: string, structured: ProviderErrorDetail): string {
  const display = getProviderErrorDisplay(cleaned, structured)
  return formatProviderDisplay(display.title, display.description)
}

export interface FormatUserFacingErrorOptions {
  readonly domain?: 'general' | 'provider'
}

function matchProviderGuidance(
  cleaned: string,
  domain: FormatUserFacingErrorOptions['domain']
): string | undefined {
  if (isGenericProviderErrorMessage(cleaned)) {
    return getProviderErrorDisplay(cleaned).description
  }
  if (domain !== 'provider') return undefined
  const kind = classifyProviderError({ message: cleaned })?.kind
  if (kind && TRANSLATABLE_PROVIDER_KINDS.has(kind)) {
    const display = getProviderErrorDisplay(cleaned)
    return formatProviderDisplay(display.title, display.description)
  }
  return undefined
}

/**
 * Convert an arbitrary thrown error (IPC, Node/OS, network, or provider failure)
 * into concise, localized, user-facing text without Electron IPC wrappers,
 * inline secrets, or raw stack/transport jargon.
 */
export function formatUserFacingError(
  cause: unknown,
  fallback?: string,
  options?: FormatUserFacingErrorOptions
): string {
  const defaultFallback = fallback?.trim() || userFacingErrorCopy.genericFallback
  const diagnostic = redactProviderErrorMessage(
    unwrapFailedResearchError(stripIpcAndStack(extractRawMessage(cause)))
  )
  const cleaned = stripErrorClassPrefixes(diagnostic)
  if (!cleaned) return defaultFallback

  const structured = structuredProviderErrorFromCause(cause)
  if (structured && structured.kind !== 'unknown') {
    return formatStructuredProviderError(cleaned, structured)
  }

  const providerGuidance = matchProviderGuidance(cleaned, options?.domain)
  if (providerGuidance) return providerGuidance

  for (const rule of SYSTEM_ERROR_RULES) {
    if (rule.pattern.test(diagnostic)) return rule.message()
  }

  if (INTERNAL_RUNTIME_ERROR_PATTERN.test(diagnostic)) {
    return defaultFallback
  }

  return cleaned
}
