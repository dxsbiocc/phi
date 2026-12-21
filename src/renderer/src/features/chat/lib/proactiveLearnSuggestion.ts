import { expandLearnSlashCommand } from '../../../../../shared/learnSlashCommand'
import type { ChatItem, ToolCallItem } from '../../../types'
import { reverseChatTranscriptItems, type ChatTranscriptSource } from './chatTranscriptSource'

export interface ProactiveLearnSuggestion {
  /** Stable identifier for the completed turn so dismissal persists for this turn. */
  readonly turnKey: string
  /** Number of tool failures resolved within the latest turn. */
  readonly failedToolCount: number
  /** Suggested `/learn` command to prefill in the composer (never auto-sent). */
  readonly prompt: string
}

const ALREADY_LEARNING_TOOLS = new Set(['learn', 'capability_validate'])
const VERIFICATION_OR_MUTATION_TOOLS = new Set([
  'bash',
  'powershell',
  'write',
  'edit',
  'wrapper_run',
  'skill_run',
  'env_build',
  'env_request'
])
const READ_ONLY_PREFIXED_TOOLS = new Set([
  'wrapper_search',
  'wrapper_inspect',
  'wrapper_status',
  'wrapper_wait',
  'notebook_list',
  'notebook_read'
])
const DOLLAR_LEARN_RE = /(?:^|\n)\s*\$learn\b/i

function isVerificationOrMutationTool(toolName: string): boolean {
  if (READ_ONLY_PREFIXED_TOOLS.has(toolName)) return false
  if (VERIFICATION_OR_MUTATION_TOOLS.has(toolName)) return true
  return toolName.startsWith('notebook_') || toolName.startsWith('wrapper_')
}

function isLearnIntent(userContent: string): boolean {
  return expandLearnSlashCommand(userContent).matched || DOLLAR_LEARN_RE.test(userContent)
}

interface LatestTurnSlice {
  readonly userId: string
  readonly userContent: string
  readonly turnItems: readonly ChatItem[]
}

function extractLatestTurn(messages: ChatTranscriptSource): LatestTurnSlice | null {
  const reversedTurn: ChatItem[] = []
  for (const item of reverseChatTranscriptItems(messages)) {
    if (item.role === 'user') {
      reversedTurn.reverse()
      return { userId: item.id, userContent: item.content, turnItems: reversedTurn }
    }
    reversedTurn.push(item)
  }
  return null
}

function collectCompletedTurnParts(
  turnItems: readonly ChatItem[]
): { lastAssistantId: string; tools: ToolCallItem[] } | null {
  let lastAssistantId: string | null = null
  const tools: ToolCallItem[] = []

  for (const item of turnItems) {
    if (item.role === 'assistant' && item.content.trim().length > 0) {
      lastAssistantId = item.id
    } else if (item.role === 'tool') {
      tools.push(item)
    } else if (item.role === 'run' && (item.event === 'failed' || item.event === 'interrupted')) {
      return null
    }
  }

  return lastAssistantId ? { lastAssistantId, tools } : null
}

function countRecoveredFailures(tools: readonly ToolCallItem[]): number {
  if (tools.length < 2) return 0
  if (tools.some((tool) => ALREADY_LEARNING_TOOLS.has(tool.toolName))) return 0
  if (tools[tools.length - 1]?.status !== 'done') return 0

  const firstFailureIndex = tools.findIndex((tool) => tool.status === 'error')
  if (firstFailureIndex === -1) return 0

  const failedToolCount = tools.filter((tool) => tool.status === 'error').length
  const succeededAfterFailure = tools
    .slice(firstFailureIndex + 1)
    .filter((tool) => tool.status === 'done')

  const hasVerifiedRecovery = succeededAfterFailure.some((tool) =>
    isVerificationOrMutationTool(tool.toolName)
  )
  if (!hasVerifiedRecovery) return 0
  if (failedToolCount < 2 && succeededAfterFailure.length < 2) return 0

  return failedToolCount
}

/**
 * Detect whether the latest completed turn contains a high-signal
 * "failure -> verified recovery" trajectory worth distilling via `/learn`.
 *
 * Strictly suppresses noise:
 * - Never triggers if the user already invoked `/learn` or `$learn`.
 * - Never triggers if the turn already called `learn` or `capability_validate`.
 * - Never triggers without a completed assistant message or when the run failed/stopped.
 * - Requires at least one failed tool followed by verified execution/mutation recovery.
 */
export function detectProactiveLearnSuggestion(
  messages: ChatTranscriptSource
): ProactiveLearnSuggestion | null {
  const latestTurn = extractLatestTurn(messages)
  if (!latestTurn || latestTurn.turnItems.length === 0) return null
  if (isLearnIntent(latestTurn.userContent)) return null

  const parts = collectCompletedTurnParts(latestTurn.turnItems)
  if (!parts) return null

  const failedToolCount = countRecoveredFailures(parts.tools)
  if (failedToolCount === 0) return null

  return {
    turnKey: `${latestTurn.userId}:${parts.lastAssistantId}`,
    failedToolCount,
    prompt: '/learn'
  }
}
