import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'

import { writeAppLog, type AppLogEntry } from './app-logger'
import { loadRemoteAgentCatalog } from './agents/remote-agent-service'
import { getProject } from './projects'
import { createRemoteSkillSyncNotifier, stageRemoteKernelSkills } from './remote-kernel-skills'
import {
  remoteWorkspaceBindingHash,
  resolveRemoteWorkspaceHostBinding
} from './remote-workspace-boundary'
import { openRemoteRuntimeWorkspace } from './remote-runtime/workspace'
import { getBundledAgentsDir } from './runtime/runtime-adapter'
import { getPhiEngine, getPhiEngineBridge, type PhiEngineBridge } from './engine/in-process-engine'
import { buildCapabilityCatalogSnapshot } from './engine/in-process/capability-prerouter'
import {
  jsonSafeResourceSnapshot,
  kernelRpcTimeoutMs,
  type KernelSessionConnection,
  type KernelSessionLaunchContext,
  type KernelSessionLauncher
} from './engine/kernel-session-factory'
import type { PhiSessionCreateParams } from './engine/types'
import { launchLocalKernel } from './engine/kernel-client'
import {
  localKernelBuildTarget,
  type LocalKernelPackageTarget
} from './engine/kernel-client/local-package'
import {
  launchRemoteKernel,
  reattachRemoteKernel,
  type LaunchedRemoteKernel
} from './engine/kernel-client/remote'
import {
  createDesktopModelAccessOwner,
  type DesktopModelAccessOwner
} from './engine/kernel-host/desktop-model-access'
import type { RemoteReverseTunnel } from './wrappers/remote-ssh-session'
import { probeRemoteKernelHistory, readAndPlanKernelHistory } from './engine/kernel-history'
import { getSessionDir } from './session/session-store'
import { AppKernelDesktopServices } from './app-kernel-desktop-services'
import { isModelEnabled, readModelAvailability } from './model-availability'
import { PHI_RESOURCES_PATH_ENV, stripBunBeBunEnv } from '../../shared/compiled-worker-selectors'
import type { ModelAvailabilitySettings } from '../../shared/modelAvailabilityTypes'
import type { JsonValue, ModelAccessConfigureParams } from '../../shared/kernel-protocol'
import type { ModelGatewayModelRef } from './engine/model-gateway-types'
import type { RuntimeModel, RuntimeSnapshot } from './engine/types'
import { isSelectableRuntimeModel } from './runtime/runtime-model-selection'
import type {
  AppRemoteSessionRoutingDependencies,
  AppRemoteSessionRoutingOptions
} from './remote-session-routing'

const REMOTE_CAPABILITY_ROLLBACK_ENV_KEYS = [
  'PHI_UNIFIED_INDEX',
  'PHI_GROUPED_CAPABILITIES',
  'PHI_TYPED_WRAPPER_SEARCH'
] as const

export function remoteCapabilityRollbackEnvironment(
  sourceEnv: NodeJS.ProcessEnv = process.env
): Readonly<Record<string, string>> {
  const forwarded: Record<string, string> = {}
  for (const key of REMOTE_CAPABILITY_ROLLBACK_ENV_KEYS) {
    const value = sourceEnv[key]
    if (value === '0' || value === '1') {
      forwarded[key] = value
    }
  }
  return forwarded
}

function kernelBuildDirectory(
  paths: ReturnType<AppRemoteSessionRoutingOptions['appPaths']>,
  target: LocalKernelPackageTarget
): string {
  return paths.isPackaged
    ? join(paths.resourcesPath, 'kernel', paths.version ?? '0.0.0', target)
    : join(paths.appPath, '.phi-build', 'kernel', paths.version ?? '0.0.0', target)
}

export type LocalKernelLaunchPlan =
  | {
      mode: 'source'
      cwd: string
      entry: string
    }
  | {
      mode: 'package'
      cwd: string
      package: {
        directory: string
        target: LocalKernelPackageTarget
        phiVersion: string
      }
    }

/**
 * Unpackaged desktop chat runs the TypeScript kernel under bun. A compile target is
 * only required for a packaged app, where the kernel is the extraResources binary.
 */
export function resolveLocalKernelLaunch(
  paths: ReturnType<AppRemoteSessionRoutingOptions['appPaths']>,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): LocalKernelLaunchPlan {
  if (!paths.isPackaged) {
    return {
      mode: 'source',
      cwd: paths.appPath,
      entry: join(paths.appPath, 'src', 'kernel', 'main.ts')
    }
  }
  const target = localKernelBuildTarget(platform, arch)
  const directory = kernelBuildDirectory(paths, target)
  return {
    mode: 'package',
    cwd: directory,
    package: {
      directory,
      target,
      phiVersion: paths.version ?? '0.0.0'
    }
  }
}

