import { createElement, lazy, memo, Suspense, type ComponentType, type ReactElement } from 'react'
import type { WorkspaceSidePanelMode } from '../workspaceSidePanelMode'
import { preloadWorkspaceSidebarMode } from './lazyWorkspaceSidebars'

/**
 * Memoized dynamic-import loaders, synchronous component cache, and intent/idle
 * preloading for the right-side workspace panel shell, its four sub-panel chunks,
 * high-frequency dialogs (SessionSearchPanel, SettingsDialog, NewProjectDialog),
 * and the primary ChatView surface.
 *
 * Caching the resolved components synchronously allows callers to render preloaded
 * surfaces directly without crossing a React.lazy / Suspense microtask boundary,
 * eliminating the 2-hop cold-click waterfall on the first open.
 */

type WorkspaceSidePanelModule = typeof import('../../components/WorkspaceSidePanel')
type MessagesPanelModule = typeof import('../../features/messages/MessagesPanel')
type BackgroundJobsPanelModule = typeof import('../../features/jobs/BackgroundJobsPanel')
type TerminalPanelModule = typeof import('../../features/terminal/TerminalPanel')
type BrowserPanelModule = typeof import('../../features/browser/BrowserPanel')
type SessionSearchPanelModule = typeof import('../../features/session-search/SessionSearchPanel')
type SettingsDialogModule = typeof import('../../components/SettingsDialog')
type ChatViewModule = typeof import('../../features/chat/ChatView')
type NewProjectDialogModule = typeof import('../../features/project/NewProjectPanel')

type WorkspaceSidePanelComponent = WorkspaceSidePanelModule['WorkspaceSidePanel']
type MessagesPanelComponent = MessagesPanelModule['MessagesPanel']
type BackgroundJobsPanelComponent = BackgroundJobsPanelModule['BackgroundJobsPanel']
type TerminalPanelComponent = TerminalPanelModule['default']
type BrowserPanelComponent = BrowserPanelModule['default']
type SessionSearchPanelComponent = SessionSearchPanelModule['SessionSearchPanel']
type SettingsDialogComponent = SettingsDialogModule['default']
type ChatViewComponent = ChatViewModule['default']
type NewProjectDialogComponent = NewProjectDialogModule['default']

let workspaceSidePanelPromise: Promise<{ default: WorkspaceSidePanelComponent }> | null = null
let messagesPanelPromise: Promise<{ default: MessagesPanelComponent }> | null = null
let backgroundJobsPanelPromise: Promise<{ default: BackgroundJobsPanelComponent }> | null = null
let terminalPanelPromise: Promise<TerminalPanelModule> | null = null
let browserPanelPromise: Promise<BrowserPanelModule> | null = null
let sessionSearchPanelPromise: Promise<{ default: SessionSearchPanelComponent }> | null = null
let settingsDialogPromise: Promise<SettingsDialogModule> | null = null
let chatViewPromise: Promise<ChatViewModule> | null = null
let newProjectDialogPromise: Promise<NewProjectDialogModule> | null = null

let loadedWorkspaceSidePanel: WorkspaceSidePanelComponent | null = null
let loadedMessagesPanel: MessagesPanelComponent | null = null
let loadedBackgroundJobsPanel: BackgroundJobsPanelComponent | null = null
let loadedTerminalPanel: TerminalPanelComponent | null = null
let loadedBrowserPanel: BrowserPanelComponent | null = null
let loadedSessionSearchPanel: SessionSearchPanelComponent | null = null
let loadedSettingsDialog: SettingsDialogComponent | null = null
let loadedChatView: ChatViewComponent | null = null
let loadedNewProjectDialog: NewProjectDialogComponent | null = null

function getLoadedWorkspaceSidePanel(): WorkspaceSidePanelComponent | null {
  return loadedWorkspaceSidePanel
}

function getLoadedMessagesPanel(): MessagesPanelComponent | null {
  return loadedMessagesPanel
}

function getLoadedBackgroundJobsPanel(): BackgroundJobsPanelComponent | null {
  return loadedBackgroundJobsPanel
}

function getLoadedTerminalPanel(): TerminalPanelComponent | null {
  return loadedTerminalPanel
}

function getLoadedBrowserPanel(): BrowserPanelComponent | null {
  return loadedBrowserPanel
}

function getLoadedSessionSearchPanel(): SessionSearchPanelComponent | null {
  return loadedSessionSearchPanel
}

