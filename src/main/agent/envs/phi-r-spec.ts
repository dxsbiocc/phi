import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parse as parseYaml } from 'yaml'

import {
  buildIsolatedREnv,
  rMinorVersion,
  rscriptExecutable,
  toPhiRLockPlatform,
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

export interface PhiRSpec {
  id: string
  r: string
  bioconductor?: string
  platforms?: PhiRLockPlatform[]
  repos: Record<string, PhiRRepo>
  packages: string[]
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

  return { id, r, ...(bioconductor ? { bioconductor } : {}), ...(platforms ? { platforms } : {}), repos, packages, github }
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
  expectedSha256?: string
): Promise<string> {
  if (expectedSha256 && existsSync(destPath)) {
    const existing = await sha256File(destPath)
    if (existing === expectedSha256) return existing
    await rm(destPath, { force: true })
  }
  await mkdir(dirname(destPath), { recursive: true })
  const errors: string[] = []
  for (const url of urls) {
    const tmp = `${destPath}.part-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    try {
      const res = await fetchImpl(url)
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined)
        errors.push(`${url} -> HTTP ${res.status}`)
        continue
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
        continue
      }
      await rename(tmp, destPath)
      return digest
    } catch (err) {
      errors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`)
      await rm(tmp, { force: true }).catch(() => undefined)
    }
  }
  throw new Error(`failed to download artifact:\n${errors.join('\n')}`)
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

function buildCranInstallScript(repos: Record<string, string>, packages: string[], libPath: string): string {
  const repoEntries = Object.entries(repos)
    .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`)
    .join(', ')
  const pkgVec = packages.map((p) => JSON.stringify(p)).join(', ')
  const ncpus = Math.max(1, Math.min(4, cpus().length || 2))
  return [
    `options(repos = c(${repoEntries}), timeout = 600, pkgType = "both", install.packages.check.source = "no")`,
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

    if (spec.packages.length > 0) {
      emit({
        phase: 'download',
        percent: 30,
        message: `Installing ${spec.packages.length} R packages from r.yaml`
      })
      const repos = resolvePhiRSpecRepos(spec.repos)
      const installScriptPath = join(stagingEnv, 'install-cran.R')
      await writeFile(installScriptPath, buildCranInstallScript(repos, spec.packages, stagingLib), 'utf8')
      try {
        await runRCommand(rscriptPath, ['--vanilla', installScriptPath], cmdEnv)
      } finally {
        await rm(installScriptPath, { force: true }).catch(() => undefined)
      }
    }

    if (spec.github.length > 0) {
      emit({
        phase: 'source',
        percent: 75,
        message: `Installing ${spec.github.length} GitHub R packages`
      })
      const ghCacheDir = join(options.root, 'cache', 'r', 'github')
      for (const pkg of spec.github) {
        const safeName = pkg.name.replace(/[^A-Za-z0-9._-]+/g, '_')
        const safeRef = pkg.ref.replace(/[^A-Za-z0-9._-]+/g, '_')
        const repoHash = createHash('sha256')
          .update(`${pkg.repo}@${pkg.ref}`)
          .digest('hex')
          .slice(0, 8)
        const tarballPath = join(ghCacheDir, `${safeName}-${safeRef}-${repoHash}.tar.gz`)
        const url = `https://codeload.github.com/${pkg.repo}/tar.gz/${pkg.ref}`
        await downloadFile([url], tarballPath, fetchImpl, pkg.sha256)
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
