import type { BackgroundAgentJob } from '../../shared/backgroundJobTypes'
import type { PlanRunState, PlanRunTimelineStepSnapshot } from '../../shared/planRunTypes'
import {
  planStepSessionTitle,
  resolveJobAgentExecutionItem,
  resolvePlanStepExecutionItem,
  subagentSessionTab
} from './features/workspace/lib/subagentTabs'
import type { AgentExecutionItem } from './lib/agentExecutionTypes'
import { appCopy } from './lib/appCopy'
import { registerAppSnackbarHandler } from './lib/appSnackbar'
import { installRendererPerfDiagnostics, recordAppShellRender } from './lib/rendererPerfDiagnostics'
import { lookupProjectIdForSession, unregisterSessionProject } from './lib/projectSessionRefresh'
import { evictProjectSessionFromCache } from './components/session-sidebar/projectSessionLoading'
import {
  browserPresentationSessionId,
  HUMAN_BROWSER_SESSION_GENERATION
} from '../../shared/browserSessionScope'
import { useWorkspaceFileActions } from './features/file-preview/hooks/useWorkspaceFileActions'
import { useFilePathOpeners } from './features/file-preview/hooks/useFilePathOpeners'
import { resourceActionMessages, resourceUi } from './lib/resourceUi'
import { getUiLanguage, useUiLanguage } from './lib/i18n'
import { enUS, zhCN } from '@mui/material/locale'
import { useShallow } from 'zustand/react/shallow'
import {
  textFileHasUnsavedChanges,
  useTextFileDrafts
} from './features/file-preview/lib/textFileDrafts'
import type { NotebookViewStateStore } from './features/analysis/lib/notebookViewState'
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent
} from 'react'
import {
  Box,
  Button,
  CssBaseline,
  createTheme,
  Stack,
  ThemeProvider,
  Typography
} from '@mui/material'
import type { WrapperCompositionCatalogItem } from '../../shared/wrapperCompositionManifestTypes'
import type { RemoteProjectCreateInput } from '../../shared/projectLocation'
import type { SaveEmpiricalMemoryInput } from '../../shared/projectMemoryTypes'
import { MAX_PROMPT_IMAGES, type PromptImageInput } from '../../shared/promptImageTypes'
import type { PackageRegistryEntryView } from '../../shared/packageManagerTypes'
import { sidebarStateForFileOpenConversationLayout } from './features/chat/lib/fileOpenConversationLayout'
import { AppResizeSeparator } from './components/app-shell/AppResizeSeparator'
import { AppWindowChrome } from './components/app-shell/AppWindowChrome'
import { WorkspaceView } from './features/workspace/WorkspaceView'
import {
  viewAfterLastFileTab,
  workspaceViewModeFor
} from './features/workspace/lib/workspaceViewMode'
import { useWorkspaceTabNavigation } from './features/workspace/hooks/useWorkspaceTabNavigation'
import { useAppDialogs } from './lib/app-shell/useAppDialogs'
import { useAppSettings } from './lib/app-shell/useAppSettings'
import { useEnvironmentSettings } from './lib/app-shell/useEnvironmentSettings'
import { remoteHostProbeStore } from './features/wrapper/lib/remoteHostProbeStore'
import { usePanelRequests } from './lib/app-shell/usePanelRequests'
import { useAppCommands } from './lib/app-shell/useAppCommands'
import { useAppBootstrap } from './lib/app-shell/useAppBootstrap'
import { useRunningJupyterRuntimes } from './lib/app-shell/useRunningJupyterRuntimes'
import { agentEventTranscript, replaceAgentEventMessages } from './lib/agentEventReducer'
import {
  cachedSessionHistoryHasStaleForegroundWork,
  shouldRestoreCachedSessionHistory,
  type IncompleteSessionHistorySnapshot
} from './lib/app-shell/sessionHistoryRestore'
import { useRestoreIncompleteSessionHistory } from './lib/app-shell/useRestoreIncompleteSessionHistory'
import {
  activeHistorySelection,
  useSessionHistoryPaging
} from './lib/app-shell/useSessionHistoryPaging'
import { sameHistorySelection } from './lib/app-shell/sessionHistoryPaging'
import { useWorkspaceSidebar } from './lib/app-shell/useWorkspaceSidebar'
import { useChatRunControl } from './features/chat/hooks/useChatRunControl'
import { sessionCompactionKey } from './features/chat/hooks/useManualCompaction'
import { useChatShellRun } from './features/chat/hooks/useChatShellRun'
import { useSessionEventBridge } from './features/chat/hooks/useSessionEventBridge'
import { usePromptSend } from './features/chat/hooks/usePromptSend'
import { useQueuedPromptDrain } from './features/chat/hooks/useQueuedPromptDrain'
import type { QueuedPrompt, SendPromptOptions } from './features/chat/lib/promptQueue'
import { usePermissionMode, useWorkMode } from './features/plan/hooks/useSessionMode'
import { HomeAtmosphericSkyStage } from './features/home/components/HomeCelestialBackdrop'
import { HomeView } from './features/home/HomeView'
import type { HomePromptRequest } from './features/home/components/HomePrompt'
import { restoreCachedRemoteRunStopNotices } from './features/chat/lib/restoreRemoteRunStopNotices'
import type { HomeProjectSelection } from './features/home/hooks/useHomePrompt'
import { usePublishPluginJobIcons } from './features/jobs/hooks/pluginJobIcons'
import {
  jupyterProjectJobRequestKey,
  LATEST_JUPYTER_JOB_KEY
} from './features/jobs/lib/requestedBackgroundJob'
import {
  useBackgroundJobRetention,
  useJupyterStartupOverview,
  useSessionHasBackgroundActivity,
  refreshBackgroundJobs,
  clearCompletedBackgroundJobs
} from './features/jobs/hooks/useBackgroundJobsData'
import { useTerminalWorkspaceRestoration } from './features/terminal/hooks/useTerminalWorkspaceRestoration'
import { useBrowserTrustedOverlayGate } from './features/browser/hooks/useBrowserTrustedOverlayGate'
import { useBrowserPanelRequests } from './features/browser/hooks/useBrowserPanelRequests'
import {
  browserLinkFailureMessage,
  createBrowserLinkOpeningCoordinator,
  type BrowserLinkOpenFailure
} from './features/browser/lib/browserLinkOpening'
import { createBrowserRequestIdFactory } from './features/browser/lib/browserPanelState'
import type { BrowserTrustedOverlayRequest } from './features/browser/lib/browserTrustedOverlayGate'
import { useEnvironmentBuildNotices } from './features/jobs/hooks/useEnvironmentBuildNotices'
import { archiveSystemNoticeMessage } from './features/messages/hooks/useMessages'
import type { LocalPathKind } from './components/MarkdownContent'
import { usePhiPlugins, type PhiPluginDisplayItem } from './features/phi-plugin/hooks/usePhiPlugins'
import { pluginCopy } from './features/phi-plugin/lib/pluginCopy'
import { useWrapperCatalog } from './features/wrapper/hooks/useWrapperCatalog'
import { startHorizontalResizeDrag } from './lib/horizontalResizeDrag'
import { wrapperResultBelongsToProject } from './features/wrapper/lib/resultFiles'
import { useSkillCatalog } from './features/skill/hooks/useSkillCatalog'
import { useMcpServerCatalog } from './features/mcp/hooks/useMcpServerCatalog'
import { useLocalConnectorNotices } from './features/mcp/hooks/useLocalConnectorNotices'
import { type SettingsCategory } from './components/SettingsDialog'
import AppDialogs, { type SnackbarNotice } from './AppDialogs'
import { useConfirmation } from './components/useConfirmation'
import AppActivityBar from './AppActivityBar'
import AppWorkspaceSidebar from './AppWorkspaceSidebar'
import type { FilePreviewPanelState } from './features/file-preview/lib/filePreviewState'
import type { AnalysisWorkspaceFileTab } from './features/analysis/AnalysisView'
import { useAnalysisNotebookRuntime } from './features/analysis/hooks/useAnalysisNotebookRuntime'
import { analysisCopy } from './features/analysis/lib/analysisUiCopy'
import { createPaletteTheme } from './theme'
import { useThemeMode } from './useThemeMode'
import { syncWindowBackground } from './lib/windowStartup'
import { useProviderAuth } from './useProviderAuth'
import {
  isThinkingLevel,
  modelOptionFromSelection,
  pickDefaultModelOption,
  useModelSelection
} from './useModelSelection'
import { useProjects } from './useProjects'
import {
  notebookWorkspaceTabId,
  upsertReusableWorkspaceFileTab,
  useWorkspaceFileTabs,
  type WorkspaceFileTab
} from './useWorkspaceFileTabs'
import {
  useSessionStore,
  selectSessionShellState,
  captureSessionRuntimeSnapshot,
  sessionStateKey,
  sessionAgentEventStates,
  sessionRuntimeStates,
  isSessionAgentEventHistoryComplete,
  cacheSessionAgentEventState,
  clearPendingRequestsForSession
} from './stores/sessionStore'
import { getRendererApi } from './lib/rendererApi'
import { useWindowFullscreen } from './lib/useWindowFullscreen'
import { WINDOW_TITLEBAR_HEIGHT, windowChromeLayout } from './lib/windowChromeLayout'
import {
  absoluteWorkspacePath,
  fileNameFromPath,
  filePreviewStatePath,
  shouldClearWorkspaceFilesForRemoteSwitch
} from './lib/workspacePaths'
import {
  remotePathInsideRoot,
  remotePathWithinProjectUri,
  remoteWorkspaceUri
} from '../../shared/remoteWorkspacePath'
import { RemoteProjectFileContext } from './lib/remoteProjectFileContext'
import {
  normalizeRemoteInputDirectoryListing,
  resolveRemoteInputDirectoryPath
} from './lib/remoteInputDirectory'
import { useRemoteConnectionRetry } from './features/project/hooks/useRemoteConnectionRetry'
import { shouldRetryRemoteReads } from './features/project/lib/remoteConnectionUi'
import {
  rememberRemoteUploadDestination,
  remoteUploadDestinationDirectory
} from './lib/remoteUploadDestination'
import type { RemoteProjectReachability } from '../../shared/projectLocation'
import { chatItemsFromSessionMessages } from './lib/chatItems'
import { formatUserFacingError } from './lib/userFacingError'
import { localizeKernelError } from './features/chat/lib/kernelErrorCopy'
import { sessionDraftKey, updateSessionDraft } from './lib/sessionDrafts'
import { sendHomePrompt } from './features/home/lib/homePromptSend'
import { sessionBeaconKind } from './lib/sessionBeacon'
import { workspaceConversationTitle } from './lib/sessionTitles'
import {
  orderProjectsForSessionSelection,
  retainActiveProjectExpansion
} from './lib/projectSidebar'
import { workspaceScopeLabelForCwd } from './lib/workspaceScope'
import {
  isWorkspaceFileWorkspaceTab,
  isWorkspaceResourceKind,
  resolveWorkspaceResourceTabIcons,
  workspaceFileTabKey,
  workspaceResourceKindLabel,
  workspaceSessionTabKey,
  visibleWorkspaceTabsForState,
  type WorkspaceFileWorkspaceTab,
  type WorkspaceResourceKind,
  type WorkspaceSessionTab,
  type WorkspaceTab
} from './lib/workspaceResourceTabs'
import { TabViewStateStore } from './lib/tabViewState'
import { workspaceSidebarModeIsExpanded, type WorkspaceSidebarMode } from './lib/workspaceSidebar'
import type { ChatResourceMention } from './lib/chatResourceMentions'
import type { WorkspaceSidePanelMode } from './lib/workspaceSidePanelMode'
import { useWorkspaceSidePanel } from './lib/app-shell/useWorkspaceSidePanel'
import {
  MOTION_EASE_EXIT,
  MOTION_EASE_OUT,
  MOTION_PANEL_CLOSE_MS,
  MOTION_PANEL_OPEN_MS,
  prefersReducedMotion
} from './lib/motionTokens'
import {
  SIDE_PANEL_LAYOUT_MS,
  SIDE_PANEL_MOTION_EASING
} from './lib/app-shell/workspaceSidePanelMotion'
import { workspaceCanvasSurface } from './lib/workspaceAtmosphere'
import { WorkspaceAtmosphereSync } from './lib/WorkspaceAtmosphereSync'
import {
  PreloadedAnalysisView as AnalysisView,
  PreloadedBackgroundJobsPanel,
  PreloadedBrowserPanel as BrowserPanel,
  PreloadedChatShellConfirmation,
  PreloadedChatView as ChatView,
  PreloadedFilePreviewPanel,
  PreloadedFilePreviewTitleTab,
  PreloadedMcpDetail,
  PreloadedMessagesPanel,
  PreloadedPhiPluginCatalogDialog,
  PreloadedPhiPluginsView as PhiPluginsView,
  PreloadedSessionExportDialog,
  PreloadedSessionPlanRunPanel,
  PreloadedSessionSearchPanel,
  PreloadedSkillCatalogDialog,
  PreloadedSkillDetail,
  PreloadedSubagentSessionTabPanel,
  PreloadedTerminalPanel,
  PreloadedWorkspaceSidePanel,
  PreloadedWrapperDetail,
  scheduleIdleSidePanelPreload
} from './lib/app-shell/sidePanelPreload'
import { useMountOnFirstOpen } from './lib/useMountOnFirstOpen'
import {
  sessionRuntimeStateIsBusy,
  sessionRuntimeStateNeedsAcknowledgement,
  sessionRuntimeStatePausesQueue,
  sessionStatusIsBusy
} from './lib/sessionRuntimeState'
import type { UserMessageRetryTarget } from './components/chat/ChatUserMessage'
import type {
  AnalysisNotebookFile,
  AnalysisNotebookFileChange,
  CurrentSession,
  McpServerSummary,
  ModelOption,
  PermissionMode,
  PromptTarget,
  Project,
  SessionSummary,
  SkillSummary
} from './types'

const isMac = typeof window !== 'undefined' && window.platform === 'darwin'

export type AppView =
  'chat' | 'projects' | 'analysis' | 'runtime' | 'plugins' | 'skills' | 'mcp' | 'wrappers'

const activityBarWidth = 48
const EMPTY_ACTIVE_PROMPTS: never[] = []

const minNavigationPaneWidth = 240
const maxNavigationPaneWidth = 520

let nextSnackbarSeq = 0

