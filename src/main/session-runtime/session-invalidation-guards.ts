import { IPC } from '../../shared/ipcChannels'
import { discoverPhiAgents } from '../agent/agents/discovery'
import type {
  SessionResourceReloadInput,
  SessionResourceReloadOutcome
} from '../agent/engine/types'
import { getPersonaMarkdown } from '../agent/persona-manager'
import { findPhiSessionById } from '../agent/session/session-store'
import { cancelToolApprovals, hasPendingToolApprovals } from '../agent/tool-approval'
import {
  cancelAgentUserInteractions,
  hasPendingAgentUserInteractions
} from '../agent/user-interaction'

export interface SessionWaitScope {
  sessionId: string
  runId?: string
}

export interface InFlightSessionWorkProbeDeps {
  hasActivePromptRun(sessionKey: string): boolean
  hasActivePromptRunForPhi(phiSessionId: string): boolean
  hasActiveRunnerRun(phiSessionId: string): boolean
  hasManualCompaction(phiSessionId: string): boolean
  hasPendingBackgroundApproval(phiSessionId: string): boolean
  hasActiveShellJob?(phiSessionId: string): boolean
  hasActiveWrapperJob?(phiSessionId: string): boolean
  hasPendingWakeup?(phiSessionId: string): boolean
  hasActiveEngineAsyncWork?(
    sessionKey: string,
    phiSessionId: string | undefined
  ): Promise<boolean> | boolean
}

function hasDesktopInFlightWork(deps: InFlightSessionWorkProbeDeps, phiSessionId: string): boolean {
  return Boolean(
    deps.hasActiveRunnerRun(phiSessionId) ||
    deps.hasActivePromptRunForPhi(phiSessionId) ||
    deps.hasManualCompaction(phiSessionId) ||
    hasPendingToolApprovals(phiSessionId) ||
    hasPendingAgentUserInteractions(phiSessionId) ||
    deps.hasPendingBackgroundApproval(phiSessionId) ||
    deps.hasActiveShellJob?.(phiSessionId) ||
    deps.hasActiveWrapperJob?.(phiSessionId) ||
    deps.hasPendingWakeup?.(phiSessionId)
  )
}

export function createInFlightSessionWorkProbe(
  deps: InFlightSessionWorkProbeDeps
): (sessionKey: string, phiSessionId: string | undefined) => Promise<boolean> {
  return async (sessionKey, phiSessionId) => {
    if (deps.hasActivePromptRun(sessionKey)) return true
    if (phiSessionId && hasDesktopInFlightWork(deps, phiSessionId)) return true
    if (deps.hasActiveEngineAsyncWork) {
      return Boolean(await deps.hasActiveEngineAsyncWork(sessionKey, phiSessionId))
    }
    return false
  }
}

export interface SessionAsyncRuntimeCandidate {
  session?: {
    runtimeSessionId?: string
    hasPendingAsyncWork?: () => boolean
  }
}

export async function probeEngineAsyncWork(input: {
  phiSessionId: string | undefined
  resolvedResult: SessionAsyncRuntimeCandidate | undefined
  hasActiveAsyncWork?: (sessionId: string) => Promise<boolean> | undefined
}): Promise<boolean> {
  const session = input.resolvedResult?.session
  if (session?.hasPendingAsyncWork?.() === true) return true
  const candidates = new Set<string>()
  if (input.phiSessionId) candidates.add(input.phiSessionId)
  if (session?.runtimeSessionId) candidates.add(session.runtimeSessionId)
  if (!input.hasActiveAsyncWork || candidates.size === 0) return false
  for (const id of candidates) {
    if ((await input.hasActiveAsyncWork(id)) === true) return true
  }
  return false
}

export interface InPlaceResourceReloaderDeps {
  agentDir: string
  getBundledAgentsDir(): string
  resolveRuntimeSessionId(sessionKey: string): string | undefined
  getEngineSessions(): {
    reloadResourcesInPlace?(
      sessionId: string,
      input: SessionResourceReloadInput
    ): Promise<SessionResourceReloadOutcome>
  }
}

export function createInPlaceResourceReloader(
  deps: InPlaceResourceReloaderDeps
): (sessionKey: string, phiSessionId: string | undefined) => Promise<SessionResourceReloadOutcome> {
  return async (sessionKey, phiSessionId) => {
    const targetId = phiSessionId ?? deps.resolveRuntimeSessionId(sessionKey)
    const reload = deps.getEngineSessions().reloadResourcesInPlace
    if (!targetId || !reload) {
      return { appliedInPlace: false, requiresSessionRefresh: true }
    }
    const manifest = phiSessionId ? findPhiSessionById(phiSessionId) : null
    const input: SessionResourceReloadInput = {
      personaMarkdown: getPersonaMarkdown(),
      ...(manifest && !manifest.remoteRuntime && manifest.projectLocation?.kind !== 'ssh'
        ? {
            phiAgents: discoverPhiAgents({
              cwd: manifest.cwd,
              agentDir: deps.agentDir,
              bundledDir: deps.getBundledAgentsDir()
            }).agents
          }
        : {})
    }
    try {
      const result = await reload(targetId, input)
      return result ?? { appliedInPlace: false, requiresSessionRefresh: true }
    } catch {
      return { appliedInPlace: false, requiresSessionRefresh: true }
    }
  }
}

