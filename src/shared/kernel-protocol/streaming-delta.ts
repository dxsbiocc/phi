import type { JsonValue } from './json'
import {
  STREAMING_WIRE_VERSION,
  StreamingWireEncoder,
  copyHeaderWithoutContent,
  finiteIndex,
  isJsonRecord,
  isLifecycleResetType,
  nonEmptyString,
  type JsonRecord
} from './streaming-wire-encoder'

export { STREAMING_WIRE_VERSION, StreamingWireEncoder }

export const TOOLCALL_PREVIEW_HEAD_CHARS = 512

const MAX_SPARSE_CONTENT_INDEX = 1024

type TextAccumulatedSlot =
  | {
      kind: 'text'
      chunks: string[]
      finalContent?: string
    }
  | {
      kind: 'thinking'
      chunks: string[]
      finalContent?: string
    }

type ToolCallAccumulatedSlot = {
  kind: 'toolCall'
  id?: string
  name?: string
  intent?: string
  jsonChunks: string[]
  receivedBytes: number
  previewHead: string
  previewTruncated: boolean
  pendingHighSurrogate: boolean
  pendingPreviewHighSurrogate: string
  finalArguments?: JsonRecord
  finalized?: boolean
}

type ImageAccumulatedSlot = {
  kind: 'image'
  content?: JsonValue
}

type AccumulatedSlot = TextAccumulatedSlot | ToolCallAccumulatedSlot | ImageAccumulatedSlot

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

export function sliceUtf16Safe(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const cut = isHighSurrogate(text.charCodeAt(maxChars - 1)) ? maxChars - 1 : maxChars
  return text.slice(0, cut)
}

function isSurrogatePairAt(text: string, index: number, highCode: number): boolean {
  return (
    isHighSurrogate(highCode) &&
    index + 1 < text.length &&
    isLowSurrogate(text.charCodeAt(index + 1))
  )
}

function countChunkUtf8Bytes(
  text: string,
  pendingHighSurrogate: boolean
): { bytes: number; pendingHighSurrogate: boolean } {
  let bytes = 0
  let i = 0
  let pending = pendingHighSurrogate
  if (pending && text.length > 0) {
    pending = false
    if (isLowSurrogate(text.charCodeAt(0))) {
      bytes += 1
      i = 1
    }
  }
  for (; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (isSurrogatePairAt(text, i, code)) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
      if (isHighSurrogate(code) && i + 1 === text.length) pending = true
    }
  }
  return { bytes, pendingHighSurrogate: pending }
}

function appendPreviewChunk(slot: ToolCallAccumulatedSlot, delta: string): void {
  if (slot.previewTruncated || delta.length === 0) return
  const combined = slot.pendingPreviewHighSurrogate
    ? `${slot.pendingPreviewHighSurrogate}${delta}`
    : delta
  slot.pendingPreviewHighSurrogate = ''

  const remaining = TOOLCALL_PREVIEW_HEAD_CHARS - slot.previewHead.length
  if (remaining <= 0) {
    slot.previewTruncated = true
    return
  }

  if (combined.length > remaining) {
    slot.previewHead += sliceUtf16Safe(combined, remaining)
    slot.previewTruncated = true
    return
  }

  if (isHighSurrogate(combined.charCodeAt(combined.length - 1))) {
    slot.previewHead += combined.slice(0, -1)
    slot.pendingPreviewHighSurrogate = combined.slice(-1)
    return
  }

  slot.previewHead += combined
  if (slot.previewHead.length >= TOOLCALL_PREVIEW_HEAD_CHARS) {
    slot.previewTruncated = true
  }
}

