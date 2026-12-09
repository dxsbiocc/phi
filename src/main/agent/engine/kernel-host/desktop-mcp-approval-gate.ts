import { createHash } from 'node:crypto'

import { pickDeclaredToolInput } from '../../remote-workspace-tool-input'
import type { DesktopMcpAdapter } from '../rpc/desktop-mcp-types'
import type { PhiToolApproval } from '../types'

export type DesktopMcpPermissionMode = 'ask' | 'auto' | 'full'
export type DesktopMcpToolClassification = PhiToolApproval | undefined

export interface DesktopMcpSessionLookup {
  readonly kernelSessionId?: string
  readonly phiSessionId?: string
  readonly logicalSessionId?: string
  readonly sessionKey?: string
  readonly bindingId?: string
}

export interface DesktopMcpRegisteredSession {
  readonly kernelSessionId: string
  readonly bindingId: string
  readonly adapter: DesktopMcpAdapter
  readonly logicalSessionId?: string
  readonly phiSessionId?: string
  readonly cwd?: string
  /** Set to false only when a session explicitly disabled tool approval. */
  readonly approvalEnabled?: boolean
  readonly resolvePermissionMode?: () => DesktopMcpPermissionMode | undefined
}

export interface DesktopMcpTicketIssueInput {
  readonly session: DesktopMcpSessionLookup
  readonly toolCallId: string
  readonly toolName: string
  readonly input: Readonly<Record<string, unknown>>
}

export interface DesktopMcpAuthorizeCallInput {
  readonly kernelSessionId: string
  readonly bindingId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly signature: string
  readonly input: Readonly<Record<string, unknown>>
  readonly adapter: DesktopMcpAdapter
}

export type DesktopMcpAuthorizeResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly reason: 'desktop_mcp_approval_required' | 'desktop_mcp_approval_mismatch'
      readonly message: string
    }

export type DesktopMcpPermissionModeResolver = (session: {
  readonly kernelSessionId: string
  readonly bindingId: string
  readonly logicalSessionId?: string
  readonly phiSessionId?: string
  readonly cwd?: string
}) => DesktopMcpPermissionMode | undefined

export interface DesktopMcpApprovalGateOptions {
  readonly now?: () => number
  readonly ticketTtlMs?: number
  readonly maxTickets?: number
  readonly resolvePermissionMode?: DesktopMcpPermissionModeResolver
}

interface DesktopMcpPermitTicket {
  readonly kernelSessionId: string
  readonly bindingId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly signature: string
  readonly inputDigest: string
  readonly expiresAt: number
}

const DEFAULT_TICKET_TTL_MS = 5 * 60_000
const DEFAULT_MAX_TICKETS = 500
const MAX_CANONICAL_DEPTH = 64

function isPermissionMode(value: unknown): value is DesktopMcpPermissionMode {
  return value === 'ask' || value === 'auto' || value === 'full'
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function canonicalizePrimitive(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null'
    return Object.is(value, -0) ? '0' : JSON.stringify(value)
  }
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  return 'null'
}

function canonicalizeArray(values: readonly unknown[], depth: number): string {
  const parts = values.map((item) => canonicalizeJsonValue(item, depth + 1))
  return `[${parts.join(',')}]`
}

function canonicalizeObject(record: Record<string, unknown>, depth: number): string {
  const keys = Object.keys(record).sort(compareCodeUnits)
  const parts: string[] = []
  for (const key of keys) {
    const value = record[key]
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
      continue
    }
    parts.push(`${JSON.stringify(key)}:${canonicalizeJsonValue(value, depth + 1)}`)
  }
  return `{${parts.join(',')}}`
}

function canonicalizeJsonValue(value: unknown, depth: number): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new Error('Desktop MCP input exceeded canonicalization depth limit.')
  }
  if (value === null || typeof value !== 'object') return canonicalizePrimitive(value)
  if (Array.isArray(value)) return canonicalizeArray(value, depth)
  return canonicalizeObject(value as Record<string, unknown>, depth)
}

