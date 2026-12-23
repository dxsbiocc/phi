import { join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'

import { isBatchController, type RemoteHpcSettings } from '../../../../shared/wrapperRemoteTypes'
import { joinRemote, type ConnectImpl, type RemoteRunStatus } from '../executor-remote'
import {
  connectRemoteSshSession,
  shellQuote,
  type RemoteConnectionConfig,
  type RemoteSshSession
} from '../remote-ssh-session'
import { checkRemoteWrapperInputs } from '../remote-input-check'
import {
  claimRemoteLaunch,
  observeRemoteLaunch,
  RemoteLaunchRejectedError,
  type RemoteLaunchKind,
  type RemoteLaunchObservation
} from '../remote-launch-claim'
import type { WrapperInputResolution } from '../types'
import type { WrapperCompositionEntry } from './discovery'
import type { WrapperProcess, WrapperRunResult } from './executor'
import { componentBundleScope } from './includes'
import { ensureRemoteBundle } from './remote-bundle'
import { collectWrapperSingularityImages, stageSingularityImages } from './remote-images'
import type { WrapperRunResources } from './resources'
import { controllerFor } from './remote-controller'
import { readWrapperMirrorSettings } from '../../app-settings'
import { resolveEffectiveWrapperMirrors } from '../../../../shared/wrapperMirrorTypes'
import { renderRemoteCondarc, renderRemoteMambarc } from './mirror-config'
import {
  buildRemoteLaunchScript,
  buildRemoteNextflowConfig,
  buildRemotePreflightScript,
  computeRemoteHostResourceLimits,
  parseRemotePreflightCondaTool,
  parseRemotePreflightHostResources,
  remoteOverrideComponentDir,
  remoteRunLayout,
  remoteSharedBundlesRoot,
  resolveRemoteOutDir,
  stripRemotePreflightMachineLines,
  type RemoteAutoResourceLimits,
  type RemoteCondaTool,
  type RemoteNextflowConfigOptions,
  type RemoteRunLayout
} from './remote-config'
import {
  readCapabilityProfile,
  readLatestCapabilityProfileForHost
} from '../../workspace-host/capability-profile-store'
import { getPhiAgentDir } from '../../runtime-paths'
import { remoteTransferHostKey } from '../../transfer'
import type { RemoteHelperReadyMarkerIdentity } from '../../remote-helper-marker'
import * as sharedAssets from './shared-assets'
import { raceWithAbort } from '../../host-requests/missing-tool-prompt'
import { createRemoteLaunchHandshakeGuard, type RemoteLaunchHandshakeGuard } from './job-helpers'
import { watchRemoteJob } from './remote-job-watch'

import { errorMessage } from '../../../../shared/errorCodes'
/**
 * Runs one composition wrapper on an HPC login host and exposes it as the same
 * `WrapperProcess` the local runner returns, so the job manager treats both alike.
 *
 * The controller is `detached_ssh` (design doc "Slurm"): Nextflow starts on the
 * login node under `setsid`, and — with a `slurm` scheduler — itself submits every
 * task to the cluster. Phi only polls over SSH, so a dropped link or a closed app
 * never kills the run; an unreachable host ends the local view as `lost`, not `failed`.
 */

export interface RemoteTarget {
  connection: RemoteConnectionConfig
  /** Absolute remote directory Phi keeps bundles and run directories under. */
  workspaceRoot: string
  /** Phi-owned state root for resumable local upload sources and transfer registry state. */
  agentDir?: string
  hpc?: RemoteHpcSettings
  /** Skip the pre-launch check that Nextflow, `sbatch` and the container runtime exist on the host. */
  skipPreflight?: boolean
  /** Injectable so tests can hand back a fake session. */
  connectImpl?: ConnectImpl
  pollIntervalMs?: number
  /** Injectable so tests need no registry; defaults to the real image staging. */
  stageImagesImpl?: typeof stageSingularityImages
}

/** Enough to resume watching a run after the app restarted. Holds no credentials. */
export interface RemoteJobSnapshot {
  runId: string
  remoteRunDir: string
  /** Set when the head process is a login-node process (`controller: login`). */
  pid: number | undefined
  /** Set when the head process is a Slurm job (`controller: sbatch`). */
  jobId?: string
  /** Merged params as actually sent (outdir already resolved to a remote path). */
  params: Record<string, unknown>
  componentDir: string
  /** Bytes of `logs/stdout.log` already delivered to `onOutput`. */
  logOffset: number
  logFileIdentity?: string
  logPendingUtf8?: string
  /** A claim exists but the remote start receipt was not confirmed. */
  launchUnknown?: true
  launchKind?: RemoteLaunchKind
  profile?: string
}

interface RemoteLaunchMeta {
  runId: string
  wrapperId: string
  profile: string
  componentDir: string
  params: Record<string, unknown>
  launchKind: RemoteLaunchKind
}

export interface CommonRemoteJobOptions {
  entry: WrapperCompositionEntry
  target: RemoteTarget
  onOutput?: (chunk: string) => void
  /** Fresh scheduler/process evidence from a watcher, before log delivery. */
  onStatus?: (status: RemoteRunStatus) => void
  /** Called after launch and whenever more log has been delivered; persist it to survive a restart. */
  onSnapshot?: (snapshot: RemoteJobSnapshot) => void
  /** Consecutive failed polls (after reconnect attempts) before the run is reported `lost`. Default 12. */
  maxConsecutivePollFailures?: number
  /** Time between SIGTERM and SIGKILL on cancel. Default 10s. */
  killGraceMs?: number
  hostProfileId?: string
  agentDir?: string
}

export interface StartRemoteOptions extends CommonRemoteJobOptions {
  runId: string
  /** Defaults merged with the caller's overrides. */
  params: Record<string, unknown>
  /** Final server paths resolved from the selected project and input mappings. */
  inputReferences?: WrapperInputResolution[]
  profile: string
  /** Local `resources/wrappers` root the bundle is built from. */
  wrappersRoot: string
  /** Overrides the wrapper's own cpus/memory/time for every process of this run. */
  resources?: WrapperRunResources
  readOnlyBindMounts?: readonly string[]
  /** Bounds only the pre-watch launch handshake, never watch(). */
  launchTimeoutMs?: number
}

export interface AttachRemoteOptions extends CommonRemoteJobOptions {
  snapshot: RemoteJobSnapshot
}

const PREFLIGHT_TIMEOUT_MS = 180_000
const PREFLIGHT_MAX_OUTPUT = 64 * 1024

const failure = (output: string, extra: Partial<WrapperRunResult> = {}): WrapperRunResult => ({
  success: false,
  exitCode: -1,
  output,
  ...extra
})

/** A failure result whose reason also goes to the run log, where `wrapper_status` shows it. */
const reported = (
  options: CommonRemoteJobOptions,
  output: string,
  extra: Partial<WrapperRunResult> = {}
): WrapperRunResult => (options.onOutput?.(`${output}\n`), failure(output, extra))

class Control {
  cancelled = false
  detached = false
  private readonly abortController = new AbortController()
  private wake: (() => void) | undefined
  /** Set once the run is launched; called when cancel is requested. */
  onCancel: (() => void) | undefined
  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.abortController.abort()
    this.onCancel?.()
    this.wake?.()
  }
  abort(): void {
    this.abortController.abort()
  }
  detach(): void {
    this.detached = true
    this.wake?.()
  }
  get stopped(): boolean {
    return this.cancelled || this.detached
  }
  get signal(): AbortSignal {
    return this.abortController.signal
  }
  /** Waits `ms`, or less if cancel/detach arrives. */
  async pause(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const elapsed = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    })
    try {
      await Promise.race([elapsed, new Promise<void>((resolve) => (this.wake = resolve))])
    } finally {
      if (timer) clearTimeout(timer)
      this.wake = undefined
    }
  }
}

