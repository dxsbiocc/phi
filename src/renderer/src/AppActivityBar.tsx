import { navigationCopy } from './lib/navigationCopy'
import {
  preloadSettingsDialog,
  preloadWorkspaceSidebarWithDetail
} from './lib/app-shell/sidePanelPreload'
import { useUiLanguage } from './lib/i18n'
import { GLASS_BACKDROP } from './minimalTheme/tokens'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, type MouseEvent } from 'react'
import { Box, IconButton, Tooltip } from '@mui/material'
import { alpha, type SxProps, type Theme } from '@mui/material/styles'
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
import { workspaceSidebarRailBgColor } from './lib/workspaceAtmosphere'
import type { WorkspaceSidebarMode } from './lib/workspaceSidebar'
import { resourceUi } from './lib/resourceUi'

const activityBarWidth = 48
const activityBarTooltipDelayMs = 350
const macTitlebarHeight = 44
const macContentTopGap = 8
const isMac = typeof window !== 'undefined' && window.platform === 'darwin'
const RAIL_MAGNIFY_RADIUS_PX = 88
const RAIL_MAGNIFY_BOOST = 0.16
const RAIL_PILL_HEIGHT_PX = 18
const RAIL_SPRING_EASING = 'cubic-bezier(0.22, 1.24, 0.36, 1)'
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

const ACTIVITY_BAR_ICON_BOX_SX = {
  alignItems: 'center',
  display: 'inline-flex',
  flexShrink: 0,
  height: activityBarIconBoxSize,
  justifyContent: 'center',
  lineHeight: 0,
  width: activityBarIconBoxSize
} as const

const ACTIVITY_BAR_SPACER_SX = { flex: 1 } as const

function ActivityBarIconBox({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <Box component="span" sx={ACTIVITY_BAR_ICON_BOX_SX}>
      {children}
    </Box>
  )
}

function createActivityBarPhiIcon(Icon: PhiIconComponent): ActivityBarIconComponent {
  return function ActivityBarPhiIcon({ fontSize, size }: ActivityBarIconProps): React.JSX.Element {
    return (
      <ActivityBarIconBox>
        <Icon size={activityBarIconSize(fontSize, size, activityBarPhiIconGlyphSize)} />
      </ActivityBarIconBox>
    )
  }
}

const REACT_ICON_STYLE = { display: 'block' } as const

function createActivityBarReactIcon(Icon: IconType): ActivityBarIconComponent {
  const defaultGlyphSize = activityBarOpticalGlyphSize.get(Icon) ?? activityBarReactIconGlyphSize
  return function ActivityBarReactIcon({
    fontSize,
    size
  }: ActivityBarIconProps): React.JSX.Element {
    return (
      <ActivityBarIconBox>
        <Icon
          aria-hidden
          focusable="false"
          size={activityBarIconSize(fontSize, size, defaultGlyphSize)}
          style={REACT_ICON_STYLE}
        />
      </ActivityBarIconBox>
    )
  }
}

function createActivityBarButtonSx(active: boolean, mb?: number): SxProps<Theme> {
  return {
    ...(mb !== undefined ? { mb } : null),
    WebkitAppRegion: 'no-drag',
    borderRadius: 1.5,
    color: active ? 'primary.main' : 'text.secondary',
    bgcolor: (muiTheme) =>
      active
        ? alpha(muiTheme.palette.primary.main, muiTheme.palette.mode === 'dark' ? 0.16 : 0.1)
        : 'transparent',
    transform: 'scale(var(--phi-rail-scale, 1))',
    transition: `transform 210ms ${RAIL_SPRING_EASING}, color 160ms ease, background-color 180ms ease`,
    '&:hover': {
      color: active ? 'primary.main' : 'text.primary',
      bgcolor: (muiTheme) =>
        active
          ? alpha(muiTheme.palette.primary.main, muiTheme.palette.mode === 'dark' ? 0.22 : 0.14)
          : muiTheme.palette.action.hover
    },
    '&:active': {
      transform: 'scale(calc(var(--phi-rail-scale, 1) * 0.9))'
    },
    '@media (prefers-reduced-motion: reduce)': {
      transform: 'none',
      transition: 'color 160ms ease, background-color 180ms ease',
      '&:active': {
        transform: 'none'
      }
    },
    '& svg': {
      color: 'inherit'
    }
  }
}

