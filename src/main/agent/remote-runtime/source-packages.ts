import { posix } from 'node:path'

import type { SourcePackage } from '../envs/contract'
import { sourceArchiveUrls } from '../envs/source-packages'
import { shellQuote } from '../wrappers/remote-ssh-session'
import type { RemoteRuntimeWorkspace } from './types'

const SOURCE_PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9.]*$/
const SOURCE_PACKAGE_SHA_RE = /^[a-f0-9]{64}$/i

export interface InstallRemoteSourcePackagesOptions {
  binary: string
  prefix: string
  sourcePackages: readonly SourcePackage[]
  signal: AbortSignal
  timeoutMs: number
  maxOutputBytes: number
  onPackageStart?: (event: { pkg: SourcePackage; index: number; total: number }) => void
}

function parseSourcePackages(value: unknown): SourcePackage[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const parsed: SourcePackage[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    const record = item as Record<string, unknown>
    if (
      record.language !== 'r' ||
      typeof record.name !== 'string' ||
      (record.source !== 'cran' && record.source !== 'github') ||
      typeof record.ref !== 'string' ||
      typeof record.sha256 !== 'string' ||
      (record.repo !== undefined && typeof record.repo !== 'string')
    ) {
      return undefined
    }
    parsed.push({
      language: record.language,
      name: record.name,
      source: record.source,
      ...(record.repo ? { repo: record.repo } : {}),
      ref: record.ref,
      sha256: record.sha256.toLowerCase()
    })
  }
  return parsed
}

export function canonicalSourcePackages(
  packages: readonly SourcePackage[] | undefined
): SourcePackage[] {
  return parseSourcePackages(packages) ?? []
}

export function sameSourcePackages(left: unknown, right: unknown): boolean {
  const normalizedLeft = parseSourcePackages(left)
  const normalizedRight = parseSourcePackages(right)
  if (!normalizedLeft || !normalizedRight) return false
  if (normalizedLeft.length !== normalizedRight.length) return false
  return normalizedLeft.every((pkg, index) => {
    const other = normalizedRight[index]
    return (
      other !== undefined &&
      pkg.language === other.language &&
      pkg.name === other.name &&
      pkg.source === other.source &&
      pkg.repo === other.repo &&
      pkg.ref === other.ref &&
      pkg.sha256 === other.sha256
    )
  })
}

function sourcePackageKey(pkg: SourcePackage): string {
  return [
    pkg.language,
    pkg.name.toLowerCase(),
    pkg.source,
    pkg.repo ?? '',
    pkg.ref,
    pkg.sha256.toLowerCase()
  ].join('|')
}

export function containsSourcePackages(candidate: unknown, required: unknown): boolean {
  const normalizedRequired = parseSourcePackages(required)
  if (!normalizedRequired) return false
  if (normalizedRequired.length === 0) return true
  const normalizedCandidate = parseSourcePackages(candidate)
  if (!normalizedCandidate || normalizedCandidate.length === 0) return false
  const installed = new Set(normalizedCandidate.map(sourcePackageKey))
  return normalizedRequired.every((pkg) => installed.has(sourcePackageKey(pkg)))
}

export async function installRemoteSourcePackages(
  workspace: RemoteRuntimeWorkspace,
  options: InstallRemoteSourcePackagesOptions
): Promise<void> {
  const packages = canonicalSourcePackages(options.sourcePackages)
  if (packages.length === 0) return

  for (let index = 0; index < packages.length; index += 1) {
    const pkg = packages[index]
    options.signal.throwIfAborted()
    assertValidRemoteSourcePackage(pkg)
    options.onPackageStart?.({ pkg, index, total: packages.length })
    const script = buildRemoteSourcePackageInstallScript({
      runtimeRoot: workspace.runtimeRoot,
      binary: options.binary,
      prefix: options.prefix,
      pkg,
      urls: sourceArchiveUrls(pkg)
    })
    const result = await workspace.execWithInput(script, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes
    })
    options.signal.throwIfAborted()
    if (result.terminationReason === 'cancelled') {
      throw new Error('Remote environment creation cancelled')
    }
    if (result.terminationReason === 'timeout') {
      throw new Error(`Remote source package installation timed out while installing ${pkg.name}`)
    }
    if (result.code !== 0) {
      throw formatRemoteSourcePackageError(pkg, result.stdout, result.stderr, result.code)
    }
  }
}

