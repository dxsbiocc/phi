import type { HighlightRange, SearchMessageRole } from '../../../shared/searchTypes'

export interface ParsedSearchQuery {
  raw: string
  normalized: string
  terms: string[]
  phrases: string[]
  projectFilter: string | null
  roleFilter: SearchMessageRole | null
  titleOnly: boolean
  hasContentCriteria: boolean
}

// Strip NUL and non-whitespace ASCII control characters that can break FTS5 syntax.
// eslint-disable-next-line no-control-regex
const SEARCH_CONTROL_CHAR_TEST_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/
// eslint-disable-next-line no-control-regex
const SEARCH_CONTROL_CHAR_REPLACE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g

function stripControlChars(value: string): string {
  return SEARCH_CONTROL_CHAR_TEST_RE.test(value)
    ? value.replace(SEARCH_CONTROL_CHAR_REPLACE_RE, ' ')
    : value
}

export function normalizeSearchText(value: string): string {
  return stripControlChars(value).normalize('NFKC').toLocaleLowerCase()
}

function parseRoleFilter(value: string): SearchMessageRole | null {
  const normalized = normalizeSearchText(value)
  if (normalized === 'user' || normalized === 'me' || normalized === '你') return 'user'
  if (normalized === 'assistant' || normalized === 'ai') return 'assistant'
  if (normalized === 'tool' || normalized === 'file') return 'tool'
  return null
}

export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const cleaned = stripControlChars(rawQuery).trim()
  if (!cleaned) {
    return {
      raw: rawQuery,
      normalized: '',
      terms: [],
      phrases: [],
      projectFilter: null,
      roleFilter: null,
      titleOnly: false,
      hasContentCriteria: false
    }
  }

  const phrases: string[] = []
  const terms: string[] = []
  let projectFilter: string | null = null
  let roleFilter: SearchMessageRole | null = null
  let titleOnly = false

  const withoutPhrases = cleaned.replace(/"([^"]+)"/g, (_match, inner: string) => {
    const normalizedPhrase = normalizeSearchText(inner).trim()
    if (normalizedPhrase) phrases.push(normalizedPhrase)
    return ' '
  })

  for (const rawToken of withoutPhrases.split(/\s+/)) {
    const token = rawToken.trim()
    if (!token) continue

    const lower = normalizeSearchText(token)
    if (lower.startsWith('project:') && lower.length > 'project:'.length) {
      projectFilter = lower.slice('project:'.length).trim() || null
      continue
    }
    if (lower.startsWith('role:') && lower.length > 'role:'.length) {
      const parsedRole = parseRoleFilter(lower.slice('role:'.length))
      if (parsedRole) {
        roleFilter = parsedRole
        continue
      }
    }
    if (lower === 'in:title') {
      titleOnly = true
      continue
    }

    if (!terms.includes(lower)) {
      terms.push(lower)
    }
  }

  const allTokens = [...phrases, ...terms]
  return {
    raw: rawQuery,
    normalized: allTokens.join(' '),
    terms,
    phrases,
    projectFilter,
    roleFilter,
    titleOnly,
    hasContentCriteria: allTokens.length > 0
  }
}

export function mergeHighlightRanges(ranges: HighlightRange[]): HighlightRange[] {
  if (ranges.length <= 1) return ranges
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: HighlightRange[] = [sorted[0]]
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1]
    const next = sorted[i]
    if (next.start <= prev.end) {
      prev.end = Math.max(prev.end, next.end)
    } else {
      merged.push({ start: next.start, end: next.end })
    }
  }
  return merged
}

/**
 * Builds a normalized string alongside a code-unit mapping back to `text`
 * whenever NFKC or locale case-folding changes string length (e.g. `ﬁ` -> `fi`, `℃` -> `°c`).
 */
function normalizeWithIndexMap(text: string): {
  normalized: string
  mapRange: (start: number, end: number) => HighlightRange
} {
  const fastNormalized = normalizeSearchText(text)
  if (fastNormalized.length === text.length) {
    return {
      normalized: fastNormalized,
      mapRange: (start, end) => ({ start, end })
    }
  }

  let normalized = ''
  const normToOrigStart: number[] = []
  const normToOrigEnd: number[] = []

  let origIndex = 0
  for (const ch of text) {
    const origEnd = origIndex + ch.length
    const folded = normalizeSearchText(ch)
    for (let k = 0; k < folded.length; k += 1) {
      normToOrigStart.push(origIndex)
      normToOrigEnd.push(origEnd)
    }
    normalized += folded
    origIndex = origEnd
  }

  return {
    normalized,
    mapRange: (start, end) => {
      const safeStart = Math.max(0, Math.min(start, normToOrigStart.length - 1))
      const safeEnd = Math.max(safeStart + 1, Math.min(end, normToOrigEnd.length))
      return {
        start: normToOrigStart[safeStart] ?? 0,
        end: normToOrigEnd[safeEnd - 1] ?? text.length
      }
    }
  }
}