const ACTIVITY_BAR_BUTTON_SX_ACTIVE = createActivityBarButtonSx(true)
const ACTIVITY_BAR_BUTTON_SX_INACTIVE = createActivityBarButtonSx(false)
const ACTIVITY_BAR_SETTINGS_BUTTON_SX = createActivityBarButtonSx(false, 1)

function activityBarButtonSx(active: boolean): SxProps<Theme> {
  return active ? ACTIVITY_BAR_BUTTON_SX_ACTIVE : ACTIVITY_BAR_BUTTON_SX_INACTIVE
}

interface CachedRailButton {
  button: HTMLButtonElement
  centerY: number
}

function measureRailButtons(buttons: Iterable<HTMLButtonElement>): CachedRailButton[] {
  const measured: CachedRailButton[] = []
  for (const button of buttons) {
    const rect = button.getBoundingClientRect()
    measured.push({ button, centerY: rect.top + rect.height / 2 })
  }
  return measured
}

function applyRailScales(
  entries: readonly CachedRailButton[],
  lastScales: Map<HTMLButtonElement, string>,
  pointerY: number
): void {
  for (const entry of entries) {
    const distance = Math.abs(pointerY - entry.centerY)
    const nextScale =
      distance >= RAIL_MAGNIFY_RADIUS_PX
        ? '1'
        : (
            1 +
            RAIL_MAGNIFY_BOOST * 0.5 * (1 + Math.cos((Math.PI * distance) / RAIL_MAGNIFY_RADIUS_PX))
          ).toFixed(4)
    if (nextScale !== (lastScales.get(entry.button) ?? '1')) {
      lastScales.set(entry.button, nextScale)
      entry.button.style.setProperty('--phi-rail-scale', nextScale)
    }
  }
}

function resetRailScales(lastScales: Map<HTMLButtonElement, string>): void {
  for (const [button, scale] of lastScales.entries()) {
    if (scale !== '1') {
      button.style.setProperty('--phi-rail-scale', '1')
    }
  }
  lastScales.clear()
}

