import { deflateSync } from 'node:zlib'
import {
  getThinkingLoopInterruption,
  isThinkingLoopInterruptedMessage,
  type ThinkingLoopDetection
} from './thinking-loop-meta'

export * from './thinking-loop-meta'
export * from './thinking-loop-budget'

export interface ThinkingLoopDetectorOptions {
  /** Minimum pure-thinking characters before repetition checks run. */
  readonly minCharsForRepetitionCheck?: number
  /** Check interval in newly accumulated thinking characters. */
  readonly checkIntervalChars?: number
  /** Rolling tail window size analyzed for repetition. */
  readonly windowChars?: number
  /** Minimum normalized segment length considered for repetition. */
  readonly minSegmentChars?: number
  /** Minimum segments in the rolling window before checking repetition. */
  readonly minSegmentsInWindow?: number
  /** Exact normalized segment repeat count that triggers a loop abort. */
  readonly maxSegmentRepeats?: number
  /** Minimum segments before unique-ratio check triggers. */
  readonly minSegmentsForRatioCheck?: number
  /** Unique-segment ratio below which the tail is considered repetitive. */
  readonly minUniqueSegmentRatio?: number
  /** Minimum rolling tail bytes before zlib compression-ratio check triggers. */
  readonly minTailBytesForCompressionCheck?: number
  /** Deflate compressed/raw ratio below which the tail is considered degenerate repetition. */
  readonly maxCompressionRatio?: number
  /** Hard cap on pure-thinking characters with no text or tool call output. */
  readonly maxPureThinkingChars?: number
  /** Hard cap on pure-thinking wall-clock duration (ms) with no text or tool call output. */
  readonly maxPureThinkingMs?: number
  /** Idle stall timeout (ms) after thinking deltas stop arriving with no text or tool call output. */
  readonly maxPureThinkingIdleMs?: number
  /** Maximum characters kept from the head of truncated thinking. */
  readonly preservedHeadChars?: number
  /** Maximum characters kept from the tail of truncated thinking. */
  readonly preservedTailChars?: number
  /** Optional clock provider for deterministic testing. */
  readonly now?: () => number
}

export const DEFAULT_THINKING_LOOP_OPTIONS: Required<Omit<ThinkingLoopDetectorOptions, 'now'>> =
  Object.freeze({
    minCharsForRepetitionCheck: 12_000,
    checkIntervalChars: 2_000,
    windowChars: 16_000,
    minSegmentChars: 40,
    minSegmentsInWindow: 20,
    maxSegmentRepeats: 6,
    minSegmentsForRatioCheck: 24,
    minUniqueSegmentRatio: 0.5,
    minTailBytesForCompressionCheck: 10_000,
    maxCompressionRatio: 0.08,
    maxPureThinkingChars: 60_000,
    maxPureThinkingMs: 900_000,
    maxPureThinkingIdleMs: 120_000,
    preservedHeadChars: 900,
    preservedTailChars: 900
  })

/** Tighter one-shot detector budget applied only on an escalated recovery continuation turn. */
export const RECOVERY_CLAMP_THINKING_LOOP_OPTIONS: Readonly<
  Pick<
    Required<Omit<ThinkingLoopDetectorOptions, 'now'>>,
    | 'minCharsForRepetitionCheck'
    | 'checkIntervalChars'
    | 'windowChars'
    | 'maxPureThinkingChars'
    | 'maxPureThinkingMs'
    | 'maxPureThinkingIdleMs'
  >
> = Object.freeze({
  minCharsForRepetitionCheck: 3_000,
  checkIntervalChars: 1_000,
  windowChars: 6_000,
  maxPureThinkingChars: 20_000,
  maxPureThinkingMs: 300_000,
  maxPureThinkingIdleMs: 60_000
})

function isSegmentDelimiterCode(code: number): boolean {
  if (code > 63 && code < 0x3002) return false
  return (
    code === 10 || // \n
    code === 46 || // .
    code === 33 || // !
    code === 63 || // ?
    code === 0x3002 || // 。
    code === 0xff01 || // ！
    code === 0xff1f // ？
  )
}

function stripTrailingLoneHighSurrogate(text: string): string {
  if (text.length === 0) return text
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text
}

function stripLeadingLoneLowSurrogate(text: string): string {
  if (text.length === 0) return text
  const first = text.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? text.slice(1) : text
}

export function sliceHeadUtf16Safe(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  return stripTrailingLoneHighSurrogate(text.slice(0, maxChars))
}

const ASCII_WS_FLAGS = new Uint8Array(33)
ASCII_WS_FLAGS[9] = 1
ASCII_WS_FLAGS[10] = 1
ASCII_WS_FLAGS[11] = 1
ASCII_WS_FLAGS[12] = 1
ASCII_WS_FLAGS[13] = 1
ASCII_WS_FLAGS[32] = 1
const HIGH_UNICODE_WS_SET = new Set([
  0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009,
  0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff
])

