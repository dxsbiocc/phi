import type { Readable } from 'node:stream'

import type {
  RemoteExecResult,
  RemoteSshSession,
  RemoteStdioProcess
} from '../wrappers/remote-ssh-session'
import type { CommandResult } from '../workspace-host/types'
import type { RemoteRuntimeInputExec, RemoteRuntimeInputOptions } from './types'

interface CapturedStream {
  chunks: Buffer[]
  size: number
  kept: number
}

interface CaptureState {
  remaining: number
  stdout: CapturedStream
  stderr: CapturedStream
}

const IDLE_SESSION_CLOSE_MS = 60_000

class BeforeExecDeniedError {
  constructor(readonly cause: unknown) {}
}

async function tryDispatchOnce(
  session: RemoteSshSession,
  dropSession: (target: RemoteSshSession | null) => Promise<void>,
  script: string,
  options: RemoteRuntimeInputOptions,
  canRetryStdio: boolean
): Promise<CommandResult | 'retry'> {
  if (session.openStdio) {
    try {
      return await runStdio(session, script, options)
    } catch (error) {
      if (error instanceof BeforeExecDeniedError) throw error.cause
      if (options.signal?.aborted) throw error
      await dropSession(session)
      if (!canRetryStdio) throw error
      return 'retry'
    }
  }
  if (session.execWithInput) {
    try {
      const result = await runLegacyInput(session, script, options)
      if (result.terminationReason) await dropSession(session)
      return result
    } catch (error) {
      if (error instanceof BeforeExecDeniedError) throw error.cause
      if (options.signal?.aborted) throw error
      await dropSession(session)
      throw error
    }
  }
  await dropSession(session)
  throw new Error('The current SSH connection does not support secure stdin scripts')
}

async function dispatchOnSession(
  acquireSession: () => Promise<RemoteSshSession>,
  dropSession: (target: RemoteSshSession | null) => Promise<void>,
  runOnSession: <T>(session: RemoteSshSession, fn: () => Promise<T>) => Promise<T>,
  script: string,
  options: RemoteRuntimeInputOptions
): Promise<CommandResult> {
  for (let attempt = 0; ; attempt += 1) {
    const session = await acquireSession()
    options.signal?.throwIfAborted()
    const outcome = await runOnSession(session, () =>
      tryDispatchOnce(session, dropSession, script, options, attempt === 0)
    )
    if (outcome !== 'retry') return outcome
  }
}

function createSessionLifecycleTracker(): {
  closeSessionOnce: (target: RemoteSshSession) => Promise<void>
  closeIfUnused: (target: RemoteSshSession) => Promise<void>
  markPendingClose: (target: RemoteSshSession) => Promise<void>
  drainPendingClose: () => RemoteSshSession[]
  isClosed: (target: RemoteSshSession) => boolean
  useSession: <T>(session: RemoteSshSession, fn: () => Promise<T>) => Promise<T>
} {
  const sessionUsers = new WeakMap<RemoteSshSession, number>()
  const pendingClose = new Set<RemoteSshSession>()
  const closedSessions = new WeakSet<RemoteSshSession>()
  const closeSessionOnce = async (target: RemoteSshSession): Promise<void> => {
    pendingClose.delete(target)
    if (closedSessions.has(target)) return
    closedSessions.add(target)
    await target.close().catch(() => undefined)
  }
  const closeIfUnused = async (target: RemoteSshSession): Promise<void> => {
    if ((sessionUsers.get(target) ?? 0) > 0) return
    await closeSessionOnce(target)
  }
  return {
    closeSessionOnce,
    closeIfUnused,
    markPendingClose: async (target) => {
      pendingClose.add(target)
      await closeIfUnused(target)
    },
    drainPendingClose: () => {
      const deferred = [...pendingClose]
      pendingClose.clear()
      return deferred
    },
    isClosed: (target) => closedSessions.has(target),
    useSession: async (session, fn) => {
      sessionUsers.set(session, (sessionUsers.get(session) ?? 0) + 1)
      try {
        return await fn()
      } finally {
        const remaining = Math.max(0, (sessionUsers.get(session) ?? 1) - 1)
        sessionUsers.set(session, remaining)
        if (remaining === 0 && pendingClose.has(session)) await closeIfUnused(session)
      }
    }
  }
}

export function createRemoteRuntimeInputExec(
  connect: () => Promise<RemoteSshSession>
): RemoteRuntimeInputExec {
  let activeSession: RemoteSshSession | null = null
  let connecting: Promise<RemoteSshSession> | null = null
  let inFlight = 0
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let closed = false
  const { closeSessionOnce, markPendingClose, drainPendingClose, isClosed, useSession } =
    createSessionLifecycleTracker()

  const clearIdleTimer = (): void => {
    if (!idleTimer) return
    clearTimeout(idleTimer)
    idleTimer = null
  }

  const dropSession = async (target: RemoteSshSession | null): Promise<void> => {
    if (!target || isClosed(target)) return
    if (activeSession === target) activeSession = null
    await markPendingClose(target)
  }

  const scheduleIdleClose = (): void => {
    clearIdleTimer()
    if (closed || inFlight > 0 || !activeSession) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (inFlight === 0 && activeSession) void dropSession(activeSession)
    }, IDLE_SESSION_CLOSE_MS)
    idleTimer.unref?.()
  }

  const acquireSession = async (): Promise<RemoteSshSession> => {
    if (closed) throw new Error('Remote runtime input executor has been closed')
    clearIdleTimer()
    if (activeSession) return activeSession
    if (!connecting) {
      connecting = connect()
        .then(async (session) => {
          if (closed) {
            await closeSessionOnce(session)
            throw new Error('Remote runtime input executor has been closed')
          }
          activeSession = session
          return session
        })
        .finally(() => {
          connecting = null
        })
    }
    return connecting
  }

  const execWithInput: RemoteRuntimeInputExec = async (script, options) => {
    options.signal?.throwIfAborted()
    inFlight += 1
    clearIdleTimer()
    try {
      return await dispatchOnSession(acquireSession, dropSession, useSession, script, options)
    } finally {
      inFlight -= 1
      scheduleIdleClose()
    }
  }

  execWithInput.close = async () => {
    closed = true
    clearIdleTimer()
    const pending = connecting
    const current = activeSession
    activeSession = null
    const deferred = drainPendingClose()
    const sessionsToClose = new Set<RemoteSshSession>(deferred)
    if (current) sessionsToClose.add(current)
    await Promise.all([
      ...[...sessionsToClose].map((session) => closeSessionOnce(session)),
      pending
        ? pending.then((session) => closeSessionOnce(session)).catch(() => undefined)
        : Promise.resolve()
    ])
  }

  return execWithInput
}

