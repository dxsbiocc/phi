import type { HighlightRange } from '../../../../../shared/searchTypes'
import type { Project } from '../../../types'

export interface MatchedProject {
  project: Project
  nameHighlights: HighlightRange[]
  score: number
}

interface CompiledProjectEntry {
  project: Project
  rawName: string
  index: number
  normalized: string
  normToOrigStart: Int32Array | null
  normToOrigEnd: Int32Array | null
  initials: string
  initialPositions: Int32Array
  asciiMask: number
}

interface CompiledProjectIndex {
  entries: CompiledProjectEntry[]
  charPostings: Map<number, Int32Array> | null
}

interface ParsedTerm {
  value: string
  canMatchInitials: boolean
}

interface ParsedProjectQuery {
  terms: ParsedTerm[]
  phrases: string[]
  hasRoleFilter: boolean
  asciiMask: number
}

const INVERTED_INDEX_MIN_PROJECTS = 32
const compiledIndexCache = new WeakMap<readonly Project[], CompiledProjectIndex>()

function asciiBitForCode(code: number): number {
  if (code >= 97 && code <= 122) return 1 << (code - 97)
  if (code >= 48 && code <= 57) return 1 << (26 + ((code - 48) % 6))
  return 0
}

function computeAsciiMask(normalized: string): number {
  let mask = 0
  for (let i = 0; i < normalized.length; i += 1) {
    mask |= asciiBitForCode(normalized.charCodeAt(i))
  }
  return mask
}

function isPrintableAsciiOnly(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code > 126) return false
  }
  return true
}

function isControlCharCode(code: number): boolean {
  return (
    (code >= 0 && code <= 8) ||
    code === 11 ||
    code === 12 ||
    (code >= 14 && code <= 31) ||
    code === 127
  )
}

function stripControlChars(value: string): string {
  if (isPrintableAsciiOnly(value)) return value
  let hasControl = false
  for (let i = 0; i < value.length; i += 1) {
    if (isControlCharCode(value.charCodeAt(i))) {
      hasControl = true
      break
    }
  }
  if (!hasControl) return value
  const chars = new Array<string>(value.length)
  for (let i = 0; i < value.length; i += 1) {
    chars[i] = isControlCharCode(value.charCodeAt(i)) ? ' ' : value[i]
  }
  return chars.join('')
}

function normalizeText(value: string): string {
  if (isPrintableAsciiOnly(value)) return value.toLowerCase()
  return stripControlChars(value).normalize('NFKC').toLocaleLowerCase()
}

function isWordCharCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 0x4e00 && code <= 0x9fff)
  )
}

function isAsciiAlnumString(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (!((code >= 97 && code <= 122) || (code >= 48 && code <= 57))) return false
  }
  return value.length > 0
}

function isSeparatorCode(code: number): boolean {
  return (
    code === 32 ||
    code === 45 ||
    code === 95 ||
    code === 46 ||
    code === 47 ||
    code === 58 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 160
  )
}

function extractInitials(normalized: string): { initials: string; positions: Int32Array } {
  let initials = ''
  const positions: number[] = []
  let atBoundary = true

  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i)
    const isWord = isWordCharCode(code)
    if (atBoundary && isWord) {
      initials += normalized[i]
      positions.push(i)
      atBoundary = false
      continue
    }
    atBoundary = !isWord
  }

  return { initials, positions: Int32Array.from(positions) }
}

function compileProjectEntry(project: Project, index: number): CompiledProjectEntry {
  const rawName = project.name ?? ''
  if (!rawName) {
    return {
      project,
      rawName,
      index,
      normalized: '',
      normToOrigStart: null,
      normToOrigEnd: null,
      initials: '',
      initialPositions: new Int32Array(0),
      asciiMask: 0
    }
  }

  if (isPrintableAsciiOnly(rawName)) {
    const normalized = rawName.toLowerCase()
    const { initials, positions } = extractInitials(normalized)
    return {
      project,
      rawName,
      index,
      normalized,
      normToOrigStart: null,
      normToOrigEnd: null,
      initials,
      initialPositions: positions,
      asciiMask: computeAsciiMask(normalized)
    }
  }

  const fastNormalized = normalizeText(rawName)
  if (fastNormalized.length === rawName.length) {
    const { initials, positions } = extractInitials(fastNormalized)
    return {
      project,
      rawName,
      index,
      normalized: fastNormalized,
      normToOrigStart: null,
      normToOrigEnd: null,
      initials,
      initialPositions: positions,
      asciiMask: computeAsciiMask(fastNormalized)
    }
  }

  let normalized = ''
  const starts: number[] = []
  const ends: number[] = []
  let origIndex = 0
  for (const ch of rawName) {
    const origEnd = origIndex + ch.length
    const folded = normalizeText(ch)
    for (let k = 0; k < folded.length; k += 1) {
      starts.push(origIndex)
      ends.push(origEnd)
    }
    normalized += folded
    origIndex = origEnd
  }

  const { initials, positions } = extractInitials(normalized)
  return {
    project,
    rawName,
    index,
    normalized,
    normToOrigStart: Int32Array.from(starts),
    normToOrigEnd: Int32Array.from(ends),
    initials,
    initialPositions: positions,
    asciiMask: computeAsciiMask(normalized)
  }
}

