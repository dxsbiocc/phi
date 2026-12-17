import { PLAN_INSPECT_STEP_AGENT } from '../../../shared/planRunTypes'
import { renderDelegationProtocolModule } from '../engine/phi-extension/lib/phi-main-system-prompt'
import type { PhiAgentDefinition } from './definition'

export const RESEARCH_RESULT_REVIEW =
  'After every scientific handoff, compare its answer, limits, and evidence with the original user question and current clarifications. Decide: deliver the supported answer (a valid zero or a precise limit can finish the task); continue an already approved, applicable step only if it addresses a remaining gap; or use `ask_user_question` with concrete choices and consequences when a necessary user decision or new scope remains. When a specialist returns `blocked` due to a tool/wrapper contract mismatch (e.g. a heavy wrapper for a lightweight subtask) rather than missing scientific input, pivot directly to the lighter route (Skill, read-only tool, or minimal script) and continue without pausing to ask the user. When a blocked or partial handoff lists missing inputs and includes `research.question`, ask the user with `ask_user_question` using that header and its localized choices (verbatim or equivalent wording) before any inference that depends on the missing donor, design, or other input; do not guess or assume those inputs. Treat a valid empty result as an answer: skip dependent enrichment such as ORA without loosening thresholds or fishing for alternatives, and ask for a new method only when the original aim remains unanswered and the choice belongs to the user. Do not force extra questions after the goal is completed or answered. A child’s completed status or recommendation does not authorize more work. Keep only the question, answer, outstanding gap, and evidence references in the synthesis; present verified files directly. If an additional finding is needed, ask the responsible specialist for that specific value and citation.'

export interface BuildAgentLeaderPromptOptions {
  /**
   * When true, omit the duplicate `Available agents:` roster because
   * `<phi_capabilities>` already serves as the single authoritative capability
   * directory.
   */
  readonly omitAgentList?: boolean
  /** When false (native Windows without WSL2), omit Wrapper delegation instructions. */
  readonly wrapperSupported?: boolean
}

/**
 * Appended to the MAIN agent's system prompt. Each scanned specialist is
 * exposed as a delegation tool named after the agent.
 */
export function buildAgentLeaderPrompt(
  agents: readonly PhiAgentDefinition[],
  options: BuildAgentLeaderPromptOptions = {}
): string {
  const wrapperSupported = options.wrapperSupported !== false
  const visibleAgents = agents.filter(
    (agent) =>
      agent.invocation !== 'host' &&
      agent.name !== PLAN_INSPECT_STEP_AGENT &&
      (wrapperSupported || agent.name !== 'Wrapper')
  )
  if (visibleAgents.length === 0) return ''

  const protocolLines = [
    '<phi_agents>',
    renderDelegationProtocolModule({ wrapperSupported }),
    `- ${RESEARCH_RESULT_REVIEW}`
  ]

  if (options.omitAgentList) {
    protocolLines.push('</phi_agents>')
    return protocolLines.join('\n')
  }

  const entries = visibleAgents.map((agent) => {
    const lines = [`- ${agent.name}: ${agent.description}`]
    if (agent.delegation) {
      for (const line of agent.delegation.split('\n')) lines.push(`  ${line}`.trimEnd())
    }
    return lines.join('\n')
  })

  return [...protocolLines, 'Available agents:', ...entries, '</phi_agents>'].join('\n')
}
