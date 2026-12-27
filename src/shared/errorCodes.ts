/**
 * Structured error codes for the remote/engine paths. State machines branch on
 * `code`, never on message text; `message` is for display only. Code that has
 * not been migrated yet is `UNKNOWN`.
 */

export const LEGACY_REMOTE_SESSION_PROMPT_ERROR_CODE = 'LEGACY_REMOTE_SESSION_READ_ONLY' as const
export const TOOL_POLICY_DENIED_ERROR_CODE = 'TOOL_POLICY_DENIED' as const
export const OLDER_KERNEL_BUSY_ERROR_CODE = 'OLDER_KERNEL_BUSY' as const

export const ERROR_CODES = {
  /** The transport is confirmed dead: the project goes offline and hosts are released. */
  TRANSPORT_LOST: { retryable: true },
  /** One call timed out and its outcome is unknown; the connection is untouched. */
  TIMEOUT_UNKNOWN: { retryable: false },
  /** The model provider failed; retryable depends on the provider's own signal. */
  PROVIDER_ERROR: { retryable: false },
  /** The user denied an approval. Not counted as a failure. */
  APPROVAL_DENIED: { retryable: false },
  /** A tool call was blocked by security policy and the run did not recover. */
  [TOOL_POLICY_DENIED_ERROR_CODE]: { retryable: false },
  /** The user or the app aborted the work. Not counted as a failure. */
  ABORTED: { retryable: false },
  /** Domain errors are shown to the user and never touch the connection. */
  DOMAIN_NOT_FOUND: { retryable: false },
  DOMAIN_INVALID: { retryable: false },
  DOMAIN_CONFLICT: { retryable: false },
  /** A pre-RPC SSH history is readable but can never accept another prompt. */
  [LEGACY_REMOTE_SESSION_PROMPT_ERROR_CODE]: { retryable: false },
  /** An older Phi kernel build still holds the session writer lock. */
  [OLDER_KERNEL_BUSY_ERROR_CODE]: { retryable: true },
  /** Remote OMP acquisition failed; users may retry manually or preseed the pinned runtime. */
  REMOTE_OMP_DOWNLOAD_FAILED: { retryable: false },
  REMOTE_OMP_HASH_MISMATCH: { retryable: false },
  /** Kernel artifact upload stopped before deployment; retained checkpoints make a manual retry safe. */
  REMOTE_KERNEL_UPLOAD_FAILED: { retryable: true },
  /** Not migrated to structured codes yet. */
  UNKNOWN: { retryable: false }
} as const satisfies Record<string, { retryable: boolean }>

export type ErrorCode = keyof typeof ERROR_CODES

export type RemoteOmpFailureCause = 'http' | 'stall' | 'network' | 'checksum' | 'invalid_response'

/** Sanitized, serializable context for user-facing remote OMP acquisition failures. */
export interface RemoteOmpFailureDetail {
  cause: RemoteOmpFailureCause
  httpStatus?: number
  stallMs?: number
  attempts?: number
}

/** Sanitized, serializable context for older-kernel session lock contention. */
export interface OlderKernelBusyErrorDetail {
  reason: 'older_kernel_busy'
  holderPid: number
  holderStartedAt: string
  otherLockedSessions: number
  canTakeover: boolean
  kernelSessionId?: string
}

/** The serializable shape that crosses IPC. */
export interface ErrorPayload {
  code: ErrorCode
  retryable: boolean
  message: string
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value)
}

export class CodedError extends Error {
  readonly code: ErrorCode
  readonly retryable: boolean

  constructor(
    code: ErrorCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'CodedError'
    this.code = code
    this.retryable = options.retryable ?? ERROR_CODES[code].retryable
  }
}

export function errorCodeOf(error: unknown): ErrorCode {
  if (typeof error !== 'object' || error === null) return 'UNKNOWN'
  const structured = (error as { errorCode?: unknown }).errorCode
  if (isErrorCode(structured)) return structured
  const code = (error as { code?: unknown }).code
  return isErrorCode(code) ? code : 'UNKNOWN'
}

/**
 * Extracts a raw Node/OS error `.code` string (e.g. `'ENOENT'`, `'EACCES'`, `'EEXIST'`)
 * from an `Error` or cross-realm error-like object without fabricating `'undefined'`.
 */
export function systemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' || typeof code === 'number' ? String(code) : undefined
}

export function isRetryable(error: unknown): boolean {
  const explicit =
    typeof error === 'object' && error !== null
      ? (error as { retryable?: unknown }).retryable
      : undefined
  return typeof explicit === 'boolean' ? explicit : ERROR_CODES[errorCodeOf(error)].retryable
}

/**
 * Display-only text for any thrown value. Never branch on this string.
 *
 * An Error without a message falls back to `String(error)` (its name) so a
 * surface never renders an empty explanation; that is the semantics five local
 * copies in the notebook module already had before they were consolidated.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  return String(error)
}

export function toErrorPayload(error: unknown): ErrorPayload {
  return {
    code: errorCodeOf(error),
    retryable: isRetryable(error),
    message: errorMessage(error)
  }
}

/** Stable text the renderer recognises; IPC only carries the message of a thrown error. */
export const COMPACTION_NOT_NEEDED_MESSAGE = 'PHI_COMPACTION_NOT_NEEDED'

const SDK_NO_OP_MESSAGE = /\b(?:Nothing to compact|Already compacted)\b/

export function isSdkCompactionNoOp(message: string): boolean {
  return SDK_NO_OP_MESSAGE.test(message)
}

/** The kernel protocol replaces error messages with safe text, so its no-op travels in `detail`. */
export const KERNEL_COMPACTION_NO_OP_REASON = 'compaction_not_needed'

export function isCompactionNoOpError(error: unknown): boolean {
  if (isSdkCompactionNoOp(errorMessage(error))) return true
  const detail = (error as { detail?: { reason?: unknown } } | null)?.detail
  return detail?.reason === KERNEL_COMPACTION_NO_OP_REASON
}
