import assert from 'node:assert/strict'
import test from 'node:test'

import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import type { SessionEventInput, StoredSessionEvent } from '../src/main/agent/session/session-store'
import { createCreatedSessionEvents } from '../src/main/session-runtime/created-session-events'
import {
  DEFAULT_STREAMING_COALESCE_INTERVAL_MS,
  StreamingEventCoalescer
} from '../src/main/session-runtime/streaming-event-coalescer'

interface ScheduledTimer {
  id: number
  dueAtMs: number
  callback: () => void
  cancelled: boolean
  unreffed: boolean
}

function createManualClock(): {
  now: () => number
  advanceBy: (ms: number) => void
  setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  activeTimers: () => ScheduledTimer[]
  allScheduled: () => ScheduledTimer[]
} {
  let currentMs = 0
  let nextId = 1
  const timers = new Map<number, ScheduledTimer>()
  const scheduled: ScheduledTimer[] = []

  const setTimer = (callback: () => void, delayMs: number): ReturnType<typeof setTimeout> => {
    const id = nextId++
    const entry: ScheduledTimer = {
      id,
      dueAtMs: currentMs + Math.max(0, delayMs),
      callback,
      cancelled: false,
      unreffed: false
    }
    timers.set(id, entry)
    scheduled.push(entry)
    return {
      __timerId: id,
      unref() {
        entry.unreffed = true
      }
    } as unknown as ReturnType<typeof setTimeout>
  }

  const clearTimer = (timer: ReturnType<typeof setTimeout>): void => {
    const id = (timer as unknown as { __timerId?: number }).__timerId
    if (id === undefined) return
    const entry = timers.get(id)
    if (entry) {
      entry.cancelled = true
      timers.delete(id)
    }
  }

  const advanceBy = (ms: number): void => {
    const targetMs = currentMs + ms
    while (true) {
      const nextDue = [...timers.values()]
        .filter((timer) => !timer.cancelled && timer.dueAtMs <= targetMs)
        .sort((left, right) => left.dueAtMs - right.dueAtMs || left.id - right.id)[0]
      if (!nextDue) break
      currentMs = nextDue.dueAtMs
      timers.delete(nextDue.id)
      nextDue.callback()
    }
    currentMs = targetMs
  }

  return {
    now: () => currentMs,
    advanceBy,
    setTimer,
    clearTimer,
    activeTimers: () => [...timers.values()].filter((timer) => !timer.cancelled),
    allScheduled: () => scheduled
  }
}

function makeDeltaEvent(
  deltaType: 'text_delta' | 'thinking_delta',
  delta: string,
  overrides: {
    phiSessionId?: string
    runId?: string
    sessionGeneration?: number
    contentIndex?: number
    createdAt?: string
    partial?: Record<string, unknown>
    message?: Record<string, unknown>
  } = {}
): Record<string, unknown> {
  return {
    type: 'message_update',
    phiSessionId: overrides.phiSessionId ?? 'phi-1',
    runId: overrides.runId ?? 'run-1',
    sessionGeneration: overrides.sessionGeneration ?? 1,
    ...(overrides.createdAt ? { createdAt: overrides.createdAt } : {}),
    message: overrides.message ?? { role: 'assistant' },
    assistantMessageEvent: {
      type: deltaType,
      contentIndex: overrides.contentIndex ?? 0,
      delta,
      ...(overrides.partial ? { partial: overrides.partial } : {})
    }
  }
}

function deltaOf(event: Record<string, unknown>): string {
  const ame = event.assistantMessageEvent as { delta?: string } | undefined
  return ame?.delta ?? ''
}

function createPersistenceRun(
  overrides: Partial<SessionEventPersistenceRun> = {}
): SessionEventPersistenceRun {
  return {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    thinkingBlocks: new Map<number, string>(),
    thinkingBlockStartedAtMs: new Map<number, number>(),
    compactionReasons: new Map<string, string>(),
    agentToolCallIds: new Set<string>(),
    sdkToolCallIds: new Set<string>(),
    browserSdkToolCallIds: new Set<string>(),
    persistedToolCallIds: new Set<string>(),
    pendingProviderToolCalls: new Map(),
    ...overrides
  }
}

