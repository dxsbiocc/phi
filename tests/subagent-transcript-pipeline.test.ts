import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import test from 'node:test'

import { recordAgentSteer } from '../src/main/agent/agents/agent-run-control-request'
import { AgentRunRegistry } from '../src/main/agent/agents/registry'
import { controlAgentRun } from '../src/main/agent/agents/run-control'
import { AGENT_RUN_HOST_METHODS, agentRunHostHandlers } from '../src/main/agent/agents/run-host'
import { buildAgentTool } from '../src/main/agent/agents/tool'
import { buildAgentRunTools } from '../src/main/agent/agents/run-tools'
import { createAgentRunner, type AgentSessionLike } from '../src/main/agent/agents/runner'
import {
  subscribeToAgentRunNotices,
  subscribeToNativeTaskRunNotices
} from '../src/main/agent/engine/in-process/agent-run-notices'
import { isPhiEventType } from '../src/main/agent/engine/events'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import {
  assertSafeChildRunKey,
  getSubagentTranscriptPath,
  subagentTranscriptDirName,
  SubagentTranscriptStore
} from '../src/main/agent/session/subagent-transcript-store'
import { registerSubagentTranscriptIpc } from '../src/main/ipc/agent-ipc'
import { IPC } from '../src/shared/ipcChannels'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'

function createTempAgentDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'phi-subagent-transcript-'))
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

test('SubagentTranscriptStore decouples opaque childRunKey identity from OS-safe hashed storage paths', () => {
  const temp = createTempAgentDir()
  try {
    const invalid = ['', 'bad\0key', 'a'.repeat(4097)]
    for (const key of invalid) {
      assert.throws(() => assertSafeChildRunKey(key), /Invalid child run key/, `key=${key}`)
    }

    const opaqueKeys = [
      'run_1',
      'call-abc_123:sub.1',
      'native-task:xyz-9',
      'call-cc644018-19d1-40b6-a03a-92f0d95570f1-24\nfc_31fe7937-d642-9f5c-8549-98854f810716_1',
      'call_abc|fc_def',
      'base64+slash/eq==',
      '../escape',
      'a/../b',
      'a\\b',
      'a'.repeat(300)
    ]
    const subagentsRoot = join(temp.dir, 'sessions', 'parent-sec', 'subagents')
    for (const key of opaqueKeys) {
      assert.doesNotThrow(() => assertSafeChildRunKey(key))
      const dirName = subagentTranscriptDirName(key)
      assert.match(dirName, /^run-[0-9a-f]{32}$/)
      const path = getSubagentTranscriptPath('parent-sec', key, temp.dir)
      const rel = relative(subagentsRoot, path)
      assert.equal(rel, `${dirName}${sep}messages.jsonl`)
      assert.ok(!rel.startsWith('..'))
    }

    // Case-differing keys never collide even on case-insensitive filesystems.
    assert.notEqual(subagentTranscriptDirName('call_Abc'), subagentTranscriptDirName('call_abc'))

    // Legacy safe on-disk directories remain readable for backward compatibility.
    const legacyKey = 'call-19f1766c-a14b-41c2-8150-eaa03f5fcdc9'
    const legacyPath = join(subagentsRoot, legacyKey, 'messages.jsonl')
    mkdirSync(dirname(legacyPath), { recursive: true })
    writeFileSync(
      legacyPath,
      `${JSON.stringify({ eventId: 'e1', sessionId: 'parent-sec', seq: 1, type: 'run_started', runId: legacyKey, createdAt: '2026-12-10T00:00:00.000Z' })}\n`,
      'utf-8'
    )
    assert.equal(getSubagentTranscriptPath('parent-sec', legacyKey, temp.dir), legacyPath)
    // Case-differing key must NOT collide with an existing legacy directory on case-insensitive FS.
    assert.notEqual(
      getSubagentTranscriptPath('parent-sec', legacyKey.toUpperCase(), temp.dir),
      legacyPath
    )

    // Path-traversal keys never fall back to raw paths even if a file exists at the traversed location.
    const escapedPath = join(temp.dir, 'sessions', 'parent-sec', 'messages.jsonl')
    writeFileSync(escapedPath, '{"type":"run_started"}\n', 'utf-8')
    assert.notEqual(getSubagentTranscriptPath('parent-sec', '..', temp.dir), escapedPath)

    // Full round-trip persistence for composite newline toolCallId (Grok / OpenAI Responses API).
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const compositeKey =
      'call-cc644018-19d1-40b6-a03a-92f0d95570f1-24\nfc_31fe7937-d642-9f5c-8549-98854f810716_1'
    store.recordStart('parent-sec', compositeKey, { task: 'Plot figure', runId: 'run-grok-1' })
    store.recordEvent('parent-sec', compositeKey, {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Checking palette contrast first' },
          { type: 'text', text: 'Inspecting scripts now.' }
        ]
      }
    } as unknown as PhiAgentEvent)
    store.recordFinish('parent-sec', compositeKey, { state: 'done', durationMs: 1200 })

    const opened = store.openTranscript('parent-sec', compositeKey, () => undefined)
    try {
      assert.equal(opened.hasTranscript, true)
      assert.ok(opened.events.some((event) => event.type === 'assistant_thinking_completed'))
      assert.ok(opened.events.some((event) => event.type === 'assistant_message_finalized'))
      assert.ok(opened.events.some((event) => event.type === 'run_completed'))
    } finally {
      opened.unsubscribe()
    }
  } finally {
    temp.cleanup()
  }
})

