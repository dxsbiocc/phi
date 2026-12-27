import { isInsideInlineCodeSpan } from './phiProtocolTags'

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonArray
export type JsonObject = { [key: string]: JsonValue }
export type JsonArray = JsonValue[]
export type JsonContainer = JsonObject | JsonArray

export function isJsonContainer(value: JsonValue): value is JsonContainer {
  return value !== null && typeof value === 'object'
}

function isWhitespaceCharCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

/**
 * Parses raw text as a structured JSON object or array.
 * Returns null for primitives, prose, markdown, or incomplete/truncated JSON.
 */
export function parseStructuredJson(text: string): JsonContainer | null {
  let start = 0
  while (start < text.length && isWhitespaceCharCode(text.charCodeAt(start))) start += 1
  let end = text.length
  while (end > start && isWhitespaceCharCode(text.charCodeAt(end - 1))) end -= 1
  if (end - start < 2) return null
  const first = text.charCodeAt(start)
  const last = text.charCodeAt(end - 1)
  const isObjectShape = first === 123 /* { */ && last === 125 /* } */
  const isArrayShape = first === 91 /* [ */ && last === 93 /* ] */
  if (!isObjectShape && !isArrayShape) return null
  const candidate = start === 0 && end === text.length ? text : text.slice(start, end)
  try {
    const parsed: unknown = JSON.parse(candidate)
    if (parsed !== null && typeof parsed === 'object') {
      return parsed as JsonContainer
    }
    return null
  } catch {
    return null
  }
}

export type StructuredContentSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'json'; value: JsonContainer; raw: string; label?: string }

const PHI_AGENT_RESULT_OPEN = '<phi_agent_result>'
const PHI_AGENT_RESULT_CLOSE = '</phi_agent_result>'
const PHI_AGENT_RESULT_LABEL = 'JSON · Agent Result'

type LineSpan = {
  start: number
  end: number
  lineEnd: number
}

function scanLineSpans(text: string): LineSpan[] {
  const lines: LineSpan[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code !== 10 && code !== 13) continue
    const end = i
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++
    lines.push({ start, end, lineEnd: i + 1 })
    start = i + 1
  }
  if (start < text.length) {
    lines.push({ start, end: text.length, lineEnd: text.length })
  }
  return lines
}

