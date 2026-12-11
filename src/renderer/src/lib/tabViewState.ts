import { createContext, useCallback, useContext, useState } from 'react'

/**
 * Lightweight per-tab/per-session UI view state store.
 *
 * Stores only tiny primitive view state (IDs of explicitly expanded collapsible items)
 * so inactive tabs can freely unmount their heavy DOM trees without losing user state.
 */
export class TabViewStateStore {
  private readonly expandedByScope = new Map<string, Set<string>>()

  isExpanded(scopeKey: string, itemKey: string): boolean {
    return this.expandedByScope.get(scopeKey)?.has(itemKey) ?? false
  }

  setExpanded(scopeKey: string, itemKey: string, expanded: boolean): void {
    if (expanded) {
      let set = this.expandedByScope.get(scopeKey)
      if (!set) {
        set = new Set<string>()
        this.expandedByScope.set(scopeKey, set)
      }
      set.add(itemKey)
      return
    }
    const set = this.expandedByScope.get(scopeKey)
    if (!set) return
    set.delete(itemKey)
    if (set.size === 0) {
      this.expandedByScope.delete(scopeKey)
    }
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
 * Persists user-expanded state in the nearest `ExpandedStateProvider` so switching tabs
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

  const readStored = (): boolean =>
    scopeKey && store && itemKey
      ? store.isExpanded(scopeKey, itemKey) || defaultExpanded
      : defaultExpanded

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
      setState((prev) => {
        const resolved = typeof next === 'function' ? next(prev.value) : next
        if (scopeKey && store && itemKey) {
          store.setExpanded(scopeKey, itemKey, resolved)
        }
        return { key: lookupKey, value: resolved }
      })
    },
    [itemKey, lookupKey, scopeKey, store]
  )

  return [currentValue, setExpanded]
}
