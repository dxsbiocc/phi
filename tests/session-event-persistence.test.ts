import assert from 'node:assert/strict'
import test from 'node:test'

import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import { failureFields } from '../src/main/agent/session/session-runner-helpers'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import type {
  PersistedToolOutput,
  SessionEventInput,
  StoredSessionEvent
} from '../src/main/agent/session/session-store'

interface PersistenceHarness {
  appended: Array<{ sessionId: string; event: SessionEventInput }>
  deps: SessionEventPersistenceDeps
  persistedOutputs: Array<{
    sessionId: string
    input: { runId: string; toolCallId: string; output: string; inlineLimit?: number }
  }>
}

function phiEvent(value: Record<string, unknown>): PhiAgentEvent {
  return value as PhiAgentEvent
}

function run(overrides: Partial<SessionEventPersistenceRun> = {}): SessionEventPersistenceRun {
  return {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map(),
    ...overrides
  }
}

function createdAtFromSummary(
  summary: Record<string, unknown>
): { createdAt: string } | Record<string, never> {
  if (typeof summary.createdAt !== 'string') return {}
  return Number.isFinite(Date.parse(summary.createdAt)) ? { createdAt: summary.createdAt } : {}
}

function extractAssistantText(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const record = message as { role?: string; content?: unknown }
  if (record.role !== 'assistant' || !Array.isArray(record.content)) return ''
  return record.content
    .map((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? String((part as { text: string }).text)
        : ''
    )
    .join('')
}

function persistedOutput(input: { output: string }): PersistedToolOutput {
  if (input.output.length <= 8) {
    return { outputPreview: input.output, outputBytes: input.output.length, truncated: false }
  }
  return {
    outputPreview: `${input.output.slice(0, 8)}\n...saved`,
    outputPath: '/tool-outputs/output.txt',
    outputBytes: input.output.length,
    truncated: true,
    outputArtifact: {
      kind: 'tool_output',
      path: '/tool-outputs/output.txt',
      bytes: input.output.length
    }
  }
}

function harness(): PersistenceHarness {
  const appended: PersistenceHarness['appended'] = []
  const persistedOutputs: PersistenceHarness['persistedOutputs'] = []
  const appendSessionEvent = (sessionId: string, event: SessionEventInput): StoredSessionEvent => {
    appended.push({ sessionId, event })
    return {
      ...event,
      eventId: `event-${appended.length}`,
      sessionId,
      createdAt: typeof event.createdAt === 'string' ? event.createdAt : '2026-10-20T00:00:00.000Z'
    }
  }
  const persistSdkCompactionNotice: SessionEventPersistenceDeps['shared']['persistSdkCompactionNotice'] =
    (sessionId, runId, summary) => {
      if (summary.type !== 'notice' || summary.source !== 'compaction') return null
      const stored = appendSessionEvent(sessionId, {
        type: 'context_maintenance_notice',
        ...(runId ? { runId } : {}),
        noticeText: summary.message
      })
      return { source: 'phi', ...stored }
    }
  const persistSdkShakeEvent: SessionEventPersistenceDeps['shared']['persistSdkShakeEvent'] = (
    sessionId,
    runId,
    summary,
    reason
  ) => {
    if (summary.type !== 'auto_compaction_end' || summary.action !== 'shake') return null
    const stored = appendSessionEvent(sessionId, {
      type: 'context_shaken',
      ...(runId ? { runId } : {}),
      action: 'shake',
      ...(reason ? { reason } : {})
    })
    return { source: 'phi', ...stored }
  }
  return {
    appended,
    persistedOutputs,
    deps: {
      storage: {
        appendSessionEvent,
        persistToolOutput: (sessionId, input) => {
          persistedOutputs.push({ sessionId, input })
          return persistedOutput(input)
        },
        toolOutputInlineLimit: 20_000
      },
      shared: {
        createdAtFromSummary,
        extractAssistantText,
        persistSdkCompactionNotice,
        persistSdkShakeEvent,
        redactStructuredValue: (value) => value
      }
    }
  }
}

test('compaction events preserve notice priority, retry cleanup, reasons and persisted output', () => {
  const f = harness()
  const currentRun = run({ recordedFailureMessage: 'temporary failure' })
  const notice = persistSessionEvent(
    currentRun,
    phiEvent({ type: 'notice', source: 'compaction', message: 'maintenance' }),
    f.deps
  )
  assert.equal(notice.type, 'context_maintenance_notice')
  assert.equal(notice.runId, 'run-1')

  const retryStart = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'auto_retry_start',
      attempt: 1,
      errorMessage: '429 failed with Bearer secret_retry_token_12345'
    }),
    f.deps
  )
  assert.equal(retryStart.errorMessage, '429 failed with Bearer [redacted]')

  const retry = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'auto_retry_end',
      success: true,
      attempt: 1,
      finalError: 'failed with sk-live-secret123456',
      retryErrors: [
        {
          errorMessage: '429 Bearer retry_secret_token_999',
          errorClassificationMessage: 'internal upstream detail'
        }
      ]
    }),
    f.deps
  )
  assert.equal(currentRun.recordedFailureMessage, undefined)
  assert.deepEqual(retry, {
    type: 'auto_retry_end',
    success: true,
    attempt: 1,
    finalError: 'failed with [redacted]',
    retryErrors: [{ errorMessage: '429 Bearer [redacted]' }],
    runId: 'run-1'
  })

  persistSessionEvent(
    currentRun,
    phiEvent({ type: 'auto_compaction_start', action: 'handoff', reason: 'threshold' }),
    f.deps
  )
  const completed = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'auto_compaction_end',
      action: 'handoff',
      aborted: false,
      willRetry: false,
      result: {
        shortSummary: 'Short',
        summary: 'Long',
        firstKeptEntryId: 'entry-1',
        tokensBefore: 120
      },
      tokensAfter: 40
    }),
    f.deps
  )
  assert.equal(completed.type, 'context_compacted')
  assert.deepEqual(f.appended.at(-1), {
    sessionId: 'phi-1',
    event: {
      type: 'context_compacted',
      runId: 'run-1',
      action: 'handoff',
      reason: 'threshold',
      shortSummary: 'Short',
      summary: 'Long',
      tokensBefore: 120,
      tokensAfter: 40
    }
  })
})

