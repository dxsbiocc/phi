import { errorMessage } from '../../../shared/errorCodes'
import type { RemoteHostClusterCapabilities } from '../../../shared/remoteDoctorTypes'
import type { RemoteContainerRuntime } from '../../../shared/wrapperRemoteTypes'
import { DEFAULT_REMOTE_RUNTIME_ROOT } from '../remote-runtime-root'
import {
  CLUSTER_FAST_PROBE_SNIPPET,
  CLUSTER_SLOW_PROBE_SNIPPET,
  parseClusterCapabilities
} from '../workspace-host/cluster-probe'
import {
  shellQuote,
  type RemoteConnectionConfig,
  type RemoteExecResult,
  type RemoteSshSession
} from '../wrappers/remote-ssh-session'
import { connectSharedSshSession } from '../wrappers/shared-ssh-connection'

export const REMOTE_DIAGNOSE_BEGIN_SENTINEL = '__PHI_REMOTE_DIAGNOSE_BEGIN__'
export const REMOTE_DIAGNOSE_END_SENTINEL = '__PHI_REMOTE_DIAGNOSE_END__'

export const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 8_000
export const REMOTE_DIAGNOSE_CACHE_TTL_MS = 30_000
export const REMOTE_DIAGNOSE_CACHE_MAX_ENTRIES = 32
const REMOTE_PROBE_MAX_OUTPUT_BYTES = 512 * 1024

export type RemoteHostRuntimeToolId =
  'nextflow' | 'docker' | 'singularity' | 'apptainer' | 'micromamba' | 'conda' | 'mamba'

const TOOL_LABELS: Record<RemoteHostRuntimeToolId, string> = {
  nextflow: 'Nextflow',
  docker: 'Docker',
  singularity: 'Singularity',
  apptainer: 'Apptainer',
  micromamba: 'micromamba',
  conda: 'conda',
  mamba: 'mamba'
}

const TOOL_ORDER = Object.keys(TOOL_LABELS) as readonly RemoteHostRuntimeToolId[]

export interface RemoteHostRuntimeToolStatus {
  id: RemoteHostRuntimeToolId
  label: string
  status: 'ready' | 'missing'
  version?: string
  path?: string
}

export interface RemoteHostManagedEnvironmentEntry {
  dirName: string
  name: string
  ref?: string
  baseRef?: string
  addedPackages?: string[]
  packages?: string[]
  path: string
  interpreters: string[]
}

export interface EnvironmentDiagnosticRemoteHostProbe {
  hostProfileId: string
  hostAlias: string
  hostLabel?: string
  workspacePath?: string
  configuredRuntimeRoot?: string
  resolvedRuntimeRoot?: string
  os?: string
  arch?: string
  cpuCount?: number
  totalMemoryBytes?: number
  availableMemoryBytes?: number
  workspaceDisk?: { path: string; freeBytes: number; totalBytes: number }
  tools: RemoteHostRuntimeToolStatus[]
  preferredWrapperRuntime?: RemoteContainerRuntime
  managedEnvironments: RemoteHostManagedEnvironmentEntry[]
  cluster?: RemoteHostClusterCapabilities
  probeError?: string
  probedAt: string
  cached?: boolean
}

export interface RemoteHostProbeTarget {
  hostProfileId: string
  hostAlias: string
  hostLabel?: string
  workspacePath?: string
  configuredRuntimeRoot?: string
  nextflowPath?: string
  singularityPath?: string
  dockerPath?: string
  micromambaPath?: string
  preferredWrapperRuntime?: RemoteContainerRuntime
  connection?: RemoteConnectionConfig
}

export interface ProbeRemoteHostOptions {
  timeoutMs?: number
  signal?: AbortSignal
  now?: () => number
  bypassCache?: boolean
  connectImpl?: (config: RemoteConnectionConfig) => Promise<RemoteSshSession>
}

const probeCache = new Map<
  string,
  { readonly expiresAt: number; readonly report: EnvironmentDiagnosticRemoteHostProbe }
>()

export const clearRemoteDiagnoseCache = (): void => {
  probeCache.clear()
}

export const remoteDiagnoseCacheSize = (): number => probeCache.size

