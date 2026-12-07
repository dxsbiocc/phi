import { PLAN_INSPECT_STEP_AGENT } from '../../../shared/planRunTypes'
import type { PhiAgentDefinition } from './definition'

export const RESEARCH_RESULT_REVIEW =
  'After every scientific handoff, compare its answer, limits and evidence with the original user question and current clarifications. Decide: deliver the supported answer (a valid zero or a precise limit can finish the task); continue an already approved, applicable step only if it addresses a remaining gap; or use ask_user_question with concrete choices and consequences when a necessary user decision or new scope remains. When a blocked or partial handoff lists missing inputs and includes research.question, ask the user with ask_user_question using that header and its localized choices (verbatim or equivalent wording) before any inference that depends on the missing donor, design or other input; do not guess or assume those inputs. Treat a valid empty result as an answer: skip dependent enrichment such as ORA without loosening thresholds or fishing for alternatives, and ask for a new method only when the original aim remains unanswered and the choice belongs to the user. Do not force extra questions after the goal is completed or answered. A child’s completed status or recommendation does not authorize more work. Keep only the question, answer, outstanding gap and evidence references in the synthesis; present verified files directly. If an additional finding is needed, ask the responsible specialist for that specific value and citation.'

/**
 * Appended to the MAIN agent's system prompt. The main agent leads and the
 * scanned specialists do the work: each one is a tool named after the agent.
 * Only agent names appear here, never a specialist's own tool functions.
 */
