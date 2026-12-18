import { setMaxListeners } from 'node:events'

import { CodedError } from '../../../shared/errorCodes'
import { reportConnection } from '../connection-events'
import {
  connectRemoteSshSession,
  type RemoteConnectionConfig,
  type RemoteSshSession,
  type RemoteStdioProcess
} from './remote-ssh-session'

// sshd allows 10 sessions per connection by default, and each command or stdio channel takes one.
const MAX_STDIO_PER_CONNECTION = 3
export const MAX_COMMANDS_PER_CONNECTION = 6
// Interactive flows (e.g. remote directory browser / project creation) may open at most one
// overflow ControlMaster when the primary connection's command slots are saturated by active runs.
const MAX_COMMAND_OVERFLOW_CONNECTIONS = 2
// A shared connection serves callers with different limits, so it uses the longest any of them sets.
const READY_TIMEOUT_MS = 20_000
const EXEC_TIMEOUT_MS = 30_000
const DEFAULT_QUEUE_TIMEOUT_MS = 30_000

type ConnectSsh = (config: RemoteConnectionConfig) => Promise<RemoteSshSession>

export interface SharedSshSessionOptions {
  /** Maximum time a command may wait for a shared command slot before failing pre-dispatch. */
  readonly queueTimeoutMs?: number
  /**
   * When true and all existing connections for this server have saturated command slots,
   * open an overflow ControlMaster (up to MAX_COMMAND_OVERFLOW_CONNECTIONS) so interactive
   * operations like project creation do not starve behind busy background tasks.
   */
  readonly allowCommandOverflow?: boolean
}

interface QueueEntry {
  readonly grant: () => boolean
  readonly fail: (error: Error) => void
}

interface SharedConnection {
  readonly session: Promise<RemoteSshSession>
  stdioChannels: number
  commands: number
  retired: boolean
  inFlightAlive?: Promise<boolean>
  readonly waiting: Set<QueueEntry>
}

interface SlotReservation {
  readonly reserve: (shared: SharedConnection) => void
  readonly release: (shared: SharedConnection) => void
}

interface RunCommandOptions {
  readonly closeSignal: AbortSignal
  readonly signal?: AbortSignal
  readonly queueTimeoutMs?: number
}

const connectionsByServer = new Map<string, SharedConnection[]>()

function serverKey(config: RemoteConnectionConfig): string {
  return JSON.stringify({
    ...config,
    userInitiated: undefined,
    readyTimeoutMs: undefined,
    execTimeoutMs: undefined
  })
}

const closedError = (): CodedError =>
  new CodedError('TRANSPORT_LOST', 'SSH 连接已关闭；远端操作结果可能尚未确认')

const abortedBeforeDispatchError = (reason?: unknown): CodedError =>
  new CodedError(
    'ABORTED',
    'SSH 调用已取消，尚未派发到远端',
    reason === undefined ? undefined : { cause: reason }
  )

const abortedError = (reason?: unknown): CodedError =>
  new CodedError('ABORTED', 'SSH 调用已取消', reason === undefined ? undefined : { cause: reason })

const queueTimeoutError = (timeoutMs: number): CodedError =>
  new CodedError('TIMEOUT_UNKNOWN', `SSH 命令排队超时（${timeoutMs}ms），尚未派发到远端`)

function resolveQueueTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_QUEUE_TIMEOUT_MS
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY
  if (!Number.isFinite(value) || value < 0) return DEFAULT_QUEUE_TIMEOUT_MS
  return value
}

function assertCanDispatch(
  shared: SharedConnection,
  closeSignal: AbortSignal,
  signal?: AbortSignal
): void {
  if (shared.retired || closeSignal.aborted) throw closedError()
  if (signal?.aborted) throw abortedBeforeDispatchError(signal.reason)
}

