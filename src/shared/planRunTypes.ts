import type { PlanRunAuditSummary } from './scientificAuditTypes'
import type { MatrixValueSemantics } from './scientificContextTypes'
import {
  PLAN_SPEC_VERSION,
  LEGACY_PLAN_SPEC_VERSION,
  type PlanStepAccess,
  type PlanStepCapability
} from './kernel-protocol/plan-capabilities'
export {
  PLAN_SPEC_VERSION,
  LEGACY_PLAN_SPEC_VERSION,
  PLAN_DEFAULT_STEP_AGENT,
  PLAN_INSPECT_STEP_AGENT,
  isIsolatedAuditComputeAgent,
  isSystemReadOnlyPlanAgent,
  PLAN_STEP_CAPABILITIES,
  planStepAccessFromCapabilities,
  isPlanStepCapabilityCombination,
  resolvePlanStepCapabilities,
  type PlanStepAccess,
  type PlanStepCapability
} from './kernel-protocol/plan-capabilities'

export const PLAN_MAX_STEPS = 20
export const PLAN_MAX_HYPOTHESES = 10
export const PLAN_MAX_STEP_ID_LENGTH = 40
export const PLAN_MAX_STEP_TITLE_LENGTH = 80
export const PLAN_MAX_STEP_INSTRUCTIONS_LENGTH = 4_000
export const PLAN_MAX_STEP_ACCEPTANCE_LENGTH = 1_000
export const PLAN_MAX_REPORT_SUMMARY_BYTES = 8 * 1_024
export const PLAN_MAX_RETRY_GUIDANCE_BYTES = 2 * 1_024
export const PLAN_MAX_FAILURE_HISTORY = 5
export const PLAN_MAX_AGENT_RETRIES = 2
export const PLAN_STEP_PROMPT_MAX_BYTES = 30 * 1_024
export const PLAN_MAX_REPLANS = 2
export const PLAN_DEFAULT_MAX_CONCURRENT = 3
export const PLAN_RUN_STATUSES = ['running', 'paused', 'completed', 'stopped'] as const
export const PLAN_STEP_STATUSES = [
  'pending',
  'launching',
  'running',
  'unknown',
  'done',
  'failed',
  'skipped',
  'cancelled',
  'interrupted'
] as const
export const PLAN_STEP_REPORT_STATUSES = [
  'completed',
  'partial',
  'not_found',
  'blocked',
  'failed'
] as const
export const PLAN_RUN_PAUSE_REASONS = [
  'user',
  'step_failed',
  'interrupted',
  'needs_input',
  'unknown'
] as const

export const PLAN_STEP_CHECK_KINDS = [
  'file_exists',
  'non_empty_file',
  'json_valid',
  'table_schema'
] as const

export type PlanStepCheckKind = (typeof PLAN_STEP_CHECK_KINDS)[number]

/** Closed list of host-evaluated, read-only post-step objective checks (R12). */
export type PlanStepVerificationCheck =
  | { kind: 'file_exists'; path: string }
  | { kind: 'non_empty_file'; path: string }
  | { kind: 'json_valid'; path: string }
  | {
      kind: 'table_schema'
      path: string
      format?: 'tsv' | 'csv'
      minDataRows?: number
      minColumns?: number
      requiredColumns?: string[]
    }

export interface PlanStepVerificationResult {
  ok: boolean
  failures: string[]
}

export interface PlanStepInputContract {
  /** Project-relative path to an upstream artifact whose scientific context must be checked before launch (R14). */
  path: string
  expectedReferenceAssembly?: string
  /** Project-relative path to another artifact whose reference assembly must match this one. */
  mustMatchReferenceWith?: string
  requiredMatrixSemantics?: MatrixValueSemantics[]
  /** Project-relative path to another artifact whose sample IDs must match this one. */
  requireSampleMatchWith?: string
  requireDonorMapping?: boolean
}

export type PlanStepPreflightResult =
  | { status: 'compatible' }
  | { status: 'needs_input'; missingInputs: string[]; summary: string }
  | { status: 'incompatible'; reasons: string[] }

