import { createHash } from 'node:crypto'
import { posix } from 'node:path'

import {
  environmentRequestQuestion,
  type EnvironmentRequestConfirm,
  type EnvRequestResult
} from '../content/env-request'
import type { EnvBuildRpcResult } from '../content/env-build-tool'
import { resolveEnvRequestChannels } from '../envs'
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
  type RemoteBaseEnvironmentPlatform
} from './base-environment'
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

import { errorMessage } from '../../../shared/errorCodes'
const DEFAULT_TIMEOUT_MS = 10 * 60_000
const DEFAULT_OUTPUT_BYTES = 1024 * 1024
const WRITE_PROBE_TIMEOUT_MS = 10_000
const WRITE_PROBE_OUTPUT_BYTES = 32 * 1024
const SETTINGS_GUIDANCE =
  'Open Settings → Remote Hosts and select “Install micromamba”, or check the micromamba path and restore Phi-managed defaults before retrying. Phi did not fall back to creating the environment locally.'

interface EnvironmentRecord extends RemoteEnvironmentHandle {
  baseRef: string
  added: string[]
}

export interface RemoteEnvironmentServiceOptions {
  openWorkspace: OpenRemoteRuntimeWorkspace
  micromambaVersion: string
  confirm: (request: EnvironmentRequestConfirm) => Promise<boolean>
  resolveBasePackages?: (ref: string, pluginId?: string) => Promise<readonly string[]>
  resolveBaseEnvironment?: (
    ref: string,
    pluginId: string | undefined,
    platform: RemoteBaseEnvironmentPlatform
  ) => Promise<{ packages: readonly string[]; channels: readonly string[] }>
  timeoutMs?: number
  maxOutputBytes?: number
  writeProbeFailure?: RemoteWriteProbeFailure
}

export class RemoteEnvironmentService {
  private readonly runs = new Map<string, AbortController>()
  private readonly cancelled = new Set<string>()
  private readonly locks = new Map<string, Promise<void>>()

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
        `${target.projectRoot}\0${input.environment}`,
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
      const previous = await this.storedEnvironment(ref, target, signal)
      if (previous && !ref.startsWith('plugin:')) {
        return {
          status: 'ready',
          ref,
          envId: previous.envId,
          runtime: 'native',
          message: `远程环境 ${ref} 已就绪（${previous.envId}）。`
        }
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
      if (
        previous &&
        sameStringArray(previous.packages, uniquePackages(base.packages)) &&
        sameStringArray(previous.channels, expectedChannels)
      ) {
        return {
          status: 'ready',
          ref,
          envId: previous.envId,
          runtime: 'native',
          message: `远程环境 ${ref} 已就绪（${previous.envId}）。`
        }
      }
      const confirmed = await untilAbort(
        this.options.confirm({
          runtimeSessionId,
          packages: [...base.packages],
          reason,
          environment: ref,
          question: `Prepare managed environment ${ref} on the remote host? (${reason})`
        }),
        signal
      )
      if (!confirmed) {
        return {
          status: 'aborted',
          ref,
          runtime: 'native',
          message: `用户取消了远程环境 ${ref} 的构建。`
        }
      }
      const outcome = await this.withLock(`${target.projectRoot}\0${ref}`, signal, async () => {
        const current = await this.storedEnvironment(ref, target, signal)
        if (current && !ref.startsWith('plugin:')) {
          return {
            ref: current.ref,
            envId: current.envId,
            name: current.name,
            added: current.added
          }
        }
        return this.createOrReuse(target, buildInput, current, base, signal)
      })
      if ('error' in outcome && outcome.error) {
        return { status: 'notReady', ref, runtime: 'native', message: outcome.error }
      }
      if ('declined' in outcome && outcome.declined) {
        return {
          status: 'aborted',
          ref,
          runtime: 'native',
          message: `用户取消了远程环境 ${ref} 的构建。`
        }
      }
      const envId = 'envId' in outcome ? outcome.envId : undefined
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

  async bindSession(params: unknown): Promise<Record<string, unknown>> {
    const record = requireRecord(params)
    const runtimeSessionId = requireText(record, 'runtimeSessionId')
    const ref = requireText(record, 'ref')
    const workspace = await this.options.openWorkspace(runtimeSessionId)
    try {
      const handle = await this.resolveInWorkspace(ref, workspace)
      if (!handle) return { notReady: notReady(ref) }
      return { ...handle, variables: remoteEnvironmentVariables(handle.prefix) }
    } finally {
      await workspace.close?.().catch(() => undefined)
    }
  }

  async resolveInWorkspace(
    ref: string,
    workspace: RemoteRuntimeWorkspace
  ): Promise<RemoteEnvironmentHandle | undefined> {
    const alias = await this.storedEnvironment(ref, workspace)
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
    const lockSha256 = digest(
      JSON.stringify({ packages: [...record.packages].sort(), channels: record.channels })
    )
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
    base: { packages: readonly string[]; channels: readonly string[] },
    signal: AbortSignal
  ): Promise<EnvRequestResult> {
    const packages = uniquePackages([...base.packages, ...input.packages])
    const platformOs = workspace.runtimeHost.capabilities().platform.os.toLowerCase()
    const channels = resolveEnvRequestChannels(base.channels, {
      includeBioconda: platformOs !== 'win32' && platformOs !== 'windows',
      fallbackDefault: ['conda-forge']
    })
    const record = environmentRecord(workspace, input, packages, channels)
    let usedLocalCache = false
    await this.withLock(`${workspace.runtimeRoot}\0${record.envId}`, signal, async () => {
      const previousReady = previous?.envId === record.envId
      if (!previousReady && !(await this.environmentReady(workspace, record, signal))) {
        usedLocalCache = await this.createEnvironment(workspace, record, signal)
      }
    })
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
  ): Promise<{ packages: readonly string[]; channels: readonly string[] }> {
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
      sameStringArray(stored.channels, record.channels)
    )
  }

  private async createEnvironment(
    workspace: RemoteRuntimeWorkspace,
    record: EnvironmentRecord,
    signal: AbortSignal
  ): Promise<boolean> {
    const binary = this.micromambaPath(workspace)
    if (
      !workspace.micromambaPath &&
      !(await isFile(workspace, posix.relative(workspace.runtimeRoot, binary)))
    ) {
      throw new Error(
        `No usable micromamba was found in the server runtime root. ${SETTINGS_GUIDANCE}`
      )
    }
    const args = createArguments(record)
    const result = await this.runCreate(workspace, binary, args, signal)
    const usedLocalCache = await this.resolveCreateResult(
      workspace,
      binary,
      createArguments(record, true),
      result,
      signal
    )
    signal.throwIfAborted()
    await publishEnvironmentMarker(workspace, record.envId, json(record), signal)
    return usedLocalCache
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
    signal: AbortSignal
  ): Promise<boolean> {
    throwForTermination(result)
    if (result.code === 0) return false
    if (isCondaConnectivityFailure(result)) {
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

function environmentRecord(
  workspace: RemoteRuntimeWorkspace,
  input: ValidRemoteEnvironmentRequest,
  packages: string[],
  channels: string[]
): EnvironmentRecord {
  const envId = digest(
    JSON.stringify({
      packages: [...packages].sort(),
      channels
    })
  )
  const name = `remote-${envId.slice(0, 16)}`
  return {
    baseRef: input.environment,
    ref: `project:${name}`,
    envId,
    name,
    prefix: posix.join(workspace.runtimeRoot, 'envs', envId),
    packages,
    channels,
    added: [...input.packages]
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
