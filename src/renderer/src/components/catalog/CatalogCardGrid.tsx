import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode
} from 'react'
import { Box } from '@mui/material'
import { prefersReducedMotion } from '../../lib/motionTokens'
import { catalogCardGridSx, catalogRevealSlotSx } from './catalogMotion'

interface RevealRegistry {
  attach: (node: HTMLElement) => void
  detach: (node: HTMLElement) => void
}

const CatalogRevealContext = createContext<RevealRegistry | null>(null)

function supportsIntersectionObserver(): boolean {
  return typeof window !== 'undefined' && typeof IntersectionObserver !== 'undefined'
}

function applyRevealState(node: HTMLElement, state: 'pending' | 'shown', delayMs?: number): void {
  if (typeof delayMs === 'number') {
    node.style.setProperty('--phi-reveal-delay', `${delayMs}ms`)
  } else {
    node.style.removeProperty('--phi-reveal-delay')
  }
  node.dataset.phiReveal = state
}

/**
 * Shared 2-column card grid for Plugins and MCP Connectors that drives:
 * 1. Viewport-aware scroll-reveal animations with a single IntersectionObserver
 *    scoped to the catalog's scroll container (one-shot reveal + immediate
 *    unobserve so observer work shrinks to zero).
 * 2. Delegated cursor-following radial glow with cached card bounding rects and
 *    rAF coalescing (zero React re-renders and zero per-mousemove reflows).
 */
