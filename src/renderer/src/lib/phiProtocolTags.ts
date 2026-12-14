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

type LineSpan = { start: number; end: number; lineEnd: number }
type CharRange = { start: number; end: number }

const OPEN_TAG_PATTERN = /<(phi_[a-z][a-z0-9_]*)(\s+[^<>]*?)?(\/?)>/gi
const STREAMING_PARTIAL_OPEN_RE = /^<phi(?:_[a-z0-9_]*)?(?:\s+[^<>]*)?$/i

function scanLineSpans(text: string): LineSpan[] {
  const lines: LineSpan[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== '\n' && ch !== '\r') continue
    const end = i
    if (ch === '\r' && text[i + 1] === '\n') i++
    lines.push({ start, end, lineEnd: i + 1 })
    start = i + 1
  }
  if (start < text.length) {
    lines.push({ start, end: text.length, lineEnd: text.length })
  }
  return lines
}

function hasFenceIndent(text: string, line: LineSpan): boolean {
  let spaces = 0
  for (let i = line.start; i < line.end; i++) {
    const ch = text[i]
    if (ch === ' ') {
      spaces++
      if (spaces > 3) return false
    } else if (ch === '\t') {
      return false
    } else {
      return true
    }
  }
  return false
}

function parseFenceOpen(trimmedStart: string): { char: '`' | '~'; length: number } | null {
  const first = trimmedStart[0]
  if (first !== '`' && first !== '~') return null
  let length = 0
  while (length < trimmedStart.length && trimmedStart[length] === first) length++
  if (length < 3) return null
  const info = trimmedStart.slice(length).trim()
  if (first === '`' && info.includes('`')) return null
  return { char: first, length }
}

function isFenceClose(trimmed: string, fenceChar: '`' | '~', minLength: number): boolean {
  if (trimmed.length < minLength) return false
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return false
  }
  return true
}

