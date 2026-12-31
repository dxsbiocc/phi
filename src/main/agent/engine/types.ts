import type { PhiAgentEvent } from './event-types'
export type {
  PhiAgentEvent,
  PhiKnownAgentEvent,
  PhiUnknownAgentEvent,
  PhiEventMessage,
  PhiAssistantMessage,
  PhiAssistantMessageEvent,
  PhiCompactionResult,
  PhiKnownAssistantMessageEvent,
  PhiAgentEventSummary,
  PhiMessageUpdateSummary
} from './event-types'
import type { AgentRunCancelActor } from '../../../shared/agentRunNotice'
import type {
  AutoCompactionDefaults,
  AutoCompactionOverrides,
  ContextCompactionSummary,
  ContextUsageSnapshot
} from '../../../shared/contextUsageTypes'
import type { ProjectLocation } from '../../../shared/projectLocation'
import type {
  ProjectMemorySettings,
  ProjectMemorySnapshot
} from '../../../shared/projectMemoryTypes'
import type { RemoteProjectMcpRuntimeServer } from '../../../shared/remoteProjectMcpTypes'
import type { WorkMode } from '../../../shared/sessionMode'
import type { ToolPolicySnapshot } from '../../../shared/tool-policy'
import type { PhiAgentDefinition } from '../agents/definition'
import type { KernelRuntimeRef } from '../session/runtime-reference'
import type {
  DecisionModelOption,
  DecisionModelSelection,
  DecisionRequest,
  DecisionResult
} from '../../../shared/decisionTypes'

export type PhiToolSite = 'host' | 'runtime'
export type PhiToolApproval = 'read' | 'write' | 'exec'
export type PhiToolLoadMode = 'essential' | 'discoverable'

export type PhiCompactionMethod =
  'remote' | 'snapcompact' | 'handoff' | 'soft' | 'spotlight' | 'shake' | 'smolscan'

export interface PhiCompactionSettings {
  enabled: boolean
  thresholdPercent: number
  thresholdTokens: number
  methodOrder: PhiCompactionMethod[]
}
export interface ResolvedRuntimeCompactionPolicy {
  policy: PhiCompactionSettings
  defaults: AutoCompactionDefaults
}
export interface RuntimeAutoCompactionReceipt extends AutoCompactionDefaults {
  defaults?: AutoCompactionDefaults
}

export type PhiWebSearchProvider =
  | 'perplexity'
  | 'gemini'
  | 'anthropic'
  | 'codex'
  | 'xai'
  | 'zai'
  | 'exa'
  | 'tinyfish'
  | 'jina'
  | 'kagi'
  | 'tavily'
  | 'firecrawl'
  | 'brave'
  | 'kimi'
  | 'parallel'
  | 'synthetic'
  | 'searxng'
  | 'startpage'
  | 'duckduckgo'
  | 'ecosia'
  | 'google'
  | 'mojeek'
  | 'public'

export interface PhiWebSearchSettings {
  order: PhiWebSearchProvider[]
  excluded: PhiWebSearchProvider[]
  endpoint: string | undefined
  engines: string | undefined
}

export interface PhiSearxngCredentials {
  endpoint: string | undefined
  token: string | undefined
  basicUsername: string | undefined
  basicPassword: string | undefined
}

export type PhiExtensionsSourceLevel = 'user' | 'project'

export interface PhiSettings {
  compaction: {
    read(): PhiCompactionSettings
    override(values: PhiCompactionSettings): void
  }
  webSearch: {
    read(): PhiWebSearchSettings
    write(values: PhiWebSearchSettings): void
    readSearxngCredentials(): PhiSearxngCredentials
  }
  mcp: {
    read(): { enableProjectConfig: boolean; notifications: boolean }
  }
  extensions: {
    read(): { configured: string[]; sourceLevel: PhiExtensionsSourceLevel }
  }
  memory: {
    useLocalBackend(): void
  }
  flush(): Promise<void>
}

export type PhiToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'video'; videoId: string; sourcePath: string; mimeType: string }

