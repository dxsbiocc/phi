import type {
  ModelAvailabilityChange,
  ModelAvailabilitySnapshot
} from '../shared/modelAvailabilityTypes'
import type { CustomProviderConfigInput } from '../shared/customProviderTypes'
import type {
  GeneratePersonaDraftInput,
  PersonaPresetActionResult,
  PersonaPresetsState,
  SavePersonaPresetInput
} from '../shared/personaTypes'
// Imported (unlike the other ambient types in this file, which are
// hand-duplicated) — see the matching comment in preload/index.ts.
import type { WrapperCatalogEntry } from '../shared/wrapperCatalogTypes'
import type { RemoteJupyterStartJob } from '../shared/remoteJupyterJobTypes'
import type { NotebookAiGenerationJob } from '../shared/notebookAiJobTypes'
import type { AppUpdateCheck, AppUpdateDownloadState } from '../shared/appUpdateTypes'
import type { EnvSetupState } from '../shared/envSetupTypes'
import type {
  ProjectMemorySettings,
  ProjectMemoryBatchClearResult,
  ProjectMemorySnapshot,
  SaveEmpiricalMemoryInput
} from '../shared/projectMemoryTypes'
import type { BrowserRendererBridge } from '../shared/browserTypes'
import type { WebLinkPreview } from '../shared/webLinkPreviewTypes'
import type { TerminalRendererBridge } from '../shared/terminalTypes'
import type { WrapperCompositionCatalogItem } from '../shared/wrapperCompositionManifestTypes'
import type { WrapperModuleDetails } from '../shared/wrapperModuleDetailsTypes'
import type { RemoteHpcSettings } from '../shared/wrapperRemoteTypes'
import type {
  HostResourceStoreConfig,
  HostSharedResourceSnapshot,
  HostStorageProbeResult,
  ManagedResourceHostSummary
} from '../shared/sharedReferenceTypes'
import type {
  RemoteDoctorOptions,
  RemoteDoctorReport,
  RemoteNextflowInstallResult
} from '../shared/remoteDoctorTypes'
import type { SshHostAvailabilityRecord } from '../shared/sshHostAvailability'
import type {
  RemoteEnvironmentSettingInput,
  RemoteManagedEnvironmentRemoveResult,
  RemoteManagedEnvironmentSnapshot,
  RemoteManagedEnvironmentTrimCacheResult,
  RemoteToolDiscoveryResult,
  RemoteEnvironmentToolPaths
} from '../shared/remoteEnvironmentTypes'
import type {
  ProjectLocation,
  RemoteProjectConnectionChange,
  RemoteProjectConnectionRetryRequest,
  RemoteProjectConnectionState,
  RemoteProjectCreateInput,
  RemoteProjectReachability
} from '../shared/projectLocation'
import type { OpenSshHostInput } from '../shared/remoteHostProfile'
import type { SshBootstrapRendererBridge } from '../shared/sshBootstrapTypes'
import type { RemoteRuntimeRootWarningCode } from '../shared/remoteRuntimeRootTypes'
import type { RemoteMicromambaResult } from '../shared/remoteMicromambaTypes'
import type {
  PrepareRemoteProjectUploadInput,
  RemoteProjectUploadJob,
  StartRemoteProjectUploadOptions
} from '../shared/remoteProjectUploadTypes'
import type {
  RemoteRipgrepProgress,
  RemoteRipgrepResult,
  RemoteRipgrepStatusResult
} from '../shared/remoteRipgrepTypes'
import type {
  PromptAgentSummary as PreloadPromptAgentSummary,
  RemoteProjectAgentTrustRequest as PreloadRemoteProjectAgentTrustRequest
} from '../shared/promptAgentTypes'
import type { RemoteProjectMcpTrustRequest } from '../shared/remoteProjectMcpTypes'
import type {
  GithubSourcePreview,
  GithubSourceSummary,
  GithubSourceUpdateCheck
} from '../shared/githubSourceTypes'
import type {
  RemoteDirectoryCreateRequest,
  RemoteDirectoryCreateResult,
  RemoteDirectoryListRequest,
  RemoteDirectoryListing
} from '../shared/remoteDirectoryBrowser'
import type { PromptImageInput, StoredPromptImage } from '../shared/promptImageTypes'
import type { SessionExportResult } from '../shared/sessionExportTypes'
import type { SessionDeleteResult } from '../shared/sessionDeleteTypes'
import type {
  SessionHistoryCursor,
  SessionHistoryOptions,
  SessionHistoryPage,
  SessionHistoryPageRequest
} from '../shared/sessionHistoryTypes'
import type {
  BackgroundAgentJob,
  BackgroundShellJob,
  StartChatShellJobRequest
} from '../shared/backgroundJobTypes'
import type {
  OlderKernelProbeRequest,
  OlderKernelProbeResult,
  OlderKernelTakeoverRequest,
  OlderKernelTakeoverResult
} from '../shared/olderKernelWaitJobTypes'
import type { PlanRunRendererApi } from '../shared/planRunTypes'
import type { TeamPackRendererApi } from '../shared/teamPackTypes'
import type {
  SessionMode as PreloadSessionMode,
  WorkMode as PreloadWorkMode
} from '../shared/sessionMode'
import type {
  AutoCompactionSettingsPatch,
  CurrentAutoCompactionSettings,
  CurrentContextUsage,
  ManualCompactionOutcome,
  ManualCompactionTarget
} from '../shared/contextUsageTypes'
import type { WorkspaceDiffReference } from '../shared/workspaceChangeTypes'
import type {
  SearchIndexStatus,
  SearchSessionsRequest,
  SearchSessionsResponse,
  WorkspaceFileSearchRequest,
  WorkspaceFileSearchResponse
} from '../shared/searchTypes'
import type { HomeActivitySummary } from '../shared/homeActivityTypes'
import type {
  HomeWeatherCityCandidate,
  HomeWeatherQueryOptions,
  HomeWeatherSnapshot,
  HomeWeatherSystemLocationResult
} from '../shared/homeWeatherTypes'
import type {
  WrapperRetargetRequest,
  WrapperInputPathMapping,
  WrapperRun,
  WrapperRunPlan,
  WrapperSubmitConfirmation
} from '../shared/wrapperTypes'
import type { WorkspaceFileOperationsRendererApi } from '../shared/workspaceFileOperations'
import type {
  RemoteWorkspaceFileRequest,
  RemoteWorkspacePathProbeRequest,
  RemoteWorkspacePathStat
} from '../shared/remoteWorkspacePath'
import type {
  WrapperResultDirectoryRequest,
  WrapperResultDownloadProgress,
  WrapperResultDownloadResult,
  WrapperResultRange,
  WrapperResultRangeRequest,
  WrapperResultReadRequest,
  WrapperResultPreview
} from '../shared/wrapperResultTypes'
import type {
  AgentUserInteractionRequest,
  AgentUserInteractionResponse
} from '../shared/agentInteractionTypes'
import type { PhiAppSettings, PhiAppSettingsPatch } from '../shared/appSettingsTypes'
import type { MenuBarAction } from '../shared/menuBarTypes'
import type {
  SearxngEngineOption,
  WebSearchKeyStatus,
  WebSearchSettings,
  WebSearchSettingsPatch
} from '../shared/webSearchSettingsTypes'
import type {
  EnvironmentGetResult,
  ManagedEnvironmentCheckResult,
  ManagedEnvironmentCleanResult,
  ManagedEnvironmentEntry,
  ManagedEnvironmentRemoveOptions,
  ManagedEnvironmentRemoveResult,
  ManagedEnvironmentTrimCacheResult,
  EnvironmentSnapshot,
  EnvironmentStorageConfig,
  EnvironmentStorageConfigPatch,
  EnvironmentStorageProbeResult,
  EnvironmentToolId
} from '../shared/environmentTypes'
import type { EnvironmentBuild } from '../shared/environmentBuildTypes'
import type { PluginInstallJob } from '../shared/pluginInstallJobTypes'
import type {
  PhiPluginInstallPreview,
  PhiPluginListItem,
  PhiPluginMutationResult
} from '../shared/phiPluginTypes'
import type { PhiPluginCatalogDetailResult } from '../shared/phiPluginDetailTypes'
import type {
  PhiSkillCatalogDetail,
  PhiSkillGroupsPage,
  PhiSkillGroupsQuery,
  PhiSkillListPage,
  PhiSkillListQuery,
  PhiWebsiteCatalogResult,
  PhiWrapperCatalogDetail,
  PhiWrapperGroupsPage,
  PhiWrapperGroupsQuery,
  PhiWrapperToolsPage,
  PhiWrapperToolsQuery
} from '../shared/phiWebsiteCatalogTypes'
import type { VisualizationTemplateCatalog } from '../shared/visualizationTemplateTypes'
import type {
  KnownPackageRegistryView,
  OfflinePackageImportPreview,
  InstalledPackageView,
  PackageInstallPlanView,
  SkillPackageDetailView,
  WrapperPackageDetailView,
  WrapperRemovalPreview,
  WrapperRemovalView,
  PackageManagerType,
  PackageRegistryView,
  PackageUpdateView
} from '../shared/packageManagerTypes'
import type {
  EnablementItemKey,
  EnablementScope,
  EnablementSnapshot
} from '../shared/enablementTypes'
import type {
  HomeSkillImportCandidatesResult,
  HomeSkillImportResult,
  HomeSkillImportSelection
} from '../shared/homeSkillImportTypes'
import type {
  RemoteProjectSkillTrustRequest,
  SkillContent,
  SkillSummary
} from '../shared/skillTypes'
import type {
  FeaturedMcpConnector,
  LocalMcpConnectorRequest,
  LocalMcpRuntimeOption,
  McpConnectorSetupProgress,
  RemoteMcpConnectorOptions
} from '../shared/mcpConnectorCatalog'

