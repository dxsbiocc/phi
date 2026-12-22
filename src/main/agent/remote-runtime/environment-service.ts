import { createHash } from 'node:crypto'
import { posix } from 'node:path'

import {
  environmentRequestQuestion,
  type EnvironmentRequestConfirm,
  type EnvRequestResult
} from '../content/env-request'
import type { EnvBuildRpcResult } from '../content/env-build-tool'
import { resolveEnvRequestChannels, type SourcePackage } from '../envs'
import { broadcastEnvSetupState } from '../envs/env-setup-events'
import type { EnvSetupRuntimeKind } from '../../../shared/envSetupTypes'
import { remoteMicromambaPath } from '../../../shared/remoteMicromambaTypes'
import { buildRemoteMicromambaHostCommand } from '../workspace-host/remote-micromamba-command'
import type { CommandResult } from '../workspace-host/types'
import type {
  OpenRemoteRuntimeWorkspace,
  RemoteEnvironmentHandle,
  RemoteRuntimeWorkspace
} from './types'
import { untilAbort } from './abort-wait'
import type { RpcAgentEnvironmentDescriptor } from '../engine/rpc/subagents/types'
import {
  remoteBaseEnvironmentPlatform,
  type RemoteBaseEnvironmentPlatform,
  type ResolvedRemoteBaseEnvironment
} from './base-environment'
import {
  canonicalSourcePackages,
  installRemoteSourcePackages,
  sameSourcePackages
} from './source-packages'
import {
  assertRemoteBaseEnvironmentRef,
  validRemoteEnvironmentRequest,
  type ValidRemoteEnvironmentRequest
} from './environment-request-validation'
import {
  ensureEnvironmentAliases,
  probeEnvironmentAlias,
  probeEnvironmentMarker,
  publishEnvironmentMarker
} from './environment-transport'
import { diagnoseRemoteCommandFailure, type RemoteWriteProbeFailure } from './write-diagnostics'

import { shellQuote } from '../wrappers/remote-ssh-session'
import { errorMessage } from '../../../shared/errorCodes'
const DEFAULT_TIMEOUT_MS = 10 * 60_000
const DEFAULT_OUTPUT_BYTES = 1024 * 1024
const WRITE_PROBE_TIMEOUT_MS = 10_000
const WRITE_PROBE_OUTPUT_BYTES = 32 * 1024
const CLEANUP_TIMEOUT_MS = 10_000
const SETTINGS_GUIDANCE =
  'Open Settings → Remote Hosts and select “Install micromamba”, or check the micromamba path and restore Phi-managed defaults before retrying. Phi did not fall back to creating the environment locally.'

interface EnvironmentRecord extends RemoteEnvironmentHandle {
  baseRef: string
  added: string[]
  sourcePackages?: SourcePackage[]
}

export interface RemoteEnvironmentBuildConfirm {
  runtimeSessionId: string
  ref: string
  agent?: string
  packages: readonly string[]
  reason: string
  question: string
}

export interface RemoteEnvironmentServiceOptions {
  openWorkspace: OpenRemoteRuntimeWorkspace
  micromambaVersion: string
  confirm: (request: EnvironmentRequestConfirm) => Promise<boolean>
  confirmBuild?: (request: RemoteEnvironmentBuildConfirm) => Promise<boolean>
  resolveBasePackages?: (ref: string, pluginId?: string) => Promise<readonly string[]>
  resolveBaseEnvironment?: (
    ref: string,
    pluginId: string | undefined,
    platform: RemoteBaseEnvironmentPlatform
  ) => Promise<ResolvedRemoteBaseEnvironment>
  timeoutMs?: number
  maxOutputBytes?: number
  writeProbeFailure?: RemoteWriteProbeFailure
}

interface SharedBuildConfirmation {
  promise: Promise<boolean>
  settled: boolean
  waiters: number
  failedBuildError?: string
}

interface ActiveRemoteBuild {
  promise: Promise<void>
  succeeded?: boolean
  error?: string
  aborted?: boolean
}

export class RemoteEnvironmentService {
  private readonly runs = new Map<string, AbortController>()
  private readonly cancelled = new Set<string>()
  private readonly locks = new Map<string, Promise<void>>()
  private readonly buildConfirmations = new Map<string, SharedBuildConfirmation>()
  private readonly activeBuilds = new Map<string, ActiveRemoteBuild>()

  constructor(private readonly options: RemoteEnvironmentServiceOptions) {}