export interface PhiToolResult<TDetails = unknown> {
  content: PhiToolContent[]
  details?: TDetails
  isError?: boolean
}

export type PhiToolImage = { type: 'image'; data: string; mimeType: string }

export interface PhiToolContext {
  /** Working directory of the calling session. */
  readonly cwd: string
  /** Whether a quoted research question occurs in a user message on this session branch. */
  containsUserQuestion?(question: string): boolean
  /** Genuine request and completed tool calls on the current branch since that user turn. */
  currentUserTurn?(): { request?: string; toolCallIds: ReadonlySet<string> }
  /**
   * Images the user attached most recently in this session, read at call time.
   * Same rules as the current `latestUserImages` in `agents/tool.ts`: look back at
   * most 3 user messages, newest first; return the images of the first one that has
   * any, at most 5; only png, jpeg, gif and webp with non-empty data.
   */
  recentUserImages(): PhiToolImage[]
}

export type PhiToolUpdate<TDetails = unknown> = (partial: PhiToolResult<TDetails>) => void

export type PhiToolConcurrency = 'shared' | 'exclusive'

export interface PhiTool<TParams = Record<string, unknown>, TDetails = unknown> {
  name: string
  label: string
  description: string
  summary?: string
  /** JSON Schema object for the tool input. */
  parameters: Record<string, unknown>
  /** Where execute() does its work (plan M4). */
  site: PhiToolSite
  strict?: boolean
  hidden?: boolean
  loadMode?: PhiToolLoadMode
  approval?: PhiToolApproval
  executionLocality?:
    | 'desktop_host_bound'
    | 'desktop_remote_safe'
    | 'remote_worker_supported'
    | 'worker_local'
    | 'target_bound'
  /** OMP tool scheduler concurrency mode (`shared` by default when omitted). */
  concurrency?: PhiToolConcurrency
  /** OMP-recognized metadata, preserved even where its current SDK bridge omits it. */
  lenientArgValidation?: boolean
  execute(
    toolCallId: string,
    params: TParams,
    onUpdate: PhiToolUpdate<TDetails> | undefined,
    ctx: PhiToolContext,
    signal?: AbortSignal
  ): Promise<PhiToolResult<TDetails>>
}

export type PhiCredentialType = 'api_key' | 'oauth'

export interface PhiStoredCredential {
  id: string
  providerId: string
  type: PhiCredentialType
  /** OAuth: email, else accountId, else providerId. API key: providerId. */
  label: string
  /** One-way identity for API keys; never contains or reveals the credential value. */
  keySha256?: string
}

export type PhiCredentialOrigin =
  | 'stored'
  | 'runtime'
  | 'environment'
  | 'fallback'
  | 'models_json_key'
  | 'models_json_command'
  | undefined

export interface PhiCredentialStatus {
  /** hasAuth || hasConcreteAuth (the stored-credential part stays with the caller). */
  available: boolean
  origin: PhiCredentialOrigin
  label: string | undefined
}

export interface PhiLoginCallbacks {
  signal?: AbortSignal
  onAuth(info: { url: string; instructions?: string }): void
  onProgress(message: string): void
  onManualCodeInput?(signal?: AbortSignal): Promise<string>
  onPrompt(prompt: {
    message: string
    placeholder?: string
    riskAcknowledgement?: boolean
  }): Promise<string>
}

export interface PhiMcpOAuthCredential {
  type: 'oauth'
  refresh: string
  access: string
  expires: number
  enterpriseUrl?: string
  projectId?: string
  email?: string
  accountId?: string
  apiEndpoint?: string
  orgId?: string
  orgName?: string
  authorizedAt?: number
  tokenUrl?: string
  clientId?: string
  clientSecret?: string
  resource?: string
  authorizationUrl?: string
}

