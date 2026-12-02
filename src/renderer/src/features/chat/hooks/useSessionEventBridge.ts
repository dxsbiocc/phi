import { useEffect, useMemo } from 'react'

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
      flushBefore(batcher, () => handleAgentUserInteractionCancelled(bridge))
    ),
    rendererApi.onAnalysisNotebookDraftChanged(bridge.handleNotebookDraftChanged),
    rendererApi.onAnalysisNotebookFileChanged(bridge.handleNotebookFileChangedEvent),
    rendererApi.onSessionChanged(
      flushBefore(batcher, (session) => handleSessionChanged(bridge, session))
    )
  ]
}

/**
 * Wires every main-process session subscription to its handler.
 *
 * The subscriptions share one lifetime and one cleanup; splitting them into
 * separate effects would only change the order in which they detach. The
 * routing itself lives in `lib/sessionEventBridge` so it can be tested with a
 * fake store instead of a mounted shell.
 */
export function useSessionEventBridge(deps: Omit<SessionEventBridgeDeps, 'store'>): void {
  const {
    rendererApi,
    isSendingRef,
    projectsRef,
    refreshProjects,
    enqueueTrustedOverlay,
    cancelTrustedOverlay,
    handleAuthInteractionEvent,
    showSettings,
    handleNotebookDraftChanged,
    handleNotebookFileChangedEvent,
    resetJupyterRuntimeForCwdChange,
    workspaceSidebarMode
  } = deps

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
      rendererApi,
      isSendingRef,
      projectsRef,
      refreshProjects,
      enqueueTrustedOverlay,
      cancelTrustedOverlay,
      handleAuthInteractionEvent,
      showSettings,
      handleNotebookDraftChanged,
      handleNotebookFileChangedEvent,
      resetJupyterRuntimeForCwdChange,
      workspaceSidebarMode
    }
    const batcher = createAgentEventBatcher({
      onFlushBatch: (events) => handleAgentEventBatch(bridge, events),
      onImmediateEvent: (event) => handleAgentEvent(bridge, event)
    })
    const unsubscribes = registerSessionEventSubscriptions(bridge, batcher)
    // Approvals and questions asked while no window was listening, e.g. after closing the window.
    void rendererApi.showPendingRequests?.().catch(() => undefined)
    return () => {
      batcher.flush()
      for (const unsubscribe of unsubscribes) unsubscribe()
      store.getState().cancelScheduledSessionRefresh()
    }
  }, [
    cancelTrustedOverlay,
    enqueueTrustedOverlay,
    handleAuthInteractionEvent,
    handleNotebookDraftChanged,
    handleNotebookFileChangedEvent,
    isSendingRef,
    showSettings,
    projectsRef,
    refreshProjects,
    rendererApi,
    resetJupyterRuntimeForCwdChange,
    store,
    workspaceSidebarMode
  ])
}