const transferContext = (
  target: RemoteTarget
): Readonly<{
  hostKey: string
  workspaceId: string
  helperIdentity?: RemoteHelperReadyMarkerIdentity
}> => {
  const agentDir = target.agentDir ?? getPhiAgentDir()
  const profile =
    readCapabilityProfile(
      { hostAlias: target.connection.host, projectRoot: target.workspaceRoot },
      { agentDir }
    ) ?? readLatestCapabilityProfileForHost(target.connection.host, { agentDir })
  return {
    hostKey: remoteTransferHostKey(target.connection.host),
    workspaceId: createHash('sha256').update(target.workspaceRoot).digest('hex'),
    ...(profile?.helperStatus?.state === 'available' && profile.helperReadyMarker
      ? { helperIdentity: profile.helperReadyMarker }
      : {})
  }
}

const toProcess = (control: Control, done: Promise<WrapperRunResult>): WrapperProcess => ({
  pid: undefined,
  done,
  cancel: () => control.cancel(),
  detach: () => control.detach()
})

const componentRelPath = (entry: WrapperCompositionEntry, wrappersRoot: string): string =>
  relative(wrappersRoot, entry.componentDir).split(sep).join('/')

/** Makes `outdir` a remote path; see `resolveRemoteOutDir`. */
const resolveRemoteParams = (
  entry: WrapperCompositionEntry,
  params: Record<string, unknown>,
  layout: Pick<RemoteRunLayout, 'runDir'>
): Record<string, unknown> =>
  entry.manifest.params.outdir?.kind !== 'output'
    ? { ...params }
    : { ...params, outdir: resolveRemoteOutDir(params.outdir, layout.runDir) }

/** Anchors relative `tests/...` fixture paths in `componentDir` for Nextflow when running from `runDir`. */
const materializeParamsForNextflow = (
  entry: WrapperCompositionEntry,
  params: Record<string, unknown>,
  componentDir: string
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...params }
  for (const [key, spec] of Object.entries(entry.manifest.params)) {
    const val = out[key]
    if (spec.kind !== 'output' && typeof val === 'string') {
      const normalized = val.startsWith('./') ? val.slice(2) : val
      if (normalized.startsWith('tests/')) {
        out[key] = `${componentDir}/${normalized}`
      }
    }
  }
  return out
}

