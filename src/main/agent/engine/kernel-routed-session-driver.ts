import { randomUUID } from 'node:crypto'

import type { AgentRunCancelActor } from '../../../shared/agentRunNotice'
import {
  PLAN_EXECUTION_V2_PROTOCOL_MINOR,
  TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
  requiresPlanExecutionV2,
  type JsonValue
} from '../../../shared/kernel-protocol'
import type { ToolPolicySnapshot } from '../../../shared/tool-policy'
import {
  isSystemReadOnlyPlanAgent,
  type PlanRunReplanRequest,
  type PlanRunState
} from '../../../shared/planRunTypes'
import type {
  ApprovalDeliveryOutcome,
  RoutedPlanRunOperations,
  RoutedSessionDriver,
  ToolPolicySetOutcome
} from './session-routing-engine'
import { writeAppLog } from '../app-logger'
import type {
  RuntimeModel,
  RuntimeSelectionControl,
  SessionResourceReloadInput,
  SessionResourceReloadOutcome,
  ThinkingLevel,
  WorkerSessionState
} from './types'
import { hasOwnedBackgroundProcesses } from './in-process/process-cleanup'
import { KernelClientError, type KernelRequestOptions } from './kernel-client'
import type { KernelSessionFactory } from './kernel-session-factory'
import type { KernelExecutionHost } from './kernel-execution-host'
import {
  deliverApprovalResponseOnClient,
  isTransientTransportError,
  parseToolPolicySetOutcome,
  resolvePolicySnapshotForKernel,
  serializePolicySnapshot,
  shouldRetryRejectedPolicySnapshot
} from './kernel-session-policy'
import {
  KernelEngineError,
  engineError,
  isKernelRpcTimeoutError,
  jsonSafeResourceSnapshot,
  promptWireOptions,
  record,
  stateFromKernel,
  stringValue,
  type KernelSessionClient,
  type RunCompletion,
  type SessionBinding
} from './kernel-session-support'

type PolicyPushWaiter = {
  resolve(outcome: ToolPolicySetOutcome): void
  reject(error: unknown): void
}

type QueuedPolicyPush = {
  snapshot: ToolPolicySnapshot
  rebuild?: () => ToolPolicySnapshot | undefined
  waiters: PolicyPushWaiter[]
}

function isBlockedApprovalResult(result: unknown): boolean {
  return Boolean(
    result && typeof result === 'object' && (result as { block?: unknown }).block === true
  )
}

export class KernelRoutedSessionDriver implements RoutedSessionDriver {
  private interrupted?: Error
  private policyDirty = false
  private lastPolicySnapshot?: ToolPolicySnapshot
  private lastPolicyRebuild?: () => ToolPolicySnapshot | undefined
  private activePolicyPush?: Promise<void>
  private queuedPolicyPush?: QueuedPolicyPush
  private readonly promptAttemptsByHostRunId = new Map<string, number>()
  private readonly activeClientRunKeyByHostRunId = new Map<string, string>()

  constructor(
    private readonly factory: KernelSessionFactory,
    private readonly host: KernelExecutionHost,
    private readonly binding: SessionBinding
  ) {
    this.binding.onInterrupt = (error) => {
      this.interrupt(error)
      this.binding.sink.interrupted?.(error)
    }
    this.binding.onPolicySynced = (version) => {
      if (
        !this.activePolicyPush &&
        !this.queuedPolicyPush &&
        (this.lastPolicySnapshot === undefined || version >= this.lastPolicySnapshot.version)
      ) {
        this.policyDirty = false
      }
    }
  }

  get isPolicyDirty(): boolean {
    return this.policyDirty
  }

  get isLive(): boolean {
    return !this.binding.disposed && !this.interrupted
  }

  kernelInstanceId(): string | undefined {
    return this.host.activeKernelInstanceId() ?? this.binding.kernelInstanceId
  }

  kernelSessionId(): string {
    return this.binding.kernelSessionId
  }

  protocolMinor(): number {
    return this.host.currentConnection()?.greeting.protocol.minor ?? this.binding.protocolMinor ?? 0
  }

  interruption(): Error | undefined {
    return this.interrupted
  }

  interrupt(error: Error): void {
    this.interrupted = error
  }

  state(): WorkerSessionState {
    return structuredClone(this.binding.state)
  }

  hasActiveAgentRuns(): boolean {
    return this.binding.activeAgentRuns > 0
  }