test('SubagentTranscriptStore persists thinking, intermediate text, todo tool details, steer, and finish without writing per-token deltas', () => {
  const temp = createTempAgentDir()
  const toolOutputCalls: Array<{ sessionId: string; toolCallId: string; output: string }> = []
  try {
    const store = new SubagentTranscriptStore({
      agentDir: temp.dir,
      toolOutputInlineLimit: 50,
      persistToolOutput: (sessionId, input) => {
        toolOutputCalls.push({ sessionId, toolCallId: input.toolCallId, output: input.output })
        const truncated = input.output.length > (input.inlineLimit ?? 50)
        return {
          outputPreview: truncated ? `${input.output.slice(0, 50)}...` : input.output,
          outputBytes: Buffer.byteLength(input.output, 'utf-8'),
          truncated,
          ...(truncated ? { outputPath: `/tmp/${input.toolCallId}.txt` } : {})
        }
      }
    })

    const parentSessionId = 'parent-session-1'
    const childRunKey = 'call_sub_1'

    // Idempotent recordStart
    store.recordStart(parentSessionId, childRunKey, {
      task: 'Analyze with token sk-secret1234567890abcdef',
      runId: 'run_1',
      createdAt: '2026-01-01T00:00:00.000Z'
    })
    store.recordStart(parentSessionId, childRunKey, {
      task: 'duplicate start should be ignored',
      runId: 'run_1'
    })
    assert.equal(store.hasActiveRun(parentSessionId, childRunKey), true)

    // Streaming thinking & text deltas should NOT be written to JSONL per token
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_start',
      createdAt: '2026-01-01T00:00:01.000Z',
      message: { role: 'assistant' }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_update',
      createdAt: '2026-01-01T00:00:01.100Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Step 1 ' }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_update',
      createdAt: '2026-01-01T00:00:01.200Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'verify data' }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_update',
      createdAt: '2026-01-01T00:00:01.300Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Checking files...' }
    })

    // Verify JSONL only has user_message + run_started so far
    const transcriptPath = getSubagentTranscriptPath(parentSessionId, childRunKey, temp.dir)
    const linesBeforeEnd = readFileSync(transcriptPath, 'utf-8').trim().split('\n')
    assert.equal(linesBeforeEnd.length, 2)

    // Message end commits thinking + intermediate assistant text
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_end',
      createdAt: '2026-01-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          { type: 'thinking', thinking: 'Step 1 verify data' },
          { type: 'text', text: 'Checking files...' }
        ]
      }
    })

    // Tool execution with todo snapshot details
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'tool_execution_start',
      createdAt: '2026-01-01T00:00:03.000Z',
      toolCallId: 'tc_todo_1',
      toolName: 'todo',
      args: { ops: [{ op: 'add', content: 'Run QC' }] }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'tool_execution_end',
      createdAt: '2026-01-01T00:00:04.000Z',
      toolCallId: 'tc_todo_1',
      toolName: 'todo',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'Updated todo list' }],
        details: {
          op: 'add',
          phases: [
            {
              id: 'p1',
              name: 'Phase 1',
              tasks: [{ id: 't1', content: 'Run QC', status: 'in_progress' }]
            }
          ]
        }
      }
    })

    // Steer
    store.recordSteer(
      parentSessionId,
      childRunKey,
      'Focus on chr1 only',
      '2026-01-01T00:00:05.000Z'
    )

    // Finish
    store.recordFinish(parentSessionId, childRunKey, {
      state: 'done',
      durationMs: 6000,
      createdAt: '2026-01-01T00:00:06.000Z'
    })

    // Memory cleaned up after finish
    assert.equal(store.hasActiveRun(parentSessionId, childRunKey), false)

    // Reopen from disk
    const opened = store.openTranscript(parentSessionId, childRunKey, () => undefined)
    opened.unsubscribe()
    assert.equal(opened.hasTranscript, true)
    assert.equal(opened.activeRun, false)
    assert.deepEqual(opened.inFlightEvents, [])

    const types = opened.events.map((e) => e.type)
    assert.deepEqual(types, [
      'user_message',
      'run_started',
      'assistant_thinking_completed',
      'assistant_message_finalized',
      'tool_call_started',
      'tool_call_completed',
      'user_message',
      'run_completed'
    ])

    // Monotonic seq
    const seqs = opened.events.map((e) => e.seq)
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8])

    // Secret redacted in initial user_message
    assert.ok(!String(opened.events[0].content).includes('sk-secret1234567890abcdef'))

    // Thinking + intermediate assistant text preserved
    assert.equal(opened.events[2].content, 'Step 1 verify data')
    assert.equal(opened.events[3].content, 'Checking files...')

    // Todo details preserved on tool_call_completed
    const todoCompleted = opened.events[5]
    assert.equal(todoCompleted.toolName, 'todo')
    assert.deepEqual(todoCompleted.details, {
      op: 'add',
      phases: [{ name: 'Phase 1', tasks: [{ id: 't1', content: 'Run QC', status: 'in_progress' }] }]
    })
    assert.equal(toolOutputCalls.length, 1)
    assert.equal(toolOutputCalls[0].sessionId, parentSessionId)

    // Steer preserved
    assert.equal(opened.events[6].content, 'Focus on chr1 only')
    assert.equal(opened.events[6].steered, true)

    // Finish duration preserved
    assert.equal(opened.events[7].durationMs, 6000)
  } finally {
    temp.cleanup()
  }
})

test('SubagentTranscriptStore returns in-flight thinking/text separately in inFlightEvents and broadcasts live forwarded shapes', () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const parentSessionId = 'parent-midstream'
    const childRunKey = 'call_mid_1'

    // Non-existent transcript
    const missing = store.openTranscript(parentSessionId, 'nonexistent_run', () => undefined)
    missing.unsubscribe()
    assert.equal(missing.hasTranscript, false)
    assert.equal(missing.activeRun, false)
    assert.deepEqual(missing.events, [])
    assert.deepEqual(missing.inFlightEvents, [])

    store.recordStart(parentSessionId, childRunKey, { task: 'Inspect logs', runId: 'run_mid' })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_start',
      message: { role: 'assistant' }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Thinking part 1' }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Partial answer' }
    })

    const live: Record<string, unknown>[] = []
    const opened = store.openTranscript(parentSessionId, childRunKey, (evt) => live.push(evt))

    assert.equal(opened.hasTranscript, true)
    assert.equal(opened.activeRun, true)
    assert.deepEqual(
      opened.events.map((e) => e.type),
      ['user_message', 'run_started']
    )
    assert.deepEqual(
      opened.inFlightEvents.map((e) => e.type),
      ['message_update', 'message_update']
    )
    assert.deepEqual(opened.inFlightEvents[0].assistantMessageEvent, {
      type: 'thinking_delta',
      contentIndex: 0,
      delta: 'Thinking part 1'
    })
    assert.deepEqual(opened.inFlightEvents[1].assistantMessageEvent, {
      type: 'text_delta',
      contentIndex: 1,
      delta: 'Partial answer'
    })

    // Live delta, message_end, tool_execution_start/end, and finish broadcast live forwarded shapes
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: ' continued' }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          { type: 'thinking', thinking: 'Thinking part 1' },
          { type: 'text', text: 'Partial answer continued' }
        ]
      }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'tool_execution_start',
      toolCallId: 'tc_1',
      toolName: 'read',
      args: { path: 'x.txt' }
    })
    store.recordEvent(parentSessionId, childRunKey, {
      type: 'tool_execution_end',
      toolCallId: 'tc_1',
      toolName: 'read',
      isError: false,
      result: { content: [{ type: 'text', text: 'hello' }] }
    })
    store.recordFinish(parentSessionId, childRunKey, { state: 'error', error: 'Boom' })

    assert.deepEqual(
      live.map((e) => e.type),
      ['message_update', 'message_end', 'tool_execution_start', 'tool_execution_end', 'run_failed']
    )
    assert.equal(live[1].runId, 'run_mid')
    assert.equal(live[2].toolCallId, 'tc_1')
    assert.equal(live[3].toolCallId, 'tc_1')
    assert.equal(live[4].seq, 7)
    assert.equal(live[4].errorMessage, 'Boom')

    opened.unsubscribe()

    // Reopening from disk still reads persisted JSONL event shapes
    const reopened = store.openTranscript(parentSessionId, childRunKey, () => undefined)
    reopened.unsubscribe()
    assert.deepEqual(
      reopened.events.map((e) => e.type),
      [
        'user_message',
        'run_started',
        'assistant_thinking_completed',
        'assistant_message_finalized',
        'tool_call_started',
        'tool_call_completed',
        'run_failed'
      ]
    )
    assert.deepEqual(reopened.inFlightEvents, [])
  } finally {
    temp.cleanup()
  }
})

