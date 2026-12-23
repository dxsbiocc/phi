import { chatCopy } from '../features/chat/lib/chatCopy'
import type { ChatItem } from '../types'
import type { TodoPhaseSnapshot, TodoRunState, TodoSnapshot, TodoTaskSnapshot } from './todoTypes'

const TODO_TASK_STATUSES = new Set<TodoTaskSnapshot['status']>([
  'pending',
  'in_progress',
  'completed',
  'abandoned',
  'blocked'
])

export function isTodoToolName(toolName: string): boolean {
  return toolName === 'todo'
}

function isTodoTaskStatus(value: unknown): value is TodoTaskSnapshot['status'] {
  return typeof value === 'string' && TODO_TASK_STATUSES.has(value as TodoTaskSnapshot['status'])
}

function normalizeTodoTaskStatus(value: unknown): TodoTaskSnapshot['status'] | undefined {
  if (value === undefined || value === null || value === '') return 'pending'
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return 'pending'
  if (isTodoTaskStatus(trimmed)) return trimmed
  if (trimmed === 'cancelled' || trimmed === 'canceled') return 'abandoned'
  return undefined
}

function normalizeTodoContentKey(content: string): string {
  return content.trim().replace(/\s+/g, ' ').toLowerCase()
}

function optionalTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function todoTaskSnapshotFrom(value: unknown): TodoTaskSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.content !== 'string' || !isTodoTaskStatus(record.status)) return undefined
  const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : undefined
  return {
    ...(id ? { id } : {}),
    content: record.content,
    status: record.status,
    ...(typeof record.blocker === 'string' && record.blocker ? { blocker: record.blocker } : {})
  }
}

function todoPhaseSnapshotFrom(value: unknown): TodoPhaseSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.name !== 'string' || !Array.isArray(record.tasks)) return undefined
  return {
    name: record.name,
    tasks: record.tasks
      .map(todoTaskSnapshotFrom)
      .filter((task): task is TodoTaskSnapshot => task !== undefined)
  }
}

function detailsFromToolResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return undefined
  return (result as { details?: unknown }).details
}

/**
 * The `todo` tool (see @oh-my-pi/pi-coding-agent's TodoTool) returns
 * `{ content: [...], details: { op, phases, storage } }`. The chat timeline
 * only needs the phases/op snapshot to drive the sticky todo panel; the tool
 * already returns the *whole* list on every call, not a diff.
 */
export function extractTodoSnapshot(result: unknown): TodoSnapshot | undefined {
  const details = detailsFromToolResult(result)
  if (!details || typeof details !== 'object') return undefined
  const record = details as Record<string, unknown>
  if (!Array.isArray(record.phases)) return undefined
  return {
    phases: record.phases
      .map(todoPhaseSnapshotFrom)
      .filter((phase): phase is TodoPhaseSnapshot => phase !== undefined),
    ...(typeof record.op === 'string' && record.op ? { op: record.op } : {})
  }
}

function parseTodoArgsRecord(args: unknown): Record<string, unknown> | undefined {
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (!trimmed) return undefined
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  return args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : undefined
}

type ParsedTodoArgEntry = {
  id?: string
  content: string
  status: TodoTaskSnapshot['status']
  blocker?: string
}