function raceWithClose<T>(execution: Promise<T>, closeSignal: AbortSignal): Promise<T> {
  if (closeSignal.aborted) return Promise.reject(closedError())
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onClose = (): void => {
      if (settled) return
      settled = true
      reject(closedError())
    }
    closeSignal.addEventListener('abort', onClose, { once: true })
    execution.then(
      (value) => {
        if (settled) return
        settled = true
        closeSignal.removeEventListener('abort', onClose)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        closeSignal.removeEventListener('abort', onClose)
        reject(error)
      }
    )
  })
}

function createLinkedSignal(
  closeSignal: AbortSignal,
  callSignal?: AbortSignal
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController()
  if (closeSignal.aborted) {
    controller.abort(closedError())
    return { signal: controller.signal, dispose: () => undefined }
  }
  if (callSignal?.aborted) {
    controller.abort(callSignal.reason)
    return { signal: controller.signal, dispose: () => undefined }
  }
  const onCloseAbort = (): void => controller.abort(closedError())
  const onCallAbort = (): void => controller.abort(callSignal?.reason)
  closeSignal.addEventListener('abort', onCloseAbort, { once: true })
  callSignal?.addEventListener('abort', onCallAbort, { once: true })
  return {
    signal: controller.signal,
    dispose: () => {
      closeSignal.removeEventListener('abort', onCloseAbort)
      callSignal?.removeEventListener('abort', onCallAbort)
    }
  }
}

async function withLinkedSignal<T>(
  closeSignal: AbortSignal,
  callSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const linked = createLinkedSignal(closeSignal, callSignal)
  try {
    return await run(linked.signal)
  } finally {
    linked.dispose()
  }
}

function retire(key: string, shared: SharedConnection, host: string, reason: string): void {
  if (shared.retired) return
  shared.retired = true
  const remaining = (connectionsByServer.get(key) ?? []).filter((entry) => entry !== shared)
  if (remaining.length > 0) connectionsByServer.set(key, remaining)
  else connectionsByServer.delete(key)
  for (const entry of [...shared.waiting]) {
    entry.fail(closedError())
  }
  reportConnection({ layer: 'ssh', change: 'closed', target: host, reason })
  void shared.session.then((session) => session.close()).catch(() => undefined)
}

function selectReusableConnection(
  key: string,
  hasRoom: (shared: SharedConnection) => boolean,
  reservation?: SlotReservation
): SharedConnection | undefined {
  let best: SharedConnection | undefined
  for (const shared of connectionsByServer.get(key) ?? []) {
    if (shared.retired || !hasRoom(shared)) continue
    if (!best || shared.commands + shared.waiting.size < best.commands + best.waiting.size) {
      best = shared
    }
  }
  if (best) {
    reservation?.reserve(best)
    return best
  }
  return undefined
}

function checkSharedConnectionAlive(candidate: SharedConnection): Promise<boolean> {
  if (candidate.retired) return Promise.resolve(false)
  if (candidate.inFlightAlive) return candidate.inFlightAlive
  const probe = candidate.session
    .then((session) => session.isAlive?.() ?? true)
    .catch(() => false)
    .finally(() => {
      if (candidate.inFlightAlive === probe) {
        candidate.inFlightAlive = undefined
      }
    })
  candidate.inFlightAlive = probe
  return probe
}

