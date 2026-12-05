import assert from 'node:assert/strict'
import test from 'node:test'
import {
  TerminalSupervisorProcesses,
  type ManagedProcessHandle
} from '../src/main/terminal/terminal-supervisor-processes'
import { holdEventLoopForTests } from './helpers/holdEventLoop'

holdEventLoopForTests()

type TerminateOptions = Parameters<ManagedProcessHandle['terminate']>[0]

class FakeProcess implements ManagedProcessHandle {
  state = 'running'
  throwStatus = false
  descendants: FakeProcess[] = []
  calls: TerminateOptions[] = []
  terminateImpl: () => Promise<unknown> = () => Promise.resolve(true)

  constructor(readonly pid: number) {}

  status(): string {
    if (this.throwStatus) throw new Error('status unavailable')
    return this.state
  }

  children(): FakeProcess[] {
    return this.descendants
  }

  terminate(options: TerminateOptions): Promise<unknown> {
    this.calls.push(options)
    return this.terminateImpl()
  }
}

function harness(
  root: FakeProcess,
  budgets?: { user: number; quit: number },
  now?: () => number
): {
  supervisor: TerminalSupervisorProcesses
  lookups: number[]
  diagnostics: string[]
} {
  const lookups: number[] = []
  const diagnostics: string[] = []
  const supervisor = new TerminalSupervisorProcesses({
    fromPid: (pid) => {
      lookups.push(pid)
      return pid === root.pid ? root : null
    },
    isRunning: (processRef) => processRef.status() === 'running',
    diagnostic: (message) => diagnostics.push(message),
    terminationBudgetMs: budgets,
    now
  })
  return { supervisor, lookups, diagnostics }
}

const register = (supervisor: TerminalSupervisorProcesses, pid: number): Promise<unknown> =>
  supervisor.handleRequest({ id: 'register', type: 'register', terminalId: 'terminal_1', pid })
const terminate = (
  supervisor: TerminalSupervisorProcesses,
  mode: 'user' | 'quit' = 'user'
): Promise<unknown> =>
  supervisor.handleRequest({ id: 'terminate', type: 'terminate', terminalId: 'terminal_1', mode })
const forget = (supervisor: TerminalSupervisorProcesses): Promise<unknown> =>
  supervisor.handleRequest({ id: 'forget', type: 'forget', terminalId: 'terminal_1' })