test('createAgentRunner coalesces consecutive deltas and flushes synchronously before non-delta events and run end', async () => {
  const received: PhiAgentEvent[] = []
  let emit!: (event: PhiAgentEvent) => void

  const session: AgentSessionLike = {
    subscribe(listener) {
      emit = listener
      return () => undefined
    },
    async prompt() {
      emit({ type: 'message_start', message: { role: 'assistant' } })
      emit({
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'A' }
      })
      emit({
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'B' }
      })
      // Switching to text_delta must flush thinking_delta synchronously first
      emit({
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hello ' }
      })
      emit({
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'world' }
      })
      // Non-delta event must flush buffered text_delta synchronously BEFORE tool_execution_start
      emit({
        type: 'tool_execution_start',
        toolCallId: 't1',
        toolName: 'read',
        args: { path: 'a.txt' }
      })
      emit({
        type: 'tool_execution_end',
        toolCallId: 't1',
        toolName: 'read',
        isError: false,
        result: { content: [{ type: 'text', text: 'ok' }] }
      })
      // Trailing delta at end of run must flush synchronously in finally
      emit({
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 2, delta: 'tail-1' }
      })
      emit({
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 2, delta: '-tail-2' }
      })
    },
    abort: async () => undefined,
    dispose: () => undefined,
    getLastAssistantMessage: () => ({
      stopReason: 'stop',
      content: [{ type: 'text', text: 'Done' }]
    })
  }

  const runner = createAgentRunner({
    agent: 'General',
    deltaCoalesceMs: 1000,
    createSession: async () => session
  })

  await runner({
    task: 'test coalescing',
    onSessionEvent: (event) => received.push(event)
  })

  assert.deepEqual(
    received.map((e) =>
      isPhiEventType(e, 'message_update')
        ? `${String(e.assistantMessageEvent?.type)}:${String(e.assistantMessageEvent?.delta)}`
        : e.type
    ),
    [
      'message_start',
      'thinking_delta:AB',
      'text_delta:Hello world',
      'tool_execution_start',
      'tool_execution_end',
      'text_delta:tail-1-tail-2'
    ]
  )
})

test('subscribeToAgentRunNotices forwards transcript events for foreground, background, and host runs into SubagentTranscriptStore', async () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const hostMethods: string[] = []
    const handlers = agentRunHostHandlers({
      resolveSession: (originSessionId) =>
        originSessionId === 'runtime-1' ? { phiSessionId: 'parent-1', cwd: '/tmp' } : undefined,
      appendToSession: (_id, event) => event,
      sendToWindow: () => undefined,
      isAppFocused: () => true,
      showOsNotification: () => undefined,
      redact: (t) => t,
      persistStepOutput: () => null,
      redactValue: (v) => v,
      markReported: () => undefined,
      clearReported: () => undefined,
      deliverHostRun: () => true,
      transcript: store
    })

    const registry = new AgentRunRegistry()
    const unsubscribe = subscribeToAgentRunNotices({
      registry,
      sessionId: 'runtime-1',
      requestHost: async (method, params) => {
        hostMethods.push(method)
        return handlers[method]?.(params)
      }
    })

    try {
      const makeRunner =
        (reply: string) =>
        async ({ onSessionEvent }: { onSessionEvent?: (e: PhiAgentEvent) => void }) => {
          onSessionEvent?.({
            type: 'message_end',
            message: {
              role: 'assistant',
              stopReason: 'stop',
              content: [{ type: 'text', text: reply }]
            }
          })
          return { text: reply, toolCalls: 0 }
        }

      // Foreground tool run
      const fg = registry.launch({
        agent: 'General',
        task: 'fg task',
        background: false,
        toolCallId: 'call_fg',
        runner: makeRunner('fg done')
      })
      await fg.done

      // Host-dispatched run (no toolCallId)
      const host = registry.launch({
        agent: 'General',
        task: 'host task',
        background: true,
        origin: 'host',
        runner: makeRunner('host done')
      })
      await host.done

      // Allow microtask queue to drain
      await new Promise((r) => setTimeout(r, 20))

      const fgTranscript = store.openTranscript('parent-1', 'call_fg', () => undefined)
      fgTranscript.unsubscribe()
      assert.equal(fgTranscript.hasTranscript, true)
      assert.equal(fgTranscript.activeRun, false)
      assert.deepEqual(
        fgTranscript.events.map((e) => e.type),
        ['user_message', 'run_started', 'assistant_message_finalized', 'run_completed']
      )

      const hostTranscript = store.openTranscript('parent-1', host.id, () => undefined)
      hostTranscript.unsubscribe()
      assert.equal(hostTranscript.hasTranscript, true)
      assert.equal(hostTranscript.activeRun, false)
      assert.deepEqual(
        hostTranscript.events.map((e) => e.type),
        ['user_message', 'run_started', 'assistant_message_finalized', 'run_completed']
      )

      // Foreground run must NOT have triggered agentRun.finished
      const finishedCalls = hostMethods.filter((m) => m === AGENT_RUN_HOST_METHODS.finished)
      assert.equal(finishedCalls.length, 1)
    } finally {
      unsubscribe()
    }
  } finally {
    temp.cleanup()
  }
})

test('registerSubagentTranscriptIpc streams events and cleans up subscriptions on close and webContents destroyed', async () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
    registerSubagentTranscriptIpc({
      ipcMain: {
        handle: (channel, listener) => {
          handlers.set(
            channel,
            listener as (event: unknown, ...args: unknown[]) => Promise<unknown>
          )
        }
      },
      store
    })

    const sent: Array<{ channel: string; payload: unknown }> = []
    let destroyed = false
    let onDestroyed: (() => void) | undefined
    const fakeEvent = {
      sender: {
        id: 42,
        isDestroyed: () => destroyed,
        once: (name: string, cb: () => void) => {
          if (name === 'destroyed') onDestroyed = cb
        },
        send: (channel: string, payload: unknown) => {
          sent.push({ channel, payload })
        }
      }
    }

    store.recordStart('parent-ipc', 'call_ipc_1', { task: 'Run IPC test' })

    const openHandler = handlers.get(IPC.agent.openSubagentTranscript)!
    const closeHandler = handlers.get(IPC.agent.closeSubagentTranscript)!

    const snapshot = (await openHandler(fakeEvent, 'parent-ipc', 'call_ipc_1')) as {
      hasTranscript: boolean
      events: Record<string, unknown>[]
      inFlightEvents: Record<string, unknown>[]
      activeRun: boolean
    }
    assert.equal(snapshot.hasTranscript, true)
    assert.equal(snapshot.activeRun, true)
    assert.equal(snapshot.events.length, 2)
    assert.deepEqual(snapshot.inFlightEvents, [])

    store.recordSteer('parent-ipc', 'call_ipc_1', 'steer 1')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].channel, IPC.agent.subagentEvent)

    // Close stops delivery
    await closeHandler(fakeEvent, 'parent-ipc', 'call_ipc_1')
    store.recordSteer('parent-ipc', 'call_ipc_1', 'steer 2')
    assert.equal(sent.length, 1)

    // Re-open, then destroy webContents -> cleans up all listeners
    await openHandler(fakeEvent, 'parent-ipc', 'call_ipc_1')
    destroyed = true
    onDestroyed?.()
    store.recordSteer('parent-ipc', 'call_ipc_1', 'steer 3')
    assert.equal(sent.length, 1)
  } finally {
    temp.cleanup()
  }
})