function scanFencedCodeRanges(text: string): CharRange[] {
  const lines = scanLineSpans(text)
  const ranges: CharRange[] = []
  let i = 0
  while (i < lines.length) {
    if (!hasFenceIndent(text, lines[i])) {
      i++
      continue
    }
    const fence = parseFenceOpen(text.slice(lines[i].start, lines[i].end).trimStart())
    if (!fence) {
      i++
      continue
    }
    let closeIdx = -1
    for (let j = i + 1; j < lines.length; j++) {
      if (!hasFenceIndent(text, lines[j])) continue
      if (isFenceClose(text.slice(lines[j].start, lines[j].end).trim(), fence.char, fence.length)) {
        closeIdx = j
        break
      }
    }
    ranges.push({
      start: lines[i].start,
      end: closeIdx === -1 ? text.length : lines[closeIdx].lineEnd
    })
    i = closeIdx === -1 ? lines.length : closeIdx + 1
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

function isInsideInlineCodeSpan(text: string, offset: number): boolean {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  const lineEndRaw = text.indexOf('\n', offset)
  const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw
  const target = offset - lineStart
  let i = 0
  let openTickLen = 0
  while (i < target) {
    if (text[lineStart + i] === '`') {
      let run = 0
      while (i + run < target && text[lineStart + i + run] === '`') run++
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
    if (text[j] === '`') {
      let run = 0
      while (j + run < lineEnd && text[j + run] === '`') run++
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

function findBalancedClosingTag(
  text: string,
  tag: string,
  fromOffset: number,
  fences: readonly CharRange[]
): { closeStart: number; closeEnd: number } | null {
  const tokenRe = new RegExp(`<(/?)${tag}(?:\\s+[^<>]*?)?\\s*(/?)>`, 'gi')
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
  if (!raw.includes('\n') && !raw.includes('\r')) return raw.trim()
  const trimmed = raw.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '')
  return trimmed.trim() ? trimmed : ''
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
  const tail = text.slice(cursor)
  const lastNl = tail.lastIndexOf('\n')
  const lineOffset = cursor + (lastNl === -1 ? 0 : lastNl + 1)
  if (fenceEndAtOffset(fences, lineOffset) !== -1) {
    return { sliceEnd: text.length, trimmed: false }
  }
  const lastLine = text.slice(lineOffset).trim()
  if (!STREAMING_PARTIAL_OPEN_RE.test(lastLine)) {
    return { sliceEnd: text.length, trimmed: false }
  }
  return { sliceEnd: lineOffset, trimmed: true }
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
  if (!/<phi/i.test(text)) {
    return [{ kind: 'text', text }]
  }

  const fences = scanFencedCodeRanges(text)
  const segments: PhiProtocolSegment[] = []
  const openRe = new RegExp(OPEN_TAG_PATTERN.source, 'gi')
  let cursor = 0
  let foundAny = false
  let lastWasInlineHidden = false

  let match: RegExpExecArray | null
  while ((match = openRe.exec(text)) !== null) {
    const openStart = match.index
    const fenceEnd = fenceEndAtOffset(fences, openStart)
    if (fenceEnd !== -1) {
      openRe.lastIndex = fenceEnd
      continue
    }

    const tag = match[1].toLowerCase()
    if (PASSTHROUGH_TAGS.has(tag) || isInsideInlineCodeSpan(text, openStart)) continue

    const openEnd = openStart + match[0].length
    const selfClosing = match[3] === '/'
    const lineStart = text.lastIndexOf('\n', openStart - 1) + 1
    const isLineLeading = text.slice(lineStart, openStart).trim() === ''

    const close = selfClosing
      ? { closeStart: openEnd, closeEnd: openEnd }
      : findBalancedClosingTag(text, tag, openEnd, fences)

    if (!close) {
      const suppressUnclosed = isLineLeading && (!settled || HIDDEN_PHI_PROTOCOL_TAGS.has(tag))
      if (!suppressUnclosed) continue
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
      hidden && !isLineLeading && !text.slice(openStart, close.closeEnd).includes('\n')
    cursor = close.closeEnd
    openRe.lastIndex = cursor
  }

  let endOffset = text.length
  if (!settled && cursor < text.length) {
    const partial = trimStreamingPartialTail(text, cursor, fences)
    if (partial.trimmed) {
      endOffset = partial.sliceEnd
      foundAny = true
    }
  }

  if (!foundAny) {
    return [{ kind: 'text', text }]
  }

  const remaining = text.slice(cursor, endOffset)
  appendTextSegment(segments, remaining, lastWasInlineHidden && !remaining.includes('\n'))
  return segments
}

/**
 * Strips all `<phi_*>` protocol blocks (except `<phi_agent_result>` and code blocks)
 * for plain-text contexts such as clipboard copy, edit drafts, or task previews.
 */
export function stripPhiProtocolBlocks(text: string): string {
  const segments = splitPhiProtocolSegments(text, { settled: true })
  return segments
    .filter((segment): segment is { kind: 'text'; text: string } => segment.kind === 'text')
    .map((segment) => segment.text)
    .join('\n\n')
    .trim()
}

function classifyCapabilitiesHeading(heading: string): CapabilitySectionKind {
  const lower = heading.toLowerCase()
  if (lower.startsWith('mcp')) return 'mcp'
  if (lower.startsWith('wrappers')) return 'wrappers'
  if (lower.startsWith('skills')) return 'skills'
  if (lower.startsWith('specialists')) return 'specialists'
  return 'other'
}

function parseCapabilityBullet(
  line: string,
  sectionKind: CapabilitySectionKind
): ParsedCapabilityItem {
  const raw = line.replace(/^-\s+/, '').trim()
  if (sectionKind === 'mcp') {
    const mcpMatch = /^([^\s[]+?)\s+\[(native|activate|unavailable)\](?::\s*(.+))?$/i.exec(raw)
    if (mcpMatch) {
      return {
        name: mcpMatch[1],
        status: mcpMatch[2].toLowerCase() as CapabilityStatusBadge,
        ...(mcpMatch[3]?.trim() ? { detail: mcpMatch[3].trim() } : {})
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

/**
 * Parses the body of `<phi_capabilities>` into structured sections for rich component rendering.
 */
export function parseCapabilitiesBlock(body: string): ParsedCapabilitySection[] {
  const trimmed = body.trim()
  if (!trimmed) return []

  const blocks = trimmed.split(/\r?\n\s*\r?\n/)
  const sections: ParsedCapabilitySection[] = []

  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (lines.length === 0) continue

    const first = lines[0]
    const hasHeading = !first.startsWith('- ')
    const heading = hasHeading ? first : ''
    const kind = hasHeading ? classifyCapabilitiesHeading(heading) : 'other'
    const itemLines = hasHeading ? lines.slice(1) : lines
    const items: ParsedCapabilityItem[] = []
    const notes: string[] = []

    for (const line of itemLines) {
      if (line.startsWith('- ')) {
        items.push(parseCapabilityBullet(line, kind))
      } else {
        notes.push(line)
      }
    }

    sections.push({ kind, heading, items, notes })
  }

  return sections.some((section) => section.items.length > 0) ? sections : []
}