export interface PhiAuth {
  listCredentials(authId?: string): PhiStoredCredential[]
  credentialStatus(providerId: string): PhiCredentialStatus
  hasOAuth(providerId: string): boolean
  isFromEnvironment(authId: string): boolean
  setApiKey(providerId: string, key: string): Promise<void>
  replaceApiKey(authId: string, key: string): Promise<void>
  clearApiKeys(authId: string): Promise<void>
  login(providerId: string, callbacks: PhiLoginCallbacks): Promise<void>
  logout(providerId: string): Promise<void>
  hasMcpOAuth(url: string): boolean
  hasMcpOAuthToken(url: string): boolean
  setMcpOAuth(url: string, credential: PhiMcpOAuthCredential): Promise<void>
}

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
/** Main-owned selection authority; never serialized into SDK or renderer requests. */
export interface RuntimeSelectionControl {
  readonly preferredThinkingLevel?: ThinkingLevel
  readonly signal?: AbortSignal
  assertCurrent(): void
}

export type RuntimeAuthSource =
  'stored' | 'runtime' | 'environment' | 'fallback' | 'models_json_key' | 'models_json_command'

export interface RuntimeProvider {
  id: string
  name: string
  modelKinds?: Array<'chat' | 'decision'>
  auth?: {
    apiKey?: boolean
    oauth?: boolean
    oauthTimeoutSeconds?: number
    riskWarning?: string
  }
}

export interface RuntimeCredential {
  id?: string
  providerId: string
  type?: string
  label?: string
  keySha256?: string
}

