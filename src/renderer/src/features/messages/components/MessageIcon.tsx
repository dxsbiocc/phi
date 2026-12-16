import { Box } from '@mui/material'
import { alpha, lighten } from '@mui/material/styles'
import { FiAlertTriangle, FiCheckCircle, FiInfo, FiXCircle } from 'react-icons/fi'
import { PhiIcons } from '../../../icons'
import type { PackageManagerType } from '../../../../../shared/packageManagerTypes'
import { messageAccentColor, type MessageKind, type SystemNoticeSeverity } from '../lib/messages'

function PackageTypeIcon({ type }: { type: PackageManagerType }): React.JSX.Element {
  switch (type) {
    case 'plugin':
      return <PhiIcons.entity.plugin size={16} />
    case 'skill':
      return <PhiIcons.entity.skill size={16} />
    case 'wrapper':
      return <PhiIcons.entity.wrapper size={16} />
    case 'mcp':
      return <PhiIcons.entity.mcp size={16} />
  }
}

function NoticeSeverityIcon({ severity }: { severity: SystemNoticeSeverity }): React.JSX.Element {
  switch (severity) {
    case 'error':
      return <FiXCircle size={16} />
    case 'warning':
      return <FiAlertTriangle size={16} />
    case 'success':
      return <FiCheckCircle size={16} />
    default:
      return <FiInfo size={16} />
  }
}

/**
 * Circular soft-tinted avatar inspired by the GroupChat feed layout.
 * Translucent disc fill adapts cleanly across light and dark modes.
 */
export function MessageIcon({
  kind,
  packageType,
  noticeSeverity,
  size = 34
}: {
  kind: MessageKind
  packageType?: PackageManagerType
  noticeSeverity?: SystemNoticeSeverity
  size?: number
}): React.JSX.Element {
  const accent = messageAccentColor(kind, packageType, noticeSeverity)
  const iconKind =
    kind === 'system-notice'
      ? `notice-${noticeSeverity ?? 'info'}`
      : kind === 'package-update'
        ? `package-${packageType ?? 'skill'}`
        : kind

  return (
    <Box
      aria-hidden="true"
      data-phi-message-icon={iconKind}
      sx={(theme) => ({
        width: size,
        height: size,
        borderRadius: '50%',
        flexShrink: 0,
        display: 'grid',
        placeItems: 'center',
        color: theme.palette.mode === 'dark' ? lighten(accent, 0.35) : accent,
        bgcolor: alpha(accent, theme.palette.mode === 'dark' ? 0.22 : 0.12),
        border: 1,
        borderColor: alpha(accent, theme.palette.mode === 'dark' ? 0.34 : 0.18),
        transition: 'transform 160ms ease, background-color 160ms ease',
        '&:hover': {
          transform: 'scale(1.05)',
          bgcolor: alpha(accent, theme.palette.mode === 'dark' ? 0.28 : 0.18)
        },
        '@media (prefers-reduced-motion: reduce)': {
          transition: 'none',
          '&:hover': { transform: 'none' }
        }
      })}
    >
      {kind === 'system-notice' ? (
        <NoticeSeverityIcon severity={noticeSeverity ?? 'info'} />
      ) : kind === 'package-update' ? (
        <PackageTypeIcon type={packageType ?? 'skill'} />
      ) : (
        <PhiIcons.state.launching size={16} />
      )}
    </Box>
  )
}
