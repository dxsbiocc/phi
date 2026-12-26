import { navigationCopy } from './lib/navigationCopy'
import { useUiLanguage } from './lib/i18n'
import type { FileTreeActions } from './features/file-preview/lib/fileTreeActions'
import type { FileDownloadState } from './features/file-preview/lib/filePreviewState'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  type SetStateAction
} from 'react'
import {
  acquireUiTransitionBudget,
  MOTION_EASE_EXIT,
  MOTION_EASE_OUT,
  MOTION_PANEL_CLOSE_MS,
  MOTION_PANEL_OPEN_MS,
  prefersReducedMotion
} from './lib/motionTokens'
import { workspaceChromeDividerColor, workspaceSidebarRailBgColor } from './lib/workspaceAtmosphere'
import { GLASS_BACKDROP } from './minimalTheme/tokens'
import type { ProjectExpansionOverrides } from './lib/projectSidebar'
import type { ProjectSidebarScrollTarget } from './lib/app-shell/useWorkspaceSidebar'
import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { GoChevronLeft } from 'react-icons/go'
import SessionSidebar from './components/SessionSidebar'
import {
  McpSidebar,
  PhiPluginSidebar,
  RuntimeSidebar,
  SkillSidebar,
  WorkspaceFilesPane,
  WrapperSidebar
} from './lib/app-shell/lazyWorkspaceSidebars'
import type { PhiPluginDisplayItem } from './features/phi-plugin/hooks/usePhiPlugins'
import type { SnackbarSeverity } from './components/AppSnackbarCard'
import { RemoteConnectionNotice } from './features/project/components/RemoteConnectionNotice'
import { RetainedCatalogSidebars } from './components/RetainedCatalogSidebars'
import { CompanionChatToggle } from './features/chat/components/CompanionChatToggle'
import type { WorkspaceSidebarMode } from './lib/workspaceSidebar'
import type {
  WrapperCompositionCatalogItem,
  WrapperCompositionManifest
} from '../../shared/wrapperCompositionManifestTypes'
import {
  isRemoteConnectionUnavailable,
  type RemoteProjectConnectionState
} from '../../shared/projectLocation'
import type {
  AnalysisJupyterRuntimeStatus,
  DirectoryListing,
  McpServerSummary,
  Project,
  SessionRuntimeState,
  SessionSummary,
  SkillSummary
} from './types'

const macTitlebarHeight = 44
const isMac = typeof window !== 'undefined' && window.platform === 'darwin'
const SIDEBAR_RECYCLE_MS = 500
const SIDEBAR_RECYCLE_BUMP_DELAY_RATIO = 0.84
const SIDEBAR_RECYCLE_BUMP_MS = 280
const SIDEBAR_RECYCLE_BUMP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const GOLDEN_RATIO = (1 + Math.sqrt(5)) / 2
const SPIRAL_SAMPLE_STEPS = 20
const SHRINK_PHASE_END = 0.3

/**
 * Computes symmetric `clip-path: inset(...)` percentages that crop the panel to
 * an exact golden-ratio rectangle (1 : φ) centered on its transform origin.
 */
function computeGoldenRatioInsetPct(width: number, height: number): { x: number; y: number } {
  const safeW = Math.max(width, 1)
  const safeH = Math.max(height, 1)
  if (safeH >= safeW) {
    if (safeH / safeW >= GOLDEN_RATIO) {
      return { x: 0, y: Math.max(0, (1 - (safeW * GOLDEN_RATIO) / safeH) * 50) }
    }
    return { x: Math.max(0, (1 - safeH / (safeW * GOLDEN_RATIO)) * 50), y: 0 }
  }
  if (safeW / safeH >= GOLDEN_RATIO) {
    return { x: Math.max(0, (1 - (safeH * GOLDEN_RATIO) / safeW) * 50), y: 0 }
  }
  return { x: 0, y: Math.max(0, (1 - safeW / (safeH * GOLDEN_RATIO)) * 50) }
}

/**
 * Pre-samples a continuous two-stage golden-ratio shrink + inward spiral
 * rotation into the target Activity Bar icon so WAAPI runs smoothly on the
 * compositor thread with zero mid-flight pauses.
 */
