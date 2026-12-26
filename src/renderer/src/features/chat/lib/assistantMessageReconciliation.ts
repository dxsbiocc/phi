import type { AgentEventSummary, ChatItem } from '../../../types'
import { isDisplayableAssistantText } from '../../../lib/chatItems'
import { isStreamedErrorText } from '../../../../../shared/streamErrorText'
import { completedAtField, createdAtField } from './agentEventTiming'

interface AuthoritativeTextPart {
  readonly partIndex: number
  readonly text: string
  readonly durationMs?: number
}

interface ExtractedMessageParts {
  readonly thinkingParts: AuthoritativeTextPart[]
  readonly textParts: AuthoritativeTextPart[]
  readonly anchorIdByPartIndex: Map<number, string>
}

export interface ReconcileAssistantMessageParams {
  readonly getMessages: () => readonly ChatItem[]
  readonly edit: () => ChatItem[]
  readonly event: AgentEventSummary
  readonly textBlockIds: ReadonlyMap<number, string>
  readonly thinkingBlockIds: ReadonlyMap<number, string>
  readonly thinkingStartedAtMs?: ReadonlyMap<number, number>
  readonly endTimestampMs?: number
  readonly nextId: number
  readonly isError: boolean
  readonly recovered: boolean
}

function createBlockId(prefix: string, contentIndex: number, nextId: number): string {
  return `${prefix}-${nextId}-${contentIndex}`
}

function findMessageIndexReverse(messages: readonly ChatItem[], id: string): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].id === id) return i
  }
  return -1
}

function thinkingTextFromPart(part: { thinking?: unknown; text?: unknown }): string {
  if (typeof part.thinking === 'string' && part.thinking.length > 0) return part.thinking
  return typeof part.text === 'string' ? part.text : ''
}

function thinkingDurationMsFromPart(part: { duration?: unknown }): number | undefined {
  return typeof part.duration === 'number' && Number.isFinite(part.duration) && part.duration >= 0
    ? Math.round(part.duration)
    : undefined
}

function extractAuthoritativeParts(
  contentParts: NonNullable<NonNullable<AgentEventSummary['message']>['content']>
): ExtractedMessageParts {
  const thinkingParts: AuthoritativeTextPart[] = []
  const textParts: AuthoritativeTextPart[] = []
  const anchorIdByPartIndex = new Map<number, string>()

  for (let partIndex = 0; partIndex < contentParts.length; partIndex += 1) {
    const part = contentParts[partIndex]
    if (!part || typeof part !== 'object') continue
    if (part.type === 'thinking') {
      const durationMs = thinkingDurationMsFromPart(part)
      thinkingParts.push({
        partIndex,
        text: thinkingTextFromPart(part),
        ...(durationMs !== undefined ? { durationMs } : {})
      })
    } else if (part.type === 'text') {
      textParts.push({ partIndex, text: typeof part.text === 'string' ? part.text : '' })
    } else if (part.type === 'toolCall' && typeof part.id === 'string' && part.id.length > 0) {
      anchorIdByPartIndex.set(partIndex, part.id)
    }
  }

  return { thinkingParts, textParts, anchorIdByPartIndex }
}

function matchAuthoritativeParts(
  messages: readonly ChatItem[],
  authoritative: readonly AuthoritativeTextPart[],
  blockIds: ReadonlyMap<number, string>,
  expectedRole: 'thinking' | 'assistant'
): Map<number, string> {
  const streamedEntries = [...blockIds.entries()]
    .sort(([left], [right]) => left - right)
    .filter(([, id]) => {
      const idx = findMessageIndexReverse(messages, id)
      return idx >= 0 && messages[idx].role === expectedRole
    })
  const streamedIdSet = new Set(streamedEntries.map(([, id]) => id))
  const matched = new Map<number, string>()
  const usedIds = new Set<string>()

  // Pass 1: exact contentIndex alignment preserves block identity when earlier blocks were dropped.
  for (const { partIndex } of authoritative) {
    const exactId = blockIds.get(partIndex)
    if (exactId && streamedIdSet.has(exactId) && !usedIds.has(exactId)) {
      matched.set(partIndex, exactId)
      usedIds.add(exactId)
    }
  }

  // Pass 2: ordered fallback handles providers whose final content indices differ from deltas.
  const unmatchedAuth = authoritative.filter(({ partIndex }) => !matched.has(partIndex))
  const unmatchedStreamed = streamedEntries.filter(([, id]) => !usedIds.has(id))
  const fallbackCount = Math.min(unmatchedAuth.length, unmatchedStreamed.length)
  for (let i = 0; i < fallbackCount; i += 1) {
    matched.set(unmatchedAuth[i].partIndex, unmatchedStreamed[i][1])
    usedIds.add(unmatchedStreamed[i][1])
  }

  return matched
}

