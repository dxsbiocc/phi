import { PLAN_INSPECT_STEP_AGENT } from '../../../shared/planRunTypes'
import type { PhiAgentDefinition } from './definition'

export const RESEARCH_RESULT_REVIEW =
  'After a scientific handoff, compare its answer, limits, and evidence with the user request: deliver supported answers (including valid zero/null results), ask the user via `ask_user_question` when `research.question` requests a required input or decision, or continue only for remaining in-scope gaps.'

/**
 * Appended to the MAIN agent's system prompt. Each scanned specialist is
 * exposed as a delegation tool named after the agent.
 */
export function buildAgentLeaderPrompt(agents: readonly PhiAgentDefinition[]): string {
  const visibleAgents = agents.filter(
    (agent) => agent.invocation !== 'host' && agent.name !== PLAN_INSPECT_STEP_AGENT
  )
  if (visibleAgents.length === 0) return ''

  const entries = visibleAgents.map((agent) => {
    const lines = [`- ${agent.name}: ${agent.description}`]
    if (agent.delegation) {
      for (const line of agent.delegation.split('\n')) lines.push(`  ${line}`.trimEnd())
    }
    return lines.join('\n')
  })

  return [
    '<phi_agents>',
    'Delegation rules:',
    '- Handle small, direct work yourself; delegate substantial, independent, or specialist tasks. Honor explicit user requests for a specific specialist.',
    '- Write `task` as a self-contained brief (goal, exact file paths, output paths, constraints)—specialists cannot see this conversation or ask the user questions.',
    '- Do not run the same subtask concurrently in the main agent while a specialist is running it; if switching routes, call `agent_stop` first.',
    '- Use `background: true` for long or independent runs (including `ScientificAudit` and `Wrapper`); Phi sends you a message with its report via `<phi_agent_run_finished>` when done, so do not poll. For `General` runs, refer to each run by its returned Greek symbol (e.g. γ).',
    `- ${RESEARCH_RESULT_REVIEW}`,
    'Available agents:',
    ...entries,
    '</phi_agents>'
  ].join('\n')
}
