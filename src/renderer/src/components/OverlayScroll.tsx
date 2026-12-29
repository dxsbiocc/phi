import { Box, type BoxProps, type SxProps, type Theme } from '@mui/material'
import { useForkRef } from '@mui/material/utils'
import { useLayoutEffect, useMemo, useRef, type CSSProperties, type Ref } from 'react'

const overlayScrollContentSx = {
  position: 'relative',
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
  viewportRef,
  viewportStyle,
  sx,
  ...rest
}: {
  children: React.ReactNode
  scrollKey?: number
  contentSx?: SxProps<Theme>
  viewportRef?: Ref<HTMLDivElement>
  viewportStyle?: CSSProperties
} & Omit<BoxProps, 'children'>): React.JSX.Element {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const mergedViewportRef = useForkRef(scrollerRef, viewportRef)
  const mergedRootSx = useMemo<SxProps<Theme>>(
    () => (sx ? (Array.isArray(sx) ? [rootSx, ...sx] : [rootSx, sx]) : rootSx),
    [sx]
  )
  const mergedContentSx = useMemo<SxProps<Theme>>(
    () =>
      contentSx
        ? Array.isArray(contentSx)
          ? [overlayScrollContentSx, ...contentSx]
          : [overlayScrollContentSx, contentSx]
        : overlayScrollContentSx,
    [contentSx]
  )

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (scroller && scroller.scrollTop !== 0) scroller.scrollTop = 0
  }, [scrollKey])

  return (
    <Box data-phi-overlay-scroll="true" {...rest} sx={mergedRootSx}>
      <Box ref={mergedViewportRef} style={viewportStyle} sx={mergedContentSx}>
        {children}
      </Box>
    </Box>
  )
}