function createPersistenceDeps(
  options: {
    onAppend?: (sessionId: string, event: SessionEventInput) => void
    onCompactionNoticeCheck?: () => void
  } = {}
): {
  appended: Array<{ sessionId: string; event: SessionEventInput }>
  deps: SessionEventPersistenceDeps
} {
  const appended: Array<{ sessionId: string; event: SessionEventInput }> = []
  return {
    appended,
    deps: {
      storage: {
        appendSessionEvent: (sessionId, event): StoredSessionEvent => {
          options.onAppend?.(sessionId, event)
          appended.push({ sessionId, event })
          return {
            ...event,
            eventId: `event-${appended.length}`,
            sessionId,
            createdAt:
              typeof event.createdAt === 'string' ? event.createdAt : '2026-12-01T00:00:00.000Z'
          }
        },
        persistToolOutput: () => ({ outputPreview: '', outputBytes: 0, truncated: false }),
        toolOutputInlineLimit: 20_000
      },
      shared: {
        createdAtFromSummary: (summary): { createdAt: string } | Record<string, never> => {
          if (
            typeof summary.createdAt === 'string' &&
            Number.isFinite(Date.parse(summary.createdAt))
          ) {
            return { createdAt: summary.createdAt }
          }
          return {}
        },
        extractAssistantText: (message) => {
          if (!message || typeof message !== 'object') return ''
          const content = (message as { content?: unknown }).content
          if (!Array.isArray(content)) return ''
          return content
            .map((part) =>
              part &&
              typeof part === 'object' &&
              typeof (part as { text?: unknown }).text === 'string'
                ? String((part as { text: string }).text)
                : ''
            )
            .join('')
        },
        persistSdkCompactionNotice: () => {
          options.onCompactionNoticeCheck?.()
          return null
        },
        persistSdkShakeEvent: () => null,
        redactStructuredValue: (value) => value
      }
    }
  }
}