function buildGoldenSpiralCollapseKeyframes(
  width: number,
  height: number,
  deltaX: number,
  deltaY: number
): Keyframe[] {
  const { x: goldenInsetX, y: goldenInsetY } = computeGoldenRatioInsetPct(width, height)
  const distance = Math.hypot(deltaX, deltaY)
  const maxSwirlAmp = Math.min(52, distance * 0.28)
  const frames: Keyframe[] = []

  for (let i = 0; i <= SPIRAL_SAMPLE_STEPS; i += 1) {
    const t = i / SPIRAL_SAMPLE_STEPS
    let tx = 0
    let ty = 0
    let scale = 1
    let rotateDeg = 0
    let insetX = 0
    let insetY = 0
    let radiusPx = 0
    let opacity = 1

    if (t <= SHRINK_PHASE_END) {
      const p = 1 - Math.pow(1 - t / SHRINK_PHASE_END, 3)
      insetX = goldenInsetX * p
      insetY = goldenInsetY * p
      radiusPx = 22 * p
      scale = 1 - 0.44 * p
      rotateDeg = -18 * p
    } else {
      const u = (t - SHRINK_PHASE_END) / (1 - SHRINK_PHASE_END)
      const travel = Math.pow(u, 1.18)
      const amp = maxSwirlAmp * Math.sin(Math.PI * u) * (1 - u * 0.4)
      const spiralPhase = u * 2.25 * Math.PI
      tx = deltaX * travel + Math.cos(spiralPhase) * amp * 0.55
      ty = deltaY * travel + Math.sin(spiralPhase) * amp
      scale = 0.56 * Math.pow(1 - u, 1.25) + 0.03 * u
      rotateDeg = -18 - 522 * Math.pow(u, 1.18)
      insetX = goldenInsetX
      insetY = goldenInsetY
      radiusPx = 22 + 4 * u
      opacity = u <= 0.72 ? 1 : Math.max(0, 1 - (u - 0.72) / 0.28)
    }

    frames.push({
      offset: Number(t.toFixed(4)),
      transform: `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${scale.toFixed(4)}) rotateZ(${rotateDeg.toFixed(1)}deg)`,
      clipPath: `inset(${insetY.toFixed(2)}% ${insetX.toFixed(2)}% ${insetY.toFixed(2)}% ${insetX.toFixed(2)}% round ${radiusPx.toFixed(1)}px)`,
      opacity: Number(opacity.toFixed(3))
    })
  }

  return frames
}

function useRetainedSidebarOpen(isOpen: boolean): boolean {
  const [retainedOpen, setRetainedOpen] = useState(isOpen)
  if (isOpen && !retainedOpen) {
    setRetainedOpen(true)
  }
  useEffect(() => {
    if (isOpen || !retainedOpen) return
    if (prefersReducedMotion()) {
      const frame = window.requestAnimationFrame(() => setRetainedOpen(false))
      return () => window.cancelAnimationFrame(frame)
    }
    const timer = window.setTimeout(() => setRetainedOpen(false), SIDEBAR_RECYCLE_MS)
    return () => window.clearTimeout(timer)
  }, [isOpen, retainedOpen])
  return isOpen || retainedOpen
}

/**
 * Plays a golden-ratio shrink and inward spiral collapse animation when hiding
 * the left sidebar: crops and scales the panel into a 1:φ golden-ratio card,
 * then spirals and rotates it into its Activity Bar button.
 */
