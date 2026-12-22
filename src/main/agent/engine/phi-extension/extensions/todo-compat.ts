import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import { isRecord } from '../lib/common'

export type TodoCompatStatus = 'pending' | 'in_progress' | 'completed' | 'abandoned' | 'blocked'

export interface TodoCompatTask {
  id?: string
  content: string
  status: TodoCompatStatus
  blocker?: string
}

export interface TodoCompatPhase {
  name: string
  tasks: TodoCompatTask[]
}

export interface TodoCompatOptions {
  /** Reads canonical todo phases from the owning session. */
  getTodoPhases?: (ctx?: unknown) => unknown
  /** Writes reconciled todo phases back to the owning session. */
  setTodoPhases?: (phases: TodoCompatPhase[], ctx?: unknown) => void
  /** Persists reconciled todo phases to the session journal (e.g. `user_todo_edit`). */
  persistTodoPhases?: (phases: TodoCompatPhase[], ctx?: unknown) => void
}

const INITIAL_TODO_STATUSES = new Set(['pending', 'in_progress'])
const DEFAULT_PHASE_NAME = 'Tasks'
const EAGER_TODO_PRELUDE_CUSTOM_TYPE = 'eager-todo-prelude'
const EAGER_TODO_SINGLE_STEP_GUARD =
  'Skip `todo` completely for single-step requests, one-command checks, or single subagent lookups. Never initialize a 1-item `todo` list—act directly and only use `todo` when the task has at least 2 distinct stages.'
const SINGLE_ITEM_TODO_BLOCK_REASON =
  'Skip `todo` for single-step or 1-item tasks (including a single subagent check or one-command lookup). Proceed directly with the task without creating a todo list; only initialize `todo` when the work has at least 2 distinct stages.'
const NATIVE_TODO_OPS = new Set(['init', 'start', 'done', 'rm', 'drop', 'append', 'view'])
const TASK_TARGET_OPS = new Set(['start', 'done', 'rm', 'drop'])
const COMPAT_FLAG_KEYS = new Set(['merge', 'merged'])
const TODOS_ARRAY_OPS = new Set(['update', 'write', 'set', 'init', 'replace', 'sync'])
const TODO_OP_ALIASES: Readonly<Record<string, string>> = {
  complete: 'done',
  completed: 'done',
  finish: 'done',
  mark_done: 'done',
  mark_completed: 'done',
  cancel: 'drop',
  abandon: 'drop',
  remove: 'rm',
  delete: 'rm',
  add: 'append',
  list: 'view',
  read: 'view',
  show: 'view',
  get: 'view'
}

function isNativeInitInput(input: Record<string, unknown>, todos: readonly unknown[]): boolean {
  return (
    typeof input.op === 'string' &&
    input.op.trim().toLowerCase() === 'init' &&
    !Array.isArray(input.todos) &&
    todos.every((entry) => typeof entry === 'string')
  )
}

function isImplicitNativeAppend(input: Record<string, unknown>): boolean {
  return (
    typeof input.op !== 'string' &&
    !Array.isArray(input.todos) &&
    !(Array.isArray(input.list) && input.list.length > 0) &&
    typeof input.phase === 'string' &&
    input.phase.trim().length > 0 &&
    Array.isArray(input.items) &&
    input.items.length > 0 &&
    input.items.every((entry) => typeof entry === 'string')
  )
}

function resolveTodosArray(input: Record<string, unknown>): readonly unknown[] | undefined {
  const op = typeof input.op === 'string' ? input.op.trim().toLowerCase() : undefined
  if (op !== undefined && !TODOS_ARRAY_OPS.has(op)) return undefined
  if (Array.isArray(input.todos) && input.todos.length > 0) return input.todos
  if (Array.isArray(input.items) && input.items.length > 0) {
    if (isNativeInitInput(input, input.items)) return undefined
    return input.items
  }
  return undefined
}

function stripCompatFlagsFromImplicitAppend(
  input: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!Object.keys(input).some((key) => COMPAT_FLAG_KEYS.has(key))) return undefined
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (COMPAT_FLAG_KEYS.has(key)) continue
    cleaned[key] = value
  }
  return cleaned
}