/** Deterministic SHA-256 hex digest over canonicalized JSON tool arguments. */
export function canonicalDesktopMcpInputDigest(input: unknown): string {
  const canonical = canonicalizeJsonValue(input ?? {}, 0)
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * Classifies an active Desktop MCP tool against a session's verified adapter catalog.
 * Returns `undefined` when the tool is not in the catalog; fails closed to `'write'`
 * for cataloged tools whose classification is missing or throws.
 */
export function classifyDesktopMcpTool(
  adapter: DesktopMcpAdapter,
  toolName: string,
  input: Readonly<Record<string, unknown>>
): DesktopMcpToolClassification {
  const metadata = adapter.catalog.find((tool) => tool.name === toolName)
  if (!metadata) return undefined
  let classified: PhiToolApproval | undefined
  try {
    classified = adapter.approvalFor(toolName, input)
  } catch {
    return 'write'
  }
  if (classified === 'read') return 'read'
  if (classified === 'exec') return 'exec'
  return 'write'
}

function ticketKey(kernelSessionId: string, toolCallId: string): string {
  return `${kernelSessionId}\0${toolCallId}`
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function addMultiIndex(
  index: Map<string, Set<string>>,
  key: string | undefined,
  kernelSessionId: string
): void {
  const normalized = nonEmpty(key)
  if (!normalized) return
  let entries = index.get(normalized)
  if (!entries) {
    entries = new Set()
    index.set(normalized, entries)
  }
  entries.add(kernelSessionId)
}

function deleteMultiIndex(
  index: Map<string, Set<string>>,
  key: string | undefined,
  kernelSessionId: string
): void {
  const normalized = nonEmpty(key)
  if (!normalized) return
  const entries = index.get(normalized)
  if (!entries) return
  entries.delete(kernelSessionId)
  if (entries.size === 0) index.delete(normalized)
}

function combineClassifications(
  classifications: readonly DesktopMcpToolClassification[]
): DesktopMcpToolClassification {
  let sawRead = false
  for (const item of classifications) {
    if (item === 'exec' || item === 'write') return item
    if (item === 'read') sawRead = true
  }
  return sawRead ? 'read' : undefined
}

export class DesktopMcpApprovalGate {
  private readonly now: () => number
  private readonly ticketTtlMs: number
  private readonly maxTickets: number
  private readonly explicitPermissionModeResolver?: DesktopMcpPermissionModeResolver

  private readonly sessionsByKernel = new Map<string, DesktopMcpRegisteredSession>()
  private readonly kernelByPhiSessionId = new Map<string, Set<string>>()
  private readonly kernelByLogicalSessionId = new Map<string, Set<string>>()
  private readonly kernelByBindingId = new Map<string, Set<string>>()
  private readonly tickets = new Map<string, DesktopMcpPermitTicket>()
  private readonly catalogListeners = new Set<(session: DesktopMcpRegisteredSession) => void>()

  constructor(options: DesktopMcpApprovalGateOptions = {}) {
    this.now = options.now ?? Date.now
    this.ticketTtlMs = options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS
    this.maxTickets = options.maxTickets ?? DEFAULT_MAX_TICKETS
    this.explicitPermissionModeResolver = options.resolvePermissionMode
  }

  onSessionCatalogChanged(listener: (session: DesktopMcpRegisteredSession) => void): () => void {
    this.catalogListeners.add(listener)
    return () => {
      this.catalogListeners.delete(listener)
    }
  }

  private notifyCatalogChanged(session: DesktopMcpRegisteredSession): void {
    for (const listener of this.catalogListeners) {
      try {
        listener(session)
      } catch {
        // Policy publisher observers must never disrupt MCP registration.
      }
    }
  }

  registerSession(registration: DesktopMcpRegisteredSession): void {
    const existing = this.sessionsByKernel.get(registration.kernelSessionId)
    if (existing) {
      const adapterChanged =
        existing.adapter !== registration.adapter || existing.bindingId !== registration.bindingId
      if (adapterChanged) {
        this.purgeTicketsForSession(registration.kernelSessionId)
      }
      this.removeSecondaryIndexes(existing)
    }
    this.sessionsByKernel.set(registration.kernelSessionId, registration)
    this.addSecondaryIndexes(registration)
    this.notifyCatalogChanged(registration)
  }

  updateSessionMetadata(
    kernelSessionId: string,
    metadata: {
      readonly logicalSessionId?: string
      readonly phiSessionId?: string
      readonly cwd?: string
      readonly approvalEnabled?: boolean
      readonly resolvePermissionMode?: () => DesktopMcpPermissionMode | undefined
    }
  ): boolean {
    const existing = this.sessionsByKernel.get(kernelSessionId)
    if (!existing) return false
    const identityChanged =
      (metadata.phiSessionId !== undefined && metadata.phiSessionId !== existing.phiSessionId) ||
      (metadata.logicalSessionId !== undefined &&
        metadata.logicalSessionId !== existing.logicalSessionId)
    if (identityChanged) {
      this.purgeTicketsForSession(kernelSessionId)
    }
    this.removeSecondaryIndexes(existing)
    const updated: DesktopMcpRegisteredSession = {
      ...existing,
      ...(metadata.logicalSessionId !== undefined
        ? { logicalSessionId: metadata.logicalSessionId }
        : {}),
      ...(metadata.phiSessionId !== undefined ? { phiSessionId: metadata.phiSessionId } : {}),
      ...(metadata.cwd !== undefined ? { cwd: metadata.cwd } : {}),
      ...(metadata.approvalEnabled !== undefined
        ? { approvalEnabled: metadata.approvalEnabled }
        : {}),
      ...(metadata.resolvePermissionMode !== undefined
        ? { resolvePermissionMode: metadata.resolvePermissionMode }
        : {})
    }
    this.sessionsByKernel.set(kernelSessionId, updated)
    this.addSecondaryIndexes(updated)
    this.notifyCatalogChanged(updated)
    return true
  }

  unregisterSession(kernelSessionId: string): void {
    const existing = this.sessionsByKernel.get(kernelSessionId)
    if (existing) {
      this.sessionsByKernel.delete(kernelSessionId)
      this.removeSecondaryIndexes(existing)
    }
    this.purgeTicketsForSession(kernelSessionId)
  }

  classifyTool(
    session: DesktopMcpSessionLookup | undefined,
    toolName: string,
    input: Readonly<Record<string, unknown>>
  ): DesktopMcpToolClassification {
    const candidates = this.resolveCandidateSessions(session)
    if (candidates.length === 0) return undefined
    return combineClassifications(
      candidates.map((registered) => classifyDesktopMcpTool(registered.adapter, toolName, input))
    )
  }

  listSessionToolClassifications(
    session: DesktopMcpSessionLookup | undefined
  ): Record<string, PhiToolApproval> {
    const candidates = this.resolveCandidateSessions(session)
    if (candidates.length === 0) return {}
    const classifications: Record<string, PhiToolApproval> = {}
    for (const registered of candidates) {
      for (const tool of registered.adapter.catalog) {
        const classified = classifyDesktopMcpTool(registered.adapter, tool.name, {})
        if (!classified) continue
        const existing = classifications[tool.name]
        if (existing === 'exec' || existing === 'write') continue
        classifications[tool.name] = classified
      }
    }
    return classifications
  }

  issueTicket(input: DesktopMcpTicketIssueInput): boolean {
    const toolCallId = nonEmpty(input.toolCallId)
    const toolName = nonEmpty(input.toolName)
    if (!toolCallId || !toolName) return false

    const registered = this.resolveUniqueSession(input.session)
    if (!registered) return false

    const metadata = registered.adapter.catalog.find((tool) => tool.name === toolName)
    if (!metadata) return false
    if (classifyDesktopMcpTool(registered.adapter, toolName, input.input) === 'read') return false

    let inputDigest: string
    try {
      const declaredInput = pickDeclaredToolInput(input.input, metadata.parameters)
      inputDigest = canonicalDesktopMcpInputDigest(declaredInput)
    } catch {
      return false
    }

    const now = this.now()
    this.pruneExpiredTickets(now)
    const key = ticketKey(registered.kernelSessionId, toolCallId)
    this.tickets.delete(key)
    this.evictOldestTicketsIfNeeded()
    this.tickets.set(key, {
      kernelSessionId: registered.kernelSessionId,
      bindingId: registered.bindingId,
      toolCallId,
      toolName,
      signature: metadata.signature,
      inputDigest,
      expiresAt: now + this.ticketTtlMs
    })
    return true
  }

  authorizeCall(input: DesktopMcpAuthorizeCallInput): DesktopMcpAuthorizeResult {
    const classified = classifyDesktopMcpTool(input.adapter, input.toolName, input.input)
    if (classified === 'read') return { allowed: true }
    if (!classified) {
      return {
        allowed: false,
        reason: 'desktop_mcp_approval_required',
        message: 'Desktop MCP tool is not in the verified session catalog.'
      }
    }

    const registered = this.sessionsByKernel.get(input.kernelSessionId)
    if (registered?.approvalEnabled === false) return { allowed: true }

    const mode = this.resolveEffectivePermissionMode(input, registered)
    const key = ticketKey(input.kernelSessionId, input.toolCallId)
    if (mode === 'auto' || mode === 'full') {
      this.tickets.delete(key)
      return { allowed: true }
    }

    return this.consumePermitTicket(key, input)
  }

  clear(): void {
    this.sessionsByKernel.clear()
    this.kernelByPhiSessionId.clear()
    this.kernelByLogicalSessionId.clear()
    this.kernelByBindingId.clear()
    this.tickets.clear()
  }

  private addSecondaryIndexes(registration: DesktopMcpRegisteredSession): void {
    const kernelId = registration.kernelSessionId
    const phiSessionId = registration.phiSessionId ?? registration.adapter.identity.sessionId
    const logicalSessionId =
      registration.logicalSessionId ?? registration.adapter.identity.runtimeSessionId
    addMultiIndex(this.kernelByPhiSessionId, phiSessionId, kernelId)
    addMultiIndex(this.kernelByLogicalSessionId, logicalSessionId, kernelId)
    addMultiIndex(this.kernelByBindingId, registration.bindingId, kernelId)
  }

  private removeSecondaryIndexes(registration: DesktopMcpRegisteredSession): void {
    const kernelId = registration.kernelSessionId
    const phiSessionId = registration.phiSessionId ?? registration.adapter.identity.sessionId
    const logicalSessionId =
      registration.logicalSessionId ?? registration.adapter.identity.runtimeSessionId
    deleteMultiIndex(this.kernelByPhiSessionId, phiSessionId, kernelId)
    deleteMultiIndex(this.kernelByLogicalSessionId, logicalSessionId, kernelId)
    deleteMultiIndex(this.kernelByBindingId, registration.bindingId, kernelId)
  }

  private sessionsForIds(ids: ReadonlySet<string> | undefined): DesktopMcpRegisteredSession[] {
    if (!ids || ids.size === 0) return []
    const matched: DesktopMcpRegisteredSession[] = []
    for (const id of ids) {
      const session = this.sessionsByKernel.get(id)
      if (session) matched.push(session)
    }
    return matched
  }

  private resolveCandidateSessions(
    lookup: DesktopMcpSessionLookup | undefined
  ): DesktopMcpRegisteredSession[] {
    if (!lookup) return []
    const kernelId = nonEmpty(lookup.kernelSessionId)
    if (kernelId) {
      const direct = this.sessionsByKernel.get(kernelId)
      return direct ? [direct] : []
    }

    const phiId = nonEmpty(lookup.phiSessionId)
    if (phiId) {
      const matched = this.sessionsForIds(this.kernelByPhiSessionId.get(phiId))
      if (matched.length > 0) return matched
    }

    const logicalId = nonEmpty(lookup.logicalSessionId)
    if (logicalId) {
      const matched = this.sessionsForIds(this.kernelByLogicalSessionId.get(logicalId))
      if (matched.length > 0) return matched
    }

    const bindingId = nonEmpty(lookup.bindingId)
    if (bindingId) {
      const matched = this.sessionsForIds(this.kernelByBindingId.get(bindingId))
      if (matched.length > 0) return matched
    }

    return this.resolveBySessionKey(nonEmpty(lookup.sessionKey))
  }

  private resolveUniqueSession(
    lookup: DesktopMcpSessionLookup | undefined
  ): DesktopMcpRegisteredSession | undefined {
    const candidates = this.resolveCandidateSessions(lookup)
    return candidates.length === 1 ? candidates[0] : undefined
  }

  private resolveBySessionKey(sessionKey: string | undefined): DesktopMcpRegisteredSession[] {
    if (!sessionKey) return []
    const direct = this.sessionsByKernel.get(sessionKey)
    if (direct) return [direct]
    return this.sessionsForIds(
      this.kernelByPhiSessionId.get(sessionKey) ??
        this.kernelByLogicalSessionId.get(sessionKey) ??
        this.kernelByBindingId.get(sessionKey)
    )
  }

  private resolveEffectivePermissionMode(
    input: DesktopMcpAuthorizeCallInput,
    registered: DesktopMcpRegisteredSession | undefined
  ): DesktopMcpPermissionMode {
    const registrationMode = registered?.resolvePermissionMode?.()
    if (isPermissionMode(registrationMode)) return registrationMode

    const explicit = this.explicitPermissionModeResolver?.({
      kernelSessionId: input.kernelSessionId,
      bindingId: input.bindingId,
      logicalSessionId: registered?.logicalSessionId ?? input.adapter.identity.runtimeSessionId,
      phiSessionId: registered?.phiSessionId ?? input.adapter.identity.sessionId,
      cwd: registered?.cwd ?? input.adapter.identity.cwd
    })
    if (isPermissionMode(explicit)) return explicit

    return 'ask'
  }

  private consumePermitTicket(
    key: string,
    input: DesktopMcpAuthorizeCallInput
  ): DesktopMcpAuthorizeResult {
    const ticket = this.tickets.get(key)
    if (!ticket) {
      return {
        allowed: false,
        reason: 'desktop_mcp_approval_required',
        message: 'Writable Desktop MCP tool requires explicit user approval in ask mode.'
      }
    }
    this.tickets.delete(key)

    if (ticket.expiresAt <= this.now()) {
      return {
        allowed: false,
        reason: 'desktop_mcp_approval_required',
        message: 'Desktop MCP approval ticket has expired.'
      }
    }

    let inputDigest: string
    try {
      inputDigest = canonicalDesktopMcpInputDigest(input.input)
    } catch {
      return {
        allowed: false,
        reason: 'desktop_mcp_approval_mismatch',
        message: 'Desktop MCP tool arguments exceeded canonicalization depth limit.'
      }
    }

    const matches =
      ticket.kernelSessionId === input.kernelSessionId &&
      ticket.bindingId === input.bindingId &&
      ticket.toolName === input.toolName &&
      ticket.signature === input.signature &&
      ticket.inputDigest === inputDigest
    if (!matches) {
      return {
        allowed: false,
        reason: 'desktop_mcp_approval_mismatch',
        message: 'Desktop MCP approval ticket does not match the current tool schema or arguments.'
      }
    }
    return { allowed: true }
  }

  private purgeTicketsForSession(kernelSessionId: string): void {
    const prefix = `${kernelSessionId}\0`
    for (const key of this.tickets.keys()) {
      if (key.startsWith(prefix)) this.tickets.delete(key)
    }
  }

  private pruneExpiredTickets(now: number): void {
    for (const [key, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(key)
    }
  }

  private evictOldestTicketsIfNeeded(): void {
    while (this.tickets.size >= this.maxTickets) {
      const oldest = this.tickets.keys().next().value
      if (oldest === undefined) break
      this.tickets.delete(oldest)
    }
  }
}

export const sharedDesktopMcpApprovalGate = new DesktopMcpApprovalGate()
