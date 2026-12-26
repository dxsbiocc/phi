import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Box, Typography } from '@mui/material'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'

import { OverlayScroll } from '../../components/OverlayScroll'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../lib/useAnimatedList'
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
import { MessagesTabBar } from './components/MessagesTabBar'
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
const BODY_SWITCH_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1]
const BODY_SWITCH_TRANSITION = { duration: 0.14, ease: BODY_SWITCH_EASE } as const
const INSTANT_TRANSITION = { duration: 0 } as const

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

function MessagesPanelBody({
  loaded,
  totalCount,
  activeTab,
  visibleMessages,
  readIds,
  visible,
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
  visible: boolean
  onOpenMessage: (message: Message) => void
  onMarkRead: (messageId: string) => void
  onMarkUnread: (messageId: string) => void
  onRemoveMessage: (messageId: string) => void
}): React.JSX.Element {
  const reduceMotion = useReducedMotion() ?? false
  const switchTransition = reduceMotion ? INSTANT_TRANSITION : BODY_SWITCH_TRANSITION
  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  const scrollContentRef = useRef<HTMLDivElement | null>(null)
  useAnimatedList(scrollViewportRef, {
    contentRef: scrollContentRef,
    resetKey: activeTab,
    enabled: visible && visibleMessages.length > 0
  })

  return (
    <OverlayScroll
      data-phi-animated-list="true"
      viewportRef={scrollViewportRef}
      viewportStyle={ANIMATED_LIST_VIEWPORT_STYLE}
      contentSx={ANIMATED_LIST_VIEWPORT_SX}
      sx={{ flex: 1 }}
    >
      <Box
        ref={scrollContentRef}
        role="tabpanel"
        id="messages-tabpanel"
        aria-labelledby={`messages-tab-${activeTab}`}
      >
        <AnimatePresence mode="wait" initial={false}>
          {!loaded && totalCount === 0 ? (
            <motion.div
              key="loading"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={switchTransition}
            >
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ ...workspacePanelText.body, px: 2, py: 2 }}
              >
                {messagesCopy.loadingMessages}
              </Typography>
            </motion.div>
          ) : visibleMessages.length === 0 ? (
            <MessagesEmptyState key={`empty-${activeTab}`} activeTab={activeTab} />
          ) : (
            <motion.div
              key={`feed-${activeTab}`}
              initial={false}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={switchTransition}
            >
              <MessageFeed
                messages={visibleMessages}
                readIds={readIds}
                visible={visible}
                onOpenMessage={onOpenMessage}
                onMarkRead={onMarkRead}
                onMarkUnread={onMarkUnread}
                onRemoveMessage={onRemoveMessage}
              />
            </motion.div>
          )}
        </AnimatePresence>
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

  const apply = useCallback(
    (update: PackageUpdateView): void => {
      void startBackgroundPackageUpdate({
        update,
        updatingKeys: updatingKeysRef.current,
        onCloseDialog: () => setSelectedUpdate(null),
        onBusyChange: setUpdatingKeys,
        applyPackageUpdate: (type, id) => window.api.applyPackageUpdate(type, id),
        refresh: refreshPackageUpdates
      })
    },
    [refreshPackageUpdates, setSelectedUpdate]
  )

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

function useDismissUndoState(
  restoreMessage: (entry: DismissedMessageEntry) => boolean,
  setAnnouncement: (text: string) => void
): {
  lastDismissed: DismissedMessageEntry | null
  recordDismissed: (entry: DismissedMessageEntry) => void
  undoDismiss: () => void
} {
  const [lastDismissed, setLastDismissed] = useState<DismissedMessageEntry | null>(null)
  const undoTimerRef = useRef<number | null>(null)

  const clearUndoTimer = useCallback(() => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
  }, [])

  useEffect(() => () => clearUndoTimer(), [clearUndoTimer])

  const recordDismissed = useCallback(
    (entry: DismissedMessageEntry) => {
      setLastDismissed(entry)
      setAnnouncement(messagesCopy.announcedDismissed(entry.message.title))
      clearUndoTimer()
      undoTimerRef.current = window.setTimeout(() => {
        setLastDismissed(null)
        undoTimerRef.current = null
      }, UNDO_TIMEOUT_MS)
    },
    [clearUndoTimer, setAnnouncement]
  )

  const undoDismiss = useCallback(() => {
    if (!lastDismissed) return
    if (restoreMessage(lastDismissed)) {
      setAnnouncement(messagesCopy.announcedRestored(lastDismissed.message.title))
    }
    setLastDismissed(null)
    clearUndoTimer()
  }, [clearUndoTimer, lastDismissed, restoreMessage, setAnnouncement])

  return { lastDismissed, recordDismissed, undoDismiss }
}