/** A connection whose master died can't recover, so it leaves the pool and the caller gets a new one. */
async function acquire(
  key: string,
  config: RemoteConnectionConfig,
  connect: ConnectSsh,
  hasRoom: (shared: SharedConnection) => boolean,
  reservation?: SlotReservation
): Promise<SharedConnection> {
  for (;;) {
    const candidate = selectReusableConnection(key, hasRoom, reservation)
    if (!candidate) break
    const alive = await checkSharedConnectionAlive(candidate)
    if (alive && !candidate.retired) return candidate
    reservation?.release(candidate)
    if (!alive) retire(key, candidate, config.host, 'not_answering')
  }
  const shared: SharedConnection = {
    session: connect({
      ...config,
      readyTimeoutMs: READY_TIMEOUT_MS,
      execTimeoutMs: EXEC_TIMEOUT_MS
    }),
    stdioChannels: 0,
    commands: 0,
    retired: false,
    waiting: new Set<QueueEntry>()
  }
  reservation?.reserve(shared)
  connectionsByServer.set(key, [...(connectionsByServer.get(key) ?? []), shared])
  try {
    await shared.session
  } catch (error) {
    reservation?.release(shared)
    retire(key, shared, config.host, 'connect_failed')
    throw error
  }
  if (shared.retired) {
    reservation?.release(shared)
    throw closedError()
  }
  reportConnection({ layer: 'ssh', change: 'opened', target: config.host })
  return shared
}

function waitForCommandSlot(
  shared: SharedConnection,
  closeSignal: AbortSignal,
  signal: AbortSignal | undefined,
  queueTimeoutMs: number | undefined
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = (): void => {
      shared.waiting.delete(entry)
      closeSignal.removeEventListener('abort', onCloseAbort)
      signal?.removeEventListener('abort', onCallAbort)
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    const cancel = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const onCloseAbort = (): void => cancel(closedError())
    const onCallAbort = (): void => cancel(abortedBeforeDispatchError(signal?.reason))

    const entry: QueueEntry = {
      grant: () => {
        if (settled) return false
        if (shared.retired || closeSignal.aborted) {
          cancel(closedError())
          return false
        }
        if (signal?.aborted) {
          cancel(abortedBeforeDispatchError(signal.reason))
          return false
        }
        settled = true
        cleanup()
        resolve()
        return true
      },
      fail: (error) => cancel(error)
    }

    if (shared.retired || closeSignal.aborted) {
      settled = true
      reject(closedError())
      return
    }
    if (signal?.aborted) {
      settled = true
      reject(abortedBeforeDispatchError(signal.reason))
      return
    }

    shared.waiting.add(entry)
    closeSignal.addEventListener('abort', onCloseAbort, { once: true })
    signal?.addEventListener('abort', onCallAbort, { once: true })

    if (queueTimeoutMs !== undefined && Number.isFinite(queueTimeoutMs)) {
      timer = setTimeout(
        () => {
          cancel(queueTimeoutError(queueTimeoutMs))
        },
        Math.max(0, queueTimeoutMs)
      )
      timer.unref?.()
    }
  })
}

function releaseCommandSlot(shared: SharedConnection): void {
  for (const entry of shared.waiting) {
    shared.waiting.delete(entry)
    if (entry.grant()) return
  }
  shared.commands -= 1
}

async function runCommand<T>(
  shared: SharedConnection,
  command: () => Promise<T>,
  options: RunCommandOptions
): Promise<T> {
  const { closeSignal, signal, queueTimeoutMs } = options
  assertCanDispatch(shared, closeSignal, signal)

  if (shared.commands < MAX_COMMANDS_PER_CONNECTION && shared.waiting.size === 0) {
    shared.commands += 1
  } else {
    await waitForCommandSlot(shared, closeSignal, signal, queueTimeoutMs)
  }

  // Re-check after waking from the microtask queue in case close/abort/retire raced with grant().
  try {
    assertCanDispatch(shared, closeSignal, signal)
  } catch (error) {
    releaseCommandSlot(shared)
    throw error
  }

  let execution: Promise<T>
  try {
    execution = Promise.resolve(command())
  } catch (error) {
    releaseCommandSlot(shared)
    throw error
  }

  // Tie command slot release strictly to underlying execution completion, never caller detach.
  const trackedExecution = execution.finally(() => {
    releaseCommandSlot(shared)
  })
  // Prevent unhandled rejections if execution fails after client.close() detached the caller.
  trackedExecution.catch(() => undefined)

  return raceWithClose(trackedExecution, closeSignal)
}

