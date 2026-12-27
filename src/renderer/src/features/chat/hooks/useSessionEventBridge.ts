import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'

import { useSessionStore } from '../../../stores/sessionStore'
import type { AgentEventSummary } from '../../../types'
import { createAgentEventBatcher, type AgentEventBatcher } from '../lib/agentEventBatcher'
import {
  handleAgentEvent,
  handleAgentEventBatch,
  handleAgentUserInteractionCancelled,
  handleAgentUserInteractionRequest,
  handleAuthInteraction,
  handleSessionChanged,
  handleToolApprovalCancelled,
  handleToolApprovalRequest,
  type SessionEventBridgeDeps,
  type SessionEventStore
} from '../lib/sessionEventBridge'

function flushBefore<Args extends unknown[]>(
  batcher: AgentEventBatcher,
  handler: (...args: Args) => void
): (...args: Args) => void {
  return (...args: Args) => {
    batcher.flush()
    handler(...args)
  }
}

function registerSessionEventSubscriptions(
  bridge: SessionEventBridgeDeps,
  batcher: AgentEventBatcher
): Array<() => void> {
  const { rendererApi } = bridge
  return [
    rendererApi.onAgentEvent((event: AgentEventSummary) => batcher.push(event)),
    rendererApi.onAuthInteraction(
      flushBefore(batcher, (event) => handleAuthInteraction(bridge, event))
    ),
    rendererApi.onToolApprovalRequest(
      flushBefore(batcher, (event) => handleToolApprovalRequest(bridge, event))
    ),
    rendererApi.onToolApprovalCancelled(
      flushBefore(batcher, (requestId) => handleToolApprovalCancelled(bridge, requestId))
    ),
    rendererApi.onAgentUserInteractionRequest(
      flushBefore(batcher, (event) => handleAgentUserInteractionRequest(bridge, event))
    ),
    rendererApi.onAgentUserInteractionCancelled(
      flushBefore(batcher, (requestId) => handleAgentUserInteractionCancelled(bridge, requestId))
    ),
    rendererApi.onAnalysisNotebookDraftChanged((change) =>
      bridge.handleNotebookDraftChanged(change)
    ),
    rendererApi.onAnalysisNotebookFileChanged((change) =>
      bridge.handleNotebookFileChangedEvent(change)
    ),
    rendererApi.onSessionChanged(
      flushBefore(batcher, (session) => handleSessionChanged(bridge, session))
    )
  ]
}

/**
 * Wires every main-process session subscription to its handler once per window mount.
 *
 * Mutable shell callbacks are read through a layout-synced ref so switching file tabs,
 * projects, or notebooks never tears down IPC channels, drops pending debounced sidebar
 * refreshes, or re-triggers `showPendingRequests()`.
 */
export function useSessionEventBridge(deps: Omit<SessionEventBridgeDeps, 'store'>): void {
  const depsRef = useRef(deps)
  useLayoutEffect(() => {
    depsRef.current = deps
  })

  const store = useMemo<SessionEventStore>(
    () => ({
      getState: () => useSessionStore.getState(),
      setState: (partial) => useSessionStore.setState(partial)
    }),
    []
  )

  useEffect(() => {
    const bridge: SessionEventBridgeDeps = {
      store,
      rendererApi: deps.rendererApi,
      get isSendingRef() {
        return depsRef.current.isSendingRef
      },
      get projectsRef() {
        return depsRef.current.projectsRef
      },
      refreshProjects: () => depsRef.current.refreshProjects(),
      enqueueTrustedOverlay: (request) => depsRef.current.enqueueTrustedOverlay(request),
      cancelTrustedOverlay: (kind, key) => depsRef.current.cancelTrustedOverlay(kind, key),
      handleAuthInteractionEvent: (event) => depsRef.current.handleAuthInteractionEvent(event),
      showSettings: () => depsRef.current.showSettings(),
      handleNotebookDraftChanged: (change) => depsRef.current.handleNotebookDraftChanged(change),
      handleNotebookFileChangedEvent: (change) =>
        depsRef.current.handleNotebookFileChangedEvent(change),
      resetJupyterRuntimeForCwdChange: () => depsRef.current.resetJupyterRuntimeForCwdChange()
    }
    const batcher = createAgentEventBatcher({
      onFlushBatch: (events) => handleAgentEventBatch(bridge, events),
      onImmediateEvent: (event) => handleAgentEvent(bridge, event)
    })
    const unsubscribes = registerSessionEventSubscriptions(bridge, batcher)
    // Approvals and questions asked while no window was listening, e.g. after closing the window.
    void deps.rendererApi.showPendingRequests?.().catch(() => undefined)
    return () => {
      batcher.flush()
      for (const unsubscribe of unsubscribes) unsubscribe()
      store.getState().cancelScheduledSessionRefresh()
    }
  }, [deps.rendererApi, store])
}