export interface RuntimeProviderUsage {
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

export interface RuntimeProviderAuthStatus {
  configured: boolean
  source?: RuntimeAuthSource
  label?: string
  usage?: RuntimeProviderUsage
  authError?: string
}

export interface RuntimeModel {
  provider: string
  id: string
  name: string
  reasoning: boolean
  supportsImages?: boolean
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>
  /** A discovered Cursor route the scoped remote gateway cannot authorize yet. */
  cursorRichRoutes?: true
  isProviderDefault?: true
  isRecommended?: true
}

export type ResourceDiagnostic = {
  type: 'error' | 'warning' | 'info'
  message: string
  path?: string
}

export interface Skill {
  name: string
  description: string
  filePath: string
  disableModelInvocation?: boolean
  sourceInfo: {
    source: string
    scope: 'user' | 'project' | 'temporary'
    origin?: string
    path?: string
    baseDir?: string
  }
  remoteProject?: {
    relativePath: string
    contentHash: string
  }
}

export interface SessionInfo {
  path: string
  id: string
  name?: string
  title?: string
  created: Date
  modified: Date
  messageCount: number
  firstMessage: string
  allMessagesText?: string
  cwd?: string
  size?: number
  status?: string
}

export type RuntimeResourceBundle = {
  extensions?: unknown
  skills: {
    skills: Skill[]
    diagnostics: ResourceDiagnostic[]
  }
  prompts?: unknown
  themes?: unknown
  agentsFiles?: unknown
  systemPrompt?: string
  appendSystemPrompt?: string[]
}

export type RuntimeSnapshot = {
  providers: Array<RuntimeProvider & { status?: RuntimeProviderAuthStatus }>
  models: RuntimeModel[]
  credentials: RuntimeCredential[]
}

export type WorkerSessionState = {
  sessionFile?: string
  messages?: unknown[]
  model?: RuntimeModel
  thinkingLevel?: ThinkingLevel
  cwd?: string
  runStatus?: 'completed' | 'cancelled'
}

export type WorkerCreateSessionResult = {
  sessionId: string
  state: WorkerSessionState
}

export type ToolApprovalRequest = {
  requestId: string
  toolCallId?: string
  readonly kernelSessionId?: string
  toolName?: string
  input?: Record<string, unknown>
  agentRunId?: string
  /** The path outside the project this call reaches; asked about in every permission mode. */
  outsideProject?: string
  readonly policyVersion?: number
  readonly policyReason?: string
  readonly policyEnforcedByKernel?: boolean
}

export type PhiHostRequestContext = {
  /** Desktop-only cancellation capability; never serialized to worker/RPC payloads. */
  readonly signal?: AbortSignal
  readonly originSessionId?: string
  readonly agentRunId?: string
  readonly toolCallId?: string
  /** Kernel host.request frame id used for cross-connection deduplication. */
  readonly frameId?: string
  /** Main-only proof from an authenticated remote host tool; never serialized from model input. */
  readonly remoteOriginAuthenticated?: true
  /** Main-only in-run RPC plan phase, proven by the signed enter_plan_mode host result. */
  readonly remotePlanPhase?: 'plan' | 'plan_execute'
  /**
   * Main-only: the request came over Phi's own kernel connection for a bound session, local or
   * SSH. The kernel owns plan state there, so the RPC-era remote proofs above do not apply.
   */
  readonly kernelOrigin?: true
  /** Kernel run id when the host request belongs to an active kernel prompt or child run. */
  readonly kernelRunId?: string
  /** Execution site resolved by the desktop broker, independent of the request cancellation signal. */
  readonly kernelExecutionHost?: 'local' | 'ssh'
}

export type PhiHostRequestHandler = (
  params: unknown,
  context: PhiHostRequestContext
) => unknown | Promise<unknown>

export type PhiSessionCreateParams = {
  sessionId: string
  /** Trusted stable UI/session identity. Present only while the kernel switch owns this end. */
  phiSessionId?: string
  cwd: string
  agentDir: string
  model?: RuntimeModel
  thinkingLevel?: ThinkingLevel
  autoCompaction?: AutoCompactionOverrides
  noTools?: 'all' | boolean
  sessionManager: {
    kind: 'persistent' | 'memory' | 'open'
    cwd: string
    path?: string
  }
  resourceOptions?: Record<string, unknown>
  enableToolApproval: boolean
  phiAgents?: PhiAgentDefinition[]
  projectBound?: boolean
  workMode?: WorkMode
  memory?: ProjectMemorySettings
  remoteProject?: {
    phiSessionId: string
    projectId: string
    location: Extract<ProjectLocation, { kind: 'ssh' }>
    contextFiles: Array<{ path: string; content: string }>
  }
  remoteProjectMcpServers?: RemoteProjectMcpRuntimeServer[]
  /** Trusted host snapshot used by the kernel on either execution host. */
  contextFiles?: Array<{ path: string; content: string }>
  /** Exact execution-domain MCP set for this session. */
  mcpServers?: Array<{ name: string; config: Record<string, unknown> }>
  /** Opaque trusted desktop binding; desktop MCP configuration and credentials stay host-side. */
  desktopMcp?: { bindingId: string }
  /** Optional managed environment bound to the main session. */
  environment?: { ref: string; pluginId?: string }
  personaMarkdown?: string
  /** Initial execution-point tool policy snapshot (sent only to kernels with minor >= 5). */
  policySnapshot?: ToolPolicySnapshot
}

export type PhiHistoryForkParams = {
  path: string
  cwd: string
  userMessages: string[]
  selectedIndex: number
}

export type PhiHistoryForkResult = {
  path: string
  kernelRuntimeRef?: KernelRuntimeRef
}

export interface SessionResourceReloadInput {
  personaMarkdown?: string
  phiAgents?: readonly PhiAgentDefinition[]
  capabilityCatalog?: {
    installedWrappers: ReadonlyArray<{
      id: string
      title: string
      summary: string
      packageId?: string
      tools?: readonly string[]
    }>
    installedPluginIds?: readonly string[]
    catalogPackages: ReadonlyArray<{
      id: string
      title: string
      summary: string
      kind?: string
      tags?: readonly string[]
      aliases?: readonly string[]
      tools?: readonly string[]
    }>
  }
}

export interface SessionResourceReloadOutcome {
  appliedInPlace: boolean
  requiresSessionRefresh?: boolean
}

export interface PhiEngine {
  /** Internal desktop capability; renderer IPC may list models but never submit decisions. */
  decisions: {
    models(params: { agentDir: string }): Promise<DecisionModelOption[]>
    evaluate(
      params: {
        agentDir: string
        sessionId: string
        model: DecisionModelSelection
        request: DecisionRequest
      },
      signal?: AbortSignal
    ): Promise<DecisionResult>
  }
  sessions: {
    create(
      params: PhiSessionCreateParams,
      control?: RuntimeSelectionControl
    ): Promise<WorkerCreateSessionResult>
    hasActiveAgentRuns?(sessionId: string): boolean
    hasActiveAsyncWork?(sessionId: string): Promise<boolean>
    reloadResourcesInPlace?(
      sessionId: string,
      input?: SessionResourceReloadInput
    ): Promise<SessionResourceReloadOutcome>
    prompt(params: {
      sessionId: string
      text: string
      options?: Record<string, unknown>
    }): Promise<WorkerSessionState>
    abort(params: { sessionId: string }): Promise<WorkerSessionState>
    dispose(params: { sessionId: string }): Promise<unknown>
    setModel(
      params: {
        sessionId: string
        agentDir: string
        model: RuntimeModel
      },
      control?: RuntimeSelectionControl
    ): Promise<WorkerSessionState>
    setThinkingLevel(
      params: {
        sessionId: string
        level: ThinkingLevel | undefined
      },
      control?: RuntimeSelectionControl
    ): Promise<WorkerSessionState>
    rename(
      params: { sessionId: string; name: string },
      control?: RuntimeSelectionControl
    ): Promise<WorkerSessionState>
    contextUsage(params: { sessionId: string }): Promise<ContextUsageSnapshot | null>
    compact(
      params: { sessionId: string },
      control?: RuntimeSelectionControl
    ): Promise<{
      summary: ContextCompactionSummary
      state: WorkerSessionState
    }>
    setAutoCompactionSettings(
      params: {
        sessionId: string
        overrides: AutoCompactionOverrides
      },
      control?: RuntimeSelectionControl
    ): Promise<unknown>
    autoCompactionSettings?(
      params: { sessionId: string },
      control?: RuntimeSelectionControl
    ): Promise<RuntimeAutoCompactionReceipt>
    enterPlanMode(params: {
      sessionId: string
      execute?: boolean
      replanRequestId?: string
    }): Promise<unknown>
    cancelPlanMode(params: { sessionId: string; replanRequestId: string }): Promise<boolean>
    has(sessionId: string): boolean
    /** In-process diagnostic for a retained routed generation; never reconnects it. */
    interruption?(sessionId: string): Error | undefined
  }
  history: {
    list(params: { agentDir: string; cwd: string }): Promise<SessionInfo[]>
    open(params: {
      agentDir: string
      path: string
      cwd?: string
    }): Promise<{ cwd?: string; sessionFile?: string }>
    fork(params: PhiHistoryForkParams): Promise<PhiHistoryForkResult>
    discardFork?(result: PhiHistoryForkResult): Promise<void>
    rename(params: { agentDir: string; path: string; name: string }): Promise<unknown>
  }
  events: {
    onSessionEvent(sessionId: string, listener: (event: PhiAgentEvent) => void): () => void
    onSessionState(sessionId: string, listener: (state: unknown) => void): () => void
    onToolApproval(sessionId: string, listener: (request: unknown) => void): () => void
    respondToolApproval(requestId: string, result: unknown): Promise<void>
  }
  models: {
    snapshot(params: { agentDir: string; refresh?: boolean }): Promise<RuntimeSnapshot>
    login(
      params: {
        agentDir: string
        providerId: string
        type: 'api_key' | 'oauth'
        key: string | undefined
        attemptId?: string
      },
      signal?: AbortSignal
    ): Promise<RuntimeSnapshot>
    logout(params: { agentDir: string; providerId: string }): Promise<RuntimeSnapshot>
    onAuthPrompt(
      listener: (request: {
        requestId: string
        attemptId: string
        providerId: string
        prompt: unknown
      }) => void
    ): () => void
    onAuthNotify(
      listener: (request: { attemptId: string; providerId: string; event: unknown }) => void
    ): () => void
    respondAuthPrompt(requestId: string, value: string): Promise<void>
    rejectAuthPrompt(requestId: string, error: unknown): Promise<void>
  }
  resources: {
    reload(params: Record<string, unknown>): Promise<RuntimeResourceBundle>
  }
  mcp: {
    configuredStdioTools(params: unknown): Promise<string[]>
    cancelConfiguredStdioTools(params: { requestKey: string }): Promise<unknown>
    featuredTools(params: { id: string; url: string; auth: unknown }): Promise<string[]>
    syncFeaturedApiKeys(params: { id: string }): Promise<unknown>
    applyConnectorEnabled(params: { name: string }): Promise<unknown>
    prepareRemoteAuth(params: {
      name: string
      attemptId: string
    }): Promise<{ serverUrl?: unknown; authorizationUrl?: unknown }>
    cancelRemoteAuth(params: { name: string; attemptId: string }): Promise<unknown>
    authorizeRemote(params: {
      name: string
      attemptId: string
      serverUrl: string
    }): Promise<unknown>
    featuredAuthStatus(params: { id: string; url: string }): Promise<boolean>
    cancelFeaturedAuth(params: { id: string }): Promise<unknown>
    authorizeFeatured(params: { id: string; url: string }): Promise<unknown>
  }
  memory: {
    read(params: {
      agentDir: string
      cwd: string
    }): Promise<Omit<ProjectMemorySnapshot, 'projectId' | 'settings'>>
    deleteLesson(params: {
      agentDir: string
      cwd: string
      index: unknown
      text: unknown
    }): Promise<Omit<ProjectMemorySnapshot, 'projectId' | 'settings'> | undefined>
    saveEmpirical(params: {
      agentDir: string
      cwd: string
      input: unknown
    }): Promise<Omit<ProjectMemorySnapshot, 'projectId' | 'settings'> | undefined>
    deleteEmpirical(params: {
      agentDir: string
      cwd: string
      id: unknown
    }): Promise<Omit<ProjectMemorySnapshot, 'projectId' | 'settings'> | undefined>
    clear(params: { agentDir: string; cwd: string }): Promise<unknown>
  }
  settings: {
    autoCompactionDefaults(params: {
      cwd: string
      agentDir: string
    }): Promise<AutoCompactionDefaults>
    webSearch: {
      get(params: { agentDir: string }): Promise<unknown>
      update(params: { agentDir: string; patch: unknown }): Promise<unknown>
      searxngEngines(params: { agentDir: string }): Promise<unknown>
      setApiKey(params: { agentDir: string; providerId: unknown; key: unknown }): Promise<unknown>
      clearApiKey(params: { agentDir: string; providerId: unknown }): Promise<unknown>
    }
  }
  agentRuns: {
    start(params: {
      sessionId: string
      agent?: string
      planStep?: true
      task: string
      researchQuestion?: string
      requestId?: string
    }): Promise<{ runId: string }>
    list(params: Record<string, never>): Promise<unknown>
    /** Desktop-only lookup of a currently verified child; never serialized as a capability. */
    resourceOwner?(
      sessionId: string,
      runId: string
    ): { readonly toolOwner: string; readonly allowedSkills: readonly string[] } | undefined
    wait?(
      params: {
        sessionId: string
        ids?: readonly string[]
        mode?: 'all' | 'any'
        timeoutMs?: number
      },
      signal?: AbortSignal
    ): Promise<unknown>
    steer(params: { sessionId: string; runId: string; message?: string }): Promise<unknown>
    stop(params: {
      sessionId: string
      runId: string
      cancelActor?: AgentRunCancelActor
      cancelReason?: string
    }): Promise<unknown>
  }
  shellJobs: {
    list(params: Record<string, never>): Promise<unknown>
    cancel(params: { sessionId: string; jobId: string }): Promise<{ ok?: boolean }>
  }
  host: {
    register(method: string, handler: PhiHostRequestHandler): () => void
  }
  stop(): Promise<void>
}
