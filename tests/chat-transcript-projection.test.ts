import assert from 'node:assert/strict'
import test from 'node:test'
import {
  type AgentEventReducerState,
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventBatch,
  reduceAgentEventState,
  replaceAgentEventMessages
} from '../src/renderer/src/lib/agentEventReducer'
import {
  firstTranscriptContentChange,
  transcriptStructureKey
} from '../src/renderer/src/features/chat/lib/agentEventContentRevision'
import {
  memoizedPromptHistory,
  projectChatTranscript,
  projectedRenderGroupAt,
  type ChatTranscriptProjection
} from '../src/renderer/src/features/chat/lib/chatTranscriptProjection'
import {
  materializeChatTranscript,
  SegmentedChatTranscript
} from '../src/renderer/src/features/chat/lib/chatTranscriptSource'
import {
  failedUserMessageStates,
  filterTranscriptMessages,
  messageScrollMarker
} from '../src/renderer/src/lib/chatListMemo'
import { groupMessages, activeProcessingGroupIndex } from '../src/renderer/src/lib/chatRenderGroups'
import { planReviewShownInTranscript } from '../src/renderer/src/features/plan/lib/planReview'
import { forkUserMessageIdByAssistant } from '../src/renderer/src/lib/chatFork'
import { runningAgentRuns } from '../src/renderer/src/lib/agentRunsOverview'
import { latestTodoSnapshot } from '../src/renderer/src/lib/todoPanel'
import { promptHistoryFromMessages } from '../src/renderer/src/lib/promptHistory'
import type { AgentEventSummary, ChatItem } from '../src/renderer/src/types'
import { selectSessionShellState, useSessionStore } from '../src/renderer/src/stores/sessionStore'
import { suggestedNextActionPlaceholderFromMessages } from '../src/renderer/src/lib/suggestedNextAction'

const startTime = '2026-12-01T10:00:00.000Z'
const endTime = '2026-12-01T10:01:00.000Z'
const options = {
  activeRun: true,
  openPlanReviewId: null as string | null,
  lostAgentRuns: new Set<string>()
}

function delta(
  type: 'text_delta' | 'thinking_delta',
  contentIndex: number,
  text = 'x'
): AgentEventSummary {
  return {
    type: 'message_update',
    createdAt: endTime,
    message: { role: 'assistant' },
    assistantMessageEvent: { type, contentIndex, delta: text }
  }
}

function user(id: string): ChatItem {
  return { id: `user-${id}`, role: 'user', content: `prompt ${id}` }
}

function historicalMessages(turnCount: number): ChatItem[] {
  return Array.from({ length: turnCount }, (_, i): ChatItem[] => [
    user(`old-${i}`),
    { id: `started-${i}`, role: 'run', event: 'started', runId: `run-${i}`, createdAt: startTime },
    {
      id: `think-${i}`,
      role: 'thinking',
      content: 'considered',
      durationMs: 1000,
      createdAt: startTime
    },
    {
      id: `tool-${i}`,
      role: 'tool',
      toolName: 'read',
      argsPreview: '',
      argsJson: '',
      output: 'data',
      status: 'done'
    },
    { id: `answer-${i}`, role: 'assistant', content: 'answer' },
    {
      id: `completed-${i}`,
      role: 'run',
      event: i % 7 === 0 ? 'failed' : 'completed',
      runId: `run-${i}`,
      createdAt: endTime
    }
  ]).flat()
}

function activeState(turnCount: number): AgentEventReducerState {
  const messages = [...historicalMessages(turnCount), user('active')]
  return reduceAgentEventBatch(createAgentEventReducerState(messages), [
    { type: 'run_started', runId: 'active', createdAt: startTime },
    delta('thinking_delta', 0, 'thinking'),
    delta('text_delta', 1, 'streaming')
  ])
}

