import type { ContextUsageSnapshot } from '../../../shared/contextUsageTypes'
import type { ToolPolicySnapshot } from '../../../shared/tool-policy'
import type { AgentRunCancelActor } from '../../../shared/agentRunNotice'
import type { PlanRunReplanRequest, PlanRunState } from '../../../shared/planRunTypes'
import type {
  AutoCompactionDefaults,
  AutoCompactionOverrides,
  ContextCompactionSummary
} from '../../../shared/contextUsageTypes'
import type { PhiAgentEvent } from './event-types'
import type {
  PhiEngine,
  PhiHistoryForkParams,
  PhiHistoryForkResult,
  PhiSessionCreateParams,
  WorkerSessionState,
  RuntimeModel,
  RuntimeSelectionControl,
  SessionResourceReloadInput,
  SessionResourceReloadOutcome,
  ThinkingLevel
} from './types'
import type { RuntimeAutoCompactionReceipt } from './types'
import { writeAppLog } from '../app-logger'
import {
  findPhiSessionById,
  listPhiSessions,
  listPhiSessionsForCwd,
  updateSessionManifest
} from '../session/session-store'
import { phiSessionIdFromPath } from '../session/sessions'
import { excludesManifestLocalJournalPath } from '../session/manifest-file'
import { RuntimeReferenceError } from '../session/runtime-reference'
import {
  createRoutedSink,
  observeRouted,
  RoutedApprovalCoordinator,
  RoutedHostRegistry
} from './routed-host-registry'
import {
  removeCachedActiveAgentRun,
  syncCachedActiveAgentRunsFromEvent
} from './routed-active-agent-runs'

export type ApprovalDeliveryOutcome =
  | { readonly status: 'confirmed' }
  | { readonly status: 'transient'; readonly reason: string }
  | { readonly status: 'terminal'; readonly code: string; readonly reason: string }

export interface RoutedSessionReconnectInfo {
  readonly sameInstance: boolean
  readonly kernelInstanceId?: string
  readonly protocolMinor: number
  readonly pendingApprovalIds?: readonly string[]
  readonly snapshotEpoch?: number
}

export class RemoteSessionCapabilityError extends Error {
  constructor(readonly operation: string) {
    super(`远程会话尚未实现 ${operation}；当前操作已停止`)
    this.name = 'RemoteSessionCapabilityError'
  }
}

export interface RoutedPlanRunOperations {
  list(): Promise<PlanRunState[]>
  get(runId: string): Promise<PlanRunState | null>
  stop(runId: string): Promise<PlanRunState>
  retryStep(runId: string, stepId: string, guidance?: string): Promise<PlanRunState>
  skipStep(runId: string, stepId: string): Promise<PlanRunState>
  requestReplan(runId: string): Promise<PlanRunReplanRequest>
  /** Clear a pending replan request; false while the conversation turn is still running. */
  cancelReplan(requestId: string): Promise<boolean>
}

export type ToolPolicySetOutcome = {
  readonly accepted: boolean
  readonly version: number
  readonly resolvedApprovalIds?: string[]
}