/**
 * Resolves the host-level shared read-only bundles directory on the remote host:
 * prefers `hpc.remoteCacheRoot`, then a writable `$HOME/.phi/wrappers/bundles`,
 * falling back to `<workspaceRoot>/wrappers/bundles`.
 */
async function resolveRemoteBundlesRoot(
  session: RemoteSshSession,
  target: RemoteTarget,
  signal?: AbortSignal
): Promise<string> {
  const configured = target.hpc?.remoteCacheRoot?.trim()
  if (
    configured &&
    configured.startsWith('/') &&
    !/[\r\n\0]/.test(configured) &&
    !configured.split('/').includes('..')
  ) {
    return remoteSharedBundlesRoot({
      remoteCacheRoot: configured,
      workspaceRoot: target.workspaceRoot
    })
  }
  try {
    const execPromise = session.exec(
      'if [ -n "$HOME" ] && [ "${HOME#/}" != "$HOME" ]; then mkdir -p "$HOME/.phi/wrappers/bundles" 2>/dev/null && test -w "$HOME/.phi/wrappers/bundles" && printf "PHI_REMOTE_HOME=%s\\n" "$HOME"; fi'
    )
    const probe = signal ? await raceWithAbort(execPromise, signal) : await execPromise
    if (probe.code === 0) {
      for (const rawLine of probe.stdout.split(/\r?\n/)) {
        const match = /^PHI_REMOTE_HOME=(\/[^\r\n\0]+)$/.exec(rawLine.trim())
        if (match?.[1]) {
          return remoteSharedBundlesRoot({
            remoteHome: match[1],
            workspaceRoot: target.workspaceRoot
          })
        }
      }
    }
  } catch {
    // fall back to workspaceRoot
  }
  return remoteSharedBundlesRoot({ workspaceRoot: target.workspaceRoot })
}

const LAUNCH_META_FILE = 'launch-meta.json'
const launchKind = (target: RemoteTarget): RemoteLaunchKind =>
  isBatchController(target.hpc?.controller) ? 'sbatch' : 'detached'

const snapshotForObservation = (
  runId: string,
  remoteRunDir: string,
  meta: RemoteLaunchMeta,
  observation: Extract<RemoteLaunchObservation, { kind: 'started' }>
): RemoteJobSnapshot => ({
  runId,
  remoteRunDir,
  pid: observation.pid,
  ...(observation.jobId ? { jobId: observation.jobId } : {}),
  params: meta.params,
  componentDir: meta.componentDir,
  logOffset: 0,
  launchKind: meta.launchKind,
  profile: meta.profile
})

interface MatchingLaunchMetaQuery {
  runDir: string
  entry: WrapperCompositionEntry
  runId: string
  profile: string | undefined
  params: Record<string, unknown>
  kind: RemoteLaunchKind
}

async function readMatchingLaunchMeta(
  session: RemoteSshSession,
  query: MatchingLaunchMetaQuery
): Promise<RemoteLaunchMeta | undefined> {
  const { runDir, entry, runId, profile, params, kind } = query
  const path = joinRemote(runDir, LAUNCH_META_FILE)
  if (!(await session.exists(path))) return undefined
  let parsed: Partial<RemoteLaunchMeta>
  try {
    parsed = JSON.parse(await session.readTextFile(path)) as Partial<RemoteLaunchMeta>
  } catch {
    return undefined
  }
  if (
    parsed.runId !== runId ||
    parsed.wrapperId !== entry.manifest.id ||
    typeof parsed.profile !== 'string' ||
    (profile !== undefined && parsed.profile !== profile) ||
    parsed.launchKind !== kind ||
    typeof parsed.componentDir !== 'string' ||
    !isDeepStrictEqual(parsed.params, params)
  )
    return undefined
  return parsed as RemoteLaunchMeta
}

function remoteInputs(
  entry: WrapperCompositionEntry,
  params: Record<string, unknown>,
  supplied?: WrapperInputResolution[]
): WrapperInputResolution[] {
  const inputs: WrapperInputResolution[] = []
  for (const [key, spec] of Object.entries(entry.manifest.params)) {
    const value = params[key]
    if (spec.kind !== 'input' || typeof value !== 'string' || value === '') continue
    const reference = supplied?.find((input) => input.id === key)
    if (reference) {
      if (!reference.remotePaths?.includes(value)) {
        throw new Error(`输入 "${key}" 的最终服务器路径与运行参数不一致: ${value}`)
      }
      inputs.push(reference)
      continue
    }
    inputs.push({
      id: key,
      kind: 'path',
      source: 'remote',
      userValue: value,
      localPaths: [],
      remotePaths: [value]
    })
  }
  return inputs
}

/**
 * Checks the host can run the wrapper at all. Returns a failure result to stop the launch, or
 * parsed host resource limits to apply on non-Slurm hosts (delivering any warnings to the run log).
 */