test('recordAgentSteer routes host-agent:<runId> steers into <runId> child transcript', () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const parentSessionId = 'parent-host-steer'
    const runId = 'plan_run_42'

    store.recordStart(parentSessionId, runId, { task: 'Execute plan step', runId })

    const deps = {
      resolveOriginSession: () => ({ phiSessionId: parentSessionId, cwd: '/tmp' }),
      appendSessionEvent: (_id: string, event: Record<string, unknown>) => event,
      redactSensitiveText: (text: string) => text,
      sendRunEventToWindow: () => undefined,
      logUnexpectedError: (err: unknown) => {
        throw err
      },
      recordSubagentSteer: (parentId: string, childRunKey: string, text: string) =>
        store.recordSteer(parentId, childRunKey, text)
    }

    // With both agentRunId and host-agent:<runId>
    recordAgentSteer(deps, 'runtime-1', runId, `host-agent:${runId}`, 'steer one')
    // Fallback when agentRunId is omitted: strips host-agent: prefix
    recordAgentSteer(deps, 'runtime-1', undefined, `host-agent:${runId}`, 'steer two')

    const opened = store.openTranscript(parentSessionId, runId, () => undefined)
    opened.unsubscribe()
    assert.equal(opened.hasTranscript, true)
    const steers = opened.events.filter((e) => e.type === 'user_message' && e.steered === true)
    assert.deepEqual(
      steers.map((e) => e.content),
      ['steer one', 'steer two']
    )
  } finally {
    temp.cleanup()
  }
})

test('NativeTaskNoticeProjector forwards transcriptStart, thinking/message/todo tool events, and transcriptFinish into SubagentTranscriptStore', async () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const appendedParent: Record<string, unknown>[] = []
    const persistedStepOutputs: Array<{ stepId: string; output: string }> = []
    const handlers = agentRunHostHandlers({
      resolveSession: (originSessionId) =>
        originSessionId === 'runtime-native'
          ? { phiSessionId: 'parent-native', cwd: '/tmp' }
          : undefined,
      appendToSession: (_id, event) => {
        appendedParent.push(event)
        return event
      },
      sendToWindow: () => undefined,
      isAppFocused: () => true,
      showOsNotification: () => undefined,
      redact: (t) => t,
      persistStepOutput: (_id, _tc, stepId, output) => {
        persistedStepOutputs.push({ stepId, output })
        return { outputPreview: output, outputBytes: output.length, truncated: false }
      },
      redactValue: (v) => v,
      markReported: () => undefined,
      clearReported: () => undefined,
      deliverHostRun: () => true,
      transcript: store
    })

    const listeners = new Map<string, Set<(value: unknown) => void>>()
    const eventBus = {
      on(channel: string, listener: (value: unknown) => void) {
        const set = listeners.get(channel) ?? new Set()
        set.add(listener)
        listeners.set(channel, set)
        return () => set.delete(listener)
      }
    }
    const emit = (channel: string, value: unknown): void => {
      for (const l of listeners.get(channel) ?? []) l(value)
    }

    const stop = subscribeToNativeTaskRunNotices({
      eventBus,
      sessionId: 'runtime-native',
      requestHost: async (method, params) => handlers[method]?.(params)
    })

    try {
      // Event arrives before progress/start -> must buffer and flush after transcriptStart
      emit('task:subagent:event', {
        id: 'child-1',
        event: {
          type: 'message_update',
          message: { role: 'assistant' },
          assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Planning ' }
        }
      })
      emit('task:subagent:event', {
        id: 'child-1',
        event: {
          type: 'message_update',
          message: { role: 'assistant' },
          assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'step' }
        }
      })
      emit('task:subagent:event', {
        id: 'child-1',
        event: {
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'toolUse',
            content: [
              { type: 'thinking', thinking: 'Planning step' },
              { type: 'text', text: 'Updating checklist' }
            ]
          }
        }
      })
      emit('task:subagent:progress', {
        id: 'child-1',
        agent: 'task',
        task: 'Verify dataset',
        parentToolCallId: 'outer-1',
        detached: true,
        progress: { id: 'child-1', durationMs: 320, toolCount: 1 }
      })
      emit('task:subagent:event', {
        id: 'child-1',
        event: {
          type: 'tool_execution_start',
          toolCallId: 'tc_todo',
          toolName: 'todo',
          args: { op: 'add' }
        }
      })
      emit('task:subagent:event', {
        id: 'child-1',
        event: {
          type: 'tool_execution_end',
          toolCallId: 'tc_todo',
          toolName: 'todo',
          isError: false,
          result: {
            content: [{ type: 'text', text: 'Large native output'.repeat(20) }],
            details: {
              op: 'add',
              phases: [{ name: 'Checks', tasks: [{ content: 'Verify', status: 'completed' }] }]
            }
          }
        }
      })
      emit('task:subagent:lifecycle', {
        id: 'child-1',
        agent: 'task',
        parentToolCallId: 'outer-1',
        detached: true,
        status: 'completed'
      })

      await new Promise((r) => setTimeout(r, 30))

      const opened = store.openTranscript('parent-native', 'native-task:child-1', () => undefined)
      opened.unsubscribe()
      assert.equal(opened.hasTranscript, true)
      assert.equal(opened.activeRun, false)
      assert.deepEqual(
        opened.events.map((e) => e.type),
        [
          'user_message',
          'run_started',
          'assistant_thinking_completed',
          'assistant_message_finalized',
          'tool_call_started',
          'tool_call_completed',
          'run_completed'
        ]
      )
      assert.equal(opened.events[2].content, 'Planning step')
      assert.equal(opened.events[3].content, 'Updating checklist')
      assert.deepEqual(opened.events[5].details, {
        op: 'add',
        phases: [{ name: 'Checks', tasks: [{ content: 'Verify', status: 'completed' }] }]
      })
      assert.equal(opened.events[6].durationMs, 320)

      // Parent session nativeTaskStep must be slimmed (no bulky output/args duplicated)
      const parentSteps = appendedParent.filter((e) => e.type === 'agent_execution_step')
      assert.equal(parentSteps.length, 2)
      for (const entry of parentSteps) {
        const step = entry.step as Record<string, unknown>
        assert.equal(step.toolName, 'todo')
        assert.equal(step.output, undefined)
        assert.equal(step.args, undefined)
      }
      // Only final report is persisted by nativeTaskFinished; no step outputs are duplicated
      assert.deepEqual(
        persistedStepOutputs.map((entry) => entry.stepId),
        ['child-1-final']
      )
    } finally {
      stop()
    }
  } finally {
    temp.cleanup()
  }
})