function remoteDiagnoseCacheKey(target: RemoteHostProbeTarget): string {
  return JSON.stringify([
    target.hostProfileId,
    target.workspacePath ?? '',
    target.configuredRuntimeRoot ?? DEFAULT_REMOTE_RUNTIME_ROOT,
    target.nextflowPath ?? '',
    target.singularityPath ?? '',
    target.dockerPath ?? '',
    target.micromambaPath ?? '',
    target.preferredWrapperRuntime ?? ''
  ])
}

function cloneProbe(
  probe: EnvironmentDiagnosticRemoteHostProbe,
  cached: boolean
): EnvironmentDiagnosticRemoteHostProbe {
  return {
    ...probe,
    ...(probe.workspaceDisk ? { workspaceDisk: { ...probe.workspaceDisk } } : {}),
    tools: probe.tools.map((tool) => ({ ...tool })),
    managedEnvironments: probe.managedEnvironments.map((env) => ({
      ...env,
      ...(env.addedPackages ? { addedPackages: [...env.addedPackages] } : {}),
      ...(env.packages ? { packages: [...env.packages] } : {}),
      interpreters: [...env.interpreters]
    })),
    ...(probe.cluster
      ? {
          cluster: {
            ...probe.cluster,
            ...(probe.cluster.insideJob ? { insideJob: { ...probe.cluster.insideJob } } : {}),
            schedulers: { ...probe.cluster.schedulers },
            ...(probe.cluster.queues ? { queues: probe.cluster.queues.map((q) => ({ ...q })) } : {})
          }
        }
      : {}),
    cached
  }
}

function readCachedProbe(
  key: string,
  nowMs: number
): EnvironmentDiagnosticRemoteHostProbe | undefined {
  const entry = probeCache.get(key)
  if (!entry) return undefined
  if (nowMs >= entry.expiresAt) {
    probeCache.delete(key)
    return undefined
  }
  probeCache.delete(key)
  probeCache.set(key, entry)
  return cloneProbe(entry.report, true)
}

function writeCachedProbe(
  key: string,
  report: EnvironmentDiagnosticRemoteHostProbe,
  nowMs: number
): void {
  if (report.probeError) return
  if (probeCache.has(key)) probeCache.delete(key)
  else if (probeCache.size >= REMOTE_DIAGNOSE_CACHE_MAX_ENTRIES) {
    const oldestKey = probeCache.keys().next().value
    if (oldestKey !== undefined) probeCache.delete(oldestKey)
  }
  probeCache.set(key, {
    expiresAt: nowMs + REMOTE_DIAGNOSE_CACHE_TTL_MS,
    report: cloneProbe(report, false)
  })
}

function safeShellPath(value: string | undefined): string {
  if (!value) return ''
  const trimmed = value.trim()
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return ''
  return trimmed
}

/**
 * Builds ONE read-only POSIX shell script to gather remote host OS/arch, CPU,
 * memory, workspace disk, container/workflow/package runtimes, and managed envs.
 */