export const LITERATURE_VERIFICATION_STATUSES = ['verified', 'unverified_offline'] as const
export type LiteratureVerificationStatus = (typeof LITERATURE_VERIFICATION_STATUSES)[number]

export const STATISTICAL_UNITS = ['donor', 'sample', 'library', 'cell', 'locus'] as const
export type StatisticalUnit = (typeof STATISTICAL_UNITS)[number]

export const HYPOTHESIS_VERDICTS = [
  'supported',
  'refuted',
  'inconclusive',
  'blocked_by_qc'
] as const
export type HypothesisVerdictStatus = (typeof HYPOTHESIS_VERDICTS)[number]

export const HYPOTHESIS_ORIGINS = [
  'initial',
  'agent_proposed',
  'user_edited',
  'user_custom'
] as const
export type HypothesisOrigin = (typeof HYPOTHESIS_ORIGINS)[number]

export interface HypothesisVerdictRecord {
  hypothesisId: string
  verdict: HypothesisVerdictStatus
}

export interface ScientificKeyMetricRecord {
  name: string
  value: number
  sourcePath: string
  column?: string
}

export interface PlanLiteratureReviewDecision {
  /** Whether the agent determined prior literature/research retrieval was needed for this task. */
  needed: boolean
  /** Concise reason why literature retrieval was performed or skipped. */
  rationale: string
  /** Optional concise search scope or framing (e.g. PICO / key concepts) when needed is true. */
  scope?: string
  /** Databases or search sources actually consulted (e.g. PubMed, bioRxiv, Semantic Scholar). */
  databases?: string[]
  /** Thematic synthesis of consensus, conflicts, and research gaps motivating hypotheses. */
  synthesis?: string
  /** Verified citations, DOIs, PMIDs, or URLs retrieved when needed is true. */
  references?: string[]
  /** Host-evaluated verification state of `references` when literature retrieval was performed. */
  verificationStatus?: LiteratureVerificationStatus
}

export interface PlanHypothesis {
  id: string
  /** Concrete, testable hypothesis statement. */
  statement: string
  /** Mechanistic explanation (how/why) rather than pure correlation. */
  mechanism?: string
  /** Why this hypothesis is plausible given the task, data, or literature synthesis. */
  rationale?: string
  /** Whether the user selected this hypothesis for verification in the plan. */
  selected: boolean
  /** Provenance of how this hypothesis entered the current round. */
  origin?: HypothesisOrigin
  /** Hypothesis ID from an earlier round that this hypothesis refined or branched from. */
  parentHypothesisId?: string
  /** Independent biological/experimental replication unit to prevent pseudoreplication. */
  statisticalUnit?: StatisticalUnit
  /** Specific directional or quantitative prediction expected if the hypothesis holds. */
  prediction?: string
  /** Observable evidence criteria that would support or refute the hypothesis. */
  testCriteria?: string
  /** Explicit observable evidence that would disprove/falsify this hypothesis. */
  falsificationCriteria?: string
  /** Key confounders, batch/donor nesting, or alternative explanations to control during testing. */
  confounders?: string[]
}

export const PLAN_METHOD_INTENT_MODES = ['required', 'preferred', 'forbidden'] as const
export type PlanMethodIntentMode = (typeof PLAN_METHOD_INTENT_MODES)[number]

export const PLAN_ROUTE_SELECTIONS = ['required', 'preferred'] as const
export type PlanRouteSelection = (typeof PLAN_ROUTE_SELECTIONS)[number]

export const PLAN_CAPABILITY_KINDS = [
  'wrapper',
  'skill',
  'mcp',
  'plugin',
  'inspect',
  'script'
] as const
export type PlanCapabilityKind = (typeof PLAN_CAPABILITY_KINDS)[number]

export const PLAN_CAPABILITY_SOURCES = [
  'builtin',
  'project',
  'plugin',
  'official_package',
  'local_custom'
] as const
export type PlanCapabilitySource = (typeof PLAN_CAPABILITY_SOURCES)[number]