test('run-host slims parent agent_execution_step when child transcript is active', async () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const appended: Record<string, unknown>[] = []
    const persistedStepOutputs: string[] = []
    const handlers = agentRunHostHandlers({
      resolveSession: () => ({ phiSessionId: 'parent-slim', cwd: '/tmp' }),
      appendToSession: (_id, event) => {
        appended.push(event)
        return event
      },
      sendToWindow: () => undefined,
      isAppFocused: () => true,
      showOsNotification: () => undefined,
      redact: (t) => t,
      persistStepOutput: (_id, _tc, _stepId, output) => {
        persistedStepOutputs.push(output)
        return { outputPreview: output, outputBytes: output.length, truncated: false }
      },
      redactValue: (v) => v,
      markReported: () => undefined,
      clearReported: () => undefined,
      deliverHostRun: () => true,
      transcript: store
    })

    await handlers[AGENT_RUN_HOST_METHODS.transcriptStart]({
      originSessionId: 'runtime-1',
      childRunKey: 'call-slim-1',
      runId: 'run_1',
      task: 'Run heavy tool'
    })
    await handlers[AGENT_RUN_HOST_METHODS.step]({
      originSessionId: 'runtime-1',
      run: { id: 'run_1', agent: 'General', toolCallId: 'call-slim-1' },
      step: {
        id: 's1',
        toolName: 'bash',
        status: 'done',
        args: { command: 'cat huge.log' },
        output: 'HUGE_OUTPUT'.repeat(100),
        createdAt: '2026-01-01T00:00:01.000Z',
        completedAt: '2026-01-01T00:00:02.000Z'
      }
    })

    assert.equal(appended.length, 1)
    assert.deepEqual(persistedStepOutputs, [])
    const step = appended[0].step as Record<string, unknown>
    assert.equal(step.id, 's1')
    assert.equal(step.toolName, 'bash')
    assert.equal(step.status, 'done')
    assert.equal(step.createdAt, '2026-01-01T00:00:01.000Z')
    assert.equal(step.completedAt, '2026-01-01T00:00:02.000Z')
    assert.equal(step.args, undefined)
    assert.equal(step.output, undefined)
    assert.equal(step.outputPath, undefined)
  } finally {
    temp.cleanup()
  }
})

test('main-agent steer syncs into parent timeline and child transcript while user UI steer never double-records', async () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const appendedParent: Record<string, unknown>[] = []
    const pushedToWindow: Record<string, unknown>[] = []
    const handlers = agentRunHostHandlers({
      resolveSession: (originSessionId) =>
        originSessionId === 'runtime-steer'
          ? { phiSessionId: 'parent-steer', cwd: '/tmp' }
          : undefined,
      appendToSession: (_id, event) => {
        appendedParent.push(event)
        return event
      },
      sendToWindow: (payload) => {
        pushedToWindow.push(payload)
      },
      isAppFocused: () => true,
      showOsNotification: () => undefined,
      redact: (t) => t.replace(/sk-[a-z0-9]+/gi, '[REDACTED]'),
      persistStepOutput: () => null,
      redactValue: (v) => v,
      markReported: () => undefined,
      clearReported: () => undefined,
      deliverHostRun: () => true,
      transcript: store
    })

    const registry = new AgentRunRegistry()
    const unsubscribe = subscribeToAgentRunNotices({
      registry,
      sessionId: 'runtime-steer',
      requestHost: async (method, params) => handlers[method]?.(params)
    })

    try {
      let releaseRun!: () => void
      const run = registry.launch({
        agent: 'General',
        task: 'Download dataset',
        background: true,
        toolCallId: 'call-steer-1',
        runner: async ({ onControl }) => {
          onControl?.({ steer: async () => undefined })
          await new Promise<void>((resolve) => {
            releaseRun = resolve
          })
          return { text: 'done', toolCalls: 0 }
        }
      })
      await new Promise((resolve) => setImmediate(resolve))

      // 1. Main agent steers via agent_steer tool -> synced via agentRun.steered
      const steerTool = buildAgentRunTools(registry).find((tool) => tool.name === 'agent_steer')!
      const steerResult = await steerTool.execute(
        'tc-steer',
        { id: run.id, message: 'Use mirror instead of sk-secret999' },
        undefined,
        { cwd: '/tmp', recentUserImages: () => [] }
      )
      assert.equal(steerResult.isError, undefined)

      // 2. User steers via UI controlAgentRun + desktop IPC recordAgentSteer -> recorded ONCE
      await controlAgentRun(registry, 'steer', { runId: run.id, message: 'Keep logs verbose' })
      recordAgentSteer(
        {
          resolveOriginSession: (originSessionId) =>
            originSessionId === 'runtime-steer'
              ? { phiSessionId: 'parent-steer', cwd: '/tmp' }
              : undefined,
          appendSessionEvent: (_id, event) => {
            appendedParent.push(event)
            return event
          },
          redactSensitiveText: (t) => t,
          sendRunEventToWindow: (payload) => {
            pushedToWindow.push(payload)
          },
          logUnexpectedError: (err) => {
            throw err
          },
          recordSubagentSteer: (parentId, childRunKey, text) =>
            store.recordSteer(parentId, childRunKey, text)
        },
        'runtime-steer',
        run.id,
        'call-steer-1',
        'Keep logs verbose'
      )

      releaseRun()
      await run.done
      await new Promise((resolve) => setTimeout(resolve, 25))

      const steeredEvents = appendedParent.filter((e) => e.type === 'agent_execution_steered')
      assert.equal(steeredEvents.length, 2)
      assert.equal(steeredEvents[0].source, 'main_agent')
      assert.equal(steeredEvents[0].steerSource, 'main_agent')
      assert.equal(steeredEvents[0].toolCallId, 'call-steer-1')
      assert.equal(steeredEvents[0].agentRunId, run.id)
      assert.equal(steeredEvents[0].text, 'Use mirror instead of [REDACTED]')
      assert.equal(steeredEvents[1].source, 'user')
      assert.equal(steeredEvents[1].steerSource, 'user')
      assert.equal(steeredEvents[1].text, 'Keep logs verbose')

      // Live window pushes MUST retain envelope `source: 'phi'` so the renderer reducer accepts them!
      const pushedSteers = pushedToWindow.filter((e) => e.type === 'agent_execution_steered')
      assert.equal(pushedSteers.length, 2)
      assert.equal(pushedSteers[0].source, 'phi')
      assert.equal(pushedSteers[0].steerSource, 'main_agent')
      assert.equal(pushedSteers[1].source, 'phi')
      assert.equal(pushedSteers[1].steerSource, 'user')

      const opened = store.openTranscript('parent-steer', 'call-steer-1', () => undefined)
      opened.unsubscribe()
      const transcriptSteers = opened.events.filter(
        (e) => e.type === 'user_message' && e.steered === true
      )
      assert.equal(transcriptSteers.length, 2)
      assert.match(String(transcriptSteers[0].content), /^Use mirror instead of /)
      assert.doesNotMatch(String(transcriptSteers[0].content), /sk-secret999/)
      assert.equal(transcriptSteers[1].content, 'Keep logs verbose')
    } finally {
      unsubscribe()
    }
  } finally {
    temp.cleanup()
  }
})

