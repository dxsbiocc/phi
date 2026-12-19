import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  sessionHasPendingAsyncWork as inProcessHasPendingAsyncWork,
  toOmpTodoPhases
} from '../src/main/agent/engine/in-process/common'
import {
  asLocalAgentSession,
  sessionHasPendingAsyncWork as rpcHasPendingAsyncWork
} from '../src/main/agent/engine/phi-extension/lib/common'
import { reconcileTodoPhases } from '../src/main/agent/engine/phi-extension/extensions/todo-compat'
import {
  clearSessionBackgroundJobToolCalls,
  installProcessOwnershipToolWrapper,
  lookupBackgroundJobToolCallId
} from '../src/main/agent/engine/phi-extension/extensions/process-ownership'
import { unwrapOsSandboxBashCommand } from '../src/main/agent/engine/phi-extension/lib/process-ownership-headers'
import { displayShellJobCommand } from '../src/main/agent/engine/in-process/process-cleanup'
import { persistSessionEvent } from '../src/main/agent/session/session-event-persistence'
import { shouldRefreshContextUsageForEvent } from '../src/renderer/src/features/chat/hooks/useContextUsage'
import {
  createAgentEventReducerState,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'

test('asLocalAgentSession accepts main and worker local sessions and rejects cross-thread proxies', () => {
  const mainSession = { instanceKey: 'main:1', sessionManager: {} }
  const workerSession = { instanceKey: 'worker-1:42', sessionManager: {} }
  const remoteProxy = { instanceKey: 'worker-1:42', home: 'worker-1' }
  const peerProxy = { instanceKey: 'main:1', home: 'main' }

  assert.equal(asLocalAgentSession(mainSession), mainSession)
  assert.equal(asLocalAgentSession(workerSession), workerSession)
  assert.equal(asLocalAgentSession(remoteProxy), undefined)
  assert.equal(asLocalAgentSession(peerProxy), undefined)
  assert.equal(asLocalAgentSession(null), undefined)
})

test('sessionHasPendingAsyncWork detects running jobs and pending deliveries even when hasWakeAfterTurn is false', () => {
  for (const check of [inProcessHasPendingAsyncWork, rpcHasPendingAsyncWork]) {
    assert.equal(
      check({
        asyncJobManager: {
          getRunningJobs: () => [{ id: 'bg-1' }],
          hasPendingDeliveries: () => false
        },
        hasWakeAfterTurn: () => false
      }),
      true
    )
    assert.equal(
      check({
        asyncJobManager: {
          getRunningJobs: () => [],
          hasPendingDeliveries: () => true
        },
        hasWakeAfterTurn: () => false
      }),
      true
    )
    assert.equal(
      check({
        asyncJobManager: {
          getRunningJobs: () => [],
          hasPendingDeliveries: () => false
        },
        hasWakeAfterTurn: () => false
      }),
      false
    )
    assert.equal(
      check({
        asyncJobManager: {
          getRunningJobs: () => [],
          hasPendingDeliveries: () => false
        },
        hasWakeAfterTurn: () => true
      }),
      true
    )
  }
})

test('toOmpTodoPhases + reconcileTodoPhases preserve blocked status and blocker across round-trips', () => {
  const initial = [
    {
      name: 'Tasks',
      tasks: [
        {
          content: 'Wait for cluster approval',
          status: 'blocked' as const,
          blocker: 'Quota limit'
        },
        { content: 'Wait without details', status: 'blocked' as const },
        { content: 'Run pipeline', status: 'pending' as const }
      ]
    }
  ]

  const ompPhases = toOmpTodoPhases(initial)
  assert.equal(ompPhases[0]?.tasks[0]?.status, 'pending')
  assert.equal(ompPhases[0]?.tasks[0]?.details, 'Blocked: Quota limit')
  assert.equal(ompPhases[0]?.tasks[1]?.details, 'Blocked')

  const next = reconcileTodoPhases(ompPhases, {
    merge: true,
    todos: [{ content: 'Run pipeline', status: 'in_progress' }]
  })
  assert.ok(next)
  assert.equal(next[0]?.tasks[0]?.status, 'blocked')
  assert.equal(next[0]?.tasks[0]?.blocker, 'Quota limit')
  assert.equal(next[0]?.tasks[1]?.status, 'blocked')
  assert.equal(next[0]?.tasks[1]?.blocker, undefined)
  assert.equal(next[0]?.tasks[2]?.status, 'in_progress')
})

test('syncLeasedMcpOnSession updates capability controller on tool removal and same-count replacement', () => {
  const bundledBun = resolve(process.cwd(), 'resources/runtime/bun/darwin-arm64/bun')
  const bunBin = process.env.PHI_BUN_PATH || (existsSync(bundledBun) ? bundledBun : 'bun')
  execFileSync(
    bunBin,
    [
      '--eval',
      `
      import assert from 'node:assert/strict'
      import { syncLeasedMcpOnSession } from './src/main/agent/engine/in-process/mcp-profile.ts'

      const initial = [{ name: 'mcp__a__one' }, { name: 'mcp__b__two' }]
      const calls = []
      let activeTools = initial
      const controller = {
        setInitialLeasedMcp(tools) {
          calls.push(tools.map((t) => t.name))
          activeTools = tools
        },
        async syncLeasedMcp() {
          return undefined
        },
        getInitialActiveLeasedTools() {
          return activeTools
        }
      }

      const shrunk = [{ name: 'mcp__a__one' }]
      await syncLeasedMcpOnSession(
        { getTools: () => shrunk, setOnToolsChanged: () => undefined },
        initial,
        controller,
        async () => undefined
      )
      assert.deepEqual(calls[0], ['mcp__a__one'])

      const replaced = [{ name: 'mcp__a__one' }, { name: 'mcp__c__three' }]
      await syncLeasedMcpOnSession(
        { getTools: () => replaced, setOnToolsChanged: () => undefined },
        initial,
        controller,
        async () => undefined
      )
      assert.deepEqual(calls[1], ['mcp__a__one', 'mcp__c__three'])
      `
    ],
    { cwd: process.cwd(), stdio: 'pipe' }
  )
})

test('manual_compaction_end and agent_pause flow through persistence, context usage refresh, and renderer reducer', () => {
  const appended: Array<Record<string, unknown>> = []
  const run = {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    compactionReasons: new Map<string, string>(),
    policyDeniedFailureMessage: undefined,
    recordedFailureMessage: undefined,
    stoppingPermanentProviderError: false,
    cancelled: false
  } as never
  const deps = {
    storage: {
      appendSessionEvent: (_sid: string, event: Record<string, unknown>) => {
        appended.push(event)
        return event
      }
    },
    shared: {
      createdAtFromSummary: () => ({ createdAt: '2026-12-19T00:00:00.000Z' }),
      persistSdkShakeEvent: () => undefined
    }
  } as never

  persistSessionEvent(run, { type: 'manual_compaction_start', mode: 'compact' }, deps)
  const stored = persistSessionEvent(
    run,
    {
      type: 'manual_compaction_end',
      aborted: false,
      result: { summary: 'Compacted summary', firstKeptEntryId: 'entry-1', tokensBefore: 50000 },
      tokensAfter: 12000
    },
    deps
  )
  assert.equal(stored.type, 'context_compacted')
  assert.equal(stored.action, 'manual')
  assert.equal(stored.reason, 'compact')
  assert.equal(stored.tokensAfter, 12000)
  assert.equal(appended.length, 1)

  assert.equal(
    shouldRefreshContextUsageForEvent(
      { type: 'manual_compaction_end', phiSessionId: 'phi-1' },
      '/tmp/session.jsonl',
      'phi-1',
      1
    ),
    true
  )
  assert.equal(
    shouldRefreshContextUsageForEvent(
      { type: 'agent_pause', phiSessionId: 'phi-1' },
      '/tmp/session.jsonl',
      'phi-1',
      1
    ),
    true
  )

  const reduced = reduceAgentEventState(createAgentEventReducerState([]), {
    type: 'manual_compaction_end',
    aborted: false
  } as never)
  assert.equal(reduced.messages.length, 1)
  assert.equal(reduced.messages[0]?.role, 'warning')
  assert.deepEqual(reduced.messages[0]?.contextCompaction, { action: 'manual' })
})

test('installProcessOwnershipToolWrapper records bash background job toolCallId on streaming onUpdate before settle', async () => {
  const sessionId = 'test-bg-onupdate-session'
  clearSessionBackgroundJobToolCalls(sessionId)
  try {
    let resolveBash!: (value: unknown) => void
    const bashPromise = new Promise((resolve) => {
      resolveBash = resolve
    })
    const fakeTool = {
      name: 'bash',
      execute: (
        _id: string,
        _args: unknown,
        _signal: unknown,
        onUpdate?: (update: unknown) => void
      ) => {
        onUpdate?.({ details: { backgroundJobs: [{ id: 'bg-in-flight-1' }] } })
        return bashPromise
      }
    }
    const fakeSession = {
      getToolByName: (name: string) => (name === 'bash' ? fakeTool : undefined)
    } as never

    installProcessOwnershipToolWrapper(fakeSession, { sessionId })
    const pending = fakeTool.execute('call-123', { command: 'sleep 10 &' }, undefined, undefined)

    // Must already be recorded while bash is still running (before resolveBash)
    assert.equal(lookupBackgroundJobToolCallId(sessionId, 'bg-in-flight-1'), 'call-123')

    resolveBash({ content: [{ type: 'text', text: 'ok' }] })
    await pending
  } finally {
    clearSessionBackgroundJobToolCalls(sessionId)
  }
})

test('unwrapOsSandboxBashCommand and displayShellJobCommand strip single-quoted bwrap and sandbox-exec background wrappers', () => {
  const bwrapQuoted =
    `'bwrap' '--bind-try' '/tmp' '/tmp' '--die-with-parent' -- /bin/bash -c ` +
    `'__phi_sb_tmp="\${TMPDIR:-/tmp}"\nunset __phi_sb_tmp __phi_sb_cache\n` +
    `export PHI_OWNER_SESSION_ID='\\''sess-1'\\''\nexport PHI_OWNER_TOOL_CALL_ID='\\''tc-1'\\''\n` +
    `/bin/bash -c '\\''echo hi; sleep 30'\\''' &`
  assert.ok(
    unwrapOsSandboxBashCommand(bwrapQuoted).includes("export PHI_OWNER_SESSION_ID='sess-1'")
  )
  assert.equal(
    displayShellJobCommand({ process: { command: bwrapQuoted } }),
    "/bin/bash -c 'echo hi; sleep 30'"
  )

  const bwrapUnquoted =
    `/usr/bin/bwrap --bind-try /tmp /tmp -- /bin/bash -c ` +
    `'unset __phi_sb_tmp __phi_sb_cache\nexport PHI_OWNER_SESSION_ID='\\''sess-2'\\''\npython3 run.py' &`
  assert.ok(unwrapOsSandboxBashCommand(bwrapUnquoted).includes('python3 run.py'))
  assert.equal(displayShellJobCommand({ process: { command: bwrapUnquoted } }), 'python3 run.py')

  const seatbelt =
    `/usr/bin/sandbox-exec -p '(version 1)' /bin/bash -c ` +
    `'unset __phi_sb_tmp __phi_sb_cache\nexport PHI_OWNER_SESSION_ID='\\''sess-3'\\''\nsleep 30' &`
  assert.ok(unwrapOsSandboxBashCommand(seatbelt).includes('sleep 30'))
  assert.equal(displayShellJobCommand({ process: { command: seatbelt } }), 'sleep 30')
})
