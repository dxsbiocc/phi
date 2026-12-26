import {
  reverseChatTranscriptItems,
  type ChatTranscriptSource
} from '../features/chat/lib/chatTranscriptSource'

function cleanSuggestedActionLine(line: string): string {
  return line
    .trim()
    .replace(/^>\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/^(?:\d+[).]|[（(]\d+[)）])\s*/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim()
}

const SUGGESTED_ACTION_LABEL_PATTERN =
  '(?:推荐(?:的)?下一步(?:操作)?|下一步(?:操作|行动)?|建议(?:下一步)?|Recommended next steps?|Next steps?)'

const INLINE_SUGGESTED_ACTION_RE = new RegExp(
  `${SUGGESTED_ACTION_LABEL_PATTERN}(?:\\s*[,，][^:：]*)?(?:\\*\\*)?\\s*[:：](?:\\*\\*)?\\s*(.+)$`,
  'i'
)

const STANDALONE_INLINE_SUGGESTED_ACTION_RE = new RegExp(
  `^(?:>\\s*)?(?:[-*+]\\s+)?(?:#+\\s*)?(?:\\*\\*)?${SUGGESTED_ACTION_LABEL_PATTERN}(?:\\s*[,，][^:：]*)?(?:\\*\\*)?\\s*[:：](?:\\*\\*)?\\s*(.+)$`,
  'i'
)

const SUGGESTED_ACTION_HEADING_RE = new RegExp(
  `^(?:#+\\s*)?(?:\\*\\*)?${SUGGESTED_ACTION_LABEL_PATTERN}(?:\\*\\*)?\\s*[:：]?(?:\\*\\*)?\\s*$`,
  'i'
)

const QUICK_SUGGESTED_ACTION_HINT_RE = /下一步|建议|next\s+steps?/i

function inlineSuggestedActionText(line: string): string | null {
  const match = line.match(INLINE_SUGGESTED_ACTION_RE)
  if (!match) return null
  return cleanSuggestedActionLine(match[1] ?? '')
}

function isSuggestedActionHeading(line: string): boolean {
  return SUGGESTED_ACTION_HEADING_RE.test(line.trim())
}

function isUsableSuggestedAction(value: string): boolean {
  return value.length >= 2 && value.length <= 140 && !/^```/.test(value)
}

function suggestedNextActionFromText(content: string): string | null {
  if (!content || !QUICK_SUGGESTED_ACTION_HINT_RE.test(content)) return null
  const lines = content.split(/\r?\n/)

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const inline = inlineSuggestedActionText(lines[index])
    if (inline && isUsableSuggestedAction(inline)) return inline
  }

  const headingIndex = lines.findLastIndex(isSuggestedActionHeading)
  if (headingIndex >= 0) {
    for (const line of lines.slice(headingIndex + 1)) {
      const action = cleanSuggestedActionLine(line)
      if (!action) continue
      if (isSuggestedActionHeading(action)) break
      if (isUsableSuggestedAction(action)) return action
    }
  }

  return null
}

function stripTrailingSuggestedActionSection(
  lines: readonly string[],
  lastNonEmptyIndex: number
): string | null {
  const headingIndex = lines.findLastIndex(isSuggestedActionHeading)
  if (headingIndex <= 0) return null
  let hasUsableAction = false
  for (const rawLine of lines.slice(headingIndex + 1, lastNonEmptyIndex + 1)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^#+\s+/.test(trimmed) || /^```/.test(trimmed)) return null
    const action = cleanSuggestedActionLine(trimmed)
    if (action && isUsableSuggestedAction(action)) hasUsableAction = true
  }
  if (!hasUsableAction) return null
  const stripped = lines.slice(0, headingIndex).join('\n').trimEnd()
  return stripped.length > 0 ? stripped : null
}

const DELIVERABLES_COMMENT_LINE_RE = /^<!--\s*phi:deliverables\b[\s\S]*?-->$/

/**
 * Removes a trailing suggested-next-action line or section from final assistant replies
 * because the same suggestion is already surfaced in the chat composer placeholder.
 * Ignores any trailing `<!-- phi:deliverables [...] -->` HTML comment so both markers coexist.
 */
export function stripSuggestedNextActionFromText(content: string): string {
  if (!content || !QUICK_SUGGESTED_ACTION_HINT_RE.test(content)) return content
  const lines = content.split(/\r?\n/)
  let lastVisibleIndex = lines.length - 1
  while (
    lastVisibleIndex >= 0 &&
    (!lines[lastVisibleIndex].trim() ||
      DELIVERABLES_COMMENT_LINE_RE.test(lines[lastVisibleIndex].trim()))
  ) {
    lastVisibleIndex -= 1
  }
  if (lastVisibleIndex < 0) return content

  const trailingSuffix = lines
    .slice(lastVisibleIndex + 1)
    .join('\n')
    .trim()
  const reattachSuffix = (stripped: string): string =>
    trailingSuffix ? `${stripped}\n\n${trailingSuffix}` : stripped

  const trailingLine = lines[lastVisibleIndex].trim()
  if (STANDALONE_INLINE_SUGGESTED_ACTION_RE.test(trailingLine)) {
    const inline = inlineSuggestedActionText(trailingLine)
    if (inline && isUsableSuggestedAction(inline)) {
      const stripped = lines.slice(0, lastVisibleIndex).join('\n').trimEnd()
      if (stripped.length > 0) return reattachSuffix(stripped)
    }
  }

  const sectionStripped = stripTrailingSuggestedActionSection(lines, lastVisibleIndex)
  return sectionStripped ? reattachSuffix(sectionStripped) : content
}

export function suggestedNextActionPlaceholderFromMessages(
  messages: ChatTranscriptSource
): string | null {
  for (const item of reverseChatTranscriptItems(messages)) {
    if (item.role !== 'assistant') continue
    const action = suggestedNextActionFromText(item.content)
    if (action) return action
    return null
  }
  return null
}

type SuggestionKeyEvent = {
  key: string
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
  ctrlKey: boolean
  isComposing: boolean
}

/**
 * The suggested next action is shown as the input's placeholder, which the browser
 * neither selects nor copies. Tab or ArrowRight on an empty input turns it into
 * real, editable text; returns that text, or null when the key should keep its
 * normal behaviour.
 */
export function suggestedNextActionToAccept(
  event: SuggestionKeyEvent,
  input: string,
  suggestion: string | null
): string | null {
  if (!suggestion || input !== '') return null
  if ((event.key !== 'Tab' && event.key !== 'ArrowRight') || event.isComposing) return null
  if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return null
  return suggestion
}