export interface PlanCapabilityRef {
  kind: PlanCapabilityKind
  source?: PlanCapabilitySource
  packageId?: string
  id?: string
  versionConstraint?: string
  server?: string
  tool?: string
  /** Optional entry path or script fingerprint when a specific script is pinned. */
  entryFingerprint?: string
}

export interface PlanMethodRef {
  kind: 'methodology'
  name: string
  conditions?: string[]
}

export interface PlanMethodIntentScope {
  stepIds?: string[]
  inputPaths?: string[]
  deliverables?: string[]
}

export interface PlanMethodIntent {
  id: string
  mode: PlanMethodIntentMode
  target: PlanCapabilityRef | PlanMethodRef
  scope?: PlanMethodIntentScope
  source: 'user' | 'approved_plan'
  sourceRef: string
}

export interface PlanStepRoute {
  capability: PlanCapabilityRef
  selection?: PlanRouteSelection
}

export interface PlanStep {
  id: string
  title: string
  instructions: string
  acceptance: string
  dependsOn: string[]
  /** Archived V1 permissions only. Forbidden in V2 proposals. */
  access?: PlanStepAccess
  capabilities?: PlanStepCapability[]
  writes?: string[]
  checks?: PlanStepVerificationCheck[]
  inputContracts?: PlanStepInputContract[]
  /** Hypothesis IDs from PlanSpec.hypotheses that this step tests or verifies. */
  hypothesisIds?: string[]
  agent?: string
  /** Optional primary execution route declared for this V2 step (§3.1). */
  route?: PlanStepRoute
  /** Optional guidance-only Markdown skills referenced by this step (never executable routes). */
  guidanceSkills?: string[]
}

export interface PlanAuditDecision {
  /** Set true only for low-risk read-only or trivial exploratory plans that do not require ScientificAudit. */
  skip?: boolean
  /** Concise rationale for skipping or placing audit at specific step boundaries. */
  rationale?: string
  /** Optional step IDs after which a read-only ScientificAudit gate should be placed (max 4). */
  afterStepIds?: string[]
}

export interface PlanSpec {
  /** V1 is readable history, never executable under the V2 contract. */
  version: typeof PLAN_SPEC_VERSION | typeof LEGACY_PLAN_SPEC_VERSION
  /** User-confirmed question shared by scientific step handoffs. */
  researchQuestion?: string
  goal: string
  /** Stable identifier grouping multi-round hypothesis steering campaigns. */
  campaignId?: string
  /** 1-based round number within a hypothesis steering campaign. */
  roundIndex?: number
  /** Prior plan run ID that this follow-up round branches or steers from. */
  parentRunId?: string
  /** Agent decision on whether prior literature retrieval was needed before hypothesis generation. */
  literatureReview?: PlanLiteratureReviewDecision
  /** Candidate hypotheses generated before planning, marking which ones the user selected. */
  hypotheses?: PlanHypothesis[]
  /** Optional model-declared ScientificAudit skip or checkpoint placement override. */
  auditDecision?: PlanAuditDecision
  /** Exact project-relative final files intended for user delivery after plan completion. */
  deliverables?: string[]
  /** User- or approved-plan-level method constraints preserved across review/replan (§3.1). */
  methodIntents?: PlanMethodIntent[]
  steps: PlanStep[]
}

export type PlanRunStatus = (typeof PLAN_RUN_STATUSES)[number]
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number]
export type PlanStepReportStatus = (typeof PLAN_STEP_REPORT_STATUSES)[number]

export interface PlanStepReportSummary {
  status: PlanStepReportStatus
  text: string
  missingInputs: string[]
}

export interface PlanStepPreviousAttempt {
  attempt: number
  report?: PlanStepReportSummary
  error?: string
  /** Optional failure diagnosis or resolution guidance carried into the retried attempt. */
  guidance?: string
}

