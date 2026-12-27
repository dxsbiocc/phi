import { PLAN_SPEC_VERSION, type PlanSpec } from '../../../shared/planRunTypes'
import { isBlockedPlanningCustomTool } from '../engine/phi-extension/lib/plan-mode'

export type PlanReviewDecision = 'approve' | 'revise' | 'cancel'

export type PlanReviewProposal = {
  title: string
  content: string
  planFilePath: string
}

export type PlanReviewChoice = {
  decision: PlanReviewDecision
  note?: string
}

type PlanModeState = {
  enabled: boolean
  planFilePath: string
  workflow?: 'parallel' | 'iterative'
  reentry?: boolean
  execute?: boolean
  replanRequestId?: string
}

type PlanToolResult = {
  content: Array<{ type: 'text'; text: string }>
  details: { title: string; planFilePath: string; planExists: true; decision: PlanReviewDecision }
}

export type PlanStepsToolResult = {
  content: Array<{ type: 'text'; text: string }>
  details?: {
    decision?: PlanReviewDecision | 'direct'
    plan?: PlanSpec
    validationErrors?: string[]
  }
  isError?: boolean
}

export type PlanStepsReviewResult =
  | { ok: false; errors: string[] }
  | {
      ok: true
      spec: PlanSpec
      choice: PlanReviewChoice
    }

export interface PlanExecuteModeOptions {
  execute?: boolean
  autoTriggered?: boolean
  replanRequestId?: string
  isReadOnlyTool?: (name: string) => boolean
  reviewSteps?: (input: unknown) => Promise<PlanStepsReviewResult>
  setProposalHandler?: (handler: ((input: unknown) => Promise<PlanStepsToolResult>) | null) => void
  snapshotActivatedCapabilities?: () => string[]
  restoreActivatedCapabilities?: (names: readonly string[]) => Promise<void>
  filterRestoredTools?: (names: readonly string[]) => string[]
}

export type PlanReviewSession = {
  getPlanModeState: () => PlanModeState | undefined
  setPlanModeState: (state: PlanModeState | undefined) => void
  getActiveToolNames: () => string[]
  getEnabledToolNames?: () => string[]
  hasBuiltInTool: (name: string) => boolean
  setActiveToolsByName: (names: string[]) => Promise<void>
  setPlanProposalHandler: (handler: ((title: string) => Promise<PlanToolResult>) | null) => void
  setPlanReferencePath: (path: string) => void
}

export const PROPOSE_TOOL_NAME = 'propose'
export const PLAN_STEPS_TOOL_NAME = 'propose_plan_steps'
export const CHECK_ENVIRONMENT_TOOL_NAME = 'check_environment'
export const INSPECT_DATASET_TOOL_NAME = 'inspect_dataset'
type PlanModeRestoration = {
  requestId?: string
  previousTools: string[]
  activatedCapabilities: string[]
  options: PlanExecuteModeOptions
}

const planModeRestorations = new WeakMap<PlanReviewSession, PlanModeRestoration>()
const PLAN_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'find',
  'ls',
  'write',
  'edit',
  'todo',
  'ask',
  'ask_user_question',
  'ask_user_form',
  'web_search',
  'capability_search',
  'capability_validate',
  'find_skills',
  'env_diagnose',
  'resource_search',
  CHECK_ENVIRONMENT_TOOL_NAME,
  INSPECT_DATASET_TOOL_NAME,
  PLAN_STEPS_TOOL_NAME
])

async function leavePlanMode(
  session: PlanReviewSession,
  restoration: PlanModeRestoration
): Promise<void> {
  const { previousTools, activatedCapabilities, options } = restoration
  // Clear plan state before restoring tools so any system-prompt rebuild
  // triggered by `setActiveToolsByName` immediately sees the exited state.
  session.setPlanProposalHandler(null)
  options.setProposalHandler?.(null)
  session.setPlanModeState(undefined)
  planModeRestorations.delete(session)
  const restoredTools = options.filterRestoredTools
    ? options.filterRestoredTools(previousTools)
    : previousTools
  await session.setActiveToolsByName(restoredTools)
  if (options.restoreActivatedCapabilities) {
    await options.restoreActivatedCapabilities(activatedCapabilities)
  }
}