async function runPreflight(
  session: RemoteSshSession,
  options: StartRemoteOptions,
  control: Control
): Promise<{
  failure?: WrapperRunResult
  autoResourceLimits?: RemoteAutoResourceLimits
  condaTool?: RemoteCondaTool
}> {
  if (control.cancelled || control.signal.aborted) {
    return { failure: failure('', { cancelled: true }) }
  }
  const script = buildRemotePreflightScript({
    hpc: options.target.hpc,
    profile: options.profile,
    workspaceRoot: options.target.workspaceRoot
  })
  const command = `bash -c ${shellQuote(script)}`
  // The check starts a JVM for `nextflow -version`: slow on a busy login node.
  const result = session.execBounded
    ? await session.execBounded(command, {
        timeoutMs: PREFLIGHT_TIMEOUT_MS,
        maxOutputBytes: PREFLIGHT_MAX_OUTPUT,
        signal: control.signal
      })
    : await raceWithAbort(session.exec(command), control.signal)
  if (control.cancelled || control.signal.aborted) {
    return { failure: failure('', { cancelled: true }) }
  }
  if (result.code !== 0) {
    const reason = (result.stderr || stripRemotePreflightMachineLines(result.stdout)).trim()
    return {
      failure: reported(
        options,
        `The cluster check failed on ${options.target.connection.host}: ${reason}`
      )
    }
  }
  const hostResources = parseRemotePreflightHostResources(result.stdout)
  const autoResourceLimits = hostResources
    ? computeRemoteHostResourceLimits(hostResources)
    : undefined
  const condaTool =
    options.profile === 'conda' ? parseRemotePreflightCondaTool(result.stdout) : undefined
  const visibleOutput = stripRemotePreflightMachineLines(result.stdout)
  if (visibleOutput.trim()) options.onOutput?.(`${visibleOutput}\n`)
  return { autoResourceLimits, condaTool }
}

/**
 * With Singularity and a cache directory, puts the wrapper's images into that
 * cache first, so offline compute nodes never have to pull. Images that cannot
 * be staged only warn: the nodes may be able to pull them after all.
 */
async function stageImagesForRun(
  session: RemoteSshSession,
  options: StartRemoteOptions,
  control: Control
): Promise<void> {
  if (control.cancelled || control.signal.aborted) return
  const cacheDir = options.target.hpc?.singularityCacheDir
  if (options.profile !== 'singularity' || !cacheDir) return
  const images = collectWrapperSingularityImages(join(options.entry.wrapperDir, 'main.nf'))
  if (images.length === 0) return
  const stage = options.target.stageImagesImpl ?? stageSingularityImages
  const transfer = transferContext(options.target)
  try {
    const { failed } = await stage(session, {
      images,
      cacheDir,
      onOutput: options.onOutput,
      signal: control.signal,
      transferHostKey: transfer.hostKey,
      transferWorkspaceId: transfer.workspaceId,
      helperIdentity: transfer.helperIdentity,
      agentDir: options.target.agentDir ?? getPhiAgentDir()
    })
    for (const { fileName, reason } of failed) {
      options.onOutput?.(
        `警告：镜像 ${fileName} 未能放入缓存 ${cacheDir}（${reason}）。计算节点无法联网时运行会失败，可手动把该文件放入缓存目录后重试。\n`
      )
    }
  } catch (error) {
    if (control.signal.aborted) return
    const reason = errorMessage(error)
    options.onOutput?.(`警告：检查镜像缓存 ${cacheDir} 失败（${reason}），将直接启动运行。\n`)
  }
}

interface LaunchState {
  readonly options: StartRemoteOptions
  readonly control: Control
  readonly handshake: RemoteLaunchHandshakeGuard
  readonly onSession: (session: RemoteSshSession) => void
  readonly connect: ConnectImpl
  session: RemoteSshSession
  readonly remoteRunDir: string
  readonly kind: RemoteLaunchKind
  readonly expectedParams: Record<string, unknown>
  componentDir: string
}

type PreparedLaunchEnvironment =
  | { result: WrapperRunResult }
  | {
      controller: ReturnType<typeof controllerFor>
      remoteSharedAssetPlan?: sharedAssets.SharedAssetPublishPlan
      autoResourceLimits?: RemoteAutoResourceLimits
      condaTool?: RemoteCondaTool
    }

type StagedLaunchWorkspace =
  { result: WrapperRunResult } | { layout: RemoteRunLayout; params: Record<string, unknown> }

type StartedRemoteLaunch =
  { result: WrapperRunResult } | { started: { pid?: number; jobId?: string; note?: string } }

function buildLaunchSnapshot(
  state: LaunchState,
  extra: Partial<RemoteJobSnapshot> = {}
): RemoteJobSnapshot {
  return {
    runId: state.options.runId,
    remoteRunDir: state.remoteRunDir,
    pid: undefined,
    params: state.expectedParams,
    componentDir: state.componentDir,
    logOffset: 0,
    launchKind: state.kind,
    profile: state.options.profile,
    ...extra
  }
}

function reportUnknownLaunch(state: LaunchState, reason: string): WrapperRunResult {
  if (state.handshake.timedOut) return failure('')
  state.options.onSnapshot?.(buildLaunchSnapshot(state, { launchUnknown: true }))
  return reported(
    state.options,
    `远程运行 ${state.options.runId} 的启动结果未知：${reason}。已保留远程目录，请勿重复提交。`,
    { lost: true }
  )
}

