import type { AgentEventSummary, ChatItem } from '../../../types'
import {
  extractNotebookToolSummary,
  extractToolText,
  isNotebookToolName,
  isTodoToolName,
  toolArgsPreview
} from '../../../lib/chatItems'
import { latestTodoSnapshot, resolveTodoSnapshot } from '../../../lib/todoPanel'
import type { TodoSnapshot } from '../../../lib/todoTypes'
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
  return {
    id: toolCallId,
    role: 'tool',
    ...runIdField(event.runId),
    toolName,
    argsPreview: toolArgsPreview(event.args),
    argsJson: serializeArgsJson(event.args),
    output: '',
    status: 'running',
    ...createdAtField(event.createdAt)
  }
}

export function completeToolItem(
  current: Extract<ChatItem, { role: 'tool' }>,
  event: AgentEventSummary,
  previousTodo?: TodoSnapshot
): Extract<ChatItem, { role: 'tool' }> {
  const output = extractToolText(event.result)
  const outputMetadata = toolOutputMetadataFrom(event.result)
  const durationMs = durationBetween(current.createdAt, event)
  return {
    ...current,
    output: output || current.output,
    ...outputMetadata,
    ...(isNotebookToolName(current.toolName)
      ? { notebook: extractNotebookToolSummary(event.result) ?? current.notebook }
      : {}),
    ...(isTodoToolName(current.toolName) && !event.isError
      ? {
          todo:
            resolveTodoSnapshot(event.result, event.args ?? current.argsJson, previousTodo) ??
            current.todo
        }
      : {}),
    status: event.isError ? 'error' : 'done',
    ...completedAtField(event.createdAt),
    ...(durationMs !== undefined ? { durationMs } : {})
  }
}

function providerTodoField(
  toolName: string,
  event: AgentEventSummary,
  argsSource: unknown,
  priorItems: readonly ChatItem[],
  fallback?: TodoSnapshot
): { todo: TodoSnapshot } | Record<string, never> {
  if (event.isError || !isTodoToolName(toolName)) return fallback ? { todo: fallback } : {}
  const resolved =
    resolveTodoSnapshot({ details: event.details }, argsSource, latestTodoSnapshot(priorItems)) ??
    fallback
  return resolved ? { todo: resolved } : {}
}

export function applyProviderToolCallCompleted(
  next: readonly ChatItem[],
  edit: () => ChatItem[],
  event: AgentEventSummary & { toolCallId: string }
): void {
  const existingIndex = next.findIndex((item) => item.id === event.toolCallId)
  const existing = existingIndex >= 0 ? next[existingIndex] : null
  if (existing?.role === 'tool') {
    edit()[existingIndex] = {
      ...existing,
      output: event.output ?? existing.output,
      ...providerOutputFields(event),
      ...providerTodoField(
        existing.toolName,
        event,
        event.args ?? existing.argsJson,
        next.slice(0, existingIndex),
        existing.todo
      ),
      status: event.isError ? 'error' : 'done',
      ...completedAtField(event.createdAt)
    }
    return
  }
  if (existingIndex >= 0) return
  const toolName = typeof event.toolName === 'string' ? event.toolName : 'tool'
  const argsJson = serializeArgsJson(event.args)
  edit().push({
    id: event.toolCallId,
    role: 'tool',
    ...runIdField(event.runId),
    toolName,
    argsPreview: toolArgsPreview(event.args),
    argsJson,
    output: event.output ?? '',
    ...providerOutputFields(event),
    ...providerTodoField(toolName, event, event.args ?? argsJson, next),
    status: event.isError ? 'error' : 'done',
    ...createdAtField(event.createdAt),
    ...completedAtField(event.createdAt)
  })
}
