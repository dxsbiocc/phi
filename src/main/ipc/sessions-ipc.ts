import { dialog, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron'

import type {
  CurrentAutoCompactionSettings,
  ManualCompactionOutcome
} from '../../shared/contextUsageTypes'
import { IPC } from '../../shared/ipcChannels'
import type { ProjectLocation } from '../../shared/projectLocation'
import type { SessionDeleteResult } from '../../shared/sessionDeleteTypes'
import type { SessionHistoryPageRequest } from '../../shared/sessionHistoryTypes'
import { isRecord } from '../../shared/guards'
import { fieldsFromMode, modeFromFields, type WorkMode } from '../../shared/sessionMode'
import { writeAppLog } from '../agent/app-logger'
import { readAppSettings } from '../agent/app-settings'
import { getPhiEngine } from '../agent/engine/in-process-engine'
import { createWorkModeControl, type WorkModeActivity } from '../agent/plan/work-mode-control'
import type { PermissionMode } from '../agent/projects'
import { getProject } from '../agent/projects'
import { exportPhiSession } from '../agent/session/session-export'
import {
  deletesOnServer,
  prepareRemotePhiDeletion,
  RemoteSessionDeleteUnavailableError
} from '../agent/session/remote-session-delete'
import { readPhiTimelineMessages } from '../agent/session/phi-timeline-messages'
import { canPageSessionHistory, SessionHistoryPager } from '../agent/session/session-history-page'
import { validateSessionPermissionModeUpdate } from '../agent/session/permission-mode-control'
import {
  pushSessionToolPolicy,
  registerLivePermissionModeResolver,
  registerLiveSessionIdentityResolver
} from '../agent/session/session-policy-snapshot'
import {
  findPhiSessionById,
  findPhiSessionByRuntimePath,
  getMessagesPath,
  forkPhiSession,
  readSessionEvents,
  updateSessionManifest,
  type PhiSessionManifest
} from '../agent/session/session-store'
import { forkSourceBusy } from '../agent/session/fork-source-busy'
import { isLegacyRemoteSession } from '../agent/session/legacy-remote-session'
import {
  acknowledgeSession,
  deleteSession,
  listSessions,
  phiOnlySessionPath,
  phiSessionIdFromPath
} from '../agent/session/sessions'
import { getHomeActivity } from '../agent/session/home-activity'
import {
  isStaleSessionError,
  type SessionLifecycle,
  type SessionLifecycleRecord
} from '../agent/session/session-lifecycle'
import {
  type SessionTitleGenerator,
  type SessionTitleInput
} from '../agent/session/session-title-generation'
import type { CreateAgentSessionResult } from '../agent/runtime/runtime-adapter'
import { nativeUiCopy } from '../native-ui-copy'
import type { SessionPreferenceTable } from '../app-state/session-preferences'
import { registerSearchIpc } from './search-ipc'

interface CurrentSessionPayload {
  path: string | null
  phiSessionId?: string
  cwd: string
  displayCwd: string
  projectId?: string
  projectLocation?: ProjectLocation
  sessionGeneration: number
  permissionMode: PermissionMode
  workMode: WorkMode
}

interface SwitchResult {
  path: string | null
  cwd: string
  sessionGeneration: number
  permissionMode: PermissionMode
  workMode: WorkMode
}

function historyPageRequest(value: unknown): SessionHistoryPageRequest | null {
  if (
    !isRecord(value) ||
    typeof value.path !== 'string' ||
    typeof value.sessionGeneration !== 'number' ||
    !Number.isSafeInteger(value.sessionGeneration) ||
    typeof value.version !== 'string' ||
    typeof value.before !== 'string'
  )
    return null
  return {
    path: value.path,
    sessionGeneration: value.sessionGeneration,
    version: value.version,
    before: value.before
  }
}

export interface SessionsIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  state: {
    getCurrentSessionKey: () => string
    getCurrentSessionPath: () => string | undefined
    getCurrentCwd: () => string
    getCurrentPermissionMode: () => PermissionMode
    setCurrentPermissionMode: (permissionMode: PermissionMode) => void
    nextSessionSwitchRequest: () => number
    getSessionSwitchRequest: () => number
    sessionPermissionModes: SessionPreferenceTable<PermissionMode>
    loadedSkillNamesBySession: Pick<Map<string, unknown>, 'delete'>
  }
  reads: {
    getNoProjectTaskFolder: () => string
    getCurrentSessionPayload: () => CurrentSessionPayload
    getCurrentSessionPayloadWithMessages: () => Promise<unknown>
    getCurrentContextUsage: () => Promise<unknown>
  }
  compaction: {
    getSettings: (target: unknown) => Promise<CurrentAutoCompactionSettings>
    setSettings: (target: unknown, patch: unknown) => Promise<CurrentAutoCompactionSettings>
    compact: (target: unknown) => Promise<ManualCompactionOutcome>
  }
  workModeActivity: WorkModeActivity
  identity: {
    createSessionKey: (path: string | undefined, cwd: string) => string
    resolveSessionKeyAlias: (sessionKey: string) => string
    setPhiSessionIdForKey: (sessionKey: string, sessionId: string) => void
    getPhiSessionIdForKey: (sessionKey: string) => string | undefined
    findPhiManifestForSession: (
      sessionKey: string,
      path: string | undefined,
      cwd: string
    ) => PhiSessionManifest | null
    runtimeSessionPath: (path: string | undefined) => string | undefined
    originForRuntimeSession?: (
      runtimeSessionId: string
    ) => { sessionKey: string; cwd: string } | undefined
  }
  lifecycle: {
    createPhiManagedSession: (
      cwd: string,
      permissionMode: PermissionMode
    ) => { path: string; permissionMode: PermissionMode }
    disposeAndSwitchSession: (
      path: string | undefined,
      cwd?: string,
      permissionMode?: PermissionMode,
      options?: { notify?: boolean }
    ) => Promise<SwitchResult>
    openRuntimeSessionManager: (path: string) => Promise<{ getCwd(): string }>
    resolveSessionPermissionMode: (
      sessionKey: string,
      snapshot: { path: string; cwd: string }
    ) => PermissionMode
    getLifecycleForKey: (sessionKey: string) => SessionLifecycle<CreateAgentSessionResult>
    cleanupSessionRecord: (
      record: SessionLifecycleRecord<CreateAgentSessionResult> | null,
      options?: { cancelApprovals: boolean }
    ) => Promise<void>
    clearPendingInvalidation?: (phiSessionId: string) => void
    cancelPendingRunWaits?: (scope: { sessionId: string }) => void
    getAgentSession: (
      sessionKey: string,
      snapshot: { path: string; cwd: string; permissionMode: PermissionMode }
    ) => Promise<CreateAgentSessionResult>
    waitForSessionCleanup: (snapshot: {
      path: string | undefined
      cwd: string
      permissionMode: PermissionMode
    }) => Promise<void>
  }
  status: {
    runnerGetActiveRun: (sessionId: string) => unknown
    runnerGetQueuePosition?: (sessionId: string) => number | undefined
    activePromptEntries: () =>
      Array<[string, { phiSessionId: string; cancelled?: boolean; done?: Promise<unknown> }]>
    stopPromptRun: (sessionKey: string, run: unknown) => Promise<void>
    getSessionStatusPayload: (sessionKey: string, path: string | undefined, cwd: string) => object
    notifySessionChanged: () => void
  }
  remote: {
    scheduleRemoteProjectCheck: (sessionId: string, projectId: string) => void
    observeRemote: <T>(projectId: string, operation: () => Promise<T>) => Promise<T>
  }
  browser: {
    getRegistry: () => { disposeSession(sessionId: string): Promise<void> } | null
  }
  titles: {
    getGenerator: () => SessionTitleGenerator
    getGeneratorIfCreated: () => SessionTitleGenerator | null
    context: (path: string) => Omit<SessionTitleInput, 'sessionPath'> & {
      manifest: PhiSessionManifest
      firstUserMessage: string
    }
    manualRequests: Pick<Set<string>, 'add' | 'delete'>
    enqueueWrite: <T>(path: string, write: () => Promise<T>) => Promise<T>
    renameConversation: (path: string, name: string, source: 'user' | 'auto') => Promise<unknown>
  }
  windows: {
    getActiveWindow: () => BrowserWindow | null
    requireMainWindowRenderer: (event: IpcMainInvokeEvent) => BrowserWindow
  }
}

