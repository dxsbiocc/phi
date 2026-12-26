import { memo, useCallback, type KeyboardEvent, type MouseEvent } from 'react'
import { navigationCopy } from '../lib/navigationCopy'
import { useUiLanguage } from '../lib/i18n'
import { Box, Tooltip, Typography } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
import { VscLayoutSidebarLeftDock } from 'react-icons/vsc'
import { PhiIcons } from '../icons'
import { ResourceIcon, type ResourceIconProps } from './ResourceIcon'
import { AgentAvatar } from './AgentAvatar'
import { SessionBeaconDot } from './SessionBeaconDot'
import { useActiveTabScroll } from './app-shell/useActiveTabScroll'
import { resourceCatalogCopy, resourceUi } from '../lib/resourceUi'
import { agentDisplayLabel } from '../lib/agentAvatar'
import { TAB_BEACON_SIZE_PX } from '../lib/sessionBeacon'
import type { ResourceIconRef } from '../../../shared/resourceIconTypes'
import type {
  WorkspaceFileWorkspaceTab,
  WorkspaceSessionTab,
  WorkspaceTab,
  WorkspaceTabKind
} from '../lib/workspaceResourceTabs'

type ResourceIconComponent = typeof PhiIcons.nav.runtime

const resourceIcons: Record<WorkspaceTabKind, ResourceIconComponent> = {
  session: PhiIcons.nav.chat,
  subagent: PhiIcons.entity.agent,
  file: PhiIcons.file.document,
  directory: PhiIcons.file.directory,
  notebook: PhiIcons.file.jupyter,
  runtime: PhiIcons.nav.runtime,
  plugins: PhiIcons.nav.plugins,
  skills: PhiIcons.nav.skills,
  mcp: PhiIcons.nav.mcp,
  wrappers: PhiIcons.nav.wrappers
}

const contentIconKinds: Partial<Record<WorkspaceTabKind, ResourceIconProps['kind']>> = {
  plugins: 'plugin',
  skills: 'skill',
  mcp: 'mcp',
  wrappers: 'wrapper'
}

const TAB_STRIP_SX = {
  flex: 1,
  minWidth: 0,
  display: 'flex',
  alignItems: 'center',
  gap: 0.55,
  overflowX: 'auto',
  alignSelf: 'stretch',
  py: 0.65,
  WebkitAppRegion: 'drag',
  scrollbarWidth: 'none',
  '&::-webkit-scrollbar': { display: 'none' }
} as const

function buildTabItemSx(selected: boolean): SxProps<Theme> {
  return {
    border: 1,
    borderColor: selected
      ? (theme) => alpha(theme.palette.primary.main, 0.5)
      : (theme) => alpha(theme.palette.text.primary, 0.12),
    borderRadius: '999px',
    bgcolor: selected
      ? (theme) => alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.2 : 0.1)
      : (theme) => alpha(theme.palette.background.paper, 0.56),
    color: selected ? 'text.primary' : 'text.secondary',
    cursor: selected ? 'default' : 'pointer',
    display: 'flex',
    alignItems: 'center',
    gap: 0.4,
    flex: '0 0 min(156px, 100%)',
    minWidth: 0,
    maxWidth: 156,
    height: 32,
    px: 0.6,
    pl: 1,
    lineHeight: 1,
    WebkitAppRegion: 'no-drag',
    '&:hover': {
      bgcolor: selected
        ? (theme) => alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.24 : 0.14)
        : (theme) => alpha(theme.palette.action.hover, 0.68),
      color: 'text.primary'
    },
    '& svg': {
      color: selected ? 'primary.main' : 'inherit'
    },
    '&:hover .workspace-resource-tab-close': {
      opacity: 1,
      pointerEvents: 'auto'
    },
    '&:hover .workspace-session-tab-icon': {
      opacity: 0
    },
    '&:hover .workspace-session-tab-dock-action': {
      opacity: 1,
      pointerEvents: 'auto'
    }
  }
}