type PreloadSessionSummary = {
  path: string
  id: string
  name?: string
  created: string
  modified: string
  messageCount: number
  firstMessage: string
  phiSessionId?: string
  legacyRemoteSession?: boolean
  status: 'idle' | 'running' | 'needs_approval' | 'needs_input' | 'failed' | 'completed_unread'
  unreadKind: 'completed' | 'failed' | 'approval' | 'input' | null
  lastRunOutcome?: 'completed' | 'failed' | 'interrupted' | 'stopped'
  currentRunId?: string
  currentRunStartedAt?: string
  lastActivityAt?: string
}

type PreloadPermissionMode = 'auto' | 'ask' | 'full'

type PreloadPromptTarget = {
  path: string | null
  phiSessionId?: string
  cwd: string
  sessionGeneration: number
  suppressUserMessageEvent?: boolean
  retryUserMessageId?: string
  followUp?: boolean
  images?: PromptImageInput[]
}

type PreloadPromptResult = { path: string | null; phiSessionId?: string; sessionGeneration: number }

/** Mirrors `ProjectRemoteConnection` (src/main/agent/projects.ts) — no secret material, see that type's doc comment. */
type PreloadProjectRemoteConnection = {
  id: string
  label: string
  hostProfileId: string
  hpc?: RemoteHpcSettings
  runtimeRoot?: string
  inputPathMapping?: WrapperInputPathMapping
}

type PreloadRemoteHostProfile = {
  id: string
  label: string
  hostAlias: string
  user?: string
  port?: number
  identityFile?: string
  source?: 'ssh-config'
  runtimeRoot?: string
  sharedEnvRoots?: string[]
  downloadMirrorPrefix?: string
  toolPaths?: RemoteEnvironmentToolPaths
}
type PreloadOpenSshHost = {
  alias: string
  hostname?: string
  user?: string
  port?: number
  identityFiles: string[]
}

type PreloadProject = {
  id: string
  name: string
  location: ProjectLocation
  workingDirectory: string
  permissionMode: PreloadPermissionMode
  pathAvailable?: boolean
  remoteReachability?: RemoteProjectReachability
  remoteConnection?: RemoteProjectConnectionState
  remoteHostAlias?: string
  gitStatus?: {
    branch: string
    dirty: boolean
  }
  defaultModel?: { providerId: string; modelId: string }
  defaultThinkingLevel?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  remoteConnections?: PreloadProjectRemoteConnection[]
  defaultRemoteConnectionId?: string
  remoteWorkspaceRoot?: string
  memory?: ProjectMemorySettings
  createdAt: string
}

type PreloadToolApprovalResponseOptions = {
  alwaysAllowInSession?: boolean
}

type PreloadToolApprovalRequest = {
  requestId: string
  agentRunId?: string
  sessionId?: string
  sessionPath?: string
  sessionGeneration?: number
  runId?: string
  cwd?: string
  projectName?: string
  toolName: string
  summary: string
  capabilityInstall?: {
    kind: 'plugin' | 'wrapper' | 'mcp' | 'skill' | 'external_skill'
    action: 'install' | 'enable'
  }
  policyReason?: string
  outsideProject?: {
    path: string
    directory?: string
    readOnly: boolean
  }
  browser?: {
    origin: string
    action: 'click' | 'typeText' | 'scroll' | 'keypress'
    consequence: 'read' | 'write' | 'irreversible'
    reason: 'external_origin' | 'form_submission' | 'irreversible'
  }
}

type PreloadMcpServerSummary = {
  id: string
  name: string
  title?: string
  connectorId?: string
  packageId?: string
  category?: string
  command?: string
  args?: string[]
  envKeys?: string[]
  url?: string
  transport?: string
  sourcePath?: string
  managed?: boolean
  userStdio?: boolean
  enabled?: boolean
  userDisabled?: boolean
  status: 'configured'
}

type PreloadFilePreview = {
  path: string
  name: string
  displayPath: string
  rootPath: string
  rootLabel: string
  kind: 'text' | 'html' | 'image' | 'pdf'
  mimeType: string
  bytes: number
  previewBytes: number
  truncated: boolean
  invalidUtf8?: boolean
} & (
  | {
      kind: 'text'
      mimeType: 'text/plain'
      content: string
      dataUrl?: never
    }
  | {
      kind: 'html'
      mimeType: 'text/html'
      content: string
      dataUrl?: never
    }
  | {
      kind: 'image'
      mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
      dataUrl: string
      content?: never
    }
  | {
      kind: 'pdf'
      mimeType: 'application/pdf'
      dataUrl: string
      content?: never
    }
)

type PreloadFileHoverPreview = {
  path: string
  name: string
  displayPath: string
  rootPath: string
  rootLabel: string
  bytes: number
  previewBytes: number
  truncated: boolean
} & (
  | {
      kind: 'text'
      mimeType: 'text/plain'
      content: string
      dataUrl?: never
      format?: never
      reason?: never
    }
  | {
      kind: 'spreadsheet'
      mimeType: 'text/csv' | 'text/tab-separated-values'
      format: 'csv' | 'tsv'
      content: string
      dataUrl?: never
      reason?: never
    }
  | {
      kind: 'image'
      mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
      dataUrl: string
      content?: never
      format?: never
      reason?: never
    }
  | {
      kind: 'metadata'
      mimeType: string
      reason: 'binary' | 'large_file' | 'pdf' | 'unsupported_media'
      content?: never
      dataUrl?: never
      format?: never
    }
)

type PreloadFileTreeEntry = {
  path: string
  name: string
  displayPath: string
  kind: 'directory' | 'file'
}

type PreloadLocalPathStat = {
  path: string
  kind: 'file' | 'directory' | 'missing'
}

type PreloadDirectoryListing = {
  path: string
  name: string
  displayPath: string
  rootPath: string
  rootLabel: string
  entries: PreloadFileTreeEntry[]
  truncated: boolean
}

type PreloadAnalysisNotebookSummary = {
  path: string
  relativePath: string
  name: string
  directory: string
  bytes: number
  modifiedAt: string
}

type PreloadAnalysisNotebookRegistry = {
  projectCwd: string | null
  projectName?: string
  notebooks: PreloadAnalysisNotebookSummary[]
  truncated: boolean
  initialized: boolean
  message?: string
}