function buildCharPostings(entries: readonly CompiledProjectEntry[]): Map<number, Int32Array> {
  const buckets = new Map<number, number[]>()
  for (let i = 0; i < entries.length; i += 1) {
    const { normalized } = entries[i]
    if (!normalized) continue
    for (let j = 0; j < normalized.length; j += 1) {
      const code = normalized.charCodeAt(j)
      let bucket = buckets.get(code)
      if (!bucket) {
        bucket = [i]
        buckets.set(code, bucket)
      } else if (bucket[bucket.length - 1] !== i) {
        bucket.push(i)
      }
    }
  }
  const postings = new Map<number, Int32Array>()
  for (const [code, indices] of buckets) {
    postings.set(code, Int32Array.from(indices))
  }
  return postings
}

function getCompiledIndex(projects: readonly Project[]): CompiledProjectIndex {
  const cached = compiledIndexCache.get(projects)
  if (cached && cached.entries.length === projects.length) {
    if (
      projects.length < INVERTED_INDEX_MIN_PROJECTS ||
      (cached.entries[0].project === projects[0] &&
        cached.entries[0].rawName === projects[0].name &&
        cached.entries[projects.length - 1].project === projects[projects.length - 1] &&
        cached.entries[projects.length - 1].rawName === projects[projects.length - 1].name)
    ) {
      return cached
    }
  }
  const entries = new Array<CompiledProjectEntry>(projects.length)
  for (let i = 0; i < projects.length; i += 1) {
    entries[i] = compileProjectEntry(projects[i], i)
  }
  const index: CompiledProjectIndex = {
    entries,
    charPostings: projects.length >= INVERTED_INDEX_MIN_PROJECTS ? buildCharPostings(entries) : null
  }
  compiledIndexCache.set(projects, index)
  return index
}

function pickNarrowerPosting(
  postings: Map<number, Int32Array>,
  text: string,
  current: Int32Array | null
): Int32Array | null {
  let smallest = current
  for (let j = 0; j < text.length; j += 1) {
    const list = postings.get(text.charCodeAt(j))
    if (!list) return EMPTY_POSTING
    if (!smallest || list.length < smallest.length) {
      smallest = list
      if (smallest.length <= 1) return smallest
    }
  }
  return smallest
}

const EMPTY_POSTING = new Int32Array(0)

function selectSmallestPosting(
  postings: Map<number, Int32Array>,
  terms: readonly ParsedTerm[],
  phrases: readonly string[]
): Int32Array | null {
  let smallest: Int32Array | null = null
  for (let i = 0; i < phrases.length; i += 1) {
    smallest = pickNarrowerPosting(postings, phrases[i], smallest)
    if (smallest && smallest.length <= 1) return smallest
  }
  for (let i = 0; i < terms.length; i += 1) {
    smallest = pickNarrowerPosting(postings, terms[i].value, smallest)
    if (smallest && smallest.length <= 1) return smallest
  }
  return smallest
}

function mapNormalizedRange(
  entry: CompiledProjectEntry,
  start: number,
  end: number
): HighlightRange {
  const starts = entry.normToOrigStart
  const ends = entry.normToOrigEnd
  if (!starts || !ends) {
    return { start, end }
  }
  const safeStart = Math.max(0, Math.min(start, starts.length - 1))
  const safeEnd = Math.max(safeStart + 1, Math.min(end, ends.length))
  return {
    start: starts[safeStart] ?? 0,
    end: ends[safeEnd - 1] ?? entry.rawName.length
  }
}

