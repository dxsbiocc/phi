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
import { broadcastEnvSetupState } from '../envs/env-setup-events'
import { installRemoteMicromambaForHost } from '../remote-micromamba-settings'
import { remoteMicromambaPath } from '../../../shared/remoteMicromambaTypes'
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
import { materializeRemoteCondaEnvironment } from './conda-environment'
import {
  aliasPath,
  bindSessionPayload,
  buildExpectedRecord,
  digest,
  errorText,
  handleFromRecord,
  inferRemoteRuntimeKind,
  json,
  notReady,
  optionalRequestId,
  optionalText,
  parsedRecord,
  recordDigest,
  requireRecord,
  requireText,
  resolveRemoteEnvPythonPath,
  safeId,
  sameEnvironmentMetadata,
  storedRecordAsBase,
  type EnvironmentRecord
} from './environment-record'
import { materializeRemoteUvEnvironment } from './uv-environment'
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
import { findReusableRemoteSuperset, formatSupersetReuseNotice } from './superset-reuse'

import { shellQuote } from '../wrappers/remote-ssh-session'
const DEFAULT_TIMEOUT_MS = 10 * 60_000
const DEFAULT_OUTPUT_BYTES = 1024 * 1024
const WRITE_PROBE_TIMEOUT_MS = 10_000
const WRITE_PROBE_OUTPUT_BYTES = 32 * 1024
const CLEANUP_TIMEOUT_MS = 10_000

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
          ? await storedRecordAsBase(target, previous, signal)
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
          const activeBase =
            current && !input.environment.startsWith('plugin:')
              ? await storedRecordAsBase(target, current, signal)
              : base
          return this.createOrReuse(target, input, current, activeBase, signal)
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
    const prefixPath = posix.join(workspace.runtimeRoot, 'envs', record.envId)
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
    const baseUvLockSha =
      base.backend === 'uv' ? (base.uvLockSha256 ?? digest(base.uvLockText ?? '')) : undefined
    const previousUvAdded =
      base.backend === 'uv' &&
      previous?.backend === 'uv' &&
      input.packages.length > 0 &&
      !input.environment.startsWith('plugin:') &&
      previous.uvLockSha256 === baseUvLockSha
        ? previous.added
        : []
    const record = buildExpectedRecord(workspace, input, base, previousUvAdded)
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
          if (inFlight.reusedRecord) {
            activeRecord = inFlight.reusedRecord
            reusedNotice = formatSupersetReuseNotice(activeRecord.envId)
          }
          buildDone = true
          break
        }
        if (!inFlight.aborted && inFlight.error) throw new Error(inFlight.error)
        if (await this.environmentReady(workspace, record, signal)) { buildDone = true; break }
        continue
      }
      // Register synchronously before any await so same-tick concurrent callers join this flight.
      let resolveBuild = (): void => undefined
      const activeBuild: ActiveRemoteBuild = { promise: new Promise<void>((r) => { resolveBuild = r }) }
      this.activeBuilds.set(buildKey, activeBuild)
      try {
        if (!(await this.environmentReady(workspace, record, signal))) {
          const reusable =
            !input.environment.startsWith('plugin:') && input.packages.length > 0
              ? await findReusableRemoteSuperset(workspace, record, signal)
              : undefined
          if (reusable) {
            activeRecord = reusable
            activeBuild.reusedRecord = reusable
            reusedNotice = formatSupersetReuseNotice(reusable.envId)
          } else {
            usedLocalCache = await this.createEnvironment(workspace, record, base, signal)
          }
        }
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
    await this.writeAliases(workspace, input.environment, activeRecord, signal)
    const notice = reusedNotice ?? (usedLocalCache ? 'Used the local cache' : undefined)
    return {
      ref: activeRecord.ref,
      envId: activeRecord.envId,
      name: activeRecord.name,
      added: reusedNotice ? [...input.packages] : activeRecord.added,
      ...(notice ? { notice } : {})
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
    return Boolean(stored && sameEnvironmentMetadata(stored, record))
  }

  private async createEnvironment(
    workspace: RemoteRuntimeWorkspace,
    record: EnvironmentRecord,
    base: ResolvedRemoteBaseEnvironment,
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
    if (record.backend === 'uv') {
      if (!base.uvLockText) {
        throw new Error(`Missing uv.lock payload for remote uv environment ${envName}`)
      }
      let prefixTouched = false
      try {
        await materializeRemoteUvEnvironment(workspace, {
          envId: record.envId,
          envName,
          prefix: record.prefix,
          uvLockText: base.uvLockText,
          ...(base.pyprojectText !== undefined ? { pyprojectText: base.pyprojectText } : {}),
          ...(record.pythonVersion ? { pythonVersion: record.pythonVersion } : {}),
          addedPackages: record.added,
          signal,
          timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES,
          toolchain: {
            ...(this.options.agentDir ? { agentDir: this.options.agentDir } : {}),
            ...(this.options.uvManifestPath ? { manifestPath: this.options.uvManifestPath } : {}),
            ...(this.options.uvFetch ? { fetch: this.options.uvFetch } : {})
          },
          onProgress: (percent, message) => publish('preparing', percent, message),
          onCommandFailure: (res) => this.throwDiagnosedFailure(workspace, res, signal)
        })
        prefixTouched = true
        signal.throwIfAborted()
        await publishEnvironmentMarker(workspace, record.envId, json(record), signal)
        publish('done', 100, `Remote environment ${envName} is ready`)
        return false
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
    const binary = this.micromambaPath(workspace)
    let prefixTouched = false
    try {
      const usedLocalCache = await materializeRemoteCondaEnvironment(workspace, {
        binary,
        record,
        envName,
        signal,
        timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: this.options.maxOutputBytes ?? DEFAULT_OUTPUT_BYTES,
        ...(workspace.hostProfileId
          ? {
              ensureMicromamba: async () => {
                const install = this.options.installMicromamba ?? installRemoteMicromambaForHost
                const deps = this.options.agentDir ? { agentDir: this.options.agentDir } : {}
                const onProgress = (event: { message: string }): void => {
                  publish('preparing', 6, event.message)
                }
                let installed = await install(
                  workspace.hostProfileId!,
                  {
                    runtimeRoot: workspace.runtimeRoot,
                    onProgress
                  },
                  deps
                )
                if (
                  installed.status === 'needs-confirmation' &&
                  installed.warningCodes.length > 0 &&
                  !installed.warningCodes.includes('noexec')
                ) {
                  // The user already confirmed building the remote environment on this host;
                  // auto-confirm non-noexec runtime-root warnings (e.g. NFS/quota notices).
                  installed = await install(
                    workspace.hostProfileId!,
                    {
                      runtimeRoot: workspace.runtimeRoot,
                      confirmedWarnings: installed.warningCodes,
                      onProgress
                    },
                    deps
                  )
                }
                if (
                  (installed.status === 'installed' ||
                    installed.status === 'already-installed') &&
                  installed.installPath
                ) {
                  return installed.installPath
                }
                throw new Error(installed.message || `micromamba installation status: ${installed.status}`)
              }
            }
          : {}),
        onProgress: (percent, message) => publish('preparing', percent, message),
        onPrefixTouched: () => {
          prefixTouched = true
        },
        cleanupFailedPrefix: () => this.cleanupFailedPrefix(workspace, record),
        onCommandFailure: (res) => this.throwDiagnosedFailure(workspace, res, signal)
      })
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
      await workspace.execWithInput(`rm -rf -- ${shellQuote(targetPrefix)}\n`, {
        timeoutMs: CLEANUP_TIMEOUT_MS,
        maxOutputBytes: WRITE_PROBE_OUTPUT_BYTES
      })
    } catch {
      // Best-effort cleanup of an unmarked partial prefix.
    }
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
