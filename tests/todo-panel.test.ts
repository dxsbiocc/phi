import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import { TodoListContent, TodoPillContent } from '../src/renderer/src/components/chat/TodoStepPanel'
import ToolCallCard from '../src/renderer/src/components/ToolCallCard'
import {
  countInitialTodoItems,
  createTodoCompatExtension,
  normalizeTodoOpAlias,
  reconcileTodoPhases,
  refineEagerTodoPreludeMessages,
  rewriteTodoInput
} from '../src/main/agent/engine/phi-extension/extensions/todo-compat'
import { todoToolDetailsFromResult } from '../src/main/agent/session/session-event-payload-projection'
import { persistSessionEvent } from '../src/main/agent/session/session-event-persistence'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch
} from '../src/renderer/src/lib/agentEventReducer'
import {
  chatItemsFromSessionMessages,
  extractTodoSnapshot,
  isTodoToolName
} from '../src/renderer/src/lib/chatItems'
import {
  extractTodoSnapshotFromArgs,
  isClosedTodoTask,
  latestTodoSnapshot,
  nextActionableTodoTask,
  resolveTodoRunState,
  todoPillLabel,
  todoProgress,
  todoStatusLabel
} from '../src/renderer/src/lib/todoPanel'
import type { AgentEventSummary, ChatItem } from '../src/renderer/src/types'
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

test('todoPillLabel shows compact progress and stage instead of full task prose', () => {
  setUiLanguage('en')
  assert.equal(
    todoPillLabel({
      total: 5,
      completed: 0,
      currentTask: { content: 'Bring GSE151309 FASTQs to dense-complete', status: 'in_progress' }
    }),
    '0/5 · In progress'
  )
  assert.equal(
    todoPillLabel({
      total: 5,
      completed: 0,
      currentTask: { content: 'Queued task', status: 'pending' }
    }),
    '0/5 · To do'
  )
  assert.equal(todoPillLabel({ total: 5, completed: 2 }), '2/5 · Blocked')
  assert.equal(todoPillLabel({ total: 5, completed: 5 }), '5/5 · Completed')

  setUiLanguage('zh-CN')
  assert.equal(
    todoPillLabel({
      total: 5,
      completed: 1,
      currentTask: { content: '很长的任务描述', status: 'in_progress' }
    }),
    '1/5 · 进行中'
  )
  assert.equal(todoPillLabel({ total: 5, completed: 5 }), '5/5 · 已完成')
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

test('createTodoCompatExtension rewrites multi-item todo calls only and blocks 1-item initialization', () => {
  let handler: ((event: { toolName: string; input: unknown }) => unknown) | undefined
  createTodoCompatExtension()({
    on: (name: string, fn: (event: { toolName: string; input: unknown }) => unknown) => {
      if (name === 'tool_call') handler = fn
    }
  } as never)
  assert.ok(handler)
  assert.deepEqual(
    handler({
      toolName: 'todo',
      input: { todos: [{ content: 'Step 1' }, { content: 'Step 2' }] }
    }),
    {
      input: { op: 'init', items: ['Step 1', 'Step 2'] }
    }
  )
  const blockedTodoWrite = handler({
    toolName: 'todo',
    input: { todos: [{ content: 'Run single R version check' }] }
  }) as { block?: boolean; reason?: string }
  assert.equal(blockedTodoWrite.block, true)
  assert.match(blockedTodoWrite.reason ?? '', /single-step|1-item/i)

  const blockedNativeInit = handler({
    toolName: 'todo',
    input: { op: 'init', items: ['Delegate BulkRnaSeq to print DESeq2 version'] }
  }) as { block?: boolean; reason?: string }
  assert.equal(blockedNativeInit.block, true)

  const blockedMultiPhaseSingle = handler({
    toolName: 'todo',
    input: { op: 'init', list: [{ phase: 'Check', items: ['Print version'] }] }
  }) as { block?: boolean; reason?: string }
  assert.equal(blockedMultiPhaseSingle.block, true)

  assert.equal(handler({ toolName: 'read', input: { todos: [{ content: 'Step 1' }] } }), undefined)
})

function makePersistenceHarness(): {
  persistedEvents: Array<Record<string, unknown>>
  run: Parameters<typeof persistSessionEvent>[0]
  deps: Record<string, unknown>
} {
  const persistedEvents: Array<Record<string, unknown>> = []
  const run = {
    phiSessionId: 'session-cursor',
    runId: 'run-cursor-1',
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
      createdAtFromSummary: () => ({ createdAt: '2026-12-06T09:49:00.000Z' }),
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (value: unknown) => value
    },
    storage: {
      toolOutputInlineLimit: 4096,
      appendSessionEvent: (_sessionId: string, event: Record<string, unknown>) => {
        persistedEvents.push(event)
        return event
      },
      persistToolOutput: (_sessionId: string, input: { output: string }) => ({
        outputPreview: input.output,
        outputBytes: Buffer.byteLength(input.output, 'utf8'),
        truncated: false
      })
    }
  }
  return { persistedEvents, run, deps }
}

test('Cursor native todo where tool_execution_end precedes toolcall_start completes live and restores cleanly', () => {
  const { persistedEvents, run, deps } = makePersistenceHarness()
  const cursorTodos = [
    { content: 'Inspect anonymized data files and sample metadata', status: 'in_progress' },
    {
      content: 'Analyze Sample_02 vs others for disease-specific molecular signal',
      status: 'pending'
    }
  ]
  const expectedSnapshot: TodoSnapshot = {
    phases: [
      {
        name: 'Tasks',
        tasks: [
          { content: 'Inspect anonymized data files and sample metadata', status: 'in_progress' },
          {
            content: 'Analyze Sample_02 vs others for disease-specific molecular signal',
            status: 'pending'
          }
        ]
      }
    ]
  }
  const rawEvents: Array<Record<string, unknown>> = [
    { type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } },
    // Cursor's todoSync emits tool_execution_end synchronously without tool_execution_start,
    // which can beat toolcall_start through async stream wrappers and always precedes message_end.
    {
      type: 'tool_execution_end',
      toolCallId: 'cursor-todo-1',
      toolName: 'todo',
      result: {
        content: [{ type: 'text', text: '0/2 tasks completed' }],
        details: { phases: expectedSnapshot.phases, storage: 'session' }
      },
      isError: false
    },
    {
      type: 'message_update',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'cursor-todo-1',
            name: 'todo',
            arguments: { todos: cursorTodos }
          }
        ]
      },
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 0,
        partial: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'cursor-todo-1',
              name: 'todo',
              arguments: { todos: cursorTodos }
            }
          ]
        }
      }
    },
    {
      type: 'message_update',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'cursor-todo-1',
            name: 'todo',
            arguments: { todos: cursorTodos, merged: false }
          }
        ]
      },
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        partial: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'cursor-todo-1',
              name: 'todo',
              arguments: { todos: cursorTodos, merged: false }
            }
          ]
        }
      }
    },
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'cursor-agent',
        stopReason: 'stop',
        content: [
          {
            type: 'toolCall',
            id: 'cursor-todo-1',
            name: 'todo',
            arguments: { todos: cursorTodos, merged: false }
          }
        ],
        timestamp: 2
      }
    },
    {
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolCallId: 'cursor-todo-1',
        toolName: 'todo',
        content: [{ type: 'text', text: '0/2 tasks completed' }],
        details: { phases: expectedSnapshot.phases, storage: 'session' },
        isError: false,
        timestamp: 3
      }
    }
  ]

  const forwarded = rawEvents.map((event) =>
    persistSessionEvent(run, event as never, deps as never)
  ) as unknown as AgentEventSummary[]

  const liveState = reduceAgentEventBatch(createAgentEventReducerState(), forwarded)
  const liveTodo = liveState.messages.find(
    (item): item is Extract<ChatItem, { role: 'tool' }> =>
      item.role === 'tool' && item.id === 'cursor-todo-1'
  )
  assert.ok(liveTodo)
  assert.equal(liveTodo.status, 'done')
  assert.equal(liveTodo.output, '0/2 tasks completed')
  assert.match(liveTodo.argsJson, /Inspect anonymized data files/)
  assert.deepEqual(latestTodoSnapshot(liveState.messages), expectedSnapshot)

  const restored = chatItemsFromSessionMessages(
    persistedEvents.map((event) => ({ source: 'phi', ...event }))
  )
  const restoredTodo = restored.find(
    (item): item is Extract<ChatItem, { role: 'tool' }> =>
      item.role === 'tool' && item.id === 'cursor-todo-1'
  )
  assert.ok(restoredTodo)
  assert.equal(restoredTodo.status, 'done')
  assert.equal(restoredTodo.output, '0/2 tasks completed')
  assert.match(restoredTodo.argsJson, /Inspect anonymized data files/)
  assert.deepEqual(latestTodoSnapshot(restored), expectedSnapshot)
})

