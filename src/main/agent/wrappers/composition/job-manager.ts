import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Project } from '../../projects'
import {
  readHostPreferredWrapperRuntime,
  saveHostPreferredWrapperRuntime
} from '../../remote-environment-store'
import { resolveRemoteHpcToolPaths } from '../../remote-tool-resolution'
import { getPhiAgentDir } from '../../runtime-paths'
import { invalidateCapabilityProfilesForHost } from '../../workspace-host/capability-profile-store'
import { wrapperTreeDir } from '../../packages/wrapper-tree'
import type { ResolvedRemoteTarget } from '../remote-connection-resolver'
import {
  isContainerOrEnvironmentFailureLog,
  isRuntimeUnavailableFailureLog
} from '../remote-runtime-guidance'
import { chooseWrapperTarget, type WrapperTargetDoctorSnapshot } from '../target-policy'
import { captureLocalRuntimeProvenance } from '../runtime-provenance'
import * as wrapperStore from '../store'
import type { WrapperRun } from '../types'
import * as jobHelpers from './job-helpers'
import {
  findWrapperCompositionEntry,
  readWrapperCompositionDag,
  type WrapperCompositionDiscoveryOptions,
  type WrapperCompositionEntry
} from './discovery'
import * as nfLaunch from './nextflow-launch'
import { parseWrapperRunResources } from './resources'
import {
  WRAPPER_EXECUTION_PROFILES,
  killAllWrapperProcesses,
  startWrapperComposition,
  type WrapperExecutionProfile,
  type WrapperProcess,
  type WrapperRunResult
} from './executor'
import {
  DEFAULT_REMOTE_RUNTIME,
  type RemoteContainerRuntime
} from '../../../../shared/wrapperRemoteTypes'
import {
  TERMINAL_RUN_STATES,
  type CancelJobResult,
  type StartJobResult,
  type WrapperJobControl,
  type WrapperJobStatus,
  type WrapperJobSummary
} from './job-types'
import type {
  ScopedWrapperJobClient,
  WrapperJobCancelScopeInput,
  WrapperJobCancelScopeResult,
  WrapperJobStartInput
} from './job-host-client'
import { countDagProcesses, createProgressTracker, type ProgressTracker } from './progress'
import {
  attachRemoteWrapperComposition,
  startRemoteWrapperComposition,
  type RemoteJobSnapshot
} from './remote-job'
import * as runRecord from './run-record'
import * as storedStatus from './stored-job-status'
import { findFailedOutputAssertions, findMissingPrimaryOutputs } from './validate'
import { parseWrapperWorkflow } from './workflow-identity'
import { declaresResearchQc, localResearchOutcome } from './research-qc'
import * as sharedAssets from './shared-assets'
import { buildResourceHostContext, type ResourceHostContext } from '../../resources/resource-host'
import { isResearchQcGated } from '../../../../shared/wrapperResearchQcTypes'

import { errorMessage } from '../../../../shared/errorCodes'
/**
 * Owns every background wrapper run. It lives in the main process on purpose:
 * a run has to outlive any chat session, and the agent worker is stopped when
 * idle. Agent tools reach it through `WrapperJobClient`.
 *
 * Each run is persisted in the run store as it happens (state, throttled
 * progress) and its full Nextflow log goes to `runs/<runId>/nextflow.log`, so
 * status can be answered from disk after a restart.
 */

const DEFAULT_MAX_CONCURRENT = 3
const DEFAULT_MAX_REMOTE_CONCURRENT = 10
const DEFAULT_PROGRESS_THROTTLE_MS = 2000

/** What a remote run needs to find its host: from the chat session that starts it, or (on resume) from the run record. */
export interface RemoteTargetRequest {
  originSessionId?: string
  projectId?: string
  connectionId?: string
}

export interface WrapperJobManagerOptions {
  agentDir?: () => string
  /** Resolves the saved HPC connection for a remote run. Without it, remote runs are refused. */
  resolveRemoteTarget?: (request: RemoteTargetRequest) => ResolvedRemoteTarget | { reason: string }
  /** `null` is a known ordinary session; `undefined` means its project identity cannot be proven. */
  resolveProjectForRun?: (originSessionId?: string) => Project | null | undefined
  checkRemoteEnvironment?: (input: {
    project: Project
    resolved: ResolvedRemoteTarget
    profile: WrapperExecutionProfile
    profileExplicit?: boolean
    runtimeSessionId?: string
    signal?: AbortSignal
  }) => Promise<WrapperTargetDoctorSnapshot | { blocked: string }>
  checkLocalEnvironment?: (input: {
    profile: WrapperExecutionProfile
    runtimeSessionId?: string
    signal?: AbortSignal
  }) => Promise<void | { blocked: string }>
  /** Local root the remote bundle is built from. Defaults to the assembled wrapper tree. */
  wrappersRoot?: () => string
  discovery?: WrapperCompositionDiscoveryOptions
  maxConcurrent?: number
  /** Cap on runs watched on remote hosts at once; they cost little locally. Default 10. */
  maxRemoteConcurrent?: number
  killGraceMs?: number
  progressThrottleMs?: number
  /**
   * How a local run finds `nextflow` (managed `phi:nextflow@1` unless a host nextflow was
   * chosen). Pass the app's environment builds and build prompt so a missing environment
   * can be built from the chat that started the run; without them the run fails with the
   * gate's not-ready message.
   */
  nextflowLaunch?: Omit<
    nfLaunch.NextflowLaunchContext,
    'profile' | 'runtimeSessionId' | 'wrapperId' | 'signal'
  >
  captureRuntimeProvenance?: typeof captureLocalRuntimeProvenance
  machinePhaseTimeouts?: jobHelpers.WrapperMachinePhaseTimeouts
  precheckSharedAssets?: typeof sharedAssets.precheckSharedAssetsForJobStart
  startRemoteComposition?: jobHelpers.StartRemoteCompositionFn
}

