import { navigationCopy } from './navigationCopy'
import type { ChatItem, ChatMessage, SessionSummary } from '../types'
import { messageContentTitleText } from '../../../shared/sessionTitle'
import { transcriptStructureKey } from '../features/chat/lib/agentEventContentRevision'
import {
  chatTranscriptItems,
  type ChatTranscriptSource
} from '../features/chat/lib/chatTranscriptSource'

const MAX_SESSION_TITLE_CHARS = 60

export function truncateSessionTitle(title: string, maxLength = MAX_SESSION_TITLE_CHARS): string {
  const normalized = title.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`
}

export function sessionDisplayTitle(session: SessionSummary): string {
  const title =
    messageContentTitleText(session.name) ||
    messageContentTitleText(session.firstMessage) ||
    navigationCopy.newConversation
  return truncateSessionTitle(title)
}

/**
 * Title for the open conversation tab.
 *
 * Project conversations are not in the no-project session list the shell uses
 * for `session`, so a generated title has to travel with the current session
 * (`sessionName`) or the tab keeps showing the first message.
 */
export function workspaceConversationTitle(input: {
  session: SessionSummary | null
  sessionName?: string | null
  messages?: ChatItem[]
  messageTitle?: string | null
  fallback: string
}): string {
  const explicit =
    messageContentTitleText(input.sessionName) || messageContentTitleText(input.session?.name)
  if (explicit) return truncateSessionTitle(explicit)
  if (input.session) return sessionDisplayTitle(input.session)
  return (
    input.messageTitle ??
    titleFromMessages(input.messages ?? []) ??
    truncateSessionTitle(input.fallback)
  )
}

function isUserChatMessage(message: ChatItem): message is ChatMessage & { role: 'user' } {
  return message.role === 'user'
}

export function titleFromMessages(messages: Iterable<ChatItem>): string | null {
  for (const message of messages) {
    if (!isUserChatMessage(message)) continue
    const title = messageContentTitleText(message.content)
    if (title) return truncateSessionTitle(title)
  }
  return null
}

const sessionTitlesByStructure = new WeakMap<object, string | null>()

/** Text/thinking deltas cannot change a title sourced from the first user message. */
export function sessionTitleFromTranscript(source: ChatTranscriptSource): string | null {
  const structure = transcriptStructureKey(source)
  const cached = sessionTitlesByStructure.get(structure)
  if (cached !== undefined) return cached
  const title = titleFromMessages(chatTranscriptItems(source))
  sessionTitlesByStructure.set(structure, title)
  return title
}
