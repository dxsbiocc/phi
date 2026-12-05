import { isRecord } from '../../../shared/guards'
import { PLAN_MAX_RETRY_GUIDANCE_BYTES } from '../../../shared/planRunTypes'
import { truncateUtf8 } from './model/utf8-truncate'

type SessionTimelineEvent = Readonly<Record<string, unknown>>

function matchesPausedStep(event: SessionTimelineEvent, runId: string, stepId: string): boolean {
  if (event.type !== 'run_started' || !Array.isArray(event.researchPauses)) return false
  return event.researchPauses.some(
    (entry) => isRecord(entry) && entry.runId === runId && entry.stepId === stepId
  )
}

function isFinishedForRun(event: SessionTimelineEvent, runId: string): boolean {
  if (event.type !== 'plan_run_finished') return false
  if (event.runId === runId) return true
  return isRecord(event.state) && event.state.id === runId
}

function findLatestPauseIndex(
  events: readonly SessionTimelineEvent[],
  runId: string,
  stepId: string
): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (matchesPausedStep(events[index], runId, stepId)) return index
  }
  return -1
}

function trimmedContent(event: SessionTimelineEvent): string | undefined {
  if (typeof event.content !== 'string') return undefined
  const text = event.content.trim()
  return text || undefined
}

/**
 * Extracts the main agent's failure diagnosis and any user follow-up written in the parent
 * session after a plan paused on `(runId, stepId)`, so a manual Retry passes that resolution
 * context into the next step attempt instead of re-running blind.
 */
export function extractRetryGuidanceFromEvents(
  events: readonly SessionTimelineEvent[],
  runId: string,
  stepId: string
): string | undefined {
  const pauseIndex = findLatestPauseIndex(events, runId, stepId)
  if (pauseIndex === -1) return undefined

  const assistantParts: string[] = []
  const userParts: string[] = []
  for (const event of events.slice(pauseIndex + 1)) {
    if (isFinishedForRun(event, runId)) break
    const text = trimmedContent(event)
    if (!text) continue
    if (event.type === 'assistant_message_finalized') assistantParts.push(text)
    else if (event.type === 'user_message') userParts.push(text)
  }

  const sections: string[] = []
  if (assistantParts.length > 0) {
    const joined = assistantParts.join('\n\n')
    sections.push(userParts.length > 0 ? `Main agent diagnosis:\n${joined}` : joined)
  }
  if (userParts.length > 0) sections.push(`User follow-up:\n${userParts.join('\n\n')}`)
  const combined = sections.join('\n\n').trim()
  return combined ? truncateUtf8(combined, PLAN_MAX_RETRY_GUIDANCE_BYTES) : undefined
}
