import { navigationCopy } from './lib/navigationCopy'
import { useUiLanguage } from './lib/i18n'
import type { FileTreeActions } from './features/file-preview/lib/fileTreeActions'
import type { FileDownloadState } from './features/file-preview/lib/filePreviewState'
import {
  memo,
  Suspense,
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  type SetStateAction
} from 'react'
import type { ProjectExpansionOverrides } from './lib/projectSidebar'
import type { ProjectSidebarScrollTarget } from './lib/app-shell/useWorkspaceSidebar'
import { Box, Typography } from '@mui/material'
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
import type { AppView } from './App'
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

export type AppWorkspaceSidebarProps = {
  isSidebarOpen: boolean
  compactHoverPreview?: boolean
  onPreviewInteractionChange?: (active: boolean) => void
  onPreviewDialogChange?: (active: boolean) => void
  onPreviewNavigate?: () => void
  sidebarWidth: number
  activeView: AppView
  activeChatView: ReactNode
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

export type WorkspaceSidebarDataProps = Omit<
  AppWorkspaceSidebarProps,
  | 'isSidebarOpen'
  | 'sidebarWidth'
  | 'onStartSidebarResize'
  | 'activeView'
  | 'activeChatView'
  | 'workspaceSidebarMode'
  | 'compactHoverPreview'
  | 'onPreviewInteractionChange'
  | 'onPreviewDialogChange'
  | 'onPreviewNavigate'
>

function AppWorkspaceSidebarImpl({
  isSidebarOpen,
  compactHoverPreview = false,
  onPreviewInteractionChange,
  onPreviewDialogChange,
  onPreviewNavigate,
  sidebarWidth,
  activeView,
  activeChatView,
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
  if (!isSidebarOpen && compactHoverPreview) return null

  const navigate = (action: () => void | Promise<void>): void => {
    const pending = action()
    onPreviewNavigate?.()
    if (pending && onPreviewNavigate) void pending.then(onPreviewNavigate, onPreviewNavigate)
  }

  const sidebarContent = (
    mode: WorkspaceSidebarMode = workspaceSidebarMode,
    visible = true
  ): ReactNode =>
    !compactHoverPreview && activeView === 'analysis' && mode === 'conversations' ? (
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
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexShrink: 0 }}>
              <Box
                component="span"
                data-phi-analysis-session-scope-label={
                  activeWorkspaceIsProject ? 'project' : 'ordinary'
                }
                title={activeWorkspaceScopeLabel}
                sx={{
                  flexShrink: 0,
                  maxWidth: 132,
                  minWidth: 52,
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
                onOpenFile={(path) => navigate(() => onOpenWorkspaceFile(path))}
                onSelectDirectory={onSelectWorkspaceDirectory}
                onDropLocalPaths={onDropLocalPaths}
                onListDirectory={onListWorkspaceDirectory}
                fileActions={workspaceFileActions}
                downloadState={fileDownloadState}
                onCancelDownload={onCancelFileDownload}
                onInteractionOpenChange={
                  compactHoverPreview ? onPreviewInteractionChange : undefined
                }
                onDialogOpenChange={compactHoverPreview ? onPreviewDialogChange : undefined}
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
          onOpenNotebook={(path) => navigate(() => onOpenRuntimeNotebook(path))}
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
          onSelectPlugin={(plugin) => navigate(() => onOpenPhiPlugin(plugin))}
          onOpenCatalog={() => navigate(onOpenPhiPluginCatalog)}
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
          onSelectSkill={(skill) => navigate(() => onOpenSkill(skill))}
          onOpenCatalog={() => navigate(onOpenSkillCatalog)}
        />
      </Suspense>
    ) : mode === 'mcp' ? (
      <Suspense fallback={null}>
        <McpSidebar
          visible={visible}
          servers={mcpServers}
          activeServerId={activeMcpServerId}
          onSelectServer={(server) => navigate(() => onOpenMcpServer(server))}
          onRefreshServers={onRefreshMcpServers}
          onRegisterConnectorDialogCloser={onRegisterMcpConnectorDialogCloser}
          onOpenConnectorJob={onOpenLocalConnectorJobs}
          requestTrustedOverlay={requestTrustedOverlay}
          cancelTrustedOverlay={cancelTrustedOverlay}
          onPreviewInteractionChange={onPreviewDialogChange ?? onPreviewInteractionChange}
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
          onSelect={(entry) => navigate(() => onOpenWrapper(entry))}
          onRefresh={onRefreshWrappers}
          busyPackageId={busyWrapperPackageId}
          onSetPackageEnabled={onSetWrapperPackageEnabled}
          onNotify={onNotify}
          requestTrustedOverlay={requestTrustedOverlay}
          cancelTrustedOverlay={cancelTrustedOverlay}
          onPreviewInteractionChange={onPreviewDialogChange ?? onPreviewInteractionChange}
        />
      </Suspense>
    ) : (
      <SessionSidebar
        mode={mode}
        hideWindowDragSpacer={compactHoverPreview}
        compactHoverPreview={compactHoverPreview}
        onPreviewInteractionChange={onPreviewInteractionChange}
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
        scrollToProjectTarget={compactHoverPreview ? null : scrollToProjectTarget}
        onProjectScrolled={onProjectScrolled}
        onNewChat={() => {
          navigate(onNewChat)
        }}
        onNewProject={() => navigate(() => setIsNewProjectDialogOpen(true))}
        onSelectSession={(path) => {
          navigate(() => onSelectSession(path))
        }}
        onRenameSession={(path, name) => onRenameSession(path, name)}
        onDeleteSession={(path, confirmed) => {
          void onDeleteSession(path, confirmed)
        }}
        onExportSession={(session) => navigate(() => onExportSession(session))}
        onStartProjectChat={(project) => {
          navigate(() => onStartProjectChat(project))
        }}
        onDeleteProject={(project) => {
          void onDeleteProjectEntry(project)
        }}
        onReorderProjects={onReorderProjects}
        onRefreshProjects={onRefreshProjects}
        onFetchProjectSessions={onFetchProjectSessions}
        getSessionRuntimeState={getSessionRuntimeState}
      />
    )

  if (compactHoverPreview) {
    const sessionsPreview =
      workspaceSidebarMode === 'conversations' || workspaceSidebarMode === 'projects'
    return (
      <Box
        data-phi-sidebar-content-preview={workspaceSidebarMode}
        sx={{
          height: sessionsPreview ? 'auto' : 'min(420px, calc(100vh - 96px))',
          maxHeight: 'min(420px, calc(100vh - 96px))',
          minHeight: 0,
          overflow: 'hidden',
          pt: sessionsPreview ? 0 : 1,
          '& .app-sidebar-surface': {
            pt: 0,
            ...(sessionsPreview ? {} : { minHeight: 0, flex: '1 1 auto' })
          }
        }}
      >
        {sidebarContent()}
      </Box>
    )
  }

  return (
    <>
      <Box
        className="app-sidebar-shell"
        sx={{
          display: isSidebarOpen ? 'block' : 'none',
          width: sidebarWidth,
          maxWidth: sidebarWidth,
          minWidth: 0,
          height: '100%',
          overflow: 'hidden',
          flexShrink: 0,
          position: 'relative',
          zIndex: 1,
          backgroundColor: (muiTheme) =>
            muiTheme.palette.mode === 'dark' ? muiTheme.palette.background.default : '#FFFFFF',
          '& > *': {
            position: 'relative',
            zIndex: 8
          }
        }}
      >
        <RetainedCatalogSidebars
          mode={workspaceSidebarMode}
          open={isSidebarOpen}
          scopeKey={activeCwd}
          renderPanel={sidebarContent}
        />
      </Box>

      <Box
        role="separator"
        aria-orientation="vertical"
        aria-label={navigationCopy.resizeSidebar}
        onMouseDown={onStartSidebarResize}
        sx={{
          display: isSidebarOpen ? 'block' : 'none',
          width: '1px',
          flexShrink: 0,
          position: 'relative',
          cursor: 'col-resize',
          bgcolor: (muiTheme) =>
            muiTheme.palette.mode === 'dark'
              ? 'rgba(241, 246, 246, 0.18)'
              : 'rgba(15, 42, 48, 0.18)',
          zIndex: 5,
          WebkitAppRegion: 'no-drag',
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

const AppWorkspaceSidebar = memo(AppWorkspaceSidebarImpl)

export default AppWorkspaceSidebar
