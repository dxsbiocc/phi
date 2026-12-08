import { classifyXdevCall } from './rpc-xdev'

export const CORE_PLANNING_READ_ONLY_TOOLS = [
  'read',
  'glob',
  'grep',
  'find',
  'ls',
  'todo',
  'ask',
  'ask_user_question',
  'web_search',
  'capability_search',
  'find_skills',
  'check_environment',
  'inspect_dataset',
  'resource_search',
  'env_diagnose',
  'propose_plan_steps'
] as const

const READ_ONLY_TOOLS = new Set<string>(CORE_PLANNING_READ_ONLY_TOOLS)
const ACTIVE_PLAN_READ_ONLY_TOOLS = new Set<string>([
  ...CORE_PLANNING_READ_ONLY_TOOLS.filter((name) => name !== 'propose_plan_steps'),
  'retry_plan_step'
])
export const BLOCKED_PLANNING_CUSTOM_TOOLS: ReadonlySet<string> = new Set([
  'agent_wait',
  'agent_steer',
  'agent_stop',
  'capability_install',
  'capability_activate'
])

export interface PlanningCustomToolDescriptor {
  name: string
  approval?: string
  parameters?: unknown
}

export function isBlockedPlanningCustomTool(
  toolName: string,
  agents: readonly { name: string }[] = []
): boolean {
  return (
    BLOCKED_PLANNING_CUSTOM_TOOLS.has(toolName) || agents.some((agent) => agent.name === toolName)
  )
}

export function filterReadOnlyPlanningToolNames(
  customTools: readonly PlanningCustomToolDescriptor[],
  agents: readonly { name: string }[],
  isPureReadOnlySchema: (schema: unknown) => boolean = () => true
): Set<string> {
  return new Set(
    customTools
      .filter(
        (tool) =>
          tool.approval === 'read' &&
          !isBlockedPlanningCustomTool(tool.name, agents) &&
          isPureReadOnlySchema(tool.parameters)
      )
      .map((tool) => tool.name)
  )
}

const STRUCTURED_PLAN_TOOL_REASON =
  '计划评审前只能读取工作区，并调用 propose_plan_steps 提交结构化计划。'
const ACTIVE_PLAN_READ_ONLY_REASON =
  '当前计划正在执行或等待处理，主对话处于只读模式（仅可查询进度、读取文件或讨论方案）。如需修改或执行新任务，请在计划面板操作或先停止计划。'
const PLAN_MODE_CONTEXT_TYPE = 'plan-mode-context'
const PLAN_MODE_REMINDER_MARKER = 'Plan mode turn ended without a required tool call.'
const STRUCTURED_PLAN_REMINDER = `<system-reminder>
Plan review turn ended without a required tool call.

You MUST call \`propose_plan_steps\` now with the complete structured plan, or call \`ask_user_question\` if clarification or hypothesis selection is genuinely required. Never output plain text in this turn.
</system-reminder>`

const OMP_SCOUT_SUBAGENT_PHRASE =
  /parallel `scout` subagents \(default for multi-area exploration\)/g
const OMP_STANDALONE_ASK_TOOL = /`ask`/g
const OMP_BUILDING_TREE_BULLET = /\n?- Order for a building tree:[^\n]*/g
const OMP_DOCS_CHANGELOG_BULLET =
  /\n?- Update affected docs\/changelog\/release notes; delete dead code\.?/g

function promptRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function textParts(message: Record<string, unknown>): string[] {
  if (!Array.isArray(message.content)) return []
  return message.content.flatMap((part) => {
    const block = promptRecord(part)
    return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  })
}

function sanitizePlanReviewText(text: string): string {
  return text
    .replace(OMP_SCOUT_SUBAGENT_PHRASE, 'read-only inspection tools (`read`, `glob`, `grep`)')
    .replace(OMP_STANDALONE_ASK_TOOL, '`ask_user_question`')
    .replace(OMP_BUILDING_TREE_BULLET, '')
    .replace(OMP_DOCS_CHANGELOG_BULLET, '')
}

function rewriteTextMessage<T>(
  message: T,
  record: Record<string, unknown>,
  transform: (text: string) => string
): { value: T; changed: boolean } {
  if (typeof record.content === 'string') {
    const nextText = transform(record.content)
    return nextText === record.content
      ? { value: message, changed: false }
      : { value: { ...record, content: nextText } as T, changed: true }
  }
  if (!Array.isArray(record.content)) return { value: message, changed: false }
  let changed = false
  const content = record.content.map((part) => {
    const block = promptRecord(part)
    if (block?.type !== 'text' || typeof block.text !== 'string') return part
    const nextText = transform(block.text)
    if (nextText === block.text) return part
    changed = true
    return { ...block, text: nextText }
  })
  return changed
    ? { value: { ...record, content } as T, changed: true }
    : { value: message, changed: false }
}

/**
 * Sanitizes OMP's markdown plan-mode context and reminders so `plan` review mode
 * keeps `local://<slug>-plan.md` + `xd://propose` mechanics without foreign
 * `scout` subagents, `ask` tool typos, or software-release changelog dogma.
 */
