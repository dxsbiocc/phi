import {
  MAX_DELIVERABLE_CANDIDATES,
  MAX_DELIVERABLE_PATH_BYTES
} from '../../../shared/presentedFileTypes'
import { isRecord } from '../../../shared/guards'

const PREFIX = '<!-- phi:deliverables '
const SUFFIX = ' -->'
const MAX_DECLARATION_CHARS = 128 * 1024
const MAX_REPLY_CHARS = 256 * 1024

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
  const tail = text.slice(-MAX_DECLARATION_CHARS).trimEnd()
  if (!tail.endsWith(SUFFIX)) return []
  const lineStart = tail.lastIndexOf('\n') + 1
  const line = tail.slice(lineStart)
  if (!line.startsWith(PREFIX) || text.length > MAX_REPLY_CHARS) return []
  const offset = Math.max(0, text.length - MAX_DECLARATION_CHARS) + lineStart
  // A declaration must be its own Markdown block, not a quoted or inline example.
  const preceding = text.slice(0, offset)
  if (preceding && (!/\r?\n[ \t]*\r?\n$/.test(preceding) || !outsideCodeFence(preceding))) {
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

/** Only a normally terminated assistant reply without tool calls can declare final results. */
export function finalDeliverablePathsFromMessage(message: unknown): string[] {
  if (!isRecord(message) || message.role !== 'assistant' || message.stopReason !== 'stop') return []
  const content = message.content
  if (typeof content === 'string') return parseFinalDeliverablePaths(content)
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  let length = 0
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part.type === 'toolCall') return []
    if (part.type === 'text' && typeof part.text === 'string') {
      length += part.text.length
      if (length > MAX_REPLY_CHARS) return []
      texts.push(part.text)
    }
  }
  // Avoid joining/copying the entire reply unless its final text looks like a declaration.
  if (!texts.at(-1)?.slice(-MAX_DECLARATION_CHARS).trimEnd().endsWith(SUFFIX)) return []
  return parseFinalDeliverablePaths(texts.join(''))
}
