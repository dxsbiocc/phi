import type { JsonObject, JsonValue, NotebookOutput } from '../../../shared/notebookDocument'

export type RawJupyterKernelMessage = {
  channel?: unknown
  header?: {
    msg_type?: unknown
  }
  parent_header?: {
    msg_id?: unknown
  }
  content?: unknown
}

export interface NormalizedJupyterExecuteResult {
  executionCount: number | null
  outputs: NotebookOutput[]
  status: 'ok' | 'error'
}

export interface NormalizedJupyterCompletionResult {
  matches: string[]
  cursorStart: number
  cursorEnd: number
  metadata: JsonObject
  status: 'ok' | 'error'
  message?: string
}

export function jsonRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function optionalStringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function finiteNumberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringArrayValue(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const strings = value.filter((item): item is string => typeof item === 'string')
  return strings.length === value.length ? strings : undefined
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item : '')).join('')
  }
  return ''
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (Array.isArray(value)) {
    const values = value.map(toJsonValue)
    return values.every((item): item is JsonValue => item !== undefined) ? values : undefined
  }
  const object = jsonRecord(value)
  if (!object) return undefined
  const result: JsonObject = {}
  for (const [key, item] of Object.entries(object)) {
    const json = toJsonValue(item)
    if (json !== undefined) result[key] = json
  }
  return result
}

function toJsonObject(value: unknown): JsonObject {
  const json = toJsonValue(value)
  return jsonRecord(json) ? (json as JsonObject) : {}
}

export function jupyterMessageType(message: RawJupyterKernelMessage): string | undefined {
  return optionalStringValue(message.header?.msg_type)
}

export function normalizeJupyterKernelMessages(
  messages: RawJupyterKernelMessage[]
): NormalizedJupyterExecuteResult {
  const outputs: NotebookOutput[] = []
  let executionCount: number | null = null
  let status: 'ok' | 'error' = 'ok'

  for (const message of messages) {
    const content = jsonRecord(message.content)
    if (!content) continue
    const type = jupyterMessageType(message)
    if (type === 'execute_input') {
      executionCount = finiteNumberValue(content.execution_count)
      continue
    }
    if (type === 'execute_reply') {
      executionCount = finiteNumberValue(content.execution_count) ?? executionCount
      if (content.status === 'error') status = 'error'
      continue
    }
    if (type === 'stream') {
      const streamName = optionalStringValue(content.name) ?? 'stdout'
      const streamText = textValue(content.text)
      const prev = outputs.at(-1)
      if (prev && prev.outputType === 'stream' && prev.name === streamName) {
        prev.text = `${prev.text}${streamText}`
      } else {
        outputs.push({
          outputType: 'stream',
          data: {},
          metadata: {},
          name: streamName,
          text: streamText,
          extra: {}
        })
      }
      continue
    }
    if (type === 'execute_result') {
      const outputExecutionCount = finiteNumberValue(content.execution_count)
      executionCount = outputExecutionCount ?? executionCount
      outputs.push({
        outputType: 'execute_result',
        data: toJsonObject(content.data),
        metadata: toJsonObject(content.metadata),
        executionCount: outputExecutionCount,
        extra: {}
      })
      continue
    }
    if (type === 'display_data' || type === 'update_display_data') {
      outputs.push({
        outputType: type,
        data: toJsonObject(content.data),
        metadata: toJsonObject(content.metadata),
        extra: {}
      })
      continue
    }
    if (type === 'error') {
      status = 'error'
      outputs.push({
        outputType: 'error',
        data: {},
        metadata: {},
        ename: optionalStringValue(content.ename),
        evalue: optionalStringValue(content.evalue),
        traceback: stringArrayValue(content.traceback),
        extra: {}
      })
    }
  }

  return { executionCount, outputs, status }
}

export function normalizeJupyterKernelCompletionMessages(
  messages: RawJupyterKernelMessage[],
  fallbackPosition: number
): NormalizedJupyterCompletionResult {
  const reply = messages.find((message) => jupyterMessageType(message) === 'complete_reply')
  const content = jsonRecord(reply?.content)
  if (!content) {
    return {
      matches: [],
      cursorStart: fallbackPosition,
      cursorEnd: fallbackPosition,
      metadata: {},
      status: 'error',
      message: 'Jupyter kernel did not return completion results'
    }
  }

  const matches = Array.isArray(content.matches)
    ? content.matches.filter((item): item is string => typeof item === 'string')
    : []
  const cursorStart = finiteNumberValue(content.cursor_start) ?? fallbackPosition
  const cursorEnd = finiteNumberValue(content.cursor_end) ?? fallbackPosition
  return {
    matches,
    cursorStart,
    cursorEnd: Math.max(cursorStart, cursorEnd),
    metadata: toJsonObject(content.metadata),
    status: content.status === 'ok' ? 'ok' : 'error',
    message: optionalStringValue(content.message)
  }
}
