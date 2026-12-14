import { Box, ButtonBase, Collapse, Stack, Typography } from '@mui/material'

import { PhiIcons } from '../icons'
import { workspacePanelText } from '../layout'

const ExpandIcon = PhiIcons.action.expand
const CollapseIcon = PhiIcons.action.collapse

/**
 * A titled, collapsible section of a side-panel list. Background Jobs and
 * Messages share it; the data attribute keeps the jobs list addressable.
 */
export function BackgroundJobGroup({
  id,
  title,
  count,
  summary,
  divider = false,
  expanded,
  onToggle,
  action,
  children
}: {
  id: string
  title: string
  count?: number
  summary?: React.ReactNode
  divider?: boolean
  expanded: boolean
  onToggle: () => void
  action?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  const contentId = `background-job-group-${id}`
  return (
    <Box
      data-phi-background-job-group={id}
      sx={{
        minWidth: 0,
        mb: 0.5,
        ...(divider ? { borderTop: 1, borderColor: 'divider', pt: 0.5 } : null)
      }}
    >
      <Stack
        direction="row"
        spacing={0.5}
        sx={{
          alignItems: 'center',
          width: '100%',
          minWidth: 0,
          minHeight: 30,
          boxSizing: 'border-box',
          px: 0.75,
          borderRadius: 1
        }}
      >
        <ButtonBase
          disableRipple
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={contentId}
          sx={{
            flex: 1,
            minWidth: 0,
            alignSelf: 'stretch',
            justifyContent: 'space-between',
            gap: 0.75,
            px: 0.5,
            py: 0.35,
            borderRadius: 1,
            '&:hover': { bgcolor: 'action.hover' },
            '&.Mui-focusVisible, &:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
          }}
        >
          <Typography variant="subtitle2" noWrap sx={workspacePanelText.section}>
            {title}
          </Typography>
          <Stack
            direction="row"
            spacing={0.75}
            sx={{ alignItems: 'center', flexShrink: 0, color: 'text.secondary' }}
          >
            {summary}
            {count !== undefined && (
              <Typography variant="body2" color="text.secondary" sx={workspacePanelText.body}>
                {count}
              </Typography>
            )}
            {expanded ? <CollapseIcon size={14} /> : <ExpandIcon size={14} />}
          </Stack>
        </ButtonBase>
        {action}
      </Stack>
      <Collapse in={expanded} id={contentId}>
        <Box sx={{ pt: 0.35, px: 0.5 }}>{children}</Box>
      </Collapse>
    </Box>
  )
}
