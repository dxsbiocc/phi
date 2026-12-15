import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parse as parseYaml } from 'yaml'

import {
  buildIsolatedREnv,
  relocatePortableRHome,
  rMinorVersion,
  rscriptExecutable,
  toPhiRLockPlatform,
  topoSortPackages,
  type EnsurePhiRResult,
  type PhiRLockPlatform,
  type PhiRProgressEvent,
  type PhiRRepo
} from './phi-r'
import type { PhiPlatform } from './platform'

export interface PhiRSpecGitHubPackage {
  name: string
  repo: string
  ref: string
  sha256?: string
}

export interface PhiRSpecArchivedPackage {
  name: string
  version: string
}

export interface PhiRSpec {
  id: string
  r: string
  bioconductor?: string
  platforms?: PhiRLockPlatform[]
  repos: Record<string, PhiRRepo>
  packages: string[]
  archived?: PhiRSpecArchivedPackage[]
  github: PhiRSpecGitHubPackage[]
}

export interface EnsurePhiRFromSpecOptions {
  root: string
  envId: string
  specPath: string
  platform: PhiPlatform
  fetch?: typeof globalThis.fetch
  onProgress?: (event: PhiRProgressEvent) => void
  /** Override R_HOME discovery (used by tests or explicit host overrides). */
  rHome?: string
  /** Override R script execution (used by tests). */
  runRCommand?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>
  extractArchive?: (archivePath: string, destDir: string, kind: 'zip' | 'tar.gz') => Promise<void>
}

export class PhiRRuntimeUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PhiRRuntimeUnavailableError'
  }
}

const PACKAGE_REPO_KEYS = ['cran', 'bioc', 'bioc_ann', 'gapfill'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function parsePhiRSpec(yamlText: string): PhiRSpec {
  const parsed: unknown = parseYaml(yamlText)
  if (!isRecord(parsed)) {
    throw new Error('invalid r.yaml: expected a YAML mapping')
  }
  const id = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : ''
  const r = typeof parsed.r === 'string' && parsed.r.trim() ? parsed.r.trim() : ''
  if (!id) throw new Error('invalid r.yaml: missing "id"')
  if (!r) throw new Error('invalid r.yaml: missing "r" version')

  const bioconductor =
    typeof parsed.bioconductor === 'string' && parsed.bioconductor.trim()
      ? parsed.bioconductor.trim()
      : undefined

  let platforms: PhiRLockPlatform[] | undefined
  if (Array.isArray(parsed.platforms)) {
    platforms = parsed.platforms
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim() as PhiRLockPlatform)
  }

  const repos: Record<string, PhiRRepo> = {}
  if (isRecord(parsed.repos)) {
    for (const [key, value] of Object.entries(parsed.repos)) {
      if (!isRecord(value) || typeof value.url !== 'string' || !value.url.trim()) continue
      const mirrors = Array.isArray(value.mirrors)
        ? value.mirrors.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
        : []
      repos[key] = { url: value.url.trim(), mirrors }
    }
  }

  const packages = Array.isArray(parsed.packages)
    ? parsed.packages
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : []

  const archived: PhiRSpecArchivedPackage[] = []
  if (Array.isArray(parsed.archived)) {
    for (const entry of parsed.archived) {
      if (!isRecord(entry)) continue
      const name = typeof entry.name === 'string' ? entry.name.trim() : ''
      const version =
        typeof entry.version === 'string'
          ? entry.version.trim()
          : typeof entry.version === 'number'
            ? String(entry.version)
            : ''
      if (name && version) {
        archived.push({ name, version })
      }
    }
  }

  const github: PhiRSpecGitHubPackage[] = []
  if (Array.isArray(parsed.github)) {
    for (const entry of parsed.github) {
      if (!isRecord(entry)) continue
      const name = typeof entry.name === 'string' ? entry.name.trim() : ''
      const repo = typeof entry.repo === 'string' ? entry.repo.trim() : ''
      const ref = typeof entry.ref === 'string' ? entry.ref.trim() : ''
      const sha256 =
        typeof entry.sha256 === 'string' && entry.sha256.trim() ? entry.sha256.trim() : undefined
      if (name && repo && ref) {
        github.push({ name, repo, ref, ...(sha256 ? { sha256 } : {}) })
      }
    }
  }

  return {
    id,
    r,
    ...(bioconductor ? { bioconductor } : {}),
    ...(platforms ? { platforms } : {}),
    repos,
    packages,
    ...(archived.length > 0 ? { archived } : {}),
    github
  }
}

