/**
 * Parses and classifies Phi's internal `<phi_*>` XML-like protocol envelopes so
 * user-visible surfaces never leak raw protocol tags.
 *
 * - `<phi_agent_result>` is intentionally left untouched so `splitStructuredJsonSegments`
 *   continues to unwrap it into `StructuredJsonView` (`JSON · Agent Result`).
 * - Purely internal directive tags are hidden/stripped.
 * - Inspectable runtime context/notification blocks (such as `<phi_capabilities>`,
 *   `<phi_task_candidates>`, `<phi_live_resource_snapshot>`, etc.) are extracted into
 *   structured `protocol` segments for rendering via `PhiProtocolBlock`.
 * - Fenced code blocks and inline code spans are always preserved verbatim.
 */

export type PhiProtocolSegment =
  | { kind: 'text'; text: string }
  | {
      kind: 'protocol'
      tag: string
      attributes: Record<string, string>
      body: string
    }

export type CapabilitySectionKind = 'mcp' | 'wrappers' | 'skills' | 'specialists' | 'other'
export type CapabilityStatusBadge = 'native' | 'activate' | 'unavailable'

export interface ParsedCapabilityItem {
  name: string
  status?: CapabilityStatusBadge
  detail?: string
}

export interface ParsedCapabilitySection {
  kind: CapabilitySectionKind
  heading: string
  items: ParsedCapabilityItem[]
  notes: string[]
}

/** Handled by `splitStructuredJsonSegments` (`StructuredJsonView`). */
const PASSTHROUGH_TAGS = new Set(['phi_agent_result'])

/** Purely internal runtime instructions that should never be shown to users. */
export const HIDDEN_PHI_PROTOCOL_TAGS = new Set([
  'phi_next_action_instruction',
  'phi_next_action',
  'phi_agent_reporting',
  'phi_auto_work_mode',
  'phi_plan_execute_mode',
  'phi_plan_review_mode',
  'phi_execution_harness',
  'phi_user_persona'
])

type CharRange = { start: number; end: number }

const STREAMING_PARTIAL_OPEN_RE = /^<phi(?:_[a-z0-9_]*)?(?:\s+[^<>]*)?$/i

/**
 * Single-pass, zero-allocation CommonMark fenced-code range scanner.
 * Avoids allocating per-line span objects or `.slice().trimStart()` substrings on
 * 60KB+ streaming documents when 99.9% of lines do not start with ``` or ~~~.
 */
function scanFencedCodeRanges(text: string): CharRange[] {
  if (!text.includes('```') && !text.includes('~~~')) return []
  const ranges: CharRange[] = []
  const len = text.length
  let lineStart = 0
  let openFence: { charCode: number; length: number; start: number } | null = null

  while (lineStart < len) {
    const nlIdx = text.indexOf('\n', lineStart)
    const rawLineEnd = nlIdx === -1 ? len : nlIdx
    const lineEnd =
      rawLineEnd > lineStart && text.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd
    const nextLineStart = nlIdx === -1 ? len : nlIdx + 1

    let p = lineStart
    let spaces = 0
    while (p < lineEnd && text.charCodeAt(p) === 32 && spaces <= 3) {
      p += 1
      spaces += 1
    }
    if (spaces <= 3 && p < lineEnd) {
      const ch = text.charCodeAt(p)
      if (ch === 96 /* ` */ || ch === 126 /* ~ */) {
        let run = 1
        while (p + run < lineEnd && text.charCodeAt(p + run) === ch) run += 1
        if (run >= 3) {
          if (openFence === null) {
            let validOpen = true
            if (ch === 96) {
              for (let k = p + run; k < lineEnd; k += 1) {
                if (text.charCodeAt(k) === 96) {
                  validOpen = false
                  break
                }
              }
            }
            if (validOpen) {
              openFence = { charCode: ch, length: run, start: lineStart }
            }
          } else if (ch === openFence.charCode && run >= openFence.length) {
            let onlyTrailingWs = true
            for (let k = p + run; k < lineEnd; k += 1) {
              const c = text.charCodeAt(k)
              if (c !== 32 && c !== 9) {
                onlyTrailingWs = false
                break
              }
            }
            if (onlyTrailingWs) {
              ranges.push({ start: openFence.start, end: nextLineStart })
              openFence = null
            }
          }
        }
      }
    }
    lineStart = nextLineStart
  }

  if (openFence !== null) {
    ranges.push({ start: openFence.start, end: len })
  }
  return ranges
}

