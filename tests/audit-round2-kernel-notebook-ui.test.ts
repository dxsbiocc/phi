import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { KernelAgentRunReceiptStore } from '../src/kernel/agent-runs/receipt-store'
import { HelperRpcClient } from '../src/main/agent/workspace-host/helper-rpc'
import {
  resolveChatTranscriptProjection,
  type ChatTranscriptProjection
} from '../src/renderer/src/features/chat/lib/chatTranscriptProjection'
import { resolveHomePromptModel } from '../src/renderer/src/features/home/lib/homePromptModel'
import {
  agentEventTranscript,
  createAgentEventReducerState,
  reduceAgentEventBatch,
  replaceAgentEventMessages
} from '../src/renderer/src/lib/agentEventReducer'
import { diffStat } from '../src/renderer/src/lib/toolOutput'
import { selectSessionShellState, useSessionStore } from '../src/renderer/src/stores/sessionStore'
import type { ChatItem, ModelOption, Project } from '../src/renderer/src/types'

test('AgentRunReceiptStore truncates >64KB UTF-8 specialist reports without wedging finish or corrupting multi-byte characters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-receipt-trunc-'))
  try {
    const store = new KernelAgentRunReceiptStore(dir)
    await Promise.all([store.openSession('sess-1', dir), store.openSession('sess-1', dir)])
    const runId = store.nextRunId('sess-1')
    const hugeCjkReport = '单细胞聚类差异基因分析结论：' + '🧬实验验证数据通过。'.repeat(4500)
    assert.ok(Buffer.byteLength(hugeCjkReport, 'utf8') > 90 * 1024)

    await store.accept('sess-1', runId, {
      requestId: 'req-huge-1',
      agent: 'SingleCell',
      task: '分析任务：' + '数据质控与聚类 '.repeat(2000),
      background: false
    })
    await store.started('sess-1', runId, {
      id: runId,
      agent: 'SingleCell',
      task: 'task',
      background: false,
      state: 'running',
      startedAt: 1000,
      toolCalls: 3
    })
    await store.finish('sess-1', {
      id: runId,
      agent: 'SingleCell',
      task: 'task',
      background: false,
      state: 'done',
      startedAt: 1000,
      endedAt: 2000,
      toolCalls: 3,
      report: hugeCjkReport,
      lastStep: 'step-' + 'x'.repeat(8000)
    })

    const rawLines = readFileSync(join(dir, 'agent-runs.jsonl'), 'utf8').trim().split('\n')
    assert.equal(rawLines.length, 3)
    for (const line of rawLines) {
      assert.ok(Buffer.byteLength(line, 'utf8') <= 64 * 1024)
      assert.equal(line.includes('\uFFFD'), false, 'UTF-8 truncation must never emit U+FFFD')
    }
    const terminal = JSON.parse(rawLines[2]!) as { state: string; status: string; report?: string }
    assert.equal(terminal.state, 'terminal')
    assert.equal(terminal.status, 'done')
    assert.ok(terminal.report?.endsWith('…'))

    const reopened = new KernelAgentRunReceiptStore(dir)
    await reopened.openSession('sess-1', dir)
    const listed = reopened.list('sess-1')
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.state, 'done')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HelperRpcClient reassembles frames split across arbitrary chunk boundaries in O(N) without dropping trailing frames', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveClosed!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    resolveClosed = resolve
  })

  const client = new HelperRpcClient({
    stdin,
    stdout,
    stderr,
    closed,
    close: async () => {
      resolveClosed({ code: 0, signal: null })
    }
  })

  const outboundChunks: Buffer[] = []
  stdin.on('data', (chunk: Buffer) => outboundChunks.push(chunk))

  const p1 = client.request<{ marker: string }>('fs.stat', { path: 'a.txt' })
  const p2 = client.request<{ payload: string }>('fs.read', { path: 'b.txt' })

  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(outboundChunks.length, 2)

  const encodeResponse = (id: number, result: unknown): Buffer => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }), 'utf8')
    const header = Buffer.allocUnsafe(4)
    header.writeUInt32BE(body.byteLength, 0)
    return Buffer.concat([header, body])
  }

  const bigPayload = 'ATCG'.repeat(8192)
  const combined = Buffer.concat([
    encodeResponse(1, { marker: 'ok-1' }),
    encodeResponse(2, { payload: bigPayload })
  ])

  // Feed 3 bytes first (splitting the 4-byte uint32 frame header), then small prime-sized slices.
  stdout.write(combined.subarray(0, 3))
  let cursor = 3
  while (cursor < combined.length) {
    const end = Math.min(combined.length, cursor + 137)
    stdout.write(combined.subarray(cursor, end))
    cursor = end
  }

  const [r1, r2] = await Promise.all([p1, p2])
  assert.deepEqual(r1, { marker: 'ok-1' })
  assert.equal(r2.payload, bigPayload)
  client.close()
  resolveClosed({ code: 0, signal: null })
})

