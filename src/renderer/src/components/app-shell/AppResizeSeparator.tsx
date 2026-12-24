import { Box } from '@mui/material'
import type { MouseEvent } from 'react'

/**
 * Draggable vertical splitter used between the main column and the docked
 * workspace side panel. The visible line is 1px; the hit area is widened by a
 * pseudo element so it stays easy to grab.
 */
export function AppResizeSeparator({
  label,
  onMouseDown
}: {
  label: string
  onMouseDown: (event: MouseEvent<HTMLDivElement>) => void
}): React.JSX.Element {
  return (
    <Box
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      onMouseDown={onMouseDown}
      sx={{
        width: '1px',
        flexShrink: 0,
        position: 'relative',
        cursor: 'col-resize',
        zIndex: 5,
        WebkitAppRegion: 'no-drag',
        backgroundColor: 'transparent',
        transition: 'background-color 160ms ease',
        '&:hover': {
          backgroundColor: 'primary.main'
        },
        '&::before': {
          content: '""',
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: -4,
          right: -4
        },
        '@media (prefers-reduced-motion: reduce)': {
          transition: 'none'
        }
      }}
    />
  )
}
