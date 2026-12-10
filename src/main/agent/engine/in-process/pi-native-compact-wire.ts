import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  ImageContent,
  Model,
  TextContent,
  ThinkingContent,
  ToolCall
} from '@oh-my-pi/pi-ai'
import {
  clearStreamingPartialJson,
  setStreamingPartialJson,
  type StreamingPartialJsonCarrier
} from '@oh-my-pi/pi-ai/utils/block-symbols'
import { parseJsonWithRepair, parseStreamingJsonThrottled } from '@oh-my-pi/pi-utils/json-parse'

export const PHI_STREAM_WIRE_HEADER = 'x-phi-stream-wire'
export const PHI_STREAM_WIRE_COMPACT_V1 = 'compact-v1'

const MAX_CONTENT_BLOCKS = 4096

type AssistantContentBlock = AssistantMessage['content'][number]

const TOOL_CALL_OPTIONAL_FIELDS = [
  'thoughtSignature',
  'intent',
  'customWireName',
  'providerMetadata'
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidContentIndex(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < MAX_CONTENT_BLOCKS
  )
}

function setContentBlock(
  partial: AssistantMessage,
  contentIndex: number,
  block: AssistantContentBlock
): boolean {
  if (!isValidContentIndex(contentIndex)) return false
  for (let i = 0; i < contentIndex; i += 1) {
    if (partial.content[i] === undefined) {
      partial.content[i] = { type: 'redactedThinking', data: '' }
    }
  }
  partial.content[contentIndex] = block
  return true
}

function firstString(...values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string') return value
  }
  return ''
}

function stripPartial(event: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(event)) {
    if (key !== 'partial') out[key] = value
  }
  return out
}

function getPartialBlock(event: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!isRecord(event.partial) || !Array.isArray(event.partial.content)) return undefined
  if (!isValidContentIndex(event.contentIndex)) return undefined
  const block: unknown = event.partial.content[event.contentIndex]
  return isRecord(block) ? block : undefined
}

function copyDefinedFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  fields: readonly string[]
): void {
  for (const field of fields) {
    if (source[field] !== undefined) target[field] = source[field]
  }
}

function extractCompactToolCallStub(
  event: Record<string, unknown>
): Record<string, unknown> | undefined {
  const source = isRecord(event.toolCall) ? event.toolCall : getPartialBlock(event)
  if (!source) return undefined
  const stub: Record<string, unknown> = {
    type: 'toolCall',
    id: firstString(source.id),
    name: firstString(source.name),
    arguments: {}
  }
  copyDefinedFields(stub, source, TOOL_CALL_OPTIONAL_FIELDS)
  return stub
}

function stripToolCallPartialJson(toolCall: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(toolCall, 'partialJson')) return toolCall
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(toolCall)) {
    if (key !== 'partialJson') clean[key] = value
  }
  return clean
}

function copyThinkingMetaFromBlock(
  out: Record<string, unknown>,
  block: Record<string, unknown> | undefined
): void {
  if (!block) return
  if (out.itemId === undefined && typeof block.itemId === 'string') out.itemId = block.itemId
  if (out.summary === undefined && typeof block.summary === 'boolean') out.summary = block.summary
}

function projectTextEnd(event: Record<string, unknown>): Record<string, unknown> {
  const out = stripPartial(event)
  const block = getPartialBlock(event)
  if (out.contentSignature === undefined && typeof block?.textSignature === 'string') {
    out.contentSignature = block.textSignature
  }
  return out
}

function projectThinkingStart(event: Record<string, unknown>): Record<string, unknown> {
  const out = stripPartial(event)
  copyThinkingMetaFromBlock(out, getPartialBlock(event))
  return out
}

function projectThinkingEnd(event: Record<string, unknown>): Record<string, unknown> {
  const out = stripPartial(event)
  const block = getPartialBlock(event)
  if (out.contentSignature === undefined && typeof block?.thinkingSignature === 'string') {
    out.contentSignature = block.thinkingSignature
  }
  copyThinkingMetaFromBlock(out, block)
  return out
}

