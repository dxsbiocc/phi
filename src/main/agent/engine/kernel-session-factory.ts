import { rmSync } from 'node:fs'
import { join } from 'node:path'

import {
  isKernelHostCapabilityName,
  SESSION_FORK_CUT_PROTOCOL_MINOR,
  type JsonValue,
  type KernelEventFrame
} from '../../../shared/kernel-protocol'
import type { ToolPolicySnapshot } from '../../../shared/tool-policy'
import type {
  PhiHostRequestHandler,
  PhiHistoryForkParams,
  PhiHistoryForkResult,
  PhiSessionCreateParams,
  RuntimeSelectionControl
} from './types'
import type {
  RoutedSessionDriver,
  RoutedSessionFactory,
  RoutedSessionSink
} from './session-routing-engine'
import { readAndPlanKernelHistory } from './kernel-history'
import {
  findPhiSessionById,
  getSessionDir,
  recordKernelRuntimeReference
} from '../session/session-store'
import type { PhiSessionManifest } from '../session/session-store'
import type { KernelRuntimeRef } from '../session/runtime-reference'
import { KernelRoutedSessionDriver } from './kernel-routed-session-driver'
import { KernelExecutionHost } from './kernel-execution-host'
import { type KernelRequestOptions } from './kernel-client'
import { projectKernelEvent } from './kernel-event-projection'
import { discoverLocalEnabledSkillNames } from '../remote-kernel-skills'
import {
  kernelHistoryAdoptionRequest,
  publishKernelHistoryAdoption,
  verifiedKernelAdoption
} from './kernel-session-history'
import {
  reopenHostSessionsForFactory,
  type ReopenHostSessionsOptions
} from './kernel-session-reopen'
import {
  policyVersionKey,
  reconcileInitialPolicySnapshot,
  resolvePolicySnapshotForKernel
} from './kernel-session-policy'
import {
  KernelEngineError,
  assertKernelConnectionIdentity,
  buildKernelRuntimeReference,
  createSessionBinding,
  directKernelSessionFromParams,
  enqueueEarlySessionEvent,
  engineError,
  errorFrom,
  kernelForkSourceParams,
  kernelRequestOptions,
  kernelRpcTimeoutMs,
  kernelSessionIdFromJournalPath,
  record,
  rewriteLegacyHostParams,
  runtimeReferenceMatchesConnection,
  sessionCreateParams,
  sessionOpenParams,
  sessionResources,
  stateFromKernel,
  stringValue,
  type KernelSessionClient,
  type KernelSessionConnection,
  type KernelSessionFactoryOptions,
  type LocalKernelRuntimeRef,
  type SessionBinding
} from './kernel-session-support'

export {
  KernelEngineError,
  jsonSafeResourceSnapshot,
  kernelRpcTimeoutMs
} from './kernel-session-support'
export type {
  KernelSessionClient,
  KernelSessionConnection,
  KernelSessionFactoryOptions,
  KernelSessionLaunchContext,
  KernelSessionLauncher
} from './kernel-session-support'

const MAX_EARLY_EVENT_SESSIONS = 64
export const DEFAULT_IDLE_HOST_TTL_MS = 5 * 60 * 1000

type HostBindingLifecycleObserver = {
  onBindingRegistered?: (binding: {
    readonly hostKey: string
    readonly kernelSessionId: string
    readonly logicalSessionId: string
    readonly params: PhiSessionCreateParams
  }) => void
  onBindingRemoved?: (binding: {
    readonly hostKey: string
    readonly kernelSessionId: string
    readonly logicalSessionId: string
  }) => void
}

export class KernelSessionFactory implements RoutedSessionFactory {
  private readonly hosts = new Map<string, KernelExecutionHost>()
  private readonly bindingsByLogical = new Map<string, SessionBinding>()
  private readonly bindingsByKernel = new Map<string, SessionBinding>()
  /** The host of each remote fork, so a fork the desktop fails to adopt can be closed there. */
  private readonly remoteForkHosts = new Map<string, string>()
  private readonly hostHandlers = new Map<string, PhiHostRequestHandler>()
  private readonly hostBindingObservers = new Map<string, HostBindingLifecycleObserver>()
  private readonly pendingByHost = new Map<
    string,
    {
      readonly logicalSessionId: string
      readonly params: PhiSessionCreateParams
      kernelSessionId?: string
    }
  >()
  private readonly creationTails = new Map<string, Promise<void>>()
  private readonly earlyEvents = new Map<
    string,
    Array<{
      host: KernelExecutionHost
      event: KernelEventFrame
      payload?: Record<string, JsonValue>
    }>
  >()
  private readonly idleHostTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly idleHostTtlMs: number

