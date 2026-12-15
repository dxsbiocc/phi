import {
  environmentVariables,
  getRuntimeRoot,
  wslRequiredMessage,
  type EnvHandle,
  type PhiPlatform,
  type WslProbe
} from '../envs'
import { probeManagedWsl } from '../envs/wsl'
import {
  buildWslRemediationGuidance,
  formatEnvironmentGuidanceText,
  type EnvironmentIssueGuidance
} from '../environment/diagnose'
import { classifyRuntimeFailure } from '../environment/failure-classifier'
import { listAvailableRemoteHostProfiles, type RemoteHostProfile } from '../remote-hosts'
import { applyOverrides } from '../envs/project-environments'
import { tryEstimateBuild, type BuildEstimate } from '../envs/estimate'
import type { EnvironmentBuilds } from './environment-builds'
import {
  EnvironmentNotReadyError,
  describeEnvironment,
  readyEnvironment,
  type EnvironmentDescriptor
} from './environment-refs'

import { errorMessage } from '../../../shared/errorCodes'

export interface ConfirmBuildRequest {
  runtimeSessionId: string
  ref: string
  skill?: string
  agent?: string
  /** A wrapper run (Nextflow environment), named in the build prompt. */
  wrapper?: string
  estimate: BuildEstimate
  signal?: AbortSignal
}

export type EnvironmentReady =
  | { status: 'ready'; handle: EnvHandle }
  | {
      status: 'notReady'
      ref: string
      envId: string
      message: string
      guidance?: EnvironmentIssueGuidance
    }
  | { status: 'aborted'; envId: string }

export type BoundSession =
  | {
      ref: string
      envId: string
      variables: Record<string, string>
      /** Present only when an override was ignored. */
      warnings?: string[]
    }
  | { notReady: { ref: string; envId: string; message: string } }

export function wslShellBindingError(ref: string): Error {
  return new Error(
    `Environment ${ref} uses WSL2. Run it from a managed Notebook, Wrapper, or script tool. The Windows agent shell cannot be bound to it.`
  )
}

/**
 * The not-ready path shared by skill runs and specialist binding: join a build
 * that is already running, otherwise ask, then build. Declining, failing, or
 * aborting never falls back to the host. Aborting does not cancel the build.
 */
