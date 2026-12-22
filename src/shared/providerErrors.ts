/**
 * Closed-enum provider error classification shared across the Model Gateway,
 * session persistence, and renderer UI.
 *
 * Security invariant: `ProviderErrorDetail` carries only a closed-list `kind`,
 * sanitized model/provider identifiers, and a validated HTTP status code. It
 * never stores arbitrary upstream provider text or credentials, so it is safe
 * to cross the Model Gateway and kernel wire boundaries.
 */

export const PROVIDER_ERROR_KINDS = [
  'billing',
  'cursor_limit',
  'cursor_transport',
  'rate_limit',
  'authentication',
  'configuration',
  'context_length',
  'service_unavailable',
  'network',
  'unknown'
] as const

export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number]

const PROVIDER_ERROR_KIND_SET = new Set<string>(PROVIDER_ERROR_KINDS)

export interface ProviderErrorDetail {
  readonly kind: ProviderErrorKind
  readonly provider?: string
  readonly model?: string
  readonly httpStatus?: number
}

export interface ClassifyProviderErrorInput {
  readonly message?: unknown
  readonly classificationMessage?: unknown
  readonly status?: unknown
  readonly api?: unknown
  readonly provider?: unknown
  readonly model?: unknown
}

function httpStatusPattern(codes: string): RegExp {
  return new RegExp(
    `(?:^|\\b(?:http|status(?:\\s+code)?|code|error|returned|response)\\s*[:=]?\\s*|[(\\[])(?:${codes})(?:\\b|[)\\]])`,
    'im'
  )
}

const BILLING_PATTERNS: readonly RegExp[] = [
  httpStatusPattern('402'),
  /insufficient[\s_-]*(balance|quota|credits?|funds?)/i,
  /credit[\s_-]*balance[\s_-]*(is\s+)?too\s+low/i,
  /quota[_\s-]*exceeded/i,
  /exceeded\s+your\s+current\s+quota/i,
  /account[\s_-]*(is\s+)?(overdue|delinquent|suspended\s+for\s+billing)/i,
  /(?:billing[\s_-]*(?:limit|error|issue|hard[\s_-]*limit|not[\s_-]*active|disabled|suspended|required|quota)|check\s+your\s+billing|plan\s+and\s+billing)/i,
  /payment[\s_-]*required/i,
  /余额不足/,
  /欠费/,
  /充值/
]

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  httpStatusPattern('429'),
  /rate[_\s-]*limit/i,
  /too many requests/i,
  /max\s+rpm/i,
  /retry-after/i,
  /requests?\s+per\s+min/i,
  /tokens?\s+per\s+min/i,
  /请求.*(过于频繁|太频繁|限流)/
]

const AUTHENTICATION_PATTERNS: readonly RegExp[] = [
  httpStatusPattern('401'),
  /unauthorized/i,
  /invalid[\s_-]*authentication/i,
  /authentication[\s_-]*(error|failed)/i,
  /invalid[\s_-]*(api[\s_-]*)?key/i,
  /incorrect\s+api\s+key/i,
  /api[\s_-]*key[\s_-]*(expired|revoked|invalid)/i
]

const CONTEXT_LENGTH_PATTERNS: readonly RegExp[] = [
  httpStatusPattern('413'),
  /context[_\s-]*(length|window)[\s_-]*(exceeded|too\s+long|limit)/i,
  /maximum\s+context\s+length/i,
  /too\s+many\s+tokens/i,
  /prompt\s+is\s+too\s+long/i,
  /input\s+is\s+too\s+long/i,
  /exceeds\s+(?:its\s+|the\s+)?(?:input|context|token)\s+limit/i,
  /payload\s+too\s+large/i,
  /request\s+entity\s+too\s+large/i,
  /上下文.*(超长|过长|超出限制)/
]