function isWhitespaceCode(code: number): boolean {
  if (code <= 32) return ASCII_WS_FLAGS[code] === 1
  return code >= 0x00a0 && code <= 0xfeff && HIGH_UNICODE_WS_SET.has(code)
}

function findTrimStartIndex(text: string): number {
  let i = 0
  while (i < text.length && isWhitespaceCode(text.charCodeAt(i))) i += 1
  return i
}

function findTrimEndIndex(text: string, minIndex = 0): number {
  let i = text.length
  while (i > minIndex && isWhitespaceCode(text.charCodeAt(i - 1))) i -= 1
  return i
}

function collectThinkingBlocks(message: unknown): string[] {
  if (!message || typeof message !== 'object') return []
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return []
  const blocks: string[] = []
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'thinking' &&
      typeof (block as { thinking?: unknown }).thinking === 'string' &&
      (block as { thinking: string }).thinking.length > 0
    ) {
      blocks.push((block as { thinking: string }).thinking)
    }
  }
  return blocks
}

/**
 * Extracts bounded head and tail slices across 1..N chunks in O(headChars + tailChars)
 * without joining or copying the potentially hundreds-of-kilobytes middle section.
 */
function extractHeadTailSlices(
  chunks: readonly string[],
  joiner: '' | '\n',
  headChars: number,
  tailChars: number
): {
  readonly trimmedLength: number
  readonly fullTrimmed?: string
  readonly head: string
  readonly tail: string
} {
  if (chunks.length === 0) return { trimmedLength: 0, fullTrimmed: '', head: '', tail: '' }
  const joinerLen = joiner.length

  let firstIdx = 0
  let firstStart = 0
  while (firstIdx < chunks.length) {
    firstStart = findTrimStartIndex(chunks[firstIdx])
    if (firstStart < chunks[firstIdx].length) break
    firstIdx += 1
  }
  if (firstIdx >= chunks.length) {
    return { trimmedLength: 0, fullTrimmed: '', head: '', tail: '' }
  }

  let lastIdx = chunks.length - 1
  let lastEnd = 0
  while (lastIdx >= firstIdx) {
    const minIdx = lastIdx === firstIdx ? firstStart : 0
    lastEnd = findTrimEndIndex(chunks[lastIdx], minIdx)
    if (lastEnd > minIdx) break
    lastIdx -= 1
  }

  let trimmedLength = 0
  for (let i = firstIdx; i <= lastIdx; i += 1) {
    const s = i === firstIdx ? firstStart : 0
    const e = i === lastIdx ? lastEnd : chunks[i].length
    trimmedLength += e - s + (i > firstIdx ? joinerLen : 0)
  }

  const safeHeadChars = Math.max(0, headChars)
  const safeTailChars = Math.max(0, tailChars)
  const inlineThreshold = safeHeadChars + safeTailChars + 200
  if (trimmedLength <= inlineThreshold) {
    const parts: string[] = []
    for (let i = firstIdx; i <= lastIdx; i += 1) {
      const s = i === firstIdx ? firstStart : 0
      const e = i === lastIdx ? lastEnd : chunks[i].length
      parts.push(s === 0 && e === chunks[i].length ? chunks[i] : chunks[i].slice(s, e))
    }
    const fullTrimmed = parts.join(joiner)
    return { trimmedLength, fullTrimmed, head: fullTrimmed, tail: fullTrimmed }
  }

  let head = ''
  for (let i = firstIdx; i <= lastIdx && head.length < safeHeadChars; i += 1) {
    if (i > firstIdx && joinerLen > 0) head += joiner
    if (head.length >= safeHeadChars) break
    const s = i === firstIdx ? firstStart : 0
    const e = i === lastIdx ? lastEnd : chunks[i].length
    const need = safeHeadChars - head.length
    head += e - s <= need ? chunks[i].slice(s, e) : chunks[i].slice(s, s + need)
  }

  let tail = ''
  for (let i = lastIdx; i >= firstIdx && tail.length < safeTailChars; i -= 1) {
    if (i < lastIdx && joinerLen > 0) tail = joiner + tail
    if (tail.length >= safeTailChars) break
    const s = i === firstIdx ? firstStart : 0
    const e = i === lastIdx ? lastEnd : chunks[i].length
    const need = safeTailChars - tail.length
    tail = e - s <= need ? chunks[i].slice(s, e) + tail : chunks[i].slice(e - need, e) + tail
  }

  return {
    trimmedLength,
    head:
      safeHeadChars > 0
        ? stripTrailingLoneHighSurrogate(head.slice(0, safeHeadChars)).trimEnd()
        : '',
    tail:
      safeTailChars > 0 ? stripLeadingLoneLowSurrogate(tail.slice(-safeTailChars)).trimStart() : ''
  }
}