/** Builds ordered CRAN/Bioconductor repository URLs from an r.yaml repos map. */
export function resolvePhiRSpecRepos(repos: Record<string, PhiRRepo>): Record<string, string> {
  const result: Record<string, string> = {}
  const keys = [
    ...PACKAGE_REPO_KEYS,
    ...Object.keys(repos).filter(
      (k) => k !== 'dl' && !PACKAGE_REPO_KEYS.includes(k as (typeof PACKAGE_REPO_KEYS)[number])
    )
  ]
  for (const key of keys) {
    const repo = repos[key]
    if (!repo) continue
    const primary = repo.url.replace(/\/+$/, '')
    if (primary) result[key] = primary
  }
  if (!result.cran) {
    result.cran = 'https://cloud.r-project.org'
  } else if (
    /^https?:\/\/(packagemanager\.posit\.co|p3m\.dev)\//i.test(result.cran) &&
    !Object.values(result).some((u) => /^https?:\/\/cloud\.r-project\.org(\/|$)/i.test(u))
  ) {
    // Posit Package Manager snapshots only host a small fraction of macOS/Windows precompiled
    // binaries; adding cloud.r-project.org as a fallback lets R's pkgType="both" install
    // official CRAN binaries in seconds instead of compiling ~200 packages from source.
    result.cran_binary = 'https://cloud.r-project.org'
  }
  return result
}

function defaultRunRCommand(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolvePromise(stdout)
      else reject(new Error(`${cmd} ${args.join(' ')} exited with ${code}\n${stderr || stdout}`))
    })
  })
}

async function defaultExtractArchive(
  archivePath: string,
  destDir: string,
  kind: 'zip' | 'tar.gz'
): Promise<void> {
  await mkdir(destDir, { recursive: true })
  if (kind === 'tar.gz') {
    await defaultRunRCommand('tar', ['-xzf', archivePath, '-C', destDir], process.env)
    return
  }
  if (process.platform === 'win32') {
    await defaultRunRCommand('tar', ['-xf', archivePath, '-C', destDir], process.env)
  } else {
    await defaultRunRCommand('unzip', ['-q', '-o', archivePath, '-d', destDir], process.env)
  }
}

function expectedPortableRHome(rVersion: string, lockPlatform: PhiRLockPlatform): string {
  const minor = rMinorVersion(rVersion)
  if (lockPlatform === 'win-x64') return `R-${rVersion}`
  if (lockPlatform === 'darwin-arm64') return `R.framework/Versions/${minor}-arm64/Resources`
  return `R.framework/Versions/${minor}-x86_64/Resources`
}

function findCachedPortableRHome(
  root: string,
  rVersion: string,
  lockPlatform: PhiRLockPlatform,
  platform: PhiPlatform
): string | undefined {
  const runtimesDir = join(root, 'runtimes', 'r')
  if (!existsSync(runtimesDir)) return undefined
  const expectedRel = expectedPortableRHome(rVersion, lockPlatform)
  const entries = readdirSync(runtimesDir).filter((name) => name.startsWith(`${rVersion}-`))
  for (const name of entries) {
    const candidate = join(runtimesDir, name, expectedRel)
    if (existsSync(rscriptExecutable(candidate, platform))) return candidate
  }
  return undefined
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolvePromise())
  })
  return hash.digest('hex')
}

