import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createTerminalWorkerSessions,
  type PtyRunResult,
  type TerminalWorkerPty
} from '../src/main/terminal/terminal-worker-sessions'
import type { WorkerRequest } from '../src/main/terminal/terminal-protocol'
import { holdEventLoopForTests } from './helpers/holdEventLoop'

holdEventLoopForTests()

type StartArgs = Parameters<TerminalWorkerPty['startArgv']>

class FakePty {
  startCallback?: StartArgs[2]
  dataCallback?: StartArgs[1]
  killCalls = 0
  failKill = false
  private resolveExit!: (value: PtyRunResult) => void
  private rejectExit!: (error: Error) => void
  private readonly exit = new Promise<PtyRunResult>((resolve, reject) => {
    this.resolveExit = resolve
    this.rejectExit = reject
  })

  startArgv(
    _options: StartArgs[0],
    data: StartArgs[1],
    started: StartArgs[2]
  ): Promise<PtyRunResult> {
    this.startCallback = started
    this.dataCallback = data
    return this.exit
  }

  write(): void {
    // Not exercised by lifecycle tests; this fake never writes to a real PTY.
  }
  resize(): void {
    // Not exercised by lifecycle tests; no native terminal is created.
  }
  kill(): void {
    this.killCalls += 1
    if (this.failKill) throw new Error('native kill failed')
    // Deliberately never deliver the native exit callback.
  }

  started(pid: number): void {
    this.startCallback?.(null, pid)
  }

  data(chunk: string): void {
    this.dataCallback?.(null, chunk)
  }

  fail(): void {
    this.rejectExit(new Error('native monitor failed'))
  }

  finish(): void {
    this.resolveExit({ exitCode: 0, cancelled: true, timedOut: false })
  }
}

const create: Extract<WorkerRequest, { type: 'create' }> = {
  id: 'start',
  type: 'create',
  terminalId: 'terminal_1',
  application: '/fake/shell',
  args: [],
  cwd: '/tmp',
  env: {},
  cols: 80,
  rows: 24
}
const kill: WorkerRequest = { id: 'kill', type: 'kill', terminalId: create.terminalId }
const replay: WorkerRequest = {
  id: 'replay',
  type: 'replay',
  terminalId: create.terminalId,
  fromSeq: 1
}

function harness(): {
  worker: ReturnType<typeof createTerminalWorkerSessions>
  ptys: FakePty[]
  frames: unknown[]
} {
  const ptys: FakePty[] = []
  const frames: unknown[] = []
  const worker = createTerminalWorkerSessions({
    createPty: () => {
      const pty = new FakePty()
      ptys.push(pty)
      return pty
    },
    writeFrame: (frame) => frames.push(frame),
    diagnostic: () => {},
    errorMessage: String,
    startTimeoutMs: 100
  })
  return { worker, ptys, frames }
}

test('explicit close releases output and rejects late callbacks even without native exit delivery', async (t) => {
  const { worker, ptys, frames } = harness()
  t.after(() => worker.dispose())
  const creating = worker.handleRequest(create)
  ptys[0].started(4321)
  assert.deepEqual(await creating, { pid: 4321 })
  ptys[0].data('x'.repeat(64 * 1024))
  assert.deepEqual(await worker.handleRequest(kill), { killed: true })
  assert.equal(ptys[0].killCalls, 1)
  await assert.rejects(worker.handleRequest(replay), /not available/)
  const frameCount = frames.length
  const replacement = worker.handleRequest(create)
  ptys[0].data('stale data')
  ptys[0].started(9999)
  ptys[0].finish()
  await Promise.resolve()
  assert.equal(frames.length, frameCount)
  ptys[1].started(4322)
  assert.deepEqual(await replacement, { pid: 4322 })
})

test('close cancels a pending create without waiting for its native callbacks', async (t) => {
  const { worker, ptys, frames } = harness()
  t.after(() => worker.dispose())
  const creating = worker.handleRequest(create)
  const failed = assert.rejects(creating, /closed during creation/)
  await worker.handleRequest(kill)
  await failed
  assert.equal(ptys[0].killCalls, 1)
  ptys[0].started(4321)
  ptys[0].data('stale')
  assert.deepEqual(frames, [])
  await assert.rejects(worker.handleRequest(replay), /not available/)
})

test('native kill failure retains only retryable ownership and never reports an absent record', async (t) => {
  const { worker, ptys, frames } = harness()
  t.after(() => worker.dispose())
  const creating = worker.handleRequest(create)
  ptys[0].started(4321)
  await creating
  ptys[0].fail()
  await Promise.resolve()
  await Promise.resolve()
  ptys[0].failKill = true
  await assert.rejects(worker.handleRequest(kill), /native kill failed/)
  assert.equal(ptys[0].killCalls, 1)
  await assert.rejects(worker.handleRequest(replay), /not available/)
  await assert.rejects(worker.handleRequest(create), /already exists/)
  const frameCount = frames.length
  ptys[0].data('stale')
  assert.equal(frames.length, frameCount)
  ptys[0].failKill = false
  assert.deepEqual(await worker.handleRequest(kill), { killed: true })
  assert.equal(ptys[0].killCalls, 2)
  assert.deepEqual(await worker.handleRequest(kill), { killed: false })
})
