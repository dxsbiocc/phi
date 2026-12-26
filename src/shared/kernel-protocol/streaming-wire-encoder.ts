import type { JsonValue } from './json'

export const STREAMING_WIRE_VERSION = 1

export type JsonRecord = Record<string, JsonValue>

const FNV1A_OFFSET_32 = 0x811c9dc5

function updateFnv1a32(hash: number, text: string): number {
  let h = hash >>> 0
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

type EncoderSlot = {
  kind: 'text' | 'thinking' | 'toolCall'
  sawDelta: boolean
  deltaChars: number
  deltaHash: number
  finalized?: boolean
  toolCallId?: string
  toolName?: string
}

export function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function finiteIndex(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
}

export function contentAt(message: unknown, contentIndex: number): JsonRecord | undefined {
  if (!isJsonRecord(message) || !Array.isArray(message.content)) return undefined
  const block = message.content[contentIndex]
  return isJsonRecord(block) ? block : undefined
}

export function copyHeaderWithoutContent(source: unknown): JsonRecord | undefined {
  if (!isJsonRecord(source)) return undefined
  const header: JsonRecord = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'content') continue
    header[key] = value
  }
  if (typeof header.role !== 'string') header.role = 'assistant'
  header.content = []
  return header
}

export function isLifecycleResetType(type: unknown): boolean {
  return (
    type === 'message_start' ||
    type === 'message_end' ||
    type === 'turn_end' ||
    type === 'agent_end'
  )
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const found = nonEmptyString(value)
    if (found) return found
  }
  return undefined
}

function payloadBlockAt(
  payload: JsonRecord,
  ame: JsonRecord,
  contentIndex: number
): JsonRecord | undefined {
  return contentAt(ame.partial, contentIndex) ?? contentAt(payload.message, contentIndex)
}

function createToolCallSlot(options?: {
  finalized?: boolean
  toolCallId?: string
  toolName?: string
}): EncoderSlot {
  const slot: EncoderSlot = {
    kind: 'toolCall',
    sawDelta: false,
    deltaChars: 0,
    deltaHash: FNV1A_OFFSET_32
  }
  if (options?.finalized) slot.finalized = true
  if (options?.toolCallId) slot.toolCallId = options.toolCallId
  if (options?.toolName) slot.toolName = options.toolName
  return slot
}

function isReusableToolCallSlot(
  slot: EncoderSlot | undefined,
  incomingId: string | undefined
): slot is EncoderSlot {
  if (!slot || slot.kind !== 'toolCall' || slot.finalized) return false
  return !incomingId || !slot.toolCallId || incomingId === slot.toolCallId
}

function setOptionalString(target: JsonRecord, key: string, value: string | undefined): void {
  if (value) target[key] = value
}

function stripToolCallPartialJson(toolCall: JsonRecord): JsonRecord {
  if (!Object.hasOwn(toolCall, 'partialJson')) return toolCall
  const clean: JsonRecord = {}
  for (const [key, value] of Object.entries(toolCall)) {
    if (key !== 'partialJson') clean[key] = value
  }
  return clean
}

function wrapWireUpdate(
  createdAt: string | undefined,
  assistantMessageEvent: JsonRecord
): JsonRecord {
  return {
    type: 'message_update',
    ...(createdAt !== undefined ? { createdAt } : {}),
    streamingWire: STREAMING_WIRE_VERSION,
    assistantMessageEvent
  }
}

/**
 * Per-session outbound wire encoder on the Kernel Worker.
 * Compacts `message_update` payloads so streaming deltas carry O(delta) bytes
 * instead of O(accumulated_message) bytes.
 */
export class StreamingWireEncoder {
  private readonly slots = new Map<number, EncoderSlot>()

  reset(): void {
    this.slots.clear()
  }