async function downloadFile(
  urls: string[],
  destPath: string,
  fetchImpl: typeof globalThis.fetch,
  expectedSha256?: string,
  options?: { reuseUnverifiedCache?: boolean; timeoutMs?: number }
): Promise<string> {
  if (existsSync(destPath)) {
    if (expectedSha256) {
      const existing = await sha256File(destPath)
      if (existing === expectedSha256) return existing
      await rm(destPath, { force: true })
    } else if (options?.reuseUnverifiedCache) {
      try {
        if (statSync(destPath).size > 0) return ''
      } catch {
        // Fall through to re-download
      }
      await rm(destPath, { force: true }).catch(() => undefined)
    }
  }
  await mkdir(dirname(destPath), { recursive: true })
  const errors: string[] = []
  const timeoutMs = options?.timeoutMs ?? 90_000
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const tmp = `${destPath}.part-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined)
          errors.push(`${url} -> HTTP ${res.status}`)
          break // Don't retry deterministic 4xx/5xx on same URL; try next mirror
        }
        const hash = createHash('sha256')
        if (res.body) {
          const ws = createWriteStream(tmp)
          const nodeStream = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0])
          const hasher = new Transform({
            transform(chunk, _encoding, callback) {
              hash.update(chunk as Buffer)
              callback(null, chunk)
            }
          })
          await pipeline(nodeStream, hasher, ws)
        } else {
          const data = Buffer.from(await res.arrayBuffer())
          hash.update(data)
          await writeFile(tmp, data)
        }
        const digest = hash.digest('hex')
        if (expectedSha256 && digest !== expectedSha256) {
          await rm(tmp, { force: true })
          errors.push(`${url} -> sha256 mismatch (got ${digest}, want ${expectedSha256})`)
          break
        }
        await rename(tmp, destPath)
        return digest
      } catch (err) {
        errors.push(`${url} (attempt ${attempt + 1}) -> ${err instanceof Error ? err.message : String(err)}`)
        await rm(tmp, { force: true }).catch(() => undefined)
      }
    }
  }
  throw new Error(`failed to download artifact:\n${errors.join('\n')}`)
}

async function runSpecPool<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const idx = next++
      await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
}

async function tryDownloadPortableRRuntime(
  root: string,
  spec: PhiRSpec,
  lockPlatform: PhiRLockPlatform,
  platform: PhiPlatform,
  fetchImpl: typeof globalThis.fetch,
  extract: (archivePath: string, destDir: string, kind: 'zip' | 'tar.gz') => Promise<void>
): Promise<string | undefined> {
  const dlRepo = spec.repos.dl
  if (!dlRepo) return undefined
  const ext = lockPlatform === 'win-x64' ? 'zip' : 'tar.gz'
  const relPath = `runtimes/r/${spec.r}/r-${spec.r}-${lockPlatform}.${ext}`
  const bases = [...(dlRepo.mirrors ?? []), dlRepo.url].filter(Boolean)
  const urls = bases.map((base) => `${base.replace(/\/+$/, '')}/${relPath}`)
  const archivePath = join(root, 'cache', 'r', `r-${spec.r}-${lockPlatform}.${ext}`)
  try {
    const digest = await downloadFile(urls, archivePath, fetchImpl)
    const runtimeDir = join(root, 'runtimes', 'r', `${spec.r}-${digest.slice(0, 8)}`)
    const rHomeRel = expectedPortableRHome(spec.r, lockPlatform)
    const rHome = join(runtimeDir, rHomeRel)
    if (existsSync(rscriptExecutable(rHome, platform))) return rHome
    const staging = `${runtimeDir}.staging-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    await rm(staging, { recursive: true, force: true })
    try {
      await extract(archivePath, staging, ext === 'zip' ? 'zip' : 'tar.gz')
      if (!existsSync(rscriptExecutable(join(staging, rHomeRel), platform))) return undefined
      await mkdir(dirname(runtimeDir), { recursive: true })
      if (!existsSync(runtimeDir)) await rename(staging, runtimeDir)
      return existsSync(rscriptExecutable(rHome, platform)) ? rHome : undefined
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  } catch {
    return undefined
  }
}

async function detectHostRHome(
  platform: PhiPlatform,
  requiredRVersion: string,
  runRCommand: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>
): Promise<{ rHome?: string; incompatibleVersion?: string }> {
  const requiredMinor = rMinorVersion(requiredRVersion)
  const candidates =
    platform === 'win32-x64'
      ? ['Rscript.exe', 'Rscript']
      : ['/Library/Frameworks/R.framework/Resources/bin/Rscript', '/usr/local/bin/Rscript', '/opt/homebrew/bin/Rscript', 'Rscript']
  let incompatibleVersion: string | undefined
  for (const candidate of candidates) {
    if (candidate.startsWith('/') && !existsSync(candidate)) continue
    try {
      const output = (
        await runRCommand(
          candidate,
          ['--vanilla', '-e', 'cat(R.home(), "\\n", paste(R.version$major, R.version$minor, sep="."), sep="")'],
          process.env
        )
      ).trim()
      const [homeLine, versionLine] = output.split(/\r?\n/).map((line) => line.trim())
      if (!homeLine || !existsSync(rscriptExecutable(homeLine, platform))) continue
      if (versionLine) {
        const hostMinor = /^(\d+\.\d+)/.exec(versionLine)?.[1]
        if (hostMinor && hostMinor !== requiredMinor) {
          incompatibleVersion ??= versionLine
          continue
        }
      }
      return { rHome: homeLine }
    } catch {
      // Try next candidate
    }
  }
  return { incompatibleVersion }
}