export async function ensureEnvironmentReady(input: {
  root: string
  descriptor: EnvironmentDescriptor
  ref: string
  requester: { skill?: string; agent?: string; wrapper?: string }
  runtimeSessionId?: string
  builds?: EnvironmentBuilds
  confirmBuild?: (request: ConfirmBuildRequest) => Promise<boolean>
  probeWsl?: (root: string) => Promise<WslProbe>
  signal: AbortSignal
}): Promise<EnvironmentReady> {
  let missing: EnvironmentNotReadyError | undefined
  try {
    return { status: 'ready', handle: readyEnvironment(input.root, input.descriptor) }
  } catch (error) {
    if (!(error instanceof EnvironmentNotReadyError)) throw error
    missing = error
  }
  if (input.signal.aborted) return { status: 'aborted', envId: missing.envId }
  if (input.descriptor.runtime === 'wsl2' && (input.probeWsl || process.platform === 'win32')) {
    const probe = await (input.probeWsl ?? probeManagedWsl)(input.root)
    if (probe.status !== 'ready' && probe.status !== 'unsupported') {
      const guidance = buildWslRemediationGuidance({
        probe,
        ref: missing.ref,
        remoteHosts: listAvailableRemoteHostProfiles()
      })
      return {
        status: 'notReady',
        ref: missing.ref,
        envId: missing.envId,
        message: guidance ? formatEnvironmentGuidanceText(guidance) : wslRequiredMessage(probe),
        ...(guidance ? { guidance } : {})
      }
    }
  }
  const join = isBuilding(input.builds, missing.envId)
  if (!canPrepareEnvironment(join, input.runtimeSessionId, input.builds, input.confirmBuild)) {
    return {
      status: 'notReady',
      ref: missing.ref,
      envId: missing.envId,
      message: `environment ${missing.ref} is not ready; the user must build it first`
    }
  }
  const builds = input.builds
  if (!builds) {
    return {
      status: 'notReady',
      ref: missing.ref,
      envId: missing.envId,
      message: `environment ${missing.ref} is not ready; the user must build it first`
    }
  }
  try {
    if (!join && !(await confirmEnvironmentPreparation(input, missing.ref, missing.envId))) {
      return {
        status: 'notReady',
        ref: missing.ref,
        envId: missing.envId,
        message: `environment ${missing.ref} is not built; the user declined to build it now`
      }
    }
    const requestedBy: { skill?: string; agent?: string; wrapper?: string } = {}
    if (input.requester.skill) requestedBy.skill = input.requester.skill
    if (input.requester.agent) requestedBy.agent = input.requester.agent
    if (input.requester.wrapper) requestedBy.wrapper = input.requester.wrapper
    const handle = await untilAbort(
      builds.start(input.descriptor, {
        ref: missing.ref,
        ...(Object.keys(requestedBy).length > 0 ? { requestedBy } : {})
      }),
      input.signal
    )
    return { status: 'ready', handle }
  } catch (waitError) {
    if (input.signal.aborted || isAbortError(waitError)) {
      return { status: 'aborted', envId: missing.envId }
    }
    const reason = failureReason(builds, missing.envId, waitError)
    const guidance = classifyRuntimeFailure({
      errorText: reason,
      ref: missing.ref,
      platform: process.platform,
      remoteHosts: safeRemoteHosts()
    })
    return {
      status: 'notReady',
      ref: missing.ref,
      envId: missing.envId,
      message: guidance
        ? formatEnvironmentGuidanceText(guidance)
        : `environment ${missing.ref} is not ready; ${reason}`,
      ...(guidance ? { guidance } : {})
    }
  }
}

function safeRemoteHosts(): RemoteHostProfile[] {
  try {
    return listAvailableRemoteHostProfiles()
  } catch {
    return []
  }
}

/**
 * In-flight environment build confirmations keyed by `${runtimeSessionId}\0${envId}`.
 * Parallel tool calls (e.g. concurrent `skill_run` invocations) needing the same unbuilt
 * environment share a single user prompt instead of emitting duplicate dialogs that deadlock.
 * The shared AbortController only aborts when every attached waiter has aborted.
 */
interface InFlightConfirmation {
  readonly promise: Promise<boolean>
  readonly controller: AbortController
  activeWaiters: number
}

const inFlightConfirmations = new Map<string, InFlightConfirmation>()

function confirmEnvironmentPreparation(
  input: Parameters<typeof ensureEnvironmentReady>[0],
  ref: string,
  envId: string
): Promise<boolean> | boolean {
  const { root, descriptor, requester, runtimeSessionId, confirmBuild, signal } = input
  if (!runtimeSessionId || !confirmBuild) return true
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Environment confirmation aborted')
    )
  }
  const dedupeKey = `${runtimeSessionId}\0${envId}`
  let entry = inFlightConfirmations.get(dedupeKey)
  if (!entry) {
    const controller = new AbortController()
    const estimate = tryEstimateBuild(root, descriptor.lockText, descriptor.runtime)
    const created: InFlightConfirmation = {
      controller,
      activeWaiters: 0,
      promise: Promise.resolve(
        confirmBuild({ ...requester, runtimeSessionId, ref, estimate, signal: controller.signal })
      ).finally(() => {
        if (inFlightConfirmations.get(dedupeKey) === created) {
          inFlightConfirmations.delete(dedupeKey)
        }
      })
    }
    inFlightConfirmations.set(dedupeKey, created)
    entry = created
  }
  entry.activeWaiters += 1
  let detached = false
  const detachWaiter = (aborted: boolean): void => {
    if (detached) return
    detached = true
    entry.activeWaiters = Math.max(0, entry.activeWaiters - 1)
    if (aborted && entry.activeWaiters === 0 && !entry.controller.signal.aborted) {
      entry.controller.abort(signal?.reason)
    }
  }
  const onAbort = (): void => detachWaiter(true)
  signal?.addEventListener('abort', onAbort, { once: true })
  return untilAbort(entry.promise, signal).finally(() => {
    signal?.removeEventListener('abort', onAbort)
    detachWaiter(false)
  })
}

