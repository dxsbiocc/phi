import { posix } from 'node:path'

import {
  environmentRequestQuestion,
  type EnvironmentRequestConfirm,
  type EnvRequestResult
} from '../content/env-request'
import {
  formatEnvBuildReadyMessage,
  normalizePluginEnvironmentRef,
  type EnvBuildRpcResult
} from '../content/env-build-tool'
import type { installRemoteMicromambaForHost } from '../remote-micromamba-settings'
import { remoteMicromambaPath } from '../../../shared/remoteMicromambaTypes'
import type {
  OpenRemoteRuntimeWorkspace,
  RemoteEnvironmentHandle,
  RemoteRuntimeWorkspace
} from './types'
import { untilAbort } from './abort-wait'
import { KeyedAbortableLock } from './keyed-lock'
import type { RpcAgentEnvironmentDescriptor } from '../engine/rpc/subagents/types'
import {
  remoteBaseEnvironmentPlatform,
  type RemoteBaseEnvironmentPlatform,
  type ResolvedRemoteBaseEnvironment
} from './base-environment'
import { materializeRemoteEnvironment } from './environment-materialize'
import {
  aliasPath,
  bindSessionPayload,
  buildExpectedRecord,
  digest,
  errorText,
  handleFromRecord,
  notReady,
  optionalRequestId,
  optionalText,
  parsedRecord,
  recordDigest,
  resolveEnvironmentPrefix,
  requestedRecord,
  requireRecord,
  requireText,
  resolveRemoteEnvPythonPath,
  safeId,
  sameEnvironmentMetadata,
  storedRecordAsBase,
  type EnvironmentRecord
} from './environment-record'
import {
  assertRemoteBaseEnvironmentRef,
  validRemoteEnvironmentRequest,
  type ValidRemoteEnvironmentRequest
} from './environment-request-validation'
import {
  probeEnvironmentAlias,
  probeEnvironmentAliasStatus,
  probeEnvironmentMarker,
  probeEnvironmentMarkerInRoots
} from './environment-transport'
import type { RemoteWriteProbeFailure } from './write-diagnostics'
import { findReusableRemoteSuperset, formatSupersetReuseNotice } from './superset-reuse'
import {
  bindReadyRemoteEnvironment,
  findReadyRemoteEnvironment,
  writeEnvironmentAliases
} from './ready-environment'
import {
  buildWithCranFallback,
  cranExtraSourceQuestion,
  formatCranFallbackNotice
} from '../envs/cran-source-fallback'
import { missingCondaSpecsOf, remoteCranFallbackTransport } from './cran-fallback'
import { condaMatchSpecToPep508 } from './uv-environment'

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
  agentDir?: string
  uvManifestPath?: string
  uvFetch?: typeof globalThis.fetch
  installMicromamba?: typeof installRemoteMicromambaForHost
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

type BuildRequest = ValidRemoteEnvironmentRequest & {
  /** Target already checked for a reusable superset just before the user was asked. */
  supersetListedFor?: string
}

interface ActiveRemoteBuild {
  promise: Promise<void>
  succeeded?: boolean
  reusedRecord?: EnvironmentRecord
  error?: string
  aborted?: boolean
}

