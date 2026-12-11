import { useMemo, type ReactNode } from 'react'
import { ExpandedStateContext, type TabViewStateStore } from './tabViewState'

export function ExpandedStateProvider({
  scopeKey,
  store,
  children
}: {
  scopeKey?: string
  store?: TabViewStateStore
  children: ReactNode
}): ReactNode {
  const value = useMemo(() => (scopeKey && store ? { scopeKey, store } : null), [scopeKey, store])
  return <ExpandedStateContext.Provider value={value}>{children}</ExpandedStateContext.Provider>
}