const CONFIGURATION_PATTERNS: readonly RegExp[] = [
  /resource[_\s-]*not[_\s-]*found/i,
  /not\s+found\s+the\s+model/i,
  /model\s+not\s+found/i,
  /model[_\s-]*(not[_\s-]*found|unavailable|unsupported|deprecated|disabled)/i,
  /does\s+not\s+exist/i,
  /permission\s+denied/i,
  /(?:not\s+(?:supported|available)|unavailable)\s+in\s+your\s+(?:region|country|territory)/i,
  httpStatusPattern('403|404'),
  /(?:no\s+provider|provider\s+(?:not\s+(?:found|configured|enabled|available)|is\s+not\s+(?:configured|available)|missing|disabled|error)|unknown\s+provider)/i,
  /(?:missing|no|invalid|expired|revoked|unconfigured)\s+api[\s_-]*key|api[\s_-]*key\s+(?:is\s+)?(?:missing|required|not\s+(?:set|configured|found)|invalid|expired|revoked)/i,
  /未配置/,
  /没有配置/,
  /模型不可用/,
  /模型.*不可用/,
  /模型.*不存在/,
  /权限.*拒绝/,
  /无可用模型/
]

const SERVICE_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  httpStatusPattern('500|502|503|504|529'),
  /overloaded/i,
  /service\s+unavailable/i,
  /bad\s+gateway/i,
  /gateway\s+time[\s-]*out/i,
  /internal\s+server\s+error/i,
  /upstream\s+(?:error|failed|unavailable)/i,
  /temporarily\s+unavailable/i,
  /server\s+is\s+busy/i
]

const NETWORK_PATTERNS: readonly RegExp[] = [
  /fetch\s+failed/i,
  /network\s+error/i,
  /socket\s+hang\s+up/i,
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|EPIPE)\b/,
  /timed?\s*out/i,
  /model\s+stream\s+(?:idle\s+timeout|stopped)/i,
  /incomplete\s+model\s+stream/i,
  /connection\s+(?:refused|reset|closed|lost)/i
]

const GENERIC_ERROR_MESSAGES = new Set([
  'model request failed',
  'request failed',
  '请求失败',
  'model request aborted'
])

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

function normalizedStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599) {
    return value
  }
  return undefined
}

function sanitizeIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 120) return undefined
  // Reject values containing whitespace or control characters so arbitrary text
  // can never be smuggled through provider/model identity fields.
  if (/[\s\p{Cc}]/u.test(trimmed)) return undefined
  return trimmed
}

export function isProviderErrorKind(value: unknown): value is ProviderErrorKind {
  return typeof value === 'string' && PROVIDER_ERROR_KIND_SET.has(value)
}

export function isGenericProviderErrorMessage(message: string): boolean {
  return GENERIC_ERROR_MESSAGES.has(message.trim().toLowerCase())
}

export function isMoreSpecificProviderError(
  existing: ProviderErrorDetail | undefined,
  incoming: ProviderErrorDetail | undefined
): boolean {
  if (!incoming) return false
  if (!existing) return true
  if (existing.kind === 'unknown' && incoming.kind !== 'unknown') return true
  return (
    existing.kind === incoming.kind &&
    ((!existing.provider && Boolean(incoming.provider)) ||
      (!existing.model && Boolean(incoming.model)) ||
      (existing.httpStatus === undefined && incoming.httpStatus !== undefined))
  )
}

function combineProviderErrorMetadata(
  kind: ProviderErrorKind,
  primary: ProviderErrorDetail,
  secondary: ProviderErrorDetail
): ProviderErrorDetail {
  const provider = primary.provider ?? secondary.provider
  const model = primary.model ?? secondary.model
  const httpStatus = primary.httpStatus ?? secondary.httpStatus
  return {
    kind,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {})
  }
}

function sameProviderErrorDetail(a: ProviderErrorDetail, b: ProviderErrorDetail): boolean {
  return (
    a.kind === b.kind &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.httpStatus === b.httpStatus
  )
}

/**
 * Merge two `ProviderErrorDetail` objects without losing already-known metadata.
 * Upgrades `unknown` to a concrete `kind`, and fills in missing `provider`,
 * `model`, or `httpStatus` fields when both sides agree (or one side is `unknown`).
 */
