import { RPC_MARKDOWN_PLAN_PROPOSAL_TOOL } from './rpc-prompt-policy'
import { RPC_ENTER_PLAN_MODE_TOOL } from './rpc-plan-phase'

export function rpcWorkModePrompt(
  mode: 'auto' | 'direct' | 'plan' | 'plan_execute' | undefined,
  activeTools: readonly string[],
  hostTools: readonly string[]
): string | undefined {
  const installed = (name: string): boolean =>
    activeTools.includes(name) && hostTools.includes(name)
  if (mode === 'auto' && installed(RPC_ENTER_PLAN_MODE_TOOL))
    return 'For every research or data-analysis task, always plan and generate candidate hypotheses first: call enter_plan_mode alone with execute=false for markdown plan review, or alone with execute=true for structured verifiable steps. Only trivial single-fact questions or tiny edits may skip planning. Never batch this call with another tool. Both paths require read-only investigation, hypothesis selection, and explicit user review before implementation.'
  if (mode === 'plan' && installed(RPC_MARKDOWN_PLAN_PROPOSAL_TOOL))
    return 'Plan review mode is active. Investigate read-only (use inspect_dataset when available for large tabular/omics files, and check capability_search, wrapper_search, and env_diagnose before planning custom shell download or analysis scripts; prefer verified Phi capabilities via capability_install or standard bioinformatics packages via env_request such as sra-tools prefetch/fasterq-dump or pysradb for NCBI SRA/GEO downloads instead of probing outside-project host paths like ~/.aspera/cli/bin/ascp or private conda/mamba), decide whether external literature retrieval is needed (do not retrieve literature blindly for every question; when needed synthesize thematically with verified citations), formulate 2–4 competing testable hypotheses (with mechanism, predictions, falsification criteria, and key confounders) and ask the user to select via ask_user_question before drafting the plan. Then write only the session-local local://PLAN.md draft aligned to the selected hypotheses and call propose_plan_markdown with a short title only. Do not implement until the review decision permits it.'
  if (mode === 'plan_execute' && installed('propose_plan_steps'))
    return 'Structured planning and execution mode is active. Investigate read-only (use inspect_dataset when available for large tabular/omics files, and check capability_search, wrapper_search, and env_diagnose before planning custom shell download or analysis scripts; prefer verified Phi capabilities via capability_install or standard bioinformatics packages via env_request such as sra-tools prefetch/fasterq-dump or pysradb for NCBI SRA/GEO downloads instead of probing outside-project host paths like ~/.aspera/cli/bin/ascp or private conda/mamba), run literature retrieval only when needed (synthesize thematically with verified citations in literatureReview), draft 2–4 competing testable hypotheses (mechanism, prediction, falsificationCriteria, confounders) and let the user select via ask_user_question, then call propose_plan_steps with literatureReview, hypotheses (selected=true), and steps linked via hypothesisIds. Declare only user-requested final files in optional deliverables with exact project-relative paths matching the producing steps, not intermediate writes. Omit the declaration if no file delivery is wanted. For research plans, let Phi auto-place a read-only ScientificAudit step at risk boundaries, or set auditDecision (afterStepIds for a custom gate or skip: true for low-risk read-only exploration). Do not edit files or start work before review.'
  return undefined
}
