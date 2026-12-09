import {
  TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
  type JsonValue
} from '../../../shared/kernel-protocol'
import { discoverLocalEnabledSkillNames } from '../remote-kernel-skills'
import type { KernelExecutionHost } from './kernel-execution-host'
import {
  deliverApprovalResponseOnClient,
  pushPolicySnapshotWithRetry,
  resolvePolicySnapshotForKernel
} from './kernel-session-policy'
import {
  KernelEngineError,
  kernelRequestOptions,
  kernelRpcTimeoutMs,
  record,
  sessionOpenParams,
  snapshotSameInstanceWithRetry,
  stateFromKernel,
  stringValue,
  withRecoveryTimeoutSignal,
  type KernelSessionClient,
  type KernelSessionConnection,
  type KernelSessionFactoryOptions,
  type SessionBinding
} from './kernel-session-support'

export interface ReopenHostSessionsOptions {
  readonly sameInstance?: boolean
  readonly replayGap?: boolean
  readonly signal?: AbortSignal
  readonly connection?: KernelSessionConnection
  readonly deferNotifications?: boolean
}

type ReopenedSessionResult = {
  readonly binding: SessionBinding
  readonly host: KernelExecutionHost
  readonly snapshot: JsonValue
  readonly state: ReturnType<typeof stateFromKernel>
  readonly sameInstance: boolean
  readonly kernelInstanceId?: string
  readonly protocolMinor: number
  readonly snapshotEpoch?: number
  readonly maxWaiterSeq: number
}

function assertRecoveryClient(
  host: KernelExecutionHost,
  client: KernelSessionClient,
  signal: AbortSignal | undefined
): void {
  if (!host.isCurrent(client)) {
    throw new KernelEngineError('INTERNAL', 'Kernel connection changed during recovery.')
  }
  signal?.throwIfAborted()
}

function rememberActiveRunMapping(binding: SessionBinding, activeRunId: string | undefined): void {
  if (
    !activeRunId ||
    !binding.pendingHostRunId ||
    !binding.runIdMap ||
    binding.runIdMap.has(activeRunId)
  ) {
    return
  }
  const claimedByDifferentRun = [...binding.runIdMap.entries()].some(
    ([kernelRunId, hostRunId]) =>
      hostRunId === binding.pendingHostRunId && kernelRunId !== activeRunId
  )
  if (claimedByDifferentRun) return
  binding.runIdMap.set(activeRunId, binding.pendingHostRunId)
  binding.pendingHostRunId = undefined
  if (binding.runIdMap.size > 64) {
    const oldest = binding.runIdMap.keys().next().value
    if (oldest !== undefined) binding.runIdMap.delete(oldest)
  }
}

function finishReopenedSession(input: ReopenedSessionResult): void {
  const {
    binding,
    host,
    snapshot,
    state,
    sameInstance,
    kernelInstanceId,
    protocolMinor,
    snapshotEpoch,
    maxWaiterSeq
  } = input
  if (binding.disposed) return
  if (kernelInstanceId) binding.kernelInstanceId = kernelInstanceId
  binding.protocolMinor = protocolMinor
  const snapshotRecord = record(snapshot)
  rememberActiveRunMapping(binding, stringValue(snapshotRecord?.activeRunId))
  host.settleRunFromSnapshot(snapshot, {
    sessionId: binding.kernelSessionId,
    kernelInstanceId,
    maxWaiterSeq
  })
  binding.state = state
  binding.sink.state(structuredClone(binding.state))
  const pendingApprovalIds = Array.isArray(snapshotRecord?.pendingApprovalIds)
    ? snapshotRecord.pendingApprovalIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      )
    : undefined
  binding.sink.reconnected?.({
    sameInstance,
    ...(kernelInstanceId ? { kernelInstanceId } : {}),
    protocolMinor,
    ...(pendingApprovalIds ? { pendingApprovalIds } : {}),
    ...(snapshotEpoch !== undefined ? { snapshotEpoch } : {})
  })
}

