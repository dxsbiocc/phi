import assert from 'node:assert/strict'
import test from 'node:test'

import { createCreatedSessionEvents } from '../src/main/session-runtime/created-session-events'

test('created-session events stop permanent provider failures, persist, then broadcast', async () => {
  const log: string[] = []
  const run = {
    phiSessionId: 'phi-1',
    runId: 'run-1',
    recordedFailureMessage: undefined as string | undefined,
    stoppingPermanentProviderError: false,
    thinkingBlocks: new Map<number, string>(),
    thinkingBlockStartedAtMs: new Map<number, number>(),
    compactionReasons: new Map<string, string>(),
    agentToolCallIds: new Set<string>(),
    sdkToolCallIds: new Set<string>(),
    browserSdkToolCallIds: new Set<string>(),
    persistedToolCallIds: new Set<string>(),
    pendingProviderToolCalls: new Map()
  }
  let listener: ((event: TestEvent) => void) | undefined
  const session = {
    sessionFile: '/runtime.jsonl',
    subscribe: (next: (event: TestEvent) => void) => {
      listener = next
      return () => undefined
    }
  }
  const events = createCreatedSessionEvents({
    state: {
      promptRuns: { activeRun: () => run },
      sessionKeys: { phiSessionIdFor: () => 'phi-1' }
    },
    persistence: {
      storage: {
        appendSessionEvent: (_sessionId, event) => {
          log.push('persist')
          return {
            ...event,
            eventId: 'event-1',
            sessionId: 'phi-1',
            createdAt: '2026-10-21T00:00:00.000Z'
          }
        },
        persistToolOutput: () => ({ outputPreview: '', outputBytes: 0, truncated: false }),
        toolOutputInlineLimit: 20_000
      },
      extractAssistantText: () => '',
      redactStructuredValue: (value) => value
    },
    runtime: {
      redactSensitiveText: (message) => `redacted:${message}`,
      abortSessionWithoutCancellingApprovals: async () => {
        log.push('abort')
      },
      phiOnlySessionPath: (sessionId) => `phi-session:${sessionId}`
    },
    events: {
      publish: (payload) => {
        log.push('broadcast')
        assert.equal(payload.sessionPath, 'phi-session:phi-1')
        assert.ok(Number.isFinite(Date.parse(String(payload.createdAt))))
      },
      logUnexpectedError: () => log.push('unexpected')
    }
  })
  const context = {
    sessionKey: 'session-key',
    generation: 7,
    snapshot: { path: undefined, cwd: '/work', permissionMode: 'auto' },
    lifecycle: { isCurrentGeneration: () => true }
  }

  events.subscribeToCreatedSession(context, { session })
  listener?.({
    type: 'auto_retry_start',
    errorMessage: 'provider is not available in your region'
  })
  await Promise.resolve()

  assert.deepEqual(log, ['abort', 'broadcast'])
  assert.equal(run.stoppingPermanentProviderError, true)
  assert.equal(run.recordedFailureMessage, 'redacted:provider is not available in your region')
  assert.deepEqual(
    (run as { recordedFailureProviderError?: unknown }).recordedFailureProviderError,
    { kind: 'configuration' }
  )

  log.length = 0
  listener?.({ type: 'notice', source: 'compaction', message: 'context saved' })
  assert.deepEqual(log, ['persist', 'broadcast'])
})

test('created-session events redact compaction notices and stop country/territory region errors', async () => {
  const appended: Array<Record<string, unknown>> = []
  let aborted = 0
  const run = {
    phiSessionId: 'phi-region',
    runId: 'run-region',
    recordedFailureMessage: undefined as string | undefined,
    recordedFailureProviderError: undefined as Record<string, unknown> | undefined,
    stoppingPermanentProviderError: false,
    thinkingBlocks: new Map<number, string>(),
    thinkingBlockStartedAtMs: new Map<number, number>(),
    compactionReasons: new Map<string, string>(),
    agentToolCallIds: new Set<string>(),
    sdkToolCallIds: new Set<string>(),
    browserSdkToolCallIds: new Set<string>(),
    persistedToolCallIds: new Set<string>(),
    pendingProviderToolCalls: new Map()
  }
  let listener: ((event: TestEvent) => void) | undefined
  const session = {
    subscribe: (next: (event: TestEvent) => void) => {
      listener = next
      return () => undefined
    }
  }
  const events = createCreatedSessionEvents({
    state: {
      promptRuns: { activeRun: () => run },
      sessionKeys: { phiSessionIdFor: () => 'phi-region' }
    },
    persistence: {
      storage: {
        appendSessionEvent: (_sessionId, event) => {
          appended.push(event)
          return {
            ...event,
            eventId: `ev-${appended.length}`,
            sessionId: 'phi-region',
            createdAt: '2026-12-22T00:00:00.000Z'
          }
        },
        persistToolOutput: () => ({ outputPreview: '', outputBytes: 0, truncated: false }),
        toolOutputInlineLimit: 20_000
      },
      extractAssistantText: () => '',
      redactStructuredValue: (value) => value
    },
    runtime: {
      redactSensitiveText: (message) => message.replace(/sk-secret-key-123456/g, '[redacted]'),
      abortSessionWithoutCancellingApprovals: async () => {
        aborted += 1
      },
      phiOnlySessionPath: (sessionId) => `phi-session:${sessionId}`
    },
    events: {
      publish: () => undefined,
      logUnexpectedError: () => undefined
    }
  })
  events.subscribeToCreatedSession(
    {
      sessionKey: 'k',
      generation: 1,
      snapshot: { path: undefined, cwd: '/work', permissionMode: 'auto' },
      lifecycle: { isCurrentGeneration: () => true }
    },
    { session }
  )

  listener?.({
    type: 'notice',
    source: 'compaction',
    level: 'error',
    message: 'compaction failed with sk-secret-key-123456'
  })
  assert.equal(appended[0]?.noticeText, 'compaction failed with [redacted]')

  listener?.({
    type: 'auto_retry_start',
    errorMessage: 'Model is unavailable in your country'
  })
  await Promise.resolve()
  assert.equal(aborted, 1)
  assert.equal(run.stoppingPermanentProviderError, true)
  assert.deepEqual(run.recordedFailureProviderError, { kind: 'configuration' })
})

