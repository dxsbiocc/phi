import { useEffect } from 'react'
import { getSessionHasBackgroundActivity } from '../../features/jobs/hooks/useBackgroundJobsData'
import {
  isSessionAgentEventHistoryComplete,
  sessionAgentEventStates,
  subscribeSessionEvents,
  useSessionStore
} from '../../stores/sessionStore'
import type { RendererApi, SessionRuntimeState } from '../../types'
import { sessionRuntimeStateIsBusy } from '../sessionRuntimeState'
import {
  deferIncompleteSessionHistoryRestore,
  type IncompleteSessionHistorySnapshot,
  shouldRestoreCachedSessionHistory
} from './sessionHistoryRestore'

/** Runs only at low-frequency shell selection/settled-work edges, never on tokens.
 * It is the deferred completion path for an incomplete cache retained while live. */
export function useRestoreIncompleteSessionHistory(input: {
  rendererApi: Pick<RendererApi, 'getCurrentSession'>
  phiSessionId: string | null
  path: string | null
  sessionGeneration: number
  runtime: SessionRuntimeState
  blocked: boolean
  isSendingRef: { current: boolean }
  isBusyRef: { current: boolean }
  recover?: (snapshot: IncompleteSessionHistorySnapshot) => Promise<boolean> | undefined
}): void {
  const {
    rendererApi,
    phiSessionId,
    path,
    sessionGeneration,
    runtime,
    blocked,
    isSendingRef,
    isBusyRef,
    recover
  } = input
  useEffect(() => {
    if (blocked || sessionRuntimeStateIsBusy(runtime) || (!phiSessionId && !path)) return
    const key = useSessionStore.getState().activeAgentEventStateKey
    if (!key || isSessionAgentEventHistoryComplete(key)) return
    const capture = (): IncompleteSessionHistorySnapshot | null => {
      if (isSendingRef.current || isBusyRef.current) return null
      const current = useSessionStore.getState()
      if (
        current.activeAgentEventStateKey !== key ||
        current.activePhiSessionId !== phiSessionId ||
        current.activeSessionPath !== path ||
        current.activeSessionGeneration !== sessionGeneration ||
        current.activeSessionRuntimeState !== runtime ||
        current.isSessionChanging ||
        current.pendingApproval ||
        current.pendingUserInteraction ||
        isSessionAgentEventHistoryComplete(key) ||
        sessionAgentEventStates.get(key) !== current.agentEventState ||
        getSessionHasBackgroundActivity({ phiSessionId, path }) ||
        shouldRestoreCachedSessionHistory(current.agentEventState, {
          historyComplete: false,
          persistedRuntime: runtime,
          pendingInteraction: false
        })
      ) {
        return null
      }
      return {
        phiSessionId,
        path,
        cwd: current.activeCwd,
        sessionGeneration,
        state: current.agentEventState,
        runtime
      }
    }
    return deferIncompleteSessionHistoryRestore({
      isComplete: () => isSessionAgentEventHistoryComplete(key),
      subscribe: (listener) => subscribeSessionEvents(key, listener),
      capture,
      recover,
      read: () => rendererApi.getCurrentSession(),
      replace: (messages) => useSessionStore.getState().replaceMessages(messages)
    })
  }, [
    blocked,
    isBusyRef,
    isSendingRef,
    path,
    phiSessionId,
    rendererApi,
    recover,
    runtime,
    sessionGeneration
  ])
}
