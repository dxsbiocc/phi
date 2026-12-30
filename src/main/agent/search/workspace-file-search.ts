import { readdirSync, statSync, type Dirent } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import type {
  WorkspaceFileSearchHit,
  WorkspaceFileSearchRequest,
  WorkspaceFileSearchResponse
} from '../../../shared/searchTypes'
import {
  computeHighlightRangesWithNormalized,
  computeNormalizedSearchCharMask,
  isAsciiAlnumShortTerm,
  normalizeSearchText,
  parseSearchQuery,
  scoreNormalizedFieldMatch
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
const MAX_SCAN_QUERY_MEMO = 64
const SCAN_CACHE_TTL_MS = 5000
const ROOT_STAT_BURST_TTL_MS = 25
const GRAM_RADIX = 40
const GRAM_BUCKETS = GRAM_RADIX * GRAM_RADIX
const EMPTY_POSTINGS = new Int32Array(0)
const SHARED_PATH_COLLATOR = new Intl.Collator(undefined)

interface ScannedWorkspaceFile {
  path: string
  relativePath: string
  name: string
  extension: string
  depth: number
  depthBonus: number
  nameNorm: string
  relNorm: string
  nameMask: number
  relMask: number
  /** Pre-sorted tie-break rank under `SHARED_PATH_COLLATOR.compare(a.relativePath, b.relativePath)`. */
  pathRank: number
}

interface CachedWorkspaceScan {
  rootMtimeMs: number
  scannedAt: number
  truncated: boolean
  files: ScannedWorkspaceFile[]
  /** Adjacent 2-gram postings over `nameNorm` + `relNorm` in `(depth ASC, pathRank ASC)` order. */
  substrPostings: Array<Int32Array | null>
  /** Union of adjacent 2-gram + ordered word-boundary initial pairs in `(depth ASC, pathRank ASC)` order. */
  broadPostings: Array<Int32Array | null>
  /** Adjacent 2-gram presence bitset for `nameNorm` (1 bit per bucket -> 50 Int32 words). */
  nameSubstrBits: Uint32Array
  /** Broad 2-gram + initial-pair presence bitset for `nameNorm`. */
  nameBroadBits: Uint32Array
  /** Snapshot-scoped LRU memo for pure `(phrases, terms, limit)` queries; discarded automatically on rescan. */
  queryHitsCache: Map<string, WorkspaceFileSearchHit[]>
}

interface GramAccumulator {
  readonly substrLists: Array<number[] | undefined>
  readonly broadLists: Array<number[] | undefined>
  readonly lastSubstrSeen: Int32Array
  readonly lastBroadSeen: Int32Array
  readonly nameSubstrBits: Uint32Array
  readonly nameBroadBits: Uint32Array
}

interface PreparedWorkspaceQueryPlan {
  readonly phrases: readonly string[]
  readonly terms: readonly string[]
  readonly termAllowInitial: readonly boolean[]
  readonly queryMask: number
  readonly candidatePostings: Int32Array | undefined
  readonly canMatchName: boolean
}

const workspaceScanCache = new Map<string, CachedWorkspaceScan>()
let lastStatMemo: { dirPath: string; mtimeMs: number | null; checkedAt: number } | null = null

export function clearWorkspaceFileSearchCache(): void {
  workspaceScanCache.clear()
  lastStatMemo = null
}

function statDirectoryMtimeMs(dirPath: string): number | null {
  if (!dirPath) return null
  const now = Date.now()
  if (
    lastStatMemo &&
    lastStatMemo.dirPath === dirPath &&
    now - lastStatMemo.checkedAt < ROOT_STAT_BURST_TTL_MS
  ) {
    return lastStatMemo.mtimeMs
  }
  let mtimeMs: number | null = null
  try {
    const stats = statSync(dirPath, { throwIfNoEntry: false })
    mtimeMs = stats && stats.isDirectory() ? stats.mtimeMs : null
  } catch {
    mtimeMs = null
  }
  lastStatMemo = { dirPath, mtimeMs, checkedAt: now }
  return mtimeMs
}

function readDirEntriesSafe(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function gramCharSlot(code: number): number {
  if (code >= 97 && code <= 122) return code - 97
  if (code >= 48 && code <= 57) return 26 + (code - 48)
  if (code === 95) return 36 // '_'
  if (code === 45) return 37 // '-'
  if (code === 46) return 38 // '.'
  if (code === 47) return 39 // '/'
  return -1
}

function isWordBoundaryCharCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 0x4e00 && code <= 0x9fff)
  )
}

function setGramBit(bits: Uint32Array, g: number): void {
  bits[g >>> 5]! |= 1 << (g & 31)
}