test('assistant message events persist thinking and text before forwarding the final message', () => {
  const f = harness()
  const currentRun = run({
    thinkingBlocks: new Map([[9, 'stale']]),
    thinkingBlockStartedAtMs: new Map([[9, 0]])
  })
  assert.deepEqual(
    persistSessionEvent(
      currentRun,
      phiEvent({ type: 'message_start', message: { role: 'assistant' } }),
      f.deps
    ),
    { type: 'message_start', message: { role: 'assistant' }, runId: 'run-1' }
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_update',
      createdAt: '2026-10-20T00:00:01.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Inspect' }
    }),
    f.deps
  )
  const forwarded = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:03.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Inspect' },
          { type: 'text', text: 'Done.' }
        ]
      }
    }),
    f.deps
  )
  assert.deepEqual(
    f.appended.map(({ event }) => event),
    [
      {
        type: 'assistant_thinking_completed',
        runId: 'run-1',
        content: 'Inspect',
        createdAt: '2026-10-20T00:00:03.000Z',
        durationMs: 2000
      },
      {
        type: 'assistant_message_finalized',
        runId: 'run-1',
        content: 'Done.',
        createdAt: '2026-10-20T00:00:03.000Z'
      }
    ]
  )
  assert.equal(forwarded.runId, 'run-1')
  assert.deepEqual(forwarded.message, {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'Inspect' },
      { type: 'text', text: 'Done.' }
    ]
  })
})

test('error-ended assistant messages persist the answer text that streamed before the failure', () => {
  const f = harness()
  const currentRun = run()
  const forwarded = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:05.000Z',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'stream ended',
        content: [{ type: 'text', text: '正常回答' }]
      }
    }),
    f.deps
  )

  assert.deepEqual(
    f.appended.map(({ event }) => event),
    [
      {
        type: 'assistant_message_finalized',
        runId: 'run-1',
        content: '正常回答',
        createdAt: '2026-10-20T00:00:05.000Z'
      }
    ]
  )
  assert.equal(currentRun.recordedFailureMessage, 'stream ended')
  assert.equal(forwarded.runId, 'run-1')
})