/**
 * Returns the bounded thinking excerpt for an interrupted message, preferring
 * in-process WeakMap metadata and falling back to the already-compacted thinking
 * block (preserving its truncation divider across clone/RPC boundaries).
 */
export function extractThinkingLoopExcerpt(message: unknown): string | undefined {
  const meta = getThinkingLoopInterruption(message)
  if (meta) return meta.excerpt
  if (!isThinkingLoopInterruptedMessage(message)) return undefined
  const blocks = collectThinkingBlocks(message)
  if (blocks.length === 0) return undefined
  const combined = (blocks.length === 1 ? blocks[0] : blocks.join('\n')).trim()
  if (!combined) return undefined
  return combined.length <= 16_384 ? combined : sliceHeadUtf16Safe(combined, 16_384)
}

/**
 * Extracts a bounded head+tail excerpt from any AssistantMessage's thinking blocks
 * in O(headChars + tailChars) without copying the full middle of huge thinking blocks.
 */
export function extractRawThinkingExcerpt(
  message: unknown,
  options?: Pick<ThinkingLoopDetectorOptions, 'preservedHeadChars' | 'preservedTailChars'>
): string | undefined {
  const blocks = collectThinkingBlocks(message)
  if (blocks.length === 0) return undefined
  const headChars = options?.preservedHeadChars ?? DEFAULT_THINKING_LOOP_OPTIONS.preservedHeadChars
  const tailChars = options?.preservedTailChars ?? DEFAULT_THINKING_LOOP_OPTIONS.preservedTailChars
  const sliced = extractHeadTailSlices(blocks, '\n', headChars, tailChars)
  if (sliced.trimmedLength === 0) return undefined
  if (sliced.fullTrimmed !== undefined) return sliced.fullTrimmed
  return `${sliced.head}\n\n[... ${sliced.trimmedLength} chars of reasoning omitted ...]\n\n${sliced.tail}`
}

function formatCompactedThinkingFromChunks(
  chunks: readonly string[],
  detection: ThinkingLoopDetection,
  options?: Pick<ThinkingLoopDetectorOptions, 'preservedHeadChars' | 'preservedTailChars'>
): string {
  const headChars = options?.preservedHeadChars ?? DEFAULT_THINKING_LOOP_OPTIONS.preservedHeadChars
  const tailChars = options?.preservedTailChars ?? DEFAULT_THINKING_LOOP_OPTIONS.preservedTailChars
  const reasonLabel =
    detection.reason === 'repetitive_loop'
      ? 'repetitive reasoning loop'
      : detection.reason === 'excessive_thinking_duration'
        ? `excessive thinking duration (${Math.round((detection.elapsedMs ?? 0) / 1000)}s)`
        : detection.reason === 'thinking_stream_stalled'
          ? `thinking stream stalled (${Math.round((detection.elapsedMs ?? 0) / 1000)}s)`
          : detection.reason === 'pure_thinking_max_tokens'
            ? 'output token limit reached during reasoning'
            : 'excessive thinking'
  const divider = `[... truncated after ${detection.totalChars} chars (${reasonLabel}) ...]`
  const sliced = extractHeadTailSlices(chunks, '', headChars, tailChars)
  if (sliced.trimmedLength === 0) return divider
  if (sliced.fullTrimmed !== undefined) {
    return `${sliced.fullTrimmed}\n\n${divider}`
  }
  return `${sliced.head}\n\n${divider}\n\n${sliced.tail}`
}

export function buildCompactedThinkingOnLoop(
  thinking: string,
  detection: ThinkingLoopDetection,
  options?: Pick<ThinkingLoopDetectorOptions, 'preservedHeadChars' | 'preservedTailChars'>
): string {
  return formatCompactedThinkingFromChunks([thinking], detection, options)
}

/**
 * Compacts all thinking blocks on an AssistantMessage directly in O(head + tail)
 * without joining multi-block reasoning text into an intermediate full-size string.
 */
export function compactMessageThinkingOnLoop(
  message: unknown,
  buildDetection: (totalChars: number) => ThinkingLoopDetection,
  options?: Pick<ThinkingLoopDetectorOptions, 'preservedHeadChars' | 'preservedTailChars'>
): { readonly detection: ThinkingLoopDetection; readonly compacted: string } {
  const blocks = collectThinkingBlocks(message)
  let totalChars = 0
  for (let i = 0; i < blocks.length; i += 1) {
    totalChars += blocks[i].length + (i > 0 ? 1 : 0)
  }
  const detection = buildDetection(totalChars)
  return {
    detection,
    compacted: formatCompactedThinkingFromChunks(blocks, detection, options)
  }
}

