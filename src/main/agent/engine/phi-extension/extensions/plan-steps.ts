import type { ExtensionFactory, ToolDefinition } from '@oh-my-pi/pi-coding-agent'

import type { PhiExtensionHost } from '../host'

const PLAN_STEPS_TOOL_NAME = 'propose_plan_steps'
const PLAN_SPEC_VERSION = 1
// The standalone remote extension bundle cannot import src/shared. Keep these
// declaration limits in sync with presentedFileTypes (covered by protocol tests).
const MAX_DELIVERABLE_CANDIDATES = 16
const MAX_DELIVERABLE_PATH_BYTES = 4_096
export const PLAN_MAX_STEPS = 20
export const PLAN_MAX_STEP_ID_LENGTH = 40
export const PLAN_MAX_STEP_TITLE_LENGTH = 80
export const PLAN_MAX_STEP_INSTRUCTIONS_LENGTH = 4_000
export const PLAN_MAX_STEP_ACCEPTANCE_LENGTH = 1_000

const stepCheckSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'path'],
  properties: {
    kind: {
      type: 'string',
      enum: ['file_exists', 'non_empty_file', 'json_valid', 'table_schema']
    },
    path: {
      type: 'string',
      minLength: 1,
      description: 'Project-relative path to verify after the step reports completion.'
    },
    format: { type: 'string', enum: ['tsv', 'csv'] },
    minDataRows: { type: 'integer', minimum: 0 },
    minColumns: { type: 'integer', minimum: 0 },
    requiredColumns: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      uniqueItems: true
    }
  }
}

const stepInputContractSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['path'],
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      description:
        'Project-relative path to an upstream artifact whose .phi-context.json scientific metadata must be compatible before launching this step.'
    },
    expectedReferenceAssembly: { type: 'string', minLength: 1, maxLength: 120 },
    mustMatchReferenceWith: { type: 'string', minLength: 1 },
    requiredMatrixSemantics: {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: {
        type: 'string',
        enum: [
          'raw_counts',
          'normalized',
          'log_transformed',
          'tpm',
          'fpkm',
          'cpm',
          'zscore',
          'de_stats'
        ]
      }
    },
    requireSampleMatchWith: { type: 'string', minLength: 1 },
    requireDonorMapping: { type: 'boolean' }
  }
}

const baseStepSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'title', 'instructions', 'acceptance', 'dependsOn', 'access', 'capabilities'],
  properties: {
    id: {
      type: 'string',
      minLength: 1,
      maxLength: PLAN_MAX_STEP_ID_LENGTH,
      pattern: '^[a-z0-9-]+$'
    },
    title: { type: 'string', minLength: 1, maxLength: PLAN_MAX_STEP_TITLE_LENGTH },
    instructions: {
      type: 'string',
      minLength: 1,
      maxLength: PLAN_MAX_STEP_INSTRUCTIONS_LENGTH,
      description:
        'The commands, interpreters, and tools used here must be confirmed to exist in the environment during investigation (use check_environment).'
    },
    acceptance: {
      type: 'string',
      minLength: 1,
      maxLength: PLAN_MAX_STEP_ACCEPTANCE_LENGTH,
      description:
        'Describe how to check this step is done: name the file, command, or observable result and the rule it must satisfy (for example: file exists, has 30 lines, each line is the sum of the two before it, the script exits 0). Do not include values you have not computed and verified during investigation, such as counts, sums, or sequence terms worked out in your head; the step computes them. Any command, interpreter, or tool you name (for example python and python3) must be confirmed to exist in that environment during investigation (use check_environment); when unsure, state the result to check (file contents, a successful exit) instead of a specific command name.'
    },
    dependsOn: { type: 'array', items: { type: 'string' }, uniqueItems: true },
    access: {
      type: 'string',
      enum: ['read', 'write'],
      description:
        'Compatibility filesystem-write projection: set access="write" exactly when capabilities includes "write"; otherwise use access="read".'
    },
    capabilities: {
      type: 'array',
      items: { type: 'string', enum: ['read', 'compute', 'write'] },
      uniqueItems: true,
      minItems: 1,
      maxItems: 3,
      description:
        'Independent, combinable capabilities; always include "read". ["read"] = inspect/read/search only. ["read","compute"] = bounded read-only computation via inspect_dataset (schema, column statistics/library sizes, value counts, ID overlap); NO bash, Python/R, custom scripts, wrappers or file writes. ["read","write"] = read/edit/write workspace files without arbitrary computation or inspect_dataset. ["read","compute","write"] = read + compute + write, including custom scripts, shell, and wrapper execution subject to tool availability and approval. Use the minimum combination that matches instructions and acceptance. If a step must save a file, include write; if it runs custom code even for read-only calculations, include compute AND write.'
    },
    writes: {
      type: 'array',
      items: { type: 'string' },
      uniqueItems: true,
      description:
        'Project-relative output paths for reproducibility; absolute paths inside the project are stored relative. Write steps run exclusively within a plan; read-only steps may run in parallel.'
    },
    checks: {
      type: 'array',
      items: stepCheckSchema,
      description:
        'Optional closed-list objective file/table checks evaluated by Phi after the step completes.'
    },
    inputContracts: {
      type: 'array',
      maxItems: 20,
      items: stepInputContractSchema,
      description:
        'Optional cross-step scientific context contracts checked against upstream .phi-context.json sidecars before launching this step.'
    },
    hypothesisIds: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: PLAN_MAX_STEP_ID_LENGTH },
      uniqueItems: true,
      description:
        'IDs of selected hypotheses from top-level hypotheses[] that this step directly tests or verifies.'
    },
    agent: {
      type: 'string',
      minLength: 1,
      description:
        'Optional; normally omit for PlanStep. A named specialist must actually expose the tools required by this step.'
    }
  }
}

const literatureReviewSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['needed', 'rationale'],
  description:
    'Record whether prior literature/research retrieval was needed before generating hypotheses, explain why it was performed or skipped, and when performed include thematic synthesis (consensus, conflicts, gaps) and verified references.',
  properties: {
    needed: { type: 'boolean' },
    rationale: { type: 'string', minLength: 1, maxLength: 400 },
    scope: { type: 'string', minLength: 1, maxLength: 400 },
    databases: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', minLength: 1 }
    },
    synthesis: { type: 'string', minLength: 1, maxLength: 1000 },
    references: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', minLength: 1 }
    }
  }
}

const hypothesesSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 10,
  description:
    'Competing, testable candidate hypotheses generated before planning, with selected=true on the hypothesis(es) chosen by the user for verification. Include mechanism, specific prediction, falsification criteria, and key confounders/controls.',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'statement', 'selected'],
    properties: {
      id: {
        type: 'string',
        minLength: 1,
        maxLength: PLAN_MAX_STEP_ID_LENGTH,
        pattern: '^[a-z0-9-]+$'
      },
      statement: { type: 'string', minLength: 1, maxLength: 400 },
      statisticalUnit: {
        type: 'string',
        enum: ['donor', 'sample', 'library', 'cell', 'locus'],
        description:
          'Independent statistical replication unit (e.g. donor for multi-sample/single-cell patient cohorts to avoid pseudoreplication).'
      },
      mechanism: { type: 'string', minLength: 1, maxLength: 400 },
      rationale: { type: 'string', minLength: 1, maxLength: 400 },
      selected: { type: 'boolean' },
      prediction: { type: 'string', minLength: 1, maxLength: 400 },
      testCriteria: { type: 'string', minLength: 1, maxLength: 400 },
      falsificationCriteria: { type: 'string', minLength: 1, maxLength: 400 },
      confounders: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string', minLength: 1 }
      },
      origin: {
        type: 'string',
        enum: ['initial', 'agent_proposed', 'user_edited', 'user_custom']
      },
      parentHypothesisId: { type: 'string', minLength: 1, maxLength: 64 }
    }
  }
}

const auditDecisionSchema = {
  type: 'object',
  additionalProperties: false,
  description:
    'Optional ScientificAudit override: skip low-risk exploration or pin audit after step IDs.',
  properties: {
    skip: { type: 'boolean' },
    rationale: { type: 'string', minLength: 1, maxLength: 300 },
    afterStepIds: {
      type: 'array',
      minItems: 1,
      maxItems: 4,
      uniqueItems: true,
      items: { type: 'string', minLength: 1, maxLength: PLAN_MAX_STEP_ID_LENGTH }
    }
  }
}

function planParameters(availableAgents: readonly string[]): ToolDefinition['parameters'] {
  const agentDescription =
    availableAgents.length > 0
      ? `Optional; normally omit for PlanStep. If set, select an agent whose actual toolbox supports the requested operations. Use one of: ${availableAgents.join(', ')}.`
      : 'Optional; normally omit for PlanStep. A named specialist must actually expose the tools required by this step.'
  return {
    type: 'object',
    additionalProperties: false,
    required: ['version', 'goal', 'steps'],
    properties: {
      version: { type: 'integer', enum: [PLAN_SPEC_VERSION] },
      goal: { type: 'string', minLength: 1 },
      researchQuestion: {
        type: 'string',
        minLength: 1,
        maxLength: 1000,
        description:
          'For a scientific analysis, quote the original question from the user or their confirmed clarification. A scientific plan covers one review stage. Include only independent, already justified subquestions with empty dependsOn. Return evidence to the parent before choosing a later analysis that relies on the results; do not hide such analyses inside an independent step. Omit for ordinary plans.'
      },
      literatureReview: literatureReviewSchema,
      hypotheses: hypothesesSchema,
      auditDecision: auditDecisionSchema,
      campaignId: { type: 'string', minLength: 1, maxLength: 128 },
      roundIndex: { type: 'integer', minimum: 1, maximum: 99 },
      parentRunId: { type: 'string', minLength: 1, maxLength: 128 },
      deliverables: {
        type: 'array',
        maxItems: MAX_DELIVERABLE_CANDIDATES,
        uniqueItems: true,
        items: { type: 'string', minLength: 1, maxLength: MAX_DELIVERABLE_PATH_BYTES },
        description:
          'Only final files requested by the user, using stable exact slash-separated project-relative file paths. Omit when no file delivery is requested. Never include intermediate files, logs, caches, inputs, or scripts unless the user wants them as final results; never list directories or glob patterns. Ensure the relevant step instructions name these exact output paths. If a final path is unknown until execution, use present_files for the actual result instead.'
      },
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: PLAN_MAX_STEPS,
        items: {
          ...baseStepSchema,
          properties: {
            ...baseStepSchema.properties,
            agent: { ...baseStepSchema.properties.agent, description: agentDescription }
          }
        }
      }
    }
  } as ToolDefinition['parameters']
}