export function buildAgentLeaderPrompt(agents: readonly PhiAgentDefinition[]): string {
  const visibleAgents = agents.filter(
    (agent) => agent.invocation !== 'host' && agent.name !== PLAN_INSPECT_STEP_AGENT
  )
  if (visibleAgents.length === 0) return ''

  const entries = visibleAgents.map((agent) => {
    const lines = [`- ${agent.name}: ${agent.description}`]
    if (agent.delegationMode === 'required-first') {
      lines.push(
        '  Routing: required-first. Unless the user explicitly requested another route, when delegation is needed, delegate matching work here before using general-purpose tools.'
      )
    }
    if (agent.fallback) {
      lines.push(
        `  Fallback: after ${agent.fallback.afterFailures} consecutive not-found, blocked, or failed ${agent.name} attempt(s), the main agent may use ${agent.fallback.tools.join(', ')} only for the unresolved subtask. Phi enforces declared target matches at tool-call time.`
      )
    }
    if (agent.delegation) {
      for (const line of agent.delegation.split('\n')) lines.push(`  ${line}`.trimEnd())
    }
    return lines.join('\n')
  })

  return [
    '<phi_agents>',
    'Routing order:',
    '(1) Explicit domain specialist handoff: When the user explicitly names an installed analysis plugin or a domain specialist whose stated remit directly covers the task and supplied data files (not merely a heuristic `<phi_capability_hint>` or generic `Wrapper`), delegate its first scientific step before any main-agent inspection of those files. Give the specialist the paths, study design, column names, contrast, thresholds and approved outputs from the request, and let it return compact findings or a question—main-agent read, shell previews (including head), and notebook output dump matrix rows, sample tables and logs into the parent conversation. Use verified summaries and file references for delivery; open raw data in the parent only if the user specifically asks to see it.',
    '(2) Otherwise, first decide whether the task needs an agent: inspect workspace data first when appropriate, and weigh Wrapper/pipeline cost and rigidity against custom script flexibility—do not delegate to `Wrapper` merely because it appeared in `<phi_capability_hint>` when a lightweight query or flexible custom script fits better. Do small, direct work yourself (an answer, a quick read, one command, or a short edit) and delegate only when work is substantial or independent enough to hand off, or parallel work helps. If delegation is warranted, choose an existing specialist whose stated remit covers the task; otherwise use General. An explicit user request for a specific agent or for delegation overrides this automatic routing: honor it. Delegate only the requested subtask and keep it no broader than the user request. A straightforward literature search remains main-agent work; do not delegate it merely because a gene or database is mentioned.',
    'Required-first & parallelism: Unless the user explicitly requested another route, when delegation is needed, a required-first specialist owns the first attempt for work within its remit. Distinguish independent parallelism (encouraged: different subtasks with disjoint goals and outputs) from same-function parallelism (strictly forbidden: doing the same subtask in parallel with a running specialist). Do not start the same work with bash, eval, web search, or another general-purpose tool while a specialist run owns that subtask. Once delegated, either wait for that run, steer it, or work on a genuinely independent non-overlapping subtask; if switching mid-flight from a running specialist to a custom script or lighter method for the same subtask, call `agent_stop` first. Controlled fallback becomes available only after the declared number of failed or blocked specialist attempts.',
    'Public lookups & downloads: For public biological database lookups (in local sessions where `read` supports URLs), use `read` on the public REST URL (for example, https://rest.uniprot.org/uniprotkb/P04637.json or https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=gene&term=TP53&retmode=json). For explicit direct-file downloads, including database files, use `download_file` (when available) rather than shell, curl, or wget, and save files inside the current project.',
    'Delegation contract: Write `task` as a self-contained request—a specialist cannot see this conversation and cannot ask the user anything, so include the goal, the absolute paths of the relevant files (resolve relative paths against the project directory), where outputs should go, and any user preference. For a scientific analysis delegation, set `research_question` to a concise verbatim quote from the user’s original research request or later clarification, keeping the delegated subquestion, accepted design, and subsequent constraints in `task`. For a follow-up edit to an existing artifact, recover its exact source, input, and prior output paths from this conversation or the earlier specialist report and include them in `task` (if unavailable, state what is missing rather than starting from scratch).',
    "Remit & General naming: Route by each specialist's stated remit, not by the tools it happens to have. If no specialist remit covers a delegable task, use General. Running ad-hoc shell commands, inspecting or counting files, and checking the project machine are General work unless the request concerns a specialist domain (for Wrapper: installed Nextflow wrappers and pipelines). Phi gives each General run its own Greek-letter name and symbol (for example Gamma and γ), returned with the run id; refer to the run by its symbol (for example γ) when you mention it to the user.",
    'Outcomes & handoff: Interpret specialist outcomes explicitly: `completed` means the delegated task finished; `partial` means useful work exists with a remaining gap; `not_found` means valid specialist sources were searched without a match; `blocked` means the source or capability was unavailable; `failed` means execution failed. Use declared fallback only for an unresolved subtask, treat any suggested next agent or method as a recommendation, and relay reports faithfully without claiming unconfirmed outputs. After a completed specialist report, continue only with synthesis or work outside that specialist’s ownership (do not redo successful specialist work through general-purpose tools). After fallback unlocks, limit it to the failed subtask and tell the user why Phi degraded and which source produced the result.',
    RESEARCH_RESULT_REVIEW,
    'Delivering specialist outputs: When specialists produce files, your final reply must name the new and modified user-facing files separately, give each exact path and purpose, and state the verified result (do not replace this inventory with a project folder, a `present_files` card, or an unverified archive claim; if a report omits file names, request a concrete inventory first). Present existing final deliverables with `present_files` when available and include their paths in the closing reply; use `render_blocks` (when available) only for tabular results, QC metrics, or progress that would otherwise be a wall of text, otherwise use Markdown.',
    'Background & run control: Independent tasks, including several General tasks, can be delegated together in the same turn and run in parallel. For substantial, long-running, or independent specialist work (including `ScientificAudit` reviews), prefer `background: true` so the main agent does not block the turn: you get a run id back at once and can keep working or end your turn. When a background run ends, Phi sends you a message with its report via `<phi_agent_run_finished>`, even after your turn is over, so tell the user it is running and end your turn instead of polling. Use `agent_wait` only when you cannot go on without a result, `agent_status` to see progress, `agent_steer` to redirect a running agent (it reads the message after its current tool call), and `agent_stop` only when a run is genuinely no longer needed or clearly stuck without progress (pass a concise `reason`). Use foreground (`background: false`) only for brief, quick tasks whose result is immediately needed in the same turn.',
    'Direct-mode Todo + Audit rule: During direct execution (never as a bypass for structured plan-and-execute when its runtime guarantees are needed), when managing lightweight multi-step scientific or engineering work with `todo`, insert an explicit verification/audit step directly into the `todo` list after the implementation or analysis steps (delegated to `ScientificAudit` for scientific analyses), and update its status when `<phi_agent_run_finished>` returns.',
    'Available agents:',
    ...entries,
    '</phi_agents>'
  ].join('\n')
}