async function reopenSessionFull(input: {
  readonly host: KernelExecutionHost
  readonly client: KernelSessionClient
  readonly connection: KernelSessionConnection | undefined
  readonly binding: SessionBinding
  readonly includePolicySnapshot: boolean
  readonly protocolMinor: number
  readonly signal: AbortSignal | undefined
  readonly factoryOptions: KernelSessionFactoryOptions
}): Promise<{ readonly snapshot: JsonValue; readonly maxWaiterSeq: number }> {
  const {
    host,
    client,
    connection,
    binding,
    includePolicySnapshot,
    protocolMinor,
    signal,
    factoryOptions
  } = input
  assertRecoveryClient(host, client, signal)
  // On same-instance reconnect, omit `policySnapshot` from `session.open` so deferred
  // `approval.respond` decisions settle BEFORE `syncReconnectedPolicySnapshot` sends
  // `session.policy.set`. Fresh/restarted kernel instances attach it directly on open.
  const policySnapshot = includePolicySnapshot
    ? resolvePolicySnapshotForKernel(protocolMinor, factoryOptions, {
        logicalSessionId: binding.logicalSessionId,
        kernelSessionId: binding.kernelSessionId,
        params: binding.params
      })
    : undefined
  const result = record(
    await client.request(
      'session.open',
      sessionOpenParams(binding.kernelSessionId, binding.resources, policySnapshot),
      {},
      kernelRequestOptions('session.open', factoryOptions.rpcTimeouts, signal)
    )
  )
  if (stringValue(result?.sessionId) !== binding.kernelSessionId) {
    throw new TypeError('Kernel reopened a different session.')
  }
  assertRecoveryClient(host, client, signal)
  const synced = await withRecoveryTimeoutSignal(
    kernelRpcTimeoutMs('session.open', factoryOptions.rpcTimeouts),
    signal,
    async (syncSignal) =>
      connection?.syncSessionResources?.(binding.kernelSessionId, binding.params, syncSignal)
  )
  assertRecoveryClient(host, client, signal)
  binding.enabledSkillNames =
    synced?.enabledSkillNames ??
    discoverLocalEnabledSkillNames(
      binding.params.cwd,
      binding.params.agentDir,
      binding.params.resourceOptions?.noSkills === true || Boolean(binding.params.noTools)
    )
  const maxWaiterSeq = host.currentWaiterSeq()
  const snapshot = await client.request(
    'session.snapshot',
    {},
    { sessionId: binding.kernelSessionId },
    kernelRequestOptions('session.snapshot', factoryOptions.rpcTimeouts, signal)
  )
  return { snapshot, maxWaiterSeq }
}

async function fetchBindingSnapshot(input: {
  readonly host: KernelExecutionHost
  readonly client: KernelSessionClient
  readonly connection: KernelSessionConnection | undefined
  readonly binding: SessionBinding
  readonly sameInstance: boolean
  readonly protocolMinor: number
  readonly signal: AbortSignal | undefined
  readonly factoryOptions: KernelSessionFactoryOptions
}): Promise<
  | { readonly lost: true }
  | {
      readonly lost: false
      readonly snapshot: JsonValue
      readonly maxWaiterSeq: number
      readonly reopenedFull: boolean
    }
> {
  const { host, client, connection, binding, sameInstance, protocolMinor, signal, factoryOptions } =
    input
  if (binding.params.sessionManager.kind === 'memory') {
    if (sameInstance) {
      const maxWaiterSeq = host.currentWaiterSeq()
      const snapshot = await snapshotSameInstanceWithRetry({
        isCurrent: () => host.isCurrent(client),
        client,
        kernelSessionId: binding.kernelSessionId,
        signal,
        rpcTimeouts: factoryOptions.rpcTimeouts,
        backoffMs: factoryOptions.snapshotBusyRetryBackoffMs,
        sleep: factoryOptions.sleep
      })
      if (snapshot !== undefined) {
        return { lost: false, snapshot, maxWaiterSeq, reopenedFull: false }
      }
    }
    return { lost: true }
  }
  if (sameInstance) {
    const maxWaiterSeq = host.currentWaiterSeq()
    const snapshot = await snapshotSameInstanceWithRetry({
      isCurrent: () => host.isCurrent(client),
      client,
      kernelSessionId: binding.kernelSessionId,
      signal,
      rpcTimeouts: factoryOptions.rpcTimeouts,
      backoffMs: factoryOptions.snapshotBusyRetryBackoffMs,
      sleep: factoryOptions.sleep
    })
    if (snapshot !== undefined) {
      return { lost: false, snapshot, maxWaiterSeq, reopenedFull: false }
    }
  }
  const reopened = await reopenSessionFull({
    host,
    client,
    connection,
    binding,
    includePolicySnapshot: !sameInstance,
    protocolMinor,
    signal,
    factoryOptions
  })
  return { lost: false, ...reopened, reopenedFull: true }
}

async function syncReconnectedPolicySnapshot(input: {
  readonly host: KernelExecutionHost
  readonly client: KernelSessionClient
  readonly binding: SessionBinding
  readonly protocolMinor: number
  readonly beforeSend?: () => Promise<boolean | void>
  readonly signal: AbortSignal | undefined
  readonly factoryOptions: KernelSessionFactoryOptions
}): Promise<boolean> {
  const { host, client, binding, protocolMinor, beforeSend, signal, factoryOptions } = input
  if (protocolMinor < TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR) return true
  const outcome = await pushPolicySnapshotWithRetry({
    client,
    kernelSessionId: binding.kernelSessionId,
    logicalSessionId: binding.logicalSessionId,
    params: binding.params,
    protocolMinor,
    factoryOptions,
    ...(beforeSend ? { beforeSend } : {}),
    signal
  })
  assertRecoveryClient(host, client, signal)
  if (outcome.accepted && outcome.version > 0) {
    binding.onPolicySynced?.(outcome.version)
  }
  return !binding.disposed
}