  constructor(private readonly options: KernelSessionFactoryOptions) {
    const rawTtl = options.idleHostTtlMs
    this.idleHostTtlMs =
      rawTtl === undefined
        ? DEFAULT_IDLE_HOST_TTL_MS
        : Number.isFinite(rawTtl) && rawTtl > 0
          ? Math.floor(rawTtl)
          : 0
  }

  activeHostCount(): number {
    return this.hosts.size
  }

  private cancelIdleHostClose(hostKey: string): void {
    const timer = this.idleHostTimers.get(hostKey)
    if (!timer) return
    clearTimeout(timer)
    this.idleHostTimers.delete(hostKey)
  }

  private scheduleIdleHostClose(hostKey: string): void {
    if (this.idleHostTtlMs <= 0) return
    if (this.idleHostTimers.has(hostKey)) return
    if (this.hasLiveSessions(hostKey) || this.pendingByHost.has(hostKey)) return
    const timer = setTimeout(() => {
      this.idleHostTimers.delete(hostKey)
      if (this.hasLiveSessions(hostKey) || this.pendingByHost.has(hostKey)) return
      const host = this.hosts.get(hostKey)
      if (!host) return
      this.hosts.delete(hostKey)
      this.clearEarlyEventsForHost(hostKey)
      void host.close().catch(() => undefined)
    }, this.idleHostTtlMs)
    timer.unref?.()
    this.idleHostTimers.set(hostKey, timer)
  }

  rpcTimeoutMs(method: string): number | undefined {
    return kernelRpcTimeoutMs(method, this.options.rpcTimeouts)
  }

  private requestOptions(method: string, signal?: AbortSignal): KernelRequestOptions | undefined {
    return kernelRequestOptions(method, this.options.rpcTimeouts, signal)
  }

  async historyOpen(params: {
    agentDir: string
    path: string
    cwd?: string
  }): Promise<{ cwd?: string; sessionFile?: string } | undefined> {
    const prefix = 'phi-session:'
    if (!params.path.startsWith(prefix)) return undefined
    const phiSessionId = params.path.slice(prefix.length)
    const manifest = findPhiSessionById(phiSessionId)
    if (!manifest) return undefined
    const remote = manifest.projectLocation?.kind === 'ssh'
    if (remote && !manifest.kernelRuntimeRef && !manifest.runtimeRef) {
      throw new KernelEngineError(
        'CAPABILITY_UNAVAILABLE',
        'Legacy SSH sessions remain read-only.',
        {
          reason: 'legacy_ssh_read_only',
          action: 'reopen'
        }
      )
    }
    return { cwd: manifest.cwd, sessionFile: params.path }
  }

  async historyFork(params: PhiHistoryForkParams): Promise<PhiHistoryForkResult | undefined> {
    const source = this.historyForkSource(params.path)
    if (!source) return undefined
    const { reference } = source
    const sourceParams = this.forkSourceParams(source, params.path)
    const host = this.hostFor(sourceParams)
    try {
      return await this.runHistoryForkOnHost(params, reference, sourceParams, host)
    } finally {
      if (!this.hasLiveSessions(host.key) && !this.pendingByHost.has(host.key)) {
        this.scheduleIdleHostClose(host.key)
      }
    }
  }

  private async runHistoryForkOnHost(
    params: PhiHistoryForkParams,
    reference: KernelRuntimeRef,
    sourceParams: PhiSessionCreateParams,
    host: KernelExecutionHost
  ): Promise<PhiHistoryForkResult> {
    const client = await host.client(sourceParams, new AbortController().signal)
    if (
      (host.currentConnection()?.greeting.protocol.minor ?? 0) < SESSION_FORK_CUT_PROTOCOL_MINOR
    ) {
      throw new KernelEngineError(
        'CAPABILITY_UNAVAILABLE',
        '本地内核版本过旧，无法从所选消息分叉；请重新打开会话后重试。',
        { reason: 'kernel_fork_cut_protocol_upgrade_required', action: 'reopen' }
      )
    }
    await this.openKernelSession(client, reference.kernelSessionId, {})
    // The fork's runtime is created before the desktop knows its id. Its host requests (skill
    // tools, environments) must still resolve to the source's project, as a new session's do.
    const result = await this.withHostCreation(host.key, async () => {
      this.pendingByHost.set(host.key, {
        logicalSessionId: sourceParams.sessionId,
        params: structuredClone(sourceParams)
      })
      try {
        return record(
          await client.request(
            'session.fork',
            { cut: { userMessages: params.userMessages, selectedIndex: params.selectedIndex } },
            { sessionId: reference.kernelSessionId },
            this.requestOptions('session.fork')
          )
        )
      } finally {
        this.pendingByHost.delete(host.key)
        this.clearEarlyEventsForHost(host.key)
      }
    })
    const forkedSessionId = stringValue(result?.sessionId)
    const forkedPath = stringValue(result?.sessionFile)
    if (
      !forkedSessionId ||
      !forkedPath ||
      kernelSessionIdFromJournalPath(forkedPath, reference.host.agentDir) !== forkedSessionId
    ) {
      if (forkedSessionId) {
        await client
          .request(
            'session.close',
            {},
            { sessionId: forkedSessionId },
            this.requestOptions('session.close')
          )
          .catch(() => undefined)
        if (reference.host.kind === 'local')
          this.removeLocalKernelFork(reference.host.agentDir, forkedSessionId)
      }
      throw new TypeError('Kernel fork result omitted a valid persistent session identity.')
    }
    if (reference.host.kind === 'ssh') this.remoteForkHosts.set(forkedSessionId, host.key)
    return {
      path: forkedPath,
      kernelRuntimeRef: { ...reference, kernelSessionId: forkedSessionId }
    }
  }

