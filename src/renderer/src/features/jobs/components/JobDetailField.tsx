import { Box, IconButton, Tooltip, Typography } from '@mui/material'
import { getUiLocale } from '../../../lib/i18n'
import { PhiIcons } from '../../../icons'
import { workspacePanelText } from '../../../layout'

const pathFieldLabels = new Set(['Notebook', '项目', '输出目录', 'Project', 'Output directory'])

export function JobDetailField({
  label,
  value,
  mono = false,
  scroll = false,
  scrollX = false,
  actionLabel,
  onAction
}: {
  label: string
  value: string
  mono?: boolean
  scroll?: boolean
  scrollX?: boolean
  actionLabel?: string
  onAction?: () => void
}): React.JSX.Element {
  const labelWidth = getUiLocale().startsWith('zh') ? '68px' : '96px'
  return (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: `${labelWidth} minmax(0, 1fr)`,
        columnGap: 1,
        alignItems: 'baseline',
        minWidth: 0
      }}
    >
      <Typography
        variant="caption"
        color="text.secondary"
        title={label}
        sx={{
          ...workspacePanelText.label,
          fontWeight: 500,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap'
        }}
      >
        {label}
      </Typography>
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.25, minWidth: 0 }}>
        <Typography
          component={mono ? 'pre' : 'div'}
          variant="body2"
          sx={{
            ...workspacePanelText.body,
            m: 0,
            minWidth: 0,
            flex: 1,
            maxHeight: scroll || scrollX ? 120 : undefined,
            overflowX: scrollX ? 'auto' : undefined,
            overflowY: scroll || scrollX ? 'auto' : undefined,
            overflowWrap: scrollX ? 'normal' : 'anywhere',
            whiteSpace: scrollX ? 'pre' : mono || scroll ? 'pre-wrap' : 'normal',
            // Older saved jobs may still mark paths as monospace.
            fontFamily: mono && !pathFieldLabels.has(label) ? 'var(--font-mono)' : undefined,
            userSelect: 'text'
          }}
        >
          {value}
        </Typography>
        {onAction && actionLabel && (
          <Tooltip title={actionLabel}>
            <IconButton
              size="small"
              aria-label={actionLabel}
              onClick={onAction}
              sx={{
                p: 0.25,
                mt: '-2px',
                flexShrink: 0,
                color: 'primary.main'
              }}
            >
              <PhiIcons.action.openExternal size={13} aria-hidden />
            </IconButton>
          </Tooltip>
        )}
      </Box>
    </Box>
  )
}