function useSidebarRecycleCollapse({
  isSidebarOpen,
  workspaceSidebarMode
}: {
  isSidebarOpen: boolean
  workspaceSidebarMode: WorkspaceSidebarMode
}): {
  shellRef: React.RefObject<HTMLDivElement | null>
  panelRef: React.RefObject<HTMLDivElement | null>
} {
  const shellRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const prevOpenRef = useRef(isSidebarOpen)
  const recycleAnimRef = useRef<Animation | null>(null)
  const bumpTimerRef = useRef<number | null>(null)
  const budgetReleaseRef = useRef<(() => void) | null>(null)

  const clearRecycle = useCallback((): void => {
    if (bumpTimerRef.current !== null) {
      window.clearTimeout(bumpTimerRef.current)
      bumpTimerRef.current = null
    }
    if (recycleAnimRef.current) {
      recycleAnimRef.current.cancel()
      recycleAnimRef.current = null
    }
    budgetReleaseRef.current?.()
    budgetReleaseRef.current = null
    const shellEl = shellRef.current
    if (shellEl) {
      shellEl.style.overflow = ''
      shellEl.style.zIndex = ''
    }
  }, [])

  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = isSidebarOpen

    if (isSidebarOpen) {
      clearRecycle()
      return
    }
    if (!wasOpen || prefersReducedMotion()) return

    const shellEl = shellRef.current
    const panelEl = panelRef.current
    if (!shellEl || !panelEl || typeof panelEl.animate !== 'function') return

    clearRecycle()
    const targetButton = document.querySelector<HTMLButtonElement>(
      `[data-phi-activity-bar-mode="${workspaceSidebarMode}"]`
    )
    const panelRect = panelEl.getBoundingClientRect()
    let deltaX = -panelRect.width * 0.55
    let deltaY = 0
    if (targetButton && panelRect.width > 0 && panelRect.height > 0) {
      const targetRect = targetButton.getBoundingClientRect()
      deltaX = targetRect.left + targetRect.width / 2 - (panelRect.left + panelRect.width / 2)
      deltaY = targetRect.top + targetRect.height / 2 - (panelRect.top + panelRect.height / 2)
    }

    shellEl.style.overflow = 'visible'
    shellEl.style.zIndex = '14'
    budgetReleaseRef.current = acquireUiTransitionBudget(SIDEBAR_RECYCLE_MS)

    const animation = panelEl.animate(
      buildGoldenSpiralCollapseKeyframes(panelRect.width, panelRect.height, deltaX, deltaY),
      {
        duration: SIDEBAR_RECYCLE_MS,
        easing: 'linear',
        fill: 'forwards'
      }
    )
    recycleAnimRef.current = animation
    animation.onfinish = () => {
      if (recycleAnimRef.current !== animation) return
      recycleAnimRef.current = null
      budgetReleaseRef.current?.()
      budgetReleaseRef.current = null
      animation.cancel()
      shellEl.style.overflow = ''
      shellEl.style.zIndex = ''
    }
    animation.oncancel = () => {
      if (recycleAnimRef.current === animation) {
        recycleAnimRef.current = null
        budgetReleaseRef.current?.()
        budgetReleaseRef.current = null
        shellEl.style.overflow = ''
        shellEl.style.zIndex = ''
      }
    }

    if (targetButton && typeof targetButton.animate === 'function') {
      bumpTimerRef.current = window.setTimeout(
        () => {
          bumpTimerRef.current = null
          targetButton.animate(
            [
              { transform: 'scale(1)' },
              { transform: 'scale(1.34)', offset: 0.34 },
              { transform: 'scale(0.86)', offset: 0.66 },
              { transform: 'scale(1.08)', offset: 0.85 },
              { transform: 'scale(1)' }
            ],
            {
              duration: SIDEBAR_RECYCLE_BUMP_MS,
              easing: SIDEBAR_RECYCLE_BUMP_EASING
            }
          )
        },
        Math.round(SIDEBAR_RECYCLE_MS * SIDEBAR_RECYCLE_BUMP_DELAY_RATIO)
      )
    }
  }, [clearRecycle, isSidebarOpen, workspaceSidebarMode])

  useEffect(() => clearRecycle, [clearRecycle])

  return { shellRef, panelRef }
}