function assertEquivalent(projection: ChatTranscriptProjection): void {
  const { messages: source, options } = projection
  const messages = materializeChatTranscript(source)
  const filtered = filterTranscriptMessages(messages, (item) =>
    planReviewShownInTranscript(item, options.openPlanReviewId)
  )
  const groups = groupMessages(filtered, options)
  assert.deepEqual(
    projection.virtualItems.map((item) => item.id),
    groups.map((group) => group.key)
  )
  assert.deepEqual(
    projection.virtualItems.map((_, index) => projectedRenderGroupAt(projection, index)),
    groups
  )
  assert.equal(
    projection.activeProcessingIndex,
    activeProcessingGroupIndex(groups, options.activeRun)
  )
  assert.deepEqual(projection.marker, messageScrollMarker(filtered))
  assert.deepEqual(projection.userMessageStates, failedUserMessageStates(messages))
  assert.deepEqual(projection.assistantForkAnchors, forkUserMessageIdByAssistant(filtered))
  assert.deepEqual(projection.runningAgents, runningAgentRuns(messages, options.lostAgentRuns))
  assert.deepEqual(projection.todoSnapshot, latestTodoSnapshot(messages))
  assert.deepEqual(memoizedPromptHistory(messages), promptHistoryFromMessages(messages))
}

test('existing thinking/text deltas only rederive the active user turn even when intermediate snapshots are skipped', () => {
  const initial = activeState(2_000)
  const prior = projectChatTranscript(null, initial.messages, options)
  const prompts = memoizedPromptHistory(initial.messages)
  assert.equal(prior.tailStart, 12_000)
  const middle = reduceAgentEventState(initial, delta('thinking_delta', 0))
  const next = reduceAgentEventBatch(middle, [delta('text_delta', 1), delta('thinking_delta', 0)])
  assert.notEqual(next.messages, initial.messages)
  assert.equal(transcriptStructureKey(initial.messages), transcriptStructureKey(next.messages))
  assert.equal(firstTranscriptContentChange(initial.messages, next.messages), prior.tailStart + 2)

  const projected = projectChatTranscript(prior, next.messages, options)
  assert.equal(projected.historicalGroups, prior.historicalGroups)
  assert.equal(projected.virtualItems, prior.virtualItems)
  assert.equal(projected.marker, prior.marker)
  assert.equal(projected.userMessageStates, prior.userMessageStates)
  assert.equal(projected.assistantForkAnchors, prior.assistantForkAnchors)
  assert.equal(projected.runningAgents, prior.runningAgents)
  assert.equal(projected.todoSnapshot, prior.todoSnapshot)
  assert.equal(memoizedPromptHistory(next.messages), prompts)
  assert.notEqual(projected.tailGroups, prior.tailGroups)
  assert.equal(projectChatTranscript(projected, next.messages, { ...options }), projected)
  assertEquivalent(projected)

  // Reusable previous snapshots are immutable, including two forks of a reducer state.
  assert.deepEqual(
    prior.tailGroups,
    projectChatTranscript(null, initial.messages, options).tailGroups
  )
  const sibling = reduceAgentEventState(initial, delta('text_delta', 1, ' sibling'))
  assertEquivalent(projectChatTranscript(projected, sibling.messages, options))
})

test('unknown replacements and mixed batches do not inherit content-only revision proofs', () => {
  const initial = activeState(3)
  const prior = projectChatTranscript(null, initial.messages, options)
  const changed = reduceAgentEventBatch(initial, [
    delta('text_delta', 1),
    { type: 'tool_execution_start', toolCallId: 'live-tool', toolName: 'bash' },
    delta('thinking_delta', 0)
  ])
  assert.equal(firstTranscriptContentChange(initial.messages, changed.messages), undefined)
  const projected = projectChatTranscript(prior, changed.messages, options)
  assertEquivalent(projected)
  assert.notEqual(prior.historicalGroups, projected.historicalGroups)
  const terminal = reduceAgentEventBatch(changed, [
    { type: 'run_failed', runId: 'active', createdAt: endTime },
    { type: 'message_end', message: { role: 'assistant' } }
  ])
  assertEquivalent(
    projectChatTranscript(projected, terminal.messages, { ...options, activeRun: false })
  )
  const replacement = replaceAgentEventMessages(terminal, [user('another-session')])
  assertEquivalent(projectChatTranscript(projected, replacement.messages, options))
  assert.notEqual(
    memoizedPromptHistory(replacement.messages),
    memoizedPromptHistory(initial.messages)
  )
})

