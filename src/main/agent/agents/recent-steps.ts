import type { BackgroundAgentStepEntry } from '../../../shared/backgroundJobTypes'

const MAX_RECENT_STEPS = 50
const MAX_RECENT_STEP_LABEL_CHARS = 500

function clipStepLabel(value: string): string {
  const trimmed = value.trim()
  return trimmed.length > MAX_RECENT_STEP_LABEL_CHARS
    ? `${trimmed.slice(0, MAX_RECENT_STEP_LABEL_CHARS - 1)}…`
    : trimmed
}

export function appendRecentStep(
  current: readonly BackgroundAgentStepEntry[] | undefined,
  at: string,
  rawLabel: string,
  status: BackgroundAgentStepEntry['status'] = 'running',
  replaceRunning = false
): BackgroundAgentStepEntry[] {
  const label = clipStepLabel(rawLabel)
  if (replaceRunning && current?.length) {
    const last = current.at(-1)
    if (last?.status === 'running' && label) {
      const next = current.map((entry) => ({ ...entry }))
      next[next.length - 1] = { ...last, label, status }
      return next
    }
  }
  const next = (current ?? []).map((entry) =>
    entry.status === 'running' ? { ...entry, status: 'completed' as const } : { ...entry }
  )
  if (!label) return next
  const last = next.at(-1)
  if (last && last.label === label && status === 'running') {
    next[next.length - 1] = { ...last, at, status: 'running' }
    return next
  }
  next.push({ at, label, status })
  return next.length > MAX_RECENT_STEPS ? next.slice(-MAX_RECENT_STEPS) : next
}

export function settleRunningSteps(
  current: readonly BackgroundAgentStepEntry[] | undefined,
  status: 'completed' | 'failed' | 'cancelled'
): BackgroundAgentStepEntry[] | undefined {
  if (!current?.length) return current ? [...current] : undefined
  return current.map((entry) => (entry.status === 'running' ? { ...entry, status } : { ...entry }))
}