const TAB_ITEM_SELECTED_SX = buildTabItemSx(true)
const TAB_ITEM_INACTIVE_SX = buildTabItemSx(false)
const TAB_SESSION_ICON_WRAP_SX = {
  position: 'relative',
  width: 18,
  height: 18,
  flexShrink: 0
} as const
const TAB_SESSION_ICON_SX = {
  position: 'absolute',
  inset: 0,
  fontSize: 18,
  transition: 'opacity 120ms ease'
} as const
const TAB_DOCK_BTN_SX: SxProps<Theme> = {
  position: 'absolute',
  inset: -3,
  width: 24,
  height: 24,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: '50%',
  opacity: 0,
  pointerEvents: 'none',
  cursor: 'pointer',
  color: 'primary.main',
  transition: 'opacity 120ms ease, background-color 120ms ease',
  WebkitAppRegion: 'no-drag',
  '&:hover, &:focus-visible': {
    bgcolor: (theme) => alpha(theme.palette.primary.main, 0.12),
    outline: 'none'
  }
}
const TAB_ICON_SX = { flexShrink: 0, fontSize: 18 } as const
const TAB_TITLE_SELECTED_SX = {
  flex: 1,
  minWidth: 0,
  fontSize: '0.78rem',
  fontWeight: 800,
  lineHeight: '18px'
} as const
const TAB_TITLE_INACTIVE_SX = {
  flex: 1,
  minWidth: 0,
  fontSize: '0.78rem',
  fontWeight: 650,
  lineHeight: '18px'
} as const
const TAB_DIRTY_DOT_SX = {
  width: 7,
  height: 7,
  flexShrink: 0,
  borderRadius: '50%',
  bgcolor: '#E6B52A'
} as const
const TAB_CLOSE_BTN_SX: SxProps<Theme> = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: 17,
  height: 17,
  ml: 'auto',
  borderRadius: '50%',
  color: 'text.disabled',
  opacity: 0,
  pointerEvents: 'none',
  transition: 'opacity 120ms ease, background-color 120ms ease, color 120ms ease',
  WebkitAppRegion: 'no-drag',
  '&:hover': {
    bgcolor: (theme) => alpha(theme.palette.text.primary, 0.08),
    color: 'text.primary'
  }
}
const TAB_CLOSE_ICON_SX = { fontSize: 14 } as const