function App(): React.JSX.Element {
  recordAppShellRender()
  useEffect(() => {
    installRendererPerfDiagnostics()
    return scheduleIdleSidePanelPreload()
  }, [])
  const uiLanguage = useUiLanguage()
  useBackgroundJobRetention()
  const jupyterStartupOverview = useJupyterStartupOverview()
  const {
    mode: themeMode,
    effectiveMode,
    setMode: setThemeMode,
    palette: themePalette,
    setPalette: setThemePalette,
    backgroundStyle,
    setBackgroundStyle
  } = useThemeMode()
  const theme = useMemo(
    () =>
      createTheme(
        createPaletteTheme(effectiveMode, themePalette),
        uiLanguage === 'zh-CN' ? zhCN : enUS
      ),
    [themePalette, effectiveMode, uiLanguage]
  )
  useEffect(() => {
    syncWindowBackground(theme.palette.background.default)
  }, [theme])

  const {
    sessions,
    setSessions,
    activeSessionPath,
    setActiveSessionPath,
    activeSessionName,
    activePhiSessionId,
    setActivePhiSessionId,
    activeCwd,
    activeDisplayCwd,
    activeProjectId,
    activeProjectLocation,
    activeLegacyRemoteSession,
    activeSessionGeneration,
    activeChatScrollResetKey,
    bumpProjectSessionRefresh,
    currentPermissionMode,
    currentWorkMode,
    isSessionChanging,
    setIsSessionChanging,
    hasMessages,
    messageTitle,
    setAgentEventState,
    pendingApproval,
    setPendingApproval,
    pendingUserInteraction,
    setPendingUserInteraction,
    activeSessionRuntimeState,
    setDraftInputs,
    getSessionRuntimeState,
    replaceMessages,
    updateMessages,
    mergeSessionSummariesRuntimeState,
    applyCurrentSession,
    acknowledgeActiveSession,
    refreshSessions,
    startFreshChat,
    onRenameSession,
    onRespondToolApproval,
    onRespondAgentUserInteraction
  } = useSessionStore(useShallow(selectSessionShellState))
  const activeSessionHasBackgroundActivity = useSessionHasBackgroundActivity(
    activePhiSessionId,
    activeSessionPath
  )

  // Stopping a run clears the active session's scoped queues, A2UI drafts, and visible banners.
  const clearPendingInteractions = useCallback((): void => {
    const activeKey = useSessionStore.getState().activeAgentEventStateKey
    if (activeKey) clearPendingRequestsForSession(activeKey)
    setPendingApproval(null)
    setPendingUserInteraction(null)
  }, [setPendingApproval, setPendingUserInteraction])
  // Dialog ownership lives in its own hook; names and setter signatures are unchanged
  // so call sites stay as they were while the shell gets smaller.
  const {
    isSettingsOpen,
    setIsSettingsOpen,
    settingsCategory,
    setSettingsCategory,
    isSessionSearchOpen,
    setIsSessionSearchOpen,
    isNewProjectDialogOpen,
    setIsNewProjectDialogOpen,
    isSkillCatalogOpen,
    setIsSkillCatalogOpen,
    isPhiPluginCatalogOpen,
    setIsPhiPluginCatalogOpen,
    showOnboarding,
    setShowOnboarding,
    showEnvironmentSummary,
    setShowEnvironmentSummary,
    exportTarget,
    setExportTarget,
    isExportingSession,
    setIsExportingSession
  } = useAppDialogs()
  const skillCatalogMounted = useMountOnFirstOpen(isSkillCatalogOpen, {
    surfaceId: 'skill-catalog'
  })
  const phiPluginCatalogMounted = useMountOnFirstOpen(isPhiPluginCatalogOpen, {
    surfaceId: 'phi-plugin-catalog'
  })
  const sessionExportMounted = useMountOnFirstOpen(Boolean(exportTarget))
  const sessionSearchMounted = useMountOnFirstOpen(isSessionSearchOpen, {
    warmAfterIdleMs: 750,
    surfaceId: 'session-search'
  })
  const { confirm, confirmationDialog } = useConfirmation()
  const homeCreateSelectRef = useRef(false)
  const [homeProjectSelection, setHomeProjectSelection] = useState<HomeProjectSelection | null>(
    null
  )
  const selectHomeProject = useCallback((projectId: string | null): void => {
    setHomeProjectSelection((current) => ({ key: (current?.key ?? 0) + 1, projectId }))
  }, [])
  useEffect(() => {
    if (!isNewProjectDialogOpen) homeCreateSelectRef.current = false
  }, [isNewProjectDialogOpen])
  const {
    isSidebarOpen,
    setIsSidebarOpen,
    sidebarWidth,
    setSidebarWidth,
    workspaceSidebarMode,
    setWorkspaceSidebarMode,
    isConversationDocked,
    setIsConversationDocked,
    sessionTabWasOpened,
    setSessionTabWasOpened,
    closedWorkspaceSessionTabKeys,
    setClosedWorkspaceSessionTabKeys,
    projectExpansionOverrides,
    setProjectExpansionOverrides,
    scrollToProjectTarget,
    requestScrollToProject,
    clearScrollToProjectTarget
  } = useWorkspaceSidebar()
  const [chatScrollPositionStore] = useState(() => new Map<string, number>())
  const [tabViewStateStore] = useState(() => new TabViewStateStore())
  const [notebookViewStateStore] = useState<NotebookViewStateStore>(() => new Map())
  const [activeView, setActiveViewState] = useState<AppView>('chat')
  const activeConversationVisibleRef = useRef(false)
  const isQueueDraggingRef = useRef(false)
  const [isQueueDragging, setIsQueueDragging] = useState(false)
  const handleQueueDraggingChange = useCallback((dragging: boolean): void => {
    isQueueDraggingRef.current = dragging
    setIsQueueDragging(dragging)
  }, [])
  const acknowledgeVisibleActiveConversation = useCallback((): void => {
    if (!activeConversationVisibleRef.current) return
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    if (
      !sessionRuntimeStateNeedsAcknowledgement(useSessionStore.getState().activeSessionRuntimeState)
    ) {
      return
    }
    void acknowledgeActiveSession()
  }, [acknowledgeActiveSession])

  const navigateToView = useCallback(
    (view: AppView): void => {
      if (view !== 'chat') {
        acknowledgeVisibleActiveConversation()
      }
      setActiveViewState(view)
    },
    [acknowledgeVisibleActiveConversation]
  )

  const [workspaceTabs, setWorkspaceTabs] = useState<WorkspaceTab[]>([])
  const [activeWorkspaceTabKey, setActiveWorkspaceTabKey] = useState<string | null>(null)
  const openHomeForNewConversation = useCallback(
    (projectId: string | null): void => {
      acknowledgeVisibleActiveConversation()
      selectHomeProject(projectId)
      setIsConversationDocked(false)
      setSessionTabWasOpened(false)
      setActiveWorkspaceTabKey(null)
      navigateToView('chat')
    },
    [
      acknowledgeVisibleActiveConversation,
      navigateToView,
      selectHomeProject,
      setIsConversationDocked,
      setSessionTabWasOpened
    ]
  )
  const [isBusy, setIsBusy] = useState(false)
  const [isSendingMessage, setIsSendingMessage] = useState(false)
  const [personaMarkdown, setPersonaMarkdownState] = useState<string | null>(null)
  const [needsPersonaSetup, setNeedsPersonaSetup] = useState(false)
  const [isLoadingHomeSessions, setIsLoadingHomeSessions] = useState(true)
  const [snackbarNotice, setSnackbarNotice] = useState<SnackbarNotice | null>(null)
  const isSendingRef = useRef(false)
  const currentSessionIsBusyRef = useRef(false)
  const sessionRequestRef = useRef(0)
  const getModelSelectionSessionKey = useCallback(() => {
    if (!sessionTabWasOpened) return `new-session:${homeProjectSelection?.key ?? 0}`
    const state = useSessionStore.getState()
    return sessionStateKey({
      phiSessionId: state.activePhiSessionId,
      path: state.activeSessionPath,
      cwd: state.activeCwd,
      sessionGeneration: state.activeSessionGeneration
    })
  }, [homeProjectSelection?.key, sessionTabWasOpened])
  const getModelSelectionScope = useCallback(
    () => (sessionTabWasOpened ? 'session' : 'new-session'),
    [sessionTabWasOpened]
  )
  const getIsRemoteModelTarget = useCallback(
    () => sessionTabWasOpened && activeProjectLocation?.kind === 'ssh',
    [activeProjectLocation?.kind, sessionTabWasOpened]
  )
  const sendRequestRef = useRef(0)
  const rendererApi = useMemo(() => getRendererApi(), [])
  const isHistorySendBlocked = useCallback(
    () => isSendingRef.current || currentSessionIsBusyRef.current,
    []
  )
  const {
    adopt: adoptPagedHistory,
    retainIncomplete: retainIncompleteHistory,
    status: historyPagingStatus,
    prependRevision: historyPrependRevision,
    loadOlder: loadOlderHistory,
    needsFull: historyNeedsFull,
    ensureComplete: ensureCompleteHistory
  } = useSessionHistoryPaging(rendererApi, isHistorySendBlocked)
  const readRunningJupyterRuntimes = useCallback(
    () => rendererApi.listAnalysisJupyterRuntimeStatuses(),
    [rendererApi]
  )
  const { runningJupyterRuntimes, refreshRunningJupyterRuntimes } = useRunningJupyterRuntimes(
    readRunningJupyterRuntimes,
    isSidebarOpen && workspaceSidebarMode === 'runtime'
  )
  const isWindowFullscreen = useWindowFullscreen(rendererApi, isMac)
  const chromeLayout = useMemo(
    () =>
      windowChromeLayout({
        isMac,
        sidebarOpen: isSidebarOpen,
        fullscreen: isWindowFullscreen
      }),
    [isSidebarOpen, isWindowFullscreen]
  )
  const getActiveCwd = useCallback(() => useSessionStore.getState().activeCwd, [])
  const getActiveProjectId = useCallback(() => useSessionStore.getState().activeProjectId, [])

  const phiPluginsState = usePhiPlugins()
  usePublishPluginJobIcons(phiPluginsState.plugins)
  const refreshPhiPluginsForNavigation = phiPluginsState.refreshForNavigation
  const {
    skills,
    promptAgents,
    activeSkillId,
    isLoadingSkills,
    busySkillId,
    setActiveSkillId,
    refreshSkills,
    refreshSkillsForNavigation,
    refreshPromptAgents,
    setGlobalEnabled,
    setProjectOverride,
    setSkillDisabled,
    deleteSkill
  } = useSkillCatalog(getActiveCwd)
  const {
    mcpServers,
    activeMcpServerId,
    setActiveMcpServerId,
    refreshMcpServers,
    refreshMcpServersForNavigation
  } = useMcpServerCatalog(getActiveCwd)
  const {
    catalog: wrapperCatalog,
    runs: wrapperRuns,
    selectedWrapperId,
    isLoadingWrappers,
    wrapperError,
    packageEnablementBusy,
    busyPackageId: busyWrapperPackageId,
    setSelectedWrapperId,
    refreshWrappers,
    refreshWrappersForNavigation,
    refreshRuns: refreshWrapperRuns,
    cancelWrapperRun,
    exportWrapperReproducibility,
    setPackageEnabled
  } = useWrapperCatalog()
  const [wrapperUpdatesOnly, setWrapperUpdatesOnly] = useState(false)

  const archiveSnackbarNotice = useCallback((notice: SnackbarNotice | null): void => {
    if (!notice?.message) return
    archiveSystemNoticeMessage({
      id: `toast:${notice.id}`,
      severity: notice.severity,
      message: notice.message,
      markAsRead: notice.severity !== 'error' && notice.severity !== 'warning'
    })
  }, [])

  const showSnackbar = useCallback(
    (
      message: string,
      severity: SnackbarNotice['severity'] = 'error',
      options?: Pick<SnackbarNotice, 'persistent' | 'action'>
    ): void => {
      nextSnackbarSeq += 1
      const next: SnackbarNotice = {
        id: nextSnackbarSeq,
        message,
        severity,
        persistent: options?.persistent,
        action: options?.action
      }
      archiveSnackbarNotice(next)
      setSnackbarNotice(next)
    },
    [archiveSnackbarNotice]
  )

  const dismissSnackbar = useCallback((): void => {
    setSnackbarNotice(null)
  }, [])
  useLayoutEffect(() => registerAppSnackbarHandler(showSnackbar), [showSnackbar])
  useEnvironmentBuildNotices(showSnackbar)
  const mcpConnectorDialogCloserRef = useRef<(() => void) | null>(null)
  const registerMcpConnectorDialogCloser = useCallback((close: () => void): (() => void) => {
    mcpConnectorDialogCloserRef.current = close
    return () => {
      if (mcpConnectorDialogCloserRef.current === close) {
        mcpConnectorDialogCloserRef.current = null
      }
    }
  }, [])

  const showSnackbarError = useCallback(
    (error: unknown, fallback: string): void => {
      showSnackbar(formatUserFacingError(localizeKernelError(error), fallback), 'error')
    },
    [showSnackbar]
  )

  const blockRemoteLocalFileAction = useCallback((): boolean => {
    if (useSessionStore.getState().activeProjectLocation?.kind !== 'ssh') return false
    showSnackbarError(new Error(appCopy.remoteFilesUnavailable), appCopy.remoteFilesUnavailable)
    return true
  }, [showSnackbarError])

  const {
    noProjectTaskFolder,
    allowExternalFileRead,
    preventSleepDuringRuns,
    maxConcurrentRuns,
    nextActionSuggestionsEnabled,
    projectMemoryEnabled,
    defaultProjectMemoryEnabled,
    showCompatibleAgents,
    fileOpenConversationLayout,
    defaultProjectPermissionMode,
    globalSecurityPolicy,
    isSavingAppSettings,
    onUpdateAppSettings,
    onPickNoProjectTaskFolder
  } = useAppSettings(rendererApi, showSnackbarError, refreshPromptAgents)
  const {
    environmentSnapshot,
    isLoadingEnvironment,
    isRedetectingEnvironment,
    onRedetectEnvironment,
    onSetEnvironmentToolPath,
    onDismissEnvironmentSummary
  } = useEnvironmentSettings(rendererApi, setShowEnvironmentSummary, showSnackbarError)
  useEffect(() => {
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(
        () => {
          void remoteHostProbeStore.startSilentBackgroundProbe()
        },
        { timeout: 1200 }
      )
      return () => window.cancelIdleCallback(handle)
    }
    const timer = setTimeout(() => {
      void remoteHostProbeStore.startSilentBackgroundProbe()
    }, 250)
    return () => clearTimeout(timer)
  }, [])

  const {
    providerStatuses,
    activePrompts,
    providerHints,
    isProviderDialogOpen,
    providerDialogProviderId,
    refreshAuthStatuses,
    openProviderDialog,
    closeProviderDialog,
    setProviderDialogProviderId,
    submitProviderApiKey,
    saveCustomProvider,
    submitProviderOAuth,
    logoutProvider,
    onSubmitAuthPrompt,
    onUpdatePromptValue,
    handleAuthInteractionEvent
  } = useProviderAuth(setIsBusy, showSnackbar)
  const {
    models,
    availableModels,
    isModelStateReady,
    selectedModel,
    setSelectedModel,
    thinkingLevel,
    setThinkingLevel,
    onSelectModel,
    onSelectThinkingLevel
  } = useModelSelection(
    providerStatuses,
    showSnackbarError,
    getModelSelectionSessionKey,
    getModelSelectionScope,
    getIsRemoteModelTarget
  )
  const modelStateReadyRef = useRef(isModelStateReady)
  useLayoutEffect(() => {
    modelStateReadyRef.current = isModelStateReady
  }, [isModelStateReady])
  const {
    projects,
    setProjects,
    projectsRef,
    updatingPermissionProjectId,
    updatingRemoteProjectId,
    refreshProjects,
    onReorderProjects,
    onUpdateProjectPermissionMode,
    onUpdateProjectDefaults,
    onProjectUpdated,
    onProjectsUpdated,
    onUpdateProjectRemoteConnection,
    onUpdateProjectRemoteDefaults
  } = useProjects(showSnackbarError)
  const runtimeStartLogHostIds = useMemo(
    () =>
      new Set(
        projects.flatMap((project) =>
          project.location?.kind === 'ssh' && jupyterStartupOverview.projectIds.includes(project.id)
            ? [project.location.hostProfileId]
            : []
        )
      ),
    [jupyterStartupOverview.projectIds, projects]
  )
  const runtimeStartLogCwds = useMemo(
    () =>
      projects.flatMap((project) =>
        project.location?.kind === 'ssh' &&
        (jupyterStartupOverview.projectIds.includes(project.id) ||
          runtimeStartLogHostIds.has(project.location.hostProfileId))
          ? [project.workingDirectory, project.location.canonicalRoot]
          : []
      ),
    [jupyterStartupOverview.projectIds, projects, runtimeStartLogHostIds]
  )
  useTerminalWorkspaceRestoration(
    rendererApi.terminal,
    projects,
    activeProjectId,
    activePhiSessionId
  )

  const getActiveRemoteProject = useCallback(() => {
    const state = useSessionStore.getState()
    if (state.activeProjectLocation?.kind !== 'ssh') return null
    const project = projectsRef.current.find((item) => item.id === state.activeProjectId)
    if (!state.activePhiSessionId || !state.activeProjectId || !project?.remoteHostAlias) {
      return null
    }
    return {
      sessionId: state.activePhiSessionId,
      projectId: state.activeProjectId,
      hostAlias: project.remoteHostAlias,
      canonicalRoot: state.activeProjectLocation.canonicalRoot
    }
  }, [projectsRef])

  const {
    filePreview,
    setFilePreview,
    filePreviewCache,
    clearCachedFilePreview,
    clearFileWorkspace,
    workspaceFileTabs,
    setWorkspaceFileTabs,
    activeWorkspaceFilePath,
    setActiveWorkspaceFilePath,
    filePreviewRequestRef,
    activeWrapperResultScope,
    isActiveWrapperResultUri,
    openWrapperResultPath,
    cancelActiveWrapperResultRead,
    fileDownload,
    downloadWrapperResultFile,
    cancelActiveWrapperResultDownload,
    loadFilePreview,
    previewFilePath,
    previewDirectoryPath,
    onRevealPreviewPath,
    onListPreviewDirectory,
    openPathWithSystemDefault
  } = useWorkspaceFileTabs({
    rendererApi,
    getActiveCwd,
    getActiveProjectId,
    getActiveRemoteProject,
    showSnackbarError,
    setActiveView: navigateToView
  })
  const onNavigateToNotebookView = useCallback((): void => {
    setFilePreview(null)
    navigateToView('analysis')
  }, [setFilePreview, navigateToView])

  const {
    analysisNotebookRegistry,
    activeAnalysisNotebook,
    setActiveAnalysisNotebook,
    isLoadingAnalysisNotebooks,
    isOpeningAnalysisNotebook,
    analysisNotebookError,
    analysisNotebookContentError,
    analysisKernelDiagnostics,
    isLoadingAnalysisKernels,
    analysisKernelError,
    analysisJupyterError,
    pendingJupyterCellStart,
    analysisJupyterRuntimeStatus,
    isLoadingAnalysisJupyterRuntime,
    isStartingAnalysisJupyter,
    analysisNotebookSessionStatus,
    isStartingAnalysisNotebookSession,
    closingRuntimeNotebookPath,
    analysisNotebookSessionError,
    executingAnalysisCellId,
    analysisCellExecutionError,
    analysisAgentFocus,
    refreshAnalysisNotebooks,
    onInitializeProjectAnalysis,
    onOpenAnalysisNotebook,
    activateCachedAnalysisNotebook,
    forgetCachedAnalysisNotebook,
    onSaveAnalysisNotebook,
    onSyncAnalysisNotebookDraft,
    onCreateAnalysisNotebook,
    refreshAnalysisKernels,
    refreshAnalysisJupyterStatus,
    onJumpToAnalysisNotebookCell,
    refreshAnalysisJupyterRuntimeStatus,
    onStartAnalysisJupyter,
    onStartJupyterForPendingCell,
    onDismissJupyterCellStart,
    onStopAnalysisJupyter,
    onStartAnalysisNotebookSession,
    onStopAnalysisNotebookSession,
    onStopRuntimeNotebookSession,
    onRunAnalysisNotebookCell,
    onStopAnalysisNotebookCell,
    onCompleteAnalysisNotebookCell,
    onFormatAnalysisNotebookCell,
    onGenerateAnalysisNotebookCode,
    closeActiveNotebook,
    resetAnalysisJupyterRuntimeForCwdChange,
    handleNotebookDraftChanged,
    handleNotebookFileChanged
  } = useAnalysisNotebookRuntime({
    rendererApi,
    getActiveCwd,
    projectsRef,
    showSnackbar,
    onNavigateToNotebookView
  })
  useEffect(() => {
    if (
      !isSidebarOpen ||
      workspaceSidebarMode !== 'runtime' ||
      jupyterStartupOverview.signature === '[]'
    ) {
      return
    }
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      const activeMatchesStartupHost =
        activeProjectLocation?.kind === 'ssh' &&
        runtimeStartLogHostIds.has(activeProjectLocation.hostProfileId)
      if (
        (activeProjectId && jupyterStartupOverview.projectIds.includes(activeProjectId)) ||
        activeMatchesStartupHost
      ) {
        void refreshAnalysisJupyterRuntimeStatus()
      }
      void refreshRunningJupyterRuntimes()
    })
    return () => {
      active = false
    }
  }, [
    activeProjectId,
    activeProjectLocation,
    isSidebarOpen,
    workspaceSidebarMode,
    jupyterStartupOverview.signature,
    jupyterStartupOverview.projectIds,
    runtimeStartLogHostIds,
    refreshAnalysisJupyterRuntimeStatus,
    refreshRunningJupyterRuntimes
  ])
  const {
    slots: workspaceSidePanelSlots,
    state: workspaceSidePanelState,
    canSplit: workspaceSidePanelCanSplit,
    overlay: workspaceSidePanelOverlay,
    activeWidth: activeWorkspaceSidePanelWidth,
    singleVisibleMode: responsiveSingleVisibleMode,
    isResizing: isWorkspaceSidePanelResizing,
    treeRevision: workspaceSidePanelTreeRevision,
    open: openWorkspaceSidePanel,
    close: closeWorkspaceSidePanel,
    toggleForLayout: toggleWorkspaceSidePanelForLayout,
    toggleMaximized: toggleWorkspaceSidePanelMaximized,
    refreshTree: refreshWorkspaceSidePanelTree,
    startResize: onStartWorkspaceSidePanelResize
  } = useWorkspaceSidePanel({
    navigationWidth: activityBarWidth + (isSidebarOpen ? sidebarWidth : 0)
  })
  const workspaceSidePanelMounted = useMountOnFirstOpen(workspaceSidePanelSlots.length > 0, {
    warmAfterIdleMs: 950,
    surfaceId: 'side-panel'
  })
  // One-shot requests into the jobs/terminal side panels.
  const {
    connectorJobId: requestedConnectorJobId,
    backgroundJobKey: requestedBackgroundJobKey,
    terminalInput: requestedTerminalInput,
    requestConnectorJob,
    consumeConnectorJob,
    requestBackgroundJob,
    consumeBackgroundJob,
    requestTerminalInput,
    consumeTerminalInput
  } = usePanelRequests()
  const browserSlotVisible =
    workspaceSidePanelSlots.includes('browser') &&
    (workspaceSidePanelState.maximized === null ||
      workspaceSidePanelState.maximized === 'browser') &&
    (workspaceSidePanelSlots.length === 1 ||
      workspaceSidePanelCanSplit ||
      workspaceSidePanelState.active === 'browser')
  const activeBrowserSessionId = browserPresentationSessionId(activePhiSessionId)
  const activeBrowserSessionGeneration = activePhiSessionId
    ? activeSessionGeneration
    : HUMAN_BROWSER_SESSION_GENERATION
  const openBrowserPanelFromRequest = useCallback((): void => {
    openWorkspaceSidePanel('browser')
  }, [openWorkspaceSidePanel])
  const showBrowserAppShellFailure = useCallback(
    (message: string): void => showSnackbar(message),
    [showSnackbar]
  )
  useBrowserPanelRequests({
    bridge: rendererApi.browser,
    activeSessionId: activeBrowserSessionId,
    onRequest: openBrowserPanelFromRequest,
    onFailure: showBrowserAppShellFailure
  })
  const showBrowserLinkFailure = useCallback(
    (_url: string, failure: BrowserLinkOpenFailure): void => {
      showSnackbar(browserLinkFailureMessage(failure), 'error')
    },
    [showSnackbar]
  )
  const browserLinkOpeningCoordinator = useMemo(() => {
    const nextRequestId = createBrowserRequestIdFactory()
    return createBrowserLinkOpeningCoordinator({
      execute: (command) => rendererApi.browser.execute(command),
      nextRequestId,
      getActiveSessionId: () =>
        browserPresentationSessionId(useSessionStore.getState().activePhiSessionId),
      openBrowserPanel: () => openWorkspaceSidePanel('browser'),
      showFailure: (url, failure) => showBrowserLinkFailure(url, failure)
    })
  }, [openWorkspaceSidePanel, rendererApi, showBrowserLinkFailure])
  const onOpenBackgroundJobs = useCallback((): void => {
    browserLinkOpeningCoordinator.invalidate()
    openWorkspaceSidePanel('jobs')
  }, [browserLinkOpeningCoordinator, openWorkspaceSidePanel])
  const onOpenLocalConnectorJobs = useCallback(
    (jobId?: string): void => {
      mcpConnectorDialogCloserRef.current?.()
      requestConnectorJob(jobId)
      onOpenBackgroundJobs()
    },
    [onOpenBackgroundJobs, requestConnectorJob]
  )
  useLocalConnectorNotices(showSnackbar, onOpenLocalConnectorJobs, refreshMcpServers)
  // Remote Jupyter startup is a background job; its steps and errors live in the jobs panel.
  const onOpenJupyterStartLog = useCallback(
    (projectCwd?: string): void => {
      const project = projects.find(
        (item) =>
          item.location?.kind === 'ssh' &&
          (item.location.canonicalRoot === projectCwd || item.workingDirectory === projectCwd)
      )
      const projectHostId =
        project?.location?.kind === 'ssh' ? project.location.hostProfileId : undefined
      const jobProject =
        project && jupyterStartupOverview.projectIds.includes(project.id)
          ? project
          : projectHostId
            ? (projects.find(
                (item) =>
                  item.location?.kind === 'ssh' &&
                  item.location.hostProfileId === projectHostId &&
                  jupyterStartupOverview.projectIds.includes(item.id)
              ) ?? project)
            : undefined
      if (jobProject) requestBackgroundJob(jupyterProjectJobRequestKey(jobProject.id))
      else if (!projectCwd) requestBackgroundJob(LATEST_JUPYTER_JOB_KEY)
      onOpenBackgroundJobs()
    },
    [jupyterStartupOverview.projectIds, onOpenBackgroundJobs, projects, requestBackgroundJob]
  )
  const onOpenWebUrl = useCallback(
    (url: string): void => {
      void browserLinkOpeningCoordinator.open(url)
    },
    [browserLinkOpeningCoordinator]
  )
  useEffect(() => {
    browserLinkOpeningCoordinator.invalidate()
  }, [activePhiSessionId, activeSessionGeneration, browserLinkOpeningCoordinator])
  const closeBrowserPanelForTrustedOverlay = useCallback((): void => {
    browserLinkOpeningCoordinator.invalidate()
    closeWorkspaceSidePanel('browser')
  }, [browserLinkOpeningCoordinator, closeWorkspaceSidePanel])
  const handleBrowserTrustedOverlayFailure = useCallback((): void => {
    showSnackbar(appCopy.dialogOpenFailed)
  }, [showSnackbar])
  const {
    suspended: browserOverlaySuspended,
    enqueue: enqueueBrowserTrustedOverlayGate,
    cancel: cancelBrowserTrustedOverlay
  } = useBrowserTrustedOverlayGate({
    bridge: rendererApi.browser,
    activePhiSessionId: activeBrowserSessionId,
    activeSessionGeneration: activeBrowserSessionGeneration,
    browserOpen: browserSlotVisible,
    closeBrowserPanel: closeBrowserPanelForTrustedOverlay,
    onFailure: handleBrowserTrustedOverlayFailure
  })
  const enqueueBrowserTrustedOverlay = useCallback(
    (request: BrowserTrustedOverlayRequest): void => {
      browserLinkOpeningCoordinator.invalidate()
      enqueueBrowserTrustedOverlayGate(request)
    },
    [browserLinkOpeningCoordinator, enqueueBrowserTrustedOverlayGate]
  )
  const openLocalTrustedOverlay = useCallback(
    (key: string, publish: () => void, onCancel?: () => void): void => {
      cancelBrowserTrustedOverlay('local', key)
      enqueueBrowserTrustedOverlay({
        kind: 'local',
        key,
        publish,
        ...(onCancel ? { onCancel } : {})
      })
    },
    [cancelBrowserTrustedOverlay, enqueueBrowserTrustedOverlay]
  )
  const cancelLocalTrustedOverlay = useCallback(
    (key: string): void => cancelBrowserTrustedOverlay('local', key),
    [cancelBrowserTrustedOverlay]
  )
  const {
    pending: pendingChatShellRun,
    request: requestChatShellRun,
    dismiss: dismissChatShellRun,
    confirm: confirmChatShellRun
  } = useChatShellRun({
    start: rendererApi.startShellJob,
    requestOverlay: openLocalTrustedOverlay,
    onError: showSnackbarError
  })
  const setSettingsOpenWithBrowserGate = useCallback(
    (open: boolean): void => {
      if (!open) {
        cancelBrowserTrustedOverlay('local', 'settings')
        setIsSettingsOpen(false)
        return
      }
      openLocalTrustedOverlay('settings', () => setIsSettingsOpen(true))
    },
    [cancelBrowserTrustedOverlay, openLocalTrustedOverlay, setIsSettingsOpen]
  )
  const setNewProjectDialogOpenWithBrowserGate = useCallback(
    (open: boolean): void => {
      if (!open) {
        cancelBrowserTrustedOverlay('local', 'new-project')
        setIsNewProjectDialogOpen(false)
        return
      }
      openLocalTrustedOverlay('new-project', () => setIsNewProjectDialogOpen(true))
    },
    [cancelBrowserTrustedOverlay, openLocalTrustedOverlay, setIsNewProjectDialogOpen]
  )
  const setSessionSearchOpenWithBrowserGate = useCallback(
    (open: boolean): void => {
      if (!open) {
        cancelBrowserTrustedOverlay('local', 'session-search')
        setIsSessionSearchOpen(false)
        return
      }
      openLocalTrustedOverlay('session-search', () => setIsSessionSearchOpen(true))
    },
    [cancelBrowserTrustedOverlay, openLocalTrustedOverlay, setIsSessionSearchOpen]
  )

  const handleNotebookFileChangedEvent = useCallback(
    (change: AnalysisNotebookFileChange): void => {
      if (
        change.projectCwd !== activeCwd &&
        change.projectCwd !== analysisNotebookRegistry?.projectCwd
      )
        return
      handleNotebookFileChanged(change)
      if (change.type === 'changed') {
        setWorkspaceFileTabs((tabs) =>
          tabs.map((tab) =>
            (tab.ownerCwd === activeCwd || !tab.ownerCwd) &&
            (tab.path === change.path || tab.path === change.file.path)
              ? {
                  ...tab,
                  path: change.file.path,
                  name: change.file.name,
                  status: change.file.relativePath,
                  absolutePath: change.file.path
                }
              : tab
          )
        )
        if (activeWorkspaceFilePath === change.path) {
          setActiveWorkspaceFilePath(change.file.path)
        }
        return
      }

      if (change.type === 'deleted') {
        setWorkspaceFileTabs((tabs) =>
          tabs.filter(
            (tab) => tab.path !== change.path || (tab.ownerCwd && tab.ownerCwd !== activeCwd)
          )
        )
        if (activeWorkspaceFilePath === change.path) {
          setActiveWorkspaceFilePath(null)
        }
      }
    },
    [
      activeCwd,
      activeWorkspaceFilePath,
      analysisNotebookRegistry?.projectCwd,
      handleNotebookFileChanged,
      setActiveWorkspaceFilePath,
      setWorkspaceFileTabs
    ]
  )

  const refreshCurrentModelControls = useCallback(
    async (request = sessionRequestRef.current): Promise<void> => {
      const [selected, level] = await Promise.all([
        rendererApi.getSelectedModel(),
        rendererApi.getThinkingLevel()
      ])
      if (request !== sessionRequestRef.current) return
      setSelectedModel(modelOptionFromSelection(selected, models))
      if (isThinkingLevel(level)) setThinkingLevel(level)
    },
    [models, rendererApi, setSelectedModel, setThinkingLevel]
  )

  const onResetSending = useCallback((): void => {
    sendRequestRef.current += 1
    isSendingRef.current = false
    setIsSendingMessage(false)
  }, [])

  const openSessionTab = useCallback(
    (path: string | null, generation: number): void => {
      const tabKey = workspaceSessionTabKey(path, generation)
      setSessionTabWasOpened(true)
      setClosedWorkspaceSessionTabKeys((keys) => {
        if (!keys.has(tabKey)) return keys
        const nextKeys = new Set(keys)
        nextKeys.delete(tabKey)
        return nextKeys
      })
      setActiveWorkspaceTabKey(tabKey)
      navigateToView('chat')
    },
    [navigateToView, setClosedWorkspaceSessionTabKeys, setSessionTabWasOpened]
  )

  const createChatSession = useCallback(
    async (project: Project | null, initialInput?: string): Promise<CurrentSession | null> => {
      acknowledgeVisibleActiveConversation()
      const request = ++sessionRequestRef.current
      setIsSessionChanging(true)
      try {
        const current = project
          ? project.location?.kind === 'ssh'
            ? await rendererApi.createRemoteProjectSession(project.id)
            : await rendererApi.createProjectSession(
                project.workingDirectory,
                project.permissionMode
              )
          : await rendererApi.createSession()
        if (request !== sessionRequestRef.current) return null
        setWorkspaceSidebarMode(project ? 'projects' : 'conversations')
        applyCurrentSession(
          current,
          { resetSending: true },
          {
            onCwdChanged: resetAnalysisJupyterRuntimeForCwdChange,
            onResetSending
          }
        )
        void refreshCurrentModelControls(request)
        startFreshChat()
        if (initialInput) {
          const createdDraftKey = sessionDraftKey({
            phiSessionId: current.phiSessionId,
            path: current.path,
            cwd: current.cwd,
            sessionGeneration: current.sessionGeneration
          })
          setDraftInputs((previous) => updateSessionDraft(previous, createdDraftKey, initialInput))
        }
        openSessionTab(current.path, current.sessionGeneration)
        if (project) bumpProjectSessionRefresh(project.id)
        return current
      } finally {
        if (request === sessionRequestRef.current) {
          setIsSessionChanging(false)
        }
      }
    },
    [
      acknowledgeVisibleActiveConversation,
      applyCurrentSession,
      openSessionTab,
      onResetSending,
      refreshCurrentModelControls,
      rendererApi,
      resetAnalysisJupyterRuntimeForCwdChange,
      setIsSessionChanging,
      setDraftInputs,
      startFreshChat,
      bumpProjectSessionRefresh,
      setWorkspaceSidebarMode
    ]
  )
  const openNewChat = useCallback(
    (initialInput?: string): Promise<CurrentSession | null> =>
      createChatSession(null, initialInput),
    [createChatSession]
  )

  const onNewChat = useCallback(async (): Promise<void> => {
    openHomeForNewConversation(null)
  }, [openHomeForNewConversation])
  const onOpenConnectorSetupAgent = useCallback(
    (prompt: string): void => {
      void openNewChat(prompt)
    },
    [openNewChat]
  )
  const onOpenConnectorSetupTerminal = useCallback(
    (command: string): void => {
      if (!command || command.length > 200 || /[\0\r\n]/u.test(command)) {
        showSnackbar(appCopy.invalidSetupCommand, 'error')
        return
      }
      requestTerminalInput(command)
      openWorkspaceSidePanel('terminal')
    },
    [openWorkspaceSidePanel, requestTerminalInput, showSnackbar]
  )

  const onSelectSession = useCallback(
    async (path: string): Promise<void> => {
      const beforeSwitch = useSessionStore.getState()
      if (path === beforeSwitch.activeSessionPath && !beforeSwitch.isSessionChanging) {
        openSessionTab(path, beforeSwitch.activeSessionGeneration)
        await acknowledgeActiveSession({ force: true })
        return
      }
      acknowledgeVisibleActiveConversation()
      const request = ++sessionRequestRef.current
      // Canonical IDs have a stable renderer key before the switch reply. If
      // events change that cache while IPC is pending, never replace it with
      // an earlier paged snapshot.
      const pagedKey = path.startsWith('phi-session:')
        ? `phi:${path.slice('phi-session:'.length)}`
        : null
      const cachedBefore = pagedKey ? sessionAgentEventStates.get(pagedKey) : undefined
      const runtimeBefore = pagedKey ? sessionRuntimeStates.get(pagedKey) : undefined
      setIsSessionChanging(true)
      try {
        const result = await rendererApi.switchSession(path, { history: 'paged' })
        if (!result || request !== sessionRequestRef.current) return
        const targetStateKey = sessionStateKey({
          phiSessionId: result.phiSessionId,
          path: result.path,
          cwd: result.cwd,
          sessionGeneration: result.sessionGeneration
        })
        const liveRuntime = sessionRuntimeStates.get(targetStateKey)
        const cacheChanged =
          pagedKey !== targetStateKey ||
          cachedBefore !== sessionAgentEventStates.get(targetStateKey) ||
          runtimeBefore !== liveRuntime
        applyCurrentSession(
          result,
          { resetSending: true },
          { onCwdChanged: resetAnalysisJupyterRuntimeForCwdChange, onResetSending }
        )
        const cachedState = sessionAgentEventStates.get(targetStateKey)
        const visible = useSessionStore.getState()
        const page = result.historyPage?.before ? result.historyPage : null
        const pendingInteraction = Boolean(
          visible.pendingApproval || visible.pendingUserInteraction
        )
        const completeHistory = isSessionAgentEventHistoryComplete(targetStateKey)
        const hasStaleForeground =
          Boolean(cachedState) &&
          cachedSessionHistoryHasStaleForegroundWork(cachedState!, {
            persistedRuntime: result,
            liveRuntime,
            pendingInteraction
          })
        const seedEmptyTranscriptFromReply = (): void => {
          if (!Array.isArray(result.messages) || result.messages.length === 0) return
          if (agentEventTranscript(useSessionStore.getState().agentEventState).length > 0) return
          useSessionStore
            .getState()
            .setVisibleAgentEventState(
              (prev) =>
                agentEventTranscript(prev).length === 0
                  ? replaceAgentEventMessages(prev, chatItemsFromSessionMessages(result.messages))
                  : prev,
              { historyComplete: false }
            )
        }
        if (
          cachedState &&
          shouldRestoreCachedSessionHistory(cachedState, {
            historyComplete: completeHistory,
            persistedRuntime: result,
            liveRuntime,
            pendingInteraction
          })
        ) {
          const restoredState = restoreCachedRemoteRunStopNotices(cachedState, result.messages)
          if (hasStaleForeground && completeHistory) {
            cacheSessionAgentEventState(targetStateKey, restoredState, { historyComplete: false })
          } else if (restoredState !== cachedState) {
            cacheSessionAgentEventState(targetStateKey, restoredState)
          }
          setAgentEventState(restoredState)
          if (!completeHistory || hasStaleForeground) {
            retainIncompleteHistory(result)
          }
        } else {
          if (cachedState && completeHistory) {
            // Clear the stale completeness marker before paging/retention checks
            // so adoptPagedHistory and retainIncompleteHistory can reconcile.
            cacheSessionAgentEventState(targetStateKey, cachedState, { historyComplete: false })
          }
          if (page) {
            // Page metadata is never a completeness marker. A changed live cache
            // or a pending interaction requires the existing authoritative recovery
            // path instead of discarding unseen events from the switch interval.
            if (
              cacheChanged ||
              pendingInteraction ||
              !adoptPagedHistory(result, result.messages, page)
            ) {
              seedEmptyTranscriptFromReply()
              retainIncompleteHistory(result)
            } else {
              chatScrollPositionStore.delete(targetStateKey)
            }
          } else if (pagedKey === targetStateKey && cacheChanged) {
            // Even a full reply can be older than a terminal event that changed the
            // target cache during the asynchronous select. Restore once settled.
            seedEmptyTranscriptFromReply()
            retainIncompleteHistory(result)
          } else {
            replaceMessages(chatItemsFromSessionMessages(result.messages))
          }
        }
        void refreshCurrentModelControls(request)
        void refreshSessions()
        openSessionTab(result.path, result.sessionGeneration)
      } finally {
        if (request === sessionRequestRef.current) {
          setIsSessionChanging(false)
        }
      }
    },
    [
      acknowledgeActiveSession,
      acknowledgeVisibleActiveConversation,
      adoptPagedHistory,
      applyCurrentSession,
      chatScrollPositionStore,
      openSessionTab,
      onResetSending,
      refreshCurrentModelControls,
      refreshSessions,
      rendererApi,
      replaceMessages,
      retainIncompleteHistory,
      resetAnalysisJupyterRuntimeForCwdChange,
      setAgentEventState,
      setIsSessionChanging
    ]
  )

  const onDeleteSession = useCallback(
    async (path: string, confirmed?: true): Promise<void> => {
      if (confirmed !== true) {
        showSnackbar(appCopy.confirmConversationDeletionFirst, 'warning')
        return
      }
      const storeBefore = useSessionStore.getState()
      if (storeBefore.deletingSessionsByPath.has(path)) {
        return
      }
      const request = sessionRequestRef.current
      const wasActive = path === storeBefore.activeSessionPath
      const deletedProjectId = lookupProjectIdForSession({ sessionPath: path })
      const deletedProject = deletedProjectId
        ? projectsRef.current.find((item) => item.id === deletedProjectId)
        : undefined
      const isRemoteSession =
        deletedProject?.location?.kind === 'ssh' ||
        (wasActive &&
          (storeBefore.activeProjectLocation?.kind === 'ssh' ||
            storeBefore.activeLegacyRemoteSession))
      const deletionMode = isRemoteSession ? 'remote' : 'local'
      const previousAgentEventState =
        deletionMode === 'local' && wasActive ? storeBefore.agentEventState : null
      const previousSessionTabWasOpened = sessionTabWasOpened
      const { removedSummary, previousActive } = storeBefore.beginSessionDeletion(
        path,
        deletionMode
      )

      const clearActiveSessionUi = (): void => {
        replaceMessages([])
        setSessionTabWasOpened(false)
        setIsConversationDocked(false)
        setActiveWorkspaceTabKey((currentKey) =>
          currentKey?.startsWith('session:') ? null : currentKey
        )
      }

      if (deletionMode === 'local' && wasActive && request === sessionRequestRef.current) {
        clearActiveSessionUi()
      }

      const rollbackFailedDeletion = async (): Promise<void> => {
        useSessionStore.getState().finishSessionDeletion(path, {
          restore: deletionMode === 'local' ? removedSummary : null,
          restoreActive: deletionMode === 'local' ? previousActive : null
        })
        if (deletionMode === 'local' && wasActive && request === sessionRequestRef.current) {
          if (previousAgentEventState) {
            setAgentEventState(previousAgentEventState)
          }
          setSessionTabWasOpened(previousSessionTabWasOpened)
          try {
            const current = await rendererApi.getCurrentSession()
            if (request === sessionRequestRef.current) {
              applyCurrentSession(
                current,
                { resetSending: true },
                { onCwdChanged: resetAnalysisJupyterRuntimeForCwdChange, onResetSending }
              )
            }
          } catch {
            // Keep UI responsive even if recovery read fails.
          }
        }
      }

      let result: Awaited<ReturnType<typeof rendererApi.deleteSession>>
      try {
        result = await rendererApi.deleteSession(path, confirmed)
        if (result.status === 'connection-required') {
          await rollbackFailedDeletion()
          showSnackbar(appCopy.remoteDeleteRequiresConnection, 'warning')
          return
        }
        if (result.status === 'confirmation-required') {
          await rollbackFailedDeletion()
          showSnackbar(appCopy.confirmConversationDeletionFirst, 'warning')
          return
        }
      } catch (error) {
        await rollbackFailedDeletion()
        showSnackbarError(error, appCopy.deleteConversationFailed)
        return
      }

      // Evict the project cache BEFORE releasing the deleting guard so mounted
      // ProjectRow instances remove the row synchronously with zero zombie flicker
      // and zero redundant IPC refetch.
      if (deletedProjectId) {
        evictProjectSessionFromCache(deletedProjectId, path)
      }
      unregisterSessionProject({
        sessionPath: path,
        phiSessionId:
          removedSummary?.phiSessionId ?? (wasActive ? storeBefore.activePhiSessionId : null)
      })
      useSessionStore.getState().finishSessionDeletion(path, {
        removeFromList: deletionMode === 'remote'
      })

      if (wasActive && request === sessionRequestRef.current) {
        const current = result.currentSession ?? (await rendererApi.getCurrentSession())
        if (request === sessionRequestRef.current) {
          applyCurrentSession(
            current,
            { resetSending: true },
            { onCwdChanged: resetAnalysisJupyterRuntimeForCwdChange, onResetSending }
          )
          void refreshCurrentModelControls(request)
          clearActiveSessionUi()
        }
      }

      if (!deletedProjectId && !removedSummary) {
        void refreshSessions()
      }
    },
    [
      rendererApi,
      applyCurrentSession,
      projectsRef,
      resetAnalysisJupyterRuntimeForCwdChange,
      onResetSending,
      refreshCurrentModelControls,
      replaceMessages,
      refreshSessions,
      sessionTabWasOpened,
      setAgentEventState,
      showSnackbar,
      showSnackbarError,
      setIsConversationDocked,
      setSessionTabWasOpened
    ]
  )

  const onExportSession = useCallback(
    (session: SessionSummary): void => {
      if (session.phiSessionId) {
        openLocalTrustedOverlay('session-export', () => setExportTarget(session))
      }
    },
    [openLocalTrustedOverlay, setExportTarget]
  )

  const confirmExportSession = useCallback(async (): Promise<void> => {
    if (!exportTarget?.phiSessionId || isExportingSession) return
    setIsExportingSession(true)
    try {
      const result = await rendererApi.exportSession(exportTarget.phiSessionId)
      setExportTarget(null)
      if (result) showSnackbar(appCopy.sessionExported(result.path), 'success')
    } catch (error) {
      showSnackbarError(error, appCopy.exportFailed)
    } finally {
      setIsExportingSession(false)
    }
  }, [
    exportTarget,
    isExportingSession,
    rendererApi,
    setExportTarget,
    setIsExportingSession,
    showSnackbar,
    showSnackbarError
  ])

  const showActiveConversationInSidebar = useCallback((): void => {
    setIsConversationDocked(true)
    setWorkspaceSidebarMode('conversations')
    setIsSidebarOpen(true)
  }, [setIsConversationDocked, setIsSidebarOpen, setWorkspaceSidebarMode])

  const applyFileOpenConversationLayout = useCallback((): void => {
    const next = sidebarStateForFileOpenConversationLayout(fileOpenConversationLayout)
    if (!next) return
    setIsConversationDocked(true)
    setWorkspaceSidebarMode(next.workspaceSidebarMode)
    setIsSidebarOpen(next.isSidebarOpen)
  }, [
    fileOpenConversationLayout,
    setIsConversationDocked,
    setIsSidebarOpen,
    setWorkspaceSidebarMode
  ])

  const onNotebookDirtyChange = useCallback(
    (file: { path: string }, dirty: boolean): void => {
      setWorkspaceFileTabs((tabs) => {
        const current = tabs.find(
          (tab) =>
            tab.kind === 'notebook' &&
            tab.path === file.path &&
            (!tab.ownerProjectId || tab.ownerProjectId === activeProjectId) &&
            (!tab.ownerCwd || tab.ownerCwd === activeCwd)
        )
        if (!current || Boolean(current.dirty) === dirty) return tabs
        const updated = { ...current, dirty }
        return dirty
          ? tabs.map((tab) => (tab.id === current.id ? updated : tab))
          : upsertReusableWorkspaceFileTab(tabs, updated)
      })
    },
    [activeCwd, activeProjectId, setWorkspaceFileTabs]
  )

  const blockNotebookWorkspaceOpen = useCallback(
    (path: string): boolean => {
      if (useSessionStore.getState().activeProjectLocation?.kind !== 'ssh') {
        return blockRemoteLocalFileAction()
      }
      const scope = getActiveRemoteProject()
      if (scope && remotePathInsideRoot(path, scope.canonicalRoot)) return false
      showSnackbarError(new Error(appCopy.wrongRemoteNotebook), appCopy.openNotebookFailed)
      return true
    },
    [blockRemoteLocalFileAction, getActiveRemoteProject, showSnackbarError]
  )

  const onOpenNotebookWorkspaceFile = useCallback(
    (path: string): void => {
      if (blockNotebookWorkspaceOpen(path)) return
      applyFileOpenConversationLayout()
      const session = useSessionStore.getState()
      const normalizedPath = absoluteWorkspacePath(session.activeCwd, path)
      const tabId = notebookWorkspaceTabId(session.activeProjectId, normalizedPath)
      const title = fileNameFromPath(normalizedPath)
      filePreviewRequestRef.current += 1
      setFilePreview(null)
      setActiveWorkspaceTabKey(workspaceFileTabKey(tabId))
      setWorkspaceFileTabs((tabs) => {
        const nextTab: WorkspaceFileTab = {
          id: tabId,
          path: normalizedPath,
          name: title,
          status: normalizedPath,
          absolutePath: normalizedPath,
          kind: 'notebook',
          pathKind: 'file',
          ownerProjectId: session.activeProjectId,
          ownerSessionPath: session.activeSessionPath,
          ownerCwd: session.activeCwd
        }
        return upsertReusableWorkspaceFileTab(tabs, nextTab)
      })
      setActiveWorkspaceFilePath(normalizedPath)
      navigateToView('analysis')
      const cachedFile = activateCachedAnalysisNotebook(normalizedPath)
      if (cachedFile) {
        setWorkspaceFileTabs((tabs) =>
          tabs.map((tab) =>
            tab.id === tabId
              ? {
                  ...tab,
                  path: cachedFile.path,
                  name: cachedFile.name,
                  status: cachedFile.relativePath,
                  absolutePath: cachedFile.path
                }
              : tab
          )
        )
        setActiveWorkspaceFilePath(cachedFile.path)
        return
      }
      void refreshAnalysisNotebooks()
      void refreshAnalysisKernels()
      void refreshAnalysisJupyterStatus()
      void onOpenAnalysisNotebook(normalizedPath).then((file) => {
        if (!file) return
        setWorkspaceFileTabs((tabs) =>
          tabs.map((tab) =>
            tab.id === tabId
              ? {
                  ...tab,
                  path: file.path,
                  name: file.name,
                  status: file.relativePath,
                  absolutePath: file.path
                }
              : tab
          )
        )
        setActiveWorkspaceFilePath(file.path)
      })
    },
    [
      applyFileOpenConversationLayout,
      blockNotebookWorkspaceOpen,
      activateCachedAnalysisNotebook,
      filePreviewRequestRef,
      onOpenAnalysisNotebook,
      refreshAnalysisJupyterStatus,
      refreshAnalysisKernels,
      refreshAnalysisNotebooks,
      setActiveWorkspaceFilePath,
      setFilePreview,
      setWorkspaceFileTabs,
      navigateToView
    ]
  )

  const onCreateCodeNotebook = useCallback(
    async (source: string): Promise<void> => {
      const origin = useSessionStore.getState()
      if (!origin.activeCwd || origin.isSessionChanging) return
      const request = sessionRequestRef.current
      try {
        const file = await rendererApi.createAnalysisNotebook(origin.activeCwd, undefined, source)
        const current = useSessionStore.getState()
        if (
          request === sessionRequestRef.current &&
          !current.isSessionChanging &&
          current.activeSessionPath === origin.activeSessionPath &&
          current.activeProjectId === origin.activeProjectId &&
          current.activeCwd === origin.activeCwd
        ) {
          onOpenNotebookWorkspaceFile(file.path)
        } else {
          showSnackbar(analysisCopy.createdNamed(file.path), 'success')
        }
      } catch (error) {
        showSnackbarError(error, analysisCopy.createNotebookFailed)
      }
    },
    [onOpenNotebookWorkspaceFile, rendererApi, showSnackbar, showSnackbarError]
  )

  const onStartProjectChat = useCallback(
    (project: Project): Promise<CurrentSession | null> => createChatSession(project),
    [createChatSession]
  )

  const onPromoteMemoryToCapability = useCallback(
    (project: Project, prompt: string): void => {
      setIsSettingsOpen(false)
      void createChatSession(project, prompt).catch((error: unknown) => {
        showSnackbarError(error, appCopy.readChatFailed)
      })
    },
    [createChatSession, setIsSettingsOpen, showSnackbarError]
  )

  const onCreateProject = useCallback(
    async (
      name: string,
      workingDirectory: string,
      permissionMode: PermissionMode,
      memoryEnabled?: boolean
    ): Promise<void> => {
      const project = await rendererApi.createProject(
        name,
        workingDirectory,
        permissionMode,
        memoryEnabled
      )
      await refreshProjects()
      if (homeCreateSelectRef.current) {
        homeCreateSelectRef.current = false
        selectHomeProject(project.id)
        return
      }
      setWorkspaceSidebarMode('projects')
      setIsSidebarOpen(true)
      setProjectExpansionOverrides((previous) => ({ ...previous, [project.id]: true }))
      requestScrollToProject(project.id)
      openHomeForNewConversation(project.id)
    },
    [
      openHomeForNewConversation,
      refreshProjects,
      rendererApi,
      requestScrollToProject,
      selectHomeProject,
      setIsSidebarOpen,
      setProjectExpansionOverrides,
      setWorkspaceSidebarMode
    ]
  )

  const onCreateRemoteProject = useCallback(
    async (input: RemoteProjectCreateInput): Promise<void> => {
      const knownIds = new Set(projectsRef.current.map((project) => project.id))
      const created = await rendererApi.createRemoteProject(input)
      remoteHostProbeStore.recordAvailability(input.hostProfileId, 'available')
      await refreshProjects()
      const targetProject =
        (created?.id
          ? projectsRef.current.find((project) => project.id === created.id)
          : undefined) ??
        projectsRef.current.find((project) => !knownIds.has(project.id)) ??
        created ??
        null
      if (homeCreateSelectRef.current) {
        homeCreateSelectRef.current = false
        if (targetProject) selectHomeProject(targetProject.id)
        return
      }
      setWorkspaceSidebarMode('projects')
      setIsSidebarOpen(true)
      if (targetProject) {
        setProjectExpansionOverrides((previous) => ({ ...previous, [targetProject.id]: true }))
        requestScrollToProject(targetProject.id)
        openHomeForNewConversation(targetProject.id)
      }
    },
    [
      openHomeForNewConversation,
      projectsRef,
      refreshProjects,
      rendererApi,
      requestScrollToProject,
      selectHomeProject,
      setIsSidebarOpen,
      setProjectExpansionOverrides,
      setWorkspaceSidebarMode
    ]
  )

  const onDeleteProjectEntry = useCallback(
    async (project: Project): Promise<void> => {
      const previousIndex = projectsRef.current.findIndex((item) => item.id === project.id)
      const optimisticProjects = projectsRef.current.filter((item) => item.id !== project.id)
      projectsRef.current = optimisticProjects
      setProjects(optimisticProjects)
      setProjectExpansionOverrides((previous) => {
        if (!(project.id in previous)) return previous
        const next = { ...previous }
        delete next[project.id]
        return next
      })
      try {
        await rendererApi.deleteProject(project.id)
        await refreshProjects()
      } catch (error) {
        setProjects((current) => {
          if (current.some((item) => item.id === project.id)) return current
          const restored = [...current]
          const insertAt =
            previousIndex >= 0 ? Math.min(previousIndex, restored.length) : restored.length
          restored.splice(insertAt, 0, project)
          projectsRef.current = restored
          return restored
        })
        showSnackbarError(error, appCopy.deleteProjectFailed)
      }
    },
    [
      projectsRef,
      refreshProjects,
      rendererApi,
      setProjectExpansionOverrides,
      setProjects,
      showSnackbarError
    ]
  )

  const onFetchProjectSessions = useCallback(
    async (workingDirectory: string, projectId?: string): Promise<SessionSummary[]> => {
      const project = projectId
        ? projectsRef.current.find((item) => item.id === projectId)
        : undefined
      if (projectId && !project) return []
      const runtimeAtReadStart = captureSessionRuntimeSnapshot()
      const sessions =
        project?.location.kind === 'ssh'
          ? await rendererApi.listProjectSessionsById(project.id)
          : await rendererApi.listProjectSessions(workingDirectory)
      return mergeSessionSummariesRuntimeState(sessions, workingDirectory, runtimeAtReadStart)
    },
    [mergeSessionSummariesRuntimeState, rendererApi, projectsRef]
  )

  const onOpenApprovalSession = useCallback(
    (path: string): void => {
      navigateToView('chat')
      setIsSettingsOpen(false)
      void onSelectSession(path)
    },
    [navigateToView, onSelectSession, setIsSettingsOpen]
  )

  useEffect(() => {
    const subscribe = rendererApi.onFocusSessionFromNotification
    if (!subscribe) return
    return subscribe((payload) => {
      if (!payload?.sessionPath) return
      navigateToView('chat')
      setIsSettingsOpen(false)
      void onSelectSession(payload.sessionPath)
    })
  }, [navigateToView, onSelectSession, rendererApi, setIsSettingsOpen])

  const [updateCheckRequestId, setUpdateCheckRequestId] = useState(0)

  const openSettings = useCallback(
    (category?: SettingsCategory): void => {
      if (category) {
        setSettingsCategory(category)
      }
      setSettingsOpenWithBrowserGate(true)
    },
    [setSettingsOpenWithBrowserGate, setSettingsCategory]
  )

  const onCheckForUpdates = useCallback((): void => {
    setUpdateCheckRequestId((current) => current + 1)
    openSettings('general')
  }, [openSettings])

  const onGoProviderSettings = useCallback((): void => {
    openSettings('providers')
  }, [openSettings])
  // A published auth overlay has already hidden the browser viewport; reopening
  // settings through the browser gate here would queue behind that same overlay.
  const showSettingsWithoutGate = useCallback((): void => {
    setIsSettingsOpen(true)
  }, [setIsSettingsOpen])

  useAppCommands({
    rendererApi,
    activeView,
    isSettingsOpen,
    isProviderDialogOpen,
    isNewProjectDialogOpen,
    closeProviderDialog,
    setIsSettingsOpen,
    setIsNewProjectDialogOpen,
    navigateToView,
    onNewChat,
    onToggleSearch: () => setSessionSearchOpenWithBrowserGate(!isSessionSearchOpen),
    openSettings,
    onCheckForUpdates
  })

  useSessionEventBridge({
    rendererApi,
    isSendingRef,
    projectsRef,
    refreshProjects,
    enqueueTrustedOverlay: enqueueBrowserTrustedOverlay,
    cancelTrustedOverlay: cancelBrowserTrustedOverlay,
    handleAuthInteractionEvent,
    showSettings: showSettingsWithoutGate,
    handleNotebookDraftChanged,
    handleNotebookFileChangedEvent,
    resetJupyterRuntimeForCwdChange: resetAnalysisJupyterRuntimeForCwdChange
  })

  useAppBootstrap({
    rendererApi,
    mergeSessionSummariesRuntimeState,
    applyCurrentSession,
    replaceMessages,
    setProjects,
    projectsRef,
    setSessions,
    showSnackbarError,
    resetJupyterRuntimeForCwdChange: resetAnalysisJupyterRuntimeForCwdChange,
    setPersonaMarkdownState,
    setNeedsPersonaSetup,
    setIsLoadingHomeSessions
  })

  useEffect(() => {
    if (!isSidebarOpen || workspaceSidebarMode !== 'projects') return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setProjectExpansionOverrides((previous) =>
        retainActiveProjectExpansion(previous, 'projects', projects, activeCwd, activeProjectId)
      )
    })
    return () => {
      cancelled = true
    }
  }, [
    activeCwd,
    activeProjectId,
    isSidebarOpen,
    projects,
    setProjectExpansionOverrides,
    workspaceSidebarMode
  ])

  useEffect(() => {
    if (activeView !== 'analysis') {
      setIsConversationDocked(false)
    }
  }, [activeView, setIsConversationDocked])

  useEffect(() => {
    if (
      !isSidebarOpen ||
      workspaceSidebarMode === 'conversations' ||
      workspaceSidebarMode === 'files'
    ) {
      return
    }
    void Promise.resolve().then(() => {
      if (workspaceSidebarMode === 'projects') {
        void refreshProjects()
      }
      if (workspaceSidebarMode === 'runtime') {
        void refreshAnalysisJupyterRuntimeStatus()
      }
      if (workspaceSidebarMode === 'plugins') {
        void refreshPhiPluginsForNavigation()
      }
      if (workspaceSidebarMode === 'skills') {
        void refreshSkillsForNavigation()
      }
      if (workspaceSidebarMode === 'mcp') {
        void refreshMcpServersForNavigation()
      }
      if (workspaceSidebarMode === 'wrappers') {
        void refreshWrappersForNavigation()
      }
    })
  }, [
    activeCwd,
    isSidebarOpen,
    refreshAnalysisJupyterRuntimeStatus,
    refreshMcpServersForNavigation,
    refreshPhiPluginsForNavigation,
    refreshProjects,
    refreshSkillsForNavigation,
    refreshWrappersForNavigation,
    workspaceSidebarMode
  ])

  useEffect(() => {
    if (activeView !== 'analysis') return
    void Promise.resolve().then(() => {
      void refreshAnalysisNotebooks()
      void refreshAnalysisKernels()
      void refreshAnalysisJupyterStatus()
    })
  }, [
    activeCwd,
    activeView,
    refreshAnalysisKernels,
    refreshAnalysisJupyterStatus,
    refreshAnalysisNotebooks
  ])

  const activeDraftKey = sessionDraftKey({
    phiSessionId: activePhiSessionId,
    path: activeSessionPath,
    cwd: activeCwd,
    sessionGeneration: activeSessionGeneration
  })
  const sessionModeTarget = {
    sessionPath: activeSessionPath,
    phiSessionId: activePhiSessionId,
    sessionGeneration: activeSessionGeneration
  }
  const onModeUpdated = useCallback(
    (current: CurrentSession) => {
      applyCurrentSession(current, undefined, {
        onCwdChanged: resetAnalysisJupyterRuntimeForCwdChange
      })
      const targetProjectId =
        current.projectId ??
        lookupProjectIdForSession({
          phiSessionId: current.phiSessionId,
          sessionPath: current.path
        })
      if (targetProjectId) {
        bumpProjectSessionRefresh(targetProjectId)
      }
    },
    [applyCurrentSession, resetAnalysisJupyterRuntimeForCwdChange, bumpProjectSessionRefresh]
  )
  const onModeError = useCallback(
    (error: unknown) => showSnackbarError(error, appCopy.permissionsFailed),
    [showSnackbarError]
  )
  const permissionModeControl = usePermissionMode({
    api: rendererApi,
    mode: currentPermissionMode,
    target: sessionModeTarget,
    onUpdated: onModeUpdated,
    onError: onModeError
  })
  const workModeControl = useWorkMode({
    api: rendererApi,
    mode: currentWorkMode,
    target: sessionModeTarget,
    onUpdated: onModeUpdated,
    onError: onModeError
  })
  const [draftImagesBySession, setDraftImagesBySession] = useState<
    Record<string, PromptImageInput[]>
  >({})
  const inputImages = useMemo(
    () => draftImagesBySession[activeDraftKey] ?? [],
    [activeDraftKey, draftImagesBySession]
  )
  const addInputImages = useCallback(
    (images: PromptImageInput[]): void => {
      setDraftImagesBySession((prev) => ({
        ...prev,
        [activeDraftKey]: [...(prev[activeDraftKey] ?? []), ...images].slice(0, MAX_PROMPT_IMAGES)
      }))
    },
    [activeDraftKey]
  )
  const removeInputImage = useCallback(
    (index: number): void => {
      setDraftImagesBySession((prev) => {
        const next = (prev[activeDraftKey] ?? []).filter((_, imageIndex) => imageIndex !== index)
        const updated = { ...prev }
        if (next.length) updated[activeDraftKey] = next
        else delete updated[activeDraftKey]
        return updated
      })
    },
    [activeDraftKey]
  )
  const clearInputImages = useCallback((): void => {
    setDraftImagesBySession((prev) => {
      if (!prev[activeDraftKey]) return prev
      const updated = { ...prev }
      delete updated[activeDraftKey]
      return updated
    })
  }, [activeDraftKey])
  const setActiveInput = useCallback(
    (value: string): void => {
      setDraftInputs((prev) => updateSessionDraft(prev, activeDraftKey, value))
    },
    [activeDraftKey, setDraftInputs]
  )
  // Run control (queue, stop, compaction) has one owner. The shell keeps the wiring:
  // the send pipeline, readiness inputs, and the effect that drains the queue.
  const {
    compactingSessions,
    isCompactingKey,
    contextUsageRefreshKey,
    activeQueuedPrompts,
    queuePromptText,
    removeQueuedPrompt,
    clearQueuedPrompts,
    reorderQueuedPrompt,
    restoreQueuedPrompt,
    dequeueQueuedPrompt,
    moveQueuedPromptsToSession,
    onStopGeneration,
    onCompactContext
  } = useChatRunControl({
    activeDraftKey,
    rendererApi,
    sendRequestRef,
    isSendingRef,
    setIsSendingMessage,
    setActiveInput,
    clearPendingInteractions,
    showSnackbar,
    showSnackbarError
  })

  const queuedPromptSendRef = useRef<string | null>(null)
  const activeQueuedPromptsRef = useRef(activeQueuedPrompts)
  useLayoutEffect(() => {
    activeQueuedPromptsRef.current = activeQueuedPrompts
  }, [activeQueuedPrompts])
  const isCurrentQueuedPrompt = useCallback(
    (prompt: QueuedPrompt): boolean => {
      const current = useSessionStore.getState()
      return (
        activeQueuedPromptsRef.current[0] === prompt &&
        !(typeof isQueueDraggingRef !== 'undefined' && isQueueDraggingRef.current) &&
        sameHistorySelection(prompt.target, activeHistorySelection()) &&
        !current.isSessionChanging &&
        !isSendingRef.current &&
        !sessionRuntimeStateIsBusy(current.activeSessionRuntimeState) &&
        !sessionRuntimeStatePausesQueue(current.activeSessionRuntimeState) &&
        !current.pendingApproval &&
        !current.pendingUserInteraction &&
        !isCompactingKey(
          sessionCompactionKey(
            prompt.target.phiSessionId,
            prompt.target.path,
            prompt.target.sessionGeneration
          )
        )
      )
    },
    [isCompactingKey]
  )

  const sendPromptWithCompleteHistory = usePromptSend({
    rendererApi,
    readiness: {
      modelStateReady: isModelStateReady,
      providers: providerStatuses,
      availableModels,
      models,
      selectedModel,
      openSettings
    },
    actions: {
      updateMessages,
      setIsSendingMessage,
      setDraftImagesBySession,
      setDraftInputs,
      setActiveSessionPath,
      setActivePhiSessionId,
      setClosedWorkspaceSessionTabKeys,
      setActiveWorkspaceTabKey,
      setSelectedModel,
      moveQueuedPromptsToSession,
      refreshSessions,
      showSnackbarError
    },
    activeDraftKey,
    activeSessionPath,
    isSendingRef,
    sendRequestRef
  })
  const sendPromptText = useCallback(
    (text: string, target: PromptTarget, options?: SendPromptOptions): Promise<boolean> => {
      if (!historyNeedsFull(target)) return sendPromptWithCompleteHistory(text, target, options)
      return ensureCompleteHistory(target).then((ready) =>
        ready && sameHistorySelection(target, activeHistorySelection())
          ? sendPromptWithCompleteHistory(text, target, options)
          : false
      )
    },
    [ensureCompleteHistory, historyNeedsFull, sendPromptWithCompleteHistory]
  )

  const onChatSubmit = useCallback(
    async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault()
      const current = useSessionStore.getState()
      if (
        current.isSessionChanging ||
        isCompactingKey(
          sessionCompactionKey(
            current.activePhiSessionId,
            current.activeSessionPath,
            current.activeSessionGeneration
          )
        )
      ) {
        return
      }
      const submittedInput = current.draftInputs[activeDraftKey] ?? ''
      const text = submittedInput.trim()
      const images = inputImages
      if (!text && images.length === 0) return
      if (images.length && selectedModel?.supportsImages === false) {
        showSnackbarError(new Error(appCopy.imagesUnsupported), appCopy.sendImagesFailed)
        return
      }
      const target: PromptTarget = {
        path: current.activeSessionPath,
        phiSessionId: current.activePhiSessionId ?? undefined,
        cwd: current.activeCwd,
        sessionGeneration: current.activeSessionGeneration
      }
      if (currentSessionIsBusyRef.current || isSendingRef.current) {
        queuePromptText(text, target, { images })
        clearInputImages()
        return
      }
      // Don't clear the draft until history is restored. A failed or superseded
      // read must leave the typed prompt and attached images untouched.
      const restoringHistory = historyNeedsFull(target)
      if (restoringHistory && !(await ensureCompleteHistory(target))) return
      if (!sameHistorySelection(target, activeHistorySelection())) return
      if (restoringHistory) {
        // A newer composer draft or a newly started run must not be cleared by
        // an older Send click waiting on IPC.
        const selected = useSessionStore.getState()
        if (
          (selected.draftInputs[activeDraftKey] ?? '') !== submittedInput ||
          selected.isSessionChanging ||
          isSendingRef.current ||
          sessionRuntimeStateIsBusy(selected.activeSessionRuntimeState)
        )
          return
        setActiveInput('')
        setDraftImagesBySession((previous) => {
          if (previous[activeDraftKey] !== images) return previous
          const next = { ...previous }
          delete next[activeDraftKey]
          return next
        })
      } else {
        setActiveInput('')
        clearInputImages()
      }
      await sendPromptText(text, target, { images })
    },
    [
      activeDraftKey,
      clearInputImages,
      ensureCompleteHistory,
      historyNeedsFull,
      inputImages,
      isCompactingKey,
      queuePromptText,
      selectedModel?.supportsImages,
      sendPromptText,
      setActiveInput,
      showSnackbarError
    ]
  )

  const onReplanPrompt = useCallback(
    async (phiSessionId: string, prompt: string): Promise<boolean | 'stopped'> => {
      const current = useSessionStore.getState()
      if (
        current.activePhiSessionId !== phiSessionId ||
        current.activeLegacyRemoteSession ||
        currentSessionIsBusyRef.current ||
        isSendingRef.current
      ) {
        return false
      }
      let stopped = false
      const sent = await sendPromptText(
        prompt,
        {
          path: current.activeSessionPath,
          phiSessionId,
          cwd: current.activeCwd,
          sessionGeneration: current.activeSessionGeneration
        },
        {
          appendUserMessage: false,
          suppressUserMessageEvent: true,
          onRunCancelled: () => {
            stopped = true
          }
        }
      )
      return sent === false && stopped ? 'stopped' : sent
    },
    [sendPromptText]
  )

  const onAuditPlanRun = useCallback(
    (prompt: string): void => {
      const text = prompt.trim()
      if (!text) return
      const current = useSessionStore.getState()
      const phiSessionId = current.activePhiSessionId
      if (
        !phiSessionId ||
        current.isSessionChanging ||
        current.activeLegacyRemoteSession ||
        currentSessionIsBusyRef.current ||
        isSendingRef.current ||
        isCompactingKey(
          sessionCompactionKey(
            phiSessionId,
            current.activeSessionPath,
            current.activeSessionGeneration
          )
        )
      ) {
        return
      }
      void sendPromptText(text, {
        path: current.activeSessionPath,
        phiSessionId,
        cwd: current.activeCwd,
        sessionGeneration: current.activeSessionGeneration
      })
    },
    [isCompactingKey, sendPromptText]
  )

  const onArchivePlanFindings = useCallback(
    async (entries: readonly SaveEmpiricalMemoryInput[]): Promise<number> => {
      if (!activeProjectId || entries.length === 0) return 0
      let saved = 0
      for (const entry of entries) {
        await rendererApi.saveProjectMemoryEmpirical(activeProjectId, entry)
        saved += 1
      }
      return saved
    },
    [activeProjectId, rendererApi]
  )

  const onSavePersonaMarkdown = useCallback(
    async (markdown: string): Promise<void> => {
      const next = await rendererApi.setPersonaMarkdown(markdown)
      setPersonaMarkdownState(next)
      setNeedsPersonaSetup(false)
    },
    [rendererApi]
  )

  const onCompleteOnboarding = useCallback(
    async (description: string): Promise<void> => {
      const markdown = await rendererApi.completeOnboarding(description)
      setPersonaMarkdownState(markdown)
      setNeedsPersonaSetup(false)
      setShowOnboarding(false)
    },
    [rendererApi, setShowOnboarding]
  )

  const onSkipOnboarding = useCallback(async (): Promise<void> => {
    await rendererApi.skipOnboarding()
    setNeedsPersonaSetup(false)
    setShowOnboarding(false)
  }, [rendererApi, setShowOnboarding])

  const onStartHomePrompt = async (request: HomePromptRequest): Promise<void> => {
    const text = request.text.trim()
    const images = request.images ?? []
    if (!text && images.length === 0) return
    const project = request.projectId
      ? (projectsRef.current.find((item) => item.id === request.projectId) ?? null)
      : null
    const targetModels =
      project?.location?.kind === 'ssh'
        ? availableModels.filter((model) => model.cursorRichRoutes !== true)
        : availableModels
    if (modelStateReadyRef.current && targetModels.length === 0) {
      openSettings('providers')
      throw new Error(appCopy.homePromptNotSent)
    }
    const targetModelOption = request.model
      ? (targetModels.find(
          (model) =>
            model.providerId === request.model?.providerId &&
            model.modelId === request.model?.modelId
        ) ?? null)
      : (selectedModel ?? pickDefaultModelOption(targetModels))
    if (images.length && targetModelOption?.supportsImages === false) {
      const error = new Error(appCopy.imagesUnsupported)
      showSnackbarError(error, appCopy.sendImagesFailed)
      throw error
    }
    const created = project ? await onStartProjectChat(project) : await openNewChat()
    if (!created) {
      // Another session change replaced this one; keep the text in the home box.
      const error = new Error(appCopy.homePromptNotStarted)
      showSnackbarError(error, appCopy.homePromptNotStarted)
      throw error
    }
    // The home box is gone from here on, so an unsent message goes to the new conversation's composer.
    let target: CurrentSession = created
    await sendHomePrompt({
      isModelStateReady: () => modelStateReadyRef.current,
      send: async () => {
        if (project?.location?.kind === 'ssh' && request.model) {
          await rendererApi.selectModel(request.model.providerId, request.model.modelId, 'session')
        }
        if (request.permissionMode !== target.permissionMode) {
          target = await rendererApi.updateCurrentSessionPermissionMode(request.permissionMode, {
            sessionPath: target.path,
            phiSessionId: target.phiSessionId ?? null,
            sessionGeneration: target.sessionGeneration
          })
        }
        if (request.workMode !== target.workMode) {
          target = await rendererApi.updateCurrentSessionWorkMode(request.workMode, {
            sessionPath: target.path,
            phiSessionId: target.phiSessionId ?? null,
            sessionGeneration: target.sessionGeneration
          })
        }
        applyCurrentSession(target, undefined, {
          onCwdChanged: resetAnalysisJupyterRuntimeForCwdChange
        })
        return sendPromptText(
          text,
          {
            path: target.path,
            phiSessionId: target.phiSessionId,
            cwd: target.cwd,
            sessionGeneration: target.sessionGeneration
          },
          images.length ? { images } : undefined
        )
      },
      keepUnsentText: () => {
        const draftKey = sessionDraftKey({
          phiSessionId: target.phiSessionId,
          path: target.path,
          cwd: target.cwd,
          sessionGeneration: target.sessionGeneration
        })
        setDraftInputs((previous) => updateSessionDraft(previous, draftKey, text))
        if (images.length) {
          setDraftImagesBySession((previous) => ({ ...previous, [draftKey]: images }))
        }
      },
      reportUnsent: () => {
        const error = new Error(appCopy.homePromptNotSent)
        showSnackbarError(error, appCopy.homePromptNotSent)
      }
    })
  }

  // Path routing: which surface opens a file, a directory, a notebook, or a
  // wrapper result. The precedence lives in the hook so the shell only wires it.
  const {
    previewDirectoryPathInWorkspaceTab,
    openRemoteWorkspacePath,
    onOpenWorkspaceFileFromSidebar,
    onOpenFilePreview,
    onOpenLocalPath,
    onOpenDefaultPreviewPath,
    onOpenWrapperResult
  } = useFilePathOpeners({
    applyFileOpenConversationLayout,
    getActiveCwd,
    setActiveWorkspaceTabKey,
    previewFilePath,
    previewDirectoryPath,
    openPathWithSystemDefault,
    getActiveRemoteProject,
    blockRemoteLocalFileAction,
    showSnackbarError,
    onOpenNotebookWorkspaceFile,
    activeWrapperResultScope,
    isActiveWrapperResultUri,
    openWrapperResultPath
  })

  const onRetryRemoteConnection = useRemoteConnectionRetry(rendererApi, showSnackbarError)

  const onRevealPreviewPathInWorkspace = useCallback(
    (path: string, kind: LocalPathKind = 'file'): void => {
      if (path.startsWith('ssh://')) {
        setWorkspaceSidebarMode('files')
        setIsSidebarOpen(true)
      }
      onRevealPreviewPath(path, kind)
    },
    [onRevealPreviewPath, setIsSidebarOpen, setWorkspaceSidebarMode]
  )

  const onOpenInputAddMenu = useCallback((): void => {
    void refreshSkills()
    void refreshPromptAgents()
  }, [refreshPromptAgents, refreshSkills])

  const onPickInputFiles = useCallback(async (): Promise<string[]> => {
    try {
      return await rendererApi.pickInputFiles()
    } catch (error) {
      showSnackbarError(error, appCopy.selectFilesFailed)
      return []
    }
  }, [rendererApi, showSnackbarError])
  const onListInputDirectory = useCallback(
    (path: string) => rendererApi.listDirectory(path),
    [rendererApi]
  )
  const onListChatInputDirectory = useCallback(
    async (path: string) => {
      const state = useSessionStore.getState()
      if (state.activeProjectLocation?.kind !== 'ssh') {
        return rendererApi.listDirectory(path)
      }
      const scope = getActiveRemoteProject()
      if (!scope) {
        throw new Error(appCopy.remoteFilesUnavailable)
      }
      const remotePath = resolveRemoteInputDirectoryPath(
        path,
        state.activeDisplayCwd,
        scope.canonicalRoot
      )
      const listing = await rendererApi.listRemoteWorkspaceDirectory({
        sessionId: scope.sessionId,
        projectId: scope.projectId,
        path: remotePath
      })
      return normalizeRemoteInputDirectoryListing(listing, scope.hostAlias, scope.canonicalRoot)
    },
    [getActiveRemoteProject, rendererApi]
  )

  const selectedPrompts = useMemo(() => {
    if (activePrompts.length === 0) return EMPTY_ACTIVE_PROMPTS
    return activePrompts.filter((item) => item.providerId === providerDialogProviderId)
  }, [activePrompts, providerDialogProviderId])
  const isResourceWorkspaceView = isWorkspaceResourceKind(activeView)
  const isChatWorkspaceView =
    activeView === 'chat' || activeView === 'projects' || activeView === 'analysis'
  const isWorkspaceView = isChatWorkspaceView || isResourceWorkspaceView
  const isAnalysisWorkspaceView = activeView === 'analysis'
  // Toggling a slot also cancels a pending browser link open, so the link does
  // not steal the panel the user just asked for.
  const onToggleWorkspaceSidePanel = useCallback(
    (mode: WorkspaceSidePanelMode): void => {
      browserLinkOpeningCoordinator.invalidate()
      toggleWorkspaceSidePanelForLayout(mode)
    },
    [browserLinkOpeningCoordinator, toggleWorkspaceSidePanelForLayout]
  )
  const closeSidePanelFocusRafRef = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (closeSidePanelFocusRafRef.current !== null) {
        window.cancelAnimationFrame(closeSidePanelFocusRafRef.current)
        closeSidePanelFocusRafRef.current = null
      }
    },
    []
  )
  const onCloseWorkspaceSidePanelSlot = useCallback(
    (mode: WorkspaceSidePanelMode): void => {
      closeWorkspaceSidePanel(mode)
      if (closeSidePanelFocusRafRef.current !== null) {
        window.cancelAnimationFrame(closeSidePanelFocusRafRef.current)
      }
      closeSidePanelFocusRafRef.current = window.requestAnimationFrame(() => {
        closeSidePanelFocusRafRef.current = null
        document
          .querySelector<HTMLButtonElement>(`[data-phi-workspace-panel-toggle="${mode}"]`)
          ?.focus()
      })
    },
    [closeWorkspaceSidePanel]
  )
  const onRefreshWorkspaceSidePanel = refreshWorkspaceSidePanelTree
  const activeSession = useMemo(
    () =>
      activeSessionPath
        ? (sessions.find((session) =>
            activePhiSessionId
              ? session.phiSessionId === activePhiSessionId
              : session.path === activeSessionPath
          ) ?? null)
        : null,
    [activePhiSessionId, activeSessionPath, sessions]
  )
  const activeProject = useMemo(
    () =>
      activeCwd
        ? (projects.find((project) => project.id === activeProjectId) ??
          projects.find(
            (project) => project.location?.kind !== 'ssh' && project.workingDirectory === activeCwd
          ) ??
          null)
        : null,
    [activeCwd, activeProjectId, projects]
  )
  const activeRemoteConnection =
    activeProjectLocation?.kind === 'ssh' ? activeProject?.remoteConnection : undefined
  const previousRemoteConnectionPhaseRef = useRef<RemoteProjectReachability | null>(null)
  useEffect(() => {
    const phase =
      activeProjectLocation?.kind === 'ssh' ? (activeRemoteConnection?.phase ?? 'unchecked') : null
    const previous = previousRemoteConnectionPhaseRef.current
    previousRemoteConnectionPhaseRef.current = phase
    if (!phase || !shouldRetryRemoteReads(previous, phase)) return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      refreshWorkspaceSidePanelTree()
      const currentScope = getActiveRemoteProject()
      if (
        filePreview?.status === 'error' &&
        currentScope &&
        remotePathWithinProjectUri(
          filePreview.path,
          currentScope.hostAlias,
          currentScope.canonicalRoot
        )
      ) {
        loadFilePreview(filePreview.path, filePreview.pathKind ?? 'file')
      }
    })
    return () => {
      cancelled = true
    }
  }, [
    activeProjectLocation?.kind,
    activeRemoteConnection?.phase,
    filePreview,
    getActiveRemoteProject,
    loadFilePreview,
    refreshWorkspaceSidePanelTree
  ])
  const activeRemoteFileScope = useMemo(
    () =>
      activeProjectLocation?.kind === 'ssh' && activeProject?.remoteHostAlias
        ? {
            hostAlias: activeProject.remoteHostAlias,
            canonicalRoot: activeProjectLocation.canonicalRoot
          }
        : null,
    [activeProject, activeProjectLocation]
  )
  const workspaceFilesRootPath =
    activeProjectLocation?.kind === 'ssh'
      ? activeRemoteFileScope
        ? remoteWorkspaceUri(activeRemoteFileScope.hostAlias, activeRemoteFileScope.canonicalRoot)
        : ''
      : activeCwd
  const onSelectRemoteUploadDirectory = useCallback(
    (path: string): void => {
      if (activeProjectId && activeRemoteFileScope) {
        rememberRemoteUploadDestination(activeProjectId, path)
      }
    },
    [activeProjectId, activeRemoteFileScope]
  )
  const onDropRemoteProjectFiles = useCallback(
    async (paths: string[], destinationPath: string): Promise<void> => {
      if (!activeProjectId || !activeRemoteFileScope) {
        showSnackbarError(new Error(appCopy.uploadRequiresSsh), appCopy.uploadFailed)
        return
      }
      const destinationDirectory = remoteUploadDestinationDirectory(
        destinationPath,
        activeRemoteFileScope.hostAlias,
        activeRemoteFileScope.canonicalRoot
      )
      if (destinationDirectory === null) {
        showSnackbarError(new Error(appCopy.uploadDestinationOutsideProject), appCopy.uploadFailed)
        return
      }
      try {
        const job = await rendererApi.prepareRemoteProjectUpload(activeProjectId, {
          sourcePaths: paths,
          destinationDirectory
        })
        let confirmed = !job.requiresConfirmation
        if (job.requiresConfirmation) {
          confirmed = await confirm({
            title: appCopy.confirmUploadTitle,
            description: appCopy.confirmUpload(
              job.totalFiles,
              (job.totalBytes / 1024 ** 3).toFixed(2)
            ),
            confirmLabel: appCopy.confirmUploadAction
          })
        }
        if (!confirmed) {
          await rendererApi.cancelRemoteProjectUpload(job.id)
          return
        }
        await rendererApi.startRemoteProjectUpload(activeProjectId, job.id, { confirmed })
        showSnackbar(appCopy.uploadQueued, 'info')
      } catch (error) {
        showSnackbarError(error, appCopy.uploadFailed)
      }
    },
    [activeProjectId, activeRemoteFileScope, confirm, rendererApi, showSnackbar, showSnackbarError]
  )

  const onDeletedActiveFileRef = useRef<(remainingTabs: typeof workspaceFileTabs) => void>(() => {})
  const showWorkspaceFileWarning = useCallback(
    (message: string): void => showSnackbar(message, 'warning'),
    [showSnackbar]
  )
  const handleDeletedActiveFile = useCallback(
    (remainingTabs: WorkspaceFileTab[]): void => onDeletedActiveFileRef.current(remainingTabs),
    []
  )
  const workspaceFileActions = useWorkspaceFileActions({
    rootPath: workspaceFilesRootPath,
    rendererApi,
    getActiveCwd,
    getActiveRemoteProject,
    workspace: {
      filePreview,
      filePreviewCache,
      workspaceFileTabs,
      activeWorkspaceFilePath,
      setFilePreview,
      clearCachedFilePreview,
      setWorkspaceFileTabs,
      setActiveWorkspaceFilePath,
      filePreviewRequestRef
    },
    onChanged: onRefreshWorkspaceSidePanel,
    onOpenFile: onOpenWorkspaceFileFromSidebar,
    onReloadFile: loadFilePreview,
    onOpenDirectory: previewDirectoryPathInWorkspaceTab,
    onDownloadFile: downloadWrapperResultFile,
    onRevealFile: onRevealPreviewPath,
    onNotice: showWorkspaceFileWarning,
    onDeletedActiveFile: handleDeletedActiveFile
  })

  useEffect(() => {
    if (typeof rendererApi.onRemoteProjectUploadsChanged !== 'function') return undefined
    return rendererApi.onRemoteProjectUploadsChanged((job) => {
      if (job.status !== 'completed') return
      refreshWorkspaceSidePanelTree()
      const renamed = job.files.filter((file) => file.resolution === 'renamed')
      if (renamed.length > 0) {
        const names = renamed
          .slice(0, 3)
          .map((file) => file.destinationPath?.split('/').pop())
          .filter(Boolean)
          .join(getUiLanguage() === 'zh-CN' ? '、' : ', ')
        showSnackbar(appCopy.uploadRenamed(renamed.length, names), 'info')
      }
    })
  }, [refreshWorkspaceSidePanelTree, rendererApi, showSnackbar])
  const remoteFileIdentity =
    activeProjectLocation?.kind === 'ssh'
      ? `${activeProjectId ?? ''}:${activeRemoteFileScope?.hostAlias ?? ''}:${activeProjectLocation.canonicalRoot}`
      : null
  const previousRemoteFileIdentityRef = useRef<string | null>(null)
  const conversationTitle = useMemo(() => {
    void uiLanguage // Localized fallback titles are read through the shared copy proxy.
    return workspaceConversationTitle({
      session: activeSession,
      sessionName: activeSessionName,
      messageTitle,
      fallback: appCopy.newChat
    })
  }, [activeSession, activeSessionName, messageTitle, uiLanguage])
  const activeSessionTabBeacon = useMemo(
    () =>
      sessionBeaconKind({
        status: activeSessionRuntimeState.status,
        unreadKind: activeSessionRuntimeState.unreadKind,
        backgroundRunning: activeSessionHasBackgroundActivity
      }),
    [
      activeSessionRuntimeState.status,
      activeSessionRuntimeState.unreadKind,
      activeSessionHasBackgroundActivity
    ]
  )
  const currentSessionTab = useMemo<WorkspaceSessionTab>(() => {
    void uiLanguage // Default titles and scope labels follow the selected interface language.
    return {
      key: workspaceSessionTabKey(activeSessionPath, activeSessionGeneration),
      kind: 'session',
      itemId: activeSessionPath ?? `fresh:${activeSessionGeneration}`,
      title: conversationTitle,
      subtitle: activeProject?.name ?? workspaceScopeLabelForCwd(activeCwd, projects),
      sessionPath: activeSessionPath,
      sessionGeneration: activeSessionGeneration,
      sidebarMode: activeProject ? 'projects' : 'conversations',
      beaconKind: activeSessionTabBeacon
    }
  }, [
    activeCwd,
    activeProject,
    activeSessionGeneration,
    activeSessionPath,
    activeSessionTabBeacon,
    conversationTitle,
    projects,
    uiLanguage
  ])
  useLayoutEffect(() => {
    const previous = previousRemoteFileIdentityRef.current
    if (!shouldClearWorkspaceFilesForRemoteSwitch(previous, remoteFileIdentity)) {
      previousRemoteFileIdentityRef.current = remoteFileIdentity
      return
    }
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      clearFileWorkspace({ preserveNotebookTabs: true })
      setActiveWorkspaceTabKey(currentSessionTab.key)
      if (activeView === 'analysis') navigateToView('chat')
      previousRemoteFileIdentityRef.current = remoteFileIdentity
    })
    return () => {
      cancelled = true
    }
  }, [activeView, clearFileWorkspace, currentSessionTab.key, navigateToView, remoteFileIdentity])
  useLayoutEffect(() => {
    if (
      !activeWrapperResultScope ||
      wrapperResultBelongsToProject(activeWrapperResultScope, activeProjectId)
    )
      return
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      clearFileWorkspace({ preserveNotebookTabs: true })
      setActiveWorkspaceTabKey(currentSessionTab.key)
      if (activeView === 'analysis') navigateToView('chat')
    })
    return () => {
      cancelled = true
    }
  }, [
    activeProjectId,
    activeView,
    activeWrapperResultScope,
    clearFileWorkspace,
    currentSessionTab.key,
    navigateToView
  ])
  const workspaceFileWorkspaceTabs = useMemo<WorkspaceFileWorkspaceTab[]>(
    () =>
      workspaceFileTabs.map((tab) => ({
        key: workspaceFileTabKey(tab.id),
        kind: tab.kind,
        id: tab.id,
        itemId: tab.id,
        name: tab.name,
        status: tab.status,
        title: tab.name,
        subtitle: tab.status,
        path: tab.path,
        pathKind: tab.pathKind,
        absolutePath: tab.absolutePath ?? tab.path,
        dirty: tab.dirty
      })),
    [workspaceFileTabs]
  )
  const isConversationDockedInSidebar =
    activeView === 'analysis' &&
    isSidebarOpen &&
    workspaceSidebarMode === 'conversations' &&
    isConversationDocked &&
    Boolean(activeSessionPath) &&
    sessionTabWasOpened &&
    !closedWorkspaceSessionTabKeys.has(currentSessionTab.key)
  const shouldShowSessionWorkspaceTab = !isConversationDockedInSidebar
  const visibleWorkspaceTabs = useMemo(() => {
    return resolveWorkspaceResourceTabIcons(
      visibleWorkspaceTabsForState({
        currentSessionTab,
        workspaceTabs,
        workspaceFileTabs: workspaceFileWorkspaceTabs,
        closedSessionTabKeys: closedWorkspaceSessionTabKeys,
        shouldShowSessionTab: shouldShowSessionWorkspaceTab,
        sessionTabWasOpened
      }),
      { plugins: phiPluginsState.plugins, skills, mcp: mcpServers, wrappers: wrapperCatalog }
    )
  }, [
    closedWorkspaceSessionTabKeys,
    currentSessionTab,
    sessionTabWasOpened,
    shouldShowSessionWorkspaceTab,
    phiPluginsState.plugins,
    skills,
    mcpServers,
    wrapperCatalog,
    workspaceFileWorkspaceTabs,
    workspaceTabs
  ])
  const sidebarSelectedSessionPath =
    !sessionTabWasOpened || closedWorkspaceSessionTabKeys.has(currentSessionTab.key)
      ? null
      : activeSessionPath
  const effectiveActiveWorkspaceTabKey =
    activeWorkspaceTabKey ??
    (activeView === 'analysis' && activeWorkspaceFilePath
      ? workspaceFileTabKey(
          workspaceFileTabs.find(
            (tab) =>
              tab.path === activeWorkspaceFilePath &&
              (!tab.ownerProjectId || tab.ownerProjectId === activeProjectId)
          )?.id ?? activeWorkspaceFilePath
        )
      : activeView === 'chat' && sessionTabWasOpened
        ? currentSessionTab.key
        : null)
  const activeWorkspaceTab =
    visibleWorkspaceTabs.find((tab) => tab.key === effectiveActiveWorkspaceTabKey) ?? null
  const isActiveConversationVisible =
    Boolean(activeSessionPath) &&
    ((activeView === 'chat' && activeWorkspaceTab?.kind === 'session') ||
      isConversationDockedInSidebar)
  useLayoutEffect(() => {
    activeConversationVisibleRef.current = isActiveConversationVisible
  }, [isActiveConversationVisible])
  const activeWorkspaceResourceTab =
    activeWorkspaceTab && isWorkspaceResourceKind(activeWorkspaceTab.kind)
      ? activeWorkspaceTab
      : null
  const notebookAiDefaultModel = useMemo<ModelOption | null>(() => {
    const projectModelSelection = activeProject?.defaultModel ?? null
    if (projectModelSelection) {
      return (
        modelOptionFromSelection(projectModelSelection, models) ?? {
          providerId: projectModelSelection.providerId,
          modelId: projectModelSelection.modelId,
          name: `${projectModelSelection.providerId}/${projectModelSelection.modelId}`,
          thinkingLevels: []
        }
      )
    }
    return selectedModel
  }, [activeProject, models, selectedModel])
  const activeWorkspaceIsProject = Boolean(activeProject)
  const showProjectSessionPlaceholder = activeView === 'projects' && !activeWorkspaceIsProject
  const activeSessionHasWork =
    sessionStatusIsBusy(activeSession) || sessionRuntimeStateIsBusy(activeSessionRuntimeState)
  const currentSessionIsBusy = isSendingMessage || activeSessionHasWork
  const queuedPromptsPaused = sessionRuntimeStatePausesQueue(activeSessionRuntimeState)
  const activeContextCompactionKey = useMemo(
    () => sessionCompactionKey(activePhiSessionId, activeSessionPath, activeSessionGeneration),
    [activePhiSessionId, activeSessionGeneration, activeSessionPath]
  )
  const currentSessionIsCompacting = compactingSessions.has(activeContextCompactionKey)
  useEffect(() => {
    currentSessionIsBusyRef.current = currentSessionIsBusy || currentSessionIsCompacting
  }, [currentSessionIsBusy, currentSessionIsCompacting])
  const recoverTrackedHistory = useCallback(
    (snapshot: IncompleteSessionHistorySnapshot): Promise<boolean> | undefined =>
      historyNeedsFull(snapshot) ? ensureCompleteHistory(snapshot) : undefined,
    [ensureCompleteHistory, historyNeedsFull]
  )
  useRestoreIncompleteSessionHistory({
    rendererApi,
    phiSessionId: activePhiSessionId,
    path: activeSessionPath,
    sessionGeneration: activeSessionGeneration,
    runtime: activeSessionRuntimeState,
    blocked:
      isSessionChanging ||
      (historyPagingStatus?.mode === 'paged' && !historyPagingStatus.dirty) ||
      historyPagingStatus?.error === true ||
      currentSessionIsBusy ||
      currentSessionIsCompacting ||
      Boolean(pendingApproval || pendingUserInteraction),
    isSendingRef,
    isBusyRef: currentSessionIsBusyRef,
    recover: recoverTrackedHistory
  })
  const onRetryUserMessage = useCallback(
    async (message: UserMessageRetryTarget): Promise<void> => {
      const origin = activeHistorySelection()
      const text = message.content.trim()
      let images: PromptImageInput[]
      try {
        images = await Promise.all(
          (message.images ?? []).map((image) =>
            'data' in image ? Promise.resolve(image) : rendererApi.readPromptImage(image)
          )
        )
      } catch (error) {
        showSnackbarError(error, appCopy.retryImageFailed)
        return
      }
      if (!text && images.length === 0) return
      if (!sameHistorySelection(origin, activeHistorySelection())) return
      const state = useSessionStore.getState()
      const target: PromptTarget = {
        path: state.activeSessionPath,
        phiSessionId: state.activePhiSessionId ?? undefined,
        cwd: state.activeCwd,
        sessionGeneration: state.activeSessionGeneration
      }
      const sendOptions: SendPromptOptions = {
        appendUserMessage: false,
        retryUserMessageId: message.id,
        suppressUserMessageEvent: true,
        images
      }
      if (currentSessionIsBusyRef.current || isSendingRef.current) {
        queuePromptText(text, target, sendOptions)
        return
      }
      // The editor closes once the send starts; awaiting the full run would keep
      // the message in edit mode until the reply finishes.
      await new Promise<void>((resolve) => {
        void sendPromptText(text, target, { ...sendOptions, onSendStarted: resolve }).then(
          () => resolve(),
          () => resolve()
        )
      })
    },
    [queuePromptText, rendererApi, sendPromptText, showSnackbarError]
  )
  const onResumeOlderKernelPrompt = useCallback(
    async (params: {
      sessionId: string
      sessionPath: string | null
      cwd?: string
      message: UserMessageRetryTarget
    }): Promise<boolean> => {
      const text = params.message.content.trim()
      let images: PromptImageInput[]
      try {
        images = await Promise.all(
          (params.message.images ?? []).map((image) =>
            'data' in image ? Promise.resolve(image) : rendererApi.readPromptImage(image)
          )
        )
      } catch (error) {
        showSnackbarError(error, appCopy.retryImageFailed)
        return false
      }
      if (!text && images.length === 0) return false
      const state = useSessionStore.getState()
      const isViewingTargetSession = state.activePhiSessionId === params.sessionId
      if (isViewingTargetSession) {
        const target: PromptTarget = {
          path: params.sessionPath,
          phiSessionId: params.sessionId,
          cwd: params.cwd ?? state.activeCwd,
          sessionGeneration: state.activeSessionGeneration
        }
        const sendOptions: SendPromptOptions = {
          appendUserMessage: false,
          retryUserMessageId: params.message.id,
          suppressUserMessageEvent: true,
          images
        }
        return await sendPromptText(text, target, sendOptions)
      }
      // User switched to another session while background polling ran: resume the original
      // session silently in the main process without hijacking the active composer or tab.
      const result = await rendererApi.sendPrompt(text, {
        path: params.sessionPath,
        phiSessionId: params.sessionId,
        cwd: params.cwd ?? '',
        ...(images.length ? { images } : {}),
        suppressUserMessageEvent: true,
        retryUserMessageId: params.message.id
      })
      return Boolean(result)
    },
    [rendererApi, sendPromptText, showSnackbarError]
  )
  const onSendQueuedPrompt = useCallback(
    async (id: string): Promise<void> => {
      if (
        queuedPromptSendRef.current !== null ||
        isSessionChanging ||
        isCompactingKey(activeContextCompactionKey)
      ) {
        return
      }
      const promptIndex = activeQueuedPrompts.findIndex((item) => item.id === id)
      if (promptIndex < 0) return
      const prompt = activeQueuedPrompts[promptIndex]
      if (
        prompt.sendOptions?.retryUserMessageId &&
        (currentSessionIsBusyRef.current || isSendingRef.current)
      ) {
        return
      }
      let sendStarted = false
      let runCancelled = false

      queuedPromptSendRef.current = id
      try {
        const current = useSessionStore.getState()
        const currentDraftKey = sessionDraftKey({
          phiSessionId: current.activePhiSessionId,
          path: current.activeSessionPath,
          cwd: current.activeCwd,
          sessionGeneration: current.activeSessionGeneration
        })
        if (
          currentDraftKey !== activeDraftKey ||
          current.activeSessionGeneration !== prompt.target.sessionGeneration ||
          current.activeSessionPath !== prompt.target.path ||
          (current.activePhiSessionId ?? undefined) !== prompt.target.phiSessionId ||
          current.activeCwd !== prompt.target.cwd ||
          isCompactingKey(activeContextCompactionKey) ||
          !activeQueuedPromptsRef.current.some((item) => item.id === id)
        ) {
          return
        }
        const sent = await sendPromptText(prompt.text, prompt.target, {
          ...prompt.sendOptions,
          ...(currentSessionIsBusyRef.current || isSendingRef.current ? { followUp: true } : {}),
          restoreDraftOnFailure: false,
          shouldDispatch: () =>
            queuedPromptSendRef.current === id &&
            !(
              prompt.sendOptions?.retryUserMessageId &&
              (currentSessionIsBusyRef.current || isSendingRef.current)
            ) &&
            sameHistorySelection(prompt.target, activeHistorySelection()) &&
            !useSessionStore.getState().isSessionChanging &&
            !isCompactingKey(activeContextCompactionKey) &&
            activeQueuedPromptsRef.current.some((item) => item === prompt) &&
            (prompt.sendOptions?.shouldDispatch?.() ?? true),
          // Admission failures leave the prompt queued. After dispatch starts, this
          // handler owns failure recovery so a newer composer draft stays untouched.
          onSendStarted: () => {
            sendStarted = true
            removeQueuedPrompt(id)
          },
          onRunCancelled: () => {
            runCancelled = true
            prompt.sendOptions?.onRunCancelled?.()
          }
        })
        if (sendStarted && !sent && !runCancelled) restoreQueuedPrompt(prompt, promptIndex)
      } catch (error) {
        if (sendStarted && !runCancelled) restoreQueuedPrompt(prompt, promptIndex)
        showSnackbarError(error, appCopy.sendMessageFailed)
      } finally {
        if (queuedPromptSendRef.current === id) queuedPromptSendRef.current = null
      }
    },
    [
      activeContextCompactionKey,
      activeDraftKey,
      activeQueuedPrompts,
      isCompactingKey,
      isSessionChanging,
      removeQueuedPrompt,
      restoreQueuedPrompt,
      sendPromptText,
      showSnackbarError
    ]
  )
  const onEditQueuedPrompt = useCallback(
    (id: string): string | undefined => {
      const currentInput = useSessionStore.getState().draftInputs[activeDraftKey] ?? ''
      if (currentInput.length > 0 || inputImages.length > 0) return undefined
      const prompt = activeQueuedPrompts.find((item) => item.id === id)
      if (!prompt) return undefined
      const images = prompt.sendOptions?.images ?? []
      if (images.length > 0) {
        setDraftImagesBySession((previous) => ({
          ...previous,
          [activeDraftKey]: images
        }))
      }
      removeQueuedPrompt(id)
      return prompt.text
    },
    [activeDraftKey, activeQueuedPrompts, inputImages, removeQueuedPrompt]
  )
  const forkInProgressRef = useRef(false)
  const onForkUserMessage = useCallback(
    async (eventId: string): Promise<void> => {
      if (forkInProgressRef.current) return
      const origin = activeHistorySelection()
      const sourceId = origin.phiSessionId
      if (!sourceId) return
      forkInProgressRef.current = true
      try {
        if (historyNeedsFull(origin) && !(await ensureCompleteHistory(origin))) return
        if (!sameHistorySelection(origin, activeHistorySelection())) return
        const fork = await rendererApi.forkSession(sourceId, eventId)
        if (useSessionStore.getState().activePhiSessionId !== sourceId) {
          void refreshSessions()
          return
        }
        await onSelectSession(fork.path)
      } catch (error) {
        showSnackbarError(error, appCopy.forkFailed)
      } finally {
        forkInProgressRef.current = false
      }
    },
    [
      ensureCompleteHistory,
      historyNeedsFull,
      onSelectSession,
      refreshSessions,
      rendererApi,
      showSnackbarError
    ]
  )
  useEffect(() => {
    if (
      !historyPagingStatus ||
      historyPagingStatus.mode !== 'paged' ||
      historyPagingStatus.loading ||
      (historyPagingStatus.error && !historyPagingStatus.dirty) ||
      (!historyPagingStatus.dirty && activeQueuedPrompts.length === 0) ||
      currentSessionIsBusy ||
      currentSessionIsCompacting ||
      isSessionChanging ||
      pendingApproval ||
      pendingUserInteraction ||
      (!historyPagingStatus.dirty && queuedPromptsPaused) ||
      isBusy
    )
      return
    void ensureCompleteHistory(historyPagingStatus.selection)
  }, [
    activeQueuedPrompts.length,
    currentSessionIsBusy,
    currentSessionIsCompacting,
    ensureCompleteHistory,
    historyPagingStatus,
    isBusy,
    isSessionChanging,
    pendingApproval,
    pendingUserInteraction,
    queuedPromptsPaused
  ])
  useQueuedPromptDrain({
    queue: { activeQueuedPrompts, dequeueQueuedPrompt, isCurrentQueuedPrompt },
    session: {
      currentSessionIsBusy,
      currentSessionIsCompacting,
      queuedPromptsPaused: queuedPromptsPaused || isQueueDragging,
      isSessionChanging: isSessionChanging || historyPagingStatus !== null,
      isBusy
    },
    readiness: { modelStateReady: isModelStateReady, providers: providerStatuses, availableModels },
    isSendingRef,
    queuedPromptSendRef,
    sendPromptText
  })
  const activeWorkspaceTitle = useMemo(() => {
    void uiLanguage // Localized fallback titles are read through the shared copy proxy.
    if (showProjectSessionPlaceholder) return appCopy.projectChat
    if (isChatWorkspaceView && visibleWorkspaceTabs.length === 0) return appCopy.home
    if (isResourceWorkspaceView) {
      if (
        activeWorkspaceResourceTab?.kind === 'plugins' &&
        activeWorkspaceResourceTab.itemId === 'installed'
      )
        return resourceUi.plugins
      return (
        activeWorkspaceResourceTab?.title ??
        workspaceResourceKindLabel(activeView as WorkspaceResourceKind)
      )
    }
    if (!isChatWorkspaceView) return activeView
    return conversationTitle
  }, [
    activeView,
    activeWorkspaceResourceTab,
    conversationTitle,
    isChatWorkspaceView,
    isResourceWorkspaceView,
    showProjectSessionPlaceholder,
    visibleWorkspaceTabs.length,
    uiLanguage
  ])
  const activeWorkspaceScopeLabel =
    activeProject?.name ?? workspaceScopeLabelForCwd(activeCwd, projects)
  const showWorkspaceTabs =
    visibleWorkspaceTabs.length > 0 &&
    (activeView === 'chat' || activeView === 'analysis' || isResourceWorkspaceView)
  const showWorkspaceTitlebar =
    !isAnalysisWorkspaceView && !isResourceWorkspaceView && !showWorkspaceTabs
  const showHomeWorkspace =
    isChatWorkspaceView && visibleWorkspaceTabs.length === 0 && !showProjectSessionPlaceholder
  const isWorkspaceSidebarModeExpanded = useCallback(
    (mode: WorkspaceSidebarMode): boolean =>
      workspaceSidebarModeIsExpanded({
        isSidebarOpen,
        workspaceSidebarMode,
        mode
      }),
    [isSidebarOpen, workspaceSidebarMode]
  )

  const activeWorkspaceFileTab =
    workspaceFileTabs.find(
      (tab) => workspaceFileTabKey(tab.id) === effectiveActiveWorkspaceTabKey
    ) ?? null
  const cachedActiveFilePreview =
    activeWorkspaceFileTab && activeWorkspaceFileTab.kind !== 'notebook'
      ? (filePreviewCache[activeWorkspaceFileTab.path] ?? null)
      : null
  const workspaceViewMode = workspaceViewModeFor({
    showWorkspaceTabs,
    isAnalysisWorkspaceView,
    analysisFilePreviewAvailable: Boolean(
      activeWorkspaceFileTab && activeWorkspaceFileTab.kind !== 'notebook'
    ),
    chatSelected: activeView === 'chat',
    visibleTabCount: visibleWorkspaceTabs.length
  })
  const activeFilePreviewState = useMemo<FilePreviewPanelState | null>(() => {
    if (
      activeWrapperResultScope &&
      !wrapperResultBelongsToProject(activeWrapperResultScope, activeProjectId)
    ) {
      return null
    }
    if (!activeWorkspaceFileTab || activeWorkspaceFileTab.kind === 'notebook') {
      return null
    }
    if (filePreview && filePreviewStatePath(filePreview) === activeWorkspaceFileTab.path) {
      return filePreview
    }
    if (cachedActiveFilePreview) {
      return cachedActiveFilePreview
    }
    return activeWorkspaceFileTab.pathKind === 'directory'
      ? {
          status: 'loading',
          path: activeWorkspaceFileTab.path,
          pathKind: 'directory'
        }
      : {
          status: 'loading',
          path: activeWorkspaceFileTab.path
        }
  }, [
    activeProjectId,
    activeWorkspaceFileTab,
    activeWrapperResultScope,
    cachedActiveFilePreview,
    filePreview
  ])
  const activeWorkspaceSidePanelPath =
    activeWrapperResultScope &&
    !wrapperResultBelongsToProject(activeWrapperResultScope, activeProjectId)
      ? null
      : (activeWorkspaceFilePath ?? (filePreview ? filePreviewStatePath(filePreview) : null))

  const showCachedOrLoadFilePreview = useCallback(
    (tab: WorkspaceFileTab): void => {
      const cachedPreview = filePreviewCache[tab.path] ?? null
      if (cachedPreview) {
        filePreviewRequestRef.current += 1
        setFilePreview(cachedPreview)
        return
      }
      loadFilePreview(tab.path, tab.pathKind)
    },
    [filePreviewCache, filePreviewRequestRef, loadFilePreview, setFilePreview]
  )
  const onOpenSessionFromSidebar = useCallback(
    async (path: string): Promise<void> => {
      setIsConversationDocked(false)
      await onSelectSession(path)
      navigateToView('chat')
    },
    [navigateToView, onSelectSession, setIsConversationDocked]
  )

  const [pendingNotebookTab, setPendingNotebookTab] = useState<{
    id: string
    path: string
    ownerSessionPath: string
    ownerCwd: string
  } | null>(null)

  const onSelectWorkspaceFileTab = useCallback(
    (tabLike: AnalysisWorkspaceFileTab): void => {
      const tab = workspaceFileTabs.find((item) => item.id === tabLike.id)
      if (!tab) return
      if (
        tab.kind === 'notebook' &&
        (tab.ownerProjectId
          ? tab.ownerProjectId !== activeProjectId
          : tab.ownerCwd && tab.ownerCwd !== activeCwd)
      ) {
        if (!tab.ownerSessionPath) {
          showSnackbar(appCopy.selectNotebookProject, 'warning')
          return
        }
        setPendingNotebookTab({
          id: tab.id,
          path: tab.path,
          ownerSessionPath: tab.ownerSessionPath,
          ownerCwd: tab.ownerCwd ?? activeCwd
        })
        void onOpenSessionFromSidebar(tab.ownerSessionPath).catch((error) => {
          setPendingNotebookTab(null)
          showSnackbarError(error, appCopy.openNotebookFailed)
        })
        return
      }
      if (
        tab.kind === 'notebook' &&
        tab.ownerProjectId === activeProjectId &&
        (tab.ownerCwd !== activeCwd || tab.ownerSessionPath !== activeSessionPath)
      ) {
        setWorkspaceFileTabs((tabs) =>
          tabs.map((item) =>
            item.id === tab.id
              ? { ...item, ownerCwd: activeCwd, ownerSessionPath: activeSessionPath }
              : item
          )
        )
      }
      setActiveWorkspaceTabKey(workspaceFileTabKey(tab.id))
      setActiveWorkspaceFilePath(tab.path)
      navigateToView('analysis')
      if (tab.kind === 'notebook') {
        if (!activateCachedAnalysisNotebook(tab.path)) {
          onOpenNotebookWorkspaceFile(tab.path)
        }
        return
      }
      showCachedOrLoadFilePreview(tab)
    },
    [
      activeCwd,
      activeProjectId,
      activeSessionPath,
      activateCachedAnalysisNotebook,
      onOpenSessionFromSidebar,
      onOpenNotebookWorkspaceFile,
      setActiveWorkspaceFilePath,
      setWorkspaceFileTabs,
      showSnackbar,
      showSnackbarError,
      showCachedOrLoadFilePreview,
      workspaceFileTabs,
      navigateToView
    ]
  )

  useEffect(() => {
    if (
      !pendingNotebookTab ||
      activeCwd !== pendingNotebookTab.ownerCwd ||
      activeSessionPath !== pendingNotebookTab.ownerSessionPath
    )
      return
    let cancelled = false
    // Let the scope-switch layout effect clear old previews before restoring this tab.
    void Promise.resolve().then(() => {
      const session = useSessionStore.getState()
      if (
        cancelled ||
        session.activeCwd !== pendingNotebookTab.ownerCwd ||
        session.activeSessionPath !== pendingNotebookTab.ownerSessionPath
      )
        return
      if (!workspaceFileTabs.some((tab) => tab.id === pendingNotebookTab.id)) {
        setPendingNotebookTab(null)
        return
      }
      setPendingNotebookTab(null)
      onOpenNotebookWorkspaceFile(pendingNotebookTab.path)
    })
    return () => {
      cancelled = true
    }
  }, [
    activeCwd,
    activeSessionPath,
    onOpenNotebookWorkspaceFile,
    pendingNotebookTab,
    workspaceFileTabs
  ])

  const continueAfterRemovedFileTabs = useCallback(
    (remainingTabs: typeof workspaceFileTabs): void => {
      const nextTab = remainingTabs.at(-1) ?? null
      cancelActiveWrapperResultRead()
      if (!nextTab) {
        filePreviewRequestRef.current += 1
        setFilePreview(null)
        setActiveWorkspaceFilePath(null)
        setActiveWorkspaceTabKey(null)
        closeActiveNotebook()
        navigateToView(viewAfterLastFileTab(workspaceSidebarMode))
        return
      }
      if (nextTab.kind === 'notebook') {
        onSelectWorkspaceFileTab(nextTab)
        return
      }
      setActiveWorkspaceTabKey(workspaceFileTabKey(nextTab.id))
      setActiveWorkspaceFilePath(nextTab.path)
      setActiveAnalysisNotebook(null)
      showCachedOrLoadFilePreview(nextTab)
    },
    [
      cancelActiveWrapperResultRead,
      closeActiveNotebook,
      filePreviewRequestRef,
      navigateToView,
      onSelectWorkspaceFileTab,
      setActiveAnalysisNotebook,
      setActiveWorkspaceFilePath,
      setFilePreview,
      showCachedOrLoadFilePreview,
      workspaceSidebarMode
    ]
  )
  useLayoutEffect(() => {
    onDeletedActiveFileRef.current = continueAfterRemovedFileTabs
  }, [continueAfterRemovedFileTabs])

  const onCloseWorkspaceFileTab = useCallback(
    (tabLike: AnalysisWorkspaceFileTab): void => {
      const closingTab = workspaceFileTabs.find((tab) => tab.id === tabLike.id)
      if (!closingTab) return
      if (
        closingTab.dirty ||
        (closingTab.kind !== 'notebook' && textFileHasUnsavedChanges(closingTab.path))
      ) {
        showSnackbar(appCopy.saveFileFirst, 'warning')
        return
      }
      if (closingTab.kind !== 'notebook') useTextFileDrafts.getState().release(closingTab.path)
      const remainingTabs = workspaceFileTabs.filter((tab) => tab.id !== closingTab.id)
      setWorkspaceFileTabs(remainingTabs)
      if (closingTab.kind !== 'notebook') clearCachedFilePreview(closingTab.path)
      if (
        closingTab.kind === 'notebook' &&
        closingTab.ownerCwd === activeCwd &&
        (!closingTab.ownerProjectId || closingTab.ownerProjectId === activeProjectId)
      ) {
        forgetCachedAnalysisNotebook(closingTab.path)
      }

      if (workspaceFileTabKey(closingTab.id) !== effectiveActiveWorkspaceTabKey) {
        if (
          closingTab.kind !== 'notebook' &&
          filePreview &&
          filePreviewStatePath(filePreview) === closingTab.path
        ) {
          cancelActiveWrapperResultRead()
          filePreviewRequestRef.current += 1
          setFilePreview(null)
        }
        return
      }

      continueAfterRemovedFileTabs(remainingTabs)
    },
    [
      activeCwd,
      activeProjectId,
      cancelActiveWrapperResultRead,
      clearCachedFilePreview,
      continueAfterRemovedFileTabs,
      effectiveActiveWorkspaceTabKey,
      filePreview,
      filePreviewRequestRef,
      forgetCachedAnalysisNotebook,
      setFilePreview,
      setWorkspaceFileTabs,
      showSnackbar,
      workspaceFileTabs
    ]
  )

  const onCloseCurrentFilePreview = useCallback((): void => {
    if (!filePreview) return
    const previewPath = filePreviewStatePath(filePreview)
    const previewTab = workspaceFileTabs.find(
      (tab) => tab.kind !== 'notebook' && tab.path === previewPath
    )
    if (previewTab) {
      onCloseWorkspaceFileTab(previewTab)
      return
    }

    filePreviewRequestRef.current += 1
    clearCachedFilePreview(previewPath)
    setFilePreview(null)
    if (activeWorkspaceFilePath === previewPath) {
      setActiveWorkspaceFilePath(null)
    }
  }, [
    activeWorkspaceFilePath,
    clearCachedFilePreview,
    filePreview,
    filePreviewRequestRef,
    onCloseWorkspaceFileTab,
    setActiveWorkspaceFilePath,
    setFilePreview,
    workspaceFileTabs
  ])

  const {
    upsertTab: upsertWorkspaceTab,
    selectTab: onSelectWorkspaceTab,
    closeTab: closeWorkspaceTabRaw,
    openResourceTab: openWorkspaceResourceTab,
    openPluginsTab: onOpenPhiPlugins,
    openPluginTab: onOpenPhiPluginTab,
    openSkillTab: onOpenSkillTab
  } = useWorkspaceTabNavigation({
    workspaceTabs,
    setWorkspaceTabs,
    activeWorkspaceTabKey,
    setActiveWorkspaceTabKey,
    visibleWorkspaceTabs,
    effectiveActiveWorkspaceTabKey,
    activeSkillId,
    activeMcpServerId,
    selectedWrapperId,
    setWorkspaceSidebarMode,
    setActiveSkillId,
    setActiveMcpServerId,
    setSelectedWrapperId,
    setSessionTabWasOpened,
    setClosedWorkspaceSessionTabKeys,
    navigateToView,
    onSelectSession,
    acknowledgeActiveSession,
    onSelectWorkspaceFileTab,
    onCloseWorkspaceFileTab,
    activeSessionPath: activeSessionPath ?? null
  })

  const onCloseWorkspaceTab = useCallback(
    (tab: WorkspaceTab): void => {
      if (tab.kind === 'session') {
        acknowledgeVisibleActiveConversation()
        setIsConversationDocked(false)
      }
      chatScrollPositionStore.delete(tab.key)
      tabViewStateStore.deleteScope(tab.key)
      if (tab.kind === 'session') {
        const sessionState = useSessionStore.getState()
        const stateKey = sessionStateKey({
          phiSessionId:
            tab.sessionPath === sessionState.activeSessionPath
              ? sessionState.activePhiSessionId
              : null,
          path: tab.sessionPath,
          cwd: sessionState.activeCwd,
          sessionGeneration: tab.sessionGeneration
        })
        chatScrollPositionStore.delete(stateKey)
        tabViewStateStore.deleteScope(stateKey)
      }
      closeWorkspaceTabRaw(tab)
    },
    [
      acknowledgeVisibleActiveConversation,
      chatScrollPositionStore,
      closeWorkspaceTabRaw,
      setIsConversationDocked,
      tabViewStateStore
    ]
  )

  const onOpenAgentSession = useCallback(
    (item: AgentExecutionItem, options?: { title?: string }): void => {
      const parent = useSessionStore.getState()
      const stateKey =
        parent.activeAgentEventStateKey ??
        sessionStateKey({
          phiSessionId: parent.activePhiSessionId,
          path: parent.activeSessionPath,
          cwd: parent.activeCwd,
          sessionGeneration: parent.activeSessionGeneration
        })
      const tab = subagentSessionTab(item, {
        stateKey,
        sessionId: parent.activePhiSessionId,
        sessionPath: parent.activeSessionPath,
        cwd: parent.activeDisplayCwd,
        title: options?.title,
        remoteFiles:
          parent.activeProjectLocation?.kind === 'ssh'
            ? {
                sessionId: parent.activePhiSessionId ?? '',
                projectId: parent.activeProjectId ?? '',
                hostAlias: getActiveRemoteProject()?.hostAlias ?? '',
                remoteRoot: parent.activeProjectLocation.remoteRoot,
                canonicalRoot: parent.activeProjectLocation.canonicalRoot
              }
            : undefined
      })
      upsertWorkspaceTab(tab)
      onSelectWorkspaceTab(tab)
    },
    [onSelectWorkspaceTab, upsertWorkspaceTab, getActiveRemoteProject]
  )

  const onOpenPlanStepSession = useCallback(
    (step: PlanRunTimelineStepSnapshot, details: PlanRunState | null): void => {
      const item = resolvePlanStepExecutionItem(
        useSessionStore.getState().agentEventState.messages,
        step,
        details
      )
      if (!item) return
      onOpenAgentSession(item, { title: planStepSessionTitle(step, item.agentName) })
    },
    [onOpenAgentSession]
  )

  const onOpenAgentJobSession = useCallback(
    (job: BackgroundAgentJob): void => {
      const open = async (): Promise<void> => {
        const current = useSessionStore.getState()
        if (job.sessionPath && job.sessionPath !== current.activeSessionPath) {
          await onSelectSession(job.sessionPath)
          if (useSessionStore.getState().activeSessionPath !== job.sessionPath) return
        }
        const item = resolveJobAgentExecutionItem(
          useSessionStore.getState().agentEventState.messages,
          job
        )
        onOpenAgentSession(item)
      }
      void open()
    },
    [onOpenAgentSession, onSelectSession]
  )

  const onOpenSubagentPath = useCallback(
    (path: string, kind: LocalPathKind): void => {
      if (activeWorkspaceTab?.kind !== 'subagent') return
      const tab = activeWorkspaceTab
      const open = async (): Promise<void> => {
        // Path routing uses the active workspace; restore the owning context first.
        const current = useSessionStore.getState()
        if (tab.parentSessionPath && tab.parentSessionPath !== current.activeSessionPath) {
          await onSelectSession(tab.parentSessionPath)
          if (useSessionStore.getState().activeSessionPath !== tab.parentSessionPath) return
        } else if (!tab.parentSessionPath && current.activeCwd !== tab.cwd) {
          return
        }
        onOpenLocalPath(path, kind)
      }
      void open().catch((error: unknown) => showSnackbarError(error, appCopy.readChatFailed))
    },
    [activeWorkspaceTab, onSelectSession, onOpenLocalPath, showSnackbarError]
  )

  const onSetSkillDisabled = useCallback(
    async (skill: SkillSummary, disabled: boolean): Promise<void> => {
      try {
        await setSkillDisabled(skill, disabled)
        showSnackbar(
          disabled ? resourceActionMessages.skillDisabled : resourceActionMessages.skillEnabled,
          'success'
        )
      } catch (error) {
        showSnackbarError(
          error,
          disabled
            ? resourceActionMessages.skillDisableFailed
            : resourceActionMessages.skillEnableFailed
        )
        throw error
      }
    },
    [setSkillDisabled, showSnackbar, showSnackbarError]
  )

  const onSetSkillGlobalEnabled = useCallback(
    async (skill: SkillSummary, enabled: boolean): Promise<void> => {
      try {
        await setGlobalEnabled(skill, enabled)
        showSnackbar(
          enabled
            ? resourceActionMessages.skillGlobalEnabled
            : resourceActionMessages.skillGlobalDisabled,
          'success'
        )
      } catch (error) {
        showSnackbarError(
          error,
          enabled
            ? resourceActionMessages.skillEnableFailed
            : resourceActionMessages.skillDisableFailed
        )
        throw error
      }
    },
    [setGlobalEnabled, showSnackbar, showSnackbarError]
  )

  const onSetSkillProjectOverride = useCallback(
    async (skill: SkillSummary, value: boolean | null): Promise<void> => {
      const projectCwd =
        activeProject?.location.kind === 'ssh' ? null : activeProject?.workingDirectory
      if (!projectCwd) throw new Error(resourceActionMessages.noLocalProject)
      try {
        await setProjectOverride(skill, value, projectCwd)
        showSnackbar(
          value === null
            ? resourceActionMessages.skillFollowGlobal
            : value
              ? resourceActionMessages.skillProjectEnabled
              : resourceActionMessages.skillProjectDisabled,
          'success'
        )
      } catch (error) {
        showSnackbarError(error, resourceActionMessages.skillProjectUpdateFailed)
        throw error
      }
    },
    [activeProject, setProjectOverride, showSnackbar, showSnackbarError]
  )

  const onSetSidebarSkillEnabled = useCallback(
    (skill: SkillSummary, enabled: boolean): Promise<void> =>
      skill.projectOverride != null &&
      activeProject?.location.kind !== 'ssh' &&
      activeProject?.workingDirectory
        ? onSetSkillProjectOverride(skill, enabled)
        : onSetSkillGlobalEnabled(skill, enabled),
    [activeProject, onSetSkillProjectOverride, onSetSkillGlobalEnabled]
  )

  const onInstallSkillPackage = useCallback(
    async (registryDir: string, entry: PackageRegistryEntryView): Promise<void> => {
      await rendererApi.installPackage(registryDir, 'skill', entry.id, entry.version)
      await refreshSkills()
      showSnackbar(resourceActionMessages.installedAndEnabled(entry.title), 'success')
    },
    [refreshSkills, rendererApi, showSnackbar]
  )

  /**
   * An uninstalled or removed resource no longer has anything to show, so its tab closes
   * the same way as the tab's own close button. There is one resource tab per kind.
   */
  const closeRemovedResourceTab = useCallback(
    (kind: WorkspaceResourceKind, itemId: string): void => {
      const tab = workspaceTabs.find(
        (candidate) => candidate.kind === kind && candidate.itemId === itemId
      )
      if (tab) onCloseWorkspaceTab(tab)
    },
    [onCloseWorkspaceTab, workspaceTabs]
  )

  // Wrapper packages are removed from inside the wrapper views. The catalog keeps disabled
  // wrappers, so a wrapper that drops out of a loaded catalog was removed: close its tab.
  const loadedWrapperIdsRef = useRef<ReadonlySet<string> | null>(null)
  useEffect(() => {
    if (isLoadingWrappers || wrapperError) return
    const ids = new Set(wrapperCatalog.map((entry) => entry.id))
    const previous = loadedWrapperIdsRef.current
    loadedWrapperIdsRef.current = ids
    if (!previous) return
    for (const id of previous) {
      if (!ids.has(id)) closeRemovedResourceTab('wrappers', id)
    }
  }, [closeRemovedResourceTab, isLoadingWrappers, wrapperCatalog, wrapperError])

  const onUninstallPhiPlugin = useCallback(
    async (plugin: PhiPluginDisplayItem): Promise<boolean> => {
      const uninstalled = await phiPluginsState.uninstall(plugin)
      if (uninstalled) {
        closeRemovedResourceTab('plugins', plugin.id)
        // The in-page notice would vanish with the tab; confirm in the app snackbar instead.
        phiPluginsState.clearNotice()
        showSnackbar(pluginCopy.uninstallCompleted(plugin.title), 'success')
      }
      return uninstalled
    },
    [closeRemovedResourceTab, phiPluginsState, showSnackbar]
  )

  const onDeleteSkill = useCallback(
    async (skill: SkillSummary): Promise<void> => {
      try {
        await deleteSkill(skill)
        showSnackbar(resourceActionMessages.skillUninstalled, 'success')
        closeRemovedResourceTab('skills', skill.id)
      } catch (error) {
        showSnackbarError(error, resourceActionMessages.skillUninstallFailed)
        throw error
      }
    },
    [closeRemovedResourceTab, deleteSkill, showSnackbar, showSnackbarError]
  )

  const onOpenMcpServerTab = useCallback(
    (server: McpServerSummary): void => {
      setActiveMcpServerId(server.id)
      openWorkspaceResourceTab({
        kind: 'mcp',
        itemId: server.id,
        title: server.title ?? server.name,
        subtitle: server.sourcePath ?? server.command,
        connectorId: server.connectorId ?? server.packageId,
        icon: server.icon,
        connectorUrl: server.url
      })
    },
    [openWorkspaceResourceTab, setActiveMcpServerId]
  )

  const onOpenWrapperTab = useCallback(
    (entry: WrapperCompositionCatalogItem): void => {
      setSelectedWrapperId(entry.id)
      openWorkspaceResourceTab({
        kind: 'wrappers',
        itemId: entry.id,
        title: entry.name,
        icon: entry.icon,
        subtitle: entry.id
      })
      // Runs the agent started while this view was closed (wrapper_run) only exist on disk.
      // Reload just the runs: a full refresh flips the sidebar to its loading spinner and
      // swaps the catalog, which repaints the whole view instead of only the detail page.
      void refreshWrapperRuns()
    },
    [openWorkspaceResourceTab, refreshWrapperRuns, setSelectedWrapperId]
  )

  const onOpenWrapperRunFromJobs = useCallback(
    (canonicalId: string): void => {
      const entry = wrapperCatalog.find((item) => item.id === canonicalId)
      if (entry) {
        onOpenWrapperTab(entry)
        return
      }
      setWorkspaceSidebarMode('wrappers')
      setIsSidebarOpen(true)
    },
    [onOpenWrapperTab, wrapperCatalog, setIsSidebarOpen, setWorkspaceSidebarMode]
  )

  const onRemoveMcpServer = useCallback(
    async (server: McpServerSummary): Promise<void> => {
      if (server.userStdio) {
        await window.api.removeLocalMcpConnector(server.name)
      } else {
        if (!server.managed || !server.url)
          throw new Error(resourceActionMessages.connectorCannotRemove)
        await window.api.removeRemoteMcpConnector(server.name, server.url)
      }
      await refreshMcpServers()
      showSnackbar(resourceActionMessages.connectorRemoved, 'success')
      closeRemovedResourceTab('mcp', server.id)
    },
    [closeRemovedResourceTab, refreshMcpServers, showSnackbar]
  )

  const [isSidebarResizing, setIsSidebarResizing] = useState(false)
  const sidebarResizeCancelRef = useRef<(() => void) | null>(null)
  useEffect(() => () => sidebarResizeCancelRef.current?.(), [])

  const onStartSidebarResize = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      sidebarResizeCancelRef.current?.()
      setIsSidebarResizing(true)
      const stopDrag = startHorizontalResizeDrag({
        event,
        initialWidth: sidebarWidth,
        computeWidth: (clientX) =>
          Math.min(
            maxNavigationPaneWidth,
            Math.max(minNavigationPaneWidth, clientX - activityBarWidth)
          ),
        onWidthChange: setSidebarWidth
      })
      const finishResize = (): void => {
        setIsSidebarResizing(false)
        document.removeEventListener('mouseup', finishResize)
        window.removeEventListener('blur', finishResize)
      }
      document.addEventListener('mouseup', finishResize, { once: true })
      window.addEventListener('blur', finishResize, { once: true })
      sidebarResizeCancelRef.current = () => {
        stopDrag()
        finishResize()
      }
    },
    [setSidebarWidth, sidebarWidth]
  )

  const onSelectWorkspaceSidebarMode = useCallback(
    (mode: WorkspaceSidebarMode): void => {
      setWorkspaceSidebarMode(mode)
      if (workspaceSidebarMode === mode) {
        setIsSidebarOpen((value) => !value)
        return
      }
      setIsSidebarOpen(true)
    },
    [workspaceSidebarMode, setIsSidebarOpen, setWorkspaceSidebarMode]
  )

  const onDockConversationToSidebar = useCallback(
    (tab: WorkspaceSessionTab): void => {
      if (tab.key !== currentSessionTab.key) return
      const target = activeWorkspaceFileTab ?? workspaceFileTabs.at(-1) ?? null
      if (!target) return
      onSelectWorkspaceFileTab(target)
      showActiveConversationInSidebar()
    },
    [
      activeWorkspaceFileTab,
      currentSessionTab.key,
      onSelectWorkspaceFileTab,
      showActiveConversationInSidebar,
      workspaceFileTabs
    ]
  )

  const onShowConversationListInSidebar = useCallback((): void => {
    setIsConversationDocked(false)
    setWorkspaceSidebarMode('conversations')
    setIsSidebarOpen(true)
  }, [setIsConversationDocked, setIsSidebarOpen, setWorkspaceSidebarMode])

  const onRestoreConversationToMain = useCallback((): void => {
    setIsConversationDocked(false)
    onSelectWorkspaceTab(currentSessionTab)
    setWorkspaceSidebarMode(workspaceFilesRootPath ? 'files' : 'conversations')
    setIsSidebarOpen(true)
  }, [
    currentSessionTab,
    onSelectWorkspaceTab,
    setIsConversationDocked,
    setIsSidebarOpen,
    setWorkspaceSidebarMode,
    workspaceFilesRootPath
  ])

  const onNewChatFromSidebar = useCallback(async (): Promise<void> => {
    openHomeForNewConversation(null)
  }, [openHomeForNewConversation])

  const onStartProjectChatFromSidebar = useCallback(
    async (project: Project): Promise<void> => {
      openHomeForNewConversation(project.id)
    },
    [openHomeForNewConversation]
  )

  const onSelectProjectFromSearch = useCallback(
    (project: Project): void => {
      setIsConversationDocked(false)
      setWorkspaceSidebarMode('projects')
      setIsSidebarOpen(true)
      setProjectExpansionOverrides((previous) => ({ ...previous, [project.id]: true }))
      requestScrollToProject(project.id)
      openHomeForNewConversation(project.id)
    },
    [
      openHomeForNewConversation,
      requestScrollToProject,
      setIsConversationDocked,
      setIsSidebarOpen,
      setProjectExpansionOverrides,
      setWorkspaceSidebarMode
    ]
  )

  const startPlaceholderProjectSession = useCallback((): void => {
    const [project] = orderProjectsForSessionSelection(
      projectsRef.current,
      useSessionStore.getState().activeCwd
    )
    if (project) {
      openHomeForNewConversation(project.id)
      return
    }
    setNewProjectDialogOpenWithBrowserGate(true)
  }, [openHomeForNewConversation, projectsRef, setNewProjectDialogOpenWithBrowserGate])

  const acknowledgeActiveSessionInteraction = useCallback((): void => {
    void acknowledgeActiveSession()
  }, [acknowledgeActiveSession])

  const activeResourceSkill =
    activeWorkspaceResourceTab?.kind === 'skills'
      ? (skills.find((skill) => skill.id === activeWorkspaceResourceTab.itemId) ?? null)
      : null
  const activeResourcePhiPlugin =
    activeWorkspaceResourceTab?.kind === 'plugins'
      ? (phiPluginsState.plugins.find(
          (plugin) => plugin.id === activeWorkspaceResourceTab.itemId
        ) ?? null)
      : null
  const activePhiPluginId = activeResourcePhiPlugin?.id ?? null
  const activeResourceMcpServer =
    activeWorkspaceResourceTab?.kind === 'mcp'
      ? (mcpServers.find((server) => server.id === activeWorkspaceResourceTab.itemId) ?? null)
      : null

  const handleOpenRemoteSettings = useCallback((): void => {
    openSettings('remote')
  }, [openSettings])

  const activeWorkspaceResourceContent = useMemo(
    () =>
      activeWorkspaceResourceTab ? (
        activeWorkspaceResourceTab.kind === 'plugins' ? (
          <PhiPluginsView
            plugin={activeResourcePhiPlugin}
            busyPluginId={
              activePhiPluginId && phiPluginsState.busyPluginIds.has(activePhiPluginId)
                ? activePhiPluginId
                : null
            }
            busyPluginIds={phiPluginsState.busyPluginIds}
            error={phiPluginsState.errorForPlugin(activePhiPluginId)}
            notice={phiPluginsState.noticeForPlugin(activePhiPluginId)}
            onClearError={() => phiPluginsState.clearError(activePhiPluginId)}
            onClearNotice={() => phiPluginsState.clearNotice(activePhiPluginId)}
            onRefresh={phiPluginsState.refresh}
            onSetEnabled={phiPluginsState.setEnabled}
            onUninstall={onUninstallPhiPlugin}
          />
        ) : activeWorkspaceResourceTab.kind === 'skills' ? (
          <PreloadedSkillDetail
            selectedSkill={activeResourceSkill}
            busySkillId={busySkillId}
            projectCwd={activeProject?.workingDirectory}
            onSetGlobalEnabled={onSetSkillGlobalEnabled}
            onSetProjectOverride={onSetSkillProjectOverride}
            onNavigateToPlugin={(pluginId) => {
              const plugin = phiPluginsState.plugins.find((item) => item.id === pluginId)
              if (plugin) onOpenPhiPluginTab(plugin)
              else onOpenPhiPlugins()
            }}
            onSetSkillDisabled={onSetSkillDisabled}
            onDeleteSkill={onDeleteSkill}
            onRefresh={refreshSkills}
          />
        ) : activeWorkspaceResourceTab.kind === 'mcp' ? (
          <PreloadedMcpDetail
            selectedServer={activeResourceMcpServer}
            onRemoveServer={onRemoveMcpServer}
            onRefreshServers={refreshMcpServers}
          />
        ) : activeWorkspaceResourceTab.kind === 'wrappers' ? (
          <PreloadedWrapperDetail
            catalog={wrapperCatalog}
            runs={wrapperRuns}
            selectedId={activeWorkspaceResourceTab.itemId}
            error={wrapperError}
            onOpenLocalPath={onOpenLocalPath}
            onOpenRemoteResult={onOpenWrapperResult}
            onExportReproducibility={(runId) => void exportWrapperReproducibility(runId)}
            onCancelRun={(runId) => void cancelWrapperRun(runId)}
            packageEnablementBusy={packageEnablementBusy}
            onSetPackageEnabled={setPackageEnabled}
            project={activeProject ?? undefined}
            updatingRemoteProjectId={updatingRemoteProjectId}
            onUpdateProjectRemoteConnection={onUpdateProjectRemoteConnection}
            onUpdateProjectRemoteDefaults={onUpdateProjectRemoteDefaults}
            onOpenRemoteSettings={handleOpenRemoteSettings}
            onSelectWrapper={onOpenWrapperTab}
            onRefresh={refreshWrappers}
            onNotify={showSnackbar}
          />
        ) : null
      ) : (
        <Stack spacing={1} sx={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <Typography color="text.secondary">{appCopy.selectProjectForTab}</Typography>
        </Stack>
      ),
    [
      activePhiPluginId,
      activeProject,
      activeResourceMcpServer,
      activeResourcePhiPlugin,
      activeResourceSkill,
      activeWorkspaceResourceTab,
      busySkillId,
      cancelWrapperRun,
      exportWrapperReproducibility,
      onDeleteSkill,
      onOpenLocalPath,
      onOpenPhiPluginTab,
      onOpenPhiPlugins,
      onOpenWrapperResult,
      onOpenWrapperTab,
      onRemoveMcpServer,
      onSetSkillDisabled,
      onSetSkillGlobalEnabled,
      onSetSkillProjectOverride,
      onUninstallPhiPlugin,
      onUpdateProjectRemoteConnection,
      onUpdateProjectRemoteDefaults,
      packageEnablementBusy,
      phiPluginsState,
      refreshMcpServers,
      refreshSkills,
      refreshWrappers,
      setPackageEnabled,
      showSnackbar,
      updatingRemoteProjectId,
      wrapperCatalog,
      wrapperError,
      wrapperRuns
    ]
  )

  const chatResourceMentions = useMemo<ChatResourceMention[]>(
    () => [
      ...skills.map((skill) => ({
        kind: 'skill' as const,
        id: skill.id,
        name: skill.name,
        icon: skill.icon,
        onOpen: () => onOpenSkillTab(skill)
      })),
      ...wrapperCatalog.map((wrapper) => ({
        kind: 'wrapper' as const,
        id: wrapper.id,
        name: wrapper.name,
        icon: wrapper.icon,
        aliases: wrapper.enablementId ? [wrapper.enablementId] : undefined,
        onOpen: () => onOpenWrapperTab(wrapper)
      })),
      ...phiPluginsState.plugins.map((plugin) => ({
        kind: 'plugin' as const,
        id: plugin.id,
        name: plugin.title,
        icon: plugin.icon,
        onOpen: () => onOpenPhiPluginTab(plugin)
      })),
      ...mcpServers.map((server) => ({
        kind: 'mcp' as const,
        id: server.id,
        name: server.title ?? server.name,
        icon: server.icon,
        aliases: [server.name],
        onOpen: () => onOpenMcpServerTab(server)
      }))
    ],
    [
      skills,
      wrapperCatalog,
      phiPluginsState.plugins,
      mcpServers,
      onOpenSkillTab,
      onOpenWrapperTab,
      onOpenPhiPluginTab,
      onOpenMcpServerTab
    ]
  )
  const remoteControlsUnavailable = activeProjectLocation?.kind === 'ssh' && currentSessionIsBusy
  const canRunChatBash =
    Boolean(activePhiSessionId && activeDisplayCwd) &&
    !isSessionChanging &&
    !activeLegacyRemoteSession &&
    (activeProjectLocation?.kind === 'ssh' || window.platform !== 'win32')
  const onRunChatBash = useCallback(
    (command: string): void => {
      if (!activePhiSessionId || !activeDisplayCwd) return
      const origin = activeHistorySelection()
      const cwd = activeRemoteFileScope
        ? `${activeRemoteFileScope.hostAlias}:${activeDisplayCwd}`
        : activeDisplayCwd
      const launch = (): void => {
        if (sameHistorySelection(origin, activeHistorySelection())) {
          requestChatShellRun({ sessionId: activePhiSessionId, cwd, command })
        }
      }
      if (historyNeedsFull(origin)) {
        void ensureCompleteHistory(origin).then((ready) => {
          if (ready) launch()
        })
      } else launch()
    },
    [
      activeDisplayCwd,
      activePhiSessionId,
      activeRemoteFileScope,
      ensureCompleteHistory,
      historyNeedsFull,
      requestChatShellRun
    ]
  )
  const remoteProjectFileContext = useMemo<React.ContextType<typeof RemoteProjectFileContext>>(
    () =>
      activeProjectLocation?.kind === 'ssh'
        ? {
            sessionId: activePhiSessionId ?? '',
            projectId: activeProjectId ?? '',
            hostAlias: activeRemoteFileScope?.hostAlias ?? '',
            remoteRoot: activeProjectLocation.remoteRoot,
            canonicalRoot: activeProjectLocation.canonicalRoot,
            openPath: (path, kind) =>
              kind === 'directory' ? openRemoteWorkspacePath(path, kind) : onOpenFilePreview(path)
          }
        : null,
    [
      activePhiSessionId,
      activeProjectId,
      activeProjectLocation,
      activeRemoteFileScope?.hostAlias,
      onOpenFilePreview,
      openRemoteWorkspacePath
    ]
  )
  const compactContextDisabled =
    !activeSessionPath ||
    currentSessionIsBusy ||
    isSessionChanging ||
    isBusy ||
    !selectedModel ||
    !hasMessages ||
    activeLegacyRemoteSession
  const handleCompactCurrentContext = useCallback((): void => {
    void onCompactContext({
      sessionPath: activeSessionPath,
      phiSessionId: activePhiSessionId ?? null,
      sessionGeneration: activeSessionGeneration
    })
  }, [activePhiSessionId, activeSessionGeneration, activeSessionPath, onCompactContext])
  const chatHistoryBlocked =
    isSessionChanging ||
    currentSessionIsBusy ||
    currentSessionIsCompacting ||
    Boolean(pendingApproval || pendingUserInteraction)
  const chatHistoryPaging = useMemo(
    () =>
      historyPagingStatus
        ? {
            loading: historyPagingStatus.loading,
            invalidated: historyPagingStatus.mode === 'invalidated',
            error: historyPagingStatus.error,
            blocked: chatHistoryBlocked,
            blockedOlder: isSessionChanging,
            onLoadOlder: () => {
              void loadOlderHistory()
            },
            onLoadAll: () => {
              void ensureCompleteHistory(historyPagingStatus.selection)
            }
          }
        : undefined,
    [
      chatHistoryBlocked,
      ensureCompleteHistory,
      historyPagingStatus,
      isSessionChanging,
      loadOlderHistory
    ]
  )
  const chatContextUsageTarget = useMemo(
    () => ({
      sessionPath: activeSessionPath,
      phiSessionId: activePhiSessionId ?? null,
      sessionGeneration: activeSessionGeneration
    }),
    [activePhiSessionId, activeSessionGeneration, activeSessionPath]
  )
  const chatQueuedPromptItems = useMemo(
    () =>
      activeQueuedPrompts.map((item) => ({
        id: item.id,
        text: item.text || appCopy.imageCount(item.sendOptions?.images?.length ?? 0),
        canSendNow: !(Boolean(item.sendOptions?.retryUserMessageId) && currentSessionIsBusy)
      })),
    [activeQueuedPrompts, currentSessionIsBusy]
  )
  const handleCreateSessionInProject = useMemo(
    () => (activeProject ? (): void => void onStartProjectChat(activeProject) : undefined),
    [activeProject, onStartProjectChat]
  )
  const handleSelectChatModel = useCallback(
    (model: ModelOption | null): void => {
      void onSelectModel(model)
    },
    [onSelectModel]
  )
  const selectPermissionMode = permissionModeControl.selectMode
  const handleSelectPermissionMode = useCallback(
    (mode: Parameters<typeof selectPermissionMode>[0]): void => {
      void selectPermissionMode(mode)
    },
    [selectPermissionMode]
  )
  const selectWorkMode = workModeControl.selectMode
  const handleSelectWorkMode = useCallback(
    (mode: Parameters<typeof selectWorkMode>[0]): void => {
      void selectWorkMode(mode)
    },
    [selectWorkMode]
  )
  const handleLoadPlanRun = useMemo(
    () =>
      activePhiSessionId
        ? (runId: string) => rendererApi.getPlanRun(activePhiSessionId, runId)
        : undefined,
    [activePhiSessionId, rendererApi]
  )
  const needsActiveChatView =
    isConversationDockedInSidebar ||
    (activeView === 'chat' && !showHomeWorkspace && !showProjectSessionPlaceholder)
  const planRunActionsDisabled =
    !activePhiSessionId ||
    isSessionChanging ||
    currentSessionIsBusy ||
    currentSessionIsCompacting ||
    isBusy ||
    activeLegacyRemoteSession
  const planRunAutoCollapsed = Boolean(pendingApproval || pendingUserInteraction)
  const chatPlanRunPanel = useMemo(
    () => (
      <PreloadedSessionPlanRunPanel
        api={rendererApi}
        sessionId={activePhiSessionId ?? null}
        cwd={activeCwd}
        autoCollapsed={planRunAutoCollapsed}
        onReplanPrompt={onReplanPrompt}
        onAuditRun={onAuditPlanRun}
        auditDisabled={planRunActionsDisabled}
        onSteerNextRound={onAuditPlanRun}
        steerDisabled={planRunActionsDisabled}
        onArchiveFindings={activeProjectId ? onArchivePlanFindings : undefined}
        onOpenStepSession={onOpenPlanStepSession}
      />
    ),
    [
      activeCwd,
      activePhiSessionId,
      activeProjectId,
      onArchivePlanFindings,
      onAuditPlanRun,
      onOpenPlanStepSession,
      onReplanPrompt,
      planRunActionsDisabled,
      planRunAutoCollapsed,
      rendererApi
    ]
  )
  const activeRemoteConnectionNotice = useMemo(
    () =>
      activeProjectLocation?.kind === 'ssh' &&
      activeRemoteConnection &&
      !['unchecked', 'reachable'].includes(activeRemoteConnection.phase)
        ? {
            hostAlias: activeProject?.remoteHostAlias,
            connection: activeRemoteConnection,
            onRetry: onRetryRemoteConnection,
            onOpenRemoteSettings: handleOpenRemoteSettings
          }
        : null,
    [
      activeProject?.remoteHostAlias,
      activeProjectLocation?.kind,
      activeRemoteConnection,
      handleOpenRemoteSettings,
      onRetryRemoteConnection
    ]
  )
  const chatHistoryLoadingFull = historyPagingStatus?.loadingMode === 'full'
  const activeChatView = useMemo(
    () =>
      needsActiveChatView ? (
        <RemoteProjectFileContext.Provider value={remoteProjectFileContext}>
          <Box
            sx={{
              flex: 1,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              position: 'relative'
            }}
          >
            <Suspense
              fallback={
                <Box
                  role="status"
                  aria-live="polite"
                  sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                >
                  <Typography variant="body2" color="text.secondary">
                    {appCopy.loadingChat}
                  </Typography>
                </Box>
              }
            >
              <ChatView
                sessionId={isSessionChanging ? undefined : (activePhiSessionId ?? undefined)}
                remoteConnection={activeRemoteConnectionNotice}
                onOpenAgentSession={onOpenAgentSession}
                legacyRemoteSession={activeLegacyRemoteSession}
                onCreateSessionInProject={handleCreateSessionInProject}
                draftKey={activeDraftKey}
                images={inputImages}
                onImagesAdded={addInputImages}
                onRemoveImage={removeInputImage}
                scrollResetKey={activeChatScrollResetKey}
                scrollPositionStore={chatScrollPositionStore}
                tabViewStateStore={tabViewStateStore}
                historyPrependRevision={historyPrependRevision}
                historyPaging={chatHistoryPaging}
                inputDisabled={chatHistoryLoadingFull}
                canSend={
                  !isSessionChanging &&
                  !currentSessionIsBusy &&
                  !currentSessionIsCompacting &&
                  !isBusy &&
                  !chatHistoryLoadingFull
                }
                canQueue={
                  !isSessionChanging &&
                  currentSessionIsBusy &&
                  !currentSessionIsCompacting &&
                  !isBusy &&
                  !chatHistoryLoadingFull
                }
                isGenerating={currentSessionIsBusy}
                isQueued={activeSessionRuntimeState.status === 'queued'}
                queuePosition={activeSessionRuntimeState.queuePosition}
                currentRunId={activeSessionRuntimeState.currentRunId}
                maxConcurrentRuns={maxConcurrentRuns}
                currentRunStartedAt={activeSessionRuntimeState.currentRunStartedAt}
                models={availableModels}
                selectedModel={selectedModel}
                contextUsageTarget={chatContextUsageTarget}
                contextUsageRefreshKey={contextUsageRefreshKey}
                contextCompacting={currentSessionIsCompacting}
                compactDisabled={compactContextDisabled}
                onCompactContext={handleCompactCurrentContext}
                skills={skills}
                resourceMentions={chatResourceMentions}
                promptAgents={promptAgents}
                onSelectModel={handleSelectChatModel}
                thinkingLevel={thinkingLevel}
                onSelectThinkingLevel={onSelectThinkingLevel}
                onInputChange={setActiveInput}
                onRetryUserMessage={onRetryUserMessage}
                onResumeOlderKernelPrompt={onResumeOlderKernelPrompt}
                sessionTitle={activeSessionName ?? undefined}
                onForkUserMessage={
                  currentSessionIsBusy || currentSessionIsCompacting || !activePhiSessionId
                    ? undefined
                    : onForkUserMessage
                }
                onOpenInputAddMenu={onOpenInputAddMenu}
                onRefreshPromptAgents={refreshPromptAgents}
                onPickInputFiles={
                  activeProjectLocation?.kind === 'ssh' ? undefined : onPickInputFiles
                }
                onGetPathForInputFile={rendererApi.getPathForFile}
                onInputFilesDropped={rendererApi.onInputFilesDropped}
                onListInputDirectory={onListChatInputDirectory}
                onChatSubmit={onChatSubmit}
                planRunPanel={chatPlanRunPanel}
                onStopGeneration={onStopGeneration}
                onAcknowledgeActiveSession={acknowledgeActiveSessionInteraction}
                onGoSettings={onGoProviderSettings}
                onOpenBackgroundJobs={onOpenBackgroundJobs}
                permissionMode={permissionModeControl.mode}
                onSelectPermissionMode={handleSelectPermissionMode}
                disablePermissionModeSelect={
                  isSessionChanging || currentSessionIsCompacting || permissionModeControl.updating
                }
                workMode={workModeControl.mode}
                onSelectWorkMode={handleSelectWorkMode}
                disableWorkModeSelect={
                  isSessionChanging ||
                  currentSessionIsBusy ||
                  currentSessionIsCompacting ||
                  workModeControl.updating
                }
                disableModelControls={
                  isSessionChanging || currentSessionIsCompacting || remoteControlsUnavailable
                }
                pendingApproval={pendingApproval}
                pendingUserInteraction={pendingUserInteraction}
                queuedPrompts={chatQueuedPromptItems}
                queuedPromptsPaused={queuedPromptsPaused}
                sendQueuedPromptDisabled={isSessionChanging || isBusy}
                onQueueDraggingChange={handleQueueDraggingChange}
                onRespondApproval={onRespondToolApproval}
                onRespondUserInteraction={onRespondAgentUserInteraction}
                onReorderQueuedPrompt={reorderQueuedPrompt}
                onSendQueuedPrompt={onSendQueuedPrompt}
                onEditQueuedPrompt={onEditQueuedPrompt}
                onRemoveQueuedPrompt={removeQueuedPrompt}
                onClearQueuedPrompts={clearQueuedPrompts}
                onOpenLocalPath={onOpenLocalPath}
                onOpenWebUrl={onOpenWebUrl}
                onJumpToNotebookCell={onJumpToAnalysisNotebookCell}
                onRunBash={canRunChatBash ? onRunChatBash : undefined}
                onCreateCodeNotebook={
                  activeCwd && !isSessionChanging && !activeLegacyRemoteSession
                    ? onCreateCodeNotebook
                    : undefined
                }
                compactComposerControls={activeView === 'analysis'}
                placement={isConversationDockedInSidebar ? 'sidebar' : 'tab'}
                cwd={activeDisplayCwd}
                loadPlanRun={handleLoadPlanRun}
                onAuditPlanRun={onAuditPlanRun}
                auditPlanRunDisabled={planRunActionsDisabled}
                onSteerNextRound={onAuditPlanRun}
                steerDisabled={planRunActionsDisabled}
                onArchiveFindings={activeProjectId ? onArchivePlanFindings : undefined}
              />
            </Suspense>
          </Box>
        </RemoteProjectFileContext.Provider>
      ) : null,
    [
      acknowledgeActiveSessionInteraction,
      activeChatScrollResetKey,
      activeCwd,
      activeDisplayCwd,
      activeDraftKey,
      activeLegacyRemoteSession,
      activePhiSessionId,
      activeProjectId,
      activeProjectLocation?.kind,
      activeRemoteConnectionNotice,
      activeSessionName,
      activeSessionRuntimeState.currentRunId,
      activeSessionRuntimeState.currentRunStartedAt,
      activeSessionRuntimeState.queuePosition,
      activeSessionRuntimeState.status,
      activeView,
      addInputImages,
      availableModels,
      canRunChatBash,
      chatContextUsageTarget,
      chatHistoryLoadingFull,
      chatHistoryPaging,
      chatPlanRunPanel,
      chatQueuedPromptItems,
      chatResourceMentions,
      chatScrollPositionStore,
      clearQueuedPrompts,
      compactContextDisabled,
      contextUsageRefreshKey,
      currentSessionIsBusy,
      currentSessionIsCompacting,
      handleCompactCurrentContext,
      handleCreateSessionInProject,
      handleLoadPlanRun,
      handleOpenRemoteSettings,
      handleQueueDraggingChange,
      handleSelectChatModel,
      handleSelectPermissionMode,
      handleSelectWorkMode,
      historyPrependRevision,
      inputImages,
      isBusy,
      isConversationDockedInSidebar,
      isSessionChanging,
      maxConcurrentRuns,
      needsActiveChatView,
      onArchivePlanFindings,
      onAuditPlanRun,
      onChatSubmit,
      onCreateCodeNotebook,
      onEditQueuedPrompt,
      onForkUserMessage,
      onGoProviderSettings,
      onJumpToAnalysisNotebookCell,
      onListChatInputDirectory,
      onOpenAgentSession,
      onOpenBackgroundJobs,
      onOpenInputAddMenu,
      onOpenLocalPath,
      onOpenWebUrl,
      onPickInputFiles,
      onRespondAgentUserInteraction,
      onRespondToolApproval,
      onResumeOlderKernelPrompt,
      onRetryUserMessage,
      onRunChatBash,
      onSelectThinkingLevel,
      onSendQueuedPrompt,
      onStopGeneration,
      pendingApproval,
      pendingUserInteraction,
      permissionModeControl.mode,
      permissionModeControl.updating,
      planRunActionsDisabled,
      promptAgents,
      queuedPromptsPaused,
      refreshPromptAgents,
      remoteControlsUnavailable,
      remoteProjectFileContext,
      removeInputImage,
      removeQueuedPrompt,
      rendererApi.getPathForFile,
      rendererApi.onInputFilesDropped,
      reorderQueuedPrompt,
      selectedModel,
      setActiveInput,
      skills,
      tabViewStateStore,
      thinkingLevel,
      workModeControl.mode,
      workModeControl.updating
    ]
  )

  const hasProjects = projects.length > 0
  const chatWorkspaceContent = useMemo(
    () => (
      <>
        {showProjectSessionPlaceholder ? (
          <Box
            sx={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              px: 3
            }}
          >
            <Box
              sx={{
                width: 'min(420px, 100%)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 2,
                textAlign: 'center'
              }}
            >
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                {appCopy.selectProjectChat}
              </Typography>
              <Button variant="outlined" onClick={startPlaceholderProjectSession}>
                {hasProjects ? appCopy.newProjectChat : appCopy.newProject}
              </Button>
            </Box>
          </Box>
        ) : (
          activeChatView
        )}
      </>
    ),
    [activeChatView, hasProjects, showProjectSessionPlaceholder, startPlaceholderProjectSession]
  )

  const fetchHomeProjectSessions = useCallback(
    async (project: Project): Promise<SessionSummary[]> => {
      const runtimeAtReadStart = captureSessionRuntimeSnapshot()
      const list =
        project.location.kind === 'ssh'
          ? await rendererApi.listProjectSessionsById(project.id)
          : await rendererApi.listProjectSessions(project.workingDirectory)
      return mergeSessionSummariesRuntimeState(list, project.workingDirectory, runtimeAtReadStart)
    },
    [mergeSessionSummariesRuntimeState, rendererApi]
  )

  const handleOpenHomeSession = useCallback(
    (path: string): void => {
      void onOpenSessionFromSidebar(path)
    },
    [onOpenSessionFromSidebar]
  )

  const handleHomeNewProject = useCallback((): void => {
    homeCreateSelectRef.current = true
    setIsNewProjectDialogOpen(true)
  }, [setIsNewProjectDialogOpen])

  const onStartHomePromptRef = useRef(onStartHomePrompt)
  useLayoutEffect(() => {
    onStartHomePromptRef.current = onStartHomePrompt
  })
  const handleStartHomePrompt = useCallback(
    (request: HomePromptRequest): Promise<void> => onStartHomePromptRef.current(request),
    []
  )

  const onSkipOnboardingRef = useRef(onSkipOnboarding)
  useLayoutEffect(() => {
    onSkipOnboardingRef.current = onSkipOnboarding
  })
  const handleOpenPersonaSetup = useCallback((): void => {
    openLocalTrustedOverlay('onboarding', () => setShowOnboarding(true))
  }, [openLocalTrustedOverlay, setShowOnboarding])
  const handleDismissPersonaSetup = useCallback((): void => {
    void onSkipOnboardingRef.current().catch(() => {
      setNeedsPersonaSetup(false)
    })
  }, [])

  const homeComposerCwd =
    noProjectTaskFolder || (activeProject || activeProjectLocation?.kind === 'ssh' ? '' : activeCwd)
  const homeComposerResources = useMemo(
    () => ({
      skills,
      promptAgents,
      resources: chatResourceMentions,
      cwd: homeComposerCwd,
      onPickFiles: onPickInputFiles,
      onGetPathForInputFile: rendererApi.getPathForFile,
      onInputFilesDropped: rendererApi.onInputFilesDropped,
      onListInputDirectory,
      onOpenAddMenu: onOpenInputAddMenu,
      onOpenWebUrl,
      onRefreshPromptAgents: refreshPromptAgents
    }),
    [
      chatResourceMentions,
      homeComposerCwd,
      onListInputDirectory,
      onOpenInputAddMenu,
      onOpenWebUrl,
      onPickInputFiles,
      promptAgents,
      refreshPromptAgents,
      rendererApi.getPathForFile,
      rendererApi.onInputFilesDropped,
      skills
    ]
  )

  const homeUsesSkyBackdrop = backgroundStyle !== 'theme-all'
  // Unified window atmosphere: left rail, sidebar, main stage, and right workbench
  // maintain one constant glass/background state across Home, Chat, Files, and Notebooks.
  const homeImmersiveChrome = homeUsesSkyBackdrop
  const showHomeCelestialHero =
    showHomeWorkspace && homeUsesSkyBackdrop && workspaceSidePanelState.maximized === null
  const homeLeftBleedPx = showHomeCelestialHero
    ? activityBarWidth + (isSidebarOpen ? sidebarWidth + 1 : 0)
    : 0
  const homeRightBleedPx =
    showHomeCelestialHero && workspaceSidePanelSlots.length > 0 && !workspaceSidePanelOverlay
      ? activeWorkspaceSidePanelWidth + 1
      : 0
  // On immersive Home, full-bleed workspace extends behind translucent side panels so
  // opening/closing the left sidebar never squeezes the sky stage or clips glow/precip canvases.
  const homeBleedTransition =
    !showHomeCelestialHero || isSidebarResizing || isWorkspaceSidePanelResizing
      ? 'none'
      : `margin-left ${isSidebarOpen ? MOTION_PANEL_OPEN_MS : MOTION_PANEL_CLOSE_MS}ms ${isSidebarOpen ? MOTION_EASE_OUT : MOTION_EASE_EXIT}`
  const homeInsetTransition =
    isSidebarResizing || isWorkspaceSidePanelResizing
      ? 'none'
      : `transform ${SIDE_PANEL_LAYOUT_MS}ms ${SIDE_PANEL_MOTION_EASING}`

  const emptyWorkspaceContent = useMemo(
    () => (
      <HomeView
        sessions={sessions}
        sessionsLoading={isLoadingHomeSessions}
        projects={projects}
        onFetchProjectSessions={fetchHomeProjectSessions}
        lastClosedSessionPath={activeSessionPath}
        models={availableModels}
        selectedModel={selectedModel}
        thinkingLevel={thinkingLevel}
        busy={isSessionChanging}
        onSelectModel={handleSelectChatModel}
        onSelectThinkingLevel={onSelectThinkingLevel}
        projectSelection={homeProjectSelection}
        onNewProject={handleHomeNewProject}
        onStartPrompt={handleStartHomePrompt}
        composerResources={homeComposerResources}
        onOpenSession={handleOpenHomeSession}
        personaMarkdown={personaMarkdown}
        showPersonaSetupHint={needsPersonaSetup}
        onOpenPersonaSetup={handleOpenPersonaSetup}
        onDismissPersonaSetup={handleDismissPersonaSetup}
        contentLeftInsetPx={homeLeftBleedPx}
        contentRightInsetPx={homeRightBleedPx}
        insetTransition={homeInsetTransition}
        useSkyBackdrop={homeUsesSkyBackdrop}
        skyProvidedByShell={homeUsesSkyBackdrop}
      />
    ),
    [
      activeSessionPath,
      availableModels,
      fetchHomeProjectSessions,
      handleDismissPersonaSetup,
      handleHomeNewProject,
      handleOpenHomeSession,
      handleOpenPersonaSetup,
      handleSelectChatModel,
      handleStartHomePrompt,
      homeComposerResources,
      homeInsetTransition,
      homeLeftBleedPx,
      homeProjectSelection,
      homeRightBleedPx,
      homeUsesSkyBackdrop,
      isLoadingHomeSessions,
      isSessionChanging,
      needsPersonaSetup,
      onSelectThinkingLevel,
      personaMarkdown,
      projects,
      selectedModel,
      sessions,
      thinkingLevel
    ]
  )

  const handleStartJupyterForCell = useCallback((): void => {
    void onStartJupyterForPendingCell()
  }, [onStartJupyterForPendingCell])
  const handleRefreshAnalysisNotebooks = useCallback((): void => {
    void refreshAnalysisNotebooks()
  }, [refreshAnalysisNotebooks])
  const handleSyncAnalysisDraft = useCallback(
    (file: AnalysisNotebookFile, document: AnalysisNotebookFile['document']): void => {
      void onSyncAnalysisNotebookDraft(file, document)
    },
    [onSyncAnalysisNotebookDraft]
  )
  const handleRunAnalysisCell = useCallback(
    (
      file: AnalysisNotebookFile,
      document: AnalysisNotebookFile['document'],
      cellId: string
    ): void => {
      void onRunAnalysisNotebookCell(file, document, cellId)
    },
    [onRunAnalysisNotebookCell]
  )
  const handleStopAnalysisCell = useCallback(
    (file: AnalysisNotebookFile, cellId: string): void => {
      void onStopAnalysisNotebookCell(file, cellId)
    },
    [onStopAnalysisNotebookCell]
  )
  const handleInitializeAnalysis = useCallback(
    (cwd: string): void => {
      void onInitializeProjectAnalysis(cwd)
    },
    [onInitializeProjectAnalysis]
  )
  const workspaceSidebarModeRef = useRef(workspaceSidebarMode)
  useLayoutEffect(() => {
    workspaceSidebarModeRef.current = workspaceSidebarMode
  }, [workspaceSidebarMode])
  const handleCloseAnalysisNotebook = useCallback((): void => {
    closeActiveNotebook()
    navigateToView(workspaceSidebarModeRef.current === 'projects' ? 'projects' : 'chat')
  }, [closeActiveNotebook, navigateToView])
  const handleCreateAnalysisNotebook = useCallback(
    (cwd: string): void => {
      void onCreateAnalysisNotebook(cwd)
    },
    [onCreateAnalysisNotebook]
  )

  const notebookViewStateScope = useMemo(
    () =>
      `${activeProjectId ?? ''}\0${activeCwd}\0${activeProjectLocation?.kind ?? ''}\0${activeProjectLocation?.kind === 'ssh' ? activeProjectLocation.canonicalRoot : activeProjectLocation?.kind === 'local' ? activeProjectLocation.realPath : ''}\0${activeProject?.remoteHostAlias ?? ''}`,
    [activeCwd, activeProject?.remoteHostAlias, activeProjectId, activeProjectLocation]
  )

  const activeAnalysisView = useMemo(
    () =>
      activeView === 'analysis' ? (
        <Suspense
          fallback={
            <Box
              role="status"
              aria-live="polite"
              sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <Typography variant="body2" color="text.secondary">
                {appCopy.loadingAnalysis}
              </Typography>
            </Box>
          }
        >
          <AnalysisView
            key={activeProject?.id ?? activeCwd ?? 'notebook-workspace'}
            hideLeftRail
            notebookRegistry={analysisNotebookRegistry}
            notebookFile={activeAnalysisNotebook}
            notebookViewStateStore={notebookViewStateStore}
            notebookViewStateScope={notebookViewStateScope}
            workspaceFileTabs={workspaceFileTabs}
            activeWorkspaceFilePath={activeWorkspaceFilePath}
            onSelectWorkspaceFileTab={onSelectWorkspaceFileTab}
            onCloseWorkspaceFileTab={onCloseWorkspaceFileTab}
            isLoadingNotebooks={isLoadingAnalysisNotebooks}
            isOpeningNotebook={isOpeningAnalysisNotebook}
            notebookError={analysisNotebookError}
            notebookContentError={analysisNotebookContentError}
            kernelDiagnostics={analysisKernelDiagnostics}
            isLoadingKernels={isLoadingAnalysisKernels}
            kernelError={analysisKernelError}
            notebookSessionStatus={analysisNotebookSessionStatus}
            isStartingNotebookSession={isStartingAnalysisNotebookSession}
            notebookSessionError={analysisNotebookSessionError}
            executingNotebookCellId={executingAnalysisCellId}
            notebookCellExecutionError={analysisCellExecutionError}
            pendingJupyterCellStart={pendingJupyterCellStart}
            isStartingJupyterForCell={isStartingAnalysisJupyter}
            jupyterCellStartError={analysisJupyterError}
            onStartJupyterForCell={handleStartJupyterForCell}
            onDismissJupyterCellStart={onDismissJupyterCellStart}
            agentFocus={analysisAgentFocus}
            onRefreshNotebooks={handleRefreshAnalysisNotebooks}
            onStartNotebookSession={onStartAnalysisNotebookSession}
            onSyncNotebookDraft={handleSyncAnalysisDraft}
            onNotebookDirtyChange={onNotebookDirtyChange}
            onStopNotebookSession={onStopAnalysisNotebookSession}
            onRunNotebookCell={handleRunAnalysisCell}
            onOpenWebUrl={onOpenWebUrl}
            onStopNotebookCell={handleStopAnalysisCell}
            onCompleteNotebookCell={onCompleteAnalysisNotebookCell}
            onFormatNotebookCell={onFormatAnalysisNotebookCell}
            onGenerateNotebookCode={onGenerateAnalysisNotebookCode}
            onNotebookCodeGenerationProgress={rendererApi.onAnalysisNotebookCodeGenerationProgress}
            notebookAiModelOptions={availableModels}
            notebookAiDefaultModel={notebookAiDefaultModel}
            onPickNotebookContextFiles={onPickInputFiles}
            onInitializeProjectAnalysis={handleInitializeAnalysis}
            onOpenNotebook={onOpenNotebookWorkspaceFile}
            onCloseNotebook={handleCloseAnalysisNotebook}
            onSaveNotebook={onSaveAnalysisNotebook}
            onCreateNotebook={handleCreateAnalysisNotebook}
          />
        </Suspense>
      ) : null,
    [
      activeAnalysisNotebook,
      activeCwd,
      activeProject?.id,
      activeView,
      activeWorkspaceFilePath,
      analysisAgentFocus,
      analysisCellExecutionError,
      analysisJupyterError,
      analysisKernelDiagnostics,
      analysisKernelError,
      analysisNotebookContentError,
      analysisNotebookError,
      analysisNotebookRegistry,
      analysisNotebookSessionError,
      analysisNotebookSessionStatus,
      availableModels,
      executingAnalysisCellId,
      handleCloseAnalysisNotebook,
      handleCreateAnalysisNotebook,
      handleInitializeAnalysis,
      handleRefreshAnalysisNotebooks,
      handleRunAnalysisCell,
      handleStartJupyterForCell,
      handleStopAnalysisCell,
      handleSyncAnalysisDraft,
      isLoadingAnalysisKernels,
      isLoadingAnalysisNotebooks,
      isOpeningAnalysisNotebook,
      isStartingAnalysisJupyter,
      isStartingAnalysisNotebookSession,
      notebookAiDefaultModel,
      notebookViewStateScope,
      notebookViewStateStore,
      onCloseWorkspaceFileTab,
      onCompleteAnalysisNotebookCell,
      onDismissJupyterCellStart,
      onFormatAnalysisNotebookCell,
      onGenerateAnalysisNotebookCode,
      onNotebookDirtyChange,
      onOpenNotebookWorkspaceFile,
      onOpenWebUrl,
      onPickInputFiles,
      onSaveAnalysisNotebook,
      onSelectWorkspaceFileTab,
      onStartAnalysisNotebookSession,
      onStopAnalysisNotebookSession,
      pendingJupyterCellStart,
      rendererApi.onAnalysisNotebookCodeGenerationProgress,
      workspaceFileTabs
    ]
  )

  // One preview element for both workspace layouts: the tab content slot and the
  // analysis file strip render exactly the same panel.
  const workspaceFilePreviewContent = useMemo(
    () =>
      activeFilePreviewState ? (
        <PreloadedFilePreviewPanel
          key={
            activeWrapperResultScope
              ? `${activeWrapperResultScope.projectId}:${activeWrapperResultScope.runId}:${activeWrapperResultScope.scope}`
              : 'project-file'
          }
          layout="workspace"
          state={activeFilePreviewState}
          onOpenFile={onOpenFilePreview}
          onOpenDefaultPath={onOpenDefaultPreviewPath}
          onRevealPath={onRevealPreviewPathInWorkspace}
          onListDirectory={onListPreviewDirectory}
          fileActions={workspaceFileActions}
          treeRevision={workspaceSidePanelTreeRevision}
          onDownloadFile={
            filePreviewStatePath(activeFilePreviewState).startsWith('ssh://')
              ? downloadWrapperResultFile
              : undefined
          }
          downloadState={fileDownload}
          onCancelDownload={cancelActiveWrapperResultDownload}
        />
      ) : null,
    [
      activeFilePreviewState,
      activeWrapperResultScope,
      cancelActiveWrapperResultDownload,
      downloadWrapperResultFile,
      fileDownload,
      onListPreviewDirectory,
      onOpenDefaultPreviewPath,
      onOpenFilePreview,
      onRevealPreviewPathInWorkspace,
      workspaceFileActions,
      workspaceSidePanelTreeRevision
    ]
  )

  const activeWorkspaceFileTabContent = isWorkspaceFileWorkspaceTab(activeWorkspaceTab)
    ? activeWorkspaceTab.kind === 'notebook'
      ? activeAnalysisView
      : workspaceFilePreviewContent
    : null

  const activeWorkspaceTabContent = useMemo(
    () =>
      activeWorkspaceTab?.kind === 'subagent' ? (
        <Suspense
          fallback={
            <Typography role="status" sx={{ p: 3 }}>
              {appCopy.loadingChat}
            </Typography>
          }
        >
          <PreloadedSubagentSessionTabPanel
            key={activeWorkspaceTab.key}
            tab={activeWorkspaceTab}
            scrollPositionStore={chatScrollPositionStore}
            tabViewStateStore={tabViewStateStore}
            onOpenLocalPath={onOpenSubagentPath}
          />
        </Suspense>
      ) : activeWorkspaceTab?.kind === 'session' ? (
        chatWorkspaceContent
      ) : isWorkspaceFileWorkspaceTab(activeWorkspaceTab) ? (
        activeWorkspaceFileTabContent
      ) : activeWorkspaceResourceTab ? (
        activeWorkspaceResourceContent
      ) : activeView === 'chat' ? (
        emptyWorkspaceContent
      ) : (
        activeWorkspaceResourceContent
      ),
    [
      activeView,
      activeWorkspaceFileTabContent,
      activeWorkspaceResourceContent,
      activeWorkspaceResourceTab,
      activeWorkspaceTab,
      chatScrollPositionStore,
      chatWorkspaceContent,
      emptyWorkspaceContent,
      onOpenSubagentPath,
      tabViewStateStore
    ]
  )

  const runtimeCanonicalCwd =
    activeProjectLocation?.kind === 'ssh'
      ? activeProjectLocation.canonicalRoot
      : activeProjectLocation?.kind === 'local'
        ? activeProjectLocation.realPath
        : undefined

  const browserSlotInteractiveVisible =
    browserSlotVisible &&
    !pendingApproval &&
    !pendingUserInteraction &&
    !browserOverlaySuspended &&
    !pendingChatShellRun &&
    !isSettingsOpen &&
    !isSessionSearchOpen &&
    !isProviderDialogOpen &&
    !exportTarget &&
    !showEnvironmentSummary &&
    !showOnboarding &&
    !isNewProjectDialogOpen

  const handleOpenSessionFromJobs = useCallback(
    (path: string): void => {
      void onOpenSessionFromSidebar(path)
    },
    [onOpenSessionFromSidebar]
  )

  const renderWorkspaceSidePanelSlot = useCallback(
    (
      mode: WorkspaceSidePanelMode,
      slotContext: { headerActions: React.ReactNode; visible: boolean }
    ): React.JSX.Element => {
      if (mode === 'jobs') {
        return (
          <PreloadedBackgroundJobsPanel
            visible={slotContext.visible}
            currentSessionPath={activeSessionPath}
            onOpenSession={handleOpenSessionFromJobs}
            onOpenAgentJobSession={onOpenAgentJobSession}
            onOpenWrapper={onOpenWrapperRunFromJobs}
            requestedConnectorJobId={requestedConnectorJobId}
            onRequestedConnectorJobHandled={consumeConnectorJob}
            requestedJobKey={requestedBackgroundJobKey}
            onRequestedJobHandled={consumeBackgroundJob}
            onOpenSetupAgent={onOpenConnectorSetupAgent}
            onOpenSetupTerminal={onOpenConnectorSetupTerminal}
          />
        )
      }
      if (mode === 'messages') {
        return (
          <PreloadedMessagesPanel
            visible={slotContext.visible}
            onOpenWrapperUpdates={() => {
              setWrapperUpdatesOnly(true)
              setWorkspaceSidebarMode('wrappers')
              setIsSidebarOpen(true)
            }}
          />
        )
      }
      if (mode === 'browser') {
        return (
          <BrowserPanel
            bridge={rendererApi.browser}
            activePhiSessionId={activeBrowserSessionId}
            activeSessionGeneration={activeBrowserSessionGeneration}
            headerActions={slotContext.headerActions}
            visible={browserSlotInteractiveVisible}
          />
        )
      }
      return (
        <PreloadedTerminalPanel
          bridge={rendererApi.terminal}
          projects={projects}
          headerActions={slotContext.headerActions}
          translucent={homeImmersiveChrome}
          requestedInput={requestedTerminalInput}
          onRequestedInputHandled={consumeTerminalInput}
        />
      )
    },
    [
      activeBrowserSessionGeneration,
      activeBrowserSessionId,
      activeSessionPath,
      browserSlotInteractiveVisible,
      consumeBackgroundJob,
      consumeConnectorJob,
      consumeTerminalInput,
      handleOpenSessionFromJobs,
      homeImmersiveChrome,
      onOpenAgentJobSession,
      onOpenConnectorSetupAgent,
      onOpenConnectorSetupTerminal,
      onOpenWrapperRunFromJobs,
      projects,
      rendererApi.browser,
      rendererApi.terminal,
      requestedBackgroundJobKey,
      requestedConnectorJobId,
      requestedTerminalInput,
      setIsSidebarOpen,
      setWorkspaceSidebarMode
    ]
  )

  const handleToggleSidebar = useCallback((): void => {
    setIsSidebarOpen((value) => !value)
  }, [setIsSidebarOpen])
  const handleOpenSessionSearch = useCallback((): void => {
    setSessionSearchOpenWithBrowserGate(true)
  }, [setSessionSearchOpenWithBrowserGate])
  const handleCloseSessionSearch = useCallback((): void => {
    setSessionSearchOpenWithBrowserGate(false)
  }, [setSessionSearchOpenWithBrowserGate])
  const handleCloseWindow = useCallback((): void => {
    void rendererApi.closeWindow()
  }, [rendererApi])
  const handleMinimizeWindow = useCallback((): void => {
    void rendererApi.minimizeWindow()
  }, [rendererApi])
  const handleToggleFullscreen = useCallback((): void => {
    void rendererApi.toggleWindowFullscreen()
  }, [rendererApi])
  const handleOpenBackgroundJob = useCallback(
    (key: string): void => {
      requestBackgroundJob(key)
      onOpenBackgroundJobs()
    },
    [onOpenBackgroundJobs, requestBackgroundJob]
  )
  const handleRefreshBackgroundJobs = useCallback((): void => {
    void refreshBackgroundJobs()
  }, [])
  const handlePersonaMarkdownChange = useCallback((next: string): void => {
    setPersonaMarkdownState(next)
    setNeedsPersonaSetup(false)
  }, [])
  const handleOpenDefaultSettings = useCallback((): void => {
    openSettings()
  }, [openSettings])
  const handleRefreshRuntime = useCallback((): void => {
    void refreshAnalysisJupyterRuntimeStatus()
    void refreshRunningJupyterRuntimes()
  }, [refreshAnalysisJupyterRuntimeStatus, refreshRunningJupyterRuntimes])
  const handleStartRuntime = useCallback(
    (...args: Parameters<typeof onStartAnalysisJupyter>): void => {
      void onStartAnalysisJupyter(...args).then(async () => {
        await refreshAnalysisJupyterRuntimeStatus()
        await refreshRunningJupyterRuntimes()
      })
    },
    [onStartAnalysisJupyter, refreshAnalysisJupyterRuntimeStatus, refreshRunningJupyterRuntimes]
  )
  const handleStopRuntime = useCallback(
    (...args: Parameters<typeof onStopAnalysisJupyter>): void => {
      void onStopAnalysisJupyter(...args).then(async () => {
        await refreshAnalysisJupyterRuntimeStatus()
        await refreshRunningJupyterRuntimes()
      })
    },
    [onStopAnalysisJupyter, refreshAnalysisJupyterRuntimeStatus, refreshRunningJupyterRuntimes]
  )
  const handleStopRuntimeNotebookKernel = useCallback(
    (notebookPath: string): void => {
      void onStopRuntimeNotebookSession(notebookPath)
    },
    [onStopRuntimeNotebookSession]
  )
  const handleOpenPhiPluginCatalog = useCallback((): void => {
    openLocalTrustedOverlay('phi-plugin-catalog', () => setIsPhiPluginCatalogOpen(true))
  }, [openLocalTrustedOverlay, setIsPhiPluginCatalogOpen])
  const handleClosePhiPluginCatalog = useCallback((): void => {
    setIsPhiPluginCatalogOpen(false)
  }, [setIsPhiPluginCatalogOpen])
  const handleClearPhiPluginFeedback = useCallback((): void => {
    phiPluginsState.clearError()
    phiPluginsState.clearNotice()
  }, [phiPluginsState])
  const handleOpenSkillCatalog = useCallback((): void => {
    openLocalTrustedOverlay('skill-catalog', () => setIsSkillCatalogOpen(true))
  }, [openLocalTrustedOverlay, setIsSkillCatalogOpen])
  const handleCloseSkillCatalog = useCallback((): void => {
    setIsSkillCatalogOpen(false)
  }, [setIsSkillCatalogOpen])
  const handlePickPackageRegistryDirectory = useCallback(
    () => rendererApi.pickPackageRegistryDirectory(),
    [rendererApi]
  )
  const handleReadPackageRegistry = useCallback(
    (dir: string) => rendererApi.readPackageRegistry(dir),
    [rendererApi]
  )
  const handleApplySkillUpdate = useCallback(
    async (entry: { id: string; title: string }): Promise<void> => {
      await rendererApi.applyPackageUpdate('skill', entry.id)
      await refreshSkills()
      showSnackbar(appCopy.updatedPackage(entry.title), 'success')
    },
    [refreshSkills, rendererApi, showSnackbar]
  )
  const handleCloseSessionExport = useCallback((): void => {
    setExportTarget(null)
  }, [setExportTarget])
  const handleConfirmSessionExport = useCallback((): void => {
    void confirmExportSession()
  }, [confirmExportSession])
  const handleDropRemotePaths = useCallback(
    (...args: Parameters<typeof onDropRemoteProjectFiles>): void => {
      void onDropRemoteProjectFiles(...args)
    },
    [onDropRemoteProjectFiles]
  )
  const autoCompactionTarget = useMemo(
    () => ({
      sessionPath: activeSessionPath,
      phiSessionId: activePhiSessionId ?? null,
      sessionGeneration: activeSessionGeneration
    }),
    [activePhiSessionId, activeSessionGeneration, activeSessionPath]
  )

  const workspaceTitlebarTrailing = useMemo(
    () =>
      filePreview && !showProjectSessionPlaceholder ? (
        <PreloadedFilePreviewTitleTab state={filePreview} onClose={onCloseCurrentFilePreview} />
      ) : null,
    [filePreview, onCloseCurrentFilePreview, showProjectSessionPlaceholder]
  )

  const workspaceResourceStrip = useMemo(
    () => ({
      tabs: visibleWorkspaceTabs,
      activeKey: effectiveActiveWorkspaceTabKey,
      onSelect: onSelectWorkspaceTab,
      onClose: onCloseWorkspaceTab,
      onDockSessionTab: workspaceFileTabs.length > 0 ? onDockConversationToSidebar : undefined
    }),
    [
      effectiveActiveWorkspaceTabKey,
      onCloseWorkspaceTab,
      onDockConversationToSidebar,
      onSelectWorkspaceTab,
      visibleWorkspaceTabs,
      workspaceFileTabs.length
    ]
  )

  const workspaceViewContent = useMemo(
    () => ({
      tabs: activeWorkspaceTabContent,
      filePreview: workspaceFilePreviewContent,
      analysis: activeAnalysisView,
      chat: chatWorkspaceContent,
      empty: emptyWorkspaceContent
    }),
    [
      activeAnalysisView,
      activeWorkspaceTabContent,
      chatWorkspaceContent,
      emptyWorkspaceContent,
      workspaceFilePreviewContent
    ]
  )

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <WorkspaceAtmosphereSync backgroundStyle={backgroundStyle} />
      <Box
        sx={(muiTheme) => ({
          display: 'flex',
          width: '100vw',
          height: '100vh',
          ...workspaceCanvasSurface(muiTheme),
          overflow: 'hidden',
          position: 'relative'
        })}
      >
        {homeUsesSkyBackdrop ? (
          <HomeAtmosphericSkyStage
            prefersReducedMotion={prefersReducedMotion()}
            showCelestialHero={showHomeCelestialHero}
            animateTwinkle={showHomeWorkspace}
          />
        ) : null}
        <AppActivityBar
          isWorkspaceSidebarModeExpanded={isWorkspaceSidebarModeExpanded}
          onSelectWorkspaceSidebarMode={onSelectWorkspaceSidebarMode}
          setIsSettingsOpen={setSettingsOpenWithBrowserGate}
          translucentHome={homeImmersiveChrome}
          sidebarOpen={isSidebarOpen}
        />

        <AppWorkspaceSidebar
          translucentHome={homeImmersiveChrome}
          activeWorkspaceIsProject={activeWorkspaceIsProject}
          activeWorkspaceTitle={activeWorkspaceTitle}
          activeWorkspaceScopeLabel={activeWorkspaceScopeLabel}
          workspaceRootPath={workspaceFilesRootPath}
          isRemoteProject={activeProjectLocation?.kind === 'ssh'}
          remoteHostAlias={activeProject?.remoteHostAlias}
          remoteConnection={activeRemoteConnection}
          onRetryRemoteConnection={onRetryRemoteConnection}
          onOpenRemoteSettings={handleOpenRemoteSettings}
          onShowConversationList={onShowConversationListInSidebar}
          onRestoreConversationToMain={onRestoreConversationToMain}
          activeWorkspacePath={activeWorkspaceSidePanelPath}
          workspaceFileTreeRevision={workspaceSidePanelTreeRevision}
          onOpenWorkspaceFile={onOpenWorkspaceFileFromSidebar}
          onSelectWorkspaceDirectory={
            activeProjectLocation?.kind === 'ssh' ? onSelectRemoteUploadDirectory : undefined
          }
          onDropLocalPaths={
            activeProjectLocation?.kind === 'ssh' ? handleDropRemotePaths : undefined
          }
          onListWorkspaceDirectory={onListPreviewDirectory}
          workspaceFileActions={workspaceFileActions}
          fileDownloadState={fileDownload}
          onCancelFileDownload={cancelActiveWrapperResultDownload}
          runtimeProjectCwd={activeProject?.workingDirectory ?? activeCwd}
          runtimeCanonicalCwd={runtimeCanonicalCwd}
          runtimeStatus={analysisJupyterRuntimeStatus}
          additionalRuntimeStatuses={runningJupyterRuntimes}
          isRuntimeLoading={isLoadingAnalysisJupyterRuntime || isStartingAnalysisJupyter}
          runtimeClosingNotebookPath={closingRuntimeNotebookPath}
          onOpenRuntimeNotebook={onOpenNotebookWorkspaceFile}
          onRefreshRuntime={handleRefreshRuntime}
          onStartRuntime={handleStartRuntime}
          onOpenRuntimeStartLog={onOpenJupyterStartLog}
          runtimeStartLogCwds={runtimeStartLogCwds}
          onStopRuntime={handleStopRuntime}
          onStopRuntimeNotebookKernel={handleStopRuntimeNotebookKernel}
          phiPlugins={phiPluginsState.plugins}
          activePhiPluginId={activePhiPluginId}
          isLoadingPhiPlugins={phiPluginsState.loading}
          busyPhiPluginIds={phiPluginsState.busyPluginIds}
          onSetPhiPluginEnabled={phiPluginsState.setEnabled}
          onOpenPhiPlugin={onOpenPhiPluginTab}
          onOpenPhiPluginCatalog={handleOpenPhiPluginCatalog}
          isPhiPluginCatalogOpen={isPhiPluginCatalogOpen}
          skills={skills}
          activeSkillId={activeSkillId}
          isLoadingSkills={isLoadingSkills}
          busySkillId={busySkillId}
          onSetSkillEnabled={onSetSidebarSkillEnabled}
          onOpenSkill={onOpenSkillTab}
          onOpenSkillCatalog={handleOpenSkillCatalog}
          mcpServers={mcpServers}
          activeMcpServerId={activeMcpServerId}
          onOpenMcpServer={onOpenMcpServerTab}
          onRefreshMcpServers={refreshMcpServers}
          onRegisterMcpConnectorDialogCloser={registerMcpConnectorDialogCloser}
          onOpenConnectorJob={onOpenLocalConnectorJobs}
          wrapperCatalog={wrapperCatalog}
          selectedWrapperId={selectedWrapperId}
          isLoadingWrappers={isLoadingWrappers}
          onOpenWrapper={onOpenWrapperTab}
          onRefreshWrappers={refreshWrappers}
          busyWrapperPackageId={busyWrapperPackageId}
          onSetWrapperPackageEnabled={setPackageEnabled}
          wrapperUpdatesOnly={wrapperUpdatesOnly}
          onWrapperUpdatesOnlyChange={setWrapperUpdatesOnly}
          onNotify={showSnackbar}
          sessions={sessions}
          activeSessionPath={sidebarSelectedSessionPath}
          activeCwd={activeCwd}
          activeProjectId={activeProjectId}
          projects={projects}
          projectExpansionOverrides={projectExpansionOverrides}
          onChangeProjectExpansionOverrides={setProjectExpansionOverrides}
          scrollToProjectTarget={scrollToProjectTarget}
          onProjectScrolled={clearScrollToProjectTarget}
          onNewChat={onNewChatFromSidebar}
          setIsNewProjectDialogOpen={setNewProjectDialogOpenWithBrowserGate}
          requestTrustedOverlay={openLocalTrustedOverlay}
          cancelTrustedOverlay={cancelLocalTrustedOverlay}
          onSelectSession={onOpenSessionFromSidebar}
          onRenameSession={onRenameSession}
          onDeleteSession={onDeleteSession}
          onExportSession={onExportSession}
          onStartProjectChat={onStartProjectChatFromSidebar}
          onDeleteProjectEntry={onDeleteProjectEntry}
          onReorderProjects={onReorderProjects}
          onRefreshProjects={refreshProjects}
          onFetchProjectSessions={onFetchProjectSessions}
          getSessionRuntimeState={getSessionRuntimeState}
          isSidebarOpen={isSidebarOpen}
          isSidebarResizing={isSidebarResizing}
          sidebarWidth={sidebarWidth}
          isConversationDocked={isConversationDockedInSidebar}
          activeChatView={isConversationDockedInSidebar ? activeChatView : null}
          onStartSidebarResize={onStartSidebarResize}
          workspaceSidebarMode={workspaceSidebarMode}
        />

        {skillCatalogMounted ? (
          <PreloadedSkillCatalogDialog
            open={isSkillCatalogOpen}
            skills={skills}
            isSkillsLoading={isLoadingSkills}
            onClose={handleCloseSkillCatalog}
            onPickRegistryDirectory={handlePickPackageRegistryDirectory}
            onReadRegistry={handleReadPackageRegistry}
            onInstallPackage={onInstallSkillPackage}
            onRefresh={refreshSkills}
            onApplyUpdate={handleApplySkillUpdate}
          />
        ) : null}

        {phiPluginCatalogMounted ? (
          <PreloadedPhiPluginCatalogDialog
            open={isPhiPluginCatalogOpen}
            plugins={phiPluginsState.plugins}
            feedbackError={phiPluginsState.error}
            feedbackNotice={phiPluginsState.notice}
            errorForPlugin={phiPluginsState.errorForPlugin}
            noticeForPlugin={phiPluginsState.noticeForPlugin}
            onClose={handleClosePhiPluginCatalog}
            onChanged={phiPluginsState.refresh}
            onClearError={phiPluginsState.clearError}
            onClearNotice={phiPluginsState.clearNotice}
            onClearFeedback={handleClearPhiPluginFeedback}
            onShowError={phiPluginsState.showError}
            onInstallFromDirectory={phiPluginsState.installFromDirectory}
            onSetEnabled={phiPluginsState.setEnabled}
            onUninstall={onUninstallPhiPlugin}
          />
        ) : null}

        <WorkspaceView
          active={isWorkspaceView}
          hidden={workspaceSidePanelSlots.length > 0 && workspaceSidePanelState.maximized !== null}
          bleedLeftPx={homeLeftBleedPx}
          bleedRightPx={homeRightBleedPx}
          bleedTransition={homeBleedTransition}
          chromeLayout={chromeLayout}
          mode={workspaceViewMode}
          workspaceTitle={activeWorkspaceTitle}
          showTitlebar={showWorkspaceTitlebar}
          hideTitle={showHomeWorkspace}
          titlebarTrailing={workspaceTitlebarTrailing}
          resourceStrip={workspaceResourceStrip}
          fileStrip={{
            tabs: workspaceFileTabs,
            activeId: activeWorkspaceFileTab?.id ?? null,
            onSelect: onSelectWorkspaceFileTab,
            onClose: onCloseWorkspaceFileTab
          }}
          content={workspaceViewContent}
        />

        {workspaceSidePanelSlots.length > 0 ? (
          !workspaceSidePanelOverlay && workspaceSidePanelState.maximized === null ? (
            <AppResizeSeparator
              label={appCopy.resizeWorkspace}
              onMouseDown={onStartWorkspaceSidePanelResize}
            />
          ) : null
        ) : null}
        {workspaceSidePanelMounted ? (
          <Box
            data-phi-workspace-side-panel-shell="true"
            aria-hidden={workspaceSidePanelSlots.length === 0 || undefined}
            inert={workspaceSidePanelSlots.length === 0 || undefined}
            data-phi-workspace-side-panel-presentation={
              workspaceSidePanelState.maximized !== null
                ? 'maximized'
                : workspaceSidePanelOverlay
                  ? 'overlay'
                  : 'dock'
            }
            sx={{
              position:
                workspaceSidePanelState.maximized !== null
                  ? 'relative'
                  : workspaceSidePanelOverlay
                    ? 'absolute'
                    : 'relative',
              top:
                workspaceSidePanelState.maximized === null && workspaceSidePanelOverlay
                  ? 0
                  : 'auto',
              right:
                workspaceSidePanelState.maximized === null && workspaceSidePanelOverlay
                  ? 0
                  : 'auto',
              zIndex:
                workspaceSidePanelState.maximized === null && workspaceSidePanelOverlay
                  ? 20
                  : homeImmersiveChrome
                    ? 3
                    : 'auto',
              width:
                workspaceSidePanelState.maximized !== null
                  ? undefined
                  : activeWorkspaceSidePanelWidth,
              flex: workspaceSidePanelState.maximized !== null ? 1 : undefined,
              height: '100vh',
              flexShrink: workspaceSidePanelState.maximized !== null ? 1 : 0,
              display: workspaceSidePanelSlots.length > 0 ? 'flex' : 'none',
              flexDirection: 'column',
              overflow: 'hidden',
              minWidth: 0,
              minHeight: 0,
              bgcolor: 'transparent',
              boxShadow: 'none',
              transition: isWorkspaceSidePanelResizing
                ? 'none'
                : `width ${SIDE_PANEL_LAYOUT_MS}ms ${SIDE_PANEL_MOTION_EASING}`,
              '@media (prefers-reduced-motion: reduce)': {
                transition: 'none'
              }
            }}
          >
            <Box
              sx={{
                width:
                  workspaceSidePanelState.maximized !== null
                    ? '100%'
                    : activeWorkspaceSidePanelWidth,
                height: '100%',
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                minWidth: 0,
                minHeight: 0
              }}
            >
              {workspaceSidePanelState.maximized !== null ? (
                <Box
                  data-phi-workspace-side-panel-maximized-titlebar="true"
                  sx={{
                    height: WINDOW_TITLEBAR_HEIGHT,
                    flexShrink: 0,
                    WebkitAppRegion: 'drag'
                  }}
                />
              ) : null}
              <PreloadedWorkspaceSidePanel
                width={
                  workspaceSidePanelState.maximized !== null
                    ? '100%'
                    : activeWorkspaceSidePanelWidth
                }
                slots={workspaceSidePanelSlots}
                columns={workspaceSidePanelState.columns}
                maximized={workspaceSidePanelState.maximized}
                singleVisibleMode={responsiveSingleVisibleMode}
                isResizing={isWorkspaceSidePanelResizing}
                translucentHome={homeImmersiveChrome}
                retainMountedSlots
                onCloseSlot={onCloseWorkspaceSidePanelSlot}
                onClearJobs={clearCompletedBackgroundJobs}
                onRefreshJobs={handleRefreshBackgroundJobs}
                onToggleMaximized={toggleWorkspaceSidePanelMaximized}
                renderSlot={renderWorkspaceSidePanelSlot}
              />
            </Box>
          </Box>
        ) : null}

        <AppWindowChrome
          isMac={isMac}
          chromeLayout={chromeLayout}
          isSidebarOpen={isSidebarOpen}
          onToggleSidebar={handleToggleSidebar}
          onOpenSessionSearch={handleOpenSessionSearch}
          onCloseWindow={handleCloseWindow}
          onMinimizeWindow={handleMinimizeWindow}
          onToggleFullscreen={handleToggleFullscreen}
          activePanels={workspaceSidePanelSlots}
          sidePanelWidth={
            workspaceSidePanelSlots.length > 0 && workspaceSidePanelState.maximized !== null
              ? 0
              : activeWorkspaceSidePanelWidth
          }
          sidePanelOverlay={workspaceSidePanelOverlay}
          sidePanelResizing={isWorkspaceSidePanelResizing}
          onRefreshSidePanel={onRefreshWorkspaceSidePanel}
          onTogglePanel={onToggleWorkspaceSidePanel}
          onOpenBackgroundJob={handleOpenBackgroundJob}
        />

        {sessionSearchMounted && (
          <PreloadedSessionSearchPanel
            open={isSessionSearchOpen}
            translucent={homeImmersiveChrome}
            onClose={handleCloseSessionSearch}
            sessions={sessions}
            projects={projects}
            activeProjectId={activeProjectId}
            activeCwd={activeCwd}
            onFetchProjectSessions={onFetchProjectSessions}
            onSelectSession={onOpenSessionFromSidebar}
            onSelectProject={onSelectProjectFromSearch}
            onOpenWorkspaceFile={onOpenWorkspaceFileFromSidebar}
            onNewConversation={onNewChatFromSidebar}
            onOpenSettings={handleOpenDefaultSettings}
          />
        )}

        <AppDialogs
          rendererApi={rendererApi}
          isSettingsOpen={isSettingsOpen}
          setIsSettingsOpen={setSettingsOpenWithBrowserGate}
          settingsCategory={settingsCategory}
          setSettingsCategory={setSettingsCategory}
          providerStatuses={providerStatuses}
          providerHints={providerHints}
          personaMarkdown={personaMarkdown}
          onSavePersonaMarkdown={onSavePersonaMarkdown}
          onPersonaMarkdownChange={handlePersonaMarkdownChange}
          refreshAuthStatuses={refreshAuthStatuses}
          openProviderDialog={openProviderDialog}
          logoutProvider={logoutProvider}
          projects={projects}
          availableModels={availableModels}
          pendingApproval={pendingApproval}
          updatingPermissionProjectId={updatingPermissionProjectId}
          onUpdateProjectPermissionMode={onUpdateProjectPermissionMode}
          onUpdateProjectDefaults={onUpdateProjectDefaults}
          onProjectUpdated={onProjectUpdated}
          onProjectsUpdated={onProjectsUpdated}
          onPromoteMemory={onPromoteMemoryToCapability}
          onOpenApprovalSession={onOpenApprovalSession}
          onRespondToolApproval={onRespondToolApproval}
          themeMode={themeMode}
          setThemeMode={setThemeMode}
          themePalette={themePalette}
          setThemePalette={setThemePalette}
          backgroundStyle={backgroundStyle}
          setBackgroundStyle={setBackgroundStyle}
          noProjectTaskFolder={noProjectTaskFolder}
          allowExternalFileRead={allowExternalFileRead}
          preventSleepDuringRuns={preventSleepDuringRuns}
          maxConcurrentRuns={maxConcurrentRuns}
          nextActionSuggestionsEnabled={nextActionSuggestionsEnabled}
          projectMemoryEnabled={projectMemoryEnabled}
          defaultProjectMemoryEnabled={defaultProjectMemoryEnabled}
          showCompatibleAgents={showCompatibleAgents}
          fileOpenConversationLayout={fileOpenConversationLayout}
          defaultProjectPermissionMode={defaultProjectPermissionMode}
          globalSecurityPolicy={globalSecurityPolicy}
          isSavingAppSettings={isSavingAppSettings}
          onUpdateAppSettings={onUpdateAppSettings}
          onPickNoProjectTaskFolder={onPickNoProjectTaskFolder}
          autoCompactionTarget={autoCompactionTarget}
          autoCompactionDisabled={
            currentSessionIsBusy || currentSessionIsCompacting || isSessionChanging
          }
          contextCompacting={currentSessionIsCompacting}
          compactDisabled={compactContextDisabled}
          onCompactContext={handleCompactCurrentContext}
          updateCheckRequestId={updateCheckRequestId}
          environmentSnapshot={environmentSnapshot}
          isLoadingEnvironment={isLoadingEnvironment}
          isRedetectingEnvironment={isRedetectingEnvironment}
          onRedetectEnvironment={onRedetectEnvironment}
          onSetEnvironmentToolPath={onSetEnvironmentToolPath}
          showEnvironmentSummary={showEnvironmentSummary}
          onDismissEnvironmentSummary={onDismissEnvironmentSummary}
          showOnboarding={showOnboarding}
          onCompleteOnboarding={onCompleteOnboarding}
          onSkipOnboarding={onSkipOnboarding}
          isProviderDialogOpen={isProviderDialogOpen}
          providerDialogProviderId={providerDialogProviderId}
          selectedPrompts={selectedPrompts}
          isBusy={isBusy}
          closeProviderDialog={closeProviderDialog}
          setProviderDialogProviderId={setProviderDialogProviderId}
          submitProviderApiKey={submitProviderApiKey}
          saveCustomProvider={saveCustomProvider}
          submitProviderOAuth={submitProviderOAuth}
          onSubmitAuthPrompt={onSubmitAuthPrompt}
          onUpdatePromptValue={onUpdatePromptValue}
          isNewProjectDialogOpen={isNewProjectDialogOpen}
          setIsNewProjectDialogOpen={setNewProjectDialogOpenWithBrowserGate}
          onCreateProject={onCreateProject}
          onCreateRemoteProject={onCreateRemoteProject}
          snackbarNotice={snackbarNotice}
          onShowSnackbar={showSnackbar}
          onDismissSnackbar={dismissSnackbar}
          isChatWorkspaceView={isChatWorkspaceView}
          isSidebarOpen={isSidebarOpen}
          activityBarWidth={activityBarWidth}
          sidebarWidth={sidebarWidth}
          macTitlebarHeight={WINDOW_TITLEBAR_HEIGHT}
        />
        {pendingChatShellRun ? (
          <PreloadedChatShellConfirmation
            command={pendingChatShellRun.command}
            cwd={pendingChatShellRun.cwd}
            onClose={dismissChatShellRun}
            onRun={confirmChatShellRun}
          />
        ) : null}
        {sessionExportMounted ? (
          <PreloadedSessionExportDialog
            session={exportTarget}
            busy={isExportingSession}
            onClose={handleCloseSessionExport}
            onExport={handleConfirmSessionExport}
          />
        ) : null}
        {confirmationDialog}
      </Box>
    </ThemeProvider>
  )
}

export default App