test('unmirrored Cursor todo ("Todo snapshot not mirrored") falls back to args.todos and supports merge updates', () => {
  const { persistedEvents, run, deps } = makePersistenceHarness()
  const initialTodos = [
    { content: 'Inspect anonymized data files', status: 'in_progress' },
    { content: 'Run differential analysis', status: 'pending' }
  ]
  const mergeTodos = [
    { content: 'Inspect anonymized data files', status: 'completed' },
    { content: 'Run differential analysis', status: 'in_progress' }
  ]

  const rawEvents: Array<Record<string, unknown>> = [
    // Call 1: tool_execution_end without details arrives BEFORE toolcall_start
    {
      type: 'tool_execution_end',
      toolCallId: 'cursor-unmirrored-1',
      toolName: 'todo',
      result: { content: [{ type: 'text', text: 'Todo snapshot not mirrored' }] },
      isError: false
    },
    {
      type: 'message_update',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'cursor-unmirrored-1',
            name: 'todo',
            arguments: { todos: initialTodos }
          }
        ]
      },
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        partial: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'cursor-unmirrored-1',
              name: 'todo',
              arguments: { todos: initialTodos }
            }
          ]
        }
      }
    },
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'cursor-agent',
        stopReason: 'stop',
        content: [
          {
            type: 'toolCall',
            id: 'cursor-unmirrored-1',
            name: 'todo',
            arguments: { todos: initialTodos }
          }
        ],
        timestamp: 2
      }
    },
    // Call 2: toolcall_start arrives BEFORE tool_execution_end without details, with merge: true
    {
      type: 'message_update',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'cursor-unmirrored-2',
            name: 'todo',
            arguments: { todos: mergeTodos, merge: true }
          }
        ]
      },
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 0,
        partial: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'cursor-unmirrored-2',
              name: 'todo',
              arguments: { todos: mergeTodos, merge: true }
            }
          ]
        }
      }
    },
    {
      type: 'tool_execution_end',
      toolCallId: 'cursor-unmirrored-2',
      toolName: 'todo',
      result: { content: [{ type: 'text', text: 'Todo snapshot not mirrored' }] },
      isError: false
    },
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'cursor-agent',
        stopReason: 'stop',
        content: [
          {
            type: 'toolCall',
            id: 'cursor-unmirrored-2',
            name: 'todo',
            arguments: { todos: mergeTodos, merge: true }
          }
        ],
        timestamp: 4
      }
    }
  ]

  const forwarded = rawEvents.map((event) =>
    persistSessionEvent(run, event as never, deps as never)
  ) as unknown as AgentEventSummary[]

  const liveState = reduceAgentEventBatch(createAgentEventReducerState(), forwarded)
  assert.deepEqual(latestTodoSnapshot(liveState.messages), {
    phases: [
      {
        name: 'Tasks',
        tasks: [
          { content: 'Inspect anonymized data files', status: 'completed' },
          { content: 'Run differential analysis', status: 'in_progress' }
        ]
      }
    ]
  })

  const restored = chatItemsFromSessionMessages(
    persistedEvents.map((event) => ({ source: 'phi', ...event }))
  )
  assert.deepEqual(latestTodoSnapshot(restored), {
    phases: [
      {
        name: 'Tasks',
        tasks: [
          { content: 'Inspect anonymized data files', status: 'completed' },
          { content: 'Run differential analysis', status: 'in_progress' }
        ]
      }
    ]
  })
})

