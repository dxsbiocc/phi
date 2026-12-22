import assert from 'node:assert/strict'
import test from 'node:test'

import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import {
  createAgentEventReducerState,
  reduceAgentEventState
} from '../src/renderer/src/lib/agentEventReducer'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'
import type { AgentEventSummary, ChatItem, ChatMessage } from '../src/renderer/src/types'

function assistantError(
  errorMessage: string,
  timestamp: number
): NonNullable<AgentEventSummary['message']> {
  return { role: 'assistant', stopReason: 'error', errorMessage, timestamp }
}

function errorMessages(items: readonly ChatItem[]): ChatMessage[] {
  return items.filter((item): item is ChatMessage => item.role === 'error')
}

function recoveredRetryErrors(count: number): NonNullable<AgentEventSummary['retryErrors']> {
  return Array.from({ length: count }, () => ({
    retryRecovery: {
      kind: 'auto-retry' as const,
      status: 'recovered' as const,
      attempt: 2,
      recoveredAt: '2026-09-07T00:00:20.000Z',
      recovery: 'plain' as const,
      note: 'Retried automatically'
    }
  }))
}

test('one successful saga clears every assistant error it recovered', () => {
  let state = reduceAgentEventState(createAgentEventReducerState(), {
    type: 'approval_denied',
    eventId: 'approval-denied',
    approvalId: 'approval-1',
    runId: 'run-1',
    toolName: 'bash',
    summary: 'rm -rf build'
  })
  state = reduceAgentEventState(state, {
    type: 'message_end',
    runId: 'run-1',
    message: assistantError('503 upstream busy', 100)
  })
  state = reduceAgentEventState(state, {
    type: 'message_end',
    runId: 'run-1',
    message: assistantError('stream ended unexpectedly', 200)
  })
  state = reduceAgentEventState(state, {
    type: 'auto_retry_end',
    runId: 'run-1',
    success: true,
    attempt: 2,
    retryErrors: recoveredRetryErrors(2)
  })

  const errors = errorMessages(state.messages)
  assert.equal(errors.length, 1)
  assert.equal(errors[0]?.approval?.status, 'denied')
})

test('a success event without retryErrors clears all recovered assistant errors in the run', () => {
  let state = createAgentEventReducerState([
    { id: 'error-other-run', role: 'error', runId: 'run-0', content: 'older failure' }
  ])
  state = reduceAgentEventState(state, {
    type: 'approval_denied',
    eventId: 'approval-denied',
    approvalId: 'approval-1',
    runId: 'run-1',
    toolName: 'bash',
    summary: 'rm -rf build'
  })
  state = reduceAgentEventState(state, {
    type: 'context_compaction_failed',
    eventId: 'compaction-failed',
    runId: 'run-1',
    action: 'compact',
    errorMessage: 'compaction broke'
  })
  state = reduceAgentEventState(state, {
    type: 'message_end',
    runId: 'run-1',
    message: assistantError('503 upstream busy', 100)
  })
  state = reduceAgentEventState(state, {
    type: 'message_end',
    runId: 'run-1',
    message: assistantError('stream ended unexpectedly', 200)
  })
  state = reduceAgentEventState(state, {
    type: 'auto_retry_end',
    runId: 'run-1',
    success: true,
    attempt: 2
  })

  const errors = errorMessages(state.messages)
  assert.equal(errors.length, 3)
  assert.equal(
    errors.some((item) => item.content === 'older failure'),
    true
  )
  assert.equal(
    errors.some((item) => item.contextCompaction !== undefined),
    true
  )
  assert.equal(
    errors.some((item) => item.approval?.status === 'denied'),
    true
  )
  assert.equal(
    errors.some((item) => item.content === '503 upstream busy'),
    false
  )
  assert.equal(
    errors.some((item) => item.content === 'stream ended unexpectedly'),
    false
  )
})

test('a known non-matching timestamp never falls back to matching text', () => {
  let state = reduceAgentEventState(createAgentEventReducerState(), {
    type: 'message_end',
    runId: 'run-1',
    message: assistantError('same provider text', 200)
  })
  state = reduceAgentEventState(state, {
    type: 'message_end',
    runId: 'run-1',
    message: {
      ...assistantError('same provider text', 100),
      retryRecovery: {
        kind: 'auto-retry',
        status: 'recovered',
        attempt: 1,
        recoveredAt: '2026-09-07T00:00:20.000Z',
        recovery: 'plain',
        note: 'Retried automatically'
      }
    }
  })

  assert.deepEqual(
    errorMessages(state.messages).map((item) => item.content),
    ['same provider text']
  )
})

test('a legacy error without a timestamp is still removed by its unique text', () => {
  let state = reduceAgentEventState(createAgentEventReducerState(), {
    type: 'message_end',
    runId: 'run-1',
    message: {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: 'legacy provider error'
    }
  })
  state = reduceAgentEventState(state, {
    type: 'message_end',
    runId: 'run-1',
    message: {
      ...assistantError('legacy provider error', 100),
      retryRecovery: {
        kind: 'auto-retry',
        status: 'recovered',
        attempt: 1,
        recoveredAt: '2026-09-07T00:00:20.000Z',
        recovery: 'plain',
        note: 'Retried automatically'
      }
    }
  })

  assert.deepEqual(state.messages, [])
})

