import { IPC } from '../shared/ipcChannels'
import { browserPresentationSessionId } from '../shared/browserSessionScope'
import { registerRuntimeSessionOrigin } from './agent/session/runtime-origin-store'
import { loadFreshDevRenderer } from './dev-renderer'
import type { AgentRunFinishedEvent } from '../shared/agentRunNotice'
import { selectionThinking } from './agent/engine/rpc/runtime-selection-control'
import { isPhiEventType, isPhiMessageUpdateSummary } from './agent/engine/events'
import type { WrapperRunFinishedEvent } from '../shared/wrapperRunNotice'
import { shouldBlockHtmlReportNavigation } from '../shared/htmlReportPreview'
import {
  installNotebookOutputProtocol,
  registerNotebookOutputScheme
} from './agent/notebook/notebook-output-protocol'
import type { WrapperRun } from '../shared/wrapperTypes'
import './agent-env'
import { createMainWindowStartup } from './window-startup'
import { migrateStartupPluginEnablement as migratePluginEnablement } from './startup-plugin-enablement'
import { warmOfficialRegistryCachesInBackground } from './agent/packages/startup-registry-warmup'
import { registerWorkspaceFileIpc } from './workspace-file-ipc'
import { registerAnalysisIpc } from './ipc/analysis-ipc'
import { registerGithubSourceIpc } from './ipc/github-sources-ipc'
import { closeTeamPackDesktop, startTeamPackDesktop } from './team-pack-desktop'
import { registerPackageCatalogIpc, registerPackageOperationsIpc } from './ipc/packages-ipc'
import { registerPhiPluginIpc } from './ipc/phi-plugins-ipc'
import { registerSkillsIpc } from './ipc/skills-ipc'
import { registerMcpIpc, type PendingCustomMcpAuthorization } from './ipc/mcp-ipc'
import { registerEnvironmentBuildsIpc } from './ipc/environment-builds-ipc'
import { registerPluginInstallJobsIpc } from './ipc/plugin-install-jobs-ipc'
import { registerJobsIpc } from './ipc/jobs-ipc'
import {
  registerWrapperInputUploadIpc,
  registerWrapperPlanIpc,
  registerWrapperRunIpc
} from './ipc/wrappers-ipc'
import { registerWrapperResultsIpc, type WrapperResultDownloads } from './ipc/wrapper-results-ipc'
import {
  registerRemoteProjectUploadControlIpc,
  registerRemoteProjectUploadListIpc,
  registerRemoteProjectUploadPreparationIpc
} from './ipc/remote-project-uploads-ipc'
import { registerRemoteWorkspaceIpc } from './ipc/remote-workspace-ipc'
import { registerRemoteIpc } from './ipc/remote-ipc'
import { registerMemoryIpc } from './ipc/memory-ipc'
import {
  registerAgentInteractionIpc,
  registerAgentPromptIpc,
  registerAgentRunControlIpc,
  registerSubagentTranscriptIpc,
  type AgentIpcOptions
} from './ipc/agent-ipc'
import { registerAgentsIpc } from './ipc/agents-ipc'
import { registerModelsIpc } from './ipc/models-ipc'
import { registerThinkingIpc } from './ipc/thinking-ipc'
import { registerToolIpc } from './ipc/tool-ipc'
import { registerSessionsIpc } from './ipc/sessions-ipc'
import { registerAllWindowAndFileIpc } from './ipc/window-file-ipc'
import {
  registerFileBrowsingIpc,
  registerFilePreviewIpc,
  type FilesIpcOptions
} from './ipc/files-ipc'
import { registerRemoteJupyterJobsIpc } from './ipc/remote-jupyter-jobs-ipc'
import { registerMoleculesIpc } from './ipc/molecules-ipc'
import { registerWorkspaceChangesIpc } from './ipc/workspace-changes-ipc'
import { registerAuthIpc } from './ipc/auth-ipc'
import { registerAppIpc } from './ipc/app-ipc'
import { registerSettingsIpc } from './ipc/settings-ipc'
import { registerEnvironmentIpc } from './ipc/environment-ipc'
import { registerManagedEnvironmentsIpc } from './ipc/managed-environments-ipc'
import { registerPersonaIpc } from './ipc/persona-ipc'
import {
  registerProjectsIpc,
  registerProjectsRemoteHostsIpc,
  registerProjectsSessionsIpc,
  type ProjectsIpcOptions
} from './ipc/projects-ipc'
import { nativeUiCopy } from './native-ui-copy'
import { createStartupSplashWindow, dismissStartupSplashWindow } from './startup-splash'
import { createMacMenuBar } from './menu-bar'
import {
  installApplicationMenu,
  type ApplicationMenuController
} from './application-menu'
import type { MenuBarAction } from '../shared/menuBarTypes'
import type { IpcMainInvokeEvent } from 'electron'
import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import {
  app,
  shell,
  BrowserWindow,
  WebContentsView,
  dialog,
  ipcMain,
  nativeImage,
  net,
  Notification,
  powerSaveBlocker
} from 'electron'
import {
  BrowserIpcCoordinator,
  routeBrowserAppShellWindowOpen,
  type BrowserIpcSession
} from './browser/browser-ipc'
import { FileSystemBrowserCheckpointStore } from './browser/browser-checkpoints'
import { browserPolicyContext } from './browser/browser-policy'
import { ElectronBrowserEngine } from './browser/electron-browser-engine'
import { BrowserWorkspaceRegistry } from './browser/browser-workspace-registry'
import type { BrowserActionApprovalPrompt } from './browser/browser-approval'
import {
  BrowserToolHostCoordinator,
  createBrowserChildDispatchControl
} from './agent/browser/browser-tool-host'
import { TerminalIpcCoordinator } from './terminal/terminal-ipc'
import { TerminalDraftService } from './terminal/terminal-command-draft'
import { buildTerminalDraftSessionFactory } from './terminal/terminal-draft-session'
import { TerminalManager } from './terminal/terminal-manager'
import { resolveTerminalWorkspace } from './terminal/terminal-workspace'
import { dirname, join, resolve } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { createAgentSession } from './agent/session/session-manager'
import type { ThinkingLevel } from './agent/runtime/model-thinking-levels'
import {
  alignCurrentSessionToPromptTarget,
  parsePromptTarget,
  type PromptTargetControlOptions
} from './agent/session/prompt-target-control'
import {
  getCurrentContextUsage,
  getCurrentSessionPayloadWithMessages,
  type CurrentContextUsageOptions,
  type CurrentSessionPayloadMessagesOptions
} from './agent/session/current-session-reads'
import {
  compactCurrentSession,
  getCurrentAutoCompactionSettings,
  setCurrentAutoCompactionSettings,
  type SessionCompactionControlOptions
} from './agent/session/session-compaction-control'
import {
  assistantErrorMessageFromEventSummary,
  extractAssistantMessageText,
  extractMessageText,
  lastAssistantMessageFrom,
  redactStructuredValue
} from './agent/session/message-text'
import { getAuthManager } from './agent/auth-manager'
import { getPersonaMarkdown } from './agent/persona-manager'
import { generatePersonaMarkdown as generatePersonaMarkdownForIpc } from './agent/persona-generation'
import {
  createSessionManager,
  phiOnlySessionPath,
  phiSessionIdFromPath,
  renameSession
} from './agent/session/sessions'
import {
  getProject,
  requireProject,
  getProjectByCwd,
  subscribeRemoteProjectConnection,
  type ModelSelection
} from './agent/projects'
import { getRemoteHostProfile, remoteConnectionConfigForProfile } from './agent/remote-hosts'
import { remoteMicromambaManifestVersion } from './agent/remote-micromamba-artifact'
import { readHostRemoteEnvironmentPaths } from './agent/remote-environment-store'
import {
  RemoteRuntimeController,
  controlRemoteRuntimeWorkspace
} from './agent/remote-runtime/controller'
import { createAppRemoteDesktopTools } from './agent/remote-runtime/app-remote-desktop-tools'
import { createRemoteRuntimeDispatchControl } from './agent/remote-runtime/remote-runtime-dispatch-control'
import { createProjectRuntimeRootContext } from './agent/remote-runtime/project-runtime-root-context'
import { createRemoteProjectContext } from './agent/remote-runtime/remote-project-context'
import {
  createRemoteProjectRequests,
  remoteRequestProjectId
} from './agent/remote-runtime/remote-project-requests'
import { createRemoteProjectSkills } from './agent/remote-runtime/remote-project-skills'
import { createSkippedMcpNotifier } from './agent/mcp/skipped-notice'
import { createDesktopMcpAdapter } from './agent/engine/rpc/desktop-mcp-adapter'
import { RemoteLibraryService } from './agent/engine/rpc/remote-library-service'
import { resolveRemoteBaseEnvironment } from './agent/remote-runtime/base-environment'
import {
  openRemoteRuntimeWorkspace,
  type RemoteRuntimeTarget
} from './agent/remote-runtime/workspace'
import { createCursorH2Bridge } from './agent/cursor-h2-bridge'
import { RemoteProjectConnectionTracker } from './agent/remote-project-connection'
import { RemoteProjectUploadService } from './agent/remote-project-upload'
import { remoteTransferHostKey } from './agent/transfer'
import { loadRemoteProjectInstructions } from './agent/remote-project-instructions'
import {
  resolveAuthorizedRemoteConnectionConfig,
  resolveRemoteWorkspaceHostBinding
} from './agent/remote-workspace-boundary'
import { RemoteProjectDownloadManager } from './agent/download/remote-project-download'
import {
  ensureRemoteProjectAnchor,
  isRemoteProjectAnchorPath,
  remoteProjectAnchorPath
} from './agent/remote-project-anchor'
import {
  requestToolApproval,
  requestRuntimeToolApproval,
  resolveToolApproval,
  showPendingApprovals
} from './agent/tool-approval'
import { createEnvironmentBuilds } from './agent/content/environment-builds'
import { buildEnvironment } from './agent/content/environment-refs'
import { bindAgentSession } from './agent/content/environment-gate'
import { createSkillHost } from './agent/content/skill-host'
import { loadRemoteProjectSkillCatalog } from './agent/content/remote-project-skill-service'
import { loadRemoteProjectMcpCatalog } from './agent/mcp/remote-project-mcp-service'
import { getRuntimeRoot } from './agent/envs/runtime'
import { createAppCapabilityWiring } from './agent/packages/app-capability-wiring'
import {
  confirmedEnvironmentBuild,
  environmentBuildQuestion
} from './agent/content/environment-build-prompt'
import { clearRemoteDiagnoseCache } from './agent/environment/remote-diagnose'
import {
  dispatchEnvironmentBuild,
  dispatchEnvironmentDiagnose,
  dispatchEnvironmentRequest,
  dispatchEnvironmentStorageConfigure
} from './agent/content/env-host-dispatch'
import { confirmedEnvironmentRequest } from './agent/content/env-request'
import { handleWslSetupRequest } from './agent/content/env-setup-wsl-tool'
import {
  resolveAgentUserInteraction,
  showPendingAgentUserInteractions,
  waitForAgentUserInteraction
} from './agent/user-interaction'
import { createAgentInteractionRequest } from './agent/host-requests/agent-interaction-request'
import { createMcpAuthPrompt } from './agent/host-requests/mcp-auth-prompt'
import { createMissingToolPrompt } from './agent/host-requests/missing-tool-prompt'
import { createMissingToolRuntime } from './agent/missing-tool-runtime'
import { createDesktopDeliverables } from './agent/host-requests/desktop-deliverables'
import { createDetachedHostRunResolver } from './agent/host-requests/detached-host-run'
import { createHostConfirmations } from './agent/host-requests/host-confirmations'
import { hasUnfinishedKernelPlan, wirePlanExecution } from './agent/plan/plan-execution-wiring'
import { registerDesktopPlanRunIpc } from './agent/plan/plan-ipc-wiring'
import type { WorkModeActivity } from './agent/plan/work-mode-control'
import {
  clearDesktopPlanSnapshot,
  saveDesktopPlanSnapshot
} from './agent/plan/persistence/desktop-plan-snapshot-cache'
import {
  createInMemoryRuntimeSessionManager,
  getBundledAgentsDir,
  openRuntimeSessionManager,
  type ModelRuntime,
  type RuntimeModel
} from './agent/runtime/runtime-adapter'
import {
  resolveRuntimeModelSelection,
  selectableRuntimeModels
} from './agent/runtime/runtime-model-selection'
import { loadedPlugins } from './agent/plugins/loader'
import { createPluginInstallJobs } from './agent/plugins/plugin-install-jobs'
import { createInstalledPluginNamespace } from './agent/plugins/installed-plugin-namespace'
import { migrateEnablementFromHistory } from './agent/enablement'
import { cleanupStalePackageStaging } from './agent/packages/installer'
import {
  createContentPackageRuntime,
  packageUpdateViews
} from './agent/packages/content-package-runtime'
import { scheduleStartupPackageUpdateCheck } from './agent/packages/startup-update-check'
import {
  listConnectorCatalog,
  mcpOAuthAuthorizationOrigin,
  readCustomRemoteMcpConnector
} from './agent/mcp-connectors'
import {
  apiKeyConnector,
  isFeaturedMcpApiKeyInstalled,
  readFeaturedMcpApiKey
} from './agent/mcp-key-credentials'
import { listGlobalMcpServers, listGlobalSkills, listSkills } from './agent/resources'
import { migrateLegacyCustomWrappers, startLegacyBundledCleanup } from './agent/wrappers/catalog'
import { resetWrapperCompositionCatalogCache } from './agent/wrappers/composition/discovery'
import { wrapperJobHostHandlers } from './agent/wrappers/composition/job-host-handlers'
import { resolveWrapperJobHostScope } from './agent/wrappers/composition/job-host-scope'
import { deliverWrapperRunFinished } from './agent/wrappers/composition/job-notify'
import { WrapperJobManager } from './agent/wrappers/composition/job-manager'
import { markInterruptedCompositionRuns } from './agent/wrappers/composition/run-record'
import { resolveProjectRemoteTarget } from './agent/wrappers/remote-connection-resolver'
import { reconcileRemoteWrapperRuns } from './agent/wrappers/executor-slurm-reconcile'
import { createWrapperResultReadControl } from './agent/wrappers/remote-result-read-control'
import {
  BackgroundAgentApprovalTracker,
  createBackgroundApprovalRunOriginResolver
} from './agent/agents/background-approval'
import { approvalDisplayCwd, pickApprovalEventMetadata } from './agent/session/approval-display-cwd'
import {
  createSessionCreationApprovalDependencies,
  createSessionCreationExtensionFactories,
  sharedDesktopMcpApprovalGate as mcpGate
} from './agent/session/session-creation-approvals'
import {
  ContinuationScheduler,
  continuationLimitNoticeEvent,
  continuationPrompt,
  createPlanRunContinuation,
  type ContinuationEvent,
  type ContinuationLimitReachedInfo
} from './agent/agents/run-continue'
import type {
  PlanRunFinishedEvent,
  PlanRunTimelineSnapshot,
  ResearchPlanPausedEvent
} from '../shared/planRunTypes'
import { createActivePlanContinuationGate } from './agent/plan/active-plan-continuation-gate'
import { sameResearchPause } from './agent/plan/research-plan-pause'
import { planRunTimelineSnapshot } from './agent/plan/plan-run-service'
import { createKernelPlanRunCompletion } from './agent/plan/kernel-plan-run-completion'
import { agentRunHostHandlers } from './agent/agents/run-host'
import { SubagentTranscriptStore } from './agent/session/subagent-transcript-store'
import { customMcpAuthUrl } from './agent/mcp/custom-auth-url'
import { agentRunCompletions } from './agent/plan/execution/agent-run-completions'
import { connectRemoteSshSession } from './agent/wrappers/remote-ssh-session'
import { onWrapperRunWritten, readWrapperRun } from './agent/wrappers/store'
import { createBackgroundJobOperations } from './agent/jobs/background-job-operations'
import { cleanupOldLogs, logAppStarted, writeAppLog } from './agent/app-logger'
import { logProjectConnectionState, logServerConnections } from './agent/connection-logging'
import {
  configureSystemUiLanguage,
  readAppSettings,
  readLastSelectedModel,
  writeLastSelectedModel
} from './agent/app-settings'
import { redactSensitiveText } from './agent/redaction'
import { listProjectNotebooks } from './agent/notebook/analysis-notebooks'
import { AnalysisNotebookFileWatcher } from './agent/notebook/analysis-notebook-watch'
import { getCustomToolPath } from './agent/environment'
import { createBackgroundEnvironment } from './agent/environment/background'
import { JupyterServerRegistry } from './agent/notebook/analysis-jupyter-server'
import { AnalysisNotebookExecutor } from './agent/notebook/analysis-jupyter-execution'
import { AnalysisNotebookSessionRegistry } from './agent/notebook/analysis-jupyter-sessions'
import { AnalysisNotebookToolExecutor } from './agent/notebook/notebook-tool-executor'
import { createAnalysisWorkspaceResolution } from './agent/notebook/analysis-workspace-resolution'
import { createNotebookServerReadiness } from './agent/notebook/notebook-server-readiness'
import { createRemoteNotebookRuntime } from './agent/notebook/remote-notebook-runtime'
import { AnalysisNotebookOperations } from './agent/notebook/analysis-notebook-operations'
import { AnalysisNotebookCodeGenerator } from './agent/notebook/analysis-notebook-code-generator'
import { NotebookToolHostRouter } from './agent/notebook/notebook-tool-host-router'
import { getPhiEngine, ownsRemoteRuntimeSession } from './agent/engine/in-process-engine'
import {
  installAppRemoteSessionRouting,
  createAppRemoteSessionManager
} from './agent/remote-session-routing'
import { RemoteJupyterStartJobs } from './agent/notebook/remote-jupyter-start-jobs'
import { normalizeProjectMemorySettings } from '../shared/projectMemoryTypes'
import { type SessionSnapshot } from './agent/session/session-lifecycle'
import { SessionRunnerRegistry } from './agent/session/session-runner-registry'
import {
  executePromptRun as executePromptRunWithDeps,
  type PromptRunExecutionDeps
} from './agent/session/prompt-run-execution'
import {
  createDesktopNotificationController,
  createDesktopNotificationPresenter
} from './desktop-notifications'
import {
  collectSessionTitleContext,
  hasSessionTitleTopic,
  SessionTitleGenerator
} from './agent/session/session-title-generation'
import { persistPromptImages } from './agent/session/prompt-images'
import {
  appendSessionEvent,
  createRunId,
  findPhiSessionById,
  findPhiSessionByRuntimePath,
  iterateSessionEvents,
  persistToolOutput,
  readSessionEvents,
  recoverInterruptedPhiSessions,
  updateSessionManifest,
  type PhiSessionManifest,
  type StoredSessionEvent
} from './agent/session/session-store'
import type { NotebookDocument } from '../shared/notebookDocument'
import { messageContentTitleText } from '../shared/sessionTitle'
import { createBeforeQuitHandler } from './app-quit'
import { createMainWindowRetention } from './main-window-retention'
import { createMainRuntimeContext } from './app-state/main-runtime-context'
import { createSessionKeyLinking } from './session-runtime/session-key-linking'
import { createSessionOrigins } from './session-runtime/session-origins'
import { createSessionResolution, rejectsRoutedChange } from './session-runtime/session-resolution'
import { createCurrentSessionPayload } from './session-runtime/current-session-payload'
import { createSessionSwitching } from './session-runtime/session-switching'
import {
  createMainPerfSnapshotRecorder,
  createSessionIdleReaper,
  wrapSessionSwitchWithIdleReaper
} from './session-runtime/session-idle-reaper'
import {
  createSessionInvalidationControls,
  createSessionWaitCanceller
} from './session-runtime/session-invalidation-guards'
import { createRemoteResourceReconciler } from './session-runtime/remote-resource-reconciler'
import { createSessionCleanup } from './session-runtime/session-cleanup'
import { createCreatedSessionEvents } from './session-runtime/created-session-events'
import { createAgentSessionCreation } from './session-runtime/agent-session-creation'
import { createSessionControlTarget } from './session-runtime/session-control-target'
import { createPromptRunStop } from './session-runtime/prompt-run-stop'
import { createPromptRunAdmission } from './session-runtime/prompt-run-admission'
import {
  createPromptRunStart,
  wrapTranscriptWithArtifactRecorder,
  type PromptRunContext,
  type PromptRunState as PromptRun
} from './session-runtime/prompt-run-start'
import { createPromptRunQueue } from './session-runtime/prompt-run-queue'
import icon from '../../build/icon.png?asset'

