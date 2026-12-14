import { z } from 'zod'

import { isResearchQuestion } from './research-question'
import {
  LEGACY_PLAN_SPEC_VERSION,
  PLAN_SPEC_VERSION,
  isSystemReadOnlyPlanAgent,
  PLAN_STEP_CAPABILITIES,
  isPlanStepCapabilityCombination
} from './plan-capabilities'
import { MAX_DELIVERABLE_CANDIDATES, MAX_DELIVERABLE_PATH_BYTES } from './deliverable-limits'
import { normalizePlanDeliverablePath } from './plan-deliverables'

const PLAN_MAX_STEPS = 20
const PLAN_MAX_HYPOTHESES = 10
const PLAN_MAX_STEP_ID_LENGTH = 40
const PLAN_MAX_STEP_TITLE_LENGTH = 80
const PLAN_MAX_STEP_INSTRUCTIONS_LENGTH = 4_000
const PLAN_MAX_STEP_ACCEPTANCE_LENGTH = 1_000

const MATRIX_VALUE_SEMANTICS = [
  'raw_counts',
  'normalized',
  'log_transformed',
  'tpm',
  'fpkm',
  'cpm',
  'zscore',
  'de_stats'
] as const

const LITERATURE_VERIFICATION_STATUSES = ['verified', 'unverified_offline'] as const
const STATISTICAL_UNITS = ['donor', 'sample', 'library', 'cell', 'locus'] as const
const HYPOTHESIS_ORIGINS = ['initial', 'agent_proposed', 'user_edited', 'user_custom'] as const
const PLAN_METHOD_INTENT_MODES = ['required', 'preferred', 'forbidden'] as const
const PLAN_ROUTE_SELECTIONS = ['required', 'preferred'] as const
const PLAN_CAPABILITY_KINDS = ['wrapper', 'skill', 'mcp', 'plugin', 'inspect', 'script'] as const
const PLAN_CAPABILITY_SOURCES = [
  'builtin',
  'project',
  'plugin',
  'official_package',
  'local_custom'
] as const
const PLAN_RUN_STATUSES = ['running', 'paused', 'completed', 'stopped'] as const
const PLAN_STEP_STATUSES = [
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
const PLAN_STEP_REPORT_STATUSES = [
  'completed',
  'partial',
  'not_found',
  'blocked',
  'failed'
] as const
const PLAN_RUN_PAUSE_REASONS = [
  'user',
  'step_failed',
  'interrupted',
  'needs_input',
  'unknown'
] as const

const nonEmptyIdSchema = z.string().min(1).max(200)
const nonEmptyStringSchema = z.string().min(1)
const boundedStepIdSchema = z.string().min(1).max(PLAN_MAX_STEP_ID_LENGTH)
const boundedRoundIdSchema = z.string().min(1).max(128)

const planStepCheckSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file_exists'), path: nonEmptyStringSchema }).strict(),
  z.object({ kind: z.literal('non_empty_file'), path: nonEmptyStringSchema }).strict(),
  z.object({ kind: z.literal('json_valid'), path: nonEmptyStringSchema }).strict(),
  z
    .object({
      kind: z.literal('table_schema'),
      path: nonEmptyStringSchema,
      format: z.enum(['tsv', 'csv']).optional(),
      minDataRows: z.number().int().nonnegative().optional(),
      minColumns: z.number().int().nonnegative().optional(),
      requiredColumns: z.array(nonEmptyStringSchema).optional()
    })
    .strict()
])

const planStepInputContractSchema = z
  .object({
    path: nonEmptyStringSchema,
    expectedReferenceAssembly: nonEmptyStringSchema.max(120).optional(),
    mustMatchReferenceWith: nonEmptyStringSchema.optional(),
    requiredMatrixSemantics: z.array(z.enum(MATRIX_VALUE_SEMANTICS)).min(1).optional(),
    requireSampleMatchWith: nonEmptyStringSchema.optional(),
    requireDonorMapping: z.boolean().optional()
  })
  .strict()

const planCapabilityRefSchema = z
  .object({
    kind: z.enum(PLAN_CAPABILITY_KINDS),
    source: z.enum(PLAN_CAPABILITY_SOURCES).optional(),
    packageId: nonEmptyStringSchema.max(200).optional(),
    id: nonEmptyStringSchema.max(200).optional(),
    versionConstraint: nonEmptyStringSchema.max(120).optional(),
    server: nonEmptyStringSchema.max(120).optional(),
    tool: nonEmptyStringSchema.max(200).optional(),
    entryFingerprint: nonEmptyStringSchema.max(200).optional()
  })
  .strict()
  .superRefine((cap, ctx) => {
    if ((cap.kind === 'wrapper' || cap.kind === 'skill' || cap.kind === 'plugin') && !cap.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: `${cap.kind} capability ref requires a non-empty id.`
      })
    }
    if (cap.kind === 'mcp' && (!cap.server || !cap.tool)) {
      ctx.addIssue({
        code: 'custom',
        path: ['server'],
        message: 'mcp capability ref requires both server and tool.'
      })
    }
  })

