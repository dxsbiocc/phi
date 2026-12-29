import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'

import { IPC } from '../../shared/ipcChannels'
import type { AgentUserInteractionResponse } from '../../shared/agentInteractionTypes'
import type {
  OlderKernelProbeRequest,
  OlderKernelProbeResult,
  OlderKernelTakeoverRequest,
  OlderKernelTakeoverResult
} from '../../shared/olderKernelWaitJobTypes'
import type { PromptImageInput } from '../../shared/promptImageTypes'
import type { PermissionMode } from '../agent/projects'
import {
  MAX_AGENT_STEER_LENGTH,
  recordAgentSteer,
  requestAgentRunControl
} from '../agent/agents/agent-run-control-request'
import {
  probeOlderKernelBuildLock,
  takeoverOlderKernelBuild
} from '../agent/engine/in-process-engine'
import { stopActivePrompt, type ActivePromptStopOptions } from '../agent/session/active-prompt-stop'
import { readPromptImage, validatePromptImages } from '../agent/session/prompt-images'
import type { PromptTargetInput } from '../agent/session/prompt-target-control'
import type {
  OpenSubagentTranscriptResult,
  SubagentTranscriptListener
} from '../agent/session/subagent-transcript-store'

interface PromptRunInput {
  sessionKey: string
  snapshot: {
    path: string | undefined
    cwd: string
    permissionMode: PermissionMode
  }
  text: string
  images?: PromptImageInput[]
  promptTarget: PromptTargetInput | null
  planMode?: boolean
  planExecute?: boolean
}

export interface AgentIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  state: {
    getCurrentSessionKey: () => string
    getCurrentSessionPath: () => string | undefined
    getCurrentCwd: () => string
    getCurrentPermissionMode: () => PermissionMode
    resolveSessionKeyAlias: (key: string) => string
    runtimeSessionPath: (path: string | undefined) => string | undefined
  }
  prompt: {
    parseTarget: (input: unknown) => PromptTargetInput | null
    alignCurrentSessionToTarget: (input: unknown) => Promise<{
      sessionKey: string
      path: string | undefined
      cwd: string
      permissionMode: PermissionMode
    } | void>
    submit: (input: PromptRunInput) => Promise<unknown>
  }
  stop: Omit<ActivePromptStopOptions, 'getCurrentSessionKey'>
  agentRuns: {
    control: Parameters<typeof requestAgentRunControl>[0]
    persistence: Parameters<typeof recordAgentSteer>[0]
  }
  olderKernel?: {
    takeover: (request: OlderKernelTakeoverRequest) => Promise<OlderKernelTakeoverResult>
    probe: (request: OlderKernelProbeRequest) => Promise<OlderKernelProbeResult>
  }
}

export interface AgentInteractionIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  requireMainWindowRenderer: (event: IpcMainInvokeEvent) => BrowserWindow
  resolveAgentUserInteraction: (
    requestId: string,
    response: AgentUserInteractionResponse,
    cancelled: boolean,
    webContentsId: number
  ) => void
}

export interface SubagentTranscriptIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  store: {
    openTranscript: (
      parentSessionId: string,
      childRunKey: string,
      listener: SubagentTranscriptListener
    ) => OpenSubagentTranscriptResult
  }
}