test('historical content changes and new assistant blocks fall back without losing old card updates', () => {
  const initial = activeState(2)
  const prior = projectChatTranscript(null, initial.messages, options)
  const historicalDelta = reduceAgentEventState(
    { ...initial, textBlockIds: new Map(initial.textBlockIds).set(2, 'answer-0') },
    delta('text_delta', 2, ' corrected')
  )
  const projected = projectChatTranscript(prior, historicalDelta.messages, options)
  assert.notEqual(projected.historicalGroups, prior.historicalGroups)
  assertEquivalent(projected)

  const appended = reduceAgentEventState(historicalDelta, delta('text_delta', 3))
  assert.equal(firstTranscriptContentChange(historicalDelta.messages, appended.messages), undefined)
  assertEquivalent(projectChatTranscript(projected, appended.messages, options))
})

test('visibility decisions and active run completion can alter groups despite identical message identities', () => {
  const initial = activeState(1)
  const review: ChatItem = {
    id: 'review',
    role: 'plan_review',
    title: 'Plan',
    reviewId: 'pending-review',
    planFilePath: '/tmp/plan.md',
    content: 'Plan content',
    status: 'pending'
  }
  const withReview = replaceAgentEventMessages(initial, [...initial.messages, review])
  const open = { ...options, openPlanReviewId: 'pending-review' }
  const hidden = projectChatTranscript(null, withReview.messages, open)
  assert.equal(
    hidden.virtualItems.some((item) => item.id === 'review'),
    false
  )
  const visible = projectChatTranscript(hidden, withReview.messages, options)
  assert.equal(
    visible.virtualItems.some((item) => item.id === 'review'),
    true
  )
  assertEquivalent(visible)
  assertEquivalent(
    projectChatTranscript(visible, withReview.messages, { ...options, activeRun: false })
  )
})

test('run started without an earlier user and an incomplete empty turn preserve full grouping semantics', () => {
  const started = reduceAgentEventState(createAgentEventReducerState(), {
    type: 'run_started',
    runId: 'first',
    createdAt: startTime
  })
  const before = projectChatTranscript(null, started.messages, options)
  assertEquivalent(before)
  const firstDelta = reduceAgentEventState(started, delta('thinking_delta', 0))
  const initial = projectChatTranscript(before, firstDelta.messages, options)
  const next = reduceAgentEventState(firstDelta, delta('thinking_delta', 0))
  assertEquivalent(projectChatTranscript(initial, next.messages, options))
})

test('large history projection never reads historical message slots on certified content-only update', () => {
  const state = activeState(5_000)
  // Count reads in the renderer projection, not the reducer's unavoidable immutable-array copy.
  let reads = 0
  const next = reduceAgentEventState(state, delta('text_delta', 1))
  const previous = projectChatTranscript(null, state.messages, options)
  // Array index accesses by further projection reads are caught with property accessors, without
  // changing the array's identity or any element value, preserving the revision proof.
  for (let i = 0; i < previous.tailStart; i += 1) {
    const value = next.messages[i]
    Object.defineProperty(next.messages, i, {
      configurable: true,
      enumerable: true,
      get() {
        reads += 1
        return value
      }
    })
  }
  const actual = projectChatTranscript(previous, next.messages, options)
  assert.equal(reads, 0)
  assert.equal(actual.virtualItems, previous.virtualItems)
  assert.equal(actual.historicalGroups, previous.historicalGroups)
})

