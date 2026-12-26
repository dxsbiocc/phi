import type { Project } from '../../projects'
import type { ResolvedRemoteTarget } from '../remote-connection-resolver'
import type { WrapperTargetDoctorSnapshot } from '../target-policy'
import type { captureLocalRuntimeProvenance } from '../runtime-provenance'
import type { WrapperRun } from '../types'
import type * as jobHelpers from './job-helpers'
import type { WrapperCompositionDiscoveryOptions, WrapperCompositionEntry } from './discovery'
import type * as nfLaunch from './nextflow-launch'
import type { WrapperExecutionProfile, WrapperProcess } from './executor'
import type { WrapperJobStatus } from './job-types'
import type { ProgressTracker } from './progress'
import type * as sharedAssets from './shared-assets'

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
    requiresContainer?: boolean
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

export interface LiveJob {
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
