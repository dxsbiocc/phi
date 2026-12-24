import { Box } from '@mui/material'
import { memo, useLayoutEffect, useRef, type RefObject } from 'react'
import type { SxProps, Theme } from '@mui/material/styles'

import {
  TITLEBAR_TRAILING_SPACE,
  WINDOW_TITLEBAR_HEIGHT,
  type WindowChromeLayout
} from '../../lib/windowChromeLayout'
import type { WorkspaceSidePanelMode } from '../../lib/workspaceSidePanelMode'
import {
  SIDE_PANEL_LAYOUT_MS,
  SIDE_PANEL_MOTION_EASING
} from '../../lib/app-shell/workspaceSidePanelMotion'
import MacWindowControls from '../MacWindowControls'
import WindowNavigationControls from '../WindowNavigationControls'
import { AnnihilationPortal } from '../AnnihilationPortal'
import { TopRightControls, titlebarChromeIconButtonSize } from './TopRightControls'
import { BackgroundJobArrivalNotice } from '../../features/jobs/components/BackgroundJobArrivalNotice'

/**
 * The two absolute-positioned chrome clusters of the app window: the macOS
 * traffic-light/navigation group on the left and the workspace panel toggles on
 * the right.
 *
 * Both are overlays rather than siblings inside the layout, and they must
 * render *after* every draggable workspace layer so an Electron drag region
 * cannot swallow their clicks. Keeping them in one component makes that
 * ordering a property of the tree instead of a property of where the JSX
 * happens to sit in App.tsx.
 */

/** Shared with TopRightControls so both clusters sit on one titlebar baseline. */
const titlebarChromeTopOffset = `${(WINDOW_TITLEBAR_HEIGHT - titlebarChromeIconButtonSize) / 2}px`
const titlebarChromeHorizontalInsetPx = 14
const titlebarChromeHorizontalInset = `${titlebarChromeHorizontalInsetPx}px`

const chromeClusterSx = {
  position: 'absolute',
  top: titlebarChromeTopOffset,
  display: 'flex',
  alignItems: 'center',
  pointerEvents: 'auto',
  zIndex: 30,
  WebkitAppRegion: 'no-drag'
} as const

function topLeftChromeSx(layout: WindowChromeLayout): SxProps<Theme> {
  return {
    ...chromeClusterSx,
    left: `${layout.topLeftChromeInset}px`,
    gap: `${layout.topLeftChromeGap}px`
  }
}

function topRightChromeSx({
  sidePanelOpen,
  sidePanelWidth,
  sidePanelOverlay,
  sidePanelResizing
}: {
  sidePanelOpen: boolean
  sidePanelWidth: number
  sidePanelOverlay: boolean
  sidePanelResizing: boolean
}): SxProps<Theme> {
  const shiftPx = sidePanelOpen ? sidePanelWidth + (sidePanelOverlay ? 0 : 1) : 0
  return {
    ...chromeClusterSx,
    right: titlebarChromeHorizontalInset,
    transform: shiftPx > 0 ? `translate3d(-${shiftPx}px, 0, 0)` : 'translate3d(0, 0, 0)',
    willChange: 'transform',
    transition: sidePanelResizing
      ? 'none'
      : `transform ${SIDE_PANEL_LAYOUT_MS}ms ${SIDE_PANEL_MOTION_EASING}`,
    '@media (prefers-reduced-motion: reduce)': {
      transition: 'none'
    }
  }
}

