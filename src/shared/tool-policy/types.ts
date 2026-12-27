import type { GlobalSecurityPolicy } from './global-rules'
import type { RiskAssessment } from './risk'

export type ToolPermissionMode = 'ask' | 'auto' | 'full'

export type ToolClassification = 'read' | 'write' | 'exec'

export interface OutsideProjectGrant {
  readonly toolName: string
  readonly directory: string
  readonly readOnly: true
}

export interface ToolPolicySnapshot {
  readonly version: number
  readonly permissionMode: ToolPermissionMode
  readonly projectRoot?: string
  readonly toolClassifications: Readonly<Record<string, ToolClassification>>
  readonly failClosedUnknownTools?: readonly string[]
  readonly outsideProjectGrants?: readonly OutsideProjectGrant[]
  readonly globalRules?: GlobalSecurityPolicy
}

export interface ToolPolicyCall {
  readonly toolName: string
  readonly input: Readonly<Record<string, unknown>>
  readonly outsideProject?: string
  readonly risk?: RiskAssessment
  readonly cwd?: string
  readonly planModeActive?: boolean
  readonly planExecuteModeActive?: boolean
  readonly declaredClassification?: ToolClassification
  readonly agentRunId?: string
  /** Optional home directory used to expand `~` when matching outside-project grants. */
  readonly homeDir?: string
}

export type ToolPolicyDecision =
  | { readonly action: 'allow'; readonly reason: string }
  | { readonly action: 'deny'; readonly reason: string }
  | {
      readonly action: 'ask'
      readonly kind: 'risky' | 'classified' | 'outside_project' | 'high_risk' | 'unknown_policy'
      readonly reason: string
    }