function stripCompatFlagsFromNativeOp(
  input: Record<string, unknown>,
  targetOp: string,
  idToContent?: ReadonlyMap<string, string>
): Record<string, unknown> | undefined {
  const hasNativeInitOrAppendPayload =
    (Array.isArray(input.items) && input.items.length > 0) ||
    (Array.isArray(input.list) && input.list.length > 0)
  const shouldStripFlags =
    (targetOp === 'init' || targetOp === 'append') &&
    hasNativeInitOrAppendPayload &&
    Object.keys(input).some((key) => COMPAT_FLAG_KEYS.has(key))
  const mappedTask =
    TASK_TARGET_OPS.has(targetOp) && typeof input.task === 'string'
      ? idToContent?.get(input.task.trim())
      : undefined
  const taskChanged = mappedTask !== undefined && mappedTask !== input.task
  const opChanged = input.op !== targetOp
  if (!opChanged && !shouldStripFlags && !taskChanged) return undefined
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (shouldStripFlags && COMPAT_FLAG_KEYS.has(key)) continue
    if (key === 'op') cleaned[key] = targetOp
    else if (key === 'task' && taskChanged) cleaned[key] = mappedTask
    else cleaned[key] = value
  }
  return cleaned
}

function rewriteAppendCompatPayload(
  input: Record<string, unknown>,
  targetOp: string
): Record<string, unknown> | undefined {
  if (targetOp !== 'append') return undefined
  const rawEntries = Array.isArray(input.todos)
    ? input.todos
    : Array.isArray(input.items)
      ? input.items
      : undefined
  if (!rawEntries || rawEntries.length === 0) return undefined
  const needsItemNormalization =
    Array.isArray(input.todos) || rawEntries.some((entry) => typeof entry !== 'string')
  if (!needsItemNormalization) return stripCompatFlagsFromNativeOp(input, 'append')
  const items: string[] = []
  const seen = new Set<string>()
  for (const raw of rawEntries) {
    const parsed = parseTodoEntry(raw)
    if (!parsed) return undefined
    if (parsed.rawStatus && !INITIAL_TODO_STATUSES.has(parsed.rawStatus)) return undefined
    if (!seen.has(parsed.content)) {
      seen.add(parsed.content)
      items.push(parsed.content)
    }
  }
  if (items.length === 0) return undefined
  const phase = explicitPhaseName(input)
  return {
    op: 'append',
    ...(phase ? { phase } : {}),
    items
  }
}

export function normalizeTodoOpAlias(
  input: unknown,
  idToContent?: ReadonlyMap<string, string>
): Record<string, unknown> | undefined {
  if (!isRecord(input) || typeof input.op !== 'string') return undefined
  const normalizedOp = input.op.trim().toLowerCase()
  const targetOp =
    TODO_OP_ALIASES[normalizedOp] ?? (NATIVE_TODO_OPS.has(normalizedOp) ? normalizedOp : undefined)
  if (!targetOp) return undefined
  if (targetOp === 'append') {
    return rewriteAppendCompatPayload(input, targetOp)
  }
  if (Array.isArray(input.todos)) return undefined
  if (
    TODOS_ARRAY_OPS.has(normalizedOp) &&
    Array.isArray(input.items) &&
    !input.items.every((entry) => typeof entry === 'string')
  ) {
    return undefined
  }
  return stripCompatFlagsFromNativeOp(input, targetOp, idToContent)
}

function normalizeTodoContentKey(content: string): string {
  return content.trim().toLowerCase().replace(/\s+/g, ' ')
}

function optionalTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeBlockerText(value: unknown): string | undefined {
  const trimmed = optionalTrimmedString(value)
  return trimmed ? trimmed.replace(/\s+/g, ' ').trim() : undefined
}

function normalizeTodoStatus(raw: unknown): TodoCompatStatus {
  if (typeof raw !== 'string') return 'pending'
  const key = raw.trim().toLowerCase()
  if (key === 'completed' || key === 'done') return 'completed'
  if (key === 'in_progress' || key === 'in-progress' || key === 'inprogress') return 'in_progress'
  if (key === 'abandoned' || key === 'cancelled' || key === 'canceled') return 'abandoned'
  if (key === 'blocked') return 'blocked'
  return 'pending'
}

interface ParsedTodoEntry {
  id?: string
  content: string
  status?: TodoCompatStatus
  blocker?: string
  rawStatus?: string
}

