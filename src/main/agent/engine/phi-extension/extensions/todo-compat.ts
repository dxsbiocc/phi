import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import { isRecord } from '../lib/common'

const INITIAL_TODO_STATUSES = new Set(['pending', 'in_progress'])

function parseTodoEntry(entry: unknown): { content: string; status?: string } | undefined {
  if (typeof entry === 'string') {
    const content = entry.trim()
    return content ? { content } : undefined
  }
  if (!isRecord(entry) || typeof entry.content !== 'string') return undefined
  const content = entry.content.trim()
  if (!content) return undefined
  const status = typeof entry.status === 'string' ? entry.status.trim() : undefined
  return status ? { content, status } : { content }
}

/**
 * Translates common TodoWrite-style `{ todos: [{ content, status }, ...] }`
 * calls into OMP's native `{ op: 'init', items: [...] }` shape when every task
 * is still open (`pending` / `in_progress` / unspecified).
 *
 * Calls that include settled statuses (`completed`, `abandoned`, `blocked`) are
 * left untouched so OMP's schema error prompts the model to use `done`/`drop`/
 * `block` instead of silently resetting completed tasks to `pending`.
 */
export function rewriteTodoInput(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input) || input.op !== undefined || !Array.isArray(input.todos)) return undefined
  if (input.todos.length === 0) return undefined

  const items: string[] = []
  const seen = new Set<string>()
  for (const raw of input.todos) {
    const parsed = parseTodoEntry(raw)
    if (!parsed) return undefined
    if (parsed.status && !INITIAL_TODO_STATUSES.has(parsed.status)) return undefined
    if (!seen.has(parsed.content)) {
      seen.add(parsed.content)
      items.push(parsed.content)
    }
  }
  if (items.length === 0) return undefined

  const phase =
    typeof input.phase === 'string' && input.phase.trim() ? input.phase.trim() : undefined
  return {
    op: 'init',
    ...(phase ? { phase } : {}),
    items
  }
}

/**
 * Compatibility extension that rewrites initial `todo({ todos: [...] })` calls
 * into OMP's `op: "init"` format before execution.
 */
export function createTodoCompatExtension(): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', (event) => {
      if (event.toolName !== 'todo') return undefined
      const rewritten = rewriteTodoInput(event.input)
      return rewritten ? { input: rewritten } : undefined
    })
  }
}
