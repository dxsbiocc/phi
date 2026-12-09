import type { ToolPolicyCall, ToolPolicyDecision } from '../../../../shared/tool-policy'

export type PhiWorkMode = 'auto' | 'direct' | 'plan' | 'plan_execute'
export interface PhiExtensionFallbackConfig {
  afterFailures: number
  tools: string[]
  match: string[]
}

export interface PhiExtensionAgentConfig {
  name: string
  delegationMode?: 'required-first' | 'preferred' | 'optional'
  fallback?: PhiExtensionFallbackConfig
}

export interface PhiExtensionEnvironmentBinding {
  ref: string
  variables: Record<string, string>
  pluginId?: string
}

/** Plain per-session data that can be uploaded with the extension package. */
export interface PhiExtensionConfig {
  cwd: string
  /** Phi's per-install data root; installed packages live under its `packages` directory. */
  agentDir: string
  projectBound: boolean
  enableToolApproval: boolean
  sessionId: string
  agentRunId?: string
  useBrowserTextVault: boolean
  workMode?: PhiWorkMode
  environmentBinding?: PhiExtensionEnvironmentBinding
  phiAgents: PhiExtensionAgentConfig[]
}

export interface PhiExtensionToolApprovalRequest {
  sessionId: string
  agentRunId?: string
  toolCallId: string
  toolName: string
  input: unknown
  /** Set when the call reaches this path outside the project; the user must approve it. */
  outsideProject?: string
  policyVersion?: number
  policyReason?: string
  policyCall?: ToolPolicyCall
}

export interface PhiExtensionToolPolicyEvaluation {
  readonly decision: ToolPolicyDecision
  readonly policyVersion?: number
  readonly call: ToolPolicyCall
}

export interface PhiExtensionToolPolicyDeniedReport {
  sessionId: string
  agentRunId?: string
  toolCallId: string
  toolName: string
  input: unknown
  outsideProject?: string
  policyVersion?: number
  reason: string
}

export interface PhiExtensionFallbackReadiness {
  allowed: boolean
  failures: number
  reason?: string
}

export interface PhiPlanStepsToolResult {
  content: Array<{ type: 'text'; text: string }>
  details?: {
    decision?: 'approve' | 'revise' | 'cancel' | 'direct'
    plan?: unknown
    validationErrors?: string[]
  }
  isError?: boolean
}

/** Live Phi-side state used by otherwise self-contained extension factories. */
export interface PhiExtensionHost {
  nextActionSuggestionsEnabled(): Promise<boolean>
  planModeActive(): boolean
  planExecuteModeActive(): boolean
  activePlanReadOnly?(): boolean
  isReadOnlyPlanningTool?(toolName: string, input: unknown): boolean
  proposePlanSteps(input: unknown): Promise<PhiPlanStepsToolResult>
  retryPlanStep?(input: {
    runId: string
    stepId: string
    guidance: string
  }): Promise<PhiPlanStepsToolResult>
  enterAutoPlanMode?(input: { execute: boolean; reason: string }): Promise<void>
  evaluateToolPolicy?(request: {
    sessionId: string
    agentRunId?: string
    toolCallId: string
    toolName: string
    input: unknown
    outsideProject?: string
  }): PhiExtensionToolPolicyEvaluation
  reportToolPolicyDenied?(request: PhiExtensionToolPolicyDeniedReport): void
  requestToolApproval(request: PhiExtensionToolApprovalRequest): Promise<unknown>
  browserApprovalInput(toolCallId: string, input: unknown): unknown
  markBrowserTextDenied(toolCallId: string): void
  fallbackReadiness(agent: string, afterFailures: number): PhiExtensionFallbackReadiness
  environmentBinding(): PhiExtensionEnvironmentBinding | undefined
  hostEnvironment(): Readonly<Record<string, string | undefined>>
}