interface LiveJob {
  run: WrapperRun
  entry: WrapperCompositionEntry
  params: Record<string, unknown>
  proc: WrapperProcess
  /** True for a run on a remote host. */
  remote: boolean
  tracker: ProgressTracker
  logPath: string
  startedMs: number
  lastPersistMs: number
  cancelRequested: boolean
  finalized: boolean
  finished: Promise<WrapperJobStatus>
  localSharedAssetPlan?: sharedAssets.SharedAssetPublishPlan
}

export class WrapperJobManager implements ScopedWrapperJobClient {
  private readonly live = new Map<string, LiveJob>()
  private readonly submissionLedger = new jobHelpers.WrapperJobSubmissionLedger()
  private readonly reported = new Set<string>()
  private readonly listeners = new Set<(runId: string) => void>()
  private readonly finishListeners = new Set<(run: WrapperRun, status: WrapperJobStatus) => void>()
  private readonly agentDir: () => string
  private readonly maxConcurrent: number
  private readonly maxRemoteConcurrent: number
  private readonly resolveRemote:
    NonNullable<WrapperJobManagerOptions['resolveRemoteTarget']> | undefined
  private readonly resolveProjectForRun: WrapperJobManagerOptions['resolveProjectForRun']
  private readonly checkRemoteEnvironment: WrapperJobManagerOptions['checkRemoteEnvironment']
  private readonly checkLocalEnvironment: WrapperJobManagerOptions['checkLocalEnvironment']
  private readonly wrappersRoot: () => string
  private readonly discovery: WrapperCompositionDiscoveryOptions
  private readonly killGraceMs: number | undefined
  private readonly progressThrottleMs: number
  private readonly nextflowLaunch: WrapperJobManagerOptions['nextflowLaunch']
  private readonly captureRuntimeProvenance: typeof captureLocalRuntimeProvenance
  private readonly machinePhaseTimeouts: jobHelpers.ResolvedWrapperMachinePhaseTimeouts
  private readonly precheckSharedAssets: typeof sharedAssets.precheckSharedAssetsForJobStart
  private readonly startRemoteComposition: jobHelpers.StartRemoteCompositionFn

  constructor(options: WrapperJobManagerOptions = {}) {
    this.agentDir = options.agentDir ?? getPhiAgentDir
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT
    this.maxRemoteConcurrent = options.maxRemoteConcurrent ?? DEFAULT_MAX_REMOTE_CONCURRENT
    this.resolveRemote = options.resolveRemoteTarget
    this.resolveProjectForRun = options.resolveProjectForRun
    this.checkRemoteEnvironment = options.checkRemoteEnvironment
    this.checkLocalEnvironment = options.checkLocalEnvironment
    this.discovery = options.discovery ?? {}
    this.wrappersRoot =
      options.wrappersRoot ?? (() => this.discovery.sourceRoot ?? wrapperTreeDir(this.agentDir()))
    this.killGraceMs = options.killGraceMs
    this.progressThrottleMs = options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS
    this.nextflowLaunch = options.nextflowLaunch
    this.captureRuntimeProvenance =
      options.captureRuntimeProvenance ?? captureLocalRuntimeProvenance
    this.machinePhaseTimeouts = jobHelpers.resolveMachinePhaseTimeouts(options.machinePhaseTimeouts)
    this.precheckSharedAssets =
      options.precheckSharedAssets ?? sharedAssets.precheckSharedAssetsForJobStart
    this.startRemoteComposition = options.startRemoteComposition ?? startRemoteWrapperComposition
  }

  onChange(listener: (runId: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Called once when a run ends on its own (completed, failed or cancelled), not on shutdown. */
  onFinish(listener: (run: WrapperRun, status: WrapperJobStatus) => void): () => void {
    this.finishListeners.add(listener)
    return () => this.finishListeners.delete(listener)
  }

  private emitFinish(runId: string): void {
    const run = wrapperStore.readWrapperRun(runId, this.agentDir())
    const status = this.statusSync(runId)
    if (!run || !status) return
    for (const listener of this.finishListeners) {
      try {
        listener(run, status)
      } catch {
        /* A broken listener must not disturb a run. */
      }
    }
  }

  private emit(runId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(runId)
      } catch {
        /* A broken listener must not disturb a run. */
      }
    }
  }

