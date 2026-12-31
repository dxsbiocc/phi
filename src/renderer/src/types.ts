import type {
  SessionHistoryOptions,
  SessionHistoryPage,
  SessionHistoryPageRequest
} from '../../shared/sessionHistoryTypes'
import type { NotebookDocument } from '../../shared/notebookDocument'
import type {
  SearchIndexStatus,
  SearchSessionsRequest,
  SearchSessionsResponse,
  WorkspaceFileSearchRequest,
  WorkspaceFileSearchResponse
} from '../../shared/searchTypes'
import type {
  ModelAvailabilityChange,
  ModelAvailabilitySnapshot
} from '../../shared/modelAvailabilityTypes'
import type {
  CustomProviderConfigInput,
  SavedCustomProviderConfig
} from '../../shared/customProviderTypes'
import type { ModelSelectionScope } from '../../shared/modelSelectionScope'
import type {
  GeneratePersonaDraftInput,
  PersonaPresetActionResult,
  PersonaPresetsState,
  SavePersonaPresetInput
} from '../../shared/personaTypes'
import type {
  HostResourceStoreConfig,
  HostSharedResourceSnapshot,
  HostStorageProbeResult,
  ManagedResourceHostSummary
} from '../../shared/sharedReferenceTypes'
import type {
  AnalysisNotebookRegistry,
  AnalysisProjectInitialization,
  AnalysisNotebookFile,
  AnalysisNotebookDraftChange,
  AnalysisNotebookFileChange,
  AnalysisNotebookCodeGenerationInput,
  AnalysisNotebookCodeGenerationResult,
  AnalysisNotebookCodeGenerationProgress,
  SaveAnalysisNotebookInput,
  AnalysisKernelDiagnostics,
  JupyterServerStatus,
  AnalysisNotebookSessionStatus,
  AnalysisJupyterRuntimeStatus,
  AnalysisCellExecutionResult,
  AnalysisNotebookCompletionInput,
  AnalysisNotebookCompletionResult,
  AnalysisNotebookFormatInput,
  AnalysisNotebookFormatResult
} from './features/analysis/lib/analysisNotebookTypes'
export type * from './features/analysis/lib/analysisNotebookTypes'
import type { PhiAppSettings, PhiAppSettingsPatch } from '../../shared/appSettingsTypes'
import type { AppUpdateCheck, AppUpdateDownloadState } from '../../shared/appUpdateTypes'
import type {
  ProjectMemorySettings,
  ProjectMemoryBatchClearResult,
  ProjectMemorySnapshot,
  SaveEmpiricalMemoryInput
} from '../../shared/projectMemoryTypes'
import type { BrowserRendererBridge } from '../../shared/browserTypes'
import type { WebLinkPreview } from '../../shared/webLinkPreviewTypes'
import type { TerminalRendererBridge } from '../../shared/terminalTypes'
import type { MenuBarAction } from '../../shared/menuBarTypes'
import type {
  EnvironmentGetResult,
  EnvironmentHostDependency,
  EnvironmentHostTool,
  ManagedEnvironmentCleanResult,
  ManagedEnvironmentConsumer,
  ManagedEnvironmentEntry,
  ManagedEnvironmentRemoveResult,
  EnvironmentSnapshot,
  EnvironmentToolId,
  EnvironmentToolState
} from '../../shared/environmentTypes'
import type {
  RemoteProjectConnectionChange,
  RemoteProjectConnectionRetryRequest,
  RemoteProjectConnectionState,
  RemoteProjectCreateInput
} from '../../shared/projectLocation'
import type { RemoteProjectUploadRendererApi } from '../../shared/remoteProjectUploadTypes'
import type { OpenSshHostInput } from '../../shared/remoteHostProfile'
import type {
  RemoteDirectoryCreateRequest,
  RemoteDirectoryCreateResult,
  RemoteDirectoryListRequest,
  RemoteDirectoryListing
} from '../../shared/remoteDirectoryBrowser'
import type {
  WorkspaceChangeSummary,
  WorkspaceDiffReference
} from '../../shared/workspaceChangeTypes'
import type { PromptImageInput, StoredPromptImage } from '../../shared/promptImageTypes'
import type {
  PromptAgentSummary,
  RemoteProjectAgentTrustRequest
} from '../../shared/promptAgentTypes'
export type { PromptAgentSummary } from '../../shared/promptAgentTypes'
import type { McpRendererApi } from './features/mcp/lib/mcpTypes'
export type { McpServerSummary } from './features/mcp/lib/mcpTypes'
import type { AgentEventSummary } from './features/chat/lib/agentEventTypes'
import type { SessionExportResult } from '../../shared/sessionExportTypes'
import type { SessionDeleteResult } from '../../shared/sessionDeleteTypes'
import type { HomeActivitySummary } from '../../shared/homeActivityTypes'
import type {
  HomeWeatherCityCandidate,
  HomeWeatherQueryOptions,
  HomeWeatherSnapshot,
  HomeWeatherSystemLocationResult
} from '../../shared/homeWeatherTypes'
import type { NotebookAiGenerationJob } from '../../shared/notebookAiJobTypes'
export type {
  HomeActivityDay,
  HomeActivityPeriodSummary,
  HomeActivitySummary
} from '../../shared/homeActivityTypes'
export type {
  HomeWeatherCityCandidate,
  HomeWeatherCondition,
  HomeWeatherLocationPreference,
  HomeWeatherQueryOptions,
  HomeWeatherSnapshot,
  HomeWeatherSystemLocationResult
} from '../../shared/homeWeatherTypes'
import type {
  EnablementItemKey,
  EnablementScope,
  EnablementSnapshot
} from '../../shared/enablementTypes'
import type {
  KnownPackageRegistryView,
  OfflinePackageImportPreview,
  InstalledPackageView,
  PackageInstallPlanView,
  PackageManagerType,
  PackageRegistryView,
  PackageUpdateView
} from '../../shared/packageManagerTypes'
import type {
  HomeSkillImportCandidatesResult,
  HomeSkillImportResult,
  HomeSkillImportSelection
} from '../../shared/homeSkillImportTypes'
import type { SkillContent, SkillSummary } from '../../shared/skillTypes'
export type {
  HomeSkillCandidate,
  HomeSkillImportCandidatesResult,
  HomeSkillImportResult,
  HomeSkillImportSelection,
  HomeSkillSource,
  HomeSkillSourceStatus
} from '../../shared/homeSkillImportTypes'
export type { SkillContent, SkillSourceCategory, SkillSummary } from '../../shared/skillTypes'
import type {
  AutoCompactionApi,
  ContextCompactionDetails,
  CurrentContextUsage,
  ManualCompactionOutcome,
  ManualCompactionTarget
} from '../../shared/contextUsageTypes'
import type { WorkspaceFileOperationsRendererApi } from '../../shared/workspaceFileOperations'
import type { PlanRunRendererApi } from '../../shared/planRunTypes'
import type {
  RemoteWorkspaceFileRequest,
  RemoteWorkspacePathProbeRequest,
  RemoteWorkspacePathStat
} from '../../shared/remoteWorkspacePath'
import type { ManagedEnvironmentRendererApi } from './features/environment/lib/managedEnvironmentApi'
import type {
  WrapperResultDirectoryRequest,
  WrapperResultDownloadProgress,
  WrapperResultDownloadResult,
  WrapperResultRange,
  WrapperResultRangeRequest,
  WrapperResultReadRequest,
  WrapperResultPreview
} from '../../shared/wrapperResultTypes'
import type {
  ProjectRemoteConnection,
  RemoteHostProfile,
  RemoteHostProfileInput,
  OpenSshHost
} from './features/wrapper/lib/remoteConnectionTypes'
export type {
  ProjectRemoteConnection,
  RemoteHostProfile,
  OpenSshHost
} from './features/wrapper/lib/remoteConnectionTypes'
import type { AgentExecutionItem } from './lib/agentExecutionTypes'
import type {
  PlanReviewItem,
  PlanRunRecordItem,
  PresentedFilesItem
} from './features/plan/lib/planReviewTypes'
import type { UiBlocksItem } from './features/chat/lib/uiBlocks'
export type {
  PlanReviewItem,
  PlanRunRecordItem,
  PresentedFilesItem
} from './features/plan/lib/planReviewTypes'
export type { UiBlocksItem } from './features/chat/lib/uiBlocks'
import type { AuthInteractionEvent } from './lib/authTypes'
import type { Project } from './lib/projectTypes'
export type { Project } from './lib/projectTypes'
import type {
  CurrentSession,
  PermissionMode,
  PromptResult,
  PromptTarget,
  SessionModeRendererApi,
  SessionSummary,
  SessionSwitchResult,
  ToolApprovalRequest as BaseToolApprovalRequest
} from './lib/sessionTypes'
export type {
  CurrentSession,
  LastRunOutcome,
  PermissionMode,
  PromptResult,
  PromptTarget,
  SessionRuntimeState,
  SessionStatus,
  SessionSummary,
  SessionSwitchResult,
  ToolApprovalCapabilityMetadata,
  UnreadKind
} from './lib/sessionTypes'

