/**
 * Controlled child-session MCP proxy (§2.3 & §5.1 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Child sessions (`PlanStep` and `Specialist`) never spawn their own MCP servers;
 * instead, they receive tightly gated, read-through proxy wrappers over the parent
 * session's MCP tools.
 *
 * Strict invariants:
 * - `PlanInspect` and `ScientificAudit` NEVER receive MCP tools (fail-closed).
 * - Undeclared MCP locality fails closed as `desktop_host_bound` (blocked on SSH).
 * - `desktop_remote_safe` is allowed on SSH only when `egressAuthorized === true`.
 * - Every tool call re-checks role and locality policy at execution time.
 */

import type { PhiTool } from '../types'
import type { ExecutionLocality } from '../phi-extension/lib/capability-discovery'

export const CHILD_MCP_DENIED_ROLES: ReadonlySet<string> = new Set([
  'PlanInspect',
  'ScientificAudit'
])
const CHILD_MCP_DENIED_ROLES_LOWER: ReadonlySet<string> = new Set(
  [...CHILD_MCP_DENIED_ROLES].map((r) => r.toLowerCase())
)

export interface ChildMcpProxyCandidate {
  readonly name: string
  readonly server?: string
  /** Execution locality class; omitted/unknown fails closed as `desktop_host_bound`. */
  readonly locality?: ExecutionLocality
  readonly tool: PhiTool
}

export interface ChildMcpProxyPolicy {
  readonly roleName: string
  readonly executionHost: 'local' | 'ssh'
  readonly egressAuthorized?: boolean
  /** Live authorization getter evaluated at every tool execution so mid-run revocation takes effect immediately (§2.3). */
  readonly isEgressAuthorized?: () => boolean
  /** Live activation check evaluated at every tool execution so deactivated parent tools cannot be called via cached child handles. */
  readonly isToolActive?: (toolName: string) => boolean
  /** Optional allowlist of MCP tool names; when set, only matching names/servers are exposed. */
  readonly allowedToolNames?: readonly string[]
  /** Optional allowlist of MCP server names; combined with `allowedToolNames` when set. */
  readonly allowedServers?: readonly string[]
}

export type ChildMcpBlockReason =
  'role_mcp_forbidden' | 'host_incompatible' | 'egress_not_authorized' | 'not_in_allowlist'

export interface ChildMcpBlockedCandidate {
  readonly name: string
  readonly reason: ChildMcpBlockReason
}

export interface ChildMcpProxyResult {
  readonly tools: PhiTool[]
  readonly blocked: readonly ChildMcpBlockedCandidate[]
}

export function isChildRoleAllowedForMcpProxy(roleName: string): boolean {
  const trimmed = roleName.trim()
  if (!trimmed) return false
  return !CHILD_MCP_DENIED_ROLES_LOWER.has(trimmed.toLowerCase())
}

export function evaluateChildMcpCandidateLocality(
  locality: ExecutionLocality | undefined,
  executionHost: 'local' | 'ssh',
  egressAuthorized: boolean
): { allowed: true } | { allowed: false; reason: 'host_incompatible' | 'egress_not_authorized' } {
  const effectiveLocality: ExecutionLocality = locality ?? 'desktop_host_bound'
  if (executionHost === 'local') {
    return { allowed: true }
  }
  if (effectiveLocality === 'desktop_host_bound') {
    return { allowed: false, reason: 'host_incompatible' }
  }
  if (effectiveLocality === 'desktop_remote_safe') {
    return egressAuthorized
      ? { allowed: true }
      : { allowed: false, reason: 'egress_not_authorized' }
  }
  if (
    effectiveLocality === 'worker_local' ||
    effectiveLocality === 'target_bound' ||
    effectiveLocality === 'remote_worker_supported'
  ) {
    return { allowed: true }
  }
  return { allowed: false, reason: 'host_incompatible' }
}

function matchesAllowlist(
  candidate: ChildMcpProxyCandidate,
  allowedToolNames?: ReadonlySet<string>,
  allowedServers?: ReadonlySet<string>
): boolean {
  if (!allowedToolNames && !allowedServers) return true
  if (allowedToolNames?.has(candidate.name)) return true
  if (allowedServers && candidate.server && allowedServers.has(candidate.server)) return true
  return false
}

export function buildControlledChildMcpTools(
  candidates: readonly ChildMcpProxyCandidate[],
  policy: ChildMcpProxyPolicy
): ChildMcpProxyResult {
  const blocked: ChildMcpBlockedCandidate[] = []
  if (!isChildRoleAllowedForMcpProxy(policy.roleName)) {
    for (const candidate of candidates) {
      blocked.push({ name: candidate.name, reason: 'role_mcp_forbidden' })
    }
    return { tools: [], blocked }
  }

  const allowedToolSet =
    policy.allowedToolNames !== undefined ? new Set(policy.allowedToolNames) : undefined
  const allowedServerSet =
    policy.allowedServers !== undefined ? new Set(policy.allowedServers) : undefined
  const isEgressAuthorizedNow = (): boolean =>
    policy.isEgressAuthorized
      ? policy.isEgressAuthorized() === true
      : policy.egressAuthorized === true
  const egressAuthorized = isEgressAuthorizedNow()
  const tools: PhiTool[] = []
  const seenNames = new Set<string>()

  for (const candidate of candidates) {
    if (!candidate.name || seenNames.has(candidate.name)) continue
    if (policy.isToolActive && !policy.isToolActive(candidate.name)) {
      blocked.push({ name: candidate.name, reason: 'not_in_allowlist' })
      continue
    }
    if (!matchesAllowlist(candidate, allowedToolSet, allowedServerSet)) {
      blocked.push({ name: candidate.name, reason: 'not_in_allowlist' })
      continue
    }
    const localityDecision = evaluateChildMcpCandidateLocality(
      candidate.locality,
      policy.executionHost,
      egressAuthorized
    )
    if (!localityDecision.allowed) {
      blocked.push({ name: candidate.name, reason: localityDecision.reason })
      continue
    }
    seenNames.add(candidate.name)
    const parentTool = candidate.tool
    const proxiedTool: PhiTool = {
      ...parentTool,
      name: candidate.name,
      execute: async (toolCallId, params, onUpdate, ctx, signal) => {
        if (!isChildRoleAllowedForMcpProxy(policy.roleName)) {
          throw new Error(
            `MCP tool "${candidate.name}" is forbidden for child role "${policy.roleName}".`
          )
        }
        if (policy.isToolActive && !policy.isToolActive(candidate.name)) {
          throw new Error(`MCP tool "${candidate.name}" is no longer active in parent session.`)
        }
        const liveCheck = evaluateChildMcpCandidateLocality(
          candidate.locality,
          policy.executionHost,
          isEgressAuthorizedNow()
        )
        if (!liveCheck.allowed) {
          throw new Error(
            `MCP tool "${candidate.name}" is blocked on ${policy.executionHost} (${liveCheck.reason}).`
          )
        }
        return parentTool.execute(toolCallId, params, onUpdate, ctx, signal)
      }
    }
    tools.push(proxiedTool)
  }

  return { tools, blocked }
}