export function buildRemoteHostProbeScript(input: {
  workspacePath?: string
  configuredRuntimeRoot?: string
  nextflowPath?: string
  singularityPath?: string
  dockerPath?: string
  micromambaPath?: string
}): string {
  const workspacePath = safeShellPath(input.workspacePath)
  const runtimeRoot = safeShellPath(input.configuredRuntimeRoot) || DEFAULT_REMOTE_RUNTIME_ROOT
  const nextflowPath = safeShellPath(input.nextflowPath)
  const singularityPath = safeShellPath(input.singularityPath)
  const dockerPath = safeShellPath(input.dockerPath)
  const micromambaPath = safeShellPath(input.micromambaPath)

  return [
    `printf '%s\\n' ${shellQuote(REMOTE_DIAGNOSE_BEGIN_SENTINEL)}`,
    'phi_emit() { printf \'%s=%s\\n\' "$1" "$2"; }',
    'phi_tmp_dir="${TMPDIR:-/tmp}/.phi-remote-diag-$$"',
    'if ! mkdir "$phi_tmp_dir" 2>/dev/null; then phi_tmp_dir=""; fi',
    'trap \'if [ -n "$phi_tmp_dir" ]; then rm -rf "$phi_tmp_dir" 2>/dev/null || true; fi\' 0 1 2 3 15',
    `printf 'OS=%s\\n' "$(uname -s 2>/dev/null || true)"`,
    `printf 'ARCH=%s\\n' "$(uname -m 2>/dev/null || true)"`,
    `phi_cpus=$(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || true)`,
    `printf 'CPU_COUNT=%s\\n' "$phi_cpus"`,
    'if [ -r /proc/meminfo ]; then',
    `  awk '/^(MemTotal|MemAvailable|MemFree):/ { sub(/:/, "", $1); printf "MEM_%s_KB=%s\\n", $1, $2 }' /proc/meminfo 2>/dev/null || true`,
    'fi',
    `phi_ws=${shellQuote(workspacePath)}`,
    'case "$phi_ws" in',
    '  /*)',
    '    if [ -e "$phi_ws" ]; then',
    `      df -Pk "$phi_ws" 2>/dev/null | awk 'NR > 1 && $2 ~ /^[0-9]+$/ && $4 ~ /^[0-9]+$/ { total=$2; avail=$4 } END { if (total != "") printf "WS_DISK_TOTAL_KB=%s\\nWS_DISK_AVAIL_KB=%s\\n", total, avail }' || true`,
    '    fi',
    '    ;;',
    'esac',
    `phi_rt_cfg=${shellQuote(runtimeRoot)}`,
    'phi_rt=""',
    'case "$phi_rt_cfg" in',
    '  /*) phi_rt=$phi_rt_cfg ;;',
    `  '~/'*) [ -n "\${HOME:-}" ] && phi_rt="\${HOME}/\${phi_rt_cfg#\\~/}" ;;`,
    `  '~') [ -n "\${HOME:-}" ] && phi_rt="$HOME" ;;`,
    'esac',
    'if [ -n "$phi_rt" ] && [ -d "$phi_rt" ]; then',
    `  phi_rt_real=$(CDPATH= cd -P -- "$phi_rt" 2>/dev/null && printf '%s' "$PWD" || printf '%s' "$phi_rt")`,
    '  phi_rt=$phi_rt_real',
    'fi',
    'if [ -n "$phi_rt" ]; then',
    `  printf 'RUNTIME_ROOT=%s\\n' "$phi_rt"`,
    'fi',
    'phi_has_timeout=0',
    'if command -v timeout >/dev/null 2>&1; then phi_has_timeout=1; fi',
    'phi_ver() {',
    '  phi_sec=$1',
    '  shift',
    '  if [ "$phi_has_timeout" -eq 1 ]; then',
    '    phi_raw=$(timeout "$phi_sec" "$@" 2>&1) || return 1',
    '  else',
    '    phi_raw=$("$@" 2>&1) || return 1',
    '  fi',
    `  printf '%s\\n' "$phi_raw" | head -n 5 | tr '\\t\\r\\n' '   '`,
    '}',
    'phi_check_tool() {',
    '  phi_id=$1',
    '  phi_bin=$2',
    '  shift 2',
    '  if [ -n "$phi_bin" ]; then',
    '    phi_ver_raw=$(phi_ver 2 "$phi_bin" "$@" || true)',
    `    printf 'TOOL=%s\\t1\\t%s\\t%s\\n' "$phi_id" "$phi_bin" "$phi_ver_raw"`,
    '  else',
    `    printf 'TOOL=%s\\t0\\t\\t\\n' "$phi_id"`,
    '  fi',
    '}',
    'phi_cfg_bin() {',
    '  case "$1" in',
    '    /*) [ -f "$1" ] && [ -x "$1" ] && printf \'%s\' "$1" ;;',
    `    '~/'*) [ -n "\${HOME:-}" ] && [ -f "\${HOME}/\${1#\\~/}" ] && [ -x "\${HOME}/\${1#\\~/}" ] && printf '%s' "\${HOME}/\${1#\\~/}" ;;`,
    '  esac',
    '}',
    `phi_nf=$(phi_cfg_bin ${shellQuote(nextflowPath)})`,
    'if [ -z "$phi_nf" ]; then',
    '  phi_nf=$(command -v nextflow 2>/dev/null || true)',
    'fi',
    'if [ -z "$phi_nf" ] && [ -n "${HOME:-}" ] && [ -f "$HOME/.local/bin/nextflow" ] && [ -x "$HOME/.local/bin/nextflow" ]; then',
    '  phi_nf="$HOME/.local/bin/nextflow"',
    'fi',
    'if [ -n "$phi_nf" ]; then',
    '  phi_nf_path="$PATH"',
    '  phi_nf_dir=""',
    '  case "$phi_nf" in',
    '    */*) phi_nf_dir=${phi_nf%/*}; [ -n "$phi_nf_dir" ] && phi_nf_path="$phi_nf_dir:$PATH" ;;',
    '  esac',
    '  phi_nf_ver=$(if [ -n "$phi_nf_dir" ] && [ -x "$phi_nf_dir/java" ]; then unset JAVA_HOME JAVA_CMD; export JAVA_CMD="$phi_nf_dir/java"; fi; PATH="$phi_nf_path" NXF_OFFLINE=true NXF_ANSI_LOG=false phi_ver 4 "$phi_nf" -version || true)',
    `  printf 'TOOL=nextflow\\t1\\t%s\\t%s\\n' "$phi_nf" "$phi_nf_ver"`,
    'else',
    `  printf 'TOOL=nextflow\\t0\\t\\t\\n'`,
    'fi',
    `phi_docker_cfg=$(phi_cfg_bin ${shellQuote(dockerPath)})`,
    `phi_sing_cfg=$(phi_cfg_bin ${shellQuote(singularityPath)})`,
    'phi_sing_is_apptainer=0',
    'case "${phi_sing_cfg##*/}" in apptainer*) phi_sing_is_apptainer=1 ;; esac',
    'for phi_t in docker singularity apptainer conda mamba; do',
    '  phi_p=""',
    '  if [ "$phi_t" = "docker" ] && [ -n "$phi_docker_cfg" ]; then',
    '    phi_p="$phi_docker_cfg"',
    '  elif [ "$phi_t" = "apptainer" ] && [ -n "$phi_sing_cfg" ] && [ "$phi_sing_is_apptainer" -eq 1 ]; then',
    '    phi_p="$phi_sing_cfg"',
    '  elif [ "$phi_t" = "singularity" ] && [ -n "$phi_sing_cfg" ] && [ "$phi_sing_is_apptainer" -eq 0 ]; then',
    '    phi_p="$phi_sing_cfg"',
    '  fi',
    '  if [ -z "$phi_p" ]; then',
    '    phi_p=$(command -v "$phi_t" 2>/dev/null || true)',
    '  fi',
    '  phi_check_tool "$phi_t" "$phi_p" --version',
    'done',
    `phi_mm=$(phi_cfg_bin ${shellQuote(micromambaPath)})`,
    'if [ -z "$phi_mm" ] && [ -n "$phi_rt" ]; then',
    '  for phi_cand in "$phi_rt"/bin/micromamba-*/micromamba "$phi_rt"/bin/micromamba; do',
    '    if [ -x "$phi_cand" ]; then phi_mm="$phi_cand"; fi',
    '  done',
    'fi',
    'if [ -z "$phi_mm" ]; then',
    '  phi_mm=$(command -v micromamba 2>/dev/null || true)',
    'fi',
    'phi_check_tool micromamba "$phi_mm" --version',
    'phi_fs_target="${phi_ws:-$HOME}"',
    'phi_fs=$(stat -f -c %T "$phi_fs_target" 2>/dev/null || stat -f %T "$phi_fs_target" 2>/dev/null || true)',
    'case "$phi_fs" in',
    '  nfs*|NFS*|cifs*|smb*|afs*|lustre*|gpfs*|panfs*|ceph*|fuse.sshfs*) phi_emit storage.shared 1 ;;',
    '  ext*|xfs*|btrfs*|tmpfs*|overlay*|apfs*|ufs*) phi_emit storage.shared 0 ;;',
    'esac',
    CLUSTER_FAST_PROBE_SNIPPET,
    CLUSTER_SLOW_PROBE_SNIPPET,
    'phi_probe_cluster',
    'if [ -n "$phi_rt" ] && [ -d "$phi_rt/envs" ]; then',
    '  phi_env_count=0',
    '  for phi_ed in "$phi_rt"/envs/*; do',
    '    [ -d "$phi_ed" ] || continue',
    '    phi_ename=${phi_ed##*/}',
    '    [ "$phi_ename" = "aliases" ] && continue',
    '    [ "$phi_ename" = ".tmp" ] && continue',
    '    case "$phi_ename" in .*) continue ;; esac',
    '    phi_has_marker=0',
    '    if [ -f "$phi_ed/.phi-remote-env.json" ]; then phi_has_marker=1; fi',
    '    phi_bins=""',
    '    if [ -x "$phi_ed/bin/python" ] || [ -x "$phi_ed/bin/python3" ] || [ -x "$phi_ed/venv/bin/python" ] || [ -x "$phi_ed/venv/bin/python3" ]; then phi_bins="${phi_bins}python,"; fi',
    '    if [ -x "$phi_ed/bin/R" ] || [ -x "$phi_ed/bin/Rscript" ]; then phi_bins="${phi_bins}R,"; fi',
    '    if [ -x "$phi_ed/bin/nextflow" ]; then phi_bins="${phi_bins}nextflow,"; fi',
    '    if [ "$phi_has_marker" -eq 0 ] && [ ! -d "$phi_ed/bin" ] && [ ! -d "$phi_ed/venv/bin" ] && [ -z "$phi_bins" ]; then continue; fi',
    '    phi_mjson=""',
    '    if [ "$phi_has_marker" -eq 1 ]; then',
    `      phi_mjson=$(head -c 65536 "$phi_ed/.phi-remote-env.json" 2>/dev/null | tr '\\r\\n\\t' '   ' || true)`,
    '    fi',
    `    printf 'ENV=%s\\t\\t\\t%s\\t%s\\t\\t\\t\\t%s\\n' "$phi_ename" "$phi_ed" "\${phi_bins%,}" "$phi_mjson"`,
    '    phi_env_count=$((phi_env_count + 1))',
    '    [ "$phi_env_count" -ge 64 ] && break',
    '  done',
    'fi',
    `printf '%s\\n' ${shellQuote(REMOTE_DIAGNOSE_END_SENTINEL)}`
  ].join('\n')
}