export interface PlanStepState {
  status: PlanStepStatus
  attempts: number
  agentRunId?: string
  requestId?: string
  report?: PlanStepReportSummary
  error?: string
  /** Last failed or interrupted attempt context preserved across retry transitions. */
  previousAttempt?: PlanStepPreviousAttempt
  /** Bounded chronological ledger of prior failed/interrupted attempts for this step. */
  failureHistory?: PlanStepPreviousAttempt[]
  /** Number of main-agent-initiated retries since the last user retry or step completion. */
  agentRetries?: number
  startedAt?: string
  finishedAt?: string
  /** Last time the run durably knew this step was alive; used to stop interrupted durations. */
  lastSeenAt?: string
}

export interface PlanRunPause {
  reason: (typeof PLAN_RUN_PAUSE_REASONS)[number]
  stepId?: string
}

export interface PlanRunState {
  id: string
  sessionId: string
  spec: PlanSpec
  campaignId?: string
  roundIndex?: number
  parentRunId?: string
  status: PlanRunStatus
  steps: Record<string, PlanStepState>
  pause?: PlanRunPause
  /** A stop was requested and at least one child still needs terminal confirmation. */
  stopRequested?: true
  /** The approved replacement waits for the original plan's children to finish. */
  approvedReplacement?: { spec: PlanSpec; affectedStepIds: string[] }
  replans: number
  createdAt: string
  updatedAt: string
}

export interface PlanRunTimelineHypothesisSummary {
  id: string
  statement: string
  selected: boolean
  origin?: HypothesisOrigin
  parentHypothesisId?: string
  falsificationCriteria?: string
  verdict: HypothesisVerdictStatus | 'untested'
  evidencePaths?: string[]
}

export interface PlanRunTimelineStepSnapshot {
  id: string
  title: string
  /** Archived V1 display metadata only. */
  access?: PlanStepAccess
  capabilities?: PlanStepCapability[]
  dependsOn: string[]
  agent?: string
  status: PlanStepStatus
  attempts: number
  agentRunId?: string
  startedAt?: string
  finishedAt?: string
  reportStatus?: PlanStepReportStatus
  missingInputs: string[]
  error?: string
}

export interface PlanRunTimelineSnapshot {
  /** Omitted only by older timeline events; new snapshots identify archived V1. */
  specVersion?: PlanSpec['version']
  id: string
  status: PlanRunStatus
  pause?: PlanRunPause
  replans: number
  createdAt: string
  updatedAt: string
  goal: string
  campaignId?: string
  roundIndex?: number
  parentRunId?: string
  researchQuestion?: string
  hypotheses?: PlanRunTimelineHypothesisSummary[]
  steps: PlanRunTimelineStepSnapshot[]
  auditSummary?: PlanRunAuditSummary
}

export interface PlanReplanParallelStepRef {
  id: string
  title: string
}

export interface PlanReplanParallelImpact {
  affectedRunningSteps: PlanReplanParallelStepRef[]
  preservedRunningSteps: PlanReplanParallelStepRef[]
  /** Already-started non-running steps retained verbatim by an authoritative replan. */
  lockedStepIds?: string[]
  /** Retained historical audit steps that did not successfully complete. */
  incompleteAuditStepIds?: string[]
  /** Method intents from the plan being replaced, used to render replan method-intent diffs. */
  previousMethodIntents?: PlanMethodIntent[]
}

export interface ResearchPlanPausedEvent {
  type: 'research_plan_paused'
  runId: string
  stepId: string
  stepTitle?: string
  attempt: number
  reason: 'needs_input' | 'step_failed'
  originalQuestion: string
  isResearch?: boolean
  error?: string
  report?: string
  runningSteps?: PlanReplanParallelStepRef[]
}

/** Identifies one paused attempt without persisting its scientific evidence a second time. */
export type ResearchPauseIdentity = Pick<ResearchPlanPausedEvent, 'runId' | 'stepId' | 'attempt'>

export function isResearchPause(state: PlanRunState): boolean {
  return Boolean(
    !state.approvedReplacement &&
    state.spec.version === PLAN_SPEC_VERSION &&
    state.spec.researchQuestion &&
    state.status === 'paused' &&
    (state.pause?.reason === 'needs_input' || state.pause?.reason === 'step_failed')
  )
}

