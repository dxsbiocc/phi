import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync
} from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { type SourcePackage } from './contract'
import { type SourcePackageInstaller } from './ensure'
import { runMicromamba, withWsl } from './runtime'
import { toLinuxPath, wslProcessEnvironment, wslSpawnArgv, type WslRuntime } from './wsl'

import { errorMessage } from '../../../shared/errorCodes'
const execFileAsync = promisify(execFile)

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const DEFAULT_IDLE_TIMEOUT_MS = 30_000
const DEFAULT_TOTAL_TIMEOUT_MS = 180_000
const DEFAULT_MAX_ATTEMPTS = 3

export interface SourcePackageProgress {
  phase: 'source-packages'
  message: string
}

export interface SourcePackageInstallOptions {
  root: string
  storageRoot?: string
  wsl?: WslRuntime
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
  onProgress?: (event: SourcePackageProgress) => void
}

/** Writes the archive bytes to `destination`. Rejects when the download fails. */
export type SourceArchiveDownloader = (
  url: string,
  destination: string,
  signal?: AbortSignal
) => Promise<void>

export interface FetchSourceArchiveOptions {
  signal?: AbortSignal
  fetch?: typeof globalThis.fetch
  download?: SourceArchiveDownloader
  connectTimeoutMs?: number
  idleTimeoutMs?: number
  totalTimeoutMs?: number
  maxAttempts?: number
  retryDelayMs?: number
}

class ArchiveDigestMismatch extends Error {
  constructor(name: string, expected: string, actual: string) {
    super(`source package ${name}: sha256 mismatch (expected ${expected}, actual ${actual})`)
    this.name = 'ArchiveDigestMismatch'
  }
}

class NonRetryableHttpError extends Error {
  constructor(status: number) {
    super(`HTTP ${status}`)
    this.name = 'NonRetryableHttpError'
  }
}

/** CRAN `src/contrib` root used for source archives and the `PACKAGES` index. */
export const CRAN_CONTRIB_URL = 'https://cran.r-project.org/src/contrib'

export function sourceArchiveUrls(pkg: SourcePackage): string[] {
  if (pkg.source === 'github') {
    if (!pkg.repo) throw new Error(`source package ${pkg.name}: github source requires repo`)
    return [`https://codeload.github.com/${pkg.repo}/tar.gz/${pkg.ref}`]
  }
  return [
    `${CRAN_CONTRIB_URL}/${pkg.name}_${pkg.ref}.tar.gz`,
    `${CRAN_CONTRIB_URL}/Archive/${pkg.name}/${pkg.name}_${pkg.ref}.tar.gz`
  ]
}

/**
 * Return `<root>/sources/<sha256>`, downloading only when the cached file is
 * missing or its contents do not match. A digest mismatch is an error: the
 * unverified file is removed and later candidate URLs are not tried.
 */
export async function fetchSourceArchive(
  root: string,
  pkg: SourcePackage,
  options: FetchSourceArchiveOptions = {}
): Promise<string> {
  const sourcesDir = join(root, 'sources')
  mkdirSync(sourcesDir, { recursive: true })
  const target = join(sourcesDir, pkg.sha256)
  if (existsSync(target) && fileSha256(target) === pkg.sha256) return target
  rmSync(target, { force: true })

  const failures: string[] = []
  for (const url of sourceArchiveUrls(pkg)) {
    throwIfAborted(options.signal)
    const temporary = join(
      sourcesDir,
      `.${pkg.sha256}.${process.pid}.${randomBytes(4).toString('hex')}.partial`
    )
    try {
      let actual: string
      if (options.download) {
        await options.download(url, temporary, options.signal)
        throwIfAborted(options.signal)
        if (!existsSync(temporary)) throw new Error('downloader did not write a file')
        actual = fileSha256(temporary)
      } else {
        actual = await downloadWithFetch(url, temporary, options)
        throwIfAborted(options.signal)
      }
      if (actual !== pkg.sha256) throw new ArchiveDigestMismatch(pkg.name, pkg.sha256, actual)
      renameSync(temporary, target)
      return target
    } catch (error) {
      if (error instanceof ArchiveDigestMismatch) throw error
      if (options.signal?.aborted) throw new Error('environment build aborted')
      failures.push(`${url}: ${errorText(error)}`)
    } finally {
      rmSync(temporary, { force: true })
    }
  }

  throw new Error(
    `source package ${pkg.name}: failed to download source archive: ${failures.join('; ')}`
  )
}

/**
 * Install pinned R source archives in declared order.
 * `R CMD INSTALL` does not download dependencies; a missing one is an error.
 */