function parseTodoEntry(
  entry: unknown,
  allowEmptyContentWithId = false
): ParsedTodoEntry | undefined {
  if (typeof entry === 'string') {
    const content = entry.trim()
    return content ? { content } : undefined
  }
  if (!isRecord(entry)) return undefined
  const id = optionalTrimmedString(entry.id)
  const content = typeof entry.content === 'string' ? entry.content.trim() : ''
  if (!content && !(allowEmptyContentWithId && id)) return undefined
  const rawStatus = typeof entry.status === 'string' ? entry.status.trim() : undefined
  const status = rawStatus ? normalizeTodoStatus(rawStatus) : undefined
  const blocker = normalizeBlockerText(entry.blocker)
  return {
    ...(id ? { id } : {}),
    content,
    ...(status ? { status } : {}),
    ...(blocker ? { blocker } : {}),
    ...(rawStatus ? { rawStatus } : {})
  }
}

function parseExistingTaskStatus(rawTask: Record<string, unknown>): {
  status: TodoCompatStatus
  blocker?: string
} {
  const status = normalizeTodoStatus(rawTask.status)
  if (status === 'blocked') {
    const blocker = normalizeBlockerText(rawTask.blocker)
    return blocker ? { status, blocker } : { status }
  }
  if (status !== 'pending' || typeof rawTask.details !== 'string') return { status }
  const trimmedDetails = rawTask.details.trim()
  if (trimmedDetails === 'Blocked') return { status: 'blocked' }
  if (!trimmedDetails.startsWith('Blocked:')) return { status }
  const blocker = normalizeBlockerText(trimmedDetails.slice('Blocked:'.length))
  return blocker ? { status: 'blocked', blocker } : { status: 'blocked' }
}

function cloneExistingPhases(raw: unknown): TodoCompatPhase[] {
  if (!Array.isArray(raw)) return []
  const phases: TodoCompatPhase[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== 'string' || !Array.isArray(item.tasks)) continue
    const tasks: TodoCompatTask[] = []
    for (const rawTask of item.tasks) {
      if (!isRecord(rawTask) || typeof rawTask.content !== 'string') continue
      const content = rawTask.content.trim()
      if (!content) continue
      const id = optionalTrimmedString(rawTask.id)
      const { status, blocker } = parseExistingTaskStatus(rawTask)
      tasks.push({
        ...(id ? { id } : {}),
        content,
        status,
        ...(blocker ? { blocker } : {})
      })
    }
    phases.push({ name: item.name, tasks })
  }
  return phases
}

function normalizeInProgress(phases: TodoCompatPhase[]): void {
  const ordered = phases.flatMap((phase) => phase.tasks)
  if (ordered.length === 0) return
  const active = ordered.filter((task) => task.status === 'in_progress')
  if (active.length > 1) {
    for (const task of active.slice(1)) {
      task.status = 'pending'
    }
  }
  if (active.length > 0) return
  const firstPending = ordered.find((task) => task.status === 'pending')
  if (firstPending) firstPending.status = 'in_progress'
}

function explicitPhaseName(input: Record<string, unknown>): string | undefined {
  return typeof input.phase === 'string' && input.phase.trim() ? input.phase.trim() : undefined
}

function parseTodoEntries(
  todos: readonly unknown[],
  allowEmptyContentWithId: boolean
): ParsedTodoEntry[] {
  const parsedEntries: ParsedTodoEntry[] = []
  for (const raw of todos) {
    const parsed = parseTodoEntry(raw, allowEmptyContentWithId)
    if (parsed) parsedEntries.push(parsed)
  }
  return parsedEntries
}

function recordTaskIds(tasks: readonly TodoCompatTask[], idToContent: Map<string, string>): void {
  for (const task of tasks) {
    if (task.id) idToContent.set(task.id, task.content)
  }
}

/**
 * Translates common TodoWrite-style `{ todos: [{ content, status }, ...] }`
 * calls into OMP's native `{ op: 'init', items: [...] }` shape when every task
 * is still open (`pending` / `in_progress` / unspecified).
 *
 * Calls that include settled statuses (`completed`, `abandoned`, `blocked`) are
 * handled by `reconcileTodoPhases` when session phase accessors are wired, or
 * left untouched when running without session accessors.
 */
