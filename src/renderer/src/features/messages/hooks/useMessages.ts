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
  wrapperUpdatesGroupMessageId,
  type Message,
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

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

function samePackageUpdateList(
  a: readonly PackageUpdateView[],
  b: readonly PackageUpdateView[]
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (
      left.type !== right.type ||
      left.id !== right.id ||
      left.currentVersion !== right.currentVersion ||
      left.newVersion !== right.newVersion ||
      left.title !== right.title
    ) {
      return false
    }
  }
  return true
}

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
const APP_UPDATE_MIN_REFRESH_MS = 5 * 60 * 1000

type MessagesSnapshotBase = {
  packageUpdates: readonly PackageUpdateView[]
  /** All pending wrapper updates before notification dismissal, for WrapperSidebar/WrapperDetail. */
  availableWrapperUpdates: readonly PackageUpdateView[]
  appUpdate: AppUpdateCheck | null
  systemNotices: readonly SystemNoticeItem[]
  readIds: ReadonlySet<string>
  activeTab: MessageTab
  loaded: boolean
}

type MessagesSnapshot = MessagesSnapshotBase & {
  hasMessages: boolean
  totalCount: number
  unreadCount: number
  readCount: number
}

function buildMessagesSnapshot(base: MessagesSnapshotBase): MessagesSnapshot {
  const messageIds = messageIdsForContent(base.packageUpdates, base.appUpdate, base.systemNotices)
  const unreadCount = unreadMessageCount(messageIds, base.readIds)
  return {
    ...base,
    hasMessages: messageIds.length > 0,
    totalCount: messageIds.length,
    unreadCount,
    readCount: messageIds.length - unreadCount
  }
}

const EMPTY_SNAPSHOT: MessagesSnapshot = buildMessagesSnapshot({
  packageUpdates: [],
  availableWrapperUpdates: [],
  appUpdate: null,
  systemNotices: [],
  readIds: new Set(),
  activeTab: 'all',
  loaded: false
})

export class MessagesStore {
  private state: MessagesSnapshot = buildMessagesSnapshot({
    ...EMPTY_SNAPSHOT,
    systemNotices: readPersistedSystemNotices(),
    readIds: readMessageReadIds()
  })
  private dismissedIds: Set<string> = readMessageDismissedIds()
  private readonly listeners = new Set<() => void>()
  private started = false
  private appCheckInFlight = false
  private lastAppCheckAt = 0
  private unsubscribeAppUpdate: (() => void) | null = null
  private unsubscribePackageUpdates: (() => void) | null = null
  private initialAppCheckTimer: number | null = null
  private pollAppCheckInterval: number | null = null