async function runLegacyInput(
  session: RemoteSshSession,
  script: string,
  options: RemoteRuntimeInputOptions
): Promise<CommandResult> {
  const callController = new AbortController()
  let reason: CommandResult['terminationReason']
  let settleTerminated: ((result: CommandResult) => void) | null = null
  const terminated = new Promise<CommandResult>((resolve) => {
    settleTerminated = resolve
  })
  const stop = (next: CommandResult['terminationReason']): void => {
    reason ??= next
    callController.abort()
    settleTerminated?.(emptyTermination(next))
  }
  const abort = (): void => stop('cancelled')
  options.signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => stop('timeout'), options.timeoutMs)
  if (options.signal?.aborted) abort()
  try {
    options.signal?.throwIfAborted()
    try {
      options.beforeExec?.()
    } catch (error) {
      throw new BeforeExecDeniedError(error)
    }
    const execPromise = session.execWithInput!('sh -s', script, {
      signal: callController.signal,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes
    })
    // Prevent unhandled rejections if the caller already returned on timeout/cancellation.
    void execPromise.catch(() => undefined)
    const result = await Promise.race([
      execPromise.then((res) => bounded(res, options)),
      terminated
    ])
    return { ...result, ...(reason ? { terminationReason: reason } : {}) }
  } catch (error) {
    if (error instanceof BeforeExecDeniedError) throw error
    if (!reason) throw error
    return emptyTermination(reason)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
}

async function runStdio(
  session: RemoteSshSession,
  script: string,
  options: RemoteRuntimeInputOptions
): Promise<CommandResult> {
  const process = await session.openStdio!('sh -s')
  try {
    options.signal?.throwIfAborted()
    try {
      options.beforeExec?.()
    } catch (error) {
      throw new BeforeExecDeniedError(error)
    }
  } catch (error) {
    await process.close().catch(() => undefined)
    throw error
  }
  const capture = captureOutput(process, options.maxOutputBytes)
  let reason: CommandResult['terminationReason']
  const stop = (next: CommandResult['terminationReason']): void => {
    reason ??= next
    void process.close()
  }
  const abort = (): void => stop('cancelled')
  options.signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => stop('timeout'), options.timeoutMs)
  process.stdin.on('error', () => undefined)
  process.stdin.end(script)
  try {
    const closed = await process.closed
    return capturedResult(closed, capture, reason)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
}

function captureOutput(process: RemoteStdioProcess, limit: number): CaptureState {
  const state: CaptureState = {
    remaining: limit,
    stdout: { chunks: [], size: 0, kept: 0 },
    stderr: { chunks: [], size: 0, kept: 0 }
  }
  watch(process.stdout, state.stdout, state)
  watch(process.stderr, state.stderr, state)
  return state
}

function watch(stream: Readable, target: CapturedStream, state: CaptureState): void {
  stream.on('data', (value: Buffer | string) => {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    target.size += chunk.length
    const kept = chunk.subarray(0, Math.max(0, state.remaining))
    if (kept.length > 0) target.chunks.push(Buffer.from(kept))
    target.kept += kept.length
    state.remaining -= kept.length
  })
}

function capturedResult(
  closed: { code: number | null; signal: string | null },
  capture: CaptureState,
  terminationReason?: CommandResult['terminationReason']
): CommandResult {
  return {
    ...closed,
    stdout: Buffer.concat(capture.stdout.chunks).toString('utf8'),
    stderr: Buffer.concat(capture.stderr.chunks).toString('utf8'),
    truncated:
      capture.stdout.kept < capture.stdout.size || capture.stderr.kept < capture.stderr.size,
    stdoutTruncated: capture.stdout.kept < capture.stdout.size,
    stderrTruncated: capture.stderr.kept < capture.stderr.size,
    ...(terminationReason ? { terminationReason } : {})
  }
}

function emptyTermination(terminationReason: CommandResult['terminationReason']): CommandResult {
  return {
    stdout: '',
    stderr: '',
    code: null,
    signal: null,
    truncated: false,
    terminationReason
  }
}

function bounded(result: RemoteExecResult, options: RemoteRuntimeInputOptions): CommandResult {
  const stdout = Buffer.from(result.stdout)
  const keptStdout = stdout.subarray(0, options.maxOutputBytes)
  const stderr = Buffer.from(result.stderr)
  const keptStderr = stderr.subarray(0, Math.max(0, options.maxOutputBytes - keptStdout.length))
  return {
    code: result.code,
    signal: result.signal,
    stdout: keptStdout.toString('utf8'),
    stderr: keptStderr.toString('utf8'),
    truncated: keptStdout.length < stdout.length || keptStderr.length < stderr.length,
    stdoutTruncated: keptStdout.length < stdout.length,
    stderrTruncated: keptStderr.length < stderr.length
  }
}
