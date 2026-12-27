import {
  isBatchController,
  type ClusterSchedulerKind,
  type RemoteHpcSettings,
  type RemoteScheduler
} from '../../../../shared/wrapperRemoteTypes'
import { MIN_NEXTFLOW_VERSION, nextflowTooOldMessage } from './nextflow-version'
import type { ResolvedWrapperMirrors } from '../../../../shared/wrapperMirrorTypes'
import { buildContainerMirrorNextflowConfig } from './mirror-config'
import { buildResourceConfig, type WrapperRunResources } from './resources'
import { LOG_STDERR, LOG_STDOUT } from '../executor-remote'
import { formatNextflowMemoryCap } from '../local-preflight'
import { shellQuote } from '../remote-ssh-session'
import { shellPathDirExpr, shellPathExpr } from '../../remote-tool-resolution'

/**
 * Pure builders for running a composition wrapper on an HPC login host: where
 * everything lives on the remote, the run-level Nextflow config that points
 * processes at the scheduler, and the launch script. No I/O, so all of it is
 * unit-testable and none of it needs a cluster.
 */

export interface RemoteRunLayout {
  /** `<root>/wrappers/runs/<runId>`: params, config, launch script, logs, work dir and results. */
  runDir: string
  /** `<root>/wrappers/bundles/<hash>`: the shipped wrapper source tree, shared by every run of that version. */
  bundleDir: string
  /** The wrapper's own component inside the bundle; Nextflow starts here, like the local runner does. */
  componentDir: string
  paramsFile: string
  configFile: string
  workDir: string
  /** Default `outdir` for the run when the caller did not choose one. */
  outDir: string
}

function trimTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, '')
}

/** Project-local Copy-on-Write override directory for a customized wrapper component. */
export function remoteOverrideComponentDir(
  workspaceRoot: string,
  componentRelPath: string
): string {
  const cleanRel = componentRelPath.replace(/^\/+|\/+$/g, '')
  if (!cleanRel || /[\r\n\0]/.test(cleanRel) || cleanRel.split('/').includes('..')) {
    throw new Error(`Invalid component relative path for override: ${componentRelPath}`)
  }
  return `${trimTrailingSlashes(workspaceRoot)}/wrappers/overrides/${cleanRel}`
}

function isSafeAbsoluteRemotePath(value: string | undefined): value is string {
  if (!value) return false
  const trimmed = value.trim()
  return trimmed.startsWith('/') && !/[\r\n\0]/.test(trimmed) && !trimmed.split('/').includes('..')
}

/**
 * Resolves the remote shared read-only bundles directory:
 * 1) explicit `remoteCacheRoot/wrappers/bundles`
 * 2) host-level `<remoteHome>/.phi/wrappers/bundles`
 * 3) fallback `<workspaceRoot>/wrappers/bundles`
 */
export function remoteSharedBundlesRoot(input: {
  remoteCacheRoot?: string
  remoteHome?: string
  workspaceRoot: string
}): string {
  if (isSafeAbsoluteRemotePath(input.remoteCacheRoot)) {
    return `${trimTrailingSlashes(input.remoteCacheRoot.trim())}/wrappers/bundles`
  }
  if (isSafeAbsoluteRemotePath(input.remoteHome)) {
    return `${trimTrailingSlashes(input.remoteHome.trim())}/.phi/wrappers/bundles`
  }
  return `${trimTrailingSlashes(input.workspaceRoot)}/wrappers/bundles`
}

/** All remote paths are POSIX, whatever OS Phi itself runs on. */
export function remoteRunLayout(input: {
  workspaceRoot: string
  runId: string
  bundleHash: string
  componentRelPath: string
  /** Optional shared bundles root (defaults to `<workspaceRoot>/wrappers/bundles`). */
  bundlesRoot?: string
  /** Optional project-local Copy-on-Write override directory for the component. */
  overrideComponentDir?: string
}): RemoteRunLayout {
  const root = trimTrailingSlashes(input.workspaceRoot)
  const runDir = `${root}/wrappers/runs/${input.runId}`
  const bundlesBase = input.bundlesRoot
    ? trimTrailingSlashes(input.bundlesRoot)
    : `${root}/wrappers/bundles`
  const bundleDir = `${bundlesBase}/${input.bundleHash}`
  const componentDir = input.overrideComponentDir
    ? trimTrailingSlashes(input.overrideComponentDir)
    : `${bundleDir}/${input.componentRelPath}`
  return {
    runDir,
    bundleDir,
    componentDir,
    paramsFile: `${runDir}/params.json`,
    configFile: `${runDir}/phi_remote.config`,
    workDir: `${runDir}/work`,
    outDir: `${runDir}/results`
  }
}

/** A relative outdir is anchored in the run directory; an absolute one is the caller's choice. */
export function resolveRemoteOutDir(outdir: unknown, runDir: string): string {
  if (typeof outdir !== 'string' || outdir === '') return `${runDir}/results`
  return outdir.startsWith('/') ? outdir : `${runDir}/${outdir}`
}

/** A Groovy single-quoted string literal. */
function groovyString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

export const REMOTE_HOST_RESOURCES_PREFIX = 'PHI_REMOTE_HOST_RESOURCES='
export const REMOTE_CONDA_TOOL_PREFIX = 'PHI_REMOTE_CONDA_TOOL='

