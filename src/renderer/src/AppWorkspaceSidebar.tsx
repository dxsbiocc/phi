import { navigationCopy } from './lib/navigationCopy'
import { useUiLanguage } from './lib/i18n'
import type { FileTreeActions } from './features/file-preview/lib/fileTreeActions'
import type { FileDownloadState } from './features/file-preview/lib/filePreviewState'
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  type SetStateAction
} from 'react'
import {
  MOTION_EASE_EXIT,
  MOTION_EASE_OUT,
  MOTION_PANEL_CLOSE_MS,
  MOTION_PANEL_OPEN_MS,
  prefersReducedMotion
} from './lib/motionTokens'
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
const SIDEBAR_RECYCLE_MS = 520
const SIDEBAR_RECYCLE_BUMP_DELAY_RATIO = 0.82
const SIDEBAR_RECYCLE_BUMP_MS = 280
const SIDEBAR_RECYCLE_BUMP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

// 16 clockwise perimeter vertices (starting top-left at -135deg) so WAAPI
// smoothly morphs the flat panel into a rounded, softly crumpled paper wad
// without twisting.
const PAPER_FLAT_POLYGON =
  'polygon(0% 0%, 25% 0%, 50% 0%, 75% 0%, 100% 0%, 100% 25%, 100% 50%, 100% 75%, 100% 100%, 75% 100%, 50% 100%, 25% 100%, 0% 100%, 0% 75%, 0% 50%, 0% 25%)'

const PAPER_FOLD1_POLYGON =
  'polygon(10% 8%, 30% 6%, 52% 9%, 74% 6%, 91% 11%, 93% 31%, 90% 52%, 92% 73%, 88% 90%, 69% 93%, 48% 90%, 27% 93%, 10% 88%, 8% 69%, 11% 48%, 8% 27%)'

// Smooth, rounded organic undulations (0.91–1.05) so the crumpled paper ball
// reads as softly wadded paper with subtle dents rather than a spiky star.
const PAPER_WAD1_RADII = [
  1.04, 1.01, 0.96, 0.93, 0.98, 1.05, 1.02, 0.94,
  0.92, 0.97, 1.04, 1.02, 0.95, 0.91, 0.96, 1.02
] as const

const PAPER_WAD2_RADII = [
  1.05, 1.0, 0.93, 0.95, 1.03, 1.04, 0.96, 0.91,
  0.95, 1.03, 1.05, 0.98, 0.92, 0.94, 1.02, 1.04
] as const

function buildPaperBallPolygon(
  width: number,
  height: number,
  baseRadiusPx: number,
  radii: readonly number[],
  angleShiftDeg: number
): string {
  const safeW = Math.max(width, 1)
  const safeH = Math.max(height, 1)
  const startAngleDeg = -135 + angleShiftDeg
  const stepDeg = 360 / radii.length
  const points = radii.map((factor, index) => {
    const rad = ((startAngleDeg + index * stepDeg) * Math.PI) / 180
    const r = baseRadiusPx * factor
    const xPct = Math.max(0, Math.min(100, 50 + (Math.cos(rad) * r * 100) / safeW))
    const yPct = Math.max(0, Math.min(100, 50 + (Math.sin(rad) * r * 100) / safeH))
    return `${xPct.toFixed(1)}% ${yPct.toFixed(1)}%`
  })
  return `polygon(${points.join(', ')})`
}

