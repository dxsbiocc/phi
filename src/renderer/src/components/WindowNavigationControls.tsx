import { Box, IconButton, Tooltip } from '@mui/material'
import { preloadSessionSearchPanel } from '../lib/app-shell/sidePanelPreload'
import { useUiLanguage } from '../lib/i18n'
import { windowUiCopy } from '../lib/windowUiCopy'
import { GoSearch, GoSidebarCollapse, GoSidebarExpand } from 'react-icons/go'

/**
 * Sits to the right of the macOS traffic lights (MacWindowControls): a
 * sidebar toggle and session search.
 *
 * Like MacWindowControls, this does NOT position itself or declare its own
 * `-webkit-app-region` boundary -- App.tsx wraps both inside one shared
 * absolutely-positioned, no-drag container. See MacWindowControls' own
 * comment for why two separate sibling no-drag regions is worth avoiding.
 */
export default function WindowNavigationControls({
  isSidebarOpen,
  onToggleSidebar,
  onOpenSessionSearch
}: {
  isSidebarOpen: boolean
  onToggleSidebar: () => void
  onOpenSessionSearch: () => void
}): React.JSX.Element {
  useUiLanguage()
  const iconButtonSx = {
    width: 28,
    height: 28,
    borderRadius: 1.5,
    color: 'text.secondary',
    '&:hover': {
      bgcolor: 'action.hover',
      color: 'text.primary'
    },
    '&.Mui-disabled': {
      color: 'text.disabled'
    },
    '& svg': {
      display: 'block'
    }
  }
  const SidebarToggleIcon = isSidebarOpen ? GoSidebarCollapse : GoSidebarExpand

  return (
    <Box
      data-phi-window-navigation-controls="true"
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 0.25,
        WebkitAppRegion: 'no-drag'
      }}
    >
      <Tooltip
        title={isSidebarOpen ? windowUiCopy.collapseSidebar : windowUiCopy.expandSidebar}
        placement="bottom"
      >
        <IconButton
          size="small"
          aria-label={isSidebarOpen ? windowUiCopy.collapseSidebar : windowUiCopy.expandSidebar}
          aria-pressed={isSidebarOpen}
          data-phi-window-sidebar-toggle-icon={isSidebarOpen ? 'collapse' : 'expand'}
          onClick={onToggleSidebar}
          sx={{
            ...iconButtonSx,
            color: isSidebarOpen ? 'primary.main' : 'text.secondary',
            '&:hover': {
              bgcolor: 'action.hover',
              color: isSidebarOpen ? 'primary.main' : 'text.primary'
            }
          }}
        >
          <SidebarToggleIcon size={20.5} />
        </IconButton>
      </Tooltip>
      <Tooltip
        title={`${windowUiCopy.searchChats} (${navigator.platform.toLowerCase().includes('mac') ? '⌘K' : 'Ctrl+K'})`}
      >
        <IconButton
          size="small"
          aria-label={windowUiCopy.searchChats}
          onPointerEnter={preloadSessionSearchPanel}
          onPointerDown={preloadSessionSearchPanel}
          onFocus={preloadSessionSearchPanel}
          onClick={onOpenSessionSearch}
          sx={iconButtonSx}
        >
          <GoSearch size={20} />
        </IconButton>
      </Tooltip>
    </Box>
  )
}