export type RemoteCondaTool = 'conda' | 'mamba' | 'micromamba'

export interface RemoteHostResources {
  cpuCount: number
  memAvailableBytes: number
}

export interface RemoteAutoResourceLimits {
  cpus: number
  memory: string
}

export interface RemoteCondaConfigOptions {
  useMamba?: boolean
  useMicromamba?: boolean
  cacheDir?: string
}

export interface RemoteNextflowConfigOptions {
  /**
   * When running under the `docker` profile, mount the staged wrapper bundle
   * read-only at the same path inside containers so modules invoking
   * `"${moduleDir}/bin/..."` (such as `reference_genome_fetch`) can access
   * their bundled scripts.
   */
  dockerBundleDir?: string
  /**
   * Additional remote directories to bind-mount read-only at the same path inside
   * Docker (`-v ...:ro`) and Singularity (`-B ...:ro`) containers (e.g. shared reference roots).
   */
  readOnlyBindMounts?: readonly string[]
  /**
   * Host-probed resource ceiling for direct non-Slurm remote hosts (`scheduler: 'local'`),
   * applied when the caller did not pass explicit per-run `resources`.
   */
  autoResourceLimits?: RemoteAutoResourceLimits
  /**
   * Fallback remote Singularity image cache directory used when `hpc.singularityCacheDir`
   * and `NXF_SINGULARITY_CACHEDIR` are unset, avoiding per-run re-downloads in `work/singularity`.
   */
  defaultSingularityCacheDir?: string
  /**
   * Conda/micromamba directives for remote `-profile conda` runs (for example enabling
   * `conda.useMicromamba = true` when the host has micromamba instead of conda/mamba).
   */
  remoteCondaConfig?: RemoteCondaConfigOptions
  /** Effective execution profile for container mirror config generation. */
  profile?: string
  /** Effective container/conda mirror settings resolved from global + per-host overrides. */
  mirrors?: ResolvedWrapperMirrors
  /** Local path to the wrapper's `main.nf` for rewriting explicit `quay.io`/`docker.io` refs. */
  wrapperMainNf?: string
}

/** Parses the piggybacked `PHI_REMOTE_HOST_RESOURCES=<cpus> <memAvailableKb>` line from preflight stdout. */
export function parseRemotePreflightHostResources(stdout: string): RemoteHostResources | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith(REMOTE_HOST_RESOURCES_PREFIX)) continue
    const match = /^PHI_REMOTE_HOST_RESOURCES=(\d+)\s+(\d+)$/.exec(line)
    if (!match) continue
    const cpuCount = Number(match[1])
    const memAvailableKb = Number(match[2])
    if (
      !Number.isSafeInteger(cpuCount) ||
      cpuCount < 1 ||
      !Number.isFinite(memAvailableKb) ||
      memAvailableKb <= 0
    ) {
      continue
    }
    return { cpuCount, memAvailableBytes: memAvailableKb * 1024 }
  }
  return undefined
}

/** Parses the piggybacked `PHI_REMOTE_CONDA_TOOL=<conda|mamba|micromamba>` line from preflight stdout. */
export function parseRemotePreflightCondaTool(stdout: string): RemoteCondaTool | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith(REMOTE_CONDA_TOOL_PREFIX)) continue
    const tool = line.slice(REMOTE_CONDA_TOOL_PREFIX.length).trim()
    if (tool === 'conda' || tool === 'mamba' || tool === 'micromamba') return tool
  }
  return undefined
}

/** Strips internal machine-readable probe lines from preflight stdout before displaying logs. */
export function stripRemotePreflightMachineLines(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trimStart()
      return (
        !trimmed.startsWith(REMOTE_HOST_RESOURCES_PREFIX) &&
        !trimmed.startsWith(REMOTE_CONDA_TOOL_PREFIX)
      )
    })
    .join('\n')
    .trimEnd()
}

/** Computes safe per-process ceilings for a direct non-Slurm remote host (leaving CPU/RAM headroom). */
export function computeRemoteHostResourceLimits(
  host: RemoteHostResources
): RemoteAutoResourceLimits | undefined {
  if (
    !Number.isFinite(host.cpuCount) ||
    host.cpuCount < 1 ||
    !Number.isFinite(host.memAvailableBytes) ||
    host.memAvailableBytes <= 0
  ) {
    return undefined
  }
  const cpuCount = Math.floor(host.cpuCount)
  const cpus = Math.max(1, cpuCount > 2 ? cpuCount - 1 : cpuCount)
  const memory = formatNextflowMemoryCap(Math.floor(host.memAvailableBytes * 0.8))
  return { cpus, memory }
}

function hasExplicitRunResources(resources: WrapperRunResources | undefined): boolean {
  return (
    resources !== undefined &&
    (resources.cpus !== undefined || resources.memory !== undefined || resources.time !== undefined)
  )
}

export function schedulerAccountOption(scheduler: ClusterSchedulerKind, account: string): string {
  const trimmed = account.trim()
  if (!trimmed) return ''
  if (scheduler === 'slurm') return `--account=${trimmed}`
  if (scheduler === 'lsf') return `-P ${trimmed}`
  return `-A ${trimmed}`
}