/** Roll back only the replan mode opened for this exact request. */
export async function cancelPlanReviewReplanMode(
  session: PlanReviewSession,
  requestId: string
): Promise<boolean> {
  const restoration = planModeRestorations.get(session)
  if (
    !restoration ||
    restoration.requestId !== requestId ||
    session.getPlanModeState()?.replanRequestId !== requestId
  )
    return false
  await leavePlanMode(session, restoration)
  return true
}

/** Cancel the currently open ordinary or execute-plan review. */
export async function cancelPlanReviewMode(session: PlanReviewSession): Promise<boolean> {
  const restoration = planModeRestorations.get(session)
  if (!restoration || !session.getPlanModeState()?.enabled) return false
  await leavePlanMode(session, restoration)
  return true
}

function revisionInstruction(choice: PlanReviewChoice, target: string): string {
  const note = choice.note?.trim()
  return `Plan refinement requested.${note ? ` User feedback: ${note}` : ''} ${target}`
}

const SCIENTIFIC_AUDIT_AGENT_NAME = 'ScientificAudit'
const SINGLE_STEP_AUTO_EXIT_MESSAGE =
  'This task has only a single substantive step, so structured plan execution and PlanStep subagent orchestration are unnecessary. Automatic plan mode has been exited and your direct execution tools are restored; execute the task directly now.'

function isSingleSubstantiveStepProposal(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const proposal = input as { version?: unknown; steps?: unknown }
  if (proposal.version !== PLAN_SPEC_VERSION) return false
  const steps = proposal.steps
  if (!Array.isArray(steps) || steps.length === 0) return false
  let substantiveCount = 0
  for (const step of steps) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false
    if (Object.hasOwn(step, 'access') || Object.hasOwn(step, 'capabilities')) return false
    const agent = (step as { agent?: unknown }).agent
    if (agent === SCIENTIFIC_AUDIT_AGENT_NAME) continue
    substantiveCount += 1
    if (substantiveCount >= 2) return false
  }
  return substantiveCount === 1
}

function installStructuredProposalHandler(
  session: PlanReviewSession,
  restoration: PlanModeRestoration
): void {
  const { options } = restoration
  if (!options.reviewSteps || !options.setProposalHandler) {
    throw new Error('Plan execution mode requires a structured proposal handler')
  }
  const reviewSteps = options.reviewSteps
  options.setProposalHandler(async (input) => {
    if (
      options.autoTriggered &&
      !options.replanRequestId &&
      isSingleSubstantiveStepProposal(input)
    ) {
      await leavePlanMode(session, restoration)
      return {
        content: [{ type: 'text', text: SINGLE_STEP_AUTO_EXIT_MESSAGE }],
        details: { decision: 'direct' }
      }
    }
    const reviewed = await reviewSteps(input)
    if (!reviewed.ok) {
      return {
        content: [{ type: 'text', text: reviewed.errors.join('\n') }],
        details: { validationErrors: [...reviewed.errors] },
        isError: true
      }
    }
    if (reviewed.choice.decision === 'revise') {
      return {
        content: [
          {
            type: 'text',
            text: revisionInstruction(
              reviewed.choice,
              'Submit a corrected structured plan through propose_plan_steps.'
            )
          }
        ],
        details: { decision: reviewed.choice.decision, plan: reviewed.spec }
      }
    }
    await leavePlanMode(session, restoration)
    const approved = reviewed.choice.decision === 'approve'
    return {
      content: [
        {
          type: 'text',
          text: approved
            ? 'Plan approved. Execution has been handed to Phi. End this turn now and do not implement any plan step yourself.'
            : 'Plan execution cancelled. Do not implement; wait for a new user request.'
        }
      ],
      details: { decision: reviewed.choice.decision, plan: reviewed.spec }
    }
  })
}

function executeMarkdownResult(title: string, planFilePath: string): PlanToolResult {
  return {
    content: [
      {
        type: 'text',
        text: 'This session requires a structured plan. Submit it through propose_plan_steps.'
      }
    ],
    details: { title, planFilePath, planExists: true, decision: 'revise' }
  }
}

