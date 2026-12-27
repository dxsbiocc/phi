import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface as ReadLineInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import {
  TERMINAL_MAX_FRAME_BYTES,
  encodeProtocolFrame,
  parseProtocolLine,
  parseSupervisorResponse,
  parseSupervisorResponseResult,
  parseWorkerMessage,
  parseWorkerResponseResult,
  type SupervisorTerminationResult,
  type WorkerEvent
} from './terminal-protocol'
import type {
  TerminalChildSpawner,
  TerminalCreateOptions,
  TerminalHostEvent,
  TerminalHostOptions,
  TerminalReplayResult
} from './terminal-host-types'
import { resolveTerminalScript, spawnBunProcess } from './terminal-host-process'
import { TerminalError } from './terminal-error'
export type {
  TerminalChildSpawner,
  TerminalCreateOptions,
  TerminalHostEvent,
  TerminalHostOptions,
  TerminalReplayResult
} from './terminal-host-types'

const DEFAULT_HEARTBEAT_INTERVAL_MS = 1_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15_000
const DEFAULT_HEARTBEAT_STARTUP_GRACE_MS = 20_000
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000
const START_TIMEOUT_MS = 10_000
const MAX_QUEUED_INPUT_BYTES = 1024 * 1024
const MAX_QUEUED_INPUTS = 256
const MAX_FAILED_TERMINAL_OWNERSHIPS = 8
const USER_CLOSE_BUDGET_MS = 5_000
// Leave process-shutdown scheduling headroom inside the externally visible 1.5 s budget.
const QUIT_CLOSE_BUDGET_MS = 1_400

interface PendingRequest {
  type: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

class ProtocolResponseError extends Error {}

interface ChildChannel {
  kind: 'worker' | 'supervisor'
  child: ChildProcessWithoutNullStreams
  reader: ReadLineInterface
  pending: Map<string, PendingRequest>
  startedAt: number
  lastPongAt: number
  receivedPong: boolean
  pingPending: boolean
  stopping: boolean
}

interface TerminalRecord {
  terminalId: string
  state: 'starting' | 'open' | 'closing' | 'exited' | 'failed'
  pid?: number
  started: Promise<number>
  resolveStarted: (pid: number) => void
  rejectStarted: (error: Error) => void
  inputChain: Promise<void>
  inputBytes: number
  inputCount: number
  worker?: ChildChannel
  supervisor?: ChildChannel
  registrationAttempted?: boolean
  terminationConfirmed?: boolean
  closePromise?: Promise<void>
}

function createStartedLatch(): Pick<
  TerminalRecord,
  'started' | 'resolveStarted' | 'rejectStarted'
> {
  let resolveStarted!: (pid: number) => void
  let rejectStarted!: (error: Error) => void
  const started = new Promise<number>((resolve, reject) => {
    resolveStarted = resolve
    rejectStarted = reject
  })
  // Closing before worker recovery/spawn completes may reject this latch before create awaits it.
  void started.catch(() => undefined)
  return { started, resolveStarted, rejectStarted }
}

function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now())
}

function remainingBefore(deadline: number, reserveMs: number): number {
  return Math.max(1, deadline - Date.now() - reserveMs)
}

export class TerminalHost {
  private readonly spawnWorker: TerminalChildSpawner
  private readonly spawnSupervisor: TerminalChildSpawner
  private readonly workerPath: string
  private readonly supervisorPath: string
  private readonly heartbeatIntervalMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly heartbeatStartupGraceMs: number
  private readonly faultCleanupTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly startTimeoutMs: number
  private readonly listeners = new Set<(event: TerminalHostEvent) => void>()
  private readonly terminals = new Map<string, TerminalRecord>()
  private worker: ChildChannel | null = null
  private supervisor: ChildChannel | null = null
  private acceptingNewTerminals = true
  private disposed = false
  private disposePromise?: Promise<void>
  private closingAll = 0
  private workerRecovery: Promise<void> = Promise.resolve()
  private lastHeartbeatTickAt = Date.now()
  private readonly heartbeatTimer: NodeJS.Timeout