// Kernel stderr carries the real cause behind INTERNAL protocol errors.
export function kernelDiagnosticLogEntry(
  target: 'local' | 'remote',
  text: string
): AppLogEntry | undefined {
  const raw = text.trim()
  if (!raw) return undefined
  try {
    const diagnostic = JSON.parse(raw) as Record<string, unknown>
    const message =
      typeof diagnostic.message === 'string' && diagnostic.message ? diagnostic.message : raw
    return {
      level: diagnostic.level === 'error' ? 'error' : 'warn',
      event: 'kernel_diagnostic',
      metadata: {
        target,
        message,
        ...(diagnostic.details && typeof diagnostic.details === 'object'
          ? { details: diagnostic.details }
          : {})
      }
    }
  } catch {
    return { level: 'warn', event: 'kernel_diagnostic', metadata: { target, message: raw } }
  }
}

function logKernelDiagnostic(target: 'local' | 'remote', text: string): void {
  const entry = kernelDiagnosticLogEntry(target, text)
  if (entry) writeAppLog(entry)
}

// A packaged appPath is the app.asar archive (a file), so spawning there fails
// with ENOTDIR; the kernel package directory is a real directory beside it.
export function kernelLaunchCwd(
  paths: ReturnType<AppRemoteSessionRoutingOptions['appPaths']>,
  buildDirectory: string
): string {
  return paths.isPackaged ? buildDirectory : paths.appPath
}

let kernelModelGatewayGeneration = 0
const MODEL_GATEWAY_MODEL_LIMIT = 256

type OwnedModelGatewayLease = Awaited<ReturnType<PhiEngineBridge['createModelGatewayLease']>>

/**
 * A desktop snapshot contains every built-in provider model (currently thousands), while a
 * gateway lease is deliberately bounded. Keep the selected model first, then publish only
 * configured, enabled models that a live remote kernel can actually use.
 */
export function selectRemoteKernelGatewayModels(
  snapshot: RuntimeSnapshot,
  selected: RuntimeModel,
  availability: ModelAvailabilitySettings
): readonly ModelGatewayModelRef[] {
  const configured = new Set(
    snapshot.providers
      .filter((provider) => provider.status?.configured === true)
      .map((provider) => provider.id)
  )
  for (const credential of snapshot.credentials) configured.add(credential.providerId)
  const selectedAvailable = snapshot.models.some(
    (model) => model.provider === selected.provider && model.id === selected.id
  )
  if (
    !selectedAvailable ||
    selected.cursorRichRoutes === true ||
    !isSelectableRuntimeModel(selected) ||
    !isModelEnabled(availability, selected.provider, selected.id)
  ) {
    throw new Error('Selected remote kernel model is unavailable.')
  }
  const refs: ModelGatewayModelRef[] = []
  const seen = new Set<string>()
  // Cursor's catalog is large; it must not crowd other configured providers out of the lease.
  const candidates = [
    selected,
    ...snapshot.models.filter((model) => model.provider !== 'cursor'),
    ...snapshot.models.filter((model) => model.provider === 'cursor')
  ]
  for (const model of candidates) {
    const selectedModel = model.provider === selected.provider && model.id === selected.id
    if (
      model.cursorRichRoutes === true ||
      !isSelectableRuntimeModel(model) ||
      (!selectedModel && !configured.has(model.provider)) ||
      !isModelEnabled(availability, model.provider, model.id)
    ) {
      continue
    }
    const key = JSON.stringify([model.provider, model.id])
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(Object.freeze({ provider: model.provider, id: model.id }))
    if (refs.length === MODEL_GATEWAY_MODEL_LIMIT) break
  }
  return Object.freeze(refs)
}

type RemoteTarget = {
  remote: NonNullable<PhiSessionCreateParams['remoteProject']>
  binding: ReturnType<typeof resolveRemoteWorkspaceHostBinding>
  workspace: Awaited<ReturnType<typeof openRemoteRuntimeWorkspace>>
  session: Awaited<
    ReturnType<ReturnType<typeof resolveRemoteWorkspaceHostBinding>['config']['connect']>
  >
}

export function createSharedConnectLease(
  baseConnect: () => Promise<
    Awaited<ReturnType<ReturnType<typeof resolveRemoteWorkspaceHostBinding>['config']['connect']>>
  >
): () => Promise<
  Awaited<ReturnType<ReturnType<typeof resolveRemoteWorkspaceHostBinding>['config']['connect']>>
