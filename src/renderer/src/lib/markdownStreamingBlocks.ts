/**
 * Splits a Markdown document into top-level blocks at safe blank-line boundaries so
 * streaming assistant messages only re-parse the trailing active block while completed
 * prefix blocks stay memoized.
 *
 * When any construct could create cross-block dependencies (reference link definitions,
 * footnotes) or when the text is small / inline, returns `[text]` so single-pass parsing
 * runs unchanged.
 */

export const MIN_STREAMING_MARKDOWN_SPLIT_LENGTH = 400

export interface SplitMarkdownBlocksOptions {
  /** Never split inline Markdown fragments. */
  inline?: boolean
  /** Minimum character length before block splitting engages (defaults to 400). */
  minLength?: number
}

type BlockKind = 'none' | 'list' | 'indented' | 'other'
type ListKind = 'ul' | 'ol' | null

interface FenceState {
  char: '`' | '~'
  length: number
  indentedAllowed: boolean
}

interface HtmlBlockState {
  kind: 'comment' | 'tag'
  tagName?: string
  depth: number
}

interface ScanState {
  source: string
  blocks: string[]
  fence: FenceState | null
  inMathBlock: boolean
  html: HtmlBlockState | null
  blockKind: BlockKind
  listKind: ListKind
  hasNonBlankInBlock: boolean
  blockStart: number
  lastNonBlankEnd: number
  pendingBreakEnd: number | null
}

const REFERENCE_DEF_PATTERN = /^[ ]{0,3}(?:>[ ]?)*\[(?![ \t]*\])[^\]\n]+\]:/
const FOOTNOTE_PATTERN = /\[\^[^\]\s]+\]/
const TOP_LEVEL_FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const INDENTED_FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/
const TOP_LEVEL_FENCE_CLOSE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const INDENTED_FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/
const BLANK_LINE_PATTERN = /^[ \t]*$/
const UNORDERED_LIST_PATTERN = /^[ ]{0,3}[-*+](?:[ \t]+|$)/
const ORDERED_LIST_PATTERN = /^[ ]{0,3}\d{1,9}[.)](?:[ \t]+|$)/
const INDENTED_CODE_LINE_PATTERN = /^(?: {4}|\t)/
const ANY_INDENT_PATTERN = /^[ \t]/
const HTML_COMMENT_OPEN_PATTERN = /^[ ]{0,3}<!--/
const HTML_CONTAINER_OPEN_PATTERN =
  /^[ ]{0,3}<(script|style|pre|textarea|details|table|div|section|article|aside|header|footer|nav|form|figure|blockquote)(?=[\s/>]|$)/i

function detectListKind(line: string): ListKind {
  if (UNORDERED_LIST_PATTERN.test(line)) return 'ul'
  if (ORDERED_LIST_PATTERN.test(line)) return 'ol'
  return null
}

function matchFenceOpen(line: string, allowIndented: boolean): FenceState | null {
  const match = (allowIndented ? INDENTED_FENCE_OPEN : TOP_LEVEL_FENCE_OPEN).exec(line)
  if (!match) return null
  const marker = match[1]
  const info = match[2] ?? ''
  const char = marker[0] as '`' | '~'
  // CommonMark: backtick info strings cannot contain backticks (that is an inline code span).
  if (char === '`' && info.includes('`')) return null
  return { char, length: marker.length, indentedAllowed: allowIndented }
}

function isMatchingFenceClose(line: string, fence: FenceState): boolean {
  const match = (fence.indentedAllowed ? INDENTED_FENCE_CLOSE : TOP_LEVEL_FENCE_CLOSE).exec(line)
  if (!match) return false
  const marker = match[1]
  return marker[0] === fence.char && marker.length >= fence.length
}

/**
 * Counts unescaped `$$` delimiters on a line while ignoring inline backtick code spans
 * so prose like ``Use `$$` for math`` does not toggle display-math mode.
 */
function countDisplayMathDelimiters(line: string): number {
  let count = 0
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      i = skipInlineCodeSpan(line, i)
      continue
    }
    if (ch === '$' && line[i + 1] === '$') {
      count += 1
      i += 2
      continue
    }
    i += 1
  }
  return count
}

function skipInlineCodeSpan(line: string, start: number): number {
  let ticks = 0
  while (start + ticks < line.length && line[start + ticks] === '`') ticks += 1
  const closing = '`'.repeat(ticks)
  let cursor = start + ticks
  while (cursor < line.length) {
    const found = line.indexOf(closing, cursor)
    if (found < 0) return start + ticks
    const before = found > 0 ? line[found - 1] : ''
    const after = found + ticks < line.length ? line[found + ticks] : ''
    if (before !== '`' && after !== '`') return found + ticks
    cursor = found + 1
  }
  return start + ticks
}

function countTagDelta(line: string, tagName: string): number {
  const openRe = new RegExp(`<${tagName}(?=[\\s/>]|$)[^>]*>`, 'gi')
  const closeRe = new RegExp(`</${tagName}\\s*>`, 'gi')
  let delta = 0
  for (const match of line.matchAll(openRe)) {
    if (!match[0].endsWith('/>')) delta += 1
  }
  for (const _match of line.matchAll(closeRe)) {
    void _match
    delta -= 1
  }
  return delta
}