export function extractToolVersion(raw: string): string | undefined {
  const cleaned = raw.trim()
  if (!cleaned) return undefined
  const afterVersion = /\bversion\s+v?(\d+\.\d+(?:\.\d+)*(?:-[A-Za-z0-9._]+)?)(?![/\w])/i.exec(
    cleaned
  )
  if (afterVersion?.[1]) return afterVersion[1]
  for (const token of cleaned.split(/[\s,;]+/)) {
    if (token.includes('/')) continue
    const match = /^v?(\d+\.\d+(?:\.\d+)*(?:-[A-Za-z0-9._]+)?)$/.exec(token)
    if (match?.[1]) return match[1]
  }
  return undefined
}

function parseIntField(value: string | undefined, allowZero: boolean): number | undefined {
  const trimmed = value?.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && (allowZero ? parsed >= 0 : parsed > 0) ? parsed : undefined
}

function isToolId(value: string): value is RemoteHostRuntimeToolId {
  return (TOOL_ORDER as readonly string[]).includes(value)
}

type RemoteHostProbeIdentity = Pick<
  RemoteHostProbeTarget,
  | 'hostProfileId'
  | 'hostAlias'
  | 'hostLabel'
  | 'workspacePath'
  | 'configuredRuntimeRoot'
  | 'preferredWrapperRuntime'
