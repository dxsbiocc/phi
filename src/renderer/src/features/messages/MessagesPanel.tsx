import { useEffect, useRef, useState } from 'react'
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Tab,
  Tabs,
  Typography
} from '@mui/material'
import { alpha } from '@mui/material/styles'

import { AppUpdateDialog } from '../../components/AppUpdateDialog'
import { OverlayScroll } from '../../components/OverlayScroll'
import { PackageUpdateDialog } from '../../components/PackageUpdateDialog'
import { useAppUpdateDownload } from '../../lib/appUpdateStore'
import { useUiLanguage } from '../../lib/i18n'
import { workspacePanelText } from '../../layout'
import type { AppUpdateCheck } from '../../../../shared/appUpdateTypes'
import type { PackageUpdateView } from '../../../../shared/packageManagerTypes'
import { MessageFeed } from './components/MessageFeed'
import { useMessages } from './hooks/useMessages'
import { messagesCopy } from './lib/messagesCopy'
import {
  buildMessages,
  filterMessagesByTab,
  orderMessagesByReadState,
  type Message,
  type MessageTab,
  type SystemNoticeItem
} from './lib/messages'

/** Busy state is per package, not per dialog: reopening the same message stays disabled. */
function packageUpdateKey(update: PackageUpdateView): string {
  return `${update.type}:${update.id}`
}

const TABS_SX = {
  minHeight: 40,
  minWidth: 0,
  width: '100%',
  '& .MuiTabs-indicator': { height: 2, borderRadius: 999 },
  '& .MuiTab-root': {
    minWidth: 0,
    minHeight: 40,
    px: 1,
    py: 0.5,
    fontSize: '0.78rem',
    fontWeight: 500,
    textTransform: 'none',
    color: 'text.secondary',
    '&.Mui-selected': { color: 'text.primary', fontWeight: 600 }
  }
} as const

function TabCountPill({
  count,
  highlight = false
}: {
  count: number
  highlight?: boolean
}): React.JSX.Element {
  return (
    <Box
      component="span"
      sx={(theme) => ({
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        minWidth: 18,
        height: 18,
        px: 0.55,
        borderRadius: 999,
        fontFamily: 'var(--font-mono)',
        fontSize: '0.68rem',
        fontWeight: 600,
        lineHeight: 1,
        fontVariantNumeric: 'tabular-nums',
        color: highlight ? theme.palette.success.main : theme.palette.text.secondary,
        bgcolor: highlight
          ? alpha(theme.palette.success.main, theme.palette.mode === 'dark' ? 0.2 : 0.12)
          : alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.11 : 0.06)
      })}
    >
      {count}
    </Box>
  )
}

function MessagesTabBar({
  activeTab,
  totalCount,
  unreadCount,
  readCount,
  onChangeTab
}: {
  activeTab: MessageTab
  totalCount: number
  unreadCount: number
  readCount: number
  onChangeTab: (tab: MessageTab) => void
}): React.JSX.Element {
  const tabs: readonly { value: MessageTab; label: string; count: number; highlight?: boolean }[] =
    [
      { value: 'all', label: messagesCopy.allTab, count: totalCount },
      {
        value: 'unread',
        label: messagesCopy.unreadTab,
        count: unreadCount,
        highlight: unreadCount > 0
      },
      { value: 'read', label: messagesCopy.readTab, count: readCount }
    ]

  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        minHeight: 40,
        borderBottom: 1,
        borderColor: 'divider',
        flexShrink: 0
      }}
    >
      <Tabs
        value={activeTab}
        onChange={(_, next: MessageTab) => onChangeTab(next)}
        aria-label={messagesCopy.tabsAriaLabel}
        variant="fullWidth"
        sx={TABS_SX}
      >
        {tabs.map((tab) => (
          <Tab
            key={tab.value}
            id={`messages-tab-${tab.value}`}
            aria-controls="messages-tabpanel"
            value={tab.value}
            data-phi-messages-tab={tab.value}
            label={
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.6 }}>
                <span>{tab.label}</span>
                <TabCountPill count={tab.count} highlight={tab.highlight} />
              </Box>
            }
          />
        ))}
      </Tabs>
    </Box>
  )
}