function updateMatchedBlocks(
  getMessages: () => readonly ChatItem[],
  edit: () => ChatItem[],
  authoritative: readonly AuthoritativeTextPart[],
  matched: ReadonlyMap<number, string>
): void {
  for (const { partIndex, text, durationMs } of authoritative) {
    if (text.length === 0) continue
    const itemId = matched.get(partIndex)
    if (!itemId) continue
    const messages = getMessages()
    const idx = findMessageIndexReverse(messages, itemId)
    if (idx < 0) continue
    const current = messages[idx]
    if (current.role !== 'thinking' && current.role !== 'assistant') {
      continue
    }
    const needsDuration =
      current.role === 'thinking' &&
      durationMs !== undefined &&
      (current.durationMs === undefined || current.durationMs === 0) &&
      current.durationMs !== durationMs
    if (current.content === text && !needsDuration) {
      continue
    }
    edit()[idx] = {
      ...current,
      content: text,
      ...(needsDuration ? { durationMs } : {})
    }
  }
}

function findNextAnchorIndex(
  messages: readonly ChatItem[],
  partIndex: number,
  contentLength: number,
  anchorIdByPartIndex: ReadonlyMap<number, string>
): number {
  for (let j = partIndex + 1; j < contentLength; j += 1) {
    const anchorId = anchorIdByPartIndex.get(j)
    if (!anchorId) continue
    const idx = findMessageIndexReverse(messages, anchorId)
    if (idx >= 0) return idx
  }
  return -1
}

function shouldInsertMissingText(text: string, isError: boolean, errorMessage: string): boolean {
  if (!isDisplayableAssistantText(text)) return false
  if (!isError) return true
  return errorMessage.trim().length > 0 && !isStreamedErrorText(text, errorMessage)
}

function insertItemAtAnchor(ctx: MissingBlockContext, item: ChatItem, partIndex: number): void {
  const anchorIdx = findNextAnchorIndex(
    ctx.getMessages(),
    partIndex,
    ctx.contentLength,
    ctx.anchorIdByPartIndex
  )
  if (anchorIdx >= 0) ctx.edit().splice(anchorIdx, 0, item)
  else ctx.edit().push(item)
}

interface MissingBlockContext {
  readonly getMessages: () => readonly ChatItem[]
  readonly edit: () => ChatItem[]
  readonly event: AgentEventSummary
  readonly contentLength: number
  readonly thinkingByIndex: ReadonlyMap<number, AuthoritativeTextPart>
  readonly textByIndex: ReadonlyMap<number, string>
  readonly thinkingStartedAtMs?: ReadonlyMap<number, number>
  readonly endTimestampMs?: number
  readonly matchedThinking: ReadonlyMap<number, string>
  readonly matchedText: ReadonlyMap<number, string>
  readonly anchorIdByPartIndex: ReadonlyMap<number, string>
  readonly isError: boolean
  readonly errorMessage: string
}