>

function baseProbeFields(
  target: RemoteHostProbeIdentity,
  probedAt: string
): RemoteHostProbeIdentity & { probedAt: string } {
  return {
    hostProfileId: target.hostProfileId,
    hostAlias: target.hostAlias,
    ...(target.hostLabel ? { hostLabel: target.hostLabel } : {}),
    ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
    ...(target.configuredRuntimeRoot
      ? { configuredRuntimeRoot: target.configuredRuntimeRoot }
      : {}),
    ...(target.preferredWrapperRuntime
      ? { preferredWrapperRuntime: target.preferredWrapperRuntime }
      : {}),
    probedAt
  }
}

function parseToolRow(value: string): RemoteHostRuntimeToolStatus | undefined {
  const [rawId = '', rawPresent = '0', rawPath = '', rawVersion = ''] = value.split('\t')
  const id = rawId.trim()
  if (!isToolId(id)) return undefined
  const present = rawPresent.trim() === '1'
  const path = rawPath.trim()
  const version = present ? extractToolVersion(rawVersion) : undefined
  return {
    id,
    label: TOOL_LABELS[id],
    status: present ? 'ready' : 'missing',
    ...(version ? { version } : {}),
    ...(present && path ? { path } : {})
  }
}

function parseCsvField(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function namedObjectList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const names: string[] = []
  for (const item of value) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const name = (item as Record<string, unknown>).name
      if (typeof name === 'string' && name.trim().length > 0) names.push(name.trim())
    }
  }
  return names
}