  constructor(options: TerminalHostOptions = {}) {
    this.spawnWorker = options.spawnWorker ?? spawnBunProcess
    this.spawnSupervisor = options.spawnSupervisor ?? spawnBunProcess
    this.workerPath = resolveTerminalScript(
      'terminal-worker.ts',
      options.workerPath,
      'PHI_TERMINAL_WORKER_PATH'
    )
    this.supervisorPath = resolveTerminalScript(
      'terminal-supervisor.ts',
      options.supervisorPath,
      'PHI_TERMINAL_SUPERVISOR_PATH'
    )
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.heartbeatStartupGraceMs =
      options.heartbeatStartupGraceMs ?? DEFAULT_HEARTBEAT_STARTUP_GRACE_MS
    this.faultCleanupTimeoutMs = options.faultCleanupTimeoutMs ?? USER_CLOSE_BUDGET_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
    this.lastHeartbeatTickAt = Date.now()
    this.heartbeatTimer = setInterval(() => this.runHeartbeat(), this.heartbeatIntervalMs)
    this.heartbeatTimer.unref()
  }

  subscribe(listener: (event: TerminalHostEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async createTerminal(
    options: TerminalCreateOptions
  ): Promise<{ terminalId: string; pid: number }> {
    if (this.disposed) throw new Error('Terminal host is disposed')
    if (!this.acceptingNewTerminals) throw new Error('Terminal supervisor is unavailable')
    if (this.closingAll) throw new Error('Terminal host is closing terminals')
    if (this.terminals.has(options.terminalId)) throw new Error('Terminal already exists')
    if (
      [...this.terminals.values()].filter((record) => record.state === 'failed').length >=
      MAX_FAILED_TERMINAL_OWNERSHIPS
    ) {
      throw new TerminalError('limit_reached', 'Close failed terminals before creating more')
    }
    const latch = createStartedLatch()
    const record: TerminalRecord = {
      terminalId: options.terminalId,
      state: 'starting',
      ...latch,
      inputChain: Promise.resolve(),
      inputBytes: 0,
      inputCount: 0
    }
    this.terminals.set(options.terminalId, record)

    let startTimer: NodeJS.Timeout | undefined
    try {
      await this.workerRecovery
      this.assertStarting(record)
      const worker = this.ensureWorker()
      record.worker = worker
      const supervisor = this.ensureSupervisor()
      record.supervisor = supervisor
      // The worker response and the separate started event are both required. A valid ACK
      // without its event otherwise leaves Promise.all permanently pending while pings succeed.
      startTimer = setTimeout(
        () => record.rejectStarted(new Error('Terminal started event timed out')),
        this.startTimeoutMs
      )
      startTimer.unref()
      const create = this.request<{ pid: number }>(
        worker,
        { id: randomUUID(), type: 'create', ...options },
        this.startTimeoutMs
      )
      const [pid, result] = await Promise.all([record.started, create])
      clearTimeout(startTimer)
      this.assertStarting(record)
      if (pid !== result.pid) throw new Error('Terminal worker process id did not match')
      record.registrationAttempted = true
      try {
        await this.request(
          supervisor,
          { id: randomUUID(), type: 'register', terminalId: options.terminalId, pid },
          this.requestTimeoutMs
        )
      } catch (error) {
        // The supervisor register handler is synchronous and reports rejection before
        // insertion. Transport failure/timeouts, in contrast, leave ownership uncertain.
        if (error instanceof ProtocolResponseError) record.registrationAttempted = false
        throw error
      }
      this.assertStarting(record)
      record.pid = pid
      record.state = 'open'
      this.emit({ type: 'started', terminalId: options.terminalId, pid })
      return { terminalId: options.terminalId, pid }
    } catch (error) {
      // An explicit close owns its cleanup. Never signal a new record/channel for the same id.
      if (
        this.terminals.get(record.terminalId) === record &&
        record.state !== 'closing' &&
        !record.worker?.stopping &&
        !record.supervisor?.stopping
      ) {
        record.state = 'failed'
        const workerReleased = await this.killWorker(record, 500)
        if (
          record.registrationAttempted &&
          !record.closePromise &&
          this.terminals.get(record.terminalId) === record
        ) {
          // Even on an RPC timeout the register may have executed. Retain any uncertain
          // supervisor-owned process for shutdown rather than blindly forgetting it.
          await this.terminateAndForget(record, 'user', Date.now() + 500).catch(() => undefined)
        }
        if (
          this.terminals.get(record.terminalId) === record &&
          !record.closePromise &&
          !record.registrationAttempted &&
          workerReleased
        ) {
          this.terminals.delete(record.terminalId)
        }
      }
      throw error
    } finally {
      if (startTimer) clearTimeout(startTimer)
    }
  }

  input(terminalId: string, data: string): Promise<void> {
    const record = this.requireOpenTerminal(terminalId)
    const bytes = Buffer.byteLength(data, 'utf8')
    if (
      record.inputBytes + bytes > MAX_QUEUED_INPUT_BYTES ||
      record.inputCount >= MAX_QUEUED_INPUTS
    ) {
      return Promise.reject(new TerminalError('busy', 'Terminal input queue is full'))
    }
    record.inputBytes += bytes
    record.inputCount += 1
    const operation = record.inputChain
      .then(async () => {
        if (this.requireOpenTerminal(terminalId) !== record)
          throw new Error('Terminal was replaced')
        const worker = this.requireWorker()
        await this.request(worker, { id: randomUUID(), type: 'input', terminalId, data })
      })
      .finally(() => {
        record.inputBytes -= bytes
        record.inputCount -= 1
      })
    record.inputChain = operation.catch(() => undefined)
    return operation
  }

  async resize(terminalId: string, cols: number, rows: number): Promise<void> {
    this.requireOpenTerminal(terminalId)
    await this.request(this.requireWorker(), {
      id: randomUUID(),
      type: 'resize',
      terminalId,
      cols,
      rows
    })
  }

  async credit(terminalId: string, bytes: number): Promise<void> {
    this.requireKnownTerminal(terminalId)
    await this.request(this.requireWorker(), {
      id: randomUUID(),
      type: 'credit',
      terminalId,
      bytes
    })
  }

  async setCredit(terminalId: string, bytes: number): Promise<void> {
    this.requireKnownTerminal(terminalId)
    await this.request(this.requireWorker(), {
      id: randomUUID(),
      type: 'setCredit',
      terminalId,
      bytes
    })
  }

  async replay(terminalId: string, fromSeq: number): Promise<TerminalReplayResult> {
    this.requireKnownTerminal(terminalId)
    return this.request<TerminalReplayResult>(this.requireWorker(), {
      id: randomUUID(),
      type: 'replay',
      terminalId,
      fromSeq
    })
  }

  close(terminalId: string, mode: 'user' | 'quit'): Promise<void> {
    const record = this.terminals.get(terminalId)
    if (!record) return Promise.resolve()
    if (record.closePromise) return record.closePromise
    record.state = 'closing'
    record.rejectStarted(new Error('Terminal closed during creation'))
    const deadline = Date.now() + (mode === 'quit' ? QUIT_CLOSE_BUDGET_MS : USER_CLOSE_BUDGET_MS)
    const cleanup = Promise.resolve()
      .then(() => this.closeTerminal(record, mode, deadline))
      .catch((error: unknown) => {
        record.state = 'failed'
        record.closePromise = undefined
        throw error
      })
    record.closePromise = cleanup
    return record.closePromise
  }

  async closeAll(mode: 'user' | 'quit'): Promise<void> {
    this.closingAll += 1
    try {
      await this.closeAllRecords(mode)
    } finally {
      this.closingAll -= 1
    }
  }

  private async closeAllRecords(
    mode: 'user' | 'quit',
    deadline = Date.now() + (mode === 'quit' ? QUIT_CLOSE_BUDGET_MS : USER_CLOSE_BUDGET_MS)
  ): Promise<boolean> {
    const records = [...this.terminals.values()]
    for (const record of records) {
      record.state = 'closing'
      record.rejectStarted(new Error('Terminal closed during creation'))
    }

    const supervisor = this.supervisor
    const terminated = supervisor
      ? await this.request<SupervisorTerminationResult>(
          supervisor,
          { id: randomUUID(), type: 'terminateAll', mode },
          remainingBefore(deadline, 75)
        ).then(
          (result) => result.allExited,
          () => false
        )
      : false
    const workerReleased = await Promise.all(
      records.map((record) => this.killWorker(record, remaining(deadline)))
    )
    // Keep supervisor ownership if termination timed out or reported survivors.
    if (terminated) {
      await Promise.all(
        records.map(async (record) => {
          if (!record.registrationAttempted || record.supervisor !== supervisor) return
          record.terminationConfirmed = true
          await this.forgetSupervisorOwnership(record, deadline).catch(() => undefined)
        })
      )
    }
    let uncertain = false
    for (const [index, record] of records.entries()) {
      if (this.terminals.get(record.terminalId) !== record) continue
      if (!record.registrationAttempted && workerReleased[index])
        this.terminals.delete(record.terminalId)
      else {
        record.state = 'failed'
        uncertain = true
      }
    }
    if (mode === 'user' && uncertain) {
      throw new TerminalError('unavailable', 'Terminal termination could not be confirmed')
    }
    return terminated && !uncertain
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.acceptingNewTerminals = false
    clearInterval(this.heartbeatTimer)
    this.disposePromise = Promise.resolve().then(() => this.performDispose())
    return this.disposePromise
  }

  private async performDispose(): Promise<void> {
    const deadline = Date.now() + QUIT_CLOSE_BUDGET_MS

    const supervisorConfirmed = await this.closeAllRecords('quit', deadline).catch(() => false)
    if (this.supervisor && !supervisorConfirmed) {
      try {
        process.stderr.write('Terminal supervisor cleanup was not confirmed before shutdown\n')
      } catch {
        // Keep the existing bounded shutdown independent of diagnostics.
      }
    }
    await Promise.all([
      this.stopChannel(this.worker, deadline),
      this.stopChannel(this.supervisor, deadline, !supervisorConfirmed)
    ])
    this.worker = null
    this.supervisor = null
    this.terminals.clear()
    this.listeners.clear()
  }

  private async closeTerminal(
    record: TerminalRecord,
    mode: 'user' | 'quit',
    deadline: number
  ): Promise<void> {
    const failure = await this.terminateAndForget(record, mode, deadline).then(
      () => undefined,
      (error: unknown) => error
    )
    const workerReleased = await this.killWorker(record, remaining(deadline))
    if (failure !== undefined && record.registrationAttempted) throw failure
    if (!workerReleased)
      throw new TerminalError('unavailable', 'Terminal cleanup could not be confirmed')
    if (this.terminals.get(record.terminalId) === record) this.terminals.delete(record.terminalId)
  }

  private async terminateAndForget(
    record: TerminalRecord,
    mode: 'user' | 'quit',
    deadline: number
  ): Promise<void> {
    if (!record.registrationAttempted || !record.supervisor) return
    const supervisor = record.supervisor
    if (!record.terminationConfirmed) {
      const result = await this.request<SupervisorTerminationResult>(
        supervisor,
        { id: randomUUID(), type: 'terminate', terminalId: record.terminalId, mode },
        remainingBefore(deadline, 100)
      )
      if (!result.allExited)
        throw new TerminalError('unavailable', 'Terminal termination could not be confirmed')
      record.terminationConfirmed = true
    }
    await this.forgetSupervisorOwnership(record, deadline)
  }

  private async forgetSupervisorOwnership(record: TerminalRecord, deadline: number): Promise<void> {
    if (!record.registrationAttempted || !record.supervisor || !record.terminationConfirmed) return
    try {
      // A valid "forgotten:false" is idempotent (already absent). The supervisor
      // rejects forget altogether if the registered handles still report survivors.
      await this.request(
        record.supervisor,
        {
          id: randomUUID(),
          type: 'forget',
          terminalId: record.terminalId
        },
        remainingBefore(deadline, 50)
      )
    } catch (error) {
      // Explicit refusal invalidates the previous termination evidence. A lost ACK
      // may have actually released ownership; retry forget rather than sending a
      // terminate request to a now-absent (or stale) reference.
      if (error instanceof ProtocolResponseError) record.terminationConfirmed = false
      throw error
    }
    record.registrationAttempted = false
    record.terminationConfirmed = false
  }

  private async killWorker(record: TerminalRecord, timeoutMs: number): Promise<boolean> {
    const worker = record.worker
    // A missing/retired channel no longer provides application-owned replay. Registered
    // process termination, if required, is verified separately by the supervisor.
    if (!worker || worker.stopping) return true
    return this.request(
      worker,
      {
        id: randomUUID(),
        type: 'kill',
        terminalId: record.terminalId
      },
      timeoutMs
    ).then(
      () => true,
      () => false
    )
  }

  private assertStarting(record: TerminalRecord): void {
    if (!this.acceptingNewTerminals || this.disposed)
      throw new Error('Terminal supervisor is unavailable')
    if (this.closingAll) throw new Error('Terminal host is closing terminals')
    if (this.terminals.get(record.terminalId) !== record || record.state !== 'starting') {
      throw new Error('Terminal closed or failed during creation')
    }
  }

  private ensureWorker(): ChildChannel {
    if (this.worker && !this.worker.child.killed) return this.worker
    this.worker = this.startChannel('worker', this.spawnWorker(this.workerPath))
    return this.worker
  }

  private ensureSupervisor(): ChildChannel {
    if (this.supervisor && !this.supervisor.child.killed) return this.supervisor
    if (!this.acceptingNewTerminals) throw new Error('Terminal supervisor is unavailable')
    this.supervisor = this.startChannel('supervisor', this.spawnSupervisor(this.supervisorPath))
    return this.supervisor
  }

  private startChannel(
    kind: 'worker' | 'supervisor',
    child: ChildProcessWithoutNullStreams
  ): ChildChannel {
    // A dead child fails pending requests through the write callback and its exit handling.
    child.stdin.on('error', () => undefined)
    const startedAt = Date.now()
    const channel: ChildChannel = {
      kind,
      child,
      reader: createInterface({ input: child.stdout }),
      pending: new Map(),
      startedAt,
      lastPongAt: startedAt,
      receivedPong: false,
      pingPending: false,
      stopping: false
    }
    channel.reader.on('line', (line) => this.handleLine(channel, line))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => undefined)
    child.on('error', (error) => this.faultChannel(channel, error))
    child.on('exit', (code, signal) => {
      if (!channel.stopping) {
        this.faultChannel(channel, new Error(`${kind} exited (${signal ?? code ?? 'unknown'})`))
      }
    })
    return channel
  }

  private handleLine(channel: ChildChannel, line: string): void {
    if (channel.stopping) return
    if (Buffer.byteLength(line, 'utf8') > TERMINAL_MAX_FRAME_BYTES) {
      process.stderr.write(`Terminal ${channel.kind} discarded an oversized protocol frame\n`)
      return
    }
    try {
      const raw = parseProtocolLine(line)
      const message =
        channel.kind === 'worker' ? parseWorkerMessage(raw) : parseSupervisorResponse(raw)
      if ('id' in message) {
        this.resolveResponse(channel, message)
      } else if (channel.kind === 'worker') {
        this.handleWorkerEvent(channel, message as WorkerEvent)
      }
    } catch {
      process.stderr.write(`Terminal ${channel.kind} discarded a malformed protocol frame\n`)
    }
  }

  private resolveResponse(
    channel: ChildChannel,
    response: { id: string; ok: true; result: unknown } | { id: string; ok: false; error: string }
  ): void {
    const pending = channel.pending.get(response.id)
    if (!pending) return
    const result = response.ok
      ? channel.kind === 'worker'
        ? parseWorkerResponseResult(pending.type, response.result)
        : parseSupervisorResponseResult(pending.type, response.result)
      : undefined
    channel.pending.delete(response.id)
    clearTimeout(pending.timer)
    if (pending.type === 'ping' && response.ok) {
      channel.lastPongAt = Date.now()
      channel.receivedPong = true
    }
    if (response.ok) pending.resolve(result)
    else pending.reject(new ProtocolResponseError(response.error))
  }

  private handleWorkerEvent(channel: ChildChannel, event: WorkerEvent): void {
    const record = this.terminals.get(event.terminalId)
    if (!record || record.worker !== channel) return
    switch (event.type) {
      case 'started':
        if (record.state === 'starting') record.resolveStarted(event.pid)
        return
      case 'data':
        this.emit(event)
        return
      case 'gap':
        this.emit(event)
        return
      case 'exit':
        record.rejectStarted(new Error('Terminal exited during creation'))
        if (record.state !== 'closing' && record.state !== 'failed') record.state = 'exited'
        this.emit(event)
        return
      case 'error': {
        if (record.state !== 'closing') record.state = 'failed'
        const failure = {
          type: 'failed' as const,
          terminalId: event.terminalId,
          message: event.message
        }
        record.rejectStarted(new Error(event.message))
        this.emit(failure)
      }
    }
  }

  private request<T = void>(
    channel: ChildChannel,
    frame: Record<string, unknown>,
    timeoutMs = this.requestTimeoutMs
  ): Promise<T> {
    if (channel.stopping || channel.child.killed)
      return Promise.reject(new Error(`${channel.kind} unavailable`))
    const id = typeof frame.id === 'string' ? frame.id : randomUUID()
    const type = typeof frame.type === 'string' ? frame.type : 'unknown'
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          channel.pending.delete(id)
          reject(new Error(`${channel.kind} ${type} timed out`))
        },
        Math.max(1, timeoutMs)
      )
      timer.unref()
      channel.pending.set(id, {
        type,
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })
      const rejectWrite = (error: Error | null | undefined): void => {
        if (!error) return
        const pending = channel.pending.get(id)
        if (!pending) return
        channel.pending.delete(id)
        clearTimeout(pending.timer)
        pending.reject(error)
      }
      try {
        channel.child.stdin.write(encodeProtocolFrame({ ...frame, id }), rejectWrite)
      } catch (error) {
        rejectWrite(error instanceof Error ? error : new Error('Terminal request write failed'))
      }
    })
  }

  private runHeartbeat(): void {
    if (this.disposed) return
    const now = Date.now()
    const tickDelta = now - this.lastHeartbeatTickAt
    this.lastHeartbeatTickAt = now
    if (!this.worker && !this.supervisor) return
    // A wall-clock jump (e.g. macOS/Windows sleep-wake) is not an unresponsive child.
    const wokeFromSleep = tickDelta > Math.max(this.heartbeatIntervalMs * 4, 5_000)
    for (const channel of [this.worker, this.supervisor]) {
      if (!channel || channel.stopping) continue
      if (wokeFromSleep) {
        channel.lastPongAt = now
      }
      const heartbeatAge = now - (channel.receivedPong ? channel.lastPongAt : channel.startedAt)
      const timeoutMs = channel.receivedPong
        ? this.heartbeatTimeoutMs
        : this.heartbeatStartupGraceMs
      if (heartbeatAge >= timeoutMs) {
        this.faultChannel(channel, new Error(`${channel.kind} heartbeat timed out`))
        continue
      }
      if (channel.pingPending) continue
      channel.pingPending = true
      void this.request(channel, { id: randomUUID(), type: 'ping' }, this.heartbeatTimeoutMs)
        .catch(() => undefined)
        .finally(() => {
          channel.pingPending = false
        })
    }
  }

  private faultChannel(channel: ChildChannel, error: Error): void {
    if (channel.stopping) return
    channel.stopping = true
    channel.reader.close()
    for (const pending of channel.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    channel.pending.clear()
    if (!channel.child.killed) channel.child.kill()

    if (channel.kind === 'worker' && this.worker === channel) {
      this.worker = null
      const failedRecords: TerminalRecord[] = []
      for (const record of this.terminals.values()) {
        if (record.worker !== channel) continue
        failedRecords.push(record)
        if (record.state === 'closing' || record.state === 'exited') continue
        record.state = 'failed'
        record.rejectStarted(error)
        this.emit({ type: 'failed', terminalId: record.terminalId, message: error.message })
      }
      this.workerRecovery = this.cleanupAfterWorkerFault(failedRecords)
    } else if (channel.kind === 'supervisor' && this.supervisor === channel) {
      this.supervisor = null
      this.acceptingNewTerminals = false
      for (const record of this.terminals.values()) {
        if (record.state === 'closing' || record.state === 'exited') continue
        record.state = 'failed'
        record.rejectStarted(error)
        this.emit({ type: 'failed', terminalId: record.terminalId, message: error.message })
        void this.bestEffortRequest(
          record.worker,
          { id: randomUUID(), type: 'kill', terminalId: record.terminalId },
          500
        )
      }
    }
  }

  private async cleanupAfterWorkerFault(records: TerminalRecord[]): Promise<void> {
    const deadline = Date.now() + this.faultCleanupTimeoutMs
    const supervisor = this.supervisor
    if (!supervisor) {
      this.acceptingNewTerminals = false
      return
    }
    try {
      const result = await this.request<SupervisorTerminationResult>(
        supervisor,
        { id: randomUUID(), type: 'terminateAll', mode: 'user' },
        remainingBefore(deadline, Math.min(50, Math.max(1, this.faultCleanupTimeoutMs / 4)))
      )
      if (!result.allExited) throw new Error('registered terminal processes survived cleanup')
      await Promise.all(
        records.map(async (record) => {
          if (!record.registrationAttempted || record.supervisor !== supervisor) return
          record.terminationConfirmed = true
          await this.forgetSupervisorOwnership(record, deadline)
        })
      )
    } catch {
      this.acceptingNewTerminals = false
      process.stderr.write('Terminal worker fault cleanup did not finish\n')
      return
    }
    for (const record of records) {
      if (this.terminals.get(record.terminalId) === record) {
        this.terminals.delete(record.terminalId)
      }
    }
  }

  private async stopChannel(
    channel: ChildChannel | null,
    deadline: number,
    allowExistingEofCleanup = false
  ): Promise<void> {
    if (!channel) return
    channel.stopping = true
    channel.reader.close()
    for (const pending of channel.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Terminal host disposed'))
    }
    channel.pending.clear()
    if (
      channel.child.killed ||
      typeof channel.child.exitCode === 'number' ||
      typeof channel.child.signalCode === 'string'
    )
      return
    const stopChild = (): void => {
      try {
        if (!channel.child.killed) channel.child.kill()
      } catch {
        process.stderr.write(`Terminal ${channel.kind} shutdown was not acknowledged\n`)
      }
    }
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer)
        channel.child.removeListener('exit', finish)
        resolve()
      }
      const timer = setTimeout(() => {
        if (allowExistingEofCleanup) stopChild()
        finish()
      }, remaining(deadline))
      timer.unref()
      channel.child.once('exit', finish)
      // Unconfirmed registrations retain ownership. Allow the supervisor's existing
      // stdin-EOF cleanup to run within the *same* quit budget instead of stopping it
      // immediately. No additional shutdown time or new signal is introduced.
      try {
        channel.child.stdin.end()
        if (!allowExistingEofCleanup) stopChild()
      } catch {
        stopChild()
        finish()
      }
    })
  }

  private requireKnownTerminal(terminalId: string): TerminalRecord {
    if (this.disposed) throw new Error('Terminal host is disposed')
    const record = this.terminals.get(terminalId)
    if (!record) throw new Error('Unknown terminal')
    return record
  }

  private requireOpenTerminal(terminalId: string): TerminalRecord {
    const record = this.requireKnownTerminal(terminalId)
    if (record.state !== 'open') throw new Error(`Terminal is ${record.state}`)
    return record
  }

  private requireWorker(): ChildChannel {
    if (!this.worker || this.worker.stopping) throw new Error('Terminal worker is unavailable')
    return this.worker
  }

  private bestEffortRequest(
    channel: ChildChannel | null | undefined,
    frame: Record<string, unknown>,
    timeoutMs: number
  ): Promise<void> {
    if (!channel) return Promise.resolve()
    return this.request(channel, frame, timeoutMs).then(
      () => undefined,
      () => undefined
    )
  }

  private emit(event: TerminalHostEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        process.stderr.write('Terminal host event listener failed\n')
      }
    }
  }
}
