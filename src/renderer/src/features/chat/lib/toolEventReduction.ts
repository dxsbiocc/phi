import type { AgentEventSummary, ChatItem } from '../../../types'
import {
  extractNotebookToolSummary,
  extractToolText,
  isNotebookToolName,
  isTodoToolName,
  isWrapperToolName,
  toolArgsPreview
} from '../../../lib/chatItems'
import {
  extractTodoSnapshotFromArgs,
  latestTodoSnapshot,
  resolveTodoSnapshot
} from '../../../lib/todoPanel'
import type { TodoSnapshot } from '../../../lib/todoTypes'
import { isAgentToolName } from '../../../../../shared/agentDisplayName'
import { agentTaskFromArgs } from '../../../lib/agentExecutionRestore'
import { a2uiReceiptFromToolResult } from './a2uiModel'
import { completedAtField, createdAtField, durationBetween } from './agentEventTiming'

function runIdField(runId?: unknown): { runId: string } | Record<string, never> {
  return typeof runId === 'string' && runId ? { runId } : {}
}

function serializeArgsJson(args: unknown): string {
  try {
    return JSON.stringify(args, null, 2) ?? ''
  } catch {
    return ''
  }
}

interface FormattedToolArgs {
  readonly argsPreview: string
  readonly argsJson: string
}

const formattedArgsCache = new WeakMap<object, FormattedToolArgs>()

function formatEventToolArgs(args: unknown): FormattedToolArgs {
  if (args !== null && typeof args === 'object') {
    const cached = formattedArgsCache.get(args)
    if (cached !== undefined) return cached
    const computed: FormattedToolArgs = {
      argsPreview: toolArgsPreview(args),
      argsJson: serializeArgsJson(args)
    }
    formattedArgsCache.set(args, computed)
    return computed
  }
  return {
    argsPreview: toolArgsPreview(args),
    argsJson: serializeArgsJson(args)
  }
}

function providerOutputFields(
  event: AgentEventSummary
): Pick<
  Extract<ChatItem, { role: 'tool' }>,
  'outputPath' | 'outputBytes' | 'outputTruncated' | 'outputArtifact'
> {
  return {
    ...(event.outputPath ? { outputPath: event.outputPath } : {}),
    ...(event.outputBytes !== undefined ? { outputBytes: event.outputBytes } : {}),
    ...(event.outputTruncated !== undefined ? { outputTruncated: event.outputTruncated } : {}),
    ...(event.outputArtifact ? { outputArtifact: event.outputArtifact } : {})
  }
}

export function toolOutputMetadataFrom(
  result: unknown
): Pick<
  Extract<ChatItem, { role: 'tool' }>,
  'outputPath' | 'outputBytes' | 'outputTruncated' | 'outputArtifact'
> {
  if (!result || typeof result !== 'object') return {}
  const record = result as {
    outputPath?: unknown
    outputBytes?: unknown
    truncated?: unknown
    outputArtifact?: unknown
  }
  const artifact =
    record.outputArtifact && typeof record.outputArtifact === 'object'
      ? (record.outputArtifact as { kind?: unknown; path?: unknown; bytes?: unknown })
      : null
  const outputArtifact =
    artifact?.kind === 'tool_output' &&
    typeof artifact.path === 'string' &&
    typeof artifact.bytes === 'number'
      ? { kind: 'tool_output' as const, path: artifact.path, bytes: artifact.bytes }
      : undefined
  return {
    outputPath: typeof record.outputPath === 'string' ? record.outputPath : outputArtifact?.path,
    outputBytes:
      typeof record.outputBytes === 'number' ? record.outputBytes : outputArtifact?.bytes,
    outputTruncated: record.truncated === true ? true : undefined,
    outputArtifact
  }
}

