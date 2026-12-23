import { navigationCopy } from './lib/navigationCopy'
import { useUiLanguage } from './lib/i18n'
import { memo, type MouseEvent } from 'react'
import { Box, IconButton, Tooltip } from '@mui/material'
import type { SxProps, Theme } from '@mui/material/styles'
import type { IconType } from 'react-icons'
import {
  GoBook,
  GoComment,
  GoContainer,
  GoFileDirectory,
  GoGear,
  GoPackage,
  GoProject,
  GoWorkflow
} from 'react-icons/go'
import { PhiIcons } from './icons'
import type { WorkspaceSidebarMode } from './lib/workspaceSidebar'
import { resourceUi } from './lib/resourceUi'

const activityBarWidth = 48
const activityBarTooltipDelayMs = 350
const macTitlebarHeight = 44
const macContentTopGap = 8
const isMac = typeof window !== 'undefined' && window.platform === 'darwin'
type PhiIconComponent = typeof PhiIcons.nav.settings
type ActivityBarIconFontSize = 'inherit' | 'small' | 'medium' | 'large'
type ActivityBarIconProps = {
  fontSize?: ActivityBarIconFontSize
  size?: number | string
}
type ActivityBarIconComponent = (props: ActivityBarIconProps) => React.JSX.Element
const activityBarIconBoxSize = 24
// SiJupyter fills its 0..24 viewBox vertically with solid arcs, whereas Octicons include internal
// padding; calibrate per-glyph sizes so every icon in the 48px rail shares an ~17.5px optical box.
const activityBarPhiIconGlyphSize = 20
const activityBarReactIconGlyphSize = 20
const activityBarOpticalGlyphSize = new Map<IconType, number>([
  [GoComment, 20],
  [GoProject, 20.5],
  [GoFileDirectory, 20.5],
  [GoPackage, 20],
  [GoBook, 18.5],
  [GoWorkflow, 19],
  [GoContainer, 19],
  [GoGear, 19]
])

function activityBarIconSize(
  fontSize?: ActivityBarIconFontSize,
  size?: number | string,
  defaultSize: number | string = activityBarPhiIconGlyphSize
): number | string {
  if (size !== undefined) return size
  if (fontSize === 'inherit') return '1em'
  if (fontSize === 'small') return defaultSize
  if (fontSize === 'large') return '2.1875rem'
  return defaultSize
}

function ActivityBarIconBox({ children }: { children: React.ReactNode }): React.JSX.Element {
  useUiLanguage()
  return (
    <Box
      component="span"
      sx={{
        alignItems: 'center',
        display: 'inline-flex',
        flexShrink: 0,
        height: activityBarIconBoxSize,
        justifyContent: 'center',
        lineHeight: 0,
        width: activityBarIconBoxSize
      }}
    >
      {children}
    </Box>
  )
}

function createActivityBarPhiIcon(Icon: PhiIconComponent): ActivityBarIconComponent {
  return function ActivityBarPhiIcon({ fontSize, size }: ActivityBarIconProps): React.JSX.Element {
    useUiLanguage()
    return (
      <ActivityBarIconBox>
        <Icon size={activityBarIconSize(fontSize, size, activityBarPhiIconGlyphSize)} />
      </ActivityBarIconBox>
    )
  }
}

function createActivityBarReactIcon(Icon: IconType): ActivityBarIconComponent {
  const defaultGlyphSize = activityBarOpticalGlyphSize.get(Icon) ?? activityBarReactIconGlyphSize
  return function ActivityBarReactIcon({
    fontSize,
    size
  }: ActivityBarIconProps): React.JSX.Element {
    useUiLanguage()
    return (
      <ActivityBarIconBox>
        <Icon
          aria-hidden
          focusable="false"
          size={activityBarIconSize(fontSize, size, defaultGlyphSize)}
          style={{ display: 'block' }}
        />
      </ActivityBarIconBox>
    )
  }
}

function activityBarButtonSx(active: boolean): SxProps<Theme> {
  return {
    WebkitAppRegion: 'no-drag',
    color: active ? 'primary.main' : 'text.secondary',
    '&:hover': {
      color: active ? 'primary.main' : 'text.primary',
      bgcolor: 'action.hover'
    },
    '& svg': {
      color: 'inherit'
    }
  } as const
}