async function resolveRHomeForSpec(
  options: EnsurePhiRFromSpecOptions,
  spec: PhiRSpec,
  lockPlatform: PhiRLockPlatform,
  fetchImpl: typeof globalThis.fetch,
  extract: (archivePath: string, destDir: string, kind: 'zip' | 'tar.gz') => Promise<void>,
  runRCommand: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>
): Promise<string> {
  if (options.rHome) return options.rHome
  const cached = findCachedPortableRHome(options.root, spec.r, lockPlatform, options.platform)
  if (cached) return cached
  const downloaded = await tryDownloadPortableRRuntime(
    options.root,
    spec,
    lockPlatform,
    options.platform,
    fetchImpl,
    extract
  )
  if (downloaded) return downloaded
  const host = await detectHostRHome(options.platform, spec.r, runRCommand)
  if (host.rHome) return host.rHome
  const mismatchDetail = host.incompatibleVersion
    ? `; found system R ${host.incompatibleVersion} which does not match required R ${rMinorVersion(spec.r)}.x`
    : ''
  throw new PhiRRuntimeUnavailableError(
    `No compatible portable or system R runtime available for ${spec.id} (requires R ${spec.r} on ${lockPlatform}${mismatchDetail})`
  )
}

const PLAN_START_MARKER = '__PHI_R_PLAN_START__'
const PLAN_END_MARKER = '__PHI_R_PLAN_END__'

export interface ResolvedRPackageItem {
  name: string
  version: string
  repoUrl: string
  filename: string
  kind: 'binary' | 'source'
  deps: string[]
}

/**
 * Resolves repository URLs for network metadata queries, preferring declared mirrors
 * (e.g. regional Bioconductor mirrors) over primary upstream URLs while adding the
 * official CRAN binary fallback when CRAN points to Posit Package Manager.
 */
function resolvePhiRSpecNetworkRepos(repos: Record<string, PhiRRepo>): Record<string, string> {
  const result: Record<string, string> = {}
  const keys = [
    ...PACKAGE_REPO_KEYS,
    ...Object.keys(repos).filter(
      (k) => k !== 'dl' && !PACKAGE_REPO_KEYS.includes(k as (typeof PACKAGE_REPO_KEYS)[number])
    )
  ]
  for (const key of keys) {
    const repo = repos[key]
    if (!repo) continue
    const preferred = (repo.mirrors?.[0] || repo.url).replace(/\/+$/, '')
    if (preferred) result[key] = preferred
  }
  if (!result.cran) {
    result.cran = 'https://cloud.r-project.org'
  } else if (
    /^https?:\/\/(packagemanager\.posit\.co|p3m\.dev)\//i.test(result.cran) &&
    !Object.values(result).some((u) => /^https?:\/\/cloud\.r-project\.org(\/|$)/i.test(u))
  ) {
    result.cran_binary = 'https://cloud.r-project.org'
  }
  return result
}

/**
 * Builds ordered download URLs (mirrors + primary fallback) for a resolved R package
 * archive by matching its `Repository` base URL against declared `r.yaml` repo mirrors.
 */
export function buildRepoCandidateUrls(
  repoUrl: string,
  filename: string,
  specRepos: Record<string, PhiRRepo>
): string[] {
  const cleanRepo = repoUrl.replace(/\/+$/, '')
  const candidates: string[] = []
  const pushUnique = (url: string): void => {
    if (url && !candidates.includes(url)) candidates.push(url)
  }

  for (const repo of Object.values(specRepos)) {
    const allBases = [...(repo.mirrors ?? []), repo.url]
      .map((u) => u.replace(/\/+$/, ''))
      .filter(Boolean)
    const matchedBase = allBases.find(
      (base) => cleanRepo === base || cleanRepo.startsWith(`${base}/`)
    )
    if (matchedBase) {
      const suffix = cleanRepo.slice(matchedBase.length)
      for (const base of allBases) {
        pushUnique(`${base}${suffix}/${filename}`)
      }
      break
    }
  }
  pushUnique(`${cleanRepo}/${filename}`)
  return candidates
}

function rBinaryPkgType(lockPlatform: PhiRLockPlatform): { pkgType: string; ext: string } {
  if (lockPlatform === 'win-x64') return { pkgType: 'win.binary', ext: '.zip' }
  if (lockPlatform === 'darwin-arm64') return { pkgType: 'mac.binary.big-sur-arm64', ext: '.tgz' }
  return { pkgType: 'mac.binary.big-sur-x86_64', ext: '.tgz' }
}