interface WindowSegmentEntry {
  readonly endPos: number
  readonly hash: number
}

function foldCaseCodePoint(code: number): number {
  if (code >= 65 && code <= 90) return code | 32
  if (code < 0x00c0) return code
  if ((code >= 0x00c0 && code <= 0x052f) || (code >= 0xff21 && code <= 0xff3a)) {
    return String.fromCharCode(code).toLowerCase().charCodeAt(0)
  }
  return code
}

/**
 * Zero-allocation 53-bit dual-FNV normalized segment hash.
 * Collapses arbitrary whitespace runs and folds case directly over `[start, end)`
 * without allocating substrings or lowercase string copies.
 */
function hashNormalizedSegmentSlice(
  text: string,
  start: number,
  end: number,
  minChars: number
): number | undefined {
  let s = start
  while (s < end && isWhitespaceCode(text.charCodeAt(s))) s += 1
  let e = end
  while (e > s && isWhitespaceCode(text.charCodeAt(e - 1))) e -= 1
  if (e - s < minChars) return undefined

  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  let normLen = 0
  let inWs = false
  for (let i = s; i < e; i += 1) {
    const raw = text.charCodeAt(i)
    let folded: number
    if (raw > 32 && raw < 127) {
      inWs = false
      folded = raw >= 65 && raw <= 90 ? raw | 32 : raw
    } else if (isWhitespaceCode(raw)) {
      if (inWs) continue
      inWs = true
      folded = 32
    } else {
      inWs = false
      folded = foldCaseCodePoint(raw)
    }
    normLen += 1
    h1 = Math.imul(h1 ^ folded, 0x01000193)
    h2 = Math.imul(h2 ^ ((folded << 5) | (folded >>> 11)), 0x85ebca6b)
  }
  if (normLen < minChars) return undefined
  h1 = Math.imul(h1 ^ normLen, 0x01000193) >>> 0
  h2 = (Math.imul(h2 ^ normLen, 0x85ebca6b) >>> 0) & 0x1fffff
  return h1 * 0x200000 + h2
}

function extractTailWindowFromChunks(
  chunks: readonly string[],
  totalLength: number,
  windowChars: number
): string {
  if (chunks.length === 0 || totalLength === 0 || windowChars <= 0) return ''
  const targetChars = Math.min(totalLength, windowChars)
  if (chunks.length === 1) {
    const only = chunks[0]!
    return only.length <= targetChars
      ? only
      : stripLeadingLoneLowSurrogate(only.slice(only.length - targetChars))
  }
  let remaining = targetChars
  let startChunkIdx = chunks.length - 1
  let startOffset = 0
  while (startChunkIdx >= 0) {
    const len = chunks[startChunkIdx]!.length
    if (len >= remaining) {
      startOffset = len - remaining
      break
    }
    remaining -= len
    startChunkIdx -= 1
  }
  const parts: string[] = []
  for (let i = Math.max(0, startChunkIdx); i < chunks.length; i += 1) {
    const ch = chunks[i]!
    parts.push(i === startChunkIdx && startOffset > 0 ? ch.slice(startOffset) : ch)
  }
  return stripLeadingLoneLowSurrogate(parts.join(''))
}

const ANCHOR_TABLE_SLOTS = 2048
const ANCHOR_TABLE_MASK = ANCHOR_TABLE_SLOTS - 1
const sharedAnchorStamps = new Int32Array(ANCHOR_TABLE_SLOTS)
const sharedAnchorValues = new Int32Array(ANCHOR_TABLE_SLOTS)
let sharedAnchorGenCounter = 1

function allocateAnchorGeneration(): number {
  sharedAnchorGenCounter += 1
  if (sharedAnchorGenCounter >= 0x7ffffff0) {
    sharedAnchorStamps.fill(0)
    sharedAnchorGenCounter = 1
  }
  return sharedAnchorGenCounter
}

function extractTailSampleAtBackOffset(
  chunks: readonly string[],
  backFromEnd: number,
  length: number
): string {
  let idx = chunks.length - 1
  let skipFromTail = backFromEnd
  while (idx >= 0) {
    const chLen = chunks[idx]!.length
    if (chLen > skipFromTail) break
    skipFromTail -= chLen
    idx -= 1
  }
  if (idx < 0) return ''
  const endInChunk = chunks[idx]!.length - skipFromTail
  if (endInChunk >= length) {
    return chunks[idx]!.slice(endInChunk - length, endInChunk)
  }
  let acc = chunks[idx]!.slice(0, endInChunk)
  let prev = idx - 1
  while (prev >= 0 && acc.length < length) {
    const ch = chunks[prev]!
    const need = length - acc.length
    acc = (ch.length <= need ? ch : ch.slice(ch.length - need)) + acc
    prev -= 1
  }
  return acc
}

