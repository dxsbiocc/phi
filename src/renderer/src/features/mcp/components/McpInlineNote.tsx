import { Box, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { FiAlertCircle, FiAlertTriangle, FiCheckCircle, FiInfo } from 'react-icons/fi'
import { workspacePanelCardBorderColor } from '../../../lib/workspaceAtmosphere'

export type McpInlineNoteTone = 'neutral' | 'info' | 'success' | 'warning' | 'error'
export type McpInlineNoteVariant = 'plain' | 'inset'

function resolveToneColor(theme: Theme, tone: McpInlineNoteTone): string {
  switch (tone) {
    case 'info':
      return theme.palette.info.main
    case 'success':
      return theme.palette.success.main
    case 'warning':
      return theme.palette.warning.main
    case 'error':
      return theme.palette.error.main
    default:
      return theme.palette.text.secondary
  }
}

function resolveTextColor(
  theme: Theme,
  tone: McpInlineNoteTone,
  variant: McpInlineNoteVariant
): string {
  const isDark = theme.palette.mode === 'dark'
  if (variant === 'plain') {
    if (tone === 'error') return isDark ? theme.palette.error.light : theme.palette.error.dark
    if (tone === 'warning') return isDark ? theme.palette.warning.light : theme.palette.warning.dark
    return theme.palette.text.secondary
  }
  switch (tone) {
    case 'error':
      return isDark
        ? theme.palette.error.light
        : (theme.palette.error.darker ?? theme.palette.error.dark)
    case 'warning':
      return isDark
        ? theme.palette.warning.light
        : (theme.palette.warning.darker ?? theme.palette.warning.dark)
    case 'success':
      return isDark
        ? theme.palette.success.light
        : (theme.palette.success.darker ?? theme.palette.success.dark)
    case 'info':
      return isDark
        ? theme.palette.info.light
        : (theme.palette.info.darker ?? theme.palette.info.dark)
    default:
      return theme.palette.text.secondary
  }
}

function defaultNoteIcon(tone: McpInlineNoteTone): React.ReactNode {
  switch (tone) {
    case 'success':
      return <FiCheckCircle size={15} aria-hidden="true" />
    case 'warning':
      return <FiAlertTriangle size={15} aria-hidden="true" />
    case 'error':
      return <FiAlertCircle size={15} aria-hidden="true" />
    default:
      return <FiInfo size={15} aria-hidden="true" />
  }
}

/**
 * Quiet inline metadata / status note for MCP surfaces.
 *
 * - `variant="plain"`: zero background slab, zero border — renders static capability,
 *   auth, or runtime footnotes without false-alarm banner weight.
 * - `variant="inset"`: slim translucent glass strip with a 1px atmospheric or semantic
 *   hairline border for active progress, recoverable tool errors, or contextual warnings.
 */
export function McpInlineNote({
  tone = 'neutral',
  variant = 'plain',
  icon,
  action,
  role,
  sx,
  children
}: {
  tone?: McpInlineNoteTone
  variant?: McpInlineNoteVariant
  icon?: React.ReactNode
  action?: React.ReactNode
  role?: 'note' | 'status' | 'alert'
  sx?: SxProps<Theme>
  children: React.ReactNode
}): React.JSX.Element {
  const baseSx: SxProps<Theme> = (theme) => {
    const isDark = theme.palette.mode === 'dark'
    const toneColor = resolveToneColor(theme, tone)
    const textColor = resolveTextColor(theme, tone, variant)
    const isNeutralInset = tone === 'neutral'

    return {
      display: 'flex',
      alignItems: action ? 'center' : 'flex-start',
      gap: 1,
      color: textColor,
      fontSize: '0.8125rem',
      lineHeight: 1.55,
      ...(variant === 'inset'
        ? {
            px: 1.5,
            py: 1,
            borderRadius: '10px',
            border: '1px solid',
            borderColor: isNeutralInset
              ? workspacePanelCardBorderColor(theme)
              : alpha(toneColor, isDark ? 0.26 : 0.18),
            bgcolor: isNeutralInset
              ? alpha(theme.palette.text.primary, isDark ? 0.04 : 0.022)
              : alpha(toneColor, isDark ? 0.12 : 0.065)
          }
        : {}),
      '& [data-phi-mcp-note-icon="true"]': {
        display: 'inline-flex',
        alignItems: 'center',
        flexShrink: 0,
        mt: action ? 0 : '3px',
        color: tone === 'neutral' ? theme.palette.text.secondary : toneColor,
        opacity: tone === 'neutral' ? 0.78 : 0.92
      }
    }
  }

  return (
    <Box
      role={role}
      data-phi-mcp-inline-note={variant}
      data-phi-mcp-inline-note-tone={tone}
      sx={Array.isArray(sx) ? [baseSx, ...sx] : sx ? [baseSx, sx] : baseSx}
    >
      <Box component="span" data-phi-mcp-note-icon="true">
        {icon ?? defaultNoteIcon(tone)}
      </Box>
      <Typography
        component="div"
        variant="body2"
        sx={{
          flex: 1,
          minWidth: 0,
          color: 'inherit',
          fontSize: '0.8125rem',
          lineHeight: 1.55
        }}
      >
        {children}
      </Typography>
      {action ? <Box sx={{ flexShrink: 0, ml: 0.5 }}>{action}</Box> : null}
    </Box>
  )
}
