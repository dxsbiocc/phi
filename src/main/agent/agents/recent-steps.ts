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

export function recordProgressStep(
  current: readonly BackgroundAgentStepEntry[] | undefined,
  now: number,
  line: string
): BackgroundAgentStepEntry[] {
  return appendRecentStep(current, new Date(now).toISOString(), line, 'running')
}

export function applyToolStepToRecentSteps(
  current: readonly BackgroundAgentStepEntry[] | undefined,
  input: {
    now: number
    status: 'running' | 'done' | 'error'
    toolName: string
    stepLabel?: string
    isSameStep: boolean
  }
): BackgroundAgentStepEntry[] | undefined {
  const at = new Date(input.now).toISOString()
  let next: BackgroundAgentStepEntry[] | undefined
  if (input.status === 'running' && input.stepLabel !== undefined) {
    next = appendRecentStep(current, at, input.stepLabel, 'running', input.isSameStep)
  } else if (input.status === 'running' && !input.isSameStep) {
    next = appendRecentStep(current, at, input.toolName)
  }
  if (input.status !== 'running') {
    const settled = settleRunningSteps(
      next ?? current,
      input.status === 'error' ? 'failed' : 'completed'
    )
    if (settled) next = settled
  }
  return next
}

export function computeToolStepUpdate(input: {
  recentSteps: readonly BackgroundAgentStepEntry[] | undefined
  currentStepId: string | undefined
  currentStepStartedAt: number | undefined
  rawStep: { id: string; toolName: string; status: 'running' | 'done' | 'error' }
  stepLabel?: string
  now: number
}): {
  changes: {
    lastStep?: string
    recentSteps?: BackgroundAgentStepEntry[]
    currentStepStartedAt?: number
  }
  currentStepId: string | undefined
} {
  const isSameStep = input.currentStepId === input.rawStep.id
  const recentSteps = applyToolStepToRecentSteps(input.recentSteps, {
    now: input.now,
    status: input.rawStep.status,
    toolName: input.rawStep.toolName,
    stepLabel: input.stepLabel,
    isSameStep
  })
  const changes: {
    lastStep?: string
    recentSteps?: BackgroundAgentStepEntry[]
    currentStepStartedAt?: number
  } = {}
  if (input.stepLabel !== undefined) changes.lastStep = input.stepLabel
  if (recentSteps) changes.recentSteps = recentSteps
  let currentStepId = input.currentStepId
  if (input.rawStep.status === 'running') {
    if (!isSameStep || input.currentStepStartedAt === undefined) {
      currentStepId = input.rawStep.id
      changes.currentStepStartedAt = input.now
    }
  } else if (isSameStep) {
    currentStepId = undefined
    changes.currentStepStartedAt = undefined
  }
  return { changes, currentStepId }
}

export function settleStepsForRunState(
  current: readonly BackgroundAgentStepEntry[] | undefined,
  state: string
): BackgroundAgentStepEntry[] | undefined {
  const status = state === 'error' ? 'failed' : state === 'cancelled' ? 'cancelled' : 'completed'
  return settleRunningSteps(current, status)
}
