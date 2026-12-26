import { Box, Typography } from '@mui/material'
import { memo, type ReactNode } from 'react'
import { WINDOW_TITLEBAR_HEIGHT } from '../lib/windowChromeLayout'

const isMac = typeof window !== 'undefined' && window.platform === 'darwin'

const DETAIL_MAIN_SX = {
  flex: 1,
  minWidth: 0,
  height: '100vh',
  overflow: 'hidden',
  display: 'flex',
  flexDirection: 'column'
} as const

const DETAIL_HEADER_SX = {
  height: WINDOW_TITLEBAR_HEIGHT,
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  px: 2,
  borderBottom: 1,
  borderColor: 'divider',
  backgroundColor: 'transparent',
  WebkitAppRegion: isMac ? 'drag' : 'no-drag',
  zIndex: 7
} as const

const DETAIL_TITLE_SX = { fontWeight: 600 } as const

/**
 * Shared detail-pane shell for MCP, Skill, and Wrapper management views.
 * Aligns header height to `WINDOW_TITLEBAR_HEIGHT` (44px) and scopes Electron
 * window drag region strictly to macOS.
 */
export const ResourceWorkspaceDetailPage = memo(function ResourceWorkspaceDetailPage({
  title,
  children
}: {
  title: string
  children: ReactNode
}): React.JSX.Element {
  return (
    <Box component="main" sx={DETAIL_MAIN_SX}>
      <Box sx={DETAIL_HEADER_SX}>
        <Typography variant="subtitle2" sx={DETAIL_TITLE_SX}>
          {title}
        </Typography>
      </Box>
      {children}
    </Box>
  )
})