/**
 * Translation-invariant Winnowing anchor hash over `[start, end)` in `source` (zero slice copy).
 * Selects the local minimum 2-char signature in `[start..start+10)` and hashes 40 consecutive
 * non-whitespace case-folded characters from that anchor, making the tag invariant to
 * arbitrary chunk boundaries, period lengths (1..8000), and whitespace/case variations
 * while spanning wider than ~35-char structured enumeration template fragments.
 */
function computeWinnowingAnchorTagRange(source: string, start: number, end: number): number {
  const span = end - start
  if (span < 64) return 0
  const winEnd = start + Math.min(24, span - 48)
  let bestStart = start
  let bestScore = 0xffffffff
  for (let i = start; i <= winEnd; i += 1) {
    const c0 = source.charCodeAt(i) | 32
    const c1 = source.charCodeAt(i + 1) | 32
    const score = (Math.imul(c0, 0x9e3779b1) ^ Math.imul(c1, 0x85ebca77)) >>> 0
    if (score < bestScore) {
      bestScore = score
      bestStart = i
    }
  }
  let h = 0x811c9dc5
  let count = 0
  for (let i = bestStart; i < end && count < 40; i += 1) {
    const raw = source.charCodeAt(i)
    if (raw <= 32) continue
    const folded = raw >= 65 && raw <= 90 ? raw | 32 : raw
    h = Math.imul(h ^ folded, 0x01000193)
    count += 1
  }
  return count >= 36 ? h | 1 : 0
}

function tailMayCompressBelowThreshold(
  tail: string,
  minTailBytes: number,
  maxCompressionRatio: number
): boolean {
  const len = tail.length
  if (len * 3 < minTailBytes) return false
  if (maxCompressionRatio > 0.25) return true
  const probeLen = Math.min(
    36,
    Math.max(16, Math.floor(2.88 / Math.max(0.01, maxCompressionRatio)))
  )
  if (len < probeLen * 4) return true
  const startSpan = Math.floor(len * 0.45)
  const usableSpan = len - probeLen - startSpan
  if (usableSpan <= 0) return true

  let hits = 0
  for (let p = 0; p < 8; p += 1) {
    const pos = startSpan + Math.floor((usableSpan * p) / 7)
    const firstIdx = tail.indexOf(tail.slice(pos, pos + probeLen))
    if (firstIdx >= 0 && firstIdx < pos) {
      hits += 1
      if (hits >= 2) return true
    } else if (p === 6 && hits === 0) {
      return false
    }
  }
  return false
}

export class ThinkingLoopDetector {
  private readonly cfg: Required<Omit<ThinkingLoopDetectorOptions, 'now'>>
  private readonly now: () => number
  private readonly isDefaultClock: boolean
  private chunks: string[] = []
  private unparsedChunks: string[] | null = null
  private pendingSegment = ''
  private parsedChars = 0
  private segQueue: WindowSegmentEntry[] | null = null
  private segHead = 0
  private windowCounts: Map<number, number> | null = null
  private freqHistogram: number[] | null = null
  private maxRepeatCount = 0
  private windowSegmentCount = 0
  private totalLength = 0
  private firstRepeatedOffset: number | undefined
  private nextCheckAt: number
  private nextClockSampleAt = 0
  private startedAtMs: number | undefined
  private triggered: ThinkingLoopDetection | undefined
  private exactMode: boolean
  private lastAnchorOffset = 0
  private anchorGen = 0

  constructor(options?: ThinkingLoopDetectorOptions) {
    if (options === undefined) {
      this.cfg = DEFAULT_THINKING_LOOP_OPTIONS
      this.isDefaultClock = true
      this.now = Date.now
    } else {
      const { now, ...rest } = options
      this.cfg = { ...DEFAULT_THINKING_LOOP_OPTIONS, ...rest }
      this.isDefaultClock = now === undefined
      this.now = now ?? Date.now
    }
    this.nextCheckAt = this.cfg.minCharsForRepetitionCheck
    // Small test windows (<= 4096 chars) or short segments (< 32 chars) run exact tracking immediately.
    this.exactMode = this.cfg.windowChars <= 4_096 || this.cfg.minSegmentChars < 32
    if (this.exactMode) {
      this.ensureExactStructures()
    }
  }

  private ensureExactStructures(): void {
    if (!this.windowCounts) {
      this.unparsedChunks = []
      this.segQueue = []
      this.windowCounts = new Map<number, number>()
      this.freqHistogram = [0]
    }
  }