async function reconcileReconnectedApprovals(input: {
  readonly host: KernelExecutionHost
  readonly client: KernelSessionClient
  readonly binding: SessionBinding
  readonly snapshot: JsonValue
  readonly sameInstance: boolean
  readonly kernelInstanceId: string | undefined
  readonly protocolMinor: number
  readonly snapshotEpoch: number | undefined
  readonly signal: AbortSignal | undefined
  readonly factoryOptions: KernelSessionFactoryOptions
}): Promise<boolean> {
  const {
    host,
    client,
    binding,
    snapshot,
    sameInstance,
    kernelInstanceId,
    protocolMinor,
    snapshotEpoch,
    signal,
    factoryOptions
  } = input
  if (!sameInstance || !binding.sink.reconcileApprovals) return true
  const snapshotRecord = record(snapshot)
  const pendingApprovalIds = Array.isArray(snapshotRecord?.pendingApprovalIds)
    ? snapshotRecord.pendingApprovalIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      )
    : undefined
  // On same-instance reconnect, deliver and settle deferred approval responses (especially
  // `denied`) BEFORE `session.policy.set` pushes any updated mode (`auto`/`full`) so a
  // policy update can never auto-approve a tool call the user already denied while offline.
  const settled = await binding.sink.reconcileApprovals(
    {
      sameInstance,
      ...(kernelInstanceId ? { kernelInstanceId } : {}),
      protocolMinor,
      ...(pendingApprovalIds ? { pendingApprovalIds } : {}),
      ...(snapshotEpoch !== undefined ? { snapshotEpoch } : {})
    },
    (requestId, result) =>
      deliverApprovalResponseOnClient({
        client,
        kernelSessionId: binding.kernelSessionId,
        requestId,
        result,
        isSessionInactive: () => binding.disposed,
        isClientCurrent: () => host.isCurrent(client),
        rpcTimeouts: factoryOptions.rpcTimeouts,
        signal
      })
  )
  assertRecoveryClient(host, client, signal)
  if (binding.disposed) return false
  if (!settled) {
    throw new KernelEngineError(
      'INTERNAL',
      'Pending approval reconciliation did not settle before policy sync.'
    )
  }
  return true
}

export async function reopenHostSessionsForFactory(input: {
  readonly host: KernelExecutionHost
  readonly client: KernelSessionClient
  readonly bindings: readonly SessionBinding[]
  readonly factoryOptions: KernelSessionFactoryOptions
  readonly options?: ReopenHostSessionsOptions
  readonly onLostBinding?: (binding: SessionBinding, error: Error) => void
}): Promise<(() => void) | undefined> {
  const { host, client, bindings, factoryOptions, options, onLostBinding } = input
  const connection = options?.connection ?? host.currentConnection()
  const kernelInstanceId = connection?.greeting.kernelInstanceId
  const protocolMinor = connection?.greeting.protocol.minor ?? 0
  const signal = options?.signal
  const sameInstance = options?.sameInstance === true
  const shouldResetStreaming = options?.replayGap === true || !sameInstance
  const reopened: ReopenedSessionResult[] = []
  const lostBindings: SessionBinding[] = []

  if (shouldResetStreaming) {
    for (const binding of bindings) binding.streamingAccumulator?.reset()
  }

  for (const binding of bindings) {
    assertRecoveryClient(host, client, signal)
    // Bump epoch before session.snapshot so approvals emitted concurrently with or after
    // the snapshot are stamped with a newer epoch and never treated as stale.
    const snapshotEpoch = binding.sink.beginReconnect?.()
    const fetched = await fetchBindingSnapshot({
      host,
      client,
      connection,
      binding,
      sameInstance,
      protocolMinor,
      signal,
      factoryOptions
    })
    assertRecoveryClient(host, client, signal)
    if (binding.disposed) continue
    if (fetched.lost) {
      lostBindings.push(binding)
      continue
    }
    const { snapshot, maxWaiterSeq } = fetched
    const ensureApprovalsSettled = (): Promise<boolean> =>
      reconcileReconnectedApprovals({
        host,
        client,
        binding,
        snapshot,
        sameInstance,
        kernelInstanceId,
        protocolMinor,
        snapshotEpoch,
        signal,
        factoryOptions
      })
    if (!(await ensureApprovalsSettled())) {
      continue
    }
    if (
      !(await syncReconnectedPolicySnapshot({
        host,
        client,
        binding,
        protocolMinor,
        ...(sameInstance ? { beforeSend: ensureApprovalsSettled } : {}),
        signal,
        factoryOptions
      }))
    ) {
      continue
    }
    const state = stateFromKernel(snapshot, binding)
    reopened.push({
      binding,
      host,
      snapshot,
      state,
      sameInstance,
      kernelInstanceId,
      protocolMinor,
      snapshotEpoch,
      maxWaiterSeq
    })
  }

  const commit = (): void => {
    for (const entry of reopened) finishReopenedSession(entry)
    for (const binding of lostBindings) {
      if (binding.disposed) continue
      binding.streamingAccumulator?.reset()
      const lostError = new KernelEngineError(
        'SESSION_NOT_FOUND',
        'In-memory kernel session was lost after kernel reconnect.'
      )
      host.settleSessionWaiters(binding.kernelSessionId, {
        status: 'unknown',
        detail: lostError.message
      })
      onLostBinding?.(binding, lostError)
    }
  }
  if (options?.deferNotifications) return commit
  commit()
  return undefined
}
