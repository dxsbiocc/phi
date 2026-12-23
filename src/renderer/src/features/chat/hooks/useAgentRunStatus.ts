import { useCallback, useMemo } from 'react'
import type { AgentExecutionItem } from '../../../types'
import { agentRunControlTarget } from '../../../lib/agentExecutionControl'
import { agentRunLostKey, formatAgentDuration } from '../../../lib/agentRunsOverview'
import { useWallClockNow } from '../../../lib/wallClockTicker'
import { useLostAgentRunsStore } from '../../../stores/lostAgentRunsStore'

export function useAgentRunElapsed(item: AgentExecutionItem, isRunning: boolean): string {
  const nowMs = useWallClockNow(isRunning)
  const startMs = useMemo(() => Date.parse(item.createdAt ?? ''), [item.createdAt])
  const completedMs = useMemo(() => Date.parse(item.completedAt ?? ''), [item.completedAt])
  if (!isRunning && typeof item.durationMs === 'number') {
    return formatAgentDuration(Math.max(0, item.durationMs))
  }
  const endMs = isRunning ? nowMs : completedMs
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0
  return formatAgentDuration(durationMs)
}

/**
 * Pure run status & control target without subscribing to the 1Hz wall-clock
 * ticker. Consumers that display a live elapsed duration should render a small
 * leaf component backed by `useAgentRunElapsed` so parent views (like
 * `SubagentSessionView` / `ChatView`) do not re-render every second.
 */
export function useAgentRunState(
  item: AgentExecutionItem,
  options?: { settled?: boolean }
): {
  lost: boolean
  isRunning: boolean
  controlTarget: ReturnType<typeof agentRunControlTarget>
  markLost: () => void
} {
  const lostKey =
    item.agentRunId && item.agentSessionId
      ? agentRunLostKey({ agentRunId: item.agentRunId, agentSessionId: item.agentSessionId })
      : null
  const storeLost = useLostAgentRunsStore((state) => lostKey !== null && state.lost.has(lostKey))
  const markLostInStore = useLostAgentRunsStore((state) => state.markLost)
  const settledForeground = options?.settled === true && !item.background
  const lost = storeLost || (item.status === 'running' && settledForeground)
  const isRunning = item.status === 'running' && !lost
  const markLost = useCallback(() => {
    if (lostKey) markLostInStore(lostKey)
  }, [lostKey, markLostInStore])
  const controlTarget = useMemo(() => agentRunControlTarget(item, { lost }), [item, lost])

  return {
    lost,
    isRunning,
    controlTarget,
    markLost
  }
}

export function useAgentRunStatus(
  item: AgentExecutionItem,
  options?: { settled?: boolean }
): {
  lost: boolean
  isRunning: boolean
  elapsed: string
  controlTarget: ReturnType<typeof agentRunControlTarget>
  markLost: () => void
} {
  const state = useAgentRunState(item, options)
  const elapsed = useAgentRunElapsed(item, state.isRunning)
  return { ...state, elapsed }
}
