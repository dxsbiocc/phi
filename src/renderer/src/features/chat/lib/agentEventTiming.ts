import type { AgentEventSummary } from '../../../types'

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

export function createdAtField(createdAt?: string): { createdAt: string } | Record<string, never> {
  return typeof createdAt === 'string' ? { createdAt } : {}
}

export function completedAtField(
  completedAt?: string
): { completedAt: string } | Record<string, never> {
  return typeof completedAt === 'string' ? { completedAt } : {}
}
