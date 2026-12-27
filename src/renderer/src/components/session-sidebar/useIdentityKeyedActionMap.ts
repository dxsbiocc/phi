import { useMemo, useRef } from 'react'

/**
 * Memoizes per-row bound action objects keyed by item identity (`item === cached.item`)
 * and dependency tuple equality, so updating one row in a list preserves stable callback
 * object identity for all unchanged sibling rows and keeps `React.memo` effective.
 */
export function useIdentityKeyedActionMap<TItem, TActions>(
  items: readonly TItem[],
  getKey: (item: TItem) => string,
  buildActions: (item: TItem) => TActions,
  deps: readonly unknown[]
): Map<string, TActions> {
  const cacheRef = useRef<{
    items: readonly TItem[]
    deps: readonly unknown[]
    entries: Map<string, { item: TItem; actions: TActions }>
    map: Map<string, TActions>
  } | null>(null)

  /* eslint-disable react-hooks/refs -- Intentional render-time incremental cache to preserve per-row action callback identity. */
  return useMemo(() => {
    const prev = cacheRef.current
    const depsSame =
      prev !== null &&
      prev.deps.length === deps.length &&
      prev.deps.every((dep, idx) => Object.is(dep, deps[idx]))
    if (prev !== null && depsSame && prev.items === items) {
      return prev.map
    }

    const nextEntries = new Map<string, { item: TItem; actions: TActions }>()
    const result = new Map<string, TActions>()

    for (const item of items) {
      const key = getKey(item)
      const cached = depsSame ? prev?.entries.get(key) : undefined
      const actions = cached && cached.item === item ? cached.actions : buildActions(item)
      nextEntries.set(key, { item, actions })
      result.set(key, actions)
    }

    cacheRef.current = { items, deps, entries: nextEntries, map: result }
    return result
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, deps])
  /* eslint-enable react-hooks/refs */
}