function NoticeDetailDialog({
  notice,
  copied,
  onCopy,
  onRemove,
  onClose
}: {
  notice: SystemNoticeItem | null
  copied: boolean
  onCopy: () => void
  onRemove: (id: string) => void
  onClose: () => void
}): React.JSX.Element {
  return (
    <Dialog open={notice !== null} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{messagesCopy.noticeDetailTitle}</DialogTitle>
      <DialogContent dividers>
        <Typography
          component="pre"
          sx={{
            m: 0,
            fontFamily: 'var(--font-mono)',
            fontSize: '0.82rem',
            lineHeight: 1.55,
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            userSelect: 'text'
          }}
        >
          {notice?.message ?? ''}
        </Typography>
      </DialogContent>
      <DialogActions>
        {notice ? (
          <Button color="error" onClick={() => onRemove(notice.id)}>
            {messagesCopy.removeMessage}
          </Button>
        ) : null}
        <Box sx={{ flex: 1 }} />
        <Button onClick={onCopy}>{copied ? messagesCopy.copied : messagesCopy.copyMessage}</Button>
        <Button variant="contained" onClick={onClose}>
          {messagesCopy.close}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

function emptyMessageForTab(tab: MessageTab): string {
  if (tab === 'unread') return messagesCopy.noUnreadMessages
  if (tab === 'read') return messagesCopy.noReadMessages
  return messagesCopy.noMessages
}

function MessageDialogs({
  selectedUpdate,
  selectedUpdateBusy,
  selectedAppUpdate,
  selectedNotice,
  copiedNotice,
  onCloseUpdate,
  onApplyUpdate,
  onCloseAppUpdate,
  onCopyNotice,
  onRemoveNotice,
  onCloseNotice
}: {
  selectedUpdate: PackageUpdateView | null
  selectedUpdateBusy: boolean
  selectedAppUpdate: AppUpdateCheck | null
  selectedNotice: SystemNoticeItem | null
  copiedNotice: boolean
  onCloseUpdate: () => void
  onApplyUpdate: (update: PackageUpdateView) => void
  onCloseAppUpdate: () => void
  onCopyNotice: () => void
  onRemoveNotice: (id: string) => void
  onCloseNotice: () => void
}): React.JSX.Element {
  return (
    <>
      <PackageUpdateDialog
        open={selectedUpdate !== null}
        update={selectedUpdate}
        busy={selectedUpdateBusy}
        onClose={onCloseUpdate}
        onApply={onApplyUpdate}
      />
      <AppUpdateDialog
        open={selectedAppUpdate !== null}
        update={selectedAppUpdate}
        onClose={onCloseAppUpdate}
      />
      <NoticeDetailDialog
        notice={selectedNotice}
        copied={copiedNotice}
        onCopy={onCopyNotice}
        onRemove={onRemoveNotice}
        onClose={onCloseNotice}
      />
    </>
  )
}

function MessagesPanelBody({
  loaded,
  totalCount,
  activeTab,
  visibleMessages,
  readIds,
  onOpenMessage,
  onMarkRead,
  onMarkUnread,
  onRemoveMessage
}: {
  loaded: boolean
  totalCount: number
  activeTab: MessageTab
  visibleMessages: readonly Message[]
  readIds: ReadonlySet<string>
  onOpenMessage: (message: Message) => void
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  return (
    <OverlayScroll sx={{ flex: 1 }}>
      <Box role="tabpanel" id="messages-tabpanel" aria-labelledby={`messages-tab-${activeTab}`}>
        {!loaded && totalCount === 0 ? (
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ ...workspacePanelText.body, px: 2, py: 2 }}
          >
            {messagesCopy.loadingMessages}
          </Typography>
        ) : visibleMessages.length === 0 ? (
          <Box data-phi-messages-empty={activeTab} sx={{ px: 2, py: 4, textAlign: 'center' }}>
            <Typography variant="body2" color="text.secondary" sx={workspacePanelText.body}>
              {emptyMessageForTab(activeTab)}
            </Typography>
          </Box>
        ) : (
          <MessageFeed
            messages={visibleMessages}
            readIds={readIds}
            onOpenMessage={onOpenMessage}
            onMarkRead={onMarkRead}
            onMarkUnread={onMarkUnread}
            onRemoveMessage={onRemoveMessage}
          />
        )}
      </Box>
    </OverlayScroll>
  )
}

interface MessagesPanelController {
  activeTab: MessageTab
  loaded: boolean
  readIds: ReadonlySet<string>
  messages: readonly Message[]
  visibleMessages: readonly Message[]
  unreadCount: number
  readCount: number
  selectedUpdate: PackageUpdateView | null
  selectedUpdateBusy: boolean
  selectedAppUpdate: AppUpdateCheck | null
  selectedNotice: SystemNoticeItem | null
  copiedNotice: boolean
  setActiveTab: (tab: MessageTab) => void
  markRead: (messageId: string) => void
  markUnread: (messageId: string) => void
  removeMessage: (messageId: string) => void
  apply: (update: PackageUpdateView) => void
  openMessage: (message: Message) => void
  closeUpdate: () => void
  closeAppUpdate: () => void
  copyNotice: () => void
  removeNotice: (id: string) => void
  closeNotice: () => void
}

function usePackageUpdateApplier(
  refreshPackageUpdates: () => Promise<void>,
  setSelectedUpdate: (value: PackageUpdateView | null) => void
): {
  isBusy: (update: PackageUpdateView | null) => boolean
  apply: (update: PackageUpdateView) => void
} {
  const [updatingKeys, setUpdatingKeys] = useState<ReadonlySet<string>>(() => new Set())
  const updatingKeysRef = useRef(new Set<string>())
  const refresh = async (): Promise<void> => {
    await refreshPackageUpdates()
  }

  function apply(update: PackageUpdateView): void {
    const key = packageUpdateKey(update)
    if (updatingKeysRef.current.has(key)) return
    // Closing first lets the main process finish the update as a background job.
    setSelectedUpdate(null)
    updatingKeysRef.current.add(key)
    setUpdatingKeys(new Set(updatingKeysRef.current))
    void (async () => {
      try {
        await window.api.applyPackageUpdate(update.type, update.id)
        await refresh()
      } catch {
        // The background jobs list reports update failures; keep the message for a retry.
      } finally {
        updatingKeysRef.current.delete(key)
        setUpdatingKeys(new Set(updatingKeysRef.current))
      }
    })()
  }

  return {
    isBusy: (update) => update !== null && updatingKeys.has(packageUpdateKey(update)),
    apply
  }
}

function openAppReleasesBestEffort(releasesUrl?: string): void {
  if (!releasesUrl) return
  try {
    void window.api.openAppReleasesPage(releasesUrl).catch(() => undefined)
  } catch {
    // Opening the release page is best-effort and never blocks the panel.
  }
}

function useMessagesPanelController(): MessagesPanelController {
  const {
    packageUpdates,
    appUpdate,
    systemNotices,
    loaded,
    readIds,
    activeTab,
    setActiveTab,
    markRead,
    markUnread,
    removeMessage,
    refreshPackageUpdates,
    refreshAppUpdate
  } = useMessages()
  const { downloadState } = useAppUpdateDownload()
  const [selectedUpdate, setSelectedUpdate] = useState<PackageUpdateView | null>(null)
  const [selectedAppUpdate, setSelectedAppUpdate] = useState<AppUpdateCheck | null>(null)
  const [selectedNoticeId, setSelectedNoticeId] = useState<string | null>(null)
  const [copiedNotice, setCopiedNotice] = useState(false)
  const { isBusy, apply } = usePackageUpdateApplier(refreshPackageUpdates, setSelectedUpdate)

  useEffect(() => {
    void refreshAppUpdate()
  }, [refreshAppUpdate])

  useEffect(() => () => setActiveTab('all'), [setActiveTab])

  const selectedNotice = selectedNoticeId
    ? (systemNotices.find((item) => item.id === selectedNoticeId) ?? null)
    : null
  const messages = orderMessagesByReadState(
    buildMessages({ updates: packageUpdates, appUpdate, downloadState, systemNotices }),
    readIds
  )

  function openMessage(message: Message): void {
    markRead(message.id)
    if (message.kind === 'system-notice' && message.systemNotice) {
      setCopiedNotice(false)
      setSelectedNoticeId(message.systemNotice.id)
    } else if (message.kind === 'package-update' && message.packageUpdate) {
      setSelectedUpdate(message.packageUpdate)
    } else if (message.kind === 'app-update' && message.appUpdate) {
      setSelectedAppUpdate(message.appUpdate)
    } else {
      openAppReleasesBestEffort(message.releasesUrl)
    }
  }

  return {
    activeTab,
    loaded,
    readIds,
    messages,
    visibleMessages: filterMessagesByTab(messages, readIds, activeTab),
    unreadCount: filterMessagesByTab(messages, readIds, 'unread').length,
    readCount: filterMessagesByTab(messages, readIds, 'read').length,
    selectedUpdate,
    selectedUpdateBusy: isBusy(selectedUpdate),
    selectedAppUpdate,
    selectedNotice,
    copiedNotice,
    setActiveTab,
    markRead,
    markUnread,
    removeMessage,
    apply,
    openMessage,
    closeUpdate: () => setSelectedUpdate(null),
    closeAppUpdate: () => setSelectedAppUpdate(null),
    copyNotice: () => {
      if (!selectedNotice) return
      void navigator.clipboard
        ?.writeText(selectedNotice.message)
        .then(() => setCopiedNotice(true))
        .catch(() => undefined)
    },
    removeNotice: (id: string) => {
      removeMessage(id)
      setSelectedNoticeId(null)
    },
    closeNotice: () => setSelectedNoticeId(null)
  }
}

export function MessagesPanel(): React.JSX.Element {
  useUiLanguage()
  const ctrl = useMessagesPanelController()
  const { markRead, markUnread, removeMessage } = ctrl

  return (
    <Box
      role="region"
      aria-label={messagesCopy.messages}
      data-phi-messages-panel="true"
      sx={{
        flex: 1,
        width: '100%',
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        bgcolor: 'background.paper'
      }}
    >
      <MessagesTabBar
        activeTab={ctrl.activeTab}
        totalCount={ctrl.messages.length}
        unreadCount={ctrl.unreadCount}
        readCount={ctrl.readCount}
        onChangeTab={ctrl.setActiveTab}
      />

      <MessagesPanelBody
        loaded={ctrl.loaded}
        totalCount={ctrl.messages.length}
        activeTab={ctrl.activeTab}
        visibleMessages={ctrl.visibleMessages}
        readIds={ctrl.readIds}
        onOpenMessage={ctrl.openMessage}
        onMarkRead={markRead}
        onMarkUnread={markUnread}
        onRemoveMessage={removeMessage}
      />

      <MessageDialogs
        selectedUpdate={ctrl.selectedUpdate}
        selectedUpdateBusy={ctrl.selectedUpdateBusy}
        selectedAppUpdate={ctrl.selectedAppUpdate}
        selectedNotice={ctrl.selectedNotice}
        copiedNotice={ctrl.copiedNotice}
        onCloseUpdate={ctrl.closeUpdate}
        onApplyUpdate={ctrl.apply}
        onCloseAppUpdate={ctrl.closeAppUpdate}
        onCopyNotice={ctrl.copyNotice}
        onRemoveNotice={ctrl.removeNotice}
        onCloseNotice={ctrl.closeNotice}
      />
    </Box>
  )
}
