import { isValidOutsideProjectGrant, matchesOutsideProjectGrants } from './outside-project'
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
  'mcp__composio_multi_execute_tool',
  'mcp__composio_manage_connections',
  'mcp__composio_remote_workbench',
  'mcp__composio_remote_bash_tool'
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

function stricterClassification(
  a: ToolClassification,
  b: ToolClassification
): ToolClassification {
  return CLASSIFICATION_SEVERITY[a] >= CLASSIFICATION_SEVERITY[b] ? a : b
}

export function isValidToolPolicySnapshot(snapshot: unknown): snapshot is ToolPolicySnapshot {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false
  const record = snapshot as Record<string, unknown>
  if (
    typeof record.version !== 'number' ||
    !Number.isInteger(record.version) ||
    record.version < 1
  ) {
    return false
  }
  if (!isValidPermissionMode(record.permissionMode)) return false
  if (
    !record.toolClassifications ||
    typeof record.toolClassifications !== 'object' ||
    Array.isArray(record.toolClassifications)
  ) {
    return false
  }
  if (record.projectRoot !== undefined && typeof record.projectRoot !== 'string') {
    return false
  }
  if (
    record.failClosedUnknownTools !== undefined &&
    (!Array.isArray(record.failClosedUnknownTools) ||
      !record.failClosedUnknownTools.every((item) => typeof item === 'string'))
  ) {
    return false
  }
  if (
    record.outsideProjectGrants !== undefined &&
    (!Array.isArray(record.outsideProjectGrants) ||
      !record.outsideProjectGrants.every(isValidOutsideProjectGrant))
  ) {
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

function resolveToolClassification(
  snapshot: ToolPolicySnapshot,
  call: ToolPolicyCall
): ToolClassification | undefined {
  if (call.toolName === 'skill_run') {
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

/**
 * Pure, synchronous execution-point tool policy evaluation shared by Local and SSH sessions.
 * Fail-closed whenever the snapshot is missing/invalid or an MCP / `skill_run` tool is unclassified.
 */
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

  // 2. Outside-project calls apply in all permission modes.
  if (typeof call.outsideProject === 'string' && call.outsideProject.length > 0) {
    return decideOutsideProject(snapshot, call, call.outsideProject)
  }

  // 3. Plan-mode allowed draft writes (`local://` and `xd://propose`), strictly gated on planModeActive.
  if (
    call.planModeActive === true &&
    (call.toolName === 'write' || call.toolName === 'edit') &&
    isPlanDraftWriteAllowed(call.toolName, call.input)
  ) {
    return { action: 'allow', reason: 'plan_mode_allowed' }
  }

  // 4. OMP `write xd://<tool>` transport pass-through (except direct devices).
  if (isXdevToolTransportCall(call.toolName, call.input)) {
    return { action: 'allow', reason: 'xdev_transport_passthrough' }
  }

  // 5. Tool classification & gating check.
  const isRisky = RISKY_TOOLS.has(call.toolName)
  const classified = resolveToolClassification(snapshot, call)
  if (classified !== 'exec' && classified !== 'write' && !isRisky) {
    return { action: 'allow', reason: 'read_only_tool' }
  }

  // 6. Permission mode for gated in-project tools.
  if (snapshot.permissionMode !== 'ask') {
    return { action: 'allow', reason: `permission_mode_${snapshot.permissionMode}` }
  }

  return {
    action: 'ask',
    kind: isRisky ? 'risky' : 'classified',
    reason: isRisky ? 'risky_tool' : `classified_${classified}`
  }
}