export function mergeProviderErrorDetails(
  existing: ProviderErrorDetail | undefined,
  incoming: ProviderErrorDetail | undefined
): ProviderErrorDetail | undefined {
  if (!existing) return incoming
  if (!incoming) return existing
  if (existing.kind === 'unknown' && incoming.kind !== 'unknown') {
    return combineProviderErrorMetadata(incoming.kind, incoming, existing)
  }
  if (existing.kind === incoming.kind || incoming.kind === 'unknown') {
    const merged = combineProviderErrorMetadata(existing.kind, existing, incoming)
    return sameProviderErrorDetail(existing, merged) ? existing : merged
  }
  return existing
}

export function parseProviderErrorDetail(value: unknown): ProviderErrorDetail | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (!isProviderErrorKind(record.kind)) return undefined
  const provider = sanitizeIdentifier(record.provider)
  const model = sanitizeIdentifier(record.model)
  const httpStatus = normalizedStatus(record.httpStatus)
  return {
    kind: record.kind,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {})
  }
}

function buildDetail(
  kind: ProviderErrorKind,
  input: ClassifyProviderErrorInput,
  httpStatus: number | undefined
): ProviderErrorDetail {
  const provider = sanitizeIdentifier(input.provider)
  const model = sanitizeIdentifier(input.model)
  return {
    kind,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {})
  }
}

function classifyHighSpecificityText(text: string): ProviderErrorKind | undefined {
  if (
    /ERROR_RATE_LIMITED_CHANGEABLE/i.test(text) &&
    /["']?isRetryable["']?\s*[:=]\s*false/i.test(text)
  ) {
    return 'cursor_limit'
  }
  if (/Cursor run transport could not negotiate HTTP\/2|h2 is not supported/i.test(text)) {
    return 'cursor_transport'
  }
  if (matchesAny(text, BILLING_PATTERNS)) return 'billing'
  if (matchesAny(text, RATE_LIMIT_PATTERNS)) return 'rate_limit'
  if (matchesAny(text, AUTHENTICATION_PATTERNS)) return 'authentication'
  if (matchesAny(text, CONTEXT_LENGTH_PATTERNS)) return 'context_length'
  return undefined
}

function classifyBroadText(text: string): ProviderErrorKind | undefined {
  if (matchesAny(text, CONFIGURATION_PATTERNS)) return 'configuration'
  if (matchesAny(text, SERVICE_UNAVAILABLE_PATTERNS)) return 'service_unavailable'
  if (matchesAny(text, NETWORK_PATTERNS)) return 'network'
  return undefined
}

function classifyFromStatus(status: number): ProviderErrorKind {
  if (status === 402) return 'billing'
  if (status === 429) return 'rate_limit'
  if (status === 401) return 'authentication'
  if (status === 413) return 'context_length'
  if (status === 403 || status === 404) return 'configuration'
  if (status === 408) return 'network'
  if (status >= 500 && status <= 599) return 'service_unavailable'
  return 'unknown'
}

/**
 * Classify a raw provider error into a safe, closed-enum `ProviderErrorDetail`.
 * Precedence:
 * 1. High-specificity textual signals (e.g. Cursor cap, billing/context-length
 *    reported with 400/403/429).
 * 2. Authoritative HTTP status codes (401/402/429/403/404/413/408/5xx).
 * 3. Broader textual fallbacks (configuration, upstream outage, network).
 */
export function classifyProviderError(
  input: ClassifyProviderErrorInput
): ProviderErrorDetail | undefined {
  const httpStatus = normalizedStatus(input.status)
  const parts = [input.classificationMessage, input.message]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
  const combined = parts.join('\n')

  if (combined.length > 0) {
    const specificKind = classifyHighSpecificityText(combined)
    if (specificKind) return buildDetail(specificKind, input, httpStatus)
  }

  if (httpStatus !== undefined) {
    const statusKind = classifyFromStatus(httpStatus)
    if (statusKind !== 'unknown') return buildDetail(statusKind, input, httpStatus)
  }

  if (combined.length > 0) {
    const broadKind = classifyBroadText(combined)
    if (broadKind) return buildDetail(broadKind, input, httpStatus)
  }

  if (
    combined.length > 0 ||
    httpStatus !== undefined ||
    input.provider !== undefined ||
    input.model !== undefined
  ) {
    return buildDetail('unknown', input, httpStatus)
  }
  return undefined
}
