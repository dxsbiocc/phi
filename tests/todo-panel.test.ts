import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createTodoCompatExtension,
  rewriteTodoInput
} from '../src/main/agent/engine/phi-extension/extensions/todo-compat'
import { todoToolDetailsFromResult } from '../src/main/agent/session/session-event-payload-projection'
import { persistSessionEvent } from '../src/main/agent/session/session-event-persistence'
import {
  chatItemsFromSessionMessages,
  extractTodoSnapshot,
  isTodoToolName
} from '../src/renderer/src/lib/chatItems'
import {
  isClosedTodoTask,
  latestTodoSnapshot,
  nextActionableTodoTask,
  todoProgress,
  todoStatusLabel
} from '../src/renderer/src/lib/todoPanel'
import type { ChatItem } from '../src/renderer/src/types'
import type { TodoSnapshot } from '../src/renderer/src/lib/todoTypes'

setUiLanguage('zh-CN')

test('isTodoToolName recognizes the todo tool only', () => {
  assert.equal(isTodoToolName('todo'), true)
  assert.equal(isTodoToolName('todowrite'), false)
  assert.equal(isTodoToolName('bash'), false)
})

test('extractTodoSnapshot reads the TodoToolDetails phases/op convention', () => {
  assert.deepEqual(
    extractTodoSnapshot({
      content: [{ type: 'text', text: 'Todo updated' }],
      details: {
        op: 'start',
        storage: 'session',
        phases: [
          {
            name: 'Foundation',
            tasks: [
              { content: 'Read the CSV', status: 'completed' },
              { content: 'Fit the model', status: 'in_progress' },
              { content: 'Plot residuals', status: 'pending' }
            ]
          }
        ]
      }
    }),
    {
      op: 'start',
      phases: [
        {
          name: 'Foundation',
          tasks: [
            { content: 'Read the CSV', status: 'completed' },
            { content: 'Fit the model', status: 'in_progress' },
            { content: 'Plot residuals', status: 'pending' }
          ]
        }
      ]
    }
  )
})

test('extractTodoSnapshot keeps a blocked task blocker note and drops malformed tasks', () => {
  const snapshot = extractTodoSnapshot({
    details: {
      phases: [
        {
          name: 'Foundation',
          tasks: [
            { content: 'Fetch upstream data', status: 'blocked', blocker: '等待数据库连接器修复' },
            { content: 'missing status' },
            { status: 'pending' },
            'not an object'
          ]
        }
      ]
    }
  })

  assert.deepEqual(snapshot, {
    phases: [
      {
        name: 'Foundation',
        tasks: [
          { content: 'Fetch upstream data', status: 'blocked', blocker: '等待数据库连接器修复' }
        ]
      }
    ]
  })
})

test('extractTodoSnapshot ignores results that carry no phases', () => {
  assert.equal(extractTodoSnapshot(undefined), undefined)
  assert.equal(extractTodoSnapshot({ content: [] }), undefined)
  assert.equal(extractTodoSnapshot({ details: { storage: 'session' } }), undefined)
})

function toolItem(overrides: Partial<Extract<ChatItem, { role: 'tool' }>> = {}): ChatItem {
  return {
    id: 'call-1',
    role: 'tool',
    toolName: 'bash',
    argsPreview: '',
    argsJson: '',
    output: '',
    status: 'done',
    ...overrides
  }
}

const snapshotA: TodoSnapshot = {
  op: 'init',
  phases: [
    {
      name: 'Foundation',
      tasks: [
        { content: 'Read the CSV', status: 'pending' },
        { content: 'Fit the model', status: 'pending' }
      ]
    }
  ]
}

const snapshotB: TodoSnapshot = {
  op: 'start',
  phases: [
    {
      name: 'Foundation',
      tasks: [
        { content: 'Read the CSV', status: 'completed' },
        { content: 'Fit the model', status: 'in_progress' }
      ]
    }
  ]
}

test('latestTodoSnapshot returns the most recent todo call, not an earlier one', () => {
  const items: ChatItem[] = [
    toolItem({ id: 'call-1', toolName: 'todo', todo: snapshotA }),
    toolItem({ id: 'call-2', toolName: 'read' }),
    toolItem({ id: 'call-3', toolName: 'todo', todo: snapshotB })
  ]

  assert.deepEqual(latestTodoSnapshot(items), snapshotB)
})

test('latestTodoSnapshot ignores a running todo call that has not attached a snapshot yet', () => {
  const items: ChatItem[] = [
    toolItem({ id: 'call-1', toolName: 'todo', todo: snapshotA }),
    toolItem({ id: 'call-2', toolName: 'todo', status: 'running' })
  ]

  assert.deepEqual(latestTodoSnapshot(items), snapshotA)
})

test('latestTodoSnapshot returns undefined when the conversation has no todo calls', () => {
  assert.equal(latestTodoSnapshot([toolItem({ toolName: 'read' })]), undefined)
  assert.equal(latestTodoSnapshot([]), undefined)
})

test('todoProgress counts completed/abandoned as closed and totals every task', () => {
  const snapshot: TodoSnapshot = {
    phases: [
      {
        name: 'Foundation',
        tasks: [
          { content: 'a', status: 'completed' },
          { content: 'b', status: 'abandoned' },
          { content: 'c', status: 'in_progress' },
          { content: 'd', status: 'pending' },
          { content: 'e', status: 'blocked' }
        ]
      }
    ]
  }

  assert.deepEqual(todoProgress(snapshot), {
    total: 5,
    completed: 2,
    currentTask: { content: 'c', status: 'in_progress' }
  })
})

