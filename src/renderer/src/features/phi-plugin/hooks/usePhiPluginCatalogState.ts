import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import { catalogPackages, loadContentCatalog } from '../../../lib/contentCatalog'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { PhiPluginCatalogEntry } from '../lib/phiPluginCatalog'

export interface UsePhiPluginCatalogStateInput {
  open: boolean
  installingIds: ReadonlySet<string>
  onChanged: () => Promise<void>
}

export interface PhiPluginCatalogState {
  entries: PhiPluginCatalogEntry[]
  updates: PackageUpdateView[]
  loading: boolean
  busyIds: ReadonlySet<string>
  error: string | null
  sourceNotice: string | null
  mountedRef: React.RefObject<boolean>
  setError: React.Dispatch<React.SetStateAction<string | null>>
  syncCatalog: (forceRefresh?: boolean) => Promise<void>
  refreshCatalog: () => Promise<void>
  beginLocalBusy: (id: string) => boolean
  endLocalBusy: (id: string) => void
}

/**
 * Isolates plugin catalog IPC loading, stale-request guarding, and local
 * in-flight mutation tracking from `PhiPluginCatalogDialog` presentation.
 */
export function usePhiPluginCatalogState({
  open,
  installingIds,
  onChanged
}: UsePhiPluginCatalogStateInput): PhiPluginCatalogState {
  const [entries, setEntries] = useState<PhiPluginCatalogEntry[]>([])
  const [updates, setUpdates] = useState<PackageUpdateView[]>([])
  const [settledForOpen, setSettledForOpen] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())
  const [error, setError] = useState<string | null>(null)
  const [sourceNotice, setSourceNotice] = useState<string | null>(null)
  const inFlightIdsRef = useRef<Set<string>>(new Set())
  const installingIdsRef = useRef(installingIds)
  const openRef = useRef(open)
  useLayoutEffect(() => {
    installingIdsRef.current = installingIds
    openRef.current = open
  }, [installingIds, open])
  const catalogRequestRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      catalogRequestRef.current += 1
    }
  }, [])

  const loading = (open && !settledForOpen) || manualRefreshing

  const syncCatalog = useCallback(async (forceRefresh = false): Promise<void> => {
    const request = ++catalogRequestRef.current
    const [catalog, availableUpdates] = await Promise.all([
      loadContentCatalog(window.api, { forceRefresh }),
      window.api.listPackageUpdates().catch(() => [])
    ])
    if (!mountedRef.current || request !== catalogRequestRef.current) return
    setEntries(
      catalogPackages(catalog.registries, 'plugin').map(({ entry, registry }) => ({
        ...entry,
        registryPath: registry.dir,
        registryLabel: registry.label ?? registry.id,
        trust: registry.trust
      }))
    )
    setUpdates(availableUpdates)
    setError(catalog.errors.join('\n') || null)
    setSourceNotice(catalog.notices.join('\n') || null)
  }, [])

  const refreshCatalog = useCallback(async (): Promise<void> => {
    if (loading) return
    setManualRefreshing(true)
    try {
      await Promise.all([syncCatalog(true), onChanged()])
    } catch (cause) {
      if (mountedRef.current && openRef.current) setError(formatUserFacingError(cause))
    } finally {
      if (mountedRef.current) {
        setManualRefreshing(false)
        setSettledForOpen(true)
      }
    }
  }, [loading, onChanged, syncCatalog])

  useEffect(() => {
    if (!open) {
      catalogRequestRef.current += 1
      queueMicrotask(() => {
        if (mountedRef.current && !openRef.current) {
          setSettledForOpen(false)
          setManualRefreshing(false)
        }
      })
      return
    }
    let active = true
    void syncCatalog()
      .catch((cause) => {
        if (active && mountedRef.current && openRef.current) {
          setError(formatUserFacingError(cause))
        }
      })
      .finally(() => {
        if (active && mountedRef.current && openRef.current) {
          setSettledForOpen(true)
        }
      })
    return () => {
      active = false
    }
  }, [open, syncCatalog])

  const beginLocalBusy = useCallback((id: string): boolean => {
    if (inFlightIdsRef.current.has(id) || installingIdsRef.current.has(id)) return false
    inFlightIdsRef.current.add(id)
    setBusyIds(new Set(inFlightIdsRef.current))
    return true
  }, [])

  const endLocalBusy = useCallback((id: string): void => {
    inFlightIdsRef.current.delete(id)
    if (mountedRef.current) setBusyIds(new Set(inFlightIdsRef.current))
  }, [])

  return {
    entries,
    updates,
    loading,
    busyIds,
    error,
    sourceNotice,
    mountedRef,
    setError,
    syncCatalog,
    refreshCatalog,
    beginLocalBusy,
    endLocalBusy
  }
}
