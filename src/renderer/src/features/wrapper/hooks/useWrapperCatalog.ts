import { useCallback, useEffect, useRef, useState } from 'react'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { WrapperCompositionCatalogItem } from '../../../../../shared/wrapperCompositionManifestTypes'
import type { WrapperRun } from '../../../../../shared/wrapperTypes'
import { retainSelectedCatalogId } from '../../../lib/catalogSelection'
import {
  refreshBackgroundWrapperRuns,
  useBackgroundWrapperRuns
} from '../../jobs/hooks/useBackgroundJobsData'

export type WrapperCatalogCoreState = Omit<WrapperCatalogState, 'runs'>

export type WrapperCatalogState = {
  catalog: WrapperCompositionCatalogItem[]
  runs: WrapperRun[]
  selectedWrapperId: string | null
  isLoadingWrappers: boolean
  wrapperError: string | null
  packageEnablementBusy: boolean
  busyPackageId: string | null
  setSelectedWrapperId: (id: string | null) => void
  refreshWrappers: () => Promise<void>
  refreshWrappersForNavigation: () => Promise<void>
  /** Reloads only the run list — no loading flag, no catalog swap, so nothing but the run views re-render. */
  refreshRuns: () => Promise<void>
  cancelWrapperRun: (runId: string) => Promise<void>
  exportWrapperReproducibility: (runId: string) => Promise<void>
  setPackageEnabled: (packageId: string, enabled: boolean) => Promise<boolean>
}

async function refreshRuns(): Promise<void> {
  try {
    await refreshBackgroundWrapperRuns()
  } catch {
    // A failed quiet refresh keeps the runs already shown.
  }
}

async function reportWrapperError(
  operation: () => Promise<unknown>,
  setError: (message: string) => void
): Promise<void> {
  try {
    await operation()
  } catch (error) {
    setError(formatUserFacingError(error))
  }
}

/**
 * Reads package-aware composition entries from the assembled wrapper tree
 * plus user-authored entries under `wrappers/custom/`. Disabled entries stay
 * in this renderer catalog with a reason, while agent tools receive only the
 * available subset from the same discovery layer.
 */
export function useWrapperCatalogCore(): WrapperCatalogCoreState {
  const [catalog, setCatalog] = useState<WrapperCompositionCatalogItem[]>([])
  const [selectedWrapperId, setSelectedWrapperId] = useState<string | null>(null)
  const [isLoadingWrappers, setIsLoadingWrappers] = useState(true)
  const [wrapperError, setWrapperError] = useState<string | null>(null)
  const [busyPackageId, setBusyPackageId] = useState<string | null>(null)
  const mutationRef = useRef<string | null>(null)
  const requestRef = useRef(0)
  const navRefreshRef = useRef<Promise<void> | null>(null)

  const loadWrappers = useCallback(async (forceRuns = true): Promise<void> => {
    const request = ++requestRef.current
    const [catalogList] = await Promise.all([
      window.api.listWrapperCompositionCatalog(),
      refreshBackgroundWrapperRuns(forceRuns)
    ])
    if (request !== requestRef.current) return
    setCatalog(catalogList)
    setSelectedWrapperId((current) => retainSelectedCatalogId(current, catalogList))
  }, [])

  const refreshWrappersForNavigation = useCallback((): Promise<void> => {
    if (navRefreshRef.current) return navRefreshRef.current
    const promise = loadWrappers(false)
      .catch((err) => {
        setWrapperError(formatUserFacingError(err))
      })
      .finally(() => {
        if (navRefreshRef.current === promise) navRefreshRef.current = null
      })
    navRefreshRef.current = promise
    return promise
  }, [loadWrappers])

  const refreshWrappers = useCallback(
    async (forceRuns = true): Promise<void> => {
      setIsLoadingWrappers(true)
      setWrapperError(null)
      try {
        await loadWrappers(forceRuns)
      } catch (err) {
        setWrapperError(formatUserFacingError(err))
      } finally {
        setIsLoadingWrappers(false)
      }
    },
    [loadWrappers]
  )

  const exportWrapperReproducibility = useCallback(
    (runId: string) =>
      reportWrapperError(() => window.api.exportWrapperReproducibility(runId), setWrapperError),
    []
  )

  const cancelWrapperRun = useCallback(
    (runId: string) =>
      reportWrapperError(() => window.api.cancelWrapperRun(runId), setWrapperError),
    []
  )

  const setPackageEnabled = useCallback(
    async (packageId: string, enabled: boolean): Promise<boolean> => {
      if (mutationRef.current) return false
      mutationRef.current = packageId
      setBusyPackageId(packageId)
      setWrapperError(null)
      try {
        await window.api.setEnablement(`wrapper:${packageId}`, enabled, { type: 'global' })
        await loadWrappers()
        return true
      } catch (err) {
        setWrapperError(formatUserFacingError(err))
        return false
      } finally {
        mutationRef.current = null
        setBusyPackageId(null)
      }
    },
    [loadWrappers]
  )

  useEffect(() => {
    // The shared job store already loads its Wrapper snapshot on retention. Defer
    // initial catalog enrichment until idle so cold-start paint stays uncontested.
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(() => void refreshWrappers(false), { timeout: 500 })
      return () => window.cancelIdleCallback(handle)
    }
    void Promise.resolve().then(() => refreshWrappers(false))
    return undefined
  }, [refreshWrappers])

  useEffect(() => {
    if (typeof window.api.onPackageResourcesChanged !== 'function') return undefined
    return window.api.onPackageResourcesChanged(() => {
      void loadWrappers(false).catch(() => undefined)
    })
  }, [loadWrappers])

  return {
    catalog,
    selectedWrapperId,
    isLoadingWrappers,
    wrapperError,
    packageEnablementBusy: busyPackageId !== null,
    busyPackageId,
    setSelectedWrapperId,
    refreshWrappers,
    refreshWrappersForNavigation,
    refreshRuns,
    cancelWrapperRun,
    exportWrapperReproducibility,
    setPackageEnabled
  }
}

export function useWrapperCatalog(): WrapperCatalogState {
  const core = useWrapperCatalogCore()
  const runs = useBackgroundWrapperRuns()
  return {
    ...core,
    runs
  }
}
