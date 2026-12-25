import { useEffect, useState } from 'react'

export const CATALOG_SKELETON_DELAY_MS = 130

/**
 * Delays showing loading skeletons so fast local IPC / cached loads never flash
 * a single skeleton frame, while immediately hiding as soon as loading ends.
 */
export function useDelayedLoading(active: boolean, delayMs = CATALOG_SKELETON_DELAY_MS): boolean {
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (!active) return undefined
    const timer = window.setTimeout(() => setReady(true), delayMs)
    return () => {
      window.clearTimeout(timer)
      setReady(false)
    }
  }, [active, delayMs])

  return active && ready
}
