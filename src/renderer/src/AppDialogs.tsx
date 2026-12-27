import { lazy, memo, Suspense, useCallback, useState } from 'react'
import { Snackbar } from '@mui/material'
import AppSnackbarCard, {
  type SnackbarNotice,
  type SnackbarSeverity
} from './components/AppSnackbarCard'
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
import { dismissAppSnackbarNotice, useAppSnackbarNotice } from './lib/appSnackbarStore'
import { snackbarAutoHideDuration } from './lib/snackbarDuration'

const SettingsDialog = lazy(() => import('./components/SettingsDialog'))
const AddProviderDialog = lazy(() => import('./components/AddProviderDialog'))
const OnboardingDialog = lazy(() => import('./components/OnboardingDialog'))
const NewProjectDialog = lazy(() => import('./features/project/NewProjectPanel'))
const EnvironmentSummaryDialog = lazy(() =>
  import('./features/environment/components/EnvironmentSummaryDialog').then((module) => ({
    default: module.EnvironmentSummaryDialog
  }))
)

function useMountOnFirstOpen(open: boolean): boolean {
  const [mounted, setMounted] = useState(open)
  if (open && !mounted) setMounted(true)
  return mounted
}

export type { SnackbarNotice, SnackbarSeverity } from './components/AppSnackbarCard'

const emptySnackbarNotice: SnackbarNotice = { id: 0, severity: 'info', message: '' }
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
  cancelProviderOAuth: () => void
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
  onShowSnackbar: (message: string, severity?: SnackbarSeverity) => void
  onDismissSnackbar?: () => void
  isChatWorkspaceView: boolean
  isSidebarOpen: boolean
  activityBarWidth: number
  sidebarWidth: number
  macTitlebarHeight: number
}

function AppSnackbarHost({
  snackbarNoticeProp,
  onDismissSnackbar,
  hasModalOverlay,
  isChatWorkspaceView,
  isSidebarOpen,
  activityBarWidth,
  sidebarWidth,
  macTitlebarHeight
}: {
  snackbarNoticeProp?: SnackbarNotice | null
  onDismissSnackbar?: () => void
  hasModalOverlay: boolean
  isChatWorkspaceView: boolean
  isSidebarOpen: boolean
  activityBarWidth: number
  sidebarWidth: number
  macTitlebarHeight: number
}): React.JSX.Element {
  const storeNotice = useAppSnackbarNotice()
  const snackbarNotice = snackbarNoticeProp !== undefined ? snackbarNoticeProp : storeNotice
  const handleDismiss = onDismissSnackbar ?? dismissAppSnackbarNotice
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
        top: hasModalOverlay ? 24 : isChatWorkspaceView ? `${macTitlebarHeight + 12}px` : 16,
        left: hasModalOverlay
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
}