export function schedulerRequiredCommands(
  scheduler: RemoteScheduler | undefined
): readonly string[] {
  if (!scheduler || scheduler === 'local') return []
  if (scheduler === 'slurm') return ['sbatch', 'squeue', 'scontrol', 'scancel']
  if (scheduler === 'lsf') return ['bsub', 'bjobs', 'bkill']
  return ['qsub', 'qstat', 'qdel']
}

function remoteResourceLimitsLine(
  hpc: RemoteHpcSettings,
  resources: WrapperRunResources | undefined,
  options: RemoteNextflowConfigOptions | undefined
): string {
  const autoLimits =
    hpc.scheduler === 'local' && !hasExplicitRunResources(resources)
      ? options?.autoResourceLimits
      : undefined
  return autoLimits
    ? `process.resourceLimits = [cpus: ${Math.max(1, Math.floor(autoLimits.cpus))}, memory: ${groovyString(autoLimits.memory)}]`
    : 'process.resourceLimits = [:]'
}

function uniqueBindMounts(paths: readonly (string | undefined)[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed || /[\0\r\n]/.test(trimmed)) continue
    const normalized = trimmed.length > 1 ? trimTrailingSlashes(trimmed) : trimmed
    if (seen.has(normalized)) continue
    seen.add(normalized)
    unique.push(normalized)
  }
  return unique
}

