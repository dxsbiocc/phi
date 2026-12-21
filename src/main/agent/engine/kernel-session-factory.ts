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
  OlderKernelProbeRequest,
  OlderKernelProbeResult,
  OlderKernelTakeoverRequest,
  OlderKernelTakeoverResult
} from '../../../shared/olderKernelWaitJobTypes'
import {
  createOlderBuildController,
  rethrowOlderKernelBusyError
} from './kernel-older-build-control'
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
import { findPhiSessionById, recordKernelRuntimeReference } from '../session/session-store'
import type { PhiSessionManifest } from '../session/session-store'
import type { KernelRuntimeRef } from '../session/runtime-reference'
import { KernelRoutedSessionDriver } from './kernel-routed-session-driver'
import { KernelExecutionHost } from './kernel-execution-host'
import { type KernelRequestOptions } from './kernel-client'
import { projectKernelEvent } from './kernel-event-projection'
import { discoverLocalEnabledSkillNames } from '../remote-kernel-skills'
import { adoptKernelSessionHistory } from './kernel-session-history'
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
  IdleHostCloser,
  bufferHostEarlyEvent,
  clearHostEarlyEvents,
  createKernelHostForParams,
  openPersistentKernelSession,
  resolveKernelHistoryOpen
} from './kernel-host-idle'
import {
  KernelEngineError,
  assertKernelConnectionIdentity,
  buildKernelRuntimeReference,
  createSessionBinding,
  directKernelSessionFromParams,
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
  private readonly idleHostCloser: IdleHostCloser

  constructor(private readonly options: KernelSessionFactoryOptions) {
    this.idleHostCloser = new IdleHostCloser(
      options.idleHostTtlMs,
      (hostKey) => !this.hasLiveSessions(hostKey) && !this.pendingByHost.has(hostKey),
      (hostKey) => {
        const host = this.hosts.get(hostKey)
        if (!host) return
        this.hosts.delete(hostKey)
        clearHostEarlyEvents(this.earlyEvents, hostKey)
        void host.close().catch(() => undefined)
      }
    )
  }

  activeHostCount(): number {
    return this.hosts.size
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
    return resolveKernelHistoryOpen(params.path, findPhiSessionById)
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
      this.idleHostCloser.schedule(host.key)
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
    await this.openKernelSession(host, client, reference.kernelSessionId, {})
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
        clearHostEarlyEvents(this.earlyEvents, host.key)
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
            if (!binding || binding.hostKey !== hostKey || binding.disposed) return undefined
            const host = this.hosts.get(hostKey)
            const synced = await host
              ?.currentConnection()
              ?.syncSessionResources?.(kernelSessionId, binding.params, signal, options)
            binding.enabledSkillNames =
              synced?.enabledSkillNames != null
                ? [...synced.enabledSkillNames]
                : discoverLocalEnabledSkillNames(
                    binding.params.cwd,
                    binding.params.agentDir,
                    binding.params.resourceOptions?.noSkills === true ||
                      Boolean(binding.params.noTools)
                  )
            return synced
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
        clearHostEarlyEvents(this.earlyEvents, host.key)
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
      await this.openKernelSession(
        host,
        client,
        direct.sessionId,
        resources,
        signal,
        policySnapshot
      )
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
        host,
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
        host,
        client,
        reference.kernelSessionId,
        resources,
        signal,
        policySnapshot
      )
    } catch (error) {
      if (error instanceof KernelEngineError && error.code === 'SESSION_BUSY') throw error
      throw new KernelEngineError(
        'CAPABILITY_UNAVAILABLE',
        `The conversation's kernel history was not found in the current data directory (it was recorded under ${reference.host.agentDir}). ${errorFrom(error).message} [reason:kernel_history_missing] [recorded:${encodeURIComponent(reference.host.agentDir)}]`,
        { reason: 'kernel_history_missing', action: 'reopen' }
      )
    }
    return reference.kernelSessionId
  }

  private async openKernelSession(
    host: KernelExecutionHost,
    client: KernelSessionClient,
    sessionId: string,
    resources: JsonValue,
    signal?: AbortSignal,
    policySnapshot?: ToolPolicySnapshot
  ): Promise<void> {
    try {
      const opts = this.requestOptions('session.open', signal)
      await openPersistentKernelSession(client, sessionId, resources, opts, policySnapshot)
    } catch (error) {
      rethrowOlderKernelBusyError(host, sessionId, error)
    }
  }

  private olderBuildControl(): ReturnType<typeof createOlderBuildController> {
    return createOlderBuildController({
      hosts: this.hosts,
      localAgentDir: this.options.localAgentDir,
      currentLocalReference: (id, ref) =>
        this.currentLocalReference(id, ref) as LocalKernelRuntimeRef,
      hostFor: (params) => this.hostFor(params),
      cancelIdleClose: (key) => this.idleHostCloser.cancel(key),
      scheduleIdleClose: (key) => this.idleHostCloser.schedule(key),
      requestOptions: (method) => this.requestOptions(method)
    })
  }

  takeoverOlderBuild(request: OlderKernelTakeoverRequest): Promise<OlderKernelTakeoverResult> {
    return this.olderBuildControl().takeover(request)
  }

  probeOlderBuildLock(request: OlderKernelProbeRequest): Promise<OlderKernelProbeResult> {
    return this.olderBuildControl().probe(request)
  }

  private adoptHistory(
    params: PhiSessionCreateParams & { phiSessionId: string },
    host: KernelExecutionHost,
    client: KernelSessionClient,
    options: {
      readonly resources: JsonValue
      readonly manifest: PhiSessionManifest
      readonly policySnapshot?: ToolPolicySnapshot
      readonly signal?: AbortSignal
    }
  ): Promise<string> {
    return adoptKernelSessionHistory({
      params,
      host,
      client,
      ...options,
      requestOptions: (method, signal) => this.requestOptions(method, signal),
      openKernelSession: (h, c, id, res, sig, pol) =>
        this.openKernelSession(h, c, id, res, sig, pol)
    })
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
    this.idleHostCloser.clearAll()
    await Promise.allSettled([...this.hosts.values()].map((host) => host.close()))
    this.hosts.clear()
    this.earlyEvents.clear()
    this.hostBindingObservers.clear()
  }

  private notifyBindingRegistered(binding: SessionBinding): void {
    this.idleHostCloser.cancel(binding.hostKey)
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
      this.idleHostCloser.schedule(binding.hostKey)
    }
  }

  hasLiveSessions(hostKey: string): boolean {
    return [...this.bindingsByLogical.values()].some(
      (binding) => binding.hostKey === hostKey && !binding.disposed
    )
  }

  hasActiveSessions(hostKey: string): boolean {
    return [...this.bindingsByLogical.values()].some(
      (binding) =>
        binding.hostKey === hostKey &&
        !binding.disposed &&
        (binding.activeAgentRuns > 0 ||
          binding.pendingHostRunId !== undefined ||
          (binding.pendingApprovalIds?.size ?? 0) > 0)
    )
  }

  private collectRemoteProjectIds(hostKey: string): string[] {
    const projectIds = new Set<string>()
    for (const binding of this.bindingsByLogical.values()) {
      if (binding.hostKey !== hostKey || binding.disposed) continue
      const projectId = binding.params.remoteProject?.projectId
      if (projectId) projectIds.add(projectId)
    }
    return [...projectIds]
  }

  notifyHostDisconnected(hostKey: string, error?: Error): void {
    this.options.onHostDisconnected?.({
      hostKey,
      projectIds: this.collectRemoteProjectIds(hostKey),
      error
    })
  }

  resetHostStreamingAccumulators(hostKey: string): void {
    for (const binding of this.bindingsByLogical.values()) {
      if (binding.hostKey === hostKey) binding.streamingAccumulator?.reset()
    }
  }

  interruptHost(hostKey: string, error: Error): void {
    const projectIds = this.collectRemoteProjectIds(hostKey)
    for (const binding of this.bindingsByLogical.values()) {
      if (binding.hostKey !== hostKey || binding.disposed) continue
      binding.streamingAccumulator?.reset()
      binding.pendingApprovalIds?.clear()
      if (binding.onInterrupt) binding.onInterrupt(error)
      else binding.sink.interrupted?.(error)
    }
    this.options.onHostDisconnected?.({ hostKey, projectIds, error })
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

  projectEvent(
    host: KernelExecutionHost,
    event: KernelEventFrame,
    payload: Record<string, JsonValue> | undefined
  ): void {
    if (!event.sessionId) return
    const binding = this.bindingsByKernel.get(event.sessionId)
    if (!binding) {
      if (!this.pendingByHost.has(host.key)) return
      const entry = { host, event, ...(payload ? { payload } : {}) }
      bufferHostEarlyEvent(this.earlyEvents, event.sessionId, entry, MAX_EARLY_EVENT_SESSIONS)
      return
    }
    if (binding.hostKey !== host.key || binding.disposed) return
    const { onPlanRunFinished, onResearchPlanUpdate } = this.options
    projectKernelEvent(binding, event, payload, onPlanRunFinished, onResearchPlanUpdate)
  }

  private hostFor(params: PhiSessionCreateParams): KernelExecutionHost {
    return createKernelHostForParams(
      params,
      this.hosts,
      (key) => this.idleHostCloser.cancel(key),
      this,
      this.options
    )
  }
}
