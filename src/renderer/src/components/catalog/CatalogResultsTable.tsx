import { memo, type CSSProperties } from 'react'
import { useUiLanguage } from '../../lib/i18n'
import {
  Box,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography
} from '@mui/material'
import { alpha, keyframes, type SxProps, type Theme } from '@mui/material/styles'
import { MOTION_EASE_OUT } from '../../lib/motionTokens'
import { resourceCatalogCopy, resourceUi } from '../../lib/resourceUi'
import { workspaceChromeDividerColor } from '../../lib/workspaceAtmosphere'
import { CatalogTableSkeletonRows } from './CatalogSkeleton'
import { useDelayedLoading } from './useDelayedLoading'

const ROW_STAGGER_MS = 32
const MAX_ROW_STAGGER_INDEX = 12

const catalogRowEnterKeyframes = keyframes`
  from {
    opacity: 0;
    transform: translate3d(0, 12px, 0);
  }
  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
`

export interface CatalogResultRow {
  rowKey: string
  id: string
  title: string
  summary: string
  metadata: string
  details: string
  icon?: React.ReactNode
  action: React.ReactNode
}

function catalogHeaderCellSx(extra?: Record<string, unknown>): SxProps<Theme> {
  return (theme) => {
    const dark = theme.palette.mode === 'dark'
    const base = dark ? theme.palette.background.default : theme.palette.background.paper
    const tint = alpha(theme.palette.text.primary, dark ? 0.065 : 0.045)
    return {
      py: 1.25,
      px: 2,
      // Sticky header uses a slightly denser atmospheric tint instead of a nested
      // backdrop-filter (which would force 4 extra GPU readbacks per scroll frame
      // inside the already-blurred catalog glass dialog).
      backgroundColor: `color-mix(in srgb, var(--phi-workspace-bg-color, ${base}) ${dark ? '84%' : '82%'}, transparent)`,
      backgroundImage: `linear-gradient(${tint}, ${tint})`,
      color: 'text.secondary',
      fontWeight: 600,
      lineHeight: '24px',
      borderBottom: `1px solid ${workspaceChromeDividerColor(theme)}`,
      whiteSpace: 'nowrap',
      ...extra
    }
  }
}

const NAME_HEADER_SX = catalogHeaderCellSx({ borderTopLeftRadius: 8 })
const METADATA_HEADER_SX = catalogHeaderCellSx({
  width: 112,
  display: { xs: 'none', sm: 'table-cell' }
})
const DETAILS_HEADER_SX = catalogHeaderCellSx({
  width: 144,
  display: { xs: 'none', sm: 'table-cell' }
})
const ACTIONS_HEADER_SX = catalogHeaderCellSx({ width: 120, borderTopRightRadius: 8 })

function buildCatalogTableRowSx(interactive: boolean): SxProps<Theme> {
  return (theme) => {
    const dark = theme.palette.mode === 'dark'
    return {
      cursor: interactive ? 'pointer' : undefined,
      animation: `${catalogRowEnterKeyframes} 380ms ${MOTION_EASE_OUT} var(--phi-row-delay, 0ms) both`,
      transition: 'background-color 150ms ease',
      '& > td': {
        borderBottomColor: workspaceChromeDividerColor(theme),
        transition: 'background-color 150ms ease'
      },
      '& [data-phi-catalog-row-icon="true"]': {
        display: 'inline-flex',
        flexShrink: 0,
        transition: `transform 180ms ${MOTION_EASE_OUT}`
      },
      '& [data-phi-catalog-row-title="true"]': {
        transition: 'color 150ms ease'
      },
      '& .MuiButton-root': {
        transition: `transform 160ms ${MOTION_EASE_OUT}, background-color 150ms ease, border-color 150ms ease, box-shadow 160ms ease`,
        '&:hover:not(.Mui-disabled)': {
          transform: 'translateY(-1px)'
        },
        '&:active:not(.Mui-disabled)': {
          transform: 'translateY(0) scale(0.97)'
        }
      },
      '&:hover': {
        backgroundColor: alpha(theme.palette.primary.main, dark ? 0.085 : 0.05),
        '& [data-phi-catalog-row-icon="true"]': {
          transform: 'scale(1.06)'
        },
        ...(interactive
          ? {
              '& [data-phi-catalog-row-title="true"]': {
                color: 'primary.main'
              }
            }
          : {})
      },
      '@media (prefers-reduced-motion: reduce)': {
        animation: 'none',
        transition: 'none',
        '& > td, & [data-phi-catalog-row-icon="true"], & [data-phi-catalog-row-title="true"], & .MuiButton-root':
          {
            transition: 'none'
          },
        '&:hover [data-phi-catalog-row-icon="true"], & .MuiButton-root:hover, & .MuiButton-root:active':
          {
            transform: 'none'
          }
      }
    }
  }
}

const INTERACTIVE_ROW_SX: SxProps<Theme> = buildCatalogTableRowSx(true)
const STATIC_ROW_SX: SxProps<Theme> = buildCatalogTableRowSx(false)