export function createPlanStepsExtension(
  host: PhiExtensionHost,
  options: { availableAgents?: readonly string[] } = {}
): ExtensionFactory {
  const availableAgents = [
    ...new Set((options.availableAgents ?? []).filter((name) => name.trim()))
  ].sort((left, right) => left.localeCompare(right))
  const parameters = planParameters(availableAgents)
  return (pi) => {
    const definition: ToolDefinition & { lenientArgValidation: true } = {
      name: PLAN_STEPS_TOOL_NAME,
      label: 'Propose plan steps',
      description:
        'Submit the complete structured execution plan for user review. Required top-level keys: version (1), goal (string), steps (array of { id: lowercase-hyphen, title, access: "read"|"write", capabilities: string[], dependsOn: string[], instructions, acceptance }). Select the minimum independent combination: [read] for pure read/search; [read,compute] for bounded `inspect_dataset` summaries only; [read,write] for file editing without custom computation; [read,compute,write] for scripts, shell, wrappers, or mixed analysis and output. The binary access projection is write exactly when capabilities contains write, otherwise read. Record specific project-relative output paths for reproducibility; write steps run exclusively within a plan while read-only steps can run in parallel. Include literatureReview, hypotheses (each with id, statement, selected: boolean), and step hypothesisIds where applicable. The agent field is optional; normally omit it to use PlanStep. A named specialist must actually expose every requested operation tool. If validation fails, correct every reported error and submit again.',
      parameters,
      defaultInactive: true,
      loadMode: 'essential',
      approval: 'read',
      strict: false,
      lenientArgValidation: true,
      execute: async (_toolCallId, input) => {
        if (!host.planExecuteModeActive()) {
          return {
            content: [{ type: 'text', text: 'Plan execution mode is not active.' }],
            isError: true
          }
        }
        return host.proposePlanSteps(input)
      }
    }
    pi.registerTool(definition)
  }
}

export function createPlanStepRetryExtension(host: PhiExtensionHost): ExtensionFactory {
  return (pi) => {
    const retryDefinition: ToolDefinition = {
      name: 'retry_plan_step',
      label: 'Retry paused plan step',
      description:
        'Retry a paused plan step after diagnosing a recoverable execution, implementation, or handoff-formatting failure. You MUST provide concrete failure diagnosis and fix guidance in `guidance` so the retried step reuses existing workspace outputs and avoids repeating the mistake. Only allowed for `step_failed` or `interrupted` pauses (never `needs_input` or user pauses) and capped at 2 autonomous retries per step.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['runId', 'stepId', 'guidance'],
        properties: {
          runId: { type: 'string', minLength: 1, description: 'The paused plan runId.' },
          stepId: { type: 'string', minLength: 1, description: 'The failed/interrupted stepId.' },
          guidance: {
            type: 'string',
            minLength: 1,
            maxLength: 2000,
            description:
              'Concrete diagnosis of what failed, which existing workspace files to inspect/reuse, and what the retried attempt must change.'
          }
        }
      } as ToolDefinition['parameters'],
      loadMode: 'essential',
      approval: 'read',
      execute: async (_toolCallId, input) => {
        if (!host.retryPlanStep) {
          return {
            content: [{ type: 'text', text: 'Plan step retry is not available in this session.' }],
            isError: true
          }
        }
        const record =
          typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
        const runId = typeof record.runId === 'string' ? record.runId.trim() : ''
        const stepId = typeof record.stepId === 'string' ? record.stepId.trim() : ''
        const guidance = typeof record.guidance === 'string' ? record.guidance.trim() : ''
        if (!runId || !stepId || !guidance) {
          return {
            content: [
              {
                type: 'text',
                text: 'retry_plan_step requires non-empty runId, stepId, and guidance explaining the failure and fix.'
              }
            ],
            isError: true
          }
        }
        return host.retryPlanStep({ runId, stepId, guidance })
      }
    }
    pi.registerTool(retryDefinition)
  }
}
