import { CORE_SKILL_NAMES } from '../enablement/state'
import { RuntimeReferenceError } from '../session/runtime-reference'
import { agentRunCompletions } from '../plan/execution/agent-run-completions'
import { OmpModelRuntimeFacade } from './model-runtime-facade'
import type { PhiAgentDefinition } from '../agents/definition'
import type { ProjectMemorySettings } from '../../../shared/projectMemoryTypes'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProjectLocation } from '../../../shared/projectLocation'
import type { RemoteProjectMcpRuntimeServer } from '../../../shared/remoteProjectMcpTypes'
import type { WorkMode } from '../../../shared/sessionMode'
import type {
  AutoCompactionDefaults,
  AutoCompactionOverrides,
  ContextCompactionSummary,
  ContextUsageSnapshot
} from '../../../shared/contextUsageTypes'
import { getPhiEngine, ownsRemoteRuntimeSession } from '../engine/in-process-engine'
import type {
  PhiEngine,
  PhiAgentEvent,
  ResourceDiagnostic,
  RuntimeCredential,
  RuntimeModel,
  RuntimeSelectionControl,
  RuntimeAutoCompactionReceipt,
  RuntimeProvider,
  RuntimeProviderAuthStatus,
  RuntimeResourceBundle,
  Skill,
  ThinkingLevel,
  ToolApprovalRequest,
  WorkerSessionState
} from '../engine/types'
import { listActiveSkillPackages } from '../packages/store'
import { loadedPlugins } from '../plugins/loader'
import {
  getAdditionalProjectResourcePaths,
  getKnownProjectResourceBaseDir,
  getPhiAgentDir,
  type ProjectResourceName
} from '../runtime-paths'
import {
  resourceToolCallHandlers,
  selectedResourceLoader,
  trustedContextFiles,
  trustedKernelSessionIdentity,
  trustedMcpServers
} from './runtime-session-resources'
import {
  isCompiledPhiKernelRuntime,
  resolvePhiResourcesPath
} from '../../../shared/compiled-worker-selectors'
import { resolveSessionCreateModel } from './runtime-model-selection'
import { pickSessionManager } from './runtime-session-manager-selection'
import { RuntimeToolApprovalCoordinator } from './runtime-tool-approval'
export const AGENT_RUNTIME_ID = 'omp-sdk'
export const AGENT_RUNTIME_PACKAGE = '@oh-my-pi/pi-coding-agent'
const nodeRequire = createRequire(import.meta.url)

export type {
  ResourceDiagnostic,
  RuntimeAuthSource,
  RuntimeCredential,
  RuntimeModel,
  RuntimeProvider,
  RuntimeProviderAuthStatus,
  SessionInfo,
  Skill,
  ThinkingLevel
} from '../engine/types'
export { listRuntimeSessions } from './runtime-session-list'

export type AuthPrompt =
  | {
      type: 'text'
      message: string
      placeholder?: string
      signal?: AbortSignal
    }
  | {
      type: 'secret'
      message: string
      placeholder?: string
      signal?: AbortSignal
    }
  | {
      type: 'select'
      message: string
      options: ReadonlyArray<{ id: string; label: string; description?: string }>
      signal?: AbortSignal
    }
  | {
      type: 'manual_code'
      message: string
      placeholder?: string
      signal?: AbortSignal
    }

export type AuthEvent =
  | {
      type: 'info'
      message: string
      links?: ReadonlyArray<{ url: string; label?: string }>
    }
  | {
      type: 'auth_url'
      url: string
      instructions?: string
    }
  | {
      type: 'device_code'
      userCode: string
      verificationUri: string
      intervalSeconds?: number
      expiresInSeconds?: number
    }
  | {
      type: 'progress'
      message: string
    }

export type AuthInteraction = {
  attemptId?: string
  signal?: AbortSignal
  prompt(prompt: AuthPrompt): Promise<string>
  notify(event: AuthEvent): void
}

export interface ModelRuntime {
  getProviders(): RuntimeProvider[]
  getModels(): RuntimeModel[]
  getModel(providerId: string, modelId: string): RuntimeModel | undefined
  getProviderAuthStatus(providerId: string): RuntimeProviderAuthStatus
  listCredentials(): Promise<RuntimeCredential[]>
  refresh?(): Promise<void>
  login(providerId: string, type: 'api_key' | 'oauth', interaction: AuthInteraction): Promise<void>
  logout(providerId: string): Promise<void>
}

export type AgentSessionEvent = PhiAgentEvent
export type RuntimePromptOptions = {
  preflightResult?: (accepted: boolean) => void
  onCancelled?: () => void
  hostRunId?: string
  streamingBehavior?: 'followUp'
  images?: Array<{ type: 'image'; data: string; mimeType: string }>
  expandPromptTemplates?: boolean
  synthetic?: boolean
  userInitiated?: boolean
  skipCompactionCheck?: boolean
}
type ToolCallEvent = {
  type?: 'tool_call'
  toolCallId?: string
  toolName: string
  input: Record<string, unknown>
  agentRunId?: string
  outsideProject?: string
}

