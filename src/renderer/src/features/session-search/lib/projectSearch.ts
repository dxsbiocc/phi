import type { HighlightRange } from '../../../../../shared/searchTypes'
import type { Project } from '../../../types'
import {
  EMPTY_POSTING,
  compileProjectEntry,
  computeAsciiMask,
  getCompiledProjectIndex,
  normalizeText,
  stripControlChars,
  type CompiledProjectEntry,
  type CompiledProjectIndex
} from './projectSearchIndex'

export interface MatchedProject {
  project: Project
  nameHighlights: HighlightRange[]
  score: number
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

function pickNarrowerCharPosting(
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

function pickNarrowerBigramPosting(
  postings: Map<number, Int32Array>,
  text: string,
  current: Int32Array | null
): Int32Array | null {
  let smallest = current
  for (let j = 1; j < text.length; j += 1) {
    const key = (text.charCodeAt(j - 1) << 16) | text.charCodeAt(j)
    const list = postings.get(key)
    if (!list) return EMPTY_POSTING
    if (!smallest || list.length < smallest.length) {
      smallest = list
      if (smallest.length <= 1) return smallest
    }
  }
  return smallest
}

function hasAnyLiteralBigramMissing(
  bigramPostings: Map<number, Int32Array>,
  text: string
): boolean {
  for (let j = 1; j < text.length; j += 1) {
    const key = (text.charCodeAt(j - 1) << 16) | text.charCodeAt(j)
    if (!bigramPostings.has(key)) return true
  }
  return false
}

function selectSmallestPosting(
  charPostings: Map<number, Int32Array>,
  bigramPostings: Map<number, Int32Array>,
  terms: readonly ParsedTerm[],
  phrases: readonly string[]
): Int32Array | null {
  let smallest: Int32Array | null = null
  for (let i = 0; i < phrases.length; i += 1) {
    const phrase = phrases[i]
    smallest =
      phrase.length >= 2
        ? pickNarrowerBigramPosting(bigramPostings, phrase, smallest)
        : pickNarrowerCharPosting(charPostings, phrase, smallest)
    if (smallest && smallest.length <= 1) return smallest
  }
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]
    smallest =
      !term.canMatchInitials && term.value.length >= 2
        ? pickNarrowerBigramPosting(bigramPostings, term.value, smallest)
        : pickNarrowerCharPosting(charPostings, term.value, smallest)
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
  if (!starts || !ends) return { start, end }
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
    if (initials.charCodeAt(i) === term.charCodeAt(qi)) qi += 1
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

function scanSingleTokenSlice(
  rawQuery: string,
  start: number,
  end: number
): 'ascii' | 'unicode' | 'complex' {
  let asciiOnly = true
  for (let i = start; i < end; i += 1) {
    const code = rawQuery.charCodeAt(i)
    if (code <= 32 || code === 34 || code === 58 || code === 127) return 'complex'
    if (code > 126) asciiOnly = false
  }
  return asciiOnly ? 'ascii' : 'unicode'
}

function tryFastSingleTokenQuery(rawQuery: string): ParsedProjectQuery | null {
  let start = 0
  let end = rawQuery.length
  while (start < end && rawQuery.charCodeAt(start) === 32) start += 1
  while (end > start && rawQuery.charCodeAt(end - 1) === 32) end -= 1
  if (start === end) return { terms: [], phrases: [], hasRoleFilter: false, asciiMask: 0 }

  const kind = scanSingleTokenSlice(rawQuery, start, end)
  if (kind === 'complex') return null

  const slice = start === 0 && end === rawQuery.length ? rawQuery : rawQuery.slice(start, end)
  const lower = kind === 'ascii' ? slice.toLowerCase() : slice.normalize('NFKC').toLocaleLowerCase()
  const canMatchInitials =
    kind === 'ascii' && lower.length >= 2 && lower.length <= 8 && isAsciiAlnumString(lower)
  return {
    terms: [{ value: lower, canMatchInitials }],
    phrases: [],
    hasRoleFilter: false,
    asciiMask: computeAsciiMask(lower)
  }
}

function extractQueryPhrases(
  cleaned: string,
  phrases: string[]
): { remainder: string; phraseMask: number } {
  if (!cleaned.includes('"')) return { remainder: cleaned, phraseMask: 0 }
  let phraseMask = 0
  const remainder = cleaned.replace(/(?:project:)?"([^"]+)"/gi, (_match, inner: string) => {
    const normalizedPhrase = normalizeText(inner).trim()
    if (normalizedPhrase && !phrases.includes(normalizedPhrase)) {
      phrases.push(normalizedPhrase)
      phraseMask |= computeAsciiMask(normalizedPhrase)
    }
    return ' '
  })
  return { remainder, phraseMask }
}

