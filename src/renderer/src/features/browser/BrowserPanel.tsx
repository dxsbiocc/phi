import { browserUi } from './lib/browserUi'
import { useUiLanguage } from '../../lib/i18n'
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Box, Button, Typography } from '@mui/material'
import type { BrowserRendererBridge, BrowserTabSnapshot } from '../../../../shared/browserTypes'
import { workspacePanelText } from '../../layout'
import { BrowserTabs } from './components/BrowserTabs'
import { BrowserToolbar } from './components/BrowserToolbar'
import { useBrowserViewport } from './hooks/useBrowserViewport'
import { useBrowserWorkspace } from './hooks/useBrowserWorkspace'
import {
  activeBrowserTab,
  browserActivateTabCommand,
  browserAddressInputValue,
  browserCloseTabCommand,
  browserErrorMessage,
  browserHistoryCommand,
  browserNewTabCommands,
  browserOpenExternalCommand,
  browserReloadCommand,
  browserRestoreCommand,
  browserRetryCommand,
  browserSubmitCommand,
  canPresentNativeBrowser,
  isBlankBrowserTab
} from './lib/browserPanelState'

export interface BrowserStatusPaneProps {
  activePhiSessionId: string | null
  loading: boolean
  error: string | null
  busy: boolean
  activeTab: BrowserTabSnapshot | null
  nativeEnabled: boolean
  onRestore(): void
  onRetry(): void
}

export function BrowserStatusPane(props: BrowserStatusPaneProps): React.JSX.Element | null {
  useUiLanguage()
  let role: 'status' | 'alert' = 'status'
  let title: string
  let detail: string | null = null
  let action: { label: string; run: () => void } | null = null

  if (!props.activePhiSessionId) {
    title = browserUi.selectASessionToBrowseTheWeb
    detail = browserUi.browserPagesAreSavedSeparatelyForEachSession
  } else if (props.loading) {
    title = browserUi.preparingBrowser
  } else if (props.error) {
    role = 'alert'
    title = props.error
    detail = browserUi.youCanTryAgainLater
  } else if (!props.activeTab) {
    title = browserUi.enterAnAddressToStartBrowsing
    detail = browserUi.hTTPSAndLocalhostAddressesAreSupported
  } else if (props.activeTab.restorable) {
    title = browserUi.thisPageCanBeRestored
    detail = props.activeTab.title || props.activeTab.url
    action = { label: browserUi.restorePage, run: props.onRestore }
  } else if (props.activeTab.phase === 'failed' || props.activeTab.phase === 'crashed') {
    role = 'alert'
    title =
      props.activeTab.phase === 'crashed'
        ? browserUi.pageStoppedResponding
        : props.activeTab.error
          ? browserErrorMessage(props.activeTab.error)
          : browserUi.pageFailedToLoadPleaseTryAgain
    detail = browserUi.checkTheAddressOrNetworkConnectionAndTry
    action = { label: browserUi.retry, run: props.onRetry }
  } else if (isBlankBrowserTab(props.activeTab)) {
    title = browserUi.enterAnAddressToStartBrowsing
    detail = browserUi.hTTPSAndLocalhostAddressesAreSupported
  } else if (!props.nativeEnabled) {
    title = browserUi.browserContentIsTemporarilyHidden
    detail = browserUi.itWillReappearWhenYouReturnToThe
  } else {
    return null
  }

  return (
    <Box
      role={role}
      sx={{
        width: '100%',
        height: '100%',
        minWidth: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        px: 2,
        py: 3,
        textAlign: 'center',
        bgcolor: 'transparent',
        color: 'text.primary'
      }}
    >
      <Box sx={{ maxWidth: 280, minWidth: 0 }}>
        <Typography variant="body2" sx={workspacePanelText.heading}>
          {title}
        </Typography>
        {detail ? (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ ...workspacePanelText.body, display: 'block', mt: 0.5 }}
          >
            {detail}
          </Typography>
        ) : null}
        {action ? (
          <Button
            variant="outlined"
            size="small"
            disabled={props.busy}
            onClick={action.run}
            sx={{ mt: 1.5, minHeight: 36 }}
          >
            {action.label}
          </Button>
        ) : null}
      </Box>
    </Box>
  )
}

export interface BrowserPanelProps {
  bridge: BrowserRendererBridge
  activePhiSessionId: string | null
  activeSessionGeneration: number
  visible: boolean
  headerActions?: ReactNode
}

