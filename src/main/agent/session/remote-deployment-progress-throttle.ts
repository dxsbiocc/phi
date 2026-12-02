import type { RemoteKernelDeploymentProgress } from '../engine/kernel-client/remote'

export const DEFAULT_REMOTE_DEPLOYMENT_PROGRESS_INTERVAL_MS = 250

export interface RemoteDeploymentProgressPayload {
  phase: RemoteKernelDeploymentProgress['phase']
  file?: RemoteKernelDeploymentProgress['file']
  variant?: RemoteKernelDeploymentProgress['variant']
  bytesTransferred?: number
  totalBytes?: number
}

export interface RemoteDeploymentProgressThrottleOptions {
  intervalMs?: number
  now?: () => number
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

interface ThrottleEntry {
  lastEmitted?: RemoteDeploymentProgressPayload
  lastEmittedAtMs?: number
  pending?: RemoteDeploymentProgressPayload
  pendingEmit?: (payload: RemoteDeploymentProgressPayload) => void
  timer?: ReturnType<typeof setTimeout>
}

function normalizeProgress(
  progress: RemoteKernelDeploymentProgress
): RemoteDeploymentProgressPayload {
  return {
    phase: progress.phase,
    ...(progress.file ? { file: progress.file } : {}),
    ...(progress.variant ? { variant: progress.variant } : {}),
    ...(progress.bytesTransferred !== undefined
      ? { bytesTransferred: progress.bytesTransferred }
      : {}),
    ...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {})
  }
}

function sameProgress(
  left: RemoteDeploymentProgressPayload,
  right: RemoteDeploymentProgressPayload
): boolean {
  return (
    left.phase === right.phase &&
    left.file === right.file &&
    left.variant === right.variant &&
    left.bytesTransferred === right.bytesTransferred &&
    left.totalBytes === right.totalBytes
  )
}

function sameUploadingStream(
  left: RemoteDeploymentProgressPayload,
  right: RemoteDeploymentProgressPayload
): boolean {
  return (
    left.phase === 'uploading' &&
    right.phase === 'uploading' &&
    left.file === right.file &&
    left.variant === right.variant
  )
}

function isUploadComplete(payload: RemoteDeploymentProgressPayload): boolean {
  return (
    payload.phase === 'uploading' &&
    payload.bytesTransferred !== undefined &&
    payload.totalBytes !== undefined &&
    payload.totalBytes > 0 &&
    payload.bytesTransferred >= payload.totalBytes
  )
}

/**
 * Coalesces high-frequency remote kernel `uploading` progress updates per active run
 * while immediately forwarding leading updates, phase/file/variant transitions, and
 * upload completion. Keeps O(1) state per run and cancels all timers on flush/clear.
 */
export class RemoteDeploymentProgressThrottle<TKey extends object> {
  private readonly intervalMs: number
  private readonly now: () => number
  private readonly setTimer: (
    callback: () => void,
    delayMs: number
  ) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly entries = new Map<TKey, ThrottleEntry>()

  constructor(options: RemoteDeploymentProgressThrottleOptions = {}) {
    this.intervalMs = options.intervalMs ?? DEFAULT_REMOTE_DEPLOYMENT_PROGRESS_INTERVAL_MS
    this.now = options.now ?? (() => Date.now())
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer))
  }

  get trackedCount(): number {
    return this.entries.size
  }

  get pendingTimerCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) count += 1
    }
    return count
  }

  private entryFor(key: TKey): ThrottleEntry {
    let entry = this.entries.get(key)
    if (!entry) {
      entry = {}
      this.entries.set(key, entry)
    }
    return entry
  }

  private cancelPending(entry: ThrottleEntry): void {
    if (entry.timer !== undefined) {
      this.clearTimer(entry.timer)
      entry.timer = undefined
    }
    entry.pending = undefined
    entry.pendingEmit = undefined
  }

  private emitNow(
    entry: ThrottleEntry,
    payload: RemoteDeploymentProgressPayload,
    emit: (payload: RemoteDeploymentProgressPayload) => void
  ): void {
    emit(payload)
    entry.lastEmitted = payload
    entry.lastEmittedAtMs = this.now()
  }

  private flushEntry(entry: ThrottleEntry): void {
    const pending = entry.pending
    const emit = entry.pendingEmit
    this.cancelPending(entry)
    if (!pending || !emit) return
    if (entry.lastEmitted && sameProgress(entry.lastEmitted, pending)) return
    this.emitNow(entry, pending, emit)
  }

  report(
    key: TKey,
    progress: RemoteKernelDeploymentProgress,
    emit: (payload: RemoteDeploymentProgressPayload) => void
  ): void {
    const payload = normalizeProgress(progress)
    const entry = this.entryFor(key)

    if (entry.pending && sameProgress(entry.pending, payload)) return
    if (entry.lastEmitted && sameProgress(entry.lastEmitted, payload)) {
      this.cancelPending(entry)
      return
    }

    const canThrottle =
      this.intervalMs > 0 &&
      entry.lastEmitted !== undefined &&
      sameUploadingStream(entry.lastEmitted, payload) &&
      !isUploadComplete(payload)

    if (!canThrottle) {
      this.cancelPending(entry)
      this.emitNow(entry, payload, emit)
      return
    }

    const elapsed =
      entry.lastEmittedAtMs === undefined ? this.intervalMs : this.now() - entry.lastEmittedAtMs
    if (elapsed >= this.intervalMs) {
      this.cancelPending(entry)
      this.emitNow(entry, payload, emit)
      return
    }

    entry.pending = payload
    entry.pendingEmit = emit
    if (entry.timer === undefined) {
      const delayMs = Math.max(0, this.intervalMs - elapsed)
      const timer = this.setTimer(() => {
        entry.timer = undefined
        this.flushEntry(entry)
      }, delayMs)
      timer.unref?.()
      entry.timer = timer
    }
  }

  flush(key: TKey): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.flushEntry(entry)
  }

  clear(key: TKey): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.cancelPending(entry)
    this.entries.delete(key)
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      this.cancelPending(entry)
    }
    this.entries.clear()
  }
}