function parseProjectQuery(rawQuery: string): ParsedProjectQuery {
  const fast = tryFastSingleTokenQuery(rawQuery)
  if (fast) return fast

  const cleaned = stripControlChars(rawQuery).trim()
  if (!cleaned) return { terms: [], phrases: [], hasRoleFilter: false, asciiMask: 0 }

  const phrases: string[] = []
  const { remainder, phraseMask } = extractQueryPhrases(cleaned, phrases)
  const seenTerms = new Set<string>()
  const terms: ParsedTerm[] = []
  let hasRoleFilter = false
  let asciiMask = phraseMask

  for (const token of remainder.split(/\s+/)) {
    if (!token) continue
    const lower = normalizeText(token)
    if (lower === 'in:title' || lower === 'project:' || lower === 'role:') continue
    if (lower.startsWith('role:') && lower.length > 5) {
      hasRoleFilter = true
      continue
    }
    const termValue = lower.startsWith('project:') ? lower.slice(8).trim() : lower
    if (!termValue || seenTerms.has(termValue)) continue
    seenTerms.add(termValue)
    asciiMask |= computeAsciiMask(termValue)
    terms.push({
      value: termValue,
      canMatchInitials:
        termValue.length >= 2 && termValue.length <= 8 && isAsciiAlnumString(termValue)
    })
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
      if (normalized === term.value) score += 10
      else if (idx === 0) score += 6
      else if (isSeparatorCode(normalized.charCodeAt(idx - 1))) score += 4
      else score += 2.5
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
  if (topKLimit > 0) insertTopK(scored, topKLimit, entry, score)
  else scored.push({ entry, score })
}

function seedExactMatches(
  entries: readonly CompiledProjectEntry[],
  exactMap: Map<string, Int32Array>,
  needle: string,
  topKLimit: number,
  scored: Array<{ entry: CompiledProjectEntry; score: number }>
): { exactSet: Set<number> | null; saturated: boolean } {
  const exactIndices = exactMap.get(needle)
  if (!exactIndices) return { exactSet: null, saturated: false }
  if (exactIndices.length >= topKLimit) {
    for (let i = 0; i < topKLimit; i += 1) {
      scored.push({ entry: entries[exactIndices[i]], score: 10 })
    }
    return { exactSet: null, saturated: true }
  }
  const exactSet = new Set<number>()
  for (let i = 0; i < exactIndices.length; i += 1) {
    const idx = exactIndices[i]
    exactSet.add(idx)
    scored.push({ entry: entries[idx], score: 10 })
  }
  return { exactSet, saturated: false }
}

function maxNeedleScore(
  compiledIndex: CompiledProjectIndex,
  needle: string,
  canMatchInitials: boolean,
  exactAlreadySeeded: boolean
): number {
  if (!exactAlreadySeeded && compiledIndex.exactMap?.has(needle)) return 10
  if (needle.length === 1) return 6
  const firstKey = (needle.charCodeAt(0) << 16) | needle.charCodeAt(1)
  if (compiledIndex.firstBigramPostings?.has(firstKey)) return 6
  if (canMatchInitials && hasAnyLiteralBigramMissing(compiledIndex.bigramPostings!, needle)) {
    return 1.2
  }
  return 4
}

function computeQueryMaxScore(
  compiledIndex: CompiledProjectIndex,
  parsed: ParsedProjectQuery,
  singleNeedleExactSeeded: boolean
): number {
  let maxScore = 0
  for (let i = 0; i < parsed.phrases.length; i += 1) {
    maxScore += maxNeedleScore(compiledIndex, parsed.phrases[i], false, singleNeedleExactSeeded)
  }
  for (let i = 0; i < parsed.terms.length; i += 1) {
    const term = parsed.terms[i]
    maxScore += maxNeedleScore(
      compiledIndex,
      term.value,
      term.canMatchInitials,
      singleNeedleExactSeeded
    )
  }
  return maxScore
}

interface PostingScanContext {
  entries: readonly CompiledProjectEntry[]
  parsed: ParsedProjectQuery
  topKLimit: number
  earlyBreakScore: number
  scored: Array<{ entry: CompiledProjectEntry; score: number }>
}

function scanPostingIntoTopK(
  ctx: PostingScanContext,
  candidates: Int32Array,
  skipSet: Set<number> | null
): void {
  const { entries, parsed, topKLimit, earlyBreakScore, scored } = ctx
  const { terms, phrases, asciiMask } = parsed
  for (let k = 0; k < candidates.length; k += 1) {
    const idx = candidates[k]
    if (skipSet?.has(idx)) continue
    const entry = entries[idx]
    recordCandidateScore(
      scored,
      entry,
      scoreCompiledEntry(entry, terms, phrases, asciiMask),
      topKLimit
    )
    if (
      earlyBreakScore > 0 &&
      topKLimit > 0 &&
      scored.length === topKLimit &&
      scored[topKLimit - 1].score >= earlyBreakScore
    ) {
      break
    }
  }
}

function tryLiteralFirstInitialsScan(
  ctx: PostingScanContext,
  bigramPostings: Map<number, Int32Array>,
  term: ParsedTerm,
  exactSet: Set<number> | null
): { saturated: boolean; skipSet: Set<number> | null } {
  const literalCandidates = pickNarrowerBigramPosting(bigramPostings, term.value, null)
  if (!literalCandidates || literalCandidates.length === 0) {
    return { saturated: false, skipSet: exactSet }
  }
  scanPostingIntoTopK(ctx, literalCandidates, exactSet)
  if (ctx.scored.length === ctx.topKLimit && ctx.scored[ctx.topKLimit - 1].score >= 2.5) {
    return { saturated: true, skipSet: exactSet }
  }
  const visited = exactSet ?? new Set<number>()
  for (let i = 0; i < ctx.scored.length; i += 1) visited.add(ctx.scored[i].entry.index)
  return { saturated: false, skipSet: visited }
}

function collectInvertedCandidates(
  compiledIndex: CompiledProjectIndex,
  parsed: ParsedProjectQuery,
  topKLimit: number
): Array<{ entry: CompiledProjectEntry; score: number }> {
  const { entries, charPostings, bigramPostings, exactMap } = compiledIndex
  const { terms, phrases } = parsed
  const scored: Array<{ entry: CompiledProjectEntry; score: number }> = []
  const isSingleNeedle = terms.length + phrases.length === 1

  let skipSet: Set<number> | null = null
  if (isSingleNeedle && topKLimit > 0 && exactMap) {
    const needle = terms.length === 1 ? terms[0].value : phrases[0]
    const seeded = seedExactMatches(entries, exactMap, needle, topKLimit, scored)
    if (seeded.saturated) return scored
    skipSet = seeded.exactSet
  }

  const earlyBreakScore =
    topKLimit > 0 ? computeQueryMaxScore(compiledIndex, parsed, isSingleNeedle) : 0
  const ctx: PostingScanContext = { entries, parsed, topKLimit, earlyBreakScore, scored }

  if (isSingleNeedle && topKLimit > 0 && terms.length === 1 && terms[0].canMatchInitials) {
    const literalPass = tryLiteralFirstInitialsScan(ctx, bigramPostings!, terms[0], skipSet)
    if (literalPass.saturated) return scored
    skipSet = literalPass.skipSet
  }

  const candidates = selectSmallestPosting(charPostings!, bigramPostings!, terms, phrases)
  if (!candidates || candidates.length === 0) return scored
  scanPostingIntoTopK(ctx, candidates, skipSet)
  return scored
}

function collectLinearCandidates(
  projects: readonly Project[],
  entries: CompiledProjectEntry[],
  parsed: ParsedProjectQuery,
  topKLimit: number
): Array<{ entry: CompiledProjectEntry; score: number }> {
  const { terms, phrases, asciiMask } = parsed
  const scored: Array<{ entry: CompiledProjectEntry; score: number }> = []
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
  if (projects.length === 0 || (typeof limit === 'number' && limit <= 0)) return []

  const parsed = parseProjectQuery(rawQuery)
  if (parsed.hasRoleFilter || (parsed.terms.length === 0 && parsed.phrases.length === 0)) return []

  const compiledIndex = getCompiledProjectIndex(projects)
  const topKLimit = typeof limit === 'number' && limit > 0 && limit <= 32 ? limit : 0
  const scored = compiledIndex.charPostings
    ? collectInvertedCandidates(compiledIndex, parsed, topKLimit)
    : collectLinearCandidates(projects, compiledIndex.entries, parsed, topKLimit)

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
