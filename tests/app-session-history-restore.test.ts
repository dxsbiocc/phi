import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgentEventReducerState } from '../src/renderer/src/lib/agentEventReducer'
import {
  cachedSessionHistoryHasStaleForegroundWork,
  shouldRestoreCachedSessionHistory,
  restoreIncompleteSessionHistoryIfIdle,
  deferIncompleteSessionHistoryRestore,
  type IncompleteSessionHistorySnapshot
} from '../src/renderer/src/lib/app-shell/sessionHistoryRestore'
import type { ChatItem } from '../src/renderer/src/types'

const partial = createAgentEventReducerState([{ id: 'notice', role: 'warning', content: 'done' }])
const defaults = {
  historyComplete: false,
  persistedRuntime: { status: 'idle', unreadKind: null } as const,
  pendingInteraction: false
}

test('a non-empty idle partial cache cannot hide the persisted history', () => {
  assert.equal(shouldRestoreCachedSessionHistory(partial, defaults), false)
  assert.equal(
    shouldRestoreCachedSessionHistory(partial, { ...defaults, historyComplete: true }),
    true
  )
  assert.equal(
    shouldRestoreCachedSessionHistory(createAgentEventReducerState(), {
      ...defaults,
      historyComplete: true
    }),
    false
  )
})

test('a partial live foreground or approval cache is retained without claiming completeness', () => {
  for (const status of ['running', 'needs_approval', 'needs_input'] as const) {
    assert.equal(
      shouldRestoreCachedSessionHistory(partial, {
        ...defaults,
        persistedRuntime: { status, unreadKind: null }
      }),
      true
    )
  }
  assert.equal(
    shouldRestoreCachedSessionHistory(partial, {
      ...defaults,
      liveRuntime: { status: 'running', unreadKind: null }
    }),
    true
  )
  assert.equal(
    shouldRestoreCachedSessionHistory(partial, { ...defaults, pendingInteraction: true }),
    true
  )
  assert.equal(shouldRestoreCachedSessionHistory(partial, defaults), false)
})

test('partial background child/shell work is protected after a foreground run finishes', () => {
  const completed = {
    ...defaults,
    persistedRuntime: { ...defaults.persistedRuntime, lastRunOutcome: 'completed' as const }
  }
  const jobs: ChatItem[] = [
    {
      id: 'child',
      role: 'agent_execution',
      agentName: 'Agent',
      task: 'Task',
      argsPreview: '',
      argsJson: '{}',
      status: 'running',
      steps: [],
      background: true
    },
    {
      id: 'shell',
      role: 'warning',
      content: 'echo test',
      shellJob: { jobId: 'job', command: 'echo test', state: 'running', output: '' }
    }
  ]
  for (const job of jobs) {
    assert.equal(
      shouldRestoreCachedSessionHistory(createAgentEventReducerState([job]), completed),
      true
    )
  }
})

test('an interrupted or failed run does not pin a stale streaming block forever', () => {
  const state = createAgentEventReducerState([
    { id: 'assistant-0', role: 'assistant', content: 'partial' }
  ])
  state.textBlockIds.set(0, 'assistant-0')
  assert.equal(shouldRestoreCachedSessionHistory(state, defaults), true)
  assert.equal(
    shouldRestoreCachedSessionHistory(state, {
      ...defaults,
      persistedRuntime: { status: 'idle', unreadKind: null, lastRunOutcome: 'interrupted' }
    }),
    false
  )
  assert.equal(
    shouldRestoreCachedSessionHistory(state, {
      ...defaults,
      persistedRuntime: { status: 'failed', unreadKind: 'failed', lastRunOutcome: 'failed' }
    }),
    false
  )
})

const settledRuntime = { status: 'idle', unreadKind: null, lastRunOutcome: 'completed' } as const
const settledIdentity = {
  phiSessionId: 'phi-1',
  path: 'phi-session:phi-1',
  cwd: '/p',
  sessionGeneration: 4
}
const storedCurrent = {
  ...settledIdentity,
  ...settledRuntime,
  permissionMode: 'auto' as const,
  messages: [
    { source: 'phi', type: 'user_message', eventId: 'stored-user', content: 'Original prompt' },
    {
      source: 'phi',
      type: 'assistant_message_finalized',
      eventId: 'stored-answer',
      content: 'Final answer'
    }
  ]
}

function restoreSnapshot(): IncompleteSessionHistorySnapshot {
  return { ...settledIdentity, state: partial, runtime: settledRuntime }
}

