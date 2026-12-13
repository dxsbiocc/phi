import type { ExtensionFactory, ToolDefinition } from '@oh-my-pi/pi-coding-agent'

import type { PhiExtensionHost } from '../host'

const PLAN_STEPS_TOOL_NAME = 'propose_plan_steps'
const PLAN_SPEC_VERSION = 2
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

const capabilityRefSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: {
    kind: {
      type: 'string',
      enum: ['wrapper', 'skill', 'mcp', 'inspect', 'script']
    },
    source: {
      type: 'string',
      enum: ['builtin', 'project', 'plugin', 'official_package', 'local_custom']
    },
    packageId: { type: 'string', minLength: 1 },
    id: { type: 'string', minLength: 1 },
    versionConstraint: { type: 'string', minLength: 1 },
    server: { type: 'string', minLength: 1 },
    tool: { type: 'string', minLength: 1 },
    entryFingerprint: { type: 'string', minLength: 1 }
  }
}

const stepRouteSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['capability'],
  properties: {
    capability: capabilityRefSchema,
    selection: { type: 'string', enum: ['required', 'preferred'] }
  }
}

const methodIntentSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'mode', 'target', 'source', 'sourceRef'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 64 },
    mode: { type: 'string', enum: ['required', 'preferred', 'forbidden'] },
    target: {
      oneOf: [
        capabilityRefSchema,
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'name'],
          properties: {
            kind: { type: 'string', enum: ['methodology'] },
            name: { type: 'string', minLength: 1 },
            conditions: {
              type: 'array',
              items: { type: 'string', minLength: 1 }
            }
          }
        }
      ]
    },
    scope: {
      type: 'object',
      additionalProperties: false,
      properties: {
        stepIds: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: PLAN_MAX_STEP_ID_LENGTH },
          uniqueItems: true
        },
        inputPaths: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          uniqueItems: true
        },
        deliverables: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          uniqueItems: true
        }
      }
    },
    source: { type: 'string', enum: ['user', 'approved_plan'] },
    sourceRef: { type: 'string', minLength: 1 }
  }
}

const baseStepSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'title', 'instructions', 'acceptance', 'dependsOn'],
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
    writes: {
      type: 'array',
      items: { type: 'string' },
      uniqueItems: true,
      description:
        'Project-relative output paths for reproducibility; absolute paths inside the project are stored relative. Outputs are metadata, not permissions. PlanInspect and ScientificAudit cannot declare project writes.'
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
        'Optional; normally omit for PlanStep (scripts, analysis and outputs). Use PlanInspect for independent bounded inspection with no project writes; ScientificAudit is for independent evidence auditing. A named specialist must actually expose the required tools.'
    },
    route: {
      ...stepRouteSchema,
      description:
        'Optional structured capability route (wrapper, executable skill, MCP tool, inspect, or script) binding this step to an explicit method/tool.'
    },
    guidanceSkills: {
      type: 'array',
      maxItems: 8,
      uniqueItems: true,
      items: { type: 'string', minLength: 1 },
      description:
        'Optional Markdown-only guidance skill IDs that inform this step without acting as an executable route.'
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
      ? `Optional; normally omit for PlanStep (scripts, analysis, outputs). Use PlanInspect for independent bounded inspection without project writes, ScientificAudit for evidence auditing. Select an agent whose actual toolbox supports the requested operations. Use one of: ${availableAgents.join(', ')}.`
      : 'Optional; normally omit for PlanStep (scripts, analysis and outputs). Use PlanInspect for independent bounded inspection with no project writes; ScientificAudit is for independent evidence auditing. A named specialist must actually expose the required tools.'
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
      methodIntents: {
        type: 'array',
        maxItems: 20,
        items: methodIntentSchema,
        description:
          'Optional user-specified or approved-plan method constraints (required, preferred, or forbidden capabilities/methodologies) enforced across review, execution, and replanning.'
      },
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
        'Submit the structured execution plan for user review. Required top-level keys: version (2), goal, steps (array of { id: lowercase-hyphen, title, dependsOn, instructions, acceptance }). Normally omit agent for PlanStep, which uses its declared toolbox under existing operation approvals; use PlanInspect for independent bounded data/file inspection when read/glob/grep/find/inspect_dataset suffice, and ScientificAudit only for evidence auditing. These fixed read-only roles may run in parallel and must not write files; other roles run exclusively. Use ordinary PlanStep for arbitrary scripts or output operations. Record specific project-relative output paths for reproducibility, not permissions. Include literatureReview, hypotheses, and hypothesisIds when applicable. Do not supply access, capabilities, or permission overrides. If validation fails, correct the reported errors and submit again.',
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