export function createOrdinaryToolItem(
  event: AgentEventSummary,
  toolCallId: string,
  toolName: string
): Extract<ChatItem, { role: 'tool' }> {
  const { argsPreview, argsJson } = formatEventToolArgs(event.args)
  return {
    id: toolCallId,
    role: 'tool',
    ...runIdField(event.runId),
    toolName,
    argsPreview,
    argsJson,
    output: '',
    status: 'running',
    ...createdAtField(event.createdAt)
  }
}

export function clearStreamingToolArgs(
  item: Extract<ChatItem, { role: 'tool' }>
): Extract<ChatItem, { role: 'tool' }> {
  if (item.streamingArgsPreview === undefined && item.streamingArgsBytes === undefined) {
    return item
  }
  const next = { ...item }
  delete next.streamingArgsPreview
  delete next.streamingArgsBytes
  return next
}

export function startExistingToolItem(
  existing: Extract<ChatItem, { role: 'tool' }>,
  event: AgentEventSummary
): Extract<ChatItem, { role: 'tool' }> {
  const base = clearStreamingToolArgs(existing)
  const forceSanitizedArgs = base.toolName === 'ask_user_form' || base.toolName === 'browser'
  const needsArgsBackfill =
    event.args !== undefined && (!base.argsJson || base.argsJson === '{}' || forceSanitizedArgs)
  if (!needsArgsBackfill) {
    return base === existing && base.status === 'running' ? base : { ...base, status: 'running' }
  }
  const { argsPreview, argsJson } = formatEventToolArgs(event.args)
  return {
    ...base,
    argsPreview,
    argsJson,
    status: 'running'
  }
}

export function completeToolItem(
  current: Extract<ChatItem, { role: 'tool' }>,
  event: AgentEventSummary,
  previousTodo?: TodoSnapshot
): Extract<ChatItem, { role: 'tool' }> {
  const base = clearStreamingToolArgs(current)
  const output = extractToolText(event.result)
  const outputMetadata = toolOutputMetadataFrom(event.result)
  const durationMs = durationBetween(base.createdAt, event)
  const a2uiReceipt =
    base.toolName === 'ask_user_form'
      ? (a2uiReceiptFromToolResult(event.result) ?? base.a2uiReceipt)
      : undefined
  return {
    ...base,
    output: output || base.output,
    ...outputMetadata,
    ...(isNotebookToolName(base.toolName)
      ? { notebook: extractNotebookToolSummary(event.result) ?? base.notebook }
      : {}),
    ...(a2uiReceipt ? { a2uiReceipt } : {}),
    ...(isTodoToolName(base.toolName) && !event.isError
      ? {
          todo:
            resolveTodoSnapshot(event.result, event.args ?? base.argsJson, previousTodo) ??
            base.todo
        }
      : {}),
    status: event.isError ? 'error' : 'done',
    ...completedAtField(event.createdAt),
    ...(durationMs !== undefined ? { durationMs } : {})
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function findItemIndexReverse(items: readonly ChatItem[], id: string): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].id === id) return i
  }
  return -1
}

export interface ParsedStreamingToolCallDelta {
  readonly toolCallId: string
  readonly previewHead: string | undefined
  readonly receivedBytes: number | undefined
}

export function parseStreamingToolCallDelta(
  ame: NonNullable<AgentEventSummary['assistantMessageEvent']>
): ParsedStreamingToolCallDelta | null {
  const toolCallId = nonEmptyString(ame.toolCallId)
  const previewHead = typeof ame.previewHead === 'string' ? ame.previewHead : undefined
  const receivedBytes = finiteNonNegative(ame.receivedBytes)
  if (!toolCallId || (previewHead === undefined && receivedBytes === undefined)) return null
  return { toolCallId, previewHead, receivedBytes }
}

