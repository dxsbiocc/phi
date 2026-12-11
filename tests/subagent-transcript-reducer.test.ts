import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import SubagentSessionView from '../src/renderer/src/features/chat/SubagentSessionView'
import {
  applySubagentTranscriptEvents,
  createEmptySubagentTranscriptState,
  initializeSubagentTranscriptState,
  resolveSubagentChildRunKey,
  resolveSubagentParentSessionId
} from '../src/renderer/src/features/chat/lib/subagentTranscriptReducer'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { latestTodoSnapshot } from '../src/renderer/src/lib/todoPanel'
import type { AgentExecutionItem } from '../src/renderer/src/types'

test('resolveSubagentParentSessionId prefers explicit parentSessionId and falls back to phi: stateKey', () => {
  assert.equal(
    resolveSubagentParentSessionId({
      parentSessionId: 'sess-explicit',
      parentStateKey: 'phi:sess-key'
    }),
    'sess-explicit'
  )
  assert.equal(
    resolveSubagentParentSessionId({
      parentSessionId: null,
      parentStateKey: 'phi:sess-from-key'
    }),
    'sess-from-key'
  )
  assert.equal(
    resolveSubagentParentSessionId({
      parentStateKey: 'path:/tmp/old.jsonl'
    }),
    null
  )
  assert.equal(
    resolveSubagentParentSessionId({
      parentStateKey: 'fresh:/project:1'
    }),
    null
  )
})

test('resolveSubagentChildRunKey matches tool-dispatched and host-dispatched runs', () => {
  // Foreground / background tool-dispatched run
  assert.equal(
    resolveSubagentChildRunKey({ id: 'call_abc123', agentRunId: 'run-9' }),
    'call_abc123'
  )
  // Host-dispatched PlanStep run: item.id has host-agent: prefix, backend key is agentRunId
  assert.equal(
    resolveSubagentChildRunKey({ id: 'host-agent:plan-run-42', agentRunId: 'plan-run-42' }),
    'plan-run-42'
  )
  // Host-dispatched fallback when agentRunId is absent
  assert.equal(resolveSubagentChildRunKey({ id: 'host-agent:plan-run-99' }), 'plan-run-99')
  // Preserve exact opaque provider toolCallId bytes (including internal/trailing newlines)
  assert.equal(
    resolveSubagentChildRunKey({ id: 'call-123\nfc_456', agentRunId: 'run-10' }),
    'call-123\nfc_456'
  )
  assert.equal(resolveSubagentChildRunKey({ id: 'call-123\n', agentRunId: 'run-11' }), 'call-123\n')
  assert.equal(resolveSubagentChildRunKey({ id: '   \n  ', agentRunId: 'run-12' }), 'run-12')
})

test('initializeSubagentTranscriptState returns empty state when hasTranscript is false', () => {
  const state = initializeSubagentTranscriptState({
    hasTranscript: false,
    events: [],
    inFlightEvents: [],
    activeRun: false
  })
  assert.equal(state.hasTranscript, false)
  assert.equal(state.activeRun, false)
  assert.deepEqual(state.reducerState.messages, [])
})

