import { useCallback, useMemo, useState } from 'react'

import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import type { SnackbarSeverity } from '../../../components/AppSnackbarCard'
import { useMessages } from '../../messages/hooks/useMessages'
import { wrapperCopy } from '../lib/wrapperCopy'

export interface UseWrapperUpdatesResult {
  updates: PackageUpdateView[]
  updatesById: ReadonlyMap<string, PackageUpdateView>
  updatingPackageId: string | null
  updatingAll: boolean
  updatePackage: (packageId: string) => Promise<boolean>
  updateAll: () => Promise<boolean>
}

/**
 * Single source of truth for Wrapper updates in the sidebar and detail view.
 * Reads from the shared MessagesStore so badge counts, banner, detail button,
 * and notifications stay in sync without duplicate polling.
 */
export function useWrapperUpdates(
  onRefresh?: () => Promise<void> | void,
  onNotify?: (message: string, severity?: SnackbarSeverity) => void
): UseWrapperUpdatesResult {
  const { packageUpdates, refreshPackageUpdates } = useMessages()
  const [updatingPackageId, setUpdatingPackageId] = useState<string | null>(null)
  const [updatingAll, setUpdatingAll] = useState(false)

  const updates = useMemo(
    () => packageUpdates.filter((item) => item.type === 'wrapper'),
    [packageUpdates]
  )

  const updatesById = useMemo(
    () => new Map(updates.map((item) => [item.id, item])),
    [updates]
  )

  const updatePackage = useCallback(
    async (packageId: string): Promise<boolean> => {
      if (updatingAll || updatingPackageId) return false
      const api = typeof window === 'undefined' ? undefined : window.api
      if (typeof api?.applyPackageUpdate !== 'function') return false
      setUpdatingPackageId(packageId)
      try {
        await api.applyPackageUpdate('wrapper', packageId)
        await Promise.all([refreshPackageUpdates(), onRefresh?.()])
        onNotify?.(wrapperCopy.updatedWrappersSuccess(1), 'success')
        return true
      } catch (error) {
        const message = error instanceof Error && error.message ? error.message : wrapperCopy.updateFailed
        onNotify?.(message, 'error')
        return false
      } finally {
        setUpdatingPackageId(null)
      }
    },
    [onNotify, onRefresh, refreshPackageUpdates, updatingAll, updatingPackageId]
  )

  const updateAll = useCallback(async (): Promise<boolean> => {
    if (updatingAll || updatingPackageId || updates.length === 0) return false
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.applyAllPackageUpdates !== 'function') return false
    const targetCount = updates.length
    setUpdatingAll(true)
    try {
      await api.applyAllPackageUpdates('wrapper')
      await Promise.all([refreshPackageUpdates(), onRefresh?.()])
      onNotify?.(wrapperCopy.updatedWrappersSuccess(targetCount), 'success')
      return true
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : wrapperCopy.updateFailed
      onNotify?.(message, 'error')
      return false
    } finally {
      setUpdatingAll(false)
    }
  }, [onNotify, onRefresh, refreshPackageUpdates, updates.length, updatingAll, updatingPackageId])

  return {
    updates,
    updatesById,
    updatingPackageId,
    updatingAll,
    updatePackage,
    updateAll
  }
}
