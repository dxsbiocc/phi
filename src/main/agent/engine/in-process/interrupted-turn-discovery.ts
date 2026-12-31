import { isRecord } from '../../../../shared/guards'

const MAX_INTERRUPTED_USER_PROMPTS = 2
const MAX_INTERRUPTED_PROMPT_CHARS = 2000

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      const trimmed = block.trim()
      if (trimmed) parts.push(trimmed)
      continue
    }
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim()
      if (trimmed) parts.push(trimmed)
    }
  }
  return parts.join('\n').trim()
}

function extractToolCallNames(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const names: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'toolCall' && typeof block.name === 'string') {
      const name = block.name.trim()
      if (name && !names.includes(name)) names.push(name)
    }
  }
  return names
}

function unwrapBranchMessage(entry: unknown): Record<string, unknown> | undefined {
  if (!isRecord(entry)) return undefined
  if (entry.type === 'message' && isRecord(entry.message)) return entry.message
  if (typeof entry.role === 'string') return entry
  return undefined
}

function collectInterruptedTail(
  messages: readonly Record<string, unknown>[],
  end: number
): { unansweredUsers: string[]; interruptedTools: string[] } {
  const unansweredUsers: string[] = []
  const interruptedTools: string[] = []
  for (let i = end; i >= 0; i -= 1) {
    const msg = messages[i]!
    if (msg.role === 'assistant') {
      if (msg.stopReason === 'stop') break
      for (const name of extractToolCallNames(msg.content)) {
        if (!interruptedTools.includes(name)) interruptedTools.push(name)
      }
      continue
    }
    if (msg.role !== 'user' || unansweredUsers.length >= MAX_INTERRUPTED_USER_PROMPTS) continue
    const text = extractTextFromMessageContent(msg.content)
    if (text) unansweredUsers.push(text)
  }
  unansweredUsers.reverse()
  interruptedTools.reverse()
  return { unansweredUsers, interruptedTools }
}

/**
 * State-machine continuation for capability discovery after an interrupted turn.
 *
 * Walks backward from the tail of the session branch until the last completed
 * assistant turn (`stopReason === 'stop'`). If one or more user messages sit
 * after the last completed assistant turn (e.g. app restart, stream error, or
 * user abort mid-run), returns a bounded discovery query combining those
 * unanswered user prompts (and any interrupted tool/subagent call names) with
 * `currentPrompt`. Returns `undefined` when the immediately preceding turn
 * completed normally.
 */
export function extractInterruptedTurnDiscoveryPrompt(
  branch: readonly unknown[] | undefined,
  currentPrompt: string
): string | undefined {
  if (!Array.isArray(branch) || branch.length === 0) return undefined
  const messages = branch
    .map(unwrapBranchMessage)
    .filter((msg): msg is Record<string, unknown> => msg !== undefined)
  if (messages.length === 0) return undefined

  const normalizedCurrent = currentPrompt.trim()
  const last = messages[messages.length - 1]
  const skipTrailingCurrent =
    last?.role === 'user' && extractTextFromMessageContent(last.content) === normalizedCurrent
  const end = skipTrailingCurrent ? messages.length - 2 : messages.length - 1
  if (end < 0) return undefined

  const { unansweredUsers, interruptedTools } = collectInterruptedTail(messages, end)
  if (unansweredUsers.length === 0) return undefined

  const segments = [
    ...unansweredUsers,
    ...(interruptedTools.length > 0 ? [interruptedTools.join(' ')] : []),
    ...(normalizedCurrent ? [normalizedCurrent] : [])
  ]
  const combined = segments.join('\n').trim()
  if (!combined) return undefined
  return combined.length > MAX_INTERRUPTED_PROMPT_CHARS
    ? combined.slice(0, MAX_INTERRUPTED_PROMPT_CHARS)
    : combined
}