  private materializeBuffer(): string {
    if (this.chunks.length === 0) return ''
    if (this.chunks.length === 1) return this.chunks[0]!
    const merged = this.chunks.join('')
    this.chunks = [merged]
    return merged
  }

  get totalChars(): number {
    return this.totalLength
  }

  get text(): string {
    return this.materializeBuffer()
  }

  get detection(): ThinkingLoopDetection | undefined {
    return this.triggered
  }

  get maxPureThinkingMs(): number {
    return this.cfg.maxPureThinkingMs
  }

  get maxPureThinkingIdleMs(): number {
    return this.cfg.maxPureThinkingIdleMs
  }

  get elapsedMs(): number | undefined {
    return this.startedAtMs !== undefined ? Math.max(0, this.now() - this.startedAtMs) : undefined
  }

  markThinkingStarted(): void {
    if (this.startedAtMs === undefined) {
      this.startedAtMs = this.now()
    }
  }

  /**
   * Builds the compacted head+tail excerpt directly from raw chunks in O(head + tail)
   * without joining the entire accumulated reasoning stream.
   */
  buildCompactedExcerpt(
    detection: ThinkingLoopDetection,
    options?: Pick<ThinkingLoopDetectorOptions, 'preservedHeadChars' | 'preservedTailChars'>
  ): string {
    return formatCompactedThinkingFromChunks(this.chunks, detection, options)
  }

  /**
   * Extracts bounded reasoning text strictly before `firstRepeatedOffset` (the exact onset
   * of segment repetition) in O(maxChars) without copying the degenerate loop body.
   */
  extractPreLoopPrefix(maxChars = 2_400): string | undefined {
    if (this.totalLength === 0 || maxChars <= 0) return undefined
    const cutoff =
      this.firstRepeatedOffset !== undefined && this.firstRepeatedOffset > 0
        ? Math.min(this.firstRepeatedOffset, this.totalLength)
        : Math.min(this.totalLength, maxChars)
    if (cutoff <= 0) return undefined
    const prefixChunks: string[] = []
    let remaining = cutoff
    for (let i = 0; i < this.chunks.length && remaining > 0; i += 1) {
      const ch = this.chunks[i]!
      if (ch.length <= remaining) {
        prefixChunks.push(ch)
        remaining -= ch.length
      } else {
        prefixChunks.push(stripTrailingLoneHighSurrogate(ch.slice(0, remaining)))
        remaining = 0
      }
    }
    const headBudget = Math.min(900, Math.floor(maxChars * 0.45))
    const tailBudget = Math.max(0, maxChars - headBudget)
    const sliced = extractHeadTailSlices(prefixChunks, '', headBudget, tailBudget)
    if (sliced.trimmedLength === 0) return undefined
    if (sliced.fullTrimmed !== undefined) return sliced.fullTrimmed
    return `${sliced.head}\n${sliced.tail}`.trim()
  }

  checkElapsed(): ThinkingLoopDetection | undefined {
    if (this.triggered || this.startedAtMs === undefined) return this.triggered
    if (this.cfg.maxPureThinkingMs <= 0) return undefined
    const elapsedMs = Math.max(0, this.now() - this.startedAtMs)
    if (elapsedMs >= this.cfg.maxPureThinkingMs) {
      this.triggered = {
        reason: 'excessive_thinking_duration',
        totalChars: this.totalLength,
        elapsedMs
      }
      return this.triggered
    }
    return undefined
  }

  private incrementSegmentCount(hash: number, segStartOffset?: number): void {
    const counts = this.windowCounts!
    const hist = this.freqHistogram!
    const prev = counts.get(hash) ?? 0
    if (prev >= 1 && this.firstRepeatedOffset === undefined && segStartOffset !== undefined) {
      this.firstRepeatedOffset = segStartOffset
    }
    const next = prev + 1
    counts.set(hash, next)
    if (prev > 0) {
      hist[prev] = (hist[prev] ?? 1) - 1
    }
    hist[next] = (hist[next] ?? 0) + 1
    if (next > this.maxRepeatCount) {
      this.maxRepeatCount = next
    }
    this.windowSegmentCount += 1
  }

  private decrementSegmentCount(hash: number): void {
    const counts = this.windowCounts!
    const hist = this.freqHistogram!
    const prev = counts.get(hash) ?? 0
    if (prev <= 0) return
    hist[prev] = Math.max(0, (hist[prev] ?? 1) - 1)
    if (prev === 1) {
      counts.delete(hash)
    } else {
      const next = prev - 1
      counts.set(hash, next)
      hist[next] = (hist[next] ?? 0) + 1
    }
    while (this.maxRepeatCount > 0 && (hist[this.maxRepeatCount] ?? 0) === 0) {
      this.maxRepeatCount -= 1
    }
    this.windowSegmentCount -= 1
  }

