import { Box, type BoxProps, type SxProps, type Theme } from '@mui/material'
import { useLayoutEffect, useRef } from 'react'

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

function joinedSx(base: SxProps<Theme>, extra?: SxProps<Theme>): SxProps<Theme> {
  return extra ? ([base, extra] as SxProps<Theme>) : base
}

/**
 * Scrollable container unified onto the global zero-observer overlay scrollbar
 * controller (`initGlobalOverlayScrollbars` in `overlayScrollbar.ts`).
 *
 * `data-phi-overlay-scroll="true"` lives on the non-scrolling outer wrapper so
 * structural/SSR markers remain intact while the inner scroll viewport uses the
 * shared draggable capsule thumb without per-panel ResizeObserver / MutationObserver
 * or duplicate React scroll listeners.
 */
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

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (scroller && scroller.scrollTop !== 0) scroller.scrollTop = 0
  }, [scrollKey])

  return (
    <Box data-phi-overlay-scroll="true" {...rest} sx={joinedSx(rootSx, sx)}>
      <Box ref={scrollerRef} sx={joinedSx(overlayScrollContentSx, contentSx)}>
        {children}
      </Box>
    </Box>
  )
}