function PaperCrumpleCreaseOverlay({
  creaseRef
}: {
  creaseRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  return (
    <Box
      ref={creaseRef}
      aria-hidden
      sx={{
        position: 'absolute',
        inset: 0,
        zIndex: 20,
        pointerEvents: 'none',
        opacity: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background:
          'radial-gradient(circle at 38% 34%, rgba(255,255,255,0.22) 0%, rgba(255,255,255,0.04) 48%, rgba(0,0,0,0.14) 100%)'
      }}
    >
      <Box
        component="svg"
        viewBox="0 0 200 200"
        sx={(muiTheme) => {
          const dark = muiTheme.palette.mode === 'dark'
          return {
            width: '100%',
            aspectRatio: '1 / 1',
            flexShrink: 0,
            '& .crease-light': {
              fill: dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.45)'
            },
            '& .crease-shadow': {
              fill: dark ? 'rgba(0, 0, 0, 0.28)' : 'rgba(24, 38, 52, 0.14)'
            },
            '& .crease-line': {
              fill: 'none',
              stroke: dark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(24, 38, 52, 0.22)',
              strokeWidth: 1.2,
              strokeLinecap: 'round',
              strokeLinejoin: 'round'
            },
            '& .crease-ridge': {
              fill: 'none',
              stroke: dark ? 'rgba(255, 255, 255, 0.34)' : 'rgba(255, 255, 255, 0.72)',
              strokeWidth: 1.1,
              strokeLinecap: 'round'
            }
          }
        }}
      >
        {/* A few broad, soft paper planes for gentle volume without busy facets */}
        <polygon className="crease-light" points="20,42 108,18 118,96 36,108" />
        <polygon className="crease-shadow" points="118,96 184,78 172,164 94,180" />
        <polygon className="crease-shadow" points="20,42 36,108 58,176 14,126" />
        {/* Minimal organic paper fold lines */}
        <path
          className="crease-line"
          d="M36,108 L118,96 L178,80 M108,22 L118,96 L96,176"
        />
        <path className="crease-ridge" d="M38,105 L116,93 M106,26 L116,94" />
      </Box>
    </Box>
  )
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
 * Plays a crumpled-paper-ball recycle animation when collapsing the left
 * sidebar: folds and gathers the sheet into a rounded, softly creased paper wad
 * with gentle 3D tilt, then tosses and spins it along a smooth parabolic arc
 * into its Activity Bar button.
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
  creaseRef: React.RefObject<HTMLDivElement | null>
} {
  const shellRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const creaseRef = useRef<HTMLDivElement | null>(null)
  const prevOpenRef = useRef(isSidebarOpen)
  const recycleAnimRef = useRef<Animation | null>(null)
  const creaseAnimRef = useRef<Animation | null>(null)
  const bumpTimerRef = useRef<number | null>(null)

  const clearRecycle = useCallback((): void => {
    if (bumpTimerRef.current !== null) {
      window.clearTimeout(bumpTimerRef.current)
      bumpTimerRef.current = null
    }
    if (recycleAnimRef.current) {
      recycleAnimRef.current.cancel()
      recycleAnimRef.current = null
    }
    if (creaseAnimRef.current) {
      creaseAnimRef.current.cancel()
      creaseAnimRef.current = null
    }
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
    const creaseEl = creaseRef.current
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

    const wad1Radius = Math.min(panelRect.width * 0.44, panelRect.height * 0.21)
    const wad2Radius = Math.min(panelRect.width * 0.36, panelRect.height * 0.165)
    const wadPoly1 = buildPaperBallPolygon(
      panelRect.width,
      panelRect.height,
      wad1Radius,
      PAPER_WAD1_RADII,
      0
    )
    const wadPoly2 = buildPaperBallPolygon(
      panelRect.width,
      panelRect.height,
      wad2Radius,
      PAPER_WAD2_RADII,
      12
    )

    // Single continuous motion curve with linear segment interpolation between
    // pre-sampled arc stops so velocity never brakes or pauses mid-flight.
    // Avoid animating `filter: drop-shadow(...)` over a `backdrop-filter: blur`
    // subtree, which forces expensive per-frame rasterization in Chromium.
    const animation = panelEl.animate(
      [
        {
          offset: 0,
          transform:
            'perspective(720px) translate3d(0, 0, 0) scale(1, 1) rotateX(0deg) rotateY(0deg) rotateZ(0deg)',
          clipPath: PAPER_FLAT_POLYGON,
          opacity: 1
        },
        {
          offset: 0.24,
          transform: `perspective(720px) translate3d(${(deltaX * 0.08).toFixed(1)}px, ${(deltaY * 0.1 - 12).toFixed(1)}px, 0) scale(0.82, 0.80) rotateX(6deg) rotateY(-8deg) rotateZ(-14deg)`,
          clipPath: PAPER_FOLD1_POLYGON,
          opacity: 1
        },
        {
          offset: 0.5,
          transform: `perspective(720px) translate3d(${(deltaX * 0.36).toFixed(1)}px, ${(deltaY * 0.34 - 34).toFixed(1)}px, 0) scale(0.50, 0.49) rotateX(-4deg) rotateY(6deg) rotateZ(-74deg)`,
          clipPath: wadPoly1,
          opacity: 0.98
        },
        {
          offset: 0.78,
          transform: `perspective(720px) translate3d(${(deltaX * 0.78).toFixed(1)}px, ${(deltaY * 0.76 - 14).toFixed(1)}px, 0) scale(0.22, 0.22) rotateX(0deg) rotateY(0deg) rotateZ(-148deg)`,
          clipPath: wadPoly2,
          opacity: 0.86
        },
        {
          offset: 1,
          transform: `perspective(720px) translate3d(${deltaX.toFixed(1)}px, ${deltaY.toFixed(1)}px, 0) scale(0.04, 0.04) rotateX(0deg) rotateY(0deg) rotateZ(-196deg)`,
          clipPath: wadPoly2,
          opacity: 0
        }
      ],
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
      animation.cancel()
      shellEl.style.overflow = ''
      shellEl.style.zIndex = ''
    }
    animation.oncancel = () => {
      if (recycleAnimRef.current === animation) recycleAnimRef.current = null
    }

    if (creaseEl && typeof creaseEl.animate === 'function') {
      const creaseAnim = creaseEl.animate(
        [
          { offset: 0, opacity: 0 },
          { offset: 0.24, opacity: 0.42 },
          { offset: 0.5, opacity: 0.64 },
          { offset: 0.78, opacity: 0.52 },
          { offset: 1, opacity: 0 }
        ],
        {
          duration: SIDEBAR_RECYCLE_MS,
          easing: 'linear',
          fill: 'forwards'
        }
      )
      creaseAnimRef.current = creaseAnim
      creaseAnim.onfinish = () => {
        if (creaseAnimRef.current !== creaseAnim) return
        creaseAnimRef.current = null
        creaseAnim.cancel()
      }
      creaseAnim.oncancel = () => {
        if (creaseAnimRef.current === creaseAnim) creaseAnimRef.current = null
      }
    }

    if (targetButton && typeof targetButton.animate === 'function') {
      bumpTimerRef.current = window.setTimeout(() => {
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
      }, Math.round(SIDEBAR_RECYCLE_MS * SIDEBAR_RECYCLE_BUMP_DELAY_RATIO))
    }
  }, [clearRecycle, isSidebarOpen, workspaceSidebarMode])

  useEffect(() => clearRecycle, [clearRecycle])

  return { shellRef, panelRef, creaseRef }
}