  private catalogDiscoveryForProject(
    project: Project | null | undefined
  ): WrapperCompositionDiscoveryOptions {
    return {
      ...this.discovery,
      agentDir: this.agentDir(),
      ...(project?.location.kind === 'local' ? { projectDir: project.workingDirectory } : {})
    }
  }

  catalogDiscovery(originSessionId?: string): WrapperCompositionDiscoveryOptions {
    return this.catalogDiscoveryForProject(this.resolveProjectForRun?.(originSessionId))
  }
  resolveResourceHostContext(id?: string): ResourceHostContext {
    const base = { agentDir: this.agentDir(), originSessionId: id }
    return buildResourceHostContext(base, this.resolveProjectForRun, this.resolveRemote)
  }

  private reconcileSubmissionClaim(
    claim: jobHelpers.WrapperJobSubmissionClaim | undefined,
    requestId: string | undefined
  ): StartJobResult | undefined {
    if (!claim || claim.kind === 'acquired') return undefined
    if (claim.kind === 'in_flight') throw new jobHelpers.DuplicateWrapperJobRequestError(requestId!)
    if (claim.kind === 'failed') return { ok: false, error: claim.error }
    const status = this.statusSync(claim.runId)
    return status
      ? { ok: true, status }
      : { ok: false, error: `Wrapper run ${claim.runId} is no longer available.` }
  }

  private settleSubmissionResult(
    claim: jobHelpers.WrapperJobSubmissionClaim | undefined,
    result: StartJobResult,
    committed: boolean
  ): void {
    if (claim?.kind !== 'acquired') return
    if (result.ok) this.submissionLedger.markCommitted(claim.key, claim.token, result.status.runId)
    else if (committed) this.submissionLedger.markFailed(claim.key, claim.token, result.error)
    else this.submissionLedger.releasePreCommit(claim.key, claim.token)
  }

  async start(input: WrapperJobStartInput, control?: WrapperJobControl): Promise<StartJobResult> {
    jobHelpers.assertPreCommitJobControlActive(control)
    const requestId = jobHelpers.normalizeWrapperRequestId(input.requestId)
    const claim = requestId
      ? this.submissionLedger.claim(input.originSessionId, requestId)
      : undefined
    const replayed = this.reconcileSubmissionClaim(claim, requestId)
    if (replayed) return replayed
    const acquired = claim?.kind === 'acquired' ? claim : undefined
    let committed = false
    try {
      const result = await this.startRun(input, control, () => void (committed = true))
      this.settleSubmissionResult(acquired, result, committed)
      return result
    } catch (error) {
      this.settleSubmissionResult(acquired, { ok: false, error: errorMessage(error) }, committed)
      if (!committed && (control?.signal?.aborted || jobHelpers.isAbortError(error)))
        throw jobHelpers.markPreCommitAbortError(error)
      throw error
    }
  }