export class RemoteEnvironmentService {
  private readonly runs = new Map<string, AbortController>()
  private readonly cancelled = new Set<string>()
  private readonly locks = new KeyedAbortableLock()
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
          ? await storedRecordAsBase(target, previous, signal)
          : await this.baseEnvironment(target, input)
      signal.throwIfAborted()
      const checked = requestedRecord(target, input, previous, base)
      if (base.backend === 'uv') {
        for (const spec of input.packages) condaMatchSpecToPep508(spec, checked.name)
      }
      const run = (approved: boolean): Promise<EnvRequestResult | undefined> =>
        this.withLock(this.projectLockKey(target, input.environment), signal, async () => {
          // Approval can outlast another request extending this alias.
          const current = await this.storedEnvironment(input.environment, target, signal)
          if (previous && !current) {
            throw new Error(
              'The remote environment alias is no longer ready. Recheck it before retrying.'
            )
          }
          const activeBase =
            current && !input.environment.startsWith('plugin:')
              ? await storedRecordAsBase(target, current, signal)
              : base
          // An environment that is already on the host installs nothing, so it is not asked.
          if (!approved) {
            const record = requestedRecord(target, input, current, activeBase)
            return bindReadyRemoteEnvironment(target, record, input, current, signal)
          }
          // The superset listing for `checked` ran just before the prompt.
          const build = { ...input, supersetListedFor: checked.envId }
          if (activeBase.backend === 'uv') {
            return this.createOrReuse(target, build, current, activeBase, signal)
          }
          return this.createOrReuseWithCranFallback(target, build, current, activeBase, signal)
        })
      if (await findReadyRemoteEnvironment(target, checked, input, previous, signal)) {
        const ready = await run(false)
        if (ready) return ready
      }
      if (!(await untilAbort(this.confirm(input), signal))) return { declined: true }
      return (await run(true)) ?? { error: 'Remote environment request produced no result' }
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
      resolvedBase?: ResolvedRemoteBaseEnvironment
    },
    signal: AbortSignal
  ): Promise<
    | { status: 'ready'; handle: RemoteEnvironmentHandle }
    | { status: 'aborted' | 'notReady'; message: string }
  > {
    const { requestId, runtimeSessionId, ref, pluginId, agent, reason, resolvedBase } = input
    const previous = await this.storedEnvironment(ref, target, signal)
    const toHandle = (env: EnvironmentRecord): RemoteEnvironmentHandle =>
      handleFromRecord(target, env)
    if (previous && !ref.startsWith('plugin:') && !resolvedBase) {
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
    const base = resolvedBase ?? (await this.baseEnvironment(target, buildInput))
    signal.throwIfAborted()
    const expectedRecord = buildExpectedRecord(target, buildInput, base)
    if (previous && sameEnvironmentMetadata(previous, expectedRecord)) {
      return { status: 'ready', handle: toHandle(previous) }
    }
    const linkHostReadyAlias = async (): Promise<RemoteEnvironmentHandle> =>
      this.withLock(this.projectLockKey(target, ref), signal, async () => {
        const current = await this.storedEnvironment(ref, target, signal)
        if (
          current &&
          ((!ref.startsWith('plugin:') && !resolvedBase) || current.envId === expectedRecord.envId)
        ) {
          return toHandle(current)
        }
        await writeEnvironmentAliases(target, ref, expectedRecord, signal)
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
            activeBuild.error || `In-flight remote environment build for ${ref} did not complete.`
        }
      }
    }
    const question = `Prepare managed environment ${ref} on the remote host? (${reason})`
    const confirmKey = `${runtimeSessionId}\0${buildKey}`
    const releaseConfirmationBatch = (batch: SharedBuildConfirmation): void => {
      if (
        batch.settled &&
        batch.waiters === 0 &&
        this.buildConfirmations.get(confirmKey) === batch
      ) {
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
        if (
          current &&
          ((!ref.startsWith('plugin:') && !resolvedBase) || current.envId === expectedRecord.envId)
        ) {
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
          ...(expectedRecord.backend === 'uv' ? { backend: 'uv' as const } : {}),
          ref,
          envId: outcome.envId,
          name: outcome.name,
          prefix: posix.join(target.runtimeRoot, 'envs', outcome.envId),
          packages: [...expectedRecord.packages],
          channels: [...expectedRecord.channels]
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
    const rawRef = typeof record.ref === 'string' && record.ref.trim() ? record.ref.trim() : ''
    const rawPluginId =
      typeof record.pluginId === 'string' && record.pluginId.trim()
        ? record.pluginId.trim()
        : undefined
    const reason =
      typeof record.reason === 'string' && record.reason.trim()
        ? record.reason.trim().slice(0, 500)
        : `Prepare managed environment ${rawRef}`
    const requestId = optionalRequestId(record)

    if (!rawRef) {
      return { status: 'notReady', ref: '', message: 'ref is required' }
    }
    if (!runtimeSessionId) {
      return { status: 'notReady', ref: rawRef, message: 'runtimeSessionId is required' }
    }
    let ref: string
    let pluginId: string | undefined
    try {
      const normalized = normalizePluginEnvironmentRef(rawRef, rawPluginId)
      ref = normalized.ref
      pluginId = normalized.pluginId
      assertRemoteBaseEnvironmentRef(ref, pluginId)
    } catch (error) {
      return { status: 'notReady', ref: rawRef, runtime: 'native', message: errorText(error) }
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
      const { envId, prefix, backend: handleBackend, runtimeKind, packages } = result.handle
      const backend: 'uv' | 'conda' = handleBackend === 'uv' ? 'uv' : 'conda'
      const pythonPath = resolveRemoteEnvPythonPath({ ref, prefix, backend, runtimeKind, packages })
      return {
        status: 'ready',
        ref,
        ...(envId ? { envId } : {}),
        runtime: 'native',
        backend,
        ...(pythonPath ? { pythonPath } : {}),
        message: formatEnvBuildReadyMessage({
          ref,
          envId,
          remote: true,
          runtime: 'native',
          backend,
          pythonPath
        })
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
    const canAutoBuild =
      Boolean(agent) && (ref.startsWith('phi:') || (ref.startsWith('plugin:') && Boolean(pluginId)))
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
        return bindSessionPayload(result.handle)
      }
      const handle = await this.resolveInWorkspace(ref, workspace, signal)
      if (!handle) return { notReady: notReady(ref) }
      return bindSessionPayload(handle)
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
    return handleFromRecord(workspace, alias)
  }

  async resolveInWorkspaceWithStatus(
    ref: string,
    workspace: RemoteRuntimeWorkspace,
    signal?: AbortSignal
  ): Promise<
    | { status: 'ready'; handle: RemoteEnvironmentHandle }
    | { status: 'missing' }
    | { status: 'broken' }
  > {
    const state = await probeEnvironmentAliasStatus(
      workspace,
      aliasPath(workspace.projectRoot, ref),
      signal
    )
    if (state.status === 'missing') return { status: 'missing' }
    if (state.status === 'broken') return { status: 'broken' }
    const alias = parsedRecord(state.alias)
    const marker = parsedRecord(state.marker)
    if (
      !alias ||
      !marker ||
      !safeId(alias.envId) ||
      alias.ref !== ref ||
      typeof alias.name !== 'string' ||
      marker.envId !== alias.envId ||
      !sameEnvironmentMetadata(marker, alias)
    ) {
      return { status: 'broken' }
    }
    return { status: 'ready', handle: handleFromRecord(workspace, alias) }
  }

  async ensureSkillLocalInWorkspace(
    workspace: RemoteRuntimeWorkspace,
    input: {
      runtimeSessionId: string
      skillName: string
      base: ResolvedRemoteBaseEnvironment
      reason: string
    },
    signal: AbortSignal
  ): Promise<
    | { status: 'ready'; handle: RemoteEnvironmentHandle }
    | { status: 'aborted' | 'notReady'; message: string }
  > {
    return this.ensureInWorkspace(
      workspace,
      {
        runtimeSessionId: input.runtimeSessionId,
        ref: `skill:${input.skillName}`,
        reason: input.reason,
        resolvedBase: input.base
      },
      signal
    )
  }

  async ensureBaseInWorkspace(
    workspace: RemoteRuntimeWorkspace,
    input: {
      runtimeSessionId: string
      ref: string
      pluginId?: string
      reason: string
    },
    signal: AbortSignal
  ): Promise<
    | { status: 'ready'; handle: RemoteEnvironmentHandle }
    | { status: 'aborted' | 'notReady'; message: string }
  > {
    return this.ensureInWorkspace(
      workspace,
      {
        runtimeSessionId: input.runtimeSessionId,
        ref: input.ref,
        ...(input.pluginId ? { pluginId: input.pluginId } : {}),
        reason: input.reason
      },
      signal
    )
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
    // This is the existing requested package/channel/uv.lock constraint digest, not a
    // claim that a separate solved-lock file was persisted by this service.
    const lockSha256 = recordDigest(record)
    if (record.envId !== lockSha256) return undefined
    signal?.throwIfAborted()
    const prefixPath = resolveEnvironmentPrefix(workspace, record)
    const markerPath = posix.join(prefixPath, '.phi-remote-env.json')
    const markerSha256 = digest(state.marker)
    return {
      ref,
      environmentId: record.envId,
      lockSha256,
      status: 'ready',
      execution:
        record.backend === 'uv'
          ? {
              backend: 'uv',
              runtimeRoot: workspace.runtimeRoot,
              prefixPath,
              markerPath,
              markerSha256
            }
          : {
              runtimeRoot: workspace.runtimeRoot,
              micromambaPath: this.micromambaPath(workspace),
              prefixPath,
              markerPath,
              markerSha256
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
    if (!sameEnvironmentMetadata(marker, alias)) return undefined
    const effectivePrefix = alias.prefix ?? marker.prefix
    return {
      record: effectivePrefix ? { ...alias, prefix: effectivePrefix } : alias,
      marker: state.marker
    }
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

  private async materializeOrReuseFlight(
    workspace: RemoteRuntimeWorkspace,
    input: BuildRequest,
    record: EnvironmentRecord,
    base: ResolvedRemoteBaseEnvironment,
    signal: AbortSignal
  ): Promise<{ activeRecord: EnvironmentRecord; reusedNotice?: string; usedLocalCache: boolean }> {
    if (await this.environmentReady(workspace, record, signal)) {
      return { activeRecord: record, usedLocalCache: false }
    }
    const reusable =
      !input.environment.startsWith('plugin:') &&
      input.packages.length > 0 &&
      record.envId !== input.supersetListedFor
        ? await findReusableRemoteSuperset(workspace, record, signal)
        : undefined
    if (reusable) {
      return {
        activeRecord: reusable,
        reusedNotice: formatSupersetReuseNotice(reusable.envId),
        usedLocalCache: false
      }
    }
    const usedLocalCache = await this.createEnvironment(workspace, record, base, signal)
    return { activeRecord: record, usedLocalCache }
  }

  private async createOrReuse(
    workspace: RemoteRuntimeWorkspace,
    input: BuildRequest,
    previous: EnvironmentRecord | undefined,
    base: ResolvedRemoteBaseEnvironment,
    signal: AbortSignal
  ): Promise<EnvRequestResult> {
    const record = requestedRecord(workspace, input, previous, base)
    let activeRecord = record
    let usedLocalCache = false
    let reusedNotice: string | undefined
    const buildKey = this.buildLockKey(workspace, record.envId)
    let buildDone = previous?.envId === record.envId
    while (!buildDone) {
      signal.throwIfAborted()
      const inFlight = this.activeBuilds.get(buildKey)
      if (inFlight) {
        await untilAbort(inFlight.promise, signal)
        if (inFlight.succeeded) {
          activeRecord = inFlight.reusedRecord ?? activeRecord
          reusedNotice = inFlight.reusedRecord
            ? formatSupersetReuseNotice(inFlight.reusedRecord.envId)
            : reusedNotice
          break
        }
        if (!inFlight.aborted && inFlight.error) throw new Error(inFlight.error)
        if (await this.environmentReady(workspace, record, signal)) break
        continue
      }
      // Register synchronously before any await so same-tick concurrent callers join this flight.
      let resolveBuild = (): void => undefined
      const activeBuild: ActiveRemoteBuild = {
        promise: new Promise<void>((r) => {
          resolveBuild = r
        })
      }
      this.activeBuilds.set(buildKey, activeBuild)
      try {
        const outcome = await this.materializeOrReuseFlight(workspace, input, record, base, signal)
        activeRecord = outcome.activeRecord
        reusedNotice = outcome.reusedNotice
        usedLocalCache = outcome.usedLocalCache
        if (outcome.reusedNotice) activeBuild.reusedRecord = outcome.activeRecord
        activeBuild.succeeded = true
        buildDone = true
      } catch (error) {
        if (signal.aborted) activeBuild.aborted = true
        else activeBuild.error = errorText(error)
        throw error
      } finally {
        if (this.activeBuilds.get(buildKey) === activeBuild) this.activeBuilds.delete(buildKey)
        resolveBuild()
      }
    }
    signal.throwIfAborted()
    await writeEnvironmentAliases(workspace, input.environment, activeRecord, signal)
    const notice = reusedNotice ?? (usedLocalCache ? 'Used the local cache' : undefined)
    const sourcePackages = activeRecord.sourcePackages?.length
      ? activeRecord.sourcePackages.map((pkg) => ({
          name: pkg.name,
          source: pkg.source,
          ref: pkg.ref,
          ...(pkg.sha256 ? { sha256: pkg.sha256 } : {})
        }))
      : undefined
    return {
      ref: activeRecord.ref,
      envId: activeRecord.envId,
      name: activeRecord.name,
      added: reusedNotice ? [...input.packages] : activeRecord.added,
      ...(notice ? { notice } : {}),
      ...(sourcePackages ? { sourcePackages } : {})
    }
  }

  /** Conda build that moves `r-*` specs conda lacks to CRAN source installs (see cran-fallback.ts). */
  private async createOrReuseWithCranFallback(
    workspace: RemoteRuntimeWorkspace,
    input: BuildRequest,
    previous: EnvironmentRecord | undefined,
    base: ResolvedRemoteBaseEnvironment,
    signal: AbortSignal
  ): Promise<EnvRequestResult> {
    const outcome = await buildWithCranFallback({
      requestedPackages: input.packages,
      basePackages: base.packages,
      ...(base.sourcePackages ? { baseSourcePackages: base.sourcePackages } : {}),
      transport: remoteCranFallbackTransport(workspace),
      signal,
      missingSpecsOf: missingCondaSpecsOf,
      build: (attempt) =>
        this.createOrReuse(
          workspace,
          { ...input, packages: attempt.packages },
          previous,
          { ...base, sourcePackages: attempt.sourcePackages },
          signal
        ),
      confirmExtraSource: (extra) =>
        untilAbort(
          this.options.confirm({
            runtimeSessionId: input.runtimeSessionId,
            packages: extra.map((entry) => `${entry.name}=${entry.version}`),
            reason: input.reason,
            environment: input.environment,
            question: cranExtraSourceQuestion(extra)
          }),
          signal
        )
    })
    if (outcome.kind === 'declined') return { declined: true }
    const { result, fallback } = outcome
    if (!fallback || !('ref' in result)) return result
    const notice = formatCranFallbackNotice(fallback)
    return {
      ...result,
      added: [...input.packages],
      notice: result.notice ? `${result.notice}. ${notice}` : notice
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
    if (stored && sameEnvironmentMetadata(stored, record)) return true
    if (workspace.sharedEnvRoots?.length) {
      const sharedHit = await probeEnvironmentMarkerInRoots(
        workspace,
        workspace.sharedEnvRoots,
        record.envId,
        signal
      )
      const parsedShared = sharedHit ? parsedRecord(sharedHit.marker) : undefined
      if (parsedShared && sameEnvironmentMetadata(parsedShared, record)) return true
    }
    return false
  }

  private async createEnvironment(
    workspace: RemoteRuntimeWorkspace,
    record: EnvironmentRecord,
    base: ResolvedRemoteBaseEnvironment,
    signal: AbortSignal
  ): Promise<boolean> {
    return materializeRemoteEnvironment({
      workspace,
      record,
      base,
      micromambaBinary: this.micromambaPath(workspace),
      signal,
      ...(this.options.agentDir ? { agentDir: this.options.agentDir } : {}),
      ...(this.options.uvManifestPath ? { uvManifestPath: this.options.uvManifestPath } : {}),
      ...(this.options.uvFetch ? { uvFetch: this.options.uvFetch } : {}),
      ...(this.options.installMicromamba
        ? { installMicromamba: this.options.installMicromamba }
        : {}),
      ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
      ...(this.options.maxOutputBytes !== undefined
        ? { maxOutputBytes: this.options.maxOutputBytes }
        : {}),
      ...(this.options.writeProbeFailure
        ? { writeProbeFailure: this.options.writeProbeFailure }
        : {})
    })
  }

  private projectLockKey(workspace: RemoteRuntimeWorkspace, ref: string): string {
    return `${workspace.hostId ?? ''}\0${workspace.projectRoot}\0${ref}`
  }

  private buildLockKey(workspace: RemoteRuntimeWorkspace, envId: string): string {
    return `${workspace.hostId ?? ''}\0${workspace.runtimeRoot}\0${envId}`
  }

  private withLock<T>(key: string, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    return this.locks.run(key, signal, operation)
  }
}
