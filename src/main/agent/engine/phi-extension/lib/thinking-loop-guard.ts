import { deflateSync } from 'node:zlib'

export type ThinkingLoopReason =
  | 'repetitive_loop'
  | 'excessive_thinking'
  | 'excessive_thinking_duration'
  | 'pure_thinking_max_tokens'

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

const EFFORT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const DOWNGRADABLE_REASONING_LEVELS = new Set(['medium', 'high', 'xhigh', 'max', 'persistent'])

export function isStrictNoThinkingRecoveryDowngradeEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  const raw = env.PHI_DISABLE_THINKING_RECOVERY_DOWNGRADE?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function resolveModelSupportedEfforts(model: unknown): readonly string[] | undefined {
  if (!model || typeof model !== 'object') return undefined
  const record = model as { reasoning?: unknown; thinking?: unknown }
  if (record.reasoning === false) return []
  if (!record.thinking || typeof record.thinking !== 'object') return undefined
  const efforts = (record.thinking as { efforts?: unknown }).efforts
  if (!Array.isArray(efforts)) return undefined
  return efforts
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0)
}

/**
 * Computes a safe single-turn reasoning downgrade that respects `model.reasoning`
 * and `model.thinking.efforts` so `@oh-my-pi/pi-ai`'s `requireSupportedEffort`
 * never throws on models whose supported efforts omit `'low'` (e.g. `['high', 'xhigh']`,
 * `['minimal', 'high']`, or `['medium', 'high']`).
 */
export function downgradeReasoningForRecovery(
  reasoning: unknown,
  model?: unknown
): {
  readonly downgraded: boolean
  readonly originalReasoning?: string
  readonly effectiveReasoning?: string
} {
  if (typeof reasoning !== 'string') return { downgraded: false }
  const normalized = reasoning.trim().toLowerCase()
  if (!DOWNGRADABLE_REASONING_LEVELS.has(normalized)) {
    return { downgraded: false, originalReasoning: reasoning, effectiveReasoning: reasoning }
  }
  const supportedEfforts = resolveModelSupportedEfforts(model)
  if (supportedEfforts === undefined) {
    return {
      downgraded: true,
      originalReasoning: reasoning,
      effectiveReasoning: 'low'
    }
  }
  const currentIdx =
    normalized === 'persistent'
      ? EFFORT_LADDER.length
      : EFFORT_LADDER.indexOf(normalized as (typeof EFFORT_LADDER)[number])
  if (currentIdx <= 0 || supportedEfforts.length === 0) {
    return { downgraded: false, originalReasoning: reasoning, effectiveReasoning: reasoning }
  }
  let target: string | undefined
  if (supportedEfforts.includes('low')) {
    target = 'low'
  } else if (supportedEfforts.includes('minimal')) {
    target = 'minimal'
  } else {
    for (let i = 0; i < currentIdx; i += 1) {
      const candidate = EFFORT_LADDER[i]
      if (supportedEfforts.includes(candidate)) {
        target = candidate
        break
      }
    }
  }
  if (!target) {
    return { downgraded: false, originalReasoning: reasoning, effectiveReasoning: reasoning }
  }
  return {
    downgraded: true,
    originalReasoning: reasoning,
    effectiveReasoning: target
  }
}

/**
 * Coerces a recovery-turn `reasoning` option to a level actually supported by an
 * authoritative `model` (used by Desktop ModelGatewayManager when a remote SSH proxy
 * downgraded to `'low'` without knowing custom/restricted desktop `thinking.efforts`).
 * Returns `undefined` when `model.reasoning === false` or `efforts` is empty.
 */
export function coerceRecoveryReasoningForModel(
  reasoning: unknown,
  model: unknown
): string | undefined {
  if (typeof reasoning !== 'string') return undefined
  const normalized = reasoning.trim().toLowerCase()
  if (!normalized) return undefined
  const supportedEfforts = resolveModelSupportedEfforts(model)
  if (supportedEfforts === undefined) return normalized
  if (supportedEfforts.length === 0) return undefined
  if (supportedEfforts.includes(normalized)) return normalized
  for (let i = 0; i < EFFORT_LADDER.length; i += 1) {
    const candidate = EFFORT_LADDER[i]
    if (supportedEfforts.includes(candidate)) return candidate
  }
  return supportedEfforts[0]
}

const HARNESS_OPEN_TAG = '<phi_execution_harness>'
const HARNESS_CLOSE_TAG = '</phi_execution_harness>'

