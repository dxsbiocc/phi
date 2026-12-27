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
  /** Fast O(1) anchor verification when the caller streams monotonic appends. */
  appendOnlyHint?: boolean
}

type BlockKind = 'none' | 'list' | 'indented' | 'other'
type ListKind = 'ul' | 'ol' | null

interface FenceState {
  readonly char: '`' | '~'
  readonly length: number
  readonly indentedAllowed: boolean
}

interface HtmlBlockState {
  readonly kind: 'comment' | 'tag'
  readonly tagName?: string
  readonly depth: number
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

interface StreamingScanCheckpoint {
  readonly cursor: number
  readonly frozenBlocks: readonly string[]
  readonly fence: FenceState | null
  readonly inMathBlock: boolean
  readonly html: HtmlBlockState | null
  readonly blockKind: BlockKind
  readonly listKind: ListKind
  readonly hasNonBlankInBlock: boolean
  readonly blockStart: number
  readonly lastNonBlankEnd: number
  readonly pendingBreakEnd: number | null
}

const REFERENCE_DEF_PATTERN = /^[ ]{0,3}(?:>[ ]?)*\[(?![ \t]*\])[^\]\n]+\]:/
const FOOTNOTE_PATTERN = /\[\^[^\]\s]+\]/
const TOP_LEVEL_FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const INDENTED_FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/
const TOP_LEVEL_FENCE_CLOSE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const INDENTED_FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/
const UNORDERED_LIST_PATTERN = /^[ ]{0,3}[-*+](?:[ \t]+|$)/
const ORDERED_LIST_PATTERN = /^[ ]{0,3}\d{1,9}[.)](?:[ \t]+|$)/
const ANY_INDENT_PATTERN = /^[ \t]/
const HTML_COMMENT_OPEN_PATTERN = /^[ ]{0,3}<!--/
const HTML_CONTAINER_OPEN_PATTERN =
  /^[ ]{0,3}<(script|style|pre|textarea|details|table|div|section|article|aside|header|footer|nav|form|figure|blockquote)(?=[\s/>]|$)/i

function firstTopLevelCharCode(line: string): number {
  let i = 0
  while (i < 3 && i < line.length && line.charCodeAt(i) === 32) i += 1
  return i < line.length ? line.charCodeAt(i) : -1
}

function detectListKind(line: string): ListKind {
  const ch = firstTopLevelCharCode(line)
  if (ch === 45 || ch === 42 || ch === 43) {
    return UNORDERED_LIST_PATTERN.test(line) ? 'ul' : null
  }
  if (ch >= 48 && ch <= 57) {
    return ORDERED_LIST_PATTERN.test(line) ? 'ol' : null
  }
  return null
}

