import { useUiLanguage } from '../../../lib/i18n'
import { workspacePanelCardBorderColor } from '../../../lib/workspaceAtmosphere'
import { visualizationCopy } from '../lib/visualizationCopy'
import { ToggleButton, ToggleButtonGroup } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'

import { PhiIcons } from '../../../icons'

const viewSwitchSx: SxProps<Theme> = (theme) => {
  const isDark = theme.palette.mode === 'dark'
  return {
    flexShrink: 0,
    p: 0.3,
    bgcolor: alpha(theme.palette.text.primary, isDark ? 0.08 : 0.045),
    border: '1px solid',
    borderColor: workspacePanelCardBorderColor(theme),
    borderRadius: 999,
    '& .MuiToggleButtonGroup-grouped': {
      border: '1px solid transparent',
      borderRadius: '999px !important',
      mx: 0,
      px: 1.25,
      py: 0.375,
      gap: 0.75,
      textTransform: 'none',
      fontSize: 13,
      fontWeight: 650,
      color: 'text.secondary',
      lineHeight: 1.4,
      transition: 'background-color 150ms ease, color 150ms ease, border-color 150ms ease'
    },
    '& .MuiToggleButton-root:hover': {
      bgcolor: alpha(theme.palette.text.primary, isDark ? 0.05 : 0.03)
    },
    '& .MuiToggleButton-root.Mui-selected': {
      backgroundClip: 'padding-box',
      bgcolor: isDark
        ? alpha(theme.palette.common.white, 0.12)
        : alpha(theme.palette.common.white, 0.54),
      borderColor: isDark
        ? alpha(theme.palette.common.white, 0.16)
        : 'rgba(15, 23, 42, 0.10)',
      color: 'primary.main',
      boxShadow: isDark ? '0 1px 3px rgba(0, 0, 0, 0.32)' : '0 1px 3px rgba(15, 23, 42, 0.08)'
    },
    '& .MuiToggleButton-root.Mui-selected:hover': {
      bgcolor: isDark
        ? alpha(theme.palette.common.white, 0.15)
        : alpha(theme.palette.common.white, 0.62)
    }
  }
}

export function VisualizationViewSwitch({
  segment,
  onChange
}: {
  segment: 'overview' | 'templates'
  onChange: (segment: 'overview' | 'templates') => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <ToggleButtonGroup
      exclusive
      size="small"
      value={segment}
      aria-label={visualizationCopy.viewMode}
      data-phi-visualization-segment={segment}
      onChange={(_event, value: 'overview' | 'templates' | null) => {
        if (value) onChange(value)
      }}
      sx={viewSwitchSx}
    >
      <ToggleButton value="overview">
        <PhiIcons.file.document size={14} />
        <span>{visualizationCopy.overview}</span>
      </ToggleButton>
      <ToggleButton value="templates">
        <PhiIcons.file.image size={14} />
        <span>{visualizationCopy.templates}</span>
      </ToggleButton>
    </ToggleButtonGroup>
  )
}