test('100k historical slots stay untouched by the published reducer, shell selector and renderer projection', () => {
  const initial = activeState(16_667)
  // Prime the same projection and title/prompt caches that ChatView/the shell
  // have before the first existing text delta switches storage representation.
  const source = agentEventTranscript(initial)
  const prior = projectChatTranscript(null, source, options)
  const shell = { ...useSessionStore.getState(), activeSessionName: null }
  const shellBefore = selectSessionShellState({ ...shell, agentEventState: initial })
  const prompts = memoizedPromptHistory(source)

  const warm = reduceAgentEventState(initial, delta('text_delta', 1))
  const warmSource = agentEventTranscript(warm)
  assert.ok(warmSource instanceof SegmentedChatTranscript)
  const warmProjection = projectChatTranscript(prior, warmSource, options)
  assert.equal(warmProjection.historicalGroups, prior.historicalGroups)

  let historicalReads = 0
  for (let i = 0; i < warmSource.history.length; i += 1) {
    const value = warmSource.history[i]
    Object.defineProperty(warmSource.history, i, {
      configurable: true,
      enumerable: true,
      get() {
        historicalReads += 1
        return value
      }
    })
  }
  const next = reduceAgentEventBatch(warm, [
    delta('thinking_delta', 0),
    ...Array.from({ length: 15 }, () => delta('text_delta', 1))
  ])
  const nextSource = agentEventTranscript(next)
  assert.ok(nextSource instanceof SegmentedChatTranscript)
  assert.equal(nextSource.history, warmSource.history)
  assert.notEqual(nextSource.tail, warmSource.tail)

  // Exactly the same paths used by the production components. Assert even an
  // incidental call to the compatibility array accessor is impossible here.
  const materialize = nextSource.materialize.bind(nextSource)
  nextSource.materialize = () => {
    throw new Error('Hot path must not materialize the full transcript')
  }
  const projected = projectChatTranscript(warmProjection, nextSource, options)
  assert.equal(projected.historicalGroups, prior.historicalGroups)
  assert.equal(projected.virtualItems, prior.virtualItems)
  assert.equal(memoizedPromptHistory(nextSource), prompts)
  assert.deepEqual(selectSessionShellState({ ...shell, agentEventState: next }), shellBefore)
  assert.equal(suggestedNextActionPlaceholderFromMessages(nextSource), null)
  assert.equal(historicalReads, 0)

  // Explicit legacy access is lossless and memoized, not a pseudo-array or a
  // mutable view of the latest state. Existing array callers retain semantics.
  nextSource.materialize = materialize
  const full = next.messages
  assert.ok(Array.isArray(full))
  assert.equal(next.messages, full)
  assert.equal(full.length, initial.messages.length)
  assert.equal(Object.keys(next).join(','), Object.keys(initial).join(','))
  assert.equal(transcriptStructureKey(full), transcriptStructureKey(source))
  assert.notDeepEqual(warm.messages.at(-1), next.messages.at(-1))
  assert.equal(next.messages[0], initial.messages[0])
  assertEquivalent(projected)
})

test('segmented snapshots handle a certified mixed tail batch and fall back for historical point edits', () => {
  const initial = activeState(3_000)
  const warm = reduceAgentEventState(initial, delta('text_delta', 1))
  assert.ok(agentEventTranscript(warm) instanceof SegmentedChatTranscript)
  const materialized = warm.messages
  const mixed: AgentEventSummary[] = [
    delta('text_delta', 1),
    { type: 'tool_execution_start', toolCallId: 'mixed', toolName: 'bash' },
    delta('thinking_delta', 0)
  ]
  const next = reduceAgentEventBatch(warm, mixed)
  assert.ok(agentEventTranscript(next) instanceof SegmentedChatTranscript)
  assert.deepEqual(next, mixed.reduce(reduceAgentEventState, { ...warm }))
  assert.equal(warm.messages, materialized)

  // Re-link a block to an earlier turn while preserving a real segmented state
  // instance; the fast path must explicitly decline this historical point edit.
  const branch = reduceAgentEventState(
    {
      ...initial,
      textBlockIds: new Map(initial.textBlockIds).set(3, 'answer-0')
    },
    delta('thinking_delta', 0)
  )
  assert.ok(agentEventTranscript(branch) instanceof SegmentedChatTranscript)
  const altered = reduceAgentEventBatch(branch, [delta('text_delta', 1), delta('text_delta', 3)])
  assert.ok(Array.isArray(agentEventTranscript(altered)))
  const previousAnswer = branch.messages.find((item) => item.id === 'answer-0')
  const nextAnswer = altered.messages.find((item) => item.id === 'answer-0')
  assert.equal(previousAnswer?.role, 'assistant')
  assert.equal(nextAnswer?.role, 'assistant')
  assert.equal(previousAnswer?.content, 'answer')
  assert.equal(nextAnswer?.content, 'answerx')
  assertEquivalent(projectChatTranscript(null, agentEventTranscript(altered), options))
})

