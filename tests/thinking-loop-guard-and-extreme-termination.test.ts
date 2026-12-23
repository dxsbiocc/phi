import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  PHI_THINKING_LOOP_INTERRUPTED_FIELD,
  ThinkingLoopDetector,
  buildCompactedThinkingOnLoop,
  extractThinkingLoopExcerpt,
  getThinkingLoopInterruption,
  isThinkingLoopInterruptedMessage,
  recordThinkingLoopInterruption
} from '../src/main/agent/engine/phi-extension/lib/thinking-loop-guard'
import { projectNativeWireBody } from '../src/main/agent/engine/phi-extension/lib/rpc-native-wire'
import {
  MAX_THINKING_LOOP_CONSECUTIVE_CONTINUATIONS,
  inspectPrematureStop
} from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'
import { persistSessionEvent } from '../src/main/agent/session/session-event-persistence'
import type {
  SessionEventPersistenceDeps,
  SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import {
  listSavedCustomProviderConfigs,
  resolveCustomModelSampling,
  saveCustomProviderConfig
} from '../src/main/agent/custom-providers'
import {
  mergeCustomModelSamplingOptions,
  normalizeCustomModelSampling
} from '../src/shared/customProviderTypes'
import { chatItemFromPhiTimelineEvent } from '../src/renderer/src/features/chat/lib/chatTimelineNotices'
import { findEquivalentErrorMessageIndex } from '../src/renderer/src/lib/chatErrorDeduplication'

test('ThinkingLoopDetector does not trigger on diverse non-repetitive thinking', () => {
  const detector = new ThinkingLoopDetector({
    minCharsForRepetitionCheck: 1_000,
    checkIntervalChars: 200,
    windowChars: 2_000,
    maxPureThinkingChars: 50_000
  })
  for (let i = 0; i < 60; i += 1) {
    const sentence = `Step ${i}: analyzing transcript ENST00000${100000 + i} at genomic coordinate ${i * 137} with unique allele observation ${i * 17}.\n`
    assert.equal(detector.feed(sentence), undefined)
  }
})

test('ThinkingLoopDetector detects repetitive thinking loops via segment repeats', () => {
  const detector = new ThinkingLoopDetector({
    minCharsForRepetitionCheck: 800,
    checkIntervalChars: 200,
    windowChars: 2_000,
    minSegmentsInWindow: 8,
    maxSegmentRepeats: 4,
    minTailBytesForCompressionCheck: 50_000
  })
  const repeated =
    'Actually — hold on, I realize I have been going in circles and should reconsider the N-prefixed CDS.\n'
  let detected = undefined
  for (let i = 0; i < 30; i += 1) {
    detected = detector.feed(repeated)
    if (detected) break
  }
  assert.ok(detected)
  assert.equal(detected.reason, 'repetitive_loop')
})

test('ThinkingLoopDetector detects unpunctuated/paraphrased loops via zlib compression ratio', () => {
  const detector = new ThinkingLoopDetector({
    minCharsForRepetitionCheck: 2_000,
    checkIntervalChars: 500,
    windowChars: 4_000,
    minTailBytesForCompressionCheck: 2_000,
    maxCompressionRatio: 0.2
  })
  // No sentence punctuation at all — segment splitter alone would miss this
  const unpunctuatedChunk =
    'wait maybe the cds has leading N bases so translate returns empty protein and maybe I should reconsider '
  let detected = undefined
  for (let i = 0; i < 60; i += 1) {
    detected = detector.feed(unpunctuatedChunk)
    if (detected) break
  }
  assert.ok(detected)
  assert.equal(detected.reason, 'repetitive_loop')
  assert.ok(typeof detected.compressionRatio === 'number' && detected.compressionRatio < 0.2)
})

test('ThinkingLoopDetector triggers hard cap on excessive pure thinking', () => {
  const detector = new ThinkingLoopDetector({
    minCharsForRepetitionCheck: 100_000,
    maxPureThinkingChars: 2_000
  })
  const result = detector.feed('a'.repeat(2_050))
  assert.equal(result?.reason, 'excessive_thinking')
  assert.equal(result?.totalChars, 2_050)
})

test('buildCompactedThinkingOnLoop compacts runaway thinking into a bounded head+tail excerpt', () => {
  const raw = `HEAD_INSIGHT ${'x'.repeat(5_000)} TAIL_CONCLUSION`
  const compacted = buildCompactedThinkingOnLoop(raw, {
    reason: 'repetitive_loop',
    totalChars: raw.length
  })
  assert.ok(compacted.includes('HEAD_INSIGHT'))
  assert.ok(compacted.includes('TAIL_CONCLUSION'))
  assert.ok(compacted.length < 2_500)
})

test('execution-harness injects thinking excerpt into next-turn additionalContext and guards non-empty text', () => {
  const first = inspectPrematureStop({
    text: '',
    stopReason: 'stop',
    hasToolCalls: false,
    hasNonTextOutput: false,
    thinkingLoopInterrupted: true,
    thinkingLoopExcerpt: 'HEAD_FINDING: 4 transcripts have N-prefixed CDS',
    toolCallsInRun: 3,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 0,
    totalContinuations: 0,
    signalAborted: false
  })
  assert.equal(first.continue, true)
  if (first.continue) {
    assert.equal(first.kind, 'thinking_loop')
    assert.ok(first.additionalContext.includes('HEAD_FINDING: 4 transcripts have N-prefixed CDS'))
  }

  // Must NOT interrupt when the turn already produced a text response
  const withText = inspectPrematureStop({
    text: 'Final answer delivered.',
    stopReason: 'stop',
    hasToolCalls: false,
    hasNonTextOutput: false,
    thinkingLoopInterrupted: true,
    thinkingLoopExcerpt: 'anything',
    toolCallsInRun: 3,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 0,
    totalContinuations: 0,
    signalAborted: false
  })
  assert.equal(withText.continue, false)

  const capped = inspectPrematureStop({
    text: '',
    stopReason: 'stop',
    hasToolCalls: false,
    hasNonTextOutput: false,
    thinkingLoopInterrupted: true,
    toolCallsInRun: 3,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: MAX_THINKING_LOOP_CONSECUTIVE_CONTINUATIONS,
    totalContinuations: MAX_THINKING_LOOP_CONSECUTIVE_CONTINUATIONS,
    signalAborted: false
  })
  assert.equal(capped.continue, false)
})

test('createExecutionHarnessExtension reads WeakMap interruption metadata and injects excerpt', () => {
  type HarnessHandler = (
    event: Record<string, unknown>,
    ctx?: Record<string, unknown>
  ) => { continue?: boolean; additionalContext?: string } | undefined
  const handlers = new Map<string, HarnessHandler>()
  const pi = {
    on: (name: string, fn: HarnessHandler): void => {
      handlers.set(name, fn)
    },
    getActiveTools: (): string[] => []
  }
  createExecutionHarnessExtension()(
    pi as unknown as Parameters<ReturnType<typeof createExecutionHarnessExtension>>[0]
  )
  const mainCtx = { agent: { kind: 'main' } }
  handlers.get('before_agent_start')?.({ prompt: 'Run analysis' }, mainCtx)

  const interruptedMessage = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'thinking', thinking: 'Initial finding about ENST00000413587' }]
  }
  recordThinkingLoopInterruption(interruptedMessage, {
    detection: { reason: 'repetitive_loop', totalChars: 34_000 },
    excerpt: 'Initial finding about ENST00000413587'
  })
  assert.ok(getThinkingLoopInterruption(interruptedMessage))

  const result = handlers.get('session_stop')?.(
    { last_assistant_message: interruptedMessage },
    mainCtx
  )
  assert.equal(result?.continue, true)
  assert.ok(result?.additionalContext?.includes('<phi_execution_harness>'))
  assert.ok(result?.additionalContext?.includes('Initial finding about ENST00000413587'))
})