  private async startRun(
    input: WrapperJobStartInput,
    control: WrapperJobControl | undefined,
    onCommitPoint?: () => void
  ): Promise<StartJobResult> {
    const { id, overrides } = input
    const requestedWorkflow =
      input.workflow === undefined ? undefined : parseWrapperWorkflow(input.workflow)
    if (input.workflow !== undefined && !requestedWorkflow)
      return { ok: false, error: 'Invalid Wrapper workflow identity' }
    const workflow = requestedWorkflow
    const parsedResources = parseWrapperRunResources(input.resources)
    if (!parsedResources.ok) return { ok: false, error: parsedResources.error }
    const resources = parsedResources.resources
    let targetReason: string | undefined
    const projectContext = this.resolveProjectForRun?.(input.originSessionId)
    if (this.resolveProjectForRun && input.originSessionId && projectContext === undefined) {
      return { ok: false, error: '无法确认 Wrapper 请求所属的会话或项目，已拒绝本机执行。' }
    }
    const project = projectContext ?? undefined
    const entry = findWrapperCompositionEntry(id, this.catalogDiscoveryForProject(projectContext))
    if (!entry) return { ok: false, error: `Wrapper not found or disabled: ${id}` }
    if (project?.location.kind === 'ssh' && input.target === 'local') {
      const decision = chooseWrapperTarget({
        projectLocation: project.location,
        explicitTarget: 'local',
        resourceClass: 'standard',
        profiles: jobHelpers.compositionProfiles(false)
      })
      return { ok: false, error: decision.reason }
    }
    const shouldResolveRemote = input.target === 'remote' || project?.location.kind === 'ssh'
    let resolved: ResolvedRemoteTarget | undefined
    if (shouldResolveRemote) {
      if (!this.resolveRemote) {
        return {
          ok: false,
          error: 'Remote runs are not available: no HPC connection support here.'
        }
      }
      const target = this.resolveRemote({ originSessionId: input.originSessionId })
      if ('reason' in target) return { ok: false, error: target.reason }
      resolved = target
    }
    const remote = resolved !== undefined
    let environmentWarnings: string[] = []
    const profileExplicit = Boolean(input.profile || resolved?.target.hpc?.runtime)
    const profile =
      input.profile ??
      (resolved ? (resolved.target.hpc?.runtime ?? DEFAULT_REMOTE_RUNTIME) : 'docker')
    if (!(WRAPPER_EXECUTION_PROFILES as readonly string[]).includes(profile)) {
      return {
        ok: false,
        error: `Invalid profile: ${profile}. Must be one of ${WRAPPER_EXECUTION_PROFILES.join(', ')}.`
      }
    }
    const agentDir = this.agentDir()
    if (resolved && resolved.target.hpc?.runtime !== profile) {
      const currentHpc = resolved.target.hpc ?? { scheduler: 'local' as const }
      const switchingRuntime = Boolean(currentHpc.runtime && currentHpc.runtime !== profile)
      const nextHpc = {
        ...currentHpc,
        runtime: profile as RemoteContainerRuntime,
        ...(switchingRuntime ? { containerRuntimeBin: undefined } : {})
      }
      resolved = {
        ...resolved,
        target: {
          ...resolved.target,
          hpc: resolveRemoteHpcToolPaths(nextHpc, resolved.hostProfileId, agentDir)
        }
      }
    }
    const envCheckScope = jobHelpers.jobEnvironmentCheckScope(input.originSessionId, control)
    if (!resolved && this.checkLocalEnvironment) {
      const checked = await this.checkLocalEnvironment({
        profile: profile as WrapperExecutionProfile,
        ...envCheckScope
      })
      jobHelpers.assertJobControlActive(control)
      if (checked && 'blocked' in checked) return { ok: false, error: checked.blocked }
    }
    if (project) {
      const evaluated = await jobHelpers.evaluateProjectWrapperTarget({
        project,
        resolved,
        explicitTarget: input.target,
        profile: profile as WrapperExecutionProfile,
        profileExplicit,
        remote,
        envCheckScope,
        control,
        checkRemoteEnvironment: this.checkRemoteEnvironment
      })
      if (!evaluated.ok) return evaluated
      environmentWarnings = evaluated.environmentWarnings
      targetReason = evaluated.targetReason
    }
    const sharedReadRoots = sharedAssets.resolveSharedReadRootsForRun({
      remote,
      hostProfileId: resolved?.hostProfileId,
      agentDir
    })
    const validated = jobHelpers.resolveAndValidateWrapperParams({
      id,
      entry,
      overrides,
      remote,
      project,
      resolved,
      sharedReadRoots
    })
    if (!validated.ok) return validated
    const limit = remote ? this.maxRemoteConcurrent : this.maxConcurrent
    const running = [...this.live.values()].filter((job) => job.remote === remote).length
    if (running >= limit) {
      return {
        ok: false,
        error: `Too many ${remote ? 'remote ' : ''}wrapper runs are already running (limit ${limit}). Wait for one to finish or cancel it first.`
      }
    }
    const { params, inputs: inputReferences } = validated
    const baseRunInput = {
      entry,
      params,
      inputReferences,
      environmentWarnings,
      profile,
      targetReason,
      originSessionId: input.originSessionId,
      originAgentRunId: input.originAgentRunId,
      ...(workflow ? { workflow } : {}),
      continueWhenDone: input.continueWhenDone,
      ...(resources ? { resources } : {}),
      agentDir
    }
    const precheck = await jobHelpers.runSharedAssetPrecheckWithTimeout({
      precheck: this.precheckSharedAssets,
      baseRunInput,
      resolved,
      control,
      timeoutMs: this.machinePhaseTimeouts.precheckMs
    })
    if (precheck.action === 'blocked') return { ok: false, error: precheck.error }
    if (precheck.action === 'reused') {
      const reusedStatus = storedStatus.readStoredJobStatus(precheck.runId, agentDir)
      if (!reusedStatus) {
        return { ok: false, error: `Wrapper run ${precheck.runId} is no longer available.` }
      }
      onCommitPoint?.()
      this.emit(precheck.runId)
      this.emitFinish(precheck.runId)
      return { ok: true, status: reusedStatus }
    }
    const localSharedAssetPlan = precheck.localPlan
    // Remote runs keep the remote host's nextflow.
    let launch: nfLaunch.NextflowLaunch | undefined
    if (!resolved) {
      const found = await nfLaunch.resolveNextflowLaunch({
        ...this.nextflowLaunch,
        profile,
        wrapperId: id,
        ...envCheckScope
      })
      jobHelpers.assertJobControlActive(control)
      if (!found.ok) return { ok: false, error: found.error }
      launch = found.launch
      if (launch.source === 'host') {
        environmentWarnings = [
          ...environmentWarnings,
          `${nfLaunch.describeNextflowLaunch(launch)}：不是 Phi 管理的环境，结果不保证可复现`
        ]
      }
    }

    const localRuntimeProvenance = launch
      ? await jobHelpers.captureRuntimeProvenanceWithTimeout({
          capture: this.captureRuntimeProvenance,
          launch,
          profile,
          wrapperMainNf: join(entry.wrapperDir, 'main.nf'),
          timeoutMs: this.machinePhaseTimeouts.provenanceMs,
          parentSignal: control?.signal
        })
      : undefined

    // Last synchronous gate before accepting and persisting an independent background job.
    jobHelpers.assertJobControlActive(control)
    if (!resolved) {
      const block = jobHelpers.checkLocalResearchQcLaunchBlock({
        entry,
        params,
        liveLocalJobs: [...this.live.values()].filter((job) => !job.remote)
      })
      if (block) return { ok: false, error: block }
    }
    let run: WrapperRun
    try {
      run = runRecord.startCompositionRun({
        ...baseRunInput,
        environmentWarnings,
        ...(launch ? { nextflow: nfLaunch.nextflowLaunchRecord(launch) } : {}),
        ...jobHelpers.remoteRunMeta(resolved)
      })
    } catch (error) {
      return { ok: false, error: `Could not record the run: ${errorMessage(error)}` }
    }
    onCommitPoint?.()

    if (localRuntimeProvenance) {
      try {
        wrapperStore.writeWrapperRuntimeProvenance(run.runId, localRuntimeProvenance, agentDir)
      } catch {
        // Runtime provenance is best-effort and must never block execution.
      }
    }
    const logPath = join(wrapperStore.getWrapperRunsDir(agentDir), run.runId, storedStatus.LOG_FILE)
    writeFileSync(logPath, '')
    const tracker = createProgressTracker({
      total: countDagProcesses(readWrapperCompositionDag(id, this.discovery))
    })

    const jobRef: { current?: LiveJob } = {}
    let launchFailed = false
    const onOutput = (chunk: string): void => {
      if (launchFailed || jobRef.current?.finalized) return
      appendFileSync(logPath, chunk)
      tracker.push(chunk)
      if (jobRef.current) this.persistProgress(jobRef.current)
    }
    for (const warning of environmentWarnings) onOutput(`警告：${warning}\n`)
    if (launch?.source === 'managed') onOutput(`${nfLaunch.describeNextflowLaunch(launch)}\n`)

    let proc: WrapperProcess
    try {
      proc = resolved
        ? await jobHelpers.startRemoteCompositionWithTimeout({
            start: this.startRemoteComposition,
            timeoutMs: this.machinePhaseTimeouts.submitMs,
            options: {
              runId: run.runId,
              entry,
              params,
              inputReferences,
              profile,
              target: resolved.target,
              wrappersRoot: this.wrappersRoot(),
              hostProfileId: resolved.hostProfileId,
              agentDir,
              ...(sharedReadRoots.length > 0 ? { readOnlyBindMounts: sharedReadRoots } : {}),
              ...(resources ? { resources } : {}),
              onOutput,
              onSnapshot: (snapshot) => {
                if (!launchFailed && !jobRef.current?.finalized)
                  this.saveSnapshot(run.runId, snapshot)
              },
              killGraceMs: this.killGraceMs
            }
          })
        : startWrapperComposition(entry.wrapperDir, params, profile as WrapperExecutionProfile, {
            launch: jobHelpers.requireLaunch(launch),
            onOutput,
            killGraceMs: this.killGraceMs,
            ...(sharedReadRoots.length > 0 ? { readOnlyBindMounts: sharedReadRoots } : {}),
            ...(resources ? { resources } : {})
          })
    } catch (error) {
      launchFailed = true
      const output = errorMessage(error)
      if (resolved && isContainerOrEnvironmentFailureLog(output)) {
        try {
          invalidateCapabilityProfilesForHost(resolved.target.connection.host, agentDir)
        } catch {
          // Best-effort cache invalidation.
        }
      }
      runRecord.finishCompositionRun({
        run,
        entry,
        params,
        outcome: 'failed',
        exitCode: -1,
        output,
        missingOutputs: [],
        agentDir
      })
      this.emit(run.runId)
      return { ok: false, error: `Could not start Nextflow: ${output}` }
    }
    if (resolved && input.profile) {
      try {
        saveHostPreferredWrapperRuntime(
          resolved.hostProfileId,
          profile as RemoteContainerRuntime,
          agentDir
        )
      } catch {
        // Persisting the host's preferred runtime is best-effort and must not block the run.
      }
    }

    const started = this.trackJob({
      run,
      entry,
      params,
      proc,
      remote,
      tracker,
      logPath,
      localSharedAssetPlan
    })
    jobRef.current = started
    this.emit(run.runId)
    return { ok: true, status: this.liveStatus(started) }
  }

