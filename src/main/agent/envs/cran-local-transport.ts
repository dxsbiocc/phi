import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { CranFallbackTransport } from './cran-source-fallback'
import { CRAN_CONTRIB_URL } from './source-packages'

const FETCH_TIMEOUT_MS = 180_000

/**
 * Local-build transport: fetch the CRAN index and archives from this machine and seed
 * `<root>/sources/<sha256>`, the cache the local source installer verifies against.
 */
export function localCranFallbackTransport(
  root: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch
): CranFallbackTransport {
  const get = async (url: string, signal: AbortSignal): Promise<Response> => {
    const response = await fetchImpl(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
    })
    if (!response.ok)
      throw new Error(`CRAN source fallback: ${url} returned HTTP ${response.status}`)
    return response
  }
  return {
    queryIndex: async (_lowerNames, signal) =>
      (await get(`${CRAN_CONTRIB_URL}/PACKAGES`, signal)).text(),
    fetchArchiveSha256: async (urls, signal) => {
      let lastError: unknown
      for (const url of urls) {
        try {
          const bytes = Buffer.from(await (await get(url, signal)).arrayBuffer())
          if (bytes.length === 0) throw new Error(`CRAN source fallback: ${url} was empty`)
          const sha256 = createHash('sha256').update(bytes).digest('hex')
          const sourcesDir = join(root, 'sources')
          mkdirSync(sourcesDir, { recursive: true })
          const staged = join(sourcesDir, `.resolve.${randomBytes(6).toString('hex')}`)
          try {
            writeFileSync(staged, bytes)
            renameSync(staged, join(sourcesDir, sha256))
          } finally {
            rmSync(staged, { force: true })
          }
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