export function rewriteTodoInput(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input) || input.merge === true) return undefined
  const todos = resolveTodosArray(input)
  if (!todos) return undefined
  if (
    typeof input.op === 'string' &&
    input.op.trim().toLowerCase() === 'init' &&
    !Array.isArray(input.todos) &&
    todos.every((entry) => typeof entry === 'string')
  ) {
    return undefined
  }

  const items: string[] = []
  const seen = new Set<string>()
  for (const raw of todos) {
    const parsed = parseTodoEntry(raw)
    if (!parsed) return undefined
    if (parsed.rawStatus && !INITIAL_TODO_STATUSES.has(parsed.rawStatus)) return undefined
    if (!seen.has(parsed.content)) {
      seen.add(parsed.content)
      items.push(parsed.content)
    }
  }
  if (items.length === 0) return undefined

  const phase = explicitPhaseName(input)
  return {
    op: 'init',
    ...(phase ? { phase } : {}),
    items
  }
}

interface TodoTaskIndex {
  byId: Map<string, TodoCompatTask>
  byExact: Map<string, TodoCompatTask>
  byNorm: Map<string, TodoCompatTask>
}

function createTaskIndex(): TodoTaskIndex {
  return { byId: new Map(), byExact: new Map(), byNorm: new Map() }
}

function indexTask(index: TodoTaskIndex, task: TodoCompatTask): void {
  if (task.id && !index.byId.has(task.id)) index.byId.set(task.id, task)
  if (!index.byExact.has(task.content)) index.byExact.set(task.content, task)
  const key = normalizeTodoContentKey(task.content)
  if (key && !index.byNorm.has(key)) index.byNorm.set(key, task)
}

function findMatchedTask(
  entry: ParsedTodoEntry,
  index: TodoTaskIndex,
  idToContent?: ReadonlyMap<string, string>
): TodoCompatTask | undefined {
  const mappedContent = entry.id ? idToContent?.get(entry.id) : undefined
  return (
    (entry.id ? index.byId.get(entry.id) : undefined) ??
    (entry.content ? index.byExact.get(entry.content) : undefined) ??
    (entry.content ? index.byNorm.get(normalizeTodoContentKey(entry.content)) : undefined) ??
    (mappedContent ? index.byExact.get(mappedContent) : undefined) ??
    (mappedContent ? index.byNorm.get(normalizeTodoContentKey(mappedContent)) : undefined)
  )
}

function applyEntryToMatchedTask(
  matched: TodoCompatTask,
  entry: ParsedTodoEntry,
  index: TodoTaskIndex,
  idToContent?: Map<string, string>
): void {
  if (entry.id && !matched.id) {
    matched.id = entry.id
    index.byId.set(entry.id, matched)
  }
  if (
    entry.content &&
    normalizeTodoContentKey(entry.content) !== normalizeTodoContentKey(matched.content)
  ) {
    matched.content = entry.content
    index.byExact.set(matched.content, matched)
    const key = normalizeTodoContentKey(matched.content)
    if (key) index.byNorm.set(key, matched)
  }
  if (entry.id) idToContent?.set(entry.id, matched.content)
  if (entry.status) matched.status = entry.status
  if (matched.status !== 'blocked') delete matched.blocker
  else if (entry.blocker !== undefined) matched.blocker = entry.blocker
}

function mergeIntoExistingPhases(
  existingPhases: TodoCompatPhase[],
  parsedEntries: readonly ParsedTodoEntry[],
  explicitPhase: string | undefined,
  idToContent?: Map<string, string>
): TodoCompatPhase[] {
  const index = createTaskIndex()
  for (const phase of existingPhases) {
    for (const task of phase.tasks) indexTask(index, task)
  }

  let targetPhase = explicitPhase
    ? existingPhases.find((p) => p.name === explicitPhase)
    : existingPhases[existingPhases.length - 1]

  for (const entry of parsedEntries) {
    const matched = findMatchedTask(entry, index, idToContent)
    if (matched) {
      applyEntryToMatchedTask(matched, entry, index, idToContent)
      continue
    }
    if (!entry.content) continue
    if (!targetPhase) {
      targetPhase = { name: explicitPhase ?? DEFAULT_PHASE_NAME, tasks: [] }
      existingPhases.push(targetPhase)
    }
    const nextTask: TodoCompatTask = {
      ...(entry.id ? { id: entry.id } : {}),
      content: entry.content,
      status: entry.status ?? 'pending',
      ...(entry.status === 'blocked' && entry.blocker ? { blocker: entry.blocker } : {})
    }
    targetPhase.tasks.push(nextTask)
    indexTask(index, nextTask)
    if (entry.id) idToContent?.set(entry.id, nextTask.content)
  }

  normalizeInProgress(existingPhases)
  return existingPhases
}