function reportRejectedLaunch(state: LaunchState, reason: string): WrapperRunResult {
  if (state.handshake.timedOut) return failure('')
  state.options.onSnapshot?.(buildLaunchSnapshot(state))
  return reported(state.options, reason)
}

async function handleObservedLaunch(
  state: LaunchState,
  observation: RemoteLaunchObservation
): Promise<WrapperRunResult | undefined> {
  const { options, control, handshake } = state
  if (handshake.timedOut) return failure('')
  if (observation.kind === 'unclaimed') return undefined
  if (observation.kind === 'rejected') return reportRejectedLaunch(state, observation.reason)
  if (observation.kind === 'unknown') return reportUnknownLaunch(state, observation.reason)
  const meta = await readMatchingLaunchMeta(state.session, {
    runDir: state.remoteRunDir,
    entry: options.entry,
    runId: options.runId,
    profile: options.profile,
    params: state.expectedParams,
    kind: state.kind
  })
  if (handshake.timedOut) return failure('')
  if (!meta) return reportUnknownLaunch(state, '已找到远端回执，但启动参数记录缺失或不一致')
  const snapshot = snapshotForObservation(options.runId, state.remoteRunDir, meta, observation)
  options.onSnapshot?.(snapshot)
  handshake.complete()
  return watchRemoteJob(
    {
      entry: options.entry,
      target: options.target,
      options,
      control,
      snapshot,
      layout: { runDir: state.remoteRunDir }
    },
    state.session
  )
}

async function recoverRemoteLaunch(state: LaunchState, error: unknown): Promise<WrapperRunResult> {
  if (state.handshake.timedOut) return failure('')
  const reason = errorMessage(error)
  try {
    const fresh = await state.connect(state.options.target.connection)
    state.onSession(fresh)
    await state.session.close().catch(() => undefined)
    state.session = fresh
    if (state.handshake.timedOut) return failure('')
    const observation = await observeRemoteLaunch(
      state.session,
      state.remoteRunDir,
      state.options.runId,
      state.kind
    )
    return (
      (await handleObservedLaunch(state, observation)) ??
      reportUnknownLaunch(state, `连接恢复后未找到启动回执：${reason}`)
    )
  } catch {
    return reportUnknownLaunch(state, `无法重新连接服务器核对启动回执：${reason}`)
  }
}

function stoppedBeforeLaunch(state: LaunchState): WrapperRunResult | undefined {
  if (state.handshake.timedOut) return failure('')
  if (state.control.cancelled || state.control.signal.aborted) {
    return failure('', { cancelled: true })
  }
  return undefined
}

async function prepareLaunchEnvironment(state: LaunchState): Promise<PreparedLaunchEnvironment> {
  const { options, control } = state
  const { entry, target } = options
  const initialStop = stoppedBeforeLaunch(state)
  if (initialStop) return { result: initialStop }
  const sharedPrep = await sharedAssets.prepareRemoteLaunchSharedAssets({
    session: state.session,
    entry,
    params: state.expectedParams,
    inputReferences: remoteInputs(entry, state.expectedParams, options.inputReferences),
    profile: options.profile,
    hostProfileId: options.hostProfileId,
    remoteTarget: target,
    agentDir: options.agentDir ?? target.agentDir ?? getPhiAgentDir(),
    onOutput: options.onOutput,
    signal: control.signal
  })
  const afterSharedStop = stoppedBeforeLaunch(state)
  if (afterSharedStop) return { result: afterSharedStop }
  if (sharedPrep.shortCircuit) return { result: sharedPrep.shortCircuit }
  let autoResourceLimits: RemoteAutoResourceLimits | undefined
  let condaTool: RemoteCondaTool | undefined
  if (!target.skipPreflight) {
    const preflight = await runPreflight(state.session, options, control)
    if (preflight.failure) return { result: preflight.failure }
    autoResourceLimits = preflight.autoResourceLimits
    condaTool = preflight.condaTool
  }
  const afterPreflightStop = stoppedBeforeLaunch(state)
  if (afterPreflightStop) return { result: afterPreflightStop }
  const controller = controllerFor(target.hpc)
  const observed = await raceWithAbort(
    observeRemoteLaunch(state.session, state.remoteRunDir, options.runId, state.kind),
    control.signal
  )
  const afterObserveStop = stoppedBeforeLaunch(state)
  if (afterObserveStop) return { result: afterObserveStop }
  const prior = await handleObservedLaunch(state, observed)
  if (prior) return { result: prior }
  return {
    controller,
    remoteSharedAssetPlan: sharedPrep.plan,
    autoResourceLimits,
    condaTool
  }
}

