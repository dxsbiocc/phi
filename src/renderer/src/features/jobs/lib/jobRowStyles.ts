import { alpha, type Theme } from '@mui/material/styles'
import type { SystemStyleObject } from '@mui/system'
import type { BackgroundJobVisualState } from './backgroundJobCategories'

export function jobRowStateSx(
  state: BackgroundJobVisualState
): (theme: Theme) => SystemStyleObject<Theme> {
  if (state === 'running') {
    return () => ({
      border: 'none',
      boxShadow: 'none',
      bgcolor: 'transparent',
      '&:hover': {
        bgcolor: 'action.hover',
        boxShadow: 'none'
      }
    })
  }
  if (state === 'error') {
    return (theme) => ({
      border: 'none',
      boxShadow: 'none',
      bgcolor: 'transparent',
      '& .MuiTypography-body2': {
        fontWeight: 500,
        color: 'text.secondary',
        textDecoration: 'line-through',
        textDecorationColor: alpha(
          theme.palette.text.secondary,
          theme.palette.mode === 'dark' ? 0.75 : 0.65
        )
      },
      '&:hover': {
        bgcolor: 'action.hover',
        boxShadow: 'none'
      }
    })
  }
  return () => ({
    border: 'none',
    boxShadow: 'none',
    bgcolor: 'transparent',
    '& .MuiTypography-body2': {
      fontWeight: 500,
      ...(state === 'cancelled' ? { color: 'text.secondary' } : null)
    },
    '&:hover': {
      bgcolor: 'action.hover',
      boxShadow: 'none'
    }
  })
}
