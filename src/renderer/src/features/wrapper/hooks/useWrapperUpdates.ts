import { useCallback, useMemo, useSyncExternalStore } from 'react'

import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import type { SnackbarSeverity } from '../../../components/AppSnackbarCard'
import { useAvailableWrapperUpdates } from '../../messages/hooks/useMessages'
import { wrapperCopy } from '../lib/wrapperCopy'

export interface UseWrapperUpdatesResult {
  updates: readonly PackageUpdateView[]
  updatesById: ReadonlyMap<string, PackageUpdateView>
  updatingPackageId: string | null
  updatingAll: boolean
  updatePackage: (packageId: string) => Promise<boolean>
  updateAll: () => Promise<boolean>
}

interface WrapperMutationState {
  updatingPackageId: string | null
  updatingAll: boolean
}

/**
 * Module-scoped shared mutation state so WrapperSidebar and WrapperDetail
 * always observe the exact same in-flight update lock and busy indicators.
 */
let mutationState: WrapperMutationState = {
  updatingPackageId: null,
  updatingAll: false
}
const mutationListeners = new Set<() => void>()

function setMutationState(next: WrapperMutationState): void {
  mutationState = next
  for (const listener of mutationListeners) listener()
}

function subscribeMutationState(listener: () => void): () => void {
  mutationListeners.add(listener)
  return () => {
    mutationListeners.delete(listener)
  }
}

function getMutationState(): WrapperMutationState {
  return mutationState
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
  const { updates, refreshPackageUpdates } = useAvailableWrapperUpdates()
  const { updatingPackageId, updatingAll } = useSyncExternalStore(
    subscribeMutationState,
    getMutationState,
    getMutationState
  )

  const updatesById = useMemo(
    () => new Map(updates.map((item) => [item.id, item])),
    [updates]
  )

  const updatePackage = useCallback(
    async (packageId: string): Promise<boolean> => {
      if (mutationState.updatingAll || mutationState.updatingPackageId) return false
      const api = typeof window === 'undefined' ? undefined : window.api
      if (typeof api?.applyPackageUpdate !== 'function') return false
      setMutationState({ updatingPackageId: packageId, updatingAll: false })
      try {
        await api.applyPackageUpdate('wrapper', packageId)
        await Promise.all([refreshPackageUpdates(), onRefresh?.()])
        onNotify?.(wrapperCopy.updatedWrappersSuccess(1), 'success')
        return true
      } catch (error) {
        const message =
          error instanceof Error && error.message ? error.message : wrapperCopy.updateFailed
        onNotify?.(message, 'error')
        return false
      } finally {
        setMutationState({ updatingPackageId: null, updatingAll: false })
      }
    },
    [onNotify, onRefresh, refreshPackageUpdates]
  )

  const updateAll = useCallback(async (): Promise<boolean> => {
    if (mutationState.updatingAll || mutationState.updatingPackageId || updates.length === 0) {
      return false
    }
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.applyAllPackageUpdates !== 'function') return false
    const targetCount = updates.length
    setMutationState({ updatingPackageId: null, updatingAll: true })
    try {
      await api.applyAllPackageUpdates('wrapper')
      await Promise.all([refreshPackageUpdates(), onRefresh?.()])
      onNotify?.(wrapperCopy.updatedWrappersSuccess(targetCount), 'success')
      return true
    } catch (error) {
      // Partial batch updates may have already committed earlier packages to disk;
      // refresh so the sidebar, detail view, and message badge stay in sync.
      await Promise.all([refreshPackageUpdates(), onRefresh?.()]).catch(() => undefined)
      const message =
        error instanceof Error && error.message ? error.message : wrapperCopy.updateFailed
      onNotify?.(message, 'error')
      return false
    } finally {
      setMutationState({ updatingPackageId: null, updatingAll: false })
    }
  }, [onNotify, onRefresh, refreshPackageUpdates, updates.length])

  return {
    updates,
    updatesById,
    updatingPackageId,
    updatingAll,
    updatePackage,
    updateAll
  }
}