  async request(params: unknown): Promise<EnvRequestResult> {
    let input: ValidRemoteEnvironmentRequest
    try {
      input = validRemoteEnvironmentRequest(params)
    } catch (error) {
      return { error: errorText(error) }
    }
    const controller = this.begin(input.requestId)
    let workspace: RemoteRuntimeWorkspace | undefined
    try {
      const { signal } = controller
      signal.throwIfAborted()
      const target = await this.options.openWorkspace(input.runtimeSessionId, signal)
      workspace = target
      const previous = await this.storedEnvironment(input.environment, target, signal)
      // An installed plugin must own its named environment even when an alias exists.
      const base =
        previous && !input.environment.startsWith('plugin:')
          ? previous
          : await this.baseEnvironment(target, input)
      signal.throwIfAborted()
      if (!(await untilAbort(this.confirm(input), signal))) return { declined: true }
      return await this.withLock(
        this.projectLockKey(target, input.environment),
        signal,
        async () => {
          // Approval can outlast another request extending this alias.
          const current = await this.storedEnvironment(input.environment, target, signal)
          if (previous && !current) {
            throw new Error(
              'The remote environment alias is no longer ready. Recheck it before retrying.'
            )
          }
          return this.createOrReuse(target, input, current, current ?? base, signal)
        }
      )
    } catch (error) {
      return {
        error: controller.signal.aborted
          ? 'Remote environment creation cancelled'
          : errorText(error)
      }
    } finally {
      await workspace?.close?.().catch(() => undefined)
      this.end(input.requestId, controller)
    }
  }

