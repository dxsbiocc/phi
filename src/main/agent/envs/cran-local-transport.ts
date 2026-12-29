import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { CranFallbackTransport } from './cran-source-fallback'
import { CRAN_CONTRIB_URL } from './source-packages'

const FETCH_TIMEOUT_MS = 180_000
/** Same freshness window as the remote transport's `find -mtime +0` check. */
const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * Local-build transport: fetch the CRAN index and archives from this machine and seed
 * `<root>/sources/<sha256>`, the cache the local source installer verifies against.
 * The `PACKAGES` index is cached in `<root>/cache/cran` like the remote transport.
 */
export function localCranFallbackTransport(
  root: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  now: () => number = Date.now
): CranFallbackTransport {
  const get = async (url: string, signal: AbortSignal): Promise<Response> => {
    const response = await fetchImpl(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
    })
    if (!response.ok)
      throw new Error(`CRAN source fallback: ${url} returned HTTP ${response.status}`)
    return response
  }
  const indexPath = join(root, 'cache', 'cran', 'PACKAGES')
  return {
    queryIndex: async (_lowerNames, signal, options) => {
      const cached = readCachedIndex(indexPath)
      if (!options?.refresh && cached && now() - cached.mtimeMs <= INDEX_MAX_AGE_MS) {
        return cached.text
      }
      try {
        const text = await (await get(`${CRAN_CONTRIB_URL}/PACKAGES`, signal)).text()
        if (!isValidCranPackagesText(text)) {
          throw new Error(
            `CRAN source fallback: ${CRAN_CONTRIB_URL}/PACKAGES did not return a valid Debian control index`
          )
        }
        atomicWrite(indexPath, Buffer.from(text, 'utf8'))
        return text
      } catch (error) {
        if (signal.aborted || options?.refresh || !cached) throw error
        return cached.text
      }
    },
    fetchArchiveSha256: async (urls, signal) => {
      let lastError: unknown
      for (const url of urls) {
        try {
          const bytes = Buffer.from(await (await get(url, signal)).arrayBuffer())
          if (bytes.length === 0) throw new Error(`CRAN source fallback: ${url} was empty`)
          const sha256 = createHash('sha256').update(bytes).digest('hex')
          atomicWrite(join(root, 'sources', sha256), bytes)
          return sha256
        } catch (error) {
          if (signal.aborted) throw error
          lastError = error
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error('CRAN source fallback: failed to download the source archive')
    }
  }
}

function isValidCranPackagesText(text: string): boolean {
  return /^Package:\s*\S+/m.test(text)
}

function readCachedIndex(path: string): { text: string; mtimeMs: number } | undefined {
  try {
    const mtimeMs = statSync(path).mtimeMs
    const text = readFileSync(path, 'utf8')
    return isValidCranPackagesText(text) ? { text, mtimeMs } : undefined
  } catch {
    return undefined
  }
}

function atomicWrite(target: string, bytes: Buffer): void {
  const directory = dirname(target)
  mkdirSync(directory, { recursive: true })
  const staged = join(directory, `.resolve.${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(staged, bytes)
    renameSync(staged, target)
  } finally {
    rmSync(staged, { force: true })
  }
}