export const CatalogCardGrid = memo(function CatalogCardGrid({
  active = true,
  children
}: {
  active?: boolean
  children: ReactNode
}): React.JSX.Element {
  const gridRef = useRef<HTMLDivElement>(null)
  const observerRef = useRef<IntersectionObserver | null>(null)
  const nodesRef = useRef<Set<HTMLElement>>(new Set())
  const revealedRef = useRef<WeakSet<HTMLElement>>(new WeakSet())
  const reducedMotionRef = useRef<boolean>(prefersReducedMotion())
  const activeRef = useRef<boolean>(active)
  useLayoutEffect(() => {
    activeRef.current = active
  }, [active])

  // Cached hover rect + rAF coalescing for 120Hz+ pointer movement without reflows.
  const hoveredCardRef = useRef<{ card: HTMLElement; rect: DOMRect } | null>(null)
  const pendingGlowRef = useRef<{ card: HTMLElement; x: number; y: number } | null>(null)
  const lastGlowRef = useRef<{ card: HTMLElement; x: string; y: string } | null>(null)
  const glowRafRef = useRef<number | null>(null)

  const invalidateHoveredRect = useCallback(() => {
    hoveredCardRef.current = null
    lastGlowRef.current = null
  }, [])

  const cancelPendingGlow = useCallback(() => {
    if (glowRafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(glowRafRef.current)
      glowRafRef.current = null
    }
    pendingGlowRef.current = null
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    reducedMotionRef.current = media.matches
    const handleChange = (event: MediaQueryListEvent): void => {
      reducedMotionRef.current = event.matches
    }
    media.addEventListener?.('change', handleChange)
    return () => {
      media.removeEventListener?.('change', handleChange)
    }
  }, [])

  const attach = useCallback((node: HTMLElement) => {
    nodesRef.current.add(node)

    if (!supportsIntersectionObserver() || reducedMotionRef.current) {
      revealedRef.current.add(node)
      applyRevealState(node, 'shown')
      return
    }

    if (!activeRef.current) {
      revealedRef.current.delete(node)
      applyRevealState(node, 'pending')
      return
    }

    if (revealedRef.current.has(node)) {
      applyRevealState(node, 'shown')
      return
    }

    applyRevealState(node, 'pending')
    observerRef.current?.observe(node)
  }, [])

  const detach = useCallback((node: HTMLElement) => {
    observerRef.current?.unobserve(node)
    nodesRef.current.delete(node)
    if (
      hoveredCardRef.current?.card.contains(node) ||
      node.contains(hoveredCardRef.current?.card ?? null)
    ) {
      hoveredCardRef.current = null
    }
  }, [])

  useEffect(() => {
    const connectedNodes: HTMLElement[] = []
    for (const node of [...nodesRef.current]) {
      if (node.isConnected) {
        connectedNodes.push(node)
      } else {
        nodesRef.current.delete(node)
      }
    }

    if (!supportsIntersectionObserver() || reducedMotionRef.current) {
      for (const node of connectedNodes) {
        revealedRef.current.add(node)
        applyRevealState(node, 'shown')
      }
      return undefined
    }

    if (!active) {
      observerRef.current?.disconnect()
      observerRef.current = null
      invalidateHoveredRect()
      cancelPendingGlow()
      for (const node of connectedNodes) {
        revealedRef.current.delete(node)
        applyRevealState(node, 'pending')
      }
      return undefined
    }

    const scrollRoot =
      gridRef.current?.closest<HTMLElement>('[data-phi-catalog-scroll-root="true"]') ?? null

    const observer = new IntersectionObserver(
      (entries) => {
        const entering = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => {
            const topDiff = a.boundingClientRect.top - b.boundingClientRect.top
            if (Math.abs(topDiff) > 4) return topDiff
            return a.boundingClientRect.left - b.boundingClientRect.left
          })

        entering.forEach((entry, batchIndex) => {
          const target = entry.target as HTMLElement
          if (revealedRef.current.has(target)) return
          revealedRef.current.add(target)
          applyRevealState(target, 'shown', Math.min(batchIndex, 10) * 48)
          observer.unobserve(target)
        })
      },
      {
        root: scrollRoot,
        rootMargin: '0px 0px -28px 0px',
        threshold: 0.14
      }
    )

    observerRef.current = observer
    for (const node of connectedNodes) {
      if (revealedRef.current.has(node)) {
        applyRevealState(node, 'shown')
      } else {
        applyRevealState(node, 'pending')
        observer.observe(node)
      }
    }

    scrollRoot?.addEventListener('scroll', invalidateHoveredRect, { passive: true })
    window.addEventListener('resize', invalidateHoveredRect, { passive: true })

    return () => {
      observer.disconnect()
      if (observerRef.current === observer) {
        observerRef.current = null
      }
      scrollRoot?.removeEventListener('scroll', invalidateHoveredRect)
      window.removeEventListener('resize', invalidateHoveredRect)
      invalidateHoveredRect()
      cancelPendingGlow()
    }
  }, [active, cancelPendingGlow, invalidateHoveredRect])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (reducedMotionRef.current) return
    const target = event.target as HTMLElement | null
    if (!target) return

    let hovered = hoveredCardRef.current
    if (!hovered || !hovered.card.contains(target)) {
      const card = target.closest<HTMLElement>('[data-phi-catalog-card="true"]')
      if (!card) {
        hoveredCardRef.current = null
        return
      }
      hovered = { card, rect: card.getBoundingClientRect() }
      hoveredCardRef.current = hovered
    }

    pendingGlowRef.current = {
      card: hovered.card,
      x: event.clientX - hovered.rect.left,
      y: event.clientY - hovered.rect.top
    }

    if (glowRafRef.current === null && typeof window !== 'undefined') {
      glowRafRef.current = window.requestAnimationFrame(() => {
        glowRafRef.current = null
        const pending = pendingGlowRef.current
        if (!pending || !pending.card.isConnected) return
        const nextX = `${pending.x.toFixed(1)}px`
        const nextY = `${pending.y.toFixed(1)}px`
        const prev = lastGlowRef.current
        if (prev && prev.card === pending.card && prev.x === nextX && prev.y === nextY) return
        lastGlowRef.current = { card: pending.card, x: nextX, y: nextY }
        pending.card.style.setProperty('--phi-glow-x', nextX)
        pending.card.style.setProperty('--phi-glow-y', nextY)
      })
    }
  }, [])

  const handlePointerLeave = useCallback(() => {
    invalidateHoveredRect()
    cancelPendingGlow()
  }, [cancelPendingGlow, invalidateHoveredRect])

  const registry = useMemo<RevealRegistry>(() => ({ attach, detach }), [attach, detach])

  return (
    <CatalogRevealContext.Provider value={registry}>
      <Box
        ref={gridRef}
        data-phi-catalog-card-grid="true"
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        sx={catalogCardGridSx}
      >
        {children}
      </Box>
    </CatalogRevealContext.Provider>
  )
})

/**
 * Outer grid slot that participates in CatalogCardGrid's viewport scroll-reveal
 * independently of the inner card's hover lift and spotlight transitions.
 * Imperative `data-phi-reveal` ownership avoids React re-renders fighting observer state.
 */
export const CatalogRevealCardSlot = memo(function CatalogRevealCardSlot({
  children
}: {
  children: ReactNode
}): React.JSX.Element {
  const registry = useContext(CatalogRevealContext)
  const slotRef = useRef<HTMLDivElement | null>(null)

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (slotRef.current && slotRef.current !== node) {
        registry?.detach(slotRef.current)
      }
      slotRef.current = node
      if (node) {
        registry?.attach(node)
      }
    },
    [registry]
  )

  return (
    <Box ref={setRef} data-phi-catalog-reveal-slot="true" sx={catalogRevealSlotSx}>
      {children}
    </Box>
  )
})
