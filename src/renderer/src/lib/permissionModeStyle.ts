import { alpha, type Theme } from '@mui/material/styles'
import type { SystemStyleObject } from '@mui/system'
import type { PermissionMode } from '../types'

export type PermissionSemanticTone = 'warning' | 'success' | 'error'

/**
 * Canonical semantic color mapping for permission approval across composer popovers,
 * project creation dialogs, and permission settings:
 * - `ask` (manual approval gate): `warning`
 * - `auto` (sandboxed auto-approval): `success`
 * - `full` (unrestricted full access): `error`
 */
export const PERMISSION_MODE_TONE = {
  ask: 'warning',
  auto: 'success',
  full: 'error'
} as const satisfies Record<PermissionMode, PermissionSemanticTone>

export function permissionToneColors(
  theme: Theme,
  toneKey: PermissionSemanticTone
): {
  color: string
  iconColor: string
  bgTint: string
  hoverBgTint: string
  iconBgTint: string
  borderTint: string
} {
  const tone = theme.palette[toneKey]
  const isDark = theme.palette.mode === 'dark'
  const color = isDark ? tone.light : (tone.darker ?? tone.dark)
  return {
    color,
    iconColor: color,
    bgTint: alpha(tone.main, isDark ? 0.22 : 0.12),
    hoverBgTint: alpha(tone.main, isDark ? 0.3 : 0.18),
    iconBgTint: alpha(tone.main, isDark ? 0.2 : 0.12),
    borderTint: alpha(tone.main, isDark ? 0.42 : 0.32)
  }
}

export function permissionModeColors(
  theme: Theme,
  mode: PermissionMode
): ReturnType<typeof permissionToneColors> {
  return permissionToneColors(theme, PERMISSION_MODE_TONE[mode])
}

export function permissionToggleButtonSx(
  mode: PermissionMode
): (theme: Theme) => SystemStyleObject<Theme> {
  return (theme) => {
    const isDark = theme.palette.mode === 'dark'
    const tone = theme.palette[PERMISSION_MODE_TONE[mode]]
    const { color, bgTint, hoverBgTint, borderTint } = permissionModeColors(theme, mode)
    return {
      color: 'text.secondary',
      '&:not(.Mui-disabled) [data-phi-permission-icon="true"]': {
        color
      },
      '&:hover': {
        bgcolor: alpha(tone.main, isDark ? 0.1 : 0.06),
        color
      },
      '&.Mui-disabled': {
        color: 'action.disabled'
      },
      '&.Mui-selected': {
        bgcolor: bgTint,
        color,
        borderColor: `${borderTint} !important`,
        zIndex: 1,
        '&:not(.Mui-disabled) [data-phi-permission-icon="true"]': {
          color
        },
        '&:hover': {
          bgcolor: hoverBgTint
        },
        '&.Mui-disabled': {
          bgcolor: 'action.disabledBackground',
          color: 'action.disabled',
          borderColor: `${theme.palette.divider} !important`
        }
      }
    }
  }
}

export function permissionOutlinedChipSx(
  mode: PermissionMode
): (theme: Theme) => SystemStyleObject<Theme> {
  return (theme) => {
    const { color, iconColor, borderTint } = permissionModeColors(theme, mode)
    return {
      color,
      borderColor: borderTint,
      '& .MuiChip-icon': {
        color: iconColor
      }
    }
  }
}

export function permissionOutlinedButtonSx(
  mode: PermissionMode
): (theme: Theme) => SystemStyleObject<Theme> {
  return (theme) => {
    const isDark = theme.palette.mode === 'dark'
    const tone = theme.palette[PERMISSION_MODE_TONE[mode]]
    const { color, borderTint } = permissionModeColors(theme, mode)
    return {
      color,
      borderColor: borderTint,
      '&:hover': {
        bgcolor: alpha(tone.main, isDark ? 0.14 : 0.08),
        borderColor: alpha(tone.main, isDark ? 0.56 : 0.48),
        color
      },
      '& .MuiButton-startIcon': {
        color: 'inherit'
      },
      '&.Mui-disabled': {
        color: 'action.disabled',
        borderColor: 'action.disabledBackground'
      }
    }
  }
}

export function permissionIconBadgeSx(
  mode: PermissionMode,
  size = 28
): (theme: Theme) => SystemStyleObject<Theme> {
  return (theme) => {
    const { iconColor, iconBgTint } = permissionModeColors(theme, mode)
    return {
      width: size,
      height: size,
      borderRadius: 0.75,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      bgcolor: iconBgTint,
      color: iconColor,
      flexShrink: 0
    }
  }
}