test('provider toolResult todo completion without tool_execution_end and raw runtime restore both preserve snapshot', () => {
  const { persistedEvents, run, deps } = makePersistenceHarness()
  const rawEvents: Array<Record<string, unknown>> = [
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          {
            type: 'toolCall',
            id: 'provider-todo-1',
            name: 'todo',
            arguments: { todos: [{ content: 'Read the CSV', status: 'in_progress' }] }
          }
        ],
        timestamp: 1
      }
    },
    {
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolCallId: 'provider-todo-1',
        toolName: 'todo',
        content: [{ type: 'text', text: '0/1 tasks completed' }],
        details: { phases: snapshotB.phases, storage: 'session' },
        isError: false,
        timestamp: 2
      }
    }
  ]

  const forwarded = rawEvents.map((event) =>
    persistSessionEvent(run, event as never, deps as never)
  ) as unknown as AgentEventSummary[]

  const liveState = reduceAgentEventBatch(createAgentEventReducerState(), forwarded)
  assert.deepEqual(latestTodoSnapshot(liveState.messages), { phases: snapshotB.phases })

  const restored = chatItemsFromSessionMessages(
    persistedEvents.map((event) => ({ source: 'phi', ...event }))
  )
  assert.deepEqual(latestTodoSnapshot(restored), { phases: snapshotB.phases })

  // Raw runtime restore (no Phi timeline events)
  const runtimeRestored = chatItemsFromSessionMessages([
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'rt-todo-1', name: 'todo', arguments: { op: 'start' } }]
    },
    {
      role: 'toolResult',
      toolCallId: 'rt-todo-1',
      toolName: 'todo',
      content: [{ type: 'text', text: 'Todo updated' }],
      details: { op: 'start', phases: snapshotB.phases, storage: 'session' },
      isError: false
    }
  ])
  assert.deepEqual(latestTodoSnapshot(runtimeRestored), snapshotB)
})

test('errored todo calls never fabricate a snapshot from args.todos or overwrite prior progress', () => {
  const { persistedEvents, run, deps } = makePersistenceHarness()
  const rawEvents: Array<Record<string, unknown>> = [
    {
      type: 'tool_execution_end',
      toolCallId: 'todo-ok-1',
      toolName: 'todo',
      result: {
        content: [{ type: 'text', text: '0/2 tasks completed' }],
        details: { phases: snapshotA.phases, storage: 'session' }
      },
      isError: false
    },
    {
      type: 'tool_execution_end',
      toolCallId: 'todo-err-2',
      toolName: 'todo',
      result: { content: [{ type: 'text', text: 'Todo operation failed' }] },
      isError: true
    },
    {
      type: 'message_update',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'todo-err-2',
            name: 'todo',
            arguments: { todos: [{ content: 'Should not appear', status: 'in_progress' }] }
          }
        ]
      },
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 0,
        partial: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'todo-err-2',
              name: 'todo',
              arguments: { todos: [{ content: 'Should not appear', status: 'in_progress' }] }
            }
          ]
        }
      }
    },
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          {
            type: 'toolCall',
            id: 'todo-err-2',
            name: 'todo',
            arguments: { todos: [{ content: 'Should not appear', status: 'in_progress' }] }
          }
        ],
        timestamp: 2
      }
    }
  ]

  const forwarded = rawEvents.map((event) =>
    persistSessionEvent(run, event as never, deps as never)
  ) as unknown as AgentEventSummary[]

  const liveState = reduceAgentEventBatch(createAgentEventReducerState(), forwarded)
  assert.deepEqual(latestTodoSnapshot(liveState.messages), { phases: snapshotA.phases })

  const restored = chatItemsFromSessionMessages(
    persistedEvents.map((event) => ({ source: 'phi', ...event }))
  )
  assert.deepEqual(latestTodoSnapshot(restored), { phases: snapshotA.phases })
})

