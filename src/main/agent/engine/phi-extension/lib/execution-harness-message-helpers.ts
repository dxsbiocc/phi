import {
  extractRawThinkingExcerpt,
  extractThinkingLoopExcerpt,
  getThinkingLoopInterruption,
  isThinkingLoopInterruptedMessage,
  isThinkingRecoveryClampApplied
} from './thinking-loop-guard'
import type { BeforeAgentStartPromptKind } from './execution-harness'

export const ACTIVE_TODO_STATE_TAG = '<phi_active_todo_state>'
export const ACTIVE_PLAN_STATE_TAG = '<phi_active_plan_state>'
const MAX_PROMPT_TODO_ITEMS = 10

function collectPhaseTodos(
  phase: unknown,
  lines: string[],
  counts: { open: number; completed: number }
): void {
  if (!phase || typeof phase !== 'object') return
  const record = phase as { name?: unknown; tasks?: unknown }
  const phaseName = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : ''
  const tasks = Array.isArray(record.tasks) ? record.tasks : []
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue
    const item = task as { content?: unknown; status?: unknown }
    const status = typeof item.status === 'string' ? item.status.trim() : ''
    const content = typeof item.content === 'string' ? item.content.trim() : ''
    if (!content) continue
    if (status === 'completed' || status === 'abandoned') {
      counts.completed += 1
      continue
    }
    if (status === 'in_progress' || status === 'pending') {
      counts.open += 1
      if (lines.length < MAX_PROMPT_TODO_ITEMS) {
        lines.push(`- [${status}]${phaseName ? ` (${phaseName})` : ''} ${content}`)
      }
    }
  }
}

export function formatActiveTodoStateBlock(
  phases: unknown,
  promptKind: BeforeAgentStartPromptKind = 'user_prompt'
): string | undefined {
  if (!Array.isArray(phases) || phases.length === 0) return undefined
  const lines: string[] = []
  const counts = { open: 0, completed: 0 }
  for (const phase of phases) {
    collectPhaseTodos(phase, lines, counts)
  }
  if (counts.open === 0) return undefined
  const overflow =
    counts.open > lines.length ? [`- ... and ${counts.open - lines.length} more open item(s)`] : []
  const guidanceLine =
    promptKind === 'background_or_system_wakeup'
      ? 'A background task or system continuation just resumed this work. Reconcile the checklist with `todo` (mark finished items `done` and `start` the current item) alongside your next tool call so progress stays accurate.'
      : 'If the user is continuing or resuming this task, proceed from the open items above and keep the `todo` tool updated (`start` / `done` / `drop`) as progress is made. If the user is asking an unrelated quick question, answer directly without modifying `todo`.'
  return [
    ACTIVE_TODO_STATE_TAG,
    `This session has an active todo checklist (${counts.completed} done, ${counts.open} open):`,
    ...lines,
    ...overflow,
    guidanceLine,
    '</phi_active_todo_state>'
  ].join('\n')
}

export function isContinuityStateBlock(part: string): boolean {
  return part.includes(ACTIVE_TODO_STATE_TAG) || part.includes(ACTIVE_PLAN_STATE_TAG)
}

export function extractMessageText(message: unknown): {
  text: string
  stopReason?: string
  hasToolCalls: boolean
  hasNonTextOutput: boolean
  thinkingLoopInterrupted: boolean
  thinkingLoopHitMaxTokens: boolean
  recoveryClampApplied: boolean
  thinkingLoopExcerpt?: string
  thinkingLoopPreLoopPrefix?: string
} {
  if (!message || typeof message !== 'object') {
    return {
      text: '',
      hasToolCalls: false,
      hasNonTextOutput: false,
      thinkingLoopInterrupted: false,
      thinkingLoopHitMaxTokens: false,
      recoveryClampApplied: false
    }
  }
  const record = message as { role?: unknown; stopReason?: unknown; content?: unknown }
  if (record.role !== 'assistant') {
    return {
      text: '',
      hasToolCalls: false,
      hasNonTextOutput: false,
      thinkingLoopInterrupted: false,
      thinkingLoopHitMaxTokens: false,
      recoveryClampApplied: false
    }
  }
  const parts = Array.isArray(record.content) ? record.content : []
  const texts: string[] = []
  let hasToolCalls = false
  let hasNonTextOutput = false
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    const block = part as { type?: unknown; text?: unknown }
    if (block.type === 'toolCall') hasToolCalls = true
    if (block.type === 'image') hasNonTextOutput = true
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
  }
  const stopReason = typeof record.stopReason === 'string' ? record.stopReason : undefined
  const text = texts.join('\n')
  const thinkingLoopInterrupted = isThinkingLoopInterruptedMessage(message)
  const recoveryClampApplied = isThinkingRecoveryClampApplied(message)
  const isPureThinkingLength =
    (stopReason === 'length' || stopReason === 'max_tokens') &&
    !hasToolCalls &&
    !hasNonTextOutput &&
    text.trim().length === 0
  const thinkingLoopExcerpt = thinkingLoopInterrupted
    ? extractThinkingLoopExcerpt(message)
    : isPureThinkingLength
      ? extractRawThinkingExcerpt(message)
      : undefined
  const interruptionMeta = getThinkingLoopInterruption(message)
  const interruptionReason = interruptionMeta?.detection.reason
  const thinkingLoopPreLoopPrefix = interruptionMeta?.preLoopPrefix
  const thinkingLoopHitMaxTokens =
    isPureThinkingLength ||
    interruptionReason === 'pure_thinking_max_tokens' ||
    Boolean(thinkingLoopExcerpt?.includes('(output token limit reached during reasoning)'))
  return {
    text,
    stopReason,
    hasToolCalls,
    hasNonTextOutput,
    thinkingLoopInterrupted,
    thinkingLoopHitMaxTokens,
    recoveryClampApplied,
    ...(thinkingLoopExcerpt ? { thinkingLoopExcerpt } : {}),
    ...(thinkingLoopPreLoopPrefix ? { thinkingLoopPreLoopPrefix } : {})
  }
}

export function extractResultText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((item) =>
      item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
        ? String((item as { text: string }).text)
        : ''
    )
    .join('\n')
}

export function isMainAgentContext(ctx: unknown): boolean {
  if (!ctx || typeof ctx !== 'object') return true
  const agent = (ctx as { agent?: { kind?: unknown } }).agent
  return agent?.kind === undefined || agent.kind === 'main'
}