const toolStart = (id: string, name = 'bash'): AgentEventSummary => ({
  type: 'tool_execution_start',
  toolCallId: id,
  toolName: name,
  args: { command: 'fixed' },
  runId: 'active',
  createdAt: startTime
})
const toolEnd = (id: string, output = 'done'): AgentEventSummary => ({
  type: 'tool_execution_end',
  toolCallId: id,
  result: { output },
  runId: 'active',
  createdAt: endTime
})

test('ordinary tool start/end and thinking appends retain the 100k historical prefix with exact marker and lookup work', () => {
  const base = activeState(16_667)
  const initial = {
    ...base,
    messages: [
      {
        id: 'hidden-agent',
        role: 'agent_execution',
        agentName: 'General',
        task: 'hidden history',
        argsPreview: '',
        argsJson: '{}',
        steps: [],
        status: 'done',
        hiddenFromTranscript: true
      } as ChatItem,
      ...base.messages
    ]
  }
  const warm = reduceAgentEventState(initial, delta('text_delta', 1))
  const source = agentEventTranscript(warm)
  assert.ok(source instanceof SegmentedChatTranscript)
  const before = projectChatTranscript(null, source, options)
  const prompts = memoizedPromptHistory(source)
  let historicalReads = 0
  for (let index = 0; index < source.history.length; index++) {
    const item = source.history[index]
    Object.defineProperty(source.history, index, {
      enumerable: true,
      get() {
        historicalReads++
        return item
      }
    })
  }

  const started = reduceAgentEventState(warm, toolStart('new-tool'))
  const startedSource = agentEventTranscript(started)
  assert.ok(startedSource instanceof SegmentedChatTranscript)
  assert.equal(startedSource.history, source.history)
  // The first new id must prove absence against the exact historical prefix.
  assert.equal(historicalReads, source.history.length)
  const startedProjection = projectChatTranscript(before, startedSource, options)
  assert.equal(startedProjection.historicalGroups, before.historicalGroups)
  assert.equal(startedProjection.marker.length, before.marker.length + 1)
  assert.equal(startedProjection.marker.lastId, 'new-tool')
  assert.equal(memoizedPromptHistory(startedSource), prompts)
  assert.equal(historicalReads, source.history.length)

  const ended = reduceAgentEventBatch(started, [
    toolStart('new-tool'),
    plainToolProgress('new-tool', 'part'),
    toolEnd('new-tool')
  ])
  const endedSource = agentEventTranscript(ended)
  assert.ok(endedSource instanceof SegmentedChatTranscript)
  const endedProjection = projectChatTranscript(startedProjection, endedSource, options)
  const reset = reduceAgentEventState(ended, {
    type: 'message_start',
    message: { role: 'assistant' }
  })
  assert.equal(agentEventTranscript(reset), endedSource)
  assert.equal(reset.thinkingBlockIds.size, 0)
  assert.equal(reset.textBlockIds.size, 0)
  const thinking = reduceAgentEventBatch(reset, [
    delta('thinking_delta', 0, 'new thought'),
    delta('thinking_delta', 0, '!')
  ])
  const thinkingSource = agentEventTranscript(thinking)
  assert.ok(thinkingSource instanceof SegmentedChatTranscript)
  // Skip intermediate snapshots: the explicit append proof must still hold.
  const projection = projectChatTranscript(before, thinkingSource, options)
  assert.equal(projection.historicalGroups, before.historicalGroups)
  assert.equal(projection.userMessageStates, before.userMessageStates)
  assert.equal(projection.assistantForkAnchors, before.assistantForkAnchors)
  assert.equal(projection.runningAgents, before.runningAgents)
  assert.equal(projection.todoSnapshot, before.todoSnapshot)
  assert.equal(projection.virtualItems, before.virtualItems)
  assert.equal(projection.marker.length, before.marker.length + 2)
  assert.equal(projection.marker.lastRole, 'thinking')
  assert.equal(memoizedPromptHistory(thinkingSource), prompts)
  assert.equal(historicalReads, source.history.length)
  assertEquivalent(endedProjection)
  assertEquivalent(projection)
})