  private async ensureInWorkspace(
    target: RemoteRuntimeWorkspace,
    input: {
      requestId?: string
      runtimeSessionId: string
      ref: string
      pluginId?: string
      agent?: string
      reason: string
    },
    signal: AbortSignal
  ): Promise<
    | { status: 'ready'; handle: RemoteEnvironmentHandle }
    | { status: 'aborted' | 'notReady'; message: string }
  > {
    const { requestId, runtimeSessionId, ref, pluginId, agent, reason } = input
    const previous = await this.storedEnvironment(ref, target, signal)
    const toHandle = (env: EnvironmentRecord): RemoteEnvironmentHandle => ({
      ref: env.ref,
      envId: env.envId,
      name: env.name,
      prefix: posix.join(target.runtimeRoot, 'envs', env.envId),
      packages: [...env.packages],
      channels: [...env.channels]
    })
    if (previous && !ref.startsWith('plugin:')) {
      return { status: 'ready', handle: toHandle(previous) }
    }
    const buildInput: ValidRemoteEnvironmentRequest = {
      ...(requestId ? { requestId } : {}),
      runtimeSessionId,
      packages: [],
      reason,
      environment: ref,
      ...(pluginId ? { pluginId } : {})
    }
    const base = await this.baseEnvironment(target, buildInput)
    signal.throwIfAborted()
    const platformOs = target.runtimeHost.capabilities().platform.os.toLowerCase()
    const expectedChannels = resolveEnvRequestChannels(base.channels, {
      includeBioconda: platformOs !== 'win32' && platformOs !== 'windows',
      fallbackDefault: ['conda-forge']
    })
    const expectedPackages = uniquePackages(base.packages)
    const expectedSourcePackages = canonicalSourcePackages(base.sourcePackages)
    if (
      previous &&
      sameStringArray(previous.packages, expectedPackages) &&
      sameStringArray(previous.channels, expectedChannels) &&
      sameSourcePackages(previous.sourcePackages, expectedSourcePackages)
    ) {
      return { status: 'ready', handle: toHandle(previous) }
    }
    const expectedRecord = environmentRecord(
      target,
      buildInput,
      expectedPackages,
      expectedChannels,
      expectedSourcePackages
    )
    const linkHostReadyAlias = async (): Promise<RemoteEnvironmentHandle> =>
      this.withLock(this.projectLockKey(target, ref), signal, async () => {
        const current = await this.storedEnvironment(ref, target, signal)
        if (current && (!ref.startsWith('plugin:') || current.envId === expectedRecord.envId)) {
          return toHandle(current)
        }
        await this.writeAliases(target, ref, expectedRecord, signal)
        return toHandle({ ...expectedRecord, ref })
      })
    // Content-addressed remote environments are shared across projects on the same host.
    // If another project on this host already built the exact envId, link the project alias
    // immediately without prompting the user to confirm a build that will not run.
    if (await this.environmentReady(target, expectedRecord, signal)) {
      return { status: 'ready', handle: await linkHostReadyAlias() }
    }
    const buildKey = this.buildLockKey(target, expectedRecord.envId)
    const activeBuild = this.activeBuilds.get(buildKey)
    if (activeBuild) {
      await untilAbort(activeBuild.promise, signal)
      if (await this.environmentReady(target, expectedRecord, signal)) {
        return { status: 'ready', handle: await linkHostReadyAlias() }
      }
      if (!activeBuild.aborted) {
        return {
          status: 'notReady',
          message:
            activeBuild.error ||
            `In-flight remote environment build for ${ref} did not complete.`
        }
      }
    }
    const question = `Prepare managed environment ${ref} on the remote host? (${reason})`
    const confirmKey = `${runtimeSessionId}\0${buildKey}`
    const releaseConfirmationBatch = (batch: SharedBuildConfirmation): void => {
      if (batch.settled && batch.waiters === 0 && this.buildConfirmations.get(confirmKey) === batch) {
        this.buildConfirmations.delete(confirmKey)
      }
    }
    let confirmationBatch = this.buildConfirmations.get(confirmKey)
    if (!confirmationBatch) {
      const batch: SharedBuildConfirmation = {
        promise: Promise.resolve(false),
        settled: false,
        waiters: 0
      }
      batch.promise = (
        this.options.confirmBuild
          ? this.options.confirmBuild({
              runtimeSessionId,
              ref,
              ...(agent ? { agent } : {}),
              packages: [...base.packages],
              reason,
              question
            })
          : this.options.confirm({
              runtimeSessionId,
              packages: [...base.packages],
              reason,
              environment: ref,
              question
            })
      ).finally(() => {
        batch.settled = true
        releaseConfirmationBatch(batch)
      })
      this.buildConfirmations.set(confirmKey, batch)
      // Prevent unhandled rejections if every caller aborts before confirmation settles.
      void batch.promise.catch(() => undefined)
      confirmationBatch = batch
    }
    confirmationBatch.waiters += 1
    let outcome: EnvRequestResult
    try {
      const confirmed = await untilAbort(confirmationBatch.promise, signal)
      if (!confirmed) {
        return {
          status: 'aborted',
          message: `用户取消了远程环境 ${ref} 的构建。`
        }
      }
      outcome = await this.withLock(this.projectLockKey(target, ref), signal, async () => {
        const current = await this.storedEnvironment(ref, target, signal)
        if (current && (!ref.startsWith('plugin:') || current.envId === expectedRecord.envId)) {
          return {
            ref: current.ref,
            envId: current.envId,
            name: current.name,
            added: current.added
          }
        }
        if (confirmationBatch.failedBuildError) {
          return { error: confirmationBatch.failedBuildError }
        }
        try {
          const result = await this.createOrReuse(target, buildInput, current, base, signal)
          if ('error' in result && result.error && !signal.aborted) {
            confirmationBatch.failedBuildError = result.error
          }
          return result
        } catch (error) {
          if (!signal.aborted) {
            confirmationBatch.failedBuildError = errorText(error)
          }
          throw error
        }
      })
    } finally {
      confirmationBatch.waiters -= 1
      releaseConfirmationBatch(confirmationBatch)
    }
    if ('error' in outcome && outcome.error) {
      return { status: 'notReady', message: outcome.error }
    }
    if ('declined' in outcome && outcome.declined) {
      return {
        status: 'aborted',
        message: `用户取消了远程环境 ${ref} 的构建。`
      }
    }
    const readyHandle = await this.resolveInWorkspace(ref, target, signal)
    if (readyHandle) return { status: 'ready', handle: readyHandle }
    if ('envId' in outcome && outcome.envId) {
      return {
        status: 'ready',
        handle: {
          ref,
          envId: outcome.envId,
          name: outcome.name,
          prefix: posix.join(target.runtimeRoot, 'envs', outcome.envId),
          packages: uniquePackages(base.packages),
          channels: expectedChannels
        }
      }
    }
    return { status: 'notReady', message: notReady(ref).message }
  }