  encode(payload: JsonValue): JsonValue {
    if (!isJsonRecord(payload)) return payload
    if (isLifecycleResetType(payload.type)) {
      this.reset()
      return payload
    }
    if (payload.type !== 'message_update' || payload.streamingWire === STREAMING_WIRE_VERSION) {
      return payload
    }
    const ame = isJsonRecord(payload.assistantMessageEvent) ? payload.assistantMessageEvent : null
    if (!ame || typeof ame.type !== 'string') return payload

    const compactAme = this.compactAssistantEvent(payload, ame)
    if (!compactAme) return payload
    const createdAt = typeof payload.createdAt === 'string' ? payload.createdAt : undefined
    return wrapWireUpdate(createdAt, compactAme)
  }

  private compactAssistantEvent(payload: JsonRecord, ame: JsonRecord): JsonRecord | undefined {
    const type = ame.type as string
    if (type === 'start') {
      this.reset()
      const header = copyHeaderWithoutContent(ame.partial ?? payload.message)
      return { type: 'start', ...(header ? { partial: header } : {}) }
    }
    if (type === 'text_start' || type === 'thinking_start') {
      return this.encodeTextStart(type, ame)
    }
    if (type === 'text_delta' || type === 'thinking_delta') return this.encodeTextDelta(type, ame)
    if (type === 'text_end' || type === 'thinking_end') return this.encodeTextEnd(type, ame)
    return this.compactToolOrTerminalEvent(payload, ame, type)
  }

  private compactToolOrTerminalEvent(
    payload: JsonRecord,
    ame: JsonRecord,
    type: string
  ): JsonRecord | undefined {
    if (type === 'toolcall_start') return this.encodeToolCallStart(payload, ame)
    if (type === 'toolcall_delta') return this.encodeToolCallDelta(payload, ame)
    if (type === 'toolcall_end') return this.encodeToolCallEnd(payload, ame)
    if (type === 'image_end') {
      const compact: JsonRecord = { type: 'image_end', contentIndex: finiteIndex(ame.contentIndex) }
      if (ame.content !== undefined) compact.content = ame.content
      return compact
    }
    if (type === 'done') {
      const compact: JsonRecord = { type: 'done' }
      if (typeof ame.reason === 'string') compact.reason = ame.reason
      const doneMsg = isJsonRecord(ame.message)
        ? ame.message
        : isJsonRecord(payload.message)
          ? payload.message
          : undefined
      if (doneMsg?.phiThinkingLoopInterrupted === true) {
        compact.phiThinkingLoopInterrupted = true
      }
      if (doneMsg?.phiThinkingRecoveryClampApplied === true) {
        compact.phiThinkingRecoveryClampApplied = true
      }
      return compact
    }
    return type === 'error' ? ame : undefined
  }

  private encodeTextStart(type: 'text_start' | 'thinking_start', ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    this.slots.set(contentIndex, {
      kind: type === 'text_start' ? 'text' : 'thinking',
      sawDelta: false,
      deltaChars: 0,
      deltaHash: FNV1A_OFFSET_32
    })
    return { type, contentIndex }
  }

  private encodeTextDelta(type: 'text_delta' | 'thinking_delta', ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const delta = typeof ame.delta === 'string' ? ame.delta : ''
    const kind = type === 'text_delta' ? 'text' : 'thinking'
    let slot = this.slots.get(contentIndex)
    if (!slot || slot.kind !== kind) {
      slot = { kind, sawDelta: false, deltaChars: 0, deltaHash: FNV1A_OFFSET_32 }
      this.slots.set(contentIndex, slot)
    }
    if (delta.length > 0) {
      slot.sawDelta = true
      slot.deltaChars += delta.length
      slot.deltaHash = updateFnv1a32(slot.deltaHash, delta)
    }
    return { type, contentIndex, delta }
  }