const stdioReservation: SlotReservation = {
  reserve: (shared) => {
    shared.stdioChannels += 1
  },
  release: (shared) => {
    shared.stdioChannels -= 1
  }
}

function reserveStdioConnection(
  primary: SharedConnection,
  key: string,
  config: RemoteConnectionConfig,
  connect: ConnectSsh
): Promise<SharedConnection> {
  const hasRoom = (candidate: SharedConnection): boolean =>
    !candidate.retired && candidate.stdioChannels < MAX_STDIO_PER_CONNECTION
  if (hasRoom(primary)) {
    stdioReservation.reserve(primary)
    return Promise.resolve(primary)
  }
  return acquire(key, config, connect, hasRoom, stdioReservation)
}

type RunCommand = <T>(run: () => Promise<T>, signal?: AbortSignal) => Promise<T>

function delegatedCommands(
  session: RemoteSshSession,
  command: RunCommand,
  closeSignal: AbortSignal
): Omit<
  RemoteSshSession,
  'close' | 'openStdio' | 'openReverseTunnel' | 'isAlive' | 'remoteHelper'
> {
  return {
    exec: (remoteCommand) => command(() => session.exec(remoteCommand)),
    readTextFile: (path) => command(() => session.readTextFile(path)),
    writeTextFile: (path, content) => command(() => session.writeTextFile(path, content)),
    mkdirp: (path) => command(() => session.mkdirp(path)),
    exists: (path) => command(() => session.exists(path)),
    uploadFile: (localPath, remotePath, options) =>
      command(
        () =>
          withLinkedSignal(closeSignal, options?.signal, (signal) =>
            session.uploadFile(localPath, remotePath, { ...options, signal })
          ),
        options?.signal
      ),
    ...(session.readFileChunk
      ? {
          readFileChunk: (path, options) =>
            command(
              () =>
                withLinkedSignal(closeSignal, options.signal, (signal) =>
                  session.readFileChunk!(path, { ...options, signal })
                ),
              options.signal
            )
        }
      : {}),
    ...(session.execWithInput
      ? {
          execWithInput: (remoteCommand, input, options) =>
            command(
              () =>
                withLinkedSignal(closeSignal, options?.signal, (signal) =>
                  session.execWithInput!(remoteCommand, input, { ...options, signal })
                ),
              options?.signal
            )
        }
      : {}),
    ...(session.execBounded
      ? {
          execBounded: (remoteCommand, options) =>
            command(
              () =>
                withLinkedSignal(closeSignal, options.signal, (signal) =>
                  session.execBounded!(remoteCommand, { ...options, signal })
                ),
              options.signal
            )
        }
      : {})
  }
}

type TrackCleanup = (cleanup: () => Promise<void>) => () => void

interface OpenStdioContext {
  readonly primary: SharedConnection
  readonly key: string
  readonly config: RemoteConnectionConfig
  readonly connect: ConnectSsh
  readonly closeSignal: AbortSignal
  readonly track: TrackCleanup
}

function createOpenStdio(
  ctx: OpenStdioContext
): (remoteCommand: string) => Promise<RemoteStdioProcess> {
  const { primary, key, config, connect, closeSignal, track } = ctx
  return async (remoteCommand: string): Promise<RemoteStdioProcess> => {
    if (closeSignal.aborted) throw closedError()
    const shared = await reserveStdioConnection(primary, key, config, connect)
    let released = false
    const releaseChannel = (): void => {
      if (released) return
      released = true
      shared.stdioChannels -= 1
    }
    let channel: RemoteStdioProcess
    try {
      const owner = await shared.session
      if (shared.retired || closeSignal.aborted) throw closedError()
      if (!owner.openStdio) throw new Error('SSH transport lacks stdio support.')
      channel = await owner.openStdio(remoteCommand)
    } catch (error) {
      releaseChannel()
      throw error
    }
    const untrack = track(() => channel.close())
    void channel.closed
      .finally(() => {
        releaseChannel()
        untrack()
      })
      .catch(() => undefined)
    if (shared.retired || closeSignal.aborted) {
      untrack()
      await channel.close().catch(() => undefined)
      releaseChannel()
      throw closedError()
    }
    return channel
  }
}

