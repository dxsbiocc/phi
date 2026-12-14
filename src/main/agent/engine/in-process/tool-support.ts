import type { CreateAgentSessionResult } from '@oh-my-pi/pi-coding-agent'
import { buildInspectDatasetTool, validatePreCallExecutionBinding } from '../phi-extension'
import { PhiTool } from '../types'
import {
  buildScopedPhiToolMap,
  supportsScopedInspectionTools,
  supportsScopedWrapperTools
} from '../../agents/tool-resolution'
import { ScriptToolDescriptor } from '../../content/skill-tool-types'
import { createHostJobClient } from '../../wrappers/composition/job-host-client'
import { buildWrapperCompositionTools } from '../../wrappers/composition/tools'
import { isRecord } from './common'
import { requestHost } from './ipc'
import { serializeModel } from './runtime-context'
import { sessions } from './state'
export { cancelPendingToolApprovals, requestToolApproval } from './tool-policy-store'

import { errorMessage } from '../../../../shared/errorCodes'

export function serializeSessionState(result: CreateAgentSessionResult): unknown {
  const session = result.session
  const manager = session.asyncJobManager
  const hasRunningJobs = Boolean(
    manager && typeof manager.getRunningJobs === 'function' && manager.getRunningJobs().length > 0
  )
  const hasPendingDeliveries = Boolean(
    manager && typeof manager.hasPendingDeliveries === 'function' && manager.hasPendingDeliveries()
  )
  const hasPendingAsyncWork =
    Boolean(session.hasPendingAsyncWork?.()) || hasRunningJobs || hasPendingDeliveries
  return {
    sessionFile: session.sessionFile,
    messages: session.messages,
    model: session.model ? serializeModel(session.model) : undefined,
    thinkingLevel: session.thinkingLevel,
    cwd: session.sessionManager.getCwd(),
    ...(hasPendingAsyncWork ? { hasPendingAsyncWork: true } : {})
  }
}

export function isScriptToolDescriptor(value: unknown): value is ScriptToolDescriptor {
  if (!isRecord(value)) return false
  if (typeof value.name !== 'string' || typeof value.description !== 'string') return false
  if (!isRecord(value.parameters)) return false
  if (!Array.isArray(value.attachTo) || value.attachTo.some((item) => typeof item !== 'string')) {
    return false
  }
  if (typeof value.skill !== 'string') return false
  return value.approval === 'read' || value.approval === 'write'
}

function reportSkillToolProblems(problems: unknown): void {
  if (!Array.isArray(problems)) return
  for (const problem of problems) {
    if (typeof problem === 'string' && problem.length > 0) {
      process.stderr.write(`Phi skill tool: ${problem}\n`)
    }
  }
}

export async function loadSkillScriptTools(
  cwd: string,
  remote?: { runtimeSessionId: string; sessionId: string; projectId: string },
  sessionId?: string
): Promise<ScriptToolDescriptor[] | undefined> {
  try {
    const originSessionId = sessionId ?? remote?.runtimeSessionId
    const result = await requestHost(
      'skills.scriptTools',
      {
        cwd,
        ...(remote
          ? {
              runtimeSessionId: remote.runtimeSessionId,
              remoteSessionId: remote.sessionId,
              projectId: remote.projectId
            }
          : sessionId
            ? { runtimeSessionId: sessionId }
            : {})
      },
      originSessionId ? { originSessionId } : undefined
    )
    if (!isRecord(result) || !Array.isArray(result.tools)) {
      throw new Error('skills.scriptTools returned an unexpected result')
    }
    const tools: ScriptToolDescriptor[] = []
    for (const entry of result.tools) {
      if (!isScriptToolDescriptor(entry)) {
        throw new Error('skills.scriptTools returned an invalid tool')
      }
      tools.push(entry)
    }
    reportSkillToolProblems(result.problems)
    return tools
  } catch (error) {
    const message = errorMessage(error)
    process.stderr.write(`Phi skill tools unavailable: ${message}\n`)
    return undefined
  }
}

/**
 * The Phi tool functions an agent definition may list in `tools:`. Built fresh
 * per agent session so each one binds to that session. Add a provider here to
 * make more Phi tools available to agents; the delegating (main) agent never
 * receives these directly.
 */
export function phiToolFunctions(
  originSessionId: string,
  agentDir: string,
  cwd: string,
  agentName: string,
  options: {
    skillRun?: PhiTool
    agentRunId?: string
    capability?: readonly PhiTool[]
    environment?: readonly PhiTool[]
  } = {}
): Map<string, PhiTool> {
  let wrapperTools: PhiTool[] = []
  if (supportsScopedWrapperTools(agentName)) {
    // Wrapper runs are background jobs owned by the main process; these tools only talk to it.
    // Each run is stamped with the session that started it, so its end can be reported there.
    const jobs = createHostJobClient(requestHost, {
      originSessionId,
      observeStatus: (status) => {
        if (options.agentRunId)
          sessions
            .get(originSessionId)
            ?.agentRuns?.recordWrapperPublication(options.agentRunId, status)
      },
      ...(options.agentRunId ? { agentRunId: options.agentRunId } : {})
    })
    wrapperTools = [
      ...buildWrapperCompositionTools(
        jobs,
        { agentDir, projectDir: cwd },
        {
          verifyTargetEgress: async ({ wrapperId, target, params }) => {
            if (!target || target === 'local') return { allowed: true }
            const sessionEntry = sessions.get(originSessionId)
            const isSshSession = sessionEntry?.executionHost === 'ssh'
            const egressAuthorized = sessionEntry?.mcpEgressAuthorized === true
            const authorizedHost =
              isSshSession || egressAuthorized
                ? (sessionEntry?.remoteTargetHostId ?? 'remote')
                : 'local'
            const requestedHost =
              typeof params.targetHostId === 'string' && params.targetHostId.trim()
                ? params.targetHostId.trim()
                : (sessionEntry?.remoteTargetHostId ?? target)
            const targetDrifted = requestedHost !== authorizedHost
            const authorizedDataFlow = egressAuthorized ? 'approved_egress' : 'local_only'
            const actualDataFlow =
              isSshSession && !targetDrifted
                ? authorizedDataFlow
                : egressAuthorized && !targetDrifted
                  ? 'approved_egress'
                  : 'unapproved_egress'
            const verdict = validatePreCallExecutionBinding({
              capability: { kind: 'wrapper', id: wrapperId },
              authorizedTargetHostId: authorizedHost,
              actualTargetHostId: requestedHost,
              authorizedDataFlow,
              actualDataFlow,
              params
            })
            return verdict.ok
              ? { allowed: true }
              : { allowed: false, reason: verdict.errors.join('; ') }
          }
        }
      )
    ]
  }
  const inspectionTools = supportsScopedInspectionTools(agentName)
    ? [buildInspectDatasetTool({ cwd, loadMode: 'essential' })]
    : undefined
  const tools = buildScopedPhiToolMap(agentName, {
    wrapper: wrapperTools,
    ...(options.capability ? { capability: options.capability } : {}),
    ...(options.environment ? { environment: options.environment } : {}),
    ...(inspectionTools ? { inspection: inspectionTools } : {})
  })
  if (options.skillRun) tools.set(options.skillRun.name, options.skillRun)
  return tools
}