export function registerAgentPromptIpc(options: AgentIpcOptions): void {
  const ipcMain = options.ipcMain

  ipcMain.handle(IPC.agent.prompt, async (_, text: string, targetInput?: unknown) => {
    const normalizedText = typeof text === 'string' ? text.trim() : ''
    const images = validatePromptImages(
      targetInput && typeof targetInput === 'object'
        ? (targetInput as Record<string, unknown>).images
        : undefined
    )
    if (!normalizedText && images.length === 0) return null
    const promptTarget = options.prompt.parseTarget(targetInput)
    const aligned =
      targetInput !== undefined
        ? await options.prompt.alignCurrentSessionToTarget(targetInput)
        : undefined

    const sessionKey = aligned
      ? options.state.resolveSessionKeyAlias(aligned.sessionKey)
      : options.state.resolveSessionKeyAlias(options.state.getCurrentSessionKey())
    const snapshotPath = aligned ? aligned.path : options.state.getCurrentSessionPath()
    const snapshotCwd = aligned ? aligned.cwd : options.state.getCurrentCwd()
    const snapshotPermissionMode = aligned
      ? aligned.permissionMode
      : options.state.getCurrentPermissionMode()

    return options.prompt.submit({
      sessionKey,
      snapshot: {
        path: options.state.runtimeSessionPath(snapshotPath),
        cwd: snapshotCwd,
        permissionMode: snapshotPermissionMode
      },
      text: normalizedText,
      images,
      promptTarget,
      planMode: promptTarget?.planMode === true && promptTarget.planExecute !== true,
      planExecute: promptTarget?.planExecute === true
    })
  })

  ipcMain.handle(IPC.agent.readPromptImage, async (_, ref: unknown) => readPromptImage(ref))
}

export function registerAgentRunControlIpc(options: AgentIpcOptions): void {
  const ipcMain = options.ipcMain

  ipcMain.handle(IPC.agent.stop, async () => {
    await stopActivePrompt({
      getCurrentSessionKey: options.state.getCurrentSessionKey,
      ...options.stop
    })
  })

  // A delegation card steers or stops the run it shows. The card knows which agent session
  // owns the run; the worker answers if the run is still there.
  ipcMain.handle(
    IPC.agent.steerRun,
    async (
      _,
      agentSessionId: unknown,
      agentRunId: unknown,
      message: unknown,
      toolCallId?: unknown
    ) => {
      const text = typeof message === 'string' ? message.trim() : ''
      if (!text) throw new Error('消息不能为空')
      if (text.length > MAX_AGENT_STEER_LENGTH) throw new Error('消息过长')
      await requestAgentRunControl(
        options.agentRuns.control,
        'agentRun.steer',
        agentSessionId,
        agentRunId,
        text
      )
      recordAgentSteer(options.agentRuns.persistence, agentSessionId, agentRunId, toolCallId, text)
    }
  )
  ipcMain.handle(IPC.agent.stopRun, async (_, agentSessionId: unknown, agentRunId: unknown) => {
    await requestAgentRunControl(
      options.agentRuns.control,
      'agentRun.stop',
      agentSessionId,
      agentRunId
    )
  })

  ipcMain.handle(IPC.agent.takeoverOlderKernel, async (_, raw: unknown) => {
    const request = parseOlderKernelTakeoverRequest(raw)
    return (options.olderKernel?.takeover ?? takeoverOlderKernelBuild)(request)
  })

  ipcMain.handle(IPC.agent.probeOlderKernelLock, async (_, raw: unknown) => {
    const request = parseOlderKernelProbeRequest(raw)
    return (options.olderKernel?.probe ?? probeOlderKernelBuildLock)(request)
  })
}

function parseOlderKernelProbeRequest(raw: unknown): OlderKernelProbeRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid older-kernel request')
  }
  const input = raw as Record<string, unknown>
  const phiSessionId =
    typeof input.phiSessionId === 'string' && input.phiSessionId.trim().length <= 256
      ? input.phiSessionId.trim()
      : ''
  const expectedPid =
    typeof input.expectedPid === 'number' &&
    Number.isSafeInteger(input.expectedPid) &&
    input.expectedPid >= 1 &&
    input.expectedPid <= 2_147_483_647
      ? input.expectedPid
      : 0
  const expectedStartedAt =
    typeof input.expectedStartedAt === 'string' && input.expectedStartedAt.trim().length <= 256
      ? input.expectedStartedAt.trim()
      : ''
  const kernelSessionId =
    typeof input.kernelSessionId === 'string' &&
    input.kernelSessionId.trim().length > 0 &&
    input.kernelSessionId.trim().length <= 256
      ? input.kernelSessionId.trim()
      : undefined
  if (!phiSessionId || !expectedPid || !expectedStartedAt) {
    throw new Error('Missing required older-kernel parameters')
  }
  return {
    phiSessionId,
    expectedPid,
    expectedStartedAt,
    ...(kernelSessionId ? { kernelSessionId } : {})
  }
}