async function stageLaunchWorkspace(state: LaunchState): Promise<StagedLaunchWorkspace> {
  const { options, control } = state
  const { entry, target } = options
  const initialStop = stoppedBeforeLaunch(state)
  if (initialStop) return { result: initialStop }
  const transfer = transferContext(target)
  const relPath = componentRelPath(entry, options.wrappersRoot)
  const scope = componentBundleScope(entry.componentDir, options.wrappersRoot)
  const bundlesRoot = await resolveRemoteBundlesRoot(state.session, target, control.signal)
  const afterRootStop = stoppedBeforeLaunch(state)
  if (afterRootStop) return { result: afterRootStop }
  const bundle = await ensureRemoteBundle(state.session, {
    localRoot: options.wrappersRoot,
    workspaceRoot: target.workspaceRoot,
    bundlesRoot,
    verifyScope: scope,
    minimalClosure: true,
    signal: control.signal,
    transferHostKey: transfer.hostKey,
    transferWorkspaceId: transfer.workspaceId,
    helperIdentity: transfer.helperIdentity,
    agentDir: target.agentDir ?? getPhiAgentDir()
  })
  const afterBundleStop = stoppedBeforeLaunch(state)
  if (afterBundleStop) return { result: afterBundleStop }
  // Project-local Copy-on-Write override takes precedence over the shared read-only bundle.
  const candidateOverrideDir = remoteOverrideComponentDir(target.workspaceRoot, relPath)
  const hasOverride = await raceWithAbort(
    state.session.exists(`${candidateOverrideDir}/wrapper/main.nf`),
    control.signal
  ).catch(() => false)
  const layout = remoteRunLayout({
    workspaceRoot: target.workspaceRoot,
    runId: options.runId,
    bundleHash: bundle.hash,
    componentRelPath: relPath,
    bundlesRoot,
    ...(hasOverride ? { overrideComponentDir: candidateOverrideDir } : {})
  })
  const params = resolveRemoteParams(entry, options.params, layout)
  state.componentDir = layout.componentDir

  const checked = await checkRemoteWrapperInputs(
    state.session,
    remoteInputs(entry, params, options.inputReferences),
    { relativeBase: layout.componentDir, signal: control.signal }
  )
  const afterInputsStop = stoppedBeforeLaunch(state)
  if (afterInputsStop) return { result: afterInputsStop }
  for (const warning of checked.warnings) options.onOutput?.(`警告：${warning}\n`)
  if (checked.errors.length > 0) {
    return {
      result: reported(
        options,
        `服务器 ${target.connection.host} 的输入核验失败：\n${checked.errors.map((line) => `- ${line}`).join('\n')}`
      )
    }
  }
  await stageImagesForRun(state.session, options, control)
  const afterImagesStop = stoppedBeforeLaunch(state)
  if (afterImagesStop) return { result: afterImagesStop }
  return { layout, params }
}

async function claimLaunchSlot(
  state: LaunchState,
  layout: RemoteRunLayout,
  params: Record<string, unknown>
): Promise<WrapperRunResult | undefined> {
  const { options, control, handshake } = state
  const stopped = stoppedBeforeLaunch(state)
  if (stopped) return stopped
  options.onSnapshot?.(
    buildLaunchSnapshot(state, { remoteRunDir: layout.runDir, params, launchUnknown: true })
  )
  let claimed: boolean
  try {
    claimed = await claimRemoteLaunch(state.session, layout.runDir, options.runId)
  } catch (error) {
    return recoverRemoteLaunch(state, error)
  }
  if (handshake.timedOut) return failure('')
  if (claimed) return undefined
  const observed = await raceWithAbort(
    observeRemoteLaunch(state.session, layout.runDir, options.runId, state.kind),
    control.signal
  )
  const afterObserveStop = stoppedBeforeLaunch(state)
  if (afterObserveStop) return afterObserveStop
  const existing = await handleObservedLaunch(state, observed)
  return existing ?? reportUnknownLaunch(state, '另一提交已声明该运行')
}