function isNonTrivialJsonContainer(value: JsonContainer): boolean {
  if (Array.isArray(value)) {
    return (
      value.length >= 2 ||
      value.some((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    )
  }
  return Object.keys(value).length >= 1
}

function parseFenceOpen(
  trimmedStart: string
): { char: '`' | '~'; length: number; lang: string } | null {
  const first = trimmedStart[0]
  if (first !== '`' && first !== '~') return null
  let length = 0
  while (length < trimmedStart.length && trimmedStart[length] === first) {
    length++
  }
  if (length < 3) return null
  const info = trimmedStart.slice(length).trim()
  if (first === '`' && info.includes('`')) return null
  let langEnd = 0
  while (langEnd < info.length && info[langEnd] !== ' ' && info[langEnd] !== '\t') {
    langEnd++
  }
  return { char: first, length, lang: info.slice(0, langEnd).toLowerCase() }
}

function isFenceClose(trimmed: string, fenceChar: '`' | '~', minLength: number): boolean {
  if (trimmed.length < minLength) return false
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return false
  }
  return true
}

function hasFenceIndent(text: string, line: LineSpan): boolean {
  let spaces = 0
  for (let i = line.start; i < line.end; i++) {
    const code = text.charCodeAt(i)
    if (code === 32) {
      spaces++
      if (spaces > 3) return false
    } else if (code === 9) {
      return false
    } else {
      return true
    }
  }
  return false
}

function findFenceClose(
  text: string,
  lines: LineSpan[],
  startLineIdx: number,
  fenceChar: '`' | '~',
  minLength: number
): number {
  for (let j = startLineIdx + 1; j < lines.length; j++) {
    if (!hasFenceIndent(text, lines[j]!)) continue
    const closeTrimmed = text.slice(lines[j]!.start, lines[j]!.end).trim()
    if (isFenceClose(closeTrimmed, fenceChar, minLength)) return j
  }
  return -1
}

function advanceJsonString(text: string, startPos: number): number {
  let escaped = false
  for (let pos = startPos + 1; pos < text.length; pos++) {
    const code = text.charCodeAt(pos)
    if (escaped) {
      escaped = false
    } else if (code === 92 /* \ */) {
      escaped = true
    } else if (code === 34 /* " */) {
      return pos
    } else if (code === 10 || code === 13) {
      return -1
    }
  }
  return -1
}

function isValidJsonContainerStart(text: string, openOffset: number): boolean {
  const open = text.charCodeAt(openOffset)
  let pos = openOffset + 1
  while (pos < text.length && isWhitespaceCharCode(text.charCodeAt(pos))) pos++
  if (pos >= text.length) return false
  const next = text.charCodeAt(pos)
  if (open === 123 /* { */) return next === 34 /* " */ || next === 125 /* } */
  return (
    next === 34 ||
    next === 123 ||
    next === 91 ||
    next === 93 ||
    next === 45 ||
    next === 116 ||
    next === 102 ||
    next === 110 ||
    (next >= 48 && next <= 57)
  )
}

function matchJsonKeywordEnd(text: string, pos: number): number {
  const code = text.charCodeAt(pos)
  if (code === 116 && text.startsWith('true', pos)) return pos + 3
  if (code === 102 && text.startsWith('false', pos)) return pos + 4
  if (code === 110 && text.startsWith('null', pos)) return pos + 3
  return -1
}

function isJsonNumberOrPunctCode(code: number): boolean {
  return (
    code === 58 /* : */ ||
    code === 44 /* , */ ||
    code === 45 /* - */ ||
    code === 43 /* + */ ||
    code === 46 /* . */ ||
    code === 101 /* e */ ||
    code === 69 /* E */ ||
    (code >= 48 && code <= 57) ||
    isWhitespaceCharCode(code)
  )
}

function advanceJsonValueChar(
  text: string,
  pos: number,
  stack: Array<125 | 93>
): { nextPos: number; done: boolean } | null {
  const code = text.charCodeAt(pos)
  if (code === 34 /* " */) {
    const end = advanceJsonString(text, pos)
    return end === -1 ? null : { nextPos: end, done: false }
  }
  if (code === 123 /* { */ || code === 91 /* [ */) {
    stack.push(code === 123 ? 125 : 93)
    return { nextPos: pos, done: false }
  }
  if (code === 125 /* } */ || code === 93 /* ] */) {
    if (stack.pop() !== code) return null
    return { nextPos: pos, done: stack.length === 0 }
  }
  if (code === 116 || code === 102 || code === 110) {
    const end = matchJsonKeywordEnd(text, pos)
    return end === -1 ? null : { nextPos: end, done: false }
  }
  return isJsonNumberOrPunctCode(code) ? { nextPos: pos, done: false } : null
}

function findBalancedJsonEnd(
  text: string,
  lines: LineSpan[],
  startLineIdx: number,
  openOffset: number
): { closeOffset: number; closeLineIdx: number } | null {
  if (!isValidJsonContainerStart(text, openOffset)) return null
  const stack: Array<125 | 93> = []
  let closeLineIdx = startLineIdx

  for (let pos = openOffset; pos < text.length; pos++) {
    while (closeLineIdx < lines.length && pos >= lines[closeLineIdx]!.lineEnd) {
      closeLineIdx++
    }
    const step = advanceJsonValueChar(text, pos, stack)
    if (!step) return null
    pos = step.nextPos
    if (step.done) return { closeOffset: pos, closeLineIdx }
  }
  return null
}

function tryScanFencedBlock(
  text: string,
  lines: LineSpan[],
  lineIdx: number,
  trimmedStart: string
): { nextLineIdx: number; jsonSegment: StructuredContentSegment | null } | null {
  if (!hasFenceIndent(text, lines[lineIdx]!)) return null
  const fence = parseFenceOpen(trimmedStart)
  if (!fence) return null

  const closeIdx = findFenceClose(text, lines, lineIdx, fence.char, fence.length)
  if (closeIdx === -1) {
    return { nextLineIdx: lines.length, jsonSegment: null }
  }
  if (fence.lang !== 'json') {
    return { nextLineIdx: closeIdx + 1, jsonSegment: null }
  }
  const bodyStart = lines[lineIdx + 1]?.start ?? lines[lineIdx]!.lineEnd
  const body = text.slice(bodyStart, lines[closeIdx]!.start)
  const parsed = parseStructuredJson(body)
  if (!parsed || !isNonTrivialJsonContainer(parsed)) {
    return { nextLineIdx: closeIdx + 1, jsonSegment: null }
  }
  return {
    nextLineIdx: closeIdx + 1,
    jsonSegment: { kind: 'json', value: parsed, raw: body.trim() }
  }
}

function tryScanUnfencedJsonBlock(
  text: string,
  lines: LineSpan[],
  lineIdx: number,
  trimmedStart: string
): { nextLineIdx: number; jsonSegment: StructuredContentSegment } | null {
  if (!trimmedStart.startsWith('{') && !trimmedStart.startsWith('[')) return null

  const openOffset = lines[lineIdx]!.end - trimmedStart.length
  const balanced = findBalancedJsonEnd(text, lines, lineIdx, openOffset)
  if (!balanced) return null

  const trailing = text.slice(balanced.closeOffset + 1, lines[balanced.closeLineIdx]!.end)
  if (trailing.trim() !== '') return null

  const candidate = text.slice(openOffset, balanced.closeOffset + 1)
  const parsed = parseStructuredJson(candidate)
  if (!parsed || !isNonTrivialJsonContainer(parsed)) return null

  return {
    nextLineIdx: balanced.closeLineIdx + 1,
    jsonSegment: { kind: 'json', value: parsed, raw: candidate.trim() }
  }
}

function isBlankLineSpan(text: string, span: LineSpan): boolean {
  for (let i = span.start; i < span.end; i += 1) {
    const c = text.charCodeAt(i)
    if (c !== 32 && c !== 9) return false
  }
  return true
}

function flushMarkdownSlice(
  text: string,
  lines: LineSpan[],
  startLine: number,
  endLineExclusive: number,
  segments: StructuredContentSegment[]
): void {
  let first = startLine
  let last = endLineExclusive - 1
  while (first <= last && isBlankLineSpan(text, lines[first]!)) {
    first++
  }
  while (last >= first && isBlankLineSpan(text, lines[last]!)) {
    last--
  }
  if (first > last) return
  const slice = text.slice(lines[first]!.start, lines[last]!.end)
  const prev = segments[segments.length - 1]
  if (prev && prev.kind === 'markdown') {
    prev.text = `${prev.text}\n\n${slice}`
  } else {
    segments.push({ kind: 'markdown', text: slice })
  }
}

function appendCoalescedSegments(
  target: StructuredContentSegment[],
  incoming: readonly StructuredContentSegment[]
): void {
  for (const seg of incoming) {
    const prev = target[target.length - 1]
    if (seg.kind === 'markdown' && prev?.kind === 'markdown') {
      prev.text = `${prev.text}\n\n${seg.text}`
    } else {
      target.push(seg)
    }
  }
}

function unwrapOptionalJsonFence(body: string): string {
  const trimmed = body.trim()
  if (!trimmed.startsWith('```') && !trimmed.startsWith('~~~')) return trimmed
  const match =
    /^(?:`{3,}|~{3,})[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n(?:`{3,}|~{3,})[ \t]*$/i.exec(trimmed)
  return match ? match[1]!.trim() : trimmed
}

function hasCaseInsensitiveAsciiInRange(
  text: string,
  start: number,
  end: number,
  lowerNeedle: string
): number {
  const needleLen = lowerNeedle.length
  const limit = end - needleLen
  const firstChar = lowerNeedle.charCodeAt(0)
  for (let i = start; i <= limit; i += 1) {
    const c0 = text.charCodeAt(i)
    if (c0 !== firstChar && (c0 | 32) !== firstChar) continue
    let matched = true
    for (let k = 1; k < needleLen; k += 1) {
      const ck = text.charCodeAt(i + k)
      const nk = lowerNeedle.charCodeAt(k)
      if (ck !== nk && (ck | 32) !== nk) {
        matched = false
        break
      }
    }
    if (matched) return i
  }
  return -1
}

/**
 * Zero-allocation check for whether `text` contains a ```json or ~~~json fence
 * starting at or after `fromOffset`, avoiding `scanLineSpans` allocations on
 * responses containing only ```ts / ```python / ```bash code blocks.
 */
function hasJsonFenceMarkerFrom(text: string, fromOffset: number, marker: '```' | '~~~'): boolean {
  const fenceCode = marker.charCodeAt(0)
  const len = text.length
  let idx = text.indexOf(marker, fromOffset)
  while (idx !== -1) {
    let p = idx + 3
    while (p < len && text.charCodeAt(p) === fenceCode) p += 1
    while (p < len && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p += 1
    if (
      p + 4 <= len &&
      (text.charCodeAt(p) | 32) === 106 /* j */ &&
      (text.charCodeAt(p + 1) | 32) === 115 /* s */ &&
      (text.charCodeAt(p + 2) | 32) === 111 /* o */ &&
      (text.charCodeAt(p + 3) | 32) === 110 /* n */
    ) {
      const after = p + 4 < len ? text.charCodeAt(p + 4) : 10
      if (after === 10 || after === 13 || after === 32 || after === 9) return true
    }
    idx = text.indexOf(marker, p)
  }
  return false
}

function hasLineLeadingBraceOrBracketFrom(text: string, fromOffset: number): boolean {
  const hasCr = text.indexOf('\r', fromOffset) !== -1
  let lineStart = fromOffset
  const len = text.length
  while (lineStart < len) {
    let p = lineStart
    while (p < len && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p += 1
    if (p < len) {
      const ch = text.charCodeAt(p)
      if (ch === 123 /* { */ || ch === 91 /* [ */) return true
    }
    const nl = text.indexOf('\n', lineStart)
    if (!hasCr) {
      if (nl === -1) break
      lineStart = nl + 1
      continue
    }
    const cr = text.indexOf('\r', lineStart)
    if (nl === -1 && cr === -1) break
    if (cr !== -1 && (nl === -1 || cr < nl)) {
      lineStart = cr + 1 < len && text.charCodeAt(cr + 1) === 10 ? cr + 2 : cr + 1
    } else {
      lineStart = nl + 1
    }
  }
  return false
}

function hasAnyStreamingFenceOrJsonCandidateFrom(text: string, fromOffset: number): boolean {
  if (
    text.indexOf('<', fromOffset) !== -1 &&
    hasCaseInsensitiveAsciiInRange(text, fromOffset, text.length, PHI_AGENT_RESULT_OPEN) !== -1
  ) {
    return true
  }
  const fenceScanStart = Math.max(0, fromOffset - 4)
  if (text.includes('```', fenceScanStart) || text.includes('~~~', fenceScanStart)) {
    return true
  }
  return hasLineLeadingBraceOrBracketFrom(text, fromOffset)
}

function hasActualStructuredJsonCandidate(text: string): boolean {
  if (
    text.includes('<') &&
    hasCaseInsensitiveAsciiInRange(text, 0, text.length, PHI_AGENT_RESULT_OPEN) !== -1
  ) {
    return true
  }
  if (hasJsonFenceMarkerFrom(text, 0, '```') || hasJsonFenceMarkerFrom(text, 0, '~~~')) {
    return true
  }
  return hasLineLeadingBraceOrBracketFrom(text, 0)
}

export interface StreamingStructuredJsonCacheState {
  readonly source: string
  readonly verifiedSafeOffset: number
  readonly segments: StructuredContentSegment[]
}

/**
 * Incrementally resolves structured JSON / `<phi_agent_result>` segments in O(delta)
 * during live streaming when completed prefix lines contain pure Markdown prose,
 * falling back to full `splitStructuredJsonSegments` whenever any JSON / fence / tag candidate appears.
 *
 * Uses exact `text.startsWith(previous.source)` prefix verification so mid-stream
 * reconciliation or replacement updates that alter content before `verifiedSafeOffset`
 * can never bypass `<phi_agent_result>` or JSON extraction via 3-char sampling collisions.
 */
export function resolveStreamingStructuredJsonSegments(
  text: string,
  isStreaming: boolean,
  previous?: StreamingStructuredJsonCacheState | null
): StreamingStructuredJsonCacheState {
  if (!isStreaming) {
    return {
      source: text,
      verifiedSafeOffset: 0,
      segments: splitStructuredJsonSegments(text, { settled: true })
    }
  }
  if (!text) {
    return { source: '', verifiedSafeOffset: 0, segments: [] }
  }
  if (previous && previous.source === text) {
    return previous
  }
  const prevLen = previous?.source.length ?? 0
  const canFastResume =
    previous !== null &&
    previous !== undefined &&
    previous.verifiedSafeOffset > 0 &&
    text.length >= prevLen &&
    text.startsWith(previous.source)

  if (canFastResume) {
    let firstNonWs = 0
    while (firstNonWs < text.length && isWhitespaceCharCode(text.charCodeAt(firstNonWs))) {
      firstNonWs += 1
    }
    const lead = firstNonWs < text.length ? text.charCodeAt(firstNonWs) : 0
    if (
      lead !== 123 &&
      lead !== 91 &&
      !hasAnyStreamingFenceOrJsonCandidateFrom(text, previous.verifiedSafeOffset)
    ) {
      const lastNl = text.lastIndexOf('\n')
      const nextSafe =
        lastNl >= previous.verifiedSafeOffset ? lastNl + 1 : previous.verifiedSafeOffset
      return {
        source: text,
        verifiedSafeOffset: nextSafe,
        segments: [{ kind: 'markdown', text }]
      }
    }
  }

  const segments = splitStructuredJsonSegments(text, { settled: false })
  let verifiedSafeOffset = 0
  if (
    segments.length === 1 &&
    segments[0]!.kind === 'markdown' &&
    segments[0]!.text === text &&
    !hasAnyStreamingFenceOrJsonCandidateFrom(text, 0)
  ) {
    const lastNl = text.lastIndexOf('\n')
    if (lastNl > 0) {
      verifiedSafeOffset = lastNl + 1
    }
  }
  return { source: text, verifiedSafeOffset, segments }
}

function findPhiAgentResultOpenInLine(line: string): number {
  let searchFrom = 0
  while (searchFrom < line.length) {
    const idx = hasCaseInsensitiveAsciiInRange(line, searchFrom, line.length, PHI_AGENT_RESULT_OPEN)
    if (idx === -1) return -1
    if (!isInsideInlineCodeSpan(line, idx)) return idx
    searchFrom = idx + PHI_AGENT_RESULT_OPEN.length
  }
  return -1
}

function looksLikeStreamingPhiAgentPayload(restText: string): boolean {
  const trimmed = restText.trimStart()
  if (trimmed.length === 0) return true
  const first = trimmed[0]
  return first === '{' || first === '[' || first === '`' || first === '~'
}

function tryScanPhiAgentResultBlock(
  text: string,
  lines: LineSpan[],
  lineIdx: number,
  settled: boolean
): { nextLineIdx: number; segments: StructuredContentSegment[] } | null {
  const span = lines[lineIdx]!
  if (hasCaseInsensitiveAsciiInRange(text, span.start, span.end, PHI_AGENT_RESULT_OPEN) === -1) {
    return null
  }
  const lineText = text.slice(span.start, span.end)
  const openInLine = findPhiAgentResultOpenInLine(lineText)
  if (openInLine === -1) return null

  const emitted: StructuredContentSegment[] = []
  const leadingOnLine = lineText.slice(0, openInLine).trim()
  if (leadingOnLine) {
    emitted.push({ kind: 'markdown', text: leadingOnLine })
  }

  const openOffset = span.start + openInLine
  const bodyStart = openOffset + PHI_AGENT_RESULT_OPEN.length
  const closeAbs = hasCaseInsensitiveAsciiInRange(
    text,
    bodyStart,
    text.length,
    PHI_AGENT_RESULT_CLOSE
  )

  // Streaming / unclosed envelope: while streaming, suppress raw XML tag and partial JSON when the
  // trailing text looks like an in-flight JSON payload. On settled/truncated text, render the
  // unwrapped body as markdown so truncated or aborted reports never render blank.
  if (closeAbs === -1) {
    const trailing = text.slice(bodyStart)
    if (!looksLikeStreamingPhiAgentPayload(trailing)) return null
    if (settled) {
      const fallback = trailing.trim()
      if (fallback) emitted.push({ kind: 'markdown', text: fallback })
    }
    return { nextLineIdx: lines.length, segments: emitted }
  }

  const closeOffset = closeAbs
  const closeEnd = closeOffset + PHI_AGENT_RESULT_CLOSE.length
  let closeLineIdx = lineIdx
  while (closeLineIdx < lines.length && closeEnd > lines[closeLineIdx]!.lineEnd) {
    closeLineIdx++
  }

  const unwrapped = unwrapOptionalJsonFence(text.slice(bodyStart, closeOffset))
  const parsed = parseStructuredJson(unwrapped)
  if (parsed) {
    emitted.push({
      kind: 'json',
      value: parsed,
      raw: unwrapped,
      label: PHI_AGENT_RESULT_LABEL
    })
  } else if (unwrapped) {
    emitted.push({ kind: 'markdown', text: unwrapped })
  }

  const trailingOnLine = text.slice(closeEnd, lines[closeLineIdx]?.end ?? closeEnd).trim()
  if (trailingOnLine) {
    emitted.push({ kind: 'markdown', text: trailingOnLine })
  }

  return {
    nextLineIdx: closeLineIdx + 1,
    segments: emitted
  }
}

const MAX_SETTLED_JSON_SEGMENT_CACHE = 128
const MAX_CACHEABLE_JSON_TEXT_LENGTH = 131_072
let hotSettledJsonCache = new Map<string, readonly StructuredContentSegment[]>()
let warmSettledJsonCache = new Map<string, readonly StructuredContentSegment[]>()

function cloneStructuredSegments(
  segments: readonly StructuredContentSegment[]
): StructuredContentSegment[] {
  const out = new Array<StructuredContentSegment>(segments.length)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    out[i] = seg.kind === 'markdown' ? { kind: 'markdown', text: seg.text } : { ...seg }
  }
  return out
}

function lookupSettledJsonCache(text: string): StructuredContentSegment[] | undefined {
  if (text.length > MAX_CACHEABLE_JSON_TEXT_LENGTH) return undefined
  const hot = hotSettledJsonCache.get(text)
  if (hot !== undefined) return cloneStructuredSegments(hot)
  const warm = warmSettledJsonCache.get(text)
  if (warm !== undefined) {
    if (hotSettledJsonCache.size >= MAX_SETTLED_JSON_SEGMENT_CACHE) {
      warmSettledJsonCache = hotSettledJsonCache
      hotSettledJsonCache = new Map()
    }
    hotSettledJsonCache.set(text, warm)
    return cloneStructuredSegments(warm)
  }
  return undefined
}

function storeSettledJsonCache(text: string, segments: readonly StructuredContentSegment[]): void {
  if (text.length > MAX_CACHEABLE_JSON_TEXT_LENGTH) return
  if (hotSettledJsonCache.size >= MAX_SETTLED_JSON_SEGMENT_CACHE) {
    warmSettledJsonCache = hotSettledJsonCache
    hotSettledJsonCache = new Map()
  }
  hotSettledJsonCache.set(text, cloneStructuredSegments(segments))
}

/**
 * Splits mixed markdown/JSON content into ordered markdown and structured JSON segments
 * using a single-pass line scanner over `<phi_agent_result>` envelopes, fenced `json` blocks,
 * and unfenced block-level JSON.
 */
export function splitStructuredJsonSegments(
  text: string,
  options?: { readonly settled?: boolean }
): StructuredContentSegment[] {
  if (!text) return []
  const settled = options?.settled === true
  if (settled) {
    const cached = lookupSettledJsonCache(text)
    if (cached !== undefined) return cached
  }

  const whole = parseStructuredJson(text)
  if (whole) {
    const single: StructuredContentSegment[] = [{ kind: 'json', value: whole, raw: text.trim() }]
    if (settled) storeSettledJsonCache(text, single)
    return single
  }

  if (!hasActualStructuredJsonCandidate(text)) {
    const passthrough: StructuredContentSegment[] = [{ kind: 'markdown', text }]
    if (settled) storeSettledJsonCache(text, passthrough)
    return passthrough
  }

  const lines = scanLineSpans(text)
  const segments: StructuredContentSegment[] = []
  let mdStartLine = 0
  let foundStructured = false

  let i = 0
  while (i < lines.length) {
    const span = lines[i]!
    const agentResult = tryScanPhiAgentResultBlock(text, lines, i, settled)
    if (agentResult) {
      flushMarkdownSlice(text, lines, mdStartLine, i, segments)
      appendCoalescedSegments(segments, agentResult.segments)
      foundStructured = true
      i = agentResult.nextLineIdx
      mdStartLine = i
      continue
    }

    let firstNonWs = span.start
    while (
      firstNonWs < span.end &&
      (text.charCodeAt(firstNonWs) === 32 || text.charCodeAt(firstNonWs) === 9)
    ) {
      firstNonWs += 1
    }
    if (firstNonWs < span.end) {
      const leadCode = text.charCodeAt(firstNonWs)
      if (leadCode === 96 /* ` */ || leadCode === 126 /* ~ */) {
        const trimmedStart = text.slice(firstNonWs, span.end)
        const fenced = tryScanFencedBlock(text, lines, i, trimmedStart)
        if (fenced) {
          if (fenced.jsonSegment) {
            flushMarkdownSlice(text, lines, mdStartLine, i, segments)
            segments.push(fenced.jsonSegment)
            foundStructured = true
            mdStartLine = fenced.nextLineIdx
          }
          i = fenced.nextLineIdx
          continue
        }
      } else if (leadCode === 123 /* { */ || leadCode === 91 /* [ */) {
        const trimmedStart = text.slice(firstNonWs, span.end)
        const unfenced = tryScanUnfencedJsonBlock(text, lines, i, trimmedStart)
        if (unfenced) {
          flushMarkdownSlice(text, lines, mdStartLine, i, segments)
          segments.push(unfenced.jsonSegment)
          foundStructured = true
          i = unfenced.nextLineIdx
          mdStartLine = i
          continue
        }
      }
    }

    i++
  }

  if (!foundStructured) {
    const passthrough: StructuredContentSegment[] = [{ kind: 'markdown', text }]
    if (settled) storeSettledJsonCache(text, passthrough)
    return passthrough
  }

  flushMarkdownSlice(text, lines, mdStartLine, lines.length, segments)
  if (settled) storeSettledJsonCache(text, segments)
  return segments
}

export function jsonContainerSummary(value: JsonContainer): {
  kind: 'object' | 'array'
  count: number
} {
  if (Array.isArray(value)) return { kind: 'array', count: value.length }
  return { kind: 'object', count: Object.keys(value).length }
}

export function hasNestedContainers(value: JsonContainer): boolean {
  const values = Array.isArray(value) ? value : Object.values(value)
  return values.some((item) => {
    if (!isJsonContainer(item)) return false
    return Array.isArray(item) ? item.length > 0 : Object.keys(item).length > 0
  })
}