type ToolCallContext = {
  signal?: AbortSignal
}

type ToolCallHandler = (
  event: ToolCallEvent,
  context: ToolCallContext
) => Promise<unknown> | unknown

type ExtensionApiLike = {
  on(eventName: string, handler: ToolCallHandler | ((...args: unknown[]) => unknown)): void
}

export type InlineExtension =
  | {
      name?: string
      hidden?: boolean
      factory(api: ExtensionApiLike): void | Promise<void>
    }
  | ((api: ExtensionApiLike) => void | Promise<void>)

export type RuntimeSettingsManager = {
  cwd?: string
  agentDir?: string
  projectTrusted?: boolean
}

export type ResourceLoaderOptions = {
  cwd: string
  agentDir?: string
  settingsManager?: RuntimeSettingsManager
  additionalExtensionPaths?: string[]
  additionalSkillPaths?: string[]
  /** Exact content entry files; avoids scanning inactive sibling versions or bundled domain skills. */
  additionalSkillFiles?: string[]
  /** Trusted server-project skills supplied as metadata; content stays on the WorkspaceHost. */
  remoteProjectSkills?: Skill[]
  additionalPromptTemplatePaths?: string[]
  additionalThemePaths?: string[]
  extensionFactories?: InlineExtension[]
  noExtensions?: boolean
  noSkills?: boolean
  noPromptTemplates?: boolean
  noThemes?: boolean
  noContextFiles?: boolean
  systemPrompt?: string
  appendSystemPrompt?: string | string[]
  skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
    skills: Skill[]
    diagnostics: ResourceDiagnostic[]
  }
}

export type RuntimeSessionManagerKind = 'persistent' | 'memory' | 'open'

export interface RuntimeSessionManager {
  kind: RuntimeSessionManagerKind
  cwd: string
  path?: string
  getCwd(): string
  getSessionFile(): string | undefined
  appendSessionInfo(name: string): void
  setSessionName(
    name: string,
    source?: 'user' | 'auto',
    control?: RuntimeSelectionControl
  ): Promise<boolean>
}

export interface RuntimeResourceLoader {
  readonly __phiResourceLoader: true
  readonly options: ResourceLoaderOptions
  reload(): Promise<void>
  getExtensions(): unknown
  getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] }
  getPrompts(): unknown
  getThemes(): unknown
  getAgentsFiles(): unknown
  getSystemPrompt(): string | undefined
  getAppendSystemPrompt(): string[]
  getToolCallHandlers(): Promise<ToolCallHandler[]>
}

export interface RuntimeAgentSession {
  readonly runtimeSessionId: string
  readonly sessionManager: RuntimeSessionManager
  messages: unknown[]
  sessionFile?: string
  model?: RuntimeModel
  thinkingLevel?: ThinkingLevel
  subscribe(listener: (event: AgentSessionEvent) => void): () => void
  prompt(text: string, options?: RuntimePromptOptions): Promise<void>
  getContextUsage(): Promise<ContextUsageSnapshot | null>
  hasActiveAgentRuns?(): boolean
  compact(control?: RuntimeSelectionControl): Promise<ContextCompactionSummary>
  setAutoCompactionSettings(
    overrides: AutoCompactionOverrides,
    control?: RuntimeSelectionControl
  ): Promise<RuntimeAutoCompactionReceipt | undefined>
  getAutoCompactionSettings?(
    control?: RuntimeSelectionControl
  ): Promise<RuntimeAutoCompactionReceipt | undefined>
  abort(options?: { preserveApprovals?: boolean }): Promise<void>
  dispose(): Promise<void>
  setModel(model: RuntimeModel, control?: RuntimeSelectionControl): Promise<void>
  setThinkingLevel(
    level: ThinkingLevel | undefined,
    control?: RuntimeSelectionControl
  ): Promise<void>
}

export interface CreateAgentSessionResult {
  session: RuntimeAgentSession
  extensionsResult?: unknown
  setToolUIContext?: (...args: unknown[]) => void
  mcpManager?: unknown
  modelFallbackMessage?: string
  lspServers?: unknown[]
  startBackgroundModelDiscovery?: () => Promise<void>
  eventBus?: unknown
}