const BrowserPanel = memo(function BrowserPanel(props: BrowserPanelProps): React.JSX.Element {
  useUiLanguage()
  const workspace = useBrowserWorkspace(props.bridge, props.activePhiSessionId)
  const currentSnapshot =
    workspace.snapshot?.sessionId === props.activePhiSessionId ? workspace.snapshot : null
  const activeTab = activeBrowserTab(currentSnapshot)
  const [address, setAddress] = useState('')
  const [frozenFrameSrc, setFrozenFrameSrc] = useState<string | null>(null)
  const editingAddressRef = useRef(false)
  const nativeEnabled = Boolean(
    currentSnapshot?.capabilities.presentation === 'native' &&
    canPresentNativeBrowser(activeTab, props.visible && !workspace.loading && !workspace.error)
  )
  const viewportRef = useBrowserViewport({
    bridge: props.bridge,
    sessionId: props.activePhiSessionId,
    sessionGeneration: props.activeSessionGeneration,
    tabId: activeTab?.id ?? null,
    enabled: nativeEnabled,
    canCaptureFreezeFrame: Boolean(currentSnapshot?.capabilities.screenshot),
    onFrozenFrameChange: setFrozenFrameSrc
  })

  useEffect(() => {
    if (!editingAddressRef.current) setAddress(browserAddressInputValue(activeTab))
  }, [activeTab])

  const run = useCallback(
    (command: ReturnType<typeof browserReloadCommand>): void => {
      if (command) void workspace.execute(command)
    },
    [workspace]
  )
  const submitAddress = (): void => {
    if (!props.activePhiSessionId) return
    const command = browserSubmitCommand(currentSnapshot, address, workspace.nextRequestId())
    if (command) void workspace.execute(command)
  }
  const restoreAddress = (): void => setAddress(browserAddressInputValue(activeTab))
  const createNewTab = (): void => {
    for (const command of browserNewTabCommands(currentSnapshot, workspace.nextRequestId)) {
      void workspace.execute(command)
    }
  }

  return (
    <Box
      data-phi-browser-panel="true"
      aria-busy={workspace.loading || workspace.busy}
      sx={{
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        bgcolor: 'transparent'
      }}
    >
      <BrowserTabs
        tabs={currentSnapshot?.tabs ?? []}
        activeTabId={currentSnapshot?.activeTabId ?? null}
        disabled={!props.activePhiSessionId || workspace.loading || workspace.busy}
        headerActions={props.headerActions}
        onNewTab={createNewTab}
        onActivate={(tabId) =>
          run(browserActivateTabCommand(currentSnapshot, tabId, workspace.nextRequestId()))
        }
        onClose={(tabId) =>
          run(browserCloseTabCommand(currentSnapshot, tabId, workspace.nextRequestId()))
        }
      />
      <BrowserToolbar
        address={address}
        activeTab={activeTab}
        busy={workspace.busy}
        disabled={!props.activePhiSessionId}
        onAddressChange={setAddress}
        onAddressFocus={() => {
          editingAddressRef.current = true
        }}
        onAddressBlur={() => {
          editingAddressRef.current = false
          restoreAddress()
        }}
        onRestoreAddress={restoreAddress}
        onSubmit={submitAddress}
        onBack={() =>
          run(browserHistoryCommand(currentSnapshot, 'back', workspace.nextRequestId()))
        }
        onForward={() =>
          run(browserHistoryCommand(currentSnapshot, 'forward', workspace.nextRequestId()))
        }
        onReloadOrStop={() => run(browserReloadCommand(currentSnapshot, workspace.nextRequestId()))}
        onOpenExternal={() =>
          run(browserOpenExternalCommand(currentSnapshot, workspace.nextRequestId()))
        }
      />
      <Box
        id="phi-browser-viewport"
        role="tabpanel"
        aria-label={
          activeTab
            ? browserUi.webPageValue(activeTab.title || activeTab.url)
            : browserUi.browserContent
        }
        ref={viewportRef}
        data-phi-browser-native-viewport={nativeEnabled ? 'true' : 'false'}
        sx={{
          position: 'relative',
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          overflow: 'hidden',
          mx: 1,
          mb: 1,
          borderRadius: 1.5
        }}
      >
        {frozenFrameSrc && nativeEnabled ? (
          <Box
            component="img"
            src={frozenFrameSrc}
            alt=""
            aria-hidden="true"
            data-phi-browser-frozen-frame="true"
            sx={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              display: 'block',
              objectFit: 'fill',
              pointerEvents: 'none',
              userSelect: 'none'
            }}
          />
        ) : null}
        <BrowserStatusPane
          activePhiSessionId={props.activePhiSessionId}
          loading={workspace.loading}
          error={workspace.error}
          busy={workspace.busy}
          activeTab={activeTab}
          nativeEnabled={nativeEnabled}
          onRestore={() => run(browserRestoreCommand(currentSnapshot, workspace.nextRequestId()))}
          onRetry={() => run(browserRetryCommand(currentSnapshot, workspace.nextRequestId()))}
        />
      </Box>
    </Box>
  )
})

export default BrowserPanel