  private encodeTextEnd(type: 'text_end' | 'thinking_end', ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const slot = this.slots.get(contentIndex)
    const expectedKind = type === 'text_end' ? 'text' : 'thinking'
    const matchesStreamedDeltas =
      typeof ame.content === 'string' &&
      slot?.kind === expectedKind &&
      slot.sawDelta &&
      ame.content.length === slot.deltaChars &&
      updateFnv1a32(FNV1A_OFFSET_32, ame.content) === slot.deltaHash
    const preserveContent = !matchesStreamedDeltas && typeof ame.content === 'string'
    return { type, contentIndex, ...(preserveContent ? { content: ame.content } : {}) }
  }

  private encodeToolCallStart(payload: JsonRecord, ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const block = contentAt(ame.partial, contentIndex) ?? contentAt(payload.message, contentIndex)
    const toolCallId = nonEmptyString(ame.toolCallId) ?? nonEmptyString(block?.id)
    const toolName = nonEmptyString(ame.toolName) ?? nonEmptyString(block?.name)
    this.slots.set(contentIndex, {
      kind: 'toolCall',
      sawDelta: false,
      deltaChars: 0,
      deltaHash: FNV1A_OFFSET_32,
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {})
    })
    return {
      type: 'toolcall_start',
      contentIndex,
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {})
    }
  }

  private ensureToolCallSlot(contentIndex: number): EncoderSlot {
    const existing = this.slots.get(contentIndex)
    if (existing && existing.kind === 'toolCall') return existing
    const fresh = createToolCallSlot()
    this.slots.set(contentIndex, fresh)
    return fresh
  }

  private encodeToolCallDelta(payload: JsonRecord, ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const delta = typeof ame.delta === 'string' ? ame.delta : ''
    let slot = this.ensureToolCallSlot(contentIndex)
    const needsBlock = slot.finalized || !slot.toolCallId || !slot.toolName
    let block = needsBlock ? payloadBlockAt(payload, ame, contentIndex) : undefined
    const incomingId = firstNonEmptyString(ame.toolCallId, block?.id)
    if (!isReusableToolCallSlot(slot, incomingId)) {
      slot = createToolCallSlot()
      this.slots.set(contentIndex, slot)
      block ??= payloadBlockAt(payload, ame, contentIndex)
    }
    slot.toolCallId = firstNonEmptyString(ame.toolCallId, slot.toolCallId, block?.id)
    slot.toolName = firstNonEmptyString(ame.toolName, slot.toolName, block?.name)
    if (delta.length > 0) slot.sawDelta = true
    const compact: JsonRecord = { type: 'toolcall_delta', contentIndex, delta }
    setOptionalString(compact, 'toolCallId', slot.toolCallId)
    setOptionalString(compact, 'toolName', slot.toolName)
    return compact
  }

  private encodeToolCallEnd(payload: JsonRecord, ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const slot = this.slots.get(contentIndex)
    const source = isJsonRecord(ame.toolCall)
      ? ame.toolCall
      : payloadBlockAt(payload, ame, contentIndex)
    const incomingId = firstNonEmptyString(ame.toolCallId, source?.id)
    const reusableSlot = isReusableToolCallSlot(slot, incomingId) ? slot : undefined
    const compact: JsonRecord = { type: 'toolcall_end', contentIndex }
    const toolCallId = firstNonEmptyString(ame.toolCallId, source?.id, reusableSlot?.toolCallId)
    const toolName = firstNonEmptyString(ame.toolName, source?.name, reusableSlot?.toolName)
    const intent = firstNonEmptyString(ame.intent, source?.intent)
    setOptionalString(compact, 'toolCallId', toolCallId)
    setOptionalString(compact, 'toolName', toolName)
    setOptionalString(compact, 'intent', intent)
    if (source) compact.toolCall = stripToolCallPartialJson(source)
    if (reusableSlot) {
      reusableSlot.finalized = true
    } else {
      this.slots.set(contentIndex, createToolCallSlot({ finalized: true, toolCallId, toolName }))
    }
    return compact
  }
}