function parseEnvMarkerJson(raw: string):
  | {
      name?: string
      ref?: string
      baseRef?: string
      addedPackages: string[]
      packages: string[]
    }
  | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const str = (key: string): string | undefined => {
    const val = obj[key]
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined
  }
  const rSpec =
    obj.rSpec && typeof obj.rSpec === 'object' && !Array.isArray(obj.rSpec)
      ? (obj.rSpec as Record<string, unknown>)
      : undefined
  const mergedPackages = [
    ...new Set([
      ...stringList(obj.packages),
      ...stringList(rSpec?.packages),
      ...namedObjectList(rSpec?.archived),
      ...namedObjectList(rSpec?.github),
      ...namedObjectList(obj.sourcePackages)
    ])
  ]
  return {
    name: str('name'),
    ref: str('ref'),
    baseRef: str('baseRef'),
    addedPackages: stringList(obj.added),
    packages: mergedPackages
  }
}

function parseEnvRow(value: string): RemoteHostManagedEnvironmentEntry | undefined {
  const [
    rawDir = '',
    rawName = '',
    rawRef = '',
    rawPath = '',
    rawBins = '',
    rawBase = '',
    rawAdded = '',
    rawPkgs = '',
    rawMarkerJson = ''
  ] = value.split('\t')
  const dirName = rawDir.trim()
  const path = rawPath.trim()
  if (!dirName || !path) return undefined
  const fromJson = rawMarkerJson ? parseEnvMarkerJson(rawMarkerJson) : undefined
  const markerRef = fromJson?.ref ?? rawRef.trim()
  const baseRef = fromJson?.baseRef ?? rawBase.trim()
  const addedPackages = fromJson ? fromJson.addedPackages : parseCsvField(rawAdded)
  const packages = fromJson ? fromJson.packages : parseCsvField(rawPkgs)
  return {
    dirName,
    name: fromJson?.name ?? (rawName.trim() || dirName),
    ...(markerRef ? { ref: markerRef } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(addedPackages.length > 0 ? { addedPackages } : {}),
    ...(packages.length > 0 ? { packages } : {}),
    path,
    interpreters: rawBins
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  }
}

function parseRemoteDiagnoseCluster(
  clusterRows: ReadonlyMap<string, string>,
  toolMap: ReadonlyMap<RemoteHostRuntimeToolId, RemoteHostRuntimeToolStatus>
): RemoteHostClusterCapabilities | undefined {
  if (![...clusterRows.keys()].some((k) => k.startsWith('cluster.'))) return undefined
  const toolCap = (id: RemoteHostRuntimeToolId): { readonly state: 'available' | 'unavailable' } =>
    toolMap.get(id)?.status === 'ready' ? { state: 'available' } : { state: 'unavailable' }
  const sharedVal = clusterRows.get('storage.shared')
  const condaReady =
    toolMap.get('conda')?.status === 'ready' ||
    toolMap.get('mamba')?.status === 'ready' ||
    toolMap.get('micromamba')?.status === 'ready'
  return parseClusterCapabilities(clusterRows, {
    slowComplete: true,
    sharedFileSystem:
      sharedVal === '1'
        ? { state: 'available' }
        : sharedVal === '0'
          ? { state: 'unavailable' }
          : undefined,
    containerRuntimes: {
      docker: toolCap('docker'),
      singularity: toolCap('singularity'),
      apptainer: toolCap('apptainer')
    },
    condaCapability: { state: condaReady ? 'available' : 'unavailable' }
  })
}

interface ParsedProbeBody {
  os?: string
  arch?: string
  cpuCount?: number
  memTotalKb?: number
  memAvailableKb?: number
  memFreeKb?: number
  wsDiskTotalKb?: number
  wsDiskAvailKb?: number
  resolvedRuntimeRoot?: string
  toolMap: Map<RemoteHostRuntimeToolId, RemoteHostRuntimeToolStatus>
  managedEnvironments: RemoteHostManagedEnvironmentEntry[]
  clusterRows: Map<string, string>
}

const NUMERIC_PROBE_FIELDS: Readonly<
  Record<
    string,
    {
      field:
        | 'cpuCount'
        | 'memTotalKb'
        | 'memAvailableKb'
        | 'memFreeKb'
        | 'wsDiskTotalKb'
        | 'wsDiskAvailKb'
      allowZero: boolean
    }
  >
> = {
  CPU_COUNT: { field: 'cpuCount', allowZero: false },
  MEM_MemTotal_KB: { field: 'memTotalKb', allowZero: false },
  MEM_MemAvailable_KB: { field: 'memAvailableKb', allowZero: true },
  MEM_MemFree_KB: { field: 'memFreeKb', allowZero: true },
  WS_DISK_TOTAL_KB: { field: 'wsDiskTotalKb', allowZero: false },
  WS_DISK_AVAIL_KB: { field: 'wsDiskAvailKb', allowZero: true }
}

function applyProbeBodyLine(acc: ParsedProbeBody, rawLine: string): void {
  const eqIndex = rawLine.indexOf('=')
  if (eqIndex <= 0) return
  const key = rawLine.slice(0, eqIndex).trim()
  const value = rawLine.slice(eqIndex + 1)
  const numeric = NUMERIC_PROBE_FIELDS[key]
  if (numeric) {
    acc[numeric.field] = parseIntField(value, numeric.allowZero)
    return
  }
  if (key === 'OS') acc.os = value.trim() || acc.os
  else if (key === 'ARCH') acc.arch = value.trim() || acc.arch
  else if (key === 'RUNTIME_ROOT') acc.resolvedRuntimeRoot = value.trim() || acc.resolvedRuntimeRoot
  else if (key === 'TOOL') {
    const tool = parseToolRow(value)
    if (tool) acc.toolMap.set(tool.id, tool)
  } else if (key === 'ENV') {
    const env = parseEnvRow(value)
    if (env) acc.managedEnvironments.push(env)
  } else if (key.startsWith('cluster.') || key === 'storage.shared') {
    acc.clusterRows.set(key, value.trim())
  }
}

function buildProbeMetrics(
  acc: ParsedProbeBody,
  workspacePath: string | undefined
): Partial<EnvironmentDiagnosticRemoteHostProbe> {
  const totalMemoryBytes = acc.memTotalKb !== undefined ? acc.memTotalKb * 1024 : undefined
  const effectiveAvailKb = acc.memAvailableKb ?? acc.memFreeKb
  const availableMemoryBytes = effectiveAvailKb !== undefined ? effectiveAvailKb * 1024 : undefined
  const workspaceDisk =
    workspacePath && acc.wsDiskTotalKb !== undefined && acc.wsDiskAvailKb !== undefined
      ? {
          path: workspacePath,
          freeBytes: acc.wsDiskAvailKb * 1024,
          totalBytes: acc.wsDiskTotalKb * 1024
        }
      : undefined
  return {
    ...(acc.resolvedRuntimeRoot ? { resolvedRuntimeRoot: acc.resolvedRuntimeRoot } : {}),
    ...(acc.os ? { os: acc.os } : {}),
    ...(acc.arch ? { arch: acc.arch } : {}),
    ...(acc.cpuCount !== undefined ? { cpuCount: acc.cpuCount } : {}),
    ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}),
    ...(availableMemoryBytes !== undefined ? { availableMemoryBytes } : {}),
    ...(workspaceDisk ? { workspaceDisk } : {})
  }
}