function fenceEndAtOffset(fences: readonly CharRange[], offset: number): number {
  for (const range of fences) {
    if (offset < range.start) return -1
    if (offset < range.end) return range.end
  }
  return -1
}

export function isInsideInlineCodeSpan(text: string, offset: number): boolean {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  const lineEndRaw = text.indexOf('\n', offset)
  const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw
  const target = offset - lineStart
  let i = 0
  let openTickLen = 0
  while (i < target) {
    if (text.charCodeAt(lineStart + i) === 96) {
      let run = 0
      while (i + run < target && text.charCodeAt(lineStart + i + run) === 96) run++
      if (openTickLen === 0) openTickLen = run
      else if (run === openTickLen) openTickLen = 0
      i += run
      continue
    }
    i++
  }
  if (openTickLen === 0) return false
  // CommonMark: a backtick run only opens an inline code span if a matching closing run exists.
  let j = offset
  while (j < lineEnd) {
    if (text.charCodeAt(j) === 96) {
      let run = 0
      while (j + run < lineEnd && text.charCodeAt(j + run) === 96) run++
      if (run === openTickLen) return true
      j += run
      continue
    }
    j++
  }
  return false
}

function parseAttributes(raw: string | undefined): Record<string, string> {
  const attrs: Record<string, string> = {}
  if (!raw) return attrs
  const attrRe = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))/g
  let match: RegExpExecArray | null
  while ((match = attrRe.exec(raw)) !== null) {
    attrs[match[1]] = match[2] ?? match[3] ?? match[4] ?? ''
  }
  return attrs
}

const CLOSING_TAG_RE_CACHE = new Map<string, RegExp>()
const MAX_CLOSING_TAG_RE_CACHE_SIZE = 64

function getBalancedClosingTagRegex(tag: string): RegExp {
  let cached = CLOSING_TAG_RE_CACHE.get(tag)
  if (!cached) {
    if (CLOSING_TAG_RE_CACHE.size >= MAX_CLOSING_TAG_RE_CACHE_SIZE) {
      CLOSING_TAG_RE_CACHE.clear()
    }
    cached = new RegExp(`<(/?)${tag}(?:\\s+[^<>]*?)?\\s*(/?)>`, 'gi')
    CLOSING_TAG_RE_CACHE.set(tag, cached)
  }
  return cached
}

function findBalancedClosingTag(
  text: string,
  tag: string,
  fromOffset: number,
  fences: readonly CharRange[]
): { closeStart: number; closeEnd: number } | null {
  const tokenRe = getBalancedClosingTagRegex(tag)
  tokenRe.lastIndex = fromOffset
  let depth = 1
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(text)) !== null) {
    const fenceEnd = fenceEndAtOffset(fences, match.index)
    if (fenceEnd !== -1) {
      tokenRe.lastIndex = fenceEnd
      continue
    }
    if (isInsideInlineCodeSpan(text, match.index)) continue
    if (match[1] === '/') {
      depth--
      if (depth === 0) {
        return { closeStart: match.index, closeEnd: match.index + match[0].length }
      }
    } else if (match[2] !== '/') {
      depth++
    }
  }
  return null
}