  private ingestIncrementalBatch(newBatch: string): void {
    if (!newBatch) return
    const minSegChars = this.cfg.minSegmentChars
    const toSplit = this.pendingSegment ? this.pendingSegment + newBatch : newBatch
    const baseOffset = this.parsedChars - this.pendingSegment.length
    this.parsedChars += newBatch.length

    let segStart = 0
    let i = 0
    let sawDelimiter = false
    while (i < toSplit.length) {
      if (!isSegmentDelimiterCode(toSplit.charCodeAt(i))) {
        i += 1
        continue
      }
      sawDelimiter = true
      const segEnd = i
      while (i < toSplit.length && isSegmentDelimiterCode(toSplit.charCodeAt(i))) {
        i += 1
      }
      if (segEnd - segStart >= minSegChars) {
        const hash = hashNormalizedSegmentSlice(toSplit, segStart, segEnd, minSegChars)
        if (hash !== undefined) {
          this.segQueue!.push({ endPos: baseOffset + segEnd, hash })
          this.incrementSegmentCount(hash, Math.max(0, baseOffset + segStart))
        }
      }
      segStart = i
    }

    if (!sawDelimiter) {
      this.pendingSegment =
        toSplit.length > this.cfg.windowChars
          ? toSplit.slice(toSplit.length - this.cfg.windowChars)
          : toSplit
      return
    }

    const trailingLen = toSplit.length - segStart
    this.pendingSegment =
      trailingLen === 0
        ? ''
        : trailingLen > this.cfg.windowChars
          ? toSplit.slice(toSplit.length - this.cfg.windowChars)
          : toSplit.slice(segStart)
  }

  private evictExpiredSegments(cutoff: number): void {
    const queue = this.segQueue!
    const minVisibleChars = this.cfg.minSegmentChars
    while (this.segHead < queue.length && queue[this.segHead]!.endPos - cutoff < minVisibleChars) {
      const expired = queue[this.segHead]!
      this.segHead += 1
      this.decrementSegmentCount(expired.hash)
    }
    if (this.segHead > 64 && this.segHead * 2 >= queue.length) {
      this.segQueue = queue.slice(this.segHead)
      this.segHead = 0
    }
  }

  /**
   * Samples 4 Winnowing anchors per newly arrived interval directly from `this.chunks`
   * (zero full-string join, O(1) typed-array lookup). Returns `true` and switches to
   * permanent `exactMode` the instant any 34-char non-whitespace anchor recurs.
   */
  private checkOrRecordAnchorTag(gen: number, tag: number): boolean {
    if (tag === 0) return false
    const slot = (tag >>> 0) & ANCHOR_TABLE_MASK
    if (sharedAnchorStamps[slot] === gen && sharedAnchorValues[slot] === tag) return true
    sharedAnchorStamps[slot] = gen
    sharedAnchorValues[slot] = tag
    return false
  }

  private probeWinnowingAnchorsForRecurrence(): boolean {
    const SAMPLE_LEN = 80
    const endPos = this.totalLength
    const span = endPos - this.lastAnchorOffset
    if (endPos < SAMPLE_LEN * 2 || span < SAMPLE_LEN) return false
    if (this.anchorGen === 0) this.anchorGen = allocateAnchorGeneration()
    const gen = this.anchorGen
    const isInitialSweep = this.lastAnchorOffset === 0
    this.lastAnchorOffset = endPos
    const lastChunk = this.chunks[this.chunks.length - 1]!
    const singleInterval = span <= this.cfg.checkIntervalChars * 2
    if (!isInitialSweep && singleInterval && lastChunk.length >= SAMPLE_LEN) {
      return this.checkOrRecordAnchorTag(
        gen,
        computeWinnowingAnchorTagRange(lastChunk, lastChunk.length - SAMPLE_LEN, lastChunk.length)
      )
    }
    const numProbes = isInitialSweep
      ? 4
      : singleInterval
        ? 1
        : Math.min(16, Math.max(3, Math.ceil(span / 1000)))
    const maxBack = Math.min(endPos - SAMPLE_LEN, span - SAMPLE_LEN)
    for (let p = 0; p < numProbes; p += 1) {
      const backOffset = numProbes === 1 ? 0 : Math.floor((maxBack * p) / (numProbes - 1))
      const tag =
        backOffset + SAMPLE_LEN <= lastChunk.length
          ? computeWinnowingAnchorTagRange(
              lastChunk,
              lastChunk.length - backOffset - SAMPLE_LEN,
              lastChunk.length - backOffset
            )
          : computeWinnowingAnchorTagRange(
              extractTailSampleAtBackOffset(this.chunks, backOffset, SAMPLE_LEN),
              0,
              SAMPLE_LEN
            )
      if (this.checkOrRecordAnchorTag(gen, tag)) return true
    }
    return false
  }