function useMessageMutationHandlers(params: {
  messages: readonly Message[]
  packageUpdates: readonly PackageUpdateView[]
  systemNotices: readonly SystemNoticeItem[]
  readIds: ReadonlySet<string>
  storeMarkRead: (id: string) => void
  storeMarkUnread: (id: string) => void
  storeRemoveMessage: (id: string) => void
  recordDismissed: (entry: DismissedMessageEntry) => void
  setAnnouncement: (text: string) => void
}): {
  markRead: (messageId: string) => void
  markUnread: (messageId: string) => void
  removeMessage: (messageId: string) => void
} {
  const {
    messages,
    packageUpdates,
    systemNotices,
    readIds,
    storeMarkRead,
    storeMarkUnread,
    storeRemoveMessage,
    recordDismissed,
    setAnnouncement
  } = params

  const latestRef = useRef({ messages, packageUpdates, systemNotices, readIds })
  useLayoutEffect(() => {
    latestRef.current = { messages, packageUpdates, systemNotices, readIds }
  })

  const markRead = useCallback(
    (messageId: string) => {
      const { messages: currentMessages, readIds: currentReadIds } = latestRef.current
      const target = !currentReadIds.has(messageId)
        ? currentMessages.find((m) => m.id === messageId)
        : undefined
      storeMarkRead(messageId)
      if (target) setAnnouncement(messagesCopy.announcedRead(target.title))
    },
    [setAnnouncement, storeMarkRead]
  )

  const markUnread = useCallback(
    (messageId: string) => {
      const { messages: currentMessages, readIds: currentReadIds } = latestRef.current
      const target = currentReadIds.has(messageId)
        ? currentMessages.find((m) => m.id === messageId)
        : undefined
      storeMarkUnread(messageId)
      if (target) setAnnouncement(messagesCopy.announcedUnread(target.title))
    },
    [setAnnouncement, storeMarkUnread]
  )

  const removeMessage = useCallback(
    (messageId: string) => {
      const {
        messages: currentMessages,
        packageUpdates: currentPackageUpdates,
        systemNotices: currentSystemNotices,
        readIds: currentReadIds
      } = latestRef.current
      const target = currentMessages.find((item) => item.id === messageId)
      const noticeIndex = currentSystemNotices.findIndex((item) => item.id === messageId)
      const pkgIndex = target?.packageUpdates?.length
        ? currentPackageUpdates.findIndex((item) => item.type === 'wrapper')
        : currentPackageUpdates.findIndex((item) => packageUpdateMessageId(item) === messageId)
      storeRemoveMessage(messageId)
      if (target) {
        recordDismissed({
          message: target,
          wasRead: currentReadIds.has(messageId),
          index: noticeIndex >= 0 ? noticeIndex : Math.max(0, pkgIndex)
        })
      }
    },
    [recordDismissed, storeRemoveMessage]
  )

  return { markRead, markUnread, removeMessage }
}

function useMessageSelectionState(
  systemNotices: readonly SystemNoticeItem[],
  markRead: (messageId: string) => void,
  removeMessage: (messageId: string) => void,
  refreshPackageUpdates: () => Promise<void>,
  onOpenWrapperUpdates?: () => void
): Pick<
  MessagesPanelController,
  | 'selectedUpdate'
  | 'selectedUpdateBusy'
  | 'selectedAppUpdate'
  | 'selectedNotice'
  | 'copiedNotice'
  | 'apply'
  | 'openMessage'
  | 'closeUpdate'
  | 'closeAppUpdate'
  | 'copyNotice'
  | 'removeNotice'
  | 'closeNotice'