export type CreateAgentSessionOptions = {
  phiSessionId?: string
  cwd?: string
  agentDir?: string
  modelRuntime?: ModelRuntime
  model?: RuntimeModel
  thinkingLevel?: ThinkingLevel
  autoCompaction?: AutoCompactionOverrides
  noTools?: 'all' | boolean
  sessionManager?: RuntimeSessionManager
  resourceLoader?: RuntimeResourceLoader
  /** Phi agents scanned by the main process; the worker exposes each as a delegation tool. */
  phiAgents?: PhiAgentDefinition[]
  /** Restrict explicit file paths in project sessions to the selected project. */
  projectBound?: boolean
  workMode?: WorkMode
  /** The project's memory policy; absent for sessions outside a project. */
  memory?: ProjectMemorySettings
  remoteProject?: {
    phiSessionId: string
    projectId: string
    location: Extract<ProjectLocation, { kind: 'ssh' }>
    contextFiles: Array<{ path: string; content: string }>
  }
  /** Main-process verified, trusted server-project MCP snapshot. */
  remoteProjectMcpServers?: RemoteProjectMcpRuntimeServer[]
  contextFiles?: Array<{ path: string; content: string }>
  mcpServers?: Array<{ name: string; config: Record<string, unknown> }>
  desktopMcp?: { bindingId: string }
  /** Optional managed environment bound to the main session. */
  environment?: { ref: string; pluginId?: string }
  /** Phi-managed user persona, injected explicitly into the main system prompt. */
  personaMarkdown?: string
}

function dedupePaths(paths: string[]): string[] {
  return [...new Set(paths)]
}

function firstExistingPath(paths: string[]): string {
  const candidates = dedupePaths(paths)
  return candidates.find((path) => existsSync(path)) ?? candidates[0]
}

function resourceDirCandidates(resourceName: string, appPath?: string): string[] {
  const candidates: string[] = []

  if (appPath) {
    let current = resolve(appPath)
    for (let depth = 0; depth < 4; depth += 1) {
      candidates.push(join(current, 'resources', resourceName))
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }

  candidates.push(join(process.cwd(), 'resources', resourceName))
  return candidates
}

type ElectronAppLike = { isPackaged: boolean; getAppPath(): string }

function loadElectronApp(): ElectronAppLike | undefined {
  // Outside Electron, `electron` is either the dev package (exporting the
  // binary path as a string) or, in a packaged app's bun worker, absent.
  try {
    const electronModule = nodeRequire('electron') as { app?: ElectronAppLike } | string
    return typeof electronModule === 'object' ? electronModule.app : undefined
  } catch {
    return undefined
  }
}

export function getBundledResourceDir(resourceName: string): string {
  const electronApp = loadElectronApp()
  if (!electronApp) {
    const res = resolvePhiResourcesPath()
    const paths = res ? [join(res, 'app.asar.unpacked', 'resources', resourceName)] : []
    if (res) paths.push(join(res, 'resources', resourceName))
    paths.push(...resourceDirCandidates(resourceName))
    if (!isCompiledPhiKernelRuntime(import.meta.url)) {
      paths.push(fileURLToPath(new URL(`../../../../resources/${resourceName}`, import.meta.url)))
    }
    return firstExistingPath(paths)
  }

  if (!electronApp.isPackaged) {
    return firstExistingPath(resourceDirCandidates(resourceName, electronApp.getAppPath()))
  }

  return firstExistingPath([
    join(process.resourcesPath, 'app.asar.unpacked', 'resources', resourceName),
    ...resourceDirCandidates(resourceName, electronApp.getAppPath())
  ])
}

export function getBundledSkillsDir(): string {
  return getBundledResourceDir('skills')
}

export function getCoreAuthoringSkillDir(): string {
  return join(getBundledSkillsDir(), 'create-wrapper')
}

export function getCoreSkillDirs(): string[] {
  const root = getBundledSkillsDir()
  return CORE_SKILL_NAMES.map((name) => join(root, name))
}

export function getBundledPalettesDir(): string {
  return getBundledResourceDir('palettes')
}

/** Phi's own bundled agent definitions (`resources/agents`). */
export function getBundledAgentsDir(): string {
  return getBundledResourceDir('agents')
}

function pathIsInside(path: string, root: string): boolean {
  const relativePath = relative(resolve(root), resolve(path))
  return (
    relativePath === '' ||
    (!!relativePath && !relativePath.startsWith('..') && !isAbsolute(relativePath))
  )
}

function installedPluginSkillDirectories(
  agentDir?: string,
  projectDir?: string
): Array<{ dir: string; id: string }> {
  const availableProjectDir = projectDir && existsSync(projectDir) ? projectDir : undefined
  return loadedPlugins({
    agentDir,
    ...(availableProjectDir ? { projectDir: availableProjectDir } : {})
  }).flatMap((plugin) => plugin.components.skills.map((dir) => ({ dir, id: plugin.id })))
}

function runtimeSkillDirectories(agentDir?: string, projectDir?: string): string[] {
  return [
    ...listActiveSkillPackages(agentDir).map((entry) => entry.dir),
    ...getCoreSkillDirs(),
    ...installedPluginSkillDirectories(agentDir, projectDir).map((plugin) => plugin.dir)
  ]
}

function appendExistingContentSkillPaths(
  paths: string[] | undefined,
  agentDir?: string,
  projectDir?: string
): string[] | undefined {
  const bundledPaths = runtimeSkillDirectories(agentDir, projectDir)
    .map((directory) => join(directory, 'SKILL.md'))
    .filter((path) => existsSync(path))
  const merged = dedupePaths([...bundledPaths, ...(paths ?? [])])
  return merged.length > 0 ? merged : paths
}

function appendExistingProjectResourcePaths(
  paths: string[] | undefined,
  cwd: string,
  resourceName: ProjectResourceName
): string[] | undefined {
  const projectPaths = getAdditionalProjectResourcePaths(cwd, resourceName).filter((path) =>
    existsSync(path)
  )
  const merged = dedupePaths([...projectPaths, ...(paths ?? [])])
  return merged.length > 0 ? merged : paths
}

function markBundledSystemSkills(options: ResourceLoaderOptions): ResourceLoaderOptions {
  const existingOverride = options.skillsOverride

  return {
    ...options,
    skillsOverride: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
      const resolved = existingOverride ? existingOverride(base) : base
      const bundledRoot = getBundledSkillsDir()
      const pluginRoots = installedPluginSkillDirectories(options.agentDir, options.cwd)
      const installedPackages = listActiveSkillPackages(options.agentDir)
      const coreSkillRoots = getCoreSkillDirs()
      const skills = resolved.skills.map((skill) => {
        const installedPackage = installedPackages.find(({ dir }) =>
          pathIsInside(skill.filePath, dir)
        )
        if (installedPackage) {
          return {
            ...skill,
            sourceInfo: {
              ...skill.sourceInfo,
              path: skill.filePath,
              source: 'installed-package',
              scope: 'user' as const,
              origin: installedPackage.id,
              baseDir: installedPackage.dir
            }
          }
        }

        if (pathIsInside(skill.filePath, bundledRoot)) {
          return {
            ...skill,
            sourceInfo: {
              ...skill.sourceInfo,
              path: skill.filePath,
              source: 'bundled',
              scope: 'user' as const,
              origin: 'resources',
              baseDir: bundledRoot
            }
          }
        }

        const plugin = pluginRoots.find(({ dir }) => pathIsInside(skill.filePath, dir))
        if (!plugin) return skill

        return {
          ...skill,
          sourceInfo: {
            ...skill.sourceInfo,
            path: skill.filePath,
            source: 'phi-plugin',
            scope: 'user' as const,
            origin: plugin.id,
            baseDir: plugin.dir
          }
        }
      })

      return {
        ...resolved,
        skills: skills.filter(
          (skill) =>
            !pathIsInside(skill.filePath, bundledRoot) ||
            coreSkillRoots.some((root) => pathIsInside(skill.filePath, root))
        )
      }
    }
  }
}