test('new assistant blocks, historical tool matches, and specialized results decline structural tail proof', () => {
  const base = activeState(3_000)
  const warm = reduceAgentEventState(base, delta('text_delta', 1))
  const before = projectChatTranscript(null, agentEventTranscript(warm), options)
  const assistant = reduceAgentEventState(warm, delta('text_delta', 4, 'new assistant'))
  assert.ok(Array.isArray(agentEventTranscript(assistant)))
  const after = projectChatTranscript(before, agentEventTranscript(assistant), options)
  assert.notEqual(after.historicalGroups, before.historicalGroups)
  assertEquivalent(after)

  const duplicate = { ...base, messages: [...base.messages, liveTool('tool-0')] }
  const branch = reduceAgentEventState(duplicate, delta('text_delta', 1))
  const historical = reduceAgentEventState(branch, toolStart('tool-0'))
  assert.ok(Array.isArray(agentEventTranscript(historical)))
  const historicalEnd = reduceAgentEventState(historical, toolEnd('tool-0', 'historical result'))
  assert.ok(Array.isArray(agentEventTranscript(historicalEnd)))
  const first = historicalEnd.messages.find((item) => item.id === 'tool-0')
  const last = historicalEnd.messages.at(-1)
  assert.equal(first?.role, 'tool')
  assert.equal(first.output, 'historical result')
  assert.equal(last?.role, 'tool')
  assert.equal(last.output, 'initial')

  for (const kind of ['todo', 'notebook_edit', 'agent', 'ui_blocks'] as const) {
    const live = { ...liveTool(), toolName: kind === 'ui_blocks' ? 'bash' : kind }
    const large = { ...base, messages: [...base.messages, live] }
    const largeWarm = reduceAgentEventState(large, delta('text_delta', 1))
    const end =
      kind === 'ui_blocks'
        ? {
            ...toolEnd('active-tool'),
            result: {
              details: {
                kind: 'ui_blocks',
                blocks: [{ type: 'metrics', items: [{ label: 'n', value: 1 }] }]
              }
            }
          }
        : kind === 'agent'
          ? {
              ...toolEnd('active-tool'),
              result: { details: { kind: 'agent_result', agent: 'Researcher' }, output: 'report' }
            }
          : toolEnd('active-tool')
    const next = reduceAgentEventState(largeWarm, end)
    assert.ok(Array.isArray(agentEventTranscript(next)), kind)
    assertEquivalent(projectChatTranscript(null, agentEventTranscript(next), options))
  }
})

function plainToolProgress(toolCallId: string, output: string): AgentEventSummary {
  return { type: 'tool_execution_update', toolCallId, partialResult: { output } }
}

function liveTool(id = 'active-tool'): Extract<ChatItem, { role: 'tool' }> {
  return {
    id,
    role: 'tool',
    toolName: 'bash',
    argsPreview: '',
    argsJson: '{}',
    output: 'initial',
    status: 'running'
  }
}

test('ordinary cumulative tool output uses the exact first-match proof and active-tail projection with 100k history', () => {
  const base = activeState(16_667)
  const initial = { ...base, messages: [...base.messages, liveTool()] }
  const prior = projectChatTranscript(null, agentEventTranscript(initial), options)
  const prompts = memoizedPromptHistory(agentEventTranscript(initial))
  const warm = reduceAgentEventState(initial, plainToolProgress('active-tool', 'first'))
  const warmSource = agentEventTranscript(warm)
  assert.ok(warmSource instanceof SegmentedChatTranscript)
  const warmProjection = projectChatTranscript(prior, warmSource, options)
  assert.equal(warmProjection.historicalGroups, prior.historicalGroups)
  let historicalReads = 0
  for (let index = 0; index < warmSource.history.length; index++) {
    const item = warmSource.history[index]
    Object.defineProperty(warmSource.history, index, {
      enumerable: true,
      get() {
        historicalReads++
        return item
      }
    })
  }
  const next = reduceAgentEventBatch(warm, [
    plainToolProgress('active-tool', 'second'),
    delta('text_delta', 1, ' extra'),
    plainToolProgress('active-tool', 'third')
  ])
  const nextSource = agentEventTranscript(next)
  assert.ok(nextSource instanceof SegmentedChatTranscript)
  assert.equal(nextSource.history, warmSource.history)
  const actual = projectChatTranscript(warmProjection, nextSource, options)
  assert.equal(actual.historicalGroups, prior.historicalGroups)
  assert.equal(actual.virtualItems, prior.virtualItems)
  assert.equal(actual.todoSnapshot, prior.todoSnapshot)
  assert.equal(memoizedPromptHistory(nextSource), prompts)
  assert.equal(historicalReads, 0)
  const last = nextSource.tail.at(-1)
  assert.equal(last?.role, 'tool')
  assert.equal(last?.output, 'third')
  const old = warmSource.tail.at(-1)
  assert.equal(old?.role, 'tool')
  assert.equal(old?.output, 'first')
  assert.equal(reduceAgentEventState(next, plainToolProgress('active-tool', 'third')), next)
  assert.equal(historicalReads, 0)
  assertEquivalent(actual)
})