function parseTodoArgEntry(
  value: unknown,
  allowEmptyContentWithId = false
): ParsedTodoArgEntry | undefined {
  if (typeof value === 'string') {
    const content = value.trim()
    return content ? { content, status: 'pending' } : undefined
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = optionalTrimmedString(record.id)
  const content = typeof record.content === 'string' ? record.content.trim() : ''
  if (!content && !(allowEmptyContentWithId && id)) return undefined
  const status = normalizeTodoTaskStatus(record.status)
  if (!status) return undefined
  const blocker = optionalTrimmedString(record.blocker)
  return {
    ...(id ? { id } : {}),
    content,
    status,
    ...(blocker ? { blocker } : {})
  }
}

interface TodoTaskIndex {
  byId: Map<string, TodoTaskSnapshot>
  byContent: Map<string, TodoTaskSnapshot>
  byNormalized: Map<string, TodoTaskSnapshot>
}

function createTaskIndex(): TodoTaskIndex {
  return { byId: new Map(), byContent: new Map(), byNormalized: new Map() }
}

function indexTask(index: TodoTaskIndex, task: TodoTaskSnapshot): void {
  if (task.id) index.byId.set(task.id, task)
  index.byContent.set(task.content, task)
  const normalized = normalizeTodoContentKey(task.content)
  if (normalized && !index.byNormalized.has(normalized)) index.byNormalized.set(normalized, task)
}

function findExistingTask(
  incoming: ParsedTodoArgEntry,
  index: TodoTaskIndex
): TodoTaskSnapshot | undefined {
  return (
    (incoming.id ? index.byId.get(incoming.id) : undefined) ??
    (incoming.content ? index.byContent.get(incoming.content) : undefined) ??
    (incoming.content
      ? index.byNormalized.get(normalizeTodoContentKey(incoming.content))
      : undefined)
  )
}

function applyIncomingToExistingTask(
  existing: TodoTaskSnapshot,
  incoming: ParsedTodoArgEntry,
  index: TodoTaskIndex
): void {
  if (incoming.id && !existing.id) {
    existing.id = incoming.id
    index.byId.set(incoming.id, existing)
  }
  if (
    incoming.content &&
    normalizeTodoContentKey(incoming.content) !== normalizeTodoContentKey(existing.content)
  ) {
    existing.content = incoming.content
    index.byContent.set(existing.content, existing)
    const normalized = normalizeTodoContentKey(existing.content)
    if (normalized) index.byNormalized.set(normalized, existing)
  }
  existing.status = incoming.status
  if (incoming.blocker) existing.blocker = incoming.blocker
  else delete existing.blocker
}

function mergeTodoTasksIntoSnapshot(
  previous: TodoSnapshot,
  updates: readonly ParsedTodoArgEntry[],
  defaultPhaseName: string
): TodoSnapshot {
  const phases = previous.phases.map((phase) => ({
    name: phase.name,
    tasks: phase.tasks.map((task) => ({ ...task }))
  }))
  const index = createTaskIndex()
  for (const phase of phases) {
    for (const task of phase.tasks) indexTask(index, task)
  }

  for (const incoming of updates) {
    const existing = findExistingTask(incoming, index)
    if (existing) {
      applyIncomingToExistingTask(existing, incoming, index)
      continue
    }
    if (!incoming.content) continue
    let targetPhase = phases[0]
    if (!targetPhase) {
      targetPhase = { name: defaultPhaseName, tasks: [] }
      phases.push(targetPhase)
    }
    const copy: TodoTaskSnapshot = {
      ...(incoming.id ? { id: incoming.id } : {}),
      content: incoming.content,
      status: incoming.status,
      ...(incoming.blocker ? { blocker: incoming.blocker } : {})
    }
    targetPhase.tasks.push(copy)
    indexTask(index, copy)
  }
  return { phases }
}

function dedupeParsedTodoArgEntries(
  todos: readonly unknown[],
  allowEmptyContentWithId: boolean
): ParsedTodoArgEntry[] {
  const parsedEntries: ParsedTodoArgEntry[] = []
  const indexByKey = new Map<string, number>()
  for (const raw of todos) {
    const parsed = parseTodoArgEntry(raw, allowEmptyContentWithId)
    if (!parsed) continue
    const key = parsed.id ? `id:${parsed.id}` : `content:${parsed.content}`
    const existingIndex = indexByKey.get(key)
    if (existingIndex !== undefined) {
      parsedEntries[existingIndex] = parsed
    } else {
      indexByKey.set(key, parsedEntries.length)
      parsedEntries.push(parsed)
    }
  }
  return parsedEntries
}

function todoPhaseNameFrom(record: Record<string, unknown>): string {
  return typeof record.phase === 'string' && record.phase.trim() ? record.phase.trim() : 'Tasks'
}

/**
 * Fallback snapshot extraction for provider-managed `todo` calls (such as Cursor's
 * server-side `updateTodosToolCall`) when the call succeeded (`!isError`) but the
 * runtime did not mirror `details.phases` (for example "Todo snapshot not mirrored").
 */
export function extractTodoSnapshotFromArgs(
  args: unknown,
  previous?: TodoSnapshot
): TodoSnapshot | undefined {
  const record = parseTodoArgsRecord(args)
  if (!record || !Array.isArray(record.todos) || record.todos.length === 0) return undefined
  const isMerge = record.merge === true && previous !== undefined && previous.phases.length > 0
  const parsedEntries = dedupeParsedTodoArgEntries(record.todos, isMerge)
  if (parsedEntries.length === 0) return undefined
  const phaseName = todoPhaseNameFrom(record)
  if (isMerge && previous) {
    return mergeTodoTasksIntoSnapshot(previous, parsedEntries, phaseName)
  }
  const tasks: TodoTaskSnapshot[] = parsedEntries
    .filter((entry) => entry.content.length > 0)
    .map((entry) => ({
      ...(entry.id ? { id: entry.id } : {}),
      content: entry.content,
      status: entry.status,
      ...(entry.blocker ? { blocker: entry.blocker } : {})
    }))
  if (tasks.length === 0) return undefined
  return { phases: [{ name: phaseName, tasks }] }
}

export function resolveTodoSnapshot(
  result: unknown,
  args: unknown,
  previous?: TodoSnapshot
): TodoSnapshot | undefined {
  return extractTodoSnapshot(result) ?? extractTodoSnapshotFromArgs(args, previous)
}

/**
 * The `todo` tool snapshots the *whole* task list on every call (see
 * TodoToolDetails in @oh-my-pi/pi-coding-agent), not a diff, so the most
 * recent completed `todo` call in the timeline already is the full current
 * state. No need to replay every op from the first call.
 */
export function latestTodoSnapshot(
  items: readonly ChatItem[],
  endIndex = items.length
): TodoSnapshot | undefined {
  for (let index = Math.min(items.length, endIndex) - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (
      item.role === 'tool' &&
      item.status !== 'error' &&
      isTodoToolName(item.toolName) &&
      item.todo
    ) {
      return item.todo
    }
  }
  return undefined
}

/**
 * Derives the run execution lifecycle from live generation state + persisted
 * transcript lifecycle markers so live runs, tab switches, and cold session
 * reloads render the exact same settled/failed/interrupted todo presentation.
 */
function hasSettledBoundaryAfterTodo(items: readonly ChatItem[]): boolean {
  let latestTodoIndex = -1
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (
      item.role === 'tool' &&
      item.status !== 'error' &&
      isTodoToolName(item.toolName) &&
      item.todo
    ) {
      latestTodoIndex = i
      break
    }
  }
  if (latestTodoIndex < 0) return false
  for (let i = latestTodoIndex + 1; i < items.length; i += 1) {
    const item = items[i]
    if (item.role === 'user') return true
    if (
      item.role === 'run' &&
      (item.event === 'completed' || item.event === 'failed' || item.event === 'interrupted')
    ) {
      return true
    }
  }
  return false
}