export interface SessionInvalidationControlsDeps extends InFlightSessionWorkProbeDeps {
  agentDir: string
  getBundledAgentsDir(): string
  resolveSessionCandidate(sessionKey: string): SessionAsyncRuntimeCandidate | undefined
  getEngineSessions(): {
    hasActiveAsyncWork?(sessionId: string): Promise<boolean>
    reloadResourcesInPlace?(
      sessionId: string,
      input: SessionResourceReloadInput
    ): Promise<SessionResourceReloadOutcome>
  }
  notifyResourcesChanged(): void
}

export function createSessionInvalidationControls(deps: SessionInvalidationControlsDeps): {
  hasInFlightWork: (sessionKey: string, phiSessionId: string | undefined) => Promise<boolean>
  hasSyncInFlightWork: (sessionKey: string, phiSessionId: string | undefined) => boolean
  hasActiveForegroundPrompt: (sessionKey: string, phiSessionId: string | undefined) => boolean
  reloadSessionResourcesInPlace: (
    sessionKey: string,
    phiSessionId: string | undefined
  ) => Promise<SessionResourceReloadOutcome>
  notifyPendingRefresh: (details: { inPlaceReloaded: boolean }) => void
} {
  const hasSyncInFlightWork = (sessionKey: string, phiSessionId: string | undefined): boolean => {
    if (deps.hasActivePromptRun(sessionKey)) return true
    if (phiSessionId && hasDesktopInFlightWork(deps, phiSessionId)) return true
    return deps.resolveSessionCandidate(sessionKey)?.session?.hasPendingAsyncWork?.() === true
  }
  const hasInFlightWork = createInFlightSessionWorkProbe({
    hasActivePromptRun: deps.hasActivePromptRun,
    hasActivePromptRunForPhi: deps.hasActivePromptRunForPhi,
    hasActiveRunnerRun: deps.hasActiveRunnerRun,
    hasManualCompaction: deps.hasManualCompaction,
    hasPendingBackgroundApproval: deps.hasPendingBackgroundApproval,
    hasActiveShellJob: deps.hasActiveShellJob,
    hasActiveWrapperJob: deps.hasActiveWrapperJob,
    hasPendingWakeup: deps.hasPendingWakeup,
    hasActiveEngineAsyncWork: (sessionKey, phiSessionId) =>
      probeEngineAsyncWork({
        phiSessionId,
        resolvedResult: deps.resolveSessionCandidate(sessionKey),
        hasActiveAsyncWork: (id) => deps.getEngineSessions().hasActiveAsyncWork?.(id)
      })
  })
  const reloadSessionResourcesInPlace = createInPlaceResourceReloader({
    agentDir: deps.agentDir,
    getBundledAgentsDir: deps.getBundledAgentsDir,
    resolveRuntimeSessionId: (key) => deps.resolveSessionCandidate(key)?.session?.runtimeSessionId,
    getEngineSessions: deps.getEngineSessions
  })
  return {
    hasInFlightWork,
    hasSyncInFlightWork,
    hasActiveForegroundPrompt: (sessionKey, phiSessionId) =>
      Boolean(
        deps.hasActivePromptRun(sessionKey) ||
        (phiSessionId &&
          (deps.hasActivePromptRunForPhi(phiSessionId) || deps.hasManualCompaction(phiSessionId)))
      ),
    reloadSessionResourcesInPlace,
    notifyPendingRefresh: ({ inPlaceReloaded }) => {
      if (inPlaceReloaded) deps.notifyResourcesChanged()
    }
  }
}

export function createSessionWaitCanceller(
  sendToAllWindows: (channel: string, ...args: unknown[]) => void
): (scope?: SessionWaitScope) => void {
  return (scope) => {
    const cancelledApprovals = cancelToolApprovals(scope) ?? []
    if (!scope) {
      sendToAllWindows(IPC.tool.approvalCancelled)
    } else {
      for (const request of cancelledApprovals) {
        sendToAllWindows(IPC.tool.approvalCancelled, request.requestId)
      }
    }
    const cancelledInteractions = cancelAgentUserInteractions(scope) ?? []
    if (!scope) {
      sendToAllWindows(IPC.agent.interactionCancelled)
    } else {
      for (const request of cancelledInteractions) {
        sendToAllWindows(IPC.agent.interactionCancelled, request.requestId)
      }
    }
  }
}