export interface ToolApprovalOutsideProject {
  path: string
  directory?: string
  readOnly: boolean
}

export interface ToolApprovalResponseOptions {
  alwaysAllowInSession?: boolean
}

export interface ToolApprovalRequest extends BaseToolApprovalRequest {
  policyReason?: string
  outsideProject?: ToolApprovalOutsideProject
}
export type {
  ActiveAuthPrompt,
  AuthEvent,
  AuthInteractionEvent,
  AuthPrompt,
  AuthPromptInteraction,
  AuthPromptType
} from './lib/authTypes'

export type { PhiAppSettings, PhiAppSettingsPatch }
export type {
  EnvironmentGetResult,
  EnvironmentHostDependency,
  EnvironmentHostTool,
  ManagedEnvironmentCleanResult,
  ManagedEnvironmentConsumer,
  ManagedEnvironmentEntry,
  ManagedEnvironmentRemoveResult,
  EnvironmentSnapshot,
  EnvironmentToolId,
  EnvironmentToolState
}
export type {
  AgentExecutionItem,
  AgentExecutionStep,
  AgentExecutionSteer
} from './lib/agentExecutionTypes'
export type ChatNoticeKind =
  | 'work_mode_selected'
  | 'remote_kernel_deployment'
  | 'plan_run_finished'
  | 'run_interrupted'
  | 'remote_run_stopped'
  | 'tool_policy_denied'
  | 'runtime_failure'
  | 'mcp_servers_skipped'
  | 'remote_skill_sync_failed'
  | 'context_maintenance'
  | 'continuation_paused'
  | 'model_fallback'
  | 'model_migrated'