const planMethodRefSchema = z
  .object({
    kind: z.literal('methodology'),
    name: nonEmptyStringSchema.max(200),
    conditions: z.array(nonEmptyStringSchema.max(200)).max(20).optional()
  })
  .strict()

const planMethodIntentScopeSchema = z
  .object({
    stepIds: z.array(boundedStepIdSchema).max(PLAN_MAX_STEPS).optional(),
    inputPaths: z.array(nonEmptyStringSchema.max(500)).max(50).optional(),
    deliverables: z.array(nonEmptyStringSchema.max(500)).max(50).optional()
  })
  .strict()

export const planMethodIntentSchema = z
  .object({
    id: nonEmptyIdSchema,
    mode: z.enum(PLAN_METHOD_INTENT_MODES),
    target: z.union([planCapabilityRefSchema, planMethodRefSchema]),
    scope: planMethodIntentScopeSchema.optional(),
    source: z.enum(['user', 'approved_plan']),
    sourceRef: nonEmptyStringSchema.max(200)
  })
  .strict()

const planStepRouteSchema = z
  .object({
    capability: planCapabilityRefSchema,
    selection: z.enum(PLAN_ROUTE_SELECTIONS).optional()
  })
  .strict()

const planStepFieldsSchema = z
  .object({
    id: boundedStepIdSchema,
    title: z.string().min(1).max(PLAN_MAX_STEP_TITLE_LENGTH),
    instructions: z.string().min(1).max(PLAN_MAX_STEP_INSTRUCTIONS_LENGTH),
    acceptance: z.string().min(1).max(PLAN_MAX_STEP_ACCEPTANCE_LENGTH),
    dependsOn: z.array(boundedStepIdSchema).max(PLAN_MAX_STEPS),
    writes: z.array(nonEmptyStringSchema).optional(),
    checks: z.array(planStepCheckSchema).optional(),
    inputContracts: z.array(planStepInputContractSchema).max(20).optional(),
    hypothesisIds: z.array(boundedStepIdSchema).max(PLAN_MAX_HYPOTHESES).optional(),
    agent: nonEmptyStringSchema.optional(),
    route: planStepRouteSchema.optional(),
    guidanceSkills: z.array(nonEmptyStringSchema.max(200)).max(20).optional()
  })
  .strict()

export const planStepSchema = planStepFieldsSchema.superRefine((step, ctx) => {
  if (isSystemReadOnlyPlanAgent(step.agent) && (step.writes?.length ?? 0) > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['writes'],
      message: 'System read-only plan agents cannot declare project writes.'
    })
  }
})

// Archived V1 records retain their original permission metadata for display only.
const historicalPlanStepSchema = planStepFieldsSchema
  .extend({
    access: z.enum(['read', 'write']),
    capabilities: z.array(z.enum(PLAN_STEP_CAPABILITIES)).min(1).max(3).optional()
  })
  .strict()
  .superRefine((step, ctx) => {
    if (
      step.capabilities !== undefined &&
      !isPlanStepCapabilityCombination(step.capabilities, step.access)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['capabilities'],
        message:
          'Capabilities must be unique, include read, and contain write exactly when access is write.'
      })
    }
  })

const planLiteratureReviewDecisionSchema = z
  .object({
    needed: z.boolean(),
    rationale: z.string().min(1).max(400),
    scope: z.string().min(1).max(400).optional(),
    databases: z.array(nonEmptyStringSchema).max(10).optional(),
    synthesis: z.string().min(1).max(1_000).optional(),
    references: z.array(nonEmptyStringSchema).max(10).optional(),
    verificationStatus: z.enum(LITERATURE_VERIFICATION_STATUSES).optional()
  })
  .strict()

const planHypothesisSchema = z
  .object({
    id: boundedStepIdSchema,
    statement: z.string().min(1).max(400),
    mechanism: z.string().min(1).max(400).optional(),
    rationale: z.string().min(1).max(400).optional(),
    selected: z.boolean(),
    statisticalUnit: z.enum(STATISTICAL_UNITS).optional(),
    prediction: z.string().min(1).max(400).optional(),
    testCriteria: z.string().min(1).max(400).optional(),
    falsificationCriteria: z.string().min(1).max(400).optional(),
    confounders: z.array(nonEmptyStringSchema).max(8).optional(),
    origin: z.enum(HYPOTHESIS_ORIGINS).optional(),
    parentHypothesisId: z.string().min(1).max(64).optional()
  })
  .strict()