test('error-ended assistant messages do not persist streamed error text as an answer', () => {
  const f = harness()
  const currentRun = run()
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:05.000Z',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'stream ended',
        content: [{ type: 'text', text: 'stream ended' }]
      }
    }),
    f.deps
  )

  assert.deepEqual(f.appended, [])
  assert.equal(currentRun.recordedFailureMessage, 'stream ended')
})

test('error-ended assistant messages without an error message do not persist answer text', () => {
  const f = harness()
  const currentRun = run()
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:05.000Z',
      message: {
        role: 'assistant',
        stopReason: 'error',
        content: [{ type: 'text', text: '正常回答' }]
      }
    }),
    f.deps
  )

  assert.deepEqual(f.appended, [])
  assert.equal(currentRun.recordedFailureMessage, '请求失败')
})

test('tool-result message_end reaches the provider tool family after the assistant family declines it', () => {
  const f = harness()
  const currentRun = run({
    pendingProviderToolCalls: new Map([
      ['provider-1', { toolName: 'web_fetch', args: { url: 'https://example.test' } }]
    ])
  })
  const forwarded = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:04.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'provider-1',
        content: [{ type: 'text', text: 'Fetched' }],
        isError: false
      }
    }),
    f.deps
  )
  assert.deepEqual(
    f.appended.map(({ event }) => event.type),
    ['tool_call_started', 'tool_call_completed']
  )
  assert.deepEqual(f.persistedOutputs, [
    {
      sessionId: 'phi-1',
      input: {
        runId: 'run-1',
        toolCallId: 'provider-1',
        output: 'Fetched',
        inlineLimit: 20_000
      }
    }
  ])
  assert.equal(forwarded.type, 'provider_tool_call_completed')
  assert.equal(forwarded.toolCallId, 'provider-1')
  assert.deepEqual(forwarded.args, { url: 'https://example.test' })
})

test('tool execution starts persist ordinary tools and give delegation starts priority', () => {
  const f = harness()
  const currentRun = run()
  const ordinary = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_execution_start',
      toolCallId: 'tool-1',
      toolName: 'bash',
      args: { command: 'pwd' }
    }),
    f.deps
  )
  const delegation = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_execution_start',
      toolCallId: 'agent-1',
      toolName: 'Reviewer',
      args: { task: 'review it' }
    }),
    f.deps
  )
  assert.deepEqual(ordinary, {
    type: 'tool_execution_start',
    toolCallId: 'tool-1',
    toolName: 'bash',
    args: { command: 'pwd' },
    runId: 'run-1'
  })
  assert.equal(delegation.type, 'agent_execution_started')
  assert.deepEqual(
    f.appended.map(({ event }) => event.type),
    ['tool_call_started', 'agent_execution_started']
  )
  assert.equal(currentRun.sdkToolCallIds.has('agent-1'), true)
  assert.equal(currentRun.agentToolCallIds.has('agent-1'), true)
})

test('a General start persists under a placeholder, not General, then the Greek name Phi gives the run', () => {
  const f = harness()
  const currentRun = run()
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_execution_start',
      toolCallId: 'general-1',
      toolName: 'General',
      args: { task: 'audit dependencies' }
    }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_execution_update',
      toolCallId: 'general-1',
      toolName: 'General',
      partialResult: {
        content: [{ type: 'text', text: 'Started Gamma (General) as run run_3.' }],
        details: { kind: 'agent_named', agent: 'Gamma', agentRunId: 'run_3' }
      }
    }),
    f.deps
  )
  assert.deepEqual(
    f.appended.map(({ event }) => ({
      type: event.type,
      agentName: event.agentName,
      agentRunId: event.agentRunId
    })),
    [
      { type: 'agent_execution_started', agentName: 'Agent', agentRunId: undefined },
      { type: 'agent_execution_named', agentName: 'Gamma', agentRunId: 'run_3' }
    ]
  )
})

