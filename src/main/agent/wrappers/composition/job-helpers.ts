import { errorMessage } from '../../../../shared/errorCodes'
import type { WrapperManifestEngineProfile } from '../../../../shared/wrapperManifestTypes'
import type {
  RemoteContainerRuntime,
  RemoteHpcSettings
} from '../../../../shared/wrapperRemoteTypes'
import { resolveRemoteHpcToolPaths } from '../../remote-tool-resolution'
import { KernelClientError } from '../../engine/kernel-client'
import { abortErrorFromSignal } from '../../host-requests/missing-tool-prompt'
import type { Project } from '../../projects'
import { resolveCompositionInputParams } from '../path-mapping'
import type { ResolvedRemoteTarget } from '../remote-connection-resolver'
import { chooseWrapperTarget, type WrapperTargetDoctorSnapshot } from '../target-policy'
import type { WrapperExecutor, WrapperInputResolution } from '../types'
import { wrapperRunDefaults, type WrapperCompositionEntry } from './discovery'
import {
  WRAPPER_EXECUTION_PROFILES,
  type WrapperExecutionProfile,
  type WrapperProcess
} from './executor'
import type { WrapperJobControl } from './job-types'
import type { NextflowLaunch } from './nextflow-launch'
import type { StartRemoteOptions } from './remote-job'
import { researchQcLaunchBlock } from './research-qc'
import type * as sharedAssets from './shared-assets'
import { validateWrapperParams } from './validate'
import type { captureLocalRuntimeProvenance } from '../runtime-provenance'

/** The head process as a Slurm job is `slurm-controller`; on the login node it is `slurm` or `remote-background`. */
export function remoteExecutorName(hpc: RemoteHpcSettings | undefined): WrapperExecutor {
  if (hpc?.controller === 'sbatch') return 'slurm-controller'
  return hpc?.scheduler === 'slurm' ? 'slurm' : 'remote-background'
}

export function compositionProfiles(
  remote: boolean,
  hpc?: RemoteHpcSettings
): WrapperManifestEngineProfile[] {
  return WRAPPER_EXECUTION_PROFILES.map((runtime) => ({
    id: runtime,
    executor: remote ? 'remote' : 'local',
    ...(remote
      ? {
          scheduler: hpc?.scheduler === 'slurm' ? ('slurm' as const) : ('none' as const),
          controller:
            hpc?.controller === 'sbatch' ? ('sbatch' as const) : ('detached_ssh' as const),
          containerRuntime: runtime
        }
      : {})
  }))
}

export function requireLaunch(launch: NextflowLaunch | undefined): NextflowLaunch {
  if (!launch) throw new Error('Nextflow was not resolved for a local run')
  return launch
}

class WrapperEnvironmentBlockedError extends Error {}

export function checkedRemoteDoctor(
  value: WrapperTargetDoctorSnapshot | { blocked: string }
): WrapperTargetDoctorSnapshot {
  if ('blocked' in value) throw new WrapperEnvironmentBlockedError(value.blocked)
  return value
}

export function remoteEnvironmentCheckError(error: unknown): string {
  return error instanceof WrapperEnvironmentBlockedError
    ? error.message
    : `远程环境检查失败：${errorMessage(error)}`
}

export function assertJobControlActive(control?: WrapperJobControl): void {
  control?.signal?.throwIfAborted()
  control?.assertCurrent?.()
}

export function jobEnvironmentCheckScope(
  originSessionId?: string,
  control?: WrapperJobControl
): { runtimeSessionId?: string; signal?: AbortSignal } {
  return {
    ...(originSessionId ? { runtimeSessionId: originSessionId } : {}),
    ...(control?.signal ? { signal: control.signal } : {})
  }
}

type ProjectWrapperTargetInput = {
  project: Project
  resolved?: ResolvedRemoteTarget
  explicitTarget?: 'local' | 'remote'
  profile: WrapperExecutionProfile
  profileExplicit?: boolean
  remote: boolean
  envCheckScope: { runtimeSessionId?: string; signal?: AbortSignal }
  control?: WrapperJobControl
  checkRemoteEnvironment?: (request: {
    project: Project
    resolved: ResolvedRemoteTarget
    profile: WrapperExecutionProfile
    profileExplicit?: boolean
    runtimeSessionId?: string
    signal?: AbortSignal
  }) => Promise<WrapperTargetDoctorSnapshot | { blocked: string }>
}

