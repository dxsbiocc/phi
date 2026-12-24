import { posix } from 'node:path'

import type {
  RemoteManagedEnvironmentBackend,
  RemoteManagedEnvironmentEntry,
  RemoteManagedEnvironmentRemoveResult,
  RemoteManagedEnvironmentSnapshot,
  RemoteManagedEnvironmentTrimCacheResult
} from '../../../shared/remoteEnvironmentTypes'
import { clearRemoteDiagnoseCache } from '../environment/remote-diagnose'
import { getRemoteHostProfile, remoteConnectionConfigForProfile } from '../remote-hosts'
import { normalizeRemoteRuntimeRoot, resolveRemoteRuntimeRoot } from '../remote-runtime-root'
import { readHostRuntimeRoot } from '../remote-runtime-root-store'
import { getPhiAgentDir } from '../runtime-paths'
import { shellQuote } from '../wrappers/remote-ssh-session'
import { connectSharedSshSession } from '../wrappers/shared-ssh-connection'
import { inferRemoteRuntimeKind, parsedRecord, type EnvironmentRecord } from './environment-record'
import { createRemoteRuntimeInputExec } from './input-exec'
import type { RemoteRuntimeInputExec } from './types'

const LIST_TIMEOUT_MS = 30_000
const MUTATION_TIMEOUT_MS = 60_000
const MAX_LIST_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_MUTATION_OUTPUT_BYTES = 64 * 1024
const VALID_ENV_ID = /^[a-f0-9]{64}$/
const REMOTE_CACHE_SUBDIRS = ['cache/uv', 'cache/r-spec', 'pkgs', 'sources', 'tmp'] as const
const REMOTE_CACHE_FOR_ITEMS = REMOTE_CACHE_SUBDIRS.map((sub) => `"$phi_root/${sub}"`).join(' ')

export interface RemoteManagedEnvironmentsOptions {
  agentDir?: string
  sshConfigPath?: string
  runtimeRoot?: string
  signal?: AbortSignal
  execWithInput?: RemoteRuntimeInputExec
}

interface ResolvedRemoteHostExec {
  configuredRoot: string
  execWithInput: RemoteRuntimeInputExec
  owned: boolean
}

function resolveRemoteHostExec(
  hostProfileId: string,
  options: RemoteManagedEnvironmentsOptions
): ResolvedRemoteHostExec {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const configuredRoot = normalizeRemoteRuntimeRoot(
    options.runtimeRoot ??
      resolveRemoteRuntimeRoot({
        hostOverride: readHostRuntimeRoot(hostProfileId, agentDir)
      }).configured
  )
  if (options.execWithInput) {
    return { configuredRoot, execWithInput: options.execWithInput, owned: false }
  }
  const profile = getRemoteHostProfile(hostProfileId, agentDir, options.sshConfigPath)
  if (!profile) throw new Error('SSH server profile not found')
  const connectConfig = remoteConnectionConfigForProfile(profile)
  return {
    configuredRoot,
    execWithInput: createRemoteRuntimeInputExec(() =>
      connectSharedSshSession(connectConfig, undefined, { allowCommandOverflow: true })
    ),
    owned: true
  }
}

function resolveRootShellSnippet(configuredRoot: string): string[] {
  return [
    `phi_configured=${shellQuote(configuredRoot)}`,
    'case "$phi_configured" in',
    '  /*) phi_root=$phi_configured ;;',
    "  '~/'*) phi_root=${HOME:?}/${phi_configured#\\~/} ;;",
    '  *) exit 20 ;;',
    'esac'
  ]
}