  private trackJob(
    input: Pick<
      LiveJob,
      | 'run'
      | 'entry'
      | 'params'
      | 'proc'
      | 'remote'
      | 'tracker'
      | 'logPath'
      | 'localSharedAssetPlan'
    >
  ): LiveJob {
    const job: LiveJob = {
      ...input,
      startedMs: Date.now(),
      lastPersistMs: 0,
      cancelRequested: false,
      finalized: false,
      finished: Promise.resolve(undefined as never)
    }
    this.live.set(input.run.runId, job)
    job.finished = input.proc.done.then((result) => this.finalize(job, result))
    return job
  }

  private saveSnapshot(runId: string, snapshot: RemoteJobSnapshot): void {
    try {
      runRecord.writeCompositionRemoteSnapshot(runId, snapshot, this.agentDir())
    } catch {
      // The snapshot only matters for resuming after a restart; never disturb the run for it.
    }
  }

  /**
   * Startup: picks up every remote run an earlier session left going and watches it to the
   * end. A run that cannot be reattached (connection removed, host unreachable at startup)
   * is recorded `lost` — its outcome is unknown, not a failure. Returns how many were adopted.
   */
  async adoptRemoteRuns(onlyRunId?: string): Promise<number> {
    const agentDir = this.agentDir()
    let adopted = 0
    for (const run of wrapperStore.listWrapperRuns(agentDir)) {
      if (onlyRunId && run.runId !== onlyRunId) continue
      if (this.live.has(run.runId) || !runRecord.isResumableRemoteRun(run, agentDir)) continue
      const entry = findWrapperCompositionEntry(run.wrapper.canonicalId, this.discovery)
      const snapshot = runRecord.readCompositionRemoteSnapshot(run.runId, agentDir)
      const resolved = this.resolveRemote?.({
        projectId: run.remote?.projectId,
        connectionId: run.remote?.connectionId
      }) ?? { reason: 'Remote runs are not available.' }
      if (!entry || !snapshot || 'reason' in resolved) {
        const reason = !entry
          ? '重启后找不到 Wrapper 定义，无法核对远端运行'
          : !snapshot
            ? '重启后缺少远端运行快照'
            : 'reason' in resolved
              ? resolved.reason
              : '无法核对远端运行'
        runRecord.markCompositionRunLost(run, agentDir, reason)
        this.emit(run.runId)
        continue
      }
      const expectedRunDir = `${resolved.target.workspaceRoot.replace(/\/+$/, '')}/wrappers/runs/${run.runId}`
      if (
        snapshot.runId !== run.runId ||
        snapshot.remoteRunDir !== expectedRunDir ||
        run.remote?.projectId !== resolved.projectId ||
        run.remote?.hostProfileId !== resolved.hostProfileId ||
        run.remote?.connectionId !== resolved.connectionId ||
        run.remote?.workspaceRoot !== resolved.target.workspaceRoot ||
        run.remote?.host !== resolved.target.connection.host ||
        run.remote?.runDir !== expectedRunDir
      ) {
        runRecord.markCompositionRunLost(run, agentDir, '远端运行快照与项目绑定的主机或目录不一致')
        this.emit(run.runId)
        continue
      }

      const logPath = join(
        wrapperStore.getWrapperRunsDir(agentDir),
        run.runId,
        storedStatus.LOG_FILE
      )
      const tracker = createProgressTracker({
        total: countDagProcesses(readWrapperCompositionDag(run.wrapper.canonicalId, this.discovery))
      })
      // The local log holds everything delivered before the restart; replay it so counts carry on.
      tracker.push(storedStatus.readTail(logPath, Number.MAX_SAFE_INTEGER))
      const proc = attachRemoteWrapperComposition({
        snapshot,
        entry,
        target: resolved.target,
        onOutput: (chunk) => {
          const job = this.live.get(run.runId)
          if (job?.finalized) return
          appendFileSync(logPath, chunk)
          tracker.push(chunk)
          if (job) this.persistProgress(job)
        },
        onSnapshot: (next) => {
          if (!this.live.get(run.runId)?.finalized) this.saveSnapshot(run.runId, next)
        },
        onStatus: (status) => {
          const job = this.live.get(run.runId)
          if (job?.finalized || status.outcome !== 'running') return
          if (!job || job.run.state !== 'lost' || job.cancelRequested) return
          try {
            job.run = runRecord.markCompositionRunRunning(job.run, agentDir)
            this.emit(run.runId)
          } catch {
            // Reconciliation evidence remains valid even if local persistence fails.
          }
        },
        killGraceMs: this.killGraceMs
      })
      this.trackJob({ run, entry, params: snapshot.params, proc, remote: true, tracker, logPath })
      this.emit(run.runId)
      adopted += 1
    }
    return adopted
  }