test('StreamingEventCoalescer emits leading delta with 0ms latency and coalesces 100 rapid deltas into 1 leading + 1 trailing event', () => {
  assert.equal(DEFAULT_STREAMING_COALESCE_INTERVAL_MS, 24)
  const clock = createManualClock()
  const emitted: Array<{ atMs: number; payload: Record<string, unknown> }> = []
  const coalescer = new StreamingEventCoalescer({
    onEmit: (payload) => emitted.push({ atMs: clock.now(), payload }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  })

  const inputs: Record<string, unknown>[] = []
  const expectedChunks: string[] = []
  for (let i = 0; i < 100; i += 1) {
    const chunk = `tok${i} `
    expectedChunks.push(chunk)
    const event = makeDeltaEvent('text_delta', chunk, {
      createdAt: `2026-12-01T00:00:00.${String(i).padStart(3, '0')}Z`,
      partial: { seq: i },
      message: { role: 'assistant', seq: i }
    })
    inputs.push(event)
    coalescer.publish(event, 'session-1')
    if (i === 0) {
      assert.equal(emitted.length, 1, 'leading delta emits immediately at 0ms')
      assert.equal(emitted[0].atMs, 0)
      assert.equal(deltaOf(emitted[0].payload), 'tok0 ')
      assert.equal(coalescer.pendingTimerCount, 0)
    }
  }

  assert.equal(emitted.length, 1, '99 subsequent rapid deltas stay buffered until window elapses')
  assert.equal(coalescer.hasPending, true)
  assert.equal(coalescer.pendingChunkCount, 99)
  assert.equal(coalescer.pendingTimerCount, 1)
  assert.equal(clock.activeTimers().length, 1)
  assert.equal(clock.activeTimers()[0].unreffed, true, 'trailing timer must call unref()')

  clock.advanceBy(23)
  assert.equal(emitted.length, 1)

  clock.advanceBy(1)
  assert.equal(emitted.length, 2, 'trailing coalesced delta flushes exactly at 24ms')
  assert.equal(emitted[1].atMs, 24)
  assert.equal(coalescer.hasPending, false)
  assert.equal(coalescer.pendingTimerCount, 0)
  assert.equal(clock.activeTimers().length, 0)

  const reconstructed = emitted.map((entry) => deltaOf(entry.payload)).join('')
  assert.equal(reconstructed, expectedChunks.join(''))
  assert.equal(emitted[1].payload.createdAt, '2026-12-01T00:00:00.099Z')
  assert.deepEqual((emitted[1].payload.assistantMessageEvent as { partial?: unknown }).partial, {
    seq: 99
  })
  assert.deepEqual(emitted[1].payload.message, { role: 'assistant', seq: 99 })
  assert.equal(deltaOf(inputs[99]), 'tok99 ', 'input payload must not be mutated')
})

test('StreamingEventCoalescer flushes synchronously in strict FIFO order on delta kind, contentIndex, runId, sessionKey, and generation switches', () => {
  const clock = createManualClock()
  const emitted: Record<string, unknown>[] = []
  const coalescer = new StreamingEventCoalescer({
    onEmit: (payload) => emitted.push(payload),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  })

  // 1) thinking_delta burst on contentIndex 0
  coalescer.publish(makeDeltaEvent('thinking_delta', 'think-1 ', { contentIndex: 0 }), 'sess-a')
  coalescer.publish(makeDeltaEvent('thinking_delta', 'think-2 ', { contentIndex: 0 }), 'sess-a')
  coalescer.publish(makeDeltaEvent('thinking_delta', 'think-3', { contentIndex: 0 }), 'sess-a')
  assert.equal(emitted.length, 1)

  // 2) Switch to text_delta on contentIndex 0 -> flushes thinking buffer first, emits text immediately
  clock.advanceBy(5)
  coalescer.publish(makeDeltaEvent('text_delta', 'text-a1 ', { contentIndex: 0 }), 'sess-a')
  coalescer.publish(makeDeltaEvent('text_delta', 'text-a2', { contentIndex: 0 }), 'sess-a')
  assert.equal(emitted.length, 3)

  // 3) Switch contentIndex 0 -> 1
  clock.advanceBy(2)
  coalescer.publish(makeDeltaEvent('text_delta', 'idx1-a ', { contentIndex: 1 }), 'sess-a')
  coalescer.publish(makeDeltaEvent('text_delta', 'idx1-b', { contentIndex: 1 }), 'sess-a')
  assert.equal(emitted.length, 5)

  // 4) Switch runId run-1 -> run-2
  clock.advanceBy(2)
  coalescer.publish(
    makeDeltaEvent('text_delta', 'run2-a ', { contentIndex: 1, runId: 'run-2' }),
    'sess-a'
  )
  coalescer.publish(
    makeDeltaEvent('text_delta', 'run2-b', { contentIndex: 1, runId: 'run-2' }),
    'sess-a'
  )
  assert.equal(emitted.length, 7)

  // 5) Switch sessionKey sess-a -> sess-b
  clock.advanceBy(2)
  coalescer.publish(
    makeDeltaEvent('text_delta', 'sessB-1 ', {
      phiSessionId: 'phi-b',
      contentIndex: 1,
      runId: 'run-2'
    }),
    'sess-b'
  )
  coalescer.publish(
    makeDeltaEvent('text_delta', 'sessB-2', {
      phiSessionId: 'phi-b',
      contentIndex: 1,
      runId: 'run-2'
    }),
    'sess-b'
  )
  assert.equal(emitted.length, 9)

  // 6) Switch sessionGeneration 1 -> 2
  clock.advanceBy(2)
  coalescer.publish(
    makeDeltaEvent('text_delta', 'gen2', {
      phiSessionId: 'phi-b',
      contentIndex: 1,
      runId: 'run-2',
      sessionGeneration: 2
    }),
    'sess-b'
  )

  assert.equal(coalescer.hasPending, false)
  assert.equal(clock.activeTimers().length, 0)
  assert.deepEqual(
    emitted.map((event) => {
      const ame = event.assistantMessageEvent as {
        type: string
        contentIndex: number
        delta: string
      }
      return `${event.phiSessionId}:${event.sessionGeneration}:${event.runId}:${ame.contentIndex}:${ame.type}:${ame.delta}`
    }),
    [
      'phi-1:1:run-1:0:thinking_delta:think-1 ',
      'phi-1:1:run-1:0:thinking_delta:think-2 think-3',
      'phi-1:1:run-1:0:text_delta:text-a1 ',
      'phi-1:1:run-1:0:text_delta:text-a2',
      'phi-1:1:run-1:1:text_delta:idx1-a ',
      'phi-1:1:run-1:1:text_delta:idx1-b',
      'phi-1:1:run-2:1:text_delta:run2-a ',
      'phi-1:1:run-2:1:text_delta:run2-b',
      'phi-b:1:run-2:1:text_delta:sessB-1 ',
      'phi-b:1:run-2:1:text_delta:sessB-2',
      'phi-b:2:run-2:1:text_delta:gen2'
    ]
  )
})

test('StreamingEventCoalescer flushes pending deltas synchronously before every non-delta boundary event and resets leading-edge latency', () => {
  const clock = createManualClock()
  const emitted: Record<string, unknown>[] = []
  const coalescer = new StreamingEventCoalescer({
    onEmit: (payload) => emitted.push(payload),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  })

  coalescer.publish(makeDeltaEvent('text_delta', 'A'), 'sess-1')
  coalescer.publish(makeDeltaEvent('text_delta', 'B'), 'sess-1')
  coalescer.publish(makeDeltaEvent('text_delta', 'C'), 'sess-1')
  assert.equal(clock.activeTimers().length, 1)

  coalescer.publish({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash' }, 'sess-1')
  assert.equal(clock.activeTimers().length, 0)

  // First delta immediately after a non-delta boundary event must emit with 0ms latency.
  coalescer.publish(makeDeltaEvent('text_delta', 'D'), 'sess-1')
  coalescer.publish(makeDeltaEvent('text_delta', 'E'), 'sess-1')
  coalescer.publish(
    {
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'ABCDE' }
    },
    'sess-1'
  )
  coalescer.publish({ type: 'message_end', message: { role: 'assistant' } }, 'sess-1')
  coalescer.publish({ type: 'error', errorMessage: 'network lost' }, 'sess-1')

  assert.equal(clock.activeTimers().length, 0)
  assert.deepEqual(
    emitted.map((event) =>
      event.type === 'message_update'
        ? `${(event.assistantMessageEvent as { type: string }).type}:${deltaOf(event)}`
        : String(event.type)
    ),
    [
      'text_delta:A',
      'text_delta:BC',
      'tool_execution_start',
      'text_delta:D',
      'text_delta:E',
      'text_end:',
      'message_end',
      'error'
    ]
  )
})

test('StreamingEventCoalescer supports flushSession, clear, idle-window leading emit, and intervalMs <= 0 passthrough', () => {
  const clock = createManualClock()
  const emitted: Record<string, unknown>[] = []
  const coalescer = new StreamingEventCoalescer({
    onEmit: (payload) => emitted.push(payload),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  })

  // flushSession ignores other sessions and flushes matching session cleanly.
  coalescer.publish(makeDeltaEvent('text_delta', '1', { phiSessionId: 'phi-1' }), 'sess-1')
  coalescer.publish(makeDeltaEvent('text_delta', '2', { phiSessionId: 'phi-1' }), 'sess-1')
  assert.equal(clock.activeTimers().length, 1)

  coalescer.flushSession('sess-other')
  assert.equal(emitted.length, 1, 'unrelated session flush must not touch pending buffer')
  assert.equal(clock.activeTimers().length, 1)

  coalescer.flushSession('sess-1', 99)
  assert.equal(emitted.length, 1, 'mismatched generation flush must not touch pending buffer')

  coalescer.flushSession('sess-1', 1)
  assert.equal(emitted.length, 2)
  assert.equal(deltaOf(emitted[1]), '2')
  assert.equal(clock.activeTimers().length, 0)

  // clear() drops pending delta and cancels timer without emitting.
  coalescer.publish(makeDeltaEvent('text_delta', 'x'), 'sess-1')
  coalescer.publish(makeDeltaEvent('text_delta', 'y'), 'sess-1')
  assert.equal(emitted.length, 3)
  assert.equal(clock.activeTimers().length, 1)
  coalescer.clear()
  assert.equal(clock.activeTimers().length, 0)
  clock.advanceBy(100)
  assert.equal(emitted.length, 3, 'cancelled timer must never fire')

  // Idle gap >= intervalMs emits immediately without buffering.
  coalescer.publish(makeDeltaEvent('text_delta', 'idle-1'), 'sess-1')
  clock.advanceBy(24)
  coalescer.publish(makeDeltaEvent('text_delta', 'idle-2'), 'sess-1')
  assert.equal(emitted.length, 5)
  assert.equal(clock.activeTimers().length, 0)

  // intervalMs <= 0 passes every event straight through synchronously with zero timers.
  const passthroughEmitted: Record<string, unknown>[] = []
  const passthrough = new StreamingEventCoalescer({
    intervalMs: 0,
    onEmit: (payload) => passthroughEmitted.push(payload),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  })
  const timersBefore = clock.allScheduled().length
  passthrough.publish(makeDeltaEvent('text_delta', 'p1'), 'sess-1')
  passthrough.publish(makeDeltaEvent('text_delta', 'p2'), 'sess-1')
  passthrough.publish(makeDeltaEvent('text_delta', 'p3'), 'sess-1')
  assert.deepEqual(passthroughEmitted.map(deltaOf), ['p1', 'p2', 'p3'])
  assert.equal(
    clock.allScheduled().length,
    timersBefore,
    'intervalMs <= 0 must not schedule timers'
  )
})

test('CreatedSessionEvents coalesces high-frequency streaming bursts end-to-end while preserving exact text, persistence, and generation isolation', () => {
  const clock = createManualClock()
  const published: Record<string, unknown>[] = []
  const appended: Array<{ sessionId: string; event: SessionEventInput }> = []
  const run = createPersistenceRun()
  let currentGeneration = 7

  const events = createCreatedSessionEvents({
    state: {
      promptRuns: { activeRun: () => run },
      sessionKeys: { phiSessionIdFor: () => 'phi-1' }
    },
    persistence: {
      storage: {
        appendSessionEvent: (sessionId, event): StoredSessionEvent => {
          appended.push({ sessionId, event })
          return {
            ...event,
            eventId: `ev-${appended.length}`,
            sessionId,
            createdAt:
              typeof event.createdAt === 'string' ? event.createdAt : '2026-12-01T00:00:00.000Z'
          }
        },
        persistToolOutput: () => ({ outputPreview: '', outputBytes: 0, truncated: false }),
        toolOutputInlineLimit: 20_000
      },
      extractAssistantText: () => '',
      redactStructuredValue: (value) => value
    },
    runtime: {
      redactSensitiveText: String,
      abortSessionWithoutCancellingApprovals: async () => undefined,
      phiOnlySessionPath: (sessionId) => `phi-session:${sessionId}`
    },
    events: {
      publish: (payload) => published.push(payload),
      logUnexpectedError: () => undefined
    },
    coalescer: {
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    }
  })

  const context = {
    sessionKey: 'session-key-1',
    generation: 7,
    snapshot: { path: undefined, cwd: '/work', permissionMode: 'auto' },
    lifecycle: { isCurrentGeneration: (gen: number) => gen === currentGeneration }
  }
  const session = {
    sessionFile: '/runtime.jsonl',
    subscribe: () => () => undefined
  }
  const result = { session }

  events.handleCreatedSessionEvent(context, result, {
    type: 'message_start',
    createdAt: '2026-12-01T00:00:00.000Z',
    message: { role: 'assistant' }
  })

  // Stream 20 rapid thinking deltas + 100 rapid text deltas inside one 24ms window.
  const thinkingChunks: string[] = []
  for (let i = 0; i < 20; i += 1) {
    const chunk = `t${i} `
    thinkingChunks.push(chunk)
    events.handleCreatedSessionEvent(context, result, {
      type: 'message_update',
      createdAt: `2026-12-01T00:00:01.${String(i).padStart(3, '0')}Z`,
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: chunk }
    })
  }

  const textChunks: string[] = []
  for (let i = 0; i < 100; i += 1) {
    const chunk = `w${i} `
    textChunks.push(chunk)
    events.handleCreatedSessionEvent(context, result, {
      type: 'message_update',
      createdAt: `2026-12-01T00:00:02.${String(i).padStart(3, '0')}Z`,
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: chunk }
    })
  }

  events.handleCreatedSessionEvent(context, result, {
    type: 'message_end',
    createdAt: '2026-12-01T00:00:03.000Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: thinkingChunks.join('') },
        { type: 'text', text: textChunks.join('') }
      ]
    }
  })

  // 122 incoming events (message_start + 20 thinking + 100 text + message_end) collapse to 6 IPC publishes:
  // message_start, leading thinking, trailing thinking, leading text, trailing text, message_end.
  assert.equal(published.length, 6)
  assert.equal(clock.activeTimers().length, 0)
  assert.deepEqual(
    published.map((event) =>
      event.type === 'message_update'
        ? (event.assistantMessageEvent as { type: string }).type
        : event.type
    ),
    ['message_start', 'thinking_delta', 'thinking_delta', 'text_delta', 'text_delta', 'message_end']
  )
  assert.equal(
    published
      .filter(
        (event) =>
          event.type === 'message_update' &&
          (event.assistantMessageEvent as { type: string }).type === 'thinking_delta'
      )
      .map(deltaOf)
      .join(''),
    thinkingChunks.join('')
  )
  assert.equal(
    published
      .filter(
        (event) =>
          event.type === 'message_update' &&
          (event.assistantMessageEvent as { type: string }).type === 'text_delta'
      )
      .map(deltaOf)
      .join(''),
    textChunks.join('')
  )
  assert.equal(published[1].createdAt, '2026-12-01T00:00:01.000Z')
  assert.equal(published[2].createdAt, '2026-12-01T00:00:01.019Z')
  assert.equal(appended.length, 2)
  assert.equal(appended[0].event.type, 'assistant_thinking_completed')
  assert.equal(appended[0].event.content, thinkingChunks.join(''))
  assert.equal(appended[0].event.durationMs, 2000)
  assert.equal(appended[1].event.type, 'assistant_message_finalized')
  assert.equal(appended[1].event.content, textChunks.join(''))
  assert.equal(run.thinkingBlocks.size, 0, 'thinkingBlocks cleared immediately on message_end')
  assert.equal(
    run.thinkingBlockStartedAtMs.size,
    0,
    'thinkingBlockStartedAtMs cleared immediately on message_end'
  )

  // Stale generation mismatch flushes that generation's buffered trailing delta and ignores the stale event.
  events.handleCreatedSessionEvent(context, result, {
    type: 'message_update',
    createdAt: '2026-12-01T00:00:04.000Z',
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'lead ' }
  })
  events.handleCreatedSessionEvent(context, result, {
    type: 'message_update',
    createdAt: '2026-12-01T00:00:04.005Z',
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'buffered' }
  })
  assert.equal(published.length, 7)
  assert.equal(clock.activeTimers().length, 1)

  currentGeneration = 8
  events.handleCreatedSessionEvent(context, result, {
    type: 'message_update',
    createdAt: '2026-12-01T00:00:04.010Z',
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'stale-drop' }
  })
  assert.equal(published.length, 8, 'buffered gen-7 delta flushed before dropping stale event')
  assert.equal(deltaOf(published[7]), 'buffered')
  assert.equal(clock.activeTimers().length, 0)
})