test('agent delegation updates persist their step output and forward the stored step event', () => {
  const f = harness()
  const currentRun = run({
    agentToolCallIds: new Set(['agent-1']),
    session: { runtimeSessionId: 'runtime-1' }
  })
  const forwarded = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_execution_update',
      toolCallId: 'agent-1',
      toolName: 'Reviewer',
      partialResult: {
        details: {
          kind: 'agent_step',
          agent: 'Reviewer',
          agentRunId: 'agent-run-1',
          step: { id: 'step-1', toolName: 'read', status: 'done', output: 'checked' }
        }
      }
    }),
    f.deps
  )
  assert.equal(forwarded.type, 'agent_execution_step')
  assert.equal(forwarded.agentRunId, 'agent-run-1')
  assert.equal(forwarded.agentSessionId, 'runtime-1')
  assert.equal(f.appended.at(-1)?.event.type, 'agent_execution_step')
  assert.deepEqual(f.persistedOutputs[0]?.input, {
    runId: 'run-1',
    toolCallId: 'agent-1-step-1',
    output: 'checked',
    inlineLimit: 20_000
  })
})

test('delegation ends distinguish agent_started details from a completed foreground agent', () => {
  const f = harness()
  const currentRun = run({
    agentToolCallIds: new Set(['background-1', 'foreground-1']),
    session: { runtimeSessionId: 'runtime-1' }
  })
  const background = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_execution_end',
      toolCallId: 'background-1',
      toolName: 'Reviewer',
      result: { details: { kind: 'agent_started', agent: 'Reviewer', runId: 'agent-run-1' } },
      isError: false
    }),
    f.deps
  )
  const completed = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_execution_end',
      toolCallId: 'foreground-1',
      toolName: 'Reviewer',
      result: {
        content: [{ type: 'text', text: 'finished' }],
        details: { kind: 'agent_result', agent: 'Reviewer', toolCalls: 2 }
      },
      isError: false
    }),
    f.deps
  )
  assert.equal(background.type, 'agent_execution_background')
  assert.equal(background.agentRunId, 'agent-run-1')
  assert.equal(completed.type, 'agent_execution_completed')
  assert.deepEqual(
    f.appended.map(({ event }) => event.type),
    ['agent_execution_background', 'agent_execution_completed']
  )
  assert.equal(f.persistedOutputs.length, 1)
  assert.deepEqual([...currentRun.sdkToolCallIds], ['background-1', 'foreground-1'])
  assert.equal(currentRun.agentToolCallIds.size, 0)
})

test('ordinary tool ends persist notebook details and forward a bounded truncated result', () => {
  const f = harness()
  const currentRun = run()
  const forwarded = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_execution_end',
      toolCallId: 'notebook-1',
      toolName: 'notebook_run_cell',
      result: {
        output: '1234567890',
        details: {
          kind: 'notebook_execution',
          path: '/project/analysis.ipynb',
          cell: { id: 'cell-1', index: 0, cell_type: 'code' },
          execution: { state: 'completed', executionCount: 3 }
        }
      },
      isError: false
    }),
    f.deps
  )
  assert.deepEqual(f.appended.at(-1)?.event.details, {
    kind: 'notebook_execution',
    path: '/project/analysis.ipynb',
    cellId: 'cell-1',
    cellNumber: 1,
    cellType: 'code',
    executionState: 'completed',
    executionCount: 3
  })
  assert.deepEqual(forwarded.result, {
    output: '12345678\n...saved',
    outputPath: '/tool-outputs/output.txt',
    outputBytes: 10,
    truncated: true,
    outputArtifact: {
      kind: 'tool_output',
      path: '/tool-outputs/output.txt',
      bytes: 10
    },
    details: {
      kind: 'notebook_execution',
      path: '/project/analysis.ipynb',
      cellId: 'cell-1',
      cellNumber: 1,
      cellType: 'code',
      executionState: 'completed',
      executionCount: 3
    }
  })
  assert.equal(forwarded.runId, 'run-1')
})

