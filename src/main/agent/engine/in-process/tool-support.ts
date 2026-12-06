import { randomUUID } from 'node:crypto'
import type { CreateAgentSessionResult } from '@oh-my-pi/pi-coding-agent'
import { buildInspectDatasetTool } from '../phi-extension'
import { PhiTool } from '../types'
import { BrowserTextVault } from '../../browser/browser-text-vault'
import {
  buildScopedPhiToolMap,
  supportsScopedInspectionTools,
  supportsScopedWrapperTools
} from '../../agents/tool-resolution'
import { ScriptToolDescriptor } from '../../content/skill-tool-types'
import { createHostJobClient } from '../../wrappers/composition/job-host-client'
import { buildWrapperCompositionTools } from '../../wrappers/composition/tools'
import { UnknownRecord, isRecord, stringValue } from './common'
import { requestHost, sendEvent } from './ipc'
import { serializeModel } from './runtime-context'
import { pendingToolApprovalScopes, pendingToolApprovals, sessions } from './state'

import { errorMessage } from '../../../../shared/errorCodes'
export function requestToolApproval(
  sessionId: string,
  event: UnknownRecord,
  agentRunId?: string,
  browserTextVault?: BrowserTextVault
): Promise<unknown> {
  const requestId = randomUUID()
  sendEvent(
    'toolApproval',
    {
      requestId,
      toolCallId: stringValue(event.toolCallId, requestId),
      toolName: stringValue(event.toolName),
      input:
        browserTextVault && stringValue(event.toolName) === 'browser'
          ? browserTextVault.approvalInput(stringValue(event.toolCallId), event.input)
          : isRecord(event.input)
            ? event.input
            : {},
      ...(agentRunId ? { agentRunId } : {}),
      ...(stringValue(event.outsideProject)
        ? { outsideProject: stringValue(event.outsideProject) }
        : {})
    },
    { sessionId }
  )
  return new Promise<unknown>((resolve) => {
    pendingToolApprovalScopes.set(requestId, {
      sessionId,
      ...(agentRunId ? { agentRunId } : {})
    })
    pendingToolApprovals.set(requestId, (result) => {
      pendingToolApprovalScopes.delete(requestId)
      resolve(result)
    })
  })
}

export function cancelPendingToolApprovals(scope: {
  sessionId: string
  agentRunId?: string
  reason: string
}): number {
  let cancelled = 0
  for (const [requestId, entry] of [...pendingToolApprovalScopes.entries()]) {
    if (entry.sessionId !== scope.sessionId) continue
    if (scope.agentRunId !== undefined && entry.agentRunId !== scope.agentRunId) continue
    pendingToolApprovalScopes.delete(requestId)
    const resolve = pendingToolApprovals.get(requestId)
    pendingToolApprovals.delete(requestId)
    if (!resolve) continue
    cancelled += 1
    resolve({ block: true, reason: scope.reason })
  }
  return cancelled
}

export function serializeSessionState(result: CreateAgentSessionResult): unknown {
  const session = result.session
  return {
    sessionFile: session.sessionFile,
    messages: session.messages,
    model: session.model ? serializeModel(session.model) : undefined,
    thinkingLevel: session.thinkingLevel,
    cwd: session.sessionManager.getCwd()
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
    if (Array.isArray(result.problems)) {
      for (const problem of result.problems) {
        if (typeof problem === 'string' && problem.length > 0) {
          process.stderr.write(`Phi skill tool: ${problem}\n`)
        }
      }
    }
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
    wrapperTools = [...buildWrapperCompositionTools(jobs, { agentDir, projectDir: cwd })]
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
