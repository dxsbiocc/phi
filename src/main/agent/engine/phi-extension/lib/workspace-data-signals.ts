import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { nowHighResMs } from './capability-diagnostics'

const SKIPPED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.phi',
  '.nextflow',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'work',
  'dist',
  'out',
  'build',
  'tmp'
])

const COMPOUND_GZ_EXTENSIONS = [
  'fastq.gz',
  'fq.gz',
  'vcf.gz',
  'bcf.gz',
  'bed.gz',
  'gtf.gz',
  'gff.gz',
  'gff3.gz',
  'mtx.gz',
  'fasta.gz',
  'fa.gz',
  'fna.gz',
  'tsv.gz',
  'csv.gz'
] as const

const SINGLE_DATA_EXTENSIONS = new Set([
  'h5ad',
  'loom',
  'rds',
  'rdata',
  'fastq',
  'fq',
  'bam',
  'cram',
  'sam',
  'vcf',
  'bcf',
  'mzml',
  'mzxml',
  'mgf',
  'bed',
  'gtf',
  'gff',
  'gff3',
  'mtx',
  'fasta',
  'fa',
  'fna',
  'parquet',
  'h5',
  'hdf5',
  'csv',
  'tsv'
])

const WORKSPACE_FAST_STAT_SKIP_MS = 250
const WORKSPACE_SCAN_TTL_MS = 3_000
const MAX_WORKSPACE_SCAN_CACHE = 32

interface CachedWorkspaceScan {
  readonly fastExpiresAt: number
  readonly expiresAt: number
  readonly rootMtimeMs: number
  readonly extensions: readonly string[]
}

const workspaceScanCache = new Map<string, CachedWorkspaceScan>()

export function clearWorkspaceFileExtensionsCache(): void {
  workspaceScanCache.clear()
}

function readRootMtimeMs(rootDir: string): number | null {
  try {
    return statSync(rootDir).mtimeMs
  } catch {
    return null
  }
}

function extractKnownDataExtension(fileName: string): string | undefined {
  const lastDot = fileName.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === fileName.length - 1) return undefined
  const lower = fileName.toLowerCase()
  const ext = lower.slice(lastDot + 1)
  if (ext === 'gz') {
    for (let i = 0; i < COMPOUND_GZ_EXTENSIONS.length; i += 1) {
      const compound = COMPOUND_GZ_EXTENSIONS[i]!
      if (lower.endsWith(`.${compound}`)) return compound
    }
    return undefined
  }
  return SINGLE_DATA_EXTENSIONS.has(ext) ? ext : undefined
}

/**
 * Performs a fast, bounded shallow scan (depth <= 3, max 64 directories) of a workspace directory
 * to collect known bioinformatics/data file extensions as weak discovery signals.
 * Combines a 250ms intra-turn zero-syscall fast window with a 3s mtime-validated TTL cache to
 * eliminate redundant synchronous directory walks across back-to-back hooks.
 */
function collectWorkspaceExtensionsWalk(
  rootDir: string,
  maxDepth: number,
  maxEntriesPerDir: number,
  maxDirs: number
): string[] {
  const found = new Set<string>()
  let visitedDirs = 0
  const visit = (dir: string, depth: number): void => {
    if (visitedDirs >= maxDirs) return
    visitedDirs += 1
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const limit = Math.min(entries.length, maxEntriesPerDir)
    for (let i = 0; i < limit; i += 1) {
      const entry = entries[i]
      if (!entry || entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue
      if (entry.isDirectory()) {
        if (depth < maxDepth) visit(join(dir, entry.name), depth + 1)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const ext = extractKnownDataExtension(entry.name)
        if (ext) found.add(ext)
      }
    }
  }
  visit(rootDir, 0)
  return [...found].sort((a, b) => a.localeCompare(b, 'en'))
}

function buildWorkspaceScanCacheKey(
  rootDir: string,
  maxDepth: number,
  maxEntriesPerDir: number,
  maxDirs: number
): string {
  return maxDepth === 3 && maxEntriesPerDir === 120 && maxDirs === 64
    ? rootDir
    : `${rootDir}\0${maxDepth}:${maxEntriesPerDir}:${maxDirs}`
}

function storeWorkspaceScanCache(
  cacheKey: string,
  rootMtimeMs: number,
  extensions: readonly string[]
): void {
  if (workspaceScanCache.size >= MAX_WORKSPACE_SCAN_CACHE && !workspaceScanCache.has(cacheKey)) {
    const oldest = workspaceScanCache.keys().next().value
    if (oldest !== undefined) workspaceScanCache.delete(oldest)
  }
  const doneMono = nowHighResMs()
  workspaceScanCache.set(cacheKey, {
    fastExpiresAt: doneMono + WORKSPACE_FAST_STAT_SKIP_MS,
    expiresAt: doneMono + WORKSPACE_SCAN_TTL_MS,
    rootMtimeMs,
    extensions
  })
}

export function scanWorkspaceFileExtensions(
  rootDir: string,
  options?: {
    readonly maxDepth?: number
    readonly maxEntriesPerDir?: number
    readonly maxDirs?: number
  }
): string[] {
  if (!rootDir || typeof rootDir !== 'string') return []
  const maxDepth = options?.maxDepth ?? 3
  const maxEntriesPerDir = options?.maxEntriesPerDir ?? 120
  const maxDirs = options?.maxDirs ?? 64
  const cacheKey = buildWorkspaceScanCacheKey(rootDir, maxDepth, maxEntriesPerDir, maxDirs)

  const monoNow = nowHighResMs()
  const cached = workspaceScanCache.get(cacheKey)
  if (cached && monoNow < cached.fastExpiresAt) return cached.extensions.slice()

  const rootMtimeMs = readRootMtimeMs(rootDir)
  if (rootMtimeMs === null) {
    workspaceScanCache.delete(cacheKey)
    return []
  }
  if (cached && monoNow < cached.expiresAt && cached.rootMtimeMs === rootMtimeMs) {
    workspaceScanCache.set(cacheKey, {
      ...cached,
      fastExpiresAt: monoNow + WORKSPACE_FAST_STAT_SKIP_MS
    })
    return cached.extensions.slice()
  }

  const sorted = collectWorkspaceExtensionsWalk(rootDir, maxDepth, maxEntriesPerDir, maxDirs)
  storeWorkspaceScanCache(cacheKey, rootMtimeMs, sorted)
  return sorted.slice()
}
