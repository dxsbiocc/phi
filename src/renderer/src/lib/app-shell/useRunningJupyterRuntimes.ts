import { useEffect, useMemo, useState } from 'react'
import type { AnalysisJupyterRuntimeStatus } from '../../types'
import { areRuntimeStatusesEqual } from '../../features/runtime/lib/runtimeGroups'

/** A poll joins an in-flight read. An explicit invalidation during a read needs
 * a trailing read to observe the change, but concurrent invalidations share it. */
export function createJupyterRuntimeStatusRefresh(
  read: () => Promise<AnalysisJupyterRuntimeStatus[]>,
  publish: (statuses: AnalysisJupyterRuntimeStatus[]) => void
): { poll: () => Promise<void>; refresh: () => Promise<void> } {
  let previousStatuses: AnalysisJupyterRuntimeStatus[] = []
  let active: Promise<void> | undefined
  let trailing: Promise<void> | undefined
  const poll = (): Promise<void> => {
    if (active) return active
    const request = Promise.resolve()
      .then(read)
      .then((statuses) => {
        if (areRuntimeStatusesEqual(previousStatuses, statuses)) return
        previousStatuses = statuses
        publish(statuses)
      })
      .catch(() => {
        // Keep the last successful entries during a temporary IPC failure.
      })
      .finally(() => {
        active = undefined
      })
    active = request
    return request
  }
  const refresh = (): Promise<void> => {
    if (!active) return poll()
    trailing ??= active.then(() => {
      trailing = undefined
      return poll()
    })
    return trailing
  }
  return { poll, refresh }
}

/** Owns the runtime sidebar's global status read, independent of other shell state. */
export function useRunningJupyterRuntimes(
  read: () => Promise<AnalysisJupyterRuntimeStatus[]>,
  open: boolean
): {
  runningJupyterRuntimes: AnalysisJupyterRuntimeStatus[]
  refreshRunningJupyterRuntimes: () => Promise<void>
} {
  const [runningJupyterRuntimes, setRunningJupyterRuntimes] = useState<
    AnalysisJupyterRuntimeStatus[]
  >([])
  const { poll, refresh } = useMemo(
    () => createJupyterRuntimeStatusRefresh(read, setRunningJupyterRuntimes),
    [read]
  )
  useEffect(() => {
    if (!open) return
    void refresh()
    const pollIfVisible = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void poll()
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') void poll()
    }
    const interval = window.setInterval(pollIfVisible, 2500)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [open, poll, refresh])
  return { runningJupyterRuntimes, refreshRunningJupyterRuntimes: refresh }
}