function trimBlankBoundaryLines(raw: string): string {
  const len = raw.length
  if (len === 0) return ''
  if (!raw.includes('\n') && !raw.includes('\r')) return raw.trim()

  let start = 0
  while (start < len) {
    let p = start
    while (p < len && (raw.charCodeAt(p) === 32 || raw.charCodeAt(p) === 9)) p += 1
    if (p < len && raw.charCodeAt(p) === 13) p += 1
    if (p < len && raw.charCodeAt(p) === 10) {
      start = p + 1
      continue
    }
    break
  }

  let end = len
  while (end > start) {
    let p = end
    while (p > start && (raw.charCodeAt(p - 1) === 32 || raw.charCodeAt(p - 1) === 9)) p -= 1
    if (p > start && raw.charCodeAt(p - 1) === 10) {
      p -= 1
      if (p > start && raw.charCodeAt(p - 1) === 13) p -= 1
      end = p
      continue
    }
    break
  }

  let hasNonWs = false
  for (let i = start; i < end; i += 1) {
    const c = raw.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) {
      hasNonWs = true
      break
    }
  }
  if (!hasNonWs) return ''
  return start === 0 && end === len ? raw : raw.slice(start, end)
}

function appendTextSegment(segments: PhiProtocolSegment[], raw: string, inlineJoin = false): void {
  const cleaned = trimBlankBoundaryLines(raw)
  if (!cleaned) return
  const prev = segments[segments.length - 1]
  if (prev?.kind === 'text') {
    prev.text = inlineJoin ? `${prev.text} ${cleaned}` : `${prev.text}\n\n${cleaned}`
  } else {
    segments.push({ kind: 'text', text: cleaned })
  }
}

function trimStreamingPartialTail(
  text: string,
  cursor: number,
  fences: readonly CharRange[]
): { sliceEnd: number; trimmed: boolean } {
  const lastNl = text.lastIndexOf('\n')
  const lineOffset = lastNl < cursor ? cursor : lastNl + 1
  if (fenceEndAtOffset(fences, lineOffset) !== -1) {
    return { sliceEnd: text.length, trimmed: false }
  }
  const lastLine = text.slice(lineOffset).trim()
  if (!STREAMING_PARTIAL_OPEN_RE.test(lastLine)) {
    return { sliceEnd: text.length, trimmed: false }
  }
  return { sliceEnd: lineOffset, trimmed: true }
}

function hasAsciiCaseInsensitivePhiPrefixFrom(
  text: string,
  fromIndex: number,
  endExclusive = text.length
): boolean {
  let idx = text.indexOf('<', Math.max(0, fromIndex))
  const limit = endExclusive - 4
  while (idx !== -1 && idx <= limit) {
    const c1 = text.charCodeAt(idx + 1) | 32
    if (
      c1 === 112 /* p */ &&
      (text.charCodeAt(idx + 2) | 32) === 104 /* h */ &&
      (text.charCodeAt(idx + 3) | 32) === 105 /* i */
    ) {
      return true
    }
    idx = text.indexOf('<', idx + 1)
  }
  return false
}

function hasAsciiCaseInsensitivePhiPrefix(text: string): boolean {
  return hasAsciiCaseInsensitivePhiPrefixFrom(text, 0)
}

function nextAsciiCaseInsensitivePhiOpenCandidate(text: string, fromIndex: number): number {
  let idx = text.indexOf('<', fromIndex)
  const limit = text.length - 6 // minimum `<phi_x>`
  while (idx !== -1 && idx <= limit) {
    if (
      (text.charCodeAt(idx + 1) | 32) === 112 /* p */ &&
      (text.charCodeAt(idx + 2) | 32) === 104 /* h */ &&
      (text.charCodeAt(idx + 3) | 32) === 105 /* i */ &&
      text.charCodeAt(idx + 4) === 95 /* _ */
    ) {
      return idx
    }
    idx = text.indexOf('<', idx + 1)
  }
  return -1
}

const STICKY_OPEN_TAG_RE = /<(phi_[a-z][a-z0-9_]*)(\s+[^<>]*?)?(\/?)>/iy

const MAX_SETTLED_PROTOCOL_CACHE = 128
const MAX_CACHEABLE_PROTOCOL_TEXT_LENGTH = 131_072
let hotSettledProtocolCache = new Map<string, readonly PhiProtocolSegment[]>()
let warmSettledProtocolCache = new Map<string, readonly PhiProtocolSegment[]>()