export function isActionablePlanPause(state: PlanRunState): boolean {
  return (
    !state.approvedReplacement &&
    state.spec.version === PLAN_SPEC_VERSION &&
    state.status === 'paused' &&
    (state.pause?.reason === 'needs_input' || state.pause?.reason === 'step_failed')
  )
}

export interface PlanRunFinishedEvent {
  type: 'plan_run_finished'
  runId: string
  state: PlanRunState
  /** Recovered durable completion; retry delivery without generating another summary. */
  deliveryReplay?: boolean
  /** Host-only receipt for final files already presented before automatic continuation. */
  presentedDeliverables?: string[]
}

export interface PlanRunSessionInput {
  phiSessionId: string
}

export interface PlanRunIdInput extends PlanRunSessionInput {
  runId: string
}

export interface PlanRunStepInput extends PlanRunIdInput {
  stepId: string
}

export interface PlanRunReplanRequest {
  requestId: string
  runId: string
  prompt: string
}

export interface PlanRunPendingReplan {
  requestId: string
  runId: string
}

export interface PlanRunReplanCancelInput extends PlanRunIdInput {
  requestId: string
}

export interface PlanRunRendererApi {
  listPlanRuns(phiSessionId: string): Promise<PlanRunState[]>
  getPlanRun(phiSessionId: string, runId: string): Promise<PlanRunState | null>
  getPendingPlanRunReplan(phiSessionId: string, runId: string): Promise<PlanRunPendingReplan | null>
  pausePlanRun(phiSessionId: string, runId: string): Promise<PlanRunState>
  resumePlanRun(phiSessionId: string, runId: string): Promise<PlanRunState>
  stopPlanRun(phiSessionId: string, runId: string): Promise<PlanRunState>
  retryPlanRunStep(phiSessionId: string, runId: string, stepId: string): Promise<PlanRunState>
  skipPlanRunStep(phiSessionId: string, runId: string, stepId: string): Promise<PlanRunState>
  requestPlanRunReplan(phiSessionId: string, runId: string): Promise<PlanRunReplanRequest>
  cancelPlanRunReplan(phiSessionId: string, runId: string, requestId: string): Promise<void>
}

export type PlanRunTransitionErrorCode =
  | 'RUN_FINISHED'
  | 'INVALID_RUN_STATUS'
  | 'STEP_NOT_FOUND'
  | 'INVALID_STEP_TRANSITION'
  | 'REPLAN_LIMIT_REACHED'
  | 'INVALID_REPLACEMENT'

export type PlanRunEvent =
  | { type: 'step_launch_requested'; stepId: string; requestId: string; at: string }
  | { type: 'step_launch_unknown'; stepId: string; requestId: string; at: string }
  | { type: 'step_launch_quiescent'; stepId: string; requestId: string; at: string }
  | { type: 'step_interrupted'; stepId: string; at: string }
  | { type: 'step_launched'; stepId: string; agentRunId: string; at: string }
  | { type: 'step_succeeded'; stepId: string; report: PlanStepReportSummary; at: string }
  | {
      type: 'step_failed'
      stepId: string
      report?: PlanStepReportSummary
      error?: string
      at: string
    }
  | { type: 'step_needs_input'; stepId: string; report: PlanStepReportSummary; at: string }
  | {
      type: 'step_preflight_blocked'
      stepId: string
      reason: 'needs_input' | 'step_failed'
      report?: PlanStepReportSummary
      error?: string
      at: string
    }
  | { type: 'pause'; at: string }
  | { type: 'resume'; at: string }
  | { type: 'retry_step'; stepId: string; guidance?: string; source?: 'user' | 'agent'; at: string }
  | { type: 'skip_step'; stepId: string; at: string }
  | { type: 'stop_requested'; at: string }
  | { type: 'step_stop_confirmed'; stepId: string; agentRunId: string; at: string }
  | { type: 'stop'; at: string }
  | { type: 'replacement_requested'; spec: PlanSpec; affectedStepIds: string[]; at: string }
  | { type: 'replacement_child_confirmed'; stepId: string; agentRunId: string; at: string }
  | { type: 'replace_remaining_steps'; spec: PlanSpec; at: string }
  | { type: 'recover_after_restart'; at: string }
