import { useEffect, useState } from 'react'
import { agentEventTranscript } from '../../../lib/agentEventReducer'
import type { ChatTranscriptSource } from '../lib/chatTranscriptSource'
import {
  applySubagentTranscriptEvents,
  createEmptySubagentTranscriptState,
  initializeSubagentTranscriptState,
  type SubagentTranscriptState
} from '../lib/subagentTranscriptReducer'

export type UseSubagentTranscriptResult = {
  hasTranscript: boolean
  messages: ChatTranscriptSource
  activeRun: boolean
}

const EMPTY_TRANSCRIPT_STATE = createEmptySubagentTranscriptState()

export function useSubagentTranscript(
  parentSessionId: string | null,
  childRunKey: string | null
): UseSubagentTranscriptResult {
  const key = parentSessionId && childRunKey ? `${parentSessionId}\u0000${childRunKey}` : null
  const [state, setState] = useState<{ key: string | null; value: SubagentTranscriptState }>(
    () => ({
      key: null,
      value: EMPTY_TRANSCRIPT_STATE
    })
  )

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (
      !key ||
      !parentSessionId ||
      !childRunKey ||
      typeof api?.openSubagentTranscript !== 'function' ||
      typeof api?.onSubagentEvent !== 'function'
    ) {
      return
    }

    let disposed = false
    let initialized = false
    const bufferedEvents: Record<string, unknown>[] = []

    const unsubscribe = api.onSubagentEvent((payload) => {
      if (
        disposed ||
        payload.parentSessionId !== parentSessionId ||
        payload.childRunKey !== childRunKey
      ) {
        return
      }
      if (!initialized) {
        bufferedEvents.push(payload.event)
        return
      }
      setState((prev) => ({
        key,
        value: applySubagentTranscriptEvents(
          prev.key === key ? prev.value : EMPTY_TRANSCRIPT_STATE,
          [payload.event]
        )
      }))
    })

    void api
      .openSubagentTranscript(parentSessionId, childRunKey)
      .then((snapshot) => {
        if (disposed) return
        initialized = true
        let nextState = initializeSubagentTranscriptState(snapshot)
        if (bufferedEvents.length > 0) {
          const pending = bufferedEvents.splice(0, bufferedEvents.length)
          nextState = applySubagentTranscriptEvents(nextState, pending)
        }
        setState({ key, value: nextState })
      })
      .catch(() => {
        if (disposed) return
        initialized = true
        bufferedEvents.length = 0
        setState({ key, value: createEmptySubagentTranscriptState() })
      })

    return () => {
      disposed = true
      unsubscribe()
      if (typeof api.closeSubagentTranscript === 'function') {
        void api.closeSubagentTranscript(parentSessionId, childRunKey).catch(() => undefined)
      }
    }
  }, [key, parentSessionId, childRunKey])

  const active = key && state.key === key ? state.value : EMPTY_TRANSCRIPT_STATE
  return {
    hasTranscript: active.hasTranscript,
    messages: agentEventTranscript(active.reducerState),
    activeRun: active.activeRun
  }
}
