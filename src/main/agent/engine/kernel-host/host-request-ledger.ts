import { KernelClientError } from '../kernel-client'

const GLOBAL_SCOPE_KEY = '__global__'
const DEFAULT_MAX_SCOPES = 128
const DEFAULT_MAX_ENTRIES_PER_SCOPE = 256

export type DuplicateHostRequestReason =
  'host_request_already_in_flight' | 'host_request_already_attempted'

export class DuplicateHostRequestError extends KernelClientError {
  readonly reason: DuplicateHostRequestReason
  readonly capability: string
  readonly requestId: string

  constructor(input: {
    reason: DuplicateHostRequestReason
    capability: string
    requestId: string
    message?: string
  }) {
    const message =
      input.message ??
      (input.reason === 'host_request_already_in_flight'
        ? `Host request '${input.capability}' (${input.requestId}) is already in flight.`
        : `Host request '${input.capability}' (${input.requestId}) was already attempted and cannot be replayed automatically.`)
    super({
      code: 'DUPLICATE_REQUEST',
      message,
      detail: {
        reason: input.reason,
        capability: input.capability,
        requestId: input.requestId
      }
    })
    this.name = 'DuplicateHostRequestError'
    this.reason = input.reason
    this.capability = input.capability
    this.requestId = input.requestId
  }
}

export interface HostRequestLedgerOptions {
  readonly maxScopes?: number
  readonly maxEntriesPerScope?: number
}

export type HostRequestLedgerResultDisposition = 'settled_ok' | 'settled_unconfirmed' | 'release'

export interface HostRequestLedgerExecuteOptions<T> {
  readonly sessionId?: string
  readonly capability: string
  readonly requestId?: string
  readonly frameId?: string
  readonly signal?: AbortSignal
  readonly execute: () => Promise<T>
  readonly reconcileSettled?: (cachedResult: T) => Promise<T> | T
  readonly isPreCommitAbort?: (error: unknown) => boolean
  readonly classifyResult?: (value: T) => HostRequestLedgerResultDisposition
}

type LedgerEntry =
  | { readonly status: 'in_flight' }
  | { readonly status: 'settled_ok'; readonly result: unknown }
  | { readonly status: 'settled_unconfirmed' }