  async hasActiveAsyncWork(): Promise<boolean> {
    if (!this.isLive) return false
    if (
      this.binding.activeAgentRuns > 0 ||
      this.binding.pendingHostRunId !== undefined ||
      (this.binding.pendingApprovalIds?.size ?? 0) > 0
    ) {
      return true
    }
    if (!this.host.currentConnection()) return false
    try {
      const maxWaiterSeq = this.host.currentWaiterSeq()
      const rawSnapshot = await this.request('session.snapshot', {})
      this.settleSnapshot(rawSnapshot, maxWaiterSeq)
      const snapshot = record(rawSnapshot)
      if (snapshot?.hasPendingAsyncWork === true || typeof snapshot?.activeRunId === 'string') {
        return true
      }
    } catch {
      return this.isLive
    }
    const jobs = await this.shellJobs.list().catch(() => [])
    if (
      jobs.some(
        (job) =>
          job.agentSessionId === this.binding.kernelSessionId &&
          (job.state === 'running' || job.state === 'queued')
      )
    ) {
      return true
    }
    if (!this.binding.params.remoteProject) {
      return hasOwnedBackgroundProcesses({ sessionId: this.binding.kernelSessionId }).catch(
        () => false
      )
    }
    return false
  }

  private buildInPlaceReloadPayload(
    input: SessionResourceReloadInput | undefined
  ): Record<string, JsonValue> {
    const noTools = this.binding.params.noTools === 'all' || this.binding.params.noTools === true
    const noSkills = this.binding.params.resourceOptions?.noSkills === true || noTools
    const cwd = this.binding.params.remoteProject?.location.canonicalRoot ?? this.binding.params.cwd
    return {
      cwd,
      ...(noSkills ? { noSkills: true } : {}),
      ...(input?.personaMarkdown !== undefined ? { personaMarkdown: input.personaMarkdown } : {}),
      ...(!noTools && input?.phiAgents !== undefined
        ? { phiAgents: jsonSafeResourceSnapshot(input.phiAgents) as unknown as JsonValue }
        : {}),
      ...(!noTools && input?.capabilityCatalog !== undefined
        ? {
            capabilityCatalog: jsonSafeResourceSnapshot(
              input.capabilityCatalog
            ) as unknown as JsonValue
          }
        : {})
    }
  }

  async reloadResourcesInPlace(
    input?: SessionResourceReloadInput
  ): Promise<SessionResourceReloadOutcome> {
    if (!this.isLive) return { appliedInPlace: false, requiresSessionRefresh: true }
    const connection = this.host.currentConnection()
    if (!connection) return { appliedInPlace: false, requiresSessionRefresh: true }
    if (this.binding.params.remoteProject && connection.syncSessionResources) {
      const synced = await connection.syncSessionResources(
        this.binding.kernelSessionId,
        this.binding.params,
        new AbortController().signal,
        { reloadAgents: true }
      )
      if (synced?.enabledSkillNames) this.binding.enabledSkillNames = [...synced.enabledSkillNames]
      const requiresSessionRefresh = synced?.requiresSessionRefresh === true
      return { appliedInPlace: !requiresSessionRefresh, requiresSessionRefresh }
    }
    const raw = record(
      await this.request('resources.reload', this.buildInPlaceReloadPayload(input))
    )
    const skills = record(raw?.skills)
    if (Array.isArray(skills?.skills)) {
      this.binding.enabledSkillNames = skills.skills
        .map((skill) => stringValue(record(skill)?.name))
        .filter((name): name is string => Boolean(name))
    }
    const requiresSessionRefresh = record(raw?.agents)?.applied === false
    return { appliedInPlace: !requiresSessionRefresh, requiresSessionRefresh }
  }

  private recordHostRunId(kernelRunId: string, hostRunId: string | undefined): void {
    if (!hostRunId || !this.binding.runIdMap) return
    this.binding.runIdMap.set(kernelRunId, hostRunId)
    if (this.binding.runIdMap.size > 64) {
      const oldest = this.binding.runIdMap.keys().next().value
      if (oldest !== undefined) this.binding.runIdMap.delete(oldest)
    }
  }

  private async acceptTrackedPrompt(
    payload: Record<string, JsonValue>,
    hostRunId: string | undefined
  ): Promise<{ runId: string; knownStatus?: RunCompletion['status']; kernelInstanceId?: string }> {
    if (hostRunId) this.binding.pendingHostRunId = hostRunId
    try {
      const accepted = await this.acceptPrompt(payload)
      this.recordHostRunId(accepted.runId, hostRunId)
      return accepted
    } finally {
      if (hostRunId && this.binding.pendingHostRunId === hostRunId) {
        this.binding.pendingHostRunId = undefined
      }
    }
  }