  private activateExactModeWithBackfill(): void {
    this.exactMode = true
    this.ensureExactStructures()
    this.unparsedChunks!.length = 0
    const backfillChars = Math.min(this.totalLength, this.cfg.windowChars + 2_048)
    const windowSlice = extractTailWindowFromChunks(this.chunks, this.totalLength, backfillChars)
    this.parsedChars = this.totalLength - windowSlice.length
    this.pendingSegment = ''
    this.ingestIncrementalBatch(windowSlice)
    this.evictExpiredSegments(this.totalLength - this.cfg.windowChars)
  }

  private recordRepetitiveTrigger(
    total: number,
    details: { repeatedCount?: number; uniqueRatio?: number; compressionRatio?: number }
  ): ThinkingLoopDetection {
    const elapsedMs = this.elapsedMs
    this.triggered = {
      reason: 'repetitive_loop',
      totalChars: total,
      ...details,
      ...(elapsedMs !== undefined ? { elapsedMs } : {})
    }
    return this.triggered
  }

  private evaluateExactWindowLoop(total: number): ThinkingLoopDetection | undefined {
    const counts = this.windowCounts!
    let segmentCount = this.windowSegmentCount
    let uniqueCount = counts.size
    let topCount = this.maxRepeatCount
    if (this.pendingSegment.length >= this.cfg.minSegmentChars) {
      const pendingHash = hashNormalizedSegmentSlice(
        this.pendingSegment,
        0,
        this.pendingSegment.length,
        this.cfg.minSegmentChars
      )
      if (pendingHash !== undefined) {
        segmentCount += 1
        const pendingNext = (counts.get(pendingHash) ?? 0) + 1
        if (pendingNext === 1) uniqueCount += 1
        if (pendingNext > topCount) topCount = pendingNext
      }
    }
    if (segmentCount >= this.cfg.minSegmentsInWindow) {
      const uniqueRatio = uniqueCount / segmentCount
      if (
        topCount >= this.cfg.maxSegmentRepeats ||
        (segmentCount >= this.cfg.minSegmentsForRatioCheck &&
          uniqueRatio < this.cfg.minUniqueSegmentRatio)
      ) {
        return this.recordRepetitiveTrigger(total, { repeatedCount: topCount, uniqueRatio })
      }
    }
    const tail = extractTailWindowFromChunks(this.chunks, total, this.cfg.windowChars)
    if (
      !tailMayCompressBelowThreshold(
        tail,
        this.cfg.minTailBytesForCompressionCheck,
        this.cfg.maxCompressionRatio
      )
    )
      return undefined
    const tailBuf = Buffer.from(tail, 'utf8')
    if (tailBuf.length < this.cfg.minTailBytesForCompressionCheck) return undefined
    const compressionRatio = deflateSync(tailBuf, { level: 1 }).length / tailBuf.length
    return compressionRatio < this.cfg.maxCompressionRatio
      ? this.recordRepetitiveTrigger(total, { compressionRatio })
      : undefined
  }

  feed(delta: string): ThinkingLoopDetection | undefined {
    if (this.triggered || !delta) return this.triggered
    if (this.startedAtMs === undefined) {
      this.startedAtMs = this.now()
      this.nextClockSampleAt = 16_384
    }
    this.chunks.push(delta)
    if (this.exactMode) this.unparsedChunks!.push(delta)
    this.totalLength += delta.length
    const total = this.totalLength
    if (!this.isDefaultClock || total >= this.nextClockSampleAt) {
      this.nextClockSampleAt = total + 16_384
      const elapsedHit = this.checkElapsed()
      if (elapsedHit) return elapsedHit
    }
    if (total >= this.cfg.maxPureThinkingChars) {
      const elapsedMs = this.elapsedMs
      this.triggered = {
        reason: 'excessive_thinking',
        totalChars: total,
        ...(elapsedMs !== undefined ? { elapsedMs } : {})
      }
      return this.triggered
    }
    if (total < this.nextCheckAt) return undefined
    this.nextCheckAt = total + this.cfg.checkIntervalChars
    if (!this.exactMode) {
      if (delta.length < this.cfg.windowChars && !this.probeWinnowingAnchorsForRecurrence())
        return undefined
      this.activateExactModeWithBackfill()
    } else {
      const unparsed = this.unparsedChunks!
      const newBatch =
        unparsed.length === 0 ? '' : unparsed.length === 1 ? unparsed[0]! : unparsed.join('')
      unparsed.length = 0
      this.ingestIncrementalBatch(newBatch)
      this.evictExpiredSegments(total - this.cfg.windowChars)
    }
    return this.evaluateExactWindowLoop(total)
  }
}
