import { Box, Typography } from '@mui/material'
import { memo, type ReactNode } from 'react'

import {
  PreloadedWorkspaceFileHeader,
  PreloadedWorkspaceResourceHeader
} from '../../lib/app-shell/sidePanelPreload'
import {
  contentFadeInKeyframes,
  MOTION_CONTENT_SETTLE_MS,
  MOTION_EASE_OUT,
  MOTION_PANEL_LAYOUT_MS
} from '../../lib/motionTokens'
import {
  WINDOW_TITLEBAR_HEIGHT,
  workspaceTitlebarEndInset,
  type WindowChromeLayout
} from '../../lib/windowChromeLayout'
import type { WorkspaceSessionTab, WorkspaceTab } from '../../lib/workspaceResourceTabs'
import type { WorkspaceFileTab } from '../../useWorkspaceFileTabs'

/**
 * The workspace surface: the main column beside the navigation sidebar.
 *
 * It owns *where* things go — the blank titlebar strip, the tab strip above
 * the content, and which of the content slots fills the column — and nothing
 * about *what* those things are. Every piece of content is passed in already
 * built, so this module never reaches into session, file or notebook state.
 *
 * It also owns the empty `<main>` fallback used outside any workspace view,
 * because that is layout, not content.
 */

/** Which content slot fills the column. Decided by the caller, rendered here. */
export type WorkspaceViewMode = 'tabs' | 'file-preview' | 'analysis' | 'chat-empty' | 'chat'

export type WorkspaceResourceStrip = {
  tabs: WorkspaceTab[]
  activeKey: string | null
  onSelect: (tab: WorkspaceTab) => void
  onClose: (tab: WorkspaceTab) => void
  onDockSessionTab?: (tab: WorkspaceSessionTab) => void
}

export type WorkspaceFileStrip = {
  tabs: WorkspaceFileTab[]
  activeId: string | null
  onSelect: (tab: WorkspaceFileTab) => void
  onClose: (tab: WorkspaceFileTab) => void
}

export type WorkspaceViewContent = {
  /** Content of the selected workspace tab (chat, notebook, file or resource). */
  tabs: ReactNode
  /** Rendered file preview panel for the analysis file layout. */
  filePreview: ReactNode
  /** Rendered analysis view (notebook canvas). */
  analysis: ReactNode
  /** Conversation view. */
  chat: ReactNode
  /** Placement screen shown when no conversation is selected. */
  empty: ReactNode
}

function activeSlotContent(mode: WorkspaceViewMode, content: WorkspaceViewContent): ReactNode {
  if (mode === 'analysis') return content.analysis
  if (mode === 'chat-empty') return content.empty
  if (mode === 'chat') return content.chat
  if (mode === 'tabs') return content.tabs
  return content.filePreview
}

function resolveTitlebarTransition(transparentOverlay: boolean, bleedTransition?: string): string {
  if (transparentOverlay && bleedTransition === 'none') return 'none'
  const base = `padding-left ${MOTION_PANEL_LAYOUT_MS}ms ${MOTION_EASE_OUT}`
  if (transparentOverlay && bleedTransition) {
    const syncedInsets = bleedTransition.replace(/margin-left/g, 'left')
    return `${base}, ${syncedInsets}`
  }
  return base
}