const TABLE_CONTAINER_BASE_SX = {
  width: '100%',
  minWidth: 0,
  alignSelf: 'stretch',
  minHeight: 0,
  overflow: 'auto',
  borderRadius: 2
} as const
const TABLE_CONTAINER_FLEX_SX = { ...TABLE_CONTAINER_BASE_SX, flex: 1 } as const
const TABLE_CONTAINER_AUTO_SX = { ...TABLE_CONTAINER_BASE_SX, flex: '0 0 auto' } as const
const CATALOG_TABLE_SX = {
  width: '100%',
  tableLayout: 'fixed',
  borderCollapse: 'separate',
  borderSpacing: 0
} as const
const ROW_NAME_CELL_SX = { pl: 2 } as const
const ROW_NAME_FLEX_SX = { display: 'flex', alignItems: 'center', gap: 1.25 } as const
const ROW_BODY_SX = { flex: 1, minWidth: 0 } as const
const ROW_TITLE_SX = { overflowWrap: 'anywhere' } as const
const ROW_MOBILE_META_SX = {
  display: { xs: 'block', sm: 'none' },
  overflowWrap: 'anywhere'
} as const
const ROW_DESKTOP_CELL_SX = {
  display: { xs: 'none', sm: 'table-cell' },
  overflowWrap: 'anywhere'
} as const

const ROW_DELAY_STYLES: readonly CSSProperties[] = Array.from(
  { length: MAX_ROW_STAGGER_INDEX + 1 },
  (_, index) => Object.freeze({ '--phi-row-delay': `${index * ROW_STAGGER_MS}ms` } as CSSProperties)
)

function stopActionCellClickPropagation(event: React.MouseEvent): void {
  event.stopPropagation()
}

const CatalogResultTableRow = memo(function CatalogResultTableRow({
  row,
  index,
  rowAttribute,
  rowSx,
  onOpen
}: {
  row: CatalogResultRow
  index: number
  rowAttribute: string
  rowSx: SxProps<Theme>
  onOpen?: (id: string) => void
}): React.JSX.Element {
  const delayStyle = ROW_DELAY_STYLES[Math.min(index, MAX_ROW_STAGGER_INDEX)]
  return (
    <TableRow
      hover
      {...{ [rowAttribute]: row.id }}
      {...(onOpen ? { onClick: () => onOpen(row.id) } : {})}
      style={delayStyle}
      sx={rowSx}
    >
      <TableCell sx={ROW_NAME_CELL_SX}>
        <Box
          sx={ROW_NAME_FLEX_SX}
          {...(onOpen
            ? {
                role: 'button',
                tabIndex: 0,
                'aria-label': resourceCatalogCopy.viewDetails(row.title),
                onKeyDown: (event: React.KeyboardEvent) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  onOpen(row.id)
                }
              }
            : {})}
        >
          {row.icon ? <Box data-phi-catalog-row-icon="true">{row.icon}</Box> : null}
          <Box sx={ROW_BODY_SX}>
            <Typography variant="subtitle2" data-phi-catalog-row-title="true" sx={ROW_TITLE_SX}>
              {row.title}
            </Typography>
            {row.summary ? (
              <Typography variant="body2" color="text.secondary" noWrap title={row.summary}>
                {row.summary}
              </Typography>
            ) : null}
            <Typography variant="caption" color="text.secondary" sx={ROW_MOBILE_META_SX}>
              {row.metadata} · {row.details}
            </Typography>
          </Box>
        </Box>
      </TableCell>
      <TableCell sx={ROW_DESKTOP_CELL_SX}>{row.metadata}</TableCell>
      <TableCell sx={ROW_DESKTOP_CELL_SX}>{row.details}</TableCell>
      <TableCell align="right" {...(onOpen ? { onClick: stopActionCellClickPropagation } : {})}>
        {row.action}
      </TableCell>
    </TableRow>
  )
})

/** Catalog rows share one header bar so category switches do not change column chrome. */
export function CatalogResultsTable({
  label,
  nameLabel,
  metadataLabel = resourceUi.source,
  detailsLabel,
  rows,
  rowAttribute,
  loading = false,
  skeletonRows = 6,
  onOpen
}: {
  label: string
  nameLabel: string
  metadataLabel?: string
  detailsLabel: string
  rows: readonly CatalogResultRow[]
  rowAttribute: string
  /** Shows anti-flash skeleton rows only when loading and no rows are currently rendered. */
  loading?: boolean
  skeletonRows?: number
  /** When set, clicking a row (or pressing Enter on its name) opens that entry's detail. */
  onOpen?: (id: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const showSkeleton = useDelayedLoading(loading && rows.length === 0)
  const rowSx = onOpen ? INTERACTIVE_ROW_SX : STATIC_ROW_SX

  return (
    <TableContainer
      data-phi-catalog-table-scroll="true"
      aria-busy={showSkeleton || undefined}
      sx={rows.length > 0 || showSkeleton ? TABLE_CONTAINER_FLEX_SX : TABLE_CONTAINER_AUTO_SX}
    >
      <Table size="small" stickyHeader aria-label={label} sx={CATALOG_TABLE_SX}>
        <TableHead>
          <TableRow>
            <TableCell sx={NAME_HEADER_SX}>{nameLabel}</TableCell>
            <TableCell sx={METADATA_HEADER_SX}>{metadataLabel}</TableCell>
            <TableCell sx={DETAILS_HEADER_SX}>{detailsLabel}</TableCell>
            <TableCell align="right" sx={ACTIONS_HEADER_SX}>
              {resourceCatalogCopy.actions}
            </TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {showSkeleton ? (
            <CatalogTableSkeletonRows count={skeletonRows} />
          ) : (
            rows.map((row, index) => (
              <CatalogResultTableRow
                key={row.rowKey}
                row={row}
                index={index}
                rowAttribute={rowAttribute}
                rowSx={rowSx}
                onOpen={onOpen}
              />
            ))
          )}
        </TableBody>
      </Table>
    </TableContainer>
  )
}