  async build(params: unknown, externalSignal?: AbortSignal): Promise<EnvBuildRpcResult> {
    const record =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : {}
    const runtimeSessionId =
      typeof record.runtimeSessionId === 'string' && record.runtimeSessionId.trim()
        ? record.runtimeSessionId.trim()
        : ''
    const ref = typeof record.ref === 'string' && record.ref.trim() ? record.ref.trim() : ''
    const pluginId =
      typeof record.pluginId === 'string' && record.pluginId.trim()
        ? record.pluginId.trim()
        : undefined
    const reason =
      typeof record.reason === 'string' && record.reason.trim()
        ? record.reason.trim().slice(0, 500)
        : `Prepare managed environment ${ref}`
    const requestId = optionalRequestId(record)

    if (!ref) {
      return { status: 'notReady', ref: '', message: 'ref is required' }
    }
    if (!runtimeSessionId) {
      return { status: 'notReady', ref, message: 'runtimeSessionId is required' }
    }
    try {
      assertRemoteBaseEnvironmentRef(ref, pluginId)
    } catch (error) {
      return { status: 'notReady', ref, runtime: 'native', message: errorText(error) }
    }

    const controller = this.begin(requestId)
    const onExternalAbort = (): void => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    let workspace: RemoteRuntimeWorkspace | undefined
    try {
      const { signal } = controller
      signal.throwIfAborted()
      const target = await this.options.openWorkspace(runtimeSessionId, signal)
      workspace = target
      const result = await this.ensureInWorkspace(
        target,
        {
          ...(requestId ? { requestId } : {}),
          runtimeSessionId,
          ref,
          ...(pluginId ? { pluginId } : {}),
          reason
        },
        signal
      )
      if (result.status !== 'ready') {
        return {
          status: result.status,
          ref,
          runtime: 'native',
          message: result.message
        }
      }
      const { envId } = result.handle
      return {
        status: 'ready',
        ref,
        ...(envId ? { envId } : {}),
        runtime: 'native',
        message: envId ? `远程环境 ${ref} 已就绪（${envId}）。` : `远程环境 ${ref} 已就绪。`
      }
    } catch (error) {
      if (controller.signal.aborted) {
        return {
          status: 'aborted',
          ref,
          runtime: 'native',
          message: `远程环境 ${ref} 的构建已中止。`
        }
      }
      return {
        status: 'notReady',
        ref,
        runtime: 'native',
        message: errorText(error) || `远程环境 ${ref} 构建失败。`
      }
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
      await workspace?.close?.().catch(() => undefined)
      this.end(requestId, controller)
    }
  }

  cancel(params: unknown): void {
    const requestId = optionalRequestId(params)
    if (!requestId) return
    const controller = this.runs.get(requestId)
    if (controller) controller.abort()
    else this.cancelled.add(requestId)
  }

  async bindSession(
    params: unknown,
    externalSignal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const record = requireRecord(params)
    const runtimeSessionId = requireText(record, 'runtimeSessionId')
    const ref = requireText(record, 'ref')
    const pluginId = optionalText(record.pluginId)?.trim() || undefined
    const agent = optionalText(record.agent)?.trim() || undefined
    const controller = new AbortController()
    const onExternalAbort = (): void => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const canAutoBuild = ref.startsWith('phi:') || (ref.startsWith('plugin:') && Boolean(pluginId))
    let workspace: RemoteRuntimeWorkspace | undefined
    try {
      const { signal } = controller
      signal.throwIfAborted()
      workspace = await this.options.openWorkspace(runtimeSessionId, signal)
      // Remote specialists cannot run env_request before their session starts, and remote
      // main sessions cannot request plugin: environments without plugin ownership.
      // Match local bindAgentSession by validating and building base (phi:/plugin:)
      // environments on demand within a single workspace lifecycle.
      if (canAutoBuild) {
        const result = await this.ensureInWorkspace(
          workspace,
          {
            runtimeSessionId,
            ref,
            ...(pluginId ? { pluginId } : {}),
            ...(agent ? { agent } : {}),
            reason: agent
              ? `Prepare managed environment ${ref} for ${agent}`
              : `Prepare managed environment ${ref}`
          },
          signal
        )
        if (result.status !== 'ready') {
          return {
            notReady: {
              ref,
              envId: '',
              message: result.message || notReady(ref).message
            }
          }
        }
        return {
          ...result.handle,
          variables: remoteEnvironmentVariables(result.handle.prefix)
        }
      }
      const handle = await this.resolveInWorkspace(ref, workspace, signal)
      if (!handle) return { notReady: notReady(ref) }
      return { ...handle, variables: remoteEnvironmentVariables(handle.prefix) }
    } catch (error) {
      if (canAutoBuild) {
        return {
          notReady: {
            ref,
            envId: '',
            message: controller.signal.aborted
              ? `远程环境 ${ref} 的构建已中止。`
              : errorText(error) || `远程环境 ${ref} 构建失败。`
          }
        }
      }
      throw error
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
      await workspace?.close?.().catch(() => undefined)
    }
  }

  async resolveInWorkspace(
    ref: string,
    workspace: RemoteRuntimeWorkspace,
    signal?: AbortSignal
  ): Promise<RemoteEnvironmentHandle | undefined> {
    const alias = await this.storedEnvironment(ref, workspace, signal)
    if (!alias) return undefined
    return {
      ref: alias.ref,
      envId: alias.envId,
      name: alias.name,
      prefix: posix.join(workspace.runtimeRoot, 'envs', alias.envId),
      packages: [...alias.packages],
      channels: [...alias.channels]
    }
  }