test('TodoListContent omits hover tooltips on normal statuses and keeps blocker tooltip only for blocked tasks with a blocker', () => {
  setUiLanguage('en')
  try {
    const snapshot: TodoSnapshot = {
      phases: [
        {
          name: 'Tasks',
          tasks: [
            { content: 'Inspect metadata', status: 'in_progress' },
            { content: 'Compute enrichment', status: 'pending' },
            { content: 'Blocked step', status: 'blocked', blocker: 'Waiting for API key' },
            { content: 'Blocked without reason', status: 'blocked' }
          ]
        }
      ]
    }
    const markup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(TodoListContent, { snapshot })
      )
    )
    // Popover omits the top "Task list" header text.
    assert.doesNotMatch(markup, /Task list/)
    // Only the blocked task with an explicit blocker wraps its <li> in a MUI Tooltip (which adds aria-label on the <li>).
    assert.doesNotMatch(markup, /<li[^>]*aria-label="To do"/)
    assert.doesNotMatch(markup, /<li[^>]*aria-label="In progress"/)
    assert.doesNotMatch(markup, /<li[^>]*aria-label="Blocked"/)
    assert.match(markup, /<li[^>]*aria-label="Blocked: Waiting for API key"/)
    // Status icons still expose accessible status labels.
    assert.match(markup, /aria-label="To do"/)
    assert.match(markup, /aria-label="In progress"/)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('resolveTodoRunState classifies running, failed, interrupted, and completed turns accurately', () => {
  const userMsg = (id: string): ChatItem => ({ id, role: 'user', content: '继续' })
  const errorMsg = (id: string): ChatItem => ({
    id,
    role: 'error',
    content: 'Request failed: Cursor stream ended before turnEnded'
  })
  const assistantMsg = (id: string): ChatItem => ({
    id,
    role: 'assistant',
    content: 'Analysis completed.'
  })

  // Active generation always returns running even if previous turn had an error
  assert.equal(resolveTodoRunState([userMsg('u1'), errorMsg('e1'), userMsg('u2')], true), 'running')

  // Failed tail in latest turn
  assert.equal(resolveTodoRunState([userMsg('u1'), errorMsg('e1')], false), 'failed')

  // Interrupted run marker and orphaned started run marker in latest turn
  assert.equal(
    resolveTodoRunState([userMsg('u1'), { id: 'run-1', role: 'run', event: 'interrupted' }], false),
    'interrupted'
  )
  assert.equal(
    resolveTodoRunState([userMsg('u1'), { id: 'run-2', role: 'run', event: 'started' }], false),
    'interrupted'
  )
  assert.equal(
    resolveTodoRunState([userMsg('u1'), { id: 'run-3', role: 'run', event: 'failed' }], false),
    'failed'
  )

  // Earlier turn failed, latest turn completed with assistant reply
  assert.equal(
    resolveTodoRunState([userMsg('u1'), errorMsg('e1'), userMsg('u2'), assistantMsg('a2')], false),
    'completed'
  )

  // Clean completed turn
  assert.equal(resolveTodoRunState([userMsg('u1'), assistantMsg('a1')], false), 'completed')
})

test('todoPillLabel and TodoPillContent/TodoListContent enforce 2D presentation matrix without spinning on terminal states', () => {
  const incompleteSnapshot: TodoSnapshot = {
    phases: [
      {
        name: 'Tasks',
        tasks: [
          { content: 'Step 1', status: 'completed' },
          { content: 'Step 2', status: 'in_progress' },
          { content: 'Step 3', status: 'pending' }
        ]
      }
    ]
  }
  const completeSnapshot: TodoSnapshot = {
    phases: [
      {
        name: 'Tasks',
        tasks: [
          { content: 'Step 1', status: 'completed' },
          { content: 'Step 2', status: 'completed' }
        ]
      }
    ]
  }
  const incProgress = todoProgress(incompleteSnapshot)
  const doneProgress = todoProgress(completeSnapshot)
  const theme = createTheme()

  setUiLanguage('en')
  try {
    assert.equal(todoPillLabel(incProgress, 'running'), '1/3 · In progress')
    assert.equal(todoPillLabel(incProgress, 'failed'), '1/3 · Failed')
    assert.equal(todoPillLabel(incProgress, 'interrupted'), '1/3 · Interrupted')
    assert.equal(todoPillLabel(incProgress, 'completed'), '1/3 · Incomplete')
    assert.equal(todoPillLabel(doneProgress, 'failed'), '2/2 · Completed')
    assert.equal(todoPillLabel(doneProgress, 'completed'), '2/2 · Completed')

    // Running + in_progress: should spin
    const runningPill = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(TodoPillContent, { progress: incProgress, runState: 'running' })
      )
    )
    assert.match(runningPill, /animation:\s*phi-todo-spin/)

    // Failed / interrupted / completed + incomplete: MUST NOT spin
    for (const runState of ['failed', 'interrupted', 'completed'] as const) {
      const pillMarkup = renderToStaticMarkup(
        createElement(
          ThemeProvider,
          { theme },
          createElement(TodoPillContent, { progress: incProgress, runState })
        )
      )
      const listMarkup = renderToStaticMarkup(
        createElement(
          ThemeProvider,
          { theme },
          createElement(TodoListContent, { snapshot: incompleteSnapshot, runState })
        )
      )
      assert.doesNotMatch(
        pillMarkup,
        /animation:\s*phi-todo-spin/,
        `pill must not spin when runState=${runState}`
      )
      assert.doesNotMatch(
        listMarkup,
        /animation:\s*phi-todo-spin/,
        `list must not spin when runState=${runState}`
      )
    }
  } finally {
    setUiLanguage('zh-CN')
  }

  assert.equal(todoPillLabel(incProgress, 'failed'), '1/3 · 失败')
  assert.equal(todoPillLabel(incProgress, 'interrupted'), '1/3 · 已中断')
  assert.equal(todoPillLabel(incProgress, 'completed'), '1/3 · 未完成')
})

test('extractTodoSnapshotFromArgs merges unmirrored updates by id, exact content, and normalized content', () => {
  const initial = extractTodoSnapshotFromArgs({
    todos: [
      { id: 't1', content: 'Inspect  Data Files', status: 'in_progress' },
      { id: 't2', content: 'Run Statistical Audit', status: 'pending' }
    ]
  })
  assert.ok(initial)

  const latest = extractTodoSnapshotFromArgs(
    {
      merge: true,
      todos: [
        { id: 't1', status: 'completed' },
        { content: 'run statistical   audit', status: 'in_progress' }
      ]
    },
    initial
  )
  assert.deepEqual(latest, {
    phases: [
      {
        name: 'Tasks',
        tasks: [
          { id: 't1', content: 'Inspect  Data Files', status: 'completed' },
          { id: 't2', content: 'Run Statistical Audit', status: 'in_progress' }
        ]
      }
    ]
  })
})