function getLoadedSettingsDialog(): SettingsDialogComponent | null {
  return loadedSettingsDialog
}

function getLoadedChatView(): ChatViewComponent | null {
  return loadedChatView
}

function getLoadedNewProjectDialog(): NewProjectDialogComponent | null {
  return loadedNewProjectDialog
}

function loadWorkspaceSidePanel(): Promise<{ default: WorkspaceSidePanelComponent }> {
  if (!workspaceSidePanelPromise) {
    workspaceSidePanelPromise = import('../../components/WorkspaceSidePanel').then((module) => {
      loadedWorkspaceSidePanel = module.WorkspaceSidePanel
      return { default: module.WorkspaceSidePanel }
    })
  }
  return workspaceSidePanelPromise
}

function loadMessagesPanel(): Promise<{ default: MessagesPanelComponent }> {
  if (!messagesPanelPromise) {
    messagesPanelPromise = import('../../features/messages/MessagesPanel').then((module) => {
      loadedMessagesPanel = module.MessagesPanel
      return { default: module.MessagesPanel }
    })
  }
  return messagesPanelPromise
}

function loadBackgroundJobsPanel(): Promise<{ default: BackgroundJobsPanelComponent }> {
  if (!backgroundJobsPanelPromise) {
    backgroundJobsPanelPromise = import('../../features/jobs/BackgroundJobsPanel').then(
      (module) => {
        loadedBackgroundJobsPanel = module.BackgroundJobsPanel
        return { default: module.BackgroundJobsPanel }
      }
    )
  }
  return backgroundJobsPanelPromise
}

function loadTerminalPanel(): Promise<TerminalPanelModule> {
  if (!terminalPanelPromise) {
    terminalPanelPromise = import('../../features/terminal/TerminalPanel').then((module) => {
      loadedTerminalPanel = module.default
      return module
    })
  }
  return terminalPanelPromise
}

function loadBrowserPanel(): Promise<BrowserPanelModule> {
  if (!browserPanelPromise) {
    browserPanelPromise = import('../../features/browser/BrowserPanel').then((module) => {
      loadedBrowserPanel = module.default
      return module
    })
  }
  return browserPanelPromise
}

function loadSessionSearchPanel(): Promise<{ default: SessionSearchPanelComponent }> {
  if (!sessionSearchPanelPromise) {
    sessionSearchPanelPromise = import('../../features/session-search/SessionSearchPanel').then(
      (module) => {
        loadedSessionSearchPanel = module.SessionSearchPanel
        return { default: module.SessionSearchPanel }
      }
    )
  }
  return sessionSearchPanelPromise
}

function loadSettingsDialog(): Promise<SettingsDialogModule> {
  if (!settingsDialogPromise) {
    settingsDialogPromise = import('../../components/SettingsDialog').then((module) => {
      loadedSettingsDialog = module.default
      return module
    })
  }
  return settingsDialogPromise
}

function loadChatView(): Promise<ChatViewModule> {
  if (!chatViewPromise) {
    chatViewPromise = import('../../features/chat/ChatView').then((module) => {
      loadedChatView = module.default
      return module
    })
  }
  return chatViewPromise
}

function loadNewProjectDialog(): Promise<NewProjectDialogModule> {
  if (!newProjectDialogPromise) {
    newProjectDialogPromise = import('../../features/project/NewProjectPanel').then((module) => {
      loadedNewProjectDialog = module.default
      return module
    })
  }
  return newProjectDialogPromise
}

function createPreloadedPanel<P extends object>(
  getLoaded: () => ComponentType<P> | null,
  loader: () => Promise<{ default: ComponentType<P> }>
): ComponentType<P> {
  const LazyComponent = lazy(loader)
  return memo(function PreloadedPanel(props: P): ReactElement {
    const Loaded = getLoaded()
    if (Loaded) {
      return createElement(Loaded, props)
    }
    return createElement(Suspense, { fallback: null }, createElement(LazyComponent, props))
  }) as unknown as ComponentType<P>
}

