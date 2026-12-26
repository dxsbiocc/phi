import type { ContextUsageSnapshot } from '../../../../../shared/contextUsageTypes'
import type { ChatItem, ToolCallItem } from '../../../types'
import type { ChatTranscriptSource } from './chatTranscriptSource'
import { reverseChatTranscriptItems } from './chatTranscriptSource'
import {
  DEFAULT_PROACTIVE_LEARN_MAX_AGE_MS,
  detectProactiveLearnSuggestion,
  isSystemNoticeAssistantMessage,
  persistDismissedLearnTurnKey,
  readDismissedLearnTurnKeys,
  type DetectProactiveLearnOptions,
  type ProactiveLearnSuggestion
} from './proactiveLearnSuggestion'

export const HIGH_CONTEXT_USAGE_THRESHOLD_PERCENT = 80

const CAPABILITY_EDIT_TOOLS = new Set(['write', 'edit'])
const CAPABILITY_FILE_PATH_RE = /(?:^|[/\\])\.phi[/\\](?:skills|agents)[/\\][^\s"'`]+/i
const ENV_RECOVERY_TOOLS = new Set([
  'bash',
  'powershell',
  'env_build',
  'env_request',
  'wrapper_run',
  'skill_run'
])
const ENV_FAILURE_PATTERN =
  /\b(?:ModuleNotFoundError|No module named|ImportError|there is no package called|command not found|PackagesNotFoundError|Could not find a version that satisfies|Rscript: not found|conda: not found)\b/i

export type ComposerSuggestion =
  | {
      readonly kind: 'proactive_learn'
      readonly id: string
      readonly suggestion: ProactiveLearnSuggestion
    }
  | {
      readonly kind: 'high_context_usage'
      readonly id: string
      readonly percent: number
      readonly tokens: number
      readonly contextWindow: number
    }
  | {
      readonly kind: 'unvalidated_capability_edit'
      readonly id: string
      readonly editedCount: number
    }
  | {
      readonly kind: 'environment_failure'
      readonly id: string
      readonly failedCount: number
    }

interface LatestTurnSummary {
  readonly turnKey: string
  readonly tools: readonly ToolCallItem[]
  readonly completedAtMs: number | null
  readonly interrupted: boolean
}

function parseTimestampMs(raw: string | undefined): number | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function maxTimestampMs(current: number | null, raw: string | undefined): number | null {
  const ms = parseTimestampMs(raw)
  if (ms === null) return current
  return current === null || ms > current ? ms : current
}

function collectLatestTurnItems(
  messages: ChatTranscriptSource
): { userId: string; items: ChatItem[] } | null {
  const reversed: ChatItem[] = []
  for (const item of reverseChatTranscriptItems(messages)) {
    if (item.role === 'user') {
      if (reversed.length === 0) return null
      reversed.reverse()
      return { userId: item.id, items: reversed }
    }
    reversed.push(item)
  }
  return null
}

function extractLatestTurnSummary(messages: ChatTranscriptSource): LatestTurnSummary | null {
  const slice = collectLatestTurnItems(messages)
  if (!slice) return null

  let lastAssistantId: string | null = null
  let completedAtMs: number | null = null
  let interrupted = false
  const tools: ToolCallItem[] = []

  for (const item of slice.items) {
    if (
      item.role === 'assistant' &&
      !isSystemNoticeAssistantMessage(item) &&
      item.content.trim().length > 0
    ) {
      lastAssistantId = item.id
      completedAtMs = maxTimestampMs(completedAtMs, item.completedAt ?? item.createdAt)
    } else if (item.role === 'tool') {
      tools.push(item)
      completedAtMs = maxTimestampMs(completedAtMs, item.completedAt ?? item.createdAt)
    } else if (item.role === 'run') {
      if (item.event === 'interrupted') interrupted = true
      else if (item.event === 'completed') interrupted = false
      completedAtMs = maxTimestampMs(completedAtMs, item.createdAt)
    }
  }

  const lastToolId = tools[tools.length - 1]?.id ?? 'end'
  return {
    turnKey: `${slice.userId}:${lastAssistantId ?? lastToolId}`,
    tools,
    completedAtMs,
    interrupted
  }
}

function isWithinRecencyWindow(
  completedAtMs: number | null,
  options?: DetectProactiveLearnOptions
): boolean {
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_PROACTIVE_LEARN_MAX_AGE_MS
  if (completedAtMs === null || !Number.isFinite(maxAgeMs)) return true
  const nowMs = options?.nowMs ?? Date.now()
  return nowMs - completedAtMs <= maxAgeMs
}

const TARGET_PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetPath'] as const

function extractPathFromArgsObject(record: Record<string, unknown>): string | null {
  for (const key of TARGET_PATH_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return null
}

function parseArgsJsonPath(raw: string): string | null {
  // Fast pre-filter: skip JSON.parse for >99% of write/edit calls that do not touch `.phi/`.
  if (!raw.includes('.phi')) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return extractPathFromArgsObject(parsed as Record<string, unknown>)
  } catch {
    return null
  }
}

function extractToolTargetPath(tool: ToolCallItem): string | null {
  if (tool.argsJson) {
    const fromJson = parseArgsJsonPath(tool.argsJson)
    if (fromJson) return fromJson
  }
  return tool.argsPreview && tool.argsPreview.includes('.phi') ? tool.argsPreview : null
}

function isCapabilityFileEdit(tool: ToolCallItem): boolean {
  if (tool.status !== 'done' || !CAPABILITY_EDIT_TOOLS.has(tool.toolName)) return false
  const targetPath = extractToolTargetPath(tool)
  return targetPath !== null && CAPABILITY_FILE_PATH_RE.test(targetPath)
}

function isEnvironmentFailureTool(tool: ToolCallItem): boolean {
  if (tool.status !== 'error' || !tool.output) return false
  return ENV_FAILURE_PATTERN.test(tool.output)
}

function detectCapabilityEditSuggestion(turn: LatestTurnSummary): ComposerSuggestion | null {
  let lastValidatedIndex = -1
  for (let i = 0; i < turn.tools.length; i += 1) {
    const tool = turn.tools[i]
    if (tool?.toolName === 'capability_validate' && tool.status === 'done') {
      lastValidatedIndex = i
    }
  }
  let editedCount = 0
  for (let i = lastValidatedIndex + 1; i < turn.tools.length; i += 1) {
    const tool = turn.tools[i]
    if (tool && isCapabilityFileEdit(tool)) editedCount += 1
  }
  if (editedCount === 0) return null
  return {
    kind: 'unvalidated_capability_edit',
    id: `cap-validate:${turn.turnKey}`,
    editedCount
  }
}

function detectEnvironmentFailureSuggestion(
  turn: LatestTurnSummary,
  hasLearnSuggestion: boolean
): ComposerSuggestion | null {
  if (hasLearnSuggestion) return null
  let lastEnvErrorIndex = -1
  let failedCount = 0
  for (let i = 0; i < turn.tools.length; i += 1) {
    const tool = turn.tools[i]
    if (tool && isEnvironmentFailureTool(tool)) {
      lastEnvErrorIndex = i
      failedCount += 1
    }
  }
  if (failedCount === 0) return null

  for (let i = lastEnvErrorIndex + 1; i < turn.tools.length; i += 1) {
    const tool = turn.tools[i]
    if (tool && tool.status === 'done' && ENV_RECOVERY_TOOLS.has(tool.toolName)) {
      return null
    }
  }

  return {
    kind: 'environment_failure',
    id: `env-diag:${turn.turnKey}`,
    failedCount
  }
}

function detectHighContextSuggestion(
  contextUsage: ContextUsageSnapshot | null | undefined,
  contextCompacting: boolean,
  turn: LatestTurnSummary | null,
  freshTurn: boolean
): ComposerSuggestion | null {
  if (contextCompacting || !contextUsage) return null
  if (!Number.isFinite(contextUsage.percent)) return null
  if (contextUsage.percent < HIGH_CONTEXT_USAGE_THRESHOLD_PERCENT) return null
  if (turn && !freshTurn) return null
  const percent = Math.round(contextUsage.percent)
  const bucket = Math.floor(percent / 5) * 5
  const anchor = turn?.turnKey ?? `pct-${bucket}`
  return {
    kind: 'high_context_usage',
    id: `ctx-high:${anchor}`,
    percent,
    tokens: contextUsage.tokens,
    contextWindow: contextUsage.contextWindow
  }
}

export function detectComposerSuggestions(args: {
  messages: ChatTranscriptSource
  contextUsage?: ContextUsageSnapshot | null
  contextCompacting?: boolean
  options?: DetectProactiveLearnOptions
}): ComposerSuggestion[] {
  const results: ComposerSuggestion[] = []
  const { messages, contextUsage, contextCompacting = false, options } = args

  const learnSuggestion = detectProactiveLearnSuggestion(messages, options)
  if (learnSuggestion) {
    results.push({
      kind: 'proactive_learn',
      id: `learn:${learnSuggestion.turnKey}`,
      suggestion: learnSuggestion
    })
  }

  const turn = extractLatestTurnSummary(messages)
  const freshTurn = turn ? isWithinRecencyWindow(turn.completedAtMs, options) : false

  if (turn && freshTurn && !turn.interrupted) {
    const capSuggestion = detectCapabilityEditSuggestion(turn)
    if (capSuggestion) results.push(capSuggestion)

    const envSuggestion = detectEnvironmentFailureSuggestion(turn, Boolean(learnSuggestion))
    if (envSuggestion) results.push(envSuggestion)
  }

  const highContext = detectHighContextSuggestion(contextUsage, contextCompacting, turn, freshTurn)
  if (highContext) results.push(highContext)

  return results
}

export const readDismissedComposerNotificationKeys = readDismissedLearnTurnKeys
export const persistDismissedComposerNotificationKey = persistDismissedLearnTurnKey
