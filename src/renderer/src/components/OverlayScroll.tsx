import { Box, type BoxProps, type SxProps, type Theme } from '@mui/material'
import { useEffect, useLayoutEffect, useRef } from 'react'

const overlayScrollContentSx = {
  boxSizing: 'border-box',
  minWidth: 0,
  minHeight: 0,
  flex: 1,
  overflowX: 'hidden',
  overflowY: 'auto',
  overflowAnchor: 'none',
  scrollbarWidth: 'none',
  msOverflowStyle: 'none',
  '&::-webkit-scrollbar': { display: 'none', width: 0, height: 0 }
}

const rootSx = {
  position: 'relative',
  minWidth: 0,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column'
}

const overlayThumbSx = {
  position: 'absolute',
  top: 0,
  right: 3,
  width: 6,
  borderRadius: 999,
  bgcolor: 'rgba(145, 158, 171, 0.45)',
  pointerEvents: 'none',
  opacity: 0,
  transition: 'opacity 200ms linear'
}

interface ThumbMetricsCache {
  height: number
  top: number
}

function placeOverlayThumb(
  scroller: HTMLElement,
  thumb: HTMLElement,
  reveal: boolean,
  cache: ThumbMetricsCache
): void {
  const scrollHeight = scroller.scrollHeight
  const clientHeight = scroller.clientHeight
  const overflow = scrollHeight - clientHeight
  if (overflow <= 1) {
    if (thumb.style.opacity !== '0') {
      thumb.style.opacity = '0'
      thumb.style.willChange = ''
    }
    return
  }
  const height = Math.round(Math.max(28, (clientHeight / scrollHeight) * clientHeight))
  const top = (scroller.scrollTop / overflow) * (clientHeight - height)
  if (cache.height !== height) {
    cache.height = height
    thumb.style.height = `${height}px`
  }
  if (Math.abs(cache.top - top) > 0.25) {
    cache.top = top
    thumb.style.transform = `translate3d(0, ${top}px, 0)`
  }
  if (reveal) {
    if (thumb.style.willChange !== 'transform, opacity') {
      thumb.style.willChange = 'transform, opacity'
    }
    if (thumb.style.opacity !== '1') thumb.style.opacity = '1'
  }
}

function revealOverlayThumb(
  scroller: HTMLElement,
  thumb: HTMLElement,
  fadeTimer: { current: number },
  releaseTimer: { current: number },
  cache: ThumbMetricsCache
): void {
  window.clearTimeout(releaseTimer.current)
  placeOverlayThumb(scroller, thumb, true, cache)
  window.clearTimeout(fadeTimer.current)
  fadeTimer.current = window.setTimeout(() => {
    if (!thumb.isConnected) return
    thumb.style.opacity = '0'
    releaseTimer.current = window.setTimeout(() => {
      if (thumb.isConnected && thumb.style.opacity === '0') {
        thumb.style.willChange = ''
      }
    }, 220)
  }, 700)
}

function joinedSx(base: SxProps<Theme>, extra?: SxProps<Theme>): SxProps<Theme> {
  return extra ? ([base, extra] as SxProps<Theme>) : base
}

export function OverlayScroll({
  children,
  scrollKey = 0,
  contentSx,
  sx,
  ...rest
}: {
  children: React.ReactNode
  scrollKey?: number
  contentSx?: SxProps<Theme>
} & Omit<BoxProps, 'children'>): React.JSX.Element {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const fadeTimer = useRef(0)
  const releaseTimer = useRef(0)
  const rafRef = useRef(0)
  const pendingRevealRef = useRef(false)
  const metricsCacheRef = useRef<ThumbMetricsCache>({ height: -1, top: -1 })

  const scheduleThumbSync = (reveal: boolean): void => {
    if (reveal) pendingRevealRef.current = true
    if (rafRef.current !== 0) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = 0
      const shouldReveal = pendingRevealRef.current
      pendingRevealRef.current = false
      const scroller = scrollerRef.current
      const thumb = thumbRef.current
      if (!scroller || !thumb) return
      if (shouldReveal) {
        revealOverlayThumb(scroller, thumb, fadeTimer, releaseTimer, metricsCacheRef.current)
      } else {
        placeOverlayThumb(scroller, thumb, false, metricsCacheRef.current)
      }
    })
  }

  const syncThumb = (): void => {
    scheduleThumbSync(true)
  }

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (scroller && scroller.scrollTop !== 0) scroller.scrollTop = 0
    metricsCacheRef.current.height = -1
    metricsCacheRef.current.top = -1
    scheduleThumbSync(false)
  }, [scrollKey])

  useEffect(() => {
    const timers = fadeTimer
    const release = releaseTimer
    const raf = rafRef
    return () => {
      window.clearTimeout(timers.current)
      window.clearTimeout(release.current)
      if (raf.current !== 0) {
        window.cancelAnimationFrame(raf.current)
        raf.current = 0
      }
    }
  }, [])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || typeof ResizeObserver === 'undefined') return
    const sync = (): void => {
      scheduleThumbSync(false)
    }
    const resizeObserver = new ResizeObserver(sync)
    const observed = new Set<Element>()
    const syncObservedChildren = (triggerSync: boolean): void => {
      for (const el of observed) {
        if (el.parentElement !== scroller) {
          resizeObserver.unobserve(el)
          observed.delete(el)
        }
      }
      for (const child of Array.from(scroller.children)) {
        if (!observed.has(child)) {
          resizeObserver.observe(child)
          observed.add(child)
        }
      }
      if (triggerSync) sync()
    }
    resizeObserver.observe(scroller)
    syncObservedChildren(false)
    const mutationObserver =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => syncObservedChildren(true))
    mutationObserver?.observe(scroller, { childList: true })
    return () => {
      mutationObserver?.disconnect()
      resizeObserver.disconnect()
    }
  }, [scrollKey])

  return (
    <Box {...rest} sx={joinedSx(rootSx, sx)}>
      <Box
        ref={scrollerRef}
        data-phi-overlay-scroll="true"
        onScroll={syncThumb}
        sx={joinedSx(overlayScrollContentSx, contentSx)}
      >
        {children}
      </Box>
      <Box ref={thumbRef} aria-hidden sx={overlayThumbSx} />
    </Box>
  )
}