  private persistProgress(job: LiveJob): void {
    const now = Date.now()
    if (job.finalized || now - job.lastPersistMs < this.progressThrottleMs) return
    job.lastPersistMs = now
    try {
      job.run = {
        ...job.run,
        progress: job.tracker.snapshot(),
        updatedAt: new Date(now).toISOString()
      }
      wrapperStore.writeWrapperRun(job.run, this.agentDir())
      this.emit(job.run.runId)
    } catch {
      // Progress is advisory; never disturb the run for it.
    }
  }

  private async finalize(job: LiveJob, result: WrapperRunResult): Promise<WrapperJobStatus> {
    const runId = job.run.runId
    if (job.finalized) return this.statusSync(runId) as WrapperJobStatus
    // Set before any await: a second finalize (or shutdown) must never run the gate twice.
    job.finalized = true
    // Phi let go of a remote run that carries on remotely; its record stays `running` so the
    // next start can pick it up again.
    if (result.detached) {
      this.live.delete(runId)
      return this.statusSync(runId) as WrapperJobStatus
    }

    const missing = result.remote
      ? result.remote.missingOutputs
      : result.success
        ? findMissingPrimaryOutputs(job.entry.manifest, job.params, job.entry.componentDir)
        : []
    const assertionFailures =
      !result.remote && result.success && missing.length === 0
        ? findFailedOutputAssertions(job.entry.manifest, job.params, job.entry.componentDir)
        : []
    const allMissing = [...missing, ...assertionFailures]
    let outcome: runRecord.CompositionRunOutcome = result.cancelled
      ? 'cancelled'
      : result.lost
        ? 'lost'
        : result.success && allMissing.length === 0
          ? 'completed'
          : 'failed'
    let researchQc
    if (!job.remote && declaresResearchQc(job.entry.manifest)) {
      researchQc = await localResearchOutcome(
        job.entry,
        job.params,
        job.run.outDir,
        outcome,
        result.exitCode,
        allMissing
      )
      if (job.cancelRequested) {
        outcome = 'cancelled'
        researchQc = undefined
      } else if (researchQc?.disposition === 'invalid') outcome = 'failed'
    }
    const runSharedAssets = sharedAssets.finalizeRunSharedAssets({
      remote: job.remote,
      outcome,
      plan: job.localSharedAssetPlan,
      logPath: job.logPath,
      resultSharedAssets: result.sharedAssets
    })
    const finalOutput = result.output || job.tracker.tail()
    if (
      job.remote &&
      outcome === 'failed' &&
      job.run.remote?.host &&
      isContainerOrEnvironmentFailureLog(finalOutput)
    ) {
      const agentDir = this.agentDir()
      try {
        invalidateCapabilityProfilesForHost(job.run.remote.host, agentDir)
      } catch {
        // Best-effort cache invalidation.
      }
      if (
        job.run.remote.hostProfileId &&
        isRuntimeUnavailableFailureLog(finalOutput) &&
        readHostPreferredWrapperRuntime(job.run.remote.hostProfileId, agentDir) === job.run.profile
      ) {
        try {
          saveHostPreferredWrapperRuntime(job.run.remote.hostProfileId, null, agentDir)
        } catch {
          // Best-effort preference cleanup.
        }
      }
    }
    try {
      runRecord.finishCompositionRun({
        run: job.run,
        entry: job.entry,
        params: job.params,
        outcome,
        exitCode: result.exitCode,
        output: finalOutput,
        missingOutputs: allMissing,
        progress: job.tracker.snapshot(),
        ...(researchQc ? { researchQc } : {}),
        ...(runSharedAssets ? { sharedAssets: runSharedAssets } : {}),
        // A remote run's outputs are on the cluster, out of reach of a local existsSync.
        ...(result.remote ? { outputs: result.remote.outputs } : job.remote ? { outputs: [] } : {}),
        agentDir: this.agentDir()
      })
    } catch {
      // The run itself is over; a store problem only costs the record.
    }
    this.live.delete(runId)
    this.emit(runId)
    this.emitFinish(runId)
    return this.statusSync(runId) as WrapperJobStatus
  }

