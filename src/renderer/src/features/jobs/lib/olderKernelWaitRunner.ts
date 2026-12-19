import { errorMessage } from '../../../../../shared/errorCodes'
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

/**
 * Starts a background polling task that periodically probes the older kernel's
 * writer lock (nudging it with SIGWINCH via the main-process RPC) and
 * automatically invokes `onReleased` once the lock is released.
 */
export function startOlderKernelWaitJob(params: StartOlderKernelWaitParams): Promise<OlderKernelWaitJob> {
  const store = params.store ?? getSharedBackgroundJobsStore()
  const probe: ProbeFn =
    params.probe ??
    ((req) => {
      if (typeof window === 'undefined' || typeof window.api?.probeOlderKernelLock !== 'function') {
        return Promise.reject(new Error('probeOlderKernelLock IPC unavailable'))
      }
      return window.api.probeOlderKernelLock(req)
    })

  // Replace any prior wait for the same session cleanly.
  const prior = activeWaits.get(params.sessionId)
  if (prior) {
    activeWaits.delete(params.sessionId)
    prior.controller.abort()
  }

  waitTokenSequence += 1
  const token = waitTokenSequence
  const controller = new AbortController()
  const startedAt = new Date().toISOString()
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
      startedAt
    }
  }
  activeWaits.set(params.sessionId, entry)
  store.upsertOlderKernelWaitJob(entry.job)

  const firstPollDelayMs = params.firstPollDelayMs ?? DEFAULT_FIRST_POLL_MS
  const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS

  const updateJob = (patch: Partial<OlderKernelWaitJob>): OlderKernelWaitJob => {
    entry.job = { ...entry.job, ...patch }
    store.upsertOlderKernelWaitJob(entry.job)
    return entry.job
  }

  return (async (): Promise<OlderKernelWaitJob> => {
    let consecutiveErrors = 0
    try {
      let delayMs = firstPollDelayMs
      while (!controller.signal.aborted) {
        const waited = await abortableDelay(delayMs, controller.signal)
        if (!waited || controller.signal.aborted) break
        delayMs = pollIntervalMs

        let result: OlderKernelProbeResult
        try {
          result = await probe({
            phiSessionId: params.sessionId,
            expectedPid: params.holderPid,
            expectedStartedAt: params.holderStartedAt,
            kernelSessionId: params.kernelSessionId
          })
          consecutiveErrors = 0
        } catch (err) {
          if (controller.signal.aborted) break
          consecutiveErrors += 1
          const lastPolledAt = new Date().toISOString()
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            return updateJob({
              state: 'failed',
              lastPolledAt,
              finishedAt: lastPolledAt,
              error: errorMessage(err) || '轮询旧内核状态失败'
            })
          }
          updateJob({
            pollCount: entry.job.pollCount + 1,
            lastPolledAt
          })
          continue
        }

        if (controller.signal.aborted) break
        const now = new Date().toISOString()
        const pollCount = entry.job.pollCount + 1

        if (result.status === 'still_busy') {
          updateJob({
            pollCount,
            lastPolledAt: now,
            otherLockedSessions:
              typeof result.otherLockedSessions === 'number'
                ? result.otherLockedSessions
                : entry.job.otherLockedSessions
          })
          continue
        }

        // Lock released or holder changed: auto-resume the failed prompt.
        updateJob({
          pollCount,
          lastPolledAt: now,
          state: 'resuming'
        })
        try {
          await params.onReleased()
          if (controller.signal.aborted) break
          return updateJob({
            state: 'succeeded',
            finishedAt: new Date().toISOString()
          })
        } catch (err) {
          if (controller.signal.aborted) break
          return updateJob({
            state: 'failed',
            finishedAt: new Date().toISOString(),
            error: errorMessage(err) || '自动恢复任务失败'
          })
        }
      }
      return entry.job
    } finally {
      if (activeWaits.get(params.sessionId)?.token === token) {
        activeWaits.delete(params.sessionId)
      }
    }
  })()
}