type AppWorkspaceSidebarProps = {
  isSidebarOpen: boolean
  isSidebarResizing?: boolean
  translucentHome?: boolean
  sidebarWidth: number
  isConversationDocked: boolean
  activeChatView: ReactNode
  onShowConversationList: () => void
  onRestoreConversationToMain: () => void
  onStartSidebarResize: (event: MouseEvent<HTMLDivElement>) => void
  activeWorkspaceIsProject: boolean
  activeWorkspaceTitle: string
  activeWorkspaceScopeLabel: string
  workspaceSidebarMode: WorkspaceSidebarMode

  workspaceRootPath: string
  isRemoteProject: boolean
  remoteHostAlias?: string
  remoteConnection?: RemoteProjectConnectionState
  onRetryRemoteConnection: () => void
  onOpenRemoteSettings?: () => void
  activeWorkspacePath: string | null
  workspaceFileTreeRevision: number
  onOpenWorkspaceFile: (path: string) => void
  onSelectWorkspaceDirectory?: (path: string) => void
  onDropLocalPaths?: (paths: string[], destinationPath: string) => void
  workspaceFileActions?: FileTreeActions
  fileDownloadState?: FileDownloadState | null
  onCancelFileDownload?: () => void
  onListWorkspaceDirectory: (path: string) => Promise<DirectoryListing>

  runtimeProjectCwd: string
  runtimeCanonicalCwd?: string
  runtimeStatus: AnalysisJupyterRuntimeStatus | null
  additionalRuntimeStatuses: AnalysisJupyterRuntimeStatus[]
  isRuntimeLoading: boolean
  runtimeClosingNotebookPath: string | null
  onOpenRuntimeNotebook: (notebookPath: string) => void
  onRefreshRuntime: () => void
  onStartRuntime: (cwd: string) => void
  onOpenRuntimeStartLog?: (cwd: string) => void
  runtimeStartLogCwds: readonly string[]
  onStopRuntime: (cwd: string, options?: { abandonUnconfirmed?: boolean }) => void
  onStopRuntimeNotebookKernel: (notebookPath: string) => void

  phiPlugins: PhiPluginDisplayItem[]
  activePhiPluginId: string | null
  isLoadingPhiPlugins: boolean
  busyPhiPluginId?: string | null
  busyPhiPluginIds?: ReadonlySet<string>
  onSetPhiPluginEnabled: (plugin: PhiPluginDisplayItem, enabled: boolean) => Promise<boolean>
  onOpenPhiPlugin: (plugin: PhiPluginDisplayItem) => void
  onOpenPhiPluginCatalog: () => void
  isPhiPluginCatalogOpen?: boolean

  skills: SkillSummary[]
  activeSkillId: string | null
  isLoadingSkills: boolean
  busySkillId?: string | null
  onSetSkillEnabled: (skill: SkillSummary, enabled: boolean) => Promise<void>
  onOpenSkill: (skill: SkillSummary) => void
  onOpenSkillCatalog: () => void

  mcpServers: McpServerSummary[]
  activeMcpServerId: string | null
  onOpenMcpServer: (server: McpServerSummary) => void
  onRefreshMcpServers: () => Promise<void>
  onRegisterMcpConnectorDialogCloser: (close: () => void) => () => void
  onOpenConnectorJob: (jobId: string) => void

  wrapperCatalog: WrapperCompositionCatalogItem[]
  selectedWrapperId: string | null
  isLoadingWrappers: boolean
  onOpenWrapper: (entry: WrapperCompositionManifest) => void
  onRefreshWrappers: () => void | Promise<void>
  busyWrapperPackageId?: string | null
  onSetWrapperPackageEnabled: (packageId: string, enabled: boolean) => Promise<boolean>
  wrapperUpdatesOnly?: boolean
  onWrapperUpdatesOnlyChange?: (value: boolean) => void
  /** App-level snackbar presenter for sidebar operations such as wrapper removal. */
  onNotify?: (message: string, severity?: SnackbarSeverity) => void

  sessions: SessionSummary[]
  activeSessionPath: string | null
  activeCwd: string
  activeProjectId: string | null
  projects: Project[]
  projectSessionRefreshKey?: number
  projectExpansionOverrides: ProjectExpansionOverrides
  onChangeProjectExpansionOverrides: Dispatch<SetStateAction<ProjectExpansionOverrides>>
  scrollToProjectTarget: ProjectSidebarScrollTarget | null
  onProjectScrolled: (nonce: number) => void
  onNewChat: () => Promise<void>
  setIsNewProjectDialogOpen: (open: boolean) => void
  requestTrustedOverlay: (key: string, publish: () => void, onCancel: () => void) => void
  cancelTrustedOverlay: (key: string) => void
  onSelectSession: (path: string) => Promise<void>
  onRenameSession: (path: string, name: string) => Promise<void>
  onDeleteSession: (path: string, confirmed?: true) => Promise<void>
  onExportSession: (session: SessionSummary) => void
  onStartProjectChat: (project: Project) => Promise<void>
  onDeleteProjectEntry: (project: Project) => Promise<void>
  onReorderProjects: (orderedIds: string[]) => Promise<void>
  onRefreshProjects: () => Promise<void>
  onFetchProjectSessions: (
    workingDirectory: string,
    projectId?: string
  ) => Promise<SessionSummary[]>
  getSessionRuntimeState: (
    path: string,
    cwd: string,
    phiSessionId?: string | null
  ) => SessionRuntimeState | null
}