type PreloadAnalysisProjectInitialization = {
  notebooksDir: string
  outputsDir: string
}

type PreloadAnalysisNotebookFile = {
  path: string
  relativePath: string
  name: string
  bytes: number
  modifiedAt: string
  savedRevision: string
  contentHash?: string
  document: Record<string, unknown>
}

type PreloadAnalysisNotebookDraftChange = {
  source: 'agent' | 'renderer'
  projectCwd: string
  path: string
  relativePath: string
  document: Record<string, unknown>
  savedRevision: string
  contentHash?: string
  changeKind?: 'synced' | 'inserted' | 'updated' | 'deleted' | 'executed' | 'saved'
  changedCellId?: string
  focusCellId?: string
}

type PreloadAnalysisNotebookFileChange =
  | {
      type: 'changed'
      projectCwd: string
      path: string
      relativePath: string
      file: PreloadAnalysisNotebookFile
    }
  | {
      type: 'deleted'
      projectCwd: string
      path: string
      relativePath: string
    }
  | {
      type: 'error'
      projectCwd: string
      path: string
      relativePath: string
      message: string
    }

type PreloadAnalysisNotebookCodeGenerationInput = {
  prompt: string
  language: string
  requestId?: string
  model?: {
    providerId: string
    modelId: string
  } | null
  afterCellId?: string | null
  references?: Array<{
    id: string
    kind: 'dataframe' | 'data_source' | 'variable' | 'cell_output'
    name: string
    detail?: string
    cellId?: string
    preview?: {
      source?: string
      code?: string
      output?: string
      value?: string
      shape?: string
      columns?: Array<{ name: string; type?: string }>
    }
  }>
}

type PreloadAnalysisNotebookGeneratedCell = {
  cellType: 'code' | 'markdown'
  source: string
  language?: string
}

type PreloadAnalysisNotebookCodeGenerationResult = {
  source: string
  language: string
  cells?: PreloadAnalysisNotebookGeneratedCell[]
}

type PreloadAnalysisNotebookCodeGenerationProgress = {
  requestId: string
  path: string
  relativePath: string
  source: string
  language: string
  cells: PreloadAnalysisNotebookGeneratedCell[]
}

type PreloadRemoteMicromambaRequest = {
  requestId: string
  hostProfileId: string
  runtimeRoot: string
  downloadMirrorPrefix?: string
  confirmedWarnings?: readonly RemoteRuntimeRootWarningCode[]
}

type PreloadRemoteMicromambaProgress = {
  requestId: string
  stage: 'probe' | 'download' | 'direct-download' | 'desktop-relay' | 'install'
  message: string
  transferredBytes?: number
  totalBytes?: number
}

type PreloadRemoteRipgrepRequest = {
  action: 'status' | 'install'
  requestId: string
  hostProfileId: string
  runtimeRoot: string
  confirmedWarnings?: readonly RemoteRuntimeRootWarningCode[]
  forceManaged?: boolean
}

type PreloadRemoteRipgrepProgress = RemoteRipgrepProgress & { requestId: string }

type PreloadSaveAnalysisNotebookInput = {
  path: string
  document: Record<string, unknown>
  expectedRevision?: string
  expectedHash?: string
}

type PreloadAnalysisKernelDiagnostics = {
  jupyterServer: {
    available: boolean
    command: 'jupyter'
    version?: string
    error?: string
  }
  kernels: Array<{
    name: string
    displayName: string
    language: 'python' | 'r' | 'other'
    rawLanguage: string
    resourceDir?: string
    executable?: string
  }>
  preferredKernelName?: string
  hasPythonKernel: boolean
  hasRKernel: boolean
  messages: string[]
}

type PreloadJupyterServerMessageCode =
  | 'starting'
  | 'stopped'
  | 'ready'
  | 'exited'
  | 'port_in_use'
  | 'abnormal_exit'
  | 'preparing_environment'
  | 'reconciling'
  | 'disconnected'

type PreloadJupyterServerMessageParams = {
  port?: number
  exitCode?: number
  signal?: string
}

type PreloadJupyterServerStatus = {
  projectCwd: string
  state:
    | 'stopped'
    | 'starting'
    | 'ready'
    | 'error'
    | 'exited'
    | 'preparing_environment'
    | 'allocating_ports'
    | 'starting_lease'
    | 'probing_through_tunnel'
    | 'stopping'
    | 'disconnected'
    | 'cleaning'
    | 'reconciling'
  runtimeKind?: 'local' | 'ssh'
  serverLabel?: string
  startedAt?: string
  exitedAt?: string
  pid?: number
  port?: number
  remotePort?: number
  hasEndpoint: boolean
  message?: string
  messageCode?: PreloadJupyterServerMessageCode
  messageParams?: PreloadJupyterServerMessageParams
  cleanupUnconfirmed?: boolean
  canAbandonCleanup?: boolean
  resources?: Record<string, unknown>
}

type PreloadAnalysisNotebookSessionStatus = {
  projectCwd: string
  notebookPath: string
  kernelName?: string
  kernelDisplayName?: string
  sessionId?: string
  state: 'missing' | 'idle' | 'busy' | 'restarting' | 'disconnected' | 'error'
  message?: string
  startedAt?: string
  updatedAt?: string
}

type PreloadAnalysisJupyterRuntimeStatus = {
  server: PreloadJupyterServerStatus
  notebooks: {
    activeSessionCount: number
    busySessionCount: number
    sessions: PreloadAnalysisNotebookSessionStatus[]
  }
}

type PreloadAnalysisCellExecutionResult = {
  cellId: string
  executionCount: number | null
  outputs: Record<string, unknown>[]
  state: 'idle' | 'error'
  startedAt: string
  completedAt: string
  document: Record<string, unknown>
  sessionStatus: PreloadAnalysisNotebookSessionStatus
}

type PreloadAnalysisNotebookCompletionInput = {
  path: string
  document: Record<string, unknown>
  cellId: string
  source: string
  cursorPosition: number
}

type PreloadAnalysisNotebookCompletionResult = {
  matches: string[]
  cursorStart: number
  cursorEnd: number
  metadata: Record<string, unknown>
  status: 'ok' | 'error'
  message?: string
}

type PreloadAnalysisNotebookFormatInput = {
  path: string
  document: Record<string, unknown>
  cellId: string
  source: string
  language?: string
  lineLength?: number
}

type PreloadAnalysisNotebookFormatResult = {
  source: string
  changed: boolean
  formatter: 'ruff' | 'black' | 'none'
  message?: string
}

type PreloadRendererApiBase = WorkspaceFileOperationsRendererApi & PlanRunRendererApi