test('plain tool updates preserve old first-match semantics, invalidate on a new structure and fallback for agent updates', () => {
  const base = activeState(3_000)
  const initial = { ...base, messages: [...base.messages, liveTool()] }
  const warm = reduceAgentEventState(initial, plainToolProgress('active-tool', 'first'))
  assert.ok(agentEventTranscript(warm) instanceof SegmentedChatTranscript)

  // An earlier duplicate inserted after caching the id must supersede the tail,
  // as the original reducer selected the first match rather than searching backwards.
  const duplicate = replaceAgentEventMessages(warm, [liveTool(), ...warm.messages])
  const updated = reduceAgentEventState(
    duplicate,
    plainToolProgress('active-tool', 'history changed')
  )
  assert.ok(Array.isArray(agentEventTranscript(updated)))
  const first = updated.messages[0]
  assert.equal(first.role, 'tool')
  assert.equal(first.output, 'history changed')
  const tail = updated.messages.at(-1)
  assert.equal(tail?.role, 'tool')
  assert.equal(tail.output, 'first')

  const nonToolFirst = replaceAgentEventMessages(warm, [
    { id: 'active-tool', role: 'assistant', content: 'same id' },
    ...warm.messages
  ])
  assert.equal(
    reduceAgentEventState(nonToolFirst, plainToolProgress('active-tool', 'ignored')),
    nonToolFirst
  )
  const naming = reduceAgentEventState(warm, {
    type: 'tool_execution_update',
    toolCallId: 'active-tool',
    partialResult: { details: { kind: 'agent_named', agent: 'Researcher' } }
  })
  assert.ok(Array.isArray(agentEventTranscript(naming)))
  assert.ok(
    naming.messages.some(
      (item) => item.role === 'agent_execution' && item.agentName === 'Researcher'
    )
  )
  assertEquivalent(projectChatTranscript(null, agentEventTranscript(naming), options))
})