function WorkspaceTitlebarStrip({
  chromeLayout,
  workspaceTitle,
  hideTitle,
  transparentOverlay = false,
  bleedLeftPx = 0,
  bleedRightPx = 0,
  bleedTransition,
  titlebarTrailing
}: {
  chromeLayout: WindowChromeLayout
  workspaceTitle: string
  hideTitle: boolean
  transparentOverlay?: boolean
  bleedLeftPx?: number
  bleedRightPx?: number
  bleedTransition?: string
  titlebarTrailing: ReactNode
}): React.JSX.Element {
  const titlebarTransition = resolveTitlebarTransition(transparentOverlay, bleedTransition)
  return (
    <Box
      data-phi-workspace-titlebar="true"
      data-phi-workspace-titlebar-overlay={transparentOverlay ? 'true' : undefined}
      sx={{
        height: WINDOW_TITLEBAR_HEIGHT,
        ...(transparentOverlay
          ? { position: 'absolute', top: 0, left: `${bleedLeftPx}px`, right: `${bleedRightPx}px` }
          : { flexShrink: 0 }),
        display: 'flex',
        alignItems: 'center',
        backgroundColor: 'transparent',
        WebkitAppRegion: 'drag',
        zIndex: 7,
        pl: `${chromeLayout.mainColumnTitlebarInset}px`,
        pr: workspaceTitlebarEndInset,
        transition: titlebarTransition,
        '@media (prefers-reduced-motion: reduce)': {
          transition: 'none'
        }
      }}
    >
      <Box
        sx={{
          flex: titlebarTrailing ? '1 1 320px' : 1,
          minWidth: 0,
          height: '100%',
          display: 'flex',
          alignItems: 'center'
        }}
      >
        <Box sx={{ width: '100%', maxWidth: 860, mx: 'auto', px: 3, minWidth: 0 }}>
          {hideTitle ? null : (
            <Typography
              variant="subtitle2"
              title={workspaceTitle}
              sx={{
                maxWidth: { xs: 220, sm: 360, md: 520 },
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontWeight: 600
              }}
            >
              {workspaceTitle}
            </Typography>
          )}
        </Box>
      </Box>
      {titlebarTrailing}
    </Box>
  )
}

function WorkspaceColumnBody({
  mode,
  chromeLayout,
  resourceStrip,
  fileStrip,
  content
}: {
  mode: WorkspaceViewMode
  chromeLayout: WindowChromeLayout
  resourceStrip: WorkspaceResourceStrip
  fileStrip: WorkspaceFileStrip
  content: WorkspaceViewContent
}): React.JSX.Element {
  if (mode === 'analysis') return <>{content.analysis}</>
  if (mode === 'chat-empty') return <>{content.empty}</>
  if (mode === 'chat') return <>{content.chat}</>
  return mode === 'tabs' ? (
    <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <PreloadedWorkspaceResourceHeader
        tabs={resourceStrip.tabs}
        activeKey={resourceStrip.activeKey}
        onSelect={resourceStrip.onSelect}
        onClose={resourceStrip.onClose}
        onDockSessionTab={resourceStrip.onDockSessionTab}
        leadingChromeInset={chromeLayout.mainColumnTitlebarInset}
      />
      <Box
        sx={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          // clip, not hidden: a hidden box can still be scrolled by focus or scrollIntoView,
          // which shifted the whole chat column under the sidebar.
          overflow: 'clip'
        }}
      >
        {content.tabs}
      </Box>
    </Box>
  ) : (
    <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <PreloadedWorkspaceFileHeader
        tabs={fileStrip.tabs}
        activeId={fileStrip.activeId}
        onSelect={fileStrip.onSelect}
        onClose={fileStrip.onClose}
        leadingChromeInset={chromeLayout.mainColumnTitlebarInset}
      />
      <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>{content.filePreview}</Box>
    </Box>
  )
}

type WorkspaceViewProps = {
  /** False outside any workspace view, where the column is an empty placeholder. */
  active: boolean
  /** True while a right-side panel is maximized across the workspace column. */
  hidden?: boolean
  /** Optional negative left bleed so the immersive Home sky extends behind the left chrome. */
  bleedLeftPx?: number
  /** Optional negative right bleed so the immersive Home sky extends behind docked right panels. */
  bleedRightPx?: number
  /** Synchronized margin transition when left/right panels animate. */
  bleedTransition?: string
  chromeLayout: WindowChromeLayout
  mode: WorkspaceViewMode
  workspaceTitle: string
  showTitlebar: boolean
  /** Hide the title while the home/placement surface owns the column. */
  hideTitle: boolean
  /** Optional trailing titlebar content, e.g. the open file's title tab. */
  titlebarTrailing: ReactNode
  resourceStrip: WorkspaceResourceStrip
  fileStrip: WorkspaceFileStrip
  content: WorkspaceViewContent
}

