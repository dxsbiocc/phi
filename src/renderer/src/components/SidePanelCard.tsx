import type { ReactNode } from 'react'
import { Box, Stack, Typography, type BoxProps, type SxProps, type Theme } from '@mui/material'

import { RUNNING_BEACON_SIZE_PX } from '../lib/sessionBeacon'

/**
 * The visual card shared by Background Jobs rows and the Messages panel.
 *
 * Interaction stays with each feature: callers pass the usual Box event and
 * accessibility props through. This component only owns the card surface, the
 * icon/text rhythm, and the two-line content layout.
 */
export function SidePanelCard({
  icon,
  title,
  status,
  statusIcon,
  statusColor = 'text.secondary',
  subtitle,
  statusPlacement = 'title',
  trailing,
  unread,
  unreadLabel,
  compact = false,
  reserveActionSpace = false,
  footer,
  actions,
  sx,
  ...boxProps
}: Omit<BoxProps, 'children'> & {
  icon: ReactNode
  title: string
  status?: string
  /** Optional leading icon rendered beside the status label. */
  statusIcon?: ReactNode
  statusColor?: string
  subtitle: string
  /**
   * `title` keeps the status beside the first line. `center` puts it on the
   * right, vertically centered against the whole card.
   */
  statusPlacement?: 'title' | 'center'
  /** Vertically centered trailing slot on the right (replaces text status when provided). */
  trailing?: ReactNode
  /**
   * Read state, drawn the way unread sessions are: a dot in a left gutter and a
   * heavier title. Leave undefined for cards without read state (jobs).
   */
  unread?: boolean
  /** Accessible name of the unread dot. */
  unreadLabel?: string
  /** Workflow steps use the shorter single-line card. */
  compact?: boolean
  /** Leaves room for absolutely positioned actions on the right. */
  reserveActionSpace?: boolean
  /** Pinned to the bottom edge, such as a progress bar. */
  footer?: ReactNode
  /** Absolutely positioned controls, such as stop and retry. */
  actions?: ReactNode
}): React.JSX.Element {
  const centeredStatus = statusPlacement === 'center' || trailing !== undefined
  const hasReadState = unread !== undefined
  // Same weights as session rows: unread stands out, read is ordinary text, never greyed.
  const titleSx = hasReadState && !unread ? { fontWeight: 500 } : { fontWeight: 600 }
  const hasSubtitle = !compact && subtitle.trim().length > 0
  const subtitleNode = hasSubtitle ? (
    <Typography
      variant="caption"
      color="text.secondary"
      component="div"
      title={subtitle}
      noWrap
      sx={{ fontSize: '0.7rem', lineHeight: 1.2 }}
    >
      {subtitle}
    </Typography>
  ) : null
  return (
    <Box
      {...boxProps}
      sx={[
        cardSx(compact),
        // Read and unread cards share one gutter so their icons stay aligned.
        hasReadState ? { pl: 2.25 } : {},
        ...(Array.isArray(sx) ? sx : sx ? [sx] : [])
      ]}
    >
      {unread ? (
        <Box
          component="span"
          role="img"
          aria-label={unreadLabel}
          title={unreadLabel}
          data-phi-slot="side-panel-card-unread"
          sx={{
            position: 'absolute',
            left: 6,
            top: '50%',
            transform: 'translateY(-50%)',
            width: RUNNING_BEACON_SIZE_PX,
            height: RUNNING_BEACON_SIZE_PX,
            borderRadius: '50%',
            bgcolor: 'success.main',
            opacity: 0.95
          }}
        />
      ) : null}
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', minWidth: 0, width: '100%' }}>
        {icon}
        <Box sx={{ minWidth: 0, flex: 1, pr: reserveActionSpace ? 3.5 : 0 }}>
          {centeredStatus ? (
            <>
              <Typography
                variant="body2"
                noWrap
                sx={[{ minWidth: 0, fontSize: '0.82rem', lineHeight: 1.22 }, titleSx]}
                title={title}
              >
                {title}
              </Typography>
              {subtitleNode}
            </>
          ) : (
            <>
              <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', minWidth: 0 }}>
                <Typography
                  variant="body2"
                  noWrap
                  sx={[{ minWidth: 0, flex: 1, fontSize: '0.82rem', lineHeight: 1.22 }, titleSx]}
                  title={title}
                >
                  {title}
                </Typography>
                {status ? (
                  <Stack
                    direction="row"
                    spacing={0.4}
                    sx={{ alignItems: 'center', flexShrink: 0, color: statusColor }}
                  >
                    {statusIcon}
                    <Typography variant="caption" noWrap sx={{ color: 'inherit' }}>
                      {status}
                    </Typography>
                  </Stack>
                ) : null}
              </Stack>
              {subtitleNode}
            </>
          )}
        </Box>
        {trailing !== undefined ? (
          trailing
        ) : centeredStatus && status ? (
          <Typography variant="caption" noWrap sx={{ flexShrink: 0, color: statusColor }}>
            {status}
          </Typography>
        ) : null}
      </Stack>
      {footer}
      {actions}
    </Box>
  )
}

function cardSx(compact: boolean): SxProps<Theme> {
  return {
    border: 1,
    borderColor: 'divider',
    borderRadius: 1.25,
    px: 1,
    py: compact ? 0.25 : 0.5,
    mb: compact ? 0 : 0.5,
    height: compact ? 32 : 40,
    boxSizing: 'border-box',
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    overflow: 'hidden',
    minWidth: 0,
    cursor: 'pointer',
    bgcolor: 'background.paper',
    boxShadow: '0 1px 3px rgba(18, 35, 43, 0.04)',
    transition: 'background-color 150ms ease, border-color 150ms ease, box-shadow 150ms ease',
    '&:hover': {
      boxShadow: '0 2px 6px rgba(18, 35, 43, 0.08)'
    },
    '@media (prefers-reduced-motion: reduce)': {
      transition: 'none'
    },
    '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 }
  }
}