export function parseRemoteHostProbeOutput(
  stdout: string,
  target: RemoteHostProbeIdentity,
  probedAt: string
): EnvironmentDiagnosticRemoteHostProbe {
  const lines = stdout.split(/\r?\n/)
  const beginIndex = lines.findIndex((line) => line.trim() === REMOTE_DIAGNOSE_BEGIN_SENTINEL)
  if (beginIndex < 0) {
    return buildProbeErrorResult(target, 'Remote probe output missing sentinel header', probedAt)
  }
  const endIndex = lines.findIndex(
    (line, idx) => idx > beginIndex && line.trim() === REMOTE_DIAGNOSE_END_SENTINEL
  )
  const bodyLines =
    endIndex > beginIndex ? lines.slice(beginIndex + 1, endIndex) : lines.slice(beginIndex + 1)

  const acc: ParsedProbeBody = {
    toolMap: new Map(),
    managedEnvironments: [],
    clusterRows: new Map()
  }
  for (const rawLine of bodyLines) applyProbeBodyLine(acc, rawLine)

  const tools = TOOL_ORDER.flatMap((id) => {
    const entry = acc.toolMap.get(id)
    return entry ? [entry] : []
  })
  const cluster = parseRemoteDiagnoseCluster(acc.clusterRows, acc.toolMap)

  return {
    ...baseProbeFields(target, probedAt),
    ...buildProbeMetrics(acc, target.workspacePath),
    tools,
    managedEnvironments: acc.managedEnvironments,
    ...(cluster ? { cluster } : {})
  }
}