function buildListScript(configuredRoot: string): string {
  const lines = [
    'set -u',
    ...resolveRootShellSnippet(configuredRoot),
    'if [ ! -d "$phi_root" ] || [ -L "$phi_root" ]; then',
    '  printf \'ROOT\\t%s\\n\' "$phi_root"',
    "  printf 'CACHE\\t0\\n'",
    '  exit 0',
    'fi',
    'phi_root=$(CDPATH= cd -P -- "$phi_root" && printf %s "$PWD") || exit 21',
    'printf \'ROOT\\t%s\\n\' "$phi_root"',
    'phi_b64() {',
    '  if command -v base64 >/dev/null 2>&1; then',
    "    base64 | tr -d '\\r\\n'",
    '  elif command -v openssl >/dev/null 2>&1; then',
    "    openssl base64 -A | tr -d '\\r\\n'",
    '  else',
    '    return 1',
    '  fi',
    '}',
    'phi_du_kb() {',
    '  if [ -d "$1" ] && [ ! -L "$1" ]; then',
    "    du -sk -- \"$1\" 2>/dev/null | awk 'NR==1 {print $1}' || printf '0'",
    '  else',
    "    printf '0'",
    '  fi',
    '}',
    'phi_cache_kb=0',
    `for phi_cdir in ${REMOTE_CACHE_FOR_ITEMS}; do`,
    '  phi_ckb=$(phi_du_kb "$phi_cdir")',
    '  case "$phi_ckb" in ""|*[!0-9]*) phi_ckb=0 ;; esac',
    '  phi_cache_kb=$((phi_cache_kb + phi_ckb))',
    'done',
    'printf \'CACHE\\t%s\\n\' "$phi_cache_kb"',
    'if [ -d "$phi_root/envs/aliases" ] && [ ! -L "$phi_root/envs/aliases" ]; then',
    '  for phi_proj_dir in "$phi_root/envs/aliases"/*; do',
    '    [ -d "$phi_proj_dir" ] && [ ! -L "$phi_proj_dir" ] || continue',
    '    for phi_alias_file in "$phi_proj_dir"/*.json; do',
    '      [ -f "$phi_alias_file" ] && [ ! -L "$phi_alias_file" ] || continue',
    '      phi_alias_b64=$(phi_b64 < "$phi_alias_file" 2>/dev/null) || continue',
    '      printf \'ALIAS\\t%s\\n\' "$phi_alias_b64"',
    '    done',
    '  done',
    'fi',
    'if [ -d "$phi_root/envs" ] && [ ! -L "$phi_root/envs" ]; then',
    '  for phi_env_dir in "$phi_root/envs"/*; do',
    '    [ -d "$phi_env_dir" ] && [ ! -L "$phi_env_dir" ] || continue',
    '    phi_env_id=${phi_env_dir##*/}',
    '    case "$phi_env_id" in',
    '      *[!a-f0-9]*) continue ;;',
    '    esac',
    '    [ "${#phi_env_id}" = 64 ] || continue',
    '    phi_kb=$(phi_du_kb "$phi_env_dir")',
    '    case "$phi_kb" in ""|*[!0-9]*) phi_kb=0 ;; esac',
    '    phi_marker="$phi_env_dir/.phi-remote-env.json"',
    '    phi_marker_b64=""',
    '    phi_ready=0',
    '    if [ -f "$phi_marker" ] && [ ! -L "$phi_marker" ]; then',
    '      phi_marker_b64=$(phi_b64 < "$phi_marker" 2>/dev/null) || phi_marker_b64=""',
    '      if grep -q \'"backend"[[:space:]]*:[[:space:]]*"uv"\' "$phi_marker" 2>/dev/null; then',
    '        if [ -f "$phi_env_dir/.phi-uv-ready.json" ] && [ ! -L "$phi_env_dir/.phi-uv-ready.json" ] && [ -x "$phi_env_dir/venv/bin/python" ]; then phi_ready=1; fi',
    '      elif [ -f "$phi_env_dir/conda-meta/history" ] && [ ! -L "$phi_env_dir/conda-meta/history" ]; then',
    '        phi_ready=1',
    '      fi',
    '    fi',
    '    printf \'ENV\\t%s\\t%s\\t%s\\t%s\\n\' "$phi_env_id" "$phi_kb" "$phi_ready" "$phi_marker_b64"',
    '  done',
    'fi',
    ''
  ]
  return lines.join('\n')
}

function buildRemoveScript(configuredRoot: string, envId: string): string {
  const lines = [
    'set -eu',
    ...resolveRootShellSnippet(configuredRoot),
    'if [ ! -d "$phi_root" ] || [ -L "$phi_root" ]; then',
    "  printf 'REMOVED\\t0\\t0\\n'",
    '  exit 0',
    'fi',
    'phi_root=$(CDPATH= cd -P -- "$phi_root" && printf %s "$PWD")',
    `phi_env_id=${shellQuote(envId)}`,
    'phi_target="$phi_root/envs/$phi_env_id"',
    'if [ -L "$phi_target" ]; then exit 42; fi',
    'phi_removed=0',
    'phi_kb=0',
    'if [ -d "$phi_target" ]; then',
    "  phi_kb=$(du -sk -- \"$phi_target\" 2>/dev/null | awk 'NR==1 {print $1}' || printf '0')",
    '  case "$phi_kb" in ""|*[!0-9]*) phi_kb=0 ;; esac',
    '  rm -rf -- "$phi_target"',
    '  phi_removed=1',
    'fi',
    'if [ -d "$phi_root/envs/aliases" ] && [ ! -L "$phi_root/envs/aliases" ]; then',
    '  for phi_proj_dir in "$phi_root/envs/aliases"/*; do',
    '    [ -d "$phi_proj_dir" ] && [ ! -L "$phi_proj_dir" ] || continue',
    '    for phi_alias_file in "$phi_proj_dir"/*.json; do',
    '      [ -f "$phi_alias_file" ] && [ ! -L "$phi_alias_file" ] || continue',
    '      if grep -Eq -- "\\"envId\\"[[:space:]]*:[[:space:]]*\\"$phi_env_id\\"" "$phi_alias_file" 2>/dev/null; then',
    '        rm -f -- "$phi_alias_file" || true',
    '      fi',
    '    done',
    '  done',
    'fi',
    'printf \'REMOVED\\t%s\\t%s\\n\' "$phi_removed" "$phi_kb"',
    ''
  ]
  return lines.join('\n')
}

