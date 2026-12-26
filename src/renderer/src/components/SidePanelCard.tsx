import { memo, type ReactNode } from 'react'
import { Box, Stack, Typography, type BoxProps, type SxProps, type Theme } from '@mui/material'
import { alpha } from '@mui/material/styles'

const TITLE_CENTERED_SX = {
  minWidth: 0,
  fontSize: '0.82rem',
  lineHeight: 1.22,
  fontWeight: 600
} as const

const TITLE_INLINE_SX = {
  ...TITLE_CENTERED_SX,
  flex: 1
} as const

const TITLE_ROW_STACK_SX = { alignItems: 'center', minWidth: 0 } as const
const STATUS_TEXT_SX = { color: 'inherit' } as const
const CONTENT_STACK_SX = { alignItems: 'center', minWidth: 0, width: '100%' } as const
const BODY_COL_SX = { minWidth: 0, flex: 1, pr: 0 } as const
const BODY_COL_RESERVED_SX = { minWidth: 0, flex: 1, pr: 3.5 } as const
const SUBTITLE_SX = { fontSize: '0.7rem', lineHeight: 1.2 } as const

function SidePanelCardTitleRow({
  title,
  tooltipTitle,
  centeredStatus,
  status,
  statusIcon,
  statusColor
}: {
  title: string
  tooltipTitle?: string
  centeredStatus: boolean
  status?: string
  statusIcon?: ReactNode
  statusColor: string
}): React.JSX.Element {
  if (centeredStatus) {
    return (
      <Typography variant="body2" noWrap sx={TITLE_CENTERED_SX} title={tooltipTitle}>
        {title}
      </Typography>
    )
  }
  return (
    <Stack direction="row" spacing={0.75} sx={TITLE_ROW_STACK_SX}>
      <Typography variant="body2" noWrap sx={TITLE_INLINE_SX} title={tooltipTitle}>
        {title}
      </Typography>
      {status ? (
        <Stack
          direction="row"
          spacing={0.4}
          sx={{ alignItems: 'center', flexShrink: 0, color: statusColor }}
        >
          {statusIcon}
          <Typography variant="caption" noWrap sx={STATUS_TEXT_SX}>
            {status}
          </Typography>
        </Stack>
      ) : null}
    </Stack>
  )
}

type SidePanelCardProps = Omit<BoxProps, 'children'> & {
  icon: ReactNode
  title: string
  status?: string
  statusIcon?: ReactNode
  statusColor?: string
  subtitle: string
  statusPlacement?: 'title' | 'center'
  trailing?: ReactNode
  compact?: boolean
  reserveActionSpace?: boolean
  disableTitleTooltip?: boolean
  footer?: ReactNode
  actions?: ReactNode
}

function SidePanelCardTrailing({
  trailing,
  centeredStatus,
  status,
  statusColor
}: {
  trailing?: ReactNode
  centeredStatus: boolean
  status?: string
  statusColor: string
}): React.JSX.Element | null {
  if (trailing !== undefined) return <>{trailing}</>
  if (centeredStatus && status) {
    return (
      <Typography variant="caption" noWrap sx={{ flexShrink: 0, color: statusColor }}>
        {status}
      </Typography>
    )
  }
  return null
}

/**
 * Visual card for Background Jobs side-panel rows.
 *
 * Interaction stays with the caller: pass Box event and accessibility props
 * through. This component owns the card surface, icon/text rhythm, and
 * two-line content layout.
 */
function resolveCardTooltip(
  disableTitleTooltip: boolean,
  compact: boolean,
  title: string,
  trimmedSubtitle: string
): string | undefined {
  if (disableTitleTooltip) return undefined
  return compact && trimmedSubtitle ? `${title} · ${trimmedSubtitle}` : title
}

export const SidePanelCard = memo(function SidePanelCard({
  icon,
  title,
  status,
  statusIcon,
  statusColor = 'text.secondary',
  subtitle,
  statusPlacement = 'title',
  trailing,
  compact = false,
  reserveActionSpace = false,
  disableTitleTooltip = false,
  footer,
  actions,
  sx,
  ...boxProps
}: SidePanelCardProps): React.JSX.Element {
  const centeredStatus = statusPlacement === 'center' || trailing !== undefined
  const trimmedSubtitle = subtitle.trim()
  const hasSubtitle = !compact && trimmedSubtitle.length > 0
  const tooltipTitle = resolveCardTooltip(disableTitleTooltip, compact, title, trimmedSubtitle)
  const baseCardSx = compact ? CARD_SX_COMPACT : CARD_SX_DEFAULT
  const mergedSx = sx ? (Array.isArray(sx) ? [baseCardSx, ...sx] : [baseCardSx, sx]) : baseCardSx
  return (
    <Box {...boxProps} sx={mergedSx}>
      <Stack direction="row" spacing={1} sx={CONTENT_STACK_SX}>
        {icon}
        <Box sx={reserveActionSpace ? BODY_COL_RESERVED_SX : BODY_COL_SX}>
          <SidePanelCardTitleRow
            title={title}
            tooltipTitle={tooltipTitle}
            centeredStatus={centeredStatus}
            status={status}
            statusIcon={statusIcon}
            statusColor={statusColor}
          />
          {hasSubtitle ? (
            <Typography
              variant="caption"
              color="text.secondary"
              component="div"
              title={disableTitleTooltip ? undefined : subtitle}
              noWrap
              sx={SUBTITLE_SX}
            >
              {subtitle}
            </Typography>
          ) : null}
        </Box>
        <SidePanelCardTrailing
          trailing={trailing}
          centeredStatus={centeredStatus}
          status={status}
          statusColor={statusColor}
        />
      </Stack>
      {footer}
      {actions}
    </Box>
  )
})

function buildCardSx(compact: boolean): SxProps<Theme> {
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
    bgcolor: (theme) =>
      alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.52 : 0.62),
    transition: 'background-color 150ms ease, border-color 150ms ease',
    '&:hover': {
      bgcolor: (theme) =>
        alpha(theme.palette.background.paper, theme.palette.mode === 'dark' ? 0.68 : 0.78)
    },
    '@media (prefers-reduced-motion: reduce)': {
      transition: 'none'
    },
    '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 }
  }
}

const CARD_SX_COMPACT = buildCardSx(true)
const CARD_SX_DEFAULT = buildCardSx(false)
