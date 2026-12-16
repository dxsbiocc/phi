import { useSyncExternalStore } from 'react'

import type { AppUpdateCheck } from '../../../../../shared/appUpdateTypes'
import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import {
  getLatestAppUpdateCheck,
  publishAppUpdateCheck,
  subscribeAppUpdateCheck,
  type AppUpdateCheckNoticeOptions
} from '../../../lib/appUpdateStore'
import {
  markMessageRead,
  markMessageUnread,
  readMessageDismissedIds,
  readMessageReadIds,
  unreadMessageCount,
  writeMessageDismissedIds,
  writeMessageReadIds
} from '../lib/messageReadState'
import {
  appUpdateMessageId,
  messageIdsForContent,
  packageUpdateMessageId,
  type MessageTab,
  type SystemNoticeItem,
  type SystemNoticeSeverity
} from '../lib/messages'

const MAX_SYSTEM_NOTICES = 50
const SYSTEM_NOTICES_STORAGE_KEY = 'phi.messages.systemNotices.v1'
const SYSTEM_NOTICE_DEDUP_WINDOW_MS = 5000
const VALID_SYSTEM_NOTICE_SEVERITIES = new Set<SystemNoticeSeverity>([
  'error',
  'warning',
  'info',
  'success'
])

function readPersistedSystemNotices(): SystemNoticeItem[] {
  try {
    const storage = typeof window === 'undefined' ? undefined : window.localStorage
    if (!storage) return []
    const raw = storage.getItem(SYSTEM_NOTICES_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const items: SystemNoticeItem[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const candidate = entry as Record<string, unknown>
      if (
        typeof candidate.id === 'string' &&
        typeof candidate.message === 'string' &&
        typeof candidate.createdAt === 'string' &&
        typeof candidate.severity === 'string' &&
        VALID_SYSTEM_NOTICE_SEVERITIES.has(candidate.severity as SystemNoticeSeverity)
      ) {
        items.push({
          id: candidate.id,
          severity: candidate.severity as SystemNoticeSeverity,
          message: candidate.message,
          createdAt: candidate.createdAt
        })
      }
      if (items.length >= MAX_SYSTEM_NOTICES) break
    }
    return items
  } catch {
    return []
  }
}

function writePersistedSystemNotices(items: readonly SystemNoticeItem[]): void {
  try {
    const storage = typeof window === 'undefined' ? undefined : window.localStorage
    if (!storage) return
    storage.setItem(SYSTEM_NOTICES_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_SYSTEM_NOTICES)))
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

/** A few seconds after startup, once the window and preload bridge are ready. */
const APP_UPDATE_CHECK_DELAY_MS = 3000
/** Periodic background check for long-running sessions (respects GitHub API limits). */
const APP_UPDATE_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000
/** Minimum interval between automatic panel-open refreshes. */
export const APP_UPDATE_MIN_REFRESH_MS = 5 * 60 * 1000

type MessagesSnapshot = {
  packageUpdates: readonly PackageUpdateView[]
  appUpdate: AppUpdateCheck | null
  systemNotices: readonly SystemNoticeItem[]
  readIds: ReadonlySet<string>
  activeTab: MessageTab
  loaded: boolean
}

const EMPTY_SNAPSHOT: MessagesSnapshot = {
  packageUpdates: [],
  appUpdate: null,
  systemNotices: [],
  readIds: new Set(),
  activeTab: 'all',
  loaded: false
}

export class MessagesStore {
  private state: MessagesSnapshot = {
    ...EMPTY_SNAPSHOT,
    systemNotices: readPersistedSystemNotices(),
    readIds: readMessageReadIds()
  }
  private dismissedIds: Set<string> = readMessageDismissedIds()
  private readonly listeners = new Set<() => void>()
  private started = false
  private appCheckInFlight = false
  private lastAppCheckAt = 0

  getSnapshot = (): MessagesSnapshot => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    this.start()
    return () => {
      this.listeners.delete(listener)
    }
  }

  setActiveTab = (activeTab: MessageTab): void => {
    if (this.state.activeTab === activeTab) return
    this.state = { ...this.state, activeTab }
    this.emit()
  }

  /**
   * A message becomes read only when the user opens it. The stored ids are
   * pruned to the messages that still exist on every write.
   */
  markRead = (messageId: string): void => {
    const messageIds = messageIdsForContent(
      this.state.packageUpdates,
      this.state.appUpdate,
      this.state.systemNotices
    )
    const readIds = markMessageRead(this.state.readIds, messageIds, messageId)
    this.state = { ...this.state, readIds }
    writeMessageReadIds(readIds)
    this.emit()
  }

  markUnread = (messageId: string): void => {
    if (!this.state.readIds.has(messageId)) return
    const messageIds = messageIdsForContent(
      this.state.packageUpdates,
      this.state.appUpdate,
      this.state.systemNotices
    )
    const readIds = markMessageUnread(this.state.readIds, messageIds, messageId)
    this.state = { ...this.state, readIds }
    writeMessageReadIds(readIds)
    this.emit()
  }

  markAllRead = (): void => {
    const messageIds = messageIdsForContent(
      this.state.packageUpdates,
      this.state.appUpdate,
      this.state.systemNotices
    )
    if (messageIds.length === 0) return
    const readIds = new Set(messageIds)
    if (
      readIds.size === this.state.readIds.size &&
      messageIds.every((id) => this.state.readIds.has(id))
    ) {
      return
    }
    this.state = { ...this.state, readIds }
    writeMessageReadIds(readIds)
    this.emit()
  }

  clearReadMessages = (): void => {
    const currentReadIds = this.state.readIds
    if (currentReadIds.size === 0) return

    const remainingNotices = this.state.systemNotices.filter((item) => !currentReadIds.has(item.id))
    const remainingPackageUpdates: PackageUpdateView[] = []
    let dismissedChanged = false
    for (const update of this.state.packageUpdates) {
      const id = packageUpdateMessageId(update)
      if (currentReadIds.has(id)) {
        if (!this.dismissedIds.has(id)) {
          this.dismissedIds.add(id)
          dismissedChanged = true
        }
      } else {
        remainingPackageUpdates.push(update)
      }
    }

    let nextAppUpdate = this.state.appUpdate
    if (nextAppUpdate?.status === 'available' && nextAppUpdate.latestVersion) {
      const id = appUpdateMessageId(nextAppUpdate.latestVersion)
      if (currentReadIds.has(id)) {
        if (!this.dismissedIds.has(id)) {
          this.dismissedIds.add(id)
          dismissedChanged = true
        }
        nextAppUpdate = null
      }
    }

    const noticesChanged = remainingNotices.length !== this.state.systemNotices.length
    const packagesChanged = remainingPackageUpdates.length !== this.state.packageUpdates.length
    const appChanged = nextAppUpdate !== this.state.appUpdate
    if (!noticesChanged && !packagesChanged && !appChanged) return

    if (dismissedChanged) {
      writeMessageDismissedIds(this.dismissedIds)
    }
    if (noticesChanged) {
      writePersistedSystemNotices(remainingNotices)
    }
    const readIds = new Set<string>()
    writeMessageReadIds(readIds)
    this.state = {
      ...this.state,
      packageUpdates: remainingPackageUpdates,
      appUpdate: nextAppUpdate,
      systemNotices: remainingNotices,
      readIds
    }
    this.emit()
  }

  archiveSystemNotice = (input: {
    id?: string
    severity: SystemNoticeSeverity
    message: string
    markAsRead?: boolean
  }): void => {
    const trimmed = input.message.trim()
    if (!trimmed) return
    const id = input.id ?? `notice:${Date.now()}:${Math.random().toString(16).slice(2, 6)}`
    if (this.state.systemNotices.some((item) => item.id === id)) return
    const nowMs = Date.now()
    const latest = this.state.systemNotices[0]
    let baseNotices = this.state.systemNotices
    let readIds: ReadonlySet<string> = this.state.readIds
    let readIdsChanged = false

    if (latest && latest.severity === input.severity && latest.message === trimmed) {
      const latestMs = Date.parse(latest.createdAt)
      if (Number.isFinite(latestMs) && nowMs - latestMs < SYSTEM_NOTICE_DEDUP_WINDOW_MS) {
        return
      }
      // Repeat outside the burst window: replace the older entry so it resurfaces with a fresh timestamp.
      baseNotices = this.state.systemNotices.slice(1)
      if (readIds.has(latest.id)) {
        const nextRead = new Set(readIds)
        nextRead.delete(latest.id)
        readIds = nextRead
        readIdsChanged = true
      }
    }

    const nextItem: SystemNoticeItem = {
      id,
      severity: input.severity,
      message: trimmed,
      createdAt: new Date(nowMs).toISOString()
    }
    const systemNotices = [nextItem, ...baseNotices].slice(0, MAX_SYSTEM_NOTICES)
    writePersistedSystemNotices(systemNotices)

    if (input.markAsRead && !readIds.has(id)) {
      const nextRead = new Set(readIds)
      nextRead.add(id)
      readIds = nextRead
      readIdsChanged = true
    }
    if (readIdsChanged) {
      writeMessageReadIds(readIds)
    }
    this.state = { ...this.state, systemNotices, readIds }
    this.emit()
  }

  hasSystemNoticeContaining = (severity: SystemNoticeSeverity, needle: string): boolean => {
    const trimmed = needle.trim()
    if (!trimmed) return false
    return this.state.systemNotices.some(
      (item) => item.severity === severity && item.message.includes(trimmed)
    )
  }

  removeSystemNotice = (messageId: string): void => {
    const systemNotices = this.state.systemNotices.filter((item) => item.id !== messageId)
    if (systemNotices.length === this.state.systemNotices.length) return
    writePersistedSystemNotices(systemNotices)
    let readIds = this.state.readIds
    if (readIds.has(messageId)) {
      const nextRead = new Set(readIds)
      nextRead.delete(messageId)
      readIds = nextRead
      writeMessageReadIds(readIds)
    }
    this.state = { ...this.state, systemNotices, readIds }
    this.emit()
  }

  removeMessage = (messageId: string): void => {
    if (this.state.systemNotices.some((item) => item.id === messageId)) {
      this.removeSystemNotice(messageId)
      return
    }

    const remainingPackageUpdates = this.state.packageUpdates.filter(
      (update) => packageUpdateMessageId(update) !== messageId
    )
    const removedPackage = remainingPackageUpdates.length !== this.state.packageUpdates.length

    const appVersion =
      this.state.appUpdate?.status === 'available' ? this.state.appUpdate.latestVersion : undefined
    const removedApp =
      typeof appVersion === 'string' && appVersion.length > 0
        ? appUpdateMessageId(appVersion) === messageId
        : false

    if (!removedPackage && !removedApp) return

    if (!this.dismissedIds.has(messageId)) {
      this.dismissedIds.add(messageId)
      writeMessageDismissedIds(this.dismissedIds)
    }

    let readIds = this.state.readIds
    if (readIds.has(messageId)) {
      const nextRead = new Set(readIds)
      nextRead.delete(messageId)
      readIds = nextRead
      writeMessageReadIds(readIds)
    }

    this.state = {
      ...this.state,
      packageUpdates: removedPackage ? remainingPackageUpdates : this.state.packageUpdates,
      appUpdate: removedApp ? null : this.state.appUpdate,
      readIds
    }
    this.emit()
  }

  clearAllMessages = (): void => {
    const hasSystemNotices = this.state.systemNotices.length > 0
    const hasPackageUpdates = this.state.packageUpdates.length > 0
    const hasAppUpdate =
      this.state.appUpdate?.status === 'available' && Boolean(this.state.appUpdate.latestVersion)
    if (!hasSystemNotices && !hasPackageUpdates && !hasAppUpdate) return

    let dismissedChanged = false
    for (const update of this.state.packageUpdates) {
      const id = packageUpdateMessageId(update)
      if (!this.dismissedIds.has(id)) {
        this.dismissedIds.add(id)
        dismissedChanged = true
      }
    }
    if (this.state.appUpdate?.status === 'available' && this.state.appUpdate.latestVersion) {
      const id = appUpdateMessageId(this.state.appUpdate.latestVersion)
      if (!this.dismissedIds.has(id)) {
        this.dismissedIds.add(id)
        dismissedChanged = true
      }
    }
    if (dismissedChanged) {
      writeMessageDismissedIds(this.dismissedIds)
    }
    if (hasSystemNotices) {
      writePersistedSystemNotices([])
    }
    const readIds = new Set<string>()
    writeMessageReadIds(readIds)
    this.state = {
      ...this.state,
      packageUpdates: [],
      appUpdate: null,
      systemNotices: [],
      readIds
    }
    this.emit()
  }

  readonly applyAppUpdateCheck = (
    result: AppUpdateCheck,
    options?: AppUpdateCheckNoticeOptions
  ): void => {
    this.lastAppCheckAt = Date.now()
    if (result.status === 'available' && result.latestVersion) {
      const id = appUpdateMessageId(result.latestVersion)
      let dismissedChanged = false
      for (const existing of [...this.dismissedIds]) {
        if (existing.startsWith('app@') && existing !== id) {
          this.dismissedIds.delete(existing)
          dismissedChanged = true
        }
      }
      if (options?.userInitiated && this.dismissedIds.delete(id)) {
        dismissedChanged = true
      }
      if (dismissedChanged) {
        writeMessageDismissedIds(this.dismissedIds)
      }
      if (this.dismissedIds.has(id)) {
        if (this.state.appUpdate !== null) {
          this.state = { ...this.state, appUpdate: null }
          this.emit()
        }
        return
      }
      let readIds = this.state.readIds
      if (options?.userInitiated) {
        const messageIds = messageIdsForContent(
          this.state.packageUpdates,
          result,
          this.state.systemNotices
        )
        readIds = markMessageRead(readIds, messageIds, id)
        writeMessageReadIds(readIds)
      }
      this.state = { ...this.state, appUpdate: result, readIds }
      this.emit()
      return
    }
    if (result.status === 'up-to-date') {
      let dismissedChanged = false
      for (const existing of [...this.dismissedIds]) {
        if (existing.startsWith('app@')) {
          this.dismissedIds.delete(existing)
          dismissedChanged = true
        }
      }
      if (dismissedChanged) {
        writeMessageDismissedIds(this.dismissedIds)
      }
      if (this.state.appUpdate !== null) {
        this.state = { ...this.state, appUpdate: null }
        this.emit()
      }
    }
  }

  readonly refreshPackageUpdates = async (): Promise<void> => {
    try {
      const api = typeof window === 'undefined' ? undefined : window.api
      if (typeof api?.listPackageUpdates !== 'function') return
      const next = await api.listPackageUpdates()
      if (Array.isArray(next)) this.setPackageUpdates(next)
    } catch {
      this.setLoaded()
    }
  }

  readonly refreshAppUpdate = async (options: { minIntervalMs?: number } = {}): Promise<void> => {
    const minIntervalMs = options.minIntervalMs ?? APP_UPDATE_MIN_REFRESH_MS
    if (this.appCheckInFlight) return
    if (
      minIntervalMs > 0 &&
      this.lastAppCheckAt > 0 &&
      Date.now() - this.lastAppCheckAt < minIntervalMs
    ) {
      return
    }
    const api = typeof window === 'undefined' ? undefined : window.api
    if (typeof api?.checkForAppUpdates !== 'function') return
    this.appCheckInFlight = true
    try {
      const result = await api.checkForAppUpdates()
      publishAppUpdateCheck(result)
    } catch {
      // Update checks stay silent; no message is better than a stale error notice.
    } finally {
      this.appCheckInFlight = false
    }
  }

  private readonly setPackageUpdates = (packageUpdates: readonly PackageUpdateView[]): void => {
    const incomingIds = new Set(packageUpdates.map(packageUpdateMessageId))
    let dismissedChanged = false
    for (const existing of [...this.dismissedIds]) {
      if (existing.startsWith('package:') && !incomingIds.has(existing)) {
        this.dismissedIds.delete(existing)
        dismissedChanged = true
      }
    }
    if (dismissedChanged) {
      writeMessageDismissedIds(this.dismissedIds)
    }
    const visibleUpdates = packageUpdates.filter(
      (update) => !this.dismissedIds.has(packageUpdateMessageId(update))
    )
    this.state = { ...this.state, packageUpdates: visibleUpdates, loaded: true }
    this.emit()
  }

  private readonly setLoaded = (): void => {
    if (this.state.loaded) return
    this.state = { ...this.state, loaded: true }
    this.emit()
  }

  private start(): void {
    if (this.started) return
    this.started = true
    subscribeAppUpdateCheck(this.applyAppUpdateCheck)
    const cached = getLatestAppUpdateCheck()
    if (cached) this.applyAppUpdateCheck(cached)
    const api = typeof window === 'undefined' ? undefined : window.api
    if (!api) return
    api.onPackageUpdatesAvailable?.((next) => this.setPackageUpdates(next))
    void this.refreshPackageUpdates()
    window.setTimeout(() => {
      void this.refreshAppUpdate({ minIntervalMs: 0 })
    }, APP_UPDATE_CHECK_DELAY_MS)
    window.setInterval(() => {
      void this.refreshAppUpdate({ minIntervalMs: 0 })
    }, APP_UPDATE_POLL_INTERVAL_MS)
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}

let shared: MessagesStore | undefined

function messagesStore(): MessagesStore {
  return (shared ??= new MessagesStore())
}

export function archiveSystemNoticeMessage(input: {
  id?: string
  severity: SystemNoticeSeverity
  message: string
  markAsRead?: boolean
}): void {
  messagesStore().archiveSystemNotice(input)
}

export function hasSystemNoticeContaining(severity: SystemNoticeSeverity, needle: string): boolean {
  return messagesStore().hasSystemNoticeContaining(severity, needle)
}

export function clearAllMessages(): void {
  messagesStore().clearAllMessages()
}

export function useHasMessages(): boolean {
  const store = messagesStore()
  return useSyncExternalStore(
    store.subscribe,
    () => {
      const snapshot = store.getSnapshot()
      return (
        messageIdsForContent(snapshot.packageUpdates, snapshot.appUpdate, snapshot.systemNotices)
          .length > 0
      )
    },
    () => false
  )
}

/** The toolbar subscribes only to the count, not to every message list change. */
export function useUnreadMessageCount(): number {
  const store = messagesStore()
  return useSyncExternalStore(
    store.subscribe,
    () => {
      const snapshot = store.getSnapshot()
      return unreadMessageCount(
        messageIdsForContent(snapshot.packageUpdates, snapshot.appUpdate, snapshot.systemNotices),
        snapshot.readIds
      )
    },
    () => 0
  )
}

export function useMessages(): MessagesSnapshot & {
  setActiveTab: (tab: MessageTab) => void
  markRead: (messageId: string) => void
  markUnread: (messageId: string) => void
  markAllRead: () => void
  clearReadMessages: () => void
  removeSystemNotice: (messageId: string) => void
  removeMessage: (messageId: string) => void
  clearAllMessages: () => void
  refreshPackageUpdates: () => Promise<void>
  refreshAppUpdate: (options?: { minIntervalMs?: number }) => Promise<void>
} {
  const store = messagesStore()
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return {
    ...snapshot,
    setActiveTab: store.setActiveTab,
    markRead: store.markRead,
    markUnread: store.markUnread,
    markAllRead: store.markAllRead,
    clearReadMessages: store.clearReadMessages,
    removeSystemNotice: store.removeSystemNotice,
    removeMessage: store.removeMessage,
    clearAllMessages: store.clearAllMessages,
    refreshPackageUpdates: store.refreshPackageUpdates,
    refreshAppUpdate: store.refreshAppUpdate
  }
}