function buildResolvePlanScript(
  repos: Record<string, string>,
  packages: string[],
  libPath: string,
  lockPlatform: PhiRLockPlatform
): string {
  const repoEntries = Object.entries(repos)
    .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`)
    .join(', ')
  const pkgVec = packages.map((p) => JSON.stringify(p)).join(', ')
  const { pkgType, ext } = rBinaryPkgType(lockPlatform)
  return [
    `options(repos = c(${repoEntries}), timeout = 120)`,
    `lib <- ${JSON.stringify(libPath)}`,
    `pkgs <- c(${pkgVec})`,
    `installed <- rownames(installed.packages(lib.loc = c(lib, .Library)))`,
    `missing_roots <- setdiff(pkgs, installed)`,
    `cat(${JSON.stringify(PLAN_START_MARKER)}, "\\n", sep = "")`,
    `if (length(missing_roots) > 0) {`,
    `  bin_db <- tryCatch(available.packages(repos = getOption("repos"), type = ${JSON.stringify(pkgType)}, filters = "duplicates"), error = function(e) matrix(nrow = 0, ncol = 0))`,
    `  src_db <- tryCatch(available.packages(repos = getOption("repos"), type = "source", filters = "duplicates"), error = function(e) matrix(nrow = 0, ncol = 0))`,
    `  bin_names <- if (nrow(bin_db) > 0) rownames(bin_db) else character(0)`,
    `  src_names <- if (nrow(src_db) > 0) rownames(src_db) else character(0)`,
    `  src_only <- setdiff(src_names, bin_names)`,
    `  all_db <- if (length(bin_names) > 0 && length(src_only) > 0) rbind(bin_db, src_db[src_only, , drop = FALSE]) else if (length(bin_names) > 0) bin_db else src_db`,
    `  if (nrow(all_db) > 0) {`,
    `    dep_list <- tools::package_dependencies(missing_roots, db = all_db, which = c("Depends", "Imports", "LinkingTo"), recursive = TRUE)`,
    `    needed <- unique(c(missing_roots, unlist(dep_list, use.names = FALSE)))`,
    `    needed <- setdiff(needed, c(installed, "R"))`,
    `    for (p in needed) {`,
    `      if (p %in% bin_names) {`,
    `        ver <- bin_db[p, "Version"]`,
    `        repo <- bin_db[p, "Repository"]`,
    `        fname <- paste0(p, "_", ver, ${JSON.stringify(ext)})`,
    `        kind <- "binary"`,
    `      } else if (p %in% src_names) {`,
    `        ver <- src_db[p, "Version"]`,
    `        repo <- src_db[p, "Repository"]`,
    `        fname <- paste0(p, "_", ver, ".tar.gz")`,
    `        kind <- "source"`,
    `      } else {`,
    `        next`,
    `      }`,
    `      direct <- tools::package_dependencies(p, db = all_db, which = c("Depends", "Imports", "LinkingTo"), recursive = FALSE)[[1]]`,
    `      direct <- intersect(direct, needed)`,
    `      cat(paste(p, ver, repo, fname, kind, paste(direct, collapse = ","), sep = "\\t"), "\\n", sep = "")`,
    `    }`,
    `  }`,
    `}`,
    `cat(${JSON.stringify(PLAN_END_MARKER)}, "\\n", sep = "")`
  ].join('\n')
}

export function parseRPackagePlan(stdout: string): ResolvedRPackageItem[] | null {
  const startIdx = stdout.indexOf(PLAN_START_MARKER)
  const endIdx = stdout.indexOf(PLAN_END_MARKER)
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) return null
  const body = stdout.slice(startIdx + PLAN_START_MARKER.length, endIdx).trim()
  if (!body) return []
  const items: ResolvedRPackageItem[] = []
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 5) continue
    const [name, version, repoUrl, filename, kindRaw, depsRaw = ''] = parts
    if (!name || !version || !repoUrl || !filename) continue
    const kind = kindRaw === 'source' ? 'source' : 'binary'
    const deps = depsRaw
      ? depsRaw
          .split(',')
          .map((d) => d.trim())
          .filter(Boolean)
      : []
    items.push({ name, version, repoUrl, filename, kind, deps })
  }
  return items
}

function buildCranInstallScript(repos: Record<string, string>, packages: string[], libPath: string): string {
  const repoEntries = Object.entries(repos)
    .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`)
    .join(', ')
  const pkgVec = packages.map((p) => JSON.stringify(p)).join(', ')
  const ncpus = Math.max(1, Math.min(4, cpus().length || 2))
  return [
    `options(repos = c(${repoEntries}), timeout = 180, pkgType = "both", install.packages.check.source = "no")`,
    `lib <- ${JSON.stringify(libPath)}`,
    `pkgs <- c(${pkgVec})`,
    `installed <- rownames(installed.packages(lib.loc = c(lib, .Library)))`,
    `missing <- setdiff(pkgs, installed)`,
    `if (length(missing) > 0) {`,
    `  install.packages(missing, lib = lib, dependencies = c("Depends", "Imports", "LinkingTo"), Ncpus = ${ncpus}L)`,
    `}`,
    `after <- rownames(installed.packages(lib.loc = c(lib, .Library)))`,
    `still_missing <- setdiff(pkgs, after)`,
    `if (length(still_missing) > 0) {`,
    `  stop(paste("Failed to install R packages:", paste(still_missing, collapse = ", ")))`,
    `}`
  ].join('\n')
}

