import { browserUi } from './browserUi'
import type {
  BrowserError,
  BrowserOutcome,
  BrowserRendererBridge,
  BrowserTabSnapshot,
  BrowserUiCommand,
  BrowserWorkspaceSnapshot
} from '../../../../../shared/browserTypes'

export interface BrowserWorkspaceViewState {
  snapshot: BrowserWorkspaceSnapshot | null
  loading: boolean
  busy: boolean
  error: string | null
  errorCode?: BrowserError['code']
}

export interface BrowserWorkspaceController {
  start(): void
  execute(command: BrowserUiCommand): Promise<BrowserOutcome | null>
  dispose(): void
}

export function browserErrorMessage(error?: Pick<BrowserError, 'code'>): string {
  switch (error?.code) {
    case 'NAVIGATION_FAILED':
      return browserUi.pageFailedToLoadPleaseTryAgain
    case 'RENDERER_CRASHED':
      return browserUi.pageStoppedRespondingPleaseTryAgain
    case 'INVALID_URL':
    case 'SCHEME_BLOCKED':
      return browserUi.thisAddressCannotBeOpenedInTheApp
    case 'TAB_NOT_FOUND':
      return browserUi.thisPageHasBeenClosed
    case 'ACTION_CANCELLED':
      return browserUi.browserActionCancelled
    default:
      return browserUi.browserIsTemporarilyUnavailablePleaseTryAgainLater
  }
}

function snapshotHasTabRecovery(snapshot: BrowserWorkspaceSnapshot): boolean {
  const activeTab = activeBrowserTab(snapshot)
  return activeTab?.phase === 'failed' || activeTab?.phase === 'crashed'
}