> {
  type SshSession = Awaited<ReturnType<typeof baseConnect>>
  type SharedEntry = { session: SshSession; refs: number; closed: boolean }
  let shared: SharedEntry | null = null
  let pending: Promise<SharedEntry> | null = null

  const isCurrentShared = (entry: SharedEntry): boolean => shared === entry

  const closeEntryOnce = (entry: SharedEntry): Promise<void> => {
    if (entry.closed) return Promise.resolve()
    entry.closed = true
    if (shared === entry) shared = null
    return entry.session.close()
  }

  const dropDeadShared = (current: SharedEntry): void => {
    if (shared !== current) return
    shared = null
    if (current.refs <= 0) void closeEntryOnce(current).catch(() => undefined)
  }

  return async () => {
    const MAX_ATTEMPTS = 2
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (shared) {
        const current = shared
        const alive = current.session.isAlive
          ? await current.session.isAlive().catch(() => false)
          : true
        if (!alive) {
          dropDeadShared(current)
          continue
        }
        if (shared === current && !current.closed) {
          current.refs += 1
          return leaseEntry(current)
        }
        continue
      }

      if (!pending) {
        pending = baseConnect()
          .then((opened) => {
            const entry: SharedEntry = { session: opened, refs: 0, closed: false }
            shared = entry
            return entry
          })
          .finally(() => {
            pending = null
          })
      }
      const entry = await pending
      if (entry.closed || !isCurrentShared(entry)) continue
      entry.refs += 1
      return leaseEntry(entry)
    }

    const opened = await baseConnect()
    const entry: SharedEntry = { session: opened, refs: 1, closed: false }
    if (!shared) shared = entry
    return leaseEntry(entry)
  }

  function leaseEntry(entry: SharedEntry): SshSession {
    let leased = true
    return {
      ...entry.session,
      close: async () => {
        if (!leased) return
        leased = false
        entry.refs -= 1
        if (entry.refs <= 0) {
          await closeEntryOnce(entry)
        }
      }
    }
  }
}

async function openRemoteTarget(
  options: AppRemoteSessionRoutingOptions,
  dependencies: AppRemoteSessionRoutingDependencies,
  params: PhiSessionCreateParams,
  signal: AbortSignal
): Promise<RemoteTarget> {
  const remote = params.remoteProject
  if (!remote) throw new Error('Remote kernel launch requires a trusted SSH project.')
  const project = (dependencies.getProject ?? getProject)(remote.projectId)
  if (!project || project.location.kind !== 'ssh') {
    throw new Error('Remote kernel project is unavailable.')
  }
  const resolvedBinding = (dependencies.resolveBinding ?? resolveRemoteWorkspaceHostBinding)({
    sessionId: remote.phiSessionId,
    projectId: remote.projectId
  })
  const sharedConnect = createSharedConnectLease(resolvedBinding.config.connect)
  const binding: typeof resolvedBinding = {
    ...resolvedBinding,
    config: {
      ...resolvedBinding.config,
      connect: sharedConnect
    }
  }
  const workspace = await (dependencies.openWorkspace ?? openRemoteRuntimeWorkspace)(
    {
      runtimeSessionId: params.sessionId,
      sessionId: remote.phiSessionId,
      projectId: remote.projectId,
      configuredRoot: options.configuredRoot(project)
    },
    signal,
    () => binding
  )
  let session: Awaited<ReturnType<typeof sharedConnect>> | undefined
  try {
    session = await binding.config.connect()
    if (!session.openStdio || !session.openReverseTunnel) {
      throw new Error('Selected SSH transport lacks kernel attach/tunnel support.')
    }
    return { remote, binding, workspace, session }
  } catch (error) {
    await Promise.allSettled([session?.close(), workspace.close?.()])
    throw error
  }
}

/** Cursor rows the scoped lease refuses must not take other providers' remote sessions down. */
async function createRemoteGatewayLease(
  sessionId: string,
  catalog: readonly ModelGatewayModelRef[],
  selected: RuntimeModel,
  signal: AbortSignal
): Promise<OwnedModelGatewayLease> {
  const create = (models: readonly ModelGatewayModelRef[]): Promise<OwnedModelGatewayLease> =>
    getPhiEngineBridge().createModelGatewayLease(
      { sessionId, generation: ++kernelModelGatewayGeneration, models },
      signal
    )
  try {
    return await create(catalog)
  } catch (error) {
    const withoutCursor = catalog.filter((model) => model.provider !== 'cursor')
    if (
      signal.aborted ||
      selected.provider === 'cursor' ||
      withoutCursor.length === catalog.length
    ) {
      throw error
    }
    writeAppLog({ level: 'warn', event: 'remote_kernel_cursor_lease_skipped' })
    return create(withoutCursor)
  }
}