test('error deduplication enriches existing error item with more specific providerError in reducer and restore', () => {
  const providerError = {
    kind: 'billing' as const,
    provider: 'deepseek',
    model: 'deepseek-chat',
    httpStatus: 402
  }

  let state = createAgentEventReducerState()
  state = reduceAgentEventState(state, {
    type: 'message_end',
    runId: 'run-dedup',
    message: assistantError('Model request failed', 100)
  })
  assert.equal(errorMessages(state.messages).length, 1)
  assert.equal(errorMessages(state.messages)[0]?.providerError, undefined)

  state = reduceAgentEventState(state, {
    type: 'run_failed',
    eventId: 'evt-failed',
    runId: 'run-dedup',
    errorMessage: 'Model request failed',
    providerError
  })
  const reducedErrors = errorMessages(state.messages)
  assert.equal(reducedErrors.length, 1)
  assert.deepEqual(reducedErrors[0]?.providerError, providerError)

  const restored = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'evt-1',
      runId: 'run-restore',
      errorMessage: 'Model request failed'
    },
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'evt-2',
      runId: 'run-restore',
      errorMessage: 'Model request failed',
      providerError
    }
  ])
  const restoredErrors = errorMessages(restored)
  assert.equal(restoredErrors.length, 1)
  assert.deepEqual(restoredErrors[0]?.providerError, providerError)
})

test('error deduplication upgrade preserves live localization getter on content', () => {
  setUiLanguage('zh-CN')
  try {
    const providerError = {
      kind: 'billing' as const,
      provider: 'deepseek',
      httpStatus: 402
    }
    const restored = chatItemsFromSessionMessages([
      {
        source: 'phi',
        type: 'run_failed',
        eventId: 'evt-empty-1',
        runId: 'run-i18n',
        errorMessage: ''
      },
      {
        source: 'phi',
        type: 'run_failed',
        eventId: 'evt-empty-2',
        runId: 'run-i18n',
        errorMessage: '',
        providerError
      }
    ])
    const errors = errorMessages(restored)
    assert.equal(errors.length, 1)
    assert.deepEqual(errors[0]?.providerError, providerError)
    const zhContent = errors[0]?.content
    setUiLanguage('en')
    const enContent = errors[0]?.content
    assert.notEqual(zhContent, enContent)
  } finally {
    setUiLanguage('en')
  }
})

test('error deduplication merges partial providerError fields without dropping existing metadata', () => {
  const restored = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'evt-merge-1',
      runId: 'run-merge',
      errorMessage: 'Model request failed',
      providerError: {
        kind: 'billing',
        provider: 'deepseek',
        model: 'deepseek-chat'
      }
    },
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'evt-merge-2',
      runId: 'run-merge',
      errorMessage: 'Model request failed',
      providerError: {
        kind: 'billing',
        httpStatus: 402
      }
    }
  ])
  const errors = errorMessages(restored)
  assert.equal(errors.length, 1)
  assert.deepEqual(errors[0]?.providerError, {
    kind: 'billing',
    provider: 'deepseek',
    model: 'deepseek-chat',
    httpStatus: 402
  })

  const upgradedFromUnknown = chatItemsFromSessionMessages([
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'evt-upg-1',
      runId: 'run-upg',
      errorMessage: 'Model request failed',
      providerError: {
        kind: 'unknown',
        provider: 'deepseek',
        model: 'deepseek-chat'
      }
    },
    {
      source: 'phi',
      type: 'run_failed',
      eventId: 'evt-upg-2',
      runId: 'run-upg',
      errorMessage: 'Model request failed',
      providerError: {
        kind: 'billing'
      }
    }
  ])
  const upgradedErrors = errorMessages(upgradedFromUnknown)
  assert.equal(upgradedErrors.length, 1)
  assert.deepEqual(upgradedErrors[0]?.providerError, {
    kind: 'billing',
    provider: 'deepseek',
    model: 'deepseek-chat'
  })
})

test('error deduplication does not drop dedicated noticeKind or olderKernelBusy run_failed cards', () => {
  let state = createAgentEventReducerState()
  state = reduceAgentEventState(state, {
    type: 'message_end',
    runId: 'run-policy',
    message: {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: 'Blocked by tool policy'
    }
  })
  state = reduceAgentEventState(state, {
    type: 'run_failed',
    eventId: 'evt-policy-denied',
    runId: 'run-policy',
    errorCode: 'TOOL_POLICY_DENIED',
    errorMessage: 'Blocked by tool policy'
  })
  const errors = errorMessages(state.messages)
  assert.equal(
    errors.some((item) => item.noticeKind === 'tool_policy_denied'),
    true
  )
})
