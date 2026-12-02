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
  readMessageReadIds,
  unreadMessageCount,
  writeMessageReadIds
} from '../lib/messageReadState'
import { appUpdateMessageId, messageIdsForContent } from '../lib/messages'

/** A few seconds after startup, once the window and preload bridge are ready. */
const APP_UPDATE_CHECK_DELAY_MS = 3000
/** Periodic background check for long-running sessions (respects GitHub API limits). */
const APP_UPDATE_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000
/** Minimum interval between automatic panel-open refreshes. */
export const APP_UPDATE_MIN_REFRESH_MS = 5 * 60 * 1000

type MessagesSnapshot = {
  packageUpdates: readonly PackageUpdateView[]
  appUpdate: AppUpdateCheck | null
  readIds: ReadonlySet<string>
  loaded: boolean
}

const EMPTY_SNAPSHOT: MessagesSnapshot = {
  packageUpdates: [],
  appUpdate: null,
  readIds: new Set(),
  loaded: false
}

export class MessagesStore {
  private state: MessagesSnapshot = {
    ...EMPTY_SNAPSHOT,
    readIds: readMessageReadIds()
  }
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

  /**
   * A message becomes read only when the user opens it. The stored ids are
   * pruned to the messages that still exist on every write.
   */
  markRead = (messageId: string): void => {
    const messageIds = messageIdsForContent(this.state.packageUpdates, this.state.appUpdate)
    const readIds = markMessageRead(this.state.readIds, messageIds, messageId)
    this.state = { ...this.state, readIds }
    writeMessageReadIds(readIds)
    this.emit()
  }

  readonly applyAppUpdateCheck = (
    result: AppUpdateCheck,
    options?: AppUpdateCheckNoticeOptions
  ): void => {
    this.lastAppCheckAt = Date.now()
    if (result.status === 'available' && result.latestVersion) {
      let readIds = this.state.readIds
      if (options?.userInitiated) {
        const messageIds = messageIdsForContent(this.state.packageUpdates, result)
        readIds = markMessageRead(readIds, messageIds, appUpdateMessageId(result.latestVersion))
        writeMessageReadIds(readIds)
      }
      this.state = { ...this.state, appUpdate: result, readIds }
      this.emit()
      return
    }
    if (result.status === 'up-to-date' && this.state.appUpdate !== null) {
      this.state = { ...this.state, appUpdate: null }
      this.emit()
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
    this.state = { ...this.state, packageUpdates, loaded: true }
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

/** The toolbar subscribes only to the count, not to every message list change. */
export function useUnreadMessageCount(): number {
  const store = messagesStore()
  return useSyncExternalStore(
    store.subscribe,
    () => {
      const snapshot = store.getSnapshot()
      return unreadMessageCount(
        messageIdsForContent(snapshot.packageUpdates, snapshot.appUpdate),
        snapshot.readIds
      )
    },
    () => 0
  )
}

export function useMessages(): MessagesSnapshot & {
  markRead: (messageId: string) => void
  refreshPackageUpdates: () => Promise<void>
  refreshAppUpdate: (options?: { minIntervalMs?: number }) => Promise<void>
} {
  const store = messagesStore()
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return {
    ...snapshot,
    markRead: store.markRead,
    refreshPackageUpdates: store.refreshPackageUpdates,
    refreshAppUpdate: store.refreshAppUpdate
  }
}