test('an incomplete active session is completed from authority after work settles without switching tabs', async () => {
  const settled = restoreSnapshot()
  let replacements: ChatItem[][] = []
  assert.equal(
    await restoreIncompleteSessionHistoryIfIdle({
      capture: () => settled,
      read: async () => storedCurrent,
      replace: (messages) => {
        replacements = [...replacements, messages]
      }
    }),
    true
  )
  assert.deepEqual(
    replacements.map((messages) => messages.map((item) => item.id)),
    [['stored-user', 'stored-answer']]
  )
})

test('the deferred restoration rejects a changed selection, runtime, transcript or blocked state', async () => {
  for (const changed of [
    { ...restoreSnapshot(), sessionGeneration: 5 },
    { ...restoreSnapshot(), path: 'other-session-path' },
    { ...restoreSnapshot(), runtime: { ...settledRuntime } },
    { ...restoreSnapshot(), state: createAgentEventReducerState() },
    null
  ]) {
    let snapshot: IncompleteSessionHistorySnapshot | null = restoreSnapshot()
    let replaced = false
    assert.equal(
      await restoreIncompleteSessionHistoryIfIdle({
        capture: () => snapshot,
        read: async () => {
          snapshot = changed
          return storedCurrent
        },
        replace: () => {
          replaced = true
        }
      }),
      false
    )
    assert.equal(replaced, false)
  }
})

test('a stale or unreadable authority result cannot overwrite the live partial transcript', async () => {
  const settled = restoreSnapshot()
  let replaced = false
  for (const result of [
    { ...storedCurrent, sessionGeneration: 9 },
    { ...storedCurrent, phiSessionId: 'phi-2' },
    { ...storedCurrent, status: 'running' as const },
    { ...storedCurrent, messages: undefined }
  ]) {
    assert.equal(
      await restoreIncompleteSessionHistoryIfIdle({
        capture: () => settled,
        read: async () => result,
        replace: () => {
          replaced = true
        }
      }),
      false
    )
  }
  assert.equal(
    await restoreIncompleteSessionHistoryIfIdle({
      capture: () => settled,
      read: async () => {
        throw new Error('IPC failure')
      },
      replace: () => {
        replaced = true
      }
    }),
    false
  )
  assert.equal(
    await restoreIncompleteSessionHistoryIfIdle({
      capture: () => null,
      read: async () => {
        throw new Error('ineligible read')
      },
      replace: () => {
        replaced = true
      }
    }),
    false
  )
  assert.equal(replaced, false)
})

test('idle partial child terminal notifications coalesce, unsubscribe before reading, and never retry on tokens', async () => {
  let listener: (() => void) | undefined
  let subscribes = 0
  let unsubscribes = 0
  let reads = 0
  let replacements = 0
  let settled: IncompleteSessionHistorySnapshot | null = null
  const close = deferIncompleteSessionHistoryRestore({
    isComplete: () => false,
    subscribe: (notify) => {
      subscribes++
      listener = notify
      return () => {
        unsubscribes++
        listener = undefined
      }
    },
    capture: () => settled,
    read: async () => {
      assert.equal(unsubscribes, 1, 'release the child-cache listener before reading')
      reads++
      return storedCurrent
    },
    replace: () => {
      replacements++
    }
  })
  assert.equal(subscribes, 1)
  assert.equal(reads, 0)
  const notify = listener!
  for (let i = 0; i < 1000; i++) notify()
  settled = restoreSnapshot() // visible state follows cache notification in the bridge
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(reads, 1)
  assert.equal(replacements, 1)
  for (let i = 0; i < 1000; i++) notify()
  close()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(reads, 1)
  assert.equal(unsubscribes, 1)
})

test('a disposed deferred authority read or a newly complete cache cannot trigger a replacement', async () => {
  const settled = restoreSnapshot()
  let resolve!: (value: typeof storedCurrent) => void
  let replacements = 0
  const close = deferIncompleteSessionHistoryRestore({
    isComplete: () => false,
    subscribe: () => {
      throw new Error('already settled')
    },
    capture: () => settled,
    read: () =>
      new Promise((done) => {
        resolve = done
      }),
    replace: () => {
      replacements++
    }
  })
  close()
  resolve(storedCurrent)
  await Promise.resolve()
  assert.equal(replacements, 0)
  let complete = false
  let notify!: () => void
  let reads = 0
  let unsubscribes = 0
  deferIncompleteSessionHistoryRestore({
    isComplete: () => complete,
    subscribe: (callback) => {
      notify = callback
      return () => {
        unsubscribes++
      }
    },
    capture: () => null,
    read: async () => {
      reads++
      return storedCurrent
    },
    replace: () => {
      replacements++
    }
  })
  complete = true
  notify()
  await Promise.resolve()
  assert.equal(unsubscribes, 1)
  assert.equal(reads, 0)
  assert.equal(replacements, 0)
})