function buildTrimCacheScript(configuredRoot: string): string {
  const lines = [
    'set -eu',
    ...resolveRootShellSnippet(configuredRoot),
    'if [ ! -d "$phi_root" ] || [ -L "$phi_root" ]; then',
    "  printf 'FREED\\t0\\n'",
    '  exit 0',
    'fi',
    'phi_root=$(CDPATH= cd -P -- "$phi_root" && printf %s "$PWD")',
    'phi_freed_kb=0',
    `for phi_cdir in ${REMOTE_CACHE_FOR_ITEMS}; do`,
    '  if [ -d "$phi_cdir" ] && [ ! -L "$phi_cdir" ]; then',
    "    phi_kb=$(du -sk -- \"$phi_cdir\" 2>/dev/null | awk 'NR==1 {print $1}' || printf '0')",
    '    case "$phi_kb" in ""|*[!0-9]*) phi_kb=0 ;; esac',
    '    rm -rf -- "$phi_cdir"',
    '    phi_freed_kb=$((phi_freed_kb + phi_kb))',
    '  fi',
    'done',
    'printf \'FREED\\t%s\\n\' "$phi_freed_kb"',
    ''
  ]
  return lines.join('\n')
}

function backendForRecord(record: EnvironmentRecord | undefined): RemoteManagedEnvironmentBackend {
  if (record?.backend === 'uv') return 'uv'
  if (record?.rSpec) return 'r-yaml'
  return 'conda'
}

function rPackagesForRecord(record: EnvironmentRecord | undefined): string[] {
  const names = new Set<string>()
  if (record?.rSpec) {
    for (const pkg of record.rSpec.packages ?? []) names.add(pkg)
    for (const pkg of record.rSpec.archived ?? []) names.add(pkg.name)
    for (const pkg of record.rSpec.github ?? []) names.add(pkg.name)
  }
  if (record?.sourcePackages) {
    for (const pkg of record.sourcePackages) {
      if (pkg.language === 'r' && pkg.name.trim()) names.add(pkg.name.trim())
    }
  }
  return [...names].sort()
}

function decodeBase64Utf8(encoded: string): string | undefined {
  if (!encoded) return undefined
  try {
    return Buffer.from(encoded, 'base64').toString('utf8')
  } catch {
    return undefined
  }
}

export function parseRemoteManagedEnvironmentListOutput(
  hostProfileId: string,
  fallbackRoot: string,
  stdout: string
): RemoteManagedEnvironmentSnapshot {
  let runtimeRoot = fallbackRoot
  let cacheBytes = 0
  const aliasesByEnvId = new Map<string, Set<string>>()
  const environments: RemoteManagedEnvironmentEntry[] = []

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    const kind = parts[0]
    if (kind === 'ROOT' && parts[1]) {
      runtimeRoot = parts[1]
      continue
    }
    if (kind === 'CACHE' && parts[1]) {
      const kb = Number.parseInt(parts[1], 10)
      cacheBytes = Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0
      continue
    }
    if (kind === 'ALIAS' && parts[1]) {
      const decoded = decodeBase64Utf8(parts[1])
      if (!decoded) continue
      try {
        const parsed = JSON.parse(decoded) as { envId?: unknown; ref?: unknown }
        if (
          typeof parsed.envId === 'string' &&
          VALID_ENV_ID.test(parsed.envId) &&
          typeof parsed.ref === 'string' &&
          parsed.ref.trim()
        ) {
          let set = aliasesByEnvId.get(parsed.envId)
          if (!set) {
            set = new Set<string>()
            aliasesByEnvId.set(parsed.envId, set)
          }
          set.add(parsed.ref.trim())
        }
      } catch {
        // ignore malformed alias files
      }
      continue
    }
    if (kind === 'ENV' && parts[1] && VALID_ENV_ID.test(parts[1])) {
      const envId = parts[1]
      const kb = Number.parseInt(parts[2] ?? '0', 10)
      const sizeBytes = Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0
      const witnessReady = parts[3] === '1'
      const markerText = decodeBase64Utf8(parts[4] ?? '')
      const record = markerText ? parsedRecord(markerText) : undefined
      const backend = backendForRecord(record)
      const runtimeKind = record ? inferRemoteRuntimeKind(record) : 'python'
      environments.push({
        envId,
        ref: record?.ref || `env:${envId.slice(0, 12)}`,
        baseRef: record?.baseRef || record?.ref || `env:${envId.slice(0, 12)}`,
        name: record?.name || envId.slice(0, 12),
        backend,
        runtimeKind,
        prefix: posix.join(runtimeRoot, 'envs', envId),
        state: witnessReady && record ? 'ready' : 'incomplete',
        sizeBytes,
        aliases: [],
        packages: record?.packages ? [...record.packages] : [],
        added: record?.added ? [...record.added] : [],
        rPackages: rPackagesForRecord(record),
        sourcePackageCount: record?.sourcePackages?.length ?? 0,
        ...(record?.pythonVersion ? { pythonVersion: record.pythonVersion } : {})
      })
    }
  }

  for (const env of environments) {
    env.aliases = [...(aliasesByEnvId.get(env.envId) ?? [])].sort()
  }

  environments.sort((left, right) => {
    if (left.state !== right.state) return left.state === 'ready' ? -1 : 1
    if (left.sizeBytes !== right.sizeBytes) return right.sizeBytes - left.sizeBytes
    return left.ref.localeCompare(right.ref)
  })

  return {
    hostProfileId,
    runtimeRoot,
    scannedAt: new Date().toISOString(),
    cacheBytes,
    environments
  }
}