export interface RoutedSessionDriver {
  hasActiveAgentRuns?(): boolean
  hasActiveAsyncWork?(): Promise<boolean>
  reloadResourcesInPlace?(input?: SessionResourceReloadInput): Promise<SessionResourceReloadOutcome>
  readonly agentRuns?: {
    start?(params: {
      agent?: string
      planStep?: true
      task: string
      researchQuestion?: string
      requestId: string
    }): Promise<{ runId: string }>
    list(): readonly Record<string, unknown>[] | Promise<readonly Record<string, unknown>[]>
    resourceOwner(
      runId: string
    ): { readonly toolOwner: string; readonly allowedSkills: readonly string[] } | undefined
    steer(runId: string, message: string): Promise<void>
    stop(
      runId: string,
      options?: { cancelActor?: AgentRunCancelActor; cancelReason?: string }
    ): Promise<unknown>
    wait(options: {
      ids?: readonly string[]
      mode?: 'all' | 'any'
      timeoutMs?: number
      signal?: AbortSignal
    }): Promise<unknown>
  }
  readonly shellJobs?: {
    list(): readonly Record<string, unknown>[] | Promise<readonly Record<string, unknown>[]>
    cancel(jobId: string): Promise<{ ok?: boolean }>
  }
  readonly planRuns?: RoutedPlanRunOperations
  autoCompactionSettings?(control?: RuntimeSelectionControl): Promise<RuntimeAutoCompactionReceipt>
  compact?(
    control?: RuntimeSelectionControl
  ): Promise<{ summary: ContextCompactionSummary; state: WorkerSessionState }>
  setAutoCompactionSettings?(
    overrides: AutoCompactionOverrides,
    control?: RuntimeSelectionControl
  ): Promise<AutoCompactionDefaults>
  readonly isLive: boolean
  kernelInstanceId?(): string | undefined
  kernelSessionId?(): string
  protocolMinor?(): number
  interruption?(): Error | undefined
  state(): WorkerSessionState
  prompt(text: string, options?: Record<string, unknown>): Promise<WorkerSessionState>
  followUp(text: string, options?: Record<string, unknown>): Promise<WorkerSessionState>
  contextUsage(): Promise<ContextUsageSnapshot | null>
  rename(name: string, control?: RuntimeSelectionControl): Promise<WorkerSessionState>
  setModel?(model: RuntimeModel, control?: RuntimeSelectionControl): Promise<WorkerSessionState>
  setThinkingLevel?(
    level: ThinkingLevel | undefined,
    control?: RuntimeSelectionControl
  ): Promise<WorkerSessionState>
  enterPlanMode?(execute?: boolean): Promise<unknown>
  cancelPlanMode?(replanRequestId?: string): Promise<boolean>
  setToolPolicy?(
    snapshot: ToolPolicySnapshot,
    rebuild?: () => ToolPolicySnapshot | undefined
  ): Promise<ToolPolicySetOutcome>
  syncToolPolicyNow?(
    snapshot?: ToolPolicySnapshot,
    rebuild?: () => ToolPolicySnapshot | undefined
  ): Promise<ToolPolicySetOutcome>
  flushPendingPolicySync?(): Promise<void>
  respondToolApproval?(requestId: string, result: unknown): Promise<void | ApprovalDeliveryOutcome>
  abort(): Promise<WorkerSessionState>
  dispose(): Promise<void>
}
export interface RoutedSessionSink {
  event(event: PhiAgentEvent): void
  state(state: WorkerSessionState): void
  agentRunFinished?(runId: string): void
  approval?(request: unknown): void
  beginReconnect?(): number
  reconcileApprovals?(
    info: RoutedSessionReconnectInfo,
    deliver?: (requestId: string, result: unknown) => Promise<ApprovalDeliveryOutcome>
  ): Promise<boolean>
  reconnected?(info: RoutedSessionReconnectInfo): void
  interrupted?(error: Error): void
}
/** Privileged main-process factory. Renderer create parameters do not select execution authority. */
export interface RoutedSessionFactory {
  handles?(params: PhiSessionCreateParams): boolean
  registerHostHandler?(method: string, handler: import('./types').PhiHostRequestHandler): () => void
  stop?(): Promise<void>
  historyOpen?(params: {
    agentDir: string
    path: string
    cwd?: string
  }): Promise<{ cwd?: string; sessionFile?: string } | undefined>
  historyFork?(params: PhiHistoryForkParams): Promise<PhiHistoryForkResult | undefined>
  discardHistoryFork?(result: PhiHistoryForkResult): Promise<boolean>
  create(
    params: PhiSessionCreateParams,
    signal: AbortSignal,
    sink: RoutedSessionSink,
    control?: RuntimeSelectionControl
  ): Promise<RoutedSessionDriver>
}
export interface SessionPolicyMatchTarget {
  readonly logicalSessionId: string
  readonly kernelSessionId?: string
  readonly phiSessionId: string
  readonly projectId: string
  readonly params: PhiSessionCreateParams
}
interface Owner {
  readonly phiSessionId: string
  readonly projectId: string
  readonly params: PhiSessionCreateParams
  readonly controller: AbortController
  driver?: RoutedSessionDriver
  pending?: Promise<RoutedSessionDriver>
  pendingPolicyRebuild?: (target: SessionPolicyMatchTarget) => ToolPolicySnapshot | undefined
  lastKnownActiveAgentRuns?: readonly Record<string, unknown>[]
  retired: boolean
}
/** Routes main sessions through the kernel while retaining explicit auxiliary no-tools calls. */
export class SessionRoutingEngine implements PhiEngine {
  private readonly owners = new Map<string, Owner>()
  private readonly auxiliarySessions = new Set<string>()
  private readonly eventsById = new Map<string, Set<(event: PhiAgentEvent) => void>>()
  private readonly statesById = new Map<string, Set<(state: unknown) => void>>()
  private readonly approvalsById = new Map<string, Set<(request: unknown) => void>>()
  private readonly retiredSessionIds = new Set<string>()
  private readonly approvalCoordinator: RoutedApprovalCoordinator
  private readonly hostRegistry: RoutedHostRegistry
  readonly models: PhiEngine['models']
  readonly decisions: PhiEngine['decisions']
  readonly resources: PhiEngine['resources']
  readonly mcp: PhiEngine['mcp']
  readonly memory: PhiEngine['memory']
  readonly settings: PhiEngine['settings']
  readonly host: PhiEngine['host']
  constructor(
    private readonly legacy: PhiEngine,
    private readonly factory: () => RoutedSessionFactory | undefined,
    private readonly options: {
      readonly remotePlanExecutionEnabled?: boolean | ((projectId: string) => boolean)
    } = {}
  ) {
    this.models = legacy.models
    this.decisions = legacy.decisions
    this.resources = legacy.resources
    this.mcp = legacy.mcp
    this.memory = legacy.memory
    this.settings = legacy.settings
    this.approvalCoordinator = new RoutedApprovalCoordinator(
      (sessionId) => this.owned(sessionId),
      (sessionId, event) => observeRouted(this.eventsById.get(sessionId), event),
      () => new RemoteSessionCapabilityError('tool approval'),
      () => new RemoteSessionCapabilityError('respondToolApproval')
    )
    this.hostRegistry = new RoutedHostRegistry(legacy.host, this.factory)
    this.host = this.hostRegistry.host
    this.hostRegistry.registerRouted('decisions.evaluate', (params, context) => {
      const input = params as {
        runtimeSessionId?: unknown
        model?: unknown
        request?: unknown
      }
      const sessionId =
        context.originSessionId ??
        (typeof input.runtimeSessionId === 'string' ? input.runtimeSessionId : undefined)
      const owner = sessionId ? this.owned(sessionId) : undefined
      if (!sessionId || !owner || !input.model || !input.request) {
        throw new Error('Routed decision session is unavailable')
      }
      return this.legacy.decisions.evaluate(
        {
          agentDir: owner.params.agentDir,
          sessionId,
          model: input.model as Parameters<PhiEngine['decisions']['evaluate']>[0]['model'],
          request: input.request as Parameters<PhiEngine['decisions']['evaluate']>[0]['request']
        },
        context.signal
      )
    })
  }
  ownsPhi(phiSessionId: string): boolean {
    return [...this.owners.values()].some(
      (owner) => !owner.retired && owner.phiSessionId === phiSessionId
    )
  }
  owns(sessionId: string): boolean {
    return this.owners.has(sessionId) || this.retiredSessionIds.has(sessionId)
  }
  private releaseRetiredOwner(sessionId: string, owner: Owner): void {
    owner.retired = true
    this.retiredSessionIds.add(sessionId)
    if (this.owners.get(sessionId) === owner) {
      this.owners.delete(sessionId)
    }
  }
  async setSessionToolPolicy(
    sessionId: string,
    snapshot: ToolPolicySnapshot
  ): Promise<ToolPolicySetOutcome> {
    const owner = this.owned(sessionId)
    if (!owner || owner.retired || !owner.driver?.isLive || !owner.driver.setToolPolicy) {
      return { accepted: false, version: 0 }
    }
    return owner.driver.setToolPolicy(snapshot)
  }
  async pushToolPolicyForMatchingSessions(
    predicate: (target: SessionPolicyMatchTarget) => boolean,
    buildSnapshot: (target: SessionPolicyMatchTarget) => ToolPolicySnapshot | undefined
  ): Promise<void> {
    const updates: Promise<unknown>[] = []
    for (const [logicalSessionId, owner] of this.owners) {
      if (owner.retired) continue
      if (!owner.driver) {
        if (!owner.pending) continue
        const target: SessionPolicyMatchTarget = {
          logicalSessionId,
          phiSessionId: owner.phiSessionId,
          projectId: owner.projectId,
          params: owner.params
        }
        if (predicate(target)) {
          owner.pendingPolicyRebuild = buildSnapshot
        }
        continue
      }
      if (!owner.driver.isLive || !owner.driver.setToolPolicy) continue
      const target: SessionPolicyMatchTarget = {
        logicalSessionId,
        ...(owner.driver.kernelSessionId
          ? { kernelSessionId: owner.driver.kernelSessionId() }
          : {}),
        phiSessionId: owner.phiSessionId,
        projectId: owner.projectId,
        params: owner.params
      }
      if (!predicate(target)) continue
      const snapshot = buildSnapshot(target)
      if (!snapshot) continue
      updates.push(
        owner.driver
          .setToolPolicy(snapshot, () => buildSnapshot(target))
          .catch((error) => {
            writeAppLog({
              level: 'warn',
              event: 'routed_session_policy_push_failed',
              sessionId: logicalSessionId,
              metadata: { reason: error instanceof Error ? error.message : String(error) }
            })
            return undefined
          })
      )
    }
    if (updates.length > 0) await Promise.allSettled(updates)
  }
  private owned(sessionId: string): Owner | undefined {
    return this.owners.get(sessionId)
  }
  private retireSessionApprovals(sessionId: string): void {
    this.approvalCoordinator.retireSession(sessionId)
  }
  private driver(sessionId: string): RoutedSessionDriver {
    const owner = this.owned(sessionId)
    if (!owner?.driver || owner.retired)
      throw new RuntimeReferenceError('REMOTE_OPERATION_REQUIRED', '远程会话已中断，需要显式恢复')
    return owner.driver
  }
  private historyGuard(path?: string, cwd?: string): void {
    const phiId = path ? phiSessionIdFromPath(path) : null
    const manifests = phiId ? [findPhiSessionById(phiId)] : listPhiSessions()
    const guarded = manifests.find(
      (manifest) =>
        manifest &&
        (manifest.projectLocation?.kind === 'ssh' ||
          manifest.runtimeRef ||
          manifest.kernelRuntimeRef ||
          manifest.runtimeRecoveryError) &&
        (phiId ||
          (path &&
            (excludesManifestLocalJournalPath(manifest, path) ||
              (manifest.runtimeRecoveryError && manifest.runtimeSessionPath === path))) ||
          (cwd && manifest.cwd === cwd))
    )
    if (guarded?.kernelRuntimeRef) {
      throw new RuntimeReferenceError(
        'REMOTE_OPERATION_REQUIRED',
        'This chat belongs to the Phi kernel. Re-enable the kernel route to continue, or roll back to a verified legacy package before opening it there.'
      )
    }
    if (guarded) throw new RemoteSessionCapabilityError('history')
  }
  private auxiliarySession(sessionId: string): PhiEngine {
    if (!this.auxiliarySessions.has(sessionId))
      throw new RuntimeReferenceError(
        'REMOTE_OPERATION_REQUIRED',
        'Desktop execution is limited to independent no-tools helpers.'
      )
    return this.legacy
  }
  private async createAuxiliarySession(
    params: PhiSessionCreateParams,
    control: RuntimeSelectionControl | undefined
  ): Promise<import('./types').WorkerCreateSessionResult> {
    if (!params.noTools || params.phiSessionId || params.remoteProject) {
      throw new RuntimeReferenceError(
        'REMOTE_OPERATION_REQUIRED',
        'Desktop execution is limited to independent no-tools helpers.'
      )
    }
    const result = await this.legacy.sessions.create(params, control)
    this.auxiliarySessions.add(result.sessionId)
    return result
  }

