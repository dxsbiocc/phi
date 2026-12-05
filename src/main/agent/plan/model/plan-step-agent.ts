import {
  PLAN_DEFAULT_STEP_AGENT,
  isSystemReadOnlyPlanAgent,
  type PlanSpec,
  type PlanStep
} from '../../../../shared/planRunTypes'
import type { PhiAgentDefinition } from '../../agents/definition'
import { allowScopedAgentTool, filterAgentDeclaredToolsForRole } from '../../agents/tool-resolution'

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

/** Filter definitions by their fixed role and static scoped registration. */
type AgentToolDefinition = Pick<PhiAgentDefinition, 'name' | 'tools' | 'environment'>
interface PlanStepToolOptions {
  skipStepIds?: readonly string[]
  /** True only after the session has loaded skill script descriptors. */
  skillToolsAvailable?: boolean
  parentEnvironmentBound?: boolean
}

export function planStepDeclaredToolbox(
  _step: PlanStep,
  definition: AgentToolDefinition,
  options: PlanStepToolOptions = {}
): string[] {
  const environmentBound = Boolean(definition.environment || options.parentEnvironmentBound)
  const declared =
    environmentBound && !isSystemReadOnlyPlanAgent(definition.name)
      ? [...definition.tools, 'env_request']
      : definition.tools
  return filterAgentDeclaredToolsForRole(definition.name, declared).filter((name) =>
    allowScopedAgentTool(definition.name, name, {
      environmentBound,
      skillToolsAvailable: options.skillToolsAvailable
    })
  )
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
        `step "${step.id}" agent "${agent}" cannot use its declared toolbox: ${error instanceof Error ? error.message : String(error)}`
      )
      continue
    }
    if (list.length === 0) {
      errors.push(
        `step "${step.id}" agent "${agent}" has no effective tools available. Choose a compatible agent; normally omit agent to use PlanStep.`
      )
    }
  }
  return errors
}
