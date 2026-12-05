import {
  PLAN_DEFAULT_STEP_AGENT,
  resolvePlanStepCapabilities,
  type PlanSpec,
  type PlanStep
} from '../../../../shared/planRunTypes'
import type { PhiAgentDefinition } from '../../agents/definition'
import {
  filterAgentDeclaredToolsForAccess,
  supportsScopedCapabilityTools,
  supportsScopedInspectionTools,
  supportsScopedWrapperTools
} from '../../agents/tool-resolution'
import { requestedPlanStepToolOperations } from './plan-step-capabilities'

export { PLAN_DEFAULT_STEP_AGENT }

/** The registry agent that runs a plan step when the step omits `agent`. */
export function planStepAgent(step: Pick<PlanStep, 'agent'>): string {
  return step.agent ?? PLAN_DEFAULT_STEP_AGENT
}

/**
 * Rejects steps whose agent the session cannot start, naming every agent it can start so
 * the planning model can correct all steps in one retry.
 */
export function unavailablePlanAgents(
  spec: PlanSpec,
  available: ReadonlyMap<string, unknown> | undefined,
  options: { skipStepIds?: readonly string[] } = {}
): string[] {
  const names = [...(available?.keys() ?? [])].sort((left, right) => left.localeCompare(right))
  const availableNames = names.length > 0 ? names.join(', ') : 'none'
  const skipped = new Set(options.skipStepIds)
  return spec.steps.flatMap((step) => {
    if (skipped.has(step.id)) return []
    const agent = planStepAgent(step)
    return available?.has(agent)
      ? []
      : [
          `step "${step.id}".agent "${agent}" is not available. Available agents: ${availableNames}.`
        ]
  })
}

/** Tools provided by the SDK or scoped Phi registration that can perform these operations.
 * Host readiness and live approval remain separate execution-time checks. */
const SCRIPT_EXECUTION_TOOLS = ['bash', 'eval'] as const
const USEFUL_READ_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'ast_grep',
  'web_search',
  'inspect_dataset',
  'wrapper_search',
  'wrapper_inspect',
  'capability_search',
  'find_skills',
  'env_diagnose'
])
const DIRECT_WRITE_TOOLS = ['write', 'edit', 'ast_edit'] as const
const CAPABILITY_TOOLS = new Set([
  'capability_search',
  'capability_install',
  'find_skills',
  'env_diagnose',
  'env_build'
])
const WRAPPER_TOOLS = new Set([
  'wrapper_search',
  'wrapper_inspect',
  'wrapper_run',
  'wrapper_status',
  'wrapper_wait',
  'wrapper_cancel'
])

/** Filter explicit definitions by the exact step policy and static scoped registration. */
type AgentToolDefinition = Pick<PhiAgentDefinition, 'name' | 'tools' | 'environment'>
interface PlanStepToolOptions {
  skipStepIds?: readonly string[]
  /** True only after the session has loaded skill script descriptors. */
  skillToolsAvailable?: boolean
  parentEnvironmentBound?: boolean
}

export function planStepDeclaredToolbox(
  step: PlanStep,
  definition: AgentToolDefinition,
  options: PlanStepToolOptions = {}
): string[] {
  const capabilities = resolvePlanStepCapabilities(step)
  const environmentBound = Boolean(definition.environment || options.parentEnvironmentBound)
  const declared =
    environmentBound && capabilities.includes('compute') && capabilities.includes('write')
      ? [...definition.tools, 'env_request']
      : definition.tools
  return filterAgentDeclaredToolsForAccess(
    definition.name,
    declared,
    step.access,
    step.capabilities
  ).filter((name) => {
    if (name === 'inspect_dataset') return supportsScopedInspectionTools(definition.name)
    if (WRAPPER_TOOLS.has(name)) return supportsScopedWrapperTools(definition.name)
    if (CAPABILITY_TOOLS.has(name)) return supportsScopedCapabilityTools(definition.name)
    if (name === 'env_request')
      return (
        supportsScopedCapabilityTools(definition.name) ||
        Boolean(definition.environment || options.parentEnvironmentBound)
      )
    if (name === 'skill_run') return options.skillToolsAvailable === true
    return true
  })
}

/** Evaluate required operations once, using the same effective tool set. */
function missingStepTools(step: PlanStep, list: readonly string[]): string[] {
  const tools = new Set(list)
  const needs = requestedPlanStepToolOperations(step)
  const capabilities = resolvePlanStepCapabilities(step)
  const compute = capabilities.includes('compute')
  const write = capabilities.includes('write')
  const canScript = SCRIPT_EXECUTION_TOOLS.some((name) => tools.has(name))
  const canWrapper = tools.has('wrapper_run')
  const canSkill = tools.has('skill_run')
  const canInspect = tools.has('inspect_dataset')
  const canEdit = DIRECT_WRITE_TOOLS.some((name) => tools.has(name))
  const canExecute = canScript || canWrapper || canSkill
  const fullExecution = compute && write && canExecute
  const canRead = list.some((name) => USEFUL_READ_TOOLS.has(name)) || canExecute
  const explicitCompute =
    needs.boundedInspection ||
    needs.scriptExecution ||
    needs.wrapperExecution ||
    needs.skillExecution
  const required: [boolean, string][] = [
    [!canRead, 'an effective read/search tool'],
    [needs.boundedInspection && !canInspect, 'inspect_dataset'],
    [needs.scriptExecution && !canScript, 'a script execution tool (bash or eval)'],
    [needs.wrapperExecution && !canWrapper, 'wrapper_run'],
    [needs.skillExecution && !canSkill, 'skill_run'],
    [
      compute && !canInspect && !fullExecution && !explicitCompute,
      write ? 'a compute execution tool' : 'the bounded inspection tool inspect_dataset'
    ],
    [write && !canEdit && !fullExecution, 'a write or artifact-producing tool']
  ]
  const missing = new Set(required.filter(([needed]) => needed).map(([, label]) => label))
  for (const name of needs.namedTools) {
    if (!tools.has(name)) missing.add(name)
  }
  return [...missing]
}

/**
 * Admission rejects definite mismatches without a model round trip or a speculative
 * installation. The session's loaded agent definitions are the authority, not grants
 * or names in prose. Dynamic tool readiness is verified when the step actually starts.
 */
export function unavailablePlanStepTools(
  spec: PlanSpec,
  definitions: readonly AgentToolDefinition[] | undefined,
  options: PlanStepToolOptions = {}
): string[] {
  const skipped = new Set(options.skipStepIds)
  const byName = new Map(definitions?.map((definition) => [definition.name, definition]))
  const errors: string[] = []
  for (const step of spec.steps) {
    if (skipped.has(step.id)) continue
    const agent = planStepAgent(step)
    const definition = byName.get(agent)
    if (!definition) {
      errors.push(
        `step "${step.id}" agent "${agent}" has no loaded tool definition; choose an available agent.`
      )
      continue
    }
    let list: string[]
    try {
      list = planStepDeclaredToolbox(step, definition, options)
    } catch (error) {
      errors.push(
        `step "${step.id}" agent "${agent}" cannot use the requested combination: ${error instanceof Error ? error.message : String(error)}`
      )
      continue
    }
    const missing = missingStepTools(step, list)
    if (missing.length > 0) {
      errors.push(
        `step "${step.id}" agent "${agent}" cannot satisfy the requested operations/capabilities; missing ${missing.join(', ')}. Available declared tools: ${list.length > 0 ? list.join(', ') : 'none'}. Choose a compatible agent or revise this step; normally omit agent to use PlanStep.`
      )
    }
  }
  return errors
}
