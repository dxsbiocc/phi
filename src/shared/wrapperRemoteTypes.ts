/**
 * How Phi should run wrappers on one HPC login host. Lives in shared/ because
 * the main process builds the Nextflow launch from it and the settings screen
 * edits it. Holds no secrets.
 */

import type { WrapperMirrorSettings } from './wrapperMirrorTypes'

/** Supported HPC job schedulers mapped to Nextflow native `process.executor`. */
export type ClusterSchedulerKind = 'slurm' | 'pbspro' | 'pbs' | 'lsf' | 'sge'

/** All remote execution schedulers: direct on host (`local`) or a cluster scheduler. */
export type RemoteScheduler = 'local' | ClusterSchedulerKind

/** Runtime-detected role of a host environment. */
export type HostEnvironmentRole = 'hpc-login' | 'hpc-compute' | 'workstation' | 'unknown'

export const CLUSTER_SCHEDULER_KINDS: readonly ClusterSchedulerKind[] = [
  'slurm',
  'pbspro',
  'pbs',
  'lsf',
  'sge'
] as const

export const REMOTE_SCHEDULER_KINDS: readonly RemoteScheduler[] = [
  'local',
  ...CLUSTER_SCHEDULER_KINDS
] as const

export function isClusterSchedulerKind(value: unknown): value is ClusterSchedulerKind {
  return typeof value === 'string' && (CLUSTER_SCHEDULER_KINDS as readonly string[]).includes(value)
}

export function isRemoteScheduler(value: unknown): value is RemoteScheduler {
  return value === 'local' || isClusterSchedulerKind(value)
}

/** The `-profile` used on the cluster; each wrapper's nextflow.config defines all three. */
export type RemoteContainerRuntime = 'singularity' | 'conda' | 'docker'

export interface RemoteHpcSettings {
  /**
   * Cluster scheduler (`slurm`, `pbspro`, `pbs`, `lsf`, `sge`): Nextflow submits every process
   * through that native Nextflow executor.
   * `local`: processes run on the host Nextflow itself runs on (a single big node).
   */
  scheduler: RemoteScheduler
  /**
   * Where the Nextflow head process runs. `login` (default): started on the login node and left
   * running there. `sbatch`: submitted as a Slurm job of its own, for sites that do not allow
   * long-lived processes on login nodes.
   */
  controller?: RemoteController
  /**
   * Extra `sbatch` flags for the head job when `controller` is `sbatch`, e.g.
   * `--time=7-00:00:00 --mem=8G`. They come last, so they override Phi's defaults.
   */
  controllerOptions?: string
  /** Where tools come from on the cluster. Defaults to singularity. */
  runtime?: RemoteContainerRuntime
  /** Slurm partition (`process.queue`). */
  queue?: string
  /** Slurm account, passed as `--account`. */
  account?: string
  /** Extra `sbatch` flags for every job, e.g. `--qos=normal`. */
  clusterOptions?: string
  /** Most jobs Nextflow keeps queued at once (`executor.queueSize`). */
  queueSize?: number
  /** Shared, writable directory where Singularity images are cached between runs. */
  singularityCacheDir?: string
  /**
   * Optional shared writable root for host-level read-only wrapper bundles (defaults to `~/.phi`).
   * Useful on clusters where `$HOME` has tight quota and a shared data filesystem should be used.
   */
  remoteCacheRoot?: string
  /** Absolute path of the launcher when `nextflow` is not on the login shell's PATH. */
  nextflowBin?: string
  /** Absolute path of Docker or Singularity/Apptainer when this host-level override should win over PATH detection. */
  containerRuntimeBin?: string
  /** Absolute path of micromamba when this host-level override or Phi-managed binary backs `-profile conda`. */
  micromambaBin?: string
  /** Shell lines run before Nextflow starts, e.g. `module load nextflow java`. */
  setupCommands?: string[]
  /**
   * Optional per-host container registry and Conda channel mirror overrides.
   * Empty/omitted fields inherit global defaults; `'direct'` disables an inherited mirror.
   */
  mirrors?: WrapperMirrorSettings
  /**
   * Nextflow config appended to every run on this connection, for what only this site
   * needs — e.g. `process.conda = '/shared/envs/rnaseq'` on a cluster whose compute
   * nodes cannot download environments. Per-run resources still take precedence.
   */
  nextflowConfig?: string
}

export type RemoteController = 'login' | 'sbatch' | 'batch'

export function isBatchController(controller: RemoteController | undefined): boolean {
  return controller === 'batch' || controller === 'sbatch'
}

export const DEFAULT_REMOTE_RUNTIME: RemoteContainerRuntime = 'singularity'