  private nextClientRunKey(hostRunId: string | undefined): string {
    if (!hostRunId) return randomUUID()
    const attempt = this.promptAttemptsByHostRunId.get(hostRunId) ?? 0
    this.promptAttemptsByHostRunId.set(hostRunId, attempt + 1)
    if (this.promptAttemptsByHostRunId.size > 64) {
      const oldest = this.promptAttemptsByHostRunId.keys().next().value
      if (oldest !== undefined) {
        this.promptAttemptsByHostRunId.delete(oldest)
        this.activeClientRunKeyByHostRunId.delete(oldest)
      }
    }
    const key = attempt === 0 ? hostRunId : `${hostRunId}:attempt-${attempt}`
    this.activeClientRunKeyByHostRunId.set(hostRunId, key)
    return key
  }

  async prompt(text: string, raw?: Record<string, unknown>): Promise<WorkerSessionState> {
    await this.flushPendingPolicySync()
    const hostRunId = stringValue(raw?.hostRunId)
    const clientRunKey = this.nextClientRunKey(hostRunId)
    const payload: Record<string, JsonValue> = {
      text,
      options: promptWireOptions(raw),
      clientRunKey,
      ...(raw?.modelSelection === 'automatic' ? { modelSelection: 'automatic' } : {}),
      ...(typeof raw?.synthetic === 'boolean' ? { synthetic: raw.synthetic } : {}),
      ...(typeof raw?.userInitiated === 'boolean' ? { userInitiated: raw.userInitiated } : {})
    }
    const { runId, knownStatus, kernelInstanceId } = await this.acceptTrackedPrompt(
      payload,
      hostRunId
    )
    const completion = knownStatus
      ? { status: knownStatus }
      : await this.host.waitForRun(runId, {
          sessionId: this.binding.kernelSessionId,
          ...(kernelInstanceId ? { kernelInstanceId } : {})
        })
    if (completion.status === 'failed' || completion.status === 'unknown') {
      const code = completion.errorCode ?? (this.host.isSuperseded ? 'NOT_CONTROLLER' : 'INTERNAL')
      throw new KernelEngineError(
        code,
        completion.detail ?? `Kernel run ended with ${completion.status}.`
      )
    }
    const state = await this.refreshState()
    return completion.status === 'cancelled' ? { ...state, runStatus: 'cancelled' } : state
  }

  async followUp(text: string, raw?: Record<string, unknown>): Promise<WorkerSessionState> {
    const hostRunId = stringValue(raw?.hostRunId)
    const clientRunKey =
      (hostRunId ? this.activeClientRunKeyByHostRunId.get(hostRunId) : undefined) ?? hostRunId
    if (!clientRunKey) throw new Error('A follow-up requires its active run identifier.')
    await this.flushPendingPolicySync()
    await this.request('session.followUp', {
      text,
      clientRunKey,
      options: promptWireOptions(raw)
    })
    return this.state()
  }