function parseOlderKernelTakeoverRequest(raw: unknown): OlderKernelTakeoverRequest {
  const base = parseOlderKernelProbeRequest(raw)
  const force = (raw as Record<string, unknown>).force === true
  return force ? { ...base, force: true } : base
}

export function registerAgentInteractionIpc(options: AgentInteractionIpcOptions): void {
  const ipcMain = options.ipcMain
  ipcMain.handle(
    IPC.agent.interactionResponse,
    async (event, requestId: string, response, cancelled?: boolean) => {
      const window = options.requireMainWindowRenderer(event)
      options.resolveAgentUserInteraction(
        requestId,
        response,
        cancelled === true,
        window.webContents.id
      )
    }
  )
}

function subagentSubscriptionKey(parentSessionId: string, childRunKey: string): string {
  return `${parentSessionId}\0${childRunKey}`
}

export function registerSubagentTranscriptIpc(options: SubagentTranscriptIpcOptions): void {
  const ipcMain = options.ipcMain
  const subscriptionsByWebContents = new Map<number, Map<string, () => void>>()

  const cleanupWebContents = (webContentsId: number): void => {
    const subs = subscriptionsByWebContents.get(webContentsId)
    if (!subs) return
    subscriptionsByWebContents.delete(webContentsId)
    for (const unsubscribe of subs.values()) {
      try {
        unsubscribe()
      } catch {
        // Ignore cleanup errors for destroyed webContents.
      }
    }
  }

  ipcMain.handle(
    IPC.agent.openSubagentTranscript,
    async (event, parentSessionId: unknown, childRunKey: unknown) => {
      if (typeof parentSessionId !== 'string' || !parentSessionId) {
        throw new Error('Missing required parameter: parentSessionId')
      }
      if (typeof childRunKey !== 'string' || !childRunKey) {
        throw new Error('Missing required parameter: childRunKey')
      }

      const sender = event.sender
      const webContentsId = sender.id
      let subs = subscriptionsByWebContents.get(webContentsId)
      if (!subs) {
        subs = new Map()
        subscriptionsByWebContents.set(webContentsId, subs)
        const cleanup = (): void => cleanupWebContents(webContentsId)
        sender.once('destroyed', cleanup)
        sender.once('did-start-navigation', cleanup)
        sender.once('render-process-gone', cleanup)
      }

      const key = subagentSubscriptionKey(parentSessionId, childRunKey)
      const previous = subs.get(key)
      if (previous) {
        subs.delete(key)
        previous()
      }

      const result = options.store.openTranscript(parentSessionId, childRunKey, (subagentEvent) => {
        if (sender.isDestroyed()) {
          cleanupWebContents(webContentsId)
          return
        }
        sender.send(IPC.agent.subagentEvent, {
          parentSessionId,
          childRunKey,
          event: subagentEvent
        })
      })
      subs.set(key, result.unsubscribe)

      return {
        hasTranscript: result.hasTranscript,
        events: result.events,
        inFlightEvents: result.inFlightEvents,
        activeRun: result.activeRun
      }
    }
  )

  ipcMain.handle(
    IPC.agent.closeSubagentTranscript,
    async (event, parentSessionId: unknown, childRunKey: unknown) => {
      if (typeof parentSessionId !== 'string' || typeof childRunKey !== 'string') return
      const webContentsId = event.sender.id
      const subs = subscriptionsByWebContents.get(webContentsId)
      if (!subs) return
      const key = subagentSubscriptionKey(parentSessionId, childRunKey)
      const unsubscribe = subs.get(key)
      if (!unsubscribe) return
      subs.delete(key)
      unsubscribe()
    }
  )
}