  private forkSourceParams(
    source: NonNullable<ReturnType<KernelSessionFactory['historyForkSource']>>,
    path: string
  ): PhiSessionCreateParams {
    const { phiSessionId, manifest, reference } = source
    const binding = this.bindingForPhiSession(phiSessionId, reference.kernelSessionId)
    if (binding) return binding.params
    // A remote kernel is reached only through the source session's own launch; the desktop
    // attaches that session before asking for the fork.
    if (reference.host.kind === 'ssh') {
      throw new KernelEngineError(
        'CAPABILITY_UNAVAILABLE',
        '远程会话尚未连接，无法分叉；请稍后重试。',
        {
          reason: 'remote_kernel_fork_source_detached',
          action: 'reopen'
        }
      )
    }
    return kernelForkSourceParams(phiSessionId, path, manifest, reference as LocalKernelRuntimeRef)
  }

  /** Bindings are keyed by runtime session; a fork names the Phi session it came from. */
  private bindingForPhiSession(
    phiSessionId: string,
    kernelSessionId: string
  ): SessionBinding | undefined {
    const direct = this.bindingsByLogical.get(phiSessionId)
    if (direct) return direct
    const byKernel = this.bindingsByKernel.get(kernelSessionId)
    return byKernel &&
      (byKernel.params.phiSessionId ?? byKernel.params.remoteProject?.phiSessionId) === phiSessionId
      ? byKernel
      : undefined
  }

  private historyForkSource(path: string):
    | {
        phiSessionId: string
        manifest: PhiSessionManifest
        reference: KernelRuntimeRef
      }
    | undefined {
    const prefix = 'phi-session:'
    if (!path.startsWith(prefix)) return undefined
    const phiSessionId = path.slice(prefix.length)
    const manifest = findPhiSessionById(phiSessionId)
    const reference = manifest?.kernelRuntimeRef
    if (!manifest || !reference) return undefined
    return {
      phiSessionId,
      manifest,
      reference: this.currentLocalReference(phiSessionId, reference)
    }
  }

  /**
   * A moved local data directory keeps its kernel sessions under the current agent directory,
   * so a fork must address that host rather than the one the manifest recorded.
   */
  private currentLocalReference(
    phiSessionId: string,
    reference: KernelRuntimeRef
  ): KernelRuntimeRef {
    if (reference.host.kind !== 'local') return reference
    const binding = this.bindingForPhiSession(phiSessionId, reference.kernelSessionId)
    const agentDir =
      binding?.params.agentDir ?? this.options.localAgentDir?.() ?? reference.host.agentDir
    return { ...reference, host: { kind: 'local', agentDir } }
  }

  async discardHistoryFork(result: PhiHistoryForkResult): Promise<boolean> {
    const reference = result.kernelRuntimeRef
    if (reference?.host.kind === 'ssh') {
      const hostKey = this.remoteForkHosts.get(reference.kernelSessionId)
      this.remoteForkHosts.delete(reference.kernelSessionId)
      if (!hostKey) return false
      await this.hosts
        .get(hostKey)
        ?.currentConnection()
        ?.client.request(
          'session.close',
          {},
          { sessionId: reference.kernelSessionId },
          this.requestOptions('session.close')
        )
        .catch(() => undefined)
      return true
    }
    if (!reference || reference.host.kind !== 'local') return false
    const recordedDir = reference.host.agentDir
    const currentDir = this.options.localAgentDir?.() ?? recordedDir
    // The fork result already carries the current directory; tolerate a stale recorded one.
    const agentDir =
      kernelSessionIdFromJournalPath(result.path, currentDir) === reference.kernelSessionId
        ? currentDir
        : recordedDir
    if (kernelSessionIdFromJournalPath(result.path, agentDir) !== reference.kernelSessionId) {
      return false
    }
    const host = this.hosts.get(`local:${agentDir}`)
    await host
      ?.currentConnection()
      ?.client.request(
        'session.close',
        {},
        { sessionId: reference.kernelSessionId },
        this.requestOptions('session.close')
      )
      .catch(() => undefined)
    return true
  }