function assertValidRemoteSourcePackage(pkg: SourcePackage): void {
  if (pkg.language !== 'r') {
    throw new Error(`source package ${pkg.name}: unsupported language "${String(pkg.language)}"`)
  }
  if (!SOURCE_PACKAGE_NAME_RE.test(pkg.name)) {
    throw new Error(`source package ${pkg.name}: invalid R package name`)
  }
  if (!SOURCE_PACKAGE_SHA_RE.test(pkg.sha256)) {
    throw new Error(`source package ${pkg.name}: invalid sha256 digest`)
  }
}

export function buildRemoteSourcePackageInstallScript(options: {
  runtimeRoot: string
  binary: string
  prefix: string
  pkg: SourcePackage
  urls: readonly string[]
}): string {
  const { runtimeRoot, binary, prefix, pkg, urls } = options
  const sourcesDir = posix.join(runtimeRoot, 'sources')
  const cacheFile = posix.join(sourcesDir, pkg.sha256.toLowerCase())
  const rVersionExpr = `cat(as.character(packageVersion("${pkg.name}")))`
  const rPrefixVersionExpr = `args <- commandArgs(trailingOnly=TRUE); cat(as.character(packageVersion("${pkg.name}", lib.loc=args[1])))`

  const downloadAttempts = urls
    .map(
      (url) =>
        `  if [ "$phi_downloaded" = 0 ]; then rm -f "$phi_stage_archive"; if phi_download ${shellQuote(url)} "$phi_stage_archive"; then phi_downloaded=1; else rm -f "$phi_stage_archive"; fi; fi`
    )
    .join('\n')

  const lines = [
    'set -eu',
    'umask 077',
    'for phi_var in $(env | awk -F= \'/^(CONDA|MAMBA)_[A-Za-z0-9_]*=/ {print $1}\'); do unset "$phi_var"; done',
    'unset R_LIBS R_LIBS_SITE R_HOME R_PROFILE R_ENVIRON R_MAKEVARS_SITE',
    'export R_LIBS_USER=""',
    'export R_PROFILE_USER=/dev/null',
    'export R_ENVIRON_USER=/dev/null',
    'export R_MAKEVARS_USER=/dev/null',
    `export MAMBA_ROOT_PREFIX=${shellQuote(runtimeRoot)}`,
    `export MAMBA_PKGS_DIRS=${shellQuote(posix.join(runtimeRoot, 'pkgs'))}`,
    `export XDG_CACHE_HOME=${shellQuote(posix.join(runtimeRoot, 'cache'))}`,
    `phi_mm=${shellQuote(binary)}`,
    `phi_prefix=${shellQuote(prefix)}`,
    `phi_sources_dir=${shellQuote(sourcesDir)}`,
    `phi_cache_file=${shellQuote(cacheFile)}`,
    `phi_expected_sha=${shellQuote(pkg.sha256.toLowerCase())}`,
    `phi_pkg_name=${shellQuote(pkg.name)}`,
    `phi_pkg_source=${shellQuote(pkg.source)}`,
    `phi_pkg_ref=${shellQuote(pkg.ref)}`,
    'if [ -L "$phi_sources_dir" ]; then',
    '  echo "PHI_SRC_ERR: sources cache directory is an unsafe symlink" >&2',
    '  exit 27',
    'fi',
    'mkdir -p "$phi_sources_dir"',
    '[ ! -L "$phi_sources_dir" ] && [ -d "$phi_sources_dir" ] || exit 27',
    'phi_tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/phi-r-src-XXXXXX")',
    'phi_stage_archive=$(mktemp "$phi_sources_dir/.tmp.${phi_expected_sha}.XXXXXX")',
    'trap \'rm -rf "$phi_tmp_dir" "$phi_stage_archive"\' EXIT INT TERM',
    'phi_sha256() {',
    '  if command -v sha256sum >/dev/null 2>&1; then',
    '    sha256sum "$1" | awk \'{print tolower($1)}\'',
    '  elif command -v shasum >/dev/null 2>&1; then',
    '    shasum -a 256 "$1" | awk \'{print tolower($1)}\'',
    '  elif command -v openssl >/dev/null 2>&1; then',
    '    openssl dgst -sha256 "$1" | awk \'{print tolower($NF)}\'',
    '  else',
    '    echo "PHI_SRC_ERR: no sha256 tool available on remote host" >&2',
    '    return 1',
    '  fi',
    '}',
    'phi_download() {',
    '  if command -v curl >/dev/null 2>&1; then',
    '    curl -fsSL --retry 2 --connect-timeout 30 --max-time 180 -o "$2" "$1"',
    '  elif command -v wget >/dev/null 2>&1; then',
    '    wget -q --tries=2 --timeout=30 -O "$2" "$1"',
    '  else',
    '    "$phi_mm" --rc-file /dev/null run -p "$phi_prefix" Rscript --vanilla -e \'args <- commandArgs(trailingOnly=TRUE); status <- download.file(args[1], args[2], mode="wb", quiet=TRUE); if (!identical(status, 0L)) quit(status=1)\' "$1" "$2"',
    '  fi',
    '}',
    'if [ -L "$phi_cache_file" ] || { [ -e "$phi_cache_file" ] && [ ! -f "$phi_cache_file" ]; }; then',
    '  rm -rf "$phi_cache_file"',
    'elif [ -f "$phi_cache_file" ]; then',
    '  phi_cached_sha=$(phi_sha256 "$phi_cache_file" || true)',
    '  if [ "$phi_cached_sha" != "$phi_expected_sha" ]; then',
    '    rm -f "$phi_cache_file"',
    '  fi',
    'fi',
    'if [ ! -f "$phi_cache_file" ]; then',
    '  phi_downloaded=0',
    downloadAttempts,
    '  if [ "$phi_downloaded" = 0 ] || [ ! -s "$phi_stage_archive" ]; then',
    '    echo "PHI_SRC_ERR: failed to download archive for $phi_pkg_name" >&2',
    '    exit 21',
    '  fi',
    '  phi_actual_sha=$(phi_sha256 "$phi_stage_archive")',
    '  if [ "$phi_actual_sha" != "$phi_expected_sha" ]; then',
    '    echo "PHI_SRC_ERR: sha256 mismatch (expected $phi_expected_sha, actual $phi_actual_sha)" >&2',
    '    exit 22',
    '  fi',
    '  mv -f "$phi_stage_archive" "$phi_cache_file"',
    'fi',
    'phi_extract_dir="$phi_tmp_dir/extract"',
    'mkdir -p "$phi_extract_dir"',
    'tar -xzf "$phi_cache_file" -C "$phi_extract_dir"',
    'phi_pkg_dir=""',
    'phi_pkg_count=0',
    'for phi_entry in "$phi_extract_dir"/*; do',
    '  if [ -d "$phi_entry" ] && [ -f "$phi_entry/DESCRIPTION" ]; then',
    '    phi_pkg_dir="$phi_entry"',
    '    phi_pkg_count=$((phi_pkg_count + 1))',
    '  fi',
    'done',
    'if [ "$phi_pkg_count" -ne 1 ]; then',
    '  echo "PHI_SRC_ERR: expected one top-level directory with DESCRIPTION, found $phi_pkg_count" >&2',
    '  exit 23',
    'fi',
    "phi_desc_pkg=$(sed -n 's/^Package:[[:space:]]*\\([^[:space:]]*\\).*/\\1/p' \"$phi_pkg_dir/DESCRIPTION\" | head -n 1 | tr -d '\\r')",
    'if [ "$phi_desc_pkg" != "$phi_pkg_name" ]; then',
    '  echo "PHI_SRC_ERR: archive DESCRIPTION declares Package: $phi_desc_pkg, expected $phi_pkg_name" >&2',
    '  exit 24',
    'fi',
    'phi_r_lib="$phi_prefix/lib/R/library"',
    'if [ -d "$phi_r_lib" ]; then',
    '  "$phi_mm" --rc-file /dev/null run -p "$phi_prefix" R CMD INSTALL --no-docs --no-html --no-multiarch "--library=$phi_r_lib" "$phi_pkg_dir"',
    `  phi_installed_ver=$("$phi_mm" --rc-file /dev/null run -p "$phi_prefix" Rscript --vanilla -e ${shellQuote(rPrefixVersionExpr)} "$phi_r_lib" | tr -d '\\r\\n')`,
    'else',
    '  "$phi_mm" --rc-file /dev/null run -p "$phi_prefix" R CMD INSTALL --no-docs --no-html --no-multiarch "$phi_pkg_dir"',
    `  phi_installed_ver=$("$phi_mm" --rc-file /dev/null run -p "$phi_prefix" Rscript --vanilla -e ${shellQuote(rVersionExpr)} | tr -d '\\r\\n')`,
    'fi',
    'if [ -z "$phi_installed_ver" ]; then',
    '  echo "PHI_SRC_ERR: installed version is empty after R CMD INSTALL" >&2',
    '  exit 25',
    'fi',
    'phi_norm_installed=$(printf "%s" "$phi_installed_ver" | tr "-" ".")',
    'phi_norm_ref=$(printf "%s" "$phi_pkg_ref" | tr "-" ".")',
    'if [ "$phi_pkg_source" = "cran" ] && [ "$phi_norm_installed" != "$phi_norm_ref" ]; then',
    '  echo "PHI_SRC_ERR: installed version $phi_installed_ver does not equal $phi_pkg_ref" >&2',
    '  exit 26',
    'fi'
  ]

  return `${lines.join('\n')}\n`
}