function escapeDoubleQuotedShellPath(path: string): string {
  return path.replace(/(["\\$`])/g, '\\$1')
}

function containerBindMountLines(
  hpc: RemoteHpcSettings,
  options: RemoteNextflowConfigOptions | undefined
): string[] {
  const lines: string[] = []
  const readOnlyMounts = uniqueBindMounts(options?.readOnlyBindMounts ?? [])
  const effectiveProfile = options?.profile ?? hpc.runtime ?? 'singularity'
  const useDocker = Boolean(options?.dockerBundleDir) || effectiveProfile === 'docker'
  const dockerMounts = useDocker
    ? uniqueBindMounts([options?.dockerBundleDir, ...readOnlyMounts])
    : []
  if (dockerMounts.length > 0) {
    const volumeFlags = dockerMounts
      .map((dir) => {
        const escapedPath = escapeDoubleQuotedShellPath(dir)
        return `-v "${escapedPath}:${escapedPath}:ro"`
      })
      .join(' ')
    lines.push(`docker.runOptions = ${groovyString(`-u $(id -u):$(id -g) ${volumeFlags}`)}`)
  }
  if (effectiveProfile === 'singularity' && readOnlyMounts.length > 0) {
    const bindFlags = readOnlyMounts
      .map((dir) => {
        const escapedPath = escapeDoubleQuotedShellPath(dir)
        return `-B "${escapedPath}:${escapedPath}:ro"`
      })
      .join(' ')
    lines.push(`singularity.runOptions = ${groovyString(bindFlags)}`)
  }
  return lines
}

function clusterExecutorLines(hpc: RemoteHpcSettings): string[] {
  if (hpc.scheduler === 'local') return []
  const lines: string[] = []
  if (hpc.queue) lines.push(`process.queue = ${groovyString(hpc.queue)}`)
  const clusterOpts = [
    hpc.account ? schedulerAccountOption(hpc.scheduler, hpc.account) : '',
    hpc.clusterOptions ?? ''
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ')
  if (clusterOpts) lines.push(`process.clusterOptions = ${groovyString(clusterOpts)}`)
  if (hpc.queueSize && hpc.queueSize > 0) {
    lines.push(`executor.queueSize = ${Math.floor(hpc.queueSize)}`)
  }
  return lines
}

function remoteRuntimeCacheLines(
  hpc: RemoteHpcSettings,
  options: RemoteNextflowConfigOptions | undefined
): string[] {
  const lines: string[] = []
  const effectiveProfile = options?.profile ?? hpc.runtime ?? 'singularity'
  if (hpc.singularityCacheDir) {
    lines.push(`singularity.cacheDir = ${groovyString(hpc.singularityCacheDir)}`)
  } else if (effectiveProfile === 'singularity' && options?.defaultSingularityCacheDir) {
    lines.push(
      `singularity.cacheDir = System.getenv('NXF_SINGULARITY_CACHEDIR') ?: ${groovyString(options.defaultSingularityCacheDir)}`
    )
  }
  if (options?.remoteCondaConfig?.useMamba) lines.push('conda.useMamba = true')
  if (options?.remoteCondaConfig?.useMicromamba) lines.push('conda.useMicromamba = true')
  if (options?.remoteCondaConfig?.cacheDir) {
    lines.push(`conda.cacheDir = ${groovyString(options.remoteCondaConfig.cacheDir)}`)
  }
  return lines
}

/**
 * The run-level config passed with `-c`. It outranks the wrapper's own
 * nextflow.config, so it decides *where* tasks run without touching the
 * wrappers themselves (which only know docker/singularity/conda).
 */
export function buildRemoteNextflowConfig(
  hpc: RemoteHpcSettings,
  resources?: WrapperRunResources,
  options?: RemoteNextflowConfigOptions
): string {
  const lines = [
    '// Generated by Phi for this run. Do not edit.',
    `process.executor = ${groovyString(hpc.scheduler)}`,
    remoteResourceLimitsLine(hpc, resources, options),
    ...containerBindMountLines(hpc, options),
    ...clusterExecutorLines(hpc),
    ...remoteRuntimeCacheLines(hpc, options)
  ]
  const mirrorConfig = buildContainerMirrorNextflowConfig({
    profile: options?.profile ?? hpc.runtime ?? 'singularity',
    mirrors: options?.mirrors,
    wrapperMainNf: options?.wrapperMainNf
  })
  const siteConfig = hpc.nextflowConfig?.trim()
    ? `// Site settings from the connection.\n${hpc.nextflowConfig.trim()}\n`
    : ''
  const resourceConfig = buildResourceConfig(resources)
  return `${lines.join('\n')}\n${mirrorConfig}${siteConfig}${resourceConfig}`
}

/**
 * SSH runs commands in a non-login shell, where `module` (defined by /etc/profile) and any PATH
 * the user sets in their profile are missing. Load them the way a login would, tolerating a
 * profile that fails or does not exist, and before errexit is switched on.
 */
const LOGIN_ENVIRONMENT = [
  '  [ -f /etc/profile ] && . /etc/profile >/dev/null 2>&1 || true',
  '  for f in "$HOME/.bash_profile" "$HOME/.profile"; do',
  '    if [ -f "$f" ]; then . "$f" >/dev/null 2>&1 || true; break; fi',
  '  done'
]

/**
 * Directories of configured absolute tool paths go first on PATH. For Nextflow this also
 * brings the Java its environment ships with, which may be newer than the system one.
 */
function managedMicromambaPathExports(
  hpc: RemoteHpcSettings | undefined,
  profile: string,
  explicitCacheRoot?: string
): string[] {
  if (profile !== 'conda') return []
  const rawRoot = explicitCacheRoot ?? hpc?.remoteCacheRoot
  const safeRoot = isSafeAbsoluteRemotePath(rawRoot)
    ? trimTrailingSlashes(rawRoot.trim())
    : undefined
  const searchGlob = safeRoot
    ? `${shellQuote(`${safeRoot}/bin`)}/micromamba-*`
    : '"$HOME/.phi/runtime/bin"/micromamba-*'
  return [
    `for phi_mm_dir in ${searchGlob}; do if [ -x "$phi_mm_dir/micromamba" ]; then export PATH="$phi_mm_dir:$PATH"; break; fi; done`
  ]
}

function toolPathExports(
  hpc: RemoteHpcSettings | undefined,
  profile: string,
  explicitCacheRoot?: string
): string[] {
  const bins = [
    hpc?.nextflowBin,
    profile === 'docker' || profile === 'singularity' ? hpc?.containerRuntimeBin : undefined,
    profile === 'conda' ? hpc?.micromambaBin : undefined
  ]
  const dirs = [
    ...new Set(
      bins
        .map((bin) => (bin ? shellPathDirExpr(bin) : undefined))
        .filter((dir): dir is string => Boolean(dir))
    )
  ]
  const exports = [
    ...managedMicromambaPathExports(hpc, profile, explicitCacheRoot),
    ...dirs.reverse().map((dirExpr) => `export PATH=${dirExpr}:"$PATH"`)
  ]
  const nextflowDir = hpc?.nextflowBin ? shellPathDirExpr(hpc.nextflowBin) : undefined
  if (nextflowDir) {
    exports.push(
      `if [ -x ${nextflowDir}/java ]; then unset JAVA_HOME JAVA_CMD; export JAVA_CMD=${nextflowDir}/java; fi`
    )
  }
  return exports
}

/**
 * `launch.sh`: setup lines, then Nextflow from the component dir. The steps run in
 * a `set -e` subshell so a failed `module load` stops the launch, and the exit code
 * is recorded either way (Phi's status polling reads that file).
 */
function apptainerCompatShimLines(hpc: RemoteHpcSettings | undefined, profile: string): string[] {
  if (profile !== 'singularity') return []
  const explicitApptainer = Boolean(
    hpc?.containerRuntimeBin && /(?:^|\/)apptainer$/.test(hpc.containerRuntimeBin.trim())
  )
  const configuredExpr = hpc?.containerRuntimeBin
    ? `command -v ${shellPathExpr(hpc.containerRuntimeBin)} 2>/dev/null || `
    : ''
  const resolveAndLink = `phi_apptainer=$(${configuredExpr}command -v apptainer 2>/dev/null || true); case "$phi_apptainer" in /*) mkdir -p "$PWD/.phi-bin" && ln -sf "$phi_apptainer" "$PWD/.phi-bin/singularity" && export PATH="$PWD/.phi-bin:$PATH" ;; esac`
  return [
    explicitApptainer
      ? resolveAndLink
      : `if ! command -v singularity >/dev/null 2>&1; then ${resolveAndLink}; fi`
  ]
}

export function buildRemoteLaunchScript(input: {
  layout: RemoteRunLayout
  profile: string
  hpc: RemoteHpcSettings | undefined
  mambaRcFile?: string
  condaRcFile?: string
  remoteCacheRoot?: string
}): string {
  const { layout, profile, hpc, mambaRcFile, condaRcFile, remoteCacheRoot } = input
  const safeCacheRoot = isSafeAbsoluteRemotePath(remoteCacheRoot)
    ? trimTrailingSlashes(remoteCacheRoot.trim())
    : undefined
  const cacheExports = safeCacheRoot
    ? [
        `[ -n "\${NXF_HOME:-}" ] || export NXF_HOME=${shellQuote(`${safeCacheRoot}/wrappers/nextflow-home`)}`,
        ...(profile === 'conda'
          ? [
              `[ -n "\${MAMBA_ROOT_PREFIX:-}" ] || export MAMBA_ROOT_PREFIX=${shellQuote(`${safeCacheRoot}/wrappers/mamba-root`)}`,
              `[ -n "\${MAMBA_PKGS_DIRS:-}" ] || export MAMBA_PKGS_DIRS=${shellQuote(`${safeCacheRoot}/pkgs`)}`,
              `[ -n "\${CONDA_PKGS_DIRS:-}" ] || export CONDA_PKGS_DIRS=${shellQuote(`${safeCacheRoot}/pkgs`)}`,
              `[ -n "\${XDG_CACHE_HOME:-}" ] || export XDG_CACHE_HOME=${shellQuote(`${safeCacheRoot}/cache`)}`
            ]
          : [])
      ]
    : []
  const condaMirrorExports = [
    ...(mambaRcFile ? [`export MAMBARC=${shellQuote(mambaRcFile)}`] : []),
    ...(condaRcFile ? [`export CONDARC=${shellQuote(condaRcFile)}`] : [])
  ]
  const nextflowBinExpr = hpc?.nextflowBin ? shellPathExpr(hpc.nextflowBin) : 'nextflow'
  const javaReconcileLines = [
    `phi_nf_bin=$(command -v -- ${nextflowBinExpr} 2>/dev/null || true)`,
    'if [ -n "$phi_nf_bin" ]; then phi_nf_dir=$(dirname "$phi_nf_bin"); if [ -x "$phi_nf_dir/java" ]; then unset JAVA_HOME JAVA_CMD; export JAVA_CMD="$phi_nf_dir/java"; fi; fi'
  ]
  const setup = [
    ...toolPathExports(hpc, profile, safeCacheRoot),
    ...condaMirrorExports,
    ...(hpc?.setupCommands ?? []),
    ...javaReconcileLines,
    ...cacheExports,
    ...apptainerCompatShimLines(hpc, profile)
  ]
    .map((line) => line.trim())
    .filter(Boolean)
  const nextflow = [
    shellPathExpr(hpc?.nextflowBin || 'nextflow'),
    ...[
      'run',
      `${layout.componentDir}/wrapper/main.nf`,
      '-params-file',
      layout.paramsFile,
      '-profile',
      profile,
      '-c',
      layout.configFile,
      '-w',
      layout.workDir
    ].map(shellQuote)
  ].join(' ')
  return buildRemoteConfiguredLaunchScript({
    runDir: layout.runDir,
    commands: [nextflow],
    setupCommands: setup
  })
}

/** Shared by composition and legacy runners so saved setup executes in the actual head job. */
export function buildRemoteConfiguredLaunchScript(input: {
  runDir: string
  commands: string[]
  setupCommands?: string[]
}): string {
  const body = [
    '(',
    ...LOGIN_ENVIRONMENT,
    '  set -e',
    ...(input.setupCommands ?? [])
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => `  ${line}`),
    '  export NXF_ANSI_LOG=false',
    // The launcher otherwise curls nextflow.io for a newer version before every run,
    // with no timeout of its own: minutes of silence on a slow or offline host.
    '  export NXF_DISABLE_CHECK_LATEST=true',
    ...input.commands.map((line) => `  ${line}`),
    ')'
  ].join('\n')
  // Record the exit code, then exit with it: under `sbatch` the job's own state is the
  // scheduler's answer, and it must say FAILED when Nextflow failed.
  const trap = ['rc=$?', `echo "$rc" > ${shellQuote('exit_code')}`, 'exit "$rc"'].join('\n')
  return `#!/usr/bin/env bash\ncd ${shellQuote(input.runDir)}\n${body}\n${trap}\n`
}

/** Slurm job names: keep to characters that survive being parsed back out of `squeue`. */
function slurmJobName(runId: string): string {
  return `phi-${runId.replace(/[^a-zA-Z0-9_-]/g, '-')}`
}

function parseControllerFlags(text: string | undefined, joinWithEquals: boolean): string[] {
  const flags: string[] = []
  for (const token of (text ?? '').split(/\s+/).filter(Boolean)) {
    if (token.startsWith('-')) {
      flags.push(token)
      continue
    }
    if (flags.length === 0) continue
    const last = flags[flags.length - 1]
    if (!joinWithEquals) {
      flags[flags.length - 1] = `${last} ${token}`
    } else if (!last.includes('=')) {
      flags[flags.length - 1] = `${last}=${token}`
    }
  }
  return flags
}

/**
 * Splits free-text sbatch flags into one flag per `#SBATCH` line. A bare value after a flag
 * (`--time 7-00:00:00`) is joined with `=`; anything before the first flag is dropped. Whitespace,
 * including newlines, only ever separates flags: nothing here can add a line that is not a directive.
 */
export function sbatchFlags(text: string | undefined): string[] {
  return parseControllerFlags(text, true)
}

/**
 * `job.sbatch` for the `sbatch` controller: the Nextflow head process as a Slurm job of its own.
 * Logs go to the same files the login-node controller writes, so Phi reads both the same way.
 * The default time limit is long on purpose: the partition default (often an hour or two) would
 * silently kill a pipeline that is still running; `controllerOptions` overrides any default here.
 */
export function buildRemoteSbatchScript(input: {
  layout: RemoteRunLayout
  runId: string
  hpc: RemoteHpcSettings | undefined
}): string {
  const { layout, runId, hpc } = input
  const slurm = hpc?.scheduler === 'slurm'
  const directives = [
    `--job-name=${slurmJobName(runId)}`,
    `--chdir=${layout.runDir}`,
    `--output=${layout.runDir}/${LOG_STDOUT}`,
    `--error=${layout.runDir}/${LOG_STDERR}`,
    ...(slurm ? ['--cpus-per-task=1', '--mem=4G'] : []),
    '--time=2-00:00:00',
    ...(hpc?.queue ? [`--partition=${hpc.queue}`] : []),
    ...(hpc?.account ? [`--account=${hpc.account}`] : []),
    ...sbatchFlags(hpc?.controllerOptions)
  ]
  return [
    '#!/bin/bash',
    ...directives.map((flag) => `#SBATCH ${flag}`),
    '',
    'bash launch.sh',
    ''
  ].join('\n')
}

function renderBatchScript(
  prefix: string,
  directives: readonly string[],
  bodyLines: readonly string[]
): string {
  return [
    '#!/bin/bash',
    ...directives.map((flag) => `${prefix} ${flag}`),
    '',
    ...bodyLines,
    ''
  ].join('\n')
}

/**
 * Generates a scheduler-native controller batch script (`job.sbatch`, `job.pbs`,
 * `job.lsf`, or `job.sge`) that launches `launch.sh` on a compute node.
 */
export function buildRemoteBatchControllerScript(input: {
  layout: RemoteRunLayout
  runId: string
  hpc: RemoteHpcSettings
  scheduler: ClusterSchedulerKind
}): { fileName: string; script: string } {
  const { layout, runId, hpc, scheduler } = input
  if (scheduler === 'slurm') {
    return { fileName: 'job.sbatch', script: buildRemoteSbatchScript({ layout, runId, hpc }) }
  }
  const name = slurmJobName(runId)
  const extraFlags = parseControllerFlags(hpc.controllerOptions, false)
  if (scheduler === 'pbspro' || scheduler === 'pbs') {
    const resourceDirective =
      scheduler === 'pbspro' ? '-l select=1:ncpus=1:mem=4gb' : '-l nodes=1:ppn=1,mem=4gb'
    const directives = [
      `-N ${name}`,
      `-o ${layout.runDir}/${LOG_STDOUT}`,
      `-e ${layout.runDir}/${LOG_STDERR}`,
      resourceDirective,
      '-l walltime=48:00:00',
      ...(hpc.queue ? [`-q ${hpc.queue}`] : []),
      ...(hpc.account ? [`-A ${hpc.account}`] : []),
      ...extraFlags
    ]
    return {
      fileName: 'job.pbs',
      script: renderBatchScript('#PBS', directives, [
        `cd ${shellQuote(layout.runDir)}`,
        'bash launch.sh'
      ])
    }
  }
  if (scheduler === 'lsf') {
    const directives = [
      `-J ${name}`,
      `-cwd ${layout.runDir}`,
      `-o ${layout.runDir}/${LOG_STDOUT}`,
      `-e ${layout.runDir}/${LOG_STDERR}`,
      '-n 1',
      '-W 48:00',
      ...(hpc.queue ? [`-q ${hpc.queue}`] : []),
      ...(hpc.account ? [`-P ${hpc.account}`] : []),
      ...extraFlags
    ]
    return {
      fileName: 'job.lsf',
      script: renderBatchScript('#BSUB', directives, ['bash launch.sh'])
    }
  }
  const directives = [
    `-N ${name}`,
    `-wd ${layout.runDir}`,
    `-o ${layout.runDir}/${LOG_STDOUT}`,
    `-e ${layout.runDir}/${LOG_STDERR}`,
    '-l h_rt=48:00:00',
    ...(hpc.queue ? [`-q ${hpc.queue}`] : []),
    ...(hpc.account ? [`-A ${hpc.account}`] : []),
    ...extraFlags
  ]
  return { fileName: 'job.sge', script: renderBatchScript('#$', directives, ['bash launch.sh']) }
}

/**
 * Run over SSH before anything is uploaded or launched. Missing Nextflow or `sbatch` makes
 * the run impossible, so those fail with the setting to change; a missing container runtime
 * only warns, since some sites provide it on the compute nodes only.
 */
/**
 * Refuses a Nextflow too old for the wrappers, when the host has one to ask.
 * `-version` output that cannot be read (e.g. a first run that must download
 * the runtime) is let through: the launch will report the real problem.
 */
function nextflowVersionCheck(nextflow: string): string[] {
  const min = shellQuote(MIN_NEXTFLOW_VERSION)
  const marker = '__NF_VERSION__'
  const [before, after] = nextflowTooOldMessage(marker, '服务器上').split(marker)
  return [
    `if command -v ${shellPathExpr(nextflow)} >/dev/null 2>&1; then`,
    '  nf_limit=""; command -v timeout >/dev/null 2>&1 && nf_limit="timeout 120"',
    `  nf_version=$(NXF_DISABLE_CHECK_LATEST=true NXF_ANSI_LOG=false $nf_limit ${shellPathExpr(nextflow)} -version 2>/dev/null | sed -n 's/.*version \\([0-9][0-9]*\\.[0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p' | head -n 1) || true`,
    `  if [ -n "$nf_version" ] && [ "$(printf '%s\\n%s\\n' ${min} "$nf_version" | sort -V | head -n 1)" != ${min} ]; then`,
    `    echo ${shellQuote(before)}"$nf_version"${shellQuote(after)} >&2`,
    '    exit 1',
    '  fi',
    'fi'
  ]
}

function preflightSchedulerLines(
  hpc: RemoteHpcSettings | undefined,
  requiresSbatch: boolean
): string[] {
  const lines: string[] = []
  if (hpc?.controller === 'sbatch' && hpc.scheduler !== 'slurm') {
    lines.push(
      `echo ${shellQuote('sbatch 控制方式必须同时选择 Slurm 调度，已拒绝在登录节点执行。')} >&2`,
      'exit 1'
    )
  }
  if (hpc?.controller === 'batch' && (!hpc.scheduler || hpc.scheduler === 'local')) {
    lines.push(
      `echo ${shellQuote('集群作业控制方式必须同时选择集群调度器，已拒绝在登录节点执行。')} >&2`,
      'exit 1'
    )
  }
  const activeScheduler = hpc?.scheduler ?? 'local'
  const required = requiresSbatch
    ? schedulerRequiredCommands('slurm')
    : schedulerRequiredCommands(activeScheduler)
  for (const command of required) {
    lines.push(
      `if ! command -v ${command} >/dev/null 2>&1; then`,
      `  echo ${shellQuote(`${command} 未在服务器运行环境中找到；当前配置选择了 ${activeScheduler} 调度，不会自动改为主机本地执行。`)} >&2`,
      '  exit 1',
      'fi'
    )
  }
  return lines
}

function preflightRuntimeLines(
  wanted: readonly string[],
  profile: string,
  isClusterScheduler: boolean
): string[] {
  if (wanted.length === 0) return []
  const anyPresent = wanted
    .map((tool) =>
      /^[A-Za-z0-9._-]+$/.test(tool)
        ? `command -v ${tool} >/dev/null 2>&1`
        : `command -v ${shellPathExpr(tool)} >/dev/null 2>&1`
    )
    .join(' || ')
  return [
    `if ! { ${anyPresent}; }; then`,
    isClusterScheduler
      ? `  echo ${shellQuote(`WARN: ${wanted.join(' / ')} 在登录节点未找到；请确认计算节点可运行所选 ${profile} profile。`)}`
      : `  echo ${shellQuote(`${wanted.join(' / ')} 在主机上不可用，无法直接运行所选 ${profile} profile。`)} >&2`,
    ...(isClusterScheduler ? [] : ['  exit 1']),
    'fi'
  ]
}

function preflightWorkspaceLines(workspaceRoot: string | undefined): string[] {
  if (!workspaceRoot) return []
  return [
    `if ! { test -d ${shellQuote(workspaceRoot)} && test -r ${shellQuote(workspaceRoot)} && test -w ${shellQuote(workspaceRoot)} && test -x ${shellQuote(workspaceRoot)}; }; then`,
    `  echo ${shellQuote(`服务器工作目录不存在或没有读取、写入与进入权限: ${workspaceRoot}`)} >&2`,
    '  exit 1',
    'fi'
  ]
}

function preflightCoreToolLines(nextflow: string, batchHead: boolean): string[] {
  return [
    `if ! command -v ${shellPathExpr(nextflow)} >/dev/null 2>&1; then`,
    batchHead
      ? `  echo ${shellQuote('WARN: 登录节点未找到 Nextflow；请确认集群计算节点的启动命令会提供它。')}`
      : `  echo ${shellQuote(`Nextflow was not found on the host ("${nextflow}"). Set the Nextflow path in the connection settings, or add a setup command such as "module load nextflow".`)} >&2`,
    ...(batchHead ? [] : ['  exit 1']),
    'fi',
    ...nextflowVersionCheck(nextflow),
    'if ! command -v java >/dev/null 2>&1; then',
    batchHead
      ? `  echo ${shellQuote('WARN: 登录节点未找到 Java；请确认集群计算节点的启动命令会提供它。')}`
      : `  echo ${shellQuote('Java 未在服务器运行环境中找到；请配置 Java 或在启动命令中加载。')} >&2`,
    ...(batchHead ? [] : ['  exit 1']),
    'fi'
  ]
}

export function buildRemotePreflightScript(input: {
  hpc: RemoteHpcSettings | undefined
  profile: string
  workspaceRoot?: string
}): string {
  const { hpc, profile, workspaceRoot } = input
  const batchHead = isBatchController(hpc?.controller)
  const setup = (batchHead ? [] : (hpc?.setupCommands ?? []))
    .map((line) => line.trim())
    .filter(Boolean)
  const {
    nextflow,
    requiresSbatch,
    runtimeCandidates: wanted
  } = remotePreflightRequirements(hpc, profile)
  const isClusterScheduler = (hpc?.scheduler ?? 'local') !== 'local'
  const lines = [
    '#!/usr/bin/env bash',
    ...LOGIN_ENVIRONMENT.map((line) => line.trimStart()),
    'set -e',
    ...toolPathExports(hpc, profile),
    ...setup,
    ...preflightWorkspaceLines(workspaceRoot),
    ...preflightCoreToolLines(nextflow, batchHead),
    ...preflightSchedulerLines(hpc, requiresSbatch),
    ...preflightRuntimeLines(wanted, profile, isClusterScheduler),
    ...(profile === 'conda' ? remoteCondaToolProbeLines(hpc) : []),
    ...(isClusterScheduler && !batchHead
      ? [
          `echo ${shellQuote('WARN: Nextflow 控制进程将在登录节点持续运行；若集群禁止，请切换为集群作业控制方式。')}`
        ]
      : []),
    ...(!isClusterScheduler ? remoteHostResourcesProbeLines() : [])
  ]
  return `${lines.join('\n')}\n`
}

function remoteCondaToolProbeLines(hpc: RemoteHpcSettings | undefined): string[] {
  const micromambaCheck = hpc?.micromambaBin
    ? `command -v ${shellPathExpr(hpc.micromambaBin)} >/dev/null 2>&1 || command -v micromamba >/dev/null 2>&1`
    : 'command -v micromamba >/dev/null 2>&1'
  // Nextflow 24.10+/25+ invokes `mamba env create --yes`, which Mamba 0.x/1.x rejects (`status: 2`).
  // Only enable `conda.useMamba = true` when mamba is NOT 0.x/1.x; otherwise prefer micromamba, then conda.
  return [
    'phi_mamba_v2=0',
    'if command -v mamba >/dev/null 2>&1; then',
    "  phi_mamba_ver=$(mamba --version 2>/dev/null | tr -s ' \\t' '\\n' | grep -E '^[0-9]+\\.' | head -n 1 || true)",
    '  case "$phi_mamba_ver" in 0.*|1.*) phi_mamba_v2=0 ;; *) phi_mamba_v2=1 ;; esac',
    'fi',
    'if [ "$phi_mamba_v2" = 1 ]; then',
    `  printf '${REMOTE_CONDA_TOOL_PREFIX}mamba\\n'`,
    `elif ${micromambaCheck}; then`,
    `  printf '${REMOTE_CONDA_TOOL_PREFIX}micromamba\\n'`,
    'elif command -v conda >/dev/null 2>&1; then',
    `  printf '${REMOTE_CONDA_TOOL_PREFIX}conda\\n'`,
    'fi'
  ]
}

function remoteHostResourcesProbeLines(): string[] {
  return [
    "phi_cpus=$( (command -v nproc >/dev/null 2>&1 && nproc) || (command -v getconf >/dev/null 2>&1 && getconf _NPROCESSORS_ONLN) || (test -r /proc/cpuinfo && grep -c '^processor' /proc/cpuinfo) || true ) 2>/dev/null || true",
    'phi_mem_kb=""',
    'if [ -r /proc/meminfo ]; then',
    "  phi_mem_kb=$(awk '/^MemAvailable:/ { print $2; found=1; exit } /^MemTotal:/ { total=$2 } END { if (!found && total) print total }' /proc/meminfo 2>/dev/null) || true",
    'fi',
    'if [ -n "$phi_cpus" ] && [ -n "$phi_mem_kb" ]; then',
    `  printf '${REMOTE_HOST_RESOURCES_PREFIX}%s %s\\n' "$phi_cpus" "$phi_mem_kb"`,
    'fi'
  ]
}

/** Shared tool selection for launch preflight and the read-only remote doctor. */
export function remotePreflightRequirements(
  hpc: RemoteHpcSettings | undefined,
  profile: string
): {
  nextflow: string
  requiresSbatch: boolean
  requiredSchedulerCommands: readonly string[]
  runtimeCandidates: string[]
} {
  const condaCandidates = [
    'conda',
    'mamba',
    ...(hpc?.micromambaBin ? [hpc.micromambaBin] : []),
    'micromamba'
  ]
  const uniqueCondaCandidates = [...new Set(condaCandidates)]
  const runtimeTool: Record<string, string[]> = {
    singularity: ['singularity', 'apptainer'],
    docker: ['docker'],
    conda: uniqueCondaCandidates
  }
  const requiresSbatch = hpc?.scheduler === 'slurm' || hpc?.controller === 'sbatch'
  return {
    nextflow: hpc?.nextflowBin || 'nextflow',
    requiresSbatch,
    requiredSchedulerCommands: requiresSbatch
      ? schedulerRequiredCommands('slurm')
      : schedulerRequiredCommands(hpc?.scheduler),
    runtimeCandidates:
      (profile === 'docker' || profile === 'singularity') && hpc?.containerRuntimeBin
        ? [hpc.containerRuntimeBin]
        : (runtimeTool[profile] ?? [])
  }
}
