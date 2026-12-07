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

export function useSubagentTranscript(
  parentSessionId: string | null,
  childRunKey: string | null
): UseSubagentTranscriptResult {
  const [state, setState] = useState<SubagentTranscriptState>(createEmptySubagentTranscriptState)

  useEffect(() => {
    setState(createEmptySubagentTranscriptState())

    const api = typeof window !== 'undefined' ? window.api : undefined
    if (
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
      setState((prev) => applySubagentTranscriptEvents(prev, [payload.event]))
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
        setState(nextState)
      })
      .catch(() => {
        if (disposed) return
        initialized = true
        bufferedEvents.length = 0
        setState(createEmptySubagentTranscriptState())
      })

    return () => {
      disposed = true
      unsubscribe()
      if (typeof api.closeSubagentTranscript === 'function') {
        void api.closeSubagentTranscript(parentSessionId, childRunKey).catch(() => undefined)
      }
    }
  }, [parentSessionId, childRunKey])

  return {
    hasTranscript: state.hasTranscript,
    messages: agentEventTranscript(state.reducerState),
    activeRun: state.activeRun
  }
}