  private async flushPendingPolicyUpdate(
    logicalSessionId: string,
    owner: Owner,
    driver: RoutedSessionDriver
  ): Promise<void> {
    const rebuild = owner.pendingPolicyRebuild
    owner.pendingPolicyRebuild = undefined
    if (!rebuild || !driver.isLive || !driver.setToolPolicy) return
    const target: SessionPolicyMatchTarget = {
      logicalSessionId,
      ...(driver.kernelSessionId ? { kernelSessionId: driver.kernelSessionId() } : {}),
      phiSessionId: owner.phiSessionId,
      projectId: owner.projectId,
      params: owner.params
    }
    const snapshot = rebuild(target)
    if (snapshot) {
      await driver
        .setToolPolicy(snapshot, () => rebuild(target))
        .catch((error) => {
          writeAppLog({
            level: 'warn',
            event: 'routed_session_policy_flush_failed',
            sessionId: logicalSessionId,
            metadata: { reason: error instanceof Error ? error.message : String(error) }
          })
          return undefined
        })
    }
  }

  private async createRoutedSession(
    input: PhiSessionCreateParams,
    control: RuntimeSelectionControl | undefined,
    factory: RoutedSessionFactory
  ): Promise<import('./types').WorkerCreateSessionResult> {
    this.hostRegistry.sync(factory)
    const params = structuredClone(input)
    const owner: Owner = {
      phiSessionId: params.remoteProject?.phiSessionId ?? params.phiSessionId ?? params.sessionId,
      projectId: params.remoteProject?.projectId ?? '',
      params,
      controller: new AbortController(),
      retired: false
    }
    this.owners.set(params.sessionId, owner)
    const abortPreparation = (): void => owner.controller.abort(control?.signal?.reason)
    control?.signal?.addEventListener('abort', abortPreparation, { once: true })
    if (control?.signal?.aborted) abortPreparation()
    const live = (): boolean =>
      this.owners.get(params.sessionId) === owner &&
      !owner.retired &&
      !owner.controller.signal.aborted
    const sink = createRoutedSink({
      params,
      live,
      events: this.eventsById,
      states: this.statesById,
      approvals: this.approvalsById,
      onEvent: (event) => {
        owner.lastKnownActiveAgentRuns = syncCachedActiveAgentRunsFromEvent(
          params.sessionId,
          owner.lastKnownActiveAgentRuns,
          event
        )
        this.approvalCoordinator.onEvent(params.sessionId, event)
      },
      onAgentRunFinished: (runId) => {
        owner.lastKnownActiveAgentRuns = removeCachedActiveAgentRun(
          owner.lastKnownActiveAgentRuns,
          runId
        )
      },
      deliverApproval: (requestId, request, listeners) =>
        this.approvalCoordinator.deliverOrBufferApproval(
          params.sessionId,
          requestId,
          request,
          listeners
        ),
      onBeginReconnect: () => this.approvalCoordinator.beginReconnect(params.sessionId),
      onReconcileApprovals: (info, deliver) =>
        this.approvalCoordinator.reconcileBeforePolicySync(params.sessionId, info, deliver),
      onReconnected: (info) => this.approvalCoordinator.onReconnected(params.sessionId, info),
      onInterrupted: () => {
        owner.lastKnownActiveAgentRuns = undefined
        this.approvalCoordinator.cancelSessionPendingDecisions(
          params.sessionId,
          'host_interrupted',
          { cancelOpenOwners: true, retireInsteadOfCancel: true }
        )
      }
    })
    try {
      owner.pending = Promise.resolve().then(() => {
        owner.controller.signal.throwIfAborted()
        control?.assertCurrent()
        return factory.create(params, owner.controller.signal, sink, control)
      })
      const driver = await owner.pending
      if (!live()) {
        await driver.dispose()
        throw new RuntimeReferenceError('CANCELLED', '远程会话创建已取消')
      }
      owner.driver = driver
      await this.flushPendingPolicyUpdate(params.sessionId, owner, driver)
      if (!live()) {
        throw new RuntimeReferenceError('CANCELLED', '远程会话创建已取消')
      }
      control?.assertCurrent()
      const state = driver.state()
      sink.state(state)
      return { sessionId: params.sessionId, state }
    } catch (error) {
      owner.pendingPolicyRebuild = undefined
      this.releaseRetiredOwner(params.sessionId, owner)
      this.retireSessionApprovals(params.sessionId)
      owner.controller.abort(error)
      await owner.driver?.dispose().catch(() => undefined)
      throw error
    } finally {
      control?.signal?.removeEventListener('abort', abortPreparation)
      owner.pending = undefined
    }
  }

