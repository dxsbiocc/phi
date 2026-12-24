const MAX_ENTRIES_PER_SESSION = 200
const MAX_DESCRIPTION_LENGTH = 160

const descriptionsBySession = new Map<string, Map<string, string>>()

/** Truncates by Unicode code points so supplementary characters (e.g. emoji) are never split. */
export function normalizeShellJobDescription(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  return collapsed.length <= MAX_DESCRIPTION_LENGTH
    ? collapsed
    : Array.from(collapsed).slice(0, MAX_DESCRIPTION_LENGTH).join('')
}

/**
 * Records the model-supplied concise intent for a `bash` tool call so that
 * background shell job listings can display a human-readable description while
 * keeping the raw command available on hover and in the detail view.
 */
export function recordShellJobDescription(
  sessionId: string,
  toolCallId: string,
  intent: string
): void {
  const sid = sessionId.trim()
  const cid = toolCallId.trim()
  const text = normalizeShellJobDescription(intent)
  if (!sid || !cid || !text) return
  let map = descriptionsBySession.get(sid)
  if (!map) {
    map = new Map()
    descriptionsBySession.set(sid, map)
  }
  if (map.has(cid)) map.delete(cid)
  map.set(cid, text)
  if (map.size > MAX_ENTRIES_PER_SESSION) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

export function getShellJobDescription(sessionId: string, toolCallId: string): string | undefined {
  const map = descriptionsBySession.get(sessionId)
  if (!map) return undefined
  const value = map.get(toolCallId)
  if (value === undefined) return undefined
  // Refresh recency so polled long-running background jobs are not evicted by later short commands.
  map.delete(toolCallId)
  map.set(toolCallId, value)
  return value
}

export function recordShellJobDescriptionFromEvent(
  sessionId: string,
  event: { type?: unknown; toolName?: unknown; toolCallId?: unknown; intent?: unknown }
): void {
  if (
    event.type === 'tool_execution_start' &&
    (event.toolName === 'bash' || event.toolName === 'powershell') &&
    typeof event.toolCallId === 'string' &&
    typeof event.intent === 'string'
  ) {
    recordShellJobDescription(sessionId, event.toolCallId, event.intent)
  }
}

export function clearShellJobDescriptions(sessionId: string): void {
  descriptionsBySession.delete(sessionId)
}