function cloneProtocolSegments(segments: readonly PhiProtocolSegment[]): PhiProtocolSegment[] {
  const out = new Array<PhiProtocolSegment>(segments.length)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    out[i] =
      seg.kind === 'text'
        ? { kind: 'text', text: seg.text }
        : {
            kind: 'protocol',
            tag: seg.tag,
            attributes: seg.attributes,
            body: seg.body
          }
  }
  return out
}

function lookupSettledProtocolCache(text: string): PhiProtocolSegment[] | undefined {
  if (text.length > MAX_CACHEABLE_PROTOCOL_TEXT_LENGTH) return undefined
  const hot = hotSettledProtocolCache.get(text)
  if (hot !== undefined) return cloneProtocolSegments(hot)
  const warm = warmSettledProtocolCache.get(text)
  if (warm !== undefined) {
    if (hotSettledProtocolCache.size >= MAX_SETTLED_PROTOCOL_CACHE) {
      warmSettledProtocolCache = hotSettledProtocolCache
      hotSettledProtocolCache = new Map()
    }
    hotSettledProtocolCache.set(text, warm)
    return cloneProtocolSegments(warm)
  }
  return undefined
}

function storeSettledProtocolCache(text: string, segments: readonly PhiProtocolSegment[]): void {
  if (text.length > MAX_CACHEABLE_PROTOCOL_TEXT_LENGTH) return
  if (hotSettledProtocolCache.size >= MAX_SETTLED_PROTOCOL_CACHE) {
    warmSettledProtocolCache = hotSettledProtocolCache
    hotSettledProtocolCache = new Map()
  }
  const snapshot = new Array<PhiProtocolSegment>(segments.length)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    snapshot[i] =
      seg.kind === 'text'
        ? { kind: 'text', text: seg.text }
        : {
            kind: 'protocol',
            tag: seg.tag,
            attributes: Object.freeze({ ...seg.attributes }),
            body: seg.body
          }
  }
  hotSettledProtocolCache.set(text, snapshot)
}

/**
 * Splits text into visible `text` segments and inspectable `protocol` segments,
 * stripping purely internal hidden `<phi_*>` directives.
 */
