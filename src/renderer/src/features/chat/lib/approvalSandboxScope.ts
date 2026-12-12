import {
  HARD_DENY_RISK_REASONS,
  SANDBOX_ONE_SHOT_BYPASS_RISK_REASONS,
  type RiskReasonCode
} from '../../../../../shared/tool-policy'
import type { ToolApprovalRequest } from '../../../types'

export type ApprovalSandboxScope = 'bypass' | 'scoped_write'

/**
 * Classifies the one-shot OS sandbox permission that approving a shell tool call
 * will grant, sharing the same risk-reason sets as `deriveSandboxOverrideFromApproval`.
 * Never grants or implies a session-wide write or sandbox-bypass whitelist.
 */
export function describeApprovalSandboxScope(
  request: Pick<ToolApprovalRequest, 'toolName' | 'policyReason' | 'outsideProject'> | null
): ApprovalSandboxScope | undefined {
  if (!request) return undefined
  if (request.toolName !== 'bash' && request.toolName !== 'powershell') return undefined
  const reason = request.policyReason as RiskReasonCode | undefined
  if (reason && HARD_DENY_RISK_REASONS.has(reason)) {
    return undefined
  }
  if (reason && SANDBOX_ONE_SHOT_BYPASS_RISK_REASONS.has(reason)) {
    return 'bypass'
  }
  if (
    request.policyReason === 'external_user_write' ||
    (Boolean(request.outsideProject?.path?.trim()) && request.outsideProject?.readOnly !== true)
  ) {
    return 'scoped_write'
  }
  return undefined
}