import { isRecord } from '../shared/guards'
import { errorMessage } from '../shared/errorCodes'
// Compatibility boundary: Electron derives userData and macOS "Phi Safe Storage" from this name.
const APP_NAME = 'Phi'
const APP_QUIT_CLEANUP_TIMEOUT_MS = 2_000
const APP_ID = 'cn.phiscience.phi'
const DEFAULT_WINDOW_WIDTH = 1280
const DEFAULT_WINDOW_HEIGHT = 820
const MIN_WINDOW_WIDTH = 860
const MIN_WINDOW_HEIGHT = 560
const appIcon = nativeImage.createFromPath(icon)

// Set by agent-env.ts before this module's own top-level code runs.
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR as string

app.setName(APP_NAME)

function applyDockIcon(): void {
  // Packaged macOS builds already carry build/icon.icns in Phi.app; overriding it at runtime
  // with a single-resolution PNG causes a visible swap on quit when NSApplication tears down.
  if (process.platform === 'darwin' && !app.isPackaged && !appIcon.isEmpty()) {
    try {
      app.dock?.setIcon(appIcon)
    } catch {
      // Dock may not be initialized before ready on some Electron builds; retried in prepareStartupInterface.
    }
  }
}

applyDockIcon()

const mainWindowStartups = new WeakMap<BrowserWindow, ReturnType<typeof createMainWindowStartup>>()
const mainWindowRetention = createMainWindowRetention(process.platform)

function showMainWindowFromMenuBar(): void {
  if (mainWindowRetention.isQuitting()) return
  const mainWindow = runtime.window.mainWindow
  if (!mainWindow || mainWindow.isDestroyed()) createWindow()
  const window = runtime.window.mainWindow
  if (!window || window.isDestroyed()) return
  const splash = runtime.window.startupSplashWindow
  if (splash && !splash.isDestroyed()) return
  mainWindowRetention.reveal(window)
}

let applicationMenu: ApplicationMenuController | null = null

function queueMenuBarAction(action: MenuBarAction): void {
  runtime.window.queueMenuBarAction(action)
  showMainWindowFromMenuBar()
  const window = runtime.window.mainWindow
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    window.webContents.send(IPC.menuBar.action)
  }
}

function hideMainWindowFromMenuBar(): void {
  mainWindowRetention.hide(runtime.window.mainWindow)
}

function requireMainWindowRenderer(event: IpcMainInvokeEvent): BrowserWindow {
  const window = runtime.window.mainWindow
  if (
    !window ||
    window.isDestroyed() ||
    event.sender !== window.webContents ||
    event.sender.isDestroyed() ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Window renderer is not authorized')
  }
  return window
}

function finishStartupSplash(window: BrowserWindow | null): void {
  const splash = runtime.window.takeStartupSplashWindow()
  // A startup/load callback can outlive the quit request. Never reveal or create a
  // window after the app has started quitting; just release the splash.
  if (mainWindowRetention.isQuitting()) {
    if (splash && !splash.isDestroyed()) splash.close()
    return
  }
  if (!window) {
    if (splash && !splash.isDestroyed()) splash.close()
    return
  }
  dismissStartupSplashWindow(splash, window, undefined, undefined, mainWindowRetention.isQuitting)
}

function sendMainWindowFullscreenState(window: BrowserWindow, fullscreen: boolean): void {
  if (
    runtime.window.mainWindow !== window ||
    window.isDestroyed() ||
    window.webContents.isDestroyed()
  ) {
    return
  }
  window.webContents.send(IPC.window.fullscreenChanged, fullscreen)
}
const browserCheckpointStore = new FileSystemBrowserCheckpointStore({ agentDir: AGENT_DIR })

function getBrowserWorkspaceRegistry(): BrowserWorkspaceRegistry {
  if (
    runtime.window.cleanupStarted ||
    runtime.workspaceServices.browserWorkspaceRegistryLifecycle !== 'idle'
  ) {
    throw new Error('Browser workspace is unavailable')
  }
  let registry = runtime.workspaceServices.browserWorkspaceRegistry
  if (!registry) {
    registry = new BrowserWorkspaceRegistry({
      engineFactory: () =>
        new ElectronBrowserEngine({
          WebContentsView,
          getOwningWindow: () => {
            const window = runtime.window.mainWindow
            return window && !window.isDestroyed() ? window : null
          },
          policyContext: browserPolicyContext()
        }),
      policyContext: browserPolicyContext(),
      checkpointStore: browserCheckpointStore,
      openExternal: (url) => shell.openExternal(url),
      approveAgentAction: requestBrowserActionApproval
    })
    runtime.workspaceServices.setBrowserWorkspaceRegistry(registry)
    const current = getCurrentSessionPayload()
    void registry.setActiveSession(browserPresentationSessionId(current.phiSessionId)).catch(() => {
      writeAppLog({ level: 'error', event: 'browser_presentation_transition_failed' })
    })
  }
  return registry
}

async function requestBrowserActionApproval(
  prompt: BrowserActionApprovalPrompt,
  signal: AbortSignal
): Promise<'approved' | 'denied' | 'cancelled'> {
  const run = promptRuns.findActiveRun(
    (candidate) =>
      candidate.phiSessionId === prompt.sessionId &&
      candidate.runId === prompt.runId &&
      !candidate.cancelled
  )
  if (!run) return 'cancelled'
  const manifest = findPhiSessionById(run.phiSessionId)
  if (!manifest || signal.aborted) return 'cancelled'
  const project = manifest.projectId ? getProject(manifest.projectId) : undefined
  return requestToolApproval({
    signal,
    getWindow: () => {
      const window = runtime.window.mainWindow
      return window && !window.isDestroyed() ? window : null
    },
    context: {
      sessionId: run.phiSessionId,
      sessionPath: phiOnlySessionPath(run.phiSessionId),
      sessionGeneration: run.sessionGeneration,
      runId: run.runId,
      cwd: approvalDisplayCwd(run.cwd, project?.location),
      ...(project?.name ? { projectName: project.name } : {})
    },
    toolCallId: prompt.toolCallId,
    browser: {
      origin: prompt.origin,
      action: prompt.action,
      consequence: prompt.consequence,
      reason: prompt.reason
    },
    onApprovalRequested: (request) => {
      runnerRegistry.markNeedsApproval(run.phiSessionId, request.requestId, {
        toolName: request.toolName,
        summary: request.summary
      })
    },
    onApprovalResolved: (request, approved) => {
      if (approved) runnerRegistry.markApprovalApproved(run.phiSessionId, request.requestId)
      else runnerRegistry.markApprovalDenied(run.phiSessionId, request.requestId)
    },
    onApprovalCancelled: (request) => {
      runnerRegistry.markApprovalCancelled(run.phiSessionId, request.requestId)
      sendToAllWindows(IPC.tool.approvalCancelled, request.requestId)
    }
  })
}

function cleanupBrowserWorkspaceRegistry(): Promise<void> {
  return runtime.workspaceServices.disposeBrowserWorkspaceRegistry(() => {
    writeAppLog({ level: 'error', event: 'browser_registry_cleanup_failed' })
  })
}

function getTerminalManager(): TerminalManager {
  if (runtime.window.cleanupStarted) throw new Error('Terminal manager is unavailable')
  let manager = runtime.workspaceServices.terminalManager
  if (!manager) {
    manager = new TerminalManager({
      resolveWorkspace: (ref) =>
        resolveTerminalWorkspace(ref, {
          getProject,
          noProjectTaskFolder: getNoProjectTaskFolder,
          realDirectory: (path) => realDirectoryPath(path),
          isRemoteAnchor: (path) => isRemoteProjectAnchorPath(path, AGENT_DIR),
          resolveRemoteWorkspaceHostBinding: (input, options) => {
            const binding = resolveRemoteWorkspaceHostBinding(input, {
              agentDir: AGENT_DIR
            })
            const authorized = resolveAuthorizedRemoteConnectionConfig(input, {
              agentDir: AGENT_DIR,
              userInitiated: options.userInitiated
            })
            return {
              hostAlias: binding.hostAlias,
              remoteRoot: binding.remoteRoot,
              connection: {
                ...authorized.connection,
                userInitiated: options.userInitiated
              }
            }
          }
        }),
      sink: (event) => {
        if (
          event.type === 'state' &&
          (event.snapshot.state === 'closing' ||
            event.snapshot.state === 'exited' ||
            event.snapshot.state === 'failed')
        ) {
          runtime.workspaceServices.terminalDraftService?.terminalClosed(event.snapshot.terminalId)
        }
        terminalIpcCoordinator.sendEvent(event)
      }
    })
    runtime.workspaceServices.setTerminalManager(manager)
  }
  return manager
}

function getTerminalDraftService(): TerminalDraftService {
  if (runtime.window.cleanupStarted) throw new Error('Terminal draft service is unavailable')
  let draftService = runtime.workspaceServices.terminalDraftService
  if (!draftService) {
    draftService = new TerminalDraftService({
      createSession: buildTerminalDraftSessionFactory({
        createAgentSession,
        createSessionManager: createInMemoryRuntimeSessionManager,
        resolveSession: async (context) => {
          const modelRuntime = await getAuthManager().getRuntime()
          const project = context.workspaceKey.startsWith('project:')
            ? getProject(context.workspaceKey.slice('project:'.length))
            : undefined
          const modelSelection = project?.defaultModel ?? sessionState.selectedModel
          const model = modelSelection
            ? resolveRuntimeModelSelection(modelRuntime, modelSelection)?.model
            : undefined
          return {
            modelRuntime,
            model,
            thinkingLevel: project?.defaultThinkingLevel ?? selectedThinkingLevel
          }
        }
      }),
      manager: getTerminalManager()
    })
    runtime.workspaceServices.setTerminalDraftService(draftService)
  }
  return draftService
}

function disposeTerminalManager(): Promise<void> {
  return runtime.workspaceServices.disposeTerminalServices(() => {
    writeAppLog({ level: 'error', event: 'terminal_cleanup_failed' })
  })
}

function browserSessionForPhiId(phiSessionId: string): BrowserIpcSession | undefined {
  const manifest = findPhiSessionById(phiSessionId)
  if (!manifest) return undefined
  const project = manifest.projectId ? getProject(manifest.projectId) : undefined
  const location = manifest.projectLocation ?? project?.location
  return {
    sessionId: phiSessionId,
    owner: location ? { kind: 'project', location } : { kind: 'ordinary' }
  }
}

const browserIpcCoordinator = new BrowserIpcCoordinator({
  getRegistry: getBrowserWorkspaceRegistry,
  getTrustedRenderer: () => {
    const window = runtime.window.mainWindow
    return window && !window.isDestroyed() ? window.webContents : null
  },
  resolveHumanSession: () => {
    const current = getCurrentSessionPayload()
    if (!current.phiSessionId) return undefined
    return {
      sessionId: current.phiSessionId,
      sessionGeneration: current.sessionGeneration,
      owner: current.projectLocation
        ? { kind: 'project', location: current.projectLocation }
        : { kind: 'ordinary' }
    }
  },
  resolveAgentSession: (originSessionId) => {
    const origin = sessionOrigins.resolveOriginSession(originSessionId)
    return origin ? browserSessionForPhiId(origin.phiSessionId) : undefined
  }
})
const terminalIpcCoordinator = new TerminalIpcCoordinator({
  getManager: getTerminalManager,
  getDraftService: getTerminalDraftService,
  getTrustedRenderer: () => {
    const window = runtime.window.mainWindow
    return window && !window.isDestroyed() ? window.webContents : null
  }
})

// The desktop uses Chromium networking so the operating system's proxy settings also
// apply to catalog metadata and package archives. The transport remains usable in Node/tests.
const officialRegistryFetch: typeof fetch = (input, init) =>
  net.fetch(input instanceof URL ? input.toString() : input, init)

const TOOL_OUTPUT_INLINE_LIMIT = 20000
const subagentTranscriptStore = new SubagentTranscriptStore({
  toolOutputInlineLimit: TOOL_OUTPUT_INLINE_LIMIT
})
function modelSelectionLabel(selection: ModelSelection): string {
  return `${selection.providerId}/${selection.modelId}`
}

type AgentSessionResult = Awaited<ReturnType<typeof createAgentSession>>
type AgentSessionInstance = AgentSessionResult['session']

function getNoProjectTaskFolder(): string {
  return readAppSettings(AGENT_DIR).noProjectTaskFolder
}

function realDirectoryPath(
  path: string,
  options: { create?: boolean; fallbackToResolved?: boolean } = {}
): string | null {
  try {
    if (options.create) {
      mkdirSync(path, { recursive: true })
    }
    const realPath = realpathSync(path)
    return statSync(realPath).isDirectory() ? realPath : null
  } catch {
    return options.fallbackToResolved ? resolve(path) : null
  }
}

// The session file currently active in the UI. undefined = a fresh, not-yet-persisted
// chat (nothing appended to it yet, so no file exists and it won't show in the sidebar
// until the first prompt). Distinct from invalidating the session object below: switching
// this is a user-visible "change conversation" action, while invalidation just rebuilds
// the in-memory AgentSession (e.g. after an auth/model/persona change) against whatever
// conversation was already active.
const initialFreshSessionCounter = 0
// Working directory for the active conversation. A plain "对话" (conversation) uses the
// user-configurable no-project task folder; a "项目" (project) uses its own folder and
// carries a permission mode gating bash/edit/write tool calls (see tool-approval.ts).
const initialSessionCwd = getNoProjectTaskFolder()
const initialSelectedModel = readLastSelectedModel()
// Default is deliberately 'high', not the SDK's own default of 'off': many models
// (e.g. DeepSeek V4 Pro) only enable reasoning output at 'high'/'max', and this app
// wants that reasoning visible in the UI out of the box rather than silently absent.
let selectedThinkingLevel: ThinkingLevel = 'high'
const runtime = createMainRuntimeContext<AgentSessionResult, PromptRun>({
  sessions: {
    getFreshSessionCounter: () => runtime.session.freshSessionCounter,
    phiOnlySessionPath
  },
  session: (sessions) => ({
    freshSessionCounter: initialFreshSessionCounter,
    cwd: initialSessionCwd,
    selectedModel: initialSelectedModel,
    sessionKey: sessions.keys.createKey(undefined, initialSessionCwd, initialFreshSessionCounter)
  })
})
const { session: sessionState, sessions: sessionRuntime } = runtime
const { keys: sessionKeys, lifecycles, preferences, runs: promptRuns } = sessionRuntime
const sessionResolution = createSessionResolution({
  promptRuns,
  sessionKeys,
  modelSelections: preferences.modelSelections,
  thinkingLevels: preferences.thinkingLevels,
  permissionModes: preferences.permissionModes,
  getSelectedModel: () => sessionState.selectedModel,
  getDefaultThinkingLevel: () => selectedThinkingLevel
})
const { projectRemoteRuntimeRoot } = createProjectRuntimeRootContext({ agentDir: AGENT_DIR })
const { currentRemoteAnalysisProject, isRemoteResourceScope, remoteSkillProjectContext } =
  createRemoteProjectContext({
    sessionState,
    sessionResolution,
    agentDir: AGENT_DIR
  })
const { listRemoteProjectSkills } = createRemoteProjectSkills({ remoteSkillProjectContext })
const { resolveAnalysisWorkspaceByCwd, isRemoteAnalysisCwd } = createAnalysisWorkspaceResolution({
  agentDir: AGENT_DIR,
  getCurrentSessionCwd: () => sessionState.cwd,
  currentRemoteAnalysisProject,
  getNoProjectTaskFolder,
  realDirectoryPath
})
const sessionOrigins = createSessionOrigins({
  sessionKeys,
  findActivePromptRunByRuntimeSessionId,
  getCurrentCwd: () => sessionState.cwd,
  requireProject,
  projectRemoteRuntimeRoot,
  agentDir: AGENT_DIR
})
const sessionKeyLinking = createSessionKeyLinking({
  sessionRuntime,
  sessionKeys,
  sessionState,
  sessionResolution
})
const loadedSkillNamesBySession = new Map<string, string[]>()
const resolveBackgroundAgentRunOrigin = createBackgroundApprovalRunOriginResolver({
  listRuns: () => getPhiEngine().agentRuns.list({}),
  resolveSession: sessionOrigins.resolveOriginSession
})
const backgroundAgentApprovals = new BackgroundAgentApprovalTracker({
  readManifest: findPhiSessionById,
  resolveRunOrigin: resolveBackgroundAgentRunOrigin,
  appendEvent: appendSessionEvent,
  updateManifest: updateSessionManifest,
  onEvent: (sessionId, event) => {
    sendRunEventToWindow({ source: 'phi', ...event, phiSessionId: sessionId })
    desktopNotifications.notifySessionEvent(sessionId, event)
  },
  onChange: notifySessionChanged
})
const runnerRegistry = new SessionRunnerRegistry({
  maxActiveRuns: readAppSettings(AGENT_DIR).maxConcurrentRuns,
  maxQueuedRuns: 32,
  onSessionEvent: (sessionId, event) => {
    broadcastSessionTimelineEvent(sessionId, event)
    desktopNotifications.notifySessionEvent(sessionId, event)
  },
  onRunSettled: (sessionId) => {
    backgroundAgentApprovals.afterParentRunSettled(sessionId)
    idleSessionReaper.scheduleSweep()
  }
})
const desktopNotifications = createDesktopNotificationController({
  isAppFocused: () => BrowserWindow.getFocusedWindow() !== null,
  getUiLanguage: () => readAppSettings().uiLanguage,
  findSession: (sessionId) => findPhiSessionById(sessionId),
  getProjectName: (projectId) => getProject(projectId)?.name,
  isSessionRunning: (sessionId) => runnerRegistry.getActiveRun(sessionId) !== null,
  hasPendingApproval: (sessionId) => backgroundAgentApprovals.hasPending(sessionId),
  hasPendingWakeup: (sessionId) => continuationScheduler.hasPendingForSession(sessionId),
  hasUnfinishedPlan: (sessionId) => activePlanContinuationGate.hasUnfinishedPlan(sessionId),
  showOsNotification: (notification) => showRunNotification(notification)
})
const detachedHostRuns = createDetachedHostRunResolver({
  findActivePromptRunByRuntimeSessionId,
  originFor: (id) => sessionKeys.originFor(id),
  phiSessionIdFor: (key) => sessionKeys.phiSessionIdFor(key),
  findPhiSessionById,
  currentGeneration: (key) => lifecycles.forKey(key).currentGeneration,
  isLiveRuntimeSession: (id) => getPhiEngine().sessions.has(id)
})
const handleAgentInteractionRequest = createAgentInteractionRequest({
  fields: { optionalStringField },
  runs: {
    findByRuntimeSessionId: findActivePromptRunByRuntimeSessionId,
    findDetachedByRuntimeSessionId: detachedHostRuns.findDetached
  },
  projects: {
    getById: (projectId) => getProject(projectId) ?? undefined,
    getByCwd: (cwd) => getProjectByCwd(cwd) ?? undefined
  },
  renderer: {
    getActiveWindow,
    waitForResponse: waitForAgentUserInteraction
  },
  state: {
    createId: createRunId,
    sessionPath: phiOnlySessionPath,
    markNeedsInput: (sessionId, interactionId, state) =>
      runnerRegistry.markNeedsInput(sessionId, interactionId, state),
    markInputCancelled: (sessionId, interactionId) =>
      runnerRegistry.markInputCancelled(sessionId, interactionId),
    markInputAnswered: (sessionId, interactionId) =>
      runnerRegistry.markInputAnswered(sessionId, interactionId),
    notifySessionChanged
  }
})
const promptForMissingTool = createMissingToolPrompt({ request: handleAgentInteractionRequest })
const promptForMcpAuth = createMcpAuthPrompt({ request: handleAgentInteractionRequest })