function hasGramBit(bits: Uint32Array, g: number): boolean {
  return (bits[g >>> 5]! & (1 << (g & 31))) !== 0
}

function recordPostingIfNew(
  lists: Array<number[] | undefined>,
  lastSeen: Int32Array,
  gram: number,
  fileIdx: number
): void {
  if (lastSeen[gram] === fileIdx) return
  lastSeen[gram] = fileIdx
  const list = lists[gram]
  if (list) list.push(fileIdx)
  else lists[gram] = [fileIdx]
}

function collectWordBoundaryInitials(text: string): number[] {
  const initials: number[] = []
  let atBoundary = true
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    const isWord = isWordBoundaryCharCode(code)
    if (atBoundary && isWord) {
      const slot = gramCharSlot(code)
      if (slot >= 0 && slot < 36) initials.push(slot)
      atBoundary = false
    } else {
      atBoundary = !isWord
    }
  }
  return initials
}

function indexNormalizedFieldGrams(
  text: string,
  fileIdx: number,
  acc: GramAccumulator,
  isNameField: boolean
): void {
  const len = text.length
  let prevSlot = len > 0 ? gramCharSlot(text.charCodeAt(0)) : -1
  for (let i = 1; i < len; i += 1) {
    const nextSlot = gramCharSlot(text.charCodeAt(i))
    if (prevSlot >= 0 && nextSlot >= 0) {
      const g = prevSlot * GRAM_RADIX + nextSlot
      if (isNameField) {
        setGramBit(acc.nameSubstrBits, g)
        setGramBit(acc.nameBroadBits, g)
      }
      recordPostingIfNew(acc.substrLists, acc.lastSubstrSeen, g, fileIdx)
      recordPostingIfNew(acc.broadLists, acc.lastBroadSeen, g, fileIdx)
    }
    prevSlot = nextSlot
  }

  const initials = collectWordBoundaryInitials(text)
  for (let a = 0; a < initials.length; a += 1) {
    const base = initials[a]! * GRAM_RADIX
    for (let b = a + 1; b < initials.length; b += 1) {
      const g = base + initials[b]!
      if (isNameField) setGramBit(acc.nameBroadBits, g)
      recordPostingIfNew(acc.broadLists, acc.lastBroadSeen, g, fileIdx)
    }
  }
}

function buildWorkspaceGramPostings(files: readonly ScannedWorkspaceFile[]): {
  substrPostings: Array<Int32Array | null>
  broadPostings: Array<Int32Array | null>
  nameSubstrBits: Uint32Array
  nameBroadBits: Uint32Array
} {
  const bitWords = (GRAM_BUCKETS + 31) >>> 5
  const acc: GramAccumulator = {
    substrLists: new Array<number[] | undefined>(GRAM_BUCKETS),
    broadLists: new Array<number[] | undefined>(GRAM_BUCKETS),
    lastSubstrSeen: new Int32Array(GRAM_BUCKETS).fill(-1),
    lastBroadSeen: new Int32Array(GRAM_BUCKETS).fill(-1),
    nameSubstrBits: new Uint32Array(bitWords),
    nameBroadBits: new Uint32Array(bitWords)
  }

  for (let fileIdx = 0; fileIdx < files.length; fileIdx += 1) {
    const file = files[fileIdx]!
    indexNormalizedFieldGrams(file.nameNorm, fileIdx, acc, true)
    indexNormalizedFieldGrams(file.relNorm, fileIdx, acc, false)
  }

  const substrPostings = new Array<Int32Array | null>(GRAM_BUCKETS).fill(null)
  const broadPostings = new Array<Int32Array | null>(GRAM_BUCKETS).fill(null)
  for (let g = 0; g < GRAM_BUCKETS; g += 1) {
    const sList = acc.substrLists[g]
    if (sList) substrPostings[g] = Int32Array.from(sList)
    const bList = acc.broadLists[g]
    if (bList) broadPostings[g] = Int32Array.from(bList)
  }
  return {
    substrPostings,
    broadPostings,
    nameSubstrBits: acc.nameSubstrBits,
    nameBroadBits: acc.nameBroadBits
  }
}

function buildScannedFileRecord(
  rootDir: string,
  fullPath: string,
  name: string,
  depth: number
): ScannedWorkspaceFile {
  const relativePath = relative(rootDir, fullPath).split(sep).join('/')
  const nameNorm = normalizeSearchText(name)
  const relNorm = normalizeSearchText(relativePath)
  const nameMask = computeNormalizedSearchCharMask(nameNorm)
  const relMask = nameMask | computeNormalizedSearchCharMask(relNorm)
  return {
    path: fullPath,
    relativePath,
    name,
    extension: extname(name).toLowerCase(),
    depth,
    depthBonus: Math.max(0, 0.5 - depth * 0.08),
    nameNorm,
    relNorm,
    nameMask,
    relMask,
    pathRank: 0
  }
}

