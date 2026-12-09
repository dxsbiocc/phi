import type { AgentRunCancelActor } from '../../../shared/agentRunNotice'
import {
  HOST_AGENT_EXECUTION_PREFIX,
  isHostAgentExecutionId
} from '../../../shared/hostAgentExecution'
import type { PhiSessionManifest } from '../session/session-store'

export const MAX_AGENT_STEER_LENGTH = 4000

interface AgentRunControlDependencies {
  resolveRecoverableJobOrigin: (
    agentSessionId: string
  ) => { phiSessionId: string; cwd: string } | undefined
  findPhiSessionById: (sessionId: string) => PhiSessionManifest | null
  ownsRemoteRuntimeSession: (sessionId: string) => boolean
  resolveOriginSession: (
    agentSessionId: string
  ) => { phiSessionId: string; cwd: string } | undefined
  hasEngineSession: (sessionId: string) => boolean
  currentRuntimeOriginScope: (manifest: PhiSessionManifest) => unknown
  steer: (params: { sessionId: string; runId: string; message: string }) => Promise<unknown>
  stop: (params: {
    sessionId: string
    runId: string
    cancelActor?: AgentRunCancelActor
    cancelReason?: string
  }) => Promise<unknown>
}

// eslint-disable-next-line complexity -- Preserves the remote ownership validation order.
export async function requestAgentRunControl(
  dependencies: AgentRunControlDependencies,
  method: 'agentRun.steer' | 'agentRun.stop',
  agentSessionId: unknown,
  agentRunId: unknown,
  message?: string
): Promise<void> {
  if (typeof agentSessionId !== 'string' || !agentSessionId) throw new Error('缺少 Agent 会话')
  if (typeof agentRunId !== 'string' || !agentRunId) throw new Error('缺少 Agent 运行编号')
  const origin = dependencies.resolveRecoverableJobOrigin(agentSessionId)
  const manifest = origin ? dependencies.findPhiSessionById(origin.phiSessionId) : null
  if (
    manifest?.projectLocation?.kind === 'ssh' ||
    manifest?.runtimeRef ||
    manifest?.runtimeRecoveryError
  ) {
    if (
      !dependencies.ownsRemoteRuntimeSession(agentSessionId) ||
      dependencies.resolveOriginSession(agentSessionId)?.phiSessionId !== manifest.sessionId ||
      !dependencies.hasEngineSession(agentSessionId) ||
      !dependencies.currentRuntimeOriginScope(manifest)
    )
      throw new Error('远程专家任务当前没有可控制的连接；旧任务不会在本机重新启动。')
  }
  if (method === 'agentRun.steer') {
    await dependencies.steer({
      sessionId: agentSessionId,
      runId: agentRunId,
      message: message as string
    })
  } else {
    await dependencies.stop({
      sessionId: agentSessionId,
      runId: agentRunId,
      cancelActor: 'user'
    })
  }
}

interface AgentSteerPersistenceDependencies {
  resolveOriginSession: (
    agentSessionId: string
  ) => { phiSessionId: string; cwd: string } | undefined
  appendSessionEvent: (
    phiSessionId: string,
    event: {
      type: 'agent_execution_steered'
      toolCallId: string
      agentRunId?: string
      source?: 'user' | 'main_agent'
      steerSource?: 'user' | 'main_agent'
      text: string
    }
  ) => Record<string, unknown>
  redactSensitiveText: (text: string) => string
  sendRunEventToWindow: (event: Record<string, unknown>) => void
  logUnexpectedError: (error: unknown) => void
  recordSubagentSteer?: (parentSessionId: string, childRunKey: string, text: string) => void
}

function resolveSteerChildRunKey(
  validToolCallId: string | undefined,
  validRunId: string | undefined
): string | undefined {
  if (validToolCallId && isHostAgentExecutionId(validToolCallId)) {
    return validRunId ?? validToolCallId.slice(HOST_AGENT_EXECUTION_PREFIX.length)
  }
  return validToolCallId ?? validRunId
}

export function recordAgentSteer(
  dependencies: AgentSteerPersistenceDependencies,
  agentSessionId: unknown,
  agentRunId: unknown,
  toolCallId: unknown,
  text: string
): void {
  const validToolCallId = typeof toolCallId === 'string' && toolCallId ? toolCallId : undefined
  const validRunId = typeof agentRunId === 'string' && agentRunId ? agentRunId : undefined
  const childRunKey = resolveSteerChildRunKey(validToolCallId, validRunId)
  if (!childRunKey) return
  try {
    const origin = dependencies.resolveOriginSession(
      typeof agentSessionId === 'string' ? agentSessionId : ''
    )
    if (!origin) return
    if (validToolCallId) {
      const stored = dependencies.appendSessionEvent(origin.phiSessionId, {
        type: 'agent_execution_steered',
        toolCallId: validToolCallId,
        ...(validRunId ? { agentRunId: validRunId } : {}),
        source: 'user',
        steerSource: 'user',
        text: dependencies.redactSensitiveText(text)
      })
      dependencies.sendRunEventToWindow({
        ...stored,
        source: 'phi',
        phiSessionId: origin.phiSessionId,
        cwd: origin.cwd
      })
    }
    dependencies.recordSubagentSteer?.(origin.phiSessionId, childRunKey, text)
  } catch (error) {
    dependencies.logUnexpectedError(error)
  }
}