const desktopDeliverables = createDesktopDeliverables({
  agentDir: AGENT_DIR,
  optionalStringField,
  findRun: findActivePromptRunByRuntimeSessionId,
  connectHost: (request) => connectRemoteWorkspaceHost(request),
  broadcast: broadcastSessionTimelineEvent,
  sendPlanReceipt: (event) => sendToWindow(getActiveWindow(), IPC.agent.event, event)
})
const { handlePresentFilesRequest, presentScriptArtifacts } = desktopDeliverables
const {
  confirmEnvironmentBuild,
  confirmEnvironmentRequest,
  confirmAgentModuleInstallation,
  confirmExternalSkillSearch,
  approveRemoteJupyterStart,
  confirmHostToolApproval
} = createHostConfirmations({
  interactions: {
    request: handleAgentInteractionRequest,
    buildQuestion: environmentBuildQuestion,
    buildConfirmed: confirmedEnvironmentBuild,
    requestConfirmed: confirmedEnvironmentRequest
  },
  runs: {
    findByRuntimeSessionId: findActivePromptRunByRuntimeSessionId,
    findDetachedByRuntimeSessionId: detachedHostRuns.findDetached,
    sessionPath: phiOnlySessionPath
  },
  projects: {
    getById: (projectId) => getProject(projectId) ?? undefined,
    getByCwd: (cwd) => getProjectByCwd(cwd) ?? undefined
  },
  sessions: { findById: findPhiSessionById },
  approvals: {
    createId: createRunId,
    request: requestRuntimeToolApproval,
    getActiveWindow,
    markNeedsApproval: (sessionId, requestId, request) =>
      runnerRegistry.markNeedsApproval(sessionId, requestId, pickApprovalEventMetadata(request)),
    markApproved: (sessionId, requestId) =>
      runnerRegistry.markApprovalApproved(sessionId, requestId),
    markDenied: (sessionId, requestId) => runnerRegistry.markApprovalDenied(sessionId, requestId),
    markCancelled: (sessionId, requestId) =>
      runnerRegistry.markApprovalCancelled(sessionId, requestId),
    sendCancelled: (requestId) => sendToAllWindows(IPC.tool.approvalCancelled, requestId),
    notifySessionChanged,
    backgroundApprovals: backgroundAgentApprovals
  },
  capability: { assertCurrent: (context) => capabilityHost.assertCurrent(context) }
})
const missingToolRuntime = createMissingToolRuntime({
  agentDir: AGENT_DIR,
  prompt: promptForMissingTool,
  confirmEnvironmentBuild,
  findActivePromptRun: findActivePromptRunByRuntimeSessionId,
  getProject: (projectId) => getProject(projectId) ?? undefined,
  projectRemoteRuntimeRoot,
  connectRemoteWorkspaceHost: (request) => connectRemoteWorkspaceHost(request)
})
const skippedMcpNotifier = createSkippedMcpNotifier({
  append: appendSessionEvent,
  readEvents: readSessionEvents,
  broadcast: broadcastSessionTimelineEvent
})
const { remoteRuntimeDispatchControl, isRemoteRuntimeCancellation } =
  createRemoteRuntimeDispatchControl({
    fields: { optionalStringField },
    sessions: {
      resolveOriginSession: sessionOrigins.resolveOriginSession,
      getActiveRun: (sessionId) => runnerRegistry.getActiveRun(sessionId),
      ownsRemoteRuntimeSession
    },
    workspace: { resolveBinding: resolveRemoteWorkspaceHostBinding },
    engine: {
      resourceOwner: (runtimeSessionId, agentRunId) =>
        getPhiEngine().agentRuns.resourceOwner?.(runtimeSessionId, agentRunId)
    }
  })
const loadAppRemoteDesktopTools = createAppRemoteDesktopTools({
  agentDir: AGENT_DIR,
  sessions: { findById: findPhiSessionById },
  workspace: { resolveBinding: resolveRemoteWorkspaceHostBinding },
  catalogs: {
    listGlobalMcpServers,
    loadProjectMcp: loadRemoteProjectMcpCatalog
  },
  adapters: { createMcp: createDesktopMcpAdapter },
  skippedMcp: { notify: (sessionId, skipped) => skippedMcpNotifier.notify(sessionId, skipped) }
})
const { getSessionStatusPayload, getCurrentSessionPayload } = createCurrentSessionPayload({
  sessionState,
  sessionKeys,
  lifecycles,
  promptRuns,
  runners: runnerRegistry,
  sessionResolution
})
/** Filled by wirePlanExecution below; invalidation only runs after app startup. */
const planWorkActivity: { current?: WorkModeActivity } = {}
const { getSessionControllerKey, abortAndDisposeSession, cleanupSessionRecord } =
  createSessionCleanup({
    lifecycles,
    sessions: { abortSession, abortSessionWithoutCancellingApprovals },
    errors: {
      isCleanupStarted: () => runtime.window.cleanupStarted,
      reportUnexpectedCleanupError: (error) => {
        logUnexpectedError(error)
        console.error('Failed to clean up agent session:', error)
      }
    }
  })
const hasActiveBackgroundSessionWork = async (phiSessionId: string): Promise<boolean> =>
  Boolean(
    planWorkActivity.current &&
    ((await planWorkActivity.current.hasActivePlanWork(phiSessionId)) ||
      (await planWorkActivity.current.hasActiveAgentRuns(phiSessionId)))
  )

const sessionInvalidationControls = createSessionInvalidationControls({
  agentDir: AGENT_DIR,
  getBundledAgentsDir,
  hasActivePromptRun: (key) => Boolean(promptRuns.activeRun(key)),
  hasActivePromptRunForPhi: (id) => promptRuns.activeRuns().some((r) => r.phiSessionId === id),
  hasActiveRunnerRun: (id) => Boolean(runnerRegistry.getActiveRun(id)),
  hasManualCompaction: (id) => promptRuns.manualCompactionIds.has(id),
  hasPendingBackgroundApproval: (id) => backgroundAgentApprovals.hasPending(id),
  hasActiveShellJob: (id) => backgroundJobOperations.hasActiveShellJob?.(id) === true,
  hasActiveWrapperJob: (id) =>
    wrapperJobs.hasActiveForOrigin?.(
      (originId) => sessionOrigins.resolveRecoverableJobOrigin(originId)?.phiSessionId === id
    ) === true,
  hasPendingWakeup: (id) => continuationScheduler.hasPendingForSession?.(id) === true,
  resolveSessionCandidate: (key) => lifecycles.forKey(key).currentResolvedResult?.(),
  getEngineSessions: () => getPhiEngine().sessions,
  notifyResourcesChanged: () => sendToAllWindows(IPC.packages.resourcesChanged)
})

const resolveLiveRemoteSession = (
  sessionKey: string
): { readonly sessionKey: string; readonly phiSessionId?: string } | undefined => {
  const resolved = lifecycles.forKey(sessionKey).currentResolvedResult?.()
  if (!resolved?.session?.runtimeSessionId) return undefined
  const phiSessionId = sessionKeys.phiSessionIdFor(sessionKey)
  if (!phiSessionId) return undefined
  const manifest = findPhiSessionById(phiSessionId)
  if (manifest?.projectLocation?.kind !== 'ssh') return undefined
  return { sessionKey, phiSessionId }
}

const remoteResourceReconciler = createRemoteResourceReconciler({
  canonicalizeKey: (key) => sessionKeys.canonicalize(key),
  listActiveRemoteSessions: () => {
    const targets: Array<{ readonly sessionKey: string; readonly phiSessionId?: string }> = []
    const seen = new Set<string>()
    for (const [sessionKey] of lifecycles.entries?.() ?? []) {
      const canonical = sessionKeys.canonicalize(sessionKey)
      if (seen.has(canonical)) continue
      seen.add(canonical)
      const target = resolveLiveRemoteSession(sessionKey)
      if (target) targets.push(target)
    }
    return targets
  },
  resolveRemoteSession: resolveLiveRemoteSession,
  isSessionBusy: (sessionKey, phiSessionId) =>
    sessionInvalidationControls.hasActiveForegroundPrompt(sessionKey, phiSessionId) ||
    Boolean(phiSessionId && backgroundAgentApprovals.hasPending(phiSessionId)),
  reloadSessionResourcesInPlace: sessionInvalidationControls.reloadSessionResourcesInPlace,
  onSessionSynced: (target) => {
    if (target.phiSessionId) loadedSkillNamesBySession.delete(target.phiSessionId)
  },
  onSessionNeedsRefresh: (_target, _epoch, reason) => {
    if (reason === 'requires_session_refresh') {
      sessionInvalidationControls.notifyPendingRefresh({ inPlaceReloaded: false })
    }
  },
  onLog: (event, metadata, sessionId) => {
    writeAppLog({
      level: event.endsWith('_failed') ? 'warn' : 'info',
      event,
      ...(sessionId ? { sessionId } : {}),
      metadata
    })
  }
})

const notifyResourcesChanged = (): void => {
  sendToAllWindows(IPC.packages.resourcesChanged)
}

const invalidateResourceSessions = (): Promise<void> => {
  remoteResourceReconciler.notifyResourceChange()
  return invalidateAgentSession({ preferRemoteInPlace: true })
}

const idleSessionReaper = createSessionIdleReaper({
  lifecycles,
  canonicalizeKey: (key) => sessionKeys.canonicalize(key),
  phiSessionIdForKey: (key) => sessionKeys.phiSessionIdFor(key),
  getActiveSessionKey: () => sessionState.sessionKey,
  hasSyncInFlightWork: sessionInvalidationControls.hasSyncInFlightWork,
  hasInFlightWork: sessionInvalidationControls.hasInFlightWork,
  hasActiveBackgroundWork: hasActiveBackgroundSessionWork,
  isCleanupStarted: () => runtime.window.cleanupStarted,
  cleanupSessionRecord,
  onReaped: ({ sessionKey, phiSessionId, reason, idleMs, mountedBefore }) =>
    writeAppLog({
      level: 'info',
      event: 'idle_session_reaped',
      sessionId: phiSessionId,
      metadata: { sessionKey, reason, idleMs, mountedBefore }
    })
})
idleSessionReaper.start()

const {
  createPhiManagedSession,
  createRemoteManagedSession,
  getCurrentResolvedSession,
  invalidateAgentSession,
  flushPendingInvalidation,
  clearPendingInvalidation,
  clearPendingInvalidations,
  disposeAndSwitchSession: rawDisposeAndSwitchSession
} = createSessionSwitching({
  state: {
    sessionState,
    sessionKeys,
    lifecycles,
    promptRuns,
    permissionModes: preferences.permissionModes
  },
  sessions: {
    linkPhiManagedSessionKey: sessionKeyLinking.linkPhiManagedSessionKey,
    resolveSessionPermissionMode: sessionResolution.resolveSessionPermissionMode,
    getCurrentSessionPayload,
    getNoProjectTaskFolder
  },
  creation: {
    getSelectedThinkingLevel: () => selectedThinkingLevel,
    ensureRemoteProjectAnchor
  },
  invalidation: {
    loadedSkillNamesBySession,
    cancelBrowserRun,
    cleanupBrowserRunTabs,
    cancelPendingRunWaits: (scope) => cancelPendingRunWaits(scope),
    hasActiveBackgroundWork: hasActiveBackgroundSessionWork,
    ...sessionInvalidationControls,
    reconcileRemoteSession: (sessionKey) =>
      remoteResourceReconciler.scheduleSessionReconcile(sessionKey),
    evictRemoteSession: (sessionKey) => remoteResourceReconciler.evictSession(sessionKey),
    isCleanupStarted: () => runtime.window.cleanupStarted,
    cleanupSessionRecord
  },
  browser: {
    getRegistry: () => runtime.workspaceServices.browserWorkspaceRegistry
  },
  events: { notifySessionChanged, writeAppLog }
})

const disposeAndSwitchSession = wrapSessionSwitchWithIdleReaper(
  idleSessionReaper,
  () => sessionState.sessionKey,
  rawDisposeAndSwitchSession
)
installAppRemoteSessionRouting({
  startupDiagnostics: ({ phiSessionId, status, totalMs, steps }) => {
    if (status === 'ready' && process.env.PHI_REMOTE_STARTUP_DIAGNOSTICS !== '1') return
    writeAppLog({
      event: 'remote_session_startup_profile',
      sessionId: phiSessionId,
      metadata: { status, totalMs, steps }
    })
  },
  runners: runnerRegistry,
  appPaths: () => ({
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
    version: app.getVersion(),
    userDataPath: app.getPath('userData')
  }),
  configuredRoot: (project) => projectRemoteRuntimeRoot(project).configured,
  onPlanRunFinished: handleKernelPlanRunFinished,
  onResearchPlanUpdate: handleResearchPlanUpdate,
  loadDesktopTools: loadAppRemoteDesktopTools,
  onRemoteSkillSyncNotice: (sessionId, notice) =>
    broadcastSessionTimelineEvent(
      sessionId,
      appendSessionEvent(sessionId, {
        type: 'remote_skill_sync_failed',
        remoteSkillSyncNotice: notice
      })
    )
})
function syncPreventSleepBlocker(): void {
  const shouldBlock = readAppSettings().preventSleepDuringRuns && runnerRegistry.activeCount > 0
  const blockerId = runtime.caches.preventSleepBlockerId
  if (shouldBlock && blockerId === null) {
    runtime.caches.setPreventSleepBlockerId(powerSaveBlocker.start('prevent-app-suspension'))
    return
  }
  if (!shouldBlock && blockerId !== null) {
    if (powerSaveBlocker.isStarted(blockerId)) {
      powerSaveBlocker.stop(blockerId)
    }
    runtime.caches.clearPreventSleepBlockerId()
  }
}
const backgroundEnvironment = createBackgroundEnvironment({ agentDir: AGENT_DIR })
const pluginInstallJobs = createPluginInstallJobs()
const environmentBuilds = createEnvironmentBuilds({
  root: getRuntimeRoot(),
  build: (root, descriptor, options) =>
    buildEnvironment(root, descriptor, { ...options, fetch: officialRegistryFetch }),
  onChange: (build) => {
    sendToAllWindows(IPC.environmentBuilds.changed, build)
  }
})
const {
  officialContentSourceOptions,
  knownContentSourceOptions,
  loadPackageRegistries,
  refreshCachedPackageUpdates
} = createContentPackageRuntime({
  getAgentDir: () => AGENT_DIR,
  getAppVersion: () => app.getVersion(),
  registryFetch: officialRegistryFetch,
  environmentBuilds,
  configuredStdioTools: (request) => getPhiEngine().mcp.configuredStdioTools(request),
  replaceCachedPackageUpdates: (updates) => runtime.caches.replaceCachedPackageUpdates(updates),
  getCachedPackageUpdates: () => runtime.caches.cachedPackageUpdates
})
const { installedPluginNamespace } = createInstalledPluginNamespace({
  getAgentDir: () => AGENT_DIR,
  getSessionCwd: () => sessionState.cwd
})
// The notebook server joins builds started elsewhere (chat prompt or the environment panel).
const jupyterServerRegistry = new JupyterServerRegistry({
  managed: {
    builds: environmentBuilds,
    confirmBuild: missingToolRuntime.confirmManagedToolBuild,
    hostJupyterPath: () => getCustomToolPath('jupyter', AGENT_DIR)
  }
})
const { ensureJupyterServerReady } = createNotebookServerReadiness({
  jupyterServerRegistry,
  delay
})
const notebookSessionRegistry = new AnalysisNotebookSessionRegistry({
  getConnection: (projectCwd) => jupyterServerRegistry.connection(projectCwd)
})
const notebookExecutor = new AnalysisNotebookExecutor()
const activeNotebookPathByProjectCwd = new Map<string, string>()
const notebookToolExecutor = new AnalysisNotebookToolExecutor({
  resolveWorkspaceByCwd: resolveAnalysisWorkspaceByCwd,
  ensureJupyterServerReady,
  notebookSessionRegistry,
  notebookExecutor,
  onDraftChanged: notifyAnalysisNotebookDraftChanged
})
const remoteJupyterStartJobs = new RemoteJupyterStartJobs()
const {
  activeRemoteNotebookBackends,
  remoteNotebookBackend,
  resolveRemoteNotebookToolBackend,
  disposeRemoteNotebookBackend,
  disposeRemoteNotebookBackends
} = createRemoteNotebookRuntime({
  agentDir: AGENT_DIR,
  projectRemoteRuntimeRoot,
  sessionKeys,
  notebookExecutor,
  startJobs: remoteJupyterStartJobs,
  onDraftChanged: notifyAnalysisNotebookDraftChanged,
  resolveMissingJupyter: missingToolRuntime.resolveMissingJupyter
})
const notebookFileWatcher = new AnalysisNotebookFileWatcher({
  onChange: notifyAnalysisNotebookFileChanged
})
const analysisNotebookOperations = new AnalysisNotebookOperations({
  remoteNotebookBackend,
  notebookSessionRegistry,
  notebookToolExecutor,
  notebookFileWatcher,
  notifyAnalysisNotebookFileChanged
})
const analysisNotebookCodeGenerator = new AnalysisNotebookCodeGenerator({
  agentDir: AGENT_DIR,
  notebooks: {
    resolveWorkspaceByCwd: resolveAnalysisWorkspaceByCwd,
    remoteBackendFor: (workspace) => analysisNotebookOperations.remoteBackendFor(workspace),
    openFile: (workspace, notebookPath, watch) =>
      analysisNotebookOperations.openFile(workspace, notebookPath, watch),
    sessions: (workspace) => analysisNotebookOperations.sessions(workspace)
  },
  notebookSessionRegistry,
  notebookExecutor,
  models: {
    selected: () => sessionState.selectedModel,
    thinkingLevel: () => selectedThinkingLevel,
    resolve: resolveRuntimeModelSelection,
    label: modelSelectionLabel
  },
  messages: {
    extractAssistantText: extractAssistantMessageText,
    assistantErrorMessageFromEventSummary
  }
})
const notebookToolHostRouter = new NotebookToolHostRouter({
  local: (request, control) => notebookToolExecutor.execute(request, control),
  isRemoteCwd: isRemoteAnalysisCwd,
  resolveRemote: resolveRemoteNotebookToolBackend
})
getPhiEngine().host.register('notebookTool.execute', async (params, context) => {
  const request = params as Parameters<typeof notebookToolHostRouter.execute>[0]
  const identity = request.remoteProject
  const binding = identity
    ? resolveRemoteWorkspaceHostBinding({
        sessionId: identity.sessionId,
        projectId: identity.projectId
      })
    : undefined
  const rpcControl =
    identity && context
      ? remoteRuntimeDispatchControl(
          {
            runtimeSessionId: identity.runtimeSessionId,
            remoteSessionId: identity.sessionId,
            projectId: identity.projectId
          },
          context
        )
      : undefined
  const beforeDispatch = (): void => {
    rpcControl?.beforeDispatch()
    if (!identity) return
    const origin = sessionKeys.originFor(identity.runtimeSessionId)
    if (
      context?.originSessionId !== identity.runtimeSessionId ||
      !origin ||
      sessionKeys.phiSessionIdFor(origin.sessionKey) !== identity.sessionId ||
      resolveRemoteWorkspaceHostBinding({
        sessionId: identity.sessionId,
        projectId: identity.projectId
      }).cacheKey !== binding?.cacheKey
    )
      throw new Error('远程 Notebook 后端不可用：运行或项目绑定已改变；没有回退到本机执行。')
  }
  beforeDispatch()
  return notebookToolHostRouter.execute(request, {
    signal: context?.signal,
    beforeDispatch,
    ...(context?.originSessionId ? { runtimeSessionId: context.originSessionId } : {}),
    ...(identity && context
      ? {
          approveRemoteJupyterStart: (info) => approveRemoteJupyterStart(identity, info, context)
        }
      : {})
  })
})
const skillHost = createSkillHost({
  listSkillDirs: async (cwd) => {
    const skills = await listSkills(cwd)
    return skills.map((skill) => dirname(skill.filePath))
  },
  builds: environmentBuilds,
  confirmBuild: (request) => confirmEnvironmentBuild(request),
  presentArtifacts: (request) => presentScriptArtifacts(request)
})

function directRemoteRuntimeTarget(params: unknown): RemoteRuntimeTarget | undefined {
  if (!isRecord(params)) return undefined
  const runtimeSessionId = optionalStringField(params, 'runtimeSessionId')
  const sessionId = optionalStringField(params, 'remoteSessionId')
  const projectId = optionalStringField(params, 'projectId')
  if (!runtimeSessionId || !sessionId || !projectId) return undefined
  if (findPhiSessionById(sessionId)?.projectId !== projectId) return undefined
  const project = getProject(projectId)
  if (!project || project.location.kind !== 'ssh') return undefined
  const root = projectRemoteRuntimeRoot(project)
  const micromambaPath = readHostRemoteEnvironmentPaths(
    project.location.hostProfileId,
    AGENT_DIR
  ).micromamba
  return {
    runtimeSessionId,
    sessionId,
    projectId,
    configuredRoot: root.configured,
    ...(micromambaPath ? { micromambaPath } : {})
  }
}