function markPhiProjectSkills(options: ResourceLoaderOptions): ResourceLoaderOptions {
  const existingOverride = options.skillsOverride

  return {
    ...options,
    skillsOverride: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
      const resolved = existingOverride ? existingOverride(base) : base

      return {
        ...resolved,
        skills: resolved.skills.map((skill) => {
          const baseDir = getKnownProjectResourceBaseDir(options.cwd, 'skills', skill.filePath)
          if (!baseDir) return skill

          return {
            ...skill,
            sourceInfo: {
              ...skill.sourceInfo,
              path: skill.filePath,
              source: 'local',
              scope: 'project',
              origin: 'top-level',
              baseDir
            }
          }
        })
      }
    }
  }
}

function withPhiProjectResources(options: ResourceLoaderOptions): ResourceLoaderOptions {
  return markPhiProjectSkills(
    markBundledSystemSkills({
      ...options,
      additionalExtensionPaths: appendExistingProjectResourcePaths(
        options.additionalExtensionPaths,
        options.cwd,
        'extensions'
      ),
      additionalPromptTemplatePaths: appendExistingProjectResourcePaths(
        options.additionalPromptTemplatePaths,
        options.cwd,
        'prompts'
      ),
      additionalSkillFiles: appendExistingContentSkillPaths(
        options.additionalSkillFiles,
        options.agentDir,
        options.cwd
      ),
      additionalSkillPaths: appendExistingProjectResourcePaths(
        options.additionalSkillPaths,
        options.cwd,
        'skills'
      ),
      additionalThemePaths: appendExistingProjectResourcePaths(
        options.additionalThemePaths,
        options.cwd,
        'themes'
      )
    })
  )
}

function serializableResourceOptions(options: ResourceLoaderOptions): Record<string, unknown> {
  return {
    cwd: options.cwd,
    agentDir: options.agentDir,
    additionalExtensionPaths: options.additionalExtensionPaths,
    additionalSkillPaths: options.additionalSkillPaths,
    additionalSkillFiles: options.additionalSkillFiles,
    remoteProjectSkills: options.remoteProjectSkills,
    additionalPromptTemplatePaths: options.additionalPromptTemplatePaths,
    additionalThemePaths: options.additionalThemePaths,
    noExtensions: options.noExtensions,
    noSkills: options.noSkills,
    noPromptTemplates: options.noPromptTemplates,
    noThemes: options.noThemes,
    noContextFiles: options.noContextFiles,
    systemPrompt: options.systemPrompt,
    appendSystemPrompt: options.appendSystemPrompt
  }
}

