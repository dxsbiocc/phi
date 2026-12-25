import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

export type WarmableSurfaceId =
  | 'session-search'
  | 'settings'
  | 'new-project'
  | 'add-provider'
  | 'side-panel'
  | 'skill-catalog'
  | 'phi-plugin-catalog'

export interface MountOnFirstOpenOptions {
  warmAfterIdleMs?: number
  surfaceId?: WarmableSurfaceId
}

const warmedSurfaces = new Set<WarmableSurfaceId>()
const warmListeners = new Map<WarmableSurfaceId, Set<() => void>>()

/**
 * Signals an unmounted retained surface (dialog or side-panel shell) to mount
 * in its closed/hidden state once its code chunk is already resident in memory
 * (e.g. on pointerenter, focus, or pointerdown during the ~70ms press-to-release
 * window), preserving WCAG 2.5.2 pointer cancellation while cutting click-open
 * latency to ~1–2ms.
 */
export function requestSurfaceWarmMount(id: WarmableSurfaceId): void {
  if (typeof window === 'undefined' || warmedSurfaces.has(id)) return
  warmedSurfaces.add(id)
  const listeners = warmListeners.get(id)
  if (!listeners) return
  for (const listener of listeners) listener()
}

const getServerWarmSnapshot = (): boolean => false

/**
 * Defers mounting heavy dialogs/panels until their first open, an explicit
 * intent warm signal (`requestSurfaceWarmMount`), or an optional background
 * idle warm-up delay, then keeps them mounted so the very first user click
 * opens in ~1–3ms instead of paying a cold React + Emotion + Portal mount tax.
 */
export function useMountOnFirstOpen(
  open: boolean,
  options?: number | MountOnFirstOpenOptions
): boolean {
  const warmAfterIdleMs = typeof options === 'number' ? options : options?.warmAfterIdleMs
  const surfaceId = typeof options === 'object' ? options?.surfaceId : undefined

  const subscribe = useCallback(
    (onStoreChange: () => void): (() => void) => {
      if (!surfaceId || typeof window === 'undefined') return () => {}
      let set = warmListeners.get(surfaceId)
      if (!set) {
        set = new Set()
        warmListeners.set(surfaceId, set)
      }
      set.add(onStoreChange)
      return () => {
        set?.delete(onStoreChange)
      }
    },
    [surfaceId]
  )

  const externallyWarmed = useSyncExternalStore(
    subscribe,
    () => (surfaceId !== undefined ? warmedSurfaces.has(surfaceId) : false),
    getServerWarmSnapshot
  )

  const [mounted, setMounted] = useState(open)
  if (open && !mounted) setMounted(true)

  const isMounted = mounted || externallyWarmed

  useEffect(() => {
    if (isMounted || warmAfterIdleMs === undefined || typeof window === 'undefined') return
    let cancelled = false
    let idleId: number | null = null
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    const timer = window.setTimeout(() => {
      if (cancelled) return
      const commitMount = (): void => {
        if (cancelled) return
        if (surfaceId) {
          requestSurfaceWarmMount(surfaceId)
        } else {
          setMounted(true)
        }
      }
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(commitMount, { timeout: 1200 })
      } else {
        commitMount()
      }
    }, warmAfterIdleMs)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      if (idleId !== null) win.cancelIdleCallback?.(idleId)
    }
  }, [isMounted, surfaceId, warmAfterIdleMs])

  return isMounted
}