function dedupeTodoEntries(parsedEntries: readonly ParsedTodoEntry[]): TodoCompatTask[] {
  const deduped: TodoCompatTask[] = []
  const indexByKey = new Map<string, number>()
  for (const entry of parsedEntries) {
    if (!entry.content) continue
    const key = entry.id ? `id:${entry.id}` : `content:${normalizeTodoContentKey(entry.content)}`
    const status = entry.status ?? 'pending'
    const task: TodoCompatTask = {
      ...(entry.id ? { id: entry.id } : {}),
      content: entry.content,
      status,
      ...(status === 'blocked' && entry.blocker ? { blocker: entry.blocker } : {})
    }
    const existingIndex = indexByKey.get(key)
    if (existingIndex !== undefined) deduped[existingIndex] = task
    else {
      indexByKey.set(key, deduped.length)
      deduped.push(task)
    }
  }
  return deduped
}

function buildPhaseLookups(existingPhases: readonly TodoCompatPhase[]): {
  phaseById: Map<string, string>
  phaseByKey: Map<string, string>
} {
  const phaseById = new Map<string, string>()
  const phaseByKey = new Map<string, string>()
  for (const phase of existingPhases) {
    for (const task of phase.tasks) {
      if (task.id && !phaseById.has(task.id)) phaseById.set(task.id, phase.name)
      const key = normalizeTodoContentKey(task.content)
      if (!phaseByKey.has(key)) phaseByKey.set(key, phase.name)
    }
  }
  return { phaseById, phaseByKey }
}

function groupIntoExistingPhases(
  existingPhases: readonly TodoCompatPhase[],
  deduped: readonly TodoCompatTask[],
  idToContent?: ReadonlyMap<string, string>
): TodoCompatPhase[] {
  const { phaseById, phaseByKey } = buildPhaseLookups(existingPhases)
  const grouped = new Map<string, TodoCompatTask[]>()
  for (const phase of existingPhases) grouped.set(phase.name, [])
  const fallbackPhaseName = existingPhases[existingPhases.length - 1].name
  for (const task of deduped) {
    const mappedContent = task.id ? idToContent?.get(task.id) : undefined
    const phaseName =
      (task.id ? phaseById.get(task.id) : undefined) ??
      phaseByKey.get(normalizeTodoContentKey(task.content)) ??
      (mappedContent ? phaseByKey.get(normalizeTodoContentKey(mappedContent)) : undefined) ??
      fallbackPhaseName
    const bucket = grouped.get(phaseName)
    if (bucket) bucket.push(task)
    else grouped.set(phaseName, [task])
  }
  return [...grouped.entries()]
    .filter(([, tasks]) => tasks.length > 0)
    .map(([name, tasks]) => ({ name, tasks }))
}

function recordTodoIds(input: unknown, idToContent: Map<string, string>): void {
  if (!isRecord(input)) return
  const entries = Array.isArray(input.todos)
    ? input.todos
    : Array.isArray(input.items)
      ? input.items
      : undefined
  if (!entries) return
  for (const raw of entries) {
    if (!isRecord(raw)) continue
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined
    const content =
      typeof raw.content === 'string' && raw.content.trim() ? raw.content.trim() : undefined
    if (id && content) idToContent.set(id, content)
  }
}

function agentScopeKey(ctx: unknown): string {
  if (!isRecord(ctx) || !isRecord(ctx.agent)) return 'default'
  return typeof ctx.agent.id === 'string' && ctx.agent.id ? ctx.agent.id : 'default'
}

/**
 * Reconciles TodoWrite-style `{ todos: [...], merge?, phase? }` payloads
 * (including settled statuses like `completed`, `abandoned`, `blocked`) against
 * existing session phases so models using TodoWrite semantics never lose state
 * or hit schema errors mid-run.
 */