test('the tool-end guard rejects non-string ids and withRunId only fills a missing run id', () => {
  const f = harness()
  const currentRun = run()
  const nonString = persistSessionEvent(
    currentRun,
    phiEvent({ type: 'tool_execution_end', toolCallId: 42, toolName: 'bash' }),
    f.deps
  )
  const existing = persistSessionEvent(
    currentRun,
    phiEvent({ type: 'custom_event', runId: 'external-run' }),
    f.deps
  )
  assert.deepEqual(nonString, {
    type: 'tool_execution_end',
    toolCallId: 42,
    toolName: 'bash',
    runId: 'run-1'
  })
  assert.deepEqual(existing, { type: 'custom_event', runId: 'external-run' })
  assert.deepEqual(f.appended, [])
  assert.deepEqual(f.persistedOutputs, [])
})

test('only the final successful assistant reply contributes run-local declared deliverables', () => {
  const f = harness()
  const currentRun = run()
  const messageEnd = (stopReason: string, text: string): void => {
    persistSessionEvent(
      currentRun,
      phiEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] }
      }),
      f.deps
    )
  }
  const text = 'Final report.\n\n<!-- phi:deliverables ["results/report.txt"] -->'
  messageEnd('toolUse', text)
  assert.equal(currentRun.finalDeliverablePaths, undefined)
  messageEnd('stop', text)
  assert.deepEqual(currentRun.finalDeliverablePaths, ['results/report.txt'])
  const separateRun = run({ runId: 'run-2' })
  assert.equal(separateRun.finalDeliverablePaths, undefined)
  persistSessionEvent(currentRun, phiEvent({ type: 'turn_start' }), f.deps)
  assert.equal(currentRun.finalDeliverablePaths, undefined)
  messageEnd('stop', text)
  messageEnd('stop', 'A revised closing reply without explicit deliverables.')
  assert.equal(currentRun.finalDeliverablePaths, undefined)
  messageEnd('stop', text)
  messageEnd('error', text)
  assert.equal(currentRun.finalDeliverablePaths, undefined)
  delete currentRun.recordedFailureMessage
  messageEnd('aborted', text)
  assert.equal(currentRun.finalDeliverablePaths, undefined)
  currentRun.cancelled = true
  messageEnd('stop', text)
  assert.equal(currentRun.finalDeliverablePaths, undefined)
})

test('message_end prefers authoritative part.thinking over truncated run.thinkingBlocks after REPLAY_GAP', () => {
  const f = harness()
  const currentRun = run()
  persistSessionEvent(
    currentRun,
    phiEvent({ type: 'message_start', message: { role: 'assistant' } }),
    f.deps
  )
  // Simulate partial thinking_delta before REPLAY_GAP dropped the rest.
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_update',
      createdAt: '2026-10-20T00:00:01.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Truncated' }
    }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:05.000Z',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: 'Truncated + complete authoritative reasoning.' },
          { type: 'text', text: 'Complete authoritative answer.' }
        ]
      }
    }),
    f.deps
  )

  assert.deepEqual(
    f.appended.map(({ event }) => event),
    [
      {
        type: 'assistant_thinking_completed',
        runId: 'run-1',
        content: 'Truncated + complete authoritative reasoning.',
        createdAt: '2026-10-20T00:00:05.000Z',
        durationMs: 4000
      },
      {
        type: 'assistant_message_finalized',
        runId: 'run-1',
        content: 'Complete authoritative answer.',
        createdAt: '2026-10-20T00:00:05.000Z'
      }
    ]
  )
})

test('error-ended message_end also prefers authoritative part.thinking over truncated run.thinkingBlocks', () => {
  const f = harness()
  const currentRun = run()
  persistSessionEvent(
    currentRun,
    phiEvent({ type: 'message_start', message: { role: 'assistant' } }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_update',
      createdAt: '2026-10-20T00:00:02.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Partial' }
    }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:07.000Z',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'upstream timeout',
        content: [{ type: 'thinking', thinking: 'Partial + full authoritative thought.' }]
      }
    }),
    f.deps
  )

  assert.deepEqual(
    f.appended.map(({ event }) => event),
    [
      {
        type: 'assistant_thinking_completed',
        runId: 'run-1',
        content: 'Partial + full authoritative thought.',
        createdAt: '2026-10-20T00:00:07.000Z',
        durationMs: 5000
      }
    ]
  )
})