export function updateExistingStreamingToolCall(
  existing: ChatItem,
  previewHead: string | undefined,
  receivedBytes: number | undefined
): Extract<ChatItem, { role: 'tool' }> | null {
  if (existing.role !== 'tool' || existing.status !== 'running') return null
  const nextPreview = previewHead ?? existing.streamingArgsPreview
  const nextBytes = receivedBytes ?? existing.streamingArgsBytes
  if (existing.streamingArgsPreview === nextPreview && existing.streamingArgsBytes === nextBytes) {
    return null
  }
  const updated: Extract<ChatItem, { role: 'tool' }> = { ...existing }
  if (nextPreview !== undefined) updated.streamingArgsPreview = nextPreview
  if (nextBytes !== undefined) updated.streamingArgsBytes = nextBytes
  return updated
}

function applyStreamingToolCallDelta(
  next: readonly ChatItem[],
  edit: () => ChatItem[],
  event: AgentEventSummary,
  ame: NonNullable<AgentEventSummary['assistantMessageEvent']>
): void {
  const parsed = parseStreamingToolCallDelta(ame)
  if (!parsed) return

  const existingIndex = findItemIndexReverse(next, parsed.toolCallId)
  if (existingIndex >= 0) {
    const updated = updateExistingStreamingToolCall(
      next[existingIndex],
      parsed.previewHead,
      parsed.receivedBytes
    )
    if (updated) edit()[existingIndex] = updated
    return
  }

  const toolName = nonEmptyString(ame.toolName)
  if (!toolName || isWrapperToolName(toolName) || isAgentToolName(toolName)) return
  const created: Extract<ChatItem, { role: 'tool' }> = {
    id: parsed.toolCallId,
    role: 'tool',
    ...runIdField(event.runId),
    toolName,
    argsPreview: '',
    argsJson: '',
    output: '',
    status: 'running',
    ...createdAtField(event.createdAt)
  }
  if (parsed.previewHead !== undefined) created.streamingArgsPreview = parsed.previewHead
  if (parsed.receivedBytes !== undefined) created.streamingArgsBytes = parsed.receivedBytes
  edit().push(created)
}

function resolveBoundaryToolCall(
  event: AgentEventSummary,
  ame: NonNullable<AgentEventSummary['assistantMessageEvent']>
): { id: string; name: string; arguments?: unknown } | null {
  const contentIndex = ame.contentIndex ?? 0
  const call =
    (ame.type === 'toolcall_end' ? ame.toolCall : undefined) ??
    ame.partial?.content?.[contentIndex] ??
    event.message?.content?.[contentIndex]
  if (call?.type !== 'toolCall' || typeof call.id !== 'string') return null
  return { id: call.id, name: call.name ?? 'tool', arguments: call.arguments }
}

function shouldSkipToolCard(toolName: string, ameType: string | undefined, args: unknown): boolean {
  if (isWrapperToolName(toolName)) return true
  if (!isAgentToolName(toolName)) return false
  return ameType === 'toolcall_start' || agentTaskFromArgs(args) !== undefined
}

function applyStreamingToolCallBoundary(
  next: readonly ChatItem[],
  edit: () => ChatItem[],
  event: AgentEventSummary,
  ame: NonNullable<AgentEventSummary['assistantMessageEvent']>
): void {
  const call = resolveBoundaryToolCall(event, ame)
  if (!call || shouldSkipToolCard(call.name, ame.type, call.arguments)) return

  const { argsPreview, argsJson } = formatEventToolArgs(call.arguments)
  const existingIndex = findItemIndexReverse(next, call.id)
  if (existingIndex < 0) {
    edit().push({
      id: call.id,
      role: 'tool',
      ...runIdField(event.runId),
      toolName: call.name,
      argsPreview,
      argsJson,
      output: '',
      status: 'running',
      ...createdAtField(event.createdAt)
    })
    return
  }

  const existing = next[existingIndex]
  if (existing.role !== 'tool') return
  const base = ame.type === 'toolcall_end' ? clearStreamingToolArgs(existing) : existing
  const needsTodoBackfill = base.status === 'done' && isTodoToolName(call.name) && !base.todo
  if (
    base === existing &&
    !needsTodoBackfill &&
    existing.toolName === call.name &&
    existing.argsPreview === argsPreview &&
    existing.argsJson === argsJson
  ) {
    return
  }
  const updated: Extract<ChatItem, { role: 'tool' }> = {
    ...base,
    toolName: call.name,
    argsPreview,
    argsJson
  }
  if (needsTodoBackfill) {
    const todo = extractTodoSnapshotFromArgs(
      call.arguments,
      latestTodoSnapshot(next, existingIndex)
    )
    if (todo) updated.todo = todo
  }
  edit()[existingIndex] = updated
}

