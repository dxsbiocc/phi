import { memo, useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { useMountOnFirstOpen } from './lib/useMountOnFirstOpen'
import { Snackbar } from '@mui/material'
import AppSnackbarCard, {
  type SnackbarNotice,
  type SnackbarSeverity
} from './components/AppSnackbarCard'
import { registerAppSnackbarHandler, showAppSnackbar } from './lib/appSnackbar'
import {
  dismissAppSnackbarNotice,
  publishAppSnackbarNotice,
  useAppSnackbarNotice
} from './lib/appSnackbarStore'
import type { SettingsCategory } from './components/SettingsDialog'
import type {
  CustomProviderConfigInput,
  SavedCustomProviderConfig
} from '../../shared/customProviderTypes'
import type { RemoteProjectCreateInput } from '../../shared/projectLocation'
import type { ManualCompactionTarget } from '../../shared/contextUsageTypes'
import type {
  FileOpenConversationLayout,
  GlobalSecurityPolicy
} from '../../shared/appSettingsTypes'
import type { ThemeMode } from './theme'
import type { ThemePaletteId } from './themePalettes'
import type { WorkspaceBackgroundStyle } from './useThemeMode'
import type {
  ActiveAuthPrompt,
  EnvironmentSnapshot,
  EnvironmentToolId,
  ModelOption,
  PhiAppSettingsPatch,
  PermissionMode,
  Project,
  ProviderAuthStatus,
  RendererApi,
  ThinkingLevel,
  ToolApprovalRequest
} from './types'
import { snackbarAutoHideDuration } from './lib/snackbarDuration'

import {
  preloadAddProviderDialog,
  PreloadedAddProviderDialog,
  PreloadedEnvironmentSummaryDialog,
  PreloadedNewProjectDialog,
  PreloadedOnboardingDialog,
  PreloadedSettingsDialog
} from './lib/app-shell/sidePanelPreload'

export type { SnackbarNotice, SnackbarSeverity } from './components/AppSnackbarCard'

const emptySnackbarNotice: SnackbarNotice = { id: 0, severity: 'info', message: '' }
const AppSnackbarHost = memo(function AppSnackbarHost({
  snackbarNoticeProp,
  onDismissSnackbar,
  hasModalOpen,
  isChatWorkspaceView,
  isSidebarOpen,
  activityBarWidth,
  sidebarWidth,
  macTitlebarHeight
}: {
  snackbarNoticeProp?: SnackbarNotice | null
  onDismissSnackbar?: () => void
  hasModalOpen: boolean
  isChatWorkspaceView: boolean
  isSidebarOpen: boolean
  activityBarWidth: number
  sidebarWidth: number
  macTitlebarHeight: number
}): React.JSX.Element {
  const storeNotice = useAppSnackbarNotice()
  const snackbarNotice = snackbarNoticeProp !== undefined ? snackbarNoticeProp : storeNotice
  const handleDismiss = onDismissSnackbar ?? dismissAppSnackbarNotice

  useLayoutEffect(() => registerAppSnackbarHandler(publishAppSnackbarNotice), [])

  return (
    <Snackbar
      key={snackbarNotice?.id}
      open={Boolean(snackbarNotice)}
      autoHideDuration={snackbarAutoHideDuration(snackbarNotice)}
      onClose={(_, reason) => {
        if (reason === 'clickaway') return
        handleDismiss()
      }}
      anchorOrigin={{ vertical: 'top', horizontal: 'center' }}
      sx={{
        zIndex: (theme) => Math.max(theme.zIndex.snackbar, theme.zIndex.modal + 100),
        top: hasModalOpen ? 24 : isChatWorkspaceView ? `${macTitlebarHeight + 12}px` : 16,
        left: hasModalOpen
          ? 0
          : isChatWorkspaceView
            ? `${activityBarWidth + (isSidebarOpen ? sidebarWidth + 1 : 0)}px`
            : 0,
        right: 0,
        transform: 'none',
        justifyContent: 'center',
        pointerEvents: 'none',
        '& .PhiSnackbar-card': {
          pointerEvents: 'auto'
        }
      }}
    >
      <AppSnackbarCard notice={snackbarNotice ?? emptySnackbarNotice} onClose={handleDismiss} />
    </Snackbar>
  )
})
export type AppDialogsProps = {
  rendererApi: RendererApi

  isSettingsOpen: boolean
  setIsSettingsOpen: (open: boolean) => void
  settingsCategory: SettingsCategory
  setSettingsCategory: (category: SettingsCategory) => void
  providerStatuses: ProviderAuthStatus[]
  providerHints: Record<string, string>
  personaMarkdown: string | null
  onSavePersonaMarkdown: (markdown: string) => Promise<void>
  onPersonaMarkdownChange?: (markdown: string) => void
  refreshAuthStatuses: () => Promise<void>
  openProviderDialog: (providerId?: string | null) => void
  logoutProvider: (providerId: string) => Promise<void>
  projects: Project[]
  availableModels: ModelOption[]
  pendingApproval: ToolApprovalRequest | null
  updatingPermissionProjectId: string | null
  onUpdateProjectPermissionMode: (projectId: string, permissionMode: PermissionMode) => void
  onUpdateProjectDefaults: (
    projectId: string,
    defaults: {
      defaultModel?: { providerId: string; modelId: string } | null
      defaultThinkingLevel?: ThinkingLevel | null
    }
  ) => void
  onProjectUpdated: (project: Project) => void
  onProjectsUpdated: (updated: readonly Project[]) => void
  onPromoteMemory?: (project: Project, prompt: string) => void
  onOpenApprovalSession: (path: string) => void
  onRespondToolApproval: (requestId: string, approved: boolean) => Promise<void>
  themeMode: ThemeMode
  setThemeMode: (mode: ThemeMode) => void
  themePalette: ThemePaletteId
  setThemePalette: (palette: ThemePaletteId) => void
  backgroundStyle: WorkspaceBackgroundStyle
  setBackgroundStyle: (style: WorkspaceBackgroundStyle) => void
  noProjectTaskFolder: string
  allowExternalFileRead: boolean
  preventSleepDuringRuns: boolean
  maxConcurrentRuns: number
  nextActionSuggestionsEnabled: boolean
  projectMemoryEnabled: boolean
  defaultProjectMemoryEnabled: boolean
  showCompatibleAgents: boolean
  fileOpenConversationLayout: FileOpenConversationLayout
  defaultProjectPermissionMode: PermissionMode
  globalSecurityPolicy: GlobalSecurityPolicy
  isSavingAppSettings: boolean
  onUpdateAppSettings: (patch: PhiAppSettingsPatch) => void
  onPickNoProjectTaskFolder: () => void
  autoCompactionTarget: ManualCompactionTarget
  autoCompactionDisabled: boolean
  contextCompacting: boolean
  compactDisabled: boolean
  onCompactContext: () => void
  updateCheckRequestId?: number
  environmentSnapshot: EnvironmentSnapshot | null
  isLoadingEnvironment: boolean
  isRedetectingEnvironment: boolean
  onRedetectEnvironment: () => Promise<void>
  onSetEnvironmentToolPath: (toolId: EnvironmentToolId, path: string | null) => Promise<void>
  showEnvironmentSummary: boolean
  onDismissEnvironmentSummary: () => Promise<void>
  showOnboarding: boolean
  onCompleteOnboarding: (description: string) => Promise<void>
  onSkipOnboarding: () => Promise<void>

  isProviderDialogOpen: boolean
  providerDialogProviderId: string | null
  selectedPrompts: ActiveAuthPrompt[]
  isBusy: boolean
  closeProviderDialog: () => void
  setProviderDialogProviderId: (providerId: string | null) => void
  submitProviderApiKey: (providerId: string, key: string) => Promise<void>
  saveCustomProvider: (input: CustomProviderConfigInput) => Promise<void>
  submitProviderOAuth: (providerId: string) => Promise<void>
  cancelProviderOAuth?: () => void
  onSubmitAuthPrompt: (requestId: string, value: string) => Promise<void>
  onUpdatePromptValue: (requestId: string, value: string) => void

  isNewProjectDialogOpen: boolean
  setIsNewProjectDialogOpen: (open: boolean) => void
  onCreateProject: (
    name: string,
    workingDirectory: string,
    permissionMode: PermissionMode,
    memoryEnabled?: boolean
  ) => Promise<void>
  onCreateRemoteProject: (input: RemoteProjectCreateInput) => Promise<void>

  snackbarNotice?: SnackbarNotice | null
  onShowSnackbar?: (message: string, severity?: SnackbarSeverity) => void
  onDismissSnackbar?: () => void
  isChatWorkspaceView: boolean
  isSidebarOpen: boolean
  activityBarWidth: number
  sidebarWidth: number
  macTitlebarHeight: number
}

const AppDialogs = memo(function AppDialogs({
  rendererApi,
  isSettingsOpen,
  setIsSettingsOpen,
  settingsCategory,
  setSettingsCategory,
  providerStatuses,
  providerHints,
  personaMarkdown,
  onSavePersonaMarkdown,
  onPersonaMarkdownChange,
  refreshAuthStatuses,
  openProviderDialog,
  logoutProvider,
  projects,
  availableModels,
  pendingApproval,
  updatingPermissionProjectId,
  onUpdateProjectPermissionMode,
  onUpdateProjectDefaults,
  onProjectUpdated,
  onProjectsUpdated,
  onPromoteMemory,
  onOpenApprovalSession,
  onRespondToolApproval,
  themeMode,
  setThemeMode,
  themePalette,
  setThemePalette,
  backgroundStyle,
  setBackgroundStyle,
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
  onPickNoProjectTaskFolder,
  autoCompactionTarget,
  autoCompactionDisabled,
  contextCompacting,
  compactDisabled,
  onCompactContext,
  updateCheckRequestId,
  environmentSnapshot,
  isLoadingEnvironment,
  isRedetectingEnvironment,
  onRedetectEnvironment,
  onSetEnvironmentToolPath,
  showEnvironmentSummary,
  onDismissEnvironmentSummary,
  showOnboarding,
  onCompleteOnboarding,
  onSkipOnboarding,
  isProviderDialogOpen,
  providerDialogProviderId,
  selectedPrompts,
  isBusy,
  closeProviderDialog,
  setProviderDialogProviderId,
  submitProviderApiKey,
  saveCustomProvider,
  submitProviderOAuth,
  cancelProviderOAuth,
  onSubmitAuthPrompt,
  onUpdatePromptValue,
  isNewProjectDialogOpen,
  setIsNewProjectDialogOpen,
  onCreateProject,
  onCreateRemoteProject,
  snackbarNotice,
  onDismissSnackbar,
  isChatWorkspaceView,
  isSidebarOpen,
  activityBarWidth,
  sidebarWidth,
  macTitlebarHeight
}: AppDialogsProps): React.JSX.Element {
  const [returnToNewProject, setReturnToNewProject] = useState(false)
  const [editingCustomProvider, setEditingCustomProvider] =
    useState<SavedCustomProviderConfig | null>(null)
  const settingsMounted = useMountOnFirstOpen(isSettingsOpen, {
    warmAfterIdleMs: 1350,
    surfaceId: 'settings'
  })
  const envSummaryMounted = useMountOnFirstOpen(showEnvironmentSummary)
  const onboardingMounted = useMountOnFirstOpen(showOnboarding)
  const providerMounted = useMountOnFirstOpen(isProviderDialogOpen, {
    surfaceId: 'add-provider'
  })
  const newProjectMounted = useMountOnFirstOpen(isNewProjectDialogOpen, {
    warmAfterIdleMs: 1900,
    surfaceId: 'new-project'
  })

  useEffect(() => {
    if (isSettingsOpen && settingsCategory === 'providers') {
      preloadAddProviderDialog()
    }
  }, [isSettingsOpen, settingsCategory])

  const handleSettingsNotify = useCallback((severity: SnackbarSeverity, message: string) => {
    showAppSnackbar(message, severity)
  }, [])
  const handleCloseSettings = useCallback(() => {
    setIsSettingsOpen(false)
    if (returnToNewProject) {
      setReturnToNewProject(false)
      setIsNewProjectDialogOpen(true)
    }
  }, [returnToNewProject, setIsNewProjectDialogOpen, setIsSettingsOpen])
  const handleOpenAddProvider = useCallback(() => {
    setEditingCustomProvider(null)
    openProviderDialog(null)
  }, [openProviderDialog])
  const handleReloginProvider = useCallback(
    (providerId: string) => {
      setEditingCustomProvider(null)
      openProviderDialog(providerId)
    },
    [openProviderDialog]
  )
  const handleEditCustomProvider = useCallback(
    (config: SavedCustomProviderConfig) => {
      setEditingCustomProvider(config)
      openProviderDialog(null)
    },
    [openProviderDialog]
  )
  const handleCloseNewProject = useCallback(() => {
    setIsNewProjectDialogOpen(false)
  }, [setIsNewProjectDialogOpen])
  const handlePickNewProjectDirectory = useCallback(
    () => rendererApi.pickProjectDirectory(),
    [rendererApi]
  )
  const handleOpenRemoteSettingsFromNewProject = useCallback(() => {
    setReturnToNewProject(true)
    setIsNewProjectDialogOpen(false)
    setSettingsCategory('remote')
    setIsSettingsOpen(true)
  }, [setIsNewProjectDialogOpen, setIsSettingsOpen, setSettingsCategory])
  const handleCloseEnvironmentSummary = useCallback(() => {
    void onDismissEnvironmentSummary()
  }, [onDismissEnvironmentSummary])
  const handleOpenEnvironmentSettings = useCallback(() => {
    void onDismissEnvironmentSummary()
    setSettingsCategory('environment')
    setIsSettingsOpen(true)
  }, [onDismissEnvironmentSummary, setIsSettingsOpen, setSettingsCategory])
  const handleCloseProviderDialog = useCallback(() => {
    setEditingCustomProvider(null)
    closeProviderDialog()
  }, [closeProviderDialog])
  const handleSelectProvider = useCallback(
    (provider: { providerId: string }) => {
      setProviderDialogProviderId(provider.providerId)
    },
    [setProviderDialogProviderId]
  )
  const handleBackToProviderList = useCallback(() => {
    setProviderDialogProviderId(null)
  }, [setProviderDialogProviderId])

  return (
    <>
      {settingsMounted ? (
        <PreloadedSettingsDialog
          open={isSettingsOpen}
          onClose={handleCloseSettings}
          category={settingsCategory}
          onCategoryChange={setSettingsCategory}
          providers={providerStatuses}
          personaMarkdown={personaMarkdown}
          onSavePersonaMarkdown={onSavePersonaMarkdown}
          onPersonaMarkdownChange={onPersonaMarkdownChange}
          onRefresh={refreshAuthStatuses}
          onOpenAddProvider={handleOpenAddProvider}
          onReloginProvider={handleReloginProvider}
          onEditCustomProvider={handleEditCustomProvider}
          onLogout={logoutProvider}
          projects={projects}
          models={availableModels}
          pendingApproval={pendingApproval}
          updatingProjectId={updatingPermissionProjectId}
          onUpdateProjectPermissionMode={onUpdateProjectPermissionMode}
          onUpdateProjectDefaults={onUpdateProjectDefaults}
          onProjectUpdated={onProjectUpdated}
          onProjectsUpdated={onProjectsUpdated}
          onPromoteMemory={onPromoteMemory}
          onOpenApprovalSession={onOpenApprovalSession}
          onRespondApproval={onRespondToolApproval}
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
          autoCompactionDisabled={autoCompactionDisabled}
          contextCompacting={contextCompacting}
          compactDisabled={compactDisabled}
          onCompactContext={onCompactContext}
          updateCheckRequestId={updateCheckRequestId}
          environmentSnapshot={environmentSnapshot}
          isLoadingEnvironment={isLoadingEnvironment}
          isRedetectingEnvironment={isRedetectingEnvironment}
          onRedetectEnvironment={onRedetectEnvironment}
          onSetEnvironmentToolPath={onSetEnvironmentToolPath}
          themeMode={themeMode}
          onSelectThemeMode={setThemeMode}
          themePalette={themePalette}
          onSelectThemePalette={setThemePalette}
          backgroundStyle={backgroundStyle}
          onSelectBackgroundStyle={setBackgroundStyle}
          onNotify={handleSettingsNotify}
        />
      ) : null}

      {envSummaryMounted ? (
        <PreloadedEnvironmentSummaryDialog
          open={showEnvironmentSummary}
          snapshot={environmentSnapshot}
          onClose={handleCloseEnvironmentSummary}
          onOpenSettings={handleOpenEnvironmentSettings}
        />
      ) : null}

      {onboardingMounted ? (
        <PreloadedOnboardingDialog
          open={showOnboarding}
          onComplete={onCompleteOnboarding}
          onSkip={onSkipOnboarding}
        />
      ) : null}

      {providerMounted ? (
        <PreloadedAddProviderDialog
          open={isProviderDialogOpen}
          providers={providerStatuses}
          initialProviderId={providerDialogProviderId}
          editingCustomProvider={editingCustomProvider}
          activePrompts={selectedPrompts}
          providerHint={providerDialogProviderId ? providerHints[providerDialogProviderId] : ''}
          isProcessing={isBusy}
          onClose={handleCloseProviderDialog}
          onSelectProvider={handleSelectProvider}
          onBackToList={handleBackToProviderList}
          onSubmitApiKey={submitProviderApiKey}
          onSaveCustomProvider={saveCustomProvider}
          onStartOAuth={submitProviderOAuth}
          onCancelOAuth={cancelProviderOAuth}
          onSubmitPrompt={onSubmitAuthPrompt}
          onUpdatePromptValue={onUpdatePromptValue}
        />
      ) : null}

      {newProjectMounted ? (
        <PreloadedNewProjectDialog
          open={isNewProjectDialogOpen}
          defaultPermissionMode={defaultProjectPermissionMode}
          defaultMemoryEnabled={defaultProjectMemoryEnabled}
          onClose={handleCloseNewProject}
          onPickDirectory={handlePickNewProjectDirectory}
          onCreate={onCreateProject}
          onCreateRemote={onCreateRemoteProject}
          onOpenRemoteSettings={handleOpenRemoteSettingsFromNewProject}
        />
      ) : null}

      <AppSnackbarHost
        snackbarNoticeProp={snackbarNotice}
        onDismissSnackbar={onDismissSnackbar}
        hasModalOpen={
          isSettingsOpen ||
          showEnvironmentSummary ||
          showOnboarding ||
          isProviderDialogOpen ||
          isNewProjectDialogOpen
        }
        isChatWorkspaceView={isChatWorkspaceView}
        isSidebarOpen={isSidebarOpen}
        activityBarWidth={activityBarWidth}
        sidebarWidth={sidebarWidth}
        macTitlebarHeight={macTitlebarHeight}
      />
    </>
  )
})

export default AppDialogs