function findInitialSubsequenceRanges(text: string, query: string): HighlightRange[] | null {
  const ranges: HighlightRange[] = []
  let queryIndex = 0
  let atBoundary = true

  for (let i = 0; i < text.length && queryIndex < query.length; i += 1) {
    const ch = text[i]
    const isWordChar = /[a-z0-9\u4e00-\u9fff]/.test(ch)
    if (atBoundary && isWordChar && ch === query[queryIndex]) {
      ranges.push({ start: i, end: i + 1 })
      queryIndex += 1
      atBoundary = false
      continue
    }
    atBoundary = !isWordChar
  }

  return queryIndex === query.length ? ranges : null
}

/**
 * Computes highlight ranges in `text` for exact phrases and terms,
 * mapping indices accurately even when NFKC/case-folding changes character length.
 */
export function computeHighlightRanges(
  text: string,
  terms: readonly string[],
  phrases: readonly string[]
): HighlightRange[] {
  if (!text) return []
  const tokens = [...phrases, ...terms].filter((token) => token.length > 0)
  if (tokens.length === 0) return []

  const { normalized, mapRange } = normalizeWithIndexMap(text)
  const ranges: HighlightRange[] = []

  for (const token of tokens) {
    let searchFrom = 0
    let foundDirect = false
    while (searchFrom < normalized.length) {
      const idx = normalized.indexOf(token, searchFrom)
      if (idx === -1) break
      foundDirect = true
      ranges.push(mapRange(idx, idx + token.length))
      searchFrom = idx + Math.max(1, token.length)
    }

    if (!foundDirect && token.length >= 2 && token.length <= 8 && /^[a-z0-9]+$/.test(token)) {
      const initials = findInitialSubsequenceRanges(normalized, token)
      if (initials) {
        for (const r of initials) ranges.push(mapRange(r.start, r.end))
      }
    }
  }

  return mergeHighlightRanges(ranges)
}

function scoreSingleTerm(normalized: string, term: string): number {
  const idx = normalized.indexOf(term)
  if (idx !== -1) {
    if (idx === 0) return 2.5
    if (idx > 0 && /[\s\-_./:]/.test(normalized[idx - 1])) return 1.9
    return 1.4
  }
  if (term.length >= 2 && term.length <= 8 && /^[a-z0-9]+$/.test(term)) {
    return findInitialSubsequenceRanges(normalized, term) ? 0.9 : 0
  }
  return 0
}

/**
 * Evaluates how well a single text field matches a parsed query.
 * Returns 0 if the field does not satisfy all terms/phrases.
 */
export function scoreFieldMatch(text: string, parsed: ParsedSearchQuery): number {
  if (!parsed.hasContentCriteria || !text) return 0
  const normalized = normalizeSearchText(text)
  let score = 0

  for (const phrase of parsed.phrases) {
    const idx = normalized.indexOf(phrase)
    if (idx === -1) return 0
    score += idx === 0 ? 3.0 : 2.2
  }

  for (const term of parsed.terms) {
    const termScore = scoreSingleTerm(normalized, term)
    if (termScore <= 0) return 0
    score += termScore
  }

  return score
}

/**
 * Extracts a compact context snippet centered around the first matched range,
 * returning both the snippet text and adjusted highlight ranges.
 */
export function buildContextSnippet(
  text: string,
  terms: readonly string[],
  phrases: readonly string[],
  maxChars = 140
): { text: string; highlights: HighlightRange[] } {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (!compact) return { text: '', highlights: [] }

  const fullRanges = computeHighlightRanges(compact, terms, phrases)
  if (compact.length <= maxChars) {
    return { text: compact, highlights: fullRanges }
  }

  const anchor = fullRanges[0]
  const anchorStart = anchor ? anchor.start : 0
  const lead = Math.floor(maxChars * 0.35)
  let windowStart = Math.max(0, anchorStart - lead)
  const windowEnd = Math.min(compact.length, windowStart + maxChars)
  if (windowEnd - windowStart < maxChars) {
    windowStart = Math.max(0, windowEnd - maxChars)
  }

  const prefixEllipsis = windowStart > 0 ? '…' : ''
  const suffixEllipsis = windowEnd < compact.length ? '…' : ''
  const slice = compact.slice(windowStart, windowEnd)
  const snippetText = `${prefixEllipsis}${slice}${suffixEllipsis}`
  const offsetShift = prefixEllipsis.length - windowStart

  const adjustedHighlights: HighlightRange[] = []
  for (const range of fullRanges) {
    if (range.end <= windowStart || range.start >= windowEnd) continue
    const start = Math.max(windowStart, range.start) + offsetShift
    const end = Math.min(windowEnd, range.end) + offsetShift
    if (end > start) {
      adjustedHighlights.push({ start, end })
    }
  }

  return {
    text: snippetText,
    highlights: mergeHighlightRanges(adjustedHighlights)
  }
}
