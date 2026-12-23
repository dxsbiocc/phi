import { deflateSync } from 'node:zlib'

export type ThinkingLoopReason = 'repetitive_loop' | 'excessive_thinking'

export interface ThinkingLoopDetection {
  readonly reason: ThinkingLoopReason
  readonly totalChars: number
  readonly repeatedCount?: number
  readonly uniqueRatio?: number
  readonly compressionRatio?: number
}

export interface ThinkingLoopInterruptionMeta {
  readonly detection: ThinkingLoopDetection
  readonly excerpt: string
}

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
  /** Maximum characters kept from the head of truncated thinking. */
  readonly preservedHeadChars?: number
  /** Maximum characters kept from the tail of truncated thinking. */
  readonly preservedTailChars?: number
}

export const DEFAULT_THINKING_LOOP_OPTIONS: Required<ThinkingLoopDetectorOptions> = Object.freeze({
  minCharsForRepetitionCheck: 32_000,
  checkIntervalChars: 2_000,
  windowChars: 20_000,
  minSegmentChars: 40,
  minSegmentsInWindow: 20,
  maxSegmentRepeats: 6,
  minSegmentsForRatioCheck: 24,
  minUniqueSegmentRatio: 0.5,
  minTailBytesForCompressionCheck: 12_000,
  maxCompressionRatio: 0.18,
  maxPureThinkingChars: 160_000,
  preservedHeadChars: 900,
  preservedTailChars: 900
})

const SEGMENT_SPLIT_RE = /[\n.!?。！？]+/u
const WHITESPACE_RE = /\s+/gu

export const PHI_THINKING_LOOP_INTERRUPTED_FIELD = 'phiThinkingLoopInterrupted' as const

/**
 * Out-of-band WeakMap linking synthetic thinking-loop-interrupted AssistantMessage
 * objects to their structured interruption metadata (avoiding magic-string parsing
 * in model content).
 */
const interruptedMessages = new WeakMap<object, ThinkingLoopInterruptionMeta>()

export function recordThinkingLoopInterruption(
  message: object,
  meta: ThinkingLoopInterruptionMeta
): void {
  interruptedMessages.set(message, meta)
}

export function getThinkingLoopInterruption(
  message: unknown
): ThinkingLoopInterruptionMeta | undefined {
  if (!message || typeof message !== 'object') return undefined
  return interruptedMessages.get(message)
}

/**
 * Clone- and RPC-safe predicate: checks both the in-process WeakMap and the
 * lightweight serializable boolean stamp on the synthetic AssistantMessage
 * (which survives `translateOmpEvent` shallow cloning and SSH JSON RPC).
 */
export function isThinkingLoopInterruptedMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  if (interruptedMessages.has(message)) return true
  return (message as Record<string, unknown>)[PHI_THINKING_LOOP_INTERRUPTED_FIELD] === true
}

/**
 * Returns the bounded thinking excerpt for an interrupted message, preferring
 * in-process WeakMap metadata and falling back to the compacted thinking block
 * if the message was cloned across boundaries.
 */
export function extractThinkingLoopExcerpt(message: unknown): string | undefined {
  const meta = getThinkingLoopInterruption(message)
  if (meta) return meta.excerpt
  if (!isThinkingLoopInterruptedMessage(message)) return undefined
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'thinking' &&
      typeof (block as { thinking?: unknown }).thinking === 'string'
    ) {
      parts.push((block as { thinking: string }).thinking)
    }
  }
  const combined = parts.join('\n').trim()
  return combined || undefined
}

export function buildCompactedThinkingOnLoop(
  thinking: string,
  detection: ThinkingLoopDetection,
  options?: Pick<ThinkingLoopDetectorOptions, 'preservedHeadChars' | 'preservedTailChars'>
): string {
  const headChars = options?.preservedHeadChars ?? DEFAULT_THINKING_LOOP_OPTIONS.preservedHeadChars
  const tailChars = options?.preservedTailChars ?? DEFAULT_THINKING_LOOP_OPTIONS.preservedTailChars
  const reasonLabel =
    detection.reason === 'repetitive_loop' ? 'repetitive reasoning loop' : 'excessive thinking'
  const divider = `[... truncated after ${detection.totalChars} chars (${reasonLabel}) ...]`
  const trimmed = thinking.trim()
  if (trimmed.length <= headChars + tailChars + 200) {
    return trimmed ? `${trimmed}\n\n${divider}` : divider
  }
  const head = trimmed.slice(0, headChars).trimEnd()
  const tail = trimmed.slice(-tailChars).trimStart()
  return `${head}\n\n${divider}\n\n${tail}`
}

export class ThinkingLoopDetector {
  private readonly cfg: Required<ThinkingLoopDetectorOptions>
  private buffer = ''
  private nextCheckAt: number
  private triggered: ThinkingLoopDetection | undefined

  constructor(options?: ThinkingLoopDetectorOptions) {
    this.cfg = {
      ...DEFAULT_THINKING_LOOP_OPTIONS,
      ...options
    }
    this.nextCheckAt = this.cfg.minCharsForRepetitionCheck
  }

  get totalChars(): number {
    return this.buffer.length
  }

  get text(): string {
    return this.buffer
  }

  get detection(): ThinkingLoopDetection | undefined {
    return this.triggered
  }

  feed(delta: string): ThinkingLoopDetection | undefined {
    if (this.triggered || !delta) return this.triggered
    this.buffer += delta
    const total = this.buffer.length

    if (total >= this.cfg.maxPureThinkingChars) {
      this.triggered = {
        reason: 'excessive_thinking',
        totalChars: total
      }
      return this.triggered
    }

    if (total < this.nextCheckAt) return undefined
    this.nextCheckAt = total + this.cfg.checkIntervalChars

    const tail =
      total > this.cfg.windowChars ? this.buffer.slice(total - this.cfg.windowChars) : this.buffer

    // 1. Language/punctuation-agnostic compression ratio check (catches paraphrase & unpunctuated loops)
    const rawBytes = Buffer.byteLength(tail, 'utf8')
    if (rawBytes >= this.cfg.minTailBytesForCompressionCheck) {
      const compressedBytes = deflateSync(tail, { level: 1 }).length
      const compressionRatio = compressedBytes / rawBytes
      if (compressionRatio < this.cfg.maxCompressionRatio) {
        this.triggered = {
          reason: 'repetitive_loop',
          totalChars: total,
          compressionRatio
        }
        return this.triggered
      }
    }

    // 2. Normalized sentence/line repetition check
    const segments = tail
      .split(SEGMENT_SPLIT_RE)
      .map((part) => part.trim().toLowerCase().replace(WHITESPACE_RE, ' '))
      .filter((part) => part.length >= this.cfg.minSegmentChars)

    if (segments.length < this.cfg.minSegmentsInWindow) return undefined

    const counts = new Map<string, number>()
    let topCount = 0
    for (const seg of segments) {
      const next = (counts.get(seg) ?? 0) + 1
      counts.set(seg, next)
      if (next > topCount) topCount = next
    }
    const uniqueRatio = counts.size / segments.length
    if (
      topCount >= this.cfg.maxSegmentRepeats ||
      (segments.length >= this.cfg.minSegmentsForRatioCheck &&
        uniqueRatio < this.cfg.minUniqueSegmentRatio)
    ) {
      this.triggered = {
        reason: 'repetitive_loop',
        totalChars: total,
        repeatedCount: topCount,
        uniqueRatio
      }
      return this.triggered
    }

    return undefined
  }
}
