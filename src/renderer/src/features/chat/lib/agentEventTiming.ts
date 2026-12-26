import type { AgentEventSummary } from '../../../types'
import { completedAtField, createdAtField } from '../../../lib/chatItemFields'

export { completedAtField, createdAtField }

export function eventTimestampMs(event: AgentEventSummary): number {
  if (typeof event.createdAt === 'string') {
    const timestamp = Date.parse(event.createdAt)
    if (Number.isFinite(timestamp)) return timestamp
  }
  return Date.now()
}

export function durationBetween(startedAt?: string, event?: AgentEventSummary): number | undefined {
  if (!startedAt || !event?.createdAt) return undefined
  const start = Date.parse(startedAt)
  const end = eventTimestampMs(event)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, end - start)
}