function makeRun(): SessionEventPersistenceRun {
  return {
    phiSessionId: 'sess-1',
    runId: 'run-1',
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  }
}

function makeDeps(appended: Array<Record<string, unknown>>): SessionEventPersistenceDeps {
  return {
    storage: {
      appendSessionEvent: (_sessionId, event) => {
        const stored = { ...event, eventId: `ev-${appended.length + 1}` }
        appended.push(stored)
        return stored as unknown as ReturnType<
          SessionEventPersistenceDeps['storage']['appendSessionEvent']
        >
      },
      persistToolOutput:
        (() => ({})) as unknown as SessionEventPersistenceDeps['storage']['persistToolOutput']
    },
    shared: {
      createdAtFromSummary: () => ({ createdAt: '2026-12-23T05:38:10.812Z' }),
      persistSdkCompactionNotice: (_sessionId, runId, summary) => ({
        source: 'phi',
        type: 'context_maintenance_notice',
        runId,
        noticeLevel:
          summary.level === 'error' ? 'error' : summary.level === 'warning' ? 'warning' : 'info',
        noticeText: String(summary.message ?? '')
      }),
      persistSdkShakeEvent: () => null,
      extractAssistantText: () => ''
    }
  }
}

test('compaction dead-end notice records recoverable failure and clears if a later turn succeeds', () => {
  const run = makeRun()
  const appended: Array<Record<string, unknown>> = []
  const deps = makeDeps(appended)

  const noticeEvent = persistSessionEvent(
    run,
    {
      type: 'notice',
      source: 'compaction',
      level: 'warning',
      message:
        'Compaction freed too little context to make progress — pausing automatic maintenance to avoid a compaction loop.'
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )

  assert.equal(noticeEvent.noticeLevel, 'warning')
  assert.ok(run.recordedFailureMessage?.includes('Compaction freed too little context'))
  assert.equal(run.recoverableTerminationFailure, true)

  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Recovered answer.' }]
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.equal(run.recordedFailureMessage, undefined)
  assert.equal(run.recoverableTerminationFailure, false)
})

test('unrecovered thinking-loop stop via WeakMap records recoverable failure and clears after recovery turn', () => {
  const run = makeRun()
  const deps = makeDeps([])

  const interruptedMessage = {
    role: 'assistant',
    api: 'openai-completions',
    stopReason: 'stop',
    content: [{ type: 'thinking', thinking: 'Loop excerpt' }]
  }
  recordThinkingLoopInterruption(interruptedMessage, {
    detection: { reason: 'repetitive_loop', totalChars: 36_000 },
    excerpt: 'Loop excerpt'
  })

  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: interruptedMessage
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.ok(run.recordedFailureMessage)
  assert.equal(run.recoverableTerminationFailure, true)

  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'ls' } }]
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.equal(run.recordedFailureMessage, undefined)
  assert.equal(run.recoverableTerminationFailure, false)
})