async function writeLaunchFilesAndStart(
  state: LaunchState,
  controller: ReturnType<typeof controllerFor>,
  args: {
    layout: RemoteRunLayout
    params: Record<string, unknown>
    autoResourceLimits?: RemoteAutoResourceLimits
    condaTool?: RemoteCondaTool
  }
): Promise<StartedRemoteLaunch> {
  const { options, control, handshake } = state
  const { entry, target } = options
  const { layout, params, autoResourceLimits, condaTool } = args
  const meta: RemoteLaunchMeta = {
    runId: options.runId,
    wrapperId: entry.manifest.id,
    profile: options.profile,
    componentDir: state.componentDir,
    params,
    launchKind: state.kind
  }
  const cancelledBeforeStart = new Error('Wrapper job cancelled before controller launch')
  const timedOutBeforeStart = new Error('Wrapper job timed out before controller launch')
  try {
    await state.session.mkdirp(joinRemote(layout.runDir, 'logs'))
    await state.session.writeTextFile(
      joinRemote(layout.runDir, LAUNCH_META_FILE),
      JSON.stringify(meta)
    )
    await state.session.writeTextFile(
      layout.paramsFile,
      JSON.stringify(materializeParamsForNextflow(entry, params, layout.componentDir), null, 2)
    )
    const effectiveMirrors = resolveEffectiveWrapperMirrors(
      readWrapperMirrorSettings(options.agentDir ?? target.agentDir ?? getPhiAgentDir()),
      target.hpc?.mirrors
    )
    let mambaRcFile: string | undefined
    let condaRcFile: string | undefined
    if (options.profile === 'conda' && effectiveMirrors.condaMirrorBaseUrl) {
      mambaRcFile = joinRemote(layout.runDir, 'mambarc')
      condaRcFile = joinRemote(layout.runDir, 'condarc')
      await state.session.writeTextFile(
        mambaRcFile,
        renderRemoteMambarc(effectiveMirrors.condaMirrorBaseUrl)
      )
      await state.session.writeTextFile(
        condaRcFile,
        renderRemoteCondarc(effectiveMirrors.condaMirrorBaseUrl)
      )
    }
    const overridesRoot = `${target.workspaceRoot.replace(/\/+$/, '')}/wrappers/overrides`
    const overrideMount = !layout.componentDir.startsWith(`${layout.bundleDir}/`)
      ? [overridesRoot]
      : []
    const singularityBundleMount = options.profile === 'singularity' ? [layout.bundleDir] : []
    const effectiveReadOnlyMounts = [
      ...(options.readOnlyBindMounts ?? []),
      ...singularityBundleMount,
      ...overrideMount
    ]
    const configuredCacheRoot = target.hpc?.remoteCacheRoot?.trim()
    const safeRemoteCacheRoot =
      configuredCacheRoot &&
      configuredCacheRoot.startsWith('/') &&
      !/[\r\n\0]/.test(configuredCacheRoot) &&
      !configuredCacheRoot.split('/').includes('..')
        ? configuredCacheRoot.replace(/\/+$/, '')
        : undefined
    const condaCacheDir = safeRemoteCacheRoot
      ? `${safeRemoteCacheRoot}/wrappers/nextflow-conda`
      : `${target.workspaceRoot.replace(/\/+$/, '')}/wrappers/nextflow-conda`
    const defaultSingularityCacheDir = safeRemoteCacheRoot
      ? `${safeRemoteCacheRoot}/wrappers/nextflow-singularity`
      : `${target.workspaceRoot.replace(/\/+$/, '')}/wrappers/nextflow-singularity`
    const configOptions: RemoteNextflowConfigOptions = {
      profile: options.profile,
      ...(options.profile === 'docker' ? { dockerBundleDir: layout.bundleDir } : {}),
      ...(options.profile === 'singularity' ? { defaultSingularityCacheDir } : {}),
      ...(effectiveReadOnlyMounts.length > 0
        ? { readOnlyBindMounts: effectiveReadOnlyMounts }
        : {}),
      ...(autoResourceLimits ? { autoResourceLimits } : {}),
      ...(effectiveMirrors.dockerRegistry || effectiveMirrors.quayRegistry
        ? {
            mirrors: effectiveMirrors,
            wrapperMainNf: join(entry.wrapperDir, 'main.nf')
          }
        : {}),
      ...(options.profile === 'conda'
        ? {
            remoteCondaConfig: {
              ...(condaTool === 'micromamba'
                ? { useMicromamba: true }
                : condaTool === 'mamba'
                  ? { useMamba: true }
                  : {}),
              cacheDir: condaCacheDir
            }
          }
        : {})
    }
    await state.session.writeTextFile(
      layout.configFile,
      buildRemoteNextflowConfig(
        target.hpc ?? { scheduler: 'local' },
        options.resources,
        Object.keys(configOptions).length > 0 ? configOptions : undefined
      )
    )
    await state.session.writeTextFile(
      joinRemote(layout.runDir, 'launch.sh'),
      buildRemoteLaunchScript({
        layout,
        profile: options.profile,
        hpc: target.hpc,
        mambaRcFile,
        condaRcFile
      })
    )
    const started = await controller.start(state.session, {
      layout,
      runId: options.runId,
      hpc: target.hpc,
      beforeStart: () => {
        if (control.cancelled) throw cancelledBeforeStart
        if (handshake.timedOut) throw timedOutBeforeStart
      }
    })
    return { started }
  } catch (error) {
    if (error === cancelledBeforeStart) return { result: failure('', { cancelled: true }) }
    if (error === timedOutBeforeStart || handshake.timedOut) return { result: failure('') }
    if (error instanceof RemoteLaunchRejectedError) {
      return { result: reportRejectedLaunch(state, error.message) }
    }
    return { result: await recoverRemoteLaunch(state, error) }
  }
}

async function enterLaunchedWatch(
  state: LaunchState,
  args: {
    layout: RemoteRunLayout
    params: Record<string, unknown>
    started: { pid?: number; jobId?: string; note?: string }
    remoteSharedAssetPlan?: sharedAssets.SharedAssetPublishPlan
  }
): Promise<WrapperRunResult> {
  const { options, control, handshake } = state
  const { layout, params, started, remoteSharedAssetPlan } = args
  if (started.note) options.onOutput?.(`${started.note}\n`)
  const snapshot = buildLaunchSnapshot(state, {
    remoteRunDir: layout.runDir,
    pid: started.pid,
    ...(started.jobId !== undefined ? { jobId: started.jobId } : {}),
    params
  })
  if (handshake.timedOut) return failure('')
  options.onSnapshot?.(snapshot)
  handshake.complete()
  return await watchRemoteJob(
    {
      entry: options.entry,
      target: options.target,
      options,
      control,
      snapshot,
      layout,
      remoteSharedAssetPlan
    },
    state.session
  )
}