test('seeded mixed streaming/tool lifecycle batches match the small flat reducer, including agent and terminal fallback', () => {
  const withTools = (turns: number): AgentEventReducerState => {
    const state = activeState(turns)
    return { ...state, messages: [...state.messages, liveTool(), liveTool('second-tool')] }
  }
  const tail = (state: AgentEventReducerState): ChatItem[] => {
    const messages = state.messages
    return messages.slice(messages.findLastIndex((item) => item.role === 'user'))
  }
  let large = withTools(3_000)
  let reference = withTools(4)
  let seed = 271828
  const nextInt = (): number => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
  const checkBatch = (batch: AgentEventSummary[]): void => {
    large = reduceAgentEventBatch(large, batch)
    reference = reduceAgentEventBatch(reference, batch)
    assert.deepEqual(tail(large), tail(reference))
    assert.deepEqual(large.textBlockIds, reference.textBlockIds)
    assert.deepEqual(large.thinkingBlockIds, reference.thinkingBlockIds)
    assert.deepEqual(large.thinkingStartedAtMs, reference.thinkingStartedAtMs)
    assert.equal(large.nextId, reference.nextId)
  }

  let projected = projectChatTranscript(null, agentEventTranscript(large), options)
  checkBatch([toolStart('same-batch'), toolEnd('same-batch')])
  for (let iteration = 0; iteration < 64; iteration++) {
    const batch: AgentEventSummary[] = []
    for (let count = 1 + (nextInt() % 4); count > 0; count--) {
      const toolId = ['active-tool', 'second-tool', 'absent', 'new-tool'][nextInt() % 4]
      const output = [`progress ${nextInt() % 7}`, '', 'initial'][nextInt() % 3]
      switch ((nextInt() >>> 16) % 9) {
        case 0:
          batch.push(delta('thinking_delta', 0, ' think'))
          break
        case 1:
          batch.push(delta('text_delta', 1, ' answer'))
          break
        case 2:
          batch.push({ type: 'tool_execution_update', toolCallId: toolId })
          break
        case 3:
          batch.push(toolStart(toolId))
          break
        case 4:
          batch.push({ ...toolEnd(toolId, output), isError: nextInt() % 2 === 0 })
          break
        case 5:
          batch.push({ type: 'message_start', message: { role: 'assistant' } })
          break
        case 6:
          batch.push(delta('thinking_delta', 2 + (nextInt() % 4), ' new thought'))
          break
        default:
          batch.push(plainToolProgress(toolId, output))
          break
      }
    }
    checkBatch(batch)
    if (iteration % 4 === 0) {
      projected = projectChatTranscript(projected, agentEventTranscript(large), options)
      assertEquivalent(projected)
    }
  }
  checkBatch([
    {
      type: 'tool_execution_update',
      toolCallId: 'delegated',
      partialResult: { details: { kind: 'agent_named', agent: 'Researcher' } },
      createdAt: startTime
    },
    {
      type: 'tool_execution_update',
      toolCallId: 'delegated',
      partialResult: {
        details: {
          kind: 'agent_step',
          step: { id: 'verify', toolName: 'read', status: 'done', output: 'checked' }
        }
      },
      createdAt: endTime
    },
    // Malformed agent step details take the original structural fallback too.
    {
      type: 'tool_execution_update',
      toolCallId: 'active-tool',
      partialResult: { output: 'preserved', details: { kind: 'agent_step' } },
      createdAt: endTime
    },
    { type: 'message_end', message: { role: 'assistant' }, createdAt: endTime },
    { type: 'run_completed', runId: 'active', createdAt: endTime }
  ])
  assert.ok(Array.isArray(agentEventTranscript(large)))
  assertEquivalent(
    projectChatTranscript(null, agentEventTranscript(large), { ...options, activeRun: false })
  )
})

test('a new last user without a processing group never selects a historical processing fold', () => {
  const initial = activeState(2)
  const prior = projectChatTranscript(null, initial.messages, options)
  assert.ok(prior.activeProcessingIndex >= 0)
  // User insertion invalidates the content proof, forcing the formerly active
  // turn to settle with the same group order as a full transcript restore.
  const queued = replaceAgentEventMessages(initial, [...initial.messages, user('next')])
  const next = projectChatTranscript(prior, queued.messages, options)
  assert.equal(next.activeProcessingIndex, -1)
  assert.equal(next.tailGroups.length, 1)
  assertEquivalent(next)
})

test('losing a background agent updates its overview independently of text deltas', () => {
  const initial = activeState(2)
  // A background card may remain active in a completed historical turn.
  const messages = initial.messages.slice()
  messages.splice(3, 0, {
    id: 'agent-old',
    role: 'agent_execution',
    agentName: 'General',
    task: 'Background review',
    argsPreview: '',
    argsJson: '{}',
    steps: [],
    status: 'running',
    background: true,
    agentSessionId: 'agent-session',
    agentRunId: 'agent-run'
  })
  const state = { ...initial, messages }
  const prior = projectChatTranscript(null, state.messages, options)
  assert.equal(prior.runningAgents.length, 1)

  const lost = { ...options, lostAgentRuns: new Set(['agent-session:agent-run']) }
  const sameMessages = projectChatTranscript(prior, state.messages, lost)
  assert.equal(sameMessages.runningAgents.length, 0)
  assert.equal(sameMessages.historicalGroups, prior.historicalGroups)
  assertEquivalent(sameMessages)

  const next = reduceAgentEventState(state, delta('text_delta', 1))
  const simultaneous = projectChatTranscript(prior, next.messages, lost)
  assert.equal(simultaneous.runningAgents.length, 0)
  assert.equal(simultaneous.historicalGroups, prior.historicalGroups)
  assertEquivalent(simultaneous)
})
