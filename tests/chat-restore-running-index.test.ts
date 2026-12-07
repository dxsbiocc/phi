import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'

function event(
  type: string,
  data: Record<string, unknown>,
  index: number
): Record<string, unknown> {
  return {
    source: 'phi',
    type,
    eventId: `event-${index}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    ...data
  }
}

function completedHistory(count: number): unknown[] {
  const events: unknown[] = []
  for (let n = 0; n < count / 4; n++) {
    const runId = `r${n}`
    events.push(
      event('user_message', { content: `query ${n}` }, events.length),
      event('run_started', { runId }, events.length + 1),
      event(
        'tool_call_started',
        { runId, toolCallId: `t${n}`, toolName: 'bash' },
        events.length + 2
      ),
      event('run_completed', { runId }, events.length + 3)
    )
  }
  return events
}

test('indexed restoration preserves the complete former 10k and 100k timeline output', () => {
  // Goldens are SHA-256 of JSON output from the unmodified full-scan restoration.
  // They cover order, fields, terminal status, timestamps, durations and synthetic IDs.
  for (const [count, expected] of [
    [10_000, 'cc4e9c7034a4e365e0716e75c9887d76e68e110970962bd97862dab107bd49a5'],
    [100_000, '8aebf97808c8bdfbda6ede064330b61999dc0454f00761d0603239b13eb3256d']
  ] as const) {
    const rows = chatItemsFromSessionMessages(completedHistory(count))
    assert.equal(rows.length, count)
    assert.equal(createHash('sha256').update(JSON.stringify(rows)).digest('hex'), expected)
  }
})

test('only the matching and runless foreground rows finalize; background agents keep running', () => {
  const messages = [
    event('tool_call_started', { runId: 'a', toolCallId: 'a1' }, 1),
    event('tool_call_started', { runId: 'b', toolCallId: 'b1' }, 2),
    event('tool_call_started', { toolCallId: 'legacy' }, 3),
    event(
      'agent_execution_background',
      { runId: 'b', toolCallId: 'background', agentName: 'Agent' },
      4
    ),
    event('run_completed', { runId: 'b' }, 5),
    event('run_interrupted', { runId: 'other' }, 6)
  ]
  const statuses = chatItemsFromSessionMessages(messages).flatMap((row) =>
    row.role === 'tool' || row.role === 'agent_execution' ? [[row.id, row.status]] : []
  )
  assert.deepEqual(statuses, [
    ['a1', 'running'],
    ['b1', 'done'],
    ['legacy', 'done'],
    ['background', 'running']
  ])
})

test('agent metadata can convert a completed tool into a newly running agent row', () => {
  const messages = [
    event('tool_call_started', { runId: 'a', toolCallId: 'agent-tool' }, 1),
    event('tool_call_completed', { runId: 'a', toolCallId: 'agent-tool' }, 2),
    event('agent_execution_named', { runId: 'a', toolCallId: 'agent-tool', agentName: 'Sigma' }, 3),
    event('run_interrupted', { runId: 'a' }, 4)
  ]
  const row = chatItemsFromSessionMessages(messages).find((item) => item.role === 'agent_execution')
  assert.equal(row?.status, 'error')
})

test('removing a deployment notice preserves later tool completion indices', () => {
  const messages = [
    event('remote_kernel_deployment_progress', { runId: 'a', phase: 'checking' }, 1),
    event('tool_call_started', { runId: 'b', toolCallId: 'later' }, 2),
    event('run_completed', { runId: 'a' }, 3),
    event('tool_call_completed', { runId: 'b', toolCallId: 'later', output: 'kept output' }, 4)
  ]
  const rows = chatItemsFromSessionMessages(messages)
  assert.equal(
    rows.some((row) => row.id === 'remote-kernel-deployment-a'),
    false
  )
  const tool = rows.find((row) => row.role === 'tool')
  assert.equal(tool?.status, 'done')
  assert.equal(tool?.output, 'kept output')
})

test('retry removes stale tool index entries and handles late completion without resurrecting rows', () => {
  const messages = [
    event('user_message', { content: 'retry me' }, 1),
    event('tool_call_started', { runId: 'a', toolCallId: 'discarded' }, 2),
    event('user_message_retry', { userMessageId: 'event-1' }, 3),
    event('tool_call_completed', { runId: 'a', toolCallId: 'discarded', output: 'late' }, 4),
    event('tool_call_started', { runId: 'b', toolCallId: 'new' }, 5),
    event('run_completed', { runId: 'b' }, 6)
  ]
  const rows = chatItemsFromSessionMessages(messages)
  assert.deepEqual(
    rows.filter((row) => row.role === 'tool').map((row) => [row.id, row.status]),
    [['new', 'done']]
  )
})

test('retry suppresses late out-of-order start and unmirrored completion from discarded runs while preserving active out-of-order tools', () => {
  const messages = [
    event('user_message', { content: 'retry me' }, 1),
    event('tool_call_completed', { runId: 'a', toolCallId: 'discarded-ooo', toolName: 'todo' }, 2),
    event('user_message_retry', { runId: 'b', userMessageId: 'event-1' }, 3),
    event('tool_call_started', { runId: 'a', toolCallId: 'discarded-ooo', toolName: 'todo' }, 4),
    event(
      'tool_call_completed',
      { runId: 'a', toolCallId: 'discarded-unmirrored', toolName: 'todo' },
      5
    ),
    event('tool_call_completed', { runId: 'b', toolCallId: 'active-ooo', toolName: 'todo' }, 6),
    event(
      'tool_call_started',
      { runId: 'b', toolCallId: 'active-ooo', toolName: 'todo', args: { ops: [] } },
      7
    ),
    event('run_completed', { runId: 'b' }, 8)
  ]
  const rows = chatItemsFromSessionMessages(messages)
  assert.deepEqual(
    rows.filter((row) => row.role === 'tool').map((row) => [row.id, row.status]),
    [['active-ooo', 'done']]
  )
})
