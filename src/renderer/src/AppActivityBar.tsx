import { navigationCopy } from './lib/navigationCopy'
import { useUiLanguage } from './lib/i18n'
import { memo, useCallback, useEffect, useRef, type FocusEvent, type MouseEvent } from 'react'
import { Box, Fade, IconButton, Paper, Popper, Tooltip, useMediaQuery } from '@mui/material'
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
import AppWorkspaceSidebar, { type WorkspaceSidebarDataProps } from './AppWorkspaceSidebar'
import { PhiIcons } from './icons'
import type { WorkspaceSidebarPreviewController } from './lib/app-shell/useWorkspaceSidebarPreview'
import { WORKSPACE_SIDEBAR_PREVIEW_OPEN_DELAY_MS } from './lib/workspaceSidebarPreviewMachine'
import type { WorkspaceSidebarMode } from './lib/workspaceSidebar'
import { resourceUi } from './lib/resourceUi'
import {
  isPointerWithinWorkspaceSidebarPreview,
  setWorkspaceSidebarPointerPosition,
  trackWorkspaceSidebarPointer
} from './lib/workspaceSidebarPreviewPointer'

const activityBarWidth = 48
const activityBarHoverPreviewDelayMs = WORKSPACE_SIDEBAR_PREVIEW_OPEN_DELAY_MS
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

function isFocusVisibleTarget(element: HTMLElement): boolean {
  if (typeof element.matches !== 'function') return false
  try {
    return element.matches(':focus-visible')
  } catch {
    return false
  }
}

function isFocusWithinWorkspaceSidebarPreview(): boolean {
  if (typeof document === 'undefined') return false
  const active = document.activeElement
  if (!(active instanceof Node)) return false
  const region =
    document.querySelector('[data-phi-workspace-sidebar-preview-region]') ??
    document.getElementById('workspace-sidebar-preview')
  return Boolean(region?.contains(active))
}

function WorkspaceSidebarNavButton({
  mode,
  label,
  icon: Icon,
  active,
  useContentPreview,
  onPreviewPointerEnter,
  onPreviewPointerLeave,
  onPreviewKeyboardOpen,
  onPreviewBlur,
  onClick,
  previewOpen,
  onFocusPreview
}: {
  mode: WorkspaceSidebarMode
  label: string
  icon: typeof NavChatIcon
  active: boolean
  useContentPreview: boolean
  onPreviewPointerEnter: (mode: WorkspaceSidebarMode, anchorEl: HTMLElement) => void
  onPreviewPointerLeave: (mode: WorkspaceSidebarMode, event: MouseEvent<HTMLElement>) => void
  onPreviewKeyboardOpen: (mode: WorkspaceSidebarMode, anchorEl: HTMLElement) => void
  onPreviewBlur: (event: FocusEvent<HTMLElement>) => void
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
  previewOpen: boolean
  onFocusPreview: () => void
}): React.JSX.Element {
  useUiLanguage()
  const button = (
    <IconButton
      size="small"
      aria-label={label}
      aria-expanded={useContentPreview ? previewOpen : undefined}
      aria-controls={previewOpen ? 'workspace-sidebar-preview' : undefined}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowRight' || !useContentPreview) return
        event.preventDefault()
        onPreviewKeyboardOpen(mode, event.currentTarget)
        onFocusPreview()
      }}
      color={active ? 'primary' : 'default'}
      sx={activityBarButtonSx(active)}
      onMouseEnter={(event) => {
        if (!useContentPreview) return
        onPreviewPointerEnter(mode, event.currentTarget)
      }}
      onMouseLeave={(event) => {
        onPreviewPointerLeave(mode, event)
      }}
      onFocus={(event) => {
        if (!useContentPreview || !isFocusVisibleTarget(event.currentTarget)) return
        onPreviewKeyboardOpen(mode, event.currentTarget)
      }}
      onBlur={useContentPreview ? onPreviewBlur : undefined}
      onClick={(event) => {
        if (event.detail > 0) event.currentTarget.blur()
        onClick(event)
      }}
    >
      <Icon fontSize="small" />
    </IconButton>
  )

  // Keep the same button mounted while its content preview fades out.
  return (
    <Tooltip
      title={active || useContentPreview ? '' : label}
      placement="right"
      enterDelay={activityBarHoverPreviewDelayMs}
      describeChild
      disableHoverListener={active || useContentPreview}
      disableFocusListener={active || useContentPreview}
      disableTouchListener={active || useContentPreview}
    >
      {button}
    </Tooltip>
  )
}

