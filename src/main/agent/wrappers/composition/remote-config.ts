import type { RemoteHpcSettings } from '../../../../shared/wrapperRemoteTypes'
import { MIN_NEXTFLOW_VERSION, nextflowTooOldMessage } from './nextflow-version'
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

/** All remote paths are POSIX, whatever OS Phi itself runs on. */
export function remoteRunLayout(input: {
  workspaceRoot: string
  runId: string
  bundleHash: string
  componentRelPath: string
}): RemoteRunLayout {
  const root = trimTrailingSlashes(input.workspaceRoot)
  const runDir = `${root}/wrappers/runs/${input.runId}`
  const bundleDir = `${root}/wrappers/bundles/${input.bundleHash}`
  return {
    runDir,
    bundleDir,
    componentDir: `${bundleDir}/${input.componentRelPath}`,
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
   * Conda/micromamba directives for remote `-profile conda` runs (for example enabling
   * `conda.useMicromamba = true` when the host has micromamba instead of conda/mamba).
   */
  remoteCondaConfig?: RemoteCondaConfigOptions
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

function remoteResourceLimitsLine(
  hpc: RemoteHpcSettings,
  resources: WrapperRunResources | undefined,
  options: RemoteNextflowConfigOptions | undefined
): string {
  const autoLimits =
    hpc.scheduler !== 'slurm' && !hasExplicitRunResources(resources)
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
  const useDocker = Boolean(options?.dockerBundleDir) || hpc.runtime === 'docker'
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
  if (hpc.runtime !== 'docker' && readOnlyMounts.length > 0) {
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
    `process.executor = ${groovyString(hpc.scheduler === 'slurm' ? 'slurm' : 'local')}`,
    // Clear conservative laptop resourceLimits shipped in vendored workflow configs
    // (or apply host-probed limits on direct non-Slurm hosts);
    // site nextflowConfig or per-run resources below can still set explicit caps.
    remoteResourceLimitsLine(hpc, resources, options),
    ...containerBindMountLines(hpc, options)
  ]
  if (hpc.scheduler === 'slurm') {
    if (hpc.queue) lines.push(`process.queue = ${groovyString(hpc.queue)}`)
    const options = [hpc.account ? `--account=${hpc.account}` : '', hpc.clusterOptions ?? '']
      .map((part) => part.trim())
      .filter(Boolean)
      .join(' ')
    if (options) lines.push(`process.clusterOptions = ${groovyString(options)}`)
    if (hpc.queueSize && hpc.queueSize > 0) {
      lines.push(`executor.queueSize = ${Math.floor(hpc.queueSize)}`)
    }
  }
  if (hpc.singularityCacheDir) {
    lines.push(`singularity.cacheDir = ${groovyString(hpc.singularityCacheDir)}`)
  }
  if (options?.remoteCondaConfig?.useMicromamba) {
    lines.push('conda.useMicromamba = true')
  }
  if (options?.remoteCondaConfig?.cacheDir) {
    lines.push(`conda.cacheDir = ${groovyString(options.remoteCondaConfig.cacheDir)}`)
  }
  const siteConfig = hpc.nextflowConfig?.trim()
    ? `// Site settings from the connection.\n${hpc.nextflowConfig.trim()}\n`
    : ''
  const resourceConfig = buildResourceConfig(resources)
  return `${lines.join('\n')}\n${siteConfig}${resourceConfig}`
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
function toolPathExports(hpc: RemoteHpcSettings | undefined, profile: string): string[] {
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
  return dirs.reverse().map((dirExpr) => `export PATH=${dirExpr}:"$PATH"`)
}

/**
 * `launch.sh`: setup lines, then Nextflow from the component dir. The steps run in
 * a `set -e` subshell so a failed `module load` stops the launch, and the exit code
 * is recorded either way (Phi's status polling reads that file).
 */
export function buildRemoteLaunchScript(input: {
  layout: RemoteRunLayout
  profile: string
  hpc: RemoteHpcSettings | undefined
}): string {
  const { layout, profile, hpc } = input
  const setup = [...toolPathExports(hpc, profile), ...(hpc?.setupCommands ?? [])]
    .map((line) => line.trim())
    .filter(Boolean)
  const nextflow = [
    shellPathExpr(hpc?.nextflowBin || 'nextflow'),
    ...[
      'run',
      'wrapper/main.nf',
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
    commands: [`cd ${shellQuote(layout.componentDir)}`, nextflow],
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

/**
 * Splits free-text sbatch flags into one flag per `#SBATCH` line. A bare value after a flag
 * (`--time 7-00:00:00`) is joined with `=`; anything before the first flag is dropped. Whitespace,
 * including newlines, only ever separates flags: nothing here can add a line that is not a directive.
 */
export function sbatchFlags(text: string | undefined): string[] {
  const flags: string[] = []
  for (const token of (text ?? '').split(/\s+/).filter(Boolean)) {
    if (token.startsWith('-')) flags.push(token)
    else if (flags.length > 0 && !flags[flags.length - 1].includes('=')) {
      flags[flags.length - 1] = `${flags[flags.length - 1]}=${token}`
    }
  }
  return flags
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

export function buildRemotePreflightScript(input: {
  hpc: RemoteHpcSettings | undefined
  profile: string
  workspaceRoot?: string
}): string {
  const { hpc, profile, workspaceRoot } = input
  const batchHead = hpc?.controller === 'sbatch'
  const setup = (batchHead ? [] : (hpc?.setupCommands ?? []))
    .map((line) => line.trim())
    .filter(Boolean)
  const {
    nextflow,
    requiresSbatch,
    runtimeCandidates: wanted
  } = remotePreflightRequirements(hpc, profile)
  const lines = [
    '#!/usr/bin/env bash',
    ...LOGIN_ENVIRONMENT.map((line) => line.trimStart()),
    'set -e',
    ...toolPathExports(hpc, profile),
    ...setup,
    ...(workspaceRoot
      ? [
          `if ! { test -d ${shellQuote(workspaceRoot)} && test -r ${shellQuote(workspaceRoot)} && test -w ${shellQuote(workspaceRoot)} && test -x ${shellQuote(workspaceRoot)}; }; then`,
          `  echo ${shellQuote(`服务器工作目录不存在或没有读取、写入与进入权限: ${workspaceRoot}`)} >&2`,
          '  exit 1',
          'fi'
        ]
      : []),
    `if ! command -v ${shellPathExpr(nextflow)} >/dev/null 2>&1; then`,
    batchHead
      ? `  echo ${shellQuote('WARN: 登录节点未找到 Nextflow；请确认 sbatch 计算节点的启动命令会提供它。')}`
      : `  echo ${shellQuote(`Nextflow was not found on the host ("${nextflow}"). Set the Nextflow path in the connection settings, or add a setup command such as "module load nextflow".`)} >&2`,
    ...(batchHead ? [] : ['  exit 1']),
    'fi',
    ...nextflowVersionCheck(nextflow),
    'if ! command -v java >/dev/null 2>&1; then',
    batchHead
      ? `  echo ${shellQuote('WARN: 登录节点未找到 Java；请确认 sbatch 计算节点的启动命令会提供它。')}`
      : `  echo ${shellQuote('Java 未在服务器运行环境中找到；请配置 Java 或在启动命令中加载。')} >&2`,
    ...(batchHead ? [] : ['  exit 1']),
    'fi'
  ]
  if (hpc?.controller === 'sbatch' && hpc.scheduler !== 'slurm') {
    lines.push(
      `echo ${shellQuote('sbatch 控制方式必须同时选择 Slurm 调度，已拒绝在登录节点执行。')} >&2`,
      'exit 1'
    )
  }
  if (requiresSbatch) {
    for (const command of ['sbatch', 'squeue', 'scontrol', 'scancel']) {
      lines.push(
        `if ! command -v ${command} >/dev/null 2>&1; then`,
        `  echo ${shellQuote(`${command} 未在服务器运行环境中找到；当前配置选择了 Slurm，不会自动改为主机本地执行。`)} >&2`,
        '  exit 1',
        'fi'
      )
    }
  }
  if (wanted.length > 0) {
    const anyPresent = wanted
      .map((tool) =>
        /^[A-Za-z0-9._-]+$/.test(tool)
          ? `command -v ${tool} >/dev/null 2>&1`
          : `command -v ${shellPathExpr(tool)} >/dev/null 2>&1`
      )
      .join(' || ')
    lines.push(
      `if ! { ${anyPresent}; }; then`,
      hpc?.scheduler === 'slurm'
        ? `  echo ${shellQuote(`WARN: ${wanted.join(' / ')} 在登录节点未找到；请确认计算节点可运行所选 ${profile} profile。`)}`
        : `  echo ${shellQuote(`${wanted.join(' / ')} 在主机上不可用，无法直接运行所选 ${profile} profile。`)} >&2`,
      ...(hpc?.scheduler === 'slurm' ? [] : ['  exit 1']),
      'fi'
    )
  }
  if (profile === 'conda') {
    lines.push(...remoteCondaToolProbeLines(hpc))
  }
  if (hpc?.scheduler === 'slurm' && hpc.controller !== 'sbatch') {
    lines.push(
      `echo ${shellQuote('WARN: Nextflow 控制进程将在登录节点持续运行；若集群禁止，请选择 sbatch 控制方式。')}`
    )
  }
  if (hpc?.scheduler !== 'slurm') {
    lines.push(...remoteHostResourcesProbeLines())
  }
  return `${lines.join('\n')}\n`
}

function remoteCondaToolProbeLines(hpc: RemoteHpcSettings | undefined): string[] {
  const micromambaCheck = hpc?.micromambaBin
    ? `command -v ${shellPathExpr(hpc.micromambaBin)} >/dev/null 2>&1 || command -v micromamba >/dev/null 2>&1`
    : 'command -v micromamba >/dev/null 2>&1'
  return [
    'if command -v conda >/dev/null 2>&1; then',
    `  printf '${REMOTE_CONDA_TOOL_PREFIX}conda\\n'`,
    'elif command -v mamba >/dev/null 2>&1; then',
    `  printf '${REMOTE_CONDA_TOOL_PREFIX}mamba\\n'`,
    `elif ${micromambaCheck}; then`,
    `  printf '${REMOTE_CONDA_TOOL_PREFIX}micromamba\\n'`,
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
): { nextflow: string; requiresSbatch: boolean; runtimeCandidates: string[] } {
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
  return {
    nextflow: hpc?.nextflowBin || 'nextflow',
    requiresSbatch: hpc?.scheduler === 'slurm' || hpc?.controller === 'sbatch',
    runtimeCandidates:
      (profile === 'docker' || profile === 'singularity') && hpc?.containerRuntimeBin
        ? [hpc.containerRuntimeBin]
        : (runtimeTool[profile] ?? [])
  }
}