function deferred(): { promise: Promise<boolean>; resolve: (value: boolean) => void } {
  let resolve!: (value: boolean) => void
  const promise = new Promise<boolean>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('lost native acknowledgement uses the same in-flight handle and releases bounded observers', async () => {
  const root = new FakeProcess(42)
  root.terminateImpl = () => new Promise(() => undefined)
  const { supervisor, lookups, diagnostics } = harness(root, { user: 20, quit: 10 })
  await register(supervisor, root.pid)
  const start = performance.now()
  const result = { allExited: false, survivors: [42] }
  assert.deepEqual(
    await Promise.all([
      terminate(supervisor),
      terminate(supervisor),
      supervisor.terminateAll('quit')
    ]),
    [result, result, result]
  )
  assert.ok(
    performance.now() - start < 500,
    'native promises did not settle, but local waiters did'
  )
  assert.deepEqual(lookups, [42])
  assert.equal(root.calls.length, 1)
  assert.ok(diagnostics.length > 0)
  // Verify the memory invariant directly: sequential timed-out retries cannot append
  // indefinitely to an unresolved native Promise or retain its expired observers.
  const attempts = (
    supervisor as unknown as {
      nativeTerminations: WeakMap<ManagedProcessHandle, { observers: Set<() => void> }>
    }
  ).nativeTerminations
  for (let retry = 0; retry < 4; retry += 1) {
    assert.deepEqual(await terminate(supervisor, 'quit'), result)
    assert.equal(attempts.get(root)?.observers.size, 0)
  }
  assert.equal(root.calls.length, 1)
  await assert.rejects(forget(supervisor), /termination could not be confirmed/)
  await assert.rejects(register(supervisor, root.pid), /already registered/)
})

test('late native settlement allows a fresh attempt, but only actual handle status confirms exit', async () => {
  const root = new FakeProcess(42)
  const gate = deferred()
  root.terminateImpl = () => gate.promise
  const { supervisor } = harness(root, { user: 20, quit: 10 })
  await register(supervisor, root.pid)
  const survivors = { allExited: false, survivors: [42] }
  assert.deepEqual(await terminate(supervisor), survivors)
  gate.resolve(true)
  await new Promise<void>((resolve) => setImmediate(resolve))
  root.terminateImpl = () => Promise.resolve(true)
  assert.deepEqual(await terminate(supervisor), survivors)
  assert.equal(root.calls.length, 2)
  await assert.rejects(forget(supervisor), /termination could not be confirmed/)
  root.state = 'exited'
  assert.deepEqual(await terminate(supervisor), { allExited: true, survivors: [] })
  assert.equal(root.calls.length, 2)
  assert.deepEqual(await forget(supervisor), { forgotten: true })
  assert.deepEqual(await forget(supervisor), { forgotten: false })
})

test('retained descendants remain owned after the root exits; unknown status is not confirmation', async () => {
  const root = new FakeProcess(42)
  const child = new FakeProcess(43)
  root.descendants = [child]
  child.throwStatus = true
  child.terminateImpl = () => Promise.reject(new Error('native failed'))
  const { supervisor, lookups } = harness(root, { user: 20, quit: 10 })
  await register(supervisor, root.pid)
  supervisor.refresh()
  root.state = 'exited'
  root.descendants = []
  assert.deepEqual(await terminate(supervisor, 'quit'), { allExited: false, survivors: [43] })
  assert.equal(root.calls.length, 0)
  assert.equal(child.calls.length, 1)
  assert.deepEqual(lookups, [42])
  await assert.rejects(forget(supervisor), /termination could not be confirmed/)
  child.throwStatus = false
  child.state = 'exited'
  assert.deepEqual(await forget(supervisor), { forgotten: true })
})

test('fresh descendant wrappers keep an in-flight stable handle until its native status permits replacement', async () => {
  const root = new FakeProcess(42)
  root.terminateImpl = () => new Promise(() => undefined)
  type Identity = { state: string; statusUnknown: boolean; nativeCalls: number }
  const first: Identity = { state: 'running', statusUnknown: false, nativeCalls: 0 }
  const successor: Identity = { state: 'running', statusUnknown: false, nativeCalls: 0 }
  let discovered = first
  let wrappers = 0
  root.children = () => {
    const identity = discovered
    const wrapper = new FakeProcess(43)
    wrappers += 1
    wrapper.status = () => {
      if (identity.statusUnknown) throw new Error('status unavailable')
      return identity.state
    }
    wrapper.terminateImpl = () => {
      identity.nativeCalls += 1
      return new Promise(() => undefined)
    }
    return [wrapper]
  }
  const { supervisor, lookups } = harness(root, { user: 20, quit: 10 })
  await register(supervisor, root.pid)
  const running = { allExited: false, survivors: [42, 43] }
  for (let i = 0; i < 4; i += 1) {
    supervisor.refresh()
    assert.deepEqual(await terminate(supervisor, 'quit'), running)
  }
  assert.ok(wrappers >= 8, 'enumeration provided different Process wrappers each time')
  assert.equal(first.nativeCalls, 1)
  assert.equal(root.calls.length, 1)

  // Even if a current enumeration offers another handle with the same numeric
  // PID, unknown old status is not proof that the retained identity ended.
  first.statusUnknown = true
  discovered = successor
  assert.deepEqual(await terminate(supervisor, 'quit'), running)
  assert.equal(successor.nativeCalls, 0)
  await assert.rejects(forget(supervisor), /termination could not be confirmed/)

  // Once the stable retained handle reports exit, a new *observed descendant*
  // can be retained. Registration never performs a new PID lookup for children.
  first.statusUnknown = false
  first.state = 'exited'
  assert.deepEqual(await terminate(supervisor, 'quit'), running)
  assert.equal(successor.nativeCalls, 1)
  assert.deepEqual(lookups, [42])
})

test('production default root, descendant and quit native option budgets remain unchanged', async () => {
  const root = new FakeProcess(42)
  const child = new FakeProcess(43)
  root.descendants = [child]
  const { supervisor } = harness(root, undefined, () => 0)
  await register(supervisor, root.pid)
  assert.deepEqual(await terminate(supervisor), { allExited: false, survivors: [42, 43] })
  assert.deepEqual(root.calls, [{ group: true, gracefulMs: 2_000, timeoutMs: 2_800 }])
  assert.deepEqual(child.calls, [{ group: true, gracefulMs: 0, timeoutMs: 4_800 }])
  await supervisor.terminateAll('quit')
  assert.deepEqual(root.calls.at(-1), { group: true, gracefulMs: 900, timeoutMs: 400 })
  assert.deepEqual(child.calls.at(-1), { group: true, gracefulMs: 900, timeoutMs: 400 })
})