test('chatTimelineNotices renders dead-end warnings and chatErrorDeduplication avoids duplicate run_failed card', () => {
  const rawNotice =
    'Compaction freed too little context to make progress — pausing automatic maintenance to avoid a compaction loop.'
  const warningItem = chatItemFromPhiTimelineEvent({
    type: 'context_maintenance_notice',
    runId: 'run-42',
    noticeLevel: 'warning',
    noticeText: rawNotice,
    eventId: 'ev-warn'
  })
  assert.ok(warningItem)
  assert.equal(warningItem.role, 'warning')
  assert.equal(warningItem.noticeKind, 'context_maintenance')

  const dupIdx = findEquivalentErrorMessageIndex([warningItem], rawNotice, { runId: 'run-42' })
  assert.equal(dupIdx, 0)

  const legacyInfoDeadEnd = chatItemFromPhiTimelineEvent({
    type: 'context_maintenance_notice',
    noticeLevel: 'info',
    noticeText: rawNotice,
    eventId: 'ev-legacy'
  })
  assert.ok(legacyInfoDeadEnd)
  assert.equal(legacyInfoDeadEnd.role, 'warning')
  assert.equal(legacyInfoDeadEnd.noticeKind, 'context_maintenance')

  const routineInfo = chatItemFromPhiTimelineEvent({
    type: 'context_maintenance_notice',
    noticeLevel: 'info',
    noticeText: 'Auto-shake reclaimed 1200 tokens.',
    eventId: 'ev-routine'
  })
  assert.equal(routineInfo, null)
})