function conciseErrorMessage(error: unknown): string {
  const raw = errorMessage(error).replace(/\s+/g, ' ').trim()
  if (!raw) return 'Remote host probe failed'
  return raw.length > 240 ? `${raw.slice(0, 237)}...` : raw
}

function buildProbeErrorResult(
  target: RemoteHostProbeIdentity,
  probeError: string,
  probedAt: string
): EnvironmentDiagnosticRemoteHostProbe {
  return {
    ...baseProbeFields(target, probedAt),
    tools: [],
    managedEnvironments: [],
    probeError
  }
}

async function runWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) throw new Error('Remote host probe aborted')
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = (): void => finish(() => reject(new Error('Remote host probe aborted')))
    const timer = setTimeout(
      () => finish(() => reject(new Error(`Remote host probe timed out after ${timeoutMs}ms`))),
      timeoutMs
    )
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    )
  })
}

async function execProbeScript(
  session: RemoteSshSession,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<RemoteExecResult> {
  const execPromise = session.execBounded
    ? session.execBounded(command, {
        timeoutMs,
        maxOutputBytes: REMOTE_PROBE_MAX_OUTPUT_BYTES,
        ...(signal ? { signal } : {})
      })
    : session.exec(command)
  return runWithTimeout(execPromise, timeoutMs, signal)
}

/**
 * Executes a single lightweight read-only POSIX shell probe on the remote SSH host,
 * cached for 30s per (hostProfileId, workspacePath, runtimeRoot). Never throws.
 */
export async function probeRemoteHostEnvironment(
  target: RemoteHostProbeTarget,
  options: ProbeRemoteHostOptions = {}
): Promise<EnvironmentDiagnosticRemoteHostProbe> {
  const now = options.now ?? Date.now
  const nowMs = now()
  const probedAt = new Date(nowMs).toISOString()
  const cacheKey = remoteDiagnoseCacheKey(target)

  if (!options.bypassCache) {
    const cached = readCachedProbe(cacheKey, nowMs)
    if (cached) return cached
  }

  if (!target.connection) {
    return buildProbeErrorResult(
      target,
      'SSH connection profile unavailable for remote project',
      probedAt
    )
  }

  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS)
  const connect = options.connectImpl ?? connectSharedSshSession
  const startedAt = now()

  let session: RemoteSshSession | undefined
  try {
    const connectPromise = connect({
      ...target.connection,
      readyTimeoutMs: timeoutMs,
      execTimeoutMs: timeoutMs
    })
    // Ensure a late-settling session is closed cleanly if timeout/abort wins the race.
    connectPromise.catch(() => undefined)
    try {
      session = await runWithTimeout(connectPromise, timeoutMs, options.signal)
    } catch (error) {
      void connectPromise.then((lateSession) => lateSession.close()).catch(() => undefined)
      throw error
    }

    const remainingMs = Math.max(500, timeoutMs - Math.max(0, now() - startedAt))
    const script = buildRemoteHostProbeScript({
      workspacePath: target.workspacePath,
      configuredRuntimeRoot: target.configuredRuntimeRoot,
      nextflowPath: target.nextflowPath,
      singularityPath: target.singularityPath,
      dockerPath: target.dockerPath,
      micromambaPath: target.micromambaPath
    })
    const command = `sh -c ${shellQuote(script)}`
    const result = await execProbeScript(session, command, remainingMs, options.signal)
    const parsed = parseRemoteHostProbeOutput(result.stdout, target, probedAt)

    if (parsed.probeError) {
      const detail = result.stderr.trim()
      return buildProbeErrorResult(
        target,
        detail ? conciseErrorMessage(detail) : parsed.probeError,
        probedAt
      )
    }

    writeCachedProbe(cacheKey, parsed, now())
    return { ...parsed, cached: false }
  } catch (error) {
    return buildProbeErrorResult(target, conciseErrorMessage(error), probedAt)
  } finally {
    if (session) {
      await session.close().catch(() => undefined)
    }
  }
}
