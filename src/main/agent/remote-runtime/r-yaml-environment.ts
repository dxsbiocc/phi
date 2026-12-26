import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'

import { parsePhiRSpec, type PhiRSpec } from '../envs/phi-r-spec'
import { shellQuote } from '../wrappers/remote-ssh-session'
import { classifyRemoteBuildFailure } from './build-failure-diagnostics'
import type { RemoteRuntimeWorkspace } from './types'

const R_PKG_NAME_RE = /^[A-Za-z][A-Za-z0-9.]*$/
const R_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/
const R_ARCHIVE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const GITHUB_REF_RE = /^[A-Za-z0-9._/@-]+$/
const SHA256_RE = /^[a-f0-9]{64}$/i
const HTTPS_URL_RE = /^https:\/\/[^\s'"`\\]+$/

const DEFAULT_CRAN_REPOS = [
  'https://cloud.r-project.org',
  'https://mirrors.tuna.tsinghua.edu.cn/CRAN'
] as const

const GITHUB_MIRROR_PREFIXES = ['https://gh-proxy.com/', 'https://ghfast.top/'] as const

const REMOTE_R_BASE_TOOLCHAIN_PACKAGES = [
  'c-compiler',
  'cxx-compiler',
  'fortran-compiler',
  'make',
  'pkg-config',
  'libxml2',
  'libcurl',
  'openssl',
  'zlib',
  'bzip2',
  'xz',
  'icu',
  'freetype',
  'fontconfig',
  'harfbuzz',
  'fribidi',
  'libpng',
  'libtiff',
  'libjpeg-turbo'
] as const

export interface RemoteRArchivedPackage {
  name: string
  version: string
}

export interface RemoteRGitHubPackage {
  name: string
  repo: string
  ref: string
  sha256?: string
}

export interface RemoteRSpecPlan {
  specSha256: string
  rVersion: string
  bioconductor?: string
  repos: readonly string[]
  packages: readonly string[]
  archived: readonly RemoteRArchivedPackage[]
  github: readonly RemoteRGitHubPackage[]
}

export interface InstallRemoteRSpecOptions {
  binary: string
  prefix: string
  rSpec: RemoteRSpecPlan
  signal: AbortSignal
  timeoutMs: number
  maxOutputBytes: number
  onProgress?: (percent: number, message: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isValidRVersion(value: unknown): value is string {
  return typeof value === 'string' && R_VERSION_RE.test(value)
}

function isValidHttpsUrl(value: unknown): value is string {
  return typeof value === 'string' && HTTPS_URL_RE.test(value)
}

function parseArchivedEntries(value: unknown): RemoteRArchivedPackage[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const result: RemoteRArchivedPackage[] = []
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.name !== 'string' ||
      !R_PKG_NAME_RE.test(item.name) ||
      typeof item.version !== 'string' ||
      !R_ARCHIVE_VERSION_RE.test(item.version)
    ) {
      return undefined
    }
    result.push({ name: item.name, version: item.version })
  }
  return result
}

function parseGitHubEntries(value: unknown): RemoteRGitHubPackage[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const result: RemoteRGitHubPackage[] = []
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.name !== 'string' ||
      !R_PKG_NAME_RE.test(item.name) ||
      typeof item.repo !== 'string' ||
      !GITHUB_REPO_RE.test(item.repo) ||
      typeof item.ref !== 'string' ||
      !GITHUB_REF_RE.test(item.ref) ||
      item.ref.includes('..') ||
      (item.sha256 !== undefined &&
        (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)))
    ) {
      return undefined
    }
    result.push({
      name: item.name,
      repo: item.repo,
      ref: item.ref,
      ...(item.sha256 ? { sha256: item.sha256.toLowerCase() } : {})
    })
  }
  return result
}