const remoteRuntimeController = new RemoteRuntimeController({
  micromambaVersion: remoteMicromambaManifestVersion(),
  resolveTarget: directRemoteRuntimeTarget,
  confirmEnvironment: (request) => confirmEnvironmentRequest(request),
  resolveBaseEnvironment: (ref, pluginId, platform) =>
    resolveRemoteBaseEnvironment(ref, pluginId, AGENT_DIR, { platform }),
  listSkills: async (_runtimeSessionId, target) => {
    const plugins = new Map(loadedPlugins({ agentDir: AGENT_DIR }).map((p) => [p.id, p]))
    const globalSkills = (await listGlobalSkills())
      .filter((skill) => skill.enabled)
      .map((skill) => {
        const plugin = skill.sourceId ? plugins.get(skill.sourceId) : undefined
        return {
          name: skill.name,
          filePath: skill.filePath,
          dir: dirname(skill.filePath),
          insidePlugin: skill.sourceCategory === 'plugin',
          ...(plugin
            ? { pluginId: plugin.id, toolPrefix: plugin.toolPrefix, allowedRoot: plugin.dir }
            : {})
        }
      })
    if (!target) return globalSkills
    const projectCatalog = await loadRemoteProjectSkillCatalog({
      sessionId: target.sessionId,
      projectId: target.projectId,
      cwd: remoteProjectAnchorPath(target.projectId, AGENT_DIR),
      agentDir: AGENT_DIR
    })
    const projectNames = new Set(projectCatalog.sources.map((skill) => skill.name))
    return [
      ...projectCatalog.sources,
      ...globalSkills.filter((skill) => !projectNames.has(skill.name))
    ]
  }
})

const remoteLibraryService = new RemoteLibraryService(async (identity, signal, context) => {
  const control = remoteRuntimeDispatchControl(
    {
      runtimeSessionId: identity.runtimeSessionId,
      remoteSessionId: identity.sessionId,
      projectId: identity.projectId
    },
    { ...context, originSessionId: identity.runtimeSessionId, signal }
  )!
  const project = getProject(identity.projectId)!
  const binding = resolveRemoteWorkspaceHostBinding({
    sessionId: identity.sessionId,
    projectId: identity.projectId
  })
  const workspace = await openRemoteRuntimeWorkspace(
    {
      ...identity,
      configuredRoot: projectRemoteRuntimeRoot(project).configured
    },
    signal
  )
  let session: Awaited<ReturnType<typeof binding.config.connect>> | undefined
  try {
    control.beforeDispatch()
    session = await binding.config.connect()
    control.beforeDispatch()
    if (!session.openStdio) throw new Error('远程 Library 需要当前 SSH stdio 能力')
    return {
      workspace: {
        ...controlRemoteRuntimeWorkspace(workspace, control.beforeDispatch),
        close: async () => {
          await Promise.allSettled([workspace.close?.(), session!.close()])
        }
      },
      openLockStdio: async (command) => {
        control.beforeDispatch()
        const process = await session!.openStdio!(command)
        try {
          control.beforeDispatch()
          return process
        } catch (error) {
          await process.close().catch(() => undefined)
          throw error
        }
      }
    }
  } catch (error) {
    await Promise.allSettled([workspace.close?.(), session?.close()])
    throw error
  }
})
getPhiEngine().host.register('library.execute', (params, context) =>
  remoteLibraryService.execute(params, context)
)
getPhiEngine().host.register('library.cancel', (params, context) =>
  remoteLibraryService.cancel(params, context)
)

getPhiEngine().host.register('skills.scriptTools', (params) =>
  remoteRuntimeController.owns(params)
    ? remoteRuntimeController.scriptTools(params)
    : skillHost.scriptTools(params)
)
getPhiEngine().host.register('skills.run', (params, context) => {
  const control = remoteRuntimeDispatchControl(params, context)
  return remoteRuntimeController.owns(params)
    ? remoteRuntimeController.runSkill(params, control)
    : skillHost.run(params, context?.signal ? { signal: context.signal } : undefined)
})
getPhiEngine().host.register('skills.scriptTool', (params, context) => {
  const control = remoteRuntimeDispatchControl(params, context)
  return remoteRuntimeController.owns(params)
    ? remoteRuntimeController.runScriptTool(params, control)
    : skillHost.scriptTool(params, context?.signal ? { signal: context.signal } : undefined)
})
getPhiEngine().host.register('skills.cancel', (params, context) => {
  if (isRemoteRuntimeCancellation(params, context))
    return remoteRuntimeController.skills.cancel(params)
  return skillHost.cancel(params)
})
getPhiEngine().host.register('environments.bindSession', async (params, context) => {
  const control = remoteRuntimeDispatchControl(params, context)
  if (remoteRuntimeController.owns(params)) {
    try {
      return await remoteRuntimeController.bindEnvironment(params, control)
    } finally {
      clearRemoteDiagnoseCache()
    }
  }
  return bindAgentSession(params, {
    builds: environmentBuilds,
    confirmBuild: (request) => confirmEnvironmentBuild(request),
    signal: context?.signal
  })
})
getPhiEngine().host.register('environments.diagnose', (params, context) =>
  dispatchEnvironmentDiagnose(params, {
    agentDir: AGENT_DIR,
    signal: context.signal,
    connectionForProfile: remoteConnectionConfigForProfile,
    resolveTarget: (p) => {
      const target = directRemoteRuntimeTarget(p)
      if (!target) return undefined
      const proj = getProject(target.projectId)
      const location = proj?.location.kind === 'ssh' ? proj.location : undefined
      return {
        projectId: target.projectId,
        location,
        profile: location ? getRemoteHostProfile(location.hostProfileId, AGENT_DIR) : undefined
      }
    }
  })
)
getPhiEngine().host.register('environments.storageConfigure', (params) =>
  dispatchEnvironmentStorageConfigure(params, {
    agentDir: AGENT_DIR,
    resolveRemoteHostProfileId: (p) => {
      const target = directRemoteRuntimeTarget(p)
      const proj = target ? getProject(target.projectId) : undefined
      return proj?.location.kind === 'ssh' ? proj.location.hostProfileId : undefined
    }
  })
)
getPhiEngine().host.register('environments.build', (params, context) =>
  dispatchEnvironmentBuild(params, {
    agentDir: AGENT_DIR,
    builds: environmentBuilds,
    confirmBuild: confirmEnvironmentBuild,
    signal: context.signal,
    ownsRemote: (p) => remoteRuntimeController.owns(p),
    buildRemote: (bp) =>
      remoteRuntimeController.buildEnvironment(bp, remoteRuntimeDispatchControl(params, context))
  })
)
getPhiEngine().host.register('environments.setupWsl', (params, context) =>
  handleWslSetupRequest(params, {
    confirm: (id, summary) => confirmHostToolApproval(id, 'env_setup_wsl', summary, context)
  })
)
getPhiEngine().host.register('environments.request', (params, context) =>
  dispatchEnvironmentRequest(params, {
    builds: environmentBuilds,
    confirm: confirmEnvironmentRequest,
    signal: context.signal,
    ownsRemote: (p) => remoteRuntimeController.owns(p),
    requestRemote: (p) =>
      remoteRuntimeController.requestEnvironment(p, remoteRuntimeDispatchControl(params, context))
  })
)
getPhiEngine().host.register('environments.cancel', (params, context) =>
  isRemoteRuntimeCancellation(params, context)
    ? remoteRuntimeController.environments.cancel(params)
    : undefined
)
const { capabilityHost } = createAppCapabilityWiring({
  agentDir: AGENT_DIR,
  appVersion: app.getVersion(),
  getRuntimeRoot,
  loadPackageRegistries,
  officialRegistryFetch,
  officialContentSourceOptions,
  installedPluginNamespace,
  environmentBuilds,
  pluginInstallJobs,
  confirmAgentModuleInstallation,
  confirmExternalSkillSearch,
  promptForMcpAuth,
  featuredAuthStatus: (id, url) => getPhiEngine().mcp.featuredAuthStatus({ id, url }),
  cancelFeaturedAuth: (id) => getPhiEngine().mcp.cancelFeaturedAuth({ id }),
  onResourcesChanged: (context) => {
    const phiSessionId = context.originSessionId
      ? (findActivePromptRunByRuntimeSessionId(context.originSessionId)?.phiSessionId ??
        detachedHostRuns.findDetached(context.originSessionId)?.phiSessionId)
      : undefined
    if (phiSessionId) loadedSkillNamesBySession.delete(phiSessionId)
    sendToAllWindows(IPC.packages.resourcesChanged)
  },
  resolveRun: detachedHostRuns.resolveCapabilityRun
})
for (const [method, handler] of Object.entries(capabilityHost.handlers))
  getPhiEngine().host.register(method, handler)
getPhiEngine().host.register('agentInteraction.request', handleAgentInteractionRequest)
getPhiEngine().host.register(
  'settings.nextActionSuggestionsEnabled',
  () => readAppSettings().nextActionSuggestionsEnabled
)
const cursorH2Bridge = createCursorH2Bridge()
getPhiEngine().host.register('cursorBridge.ensure', async () => ({
  baseUrl: await cursorH2Bridge.ensure()
}))
const planExecution = wirePlanExecution({
  engine: getPhiEngine(),
  optionalStringField,
  findActivePromptRunByRuntimeSessionId,
  getProject,
  findPhiSessionById,
  phiOnlySessionPath,
  getActiveWindow,
  waitForAgentUserInteraction,
  appendSessionEvent,
  broadcastSessionTimelineEvent,
  createRunId,
  runnerRegistry,
  notifySessionChanged,
  sessionKeys
})
planWorkActivity.current = planExecution.workModeActivity
getPhiEngine().host.register('deliverables.present', handlePresentFilesRequest)
getPhiEngine().host.register('mcp.openAuthUrl', async (params) => {
  const request = params as { id?: unknown; url?: unknown } | null
  if (typeof request?.id !== 'string' || typeof request.url !== 'string') {
    throw new Error('授权地址无效')
  }
  const catalogConnector = listConnectorCatalog({
    agentDir: AGENT_DIR,
    appVersion: app.getVersion(),
    runtimeRoot: getRuntimeRoot(),
    registries: (await loadPackageRegistries('mcp')).registries
  }).find((entry) => entry.id === request.id)
  const authorizationOrigin = catalogConnector?.url
    ? mcpOAuthAuthorizationOrigin(request.id, catalogConnector.url)
    : undefined
  if (!authorizationOrigin) throw new Error('授权地址无效')
  const url = new URL(request.url)
  if (url.origin !== authorizationOrigin || url.username || url.password) {
    throw new Error('The authorization URL does not match this Connector')
  }
  await shell.openExternal(url.toString())
})
const pendingCustomMcpAuthorizations = new Map<string, PendingCustomMcpAuthorization>()

function customMcpConfigDigest(connector: ReturnType<typeof readCustomRemoteMcpConnector>): string {
  return createHash('sha256').update(JSON.stringify(connector)).digest('hex')
}

getPhiEngine().host.register('mcp.openCustomAuthUrl', async (params) => {
  const request = params as { name?: unknown; attemptId?: unknown; url?: unknown } | null
  if (typeof request?.name !== 'string' || typeof request.attemptId !== 'string') {
    throw new Error('Invalid Connector authorization request')
  }
  const pending = pendingCustomMcpAuthorizations.get(request.name)
  if (
    !pending ||
    pending.cancelled ||
    pending.attemptId !== request.attemptId ||
    !pending.authorizationOrigin
  ) {
    throw new Error('The Connector authorization request has expired')
  }
  const connector = readCustomRemoteMcpConnector(request.name, AGENT_DIR)
  if (
    connector.url !== pending.serverUrl ||
    customMcpConfigDigest(connector) !== pending.configDigest
  ) {
    throw new Error('Connector configuration changed. Authorize again.')
  }
  const url = customMcpAuthUrl(request.url)
  if (url.origin !== pending.authorizationOrigin || url.pathname !== pending.authorizationPath) {
    throw new Error('The authorization URL does not match this Connector')
  }
  await shell.openExternal(url.toString())
})
getPhiEngine().host.register('mcp.featuredApiKey', (params) => {
  const id = (params as { id?: unknown } | null)?.id
  if (typeof id !== 'string') throw new Error('Invalid Connector ID')
  apiKeyConnector(id)
  if (!isFeaturedMcpApiKeyInstalled(id)) return undefined
  return readFeaturedMcpApiKey(id)
})
const remoteConnectionTracker = new RemoteProjectConnectionTracker()
const { scheduleRemoteProjectCheck } = createRemoteProjectRequests({ remoteConnectionTracker })
const remoteProjectUploads = new RemoteProjectUploadService({
  connectProject: async (projectId) => {
    const project = getProject(projectId)
    if (!project || project.location.kind !== 'ssh') {
      throw new Error('只能向已登记的 SSH 项目上传本机文件')
    }
    const profile = getRemoteHostProfile(project.location.hostProfileId, AGENT_DIR)
    if (!profile) throw new Error('远程项目的 SSH 服务器档案不可用')
    const session = await connectRemoteSshSession({
      ...remoteConnectionConfigForProfile(profile),
      readyTimeoutMs: 10_000,
      execTimeoutMs: 30_000
    })
    return {
      session,
      remoteProjectRoot: project.location.remoteRoot,
      canonicalRemoteProjectRoot: project.location.canonicalRoot,
      hostKey: remoteTransferHostKey(profile.hostAlias),
      workspaceId: createHash('sha256').update(project.location.canonicalRoot).digest('hex')
    }
  }
})
remoteProjectUploads.subscribe((job) => {
  sendToAllWindows(IPC.remoteProjectUploads.changed, job)
})
remoteJupyterStartJobs.subscribe((job) => {
  sendToAllWindows(IPC.remoteJupyterJobs.changed, job)
})
const wrapperResultReadControl = createWrapperResultReadControl({
  observeRemote: (projectId, operation) => remoteConnectionTracker.observe(projectId, operation),
  remoteRequestProjectId
})
const wrapperResultDownloads: WrapperResultDownloads = new Map()
subscribeRemoteProjectConnection((projectId, state) => {
  logProjectConnectionState(projectId, state)
  sendToAllWindows(IPC.projects.remoteConnectionChanged, { projectId, state })
})
const connectRemoteWorkspaceHost = async (request: {
  sessionId: string
  projectId: string
  execTimeoutMs: number
}): Promise<import('./agent/wrappers/remote-ssh-session').RemoteSshSession> =>
  (await import('./agent/workspace-host/remote-registry')).remoteWorkspaceHosts.connect(request)
const remoteProjectDownloadManager = new RemoteProjectDownloadManager({
  agentDir: AGENT_DIR
})
getPhiEngine().host.register('remoteWorkspace.download', (params, context) => {
  const request = isRecord(params) ? params : {}
  const control = remoteRuntimeDispatchControl(
    {
      runtimeSessionId: context.originSessionId,
      remoteSessionId: request.sessionId,
      projectId: request.projectId
    },
    context
  )
  return remoteConnectionTracker.observe(remoteRequestProjectId(params), () =>
    remoteProjectDownloadManager.run(params, control)
  )
})
getPhiEngine().host.register('remoteWorkspace.cancelDownload', (params, context) => {
  const request = isRecord(params) ? params : {}
  isRemoteRuntimeCancellation(
    {
      runtimeSessionId: context.originSessionId,
      remoteSessionId: request.sessionId,
      projectId: request.projectId
    },
    context
  )
  return remoteProjectDownloadManager.cancel(params)
})

// Background wrapper runs. The manager lives here, not in the agent worker: a run
// must outlive any chat session, and the worker is stopped whenever it idles.
const wrapperJobs = new WrapperJobManager({
  // Local runs use phi:nextflow@1; a missing environment is offered for building in the chat
  // that started the run.
  nextflowLaunch: {
    builds: environmentBuilds,
    confirmBuild: missingToolRuntime.confirmManagedToolBuild,
    containerRuntimePath: missingToolRuntime.containerRuntimePath
  },
  checkLocalEnvironment: missingToolRuntime.checkLocalWrapperEnvironment,
  resolveProjectForRun: (originSessionId) => {
    const origin = sessionOrigins.resolveRecoverableJobOrigin(originSessionId)
    const manifest = origin ? findPhiSessionById(origin.phiSessionId) : null
    if (!manifest) return undefined
    return manifest.projectId ? getProject(manifest.projectId) : null
  },
  // A remote run goes to the HPC connection saved on the project the chat belongs to; a run
  // being resumed after a restart names its project and connection itself.
  resolveRemoteTarget: ({ originSessionId, projectId, connectionId }) => {
    const origin = sessionOrigins.resolveRecoverableJobOrigin(originSessionId)
    const manifest = origin ? findPhiSessionById(origin.phiSessionId) : null
    const project = projectId
      ? getProject(projectId)
      : manifest?.projectId
        ? getProject(manifest.projectId)
        : undefined
    return resolveProjectRemoteTarget(project, connectionId)
  },
  checkRemoteEnvironment: missingToolRuntime.checkRemoteWrapperEnvironment
})
for (const [method, handler] of Object.entries(
  wrapperJobHostHandlers(wrapperJobs, {
    discoveryFor: (context) => wrapperJobs.catalogDiscovery(context?.originSessionId),
    scopeFor: (context) =>
      resolveWrapperJobHostScope(context, {
        resolveOrigin: sessionOrigins.resolveOriginSession,
        findSession: findPhiSessionById,
        getProject,
        ownsRemoteRuntimeSession,
        resolveBinding: resolveRemoteWorkspaceHostBinding,
        resolveTarget: (project) => resolveProjectRemoteTarget(project, undefined),
        readRun: (runId) => readWrapperRun(runId)
      })
  })
)) {
  getPhiEngine().host.register(method, handler)
}
onWrapperRunWritten((runId, agentDir) => {
  if (agentDir === AGENT_DIR) sendToAllWindows(IPC.wrappers.runsChanged, { runId })
})
async function cancelSessionWrapperJobs(phiId: string): Promise<void> {
  const of = sessionOrigins.resolveRecoverableJobOrigin
  await wrapperJobs.cancelScope({ matchesOriginSession: (id) => of(id)?.phiSessionId === phiId })
}

const browserToolHostCoordinator = new BrowserToolHostCoordinator({
  resolveActiveRun: (originSessionId) => {
    const run = findActivePromptRunByRuntimeSessionId(originSessionId)
    return run ? { runId: run.runId, cancelled: run.cancelled } : undefined
  },
  executeAgent: (params, signal, control) =>
    browserIpcCoordinator.executeAgent(params, signal, control)
})

function cancelBrowserRun(run: PromptRun): void {
  browserToolHostCoordinator.cancelRun(run.runId, run.session?.runtimeSessionId)
}

async function cleanupBrowserRunTabs(run: PromptRun): Promise<void> {
  try {
    await runtime.workspaceServices.browserWorkspaceRegistry?.disposeRun(
      run.phiSessionId,
      run.runId
    )
  } catch {
    writeAppLog({ level: 'error', event: 'browser_run_cleanup_failed' })
  }
}

const browserChildDispatchControl = createBrowserChildDispatchControl({
  resolveOriginSession: sessionOrigins.resolveOriginSession,
  findSession: findPhiSessionById,
  ownsRemoteRuntimeSession,
  remoteRuntimeDispatchControl
})
getPhiEngine().host.register('browser.execute', (params, context) => {
  const childControl = browserChildDispatchControl(params, context)
  return browserToolHostCoordinator.execute(params, childControl, context?.signal)
})
getPhiEngine().host.register('browser.cancel', (params, context) => {
  if (context?.agentRunId) {
    if (!isRecord(params) || context.originSessionId !== params.originSessionId)
      throw new Error('专家浏览器取消请求的来源不匹配')
    // Terminal cancellation uses only the captured child ID, never a successor's active run.
    return browserToolHostCoordinator.cancel(params, { runId: context.agentRunId })
  }
  return browserToolHostCoordinator.cancel(params)
})
const backgroundJobOperations = createBackgroundJobOperations({
  agents: {
    agentDir: AGENT_DIR,
    resolveRecoverableJobOrigin: sessionOrigins.resolveRecoverableJobOrigin,
    currentRuntimeOriginScope: sessionOrigins.currentRuntimeOriginScope,
    optionalStringField
  },
  shell: { resolveOriginSession: sessionOrigins.resolveOriginSession, optionalStringField },
  sendToWindow: sendRunEventToWindow,
  continueConversation: wakeConversation,
  automaticCount: (sessionId) => continuationScheduler.getBudget(sessionId).totalCount,
  onContinueLimit: (id, event) => continuationScheduler.notifyLimitReached(id, 'limit', event),
  onError: logUnexpectedError
})