const planAuditDecisionSchema = z
  .object({
    skip: z.boolean().optional(),
    rationale: z.string().min(1).max(300).optional(),
    afterStepIds: z.array(boundedStepIdSchema).min(1).max(4).optional()
  })
  .strict()

const planSpecFieldsSchema = z
  .object({
    goal: z.string().min(1).max(4_000),
    researchQuestion: z.string().refine(isResearchQuestion).optional(),
    literatureReview: planLiteratureReviewDecisionSchema.optional(),
    hypotheses: z.array(planHypothesisSchema).min(1).max(PLAN_MAX_HYPOTHESES).optional(),
    auditDecision: planAuditDecisionSchema.optional(),
    campaignId: boundedRoundIdSchema.optional(),
    roundIndex: z.number().int().min(1).max(99).optional(),
    parentRunId: boundedRoundIdSchema.optional(),
    deliverables: z
      .array(z.string().max(MAX_DELIVERABLE_PATH_BYTES).refine(normalizePlanDeliverablePath))
      .max(MAX_DELIVERABLE_CANDIDATES)
      .optional(),
    methodIntents: z.array(planMethodIntentSchema).max(50).optional()
  })
  .strict()

export const planSpecSchema = planSpecFieldsSchema
  .extend({
    version: z.literal(PLAN_SPEC_VERSION),
    steps: z.array(planStepSchema).min(1).max(PLAN_MAX_STEPS)
  })
  .strict()

const historicalPlanSpecSchema = planSpecFieldsSchema
  .extend({
    version: z.literal(LEGACY_PLAN_SPEC_VERSION),
    steps: z.array(historicalPlanStepSchema).min(1).max(PLAN_MAX_STEPS)
  })
  .strict()

const planReplanParallelStepRefSchema = z
  .object({
    id: boundedStepIdSchema,
    title: z.string().min(1).max(PLAN_MAX_STEP_TITLE_LENGTH)
  })
  .strict()

export const planReplanParallelImpactSchema = z
  .object({
    affectedRunningSteps: z.array(planReplanParallelStepRefSchema).max(PLAN_MAX_STEPS),
    preservedRunningSteps: z.array(planReplanParallelStepRefSchema).max(PLAN_MAX_STEPS),
    lockedStepIds: z.array(boundedStepIdSchema).max(PLAN_MAX_STEPS).optional(),
    incompleteAuditStepIds: z.array(boundedStepIdSchema).max(PLAN_MAX_STEPS).optional(),
    previousMethodIntents: z.array(planMethodIntentSchema).max(50).optional()
  })
  .strict()

const planStepReportSchema = z
  .object({
    status: z.enum(PLAN_STEP_REPORT_STATUSES),
    text: z.string(),
    missingInputs: z.array(z.string())
  })
  .strict()

const planStepPreviousAttemptSchema = z
  .object({
    attempt: z.number().int().nonnegative(),
    report: planStepReportSchema.optional(),
    error: z.string().min(1).optional(),
    guidance: z.string().min(1).optional()
  })
  .strict()

const planStepStateSchema = z
  .object({
    status: z.enum(PLAN_STEP_STATUSES),
    attempts: z.number().int().nonnegative(),
    agentRunId: nonEmptyIdSchema.optional(),
    requestId: nonEmptyIdSchema.optional(),
    report: planStepReportSchema.optional(),
    error: z.string().optional(),
    previousAttempt: planStepPreviousAttemptSchema.optional(),
    failureHistory: z.array(planStepPreviousAttemptSchema).max(5).optional(),
    agentRetries: z.number().int().nonnegative().optional(),
    startedAt: z.string().min(1).optional(),
    finishedAt: z.string().min(1).optional(),
    /** Last time a running step was seen alive; an interrupted step ends here. */
    lastSeenAt: z.string().min(1).optional()
  })
  .strict()

export const planRunStateSchema = z
  .object({
    id: nonEmptyIdSchema,
    sessionId: nonEmptyIdSchema,
    spec: z.discriminatedUnion('version', [planSpecSchema, historicalPlanSpecSchema]),
    status: z.enum(PLAN_RUN_STATUSES),
    steps: z.record(z.string(), planStepStateSchema),
    pause: z
      .object({
        reason: z.enum(PLAN_RUN_PAUSE_REASONS),
        stepId: nonEmptyIdSchema.optional()
      })
      .strict()
      .optional(),
    stopRequested: z.literal(true).optional(),
    replans: z.number().int().nonnegative(),
    campaignId: boundedRoundIdSchema.optional(),
    roundIndex: z.number().int().min(1).max(99).optional(),
    parentRunId: boundedRoundIdSchema.optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1)
  })
  .strict()
