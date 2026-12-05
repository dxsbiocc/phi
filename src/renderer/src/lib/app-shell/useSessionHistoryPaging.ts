import { useEffect, useMemo, useState } from 'react'
import { getSessionHasBackgroundActivity } from '../../features/jobs/hooks/useBackgroundJobsData'
import { isSessionAgentEventHistoryComplete, useSessionStore } from '../../stores/sessionStore'
import type { RendererApi } from '../../types'
import { replaceAgentEventMessages, updateAgentEventMessages } from '../agentEventReducer'
import {
  createSessionHistoryPager,
  type HistorySelection,
  type HistoryPagingStatus
} from './sessionHistoryPaging'

export function activeHistorySelection(): HistorySelection {
  const current = useSessionStore.getState()
  return {
    phiSessionId: current.activePhiSessionId,
    path: current.activeSessionPath,
    cwd: current.activeCwd,
    sessionGeneration: current.activeSessionGeneration
  }
}

export function useSessionHistoryPaging(
  api: Pick<RendererApi, 'getSessionHistoryPage' | 'getCurrentSession'>,
  isSending: () => boolean
): ReturnType<typeof createSessionHistoryPager> & {
  status: HistoryPagingStatus | null
  prependRevision: number
} {
  const [status, setStatus] = useState<HistoryPagingStatus | null>(null)
  const [prependRevision, setPrependRevision] = useState(0)
  const pager = useMemo(
    () =>
      createSessionHistoryPager({
        capture: (includeBlockers = true) => {
          const current = useSessionStore.getState()
          return {
            phiSessionId: current.activePhiSessionId,
            path: current.activeSessionPath,
            cwd: current.activeCwd,
            sessionGeneration: current.activeSessionGeneration,
            state: current.agentEventState,
            runtime: current.activeSessionRuntimeState,
            complete: Boolean(
              current.activeAgentEventStateKey &&
              isSessionAgentEventHistoryComplete(current.activeAgentEventStateKey)
            ),
            pageBlocked: current.isSessionChanging,
            blocked:
              current.isSessionChanging ||
              (includeBlockers &&
                (isSending() ||
                  Boolean(current.pendingApproval || current.pendingUserInteraction) ||
                  getSessionHasBackgroundActivity({
                    phiSessionId: current.activePhiSessionId,
                    path: current.activeSessionPath
                  })))
          }
        },
        readPage: (request) => api.getSessionHistoryPage(request),
        readFull: () => api.getCurrentSession(),
        replace: (expected, messages, complete) => {
          const current = useSessionStore.getState()
          if (current.agentEventState !== expected) return null
          const next = replaceAgentEventMessages(expected, messages)
          current.setVisibleAgentEventState((state) => (state === expected ? next : state), {
            historyComplete: complete
          })
          return useSessionStore.getState().agentEventState === next ? next : null
        },
        prepend: (expected, older, complete) => {
          const current = useSessionStore.getState()
          if (current.agentEventState !== expected) return null
          const next = updateAgentEventMessages(expected, (messages) => [...older, ...messages])
          // Keep open text/thinking block IDs, timing state and nextId when a
          // certified older page is prepended during a live response.
          current.setVisibleAgentEventState((state) => (state === expected ? next : state), {
            historyComplete: complete
          })
          return useSessionStore.getState().agentEventState === next ? next : null
        },
        publish: (next, prepended) => {
          setStatus(next)
          if (prepended) setPrependRevision((previous) => previous + 1)
        }
      }),
    [api, isSending]
  )
  useEffect(() => {
    // Only the deliberately retained active page is observed. No new cache for
    // inactive sessions and no full-history work on the ordinary event hot path.
    const unsubscribe = useSessionStore.subscribe(pager.observe)
    return () => {
      unsubscribe()
      pager.clear()
    }
  }, [pager])
  return { ...pager, status, prependRevision }
}