export function splitPhiProtocolSegments(
  text: string,
  options?: { readonly settled?: boolean }
): PhiProtocolSegment[] {
  if (!text) return []
  const settled = options?.settled !== false
  if (settled) {
    const cached = lookupSettledProtocolCache(text)
    if (cached !== undefined) return cached
  }
  if (!hasAsciiCaseInsensitivePhiPrefix(text)) {
    const plain: PhiProtocolSegment[] = [{ kind: 'text', text }]
    if (settled) storeSettledProtocolCache(text, plain)
    return plain
  }

  let fences: CharRange[] | null = null
  const getFences = (): readonly CharRange[] => (fences ??= scanFencedCodeRanges(text))
  const segments: PhiProtocolSegment[] = []
  let cursor = 0
  let searchFrom = 0
  let foundAny = false
  let lastWasInlineHidden = false

  while (searchFrom < text.length) {
    const candidateIdx = nextAsciiCaseInsensitivePhiOpenCandidate(text, searchFrom)
    if (candidateIdx === -1) break
    const fenceEnd = fenceEndAtOffset(getFences(), candidateIdx)
    if (fenceEnd !== -1) {
      searchFrom = fenceEnd
      continue
    }
    STICKY_OPEN_TAG_RE.lastIndex = candidateIdx
    const match = STICKY_OPEN_TAG_RE.exec(text)
    if (!match) {
      searchFrom = candidateIdx + 1
      continue
    }
    const openStart = candidateIdx

    const tag = match[1]!.toLowerCase()
    if (PASSTHROUGH_TAGS.has(tag) || isInsideInlineCodeSpan(text, openStart)) {
      searchFrom = openStart + match[0].length
      continue
    }

    const openEnd = openStart + match[0].length
    const selfClosing = match[3] === '/'
    const lineStart = text.lastIndexOf('\n', openStart - 1) + 1
    let isLineLeading = true
    for (let k = lineStart; k < openStart; k += 1) {
      const c = text.charCodeAt(k)
      if (c !== 32 && c !== 9 && c !== 13) {
        isLineLeading = false
        break
      }
    }

    const close = selfClosing
      ? { closeStart: openEnd, closeEnd: openEnd }
      : findBalancedClosingTag(text, tag, openEnd, getFences())

    if (!close) {
      const suppressUnclosed = isLineLeading && (!settled || HIDDEN_PHI_PROTOCOL_TAGS.has(tag))
      if (!suppressUnclosed) {
        searchFrom = openEnd
        continue
      }
      appendTextSegment(segments, text.slice(cursor, openStart), lastWasInlineHidden)
      foundAny = true
      cursor = text.length
      break
    }

    const gapBefore = text.slice(cursor, openStart)
    appendTextSegment(segments, gapBefore, lastWasInlineHidden && !gapBefore.includes('\n'))
    foundAny = true

    const hidden = HIDDEN_PHI_PROTOCOL_TAGS.has(tag)
    if (!hidden) {
      segments.push({
        kind: 'protocol',
        tag,
        attributes: parseAttributes(match[2]),
        body: text.slice(openEnd, close.closeStart).trim()
      })
    }

    lastWasInlineHidden =
      hidden && !isLineLeading && text.indexOf('\n', openStart) === -1
        ? true
        : hidden && !isLineLeading && !text.slice(openStart, close.closeEnd).includes('\n')
    cursor = close.closeEnd
    searchFrom = cursor
  }

  let endOffset = text.length
  if (!settled && cursor < text.length) {
    const partial = trimStreamingPartialTail(text, cursor, getFences())
    if (partial.trimmed) {
      endOffset = partial.sliceEnd
      foundAny = true
    }
  }

  if (!foundAny) {
    const passthrough: PhiProtocolSegment[] = [{ kind: 'text', text }]
    if (settled) storeSettledProtocolCache(text, passthrough)
    return passthrough
  }

  const remaining = text.slice(cursor, endOffset)
  appendTextSegment(segments, remaining, lastWasInlineHidden && !remaining.includes('\n'))
  if (settled) storeSettledProtocolCache(text, segments)
  return segments
}

const EMPTY_PROTOCOL_SEGMENTS: readonly PhiProtocolSegment[] = Object.freeze([])

function lineRangeHasOnlyClosedInlineCodePhiMentions(
  text: string,
  lineStart: number,
  lineEnd: number
): boolean {
  let idx = text.indexOf('<', lineStart)
  const limit = lineEnd - 4
  while (idx !== -1 && idx <= limit) {
    if (
      (text.charCodeAt(idx + 1) | 32) === 112 &&
      (text.charCodeAt(idx + 2) | 32) === 104 &&
      (text.charCodeAt(idx + 3) | 32) === 105
    ) {
      let i = lineStart
      let openTickLen = 0
      while (i < idx) {
        if (text.charCodeAt(i) === 96) {
          let run = 0
          while (i + run < idx && text.charCodeAt(i + run) === 96) run += 1
          if (openTickLen === 0) openTickLen = run
          else if (run === openTickLen) openTickLen = 0
          i += run
        } else {
          i += 1
        }
      }
      if (openTickLen === 0) return false
      let closed = false
      let j = idx + 4
      while (j < lineEnd) {
        if (text.charCodeAt(j) === 96) {
          let run = 0
          while (j + run < lineEnd && text.charCodeAt(j + run) === 96) run += 1
          if (run === openTickLen) {
            closed = true
            break
          }
          j += run
        } else {
          j += 1
        }
      }
      if (!closed) return false
    }
    idx = text.indexOf('<', idx + 1)
  }
  return true
}

function completedLinesAreProtocolInert(
  text: string,
  fromOffset: number,
  endExclusive: number
): boolean {
  let cursor = fromOffset
  while (cursor < endExclusive) {
    const nl = text.indexOf('\n', cursor)
    const lineEnd = nl === -1 || nl > endExclusive ? endExclusive : nl
    if (hasAsciiCaseInsensitivePhiPrefixFrom(text, cursor, lineEnd)) {
      if (!lineRangeHasOnlyClosedInlineCodePhiMentions(text, cursor, lineEnd)) return false
    }
    cursor = lineEnd + 1
  }
  return true
}

