import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'

import { getMicromambaPath, PHI_ARTIFACTS_BASE_URL } from './paths'
import { condaSubdir, currentPlatform, type PhiPlatform } from './platform'
import { getRuntimeRoot } from './runtime'

const execFileAsync = promisify(execFile)

export const DEFAULT_MICROMAMBA_VERSION = '2.0.5'

export interface MicromambaArtifactSpec {
  version: string
  urls: string[]
  /** Expected sha256 hex digest of the downloaded .tar.bz2 archive. */
  sha256: string
}

export interface EnsureMicromambaOptions {
  /** Runtime root where downloaded tools are cached. Defaults to `getRuntimeRoot()`. */
  runtimeRoot?: string
  /** Target platform. Defaults to `currentPlatform()`. */
  platform?: PhiPlatform
  /** Pinned micromamba version. Defaults to `DEFAULT_MICROMAMBA_VERSION`. */
  version?: string
  /** Override artifact URLs and sha256 (required in CI/tests or custom mirrors). */
  artifact?: MicromambaArtifactSpec
  /** Allow reusing a bundled micromamba binary if already present on disk. Default: true. */
  allowBundled?: boolean
  /** Injectable fetch implementation for tests. */
  fetchFn?: typeof globalThis.fetch
  /** Injectable tar.bz2 extractor for tests. */
  extractTarBz2?: (archivePath: string, destDir: string) => Promise<void>
  signal?: AbortSignal
}

const PINNED_MICROMAMBA_SHA256: Partial<Record<PhiPlatform, Record<string, string>>> = {
  // Populated when artifacts are uploaded to https://dl.omicsagent.cn/tools/micromamba/<ver>/
}

const inflightMicromamba = new Map<string, Promise<string>>()

export function defaultMicromambaUrls(
  platform: PhiPlatform,
  version: string = DEFAULT_MICROMAMBA_VERSION
): string[] {
  const subdir = condaSubdir(platform)
  return [
    `${PHI_ARTIFACTS_BASE_URL}/tools/micromamba/${version}/micromamba-${platform}.tar.bz2`,
    `https://micro.mamba.pm/api/micromamba/${subdir}/${version}`
  ]
}

export function cachedMicromambaPath(
  runtimeRoot: string,
  platform: PhiPlatform,
  version: string = DEFAULT_MICROMAMBA_VERSION
): string {
  return join(runtimeRoot, 'tools', 'micromamba', version, platform, 'micromamba')
}

async function defaultExtractTarBz2(archivePath: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true })
  await execFileAsync('tar', ['-xjf', archivePath, '-C', destDir])
}

async function downloadAndVerify(
  urls: readonly string[],
  expectedSha256: string,
  destPath: string,
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal
): Promise<void> {
  const normalizedExpected = expectedSha256.trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    throw new Error(`invalid micromamba sha256 digest: ${expectedSha256}`)
  }
  await mkdir(dirname(destPath), { recursive: true })
  const errors: string[] = []

  for (const url of urls) {
    const tmpPath = `${destPath}.tmp-${Date.now()}-${randomBytes(4).toString('hex')}`
    try {
      const response = await fetchFn(url, signal ? { signal } : undefined)
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }
      const hash = createHash('sha256')
      const out = createWriteStream(tmpPath)
      const bodyStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
      await new Promise<void>((resolve, reject) => {
        bodyStream.on('data', (chunk: Buffer) => hash.update(chunk))
        bodyStream.on('error', reject)
        out.on('error', reject)
        out.on('finish', resolve)
        bodyStream.pipe(out)
      })
      const actual = hash.digest('hex')
      if (actual !== normalizedExpected) {
        throw new Error(`sha256 mismatch: expected ${normalizedExpected}, got ${actual}`)
      }
      await rename(tmpPath, destPath)
      return
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      if (signal?.aborted) throw error
      errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`failed to download micromamba from all mirrors:\n${errors.join('\n')}`)
}

/**
 * Resolve or lazily download the `micromamba` binary for POSIX platforms.
 *
 * - Never downloads on `win32-x64` (Windows uses bundled `uv` and built-in `phi-r`).
 * - Primary source: `https://dl.omicsagent.cn/tools/micromamba/<ver>/...`
 * - Fallback source: `https://micro.mamba.pm/api/micromamba/<subdir>/<ver>`
 * - Both mirrors are verified against the same pinned SHA-256 digest.
 */
export async function ensureMicromambaPath(options: EnsureMicromambaOptions = {}): Promise<string> {
  const platform = options.platform ?? currentPlatform()
  if (platform === 'win32-x64') {
    throw new Error(
      'micromamba is not used on win32-x64 (Python environments use bundled uv; R environments use phi-r)'
    )
  }

  const version = options.artifact?.version ?? options.version ?? DEFAULT_MICROMAMBA_VERSION
  const runtimeRoot = options.runtimeRoot ?? getRuntimeRoot()
  const targetPath = cachedMicromambaPath(runtimeRoot, platform, version)

  if (existsSync(targetPath)) return targetPath

  if (options.allowBundled !== false) {
    try {
      const bundled = getMicromambaPath(platform)
      if (existsSync(bundled)) return bundled
    } catch {
      // Fall through to on-demand download when micromamba is not bundled.
    }
  }

  const dedupeKey = `${runtimeRoot}::${platform}::${version}`
  const existing = inflightMicromamba.get(dedupeKey)
  if (existing) return existing

  const task = (async () => {
    const urls = options.artifact?.urls ?? defaultMicromambaUrls(platform, version)
    const sha256 = options.artifact?.sha256 ?? PINNED_MICROMAMBA_SHA256[platform]?.[version] ?? ''
    if (!sha256.trim()) {
      throw new Error(
        `No pinned micromamba SHA-256 checksum is configured for ${platform}@${version}; provide artifact.sha256, upload to ${PHI_ARTIFACTS_BASE_URL}/tools/micromamba/${version}/, or configure an explicit micromamba binary path.`
      )
    }

    const fetchFn = options.fetchFn ?? globalThis.fetch
    const extract = options.extractTarBz2 ?? defaultExtractTarBz2
    const stagingDir = join(
      runtimeRoot,
      'tools',
      'micromamba',
      `.staging-${platform}-${Date.now()}-${randomBytes(4).toString('hex')}`
    )
    const archivePath = join(stagingDir, `micromamba-${platform}.tar.bz2`)
    const unpackDir = join(stagingDir, 'unpacked')
    let stagedBin: string | undefined

    try {
      await downloadAndVerify(urls, sha256, archivePath, fetchFn, options.signal)
      await extract(archivePath, unpackDir)
      const extractedBin = join(unpackDir, 'bin', 'micromamba')
      if (!existsSync(extractedBin)) {
        throw new Error(`extracted micromamba archive is missing bin/micromamba`)
      }
      await mkdir(dirname(targetPath), { recursive: true })
      stagedBin = `${targetPath}.tmp-${Date.now()}-${randomBytes(4).toString('hex')}`
      await copyFile(extractedBin, stagedBin)
      await chmod(stagedBin, 0o755)
      await rename(stagedBin, targetPath)
      stagedBin = undefined
      return targetPath
    } finally {
      if (stagedBin) await rm(stagedBin, { force: true }).catch(() => undefined)
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })().finally(() => {
    inflightMicromamba.delete(dedupeKey)
  })

  inflightMicromamba.set(dedupeKey, task)
  return task
}