export const WorkspaceView = memo(
  function WorkspaceView({
    active,
    hidden = false,
    bleedLeftPx = 0,
    bleedRightPx = 0,
    bleedTransition,
    chromeLayout,
    mode,
    workspaceTitle,
    showTitlebar,
    hideTitle,
    titlebarTrailing,
    resourceStrip,
    fileStrip,
    content
  }: WorkspaceViewProps): React.JSX.Element {
    if (!active) {
      return (
        <Box
          component="main"
          sx={{ display: hidden ? 'none' : 'block', flex: 1, minWidth: 0, height: '100vh' }}
        />
      )
    }

    const transparentTitlebarOverlay = mode === 'chat-empty'

    return (
      <Box
        component="main"
        data-phi-workspace-surface={mode === 'chat-empty' ? 'home' : 'workspace'}
        sx={{
          position: 'relative',
          zIndex: 1,
          flex: 1,
          minWidth: 0,
          height: '100vh',
          overflow: 'hidden',
          display: hidden ? 'none' : 'flex',
          flexDirection: 'column',
          ml: bleedLeftPx > 0 ? `-${bleedLeftPx}px` : 0,
          mr: bleedRightPx > 0 ? `-${bleedRightPx}px` : 0,
          transition: bleedTransition,
          '@media (prefers-reduced-motion: reduce)': {
            transition: 'none'
          }
        }}
      >
        {showTitlebar ? (
          <WorkspaceTitlebarStrip
            chromeLayout={chromeLayout}
            workspaceTitle={workspaceTitle}
            hideTitle={hideTitle}
            transparentOverlay={transparentTitlebarOverlay}
            bleedLeftPx={bleedLeftPx}
            bleedRightPx={bleedRightPx}
            bleedTransition={bleedTransition}
            titlebarTrailing={titlebarTrailing}
          />
        ) : null}
        <Box
          key={mode === 'chat-empty' ? 'home' : 'workspace'}
          sx={{
            flex: 1,
            minHeight: 0,
            minWidth: 0,
            display: 'flex',
            overflow: 'hidden',
            ...(mode !== 'chat-empty'
              ? {
                  animation: `${contentFadeInKeyframes} ${MOTION_CONTENT_SETTLE_MS}ms ${MOTION_EASE_OUT}`,
                  '@media (prefers-reduced-motion: reduce)': {
                    animation: 'none'
                  }
                }
              : {})
          }}
        >
          <WorkspaceColumnBody
            mode={mode}
            chromeLayout={chromeLayout}
            resourceStrip={resourceStrip}
            fileStrip={fileStrip}
            content={content}
          />
        </Box>
      </Box>
    )
  },
  (prev, next) =>
    prev.active === next.active &&
    prev.hidden === next.hidden &&
    prev.bleedLeftPx === next.bleedLeftPx &&
    prev.bleedRightPx === next.bleedRightPx &&
    prev.bleedTransition === next.bleedTransition &&
    prev.chromeLayout === next.chromeLayout &&
    prev.mode === next.mode &&
    prev.showTitlebar === next.showTitlebar &&
    (!next.showTitlebar ||
      (prev.workspaceTitle === next.workspaceTitle &&
        prev.hideTitle === next.hideTitle &&
        prev.titlebarTrailing === next.titlebarTrailing)) &&
    (next.mode !== 'tabs' || prev.resourceStrip === next.resourceStrip) &&
    (next.mode !== 'file-preview' ||
      (prev.fileStrip.tabs === next.fileStrip.tabs &&
        prev.fileStrip.activeId === next.fileStrip.activeId &&
        prev.fileStrip.onSelect === next.fileStrip.onSelect &&
        prev.fileStrip.onClose === next.fileStrip.onClose)) &&
    activeSlotContent(prev.mode, prev.content) === activeSlotContent(next.mode, next.content)
)
