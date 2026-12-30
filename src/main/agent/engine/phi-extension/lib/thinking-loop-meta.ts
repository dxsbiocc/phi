export type ThinkingLoopReason =
  | 'repetitive_loop'
  | 'excessive_thinking'
  | 'excessive_thinking_duration'
  | 'thinking_stream_stalled'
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
  /** High-signal reasoning prefix captured strictly before the first repetition boundary. */
  readonly preLoopPrefix?: string
}

export interface ThinkingRecoveryMeta {
  readonly recoveryClampApplied: true
  readonly recoveryDowngraded: boolean
  readonly originalReasoning?: string
  readonly effectiveReasoning?: string
}

/**
 * Marker placed inside `<phi_execution_harness>` on the 2nd pure-thinking recovery turn
 * so the stream wrapper applies a strictly one-shot clamp and optional reasoning downgrade.
 */
export const PHI_THINKING_RECOVERY_CLAMP_TAG =
  '<phi_thinking_recovery mode="one_shot_clamp" />' as const

export const PHI_THINKING_LOOP_INTERRUPTED_FIELD = 'phiThinkingLoopInterrupted' as const
export const PHI_THINKING_RECOVERY_CLAMP_FIELD = 'phiThinkingRecoveryClampApplied' as const

const EFFORT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const DOWNGRADABLE_REASONING_LEVELS = new Set(['medium', 'high', 'xhigh', 'max', 'persistent'])
const HARNESS_OPEN_TAG = '<phi_execution_harness>'
const HARNESS_CLOSE_TAG = '</phi_execution_harness>'

/**
 * Out-of-band WeakMap linking synthetic thinking-loop-interrupted AssistantMessage
 * objects to their structured interruption metadata (avoiding magic-string parsing
 * in model content).
 */
const interruptedMessages = new WeakMap<object, ThinkingLoopInterruptionMeta>()
const recoveryMessages = new WeakMap<object, ThinkingRecoveryMeta>()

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

function pickDowngradedEffort(
  supportedEfforts: readonly string[],
  currentIdx: number
): string | undefined {
  if (supportedEfforts.includes('low')) return 'low'
  if (supportedEfforts.includes('minimal')) return 'minimal'
  for (let i = 0; i < currentIdx; i += 1) {
    const candidate = EFFORT_LADDER[i]
    if (supportedEfforts.includes(candidate)) return candidate
  }
  return undefined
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
  const target = pickDowngradedEffort(supportedEfforts, currentIdx)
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

function isRecoveryTurnBoundaryRole(role: unknown): boolean {
  return role === 'assistant' || role === 'toolResult' || role === 'tool'
}

/**
 * Checks trailing non-assistant messages (after the latest assistant turn) without
 * concatenating multi-block message bodies so one-shot recovery clamping works with
 * both OMP's `role: 'developer'` (`session-stop-continuation`) and `role: 'user'` /
 * `role: 'custom'` adapters, while never leaking past the next assistant or user turn.
 */
export function contextHasThinkingRecoveryClampMarker(context: unknown): boolean {
  if (!context || typeof context !== 'object') return false
  const messages = (context as { messages?: unknown }).messages
  if (!Array.isArray(messages) || messages.length === 0) return false
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i]
    if (!entry || typeof entry !== 'object') continue
    const record = entry as { role?: unknown; content?: unknown }
    if (isRecoveryTurnBoundaryRole(record.role)) break
    if (record.role === 'user') {
      return contentHasRecoveryClampMarker(record.content)
    }
    if (
      (record.role === 'developer' || record.role === 'custom') &&
      contentHasRecoveryClampMarker(record.content)
    ) {
      return true
    }
  }
  return false
}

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

let thinkingLoopInterruptionEpoch = 0

export function getThinkingLoopInterruptionEpoch(): number {
  return thinkingLoopInterruptionEpoch
}

export function recordThinkingLoopInterruption(
  message: object,
  meta: ThinkingLoopInterruptionMeta
): void {
  thinkingLoopInterruptionEpoch += 1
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