function isAutoCompactionFields(
  value: unknown
): value is { enabled: boolean; thresholdPercent: number; thresholdTokens: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'enabled' in value &&
    typeof value.enabled === 'boolean' &&
    'thresholdPercent' in value &&
    typeof value.thresholdPercent === 'number' &&
    'thresholdTokens' in value &&
    typeof value.thresholdTokens === 'number'
  )
}

function toAutoCompactionReceipt(result: unknown): RuntimeAutoCompactionReceipt | undefined {
  if (!isAutoCompactionFields(result)) return undefined
  const defaults =
    'defaults' in result && isAutoCompactionFields(result.defaults)
      ? {
          enabled: result.defaults.enabled,
          thresholdPercent: result.defaults.thresholdPercent,
          thresholdTokens: result.defaults.thresholdTokens
        }
      : undefined
  return {
    enabled: result.enabled,
    thresholdPercent: result.thresholdPercent,
    thresholdTokens: result.thresholdTokens,
    ...(defaults ? { defaults } : {})
  }
}

function applySessionState(session: RuntimeAgentSessionProxy, state: WorkerSessionState): void {
  session.sessionFile = state.sessionFile
  session.messages = Array.isArray(state.messages) ? state.messages : session.messages
  session.model = state.model
  session.thinkingLevel = state.thinkingLevel
  if (state.cwd) session.sessionManager.cwd = state.cwd
}

function runtimePromptOptionsForWorker(
  options: RuntimePromptOptions | undefined
): Record<string, unknown> | undefined {
  if (!options) return undefined
  const promptOptions = {
    ...(typeof options.hostRunId === 'string' ? { hostRunId: options.hostRunId } : {}),
    ...(options.streamingBehavior === 'followUp' ? { streamingBehavior: 'followUp' } : {}),
    ...(options.images?.length ? { images: options.images } : {}),
    ...(typeof options.expandPromptTemplates === 'boolean'
      ? { expandPromptTemplates: options.expandPromptTemplates }
      : {}),
    ...(typeof options.synthetic === 'boolean' ? { synthetic: options.synthetic } : {}),
    ...(typeof options.userInitiated === 'boolean' ? { userInitiated: options.userInitiated } : {}),
    ...(typeof options.skipCompactionCheck === 'boolean'
      ? { skipCompactionCheck: options.skipCompactionCheck }
      : {})
  }
  return Object.keys(promptOptions).length > 0 ? promptOptions : undefined
}

class RuntimeResourceLoaderProxy implements RuntimeResourceLoader {
  readonly __phiResourceLoader = true
  readonly options: ResourceLoaderOptions
  private readonly engine = getPhiEngine()
  private bundle: RuntimeResourceBundle = {
    skills: {
      skills: [],
      diagnostics: []
    }
  }
  private handlerPromise: Promise<ToolCallHandler[]> | null = null

  constructor(options: ResourceLoaderOptions) {
    this.options = withPhiProjectResources(options)
  }

  async reload(): Promise<void> {
    const bundle = await this.engine.resources.reload(serializableResourceOptions(this.options))
    this.bundle = {
      ...bundle,
      skills: this.options.skillsOverride
        ? this.options.skillsOverride(bundle.skills)
        : bundle.skills
    }
  }

  getExtensions(): unknown {
    return this.bundle.extensions
  }

  getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
    return this.bundle.skills
  }

  getPrompts(): unknown {
    return this.bundle.prompts
  }

  getThemes(): unknown {
    return this.bundle.themes
  }

  getAgentsFiles(): unknown {
    return this.bundle.agentsFiles
  }

  getSystemPrompt(): string | undefined {
    return this.bundle.systemPrompt
  }

  getAppendSystemPrompt(): string[] {
    return this.bundle.appendSystemPrompt ?? []
  }

  async getToolCallHandlers(): Promise<ToolCallHandler[]> {
    this.handlerPromise ??= collectToolCallHandlers(this.options.extensionFactories)
    return this.handlerPromise
  }
}

class RuntimeSessionManagerProxy implements RuntimeSessionManager {
  constructor(
    public kind: RuntimeSessionManagerKind,
    public cwd: string,
    public path?: string
  ) {}

  getCwd(): string {
    return this.cwd
  }

  getSessionFile(): string | undefined {
    return this.path
  }

  appendSessionInfo(name: string): void {
    void this.setSessionName(name)
  }

  async setSessionName(name: string): Promise<boolean> {
    if (!this.path) return false
    await getPhiEngine().history.rename({
      agentDir: getPhiAgentDir(),
      path: this.path,
      name
    })
    return true
  }
}