export async function installRSourcePackages(
  prefix: string,
  packages: SourcePackage[],
  options: SourcePackageInstallOptions
): Promise<void> {
  for (const pkg of packages) {
    const language: string = pkg.language
    if (language !== 'r') {
      throw new Error(`source package ${pkg.name}: unsupported language '${language}'`)
    }
  }
  if (packages.length === 0) return

  const library = join(prefix, 'lib', 'R', 'library')
  if (!directoryExists(library)) {
    throw new Error(`source package ${packages[0].name}: R library not found at ${library}`)
  }

  const storageRoot = options.storageRoot ?? options.root
  const tmpRoot = join(storageRoot, 'state', 'tmp')
  mkdirSync(tmpRoot, { recursive: true })

  for (const pkg of packages) {
    throwIfAborted(options.signal)
    options.onProgress?.({ phase: 'source-packages', message: `fetching ${pkg.name}` })
    const archive = await fetchSourceArchive(storageRoot, pkg, {
      signal: options.signal,
      fetch: options.fetch
    })
    const temp = mkdtempSync(join(tmpRoot, `${pkg.name}-`))
    try {
      await extractArchive(archive, temp, options)
      const packageDir = findPackageDirectory(temp, pkg)
      const described = descriptionPackageName(join(packageDir, 'DESCRIPTION'))
      if (described !== pkg.name) {
        throw new Error(
          `source package ${pkg.name}: DESCRIPTION Package field is '${described ?? 'missing'}'`
        )
      }
      requireEnvironmentCompiler(prefix, packageDir, pkg)
      options.onProgress?.({ phase: 'source-packages', message: `installing ${pkg.name}` })
      await installPackage(prefix, library, packageDir, pkg, options)
      options.onProgress?.({ phase: 'source-packages', message: `verifying ${pkg.name}` })
      await verifyInstalledVersion(prefix, pkg, options)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
}

export function createSourcePackageInstaller(
  options: SourcePackageInstallOptions
): SourcePackageInstaller {
  return (prefix, packages) => installRSourcePackages(prefix, packages, options)
}

/**
 * Streams an archive to `destination` using the provided `fetch` (Electron `net.fetch` in
 * desktop builds, honoring OS proxy settings) while computing its SHA-256 in a single pass.
 * Enforces connect, per-chunk idle, and total attempt timeouts so stalled sockets fail fast.
 */
async function downloadWithFetch(
  url: string,
  destination: string,
  options: FetchSourceArchiveOptions
): Promise<string> {
  const request = options.fetch ?? globalThis.fetch
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
  const retryDelayMs = options.retryDelayMs ?? 500

  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfAborted(options.signal)
    try {
      return await downloadAttempt(request, url, destination, {
        signal: options.signal,
        connectTimeoutMs,
        idleTimeoutMs,
        totalTimeoutMs
      })
    } catch (error) {
      if (options.signal?.aborted) throw new Error('environment build aborted')
      lastError = error
      rmSync(destination, { force: true })
      if (error instanceof NonRetryableHttpError || attempt === maxAttempts) break
      await abortableDelay(retryDelayMs * attempt, options.signal)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

async function downloadAttempt(
  request: typeof globalThis.fetch,
  url: string,
  destination: string,
  timeouts: {
    signal?: AbortSignal
    connectTimeoutMs: number
    idleTimeoutMs: number
    totalTimeoutMs: number
  }
): Promise<string> {
  throwIfAborted(timeouts.signal)

  const controller = new AbortController()
  let timeoutReason: string | undefined
  const onParentAbort = (): void => controller.abort()
  timeouts.signal?.addEventListener('abort', onParentAbort, { once: true })

  const totalTimer = setTimeout(() => {
    timeoutReason ??= `download timed out after ${timeouts.totalTimeoutMs}ms`
    controller.abort()
  }, timeouts.totalTimeoutMs)
  const connectTimer = setTimeout(() => {
    timeoutReason ??= `connect timed out after ${timeouts.connectTimeoutMs}ms`
    controller.abort()
  }, timeouts.connectTimeoutMs)

  const abortError = (): Error =>
    new Error(
      timeouts.signal?.aborted ? 'environment build aborted' : (timeoutReason ?? 'download aborted')
    )

  let descriptor: number | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let streamCompleted = false
  try {
    const response = await raceAbort(
      request(url, { signal: controller.signal, redirect: 'follow' }),
      controller.signal,
      abortError,
      (lateResponse) => {
        void lateResponse.body?.cancel().catch(() => undefined)
      }
    )
    clearTimeout(connectTimer)

    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429
      ) {
        throw new NonRetryableHttpError(response.status)
      }
      throw new Error(`HTTP ${response.status}`)
    }

    descriptor = openSync(
      destination,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600
    )
    const hash = createHash('sha256')

    if (!response.body) {
      const buffer = await raceAbort(response.arrayBuffer(), controller.signal, abortError)
      const bytes = new Uint8Array(buffer)
      if (bytes.byteLength > 0) {
        hash.update(bytes)
        writeAll(descriptor, bytes)
      }
      return hash.digest('hex')
    }

    reader = response.body.getReader()
    await streamBodyToFile(reader, descriptor, hash, {
      idleTimeoutMs: timeouts.idleTimeoutMs,
      signal: controller.signal,
      onIdleTimeout: () => {
        timeoutReason ??= `download stalled (no data for ${timeouts.idleTimeoutMs}ms)`
        controller.abort()
      },
      abortError
    })
    streamCompleted = true
    return hash.digest('hex')
  } catch (error) {
    if (timeouts.signal?.aborted) throw new Error('environment build aborted')
    if (timeoutReason) throw new Error(timeoutReason)
    throw error
  } finally {
    clearTimeout(connectTimer)
    clearTimeout(totalTimer)
    timeouts.signal?.removeEventListener('abort', onParentAbort)
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // Ignore close errors after a failed transfer.
      }
    }
    if (reader) {
      if (streamCompleted) reader.releaseLock()
      else void reader.cancel().catch(() => undefined)
    }
  }
}