export function reconcileTodoPhases(
  existingRaw: unknown,
  input: unknown,
  idToContent?: Map<string, string>
): TodoCompatPhase[] | undefined {
  if (!isRecord(input)) return undefined
  const todos = resolveTodosArray(input)
  if (!todos) return undefined

  const existingPhases = cloneExistingPhases(existingRaw)
  if (existingPhases.length > 0 && isImplicitNativeAppend(input)) return undefined
  const isMerge = input.merge === true && existingPhases.length > 0
  const parsedEntries = parseTodoEntries(todos, isMerge)
  if (parsedEntries.length === 0) return undefined

  const explicitPhase = explicitPhaseName(input)

  if (isMerge) {
    return mergeIntoExistingPhases(existingPhases, parsedEntries, explicitPhase, idToContent)
  }

  const deduped = dedupeTodoEntries(parsedEntries)
  if (deduped.length === 0) return undefined
  if (idToContent) recordTaskIds(deduped, idToContent)
  const nextPhases =
    !explicitPhase && existingPhases.length > 1
      ? groupIntoExistingPhases(existingPhases, deduped, idToContent)
      : [{ name: explicitPhase ?? existingPhases[0]?.name ?? DEFAULT_PHASE_NAME, tasks: deduped }]

  normalizeInProgress(nextPhases)
  return nextPhases
}

function countUniqueTodoEntries(entries: readonly unknown[]): number {
  const seen = new Set<string>()
  for (const raw of entries) {
    const parsed = parseTodoEntry(raw)
    if (!parsed?.content) continue
    seen.add(normalizeTodoContentKey(parsed.content))
  }
  return seen.size
}

function collectPhaseListEntries(list: readonly unknown[]): unknown[] {
  const combined: unknown[] = []
  for (const phase of list) {
    if (!isRecord(phase)) continue
    if (Array.isArray(phase.items)) combined.push(...phase.items)
    else if (Array.isArray(phase.tasks)) combined.push(...phase.tasks)
  }
  return combined
}

function isOpenTodoReplacement(entries: readonly unknown[]): boolean {
  let hasAny = false
  for (const raw of entries) {
    const parsed = parseTodoEntry(raw)
    if (!parsed?.content) continue
    hasAny = true
    if (parsed.status && !INITIAL_TODO_STATUSES.has(parsed.status)) return false
  }
  return hasAny
}

/**
 * Counts the unique tasks being created when a `todo` call initializes a new
 * list (`op: "init"`, OMP's implicit `{ list: [...] }` init, or a full-list
 * TodoWrite open-task replacement). Returns `undefined` for incremental or
 * settled-status updates on an existing list.
 */
export function countInitialTodoItems(input: unknown, hasExisting: boolean): number | undefined {
  if (!isRecord(input)) return undefined
  const op = typeof input.op === 'string' ? input.op.trim().toLowerCase() : undefined

  if (op === 'init' || (op === undefined && Array.isArray(input.list) && input.list.length > 0)) {
    if (Array.isArray(input.list)) {
      return countUniqueTodoEntries(collectPhaseListEntries(input.list))
    }
    const entries = Array.isArray(input.items)
      ? input.items
      : Array.isArray(input.todos)
        ? input.todos
        : undefined
    return entries ? countUniqueTodoEntries(entries) : undefined
  }

  if (hasExisting && isImplicitNativeAppend(input)) return undefined

  const todos = resolveTodosArray(input)
  if (todos) {
    if (!hasExisting) return countUniqueTodoEntries(todos)
    if (input.merge !== true && isOpenTodoReplacement(todos)) {
      return countUniqueTodoEntries(todos)
    }
  }

  if (!hasExisting && (op === 'append' || op === 'add')) {
    const entries = Array.isArray(input.items)
      ? input.items
      : Array.isArray(input.todos)
        ? input.todos
        : undefined
    if (entries && entries.length > 0) {
      return countUniqueTodoEntries(entries)
    }
  }

  return undefined
}

/**
 * Appends an explicit single-step guard to OMP's Turn-1 `eager-todo-prelude`
 * custom message so high-recency todo nudges do not push models into creating
 * 1-item todo lists for trivial single-step checks.
 */
