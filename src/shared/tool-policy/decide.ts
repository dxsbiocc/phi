import {
  evaluateGlobalCommandAllowlist,
  evaluateGlobalDenyAndProtectedPathRules,
  isValidGlobalSecurityPolicy
} from './global-rules'
import { isValidOutsideProjectGrant, matchesOutsideProjectGrants } from './outside-project'
import { isValidRiskAssessment, type RiskAssessment } from './risk'
import type {
  ToolClassification,
  ToolPermissionMode,
  ToolPolicyCall,
  ToolPolicyDecision,
  ToolPolicySnapshot
} from './types'
import { isPlanDraftWriteAllowed, isXdevToolTransportCall } from './xdev-and-plan'

export const RISKY_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  // Runs arbitrary Python/JS, so it can mutate the project just like bash.
  'eval',
  'powershell',
  'edit',
  'write',
  'ast_edit',
  'memory_edit',
  'manage_skill',
  'rewind',
  'notebook',
  'new_context',
  'retain',
  'security_scan',
  'task',
  'mcp__composio_multi_execute_tool',
  'mcp__composio_manage_connections',
  'mcp__composio_remote_workbench',
  'mcp__composio_remote_bash_tool'
])

/**
 * Verified read-only built-in tools that never mutate workspace files, skills, memory,
 * or external state (outside-project path access is still gated separately in step 2).
 * Any tool not listed here AND not explicitly classified as `'read'` in the policy snapshot
 * or worker-declared classifications fails closed in `ask` mode.
 */
export const VERIFIED_READ_ONLY_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  // OMP read-only filesystem / code inspection tools
  'read',
  'glob',
  'grep',
  'find',
  'ls',
  'search',
  'ast_grep',
  // OMP read-only web / network fetch tools
  'fetch',
  'web_search',
  // OMP read-only session coordination / memory query tools
  'todo',
  'ask',
  'wait',
  'think',
  'yield',
  'recall',
  'reflect'
])

/** Built-in read-only discovery tools published in Desktop's default classification table. */
export const BUILTIN_READ_ONLY_TOOL_CLASSIFICATIONS: Readonly<Record<string, ToolClassification>> =
  Object.freeze({
    mcp__composio_search_tools: 'read'
  })

function isValidPermissionMode(value: unknown): value is ToolPermissionMode {
  return value === 'ask' || value === 'auto' || value === 'full'
}

function isValidClassification(value: unknown): value is ToolClassification {
  return value === 'read' || value === 'write' || value === 'exec'
}

const CLASSIFICATION_SEVERITY: Readonly<Record<ToolClassification, number>> = {
  read: 1,
  write: 2,
  exec: 3
}

function stricterClassification(a: ToolClassification, b: ToolClassification): ToolClassification {
  return CLASSIFICATION_SEVERITY[a] >= CLASSIFICATION_SEVERITY[b] ? a : b
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isOptionalStringArray(value: unknown): boolean {
  return (
    value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  )
}

function isOptionalGrantArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(isValidOutsideProjectGrant))
}

export function isValidToolPolicySnapshot(snapshot: unknown): snapshot is ToolPolicySnapshot {
  if (!isPlainObject(snapshot)) return false
  if (!isPositiveInteger(snapshot.version)) return false
  if (!isValidPermissionMode(snapshot.permissionMode)) return false
  if (!isPlainObject(snapshot.toolClassifications)) return false
  if (snapshot.projectRoot !== undefined && typeof snapshot.projectRoot !== 'string') return false
  if (!isOptionalStringArray(snapshot.failClosedUnknownTools)) return false
  if (!isOptionalGrantArray(snapshot.outsideProjectGrants)) return false
  if (snapshot.globalRules !== undefined && !isValidGlobalSecurityPolicy(snapshot.globalRules)) {
    return false
  }
  return true
}

function lookupClassification(
  classifications: Readonly<Record<string, ToolClassification>>,
  key: string
): ToolClassification | undefined {
  if (!Object.prototype.hasOwnProperty.call(classifications, key)) return undefined
  const value = classifications[key]
  // Any present entry with an unrecognized value fails closed to 'write'.
  return isValidClassification(value) ? value : 'write'
}