function projectToolCallStart(event: Record<string, unknown>): Record<string, unknown> {
  const out = stripPartial(event)
  const stub = extractCompactToolCallStub(event)
  if (stub) out.toolCall = stub
  return out
}

function projectToolCallEnd(event: Record<string, unknown>): Record<string, unknown> {
  const out = stripPartial(event)
  if (isRecord(out.toolCall)) out.toolCall = stripToolCallPartialJson(out.toolCall)
  return out
}

function projectImageEnd(event: Record<string, unknown>): Record<string, unknown> {
  const out = stripPartial(event)
  if (out.image === undefined && !isRecord(out.content)) {
    const block = getPartialBlock(event)
    if (block) out.image = block
  }
  return out
}

const COMPACT_EVENT_PROJECTORS: Record<
  string,
  (event: Record<string, unknown>) => Record<string, unknown>
> = {
  start: (event) => ({ ...event }),
  text_start: stripPartial,
  text_delta: stripPartial,
  text_end: projectTextEnd,
  thinking_start: projectThinkingStart,
  thinking_delta: stripPartial,
  thinking_end: projectThinkingEnd,
  toolcall_start: projectToolCallStart,
  toolcall_delta: stripPartial,
  toolcall_end: projectToolCallEnd,
  image_end: projectImageEnd
}

/**
 * Projects a verbatim pi-native SSE event into compact-v1 wire form by dropping
 * O(n) rolling `partial` snapshots on mid-stream events while preserving all
 * metadata needed for O(1) client-side reconstruction.
 */
export function projectCompactPiNativeEvent(
  event: Record<string, unknown>
): Record<string, unknown> {
  const projector =
    typeof event.type === 'string' ? COMPACT_EVENT_PROJECTORS[event.type] : undefined
  return projector ? projector(event) : event
}

function createInitialPartial(model: Model<Api>): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: 'stop',
    timestamp: Date.now()
  }
}

function scrubPartialJson(partial: AssistantMessage): void {
  for (const block of partial.content) {
    if (block?.type === 'toolCall') clearStreamingPartialJson(block)
  }
}

interface ReconstructionState {
  partial: AssistantMessage
  readonly partialJsonByIndex: Map<number, string>
  readonly parsedLenByIndex: Map<number, number>
}

function resolveContentIndex(raw: Record<string, unknown>, fallback: number): number | undefined {
  if (raw.contentIndex === undefined) {
    return isValidContentIndex(fallback) ? fallback : undefined
  }
  return isValidContentIndex(raw.contentIndex) ? raw.contentIndex : undefined
}

function applyTextEvent(
  raw: Record<string, unknown>,
  state: ReconstructionState
): AssistantMessageEvent | undefined {
  const { partial } = state
  const contentIndex = resolveContentIndex(raw, partial.content.length)
  if (contentIndex === undefined) return undefined
  const partialBlock = getPartialBlock(raw)
  const textSignature =
    typeof raw.contentSignature === 'string'
      ? raw.contentSignature
      : typeof partialBlock?.textSignature === 'string'
        ? partialBlock.textSignature
        : undefined

  if (raw.type === 'text_start') {
    const block: TextContent = { type: 'text', text: '' }
    if (textSignature !== undefined) block.textSignature = textSignature
    setContentBlock(partial, contentIndex, block)
    return { type: 'text_start', contentIndex, partial }
  }

  let block = partial.content[contentIndex]
  if (block?.type !== 'text') {
    block = { type: 'text', text: '' }
    setContentBlock(partial, contentIndex, block)
  }

  if (raw.type === 'text_delta') {
    const delta = firstString(raw.delta)
    block.text += delta
    if (textSignature !== undefined) block.textSignature = textSignature
    return { type: 'text_delta', contentIndex, delta, partial }
  }

  if (typeof raw.content === 'string') block.text = raw.content
  if (textSignature !== undefined) block.textSignature = textSignature
  return {
    type: 'text_end',
    contentIndex,
    content: typeof raw.content === 'string' ? raw.content : block.text,
    partial
  }
}