test('nextActionableTodoTask prefers the in-progress task over the first pending one', () => {
  assert.deepEqual(nextActionableTodoTask(snapshotB.phases), {
    content: 'Fit the model',
    status: 'in_progress'
  })
  assert.deepEqual(nextActionableTodoTask(snapshotA.phases), {
    content: 'Read the CSV',
    status: 'pending'
  })
})

test('isClosedTodoTask treats only completed and abandoned as settled', () => {
  assert.equal(isClosedTodoTask({ content: 'a', status: 'completed' }), true)
  assert.equal(isClosedTodoTask({ content: 'a', status: 'abandoned' }), true)
  assert.equal(isClosedTodoTask({ content: 'a', status: 'pending' }), false)
  assert.equal(isClosedTodoTask({ content: 'a', status: 'in_progress' }), false)
  assert.equal(isClosedTodoTask({ content: 'a', status: 'blocked' }), false)
})

test('todoStatusLabel covers every TodoTaskStatus', () => {
  assert.equal(todoStatusLabel('pending'), '待办')
  assert.equal(todoStatusLabel('in_progress'), '进行中')
  assert.equal(todoStatusLabel('completed'), '已完成')
  assert.equal(todoStatusLabel('abandoned'), '已放弃')
  assert.equal(todoStatusLabel('blocked'), '已阻塞')
})

test('latestTodoSnapshot ignores errored todo calls so failed retries do not hide existing progress', () => {
  const items: ChatItem[] = [
    toolItem({ id: 'call-1', toolName: 'todo', todo: snapshotB }),
    toolItem({
      id: 'call-2',
      toolName: 'todo',
      status: 'error',
      todo: { phases: [] }
    })
  ]

  assert.deepEqual(latestTodoSnapshot(items), snapshotB)
})

test('persistSessionEvent stores todo details so restored sessions keep the todo panel state', () => {
  const persistedEvents: Array<Record<string, unknown>> = []
  const run = {
    phiSessionId: 'session-1',
    runId: 'run-1',
    thinkingBlocks: new Map<number, string>(),
    thinkingBlockStartedAtMs: new Map<number, number>(),
    compactionReasons: new Map<string, string>(),
    sdkToolCallIds: new Set<string>(),
    browserSdkToolCallIds: new Set<string>(),
    persistedToolCallIds: new Set<string>(),
    agentToolCallIds: new Set<string>(),
    pendingProviderToolCalls: new Map<
      string,
      { toolName: string; args: unknown; createdAt?: string }
    >()
  }
  const deps = {
    shared: {
      createdAtFromSummary: () => ({ createdAt: '2026-12-05T20:00:00.000Z' }),
      recordUsage: () => {},
      touchSessionActivity: () => {}
    },
    storage: {
      toolOutputInlineLimit: 4096,
      appendSessionEvent: (_sessionId: string, event: Record<string, unknown>) => {
        persistedEvents.push(event)
      },
      persistToolOutput: (_sessionId: string, input: { output: string }) => ({
        outputPreview: input.output,
        outputBytes: Buffer.byteLength(input.output, 'utf8'),
        truncated: false
      })
    }
  }

  const todoResult = {
    content: [{ type: 'text', text: 'Active phase 1/1 "Tasks" (0/2).' }],
    details: {
      op: 'init',
      storage: 'session',
      phases: snapshotA.phases
    }
  }
  assert.deepEqual(todoToolDetailsFromResult(todoResult), snapshotA)

  persistSessionEvent(
    run,
    {
      type: 'tool_execution_start',
      toolCallId: 'call-todo-1',
      toolName: 'todo',
      args: { op: 'init', items: ['Read the CSV', 'Fit the model'] }
    },
    deps as never
  )
  persistSessionEvent(
    run,
    {
      type: 'tool_execution_end',
      toolCallId: 'call-todo-1',
      toolName: 'todo',
      result: todoResult,
      isError: false
    },
    deps as never
  )

  const completedEvent = persistedEvents.find((event) => event.type === 'tool_call_completed')
  assert.deepEqual(completedEvent?.details, snapshotA)

  const restored = chatItemsFromSessionMessages(
    persistedEvents.map((event) => ({ source: 'phi', ...event }))
  )
  assert.deepEqual(latestTodoSnapshot(restored), snapshotA)
})

test('rewriteTodoInput translates initial TodoWrite-style todos payloads into OMP init ops', () => {
  assert.deepEqual(
    rewriteTodoInput({
      todos: [
        { content: 'Inspect workspace, rules, and data files', status: 'in_progress' },
        { content: 'Compute sample similarity', status: 'pending' },
        { content: 'Compute sample similarity', status: 'pending' }
      ]
    }),
    {
      op: 'init',
      items: ['Inspect workspace, rules, and data files', 'Compute sample similarity']
    }
  )

  // Settled statuses must not be rewritten to init (which would reset completed tasks).
  assert.equal(
    rewriteTodoInput({
      todos: [
        { content: 'Inspect workspace', status: 'completed' },
        { content: 'Compute sample similarity', status: 'in_progress' }
      ]
    }),
    undefined
  )

  // Native op calls pass through unchanged.
  assert.equal(rewriteTodoInput({ op: 'init', items: ['Step 1'] }), undefined)
})

test('createTodoCompatExtension rewrites todo calls only', () => {
  let handler: ((event: { toolName: string; input: unknown }) => unknown) | undefined
  createTodoCompatExtension()({
    on: (name: string, fn: (event: { toolName: string; input: unknown }) => unknown) => {
      if (name === 'tool_call') handler = fn
    }
  } as never)
  assert.ok(handler)
  assert.deepEqual(handler({ toolName: 'todo', input: { todos: [{ content: 'Step 1' }] } }), {
    input: { op: 'init', items: ['Step 1'] }
  })
  assert.equal(handler({ toolName: 'read', input: { todos: [{ content: 'Step 1' }] } }), undefined)
})
