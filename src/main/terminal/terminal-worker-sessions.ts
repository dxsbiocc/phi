import { TerminalOutputBuffer } from './terminal-output-buffer'
import type { WorkerRequest } from './terminal-protocol'

const START_TIMEOUT_MS = 10_000

export interface PtyRunResult {
  exitCode?: number
  cancelled: boolean
  timedOut: boolean
}

export interface TerminalWorkerPty {
  startArgv(
    options: Omit<Extract<WorkerRequest, { type: 'create' }>, 'id' | 'type' | 'terminalId'>,
    onChunk: (error: Error | null, chunk: string) => void,
    onStarted: (error: Error | null, pid: number) => void
  ): Promise<PtyRunResult>
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}
type SessionState = 'pending' | 'started' | 'exited' | 'failed'
type TerminalSession = {
  terminalId: string
  pty: TerminalWorkerPty
  output: TerminalOutputBuffer
  pid: number | null
  state: SessionState
  rejectStarted: (error: Error) => void
  retired: boolean
}

export interface TerminalWorkerSessionOptions {
  createPty: () => TerminalWorkerPty
  writeFrame: (frame: unknown) => void
  diagnostic: (message: string) => void
  errorMessage: (error: unknown) => string
  startTimeoutMs?: number
}

/** Owns PTY identities and output buffers independently of the native process entry. */
export function createTerminalWorkerSessions({
  createPty,
  writeFrame,
  diagnostic,
  errorMessage,
  startTimeoutMs = START_TIMEOUT_MS
}: TerminalWorkerSessionOptions): {
  handleRequest: (request: WorkerRequest) => Promise<unknown>
  dispose: () => void
} {
  const sessions = new Map<string, TerminalSession>()

  function emitError(terminalId: string, message: string): void {
    writeFrame({ type: 'error', terminalId, message })
  }

  function startedSession(terminalId: string): TerminalSession {
    const session = sessions.get(terminalId)
    if (!session || session.retired || session.state !== 'started') {
      throw new Error(`Terminal ${terminalId} is not open`)
    }
    return session
  }

  function knownSession(terminalId: string): TerminalSession {
    const session = sessions.get(terminalId)
    if (!session || session.retired) throw new Error(`Terminal ${terminalId} is not available`)
    return session
  }

  function removeSession(session: TerminalSession): void {
    if (sessions.get(session.terminalId) === session) sessions.delete(session.terminalId)
    session.output.dispose()
  }

  function retireSession(session: TerminalSession): void {
    if (session.state === 'pending') {
      session.rejectStarted(new Error('Terminal closed during creation'))
    }
    // Retire the JS output immediately, independently of native exit delivery. If
    // kill throws, retain only the native ownership tombstone for explicit retry.
    session.retired = true
    session.output.dispose()
    if (session.state !== 'exited') {
      session.state = 'failed'
      session.pty.kill()
    }
    removeSession(session)
  }

  function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs
        )
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  function monitorExit(
    session: TerminalSession,
    exitPromise: Promise<PtyRunResult>,
    rejectStarted: (error: Error) => void
  ): void {
    void exitPromise
      .then((result) => {
        if (sessions.get(session.terminalId) !== session) return
        if (session.retired) {
          removeSession(session)
          return
        }
        if (session.state === 'pending') {
          session.state = 'failed'
          rejectStarted(new Error('PTY exited before reporting its process id'))
          removeSession(session)
          return
        }
        session.output.flush()
        if (session.state === 'started') {
          writeFrame({
            type: 'exit',
            terminalId: session.terminalId,
            exitCode: result.exitCode ?? null,
            cancelled: result.cancelled,
            timedOut: result.timedOut
          })
        }
        session.state = 'exited'
      })
      .catch((error: unknown) => {
        if (sessions.get(session.terminalId) !== session) return
        if (session.retired) return
        if (session.state === 'pending') {
          session.state = 'failed'
          rejectStarted(error instanceof Error ? error : new Error(errorMessage(error)))
          return
        }
        if (session.state === 'started') {
          emitError(session.terminalId, errorMessage(error))
        }
        session.state = 'failed'
      })
  }

  async function createTerminal(
    request: Extract<WorkerRequest, { type: 'create' }>
  ): Promise<{ pid: number }> {
    if (sessions.has(request.terminalId)) {
      throw new Error(`Terminal ${request.terminalId} already exists`)
    }

    const pty = createPty()
    const terminalId = request.terminalId
    const output = new TerminalOutputBuffer({
      onData: (record) => writeFrame({ type: 'data', terminalId, ...record }),
      onGap: (gap) => writeFrame({ type: 'gap', terminalId, ...gap })
    })
    const session: TerminalSession = {
      terminalId,
      pty,
      output,
      pid: null,
      state: 'pending',
      rejectStarted: () => undefined,
      retired: false
    }
    sessions.set(terminalId, session)

    let resolveStarted!: (pid: number) => void
    let rejectStarted!: (error: Error) => void
    const started = new Promise<number>((resolve, reject) => {
      resolveStarted = resolve
      rejectStarted = reject
    })
    void started.catch(() => undefined)

    session.rejectStarted = rejectStarted
    try {
      const exitPromise = pty.startArgv(
        {
          application: request.application,
          args: request.args,
          cwd: request.cwd,
          env: request.env,
          cols: request.cols,
          rows: request.rows
        },
        (error, chunk) => {
          if (sessions.get(terminalId) !== session || session.retired) return
          if (error) emitError(terminalId, errorMessage(error))
          if (chunk) output.push(chunk)
        },
        (error, pid) => {
          if (sessions.get(terminalId) !== session || session.state !== 'pending') return
          if (error) {
            session.state = 'failed'
            rejectStarted(error)
            return
          }
          session.pid = pid
          session.state = 'started'
          writeFrame({ type: 'started', terminalId, pid })
          resolveStarted(pid)
        }
      )
      monitorExit(session, exitPromise, rejectStarted)

      const pid = await withTimeout(started, startTimeoutMs, `Terminal ${terminalId} start`)
      if (sessions.get(terminalId) !== session || session.state !== 'started') {
        throw new Error('Terminal closed or failed during creation')
      }
      return { pid }
    } catch (error) {
      if (sessions.get(terminalId) === session) {
        try {
          retireSession(session)
        } catch {
          diagnostic('PTY cleanup failed after a start error')
        }
        emitError(terminalId, errorMessage(error))
      }
      throw error
    }
  }

  async function handleRequest(request: WorkerRequest): Promise<unknown> {
    switch (request.type) {
      case 'create':
        return await createTerminal(request)
      case 'input':
        startedSession(request.terminalId).pty.write(request.data)
        return null
      case 'resize':
        startedSession(request.terminalId).pty.resize(request.cols, request.rows)
        return null
      case 'kill': {
        const session = sessions.get(request.terminalId)
        if (!session) return { killed: false }
        retireSession(session)
        return { killed: true }
      }
      case 'credit':
        knownSession(request.terminalId).output.addCredit(request.bytes)
        return null
      case 'setCredit':
        knownSession(request.terminalId).output.setCredit(request.bytes)
        return null
      case 'replay':
        return knownSession(request.terminalId).output.replay(request.fromSeq)
      case 'ping':
        return { pong: true }
    }
  }

  function dispose(): void {
    for (const session of sessions.values()) {
      if (session.state === 'pending') session.rejectStarted(new Error('Terminal worker stopped'))
      session.output.dispose()
    }
    sessions.clear()
  }

  return { handleRequest, dispose }
}