type RemoteModelProxy = {
  gateway: OwnedModelGatewayLease
  tunnel: RemoteReverseTunnel
  cursorTunnel: RemoteReverseTunnel | undefined
}

async function openRemoteModelProxy(
  params: PhiSessionCreateParams,
  target: RemoteTarget,
  signal: AbortSignal
): Promise<RemoteModelProxy> {
  const selected = params.model
  if (!selected) throw new Error('Remote kernel launch requires a selected model.')
  const snapshot = await getPhiEngine().models.snapshot({ agentDir: params.agentDir })
  const catalog = selectRemoteKernelGatewayModels(
    snapshot,
    selected,
    readModelAvailability(params.agentDir)
  )
  const gateway = await createRemoteGatewayLease(
    `kernel-${target.remote.location.hostProfileId}`,
    catalog,
    selected,
    signal
  )
  let tunnel: RemoteReverseTunnel | undefined
  try {
    tunnel = await target.session.openReverseTunnel!({
      localPort: gateway.localPort,
      signal
    })
    const cursorTunnel = gateway.cursor
      ? await target.session.openReverseTunnel!({ localPort: gateway.cursor.localPort, signal })
      : undefined
    return { gateway, tunnel, cursorTunnel }
  } catch (error) {
    await Promise.allSettled([tunnel?.close(), gateway.close()])
    throw error
  }
}

function remoteModelAccess(proxy: RemoteModelProxy): ModelAccessConfigureParams {
  return {
    endpoint: `http://127.0.0.1:${proxy.tunnel.remotePort}/v1/pi/stream`,
    bearerToken: proxy.gateway.bearerToken,
    models: proxy.gateway.models,
    ...(proxy.cursorTunnel && proxy.gateway.cursor
      ? {
          cursor: {
            baseUrl: `http://127.0.0.1:${proxy.cursorTunnel.remotePort}`,
            bearerToken: proxy.gateway.cursor.bearerToken
          }
        }
      : {})
  }
}

function remoteHistoryPlan(
  target: RemoteTarget,
  signal: AbortSignal,
  candidate: PhiSessionCreateParams
): ReturnType<typeof readAndPlanKernelHistory> {
  const phiSessionId = candidate.phiSessionId ?? candidate.remoteProject?.phiSessionId
  if (!phiSessionId) throw new Error('Remote kernel history needs a Phi session id.')
  return readAndPlanKernelHistory({
    phiSessionDirectory: getSessionDir(phiSessionId, candidate.agentDir),
    phiSessionId,
    expectedRemoteScope: {
      hostProfileId: target.remote.location.hostProfileId,
      bindingHash: remoteWorkspaceBindingHash(target.binding),
      projectId: target.remote.projectId,
      projectRoot: target.remote.location.canonicalRoot,
      runtimeRoot: target.workspace.runtimeRoot
    },
    probeRemoteOwnership: (reference, manifest) =>
      probeRemoteKernelHistory(target.session, reference, manifest, signal)
  })
}

type CachedRemoteLaunch = {
  readonly bindingHash: string
  readonly runtimeRoot: string
  readonly previous: LaunchedRemoteKernel
}