test('initializeSubagentTranscriptState restores persisted events, todo snapshot, and inFlightEvents', () => {
  const state = initializeSubagentTranscriptState({
    hasTranscript: true,
    activeRun: true,
    events: [
      {
        type: 'user_message',
        eventId: 'evt-user-1',
        runId: 'run-1',
        content: 'Analyze the dataset and summarize anomalies.',
        createdAt: '2026-04-01T10:00:00.000Z',
        seq: 1
      },
      {
        type: 'run_started',
        eventId: 'evt-start-1',
        runId: 'run-1',
        createdAt: '2026-04-01T10:00:00.100Z',
        seq: 2
      },
      {
        type: 'assistant_thinking_completed',
        eventId: 'evt-think-1',
        runId: 'run-1',
        content: 'First check the schema and missing values.',
        durationMs: 420,
        createdAt: '2026-04-01T10:00:01.000Z',
        seq: 3
      },
      {
        type: 'assistant_message_finalized',
        eventId: 'evt-asst-1',
        runId: 'run-1',
        content: 'Inspecting the dataset structure now.',
        createdAt: '2026-04-01T10:00:01.200Z',
        seq: 4
      },
      {
        type: 'tool_call_started',
        eventId: 'evt-tool-start-1',
        runId: 'run-1',
        toolCallId: 'todo-call-1',
        toolName: 'todo',
        args: {
          ops: [{ op: 'add', content: 'Inspect CSV columns' }]
        },
        createdAt: '2026-04-01T10:00:01.500Z',
        seq: 5
      },
      {
        type: 'tool_call_completed',
        eventId: 'evt-tool-end-1',
        runId: 'run-1',
        toolCallId: 'todo-call-1',
        toolName: 'todo',
        output: 'Updated todos',
        details: {
          phases: [
            {
              id: 'phase-1',
              name: 'Analysis',
              tasks: [
                { id: 'task-1', content: 'Inspect CSV columns', status: 'completed' },
                { id: 'task-2', content: 'Compute outlier scores', status: 'in_progress' }
              ]
            }
          ]
        },
        isError: false,
        createdAt: '2026-04-01T10:00:02.000Z',
        seq: 6
      }
    ],
    inFlightEvents: [
      {
        type: 'message_update',
        runId: 'run-1',
        message: { role: 'assistant' },
        assistantMessageEvent: {
          type: 'thinking_delta',
          contentIndex: 0,
          delta: 'Running IQR check...'
        }
      },
      {
        type: 'message_update',
        runId: 'run-1',
        message: { role: 'assistant' },
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 1,
          delta: 'Found 3 outliers so far.'
        }
      }
    ]
  })

  assert.equal(state.hasTranscript, true)
  assert.equal(state.activeRun, true)
  assert.equal(state.maxPersistedSeq, 6)

  const roles = state.reducerState.messages.map((item) => item.role)
  assert.deepEqual(roles, ['user', 'run', 'thinking', 'assistant', 'tool', 'thinking', 'assistant'])

  const todo = latestTodoSnapshot(state.reducerState.messages)
  assert.ok(todo)
  assert.equal(todo.phases.length, 1)
  assert.equal(todo.phases[0]?.tasks.length, 2)
  assert.equal(todo.phases[0]?.tasks[0]?.status, 'completed')
  assert.equal(todo.phases[0]?.tasks[1]?.status, 'in_progress')
  assert.equal(todo.phases[0]?.tasks[1]?.content, 'Compute outlier scores')

  const streamingThinking = state.reducerState.messages[5]
  assert.equal(streamingThinking.role, 'thinking')
  assert.equal(streamingThinking.content, 'Running IQR check...')

  const streamingAssistant = state.reducerState.messages[6]
  assert.equal(streamingAssistant.role, 'assistant')
  assert.equal(streamingAssistant.content, 'Found 3 outliers so far.')
})

test('applySubagentTranscriptEvents reduces live deltas, tool todo updates, deduplicated steers, and lifecycle', () => {
  let state = initializeSubagentTranscriptState({
    hasTranscript: true,
    activeRun: true,
    events: [
      {
        type: 'user_message',
        eventId: 'evt-user-1',
        runId: 'run-1',
        content: 'Initial task',
        createdAt: '2026-04-01T10:00:00.000Z',
        seq: 1
      },
      {
        type: 'run_started',
        eventId: 'evt-start-1',
        runId: 'run-1',
        createdAt: '2026-04-01T10:00:00.100Z',
        seq: 2
      }
    ],
    inFlightEvents: []
  })

  // Duplicate event (same seq <= maxPersistedSeq and same eventId) is ignored
  const afterDup = applySubagentTranscriptEvents(state, [
    {
      type: 'user_message',
      eventId: 'evt-user-1',
      runId: 'run-1',
      content: 'Initial task',
      createdAt: '2026-04-01T10:00:00.000Z',
      seq: 1
    }
  ])
  assert.equal(afterDup, state)

  // Live streaming thinking + text + message_end + live todo_write + steer + run_completed
  state = applySubagentTranscriptEvents(state, [
    {
      type: 'message_update',
      runId: 'run-1',
      createdAt: '2026-04-01T10:00:01.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Thinking live.' }
    },
    {
      type: 'message_update',
      runId: 'run-1',
      createdAt: '2026-04-01T10:00:01.500Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Intermediate update.' }
    },
    {
      type: 'message_end',
      runId: 'run-1',
      createdAt: '2026-04-01T10:00:02.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Intermediate update.' }]
      }
    },
    {
      type: 'tool_execution_start',
      runId: 'run-1',
      toolCallId: 'todo-live-1',
      toolName: 'todo',
      args: { ops: [] },
      createdAt: '2026-04-01T10:00:02.100Z'
    },
    {
      type: 'tool_execution_end',
      runId: 'run-1',
      toolCallId: 'todo-live-1',
      toolName: 'todo',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'Done' }],
        details: {
          phases: [
            {
              id: 'p1',
              name: 'Steps',
              tasks: [{ id: 't1', content: 'Verify p-values', status: 'in_progress' }]
            }
          ]
        }
      },
      createdAt: '2026-04-01T10:00:02.500Z'
    },
    {
      type: 'user_message',
      eventId: 'evt-steer-1',
      runId: 'run-1',
      content: 'Also check batch effects.',
      steered: true,
      createdAt: '2026-04-01T10:00:03.000Z',
      seq: 3
    },
    // Duplicate steer with same eventId must not be appended twice
    {
      type: 'user_message',
      eventId: 'evt-steer-1',
      runId: 'run-1',
      content: 'Also check batch effects.',
      steered: true,
      createdAt: '2026-04-01T10:00:03.000Z',
      seq: 3
    },
    {
      type: 'run_completed',
      eventId: 'evt-end-1',
      runId: 'run-1',
      durationMs: 4000,
      createdAt: '2026-04-01T10:00:04.000Z',
      seq: 4
    }
  ])

  assert.equal(state.activeRun, false)
  const userMessages = state.reducerState.messages.filter((m) => m.role === 'user')
  assert.equal(userMessages.length, 2)
  assert.equal(userMessages[1].role, 'user')
  assert.equal(userMessages[1].content, 'Also check batch effects.')

  const todo = latestTodoSnapshot(state.reducerState.messages)
  assert.ok(todo)
  assert.equal(todo.phases[0]?.tasks[0]?.content, 'Verify p-values')
  assert.equal(todo.phases[0]?.tasks[0]?.status, 'in_progress')

  const runEvents = state.reducerState.messages.filter((m) => m.role === 'run')
  assert.deepEqual(
    runEvents.map((m) => m.event),
    ['started', 'completed']
  )
})