  /** Read an already-created environment without confirming, building or publishing anything. */
  async describeReadyInWorkspace(
    ref: string,
    workspace: RemoteRuntimeWorkspace,
    signal?: AbortSignal
  ): Promise<Omit<RpcAgentEnvironmentDescriptor, 'binding' | 'pluginId'> | undefined> {
    signal?.throwIfAborted()
    const state = await this.storedEnvironmentState(ref, workspace, signal)
    if (!state) return undefined
    const record = state.record
    // This is the existing requested package/channel constraint digest, not a
    // claim that a separate solved-lock file was persisted by this service.
    const lockSha256 = environmentDigest(record.packages, record.channels, record.sourcePackages)
    if (record.envId !== lockSha256) return undefined
    signal?.throwIfAborted()
    const prefixPath = posix.join(workspace.runtimeRoot, 'envs', record.envId)
    return {
      ref,
      environmentId: record.envId,
      lockSha256,
      status: 'ready',
      execution: {
        runtimeRoot: workspace.runtimeRoot,
        micromambaPath: this.micromambaPath(workspace),
        prefixPath,
        markerPath: posix.join(prefixPath, '.phi-remote-env.json'),
        markerSha256: digest(state.marker)
      }
    }
  }

  private async storedEnvironment(
    ref: string,
    workspace: RemoteRuntimeWorkspace,
    signal?: AbortSignal
  ): Promise<EnvironmentRecord | undefined> {
    return (await this.storedEnvironmentState(ref, workspace, signal))?.record
  }

  private async storedEnvironmentState(
    ref: string,
    workspace: RemoteRuntimeWorkspace,
    signal?: AbortSignal
  ): Promise<{ record: EnvironmentRecord; marker: string } | undefined> {
    const state = await probeEnvironmentAlias(
      workspace,
      aliasPath(workspace.projectRoot, ref),
      signal
    )
    if (!state) return undefined
    const alias = parsedRecord(state.alias)
    const marker = parsedRecord(state.marker)
    if (!alias || !marker || !safeId(alias.envId) || alias.ref !== ref) return undefined
    if (typeof alias.name !== 'string' || marker.envId !== alias.envId) return undefined
    if (!sameStringArray(marker.packages, alias.packages)) return undefined
    if (!sameStringArray(marker.channels, alias.channels)) return undefined
    if (!sameSourcePackages(marker.sourcePackages, alias.sourcePackages)) return undefined
    return { record: alias, marker: state.marker }
  }

  micromambaPath(workspace: RemoteRuntimeWorkspace): string {
    return (
      workspace.micromambaPath ??
      remoteMicromambaPath(workspace.runtimeRoot, this.options.micromambaVersion)
    )
  }

  private async confirm(input: ValidRemoteEnvironmentRequest): Promise<boolean> {
    return this.options.confirm({
      runtimeSessionId: input.runtimeSessionId,
      packages: input.packages,
      reason: input.reason,
      environment: input.environment,
      question: environmentRequestQuestion(input)
    })
  }

  private begin(requestId: string | undefined): AbortController {
    const controller = new AbortController()
    if (!requestId) return controller
    if (this.cancelled.delete(requestId)) controller.abort()
    this.runs.get(requestId)?.abort()
    this.runs.set(requestId, controller)
    return controller
  }

  private end(requestId: string | undefined, controller: AbortController): void {
    if (requestId && this.runs.get(requestId) === controller) this.runs.delete(requestId)
  }

  private async createOrReuse(
    workspace: RemoteRuntimeWorkspace,
    input: ValidRemoteEnvironmentRequest,
    previous: EnvironmentRecord | undefined,
    base: ResolvedRemoteBaseEnvironment,
    signal: AbortSignal
  ): Promise<EnvRequestResult> {
    const packages = uniquePackages([...base.packages, ...input.packages])
    const platformOs = workspace.runtimeHost.capabilities().platform.os.toLowerCase()
    const channels = resolveEnvRequestChannels(base.channels, {
      includeBioconda: platformOs !== 'win32' && platformOs !== 'windows',
      fallbackDefault: ['conda-forge']
    })
    const sourcePackages = canonicalSourcePackages(base.sourcePackages)
    const record = environmentRecord(workspace, input, packages, channels, sourcePackages)
    let usedLocalCache = false
    const buildKey = this.buildLockKey(workspace, record.envId)
    let buildDone = previous?.envId === record.envId
    while (!buildDone) {
      signal.throwIfAborted()
      const inFlight = this.activeBuilds.get(buildKey)
      if (inFlight) {
        await untilAbort(inFlight.promise, signal)
        if (inFlight.succeeded) {
          buildDone = true
          break
        }
        if (!inFlight.aborted && inFlight.error) {
          throw new Error(inFlight.error)
        }
        if (await this.environmentReady(workspace, record, signal)) {
          buildDone = true
          break
        }
        continue
      }
      // Register synchronously before any await so same-tick concurrent callers join this flight.
      let resolveBuild = (): void => undefined
      const activeBuild: ActiveRemoteBuild = {
        promise: new Promise<void>((resolve) => {
          resolveBuild = resolve
        })
      }
      this.activeBuilds.set(buildKey, activeBuild)
      try {
        if (!(await this.environmentReady(workspace, record, signal))) {
          usedLocalCache = await this.createEnvironment(workspace, record, signal)
        }
        activeBuild.succeeded = true
        buildDone = true
      } catch (error) {
        if (signal.aborted) activeBuild.aborted = true
        else activeBuild.error = errorText(error)
        throw error
      } finally {
        if (this.activeBuilds.get(buildKey) === activeBuild) {
          this.activeBuilds.delete(buildKey)
        }
        resolveBuild()
      }
    }
    signal.throwIfAborted()
    await this.writeAliases(workspace, input.environment, record, signal)
    return {
      ref: record.ref,
      envId: record.envId,
      name: record.name,
      added: record.added,
      ...(usedLocalCache ? { notice: 'Used the local cache' } : {})
    }
  }

