import {
  PHI_THINKING_RECOVERY_CLAMP_TAG,
  getThinkingLoopInterruptionEpoch,
  isSyntheticEmptyRedactedThinkingBlock,
  isThinkingLoopInterruptedMessage,
  sliceHeadUtf16Safe,
  stripSyntheticRedactedThinkingFromMessages
} from './thinking-loop-guard'

export const PHI_THINKING_RECOVERY_STAGE1_TAG = '<phi_thinking_recovery stage="1" />' as const
export const PHI_THINKING_CHECKPOINT_OPEN_TAG = '<phi_thinking_checkpoint>' as const
export const PHI_THINKING_CHECKPOINT_CLOSE_TAG = '</phi_thinking_checkpoint>' as const
export const DEFAULT_DISTILLED_INSIGHT_MAX_CHARS = 600

const HARNESS_OPEN_TAG = '<phi_execution_harness>'
const HARNESS_CLOSE_TAG = '</phi_execution_harness>'

const COMPACTED_DIVIDER_RE =
  /\n*\[\.\.\.\s*(?:truncated after \d+ chars|\d+ chars of reasoning omitted)\b[\s\S]*$/iu

const SELF_LOOP_BOUNDARY_RE =
  /\b(?:i(?:'m| am| have been) going in circles|i keep getting stuck in (?:a )?(?:reasoning )?loops?|i(?:'ve| have) deliberated too long|ok\s*[—–-]+\s*calling\s+\w+|i(?:'ll| will) run it\.?\s*go\b)/iu

const PURE_HESITATION_FILLER_RE =
  /^(?:hmm+|uh+|wait(?: a (?:second|minute|moment))?|hold on|actually,?\s*(?:wait|hold on|let me reconsider)|let me (?:think|reconsider|double[- ]check|re-read|just make the tool call|make the tool call|call bash|execute it now)|ok(?:ay)?[,.!\s—–-]*(?:let(?:'s| me) (?:see|do this|execute|go))?)[.!\s]*$/iu

const CONCRETE_SIGNAL_RE =
  /(?:[/\\][A-Za-z0-9._-]+|`[^`]+`|\b\d+(?:\.\d+)?\b|\b[A-Z]{2,}[0-9A-Z_-]*\b|--[a-z0-9-]+|\b[a-z]+_[a-z0-9_]+\b)/u

function normalizeSentenceForDedup(line: string): string {
  return line
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(/^[-*•\d.)\s]+/u, '')
}

function stripCompactedTailAfterDivider(raw: string): string {
  return raw.replace(COMPACTED_DIVIDER_RE, '').trim()
}

function splitReasoningCandidates(preDividerText: string): string[] {
  const rawLines = preDividerText.split(/\r?\n+/u)
  const out: string[] = []
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]!.trim()
    if (!trimmed) continue
    if (trimmed.length <= 220) {
      out.push(trimmed)
      continue
    }
    const sentences = trimmed.split(/(?<!\b[A-Za-z][.!?])(?<=[.!?。！？])\s+/u)
    for (let k = 0; k < sentences.length; k += 1) {
      const s = sentences[k]!.trim()
      if (s) out.push(s)
    }
  }
  return out
}

function selectPreLoopCandidateLines(candidates: readonly string[]): string[] {
  const seenNorm = new Set<string>()
  const substantive: string[] = []
  const fallback: string[] = []

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    if (SELF_LOOP_BOUNDARY_RE.test(candidate)) {
      if (substantive.length > 0 || fallback.length > 0) break
      continue
    }
    const norm = normalizeSentenceForDedup(candidate)
    if (!norm) continue
    if (norm.length >= 28 && seenNorm.has(norm)) {
      break
    }
    if (norm.length >= 28) seenNorm.add(norm)

    const hasConcreteSignal = CONCRETE_SIGNAL_RE.test(candidate)
    if (PURE_HESITATION_FILLER_RE.test(candidate) && !hasConcreteSignal) {
      continue
    }
    if (hasConcreteSignal || candidate.length >= 24) {
      substantive.push(candidate)
    } else {
      fallback.push(candidate)
    }
  }

  return substantive.length > 0 ? substantive : fallback
}

function assembleLinesWithinBudget(
  chosen: readonly string[],
  maxChars: number
): string | undefined {
  const assembled: string[] = []
  let usedChars = 0
  for (let i = 0; i < chosen.length; i += 1) {
    const line = chosen[i]!
    const sep = assembled.length > 0 ? 1 : 0
    if (usedChars + sep + line.length > maxChars) {
      if (assembled.length === 0) {
        assembled.push(sliceHeadUtf16Safe(line, maxChars).trimEnd())
      }
      break
    }
    assembled.push(line)
    usedChars += sep + line.length
  }
  const joined = assembled.join('\n').trim()
  return joined.length > 0 ? joined : undefined
}

/**
 * Extracts high-signal pre-loop observations, file paths, parameter findings,
 * and partial conclusions strictly BEFORE the repetition/oscillation boundary.
 *
 * Never includes the degenerate repetition tail after `[... truncated after ...]`
 * and filters out meta-hesitation filler (`"Wait, hold on..."`, `"OK — calling bash. GO."`).
 */
export function distillPreLoopThinkingInsights(
  rawOrExcerpt: string | undefined,
  maxChars = DEFAULT_DISTILLED_INSIGHT_MAX_CHARS
): string | undefined {
  if (!rawOrExcerpt || maxChars <= 0) return undefined
  const preLoopText = stripCompactedTailAfterDivider(rawOrExcerpt)
  if (!preLoopText) return undefined

  const candidates = splitReasoningCandidates(preLoopText)
  if (candidates.length === 0) return undefined

  const chosen = selectPreLoopCandidateLines(candidates)
  if (chosen.length === 0) {
    if (SELF_LOOP_BOUNDARY_RE.test(preLoopText)) return undefined
    return sliceHeadUtf16Safe(preLoopText, maxChars).trim() || undefined
  }
  return assembleLinesWithinBudget(chosen, maxChars)
}

function hasNonWhitespaceText(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 32) return true
  }
  return false
}

function hasOnlyPureThinkingBlocks(content: readonly unknown[]): boolean {
  let sawThinking = false
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (!block || typeof block !== 'object') return false
    const type = (block as { type?: unknown }).type
    if (type === 'thinking') {
      sawThinking = true
      continue
    }
    if (isSyntheticEmptyRedactedThinkingBlock(block)) {
      sawThinking = true
      continue
    }
    if (type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string' && hasNonWhitespaceText(text)) return false
      continue
    }
    return false
  }
  return sawThinking
}

function isPureThinkingUnproductiveAssistantMessage(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const record = entry as { role?: unknown; content?: unknown }
  if (record.role !== 'assistant') return false
  if (isThinkingLoopInterruptedMessage(entry)) return true
  if (!Array.isArray(record.content) || record.content.length === 0) {
    return false
  }
  return hasOnlyPureThinkingBlocks(record.content)
}

function isThinkingRecoveryHarnessBlockRange(text: string, start: number, end: number): boolean {
  const sliceContains = (needle: string): boolean => {
    const idx = text.indexOf(needle, start)
    return idx !== -1 && idx + needle.length <= end
  }
  return (
    sliceContains(PHI_THINKING_RECOVERY_STAGE1_TAG) ||
    sliceContains(PHI_THINKING_RECOVERY_CLAMP_TAG) ||
    sliceContains(PHI_THINKING_CHECKPOINT_OPEN_TAG) ||
    sliceContains('internal reasoning entered a repetitive or excessively long thinking loop') ||
    sliceContains(
      'exhausted the model output length limit (`length` / `max_tokens`) during internal reasoning'
    ) ||
    sliceContains('second consecutive turn that ended in pure internal reasoning')
  )
}

/** Zero-allocation fast detector for `<phi_execution_harness>` thinking-recovery blocks. */
function textHasThinkingRecoveryBlockFast(text: string): boolean {
  let cursor = text.indexOf(HARNESS_OPEN_TAG)
  while (cursor !== -1) {
    const bodyStart = cursor + HARNESS_OPEN_TAG.length
    const closeIdx = text.indexOf(HARNESS_CLOSE_TAG, bodyStart)
    if (closeIdx === -1) return false
    if (isThinkingRecoveryHarnessBlockRange(text, bodyStart, closeIdx)) {
      return true
    }
    cursor = text.indexOf(HARNESS_OPEN_TAG, closeIdx + HARNESS_CLOSE_TAG.length)
  }
  return false
}

function stripThinkingRecoveryBlocksFromText(text: string): {
  readonly stripped: string
  readonly hadThinkingRecovery: boolean
} {
  if (!textHasThinkingRecoveryBlockFast(text)) {
    return { stripped: text, hadThinkingRecovery: false }
  }
  let cursor = 0
  let hadThinkingRecovery = false
  let out = ''
  while (cursor < text.length) {
    const openIdx = text.indexOf(HARNESS_OPEN_TAG, cursor)
    if (openIdx === -1) {
      out += text.slice(cursor)
      break
    }
    const bodyStart = openIdx + HARNESS_OPEN_TAG.length
    const closeIdx = text.indexOf(HARNESS_CLOSE_TAG, bodyStart)
    if (closeIdx === -1) {
      out += text.slice(cursor)
      break
    }
    const blockEnd = closeIdx + HARNESS_CLOSE_TAG.length
    if (isThinkingRecoveryHarnessBlockRange(text, bodyStart, closeIdx)) {
      hadThinkingRecovery = true
      out += text.slice(cursor, openIdx)
    } else {
      out += text.slice(cursor, blockEnd)
    }
    cursor = blockEnd
  }
  return {
    stripped: hadThinkingRecovery ? out.replace(/\n{3,}/gu, '\n\n').trim() : text,
    hadThinkingRecovery
  }
}

function isTextPart(part: unknown): part is { type: 'text'; text: string } {
  if (!part || typeof part !== 'object') return false
  const rec = part as { type?: unknown; text?: unknown }
  return rec.type === 'text' && typeof rec.text === 'string'
}

function messageHasThinkingRecoveryBlock(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const record = entry as { role?: unknown; content?: unknown }
  if (record.role !== 'developer' && record.role !== 'user' && record.role !== 'custom') {
    return false
  }
  if (typeof record.content === 'string') {
    return textHasThinkingRecoveryBlockFast(record.content)
  }
  if (!Array.isArray(record.content)) return false
  for (let i = 0; i < record.content.length; i += 1) {
    const part = record.content[i]
    if (isTextPart(part) && textHasThinkingRecoveryBlockFast(part.text)) {
      return true
    }
  }
  return false
}

function stripRecoveryFromContentParts(content: readonly unknown[]): {
  readonly nextParts: unknown[]
  readonly changed: boolean
} {
  let changed = false
  const nextParts: unknown[] = []
  for (let i = 0; i < content.length; i += 1) {
    const part = content[i]
    if (!isTextPart(part)) {
      nextParts.push(part)
      continue
    }
    const res = stripThinkingRecoveryBlocksFromText(part.text)
    if (!res.hadThinkingRecovery) {
      nextParts.push(part)
      continue
    }
    changed = true
    if (res.stripped) {
      nextParts.push({ ...(part as Record<string, unknown>), text: res.stripped })
    }
  }
  return { nextParts, changed }
}

function removeThinkingRecoveryFromMessage<T>(entry: T): {
  readonly replacement: T | undefined
  readonly changed: boolean
} {
  const record = entry as unknown as Record<string, unknown>
  const content = record.content
  if (typeof content === 'string') {
    const res = stripThinkingRecoveryBlocksFromText(content)
    if (!res.hadThinkingRecovery) return { replacement: entry, changed: false }
    if (!res.stripped) return { replacement: undefined, changed: true }
    return {
      replacement: { ...record, content: res.stripped } as unknown as T,
      changed: true
    }
  }
  if (!Array.isArray(content)) return { replacement: entry, changed: false }
  const { nextParts, changed } = stripRecoveryFromContentParts(content)
  if (!changed) return { replacement: entry, changed: false }
  if (nextParts.length === 0) return { replacement: undefined, changed: true }
  return {
    replacement: { ...record, content: nextParts } as unknown as T,
    changed: true
  }
}

function getEntryRole(entry: unknown): unknown {
  return entry && typeof entry === 'object' ? (entry as { role?: unknown }).role : undefined
}

function isTurnBoundaryAfterRecovery(
  role: unknown,
  isRolledBackAssistant: boolean,
  hasRecovery: boolean
): boolean {
  if (role === 'assistant') return !isRolledBackAssistant
  if (role === 'toolResult' || role === 'tool') return true
  return role === 'user' && !hasRecovery
}

function computePrunableRecoveryFlags(
  messages: readonly unknown[],
  rollBackAssistant: Uint8Array,
  hasRecoveryBlock: Uint8Array
): Uint8Array {
  const n = messages.length
  const pruneRecoveryPrompt = new Uint8Array(n)
  let seenLaterProgressOrNewPrompt = false
  let seenLaterRecoveryPrompt = false
  for (let i = n - 1; i >= 0; i -= 1) {
    const role = getEntryRole(messages[i])
    if (
      isTurnBoundaryAfterRecovery(role, Boolean(rollBackAssistant[i]), Boolean(hasRecoveryBlock[i]))
    ) {
      seenLaterProgressOrNewPrompt = true
      continue
    }
    if (hasRecoveryBlock[i]) {
      if (seenLaterProgressOrNewPrompt || seenLaterRecoveryPrompt) {
        pruneRecoveryPrompt[i] = 1
      }
      seenLaterRecoveryPrompt = true
    }
  }
  return pruneRecoveryPrompt
}

function findNextKeptRole(
  messages: readonly unknown[],
  rollBackAssistant: Uint8Array,
  startIndex: number
): unknown {
  for (let k = startIndex; k < messages.length; k += 1) {
    if (!rollBackAssistant[k]) return getEntryRole(messages[k])
  }
  return undefined
}

/**
 * WeakSet remembering message object references already verified free of thinking-loop
 * rollback blocks, recovery harness blocks, and synthetic empty `redactedThinking` sentinels.
 * Historical turns in 100+ message sessions short-circuit in O(1) without re-scanning text.
 */
const verifiedCleanWireMessages = new WeakSet<object>()
const verifiedCleanMessageArrays = new WeakMap<
  readonly unknown[],
  {
    readonly len: number
    readonly head: unknown
    readonly mid: unknown
    readonly tail: unknown
    readonly epoch: number
  }
>()

function messageHasSyntheticRedactedThinking(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const record = entry as { role?: unknown; content?: unknown }
  return (
    record.role === 'assistant' &&
    Array.isArray(record.content) &&
    record.content.some(isSyntheticEmptyRedactedThinkingBlock)
  )
}

function isKnownCleanWireMessage(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  if (!verifiedCleanWireMessages.has(entry)) return false
  if ((entry as { role?: unknown }).role === 'assistant') {
    return !isThinkingLoopInterruptedMessage(entry)
  }
  return true
}

/** Zero-allocation fast pre-scan so clean conversations allocate 0 typed arrays and 0 strings. */
function findFirstThinkingLoopCandidateIndex(messages: readonly unknown[]): number {
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    if (isKnownCleanWireMessage(msg)) continue
    if (isPureThinkingUnproductiveAssistantMessage(msg) || messageHasThinkingRecoveryBlock(msg)) {
      return i
    }
    if (msg && typeof msg === 'object' && !messageHasSyntheticRedactedThinking(msg)) {
      verifiedCleanWireMessages.add(msg as object)
    }
  }
  return -1
}

function classifyThinkingLoopCandidatesFrom(
  messages: readonly unknown[],
  firstHitIdx: number
): {
  readonly rollBackAssistant: Uint8Array
  readonly hasRecoveryBlock: Uint8Array
} {
  const n = messages.length
  const rollBackAssistant = new Uint8Array(n)
  const hasRecoveryBlock = new Uint8Array(n)
  for (let i = firstHitIdx; i < n; i += 1) {
    const msg = messages[i]
    if (isKnownCleanWireMessage(msg)) continue
    if (isPureThinkingUnproductiveAssistantMessage(msg)) {
      rollBackAssistant[i] = 1
    } else if (messageHasThinkingRecoveryBlock(msg)) {
      hasRecoveryBlock[i] = 1
    }
  }
  return { rollBackAssistant, hasRecoveryBlock }
}

function shouldKeepStrippedEmptyLeadingMessage(
  messages: readonly unknown[],
  rollBackAssistant: Uint8Array,
  currentIndex: number,
  keptCount: number,
  originalStartedNonAssistant: boolean
): boolean {
  if (keptCount > 0 || !originalStartedNonAssistant) return false
  return findNextKeptRole(messages, rollBackAssistant, currentIndex + 1) === 'assistant'
}

export function pruneThinkingLoopContextMessages<T>(messages: T[]): boolean {
  const n = messages.length
  if (n === 0) return false

  const firstHitIdx = findFirstThinkingLoopCandidateIndex(messages)
  if (firstHitIdx === -1) return false

  const { rollBackAssistant, hasRecoveryBlock } = classifyThinkingLoopCandidatesFrom(
    messages,
    firstHitIdx
  )
  const pruneRecoveryPrompt = computePrunableRecoveryFlags(
    messages,
    rollBackAssistant,
    hasRecoveryBlock
  )
  const firstRole = getEntryRole(messages[0])
  const originalStartedNonAssistant = firstRole !== undefined && firstRole !== 'assistant'

  let mutated = false
  const nextMessages: T[] = []
  for (let i = 0; i < n; i += 1) {
    if (rollBackAssistant[i]) {
      mutated = true
      continue
    }
    if (!pruneRecoveryPrompt[i]) {
      nextMessages.push(messages[i]!)
      continue
    }
    const stripped = removeThinkingRecoveryFromMessage(messages[i]!)
    if (!stripped.changed) {
      nextMessages.push(messages[i]!)
      continue
    }
    if (stripped.replacement !== undefined) {
      mutated = true
      nextMessages.push(stripped.replacement)
      continue
    }
    if (
      shouldKeepStrippedEmptyLeadingMessage(
        messages,
        rollBackAssistant,
        i,
        nextMessages.length,
        originalStartedNonAssistant
      )
    ) {
      nextMessages.push(messages[i]!)
      continue
    }
    mutated = true
  }

  if (!mutated || nextMessages.length === 0) return false
  messages.splice(0, messages.length, ...nextMessages)
  return true
}

/**
 * Canonical single-entry wire message sanitizer shared by `createThinkingLoopGuardStreamFn`,
 * `createExecutionHarnessExtension`, and `ModelGatewayManager`:
 * rolls back unproductive pure-thinking turns, prunes resolved/superseded recovery blocks,
 * and strips any remaining synthetic empty `redactedThinking` sentinel blocks.
 */
export function prepareThinkingLoopWireMessages<T>(messages: T[]): boolean {
  const n = messages.length
  if (n === 0) return false
  const epoch = getThinkingLoopInterruptionEpoch()
  const head = messages[0]
  const mid = messages[n >> 1]
  const tail = messages[n - 1]
  const memo = verifiedCleanMessageArrays.get(messages)
  if (
    memo &&
    memo.len === n &&
    memo.epoch === epoch &&
    memo.head === head &&
    memo.mid === mid &&
    memo.tail === tail &&
    isKnownCleanWireMessage(tail)
  ) {
    return false
  }

  let allClean = true
  for (let i = 0; i < n; i += 1) {
    if (!isKnownCleanWireMessage(messages[i])) {
      allClean = false
      break
    }
  }
  if (allClean) {
    verifiedCleanMessageArrays.set(messages, { len: n, head, mid, tail, epoch })
    return false
  }
  const rolledBack = pruneThinkingLoopContextMessages(messages)
  const strippedSentinels = stripSyntheticRedactedThinkingFromMessages(messages)
  if (!rolledBack && !strippedSentinels) {
    verifiedCleanMessageArrays.set(messages, { len: n, head, mid, tail, epoch })
  }
  return rolledBack || strippedSentinels
}