function buildProjectPolicyInput(
  input: ProjectWrapperTargetInput
): Parameters<typeof chooseWrapperTarget>[0] {
  const { project, resolved, profile, remote } = input
  const hostProfileId = !resolved
    ? undefined
    : project.location.kind === 'ssh'
      ? project.location.hostProfileId
      : project.remoteConnections?.find((c) => c.id === resolved.connectionId)?.hostProfileId
  const remoteCandidate =
    resolved && hostProfileId
      ? {
          hostProfileId,
          hostAlias: resolved.target.connection.host,
          connectionId: resolved.connectionId,
          workspaceRoot: resolved.target.workspaceRoot,
          hpc: {
            ...resolved.target.hpc,
            scheduler: resolved.target.hpc?.scheduler ?? 'local',
            runtime: profile
          }
        }
      : undefined
  return {
    projectLocation: project.location,
    explicitTarget: input.explicitTarget,
    selectedProfileId: profile,
    resourceClass: 'standard' as const,
    profiles: compositionProfiles(remote, resolved?.target.hpc),
    remote: remoteCandidate
  }
}

function collectDoctorWarnings(doctor: WrapperTargetDoctorSnapshot | undefined): string[] {
  const tracked = new Set(['nextflow', 'java', 'runtime', 'login_controller'])
  return (
    doctor?.report.checks
      .filter((check) => check.status === 'warning' && tracked.has(check.id))
      .map((check) => `${check.message}${check.suggestion ? `；${check.suggestion}` : ''}`) ?? []
  )
}

export async function evaluateProjectWrapperTarget(
  input: ProjectWrapperTargetInput
): Promise<
  { ok: true; environmentWarnings: string[]; targetReason: string } | { ok: false; error: string }
> {
  const policyInput = buildProjectPolicyInput(input)
  const preliminary = chooseWrapperTarget(policyInput)
  if (preliminary.kind === 'blocked' && preliminary.code !== 'doctor_unavailable') {
    return { ok: false, error: preliminary.reason }
  }
  let doctor: WrapperTargetDoctorSnapshot | undefined
  if (input.resolved && input.checkRemoteEnvironment) {
    try {
      doctor = checkedRemoteDoctor(
        await input.checkRemoteEnvironment({
          project: input.project,
          resolved: input.resolved,
          profile: input.profile,
          ...(input.profileExplicit !== undefined
            ? { profileExplicit: input.profileExplicit }
            : {}),
          ...input.envCheckScope
        })
      )
    } catch (error) {
      input.control?.signal?.throwIfAborted()
      return { ok: false, error: remoteEnvironmentCheckError(error) }
    }
    assertJobControlActive(input.control)
  }
  const decision = chooseWrapperTarget({ ...policyInput, doctor })
  if (decision.kind === 'blocked') return { ok: false, error: decision.reason }
  if ((decision.target === 'remote') !== input.remote) {
    return { ok: false, error: 'Wrapper 执行目标与项目策略不一致，已停止提交。' }
  }
  return {
    ok: true,
    environmentWarnings: collectDoctorWarnings(doctor),
    targetReason: decision.reason
  }
}

export function remoteRunMeta(resolved: ResolvedRemoteTarget | undefined): {
  remote?: {
    host: string
    workspaceRoot: string
    executor: WrapperExecutor
    connectionId: string
    projectId: string
    hostProfileId: string
  }
} {
  if (!resolved) return {}
  return {
    remote: {
      host: resolved.target.connection.host,
      workspaceRoot: resolved.target.workspaceRoot,
      executor: remoteExecutorName(resolved.target.hpc),
      connectionId: resolved.connectionId,
      projectId: resolved.projectId,
      hostProfileId: resolved.hostProfileId
    }
  }
}

export const DEFAULT_MACHINE_PHASE_TIMEOUTS = {
  precheckMs: 60_000,
  provenanceMs: 15_000,
  submitMs: 60_000
} as const

export interface WrapperMachinePhaseTimeouts {
  precheckMs?: number
  provenanceMs?: number
  submitMs?: number
}

export type ResolvedWrapperMachinePhaseTimeouts = Required<WrapperMachinePhaseTimeouts>

export type StartRemoteCompositionFn = (
  options: StartRemoteOptions & { signal?: AbortSignal }
) => WrapperProcess | Promise<WrapperProcess>

const boundedTimeout = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : fallback