function buildRemoteKernelConnection(input: {
  launched: LaunchedRemoteKernel
  proxy: RemoteModelProxy
  remote: NonNullable<PhiSessionCreateParams['remoteProject']>
  binding: ReturnType<typeof resolveRemoteWorkspaceHostBinding>
  resolveBinding: typeof resolveRemoteWorkspaceHostBinding
  session: RemoteTarget['session']
  runtimeRoot: string
  ensureWorkspace: (
    signal: AbortSignal
  ) => Promise<Awaited<ReturnType<typeof openRemoteRuntimeWorkspace>>>
  closeWorkspace: () => Promise<void> | undefined
  active: Set<() => Promise<void>>
  notifySkillSync: ReturnType<typeof createRemoteSkillSyncNotifier>
  signal: AbortSignal
}): KernelSessionConnection {
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= (async () => {
      input.active.delete(close)
      await Promise.allSettled([
        input.launched.close(),
        input.proxy.tunnel.close(),
        input.proxy.cursorTunnel?.close(),
        input.proxy.gateway.close(),
        input.session.close(),
        input.closeWorkspace()
      ])
    })()
    return closing
  }
  input.active.add(close)
  // A dropped forward or lease would leave the kernel calling a dead port; ending the connection
  // lets the execution host reconnect with fresh ones.
  for (const ended of [
    input.proxy.tunnel.closed,
    input.proxy.cursorTunnel?.closed,
    input.proxy.gateway.closed
  ]) {
    void ended?.then(() => close()).catch(() => undefined)
  }
  return {
    client: input.launched.client,
    greeting: input.launched.greeting,
    configuredBeforeHello: true,
    runtimeRoot: input.runtimeRoot,
    planHistory: async (candidate) => {
      const remote = candidate.remoteProject ?? input.remote
      const binding =
        candidate.remoteProject &&
        (candidate.remoteProject.projectId !== input.remote.projectId ||
          candidate.remoteProject.phiSessionId !== input.remote.phiSessionId)
          ? input.resolveBinding({
              sessionId: remote.phiSessionId,
              projectId: remote.projectId
            })
          : input.binding
      return remoteHistoryPlan(
        {
          remote,
          binding,
          workspace: await input.ensureWorkspace(input.signal),
          session: input.session
        },
        input.signal,
        candidate
      )
    },
    syncSessionResources: async (sessionId, candidate, syncSignal, syncOptions) => {
      const workspace = await input.ensureWorkspace(syncSignal)
      const remote = candidate.remoteProject ?? input.remote
      const noTools = candidate.noTools === 'all' || candidate.noTools === true
      const noSkills = candidate.resourceOptions?.noSkills === true || noTools
      const staged = await stageRemoteKernelSkills({
        agentDir: candidate.agentDir,
        workspace,
        remoteProject: {
          sessionId: remote.phiSessionId,
          projectId: remote.projectId,
          cwd: remote.location.canonicalRoot
        },
        noSkills,
        signal: syncSignal
      })
      let reloadedAgents: JsonValue | undefined
      let agentRescanFailed = false
      if (syncOptions?.reloadAgents && !noTools) {
        try {
          const scan = await loadRemoteAgentCatalog({
            sessionId: remote.phiSessionId,
            projectId: remote.projectId,
            cwd: remote.location.canonicalRoot,
            agentDir: candidate.agentDir,
            bundledDir: getBundledAgentsDir()
          })
          reloadedAgents = jsonSafeResourceSnapshot(scan.agents) as unknown as JsonValue
        } catch (error) {
          syncSignal.throwIfAborted()
          agentRescanFailed = true
          writeAppLog({
            level: 'warn',
            event: 'remote_kernel_agent_rescan_failed',
            metadata: { message: error instanceof Error ? error.message : String(error) }
          })
        }
      }
      const capabilityCatalog =
        !noTools && candidate.agentDir
          ? (jsonSafeResourceSnapshot(
              buildCapabilityCatalogSnapshot(candidate.agentDir)
            ) as unknown as JsonValue)
          : undefined
      let addedAgents: string[] | undefined
      let updatedAgents: string[] | undefined
      let removedAgents: string[] | undefined
      let requiresSessionRefresh = agentRescanFailed
      let changedAgents: string[] | undefined
      if (!noSkills || reloadedAgents !== undefined || capabilityCatalog !== undefined) {
        const reloadAck = await input.launched.client.request(
          'resources.reload',
          {
            cwd: remote.location.canonicalRoot,
            additionalSkillFiles: staged.skillFiles,
            ...(reloadedAgents !== undefined ? { phiAgents: reloadedAgents } : {}),
            ...(capabilityCatalog !== undefined ? { capabilityCatalog } : {})
          },
          { sessionId },
          {
            timeoutMs: kernelRpcTimeoutMs('resources.reload'),
            signal: syncSignal
          }
        )
        if (reloadAck && typeof reloadAck === 'object' && !Array.isArray(reloadAck)) {
          const agentsAck = (reloadAck as Record<string, unknown>).agents
          if (agentsAck && typeof agentsAck === 'object' && !Array.isArray(agentsAck)) {
            const ackRecord = agentsAck as Record<string, unknown>
            const stringList = (value: unknown): string[] | undefined =>
              Array.isArray(value)
                ? value.filter(
                    (name): name is string => typeof name === 'string' && name.length > 0
                  )
                : undefined
            if (ackRecord.applied === false) {
              requiresSessionRefresh = true
              changedAgents = stringList(ackRecord.changed)
            } else if (ackRecord.applied === true) {
              addedAgents = stringList(ackRecord.added)
              updatedAgents = stringList(ackRecord.updated)
              removedAgents = stringList(ackRecord.removed)
            }
          }
        }
      }
      syncSignal.throwIfAborted()
      input.notifySkillSync(candidate, remote.phiSessionId, staged.syncNotice)
      const failedByName = new Map<string, string>()
      for (const detail of staged.syncNotice?.failureDetails ?? []) {
        failedByName.set(detail.name, detail.reason)
      }
      for (const name of staged.syncNotice?.failedSkillNames ?? []) {
        if (!failedByName.has(name)) failedByName.set(name, 'sync_failed')
      }
      const failedSkills = [...failedByName.entries()].map(([name, reason]) => ({
        name,
        reason
      }))
      return {
        enabledSkillNames: staged.skillNames,
        ...(failedSkills.length > 0 ? { failedSkills } : {}),
        ...(addedAgents && addedAgents.length > 0 ? { addedAgents } : {}),
        ...(updatedAgents && updatedAgents.length > 0 ? { updatedAgents } : {}),
        ...(removedAgents && removedAgents.length > 0 ? { removedAgents } : {}),
        ...(requiresSessionRefresh
          ? {
              requiresSessionRefresh: true,
              ...(changedAgents && changedAgents.length > 0 ? { changedAgents } : {})
            }
          : {})
      }
    },
    close
  }
}

