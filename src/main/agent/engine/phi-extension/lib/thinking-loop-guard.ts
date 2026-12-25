import { deflateSync } from 'node:zlib'

export type ThinkingLoopReason =
  | 'repetitive_loop'
  | 'excessive_thinking'
  | 'excessive_thinking_duration'

export interface ThinkingLoopDetection {
  readonly reason: ThinkingLoopReason
  readonly totalChars: number
  readonly elapsedMs?: number
  readonly repeatedCount?: number
  readonly uniqueRatio?: number
  readonly compressionRatio?: number
}

export interface ThinkingLoopInterruptionMeta {
  readonly detection: ThinkingLoopDetection
  readonly excerpt: string
}

export interface ThinkingRecoveryMeta {
  readonly recoveryClampApplied: true
  readonly recoveryDowngraded: boolean
  readonly originalReasoning?: string
  readonly effectiveReasoning?: string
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
  /** Hard cap on pure-thinking wall-clock duration (ms) with no text or tool call output. */
  readonly maxPureThinkingMs?: number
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
    maxPureThinkingMs: 120_000,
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
  >
> = Object.freeze({
  minCharsForRepetitionCheck: 3_000,
  checkIntervalChars: 1_000,
  windowChars: 6_000,
  maxPureThinkingChars: 6_000,
  maxPureThinkingMs: 30_000
})

/**
 * Marker placed inside `<phi_execution_harness>` on the 2nd pure-thinking recovery turn
 * so the stream wrapper applies a strictly one-shot clamp and optional reasoning downgrade.
 */
export const PHI_THINKING_RECOVERY_CLAMP_TAG =
  '<phi_thinking_recovery mode="one_shot_clamp" />' as const

const DOWNGRADABLE_REASONING_LEVELS = new Set(['medium', 'high', 'xhigh', 'max'])

export function isStrictNoThinkingRecoveryDowngradeEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  const raw = env.PHI_DISABLE_THINKING_RECOVERY_DOWNGRADE?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

export function downgradeReasoningForRecovery(reasoning: unknown): {
  readonly downgraded: boolean
  readonly originalReasoning?: string
  readonly effectiveReasoning?: string
} {
  if (typeof reasoning !== 'string') return { downgraded: false }
  const normalized = reasoning.trim().toLowerCase()
  if (!DOWNGRADABLE_REASONING_LEVELS.has(normalized)) {
    return { downgraded: false, originalReasoning: reasoning, effectiveReasoning: reasoning }
  }
  return {
    downgraded: true,
    originalReasoning: reasoning,
    effectiveReasoning: 'low'
  }
}

function extractMessageContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (
      item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'text' &&
      typeof (item as { text?: unknown }).text === 'string'
    ) {
      parts.push((item as { text: string }).text)
    }
  }
  return parts.join('\n')
}

/**
 * Checks trailing non-assistant messages (after the latest assistant turn) so
 * one-shot recovery clamping works with both OMP's `role: 'developer'`
 * (`session-stop-continuation`) and `role: 'user'` / `role: 'custom'` adapters,
 * even when another developer reminder follows, while never leaking past the
 * next assistant message or mutating session-level thinkingLevel.
 */
export function contextHasThinkingRecoveryClampMarker(context: unknown): boolean {
  if (!context || typeof context !== 'object') return false
  const messages = (context as { messages?: unknown }).messages
  if (!Array.isArray(messages) || messages.length === 0) return false
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i]
    if (!entry || typeof entry !== 'object') continue
    const record = entry as { role?: unknown; content?: unknown }
    if (record.role === 'assistant') break
    if (record.role !== 'developer' && record.role !== 'user' && record.role !== 'custom') {
      continue
    }
    const text = extractMessageContentText(record.content)
    if (
      text.includes(PHI_THINKING_RECOVERY_CLAMP_TAG) &&
      text.includes('<phi_execution_harness>')
    ) {
      return true
    }
  }
  return false
}

const SEGMENT_SPLIT_RE = /[\n.!?。！？]+/u
const WHITESPACE_RE = /\s+/gu

export const PHI_THINKING_LOOP_INTERRUPTED_FIELD = 'phiThinkingLoopInterrupted' as const

/**
 * Out-of-band WeakMap linking synthetic thinking-loop-interrupted AssistantMessage
 * objects to their structured interruption metadata (avoiding magic-string parsing
 * in model content).
 */
const interruptedMessages = new WeakMap<object, ThinkingLoopInterruptionMeta>()
const recoveryMessages = new WeakMap<object, ThinkingRecoveryMeta>()

export function recordThinkingRecoveryMeta(message: object, meta: ThinkingRecoveryMeta): void {
  recoveryMessages.set(message, meta)
}

