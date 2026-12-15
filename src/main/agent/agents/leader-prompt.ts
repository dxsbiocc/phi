import { PLAN_INSPECT_STEP_AGENT } from '../../../shared/planRunTypes'
import type { PhiAgentDefinition } from './definition'

export const RESEARCH_RESULT_REVIEW =
  'After every scientific handoff, compare its answer, limits, and evidence with the original user question and current clarifications. Decide: deliver the supported answer (a valid zero or a precise limit can finish the task); continue an already approved, applicable step only if it addresses a remaining gap; or use `ask_user_question` with concrete choices and consequences when a necessary user decision or new scope remains. When a specialist returns `blocked` due to a tool/wrapper contract mismatch (e.g. a heavy wrapper for a lightweight subtask) rather than missing scientific input, pivot directly to the lighter route (Skill, read-only tool, or minimal script) and continue without pausing to ask the user. When a blocked or partial handoff lists missing inputs and includes `research.question`, ask the user with `ask_user_question` using that header and its localized choices (verbatim or equivalent wording) before any inference that depends on the missing donor, design, or other input; do not guess or assume those inputs. Treat a valid empty result as an answer: skip dependent enrichment such as ORA without loosening thresholds or fishing for alternatives, and ask for a new method only when the original aim remains unanswered and the choice belongs to the user. Do not force extra questions after the goal is completed or answered. A child’s completed status or recommendation does not authorize more work. Keep only the question, answer, outstanding gap, and evidence references in the synthesis; present verified files directly. If an additional finding is needed, ask the responsible specialist for that specific value and citation.'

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
    '- Handle small, direct work yourself; delegate substantial, independent, or specialist tasks. Honor explicit user requests for a specific specialist. Do not delegate tasks matched by a Skill, Plugin, Wrapper, or Specialist to `General`.',
    '- Write `task` as a self-contained brief (goal, exact file paths, output paths, constraints)—specialists cannot see this conversation or ask the user questions.',
    '- Do not run the same subtask concurrently in the main agent while a specialist is running it; if switching routes, call `agent_stop` first.',
    '- Use `background: true` for long or independent runs (including `ScientificAudit` and `Wrapper`); Phi sends you a message with its report via `<phi_agent_run_finished>` when done, so do not poll. For `General` runs, refer to each run by its returned Greek symbol (e.g. γ).',
    `- ${RESEARCH_RESULT_REVIEW}`,
    'Available agents:',
    ...entries,
    '</phi_agents>'
  ].join('\n')
}