function useTrailingChromeReserve(overlayWidth: number): RefObject<HTMLDivElement | null> {
  const controlsRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const controls = controlsRef.current
    const windowLayout = controls?.parentElement
    if (!controls || !windowLayout) return
    // Scope the CSS custom property to `<main>` (the only consumer of
    // TITLEBAR_TRAILING_SPACE) so overlay toggles never invalidate styles across
    // the entire 100vw x 100vh root flex container.
    const target = (windowLayout.querySelector('main') as HTMLElement | null) ?? windowLayout
    let lastValue = ''
    // Docked panels already narrow the workspace column. Floating panels cover it.
    const reserveSpace = (): void => {
      const width = controls.getBoundingClientRect().width
      const nextValue = `calc(${width + overlayWidth}px + ${titlebarChromeHorizontalInset} + 8px)`
      if (nextValue === lastValue) return
      lastValue = nextValue
      target.style.setProperty(TITLEBAR_TRAILING_SPACE, nextValue)
    }
    reserveSpace()
    const observer = new ResizeObserver(reserveSpace)
    observer.observe(controls)
    return () => {
      observer.disconnect()
      target.style.removeProperty(TITLEBAR_TRAILING_SPACE)
    }
  }, [overlayWidth])
  return controlsRef
}

type AppWindowChromeProps = {
  isMac: boolean
  chromeLayout: WindowChromeLayout
  isSidebarOpen: boolean
  onToggleSidebar: () => void
  onOpenSessionSearch: () => void
  onCloseWindow: () => void
  onMinimizeWindow: () => void
  onToggleFullscreen: () => void
  activePanels: readonly WorkspaceSidePanelMode[]
  /** Rendered width of the docked/floating side panel. */
  sidePanelWidth: number
  /** A floating panel overlays the main column without consuming a dock separator. */
  sidePanelOverlay: boolean
  /** Disables position transition while the user drags the side-panel resize handle. */
  sidePanelResizing?: boolean
  onRefreshSidePanel: () => void
  onTogglePanel: (mode: WorkspaceSidePanelMode) => void
  onOpenBackgroundJob: (key: string) => void
}

export const AppWindowChrome = memo(function AppWindowChrome({
  isMac,
  chromeLayout,
  isSidebarOpen,
  onToggleSidebar,
  onOpenSessionSearch,
  onCloseWindow,
  onMinimizeWindow,
  onToggleFullscreen,
  activePanels,
  sidePanelWidth,
  sidePanelOverlay,
  sidePanelResizing = false,
  onRefreshSidePanel,
  onTogglePanel,
  onOpenBackgroundJob
}: AppWindowChromeProps): React.JSX.Element {
  const sidePanelOpen = activePanels.length > 0 && sidePanelWidth > 0
  const targetRightPx = sidePanelOpen
    ? sidePanelWidth + (sidePanelOverlay ? 0 : 1) + titlebarChromeHorizontalInsetPx
    : titlebarChromeHorizontalInsetPx
  const controlsRef = useTrailingChromeReserve(
    sidePanelOpen && sidePanelOverlay ? sidePanelWidth : 0
  )
  return (
    <>
      {isMac && (
        <Box data-phi-window-top-left-chrome="true" sx={topLeftChromeSx(chromeLayout)}>
          {chromeLayout.showMacWindowControls ? (
            <MacWindowControls
              onClose={onCloseWindow}
              onMinimize={onMinimizeWindow}
              onToggleFullscreen={onToggleFullscreen}
            />
          ) : null}
          <WindowNavigationControls
            isSidebarOpen={isSidebarOpen}
            onToggleSidebar={onToggleSidebar}
            onOpenSessionSearch={onOpenSessionSearch}
          />
        </Box>
      )}
      <Box
        ref={controlsRef}
        data-phi-workspace-top-right-chrome="true"
        data-phi-target-right-px={targetRightPx}
        sx={topRightChromeSx({
          sidePanelOpen,
          sidePanelWidth,
          sidePanelOverlay,
          sidePanelResizing
        })}
      >
        {/* The app-level chrome never offers a tree refresh; only the notebook
            titlebar does, which is why the refresh slot stays off here. */}
        <TopRightControls
          showSidePanelRefresh={false}
          sidePanelRefreshDisabled={false}
          showSidePanelButtons
          activePanels={activePanels}
          onRefreshSidePanel={onRefreshSidePanel}
          onTogglePanel={onTogglePanel}
        />
      </Box>
      {!activePanels.includes('jobs') && (
        <BackgroundJobArrivalNotice onOpen={(item) => onOpenBackgroundJob(item.key)} />
      )}
      <AnnihilationPortal />
    </>
  )
})