function scanLatestTurnSettlement(items: readonly ChatItem[]): {
  latestRunEvent?: 'started' | 'completed' | 'failed' | 'interrupted'
  hasRunErrorInLatestTurn: boolean
} {
  let latestRunEvent: 'started' | 'completed' | 'failed' | 'interrupted' | undefined
  let hasRunErrorInLatestTurn = false
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.role === 'user') break
    if (item.role === 'run' && latestRunEvent === undefined) {
      latestRunEvent = item.event
    } else if (item.role === 'error' && !item.approval) {
      hasRunErrorInLatestTurn = true
    }
  }
  return { latestRunEvent, hasRunErrorInLatestTurn }
}

export function resolveTodoRunState(
  items: readonly ChatItem[],
  isGenerating: boolean,
  options?: { awaitingUser?: boolean }
): TodoRunState {
  if (isGenerating) {
    if (options?.awaitingUser) return 'awaiting_user'
    return hasSettledBoundaryAfterTodo(items) ? 'paused' : 'running'
  }
  const { latestRunEvent, hasRunErrorInLatestTurn } = scanLatestTurnSettlement(items)
  if (latestRunEvent === 'completed') return 'completed'
  if (latestRunEvent === 'failed') return 'failed'
  if (latestRunEvent === 'interrupted' || latestRunEvent === 'started') {
    return hasRunErrorInLatestTurn ? 'failed' : 'interrupted'
  }
  return hasRunErrorInLatestTurn ? 'failed' : 'completed'
}