test('message_end falls back to run.thinkingBlocks when authoritative part.thinking is missing or empty', () => {
  const f = harness()
  const currentRun = run()

  // Normal message_end with empty part.thinking.
  persistSessionEvent(
    currentRun,
    phiEvent({ type: 'message_start', message: { role: 'assistant' } }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_update',
      createdAt: '2026-10-20T00:00:01.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Streamed fallback' }
    }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:03.000Z',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'text', text: 'Answer.' }
        ]
      }
    }),
    f.deps
  )

  // Error message_end with missing part.thinking.
  persistSessionEvent(
    currentRun,
    phiEvent({ type: 'message_start', message: { role: 'assistant' } }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_update',
      createdAt: '2026-10-20T00:00:10.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Error fallback' }
    }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:12.000Z',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'stream interrupted',
        content: [{ type: 'thinking' }]
      }
    }),
    f.deps
  )

  assert.deepEqual(
    f.appended.map(({ event }) => event),
    [
      {
        type: 'assistant_thinking_completed',
        runId: 'run-1',
        content: 'Streamed fallback',
        createdAt: '2026-10-20T00:00:03.000Z',
        durationMs: 2000
      },
      {
        type: 'assistant_message_finalized',
        runId: 'run-1',
        content: 'Answer.',
        createdAt: '2026-10-20T00:00:03.000Z'
      },
      {
        type: 'assistant_thinking_completed',
        runId: 'run-1',
        content: 'Error fallback',
        createdAt: '2026-10-20T00:00:12.000Z',
        durationMs: 2000
      }
    ]
  )
})

test('shifted thinking contentIndex in message_end persists one authoritative event with preserved durationMs and no duplicate orphan', () => {
  const f = harness()
  const currentRun = run()

  // Normal message_end where thinking shifted from contentIndex 0 -> 1 (e.g. redacted_thinking at 0).
  persistSessionEvent(
    currentRun,
    phiEvent({ type: 'message_start', message: { role: 'assistant' } }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_update',
      createdAt: '2026-10-20T00:00:01.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Partial' }
    }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:05.000Z',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'thinking', thinking: 'Partial + complete shifted thought.' },
          { type: 'text', text: 'Final answer.' }
        ]
      }
    }),
    f.deps
  )

  // Error message_end with shifted thinking contentIndex.
  persistSessionEvent(
    currentRun,
    phiEvent({ type: 'message_start', message: { role: 'assistant' } }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_update',
      createdAt: '2026-10-20T00:00:10.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Partial err' }
    }),
    f.deps
  )
  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      createdAt: '2026-10-20T00:00:13.000Z',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'upstream failed',
        content: [
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'thinking', thinking: 'Partial err + full shifted thought.' }
        ]
      }
    }),
    f.deps
  )

  assert.deepEqual(
    f.appended.map(({ event }) => event),
    [
      {
        type: 'assistant_thinking_completed',
        runId: 'run-1',
        content: 'Partial + complete shifted thought.',
        createdAt: '2026-10-20T00:00:05.000Z',
        durationMs: 4000
      },
      {
        type: 'assistant_message_finalized',
        runId: 'run-1',
        content: 'Final answer.',
        createdAt: '2026-10-20T00:00:05.000Z'
      },
      {
        type: 'assistant_thinking_completed',
        runId: 'run-1',
        content: 'Partial err + full shifted thought.',
        createdAt: '2026-10-20T00:00:13.000Z',
        durationMs: 3000
      }
    ]
  )
})