/**
 * Host handler for `environments.bindSession`.
 * No skill context: `./environment.yml` is an error.
 */
export async function bindAgentSession(
  params: unknown,
  deps: {
    root?: string
    builds?: EnvironmentBuilds
    confirmBuild?: (request: ConfirmBuildRequest) => Promise<boolean>
    environmentsDir?: string
    agentDir?: string
    platform?: PhiPlatform
    signal?: AbortSignal
  } = {}
): Promise<BoundSession> {
  deps.signal?.throwIfAborted()
  const record = requireRecord(params)
  const runtimeSessionId = requireString(record, 'runtimeSessionId')
  const ref = requireString(record, 'ref')
  const agent = requireString(record, 'agent')
  const pluginId = optionalString(record, 'pluginId')
  const cwd = requireString(record, 'cwd')
  const applied = applyOverrides(ref, cwd)
  const root = deps.root ?? getRuntimeRoot()
  const descriptor = describeEnvironment(applied.ref, {
    projectDir: cwd,
    ...(pluginId ? { pluginId } : {}),
    ...(deps.agentDir ? { agentDir: deps.agentDir } : {}),
    ...(deps.environmentsDir ? { environmentsDir: deps.environmentsDir } : {}),
    ...(deps.platform ? { platform: deps.platform } : {})
  })
  if (descriptor.runtime === 'wsl2') throw wslShellBindingError(descriptor.ref)
  const outcome = await ensureEnvironmentReady({
    root,
    descriptor,
    ref: applied.ref,
    requester: { agent },
    runtimeSessionId,
    ...(deps.builds ? { builds: deps.builds } : {}),
    ...(deps.confirmBuild ? { confirmBuild: deps.confirmBuild } : {}),
    signal: deps.signal ?? new AbortController().signal
  })
  if (outcome.status === 'aborted') {
    throw new Error(`environment ${descriptor.ref} is not ready; aborted`)
  }
  if (outcome.status === 'notReady') {
    return {
      notReady: { ref: outcome.ref, envId: outcome.envId, message: outcome.message }
    }
  }
  return {
    ref: descriptor.ref,
    envId: outcome.handle.envId,
    variables: environmentVariables(outcome.handle),
    ...(applied.warnings.length > 0 ? { warnings: applied.warnings } : {})
  }
}

export function canPrepareEnvironment(
  joining: boolean,
  runtimeSessionId: string | undefined,
  builds: EnvironmentBuilds | undefined,
  confirmBuild: unknown
): boolean {
  if (!joining && (!runtimeSessionId || !confirmBuild || !builds)) return false
  if (!builds) return false
  return true
}

export function isBuilding(builds: EnvironmentBuilds | undefined, envId: string): boolean {
  return builds?.list().some((item) => item.envId === envId && item.state === 'building') ?? false
}

function failureReason(builds: EnvironmentBuilds, envId: string, error: unknown): string {
  const entry = builds.list().find((item) => item.envId === envId)
  if (entry?.state === 'cancelled' || entry?.state === 'failed') {
    return entry.error ?? (entry.state === 'cancelled' ? 'build cancelled' : 'build failed')
  }
  return errorMessage(error)
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(abortError())
        else resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(abortError())
        else reject(error)
      }
    )
  })
}

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected an object')
  }
  return value as Record<string, unknown>
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${key} is required`)
  return value
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${key} must be a string`)
  return value || undefined
}