export function createBrowserWorkspaceController(options: {
  bridge: BrowserRendererBridge
  sessionId: string
  onState: (state: BrowserWorkspaceViewState) => void
}): BrowserWorkspaceController {
  let state: BrowserWorkspaceViewState = {
    snapshot: null,
    loading: true,
    busy: false,
    error: null
  }
  let disposed = false
  let started = false
  let pendingCommands = 0
  let nextSequence = 0
  let highestObservedRevision = -1
  let acceptedSnapshotRevision = -1
  let acceptedFeedback = { revision: -1, sequence: -1 }
  let unsubscribe: (() => void) | null = null

  const publish = (patch: Partial<BrowserWorkspaceViewState>): void => {
    if (disposed) return
    state = { ...state, ...patch }
    if (patch.error === null) state.errorCode = undefined
    options.onState({ ...state })
  }
  const acceptSnapshot = (
    snapshot: BrowserWorkspaceSnapshot
  ): 'newer' | 'same' | 'older' | 'foreign' => {
    if (snapshot.sessionId !== options.sessionId) return 'foreign'
    if (snapshot.revision < highestObservedRevision) return 'older'
    highestObservedRevision = Math.max(highestObservedRevision, snapshot.revision)
    if (snapshot.revision < acceptedSnapshotRevision) return 'older'
    if (snapshot.revision === acceptedSnapshotRevision) return 'same'
    acceptedSnapshotRevision = snapshot.revision
    publish({ snapshot, loading: false })
    return 'newer'
  }
  const acceptFeedback = (
    revision: number,
    sequence: number,
    error: Pick<BrowserError, 'code'> | null
  ): void => {
    if (revision < highestObservedRevision) return
    highestObservedRevision = Math.max(highestObservedRevision, revision)
    if (
      revision < acceptedFeedback.revision ||
      (revision === acceptedFeedback.revision && sequence < acceptedFeedback.sequence)
    ) {
      return
    }
    acceptedFeedback = { revision, sequence }
    publish({
      error: error ? browserErrorMessage(error) : null,
      errorCode: error?.code,
      loading: false
    })
  }

  return {
    start: () => {
      if (started || disposed) return
      started = true
      try {
        unsubscribe = options.bridge.onEvent((envelope) => {
          if (disposed || envelope.sessionId !== options.sessionId) return
          const sequence = ++nextSequence
          if (envelope.event.type === 'snapshotChanged') {
            const relation = acceptSnapshot(envelope.event.snapshot)
            if (relation === 'newer' || relation === 'same') {
              acceptFeedback(envelope.event.snapshot.revision, sequence, null)
            }
          } else if (envelope.event.type === 'error') {
            acceptFeedback(envelope.event.revision, sequence, envelope.event.error)
          }
        })
      } catch {
        publish({ error: browserErrorMessage(), errorCode: 'ENGINE_UNAVAILABLE', loading: false })
      }
      const sequence = ++nextSequence
      void options.bridge
        .snapshot()
        .then((snapshot) => {
          const relation = acceptSnapshot(snapshot)
          if (relation === 'foreign' && !disposed) {
            publish({
              error: browserErrorMessage(),
              errorCode: 'ENGINE_UNAVAILABLE',
              loading: false
            })
          } else if (relation === 'newer' || relation === 'same') {
            acceptFeedback(snapshot.revision, sequence, null)
          }
        })
        .catch(() => {
          if (!state.snapshot) acceptFeedback(0, sequence, { code: 'ENGINE_UNAVAILABLE' })
        })
    },
    execute: async (command) => {
      if (disposed) return null
      const sequence = ++nextSequence
      const startedAtRevision = highestObservedRevision
      pendingCommands += 1
      publish({ busy: true, error: null })
      try {
        const outcome = await options.bridge.execute(command)
        if (disposed) return outcome
        const relation = acceptSnapshot(outcome.snapshot)
        if (relation === 'foreign') {
          publish({ error: browserErrorMessage(), errorCode: 'ENGINE_UNAVAILABLE' })
        } else if (relation !== 'older') {
          const authoritativeSnapshot =
            relation === 'same' && state.snapshot ? state.snapshot : outcome.snapshot
          acceptFeedback(
            outcome.snapshot.revision,
            sequence,
            outcome.ok || snapshotHasTabRecovery(authoritativeSnapshot)
              ? null
              : (outcome.error ?? { code: 'ENGINE_UNAVAILABLE' })
          )
        }
        return outcome
      } catch {
        acceptFeedback(Math.max(0, startedAtRevision), sequence, { code: 'ENGINE_UNAVAILABLE' })
        return null
      } finally {
        pendingCommands = Math.max(0, pendingCommands - 1)
        if (pendingCommands === 0) publish({ busy: false })
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      try {
        unsubscribe?.()
      } catch {
        // Renderer cleanup must remain stable even if a bridge implementation is already gone.
      }
      unsubscribe = null
    }
  }
}

export function activeBrowserTab(
  snapshot: BrowserWorkspaceSnapshot | null
): BrowserTabSnapshot | null {
  if (!snapshot?.activeTabId) return null
  return snapshot.tabs.find((tab) => tab.id === snapshot.activeTabId) ?? null
}

export function isBlankBrowserTab(tab: BrowserTabSnapshot | null | undefined): boolean {
  if (!tab) return false
  const url = tab.url.trim()
  return !url || url === 'about:blank'
}

export function browserAddressInputValue(activeTab: BrowserTabSnapshot | null): string {
  if (!activeTab || isBlankBrowserTab(activeTab)) return ''
  return activeTab.url
}

export function browserTabDisplayTitle(tab: BrowserTabSnapshot): string {
  const title = tab.title.trim()
  if (isBlankBrowserTab(tab) && (!title || title === 'about:blank' || title.toLowerCase() === 'new tab')) {
    return browserUi.newTab
  }
  if (title && title !== 'about:blank') return title
  const url = tab.url.trim()
  if (!url || url === 'about:blank') return browserUi.newTab
  try {
    const host = new URL(url).host.trim()
    if (host) return host
  } catch {
    // Keep the last known address useful while a failed navigation is visible.
  }
  return url
}

export function isBrowserTabActivationKey(key: string): boolean {
  return key === 'Enter' || key === ' '
}

export function browserNewTabCommand(requestId: string): BrowserUiCommand {
  return { type: 'newTab', requestId }
}

export function browserNewTabCommands(
  snapshot: BrowserWorkspaceSnapshot | null,
  nextRequestId: () => string
): BrowserUiCommand[] {
  if (!snapshot) return []
  // When tabs is empty, the panel already presents an implicit initial "New tab" screen;
  // clicking "+" materializes that first blank page and adds the second blank page so the
  // user immediately transitions to 2 tabs (matching Terminal's "+" behavior).
  if (snapshot.tabs.length === 0) {
    return [browserNewTabCommand(nextRequestId()), browserNewTabCommand(nextRequestId())]
  }
  return [browserNewTabCommand(nextRequestId())]
}

export function browserActivateTabCommand(
  snapshot: BrowserWorkspaceSnapshot | null,
  tabId: string,
  requestId: string
): BrowserUiCommand | null {
  if (
    !snapshot ||
    snapshot.activeTabId === tabId ||
    !snapshot.tabs.some((tab) => tab.id === tabId)
  ) {
    return null
  }
  return { type: 'activate', requestId, tabId }
}

export function browserCloseTabCommand(
  snapshot: BrowserWorkspaceSnapshot | null,
  tabId: string,
  requestId: string
): BrowserUiCommand | null {
  if (!snapshot?.tabs.some((tab) => tab.id === tabId)) return null
  return { type: 'close', requestId, tabId }
}

export function browserSubmitCommand(
  snapshot: BrowserWorkspaceSnapshot | null,
  address: string,
  requestId: string
): BrowserUiCommand | null {
  const url = address.trim()
  if (!url) return null
  const activeTab = activeBrowserTab(snapshot)
  if (!activeTab) return { type: 'open', requestId, url }
  return {
    type: 'navigate',
    requestId,
    tabId: activeTab.id,
    url,
    expectedDocumentRevision: activeTab.documentRevision
  }
}

export function browserHistoryCommand(
  snapshot: BrowserWorkspaceSnapshot | null,
  direction: 'back' | 'forward',
  requestId: string
): BrowserUiCommand | null {
  const activeTab = activeBrowserTab(snapshot)
  if (!activeTab) return null
  if (direction === 'back' ? !activeTab.canGoBack : !activeTab.canGoForward) return null
  return { type: 'history', requestId, tabId: activeTab.id, direction }
}

export function browserReloadCommand(
  snapshot: BrowserWorkspaceSnapshot | null,
  requestId: string
): BrowserUiCommand | null {
  const activeTab = activeBrowserTab(snapshot)
  if (!activeTab) return null
  return {
    type: activeTab.phase === 'loading' ? 'stop' : 'reload',
    requestId,
    tabId: activeTab.id
  }
}

export function browserOpenExternalCommand(
  snapshot: BrowserWorkspaceSnapshot | null,
  requestId: string
): BrowserUiCommand | null {
  const activeTab = activeBrowserTab(snapshot)
  if (!activeTab || !activeTab.url || activeTab.url === 'about:blank' || activeTab.restorable) {
    return null
  }
  return {
    type: 'openExternal',
    requestId,
    tabId: activeTab.id,
    expectedDocumentRevision: activeTab.documentRevision
  }
}

export function browserRestoreCommand(
  snapshot: BrowserWorkspaceSnapshot | null,
  requestId: string
): BrowserUiCommand | null {
  const activeTab = activeBrowserTab(snapshot)
  return activeTab?.restorable ? { type: 'restore', requestId, tabId: activeTab.id } : null
}

export function browserRetryCommand(
  snapshot: BrowserWorkspaceSnapshot | null,
  requestId: string
): BrowserUiCommand | null {
  const activeTab = activeBrowserTab(snapshot)
  if (!activeTab || (activeTab.phase !== 'failed' && activeTab.phase !== 'crashed')) return null
  if (activeTab.phase === 'crashed') {
    return { type: 'reload', requestId, tabId: activeTab.id }
  }
  if (!activeTab.url || activeTab.url === 'about:blank') {
    return { type: 'reload', requestId, tabId: activeTab.id }
  }
  return {
    type: 'navigate',
    requestId,
    tabId: activeTab.id,
    url: activeTab.url,
    expectedDocumentRevision: activeTab.documentRevision
  }
}

export function canPresentNativeBrowser(
  activeTab: BrowserTabSnapshot | null,
  visible: boolean
): boolean {
  return Boolean(
    visible &&
    activeTab &&
    !isBlankBrowserTab(activeTab) &&
    !activeTab.restorable &&
    activeTab.phase !== 'failed' &&
    activeTab.phase !== 'crashed'
  )
}

export function createBrowserRequestIdFactory(now: () => number = Date.now): () => string {
  let sequence = 0
  return () => `browser-ui-${now().toString(36)}-${(++sequence).toString(36)}`.slice(0, 128)
}