const AppWorkspaceSidebar = memo(function AppWorkspaceSidebar({
  isSidebarOpen,
  isSidebarResizing = false,
  translucentHome = false,
  sidebarWidth,
  isConversationDocked,
  activeChatView,
  onShowConversationList,
  onRestoreConversationToMain,
  onStartSidebarResize,
  activeWorkspaceIsProject,
  activeWorkspaceTitle,
  activeWorkspaceScopeLabel,
  workspaceSidebarMode,
  workspaceRootPath,
  isRemoteProject,
  remoteHostAlias,
  remoteConnection,
  onRetryRemoteConnection,
  onOpenRemoteSettings,
  activeWorkspacePath,
  workspaceFileTreeRevision,
  onOpenWorkspaceFile,
  onSelectWorkspaceDirectory,
  onDropLocalPaths,
  onListWorkspaceDirectory,
  workspaceFileActions,
  fileDownloadState,
  onCancelFileDownload,
  runtimeProjectCwd,
  runtimeCanonicalCwd,
  runtimeStatus,
  additionalRuntimeStatuses,
  isRuntimeLoading,
  runtimeClosingNotebookPath,
  onOpenRuntimeNotebook,
  onRefreshRuntime,
  onStartRuntime,
  onOpenRuntimeStartLog,
  runtimeStartLogCwds,
  onStopRuntime,
  onStopRuntimeNotebookKernel,
  phiPlugins,
  activePhiPluginId,
  isLoadingPhiPlugins,
  busyPhiPluginId,
  busyPhiPluginIds,
  onSetPhiPluginEnabled,
  onOpenPhiPlugin,
  onOpenPhiPluginCatalog,
  isPhiPluginCatalogOpen,
  skills,
  activeSkillId,
  isLoadingSkills,
  busySkillId,
  onSetSkillEnabled,
  onOpenSkill,
  onOpenSkillCatalog,
  mcpServers,
  activeMcpServerId,
  onOpenMcpServer,
  onRefreshMcpServers,
  onRegisterMcpConnectorDialogCloser,
  onOpenConnectorJob: onOpenLocalConnectorJobs,
  wrapperCatalog,
  selectedWrapperId,
  isLoadingWrappers,
  onOpenWrapper,
  onRefreshWrappers,
  busyWrapperPackageId,
  onSetWrapperPackageEnabled,
  wrapperUpdatesOnly,
  onWrapperUpdatesOnlyChange,
  onNotify,
  sessions,
  activeSessionPath,
  activeCwd,
  activeProjectId,
  projects,
  projectSessionRefreshKey = 0,
  projectExpansionOverrides,
  onChangeProjectExpansionOverrides,
  scrollToProjectTarget,
  onProjectScrolled,
  onNewChat,
  setIsNewProjectDialogOpen,
  requestTrustedOverlay,
  cancelTrustedOverlay,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onExportSession,
  onStartProjectChat,
  onDeleteProjectEntry,
  onReorderProjects,
  onRefreshProjects,
  onFetchProjectSessions,
  getSessionRuntimeState
}: AppWorkspaceSidebarProps): React.JSX.Element | null {
  useUiLanguage()
  const retainedSidebarOpen = useRetainedSidebarOpen(isSidebarOpen)
  const { shellRef, panelRef } = useSidebarRecycleCollapse({
    isSidebarOpen,
    workspaceSidebarMode
  })
  const sidebarMotionDuration = isSidebarOpen ? MOTION_PANEL_OPEN_MS : MOTION_PANEL_CLOSE_MS
  const sidebarMotionEasing = isSidebarOpen ? MOTION_EASE_OUT : MOTION_EASE_EXIT
  const shellStyle = useMemo(
    () => ({ width: isSidebarOpen ? sidebarWidth : 0 }),
    [isSidebarOpen, sidebarWidth]
  )
  const panelStyle = useMemo(() => ({ width: sidebarWidth }), [sidebarWidth])
  const handleNewProject = useCallback((): void => {
    setIsNewProjectDialogOpen(true)
  }, [setIsNewProjectDialogOpen])

  const sidebarContent = (mode: WorkspaceSidebarMode, visible: boolean): ReactNode =>
    isConversationDocked && mode === 'conversations' ? (
      <Box
        data-phi-analysis-sidebar="true"
        sx={{
          height: '100%',
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden'
        }}
      >
        <Box
          sx={{
            flexShrink: 0,
            minHeight: isMac ? macTitlebarHeight : 0,
            WebkitAppRegion: 'drag'
          }}
        />
        <Box
          data-phi-analysis-session-header="true"
          sx={{
            px: 1.5,
            pb: 1,
            flexShrink: 0
          }}
        >
          <Box
            sx={{
              minHeight: 48,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 1,
              px: 0.75,
              py: 0.75,
              color: 'text.primary'
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, flex: 1 }}>
              <Tooltip title={navigationCopy.recentConversations}>
                <IconButton
                  data-phi-show-conversation-list="true"
                  size="small"
                  aria-label={navigationCopy.recentConversations}
                  onClick={(event) => {
                    if (event.detail > 0) event.currentTarget.blur()
                    onShowConversationList()
                  }}
                  sx={{
                    width: 28,
                    height: 28,
                    flexShrink: 0,
                    borderRadius: 1.5,
                    color: 'text.secondary',
                    bgcolor: 'transparent',
                    WebkitAppRegion: 'no-drag',
                    '&:hover': {
                      bgcolor: (theme) => alpha(theme.palette.primary.main, 0.1),
                      color: 'primary.main'
                    }
                  }}
                >
                  <GoChevronLeft aria-hidden focusable="false" size={18} />
                </IconButton>
              </Tooltip>
              <Typography
                variant="subtitle1"
                title={activeWorkspaceTitle}
                sx={{
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontWeight: 700,
                  lineHeight: 1.35
                }}
              >
                {activeWorkspaceTitle}
              </Typography>
            </Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexShrink: 0 }}>
              <Box
                component="span"
                data-phi-analysis-session-scope-label={
                  activeWorkspaceIsProject ? 'project' : 'ordinary'
                }
                title={activeWorkspaceScopeLabel}
                sx={{
                  flexShrink: 1,
                  maxWidth: 92,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  borderRadius: 999,
                  px: 1,
                  py: 0.35,
                  textAlign: 'center',
                  color: activeWorkspaceIsProject ? 'primary.dark' : 'text.secondary',
                  bgcolor: activeWorkspaceIsProject
                    ? 'rgba(46, 159, 179, 0.12)'
                    : 'action.selected',
                  border: 1,
                  borderColor: activeWorkspaceIsProject ? 'primary.light' : 'divider',
                  fontSize: '0.76rem',
                  fontWeight: 800,
                  lineHeight: 1.35
                }}
              >
                {activeWorkspaceScopeLabel}
              </Box>
              <CompanionChatToggle destination="tab" onToggle={onRestoreConversationToMain} />
            </Box>
          </Box>
        </Box>
        <Box sx={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
          <Box
            data-phi-analysis-chat-panel="true"
            sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}
          >
            {activeChatView}
          </Box>
        </Box>
      </Box>
    ) : mode === 'files' ? (
      <Box
        className="app-sidebar-surface"
        data-phi-files-sidebar="true"
        sx={{
          width: '100%',
          minWidth: 0,
          maxWidth: '100%',
          height: '100%',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          bgcolor: 'transparent',
          pt: isMac ? `${macTitlebarHeight + 8}px` : 2,
          WebkitAppRegion: 'no-drag'
        }}
      >
        {isRemoteProject ? (
          <RemoteConnectionNotice
            hostAlias={remoteHostAlias}
            connection={remoteConnection}
            onRetry={onRetryRemoteConnection}
            onOpenRemoteSettings={onOpenRemoteSettings}
            compact
          />
        ) : null}
        <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden', display: 'flex' }}>
          {isRemoteProject && !workspaceRootPath ? (
            <Typography variant="body2" color="text.secondary" sx={{ p: 2 }}>
              {
                navigationCopy.serverProfileOrConversationUnavailableRemoteFilesCannotCurrentlyBe
              }{' '}
            </Typography>
          ) : (
            <WorkspaceFilesPane
              rootPath={workspaceRootPath}
              activePath={activeWorkspacePath}
              treeRevision={workspaceFileTreeRevision}
              remoteConnectionUnavailable={
                isRemoteProject && isRemoteConnectionUnavailable(remoteConnection?.phase)
              }
              onOpenFile={onOpenWorkspaceFile}
              onSelectDirectory={onSelectWorkspaceDirectory}
              onDropLocalPaths={onDropLocalPaths}
              onListDirectory={onListWorkspaceDirectory}
              fileActions={workspaceFileActions}
              downloadState={fileDownloadState}
              onCancelDownload={onCancelFileDownload}
            />
          )}
        </Box>
      </Box>
    ) : mode === 'runtime' ? (
      <RuntimeSidebar
        projectCwd={runtimeProjectCwd}
        currentCanonicalCwd={runtimeCanonicalCwd}
        runtimeStatus={runtimeStatus}
        additionalRuntimeStatuses={additionalRuntimeStatuses}
        currentRuntimeKind={isRemoteProject ? 'ssh' : 'local'}
        currentServerLabel={remoteHostAlias}
        isLoading={isRuntimeLoading}
        onOpenNotebook={onOpenRuntimeNotebook}
        closingNotebookPath={runtimeClosingNotebookPath}
        onRefresh={onRefreshRuntime}
        onStartJupyter={onStartRuntime}
        {...(onOpenRuntimeStartLog ? { onOpenStartLog: onOpenRuntimeStartLog } : {})}
        startLogCwds={runtimeStartLogCwds}
        onStopJupyter={onStopRuntime}
        onStopNotebookKernel={onStopRuntimeNotebookKernel}
      />
    ) : mode === 'plugins' ? (
      <PhiPluginSidebar
        visible={visible}
        plugins={phiPlugins}
        loading={isLoadingPhiPlugins}
        busyPluginId={busyPhiPluginId}
        busyPluginIds={busyPhiPluginIds}
        onSetEnabled={onSetPhiPluginEnabled}
        activePluginId={activePhiPluginId}
        onSelectPlugin={onOpenPhiPlugin}
        onOpenCatalog={onOpenPhiPluginCatalog}
        catalogOpen={isPhiPluginCatalogOpen}
      />
    ) : mode === 'skills' ? (
      <SkillSidebar
        visible={visible}
        skills={skills}
        isLoading={isLoadingSkills}
        busySkillId={busySkillId}
        onSetEnabled={onSetSkillEnabled}
        activeSkillId={activeSkillId}
        onSelectSkill={onOpenSkill}
        onOpenCatalog={onOpenSkillCatalog}
      />
    ) : mode === 'mcp' ? (
      <McpSidebar
        visible={visible}
        servers={mcpServers}
        activeServerId={activeMcpServerId}
        onSelectServer={onOpenMcpServer}
        onRefreshServers={onRefreshMcpServers}
        onRegisterConnectorDialogCloser={onRegisterMcpConnectorDialogCloser}
        onOpenConnectorJob={onOpenLocalConnectorJobs}
        requestTrustedOverlay={requestTrustedOverlay}
        cancelTrustedOverlay={cancelTrustedOverlay}
        localConnectorsAllowed={!isRemoteProject}
      />
    ) : mode === 'wrappers' ? (
      <WrapperSidebar
        visible={visible}
        catalog={wrapperCatalog}
        selectedId={selectedWrapperId}
        isLoading={isLoadingWrappers}
        onSelect={onOpenWrapper}
        onRefresh={onRefreshWrappers}
        busyPackageId={busyWrapperPackageId}
        onSetPackageEnabled={onSetWrapperPackageEnabled}
        showUpdatesOnly={wrapperUpdatesOnly}
        onShowUpdatesOnlyChange={onWrapperUpdatesOnlyChange}
        onNotify={onNotify}
        requestTrustedOverlay={requestTrustedOverlay}
        cancelTrustedOverlay={cancelTrustedOverlay}
      />
    ) : (
      <SessionSidebar
        mode={mode}
        requestTrustedOverlay={requestTrustedOverlay}
        cancelTrustedOverlay={cancelTrustedOverlay}
        sessions={sessions}
        activeSessionPath={activeSessionPath}
        activeCwd={activeCwd}
        activeProjectId={activeProjectId}
        projects={projects}
        projectSessionRefreshKey={projectSessionRefreshKey}
        projectExpansionOverrides={projectExpansionOverrides}
        onChangeProjectExpansionOverrides={onChangeProjectExpansionOverrides}
        scrollToProjectTarget={scrollToProjectTarget}
        onProjectScrolled={onProjectScrolled}
        onNewChat={onNewChat}
        onNewProject={handleNewProject}
        onSelectSession={onSelectSession}
        onRenameSession={onRenameSession}
        onDeleteSession={onDeleteSession}
        onExportSession={onExportSession}
        onStartProjectChat={onStartProjectChat}
        onDeleteProject={onDeleteProjectEntry}
        onReorderProjects={onReorderProjects}
        onRefreshProjects={onRefreshProjects}
        onFetchProjectSessions={onFetchProjectSessions}
        getSessionRuntimeState={getSessionRuntimeState}
      />
    )

  return (
    <>
      <Box
        ref={shellRef}
        className="app-sidebar-shell"
        data-phi-sidebar-translucent={translucentHome ? 'true' : undefined}
        aria-hidden={!isSidebarOpen || undefined}
        inert={!isSidebarOpen}
        style={shellStyle}
        sx={{
          minWidth: 0,
          height: '100%',
          overflow: 'hidden',
          flexShrink: 0,
          position: 'relative',
          zIndex: translucentHome ? 3 : 1,
          pointerEvents: isSidebarOpen ? 'auto' : 'none',
          transition: isSidebarResizing
            ? 'none'
            : `width ${sidebarMotionDuration}ms ${sidebarMotionEasing}`,
          '@media (prefers-reduced-motion: reduce)': {
            transition: 'none'
          }
        }}
      >
        <Box
          ref={panelRef}
          style={panelStyle}
          sx={(muiTheme) => {
            const backdrop = isSidebarOpen && translucentHome ? GLASS_BACKDROP.sidebar : 'none'
            return {
              position: 'absolute',
              left: 0,
              top: 0,
              height: '100%',
              zIndex: 8,
              overflow: 'hidden',
              contain: 'layout style',
              transformOrigin: 'center center',
              visibility: retainedSidebarOpen ? 'visible' : 'hidden',
              opacity: isSidebarOpen ? 1 : 0,
              backgroundColor: workspaceSidebarRailBgColor(muiTheme, translucentHome),
              backgroundImage: 'none',
              backdropFilter: backdrop,
              WebkitBackdropFilter: backdrop,
              '& .app-sidebar-surface': { backgroundColor: 'transparent !important' },
              transform: isSidebarOpen
                ? 'translate3d(0, 0, 0) scale(1)'
                : 'translate3d(-18px, 0, 0) scale(0.985)',
              transition: isSidebarResizing
                ? 'none'
                : isSidebarOpen
                  ? `transform ${MOTION_PANEL_OPEN_MS}ms ${MOTION_EASE_OUT}, opacity 240ms ease, background-color 320ms ease`
                  : 'background-color 320ms ease',
              '@media (prefers-reduced-motion: reduce)': {
                transition: 'none',
                transform: 'none'
              }
            }
          }}
        >
          <RetainedCatalogSidebars
            mode={workspaceSidebarMode}
            open={retainedSidebarOpen}
            scopeKey={activeCwd}
            renderPanel={sidebarContent}
          />
        </Box>
      </Box>

      <Box
        role="separator"
        aria-orientation="vertical"
        aria-label={navigationCopy.resizeSidebar}
        aria-hidden={!isSidebarOpen || undefined}
        onMouseDown={onStartSidebarResize}
        sx={{
          width: isSidebarOpen ? '1px' : 0,
          opacity: isSidebarOpen ? 1 : 0,
          pointerEvents: isSidebarOpen ? 'auto' : 'none',
          flexShrink: 0,
          position: 'relative',
          cursor: 'col-resize',
          bgcolor: (muiTheme) =>
            translucentHome
              ? muiTheme.palette.mode === 'dark'
                ? 'rgba(241, 246, 246, 0.10)'
                : 'rgba(15, 42, 48, 0.08)'
              : workspaceChromeDividerColor(muiTheme),
          zIndex: 5,
          WebkitAppRegion: 'no-drag',
          transition: isSidebarResizing
            ? 'none'
            : `width ${sidebarMotionDuration}ms ${sidebarMotionEasing}, opacity 160ms ease`,
          '@media (prefers-reduced-motion: reduce)': {
            transition: 'none'
          },
          '&::before': {
            content: '""',
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: -4,
            right: -4
          }
        }}
      />
    </>
  )
})

export default AppWorkspaceSidebar