function collectWorkspaceFilesBfs(rootDir: string): {
  files: ScannedWorkspaceFile[]
  truncated: boolean
} {
  const files: ScannedWorkspaceFile[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  let head = 0
  let scanned = 0
  let truncated = false

  while (head < queue.length && !truncated) {
    const current = queue[head++]!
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
      } else if (entry.isFile()) {
        files.push(buildScannedFileRecord(rootDir, fullPath, entry.name, current.depth))
      }
    }
  }
  return { files, truncated }
}

function scanWorkspaceDirectory(rootDir: string, rootMtimeMs: number): CachedWorkspaceScan {
  const { files, truncated } = collectWorkspaceFilesBfs(rootDir)
  const pathOrder = Array.from({ length: files.length }, (_, idx) => idx)
  pathOrder.sort((a, b) =>
    SHARED_PATH_COLLATOR.compare(files[a]!.relativePath, files[b]!.relativePath)
  )
  for (let rank = 0; rank < pathOrder.length; rank += 1) {
    files[pathOrder[rank]!]!.pathRank = rank
  }
  files.sort((a, b) => a.depth - b.depth || a.pathRank - b.pathRank)
  const { substrPostings, broadPostings, nameSubstrBits, nameBroadBits } =
    buildWorkspaceGramPostings(files)
  return {
    rootMtimeMs,
    scannedAt: Date.now(),
    truncated,
    files,
    substrPostings,
    broadPostings,
    nameSubstrBits,
    nameBroadBits,
    queryHitsCache: new Map()
  }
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

function inspectTokenPostings(
  token: string,
  postingsTable: ReadonlyArray<Int32Array | null>,
  nameBits: Uint32Array,
  currentBest: Int32Array | undefined
): { best: Int32Array | undefined; namePossible: boolean } {
  let best = currentBest
  let namePossible = true
  const len = token.length
  if (len < 2) return { best, namePossible }
  let prevSlot = gramCharSlot(token.charCodeAt(0))
  for (let i = 1; i < len; i += 1) {
    const nextSlot = gramCharSlot(token.charCodeAt(i))
    if (prevSlot >= 0 && nextSlot >= 0) {
      const g = prevSlot * GRAM_RADIX + nextSlot
      const bucket = postingsTable[g]
      if (!bucket || bucket.length === 0) return { best: EMPTY_POSTINGS, namePossible: false }
      if (namePossible && !hasGramBit(nameBits, g)) namePossible = false
      if (best === undefined || bucket.length < best.length) best = bucket
    }
    prevSlot = nextSlot
  }
  return { best, namePossible }
}

function isBetterHit(scoreA: number, rankA: number, scoreB: number, rankB: number): boolean {
  return scoreA !== scoreB ? scoreA > scoreB : rankA < rankB
}

function prepareWorkspaceQueryPlan(
  scan: CachedWorkspaceScan,
  phrases: readonly string[],
  terms: readonly string[]
): PreparedWorkspaceQueryPlan | null {
  let queryMask = 0
  let candidatePostings: Int32Array | undefined
  let canMatchName = true

  for (let i = 0; i < phrases.length; i += 1) {
    const phrase = phrases[i]!
    queryMask |= computeNormalizedSearchCharMask(phrase)
    const inspected = inspectTokenPostings(
      phrase,
      scan.substrPostings,
      scan.nameSubstrBits,
      candidatePostings
    )
    if (inspected.best === EMPTY_POSTINGS) return null
    candidatePostings = inspected.best
    if (!inspected.namePossible) canMatchName = false
  }

  const termAllowInitial = new Array<boolean>(terms.length)
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]!
    queryMask |= computeNormalizedSearchCharMask(term)
    const allowInitial = isAsciiAlnumShortTerm(term)
    termAllowInitial[i] = allowInitial
    const inspected = inspectTokenPostings(
      term,
      allowInitial ? scan.broadPostings : scan.substrPostings,
      allowInitial ? scan.nameBroadBits : scan.nameSubstrBits,
      candidatePostings
    )
    if (inspected.best === EMPTY_POSTINGS) return null
    candidatePostings = inspected.best
    if (!inspected.namePossible) canMatchName = false
  }

  return { phrases, terms, termAllowInitial, queryMask, candidatePostings, canMatchName }
}