export function getThinkingRecoveryMeta(message: unknown): ThinkingRecoveryMeta | undefined {
  if (!message || typeof message !== 'object') return undefined
  return recoveryMessages.get(message)
}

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

function collectThinkingBlockText(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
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
  return parts.join('\n').trim()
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
  const combined = collectThinkingBlockText(message)
  return combined || undefined
}

/**
 * Extracts a bounded head+tail excerpt from any AssistantMessage's thinking blocks,
 * even when the turn ended naturally via `stopReason: 'length'` rather than a
 * mid-stream ThinkingLoopDetector abort.
 */
export function extractRawThinkingExcerpt(
  message: unknown,
  options?: Pick<ThinkingLoopDetectorOptions, 'preservedHeadChars' | 'preservedTailChars'>
): string | undefined {
  const combined = collectThinkingBlockText(message)
  if (!combined) return undefined
  const headChars = options?.preservedHeadChars ?? DEFAULT_THINKING_LOOP_OPTIONS.preservedHeadChars
  const tailChars = options?.preservedTailChars ?? DEFAULT_THINKING_LOOP_OPTIONS.preservedTailChars
  if (combined.length <= headChars + tailChars + 200) return combined
  return `${combined.slice(0, headChars).trimEnd()}\n\n[... ${combined.length} chars of reasoning omitted ...]\n\n${combined.slice(-tailChars).trimStart()}`
}

export function buildCompactedThinkingOnLoop(
  thinking: string,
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
        : 'excessive thinking'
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
  private readonly cfg: Required<Omit<ThinkingLoopDetectorOptions, 'now'>>
  private readonly now: () => number
  private chunks: string[] = []
  private totalLength = 0
  private nextCheckAt: number
  private startedAtMs: number | undefined
  private triggered: ThinkingLoopDetection | undefined

  constructor(options?: ThinkingLoopDetectorOptions) {
    const { now, ...rest } = options ?? {}
    this.cfg = {
      ...DEFAULT_THINKING_LOOP_OPTIONS,
      ...rest
    }
    this.now = now ?? Date.now
    this.nextCheckAt = this.cfg.minCharsForRepetitionCheck
  }

  private materializeBuffer(): string {
    if (this.chunks.length === 0) return ''
    if (this.chunks.length === 1) return this.chunks[0]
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

  feed(delta: string): ThinkingLoopDetection | undefined {
    if (this.triggered || !delta) return this.triggered
    if (this.startedAtMs === undefined) {
      this.startedAtMs = this.now()
    }
    this.chunks.push(delta)
    this.totalLength += delta.length
    const total = this.totalLength

    const elapsedHit = this.checkElapsed()
    if (elapsedHit) return elapsedHit

    if (total >= this.cfg.maxPureThinkingChars) {
      this.triggered = {
        reason: 'excessive_thinking',
        totalChars: total
      }
      return this.triggered
    }

    if (total < this.nextCheckAt) return undefined
    this.nextCheckAt = total + this.cfg.checkIntervalChars

    const full = this.materializeBuffer()
    const tail = total > this.cfg.windowChars ? full.slice(total - this.cfg.windowChars) : full

    // 1. Language/punctuation-agnostic compression ratio check (single UTF-8 encode reused by zlib)
    if (tail.length * 3 >= this.cfg.minTailBytesForCompressionCheck) {
      const tailBuf = Buffer.from(tail, 'utf8')
      const rawBytes = tailBuf.length
      if (rawBytes >= this.cfg.minTailBytesForCompressionCheck) {
        const compressedBytes = deflateSync(tailBuf, { level: 1 }).length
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
    }

    // 2. Normalized sentence/line repetition check (single-pass with length pruning)
    const rawParts = tail.split(SEGMENT_SPLIT_RE)
    const counts = new Map<string, number>()
    let segmentCount = 0
    let topCount = 0
    const minSegChars = this.cfg.minSegmentChars
    for (let i = 0; i < rawParts.length; i += 1) {
      const raw = rawParts[i]
      if (raw.length < minSegChars) continue
      const seg = raw.trim().toLowerCase().replace(WHITESPACE_RE, ' ')
      if (seg.length < minSegChars) continue
      segmentCount += 1
      const next = (counts.get(seg) ?? 0) + 1
      counts.set(seg, next)
      if (next > topCount) topCount = next
    }

    if (segmentCount < this.cfg.minSegmentsInWindow) return undefined

    const uniqueRatio = counts.size / segmentCount
    if (
      topCount >= this.cfg.maxSegmentRepeats ||
      (segmentCount >= this.cfg.minSegmentsForRatioCheck &&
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