const inflightPhiRSpec = new Map<string, Promise<EnsurePhiRResult>>()

/**
 * Materializes a phi-r environment directly from an unlocked `r.yaml` spec when
 * `r.lock.json` is not present.
 */
export async function ensurePhiREnvironmentFromSpec(
  options: EnsurePhiRFromSpecOptions
): Promise<EnsurePhiRResult> {
  const key = `${options.root}::${options.envId}`
  const existing = inflightPhiRSpec.get(key)
  if (existing) return existing
  const promise = ensurePhiREnvironmentFromSpecImpl(options).finally(() => {
    inflightPhiRSpec.delete(key)
  })
  inflightPhiRSpec.set(key, promise)
  return promise
}

async function ensurePhiREnvironmentFromSpecImpl(
  options: EnsurePhiRFromSpecOptions
): Promise<EnsurePhiRResult> {
  const lockPlatform = toPhiRLockPlatform(options.platform)
  const specText = await readFile(options.specPath, 'utf8')
  const spec = parsePhiRSpec(specText)
  if (spec.platforms && spec.platforms.length > 0 && !spec.platforms.includes(lockPlatform)) {
    throw new Error(`phi-r spec ${spec.id} does not support platform ${lockPlatform}`)
  }

  const fetchImpl = options.fetch ?? globalThis.fetch
  const extract = options.extractArchive ?? defaultExtractArchive
  const runRCommand = options.runRCommand ?? defaultRunRCommand
  const emit = options.onProgress ?? (() => undefined)

  const specDigest = createHash('sha256').update(specText, 'utf8').digest('hex')
  const envDir = join(options.root, 'envs', options.envId)
  const libPath = join(envDir, 'lib')
  const markerPath = join(envDir, '.phi-r-ready.json')

  // Fast path: already materialized for this r.yaml digest and runtime still exists
  if (existsSync(markerPath) && existsSync(libPath)) {
    try {
      const marker = JSON.parse(await readFile(markerPath, 'utf8')) as {
        lockDigest?: string
        rHome?: string
      }
      if (
        marker.lockDigest === specDigest &&
        marker.rHome &&
        existsSync(rscriptExecutable(marker.rHome, options.platform))
      ) {
        await relocatePortableRHome(marker.rHome, options.platform)
        const isolatedEnv = buildIsolatedREnv(marker.rHome, libPath, options.platform)
        emit({ phase: 'done', percent: 100, message: `R ${spec.r} environment ready` })
        return {
          envId: options.envId,
          rHome: marker.rHome,
          libPath,
          rscriptPath: rscriptExecutable(marker.rHome, options.platform),
          env: isolatedEnv,
          created: false
        }
      }
    } catch {
      // Rebuild on corrupt marker
    }
  }

  emit({ phase: 'runtime', percent: 10, message: `Preparing R ${spec.r} runtime for ${spec.id}` })
  const rHome = await resolveRHomeForSpec(options, spec, lockPlatform, fetchImpl, extract, runRCommand)
  await relocatePortableRHome(rHome, options.platform)
  const rscriptPath = rscriptExecutable(rHome, options.platform)
  const rBin =
    options.platform === 'win32-x64' ? join(rHome, 'bin', 'x64', 'R.exe') : join(rHome, 'bin', 'R')

  const stagingEnv = `${envDir}.staging-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
  const stagingLib = join(stagingEnv, 'lib')
  await rm(stagingEnv, { recursive: true, force: true })
  await mkdir(stagingLib, { recursive: true })

  try {
    const stagingIsolatedEnv = buildIsolatedREnv(rHome, stagingLib, options.platform)
    const cmdEnv: NodeJS.ProcessEnv = { ...process.env, ...stagingIsolatedEnv }

    let archivedInstalled = false
    const installArchivedPackages = async (): Promise<void> => {
      if (archivedInstalled || !spec.archived || spec.archived.length === 0) return
      archivedInstalled = true
      emit({
        phase: 'source',
        percent: 74,
        message: `Installing ${spec.archived.length} archived CRAN packages`
      })
      const archivedCacheDir = join(options.root, 'cache', 'r', 'archived')
      const archivedItems = spec.archived.map((pkg) => {
        const safeName = pkg.name.replace(/[^A-Za-z0-9._-]+/g, '_')
        const safeVer = pkg.version.replace(/[^A-Za-z0-9._-]+/g, '_')
        const filename = `${pkg.name}_${pkg.version}.tar.gz`
        return {
          pkg,
          tarballPath: join(archivedCacheDir, `${safeName}_${safeVer}.tar.gz`),
          urls: [
            `https://cloud.r-project.org/src/contrib/Archive/${pkg.name}/${filename}`,
            `https://cran.r-project.org/src/contrib/Archive/${pkg.name}/${filename}`
          ]
        }
      })
      await runSpecPool(archivedItems, 4, async ({ tarballPath, urls }) => {
        await downloadFile(urls, tarballPath, fetchImpl, undefined, {
          reuseUnverifiedCache: true,
          timeoutMs: 90_000
        })
      })
      for (const { tarballPath } of archivedItems) {
        await runRCommand(
          rBin,
          ['CMD', 'INSTALL', '--no-multiarch', '--no-test-load', `--library=${stagingLib}`, tarballPath],
          cmdEnv
        )
      }
    }

    if (spec.packages.length > 0) {
      const networkRepos = resolvePhiRSpecNetworkRepos(spec.repos)
      const fallbackRepos = resolvePhiRSpecRepos(spec.repos)
      emit({
        phase: 'download',
        percent: 15,
        message: `Resolving dependencies for ${spec.packages.length} R packages`
      })
      const planScriptPath = join(stagingEnv, 'resolve-plan.R')
      await writeFile(
        planScriptPath,
        buildResolvePlanScript(networkRepos, spec.packages, stagingLib, lockPlatform),
        'utf8'
      )
      let resolvedPlan: ResolvedRPackageItem[] | null = null
      try {
        const planStdout = await runRCommand(rscriptPath, ['--vanilla', planScriptPath], cmdEnv)
        resolvedPlan = parseRPackagePlan(planStdout)
      } finally {
        await rm(planScriptPath, { force: true }).catch(() => undefined)
      }

      if (resolvedPlan && resolvedPlan.length > 0) {
        const pkgCacheDir = join(options.root, 'cache', 'r', 'packages', lockPlatform)
        const total = resolvedPlan.length
        let downloaded = 0
        emit({
          phase: 'download',
          percent: 20,
          message: `Downloading ${total} R packages (parallel)`
        })

        const localPaths = new Map<string, string>()
        await runSpecPool(resolvedPlan, 8, async (item) => {
          const safeFilename = item.filename.replace(/[^A-Za-z0-9._-]+/g, '_')
          const destPath = join(pkgCacheDir, item.kind, safeFilename)
          const urls = buildRepoCandidateUrls(item.repoUrl, item.filename, spec.repos)
          await downloadFile(urls, destPath, fetchImpl, undefined, {
            reuseUnverifiedCache: true,
            timeoutMs: 90_000
          })
          localPaths.set(item.name, destPath)
          downloaded++
          const pct = 20 + Math.floor((downloaded / Math.max(1, total)) * 45)
          emit({
            phase: 'download',
            percent: pct,
            message: `Downloaded ${downloaded}/${total} R packages`
          })
        })

        const binaryItems = resolvedPlan.filter((p) => p.kind === 'binary')
        if (binaryItems.length > 0) {
          emit({
            phase: 'materialize',
            percent: 66,
            message: `Extracting ${binaryItems.length} precompiled R packages`
          })
          const archiveKind: 'zip' | 'tar.gz' = lockPlatform === 'win-x64' ? 'zip' : 'tar.gz'
          await runSpecPool(binaryItems, 6, async (item) => {
            const archivePath = localPaths.get(item.name)
            if (!archivePath) return
            await extract(archivePath, stagingLib, archiveKind)
          })
        }

        const sourceItems = resolvedPlan.filter((p) => p.kind === 'source')
        if (sourceItems.length > 0) {
          emit({
            phase: 'source',
            percent: 72,
            message: `Installing ${sourceItems.length} source R packages`
          })
          const depGraph = Object.fromEntries(
            resolvedPlan.map((p) => [p.name, { depends: p.deps }])
          )
          const orderedSourceNames = topoSortPackages(
            depGraph,
            sourceItems.map((p) => p.name)
          )
          for (const name of orderedSourceNames) {
            const tarballPath = localPaths.get(name)
            if (!tarballPath) continue
            await runRCommand(
              rBin,
              ['CMD', 'INSTALL', '--no-multiarch', '--no-test-load', `--library=${stagingLib}`, tarballPath],
              cmdEnv
            )
          }
        }

        // Install archived CRAN packages (declared in r.yaml `archived:`) before final verification
        await installArchivedPackages()

        // Verify all requested root packages are present; fall back to install.packages only for any stragglers.
        const verifyScriptPath = join(stagingEnv, 'verify-cran.R')
        await writeFile(
          verifyScriptPath,
          buildCranInstallScript(fallbackRepos, spec.packages, stagingLib),
          'utf8'
        )
        try {
          await runRCommand(rscriptPath, ['--vanilla', verifyScriptPath], cmdEnv)
        } finally {
          await rm(verifyScriptPath, { force: true }).catch(() => undefined)
        }
      } else if (resolvedPlan === null) {
        // Fallback when plan markers were unavailable (e.g. mocked runRCommand in unit tests)
        emit({
          phase: 'download',
          percent: 30,
          message: `Installing ${spec.packages.length} R packages from r.yaml`
        })
        const installScriptPath = join(stagingEnv, 'install-cran.R')
        await writeFile(
          installScriptPath,
          buildCranInstallScript(fallbackRepos, spec.packages, stagingLib),
          'utf8'
        )
        try {
          await runRCommand(rscriptPath, ['--vanilla', installScriptPath], cmdEnv)
        } finally {
          await rm(installScriptPath, { force: true }).catch(() => undefined)
        }
      }
    }

    await installArchivedPackages()

    if (spec.github.length > 0) {
      emit({
        phase: 'source',
        percent: 78,
        message: `Installing ${spec.github.length} GitHub R packages`
      })
      const ghCacheDir = join(options.root, 'cache', 'r', 'github')
      const ghTarballs = spec.github.map((pkg) => {
        const safeName = pkg.name.replace(/[^A-Za-z0-9._-]+/g, '_')
        const safeRef = pkg.ref.replace(/[^A-Za-z0-9._-]+/g, '_')
        const repoHash = createHash('sha256')
          .update(`${pkg.repo}@${pkg.ref}`)
          .digest('hex')
          .slice(0, 8)
        return {
          pkg,
          tarballPath: join(ghCacheDir, `${safeName}-${safeRef}-${repoHash}.tar.gz`),
          url: `https://codeload.github.com/${pkg.repo}/tar.gz/${pkg.ref}`
        }
      })
      await runSpecPool(ghTarballs, 4, async ({ pkg, tarballPath, url }) => {
        await downloadFile([url], tarballPath, fetchImpl, pkg.sha256, {
          reuseUnverifiedCache: !pkg.sha256,
          timeoutMs: 90_000
        })
      })
      for (const { tarballPath } of ghTarballs) {
        await runRCommand(
          rBin,
          ['CMD', 'INSTALL', '--no-multiarch', '--no-test-load', `--library=${stagingLib}`, tarballPath],
          cmdEnv
        )
      }
    }

    await writeFile(
      join(stagingEnv, '.phi-r-ready.json'),
      JSON.stringify(
        {
          lockDigest: specDigest,
          r: spec.r,
          ...(spec.bioconductor ? { bioconductor: spec.bioconductor } : {}),
          rHome,
          source: 'r.yaml'
        },
        null,
        2
      ) + '\n',
      'utf8'
    )

    await mkdir(dirname(envDir), { recursive: true })
    const oldEnv = existsSync(envDir)
      ? `${envDir}.old-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
      : undefined
    if (oldEnv) await rename(envDir, oldEnv)
    try {
      await rename(stagingEnv, envDir)
    } catch (swapErr) {
      if (oldEnv && existsSync(oldEnv) && !existsSync(envDir)) {
        await rename(oldEnv, envDir).catch(() => undefined)
      }
      throw swapErr
    }
    if (oldEnv) {
      await rm(oldEnv, { recursive: true, force: true }).catch(() => undefined)
    }
  } catch (err) {
    await rm(stagingEnv, { recursive: true, force: true }).catch(() => undefined)
    throw err
  }

  emit({ phase: 'done', percent: 100, message: `R ${spec.r} environment ready` })
  return {
    envId: options.envId,
    rHome,
    libPath,
    rscriptPath,
    env: buildIsolatedREnv(rHome, libPath, options.platform),
    created: true
  }
}