function insertTopHit(
  topFiles: ScannedWorkspaceFile[],
  topScores: number[],
  file: ScannedWorkspaceFile,
  score: number,
  limit: number
): void {
  const count = topFiles.length
  if (
    count === limit &&
    !isBetterHit(score, file.pathRank, topScores[count - 1]!, topFiles[count - 1]!.pathRank)
  ) {
    return
  }
  let pos = count < limit ? count : limit - 1
  if (count < limit) {
    topFiles.push(file)
    topScores.push(score)
  }
  while (
    pos > 0 &&
    isBetterHit(score, file.pathRank, topScores[pos - 1]!, topFiles[pos - 1]!.pathRank)
  ) {
    topFiles[pos] = topFiles[pos - 1]!
    topScores[pos] = topScores[pos - 1]!
    pos -= 1
  }
  topFiles[pos] = file
  topScores[pos] = score
}

function rankWorkspaceCandidates(
  files: readonly ScannedWorkspaceFile[],
  plan: PreparedWorkspaceQueryPlan,
  limit: number
): WorkspaceFileSearchHit[] {
  const { phrases, terms, termAllowInitial, queryMask, candidatePostings, canMatchName } = plan
  const maxRawScore = (phrases.length * 3.0 + terms.length * 2.5) * (canMatchName ? 3.0 : 1.5)
  const topFiles: ScannedWorkspaceFile[] = []
  const topScores: number[] = []
  const candidateCount = candidatePostings ? candidatePostings.length : files.length

  for (let k = 0; k < candidateCount; k += 1) {
    const file = files[candidatePostings ? candidatePostings[k]! : k]!
    if (
      topFiles.length === limit &&
      !isBetterHit(
        maxRawScore + file.depthBonus,
        file.pathRank,
        topScores[limit - 1]!,
        topFiles[limit - 1]!.pathRank
      )
    ) {
      break
    }
    if ((file.relMask & queryMask) !== queryMask) continue

    const nameRaw =
      canMatchName && (file.nameMask & queryMask) === queryMask
        ? scoreNormalizedFieldMatch(file.nameNorm, phrases, terms, termAllowInitial) * 3.0
        : 0
    const relRaw = scoreNormalizedFieldMatch(file.relNorm, phrases, terms, termAllowInitial) * 1.5
    const rawMax = nameRaw >= relRaw ? nameRaw : relRaw
    if (rawMax > 0) {
      insertTopHit(topFiles, topScores, file, rawMax + file.depthBonus, limit)
    }
  }

  const hits: WorkspaceFileSearchHit[] = new Array(topFiles.length)
  for (let i = 0; i < topFiles.length; i += 1) {
    const file = topFiles[i]!
    hits[i] = {
      path: file.path,
      relativePath: file.relativePath,
      name: file.name,
      nameHighlights: computeHighlightRangesWithNormalized(
        file.name,
        file.nameNorm,
        terms,
        phrases
      ),
      relativePathHighlights: computeHighlightRangesWithNormalized(
        file.relativePath,
        file.relNorm,
        terms,
        phrases
      ),
      extension: file.extension,
      score: topScores[i]!
    }
  }
  return hits
}

function buildEmptyQueryWorkspaceHits(
  scan: CachedWorkspaceScan,
  limit: number
): WorkspaceFileSearchHit[] {
  const emptyKey = `\0empty\0${limit}`
  const cachedEmpty = scan.queryHitsCache.get(emptyKey)
  if (cachedEmpty) return cachedEmpty
  const hits: WorkspaceFileSearchHit[] = scan.files.slice(0, limit).map((file) => ({
    path: file.path,
    relativePath: file.relativePath,
    name: file.name,
    nameHighlights: [],
    relativePathHighlights: [],
    extension: file.extension,
    score: Math.max(0.1, 2.0 - file.depth * 0.2)
  }))
  scan.queryHitsCache.set(emptyKey, hits)
  return hits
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
    return {
      requestId,
      hits: buildEmptyQueryWorkspaceHits(scan, limit),
      truncated: scan.truncated
    }
  }

  const { phrases, terms } = parsed
  const queryCacheKey =
    phrases.length === 0 && terms.length === 1
      ? `t:${terms[0]!}\0${limit}`
      : `p:${phrases.join('\x1f')}\0t:${terms.join('\x1f')}\0${limit}`
  const memoHits = scan.queryHitsCache.get(queryCacheKey)
  if (memoHits) {
    return { requestId, hits: memoHits, truncated: scan.truncated }
  }

  const plan = prepareWorkspaceQueryPlan(scan, phrases, terms)
  const hits = plan ? rankWorkspaceCandidates(scan.files, plan, limit) : []
  if (scan.queryHitsCache.size >= MAX_SCAN_QUERY_MEMO) {
    const oldest = scan.queryHitsCache.keys().next().value
    if (oldest !== undefined) scan.queryHitsCache.delete(oldest)
  }
  scan.queryHitsCache.set(queryCacheKey, hits)
  return { requestId, hits, truncated: scan.truncated }
}