function updateHtmlBlockState(current: HtmlBlockState | null, line: string): HtmlBlockState | null {
  if (current) {
    if (current.kind === 'comment') {
      return line.includes('-->') ? null : current
    }
    const nextDepth = current.depth + countTagDelta(line, current.tagName ?? '')
    return nextDepth <= 0 ? null : { ...current, depth: nextDepth }
  }
  if (HTML_COMMENT_OPEN_PATTERN.test(line)) {
    return line.includes('-->') ? null : { kind: 'comment', depth: 1 }
  }
  const tagMatch = HTML_CONTAINER_OPEN_PATTERN.exec(line)
  if (!tagMatch) return null
  const tagName = tagMatch[1].toLowerCase()
  const delta = countTagDelta(line, tagName)
  return delta > 0 ? { kind: 'tag', tagName, depth: delta } : null
}

function classifyBlockStart(line: string): { blockKind: BlockKind; listKind: ListKind } {
  if (INDENTED_CODE_LINE_PATTERN.test(line)) {
    return { blockKind: 'indented', listKind: null }
  }
  const listKind = detectListKind(line)
  if (listKind) {
    return { blockKind: 'list', listKind }
  }
  return { blockKind: 'other', listKind: null }
}

function canSplitBeforeLine(line: string, state: ScanState): boolean {
  if (state.fence !== null || state.inMathBlock || state.html !== null) return false
  if (state.blockKind === 'indented' && INDENTED_CODE_LINE_PATTERN.test(line)) return false
  if (state.blockKind === 'list') {
    if (ANY_INDENT_PATTERN.test(line)) return false
    const nextListKind = detectListKind(line)
    if (nextListKind !== null && nextListKind === state.listKind) return false
  }
  return true
}

function hasCrossBlockDependency(line: string): boolean {
  return REFERENCE_DEF_PATTERN.test(line) || FOOTNOTE_PATTERN.test(line)
}

function flushPendingSplitIfSafe(line: string, lineStart: number, state: ScanState): void {
  if (state.pendingBreakEnd === null) return
  if (canSplitBeforeLine(line, state)) {
    state.blocks.push(state.source.slice(state.blockStart, state.pendingBreakEnd))
    state.blockStart = lineStart
    state.hasNonBlankInBlock = false
    state.blockKind = 'none'
    state.listKind = null
  }
  state.pendingBreakEnd = null
}

function advanceNonBlankLine(
  line: string,
  lineStart: number,
  lineContentEnd: number,
  state: ScanState
): boolean {
  if (state.fence) {
    state.lastNonBlankEnd = lineContentEnd
    if (isMatchingFenceClose(line, state.fence)) {
      state.fence = null
    }
    return true
  }

  if (hasCrossBlockDependency(line)) return false

  flushPendingSplitIfSafe(line, lineStart, state)

  if (!state.hasNonBlankInBlock) {
    const startInfo = classifyBlockStart(line)
    state.blockKind = startInfo.blockKind
    state.listKind = startInfo.listKind
    state.hasNonBlankInBlock = true
  }
  state.lastNonBlankEnd = lineContentEnd

  if (!state.inMathBlock && state.html === null) {
    const openedFence = matchFenceOpen(line, state.blockKind === 'list')
    if (openedFence) {
      state.fence = openedFence
      return true
    }
  }

  if (state.html === null && countDisplayMathDelimiters(line) % 2 === 1) {
    state.inMathBlock = !state.inMathBlock
  }

  if (!state.inMathBlock) {
    state.html = updateHtmlBlockState(state.html, line)
  }

  return true
}

function createScanState(source: string): ScanState {
  return {
    source,
    blocks: [],
    fence: null,
    inMathBlock: false,
    html: null,
    blockKind: 'none',
    listKind: null,
    hasNonBlankInBlock: false,
    blockStart: 0,
    lastNonBlankEnd: 0,
    pendingBreakEnd: null
  }
}

function recordBlankLine(state: ScanState): void {
  if (!state.hasNonBlankInBlock || state.pendingBreakEnd !== null) return
  if (state.fence !== null || state.inMathBlock || state.html !== null) return
  state.pendingBreakEnd = state.lastNonBlankEnd
}

export function splitMarkdownStreamingBlocks(
  text: string,
  options: SplitMarkdownBlocksOptions = {}
): string[] {
  const { inline = false, minLength = MIN_STREAMING_MARKDOWN_SPLIT_LENGTH } = options
  if (inline || text.length < minLength) return [text]

  const state = createScanState(text)
  let cursor = 0
  while (cursor < text.length) {
    const nlIndex = text.indexOf('\n', cursor)
    const lineEnd = nlIndex === -1 ? text.length : nlIndex
    const lineContentEnd = lineEnd > cursor && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
    const line = text.slice(cursor, lineContentEnd)

    if (BLANK_LINE_PATTERN.test(line)) {
      recordBlankLine(state)
    } else if (!advanceNonBlankLine(line, cursor, lineContentEnd, state)) {
      return [text]
    }

    cursor = nlIndex === -1 ? text.length : nlIndex + 1
  }

  if (state.blocks.length === 0) return [text]
  state.blocks.push(text.slice(state.blockStart))
  return state.blocks
}