function sendRunEventToWindow(payload: Record<string, unknown>): void {
  sendToWindow(getActiveWindow(), IPC.agent.event, {
    ...payload,
    sessionPath: phiOnlySessionPath(String(payload.phiSessionId))
  })
}

const showRunNotification = createDesktopNotificationPresenter({
  Notification,
  getActiveWindow,
  createWindow,
  focusSession: (targetWindow, sessionId) =>
    sendToWindow(targetWindow, IPC.sessions.focusFromNotification, {
      sessionId,
      sessionPath: phiOnlySessionPath(sessionId)
    })
})

wrapperJobs.onFinish((run, status) => {
  const liveOrigin = sessionOrigins.resolveOriginSession(run.originSessionId)
  if (status.state === 'lost' && run.remote?.projectId) {
    remoteConnectionTracker.noteRemoteRunLost(run.remote.projectId)
  }
  return deliverWrapperRunFinished(run, status, {
    resolveSession: sessionOrigins.resolveRecoverableJobOrigin,
    appendToSession: (phiSessionId, event) => appendSessionEvent(phiSessionId, { ...event }),
    sendToWindow: sendRunEventToWindow,
    isAppFocused: () => BrowserWindow.getFocusedWindow() !== null,
    continueConversation: liveOrigin ? continueConversationAfterWrapperRun : async () => undefined,
    showOsNotification: showRunNotification,
    notifyOsFinished: desktopNotifications.notifyBackgroundWrapperFinished,
    getUiLanguage: () => readAppSettings().uiLanguage
  })
})