export const resolveMachinePhaseTimeouts = (
  input?: WrapperMachinePhaseTimeouts
): ResolvedWrapperMachinePhaseTimeouts => ({
  precheckMs: boundedTimeout(input?.precheckMs, DEFAULT_MACHINE_PHASE_TIMEOUTS.precheckMs),
  provenanceMs: boundedTimeout(input?.provenanceMs, DEFAULT_MACHINE_PHASE_TIMEOUTS.provenanceMs),
  submitMs: boundedTimeout(input?.submitMs, DEFAULT_MACHINE_PHASE_TIMEOUTS.submitMs)
})

export class MachinePhaseTimeoutError extends Error {
  constructor(
    readonly phase: string,
    readonly timeoutMs: number
  ) {
    super(`Wrapper job ${phase} timed out after ${timeoutMs}ms.`)
    this.name = 'MachinePhaseTimeoutError'
  }
}

export async function withMachinePhaseTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: { timeoutMs: number; parentSignal?: AbortSignal; label: string }
): Promise<T> {
  const { timeoutMs, parentSignal, label } = options
  if (parentSignal?.aborted) throw abortErrorFromSignal(parentSignal)
  const boundedMs = boundedTimeout(timeoutMs, DEFAULT_MACHINE_PHASE_TIMEOUTS.submitMs)
  const controller = new AbortController()
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      parentSignal?.removeEventListener('abort', onParentAbort)
      cb()
    }
    const onParentAbort = (): void => {
      const abortError = parentSignal ? abortErrorFromSignal(parentSignal) : new Error('aborted')
      controller.abort(abortError)
      finish(() => reject(abortError))
    }
    parentSignal?.addEventListener('abort', onParentAbort, { once: true })
    timer = setTimeout(() => {
      const err = new MachinePhaseTimeoutError(label, boundedMs)
      controller.abort(err)
      finish(() => reject(err))
    }, boundedMs)
    timer.unref?.()
    let pending: Promise<T>
    try {
      pending = operation(controller.signal)
    } catch (error) {
      finish(() => reject(error))
      return
    }
    pending.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    )
  })
}

export class DuplicateWrapperJobRequestError extends KernelClientError {
  constructor(requestId: string) {
    super({
      code: 'DUPLICATE_REQUEST',
      message: `Wrapper job start request '${requestId}' is already in progress.`,
      detail: { reason: 'wrapper_job_start_in_flight', requestId }
    })
    this.name = 'DuplicateWrapperJobRequestError'
  }
}

export interface PreCommitAbortError extends Error {
  readonly isPreCommitAbort: true
  readonly preCommitAbort: true
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      (error as { code?: unknown }).code === 'ABORT_ERR' ||
      (error as { code?: unknown }).code === 'CANCELLED')
  )
}

export function markPreCommitAbortError(error: unknown): Error {
  const err =
    error instanceof Error
      ? error
      : Object.assign(new Error(typeof error === 'string' && error ? error : 'aborted'), {
          name: 'AbortError'
        })
  try {
    Object.defineProperties(err, {
      isPreCommitAbort: { value: true, enumerable: false, configurable: true },
      preCommitAbort: { value: true, enumerable: false, configurable: true }
    })
  } catch {
    // Non-extensible error object; leave as-is.
  }
  return err
}

export function isPreCommitAbortError(error: unknown): error is PreCommitAbortError {
  if (!(error instanceof Error)) return false
  const tagged = error as { isPreCommitAbort?: unknown; preCommitAbort?: unknown }
  return tagged.isPreCommitAbort === true || tagged.preCommitAbort === true
}

export function assertPreCommitJobControlActive(control?: WrapperJobControl): void {
  try {
    assertJobControlActive(control)
  } catch (error) {
    if (control?.signal?.aborted || isAbortError(error)) {
      throw markPreCommitAbortError(error)
    }
    throw error
  }
}

const MAX_WRAPPER_REQUEST_ID_LENGTH = 512

export function normalizeWrapperRequestId(requestId?: string): string | undefined {
  if (typeof requestId !== 'string') return undefined
  const trimmed = requestId.trim()
  return trimmed ? trimmed.slice(0, MAX_WRAPPER_REQUEST_ID_LENGTH) : undefined
}

export const DEFAULT_SUBMISSION_LEDGER_MAX_ENTRIES = 512

