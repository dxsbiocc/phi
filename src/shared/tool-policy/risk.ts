export type TrustZone =
  'project' | 'ephemeral' | 'managed_runtime' | 'shared_reference' | 'protected' | 'external_user'

export type RiskLevel = 'safe' | 'moderate' | 'high' | 'hard_deny'

export type RiskReasonCode =
  | 'protected_write'
  | 'shared_reference_mutation'
  | 'managed_runtime_mutation'
  | 'refused_xdev_call'
  | 'protected_read'
  | 'external_user_write'
  | 'raw_data_destructive_op'
  | 'destructive_delete'
  | 'privilege_escalation'
  | 'shared_host_process_kill'
  | 'pipe_to_shell'
  | 'unmanaged_host_pkg_install'
  | 'irreversible_remote_action'
  | 'unknown_or_unclassified_tool'

export interface RiskAssessment {
  readonly level: RiskLevel
  readonly reasons: readonly RiskReasonCode[]
  readonly summary?: string
  readonly targetPath?: string
}

export const RISK_LEVEL_ORDER: Readonly<Record<RiskLevel, number>> = Object.freeze({
  safe: 0,
  moderate: 1,
  high: 2,
  hard_deny: 3
})

const VALID_RISK_LEVELS: ReadonlySet<string> = new Set<RiskLevel>([
  'safe',
  'moderate',
  'high',
  'hard_deny'
])

/** Risk reasons that are always hard-denied and must never receive a sandbox override. */
export const HARD_DENY_RISK_REASONS: ReadonlySet<RiskReasonCode> = new Set<RiskReasonCode>([
  'protected_write',
  'shared_reference_mutation',
  'managed_runtime_mutation',
  'refused_xdev_call'
])

/**
 * Risk reasons whose user-approved shell execution requires a one-shot OS sandbox
 * bypass (for example unmanaged package installs or sudo/protected reads).
 */
export const SANDBOX_ONE_SHOT_BYPASS_RISK_REASONS: ReadonlySet<RiskReasonCode> =
  new Set<RiskReasonCode>(['unmanaged_host_pkg_install', 'privilege_escalation', 'protected_read'])

const VALID_RISK_REASON_CODES: ReadonlySet<string> = new Set<RiskReasonCode>([
  'protected_write',
  'shared_reference_mutation',
  'managed_runtime_mutation',
  'refused_xdev_call',
  'protected_read',
  'external_user_write',
  'raw_data_destructive_op',
  'destructive_delete',
  'privilege_escalation',
  'shared_host_process_kill',
  'pipe_to_shell',
  'unmanaged_host_pkg_install',
  'irreversible_remote_action',
  'unknown_or_unclassified_tool'
])

export function isValidRiskLevel(value: unknown): value is RiskLevel {
  return typeof value === 'string' && VALID_RISK_LEVELS.has(value)
}

export function isRiskReasonCode(value: unknown): value is RiskReasonCode {
  return typeof value === 'string' && VALID_RISK_REASON_CODES.has(value)
}

export function isValidRiskAssessment(value: unknown): value is RiskAssessment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (!isValidRiskLevel(record.level)) return false
  if (!Array.isArray(record.reasons) || !record.reasons.every(isRiskReasonCode)) return false
  if (record.summary !== undefined && typeof record.summary !== 'string') return false
  if (record.targetPath !== undefined && typeof record.targetPath !== 'string') return false
  return true
}

export function mergeRiskAssessments(
  a: RiskAssessment | undefined,
  b: RiskAssessment | undefined
): RiskAssessment | undefined {
  if (!a) return b
  if (!b) return a
  const aRank = RISK_LEVEL_ORDER[a.level]
  const bRank = RISK_LEVEL_ORDER[b.level]
  const primary = bRank > aRank ? b : a
  const secondary = bRank > aRank ? a : b
  const reasons = [...primary.reasons]
  for (const code of secondary.reasons) {
    if (!reasons.includes(code)) reasons.push(code)
  }
  return {
    level: primary.level,
    reasons,
    ...(primary.summary !== undefined
      ? { summary: primary.summary }
      : secondary.summary !== undefined
        ? { summary: secondary.summary }
        : {}),
    ...(primary.targetPath !== undefined
      ? { targetPath: primary.targetPath }
      : secondary.targetPath !== undefined
        ? { targetPath: secondary.targetPath }
        : {})
  }
}