async function applyMarkdownDecision(
  session: PlanReviewSession,
  proposal: PlanReviewProposal,
  choice: PlanReviewChoice,
  restoration: PlanModeRestoration
): Promise<PlanToolResult> {
  if (choice.decision === 'cancel') {
    await leavePlanMode(session, restoration)
    return {
      content: [
        {
          type: 'text',
          text: 'Plan review cancelled. Do not implement; wait for a new user request.'
        }
      ],
      details: { ...proposal, planExists: true, decision: 'cancel' }
    }
  }
  if (choice.decision === 'approve') {
    await leavePlanMode(session, restoration)
    session.setPlanReferencePath(proposal.planFilePath)
    return {
      content: [
        { type: 'text', text: 'Plan approved. Plan mode exited; proceed with implementation.' }
      ],
      details: { ...proposal, planExists: true, decision: 'approve' }
    }
  }
  const state = session.getPlanModeState()
  if (state?.enabled) session.setPlanModeState({ ...state, planFilePath: proposal.planFilePath })
  return {
    content: [
      {
        type: 'text',
        text: revisionInstruction(choice, 'Update the plan and submit it again through propose.')
      }
    ],
    details: { ...proposal, planExists: true, decision: 'revise' }
  }
}

function installMarkdownProposalHandler(
  session: PlanReviewSession,
  restoration: PlanModeRestoration,
  resolveProposal: (title: string, planFilePath: string) => Promise<PlanReviewProposal>,
  requestDecision: (proposal: PlanReviewProposal) => Promise<PlanReviewChoice>
): void {
  session.setPlanProposalHandler(async (title) => {
    const state = session.getPlanModeState()
    if (!state?.enabled) throw new Error('Plan mode is not active')
    if (state.execute) return executeMarkdownResult(title, state.planFilePath)
    const proposal = await resolveProposal(title, state.planFilePath)
    return applyMarkdownDecision(session, proposal, await requestDecision(proposal), restoration)
  })
}

function snapshotEnabledTools(session: PlanReviewSession): string[] {
  return [...(session.getEnabledToolNames?.() ?? session.getActiveToolNames())]
}

/** Return false when this session is already waiting in plan mode. */
export async function enterPlanReviewMode(
  session: PlanReviewSession,
  resolveProposal: (title: string, planFilePath: string) => Promise<PlanReviewProposal>,
  requestDecision: (proposal: PlanReviewProposal) => Promise<PlanReviewChoice>,
  options: PlanExecuteModeOptions = {}
): Promise<boolean> {
  if (session.getPlanModeState()?.enabled) return false
  if (!session.hasBuiltInTool('write'))
    throw new Error('Plan mode requires the built-in write tool')
  if (options.execute && (!options.reviewSteps || !options.setProposalHandler)) {
    throw new Error('Plan execution mode requires a structured proposal handler')
  }
  const previousTools = snapshotEnabledTools(session)
  const activatedCapabilities = [...(options.snapshotActivatedCapabilities?.() ?? [])]
  const hasInspectDataset = previousTools.includes(INSPECT_DATASET_TOOL_NAME)
  const hasProposeTool =
    !options.execute &&
    (previousTools.includes(PROPOSE_TOOL_NAME) || session.hasBuiltInTool(PROPOSE_TOOL_NAME))
  const planTools = [
    ...new Set([
      ...previousTools.filter(
        (name) =>
          !isBlockedPlanningCustomTool(name) &&
          (PLAN_TOOLS.has(name) || options.isReadOnlyTool?.(name) === true)
      ),
      'write',
      ...(hasProposeTool ? [PROPOSE_TOOL_NAME] : []),
      ...(options.execute ? [PLAN_STEPS_TOOL_NAME] : []),
      CHECK_ENVIRONMENT_TOOL_NAME,
      ...(hasInspectDataset ? [INSPECT_DATASET_TOOL_NAME] : [])
    ])
  ]
  const previousState = session.getPlanModeState()
  session.setPlanModeState({
    enabled: true,
    planFilePath: 'local://PLAN.md',
    workflow: 'parallel',
    ...(options.execute ? { execute: true } : {}),
    ...(options.replanRequestId ? { replanRequestId: options.replanRequestId } : {})
  })
  try {
    await session.setActiveToolsByName(planTools)
  } catch (error) {
    session.setPlanModeState(previousState)
    throw error
  }

  const restoration: PlanModeRestoration = {
    ...(options.replanRequestId ? { requestId: options.replanRequestId } : {}),
    previousTools,
    activatedCapabilities,
    options
  }
  if (options.execute) installStructuredProposalHandler(session, restoration)
  installMarkdownProposalHandler(session, restoration, resolveProposal, requestDecision)
  planModeRestorations.set(session, restoration)
  return true
}
