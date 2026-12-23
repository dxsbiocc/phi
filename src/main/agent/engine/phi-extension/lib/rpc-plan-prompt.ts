import { RPC_MARKDOWN_PLAN_PROPOSAL_TOOL } from './rpc-prompt-policy'
import { RPC_ENTER_PLAN_MODE_TOOL } from './rpc-plan-phase'

export function rpcWorkModePrompt(
  mode: 'auto' | 'direct' | 'plan' | 'plan_execute' | undefined,
  activeTools: readonly string[],
  hostTools: readonly string[]
): string | undefined {
  const installed = (name: string): boolean =>
    activeTools.includes(name) && hostTools.includes(name)
  const askToolsLabel = installed('ask_user_form')
    ? 'ask_user_question (or ask_user_form for structured multi-parameter / table choices)'
    : 'ask_user_question'
  if (mode === 'auto' && installed(RPC_ENTER_PLAN_MODE_TOOL)) {
    const hasTodo = activeTools.includes('todo')
    const bypassClause = hasTodo ? '—never use todo in direct mode to bypass these guarantees' : ''
    const route3Clause = hasTodo
      ? '(3) direct execution with todo tracking (skip todo only for single-step, immediate lookups, edits, or quick checks; for 3+ distinct stages, deliverables, or verification steps that fit cleanly in one context, externalize them via todo alongside the first substantive execution call once grounding clarifies the scope rather than keeping the plan solely in private reasoning—never enter plan mode just to produce a 1-step plan or wrap a single script in subagent overhead)'
      : '(3) direct execution (for single-step lookups, edits, or quick checks, or clear-method multi-step work that fits cleanly in one context—track stages explicitly rather than keeping the plan solely in private reasoning, and never enter plan mode just to produce a 1-step plan or wrap a single script in subagent overhead)'
    const midTaskClause = hasTodo
      ? 'externalize into todo as soon as multi-step scope emerges'
      : 'track stages explicitly as soon as multi-step scope emerges'
    return `Automatic mode follows § Scientific Research Workflow (skipping research-cycle overhead for ordinary/deterministic tasks, retaining data/statistical rigor and verification for fixed-method scientific analyses, and applying the full researcher lifecycle—including failure backtracking/hypothesis revision—for open-ended research) and applies the act/track/plan triage to choose the interaction & execution envelope—follow explicit user overrides, do NOT default blindly to direct execution, and do NOT force planning on lightweight tasks. Before writing code, modifying files, or launching compute, ground the scope with minimal read-only inspection only when needed and classify on two independent axes (multi-step execution state vs. risk of wrong/costly direction): (1) call enter_plan_mode alone with execute=true when the task has 2+ substantive stages AND needs upfront user approval before costly/branching commitment (heavy compute, Wrapper pipelines, multi-sample runs, or competing scientific hypotheses), isolated per-step contexts / parallel branches / DAG retry recovery, or a formal auditable research contract${bypassClause}; (2) call enter_plan_mode alone with execute=false for architectural/experimental design proposals, high-risk/destructive changes, or a single-stage high-cost/irreversible run needing upfront approval where a Markdown plan review fits better; ${route3Clause}. Re-evaluate mid-task and ${midTaskClause}, or escalate to enter_plan_mode if a costly commitment or design/hypothesis conflict surfaces. Never batch enter_plan_mode with another tool.`
  }
  if (mode === 'plan' && installed(RPC_MARKDOWN_PLAN_PROPOSAL_TOOL))
    return `Plan review mode is active. Investigate read-only (use inspect_dataset, resource_search, capability_search, check_environment, and env_diagnose when available; plan standardized pipelines for Wrapper delegation after approval—do not invoke subagents or bash while planning). Decide whether external literature retrieval is needed (skip it when local data or established protocols suffice; when needed, synthesize thematically with verified citations). Formulate 2–4 competing testable hypotheses (mechanism, predictions, falsification criteria, key confounders) and ask the user to select via ${askToolsLabel} only when scientific causes or analytical strategy are genuinely uncertain (skip asking for clear, deterministic tasks). Then write only the session-local local://PLAN.md draft aligned to any selected hypotheses and call propose_plan_markdown with a short title only. Do not implement until the review decision permits it.`
  if (mode === 'plan_execute' && installed('propose_plan_steps'))
    return `Structured planning and execution mode is active. Investigate read-only (use inspect_dataset, resource_search, capability_search, check_environment, and env_diagnose when available; plan standardized pipelines for Wrapper delegation in approved steps—do not invoke subagents or bash while planning). Run literature retrieval only when needed (synthesize thematically with verified citations in literatureReview). Draft 2–4 competing testable hypotheses (mechanism, prediction, falsificationCriteria, confounders) and let the user select via ${askToolsLabel} only when scientific causes or analytical strategy are genuinely uncertain (skip asking for clear, deterministic tasks). Then call propose_plan_steps with literatureReview and steps (include hypotheses with selected=true and link steps via hypothesisIds whenever hypotheses apply). Declare only user-requested final files in optional deliverables with exact project-relative paths matching the producing steps, not intermediate writes; omit deliverables when no file delivery is wanted. For plans with selected hypotheses, inputContracts, or a non-inventory researchQuestion, Phi unconditionally appends a final read-only ScientificAudit step covering all steps (cannot be skipped); for other exploratory or routine plans, you may omit it or set auditDecision (afterStepIds for a checkpoint or skip: true). Do not edit files or start work before review.`
  return undefined
}
