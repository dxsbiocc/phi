import { formatUserFacingError } from '../../../lib/userFacingError'
import { jobsCopy } from './jobsCopy'
import type {
  OlderKernelProbeRequest,
  OlderKernelProbeResult,
  OlderKernelWaitJob
} from '../../../../../shared/olderKernelWaitJobTypes'
import type { BackgroundJobsStore } from './backgroundJobsStore'
import { getSharedBackgroundJobsStore } from '../hooks/useBackgroundJobsData'

const DEFAULT_FIRST_POLL_MS = 1_500
const DEFAULT_POLL_INTERVAL_MS = 5_000
const MAX_CONSECUTIVE_ERRORS = 6

type ProbeFn = (request: OlderKernelProbeRequest) => Promise<OlderKernelProbeResult>

interface ActiveWaitEntry {
  controller: AbortController
  token: number
  job: OlderKernelWaitJob
  store: BackgroundJobsStore
}

const activeWaits = new Map<string, ActiveWaitEntry>()
let waitTokenSequence = 0

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = (): void => {
      globalThis.clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface StartOlderKernelWaitParams {
  sessionId: string
  sessionPath?: string | null
  sessionTitle?: string
  holderPid: number
  holderStartedAt: string
  otherLockedSessions: number
  kernelSessionId?: string
  onReleased: () => Promise<void> | void
  store?: BackgroundJobsStore
  probe?: ProbeFn
  firstPollDelayMs?: number
  pollIntervalMs?: number
}

export function isOlderKernelWaitActive(sessionId: string): boolean {
  return activeWaits.has(sessionId)
}

export function cancelOlderKernelWaitJob(sessionId: string): boolean {
  const entry = activeWaits.get(sessionId)
  if (!entry) return false
  activeWaits.delete(sessionId)
  entry.controller.abort()
  const finishedAt = new Date().toISOString()
  entry.job = {
    ...entry.job,
    state: 'cancelled',
    finishedAt
  }
  entry.store.upsertOlderKernelWaitJob(entry.job)
  return true
}

function defaultProbe(req: OlderKernelProbeRequest): Promise<OlderKernelProbeResult> {
  if (typeof window === 'undefined' || typeof window.api?.probeOlderKernelLock !== 'function') {
    return Promise.reject(new Error('probeOlderKernelLock IPC unavailable'))
  }
  return window.api.probeOlderKernelLock(req)
}

async function runResumeAfterRelease(
  onReleased: () => Promise<void> | void,
  signal: AbortSignal,
  updateJob: (patch: Partial<OlderKernelWaitJob>) => OlderKernelWaitJob,
  fallback: OlderKernelWaitJob
): Promise<OlderKernelWaitJob> {
  try {
    await onReleased()
    if (signal.aborted) return fallback
    return updateJob({ state: 'succeeded', finishedAt: new Date().toISOString() })
  } catch (err) {
    if (signal.aborted) return fallback
    return updateJob({
      state: 'failed',
      finishedAt: new Date().toISOString(),
      error: formatUserFacingError(err, jobsCopy.olderKernelAutoResumeFailed)
    })
  }
}

async function probeOnce(
  probe: ProbeFn,
  params: StartOlderKernelWaitParams
): Promise<{ result?: OlderKernelProbeResult; error?: unknown }> {
  try {
    const result = await probe({
      phiSessionId: params.sessionId,
      expectedPid: params.holderPid,
      expectedStartedAt: params.holderStartedAt,
      kernelSessionId: params.kernelSessionId
    })
    return { result }
  } catch (error) {
    return { error }
  }
}

function handleProbeFailure(
  consecutiveErrors: number,
  pollCount: number,
  now: string,
  error: unknown,
  updateJob: (patch: Partial<OlderKernelWaitJob>) => OlderKernelWaitJob
): OlderKernelWaitJob | undefined {
  if (consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
    updateJob({ pollCount, lastPolledAt: now })
    return undefined
  }
  return updateJob({
    state: 'failed',
    lastPolledAt: now,
    finishedAt: now,
    error: formatUserFacingError(error, jobsCopy.olderKernelPollFailed)
  })
}

async function pollOlderKernelUntilReleased(
  entry: ActiveWaitEntry,
  params: StartOlderKernelWaitParams,
  probe: ProbeFn,
  updateJob: (patch: Partial<OlderKernelWaitJob>) => OlderKernelWaitJob
): Promise<OlderKernelWaitJob> {
  const { token } = entry
  try {
    return await runPollLoop(entry, params, probe, updateJob)
  } finally {
    if (activeWaits.get(params.sessionId)?.token === token) {
      activeWaits.delete(params.sessionId)
    }
  }
}

async function runPollLoop(
  entry: ActiveWaitEntry,
  params: StartOlderKernelWaitParams,
  probe: ProbeFn,
  updateJob: (patch: Partial<OlderKernelWaitJob>) => OlderKernelWaitJob
): Promise<OlderKernelWaitJob> {
  const { controller } = entry
  let consecutiveErrors = 0
  let delayMs = params.firstPollDelayMs ?? DEFAULT_FIRST_POLL_MS
  const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  while (!controller.signal.aborted) {
    const waited = await abortableDelay(delayMs, controller.signal)
    if (!waited || controller.signal.aborted) break
    delayMs = pollIntervalMs
    const attempt = await probeOnce(probe, params)
    if (controller.signal.aborted) break
    const now = new Date().toISOString()
    const pollCount = entry.job.pollCount + 1
    if (!attempt.result) {
      consecutiveErrors += 1
      const failedJob = handleProbeFailure(
        consecutiveErrors,
        pollCount,
        now,
        attempt.error,
        updateJob
      )
      if (failedJob) return failedJob
      continue
    }
    consecutiveErrors = 0
    if (attempt.result.status === 'still_busy') {
      const otherLockedSessions =
        typeof attempt.result.otherLockedSessions === 'number'
          ? attempt.result.otherLockedSessions
          : entry.job.otherLockedSessions
      updateJob({ pollCount, lastPolledAt: now, otherLockedSessions })
      continue
    }
    updateJob({ pollCount, lastPolledAt: now, state: 'resuming' })
    return runResumeAfterRelease(params.onReleased, controller.signal, updateJob, entry.job)
  }
  return entry.job
}

/**
 * Starts a background polling task that periodically probes the older kernel's
 * writer lock (nudging it with SIGWINCH via the main-process RPC) and
 * automatically invokes `onReleased` once the lock is released.
 */
export function startOlderKernelWaitJob(
  params: StartOlderKernelWaitParams
): Promise<OlderKernelWaitJob> {
  const store = params.store ?? getSharedBackgroundJobsStore()
  const probe = params.probe ?? defaultProbe
  const prior = activeWaits.get(params.sessionId)
  if (prior) {
    activeWaits.delete(params.sessionId)
    prior.controller.abort()
  }
  waitTokenSequence += 1
  const token = waitTokenSequence
  const controller = new AbortController()
  const entry: ActiveWaitEntry = {
    controller,
    token,
    store,
    job: {
      id: `older-kernel-wait-${token}`,
      sessionId: params.sessionId,
      sessionPath: params.sessionPath ?? null,
      sessionTitle: params.sessionTitle ?? '',
      holderPid: params.holderPid,
      holderStartedAt: params.holderStartedAt,
      otherLockedSessions: params.otherLockedSessions,
      kernelSessionId: params.kernelSessionId,
      state: 'waiting',
      pollCount: 0,
      startedAt: new Date().toISOString()
    }
  }
  activeWaits.set(params.sessionId, entry)
  store.upsertOlderKernelWaitJob(entry.job)
  const updateJob = (patch: Partial<OlderKernelWaitJob>): OlderKernelWaitJob => {
    entry.job = { ...entry.job, ...patch }
    store.upsertOlderKernelWaitJob(entry.job)
    return entry.job
  }
  return pollOlderKernelUntilReleased(entry, params, probe, updateJob)
}