export const PreloadedWorkspaceSidePanel = createPreloadedPanel(
  getLoadedWorkspaceSidePanel,
  loadWorkspaceSidePanel
)
export const PreloadedMessagesPanel = createPreloadedPanel(
  getLoadedMessagesPanel,
  loadMessagesPanel
)
export const PreloadedBackgroundJobsPanel = createPreloadedPanel(
  getLoadedBackgroundJobsPanel,
  loadBackgroundJobsPanel
)
export const PreloadedTerminalPanel = createPreloadedPanel(
  getLoadedTerminalPanel,
  loadTerminalPanel
)
export const PreloadedBrowserPanel = createPreloadedPanel(getLoadedBrowserPanel, loadBrowserPanel)
export const PreloadedSessionSearchPanel = createPreloadedPanel(
  getLoadedSessionSearchPanel,
  loadSessionSearchPanel
)
export const PreloadedSettingsDialog = createPreloadedPanel(
  getLoadedSettingsDialog,
  loadSettingsDialog
)
export const PreloadedChatView = createPreloadedPanel(getLoadedChatView, loadChatView)
export const PreloadedNewProjectDialog = createPreloadedPanel(
  getLoadedNewProjectDialog,
  loadNewProjectDialog
)

export function preloadSessionSearchPanel(): void {
  void loadSessionSearchPanel().catch(() => {})
}

export function preloadSettingsDialog(): void {
  void loadSettingsDialog().catch(() => {})
}

const MODE_LOADERS: Record<WorkspaceSidePanelMode, () => Promise<unknown>> = {
  messages: loadMessagesPanel,
  jobs: loadBackgroundJobsPanel,
  terminal: loadTerminalPanel,
  browser: loadBrowserPanel
}

let genieFontsWarmed = false

/**
 * Pre-warms Skia/CoreText 2D canvas font glyph caches used by the Genie snapshot
 * renderer so the very first panel open does not pay font-lookup latency on frame 1.
 */
function warmGenieCanvasFonts(): void {
  if (genieFontsWarmed || typeof document === 'undefined') return
  genieFontsWarmed = true
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      ctx.fillText('Aa消息', 0, 0)
      ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      ctx.fillText('Aa01', 0, 0)
    }
    canvas.width = 0
    canvas.height = 0
  } catch {
    // Best-effort warmup; ignore in headless/non-canvas environments.
  }
}

/**
 * Parallel intent preload on pointerenter/focus: warms both the shell and the
 * target sub-panel chunk concurrently during the ~80–200ms hover-to-click gap.
 */
export function preloadSidePanelMode(mode: WorkspaceSidePanelMode): void {
  void loadWorkspaceSidePanel().catch(() => {})
  void MODE_LOADERS[mode]().catch(() => {})
}

/**
 * Staggers idle preloading across three phases so lightweight panels and the
 * primary ChatView warm fast without blocking startup on heavy chunks like @xterm/xterm.
 */
export function scheduleIdleSidePanelPreload(): () => void {
  if (typeof window === 'undefined') return () => {}
  let cancelled = false
  const cancels: Array<() => void> = []
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    cancelIdleCallback?: (id: number) => void
  }

  const schedulePhase = (cb: () => void, idleTimeoutMs: number, fallbackMs: number): void => {
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(
        () => {
          if (!cancelled) cb()
        },
        { timeout: idleTimeoutMs }
      )
      cancels.push(() => win.cancelIdleCallback?.(id))
      return
    }
    const timer = window.setTimeout(() => {
      if (!cancelled) cb()
    }, fallbackMs)
    cancels.push(() => window.clearTimeout(timer))
  }

  schedulePhase(
    () => {
      warmGenieCanvasFonts()
      void loadChatView().catch(() => {})
      void loadWorkspaceSidePanel().catch(() => {})
      void loadMessagesPanel().catch(() => {})
      void loadBackgroundJobsPanel().catch(() => {})
      void loadSessionSearchPanel().catch(() => {})
      schedulePhase(
        () => {
          void loadBrowserPanel().catch(() => {})
          void loadSettingsDialog().catch(() => {})
          void loadNewProjectDialog().catch(() => {})
          preloadWorkspaceSidebarMode('files')
          preloadWorkspaceSidebarMode('runtime')
          schedulePhase(
            () => {
              void loadTerminalPanel().catch(() => {})
              preloadWorkspaceSidebarMode('plugins')
              preloadWorkspaceSidebarMode('skills')
              preloadWorkspaceSidebarMode('mcp')
              preloadWorkspaceSidebarMode('wrappers')
            },
            4500,
            2600
          )
        },
        2200,
        1200
      )
    },
    1000,
    500
  )

  return () => {
    cancelled = true
    for (const cancel of cancels) cancel()
  }
}