function applyThinkingMetadata(
  block: ThinkingContent,
  raw: Record<string, unknown>,
  partialBlock?: Record<string, unknown>
): void {
  const signature =
    typeof raw.contentSignature === 'string'
      ? raw.contentSignature
      : typeof partialBlock?.thinkingSignature === 'string'
        ? partialBlock.thinkingSignature
        : undefined
  if (signature !== undefined) block.thinkingSignature = signature
  const itemId =
    typeof raw.itemId === 'string'
      ? raw.itemId
      : typeof partialBlock?.itemId === 'string'
        ? partialBlock.itemId
        : undefined
  if (itemId !== undefined) block.itemId = itemId
  const summary =
    typeof raw.summary === 'boolean'
      ? raw.summary
      : typeof partialBlock?.summary === 'boolean'
        ? partialBlock.summary
        : undefined
  if (summary !== undefined) block.summary = summary
}

function applyThinkingEvent(
  raw: Record<string, unknown>,
  state: ReconstructionState
): AssistantMessageEvent | undefined {
  const { partial } = state
  const contentIndex = resolveContentIndex(raw, partial.content.length)
  if (contentIndex === undefined) return undefined
  const partialBlock = getPartialBlock(raw)

  if (raw.type === 'thinking_start') {
    const block: ThinkingContent = { type: 'thinking', thinking: '' }
    applyThinkingMetadata(block, raw, partialBlock)
    setContentBlock(partial, contentIndex, block)
    return { type: 'thinking_start', contentIndex, partial }
  }

  let block = partial.content[contentIndex]
  if (block?.type !== 'thinking') {
    block = { type: 'thinking', thinking: '' }
    setContentBlock(partial, contentIndex, block)
  }

  if (raw.type === 'thinking_delta') {
    const delta = firstString(raw.delta)
    block.thinking += delta
    applyThinkingMetadata(block, raw, partialBlock)
    return { type: 'thinking_delta', contentIndex, delta, partial }
  }

  if (typeof raw.content === 'string') block.thinking = raw.content
  applyThinkingMetadata(block, raw, partialBlock)
  return {
    type: 'thinking_end',
    contentIndex,
    content: typeof raw.content === 'string' ? raw.content : block.thinking,
    partial
  }
}

function buildToolCallBlock(raw: Record<string, unknown>): ToolCall & StreamingPartialJsonCarrier {
  const stub = isRecord(raw.toolCall) ? raw.toolCall : getPartialBlock(raw)
  const block: ToolCall & StreamingPartialJsonCarrier = {
    type: 'toolCall',
    id: firstString(stub?.id, raw.id),
    name: firstString(stub?.name, raw.toolName, raw.name),
    arguments: {}
  }
  if (stub) {
    copyDefinedFields(block as unknown as Record<string, unknown>, stub, TOOL_CALL_OPTIONAL_FIELDS)
  }
  setStreamingPartialJson(block, '')
  return block
}

function parseCompactToolCallArguments(json: string | undefined): ToolCall['arguments'] {
  if (!json?.trim()) return {}
  try {
    return parseJsonWithRepair<ToolCall['arguments']>(json) || {}
  } catch (error) {
    return {
      __parseError: error instanceof Error ? error.message : String(error),
      __rawJson:
        json.length <= 512 ? json : `${json.slice(0, 512)}… [truncated ${json.length - 512} chars]`
    }
  }
}