  private async acceptPrompt(
    payload: Record<string, JsonValue>
  ): Promise<{ runId: string; knownStatus?: RunCompletion['status']; kernelInstanceId?: string }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const client = await this.client()
      const kernelInstanceId = this.host.currentConnection()?.greeting.kernelInstanceId
      try {
        const result = record(
          await client.request(
            'session.prompt',
            payload,
            { sessionId: this.binding.kernelSessionId },
            this.requestOptions('session.prompt')
          )
        )
        const runId = stringValue(result?.runId)
        if (runId) return { runId, ...(kernelInstanceId ? { kernelInstanceId } : {}) }
      } catch (error) {
        const duplicate = this.duplicateRun(error)
        if (duplicate) {
          return { ...duplicate, ...(kernelInstanceId ? { kernelInstanceId } : {}) }
        }
        if (this.host.isSuperseded) {
          throw new KernelEngineError(
            'NOT_CONTROLLER',
            'Another connection took over this remote kernel instance.'
          )
        }
        if (attempt === 0 && !this.host.isCurrent(client)) continue
        throw engineError(error)
      }
    }
    throw new Error('Kernel prompt did not return a run identifier.')
  }

  private duplicateRun(
    error: unknown
  ): { runId: string; knownStatus?: RunCompletion['status'] } | undefined {
    if (!(error instanceof KernelClientError) || error.code !== 'DUPLICATE_REQUEST')
      return undefined
    const detail = record(error.detail)
    const runId = stringValue(detail?.runId)
    if (!runId) return undefined
    const status = stringValue(detail?.status)
    return status && status !== 'running'
      ? { runId, knownStatus: status as RunCompletion['status'] }
      : { runId }
  }

  async contextUsage(): Promise<
    import('../../../shared/contextUsageTypes').ContextUsageSnapshot | null
  > {
    return (await this.request('session.contextUsage', {})) as
      import('../../../shared/contextUsageTypes').ContextUsageSnapshot | null
  }

  async rename(_name: string, control?: RuntimeSelectionControl): Promise<WorkerSessionState> {
    control?.assertCurrent()
    return this.state()
  }

  async setModel(
    model: RuntimeModel,
    control?: RuntimeSelectionControl
  ): Promise<WorkerSessionState> {
    control?.assertCurrent()
    const result = await this.request('session.setModel', {
      model: { provider: model.provider, id: model.id }
    })
    control?.assertCurrent()
    this.binding.model = structuredClone(model)
    return this.applyState(result)
  }

  async setThinkingLevel(
    level: ThinkingLevel | undefined,
    control?: RuntimeSelectionControl
  ): Promise<WorkerSessionState> {
    control?.assertCurrent()
    const result = await this.request(
      'session.setThinkingLevel',
      level ? { level } : {}
    )
    control?.assertCurrent()
    return this.applyState(result)
  }

  async autoCompactionSettings(
    control?: RuntimeSelectionControl
  ): Promise<import('./types').RuntimeAutoCompactionReceipt> {
    control?.assertCurrent()
    return (await this.request(
      'session.getAutoCompaction',
      {}
    )) as unknown as import('./types').RuntimeAutoCompactionReceipt
  }

  async setAutoCompactionSettings(
    overrides: import('../../../shared/contextUsageTypes').AutoCompactionOverrides,
    control?: RuntimeSelectionControl
  ): Promise<import('../../../shared/contextUsageTypes').AutoCompactionDefaults> {
    control?.assertCurrent()
    return (await this.request(
      'session.setAutoCompaction',
      jsonSafeResourceSnapshot(overrides) as JsonValue
    )) as unknown as import('../../../shared/contextUsageTypes').AutoCompactionDefaults
  }

  async compact(control?: RuntimeSelectionControl): Promise<{
    summary: import('../../../shared/contextUsageTypes').ContextCompactionSummary
    state: WorkerSessionState
  }> {
    control?.assertCurrent()
    const result = record(await this.request('session.compact', {}))
    if (!result) throw new TypeError('Kernel returned an invalid compaction result.')
    return {
      summary:
        result.summary as unknown as import('../../../shared/contextUsageTypes').ContextCompactionSummary,
      state: this.applyState(result.state)
    }
  }

  async enterPlanMode(execute?: boolean): Promise<unknown> {
    return this.request('session.plan.enter', execute === undefined ? {} : { execute })
  }

  async cancelPlanMode(replanRequestId?: string): Promise<boolean> {
    const result = record(
      await this.request('session.plan.cancel', replanRequestId ? { replanRequestId } : {})
    )
    return result?.cancelled === true
  }

  readonly agentRuns = {
    start: async (params: {
      agent?: string
      planStep?: true
      task: string
      researchQuestion?: string
      requestId: string
    }) => {
      if ('access' in params || 'capabilities' in params) {
        throw new Error(
          'Legacy plan step permissions are not accepted for execution; create a V2 plan.'
        )
      }
      const result = record(
        await this.request('agentRuns.start', {
          requestId: params.requestId,
          ...(params.agent ? { agent: params.agent } : {}),
          ...(params.planStep ? { planStep: true as const } : {}),
          ...(params.researchQuestion ? { researchQuestion: params.researchQuestion } : {}),
          task: params.task
        })
      )
      const runId = stringValue(result?.runId)
      if (!runId) throw new TypeError('Kernel agent run omitted its runId.')
      const agent = stringValue(result?.agent) ?? params.agent
      if (agent) this.binding.activeAgentRunOwners.set(runId, agent)
      return { runId }
    },
    list: async (): Promise<readonly Record<string, unknown>[]> => {
      const result = await this.request('agentRuns.list', {})
      return Array.isArray(result) ? (structuredClone(result) as Record<string, unknown>[]) : []
    },
    resourceOwner: (runId: string) => {
      const agent = this.binding.activeAgentRunOwners.get(runId)
      if (!agent) return undefined
      const definition = this.binding.params.phiAgents?.find((entry) => entry.name === agent)
      const allowedSkills = isSystemReadOnlyPlanAgent(agent)
        ? []
        : agent === 'PlanStep'
          ? [...new Set([...(this.binding.enabledSkillNames ?? []), ...(definition?.skills ?? [])])]
          : [...(definition?.skills ?? [])]
      return { toolOwner: agent, allowedSkills }
    },
    steer: async (runId: string, message: string): Promise<void> => {
      await this.request('agentRuns.steer', { runId, message })
    },
    stop: (
      runId: string,
      options?: { cancelActor?: AgentRunCancelActor; cancelReason?: string }
    ): Promise<unknown> =>
      this.request('agentRuns.stop', {
        runId,
        ...(options?.cancelActor ? { cancelActor: options.cancelActor } : {}),
        ...(options?.cancelReason ? { cancelReason: options.cancelReason } : {})
      }),
    wait: async (options: {
      ids?: readonly string[]
      mode?: 'all' | 'any'
      timeoutMs?: number
      signal?: AbortSignal
    }): Promise<unknown> => {
      const ids = options.ids ?? []
      if (ids.length === 0) return []
      options.signal?.throwIfAborted()
      const waitOne = (runId: string, signal?: AbortSignal): Promise<JsonValue> =>
        this.request(
          'agentRuns.wait',
          {
            runId,
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
          },
          signal ? { signal } : undefined
        )
      if (ids.length === 1) {
        const result = await waitOne(ids[0], options.signal)
        return options.mode === 'any' ? result : [result]
      }
      const groupController = new AbortController()
      const onParentAbort = (): void => {
        groupController.abort(options.signal?.reason)
      }
      options.signal?.addEventListener('abort', onParentAbort, { once: true })
      try {
        const waits = ids.map((runId) => waitOne(runId, groupController.signal))
        return options.mode === 'any' ? await Promise.race(waits) : await Promise.all(waits)
      } finally {
        options.signal?.removeEventListener('abort', onParentAbort)
        if (!groupController.signal.aborted) {
          groupController.abort(new Error('agentRuns.wait settled'))
        }
      }
    }
  }

  readonly planRuns: RoutedPlanRunOperations = {
    list: async (): Promise<PlanRunState[]> =>
      (await this.request('planRuns.list', {})) as unknown as PlanRunState[],
    get: async (runId: string): Promise<PlanRunState | null> =>
      (await this.request('planRuns.get', { runId })) as unknown as PlanRunState | null,
    stop: async (runId: string): Promise<PlanRunState> =>
      (await this.request('planRuns.stop', { runId })) as unknown as PlanRunState,
    retryStep: async (runId: string, stepId: string, guidance?: string): Promise<PlanRunState> =>
      (await this.request('planRuns.retryStep', {
        runId,
        stepId,
        ...(guidance ? { guidance } : {})
      })) as unknown as PlanRunState,
    skipStep: async (runId: string, stepId: string): Promise<PlanRunState> =>
      (await this.request('planRuns.skipStep', { runId, stepId })) as unknown as PlanRunState,
    requestReplan: async (runId: string): Promise<PlanRunReplanRequest> =>
      (await this.request('planRuns.replan', { runId })) as unknown as PlanRunReplanRequest,
    cancelReplan: (requestId: string): Promise<boolean> => this.cancelPlanMode(requestId)
  }

  readonly shellJobs = {
    list: async (): Promise<readonly Record<string, unknown>[]> => {
      const result = await this.request('shellJobs.list', {})
      if (!Array.isArray(result)) return []
      return (structuredClone(result) as Record<string, unknown>[]).filter(
        (job) => job.agentSessionId === this.binding.kernelSessionId
      )
    },
    cancel: async (jobId: string): Promise<{ ok?: boolean }> => {
      const result = record(await this.request('shellJobs.cancel', { jobId }))
      return { ok: result?.ok === true }
    }
  }

  private canSyncToolPolicy(): boolean {
    return (
      !this.interrupted &&
      !this.binding.disposed &&
      this.protocolMinor() >= TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR
    )
  }

  private async awaitPolicyPushQueue(): Promise<void> {
    while (this.activePolicyPush) {
      await this.activePolicyPush.catch(() => undefined)
    }
  }

  private resolveLatestPolicySnapshot(
    snapshot?: ToolPolicySnapshot,
    rebuild?: () => ToolPolicySnapshot | undefined
  ): ToolPolicySnapshot | undefined {
    if (snapshot) return snapshot
    const effectiveRebuild = rebuild ?? this.lastPolicyRebuild
    return (
      effectiveRebuild?.() ??
      resolvePolicySnapshotForKernel(this.protocolMinor(), this.factory.policySnapshotOptions, {
        logicalSessionId: this.binding.logicalSessionId,
        kernelSessionId: this.binding.kernelSessionId,
        params: this.binding.params
      }) ??
      this.lastPolicySnapshot
    )
  }

  async syncToolPolicyNow(
    snapshot?: ToolPolicySnapshot,
    rebuild?: () => ToolPolicySnapshot | undefined
  ): Promise<ToolPolicySetOutcome> {
    if (!this.canSyncToolPolicy()) {
      return { accepted: false, version: 0 }
    }
    const effectiveRebuild = rebuild ?? this.lastPolicyRebuild
    const candidate = this.resolveLatestPolicySnapshot(snapshot, effectiveRebuild)
    if (!candidate) return { accepted: false, version: 0 }
    return this.setToolPolicy(candidate, effectiveRebuild)
  }

  async flushPendingPolicySync(): Promise<void> {
    if (!this.canSyncToolPolicy()) return
    await this.awaitPolicyPushQueue()
    if (!this.policyDirty) return
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await this.client()
      await this.awaitPolicyPushQueue()
      if (!this.policyDirty) return
      await this.syncToolPolicyNow()
      await this.awaitPolicyPushQueue()
      if (!this.policyDirty) return
    }
    if (this.policyDirty) {
      throw new KernelEngineError(
        'INTERNAL',
        'Failed to synchronize tool policy with kernel before continuing.'
      )
    }
  }

  setToolPolicy(
    snapshot: ToolPolicySnapshot,
    rebuild?: () => ToolPolicySnapshot | undefined
  ): Promise<ToolPolicySetOutcome> {
    if (!this.canSyncToolPolicy()) {
      return Promise.resolve({ accepted: false, version: 0 })
    }
    this.lastPolicySnapshot = snapshot
    if (rebuild) this.lastPolicyRebuild = rebuild
    if (this.activePolicyPush) {
      return new Promise<ToolPolicySetOutcome>((resolve, reject) => {
        if (this.queuedPolicyPush) {
          this.queuedPolicyPush.snapshot = snapshot
          if (rebuild) this.queuedPolicyPush.rebuild = rebuild
          this.queuedPolicyPush.waiters.push({ resolve, reject })
        } else {
          this.queuedPolicyPush = {
            snapshot,
            ...(rebuild ? { rebuild } : {}),
            waiters: [{ resolve, reject }]
          }
        }
      })
    }
    return new Promise<ToolPolicySetOutcome>((resolve, reject) => {
      const first: QueuedPolicyPush = {
        snapshot,
        ...(rebuild ? { rebuild } : {}),
        waiters: [{ resolve, reject }]
      }
      this.activePolicyPush = this.drainPolicyPushQueue(first)
    })
  }

  private async settleQueuedPolicyPush(entry: QueuedPolicyPush): Promise<void> {
    try {
      const outcome = await this.executeToolPolicyPush(entry.snapshot, entry.rebuild)
      for (const waiter of entry.waiters) waiter.resolve(outcome)
    } catch (error) {
      for (const waiter of entry.waiters) waiter.reject(error)
    }
  }

  private async drainPolicyPushQueue(initial: QueuedPolicyPush): Promise<void> {
    let current: QueuedPolicyPush | undefined = initial
    try {
      while (current) {
        await this.settleQueuedPolicyPush(current)
        current = this.queuedPolicyPush
        this.queuedPolicyPush = undefined
      }
    } finally {
      this.activePolicyPush = undefined
    }
  }

  private async sendPolicySnapshotOnClient(
    client: KernelSessionClient,
    candidate: ToolPolicySnapshot
  ): Promise<ToolPolicySetOutcome> {
    const reqOptions = this.requestOptions('session.policy.set')
    const raw = await (reqOptions !== undefined
      ? client.request(
          'session.policy.set',
          { snapshot: serializePolicySnapshot(candidate) },
          { sessionId: this.binding.kernelSessionId },
          reqOptions
        )
      : client.request(
          'session.policy.set',
          { snapshot: serializePolicySnapshot(candidate) },
          { sessionId: this.binding.kernelSessionId }
        ))
    return parseToolPolicySetOutcome(raw)
  }

  private handlePolicyPushError(client: KernelSessionClient, error: unknown): ToolPolicySetOutcome {
    const normalized = engineError(error)
    this.policyDirty = true
    const timedOut = isKernelRpcTimeoutError(normalized)
    const wedgedTransport = timedOut || isTransientTransportError(normalized)
    if (wedgedTransport && this.host.isCurrent(client)) {
      this.host.reconnectOnWedged(
        client,
        timedOut ? 'policy_set_timeout' : 'policy_set_transport_error'
      )
    }
    writeAppLog({
      level: 'warn',
      event: 'session_policy_set_failed',
      sessionId: this.binding.logicalSessionId,
      metadata: {
        kernelSessionId: this.binding.kernelSessionId,
        reason: normalized.message,
        timedOut,
        wedgedTransport
      }
    })
    return { accepted: false, version: 0 }
  }

  private async retryRejectedPolicyPush(
    client: KernelSessionClient,
    snapshot: ToolPolicySnapshot,
    first: ToolPolicySetOutcome,
    rebuild?: () => ToolPolicySnapshot | undefined
  ): Promise<ToolPolicySetOutcome> {
    const previousFloor = this.factory.currentPolicyVersion(
      this.binding.logicalSessionId,
      this.binding.params
    )
    if (!rebuild && previousFloor && snapshot.version !== previousFloor) {
      return first
    }
    const floorAdvanced = this.factory.advancePolicyVersionFloor(
      this.binding.logicalSessionId,
      this.binding.params,
      first.version
    )
    if (
      !shouldRetryRejectedPolicySnapshot({
        snapshotVersion: snapshot.version,
        kernelVersion: first.version,
        previousFloor,
        floorAdvanced
      })
    ) {
      return first
    }
    const candidate = rebuild?.() ?? snapshot
    const retrySnapshot: ToolPolicySnapshot =
      candidate.version > first.version ? candidate : { ...candidate, version: first.version + 1 }
    this.factory.advancePolicyVersionFloor(
      this.binding.logicalSessionId,
      this.binding.params,
      retrySnapshot.version
    )
    const retried = await this.sendPolicySnapshotOnClient(client, retrySnapshot)
    if (retried.accepted) {
      if (!this.queuedPolicyPush) this.policyDirty = false
    } else {
      this.policyDirty = true
    }
    return retried
  }

  private async executeToolPolicyPush(
    snapshot: ToolPolicySnapshot,
    rebuild?: () => ToolPolicySnapshot | undefined
  ): Promise<ToolPolicySetOutcome> {
    if (!this.canSyncToolPolicy()) {
      return { accepted: false, version: 0 }
    }
    const client = this.host.currentConnection()?.client
    if (!client || !this.host.isCurrent(client)) {
      this.policyDirty = true
      return { accepted: false, version: 0 }
    }
    try {
      const first = await this.sendPolicySnapshotOnClient(client, snapshot)
      if (first.accepted) {
        if (!this.queuedPolicyPush) this.policyDirty = false
        return first
      }
      if (first.version < snapshot.version) {
        this.policyDirty = true
        return first
      }
      return await this.retryRejectedPolicyPush(client, snapshot, first, rebuild)
    } catch (error) {
      return this.handlePolicyPushError(client, error)
    }
  }

  private async syncPolicyBeforeApprovalRespond(result: unknown): Promise<void> {
    if (isBlockedApprovalResult(result)) return
    if (this.activePolicyPush || this.queuedPolicyPush) {
      await this.awaitPolicyPushQueue()
    }
    if (!this.policyDirty) return
    const liveClient = this.host.currentConnection()?.client
    if (liveClient && this.host.isCurrent(liveClient)) {
      await this.syncToolPolicyNow()
    }
  }

  async respondToolApproval(requestId: string, result: unknown): Promise<ApprovalDeliveryOutcome> {
    if (this.interrupted || this.binding.disposed) {
      return { status: 'terminal', code: 'CANCELLED', reason: 'session_disposed_or_interrupted' }
    }
    await this.syncPolicyBeforeApprovalRespond(result)
    if (this.interrupted || this.binding.disposed) {
      return { status: 'terminal', code: 'CANCELLED', reason: 'session_disposed_or_interrupted' }
    }
    const client = this.host.currentConnection()?.client
    if (!client || !this.host.isCurrent(client)) {
      return { status: 'transient', reason: 'Kernel transport is not connected.' }
    }
    const timeoutMs = this.factory.rpcTimeoutMs('approval.respond')
    const outcome = await deliverApprovalResponseOnClient({
      client,
      kernelSessionId: this.binding.kernelSessionId,
      requestId,
      result,
      isSessionInactive: () => Boolean(this.interrupted || this.binding.disposed),
      isClientCurrent: () => this.host.isCurrent(client),
      onTimeout: () => this.host.reconnectOnWedged(client, 'approval_respond_timeout'),
      ...(timeoutMs !== undefined ? { rpcTimeouts: { controlMs: timeoutMs } } : {})
    })
    if (outcome.status === 'confirmed' || outcome.status === 'terminal') {
      this.binding.pendingApprovalIds?.delete(requestId)
    }
    return outcome
  }

  async abort(): Promise<WorkerSessionState> {
    const client = await this.client()
    try {
      const reqOptions = this.requestOptions('session.abort')
      await (reqOptions !== undefined
        ? client.request(
            'session.abort',
            {},
            { sessionId: this.binding.kernelSessionId },
            reqOptions
          )
        : client.request('session.abort', {}, { sessionId: this.binding.kernelSessionId }))
    } catch (error) {
      const normalized = engineError(error)
      const timedOut = isKernelRpcTimeoutError(normalized)
      if ((timedOut || isTransientTransportError(normalized)) && this.host.isCurrent(client)) {
        this.host.reconnectOnWedged(
          client,
          timedOut ? 'session_abort_timeout' : 'session_abort_transport_error'
        )
      }
      throw normalized
    }
    return this.refreshState()
  }

  async dispose(): Promise<void> {
    if (this.binding.disposed) return
    this.binding.disposed = true
    try {
      const client = this.host.currentConnection()?.client
      if (client && this.host.isCurrent(client)) {
        const reqOptions = this.requestOptions('session.close')
        try {
          await (reqOptions !== undefined
            ? client.request(
                'session.close',
                {},
                { sessionId: this.binding.kernelSessionId },
                reqOptions
              )
            : client.request('session.close', {}, { sessionId: this.binding.kernelSessionId }))
        } catch (error) {
          throw engineError(error)
        }
      }
    } finally {
      this.host.settleSessionWaiters(this.binding.kernelSessionId, {
        status: 'unknown',
        detail: 'Kernel session closed.'
      })
      this.factory.removeBinding(this.binding)
    }
  }

  private async client(signal?: AbortSignal): Promise<KernelSessionClient> {
    if (this.interrupted) throw this.interrupted
    return this.host.client(this.binding.params, signal ?? new AbortController().signal)
  }

  private requestOptions(
    method: string,
    options?: KernelRequestOptions
  ): KernelRequestOptions | undefined {
    const timeoutMs = options?.timeoutMs ?? this.factory.rpcTimeoutMs(method)
    const signal = options?.signal
    if (timeoutMs === undefined && signal === undefined) return undefined
    return {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal === undefined ? {} : { signal })
    }
  }

  private async request(
    method: string,
    params: JsonValue,
    options?: KernelRequestOptions
  ): Promise<JsonValue> {
    try {
      const client = await this.client(options?.signal)
      if (
        requiresPlanExecutionV2(method, params) &&
        (this.host.currentConnection()?.greeting.protocol.minor ?? 0) <
          PLAN_EXECUTION_V2_PROTOCOL_MINOR
      ) {
        throw new KernelEngineError(
          'CAPABILITY_UNAVAILABLE',
          'Kernel protocol is too old for V2 plan execution. Reopen the session with the current kernel.',
          { reason: 'kernel_plan_v2_protocol_upgrade_required', action: 'reopen' }
        )
      }
      const reqOptions = this.requestOptions(method, options)
      return await (reqOptions !== undefined
        ? client.request(method, params, { sessionId: this.binding.kernelSessionId }, reqOptions)
        : client.request(method, params, { sessionId: this.binding.kernelSessionId }))
    } catch (error) {
      throw engineError(error)
    }
  }

  private settleSnapshot(snapshot: JsonValue, maxWaiterSeq: number): void {
    const kernelInstanceId = this.kernelInstanceId()
    this.host.settleRunFromSnapshot(snapshot, {
      sessionId: this.binding.kernelSessionId,
      ...(kernelInstanceId ? { kernelInstanceId } : {}),
      maxWaiterSeq
    })
  }

  private async refreshState(): Promise<WorkerSessionState> {
    const maxWaiterSeq = this.host.currentWaiterSeq()
    const snapshot = await this.request('session.snapshot', {})
    this.settleSnapshot(snapshot, maxWaiterSeq)
    return this.applyState(snapshot)
  }

  private applyState(value: unknown): WorkerSessionState {
    const state = stateFromKernel(value, this.binding)
    this.binding.state = state
    this.binding.sink.state(structuredClone(state))
    return structuredClone(state)
  }
}