export interface StreamingProtocolCacheState {
  readonly source: string
  readonly verifiedSafeOffset: number
  readonly segments: readonly PhiProtocolSegment[]
}

/**
 * Incrementally resolves `<phi_*>` protocol segments during live streaming in O(delta)
 * when completed prefix lines contain no open protocol tags or code fences, falling back
 * to full `splitPhiProtocolSegments` whenever a protocol tag or code fence is active.
 *
 * Uses exact `content.startsWith(previous.source)` prefix verification (native V8 C++
 * `memcmp`, which also flattens `ConsString` ropes) so mid-stream reconciliation or
 * replacement updates that mutate content before `verifiedSafeOffset` can never leak
 * hidden `<phi_*>` directives via 3-character sampling collisions.
 */
export function resolveStreamingProtocolSegments(
  content: string,
  isStreaming: boolean,
  previous?: StreamingProtocolCacheState | null
): StreamingProtocolCacheState {
  if (!isStreaming) {
    return {
      source: content,
      verifiedSafeOffset: 0,
      segments: splitPhiProtocolSegments(content, { settled: true })
    }
  }
  if (!content) {
    return { source: '', verifiedSafeOffset: 0, segments: EMPTY_PROTOCOL_SEGMENTS }
  }
  if (previous && previous.source === content) {
    return previous
  }

  const prevLen = previous?.source.length ?? 0
  const canFastResume =
    previous !== null &&
    previous !== undefined &&
    previous.verifiedSafeOffset > 0 &&
    content.length >= prevLen &&
    content.startsWith(previous.source)

  if (canFastResume) {
    const scanStart = Math.max(0, previous.verifiedSafeOffset - 4)
    if (
      !content.includes('```', scanStart) &&
      !content.includes('~~~', scanStart) &&
      !hasAsciiCaseInsensitivePhiPrefixFrom(content, previous.verifiedSafeOffset)
    ) {
      const lastNl = content.lastIndexOf('\n')
      const nextSafe =
        lastNl >= previous.verifiedSafeOffset ? lastNl + 1 : previous.verifiedSafeOffset
      return {
        source: content,
        verifiedSafeOffset: nextSafe,
        segments: [{ kind: 'text', text: content }]
      }
    }
  }

  const segments = splitPhiProtocolSegments(content, { settled: false })
  let verifiedSafeOffset = 0
  if (
    segments.length === 1 &&
    segments[0].kind === 'text' &&
    segments[0].text === content &&
    !content.includes('```') &&
    !content.includes('~~~')
  ) {
    const lastNl = content.lastIndexOf('\n')
    if (lastNl > 0) {
      const baseVerified = canFastResume ? previous.verifiedSafeOffset : 0
      if (completedLinesAreProtocolInert(content, baseVerified, lastNl)) {
        verifiedSafeOffset = lastNl + 1
      }
    }
  }
  return { source: content, verifiedSafeOffset, segments }
}

/**
 * Strips all `<phi_*>` protocol blocks (except `<phi_agent_result>` and code blocks)
 * for plain-text contexts such as clipboard copy, edit drafts, or task previews.
 */
export function stripPhiProtocolBlocks(text: string): string {
  const segments = splitPhiProtocolSegments(text, { settled: true })
  let out = ''
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (seg.kind !== 'text') continue
    out = out ? `${out}\n\n${seg.text}` : seg.text
  }
  return out.trim()
}

function classifyCapabilitiesHeading(heading: string): CapabilitySectionKind {
  const lower = heading.toLowerCase()
  if (lower.startsWith('mcp')) return 'mcp'
  if (lower.startsWith('wrappers')) return 'wrappers'
  if (lower.startsWith('skills')) return 'skills'
  if (lower.startsWith('specialists')) return 'specialists'
  return 'other'
}