function createOpenReverseTunnel(
  primary: SharedConnection,
  session: RemoteSshSession,
  closeSignal: AbortSignal,
  track: TrackCleanup
): NonNullable<RemoteSshSession['openReverseTunnel']> {
  return async (tunnelOptions) => {
    assertCanDispatch(primary, closeSignal, tunnelOptions.signal)
    const tunnel = await withLinkedSignal(closeSignal, tunnelOptions.signal, (signal) =>
      session.openReverseTunnel!({ ...tunnelOptions, signal })
    )
    if (primary.retired || closeSignal.aborted) {
      await tunnel.close().catch(() => undefined)
      throw closedError()
    }
    if (tunnelOptions.signal?.aborted) {
      await tunnel.close().catch(() => undefined)
      throw abortedError(tunnelOptions.signal.reason)
    }
    const untrack = track(() => tunnel.close())
    void tunnel.closed?.finally(() => untrack()).catch(() => undefined)
    return { ...tunnel, close: () => (untrack(), tunnel.close()) }
  }
}

/**
 * One long-lived SSH connection per server, shared by everything that talks to it. It stays open
 * while the app runs, since reconnecting to a slow server is what people wait on. Closing a
 * session ends only what that session opened. A connection whose server stops answering is
 * replaced on next use.
 */
export async function connectSharedSshSession(
  config: RemoteConnectionConfig,
  connect: ConnectSsh = connectRemoteSshSession,
  options?: SharedSshSessionOptions
): Promise<RemoteSshSession> {
  const key = serverKey(config)
  const allowCommandOverflow = options?.allowCommandOverflow === true
  const hasCommandRoom = (candidate: SharedConnection): boolean => {
    if (!allowCommandOverflow) return true
    if (candidate.commands < MAX_COMMANDS_PER_CONNECTION && candidate.waiting.size === 0) {
      return true
    }
    const activePoolSize = (connectionsByServer.get(key) ?? []).filter(
      (entry) => !entry.retired
    ).length
    return activePoolSize >= MAX_COMMAND_OVERFLOW_CONNECTIONS
  }
  const primary = await acquire(key, config, connect, hasCommandRoom)
  const session = await primary.session
  const cleanups = new Set<() => Promise<void>>()
  const closeController = new AbortController()
  setMaxListeners(0, closeController.signal)
  const queueTimeoutMs = resolveQueueTimeoutMs(options?.queueTimeoutMs)
  let closing: Promise<void> | undefined

  const command: RunCommand = <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
    runCommand(primary, run, {
      closeSignal: closeController.signal,
      signal,
      queueTimeoutMs
    })

  const track: TrackCleanup = (cleanup) => {
    cleanups.add(cleanup)
    return () => cleanups.delete(cleanup)
  }

  return {
    ...delegatedCommands(session, command, closeController.signal),
    ...(session.openStdio
      ? {
          openStdio: createOpenStdio({
            primary,
            key,
            config,
            connect,
            closeSignal: closeController.signal,
            track
          })
        }
      : {}),
    ...(session.openReverseTunnel
      ? {
          openReverseTunnel: createOpenReverseTunnel(
            primary,
            session,
            closeController.signal,
            track
          )
        }
      : {}),
    isAlive: async () => {
      if (primary.retired || closeController.signal.aborted) return false
      const alive = (await session.isAlive?.()) ?? true
      return alive && !primary.retired && !closeController.signal.aborted
    },
    close: () => {
      closing ??= (async () => {
        closeController.abort(closedError())
        const pendingCleanups = [...cleanups]
        cleanups.clear()
        await Promise.allSettled(pendingCleanups.map((cleanup) => cleanup()))
      })()
      return closing
    }
  }
}
