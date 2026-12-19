import { isRecord } from './common'

const MAX_JOBS_PER_SESSION = 200
const backgroundJobToolCalls = new Map<string, Map<string, string>>()

export function lookupBackgroundJobToolCallId(
  sessionId: string,
  jobId: string
): string | undefined {
  return backgroundJobToolCalls.get(sessionId)?.get(jobId)
}

export function clearSessionBackgroundJobToolCalls(sessionId: string): void {
  backgroundJobToolCalls.delete(sessionId)
}

export function recordBashBackgroundJobToolCall(
  sessionId: string,
  safeToolCallId: string | undefined,
  resolved: unknown
): void {
  if (!safeToolCallId || !isRecord(resolved)) return
  const details = resolved.details
  if (!isRecord(details) || !Array.isArray(details.backgroundJobs)) return
  let sessionJobs = backgroundJobToolCalls.get(sessionId)
  for (const job of details.backgroundJobs) {
    if (!isRecord(job) || typeof job.id !== 'string' || job.id.length === 0) continue
    if (!sessionJobs) {
      sessionJobs = new Map<string, string>()
      backgroundJobToolCalls.set(sessionId, sessionJobs)
    }
    sessionJobs.set(job.id, safeToolCallId)
    if (sessionJobs.size > MAX_JOBS_PER_SESSION) {
      const oldest = sessionJobs.keys().next().value
      if (oldest) sessionJobs.delete(oldest)
    }
  }
}