function textHasRecoveryClampMarker(text: string): boolean {
  if (!text.includes(PHI_THINKING_RECOVERY_CLAMP_TAG)) return false
  let searchFrom = 0
  while (searchFrom < text.length) {
    const openIdx = text.indexOf(HARNESS_OPEN_TAG, searchFrom)
    if (openIdx === -1) return false
    const bodyStart = openIdx + HARNESS_OPEN_TAG.length
    const closeIdx = text.indexOf(HARNESS_CLOSE_TAG, bodyStart)
    const bodyEnd = closeIdx === -1 ? text.length : closeIdx
    const tagIdx = text.indexOf(PHI_THINKING_RECOVERY_CLAMP_TAG, bodyStart)
    if (tagIdx !== -1 && tagIdx < bodyEnd) return true
    if (closeIdx === -1) return false
    searchFrom = closeIdx + HARNESS_CLOSE_TAG.length
  }
  return false
}

function contentHasRecoveryClampMarker(content: unknown): boolean {
  if (typeof content === 'string') return textHasRecoveryClampMarker(content)
  if (!Array.isArray(content)) return false
  for (let i = 0; i < content.length; i += 1) {
    const item = content[i]
    if (
      item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'text' &&
      typeof (item as { text?: unknown }).text === 'string' &&
      textHasRecoveryClampMarker((item as { text: string }).text)
    ) {
      return true
    }
  }
  return false
}

/**
 * Checks trailing non-assistant messages (after the latest assistant turn) without
 * concatenating multi-block message bodies so one-shot recovery clamping works with
 * both OMP's `role: 'developer'` (`session-stop-continuation`) and `role: 'user'` /
 * `role: 'custom'` adapters, while never leaking past the next assistant message.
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
    if (contentHasRecoveryClampMarker(record.content)) {
      return true
    }
  }
  return false
}

export const PHI_THINKING_LOOP_INTERRUPTED_FIELD = 'phiThinkingLoopInterrupted' as const
export const PHI_THINKING_RECOVERY_CLAMP_FIELD = 'phiThinkingRecoveryClampApplied' as const

/**
 * Out-of-band WeakMap linking synthetic thinking-loop-interrupted AssistantMessage
 * objects to their structured interruption metadata (avoiding magic-string parsing
 * in model content).
 */
const interruptedMessages = new WeakMap<object, ThinkingLoopInterruptionMeta>()
const recoveryMessages = new WeakMap<object, ThinkingRecoveryMeta>()

export function recordThinkingRecoveryMeta(message: object, meta: ThinkingRecoveryMeta): void {
  recoveryMessages.set(message, meta)
  if (meta.recoveryClampApplied && Object.isExtensible(message)) {
    ;(message as Record<string, unknown>)[PHI_THINKING_RECOVERY_CLAMP_FIELD] = true
  }
}

export function getThinkingRecoveryMeta(message: unknown): ThinkingRecoveryMeta | undefined {
  if (!message || typeof message !== 'object') return undefined
  return recoveryMessages.get(message)
}

/**
 * Clone- and RPC-safe predicate for whether an assistant message executed under
 * a one-shot thinking recovery clamp.
 */
