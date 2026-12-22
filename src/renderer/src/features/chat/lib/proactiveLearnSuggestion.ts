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
  /** Epoch milliseconds when the turn finished, if timestamps were recorded. */
  readonly completedAtMs?: number
}

export interface DetectProactiveLearnOptions {
  /** Current time in ms; defaults to Date.now(). */
  readonly nowMs?: number
  /**
   * Maximum age (in ms) for a timestamped completed turn to surface the suggestion.
   * Prevents old historical sessions from re-surfacing the prompt when revisited.
   * Defaults to 30 minutes.
   */
  readonly maxAgeMs?: number
}

export const DEFAULT_PROACTIVE_LEARN_MAX_AGE_MS = 30 * 60 * 1000
export const PROACTIVE_LEARN_DISMISSED_STORAGE_KEY = 'phi.chat.dismissedLearnTurns.v1'
const MAX_PERSISTED_DISMISSED_KEYS = 200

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

function parseTimestampMs(raw: string | undefined): number | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

export function isSystemNoticeAssistantMessage(item: ChatItem): boolean {
  if (item.role !== 'assistant') return false
  return Boolean(
    item.backgroundJobNotice ||
    item.noticeKind ||
    item.shellJob ||
    item.contextCompaction ||
    item.approval
  )
}

function collectCompletedTurnParts(
  turnItems: readonly ChatItem[]
): { lastAssistantId: string; tools: ToolCallItem[]; completedAtMs: number | null } | null {
  let lastAssistantId: string | null = null
  let completedAtMs: number | null = null
  const tools: ToolCallItem[] = []

  const recordTime = (raw: string | undefined): void => {
    const ms = parseTimestampMs(raw)
    if (ms !== null && (completedAtMs === null || ms > completedAtMs)) {
      completedAtMs = ms
    }
  }

  for (const item of turnItems) {
    if (
      item.role === 'assistant' &&
      !isSystemNoticeAssistantMessage(item) &&
      item.content.trim().length > 0
    ) {
      lastAssistantId = item.id
      recordTime(item.completedAt ?? item.createdAt)
    } else if (item.role === 'tool') {
      tools.push(item)
      recordTime(item.completedAt ?? item.createdAt)
    } else if (item.role === 'run') {
      if (item.event === 'failed' || item.event === 'interrupted') {
        return null
      }
      if (item.event === 'completed') {
        recordTime(item.createdAt)
      }
    }
  }

  return lastAssistantId ? { lastAssistantId, tools, completedAtMs } : null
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
  messages: ChatTranscriptSource,
  options?: DetectProactiveLearnOptions
): ProactiveLearnSuggestion | null {
  const latestTurn = extractLatestTurn(messages)
  if (!latestTurn || latestTurn.turnItems.length === 0) return null
  if (isLearnIntent(latestTurn.userContent)) return null

  const parts = collectCompletedTurnParts(latestTurn.turnItems)
  if (!parts) return null

  const failedToolCount = countRecoveredFailures(parts.tools)
  if (failedToolCount === 0) return null

  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_PROACTIVE_LEARN_MAX_AGE_MS
  if (parts.completedAtMs !== null && Number.isFinite(maxAgeMs)) {
    const nowMs = options?.nowMs ?? Date.now()
    if (nowMs - parts.completedAtMs > maxAgeMs) {
      return null
    }
  }

  return {
    turnKey: `${latestTurn.userId}:${parts.lastAssistantId}`,
    failedToolCount,
    prompt: '/learn',
    ...(parts.completedAtMs !== null ? { completedAtMs: parts.completedAtMs } : {})
  }
}

function defaultStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function readDismissedLearnTurnKeys(
  storage: Storage | null = defaultStorage()
): Set<string> {
  if (!storage) return new Set()
  try {
    const raw = storage.getItem(PROACTIVE_LEARN_DISMISSED_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(
      parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    )
  } catch {
    return new Set()
  }
}

export function persistDismissedLearnTurnKey(
  turnKey: string,
  storage: Storage | null = defaultStorage()
): Set<string> {
  const keys = readDismissedLearnTurnKeys(storage)
  if (!turnKey) return keys
  keys.delete(turnKey)
  keys.add(turnKey)
  const bounded = Array.from(keys).slice(-MAX_PERSISTED_DISMISSED_KEYS)
  const nextSet = new Set(bounded)
  if (storage) {
    try {
      storage.setItem(PROACTIVE_LEARN_DISMISSED_STORAGE_KEY, JSON.stringify(bounded))
    } catch {
      // Ignore storage quota or private mode failures.
    }
  }
  return nextSet
}