class ActiveRuntimeSessionManagerProxy extends RuntimeSessionManagerProxy {
  constructor(
    base: RuntimeSessionManager,
    private readonly engine: PhiEngine,
    private readonly sessionId: string
  ) {
    super(base.kind, base.cwd, base.path)
  }

  override appendSessionInfo(name: string): void {
    void this.setSessionName(name)
  }

  override async setSessionName(
    name: string,
    _source?: 'user' | 'auto',
    control?: RuntimeSelectionControl
  ): Promise<boolean> {
    control?.assertCurrent()
    const state = await this.engine.sessions.rename({ sessionId: this.sessionId, name }, control)
    control?.assertCurrent()
    this.path = state.sessionFile ?? this.path
    if (state.cwd) this.cwd = state.cwd
    return true
  }
}

function isNonRecoverableInterruption(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    if ((current as { code?: unknown }).code === 'NOT_CONTROLLER') return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

export class RuntimeAgentSessionProxy implements RuntimeAgentSession {
  readonly runtimeSessionId: string
  messages: unknown[] = []
  sessionFile?: string
  model?: RuntimeModel
  thinkingLevel?: ThinkingLevel
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>()
  private readonly cleanupFns: Array<() => void> = []
  private readonly approvalAbortController = new AbortController()
  private readonly toolApprovals: RuntimeToolApprovalCoordinator
  private recovery: Promise<void> | null = null
  private recoveryController: AbortController | null = null
  private disposed = false
  readonly sessionManager: RuntimeSessionManager

  constructor(
    private readonly engine: PhiEngine,
    private readonly sessionId: string,
    sessionManager: RuntimeSessionManager,
    state: WorkerSessionState,
    toolCallHandlers: ToolCallHandler[],
    private readonly recreate?: (
      current: RuntimeAgentSessionProxy,
      control?: RuntimeSelectionControl
    ) => Promise<WorkerSessionState>
  ) {
    this.runtimeSessionId = sessionId
    this.toolApprovals = new RuntimeToolApprovalCoordinator(
      engine,
      sessionId,
      toolCallHandlers,
      this.approvalAbortController.signal
    )
    this.sessionManager = new ActiveRuntimeSessionManagerProxy(sessionManager, engine, sessionId)
    applySessionState(this, state)
    this.cleanupFns.push(
      engine.events.onSessionEvent(sessionId, (event) => {
        this.toolApprovals.handleSessionEvent(event)
        for (const listener of this.listeners) {
          listener(event)
        }
      })
    )
    this.cleanupFns.push(
      engine.events.onSessionState(sessionId, (nextState) => {
        applySessionState(this, nextState as WorkerSessionState)
      })
    )
    this.cleanupFns.push(
      engine.events.onToolApproval(sessionId, (request) => {
        void this.resolveToolApproval(request as ToolApprovalRequest)
      })
    )
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Sessions live only in the worker's memory. If the worker exited since this session
   * was created (crash, idle stop), rebuild it in the new worker under the same id —
   * resuming from the session file — instead of failing every later call with
   * "Unknown session".
   */
  private async ensureLive(options?: { allowExplicitRecovery?: boolean }): Promise<void> {
    if (this.disposed) {
      throw new RuntimeReferenceError('CANCELLED', '会话已关闭')
    }
    if (!this.recreate || this.engine.sessions.has(this.sessionId)) return
    const allowExplicitRecovery = options?.allowExplicitRecovery === true
    const interruption = this.engine.sessions.interruption?.(this.sessionId)
    if (interruption && (!allowExplicitRecovery || isNonRecoverableInterruption(interruption))) {
      throw interruption
    }
    if (!allowExplicitRecovery && ownsRemoteRuntimeSession(this.sessionId))
      throw new RuntimeReferenceError(
        'REMOTE_OPERATION_REQUIRED',
        '远程运行已中断，需要显式恢复原会话'
      )
    if (!this.recovery) {
      const controller = new AbortController()
      this.recoveryController = controller
      const control: RuntimeSelectionControl = {
        signal: controller.signal,
        assertCurrent: () => {
          if (this.disposed || controller.signal.aborted) {
            throw (
              controller.signal.reason ??
              new RuntimeReferenceError('CANCELLED', '远程会话恢复已取消')
            )
          }
        }
      }
      this.recovery = (async () => {
        if (interruption) {
          await this.engine.sessions.dispose({ sessionId: this.sessionId }).catch(() => undefined)
        }
        control.assertCurrent()
        const state = await this.recreate!(this, control)
        if (this.disposed || controller.signal.aborted) {
          await this.engine.sessions.dispose({ sessionId: this.sessionId }).catch(() => undefined)
          control.assertCurrent()
        }
        applySessionState(this, state)
      })().finally(() => {
        if (this.recoveryController === controller) {
          this.recoveryController = null
        }
        this.recovery = null
      })
    }
    await this.recovery
  }

  async prompt(text: string, options?: RuntimePromptOptions): Promise<void> {
    await this.ensureLive({ allowExplicitRecovery: true })
    options?.preflightResult?.(true)
    const state = await this.engine.sessions.prompt({
      sessionId: this.sessionId,
      text,
      options: runtimePromptOptionsForWorker(options)
    })
    applySessionState(this, state)
    if (state.runStatus === 'cancelled') {
      options?.onCancelled?.()
    }
  }

  async getContextUsage(): Promise<ContextUsageSnapshot | null> {
    await this.ensureLive()
    return this.engine.sessions.contextUsage({ sessionId: this.sessionId })
  }

  hasActiveAgentRuns(): boolean {
    return this.engine.sessions.hasActiveAgentRuns?.(this.sessionId) ?? false
  }

  async compact(control?: RuntimeSelectionControl): Promise<ContextCompactionSummary> {
    control?.assertCurrent()
    await this.ensureLive()
    control?.assertCurrent()
    const result = await this.engine.sessions.compact({ sessionId: this.sessionId }, control)
    control?.assertCurrent()
    applySessionState(this, result.state)
    return result.summary
  }

  async setAutoCompactionSettings(
    overrides: AutoCompactionOverrides,
    control?: RuntimeSelectionControl
  ): Promise<RuntimeAutoCompactionReceipt | undefined> {
    control?.assertCurrent()
    await this.ensureLive()
    control?.assertCurrent()
    const result = await this.engine.sessions.setAutoCompactionSettings(
      { sessionId: this.sessionId, overrides },
      control
    )
    control?.assertCurrent()
    return toAutoCompactionReceipt(result)
  }
  async getAutoCompactionSettings(
    control?: RuntimeSelectionControl
  ): Promise<RuntimeAutoCompactionReceipt | undefined> {
    control?.assertCurrent()
    if (!this.engine.sessions.autoCompactionSettings) return undefined
    const result = await this.engine.sessions.autoCompactionSettings(
      { sessionId: this.sessionId },
      control
    )
    control?.assertCurrent()
    return result
  }

  async abort(options?: { preserveApprovals?: boolean }): Promise<void> {
    if (!options?.preserveApprovals) this.toolApprovals.cancelInFlight('Session aborted')
    this.recoveryController?.abort(new RuntimeReferenceError('CANCELLED', 'Session aborted'))
    // A session the worker no longer holds has nothing running to abort.
    if (
      this.recreate &&
      !this.engine.sessions.has(this.sessionId) &&
      !ownsRemoteRuntimeSession(this.sessionId)
    )
      return
    const state = await this.engine.sessions.abort({ sessionId: this.sessionId })
    applySessionState(this, state)
  }
  async dispose(): Promise<void> {
    this.disposed = true
    this.recoveryController?.abort(
      new RuntimeReferenceError('CANCELLED', 'Runtime session disposed')
    )
    agentRunCompletions.abandonSession(this.runtimeSessionId, 'Runtime session disposed')
    this.toolApprovals.dispose()
    this.approvalAbortController.abort()
    for (const cleanup of this.cleanupFns.splice(0)) cleanup()
    if (
      this.recreate &&
      !this.engine.sessions.has(this.sessionId) &&
      !ownsRemoteRuntimeSession(this.sessionId)
    )
      return
    await this.engine.sessions.dispose({ sessionId: this.sessionId })
  }

  async setModel(model: RuntimeModel, control?: RuntimeSelectionControl): Promise<void> {
    control?.assertCurrent()
    await this.ensureLive()
    control?.assertCurrent()
    const state = await this.engine.sessions.setModel(
      {
        sessionId: this.sessionId,
        agentDir: getPhiAgentDir(),
        model
      },
      control
    )
    control?.assertCurrent()
    applySessionState(this, state)
  }

  async setThinkingLevel(
    level: ThinkingLevel | undefined,
    control?: RuntimeSelectionControl
  ): Promise<void> {
    control?.assertCurrent()
    await this.ensureLive()
    control?.assertCurrent()
    const state = await this.engine.sessions.setThinkingLevel(
      { sessionId: this.sessionId, level },
      control
    )
    control?.assertCurrent()
    applySessionState(this, state)
  }

  private resolveToolApproval(request: ToolApprovalRequest): Promise<void> {
    return this.toolApprovals.resolve(request)
  }
}

async function collectToolCallHandlers(
  extensionFactories: InlineExtension[] | undefined
): Promise<ToolCallHandler[]> {
  const handlers: ToolCallHandler[] = []
  if (!extensionFactories) return handlers

  const api: ExtensionApiLike = {
    on(eventName: string, handler: (...args: unknown[]) => unknown): void {
      if (eventName === 'tool_call') {
        handlers.push(handler as ToolCallHandler)
      }
    }
  }

  for (const extension of extensionFactories) {
    const factory = typeof extension === 'function' ? extension : extension.factory
    await factory(api)
  }

  return handlers
}

export function createModelRuntime(agentDir = getPhiAgentDir()): Promise<ModelRuntime> {
  return OmpModelRuntimeFacade.create(agentDir)
}

export function readAutoCompactionDefaults(
  cwd: string,
  agentDir = getPhiAgentDir()
): Promise<AutoCompactionDefaults> {
  return getPhiEngine().settings.autoCompactionDefaults({ cwd, agentDir })
}

export async function createRuntimeAgentSession(
  options: CreateAgentSessionOptions = {},
  control?: RuntimeSelectionControl
): Promise<CreateAgentSessionResult> {
  control?.assertCurrent()
  control?.signal?.throwIfAborted()
  const cwd = options.cwd ?? process.cwd()
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const engine = getPhiEngine()
  const resourceLoader = selectedResourceLoader(options.resourceLoader)
  const toolCallHandlers = await resourceToolCallHandlers(resourceLoader)
  const fallbackManager = createRuntimeSessionManager(cwd)
  const sessionManager = pickSessionManager(options.sessionManager, fallbackManager)
  const createParams = {
    sessionId: randomUUID(),
    ...trustedKernelSessionIdentity(options),
    cwd,
    agentDir,
    model: await resolveSessionCreateModel(options),
    thinkingLevel: options.thinkingLevel,
    autoCompaction: options.autoCompaction,
    noTools: options.noTools,
    sessionManager: {
      kind: sessionManager.kind,
      cwd: sessionManager.cwd,
      path: sessionManager.path
    },
    resourceOptions: resourceLoader
      ? serializableResourceOptions(resourceLoader.options)
      : undefined,
    enableToolApproval: toolCallHandlers.length > 0,
    phiAgents: options.phiAgents,
    projectBound: options.projectBound,
    workMode: options.workMode,
    memory: options.memory,
    remoteProject: options.remoteProject,
    remoteProjectMcpServers: options.remoteProjectMcpServers,
    contextFiles: trustedContextFiles(options, resourceLoader),
    mcpServers: trustedMcpServers(options),
    desktopMcp: options.desktopMcp,
    environment: options.environment,
    personaMarkdown: options.personaMarkdown
  }
  control?.assertCurrent()
  control?.signal?.throwIfAborted()
  const created = await engine.sessions.create(createParams, control)
  try {
    control?.assertCurrent()
    control?.signal?.throwIfAborted()
  } catch (error) {
    await engine.sessions.dispose({ sessionId: created.sessionId }).catch(() => undefined)
    throw error
  }
  // Same params with the session's current model/thinking level, reopening its file when
  // one exists so the conversation carries over into a replacement worker.
  const recreate = async (
    current: RuntimeAgentSession,
    recoveryControl?: RuntimeSelectionControl
  ): Promise<WorkerSessionState> => {
    const file = current.sessionFile
    const isRemote = Boolean(createParams.remoteProject)
    const resumable =
      sessionManager.kind !== 'memory' && Boolean(file) && (isRemote || existsSync(file!))
    const result = await engine.sessions.create(
      {
        ...createParams,
        model: current.model ?? createParams.model,
        thinkingLevel: current.thinkingLevel ?? createParams.thinkingLevel,
        sessionManager: resumable
          ? { kind: 'open', cwd: current.sessionManager.getCwd(), path: file! }
          : createParams.sessionManager
      },
      recoveryControl
    )
    return result.state
  }
  const session = new RuntimeAgentSessionProxy(
    engine,
    created.sessionId,
    sessionManager,
    created.state,
    toolCallHandlers,
    recreate
  )

  return {
    session,
    setToolUIContext: () => undefined
  }
}

export function createRuntimeResourceLoader(options: ResourceLoaderOptions): RuntimeResourceLoader {
  return new RuntimeResourceLoaderProxy(options)
}

export function createRuntimeSettingsManager(
  cwd?: string,
  agentDir?: string,
  options?: { projectTrusted?: boolean }
): RuntimeSettingsManager {
  return {
    cwd,
    agentDir,
    projectTrusted: options?.projectTrusted
  }
}

export function createRuntimeSessionManager(cwd: string): RuntimeSessionManager {
  return new RuntimeSessionManagerProxy('persistent', cwd)
}

export function createInMemoryRuntimeSessionManager(cwd: string): RuntimeSessionManager {
  return new RuntimeSessionManagerProxy('memory', cwd)
}

export async function openRuntimeSessionManager(
  path: string,
  cwd?: string
): Promise<RuntimeSessionManager> {
  const result = await getPhiEngine().history.open({
    agentDir: getPhiAgentDir(),
    path,
    cwd
  })
  return new RuntimeSessionManagerProxy(
    'open',
    result.cwd ?? cwd ?? process.cwd(),
    result.sessionFile ?? path
  )
}
