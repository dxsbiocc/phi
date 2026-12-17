import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import type { PhiPlatform } from './platform'

export type PhiRLockPlatform = 'darwin-arm64' | 'darwin-x64' | 'win-x64'

export interface PhiRRepo {
  url: string
  mirrors: string[]
}

export interface PhiRRuntimeSpec {
  version: string
  kind: 'portable-zip' | 'portable-tar-gz'
  repo: string
  path: string
  sha256: string
  rHome: string
}

export interface PhiRPackageSpec {
  version: string
  kind: 'binary' | 'source'
  repo: string
  path: string
  sha256: string
  needsCompilation: boolean
  depends: string[]
  built?: string
}

export interface PhiRPlatformLock {
  runtime: PhiRRuntimeSpec
  provided: Record<string, string>
  packages: Record<string, PhiRPackageSpec>
}

export interface PhiRLock {
  lockVersion: number
  id: string
  r: string
  bioconductor: string
  roots: string[]
  repos: Record<string, PhiRRepo>
  platforms: Partial<Record<PhiRLockPlatform, PhiRPlatformLock>>
}

export interface PhiRProgressEvent {
  phase: 'runtime' | 'download' | 'materialize' | 'source' | 'verify' | 'done'
  percent: number
  message: string
}

export interface EnsurePhiROptions {
  root: string
  envId: string
  lock: PhiRLock
  platform: PhiPlatform
  fetch?: typeof globalThis.fetch
  concurrency?: number
  onProgress?: (event: PhiRProgressEvent) => void
  extractArchive?: (archivePath: string, destDir: string, kind: 'zip' | 'tar.gz') => Promise<void>
  installSourcePackage?: (options: {
    rHome: string
    libPath: string
    tarballPath: string
    env: NodeJS.ProcessEnv
  }) => Promise<void>
}

export interface EnsurePhiRResult {
  envId: string
  rHome: string
  libPath: string
  rscriptPath: string
  env: Record<string, string>
  created: boolean
}

export function toPhiRLockPlatform(platform: PhiPlatform): PhiRLockPlatform {
  if (platform === 'win32-x64') return 'win-x64'
  if (platform === 'darwin-arm64' || platform === 'darwin-x64') return platform
  throw new Error(`phi-r does not support platform ${platform} (Linux uses conda backend)`)
}

export function rMinorVersion(rVersion: string): string {
  const m = /^(\d+\.\d+)/.exec(rVersion)
  if (!m) throw new Error(`invalid R version: ${rVersion}`)
  return m[1]
}

export function resolveRepoUrls(
  repos: Record<string, PhiRRepo>,
  repoId: string,
  path: string
): string[] {
  const repo = repos[repoId]
  if (!repo) throw new Error(`unknown phi-r repo: ${repoId}`)
  const cleanPath = path.replace(/^\/+/, '')
  const bases = [...(repo.mirrors ?? []), repo.url].filter(Boolean)
  return bases.map((base) => `${base.replace(/\/+$/, '')}/${cleanPath}`)
}

export function buildIsolatedREnv(
  rHome: string,
  libPath: string,
  platform: PhiPlatform
): Record<string, string> {
  const env: Record<string, string> = {
    RHOME: rHome,
    R_HOME: rHome,
    R_LIBS: libPath,
    R_LIBS_USER: '',
    R_LIBS_SITE: '',
    R_ENVIRON: '',
    R_ENVIRON_USER: '',
    R_PROFILE: '',
    R_PROFILE_USER: ''
  }
  if (platform !== 'win32-x64') {
    env.LC_CTYPE = 'en_US.UTF-8'
  }
  return env
}

export function rscriptExecutable(rHome: string, platform: PhiPlatform): string {
  return platform === 'win32-x64'
    ? join(rHome, 'bin', 'x64', 'Rscript.exe')
    : join(rHome, 'bin', 'Rscript')
}

const PORTABLE_R_TEXT_FILES = [
  join('bin', 'R'),
  join('etc', 'Makeconf'),
  join('etc', 'Renviron'),
  join('etc', 'ldpaths'),
  join('etc', 'javaconf')
] as const

/**
 * Relocates a portable macOS R runtime so hardcoded build-host `R_HOME_DIR`
 * prefixes (e.g. `/Users/runner/work/_temp/...`) in `bin/R` and `etc/*` match
 * the actual extracted `rHome`. Idempotent and safe to call on every reuse.
 */
