import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Box, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { motion, useReducedMotion } from 'motion/react'

import { OverlayScroll } from '../../components/OverlayScroll'
import { useAppUpdateDownload } from '../../lib/appUpdateStore'
import { useUiLanguage } from '../../lib/i18n'
import { workspacePanelText } from '../../layout'
import type { AppUpdateCheck } from '../../../../shared/appUpdateTypes'
import type { PackageUpdateView } from '../../../../shared/packageManagerTypes'
import { MessageFeed } from './components/MessageFeed'
import {
  DismissUndoBar,
  MessageDialogs,
  MessagesEmptyState,
  type DismissedMessageEntry
} from './components/MessagesChrome'
import { useMessages } from './hooks/useMessages'
import { messagesCopy } from './lib/messagesCopy'
import {
  buildMessages,
  filterMessagesByTab,
  orderMessagesByReadState,
  packageUpdateMessageId,
  type Message,
  type MessageTab,
  type SystemNoticeItem
} from './lib/messages'

const UNDO_TIMEOUT_MS = 6000

const SR_ONLY_SX = {
  position: 'absolute',
  width: 1,
  height: 1,
  p: 0,
  m: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0
} as const

/** Busy state is per package, not per dialog: reopening the same message stays disabled. */
function packageUpdateKey(update: PackageUpdateView): string {
  return `${update.type}:${update.id}`
}