// Background agent runs live in the agent worker, one registry per conversation; the worker
// tells us here when one ends, or when the main agent has already collected its report.
for (const [method, handler] of Object.entries(
  agentRunHostHandlers({
    resolveSession: sessionOrigins.resolveOriginSession,
    appendToSession: (phiSessionId, event) =>
      appendSessionEvent(phiSessionId, { ...promptRunStart.observeHostEvent(phiSessionId, event) }),
    sendToWindow: sendRunEventToWindow,
    isAppFocused: () => BrowserWindow.getFocusedWindow() !== null,
    continueConversation: continueConversationAfterAgentRun,
    showOsNotification: showRunNotification,
    notifyOsFinished: desktopNotifications.notifyBackgroundAgentFinished,
    getUiLanguage: () => readAppSettings().uiLanguage,
    redact: redactSensitiveText,
    persistStepOutput: (phiSessionId, toolCallId, stepId, output) =>
      persistToolOutput(phiSessionId, {
        runId: 'agent-run',
        toolCallId: `${toolCallId}-${stepId}`,
        output,
        inlineLimit: TOOL_OUTPUT_INLINE_LIMIT
      }),
    redactValue: redactStructuredValue,
    markReported: (phiSessionId, agentRunId) => markAgentRunReported(phiSessionId, agentRunId),
    clearReported: (phiSessionId, agentRunId) => clearAgentRunReported(phiSessionId, agentRunId),
    deliverHostRun: (runtimeSessionId, run) => agentRunCompletions.deliver(runtimeSessionId, run),
    transcript: wrapTranscriptWithArtifactRecorder(subagentTranscriptStore, () => promptRunStart)
  })
)) {
  getPhiEngine().host.register(method, handler)
}

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function findActivePromptRunByRuntimeSessionId(runtimeSessionId: string): PromptRun | null {
  return (
    promptRuns.findActiveRun((run) => run.session?.runtimeSessionId === runtimeSessionId) ?? null
  )
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function broadcastSessionTimelineEvent(sessionId: string, event: StoredSessionEvent): void {
  const run = promptRuns.findActiveRun((item) => item.phiSessionId === sessionId)
  if (!run) return

  const targetWindow = getActiveWindow()
  sendToWindow(targetWindow, IPC.agent.event, {
    source: 'phi',
    ...event,
    phiSessionId: run.phiSessionId,
    sessionGeneration: run.sessionGeneration,
    sessionPath: run.sessionPath ?? run.session?.sessionFile ?? null,
    cwd: run.cwd
  })
}

function logUnexpectedError(error: unknown): void {
  const message = errorMessage(error)
  writeAppLog({
    level: 'error',
    event: 'error_summary',
    metadata: { message }
  })
}

function deleteActivePromptRun(sessionKey: string, run: PromptRun): void {
  cancelBrowserRun(run)
  void cleanupBrowserRunTabs(run)
  promptRuns.deleteActiveRunIfCurrent(sessionKey, run)
}

function linkMaterializedRuntimeSessionPath(
  sessionKey: string,
  cwd: string,
  sessionFile: string | undefined,
  phiSessionId?: string
): void {
  const path = sessionKeyLinking.runtimeSessionPath(sessionFile)
  if (!path) return

  const materializedKey = sessionKeys.createKey(path, cwd)
  sessionKeyLinking.aliasMaterializedSessionPath(sessionKey, path, cwd)
  if (phiSessionId) {
    sessionKeys.setPhiSessionId(sessionKey, phiSessionId)
    sessionKeys.setPhiSessionId(materializedKey, phiSessionId)
    sessionKeyLinking.updatePhiRuntimeSessionPath(phiSessionId, path)
  }
  if (phiSessionId) {
    sessionKeyLinking.linkPhiManagedSessionKey(sessionKey, cwd, phiSessionId)
    return
  }
  sessionState.linkMaterializedSessionKey(
    sessionKey,
    materializedKey,
    sessionKeys.sameCanonical.bind(sessionKeys)
  )
}

function linkPromptRunRuntimeSessionPath(
  sessionKey: string,
  cwd: string,
  promptRun: PromptRun,
  session: AgentSessionInstance
): void {
  const path = sessionKeyLinking.runtimeSessionPath(session.sessionFile)
  if (!path) return
  promptRun.sessionPath = phiOnlySessionPath(promptRun.phiSessionId)
  linkMaterializedRuntimeSessionPath(sessionKey, cwd, path, promptRun.phiSessionId)
}

function runtimeSessionPathForSnapshot(
  sessionKey: string,
  snapshot: SessionSnapshot
): string | undefined {
  return (
    sessionResolution.findPhiManifestForSession(sessionKey, snapshot.path, snapshot.cwd)
      ?.runtimeSessionPath ?? sessionKeyLinking.runtimeSessionPath(snapshot.path)
  )
}

function uiSessionPathForKey(sessionKey: string, fallbackPath: string | undefined): string | null {
  const phiSessionId = sessionKeys.phiSessionIdFor(sessionKey)
  return phiSessionId ? phiOnlySessionPath(phiSessionId) : (fallbackPath ?? null)
}

// Wake the originating conversation when a wrapper, specialist agent, plan, or Bash job ends.
// Policy, dual budgets, idle coalescing, and queueing live in continuation-policy.ts; prompts live
// in job-continue.ts and run-continue.ts.
const activePlanContinuationGate = createActivePlanContinuationGate()
// Agent runs whose report the main agent was already handed (agent_wait / agent_status), so no
// wake-up repeats it. Wrapper has the same in `wrapperJobs.hasBeenReported`.
const reportedAgentRuns = new Map<string, Set<string>>()

function handleContinuationLimitReached(
  phiSessionId: string,
  info: ContinuationLimitReachedInfo
): void {
  const { reason, totalCount, consecutiveFailureCount, event } = info
  writeAppLog({
    event: 'continuation_limit_reached',
    sessionId: phiSessionId,
    metadata: {
      reason,
      totalCount,
      consecutiveFailureCount,
      ...(event ? { type: event.type } : {})
    }
  })
  const manifest = findPhiSessionById(phiSessionId)
  if (!manifest) return
  const stored = appendSessionEvent(
    phiSessionId,
    continuationLimitNoticeEvent(info, readAppSettings().uiLanguage)
  )
  sendRunEventToWindow({ ...stored, source: 'phi', phiSessionId, cwd: manifest.cwd })
}

const continuationScheduler = new ContinuationScheduler({
  isSessionBusy: (id) => {
    const manifest = findPhiSessionById(id)
    if (!manifest) return false
    return (
      promptRuns.hasActiveRun(sessionKeys.createPhiKey(manifest.sessionId, manifest.cwd)) ||
      promptRuns.manualCompactionIds.has(id)
    )
  },
  filterDeliverable: (id, events) =>
    events.filter(
      (event) =>
        !activePlanContinuationGate.shouldBlockAutomaticContinuation(id, event) &&
        (event.type === 'agent_run_finished'
          ? !hasAgentRunBeenReported(id, event.agentRunId)
          : event.type !== 'wrapper_run_finished' ||
            !wrapperJobs.hasBeenReported(event.wrapperRunId))
    ),
  deliver: (id, events) => {
    try {
      return startAutomaticContinuation(id, events)
    } catch (error) {
      logUnexpectedError(error)
      return false
    }
  },
  onDiscarded: (id, events) => {
    for (const event of events) {
      if (event.type === 'research_plan_paused')
        kernelPlanRunCompletion.dismissResearchPause(id, event)
    }
  },
  onLimitReached: handleContinuationLimitReached
})

function markAgentRunReported(phiSessionId: string, agentRunId: string): void {
  reportedAgentRuns.set(
    phiSessionId,
    (reportedAgentRuns.get(phiSessionId) ?? new Set()).add(agentRunId)
  )
}

function clearAgentRunReported(phiSessionId: string, agentRunId: string): void {
  const reported = reportedAgentRuns.get(phiSessionId)
  if (reported?.delete(agentRunId) && reported.size === 0) reportedAgentRuns.delete(phiSessionId)
}

function hasAgentRunBeenReported(phiSessionId: string, agentRunId: string): boolean {
  return reportedAgentRuns.get(phiSessionId)?.has(agentRunId) === true
}

/** Persist the completed kernel plan card once, then start the normal automatic continuation. */
function handleKernelPlanRunFinished(phiSessionId: string, event: PlanRunFinishedEvent): void {
  activePlanContinuationGate.recordPlanFinished(phiSessionId, event.runId)
  clearDesktopPlanSnapshot(phiSessionId, event.runId)
  if (event.state.status === 'stopped') continuationScheduler.clearQueued(phiSessionId)
  kernelPlanRunCompletion.handleFinished(phiSessionId, event)
}

function handleResearchPlanUpdate(
  phiSessionId: string,
  runId: string,
  pause?: ResearchPlanPausedEvent,
  snapshot?: PlanRunTimelineSnapshot
): void {
  if (snapshot) {
    activePlanContinuationGate.recordPlanUpdate(phiSessionId, snapshot)
    saveDesktopPlanSnapshot(phiSessionId, snapshot)
  }
  // If an answer was already supplied or the plan was stopped while this chat was busy,
  // drop that pending question before it reaches the next conversation turn.
  continuationScheduler.pruneQueued(
    phiSessionId,
    (event) =>
      event.type !== 'research_plan_paused' ||
      event.runId !== runId ||
      (pause !== undefined && sameResearchPause(event, pause))
  )
  if (!pause) return
  if (
    continuationScheduler.hasQueued(
      phiSessionId,
      (e) => e.type === 'research_plan_paused' && sameResearchPause(e, pause)
    )
  ) {
    return
  }
  wakeConversation(phiSessionId, pause)
}

function startAutomaticContinuation(
  phiSessionId: string,
  events: readonly ContinuationEvent[]
): boolean {
  const manifest = findPhiSessionById(phiSessionId)
  if (!manifest) return false
  const sessionKey = sessionKeys.createPhiKey(manifest.sessionId, manifest.cwd)
  sessionKeyLinking.linkPhiManagedSessionKey(sessionKey, manifest.cwd, manifest.sessionId)
  preferences.permissionModes.set(sessionKeys.canonicalize(sessionKey), manifest.permissionMode)
  const deliverable = events.filter(
    (event) =>
      event.type !== 'research_plan_paused' ||
      kernelPlanRunCompletion.claimResearchPause(phiSessionId, event)
  )
  if (!deliverable.length) return false
  const researchPauses = deliverable.filter((event) => event.type === 'research_plan_paused')

  void submitPromptRun({
    sessionKey,
    snapshot: {
      path: undefined,
      cwd: manifest.cwd,
      permissionMode: manifest.permissionMode
    },
    text: continuationPrompt(deliverable),
    promptTarget: null,
    automatic: true,
    priorPresentedDeliverables: deliverable.flatMap((event) =>
      event.type === 'plan_run_finished' ? (event.presentedDeliverables ?? []) : []
    ),
    ...(researchPauses.length
      ? {
          researchPauses: researchPauses.map(({ runId, stepId, attempt }) => ({
            runId,
            stepId,
            attempt
          })),
          onCancelledBeforeStart: () => {
            for (const pause of researchPauses) {
              kernelPlanRunCompletion.dismissResearchPause(phiSessionId, pause)
            }
          }
        }
      : {})
  })
    .catch((error: unknown) => {
      logUnexpectedError(error)
      writeAppLog({
        level: 'error',
        event: 'wrapper_run_continue_failed',
        metadata: { phiSessionId, error: errorMessage(error) }
      })
    })
    .finally(() => {
      for (const pause of researchPauses) {
        kernelPlanRunCompletion.releaseResearchPause(phiSessionId, pause)
      }
    })
  return true
}

function continueConversationAfterWrapperRun(
  phiSessionId: string,
  event: WrapperRunFinishedEvent,
  run: WrapperRun
): void {
  if (run.continueWhenDone !== false && event.state !== 'cancelled')
    wakeConversation(phiSessionId, event)
}

function continueConversationAfterAgentRun(
  phiSessionId: string,
  event: AgentRunFinishedEvent
): void {
  if (event.state !== 'cancelled') wakeConversation(phiSessionId, event)
}

/** Wakes the conversation when its run or manual compaction has settled. */
function wakeConversation(phiSessionId: string, event: ContinuationEvent): void {
  if (activePlanContinuationGate.shouldBlockAutomaticContinuation(phiSessionId, event)) {
    writeAppLog({
      event: 'plan_active_continuation_suppressed',
      sessionId: phiSessionId,
      metadata: { continuationType: event.type }
    })
    return
  }
  if (findPhiSessionById(phiSessionId)) continuationScheduler.schedule(phiSessionId, event)
}

const continueCompletedPlanRun = createPlanRunContinuation({
  automaticCount: (id) => continuationScheduler.getBudget(id).totalCount,
  consecutiveFailureCount: (id) => continuationScheduler.getBudget(id).consecutiveFailureCount,
  wakeConversation,
  onLimit: (id, _runId, reason, event) =>
    continuationScheduler.notifyLimitReached(id, reason ?? 'limit', event)
})

const kernelPlanRunCompletion = createKernelPlanRunCompletion({
  timeline: { read: readSessionEvents, append: appendSessionEvent },
  snapshot: planRunTimelineSnapshot,
  presentDeliverables: desktopDeliverables.presentPlanDeliverables,
  onDeliveryError: (error) => logUnexpectedError(error),
  continueConversation: continueCompletedPlanRun,
  onPersistError: (error, phiSessionId, event) => {
    logUnexpectedError(error)
    writeAppLog({
      level: 'error',
      event: 'plan_run_timeline_persist_failed',
      metadata: { phiSessionId, runId: event.runId, error: errorMessage(error) }
    })
  }
})

const flushPendingContinuations = (id: string, cancelled: boolean): void =>
  continuationScheduler.flushPending(id, cancelled)

const { resolveTarget: resolvePromptRunTarget, admit: admitPromptRun } =
  createPromptRunAdmission<AgentSessionResult>({
    keys: { canonicalize: (key) => sessionKeys.canonicalize(key) },
    lifecycles: { forKey: (key) => lifecycles.forKey(key) },
    resolution: {
      projectForSession: sessionResolution.projectForSession,
      resolveSessionModelSelection: sessionResolution.resolveSessionModelSelection
    },
    linking: { ensurePhiSessionId: sessionKeyLinking.ensurePhiSessionId },
    sessions: { findById: findPhiSessionById },
    runs: {
      hasActiveRun: (key) => promptRuns.hasActiveRun(key),
      manualCompactionIds: promptRuns.manualCompactionIds
    },
    paths: {
      phiOnlySessionPath,
      isRemoteAnchorPath: (cwd) => isRemoteProjectAnchorPath(cwd)
    },
    createRunId
  })

const promptRunStart = createPromptRunStart({
  runs: {
    advanceGeneration: (key) => promptRuns.advanceGeneration(key),
    setActiveRun: (key, run) => promptRuns.setActiveRun(key, run),
    activeRuns: () => promptRuns.activeRuns()
  },
  continuations: {
    delete: (phiSessionId) => continuationScheduler.recordUserMessage(phiSessionId)
  },
  images: { persist: (phiSessionId, images) => persistPromptImages(phiSessionId, images) },
  events: { append: (phiSessionId, event) => appendSessionEvent(phiSessionId, event) },
  cleanup: {
    deleteActiveRun: (sessionKey, run) => deleteActivePromptRun(sessionKey, run)
  },
  notify: {
    parallelRun: (sessionGeneration, sessionPath, cwd, activeCount) =>
      notifyProjectParallelRun(sessionGeneration, sessionPath, cwd, activeCount)
  }
})

const sessionCreationContextDependencies = {
  getPromptGeneration: promptRuns.generationFor.bind(promptRuns),
  getActiveRun: promptRuns.activeRun.bind(promptRuns),
  findManifest: sessionResolution.findPhiManifestForSession,
  getProject,
  getProjectByCwd,
  normalizeMemory: normalizeProjectMemorySettings,
  remoteBinding: (input: { sessionId: string; projectId: string }) =>
    resolveRemoteWorkspaceHostBinding(input).cacheKey
}
const sessionCreationApprovalDependencies = createSessionCreationApprovalDependencies({
  skillHost,
  desktopMcpGate: mcpGate,
  permissionMode: sessionResolution.resolveSessionPermissionMode,
  activeRun: promptRuns.activeRun.bind(promptRuns),
  sessionPath: phiOnlySessionPath,
  background: {
    backgroundRequested: (request) => backgroundAgentApprovals.requested(request),
    backgroundResolved: (approvalId, decision) => {
      void backgroundAgentApprovals.resolved(approvalId, decision).catch(logUnexpectedError)
    }
  },
  runner: {
    requested: (sessionId, approvalId, metadata) =>
      runnerRegistry.markNeedsApproval(sessionId, approvalId, metadata),
    approved: (id, approvalId, opts) => runnerRegistry.markApprovalApproved(id, approvalId, opts),
    denied: (id, approvalId, opts) => runnerRegistry.markApprovalDenied(id, approvalId, opts),
    cancelled: (id, approvalId, opts) => runnerRegistry.markApprovalCancelled(id, approvalId, opts)
  }
})
const { subscribeToCreatedSession } = createCreatedSessionEvents({
  state: { promptRuns, sessionKeys },
  persistence: {
    storage: {
      appendSessionEvent,
      persistToolOutput,
      toolOutputInlineLimit: TOOL_OUTPUT_INLINE_LIMIT
    },
    extractAssistantText: extractAssistantMessageText,
    redactStructuredValue
  },
  runtime: {
    redactSensitiveText,
    abortSessionWithoutCancellingApprovals,
    phiOnlySessionPath
  },
  events: {
    publish: (payload) => sendToWindow(getActiveWindow(), IPC.agent.event, payload),
    logUnexpectedError
  }
})
const { getAgentSession: rawGetAgentSession } = createAgentSessionCreation({
  workspace: {
    agentDir: AGENT_DIR,
    getPersonaMarkdown,
    getBundledAgentsDir
  },
  state: {
    sessionState,
    sessionKeys,
    lifecycles,
    promptRuns,
    modelSelections: preferences.modelSelections
  },
  context: sessionCreationContextDependencies,
  sessions: {
    resolution: sessionResolution,
    origins: sessionOrigins,
    findById: findPhiSessionById,
    updateManifest: updateSessionManifest,
    appendEvent: appendSessionEvent,
    runtimeSessionPathForSnapshot,
    uiSessionPathForKey,
    linkPromptRunRuntimeSessionPath,
    linkMaterializedRuntimeSessionPath,
    notifySessionChanged
  },
  runtime: {
    getModelRuntime: () => getAuthManager().getRuntime(),
    resolveRuntimeModelSelection,
    selectionThinking,
    createSessionManager,
    createRemoteSessionManager: createAppRemoteSessionManager,
    createAgentSession,
    ownsRemoteRuntimeSession,
    projectRemoteRuntimeRoot,
    requireProject,
    loadRemoteProjectInstructions
  },
  resources: {
    notebook: {
      getProjectByCwd,
      status: (cwd) => jupyterServerRegistry.status(cwd),
      activePath: (cwd) => activeNotebookPathByProjectCwd.get(cwd),
      list: listProjectNotebooks
    },
    createApprovalExtensions: createSessionCreationExtensionFactories,
    approvalDependencies: sessionCreationApprovalDependencies,
    writeAppLog
  },
  linking: { recordRuntimeOrigin: registerRuntimeSessionOrigin },
  events: {
    publish: (payload) => sendToWindow(getActiveWindow(), IPC.agent.event, payload),
    subscribeToCreatedSession
  },
  cleanup: {
    getSessionControllerKey,
    abortAndDisposeSession,
    abortSessionWithoutCancellingApprovals,
    logUnexpectedError
  }
})
const getAgentSession: typeof rawGetAgentSession = (key, snapshot, control) => {
  idleSessionReaper.touch(key ?? sessionState.sessionKey)
  return rawGetAgentSession(key, snapshot, control)
}

const promptRunExecutionDeps: PromptRunExecutionDeps<PromptRunContext> = {
  lifecycle: { getPromptGeneration: promptRuns.generationFor.bind(promptRuns) },
  session: {
    getAgentSession,
    applyNextRunConfiguration,
    abortSession,
    abortSessionWithoutCancellingApprovals,
    linkRuntimeSessionPath: (context, session) => {
      linkPromptRunRuntimeSessionPath(
        context.runSessionKey,
        context.runSnapshot.cwd,
        context.promptRun,
        session
      )
    },
    recordMaterialization: (context) => {
      sessionState.recordPromptRunMaterialization(
        context.runSessionKey,
        context.stableSessionPath,
        sessionKeys.sameCanonical.bind(sessionKeys)
      )
    },
    hasUnfinishedPlan: (id) =>
      activePlanContinuationGate.hasUnfinishedPlan(id) ||
      hasUnfinishedKernelPlan(getPhiEngine(), id)
  },
  models: { selectableRuntimeModels },
  finalizeDeliverables: desktopDeliverables.finalizeDeliverables,
  timeline: { broadcastSessionTimelineEvent, logUnexpectedError }
}

const { submitPromptRun } = createPromptRunQueue({
  admission: { resolve: resolvePromptRunTarget, admit: admitPromptRun },
  start: {
    allocate: promptRunStart.allocate,
    allocateFollowUp: promptRunStart.allocateFollowUp,
    prepare: promptRunStart.prepare,
    prepareFollowUp: promptRunStart.prepareFollowUp
  },
  runs: {
    activeRun: (sessionKey) => promptRuns.activeRun(sessionKey),
    queueFor: (sessionKey) => promptRuns.queueFor(sessionKey),
    generationFor: (sessionKey) => promptRuns.generationFor(sessionKey),
    setQueue: (sessionKey, queue) => promptRuns.setQueue(sessionKey, queue),
    beginSubmission: (sessionKey) => promptRuns.beginPromptSubmission(sessionKey),
    endSubmission: (sessionKey, submission) => {
      promptRuns.endPromptSubmission(sessionKey, submission)
      remoteResourceReconciler.onSessionIdle(sessionKey)
    }
  },
  execution: {
    runner: runnerRegistry,
    execute: (context, signal, setResult) =>
      executePromptRunWithDeps(context, promptRunExecutionDeps, signal, setResult)
  },
  invalidation: {
    flushPending: async (sessionKey) => {
      await flushPendingInvalidation(sessionKey)
      await remoteResourceReconciler.ensureSyncedBeforePrompt(sessionKey)
    }
  },
  skills: {
    get: (phiSessionId) => loadedSkillNamesBySession.get(phiSessionId),
    set: (phiSessionId, names) => loadedSkillNamesBySession.set(phiSessionId, names),
    resolve: async (cwd) =>
      isRemoteResourceScope(cwd) ? await listRemoteProjectSkills(cwd) : await listSkills(cwd)
  },
  timeline: {
    append: (phiSessionId, event) => appendSessionEvent(phiSessionId, event),
    broadcast: (phiSessionId, event) => broadcastSessionTimelineEvent(phiSessionId, event),
    logUnexpected: (error) => logUnexpectedError(error),
    logSkillLookupFailure: (phiSessionId, error) =>
      writeAppLog({
        event: 'session_loaded_skills_unavailable',
        level: 'warn',
        sessionId: phiSessionId,
        metadata: { error: errorMessage(error) }
      })
  },
  events: {
    notifySessionChanged: () => notifySessionChanged(),
    flushContinuations: (phiSessionId, cancelled) =>
      flushPendingContinuations(phiSessionId, cancelled),
    scheduleTitle: (phiSessionId) => scheduleAutomaticSessionTitle(phiSessionId)
  },
  cleanup: {
    deleteActiveRun: (sessionKey, run) => deleteActivePromptRun(sessionKey, run)
  },
  sleep: { sync: () => syncPreventSleepBlocker() }
})

const automaticTitleJobs = new Map<string, Promise<void>>()
const titleRenameQueues = new Map<string, Promise<void>>()
const manualTitleRequests = new Set<string>()

function sessionTitleManifest(path: string): PhiSessionManifest {
  const id = phiSessionIdFromPath(path)
  const manifest = id ? findPhiSessionById(id) : findPhiSessionByRuntimePath(path)
  if (!manifest) throw new Error('请先打开该对话，再生成标题')
  return manifest
}

function sessionTitleContext(
  path: string,
  manifest = sessionTitleManifest(path)
): NonNullable<ReturnType<typeof collectSessionTitleContext>> & { manifest: PhiSessionManifest } {
  const context = collectSessionTitleContext(iterateSessionEvents(manifest.sessionId))
  if (!context) throw new Error('对话还没有可用于生成标题的内容')
  return { manifest, ...context }
}

// The title model follows the conversation: its explicit selection, or else the model the
// live session already resolved. An explicit selection that no longer resolves is an error.
async function resolveSessionTitleModel(
  key: string,
  selection: ModelSelection | null,
  signal: AbortSignal
): Promise<{ modelRuntime: ModelRuntime; model: RuntimeModel | undefined }> {
  const modelRuntime = await getAuthManager().getRuntime()
  signal.throwIfAborted()
  let model = selection ? resolveRuntimeModelSelection(modelRuntime, selection)?.model : undefined
  if (!selection) {
    const lifecycle = lifecycles.forKey(key)
    const record = lifecycle.currentRecord
    if (record) {
      const ready = await record.promise
      if (lifecycle.isCurrent(record)) model = ready.session.model
    }
    signal.throwIfAborted()
  }
  if (selection && !model) throw new Error('请先为对话配置可用模型')
  return { modelRuntime, model }
}

function getSessionTitleGenerator(): SessionTitleGenerator {
  if (runtime.window.cleanupStarted) throw new Error('标题生成服务已关闭')
  const cachedGenerator = runtime.caches.sessionTitleGenerator
  if (cachedGenerator) return cachedGenerator
  const generator = new SessionTitleGenerator({
    request: async ({ sessionPath, prompt, signal }) => {
      const manifest = sessionTitleManifest(sessionPath)
      const key = sessionKeys.createPhiKey(manifest.sessionId, manifest.cwd)
      const selection = sessionResolution.resolveSessionModelSelection(key, {
        path: sessionPath,
        cwd: manifest.cwd,
        permissionMode: manifest.permissionMode
      })
      const { modelRuntime, model } = await resolveSessionTitleModel(key, selection, signal)
      const cwd = getNoProjectTaskFolder()
      let streamedText = ''
      let replyFailed = false
      const { session } = await createAgentSession(
        {
          cwd,
          modelRuntime,
          ...(model ? { model } : {}),
          thinkingLevel: 'minimal',
          noTools: 'all',
          sessionManager: createInMemoryRuntimeSessionManager(cwd)
        },
        (summary) => {
          if (assistantErrorMessageFromEventSummary(summary)) replyFailed = true
          const event = isPhiMessageUpdateSummary(summary)
            ? summary.assistantMessageEvent
            : undefined
          if (event?.type === 'text_delta' && typeof event.delta === 'string') {
            streamedText += event.delta
          }
          const message = isPhiEventType(summary, 'message_end')
            ? summary.message
            : (event?.partial ?? event?.message)
          if ((message as { role?: string } | undefined)?.role === 'assistant') {
            const body = extractAssistantMessageText(message).trim()
            if (body) streamedText = body
          }
        },
        { signal, assertCurrent: () => signal.throwIfAborted() }
      )
      const abort = (): void => {
        void session.abort().catch(logUnexpectedError)
      }
      signal.addEventListener('abort', abort, { once: true })
      try {
        signal.throwIfAborted()
        await session.prompt(prompt, {
          expandPromptTemplates: false,
          userInitiated: true,
          skipCompactionCheck: true
        })
        signal.throwIfAborted()
        const assistant = session.messages.findLast(
          (message) => (message as { role?: string }).role === 'assistant'
        )
        const final = assistant as { stopReason?: string; errorMessage?: unknown } | undefined
        if (
          final?.stopReason === 'error' ||
          final?.stopReason === 'aborted' ||
          final?.errorMessage ||
          (replyFailed && final?.stopReason !== 'stop')
        )
          return ''
        return extractAssistantMessageText(assistant).trim() || streamedText.trim()
      } finally {
        signal.removeEventListener('abort', abort)
        await session.dispose()
      }
    }
  })
  runtime.caches.setSessionTitleGenerator(generator)
  return generator
}

function enqueueSessionTitleWrite<T>(path: string, write: () => Promise<T>): Promise<T> {
  const previous = titleRenameQueues.get(path) ?? Promise.resolve()
  const result = previous.then(write)
  const settled = result.then(
    () => {},
    () => {}
  )
  titleRenameQueues.set(path, settled)
  void settled.then(() => {
    if (titleRenameQueues.get(path) === settled) titleRenameQueues.delete(path)
  })
  return result
}

async function renameConversation(
  path: string,
  name: string,
  source: 'auto' | 'user'
): Promise<void> {
  const id = phiSessionIdFromPath(path)
  if (!id) {
    const current = await getCurrentResolvedSession()
    if (sessionState.sessionPath === path && current) {
      await current.session.sessionManager.setSessionName(name, source)
    } else {
      await renameSession(path, name)
    }
    return
  }

  const manifest = findPhiSessionById(id)
  if (!manifest) throw new Error('会话不存在')
  const rpc = Boolean(manifest.runtimeRef || manifest.projectLocation?.kind === 'ssh')
  if (rpc) {
    const key = sessionKeys.createKey(path, manifest.cwd)
    const captured = captureSessionControlTarget(key, manifest.sessionId, false, true, false)
    const ready = await captured.resolved()
    captured.assertCurrent()
    if (ready) {
      if (!ownsRemoteRuntimeSession(ready.session.runtimeSessionId))
        throw new Error('RPC rename requires an exact live attachment')
      const confirmed = await ready.session.sessionManager.setSessionName(name, source, captured)
      captured.assertCurrent()
      if (!confirmed) throw new Error('远程会话名称尚未确认')
    } else {
      if (manifest.runtimeRef) throw new Error('远程会话名称需要显式恢复后修改')
      await renameSession(path, name)
    }
  } else {
    await renameSession(path, name)
  }
  updateSessionManifest(id, { titleSource: source })
  notifySessionChanged()
}

function scheduleAutomaticSessionTitle(sessionId: string): void {
  if (runtime.window.cleanupStarted || automaticTitleJobs.has(sessionId)) return
  const path = phiOnlySessionPath(sessionId)
  const job = (async () => {
    const manifest = sessionTitleManifest(path)
    if (manifest.titleSource || manifest.runtimeRecoveryError) return
    const context = sessionTitleContext(path, manifest)
    const { userMessage, firstUserMessage } = context
    if (
      !hasSessionTitleTopic(userMessage) ||
      (manifest.title && messageContentTitleText(manifest.title) !== firstUserMessage)
    )
      return
    const target = captureSessionControlTarget(
      sessionKeys.createPhiKey(sessionId, manifest.cwd),
      sessionId,
      false,
      true,
      false
    )
    const title = await getSessionTitleGenerator().generate({ sessionPath: path, ...context })
    if (!title || runtime.window.cleanupStarted) return
    await enqueueSessionTitleWrite(path, async () => {
      if (runtime.window.cleanupStarted) return
      target.assertCurrent()
      const latest = findPhiSessionById(sessionId)
      if (
        !latest ||
        latest.titleSource ||
        latest.title !== manifest.title ||
        latest.runtimeRecoveryError ||
        manualTitleRequests.has(path) ||
        runnerRegistry.getActiveRun(sessionId)
      )
        return
      await renameConversation(path, title, 'auto')
    })
  })()
    .catch(() => {
      writeAppLog({ level: 'warn', event: 'session_auto_title_unavailable', sessionId })
    })
    .finally(() => {
      if (automaticTitleJobs.get(sessionId) === job) automaticTitleJobs.delete(sessionId)
    })
  automaticTitleJobs.set(sessionId, job)
}

function isUsableWindow(window: BrowserWindow | null): window is BrowserWindow {
  if (!window || window.isDestroyed()) return false
  const contents = window.webContents
  if (contents.isDestroyed()) return false
  if (typeof contents.isCrashed === 'function' && contents.isCrashed()) return false
  try {
    const frame = contents.mainFrame
    if (!frame) return false
    return typeof frame.isDestroyed === 'function' ? !frame.isDestroyed() : true
  } catch {
    return false
  }
}

function isDisposedFrameSendError(error: unknown): boolean {
  const message = errorMessage(error)
  return (
    message.includes('Render frame was disposed before WebFrameMain could be accessed') ||
    message.includes('Object has been destroyed')
  )
}

function sendToWindow(window: BrowserWindow | null, channel: string, ...args: unknown[]): boolean {
  if (!isUsableWindow(window)) return false
  try {
    const frame = window.webContents.mainFrame
    if (frame && typeof frame.send === 'function') frame.send(channel, ...args)
    else window.webContents.send(channel, ...args)
    return true
  } catch (error) {
    if (isDisposedFrameSendError(error)) return false
    throw error
  }
}
function sendToAllWindows(channel: string, ...args: unknown[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    sendToWindow(window, channel, ...args)
  }
}

function getActiveWindow(): BrowserWindow | null {
  const focusedWindow = BrowserWindow.getFocusedWindow()
  if (isUsableWindow(focusedWindow)) return focusedWindow
  return BrowserWindow.getAllWindows().find((window) => isUsableWindow(window)) ?? null
}

function notifyAnalysisNotebookDraftChanged(change: {
  source: string
  projectCwd: string
  path: string
  relativePath: string
  document: NotebookDocument
  savedRevision: string
  contentHash?: string
  changeKind?: string
  changedCellId?: string
  focusCellId?: string
}): void {
  sendToAllWindows(IPC.analysis.notebookDraftChanged, change)
}

function notifyAnalysisNotebookFileChanged(change: unknown): void {
  sendToAllWindows(IPC.analysis.notebookFileChanged, change)
}

function cancelPendingRunWaits(scope?: { sessionId: string; runId?: string }): void {
  cancelSessionRunWaits(scope)
}

const cancelSessionRunWaits = createSessionWaitCanceller(sendToAllWindows)

async function abortSession(session: AgentSessionInstance): Promise<void> {
  cancelPendingRunWaits()
  await session.abort()
}

async function abortSessionWithoutCancellingApprovals(
  session: AgentSessionInstance
): Promise<void> {
  await session.abort({ preserveApprovals: true })
}

const { capture: captureSessionControlTarget } = createSessionControlTarget<AgentSessionResult>({
  state: {
    currentSessionKey: () => sessionState.sessionKey,
    currentPayload: getCurrentSessionPayload,
    keys: {
      canonicalize: (key) => sessionKeys.canonicalize(key),
      sameCanonical: (left, right) => sessionKeys.sameCanonical(left, right),
      phiSessionIdFor: (key) => sessionKeys.phiSessionIdFor(key)
    },
    lifecycles: { forKey: (key) => lifecycles.forKey(key) },
    runs: {
      generationFor: (key) => promptRuns.generationFor(key),
      hasActiveRun: (key) => promptRuns.hasActiveRun(key),
      manualCompactionIds: promptRuns.manualCompactionIds
    },
    runnerActiveRun: (phiSessionId) => runnerRegistry.getActiveRun(phiSessionId)
  },
  sessions: {
    findById: (phiSessionId) => findPhiSessionById(phiSessionId),
    get: (key, snapshot, control) => getAgentSession(key, snapshot, control)
  },
  projects: {
    get: (projectId) => getProject(projectId),
    hostProfile: (profileId) => getRemoteHostProfile(profileId),
    connectionConfig: (profile) => remoteConnectionConfigForProfile(profile)
  }
})

function notifySessionChanged(): void {
  const payload = getCurrentSessionPayload()
  void runtime.workspaceServices.browserWorkspaceRegistry
    ?.setActiveSession(browserPresentationSessionId(payload.phiSessionId))
    .catch(() => {
      writeAppLog({ level: 'error', event: 'browser_presentation_transition_failed' })
    })
  sendToAllWindows(IPC.sessions.changed, payload)
}

function notifyProjectParallelRun(
  sessionGeneration: number,
  sessionPath: string | undefined,
  cwd: string,
  activeCount: number
): void {
  const window = getActiveWindow()
  sendToWindow(window, IPC.agent.event, {
    type: 'project_parallel_warning',
    sessionGeneration,
    sessionPath: sessionPath ?? null,
    cwd,
    activeCount
  })
}

const { stopPromptRun, stopAllPromptRuns } = createPromptRunStop<PromptRun, AgentSessionInstance>({
  runs: {
    advanceGeneration: (key) => promptRuns.advanceGeneration(key),
    activeRuns: () => promptRuns.activeRuns(),
    activeEntries: () => promptRuns.activeEntries(),
    cancelPendingSubmissions: (key) => promptRuns.cancelPendingPromptSubmissions(key),
    cancelAllPendingSubmissions: () => promptRuns.cancelAllPendingPromptSubmissions()
  },
  browser: { cancel: cancelBrowserRun, cleanup: cleanupBrowserRunTabs },
  agents: {
    stop: (phiSessionId) => {
      runnerRegistry.stopRun(phiSessionId)
      void cancelSessionWrapperJobs(phiSessionId).catch(logUnexpectedError)
    },
    stopAll: () => runnerRegistry.stopAll()
  },
  waits: { cancel: (scope) => cancelPendingRunWaits(scope) },
  sessions: { abort: abortSessionWithoutCancellingApprovals }
})

function safeCleanupStep(event: string, run: () => void | Promise<void>): Promise<void> {
  const onFailure = (): void => writeAppLog({ level: 'error', event })
  try {
    return Promise.resolve(run()).catch(onFailure)
  } catch {
    onFailure()
    return Promise.resolve()
  }
}

/**
 * Closing the window without quitting releases only what lives in the window. Conversations keep
 * running, and their approvals and questions wait for the window to reopen; quitting stops them.
 */
async function cleanupMainWindowInterface(): Promise<void> {
  await Promise.allSettled([
    disposeTerminalManager(),
    safeCleanupStep('notebook_watcher_cleanup_failed', () => notebookFileWatcher.dispose()),
    cleanupBrowserWorkspaceRegistry()
  ])
}

function cleanupMainWindowRuntime(): Promise<void> {
  return runtime.window.beginCleanup(
    () =>
      void safeCleanupStep('session_title_cleanup_failed', () =>
        runtime.caches.disposeSessionTitleGenerator()
      ),
    async () => {
      let promptShutdown = {
        browserCleanup: Promise.resolve(),
        runtimeAbort: Promise.resolve()
      }
      try {
        promptShutdown = stopAllPromptRuns()
      } catch {
        writeAppLog({ level: 'error', event: 'prompt_shutdown_failed' })
      }
      void promptShutdown.runtimeAbort.catch(() => {
        writeAppLog({ level: 'error', event: 'agent_runtime_abort_failed' })
      })
      await Promise.allSettled([
        promptShutdown.browserCleanup,
        disposeTerminalManager(),
        safeCleanupStep('notebook_watcher_cleanup_failed', () => notebookFileWatcher.dispose()),
        safeCleanupStep('jupyter_cleanup_failed', () => jupyterServerRegistry.disposeAll()),
        safeCleanupStep('remote_jupyter_cleanup_failed', disposeRemoteNotebookBackends),
        safeCleanupStep('remote_upload_cleanup_failed', () => remoteProjectUploads.dispose()),
        safeCleanupStep('chat_shell_cleanup_failed', backgroundJobOperations.dispose),
        safeCleanupStep('agent_session_cleanup_failed', async () => {
          idleSessionReaper.dispose()
          remoteResourceReconciler.dispose()
          try {
            await invalidateAgentSession()
          } finally {
            // Pending replays are scoped to this app process.
            clearPendingInvalidations()
          }
        }),
        safeCleanupStep('cursor_bridge_cleanup_failed', () => cursorH2Bridge.close())
      ])
      await Promise.allSettled([cleanupBrowserWorkspaceRegistry()])
    }
  )
}

async function applyNextRunConfiguration(
  session: AgentSessionInstance,
  sessionKey: string,
  snapshot: SessionSnapshot
): Promise<void> {
  const manifest = sessionResolution.findPhiManifestForSession(
    sessionKey,
    snapshot.path,
    snapshot.cwd
  )
  if (rejectsRoutedChange(session.runtimeSessionId, manifest, ownsRemoteRuntimeSession)) {
    const selection = sessionResolution.resolveSessionModelSelection(sessionKey, snapshot)
    if (
      !selection ||
      selection.providerId !== session.model?.provider ||
      selection.modelId !== session.model?.id ||
      selectionThinking(
        session.model!,
        sessionResolution.resolveSessionThinkingLevel(sessionKey, snapshot)
      ).phi !== session.thinkingLevel
    )
      throw new Error('RPC model/thinking changes require a supported remote control path')
    return
  }
  await session.setAutoCompactionSettings(manifest?.autoCompaction ?? {})
  const runtime = await getAuthManager().getRuntime()
  const modelSelection = sessionResolution.resolveSessionModelSelection(sessionKey, snapshot)
  if (modelSelection) {
    const resolvedModel = resolveRuntimeModelSelection(runtime, modelSelection)
    if (!resolvedModel) {
      throw new Error(`模型不可用: ${modelSelectionLabel(modelSelection)}`)
    }
    await session.setModel(resolvedModel.model)
  }
  await session.setThinkingLevel(
    sessionResolution.resolveSessionThinkingLevel(sessionKey, snapshot)
  )
}

function createMainBrowserWindow(): BrowserWindow {
  // Create the browser window.
  const window = new BrowserWindow({
    title: APP_NAME,
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    autoHideMenuBar: true,
    transparent: false,
    // macOS titleBarStyle paints a system sidebar material behind the left pane.
    // Use a frameless window and opt the traffic lights back in so the renderer
    // owns every background pixel.
    ...(process.platform === 'darwin' ? { frame: false } : {}),
    backgroundMaterial: 'none',
    // Hidden until the renderer supplies its selected theme and first content frame.
    backgroundColor: '#FFFFFF',
    icon: appIcon,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      sandbox: false
    }
  })
  runtime.window.setMainWindow(window)
  return window
}