function useRailProximityScale(): {
  getButtonRef: (key: string) => (node: HTMLButtonElement | null) => void
  handleMouseEnter: () => void
  handleMouseMove: (event: MouseEvent<HTMLDivElement>) => void
  handleMouseLeave: () => void
  getButtonNode: (key: string) => HTMLButtonElement | null
} {
  const buttonMapRef = useRef(new Map<string, HTMLButtonElement>())
  const buttonRefCallbacksRef = useRef(new Map<string, (node: HTMLButtonElement | null) => void>())
  const cachedButtonsRef = useRef<CachedRailButton[]>([])
  const lastScalesRef = useRef(new Map<HTMLButtonElement, string>())
  const rafIdRef = useRef<number | null>(null)
  const pendingPointerYRef = useRef<number>(Infinity)

  const applyScaleFrame = useCallback(() => {
    rafIdRef.current = null
    const pointerY = pendingPointerYRef.current
    if (!Number.isFinite(pointerY)) return
    if (cachedButtonsRef.current.length === 0) {
      cachedButtonsRef.current = measureRailButtons(buttonMapRef.current.values())
    }
    applyRailScales(cachedButtonsRef.current, lastScalesRef.current, pointerY)
  }, [])

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) window.cancelAnimationFrame(rafIdRef.current)
    }
  }, [])

  const getButtonRef = useCallback((key: string) => {
    let callback = buttonRefCallbacksRef.current.get(key)
    if (!callback) {
      callback = (node: HTMLButtonElement | null): void => {
        if (node) {
          buttonMapRef.current.set(key, node)
        } else {
          buttonMapRef.current.delete(key)
        }
        cachedButtonsRef.current = []
      }
      buttonRefCallbacksRef.current.set(key, callback)
    }
    return callback
  }, [])

  const handleMouseEnter = useCallback(() => {
    cachedButtonsRef.current = measureRailButtons(buttonMapRef.current.values())
  }, [])

  const handleMouseMove = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      pendingPointerYRef.current = event.clientY
      if (rafIdRef.current === null) {
        rafIdRef.current = window.requestAnimationFrame(applyScaleFrame)
      }
    },
    [applyScaleFrame]
  )

  const handleMouseLeave = useCallback(() => {
    pendingPointerYRef.current = Infinity
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    resetRailScales(lastScalesRef.current)
    cachedButtonsRef.current = []
  }, [])

  const getButtonNode = useCallback((key: string) => buttonMapRef.current.get(key) ?? null, [])

  return { getButtonRef, handleMouseEnter, handleMouseMove, handleMouseLeave, getButtonNode }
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
  mode,
  label,
  icon: Icon,
  active,
  buttonRef,
  onClick
}: {
  mode: WorkspaceSidebarMode
  label: string
  icon: typeof NavChatIcon
  active: boolean
  buttonRef: (node: HTMLButtonElement | null) => void
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
}): React.JSX.Element {
  return (
    <Tooltip title={label} placement="right" enterDelay={activityBarTooltipDelayMs}>
      <IconButton
        ref={buttonRef}
        data-phi-activity-bar-mode={mode}
        size="small"
        aria-label={label}
        aria-pressed={active}
        color={active ? 'primary' : 'default'}
        sx={activityBarButtonSx(active)}
        onPointerEnter={() => preloadWorkspaceSidebarWithDetail(mode)}
        onPointerDown={() => preloadWorkspaceSidebarWithDetail(mode)}
        onFocus={() => preloadWorkspaceSidebarWithDetail(mode)}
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
  /** Render seamlessly or as frosted glass over the immersive Home sky. */
  translucentHome?: boolean
  /** True when the adjacent left workspace sidebar is expanded. */
  sidebarOpen?: boolean
}

const ACTIVITY_BAR_SX_CACHE: Array<SxProps<Theme> | undefined> = new Array(4)

function buildActivityBarSx(translucentHome: boolean, sidebarOpen: boolean): SxProps<Theme> {
  const key = (translucentHome ? 1 : 0) | (sidebarOpen ? 2 : 0)
  const cached = ACTIVITY_BAR_SX_CACHE[key]
  if (cached) return cached
  const unifiedGlass = translucentHome && sidebarOpen
  const sx: SxProps<Theme> = (muiTheme) => ({
    width: activityBarWidth,
    height: '100vh',
    flexShrink: 0,
    position: 'relative',
    zIndex: 3,
    pt: isMac ? `${macTitlebarHeight + macContentTopGap}px` : 1,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.5,
    backgroundColor: sidebarOpen
      ? workspaceSidebarRailBgColor(muiTheme, translucentHome)
      : 'transparent',
    backgroundImage: 'none',
    backdropFilter: unifiedGlass ? GLASS_BACKDROP.sidebar : 'none',
    WebkitBackdropFilter: unifiedGlass ? GLASS_BACKDROP.sidebar : 'none',
    borderRight: 'none',
    transition: 'background-color 320ms ease',
    WebkitAppRegion: 'drag',
    '& > :not([data-phi-activity-bar-active-pill])': {
      position: 'relative',
      zIndex: 8
    }
  })
  ACTIVITY_BAR_SX_CACHE[key] = sx
  return sx
}

function useActivePillRef(
  activeMode: WorkspaceSidebarMode | null,
  getButtonNode: (key: string) => HTMLButtonElement | null
): React.RefObject<HTMLSpanElement | null> {
  const pillRef = useRef<HTMLSpanElement>(null)
  const lastTopRef = useRef<number>(56)
  useLayoutEffect(() => {
    const pill = pillRef.current
    if (!pill) return
    const button = activeMode ? getButtonNode(activeMode) : null
    if (!button) {
      pill.style.opacity = '0'
      pill.style.transform = `translate3d(0, ${lastTopRef.current}px, 0) scaleY(0.4)`
      return
    }
    const top = button.offsetTop + (button.offsetHeight - RAIL_PILL_HEIGHT_PX) / 2
    lastTopRef.current = top
    pill.style.opacity = '1'
    pill.style.transform = `translate3d(0, ${top}px, 0) scaleY(1)`
  }, [activeMode, getButtonNode])
  return pillRef
}

const ACTIVE_PILL_SX: SxProps<Theme> = {
  position: 'absolute',
  left: 2,
  top: 0,
  zIndex: 8,
  width: 3,
  height: RAIL_PILL_HEIGHT_PX,
  borderRadius: 999,
  bgcolor: 'primary.main',
  pointerEvents: 'none',
  opacity: 0,
  transform: 'translate3d(0, 56px, 0) scaleY(0.4)',
  transition: `transform 260ms ${RAIL_SPRING_EASING}, opacity 160ms ease`,
  '@media (prefers-reduced-motion: reduce)': {
    transition: 'none'
  }
}

function AppActivityBarImpl({
  isWorkspaceSidebarModeExpanded,
  onSelectWorkspaceSidebarMode,
  setIsSettingsOpen,
  translucentHome = false,
  sidebarOpen = false
}: AppActivityBarProps): React.JSX.Element {
  useUiLanguage()
  const { getButtonRef, handleMouseEnter, handleMouseMove, handleMouseLeave, getButtonNode } =
    useRailProximityScale()

  const handleOpenSettings = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      if (event.detail > 0) event.currentTarget.blur()
      setIsSettingsOpen(true)
    },
    [setIsSettingsOpen]
  )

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

  const activeMode =
    navigationItems.find(({ mode }) => isWorkspaceSidebarModeExpanded(mode))?.mode ?? null
  const pillRef = useActivePillRef(activeMode, getButtonNode)

  return (
    <Box
      className="app-activity-bar"
      data-phi-activity-bar-translucent={translucentHome ? 'true' : undefined}
      onMouseEnter={handleMouseEnter}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      sx={buildActivityBarSx(translucentHome, sidebarOpen)}
    >
      <Box
        ref={pillRef}
        component="span"
        aria-hidden
        data-phi-activity-bar-active-pill={activeMode ?? ''}
        sx={ACTIVE_PILL_SX}
      />
      {navigationItems.map(({ mode, label, icon }) => (
        <WorkspaceSidebarNavButton
          key={mode}
          mode={mode}
          label={label}
          icon={icon}
          active={activeMode === mode}
          buttonRef={getButtonRef(mode)}
          onClick={() => onSelectWorkspaceSidebarMode(mode)}
        />
      ))}
      <Box sx={ACTIVITY_BAR_SPACER_SX} />
      <Tooltip
        title={navigationCopy.settings}
        placement="right"
        enterDelay={activityBarTooltipDelayMs}
      >
        <IconButton
          ref={getButtonRef('settings')}
          size="small"
          aria-label={navigationCopy.settings}
          sx={ACTIVITY_BAR_SETTINGS_BUTTON_SX}
          onPointerEnter={preloadSettingsDialog}
          onPointerDown={preloadSettingsDialog}
          onFocus={preloadSettingsDialog}
          onClick={handleOpenSettings}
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
    prev.setIsSettingsOpen === next.setIsSettingsOpen &&
    prev.translucentHome === next.translucentHome &&
    prev.sidebarOpen === next.sidebarOpen
  )
}

const AppActivityBar = memo(AppActivityBarImpl, appActivityBarPropsEqual)

export default AppActivityBar