test('applySubagentTranscriptEvents transitions activeRun from empty state on run_started/run_failed', () => {
  let state = createEmptySubagentTranscriptState()
  state = applySubagentTranscriptEvents(state, [
    {
      type: 'run_started',
      eventId: 'evt-s1',
      runId: 'run-2',
      createdAt: '2026-04-01T10:00:00.000Z',
      seq: 1
    }
  ])
  assert.equal(state.hasTranscript, true)
  assert.equal(state.activeRun, true)

  state = applySubagentTranscriptEvents(state, [
    {
      type: 'run_failed',
      eventId: 'evt-f1',
      runId: 'run-2',
      errorMessage: 'Subagent timed out',
      createdAt: '2026-04-01T10:01:00.000Z',
      seq: 2
    }
  ])
  assert.equal(state.activeRun, false)
  assert.ok(
    state.reducerState.messages.some(
      (item) => item.role === 'error' && item.content === 'Subagent timed out'
    )
  )
})

test('SubagentSessionView renders transcript messages and Todo dock while keeping Processing collapsed', () => {
  setUiLanguage('en')
  const state = initializeSubagentTranscriptState({
    hasTranscript: true,
    activeRun: false,
    events: [
      {
        type: 'user_message',
        eventId: 'evt-u1',
        runId: 'run-1',
        content: 'Run differential expression check',
        createdAt: '2026-04-01T10:00:00.000Z',
        seq: 1
      },
      {
        type: 'run_started',
        eventId: 'evt-r1',
        runId: 'run-1',
        createdAt: '2026-04-01T10:00:00.100Z',
        seq: 2
      },
      {
        type: 'assistant_thinking_completed',
        eventId: 'evt-t1',
        runId: 'run-1',
        content: 'Checking DESeq2 inputs.',
        durationMs: 500,
        createdAt: '2026-04-01T10:00:00.600Z',
        seq: 3
      },
      {
        type: 'tool_call_completed',
        eventId: 'evt-tc1',
        runId: 'run-1',
        toolCallId: 'todo-1',
        toolName: 'todo',
        output: 'ok',
        details: {
          phases: [
            {
              id: 'p1',
              name: 'Pipeline',
              tasks: [
                { id: 't1', content: 'Normalize counts', status: 'completed' },
                { id: 't2', content: 'Plot volcano', status: 'in_progress' }
              ]
            }
          ]
        },
        isError: false,
        createdAt: '2026-04-01T10:00:01.000Z',
        seq: 4
      },
      {
        type: 'assistant_message_finalized',
        eventId: 'evt-a1',
        runId: 'run-1',
        content: 'Final differential expression summary.',
        createdAt: '2026-04-01T10:00:02.000Z',
        seq: 5
      },
      {
        type: 'run_completed',
        eventId: 'evt-r2',
        runId: 'run-1',
        durationMs: 2000,
        createdAt: '2026-04-01T10:00:02.100Z',
        seq: 6
      }
    ],
    inFlightEvents: []
  })

  const item: AgentExecutionItem = {
    id: 'call_sub_1',
    role: 'agent_execution',
    agentName: 'Researcher',
    task: 'Legacy task preview',
    argsPreview: '',
    argsJson: JSON.stringify({ task: 'Legacy task preview' }),
    status: 'done',
    steps: []
  }

  const html = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(SubagentSessionView, {
        item,
        cwd: '/project',
        transcript: {
          hasTranscript: state.hasTranscript,
          messages: state.reducerState.messages,
          activeRun: state.activeRun
        }
      })
    )
  )

  assert.match(html, /Run differential expression check/)
  assert.match(html, /Final differential expression summary\./)
  // Bottom ChatStatusDock renders the subagent's Todo pill (1/2 completed)
  assert.match(html, /data-phi-chat-status-dock="true"/)
  assert.match(html, /1\/2/)
  assert.doesNotMatch(html, /Legacy task preview/)
  // Processing group remains collapsed by default
  assert.match(html, /aria-expanded="false"/)
})