export type MessageRole = 'user' | 'assistant' | 'error' | 'warning' | 'thinking'
export type Role = MessageRole

export interface ChatMessage {
  id: string
  role: Role
  content: string
  /** Only assistant request errors are removed when a successful retry supersedes them. */
  errorSource?: 'assistant-request'
  /** The failed assistant message timestamp, used to identify the exact retried attempt. */
  assistantMessageTimestamp?: number
  backgroundJobNotice?: {
    state: 'completed' | 'failed' | 'cancelled'
    wrapperId?: string
    profile?: string
    exitCode?: number
    /** Compact single-line diagnostic summary (supports retry count folding). */
    summaryLine?: string
    /** Formats the summary line when consecutive retries of the same wrapper are collapsed. */
    formatSummaryLine?: (attemptCount: number) => string
    /** Number of consecutive notices for the same wrapper collapsed into this item. */
    attemptCount?: number
  }
  shellJob?: import('./features/chat/lib/chatShellTimeline').ChatShellJob
  /** Stable identifier of an app-generated notice; the title is localized from it at render time. */
  noticeKind?: ChatNoticeKind
  interruptedReason?: 'app_restarted'
  olderKernelBusy?: import('../../shared/errorCodes').OlderKernelBusyErrorDetail
  providerError?: import('../../shared/providerErrors').ProviderErrorDetail
  contextCompaction?: ContextCompactionDetails
  approval?: import('./features/chat/lib/approvalTimeline').ApprovalDetails
  images?: Array<PromptImageInput | StoredPromptImage>
  runId?: string
  createdAt?: string
  completedAt?: string
  durationMs?: number
}