  readonly sessions: PhiEngine['sessions'] = {
    autoCompactionSettings: async (params, control) => {
      const owner = this.owned(params.sessionId)
      if (owner) {
        const driver = this.driver(params.sessionId)
        if (!driver.autoCompactionSettings)
          throw new RemoteSessionCapabilityError('auto compaction settings')
        return driver.autoCompactionSettings(control)
      }
      if (!this.legacy.sessions.autoCompactionSettings)
        throw new Error('Live compaction settings are unavailable')
      return this.auxiliarySession(params.sessionId).sessions.autoCompactionSettings!(
        params,
        control
      )
    },
    hasActiveAgentRuns: (id) => {
      const owner = this.owned(id)
      if (!owner || owner.retired) return false
      return owner.driver ? (owner.driver.hasActiveAgentRuns?.() ?? false) : !!owner.pending
    },
    hasActiveAsyncWork: async (id) => {
      const matching = [...this.owners.entries()].filter(
        ([ownerId, owner]) => !owner.retired && (ownerId === id || owner.phiSessionId === id)
      )
      for (const [, owner] of matching) {
        if (owner.pending && !owner.driver) return true
        if (owner.driver && (await owner.driver.hasActiveAsyncWork?.()) === true) return true
      }
      if (this.auxiliarySessions.has(id) && this.legacy.sessions.hasActiveAsyncWork) {
        return this.legacy.sessions.hasActiveAsyncWork(id)
      }
      return false
    },
    reloadResourcesInPlace: async (id, input) => {
      const match = [...this.owners.entries()].find(
        ([ownerId, owner]) => !owner.retired && (ownerId === id || owner.phiSessionId === id)
      )?.[1]
      if (!match?.driver?.reloadResourcesInPlace) {
        return { appliedInPlace: false, requiresSessionRefresh: true }
      }
      return match.driver.reloadResourcesInPlace(input)
    },
    create: async (params, control) => {
      control?.assertCurrent()
      control?.signal?.throwIfAborted()
      if (this.owns(params.sessionId) || this.auxiliarySessions.has(params.sessionId))
        throw new RuntimeReferenceError(
          'STALE_GENERATION',
          '运行会话标识已被使用；恢复必须创建新的运行代次'
        )
      if (params.noTools && !params.phiSessionId && !params.remoteProject) {
        return this.createAuxiliarySession(params, control)
      }
      const factory = this.factory()
      if (!factory) {
        throw new RuntimeReferenceError(
          'REMOTE_OPERATION_REQUIRED',
          'The Phi kernel session route is unavailable.'
        )
      }
      return this.createRoutedSession(params, control, factory)
    },
    prompt: async (params) => {
      if (this.owns(params.sessionId)) {
        const driver = this.driver(params.sessionId)
        if (params.options?.streamingBehavior === 'followUp') {
          return driver.followUp(params.text, params.options)
        }
        return driver.prompt(params.text, params.options)
      }
      return this.auxiliarySession(params.sessionId).sessions.prompt(params)
    },
    abort: async (params) => {
      this.approvalCoordinator.cancelSessionPendingDecisions(params.sessionId, 'session_aborted')
      const owner = this.owned(params.sessionId)
      if (!owner) {
        return this.auxiliarySession(params.sessionId).sessions.abort(params)
      }
      if (!owner.driver) {
        this.releaseRetiredOwner(params.sessionId, owner)
        this.retireSessionApprovals(params.sessionId)
        owner.controller.abort(new Error('Remote initialization stopped'))
        await owner.pending?.catch(() => undefined)
        throw new RuntimeReferenceError('CANCELLED', '远程初始化已停止')
      }
      return owner.driver.abort()
    },
    dispose: async (params) => {
      const owner = this.owned(params.sessionId)
      if (!owner) {
        const auxiliary = this.auxiliarySession(params.sessionId)
        try {
          return await auxiliary.sessions.dispose(params)
        } finally {
          this.auxiliarySessions.delete(params.sessionId)
        }
      }
      this.releaseRetiredOwner(params.sessionId, owner)
      owner.lastKnownActiveAgentRuns = undefined
      this.retireSessionApprovals(params.sessionId)
      try {
        if (!owner.driver) owner.controller.abort(new Error('Remote initialization disposed'))
        await owner.driver?.dispose()
        await owner.pending?.then(
          (driver) => driver.dispose(),
          () => undefined
        )
      } finally {
        owner.controller.abort(new Error('Remote session disposed'))
      }
      return undefined
    },
    has: (sessionId) => {
      const owner = this.owned(sessionId)
      return owner
        ? !owner.retired && owner.driver?.isLive === true
        : this.auxiliarySessions.has(sessionId) && this.legacy.sessions.has(sessionId)
    },
    interruption: (sessionId) => {
      const owner = this.owned(sessionId)
      return owner && !owner.retired ? owner.driver?.interruption?.() : undefined
    },
    setModel: async (params, control) => {
      if (this.owns(params.sessionId)) {
        const driver = this.driver(params.sessionId)
        if (!driver.setModel) throw new RemoteSessionCapabilityError('setModel')
        return driver.setModel(params.model, control)
      }
      return this.auxiliarySession(params.sessionId).sessions.setModel(params)
    },
    setThinkingLevel: async (params, control) => {
      if (this.owns(params.sessionId)) {
        const driver = this.driver(params.sessionId)
        if (!driver.setThinkingLevel) throw new RemoteSessionCapabilityError('setThinkingLevel')
        return driver.setThinkingLevel(params.level, control)
      }
      return this.auxiliarySession(params.sessionId).sessions.setThinkingLevel(params)
    },
    rename: async (params, control) => {
      if (this.owns(params.sessionId)) {
        const owner = this.owned(params.sessionId)!
        const state = await this.driver(params.sessionId).rename(params.name, control)
        if (findPhiSessionById(owner.phiSessionId)) {
          updateSessionManifest(owner.phiSessionId, { title: params.name, titleSource: 'user' })
        }
        return state
      }
      return this.auxiliarySession(params.sessionId).sessions.rename(params, control)
    },
    contextUsage: async (params) => {
      if (this.owns(params.sessionId)) return this.driver(params.sessionId).contextUsage()
      return this.auxiliarySession(params.sessionId).sessions.contextUsage(params)
    },
    compact: async (params, control) => {
      if (this.owns(params.sessionId)) {
        const driver = this.driver(params.sessionId)
        if (!driver.compact) throw new RemoteSessionCapabilityError('compact')
        return driver.compact(control)
      }
      return this.auxiliarySession(params.sessionId).sessions.compact(params)
    },
    setAutoCompactionSettings: async (params, control) => {
      if (this.owns(params.sessionId)) {
        const driver = this.driver(params.sessionId)
        if (!driver.setAutoCompactionSettings)
          throw new RemoteSessionCapabilityError('setAutoCompactionSettings')
        return driver.setAutoCompactionSettings(params.overrides, control)
      }
      return this.auxiliarySession(params.sessionId).sessions.setAutoCompactionSettings(params)
    },
    enterPlanMode: async (params) => {
      if (this.owns(params.sessionId)) {
        const driver = this.driver(params.sessionId)
        if (!driver.enterPlanMode) throw new RemoteSessionCapabilityError('enterPlanMode')
        return driver.enterPlanMode(params.execute)
      }
      return this.auxiliarySession(params.sessionId).sessions.enterPlanMode(params)
    },
    cancelPlanMode: async (params) => {
      if (this.owns(params.sessionId)) {
        const driver = this.driver(params.sessionId)
        if (!driver.cancelPlanMode) throw new RemoteSessionCapabilityError('cancelPlanMode')
        return driver.cancelPlanMode(params.replanRequestId)
      }
      return this.auxiliarySession(params.sessionId).sessions.cancelPlanMode(params)
    }
  }
  readonly history: PhiEngine['history'] = {
    // A remote conversation in this project must not hide the project's other conversations:
    // drop only the local journals a remote locator claims, instead of refusing the whole list.
    list: async (params) => {
      const remote = listPhiSessionsForCwd(params.cwd).filter(
        (manifest) => manifest.runtimeRef || manifest.runtimeRecoveryError
      )
      const infos = await this.legacy.history.list(params)
      return infos.filter(
        (info) =>
          !remote.some(
            (manifest) =>
              excludesManifestLocalJournalPath(manifest, info.path) ||
              (manifest.runtimeRecoveryError && manifest.runtimeSessionPath === info.path)
          )
      )
    },
    open: async (params) => {
      const routed = await this.factory()?.historyOpen?.(params)
      if (routed) return routed
      this.historyGuard(params.path, params.cwd)
      return this.legacy.history.open(params)
    },
    fork: async (params) => {
      const routed = await this.factory()?.historyFork?.(params)
      if (routed) return routed
      if (phiSessionIdFromPath(params.path)) {
        throw new Error('来源会话尚无可分叉的历史')
      }
      this.historyGuard(params.path, params.cwd)
      return this.legacy.history.fork(params)
    },
    discardFork: async (result) => {
      await this.factory()?.discardHistoryFork?.(result)
    },
    rename: async (params) => {
      const phiId = phiSessionIdFromPath(params.path)
      if (
        phiId &&
        (this.ownsPhi(phiId) ||
          findPhiSessionById(phiId)?.runtimeRef ||
          findPhiSessionById(phiId)?.kernelRuntimeRef ||
          findPhiSessionById(phiId)?.runtimeRecoveryError)
      ) {
        const current = [...this.owners.values()].filter(
          (owner) => owner.phiSessionId === phiId && !owner.retired && owner.driver?.isLive
        )
        if (current.length === 0 && findPhiSessionById(phiId)?.kernelRuntimeRef) {
          return updateSessionManifest(phiId, { title: params.name, titleSource: 'user' })
        }
        if (current.length !== 1)
          throw new RuntimeReferenceError(
            'REMOTE_OPERATION_REQUIRED',
            'Remote title requires an exact live attachment'
          )
        return current[0].driver!.rename(params.name)
      }
      this.historyGuard(params.path)
      return this.legacy.history.rename(params)
    }
  }
  readonly events: PhiEngine['events'] = {
    onSessionEvent: (id, listener) => {
      const entries = this.eventsById.get(id) ?? new Set()
      this.eventsById.set(id, entries)
      entries.add(listener)
      const detach = this.legacy.events.onSessionEvent(id, (event) => {
        if (this.auxiliarySessions.has(id)) listener(event)
      })
      return () => {
        entries.delete(listener)
        if (!entries.size) this.eventsById.delete(id)
        detach()
      }
    },
    onSessionState: (id, listener) => {
      const entries = this.statesById.get(id) ?? new Set()
      this.statesById.set(id, entries)
      entries.add(listener)
      const detach = this.legacy.events.onSessionState(id, (state) => {
        if (this.auxiliarySessions.has(id)) listener(state)
      })
      return () => {
        entries.delete(listener)
        if (!entries.size) this.statesById.delete(id)
        detach()
      }
    },
    onToolApproval: (id, listener) => {
      const entries = this.approvalsById.get(id) ?? new Set()
      this.approvalsById.set(id, entries)
      entries.add(listener)
      const detach = this.legacy.events.onToolApproval(id, (request) => {
        if (this.auxiliarySessions.has(id)) listener(request)
      })
      this.approvalCoordinator.flushBufferedApprovals(id, listener)
      return () => {
        entries.delete(listener)
        if (!entries.size) this.approvalsById.delete(id)
        detach()
      }
    },
    respondToolApproval: (requestId, result) => this.approvalCoordinator.respond(requestId, result)
  }
  readonly agentRuns: PhiEngine['agentRuns'] = {
    start: (params) => {
      if ('access' in params || 'capabilities' in params) {
        throw new Error(
          'Legacy plan step permissions are not accepted for execution; create a V2 plan.'
        )
      }
      if (this.owns(params.sessionId)) {
        const enabled = this.options.remotePlanExecutionEnabled
        if (
          !(typeof enabled === 'function'
            ? enabled(this.owned(params.sessionId)!.projectId)
            : enabled)
        )
          throw new RemoteSessionCapabilityError('agentRuns.start')
        if (
          typeof params.requestId !== 'string' ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(params.requestId)
        )
          throw new Error('Remote plan child requires a persisted UUID requestId')
        const driver = this.driver(params.sessionId)
        if (!driver.agentRuns?.start) throw new RemoteSessionCapabilityError('agentRuns.start')
        return driver.agentRuns.start({
          ...(params.agent ? { agent: params.agent } : {}),
          ...(params.planStep ? { planStep: true as const } : {}),
          ...(params.researchQuestion ? { researchQuestion: params.researchQuestion } : {}),
          task: params.task,
          requestId: params.requestId
        })
      }
      this.agentRunDriver(params.sessionId)
      throw new RemoteSessionCapabilityError('agentRuns.start')
    },
    list: async (params) => {
      void params
      const results = await Promise.allSettled(
        [...this.owners.entries()].map(async ([sessionId, owner]) => {
          if (owner.retired) return []
          if (!owner.driver?.isLive) return owner.lastKnownActiveAgentRuns ?? []
          try {
            const runs = await owner.driver.agentRuns?.list()
            const mapped: Record<string, unknown>[] =
              runs?.map((run) => ({ ...run, agentSessionId: sessionId })) ?? []
            owner.lastKnownActiveAgentRuns = mapped.filter(
              (run) =>
                run.state === 'accepted' ||
                run.state === 'started' ||
                run.state === 'queued' ||
                run.state === 'running'
            )
            return mapped
          } catch {
            return owner.lastKnownActiveAgentRuns ?? []
          }
        })
      )
      return results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
    },
    resourceOwner: (sessionId, runId) => {
      const driver = this.agentRunDriver(sessionId)
      if (!driver?.agentRuns) throw new RemoteSessionCapabilityError('child resource ownership')
      return driver.agentRuns.resourceOwner(runId)
    },
    wait: (params, signal) => {
      const driver = this.agentRunDriver(params.sessionId)
      if (!driver?.agentRuns) throw new RemoteSessionCapabilityError('child wait')
      return driver.agentRuns.wait({ ...params, signal })
    },
    steer: async (params) => {
      const driver = this.agentRunDriver(params.sessionId)
      if (driver) {
        if (!driver.agentRuns) throw new RemoteSessionCapabilityError('agentRuns.steer')
        await driver.agentRuns.steer(params.runId, params.message ?? '')
        return { ok: true }
      }
      throw new RemoteSessionCapabilityError('agentRuns.steer')
    },
    stop: (params) => {
      const driver = this.agentRunDriver(params.sessionId)
      if (driver) {
        if (!driver.agentRuns) throw new RemoteSessionCapabilityError('agentRuns.stop')
        const options =
          params.cancelActor || params.cancelReason
            ? {
                ...(params.cancelActor ? { cancelActor: params.cancelActor } : {}),
                ...(params.cancelReason ? { cancelReason: params.cancelReason } : {})
              }
            : undefined
        return driver.agentRuns.stop(params.runId, options).then(() => ({ ok: true }))
      }
      throw new RemoteSessionCapabilityError('agentRuns.stop')
    }
  }
  private agentRunDriver(sessionId: string): RoutedSessionDriver | undefined {
    if (this.owns(sessionId)) return this.driver(sessionId)
    const entries = [...this.owners.entries()].filter(
      ([, owner]) => owner.phiSessionId === sessionId
    )
    if (!entries.length) {
      const manifest = findPhiSessionById(sessionId)
      if (manifest?.runtimeRef || manifest?.runtimeRecoveryError)
        throw new RuntimeReferenceError(
          'REMOTE_OPERATION_REQUIRED',
          '旧远程子任务仅供查看，需要新的实时执行归属才能控制'
        )
      return undefined
    }
    const current = entries.filter(([, owner]) => !owner.retired && owner.driver)
    if (current.length !== 1)
      throw new RuntimeReferenceError('STALE_GENERATION', '子任务代次已改变')
    return this.driver(current[0][0])
  }
  planRunsForPhiSession(phiSessionId: string): RoutedPlanRunOperations | undefined {
    const current = [...this.owners.entries()].filter(
      ([, owner]) => owner.phiSessionId === phiSessionId && !owner.retired && owner.driver
    )
    if (current.length === 0) return undefined
    if (current.length !== 1)
      throw new RuntimeReferenceError('STALE_GENERATION', '计划运行会话代次已改变')
    const planRuns = this.driver(current[0][0]).planRuns
    if (!planRuns) throw new RemoteSessionCapabilityError('planRuns')
    return planRuns
  }
  readonly shellJobs: PhiEngine['shellJobs'] = {
    list: async (params) => {
      void params
      const results = await Promise.allSettled(
        [...this.owners.entries()].map(async ([sessionId, owner]) => {
          if (owner.retired || !owner.driver?.isLive) return []
          const jobs = (await owner.driver.shellJobs?.list()) ?? []
          const kernelSessionId = owner.driver.kernelSessionId?.()
          return jobs
            .filter(
              (job) =>
                !kernelSessionId ||
                job.agentSessionId === kernelSessionId ||
                job.agentSessionId === sessionId
            )
            .map((job) => ({ ...job, agentSessionId: sessionId }))
        })
      )
      return results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
    },
    cancel: async (params) => {
      if (this.owns(params.sessionId)) {
        const jobs = this.driver(params.sessionId).shellJobs
        if (!jobs) throw new RemoteSessionCapabilityError('shellJobs.cancel')
        return jobs.cancel(params.jobId)
      }
      throw new RemoteSessionCapabilityError('shellJobs.cancel')
    }
  }
  async stop(): Promise<void> {
    const factory = this.factory()
    // Close routed sessions before their kernel hosts, or the close requests race a closed client.
    const disposed = await Promise.allSettled(
      [...this.owners.keys()].map((sessionId) => this.sessions.dispose({ sessionId }))
    )
    const stopped = await Promise.allSettled([
      this.legacy.stop(),
      factory?.stop?.() ?? Promise.resolve()
    ])
    const failed = [...disposed, ...stopped].find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
  }
}

export function hasRoutedPhiOwner(engine: PhiEngine, phiSessionId: string): boolean {
  return engine instanceof SessionRoutingEngine && engine.ownsPhi(phiSessionId)
}
