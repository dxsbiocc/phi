import { execFile, fork, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type {
  EnvironmentGetResult,
  EnvironmentSnapshot,
  EnvironmentToolId
} from '../../../shared/environmentTypes'
import { getEnvironmentPath } from './store'

type EnvironmentOperation =
  | { operation: 'get' | 'redetect' | 'dismissSummary' }
  | { operation: 'setToolPath'; toolId: EnvironmentToolId; path: string | null }

export type EnvironmentWorkerRequest = { agentDir: string } & EnvironmentOperation

export type EnvironmentWorkerResponse =
  | { result: EnvironmentGetResult | EnvironmentSnapshot }
  | { error: { name: string; message: string; stack?: string } }

export const ENVIRONMENT_SERVICE_DISPOSED_MESSAGE = 'Environment service is disposed'

export function isEnvironmentServiceDisposedError(error: unknown): boolean {
  return error instanceof Error && error.message === ENVIRONMENT_SERVICE_DISPOSED_MESSAGE
}

function terminateScan(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  if (process.platform !== 'win32') {
    try {
      // Only this scan owns the detached group, including its synchronous tool probes.
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return Promise.reject(error)
    }
    return Promise.resolve()
  }
  const taskkill = join(
    process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
    'System32',
    'taskkill.exe'
  )
  return new Promise((resolve, reject) => {
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
      if (error && child.exitCode === null && child.signalCode === null) reject(error)
      else resolve()
    })
  })
}

export function createBackgroundEnvironment({
  agentDir,
  workerUrl = new URL('./environment-worker.mjs', import.meta.url)
}: {
  agentDir: string
  workerUrl?: URL
}): {
  get: () => Promise<EnvironmentGetResult>
  waitUntilReady: () => Promise<void>
  redetect: () => Promise<EnvironmentSnapshot>
  dismissSummary: () => Promise<EnvironmentSnapshot>
  setToolPath: (id: EnvironmentToolId, path: string | null) => Promise<EnvironmentSnapshot>
  dispose: () => Promise<void>
} {
  let queue = Promise.resolve()
  let pendingCount = 0
  let inFlightGet: Promise<EnvironmentGetResult> | null = null
  let cachedGetResult: { mtimeMs: number; size: number; result: EnvironmentGetResult } | null = null
  let disposed = false
  let disposal: Promise<void> | undefined
  let active:
    { child: ChildProcess; reject: (error: Error) => void; exited: Promise<void> } | undefined

  function run<T>(request: EnvironmentWorkerRequest): Promise<T> {
    return new Promise((resolve, reject) => {
      const child = fork(workerUrl, {
        execPath: process.execPath,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      })
      let response: EnvironmentWorkerResponse | undefined
      let failure: Error | undefined
      let stderr = ''
      let settled = false
      let resolveExit!: () => void
      const exited = new Promise<void>((resolve) => {
        resolveExit = resolve
      })
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        if (active?.child === child) active = undefined
        if (error) reject(error)
        else if (response && 'result' in response) resolve(response.result as T)
        else
          reject(
            new Error(`Environment worker exited without a result${stderr ? `: ${stderr}` : ''}`)
          )
      }
      active = { child, reject: finish, exited }
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString()}`.slice(-4_000)
      })
      child.once('message', (message: EnvironmentWorkerResponse) => {
        response = message
        if ('error' in message) {
          failure = new Error(message.error.message)
          failure.name = message.error.name
          failure.stack = message.error.stack
        }
      })
      child.once('error', (error) => {
        failure = error
        if (!child.pid) {
          resolveExit()
          finish(error)
        }
      })
      child.once('exit', (code, signal) => {
        resolveExit()
        finish(
          failure ??
            (code !== 0
              ? new Error(
                  `Environment worker exited with ${signal ?? `code ${code}`}${stderr ? `: ${stderr}` : ''}`
                )
              : undefined)
        )
      })
      child.send(request, (error) => {
        if (!error || settled) return
        failure = error
        void terminateScan(child).catch((cause) => finish(cause))
      })
    })
  }

  function enqueue<T>(operation: EnvironmentOperation): Promise<T> {
    if (disposed) return Promise.reject(new Error(ENVIRONMENT_SERVICE_DISPOSED_MESSAGE))
    pendingCount += 1
    const result = queue
      .then(() => {
        if (disposed) throw new Error(ENVIRONMENT_SERVICE_DISPOSED_MESSAGE)
        return run<T>({ ...operation, agentDir })
      })
      .finally(() => {
        pendingCount -= 1
      })
    queue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  const get = (): Promise<EnvironmentGetResult> => {
    if (!disposed && pendingCount === 0 && cachedGetResult) {
      try {
        const st = statSync(getEnvironmentPath(agentDir))
        if (st.mtimeMs === cachedGetResult.mtimeMs && st.size === cachedGetResult.size) {
          return Promise.resolve(cachedGetResult.result)
        }
      } catch {
        cachedGetResult = null
      }
    }
    if (inFlightGet) return inFlightGet
    const task = enqueue<EnvironmentGetResult>({ operation: 'get' })
      .then((res) => {
        try {
          const st = statSync(getEnvironmentPath(agentDir))
          cachedGetResult = {
            mtimeMs: st.mtimeMs,
            size: st.size,
            result: { ...res, showSummary: false }
          }
        } catch {
          cachedGetResult = null
        }
        return res
      })
      .finally(() => {
        if (inFlightGet === task) inFlightGet = null
      })
    inFlightGet = task
    return task
  }

  const waitUntilReady = async (): Promise<void> => {
    if (disposed || existsSync(getEnvironmentPath(agentDir))) return
    if (inFlightGet) {
      await inFlightGet.catch(() => undefined)
      return
    }
    if (pendingCount > 0) {
      await queue
      if (disposed || existsSync(getEnvironmentPath(agentDir))) return
    }
    try {
      await get()
    } catch {
      // On-demand callers fall back cleanly when background detection fails.
    }
  }

  const enqueueMutation = <T>(operation: EnvironmentOperation): Promise<T> => {
    inFlightGet = null
    cachedGetResult = null
    return enqueue<T>(operation)
  }

  return {
    get,
    waitUntilReady,
    redetect: () => enqueueMutation({ operation: 'redetect' }),
    dismissSummary: () => enqueueMutation({ operation: 'dismissSummary' }),
    setToolPath: (toolId, path) => enqueueMutation({ operation: 'setToolPath', toolId, path }),
    dispose: () => {
      if (disposal) return disposal
      disposed = true
      inFlightGet = null
      const current = active
      current?.reject(new Error(ENVIRONMENT_SERVICE_DISPOSED_MESSAGE))
      disposal = current
        ? terminateScan(current.child).then(() => current.exited)
        : Promise.resolve()
      return disposal
    }
  }
}