  private removeLocalKernelFork(agentDir: string, sessionId: string): void {
    if (!sessionId || sessionId === '.' || sessionId === '..' || /[/\\]/.test(sessionId)) return
    rmSync(join(agentDir, 'phi-kernel', 'sessions', sessionId), {
      recursive: true,
      force: true
    })
  }

  registerHostHandler(method: string, handler: PhiHostRequestHandler): () => void {
    if (!isKernelHostCapabilityName(method)) return () => undefined
    this.hostHandlers.set(method, handler)
    for (const host of this.hosts.values()) host.rebindHostHandler(method, handler)
    return () => {
      if (this.hostHandlers.get(method) !== handler) return
      this.hostHandlers.delete(method)
      for (const host of this.hosts.values()) host.rebindHostHandler(method, undefined)
    }
  }

  hostCapabilityNames(): string[] {
    return [...new Set([...this.hostHandlers.keys(), ...(this.options.hostCapabilities ?? [])])]
      .filter(isKernelHostCapabilityName)
      .sort()
  }

  configureClient(
    client: KernelSessionClient,
    hostKey?: string,
    onHostHandlerDisposer?: (method: string, dispose: () => void) => void
  ): () => void {
    const cleanup: Array<() => void> = []
    for (const [method, handler] of this.hostHandlers.entries()) {
      const dispose = this.bindHostHandler(client, method, handler, hostKey)
      if (onHostHandlerDisposer) onHostHandlerDisposer(method, dispose)
      else cleanup.push(dispose)
    }
    const configured = hostKey
      ? this.options.configureClient?.(client, {
          hostKey,
          resolveSession: (kernelSessionId) => this.resolveDesktopSession(hostKey, kernelSessionId),
          snapshotSession: (kernelSessionId) => {
            const binding = this.bindingsByKernel.get(kernelSessionId)
            return binding ? structuredClone(binding.state) : undefined
          },
          syncSessionResources: async (kernelSessionId, signal, options) => {
            const binding = this.bindingsByKernel.get(kernelSessionId)
            if (!binding || binding.hostKey !== hostKey || binding.disposed) return
            const host = this.hosts.get(hostKey)
            const synced = await host
              ?.currentConnection()
              ?.syncSessionResources?.(kernelSessionId, binding.params, signal, options)
            binding.enabledSkillNames =
              synced?.enabledSkillNames ??
              discoverLocalEnabledSkillNames(
                binding.params.cwd,
                binding.params.agentDir,
                binding.params.resourceOptions?.noSkills === true || Boolean(binding.params.noTools)
              )
          },
          observeHostBindings: (observer) => {
            this.hostBindingObservers.set(hostKey, observer)
          }
        })
      : undefined
    if (configured) cleanup.push(configured)
    return () => {
      for (const remove of cleanup.reverse()) remove()
    }
  }

  private resolveDesktopSession(
    hostKey: string,
    kernelSessionId: string
  ):
    | {
        readonly logicalSessionId: string
        readonly kernelSessionId: string
        readonly params: PhiSessionCreateParams
      }
    | undefined {
    const binding = this.bindingsByKernel.get(kernelSessionId)
    if (binding?.hostKey === hostKey) {
      return {
        logicalSessionId: binding.logicalSessionId,
        kernelSessionId,
        params: binding.params
      }
    }
    const pending = this.pendingByHost.get(hostKey)
    if (!pending) return undefined
    if (pending.kernelSessionId && pending.kernelSessionId !== kernelSessionId) return undefined
    pending.kernelSessionId = kernelSessionId
    return { ...pending, kernelSessionId }
  }

