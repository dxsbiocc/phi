import { Accordion, AccordionDetails, AccordionSummary, Box, Typography } from '@mui/material'
import { useForkRef } from '@mui/material/utils'
import { useEffect, useRef, type ReactNode, type Ref } from 'react'
import { PhiIcons } from '../icons'
import { prefersReducedMotion } from '../lib/motionTokens'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../lib/useAnimatedList'

const ExpandIcon = PhiIcons.action.expand
const HEADER_POP_EASE = 'cubic-bezier(0.34, 1.4, 0.64, 1)'
const HEADER_POP_DURATION_MS = 420
const HEADER_POP_STAGGER_MS = 55

// Fixed header height — several sidebars compute the expanded body's
// max-height as "list height minus every header", so this must stay exact
// (not just a minHeight). Change it only together with those call sites.
export const SIDEBAR_GROUP_HEADER_HEIGHT = 40

const countBadgeSx = {
  ml: 0.75,
  px: 0.75,
  borderRadius: '6px',
  bgcolor: 'action.selected',
  color: 'text.secondary',
  fontSize: '0.6875rem',
  fontWeight: 700,
  lineHeight: '16px',
  flexShrink: 0
} as const

/**
 * The sidebar collapsible group shared by wrappers, skills and MCP
 * connectors: a borderless accordion with a fixed-height rounded hover
 * header (title + optional count badge) and an unpadded body that can
 * optionally cap its height and scroll on its own.
 */
export function SidebarAccordionGroup({
  expanded,
  onExpandedChange,
  title,
  count,
  leading,
  titleExtras,
  expandedBodyMaxHeight,
  detailsRef,
  animatedList = false,
  animatedListResetKey,
  animatedListDisabled = false,
  animatedListGroupIndex = 0,
  children
}: {
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  title: ReactNode
  count?: number
  /** Rendered before the title, e.g. a category marker dot. */
  leading?: ReactNode
  /** Rendered right after the title, e.g. a "built-in" icon. */
  titleExtras?: ReactNode
  /** When set, the expanded body caps at this height and scrolls itself. */
  expandedBodyMaxHeight?: number
  detailsRef?: Ref<HTMLDivElement>
  /** Enables scroll-driven spring reveal & edge fades when the body scrolls itself. */
  animatedList?: boolean
  /** Changing this key replays the entrance stagger for the scrollable body. */
  animatedListResetKey?: string | number
  /** Pauses scroll-reveal updates while the parent sidebar is hidden. */
  animatedListDisabled?: boolean
  /** Group order used to stagger accordion headers when bodies scroll independently. */
  animatedListGroupIndex?: number
  children: ReactNode
}): React.JSX.Element {
  const summaryRef = useRef<HTMLDivElement | null>(null)
  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  const contentTrackRef = useRef<HTMLDivElement | null>(null)
  const selfScrollAnimated = animatedList && expandedBodyMaxHeight !== undefined
  const setMergedDetailsRef = useForkRef(scrollViewportRef, detailsRef)

  useAnimatedList(scrollViewportRef, {
    contentRef: contentTrackRef,
    resetKey: `${expanded ? 'open' : 'closed'}:${animatedListResetKey ?? ''}`,
    enabled: selfScrollAnimated && expanded && !animatedListDisabled
  })

  useEffect(() => {
    if (!selfScrollAnimated || animatedListDisabled || prefersReducedMotion()) return undefined
    const summaryEl = summaryRef.current
    if (!summaryEl || typeof summaryEl.animate !== 'function') return undefined
    const animation = summaryEl.animate(
      [
        { opacity: 0, transform: 'translate3d(0, 14px, 0) scale(0.92)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
      ],
      {
        duration: HEADER_POP_DURATION_MS,
        delay: Math.min(animatedListGroupIndex, 8) * HEADER_POP_STAGGER_MS,
        easing: HEADER_POP_EASE,
        fill: 'backwards'
      }
    )
    return () => animation.cancel()
  }, [animatedListDisabled, animatedListGroupIndex, animatedListResetKey, selfScrollAnimated])

  return (
    <Accordion
      expanded={expanded}
      onChange={(_event, isExpanded) => onExpandedChange(isExpanded)}
      disableGutters
      elevation={0}
      slotProps={{
        transition: { timeout: { enter: 200, exit: 120 } }
      }}
      sx={{
        bgcolor: 'transparent',
        border: 0,
        // The catalog sidebar supplies the same gutter as its search field.
        px: 0,
        '&::before': { display: 'none' }
      }}
    >
      <AccordionSummary
        ref={summaryRef}
        data-phi-animated-row={!selfScrollAnimated ? 'true' : undefined}
        expandIcon={<ExpandIcon fontSize="small" />}
        sx={{
          height: SIDEBAR_GROUP_HEADER_HEIGHT,
          minHeight: `${SIDEBAR_GROUP_HEADER_HEIGHT}px !important`,
          px: 1.5,
          py: 0,
          borderRadius: 1,
          WebkitAppRegion: 'no-drag',
          transition: 'background-color 0.15s ease',
          '&:hover': { bgcolor: 'action.hover' },
          '& .MuiAccordionSummary-content': {
            alignItems: 'center',
            my: 0.5,
            minWidth: 0
          }
        }}
      >
        <Typography
          color={expanded ? 'text.primary' : 'text.secondary'}
          sx={{
            display: 'flex',
            alignItems: 'center',
            minWidth: 0,
            width: '100%',
            fontSize: '0.8125rem',
            fontWeight: 600,
            letterSpacing: '0.01em'
          }}
        >
          {leading}
          {title}
          {titleExtras}
          {count !== undefined ? (
            <Box component="span" sx={countBadgeSx}>
              {count}
            </Box>
          ) : null}
        </Typography>
      </AccordionSummary>
      <AccordionDetails
        ref={setMergedDetailsRef}
        data-phi-animated-list={selfScrollAnimated ? 'true' : undefined}
        style={selfScrollAnimated ? ANIMATED_LIST_VIEWPORT_STYLE : undefined}
        sx={{
          position: 'relative',
          p: 0,
          WebkitAppRegion: 'no-drag',
          ...(selfScrollAnimated ? ANIMATED_LIST_VIEWPORT_SX : undefined),
          ...(expanded && expandedBodyMaxHeight !== undefined
            ? { maxHeight: expandedBodyMaxHeight, overflowY: 'auto' }
            : {})
        }}
      >
        {selfScrollAnimated ? <Box ref={contentTrackRef}>{children}</Box> : children}
      </AccordionDetails>
    </Accordion>
  )
}