function mergeHighlightRanges(ranges: HighlightRange[]): HighlightRange[] {
  if (ranges.length <= 1) return ranges
  ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: HighlightRange[] = [{ start: ranges[0].start, end: ranges[0].end }]
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = merged[merged.length - 1]
    const next = ranges[i]
    if (next.start <= prev.end) {
      if (next.end > prev.end) prev.end = next.end
    } else {
      merged.push({ start: next.start, end: next.end })
    }
  }
  return merged
}

function matchesInitialsSubsequence(initials: string, term: string): boolean {
  if (term.length > initials.length) return false
  let qi = 0
  for (let i = 0; i < initials.length && qi < term.length; i += 1) {
    if (initials.charCodeAt(i) === term.charCodeAt(qi)) {
      qi += 1
    }
  }
  return qi === term.length
}

function collectInitialHighlights(
  entry: CompiledProjectEntry,
  term: string,
  target: HighlightRange[]
): void {
  const { initials, initialPositions } = entry
  let qi = 0
  for (let i = 0; i < initials.length && qi < term.length; i += 1) {
    if (initials.charCodeAt(i) === term.charCodeAt(qi)) {
      const pos = initialPositions[i]
      target.push(mapNormalizedRange(entry, pos, pos + 1))
      qi += 1
    }
  }
}

function collectLiteralHighlights(
  entry: CompiledProjectEntry,
  needle: string,
  target: HighlightRange[]
): void {
  const { normalized } = entry
  const step = Math.max(1, needle.length)
  let searchFrom = 0
  while (searchFrom < normalized.length) {
    const pos = normalized.indexOf(needle, searchFrom)
    if (pos === -1) break
    target.push(mapNormalizedRange(entry, pos, pos + needle.length))
    searchFrom = pos + step
  }
}

function parseProjectQuery(rawQuery: string): ParsedProjectQuery {
  const cleaned = stripControlChars(rawQuery).trim()
  if (!cleaned) return { terms: [], phrases: [], hasRoleFilter: false, asciiMask: 0 }

  const phrases: string[] = []
  const seenTerms = new Set<string>()
  const terms: ParsedTerm[] = []
  let hasRoleFilter = false
  let asciiMask = 0

  const hasQuote = cleaned.includes('"')
  const withoutPhrases = hasQuote
    ? cleaned.replace(/"([^"]+)"/g, (_match, inner: string) => {
        const normalizedPhrase = normalizeText(inner).trim()
        if (normalizedPhrase) {
          phrases.push(normalizedPhrase)
          asciiMask |= computeAsciiMask(normalizedPhrase)
        }
        return ' '
      })
    : cleaned

  const rawTokens = withoutPhrases.split(/\s+/)
  for (let i = 0; i < rawTokens.length; i += 1) {
    const token = rawTokens[i]
    if (!token) continue

    const lower = normalizeText(token)
    if (lower === 'in:title') continue
    if (lower.startsWith('role:') && lower.length > 5) {
      hasRoleFilter = true
      continue
    }
    let termValue = lower
    if (lower.startsWith('project:') && lower.length > 8) {
      termValue = lower.slice(8).trim()
      if (!termValue) continue
    }
    if (!seenTerms.has(termValue)) {
      seenTerms.add(termValue)
      asciiMask |= computeAsciiMask(termValue)
      terms.push({
        value: termValue,
        canMatchInitials:
          termValue.length >= 2 && termValue.length <= 8 && isAsciiAlnumString(termValue)
      })
    }
  }

  return { terms, phrases, hasRoleFilter, asciiMask }
}

function scoreCompiledEntry(
  entry: CompiledProjectEntry,
  terms: readonly ParsedTerm[],
  phrases: readonly string[],
  queryAsciiMask: number
): number {
  if ((entry.asciiMask & queryAsciiMask) !== queryAsciiMask) return 0
  const { normalized } = entry
  if (!normalized) return 0
  let score = 0

  for (let i = 0; i < phrases.length; i += 1) {
    const phrase = phrases[i]
    const idx = normalized.indexOf(phrase)
    if (idx === -1) return 0
    score += normalized === phrase ? 10 : idx === 0 ? 6 : 4
  }

  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]
    const idx = normalized.indexOf(term.value)
    if (idx !== -1) {
      if (normalized === term.value) {
        score += 10
      } else if (idx === 0) {
        score += 6
      } else if (isSeparatorCode(normalized.charCodeAt(idx - 1))) {
        score += 4
      } else {
        score += 2.5
      }
      continue
    }
    if (term.canMatchInitials && matchesInitialsSubsequence(entry.initials, term.value)) {
      score += 1.2
      continue
    }
    return 0
  }

  return score
}

