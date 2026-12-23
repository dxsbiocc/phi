import { existsSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import type {
  WorkspaceFileSearchHit,
  WorkspaceFileSearchRequest,
  WorkspaceFileSearchResponse
} from '../../../shared/searchTypes'
import {
  computeHighlightRanges,
  parseSearchQuery,
  scoreFieldMatch,
  type ParsedSearchQuery
} from './query-parser'

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.next',
  'dist',
  'out',
  'build',
  '.cache',
  '.DS_Store'
])

const MAX_SCAN_ENTRIES = 2500
const MAX_DEPTH = 6
const DEFAULT_LIMIT = 20
const MAX_CACHED_ROOTS = 8
const SCAN_CACHE_TTL_MS = 5000

interface ScannedWorkspaceFile {
  path: string
  relativePath: string
  name: string
  extension: string
  depth: number
}

interface CachedWorkspaceScan {
  rootMtimeMs: number
  scannedAt: number
  truncated: boolean
  files: ScannedWorkspaceFile[]
}

const workspaceScanCache = new Map<string, CachedWorkspaceScan>()

function statDirectoryMtimeMs(dirPath: string): number | null {
  if (!dirPath || !existsSync(dirPath)) return null
  try {
    const stats = statSync(dirPath)
    return stats.isDirectory() ? stats.mtimeMs : null
  } catch {
    return null
  }
}

function readDirEntriesSafe(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function scanWorkspaceDirectory(rootDir: string, rootMtimeMs: number): CachedWorkspaceScan {
  const files: ScannedWorkspaceFile[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  let head = 0
  let scanned = 0
  let truncated = false

  while (head < queue.length && !truncated) {
    const current = queue[head++]
    for (const entry of readDirEntriesSafe(current.dir)) {
      if (scanned >= MAX_SCAN_ENTRIES) {
        truncated = true
        break
      }
      if (IGNORED_DIRS.has(entry.name)) continue

      const fullPath = join(current.dir, entry.name)
      scanned += 1

      if (entry.isDirectory()) {
        if (current.depth < MAX_DEPTH && !entry.name.startsWith('.')) {
          queue.push({ dir: fullPath, depth: current.depth + 1 })
        }
        continue
      }
      if (!entry.isFile()) continue

      files.push({
        path: fullPath,
        relativePath: relative(rootDir, fullPath).split(sep).join('/'),
        name: entry.name,
        extension: extname(entry.name).toLowerCase(),
        depth: current.depth
      })
    }
  }

  files.sort((a, b) => a.depth - b.depth || a.relativePath.localeCompare(b.relativePath))
  return { rootMtimeMs, scannedAt: Date.now(), truncated, files }
}

function getWorkspaceScan(rootDir: string, rootMtimeMs: number): CachedWorkspaceScan {
  const now = Date.now()
  const cached = workspaceScanCache.get(rootDir)
  if (cached && cached.rootMtimeMs === rootMtimeMs && now - cached.scannedAt < SCAN_CACHE_TTL_MS) {
    workspaceScanCache.delete(rootDir)
    workspaceScanCache.set(rootDir, cached)
    return cached
  }

  const fresh = scanWorkspaceDirectory(rootDir, rootMtimeMs)
  workspaceScanCache.delete(rootDir)
  workspaceScanCache.set(rootDir, fresh)
  if (workspaceScanCache.size > MAX_CACHED_ROOTS) {
    const oldestKey = workspaceScanCache.keys().next().value
    if (oldestKey !== undefined) workspaceScanCache.delete(oldestKey)
  }
  return fresh
}

function scoreFileEntry(file: ScannedWorkspaceFile, parsed: ParsedSearchQuery): number {
  const score = Math.max(
    scoreFieldMatch(file.name, parsed) * 3.0,
    scoreFieldMatch(file.relativePath, parsed) * 1.5
  )
  return score > 0 ? score + Math.max(0, 0.5 - file.depth * 0.08) : 0
}

export function searchWorkspaceFiles(
  request: WorkspaceFileSearchRequest
): WorkspaceFileSearchResponse {
  const requestId = typeof request.requestId === 'number' ? request.requestId : 0
  const rootDir = request.workingDirectory?.trim() ?? ''
  const limit = Math.max(1, Math.min(request.limit ?? DEFAULT_LIMIT, 50))
  const rootMtimeMs = statDirectoryMtimeMs(rootDir)

  if (rootMtimeMs === null) {
    return { requestId, hits: [], truncated: false }
  }

  const scan = getWorkspaceScan(rootDir, rootMtimeMs)
  const parsed = parseSearchQuery(request.query ?? '')

  if (!parsed.hasContentCriteria) {
    const hits: WorkspaceFileSearchHit[] = scan.files.slice(0, limit).map((file) => ({
      path: file.path,
      relativePath: file.relativePath,
      name: file.name,
      nameHighlights: [],
      relativePathHighlights: [],
      extension: file.extension,
      score: Math.max(0.1, 2.0 - file.depth * 0.2)
    }))
    return { requestId, hits, truncated: scan.truncated }
  }

  const scored: Array<{ file: ScannedWorkspaceFile; score: number }> = []
  for (let i = 0; i < scan.files.length; i += 1) {
    const file = scan.files[i]
    const score = scoreFileEntry(file, parsed)
    if (score > 0) scored.push({ file, score })
  }

  scored.sort((a, b) => b.score - a.score || a.file.relativePath.localeCompare(b.file.relativePath))
  const top = scored.slice(0, limit)
  const hits: WorkspaceFileSearchHit[] = top.map(({ file, score }) => ({
    path: file.path,
    relativePath: file.relativePath,
    name: file.name,
    nameHighlights: computeHighlightRanges(file.name, parsed.terms, parsed.phrases),
    relativePathHighlights: computeHighlightRanges(file.relativePath, parsed.terms, parsed.phrases),
    extension: file.extension,
    score
  }))
  return { requestId, hits, truncated: scan.truncated }
}