test('per-model custom sampling parameters normalize, persist, and resolve per (provider, model)', () => {
  assert.deepEqual(
    normalizeCustomModelSampling({
      temperature: 0.6,
      topP: 0.95,
      presencePenalty: 0.8,
      repetitionPenalty: 1.05
    }),
    {
      temperature: 0.6,
      topP: 0.95,
      presencePenalty: 0.8,
      repetitionPenalty: 1.05
    }
  )
  // Out-of-range values are rejected
  assert.equal(
    normalizeCustomModelSampling({
      temperature: 5,
      topP: -1,
      presencePenalty: 9,
      repetitionPenalty: -0.5
    }),
    undefined
  )

  const tempDir = mkdtempSync(join(tmpdir(), 'phi-custom-sampling-'))
  try {
    saveCustomProviderConfig(
      {
        providerId: 'Qwen4',
        baseUrl: 'http://127.0.0.1:8080/v1',
        api: 'openai-completions',
        models: [
          {
            id: 'qwen4-35b-a3b-mlx-imprint',
            name: 'Qwen4-35B-A3B-MLX',
            reasoning: true,
            contextWindow: 262144,
            maxTokens: 32768,
            sampling: {
              temperature: 0.6,
              topP: 0.95,
              presencePenalty: 0.8,
              repetitionPenalty: 1.05
            }
          },
          {
            id: 'other-local-model',
            reasoning: false
          }
        ]
      },
      tempDir
    )

    assert.deepEqual(resolveCustomModelSampling('Qwen4', 'qwen4-35b-a3b-mlx-imprint', tempDir), {
      temperature: 0.6,
      topP: 0.95,
      presencePenalty: 0.8,
      repetitionPenalty: 1.05
    })
    assert.equal(resolveCustomModelSampling('Qwen4', 'other-local-model', tempDir), undefined)
    assert.equal(resolveCustomModelSampling('anthropic', 'claude-sonnet-4', tempDir), undefined)

    const listed = listSavedCustomProviderConfigs(tempDir)
    const savedQwen = listed.get('Qwen4')
    assert.ok(savedQwen)
    assert.deepEqual(savedQwen.models[0]?.sampling, {
      temperature: 0.6,
      topP: 0.95,
      presencePenalty: 0.8,
      repetitionPenalty: 1.05
    })
    assert.equal(savedQwen.models[1]?.sampling, undefined)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('thinking-loop interruption survives shallow clone and JSON RPC serialization, and is stripped on wire replay', () => {
  const original = {
    role: 'assistant' as const,
    api: 'openai-completions',
    provider: 'Qwen4',
    model: 'qwen4-35b-a3b-mlx-imprint',
    stopReason: 'stop',
    timestamp: Date.now(),
    content: [{ type: 'thinking', thinking: 'Compacted reasoning excerpt from loop' }],
    [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true as const
  }

  // 1. Shallow clone (as done by translateOmpEvent in local in-process sessions)
  const shallowCloned = { ...original }
  assert.equal(isThinkingLoopInterruptedMessage(shallowCloned), true)
  assert.equal(extractThinkingLoopExcerpt(shallowCloned), 'Compacted reasoning excerpt from loop')

  // 2. JSON round-trip (as done across remote SSH phi-kernel RPC stdio)
  const rpcDeserialized = JSON.parse(JSON.stringify(original))
  assert.equal(isThinkingLoopInterruptedMessage(rpcDeserialized), true)
  assert.equal(extractThinkingLoopExcerpt(rpcDeserialized), 'Compacted reasoning excerpt from loop')

  const run = makeRun()
  const deps = makeDeps([])
  persistSessionEvent(
    run,
    { type: 'message_end', message: rpcDeserialized } as unknown as Parameters<
      typeof persistSessionEvent
    >[1],
    deps
  )
  assert.ok(run.recordedFailureMessage)
  assert.equal(run.recoverableTerminationFailure, true)

  // 3. Wire projection strips the internal flag before sending history back to gateway/LLM
  const projected = JSON.parse(
    projectNativeWireBody(
      JSON.stringify({
        modelId: 'Qwen4/qwen4-35b-a3b-mlx-imprint',
        stream: true,
        context: {
          messages: [rpcDeserialized]
        }
      }),
      'Qwen4/qwen4-35b-a3b-mlx-imprint'
    )
  )
  assert.equal(
    Object.hasOwn(projected.context.messages[0], PHI_THINKING_LOOP_INTERRUPTED_FIELD),
    false
  )
})

test('mergeCustomModelSamplingOptions ignores explicit undefined keys and honors defined caller overrides', () => {
  const saved = {
    temperature: 0.6,
    topP: 0.95,
    presencePenalty: 0.8,
    repetitionPenalty: 1.05
  }
  const merged = mergeCustomModelSamplingOptions(saved, {
    temperature: undefined,
    topP: 0.9,
    presencePenalty: undefined,
    reasoning: 'high'
  })
  assert.deepEqual(merged, {
    temperature: 0.6,
    topP: 0.9,
    presencePenalty: 0.8,
    repetitionPenalty: 1.05,
    reasoning: 'high'
  })
})

test('provider-level defaultSampling applies to auto-discovered models and is overridden by per-model sampling', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'phi-provider-default-sampling-'))
  try {
    // Auto-discovered local provider (models: [])
    saveCustomProviderConfig(
      {
        providerId: 'llama.cpp',
        baseUrl: 'http://127.0.0.1:8080/v1',
        api: 'openai-completions',
        models: [],
        defaultSampling: {
          presencePenalty: 0.8,
          repetitionPenalty: 1.05
        }
      },
      tempDir
    )
    assert.deepEqual(resolveCustomModelSampling('llama.cpp', 'any-discovered-model', tempDir), {
      presencePenalty: 0.8,
      repetitionPenalty: 1.05
    })

    // Provider with both defaultSampling and a per-model override
    saveCustomProviderConfig(
      {
        providerId: 'Qwen4',
        baseUrl: 'http://127.0.0.1:8080/v1',
        api: 'openai-completions',
        defaultSampling: {
          temperature: 0.6,
          presencePenalty: 0.8,
          repetitionPenalty: 1.05
        },
        models: [
          {
            id: 'qwen4-35b-a3b-mlx-imprint',
            reasoning: true,
            sampling: {
              presencePenalty: 1.2
            }
          }
        ]
      },
      tempDir
    )
    assert.deepEqual(resolveCustomModelSampling('Qwen4', 'qwen4-35b-a3b-mlx-imprint', tempDir), {
      temperature: 0.6,
      presencePenalty: 1.2,
      repetitionPenalty: 1.05
    })
    const saved = listSavedCustomProviderConfigs(tempDir).get('Qwen4')
    assert.deepEqual(saved?.defaultSampling, {
      temperature: 0.6,
      presencePenalty: 0.8,
      repetitionPenalty: 1.05
    })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('ThinkingLoopDetector does not false-positive on structured Chinese/English enumeration under default compression threshold', () => {
  const zhDetector = new ThinkingLoopDetector()
  const zhStructured = Array.from(
    { length: 220 },
    (_, i) =>
      `第${i}步检查转录本 ENST00000${100000 + i} 位置 ${i * 37} 的变异坐标，确认外显子 ${i % 15} 边界与参考序列是否一致。\n`
  ).join('')
  assert.ok(zhStructured.length > 10_000)
  // Feed in realistic chunks up to >36k chars
  const zhLong = Array.from(
    { length: 700 },
    (_, i) =>
      `第${i}步检查转录本 ENST00000${100000 + i} 位置 ${i * 37} 基因 GENE_${i} 的变异坐标，确认外显子 ${i % 15} 边界。\n`
  ).join('')
  assert.equal(zhDetector.feed(zhLong), undefined)

  // Realistic 5-sentence degenerate cycle still triggers
  const loopDetector = new ThinkingLoopDetector()
  const cycle5 = [
    'Wait, let me double check whether the CDS starts at position 1 or position 0 in 1-based HGVS coordinates.',
    'Actually, if cds[0:3] is not ATG, then translate() might return empty or stop early on an internal stop codon.',
    'Let me re-read generate_peptides.py around line 185 to be 100% sure about how first_diff handles empty proteins.',
    'Hold on, if wt_prot and mut_prot are both empty strings, then first_diff returns -1 which flags them as identical.',
    'Wait, why would cds[0:3] be a stop codon? Could the transcript have an incomplete 5-prime CDS or phase offset?'
  ]
    .join('\n')
    .repeat(80)
  const detected = loopDetector.feed(cycle5)
  assert.ok(detected)
  assert.equal(detected.reason, 'repetitive_loop')
})

test('length/max_tokens truncation followed by compaction dead-end upgrades recordedFailureMessage for clean deduplication', () => {
  const appended: Array<Record<string, unknown>> = []
  const run = makeRun()
  const deps = makeDeps(appended)

  // Step 1: Turn hits max_tokens / length
  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        stopReason: 'max_tokens',
        content: [{ type: 'thinking', thinking: 'Truncated thinking...' }]
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.ok(run.recordedFailureMessage)
  assert.equal(run.recoverableTerminationFailure, true)

  // Step 2: SDK compaction immediately hits dead-end
  const deadEndMsg =
    'Compaction freed too little context to make progress — pausing automatic maintenance to avoid a compaction loop.'
  persistSessionEvent(
    run,
    {
      type: 'notice',
      source: 'compaction',
      level: 'warning',
      message: deadEndMsg
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.equal(run.recordedFailureMessage, deadEndMsg)
  assert.equal(run.recoverableTerminationFailure, true)

  // Step 3: UI deduplication matches the upgraded run_failed text against the rendered warning card
  const warningItem = chatItemFromPhiTimelineEvent({
    type: 'context_maintenance_notice',
    runId: 'run-1',
    noticeLevel: 'warning',
    noticeText: deadEndMsg,
    eventId: 'ev-dead-end'
  })
  assert.ok(warningItem)
  assert.equal(findEquivalentErrorMessageIndex([warningItem], deadEndMsg, { runId: 'run-1' }), 0)
})

test('non-recoverable provider error after a recoverable thinking-loop stop resets recoverableTerminationFailure', () => {
  const run = makeRun()
  const deps = makeDeps([])

  // Turn 1: recoverable thinking-loop stop
  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        stopReason: 'stop',
        content: [{ type: 'thinking', thinking: 'Loop excerpt' }],
        [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.equal(run.recoverableTerminationFailure, true)

  // Turn 2: real non-recoverable provider error
  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        stopReason: 'error',
        errorMessage: '500 Internal Server Error',
        content: []
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.equal(run.recordedFailureMessage, '500 Internal Server Error')
  assert.equal(run.recoverableTerminationFailure, false)

  // Turn 3: even if another stop arrives, the real provider error is preserved
  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done' }]
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.equal(run.recordedFailureMessage, '500 Internal Server Error')
})

test('normalizeCustomModelSampling rejects non-positive topP and repetitionPenalty (0) while keeping temperature: 0', () => {
  assert.equal(normalizeCustomModelSampling({ topP: 0 }), undefined)
  assert.equal(normalizeCustomModelSampling({ repetitionPenalty: 0 }), undefined)
  assert.deepEqual(
    normalizeCustomModelSampling({ temperature: 0, topP: 0.95, repetitionPenalty: 1.05 }),
    {
      temperature: 0,
      topP: 0.95,
      repetitionPenalty: 1.05
    }
  )
})