export function refineEagerTodoPreludeMessages<T>(messages: T[]): T[] | undefined {
  let changed = false
  const next = messages.map((message) => {
    if (!isRecord(message) || message.customType !== EAGER_TODO_PRELUDE_CUSTOM_TYPE) {
      return message
    }
    if (typeof message.content === 'string') {
      if (message.content.includes(EAGER_TODO_SINGLE_STEP_GUARD)) return message
      changed = true
      return {
        ...message,
        content: `${message.content.trimEnd()}\n\n${EAGER_TODO_SINGLE_STEP_GUARD}`
      } as T
    }
    if (Array.isArray(message.content)) {
      const alreadyGuarded = message.content.some(
        (block) =>
          isRecord(block) &&
          block.type === 'text' &&
          typeof block.text === 'string' &&
          block.text.includes(EAGER_TODO_SINGLE_STEP_GUARD)
      )
      if (alreadyGuarded) return message
      changed = true
      return {
        ...message,
        content: [...message.content, { type: 'text', text: EAGER_TODO_SINGLE_STEP_GUARD }]
      } as T
    }
    return message
  })
  return changed ? next : undefined
}

/**
 * Compatibility extension that bridges TodoWrite-style `todo({ todos: [...] })`
 * calls into OMP's native todo state:
 * - Appends a single-step guard to OMP's `eager-todo-prelude` context message.
 * - Blocks initializing a 1-item `todo` list so trivial single-step tasks execute directly.
 * - Initial open-only lists rewrite to `{ op: "init", items: [...] }`.
 * - Non-initial or settled-status updates reconcile directly against session
 *   todo phases, persist via `persistTodoPhases`, and rewrite the call to
 *   `{ op: "view" }` so OMP emits the updated canonical snapshot without error.
 */
export function createTodoCompatExtension(options: TodoCompatOptions = {}): ExtensionFactory {
  return (pi) => {
    // OMP's native TodoTool clones tasks via `{ content, status, blocker? }` and strips `id`.
    // Track `id -> content` per agent scope so subsequent `{ merge: true, todos: [{ id, status }] }`
    // updates still resolve the target task reliably after native ops or init rewrites.
    const idMapsByAgent = new Map<string, Map<string, string>>()
    const getIdMap = (ctx: unknown): Map<string, string> => {
      const key = agentScopeKey(ctx)
      let map = idMapsByAgent.get(key)
      if (!map) {
        map = new Map<string, string>()
        idMapsByAgent.set(key, map)
      }
      return map
    }

    pi.on('context', (event) => {
      const messages = refineEagerTodoPreludeMessages(event.messages)
      return messages ? { messages } : undefined
    })

    pi.on('tool_call', (event, ctx) => {
      if (event.toolName !== 'todo') return undefined

      const idMap = getIdMap(ctx)
      const existing = options.getTodoPhases?.(ctx)
      const hasExisting =
        Array.isArray(existing) &&
        existing.some((p) => isRecord(p) && Array.isArray(p.tasks) && p.tasks.length > 0)

      if (hasExisting && isRecord(event.input) && isImplicitNativeAppend(event.input)) {
        const cleaned = stripCompatFlagsFromImplicitAppend(event.input)
        return cleaned ? { input: cleaned } : undefined
      }

      const initialItemCount = countInitialTodoItems(event.input, hasExisting)
      if (initialItemCount === 1) {
        return { block: true, reason: SINGLE_ITEM_TODO_BLOCK_REASON }
      }

      if (!hasExisting) {
        const initialRewrite = rewriteTodoInput(event.input)
        if (initialRewrite) {
          recordTodoIds(event.input, idMap)
          return { input: initialRewrite }
        }
      }

      if (options.setTodoPhases) {
        const reconciled = reconcileTodoPhases(existing, event.input, idMap)
        if (reconciled) {
          recordTodoIds(event.input, idMap)
          options.setTodoPhases(reconciled, ctx)
          options.persistTodoPhases?.(reconciled, ctx)
          return { input: { op: 'view' } }
        }
      }

      const fallbackRewrite = rewriteTodoInput(event.input)
      if (fallbackRewrite) {
        recordTodoIds(event.input, idMap)
        return { input: fallbackRewrite }
      }
      const opAliasRewrite = normalizeTodoOpAlias(event.input, idMap)
      if (opAliasRewrite) {
        recordTodoIds(event.input, idMap)
        return { input: opAliasRewrite }
      }
      return undefined
    })
  }
}