function createMainWindowStartupCoordinator(
  window: BrowserWindow
): ReturnType<typeof createMainWindowStartup> {
  const startup = createMainWindowStartup(
    window,
    (reason) => {
      if (mainWindowRetention.isQuitting()) return
      finishStartupSplash(window)
      writeAppLog({ level: 'error', event: 'window_startup_failed', metadata: { reason } })
      const dialogCopy = nativeUiCopy(readAppSettings().uiLanguage)
      void dialog
        .showMessageBox({
          type: 'error',
          title: APP_NAME,
          message: dialogCopy.startupFailed,
          detail: dialogCopy.startupRecovery,
          buttons: [dialogCopy.reload, dialogCopy.close],
          defaultId: 0,
          cancelId: 1,
          noLink: true
        })
        .then(({ response }) => {
          if (mainWindowRetention.isQuitting() || window.isDestroyed()) return
          if (response === 0) {
            if (startup.retry()) window.webContents.reload()
          } else {
            mainWindowRetention.closeForReal(window)
          }
        })
        .catch(() => mainWindowRetention.closeForReal(window))
    },
    15_000,
    () => finishStartupSplash(window)
  )
  return startup
}

function registerMainWindowStartupHandlers(
  window: BrowserWindow,
  startup: ReturnType<typeof createMainWindowStartup>
): void {
  mainWindowStartups.set(window, startup)
  window.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) startup.fail('main-frame-load-failed')
  })
  window.webContents.on('render-process-gone', () => startup.fail('renderer-process-gone'))
  window.webContents.setBackgroundThrottling(false)
}

function registerMacMainWindowHandlers(window: BrowserWindow): void {
  if (process.platform === 'darwin') {
    window.setVibrancy(null)
    window.setWindowButtonVisibility(false)
    window.webContents.on('did-finish-load', () => {
      sendMainWindowFullscreenState(window, window.isFullScreen())
    })
    // In fullscreen the renderer hides its drawn traffic lights; hand the job back to macOS so the
    // native buttons slide in with the menu bar when the pointer reaches the top edge.
    window.on('enter-full-screen', () => {
      if (!window.isDestroyed()) window.setWindowButtonVisibility(true)
      sendMainWindowFullscreenState(window, true)
    })
    window.on('leave-full-screen', () => {
      if (!window.isDestroyed()) window.setWindowButtonVisibility(false)
      sendMainWindowFullscreenState(window, false)
    })
  }
}

function registerMainWindowLifecycleHandlers(
  window: BrowserWindow,
  startup: ReturnType<typeof createMainWindowStartup>
): void {
  window.once('ready-to-show', startup.painted)

  // Quitting runs the full cleanup from before-quit first; otherwise macOS only hides the window.
  window.on('close', (event) => {
    if (mainWindowRetention.handleClose(window, event) === 'hidden') return
    void cleanupMainWindowInterface()
  })

  window.on('closed', () => {
    startup.dispose()
    runtime.window.clearMainWindow(window)
  })
}

function registerMainWindowNavigationHandlers(window: BrowserWindow): void {
  window.webContents.setWindowOpenHandler((details) => {
    return routeBrowserAppShellWindowOpen({
      details,
      coordinator: browserIpcCoordinator,
      policyContext: browserPolicyContext(),
      openExternal: (url) => shell.openExternal(url)
    })
  })

  window.webContents.on('will-frame-navigate', (event) => {
    if (
      shouldBlockHtmlReportNavigation({
        isMainFrame: event.isMainFrame,
        frameName: event.frame?.name,
        url: event.url
      })
    ) {
      event.preventDefault()
    }
  })
}

function loadMainWindow(
  window: BrowserWindow,
  startup: ReturnType<typeof createMainWindowStartup>
): void {
  // Dev loads the electron-vite server (HMR) with a fresh cache; production loads the bundled html.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void loadFreshDevRenderer(window, process.env['ELECTRON_RENDERER_URL']).catch(() =>
      startup.fail('load-failed')
    )
  } else {
    void window
      .loadFile(join(import.meta.dirname, '../renderer/index.html'))
      .catch(() => startup.fail('load-failed'))
  }
}

function createWindow(): void {
  // A pending activation/menu callback must not create a window during quit, and
  // must not reset the cleanup state that before-quit already began.
  if (mainWindowRetention.isQuitting()) return
  runtime.window.resetCleanup()
  const window = createMainBrowserWindow()
  const startup = createMainWindowStartupCoordinator(window)
  registerMainWindowStartupHandlers(window, startup)
  registerMacMainWindowHandlers(window)
  registerMainWindowLifecycleHandlers(window, startup)
  registerMainWindowNavigationHandlers(window)
  loadMainWindow(window, startup)
}

registerNotebookOutputScheme()

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
function prepareStartupInterface(): void {
  try {
    configureSystemUiLanguage(app.getPreferredSystemLanguages())
  } catch {
    configureSystemUiLanguage([])
  }
  installNotebookOutputProtocol()
  applyDockIcon()
  applicationMenu = installApplicationMenu({
    isDev: is.dev,
    appName: APP_NAME,
    getUiLanguage: () => readAppSettings().uiLanguage,
    queueAction: queueMenuBarAction
  })
  runtime.window.setMenuBarController(
    createMacMenuBar({
      getUiLanguage: () => readAppSettings().uiLanguage,
      openWindow: showMainWindowFromMenuBar,
      queueAction: queueMenuBarAction,
      hideWindow: hideMainWindowFromMenuBar,
      canHideWindow: () => {
        const mainWindow = runtime.window.mainWindow
        return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible())
      },
      quit: () => app.quit()
    })
  )
}

function openStartupSplash(): ReturnType<typeof createStartupSplashWindow> {
  const settings = readAppSettings()
  return createStartupSplashWindow(
    (options) => new BrowserWindow(options),
    appIcon.isEmpty() ? '' : appIcon.toDataURL(),
    Date.now,
    settings.uiLanguage,
    mainWindowRetention.isQuitting,
    { palette: settings.themePalette, mode: settings.themeMode }
  )
}

function runStartupMaintenance(): void {
  const removedLogs = cleanupOldLogs()
  try {
    cleanupStalePackageStaging({ agentDir: AGENT_DIR })
  } catch (error) {
    writeAppLog({
      level: 'error',
      event: 'package_staging_cleanup_failed',
      metadata: { error: errorMessage(error) }
    })
  }
  logAppStarted(removedLogs, app.getVersion(), app.isPackaged)
  logServerConnections()
  migrateEnablementFromHistory(['create-wrapper'], { agentDir: AGENT_DIR })
  void warmOfficialRegistryCachesInBackground(AGENT_DIR)
}

function migrateStartupPluginEnablement(): void {
  migratePluginEnablement(AGENT_DIR, getRuntimeRoot)
}

function recoverStartupState(): void {
  // Domain packages are installed only after a catalog choice. Core runtime assets remain bundled.
  mkdirSync(sessionState.cwd, { recursive: true })
  recoverInterruptedPhiSessions()
  // Wrapper packages are installed from the catalogue only after a user choice.
  // Keep legacy user-authored wrappers available without seeding every bundled package.
  try {
    const migratedCustom = migrateLegacyCustomWrappers(AGENT_DIR)
    if (migratedCustom.length > 0) {
      writeAppLog({ event: 'wrapper_custom_migrated', metadata: { ids: migratedCustom } })
    }
    resetWrapperCompositionCatalogCache()
  } catch (error) {
    writeAppLog({
      level: 'error',
      event: 'wrapper_custom_migration_failed',
      metadata: { error: errorMessage(error) }
    })
  }
  void startLegacyBundledCleanup({ agentDir: AGENT_DIR, appVersion: app.getVersion() })
  // Fire-and-forget: resumes remote Slurm and detached runs left mid-flight by
  // the previous app session (see executor-slurm-reconcile.ts's doc comment).
  // Must never block startup — a network hiccup here shouldn't delay the window.
  void reconcileRemoteWrapperRuns().catch((error: unknown) => {
    writeAppLog({
      level: 'error',
      event: 'wrapper_remote_run_reconcile_failed',
      metadata: { error: errorMessage(error) }
    })
  })
  // Agent-started (wrapper_run) local runs cannot outlive the worker that owned
  // them: anything still non-terminal from the previous session is `lost`.
  try {
    const lost = markInterruptedCompositionRuns()
    if (lost > 0) {
      writeAppLog({ event: 'wrapper_composition_runs_marked_lost', metadata: { count: lost } })
    }
  } catch (error) {
    writeAppLog({
      level: 'error',
      event: 'wrapper_composition_run_reconcile_failed',
      metadata: { error: errorMessage(error) }
    })
  }
  // Remote runs are the exception: they kept running on the cluster while Phi was closed, so
  // watch them again (any that cannot be reached are recorded `lost`).
  void wrapperJobs
    .adoptRemoteRuns()
    .then((adopted) => {
      if (adopted > 0) {
        writeAppLog({ event: 'wrapper_remote_runs_adopted', metadata: { count: adopted } })
      }
    })
    .catch((error) => {
      writeAppLog({
        level: 'error',
        event: 'wrapper_remote_run_adopt_failed',
        metadata: { error: errorMessage(error) }
      })
    })
}

function configureStartupWindowDefaults(): void {
  electronApp.setAppUserModelId(APP_ID)
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })
}

function registerWindowAndFileIpc(): FilesIpcOptions {
  return registerAllWindowAndFileIpc({
    ipcMain,
    app,
    dialog,
    shell,
    agentDir: AGENT_DIR,
    browserIpcCoordinator,
    terminalIpcCoordinator,
    getMainWindowWebContents: () => runtime.window.mainWindow?.webContents ?? null,
    getActiveWindow,
    requireMainWindowRenderer,
    getWindowStartup: (window) => mainWindowStartups.get(window),
    recordPerfSnapshot: createMainPerfSnapshotRecorder({
      getSessionLifecyclesCount: () => lifecycles.entries().length,
      getIdleReaperStats: () => idleSessionReaper.stats(),
      getActivePromptRunsCount: () => promptRuns.activeRuns().length,
      getActiveRunnerRunsCount: () => runnerRegistry.activeCount,
      getQueuedRunnerRunsCount: () => runnerRegistry.queuedCount,
      writeLog: writeAppLog
    }),
    consumeMenuBarAction: () => runtime.window.consumeMenuBarAction(),
    getCurrentCwd: () => sessionState.cwd,
    getUiLanguage: () => readAppSettings().uiLanguage,
    getMacLaunchServicesHandlers: () => runtime.caches.macLaunchServicesHandlers,
    setMacLaunchServicesHandlers: (handlers) =>
      runtime.caches.setMacLaunchServicesHandlers(handlers)
  })
}

function registerRemoteFileAndWrapperIpc(
  filesIpcOptions: FilesIpcOptions
): Parameters<typeof registerWrapperInputUploadIpc>[0] {
  const remoteProjectUploadsIpcOptions = { ipcMain, uploads: remoteProjectUploads }
  registerRemoteProjectUploadPreparationIpc(remoteProjectUploadsIpcOptions)
  registerRemoteProjectUploadListIpc(remoteProjectUploadsIpcOptions)
  registerRemoteJupyterJobsIpc({ ipcMain, jobs: remoteJupyterStartJobs })
  registerRemoteProjectUploadControlIpc(remoteProjectUploadsIpcOptions)
  const wrappersIpcOptions = {
    ipcMain,
    lifecycle: { logUnexpectedError },
    workspace: { agentDir: AGENT_DIR },
    session: {
      getCurrent: () => ({
        key: sessionState.sessionKey,
        path: sessionState.sessionPath,
        cwd: sessionState.cwd
      }),
      findPhiManifestForSession: sessionResolution.findPhiManifestForSession,
      resolveRecoverableJobOrigin: sessionOrigins.resolveRecoverableJobOrigin
    },
    execution: { environmentBuilds, wrapperJobs },
    uploads: remoteProjectUploads,
    windows: { getActiveWindow }
  }
  registerWrapperInputUploadIpc(wrappersIpcOptions)
  registerWorkspaceFileIpc({
    ipcMain,
    dialog,
    shell,
    getUiLanguage: () => readAppSettings().uiLanguage,
    requireRenderer: requireMainWindowRenderer,
    requireLocalWorkspaceRoot: (rootPath) => {
      if (
        isRemoteResourceScope() ||
        resolve(rootPath) !== resolve(sessionState.cwd) ||
        isRemoteProjectAnchorPath(rootPath, AGENT_DIR)
      ) {
        throw new Error('只能修改当前本地工作区中的文件')
      }
    },
    observeRemote: (projectId, operation) => remoteConnectionTracker.observe(projectId, operation),
    downloads: wrapperResultDownloads
  })
  registerFilePreviewIpc(filesIpcOptions)
  registerRemoteWorkspaceIpc({
    ipcMain,
    remote: {
      observe: (projectId, operation) => remoteConnectionTracker.observe(projectId, operation),
      requestProjectId: remoteRequestProjectId,
      connectWorkspaceHost: connectRemoteWorkspaceHost
    }
  })
  registerWrapperResultsIpc({
    ipcMain,
    windows: { getActiveWindow, requireMainWindowRenderer },
    remote: {
      observe: (projectId, operation) => remoteConnectionTracker.observe(projectId, operation),
      requestProjectId: remoteRequestProjectId
    },
    reads: wrapperResultReadControl,
    downloads: wrapperResultDownloads
  })
  registerFileBrowsingIpc(filesIpcOptions)
  registerMoleculesIpc({ ipcMain })
  return wrappersIpcOptions
}

function registerAgentIpc(): void {
  const promptTargetControlOptions: PromptTargetControlOptions = {
    state: {
      getCurrentSessionPath: () => sessionState.sessionPath,
      getCurrentCwd: () => sessionState.cwd,
      sessionPermissionModes: preferences.permissionModes
    },
    identity: {
      createPhiSessionKey: sessionKeys.createPhiKey.bind(sessionKeys),
      createSessionKey: sessionKeys.createKey.bind(sessionKeys),
      linkPhiManagedSessionKey: sessionKeyLinking.linkPhiManagedSessionKey,
      setPhiSessionIdForKey: sessionKeys.setPhiSessionId.bind(sessionKeys),
      resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys)
    },
    lifecycle: {
      getLifecycleForKey: lifecycles.forKey.bind(lifecycles),
      getCurrentLifecycle: () => lifecycles.forKey(sessionState.sessionKey),
      disposeAndSwitchSession,
      openRuntimeSessionManager,
      resolveSessionPermissionMode: sessionResolution.resolveSessionPermissionMode
    }
  }
  const agentIpcOptions: AgentIpcOptions = {
    ipcMain,
    state: {
      getCurrentSessionKey: () => sessionState.sessionKey,
      getCurrentSessionPath: () => sessionState.sessionPath,
      getCurrentCwd: () => sessionState.cwd,
      getCurrentPermissionMode: () => sessionState.permissionMode,
      resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
      runtimeSessionPath: sessionKeyLinking.runtimeSessionPath
    },
    prompt: {
      parseTarget: (input) => parsePromptTarget(input, () => sessionState.cwd),
      alignCurrentSessionToTarget: (input) =>
        alignCurrentSessionToPromptTarget(input, promptTargetControlOptions),
      submit: submitPromptRun
    },
    stop: {
      advancePromptGeneration: promptRuns.advanceGeneration.bind(promptRuns),
      cancelPendingPromptSubmissions: promptRuns.cancelPendingPromptSubmissions.bind(promptRuns),
      getActivePromptRun: promptRuns.activeRun.bind(promptRuns),
      getPhiSessionIdForKey: sessionKeys.phiSessionIdFor.bind(sessionKeys),
      getManualCompactionOperation: (sessionId) =>
        promptRuns.manualCompactionOperations.get(sessionId),
      stopPromptRun: (sessionKey, run, invalidateGeneration) =>
        stopPromptRun(sessionKey, run as PromptRun, invalidateGeneration)
    },
    agentRuns: {
      control: {
        resolveRecoverableJobOrigin: sessionOrigins.resolveRecoverableJobOrigin,
        findPhiSessionById,
        ownsRemoteRuntimeSession,
        resolveOriginSession: sessionOrigins.resolveOriginSession,
        hasEngineSession: (sessionId) => getPhiEngine().sessions.has(sessionId),
        currentRuntimeOriginScope: sessionOrigins.currentRuntimeOriginScope,
        steer: (params) => getPhiEngine().agentRuns.steer(params),
        stop: (params) => getPhiEngine().agentRuns.stop(params)
      },
      persistence: {
        resolveOriginSession: sessionOrigins.resolveOriginSession,
        appendSessionEvent: (phiSessionId, event) => appendSessionEvent(phiSessionId, event),
        redactSensitiveText,
        sendRunEventToWindow,
        logUnexpectedError,
        recordSubagentSteer: (parentSessionId, childRunKey, text) =>
          subagentTranscriptStore.recordSteer(parentSessionId, childRunKey, text)
      }
    }
  }
  registerAgentPromptIpc(agentIpcOptions)
  registerWorkspaceChangesIpc({ ipcMain })
  registerAgentRunControlIpc(agentIpcOptions)
  registerSubagentTranscriptIpc({ ipcMain, store: subagentTranscriptStore })
  registerDesktopPlanRunIpc({
    ipcMain,
    getPhiEngine,
    cancelSessionWrapperJobs,
    logUnexpectedError,
    readSessionEvents,
    getCurrentPhiSessionId: () => getCurrentSessionPayload().phiSessionId,
    getKernelRuntimeRef: (phiSessionId) => findPhiSessionById(phiSessionId)?.kernelRuntimeRef,
    loadCurrentSession: async () => {
      const { sessionKey, sessionPath: path, cwd, permissionMode } = sessionState
      await getAgentSession(sessionKey, { path, cwd, permissionMode })
    }
  })
}

