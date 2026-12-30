import { useMemo, useRef } from 'react'
import type { SessionSummary } from '../../types'

export interface SessionRowActions {
  readonly onSelect: () => void
  readonly onRename: (name: string) => void | Promise<void>
  readonly onDelete: () => void
  readonly onExport: () => void
  readonly onTogglePin: () => void
}

interface SessionRowActionHandlers {
  readonly onSelect: (session: SessionSummary) => void
  readonly onRename: (session: SessionSummary, name: string) => void | Promise<void>
  readonly onDelete: (session: SessionSummary) => void
  readonly onExport: (session: SessionSummary) => void
  readonly onTogglePin: (session: SessionSummary) => void
}

/**
 * Incrementally maintains per-session row callback objects keyed by `session.path`
 * and `session` identity so updating a single session preserves callback references
 * for all unchanged `SessionRow` siblings (O(1) re-render instead of O(N)).
 */
export function useSessionRowActionsByPath(
  sessions: readonly SessionSummary[],
  handlers: SessionRowActionHandlers,
  scopeKey?: string
): Map<string, SessionRowActions> {
  const cacheRef = useRef<{
    deps: readonly [
      typeof handlers.onSelect,
      typeof handlers.onRename,
      typeof handlers.onDelete,
      typeof handlers.onExport,
      typeof handlers.onTogglePin,
      string | undefined
    ]
    entries: Map<string, { session: SessionSummary; actions: SessionRowActions }>
  } | null>(null)

  /* eslint-disable react-hooks/refs -- Intentional render-time incremental cache to preserve per-session action callback identity. */
  return useMemo(() => {
    const prev = cacheRef.current
    const depsSame =
      prev !== null &&
      prev.deps[0] === handlers.onSelect &&
      prev.deps[1] === handlers.onRename &&
      prev.deps[2] === handlers.onDelete &&
      prev.deps[3] === handlers.onExport &&
      prev.deps[4] === handlers.onTogglePin &&
      prev.deps[5] === scopeKey
    const nextEntries = new Map<string, { session: SessionSummary; actions: SessionRowActions }>()
    const map = new Map<string, SessionRowActions>()
    for (const session of sessions) {
      const cached = depsSame ? prev.entries.get(session.path) : undefined
      const actions =
        cached && cached.session === session
          ? cached.actions
          : {
              onSelect: () => {
                handlers.onSelect(session)
              },
              onRename: (name: string) => handlers.onRename(session, name),
              onDelete: () => {
                handlers.onDelete(session)
              },
              onExport: () => {
                handlers.onExport(session)
              },
              onTogglePin: () => {
                handlers.onTogglePin(session)
              }
            }
      nextEntries.set(session.path, { session, actions })
      map.set(session.path, actions)
    }
    cacheRef.current = {
      deps: [
        handlers.onSelect,
        handlers.onRename,
        handlers.onDelete,
        handlers.onExport,
        handlers.onTogglePin,
        scopeKey
      ],
      entries: nextEntries
    }
    return map
  }, [
    handlers.onDelete,
    handlers.onExport,
    handlers.onRename,
    handlers.onSelect,
    handlers.onTogglePin,
    scopeKey,
    sessions
  ])
  /* eslint-enable react-hooks/refs */
}
