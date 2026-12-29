import { posix } from 'node:path'

import type { CranFallbackTransport } from '../envs/cran-source-fallback'
import { CRAN_CONTRIB_URL } from '../envs/source-packages'
import { shellQuote } from '../wrappers/remote-ssh-session'
import { classifyRemoteBuildFailure, RemoteBuildFailureError } from './build-failure-diagnostics'
import type { RemoteRuntimeWorkspace } from './types'

const INDEX_TIMEOUT_MS = 180_000
const ARCHIVE_TIMEOUT_MS = 300_000
const QUERY_OUTPUT_BYTES = 256 * 1024

/** Missing conda specs from a failed build (structured remote error or solver text). */
export function missingCondaSpecsOf(error: unknown): string[] | undefined {
  const diagnosis =
    error instanceof RemoteBuildFailureError
      ? error.diagnosis
      : error instanceof Error
        ? classifyRemoteBuildFailure(error.message, 'conda')
        : undefined
  if (diagnosis?.category !== 'package_not_found') return undefined
  return diagnosis.offendingSpecs
}

/** Transport that runs on the remote build host over the workspace's exec channel. */
export function remoteCranFallbackTransport(
  workspace: RemoteRuntimeWorkspace
): CranFallbackTransport {
  const run = async (script: string, signal: AbortSignal, timeoutMs: number): Promise<string> => {
    const result = await workspace.projectHost.exec.run(['sh', '-c', script], {
      cwd: workspace.projectRoot,
      signal,
      timeoutMs,
      maxOutputBytes: QUERY_OUTPUT_BYTES
    })
    if (result.code !== 0) {
      const detail = `${result.stderr}\n${result.stdout}`
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-4)
        .join(' | ')
      throw new Error(
        `CRAN source fallback failed on the server: ${detail || `exit ${result.code}`}`
      )
    }
    return result.stdout
  }
  let lastFetched = false
  return {
    queryIndex: async (lowerNames, signal, queryOptions) => {
      const forceRefresh = queryOptions?.refresh === true && !lastFetched
      if (forceRefresh) lastFetched = true
      const out = await run(
        buildCranIndexQueryScript(workspace.runtimeRoot, lowerNames, { refresh: forceRefresh }),
        signal,
        INDEX_TIMEOUT_MS
      )
      return out
    },
    fetchArchiveSha256: async (urls, signal) => {
      const stdout = await run(
        buildCranArchiveFetchScript(workspace.runtimeRoot, urls),
        signal,
        ARCHIVE_TIMEOUT_MS
      )
      const sha = /PHI_SHA256=([a-f0-9]{64})/.exec(stdout)?.[1]
      if (!sha) throw new Error('CRAN source fallback: server did not report an archive sha256')
      return sha
    }
  }
}

const DOWNLOAD_FN = [
  'phi_download() {',
  '  if command -v curl >/dev/null 2>&1; then',
  '    curl -fsSL --retry 2 --connect-timeout 30 --max-time 170 -o "$2" "$1"',
  '  elif command -v wget >/dev/null 2>&1; then',
  '    wget -q --tries=2 --timeout=30 -O "$2" "$1"',
  '  else',
  '    echo "PHI_SRC_ERR: neither curl nor wget is available on the server" >&2',
  '    return 1',
  '  fi',
  '}'
]

import { isValidCranPackageName } from '../envs/r-cran-closure'

/**
 * Cache CRAN `PACKAGES` under `<runtimeRoot>/cache/cran` (refreshed daily) and print only
 * the stanzas whose lower-cased `Package:` is requested, keeping output small.
 */
export function buildCranIndexQueryScript(
  runtimeRoot: string,
  lowerNames: readonly string[],
  options: { refresh?: boolean } = {}
): string {
  for (const name of lowerNames) {
    if (!isValidCranPackageName(name) || name !== name.toLowerCase()) {
      throw new Error(`invalid CRAN package name: ${name}`)
    }
  }
  const cacheDir = posix.join(runtimeRoot, 'cache', 'cran')
  const refreshCond = options.refresh
    ? 'true'
    : '[ ! -s "$phi_index" ] || ! grep -q \'^Package:\' "$phi_index" 2>/dev/null || [ -n "$(find "$phi_index" -mtime +0 2>/dev/null)" ]'
  return [
    'set -eu',
    ...DOWNLOAD_FN,
    `phi_dir=${shellQuote(cacheDir)}`,
    'phi_index="$phi_dir/PACKAGES"',
    'phi_tmp=""',
    'trap \'if [ -n "$phi_tmp" ]; then rm -f "$phi_tmp"; fi\' EXIT INT TERM',
    'mkdir -p "$phi_dir"',
    `if ${refreshCond}; then`,
    '  phi_tmp=$(mktemp "$phi_dir/.PACKAGES.XXXXXX")',
    `  if phi_download ${shellQuote(`${CRAN_CONTRIB_URL}/PACKAGES`)} "$phi_tmp" && grep -q '^Package:[[:space:]]*[A-Za-z]' "$phi_tmp" 2>/dev/null; then mv -f "$phi_tmp" "$phi_index"; phi_tmp=""; else rm -f "$phi_tmp"; phi_tmp=""; [ -s "$phi_index" ] && grep -q '^Package:' "$phi_index" 2>/dev/null || { echo "PHI_SRC_ERR: failed to download the CRAN PACKAGES index" >&2; exit 21; }; fi`,
    'fi',
    `tr -d '\\r' < "$phi_index" | awk -v want=${shellQuote(` ${lowerNames.join(' ')} `)} 'BEGIN { RS=""; FS="\\n" } { for (i = 1; i <= NF; i++) if ($i ~ /^Package:/) { name = $i; sub(/^Package:[ \\t]*/, "", name); if (index(want, " " tolower(name) " ")) { print; print "" } } }'`
  ].join('\n')
}

/** Download a source archive into `<runtimeRoot>/sources/<sha256>` and print its digest. */
export function buildCranArchiveFetchScript(runtimeRoot: string, urls: readonly string[]): string {
  const sourcesDir = posix.join(runtimeRoot, 'sources')
  return [
    'set -eu',
    ...DOWNLOAD_FN,
    `phi_sources=${shellQuote(sourcesDir)}`,
    'mkdir -p "$phi_sources"',
    '[ ! -L "$phi_sources" ] || { echo "PHI_SRC_ERR: sources cache directory is an unsafe symlink" >&2; exit 27; }',
    'phi_tmp=$(mktemp "$phi_sources/.resolve.XXXXXX")',
    'trap \'rm -f "$phi_tmp"\' EXIT INT TERM',
    'phi_ok=0',
    ...urls.map(
      (url) =>
        `if [ "$phi_ok" = 0 ] && phi_download ${shellQuote(url)} "$phi_tmp" && [ -s "$phi_tmp" ]; then phi_ok=1; fi`
    ),
    '[ "$phi_ok" = 1 ] || { echo "PHI_SRC_ERR: failed to download CRAN source archive" >&2; exit 21; }',
    'if command -v sha256sum >/dev/null 2>&1; then phi_sha=$(sha256sum "$phi_tmp" | awk \'{print tolower($1)}\')',
    'elif command -v shasum >/dev/null 2>&1; then phi_sha=$(shasum -a 256 "$phi_tmp" | awk \'{print tolower($1)}\')',
    'else phi_sha=$(openssl dgst -sha256 "$phi_tmp" | awk \'{print tolower($NF)}\'); fi',
    'mv -f "$phi_tmp" "$phi_sources/$phi_sha"',
    'printf \'PHI_SHA256=%s\\n\' "$phi_sha"'
  ].join('\n')
}