test('persistSessionEvent clears thinkingBlocks and thinkingBlockStartedAtMs immediately on normal, error, and throwing message_end', () => {
  // 1) Normal message_end
  let compactionNoticeChecks = 0
  const normalHarness = createPersistenceDeps({
    onCompactionNoticeCheck: () => {
      compactionNoticeChecks += 1
    }
  })
  const normalRun = createPersistenceRun()

  persistSessionEvent(
    normalRun,
    {
      type: 'message_update',
      createdAt: '2026-12-01T00:00:01.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Step 1 ' }
    } as PhiAgentEvent,
    normalHarness.deps
  )
  persistSessionEvent(
    normalRun,
    {
      type: 'message_update',
      createdAt: '2026-12-01T00:00:01.500Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Step 2' }
    } as PhiAgentEvent,
    normalHarness.deps
  )
  persistSessionEvent(
    normalRun,
    {
      type: 'message_update',
      createdAt: '2026-12-01T00:00:02.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Answer' }
    } as PhiAgentEvent,
    normalHarness.deps
  )
  assert.equal(
    compactionNoticeChecks,
    0,
    'message_update fast path skips compaction notice check per token'
  )
  assert.equal(normalRun.thinkingBlocks.get(0), 'Step 1 Step 2')
  assert.equal(normalRun.thinkingBlockStartedAtMs.size, 1)

  persistSessionEvent(
    normalRun,
    {
      type: 'message_end',
      createdAt: '2026-12-01T00:00:03.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Step 1 Step 2' },
          { type: 'text', text: 'Answer' }
        ]
      }
    } as PhiAgentEvent,
    normalHarness.deps
  )
  assert.equal(normalRun.thinkingBlocks.size, 0)
  assert.equal(normalRun.thinkingBlockStartedAtMs.size, 0)
  assert.deepEqual(
    normalHarness.appended.map((entry) => entry.event.type),
    ['assistant_thinking_completed', 'assistant_message_finalized']
  )

  // 2) Error message_end
  const errorHarness = createPersistenceDeps()
  const errorRun = createPersistenceRun()
  persistSessionEvent(
    errorRun,
    {
      type: 'message_update',
      createdAt: '2026-12-01T00:00:10.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Checking...' }
    } as PhiAgentEvent,
    errorHarness.deps
  )
  assert.equal(errorRun.thinkingBlocks.size, 1)
  assert.equal(errorRun.thinkingBlockStartedAtMs.size, 1)

  persistSessionEvent(
    errorRun,
    {
      type: 'message_end',
      createdAt: '2026-12-01T00:00:12.000Z',
      message: {
        role: 'assistant',
        stopReason: 'error',
        errorMessage: 'upstream timeout',
        content: [{ type: 'text', text: 'Partial answer' }]
      }
    } as PhiAgentEvent,
    errorHarness.deps
  )
  assert.equal(errorRun.thinkingBlocks.size, 0)
  assert.equal(errorRun.thinkingBlockStartedAtMs.size, 0)
  assert.equal(errorRun.recordedFailureMessage, 'upstream timeout')
  assert.deepEqual(
    errorHarness.appended.map((entry) => entry.event.type),
    ['assistant_thinking_completed', 'assistant_message_finalized']
  )
  assert.equal(errorHarness.appended[0].event.durationMs, 2000)

  // 3) Defensive cleanup when storage throws mid-message_end
  const throwingHarness = createPersistenceDeps({
    onAppend: () => {
      throw new Error('disk full')
    }
  })
  const throwingRun = createPersistenceRun()
  persistSessionEvent(
    throwingRun,
    {
      type: 'message_update',
      createdAt: '2026-12-01T00:00:20.000Z',
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Large thought' }
    } as PhiAgentEvent,
    throwingHarness.deps
  )
  assert.throws(
    () =>
      persistSessionEvent(
        throwingRun,
        {
          type: 'message_end',
          createdAt: '2026-12-01T00:00:21.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 'Large thought' }]
          }
        } as PhiAgentEvent,
        throwingHarness.deps
      ),
    /disk full/
  )
  assert.equal(throwingRun.thinkingBlocks.size, 0)
  assert.equal(throwingRun.thinkingBlockStartedAtMs.size, 0)
})
