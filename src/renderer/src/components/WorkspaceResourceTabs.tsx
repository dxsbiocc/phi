import { memo } from 'react'
import { navigationCopy } from '../lib/navigationCopy'
import { useUiLanguage } from '../lib/i18n'
import { Box, Tooltip, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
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
      sx={{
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
      }}
    >
      {tabs.map((tab) => {
        const selected = tab.key === activeKey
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
        return (
          <Box
            key={tab.key}
            role="tab"
            tabIndex={0}
            aria-selected={selected}
            data-phi-workspace-resource-tab={selected ? 'active' : 'inactive'}
            data-phi-workspace-resource-kind={tab.kind}
            data-phi-workspace-resource-key={tab.key}
            title={tab.kind === 'subagent' ? undefined : (tab.subtitle ?? title)}
            aria-label={tab.kind === 'subagent' ? title : undefined}
            onClick={() => {
              if (!selected) onSelect(tab)
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              if (!selected) onSelect(tab)
            }}
            sx={{
              border: 1,
              borderColor: selected
                ? (theme) => alpha(theme.palette.primary.main, 0.5)
                : (theme) => alpha(theme.palette.text.primary, 0.12),
              borderRadius: '999px',
              bgcolor: selected
                ? (theme) =>
                    alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.2 : 0.1)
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
                  ? (theme) =>
                      alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.24 : 0.14)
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
            }}
          >
            {tab.kind === 'subagent' ? (
              <AgentAvatar displayName={title} decorative />
            ) : tab.kind === 'session' && onDockSessionTab ? (
              <Box
                component="span"
                sx={{ position: 'relative', width: 18, height: 18, flexShrink: 0 }}
              >
                <Icon
                  className="workspace-session-tab-icon"
                  sx={{
                    position: 'absolute',
                    inset: 0,
                    fontSize: 18,
                    transition: 'opacity 120ms ease'
                  }}
                />
                <Tooltip
                  title={navigationCopy.moveToLeftSidebar}
                  enterDelay={400}
                  disableFocusListener
                >
                  <Box
                    component="span"
                    role="button"
                    tabIndex={0}
                    aria-label={navigationCopy.moveToLeftSidebar}
                    data-phi-session-tab-dock-action="true"
                    className="workspace-session-tab-dock-action"
                    onClick={(event) => {
                      event.stopPropagation()
                      onDockSessionTab(tab)
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      event.stopPropagation()
                      onDockSessionTab(tab)
                    }}
                    sx={{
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
                    }}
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
              <Icon sx={{ flexShrink: 0, fontSize: 18 }} />
            )}
            <Typography
              component="span"
              noWrap
              sx={{
                flex: 1,
                minWidth: 0,
                fontSize: '0.78rem',
                fontWeight: selected ? 800 : 650,
                lineHeight: '18px'
              }}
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
                sx={{
                  width: 7,
                  height: 7,
                  flexShrink: 0,
                  borderRadius: '50%',
                  bgcolor: '#E6B52A'
                }}
              />
            )}
            <Box
              className="workspace-resource-tab-close"
              component="span"
              role="button"
              aria-label={
                contentIconKinds[tab.kind]
                  ? resourceCatalogCopy.closeTab(title)
                  : navigationCopy.closeValue(title)
              }
              tabIndex={0}
              onClick={(event) => {
                event.stopPropagation()
                onClose(tab)
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                event.stopPropagation()
                onClose(tab)
              }}
              sx={{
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
              }}
            >
              <PhiIcons.action.close sx={{ fontSize: 14 }} />
            </Box>
          </Box>
        )
      })}
    </Box>
  )
})