test('reconcileTodoPhases and createTodoCompatExtension reconcile non-initial TodoWrite updates and persist via view', () => {
  let sessionPhases: unknown = [
    {
      name: 'Analysis',
      tasks: [
        { content: 'Load cohort', status: 'in_progress' },
        { content: 'Fit Cox model', status: 'pending' },
        { content: 'Optional sensitivity', status: 'pending' }
      ]
    }
  ]
  const persisted: unknown[] = []

  const reconciled = reconcileTodoPhases(sessionPhases, {
    merge: true,
    todos: [
      { content: '  load   cohort ', status: 'completed' },
      { content: 'Optional sensitivity', status: 'cancelled' }
    ]
  })
  assert.deepEqual(reconciled, [
    {
      name: 'Analysis',
      tasks: [
        { content: 'Load cohort', status: 'completed' },
        { content: 'Fit Cox model', status: 'in_progress' },
        { content: 'Optional sensitivity', status: 'abandoned' }
      ]
    }
  ])

  let handler: ((event: { toolName: string; input: unknown }, ctx: unknown) => unknown) | undefined
  createTodoCompatExtension({
    getTodoPhases: () => sessionPhases,
    setTodoPhases: (phases) => {
      sessionPhases = phases
    },
    persistTodoPhases: (phases) => {
      persisted.push(phases)
    }
  })({
    on: (
      name: string,
      fn: (event: { toolName: string; input: unknown }, ctx: unknown) => unknown
    ) => {
      if (name === 'tool_call') handler = fn
    }
  } as never)
  assert.ok(handler)

  const result = handler(
    {
      toolName: 'todo',
      input: {
        todos: [
          { content: 'Load cohort', status: 'completed' },
          { content: 'Fit Cox model', status: 'completed' },
          { content: 'Optional sensitivity', status: 'abandoned' }
        ]
      }
    },
    {}
  )
  assert.deepEqual(result, { input: { op: 'view' } })
  assert.equal(persisted.length, 1)
  assert.deepEqual(sessionPhases, [
    {
      name: 'Analysis',
      tasks: [
        { content: 'Load cohort', status: 'completed' },
        { content: 'Fit Cox model', status: 'completed' },
        { content: 'Optional sensitivity', status: 'abandoned' }
      ]
    }
  ])
})

