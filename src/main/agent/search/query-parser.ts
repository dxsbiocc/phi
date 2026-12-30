import {
  mergeHighlightRanges,
  type HighlightRange,
  type SearchMessageRole
} from '../../../shared/searchTypes'

export { mergeHighlightRanges }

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

const EMPTY_PHRASES: string[] = []

function stripControlChars(value: string): string {
  return SEARCH_CONTROL_CHAR_TEST_RE.test(value)
    ? value.replace(SEARCH_CONTROL_CHAR_REPLACE_RE, ' ')
    : value
}

/**
 * Fast ASCII-path normalization that avoids crossing into ICU `normalize('NFKC')`
 * and `toLocaleLowerCase()` when `value` contains only printable ASCII (`0x20..0x7E`)
 * or standard ASCII whitespace (`\t`, `\n`, `\r`). Falls back to full NFKC + locale
 * case-folding whenever any non-ASCII or control character is present.
 */
export function normalizeSearchText(value: string): string {
  const len = value.length
  let needsUpperFold = false
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i)
    if (
      code >= 0x80 ||
      (code < 0x20 && code !== 9 && code !== 10 && code !== 13) ||
      code === 0x7f
    ) {
      return stripControlChars(value).normalize('NFKC').toLocaleLowerCase()
    }
    if (code >= 65 && code <= 90) needsUpperFold = true
  }
  return needsUpperFold ? value.toLowerCase() : value
}

/**
 * Computes a 32-bit character presence bitmask over normalized lowercase text:
 * bits 0..25: 'a'..'z'
 * bits 26..30: digits ('0'..'9' folded mod 5)
 * bit 31: non-ASCII / CJK presence
 */
export function computeNormalizedSearchCharMask(normalized: string): number {
  let mask = 0
  for (let i = 0; i < normalized.length; i += 1) {
    const c = normalized.charCodeAt(i)
    if (c >= 97 && c <= 122) {
      mask |= 1 << (c - 97)
    } else if (c >= 48 && c <= 57) {
      mask |= 1 << (26 + ((c - 48) % 5))
    } else if (c >= 0x80) {
      mask |= 1 << 31
    }
  }
  return mask | 0
}

function parseRoleFilter(value: string): SearchMessageRole | null {
  const normalized = normalizeSearchText(value)
  if (normalized === 'user' || normalized === 'me' || normalized === '你') return 'user'
  if (normalized === 'assistant' || normalized === 'ai') return 'assistant'
  if (normalized === 'tool' || normalized === 'file') return 'tool'
  return null
}

function isSimpleSingleTokenQuery(cleaned: string): boolean {
  for (let i = 0; i < cleaned.length; i += 1) {
    const c = cleaned.charCodeAt(i)
    if (c <= 32 || c === 34 || c === 58 || c >= 0x80) return false
  }
  return true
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

  if (isSimpleSingleTokenQuery(cleaned)) {
    const lower = cleaned.toLowerCase()
    return {
      raw: rawQuery,
      normalized: lower,
      terms: [lower],
      phrases: EMPTY_PHRASES.slice(),
      projectFilter: null,
      roleFilter: null,
      titleOnly: false,
      hasContentCriteria: true
    }
  }

  const phrases: string[] = []
  const terms: string[] = []
  let projectFilter: string | null = null
  let roleFilter: SearchMessageRole | null = null
  let titleOnly = false

  const withoutPhrases = cleaned.includes('"')
    ? cleaned.replace(/"([^"]+)"/g, (_match, inner: string) => {
        const normalizedPhrase = normalizeSearchText(inner).trim()
        if (normalizedPhrase) phrases.push(normalizedPhrase)
        return ' '
      })
    : cleaned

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

  const allTokens = phrases.length === 0 ? terms : [...phrases, ...terms]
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

/**
 * Builds a normalized string alongside a code-unit mapping back to `text`
 * whenever NFKC or locale case-folding changes string length (e.g. `ﬁ` -> `fi`, `℃` -> `°c`).
 */
function normalizeWithIndexMap(text: string): {
  normalized: string
  mapRange?: (start: number, end: number) => HighlightRange
} {
  const fastNormalized = normalizeSearchText(text)
  if (fastNormalized.length === text.length) {
    return { normalized: fastNormalized }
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

function isWordCharCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 0x4e00 && code <= 0x9fff)
  )
}

function isSeparatorCharCode(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 45 || // '-'
    code === 95 || // '_'
    code === 46 || // '.'
    code === 47 || // '/'
    code === 58 // ':'
  )
}

export function isAsciiAlnumShortTerm(term: string): boolean {
  if (term.length < 2 || term.length > 8) return false
  for (let i = 0; i < term.length; i += 1) {
    const c = term.charCodeAt(i)
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) return false
  }
  return true
}

function hasInitialSubsequenceMatch(text: string, query: string): boolean {
  let queryIndex = 0
  let atBoundary = true
  const qLen = query.length
  const tLen = text.length

  for (let i = 0; i < tLen && queryIndex < qLen; i += 1) {
    const code = text.charCodeAt(i)
    const isWord = isWordCharCode(code)
    if (atBoundary && isWord && code === query.charCodeAt(queryIndex)) {
      queryIndex += 1
      atBoundary = false
      continue
    }
    atBoundary = !isWord
  }
  return queryIndex === qLen
}