  private async baseEnvironment(
    workspace: RemoteRuntimeWorkspace,
    input: ValidRemoteEnvironmentRequest
  ): Promise<ResolvedRemoteBaseEnvironment> {
    assertRemoteBaseEnvironmentRef(input.environment, input.pluginId)
    if (this.options.resolveBaseEnvironment) {
      return this.options.resolveBaseEnvironment(
        input.environment,
        input.pluginId,
        remoteBaseEnvironmentPlatform(workspace.runtimeHost.capabilities().platform)
      )
    }
    const packages =
      (await this.options.resolveBasePackages?.(input.environment, input.pluginId)) ?? []
    return { packages, channels: ['conda-forge'] }
  }

  private async environmentReady(
    workspace: RemoteRuntimeWorkspace,
    record: EnvironmentRecord,
    signal: AbortSignal
  ): Promise<boolean> {
    const stored = parsedRecord(
      (await probeEnvironmentMarker(workspace, record.envId, signal)) ?? ''
    )
    return (
      stored?.envId === record.envId &&
      sameStringArray(stored.packages, record.packages) &&
      sameStringArray(stored.channels, record.channels) &&
      sameSourcePackages(stored.sourcePackages, record.sourcePackages)
    )
  }

  private async createEnvironment(
    workspace: RemoteRuntimeWorkspace,
    record: EnvironmentRecord,
    signal: AbortSignal
  ): Promise<boolean> {
    const runtime = inferRemoteRuntimeKind(record)
    const envName = record.baseRef
    const publish = (
      stage: 'idle' | 'preparing' | 'done' | 'error',
      percent: number,
      message: string
    ): void => {
      broadcastEnvSetupState({ stage, envName, runtime, percent, message })
    }
    const binary = this.micromambaPath(workspace)
    if (
      !workspace.micromambaPath &&
      !(await isFile(workspace, posix.relative(workspace.runtimeRoot, binary)))
    ) {
      throw new Error(
        `No usable micromamba was found in the server runtime root. ${SETTINGS_GUIDANCE}`
      )
    }
    let prefixTouched = false
    try {
      publish(
        'preparing',
        10,
        `Building remote environment ${envName} (${record.packages.length} conda packages)...`
      )
      const args = createArguments(record)
      prefixTouched = true
      let result = await this.runCreate(workspace, binary, args, signal)
      if (result.code !== 0 && !result.terminationReason && isStaleNonCondaPrefixFailure(result)) {
        await this.cleanupFailedPrefix(workspace, record)
        signal.throwIfAborted()
        result = await this.runCreate(workspace, binary, args, signal)
      }
      const usedLocalCache = await this.resolveCreateResult(
        workspace,
        binary,
        createArguments(record, true),
        result,
        signal,
        () => publish('preparing', 35, `Retrying remote environment ${envName} from local cache...`)
      )
      signal.throwIfAborted()
      if (record.sourcePackages?.length) {
        await installRemoteSourcePackages(workspace, {
          binary,
          prefix: record.prefix,
          sourcePackages: record.sourcePackages,
          signal,
          timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES,
          onPackageStart: ({ pkg, index, total }) => {
            const percent = Math.round(70 + (index / total) * 25)
            publish(
              'preparing',
              percent,
              `Installing remote R source package ${pkg.name} (${index + 1}/${total})...`
            )
          }
        })
        signal.throwIfAborted()
      }
      await publishEnvironmentMarker(workspace, record.envId, json(record), signal)
      publish('done', 100, `Remote environment ${envName} is ready`)
      return usedLocalCache
    } catch (error) {
      if (signal.aborted) {
        publish('idle', 0, '')
      } else {
        publish('error', 0, errorText(error))
      }
      if (prefixTouched) {
        await this.cleanupFailedPrefix(workspace, record)
      }
      throw error
    }
  }