async function streamBodyToFile(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  descriptor: number,
  hash: ReturnType<typeof createHash>,
  options: {
    idleTimeoutMs: number
    signal: AbortSignal
    onIdleTimeout: () => void
    abortError: () => Error
  }
): Promise<void> {
  while (true) {
    if (options.signal.aborted) throw options.abortError()
    const idleTimer = setTimeout(options.onIdleTimeout, options.idleTimeoutMs)
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await raceAbort(reader.read(), options.signal, options.abortError)
    } finally {
      clearTimeout(idleTimer)
    }
    if (chunk.done) return
    if (chunk.value.byteLength > 0) {
      hash.update(chunk.value)
      writeAll(descriptor, chunk.value)
    }
  }
}

function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  abortError: () => Error,
  onLateResolve?: (value: T) => void
): Promise<T> {
  if (signal.aborted) {
    promise.then(
      (value) => onLateResolve?.(value),
      () => undefined
    )
    return Promise.reject(abortError())
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) {
          onLateResolve?.(value)
          return
        }
        settled = true
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        reject(error)
      }
    )
  })
}

function writeAll(descriptor: number, bytes: Uint8Array): void {
  let offset = 0
  while (offset < bytes.byteLength) {
    const written = writeSync(descriptor, bytes, offset, bytes.byteLength - offset)
    if (written <= 0) throw new Error('failed to write archive bytes')
    offset += written
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('environment build aborted'))
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('environment build aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function extractArchive(
  archive: string,
  destination: string,
  { signal, wsl }: SourcePackageInstallOptions
): Promise<void> {
  throwIfAborted(signal)
  try {
    if (wsl) {
      const { ready } = wsl
      const plan = wslSpawnArgv(
        ready,
        '/usr/bin/tar',
        ['-xzf', toLinuxPath(archive, ready.distro), '-C', toLinuxPath(destination, ready.distro)],
        { env: {} }
      )
      await execFileAsync(plan.executable, plan.args, {
        signal,
        env: wslProcessEnvironment(),
        windowsHide: true
      })
    } else {
      await execFileAsync('tar', ['-xzf', archive, '-C', destination], { signal })
    }
  } catch (error) {
    if (signal?.aborted) throw new Error('environment build aborted')
    throw error
  }
}

function findPackageDirectory(extractRoot: string, pkg: SourcePackage): string {
  const candidates = readdirSync(extractRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(extractRoot, entry.name))
    .filter((dir) => existsSync(join(dir, 'DESCRIPTION')))
  if (candidates.length !== 1) {
    throw new Error(
      `source package ${pkg.name}: expected one top-level directory with DESCRIPTION, found ${candidates.length}`
    )
  }
  return candidates[0]
}

function descriptionPackageName(descriptionPath: string): string | undefined {
  const match = /^Package:\s*(\S+)/m.exec(readFileSync(descriptionPath, 'utf8'))
  return match?.[1]
}

async function installPackage(
  prefix: string,
  library: string,
  packageDir: string,
  pkg: SourcePackage,
  options: SourcePackageInstallOptions
): Promise<void> {
  const pathForRuntime = (path: string): string =>
    options.wsl ? toLinuxPath(path, options.wsl.ready.distro) : path
  const result = await runMicromamba(
    [
      'run',
      '-p',
      pathForRuntime(prefix),
      'R',
      'CMD',
      'INSTALL',
      '--no-docs',
      '--no-html',
      '--no-multiarch',
      `--library=${pathForRuntime(library)}`,
      pathForRuntime(packageDir)
    ],
    withWsl({ root: options.root, signal: options.signal }, options.wsl)
  )
  if (options.signal?.aborted || result.code === null) throw new Error('environment build aborted')
  const output = `${result.stdout}\n${result.stderr}`
  const missing = missingDependencies(output)
  if (missing.length > 0) {
    throw new Error(
      `source package ${pkg.name}: missing dependency ${missing.join(', ')} (declare it in the conda dependencies or earlier in sourcePackages)`
    )
  }
  if (result.code !== 0) {
    const detail = firstLine(output)
    throw new Error(
      detail
        ? `source package ${pkg.name}: R CMD INSTALL failed (${result.code}): ${detail}`
        : `source package ${pkg.name}: R CMD INSTALL failed (${result.code})`
    )
  }
}

async function verifyInstalledVersion(
  prefix: string,
  pkg: SourcePackage,
  options: SourcePackageInstallOptions
): Promise<void> {
  const runtimePrefix = options.wsl ? toLinuxPath(prefix, options.wsl.ready.distro) : prefix
  const result = await runMicromamba(
    [
      'run',
      '-p',
      runtimePrefix,
      'Rscript',
      '-e',
      `cat(as.character(packageVersion("${pkg.name}")))`
    ],
    withWsl({ root: options.root, signal: options.signal }, options.wsl)
  )
  if (options.signal?.aborted || result.code === null) throw new Error('environment build aborted')
  if (result.code !== 0) {
    const detail = firstLine(`${result.stdout}\n${result.stderr}`)
    throw new Error(
      detail
        ? `source package ${pkg.name}: failed to read installed version: ${detail}`
        : `source package ${pkg.name}: failed to read installed version`
    )
  }
  const actual = result.stdout.trim()
  const normalizeCranVersion = (v: string): string => v.trim().replace(/-/g, '.')
  if (pkg.source === 'cran' && normalizeCranVersion(actual) !== normalizeCranVersion(pkg.ref)) {
    throw new Error(
      `source package ${pkg.name}: installed version ${actual} does not equal ${pkg.ref}`
    )
  }
  if (!actual) throw new Error(`source package ${pkg.name}: installed version is empty`)
}

// conda-forge r-base already depends on a C toolchain (clang, cctools, ld64 on macOS), so R
// environments normally pass; the check guards environments that lack one.
// Compiler drivers conda-forge's `compilers` / `c-compiler` packages put in <prefix>/bin,
// e.g. `clang`, `arm64-apple-darwin20.0.0-clang`, `x86_64-conda-linux-gnu-cc`, `gcc`.
const ENV_COMPILER = /(^|-)(clang|gcc|cc)$/

/**
 * Native code must be built with the environment's own compilers (foundation §3.5).
 * `micromamba run` keeps /usr/bin on PATH, so without this check R would silently fall
 * back to the host toolchain (e.g. Xcode clang) and the environment would not be
 * reproducible.
 */
export function requireEnvironmentCompiler(
  prefix: string,
  packageDir: string,
  pkg: SourcePackage
): void {
  if (!directoryExists(join(packageDir, 'src'))) return
  let binaries: string[] = []
  try {
    binaries = readdirSync(join(prefix, 'bin'))
  } catch {
    // A missing bin directory means no compiler either.
  }
  if (binaries.some((name) => ENV_COMPILER.test(name))) return
  throw new Error(
    `source package ${pkg.name}: contains native code (src/) but the environment has no compiler; add conda-forge \`compilers\` to the dependencies`
  )
}

function missingDependencies(output: string): string[] {
  const names: string[] = []
  const lines = /ERROR: dependenc(?:y|ies) (.+?) (?:is|are) not available/g
  for (const match of output.matchAll(lines)) {
    const quoted = /['\u2018\u2019]([^'\u2018\u2019]+)['\u2018\u2019]/g
    for (const name of match[1].matchAll(quoted)) names.push(name[1])
  }
  return names
}

function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function fileSha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  )
}

function errorText(error: unknown): string {
  return errorMessage(error)
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('environment build aborted')
}