function applyToolCallDelta(
  raw: Record<string, unknown>,
  contentIndex: number,
  state: ReconstructionState
): AssistantMessageEvent {
  const { partial, partialJsonByIndex, parsedLenByIndex } = state
  const delta = firstString(raw.delta)
  let block = partial.content[contentIndex]
  if (block?.type !== 'toolCall') {
    block = buildToolCallBlock(raw)
    setContentBlock(partial, contentIndex, block)
  }
  const acc = (partialJsonByIndex.get(contentIndex) ?? '') + delta
  partialJsonByIndex.set(contentIndex, acc)
  setStreamingPartialJson(block, acc)
  if (block.customWireName) {
    block.arguments = { input: acc }
  } else {
    const parsed = parseStreamingJsonThrottled(acc, parsedLenByIndex.get(contentIndex) ?? 0)
    if (parsed !== null) {
      block.arguments = parsed.value || {}
      parsedLenByIndex.set(contentIndex, parsed.parsedLen)
    }
  }
  return { type: 'toolcall_delta', contentIndex, delta, partial }
}

function applyToolCallEnd(
  raw: Record<string, unknown>,
  contentIndex: number,
  state: ReconstructionState
): AssistantMessageEvent {
  const { partial, partialJsonByIndex, parsedLenByIndex } = state
  const acc = partialJsonByIndex.get(contentIndex)
  partialJsonByIndex.delete(contentIndex)
  parsedLenByIndex.delete(contentIndex)

  if (isRecord(raw.toolCall)) {
    const toolCall = stripToolCallPartialJson(raw.toolCall) as unknown as ToolCall
    clearStreamingPartialJson(toolCall)
    setContentBlock(partial, contentIndex, toolCall)
    return { type: 'toolcall_end', contentIndex, toolCall, partial }
  }

  let existing = partial.content[contentIndex]
  if (existing?.type !== 'toolCall') {
    existing = buildToolCallBlock(raw)
    setContentBlock(partial, contentIndex, existing)
  }
  if (acc !== undefined && acc.length > 0) {
    existing.arguments = existing.customWireName
      ? { input: acc }
      : parseCompactToolCallArguments(acc)
  }
  clearStreamingPartialJson(existing)
  return { type: 'toolcall_end', contentIndex, toolCall: existing, partial }
}

function applyToolCallEvent(
  raw: Record<string, unknown>,
  state: ReconstructionState
): AssistantMessageEvent | undefined {
  const contentIndex = resolveContentIndex(raw, state.partial.content.length)
  if (contentIndex === undefined) return undefined
  if (raw.type === 'toolcall_start') {
    setContentBlock(state.partial, contentIndex, buildToolCallBlock(raw))
    state.partialJsonByIndex.set(contentIndex, '')
    state.parsedLenByIndex.set(contentIndex, 0)
    return { type: 'toolcall_start', contentIndex, partial: state.partial }
  }
  if (raw.type === 'toolcall_delta') return applyToolCallDelta(raw, contentIndex, state)
  return applyToolCallEnd(raw, contentIndex, state)
}

function applyImageEndEvent(
  raw: Record<string, unknown>,
  state: ReconstructionState
): AssistantMessageEvent | undefined {
  const { partial } = state
  const contentIndex = resolveContentIndex(raw, partial.content.length)
  if (contentIndex === undefined) return undefined
  const image = isRecord(raw.content)
    ? (raw.content as unknown as ImageContent)
    : isRecord(raw.image)
      ? (raw.image as unknown as ImageContent)
      : undefined
  if (image) setContentBlock(partial, contentIndex, image)
  return {
    type: 'image_end',
    contentIndex,
    content: image ?? (partial.content[contentIndex] as ImageContent),
    partial
  }
}

function applyStartEvent(
  raw: Record<string, unknown>,
  state: ReconstructionState
): AssistantMessageEvent {
  state.partialJsonByIndex.clear()
  state.parsedLenByIndex.clear()
  if (isRecord(raw.partial)) {
    const incoming = raw.partial as unknown as AssistantMessage
    state.partial = {
      ...state.partial,
      ...incoming,
      content: Array.isArray(incoming.content) ? [...incoming.content] : []
    }
  } else {
    state.partial = {
      ...state.partial,
      content: []
    }
  }
  return { type: 'start', partial: state.partial }
}