export function isThinkingRecoveryClampApplied(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  if (recoveryMessages.get(message)?.recoveryClampApplied) return true
  return (message as Record<string, unknown>)[PHI_THINKING_RECOVERY_CLAMP_FIELD] === true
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

function isSegmentDelimiterCode(code: number): boolean {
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

/**
 * Strips synthetic empty `{ type: 'redactedThinking', data: '' }` sentinel blocks
 * (attached so OMP's built-in `isEmptyAssistantStop` / `isUnexpectedStopCandidate`
 * defer to Phi's `session_stop` harness) before messages reach any LLM provider.
 * Real provider-issued `redactedThinking` blocks always carry non-empty encrypted `data`.
 */
export function isSyntheticEmptyRedactedThinkingBlock(block: unknown): boolean {
  return (
    Boolean(block) &&
    typeof block === 'object' &&
    (block as { type?: unknown }).type === 'redactedThinking' &&
    (block as { data?: unknown }).data === ''
  )
}

export function stripSyntheticRedactedThinkingFromMessages<T>(messages: T[]): boolean {
  let mutated = false
  for (let i = 0; i < messages.length; i += 1) {
    const entry = messages[i]
    if (!entry || typeof entry !== 'object') continue
    const record = entry as { role?: unknown; content?: unknown }
    if (record.role !== 'assistant' || !Array.isArray(record.content)) continue
    if (!record.content.some(isSyntheticEmptyRedactedThinkingBlock)) continue
    const cloned = {
      ...(entry as Record<string, unknown>),
      content: record.content.filter((block) => !isSyntheticEmptyRedactedThinkingBlock(block))
    } as T
    const interruptedMeta = interruptedMessages.get(entry as object)
    if (interruptedMeta) interruptedMessages.set(cloned as object, interruptedMeta)
    const recMeta = recoveryMessages.get(entry as object)
    if (recMeta) recoveryMessages.set(cloned as object, recMeta)
    messages[i] = cloned
    mutated = true
  }
  return mutated
}

function isWhitespaceCode(code: number): boolean {
  if (code <= 32) {
    return (
      code === 32 ||
      code === 10 ||
      code === 13 ||
      code === 9 ||
      code === 11 ||
      code === 12
    )
  }
  if (code < 0x00a0 || code > 0xfeff) return false
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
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
): { readonly trimmedLength: number; readonly fullTrimmed?: string; readonly head: string; readonly tail: string } {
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
      safeTailChars > 0
        ? stripLeadingLoneLowSurrogate(tail.slice(-safeTailChars)).trimStart()
        : ''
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
  // Interrupted messages already carry a compacted head+divider+tail block; only cap
  // pathological external inputs without re-truncating normal compacted excerpts.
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
  readonly norm: string
}

function normalizeSegmentSlice(
  text: string,
  start: number,
  end: number,
  minChars: number
): string | undefined {
  let s = start
  while (s < end && isWhitespaceCode(text.charCodeAt(s))) s += 1
  let e = end
  while (e > s && isWhitespaceCode(text.charCodeAt(e - 1))) e -= 1
  if (e - s < minChars) return undefined

  let needsTransform = false
  let hasNonAscii = false
  let prevSpace = false
  for (let i = s; i < e; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x80) hasNonAscii = true
    if (isWhitespaceCode(code)) {
      if (code !== 32 || prevSpace) needsTransform = true
      prevSpace = true
    } else {
      if (code >= 65 && code <= 90) needsTransform = true
      prevSpace = false
    }
  }
  if (!needsTransform && !hasNonAscii) {
    return text.slice(s, e)
  }

  let out = ''
  let chunkStart = -1
  let inWs = false
  for (let i = s; i < e; i += 1) {
    const code = text.charCodeAt(i)
    if (isWhitespaceCode(code)) {
      if (chunkStart !== -1) {
        out += text.slice(chunkStart, i)
        chunkStart = -1
      }
      if (!inWs) {
        out += ' '
        inWs = true
      }
    } else {
      inWs = false
      if (code >= 65 && code <= 90) {
        if (chunkStart !== -1) {
          out += text.slice(chunkStart, i)
          chunkStart = -1
        }
        out += String.fromCharCode(code | 32)
      } else if (chunkStart === -1) {
        chunkStart = i
      }
    }
  }
  if (chunkStart !== -1) {
    out += text.slice(chunkStart, e)
  }
  const normalized = hasNonAscii ? out.toLowerCase() : out
  return normalized.length >= minChars ? normalized : undefined
}

export class ThinkingLoopDetector {
  private readonly cfg: Required<Omit<ThinkingLoopDetectorOptions, 'now'>>
  private readonly now: () => number
  private chunks: string[] = []
  private readonly unparsedChunks: string[] = []
  private tailWindow = ''
  private pendingSegment = ''
  private parsedChars = 0
  private segQueue: WindowSegmentEntry[] = []
  private segHead = 0
  private readonly windowCounts = new Map<string, number>()
  private readonly freqHistogram: number[] = [0]
  private maxRepeatCount = 0
  private windowSegmentCount = 0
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

  private incrementSegmentCount(norm: string): void {
    const prev = this.windowCounts.get(norm) ?? 0
    const next = prev + 1
    this.windowCounts.set(norm, next)
    if (prev > 0) {
      this.freqHistogram[prev] = (this.freqHistogram[prev] ?? 1) - 1
    }
    this.freqHistogram[next] = (this.freqHistogram[next] ?? 0) + 1
    if (next > this.maxRepeatCount) {
      this.maxRepeatCount = next
    }
    this.windowSegmentCount += 1
  }

  private decrementSegmentCount(norm: string): void {
    const prev = this.windowCounts.get(norm) ?? 0
    if (prev <= 0) return
    this.freqHistogram[prev] = Math.max(0, (this.freqHistogram[prev] ?? 1) - 1)
    if (prev === 1) {
      this.windowCounts.delete(norm)
    } else {
      const next = prev - 1
      this.windowCounts.set(norm, next)
      this.freqHistogram[next] = (this.freqHistogram[next] ?? 0) + 1
    }
    while (this.maxRepeatCount > 0 && (this.freqHistogram[this.maxRepeatCount] ?? 0) === 0) {
      this.maxRepeatCount -= 1
    }
    this.windowSegmentCount -= 1
  }

  private ingestIncrementalBatch(newBatch: string): void {
    if (!newBatch) return
    const combinedTail = this.tailWindow + newBatch
    this.tailWindow =
      combinedTail.length > this.cfg.windowChars
        ? stripLeadingLoneLowSurrogate(
            combinedTail.slice(combinedTail.length - this.cfg.windowChars)
          )
        : combinedTail

    const minSegChars = this.cfg.minSegmentChars
    const toSplit = this.pendingSegment + newBatch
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
        const norm = normalizeSegmentSlice(toSplit, segStart, segEnd, minSegChars)
        if (norm !== undefined) {
          this.segQueue.push({ endPos: baseOffset + segEnd, norm })
          this.incrementSegmentCount(norm)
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
    const minVisibleChars = this.cfg.minSegmentChars
    while (
      this.segHead < this.segQueue.length &&
      this.segQueue[this.segHead].endPos - cutoff < minVisibleChars
    ) {
      const expired = this.segQueue[this.segHead]
      this.segHead += 1
      this.decrementSegmentCount(expired.norm)
    }
    if (this.segHead > 64 && this.segHead * 2 >= this.segQueue.length) {
      this.segQueue = this.segQueue.slice(this.segHead)
      this.segHead = 0
    }
  }

  feed(delta: string): ThinkingLoopDetection | undefined {
    if (this.triggered || !delta) return this.triggered
    if (this.startedAtMs === undefined) {
      this.startedAtMs = this.now()
    }
    this.chunks.push(delta)
    this.unparsedChunks.push(delta)
    this.totalLength += delta.length
    const total = this.totalLength

    const elapsedHit = this.checkElapsed()
    if (elapsedHit) return elapsedHit

    const elapsedMs = this.elapsedMs

    if (total >= this.cfg.maxPureThinkingChars) {
      this.triggered = {
        reason: 'excessive_thinking',
        totalChars: total,
        ...(elapsedMs !== undefined ? { elapsedMs } : {})
      }
      return this.triggered
    }

    if (total < this.nextCheckAt) return undefined
    this.nextCheckAt = total + this.cfg.checkIntervalChars

    const newBatch =
      this.unparsedChunks.length === 1 ? this.unparsedChunks[0] : this.unparsedChunks.join('')
    this.unparsedChunks.length = 0
    this.ingestIncrementalBatch(newBatch)
    this.evictExpiredSegments(total - this.cfg.windowChars)

    const tail = this.tailWindow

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
            compressionRatio,
            ...(elapsedMs !== undefined ? { elapsedMs } : {})
          }
          return this.triggered
        }
      }
    }

    // 2. O(1) incremental normalized sentence/line repetition check (including active trailing fragment)
    let segmentCount = this.windowSegmentCount
    let uniqueCount = this.windowCounts.size
    let topCount = this.maxRepeatCount
    if (this.pendingSegment.length >= this.cfg.minSegmentChars) {
      const pendingNorm = normalizeSegmentSlice(
        this.pendingSegment,
        0,
        this.pendingSegment.length,
        this.cfg.minSegmentChars
      )
      if (pendingNorm !== undefined) {
        segmentCount += 1
        const pendingNext = (this.windowCounts.get(pendingNorm) ?? 0) + 1
        if (pendingNext === 1) uniqueCount += 1
        if (pendingNext > topCount) topCount = pendingNext
      }
    }

    if (segmentCount < this.cfg.minSegmentsInWindow) return undefined

    const uniqueRatio = uniqueCount / segmentCount
    if (
      topCount >= this.cfg.maxSegmentRepeats ||
      (segmentCount >= this.cfg.minSegmentsForRatioCheck &&
        uniqueRatio < this.cfg.minUniqueSegmentRatio)
    ) {
      this.triggered = {
        reason: 'repetitive_loop',
        totalChars: total,
        repeatedCount: topCount,
        uniqueRatio,
        ...(elapsedMs !== undefined ? { elapsedMs } : {})
      }
      return this.triggered
    }

    return undefined
  }
}
