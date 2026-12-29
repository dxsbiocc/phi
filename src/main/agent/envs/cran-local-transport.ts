import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { CranFallbackTransport } from './cran-source-fallback'
import {
  buildCranPackagesStanzaIndex,
  extractCranPackagesStanzas,
  type CranPackagesStanzaSliceIndex
} from './r-cran-closure'
import { CRAN_CONTRIB_URL } from './source-packages'

const FETCH_TIMEOUT_MS = 180_000
/** Same freshness window as the remote transport's `find -mtime +0` check. */
const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_CACHED_STANZA_INDICES = 4

interface CachedCranStanzaFile {
  readonly ino: bigint
  readonly mtimeNs: bigint
  readonly size: bigint
  readonly mtimeMs: number
  readonly stanzaIndex: CranPackagesStanzaSliceIndex
}

const cachedStanzaFiles = new Map<string, CachedCranStanzaFile>()

function rememberCachedStanzaFile(path: string, entry: CachedCranStanzaFile): void {
  cachedStanzaFiles.delete(path)
  if (cachedStanzaFiles.size >= MAX_CACHED_STANZA_INDICES) {
    const oldest = cachedStanzaFiles.keys().next().value
    if (oldest !== undefined) cachedStanzaFiles.delete(oldest)
  }
  cachedStanzaFiles.set(path, entry)
}

function readOrIndexCachedPackages(path: string): CachedCranStanzaFile | undefined {
  try {
    const st = statSync(path, { bigint: true })
    const hit = cachedStanzaFiles.get(path)
    if (hit && hit.ino === st.ino && hit.mtimeNs === st.mtimeNs && hit.size === st.size) {
      return hit
    }
    const text = readFileSync(path, 'utf8')
    if (!isValidCranPackagesText(text)) return undefined
    const entry: CachedCranStanzaFile = {
      ino: st.ino,
      mtimeNs: st.mtimeNs,
      size: st.size,
      mtimeMs: Number(st.mtimeMs),
      stanzaIndex: buildCranPackagesStanzaIndex(text)
    }
    rememberCachedStanzaFile(path, entry)
    return entry
  } catch {
    return undefined
  }
}

function writeAndIndexCachedPackages(path: string, text: string): CachedCranStanzaFile {
  atomicWrite(path, Buffer.from(text, 'utf8'))
  const stanzaIndex = buildCranPackagesStanzaIndex(text)
  try {
    const st = statSync(path, { bigint: true })
    const entry: CachedCranStanzaFile = {
      ino: st.ino,
      mtimeNs: st.mtimeNs,
      size: st.size,
      mtimeMs: Number(st.mtimeMs),
      stanzaIndex
    }
    rememberCachedStanzaFile(path, entry)
    return entry
  } catch {
    return {
      ino: 0n,
      mtimeNs: 0n,
      size: BigInt(Buffer.byteLength(text, 'utf8')),
      mtimeMs: Date.now(),
      stanzaIndex
    }
  }
}

/**
 * Local-build transport: fetch the CRAN index and archives from this machine and seed
 * `<root>/sources/<sha256>`, the cache the local source installer verifies against.
 * The `PACKAGES` index is cached on disk in `<root>/cache/cran` and indexed in memory
 * by `(ino, mtimeNs, size)` so `queryIndex` extracts only the requested stanzas in O(k)
 * time instead of reading and parsing all ~21,000 CRAN packages on every query.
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
    queryIndex: async (lowerNames, signal, options) => {
      const cached = readOrIndexCachedPackages(indexPath)
      if (!options?.refresh && cached && now() - cached.mtimeMs <= INDEX_MAX_AGE_MS) {
        return extractCranPackagesStanzas(cached.stanzaIndex, lowerNames)
      }
      try {
        const text = await (await get(`${CRAN_CONTRIB_URL}/PACKAGES`, signal)).text()
        if (!isValidCranPackagesText(text)) {
          throw new Error(
            `CRAN source fallback: ${CRAN_CONTRIB_URL}/PACKAGES did not return a valid Debian control index`
          )
        }
        const fresh = writeAndIndexCachedPackages(indexPath, text)
        return extractCranPackagesStanzas(fresh.stanzaIndex, lowerNames)
      } catch (error) {
        if (signal.aborted || options?.refresh || !cached) throw error
        return extractCranPackagesStanzas(cached.stanzaIndex, lowerNames)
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