const MCP_CAPABILITY_RE = /^([^\s[]+?)\s+\[(native|activate|unavailable)\](?::\s*(.+))?$/i

function parseCapabilityBullet(
  line: string,
  sectionKind: CapabilitySectionKind
): ParsedCapabilityItem {
  const raw = line.slice(2).trim()
  if (sectionKind === 'mcp' && raw.includes('[')) {
    const mcpMatch = MCP_CAPABILITY_RE.exec(raw)
    if (mcpMatch) {
      const detail = mcpMatch[3]?.trim()
      return {
        name: mcpMatch[1]!,
        status: mcpMatch[2]!.toLowerCase() as CapabilityStatusBadge,
        ...(detail ? { detail } : {})
      }
    }
  }
  const dashIdx = raw.indexOf(' — ')
  if (dashIdx > 0) {
    return {
      name: raw.slice(0, dashIdx).trim(),
      detail: raw.slice(dashIdx + 3).trim()
    }
  }
  return { name: raw }
}

const MAX_CAPABILITIES_CACHE = 64
let hotCapabilitiesCache = new Map<string, readonly ParsedCapabilitySection[]>()
let warmCapabilitiesCache = new Map<string, readonly ParsedCapabilitySection[]>()

function shallowCloneCapabilitySections(
  sections: readonly ParsedCapabilitySection[]
): ParsedCapabilitySection[] {
  const out = new Array<ParsedCapabilitySection>(sections.length)
  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i]!
    out[i] = {
      kind: sec.kind,
      heading: sec.heading,
      items: sec.items.slice(),
      notes: sec.notes.slice()
    }
  }
  return out
}

/**
 * Parses the body of `<phi_capabilities>` into structured sections for rich component rendering.
 */
export function parseCapabilitiesBlock(body: string): ParsedCapabilitySection[] {
  if (!body) return []
  if (body.length <= 65_536) {
    const hot = hotCapabilitiesCache.get(body)
    if (hot !== undefined) return shallowCloneCapabilitySections(hot)
    const warm = warmCapabilitiesCache.get(body)
    if (warm !== undefined) {
      if (hotCapabilitiesCache.size >= MAX_CAPABILITIES_CACHE) {
        warmCapabilitiesCache = hotCapabilitiesCache
        hotCapabilitiesCache = new Map()
      }
      hotCapabilitiesCache.set(body, warm)
      return shallowCloneCapabilitySections(warm)
    }
  }

  const trimmed = body.trim()
  if (!trimmed) return []

  const blocks = trimmed.split(/\r?\n\s*\r?\n/)
  const sections: ParsedCapabilitySection[] = []
  let hasAnyItems = false

  for (let b = 0; b < blocks.length; b += 1) {
    const rawLines = blocks[b]!.split(/\r?\n/)
    const lines: string[] = []
    for (let l = 0; l < rawLines.length; l += 1) {
      const t = rawLines[l]!.trim()
      if (t) lines.push(t)
    }
    if (lines.length === 0) continue

    const first = lines[0]!
    const hasHeading = !first.startsWith('- ')
    const heading = hasHeading ? first : ''
    const kind = hasHeading ? classifyCapabilitiesHeading(heading) : 'other'
    const startIdx = hasHeading ? 1 : 0
    const items: ParsedCapabilityItem[] = []
    const notes: string[] = []

    for (let i = startIdx; i < lines.length; i += 1) {
      const line = lines[i]!
      if (line.startsWith('- ')) {
        items.push(parseCapabilityBullet(line, kind))
      } else {
        notes.push(line)
      }
    }

    if (items.length > 0) hasAnyItems = true
    sections.push({ kind, heading, items, notes })
  }

  const result = hasAnyItems ? sections : []
  if (body.length <= 65_536) {
    if (hotCapabilitiesCache.size >= MAX_CAPABILITIES_CACHE) {
      warmCapabilitiesCache = hotCapabilitiesCache
      hotCapabilitiesCache = new Map()
    }
    hotCapabilitiesCache.set(body, shallowCloneCapabilitySections(result))
  }
  return result
}
