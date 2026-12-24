import { useState } from 'react'

/**
 * Defers mounting heavy dialogs/panels until their first open, then keeps them
 * mounted so subsequent opens stay instant.
 */
export function useMountOnFirstOpen(open: boolean): boolean {
  const [mounted, setMounted] = useState(open)
  if (open && !mounted) setMounted(true)
  return mounted
}