async function tryFastReattachRemoteKernel(input: {
  options: AppRemoteSessionRoutingOptions
  dependencies: AppRemoteSessionRoutingDependencies
  params: PhiSessionCreateParams
  context: KernelSessionLaunchContext
  signal: AbortSignal
  cached: CachedRemoteLaunch
  hostInstanceId: string
}): Promise<
  | {
      readonly remote: NonNullable<PhiSessionCreateParams['remoteProject']>
      readonly binding: ReturnType<typeof resolveRemoteWorkspaceHostBinding>
      readonly session: RemoteTarget['session']
      readonly proxy: RemoteModelProxy
      readonly launched: LaunchedRemoteKernel
    }
  | undefined
> {
  const remote = input.params.remoteProject
  if (!remote) return undefined
  const project = (input.dependencies.getProject ?? getProject)(remote.projectId)
  if (!project || project.location.kind !== 'ssh') return undefined
  const binding = (input.dependencies.resolveBinding ?? resolveRemoteWorkspaceHostBinding)({
    sessionId: remote.phiSessionId,
    projectId: remote.projectId
  })
  if (remoteWorkspaceBindingHash(binding) !== input.cached.bindingHash) return undefined

  let session: RemoteTarget['session'] | undefined
  let proxy: RemoteModelProxy | undefined
  let reattached: LaunchedRemoteKernel | undefined
  try {
    session = await binding.config.connect()
    if (!session.openStdio || !session.openReverseTunnel) {
      await session.close().catch(() => undefined)
      return undefined
    }
    proxy = (await (input.dependencies.openModelProxy ?? openRemoteModelProxy)(
      input.params,
      { remote, binding, workspace: undefined as never, session },
      input.signal
    )) as RemoteModelProxy
    const paths = input.options.appPaths()
    reattached = await (input.dependencies.reattachRemoteKernel ?? reattachRemoteKernel)({
      session,
      previous: input.cached.previous,
      lastSeen: input.context.afterSeq,
      signal: input.signal,
      environment: {
        ...remoteCapabilityRollbackEnvironment(),
        PHI_KERNEL_ADOPT_ROOTS: input.cached.runtimeRoot
      },
      configureClient: input.context.configureClient,
      onDiagnostic: (text: string) => logKernelDiagnostic('remote', text),
      hello: {
        client: { name: 'phi-desktop', version: paths.version ?? '0.0.0' },
        hostCapabilities: [...input.context.hostCapabilities],
        hostInstanceId: input.hostInstanceId
      },
      modelAccess: remoteModelAccess(proxy),
      skipSubscribe: true
    })
    return { remote, binding, session, proxy, launched: reattached }
  } catch (error) {
    await Promise.allSettled([
      reattached?.close(),
      proxy?.tunnel.close(),
      proxy?.cursorTunnel?.close(),
      proxy?.gateway.close(),
      session?.close()
    ])
    if (input.signal.aborted) throw error
    writeAppLog({
      level: 'warn',
      event: 'remote_kernel_fast_reattach_fallback',
      metadata: { message: error instanceof Error ? error.message : String(error) }
    })
    return undefined
  }
}