const WorkspaceResourceTabItem = memo(function WorkspaceResourceTabItem({
  tab,
  selected,
  onSelect,
  onClose,
  onDockSessionTab,
  connectorIcon,
  fileIcon
}: {
  tab: WorkspaceTab
  selected: boolean
  onSelect: (tab: WorkspaceTab) => void
  onClose: (tab: WorkspaceTab) => void
  onDockSessionTab?: (tab: WorkspaceSessionTab) => void
  connectorIcon?: (icon?: ResourceIconRef) => React.ReactNode
  fileIcon?: (tab: WorkspaceFileWorkspaceTab) => React.ReactNode
}): React.JSX.Element {
  useUiLanguage()
  const Icon = resourceIcons[tab.kind]
  const contentKind = contentIconKinds[tab.kind]
  const title =
    tab.kind === 'plugins' && tab.itemId === 'installed' ? resourceUi.plugins : tab.title
  const displayTitle =
    tab.kind === 'subagent'
      ? agentDisplayLabel(title)
      : tab.kind === 'wrappers' && title.includes('/')
        ? title.slice(title.lastIndexOf('/') + 1) || title
        : title

  const handleSelectClick = useCallback(() => {
    if (!selected) onSelect(tab)
  }, [onSelect, selected, tab])

  const handleSelectKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      if (!selected) onSelect(tab)
    },
    [onSelect, selected, tab]
  )

  const handleDockClick = useCallback(
    (event: MouseEvent<HTMLSpanElement>) => {
      event.stopPropagation()
      if (tab.kind === 'session' && onDockSessionTab) onDockSessionTab(tab)
    },
    [onDockSessionTab, tab]
  )

  const handleDockKeyDown = useCallback(
    (event: KeyboardEvent<HTMLSpanElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      event.stopPropagation()
      if (tab.kind === 'session' && onDockSessionTab) onDockSessionTab(tab)
    },
    [onDockSessionTab, tab]
  )

  const handleCloseClick = useCallback(
    (event: MouseEvent<HTMLSpanElement>) => {
      event.stopPropagation()
      onClose(tab)
    },
    [onClose, tab]
  )

  const handleCloseKeyDown = useCallback(
    (event: KeyboardEvent<HTMLSpanElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      event.stopPropagation()
      onClose(tab)
    },
    [onClose, tab]
  )

  return (
    <Box
      role="tab"
      tabIndex={0}
      aria-selected={selected}
      data-phi-workspace-resource-tab={selected ? 'active' : 'inactive'}
      data-phi-workspace-resource-kind={tab.kind}
      data-phi-workspace-resource-key={tab.key}
      title={tab.kind === 'subagent' ? undefined : (tab.subtitle ?? title)}
      aria-label={tab.kind === 'subagent' ? title : undefined}
      onClick={handleSelectClick}
      onKeyDown={handleSelectKeyDown}
      sx={selected ? TAB_ITEM_SELECTED_SX : TAB_ITEM_INACTIVE_SX}
    >
      {tab.kind === 'subagent' ? (
        <AgentAvatar displayName={title} decorative />
      ) : tab.kind === 'session' && onDockSessionTab ? (
        <Box component="span" sx={TAB_SESSION_ICON_WRAP_SX}>
          <Icon className="workspace-session-tab-icon" sx={TAB_SESSION_ICON_SX} />
          <Tooltip title={navigationCopy.moveToLeftSidebar} disableFocusListener>
            <Box
              component="span"
              role="button"
              tabIndex={0}
              aria-label={navigationCopy.moveToLeftSidebar}
              data-phi-session-tab-dock-action="true"
              className="workspace-session-tab-dock-action"
              onClick={handleDockClick}
              onKeyDown={handleDockKeyDown}
              sx={TAB_DOCK_BTN_SX}
            >
              <VscLayoutSidebarLeftDock aria-hidden focusable="false" size={18} />
            </Box>
          </Tooltip>
        </Box>
      ) : tab.kind === 'mcp' && connectorIcon ? (
        connectorIcon(tab.icon)
      ) : contentKind && 'icon' in tab && tab.icon ? (
        <ResourceIcon icon={tab.icon} kind={contentKind} size={20} fallbackSize={18} />
      ) : (tab.kind === 'file' || tab.kind === 'directory' || tab.kind === 'notebook') &&
        fileIcon ? (
        fileIcon(tab)
      ) : (
        <Icon sx={TAB_ICON_SX} />
      )}
      <Typography
        component="span"
        noWrap
        sx={selected ? TAB_TITLE_SELECTED_SX : TAB_TITLE_INACTIVE_SX}
      >
        {displayTitle}
      </Typography>
      {tab.kind === 'session' && tab.beaconKind && (
        <SessionBeaconDot
          kind={tab.beaconKind}
          sizePx={TAB_BEACON_SIZE_PX}
          slot="workspace-session-tab-beacon"
        />
      )}
      {(tab.kind === 'file' || tab.kind === 'notebook') && tab.dirty && (
        <Box
          component="span"
          role="img"
          aria-label={navigationCopy.unsavedChanges}
          data-phi-tab-unsaved="true"
          sx={TAB_DIRTY_DOT_SX}
        />
      )}
      <Box
        className="workspace-resource-tab-close"
        component="span"
        role="button"
        aria-label={
          contentKind ? resourceCatalogCopy.closeTab(title) : navigationCopy.closeValue(title)
        }
        tabIndex={0}
        onClick={handleCloseClick}
        onKeyDown={handleCloseKeyDown}
        sx={TAB_CLOSE_BTN_SX}
      >
        <PhiIcons.action.close sx={TAB_CLOSE_ICON_SX} />
      </Box>
    </Box>
  )
})

export const WorkspaceResourceTabs = memo(function WorkspaceResourceTabs({
  tabs,
  activeKey,
  onSelect,
  onClose,
  onDockSessionTab,
  connectorIcon,
  fileIcon
}: {
  tabs: WorkspaceTab[]
  activeKey: string | null
  onSelect: (tab: WorkspaceTab) => void
  onClose: (tab: WorkspaceTab) => void
  onDockSessionTab?: (tab: WorkspaceSessionTab) => void
  connectorIcon?: (icon?: ResourceIconRef) => React.ReactNode
  fileIcon?: (tab: WorkspaceFileWorkspaceTab) => React.ReactNode
}): React.JSX.Element {
  useUiLanguage()
  const stripRef = useActiveTabScroll(activeKey, tabs.length)
  return (
    <Box
      ref={stripRef}
      role="tablist"
      aria-label={navigationCopy.openResources}
      data-phi-workspace-resource-tabs="true"
      sx={TAB_STRIP_SX}
    >
      {tabs.map((tab) => (
        <WorkspaceResourceTabItem
          key={tab.key}
          tab={tab}
          selected={tab.key === activeKey}
          onSelect={onSelect}
          onClose={onClose}
          onDockSessionTab={onDockSessionTab}
          connectorIcon={connectorIcon}
          fileIcon={fileIcon}
        />
      ))}
    </Box>
  )
})
