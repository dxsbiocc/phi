import { IconButton } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { PhiIcons } from '../../icons'
import { MOTION_EASE_OUT } from '../../lib/motionTokens'

export function CatalogAddButton({
  label,
  disabled = false,
  onClick
}: {
  label: string
  disabled?: boolean
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void
}): React.JSX.Element {
  return (
    <IconButton
      disableRipple
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      sx={(theme) => ({
        width: 32,
        height: 32,
        p: 0,
        flexShrink: 0,
        borderRadius: '50%',
        bgcolor: 'primary.main',
        color: 'primary.contrastText',
        transition: `transform 180ms ${MOTION_EASE_OUT}, background-color 160ms ease, box-shadow 180ms ease`,
        '& svg': {
          transition: `transform 200ms ${MOTION_EASE_OUT}`
        },
        '&:hover': {
          bgcolor: 'primary.dark',
          transform: 'translateY(-1px) scale(1.06)',
          boxShadow: `0 4px 12px ${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.42 : 0.32)}`,
          '& svg': {
            transform: 'rotate(90deg)'
          }
        },
        '&:active': {
          transform: 'translateY(0) scale(0.95)',
          boxShadow: 'none'
        },
        '&.Mui-focusVisible': {
          outline: '2px solid',
          outlineColor: 'primary.main',
          outlineOffset: 2
        },
        '&.Mui-disabled': {
          bgcolor: 'action.disabledBackground',
          color: 'action.disabled',
          boxShadow: 'none',
          transform: 'none'
        },
        '@media (prefers-reduced-motion: reduce)': {
          transition: 'none',
          '& svg': { transition: 'none' },
          '&:hover, &:active': { transform: 'none', '& svg': { transform: 'none' } }
        }
      })}
    >
      <PhiIcons.action.add size={20} />
    </IconButton>
  )
}