function tryParseJsonRecord(text: string): JsonRecord | undefined {
  if (!text) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return isJsonRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function sparseContentWithBlock(contentIndex: number, block: JsonRecord): JsonValue[] {
  const safeIndex = Math.min(contentIndex, MAX_SPARSE_CONTENT_INDEX)
  const content: JsonValue[] = []
  for (let i = 0; i < safeIndex; i += 1) {
    content.push({ type: 'text', text: '' })
  }
  content.push(block)
  return content
}

function wrapMessageUpdate(
  createdAt: string | undefined,
  message: JsonRecord,
  assistantMessageEvent: JsonRecord
): JsonRecord {
  return {
    type: 'message_update',
    ...(createdAt !== undefined ? { createdAt } : {}),
    message,
    assistantMessageEvent
  }
}

function formatLegacyToolCallSlot(slot: ToolCallAccumulatedSlot): JsonRecord {
  const partialJson = slot.jsonChunks.length > 0 ? slot.jsonChunks.join('') : undefined
  const args =
    slot.finalArguments ?? (partialJson ? tryParseJsonRecord(partialJson) : undefined) ?? {}
  const record: JsonRecord = { type: 'toolCall', arguments: args }
  if (slot.id) record.id = slot.id
  if (slot.name) record.name = slot.name
  if (partialJson !== undefined) record.partialJson = partialJson
  if (slot.intent) record.intent = slot.intent
  return record
}

function formatLegacySlot(slot: AccumulatedSlot | undefined): JsonValue {
  if (!slot) return { type: 'text', text: '' }
  if (slot.kind === 'text') return { type: 'text', text: slot.finalContent ?? slot.chunks.join('') }
  if (slot.kind === 'thinking') {
    return { type: 'thinking', thinking: slot.finalContent ?? slot.chunks.join('') }
  }
  if (slot.kind === 'toolCall') return formatLegacyToolCallSlot(slot)
  return slot.content ?? { type: 'text', text: '' }
}

function resolveToolCallArguments(
  slot: ToolCallAccumulatedSlot,
  wireToolCall: JsonRecord | undefined
): JsonRecord {
  if (wireToolCall && isJsonRecord(wireToolCall.arguments)) {
    if (Object.keys(wireToolCall.arguments).length > 0 || slot.jsonChunks.length === 0) {
      return wireToolCall.arguments
    }
    return tryParseJsonRecord(slot.jsonChunks.join('')) ?? wireToolCall.arguments
  }
  if (slot.jsonChunks.length > 0) return tryParseJsonRecord(slot.jsonChunks.join('')) ?? {}
  return slot.finalArguments ?? {}
}

function cloneSlot(slot: AccumulatedSlot): AccumulatedSlot {
  if (slot.kind === 'text' || slot.kind === 'thinking') {
    return { ...slot, chunks: [...slot.chunks] }
  }
  if (slot.kind === 'toolCall') {
    return { ...slot, jsonChunks: [...slot.jsonChunks] }
  }
  return { ...slot }
}

/**
 * Per-session streaming accumulator used on:
 * - Desktop projection (`projectForDesktop`): O(1) delta buffering with lightweight UI envelopes.
 * - Kernel legacy compatibility (`expandForLegacyWire` / `ingestCompact`): reconstructs full
 *   legacy partial messages for clients negotiated below `STREAMING_DELTA_PROTOCOL_MINOR`.
 */
export class StreamingMessageAccumulator {
  private header: JsonRecord | null = null
  private readonly slots = new Map<number, AccumulatedSlot>()

  reset(): void {
    this.header = null
    this.slots.clear()
  }

  isEmpty(): boolean {
    return this.header === null && this.slots.size === 0
  }

  clone(): StreamingMessageAccumulator {
    const copy = new StreamingMessageAccumulator()
    copy.header = this.header ? { ...this.header } : null
    for (const [index, slot] of this.slots.entries()) {
      copy.slots.set(index, cloneSlot(slot))
    }
    return copy
  }

  /** Updates internal accumulator state in O(1) per delta without materializing legacy partials. */
  ingestCompact(payload: JsonValue): void {
    const extracted = this.extractCompactUpdate(payload)
    if (!extracted) return
    this.ingestAssistantEvent(extracted.ame)
  }

  projectForDesktop(payload: JsonValue): JsonValue {
    const extracted = this.extractCompactUpdate(payload)
    if (!extracted) return payload
    const { createdAt, ame } = extracted
    return this.projectCompactEvent(createdAt, ame) ?? payload
  }

  expandForLegacyWire(payload: JsonValue): JsonValue {
    const extracted = this.extractCompactUpdate(payload)
    if (!extracted) return payload
    const { createdAt, ame } = extracted
    return this.expandCompactEvent(createdAt, ame) ?? payload
  }

  private extractCompactUpdate(
    payload: JsonValue
  ): { createdAt: string | undefined; ame: JsonRecord } | null {
    if (!isJsonRecord(payload)) return null
    if (this.handleLifecycleEvent(payload)) return null
    if (payload.type !== 'message_update' || payload.streamingWire !== STREAMING_WIRE_VERSION) {
      return null
    }
    const ame = isJsonRecord(payload.assistantMessageEvent) ? payload.assistantMessageEvent : null
    if (!ame || typeof ame.type !== 'string') return null
    return { createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : undefined, ame }
  }

  private ingestAssistantEvent(ame: JsonRecord): void {
    const type = ame.type as string
    if (type === 'start') return this.applyStart(ame)
    if (type === 'text_start' || type === 'thinking_start') {
      this.applyTextStart(type, ame)
    } else if (type === 'text_delta' || type === 'thinking_delta') {
      this.applyTextDelta(type, ame)
    } else if (type === 'text_end' || type === 'thinking_end') {
      this.applyTextEnd(type, ame)
    } else if (type === 'toolcall_start') {
      this.applyToolCallStart(ame)
    } else if (type === 'toolcall_delta') {
      const delta = typeof ame.delta === 'string' ? ame.delta : ''
      this.appendToolCallDelta(finiteIndex(ame.contentIndex), delta, ame)
    } else if (type === 'toolcall_end') {
      this.finalizeToolCallSlot(finiteIndex(ame.contentIndex), ame)
    } else if (type === 'image_end') {
      this.applyImageEnd(ame)
    }
  }

  private projectCompactEvent(createdAt: string | undefined, ame: JsonRecord): JsonRecord | null {
    const type = ame.type as string
    if (type === 'start') {
      this.applyStart(ame)
      return wrapMessageUpdate(createdAt, this.minimalMessageShell(), {
        type: 'start',
        partial: this.headerWithContent([])
      })
    }
    if (type === 'text_start' || type === 'thinking_start') {
      const contentIndex = this.applyTextStart(type, ame)
      return wrapMessageUpdate(createdAt, this.minimalMessageShell(), { type, contentIndex })
    }
    if (type === 'text_delta' || type === 'thinking_delta') {
      const { contentIndex, delta } = this.applyTextDelta(type, ame)
      return wrapMessageUpdate(createdAt, this.minimalMessageShell(), { type, contentIndex, delta })
    }
    if (type === 'text_end' || type === 'thinking_end') {
      const { contentIndex, content } = this.applyTextEnd(type, ame)
      return wrapMessageUpdate(createdAt, this.minimalMessageShell(), {
        type,
        contentIndex,
        content
      })
    }
    if (type === 'toolcall_start') return this.projectToolCallStart(createdAt, ame)
    if (type === 'toolcall_delta') return this.projectToolCallDelta(createdAt, ame)
    if (type === 'toolcall_end') return this.projectToolCallEnd(createdAt, ame)
    return this.projectTerminalOrImage(createdAt, ame)
  }

  private projectTerminalOrImage(
    createdAt: string | undefined,
    ame: JsonRecord
  ): JsonRecord | null {
    const type = ame.type as string
    if (type === 'image_end') {
      const contentIndex = this.applyImageEnd(ame)
      return wrapMessageUpdate(createdAt, this.minimalMessageShell(), {
        type: 'image_end',
        contentIndex,
        ...(ame.content !== undefined ? { content: ame.content } : {})
      })
    }
    if (type === 'done') {
      const interrupted = ame.phiThinkingLoopInterrupted === true
      const recoveryClamped = ame.phiThinkingRecoveryClampApplied === true
      return wrapMessageUpdate(createdAt, this.minimalMessageShell(), {
        type: 'done',
        ...(typeof ame.reason === 'string' ? { reason: ame.reason } : {}),
        ...(interrupted ? { phiThinkingLoopInterrupted: true } : {}),
        ...(recoveryClamped ? { phiThinkingRecoveryClampApplied: true } : {})
      })
    }
    if (type === 'error') {
      const msg = isJsonRecord(ame.error) ? ame.error : this.minimalMessageShell()
      return wrapMessageUpdate(createdAt, msg, ame)
    }
    return null
  }

  private projectToolCallStart(createdAt: string | undefined, ame: JsonRecord): JsonRecord {
    const { contentIndex, id, name } = this.applyToolCallStart(ame)
    const block: JsonRecord = {
      type: 'toolCall',
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      arguments: {}
    }
    const content = sparseContentWithBlock(contentIndex, block)
    return wrapMessageUpdate(createdAt, this.minimalMessageShell(content), {
      type: 'toolcall_start',
      contentIndex,
      ...(id ? { toolCallId: id } : {}),
      ...(name ? { toolName: name } : {}),
      partial: this.minimalMessageShell(content)
    })
  }

  private projectToolCallDelta(createdAt: string | undefined, ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const delta = typeof ame.delta === 'string' ? ame.delta : ''
    const slot = this.appendToolCallDelta(contentIndex, delta, ame)
    return wrapMessageUpdate(createdAt, this.minimalMessageShell(), {
      type: 'toolcall_delta',
      contentIndex,
      delta,
      ...(slot.id ? { toolCallId: slot.id } : {}),
      ...(slot.name ? { toolName: slot.name } : {}),
      receivedBytes: slot.receivedBytes,
      previewHead: slot.previewHead
    })
  }

  private projectToolCallEnd(createdAt: string | undefined, ame: JsonRecord): JsonRecord {
    const contentIndex = finiteIndex(ame.contentIndex)
    const toolCall = this.finalizeToolCallSlot(contentIndex, ame)
    const content = sparseContentWithBlock(contentIndex, toolCall)
    const id = nonEmptyString(toolCall.id)
    const name = nonEmptyString(toolCall.name)
    return wrapMessageUpdate(createdAt, this.minimalMessageShell(content), {
      type: 'toolcall_end',
      contentIndex,
      ...(id ? { toolCallId: id } : {}),
      ...(name ? { toolName: name } : {}),
      toolCall,
      partial: this.minimalMessageShell(content)
    })
  }

  private expandCompactEvent(createdAt: string | undefined, ame: JsonRecord): JsonRecord | null {
    const type = ame.type as string
    if (type === 'start') {
      this.applyStart(ame)
      const partial = this.buildLegacyMessage()
      return wrapMessageUpdate(createdAt, partial, { type: 'start', partial })
    }
    if (type === 'text_start' || type === 'thinking_start') {
      const contentIndex = this.applyTextStart(type, ame)
      const partial = this.buildLegacyMessage()
      return wrapMessageUpdate(createdAt, partial, { type, contentIndex, partial })
    }
    if (type === 'text_delta' || type === 'thinking_delta') {
      const { contentIndex, delta } = this.applyTextDelta(type, ame)
      const partial = this.buildLegacyMessage()
      return wrapMessageUpdate(createdAt, partial, { type, contentIndex, delta, partial })
    }
    if (type === 'text_end' || type === 'thinking_end') {
      const { contentIndex, content } = this.applyTextEnd(type, ame)
      const partial = this.buildLegacyMessage()
      return wrapMessageUpdate(createdAt, partial, { type, contentIndex, content, partial })
    }
    return this.expandToolOrTerminal(createdAt, ame)
  }

  private expandToolOrTerminal(createdAt: string | undefined, ame: JsonRecord): JsonRecord | null {
    const type = ame.type as string
    if (type === 'toolcall_start') {
      const { contentIndex } = this.applyToolCallStart(ame)
      const partial = this.buildLegacyMessage()
      return wrapMessageUpdate(createdAt, partial, {
        type: 'toolcall_start',
        contentIndex,
        partial
      })
    }
    if (type === 'toolcall_delta') {
      const contentIndex = finiteIndex(ame.contentIndex)
      const delta = typeof ame.delta === 'string' ? ame.delta : ''
      this.appendToolCallDelta(contentIndex, delta, ame)
      const partial = this.buildLegacyMessage()
      return wrapMessageUpdate(createdAt, partial, {
        type: 'toolcall_delta',
        contentIndex,
        delta,
        partial
      })
    }
    if (type === 'toolcall_end') {
      const contentIndex = finiteIndex(ame.contentIndex)
      const toolCall = this.finalizeToolCallSlot(contentIndex, ame)
      const partial = this.buildLegacyMessage()
      return wrapMessageUpdate(createdAt, partial, {
        type: 'toolcall_end',
        contentIndex,
        toolCall,
        partial
      })
    }
    return this.expandImageOrDoneOrError(createdAt, ame)
  }

  private expandImageOrDoneOrError(
    createdAt: string | undefined,
    ame: JsonRecord
  ): JsonRecord | null {
    const type = ame.type as string
    if (type === 'image_end') {
      const contentIndex = this.applyImageEnd(ame)
      const partial = this.buildLegacyMessage()
      return wrapMessageUpdate(createdAt, partial, {
        type: 'image_end',
        contentIndex,
        ...(ame.content !== undefined ? { content: ame.content } : {}),
        partial
      })
    }
    if (type === 'done') {
      const reason = typeof ame.reason === 'string' ? ame.reason : undefined
      const baseFinal = this.buildLegacyMessage(reason)
      const finalMessage: JsonRecord =
        ame.phiThinkingLoopInterrupted === true || ame.phiThinkingRecoveryClampApplied === true
          ? {
              ...baseFinal,
              ...(ame.phiThinkingLoopInterrupted === true
                ? { phiThinkingLoopInterrupted: true }
                : {}),
              ...(ame.phiThinkingRecoveryClampApplied === true
                ? { phiThinkingRecoveryClampApplied: true }
                : {})
            }
          : baseFinal
      return wrapMessageUpdate(createdAt, finalMessage, {
        type: 'done',
        ...(reason ? { reason } : {}),
        message: finalMessage
      })
    }
    if (type === 'error') {
      const fallback = this.buildLegacyMessage('error')
      return wrapMessageUpdate(createdAt, isJsonRecord(ame.error) ? ame.error : fallback, ame)
    }
    return null
  }

  private applyStart(ame: JsonRecord): void {
    this.reset()
    if (isJsonRecord(ame.partial)) {
      this.header = copyHeaderWithoutContent(ame.partial) ?? null
    }
  }

  private applyTextStart(type: 'text_start' | 'thinking_start', ame: JsonRecord): number {
    const contentIndex = finiteIndex(ame.contentIndex)
    this.slots.set(contentIndex, { kind: type === 'text_start' ? 'text' : 'thinking', chunks: [] })
    return contentIndex
  }

  private applyTextDelta(
    type: 'text_delta' | 'thinking_delta',
    ame: JsonRecord
  ): { contentIndex: number; delta: string } {
    const contentIndex = finiteIndex(ame.contentIndex)
    const delta = typeof ame.delta === 'string' ? ame.delta : ''
    const slot = this.ensureTextSlot(contentIndex, type === 'text_delta' ? 'text' : 'thinking')
    if (delta.length > 0) slot.chunks.push(delta)
    return { contentIndex, delta }
  }

  private applyTextEnd(
    type: 'text_end' | 'thinking_end',
    ame: JsonRecord
  ): { contentIndex: number; content: string } {
    const contentIndex = finiteIndex(ame.contentIndex)
    const kind = type === 'text_end' ? 'text' : 'thinking'
    const slot = this.ensureTextSlot(contentIndex, kind)
    const wireContent = typeof ame.content === 'string' ? ame.content : undefined
    const content = wireContent ?? slot.finalContent ?? slot.chunks.join('')
    slot.finalContent = content
    slot.chunks = []
    return { contentIndex, content }
  }

  private applyToolCallStart(ame: JsonRecord): {
    contentIndex: number
    id?: string
    name?: string
  } {
    const contentIndex = finiteIndex(ame.contentIndex)
    const id = nonEmptyString(ame.toolCallId)
    const name = nonEmptyString(ame.toolName)
    this.slots.set(contentIndex, {
      kind: 'toolCall',
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      jsonChunks: [],
      receivedBytes: 0,
      previewHead: '',
      previewTruncated: false,
      pendingHighSurrogate: false,
      pendingPreviewHighSurrogate: ''
    })
    return { contentIndex, id, name }
  }

  private applyImageEnd(ame: JsonRecord): number {
    const contentIndex = finiteIndex(ame.contentIndex)
    this.slots.set(contentIndex, {
      kind: 'image',
      ...(ame.content !== undefined ? { content: ame.content } : {})
    })
    return contentIndex
  }

  private handleLifecycleEvent(payload: JsonRecord): boolean {
    if (!isLifecycleResetType(payload.type)) return false
    this.reset()
    if (payload.type === 'message_start' && isJsonRecord(payload.message)) {
      if (payload.message.role === 'assistant') {
        this.header = copyHeaderWithoutContent(payload.message) ?? null
      }
    }
    return true
  }

  private minimalMessageShell(content: JsonValue[] = []): JsonRecord {
    const timestamp =
      this.header && typeof this.header.timestamp === 'number' ? this.header.timestamp : undefined
    return {
      role: 'assistant',
      content,
      ...(timestamp !== undefined ? { timestamp } : {})
    }
  }

  private headerWithContent(content: JsonValue[]): JsonRecord {
    return this.header ? { ...this.header, content } : this.minimalMessageShell(content)
  }

  private ensureTextSlot(contentIndex: number, kind: 'text' | 'thinking'): TextAccumulatedSlot {
    const existing = this.slots.get(contentIndex)
    if (existing && existing.kind === kind) return existing
    const slot: TextAccumulatedSlot = { kind, chunks: [] }
    this.slots.set(contentIndex, slot)
    return slot
  }

  private createToolCallSlot(id?: string, name?: string): ToolCallAccumulatedSlot {
    return {
      kind: 'toolCall',
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      jsonChunks: [],
      receivedBytes: 0,
      previewHead: '',
      previewTruncated: false,
      pendingHighSurrogate: false,
      pendingPreviewHighSurrogate: ''
    }
  }

  private ensureToolCallSlot(contentIndex: number): ToolCallAccumulatedSlot {
    const existing = this.slots.get(contentIndex)
    if (existing && existing.kind === 'toolCall') return existing
    const slot = this.createToolCallSlot()
    this.slots.set(contentIndex, slot)
    return slot
  }

  private prepareActiveToolCallSlot(
    contentIndex: number,
    incomingId?: string
  ): ToolCallAccumulatedSlot {
    const slot = this.ensureToolCallSlot(contentIndex)
    if (!slot.finalized && (!incomingId || !slot.id || incomingId === slot.id)) return slot
    const fresh = this.createToolCallSlot()
    this.slots.set(contentIndex, fresh)
    return fresh
  }

  private appendToolCallDelta(
    contentIndex: number,
    delta: string,
    ame: JsonRecord
  ): ToolCallAccumulatedSlot {
    const incomingId = nonEmptyString(ame.toolCallId)
    const slot = this.prepareActiveToolCallSlot(contentIndex, incomingId)
    slot.id = slot.id ?? incomingId
    slot.name = slot.name ?? nonEmptyString(ame.toolName)
    if (delta.length > 0) {
      slot.jsonChunks.push(delta)
      const counted = countChunkUtf8Bytes(delta, slot.pendingHighSurrogate)
      slot.receivedBytes += counted.bytes
      slot.pendingHighSurrogate = counted.pendingHighSurrogate
      appendPreviewChunk(slot, delta)
    }
    return slot
  }

  private finalizeToolCallSlot(contentIndex: number, ame: JsonRecord): JsonRecord {
    const wireToolCall = isJsonRecord(ame.toolCall) ? ame.toolCall : undefined
    const incomingId = nonEmptyString(ame.toolCallId) ?? nonEmptyString(wireToolCall?.id)
    const slot = this.prepareActiveToolCallSlot(contentIndex, incomingId)
    slot.id = incomingId ?? slot.id
    slot.name = nonEmptyString(ame.toolName) ?? nonEmptyString(wireToolCall?.name) ?? slot.name
    slot.intent = nonEmptyString(ame.intent) ?? nonEmptyString(wireToolCall?.intent) ?? slot.intent
    const parsedArgs = resolveToolCallArguments(slot, wireToolCall)
    slot.finalArguments = parsedArgs
    slot.finalized = true
    slot.jsonChunks = []
    slot.pendingHighSurrogate = false
    slot.pendingPreviewHighSurrogate = ''
    const block: JsonRecord = { type: 'toolCall', arguments: parsedArgs }
    if (slot.id) block.id = slot.id
    if (slot.name) block.name = slot.name
    if (slot.intent) block.intent = slot.intent
    return block
  }

  private buildLegacyMessage(stopReason?: string): JsonRecord {
    let maxIndex = -1
    for (const index of this.slots.keys()) {
      if (index > maxIndex && index <= MAX_SPARSE_CONTENT_INDEX) maxIndex = index
    }
    const content: JsonValue[] = []
    for (let i = 0; i <= maxIndex; i += 1) {
      content.push(formatLegacySlot(this.slots.get(i)))
    }
    const base = this.headerWithContent(content)
    return stopReason ? { ...base, stopReason } : base
  }
}
