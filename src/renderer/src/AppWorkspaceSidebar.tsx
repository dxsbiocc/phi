import { navigationCopy } from './lib/navigationCopy'
import { useUiLanguage } from './lib/i18n'
import type { FileTreeActions } from './features/file-preview/lib/fileTreeActions'
import type { FileDownloadState } from './features/file-preview/lib/filePreviewState'
import {
  Suspense,
  useCallback,
  useEffect,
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

function useRetainedSidebarOpen(isOpen: boolean): boolean {
  const [retainedOpen, setRetainedOpen] = useState(isOpen)
  useEffect(() => {
    if (isOpen) {
      const frame = window.requestAnimationFrame(() => setRetainedOpen(true))
      return () => window.cancelAnimationFrame(frame)
    }
    if (prefersReducedMotion()) {
      const frame = window.requestAnimationFrame(() => setRetainedOpen(false))
      return () => window.cancelAnimationFrame(frame)
    }
    const timer = window.setTimeout(() => setRetainedOpen(false), MOTION_PANEL_CLOSE_MS)
    return () => window.clearTimeout(timer)
  }, [isOpen])
  return isOpen || retainedOpen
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
        className="app-sidebar-shell"
        data-phi-sidebar-translucent={translucentHome ? 'true' : undefined}
        aria-hidden={!isSidebarOpen || undefined}
        inert={!isSidebarOpen}
        sx={{
          width: isSidebarOpen ? sidebarWidth : 0,
          maxWidth: isSidebarOpen ? sidebarWidth : 0,
          minWidth: 0,
          height: '100%',
          overflow: 'hidden',
          flexShrink: 0,
          position: 'relative',
          zIndex: translucentHome ? 3 : 1,
          opacity: isSidebarOpen ? 1 : 0,
          pointerEvents: isSidebarOpen ? 'auto' : 'none',
          backgroundColor: (muiTheme) =>
            translucentHome
              ? alpha(
                  muiTheme.palette.background.paper,
                  muiTheme.palette.mode === 'dark' ? 0.54 : 0.64
                )
              : muiTheme.palette.mode === 'dark'
                ? muiTheme.palette.background.default
                : '#FFFFFF',
          backdropFilter: translucentHome ? 'blur(20px) saturate(140%)' : 'none',
          '& .app-sidebar-surface': translucentHome
            ? { backgroundColor: 'transparent !important' }
            : undefined,
          transition: isSidebarResizing
            ? 'none'
            : `width ${sidebarMotionDuration}ms ${sidebarMotionEasing}, opacity ${isSidebarOpen ? 200 : 150}ms ease ${isSidebarOpen ? 35 : 0}ms, background-color 220ms ease`,
          '@media (prefers-reduced-motion: reduce)': {
            transition: 'none'
          }
        }}
      >
        <Box
          sx={{
            width: sidebarWidth,
            height: '100%',
            position: 'relative',
            zIndex: 8,
            transform: isSidebarOpen ? 'translate3d(0, 0, 0)' : 'translate3d(-14px, 0, 0)',
            transition: isSidebarResizing
              ? 'none'
              : `transform ${sidebarMotionDuration}ms ${sidebarMotionEasing}`,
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