function hasFenceCandidateChar(line: string, allowIndented: boolean): boolean {
  let i = 0
  if (allowIndented) {
    while (i < line.length && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i += 1
  } else {
    while (i < 3 && i < line.length && line.charCodeAt(i) === 32) i += 1
  }
  if (i + 2 >= line.length) return false
  const ch = line.charCodeAt(i)
  return (ch === 96 || ch === 126) && line.charCodeAt(i + 1) === ch && line.charCodeAt(i + 2) === ch
}

function matchFenceOpen(line: string, allowIndented: boolean): FenceState | null {
  if (!hasFenceCandidateChar(line, allowIndented)) return null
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
  if (!hasFenceCandidateChar(line, fence.indentedAllowed)) return false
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
  if (!line.includes('$$')) return 0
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

const HTML_TAG_DELTA_RE_CACHE = new Map<string, { openRe: RegExp; closeRe: RegExp }>()

function getHtmlTagDeltaRegexPair(tagName: string): { openRe: RegExp; closeRe: RegExp } {
  let cached = HTML_TAG_DELTA_RE_CACHE.get(tagName)
  if (!cached) {
    cached = {
      openRe: new RegExp(`<${tagName}(?=[\\s/>]|$)[^>]*>`, 'gi'),
      closeRe: new RegExp(`</${tagName}\\s*>`, 'gi')
    }
    HTML_TAG_DELTA_RE_CACHE.set(tagName, cached)
  }
  cached.openRe.lastIndex = 0
  cached.closeRe.lastIndex = 0
  return cached
}

function containsAsciiTagMention(text: string, lowerTagName: string, fromIndex: number): boolean {
  const tagLen = lowerTagName.length
  const limit = text.length - tagLen - 1
  const c0 = lowerTagName.charCodeAt(0)
  const c1 = tagLen > 1 ? lowerTagName.charCodeAt(1) : -1
  let idx = text.indexOf('<', fromIndex)
  while (idx !== -1 && idx <= limit) {
    let p = idx + 1
    if (text.charCodeAt(p) === 47 /* / */) p += 1
    if (
      p + tagLen <= text.length &&
      (text.charCodeAt(p) | 32) === c0 &&
      (c1 === -1 || (text.charCodeAt(p + 1) | 32) === c1)
    ) {
      let matched = true
      for (let k = 2; k < tagLen; k += 1) {
        if ((text.charCodeAt(p + k) | 32) !== lowerTagName.charCodeAt(k)) {
          matched = false
          break
        }
      }
      if (matched) return true
    }
    idx = text.indexOf('<', idx + 1)
  }
  return false
}

function countTagDelta(line: string, tagName: string): number {
  if (!tagName || !containsAsciiTagMention(line, tagName, 0)) return 0
  const { openRe, closeRe } = getHtmlTagDeltaRegexPair(tagName)
  let delta = 0
  for (let match = openRe.exec(line); match !== null; match = openRe.exec(line)) {
    if (!match[0].endsWith('/>')) delta += 1
  }
  for (let match = closeRe.exec(line); match !== null; match = closeRe.exec(line)) {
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
  if (!line.includes('<')) return null
  if (HTML_COMMENT_OPEN_PATTERN.test(line)) {
    return line.includes('-->') ? null : { kind: 'comment', depth: 1 }
  }
  const tagMatch = HTML_CONTAINER_OPEN_PATTERN.exec(line)
  if (!tagMatch) return null
  const tagName = tagMatch[1].toLowerCase()
  const delta = countTagDelta(line, tagName)
  return delta > 0 ? { kind: 'tag', tagName, depth: delta } : null
}

function isIndentedCodeLine(line: string): boolean {
  const c0 = line.charCodeAt(0)
  if (c0 === 9) return true
  return (
    c0 === 32 &&
    line.length >= 4 &&
    line.charCodeAt(1) === 32 &&
    line.charCodeAt(2) === 32 &&
    line.charCodeAt(3) === 32
  )
}

function classifyBlockStart(line: string): { blockKind: BlockKind; listKind: ListKind } {
  if (isIndentedCodeLine(line)) {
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
  if (state.blockKind === 'indented' && isIndentedCodeLine(line)) return false
  if (state.blockKind === 'list') {
    if (ANY_INDENT_PATTERN.test(line)) return false
    const nextListKind = detectListKind(line)
    if (nextListKind !== null && nextListKind === state.listKind) return false
  }
  return true
}

function hasCrossBlockDependency(line: string): boolean {
  if (!line.includes(']:') && !line.includes('[^')) return false
  return REFERENCE_DEF_PATTERN.test(line) || FOOTNOTE_PATTERN.test(line)
}

function isBlankRange(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i)
    if (code !== 32 && code !== 9) return false
  }
  return true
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

function createScanState(source: string, checkpoint?: StreamingScanCheckpoint | null): ScanState {
  if (checkpoint) {
    return {
      source,
      blocks: [],
      fence: checkpoint.fence,
      inMathBlock: checkpoint.inMathBlock,
      html: checkpoint.html,
      blockKind: checkpoint.blockKind,
      listKind: checkpoint.listKind,
      hasNonBlankInBlock: checkpoint.hasNonBlankInBlock,
      blockStart: checkpoint.blockStart,
      lastNonBlankEnd: checkpoint.lastNonBlankEnd,
      pendingBreakEnd: checkpoint.pendingBreakEnd
    }
  }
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

export interface StreamingMarkdownBlocksState {
  readonly source: string
  readonly inline: boolean
  readonly minLength: number
  readonly hasCrossBlockDep: boolean
  readonly frozenBlocks: readonly string[]
  readonly tailBlockStart: number
  readonly blocks: string[]
  readonly checkpoint?: StreamingScanCheckpoint | null
}

function trailingLineStartOffset(text: string, minOffset: number): number {
  const end = text.length
  if (end <= minOffset) return minOffset
  const searchFrom = text.charCodeAt(end - 1) === 10 ? end - 2 : end - 1
  if (searchFrom < minOffset) return minOffset
  const prevNl = text.lastIndexOf('\n', searchFrom)
  return prevNl < minOffset ? minOffset : prevNl + 1
}

function tryFastForwardContainerAppend(
  text: string,
  previous: StreamingMarkdownBlocksState,
  inline: boolean,
  minLength: number
): StreamingMarkdownBlocksState | null {
  const cp = previous.checkpoint
  if (!cp) return null

  if (cp.fence !== null) {
    const marker = cp.fence.char === '`' ? '```' : '~~~'
    if (text.indexOf(marker, cp.cursor) !== -1) return null
  } else if (cp.html !== null && cp.html.kind === 'tag' && cp.html.tagName) {
    if (
      text.indexOf(']:', cp.cursor) !== -1 ||
      text.indexOf('[^', cp.cursor) !== -1 ||
      containsAsciiTagMention(text, cp.html.tagName, cp.cursor)
    ) {
      return null
    }
  } else {
    return null
  }

  const nextCursor = trailingLineStartOffset(text, cp.cursor)
  const nextCheckpoint: StreamingScanCheckpoint =
    nextCursor === cp.cursor ? cp : { ...cp, cursor: nextCursor }
  let blocks: string[]
  if (cp.frozenBlocks.length === 0) {
    blocks = [text]
  } else if (previous.blocks.length === cp.frozenBlocks.length + 1) {
    blocks = previous.blocks.slice()
    blocks[blocks.length - 1] = text.slice(cp.blockStart)
  } else {
    blocks = cp.frozenBlocks.concat(text.slice(cp.blockStart))
  }
  return {
    source: text,
    inline,
    minLength,
    hasCrossBlockDep: false,
    frozenBlocks: cp.frozenBlocks,
    tailBlockStart: cp.frozenBlocks.length === 0 ? 0 : cp.blockStart,
    blocks,
    checkpoint: nextCheckpoint
  }
}

function scanMarkdownBlocksFrom(
  text: string,
  startOffset: number,
  initialBlocks: readonly string[],
  resumeCheckpoint?: StreamingScanCheckpoint | null,
  captureCheckpoint = false
): {
  blocks: string[]
  frozenBlocks: readonly string[]
  tailBlockStart: number
  hasCrossBlockDep: boolean
  checkpoint: StreamingScanCheckpoint | null
} {
  const state = createScanState(text, resumeCheckpoint)
  if (!resumeCheckpoint) {
    state.blockStart = startOffset
  }
  let cursor = resumeCheckpoint ? resumeCheckpoint.cursor : startOffset

  let rawCheckpoint: {
    cursor: number
    blocksLen: number
    fence: FenceState | null
    inMathBlock: boolean
    html: HtmlBlockState | null
    blockKind: BlockKind
    listKind: ListKind
    hasNonBlankInBlock: boolean
    blockStart: number
    lastNonBlankEnd: number
    pendingBreakEnd: number | null
  } | null = null

  while (cursor < text.length) {
    const nlIndex = text.indexOf('\n', cursor)
    if (captureCheckpoint && (nlIndex === -1 || nlIndex === text.length - 1)) {
      rawCheckpoint = {
        cursor,
        blocksLen: state.blocks.length,
        fence: state.fence,
        inMathBlock: state.inMathBlock,
        html: state.html,
        blockKind: state.blockKind,
        listKind: state.listKind,
        hasNonBlankInBlock: state.hasNonBlankInBlock,
        blockStart: state.blockStart,
        lastNonBlankEnd: state.lastNonBlankEnd,
        pendingBreakEnd: state.pendingBreakEnd
      }
    }

    const lineEnd = nlIndex === -1 ? text.length : nlIndex
    const lineContentEnd =
      lineEnd > cursor && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd

    if (isBlankRange(text, cursor, lineContentEnd)) {
      recordBlankLine(state)
    } else {
      const line = text.slice(cursor, lineContentEnd)
      if (!advanceNonBlankLine(line, cursor, lineContentEnd, state)) {
        return {
          blocks: [text],
          frozenBlocks: [],
          tailBlockStart: 0,
          hasCrossBlockDep: true,
          checkpoint: null
        }
      }
    }

    cursor = nlIndex === -1 ? text.length : nlIndex + 1
  }

  const frozenBlocks =
    state.blocks.length === 0
      ? initialBlocks
      : initialBlocks.length === 0
        ? state.blocks
        : [...initialBlocks, ...state.blocks]

  let checkpoint: StreamingScanCheckpoint | null = null
  if (captureCheckpoint) {
    if (rawCheckpoint) {
      const cpFrozen =
        rawCheckpoint.blocksLen === state.blocks.length
          ? frozenBlocks
          : rawCheckpoint.blocksLen === 0
            ? initialBlocks
            : [...initialBlocks, ...state.blocks.slice(0, rawCheckpoint.blocksLen)]
      checkpoint = {
        cursor: rawCheckpoint.cursor,
        frozenBlocks: cpFrozen,
        fence: rawCheckpoint.fence,
        inMathBlock: rawCheckpoint.inMathBlock,
        html: rawCheckpoint.html,
        blockKind: rawCheckpoint.blockKind,
        listKind: rawCheckpoint.listKind,
        hasNonBlankInBlock: rawCheckpoint.hasNonBlankInBlock,
        blockStart: rawCheckpoint.blockStart,
        lastNonBlankEnd: rawCheckpoint.lastNonBlankEnd,
        pendingBreakEnd: rawCheckpoint.pendingBreakEnd
      }
    } else if (resumeCheckpoint && cursor === resumeCheckpoint.cursor) {
      checkpoint = resumeCheckpoint
    }
  }

  if (frozenBlocks.length === 0) {
    return {
      blocks: [text],
      frozenBlocks: [],
      tailBlockStart: 0,
      hasCrossBlockDep: false,
      checkpoint
    }
  }
  const blocks = [...frozenBlocks, text.slice(state.blockStart)]
  return {
    blocks,
    frozenBlocks,
    tailBlockStart: state.blockStart,
    hasCrossBlockDep: false,
    checkpoint
  }
}

function canResumeMarkdownScan(
  text: string,
  previous: StreamingMarkdownBlocksState | null | undefined,
  inline: boolean,
  minLength: number,
  appendOnlyHint: boolean
): previous is StreamingMarkdownBlocksState {
  if (!previous) return false
  if (
    previous.inline !== inline ||
    previous.minLength !== minLength ||
    previous.hasCrossBlockDep ||
    (!previous.checkpoint && previous.frozenBlocks.length === 0)
  ) {
    return false
  }
  const prevLen = previous.source.length
  if (prevLen === 0 || text.length < prevLen || previous.tailBlockStart > prevLen) {
    return false
  }
  const midIdx = prevLen >> 1
  if (
    text.charCodeAt(0) !== previous.source.charCodeAt(0) ||
    text.charCodeAt(midIdx) !== previous.source.charCodeAt(midIdx) ||
    text.charCodeAt(prevLen - 1) !== previous.source.charCodeAt(prevLen - 1) ||
    (previous.tailBlockStart < prevLen &&
      text.charCodeAt(previous.tailBlockStart) !==
        previous.source.charCodeAt(previous.tailBlockStart))
  ) {
    return false
  }
  return appendOnlyHint ? true : text.startsWith(previous.source)
}

/**
 * Incrementally updates streaming Markdown top-level blocks in O(delta) time
 * when `text` appends to `previous.source` (including O(1) fast-forward inside
 * open code fences and HTML container blocks like `<table>`), reusing all committed
 * prefix blocks by reference while remaining bit-identical to a full scan.
 */
export function resolveStreamingMarkdownBlocks(
  text: string,
  previous: StreamingMarkdownBlocksState | null | undefined,
  options: SplitMarkdownBlocksOptions = {}
): StreamingMarkdownBlocksState {
  const {
    inline = false,
    minLength = MIN_STREAMING_MARKDOWN_SPLIT_LENGTH,
    appendOnlyHint = false
  } = options
  if (
    previous &&
    previous.source === text &&
    previous.inline === inline &&
    previous.minLength === minLength
  ) {
    return previous
  }
  if (inline || text.length < minLength) {
    return {
      source: text,
      inline,
      minLength,
      hasCrossBlockDep: false,
      frozenBlocks: [],
      tailBlockStart: 0,
      blocks: [text],
      checkpoint: null
    }
  }
  const resume = canResumeMarkdownScan(text, previous, inline, minLength, appendOnlyHint)
  if (resume) {
    const fastForwarded = tryFastForwardContainerAppend(text, previous, inline, minLength)
    if (fastForwarded) return fastForwarded
  }
  const useCheckpoint = resume ? (previous.checkpoint ?? null) : null
  const scanned = scanMarkdownBlocksFrom(
    text,
    useCheckpoint ? useCheckpoint.blockStart : resume ? previous.tailBlockStart : 0,
    useCheckpoint ? useCheckpoint.frozenBlocks : resume ? previous.frozenBlocks : [],
    useCheckpoint,
    true
  )
  return {
    source: text,
    inline,
    minLength,
    hasCrossBlockDep: scanned.hasCrossBlockDep,
    frozenBlocks: scanned.frozenBlocks,
    tailBlockStart: scanned.tailBlockStart,
    blocks: scanned.blocks,
    checkpoint: scanned.checkpoint
  }
}

export function splitMarkdownStreamingBlocks(
  text: string,
  options: SplitMarkdownBlocksOptions = {}
): string[] {
  const { inline = false, minLength = MIN_STREAMING_MARKDOWN_SPLIT_LENGTH } = options
  if (inline || text.length < minLength) return [text]
  return scanMarkdownBlocksFrom(text, 0, [], null, false).blocks
}