test('subscribeToAgentRunNotices batches and coalesces queued transcript events under slow host RPC and delivers transcriptFinish before finished', async () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    const handlers = agentRunHostHandlers({
      resolveSession: (originSessionId) =>
        originSessionId === 'runtime-slow'
          ? { phiSessionId: 'parent-slow', cwd: '/tmp' }
          : undefined,
      appendToSession: (_id, event) => event,
      sendToWindow: () => undefined,
      isAppFocused: () => true,
      showOsNotification: () => undefined,
      redact: (t) => t,
      persistStepOutput: () => null,
      redactValue: (v) => v,
      markReported: () => undefined,
      clearReported: () => undefined,
      deliverHostRun: () => true,
      transcript: store
    })

    let releaseTranscriptStart!: () => void
    const transcriptStartGate = new Promise<void>((resolve) => {
      releaseTranscriptStart = resolve
    })
    let finishedDelivered!: () => void
    const finishedPromise = new Promise<void>((resolve) => {
      finishedDelivered = resolve
    })

    const timeline: string[] = []
    const transcriptEventPayloads: Array<Record<string, unknown>> = []

    const registry = new AgentRunRegistry()
    const unsubscribe = subscribeToAgentRunNotices({
      registry,
      sessionId: 'runtime-slow',
      requestHost: async (method, params) => {
        timeline.push(`start:${method}`)
        if (method === AGENT_RUN_HOST_METHODS.transcriptStart) {
          await transcriptStartGate
        }
        if (method === AGENT_RUN_HOST_METHODS.transcriptEvent) {
          const parsed =
            KERNEL_HOST_CAPABILITY_REGISTRY['agentRun.transcriptEvent'].params.parse(params)
          transcriptEventPayloads.push(parsed as Record<string, unknown>)
        }
        const result = await handlers[method]?.(params)
        timeline.push(`end:${method}`)
        if (method === AGENT_RUN_HOST_METHODS.finished) finishedDelivered()
        return result
      }
    })

    try {
      const handle = registry.launch({
        agent: 'ScientificAudit',
        task: 'Verify statistical claims',
        background: true,
        toolCallId: 'call-slow-audit',
        runner: async ({ onSessionEvent }) => {
          onSessionEvent?.({
            type: 'message_update',
            message: { role: 'assistant' },
            assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Checking ' }
          })
          onSessionEvent?.({
            type: 'message_update',
            message: { role: 'assistant' },
            assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'p-values' }
          })
          onSessionEvent?.({
            type: 'tool_execution_start',
            toolCallId: 'tool-1',
            toolName: 'bash',
            args: { command: 'python verify.py' }
          })
          onSessionEvent?.({
            type: 'tool_execution_end',
            toolCallId: 'tool-1',
            toolName: 'bash',
            result: { content: [{ type: 'text', text: 'ok' }] },
            isError: false
          })
          onSessionEvent?.({
            type: 'message_end',
            message: {
              role: 'assistant',
              stopReason: 'stop',
              content: [{ type: 'text', text: 'Audit verified.' }]
            }
          })
          return { text: 'Audit verified.', toolCalls: 1 }
        }
      })

      await handle.done
      // While transcriptStart is still blocked over a slow link, finished must NOT have been sent yet.
      await new Promise((resolve) => setTimeout(resolve, 15))
      assert.equal(timeline.includes(`start:${AGENT_RUN_HOST_METHODS.finished}`), false)

      releaseTranscriptStart()
      await finishedPromise

      // All 5 events (with 2 thinking deltas coalesced into 1) should have flushed in ONE batched RPC.
      assert.equal(transcriptEventPayloads.length, 1)
      const batch = transcriptEventPayloads[0].events as Array<Record<string, unknown>>
      assert.equal(Array.isArray(batch), true)
      assert.equal(batch.length, 4)
      assert.equal(
        (batch[0].assistantMessageEvent as { delta?: string })?.delta,
        'Checking p-values'
      )

      // transcriptFinish must finish strictly before finished starts.
      assert.ok(
        timeline.indexOf(`end:${AGENT_RUN_HOST_METHODS.transcriptFinish}`) <
          timeline.indexOf(`start:${AGENT_RUN_HOST_METHODS.finished}`),
        `expected transcriptFinish to complete before finished starts, got ${JSON.stringify(timeline)}`
      )

      const opened = store.openTranscript('parent-slow', 'call-slow-audit', () => undefined)
      opened.unsubscribe()
      assert.equal(opened.hasTranscript, true)
      assert.equal(opened.activeRun, false)
      assert.ok(
        opened.events.some((e) => e.type === 'tool_call_completed' && e.toolCallId === 'tool-1')
      )
      assert.ok(
        opened.events.some(
          (e) => e.type === 'assistant_message_finalized' && e.content === 'Audit verified.'
        )
      )
    } finally {
      unsubscribe()
    }
  } finally {
    temp.cleanup()
  }
})

test('subscribeToAgentRunNotices still delivers finished when transcript RPCs fail', async () => {
  const registry = new AgentRunRegistry()
  let finishedDelivered!: () => void
  const finishedPromise = new Promise<void>((resolve) => {
    finishedDelivered = resolve
  })
  const methods: string[] = []

  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-fail-transcript',
    requestHost: async (method) => {
      methods.push(method)
      if (method.startsWith('agentRun.transcript')) {
        throw new Error('simulated transcript RPC failure')
      }
      if (method === AGENT_RUN_HOST_METHODS.finished) finishedDelivered()
      return { ok: true }
    }
  })

  try {
    const handle = registry.launch({
      agent: 'ScientificAudit',
      task: 'Audit',
      background: true,
      toolCallId: 'call-fail-transcript',
      runner: async ({ onSessionEvent }) => {
        onSessionEvent?.({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Done' }]
          }
        })
        return { text: 'Done', toolCalls: 0 }
      }
    })
    await handle.done
    await finishedPromise
    assert.ok(methods.includes(AGENT_RUN_HOST_METHODS.finished))
  } finally {
    unsubscribe()
  }
})

