import type { SearchMessageRole } from '../../../shared/searchTypes'
import type { StoredSessionEvent } from '../session/session-store'

export interface ExtractedSearchMessage {
  eventId: string
  sessionId: string
  role: SearchMessageRole
  createdAt: string
  content: string
}

const MAX_CONTENT_CHARS = 8000
const MAX_TOOL_SUMMARY_CHARS = 500
const DATA_URI_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi
const TOOL_ARG_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target',
  'command',
  'query',
  'url'
] as const
const OBJECT_TEXT_KEYS = ['text', 'content', 'message', 'summary'] as const

export const SEARCHABLE_TOOL_EVENT_TYPES = new Set([
  'tool_call',
  'tool_result',
  'tool_call_started',
  'tool_call_completed',
  'agent_execution_started',
  'agent_execution_completed',
  'files_presented',
  'workspace_changes'
])

function sanitizeText(raw: string, maxLength = MAX_CONTENT_CHARS): string {
  const withoutDataUris = raw.includes('data:') ? raw.replace(DATA_URI_RE, ' ') : raw
  // Strip decorative markdown syntax while preserving readable text and code identifiers (including underscores).
  const cleaned = withoutDataUris
    .replace(/```[a-zA-Z0-9_-]*\n?/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*~#>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return cleaned.length <= maxLength ? cleaned : cleaned.slice(0, maxLength)
}

function extractObjectText(record: Record<string, unknown>, depth: number): string {
  if (record.type === 'image' || record.type === 'image_url') return ''
  for (const key of OBJECT_TEXT_KEYS) {
    const field = record[key]
    if (typeof field === 'string') return field
    if (key === 'content' && Array.isArray(field)) {
      return extractTextFromUnknown(field, depth + 1)
    }
  }
  return ''
}

function extractTextFromUnknown(value: unknown, depth = 0): string {
  if (depth > 4 || value == null) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => extractTextFromUnknown(item, depth + 1))
      .filter(Boolean)
      .join(' ')
  }
  if (typeof value === 'object') {
    return extractObjectText(value as Record<string, unknown>, depth)
  }
  return ''
}

function collectFileNames(files: unknown): string[] {
  if (!Array.isArray(files)) return []
  const result: string[] = []
  for (const file of files.slice(0, 12)) {
    if (typeof file === 'string') {
      result.push(file)
    } else if (file && typeof file === 'object') {
      const rec = file as Record<string, unknown>
      const label =
        typeof rec.path === 'string'
          ? rec.path
          : typeof rec.displayPath === 'string'
            ? rec.displayPath
            : rec.name
      if (typeof label === 'string') result.push(label)
    }
  }
  return result
}

function collectToolArgParts(args: unknown): string[] {
  if (!args || typeof args !== 'object') return []
  const record = args as Record<string, unknown>
  const parts: string[] = []
  for (const key of TOOL_ARG_KEYS) {
    const val = record[key]
    if (typeof val === 'string' && val.trim()) {
      parts.push(val.slice(0, 200))
    }
  }
  return parts
}

function extractToolSummary(event: StoredSessionEvent): string {
  // Non-error `tool_call_completed` records only carry raw stdout/stderr (already
  // preceded by `tool_call_started` which indexed `toolName` + `args`). When
  // `isError === false` (or `isError !== true` without an `error` string), skip duplicate indexing.
  if (
    event.type === 'tool_call_completed' &&
    (event.isError === false ||
      (event.isError !== true &&
        typeof event.error !== 'string' &&
        event.args === undefined &&
        event.files === undefined))
  ) {
    return ''
  }

  const parts: string[] = []
  const toolName =
    typeof event.toolName === 'string'
      ? event.toolName
      : typeof event.agentName === 'string'
        ? event.agentName
        : event.name
  if (typeof toolName === 'string' && toolName) parts.push(toolName)
  if (typeof event.task === 'string' && event.task.trim()) {
    parts.push(event.task.slice(0, 240))
  }
  if (typeof event.finalReport === 'string' && event.finalReport.trim()) {
    parts.push(event.finalReport.slice(0, 240))
  }

  parts.push(...collectToolArgParts(event.args))

  if (typeof event.error === 'string' && event.error.trim()) {
    parts.push(event.error.slice(0, 240))
  } else if (event.isError && typeof event.output === 'string' && event.output.trim()) {
    parts.push(event.output.slice(0, 240))
  }

  parts.push(...collectFileNames(event.files))
  return sanitizeText(parts.join(' '), MAX_TOOL_SUMMARY_CHARS)
}

function extractConversationBody(event: StoredSessionEvent): string {
  const raw =
    extractTextFromUnknown(event.content) ||
    extractTextFromUnknown(event.text) ||
    extractTextFromUnknown(event.message)
  return sanitizeText(raw)
}

/**
 * Extracts high-signal searchable text from a persisted session event.
 * Returns null for low-signal / noisy / non-searchable events.
 */
export function extractSearchMessageFromEvent(
  event: StoredSessionEvent
): ExtractedSearchMessage | null {
  if (!event || typeof event.eventId !== 'string' || typeof event.type !== 'string') {
    return null
  }

  const createdAt = typeof event.createdAt === 'string' ? event.createdAt : ''
  const base = { eventId: event.eventId, sessionId: event.sessionId, createdAt }

  if (event.type === 'user_message') {
    const content = extractConversationBody(event)
    return content ? { ...base, role: 'user', content } : null
  }
  if (event.type === 'assistant_message_finalized') {
    const content = extractConversationBody(event)
    return content ? { ...base, role: 'assistant', content } : null
  }
  if (SEARCHABLE_TOOL_EVENT_TYPES.has(event.type)) {
    const content = extractToolSummary(event)
    return content ? { ...base, role: 'tool', content } : null
  }

  return null
}