  private async cleanupFailedPrefix(
    workspace: RemoteRuntimeWorkspace,
    record: EnvironmentRecord
  ): Promise<void> {
    if (!safeId(record.envId)) return
    const targetPrefix = posix.join(workspace.runtimeRoot, 'envs', record.envId)
    try {
      await workspace.execWithInput(
        `rm -rf -- ${shellQuote(targetPrefix)}\n`,
        {
          timeoutMs: CLEANUP_TIMEOUT_MS,
          maxOutputBytes: WRITE_PROBE_OUTPUT_BYTES
        }
      )
    } catch {
      // Best-effort cleanup of an unmarked partial prefix.
    }
  }

  private runCreate(
    workspace: RemoteRuntimeWorkspace,
    binary: string,
    args: readonly string[],
    signal: AbortSignal
  ): Promise<CommandResult> {
    return workspace.projectHost.exec.run(
      buildRemoteMicromambaHostCommand({
        binary,
        runtimeRoot: workspace.runtimeRoot,
        subcommand: 'create',
        args
      }),
      this.runOptions(workspace, signal)
    )
  }

  private async resolveCreateResult(
    workspace: RemoteRuntimeWorkspace,
    binary: string,
    offlineArgs: readonly string[],
    result: CommandResult,
    signal: AbortSignal,
    onOfflineRetry?: () => void
  ): Promise<boolean> {
    throwForTermination(result)
    if (result.code === 0) return false
    if (isCondaConnectivityFailure(result)) {
      onOfflineRetry?.()
      const offline = await this.runCreate(workspace, binary, offlineArgs, signal)
      throwForTermination(offline)
      if (offline.code === 0) return true
      await this.throwDiagnosedFailure(workspace, offline, signal)
      throwCondaConnectivityFailure()
    }
    await this.throwDiagnosedFailure(workspace, result, signal)
    throwCreateFailure(result)
  }

  private async throwDiagnosedFailure(
    workspace: RemoteRuntimeWorkspace,
    result: CommandResult,
    signal: AbortSignal
  ): Promise<void> {
    const diagnosis = await diagnoseRemoteCommandFailure(
      result,
      workspace.runtimeRoot,
      async (script) => {
        const probed = await workspace.projectHost.exec.run(
          ['sh', '-c', script],
          this.writeProbeOptions(workspace, signal)
        )
        return probed
      },
      this.options.writeProbeFailure
    )
    if (diagnosis && diagnosis.kind !== 'other') throw new Error(diagnosis.message)
  }

  private runOptions(
    workspace: RemoteRuntimeWorkspace,
    signal: AbortSignal
  ): {
    cwd: string
    signal: AbortSignal
    timeoutMs: number
    maxOutputBytes: number
  } {
    return {
      cwd: workspace.projectRoot,
      signal,
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES
    }
  }

  private writeProbeOptions(
    workspace: RemoteRuntimeWorkspace,
    signal: AbortSignal
  ): ReturnType<RemoteEnvironmentService['runOptions']> {
    const options = this.runOptions(workspace, signal)
    return {
      ...options,
      timeoutMs: Math.min(options.timeoutMs, WRITE_PROBE_TIMEOUT_MS),
      maxOutputBytes: Math.min(options.maxOutputBytes, WRITE_PROBE_OUTPUT_BYTES)
    }
  }

  private async writeAliases(
    workspace: RemoteRuntimeWorkspace,
    baseRef: string,
    record: EnvironmentRecord,
    signal: AbortSignal
  ): Promise<void> {
    const aliases: Record<string, string> = {}
    for (const ref of new Set([baseRef, record.ref])) {
      signal.throwIfAborted()
      const value = { ...record, ref }
      aliases[aliasPath(workspace.projectRoot, ref)] = json(value)
    }
    await ensureEnvironmentAliases(workspace, aliases, signal)
  }

  private projectLockKey(workspace: RemoteRuntimeWorkspace, ref: string): string {
    return `${workspace.hostId ?? ''}\0${workspace.projectRoot}\0${ref}`
  }

  private buildLockKey(workspace: RemoteRuntimeWorkspace, envId: string): string {
    return `${workspace.hostId ?? ''}\0${workspace.runtimeRoot}\0${envId}`
  }

  private async withLock<T>(
    key: string,
    signal: AbortSignal,
    operation: () => Promise<T>
  ): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => held)
    this.locks.set(key, tail)
    try {
      await untilAbort(previous, signal)
    } catch (error) {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
      throw error
    }
    try {
      signal.throwIfAborted()
      return await operation()
    } finally {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }
}