export type AppActivityBarProps = {
  isWorkspaceSidebarModeExpanded: (mode: WorkspaceSidebarMode) => boolean
  shouldUseWorkspaceSidebarPreview: (mode: WorkspaceSidebarMode) => boolean
  onSelectWorkspaceView: (view: 'chat' | 'projects', anchorEl: HTMLElement) => void
  onSelectWorkspaceSidebarMode: (mode: WorkspaceSidebarMode) => void
  refreshAnalysisJupyterRuntimeStatus: () => Promise<void>
  refreshPhiPlugins: () => Promise<void>
  refreshSkills: () => Promise<void>
  refreshMcpServers: () => Promise<void>
  refreshWrappers: () => Promise<void>
  setIsSettingsOpen: (open: boolean) => void

  preview: WorkspaceSidebarPreviewController
  isWorkspaceSidebarPreviewBlocked?: boolean
  workspaceSidebarPreviewWidth: number

  sidebarProps: WorkspaceSidebarDataProps
  onPreviewNavigate: () => void
}

function AppActivityBarImpl({
  isWorkspaceSidebarModeExpanded,
  shouldUseWorkspaceSidebarPreview,
  onSelectWorkspaceView,
  onSelectWorkspaceSidebarMode,
  refreshAnalysisJupyterRuntimeStatus,
  refreshPhiPlugins,
  refreshSkills,
  refreshMcpServers,
  refreshWrappers,
  setIsSettingsOpen,
  preview,
  isWorkspaceSidebarPreviewBlocked = false,
  workspaceSidebarPreviewWidth,
  sidebarProps,
  onPreviewNavigate
}: AppActivityBarProps): React.JSX.Element {
  useUiLanguage()
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const {
    isOpen: isWorkspaceSidebarPreviewOpen,
    activeTarget,
    displayedTarget,
    mode: workspaceSidebarPreviewMode,
    interactionLocked: previewInteractionLocked,
    dialogActive: previewDialogActive,
    dialogHidden: previewDialogHidden,
    pointerEnterButton,
    pointerLeaveButton,
    openImmediate,
    pointerEnterSurface,
    requestSoftClose,
    cancelSoftClose,
    setInteractionLocked,
    setDialogActive,
    hardDismiss,
    notifyExitComplete
  } = preview

  const displayedPreviewMode = displayedTarget?.mode ?? workspaceSidebarPreviewMode
  const previewPointerInsideRef = useRef(false)
  const skipPreviewFocusRef = useRef(false)
  const refreshInFlightRef = useRef(new Set<WorkspaceSidebarMode>())

  useEffect(() => {
    if (!isWorkspaceSidebarPreviewOpen) {
      previewPointerInsideRef.current = false
    }
  }, [isWorkspaceSidebarPreviewOpen])

  useEffect(
    () =>
      trackWorkspaceSidebarPointer(() => {
        const inside = isPointerWithinWorkspaceSidebarPreview()
        const wasInside = previewPointerInsideRef.current
        previewPointerInsideRef.current = inside
        if (inside) {
          cancelSoftClose()
        } else if (wasInside && !isFocusWithinWorkspaceSidebarPreview()) {
          requestSoftClose(false)
        }
      }),
    [cancelSoftClose, requestSoftClose]
  )

  const refreshersRef = useRef<Partial<Record<WorkspaceSidebarMode, () => Promise<void>>>>({})
  useEffect(() => {
    refreshersRef.current = {
      runtime: refreshAnalysisJupyterRuntimeStatus,
      plugins: refreshPhiPlugins,
      skills: refreshSkills,
      mcp: refreshMcpServers,
      wrappers: refreshWrappers
    }
  }, [
    refreshAnalysisJupyterRuntimeStatus,
    refreshPhiPlugins,
    refreshSkills,
    refreshMcpServers,
    refreshWrappers
  ])

  const openMode = activeTarget?.mode ?? null
  useEffect(() => {
    if (!openMode) return
    const refresh = refreshersRef.current[openMode]
    if (!refresh || refreshInFlightRef.current.has(openMode)) return
    refreshInFlightRef.current.add(openMode)
    void refresh()
      .catch(() => undefined)
      .finally(() => refreshInFlightRef.current.delete(openMode))
  }, [openMode])

  const handlePreviewKeyboardOpen = useCallback(
    (mode: WorkspaceSidebarMode, anchorEl: HTMLElement): void => {
      if (skipPreviewFocusRef.current) return
      openImmediate(mode, anchorEl, 'keyboard')
    },
    [openImmediate]
  )

  const handleButtonPointerLeave = useCallback(
    (mode: WorkspaceSidebarMode, event: MouseEvent<HTMLElement>): void => {
      setWorkspaceSidebarPointerPosition({ x: event.clientX, y: event.clientY })
      previewPointerInsideRef.current = isPointerWithinWorkspaceSidebarPreview()
      pointerLeaveButton(mode)
    },
    [pointerLeaveButton]
  )

  const handleButtonBlur = useCallback(
    (event: FocusEvent<HTMLElement>): void => {
      const nextFocused = event.relatedTarget
      const region =
        document.querySelector('[data-phi-workspace-sidebar-preview-region]') ??
        document.getElementById('workspace-sidebar-preview')
      if (nextFocused instanceof Node && region?.contains(nextFocused)) {
        cancelSoftClose()
        return
      }
      requestSoftClose()
    },
    [cancelSoftClose, requestSoftClose]
  )

  const handleWorkspaceSidebarPreviewEnter = useCallback((): void => {
    const inside = isPointerWithinWorkspaceSidebarPreview()
    previewPointerInsideRef.current = inside
    if (!inside) return
    pointerEnterSurface()
  }, [pointerEnterSurface])

  const handleWorkspaceSidebarPreviewFocus = useCallback(
    (event: FocusEvent<HTMLElement>): void => {
      if (!event.currentTarget.contains(event.target)) return
      cancelSoftClose()
    },
    [cancelSoftClose]
  )

  const handleWorkspaceSidebarPreviewLeave = useCallback(
    (event: MouseEvent<HTMLElement>): void => {
      setWorkspaceSidebarPointerPosition({ x: event.clientX, y: event.clientY })
      const inside = isPointerWithinWorkspaceSidebarPreview()
      previewPointerInsideRef.current = inside
      if (!inside) requestSoftClose(false)
    },
    [requestSoftClose]
  )

  const handleWorkspaceSidebarPreviewBlur = useCallback(
    (event: FocusEvent<HTMLElement>): void => {
      const nextFocusedElement = event.relatedTarget
      if (nextFocusedElement instanceof Node && event.currentTarget.contains(nextFocusedElement)) {
        return
      }
      const inside = isPointerWithinWorkspaceSidebarPreview()
      if (!inside) requestSoftClose(false)
    },
    [requestSoftClose]
  )

  const focusPreview = useCallback((): void => {
    window.requestAnimationFrame(() => {
      const previewEl = document.getElementById('workspace-sidebar-preview')
      const first = previewEl?.querySelector<HTMLElement>(
        'input:not([disabled]), button:not([disabled]), [tabindex="0"]'
      )
      const target = first ?? previewEl
      target?.focus()
    })
  }, [])

  const closeWorkspaceSidebarPreview = hardDismiss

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
    <>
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
            mode={mode}
            label={label}
            icon={icon}
            active={isWorkspaceSidebarModeExpanded(mode)}
            useContentPreview={shouldUseWorkspaceSidebarPreview(mode)}
            previewOpen={isWorkspaceSidebarPreviewOpen && workspaceSidebarPreviewMode === mode}
            onPreviewPointerEnter={pointerEnterButton}
            onPreviewPointerLeave={handleButtonPointerLeave}
            onPreviewKeyboardOpen={handlePreviewKeyboardOpen}
            onPreviewBlur={handleButtonBlur}
            onFocusPreview={focusPreview}
            onClick={(event) => {
              closeWorkspaceSidebarPreview()
              if (mode === 'conversations' || mode === 'projects') {
                onSelectWorkspaceView(
                  mode === 'conversations' ? 'chat' : 'projects',
                  event.currentTarget
                )
              } else {
                onSelectWorkspaceSidebarMode(mode)
              }
            }}
          />
        ))}
        <Box sx={{ flex: 1 }} />
        <IconButton
          size="small"
          aria-label={navigationCopy.settings}
          sx={{ ...activityBarButtonSx(false), mb: 1 }}
          onClick={() => {
            closeWorkspaceSidebarPreview()
            setIsSettingsOpen(true)
          }}
        >
          <NavSettingsIcon fontSize="small" />
        </IconButton>
      </Box>

      <Popper
        open={isWorkspaceSidebarPreviewOpen}
        anchorEl={displayedTarget?.anchorEl ?? null}
        transition
        placement="right-start"
        modifiers={[
          {
            name: 'offset',
            options: { offset: [0, 6] }
          },
          {
            name: 'preventOverflow',
            options: { padding: 8 }
          }
        ]}
        sx={{
          visibility:
            previewDialogHidden || isWorkspaceSidebarPreviewBlocked ? 'hidden' : 'visible',
          zIndex: (muiTheme) =>
            previewInteractionLocked || !isWorkspaceSidebarPreviewOpen
              ? muiTheme.zIndex.modal - 1
              : muiTheme.zIndex.tooltip
        }}
      >
        {({ TransitionProps }) => (
          <Box
            data-phi-workspace-sidebar-preview-region
            data-phi-preview-dialog-active={previewDialogActive || undefined}
            onMouseEnter={handleWorkspaceSidebarPreviewEnter}
            onMouseLeave={handleWorkspaceSidebarPreviewLeave}
            onFocus={handleWorkspaceSidebarPreviewFocus}
            onBlur={handleWorkspaceSidebarPreviewBlur}
            sx={{
              position: 'relative',
              '&::before': {
                content: '""',
                position: 'absolute',
                left: -6,
                width: 6,
                top: 0,
                bottom: 0
              }
            }}
          >
            <Fade
              {...TransitionProps}
              timeout={reduceMotion ? 0 : { enter: 180, exit: 120 }}
              easing={{ enter: 'ease-out', exit: 'ease-in' }}
              onExited={() => {
                TransitionProps?.onExited?.()
                notifyExitComplete()
              }}
            >
              <Paper
                id="workspace-sidebar-preview"
                role="region"
                aria-label={navigationCopy.navigationPreview}
                tabIndex={-1}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || !event.currentTarget.contains(event.target as Node))
                    return
                  event.preventDefault()
                  closeWorkspaceSidebarPreview()
                  const anchor = displayedTarget?.anchorEl
                  if (anchor?.isConnected && document.activeElement !== anchor) {
                    skipPreviewFocusRef.current = true
                    anchor.focus({ preventScroll: true })
                    skipPreviewFocusRef.current = false
                  }
                }}
                data-phi-workspace-sidebar-hover-preview={displayedPreviewMode}
                inert={
                  !isWorkspaceSidebarPreviewOpen ||
                  previewDialogHidden ||
                  isWorkspaceSidebarPreviewBlocked
                }
                aria-hidden={
                  !isWorkspaceSidebarPreviewOpen ||
                  previewDialogHidden ||
                  isWorkspaceSidebarPreviewBlocked ||
                  undefined
                }
                elevation={8}
                sx={{
                  width: workspaceSidebarPreviewWidth,
                  maxHeight: 'min(420px, calc(100vh - 96px))',
                  mt: isMac ? -0.5 : 0.5,
                  overflow: 'hidden',
                  borderRadius: 2,
                  border: 1,
                  borderColor: 'divider',
                  bgcolor: 'background.default',
                  boxShadow: (muiTheme) =>
                    muiTheme.palette.mode === 'dark'
                      ? '0 18px 46px rgba(0, 0, 0, 0.48)'
                      : '0 18px 46px rgba(12, 26, 32, 0.18)'
                }}
              >
                <AppWorkspaceSidebar
                  key={displayedPreviewMode}
                  {...sidebarProps}
                  isSidebarOpen
                  sidebarWidth={workspaceSidebarPreviewWidth}
                  activeView="chat"
                  activeChatView={null}
                  onStartSidebarResize={() => undefined}
                  workspaceSidebarMode={displayedPreviewMode}
                  compactHoverPreview
                  onPreviewInteractionChange={setInteractionLocked}
                  onPreviewDialogChange={setDialogActive}
                  onPreviewNavigate={onPreviewNavigate}
                />
              </Paper>
            </Fade>
          </Box>
        )}
      </Popper>
    </>
  )
}

// Same rationale as AppWorkspaceSidebar's comparator: App() re-renders on
// every agent-stream event, but this bar's own visible state only depends on
// these fields and App's memoized shared sidebar data. Stream-only changes
// do not rebuild resource previews; refreshed resource arrays do.
function appActivityBarPropsEqual(prev: AppActivityBarProps, next: AppActivityBarProps): boolean {
  return (
    prev.isWorkspaceSidebarModeExpanded === next.isWorkspaceSidebarModeExpanded &&
    prev.shouldUseWorkspaceSidebarPreview === next.shouldUseWorkspaceSidebarPreview &&
    prev.onSelectWorkspaceView === next.onSelectWorkspaceView &&
    prev.preview.state === next.preview.state &&
    prev.isWorkspaceSidebarPreviewBlocked === next.isWorkspaceSidebarPreviewBlocked &&
    prev.workspaceSidebarPreviewWidth === next.workspaceSidebarPreviewWidth &&
    prev.sidebarProps === next.sidebarProps &&
    prev.onPreviewNavigate === next.onPreviewNavigate
  )
}

const AppActivityBar = memo(AppActivityBarImpl, appActivityBarPropsEqual)

export default AppActivityBar