  bindHostHandler(
    client: KernelSessionClient,
    method: string,
    handler: PhiHostRequestHandler,
    hostKey?: string
  ): () => void {
    return client.registerHostHandler(method, (params, context) => {
      const binding = context.sessionId
        ? hostKey
          ? this.resolveDesktopSession(hostKey, context.sessionId)
          : this.bindingsByKernel.get(context.sessionId)
        : undefined
      const trustedParams = binding ? rewriteLegacyHostParams(params, binding) : params
      const toolCallId = stringValue(record(params)?.toolCallId)
      return handler(trustedParams, {
        signal: context.signal,
        ...(binding
          ? {
              originSessionId: binding.logicalSessionId,
              kernelOrigin: true as const,
              ...(context.runId ? { kernelRunId: context.runId } : {})
            }
          : context.sessionId
            ? { originSessionId: context.sessionId }
            : {}),
        ...(context.agentRunId ? { agentRunId: context.agentRunId } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        ...(context.frameId ? { frameId: context.frameId } : {})
      })
    })
  }

  get policySnapshotOptions(): Pick<KernelSessionFactoryOptions, 'buildPolicySnapshot'> {
    return this.options
  }

  currentPolicyVersion(
    logicalSessionId: string,
    params: PhiSessionCreateParams
  ): number | undefined {
    return this.options.currentPolicyVersion?.(policyVersionKey(logicalSessionId, params))
  }

  advancePolicyVersionFloor(
    logicalSessionId: string,
    params: PhiSessionCreateParams,
    floorVersion: number
  ): boolean {
    return (
      this.options.advancePolicyVersionFloor?.(
        policyVersionKey(logicalSessionId, params),
        floorVersion
      ) === true
    )
  }

  async create(
    params: PhiSessionCreateParams,
    signal: AbortSignal,
    sink: RoutedSessionSink,
    control?: RuntimeSelectionControl
  ): Promise<RoutedSessionDriver> {
    control?.assertCurrent()
    signal.throwIfAborted()
    if (!params.model) {
      throw new KernelEngineError(
        'MODEL_UNAVAILABLE',
        '尚未配置可用模型，请先在设置中配置模型提供商'
      )
    }
    const host = this.hostFor(params)
    await host.client(params, signal)
    control?.assertCurrent()
    signal.throwIfAborted()
    const resources = sessionResources(params)
    const {
      provisional,
      client: currentClient,
      wasOpened,
      initialPolicySnapshot
    } = await this.withHostCreation(host.key, async () => {
      control?.assertCurrent()
      signal.throwIfAborted()
      const activeClient = await host.client(params, signal)
      control?.assertCurrent()
      signal.throwIfAborted()
      this.pendingByHost.set(host.key, {
        logicalSessionId: params.sessionId,
        params: structuredClone(params)
      })
      try {
        const resolved = await this.resolveKernelSession(
          params,
          host,
          activeClient,
          resources,
          signal
        )
        const kernelSessionId = resolved.sessionId
        const binding = createSessionBinding({
          params,
          kernelSessionId,
          hostKey: host.key,
          resources,
          ...(resolved.sessionFile ? { sessionFile: resolved.sessionFile } : {}),
          sink,
          connection: host.currentConnection()
        })
        this.bindingsByLogical.set(params.sessionId, binding)
        this.bindingsByKernel.set(kernelSessionId, binding)
        this.notifyBindingRegistered(binding)
        const early = this.earlyEvents.get(kernelSessionId) ?? []
        this.earlyEvents.delete(kernelSessionId)
        for (const item of early) this.projectEvent(item.host, item.event, item.payload)
        return {
          provisional: binding,
          client: activeClient,
          wasOpened: resolved.wasOpened === true,
          initialPolicySnapshot: resolved.initialPolicySnapshot
        }
      } finally {
        this.pendingByHost.delete(host.key)
        this.clearEarlyEventsForHost(host.key)
      }
    })
    const kernelSessionId = provisional.kernelSessionId
    try {
      const synced = await host
        .currentConnection()
        ?.syncSessionResources?.(kernelSessionId, params, signal)
      provisional.enabledSkillNames =
        synced?.enabledSkillNames ??
        discoverLocalEnabledSkillNames(
          params.cwd,
          params.agentDir,
          params.resourceOptions?.noSkills === true || Boolean(params.noTools)
        )
      const snapshotClient = host.currentConnection()?.client ?? currentClient
      provisional.state = stateFromKernel(
        await snapshotClient.request(
          'session.snapshot',
          {},
          { sessionId: kernelSessionId },
          this.requestOptions('session.snapshot', signal)
        ),
        provisional
      )
      await reconcileInitialPolicySnapshot({
        client: host.currentConnection()?.client ?? snapshotClient,
        kernelSessionId,
        logicalSessionId: provisional.logicalSessionId,
        params,
        protocolMinor: provisional.protocolMinor ?? 0,
        factoryOptions: this.options,
        initialSnapshot: initialPolicySnapshot,
        wasOpened,
        signal
      })
      this.recordRuntimeReference(params, host, kernelSessionId)
      return new KernelRoutedSessionDriver(this, host, provisional)
    } catch (error) {
      provisional.disposed = true
      this.removeBinding(provisional)
      const closeClient = host.currentConnection()?.client ?? currentClient
      await closeClient
        .request(
          'session.close',
          {},
          { sessionId: kernelSessionId },
          this.requestOptions('session.close')
        )
        .catch(() => undefined)
      throw engineError(error)
    }
  }

  private async withHostCreation<T>(hostKey: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.creationTails.get(hostKey) ?? Promise.resolve()
    const gate = Promise.withResolvers<void>()
    const tail = previous.then(() => gate.promise)
    this.creationTails.set(hostKey, tail)
    await previous
    try {
      return await operation()
    } finally {
      gate.resolve()
      if (this.creationTails.get(hostKey) === tail) this.creationTails.delete(hostKey)
    }
  }

  private async resolveKernelSession(
    params: PhiSessionCreateParams,
    host: KernelExecutionHost,
    client: KernelSessionClient,
    resources: JsonValue,
    signal?: AbortSignal
  ): Promise<{
    sessionId: string
    sessionFile?: string
    wasOpened?: boolean
    initialPolicySnapshot?: ToolPolicySnapshot
  }> {
    const protocolMinor = host.currentConnection()?.greeting.protocol.minor ?? 0
    const policySnapshot = resolvePolicySnapshotForKernel(protocolMinor, this.options, {
      logicalSessionId: params.sessionId,
      params
    })
    const manifest = params.phiSessionId ? findPhiSessionById(params.phiSessionId) : null
    const existing = manifest?.kernelRuntimeRef
    const recorded = await this.openRecordedKernelSession(params, host, client, {
      reference: existing,
      resources,
      policySnapshot,
      signal
    })
    if (recorded) {
      return { sessionId: recorded, wasOpened: true, initialPolicySnapshot: policySnapshot }
    }

    const direct = directKernelSessionFromParams(params, host.currentConnection())
    if (direct) {
      await this.openKernelSession(client, direct.sessionId, resources, signal, policySnapshot)
      return { ...direct, wasOpened: true, initialPolicySnapshot: policySnapshot }
    }

    if (params.sessionManager.kind === 'open' && manifest && params.phiSessionId) {
      return {
        sessionId: await this.adoptHistory(
          params as PhiSessionCreateParams & { phiSessionId: string },
          host,
          client,
          { resources, manifest, policySnapshot, signal }
        ),
        wasOpened: true,
        initialPolicySnapshot: policySnapshot
      }
    }

    const created = record(
      await client.request(
        'session.create',
        sessionCreateParams(params, resources, policySnapshot),
        {},
        this.requestOptions('session.create', signal)
      )
    )
    const createdId = stringValue(created?.sessionId)
    if (!createdId) throw new TypeError('Kernel create result omitted sessionId.')
    const sessionFile = stringValue(created?.sessionFile)
    if (params.sessionManager.kind !== 'memory' && !sessionFile) {
      throw new TypeError('Persistent kernel create result omitted sessionFile.')
    }
    return {
      sessionId: createdId,
      ...(sessionFile ? { sessionFile } : {}),
      initialPolicySnapshot: policySnapshot
    }
  }

  /** Opens the session the manifest recorded; undefined when there is none to reattach. */
  private async openRecordedKernelSession(
    params: PhiSessionCreateParams,
    host: KernelExecutionHost,
    client: KernelSessionClient,
    options: {
      readonly reference: KernelRuntimeRef | undefined
      readonly resources: JsonValue
      readonly policySnapshot?: import('../../../shared/tool-policy').ToolPolicySnapshot
      readonly signal?: AbortSignal
    }
  ): Promise<string | undefined> {
    const { reference, resources, policySnapshot, signal } = options
    if (!reference) return undefined
    if (this.runtimeReferenceMatches(params, host, reference)) {
      await this.openKernelSession(
        client,
        reference.kernelSessionId,
        resources,
        signal,
        policySnapshot
      )
      return reference.kernelSessionId
    }
    // A local data directory that moved keeps its kernel sessions under the new agent
    // directory: reattach by id, and never fall back to adopting or starting empty.
    if (params.remoteProject || reference.host.kind !== 'local') return undefined
    try {
      await this.openKernelSession(
        client,
        reference.kernelSessionId,
        resources,
        signal,
        policySnapshot
      )
    } catch (error) {
      throw new KernelEngineError(
        'CAPABILITY_UNAVAILABLE',
        `The conversation's kernel history was not found in the current data directory (it was recorded under ${reference.host.agentDir}). ${errorFrom(error).message} [reason:kernel_history_missing] [recorded:${encodeURIComponent(reference.host.agentDir)}]`,
        { reason: 'kernel_history_missing', action: 'reopen' }
      )
    }
    return reference.kernelSessionId
  }

  private async openKernelSession(
    client: KernelSessionClient,
    sessionId: string,
    resources: JsonValue,
    signal?: AbortSignal,
    policySnapshot?: ToolPolicySnapshot
  ): Promise<void> {
    const opened = record(
      await client.request(
        'session.open',
        sessionOpenParams(sessionId, resources, policySnapshot),
        {},
        this.requestOptions('session.open', signal)
      )
    )
    if (stringValue(opened?.sessionId) !== sessionId) {
      throw new TypeError('Kernel opened a different persistent session.')
    }
  }

  private async adoptHistory(
    params: PhiSessionCreateParams & { phiSessionId: string },
    host: KernelExecutionHost,
    client: KernelSessionClient,
    options: {
      readonly resources: JsonValue
      readonly manifest: PhiSessionManifest
      readonly policySnapshot?: import('../../../shared/tool-policy').ToolPolicySnapshot
      readonly signal?: AbortSignal
    }
  ): Promise<string> {
    const { resources, manifest, policySnapshot, signal } = options
    const plan = params.remoteProject
      ? await host.currentConnection()?.planHistory?.(params)
      : await readAndPlanKernelHistory({
          phiSessionDirectory: getSessionDir(params.phiSessionId),
          phiSessionId: params.phiSessionId
        })
    if (!plan) {
      throw new KernelEngineError(
        'CAPABILITY_UNAVAILABLE',
        'Remote RPC-era history needs ownership verification before kernel adoption.',
        { reason: 'remote_history_probe_required', action: 'reopen' }
      )
    }
    if (plan.action === 'read-only') {
      throw new KernelEngineError('CAPABILITY_UNAVAILABLE', plan.reason, {
        reason: 'history_read_only',
        action: 'reopen'
      })
    }
    const { adoptedId, sourceSha256 } = verifiedKernelAdoption(
      await client.request(
        'session.adopt',
        kernelHistoryAdoptionRequest(params, manifest, plan),
        {},
        this.requestOptions('session.adopt', signal)
      )
    )
    await this.openKernelSession(client, adoptedId, resources, signal, policySnapshot)
    const connection = host.currentConnection()
    const runtimeAgentDir = connection?.greeting.runtime.agentDir
    if (!runtimeAgentDir) throw new Error('Kernel adoption runtime identity is incomplete.')
    await publishKernelHistoryAdoption({
      params,
      plan,
      adoptedId,
      runtimeAgentDir,
      sourceSha256
    })
    return adoptedId
  }

  private runtimeReferenceMatches(
    params: PhiSessionCreateParams,
    host: KernelExecutionHost,
    reference: KernelRuntimeRef
  ): boolean {
    return runtimeReferenceMatchesConnection(params, host.currentConnection(), reference)
  }

  private recordRuntimeReference(
    params: PhiSessionCreateParams,
    host: KernelExecutionHost,
    kernelSessionId: string
  ): void {
    if (!params.phiSessionId) return
    recordKernelRuntimeReference(
      params.phiSessionId,
      buildKernelRuntimeReference(params, host.currentConnection(), kernelSessionId)
    )
  }

  async stop(): Promise<void> {
    for (const timer of this.idleHostTimers.values()) {
      clearTimeout(timer)
    }
    this.idleHostTimers.clear()
    await Promise.allSettled([...this.hosts.values()].map((host) => host.close()))
    this.hosts.clear()
    this.earlyEvents.clear()
    this.hostBindingObservers.clear()
  }

  private notifyBindingRegistered(binding: SessionBinding): void {
    this.cancelIdleHostClose(binding.hostKey)
    const info = {
      hostKey: binding.hostKey,
      kernelSessionId: binding.kernelSessionId,
      logicalSessionId: binding.logicalSessionId,
      params: binding.params
    }
    this.options.onBindingRegistered?.(info)
    this.hostBindingObservers.get(binding.hostKey)?.onBindingRegistered?.(info)
  }

  removeBinding(binding: SessionBinding): void {
    binding.streamingAccumulator?.reset()
    let removed = false
    if (this.bindingsByLogical.get(binding.logicalSessionId) === binding) {
      this.bindingsByLogical.delete(binding.logicalSessionId)
      removed = true
    }
    if (this.bindingsByKernel.get(binding.kernelSessionId) === binding) {
      this.bindingsByKernel.delete(binding.kernelSessionId)
      removed = true
    }
    if (removed) {
      const info = {
        hostKey: binding.hostKey,
        kernelSessionId: binding.kernelSessionId,
        logicalSessionId: binding.logicalSessionId
      }
      this.options.onBindingRemoved?.(info)
      this.hostBindingObservers.get(binding.hostKey)?.onBindingRemoved?.(info)
      if (!this.hasLiveSessions(binding.hostKey) && !this.pendingByHost.has(binding.hostKey)) {
        this.scheduleIdleHostClose(binding.hostKey)
      }
    }
  }

  hasLiveSessions(hostKey: string): boolean {
    return [...this.bindingsByLogical.values()].some(
      (binding) => binding.hostKey === hostKey && !binding.disposed
    )
  }

  resetHostStreamingAccumulators(hostKey: string): void {
    for (const binding of this.bindingsByLogical.values()) {
      if (binding.hostKey === hostKey) binding.streamingAccumulator?.reset()
    }
  }

  interruptHost(hostKey: string, error: Error): void {
    for (const binding of this.bindingsByLogical.values()) {
      if (binding.hostKey !== hostKey || binding.disposed) continue
      binding.streamingAccumulator?.reset()
      if (binding.onInterrupt) binding.onInterrupt(error)
      else binding.sink.interrupted?.(error)
      binding.sink.event({
        type: 'notice',
        level: 'error',
        message: error.message,
        source: 'kernel'
      })
    }
    this.options.onDiagnostic?.(error)
  }

  async reopenHostSessions(
    host: KernelExecutionHost,
    client: KernelSessionClient,
    options?: ReopenHostSessionsOptions
  ): Promise<(() => void) | undefined> {
    const bindings = [...this.bindingsByLogical.values()].filter(
      (binding) => binding.hostKey === host.key && !binding.disposed
    )
    return reopenHostSessionsForFactory({
      host,
      client,
      bindings,
      factoryOptions: this.options,
      options,
      onLostBinding: (binding, error) => {
        if (binding.disposed) return
        if (binding.onInterrupt) binding.onInterrupt(error)
        else binding.sink.interrupted?.(error)
        binding.sink.event({
          type: 'notice',
          level: 'error',
          message: error.message,
          source: 'kernel'
        })
        binding.disposed = true
        this.removeBinding(binding)
      }
    })
  }

  assertConnectionIdentity(
    params: PhiSessionCreateParams,
    connection: KernelSessionConnection
  ): void {
    assertKernelConnectionIdentity(params, connection)
  }

  private clearEarlyEventsForHost(hostKey: string): void {
    for (const [sessionId, entries] of this.earlyEvents) {
      const remaining = entries.filter((entry) => entry.host.key !== hostKey)
      if (remaining.length === 0) this.earlyEvents.delete(sessionId)
      else if (remaining.length !== entries.length) this.earlyEvents.set(sessionId, remaining)
    }
  }

  projectEvent(
    host: KernelExecutionHost,
    event: KernelEventFrame,
    payload: Record<string, JsonValue> | undefined
  ): void {
    if (!event.sessionId) return
    const binding = this.bindingsByKernel.get(event.sessionId)
    if (!binding) {
      if (!this.pendingByHost.has(host.key)) return
      if (
        !this.earlyEvents.has(event.sessionId) &&
        this.earlyEvents.size >= MAX_EARLY_EVENT_SESSIONS
      ) {
        const oldest = this.earlyEvents.keys().next().value
        if (oldest !== undefined) this.earlyEvents.delete(oldest)
      }
      const pending = this.earlyEvents.get(event.sessionId) ?? []
      enqueueEarlySessionEvent(pending, { host, event, ...(payload ? { payload } : {}) })
      this.earlyEvents.set(event.sessionId, pending)
      return
    }
    if (binding.hostKey !== host.key || binding.disposed) return
    projectKernelEvent(
      binding,
      event,
      payload,
      this.options.onPlanRunFinished,
      this.options.onResearchPlanUpdate
    )
  }

  private hostFor(params: PhiSessionCreateParams): KernelExecutionHost {
    const remote = params.remoteProject
    const key = remote ? `ssh:${remote.location.hostProfileId}` : `local:${params.agentDir}`
    this.cancelIdleHostClose(key)
    const existing = this.hosts.get(key)
    if (existing) return existing
    const launcher = remote ? this.options.launchRemote : this.options.launchLocal
    if (!launcher)
      throw new Error(`Kernel launcher is unavailable for ${remote ? 'remote' : 'local'}.`)
    const host = new KernelExecutionHost(key, this, launcher, {
      reconnectMaxAttempts: this.options.reconnectMaxAttempts,
      reconnectBackoffMs: this.options.reconnectBackoffMs,
      sleep: this.options.sleep,
      rpcTimeouts: this.options.rpcTimeouts,
      earlyCompletionLimit: this.options.earlyCompletionLimit
    })
    this.hosts.set(key, host)
    return host
  }
}