test('a discarded idle authority read rearms once for a newer terminal snapshot, but unchanged failures do not loop', async () => {
  let snapshot = restoreSnapshot()
  let complete = false
  let reads = 0
  let replacements = 0
  let notify: (() => void) | undefined
  const close = deferIncompleteSessionHistoryRestore({
    isComplete: () => complete,
    subscribe: (callback) => {
      notify = callback
      return () => {
        notify = undefined
      }
    },
    capture: () => snapshot,
    read: async () => {
      reads++
      if (reads === 1) snapshot = { ...snapshot, state: createAgentEventReducerState() }
      return storedCurrent
    },
    replace: () => {
      replacements++
      complete = true
    }
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(reads, 2)
  assert.equal(replacements, 1)
  assert.equal(notify, undefined)
  close()

  reads = 0
  complete = false
  const stop = deferIncompleteSessionHistoryRestore({
    isComplete: () => false,
    subscribe: (callback) => {
      notify = callback
      return () => {
        notify = undefined
      }
    },
    capture: () => snapshot,
    read: async () => {
      reads++
      throw new Error('unavailable')
    },
    replace: () => assert.fail('failed read cannot replace')
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  const retryNotification = notify as (() => void) | undefined
  assert.ok(retryNotification)
  for (let i = 0; i < 1000; i++) retryNotification()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(reads, 1)
  stop()
})

test('a stale running ordinary tool in an idle partial cache does not block authority history restore', () => {
  const staleRunningTool: ChatItem = {
    id: 'tool-stale-1',
    role: 'tool',
    toolName: 'bash',
    argsPreview: 'ls',
    argsJson: '{"command":"ls"}',
    output: '',
    status: 'running'
  }
  const staleState = createAgentEventReducerState([staleRunningTool])
  assert.equal(
    shouldRestoreCachedSessionHistory(staleState, {
      ...defaults,
      persistedRuntime: { status: 'idle', unreadKind: null, lastRunOutcome: 'completed' }
    }),
    false
  )
})

test('a stale historyComplete cache with running foreground tool or terminal open stream is rejected when idle', () => {
  const idleCompleted = {
    ...defaults,
    historyComplete: true,
    persistedRuntime: { status: 'idle', unreadKind: null, lastRunOutcome: 'completed' as const }
  }
  const staleRunningTool: ChatItem = {
    id: 'tool-stale-complete',
    role: 'tool',
    toolName: 'bash',
    argsPreview: 'ls',
    argsJson: '{"command":"ls"}',
    output: '',
    status: 'running'
  }
  const staleToolState = createAgentEventReducerState([staleRunningTool])
  assert.equal(cachedSessionHistoryHasStaleForegroundWork(staleToolState, idleCompleted), true)
  assert.equal(shouldRestoreCachedSessionHistory(staleToolState, idleCompleted), false)
  // When foreground is genuinely running, the complete cache is still restored.
  assert.equal(
    shouldRestoreCachedSessionHistory(staleToolState, {
      ...idleCompleted,
      persistedRuntime: { status: 'running', unreadKind: null }
    }),
    true
  )

  const staleStreamingState = createAgentEventReducerState([
    { id: 'assistant-stale', role: 'assistant', content: 'partial' }
  ])
  staleStreamingState.textBlockIds.set(0, 'assistant-stale')
  assert.equal(cachedSessionHistoryHasStaleForegroundWork(staleStreamingState, idleCompleted), true)
  assert.equal(shouldRestoreCachedSessionHistory(staleStreamingState, idleCompleted), false)

  // If a live background shell job coexists with a stale foreground tool,
  // protect the live background row while flagging stale foreground work so
  // the caller downgrades historyComplete and reconciles once background settles.
  const mixedState = createAgentEventReducerState([
    staleRunningTool,
    {
      id: 'shell-live',
      role: 'warning',
      content: 'sleep 30',
      shellJob: { jobId: 'job-1', command: 'sleep 30', state: 'running', output: '' }
    }
  ])
  assert.equal(cachedSessionHistoryHasStaleForegroundWork(mixedState, idleCompleted), true)
  assert.equal(shouldRestoreCachedSessionHistory(mixedState, idleCompleted), true)
})