function resolveSkillRunClassification(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall
): ToolClassification {
  const skill = typeof call.input.skill === 'string' ? call.input.skill : ''
  const script = typeof call.input.script === 'string' ? call.input.script : ''
  if (skill && script) {
    const specific = lookupClassification(
      snapshot.toolClassifications,
      `skill_run:${skill}/${script}`
    )
    if (specific !== undefined) return specific
  }
  const generic = lookupClassification(snapshot.toolClassifications, 'skill_run')
  if (generic !== undefined) return generic
  if (isValidClassification(call.declaredClassification)) return call.declaredClassification
  // Fail closed when skill_run classification is unknown.
  return 'write'
}

function resolveToolClassification(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall
): ToolClassification | undefined {
  if (call.toolName === 'skill_run') return resolveSkillRunClassification(snapshot, call)

  const fromSnapshot = lookupClassification(snapshot.toolClassifications, call.toolName)
  const declared = isValidClassification(call.declaredClassification)
    ? call.declaredClassification
    : undefined
  if (fromSnapshot !== undefined) {
    // For non-MCP tools, never let a stale snapshot `'read'` downgrade a stricter worker-declared
    // `'write'`/`'exec'` classification; Desktop MCP catalog remains authoritative for `mcp__*`.
    if (declared !== undefined && !call.toolName.startsWith('mcp__')) {
      return stricterClassification(fromSnapshot, declared)
    }
    return fromSnapshot
  }
  if (declared !== undefined) return declared

  if (VERIFIED_READ_ONLY_BUILTIN_TOOLS.has(call.toolName)) {
    return 'read'
  }

  if (
    snapshot.failClosedUnknownTools?.includes(call.toolName) ||
    call.toolName.startsWith('mcp__')
  ) {
    return 'write'
  }
  return undefined
}

function decideOutsideProject(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall,
  outsideProject: string
): ToolPolicyDecision {
  if (
    matchesOutsideProjectGrants(snapshot.outsideProjectGrants, call.toolName, outsideProject, {
      cwd: call.cwd ?? snapshot.projectRoot,
      homeDir: call.homeDir
    })
  ) {
    return { action: 'allow', reason: 'outside_project_session_grant' }
  }
  return { action: 'ask', kind: 'outside_project', reason: 'outside_project' }
}

function decideWithRisk(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall,
  risk: RiskAssessment
): ToolPolicyDecision {
  // High-risk operations require approval in both `ask` and `auto`; only `full` allows them.
  if (risk.level === 'high') {
    if (snapshot.permissionMode === 'full') {
      return { action: 'allow', reason: 'permission_mode_full' }
    }
    return {
      action: 'ask',
      kind: 'high_risk',
      reason: risk.reasons[0] ?? 'high_risk'
    }
  }

  // Outside-project non-high access (e.g., ephemeral /tmp or non-sensitive external read):
  // `auto` and `full` allow without interruption; `ask` still checks session grants or prompts.
  if (typeof call.outsideProject === 'string' && call.outsideProject.length > 0) {
    if (snapshot.permissionMode === 'ask') {
      return decideOutsideProject(snapshot, call, call.outsideProject)
    }
    return {
      action: 'allow',
      reason: risk.level === 'safe' ? 'risk_safe' : `permission_mode_${snapshot.permissionMode}`
    }
  }

  const isRisky = RISKY_TOOLS.has(call.toolName)
  const classified = resolveToolClassification(snapshot, call)
  if (classified === 'read' && !isRisky) {
    return { action: 'allow', reason: 'read_only_tool' }
  }

  if (snapshot.permissionMode !== 'ask') {
    return { action: 'allow', reason: `permission_mode_${snapshot.permissionMode}` }
  }

  const allowlisted = evaluateGlobalCommandAllowlist(snapshot, call)
  if (allowlisted) return allowlisted

  if (isRisky) {
    return {
      action: 'ask',
      kind: 'risky',
      reason: 'risky_tool'
    }
  }

  return {
    action: 'ask',
    kind: 'classified',
    reason:
      classified === 'write' || classified === 'exec'
        ? `classified_${classified}`
        : 'unknown_tool_requires_approval'
  }
}