function formatRemoteSourcePackageError(
  pkg: SourcePackage,
  stdout: string,
  stderr: string,
  code: number | null
): Error {
  const combined = `${stdout}\n${stderr}`
  const missing = extractMissingRDependencies(combined)
  if (missing.length > 0) {
    return new Error(
      `source package ${pkg.name}: missing dependency ${missing.join(', ')} (declare it in the conda dependencies or earlier in sourcePackages)`
    )
  }
  const structured = combined
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('PHI_SRC_ERR:'))
  if (structured) {
    return new Error(`source package ${pkg.name}: ${structured.replace(/^PHI_SRC_ERR:\s*/, '')}`)
  }
  const detail = combined
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-8)
    .join(' | ')
  return new Error(
    detail
      ? `source package ${pkg.name}: remote R CMD INSTALL failed (exit ${code ?? 'unknown'}): ${detail}`
      : `source package ${pkg.name}: remote R CMD INSTALL failed (exit ${code ?? 'unknown'})`
  )
}

function extractMissingRDependencies(output: string): string[] {
  const names: string[] = []
  const lines = /ERROR: dependenc(?:y|ies) (.+?) (?:is|are) not available/g
  for (const match of output.matchAll(lines)) {
    const quoted = /['\u2018\u2019]([^'\u2018\u2019]+)['\u2018\u2019]/g
    for (const name of match[1].matchAll(quoted)) names.push(name[1])
  }
  return names
}