function AppDialogs({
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
  onShowSnackbar,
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
  const settingsMounted = useMountOnFirstOpen(isSettingsOpen)
  const envSummaryMounted = useMountOnFirstOpen(showEnvironmentSummary)
  const onboardingMounted = useMountOnFirstOpen(showOnboarding)
  const providerMounted = useMountOnFirstOpen(isProviderDialogOpen)
  const newProjectMounted = useMountOnFirstOpen(isNewProjectDialogOpen)
  const handleSettingsNotify = useCallback(
    (severity: SnackbarSeverity, message: string) => {
      onShowSnackbar(message, severity)
    },
    [onShowSnackbar]
  )

  return (
    <>
      {settingsMounted ? (
        <Suspense fallback={null}>
          <SettingsDialog
            open={isSettingsOpen}
            onClose={() => {
              setIsSettingsOpen(false)
              if (returnToNewProject) {
                setReturnToNewProject(false)
                setIsNewProjectDialogOpen(true)
              }
            }}
            category={settingsCategory}
            onCategoryChange={setSettingsCategory}
            providers={providerStatuses}
            personaMarkdown={personaMarkdown}
            onSavePersonaMarkdown={onSavePersonaMarkdown}
            onPersonaMarkdownChange={onPersonaMarkdownChange}
            onRefresh={refreshAuthStatuses}
            onOpenAddProvider={() => {
              setEditingCustomProvider(null)
              openProviderDialog(null)
            }}
            onEditCustomProvider={(config) => {
              setEditingCustomProvider(config)
              openProviderDialog(null)
            }}
            onLogout={logoutProvider}
            projects={projects}
            models={availableModels}
            pendingApproval={pendingApproval}
            updatingProjectId={updatingPermissionProjectId}
            onUpdateProjectPermissionMode={(projectId, permissionMode) => {
              void onUpdateProjectPermissionMode(projectId, permissionMode)
            }}
            onUpdateProjectDefaults={(projectId, defaults) => {
              void onUpdateProjectDefaults(projectId, defaults)
            }}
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
            onNotify={handleSettingsNotify}
          />
        </Suspense>
      ) : null}

      {envSummaryMounted ? (
        <Suspense fallback={null}>
          <EnvironmentSummaryDialog
            open={showEnvironmentSummary}
            snapshot={environmentSnapshot}
            onClose={() => {
              void onDismissEnvironmentSummary()
            }}
            onOpenSettings={() => {
              void onDismissEnvironmentSummary()
              setSettingsCategory('environment')
              setIsSettingsOpen(true)
            }}
          />
        </Suspense>
      ) : null}

      {onboardingMounted ? (
        <Suspense fallback={null}>
          <OnboardingDialog
            open={showOnboarding}
            onComplete={onCompleteOnboarding}
            onSkip={onSkipOnboarding}
          />
        </Suspense>
      ) : null}

      {providerMounted ? (
        <Suspense fallback={null}>
          <AddProviderDialog
            open={isProviderDialogOpen}
            providers={providerStatuses}
            initialProviderId={providerDialogProviderId}
            editingCustomProvider={editingCustomProvider}
            activePrompts={selectedPrompts}
            providerHint={providerDialogProviderId ? providerHints[providerDialogProviderId] : ''}
            isProcessing={isBusy}
            onClose={() => {
              setEditingCustomProvider(null)
              closeProviderDialog()
            }}
            onSelectProvider={(provider) => {
              setProviderDialogProviderId(provider.providerId)
            }}
            onBackToList={() => {
              setProviderDialogProviderId(null)
            }}
            onSubmitApiKey={submitProviderApiKey}
            onSaveCustomProvider={saveCustomProvider}
            onStartOAuth={submitProviderOAuth}
            onCancelOAuth={cancelProviderOAuth}
            onSubmitPrompt={onSubmitAuthPrompt}
            onUpdatePromptValue={onUpdatePromptValue}
          />
        </Suspense>
      ) : null}

      {newProjectMounted ? (
        <Suspense fallback={null}>
          <NewProjectDialog
            open={isNewProjectDialogOpen}
            defaultPermissionMode={defaultProjectPermissionMode}
            defaultMemoryEnabled={defaultProjectMemoryEnabled}
            onClose={() => setIsNewProjectDialogOpen(false)}
            onPickDirectory={() => rendererApi.pickProjectDirectory()}
            onCreate={onCreateProject}
            onCreateRemote={onCreateRemoteProject}
            onOpenRemoteSettings={() => {
              setReturnToNewProject(true)
              setIsNewProjectDialogOpen(false)
              setSettingsCategory('remote')
              setIsSettingsOpen(true)
            }}
          />
        </Suspense>
      ) : null}

      <AppSnackbarHost
        snackbarNoticeProp={snackbarNotice}
        onDismissSnackbar={onDismissSnackbar}
        hasModalOverlay={Boolean(
          isSettingsOpen ||
          showEnvironmentSummary ||
          showOnboarding ||
          isProviderDialogOpen ||
          isNewProjectDialogOpen
        )}
        isChatWorkspaceView={isChatWorkspaceView}
        isSidebarOpen={isSidebarOpen}
        activityBarWidth={activityBarWidth}
        sidebarWidth={sidebarWidth}
        macTitlebarHeight={macTitlebarHeight}
      />
    </>
  )
}

export default memo(AppDialogs)