  private liveStatus(job: LiveJob): WrapperJobStatus {
    return {
      runId: job.run.runId,
      wrapperId: job.run.wrapper.canonicalId,
      state: job.run.state,
      profile: job.run.profile,
      ...(job.run.targetReason ? { targetReason: job.run.targetReason } : {}),
      outDir: job.run.outDir,
      startedAt: job.run.startedAt,
      elapsedSeconds: Math.max(0, Math.round((Date.now() - job.startedMs) / 1000)),
      progress: job.tracker.snapshot(),
      logTail: isResearchQcGated(job.run) ? '' : job.tracker.tail(storedStatus.LOG_TAIL_CHARS),
      ...(job.run.researchQc ? { researchQc: job.run.researchQc } : {}),
      ...(job.run.researchQcExpected ? { researchQcExpected: true } : {}),
      ...storedStatus.remoteField(job.run)
    }
  }

  /** Live snapshot when the run is in flight, otherwise what is on disk. */
  statusSync(runId: string): WrapperJobStatus | undefined {
    const job = this.live.get(runId)
    if (job) return this.liveStatus(job)

    return storedStatus.readStoredJobStatus(runId, this.agentDir())
  }

  async status(runId: string): Promise<WrapperJobStatus | undefined> {
    return this.noteReported(this.statusSync(runId))
  }

  /**
   * True once an agent has been handed this run's final outcome (through `wait` or
   * `status`). Finishing on its own does not count. Used so Phi does not wake a
   * conversation to announce a result the agent already reported in the same turn.
   */
  hasBeenReported(runId: string): boolean {
    return this.reported.has(runId)
  }

  hasActiveForOrigin(matchesOriginSession: (originSessionId: string) => boolean): boolean {
    for (const job of this.live.values()) {
      if (
        !job.finalized &&
        job.run.originSessionId &&
        matchesOriginSession(job.run.originSessionId)
      ) {
        return true
      }
    }
    return false
  }

