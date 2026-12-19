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

export function normalizeTodoOpAlias(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input) || typeof input.op !== 'string') return undefined
  if (Array.isArray(input.todos)) return undefined
  const normalizedOp = input.op.trim().toLowerCase()
  if (TODOS_ARRAY_OPS.has(normalizedOp) && Array.isArray(input.items)) return undefined
  const alias = TODO_OP_ALIASES[normalizedOp]
  if (!alias) return undefined
  return { ...input, op: alias }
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

/**
 * Compatibility extension that bridges TodoWrite-style `todo({ todos: [...] })`
 * calls into OMP's native todo state:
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

    pi.on('tool_call', (event, ctx) => {
      if (event.toolName !== 'todo') return undefined

      const idMap = getIdMap(ctx)
      const existing = options.getTodoPhases?.(ctx)
      const hasExisting =
        Array.isArray(existing) &&
        existing.some((p) => isRecord(p) && Array.isArray(p.tasks) && p.tasks.length > 0)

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
      const opAliasRewrite = normalizeTodoOpAlias(event.input)
      if (opAliasRewrite) {
        return { input: opAliasRewrite }
      }
      return undefined
    })
  }
}
