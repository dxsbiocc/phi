import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { getOmpBridge } from '../src/main/agent/engine/omp-bridge'
import { agentRunCompletions } from '../src/main/agent/plan/execution/agent-run-completions'
import {
  RuntimeAgentSessionProxy,
  createRuntimeAgentSession,
  createRuntimeSessionManager
} from '../src/main/agent/runtime/runtime-adapter'
import { KernelEngineError } from '../src/main/agent/engine/kernel-session-support'

// The bridge spawns `bun`; without it there is no worker to talk to.
const hasBun = spawnSync('bun', ['--version']).status === 0
const FAKE_WORKER = join(process.cwd(), 'tests/helpers/fakeOmpWorker.mjs')

async function withFakeWorker<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'phi-recovery-'))
  const previous = {
    worker: process.env.PHI_OMP_WORKER_PATH,
    agentDir: process.env.PI_CODING_AGENT_DIR
  }
  process.env.PHI_OMP_WORKER_PATH = FAKE_WORKER
  process.env.PI_CODING_AGENT_DIR = dir
  try {
    return await run(dir)
  } finally {
    await getOmpBridge().stop()
    for (const [key, value] of [
      ['PHI_OMP_WORKER_PATH', previous.worker],
      ['PI_CODING_AGENT_DIR', previous.agentDir]
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

test(
  'aborting or disposing a session the worker lost is a no-op, not an error',
  { skip: !hasBun },
  async () => {
    await withFakeWorker(async (dir) => {
      const { session } = await createRuntimeAgentSession({
        noTools: true,
        cwd: dir,
        sessionManager: createRuntimeSessionManager(dir)
      })
      await assert.rejects(getOmpBridge().request('crash'))

      await session.abort()
      await session.dispose()
    })
  }
)

test(
  'disposing a runtime session abandons pending host-run completions',
  { skip: !hasBun },
  async () => {
    await withFakeWorker(async (dir) => {
      const { session } = await createRuntimeAgentSession({
        noTools: true,
        cwd: dir,
        sessionManager: createRuntimeSessionManager(dir)
      })
      const completion = agentRunCompletions.expect(session.runtimeSessionId, 'plan-step-run')

      await session.dispose()

      assert.deepEqual(await completion, {
        id: 'plan-step-run',
        state: 'cancelled',
        origin: 'host',
        error: 'Runtime session disposed',
        transportAbandoned: true
      })
    })
  }
)

test('explicit prompt recovers an interrupted session by disposing stale state and reconnecting, while passive calls stay fail-fast', async () => {
  let live = false
  let interruption: Error | undefined = new Error(
    'SSH connection timed out. Check the network and server status.'
  )
  let disposeCount = 0
  let recreateCalls = 0
  const promptedTexts: string[] = []

  const fakeEngine = {
    sessions: {
      has: () => live,
      interruption: () => interruption,
      dispose: async () => {
        disposeCount += 1
        interruption = undefined
        live = false
      },
      prompt: async ({ text }: { text: string }) => {
        promptedTexts.push(text)
        return { sessionFile: '/remote/linux/session.jsonl', isStreaming: false }
      },
      contextUsage: async () => ({ tokens: 10, contextWindow: 100, percent: 10 })
    },
    events: {
      onSessionEvent: () => () => undefined,
      onSessionState: () => () => undefined,
      onToolApproval: () => () => undefined,
      respondToolApproval: async () => undefined
    }
  }

  const session = new RuntimeAgentSessionProxy(
    fakeEngine as never,
    'sess-remote-1',
    createRuntimeSessionManager('/remote/project'),
    { sessionFile: '/remote/linux/session.jsonl' },
    [],
    async () => {
      recreateCalls += 1
      if (recreateCalls === 1) {
        // First retry while network is still down must surface the NEW error, not the stale timeout
        throw new Error('SSH connection refused')
      }
      live = true
      return { sessionFile: '/remote/linux/session.jsonl' }
    }
  )

  // Passive read stays fail-fast and does NOT trigger reconnect
  await assert.rejects(() => session.getContextUsage(), /SSH connection timed out/)
  assert.equal(disposeCount, 0)
  assert.equal(recreateCalls, 0)

  // First explicit prompt disposes stale interrupted binding and attempts a fresh reconnect
  await assert.rejects(() => session.prompt('继续'), /SSH connection refused/)
  assert.equal(disposeCount, 1)
  assert.equal(recreateCalls, 1)

  // Second explicit prompt retries cleanly once network is back and succeeds
  await session.prompt('继续')
  assert.equal(recreateCalls, 2)
  assert.deepEqual(promptedTexts, ['继续'])
})

test('explicit prompt does NOT silently steal control on NOT_CONTROLLER interruption', async () => {
  let disposeCount = 0
  let recreateCalls = 0
  const notController = new KernelEngineError(
    'NOT_CONTROLLER',
    'Another connection took over this remote kernel instance.'
  )

  const fakeEngine = {
    sessions: {
      has: () => false,
      interruption: () => notController,
      dispose: async () => {
        disposeCount += 1
      },
      prompt: async () => ({})
    },
    events: {
      onSessionEvent: () => () => undefined,
      onSessionState: () => () => undefined,
      onToolApproval: () => () => undefined,
      respondToolApproval: async () => undefined
    }
  }

  const session = new RuntimeAgentSessionProxy(
    fakeEngine as never,
    'sess-remote-2',
    createRuntimeSessionManager('/remote/project'),
    { sessionFile: '/remote/linux/session.jsonl' },
    [],
    async () => {
      recreateCalls += 1
      return {}
    }
  )

  await assert.rejects(() => session.prompt('继续'), /Another connection took over/)
  assert.equal(disposeCount, 0)
  assert.equal(recreateCalls, 0)

  // Wrapped NOT_CONTROLLER in Error.cause is also non-recoverable
  const wrapped = new Error('Kernel recovery failed', { cause: notController })
  const wrappedEngine = {
    ...fakeEngine,
    sessions: { ...fakeEngine.sessions, interruption: () => wrapped }
  }
  const wrappedSession = new RuntimeAgentSessionProxy(
    wrappedEngine as never,
    'sess-remote-2b',
    createRuntimeSessionManager('/remote/project'),
    { sessionFile: '/remote/linux/session.jsonl' },
    [],
    async () => {
      recreateCalls += 1
      return {}
    }
  )
  await assert.rejects(() => wrappedSession.prompt('继续'), /Kernel recovery failed/)
  assert.equal(recreateCalls, 0)
})

test('abort() and dispose() during in-flight prompt recovery cancel reconnect and clean up any late session', async () => {
  // 1. abort() cancels in-flight recovery via RuntimeSelectionControl.signal
  let abortSignalObserved = false
  let releaseRecreate!: () => void
  const recreateGate = new Promise<void>((resolve) => {
    releaseRecreate = resolve
  })
  const fakeEngine = {
    sessions: {
      has: () => false,
      interruption: () => new Error('SSH connection timed out'),
      dispose: async () => undefined,
      abort: async () => ({}),
      prompt: async () => ({})
    },
    events: {
      onSessionEvent: () => () => undefined,
      onSessionState: () => () => undefined,
      onToolApproval: () => () => undefined,
      respondToolApproval: async () => undefined
    }
  }
  const sessionA = new RuntimeAgentSessionProxy(
    fakeEngine as never,
    'sess-abort-recovery',
    createRuntimeSessionManager('/remote/project'),
    {},
    [],
    async (_cur, control) => {
      control?.signal?.addEventListener('abort', () => {
        abortSignalObserved = true
      })
      await recreateGate
      control?.assertCurrent()
      return {}
    }
  )
  const pendingPrompt = sessionA.prompt('继续')
  await Promise.resolve()
  await Promise.resolve()
  await sessionA.abort()
  releaseRecreate()
  await assert.rejects(() => pendingPrompt, /Session aborted/)
  assert.equal(abortSignalObserved, true)

  // 2. dispose() while recreate is resolving cleans up the newly created session instead of leaking it
  let lateDisposeCalls = 0
  let releaseLateRecreate!: () => void
  const lateGate = new Promise<void>((resolve) => {
    releaseLateRecreate = resolve
  })
  const lateEngine = {
    ...fakeEngine,
    sessions: {
      ...fakeEngine.sessions,
      dispose: async () => {
        lateDisposeCalls += 1
      }
    }
  }
  const sessionB = new RuntimeAgentSessionProxy(
    lateEngine as never,
    'sess-dispose-recovery',
    createRuntimeSessionManager('/remote/project'),
    {},
    [],
    async () => {
      await lateGate
      return { sessionFile: '/remote/linux/session.jsonl' }
    }
  )
  const pendingLatePrompt = sessionB.prompt('继续')
  await Promise.resolve()
  await Promise.resolve()
  await sessionB.dispose()
  releaseLateRecreate()
  await assert.rejects(() => pendingLatePrompt, /Runtime session disposed|会话已关闭/)
  assert.ok(
    lateDisposeCalls >= 2,
    `expected dispose before recreate AND cleanup after late resolve, got ${lateDisposeCalls}`
  )
})