export interface ToolCallItem {
  id: string
  role: 'tool'
  runId?: string
  toolName: string
  argsPreview: string
  argsJson: string
  streamingArgsPreview?: string
  streamingArgsBytes?: number
  output: string
  status: 'running' | 'done' | 'error'
  createdAt?: string
  completedAt?: string
  durationMs?: number
  outputPath?: string
  outputBytes?: number
  outputTruncated?: boolean
  outputArtifact?: {
    kind: 'tool_output'
    path: string
    bytes: number
  }
  notebook?: NotebookToolSummary
  todo?: import('./lib/todoTypes').TodoSnapshot
  a2uiReceipt?: import('../../shared/a2uiTypes').A2UIReceiptDetails
}

export interface NotebookToolSummary {
  kind: string
  path?: string
  relativePath?: string
  cellNumber?: number
  cellId?: string
  cellType?: string
  executionState?: string
  executionCount?: number | null
  summary?: string
}

export interface NotebookCellJumpTarget {
  path?: string
  relativePath?: string
  cellId: string
}

export interface RunLifecycleItem {
  id: string
  role: 'run'
  event: 'started' | 'completed' | 'failed' | 'interrupted'
  runId?: string
  queued?: boolean
  createdAt?: string
  durationMs?: number
}

export interface WorkspaceChangeSummaryItem extends WorkspaceChangeSummary {
  id: string
  role: 'workspace_changes'
  runId?: string
  createdAt?: string
}

/**
 * A wrapper run plan created by a `wrapper_<id>` agent tool call (see
 * docs/design/phi-wrapper-technical-design.md, "Chat And UI Integration").
 * Deliberately thin: full plan detail (inputs, resources, command preview,
 * structure diagram) is loaded from the wrapper store by `planId`, not
 * carried in this chat item — large metadata stays out of messages.
 */
export interface WrapperPlanItem {
  id: string
  role: 'wrapper_plan'
  runId?: string
  toolName: string
  /** Undefined until the tool call completes and the result is parsed. */
  planId?: string
  status: 'running' | 'done' | 'error'
  createdAt?: string
  completedAt?: string
  durationMs?: number
}

export type ChatItem =
  | ChatMessage
  | ToolCallItem
  | RunLifecycleItem
  | WorkspaceChangeSummaryItem
  | PresentedFilesItem
  | UiBlocksItem
  | PlanReviewItem
  | PlanRunRecordItem
  | WrapperPlanItem
  | AgentExecutionItem

export interface ProviderUsageSummary {
  fetchedAt: number
  status: 'ok' | 'warning' | 'exhausted' | 'unknown'
  remaining?: number
  limit?: number
  used?: number
  unit: string
  resetsAt?: number
  accountLabel?: string
  notes?: string[]
}

export interface ProviderAuthStatus {
  providerId: string
  name: string
  configured: boolean
  source?:
    'stored' | 'runtime' | 'environment' | 'fallback' | 'models_json_key' | 'models_json_command'
  label?: string
  usage?: ProviderUsageSummary
  authError?: string
  hasApiKey: boolean
  hasOAuth: boolean
  oauthTimeoutSeconds?: number
  riskWarning?: string
  customConfig?: SavedCustomProviderConfig
  modelKinds?: Array<'chat' | 'decision'>
  hasConfigError: boolean
  statusText: string
}

export interface ModelOption {
  providerId: string
  modelId: string
  name: string
  supportsImages?: boolean
  thinkingLevels: ThinkingLevel[]
  cursorRichRoutes?: boolean
  isProviderDefault?: boolean
  isRecommended?: boolean
}

export interface AuthProgressEvent {
  type: 'info' | 'auth_url' | 'device_code' | 'progress'
  message?: string
  url?: string
  userCode?: string
  verificationUri?: string
  intervalSeconds?: number
  expiresInSeconds?: number
}

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
import type {
  AgentUserInteractionAnswer,
  AgentUserInteractionOption,
  AgentUserInteractionQuestion,
  AgentUserInteractionRequest,
  AgentUserInteractionResponse
} from '../../shared/agentInteractionTypes'

export type {
  AgentUserInteractionAnswer,
  AgentUserInteractionOption,
  AgentUserInteractionQuestion,
  AgentUserInteractionRequest,
  AgentUserInteractionResponse
}

export type FilePreviewKind = 'text' | 'html' | 'image' | 'pdf' | 'metadata'

interface FilePreviewBase {
  path: string
  name: string
  displayPath: string
  rootPath: string
  rootLabel: string
  kind: FilePreviewKind
  mimeType: string
  bytes: number
  previewBytes: number
  truncated: boolean
  /** The loaded bytes are not valid UTF-8 text; text editing must stay disabled. */
  invalidUtf8?: boolean
}