const NavChatIcon = createActivityBarReactIcon(GoComment)
const NavProjectsIcon = createActivityBarReactIcon(GoProject)
const NavFilesIcon = createActivityBarReactIcon(GoFileDirectory)
const NavRuntimeIcon = createActivityBarPhiIcon(PhiIcons.nav.runtime)
const NavPluginsIcon = createActivityBarReactIcon(GoPackage)
const NavSkillsIcon = createActivityBarReactIcon(GoBook)
const NavMcpIcon = createActivityBarReactIcon(GoWorkflow)
const NavWrappersIcon = createActivityBarReactIcon(GoContainer)
const NavSettingsIcon = createActivityBarReactIcon(GoGear)

function WorkspaceSidebarNavButton({
  label,
  icon: Icon,
  active,
  onClick
}: {
  label: string
  icon: typeof NavChatIcon
  active: boolean
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Tooltip title={label} placement="right" enterDelay={activityBarTooltipDelayMs}>
      <IconButton
        size="small"
        aria-label={label}
        aria-pressed={active}
        color={active ? 'primary' : 'default'}
        sx={activityBarButtonSx(active)}
        onClick={(event) => {
          if (event.detail > 0) event.currentTarget.blur()
          onClick(event)
        }}
      >
        <Icon fontSize="small" />
      </IconButton>
    </Tooltip>
  )
}

export type AppActivityBarProps = {
  isWorkspaceSidebarModeExpanded: (mode: WorkspaceSidebarMode) => boolean
  onSelectWorkspaceSidebarMode: (mode: WorkspaceSidebarMode) => void
  setIsSettingsOpen: (open: boolean) => void
}

function AppActivityBarImpl({
  isWorkspaceSidebarModeExpanded,
  onSelectWorkspaceSidebarMode,
  setIsSettingsOpen
}: AppActivityBarProps): React.JSX.Element {
  useUiLanguage()

  const navigationItems = [
    { mode: 'conversations', label: navigationCopy.conversation2, icon: NavChatIcon },
    { mode: 'projects', label: navigationCopy.project, icon: NavProjectsIcon },
    { mode: 'files', label: navigationCopy.file, icon: NavFilesIcon },
    { mode: 'runtime', label: navigationCopy.runtime, icon: NavRuntimeIcon },
    { mode: 'plugins', label: resourceUi.plugins, icon: NavPluginsIcon },
    { mode: 'skills', label: resourceUi.skills, icon: NavSkillsIcon },
    { mode: 'mcp', label: resourceUi.connectors, icon: NavMcpIcon },
    { mode: 'wrappers', label: resourceUi.wrappers, icon: NavWrappersIcon }
  ] as const

  return (
    <Box
      className="app-activity-bar"
      sx={{
        width: activityBarWidth,
        height: '100vh',
        flexShrink: 0,
        position: 'relative',
        zIndex: 1,
        pt: isMac ? `${macTitlebarHeight + macContentTopGap}px` : 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 0.5,
        backgroundColor: (muiTheme) =>
          muiTheme.palette.mode === 'dark' ? muiTheme.palette.background.default : '#FFFFFF',
        WebkitAppRegion: 'drag',
        '& > *': {
          position: 'relative',
          zIndex: 8
        }
      }}
    >
      {navigationItems.map(({ mode, label, icon }) => (
        <WorkspaceSidebarNavButton
          key={mode}
          label={label}
          icon={icon}
          active={isWorkspaceSidebarModeExpanded(mode)}
          onClick={() => onSelectWorkspaceSidebarMode(mode)}
        />
      ))}
      <Box sx={{ flex: 1 }} />
      <Tooltip
        title={navigationCopy.settings}
        placement="right"
        enterDelay={activityBarTooltipDelayMs}
      >
        <IconButton
          size="small"
          aria-label={navigationCopy.settings}
          sx={{ ...activityBarButtonSx(false), mb: 1 }}
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur()
            setIsSettingsOpen(true)
          }}
        >
          <NavSettingsIcon fontSize="small" />
        </IconButton>
      </Tooltip>
    </Box>
  )
}

function appActivityBarPropsEqual(prev: AppActivityBarProps, next: AppActivityBarProps): boolean {
  return (
    prev.isWorkspaceSidebarModeExpanded === next.isWorkspaceSidebarModeExpanded &&
    prev.onSelectWorkspaceSidebarMode === next.onSelectWorkspaceSidebarMode &&
    prev.setIsSettingsOpen === next.setIsSettingsOpen
  )
}

const AppActivityBar = memo(AppActivityBarImpl, appActivityBarPropsEqual)

export default AppActivityBar