test('TranscriptNoticeQueue preserves strict FIFO barrier ordering across steered and subsequent events', async () => {
  const registry = new AgentRunRegistry()
  let releaseStart!: () => void
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  let finishedDelivered!: () => void
  const finishedPromise = new Promise<void>((resolve) => {
    finishedDelivered = resolve
  })
  const delivered: string[] = []

  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-barrier',
    requestHost: async (method, params) => {
      if (method === AGENT_RUN_HOST_METHODS.transcriptStart) await startGate
      const rec = params as Record<string, unknown>
      if (method === AGENT_RUN_HOST_METHODS.transcriptEvent) {
        const list = Array.isArray(rec.events)
          ? (rec.events as Array<Record<string, unknown>>)
          : [rec.event as Record<string, unknown>]
        for (const ev of list) {
          delivered.push(`event:${String(ev.toolCallId ?? ev.type)}`)
        }
      } else {
        delivered.push(method)
      }
      if (method === AGENT_RUN_HOST_METHODS.finished) finishedDelivered()
      return { ok: true }
    }
  })

  try {
    let emitAfterSteer!: () => void
    const steerApplied = new Promise<void>((resolve) => {
      emitAfterSteer = resolve
    })
    const handle = registry.launch({
      agent: 'ScientificAudit',
      task: 'Barrier ordering test',
      background: true,
      toolCallId: 'call-barrier',
      runner: async ({ onSessionEvent, onControl }) => {
        onControl?.({ steer: async () => undefined })
        onSessionEvent?.({
          type: 'tool_execution_start',
          toolCallId: 'before-steer',
          toolName: 'bash',
          args: { command: 'echo 1' }
        })
        await steerApplied
        onSessionEvent?.({
          type: 'tool_execution_start',
          toolCallId: 'after-steer',
          toolName: 'bash',
          args: { command: 'echo 2' }
        })
        return { text: 'done', toolCalls: 2 }
      }
    })

    await new Promise((resolve) => setImmediate(resolve))
    await registry.steer(handle.id, 'Focus on p-values', 'main_agent')
    emitAfterSteer()
    await handle.done
    releaseStart()
    await finishedPromise

    assert.deepEqual(delivered, [
      AGENT_RUN_HOST_METHODS.transcriptStart,
      'event:before-steer',
      AGENT_RUN_HOST_METHODS.steered,
      'event:after-steer',
      AGENT_RUN_HOST_METHODS.transcriptFinish,
      AGENT_RUN_HOST_METHODS.finished
    ])
  } finally {
    unsubscribe()
  }
})

test('foreground delegation tool awaits transcriptFinish before returning agent_result', async () => {
  const registry = new AgentRunRegistry()
  let releaseTranscriptFinish!: () => void
  const transcriptFinishGate = new Promise<void>((resolve) => {
    releaseTranscriptFinish = resolve
  })
  const order: string[] = []

  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-fg-barrier',
    requestHost: async (method) => {
      if (method === AGENT_RUN_HOST_METHODS.transcriptFinish) {
        order.push('start:transcriptFinish')
        await transcriptFinishGate
        order.push('end:transcriptFinish')
      }
      return { ok: true }
    }
  })

  try {
    const tool = buildAgentTool(
      {
        name: 'ScientificAudit',
        description: 'Audit',
        systemPrompt: 'Audit',
        tools: ['read'],
        source: 'bundled',
        filePath: '/tmp/ScientificAudit.md'
      },
      async ({ onSessionEvent }) => {
        onSessionEvent?.({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'Foreground audit ok.' }]
          }
        })
        return { text: 'Foreground audit ok.', toolCalls: 0 }
      },
      registry
    )

    let toolReturned = false
    const resultPromise = tool
      .execute('call-fg-barrier', { task: 'Check results', background: false }, undefined, {
        cwd: '/tmp',
        recentUserImages: () => []
      })
      .then((res) => {
        toolReturned = true
        order.push('tool:returned')
        return res
      })

    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(toolReturned, false)
    assert.ok(order.includes('start:transcriptFinish'))

    releaseTranscriptFinish()
    const result = await resultPromise
    assert.equal((result.details as { kind?: string })?.kind, 'agent_result')
    assert.deepEqual(order, ['start:transcriptFinish', 'end:transcriptFinish', 'tool:returned'])
  } finally {
    unsubscribe()
  }
})

test('TranscriptNoticeQueue falls back to single-event delivery if an older host rejects batched events', async () => {
  const registry = new AgentRunRegistry()
  let releaseStart!: () => void
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  let finishedDelivered!: () => void
  const finishedPromise = new Promise<void>((resolve) => {
    finishedDelivered = resolve
  })
  let batchAttempts = 0
  const receivedSingleIds: string[] = []

  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-legacy-host',
    requestHost: async (method, params) => {
      if (method === AGENT_RUN_HOST_METHODS.transcriptStart) await startGate
      if (method === AGENT_RUN_HOST_METHODS.transcriptEvent) {
        const rec = params as Record<string, unknown>
        if (Array.isArray(rec.events)) {
          batchAttempts += 1
          throw new Error('Missing required parameter: event')
        }
        const ev = rec.event as Record<string, unknown>
        receivedSingleIds.push(String(ev.toolCallId ?? ev.type))
      }
      if (method === AGENT_RUN_HOST_METHODS.finished) finishedDelivered()
      return { ok: true }
    }
  })

  try {
    const handle = registry.launch({
      agent: 'ScientificAudit',
      task: 'Legacy host compatibility',
      background: true,
      toolCallId: 'call-legacy',
      runner: async ({ onSessionEvent }) => {
        onSessionEvent?.({
          type: 'tool_execution_start',
          toolCallId: 't1',
          toolName: 'read',
          args: { path: 'a.txt' }
        })
        onSessionEvent?.({
          type: 'tool_execution_start',
          toolCallId: 't2',
          toolName: 'read',
          args: { path: 'b.txt' }
        })
        return { text: 'ok', toolCalls: 2 }
      }
    })
    await handle.done
    releaseStart()
    await finishedPromise

    assert.equal(batchAttempts, 1)
    assert.deepEqual(receivedSingleIds, ['t1', 't2'])
  } finally {
    unsubscribe()
  }
})

