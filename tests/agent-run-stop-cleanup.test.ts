import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import { KernelAgentRunCoordinator } from '../src/kernel/agent-runs/coordinator'
import type { KernelProtocolCore } from '../src/kernel/protocol'
import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import {
  AgentCancelledError,
  AgentTimeoutError,
  createAgentRunner,
  type AgentSessionLike
} from '../src/main/agent/agents/runner'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import { injectNativeToolAbortSignal } from '../src/main/agent/engine/in-process/native-tool-abort'

const BUN_CHILD_TEST_ENV = 'PHI_AGENT_RUN_STOP_CLEANUP_BUN_TEST'
const bunRuntime = 'Bun' in globalThis
const selectedBunTest = bunRuntime ? process.env[BUN_CHILD_TEST_ENV] : undefined

function bunIt(name: string, body: (context: TestContext) => void | Promise<void>): void {
  if (bunRuntime) {
    if (!selectedBunTest || selectedBunTest === name) test(name, body)
    return
  }
  test(name, () => {
    execFileSync(
      resolveBunExecutable(),
      ['test', '--timeout', '60000', fileURLToPath(import.meta.url), '--test-name-pattern', name],
      {
        cwd: resolve('.'),
        env: { ...process.env, [BUN_CHILD_TEST_ENV]: name },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  })
}

const ipcModule = bunRuntime ? await import('../src/main/agent/engine/in-process/ipc') : undefined
const sessionRuntimeModule = bunRuntime
  ? await import('../src/main/agent/engine/in-process/session-runtime')
  : undefined
const sessionStateModule = bunRuntime
  ? await import('../src/main/agent/engine/in-process/state')
  : undefined
const subagentsModule = bunRuntime
  ? await import('../src/main/agent/engine/in-process/subagents')
  : undefined
const toolSupportModule = bunRuntime
  ? await import('../src/main/agent/engine/in-process/tool-support')
  : undefined

function makeFakeSpecialistSession(options: {
  onCancelAll?: (filter: unknown, reason: unknown) => void
  onAbort?: () => void
}): {
  session: AgentSessionLike
  releasePrompt: () => void
} {
  let releasePrompt!: () => void
  const promptGate = new Promise<void>((resolvePrompt) => {
    releasePrompt = resolvePrompt
  })
  const session: AgentSessionLike = {
    subscribe: () => () => undefined,
    prompt: async () => {
      await promptGate
    },
    abort: async () => {
      options.onAbort?.()
      releasePrompt()
    },
    dispose: () => undefined,
    asyncJobManager: {
      cancelAll: (filter?: unknown, reason?: unknown) => {
        options.onCancelAll?.(filter, reason)
      }
    },
    getLastAssistantMessage: () => undefined
  }
  return { session, releasePrompt }
}

function makeAbortAwareTool(
  name: string,
  onSignal: (name: string, signal?: AbortSignal) => void
): {
  name: string
  execute: (id: string, args: unknown, signal?: AbortSignal) => { content: never[] }
} {
  return {
    name,
    execute: (_id, _args, signal) => {
      onSignal(name, signal)
      return { content: [] }
    }
  }
}

if (!bunRuntime) {
  test('KernelAgentRunCoordinator.stop cancels agent-run interactions before worker stop resolves', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'phi-coord-stop-'))
    const order: string[] = []
    const cancelled: Array<{ sessionId: string; agentRunId: string; reason: string }> = []
    let resolveWorkerStop!: (value: { ok: boolean }) => void
    const workerStop = new Promise<{ ok: boolean }>((res) => {
      resolveWorkerStop = res
    })
    const coordinator = new KernelAgentRunCoordinator(
      dir,
      async (method) => {
        order.push(`worker:${method}`)
        return workerStop
      },
      () => undefined
    )
    coordinator.bind({
      cancelAgentRunInteractions(sessionId: string, agentRunId: string, reason: string) {
        order.push(`cancel:${sessionId}:${agentRunId}`)
        cancelled.push({ sessionId, agentRunId, reason })
      }
    } as unknown as KernelProtocolCore)

    try {
      const pending = coordinator.stop('session-1', 'run_2')
      assert.deepEqual(cancelled, [
        { sessionId: 'session-1', agentRunId: 'run_2', reason: 'agent run stopped' }
      ])
      assert.deepEqual(order, ['cancel:session-1:run_2', 'worker:agentRun.stop'])
      resolveWorkerStop({ ok: true })
      assert.deepEqual(await pending, { ok: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('createAgentRunner cancels asyncJobManager before abort on signal cancel and tolerates failures', async () => {
    const order: string[] = []
    const { session } = makeFakeSpecialistSession({
      onCancelAll: (filter, reason) => {
        order.push(`cancelAll:${String(filter)}:${String(reason)}`)
        throw new Error('manager failed')
      },
      onAbort: () => {
        order.push('abort')
      }
    })
    const run = createAgentRunner({
      agent: 'Analyst',
      createSession: async () => session
    })
    const controller = new AbortController()
    const promise = run({ task: 'long task', signal: controller.signal })
    await new Promise((res) => setTimeout(res, 10))
    controller.abort()

    await assert.rejects(promise, AgentCancelledError)
    assert.deepEqual(order, ['cancelAll:undefined:Agent run cancelled', 'abort'])
  })

  test('createAgentRunner cancels asyncJobManager before abort on timeout', async () => {
    const order: string[] = []
    const { session } = makeFakeSpecialistSession({
      onCancelAll: (filter, reason) => {
        order.push(`cancelAll:${String(filter)}:${String(reason)}`)
      },
      onAbort: () => {
        order.push('abort')
      }
    })
    const run = createAgentRunner({
      agent: 'Analyst',
      timeoutMs: 25,
      createSession: async () => session
    })

    await assert.rejects(run({ task: 'slow task' }), AgentTimeoutError)
    assert.deepEqual(order, ['cancelAll:undefined:Agent run cancelled', 'abort'])
  })

  test('injectNativeToolAbortSignal wraps eval, python, skill_run, and deduplicated extra tools', () => {
    const owner = new AbortController()
    const seen = new Map<string, AbortSignal | undefined>()
    let bioCalls = 0
    const tools = new Map(
      ['bash', 'powershell', 'eval', 'python', 'skill_run', 'bio_script'].map((name) => [
        name,
        makeAbortAwareTool(name, (toolName, signal) => {
          if (toolName === 'bio_script') bioCalls += 1
          seen.set(toolName, signal)
        })
      ])
    )
    const session = { getToolByName: (name: string) => tools.get(name) }
    injectNativeToolAbortSignal(session, owner.signal, ['bash', 'bio_script', 'bio_script'])

    for (const [name, tool] of tools) {
      tool.execute(`call-${name}`, {}, undefined)
      assert.equal(seen.get(name), owner.signal, `${name} should receive owner signal`)
    }
    assert.equal(bioCalls, 1)
    owner.abort()
    for (const name of tools.keys()) {
      assert.equal(seen.get(name)?.aborted, true, `${name} signal should abort with owner`)
    }
  })
}

bunIt(
  'requestToolApproval tracks scopes and cancelPendingToolApprovals filters by session and agentRunId',
  async () => {
    const { setWorkerOutbound } = ipcModule!
    const { pendingToolApprovals, pendingToolApprovalScopes } = sessionStateModule!
    const { requestToolApproval, cancelPendingToolApprovals } = toolSupportModule!

    const emitted: Array<{ requestId: string; agentRunId?: string }> = []
    setWorkerOutbound({
      send: () => undefined,
      event: (name, payload) => {
        const record = payload as { requestId?: string; agentRunId?: string } | undefined
        if (name === 'toolApproval' && record?.requestId) {
          emitted.push({ requestId: record.requestId, agentRunId: record.agentRunId })
        }
      },
      hostRequest: async () => undefined
    })

    const run1Approval = requestToolApproval('sess-a', { toolName: 'bash' }, 'run_1')
    const run2Approval = requestToolApproval('sess-a', { toolName: 'bash' }, 'run_2')
    const mainApproval = requestToolApproval('sess-a', { toolName: 'bash' })
    const otherSessionApproval = requestToolApproval('sess-b', { toolName: 'bash' }, 'run_1')

    assert.equal(emitted.length, 4)
    assert.equal(pendingToolApprovalScopes.size >= 4, true)

    // Normal resolution removes scope entry too.
    const resolveMain = pendingToolApprovals.get(emitted[2].requestId)
    assert.ok(resolveMain)
    pendingToolApprovals.delete(emitted[2].requestId)
    resolveMain(null)
    assert.equal(await mainApproval, null)
    assert.equal(pendingToolApprovalScopes.has(emitted[2].requestId), false)

    // Cancelling only run_1 in sess-a leaves run_2 and sess-b intact.
    assert.equal(
      cancelPendingToolApprovals({
        sessionId: 'sess-a',
        agentRunId: 'run_1',
        reason: 'Agent run stopped'
      }),
      1
    )
    assert.deepEqual(await run1Approval, { block: true, reason: 'Agent run stopped' })
    assert.equal(pendingToolApprovals.has(emitted[1].requestId), true)
    assert.equal(pendingToolApprovals.has(emitted[3].requestId), true)

    // Cancelling entire sess-a clears run_2 but keeps sess-b.
    assert.equal(cancelPendingToolApprovals({ sessionId: 'sess-a', reason: 'Session aborted' }), 1)
    assert.deepEqual(await run2Approval, { block: true, reason: 'Session aborted' })
    assert.equal(pendingToolApprovals.has(emitted[3].requestId), true)

    // Clean up remaining sess-b approval.
    assert.equal(cancelPendingToolApprovals({ sessionId: 'sess-b', reason: 'cleanup' }), 1)
    assert.deepEqual(await otherSessionApproval, { block: true, reason: 'cleanup' })
  }
)

bunIt(
  'controlSessionAgentRun stop immediately unblocks a specialist stuck in tool approval',
  async () => {
    const { setWorkerOutbound } = ipcModule!
    const { sessions } = sessionStateModule!
    const { controlSessionAgentRun } = subagentsModule!
    const { requestToolApproval } = toolSupportModule!

    setWorkerOutbound({
      send: () => undefined,
      event: () => undefined,
      hostRequest: async () => undefined
    })
    const sessionId = 'stop-unblocks-approval'
    const registry = new AgentRunRegistry()
    let approvalOutcome: unknown

    const started = registry.launch({
      agent: 'Analyst',
      task: 'blocked task',
      background: true,
      runner: async (req) => {
        approvalOutcome = await requestToolApproval(sessionId, { toolName: 'bash' }, req.runId)
        if (req.signal?.aborted) throw new AgentCancelledError('Analyst')
        return { text: 'unexpected', toolCalls: 0 }
      }
    })

    sessions.set(sessionId, {
      agentDir: tmpdir(),
      agentRuns: registry,
      result: { session: {} } as never
    })

    try {
      await new Promise((res) => setTimeout(res, 15))
      await controlSessionAgentRun('stop', { sessionId, runId: started.id })
      const waited = await registry.wait([started.id], { timeoutMs: 2_000 })
      assert.equal(waited.timedOut, false)
      assert.equal(waited.runs[0]?.state, 'cancelled')
      assert.deepEqual(approvalOutcome, { block: true, reason: 'Agent run stopped' })
    } finally {
      sessions.delete(sessionId)
    }
  }
)

bunIt(
  'abortSession and disposeSession cancel pending approvals and asyncJobManager jobs safely',
  async () => {
    const { setWorkerOutbound } = ipcModule!
    const { abortSession, disposeSession } = sessionRuntimeModule!
    const { sessions, pendingToolApprovals } = sessionStateModule!
    const { requestToolApproval, cancelPendingToolApprovals } = toolSupportModule!

    setWorkerOutbound({
      send: () => undefined,
      event: () => undefined,
      hostRequest: async () => undefined
    })
    const abortOrder: string[] = []
    const disposeOrder: string[] = []

    const makeSessionEntry = (
      order: string[],
      throwOnCancelAll: boolean
    ): Record<string, unknown> => ({
      agentDir: tmpdir(),
      result: {
        session: {
          sessionFile: undefined,
          messages: [],
          thinkingLevel: 'high',
          model: { provider: 'fixture', id: 'fixture', name: 'fixture', input: ['text'] },
          sessionManager: { getCwd: () => '/tmp' },
          asyncJobManager: {
            cancelAll: (_filter?: unknown, reason?: unknown) => {
              order.push(`cancelAll:${String(reason)}`)
              if (throwOnCancelAll) throw new Error('boom')
            }
          },
          abort: async () => {
            order.push('abort')
          },
          dispose: async () => {
            order.push('dispose')
          }
        }
      }
    })

    sessions.set('sess-abort', makeSessionEntry(abortOrder, true) as never)
    sessions.set('sess-dispose', makeSessionEntry(disposeOrder, false) as never)

    try {
      const abortApproval = requestToolApproval('sess-abort', { toolName: 'bash' })
      const disposeApproval = requestToolApproval('sess-dispose', { toolName: 'bash' }, 'run_9')
      const unrelatedApproval = requestToolApproval('sess-other', { toolName: 'bash' })

      await abortSession({ sessionId: 'sess-abort' })
      assert.deepEqual(await abortApproval, { block: true, reason: 'Session aborted' })
      assert.deepEqual(abortOrder, ['cancelAll:Session aborted', 'abort'])
      assert.equal(pendingToolApprovals.size >= 2, true)

      await disposeSession({ sessionId: 'sess-dispose' })
      assert.deepEqual(await disposeApproval, { block: true, reason: 'Session disposed' })
      assert.deepEqual(disposeOrder, ['cancelAll:Session disposed', 'dispose'])

      assert.equal(cancelPendingToolApprovals({ sessionId: 'sess-other', reason: 'done' }), 1)
      assert.deepEqual(await unrelatedApproval, { block: true, reason: 'done' })
    } finally {
      sessions.delete('sess-abort')
      sessions.delete('sess-dispose')
    }
  }
)