export type WrapperJobSubmissionToken = { readonly __brand: 'WrapperJobSubmissionToken' }

export type WrapperJobSubmissionEntry =
  | { readonly state: 'in_flight'; readonly token: WrapperJobSubmissionToken }
  | { readonly state: 'committed'; readonly runId: string }
  | { readonly state: 'failed'; readonly error: string }

export type WrapperJobSubmissionClaim =
  | { readonly kind: 'acquired'; readonly key: string; readonly token: WrapperJobSubmissionToken }
  | { readonly kind: 'in_flight'; readonly key: string }
  | { readonly kind: 'committed'; readonly key: string; readonly runId: string }
  | { readonly kind: 'failed'; readonly key: string; readonly error: string }

/** Bounded LRU ledger deduplicating concurrent starts and reconciling settled replays. */
export class WrapperJobSubmissionLedger {
  private readonly entries = new Map<string, WrapperJobSubmissionEntry>()
  private readonly maxEntries: number

  constructor(maxEntries = DEFAULT_SUBMISSION_LEDGER_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
  }

  static keyFor(originSessionId: string | undefined, requestId: string): string {
    return `${originSessionId?.trim() || '__global__'}::${requestId.trim()}`
  }

  get size(): number {
    return this.entries.size
  }

  get(key: string): WrapperJobSubmissionEntry | undefined {
    return this.entries.get(key)
  }

  claim(originSessionId: string | undefined, requestId: string): WrapperJobSubmissionClaim {
    const key = WrapperJobSubmissionLedger.keyFor(originSessionId, requestId)
    const existing = this.entries.get(key)
    if (existing) {
      this.entries.delete(key)
      this.entries.set(key, existing)
      if (existing.state === 'committed') return { kind: 'committed', key, runId: existing.runId }
      if (existing.state === 'failed') return { kind: 'failed', key, error: existing.error }
      return { kind: 'in_flight', key }
    }
    const token = {} as WrapperJobSubmissionToken
    this.entries.set(key, { state: 'in_flight', token })
    this.evictIfNeeded()
    return { kind: 'acquired', key, token }
  }

  markCommitted(key: string, token: WrapperJobSubmissionToken, runId: string): boolean {
    return this.settle(key, token, { state: 'committed', runId })
  }

  markFailed(key: string, token: WrapperJobSubmissionToken, error: string): boolean {
    return this.settle(key, token, { state: 'failed', error })
  }

  releasePreCommit(key: string, token: WrapperJobSubmissionToken): boolean {
    const current = this.entries.get(key)
    if (!current || current.state !== 'in_flight' || current.token !== token) return false
    this.entries.delete(key)
    this.evictIfNeeded()
    return true
  }

  private settle(
    key: string,
    token: WrapperJobSubmissionToken,
    next: Extract<WrapperJobSubmissionEntry, { state: 'committed' | 'failed' }>
  ): boolean {
    const current = this.entries.get(key)
    if (!current || current.state !== 'in_flight' || current.token !== token) return false
    this.entries.delete(key)
    this.entries.set(key, next)
    this.evictIfNeeded()
    return true
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      let victim: string | undefined
      for (const [key, entry] of this.entries) {
        if (entry.state !== 'in_flight') {
          victim = key
          break
        }
      }
      if (victim === undefined) break
      this.entries.delete(victim)
    }
  }
}

export interface RemoteLaunchHandshakeGuard {
  readonly timedOut: boolean
  race<T>(work: Promise<T>): Promise<T>
  complete(): void
  dispose(): void
}

export function createRemoteLaunchHandshakeGuard(
  timeoutMs: number | undefined,
  onTimeout: () => void
): RemoteLaunchHandshakeGuard {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { timedOut: false, race: (work) => work, complete: () => {}, dispose: () => {} }
  }
  const boundedMs = Math.max(1, Math.floor(timeoutMs))
  let timedOut = false
  let completed = false
  let timer: NodeJS.Timeout | undefined
  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  return {
    get timedOut(): boolean {
      return timedOut
    },
    complete(): void {
      completed = true
      clear()
    },
    dispose: clear,
    race<T>(work: Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        let settled = false
        const finish = (cb: () => void): void => {
          if (settled) return
          settled = true
          clear()
          cb()
        }
        timer = setTimeout(() => {
          if (completed || settled) return
          timedOut = true
          try {
            onTimeout()
          } catch {
            // Timeout cleanup is best-effort.
          }
          finish(() => reject(new MachinePhaseTimeoutError('remote launch handshake', boundedMs)))
        }, boundedMs)
        timer.unref?.()
        work.then(
          (value) => finish(() => resolve(value)),
          (error: unknown) => finish(() => reject(error))
        )
      })
    }
  }
}

