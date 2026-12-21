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

function isValidDirectory(dirPath: string): boolean {
  if (!dirPath || !existsSync(dirPath)) return false
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function readDirEntriesSafe(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function buildFileHit(
  fullPath: string,
  rootDir: string,
  name: string,
  depth: number,
  parsed: ParsedSearchQuery
): WorkspaceFileSearchHit | null {
  const relPath = relative(rootDir, fullPath).split(sep).join('/')
  if (!parsed.hasContentCriteria) {
    return {
      path: fullPath,
      relativePath: relPath,
      name,
      nameHighlights: [],
      relativePathHighlights: [],
      extension: extname(name).toLowerCase(),
      score: Math.max(0.1, 2.0 - depth * 0.2)
    }
  }

  const score = Math.max(
    scoreFieldMatch(name, parsed) * 3.0,
    scoreFieldMatch(relPath, parsed) * 1.5
  )
  if (score <= 0) return null

  return {
    path: fullPath,
    relativePath: relPath,
    name,
    nameHighlights: computeHighlightRanges(name, parsed.terms, parsed.phrases),
    relativePathHighlights: computeHighlightRanges(relPath, parsed.terms, parsed.phrases),
    extension: extname(name).toLowerCase(),
    score: score + Math.max(0, 0.5 - depth * 0.08)
  }
}

export function searchWorkspaceFiles(
  request: WorkspaceFileSearchRequest
): WorkspaceFileSearchResponse {
  const requestId = typeof request.requestId === 'number' ? request.requestId : 0
  const rootDir = request.workingDirectory?.trim() ?? ''
  const limit = Math.max(1, Math.min(request.limit ?? DEFAULT_LIMIT, 50))

  if (!isValidDirectory(rootDir)) {
    return { requestId, hits: [], truncated: false }
  }

  const parsed = parseSearchQuery(request.query ?? '')
  const hits: WorkspaceFileSearchHit[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  let scanned = 0
  let truncated = false

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!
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

      const hit = buildFileHit(fullPath, rootDir, entry.name, current.depth, parsed)
      if (hit) hits.push(hit)
    }
  }

  hits.sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath))
  return { requestId, hits: hits.slice(0, limit), truncated }
}
