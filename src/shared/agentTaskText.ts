const INTERNAL_TAG_BLOCK_RE = /<phi_[a-z0-9_-]+>[\s\S]*?<\/phi_[a-z0-9_-]+>/gi
const INTERNAL_TAG_RE = /<\/?phi_[a-z0-9_-]+[^>]*>/gi
const EXECUTION_CONTEXT_PREFIX_RE = /^Phi execution context:\s*/i
const DELEGATED_TASK_HEADING_RE = /^Delegated task:\s*/i

/**
 * Strips host-injected `Phi execution context:` preambles (including the trailing
 * `Delegated task:` heading injected by `executionContext()` in `tool.ts`) and
 * internal `<phi_*>` tags so UI views only display the user-facing task intent.
 */
export function sanitizeAgentTaskText(raw: string): string {
  if (!raw) return ''
  const text = raw.replace(INTERNAL_TAG_BLOCK_RE, ' ').replace(INTERNAL_TAG_RE, ' ').trim()
  if (EXECUTION_CONTEXT_PREFIX_RE.test(text)) {
    const doubleNewline = text.indexOf('\n\n')
    if (doubleNewline !== -1) {
      const remainder = text
        .slice(doubleNewline + 2)
        .trim()
        .replace(DELEGATED_TASK_HEADING_RE, '')
        .trim()
      return remainder
    }
    const delegatedMatch = /\bDelegated task:\s*/i.exec(text)
    if (delegatedMatch) {
      return text.slice(delegatedMatch.index + delegatedMatch[0].length).trim()
    }
    const taskMarker = text.search(/\b(?:Task|Objective|User request|Request):/i)
    return taskMarker !== -1 ? text.slice(taskMarker).trim() : ''
  }
  return text.replace(DELEGATED_TASK_HEADING_RE, '').trim()
}