export function sanitizePlanReviewPromptContext<T>(messages: readonly T[]): T[] | undefined {
  let changed = false
  const next = messages.map((message) => {
    const record = promptRecord(message)
    const isPlanContext = record?.role === 'custom' && record.customType === PLAN_MODE_CONTEXT_TYPE
    const isPlanReminder =
      record?.role === 'developer' &&
      textParts(record).some((text) => text.includes(PLAN_MODE_REMINDER_MARKER))
    if (!record || (!isPlanContext && !isPlanReminder)) return message
    const rewritten = rewriteTextMessage(message, record, sanitizePlanReviewText)
    if (rewritten.changed) changed = true
    return rewritten.value
  })
  return changed ? next : undefined
}

function structuredPlanReminder<T>(message: T, record: Record<string, unknown>): T {
  return rewriteTextMessage(message, record, () => STRUCTURED_PLAN_REMINDER).value
}

/**
 * OMP injects its markdown-plan prompt whenever plan mode is enabled. Structured
 * plan-and-execute mode keeps OMP's read-only/enforcement state but must not send
 * the model the markdown/xd://propose instructions, so the prompt context is
 * replaced with the Phi structured-plan instructions instead.
 */
export function suppressPlanExecutePromptContext<T>(messages: readonly T[]): T[] | undefined {
  let changed = false
  const next: T[] = []
  for (const message of messages) {
    const record = promptRecord(message)
    if (record?.role === 'custom' && record.customType === PLAN_MODE_CONTEXT_TYPE) {
      changed = true
      continue
    }
    if (
      record?.role === 'developer' &&
      textParts(record).some((text) => text.includes(PLAN_MODE_REMINDER_MARKER))
    ) {
      changed = true
      next.push(structuredPlanReminder(message, record))
      continue
    }
    next.push(message)
  }
  return changed ? next : undefined
}

function extractPlanTargetPath(input: unknown): string {
  const path =
    input && typeof input === 'object' && typeof (input as { path?: unknown }).path === 'string'
      ? (input as { path: string }).path
      : ''
  return /^\[([^\]#]+)(?:#[A-Fa-f0-9]{4})?\]$/.exec(path)?.[1] ?? path
}

function isPlanDraftToolAllowed(toolName: string, input: unknown): boolean {
  const targetPath = extractPlanTargetPath(input)
  if (toolName === 'write') {
    return targetPath.startsWith('local://') || targetPath === 'xd://propose'
  }
  return toolName === 'edit' && targetPath.startsWith('local://')
}

function isPlanningToolBlocked(toolName: string, blockedTool?: string): boolean {
  return toolName === blockedTool || BLOCKED_PLANNING_CUSTOM_TOOLS.has(toolName)
}

function isAllowedReadOnlyTool(
  toolName: string,
  input: unknown,
  allowedTools: ReadonlySet<string>,
  isReadOnlyCustomTool?: (toolName: string, input: unknown) => boolean,
  blockedTool?: string
): boolean {
  if (toolName === 'write') {
    const xdev = classifyXdevCall(toolName, input)
    return (
      xdev?.kind === 'dispatch' &&
      !isPlanningToolBlocked(xdev.name, blockedTool) &&
      (allowedTools.has(xdev.name) || isReadOnlyCustomTool?.(xdev.name, input) === true)
    )
  }
  return (
    !isPlanningToolBlocked(toolName, blockedTool) &&
    (allowedTools.has(toolName) || isReadOnlyCustomTool?.(toolName, input) === true)
  )
}

function isReadOnlyPlanningTool(
  toolName: string,
  input: unknown,
  isReadOnlyCustomTool?: (toolName: string, input: unknown) => boolean
): boolean {
  return isAllowedReadOnlyTool(toolName, input, READ_ONLY_TOOLS, isReadOnlyCustomTool)
}

export function activePlanReadOnlyToolDecision(
  active: boolean,
  toolName: string,
  input: unknown,
  isReadOnlyCustomTool?: (toolName: string, input: unknown) => boolean
): { allowed: boolean; reason?: string } {
  if (!active) return { allowed: true }
  if (
    isAllowedReadOnlyTool(
      toolName,
      input,
      ACTIVE_PLAN_READ_ONLY_TOOLS,
      isReadOnlyCustomTool,
      'propose_plan_steps'
    )
  ) {
    return { allowed: true }
  }
  return { allowed: false, reason: ACTIVE_PLAN_READ_ONLY_REASON }
}

export function planModeToolDecision(
  active: boolean,
  toolName: string,
  input: unknown,
  structured = false,
  isReadOnlyCustomTool?: (toolName: string, input: unknown) => boolean
): { allowed: boolean; reason?: string } {
  if (!active) return { allowed: true }
  if (isReadOnlyPlanningTool(toolName, input, isReadOnlyCustomTool)) return { allowed: true }
  if (structured) return { allowed: false, reason: STRUCTURED_PLAN_TOOL_REASON }
  if (isPlanDraftToolAllowed(toolName, input)) return { allowed: true }
  return { allowed: false, reason: '计划评审前只能读取工作区并修改会话内的计划草稿。' }
}