function findInitialSubsequenceRanges(text: string, query: string): HighlightRange[] | null {
  const ranges: HighlightRange[] = []
  let queryIndex = 0
  let atBoundary = true

  for (let i = 0; i < text.length && queryIndex < query.length; i += 1) {
    const code = text.charCodeAt(i)
    const isWord = isWordCharCode(code)
    if (atBoundary && isWord && code === query.charCodeAt(queryIndex)) {
      ranges.push({ start: i, end: i + 1 })
      queryIndex += 1
      atBoundary = false
      continue
    }
    atBoundary = !isWord
  }

  return queryIndex === query.length ? ranges : null
}

function appendTokenHighlightRanges(
  token: string,
  normalized: string,
  mapRange: ((start: number, end: number) => HighlightRange) | undefined,
  ranges: HighlightRange[]
): void {
  if (!token) return
  let searchFrom = 0
  let foundDirect = false
  const normLen = normalized.length
  const tokenLen = token.length
  const step = tokenLen > 1 ? tokenLen : 1
  while (searchFrom < normLen) {
    const idx = normalized.indexOf(token, searchFrom)
    if (idx === -1) break
    foundDirect = true
    ranges.push(mapRange ? mapRange(idx, idx + tokenLen) : { start: idx, end: idx + tokenLen })
    searchFrom = idx + step
  }

  if (!foundDirect && isAsciiAlnumShortTerm(token)) {
    const initials = findInitialSubsequenceRanges(normalized, token)
    if (initials) {
      for (let i = 0; i < initials.length; i += 1) {
        const r = initials[i]!
        ranges.push(mapRange ? mapRange(r.start, r.end) : r)
      }
    }
  }
}

/**
 * Computes highlight ranges reusing an already-computed `preNormalized` string
 * whenever `preNormalized.length === text.length` (skipping redundant normalization).
 */
export function computeHighlightRangesWithNormalized(
  text: string,
  preNormalized: string,
  terms: readonly string[],
  phrases: readonly string[]
): HighlightRange[] {
  if (!text || (terms.length === 0 && phrases.length === 0)) return []
  if (preNormalized.length !== text.length) {
    return computeHighlightRanges(text, terms, phrases)
  }
  const ranges: HighlightRange[] = []
  for (let i = 0; i < phrases.length; i += 1) {
    appendTokenHighlightRanges(phrases[i]!, preNormalized, undefined, ranges)
  }
  for (let i = 0; i < terms.length; i += 1) {
    appendTokenHighlightRanges(terms[i]!, preNormalized, undefined, ranges)
  }
  return ranges.length <= 1 ? ranges : mergeHighlightRanges(ranges)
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
  if (!text || (terms.length === 0 && phrases.length === 0)) return []

  const { normalized, mapRange } = normalizeWithIndexMap(text)
  const ranges: HighlightRange[] = []
  for (let i = 0; i < phrases.length; i += 1) {
    appendTokenHighlightRanges(phrases[i]!, normalized, mapRange, ranges)
  }
  for (let i = 0; i < terms.length; i += 1) {
    appendTokenHighlightRanges(terms[i]!, normalized, mapRange, ranges)
  }
  return ranges.length <= 1 ? ranges : mergeHighlightRanges(ranges)
}

function scoreSingleTerm(normalized: string, term: string, allowInitial: boolean): number {
  const idx = normalized.indexOf(term)
  if (idx !== -1) {
    if (idx === 0) return 2.5
    if (isSeparatorCharCode(normalized.charCodeAt(idx - 1))) return 1.9
    return 1.4
  }
  if (allowInitial) {
    return hasInitialSubsequenceMatch(normalized, term) ? 0.9 : 0
  }
  return 0
}

/**
 * Zero-allocation scorer against an already-normalized lowercase field string.
 */
export function scoreNormalizedFieldMatch(
  normalized: string,
  phrases: readonly string[],
  terms: readonly string[],
  termAllowInitial?: readonly boolean[]
): number {
  if (!normalized) return 0
  let score = 0

  for (let i = 0; i < phrases.length; i += 1) {
    const idx = normalized.indexOf(phrases[i]!)
    if (idx === -1) return 0
    score += idx === 0 ? 3.0 : 2.2
  }

  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]!
    const allowInitial = termAllowInitial ? termAllowInitial[i]! : isAsciiAlnumShortTerm(term)
    const termScore = scoreSingleTerm(normalized, term, allowInitial)
    if (termScore <= 0) return 0
    score += termScore
  }

  return score
}

/**
 * Evaluates how well a single text field matches a parsed query.
 * Returns 0 if the field does not satisfy all terms/phrases.
 */
export function scoreFieldMatch(text: string, parsed: ParsedSearchQuery): number {
  if (!parsed.hasContentCriteria || !text) return 0
  return scoreNormalizedFieldMatch(normalizeSearchText(text), parsed.phrases, parsed.terms)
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