export async function startRemoteCompositionWithTimeout(input: {
  start: StartRemoteCompositionFn
  options: StartRemoteOptions
  timeoutMs: number
}): Promise<WrapperProcess> {
  let timedOut = false
  try {
    return await withMachinePhaseTimeout(
      (signal) =>
        Promise.resolve()
          .then(() => input.start({ ...input.options, launchTimeoutMs: input.timeoutMs, signal }))
          .then((proc) => {
            if (!timedOut) return proc
            try {
              if (typeof proc.cancel === 'function') proc.cancel()
              else proc.detach?.()
            } catch {
              // Best-effort cleanup for a late-resolving remote watcher.
            }
            throw new MachinePhaseTimeoutError('remote wrapper submission', input.timeoutMs)
          }),
      { timeoutMs: input.timeoutMs, label: 'remote wrapper submission' }
    )
  } catch (error) {
    timedOut = true
    throw error
  }
}

export function resolveAndValidateWrapperParams(input: {
  id: string
  entry: WrapperCompositionEntry
  overrides: Record<string, unknown>
  remote: boolean
  project?: Project
  resolved?: ResolvedRemoteTarget
  sharedReadRoots: readonly string[]
}):
  | { ok: true; params: Record<string, unknown>; inputs: WrapperInputResolution[] }
  | { ok: false; error: string } {
  const { id, entry, overrides, remote, project, resolved, sharedReadRoots } = input
  const defaults = wrapperRunDefaults(entry)
  const mapping =
    resolved && project?.location.kind === 'local'
      ? project.remoteConnections?.find((connection) => connection.id === resolved.connectionId)
          ?.inputPathMapping
      : undefined
  const mapped = resolveCompositionInputParams(
    entry.manifest,
    { ...defaults, ...overrides },
    { remote, projectLocation: project?.location, mapping, sharedReadRoots: [...sharedReadRoots] }
  )
  if (mapped.errors.length > 0) {
    return {
      ok: false,
      error: `Invalid input paths for ${id}:\n${mapped.errors.map((error) => `- ${error}`).join('\n')}`
    }
  }
  // Input paths on a remote run live on the cluster; a local existence check would be wrong.
  const errors = validateWrapperParams(entry.manifest, {}, mapped.params, entry.componentDir, {
    checkInputPaths: !remote
  })
  if (errors.length > 0) {
    return {
      ok: false,
      error: `Invalid parameters for ${id}:\n${errors.map((error) => `- ${error}`).join('\n')}`
    }
  }
  return { ok: true, params: mapped.params, inputs: mapped.inputs }
}

export function checkLocalResearchQcLaunchBlock(input: {
  entry: WrapperCompositionEntry
  params: Record<string, unknown>
  liveLocalJobs: ReadonlyArray<{ entry: WrapperCompositionEntry; params: Record<string, unknown> }>
}): string | undefined {
  try {
    return researchQcLaunchBlock({
      manifest: input.entry.manifest,
      params: input.params,
      componentDir: input.entry.componentDir,
      live: input.liveLocalJobs.map(({ entry: e, params: p }) => ({
        manifest: e.manifest,
        params: p,
        componentDir: e.componentDir
      }))
    })
  } catch {
    return 'Unable to verify the local research output destination. Choose a fresh output directory.'
  }
}

export async function runSharedAssetPrecheckWithTimeout(input: {
  precheck: typeof sharedAssets.precheckSharedAssetsForJobStart
  baseRunInput: Parameters<typeof sharedAssets.precheckSharedAssetsForJobStart>[0]['baseRunInput']
  resolved?: Parameters<typeof sharedAssets.precheckSharedAssetsForJobStart>[0]['resolved']
  control?: WrapperJobControl
  timeoutMs: number
}): Promise<Awaited<ReturnType<typeof sharedAssets.precheckSharedAssetsForJobStart>>> {
  const { precheck, baseRunInput, resolved, control, timeoutMs } = input
  try {
    return await withMachinePhaseTimeout(
      (signal) =>
        precheck({
          baseRunInput,
          resolved,
          control: control ? { ...control, signal } : { signal }
        }),
      { timeoutMs, parentSignal: control?.signal, label: 'shared asset precheck' }
    )
  } catch (error) {
    if (error instanceof MachinePhaseTimeoutError && !control?.signal?.aborted) {
      return { action: 'blocked', error: error.message }
    }
    throw error
  }
}

