import type { ChatItem } from '../../../types'
import type { AgentEventReducerState } from '../../../lib/agentEventReducer'
import { chatItemsFromSessionMessages } from '../../../lib/chatItems'

/** A cached transcript already owns all its live rows. Only the durable takeover
 * notice needs reconciliation on navigation; ordinary histories must not rebuild
 * the transcript or materialize its segmented compatibility array. */
export function restoreCachedRemoteRunStopNotices(
  cached: AgentEventReducerState,
  persisted: unknown[]
): AgentEventReducerState {
  const hasNotice = persisted.some((raw) => {
    if (!raw || typeof raw !== 'object') return false
    const event = raw as { source?: unknown; type?: unknown }
    return event.source === 'phi' && event.type === 'remote_run_stopped'
  })
  if (!hasNotice) return cached
  const original = cached.messages
  const messages = restoreRemoteRunStopNotices(original, chatItemsFromSessionMessages(persisted))
  return messages === original ? cached : { ...cached, messages }
}

/** Recovery can persist a takeover notice before a foreground run exists to broadcast it. */
export function restoreRemoteRunStopNotices(cached: ChatItem[], persisted: ChatItem[]): ChatItem[] {
  const missing = persisted.filter(
    (item) =>
      item.role === 'warning' &&
      item.noticeKind === 'remote_run_stopped' &&
      !cached.some((existing) => existing.id === item.id)
  )
  if (missing.length === 0) return cached

  const next = [...cached]
  for (const notice of missing) {
    const noticeTime = notice.createdAt ? Date.parse(notice.createdAt) : NaN
    const followingIndex = Number.isFinite(noticeTime)
      ? next.findIndex((item) => {
          const itemTime = item.createdAt ? Date.parse(item.createdAt) : NaN
          return Number.isFinite(itemTime) && itemTime > noticeTime
        })
      : -1
    next.splice(followingIndex < 0 ? next.length : followingIndex, 0, notice)
  }
  return next
}