test('SubagentTranscriptStore ignores late recordEvent after recordFinish without resurrecting activeRun', () => {
  const temp = createTempAgentDir()
  try {
    const store = new SubagentTranscriptStore({ agentDir: temp.dir })
    store.recordStart('parent-late', 'call-late', { task: 'Audit' })
    store.recordFinish('parent-late', 'call-late', { state: 'done', durationMs: 1000 })

    // Late event arriving after finish must NOT resurrect activeRuns
    store.recordEvent('parent-late', 'call-late', {
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'stale' }
    })

    assert.equal(store.hasActiveRun('parent-late', 'call-late'), false)
    const opened = store.openTranscript('parent-late', 'call-late', () => undefined)
    opened.unsubscribe()
    assert.equal(opened.activeRun, false)
    assert.deepEqual(opened.inFlightEvents, [])
  } finally {
    temp.cleanup()
  }
})

test('buildAgentTool records delegated task in subagent transcript instead of raw parent user prompt when researchQuestion is bound', async () => {
  const temp = createTempAgentDir()
  const rawUserPrompt =
    'Read ./instruction.md in the current working directory\n\n### Standardized Execution & Blinding Rules'
  const delegatedBrief =
    'Run DESeq2 differential expression on environment/data/Cervical_Spinal_Cord_gene_counts.tsv.gz.'
  const registry = new AgentRunRegistry()
  const store = new SubagentTranscriptStore({ agentDir: temp.dir })
  const handlers = agentRunHostHandlers({
    resolveSession: () => ({ phiSessionId: 'parent-research', cwd: temp.dir }),
    appendToSession: (_id, event) => event,
    sendToWindow: () => undefined,
    isAppFocused: () => true,
    showOsNotification: () => undefined,
    redact: (text) => text,
    persistStepOutput: () => null,
    redactValue: (value) => value,
    markReported: () => undefined,
    clearReported: () => undefined,
    deliverHostRun: () => false,
    transcript: {
      hasActiveRun: (sessionId, key) => store.hasActiveRun(sessionId, key),
      recordStart: (sessionId, key, input) => store.recordStart(sessionId, key, input),
      recordEvent: (sessionId, key, event) => store.recordEvent(sessionId, key, event),
      recordFinish: (sessionId, key, input) => store.recordFinish(sessionId, key, input)
    }
  })
  const unsubscribe = subscribeToAgentRunNotices({
    registry,
    sessionId: 'runtime-research',
    requestHost: async (method, params) => handlers[method as keyof typeof handlers](params)
  })
  try {
    const tool = buildAgentTool(
      {
        name: 'BulkRnaSeq',
        description: 'Bulk RNA-seq specialist',
        systemPrompt: 'Analyze bulk RNA-seq.',
        tools: ['read', 'bash'],
        skills: [],
        source: 'phi',
        filePath: '/plugins/bulk-rna-seq/agents/BulkRnaSeq.md',
        handoff: 'research'
      },
      async () => ({
        text: '<phi_agent_result>{"status":"completed","missingInputs":[],"research":{"subquestion":"DEGs","answer":"Done","interpretation":"Observed","rationale":"Checked","evidence":[]}}</phi_agent_result>',
        toolCalls: 1
      }),
      registry,
      { cwd: temp.dir }
    )
    await tool.execute(
      'call-bulk-1',
      {
        task: delegatedBrief,
        research_question: 'Which genes are differentially expressed in cervical spinal cord?'
      },
      undefined,
      {
        currentUserTurn: () => ({ request: rawUserPrompt, toolCallIds: new Set<string>() }),
        containsUserQuestion: (quote: string) => rawUserPrompt.includes(quote),
        recentUserImages: () => []
      }
    )
    const opened = store.openTranscript('parent-research', 'call-bulk-1', () => undefined)
    try {
      const userMsg = opened.events.find((event) => event.type === 'user_message') as
        | { content?: string }
        | undefined
      assert.ok(userMsg)
      assert.equal(userMsg.content, delegatedBrief)
      assert.notEqual(userMsg.content, rawUserPrompt)
      const snapshot = registry.list().find((run) => run.toolCallId === 'call-bulk-1')
      assert.ok(snapshot)
      assert.equal(snapshot.task, delegatedBrief)
      assert.notEqual(snapshot.task, rawUserPrompt)
    } finally {
      opened.unsubscribe()
    }

    // When a research-handoff specialist fails, transcriptFinish records the clean answer
    // rather than raw {"originalQuestion":...} JSON.
    const failingTool = buildAgentTool(
      {
        name: 'BulkRnaSeq',
        description: 'Bulk RNA-seq specialist',
        systemPrompt: 'Analyze bulk RNA-seq.',
        tools: ['read', 'bash'],
        skills: [],
        source: 'phi',
        filePath: '/plugins/bulk-rna-seq/agents/BulkRnaSeq.md',
        handoff: 'research'
      },
      async () => {
        throw new Error('Environment binding failed: 用户取消了远程环境 plugin:bulk-rna-seq 的构建。')
      },
      registry,
      { cwd: temp.dir }
    )
    await failingTool.execute(
      'call-bulk-fail',
      { task: delegatedBrief },
      undefined,
      {
        currentUserTurn: () => ({ request: rawUserPrompt, toolCallIds: new Set<string>() }),
        containsUserQuestion: (quote: string) => rawUserPrompt.includes(quote),
        recentUserImages: () => []
      }
    )
    const failedOpened = store.openTranscript('parent-research', 'call-bulk-fail', () => undefined)
    try {
      const failedEvent = failedOpened.events.find((event) => event.type === 'run_failed') as
        | { errorMessage?: string }
        | undefined
      assert.ok(failedEvent?.errorMessage)
      assert.match(
        failedEvent.errorMessage,
        /Runtime failure before a scientific answer could be returned: Environment binding failed: 用户取消了远程环境 plugin:bulk-rna-seq 的构建/
      )
      assert.doesNotMatch(failedEvent.errorMessage, /"originalQuestion"/)
    } finally {
      failedOpened.unsubscribe()
    }

    // Subagent transcript run_failed preserves structured providerError captured during message_end.
    store.recordStart('parent-research', 'child-provider-err', {
      agentName: 'BulkRnaSeq',
      task: 'Check package versions'
    })
    store.recordEvent('parent-research', 'child-provider-err', {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'Model request failed',
        providerError: {
          kind: 'billing',
          provider: 'openai',
          model: 'gpt-5',
          httpStatus: 402
        }
      }
    })
    store.recordFinish('parent-research', 'child-provider-err', {
      state: 'error',
      error: 'Model request failed: insufficient balance or quota (HTTP 402)'
    })
    const providerOpened = store.openTranscript(
      'parent-research',
      'child-provider-err',
      () => undefined
    )
    try {
      const providerFailed = providerOpened.events.find((event) => event.type === 'run_failed') as
        | { errorMessage?: string; providerError?: Record<string, unknown> }
        | undefined
      assert.deepEqual(providerFailed?.providerError, {
        kind: 'billing',
        provider: 'openai',
        model: 'gpt-5',
        httpStatus: 402
      })
    } finally {
      providerOpened.unsubscribe()
    }
  } finally {
    unsubscribe()
    temp.cleanup()
  }
})