export type FilePreview = FilePreviewBase &
  (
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
    | {
        kind: 'metadata'
        mimeType: string
        reason: 'large_file' | 'binary'
        content?: never
        dataUrl?: never
      }
  )

export type FileHoverPreviewKind = 'text' | 'spreadsheet' | 'image' | 'metadata'

interface FileHoverPreviewBase {
  path: string
  name: string
  displayPath: string
  rootPath: string
  rootLabel: string
  kind: FileHoverPreviewKind
  mimeType: string
  bytes: number
  previewBytes: number
  truncated: boolean
}

export type FileHoverPreview = FileHoverPreviewBase &
  (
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

export interface FileTreeEntry {
  path: string
  name: string
  displayPath: string
  kind: 'directory' | 'file'
}

export interface DirectoryListing {
  path: string
  name: string
  displayPath: string
  rootPath: string
  rootLabel: string
  entries: FileTreeEntry[]
  truncated: boolean
}

export type LocalPathStat = {
  path: string
  kind: 'file' | 'directory' | 'missing'
}

export interface RendererApi
  extends
    AutoCompactionApi,
    ManagedEnvironmentRendererApi,
    McpRendererApi,
    RemoteProjectUploadRendererApi,
    WorkspaceFileOperationsRendererApi,
    PlanRunRendererApi,
    SessionModeRendererApi {
  browser: BrowserRendererBridge
  terminal: TerminalRendererBridge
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
  onMenuBarAction?: (cb: () => void) => () => void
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
  getPathForFile: (file: File) => string
  previewFile: (path: string) => Promise<FilePreview>
  previewRemoteWorkspaceFile: (request: RemoteWorkspaceFileRequest) => Promise<FilePreview>
  previewWrapperResult: (request: WrapperResultReadRequest) => Promise<WrapperResultPreview>
  hoverPreviewFile: (path: string) => Promise<FileHoverPreview>
  statLocalPaths: (cwd: string, paths: string[]) => Promise<LocalPathStat[]>
  statRemoteWorkspacePaths: (
    request: RemoteWorkspacePathProbeRequest
  ) => Promise<RemoteWorkspacePathStat[]>
  listDirectory: (path: string) => Promise<DirectoryListing>
  listRemoteWorkspaceDirectory: (request: RemoteWorkspaceFileRequest) => Promise<DirectoryListing>
  listWrapperResultDirectory: (request: WrapperResultDirectoryRequest) => Promise<DirectoryListing>
  readWrapperResultRange: (request: WrapperResultRangeRequest) => Promise<WrapperResultRange>
  cancelWrapperResultRead: (requestId: string) => Promise<boolean>
  downloadWrapperResult: (request: WrapperResultReadRequest) => Promise<WrapperResultDownloadResult>
  cancelWrapperResultDownload: (requestId: string) => Promise<boolean>
  onWrapperResultDownloadProgress: (
    cb: (progress: WrapperResultDownloadProgress) => void
  ) => () => void
  renderMoleculeSvg: (value: string, width: number, height: number) => Promise<string>
  sendPrompt: (
    text: string,
    target?: Omit<PromptTarget, 'sessionGeneration'> & { sessionGeneration?: number }
  ) => Promise<PromptResult | null>
  startShellJob: Window['api']['startShellJob']
  readPromptImage: (ref: StoredPromptImage) => Promise<PromptImageInput>
  readWorkspaceDiff: (ref: WorkspaceDiffReference) => Promise<string>
  onAgentEvent: (cb: (event: AgentEventSummary) => void) => () => void
  onAgentUserInteractionRequest: (cb: (event: AgentUserInteractionRequest) => void) => () => void
  onAgentUserInteractionCancelled: (cb: (requestId?: string) => void) => () => void
  respondAgentUserInteraction: (
    requestId: string,
    response: AgentUserInteractionResponse,
    cancelled?: boolean
  ) => Promise<void>
  getAuthStatus: () => Promise<ProviderAuthStatus[]>
  refreshAuthStatus: () => Promise<ProviderAuthStatus[]>
  saveCustomProvider: (input: CustomProviderConfigInput) => Promise<ProviderAuthStatus[]>
  loginApiKey: (providerId: string, key: string) => Promise<ProviderAuthStatus[]>
  loginOAuth: (providerId: string, attemptId: string) => Promise<ProviderAuthStatus[]>
  cancelProviderOAuth: (attemptId: string) => Promise<void>
  logout: (providerId: string) => Promise<void>
  submitAuthInteraction: (requestId: string, value: string) => Promise<void>
  onAuthInteraction: (cb: (event: AuthInteractionEvent) => void) => () => void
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
  openAppReleasesPage: (url?: string) => Promise<void>
  openWebUrl: (url: string) => Promise<void>
  updateAppSettings: (patch: PhiAppSettingsPatch) => Promise<PhiAppSettings>
  getEnvironment: () => Promise<EnvironmentGetResult>
  redetectEnvironment: () => Promise<EnvironmentSnapshot>
  dismissEnvironmentSummary: () => Promise<EnvironmentSnapshot>
  setEnvironmentToolPath: (
    toolId: EnvironmentToolId,
    path: string | null
  ) => Promise<EnvironmentSnapshot>
  pickEnvironmentBinary: () => Promise<string | null>
  listModels: () => Promise<ModelOption[]>
  selectModel: (
    providerId: string | null,
    modelId: string | null,
    scope?: ModelSelectionScope
  ) => Promise<void>
  getSelectedModel: (
    scope?: ModelSelectionScope
  ) => Promise<{ providerId: string; modelId: string } | null>
  selectThinkingLevel: (level: ThinkingLevel, scope?: ModelSelectionScope) => Promise<void>
  getThinkingLevel: (scope?: ModelSelectionScope) => Promise<ThinkingLevel>
  getAppName: () => Promise<string>
  isOnboarded: () => Promise<boolean>
  getPersonaMarkdown: () => Promise<string>
  setPersonaMarkdown: (markdown: string) => Promise<string>
  skipOnboarding: () => Promise<void>
  completeOnboarding: (description: string) => Promise<string>
  generatePersonaDraft?: (input: GeneratePersonaDraftInput) => Promise<string>
  getPersonaPresets?: () => Promise<PersonaPresetsState>
  savePersonaPreset?: (input: SavePersonaPresetInput) => Promise<PersonaPresetActionResult>
  activatePersonaPreset?: (presetId: string | null) => Promise<PersonaPresetActionResult>
  deletePersonaPreset?: (presetId: string) => Promise<PersonaPresetActionResult>
  listSessions: () => Promise<SessionSummary[]>
  searchSessions?: (request: SearchSessionsRequest) => Promise<SearchSessionsResponse>
  getSearchIndexStatus?: () => Promise<SearchIndexStatus>
  searchWorkspaceFiles?: (
    request: WorkspaceFileSearchRequest
  ) => Promise<WorkspaceFileSearchResponse>
  getHomeActivity: () => Promise<HomeActivitySummary>
  getHomeWeather?: (options?: HomeWeatherQueryOptions) => Promise<HomeWeatherSnapshot>
  searchHomeWeatherCities?: (
    query: string,
    language?: string
  ) => Promise<HomeWeatherCityCandidate[]>
  detectSystemLocation?: () => Promise<HomeWeatherSystemLocationResult>
  getCurrentSession: () => Promise<CurrentSession>
  getCurrentContextUsage: () => Promise<CurrentContextUsage>
  compactCurrentSession: (target: ManualCompactionTarget) => Promise<ManualCompactionOutcome>
  updateCurrentSessionPermissionMode: (
    permissionMode: PermissionMode,
    target: ManualCompactionTarget
  ) => Promise<CurrentSession>
  createSession: () => Promise<CurrentSession>
  forkSession: (
    sourceId: string,
    eventId: string
  ) => Promise<{ path: string; phiSessionId: string }>
  switchSession: (
    path: string,
    options?: SessionHistoryOptions
  ) => Promise<SessionSwitchResult | null>
  getSessionHistoryPage: (request: SessionHistoryPageRequest) => Promise<SessionHistoryPage | null>
  acknowledgeSession: (path: string) => Promise<SessionSummary | null>
  deleteSession: (path: string, confirmed?: true) => Promise<SessionDeleteResult<CurrentSession>>
  renameSession: (path: string, name: string) => Promise<void>
  generateSessionTitle: (path: string) => Promise<string>
  exportSession: (sessionId: string) => Promise<SessionExportResult | null>
  listProjects: () => Promise<Project[]>
  reorderProjects: (orderedIds: string[]) => Promise<Project[]>
  pickProjectDirectory: () => Promise<string | null>
  createProject: (
    name: string,
    workingDirectory: string,
    permissionMode: PermissionMode,
    memoryEnabled?: boolean
  ) => Promise<Project>
  createRemoteProject: (input: RemoteProjectCreateInput) => Promise<Project>
  retryRemoteProjectConnection: (
    request: RemoteProjectConnectionRetryRequest
  ) => Promise<RemoteProjectConnectionState>
  onRemoteProjectConnectionChanged: (
    cb: (change: RemoteProjectConnectionChange) => void
  ) => () => void
  deleteProject: (id: string) => Promise<void>
  updateProjectPermissionMode: (id: string, permissionMode: PermissionMode) => Promise<Project>
  updateProjectDefaults: (
    id: string,
    defaults: {
      defaultModel?: { providerId: string; modelId: string } | null
      defaultThinkingLevel?: ThinkingLevel | null
    }
  ) => Promise<Project>
  updateProjectMemory: (id: string, settings: ProjectMemorySettings) => Promise<Project>
  updateProjectsMemoryBatch: (
    ids: string[],
    patch: Partial<ProjectMemorySettings>
  ) => Promise<Project[]>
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
  listRemoteHosts: () => Promise<RemoteHostProfile[]>
  listRemoteProjectDirectories: (
    request: RemoteDirectoryListRequest
  ) => Promise<RemoteDirectoryListing>
  createRemoteProjectDirectory: (
    request: RemoteDirectoryCreateRequest
  ) => Promise<RemoteDirectoryCreateResult>
  listOpenSshHosts: () => Promise<OpenSshHost[]>
  saveOpenSshHost: (input: OpenSshHostInput) => Promise<RemoteHostProfile>
  saveRemoteHost: (input: RemoteHostProfileInput) => Promise<RemoteHostProfile>
  deleteRemoteHost: (id: string) => Promise<void>
  updateProjectRemoteConnection: (
    id: string,
    connectionId: string,
    patch: ProjectRemoteConnection | null
  ) => Promise<Project>
  updateProjectRemoteDefaults: (
    id: string,
    defaults: {
      defaultRemoteConnectionId?: string | null
      remoteWorkspaceRoot?: string | null
    }
  ) => Promise<Project>
  listProjectSessions: (workingDirectory: string) => Promise<SessionSummary[]>
  listProjectSessionsById: (projectId: string) => Promise<SessionSummary[]>
  createProjectSession: (
    workingDirectory: string,
    permissionMode: PermissionMode
  ) => Promise<CurrentSession>
  createRemoteProjectSession: (projectId: string) => Promise<CurrentSession>
  listAnalysisNotebooks: (cwd?: string) => Promise<AnalysisNotebookRegistry>
  initializeProjectAnalysis: (cwd: string) => Promise<AnalysisProjectInitialization>
  openAnalysisNotebook: (cwd: string, path: string) => Promise<AnalysisNotebookFile>
  refreshAnalysisNotebook: (cwd: string, path: string) => Promise<AnalysisNotebookFile>
  saveAnalysisNotebook: (
    cwd: string,
    input: SaveAnalysisNotebookInput
  ) => Promise<AnalysisNotebookFile>
  syncAnalysisNotebookDraft: (
    cwd: string,
    path: string,
    document: NotebookDocument,
    savedRevision?: string
  ) => Promise<AnalysisNotebookDraftChange>
  createAnalysisNotebook: (
    cwd: string,
    relativePath?: string,
    initialCode?: string
  ) => Promise<AnalysisNotebookFile>
  closeAnalysisNotebook: (cwd: string, path: string) => Promise<{ path: string }>
  deleteAnalysisNotebook: (
    cwd: string,
    path: string
  ) => Promise<{ path: string; relativePath: string }>
  listAnalysisKernels: (cwd?: string) => Promise<AnalysisKernelDiagnostics>
  getAnalysisJupyterStatus: (cwd: string) => Promise<JupyterServerStatus>
  getAnalysisJupyterRuntimeStatus: (cwd: string) => Promise<AnalysisJupyterRuntimeStatus>
  listAnalysisJupyterRuntimeStatuses: () => Promise<AnalysisJupyterRuntimeStatus[]>
  startAnalysisJupyter: (cwd: string) => Promise<JupyterServerStatus>
  stopAnalysisJupyter: (
    cwd: string,
    options?: { abandonUnconfirmed?: boolean }
  ) => Promise<JupyterServerStatus>
  getAnalysisNotebookSessionStatus: (
    cwd: string,
    path: string,
    document: NotebookDocument
  ) => Promise<AnalysisNotebookSessionStatus>
  ensureAnalysisNotebookSession: (
    cwd: string,
    path: string,
    document: NotebookDocument
  ) => Promise<AnalysisNotebookSessionStatus>
  closeAnalysisNotebookSession: (
    cwd: string,
    path: string
  ) => Promise<AnalysisNotebookSessionStatus>
  interruptAnalysisNotebookExecution: (
    cwd: string,
    path: string
  ) => Promise<AnalysisNotebookSessionStatus>
  executeAnalysisNotebookCell: (
    cwd: string,
    path: string,
    document: NotebookDocument,
    cellId: string
  ) => Promise<AnalysisCellExecutionResult>
  completeAnalysisNotebookCell: (
    cwd: string,
    input: AnalysisNotebookCompletionInput
  ) => Promise<AnalysisNotebookCompletionResult>
  formatAnalysisNotebookCell: (
    cwd: string,
    input: AnalysisNotebookFormatInput
  ) => Promise<AnalysisNotebookFormatResult>
  listNotebookAiGenerationJobs: () => Promise<NotebookAiGenerationJob[]>
  generateAnalysisNotebookCode: (
    cwd: string,
    path: string,
    document: NotebookDocument,
    input: AnalysisNotebookCodeGenerationInput
  ) => Promise<AnalysisNotebookCodeGenerationResult>
  onAnalysisNotebookCodeGenerationProgress: (
    cb: (progress: AnalysisNotebookCodeGenerationProgress) => void
  ) => () => void
  onAnalysisNotebookDraftChanged: (cb: (change: AnalysisNotebookDraftChange) => void) => () => void
  onAnalysisNotebookFileChanged: (cb: (change: AnalysisNotebookFileChange) => void) => () => void
  stopGeneration: () => Promise<void>
  onSessionChanged: (cb: (session: CurrentSession) => void) => () => void
  onFocusSessionFromNotification?: (
    cb: (payload: { sessionId: string; sessionPath: string }) => void
  ) => () => void
  onToolApprovalRequest: (cb: (event: ToolApprovalRequest) => void) => () => void
  onToolApprovalCancelled: (cb: (requestId?: string) => void) => () => void
  respondToolApproval: (
    requestId: string,
    approved: boolean,
    options?: ToolApprovalResponseOptions
  ) => Promise<void>
  showPendingRequests: () => Promise<void>
  pickPackageRegistryDirectory: () => Promise<string | null>
  pickPackageArchive: () => Promise<string | null>
  readPackageRegistry: (dir: string) => Promise<PackageRegistryView>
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
  installPackage: (
    dir: string,
    type: PackageManagerType,
    id: string,
    version?: string
  ) => Promise<InstalledPackageView[]>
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
  setSkillDisabled: (filePath: string, disabled: boolean, cwd?: string) => Promise<SkillSummary[]>
  deleteSkill: (filePath: string, cwd?: string) => Promise<SkillSummary[]>
  trustRemoteProjectSkill: (input: RemoteProjectAgentTrustRequest) => Promise<SkillSummary[]>
  revokeRemoteProjectSkillTrust: (input: RemoteProjectAgentTrustRequest) => Promise<SkillSummary[]>
  listPromptAgents: (cwd?: string) => Promise<PromptAgentSummary[]>
  trustRemoteProjectAgent: (input: RemoteProjectAgentTrustRequest) => Promise<PromptAgentSummary[]>
  revokeRemoteProjectAgentTrust: (
    input: RemoteProjectAgentTrustRequest
  ) => Promise<PromptAgentSummary[]>
}

export type { AgentMessage, AgentEventSummary } from './features/chat/lib/agentEventTypes'
