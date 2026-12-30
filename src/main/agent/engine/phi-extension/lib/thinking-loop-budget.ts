const CHARS_PER_TOKEN_ESTIMATE = 3.5
export const MIN_ADAPTIVE_PURE_THINKING_CHARS = 8_000
export const MAX_ADAPTIVE_PURE_THINKING_CHARS = 160_000

const HIGH_REASONING_LEVELS = new Set(['high', 'xhigh', 'max', 'persistent'])
const LOW_REASONING_LEVELS = new Set(['low', 'minimal'])

interface UsageLike {
  input?: unknown
  output?: unknown
  cacheRead?: unknown
  cacheWrite?: unknown
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function asNonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function extractUsageTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const record = usage as UsageLike
  const total =
    asNonNegativeNumber(record.input) +
    asNonNegativeNumber(record.cacheRead) +
    asNonNegativeNumber(record.cacheWrite) +
    asNonNegativeNumber(record.output)
  return total > 0 ? total : undefined
}

function estimateContentChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let total = 0
  for (let i = 0; i < content.length; i += 1) {
    const item = content[i]
    if (!item || typeof item !== 'object') continue
    const block = item as { text?: unknown; thinking?: unknown; arguments?: unknown }
    if (typeof block.text === 'string') total += block.text.length
    else if (typeof block.thinking === 'string') total += block.thinking.length
    else if (block.arguments && typeof block.arguments === 'object') {
      try {
        total += JSON.stringify(block.arguments).length
      } catch {
        // Ignore unserializable tool arguments in rough budget estimation.
      }
    }
  }
  return total
}

function estimateMessagesChars(messages: readonly unknown[], startIndex: number): number {
  let total = 0
  for (let i = startIndex; i < messages.length; i += 1) {
    const entry = messages[i]
    if (entry && typeof entry === 'object') {
      total += estimateContentChars((entry as { content?: unknown }).content)
    }
  }
  return total
}

function estimateOccupiedContextTokens(context: unknown): number {
  if (!context || typeof context !== 'object') return 0
  const record = context as { systemPrompt?: unknown; messages?: unknown }
  const messages = Array.isArray(record.messages) ? record.messages : []

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i]
    if (!entry || typeof entry !== 'object') continue
    const msg = entry as { role?: unknown; usage?: unknown }
    if (msg.role !== 'assistant') continue
    const baseTokens = extractUsageTokens(msg.usage)
    if (baseTokens === undefined) continue
    const trailingChars = estimateMessagesChars(messages, i + 1)
    return baseTokens + Math.ceil(trailingChars / CHARS_PER_TOKEN_ESTIMATE)
  }

  const systemChars = typeof record.systemPrompt === 'string' ? record.systemPrompt.length : 0
  return Math.ceil((systemChars + estimateMessagesChars(messages, 0)) / CHARS_PER_TOKEN_ESTIMATE)
}

function resolveReasoningBudgetShare(reasoning: unknown): number {
  if (typeof reasoning !== 'string') return 0.6
  const normalized = reasoning.trim().toLowerCase()
  if (HIGH_REASONING_LEVELS.has(normalized)) return 0.75
  if (LOW_REASONING_LEVELS.has(normalized)) return 0.45
  return 0.6
}

/**
 * Computes an adaptive pure-thinking character budget from the model's effective
 * single-turn output budget (`min(maxTokens, remainingContextWindow)`) and active
 * reasoning level. Returns `undefined` when neither `contextWindow` nor `maxTokens`
 * is available so callers can fall back to the static default.
 */
export function resolveAdaptivePureThinkingChars(
  model: unknown,
  context: unknown,
  options?: unknown
): number | undefined {
  const modelRecord = model && typeof model === 'object' ? (model as Record<string, unknown>) : {}
  const optRecord =
    options && typeof options === 'object' ? (options as Record<string, unknown>) : {}

  const contextWindow = asPositiveNumber(modelRecord.contextWindow)
  const modelMaxTokens = asPositiveNumber(modelRecord.maxTokens)
  const optionMaxTokens = asPositiveNumber(optRecord.maxTokens)
  const outputCap =
    modelMaxTokens !== undefined && optionMaxTokens !== undefined
      ? Math.min(modelMaxTokens, optionMaxTokens)
      : (optionMaxTokens ?? modelMaxTokens)

  if (contextWindow === undefined && outputCap === undefined) return undefined

  let effectiveOutputTokens: number
  if (contextWindow !== undefined) {
    const occupiedTokens = estimateOccupiedContextTokens(context)
    const remainingTokens = Math.max(0, contextWindow - occupiedTokens)
    effectiveOutputTokens =
      outputCap !== undefined ? Math.min(outputCap, remainingTokens) : remainingTokens * 0.35
  } else {
    effectiveOutputTokens = outputCap!
  }

  const share = resolveReasoningBudgetShare(optRecord.reasoning)
  const rawChars = Math.round(effectiveOutputTokens * share * CHARS_PER_TOKEN_ESTIMATE)
  return Math.max(
    MIN_ADAPTIVE_PURE_THINKING_CHARS,
    Math.min(MAX_ADAPTIVE_PURE_THINKING_CHARS, rawChars)
  )
}