export async function captureRuntimeProvenanceWithTimeout(input: {
  capture: typeof captureLocalRuntimeProvenance
  launch: NextflowLaunch
  profile: string
  wrapperMainNf: string
  timeoutMs: number
  parentSignal?: AbortSignal
}): Promise<Awaited<ReturnType<typeof captureLocalRuntimeProvenance>> | undefined> {
  const { capture, launch, profile, wrapperMainNf, timeoutMs, parentSignal } = input
  try {
    return await withMachinePhaseTimeout(() => capture({ launch, profile, wrapperMainNf }), {
      timeoutMs,
      parentSignal,
      label: 'runtime provenance capture'
    })
  } catch (error) {
    if (parentSignal?.aborted) throw error
    return undefined
  }
}

export function applyRemoteRuntimeProfile(
  resolved: ResolvedRemoteTarget | undefined,
  profile: WrapperExecutionProfile,
  agentDir: string
): ResolvedRemoteTarget | undefined {
  if (!resolved || resolved.target.hpc?.runtime === profile) return resolved
  const currentHpc = resolved.target.hpc ?? { scheduler: 'local' as const }
  const switchingRuntime = Boolean(currentHpc.runtime && currentHpc.runtime !== profile)
  const nextHpc = {
    ...currentHpc,
    runtime: profile as RemoteContainerRuntime,
    ...(switchingRuntime ? { containerRuntimeBin: undefined } : {})
  }
  return {
    ...resolved,
    target: {
      ...resolved.target,
      hpc: resolveRemoteHpcToolPaths(nextHpc, resolved.hostProfileId, agentDir)
    }
  }
}

export async function raceJobWaitWithTimeout<T>(
  finished: Promise<T>,
  timeoutMs: number,
  control?: WrapperJobControl
): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs))
  })
  let rejectAbort: ((error: unknown) => void) | undefined
  const onAbort = (): void => rejectAbort?.(control?.signal?.reason)
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject
  })
  control?.signal?.addEventListener('abort', onAbort, { once: true })
  if (control?.signal?.aborted) onAbort()
  try {
    const outcome = await Promise.race([finished, timeout, aborted])
    assertJobControlActive(control)
    return outcome
  } finally {
    if (timer) clearTimeout(timer)
    control?.signal?.removeEventListener('abort', onAbort)
  }
}

export function buildWrapperJobSummaries<
  TRun extends {
    runId: string
    wrapper: { canonicalId: string }
    state: string
    startedAt?: string
    createdAt: string
    origin?: string
  }
>(
  runs: readonly TRun[],
  liveRun: (runId: string) => TRun | undefined,
  elapsedSeconds: (run: TRun) => number,
  limit: number,
  ownsRun?: (runId: string) => boolean
): Array<{
  runId: string
  wrapperId: string
  state: TRun['state']
  startedAt?: string
  elapsedSeconds: number
}> {
  return runs
    .filter((run) => run.origin === 'composition' && (!ownsRun || ownsRun(run.runId)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, Math.max(1, limit))
    .map((stored) => {
      const run = liveRun(stored.runId) ?? stored
      return {
        runId: run.runId,
        wrapperId: run.wrapper.canonicalId,
        state: run.state,
        ...(run.startedAt ? { startedAt: run.startedAt } : {}),
        elapsedSeconds: elapsedSeconds(run)
      }
    })
}

export function shutdownLiveWrapperJobs<
  TJob extends {
    finalized: boolean
    remote: boolean
    run: { runId: string }
    proc: { detach?: () => void; cancel: () => void }
  }
>(live: Map<string, TJob>, finishLocalCancel: (job: TJob) => void): void {
  for (const job of [...live.values()]) {
    if (job.finalized) continue
    job.finalized = true
    if (job.remote && job.proc.detach) {
      job.proc.detach()
      live.delete(job.run.runId)
      continue
    }
    job.proc.cancel()
    try {
      finishLocalCancel(job)
    } catch {
      // Best effort: startup reconciliation marks anything left over as lost.
    }
    live.delete(job.run.runId)
  }
}