export function applyStreamingToolCallEvent(
  next: readonly ChatItem[],
  edit: () => ChatItem[],
  event: AgentEventSummary
): boolean {
  const ame = event.assistantMessageEvent
  if (!ame) return false
  if (ame.type === 'toolcall_delta') {
    applyStreamingToolCallDelta(next, edit, event, ame)
    return true
  }
  if (ame.type === 'toolcall_start' || ame.type === 'toolcall_end') {
    applyStreamingToolCallBoundary(next, edit, event, ame)
    return true
  }
  return false
}

function providerTodoField(
  toolName: string,
  event: AgentEventSummary,
  argsSource: unknown,
  items: readonly ChatItem[],
  endIndex: number,
  fallback?: TodoSnapshot
): { todo: TodoSnapshot } | Record<string, never> {
  if (event.isError || !isTodoToolName(toolName)) return fallback ? { todo: fallback } : {}
  const resolved =
    resolveTodoSnapshot(
      { details: event.details },
      argsSource,
      latestTodoSnapshot(items, endIndex)
    ) ?? fallback
  return resolved ? { todo: resolved } : {}
}

function providerA2uiReceiptField(
  toolName: string,
  event: AgentEventSummary,
  fallback?: Extract<ChatItem, { role: 'tool' }>['a2uiReceipt']
):
  | { a2uiReceipt: NonNullable<Extract<ChatItem, { role: 'tool' }>['a2uiReceipt']> }
  | Record<string, never> {
  if (toolName !== 'ask_user_form') return {}
  const resolved = a2uiReceiptFromToolResult({ details: event.details }) ?? fallback
  return resolved ? { a2uiReceipt: resolved } : {}
}

export function applyProviderToolCallCompleted(
  next: readonly ChatItem[],
  edit: () => ChatItem[],
  event: AgentEventSummary & { toolCallId: string }
): void {
  const existingIndex = findItemIndexReverse(next, event.toolCallId)
  const existing = existingIndex >= 0 ? next[existingIndex] : null
  if (existing?.role === 'tool') {
    const base = clearStreamingToolArgs(existing)
    edit()[existingIndex] = {
      ...base,
      output: event.output ?? base.output,
      ...providerOutputFields(event),
      ...providerA2uiReceiptField(base.toolName, event, base.a2uiReceipt),
      ...providerTodoField(
        base.toolName,
        event,
        event.args ?? base.argsJson,
        next,
        existingIndex,
        base.todo
      ),
      status: event.isError ? 'error' : 'done',
      ...completedAtField(event.createdAt)
    }
    return
  }
  if (existingIndex >= 0) return
  const toolName = typeof event.toolName === 'string' ? event.toolName : 'tool'
  const { argsPreview, argsJson } = formatEventToolArgs(event.args)
  edit().push({
    id: event.toolCallId,
    role: 'tool',
    ...runIdField(event.runId),
    toolName,
    argsPreview,
    argsJson,
    output: event.output ?? '',
    ...providerOutputFields(event),
    ...providerA2uiReceiptField(toolName, event),
    ...providerTodoField(toolName, event, event.args ?? argsJson, next, next.length),
    status: event.isError ? 'error' : 'done',
    ...createdAtField(event.createdAt),
    ...completedAtField(event.createdAt)
  })
}
