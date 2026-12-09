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
  RoutedSessionDriver
} from './session-routing-engine'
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
  parseToolPolicySetOutcome,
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

export class KernelRoutedSessionDriver implements RoutedSessionDriver {
  private interrupted?: Error

  constructor(
    private readonly factory: KernelSessionFactory,
    private readonly host: KernelExecutionHost,
    private readonly binding: SessionBinding
  ) {
    this.binding.onInterrupt = (error) => {
      this.interrupt(error)
      this.binding.sink.interrupted?.(error)
    }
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
    if (this.binding.activeAgentRuns > 0) return true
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
      if (synced?.enabledSkillNames) this.binding.enabledSkillNames = synced.enabledSkillNames
      return { appliedInPlace: true }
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

  async prompt(text: string, raw?: Record<string, unknown>): Promise<WorkerSessionState> {
    const hostRunId = stringValue(raw?.hostRunId)
    const clientRunKey = hostRunId ?? randomUUID()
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
      throw new KernelEngineError(
        'INTERNAL',
        completion.detail ?? `Kernel run ended with ${completion.status}.`
      )
    }
    const state = await this.refreshState()
    return completion.status === 'cancelled' ? { ...state, runStatus: 'cancelled' } : state
  }

  async followUp(text: string, raw?: Record<string, unknown>): Promise<WorkerSessionState> {
    const clientRunKey = stringValue(raw?.hostRunId)
    if (!clientRunKey) throw new Error('A follow-up requires its active run identifier.')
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
    if (!level) return this.state()
    const result = await this.request('session.setThinkingLevel', { level })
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
      return Array.isArray(result) ? (structuredClone(result) as Record<string, unknown>[]) : []
    },
    cancel: async (jobId: string): Promise<{ ok?: boolean }> => {
      const result = record(await this.request('shellJobs.cancel', { jobId }))
      return { ok: result?.ok === true }
    }
  }

  private classifyApprovalError(
    error: unknown,
    client: KernelSessionClient
  ): ApprovalDeliveryOutcome | undefined {
    if (this.interrupted || this.binding.disposed) {
      return { status: 'terminal', code: 'CANCELLED', reason: 'session_disposed_or_interrupted' }
    }
    const isTransportClose = (message: string): boolean =>
      /\b(?:kernel\s+(?:stdio\s+)?)?(?:transport|client)\s+(?:is\s+)?closed\b|transport closed|connection closed|not connected/i.test(
        message
      )
    if (error instanceof KernelEngineError) {
      if (
        error.code === 'CANCELLED' ||
        error.code === 'DUPLICATE_REQUEST' ||
        error.code === 'INVALID_PARAMS'
      ) {
        return { status: 'terminal', code: error.code, reason: error.message }
      }
      if (
        error.code === 'STALE_GENERATION' ||
        error.code === 'NOT_CONTROLLER' ||
        isKernelRpcTimeoutError(error) ||
        isTransportClose(error.message)
      ) {
        return { status: 'transient', reason: error.message }
      }
    }
    if (!this.host.isCurrent(client)) {
      return {
        status: 'transient',
        reason: error instanceof Error ? error.message : 'Kernel connection changed.'
      }
    }
    if (error instanceof Error && isTransportClose(error.message)) {
      return { status: 'transient', reason: error.message }
    }
    return undefined
  }

  private approvalPayload(requestId: string, result: unknown): Record<string, JsonValue> {
    const blocked =
      result && typeof result === 'object' && (result as { block?: unknown }).block === true
    const reason =
      blocked && typeof (result as { reason?: unknown }).reason === 'string'
        ? (result as { reason: string }).reason
        : undefined
    return {
      approvalId: requestId,
      decision: blocked ? 'denied' : 'approved',
      ...(reason ? { reason } : {})
    }
  }

  async setToolPolicy(
    snapshot: ToolPolicySnapshot,
    rebuild?: () => ToolPolicySnapshot | undefined
  ): Promise<{ accepted: boolean; version: number; resolvedApprovalIds?: string[] }> {
    if (
      this.interrupted ||
      this.binding.disposed ||
      this.protocolMinor() < TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR
    ) {
      return { accepted: false, version: 0 }
    }
    const send = async (
      candidate: ToolPolicySnapshot
    ): Promise<{ accepted: boolean; version: number; resolvedApprovalIds?: string[] }> =>
      parseToolPolicySetOutcome(
        await this.request('session.policy.set', {
          snapshot: serializePolicySnapshot(candidate)
        })
      )
    const first = await send(snapshot)
    if (first.accepted || first.version < snapshot.version) {
      return first
    }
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
    const rebuilt = rebuild?.()
    const candidate = rebuilt ?? snapshot
    const retrySnapshot: ToolPolicySnapshot =
      candidate.version > first.version ? candidate : { ...candidate, version: first.version + 1 }
    this.factory.advancePolicyVersionFloor(
      this.binding.logicalSessionId,
      this.binding.params,
      retrySnapshot.version
    )
    return send(retrySnapshot)
  }

  async respondToolApproval(requestId: string, result: unknown): Promise<ApprovalDeliveryOutcome> {
    if (this.interrupted || this.binding.disposed) {
      return { status: 'terminal', code: 'CANCELLED', reason: 'session_disposed_or_interrupted' }
    }
    const client = this.host.currentConnection()?.client
    if (!client || !this.host.isCurrent(client)) {
      return { status: 'transient', reason: 'Kernel transport is not connected.' }
    }
    try {
      await client.request(
        'approval.respond',
        this.approvalPayload(requestId, result),
        { sessionId: this.binding.kernelSessionId },
        this.requestOptions('approval.respond')
      )
      return { status: 'confirmed' }
    } catch (error) {
      const normalized = engineError(error)
      if (isKernelRpcTimeoutError(normalized) && this.host.isCurrent(client)) {
        this.host.reconnectOnWedged(client, 'approval_respond_timeout')
      }
      const outcome = this.classifyApprovalError(normalized, client)
      if (outcome) return outcome
      throw normalized
    }
  }

  async abort(): Promise<WorkerSessionState> {
    await this.request('session.abort', {})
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