/**
 * Pure, synchronous execution-point tool policy evaluation shared by Local and SSH sessions.
 * Fail-closed whenever the snapshot is missing/invalid or any tool is not explicitly classified
 * as read-only (neither on `VERIFIED_READ_ONLY_BUILTIN_TOOLS` nor declared `'read'`).
 */
function evaluateRiskPreflight(call: ToolPolicyCall): ToolPolicyDecision | undefined {
  if (call.risk === undefined) return undefined
  if (!isValidRiskAssessment(call.risk)) {
    return { action: 'ask', kind: 'unknown_policy', reason: 'invalid_risk_assessment' }
  }
  if (call.risk.level === 'hard_deny') {
    return { action: 'deny', reason: call.risk.reasons[0] ?? 'hard_deny' }
  }
  return undefined
}

function evaluateEarlyAllow(call: ToolPolicyCall): ToolPolicyDecision | undefined {
  if (
    call.planModeActive === true &&
    call.planExecuteModeActive !== true &&
    (call.toolName === 'propose' ||
      ((call.toolName === 'write' || call.toolName === 'edit') &&
        isPlanDraftWriteAllowed(call.toolName, call.input)))
  ) {
    return { action: 'allow', reason: 'plan_mode_allowed' }
  }
  if (isXdevToolTransportCall(call.toolName, call.input)) {
    return { action: 'allow', reason: 'xdev_transport_passthrough' }
  }
  return undefined
}

export function decideToolPolicy(
  snapshot: ToolPolicySnapshot | null | undefined,
  call: ToolPolicyCall
): ToolPolicyDecision {
  // 1. Fail-closed on missing/invalid snapshot. NEVER return allow.
  if (!isValidToolPolicySnapshot(snapshot)) {
    return {
      action: 'ask',
      kind: 'unknown_policy',
      reason: 'missing_or_invalid_policy_snapshot'
    }
  }

  // 2. Fail-closed on malformed risk assessment; enforce hard_deny across ALL modes.
  const riskPreflight = evaluateRiskPreflight(call)
  if (riskPreflight) return riskPreflight

  // 2.5. Global security policy: command denylist and protected sensitive paths.
  const globalRuleDecision = evaluateGlobalDenyAndProtectedPathRules(snapshot, call)
  if (globalRuleDecision) return globalRuleDecision

  // 3-4. Plan-mode draft writes and OMP `write xd://<tool>` transport pass-through.
  const earlyAllow = evaluateEarlyAllow(call)
  if (earlyAllow) return earlyAllow

  // 5. Risk-aware decision matrix (Ask / Auto / Full).
  if (call.risk !== undefined) {
    return decideWithRisk(snapshot, call, call.risk)
  }

  // 6. Legacy fallback when no RiskAssessment is provided: outside-project gates all modes.
  if (typeof call.outsideProject === 'string' && call.outsideProject.length > 0) {
    return decideOutsideProject(snapshot, call, call.outsideProject)
  }

  // 7. Tool classification & fail-closed gating check.
  // Only tools explicitly classified as `'read'` (and not on `RISKY_TOOLS`) are allowed without
  // checking permissionMode. Unknown / unclassified tools fail closed.
  const isRisky = RISKY_TOOLS.has(call.toolName)
  const classified = resolveToolClassification(snapshot, call)
  if (classified === 'read' && !isRisky) {
    return { action: 'allow', reason: 'read_only_tool' }
  }

  // 8. Permission mode for gated in-project tools.
  if (snapshot.permissionMode !== 'ask') {
    return { action: 'allow', reason: `permission_mode_${snapshot.permissionMode}` }
  }

  const allowlisted = evaluateGlobalCommandAllowlist(snapshot, call)
  if (allowlisted) return allowlisted

  if (isRisky) {
    return {
      action: 'ask',
      kind: 'risky',
      reason: 'risky_tool'
    }
  }

  return {
    action: 'ask',
    kind: 'classified',
    reason:
      classified === 'write' || classified === 'exec'
        ? `classified_${classified}`
        : 'unknown_tool_requires_approval'
  }
}