function inferRemoteRuntimeKind(record: EnvironmentRecord): EnvSetupRuntimeKind {
  if (
    record.sourcePackages?.some((pkg) => pkg.language === 'r') ||
    record.packages.some((pkg) => /^(?:r-base\b|r-|bioconductor-)/i.test(pkg))
  ) {
    return 'r'
  }
  return 'python'
}

function environmentDigest(
  packages: readonly string[],
  channels: readonly string[],
  sourcePackages?: readonly SourcePackage[]
): string {
  const normalized = canonicalSourcePackages(sourcePackages)
  if (normalized.length > 0) {
    return digest(
      JSON.stringify({
        packages: [...packages].sort(),
        channels,
        sourcePackages: normalized
      })
    )
  }
  return digest(
    JSON.stringify({
      packages: [...packages].sort(),
      channels
    })
  )
}

function environmentRecord(
  workspace: RemoteRuntimeWorkspace,
  input: ValidRemoteEnvironmentRequest,
  packages: string[],
  channels: string[],
  sourcePackages: SourcePackage[] = []
): EnvironmentRecord {
  const envId = environmentDigest(packages, channels, sourcePackages)
  const name = `remote-${envId.slice(0, 16)}`
  return {
    baseRef: input.environment,
    ref: `project:${name}`,
    envId,
    name,
    prefix: posix.join(workspace.runtimeRoot, 'envs', envId),
    packages,
    channels,
    added: [...input.packages],
    ...(sourcePackages.length > 0 ? { sourcePackages } : {})
  }
}

function createArguments(record: EnvironmentRecord, offline = false): string[] {
  return [
    '-p',
    record.prefix,
    '--override-channels',
    ...record.channels.flatMap((channel) => ['-c', channel]),
    '--yes',
    ...(offline ? ['--offline'] : []),
    ...record.packages
  ]
}

function throwForTermination(result: CommandResult): void {
  if (result.terminationReason === 'cancelled')
    throw new Error('Remote environment creation cancelled')
  if (result.terminationReason === 'timeout')
    throw new Error('Remote environment creation timed out')
}

function isCondaConnectivityFailure(result: CommandResult): boolean {
  const detail = `${result.stderr}\n${result.stdout}`
  return /resolve host|network is unreachable|connection|repodata|timed? out|ssl/iu.test(detail)
}

function isStaleNonCondaPrefixFailure(result: CommandResult): boolean {
  const detail = `${result.stderr}\n${result.stdout}`
  return /non-conda folder exists at prefix/iu.test(detail)
}

function throwCondaConnectivityFailure(): never {
  throw new Error(
    'The server cannot reach the conda source and the Phi local cache cannot satisfy this request. Use the conda mirror configuration provided by the server administrator, or build the environment on a machine with network access and transfer it to the server. Phi did not fall back to creating the environment locally.'
  )
}

function throwCreateFailure(result: CommandResult): never {
  const detail = `${result.stderr}\n${result.stdout}`.trim()
  throw new Error(
    `micromamba environment creation failed on the server: ${detail || `exit code ${result.code}`}`
  )
}

function aliasPath(projectRoot: string, ref: string): string {
  return posix.join('envs', 'aliases', digest(projectRoot), `${digest(ref)}.json`)
}

async function isFile(workspace: RemoteRuntimeWorkspace, path: string): Promise<boolean> {
  try {
    return (await workspace.runtimeHost.fs.stat(path)).kind === 'file'
  } catch {
    return false
  }
}

function parsedRecord(value: string): EnvironmentRecord | undefined {
  try {
    return JSON.parse(value) as EnvironmentRecord
  } catch {
    return undefined
  }
}

function remoteEnvironmentVariables(prefix: string): Record<string, string> {
  return { PATH: `${posix.join(prefix, 'bin')}:/usr/bin:/bin`, CONDA_PREFIX: prefix }
}

function notReady(ref: string): { ref: string; envId: string; message: string } {
  return {
    ref,
    envId: '',
    message: `Remote environment ${ref} has not been created. Call env_request first.`
  }
}

function uniquePackages(packages: readonly string[]): string[] {
  return [...new Set(packages)]
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function sameStringArray(left: unknown, right: unknown): left is string[] {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => typeof value === 'string' && value === right[index])
  )
}

function json(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected an object')
  return value as Record<string, unknown>
}

function requireText(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} is required`)
  return value
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function optionalRequestId(params: unknown): string | undefined {
  return optionalText(requireRecord(params).requestId)
}

function errorText(error: unknown): string {
  return errorMessage(error)
}