function registerApplicationAndModelIpc(): void {
  registerAuthIpc({ ipcMain, invalidateAgentSession })

  registerAppIpc({
    ipcMain,
    app,
    shell,
    updatesDir: join(AGENT_DIR, 'updates'),
    getMainWindow: getActiveWindow
  })
  registerSettingsIpc({
    ipcMain,
    agentDir: AGENT_DIR,
    syncPreventSleepBlocker,
    onMaxConcurrentRunsChanged: (limit) => runnerRegistry.setMaxActiveRuns(limit),
    onUiLanguageChanged: () => applicationMenu?.rebuild()
  })

  registerEnvironmentIpc({
    ipcMain,
    environment: backgroundEnvironment,
    getActiveWindow,
    dialog,
    getUiLanguage: () => readAppSettings().uiLanguage
  })
  registerManagedEnvironmentsIpc({
    ipcMain,
    agentDir: AGENT_DIR,
    builds: environmentBuilds
  })
  const modelSelectionTarget = {
    getCurrentSessionKey: () => sessionState.sessionKey,
    getCurrentCwd: () => sessionState.cwd,
    resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
    getPhiSessionIdForKey: sessionKeys.phiSessionIdFor.bind(sessionKeys),
    findPhiSessionById,
    getCurrentLifecycle: () => lifecycles.forKey(sessionState.sessionKey),
    sameCanonicalSessionKey: sessionKeys.sameCanonical.bind(sessionKeys),
    hasActivePromptRun: promptRuns.hasActiveRun.bind(promptRuns),
    getActiveSessionRun: (sessionId: string) => runnerRegistry.getActiveRun(sessionId)
  }
  const modelSessionState = {
    getCurrentSessionPath: () => sessionState.sessionPath,
    getCurrentPermissionMode: () => sessionState.permissionMode,
    getSelectedModel: () => sessionState.selectedModel,
    getDefaultThinkingLevel: () => selectedThinkingLevel,
    setDefaultThinkingLevel: (level: ThinkingLevel) => {
      selectedThinkingLevel = level
    },
    sessionModelSelections: preferences.modelSelections,
    sessionThinkingLevels: preferences.thinkingLevels
  }
  const modelSelectionRequests = {
    nextModelSelectionRequest: () => sessionState.nextModelSelectionRequest(),
    rememberModelSelection: (request: number, model: ModelSelection | null) =>
      sessionState.rememberModelSelection(request, model, writeLastSelectedModel)
  }
  const modelSelectionOperations = {
    resolveRuntimeModelSelection,
    resolveSessionThinkingLevel: sessionResolution.resolveSessionThinkingLevel
  }
  registerModelsIpc({
    ipcMain,
    selectionTarget: modelSelectionTarget,
    sessionState: modelSessionState,
    requests: modelSelectionRequests,
    models: {
      ...modelSelectionOperations,
      selectableRuntimeModels,
      resolveSessionModelSelection: sessionResolution.resolveSessionModelSelection
    }
  })
  registerThinkingIpc({
    ipcMain,
    selectionTarget: modelSelectionTarget,
    sessionState: modelSessionState,
    models: modelSelectionOperations
  })
}

function createCurrentContextUsageOptions(): CurrentContextUsageOptions {
  return {
    getCurrentPayload: getCurrentSessionPayload,
    getCurrentSessionKey: () => sessionState.sessionKey,
    getCurrentSessionPath: () => sessionState.sessionPath,
    getCurrentCwd: () => sessionState.cwd,
    getCurrentPermissionMode: () => sessionState.permissionMode,
    findPhiManifestForSession: sessionResolution.findPhiManifestForSession,
    runtimeSessionPathForSnapshot,
    getCurrentLifecycle: () => lifecycles.forKey(sessionState.sessionKey),
    getAgentSession
  }
}

function createCurrentSessionPayloadMessagesOptions(): CurrentSessionPayloadMessagesOptions {
  return {
    getCurrentPayload: getCurrentSessionPayload,
    getCurrentSessionKey: () => sessionState.sessionKey,
    getPhiSessionIdForKey: sessionKeys.phiSessionIdFor.bind(sessionKeys),
    getCurrentLifecycle: () => lifecycles.forKey(sessionState.sessionKey),
    getCurrentResolvedSession
  }
}

function createSessionCompactionControlOptions(): SessionCompactionControlOptions {
  return {
    workspace: { agentDir: AGENT_DIR },
    state: {
      getCurrentPayload: getCurrentSessionPayload,
      getCurrentSessionKey: () => sessionState.sessionKey,
      getCurrentSessionPath: () => sessionState.sessionPath,
      getCurrentCwd: () => sessionState.cwd,
      getCurrentPermissionMode: () => sessionState.permissionMode,
      manualCompactionIds: promptRuns.manualCompactionIds,
      manualCompactionOperations: promptRuns.manualCompactionOperations
    },
    sessions: {
      findPhiManifestForSession: sessionResolution.findPhiManifestForSession,
      runtimeSessionPathForSnapshot,
      ensurePhiSessionId: sessionKeyLinking.ensurePhiSessionId,
      hasActivePromptRun: promptRuns.hasActiveRun.bind(promptRuns),
      captureSessionControlTarget,
      getSessionGeneration: (sessionKey) => lifecycles.forKey(sessionKey).currentGeneration
    },
    events: {
      sendToAllWindows,
      notifySessionChanged,
      logUnexpectedError,
      flushPendingContinuations
    }
  }
}

type SessionsIpcOptions = Parameters<typeof registerSessionsIpc>[0]
function createSessionsIpcOptions(
  currentContextUsageOptions: CurrentContextUsageOptions,
  currentSessionPayloadMessagesOptions: CurrentSessionPayloadMessagesOptions,
  sessionCompactionControlOptions: SessionCompactionControlOptions
): SessionsIpcOptions {
  return {
    ipcMain,
    state: {
      getCurrentSessionKey: () => sessionState.sessionKey,
      getCurrentSessionPath: () => sessionState.sessionPath,
      getCurrentCwd: () => sessionState.cwd,
      getCurrentPermissionMode: () => sessionState.permissionMode,
      setCurrentPermissionMode: (permissionMode) => sessionState.setPermissionMode(permissionMode),
      nextSessionSwitchRequest: () => sessionState.nextSessionSwitchRequest(),
      getSessionSwitchRequest: () => sessionState.sessionSwitchRequest,
      sessionPermissionModes: preferences.permissionModes,
      loadedSkillNamesBySession
    },
    reads: {
      getNoProjectTaskFolder,
      getCurrentSessionPayload,
      getCurrentSessionPayloadWithMessages: () =>
        getCurrentSessionPayloadWithMessages(currentSessionPayloadMessagesOptions),
      getCurrentContextUsage: () => getCurrentContextUsage(currentContextUsageOptions)
    },
    compaction: {
      getSettings: (target) =>
        getCurrentAutoCompactionSettings(target, sessionCompactionControlOptions),
      setSettings: (target, patch) =>
        setCurrentAutoCompactionSettings(target, patch, sessionCompactionControlOptions),
      compact: (target) => compactCurrentSession(target, sessionCompactionControlOptions)
    },
    workModeActivity: planExecution.workModeActivity,
    identity: {
      createSessionKey: sessionKeys.createKey.bind(sessionKeys),
      resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
      setPhiSessionIdForKey: sessionKeys.setPhiSessionId.bind(sessionKeys),
      getPhiSessionIdForKey: sessionKeys.phiSessionIdFor.bind(sessionKeys),
      findPhiManifestForSession: sessionResolution.findPhiManifestForSession,
      runtimeSessionPath: sessionKeyLinking.runtimeSessionPath,
      originForRuntimeSession: sessionKeys.originFor.bind(sessionKeys)
    },
    lifecycle: {
      createPhiManagedSession,
      disposeAndSwitchSession,
      openRuntimeSessionManager,
      resolveSessionPermissionMode: sessionResolution.resolveSessionPermissionMode,
      getLifecycleForKey: lifecycles.forKey.bind(lifecycles),
      getAgentSession,
      cleanupSessionRecord,
      clearPendingInvalidation,
      waitForSessionCleanup: lifecycles.waitForCleanup.bind(lifecycles)
    },
    status: {
      runnerGetActiveRun: (sessionId) => runnerRegistry.getActiveRun(sessionId),
      activePromptEntries: () => promptRuns.activeEntries(),
      stopPromptRun: (sessionKey, run) => stopPromptRun(sessionKey, run as PromptRun),
      getSessionStatusPayload,
      notifySessionChanged
    },
    remote: {
      scheduleRemoteProjectCheck,
      observeRemote: (projectId, operation) => remoteConnectionTracker.observe(projectId, operation)
    },
    browser: {
      getRegistry: () => runtime.workspaceServices.browserWorkspaceRegistry
    },
    titles: {
      getGenerator: getSessionTitleGenerator,
      getGeneratorIfCreated: () => runtime.caches.sessionTitleGenerator,
      context: (path) => sessionTitleContext(path),
      manualRequests: manualTitleRequests,
      enqueueWrite: enqueueSessionTitleWrite,
      renameConversation
    },
    windows: { getActiveWindow, requireMainWindowRenderer }
  }
}
function registerSessionIpc(): void {
  const currentContextUsageOptions = createCurrentContextUsageOptions()
  const currentSessionPayloadMessagesOptions = createCurrentSessionPayloadMessagesOptions()
  const sessionCompactionControlOptions = createSessionCompactionControlOptions()
  registerSessionsIpc(
    createSessionsIpcOptions(
      currentContextUsageOptions,
      currentSessionPayloadMessagesOptions,
      sessionCompactionControlOptions
    )
  )
}

function registerProjectAndAnalysisIpc(): void {
  const projectsIpcOptions: ProjectsIpcOptions = {
    ipcMain,
    windows: { getActiveWindow, requireMainWindowRenderer },
    workspace: {
      agentDir: AGENT_DIR,
      getTerminalManager: () => runtime.workspaceServices.terminalManager
    },
    projects: {
      requireProject,
      applyCurrentPermissionMode: (id, project, permissionMode, updatedSessionKeys) =>
        sessionState.applyProjectPermissionMode(id, project, permissionMode, {
          findPhiManifestForSession: sessionResolution.findPhiManifestForSession,
          resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
          sessionPermissionModes: preferences.permissionModes,
          notifySessionChanged,
          updatedSessionKeys
        }),
      resolveRuntimeModelSelection,
      remoteRuntimeRoot: projectRemoteRuntimeRoot
    },
    sessions: {
      createLocal: createPhiManagedSession,
      createRemote: createRemoteManagedSession,
      switchTo: disposeAndSwitchSession
    },
    notebooks: { disposeRemoteBackend: disposeRemoteNotebookBackend },
    remote: {
      checkConnection: (sessionId, projectId, options) =>
        remoteConnectionTracker.check(sessionId, projectId, options),
      scheduleProjectCheck: scheduleRemoteProjectCheck
    }
  }
  registerProjectsIpc(projectsIpcOptions)
  registerMemoryIpc({ ipcMain, workspace: { agentDir: AGENT_DIR }, projects: { requireProject } })
  registerProjectsRemoteHostsIpc(projectsIpcOptions)
  registerRemoteIpc({ ipcMain })
  registerProjectsSessionsIpc(projectsIpcOptions)
  registerAnalysisIpc({
    ipcMain,
    notebooks: {
      resolveWorkspaceByCwd: resolveAnalysisWorkspaceByCwd,
      operations: analysisNotebookOperations,
      activePathByProjectCwd: activeNotebookPathByProjectCwd,
      activeRemoteNotebookBackends
    },
    jupyter: {
      getCurrentCwd: () => sessionState.cwd,
      isRemoteAnalysisCwd,
      serverRegistry: jupyterServerRegistry,
      localSessions: notebookSessionRegistry,
      executor: notebookExecutor,
      fileWatcher: notebookFileWatcher,
      ensureServerReady: ensureJupyterServerReady,
      waitForEnvironmentReady: () => backgroundEnvironment.waitUntilReady()
    },
    generation: analysisNotebookCodeGenerator
  })
  registerToolIpc({
    ipcMain,
    resolveToolApproval,
    requireMainWindowRenderer,
    showPendingRequests: (window) => {
      showPendingApprovals(window)
      showPendingAgentUserInteractions(window)
    }
  })
  registerAgentInteractionIpc({
    ipcMain,
    requireMainWindowRenderer,
    resolveAgentUserInteraction
  })
}

function registerPluginAndPackageIpc(): void {
  registerPluginInstallJobsIpc({ ipcMain, pluginInstallJobs })
  registerPhiPluginIpc({
    ipcMain,
    lifecycle: {
      invalidateAgentSession: invalidateResourceSessions,
      notifyResourcesChanged,
      logUnexpectedError
    },
    workspace: { agentDir: AGENT_DIR },
    plugins: { installedPluginNamespace, environmentBuilds, installJobs: pluginInstallJobs },
    windows: { getActiveWindow }
  })
  const packagesIpcOptions = {
    ipcMain,
    lifecycle: {
      getAppVersion: () => app.getVersion(),
      invalidateAgentSession: invalidateResourceSessions,
      notifyResourcesChanged
    },
    workspace: { agentDir: AGENT_DIR },
    windows: { getActiveWindow },
    plugins: { installedPluginNamespace, environmentBuilds, installJobs: pluginInstallJobs },
    packages: {
      officialContentSourceOptions,
      knownContentSourceOptions,
      loadPackageRegistries
    },
    updates: {
      refreshCachedPackageUpdates,
      packageUpdateViews,
      replaceCachedPackageUpdates: (updates) => runtime.caches.replaceCachedPackageUpdates(updates)
    }
  }
  registerPackageCatalogIpc(packagesIpcOptions)
  registerGithubSourceIpc({
    ipcMain,
    workspace: { agentDir: AGENT_DIR },
    sources: { officialRegistryFetch },
    updates: {
      clearCachedPackageUpdates: () => runtime.caches.clearCachedPackageUpdates(),
      sendNoAvailableUpdates: () => {
        const mainWindow = runtime.window.mainWindow
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.packages.updatesAvailable, [])
        }
      }
    }
  })
  registerPackageOperationsIpc(packagesIpcOptions)
}

function registerSkillAgentAndMcpIpc(
  wrappersIpcOptions: ReturnType<typeof registerRemoteFileAndWrapperIpc>
): void {
  registerSkillsIpc({
    ipcMain,
    lifecycle: {
      invalidateAgentSession: invalidateResourceSessions,
      invalidateMcpSession: () => invalidateAgentSession(),
      getAppVersion: () => app.getVersion(),
      notifyResourcesChanged
    },
    workspace: {
      agentDir: AGENT_DIR,
      getCurrentCwd: () => sessionState.cwd,
      isRemoteResourceScope,
      remoteSkillProjectContext,
      listRemoteProjectSkills
    },
    plugins: { installedPluginNamespace }
  })
  registerAgentsIpc({
    ipcMain,
    lifecycle: { invalidateAgentSession: invalidateResourceSessions },
    workspace: {
      agentDir: AGENT_DIR,
      bundledDir: getBundledAgentsDir(),
      getCurrentCwd: () => sessionState.cwd,
      currentRemoteAnalysisProject,
      isRemoteResourceScope
    }
  })
  registerMcpIpc({
    ipcMain,
    lifecycle: {
      getAppVersion: () => app.getVersion(),
      invalidateAgentSession,
      sendToAllWindows
    },
    workspace: {
      agentDir: AGENT_DIR,
      getCurrentCwd: () => sessionState.cwd,
      isRemoteResourceScope,
      resolveRemoteProjectContext: remoteSkillProjectContext
    },
    packages: {
      loadPackageRegistries,
      officialContentSourceOptions,
      environmentBuilds
    },
    customAuthorization: {
      pending: pendingCustomMcpAuthorizations,
      parseUrl: customMcpAuthUrl,
      configDigest: customMcpConfigDigest
    }
  })
  registerWrapperPlanIpc(wrappersIpcOptions)
}

function registerWrapperJobsAndPersonaIpc(
  wrappersIpcOptions: ReturnType<typeof registerRemoteFileAndWrapperIpc>
): void {
  registerEnvironmentBuildsIpc({ ipcMain, environmentBuilds })
  registerJobsIpc({ ipcMain, operations: backgroundJobOperations, requireMainWindowRenderer })
  registerWrapperRunIpc(wrappersIpcOptions)

  registerPersonaIpc({
    ipcMain,
    appName: APP_NAME,
    lifecycle: { invalidateAgentSession, logUnexpectedError },
    generation: {
      generatePersonaMarkdown: (description, control) =>
        generatePersonaMarkdownForIpc(description, control, {
          getSelectedModel: () => sessionState.selectedModel,
          getNoProjectTaskFolder,
          text: {
            extractAssistantText: extractAssistantMessageText,
            extractMessageText,
            lastAssistantMessageFrom
          }
        })
    },
    rpc: {
      getCurrentSessionKey: () => sessionState.sessionKey,
      resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
      getPhiSessionIdForKey: sessionKeys.phiSessionIdFor.bind(sessionKeys),
      findPhiSessionById,
      captureSessionControlTarget
    }
  })
}

function openInitialWindow(): void {
  if (mainWindowRetention.isQuitting()) return
  createWindow()
  scheduleStartupPackageUpdateCheck({
    refreshCachedPackageUpdates,
    getMainWindow: () => runtime.window.mainWindow
  })
}

function registerAppActivationHandler(): void {
  app.on('activate', function () {
    if (mainWindowRetention.isQuitting()) return
    applyDockIcon()
    // macOS only hides a closed main window (main-window-retention.ts): bring that one back.
    const mainWindow = runtime.window.mainWindow
    if (mainWindow && !mainWindow.isDestroyed()) showMainWindowFromMenuBar()
    else if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

export const startup = app.whenReady().then(async () => {
  if (mainWindowRetention.isQuitting()) return
  prepareStartupInterface()
  const startupSplashWindow = await openStartupSplash()
  // The quit request may have arrived while the splash was loading. The local
  // splash is not registered in runtime.window yet, so before-quit could not close
  // it. Abort the rest of startup and release it here rather than creating the
  // main window during shutdown.
  if (mainWindowRetention.isQuitting()) {
    if (startupSplashWindow && !startupSplashWindow.isDestroyed()) startupSplashWindow.close()
    return
  }
  runtime.window.setStartupSplashWindow(startupSplashWindow)
  runStartupMaintenance()
  migrateStartupPluginEnablement()
  recoverStartupState()
  configureStartupWindowDefaults()
  const filesIpcOptions = registerWindowAndFileIpc()
  const wrappersIpcOptions = registerRemoteFileAndWrapperIpc(filesIpcOptions)
  registerAgentIpc()
  registerApplicationAndModelIpc()
  registerSessionIpc()
  registerProjectAndAnalysisIpc()
  registerPluginAndPackageIpc()
  startTeamPackDesktop({ requireMainWindowRenderer, getActiveWindow, sendToAllWindows })
  registerSkillAgentAndMcpIpc(wrappersIpcOptions)
  registerWrapperJobsAndPersonaIpc(wrappersIpcOptions)
  openInitialWindow()
  registerAppActivationHandler()
})

let startupFailed = false
export function stopAfterStartupFailure(): void {
  startupFailed = true
  app.quit()
}

app.on('before-quit', () => mainWindowRetention.markQuitting()) // before cleanup: close, not hide
app.on(
  'before-quit',
  createBeforeQuitHandler({
    beginShutdown: () => {
      void safeCleanupStep('startup_splash_cleanup_failed', () => finishStartupSplash(null))
      void safeCleanupStep('menu_bar_cleanup_failed', () =>
        runtime.window.destroyMenuBarController()
      )
      // Stop local wrapper runs; detach remote runs so the next app launch can resume watching them.
      void safeCleanupStep('wrapper_shutdown_failed', () => wrapperJobs.shutdown())
      void safeCleanupStep('continuation_scheduler_cleanup_failed', () =>
        continuationScheduler.dispose()
      )
      void safeCleanupStep('power_blocker_cleanup_failed', () => {
        const blockerId = runtime.caches.preventSleepBlockerId
        if (blockerId !== null && powerSaveBlocker.isStarted(blockerId)) {
          powerSaveBlocker.stop(blockerId)
          runtime.caches.clearPreventSleepBlockerId()
        }
      })
    },
    cleanup: async () => {
      await Promise.all([
        cleanupMainWindowRuntime(),
        safeCleanupStep('environment_scan_cleanup_failed', () => backgroundEnvironment.dispose()),
        safeCleanupStep('team_source_service_cleanup_failed', closeTeamPackDesktop)
      ])
    },
    quit: () => (startupFailed ? app.exit(1) : app.quit()),
    timeoutMs: APP_QUIT_CLEANUP_TIMEOUT_MS
  })
)

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