function TabCountPill({
  count,
  selected,
  highlight = false
}: {
  count: number
  selected: boolean
  highlight?: boolean
}): React.JSX.Element {
  return (
    <Box
      component="span"
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        const accent = highlight || selected
        return {
          flexShrink: 0,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          minWidth: 18,
          height: 18,
          px: 0.6,
          borderRadius: 999,
          fontSize: '0.66rem',
          fontWeight: 600,
          lineHeight: 1,
          fontVariantNumeric: 'tabular-nums',
          color: accent ? theme.palette.primary.main : theme.palette.text.secondary,
          bgcolor: accent
            ? alpha(theme.palette.primary.main, isDark ? 0.22 : 0.12)
            : alpha(theme.palette.background.paper, isDark ? 0.45 : 0.72)
        }
      }}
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
  const reduceMotion = useReducedMotion() ?? false
  const pillId = `messages-tab-pill-${useId().replace(/[^a-zA-Z0-9-]/g, '')}`
  const tabRefs = useRef<Partial<Record<MessageTab, HTMLButtonElement | null>>>({})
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

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    current: MessageTab
  ): void => {
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']
    if (!keys.includes(event.key)) return
    event.preventDefault()
    const currentIndex = tabs.findIndex((entry) => entry.value === current)
    let nextIndex: number
    if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1
    } else {
      const delta = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1
      nextIndex = (currentIndex + delta + tabs.length) % tabs.length
    }
    const next = tabs[nextIndex]?.value
    if (!next) return
    onChangeTab(next)
    tabRefs.current[next]?.focus()
  }

  return (
    <Box sx={{ px: 1.5, pt: 1.25, pb: 0.75, flexShrink: 0 }}>
      <Box
        role="tablist"
        aria-label={messagesCopy.tabsAriaLabel}
        sx={(theme) => ({
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          width: '100%',
          p: '3px',
          borderRadius: '10px',
          bgcolor: alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.08 : 0.055)
        })}
      >
        {tabs.map((tab) => {
          const selected = activeTab === tab.value
          return (
            <Box
              key={tab.value}
              component="button"
              ref={(node: HTMLButtonElement | null) => {
                tabRefs.current[tab.value] = node
              }}
              id={`messages-tab-${tab.value}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls="messages-tabpanel"
              tabIndex={selected ? 0 : -1}
              data-phi-messages-tab={tab.value}
              onClick={() => onChangeTab(tab.value)}
              onKeyDown={(event) => handleTabKeyDown(event, tab.value)}
              sx={{
                position: 'relative',
                flex: 1,
                minWidth: 0,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                px: 0.75,
                py: 0.7,
                border: 0,
                borderRadius: '8px',
                bgcolor: 'transparent',
                color: selected ? 'text.primary' : 'text.secondary',
                fontFamily: 'inherit',
                fontSize: '0.78rem',
                fontWeight: selected ? 600 : 500,
                lineHeight: 1.2,
                whiteSpace: 'nowrap',
                cursor: 'pointer',
                outline: 'none',
                transition: 'color 140ms ease',
                '&:hover': { color: 'text.primary' },
                '&:focus-visible': {
                  outline: '2px solid',
                  outlineColor: 'primary.main',
                  outlineOffset: -1
                }
              }}
            >
              {selected ? (
                <Box
                  component={motion.span}
                  layoutId={pillId}
                  transition={
                    reduceMotion ? { duration: 0 } : { type: 'spring', stiffness: 420, damping: 34 }
                  }
                  sx={(theme) => ({
                    position: 'absolute',
                    inset: 0,
                    borderRadius: '8px',
                    bgcolor: 'background.paper',
                    boxShadow:
                      theme.palette.mode === 'dark'
                        ? '0 1px 2px rgba(0, 0, 0, 0.35)'
                        : '0 1px 2px rgba(15, 23, 42, 0.08)'
                  })}
                />
              ) : null}
              <Box
                component="span"
                sx={{
                  position: 'relative',
                  zIndex: 1,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 0.5,
                  minWidth: 0
                }}
              >
                <Box
                  component="span"
                  sx={{ overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}
                >
                  {tab.label}
                </Box>
                <TabCountPill count={tab.count} selected={selected} highlight={tab.highlight} />
              </Box>
            </Box>
          )
        })}
      </Box>
    </Box>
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
          <MessagesEmptyState activeTab={activeTab} />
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
  lastDismissed: DismissedMessageEntry | null
  announcement: string
  selectedUpdate: PackageUpdateView | null
  selectedUpdateBusy: boolean
  selectedAppUpdate: AppUpdateCheck | null
  selectedNotice: SystemNoticeItem | null
  copiedNotice: boolean
  setActiveTab: (tab: MessageTab) => void
  markRead: (messageId: string) => void
  markUnread: (messageId: string) => void
  removeMessage: (messageId: string) => void
  undoDismiss: () => void
  apply: (update: PackageUpdateView) => void
  openMessage: (message: Message) => void
  closeUpdate: () => void
  closeAppUpdate: () => void
  copyNotice: () => void
  removeNotice: (id: string) => void
  closeNotice: () => void
}

// eslint-disable-next-line react-refresh/only-export-components -- Pure helper exported for message panel update tests.
export function startBackgroundPackageUpdate({
  update,
  updatingKeys,
  onCloseDialog,
  onBusyChange,
  applyPackageUpdate,
  refresh
}: {
  update: PackageUpdateView
  updatingKeys: Set<string>
  onCloseDialog: () => void
  onBusyChange: (keys: ReadonlySet<string>) => void
  applyPackageUpdate: (type: PackageUpdateView['type'], id: string) => Promise<unknown>
  refresh: () => Promise<void>
}): Promise<void> | null {
  const key = packageUpdateKey(update)
  if (updatingKeys.has(key)) return null
  // Closing first lets the main process finish the update as a background job.
  onCloseDialog()
  updatingKeys.add(key)
  onBusyChange(new Set(updatingKeys))
  return (async () => {
    try {
      await applyPackageUpdate(update.type, update.id)
      await refresh()
    } catch {
      // The background jobs list reports update failures; keep the message for a retry.
    } finally {
      updatingKeys.delete(key)
      onBusyChange(new Set(updatingKeys))
    }
  })()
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

  function apply(update: PackageUpdateView): void {
    void startBackgroundPackageUpdate({
      update,
      updatingKeys: updatingKeysRef.current,
      onCloseDialog: () => setSelectedUpdate(null),
      onBusyChange: setUpdatingKeys,
      applyPackageUpdate: (type, id) => window.api.applyPackageUpdate(type, id),
      refresh: refreshPackageUpdates
    })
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

function useMessagesPanelController(onOpenWrapperUpdates?: () => void): MessagesPanelController {
  const {
    packageUpdates,
    appUpdate,
    systemNotices,
    loaded,
    readIds,
    unreadCount,
    activeTab,
    setActiveTab,
    markRead: storeMarkRead,
    markUnread: storeMarkUnread,
    removeMessage: storeRemoveMessage,
    restoreMessage,
    refreshPackageUpdates,
    refreshAppUpdate
  } = useMessages()
  const { downloadState } = useAppUpdateDownload()
  const [selectedUpdate, setSelectedUpdate] = useState<PackageUpdateView | null>(null)
  const [selectedAppUpdate, setSelectedAppUpdate] = useState<AppUpdateCheck | null>(null)
  const [selectedNoticeId, setSelectedNoticeId] = useState<string | null>(null)
  const [copiedNotice, setCopiedNotice] = useState(false)
  const [lastDismissed, setLastDismissed] = useState<DismissedMessageEntry | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const undoTimerRef = useRef<number | null>(null)
  const { isBusy, apply } = usePackageUpdateApplier(refreshPackageUpdates, setSelectedUpdate)

  const clearUndoTimer = useCallback(() => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
  }, [])

  useEffect(() => () => clearUndoTimer(), [clearUndoTimer])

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

  function markRead(messageId: string): void {
    const wasUnread = !readIds.has(messageId)
    const target = wasUnread ? messages.find((item) => item.id === messageId) : undefined
    storeMarkRead(messageId)
    if (target) setAnnouncement(messagesCopy.announcedRead(target.title))
  }

  function markUnread(messageId: string): void {
    const wasRead = readIds.has(messageId)
    const target = wasRead ? messages.find((item) => item.id === messageId) : undefined
    storeMarkUnread(messageId)
    if (target) setAnnouncement(messagesCopy.announcedUnread(target.title))
  }

  function removeMessage(messageId: string): void {
    const target = messages.find((item) => item.id === messageId)
    const wasRead = readIds.has(messageId)
    const noticeIndex = systemNotices.findIndex((item) => item.id === messageId)
    const pkgIndex = target?.packageUpdates?.length
      ? packageUpdates.findIndex((item) => item.type === 'wrapper')
      : packageUpdates.findIndex((item) => packageUpdateMessageId(item) === messageId)
    const index = noticeIndex >= 0 ? noticeIndex : Math.max(0, pkgIndex)
    storeRemoveMessage(messageId)
    if (target) {
      setLastDismissed({ message: target, wasRead, index })
      setAnnouncement(messagesCopy.announcedDismissed(target.title))
      clearUndoTimer()
      undoTimerRef.current = window.setTimeout(() => {
        setLastDismissed(null)
        undoTimerRef.current = null
      }, UNDO_TIMEOUT_MS)
    }
  }

  function undoDismiss(): void {
    if (!lastDismissed) return
    const restored = restoreMessage(lastDismissed)
    if (restored) {
      setAnnouncement(messagesCopy.announcedRestored(lastDismissed.message.title))
    }
    setLastDismissed(null)
    clearUndoTimer()
  }

  function openMessage(message: Message): void {
    markRead(message.id)
    if (message.kind === 'system-notice' && message.systemNotice) {
      setCopiedNotice(false)
      setSelectedNoticeId(message.systemNotice.id)
    } else if (message.kind === 'package-update' && message.packageUpdates?.length) {
      if (onOpenWrapperUpdates) {
        onOpenWrapperUpdates()
      } else {
        setSelectedUpdate(message.packageUpdates[0])
      }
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
    unreadCount,
    readCount: Math.max(0, messages.length - unreadCount),
    lastDismissed,
    announcement,
    selectedUpdate,
    selectedUpdateBusy: isBusy(selectedUpdate),
    selectedAppUpdate,
    selectedNotice,
    copiedNotice,
    setActiveTab,
    markRead,
    markUnread,
    removeMessage,
    undoDismiss,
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

export function MessagesPanel({
  onOpenWrapperUpdates
}: {
  onOpenWrapperUpdates?: () => void
} = {}): React.JSX.Element {
  useUiLanguage()
  const ctrl = useMessagesPanelController(onOpenWrapperUpdates)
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

      <DismissUndoBar dismissed={ctrl.lastDismissed} onUndo={ctrl.undoDismiss} />

      <Box component="p" aria-live="polite" sx={SR_ONLY_SX}>
        {ctrl.announcement}
      </Box>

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