export async function listRemoteManagedEnvironments(
  hostProfileId: string,
  options: RemoteManagedEnvironmentsOptions = {}
): Promise<RemoteManagedEnvironmentSnapshot> {
  const { configuredRoot, execWithInput, owned } = resolveRemoteHostExec(hostProfileId, options)
  try {
    const result = await execWithInput(buildListScript(configuredRoot), {
      signal: options.signal,
      timeoutMs: LIST_TIMEOUT_MS,
      maxOutputBytes: MAX_LIST_OUTPUT_BYTES
    })
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim() || `Unable to list remote environments (exit code ${result.code})`
      )
    }
    return parseRemoteManagedEnvironmentListOutput(hostProfileId, configuredRoot, result.stdout)
  } finally {
    if (owned) await execWithInput.close?.().catch(() => undefined)
  }
}

export async function removeRemoteManagedEnvironment(
  hostProfileId: string,
  envId: string,
  options: RemoteManagedEnvironmentsOptions = {}
): Promise<RemoteManagedEnvironmentRemoveResult> {
  if (!VALID_ENV_ID.test(envId)) {
    throw new Error('Remote environment ID is invalid')
  }
  const { configuredRoot, execWithInput, owned } = resolveRemoteHostExec(hostProfileId, options)
  try {
    const result = await execWithInput(buildRemoveScript(configuredRoot, envId), {
      signal: options.signal,
      timeoutMs: MUTATION_TIMEOUT_MS,
      maxOutputBytes: MAX_MUTATION_OUTPUT_BYTES
    })
    if (result.code === 42) {
      throw new Error('Refusing to remove a remote environment path that is a symlink')
    }
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim() || `Unable to remove remote environment (exit code ${result.code})`
      )
    }
    const line = result.stdout
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.startsWith('REMOVED\t'))
    const parts = line ? line.split('\t') : []
    const removed = parts[1] === '1'
    if (removed) clearRemoteDiagnoseCache()
    const kb = Number.parseInt(parts[2] ?? '0', 10)
    return {
      removed,
      envId,
      bytesFreed: Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0
    }
  } finally {
    if (owned) await execWithInput.close?.().catch(() => undefined)
  }
}

export async function trimRemoteManagedEnvironmentCache(
  hostProfileId: string,
  options: RemoteManagedEnvironmentsOptions = {}
): Promise<RemoteManagedEnvironmentTrimCacheResult> {
  const { configuredRoot, execWithInput, owned } = resolveRemoteHostExec(hostProfileId, options)
  try {
    const result = await execWithInput(buildTrimCacheScript(configuredRoot), {
      signal: options.signal,
      timeoutMs: MUTATION_TIMEOUT_MS,
      maxOutputBytes: MAX_MUTATION_OUTPUT_BYTES
    })
    if (result.code !== 0) {
      throw new Error(
        result.stderr.trim() || `Unable to trim remote environment cache (exit code ${result.code})`
      )
    }
    const line = result.stdout
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.startsWith('FREED\t'))
    const parts = line ? line.split('\t') : []
    const kb = Number.parseInt(parts[1] ?? '0', 10)
    return {
      bytesFreed: Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0
    }
  } finally {
    if (owned) await execWithInput.close?.().catch(() => undefined)
  }
}