export type AppWorkspaceSidebarProps = {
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

export default function AppWorkspaceSidebar({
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
  const { shellRef, panelRef, creaseRef } = useSidebarRecycleCollapse({
    isSidebarOpen,
    workspaceSidebarMode
  })
  const sidebarMotionDuration = isSidebarOpen ? MOTION_PANEL_OPEN_MS : MOTION_PANEL_CLOSE_MS
  const sidebarMotionEasing = isSidebarOpen ? MOTION_EASE_OUT : MOTION_EASE_EXIT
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
              <Tooltip title={navigationCopy.recentConversations} enterDelay={400}>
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
          bgcolor: (muiTheme) =>
            muiTheme.palette.mode === 'dark' ? muiTheme.palette.background.default : '#FFFFFF',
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
            <Suspense fallback={null}>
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
            </Suspense>
          )}
        </Box>
      </Box>
    ) : mode === 'runtime' ? (
      <Suspense fallback={null}>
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
      </Suspense>
    ) : mode === 'plugins' ? (
      <Suspense fallback={null}>
        <PhiPluginSidebar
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
      </Suspense>
    ) : mode === 'skills' ? (
      <Suspense fallback={null}>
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
      </Suspense>
    ) : mode === 'mcp' ? (
      <Suspense fallback={null}>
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
      </Suspense>
    ) : mode === 'wrappers' ? (
      <Suspense fallback={null}>
        <WrapperSidebar
          visible={visible}
          catalog={wrapperCatalog}
          selectedId={selectedWrapperId}
          isLoading={isLoadingWrappers}
          onSelect={onOpenWrapper}
          onRefresh={onRefreshWrappers}
          busyPackageId={busyWrapperPackageId}
          onSetPackageEnabled={onSetWrapperPackageEnabled}
          onNotify={onNotify}
          requestTrustedOverlay={requestTrustedOverlay}
          cancelTrustedOverlay={cancelTrustedOverlay}
        />
      </Suspense>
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
        sx={{
          width: isSidebarOpen ? sidebarWidth : 0,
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
          sx={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: sidebarWidth,
            height: '100%',
            zIndex: 8,
            overflow: 'hidden',
            contain: 'layout style',
            transformOrigin: 'center center',
            opacity: isSidebarOpen ? 1 : 0,
            backgroundColor: (muiTheme) =>
              translucentHome
                ? alpha(
                    muiTheme.palette.background.paper,
                    muiTheme.palette.mode === 'dark' ? 0.34 : 0.38
                  )
                : muiTheme.palette.mode === 'dark'
                  ? muiTheme.palette.background.default
                  : '#FFFFFF',
            backdropFilter: translucentHome ? 'blur(24px) saturate(165%)' : 'none',
            '& .app-sidebar-surface': translucentHome
              ? { backgroundColor: 'transparent !important' }
              : undefined,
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
          }}
        >
          <RetainedCatalogSidebars
            mode={workspaceSidebarMode}
            open={retainedSidebarOpen}
            scopeKey={activeCwd}
            renderPanel={sidebarContent}
          />
          {!isSidebarOpen && retainedSidebarOpen ? (
            <PaperCrumpleCreaseOverlay creaseRef={creaseRef} />
          ) : null}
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
              : muiTheme.palette.mode === 'dark'
                ? 'rgba(241, 246, 246, 0.18)'
                : 'rgba(15, 42, 48, 0.18)',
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
}