  getSnapshot = (): MessagesSnapshot => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    this.start()
    return () => {
      this.listeners.delete(listener)
    }
  }

  private commitState(patch: Partial<MessagesSnapshotBase>, recomputeCounts = true): void {
    if (!recomputeCounts) {
      this.state = { ...this.state, ...patch }
      this.emit()
      return
    }
    this.state = buildMessagesSnapshot({
      packageUpdates: patch.packageUpdates ?? this.state.packageUpdates,
      availableWrapperUpdates: patch.availableWrapperUpdates ?? this.state.availableWrapperUpdates,
      appUpdate: patch.appUpdate !== undefined ? patch.appUpdate : this.state.appUpdate,
      systemNotices: patch.systemNotices ?? this.state.systemNotices,
      readIds: patch.readIds ?? this.state.readIds,
      activeTab: patch.activeTab ?? this.state.activeTab,
      loaded: patch.loaded ?? this.state.loaded
    })
    this.emit()
  }

  setActiveTab = (activeTab: MessageTab): void => {
    if (this.state.activeTab === activeTab) return
    this.commitState({ activeTab }, false)
  }

  /**
   * A message becomes read when the user opens or marks it read. The stored ids
   * are pruned to the messages that still exist on every write.
   */
  markRead = (messageId: string): void => {
    const messageIds = messageIdsForContent(
      this.state.packageUpdates,
      this.state.appUpdate,
      this.state.systemNotices
    )
    const readIds = markMessageRead(this.state.readIds, messageIds, messageId)
    if (sameStringSet(readIds, this.state.readIds)) return
    writeMessageReadIds(readIds)
    this.commitState({ readIds })
  }

  markUnread = (messageId: string): void => {
    if (!this.state.readIds.has(messageId)) return
    const messageIds = messageIdsForContent(
      this.state.packageUpdates,
      this.state.appUpdate,
      this.state.systemNotices
    )
    const readIds = markMessageUnread(this.state.readIds, messageIds, messageId)
    writeMessageReadIds(readIds)
    this.commitState({ readIds })
  }

  markAllRead = (): void => {
    const messageIds = messageIdsForContent(
      this.state.packageUpdates,
      this.state.appUpdate,
      this.state.systemNotices
    )
    if (messageIds.length === 0) return
    const readIds = new Set(messageIds)
    if (sameStringSet(readIds, this.state.readIds)) return
    writeMessageReadIds(readIds)
    this.commitState({ readIds })
  }

  clearReadMessages = (): void => {
    const currentReadIds = this.state.readIds
    if (currentReadIds.size === 0) return

    const remainingNotices = this.state.systemNotices.filter((item) => !currentReadIds.has(item.id))
    const wrapperUpdates = this.state.packageUpdates.filter((item) => item.type === 'wrapper')
    const wrapperGroupId =
      wrapperUpdates.length > 0 ? wrapperUpdatesGroupMessageId(wrapperUpdates) : null
    const clearWrapperGroup = Boolean(wrapperGroupId && currentReadIds.has(wrapperGroupId))
    const remainingPackageUpdates: PackageUpdateView[] = []
    let dismissedChanged = false
    if (clearWrapperGroup && wrapperGroupId) {
      dismissedChanged = this.rememberDismissed(wrapperGroupId) || dismissedChanged
    }
    for (const update of this.state.packageUpdates) {
      if (update.type === 'wrapper') {
        if (!clearWrapperGroup) remainingPackageUpdates.push(update)
        continue
      }
      const id = packageUpdateMessageId(update)
      if (currentReadIds.has(id)) {
        dismissedChanged = this.rememberDismissed(id) || dismissedChanged
      } else {
        remainingPackageUpdates.push(update)
      }
    }

    let nextAppUpdate = this.state.appUpdate
    const appVersion =
      nextAppUpdate?.status === 'available' ? nextAppUpdate.latestVersion : undefined
    if (appVersion && currentReadIds.has(appUpdateMessageId(appVersion))) {
      dismissedChanged = this.rememberDismissed(appUpdateMessageId(appVersion)) || dismissedChanged
      nextAppUpdate = null
    }

    const noticesChanged = remainingNotices.length !== this.state.systemNotices.length
    const packagesChanged = remainingPackageUpdates.length !== this.state.packageUpdates.length
    const appChanged = nextAppUpdate !== this.state.appUpdate
    if (!noticesChanged && !packagesChanged && !appChanged) return

    if (dismissedChanged) writeMessageDismissedIds(this.dismissedIds)
    if (noticesChanged) writePersistedSystemNotices(remainingNotices)
    const readIds = new Set<string>()
    writeMessageReadIds(readIds)
    this.commitState({
      packageUpdates: remainingPackageUpdates,
      appUpdate: nextAppUpdate,
      systemNotices: remainingNotices,
      readIds
    })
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
    this.commitState({ systemNotices, readIds })
  }

  hasSystemNoticeContaining = (severity: SystemNoticeSeverity, needle: string): boolean => {
    const trimmed = needle.trim()
    if (!trimmed) return false
    return this.state.systemNotices.some(
      (item) => item.severity === severity && item.message.includes(trimmed)
    )
  }

  removeMessage = (messageId: string): void => {
    const systemNotices = this.state.systemNotices.filter((item) => item.id !== messageId)
    if (systemNotices.length !== this.state.systemNotices.length) {
      writePersistedSystemNotices(systemNotices)
      const readIds = this.withoutReadId(messageId)
      this.commitState({ systemNotices, readIds })
      return
    }

    const wrapperUpdates = this.state.packageUpdates.filter((item) => item.type === 'wrapper')
    const isWrapperGroupTarget =
      wrapperUpdates.length > 0 && wrapperUpdatesGroupMessageId(wrapperUpdates) === messageId
    const remainingPackageUpdates = isWrapperGroupTarget
      ? this.state.packageUpdates.filter((update) => update.type !== 'wrapper')
      : this.state.packageUpdates.filter((update) => packageUpdateMessageId(update) !== messageId)
    const removedPackage = remainingPackageUpdates.length !== this.state.packageUpdates.length
    const appVersion =
      this.state.appUpdate?.status === 'available' ? this.state.appUpdate.latestVersion : undefined
    const removedApp = Boolean(appVersion && appUpdateMessageId(appVersion) === messageId)

    if (!removedPackage && !removedApp) return

    if (this.rememberDismissed(messageId)) {
      writeMessageDismissedIds(this.dismissedIds)
    }
    const readIds = this.withoutReadId(messageId)
    this.commitState({
      packageUpdates: removedPackage ? remainingPackageUpdates : this.state.packageUpdates,
      appUpdate: removedApp ? null : this.state.appUpdate,
      readIds
    })
  }

  restoreMessage = (input: { message: Message; wasRead: boolean; index?: number }): boolean => {
    const patch = this.buildRestorePatch(input.message, input.index)
    if (!patch) return false

    let readIds = this.state.readIds
    if (input.wasRead && !readIds.has(input.message.id)) {
      const nextRead = new Set(readIds)
      nextRead.add(input.message.id)
      readIds = nextRead
      writeMessageReadIds(readIds)
    }
    this.commitState({ ...patch, readIds })
    return true
  }

  private buildRestorePatch(
    message: Message,
    index?: number
  ): Partial<Pick<MessagesSnapshot, 'systemNotices' | 'packageUpdates' | 'appUpdate'>> | null {
    if (message.kind === 'system-notice' && message.systemNotice) {
      if (this.state.systemNotices.some((item) => item.id === message.systemNotice!.id)) return null
      const list = [...this.state.systemNotices]
      const insertAt = Math.min(Math.max(0, index ?? 0), list.length, MAX_SYSTEM_NOTICES - 1)
      list.splice(insertAt, 0, message.systemNotice)
      const systemNotices = list.slice(0, MAX_SYSTEM_NOTICES)
      writePersistedSystemNotices(systemNotices)
      return { systemNotices }
    }
    if (message.kind === 'package-update' && message.packageUpdates?.length) {
      if (this.state.packageUpdates.some((item) => item.type === 'wrapper')) return null
      const liveWrapperUpdates =
        this.state.availableWrapperUpdates.length > 0
          ? this.state.availableWrapperUpdates
          : message.packageUpdates
      const groupId = wrapperUpdatesGroupMessageId(message.packageUpdates)
      const liveGroupId = wrapperUpdatesGroupMessageId(liveWrapperUpdates)
      const removedGroup = this.dismissedIds.delete(groupId)
      const removedLive = this.dismissedIds.delete(liveGroupId)
      if (removedGroup || removedLive) writeMessageDismissedIds(this.dismissedIds)
      const packageUpdates = [...this.state.packageUpdates]
      const insertAt = Math.min(Math.max(0, index ?? packageUpdates.length), packageUpdates.length)
      packageUpdates.splice(insertAt, 0, ...liveWrapperUpdates)
      return { packageUpdates }
    }
    if (message.kind === 'package-update' && message.packageUpdate) {
      const id = packageUpdateMessageId(message.packageUpdate)
      if (this.state.packageUpdates.some((item) => packageUpdateMessageId(item) === id)) return null
      if (this.dismissedIds.delete(id)) writeMessageDismissedIds(this.dismissedIds)
      const packageUpdates = [...this.state.packageUpdates]
      const insertAt = Math.min(Math.max(0, index ?? packageUpdates.length), packageUpdates.length)
      packageUpdates.splice(insertAt, 0, message.packageUpdate)
      return { packageUpdates }
    }
    if (message.kind === 'app-update' && message.appUpdate) {
      if (this.state.appUpdate !== null) return null
      const version = message.appUpdate.latestVersion
      if (version && this.dismissedIds.delete(appUpdateMessageId(version))) {
        writeMessageDismissedIds(this.dismissedIds)
      }
      return { appUpdate: message.appUpdate }
    }
    return null
  }

  readonly applyAppUpdateCheck = (
    result: AppUpdateCheck,
    options?: AppUpdateCheckNoticeOptions
  ): void => {
    this.lastAppCheckAt = Date.now()
    if (result.status === 'available' && result.latestVersion) {
      this.applyAvailableAppUpdate(result, result.latestVersion, options)
      return
    }
    if (result.status !== 'up-to-date') return
    this.pruneDismissed((id) => id.startsWith('app@'))
    if (this.state.appUpdate !== null) {
      this.commitState({ appUpdate: null })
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

  private applyAvailableAppUpdate(
    result: AppUpdateCheck,
    latestVersion: string,
    options?: AppUpdateCheckNoticeOptions
  ): void {
    const id = appUpdateMessageId(latestVersion)
    this.pruneDismissed(
      (existing) =>
        (existing.startsWith('app@') && existing !== id) ||
        (Boolean(options?.userInitiated) && existing === id)
    )
    if (this.dismissedIds.has(id)) {
      if (this.state.appUpdate !== null) {
        this.commitState({ appUpdate: null })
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
    this.commitState({ appUpdate: result, readIds })
  }

  private rememberDismissed(id: string): boolean {
    if (this.dismissedIds.has(id)) return false
    this.dismissedIds.add(id)
    return true
  }

  private pruneDismissed(predicate: (id: string) => boolean): void {
    let changed = false
    for (const existing of [...this.dismissedIds]) {
      if (predicate(existing)) {
        this.dismissedIds.delete(existing)
        changed = true
      }
    }
    if (changed) writeMessageDismissedIds(this.dismissedIds)
  }

  private withoutReadId(messageId: string): ReadonlySet<string> {
    if (!this.state.readIds.has(messageId)) return this.state.readIds
    const nextRead = new Set(this.state.readIds)
    nextRead.delete(messageId)
    writeMessageReadIds(nextRead)
    return nextRead
  }

  private readonly setPackageUpdates = (packageUpdates: readonly PackageUpdateView[]): void => {
    const incomingIds = new Set<string>()
    const incomingWrapperUpdates: PackageUpdateView[] = []
    for (const update of packageUpdates) {
      if (update.type === 'wrapper') {
        incomingWrapperUpdates.push(update)
      } else {
        incomingIds.add(packageUpdateMessageId(update))
      }
    }
    const wrapperGroupId =
      incomingWrapperUpdates.length > 0
        ? wrapperUpdatesGroupMessageId(incomingWrapperUpdates)
        : null
    if (wrapperGroupId) incomingIds.add(wrapperGroupId)

    this.pruneDismissed(
      (existing) =>
        (existing.startsWith('package:') || existing.startsWith('package-group:')) &&
        !incomingIds.has(existing)
    )
    const wrapperGroupDismissed = Boolean(wrapperGroupId && this.dismissedIds.has(wrapperGroupId))
    const visibleUpdates = packageUpdates.filter((update) =>
      update.type === 'wrapper'
        ? !wrapperGroupDismissed
        : !this.dismissedIds.has(packageUpdateMessageId(update))
    )
    const availableWrapperUpdates = samePackageUpdateList(
      this.state.availableWrapperUpdates,
      incomingWrapperUpdates
    )
      ? this.state.availableWrapperUpdates
      : incomingWrapperUpdates
    if (
      this.state.loaded &&
      availableWrapperUpdates === this.state.availableWrapperUpdates &&
      samePackageUpdateList(this.state.packageUpdates, visibleUpdates)
    ) {
      return
    }
    this.commitState({ packageUpdates: visibleUpdates, availableWrapperUpdates, loaded: true })
  }

  private readonly setLoaded = (): void => {
    if (this.state.loaded) return
    this.commitState({ loaded: true }, false)
  }

  private start(): void {
    if (this.started) return
    this.started = true
    this.unsubscribeAppUpdate = subscribeAppUpdateCheck(this.applyAppUpdateCheck)
    const cached = getLatestAppUpdateCheck()
    if (cached) this.applyAppUpdateCheck(cached)
    const api = typeof window === 'undefined' ? undefined : window.api
    if (!api) return
    this.unsubscribePackageUpdates =
      api.onPackageUpdatesAvailable?.((next) => this.setPackageUpdates(next)) ?? null
    void this.refreshPackageUpdates()
    this.initialAppCheckTimer = window.setTimeout(() => {
      this.initialAppCheckTimer = null
      void this.refreshAppUpdate({ minIntervalMs: 0 })
    }, APP_UPDATE_CHECK_DELAY_MS)
    this.pollAppCheckInterval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void this.refreshAppUpdate({ minIntervalMs: 0 })
    }, APP_UPDATE_POLL_INTERVAL_MS)
  }

  dispose(): void {
    if (this.initialAppCheckTimer !== null) {
      window.clearTimeout(this.initialAppCheckTimer)
      this.initialAppCheckTimer = null
    }
    if (this.pollAppCheckInterval !== null) {
      window.clearInterval(this.pollAppCheckInterval)
      this.pollAppCheckInterval = null
    }
    this.unsubscribeAppUpdate?.()
    this.unsubscribeAppUpdate = null
    this.unsubscribePackageUpdates?.()
    this.unsubscribePackageUpdates = null
    this.started = false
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

export function refreshPackageUpdatesNow(): Promise<void> {
  return messagesStore().refreshPackageUpdates()
}

export function useAvailableWrapperUpdates(): {
  updates: readonly PackageUpdateView[]
  refreshPackageUpdates: () => Promise<void>
} {
  const store = messagesStore()
  const updates = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().availableWrapperUpdates,
    () => store.getSnapshot().availableWrapperUpdates
  )
  return {
    updates,
    refreshPackageUpdates: store.refreshPackageUpdates
  }
}

const noopSubscribe = (): (() => void) => () => undefined

/** The toolbar subscribes only to the precomputed O(1) count, not to every message list change. */
export function useUnreadMessageCount(): number {
  const store = messagesStore()
  return useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().unreadCount,
    () => 0
  )
}

type MessagesHeaderSnapshot = {
  activeTab: MessageTab
  hasUnread: boolean
  hasRead: boolean
}

const EMPTY_HEADER_SNAPSHOT: MessagesHeaderSnapshot = {
  activeTab: 'all',
  hasUnread: false,
  hasRead: false
}

let cachedHeaderSnapshot: MessagesHeaderSnapshot = EMPTY_HEADER_SNAPSHOT

function currentMessagesHeaderSnapshot(): MessagesHeaderSnapshot {
  const { activeTab, unreadCount, readCount } = messagesStore().getSnapshot()
  const hasUnread = unreadCount > 0
  const hasRead = readCount > 0
  if (
    cachedHeaderSnapshot.activeTab !== activeTab ||
    cachedHeaderSnapshot.hasUnread !== hasUnread ||
    cachedHeaderSnapshot.hasRead !== hasRead
  ) {
    cachedHeaderSnapshot = { activeTab, hasUnread, hasRead }
  }
  return cachedHeaderSnapshot
}

/**
 * Narrow selector for the Messages panel slot header button so it only reconciles
 * when the active tab or empty/non-empty read/unread state changes, and sleeps while hidden.
 */
export function useMessagesHeaderState(enabled = true): MessagesHeaderSnapshot & {
  markAllRead: () => void
  clearReadMessages: () => void
} {
  const store = messagesStore()
  const snapshot = useSyncExternalStore(
    enabled ? store.subscribe : noopSubscribe,
    currentMessagesHeaderSnapshot,
    () => EMPTY_HEADER_SNAPSHOT
  )
  return {
    ...snapshot,
    markAllRead: store.markAllRead,
    clearReadMessages: store.clearReadMessages
  }
}

export function useMessages(enabled = true): MessagesSnapshot & {
  setActiveTab: (tab: MessageTab) => void
  markRead: (messageId: string) => void
  markUnread: (messageId: string) => void
  markAllRead: () => void
  clearReadMessages: () => void
  removeMessage: (messageId: string) => void
  restoreMessage: (input: { message: Message; wasRead: boolean; index?: number }) => boolean
  refreshPackageUpdates: () => Promise<void>
  refreshAppUpdate: (options?: { minIntervalMs?: number }) => Promise<void>
} {
  const store = messagesStore()
  const snapshot = useSyncExternalStore(
    enabled ? store.subscribe : noopSubscribe,
    store.getSnapshot,
    store.getSnapshot
  )
  return {
    ...snapshot,
    setActiveTab: store.setActiveTab,
    markRead: store.markRead,
    markUnread: store.markUnread,
    markAllRead: store.markAllRead,
    clearReadMessages: store.clearReadMessages,
    removeMessage: store.removeMessage,
    restoreMessage: store.restoreMessage,
    refreshPackageUpdates: store.refreshPackageUpdates,
    refreshAppUpdate: store.refreshAppUpdate
  }
}