/* eslint-disable complexity, max-lines-per-function -- Preserves the contiguous session handlers verbatim. */
export function registerSessionsIpc(options: SessionsIpcOptions): void {
  const ipcMain = options.ipcMain
  const state = options.state
  const reads = options.reads
  const identity = options.identity
  const lifecycle = options.lifecycle
  const status = options.status
  const getActiveWindow = options.windows.getActiveWindow
  const historyPager = new SessionHistoryPager()
  registerSearchIpc({ ipcMain, getCurrentCwd: state.getCurrentCwd })
  registerLiveSessionIdentityResolver((logicalSessionId) => {
    const origin = identity.originForRuntimeSession?.(logicalSessionId)
    if (!origin?.sessionKey) return undefined
    const canonicalKey = identity.resolveSessionKeyAlias(origin.sessionKey)
    const phiSessionId =
      identity.getPhiSessionIdForKey(canonicalKey) ??
      (canonicalKey.startsWith('path:')
        ? (phiSessionIdFromPath(canonicalKey.slice('path:'.length)) ?? undefined)
        : undefined)
    return {
      sessionKey: canonicalKey,
      ...(phiSessionId ? { phiSessionId } : {})
    }
  })
  registerLivePermissionModeResolver(({ logicalSessionId, phiSessionId, cwd }) => {
    if (phiSessionId) {
      const phiKey = identity.createSessionKey(phiOnlySessionPath(phiSessionId), cwd)
      const byPhi = state.sessionPermissionModes.get(identity.resolveSessionKeyAlias(phiKey))
      if (byPhi) return byPhi
    }
    const origin = identity.originForRuntimeSession?.(logicalSessionId)
    if (origin?.sessionKey) {
      const byOrigin = state.sessionPermissionModes.get(
        identity.resolveSessionKeyAlias(origin.sessionKey)
      )
      if (byOrigin) return byOrigin
    }
    if (!phiSessionId && !origin?.sessionKey && cwd === state.getCurrentCwd()) {
      const currentKey = identity.resolveSessionKeyAlias(state.getCurrentSessionKey())
      const currentHasPhiId = Boolean(
        identity.getPhiSessionIdForKey(currentKey) ||
        (currentKey.startsWith('path:') && phiSessionIdFromPath(currentKey.slice('path:'.length)))
      )
      if (!currentHasPhiId) {
        return state.sessionPermissionModes.get(currentKey) ?? state.getCurrentPermissionMode()
      }
    }
    return undefined
  })
  const workModeControl = createWorkModeControl({
    state,
    reads,
    identity,
    lifecycle,
    status,
    activity: options.workModeActivity,
    updateManifest: updateSessionManifest,
    pushSessionPolicy: (sessionId) => pushSessionToolPolicy(sessionId)
  })

  ipcMain.handle(IPC.sessions.list, async () =>
    listSessions(reads.getNoProjectTaskFolder(), {
      getQueuePosition: status.runnerGetQueuePosition
    })
  )
  ipcMain.handle(IPC.sessions.homeActivity, async () => getHomeActivity())
  ipcMain.handle(IPC.sessions.current, async () => reads.getCurrentSessionPayloadWithMessages())
  ipcMain.handle(IPC.sessions.historyPage, (event, value: unknown) => {
    options.windows.requireMainWindowRenderer(event)
    const request = historyPageRequest(value)
    if (!request) return null
    const sessionId = phiSessionIdFromPath(request.path)
    const current = reads.getCurrentSessionPayload()
    if (
      !sessionId ||
      current.phiSessionId !== sessionId ||
      current.path !== request.path ||
      current.sessionGeneration !== request.sessionGeneration
    )
      return null
    const manifest = findPhiSessionById(sessionId, { requireRegistryDirectory: true })
    if (!manifest || current.projectLocation?.kind === 'ssh') return null
    return historyPager.page(request, manifest, forkSourceBusy(manifest, status))
  })
  ipcMain.handle(IPC.sessions.contextUsage, async () => reads.getCurrentContextUsage())
  ipcMain.handle(IPC.sessions.autoCompactionSettings, async (_, target: unknown) =>
    options.compaction.getSettings(target)
  )
  ipcMain.handle(
    IPC.sessions.autoCompactionSettingsSet,
    async (_, target: unknown, patch: unknown) => options.compaction.setSettings(target, patch)
  )
  ipcMain.handle(IPC.sessions.compact, async (_, target: unknown) =>
    options.compaction.compact(target)
  )
  ipcMain.handle(IPC.sessions.updateMode, async (event, value: unknown, target: unknown) => {
    options.windows.requireMainWindowRenderer(event)
    return workModeControl.update(value, target)
  })
  ipcMain.handle(IPC.sessions.updateWorkMode, async (event, value: unknown, target: unknown) => {
    options.windows.requireMainWindowRenderer(event)
    return workModeControl.updateWorkMode(value, target)
  })
  ipcMain.handle(
    IPC.sessions.updatePermissionMode,
    async (event, value: unknown, target: unknown) => {
      options.windows.requireMainWindowRenderer(event)
      const permissionMode = validateSessionPermissionModeUpdate(
        value,
        target,
        reads.getCurrentSessionPayload()
      )
      state.setCurrentPermissionMode(permissionMode)
      state.sessionPermissionModes.set(
        identity.resolveSessionKeyAlias(state.getCurrentSessionKey()),
        permissionMode
      )
      const phiSessionId =
        identity.getPhiSessionIdForKey(state.getCurrentSessionKey()) ??
        (state.getCurrentSessionPath()
          ? identity.findPhiManifestForSession(
              state.getCurrentSessionKey(),
              state.getCurrentSessionPath(),
              state.getCurrentCwd()
            )?.sessionId
          : undefined)
      if (phiSessionId) {
        updateSessionManifest(phiSessionId, { permissionMode })
      }
      await pushSessionToolPolicy(
        phiSessionId ?? identity.resolveSessionKeyAlias(state.getCurrentSessionKey()),
        phiSessionId ? undefined : { cwd: state.getCurrentCwd() }
      ).catch((error) => {
        writeAppLog({
          level: 'warn',
          event: 'session_tool_policy_push_failed',
          ...(phiSessionId ? { sessionId: phiSessionId } : {}),
          metadata: { reason: error instanceof Error ? error.message : String(error) }
        })
      })
      status.notifySessionChanged()
      return reads.getCurrentSessionPayload()
    }
  )
  ipcMain.handle(IPC.sessions.create, async () => {
    const cwd = reads.getNoProjectTaskFolder()
    const session = lifecycle.createPhiManagedSession(cwd, 'auto')
    return lifecycle.disposeAndSwitchSession(session.path, cwd, session.permissionMode)
  })
  /** A remote kernel forks inside the source session, so that session must be attached first. */
  const attachForkSource = async (source: PhiSessionManifest): Promise<void> => {
    const path = phiOnlySessionPath(source.sessionId)
    const key = identity.createSessionKey(path, source.cwd)
    identity.setPhiSessionIdForKey(key, source.sessionId)
    await lifecycle.getAgentSession(key, {
      path,
      cwd: source.cwd,
      permissionMode: source.permissionMode
    })
  }
  ipcMain.handle(IPC.sessions.fork, async (_, sourceId: unknown, eventId: unknown) => {
    if (typeof sourceId !== 'string' || typeof eventId !== 'string') {
      throw new Error('无效的会话分叉请求')
    }
    const source = findPhiSessionById(sourceId)
    if (!source) throw new Error('来源会话不存在')
    if (forkSourceBusy(source, status)) throw new Error('请等待来源会话运行结束后再分叉')
    const events = readSessionEvents(sourceId)
    const userMessages = events.filter((event) => event.type === 'user_message')
    const selectedIndex = userMessages.findIndex((event) => event.eventId === eventId)
    if (selectedIndex < 0) throw new Error('分叉消息不存在')
    const remoteKernel = source.kernelRuntimeRef?.host.kind === 'ssh'
    if (remoteKernel) await attachForkSource(source)
    const result = await getPhiEngine().history.fork({
      path: source.runtimeSessionPath ?? phiOnlySessionPath(sourceId),
      cwd: source.cwd,
      userMessages: userMessages
        .slice(0, selectedIndex + 2)
        .map((event) => (typeof event.content === 'string' ? event.content : '')),
      selectedIndex
    })
    try {
      const fork = forkPhiSession(sourceId, eventId, result, events)
      status.notifySessionChanged()
      return { path: phiOnlySessionPath(fork.sessionId), phiSessionId: fork.sessionId }
    } catch (error) {
      await getPhiEngine()
        .history.discardFork?.(result)
        .catch(() => undefined)
      // A remote fork's journal lives on the server; only a local one can be removed here.
      if (!remoteKernel) deleteSession(result.path)
      throw error
    }
  })
  ipcMain.handle(IPC.sessions.switch, async (event, path: string, historyOptions?: unknown) => {
    const pageRequested = isRecord(historyOptions) && historyOptions.history === 'paged'
    if (pageRequested) options.windows.requireMainWindowRenderer(event)
    historyPager.clear()
    const request = state.nextSessionSwitchRequest()
    const phiOnlySessionId = phiSessionIdFromPath(path)
    if (phiOnlySessionId) {
      const manifest = findPhiSessionById(phiOnlySessionId)
      if (!manifest) return null
      const targetKey = identity.createSessionKey(path, manifest.cwd)
      identity.setPhiSessionIdForKey(targetKey, phiOnlySessionId)
      state.sessionPermissionModes.set(
        identity.resolveSessionKeyAlias(targetKey),
        manifest.permissionMode
      )
      const shouldBecomeCurrent = request === state.getSessionSwitchRequest()
      const target = shouldBecomeCurrent
        ? await lifecycle.disposeAndSwitchSession(path, manifest.cwd, manifest.permissionMode, {
            notify: false
          })
        : {
            path,
            cwd: manifest.cwd,
            sessionGeneration: lifecycle.getLifecycleForKey(targetKey).currentGeneration,
            permissionMode: manifest.permissionMode,
            workMode:
              manifest.workMode ??
              fieldsFromMode(modeFromFields({ permissionMode: manifest.permissionMode })).workMode
          }
      const isStillCurrent = shouldBecomeCurrent && request === state.getSessionSwitchRequest()
      if (isStillCurrent) {
        acknowledgeSession(path, manifest.cwd)
      }
      const project = manifest.projectId ? getProject(manifest.projectId) : undefined
      const projectLocation = manifest.projectLocation ?? project?.location
      const hasActivePromptRun = status
        .activePromptEntries()
        .some(([, run]) => run.phiSessionId === manifest.sessionId)
      if (
        isStillCurrent &&
        projectLocation?.kind === 'ssh' &&
        manifest.projectId &&
        !manifest.runtimeRef &&
        !hasActivePromptRun
      ) {
        options.remote.scheduleRemoteProjectCheck(manifest.sessionId, manifest.projectId)
      }
      let page: ReturnType<SessionHistoryPager['begin']> = null
      if (
        pageRequested &&
        shouldBecomeCurrent &&
        request === state.getSessionSwitchRequest() &&
        projectLocation?.kind !== 'ssh'
      ) {
        const latest = findPhiSessionById(phiOnlySessionId, { requireRegistryDirectory: true })
        const current = reads.getCurrentSessionPayload()
        if (
          latest &&
          canPageSessionHistory(latest) &&
          !forkSourceBusy(latest, status) &&
          current.path === path &&
          current.phiSessionId === phiOnlySessionId &&
          current.sessionGeneration === target.sessionGeneration
        ) {
          page = historyPager.begin(
            { path, sessionGeneration: target.sessionGeneration },
            latest,
            getMessagesPath(phiOnlySessionId)
          )
        }
      }
      return {
        path,
        phiSessionId: manifest.sessionId,
        cwd: target.cwd,
        displayCwd: projectLocation?.kind === 'ssh' ? projectLocation.remoteRoot : target.cwd,
        ...(manifest.projectId ? { projectId: manifest.projectId } : {}),
        ...(projectLocation ? { projectLocation } : {}),
        ...(isLegacyRemoteSession(manifest) ? { legacyRemoteSession: true } : {}),
        sessionGeneration: target.sessionGeneration,
        permissionMode: manifest.permissionMode,
        workMode:
          manifest.workMode ??
          fieldsFromMode(modeFromFields({ permissionMode: manifest.permissionMode })).workMode,
        ...status.getSessionStatusPayload(targetKey, path, target.cwd),
        ...(page ?? { messages: readPhiTimelineMessages(null, target.cwd, phiOnlySessionId) })
      }
    }

    // The session file already knows its own cwd (a project session was created with
    // that project's folder as cwd) — read it so switching to it also restores the
    // right permission mode, regardless of which sidebar section it was opened from.
    const cwd = (await lifecycle.openRuntimeSessionManager(path)).getCwd()
    const targetKey = identity.createSessionKey(path, cwd)
    const permissionMode = lifecycle.resolveSessionPermissionMode(targetKey, { path, cwd })
    state.sessionPermissionModes.set(identity.resolveSessionKeyAlias(targetKey), permissionMode)
    const shouldBecomeCurrent = request === state.getSessionSwitchRequest()
    const target = shouldBecomeCurrent
      ? await lifecycle.disposeAndSwitchSession(path, cwd, permissionMode, { notify: false })
      : {
          path,
          cwd,
          sessionGeneration: lifecycle.getLifecycleForKey(identity.createSessionKey(path, cwd))
            .currentGeneration,
          permissionMode,
          workMode: fieldsFromMode(modeFromFields({ permissionMode })).workMode
        }
    const targetLifecycle = lifecycle.getLifecycleForKey(targetKey)
    const targetSnapshot = { path, cwd, permissionMode }
    let session: CreateAgentSessionResult['session']
    try {
      const result = await lifecycle.getAgentSession(targetKey, targetSnapshot)
      session = result.session
    } catch (error) {
      if (
        isStaleSessionError(error) ||
        !targetLifecycle.isCurrentGeneration(target.sessionGeneration)
      ) {
        return null
      }
      throw error
    }
    if (!targetLifecycle.isCurrentGeneration(target.sessionGeneration)) {
      return null
    }
    if (shouldBecomeCurrent && request === state.getSessionSwitchRequest() && target.path) {
      acknowledgeSession(target.path, target.cwd)
    }
    const sessionPath = session.sessionFile ?? path
    const phiSessionId = identity.getPhiSessionIdForKey(targetKey)
    const linkedManifest = phiSessionId
      ? findPhiSessionById(phiSessionId)
      : findPhiSessionByRuntimePath(sessionPath, target.cwd)
    const project = linkedManifest?.projectId ? getProject(linkedManifest.projectId) : undefined
    const projectLocation = linkedManifest?.projectLocation ?? project?.location
    return {
      path: phiSessionId ? phiOnlySessionPath(phiSessionId) : sessionPath,
      ...(phiSessionId ? { phiSessionId } : {}),
      cwd: target.cwd,
      displayCwd: projectLocation?.kind === 'ssh' ? projectLocation.remoteRoot : target.cwd,
      ...(linkedManifest?.projectId ? { projectId: linkedManifest.projectId } : {}),
      ...(projectLocation ? { projectLocation } : {}),
      ...(isLegacyRemoteSession(linkedManifest) ? { legacyRemoteSession: true } : {}),
      sessionGeneration: target.sessionGeneration,
      permissionMode,
      workMode:
        linkedManifest?.workMode ?? fieldsFromMode(modeFromFields({ permissionMode })).workMode,
      ...status.getSessionStatusPayload(targetKey, sessionPath, target.cwd),
      messages: [
        ...session.messages,
        ...readPhiTimelineMessages(
          sessionPath,
          target.cwd,
          identity.getPhiSessionIdForKey(targetKey)
        )
      ]
    }
  })
  ipcMain.handle(IPC.sessions.acknowledge, async (_, path: string) => {
    const phiOnlySessionId = phiSessionIdFromPath(path)
    const cwd = phiOnlySessionId
      ? (findPhiSessionById(phiOnlySessionId)?.cwd ?? state.getCurrentCwd())
      : (await lifecycle.openRuntimeSessionManager(path)).getCwd()
    return acknowledgeSession(path, cwd)
  })
  ipcMain.handle(
    IPC.sessions.delete,
    async (
      _,
      path: string,
      confirmed?: true
    ): Promise<SessionDeleteResult<CurrentSessionPayload>> => {
      const deletionCwd = state.getCurrentCwd()
      const phiSessionId = phiSessionIdFromPath(path)
      const manifest = phiSessionId
        ? findPhiSessionById(phiSessionId)
        : findPhiSessionByRuntimePath(path, deletionCwd)
      // Reject legacy one-argument calls from stale menus before touching remote history.
      if (
        (manifest?.projectLocation?.kind === 'ssh' || (manifest && deletesOnServer(manifest))) &&
        confirmed !== true
      )
        return { status: 'confirmation-required' }
      if (manifest && deletesOnServer(manifest) && !phiSessionId)
        throw new Error('远程会话必须使用 Phi 会话标识删除')
      let remoteDeletion: Awaited<ReturnType<typeof prepareRemotePhiDeletion>> | undefined
      try {
        remoteDeletion =
          phiSessionId && manifest && deletesOnServer(manifest)
            ? await prepareRemotePhiDeletion(phiSessionId)
            : undefined
      } catch (error) {
        if (error instanceof RemoteSessionDeleteUnavailableError)
          return { status: 'connection-required' }
        throw error
      }
      const wasCurrent = state.getCurrentSessionPath() === path
      let disposedCurrent = false
      try {
        options.titles.getGeneratorIfCreated()?.cancel(path)
        const activeEntry = status
          .activePromptEntries()
          .find(([, run]) => run.phiSessionId === manifest?.sessionId)
        const activeRunnerRun = manifest?.sessionId
          ? (status.runnerGetActiveRun(manifest.sessionId) as
              | { done?: Promise<unknown> }
              | undefined)
          : undefined
        if (activeEntry) {
          await status.stopPromptRun(activeEntry[0], activeEntry[1])
          if (activeEntry[1].done) {
            await activeEntry[1].done.catch(() => undefined)
          }
        }
        if (activeRunnerRun?.done) {
          await activeRunnerRun.done.catch(() => undefined)
        }
        if (manifest?.sessionId) {
          lifecycle.cancelPendingRunWaits?.({ sessionId: manifest.sessionId })
        }
        const currentCwdBeforeSwitch = state.getCurrentCwd()
        if (state.getCurrentSessionPath() === path) {
          await lifecycle.disposeAndSwitchSession(undefined)
          disposedCurrent = true
        }
        const cleanupCwd = manifest?.cwd ?? (disposedCurrent ? currentCwdBeforeSwitch : undefined)
        if (cleanupCwd !== undefined) {
          const key = identity.resolveSessionKeyAlias(identity.createSessionKey(path, cleanupCwd))
          const record = lifecycle.getLifecycleForKey(key).advance()
          await lifecycle.cleanupSessionRecord(record, { cancelApprovals: true })
        }
        // Let an aborted run finish persisting before unlinking its history; otherwise
        // the final SDK write can recreate a conversation the user just deleted.
        await lifecycle.waitForSessionCleanup({
          path: manifest?.runtimeSessionPath ?? identity.runtimeSessionPath(path),
          cwd: cleanupCwd ?? state.getCurrentCwd(),
          permissionMode: state.getCurrentPermissionMode()
        })
        if (manifest?.sessionId && options.browser.getRegistry()) {
          try {
            await options.browser.getRegistry()!.disposeSession(manifest.sessionId)
          } catch {
            writeAppLog({ level: 'error', event: 'browser_session_cleanup_failed' })
          }
        }
        // Jupyter belongs to the project and stays alive until an explicit stop or app exit.
        // Session-private drafts and their registries are deleted here; Save As copies are project
        // files and intentionally remain outside this tree. Draft garbage collection is out of scope.
        if (remoteDeletion) await remoteDeletion.delete()
        else {
          deleteSession(path)
        }
        if (manifest) {
          state.loadedSkillNamesBySession.delete(manifest.sessionId)
          lifecycle.clearPendingInvalidation?.(manifest.sessionId)
        }
        return disposedCurrent
          ? { status: 'deleted', currentSession: reads.getCurrentSessionPayload() }
          : { status: 'deleted' }
      } catch (error) {
        if (
          remoteDeletion &&
          wasCurrent &&
          manifest &&
          !state.getCurrentSessionPath() &&
          findPhiSessionById(manifest.sessionId)
        ) {
          await lifecycle
            .disposeAndSwitchSession(path, manifest.cwd, manifest.permissionMode)
            .catch(() => undefined)
        }
        if (error instanceof RemoteSessionDeleteUnavailableError)
          return { status: 'connection-required' }
        throw error
      } finally {
        try {
          await remoteDeletion?.close()
        } catch {
          writeAppLog({ level: 'error', event: 'remote_session_delete_connection_close_failed' })
        }
      }
    }
  )
  ipcMain.handle(IPC.sessions.generateTitle, async (event, path: unknown) => {
    options.windows.requireMainWindowRenderer(event)
    if (typeof path !== 'string' || !path || path.length > 8192) {
      throw new Error('对话路径无效')
    }
    const context = options.titles.context(path)
    if (status.runnerGetActiveRun(context.manifest.sessionId)) {
      throw new Error('请等待对话运行结束后再生成标题')
    }
    const title = await options.titles.getGenerator().generate({ sessionPath: path, ...context })
    if (!title) throw new Error('暂时无法生成标题，请稍后重试，并检查当前模型是否可用')
    return title
  })
  ipcMain.handle(IPC.sessions.rename, async (_, path: string, name: string) => {
    const trimmedName = name.trim()
    if (!trimmedName) return

    options.titles.manualRequests.add(path)
    options.titles.getGeneratorIfCreated()?.cancel(path)
    try {
      await options.titles.enqueueWrite(path, () =>
        options.titles.renameConversation(path, trimmedName, 'user')
      )
    } finally {
      options.titles.manualRequests.delete(path)
    }
  })
  ipcMain.handle(IPC.sessions.export, async (_, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('会话编号无效')
    const manifest = findPhiSessionById(sessionId)
    if (!manifest) throw new Error('会话不存在')
    if (status.runnerGetActiveRun(sessionId)) throw new Error('请等待会话运行结束后再导出')
    const window = getActiveWindow()
    const dialogCopy = nativeUiCopy(readAppSettings().uiLanguage)
    const options: Electron.OpenDialogOptions = {
      title: dialogCopy.exportChat,
      buttonLabel: dialogCopy.select,
      properties: ['openDirectory', 'createDirectory']
    }
    const choice = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (choice.canceled || !choice.filePaths[0]) return null
    const result = await exportPhiSession(sessionId, choice.filePaths[0])
    writeAppLog({
      event: 'session_exported',
      sessionId,
      metadata: { fileCount: result.fileCount, bytes: result.bytes }
    })
    return result
  })
}
/* eslint-enable complexity, max-lines-per-function */