  private noteReported(status: WrapperJobStatus | undefined): WrapperJobStatus | undefined {
    if (status && TERMINAL_RUN_STATES.includes(status.state)) this.reported.add(status.runId)
    return status
  }

  async list(limit = 10, ownsRun?: (runId: string) => boolean): Promise<WrapperJobSummary[]> {
    const runs = wrapperStore
      .listWrapperRuns(this.agentDir())
      .filter((run) => run.origin === 'composition' && (!ownsRun || ownsRun(run.runId)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, limit))
    return runs.map((stored) => {
      const run = this.live.get(stored.runId)?.run ?? stored
      return {
        runId: run.runId,
        wrapperId: run.wrapper.canonicalId,
        state: run.state,
        ...(run.startedAt ? { startedAt: run.startedAt } : {}),
        elapsedSeconds: storedStatus.elapsedSeconds(run)
      }
    })
  }

  async cancel(runId: string, control?: WrapperJobControl): Promise<CancelJobResult> {
    jobHelpers.assertJobControlActive(control)
    let job = this.live.get(runId)
    if (!job) {
      const stored = wrapperStore.readWrapperRun(runId, this.agentDir())
      if (stored?.origin === 'composition' && stored.remote && stored.state === 'lost') {
        await this.adoptRemoteRuns(runId)
        job = this.live.get(runId)
      }
      if (!job && stored?.remote && ['completed', 'failed', 'cancelled'].includes(stored.state)) {
        const status = this.statusSync(runId)
        if (status) return { ok: true, status }
      }
    }
    if (!job) {
      const stored = wrapperStore.readWrapperRun(runId, this.agentDir())
      return {
        ok: false,
        error: stored
          ? `Run ${runId} is not running (state: ${stored.state}); nothing to cancel.`
          : `Run not found: ${runId}`
      }
    }
    jobHelpers.assertJobControlActive(control)
    if (!job.cancelRequested) {
      job.cancelRequested = true
      try {
        job.run = runRecord.markCompositionRunCancelling(job.run, this.agentDir())
      } catch {
        // The kill below is what matters.
      }
      job.proc.cancel()
      this.emit(runId)
    }
    return { ok: true, status: this.liveStatus(job) }
  }

  async cancelMatching(predicate: (run: WrapperRun) => boolean): Promise<string[]> {
    const targets = [...this.live.values()].filter((job) => !job.finalized && predicate(job.run))
    const results = await Promise.allSettled(targets.map((job) => this.cancel(job.run.runId)))
    return targets
      .filter((_, index) => results[index]?.status === 'fulfilled' && results[index].value.ok)
      .map((job) => job.run.runId)
  }

  async cancelScope(scope: WrapperJobCancelScopeInput): Promise<WrapperJobCancelScopeResult> {
    const origin = scope.originSessionId?.trim()
    const agentRunId = scope.agentRunId?.trim()
    if (!scope.matchesOriginSession && !origin && !agentRunId) return { cancelledRunIds: [] }
    const cancelledRunIds = await this.cancelMatching((run) => {
      const sessionOk = scope.matchesOriginSession
        ? Boolean(run.originSessionId && scope.matchesOriginSession(run.originSessionId))
        : origin
          ? run.originSessionId === origin
          : true
      return sessionOk && (!agentRunId || run.originAgentRunId === agentRunId)
    })
    return { cancelledRunIds }
  }

  async wait(
    runId: string,
    timeoutMs: number,
    control?: WrapperJobControl
  ): Promise<WrapperJobStatus | undefined> {
    jobHelpers.assertJobControlActive(control)
    const job = this.live.get(runId)
    if (!job) return this.noteReported(this.statusSync(runId))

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
      const outcome = await Promise.race([job.finished, timeout, aborted])
      jobHelpers.assertJobControlActive(control)
      return this.noteReported(outcome === 'timeout' ? this.statusSync(runId) : outcome)
    } finally {
      if (timer) clearTimeout(timer)
      control?.signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * App is quitting: detach remote watchers without signalling their jobs;
   * stop only local child processes before the main process exits.
   */
  shutdown(): void {
    for (const job of [...this.live.values()]) {
      if (job.finalized) continue
      job.finalized = true
      if (job.remote && job.proc.detach) {
        // A remote run outlives the app: stop watching it, leave it running, and keep its
        // record as it is so the next start reattaches (see adoptRemoteRuns).
        job.proc.detach()
        this.live.delete(job.run.runId)
        continue
      }
      job.proc.cancel()
      try {
        runRecord.finishCompositionRun({
          run: job.run,
          entry: job.entry,
          params: job.params,
          outcome: 'cancelled',
          exitCode: -1,
          output: job.tracker.tail(),
          missingOutputs: [],
          progress: job.tracker.snapshot(),
          agentDir: this.agentDir()
        })
      } catch {
        // Best effort: startup reconciliation marks anything left over as lost.
      }
      this.live.delete(job.run.runId)
    }
    killAllWrapperProcesses()
  }
}