declare global {
  interface Window {
    platform: NodeJS.Platform
    api: PreloadRendererApiBase & {
      browser: BrowserRendererBridge
      terminal: TerminalRendererBridge
      sshBootstrap: SshBootstrapRendererBridge
      teamPack: TeamPackRendererApi
      readyWindow: (background: string) => Promise<void>
      recordPerfSnapshot?: (snapshot: Record<string, unknown>) => Promise<{
        sessionLifecycles: number
        mountedSessions: number
        reapedIdleSessions: number
        activePromptRuns: number
        rssMb: number
        heapUsedMb: number
      } | null>
      closeWindow: () => Promise<void>
      minimizeWindow: () => Promise<void>
      toggleWindowFullscreen: () => Promise<void>
      getWindowFullscreen: () => Promise<boolean>
      onWindowFullscreenChanged: (cb: (fullscreen: boolean) => void) => () => void
      consumeMenuBarAction: () => Promise<MenuBarAction | null>
      onMenuBarAction: (cb: () => void) => () => void
      revealPath: (path: string) => Promise<void>
      openPath: (path: string) => Promise<void>
      getFileIcon: (path: string) => Promise<string | null>
      readResourceIcon: (key: string) => Promise<string | null>
      sharedResourcesListHosts: () => Promise<ManagedResourceHostSummary[]>
      sharedResourcesInspectHost: (
        hostProfileId: string,
        options?: { refresh?: boolean }
      ) => Promise<HostSharedResourceSnapshot>
      sharedResourcesProbeStorage: (hostProfileId: string) => Promise<HostStorageProbeResult>
      sharedResourcesSaveConfig: (
        hostProfileId: string,
        config: HostResourceStoreConfig
      ) => Promise<HostResourceStoreConfig>
      sharedResourcesDeleteAsset: (
        hostProfileId: string,
        kind: string,
        fingerprint: string
      ) => Promise<{ deleted: boolean }>
      getWebLinkPreview: (url: string) => Promise<WebLinkPreview>
      pickInputFiles: () => Promise<string[]>
      pickLocalUploadFiles: () => Promise<string[]>
      getPathForFile: (file: File) => string
      onInputFilesDropped: (
        cb: (
          paths: string[],
          target: { kind: 'chat-composer' | 'wrapper-input' | 'remote-file-tree'; path?: string }
        ) => void
      ) => () => void
      previewFile: (path: string) => Promise<PreloadFilePreview>
      previewRemoteWorkspaceFile: (
        request: RemoteWorkspaceFileRequest
      ) => Promise<PreloadFilePreview>
      hoverPreviewFile: (path: string) => Promise<PreloadFileHoverPreview>
      statLocalPaths: (cwd: string, paths: string[]) => Promise<PreloadLocalPathStat[]>
      statRemoteWorkspacePaths: (
        request: RemoteWorkspacePathProbeRequest
      ) => Promise<RemoteWorkspacePathStat[]>
      listDirectory: (path: string) => Promise<PreloadDirectoryListing>
      listRemoteWorkspaceDirectory: (
        request: RemoteWorkspaceFileRequest
      ) => Promise<PreloadDirectoryListing>
      listWrapperResultDirectory: (
        request: WrapperResultDirectoryRequest
      ) => Promise<PreloadDirectoryListing>
      previewWrapperResult: (request: WrapperResultReadRequest) => Promise<WrapperResultPreview>
      readWrapperResultRange: (request: WrapperResultRangeRequest) => Promise<WrapperResultRange>
      cancelWrapperResultRead: (requestId: string) => Promise<boolean>
      downloadWrapperResult: (
        request: WrapperResultReadRequest
      ) => Promise<WrapperResultDownloadResult>
      cancelWrapperResultDownload: (requestId: string) => Promise<boolean>
      onWrapperResultDownloadProgress: (
        cb: (progress: WrapperResultDownloadProgress) => void
      ) => () => void
      renderMoleculeSvg: (value: string, width: number, height: number) => Promise<string>
      sendPrompt: (
        text: string,
        target?: PreloadPromptTarget
      ) => Promise<PreloadPromptResult | null>
      readPromptImage: (ref: StoredPromptImage) => Promise<PromptImageInput>
      readWorkspaceDiff: (ref: WorkspaceDiffReference) => Promise<string>
      onAgentEvent: (cb: (event: Record<string, unknown>) => void) => () => void
      onAgentUserInteractionRequest: (
        cb: (event: AgentUserInteractionRequest) => void
      ) => () => void
      onAgentUserInteractionCancelled: (cb: (requestId?: string) => void) => () => void
      respondAgentUserInteraction: (
        requestId: string,
        response: AgentUserInteractionResponse,
        cancelled?: boolean
      ) => Promise<void>
      getAuthStatus: () => Promise<
        Array<{
          providerId: string
          name: string
          configured: boolean
          source?:
            | 'stored'
            | 'runtime'
            | 'environment'
            | 'fallback'
            | 'models_json_key'
            | 'models_json_command'
          label?: string
          authError?: string
          hasApiKey: boolean
          hasOAuth: boolean
          modelKinds?: Array<'chat' | 'decision'>
          hasConfigError: boolean
          statusText: string
        }>
      >
      refreshAuthStatus: () => Promise<
        Array<{
          providerId: string
          name: string
          configured: boolean
          source?:
            | 'stored'
            | 'runtime'
            | 'environment'
            | 'fallback'
            | 'models_json_key'
            | 'models_json_command'
          label?: string
          authError?: string
          hasApiKey: boolean
          hasOAuth: boolean
          modelKinds?: Array<'chat' | 'decision'>
          hasConfigError: boolean
          statusText: string
        }>
      >
      saveCustomProvider: (input: CustomProviderConfigInput) => Promise<
        Array<{
          providerId: string
          name: string
          configured: boolean
          source?:
            | 'stored'
            | 'runtime'
            | 'environment'
            | 'fallback'
            | 'models_json_key'
            | 'models_json_command'
          label?: string
          authError?: string
          hasApiKey: boolean
          hasOAuth: boolean
          modelKinds?: Array<'chat' | 'decision'>
          hasConfigError: boolean
          statusText: string
        }>
      >
      loginApiKey: (
        providerId: string,
        key: string
      ) => Promise<
        Array<{
          providerId: string
          name: string
          configured: boolean
          source?:
            | 'stored'
            | 'runtime'
            | 'environment'
            | 'fallback'
            | 'models_json_key'
            | 'models_json_command'
          label?: string
          authError?: string
          hasApiKey: boolean
          hasOAuth: boolean
          modelKinds?: Array<'chat' | 'decision'>
          hasConfigError: boolean
          statusText: string
        }>
      >
      loginOAuth: (
        providerId: string,
        attemptId: string
      ) => Promise<
        Array<{
          providerId: string
          name: string
          configured: boolean
          source?:
            | 'stored'
            | 'runtime'
            | 'environment'
            | 'fallback'
            | 'models_json_key'
            | 'models_json_command'
          label?: string
          authError?: string
          hasApiKey: boolean
          hasOAuth: boolean
          modelKinds?: Array<'chat' | 'decision'>
          hasConfigError: boolean
          statusText: string
        }>
      >
      cancelProviderOAuth: (attemptId: string) => Promise<void>
      logout: (providerId: string) => Promise<void>
      submitAuthInteraction: (requestId: string, value: string) => Promise<void>
      onAuthInteraction: (
        cb: (
          event:
            | {
                type: 'prompt'
                attemptId: string
                requestId: string
                providerId: string
                prompt: {
                  type: 'text' | 'secret' | 'select' | 'manual_code' | 'confirm'
                  message: string
                  placeholder?: string
                  options?: ReadonlyArray<{ id: string; label: string; description?: string }>
                }
              }
            | {
                type: 'notify'
                attemptId: string
                providerId: string
                event:
                  | {
                      type: 'info'
                      message: string
                      links?: ReadonlyArray<{ url: string; label?: string }>
                    }
                  | { type: 'auth_url'; url: string; instructions?: string }
                  | {
                      type: 'device_code'
                      userCode: string
                      verificationUri: string
                      intervalSeconds?: number
                      expiresInSeconds?: number
                    }
                  | { type: 'progress'; message: string }
              }
        ) => void
      ) => () => void
      onCredentialsChanged: (cb: () => void) => () => void
      getAppSettings: () => Promise<PhiAppSettings>
      getModelAvailability: () => Promise<ModelAvailabilitySnapshot>
      setModelEnabled: (change: ModelAvailabilityChange) => Promise<ModelAvailabilitySnapshot>
      checkForAppUpdates: () => Promise<AppUpdateCheck>
      getAppUpdateDownloadState: () => Promise<AppUpdateDownloadState>
      downloadAppUpdate: () => Promise<AppUpdateDownloadState>
      cancelAppUpdateDownload: () => Promise<AppUpdateDownloadState>
      installAppUpdate: () => Promise<void>
      onAppUpdateDownloadState: (cb: (state: AppUpdateDownloadState) => void) => () => void
      onEnvSetupProgress: (cb: (state: EnvSetupState) => void) => () => void
      openAppReleasesPage: (url?: string) => Promise<void>
      openWebUrl: (url: string) => Promise<void>
      updateAppSettings: (patch: PhiAppSettingsPatch) => Promise<PhiAppSettings>
      getWebSearchSettings: () => Promise<WebSearchSettings>
      updateWebSearchSettings: (patch: WebSearchSettingsPatch) => Promise<WebSearchSettings>
      listSearxngEngines: () => Promise<SearxngEngineOption[]>
      setWebSearchApiKey: (providerId: string, key: string) => Promise<WebSearchKeyStatus>
      clearWebSearchApiKey: (providerId: string) => Promise<WebSearchKeyStatus>
      getEnvironment: () => Promise<EnvironmentGetResult>
      redetectEnvironment: () => Promise<EnvironmentSnapshot>
      dismissEnvironmentSummary: () => Promise<EnvironmentSnapshot>
      setEnvironmentToolPath: (
        toolId: EnvironmentToolId,
        path: string | null
      ) => Promise<EnvironmentSnapshot>
      pickEnvironmentBinary: () => Promise<string | null>
      listManagedEnvironments: (
        projectCwd?: string,
        includeDynamic?: boolean
      ) => Promise<ManagedEnvironmentEntry[]>
      buildManagedEnvironment: (
        ref: string,
        projectCwd?: string,
        pluginId?: string
      ) => Promise<{ envId: string }>
      rebuildManagedEnvironment: (envId: string) => Promise<void>
      checkManagedEnvironment: (envId: string) => Promise<ManagedEnvironmentCheckResult>
      removeManagedEnvironment: (
        envId: string,
        options?: ManagedEnvironmentRemoveOptions
      ) => Promise<ManagedEnvironmentRemoveResult>
      cleanManagedEnvironments: () => Promise<ManagedEnvironmentCleanResult>
      trimManagedEnvironmentCache: () => Promise<ManagedEnvironmentTrimCacheResult>
      getEnvironmentStorageConfig: () => Promise<EnvironmentStorageConfig>
      saveEnvironmentStorageConfig: (
        patch: EnvironmentStorageConfigPatch
      ) => Promise<EnvironmentStorageConfig>
      probeEnvironmentStorage: () => Promise<EnvironmentStorageProbeResult>
      pickEnvironmentStorageDirectory: () => Promise<string | null>
      listModels: () => Promise<
        Array<{
          providerId: string
          modelId: string
          name: string
          supportsImages?: boolean
          thinkingLevels: Array<'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>
          cursorRichRoutes?: boolean
          isProviderDefault?: boolean
          isRecommended?: boolean
        }>
      >
      selectModel: (
        providerId: string | null,
        modelId: string | null,
        scope?: 'session' | 'new-session'
      ) => Promise<void>
      getSelectedModel: (
        scope?: 'session' | 'new-session'
      ) => Promise<{ providerId: string; modelId: string } | null>
      selectThinkingLevel: (
        level: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max',
        scope?: 'session' | 'new-session'
      ) => Promise<void>
      getThinkingLevel: (
        scope?: 'session' | 'new-session'
      ) => Promise<'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>
      getAppName: () => Promise<string>
      isOnboarded: () => Promise<boolean>
      getPersonaMarkdown: () => Promise<string>
      setPersonaMarkdown: (markdown: string) => Promise<string>
      skipOnboarding: () => Promise<void>
      completeOnboarding: (description: string) => Promise<string>
      generatePersonaDraft: (input: GeneratePersonaDraftInput) => Promise<string>
      getPersonaPresets: () => Promise<PersonaPresetsState>
      savePersonaPreset: (input: SavePersonaPresetInput) => Promise<PersonaPresetActionResult>
      activatePersonaPreset: (presetId: string | null) => Promise<PersonaPresetActionResult>
      deletePersonaPreset: (presetId: string) => Promise<PersonaPresetActionResult>
      listSessions: () => Promise<PreloadSessionSummary[]>
      searchSessions: (request: SearchSessionsRequest) => Promise<SearchSessionsResponse>
      getSearchIndexStatus: () => Promise<SearchIndexStatus>
      searchWorkspaceFiles: (
        request: WorkspaceFileSearchRequest
      ) => Promise<WorkspaceFileSearchResponse>
      getHomeActivity: () => Promise<HomeActivitySummary>
      getHomeWeather: (options?: HomeWeatherQueryOptions) => Promise<HomeWeatherSnapshot>
      searchHomeWeatherCities: (
        query: string,
        language?: string
      ) => Promise<HomeWeatherCityCandidate[]>
      detectSystemLocation: () => Promise<HomeWeatherSystemLocationResult>
      getCurrentSession: () => Promise<{
        path: string | null
        phiSessionId?: string
        cwd: string
        displayCwd?: string
        projectId?: string
        projectLocation?: ProjectLocation
        legacyRemoteSession?: boolean
        sessionGeneration: number
        permissionMode: PreloadPermissionMode
        workMode: PreloadWorkMode
        messages?: unknown[]
      }>
      getCurrentContextUsage: () => Promise<CurrentContextUsage>
      getAutoCompactionSettings: (
        target: ManualCompactionTarget
      ) => Promise<CurrentAutoCompactionSettings>
      setAutoCompactionSettings: (
        target: ManualCompactionTarget,
        patch: AutoCompactionSettingsPatch
      ) => Promise<CurrentAutoCompactionSettings>
      compactCurrentSession: (target: ManualCompactionTarget) => Promise<ManualCompactionOutcome>
      updateCurrentSessionPermissionMode: (
        permissionMode: PreloadPermissionMode,
        target: ManualCompactionTarget
      ) => Promise<{
        path: string | null
        phiSessionId?: string
        cwd: string
        displayCwd?: string
        projectId?: string
        projectLocation?: ProjectLocation
        legacyRemoteSession?: boolean
        sessionGeneration: number
        permissionMode: PreloadPermissionMode
        workMode: PreloadWorkMode
      }>
      updateCurrentSessionMode: (
        mode: PreloadSessionMode,
        target: ManualCompactionTarget
      ) => Promise<{
        path: string | null
        phiSessionId?: string
        cwd: string
        displayCwd?: string
        projectId?: string
        projectLocation?: ProjectLocation
        legacyRemoteSession?: boolean
        sessionGeneration: number
        permissionMode: PreloadPermissionMode
        workMode: PreloadWorkMode
      }>
      updateCurrentSessionWorkMode: (
        workMode: PreloadWorkMode,
        target: ManualCompactionTarget
      ) => Promise<{
        path: string | null
        phiSessionId?: string
        cwd: string
        displayCwd?: string
        projectId?: string
        projectLocation?: ProjectLocation
        legacyRemoteSession?: boolean
        sessionGeneration: number
        permissionMode: PreloadPermissionMode
        workMode: PreloadWorkMode
      }>
      createSession: () => Promise<{
        path: string | null
        phiSessionId?: string
        cwd: string
        displayCwd?: string
        projectId?: string
        projectLocation?: ProjectLocation
        legacyRemoteSession?: boolean
        sessionGeneration: number
        permissionMode: PreloadPermissionMode
        workMode: PreloadWorkMode
      }>
      forkSession: (
        sourceId: string,
        eventId: string
      ) => Promise<{ path: string; phiSessionId: string }>
      switchSession: (
        path: string,
        options?: SessionHistoryOptions
      ) => Promise<{
        path: string
        phiSessionId?: string
        cwd: string
        displayCwd?: string
        projectId?: string
        projectLocation?: ProjectLocation
        legacyRemoteSession?: boolean
        sessionGeneration: number
        permissionMode: PreloadPermissionMode
        workMode: PreloadWorkMode
        messages: unknown[]
        historyPage?: SessionHistoryCursor
      } | null>
      getSessionHistoryPage: (
        request: SessionHistoryPageRequest
      ) => Promise<SessionHistoryPage | null>
      acknowledgeSession: (path: string) => Promise<PreloadSessionSummary | null>
      deleteSession: (
        path: string,
        confirmed?: true
      ) => Promise<SessionDeleteResult<CurrentSession>>
      renameSession: (path: string, name: string) => Promise<void>
      generateSessionTitle: (path: string) => Promise<string>
      exportSession: (sessionId: string) => Promise<SessionExportResult | null>
      listProjects: () => Promise<PreloadProject[]>
      reorderProjects: (orderedIds: string[]) => Promise<PreloadProject[]>
      pickProjectDirectory: () => Promise<string | null>
      createProject: (
        name: string,
        workingDirectory: string,
        permissionMode: PreloadPermissionMode,
        memoryEnabled?: boolean
      ) => Promise<PreloadProject>
      createRemoteProject: (input: RemoteProjectCreateInput) => Promise<PreloadProject>
      retryRemoteProjectConnection: (
        request: RemoteProjectConnectionRetryRequest
      ) => Promise<RemoteProjectConnectionState>
      onRemoteProjectConnectionChanged: (
        cb: (change: RemoteProjectConnectionChange) => void
      ) => () => void
      deleteProject: (id: string) => Promise<void>
      updateProjectPermissionMode: (
        id: string,
        permissionMode: PreloadPermissionMode
      ) => Promise<PreloadProject>
      updateProjectDefaults: (
        id: string,
        defaults: {
          defaultModel?: { providerId: string; modelId: string } | null
          defaultThinkingLevel?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null
        }
      ) => Promise<PreloadProject>
      updateProjectMemory: (id: string, settings: ProjectMemorySettings) => Promise<PreloadProject>
      updateProjectsMemoryBatch: (
        ids: string[],
        patch: Partial<ProjectMemorySettings>
      ) => Promise<PreloadProject[]>
      getProjectMemory: (id: string) => Promise<ProjectMemorySnapshot>
      deleteProjectMemoryLesson: (
        id: string,
        index: number,
        text: string
      ) => Promise<ProjectMemorySnapshot>
      saveProjectMemoryEmpirical: (
        id: string,
        input: SaveEmpiricalMemoryInput
      ) => Promise<ProjectMemorySnapshot>
      deleteProjectMemoryEmpirical: (id: string, entryId: string) => Promise<ProjectMemorySnapshot>
      clearProjectMemory: (id: string) => Promise<ProjectMemorySnapshot>
      clearProjectsMemoryBatch: (ids: string[]) => Promise<ProjectMemoryBatchClearResult>
      listRemoteHosts: () => Promise<PreloadRemoteHostProfile[]>
      listRemoteProjectDirectories: (
        request: RemoteDirectoryListRequest
      ) => Promise<RemoteDirectoryListing>
      createRemoteProjectDirectory: (
        request: RemoteDirectoryCreateRequest
      ) => Promise<RemoteDirectoryCreateResult>
      listOpenSshHosts: () => Promise<PreloadOpenSshHost[]>
      saveOpenSshHost: (input: OpenSshHostInput) => Promise<PreloadRemoteHostProfile>
      saveRemoteHost: (input: {
        id?: string
        label: string
        hostAlias: string
        user?: string
        port?: number
        identityFile?: string
      }) => Promise<PreloadRemoteHostProfile>
      deleteRemoteHost: (id: string) => Promise<void>
      saveRemoteRuntimeRoot: (
        hostProfileId: string,
        runtimeRoot?: string
      ) => Promise<PreloadRemoteHostProfile>
      saveRemoteEnvironment: (
        hostProfileId: string,
        input: RemoteEnvironmentSettingInput
      ) => Promise<PreloadRemoteHostProfile>
      discoverRemoteTools: (
        hostProfileId: string
      ) => Promise<RemoteToolDiscoveryResult & { profile: PreloadRemoteHostProfile }>
      listRemoteManagedEnvironments: (
        hostProfileId: string
      ) => Promise<RemoteManagedEnvironmentSnapshot>
      removeRemoteManagedEnvironment: (
        hostProfileId: string,
        envId: string
      ) => Promise<RemoteManagedEnvironmentRemoveResult>
      trimRemoteManagedEnvironmentCache: (
        hostProfileId: string
      ) => Promise<RemoteManagedEnvironmentTrimCacheResult>
      saveRemoteMicromambaMirror: (
        hostProfileId: string,
        downloadMirrorPrefix?: string
      ) => Promise<PreloadRemoteHostProfile>
      remoteMicromamba: (request: PreloadRemoteMicromambaRequest) => Promise<RemoteMicromambaResult>
      onRemoteMicromambaProgress: (
        cb: (progress: PreloadRemoteMicromambaProgress) => void
      ) => () => void
      remoteRipgrep: (
        request: PreloadRemoteRipgrepRequest
      ) => Promise<RemoteRipgrepStatusResult | RemoteRipgrepResult>
      onRemoteRipgrepProgress: (cb: (progress: PreloadRemoteRipgrepProgress) => void) => () => void
      remoteDoctor: (
        hostProfileId: string,
        remotePath?: string,
        options?: RemoteDoctorOptions
      ) => Promise<RemoteDoctorReport>
      listSshHostAvailability: () => Promise<SshHostAvailabilityRecord[]>
      saveSshHostAvailability: (
        record: SshHostAvailabilityRecord
      ) => Promise<SshHostAvailabilityRecord[]>
      installRemoteNextflow: (hostProfileId: string) => Promise<RemoteNextflowInstallResult>
      updateProjectRemoteConnection: (
        id: string,
        connectionId: string,
        patch: PreloadProjectRemoteConnection | null
      ) => Promise<PreloadProject>
      updateProjectRemoteDefaults: (
        id: string,
        defaults: {
          defaultRemoteConnectionId?: string | null
          remoteWorkspaceRoot?: string | null
        }
      ) => Promise<PreloadProject>
      listProjectSessions: (workingDirectory: string) => Promise<PreloadSessionSummary[]>
      listProjectSessionsById: (projectId: string) => Promise<PreloadSessionSummary[]>
      createProjectSession: (
        workingDirectory: string,
        permissionMode: PreloadPermissionMode
      ) => Promise<{
        path: string | null
        phiSessionId?: string
        cwd: string
        displayCwd?: string
        projectId?: string
        projectLocation?: ProjectLocation
        legacyRemoteSession?: boolean
        sessionGeneration: number
        permissionMode: PreloadPermissionMode
        workMode: PreloadWorkMode
      }>
      createRemoteProjectSession: (projectId: string) => Promise<{
        path: string | null
        phiSessionId?: string
        cwd: string
        displayCwd?: string
        projectId?: string
        projectLocation?: ProjectLocation
        legacyRemoteSession?: boolean
        sessionGeneration: number
        permissionMode: PreloadPermissionMode
        workMode: PreloadWorkMode
      }>
      listAnalysisNotebooks: (cwd?: string) => Promise<PreloadAnalysisNotebookRegistry>
      initializeProjectAnalysis: (cwd: string) => Promise<PreloadAnalysisProjectInitialization>
      openAnalysisNotebook: (cwd: string, path: string) => Promise<PreloadAnalysisNotebookFile>
      refreshAnalysisNotebook: (cwd: string, path: string) => Promise<PreloadAnalysisNotebookFile>
      saveAnalysisNotebook: (
        cwd: string,
        input: PreloadSaveAnalysisNotebookInput
      ) => Promise<PreloadAnalysisNotebookFile>
      syncAnalysisNotebookDraft: (
        cwd: string,
        path: string,
        document: Record<string, unknown>,
        savedRevision?: string
      ) => Promise<PreloadAnalysisNotebookDraftChange>
      createAnalysisNotebook: (
        cwd: string,
        relativePath?: string,
        initialCode?: string
      ) => Promise<PreloadAnalysisNotebookFile>
      closeAnalysisNotebook: (cwd: string, path: string) => Promise<{ path: string }>
      deleteAnalysisNotebook: (
        cwd: string,
        path: string
      ) => Promise<{ path: string; relativePath: string }>
      listAnalysisKernels: (cwd?: string) => Promise<PreloadAnalysisKernelDiagnostics>
      getAnalysisJupyterStatus: (cwd: string) => Promise<PreloadJupyterServerStatus>
      getAnalysisJupyterRuntimeStatus: (cwd: string) => Promise<PreloadAnalysisJupyterRuntimeStatus>
      listAnalysisJupyterRuntimeStatuses: () => Promise<PreloadAnalysisJupyterRuntimeStatus[]>
      publishNotebookOutputFrame: (html: string) => Promise<string>
      releaseNotebookOutputFrame: (url: string) => Promise<void>
      startAnalysisJupyter: (cwd: string) => Promise<PreloadJupyterServerStatus>
      stopAnalysisJupyter: (
        cwd: string,
        options?: { abandonUnconfirmed?: boolean }
      ) => Promise<PreloadJupyterServerStatus>
      getAnalysisNotebookSessionStatus: (
        cwd: string,
        path: string,
        document: Record<string, unknown>
      ) => Promise<PreloadAnalysisNotebookSessionStatus>
      ensureAnalysisNotebookSession: (
        cwd: string,
        path: string,
        document: Record<string, unknown>
      ) => Promise<PreloadAnalysisNotebookSessionStatus>
      closeAnalysisNotebookSession: (
        cwd: string,
        path: string
      ) => Promise<PreloadAnalysisNotebookSessionStatus>
      interruptAnalysisNotebookExecution: (
        cwd: string,
        path: string
      ) => Promise<PreloadAnalysisNotebookSessionStatus>
      executeAnalysisNotebookCell: (
        cwd: string,
        path: string,
        document: Record<string, unknown>,
        cellId: string
      ) => Promise<PreloadAnalysisCellExecutionResult>
      completeAnalysisNotebookCell: (
        cwd: string,
        input: PreloadAnalysisNotebookCompletionInput
      ) => Promise<PreloadAnalysisNotebookCompletionResult>
      formatAnalysisNotebookCell: (
        cwd: string,
        input: PreloadAnalysisNotebookFormatInput
      ) => Promise<PreloadAnalysisNotebookFormatResult>
      listNotebookAiGenerationJobs: () => Promise<NotebookAiGenerationJob[]>
      generateAnalysisNotebookCode: (
        cwd: string,
        path: string,
        document: Record<string, unknown>,
        input: PreloadAnalysisNotebookCodeGenerationInput
      ) => Promise<PreloadAnalysisNotebookCodeGenerationResult>
      onAnalysisNotebookCodeGenerationProgress: (
        cb: (progress: PreloadAnalysisNotebookCodeGenerationProgress) => void
      ) => () => void
      stopGeneration: () => Promise<void>
      showPendingRequests: () => Promise<void>
      steerAgentRun: (
        agentSessionId: string,
        agentRunId: string,
        message: string,
        toolCallId?: string
      ) => Promise<void>
      stopAgentRun: (agentSessionId: string, agentRunId: string) => Promise<void>
      takeoverOlderKernel: (
        request: OlderKernelTakeoverRequest
      ) => Promise<OlderKernelTakeoverResult>
      probeOlderKernelLock: (request: OlderKernelProbeRequest) => Promise<OlderKernelProbeResult>
      openSubagentTranscript: (
        parentSessionId: string,
        childRunKey: string
      ) => Promise<{
        hasTranscript: boolean
        events: Record<string, unknown>[]
        inFlightEvents: Record<string, unknown>[]
        activeRun: boolean
      }>
      closeSubagentTranscript: (parentSessionId: string, childRunKey: string) => Promise<void>
      onSubagentEvent: (
        cb: (payload: {
          parentSessionId: string
          childRunKey: string
          event: Record<string, unknown>
        }) => void
      ) => () => void
      onAnalysisNotebookDraftChanged: (
        cb: (change: PreloadAnalysisNotebookDraftChange) => void
      ) => () => void
      onAnalysisNotebookFileChanged: (
        cb: (change: PreloadAnalysisNotebookFileChange) => void
      ) => () => void
      onWrapperRunsChanged: (cb: (change: { runId: string }) => void) => () => void
      onSessionChanged: (
        cb: (session: {
          path: string | null
          phiSessionId?: string
          cwd: string
          sessionGeneration: number
          permissionMode: PreloadPermissionMode
          workMode: PreloadWorkMode
        }) => void
      ) => () => void
      onFocusSessionFromNotification: (
        cb: (payload: { sessionId: string; sessionPath: string }) => void
      ) => () => void
      onToolApprovalRequest: (cb: (event: PreloadToolApprovalRequest) => void) => () => void
      onToolApprovalCancelled: (cb: (requestId?: string) => void) => () => void
      respondToolApproval: (
        requestId: string,
        approved: boolean,
        options?: PreloadToolApprovalResponseOptions
      ) => Promise<void>
      listPhiPlugins: () => Promise<PhiPluginListItem[]>
      listPluginInstallJobs: () => Promise<PluginInstallJob[]>
      onPluginInstallJobsChanged?: (cb: (job: PluginInstallJob) => void) => () => void
      getPhiPluginCatalogDetail: (id: string) => Promise<PhiPluginCatalogDetailResult>
      listOfficialWrapperGroups: (
        query?: PhiWrapperGroupsQuery
      ) => Promise<PhiWebsiteCatalogResult<PhiWrapperGroupsPage>>
      listOfficialWrapperTools: (
        query: PhiWrapperToolsQuery
      ) => Promise<PhiWebsiteCatalogResult<PhiWrapperToolsPage>>
      getOfficialWrapperDetail: (
        id: string
      ) => Promise<PhiWebsiteCatalogResult<PhiWrapperCatalogDetail>>
      listOfficialSkillGroups: (
        query?: PhiSkillGroupsQuery
      ) => Promise<PhiWebsiteCatalogResult<PhiSkillGroupsPage>>
      listOfficialSkills: (
        query: PhiSkillListQuery
      ) => Promise<PhiWebsiteCatalogResult<PhiSkillListPage>>
      getOfficialSkillDetail: (
        slug: string
      ) => Promise<PhiWebsiteCatalogResult<PhiSkillCatalogDetail>>
      listVisualizationTemplates: () => Promise<VisualizationTemplateCatalog>
      pickPhiPluginDirectory: () => Promise<string | null>
      previewPhiPluginDirectory: (path: string) => Promise<PhiPluginInstallPreview>
      installPhiPluginFromDirectory: (path: string) => Promise<PhiPluginMutationResult>
      setPhiPluginEnabled: (id: string, enabled: boolean) => Promise<PhiPluginMutationResult>
      uninstallPhiPlugin: (id: string) => Promise<PhiPluginMutationResult>
      pickPackageRegistryDirectory: () => Promise<string | null>
      pickPackageArchive: () => Promise<string | null>
      readPackageRegistry: (dir: string) => Promise<PackageRegistryView>
      readOfficialContentCatalog: (forceRefresh?: boolean) => Promise<PackageRegistryView>
      onPackageResourcesChanged: (cb: () => void) => () => void
      listPackageRegistries: () => Promise<KnownPackageRegistryView[]>
      removePackageRegistry: (id: string) => Promise<KnownPackageRegistryView[]>
      previewPackageImport: (path: string) => Promise<OfflinePackageImportPreview>
      importPackage: (path: string) => Promise<InstalledPackageView[]>
      listPackageUpdates: () => Promise<PackageUpdateView[]>
      applyPackageUpdate: (type: PackageManagerType, id: string) => Promise<InstalledPackageView[]>
      applyAllPackageUpdates: (type?: PackageManagerType) => Promise<InstalledPackageView[]>
      onPackageUpdatesAvailable: (cb: (updates: PackageUpdateView[]) => void) => () => void
      planPackageInstall: (
        dir: string,
        type: PackageManagerType,
        id: string,
        version?: string
      ) => Promise<PackageInstallPlanView>
      readWrapperPackageDetail: (dir: string, id: string) => Promise<WrapperPackageDetailView>
      readSkillPackageDetail: (dir: string, id: string) => Promise<SkillPackageDetailView>
      previewWrapperRemoval: (id: string) => Promise<WrapperRemovalPreview>
      removeWrapperPackage: (
        id: string,
        options?: { disableDependents?: boolean }
      ) => Promise<WrapperRemovalView>
      installPackage: (
        dir: string,
        type: PackageManagerType,
        id: string,
        version?: string
      ) => Promise<InstalledPackageView[]>
      uninstallPackage: (type: PackageManagerType, id: string) => Promise<InstalledPackageView[]>
      listInstalledPackages: () => Promise<InstalledPackageView[]>
      getEnablement: (projectCwd?: string) => Promise<EnablementSnapshot>
      setEnablement: (
        item: EnablementItemKey,
        value: boolean | null,
        scope: EnablementScope
      ) => Promise<EnablementSnapshot>
      listSkills: (cwd?: string) => Promise<SkillSummary[]>
      listHomeSkillImportCandidates: () => Promise<HomeSkillImportCandidatesResult>
      importHomeSkills: (selections: HomeSkillImportSelection[]) => Promise<HomeSkillImportResult>
      readSkillContent: (filePath: string, cwd?: string) => Promise<SkillContent>
      setSkillDisabled: (
        filePath: string,
        disabled: boolean,
        cwd?: string
      ) => Promise<SkillSummary[]>
      deleteSkill: (filePath: string, cwd?: string) => Promise<SkillSummary[]>
      trustRemoteProjectSkill: (input: RemoteProjectSkillTrustRequest) => Promise<SkillSummary[]>
      revokeRemoteProjectSkillTrust: (
        input: RemoteProjectSkillTrustRequest
      ) => Promise<SkillSummary[]>
      listPromptAgents: (cwd?: string) => Promise<PreloadPromptAgentSummary[]>
      trustRemoteProjectAgent: (
        input: PreloadRemoteProjectAgentTrustRequest
      ) => Promise<PreloadPromptAgentSummary[]>
      revokeRemoteProjectAgentTrust: (
        input: PreloadRemoteProjectAgentTrustRequest
      ) => Promise<PreloadPromptAgentSummary[]>
      listMcpServers: (cwd?: string) => Promise<PreloadMcpServerSummary[]>
      trustRemoteProjectMcp: (
        input: RemoteProjectMcpTrustRequest
      ) => Promise<PreloadMcpServerSummary[]>
      revokeRemoteProjectMcpTrust: (
        input: RemoteProjectMcpTrustRequest
      ) => Promise<PreloadMcpServerSummary[]>
      listMcpConnectorCatalog: () => Promise<FeaturedMcpConnector[]>
      previewGithubSource: (url: string) => Promise<GithubSourcePreview>
      addGithubSource: (input: { url: string; sha: string }) => Promise<GithubSourceSummary>
      checkGithubSourceUpdate: (id: string) => Promise<GithubSourceUpdateCheck>
      applyGithubSourceUpdate: (input: { id: string; sha: string }) => Promise<GithubSourceSummary>
      removeGithubSource: (id: string) => Promise<boolean>
      listGithubSources: () => Promise<GithubSourceSummary[]>
      installMcpConnector: (
        id: string,
        version?: string,
        registryDir?: string
      ) => Promise<InstalledPackageView[]>
      uninstallMcpConnector: (id: string) => Promise<InstalledPackageView[]>
      buildMcpConnectorEnvironment: (id: string) => Promise<{ envId: string }>
      onMcpConnectorSetupChanged: (cb: (progress: McpConnectorSetupProgress) => void) => Unsubscribe
      addRemoteMcpConnector: (
        name: string,
        url: string,
        options?: RemoteMcpConnectorOptions
      ) => Promise<void>
      addLocalMcpConnector: (request: LocalMcpConnectorRequest) => Promise<{ tools: string[] }>
      startLocalConnectorAdd: (
        request: LocalMcpConnectorRequest
      ) => Promise<{ started: true; name: string }>
      cancelLocalConnectorAdd: (name: string) => Promise<void>
      retryLocalConnectorAdd: (name: string) => Promise<{ started: true; name: string }>
      listLocalConnectorJobs: () => Promise<McpConnectorSetupProgress[]>
      removeLocalMcpConnector: (name: string) => Promise<void>
      listLocalMcpRuntimes: () => Promise<LocalMcpRuntimeOption[]>
      authorizeRemoteMcpConnector: (name: string) => Promise<void>
      cancelRemoteMcpAuth: (name: string) => Promise<void>
      removeRemoteMcpConnector: (name: string, url: string) => Promise<void>
      setMcpConnectorEnabled: (name: string, enabled: boolean, sourcePath?: string) => Promise<void>
      listFeaturedMcpTools: (id: string) => Promise<string[]>
      getFeaturedMcpAuthStatus: (id: string) => Promise<boolean>
      authorizeFeaturedMcp: (id: string) => Promise<void>
      cancelFeaturedMcpAuth: (id: string) => Promise<void>
      getFeaturedMcpApiKeyStatus: (id: string) => Promise<boolean>
      setFeaturedMcpApiKey: (id: string, key: string) => Promise<void>
      clearFeaturedMcpApiKey: (id: string) => Promise<void>
      getWrapperPlan: (planId: string) => Promise<WrapperRunPlan | undefined>
      retargetWrapperPlan: (request: WrapperRetargetRequest) => Promise<WrapperRunPlan>
      submitWrapperPlan: (
        planId: string,
        heavyWorkloadAcknowledged?: boolean,
        confirmation?: WrapperSubmitConfirmation
      ) => Promise<WrapperRun>
      cancelWrapperRunPlan: (planId: string) => Promise<WrapperRunPlan>
      listWrapperCatalog: () => Promise<WrapperCatalogEntry[]>
      addCustomWrapper: (sourceDir: string) => Promise<WrapperCatalogEntry>
      listWrapperCompositionCatalog: () => Promise<WrapperCompositionCatalogItem[]>
      getWrapperCompositionDag: (id: string) => Promise<string | undefined>
      getWrapperCompositionModuleDetails: (id: string) => Promise<WrapperModuleDetails | undefined>
      listWrapperRuns: () => Promise<WrapperRun[]>
      listEnvironmentBuilds: () => Promise<EnvironmentBuild[]>
      cancelEnvironmentBuild: (envId: string) => Promise<void>
      onEnvironmentBuildsChanged: (cb: (build: EnvironmentBuild) => void) => () => void
      prepareRemoteProjectUpload: (
        projectId: string,
        input: PrepareRemoteProjectUploadInput
      ) => Promise<RemoteProjectUploadJob>
      startRemoteProjectUpload: (
        projectId: string,
        jobId: string,
        options?: StartRemoteProjectUploadOptions
      ) => Promise<RemoteProjectUploadJob>
      listRemoteProjectUploads: () => Promise<RemoteProjectUploadJob[]>
      cancelRemoteProjectUpload: (jobId: string) => Promise<void>
      retryRemoteProjectUpload: (jobId: string) => Promise<RemoteProjectUploadJob>
      onRemoteProjectUploadsChanged: (cb: (job: RemoteProjectUploadJob) => void) => () => void
      listRemoteJupyterJobs: () => Promise<RemoteJupyterStartJob[]>
      onRemoteJupyterJobsChanged: (cb: (job: RemoteJupyterStartJob) => void) => () => void
      completeWrapperInputUpload: (
        jobId: string,
        planId: string,
        inputId: string,
        expectedRevision: number
      ) => Promise<WrapperRunPlan>
      listAgentJobs: () => Promise<BackgroundAgentJob[]>
      readBackgroundJobHistory: () => Promise<string | null>
      writeBackgroundJobHistory: (serialized: string) => Promise<void>
      listShellJobs: () => Promise<BackgroundShellJob[]>
      startShellJob: (input: StartChatShellJobRequest) => Promise<BackgroundShellJob>
      stopShellJob: (agentSessionId: string, jobId: string) => Promise<void>
      getWrapperRun: (runId: string) => Promise<WrapperRun | undefined>
      cancelWrapperRun: (runId: string) => Promise<WrapperRun>
      getWrapperPlanArtifact: (planId: string, fileName: string) => Promise<string | undefined>
      exportWrapperReproducibility: (runId: string) => Promise<string | null>
    }
  }
}

export {}