test('ToolCallCard renders progress summary or op for todo calls instead of repeating todo todo', () => {
  setUiLanguage('en')
  try {
    const theme = createTheme()
    const markup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(ToolCallCard, {
          item: {
            id: 'todo-card-1',
            role: 'tool',
            toolName: 'todo',
            argsPreview: '',
            argsJson: '',
            output: '',
            status: 'done',
            todo: snapshotB
          }
        })
      )
    )
    assert.match(markup, /1\/2/)
    assert.doesNotMatch(markup, />todo<\/span>.*>todo</)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('ToolCallCard does not repeat todo todo when argsJson and argsPreview are empty', () => {
  setUiLanguage('en')
  try {
    const theme = createTheme()
    const emptyArgsMarkup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(ToolCallCard, {
          item: {
            id: 'todo-card-empty',
            role: 'tool',
            toolName: 'todo',
            argsPreview: '',
            argsJson: '{}',
            output: '',
            status: 'running'
          }
        })
      )
    )
    assert.match(emptyArgsMarkup, />todo<\/span>/)
    assert.doesNotMatch(emptyArgsMarkup, />todo<\/span>.*>todo</)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('reconcileTodoPhases preserves task ids and supports id-only merge updates', () => {
  const existing = [
    {
      name: 'Analysis',
      tasks: [
        { id: 't1', content: 'Load cohort', status: 'in_progress' },
        { id: 't2', content: 'Fit Cox model', status: 'pending' }
      ]
    }
  ]

  const merged = reconcileTodoPhases(existing, {
    merge: true,
    todos: [
      { id: 't1', status: 'completed' },
      { id: '', content: '' },
      { id: 't2', content: 'Fit Cox model (adjusted)', status: 'blocked', blocker: 'Missing ages' }
    ]
  })
  assert.deepEqual(merged, [
    {
      name: 'Analysis',
      tasks: [
        { id: 't1', content: 'Load cohort', status: 'completed' },
        {
          id: 't2',
          content: 'Fit Cox model (adjusted)',
          status: 'blocked',
          blocker: 'Missing ages'
        }
      ]
    }
  ])
})

test('resolveTodoRunState treats run_interrupted with error cards as failed', () => {
  const interruptedWithError: ChatItem[] = [
    { id: 'u1', role: 'user', content: 'run' },
    { id: 'r1', role: 'run', event: 'interrupted', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'e1', role: 'error', content: 'Request failed: Cursor stream ended before turnEnded' }
  ]
  assert.equal(resolveTodoRunState(interruptedWithError, false), 'failed')

  const cleanUserStop: ChatItem[] = [
    { id: 'u1', role: 'user', content: 'run' },
    { id: 'r1', role: 'run', event: 'interrupted', createdAt: '2026-01-01T00:00:00Z' }
  ]
  assert.equal(resolveTodoRunState(cleanUserStop, false), 'interrupted')
})

test('todoPillLabel and TodoListContent handle completed+blocked cleanly without inline style tag', () => {
  setUiLanguage('en')
  try {
    const blockedOnlySnapshot: TodoSnapshot = {
      phases: [
        {
          name: 'Tasks',
          tasks: [
            { content: 'Done task', status: 'completed' },
            { content: 'Waiting on credentials', status: 'blocked', blocker: 'API key missing' }
          ]
        }
      ]
    }
    const progress = todoProgress(blockedOnlySnapshot)
    assert.equal(todoPillLabel(progress, 'completed'), '1/2 · Blocked')

    const theme = createTheme()
    const listMarkup = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(TodoListContent, { snapshot: blockedOnlySnapshot, runState: 'completed' })
      )
    )
    assert.doesNotMatch(listMarkup, /<style>/)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('resolveTodoRunState detects errors preceding run_interrupted and ignores approval-denied notices', () => {
  const errorBeforeInterrupted: ChatItem[] = [
    { id: 'u1', role: 'user', content: 'run' },
    { id: 'r0', role: 'run', event: 'started', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'e1', role: 'error', content: 'Request failed: Cursor stream ended before turnEnded' },
    { id: 'r1', role: 'run', event: 'interrupted', createdAt: '2026-01-01T00:01:00Z' }
  ]
  assert.equal(resolveTodoRunState(errorBeforeInterrupted, false), 'failed')

  const approvalDeniedThenInterrupted: ChatItem[] = [
    { id: 'u1', role: 'user', content: 'run' },
    {
      id: 'e-approval',
      role: 'error',
      content: 'Approval denied',
      approval: {
        approvalId: 'a1',
        status: 'denied',
        toolName: 'bash',
        summary: 'Approval denied'
      }
    },
    { id: 'r1', role: 'run', event: 'interrupted', createdAt: '2026-01-01T00:01:00Z' }
  ]
  assert.equal(resolveTodoRunState(approvalDeniedThenInterrupted, false), 'interrupted')
})

test('createTodoCompatExtension resolves id-only merge updates even after OMP strips task ids', () => {
  // Simulate OMP's TodoTool cloning (`BUl`) which strips `id` from stored tasks.
  let storedPhases: Array<{ name: string; tasks: Array<{ content: string; status: string }> }> = []
  const persisted: unknown[] = []
  let handler: ((event: { toolName: string; input: unknown }, ctx: unknown) => unknown) | undefined

  createTodoCompatExtension({
    getTodoPhases: () => storedPhases,
    setTodoPhases: (phases) => {
      storedPhases = phases.map((phase) => ({
        name: phase.name,
        tasks: phase.tasks.map(({ content, status }) => ({ content, status }))
      }))
    },
    persistTodoPhases: (phases) => {
      persisted.push(phases)
    }
  })({
    on: (
      name: string,
      fn: (event: { toolName: string; input: unknown }, ctx: unknown) => unknown
    ) => {
      if (name === 'tool_call') handler = fn
    }
  } as never)
  assert.ok(handler)

  const ctx = { agent: { id: 'main' } }
  const initRewrite = handler(
    {
      toolName: 'todo',
      input: {
        todos: [
          { id: 't1', content: 'Load cohort', status: 'in_progress' },
          { id: 't2', content: 'Fit Cox model', status: 'pending' }
        ]
      }
    },
    ctx
  )
  assert.deepEqual(initRewrite, {
    input: { op: 'init', items: ['Load cohort', 'Fit Cox model'] }
  })

  // OMP executes `init` and stores tasks WITHOUT `id`.
  storedPhases = [
    {
      name: 'Tasks',
      tasks: [
        { content: 'Load cohort', status: 'in_progress' },
        { content: 'Fit Cox model', status: 'pending' }
      ]
    }
  ]

  // Subsequent id-only merge must still match `Load cohort` via extension's id->content map.
  const mergeRewrite = handler(
    {
      toolName: 'todo',
      input: {
        merge: true,
        todos: [{ id: 't1', status: 'completed' }]
      }
    },
    ctx
  )
  assert.deepEqual(mergeRewrite, { input: { op: 'view' } })
  assert.equal(persisted.length, 1)
  assert.deepEqual(storedPhases, [
    {
      name: 'Tasks',
      tasks: [
        { content: 'Load cohort', status: 'completed' },
        { content: 'Fit Cox model', status: 'in_progress' }
      ]
    }
  ])
})

test('resolveTodoRunState pauses stale cross-run todos and stops spinning when awaiting user confirmation', () => {
  const priorTodo: ChatItem = toolItem({ id: 'todo-prev', toolName: 'todo', todo: snapshotB })
  const newTodo: ChatItem = toolItem({ id: 'todo-new', toolName: 'todo', todo: snapshotB })
  const user1: ChatItem = { id: 'u1', role: 'user', content: 'run 1' }
  const user2: ChatItem = { id: 'u2', role: 'user', content: 'run 2' }
  const failedRun: ChatItem = { id: 'r1', role: 'run', event: 'failed' }

  // Active run with approval/user-interaction pending -> awaiting_user
  assert.equal(
    resolveTodoRunState([user1, priorTodo], true, { awaitingUser: true }),
    'awaiting_user'
  )

  // New run started after a settled/failed run, before new run calls todo -> paused
  assert.equal(resolveTodoRunState([user1, priorTodo, failedRun, user2], true), 'paused')

  // Once new run calls todo -> running again
  assert.equal(resolveTodoRunState([user1, priorTodo, failedRun, user2, newTodo], true), 'running')

  const progress = todoProgress(snapshotB)
  const theme = createTheme()
  setUiLanguage('en')
  try {
    assert.equal(todoPillLabel(progress, 'awaiting_user'), '1/2 · Awaiting confirmation')
    assert.equal(todoPillLabel(progress, 'paused'), '1/2 · Paused')
    for (const runState of ['awaiting_user', 'paused'] as const) {
      const pill = renderToStaticMarkup(
        createElement(
          ThemeProvider,
          { theme },
          createElement(TodoPillContent, { progress, runState })
        )
      )
      const list = renderToStaticMarkup(
        createElement(
          ThemeProvider,
          { theme },
          createElement(TodoListContent, { snapshot: snapshotB, runState })
        )
      )
      assert.doesNotMatch(pill, /animation:\s*phi-todo-spin/)
      assert.doesNotMatch(list, /animation:\s*phi-todo-spin/)
    }
  } finally {
    setUiLanguage('zh-CN')
  }
  assert.equal(todoPillLabel(progress, 'awaiting_user'), '1/2 · 等待确认')
  assert.equal(todoPillLabel(progress, 'paused'), '1/2 · 已暂停')
})

test('resolveTodoRunState keeps background-wakeup continuation in the same user turn running', () => {
  const priorTodo: ChatItem = toolItem({ id: 'todo-prev', toolName: 'todo', todo: snapshotB })
  const user1: ChatItem = { id: 'u1', role: 'user', content: 'analyze capsule_056' }
  const user2: ChatItem = { id: 'u2', role: 'user', content: 'unrelated question' }
  const completedRun: ChatItem = { id: 'r1', role: 'run', event: 'completed' }
  const startedWakeupRun: ChatItem = { id: 'r2', role: 'run', event: 'started' }
  const interruptedRun: ChatItem = { id: 'r3', role: 'run', event: 'interrupted' }

  // Run 1 yielded after spawning background Wrapper (run_completed), then Run 2 auto-resumed
  // without a new user message -> still the same active user turn, must stay 'running'.
  assert.equal(
    resolveTodoRunState([user1, priorTodo, completedRun, startedWakeupRun], true),
    'running'
  )

  // Idle after run_completed with open todos still reports 'completed' (rendered as incomplete).
  assert.equal(resolveTodoRunState([user1, priorTodo, completedRun], false), 'completed')

  // Cross-user-turn (new user message after completedRun) still pauses until todo is touched.
  assert.equal(
    resolveTodoRunState([user1, priorTodo, completedRun, user2, startedWakeupRun], true),
    'paused'
  )

  // Retry after abnormal termination (interrupted/failed) without a new user message still pauses.
  assert.equal(
    resolveTodoRunState([user1, priorTodo, interruptedRun, startedWakeupRun], true),
    'paused'
  )
})

test('todo-compat accepts op+todos hybrid calls and normalizes common op aliases', () => {
  assert.deepEqual(
    rewriteTodoInput({
      op: 'update',
      todos: [
        { content: 'Step A', status: 'in_progress' },
        { content: 'Step B', status: 'pending' }
      ]
    }),
    { op: 'init', items: ['Step A', 'Step B'] }
  )

  const reconciled = reconcileTodoPhases(
    [{ name: 'Tasks', tasks: [{ content: 'Step A', status: 'in_progress' }] }],
    {
      op: 'write',
      todos: [{ content: 'Step A', status: 'completed' }]
    }
  )
  assert.deepEqual(reconciled, [
    { name: 'Tasks', tasks: [{ content: 'Step A', status: 'completed' }] }
  ])

  assert.deepEqual(normalizeTodoOpAlias({ op: 'complete', task: 'Step A' }), {
    op: 'done',
    task: 'Step A'
  })
  assert.deepEqual(normalizeTodoOpAlias({ op: 'mark_done', task: 'Step A' }), {
    op: 'done',
    task: 'Step A'
  })
  assert.deepEqual(normalizeTodoOpAlias({ op: 'list' }), { op: 'view' })
  assert.equal(normalizeTodoOpAlias({ op: 'done', task: 'Step A' }), undefined)

  // `items` array fallback mapping when `todos` is omitted
  assert.deepEqual(rewriteTodoInput({ items: ['Inspect data', 'Run QC'] }), {
    op: 'init',
    items: ['Inspect data', 'Run QC']
  })
  assert.deepEqual(
    reconcileTodoPhases(
      [{ name: 'Tasks', tasks: [{ content: 'Inspect data', status: 'in_progress' }] }],
      {
        op: 'update',
        items: [
          { content: 'Inspect data', status: 'completed' },
          { content: 'Run QC', status: 'in_progress' }
        ]
      }
    ),
    [
      {
        name: 'Tasks',
        tasks: [
          { content: 'Inspect data', status: 'completed' },
          { content: 'Run QC', status: 'in_progress' }
        ]
      }
    ]
  )

  // Native OMP `todo({ op: 'init', items: string[] })` must pass through untouched
  assert.equal(
    reconcileTodoPhases(
      [{ name: 'Custom Phase', tasks: [{ content: 'Old task', status: 'completed' }] }],
      { op: 'init', items: ['Fresh A', 'Fresh B'] }
    ),
    undefined
  )
})

test('countInitialTodoItems and refineEagerTodoPreludeMessages guard single-step todo creation without blocking updates', () => {
  assert.equal(countInitialTodoItems({ op: 'init', items: ['Only one'] }, false), 1)
  assert.equal(countInitialTodoItems({ op: 'init', items: ['Same', 'same'] }, false), 1)
  assert.equal(countInitialTodoItems({ op: 'init', items: ['One', 'Two'] }, false), 2)
  assert.equal(
    countInitialTodoItems({ op: 'init', list: [{ phase: 'P1', items: ['Only one'] }] }, false),
    1
  )
  assert.equal(
    countInitialTodoItems(
      { merge: true, todos: [{ content: 'Only one', status: 'in_progress' }] },
      false
    ),
    1
  )
  assert.equal(countInitialTodoItems({ op: 'append', items: ['Only one'] }, false), 1)
  // Non-init updates on an existing list are never treated as initialization.
  assert.equal(countInitialTodoItems({ op: 'append', items: ['One more'] }, true), undefined)
  assert.equal(
    countInitialTodoItems({ merge: true, todos: [{ id: 't1', status: 'completed' }] }, true),
    undefined
  )
  assert.equal(
    countInitialTodoItems({ todos: [{ content: 'Step A', status: 'completed' }] }, true),
    undefined
  )

  const original = [
    { role: 'user', content: 'Check DESeq2 version' },
    {
      role: 'custom',
      customType: 'eager-todo-prelude',
      content: 'Consider calling `todo` first to lay out a phased plan.'
    }
  ]
  const refined = refineEagerTodoPreludeMessages(original)
  assert.ok(refined)
  assert.match(String(refined[1]?.content), /Never initialize a 1-item `todo` list/)
  assert.equal(
    countInitialTodoItems({ list: [{ phase: 'Tasks', items: ['Check DESeq2 version'] }] }, false),
    1
  )
  assert.equal(
    countInitialTodoItems({ list: [{ phase: 'Tasks', items: ['Check DESeq2 version'] }] }, true),
    1
  )
  assert.equal(
    countInitialTodoItems(
      { todos: [{ content: 'Check DESeq2 version', status: 'in_progress' }] },
      true
    ),
    1
  )
  assert.equal(countInitialTodoItems({ op: 'append', todos: ['Only one'] }, false), 1)
  // Idempotent on subsequent turns.
  assert.equal(refineEagerTodoPreludeMessages(refined), undefined)
})

test('OMP implicit native append { phase, items: string[] } passes through on existing lists without blocking or wiping tasks', () => {
  const existingPhases = [
    {
      name: 'Tasks',
      tasks: [
        { content: 'Load cohort', status: 'completed' },
        { content: 'Fit Cox model', status: 'in_progress' }
      ]
    }
  ]

  // When a list already exists, { phase, items: string[] } is OMP native implicit append.
  assert.equal(
    countInitialTodoItems({ phase: 'Tasks', items: ['One extra check'] }, true),
    undefined
  )
  assert.equal(
    reconcileTodoPhases(existingPhases, { phase: 'Tasks', items: ['One extra check'] }),
    undefined
  )
  assert.equal(
    reconcileTodoPhases(existingPhases, { phase: 'Tasks', items: ['Extra 1', 'Extra 2'] }),
    undefined
  )

  // When no list exists yet, { phase, items: ['Only one'] } creates a 1-item list and must still be blocked.
  assert.equal(countInitialTodoItems({ phase: 'Tasks', items: ['Only one'] }, false), 1)

  let setCalls = 0
  let handler: ((event: { toolName: string; input: unknown }, ctx: unknown) => unknown) | undefined
  createTodoCompatExtension({
    getTodoPhases: () => existingPhases,
    setTodoPhases: () => {
      setCalls += 1
    }
  })({
    on: (
      name: string,
      fn: (event: { toolName: string; input: unknown }, ctx: unknown) => unknown
    ) => {
      if (name === 'tool_call') handler = fn
    }
  } as never)
  assert.ok(handler)

  // Must pass through untouched (undefined) rather than blocking or rewriting to op: 'init'.
  assert.equal(
    handler({ toolName: 'todo', input: { phase: 'Tasks', items: ['One extra check'] } }, {}),
    undefined
  )
  assert.equal(
    handler({ toolName: 'todo', input: { phase: 'Tasks', items: ['Extra 1', 'Extra 2'] } }, {}),
    undefined
  )
  assert.equal(setCalls, 0)
})

test('normalizeTodoOpAlias and createTodoCompatExtension normalize uppercase native ops, strip compat merge flags, and sanitize hybrid append payloads', () => {
  // Uppercase/padded native ops must normalize to lowercase so OMP TodoOp schema passes.
  assert.deepEqual(normalizeTodoOpAlias({ op: 'INIT', items: ['Step A', 'Step B'] }), {
    op: 'init',
    items: ['Step A', 'Step B']
  })
  assert.deepEqual(normalizeTodoOpAlias({ op: ' Done ', task: 'Step A' }), {
    op: 'done',
    task: 'Step A'
  })

  // Strip TodoWrite `merge`/`merged` flags from native init/append when valid items/list exist,
  // while leaving unknown fields like `{ op: 'init', tasks: [...] }` untouched so OMP emits its native hint.
  assert.deepEqual(
    normalizeTodoOpAlias({ op: 'init', items: ['Step A', 'Step B'], merge: false }),
    { op: 'init', items: ['Step A', 'Step B'] }
  )
  assert.deepEqual(normalizeTodoOpAlias({ op: 'append', items: ['Step C'], merged: true }), {
    op: 'append',
    items: ['Step C']
  })
  assert.equal(normalizeTodoOpAlias({ op: 'init', tasks: ['Step A', 'Step B'] }), undefined)

  // Hybrid append/add calls with `todos` or `{ id, content }` objects rewrite to strict OMP `TODO_FIELDS`.
  assert.deepEqual(
    normalizeTodoOpAlias({
      op: 'add',
      phase: 'Validation',
      merge: true,
      todos: [
        { id: 't3', content: 'Run permutation test', status: 'pending' },
        { id: 't4', content: 'Export QC summary', status: 'pending' }
      ]
    }),
    {
      op: 'append',
      phase: 'Validation',
      items: ['Run permutation test', 'Export QC summary']
    }
  )

  let storedPhases: Array<{ name: string; tasks: Array<{ content: string; status: string }> }> = [
    {
      name: 'Validation',
      tasks: [
        { content: 'Load cohort', status: 'completed' },
        { content: 'Fit Cox model', status: 'in_progress' }
      ]
    }
  ]
  let handler: ((event: { toolName: string; input: unknown }, ctx: unknown) => unknown) | undefined
  createTodoCompatExtension({
    getTodoPhases: () => storedPhases,
    setTodoPhases: (phases) => {
      storedPhases = phases.map((phase) => ({
        name: phase.name,
        tasks: phase.tasks.map(({ content, status }) => ({ content, status }))
      }))
    }
  })({
    on: (
      name: string,
      fn: (event: { toolName: string; input: unknown }, ctx: unknown) => unknown
    ) => {
      if (name === 'tool_call') handler = fn
    }
  } as never)
  assert.ok(handler)

  const ctx = { agent: { id: 'main' } }
  const appendRewrite = handler(
    {
      toolName: 'todo',
      input: {
        op: 'APPEND',
        items: [{ id: 't3', content: 'Run permutation test' }],
        merge: true
      }
    },
    ctx
  )
  assert.deepEqual(appendRewrite, {
    input: { op: 'append', items: ['Run permutation test'] }
  })

  // Simulate OMP executing append (storing content without id), then completing by id alias via uppercase DONE.
  storedPhases[0].tasks.push({ content: 'Run permutation test', status: 'pending' })
  const doneByIdRewrite = handler(
    {
      toolName: 'todo',
      input: { op: 'DONE', task: 't3' }
    },
    ctx
  )
  assert.deepEqual(doneByIdRewrite, {
    input: { op: 'done', task: 'Run permutation test' }
  })

  // Implicit native append { phase, items } strips compat merge/merged flags instead of forwarding them raw.
  const implicitAppendWithMerge = handler(
    {
      toolName: 'todo',
      input: { phase: 'Validation', items: ['Export QC summary'], merge: true, merged: true }
    },
    ctx
  )
  assert.deepEqual(implicitAppendWithMerge, {
    input: { phase: 'Validation', items: ['Export QC summary'] }
  })
})

test('latestTodoSnapshot respects optional endIndex boundary without slicing', () => {
  const items: ChatItem[] = [
    toolItem({ id: 'call-1', toolName: 'todo', todo: snapshotA }),
    toolItem({ id: 'call-2', toolName: 'read' }),
    toolItem({ id: 'call-3', toolName: 'todo', todo: snapshotB })
  ]

  assert.equal(latestTodoSnapshot(items, 0), undefined)
  assert.deepEqual(latestTodoSnapshot(items, 1), snapshotA)
  assert.deepEqual(latestTodoSnapshot(items, 2), snapshotA)
  assert.deepEqual(latestTodoSnapshot(items, 3), snapshotB)
  assert.deepEqual(latestTodoSnapshot(items, 99), snapshotB)
})