/** Launches the run remotely: connect, ship the bundle, check inputs, write files, start detached. */
async function launch(
  options: StartRemoteOptions,
  control: Control,
  handshake: RemoteLaunchHandshakeGuard,
  onSession: (session: RemoteSshSession) => void
): Promise<WrapperRunResult> {
  const { entry, target } = options
  const connect = target.connectImpl ?? connectRemoteSshSession
  if (control.cancelled || control.signal.aborted) return failure('', { cancelled: true })
  const connectPromise = connect(target.connection)
  let session: RemoteSshSession
  try {
    session = await raceWithAbort(connectPromise, control.signal)
  } catch (error) {
    void connectPromise.then(
      (late) => late.close().catch(() => undefined),
      () => undefined
    )
    throw error
  }
  onSession(session)
  if (handshake.timedOut) return (await session.close().catch(() => undefined), failure(''))
  if (control.cancelled || control.signal.aborted) {
    return (await session.close().catch(() => undefined), failure('', { cancelled: true }))
  }
  const remoteRunDir = `${target.workspaceRoot.replace(/\/+$/, '')}/wrappers/runs/${options.runId}`
  const state: LaunchState = {
    options,
    control,
    handshake,
    onSession,
    connect,
    session,
    remoteRunDir,
    kind: launchKind(target),
    expectedParams: resolveRemoteParams(entry, options.params, { runDir: remoteRunDir }),
    componentDir: ''
  }
  try {
    const prep = await prepareLaunchEnvironment(state)
    if ('result' in prep) return prep.result
    const staged = await stageLaunchWorkspace(state)
    if ('result' in staged) return staged.result
    const claimed = await claimLaunchSlot(state, staged.layout, staged.params)
    if (claimed) return claimed
    const startOutcome = await writeLaunchFilesAndStart(state, prep.controller, {
      layout: staged.layout,
      params: staged.params,
      autoResourceLimits: prep.autoResourceLimits,
      condaTool: prep.condaTool
    })
    if ('result' in startOutcome) return startOutcome.result
    return await enterLaunchedWatch(state, {
      layout: staged.layout,
      params: staged.params,
      started: startOutcome.started,
      remoteSharedAssetPlan: prep.remoteSharedAssetPlan
    })
  } finally {
    await state.session.close().catch(() => undefined)
  }
}

export function startRemoteWrapperComposition(options: StartRemoteOptions): WrapperProcess {
  const control = new Control()
  let activeSession: RemoteSshSession | undefined
  const handshake = createRemoteLaunchHandshakeGuard(options.launchTimeoutMs, () => {
    control.abort()
    void activeSession?.close().catch(() => undefined)
  })
  const done = handshake
    .race(launch(options, control, handshake, (s) => void (activeSession = s)))
    .finally(() => handshake.dispose())
    .catch((error: unknown) =>
      control.cancelled
        ? failure('', { cancelled: true })
        : reported(options, `Remote run could not be started: ${errorMessage(error)}`)
    )
  return toProcess(control, done)
}

/** Resumes watching a run that an earlier app session launched. */
export function attachRemoteWrapperComposition(options: AttachRemoteOptions): WrapperProcess {
  const control = new Control()
  const { snapshot, target, entry } = options
  const connect = target.connectImpl ?? connectRemoteSshSession
  const layout = { runDir: snapshot.remoteRunDir }
  const done = (async () => {
    const session = await connect(target.connection)
    try {
      let current = snapshot
      if (snapshot.launchUnknown || (snapshot.pid === undefined && snapshot.jobId === undefined)) {
        const kind = snapshot.launchKind ?? launchKind(target)
        const observed = await observeRemoteLaunch(
          session,
          snapshot.remoteRunDir,
          snapshot.runId,
          kind
        )
        if (observed.kind === 'rejected') return reported(options, observed.reason)
        if (observed.kind !== 'started') {
          return reported(
            options,
            `远程运行 ${snapshot.runId} 状态仍未知：${observed.kind === 'unknown' ? observed.reason : '未找到启动声明'}。保留快照，稍后可再次对账。`,
            { lost: true }
          )
        }
        const meta = await readMatchingLaunchMeta(session, {
          runDir: snapshot.remoteRunDir,
          entry,
          runId: snapshot.runId,
          profile: snapshot.profile,
          params: snapshot.params,
          kind
        })
        if (!meta) {
          return reported(options, '远程启动参数记录缺失或不一致，保留快照等待对账。', {
            lost: true
          })
        }
        current = {
          ...snapshot,
          pid: observed.pid,
          jobId: observed.jobId,
          params: meta.params,
          componentDir: meta.componentDir,
          launchKind: meta.launchKind,
          profile: meta.profile,
          launchUnknown: undefined
        }
        options.onSnapshot?.(current)
      }
      return await watchRemoteJob(
        { entry, target, options, control, snapshot: current, layout },
        session
      )
    } finally {
      await session.close().catch(() => undefined)
    }
  })().catch((error: unknown) =>
    reported(options, `Could not reach ${target.connection.host}: ${errorMessage(error)}`, {
      lost: true
    })
  )
  return toProcess(control, done)
}
