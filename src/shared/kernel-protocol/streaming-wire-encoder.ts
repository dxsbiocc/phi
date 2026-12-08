import type { JsonValue } from './json'

export const STREAMING_WIRE_VERSION = 1

export type JsonRecord = Record<string, JsonValue>

type EncoderSlot = {
  kind: 'text' | 'thinking' | 'toolCall'
  sawDelta: boolean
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
      return compact
    }
    return type === 'error' ? ame : undefined
  }

  private encodeTextStart(type: 'text_start' | 'thinking_start', ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    this.slots.set(contentIndex, {
      kind: type === 'text_start' ? 'text' : 'thinking',
      sawDelta: false
    })
    return { type, contentIndex }
  }

  private encodeTextDelta(type: 'text_delta' | 'thinking_delta', ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const delta = typeof ame.delta === 'string' ? ame.delta : ''
    const kind = type === 'text_delta' ? 'text' : 'thinking'
    let slot = this.slots.get(contentIndex)
    if (!slot || slot.kind !== kind) {
      slot = { kind, sawDelta: false }
      this.slots.set(contentIndex, slot)
    }
    if (delta.length > 0) slot.sawDelta = true
    return { type, contentIndex, delta }
  }

  private encodeTextEnd(type: 'text_end' | 'thinking_end', ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const slot = this.slots.get(contentIndex)
    const expectedKind = type === 'text_end' ? 'text' : 'thinking'
    const preserveContent =
      !(slot?.kind === expectedKind && slot.sawDelta) && typeof ame.content === 'string'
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

  private encodeToolCallDelta(payload: JsonRecord, ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const delta = typeof ame.delta === 'string' ? ame.delta : ''
    let slot = this.slots.get(contentIndex)
    if (!slot || slot.kind !== 'toolCall') {
      slot = { kind: 'toolCall', sawDelta: false }
      this.slots.set(contentIndex, slot)
    }
    let block =
      slot.finalized || !slot.toolCallId || !slot.toolName
        ? (contentAt(ame.partial, contentIndex) ?? contentAt(payload.message, contentIndex))
        : undefined
    const incomingId = firstNonEmptyString(ame.toolCallId, block?.id)
    if (slot.finalized || (incomingId && slot.toolCallId && incomingId !== slot.toolCallId)) {
      slot = { kind: 'toolCall', sawDelta: false }
      this.slots.set(contentIndex, slot)
      block ??= contentAt(ame.partial, contentIndex) ?? contentAt(payload.message, contentIndex)
    }
    slot.toolCallId = firstNonEmptyString(ame.toolCallId, slot.toolCallId, block?.id)
    slot.toolName = firstNonEmptyString(ame.toolName, slot.toolName, block?.name)
    if (delta.length > 0) slot.sawDelta = true
    const compact: JsonRecord = { type: 'toolcall_delta', contentIndex, delta }
    if (slot.toolCallId) compact.toolCallId = slot.toolCallId
    if (slot.toolName) compact.toolName = slot.toolName
    return compact
  }

  private encodeToolCallEnd(payload: JsonRecord, ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const slot = this.slots.get(contentIndex)
    const source = isJsonRecord(ame.toolCall)
      ? ame.toolCall
      : (contentAt(ame.partial, contentIndex) ?? contentAt(payload.message, contentIndex))
    const incomingId = firstNonEmptyString(ame.toolCallId, source?.id)
    const reusableSlot =
      slot &&
      slot.kind === 'toolCall' &&
      !slot.finalized &&
      (!incomingId || !slot.toolCallId || incomingId === slot.toolCallId)
        ? slot
        : undefined
    const compact: JsonRecord = { type: 'toolcall_end', contentIndex }
    const toolCallId = firstNonEmptyString(ame.toolCallId, source?.id, reusableSlot?.toolCallId)
    const toolName = firstNonEmptyString(ame.toolName, source?.name, reusableSlot?.toolName)
    const intent = firstNonEmptyString(ame.intent, source?.intent)
    if (toolCallId) compact.toolCallId = toolCallId
    if (toolName) compact.toolName = toolName
    if (intent) compact.intent = intent
    if (source) compact.toolCall = source
    if (reusableSlot) {
      reusableSlot.finalized = true
    } else {
      this.slots.set(contentIndex, {
        kind: 'toolCall',
        sawDelta: false,
        finalized: true,
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {})
      })
    }
    return compact
  }
}
