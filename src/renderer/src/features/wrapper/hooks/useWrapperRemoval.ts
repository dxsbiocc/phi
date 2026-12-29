import { useCallback, useState } from 'react'

import type { SnackbarSeverity } from '../../../components/AppSnackbarCard'
import type { WrapperRemovalPreview } from '../../../../../shared/packageManagerTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import { runResourceUninstallInBackground } from '../../jobs/hooks/useBackgroundJobsData'
import { wrapperCopy } from '../lib/wrapperCopy'
import { useWrapperPackageRemoval } from './useWrapperPackageRemoval'

export interface PendingWrapperGroupRemoval {
  key: string
  suite: string
  previews: WrapperRemovalPreview[]
}

export interface WrapperRemovalFlow {
  /** The package the user asked to remove, once its consequences are known. */
  pending: WrapperRemovalPreview | null
  /** Multi-package tool family removal preview, when removing a suite from the sidebar. */
  pendingSuite: PendingWrapperGroupRemoval | null
  /** The package or group key whose preview or removal is in flight, for row busy state. */
  busyId: string | null
  removing: boolean
  /** Why the preview or removal failed; only used when the caller has no snackbar. */
  error: string | null
  clearError: () => void
  /** Load what removing this package would do, then show the confirmation. */
  request: (id: string) => Promise<void>
  /** Load removal previews for a tool group (single package or multi-package suite). */
  requestGroup: (key: string, suite: string, packageIds: readonly string[]) => Promise<void>
  cancel: () => void
  /** Removes the pending package and its enabled dependents; true when it succeeded. */
  confirm: () => Promise<boolean>
  /** Removes every package in the pending suite; true when it succeeded. */
  confirmSuite: () => Promise<boolean>
}

/** Preview, confirm, then remove a wrapper package or tool suite (and switch off enabled dependents). */
export function useWrapperRemoval(
  afterRemove: () => Promise<void> | void,
  onNotify?: (message: string, severity?: SnackbarSeverity) => void
): WrapperRemovalFlow {
  const [pending, setPending] = useState<WrapperRemovalPreview | null>(null)
  const [pendingSuite, setPendingSuite] = useState<PendingWrapperGroupRemoval | null>(null)
  const [previewingId, setPreviewingId] = useState<string | null>(null)
  const [removingPackageId, setRemovingPackageId] = useState<string | null>(null)
  const [removingSuiteKey, setRemovingSuiteKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const reportError = useCallback(
    (message: string): void => {
      if (onNotify) onNotify(message, 'error')
      else setError(message)
    },
    [onNotify]
  )
  const removal = useWrapperPackageRemoval(afterRemove, reportError)
  const { remove, isRemoving } = removal

  const request = useCallback(
    async (id: string): Promise<void> => {
      if (previewingId) return
      setPreviewingId(id)
      setError(null)
      try {
        setPending(await window.api.previewWrapperRemoval(id))
      } catch (cause) {
        reportError(formatUserFacingError(cause, wrapperCopy.removePackagePreviewFailed))
      } finally {
        setPreviewingId(null)
      }
    },
    [previewingId, reportError]
  )

  const requestGroup = useCallback(
    async (key: string, suite: string, packageIds: readonly string[]): Promise<void> => {
      if (packageIds.length === 0) return
      if (packageIds.length === 1) {
        await request(packageIds[0])
        return
      }
      if (previewingId) return
      setPreviewingId(key)
      setError(null)
      try {
        const previews: WrapperRemovalPreview[] = []
        for (const packageId of packageIds) {
          previews.push(await window.api.previewWrapperRemoval(packageId))
        }
        setPendingSuite({ key, suite, previews })
      } catch (cause) {
        reportError(formatUserFacingError(cause, wrapperCopy.removePackagePreviewFailed))
      } finally {
        setPreviewingId(null)
      }
    },
    [previewingId, reportError, request]
  )

  const cancel = useCallback((): void => {
    setPending(null)
    setPendingSuite(null)
    setError(null)
  }, [])

  const confirm = useCallback(async (): Promise<boolean> => {
    if (!pending) return false
    const target = pending
    setPending(null)
    setRemovingPackageId(target.id)
    try {
      return await runResourceUninstallInBackground({
        targetKind: 'wrapper',
        targetId: target.id,
        title: target.name,
        run: async () => {
          const removed = await remove(target.id)
          if (!removed) throw new Error(wrapperCopy.removePackagePreviewFailed)
          if (onNotify) onNotify(wrapperCopy.removedPackage(target.name), 'success')
        }
      })
    } finally {
      setRemovingPackageId(null)
    }
  }, [onNotify, pending, remove])

  const confirmSuite = useCallback(async (): Promise<boolean> => {
    if (!pendingSuite) return false
    const target = pendingSuite
    setPendingSuite(null)
    setRemovingSuiteKey(target.key)
    try {
      return await runResourceUninstallInBackground({
        targetKind: 'wrapper',
        targetId: target.key,
        title: target.suite,
        run: async () => {
          for (const preview of target.previews) {
            const removed = await remove(preview.id)
            if (!removed) throw new Error(wrapperCopy.removePackagePreviewFailed)
          }
          if (onNotify) onNotify(wrapperCopy.removedPackage(target.suite), 'success')
        }
      })
    } finally {
      setRemovingSuiteKey(null)
    }
  }, [onNotify, pendingSuite, remove])

  const removing = Boolean(
    removingPackageId || removingSuiteKey || (pending && isRemoving(pending.id))
  )
  const busyId =
    previewingId ?? removingPackageId ?? removingSuiteKey ?? (removing && pending ? pending.id : null)
  const clearError = useCallback(() => setError(null), [])
  return {
    pending,
    pendingSuite,
    busyId,
    removing,
    error,
    clearError,
    request,
    requestGroup,
    cancel,
    confirm,
    confirmSuite
  }
}
