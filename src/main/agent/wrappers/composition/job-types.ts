import type { WrapperOutputRecord, WrapperRunState, WrapperWorkflow } from '../types'
import type { PhiToolResult } from '../../engine/types'
import type { RemoteTarget } from './remote-job'
import type { RunProgress } from './progress'
import type { WrapperRunSharedAssetsSummary } from '../../../../shared/sharedReferenceTypes'
import type { WrapperResearchQc } from '../../../../shared/wrapperResearchQcTypes'

/**
 * Background wrapper jobs. The job manager lives in the main process (a job
 * must outlive any chat session, and the worker is stopped when idle); the
 * worker's agent tools reach it through {@link WrapperJobClient}, which is
 * implemented directly by the manager and, across the process boundary, by
 * `createHostJobClient`.
 */

export interface WrapperJobStatus {
  runId: string
  wrapperId: string
  state: WrapperRunState
  profile: string
  targetReason?: string
  outDir: string
  startedAt?: string
  completedAt?: string
  elapsedSeconds: number
  exitCode?: number
  progress: RunProgress
  /** Newest output, at most ~4000 characters. */
  logTail: string
  /** Set once the run has ended. */
  outputs?: WrapperOutputRecord[]
  missingOutputs?: string[]
  /** Set for a run on a remote host; `outDir` and output paths are then paths on that host. */
  remote?: { host: string; runDir: string }
  /** Set when the wrapper declares a `research_qc` output: this run is QC-gated. */
  researchQcExpected?: true
  /** Host-verified research QC verdict; absent means no local verification happened. */
  researchQc?: WrapperResearchQc
  /** Shared reference assets reused or published by this run. */
  sharedAssets?: WrapperRunSharedAssetsSummary
}

export interface WrapperJobSummary {
  runId: string
  wrapperId: string
  state: WrapperRunState
  startedAt?: string
  elapsedSeconds: number
}

export type StartJobResult = { ok: true; status: WrapperJobStatus } | { ok: false; error: string }
export type CancelJobResult = { ok: true; status: WrapperJobStatus } | { ok: false; error: string }

/** Main-owned admission only. Accepted background jobs no longer depend on this chat call. */
export interface WrapperJobControl {
  signal?: AbortSignal
  assertCurrent?: () => void
}

export interface WrapperJobClient {
  start(
    input: {
      id: string
      overrides: Record<string, unknown>
      /** Omitted means the target's default: docker locally, the connection's runtime on a remote. */
      profile?: string
      /** Where to run. Default `local`; `remote` uses the project's saved HPC connection. */
      target?: 'local' | 'remote'
      /** The runtime session whose agent started this run; used to tell that conversation when it ends. */
      originSessionId?: string
      workflow?: WrapperWorkflow
      /** `false` opts out of waking that conversation when the run ends. Anything else means yes. */
      continueWhenDone?: boolean
      /** cpus/memory/time for every process, over the wrapper's defaults. Validated by the manager. */
      resources?: unknown
    },
    control?: WrapperJobControl
  ): Promise<StartJobResult>
  status(runId: string): Promise<WrapperJobStatus | undefined>
  /** Newest first. */
  list(limit?: number, ownsRun?: (runId: string) => boolean): Promise<WrapperJobSummary[]>
  cancel(runId: string, control?: WrapperJobControl): Promise<CancelJobResult>
  /** Resolves with the status once the run ends or `timeoutMs` passes, whichever is first. */
  wait(
    runId: string,
    timeoutMs: number,
    control?: WrapperJobControl
  ): Promise<WrapperJobStatus | undefined>
}

export interface WrapperCatalogClient {
  search(query: string): Promise<PhiToolResult>
  inspect(id: string): Promise<PhiToolResult>
}

export type WrapperHostClient = WrapperJobClient & WrapperCatalogClient

export const WRAPPER_CATALOG_HOST_METHODS = {
  search: 'wrapperCatalog.search',
  inspect: 'wrapperCatalog.inspect'
} as const

export const WRAPPER_JOB_HOST_METHODS = {
  start: 'wrapperJob.start',
  status: 'wrapperJob.status',
  list: 'wrapperJob.list',
  cancel: 'wrapperJob.cancel',
  wait: 'wrapperJob.wait'
} as const

export type ResourceHostContext =
  | { agentDir: string; remote: false }
  | {
      agentDir: string
      remote: true
      hostProfileId: string
      remoteTarget: RemoteTarget
    }

export interface ResourceHostContextProvider {
  resolveResourceHostContext(originSessionId?: string): ResourceHostContext
}

/** States in which a run has ended for good. */
export const TERMINAL_RUN_STATES: readonly WrapperRunState[] = [
  'completed',
  'failed',
  'cancelled',
  'lost'
]