> {
  const [selectedUpdate, setSelectedUpdate] = useState<PackageUpdateView | null>(null)
  const [selectedAppUpdate, setSelectedAppUpdate] = useState<AppUpdateCheck | null>(null)
  const [selectedNoticeId, setSelectedNoticeId] = useState<string | null>(null)
  const [copiedNotice, setCopiedNotice] = useState(false)
  const { isBusy, apply } = usePackageUpdateApplier(refreshPackageUpdates, setSelectedUpdate)
  const selectedNotice = selectedNoticeId
    ? (systemNotices.find((item) => item.id === selectedNoticeId) ?? null)
    : null

  const openMessage = useCallback(
    (message: Message) => {
      markRead(message.id)
      if (message.kind === 'system-notice' && message.systemNotice) {
        setCopiedNotice(false)
        setSelectedNoticeId(message.systemNotice.id)
      } else if (message.kind === 'package-update' && message.packageUpdates?.length) {
        if (onOpenWrapperUpdates) {
          onOpenWrapperUpdates()
        } else {
          setSelectedUpdate(message.packageUpdates[0] ?? null)
        }
      } else if (message.kind === 'package-update' && message.packageUpdate) {
        setSelectedUpdate(message.packageUpdate)
      } else if (message.kind === 'app-update' && message.appUpdate) {
        setSelectedAppUpdate(message.appUpdate)
      } else {
        openAppReleasesBestEffort(message.releasesUrl)
      }
    },
    [markRead, onOpenWrapperUpdates]
  )

  return {
    selectedUpdate,
    selectedUpdateBusy: isBusy(selectedUpdate),
    selectedAppUpdate,
    selectedNotice,
    copiedNotice,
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

function useMessagesPanelController(
  visible: boolean,
  onOpenWrapperUpdates?: () => void
): MessagesPanelController {
  const {
    packageUpdates,
    appUpdate,
    systemNotices,
    loaded,
    readIds,
    unreadCount,
    readCount,
    activeTab,
    setActiveTab,
    markRead: storeMarkRead,
    markUnread: storeMarkUnread,
    removeMessage: storeRemoveMessage,
    restoreMessage,
    refreshPackageUpdates,
    refreshAppUpdate
  } = useMessages(visible)
  const { downloadState } = useAppUpdateDownload(visible)
  const [announcement, setAnnouncement] = useState('')
  const { lastDismissed, recordDismissed, undoDismiss } = useDismissUndoState(
    restoreMessage,
    setAnnouncement
  )

  useEffect(() => {
    if (visible) void refreshAppUpdate()
  }, [refreshAppUpdate, visible])

  useEffect(() => () => setActiveTab('all'), [setActiveTab])

  const messages = useMemo(
    () =>
      orderMessagesByReadState(
        buildMessages({ updates: packageUpdates, appUpdate, downloadState, systemNotices }),
        readIds
      ),
    [appUpdate, downloadState, packageUpdates, readIds, systemNotices]
  )
  const visibleMessages = useMemo(
    () => filterMessagesByTab(messages, readIds, activeTab),
    [activeTab, messages, readIds]
  )
  const { markRead, markUnread, removeMessage } = useMessageMutationHandlers({
    messages,
    packageUpdates,
    systemNotices,
    readIds,
    storeMarkRead,
    storeMarkUnread,
    storeRemoveMessage,
    recordDismissed,
    setAnnouncement
  })
  const selection = useMessageSelectionState(
    systemNotices,
    markRead,
    removeMessage,
    refreshPackageUpdates,
    onOpenWrapperUpdates
  )

  return {
    activeTab,
    loaded,
    readIds,
    messages,
    visibleMessages,
    unreadCount,
    readCount,
    lastDismissed,
    announcement,
    setActiveTab,
    markRead,
    markUnread,
    removeMessage,
    undoDismiss,
    ...selection
  }
}

export const MessagesPanel = memo(function MessagesPanel({
  visible = true,
  onOpenWrapperUpdates
}: {
  visible?: boolean
  onOpenWrapperUpdates?: () => void
} = {}): React.JSX.Element {
  useUiLanguage()
  const ctrl = useMessagesPanelController(visible, onOpenWrapperUpdates)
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
        bgcolor: 'transparent'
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
        visible={visible}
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
})
