import { createContext, useCallback, useContext, useState } from 'react'

/**
 * Lightweight per-tab/per-session UI view state store.
 *
 * Stores only tiny primitive view state (entries whose expanded state differs from default)
 * so inactive tabs can freely unmount their heavy DOM trees without losing user state.
 */
export class TabViewStateStore {
  private readonly expandedByScope = new Map<string, Map<string, boolean>>()

  getExpanded(scopeKey: string, itemKey: string): boolean | undefined {
    return this.expandedByScope.get(scopeKey)?.get(itemKey)
  }

  isExpanded(scopeKey: string, itemKey: string): boolean {
    return this.getExpanded(scopeKey, itemKey) === true
  }

  setExpanded(scopeKey: string, itemKey: string, expanded: boolean, defaultExpanded = false): void {
    if (expanded === defaultExpanded) {
      const map = this.expandedByScope.get(scopeKey)
      if (!map) return
      map.delete(itemKey)
      if (map.size === 0) {
        this.expandedByScope.delete(scopeKey)
      }
      return
    }
    let map = this.expandedByScope.get(scopeKey)
    if (!map) {
      map = new Map<string, boolean>()
      this.expandedByScope.set(scopeKey, map)
    }
    map.set(itemKey, expanded)
  }

  deleteScope(scopeKey: string): void {
    this.expandedByScope.delete(scopeKey)
  }

  clear(): void {
    this.expandedByScope.clear()
  }

  get scopeCount(): number {
    return this.expandedByScope.size
  }

  expandedCount(scopeKey: string): number {
    return this.expandedByScope.get(scopeKey)?.size ?? 0
  }
}

export type ExpandedStateContextValue = {
  scopeKey: string
  store: TabViewStateStore
}

export const ExpandedStateContext = createContext<ExpandedStateContextValue | null>(null)

/**
 * Drop-in replacement for `useState(defaultExpanded)` in collapsible UI rows.
 *
 * Persists user-toggled expansion in the nearest `ExpandedStateProvider` so switching tabs
 * or scrolling items out of a virtualized list preserves expansion without keeping DOM alive.
 * Falls back transparently to local `useState` when rendered outside a provider.
 */
export function usePersistedExpanded(
  itemKey: string | undefined,
  defaultExpanded = false
): [boolean, (next: boolean | ((current: boolean) => boolean)) => void] {
  const ctx = useContext(ExpandedStateContext)
  const scopeKey = ctx?.scopeKey
  const store = ctx?.store
  const lookupKey = scopeKey && store && itemKey ? `${scopeKey}\0${itemKey}` : null

  const readStored = (): boolean => {
    if (scopeKey && store && itemKey) {
      const stored = store.getExpanded(scopeKey, itemKey)
      return stored !== undefined ? stored : defaultExpanded
    }
    return defaultExpanded
  }

  const [state, setState] = useState<{ key: string | null; value: boolean }>(() => ({
    key: lookupKey,
    value: readStored()
  }))

  // Render-phase sync when scopeKey or itemKey changes (no effect cascade).
  let currentValue = state.value
  if (state.key !== lookupKey) {
    currentValue = readStored()
    setState({ key: lookupKey, value: currentValue })
  }

  const setExpanded = useCallback(
    (next: boolean | ((current: boolean) => boolean)): void => {
      const base =
        scopeKey && store && itemKey
          ? (store.getExpanded(scopeKey, itemKey) ?? defaultExpanded)
          : currentValue
      const resolved = typeof next === 'function' ? next(base) : next
      if (scopeKey && store && itemKey) {
        store.setExpanded(scopeKey, itemKey, resolved, defaultExpanded)
      }
      setState({ key: lookupKey, value: resolved })
    },
    [currentValue, defaultExpanded, itemKey, lookupKey, scopeKey, store]
  )

  return [currentValue, setExpanded]
}