function buildHighlightsForEntry(
  entry: CompiledProjectEntry,
  terms: readonly ParsedTerm[],
  phrases: readonly string[]
): HighlightRange[] {
  const ranges: HighlightRange[] = []
  for (let i = 0; i < phrases.length; i += 1) {
    collectLiteralHighlights(entry, phrases[i], ranges)
  }
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]
    if (entry.normalized.indexOf(term.value) !== -1) {
      collectLiteralHighlights(entry, term.value, ranges)
    } else if (term.canMatchInitials) {
      collectInitialHighlights(entry, term.value, ranges)
    }
  }
  return mergeHighlightRanges(ranges)
}

function insertTopK(
  topK: Array<{ entry: CompiledProjectEntry; score: number }>,
  limit: number,
  entry: CompiledProjectEntry,
  score: number
): void {
  const len = topK.length
  if (len === limit) {
    const last = topK[len - 1]
    if (score < last.score || (score === last.score && entry.index > last.entry.index)) {
      return
    }
  }

  let insertAt = len < limit ? len : len - 1
  while (insertAt > 0) {
    const prev = topK[insertAt - 1]
    if (score > prev.score || (score === prev.score && entry.index < prev.entry.index)) {
      topK[insertAt] = prev
      insertAt -= 1
    } else {
      break
    }
  }
  topK[insertAt] = { entry, score }
}

function recordCandidateScore(
  scored: Array<{ entry: CompiledProjectEntry; score: number }>,
  entry: CompiledProjectEntry,
  score: number,
  topKLimit: number
): void {
  if (score <= 0) return
  if (topKLimit > 0) {
    insertTopK(scored, topKLimit, entry, score)
  } else {
    scored.push({ entry, score })
  }
}

function collectScoredCandidates(
  projects: readonly Project[],
  compiledIndex: CompiledProjectIndex,
  parsed: ParsedProjectQuery,
  topKLimit: number
): Array<{ entry: CompiledProjectEntry; score: number }> {
  const { entries, charPostings } = compiledIndex
  const { terms, phrases, asciiMask } = parsed
  const scored: Array<{ entry: CompiledProjectEntry; score: number }> = []

  if (charPostings) {
    const candidates = selectSmallestPosting(charPostings, terms, phrases)
    if (!candidates || candidates.length === 0) return scored
    for (let k = 0; k < candidates.length; k += 1) {
      const entry = entries[candidates[k]]
      recordCandidateScore(
        scored,
        entry,
        scoreCompiledEntry(entry, terms, phrases, asciiMask),
        topKLimit
      )
    }
    return scored
  }

  for (let i = 0; i < entries.length; i += 1) {
    let entry = entries[i]
    const currentProject = projects[i]
    if (entry.project !== currentProject || entry.rawName !== currentProject.name) {
      entry = compileProjectEntry(currentProject, i)
      entries[i] = entry
    }
    recordCandidateScore(
      scored,
      entry,
      scoreCompiledEntry(entry, terms, phrases, asciiMask),
      topKLimit
    )
  }
  return scored
}

export function filterMatchedProjects(
  projects: readonly Project[],
  rawQuery: string,
  limit?: number
): MatchedProject[] {
  if (projects.length === 0 || (typeof limit === 'number' && limit <= 0)) {
    return []
  }

  const parsed = parseProjectQuery(rawQuery)
  if (parsed.hasRoleFilter || (parsed.terms.length === 0 && parsed.phrases.length === 0)) {
    return []
  }

  const topKLimit = typeof limit === 'number' && limit > 0 && limit <= 32 ? limit : 0
  const scored = collectScoredCandidates(projects, getCompiledIndex(projects), parsed, topKLimit)
  if (scored.length === 0) return []
  if (topKLimit === 0) {
    scored.sort((a, b) => b.score - a.score || a.entry.index - b.entry.index)
  }

  const resultCount = typeof limit === 'number' ? Math.min(limit, scored.length) : scored.length
  const hits = new Array<MatchedProject>(resultCount)
  for (let i = 0; i < resultCount; i += 1) {
    const item = scored[i]
    hits[i] = {
      project: item.entry.project,
      nameHighlights: buildHighlightsForEntry(item.entry, parsed.terms, parsed.phrases),
      score: item.score
    }
  }
  return hits
}