function missingBlockItemForPart(
  ctx: MissingBlockContext,
  partIndex: number,
  nextId: number
): ChatItem | null {
  const thinkingPart = ctx.thinkingByIndex.get(partIndex)
  if (thinkingPart !== undefined && !ctx.matchedThinking.has(partIndex)) {
    if (!thinkingPart.text) return null
    const startedAt = ctx.thinkingStartedAtMs?.get(partIndex)
    const durationMs =
      startedAt !== undefined && ctx.endTimestampMs !== undefined
        ? Math.max(0, ctx.endTimestampMs - startedAt)
        : thinkingPart.durationMs
    return {
      id: createBlockId('thinking', partIndex, nextId),
      role: 'thinking',
      content: thinkingPart.text,
      ...createdAtField(ctx.event.createdAt),
      ...completedAtField(ctx.event.createdAt),
      ...(durationMs !== undefined ? { durationMs } : {})
    }
  }
  const text = ctx.textByIndex.get(partIndex)
  if (text !== undefined && !ctx.matchedText.has(partIndex)) {
    if (!shouldInsertMissingText(text, ctx.isError, ctx.errorMessage)) return null
    return {
      id: createBlockId('assistant', partIndex, nextId),
      role: 'assistant',
      content: text,
      ...createdAtField(ctx.event.createdAt)
    }
  }
  return null
}

function insertMissingBlocks(ctx: MissingBlockContext, startNextId: number): number {
  let nextId = startNextId
  for (let partIndex = 0; partIndex < ctx.contentLength; partIndex += 1) {
    const newItem = missingBlockItemForPart(ctx, partIndex, nextId)
    if (!newItem) continue
    nextId += 1
    insertItemAtAnchor(ctx, newItem, partIndex)
  }
  return nextId
}

/**
 * Reconcile streamed assistant `thinking` and `text` timeline items against the authoritative
 * `message_end` payload (`event.message.content`). Overwrites truncated/gapped streamed blocks
 * in place (preserving item IDs) and inserts any blocks whose deltas were completely dropped.
 */
export function reconcileAssistantMessageContent(params: ReconcileAssistantMessageParams): number {
  const { getMessages, edit, event, textBlockIds, thinkingBlockIds, isError, recovered } = params
  const contentParts = event.message?.content
  if (!Array.isArray(contentParts) || contentParts.length === 0) return params.nextId

  const { thinkingParts, textParts, anchorIdByPartIndex } = extractAuthoritativeParts(contentParts)
  const initialMessages = getMessages()
  const matchedThinking = matchAuthoritativeParts(
    initialMessages,
    thinkingParts,
    thinkingBlockIds,
    'thinking'
  )
  const matchedText = matchAuthoritativeParts(initialMessages, textParts, textBlockIds, 'assistant')

  for (const [partIndex, id] of matchedThinking) anchorIdByPartIndex.set(partIndex, id)
  for (const [partIndex, id] of matchedText) anchorIdByPartIndex.set(partIndex, id)

  updateMatchedBlocks(getMessages, edit, thinkingParts, matchedThinking)
  updateMatchedBlocks(getMessages, edit, textParts, matchedText)

  // Synthetic thinking-loop-interrupted messages collapse all streamed thinking blocks of that
  // turn into a single compacted block; remove any unmatched streamed orphan thinking items so
  // live React state matches persisted messages.jsonl.
  if (
    (event.message as { phiThinkingLoopInterrupted?: unknown } | undefined)
      ?.phiThinkingLoopInterrupted === true &&
    thinkingBlockIds.size > matchedThinking.size
  ) {
    const keptThinkingIds = new Set(matchedThinking.values())
    for (const streamedId of thinkingBlockIds.values()) {
      if (keptThinkingIds.has(streamedId)) continue
      const idx = findMessageIndexReverse(getMessages(), streamedId)
      if (idx >= 0 && getMessages()[idx]?.role === 'thinking') {
        edit().splice(idx, 1)
      }
    }
  }

  if (isError && recovered) return params.nextId

  return insertMissingBlocks(
    {
      getMessages,
      edit,
      event,
      contentLength: contentParts.length,
      thinkingByIndex: new Map(thinkingParts.map((entry) => [entry.partIndex, entry])),
      textByIndex: new Map(textParts.map((entry) => [entry.partIndex, entry.text])),
      thinkingStartedAtMs: params.thinkingStartedAtMs,
      endTimestampMs: params.endTimestampMs,
      matchedThinking,
      matchedText,
      anchorIdByPartIndex,
      isError,
      errorMessage:
        typeof event.message?.errorMessage === 'string' ? event.message.errorMessage : ''
    },
    params.nextId
  )
}
