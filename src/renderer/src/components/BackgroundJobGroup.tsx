import { Box, ButtonBase, Collapse, Stack, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'

import { PhiIcons } from '../icons'
import { workspacePanelText } from '../layout'
import { OverlayScroll } from './OverlayScroll'

const ChevronIcon = PhiIcons.action.expand

const GROUP_HEADER_SX = {
  alignItems: 'center',
  width: '100%',
  minWidth: 0,
  minHeight: 60,
  flexShrink: 0,
  boxSizing: 'border-box'
} as const

const GROUP_TOGGLE_SX = {
  flex: 1,
  minWidth: 0,
  minHeight: 60,
  alignSelf: 'stretch',
  justifyContent: 'space-between',
  gap: 1,
  px: 1.5,
  py: 1,
  fontFamily: 'inherit',
  textAlign: 'left',
  transition: 'background-color 150ms ease',
  '&:hover': { bgcolor: 'action.hover' },
  '&.Mui-focusVisible, &:focus-visible': {
    outline: '2px solid',
    outlineOffset: -2,
    outlineColor: 'primary.main'
  },
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const GROUP_TOTAL_PILL_SX: SxProps<Theme> = (theme) => ({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: 20,
  height: 20,
  px: 0.6,
  borderRadius: 999,
  flexShrink: 0,
  fontFamily: theme.typography.fontFamily,
  fontSize: '0.7rem',
  fontWeight: 600,
  lineHeight: 1,
  fontVariantNumeric: 'tabular-nums',
  color: 'text.secondary',
  bgcolor: alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.11 : 0.07)
})

const PILL_DIGIT_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  lineHeight: 1,
  textBoxTrim: 'trim-both',
  textBoxEdge: 'cap alphabetic'
} as const

const GROUP_CONTENT_SX: SxProps<Theme> = (theme) => ({
  flex: '0 1 auto',
  pt: 0.5,
  pb: 1,
  px: 1,
  borderTop: 1,
  borderColor: alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.08 : 0.06)
})

const GROUP_COLLAPSE_BASE_SX = {
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  overflow: 'hidden',
  '& .MuiCollapse-wrapper': {
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    flex: '0 1 auto',
    overflow: 'hidden'
  },
  '& .MuiCollapse-wrapperInner': {
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    flex: '0 1 auto',
    overflow: 'hidden'
  }
} as const

const GROUP_CHEVRON_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  flexShrink: 0,
  color: 'text.secondary',
  transition: 'transform 200ms ease',
  '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
} as const

const GROUP_SUMMARY_WRAP_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'flex-end',
  minWidth: 0
} as const

export interface BackgroundJobGroupProps {
  id: string
  title: string
  icon?: React.ReactNode
  count?: number
  summary?: React.ReactNode
  divider?: boolean
  expanded: boolean
  onToggle: () => void
  action?: React.ReactNode
  children: React.ReactNode
}

/**
 * A titled, collapsible accordion section of a side-panel list. Each expanded
 * section constrains itself inside the parent viewport and scrolls internally
 * so sibling headers never get pushed off-screen.
 */
export function BackgroundJobGroup({
  id,
  title,
  icon,
  count,
  summary,
  divider = false,
  expanded,
  onToggle,
  action,
  children
}: BackgroundJobGroupProps): React.JSX.Element {
  const contentId = `background-job-group-${id}`
  return (
    <Box
      data-phi-background-job-group={id}
      sx={{
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        flex: expanded ? '0 1 auto' : '0 0 auto',
        overflow: 'hidden',
        ...(divider ? { borderTop: 1, borderColor: 'divider' } : null)
      }}
    >
      <Stack direction="row" spacing={0.5} sx={GROUP_HEADER_SX}>
        <ButtonBase
          disableRipple
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={contentId}
          sx={GROUP_TOGGLE_SX}
        >
          <Stack
            direction="row"
            spacing={1}
            sx={{ alignItems: 'center', minWidth: 0, flex: '1 1 auto' }}
          >
            {icon}
            <Stack
              direction="row"
              spacing={0.65}
              sx={{ alignItems: 'center', minWidth: 0, flex: '1 1 auto' }}
            >
              <Typography
                variant="subtitle2"
                noWrap
                title={title}
                sx={{ ...workspacePanelText.section, fontSize: '0.86rem', lineHeight: 1.3 }}
              >
                {title}
              </Typography>
              {count !== undefined && (
                <Box component="span" data-phi-job-group-total={count} sx={GROUP_TOTAL_PILL_SX}>
                  <Box component="span" sx={PILL_DIGIT_SX}>
                    {count}
                  </Box>
                </Box>
              )}
            </Stack>
          </Stack>
          <Stack
            direction="row"
            spacing={0.65}
            sx={{ alignItems: 'center', flexShrink: 0, maxWidth: '50%' }}
          >
            {summary && <Box sx={GROUP_SUMMARY_WRAP_SX}>{summary}</Box>}
            <Box
              component="span"
              aria-hidden
              sx={{ ...GROUP_CHEVRON_SX, transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)' }}
            >
              <ChevronIcon size={16} />
            </Box>
          </Stack>
        </ButtonBase>
        {action}
      </Stack>
      <Collapse
        in={expanded}
        id={contentId}
        sx={{ ...GROUP_COLLAPSE_BASE_SX, flex: expanded ? '0 1 auto' : '0 0 auto' }}
      >
        <OverlayScroll
          data-phi-background-job-group-scroll={id}
          sx={{ flex: '0 1 auto', minHeight: 0 }}
          contentSx={GROUP_CONTENT_SX}
        >
          {children}
        </OverlayScroll>
      </Collapse>
    </Box>
  )
}