export function parseRemoteRSpecPlan(value: unknown): RemoteRSpecPlan | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) return undefined
  if (typeof value.specSha256 !== 'string' || !SHA256_RE.test(value.specSha256)) return undefined
  if (!isValidRVersion(value.rVersion)) return undefined
  if (value.bioconductor !== undefined && !isValidRVersion(value.bioconductor)) return undefined
  if (!Array.isArray(value.repos) || !value.repos.every(isValidHttpsUrl)) return undefined
  if (
    !Array.isArray(value.packages) ||
    !value.packages.every((p): p is string => typeof p === 'string' && R_PKG_NAME_RE.test(p))
  ) {
    return undefined
  }
  const archived = parseArchivedEntries(value.archived)
  const github = parseGitHubEntries(value.github)
  if (!archived || !github) return undefined
  return {
    specSha256: value.specSha256.toLowerCase(),
    rVersion: value.rVersion,
    ...(value.bioconductor ? { bioconductor: value.bioconductor } : {}),
    repos: [...value.repos],
    packages: [...value.packages],
    archived,
    github
  }
}

export function sameRemoteRSpecPlan(left: unknown, right: unknown): boolean {
  if (left === undefined && right === undefined) return true
  const a = parseRemoteRSpecPlan(left)
  const b = parseRemoteRSpecPlan(right)
  if (!a || !b) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function collectReposFromMap(
  reposMap: Record<string, { url?: unknown; mirrors?: unknown }> | undefined,
  bioconductor?: string
): string[] {
  const urls: string[] = []
  const add = (url: unknown): void => {
    if (typeof url !== 'string') return
    const trimmed = url.trim().replace(/\/+$/, '')
    if (HTTPS_URL_RE.test(trimmed) && !urls.includes(trimmed)) urls.push(trimmed)
  }
  if (reposMap) {
    const preferred = ['cran', 'bioc', 'bioc_ann', 'gapfill']
    const keys = [
      ...preferred,
      ...Object.keys(reposMap).filter((k) => k !== 'dl' && !preferred.includes(k))
    ]
    for (const key of keys) {
      const repo = reposMap[key]
      if (!repo) continue
      add(repo.url)
      if (Array.isArray(repo.mirrors)) {
        for (const mirror of repo.mirrors) add(mirror)
      }
    }
  }
  if (bioconductor && isValidRVersion(bioconductor)) {
    add(`https://bioconductor.org/packages/${bioconductor}/bioc`)
    add(`https://bioconductor.org/packages/${bioconductor}/data/annotation`)
    add(`https://bioconductor.org/packages/${bioconductor}/data/experiment`)
  }
  for (const fallback of DEFAULT_CRAN_REPOS) add(fallback)
  return urls
}

function collectReposFromSpec(spec: PhiRSpec): string[] {
  return collectReposFromMap(spec.repos, spec.bioconductor)
}

function parseRLockFallback(lockText: string): RemoteRSpecPlan {
  let parsed: unknown
  try {
    parsed = JSON.parse(lockText)
  } catch (error) {
    throw new Error(
      `Invalid r.lock.json: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (!isRecord(parsed) || !isValidRVersion(parsed.r)) {
    throw new Error('Invalid r.lock.json: missing valid "r" version')
  }
  const bioconductor = isValidRVersion(parsed.bioconductor) ? parsed.bioconductor : undefined
  const packages: string[] = []
  const addPkg = (raw: unknown): void => {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (name && R_PKG_NAME_RE.test(name) && !packages.includes(name)) {
      packages.push(name)
    }
  }
  if (Array.isArray(parsed.roots)) {
    for (const entry of parsed.roots) addPkg(entry)
  }
  if (packages.length === 0 && Array.isArray(parsed.packages)) {
    for (const entry of parsed.packages) {
      addPkg(isRecord(entry) ? entry.name : entry)
    }
  }
  if (packages.length === 0 && isRecord(parsed.platforms)) {
    for (const platEntry of Object.values(parsed.platforms)) {
      if (isRecord(platEntry) && isRecord(platEntry.packages)) {
        for (const pkgName of Object.keys(platEntry.packages)) addPkg(pkgName)
        if (packages.length > 0) break
      }
    }
  }
  const rawRepos = isRecord(parsed.repos)
    ? (parsed.repos as Record<string, { url?: unknown; mirrors?: unknown }>)
    : undefined
  const repos = collectReposFromMap(rawRepos, bioconductor)
  return {
    specSha256: createHash('sha256').update(lockText).digest('hex'),
    rVersion: parsed.r,
    ...(bioconductor ? { bioconductor } : {}),
    repos,
    packages,
    archived: [],
    github: []
  }
}

export function resolveRemoteRYamlPlan(specDir: string): {
  packages: string[]
  channels: string[]
  rSpec: RemoteRSpecPlan
} {
  const rYamlPath = join(specDir, 'r.yaml')
  const rLockPath = join(specDir, 'r.lock.json')
  let rSpec: RemoteRSpecPlan
  if (existsSync(rYamlPath)) {
    const yamlText = readFileSync(rYamlPath, 'utf8')
    const spec = parsePhiRSpec(yamlText)
    if (!isValidRVersion(spec.r)) {
      throw new Error(`Invalid r.yaml: unsupported R version "${spec.r}"`)
    }
    const candidate = parseRemoteRSpecPlan({
      specSha256: createHash('sha256').update(yamlText).digest('hex'),
      rVersion: spec.r,
      ...(spec.bioconductor ? { bioconductor: spec.bioconductor } : {}),
      repos: collectReposFromSpec(spec),
      packages: [...new Set(spec.packages)],
      archived: spec.archived,
      github: spec.github
    })
    if (!candidate) {
      throw new Error('Invalid r.yaml: contains unsafe package name, version, or GitHub reference')
    }
    rSpec = candidate
  } else if (existsSync(rLockPath)) {
    rSpec = parseRLockFallback(readFileSync(rLockPath, 'utf8'))
  } else {
    throw new Error(`No r.yaml or r.lock.json found in ${specDir}`)
  }

  return {
    packages: [`r-base=${rSpec.rVersion}`, ...REMOTE_R_BASE_TOOLCHAIN_PACKAGES],
    channels: ['conda-forge', 'bioconda'],
    rSpec
  }
}

function buildRemoteRInstallHeader(runtimeRoot: string, binary: string, prefix: string): string[] {
  return [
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
    `phi_cache_dir=${shellQuote(posix.join(runtimeRoot, 'cache', 'r-spec'))}`,
    'if [ -L "$phi_cache_dir" ]; then echo "PHI_R_SPEC_ERR: r-spec cache directory is an unsafe symlink" >&2; exit 34; fi',
    'mkdir -p -m 700 -- "$phi_cache_dir"',
    'phi_r_lib="$phi_prefix/lib/R/library"',
    'mkdir -p "$phi_r_lib"',
    'phi_tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/phi-r-spec-XXXXXX")',
    'trap \'rm -rf -- "$phi_tmp_dir" 2>/dev/null || true\' EXIT INT TERM',
    'phi_sha256() {',
    '  if command -v sha256sum >/dev/null 2>&1; then sha256sum -- "$1" | awk \'{print tolower($1)}\'',
    '  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- "$1" | awk \'{print tolower($1)}\'',
    '  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | awk \'{print tolower($NF)}\'',
    '  else echo "PHI_R_SPEC_ERR: no sha256 tool" >&2; return 1; fi',
    '}',
    'phi_download() {',
    '  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 --connect-timeout 30 --max-time 180 -o "$2" "$1"',
    '  elif command -v wget >/dev/null 2>&1; then wget -q --tries=2 --timeout=30 -O "$2" "$1"',
    '  else "$phi_mm" --rc-file /dev/null run -p "$phi_prefix" Rscript --vanilla -e \'a <- commandArgs(TRUE); if (!identical(download.file(a[1], a[2], mode="wb", quiet=TRUE), 0L)) quit(status=1)\' "$1" "$2"; fi',
    '}'
  ]
}

function buildTarballCacheLines(
  cacheFileName: string | undefined,
  normalizedSha: string | undefined
): string[] {
  if (!cacheFileName) return []
  const baseLines = [
    `phi_cache_file="$phi_cache_dir/"${shellQuote(cacheFileName)}`,
    'if [ -L "$phi_cache_file" ] || { [ -e "$phi_cache_file" ] && [ ! -f "$phi_cache_file" ]; }; then rm -rf -- "$phi_cache_file"; fi'
  ]
  if (normalizedSha) {
    return [
      ...baseLines,
      `if [ -f "$phi_cache_file" ] && [ "$(phi_sha256 "$phi_cache_file" || true)" = ${shellQuote(normalizedSha)} ]; then cp -- "$phi_cache_file" "$phi_archive"; phi_downloaded=1; else rm -f -- "$phi_cache_file"; fi`
    ]
  }
  return [
    ...baseLines,
    'if [ -f "$phi_cache_file" ] && [ -s "$phi_cache_file" ] && tar -tzf "$phi_cache_file" >/dev/null 2>&1; then cp -- "$phi_cache_file" "$phi_archive"; phi_downloaded=1; else rm -f -- "$phi_cache_file"; fi'
  ]
}

function buildTarballInstallBlock(
  label: string,
  urls: readonly string[],
  repos: readonly string[],
  expectedSha?: string,
  cacheKey?: string
): string[] {
  const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, '_')
  const rRepos = repos.map((u) => JSON.stringify(u)).join(', ')
  const rDepsExpr = [
    'args <- commandArgs(TRUE)',
    'lib <- args[1]',
    'pkg_dir <- args[2]',
    'dcf <- read.dcf(file.path(pkg_dir, "DESCRIPTION"), fields = c("Depends", "Imports", "LinkingTo"))',
    'raw <- gsub("[\\r\\n]+", " ", paste(dcf[!is.na(dcf)], collapse = ","))',
    'tokens <- trimws(unlist(strsplit(raw, ",", fixed = TRUE)))',
    'names_only <- sub("[[:space:]]*\\\\(.*$", "", tokens)',
    'names_only <- names_only[nzchar(names_only) & names_only != "R"]',
    'installed <- rownames(installed.packages(lib.loc = lib))',
    'missing <- setdiff(unique(names_only), installed)',
    'if (length(missing) > 0L) {',
    `  repos <- c(${rRepos})`,
    '  options(repos = repos, timeout = 300)',
    '  ncpus <- max(1L, min(4L, parallel::detectCores(logical = TRUE), na.rm = TRUE))',
    '  install.packages(missing, lib = lib, repos = repos, Ncpus = ncpus, dependencies = c("Depends", "Imports", "LinkingTo"))',
    '}'
  ].join('; ')
  const normalizedSha = expectedSha?.toLowerCase()
  const safeCacheKey = cacheKey?.replace(/[^A-Za-z0-9._-]/g, '_')
  const cacheFileName = normalizedSha
    ? `${normalizedSha}.tar.gz`
    : safeCacheKey
      ? `${safeCacheKey}.tar.gz`
      : undefined
  const saveCacheSnippet = cacheFileName
    ? ' cp -- "$phi_archive" "$phi_cache_file.tmp.$$" && mv -f -- "$phi_cache_file.tmp.$$" "$phi_cache_file" || rm -f -- "$phi_cache_file.tmp.$$";'
    : ''
  const lines: string[] = [
    `phi_archive="$phi_tmp_dir/"${shellQuote(`${safeLabel}.tar.gz`)}`,
    'phi_downloaded=0',
    'phi_sha_mismatch=0',
    ...buildTarballCacheLines(cacheFileName, normalizedSha),
    ...urls.map((url) =>
      normalizedSha
        ? `if [ "$phi_downloaded" = 0 ]; then rm -f -- "$phi_archive"; if phi_download ${shellQuote(url)} "$phi_archive" && [ -s "$phi_archive" ]; then if [ "$(phi_sha256 "$phi_archive" || true)" = ${shellQuote(normalizedSha)} ]; then phi_downloaded=1;${saveCacheSnippet} else phi_sha_mismatch=1; rm -f -- "$phi_archive"; fi; else rm -f -- "$phi_archive"; fi; fi`
        : cacheFileName
          ? `if [ "$phi_downloaded" = 0 ]; then rm -f -- "$phi_archive"; if phi_download ${shellQuote(url)} "$phi_archive" && [ -s "$phi_archive" ] && tar -tzf "$phi_archive" >/dev/null 2>&1; then phi_downloaded=1;${saveCacheSnippet} else rm -f -- "$phi_archive"; fi; fi`
          : `if [ "$phi_downloaded" = 0 ]; then rm -f -- "$phi_archive"; if phi_download ${shellQuote(url)} "$phi_archive" && [ -s "$phi_archive" ]; then phi_downloaded=1; else rm -f -- "$phi_archive"; fi; fi`
    ),
    ...(normalizedSha
      ? [
          `if [ "$phi_downloaded" = 0 ]; then if [ "$phi_sha_mismatch" = 1 ]; then echo ${shellQuote(`PHI_R_SPEC_ERR: sha256 mismatch for ${safeLabel}`)} >&2; exit 32; else echo ${shellQuote(`PHI_R_SPEC_ERR: failed to download ${safeLabel}`)} >&2; exit 31; fi; fi`
        ]
      : [
          `if [ "$phi_downloaded" = 0 ] || [ ! -s "$phi_archive" ]; then echo ${shellQuote(`PHI_R_SPEC_ERR: failed to download ${safeLabel}`)} >&2; exit 31; fi`
        ])
  ]
  lines.push(
    `phi_extract="$phi_tmp_dir/"${shellQuote(`extract-${safeLabel}`)}`,
    'rm -rf -- "$phi_extract" && mkdir -p -- "$phi_extract"',
    'tar -xzf "$phi_archive" -C "$phi_extract"',
    'phi_pkg_dir=""',
    'if [ -f "$phi_extract/DESCRIPTION" ]; then phi_pkg_dir="$phi_extract"; else for phi_entry in "$phi_extract"/*; do if [ -d "$phi_entry" ] && [ -f "$phi_entry/DESCRIPTION" ]; then phi_pkg_dir="$phi_entry"; break; fi; done; fi',
    `if [ -z "$phi_pkg_dir" ]; then echo ${shellQuote(`PHI_R_SPEC_ERR: missing DESCRIPTION in ${safeLabel}`)} >&2; exit 33; fi`,
    `"$phi_mm" --rc-file /dev/null run -p "$phi_prefix" Rscript --vanilla -e ${shellQuote(rDepsExpr)} "$phi_r_lib" "$phi_pkg_dir"`,
    '"$phi_mm" --rc-file /dev/null run -p "$phi_prefix" R CMD INSTALL --no-docs --no-html --no-multiarch "--library=$phi_r_lib" "$phi_pkg_dir"'
  )
  return lines
}

export function buildRemoteRSpecInstallScript(options: {
  runtimeRoot: string
  binary: string
  prefix: string
  rSpec: RemoteRSpecPlan
}): string {
  const { runtimeRoot, binary, prefix, rSpec } = options
  const lines = buildRemoteRInstallHeader(runtimeRoot, binary, prefix)

  if (rSpec.packages.length > 0) {
    const rRepos = rSpec.repos.map((u) => JSON.stringify(u)).join(', ')
    const rPkgs = rSpec.packages.map((p) => JSON.stringify(p)).join(', ')
    const rInstallExpr = [
      'lib <- commandArgs(TRUE)[1]',
      `repos <- c(${rRepos})`,
      `pkgs <- c(${rPkgs})`,
      'installed <- rownames(installed.packages(lib.loc = lib))',
      'missing <- setdiff(pkgs, installed)',
      'if (length(missing) > 0L) {',
      '  options(repos = repos, timeout = 300)',
      '  ncpus <- max(1L, min(4L, parallel::detectCores(logical = TRUE), na.rm = TRUE))',
      '  install.packages(missing, lib = lib, repos = repos, Ncpus = ncpus, dependencies = c("Depends", "Imports", "LinkingTo"))',
      '}'
    ].join('; ')
    lines.push(
      `"$phi_mm" --rc-file /dev/null run -p "$phi_prefix" Rscript --vanilla -e ${shellQuote(rInstallExpr)} "$phi_r_lib"`
    )
  }

  for (const pkg of rSpec.archived) {
    const urls = [
      `https://cran.r-project.org/src/contrib/Archive/${pkg.name}/${pkg.name}_${pkg.version}.tar.gz`,
      `https://mirrors.tuna.tsinghua.edu.cn/CRAN/src/contrib/Archive/${pkg.name}/${pkg.name}_${pkg.version}.tar.gz`
    ]
    lines.push(
      ...buildTarballInstallBlock(
        `arch-${pkg.name}`,
        urls,
        rSpec.repos,
        undefined,
        `archived-${pkg.name}-${pkg.version}`
      )
    )
  }

  for (const pkg of rSpec.github) {
    const direct = `https://github.com/${pkg.repo}/archive/${pkg.ref}.tar.gz`
    const urls = [direct, ...GITHUB_MIRROR_PREFIXES.map((p) => `${p}${direct}`)]
    lines.push(...buildTarballInstallBlock(`gh-${pkg.name}`, urls, rSpec.repos, pkg.sha256))
  }

  const allDeclared = [
    ...new Set([
      ...rSpec.packages,
      ...rSpec.archived.map((p) => p.name),
      ...rSpec.github.map((p) => p.name)
    ])
  ]
  if (allDeclared.length > 0) {
    const rVerifyExpr = [
      'lib <- commandArgs(TRUE)[1]',
      `pkgs <- c(${allDeclared.map((p) => JSON.stringify(p)).join(', ')})`,
      'missing <- pkgs[!vapply(pkgs, function(p) requireNamespace(p, lib.loc = lib, quietly = TRUE), logical(1))]',
      'if (length(missing) > 0L) { cat("PHI_R_SPEC_ERR: missing packages:", paste(missing, collapse = ", "), "\\n", file = stderr()); quit(status = 34) }'
    ].join('; ')
    lines.push(
      `"$phi_mm" --rc-file /dev/null run -p "$phi_prefix" Rscript --vanilla -e ${shellQuote(rVerifyExpr)} "$phi_r_lib"`
    )
  }

  return `${lines.join('\n')}\n`
}

export async function installRemoteRSpecPackages(
  workspace: RemoteRuntimeWorkspace,
  options: InstallRemoteRSpecOptions
): Promise<void> {
  const { rSpec } = options
  const total = rSpec.packages.length + rSpec.archived.length + rSpec.github.length
  if (total === 0) return

  options.signal.throwIfAborted()
  options.onProgress?.(68, `Installing ${total} R package(s) from r.yaml...`)
  const script = buildRemoteRSpecInstallScript({
    runtimeRoot: workspace.runtimeRoot,
    binary: options.binary,
    prefix: options.prefix,
    rSpec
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
    throw new Error('Remote R package installation from r.yaml timed out')
  }
  if (result.code !== 0) {
    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim()
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-10).join('\n')
    const baseMsg = `Failed to install remote R packages from r.yaml (exit ${result.code ?? 'unknown'})${detail ? `: ${detail}` : ''}`
    const diagnosis = classifyRemoteBuildFailure(combinedOutput, 'conda')
    throw new Error(
      diagnosis.category !== 'unknown' && diagnosis.guidance
        ? `${baseMsg}\n[${diagnosis.category}] ${diagnosis.guidance}`
        : baseMsg
    )
  }
  options.onProgress?.(94, `Verified ${total} remote R package(s) from r.yaml`)
}
