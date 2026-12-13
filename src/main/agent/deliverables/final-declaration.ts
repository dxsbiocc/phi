import {
  MAX_DELIVERABLE_CANDIDATES,
  MAX_DELIVERABLE_PATH_BYTES
} from '../../../shared/presentedFileTypes'
import { isRecord } from '../../../shared/guards'

const PREFIX = '<!-- phi:deliverables '
const SUFFIX = ' -->'
const MAX_DECLARATION_CHARS = 128 * 1024
const MAX_REPLY_CHARS = 256 * 1024
const TRAILING_NEXT_ACTION_RE =
  /(?:\r?\n[ \t]*)*(?:<phi_next_action>[\s\S]*?<\/phi_next_action>|(?:\*{1,2})?(?:推荐下一步|建议下一步|Suggested next step|Next step)(?:\*{1,2})?[ \t]*[:：][^\r\n]*)[ \t]*$/iu

function stripTrailingNextAction(text: string): string {
  let current = text.trimEnd()
  for (let i = 0; i < 2; i++) {
    const next = current.replace(TRAILING_NEXT_ACTION_RE, '').trimEnd()
    if (next === current) break
    current = next
  }
  return current
}

/** Ignore examples embedded in Markdown code fences, including an unfinished fence. */
function outsideCodeFence(text: string): boolean {
  let fence = ''
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const [, run, info] = match
    if (!fence) {
      if (run[0] !== '`' || !info.includes('`')) fence = run
    } else if (run[0] === fence[0] && run.length >= fence.length && !info.trim()) {
      fence = ''
    }
  }
  return !fence
}

/** A single, explicit trailing Markdown comment is a delivery declaration, not a path guess. */
export function parseFinalDeliverablePaths(text: string): string[] {
  const tail = stripTrailingNextAction(text.slice(-MAX_DECLARATION_CHARS))
  if (!tail.endsWith(SUFFIX)) return []
  const lineStart = tail.lastIndexOf('\n') + 1
  const line = tail.slice(lineStart)
  if (!line.startsWith(PREFIX) || text.length > MAX_REPLY_CHARS) return []
  const offset = Math.max(0, text.length - MAX_DECLARATION_CHARS) + lineStart
  // A declaration must sit on its own line outside code fences, not inline or quoted.
  const preceding = text.slice(0, offset)
  if (preceding && (!/\r?\n$/.test(preceding) || !outsideCodeFence(preceding))) {
    return []
  }

  const payload = line.slice(PREFIX.length, -SUFFIX.length)
  if (payload.includes('-->')) return []
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    return []
  }
  if (!Array.isArray(value) || value.length > MAX_DELIVERABLE_CANDIDATES) return []
  const paths = value.filter(
    (item): item is string =>
      typeof item === 'string' &&
      item.trim().length > 0 &&
      Buffer.byteLength(item) <= MAX_DELIVERABLE_PATH_BYTES
  )
  return [...new Set(paths)]
}

function lastToolCallIndex(parts: readonly unknown[]): number {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]
    if (isRecord(part) && part.type === 'toolCall') return index
  }
  return -1
}

function collectClosingTextParts(parts: readonly unknown[]): string[] | null {
  const start = lastToolCallIndex(parts) + 1
  const texts: string[] = []
  let length = 0
  for (let index = start; index < parts.length; index += 1) {
    const part = parts[index]
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') continue
    length += part.text.length
    if (length > MAX_REPLY_CHARS) return null
    texts.push(part.text)
  }
  return texts
}

/**
 * Extracts the closing assistant prose from a normally terminated (`stopReason === 'stop'`)
 * assistant message. On providers that interleave mid-stream resolved `toolCall` blocks in a
 * single assistant message (e.g. `cursor-agent`), only text blocks after the final `toolCall`
 * belong to the closing reply; messages ending in a `toolCall` have no closing reply.
 */
export function closingAssistantTextFromMessage(
  message: unknown,
  fallbackExtract?: (message: unknown) => string
): string {
  if (!isRecord(message) || message.role !== 'assistant' || message.stopReason !== 'stop') return ''
  const content = message.content
  if (typeof content === 'string') return content.length <= MAX_REPLY_CHARS ? content : ''
  if (Array.isArray(content)) {
    const texts = collectClosingTextParts(content)
    return texts ? texts.join('') : ''
  }
  const fallback = fallbackExtract ? fallbackExtract(message) : ''
  return fallback.length <= MAX_REPLY_CHARS ? fallback : ''
}

/** Only a normally terminated assistant reply's closing text can declare final results. */
export function finalDeliverablePathsFromMessage(message: unknown): string[] {
  if (!isRecord(message) || message.role !== 'assistant' || message.stopReason !== 'stop') return []
  const content = message.content
  if (typeof content === 'string') return parseFinalDeliverablePaths(content)
  if (!Array.isArray(content)) return []
  const texts = collectClosingTextParts(content)
  // Avoid joining/copying the entire reply unless its final text looks like a declaration.
  const lastText = texts?.at(-1)
  if (
    !texts ||
    !lastText ||
    !stripTrailingNextAction(lastText.slice(-MAX_DECLARATION_CHARS)).endsWith(SUFFIX)
  )
    return []
  return parseFinalDeliverablePaths(texts.join(''))
}