export async function relocatePortableRHome(rHome: string, platform: PhiPlatform): Promise<void> {
  if (platform === 'win32-x64') return
  const binRPath = join(rHome, 'bin', 'R')
  if (!existsSync(binRPath)) return
  let binRText: string
  try {
    binRText = await readFile(binRPath, 'utf8')
  } catch {
    return
  }
  const match = /^R_HOME_DIR=(['"]?)([^'"\r\n]+)\1/m.exec(binRText)
  if (!match?.[2]) return
  const oldRHome = match[2].trim()
  if (!oldRHome || oldRHome === rHome) return

  for (const relPath of PORTABLE_R_TEXT_FILES) {
    const filePath = join(rHome, relPath)
    if (!existsSync(filePath)) continue
    try {
      const content = await readFile(filePath, 'utf8')
      if (!content.includes(oldRHome)) continue
      const updated = content.split(oldRHome).join(rHome)
      await writeFile(filePath, updated, 'utf8')
      if (relPath === join('bin', 'R')) {
        await chmod(filePath, 0o755).catch(() => undefined)
      }
    } catch {
      // Best-effort relocation for optional config files
    }
  }
}

/** Topological order for source packages (dependencies installed first). */
export function topoSortPackages(
  packages: Record<string, Pick<PhiRPackageSpec, 'depends'>>,
  names: string[]
): string[] {
  const target = new Set(names)
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const ordered: string[] = []

  const visit = (name: string): void => {
    if (visited.has(name)) return
    if (visiting.has(name)) throw new Error(`circular R package dependency involving ${name}`)
    visiting.add(name)
    const spec = packages[name]
    if (spec) {
      for (const dep of spec.depends) {
        if (target.has(dep)) visit(dep)
      }
    }
    visiting.delete(name)
    visited.add(name)
    ordered.push(name)
  }

  for (const name of [...names].sort()) visit(name)
  return ordered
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

async function downloadVerified(
  urls: string[],
  expectedSha256: string,
  destPath: string,
  fetchImpl: typeof globalThis.fetch
): Promise<void> {
  if (existsSync(destPath)) {
    const existing = await sha256File(destPath)
    if (existing === expectedSha256) return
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
        nodeStream.on('data', (chunk: Buffer) => hash.update(chunk))
        await pipeline(nodeStream, ws)
      } else {
        const data = Buffer.from(await res.arrayBuffer())
        hash.update(data)
        await writeFile(tmp, data)
      }
      const digest = hash.digest('hex')
      if (digest !== expectedSha256) {
        await rm(tmp, { force: true })
        errors.push(`${url} -> sha256 mismatch (got ${digest}, want ${expectedSha256})`)
        continue
      }
      await rename(tmp, destPath)
      return
    } catch (err) {
      errors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`)
      await rm(tmp, { force: true }).catch(() => undefined)
    }
  }

  throw new Error(`failed to download verified artifact (${expectedSha256}):\n${errors.join('\n')}`)
}

function runCommand(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`${cmd} ${args.join(' ')} exited with ${code}\n${stderr}`))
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
    await runCommand('tar', ['-xzf', archivePath, '-C', destDir])
    return
  }
  if (process.platform === 'win32') {
    await runCommand('tar', ['-xf', archivePath, '-C', destDir])
  } else {
    await runCommand('unzip', ['-q', '-o', archivePath, '-d', destDir])
  }
}

async function defaultInstallSourcePackage(options: {
  rHome: string
  libPath: string
  tarballPath: string
  env: NodeJS.ProcessEnv
}): Promise<void> {
  const rBin =
    process.platform === 'win32'
      ? join(options.rHome, 'bin', 'x64', 'R.exe')
      : join(options.rHome, 'bin', 'R')
  await runCommand(
    rBin,
    [
      'CMD',
      'INSTALL',
      '--no-multiarch',
      '--no-test-load',
      `--library=${options.libPath}`,
      options.tarballPath
    ],
    { ...process.env, ...options.env }
  )
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0
  const runners = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (index < items.length) {
        const current = index++
        await worker(items[current])
      }
    }
  )
  await Promise.all(runners)
}

const inflightPhiR = new Map<string, Promise<EnsurePhiRResult>>()

/**
 * Materializes a locked phi-r environment using:
 * 1) One shared portable R runtime (~/.phi/runtimes/r/<ver>-<sha8>/)
 * 2) One shared read-only package store (~/.phi/store/r/<minor>/<pkg>/<ver>-<sha8>/)
 * 3) One isolated per-environment libPath (~/.phi/envs/<envId>/lib/) linked via Junction/Symlink
 */
export async function ensurePhiREnvironment(options: EnsurePhiROptions): Promise<EnsurePhiRResult> {
  const key = `${options.root}::${options.envId}`
  const existing = inflightPhiR.get(key)
  if (existing) return existing
  const promise = ensurePhiREnvironmentImpl(options).finally(() => {
    inflightPhiR.delete(key)
  })
  inflightPhiR.set(key, promise)
  return promise
}

async function ensurePhiREnvironmentImpl(options: EnsurePhiROptions): Promise<EnsurePhiRResult> {
  const lockPlatform = toPhiRLockPlatform(options.platform)
  const platformLock = options.lock.platforms[lockPlatform]
  if (!platformLock) {
    throw new Error(`phi-r lock ${options.lock.id} has no entry for platform ${lockPlatform}`)
  }

  const fetchImpl = options.fetch ?? globalThis.fetch
  const extract = options.extractArchive ?? defaultExtractArchive
  const installSource = options.installSourcePackage ?? defaultInstallSourcePackage
  const concurrency = options.concurrency ?? 6
  const emit = options.onProgress ?? (() => undefined)

  const minor = rMinorVersion(options.lock.r)
  const cacheDir = join(options.root, 'cache', 'r', 'sha256')
  const runtimeDir = join(
    options.root,
    'runtimes',
    'r',
    `${platformLock.runtime.version}-${platformLock.runtime.sha256.slice(0, 8)}`
  )
  const rHome = join(runtimeDir, platformLock.runtime.rHome)
  const envDir = join(options.root, 'envs', options.envId)
  const libPath = join(envDir, 'lib')
  const markerPath = join(envDir, '.phi-r-ready.json')

  const isolatedEnv = buildIsolatedREnv(rHome, libPath, options.platform)
  const rscriptPath = rscriptExecutable(rHome, options.platform)

  // Fast path: already materialized and matches lock digest
  const lockDigest = createHash('sha256').update(JSON.stringify(platformLock)).digest('hex')
  if (existsSync(markerPath) && existsSync(rHome) && existsSync(libPath)) {
    try {
      const marker = JSON.parse(await readFile(markerPath, 'utf8')) as {
        lockDigest?: string
        rHome?: string
      }
      if (marker.lockDigest === lockDigest) {
        await relocatePortableRHome(rHome, options.platform)
        if (marker.rHome !== rHome) {
          await writeFile(
            markerPath,
            JSON.stringify({ ...marker, rHome }, null, 2) + '\n',
            'utf8'
          ).catch(() => undefined)
        }
        emit({ phase: 'done', percent: 100, message: `R ${options.lock.r} environment ready` })
        return {
          envId: options.envId,
          rHome,
          libPath,
          rscriptPath,
          env: isolatedEnv,
          created: false
        }
      }
    } catch {
      // Fall through to rebuild on corrupt marker
    }
  }

  // 1. Ensure shared portable R runtime
  if (!existsSync(rHome)) {
    emit({
      phase: 'runtime',
      percent: 5,
      message: `Preparing R ${platformLock.runtime.version} runtime`
    })
    const runtimeArchive = join(cacheDir, platformLock.runtime.sha256)
    const runtimeUrls = resolveRepoUrls(
      options.lock.repos,
      platformLock.runtime.repo,
      platformLock.runtime.path
    )
    await downloadVerified(runtimeUrls, platformLock.runtime.sha256, runtimeArchive, fetchImpl)

    const stagingRuntime = `${runtimeDir}.staging-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    await rm(stagingRuntime, { recursive: true, force: true })
    const archiveKind = platformLock.runtime.kind === 'portable-zip' ? 'zip' : 'tar.gz'
    await extract(runtimeArchive, stagingRuntime, archiveKind)
    const stagedRHome = join(stagingRuntime, platformLock.runtime.rHome)
    if (!existsSync(stagedRHome)) {
      await rm(stagingRuntime, { recursive: true, force: true }).catch(() => undefined)
      throw new Error(
        `extracted R runtime archive is missing expected rHome: ${platformLock.runtime.rHome}`
      )
    }
    await mkdir(dirname(runtimeDir), { recursive: true })
    try {
      if (!existsSync(runtimeDir)) {
        await rename(stagingRuntime, runtimeDir)
      }
    } catch (err) {
      if (!existsSync(rHome)) {
        await rm(stagingRuntime, { recursive: true, force: true }).catch(() => undefined)
        throw err
      }
    } finally {
      await rm(stagingRuntime, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  await relocatePortableRHome(rHome, options.platform)

  // 2. Download all package artifacts in parallel into content-addressed cache
  const entries = Object.entries(platformLock.packages)
  let downloaded = 0
  emit({ phase: 'download', percent: 15, message: `Downloading ${entries.length} R packages` })
  await runPool(entries, concurrency, async ([, pkg]) => {
    const dest = join(cacheDir, pkg.sha256)
    const urls = resolveRepoUrls(options.lock.repos, pkg.repo, pkg.path)
    await downloadVerified(urls, pkg.sha256, dest, fetchImpl)
    downloaded++
    const pct = 15 + Math.floor((downloaded / Math.max(1, entries.length)) * 55)
    emit({
      phase: 'download',
      percent: pct,
      message: `Downloaded ${downloaded}/${entries.length} R packages`
    })
  })

  // 3. Extract binary packages into shared read-only store and link into staging libPath
  emit({ phase: 'materialize', percent: 72, message: 'Materializing shared R package store' })
  const stagingEnv = `${envDir}.staging-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
  const stagingLib = join(stagingEnv, 'lib')
  await rm(stagingEnv, { recursive: true, force: true })
  await mkdir(stagingLib, { recursive: true })

  try {
    const binaryEntries = entries.filter(([, pkg]) => pkg.kind === 'binary')
    const sourceNames = entries.filter(([, pkg]) => pkg.kind === 'source').map(([name]) => name)
    const storeBase = join(options.root, 'store', 'r', minor)
    const linkType = options.platform === 'win32-x64' ? 'junction' : 'dir'

    await runPool(binaryEntries, concurrency, async ([name, pkg]) => {
      const pkgStoreDir = join(storeBase, name, `${pkg.version}-${pkg.sha256.slice(0, 8)}`)
      const unpackedPkgDir = join(pkgStoreDir, name)
      if (!existsSync(unpackedPkgDir)) {
        const stagingStore = `${pkgStoreDir}.staging-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
        await rm(stagingStore, { recursive: true, force: true })
        const archiveKind = lockPlatform === 'win-x64' ? 'zip' : 'tar.gz'
        await extract(join(cacheDir, pkg.sha256), stagingStore, archiveKind)
        await mkdir(dirname(pkgStoreDir), { recursive: true })
        try {
          if (!existsSync(pkgStoreDir)) {
            await rename(stagingStore, pkgStoreDir)
          }
        } catch (err) {
          if (!existsSync(unpackedPkgDir)) {
            await rm(stagingStore, { recursive: true, force: true }).catch(() => undefined)
            throw err
          }
        } finally {
          await rm(stagingStore, { recursive: true, force: true }).catch(() => undefined)
        }
      }
      await symlink(unpackedPkgDir, join(stagingLib, name), linkType)
    })

    // 4. Install pure-R source packages in topological order
    if (sourceNames.length > 0) {
      emit({
        phase: 'source',
        percent: 85,
        message: `Installing ${sourceNames.length} pure-R packages`
      })
      const orderedSources = topoSortPackages(platformLock.packages, sourceNames)
      const stagingIsolatedEnv = buildIsolatedREnv(rHome, stagingLib, options.platform)
      for (const name of orderedSources) {
        const pkg = platformLock.packages[name]
        await installSource({
          rHome,
          libPath: stagingLib,
          tarballPath: join(cacheDir, pkg.sha256),
          env: stagingIsolatedEnv
        })
      }
    }

    // 5. Atomic swap into final env directory (safe under Windows DLL locks via replace)
    await writeFile(
      join(stagingEnv, '.phi-r-ready.json'),
      JSON.stringify(
        { lockDigest, r: options.lock.r, bioconductor: options.lock.bioconductor, rHome },
        null,
        2
      ) + '\n',
      'utf8'
    )

    await mkdir(dirname(envDir), { recursive: true })
    const oldEnv = existsSync(envDir)
      ? `${envDir}.old-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
      : undefined
    if (oldEnv) {
      await rename(envDir, oldEnv)
    }
    try {
      await rename(stagingEnv, envDir)
    } catch (swapErr) {
      if (oldEnv && existsSync(oldEnv) && !existsSync(envDir)) {
        await rename(oldEnv, envDir).catch(() => undefined)
      }
      throw swapErr
    }
    if (oldEnv) {
      // Best-effort cleanup of previous directory (may be held by active R session on Windows)
      await rm(oldEnv, { recursive: true, force: true }).catch(() => undefined)
    }
  } catch (err) {
    await rm(stagingEnv, { recursive: true, force: true }).catch(() => undefined)
    throw err
  }

  emit({ phase: 'done', percent: 100, message: `R ${options.lock.r} environment ready` })
  return { envId: options.envId, rHome, libPath, rscriptPath, env: isolatedEnv, created: true }
}