async function launchAppRemoteKernel(input: {
  options: AppRemoteSessionRoutingOptions
  notifySkillSync: ReturnType<typeof createRemoteSkillSyncNotifier>
  dependencies: AppRemoteSessionRoutingDependencies
  active: Set<() => Promise<void>>
  cachedLaunches: Map<string, CachedRemoteLaunch>
  params: PhiSessionCreateParams
  context: KernelSessionLaunchContext
  signal: AbortSignal
  hostInstanceId: string
}): Promise<KernelSessionConnection> {
  input.signal.throwIfAborted()
  const hostProfileId = input.params.remoteProject?.location.hostProfileId
  const cached = hostProfileId ? input.cachedLaunches.get(hostProfileId) : undefined
  if (cached && hostProfileId) {
    const fast = await tryFastReattachRemoteKernel({
      options: input.options,
      dependencies: input.dependencies,
      params: input.params,
      context: input.context,
      signal: input.signal,
      cached,
      hostInstanceId: input.hostInstanceId
    })
    if (fast) {
      input.cachedLaunches.set(hostProfileId, {
        bindingHash: cached.bindingHash,
        runtimeRoot: cached.runtimeRoot,
        previous: fast.launched
      })
      let lazyWorkspace: Awaited<ReturnType<typeof openRemoteRuntimeWorkspace>> | undefined
      let lazyWorkspacePromise:
        Promise<Awaited<ReturnType<typeof openRemoteRuntimeWorkspace>>> | undefined
      let connectionClosed = false
      return buildRemoteKernelConnection({
        launched: fast.launched,
        proxy: fast.proxy,
        remote: fast.remote,
        binding: fast.binding,
        resolveBinding: input.dependencies.resolveBinding ?? resolveRemoteWorkspaceHostBinding,
        session: fast.session,
        runtimeRoot: cached.runtimeRoot,
        ensureWorkspace: async (syncSignal) => {
          if (lazyWorkspace) return lazyWorkspace
          if (!lazyWorkspacePromise) {
            const project = (input.dependencies.getProject ?? getProject)(fast.remote.projectId)
            if (!project || project.location.kind !== 'ssh') {
              throw new Error('Remote kernel project is unavailable.')
            }
            lazyWorkspacePromise = (input.dependencies.openWorkspace ?? openRemoteRuntimeWorkspace)(
              {
                runtimeSessionId: input.params.sessionId,
                sessionId: fast.remote.phiSessionId,
                projectId: fast.remote.projectId,
                configuredRoot: input.options.configuredRoot(project)
              },
              syncSignal,
              () => fast.binding
            )
              .then(async (opened) => {
                if (connectionClosed) {
                  await opened.close?.().catch(() => undefined)
                  throw new Error('Remote kernel connection closed.')
                }
                lazyWorkspace = opened
                return opened
              })
              .catch((error) => {
                lazyWorkspacePromise = undefined
                throw error
              })
          }
          return lazyWorkspacePromise
        },
        closeWorkspace: () => {
          connectionClosed = true
          return lazyWorkspace?.close?.()
        },
        active: input.active,
        notifySkillSync: input.notifySkillSync,
        signal: input.signal
      })
    }
    input.cachedLaunches.delete(hostProfileId)
  }

  const target = await openRemoteTarget(
    input.options,
    input.dependencies,
    input.params,
    input.signal
  )
  let proxy: RemoteModelProxy | undefined
  let launched: Awaited<ReturnType<typeof launchRemoteKernel>> | undefined
  try {
    proxy = (await (input.dependencies.openModelProxy ?? openRemoteModelProxy)(
      input.params,
      target,
      input.signal
    )) as RemoteModelProxy
    const paths = input.options.appPaths()
    launched = await (input.dependencies.launchRemoteKernel ?? launchRemoteKernel)({
      session: target.session,
      runtimeHost: target.workspace.runtimeHost,
      runtimeRoot: target.workspace.runtimeRoot,
      buildDirectory: kernelBuildDirectory(paths, 'linux-x64'),
      signal: input.signal,
      environment: {
        ...remoteCapabilityRollbackEnvironment(),
        PHI_KERNEL_ADOPT_ROOTS: target.workspace.runtimeRoot
      },
      configureClient: input.context.configureClient,
      onDiagnostic: (text: string) => logKernelDiagnostic('remote', text),
      onProgress: (progress) => {
        const phiSessionId = input.params.phiSessionId ?? input.params.remoteProject?.phiSessionId
        if (phiSessionId) {
          input.options.runners.reportRemoteKernelDeployment(phiSessionId, progress)
        }
      },
      hello: {
        client: { name: 'phi-desktop', version: paths.version ?? '0.0.0' },
        hostCapabilities: [...input.context.hostCapabilities],
        hostInstanceId: input.hostInstanceId,
        takeover: true
      },
      modelAccess: remoteModelAccess(proxy)
    })
    if (hostProfileId) {
      input.cachedLaunches.set(hostProfileId, {
        bindingHash: remoteWorkspaceBindingHash(target.binding),
        runtimeRoot: target.workspace.runtimeRoot,
        previous: launched
      })
    }
    return buildRemoteKernelConnection({
      launched,
      proxy,
      remote: target.remote,
      binding: target.binding,
      resolveBinding: input.dependencies.resolveBinding ?? resolveRemoteWorkspaceHostBinding,
      session: target.session,
      runtimeRoot: launched.deployment.runtimeRoot,
      ensureWorkspace: async () => target.workspace,
      closeWorkspace: () => target.workspace.close?.(),
      active: input.active,
      notifySkillSync: input.notifySkillSync,
      signal: input.signal
    })
  } catch (error) {
    await Promise.allSettled([
      launched?.close(),
      proxy?.tunnel.close(),
      proxy?.cursorTunnel?.close(),
      proxy?.gateway.close(),
      target.session.close(),
      target.workspace.close?.()
    ])
    throw error
  }
}

