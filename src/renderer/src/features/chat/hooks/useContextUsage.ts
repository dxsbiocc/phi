import { useEffect, useState } from 'react'
import type {
  ContextUsageSnapshot,
  CurrentContextUsage
} from '../../../../../shared/contextUsageTypes'
import { getRendererApi } from '../../../lib/rendererApi'
import type { AgentEventSummary } from '../../../types'

export type ContextUsageTarget = {
  sessionPath: string | null
  phiSessionId: string | null
  sessionGeneration: number
}

type UsageState = {
  key: string
  usage: ContextUsageSnapshot | null
  settled: boolean
}

const ACTIVE_CONTEXT_USAGE_POLL_MS = 2_000
const IDLE_CONTEXT_USAGE_POLL_MS = 15_000

const LIVE_REFRESH_EVENT_TYPES = new Set([
  'turn_end',
  'message_end',
  'tool_execution_end',
  'approval_requested',
  'tool_approval_requested',
  'user_interaction_requested',
  'plan_step_updated',
  'agent_run_finished',
  'context_shaken',
  'auto_compaction_end',
  'manual_compaction_end',
  'context_compacted',
  'agent_pause',
  'agent_end'
])

export function shouldRefreshContextUsageForEvent(
  event: AgentEventSummary,
  sessionPath: string | null,
  phiSessionId: string | null,
  sessionGeneration: number
): boolean {
  if (!LIVE_REFRESH_EVENT_TYPES.has(event.type)) {
    return false
  }
  if (
    typeof event.sessionGeneration === 'number' &&
    event.sessionGeneration !== sessionGeneration
  ) {
    return false
  }
  return typeof event.phiSessionId === 'string'
    ? event.phiSessionId === phiSessionId
    : event.sessionPath === sessionPath
}

function settleContextUsageState(
  prev: UsageState | null,
  key: string,
  nextUsage: ContextUsageSnapshot | null
): UsageState {
  const resolvedUsage = nextUsage ?? (prev?.key === key ? prev.usage : null)
  if (
    prev &&
    prev.key === key &&
    prev.settled === true &&
    prev.usage?.tokens === resolvedUsage?.tokens &&
    prev.usage?.contextWindow === resolvedUsage?.contextWindow
  ) {
    return prev
  }
  return { key, usage: resolvedUsage, settled: true }
}

function settleContextUsageErrorState(prev: UsageState | null, key: string): UsageState {
  return prev?.key === key && prev.settled === true
    ? prev
    : { key, usage: prev?.key === key ? prev.usage : null, settled: true }
}

export function useContextUsage(
  target: ContextUsageTarget | undefined,
  modelKey: string | null,
  isGenerating: boolean,
  refreshKey = 0
): { usage: ContextUsageSnapshot | null; loading: boolean } {
  const sessionPath = target?.sessionPath ?? null
  const phiSessionId = target?.phiSessionId ?? null
  const sessionGeneration = target?.sessionGeneration ?? 0
  const key = JSON.stringify([sessionPath, phiSessionId, sessionGeneration])
  const [state, setState] = useState<UsageState | null>(null)
  const available = Boolean(sessionPath)

  useEffect(() => {
    if (!available) return undefined
    let cancelled = false
    let refreshing = false
    let refreshPending = false
    const refresh = async (): Promise<void> => {
      if (refreshing) {
        refreshPending = true
        return
      }
      refreshing = true
      try {
        const api = getRendererApi()
        const result: CurrentContextUsage | null =
          typeof api.getCurrentContextUsage === 'function'
            ? await api.getCurrentContextUsage()
            : null
        if (cancelled) return
        const matches =
          result?.sessionPath === sessionPath &&
          result?.phiSessionId === phiSessionId &&
          result?.sessionGeneration === sessionGeneration
        const nextUsage = matches ? (result?.usage ?? null) : null
        setState((prev) => settleContextUsageState(prev, key, nextUsage))
      } catch {
        if (!cancelled) {
          setState((prev) => settleContextUsageErrorState(prev, key))
        }
      } finally {
        refreshing = false
        if (refreshPending && !cancelled) {
          refreshPending = false
          void refresh()
        }
      }
    }
    void refresh()
    const unsubscribe = getRendererApi().onAgentEvent((event) => {
      if (shouldRefreshContextUsageForEvent(event, sessionPath, phiSessionId, sessionGeneration)) {
        void refresh()
      }
    })
    const timer = window.setInterval(
      () => {
        if (
          !isGenerating &&
          typeof document !== 'undefined' &&
          document.visibilityState === 'hidden'
        ) {
          return
        }
        void refresh()
      },
      isGenerating ? ACTIVE_CONTEXT_USAGE_POLL_MS : IDLE_CONTEXT_USAGE_POLL_MS
    )
    return () => {
      cancelled = true
      window.clearInterval(timer)
      unsubscribe()
    }
  }, [
    available,
    isGenerating,
    key,
    modelKey,
    phiSessionId,
    refreshKey,
    sessionGeneration,
    sessionPath
  ])

  if (!available) return { usage: null, loading: false }
  if (state?.key !== key) return { usage: null, loading: true }
  return { usage: state.usage, loading: !state.settled }
}
