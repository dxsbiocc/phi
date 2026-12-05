import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import type { AgentEventSummary, ChatItem } from '../src/renderer/src/types'

const createdAt = '2026-12-01T10:00:00.000Z'

function history(count: number): ChatItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `historical-${index}`,
    role: 'assistant',
    content: 'Completed historical text'
  }))
}

function textDelta(contentIndex: number, delta = 'x'): AgentEventSummary {
  return {
    type: 'message_update',
    createdAt,
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', contentIndex, delta }
  }
}

function countArrayCopies(messages: ChatItem[]): { messages: ChatItem[]; copies: () => number } {
  let iterations = 0
  return {
    messages: new Proxy(messages, {
      get(target, key, receiver) {
        if (key === Symbol.iterator) iterations += 1
        return Reflect.get(target, key, receiver)
      }
    }),
    copies: () => iterations
  }
}

test('100 streamed slots copy a 10,000-item immutable transcript only once per batch', () => {
  const historical = history(10_000)
  Object.freeze(historical)
  const counted = countArrayCopies(historical)
  const initial = createAgentEventReducerState(counted.messages)
  const events = Array.from({ length: 100 }, (_, i) => textDelta(i))
  const result = reduceAgentEventBatch(initial, events)
  assert.equal(counted.copies(), 1)
  assert.equal(initial.messages.length, 10_000)
  assert.equal(initial.nextId, 0)
  assert.equal(initial.textBlockIds.size, 0)
  assert.equal(result.messages.length, 10_100)
  assert.notEqual(result.messages, initial.messages)
  assert.equal(result.messages[9999], initial.messages[9999])
  assert.equal(result.nextId, 100)
  assert.equal(result.textBlockIds.size, 100)
  assert.deepEqual(
    result,
    events.reduce(reduceAgentEventState, createAgentEventReducerState(historical))
  )
})

test('empty batches, ignored events and identical partial tool outputs preserve exact state', () => {
  const first = reduceAgentEventState(createAgentEventReducerState(history(10_000)), {
    type: 'tool_execution_start',
    toolCallId: 'tool-1',
    toolName: 'bash'
  })
  const toolUpdate: AgentEventSummary = {
    type: 'tool_execution_update',
    toolCallId: 'tool-1',
    partialResult: { output: 'output' }
  }
  const updated = reduceAgentEventState(first, toolUpdate)
  const counted = countArrayCopies(updated.messages)
  const initial = { ...updated, messages: counted.messages }
  const noOps: AgentEventSummary[] = [
    { type: 'plan_run_updated', runId: 'plan' },
    { type: 'turn_start' },
    { type: 'message_start', message: { role: 'assistant' } },
    { type: 'auto_compaction_end', skipped: true },
    { type: 'tool_execution_update', toolCallId: 'unknown', partialResult: { output: 'x' } },
    toolUpdate
  ]
  assert.equal(reduceAgentEventBatch(initial, []), initial)
  assert.equal(reduceAgentEventBatch(initial, noOps), initial)
  assert.equal(counted.copies(), 0)
})

test('a mixed batch has precisely the same ordered lifecycle, approval, text, tool and agent state as single events', () => {
  const event = (type: string, extra: Omit<AgentEventSummary, 'type'> = {}): AgentEventSummary => ({
    type,
    createdAt,
    runId: 'run-1',
    ...extra
  })
  const events: AgentEventSummary[] = [
    event('run_started'),
    event('message_start', { message: { role: 'assistant' } }),
    event('message_update', {
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'reason' }
    }),
    textDelta(1, 'first'),
    event('tool_execution_start', { toolCallId: 'tool-1', toolName: 'bash' }),
    event('approval_requested', { approvalId: 'a1', toolCallId: 'tool-1', toolName: 'bash' }),
    event('approval_approved', { approvalId: 'a1', toolCallId: 'tool-1', toolName: 'bash' }),
    event('tool_execution_update', {
      toolCallId: 'tool-1',
      partialResult: { output: 'progress' }
    }),
    event('tool_execution_end', { toolCallId: 'tool-1', result: { output: 'done' } }),
    event('agent_execution_started', {
      toolCallId: 'agent-1',
      agentName: 'General',
      task: 'Audit'
    }),
    event('agent_execution_step', {
      toolCallId: 'agent-1',
      step: { id: 'step-1', toolName: 'read', status: 'done', output: 'read' }
    }),
    event('agent_execution_completed', { toolCallId: 'agent-1', finalReport: 'reviewed' }),
    textDelta(2, 'last'),
    event('message_end', { message: { role: 'assistant' } }),
    event('run_completed')
  ]
  const historical = history(10)
  Object.freeze(historical)
  const initial = createAgentEventReducerState(historical)
  const expected = events.reduce(reduceAgentEventState, initial)
  const actual = reduceAgentEventBatch(initial, events)
  assert.deepEqual(actual, expected)
  assert.deepEqual(
    actual.messages.slice(10).map((item) => item.role),
    ['run', 'thinking', 'assistant', 'tool', 'warning', 'agent_execution', 'assistant', 'run']
  )
  assert.equal(initial.messages.length, 10)
  assert.equal(initial.nextId, 0)
  assert.equal(initial.textBlockIds.size, 0)
  assert.equal(initial.thinkingBlockIds.size, 0)
  assert.equal(actual.messages[0], historical[0])
})
