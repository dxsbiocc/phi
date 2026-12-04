import { AgentRunLimitError } from '../../agents/registry'
import { PlanHostBlockedError } from '../../agents/plan-host-block'
import { isRecord } from '../../../../shared/guards'
import {
  PLAN_DEFAULT_STEP_AGENT,
  isPlanStepCapabilityCombination,
  type PlanStepCapability
} from '../../../../shared/planRunTypes'
import { isResearchQuestion } from '../../../../shared/kernel-protocol/research-question'
import { sessions } from './state'

export const MAX_HOST_AGENT_TASK_BYTES = 32 * 1024
export const DEFAULT_HOST_AGENT = PLAN_DEFAULT_STEP_AGENT

function startInput(params: unknown): {
  sessionId: string
  agent: string
  access?: 'read' | 'write'
  capabilities?: PlanStepCapability[]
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
  const access = record.access === 'read' || record.access === 'write' ? record.access : undefined
  if (record.access !== undefined && !access) {
    throw new Error("agentRun.start access must be 'read' or 'write'")
  }
  const capabilities = record.capabilities === undefined ? undefined : record.capabilities
  if (capabilities !== undefined && !isPlanStepCapabilityCombination(capabilities, access)) {
    throw new Error(
      'agentRun.start capabilities must be unique, include read, and agree with access'
    )
  }
  const task = typeof record.task === 'string' ? record.task.trim() : ''
  if (!task) throw new Error('agentRun.start requires a non-empty task')
  if (Buffer.byteLength(task, 'utf8') > MAX_HOST_AGENT_TASK_BYTES) {
    throw new Error(`agentRun.start task exceeds the ${MAX_HOST_AGENT_TASK_BYTES}-byte limit`)
  }
  const requestId = typeof record.requestId === 'string' ? record.requestId.trim() : ''
  const researchQuestion = record.researchQuestion
  if (researchQuestion !== undefined && !isResearchQuestion(researchQuestion)) {
    throw new Error('agentRun.start researchQuestion is invalid')
  }
  return {
    sessionId,
    agent: agent.trim(),
    ...(access ? { access } : {}),
    ...(capabilities !== undefined ? { capabilities: [...capabilities] } : {}),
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
  if (!session.agentRuns || (!configuredRunner && input.access === undefined)) {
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
      ...(input.access ? { access: input.access } : {}),
      ...(input.capabilities !== undefined ? { capabilities: [...input.capabilities] } : {}),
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