const COMPACT_EVENT_APPLIERS: Record<
  string,
  (raw: Record<string, unknown>, state: ReconstructionState) => AssistantMessageEvent | undefined
> = {
  text_start: applyTextEvent,
  text_delta: applyTextEvent,
  text_end: applyTextEvent,
  thinking_start: applyThinkingEvent,
  thinking_delta: applyThinkingEvent,
  thinking_end: applyThinkingEvent,
  toolcall_start: applyToolCallEvent,
  toolcall_delta: applyToolCallEvent,
  toolcall_end: applyToolCallEvent,
  image_end: applyImageEndEvent
}

export interface ReconstructCompactOptions {
  readonly isCompactNegotiated?: () => boolean
}

function applyCompactEvent(
  event: AssistantMessageEvent,
  state: ReconstructionState,
  compactNegotiated: boolean
): AssistantMessageEvent | undefined {
  const raw = event as unknown as Record<string, unknown>
  if (event.type === 'start') return applyStartEvent(raw, state)
  if (event.type === 'done' || event.type === 'error') {
    scrubPartialJson(state.partial)
    state.partialJsonByIndex.clear()
    state.parsedLenByIndex.clear()
    return event
  }
  // Backward compatibility: legacy gateways already send a full `partial` snapshot.
  // When `compact-v1` was negotiated, `raw.partial` is either the O(1) wire skeleton
  // or `wrapLeakedThinkingStream`'s projection (which lacks live `toolcall_delta`
  // arguments / `kStreamingPartialJson`), so we still reconstruct into `state.partial`.
  if (raw.partial !== undefined && !compactNegotiated) {
    if (isRecord(raw.partial)) state.partial = raw.partial as unknown as AssistantMessage
    return event
  }
  const applier = typeof raw.type === 'string' ? COMPACT_EVENT_APPLIERS[raw.type] : undefined
  return applier ? applier(raw, state) : event
}

function createOuterStream(inner: AssistantMessageEventStream): AssistantMessageEventStream {
  const Ctor: unknown = inner.constructor
  if (typeof Ctor === 'function' && Ctor !== Object && Ctor.length === 0) {
    return new (Ctor as new () => AssistantMessageEventStream)()
  }
  throw new Error('Unsupported AssistantMessageEventStream implementation')
}

/**
 * Reconstructs a full `AssistantMessageEventStream` from a compact-v1 pi-native
 * stream using a single mutable local `partial: AssistantMessage` in O(1) per delta.
 * Legacy gateways that still include `partial` pass through cleanly.
 */
export function reconstructCompactPiNativeStream(
  inner: AssistantMessageEventStream,
  model: Model<Api>,
  options?: ReconstructCompactOptions
): AssistantMessageEventStream {
  const outer = createOuterStream(inner)
  outer.forwardLocalWorkFrom(inner)

  void (async () => {
    let iterator: AsyncIterator<AssistantMessageEvent> | undefined
    let terminalReached = false
    const state: ReconstructionState = {
      partial: createInitialPartial(model),
      partialJsonByIndex: new Map<number, string>(),
      parsedLenByIndex: new Map<number, number>()
    }

    try {
      iterator = inner[Symbol.asyncIterator]()
      while (true) {
        const next = await iterator.next()
        if (next.done) break
        const reconstructed = applyCompactEvent(
          next.value,
          state,
          options?.isCompactNegotiated?.() === true
        )
        if (!reconstructed) continue
        if (reconstructed.type === 'done' || reconstructed.type === 'error') {
          terminalReached = true
        }
        outer.push(reconstructed)
        if (terminalReached) break
      }
      if (terminalReached) {
        outer.end()
      } else {
        outer.end(await inner.result())
      }
    } catch (error) {
      outer.fail(error)
    } finally {
      outer.forwardLocalWorkFrom(undefined)
      state.partialJsonByIndex.clear()
      state.parsedLenByIndex.clear()
      if (iterator?.return) {
        void Promise.resolve(iterator.return()).catch(() => undefined)
      }
    }
  })()

  return outer
}