test('policy denial and recovery clear stale recordedFailureProviderError', () => {
  const f = harness()
  const currentRun = run()

  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'Model request failed',
        providerError: {
          kind: 'billing',
          provider: 'deepseek',
          model: 'deepseek-chat',
          httpStatus: 402
        }
      }
    }),
    f.deps
  )
  assert.equal(currentRun.recordedFailureMessage, 'Model request failed')
  assert.equal(currentRun.recordedFailureProviderError?.kind, 'billing')

  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'tool_policy_denied',
      toolCallId: 'tool-deny-1',
      toolName: 'bash',
      reason: 'Command blocked by policy'
    }),
    f.deps
  )
  assert.equal(currentRun.recordedFailureMessage, 'Command blocked by policy')
  assert.equal(currentRun.recordedFailureProviderError, undefined)
})

test('persistAssistantMessageEnd forwards upgraded providerError when incoming detail is unknown', () => {
  const f = harness()
  const currentRun = run()

  const forwarded = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: '402 Insufficient Balance',
        provider: 'deepseek',
        model: 'deepseek-chat',
        providerError: { kind: 'unknown', provider: 'deepseek' }
      }
    }),
    f.deps
  ) as { message?: { providerError?: { kind: string; provider?: string } } }

  assert.equal(forwarded.message?.providerError?.kind, 'billing')
  assert.equal(forwarded.message?.providerError?.provider, 'deepseek')
})

test('failureFields does not persist guessed providerError for uncoded errors without provider provenance', () => {
  assert.equal(failureFields(new Error('Permission denied')).providerError, undefined)
  assert.equal(
    failureFields(new Error('Failed to read /data/billing/report.csv')).providerError,
    undefined
  )
  const providerFailure = Object.assign(new Error('402 Insufficient Balance'), {
    status: 402,
    provider: 'deepseek'
  })
  assert.deepEqual(failureFields(providerFailure).providerError, {
    kind: 'billing',
    provider: 'deepseek',
    httpStatus: 402
  })
})

test('persistAssistantMessageEnd redacts forwarded errorMessage and strips errorClassificationMessage', () => {
  const f = harness()
  const currentRun = run()

  const forwarded = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'Auth failed with sk-secret1234567890abcd',
        errorClassificationMessage: '401 Unauthorized',
        provider: 'openai',
        model: 'gpt-5'
      }
    }),
    f.deps
  ) as {
    message?: {
      errorMessage?: string
      errorClassificationMessage?: unknown
      providerError?: { kind: string }
    }
  }

  assert.equal(forwarded.message?.errorMessage, currentRun.recordedFailureMessage)
  assert.doesNotMatch(forwarded.message?.errorMessage ?? '', /sk-secret1234567890abcd/)
  assert.equal('errorClassificationMessage' in (forwarded.message ?? {}), false)
  assert.equal(forwarded.message?.providerError?.kind, 'authentication')
})

test('persistFailedCompaction redacts secrets in persisted errorMessage', () => {
  const f = harness()
  const currentRun = run()

  persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'auto_compaction_end',
      action: 'handoff',
      aborted: false,
      willRetry: false,
      errorMessage: 'Failed with Authorization: Bearer secret_token_1234567890'
    }),
    f.deps
  )

  const stored = f.appended.find(({ event }) => event.type === 'context_compaction_failed')
  assert.ok(stored)
  assert.doesNotMatch(String(stored.event.errorMessage ?? ''), /secret_token_1234567890/)
})

test('persistAssistantMessageEnd strips forged extra fields and invalid providerError objects before forwarding', () => {
  const f = harness()
  const currentRun = run()

  const forwardedWithExtra = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'Model request failed',
        providerError: {
          kind: 'billing',
          provider: 'bad\ninjected',
          extraSecret: 'sk-leak1234567890'
        }
      }
    }),
    f.deps
  ) as { message?: { providerError?: Record<string, unknown> } }

  assert.deepEqual(forwardedWithExtra.message?.providerError, { kind: 'billing' })

  const forwardedWithGarbage = persistSessionEvent(
    currentRun,
    phiEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'error',
        providerError: {
          kind: 'not_a_valid_kind',
          injected: 'secret'
        }
      }
    }),
    f.deps
  ) as { message?: Record<string, unknown> }

  assert.equal('providerError' in (forwardedWithGarbage.message ?? {}), false)
})