export function localKernelLaunchEnvironment(
  paths: Pick<
    ReturnType<AppRemoteSessionRoutingOptions['appPaths']>,
    'isPackaged' | 'resourcesPath'
  >,
  adoptRoots: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return {
    ...stripBunBeBunEnv(baseEnv),
    ...(paths.isPackaged && paths.resourcesPath
      ? { [PHI_RESOURCES_PATH_ENV]: paths.resourcesPath }
      : {}),
    PHI_KERNEL_ADOPT_ROOTS: [...new Set(adoptRoots)].join(delimiter)
  }
}

function createAppLocalKernelLauncher(
  options: AppRemoteSessionRoutingOptions,
  active: Set<() => Promise<void>>,
  modelAccess: { owner?: DesktopModelAccessOwner },
  hostInstanceId: string
): KernelSessionLauncher {
  return async (params, context, signal) => {
    signal.throwIfAborted()
    modelAccess.owner ??= createDesktopModelAccessOwner(params.agentDir, getPhiEngineBridge())
    const paths = options.appPaths()
    const plan = resolveLocalKernelLaunch(paths)
    const adoptRoots = [
      params.agentDir,
      ...(params.sessionManager.path && isAbsolute(params.sessionManager.path)
        ? [dirname(params.sessionManager.path)]
        : [])
    ]
    const common = {
      agentDir: params.agentDir,
      home: homedir(),
      cwd: plan.cwd,
      onDiagnostic: (text: string) => logKernelDiagnostic('local', text),
      env: localKernelLaunchEnvironment(paths, adoptRoots),
      configureClient: context.configureClient,
      modelAccessBroker: modelAccess.owner.broker,
      hello: {
        client: { name: 'phi-desktop', version: paths.version ?? '0.0.0' },
        hostCapabilities: Array.from(context.hostCapabilities),
        hostInstanceId
      }
    }
    const launched =
      plan.mode === 'package'
        ? await launchLocalKernel({
            ...common,
            package: plan.package
          })
        : await launchLocalKernel({
            ...common,
            sourceMode: true,
            entry: plan.entry
          })
    const close = async (): Promise<void> => {
      active.delete(close)
      await launched.close()
    }
    active.add(close)
    return {
      client: launched.client,
      greeting: launched.greeting,
      configuredBeforeHello: true,
      close
    }
  }
}

export function createAppKernelSessionLaunchers(
  options: AppRemoteSessionRoutingOptions,
  dependencies: AppRemoteSessionRoutingDependencies
): {
  launchLocal: KernelSessionLauncher
  launchRemote: KernelSessionLauncher
  hostCapabilities: readonly string[]
  configureClient: NonNullable<
    import('./engine/kernel-session-factory').KernelSessionFactoryOptions['configureClient']
  >
  close(): Promise<void>
} {
  const modelAccess: { owner?: DesktopModelAccessOwner } = {}
  const active = new Set<() => Promise<void>>()
  const cachedLaunches = new Map<string, CachedRemoteLaunch>()
  const desktopServices = new AppKernelDesktopServices(options, getPhiEngineBridge())
  const launchLocal = createAppLocalKernelLauncher(
    options,
    active,
    modelAccess,
    desktopServices.hostInstanceId
  )

  const notifySkillSync = createRemoteSkillSyncNotifier(options.onRemoteSkillSyncNotice)
  const launchRemote: KernelSessionLauncher = (params, context, signal) =>
    launchAppRemoteKernel({
      options,
      notifySkillSync,
      dependencies,
      active,
      cachedLaunches,
      params,
      context,
      signal,
      hostInstanceId: desktopServices.hostInstanceId
    })

  return {
    launchLocal,
    launchRemote,
    hostCapabilities: desktopServices.hostCapabilities,
    configureClient: desktopServices.configureClient,
    async close() {
      await Promise.allSettled([...active].map((close) => close()))
      await desktopServices.close()
      modelAccess.owner?.close()
    }
  }
}
