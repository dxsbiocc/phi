import { AgentRunLimitError } from '../../agents/registry'
import { PlanHostBlockedError } from '../../agents/plan-host-block'
import { isRecord } from '../../../../shared/guards'
import { PLAN_DEFAULT_STEP_AGENT } from '../../../../shared/planRunTypes'
import { isResearchQuestion } from '../../../../shared/kernel-protocol/research-question'
import { sessions } from './state'

export const MAX_HOST_AGENT_TASK_BYTES = 32 * 1024
export const DEFAULT_HOST_AGENT = PLAN_DEFAULT_STEP_AGENT

function startInput(params: unknown): {
  sessionId: string
  agent: string
  planStep?: true
  planRunId?: string
  stepId?: string
  task: string
  researchQuestion?: string
  requestId?: string
} {
  const record = isRecord(params) ? params : {}
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
  if (!sessionId) throw new Error('agentRun.start requires a non-empty sessionId')
  const agent = record.agent === undefined ? DEFAULT_HOST_AGENT : record.agent
  if (typeof agent !== 'string' || !agent.trim()) {
    throw new Error('agentRun.start agent must be a non-empty string')
  }
  if ('access' in record || 'capabilities' in record) {
    throw new Error(
      'Legacy plan step permissions are not accepted for execution; create a V2 plan.'
    )
  }
  if (record.planStep !== undefined && record.planStep !== true) {
    throw new Error('agentRun.start planStep must be true when provided')
  }
  const task = typeof record.task === 'string' ? record.task.trim() : ''
  if (!task) throw new Error('agentRun.start requires a non-empty task')
  if (Buffer.byteLength(task, 'utf8') > MAX_HOST_AGENT_TASK_BYTES) {
    throw new Error(`agentRun.start task exceeds the ${MAX_HOST_AGENT_TASK_BYTES}-byte limit`)
  }
  const requestId = typeof record.requestId === 'string' ? record.requestId.trim() : ''
  let planRunId = ''
  if (record.planRunId !== undefined) {
    if (
      typeof record.planRunId !== 'string' ||
      !record.planRunId.trim() ||
      record.planRunId.trim().length > 128 ||
      !/^[A-Za-z0-9_-]+$/.test(record.planRunId.trim())
    ) {
      throw new Error('agentRun.start planRunId is invalid')
    }
    planRunId = record.planRunId.trim()
  }
  let stepId = ''
  if (record.stepId !== undefined) {
    if (
      typeof record.stepId !== 'string' ||
      !record.stepId.trim() ||
      record.stepId.trim().length > 128
    ) {
      throw new Error('agentRun.start stepId is invalid')
    }
    stepId = record.stepId.trim()
  }
  const researchQuestion = record.researchQuestion
  if (researchQuestion !== undefined && !isResearchQuestion(researchQuestion)) {
    throw new Error('agentRun.start researchQuestion is invalid')
  }
  return {
    sessionId,
    agent: agent.trim(),
    ...(record.planStep === true ? { planStep: true as const } : {}),
    ...(record.planStep === true && planRunId ? { planRunId } : {}),
    ...(record.planStep === true && stepId ? { stepId } : {}),
    task,
    ...(researchQuestion ? { researchQuestion } : {}),
    ...(requestId ? { requestId } : {})
  }
}

export async function startSessionAgentRun(params: unknown): Promise<{ runId: string }> {
  const input = startInput(params)
  const session = sessions.get(input.sessionId)
  if (!session) throw new Error(`Unknown session: ${input.sessionId}`)
  const configuredRunner = session.agentRunners?.get(input.agent)
  if (!session.agentRuns || (!configuredRunner && input.planStep !== true)) {
    throw new Error(`Agent ${input.agent} is not available in session ${input.sessionId}`)
  }
  // A selected agent can disappear between review and dispatch. Finish a
  // host-owned blocked run rather than rejecting a remote launch outside the
  // durable receipt path (which would look like an unknown launch).
  const runner =
    configuredRunner ??
    (async () => {
      throw new PlanHostBlockedError('agent_unavailable')
    })
  try {
    const handle = await session.agentRuns.start({
      agent: input.agent,
      ...(input.planStep ? { planStep: true as const } : {}),
      ...(input.planRunId ? { planRunId: input.planRunId } : {}),
      ...(input.stepId ? { stepId: input.stepId } : {}),
      task: input.task,
      ...(input.researchQuestion ? { researchQuestion: input.researchQuestion } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      runner,
      background: true,
      origin: 'host'
    })
    return { runId: handle.id }
  } catch (error) {
    if (error instanceof AgentRunLimitError) {
      throw new Error(`Cannot start ${input.agent}: ${error.message}`)
    }
    throw error
  }
}