function positiveIntOption(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`)
  }
  return value
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason
  }
  const message =
    reason instanceof Error && reason.message
      ? reason.message
      : typeof reason === 'string' && reason.length > 0
        ? reason
        : 'Host request was aborted before execution.'
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function evictOneEntry(entries: Map<string, LedgerEntry>): void {
  let candidateKey: string | undefined
  for (const [key, entry] of entries) {
    if (entry.status !== 'in_flight') {
      candidateKey = key
      break
    }
  }
  const keyToEvict = candidateKey ?? entries.keys().next().value
  if (keyToEvict !== undefined) {
    entries.delete(keyToEvict)
  }
}

function evictOneScope(scopes: Map<string, Map<string, LedgerEntry>>): void {
  let candidateKey: string | undefined
  for (const [scopeKey, entries] of scopes) {
    let hasInFlight = false
    for (const entry of entries.values()) {
      if (entry.status === 'in_flight') {
        hasInFlight = true
        break
      }
    }
    if (!hasInFlight) {
      candidateKey = scopeKey
      break
    }
  }
  const keyToEvict = candidateKey ?? scopes.keys().next().value
  if (keyToEvict !== undefined) {
    scopes.delete(keyToEvict)
  }
}

/**
 * Bounded cross-connection idempotency and reconciliation ledger for side-effecting host
 * capabilities. Lives on the desktop host owner (surviving `KernelProtocolClient` reconnects)
 * and enforces at-most-once execution per `(sessionId, capability, requestId ?? frameId)`.
 */
export class HostRequestLedger {
  private readonly maxScopes: number
  private readonly maxEntriesPerScope: number
  private readonly scopes = new Map<string, Map<string, LedgerEntry>>()

  constructor(options: HostRequestLedgerOptions = {}) {
    this.maxScopes = positiveIntOption(options.maxScopes, DEFAULT_MAX_SCOPES, 'maxScopes')
    this.maxEntriesPerScope = positiveIntOption(
      options.maxEntriesPerScope,
      DEFAULT_MAX_ENTRIES_PER_SCOPE,
      'maxEntriesPerScope'
    )
  }

  async execute<T>(options: HostRequestLedgerExecuteOptions<T>): Promise<T> {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal)
    }

    const idempotencyKey = nonEmpty(options.requestId) ?? nonEmpty(options.frameId)
    if (!idempotencyKey) {
      return await options.execute()
    }

    const scopeKey = nonEmpty(options.sessionId) ?? GLOBAL_SCOPE_KEY
    const entryKey = `${options.capability}\0${idempotencyKey}`
    const existingScope = this.touchScope(scopeKey)
    const existing = existingScope ? this.touchEntry(existingScope, entryKey) : undefined
    if (existing) {
      return this.handleExistingEntry(existing, options, idempotencyKey)
    }

    const scope = existingScope ?? this.createScope(scopeKey)
    while (scope.size >= this.maxEntriesPerScope) {
      evictOneEntry(scope)
    }
    const inFlightEntry: LedgerEntry = { status: 'in_flight' }
    scope.set(entryKey, inFlightEntry)
    const entryRef = { scopeKey, scope, entryKey, inFlightEntry }

    let value: T
    try {
      value = await options.execute()
    } catch (error) {
      this.settleFailure(entryRef, error, options.isPreCommitAbort)
      throw error
    }
    this.settleSuccess(entryRef, value, options.classifyResult)
    return value
  }

  private async handleExistingEntry<T>(
    existing: LedgerEntry,
    options: HostRequestLedgerExecuteOptions<T>,
    idempotencyKey: string
  ): Promise<T> {
    if (existing.status === 'settled_ok') {
      const cloned = structuredClone(existing.result) as T
      return options.reconcileSettled ? await options.reconcileSettled(cloned) : cloned
    }
    const reason: DuplicateHostRequestReason =
      existing.status === 'in_flight'
        ? 'host_request_already_in_flight'
        : 'host_request_already_attempted'
    throw new DuplicateHostRequestError({
      reason,
      capability: options.capability,
      requestId: idempotencyKey
    })
  }

  private settleSuccess<T>(
    ref: {
      scopeKey: string
      scope: Map<string, LedgerEntry>
      entryKey: string
      inFlightEntry: LedgerEntry
    },
    value: T,
    classifyResult?: (value: T) => HostRequestLedgerResultDisposition
  ): void {
    if (
      this.scopes.get(ref.scopeKey) !== ref.scope ||
      ref.scope.get(ref.entryKey) !== ref.inFlightEntry
    ) {
      return
    }
    let disposition: HostRequestLedgerResultDisposition = 'settled_ok'
    if (classifyResult) {
      try {
        disposition = classifyResult(value)
      } catch {
        disposition = 'settled_unconfirmed'
      }
    }
    if (disposition === 'release') {
      ref.scope.delete(ref.entryKey)
      if (ref.scope.size === 0) this.scopes.delete(ref.scopeKey)
      return
    }
    if (disposition === 'settled_unconfirmed') {
      ref.scope.delete(ref.entryKey)
      ref.scope.set(ref.entryKey, { status: 'settled_unconfirmed' })
      return
    }
    let cloned: unknown
    try {
      cloned = structuredClone(value)
    } catch (cloneError) {
      ref.scope.delete(ref.entryKey)
      ref.scope.set(ref.entryKey, { status: 'settled_unconfirmed' })
      throw cloneError
    }
    ref.scope.delete(ref.entryKey)
    ref.scope.set(ref.entryKey, { status: 'settled_ok', result: cloned })
  }

  private settleFailure(
    ref: {
      scopeKey: string
      scope: Map<string, LedgerEntry>
      entryKey: string
      inFlightEntry: LedgerEntry
    },
    error: unknown,
    isPreCommitAbort?: (error: unknown) => boolean
  ): void {
    if (
      this.scopes.get(ref.scopeKey) !== ref.scope ||
      ref.scope.get(ref.entryKey) !== ref.inFlightEntry
    ) {
      return
    }
    let shouldRelease = false
    if (isPreCommitAbort) {
      try {
        shouldRelease = isPreCommitAbort(error) === true
      } catch {
        shouldRelease = false
      }
    }
    ref.scope.delete(ref.entryKey)
    if (shouldRelease) {
      if (ref.scope.size === 0) this.scopes.delete(ref.scopeKey)
      return
    }
    ref.scope.set(ref.entryKey, { status: 'settled_unconfirmed' })
  }

  clearSession(sessionId: string): void {
    const scopeKey = nonEmpty(sessionId)
    if (!scopeKey) return
    this.scopes.delete(scopeKey)
  }

  clear(): void {
    this.scopes.clear()
  }

  size(): number {
    let total = 0
    for (const entries of this.scopes.values()) {
      total += entries.size
    }
    return total
  }

  private touchScope(scopeKey: string): Map<string, LedgerEntry> | undefined {
    const scope = this.scopes.get(scopeKey)
    if (!scope) return undefined
    this.scopes.delete(scopeKey)
    this.scopes.set(scopeKey, scope)
    return scope
  }

  private createScope(scopeKey: string): Map<string, LedgerEntry> {
    while (this.scopes.size >= this.maxScopes) {
      evictOneScope(this.scopes)
    }
    const scope = new Map<string, LedgerEntry>()
    this.scopes.set(scopeKey, scope)
    return scope
  }

  private touchEntry(scope: Map<string, LedgerEntry>, entryKey: string): LedgerEntry | undefined {
    const entry = scope.get(entryKey)
    if (!entry) return undefined
    scope.delete(entryKey)
    scope.set(entryKey, entry)
    return entry
  }
}

export function createHostRequestLedger(options?: HostRequestLedgerOptions): HostRequestLedger {
  return new HostRequestLedger(options)
}
