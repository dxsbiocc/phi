import { memo } from 'react'
import { Box, Skeleton, Stack, TableCell, TableRow } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { prefersReducedMotion } from '../../lib/motionTokens'
import {
  workspaceChromeDividerColor,
  workspacePanelCardBorderColor
} from '../../lib/workspaceAtmosphere'
import { catalogCardGridLayoutSx } from './catalogMotion'

function skeletonFillColor(theme: Theme): string {
  return theme.palette.mode === 'dark'
    ? alpha(theme.palette.common.white, 0.08)
    : alpha(theme.palette.common.black, 0.075)
}

const skeletonFillSx: SxProps<Theme> = (theme) => ({
  bgcolor: skeletonFillColor(theme)
})

const cardSkeletonSurfaceSx: SxProps<Theme> = (theme) => ({
  minWidth: 0,
  minHeight: 108,
  p: 1.75,
  border: '1px solid',
  borderColor: workspacePanelCardBorderColor(theme),
  borderRadius: 2,
  display: 'flex',
  alignItems: 'flex-start',
  gap: 1.5,
  bgcolor:
    theme.palette.mode === 'dark'
      ? alpha(theme.palette.common.white, 0.022)
      : alpha(theme.palette.common.white, 0.52)
})

const cardSkeletonIconSx: SxProps<Theme> = (theme) => ({
  bgcolor: skeletonFillColor(theme),
  borderRadius: 1.5,
  flexShrink: 0
})

const cardSkeletonSummarySx: SxProps<Theme> = (theme) => ({
  bgcolor: skeletonFillColor(theme),
  mt: 0.25
})

const cardSkeletonChipSx: SxProps<Theme> = (theme) => ({
  bgcolor: skeletonFillColor(theme),
  borderRadius: 999
})

const tableSkeletonRowSx: SxProps<Theme> = (theme) => ({
  '& > td': {
    borderBottomColor: workspaceChromeDividerColor(theme),
    py: 1.25
  }
})

const tableSkeletonIconSx: SxProps<Theme> = (theme) => ({
  bgcolor: skeletonFillColor(theme),
  borderRadius: 1,
  flexShrink: 0
})

const tableSkeletonActionSx: SxProps<Theme> = (theme) => ({
  bgcolor: skeletonFillColor(theme),
  borderRadius: 1.5,
  ml: 'auto'
})

const CARD_BODY_SX = { flex: 1, minWidth: 0 } as const
const CARD_CHIPS_SX = { mt: 1 } as const
const TABLE_FIRST_CELL_SX = { pl: 2 } as const
const TABLE_FIRST_CELL_ROW_SX = { display: 'flex', alignItems: 'center', gap: 1.25 } as const
const TABLE_HIDE_XS_CELL_SX = { display: { xs: 'none', sm: 'table-cell' } } as const

const CARD_TITLE_WIDTHS = ['54%', '62%', '48%', '58%', '52%', '64%'] as const
const CARD_SUMMARY_WIDTHS = ['86%', '78%', '82%', '74%', '88%', '76%'] as const

/**
 * 2-column skeleton card grid matching Plugins and MCP Connectors card geometry 1:1.
 * Rendered only on cold empty loads (after anti-flash delay), never during background refresh.
 */
export const CatalogCardGridSkeleton = memo(function CatalogCardGridSkeleton({
  count = 6
}: {
  count?: number
}): React.JSX.Element {
  const animation = prefersReducedMotion() ? false : 'wave'

  return (
    <Box
      role="status"
      aria-busy="true"
      data-phi-catalog-skeleton="cards"
      sx={catalogCardGridLayoutSx}
    >
      {Array.from({ length: count }, (_, index) => (
        <Box key={index} data-phi-catalog-skeleton-card="true" sx={cardSkeletonSurfaceSx}>
          <Skeleton
            variant="rounded"
            animation={animation}
            width={42}
            height={42}
            sx={cardSkeletonIconSx}
          />
          <Box sx={CARD_BODY_SX}>
            <Skeleton
              variant="text"
              animation={animation}
              width={CARD_TITLE_WIDTHS[index % CARD_TITLE_WIDTHS.length]}
              height={22}
              sx={skeletonFillSx}
            />
            <Skeleton
              variant="text"
              animation={animation}
              width={CARD_SUMMARY_WIDTHS[index % CARD_SUMMARY_WIDTHS.length]}
              height={18}
              sx={cardSkeletonSummarySx}
            />
            <Stack direction="row" spacing={0.75} sx={CARD_CHIPS_SX}>
              <Skeleton
                variant="rounded"
                animation={animation}
                width={54}
                height={22}
                sx={cardSkeletonChipSx}
              />
              <Skeleton
                variant="rounded"
                animation={animation}
                width={42}
                height={22}
                sx={cardSkeletonChipSx}
              />
            </Stack>
          </Box>
          <Skeleton
            variant="rounded"
            animation={animation}
            width={34}
            height={34}
            sx={cardSkeletonIconSx}
          />
        </Box>
      ))}
    </Box>
  )
})

const ROW_TITLE_WIDTHS = ['44%', '56%', '38%', '50%', '46%', '58%'] as const
const ROW_SUMMARY_WIDTHS = ['78%', '68%', '84%', '72%', '80%', '66%'] as const

/**
 * Table-body skeleton rows matching CatalogResultsTable's 4-column layout for Skills and Wrappers.
 */
export const CatalogTableSkeletonRows = memo(function CatalogTableSkeletonRows({
  count = 6
}: {
  count?: number
}): React.JSX.Element {
  const animation = prefersReducedMotion() ? false : 'wave'

  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <TableRow key={index} data-phi-catalog-skeleton-row="true" sx={tableSkeletonRowSx}>
          <TableCell sx={TABLE_FIRST_CELL_SX}>
            <Box sx={TABLE_FIRST_CELL_ROW_SX}>
              <Skeleton
                variant="rounded"
                animation={animation}
                width={24}
                height={24}
                sx={tableSkeletonIconSx}
              />
              <Box sx={CARD_BODY_SX}>
                <Skeleton
                  variant="text"
                  animation={animation}
                  width={ROW_TITLE_WIDTHS[index % ROW_TITLE_WIDTHS.length]}
                  height={20}
                  sx={skeletonFillSx}
                />
                <Skeleton
                  variant="text"
                  animation={animation}
                  width={ROW_SUMMARY_WIDTHS[index % ROW_SUMMARY_WIDTHS.length]}
                  height={16}
                  sx={cardSkeletonSummarySx}
                />
              </Box>
            </Box>
          </TableCell>
          <TableCell sx={TABLE_HIDE_XS_CELL_SX}>
            <Skeleton
              variant="text"
              animation={animation}
              width="64%"
              height={18}
              sx={skeletonFillSx}
            />
          </TableCell>
          <TableCell sx={TABLE_HIDE_XS_CELL_SX}>
            <Skeleton
              variant="text"
              animation={animation}
              width="72%"
              height={18}
              sx={skeletonFillSx}
            />
          </TableCell>
          <TableCell align="right">
            <Skeleton
              variant="rounded"
              animation={animation}
              width={64}
              height={28}
              sx={tableSkeletonActionSx}
            />
          </TableCell>
        </TableRow>
      ))}
    </>
  )
})