test('resolveHomePromptModel prioritizes project.defaultModel when preferProjectDefault is enabled and honors explicit overrides', () => {
  const globalSaved: ModelOption = {
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    name: 'DeepSeek Chat',
    thinkingLevels: []
  }
  const projectPreferred: ModelOption = {
    providerId: 'deepseek',
    modelId: 'deepseek-reasoner',
    name: 'DeepSeek Reasoner',
    thinkingLevels: ['high']
  }
  const projectWithDefault: Project = {
    id: 'proj-1',
    name: 'RNA-seq Project',
    workingDirectory: '/tmp/rnaseq',
    permissionMode: 'ask',
    createdAt: '2026-12-01T00:00:00.000Z',
    defaultModel: {
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner'
    }
  }

  // Before user clicks model override on Home, project.defaultModel wins over global saved model.
  assert.equal(
    resolveHomePromptModel([globalSaved, projectPreferred], globalSaved, projectWithDefault, {
      preferProjectDefault: true
    }).selectedModel,
    projectPreferred
  )

  // Once user explicitly picks globalSaved in Home's model selector, explicit choice wins.
  assert.equal(
    resolveHomePromptModel([globalSaved, projectPreferred], globalSaved, projectWithDefault, {
      preferProjectDefault: false
    }).selectedModel,
    globalSaved
  )
})

test('resolveChatTranscriptProjection incrementally updates active turn across run-start, assistant text, and runningAgents without rebuilding historical groups', () => {
  const history: ChatItem[] = []
  for (let turn = 0; turn < 30; turn += 1) {
    history.push(
      { id: `u-${turn}`, role: 'user', content: `Prompt ${turn}` },
      { id: `a-${turn}`, role: 'assistant', content: `Answer ${turn}` },
      { id: `r-${turn}`, role: 'run', event: 'completed', durationMs: 1200 }
    )
  }
  history.push({ id: 'u-live', role: 'user', content: 'Run single-cell clustering' })

  let state = replaceAgentEventMessages(createAgentEventReducerState(), history)
  const lost = new Set<string>()
  const baseProjection: ChatTranscriptProjection = resolveChatTranscriptProjection(
    agentEventTranscript(state),
    {
      activeRun: true,
      awaitingUser: false,
      openPlanReviewId: null,
      lostAgentRuns: lost
    }
  )

  // 1. Append run_started + assistant delta + subagent start in active turn.
  state = reduceAgentEventBatch(state, [
    { id: 'evt-run-start', type: 'run_started', runId: 'run-live' },
    {
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Launching specialist…' }
    },
    {
      id: 'evt-sub-1',
      type: 'agent_execution_started',
      toolCallId: 'sub-1',
      agent: 'SingleCell',
      displayName: 'SingleCell',
      task: 'Cluster cells',
      background: false
    }
  ])

  const withSubagent = resolveChatTranscriptProjection(agentEventTranscript(state), {
    activeRun: true,
    awaitingUser: false,
    openPlanReviewId: null,
    lostAgentRuns: lost
  })

  // Structural mixed batch declines tail-only shortcut, then subsequent certified content deltas
  // reuse historicalGroups via resolveChatTranscriptProjection's bounded ring cache in O(tail).
  assert.notEqual(withSubagent.historicalGroups, baseProjection.historicalGroups)
  assert.equal(withSubagent.runningAgents.length, 1)
  assert.equal(withSubagent.runningAgents[0]?.id, 'sub-1')

  state = reduceAgentEventBatch(state, [
    {
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' Step 2 ready.' }
    }
  ])

  const nextProjection = resolveChatTranscriptProjection(agentEventTranscript(state), {
    activeRun: true,
    awaitingUser: false,
    openPlanReviewId: null,
    lostAgentRuns: lost
  })

  assert.equal(nextProjection.historicalGroups, withSubagent.historicalGroups)
  assert.equal(nextProjection.runningAgents, withSubagent.runningAgents)
  const liveAssistant = agentEventTranscript(state).find(
    (item) =>
      item.role === 'assistant' && item.content.includes('Launching specialist… Step 2 ready.')
  )
  assert.ok(liveAssistant)
  assert.equal(nextProjection.assistantForkAnchors.get(liveAssistant.id), 'u-live')
})

test('selectSessionShellState preserves exact object reference across draftInputs edits, project refresh bumps, and streaming deltas', () => {
  const store = useSessionStore
  const initialMessages: ChatItem[] = [
    { id: 'u-1', role: 'user', content: 'Initial session title prompt' },
    { id: 'a-1', role: 'assistant', content: 'Working on it' }
  ]
  store.getState().replaceMessages(initialMessages)

  const snap1 = selectSessionShellState(store.getState())
  assert.equal(snap1.hasMessages, true)
  assert.equal(snap1.messageTitle, 'Initial session title prompt')

  // Keystroke in composer draftInputs must return the exact same shell snapshot reference.
  store.getState().setDraftInputs((prev) => ({ ...prev, 'draft-key-1': 'typing fast...' }))
  const snap2 = selectSessionShellState(store.getState())
  assert.equal(snap2, snap1)

  // Project sidebar refresh version bump must return the exact same shell snapshot reference.
  store.getState().bumpProjectSessionRefresh('proj-xyz')
  const snap3 = selectSessionShellState(store.getState())
  assert.equal(snap3, snap1)

  // Streaming assistant delta on existing conversation must also return the exact same shell snapshot reference.
  store.getState().setVisibleAgentEventState((prev) =>
    reduceAgentEventBatch(prev, [
      {
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' more tokens' }
      }
    ])
  )
  const snap4 = selectSessionShellState(store.getState())
  assert.equal(snap4, snap1)
})

test('diffStat fast-paths non-diff output in O(1) and parses unified diffs accurately', () => {
  assert.equal(diffStat('ordinary bash output\n'.repeat(500)), null)
  const sampleDiff = [
    '--- a/src/demo.ts',
    '+++ b/src/demo.ts',
    '@@ -1,2 +1,3 @@',
    ' const a = 1',
    '-const b = 2',
    '+const b = 3',
    '+const c = 4'
  ].join('\n')
  assert.deepEqual(diffStat(sampleDiff), { added: 2, removed: 1 })
})