const CLOSED_TODO_STATUSES = new Set<TodoTaskSnapshot['status']>(['completed', 'abandoned'])

/** A settled task: done or deliberately dropped. Neither needs attention any more. */
export function isClosedTodoTask(task: TodoTaskSnapshot): boolean {
  return CLOSED_TODO_STATUSES.has(task.status)
}

export function flattenTodoTasks(phases: readonly TodoPhaseSnapshot[]): TodoTaskSnapshot[] {
  return phases.flatMap((phase) => phase.tasks)
}

/** The task the panel should highlight: the one in progress, else the next pending one. */
export function nextActionableTodoTask(
  phases: readonly TodoPhaseSnapshot[]
): TodoTaskSnapshot | undefined {
  const tasks = flattenTodoTasks(phases)
  return (
    tasks.find((task) => task.status === 'in_progress') ??
    tasks.find((task) => task.status === 'pending')
  )
}

export interface TodoProgress {
  total: number
  completed: number
  currentTask?: TodoTaskSnapshot
}

export function todoProgress(snapshot: TodoSnapshot): TodoProgress {
  const tasks = flattenTodoTasks(snapshot.phases)
  const completed = tasks.filter(isClosedTodoTask).length
  const currentTask = nextActionableTodoTask(snapshot.phases)
  return { total: tasks.length, completed, ...(currentTask ? { currentTask } : {}) }
}

const TODO_STATUS_LABELS: Record<TodoTaskSnapshot['status'], string> = {
  get pending() {
    return chatCopy.toDo
  },
  get in_progress() {
    return chatCopy.inProgress
  },
  get completed() {
    return chatCopy.completed
  },
  get abandoned() {
    return chatCopy.abandoned
  },
  get blocked() {
    return chatCopy.blocked
  }
}

export function todoPillLabel(progress: TodoProgress, runState: TodoRunState = 'running'): string {
  const base = `${progress.completed}/${progress.total}`
  if (progress.total === 0) return base
  if (progress.completed === progress.total) {
    return `${base} · ${todoStatusLabel('completed')}`
  }
  if (runState === 'awaiting_user') return `${base} · ${chatCopy.awaitingConfirmation}`
  if (runState === 'paused') return `${base} · ${chatCopy.paused}`
  if (runState === 'failed') return `${base} · ${chatCopy.failed}`
  if (runState === 'interrupted') return `${base} · ${chatCopy.interrupted}`
  if (runState === 'completed') {
    if (!progress.currentTask) return `${base} · ${todoStatusLabel('blocked')}`
    return `${base} · ${chatCopy.incomplete}`
  }
  const status = progress.currentTask?.status ?? 'blocked'
  return `${base} · ${todoStatusLabel(status)}`
}

export function todoStatusLabel(status: TodoTaskSnapshot['status']): string {
  return TODO_STATUS_LABELS[status]
}
