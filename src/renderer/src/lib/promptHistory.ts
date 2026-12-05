import {
  reverseChatTranscriptItems,
  type ChatTranscriptSource
} from '../features/chat/lib/chatTranscriptSource'

const PROMPT_HISTORY_LIMIT = 100

export type PromptHistoryDirection = 'previous' | 'next'

export function promptHistoryFromMessages(messages: ChatTranscriptSource): string[] {
  const recent: string[] = []
  for (const message of reverseChatTranscriptItems(messages)) {
    if (message.role !== 'user') continue
    const content = message.content.trim()
    if (content) recent.push(content)
    if (recent.length >= PROMPT_HISTORY_LIMIT) break
  }
  return recent.reverse()
}

export function nextPromptHistoryCursor(
  historyLength: number,
  cursor: number | null,
  direction: PromptHistoryDirection
): number | null {
  if (historyLength <= 0) return null
  if (direction === 'previous') {
    return cursor === null ? historyLength - 1 : Math.max(0, cursor - 1)
  }
  if (cursor === null) return null
  return cursor >= historyLength - 1 ? null : cursor + 1
}

export function canNavigatePromptHistory(
  input: string,
  cursor: number | null,
  direction: PromptHistoryDirection
): boolean {
  if (cursor !== null) return true
  if (input.trim().length > 0) return false
  return direction === 'previous'
}