test('created-session events ignore stale generations before persistence or broadcast', () => {
  let listener: ((event: TestEvent) => void) | undefined
  const events = createCreatedSessionEvents({
    state: {
      promptRuns: { activeRun: () => undefined },
      sessionKeys: { phiSessionIdFor: () => undefined }
    },
    persistence: {
      storage: {
        appendSessionEvent: () => {
          throw new Error('must not persist')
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
      phiOnlySessionPath: String
    },
    events: {
      publish: () => {
        throw new Error('must not broadcast')
      },
      logUnexpectedError: () => undefined
    }
  })
  const context = {
    sessionKey: 'session-key',
    generation: 7,
    snapshot: { path: undefined, cwd: '/work', permissionMode: 'auto' },
    lifecycle: { isCurrentGeneration: () => false }
  }
  const session = {
    subscribe: (next: (event: TestEvent) => void) => {
      listener = next
      return () => undefined
    }
  }

  events.subscribeToCreatedSession(context, { session })
  listener?.({ type: 'message_update' })
})

test('created-session events coalesce follow-up context usage captures and skip stale generations', async () => {
  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  let listener: ((event: TestEvent) => void) | undefined
  let currentGeneration = true
  let resolveFirst!: (value: { tokens: number; contextWindow: number; percent: number }) => void
  let callCount = 0
  const persisted: Array<{ sessionId: string; tokens: number }> = []
  const session = {
    subscribe: (next: (event: TestEvent) => void) => {
      listener = next
      return () => undefined
    },
    getContextUsage: async () => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<{ tokens: number; contextWindow: number; percent: number }>(
          (resolve) => {
            resolveFirst = resolve
          }
        )
      }
      return { tokens: 12_000, contextWindow: 256_000, percent: 4.7 }
    }
  }
  const events = createCreatedSessionEvents({
    state: {
      promptRuns: { activeRun: () => undefined },
      sessionKeys: { phiSessionIdFor: () => 'phi-1' }
    },
    persistence: {
      storage: {
        appendSessionEvent: (_sessionId, event) => ({
          ...event,
          eventId: 'e1',
          sessionId: 'phi-1',
          createdAt: '2026-12-07T00:00:00.000Z'
        }),
        persistToolOutput: () => ({ outputPreview: '', outputBytes: 0, truncated: false }),
        toolOutputInlineLimit: 20_000
      },
      extractAssistantText: () => '',
      redactStructuredValue: (value) => value,
      persistContextUsage: (sessionId, usage) => {
        persisted.push({ sessionId, tokens: usage.tokens })
      }
    },
    runtime: {
      redactSensitiveText: String,
      abortSessionWithoutCancellingApprovals: async () => undefined,
      phiOnlySessionPath: (sessionId) => `phi-session:${sessionId}`
    },
    events: {
      publish: () => undefined,
      logUnexpectedError: () => undefined
    }
  })
  const context = {
    sessionKey: 'session-key',
    generation: 3,
    snapshot: { path: undefined, cwd: '/work', permissionMode: 'auto' },
    lifecycle: { isCurrentGeneration: () => currentGeneration }
  }

  events.subscribeToCreatedSession(context, { session })
  listener?.({ type: 'turn_end' })
  listener?.({ type: 'auto_compaction_end', action: 'compaction', skipped: false })
  resolveFirst({ tokens: 180_000, contextWindow: 256_000, percent: 70.3 })
  await flush()
  await flush()

  assert.equal(callCount, 2)
  assert.deepEqual(persisted, [
    { sessionId: 'phi-1', tokens: 180_000 },
    { sessionId: 'phi-1', tokens: 12_000 }
  ])

  // If the generation becomes stale before the async query settles, never persist it.
  persisted.length = 0
  callCount = 0
  listener?.({ type: 'turn_end' })
  currentGeneration = false
  resolveFirst({ tokens: 99_000, contextWindow: 256_000, percent: 38.7 })
  await flush()
  await flush()
  assert.deepEqual(persisted, [])
})

interface TestEvent {
  type: string
  errorMessage?: string
  [key: string]: unknown
}
