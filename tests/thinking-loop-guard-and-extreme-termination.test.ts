import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { serialize } from 'node:v8'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import {
  DEFAULT_THINKING_LOOP_OPTIONS,
  MAX_ADAPTIVE_PURE_THINKING_CHARS,
  MIN_ADAPTIVE_PURE_THINKING_CHARS,
  PHI_THINKING_LOOP_INTERRUPTED_FIELD,
  PHI_THINKING_RECOVERY_CLAMP_FIELD,
  PHI_THINKING_RECOVERY_CLAMP_TAG,
  RECOVERY_CLAMP_THINKING_LOOP_OPTIONS,
  ThinkingLoopDetector,
  buildCompactedThinkingOnLoop,
  coerceRecoveryReasoningForModel,
  compactMessageThinkingOnLoop,
  contextHasThinkingRecoveryClampMarker,
  downgradeReasoningForRecovery,
  extractRawThinkingExcerpt,
  extractThinkingLoopExcerpt,
  getThinkingLoopInterruption,
  getThinkingRecoveryMeta,
  isThinkingLoopInterruptedMessage,
  isThinkingRecoveryClampApplied,
  recordThinkingLoopInterruption,
  recordThinkingRecoveryMeta,
  resolveAdaptivePureThinkingChars,
  stripSyntheticRedactedThinkingFromMessages
} from '../src/main/agent/engine/phi-extension/lib/thinking-loop-guard'
import { toJsonSafe } from '../src/main/agent/engine/in-process/common'
import {
  StreamingMessageAccumulator,
  StreamingWireEncoder
} from '../src/shared/kernel-protocol/streaming-delta'
import {
  resolveStreamingMarkdownBlocks,
  splitMarkdownStreamingBlocks
} from '../src/renderer/src/lib/markdownStreamingBlocks'
import {
  EMPTY_MARKDOWN_PATH_REFERENCES,
  resolveMarkdownPathReferences
} from '../src/renderer/src/lib/markdownBlockPathCache'
import { splitStructuredJsonSegments } from '../src/renderer/src/lib/structuredJson'
import { stripSuggestedNextActionFromText } from '../src/renderer/src/lib/suggestedNextAction'
import { projectNativeWireBody } from '../src/main/agent/engine/phi-extension/lib/rpc-native-wire'
import { validateGatewayPayload } from '../src/main/agent/engine/in-process/model-gateway-request'
import {
  MAX_THINKING_LOOP_CONSECUTIVE_CONTINUATIONS,
  classifyBeforeAgentStartPrompt,
  inspectPrematureStop
} from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import { createExecutionHarnessExtension } from '../src/main/agent/engine/phi-extension/extensions/execution-harness'
import { persistSessionEvent } from '../src/main/agent/session/session-event-persistence'
import type {
  SessionEventPersistenceDeps,
  SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import { StreamingEventCoalescer } from '../src/main/session-runtime/streaming-event-coalescer'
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
import { reconcileAssistantMessageContent } from '../src/renderer/src/features/chat/lib/assistantMessageReconciliation'
import { findEquivalentErrorMessageIndex } from '../src/renderer/src/lib/chatErrorDeduplication'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch
} from '../src/renderer/src/lib/agentEventReducer'
import { splitPhiProtocolSegments } from '../src/renderer/src/lib/phiProtocolTags'
import {
  resolveStreamingThinkingSegments,
  splitStreamingThinkingChunks
} from '../src/renderer/src/components/chat/ThinkingBlock'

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

test('ThinkingLoopDetector enforces wall-clock pure-thinking duration cap without counting pre-first-token wait', () => {
  let clock = 1_000
  const detector = new ThinkingLoopDetector({
    maxPureThinkingMs: 120_000,
    maxPureThinkingChars: 500_000,
    minCharsForRepetitionCheck: 500_000,
    now: () => clock
  })

  // Waiting 5 minutes before first thinking token (TTFT / queue) must not trigger
  clock += 300_000
  assert.equal(detector.feed('First thinking token.'), undefined)

  // 119s of pure thinking still allowed
  clock += 119_000
  assert.equal(detector.feed(' Still thinking.'), undefined)

  // Crossing 120s triggers excessive_thinking_duration
  clock += 1_500
  const hit = detector.feed(' Still deliberating between Option A and Option B.')
  assert.ok(hit)
  assert.equal(hit.reason, 'excessive_thinking_duration')
  assert.ok((hit.elapsedMs ?? 0) >= 120_000)

  const compacted = buildCompactedThinkingOnLoop(detector.text, hit)
  assert.match(compacted, /excessive thinking duration \(121s\)/)
})

test('inspectPrematureStop enforces 1 -> 2 -> stop escalation for pure-thinking length/loop and preserves output truncation', () => {
  // 1st pure-thinking max_tokens: soft convergence steer (no clamp tag)
  const first = inspectPrematureStop({
    text: '',
    stopReason: 'length',
    hasToolCalls: false,
    hasNonTextOutput: false,
    thinkingLoopExcerpt: 'Debating Option A vs Option B for omicwas',
    toolCallsInRun: 2,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 0,
    totalContinuations: 0,
    signalAborted: false
  })
  assert.equal(first.continue, true)
  if (first.continue) {
    assert.equal(first.kind, 'thinking_loop')
    assert.ok(!first.additionalContext.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
    assert.ok(first.additionalContext.includes('Debating Option A vs Option B for omicwas'))
    assert.match(first.additionalContext, /exhausted the model output length limit/i)
  }

  // 2nd consecutive pure-thinking failure: escalated one-shot recovery clamp
  const second = inspectPrematureStop({
    text: '',
    stopReason: 'length',
    hasToolCalls: false,
    hasNonTextOutput: false,
    thinkingLoopExcerpt: 'Still debating Option A vs Option B',
    toolCallsInRun: 2,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 1,
    totalContinuations: 1,
    signalAborted: false
  })
  assert.equal(second.continue, true)
  if (second.continue) {
    assert.equal(second.kind, 'thinking_loop')
    assert.ok(second.additionalContext.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
    assert.match(second.additionalContext, /one-shot thinking clamp/i)
  }

  // 3rd consecutive pure-thinking failure: hard circuit-breaker stop
  const third = inspectPrematureStop({
    text: '',
    stopReason: 'length',
    hasToolCalls: false,
    hasNonTextOutput: false,
    toolCallsInRun: 2,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 2,
    totalContinuations: 2,
    signalAborted: false
  })
  assert.equal(third.continue, false)

  // Strict eval / no-downgrade mode: 1 soft retry, then stop on 2nd failure (zero clamp/downgrade)
  const strictFirst = inspectPrematureStop({
    text: '',
    stopReason: 'length',
    hasToolCalls: false,
    hasNonTextOutput: false,
    allowRecoveryDowngrade: false,
    toolCallsInRun: 2,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 0,
    totalContinuations: 0,
    signalAborted: false
  })
  assert.equal(strictFirst.continue, true)
  if (strictFirst.continue) {
    assert.ok(!strictFirst.additionalContext.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
  }
  const strictSecond = inspectPrematureStop({
    text: '',
    stopReason: 'length',
    hasToolCalls: false,
    hasNonTextOutput: false,
    allowRecoveryDowngrade: false,
    toolCallsInRun: 2,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 1,
    totalContinuations: 1,
    signalAborted: false
  })
  assert.equal(strictSecond.continue, false)

  // Normal output truncation (with visible text) stays truncated_turn
  const normalTruncated = inspectPrematureStop({
    text: 'Partial answer so far...',
    stopReason: 'length',
    hasToolCalls: false,
    hasNonTextOutput: false,
    toolCallsInRun: 2,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 0,
    totalContinuations: 0,
    signalAborted: false
  })
  assert.equal(normalTruncated.continue, true)
  if (normalTruncated.continue) {
    assert.equal(normalTruncated.kind, 'truncated_turn')
    assert.ok(!normalTruncated.additionalContext.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
  }
})

const BUN_CHILD_TEST_ENV = 'PHI_THINKING_LOOP_BUN_TEST'
const bunRuntime = 'Bun' in globalThis
const selectedBunTest = bunRuntime ? process.env[BUN_CHILD_TEST_ENV] : undefined

function bunTest(name: string, body: () => void | Promise<void>): void {
  if (bunRuntime) {
    if (!selectedBunTest || selectedBunTest === name) test(name, body)
    return
  }
  const escapedPattern = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  test(name, () => {
    execFileSync(
      resolveBunExecutable(),
      [
        'test',
        '--timeout',
        '60000',
        fileURLToPath(import.meta.url),
        '--test-name-pattern',
        escapedPattern
      ],
      {
        cwd: resolve('.'),
        env: { ...process.env, [BUN_CHILD_TEST_ENV]: name },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  })
}

bunTest(
  'production-default configureSessionModelStreams + execution-harness applies strictly one-shot recovery downgrade and tight clamp',
  async () => {
    const { configureSessionModelStreams } =
      await import('../src/main/agent/engine/in-process/session-stream-setup')
    type SessionStreamFn = Parameters<
      typeof configureSessionModelStreams
    >[0]['session']['agent']['streamFn']

    const makeMockStream = (
      producer: (push: (event: Record<string, unknown>) => void) => void
    ): ReturnType<SessionStreamFn> => {
      const events: Array<Record<string, unknown>> = []
      let settledMessage: Record<string, unknown> | undefined
      producer((event) => {
        events.push(event)
        if (event.type === 'done' && event.message && typeof event.message === 'object') {
          settledMessage = event.message as Record<string, unknown>
        }
      })
      return {
        async *[Symbol.asyncIterator]() {
          for (const ev of events) {
            yield ev
          }
        },
        async result() {
          return settledMessage
        }
      } as unknown as ReturnType<SessionStreamFn>
    }

    const tempDir = mkdtempSync(join(tmpdir(), 'phi-thinking-recovery-e2e-'))
    try {
      const recordedReasoning: Array<unknown> = []
      let callIndex = 0
      const model = {
        id: 'Qwen4-35B-A3B-MLX',
        provider: 'local-mlx',
        api: 'openai-completions'
      } as Parameters<SessionStreamFn>[0]

      const makeMessage = (
        content: Array<Record<string, unknown>>,
        stopReason: string
      ): Record<string, unknown> => ({
        role: 'assistant',
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 100,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 200,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason,
        timestamp: Date.now()
      })

      const upstream: SessionStreamFn = (_m, _ctx, opts) => {
        recordedReasoning.push((opts as Record<string, unknown> | undefined)?.reasoning)
        const turn = ++callIndex
        if (turn === 1 || turn === 2) {
          return makeMockStream((push) => {
            const msg = makeMessage(
              [{ type: 'thinking', thinking: `Turn ${turn}: debating Option A vs Option B` }],
              'length'
            )
            push({ type: 'thinking_start', contentIndex: 0, partial: msg })
            push({
              type: 'thinking_delta',
              contentIndex: 0,
              delta: `Turn ${turn}: debating Option A vs Option B`,
              partial: msg
            })
            push({
              type: 'thinking_end',
              contentIndex: 0,
              content: `Turn ${turn}: debating Option A vs Option B`,
              partial: msg
            })
            push({ type: 'done', reason: 'length', message: msg })
          })
        }
        if (turn === 3) {
          return makeMockStream((push) => {
            const msg = makeMessage(
              [{ type: 'text', text: 'Proceeding with env_request.' }],
              'stop'
            )
            push({
              type: 'text_delta',
              contentIndex: 0,
              delta: 'Proceeding with env_request.',
              partial: msg
            })
            push({ type: 'done', reason: 'stop', message: msg })
          })
        }
        if (turn === 4) {
          return makeMockStream((push) => {
            const msg = makeMessage([{ type: 'text', text: 'Analysis done.' }], 'stop')
            push({ type: 'text_delta', contentIndex: 0, delta: 'Analysis done.', partial: msg })
            push({ type: 'done', reason: 'stop', message: msg })
          })
        }
        // Turn 5: simulate local MLX server ignoring reasoning='low' and streaming >20,000 chars of pure thinking under clamp
        return makeMockStream((push) => {
          const partial = makeMessage([{ type: 'thinking', thinking: '' }], 'stop')
          push({ type: 'thinking_start', contentIndex: 0, partial })
          let seed = 0x9e3779b9
          const nextHex = (): string => {
            seed = (Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) + 0xc2b2ae35) >>> 0
            return seed.toString(36).padStart(7, '0')
          }
          for (let i = 0; i < 260; i += 1) {
            push({
              type: 'thinking_delta',
              contentIndex: 0,
              delta: `T${i}:${nextHex()}-${nextHex()}-${nextHex()}-${nextHex()}-${nextHex()}-${nextHex()}-${nextHex()}-${nextHex()}-${nextHex()}-${nextHex()}\n`,
              partial
            })
          }
        })
      }

      const fakeSession = {
        agent: {
          streamFn: upstream,
          state: { model }
        }
      } as unknown as Parameters<typeof configureSessionModelStreams>[0]['session']

      // Wire through the real production entry with DEFAULT options
      configureSessionModelStreams({ session: fakeSession, agentDir: tempDir })
      const wrappedStreamFn = fakeSession.agent.streamFn

      // Wire real execution harness with DEFAULT options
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

      const runStream = async (
        messages: Array<{ role: string; content: unknown }>,
        callerOptions: Record<string, unknown>
      ): Promise<Record<string, unknown>> => {
        const stream = wrappedStreamFn(
          model,
          { messages } as Parameters<SessionStreamFn>[1],
          callerOptions as Parameters<SessionStreamFn>[2]
        )
        return (await stream.result()) as unknown as Record<string, unknown>
      }

      // Turn 1: initial user prompt at reasoning='high' -> hits pure-thinking length
      handlers.get('before_agent_start')?.({ prompt: 'Run cis-mQTL with omicwas' }, mainCtx)
      const opts1 = { reasoning: 'high' }
      const msg1 = await runStream([{ role: 'user', content: 'Run cis-mQTL with omicwas' }], opts1)
      assert.equal(recordedReasoning[0], 'high')
      const stop1 = handlers.get('session_stop')?.({ last_assistant_message: msg1 }, mainCtx)
      assert.equal(stop1?.continue, true)
      assert.ok(
        stop1?.additionalContext &&
          !stop1.additionalContext.includes(PHI_THINKING_RECOVERY_CLAMP_TAG)
      )
      assert.ok(stop1?.additionalContext?.includes('Turn 1: debating Option A vs Option B'))

      // Turn 2: 1st recovery (soft steer delivered as OMP role='developer') -> still reasoning='high'
      handlers.get('before_agent_start')?.({ prompt: stop1?.additionalContext }, mainCtx)
      const opts2 = { reasoning: 'high' }
      const msg2 = await runStream(
        [
          { role: 'user', content: 'Run cis-mQTL with omicwas' },
          { role: 'assistant', content: msg1.content },
          { role: 'developer', content: [{ type: 'text', text: stop1?.additionalContext }] }
        ],
        opts2
      )
      assert.equal(recordedReasoning[1], 'high')
      const stop2 = handlers.get('session_stop')?.({ last_assistant_message: msg2 }, mainCtx)
      assert.equal(stop2?.continue, true)
      assert.ok(stop2?.additionalContext?.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))

      // Turn 3: 2nd recovery (one-shot clamp delivered via OMP role='developer' + trailing reminder) -> reasoning downgraded to 'low' WITHOUT mutating opts3
      handlers.get('before_agent_start')?.({ prompt: stop2?.additionalContext }, mainCtx)
      const opts3 = { reasoning: 'high' }
      const msg3 = await runStream(
        [
          { role: 'user', content: 'Run cis-mQTL with omicwas' },
          { role: 'assistant', content: msg1.content },
          { role: 'developer', content: [{ type: 'text', text: stop1?.additionalContext }] },
          { role: 'assistant', content: msg2.content },
          { role: 'developer', content: [{ type: 'text', text: stop2?.additionalContext }] },
          {
            role: 'developer',
            content: [{ type: 'text', text: '<system-reminder>keep concise</system-reminder>' }]
          }
        ],
        opts3
      )
      assert.equal(recordedReasoning[2], 'low')
      assert.equal(opts3.reasoning, 'high', 'caller options must never be mutated')
      assert.deepEqual(getThinkingRecoveryMeta(msg3), {
        recoveryClampApplied: true,
        recoveryDowngraded: true,
        originalReasoning: 'high',
        effectiveReasoning: 'low'
      })

      // Turn 4: subsequent normal user turn -> reasoning restored to 'high' even with clamp tag earlier in history
      const opts4 = { reasoning: 'high' }
      const msg4 = await runStream(
        [
          { role: 'developer', content: [{ type: 'text', text: stop2?.additionalContext }] },
          { role: 'assistant', content: msg3.content },
          { role: 'user', content: 'Now run downstream QC' }
        ],
        opts4
      )
      assert.equal(recordedReasoning[3], 'high')
      assert.equal(getThinkingRecoveryMeta(msg4), undefined)

      // Turn 5: even when a local MLX server ignores reasoning='low', the 6,000-char clamp aborts runaway thinking
      const msg5 = await runStream(
        [{ role: 'developer', content: [{ type: 'text', text: stop2?.additionalContext }] }],
        { reasoning: 'high' }
      )
      assert.equal(isThinkingLoopInterruptedMessage(msg5), true)
      const interruption = getThinkingLoopInterruption(msg5)
      assert.ok(interruption)
      assert.equal(interruption.detection.reason, 'excessive_thinking')
      assert.ok(
        interruption.detection.totalChars >=
          RECOVERY_CLAMP_THINKING_LOOP_OPTIONS.maxPureThinkingChars &&
          interruption.detection.totalChars <
            RECOVERY_CLAMP_THINKING_LOOP_OPTIONS.maxPureThinkingChars + 200
      )
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
)

test('contextHasThinkingRecoveryClampMarker matches OMP developer continuations, ignores bare user paste, and never leaks past assistant turns', () => {
  const harnessMsg = `<phi_execution_harness>\n${PHI_THINKING_RECOVERY_CLAMP_TAG}\nStop deliberating.\n</phi_execution_harness>`

  // Real OMP convertToLlm output: role='developer' with text block array + trailing reminder
  assert.equal(
    contextHasThinkingRecoveryClampMarker({
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'loop' }] },
        { role: 'developer', content: [{ type: 'text', text: harnessMsg }] },
        {
          role: 'developer',
          content: [{ type: 'text', text: '<system-reminder>extra</system-reminder>' }]
        }
      ]
    }),
    true
  )

  // Bare user pasting the marker outside <phi_execution_harness> must not trigger clamp
  assert.equal(
    contextHasThinkingRecoveryClampMarker({
      messages: [{ role: 'user', content: `Why did Phi emit ${PHI_THINKING_RECOVERY_CLAMP_TAG}?` }]
    }),
    false
  )

  // Once a new assistant turn occurs after the clamp message, marker no longer applies
  assert.equal(
    contextHasThinkingRecoveryClampMarker({
      messages: [
        { role: 'developer', content: [{ type: 'text', text: harnessMsg }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
        { role: 'user', content: 'Next question' }
      ]
    }),
    false
  )
})

test('execution-harness tracks consecutive pure-thinking failures independently of prior truncated_turn continuations', () => {
  type HarnessHandler = (
    event: Record<string, unknown>,
    ctx?: Record<string, unknown>
  ) => { continue?: boolean; additionalContext?: string } | undefined

  const makeHarness = (allowRecoveryDowngrade?: boolean): Map<string, HarnessHandler> => {
    const handlers = new Map<string, HarnessHandler>()
    const pi = {
      on: (name: string, fn: HarnessHandler): void => {
        handlers.set(name, fn)
      },
      getActiveTools: (): string[] => []
    }
    createExecutionHarnessExtension(
      allowRecoveryDowngrade !== undefined ? { allowRecoveryDowngrade } : {}
    )(pi as unknown as Parameters<ReturnType<typeof createExecutionHarnessExtension>>[0])
    return handlers
  }

  const mainCtx = { agent: { kind: 'main' } }

  // Default mode: truncated_turn (with text) followed by 1st pure-thinking failure must still get soft retry (no clamp tag)
  const h1 = makeHarness()
  h1.get('before_agent_start')?.({ prompt: 'Run task' }, mainCtx)
  const stopTrunc = h1.get('session_stop')?.(
    {
      last_assistant_message: {
        role: 'assistant',
        stopReason: 'length',
        content: [{ type: 'text', text: 'Partial visible text...' }]
      }
    },
    mainCtx
  )
  assert.equal(stopTrunc?.continue, true)
  const stopThink1 = h1.get('session_stop')?.(
    {
      last_assistant_message: {
        role: 'assistant',
        stopReason: 'length',
        content: [{ type: 'thinking', thinking: 'First pure thinking loop' }]
      }
    },
    mainCtx
  )
  assert.equal(stopThink1?.continue, true)
  assert.ok(
    stopThink1?.additionalContext &&
      !stopThink1.additionalContext.includes(PHI_THINKING_RECOVERY_CLAMP_TAG),
    '1st pure-thinking failure after truncated_turn must not skip soft retry'
  )

  // Strict eval mode: truncated_turn followed by 1st pure-thinking failure must still get its 1 soft retry
  const h2 = makeHarness(false)
  h2.get('before_agent_start')?.({ prompt: 'Run benchmark' }, mainCtx)
  assert.equal(
    h2.get('session_stop')?.(
      {
        last_assistant_message: {
          role: 'assistant',
          stopReason: 'length',
          content: [{ type: 'text', text: 'Partial text' }]
        }
      },
      mainCtx
    )?.continue,
    true
  )
  const strictThink1 = h2.get('session_stop')?.(
    {
      last_assistant_message: {
        role: 'assistant',
        stopReason: 'length',
        content: [{ type: 'thinking', thinking: 'First pure thinking' }]
      }
    },
    mainCtx
  )
  assert.equal(strictThink1?.continue, true)
  assert.ok(!strictThink1?.additionalContext?.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
})

test('ThinkingLoopDetector catches arbitrary-period 300-char repetitive loops without false negatives', () => {
  const detector = new ThinkingLoopDetector()
  const uniqueBlock300 = Array.from({ length: 15 }, (_, i) => `step_${i}_delta_${(i * 17) % 97}`)
    .join(' ')
    .slice(0, 300)
  let hit: ReturnType<ThinkingLoopDetector['feed']>
  for (let i = 0; i < 80; i += 1) {
    hit = detector.feed(`${uniqueBlock300} `)
    if (hit) break
  }
  assert.ok(hit, '300-char periodic loop must be detected')
  assert.equal(hit.reason, 'repetitive_loop')
})

bunTest(
  'createThinkingLoopGuardStreamFn releases iterator and resolves downstream even if upstream ignores AbortSignal',
  async () => {
    const { createThinkingLoopGuardStreamFn } =
      await import('../src/main/agent/engine/phi-extension/lib/thinking-loop-stream')
    let iteratorReturnCalled = false
    const hangingUpstream: Parameters<typeof createThinkingLoopGuardStreamFn>[0] = () => {
      let emittedFirst = false
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (!emittedFirst) {
                emittedFirst = true
                return {
                  done: false,
                  value: {
                    type: 'thinking_delta',
                    contentIndex: 0,
                    delta: 'Started thinking and then stalled...'
                  }
                }
              }
              // Simulate a stalled upstream that ignores AbortSignal forever
              return await new Promise<IteratorResult<never>>(() => {})
            },
            async return() {
              iteratorReturnCalled = true
              return { done: true, value: undefined }
            }
          }
        },
        async result() {
          return await new Promise(() => {})
        }
      } as unknown as ReturnType<Parameters<typeof createThinkingLoopGuardStreamFn>[0]>
    }

    const wrapped = createThinkingLoopGuardStreamFn(hangingUpstream, {
      maxPureThinkingMs: 50,
      maxPureThinkingChars: 500_000,
      minCharsForRepetitionCheck: 500_000
    })

    const model = {
      id: 'stalled-local',
      provider: 'local-mlx',
      api: 'openai-completions'
    } as Parameters<typeof wrapped>[0]
    const stream = wrapped(
      model,
      { messages: [{ role: 'user', content: 'hi' }] } as Parameters<typeof wrapped>[1],
      {}
    )

    const result = await stream.result()
    assert.equal(isThinkingLoopInterruptedMessage(result), true)
    assert.equal(
      getThinkingLoopInterruption(result)?.detection.reason,
      'excessive_thinking_duration'
    )
    assert.equal(
      iteratorReturnCalled,
      true,
      'iterator.return() must be invoked immediately on watchdog abort'
    )
  }
)

test('downgradeReasoningForRecovery respects model.thinking.efforts and never selects unsupported efforts', () => {
  // Model supporting only ['high', 'xhigh']: 'high' cannot downgrade to 'low', 'xhigh' downgrades to 'high'
  const highOnlyModel = { reasoning: true, thinking: { efforts: ['high', 'xhigh'] } }
  assert.deepEqual(downgradeReasoningForRecovery('high', highOnlyModel), {
    downgraded: false,
    originalReasoning: 'high',
    effectiveReasoning: 'high'
  })
  assert.deepEqual(downgradeReasoningForRecovery('xhigh', highOnlyModel), {
    downgraded: true,
    originalReasoning: 'xhigh',
    effectiveReasoning: 'high'
  })

  // Model supporting ['minimal', 'high'] (no 'low'): downgrades 'high' -> 'minimal'
  const minimalHighModel = { reasoning: true, thinking: { efforts: ['minimal', 'high'] } }
  assert.deepEqual(downgradeReasoningForRecovery('high', minimalHighModel), {
    downgraded: true,
    originalReasoning: 'high',
    effectiveReasoning: 'minimal'
  })

  // Model supporting ['medium', 'high']: downgrades 'high' -> 'medium'
  const mediumHighModel = { reasoning: true, thinking: { efforts: ['medium', 'high'] } }
  assert.deepEqual(downgradeReasoningForRecovery('high', mediumHighModel), {
    downgraded: true,
    originalReasoning: 'high',
    effectiveReasoning: 'medium'
  })

  // Non-reasoning model: never downgrades
  assert.deepEqual(downgradeReasoningForRecovery('high', { reasoning: false }), {
    downgraded: false,
    originalReasoning: 'high',
    effectiveReasoning: 'high'
  })
})

test('multi-block thinking interruption does not persist duplicate or uncompacted orphan blocks, and recoverable failure messages update cleanly', () => {
  const appended: Array<Record<string, unknown>> = []
  const run = makeRun()
  const deps = makeDeps(appended)

  // Turn 1: length truncation records provisional length failure
  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        stopReason: 'length',
        content: [{ type: 'thinking', thinking: 'First truncated thinking' }]
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  assert.match(run.recordedFailureMessage ?? '', /长度上限/)
  assert.equal(run.recoverableTerminationFailure, true)

  // Turn 2: streams 2 thinking blocks (0 and 1), then ThinkingLoopDetector interrupts and compacts into 1 block
  run.thinkingBlocks.set(0, 'Raw block 0 before pause')
  run.thinkingBlocks.set(1, 'Raw uncompacted 55KB block 1 that must NOT leak as orphan')
  const compactedText =
    'Head...\n\n[... truncated after 60000 chars (excessive thinking) ...]\n\n...Tail'
  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        stopReason: 'stop',
        content: [{ type: 'thinking', thinking: compactedText }],
        [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )

  const thinkingEvents = appended.filter((ev) => ev.type === 'assistant_thinking_completed')
  // 1 from Turn 1 + ONLY 1 compacted block from Turn 2 (no leaked orphan block 1)
  assert.equal(thinkingEvents.length, 2)
  assert.equal(thinkingEvents[1]?.content, compactedText)
  // Failure message updated from Turn 1's length message to Turn 2's thinking-loop message
  assert.match(run.recordedFailureMessage ?? '', /思考循环/)

  // If compaction subsequently hits dead-end after thinking-loop stop, recordedFailureMessage upgrades for UI dedup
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
})

test('recoveryClampApplied metadata enforces hard stop invariant and multi-hook stop continuations do not reset harness state', () => {
  // Multi-extension joined session_stop payload must still classify as stop_continuation
  assert.equal(
    classifyBeforeAgentStartPrompt(
      'Earlier stop hook context\n\n<phi_execution_harness>\nContinue.\n</phi_execution_harness>'
    ),
    'stop_continuation'
  )

  // A message already carrying ThinkingRecoveryMeta.recoveryClampApplied must never schedule another clamp retry
  const msg = {
    role: 'assistant',
    stopReason: 'length',
    content: [{ type: 'thinking', thinking: 'Still pure thinking even under clamp' }]
  }
  recordThinkingRecoveryMeta(msg, {
    recoveryClampApplied: true,
    recoveryDowngraded: false,
    originalReasoning: 'high',
    effectiveReasoning: 'high'
  })

  type HarnessHandler = (
    event: Record<string, unknown>,
    ctx?: Record<string, unknown>
  ) => { continue?: boolean; additionalContext?: string } | undefined
  const handlers = new Map<string, HarnessHandler>()
  createExecutionHarnessExtension()({
    on: (name: string, fn: HarnessHandler): void => {
      handlers.set(name, fn)
    },
    getActiveTools: (): string[] => []
  } as unknown as Parameters<ReturnType<typeof createExecutionHarnessExtension>>[0])

  const mainCtx = { agent: { kind: 'main' } }
  handlers.get('before_agent_start')?.({ prompt: 'Task' }, mainCtx)
  // Even at consecutiveThinkingFailures === 0, recoveryClampApplied forces an immediate stop
  const stop = handlers.get('session_stop')?.({ last_assistant_message: msg }, mainCtx)
  assert.equal(stop, undefined)

  // Verify O(1) multi-block extractRawThinkingExcerpt preserves exact trimmed character count
  const multiBlockMsg = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '   HEAD_START_' + 'a'.repeat(5_000) },
      { type: 'thinking', thinking: 'b'.repeat(5_000) + '_TAIL_END   ' }
    ]
  }
  const excerpt = extractRawThinkingExcerpt(multiBlockMsg) ?? ''
  assert.ok(excerpt.startsWith('HEAD_START_'))
  assert.ok(excerpt.endsWith('_TAIL_END'))
  assert.match(excerpt, /\[... 10021 chars of reasoning omitted ...\]/)
})

bunTest(
  'createThinkingLoopGuardStreamFn propagates inner.result() rejection without deadlocking and respects model.thinking.efforts',
  async () => {
    const { createThinkingLoopGuardStreamFn } =
      await import('../src/main/agent/engine/phi-extension/lib/thinking-loop-stream')

    // 1. Upstream closes iterator without done event and rejects result() -> must fail cleanly, never hang
    const brokenUpstream: Parameters<typeof createThinkingLoopGuardStreamFn>[0] = () =>
      ({
        async *[Symbol.asyncIterator]() {
          // yields nothing and closes
        },
        async result() {
          throw new Error('Upstream envelope closed unexpectedly')
        }
      }) as unknown as ReturnType<Parameters<typeof createThinkingLoopGuardStreamFn>[0]>

    const wrappedBroken = createThinkingLoopGuardStreamFn(brokenUpstream)
    const strictModel = {
      id: 'strict-high-only',
      provider: 'anthropic',
      api: 'anthropic-messages',
      reasoning: true,
      thinking: { efforts: ['high', 'xhigh'] }
    } as unknown as Parameters<typeof wrappedBroken>[0]

    const failingStream = wrappedBroken(
      strictModel,
      { messages: [{ role: 'user', content: 'hi' }] } as Parameters<typeof wrappedBroken>[1],
      { reasoning: 'high' } as Parameters<typeof wrappedBroken>[2]
    )
    await assert.rejects(() => failingStream.result(), /Upstream envelope closed unexpectedly/)

    // 2. Under recovery clamp on a ['high', 'xhigh'] model, stream wrapper must NOT pass unsupported 'low'
    let observedReasoning: unknown
    const strictEffortUpstream: Parameters<typeof createThinkingLoopGuardStreamFn>[0] = (
      m,
      _ctx,
      opts
    ) => {
      observedReasoning = (opts as Record<string, unknown> | undefined)?.reasoning
      const supported =
        (m as unknown as { thinking?: { efforts?: string[] } }).thinking?.efforts ?? []
      if (typeof observedReasoning === 'string' && !supported.includes(observedReasoning)) {
        throw new Error(`Thinking effort ${observedReasoning} is not supported`)
      }
      const msg = {
        role: 'assistant',
        content: [{ type: 'text', text: 'Recovered safely.' }],
        api: m.api,
        provider: m.provider,
        model: m.id,
        stopReason: 'stop',
        timestamp: Date.now()
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'text_delta', contentIndex: 0, delta: 'Recovered safely.', partial: msg }
          yield { type: 'done', reason: 'stop', message: msg }
        },
        async result() {
          return msg
        }
      } as unknown as ReturnType<Parameters<typeof createThinkingLoopGuardStreamFn>[0]>
    }

    const wrappedStrict = createThinkingLoopGuardStreamFn(strictEffortUpstream)
    const clampMsg = `<phi_execution_harness>\n${PHI_THINKING_RECOVERY_CLAMP_TAG}\nStop deliberating.\n</phi_execution_harness>`
    const okStream = wrappedStrict(
      strictModel,
      {
        messages: [{ role: 'developer', content: [{ type: 'text', text: clampMsg }] }]
      } as Parameters<typeof wrappedStrict>[1],
      { reasoning: 'high' } as Parameters<typeof wrappedStrict>[2]
    )
    const settled = await okStream.result()
    assert.equal(observedReasoning, 'high')
    assert.deepEqual(getThinkingRecoveryMeta(settled), {
      recoveryClampApplied: true,
      recoveryDowngraded: false,
      originalReasoning: 'high',
      effectiveReasoning: 'high'
    })
  }
)

test('reading detector.text mid-stream never corrupts incremental segment counts or causes false-positive loop aborts', () => {
  const detector = new ThinkingLoopDetector({
    minCharsForRepetitionCheck: 1_000,
    checkIntervalChars: 500,
    windowChars: 4_000,
    maxSegmentRepeats: 3
  })

  // Feed unique sentences across multiple check intervals while reading detector.text mid-interval
  for (let i = 0; i < 40; i += 1) {
    const sentence = `Unique scientific derivation step ${i} evaluating distinct locus_${i * 97 + 13} with beta_${i}. `
    assert.equal(detector.feed(sentence), undefined)
    if (i % 3 === 1) {
      // Mid-interval .text materialization previously reset unprocessedChunkIdx and double-counted history
      assert.ok(detector.text.includes(`locus_${i * 97 + 13}`))
    }
  }
  assert.equal(detector.detection, undefined)
})

test('extractThinkingLoopExcerpt preserves truncation divider across shallow clones, slices UTF-16 surrogates safely, and downgrades persistent mode', () => {
  // 1. Codex 'persistent' mode downgrades to lowest supported standard effort
  assert.deepEqual(
    downgradeReasoningForRecovery('persistent', {
      reasoning: true,
      thinking: { efforts: ['low', 'medium', 'high', 'persistent'] }
    }),
    {
      downgraded: true,
      originalReasoning: 'persistent',
      effectiveReasoning: 'low'
    }
  )

  // 2. Cloned interrupted message with >2,000-char compacted excerpt keeps its truncation divider
  const compacted2500 = buildCompactedThinkingOnLoop(
    'H'.repeat(3_000) + ' middle ' + 'T'.repeat(3_000),
    { reason: 'excessive_thinking_duration', totalChars: 6008, elapsedMs: 120_000 },
    { preservedHeadChars: 1_200, preservedTailChars: 1_200 }
  )
  assert.ok(compacted2500.length > 2_200)
  const clonedInterrupted = {
    role: 'assistant',
    content: [{ type: 'thinking', thinking: compacted2500 }],
    [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
  }
  const clonedExcerpt = extractThinkingLoopExcerpt(clonedInterrupted)
  assert.equal(clonedExcerpt, compacted2500)

  // 3. Astral mathematical symbols / emojis (UTF-16 surrogate pairs) at slice boundaries never leave lone surrogates
  const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u
  // Place astral '𝛽' (2 UTF-16 code units) spanning index 899..900 (head boundary) and tail boundary
  const astralThinking = `${'a'.repeat(899)}𝛽${'m'.repeat(3_000)}🧬${'z'.repeat(899)}`
  const astralCompacted = buildCompactedThinkingOnLoop(astralThinking, {
    reason: 'excessive_thinking',
    totalChars: astralThinking.length
  })
  assert.equal(loneSurrogateRe.test(astralCompacted), false)

  // Also test inspectPrematureStop 2,000-char slice boundary with astral symbol at index 1999..2000
  const decision = inspectPrematureStop({
    text: '',
    stopReason: 'length',
    hasToolCalls: false,
    thinkingLoopExcerpt: `${'x'.repeat(1_999)}𝛽${'y'.repeat(100)}`,
    toolCallsInRun: 1,
    awaitingUserOrBackground: false,
    backgroundJobStarted: false,
    consecutiveContinuations: 0,
    totalContinuations: 0,
    signalAborted: false
  })
  assert.equal(decision.continue, true)
  if (decision.continue) {
    assert.equal(loneSurrogateRe.test(decision.additionalContext), false)
  }
})

test('renderer reconcileAssistantMessageContent prunes orphan streamed thinking blocks on interrupted multi-block turns', () => {
  const liveMessages: Array<{ id: string; role: string; content: string }> = [
    { id: 'thinking-1-0', role: 'thinking', content: 'Streamed block 0' },
    { id: 'thinking-2-1', role: 'thinking', content: 'Uncompacted 55KB orphan block 1' }
  ]
  const compacted =
    'Head...\n\n[... truncated after 60000 chars (excessive thinking) ...]\n\n...Tail'
  reconcileAssistantMessageContent({
    getMessages: () =>
      liveMessages as Parameters<
        typeof reconcileAssistantMessageContent
      >[0]['getMessages'] extends () => infer R
        ? R
        : never,
    edit: () =>
      liveMessages as unknown as ReturnType<
        Parameters<typeof reconcileAssistantMessageContent>[0]['edit']
      >,
    event: {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'thinking', thinking: compacted }],
        [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
      }
    } as unknown as Parameters<typeof reconcileAssistantMessageContent>[0]['event'],
    textBlockIds: new Map(),
    thinkingBlockIds: new Map([
      [0, 'thinking-1-0'],
      [1, 'thinking-2-1']
    ]),
    nextId: 3,
    isError: false,
    recovered: false
  })

  assert.equal(liveMessages.length, 1)
  assert.equal(liveMessages[0]?.id, 'thinking-1-0')
  assert.equal(liveMessages[0]?.content, compacted)
})

test('model-gateway-request accepts persistent reasoning effort, rejects persistent thinkingBudgets, and coerces remote recovery reasoning safely', () => {
  const validPersistent = validateGatewayPayload(
    {
      modelId: 'openai-codex/gpt-6.3-astra',
      stream: true,
      context: {
        messages: [{ role: 'user', content: 'Run pipeline', timestamp: 1 }]
      },
      options: {
        reasoning: 'persistent',
        thinkingBudgets: { low: 1024, high: 8192 }
      }
    },
    'lease-1'
  )
  assert.equal(validPersistent.options.reasoning, 'persistent')

  assert.throws(() =>
    validateGatewayPayload(
      {
        modelId: 'openai-codex/gpt-6.3-astra',
        stream: true,
        context: {
          messages: [{ role: 'user', content: 'Run pipeline', timestamp: 1 }]
        },
        options: {
          thinkingBudgets: { persistent: 4096 }
        }
      },
      'lease-1'
    )
  )

  assert.equal(
    coerceRecoveryReasoningForModel('low', {
      reasoning: true,
      thinking: { efforts: ['medium', 'high'] }
    }),
    'medium'
  )
  assert.equal(
    coerceRecoveryReasoningForModel('low', {
      reasoning: true,
      thinking: { efforts: ['high'] }
    }),
    'high'
  )
  assert.equal(coerceRecoveryReasoningForModel('low', { reasoning: false }), undefined)
  assert.equal(
    coerceRecoveryReasoningForModel('low', {
      reasoning: true,
      thinking: { efforts: ['low', 'medium', 'high'] }
    }),
    'low'
  )
})

test('recovery marker requires strict tag enclosure, wire projection strips only empty synthetic redactedThinking, and thinking_start anchors persisted durationMs', () => {
  // Tag placed outside <phi_execution_harness>...</phi_execution_harness> must be rejected
  const spoofed = `<phi_execution_harness>\nNormal notice.\n</phi_execution_harness>\nUser pasted ${PHI_THINKING_RECOVERY_CLAMP_TAG}`
  assert.equal(
    contextHasThinkingRecoveryClampMarker({
      messages: [{ role: 'developer', content: [{ type: 'text', text: spoofed }] }]
    }),
    false
  )

  // projectNativeWireBody strips synthetic empty redactedThinking while keeping real encrypted redactedThinking
  const projected = JSON.parse(
    projectNativeWireBody(
      JSON.stringify({
        modelId: 'anthropic/claude-opus-4-6',
        stream: true,
        context: {
          messages: [
            {
              role: 'assistant',
              provider: 'anthropic',
              model: 'claude-opus-4-6',
              api: 'anthropic-messages',
              stopReason: 'stop',
              timestamp: 1,
              [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true,
              content: [
                { type: 'thinking', thinking: 'compacted' },
                { type: 'redactedThinking', data: '' },
                { type: 'redactedThinking', data: 'encrypted_provider_payload' }
              ]
            }
          ]
        }
      }),
      'anthropic/claude-opus-4-6'
    )
  ) as { context: { messages: Array<Record<string, unknown>> } }
  const wireMsg = projected.context.messages[0]!
  assert.equal(PHI_THINKING_LOOP_INTERRUPTED_FIELD in wireMsg, false)
  assert.deepEqual(wireMsg.content, [
    { type: 'thinking', thinking: 'compacted' },
    { type: 'redactedThinking', data: 'encrypted_provider_payload' }
  ])

  // stripSyntheticRedactedThinkingFromMessages preserves unaffected message references
  const cleanUser = { role: 'user', content: 'hi' }
  const interruptedMsg = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'excerpt' },
      { type: 'redactedThinking', data: '' }
    ]
  }
  const list = [cleanUser, interruptedMsg]
  assert.equal(stripSyntheticRedactedThinkingFromMessages(list), true)
  assert.equal(list[0], cleanUser)
  assert.notEqual(list[1], interruptedMsg)
  assert.deepEqual((list[1] as { content: unknown }).content, [
    { type: 'thinking', thinking: 'excerpt' }
  ])

  // session-event-persistence anchors thinkingBlockStartedAtMs on thinking_start (summary-at-end models)
  const run = makeRun()
  const appended: Array<Record<string, unknown>> = []
  const deps = makeDeps(appended)
  persistSessionEvent(
    run,
    {
      type: 'message_update',
      createdAt: '2026-12-25T01:00:00.000Z',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  persistSessionEvent(
    run,
    {
      type: 'message_update',
      createdAt: '2026-12-25T01:00:42.000Z',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'Delayed reasoning summary.'
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  persistSessionEvent(
    run,
    {
      type: 'message_end',
      createdAt: '2026-12-25T01:00:45.000Z',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: 'Delayed reasoning summary.' },
          { type: 'text', text: 'Answer.' }
        ]
      }
    } as unknown as Parameters<typeof persistSessionEvent>[1],
    deps
  )
  const thinkingEvent = appended.find((item) => item.type === 'assistant_thinking_completed')
  assert.equal(thinkingEvent?.durationMs, 45_000)
})

bunTest(
  'createThinkingLoopGuardStreamFn protects image_end outputs, interrupts silent thinking_start hangs, and closes delta-only thinking streams',
  async () => {
    const { createThinkingLoopGuardStreamFn } =
      await import('../src/main/agent/engine/phi-extension/lib/thinking-loop-stream')
    type GuardStreamFn = ReturnType<typeof createThinkingLoopGuardStreamFn>
    const model = {
      id: 'multimodal-reasoner',
      provider: 'test',
      api: 'openai-completions',
      contextWindow: 128_000
    } as Parameters<GuardStreamFn>[0]

    // 1. image_end counts as actionable output and cancels the pure-thinking duration timer
    const imageGuard = createThinkingLoopGuardStreamFn(
      () => {
        const events: Array<Record<string, unknown>> = []
        const finalMsg = {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Planning chart...' },
            { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }
          ],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 10,
            output: 50,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 60,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          },
          stopReason: 'stop',
          timestamp: Date.now()
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'thinking_start', contentIndex: 0, partial: finalMsg }
            yield {
              type: 'thinking_delta',
              contentIndex: 0,
              delta: 'Planning chart...',
              partial: finalMsg
            }
            yield {
              type: 'thinking_end',
              contentIndex: 0,
              content: 'Planning chart...',
              partial: finalMsg
            }
            yield {
              type: 'image_end',
              contentIndex: 1,
              content: { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              partial: finalMsg
            }
            await new Promise((r) => setTimeout(r, 45))
            // Trailing thinking after image_end must never wipe out the generated image
            yield {
              type: 'thinking_delta',
              contentIndex: 2,
              delta: 'X'.repeat(800),
              partial: finalMsg
            }
            yield { type: 'done', reason: 'stop', message: finalMsg }
            void events
          },
          async result() {
            return finalMsg
          }
        } as unknown as ReturnType<GuardStreamFn>
      },
      { maxPureThinkingMs: 25, maxPureThinkingChars: 500 }
    )
    const imageResult = await imageGuard(model, {
      messages: []
    } as Parameters<GuardStreamFn>[1]).result()
    assert.equal(isThinkingLoopInterruptedMessage(imageResult), false)
    assert.equal(
      imageResult.content.some((b) => b.type === 'image'),
      true
    )

    // 2. Silent server-side reasoning (thinking_start with 0 thinking_delta events) arms duration timer and interrupts
    const silentGuard = createThinkingLoopGuardStreamFn(
      (_m, _ctx, opts) => {
        const partial = {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '' }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 10,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 10,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          },
          stopReason: 'stop',
          timestamp: Date.now()
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'thinking_start', contentIndex: 0, partial }
            await new Promise<void>((resolve) => {
              opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
          async result() {
            return partial
          }
        } as unknown as ReturnType<GuardStreamFn>
      },
      { maxPureThinkingMs: 30 }
    )
    const silentResult = await silentGuard(model, {
      messages: []
    } as Parameters<GuardStreamFn>[1]).result()
    assert.equal(isThinkingLoopInterruptedMessage(silentResult), true)
    assert.equal(
      getThinkingLoopInterruption(silentResult)?.detection.reason,
      'excessive_thinking_duration'
    )

    // 3. Delta-only thinking stream (no thinking_start) emits closing thinking_end on interruption
    //    and preserves context-window-exhausted length stops untouched for OMP compaction
    const observedEvents: string[] = []
    const deltaOnlyGuard = createThinkingLoopGuardStreamFn(
      () =>
        ({
          async *[Symbol.asyncIterator]() {
            const partial = {
              role: 'assistant',
              content: [{ type: 'thinking', thinking: '' }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 10,
                output: 100,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 110,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
              },
              stopReason: 'stop',
              timestamp: Date.now()
            }
            yield { type: 'thinking_delta', contentIndex: 0, delta: 'A'.repeat(200), partial }
            yield { type: 'thinking_delta', contentIndex: 0, delta: 'B'.repeat(400), partial }
          },
          async result() {
            return undefined
          }
        }) as unknown as ReturnType<GuardStreamFn>,
      { maxPureThinkingChars: 500 }
    )
    const deltaStream = deltaOnlyGuard(model, { messages: [] } as Parameters<GuardStreamFn>[1])
    for await (const ev of deltaStream) {
      observedEvents.push(ev.type)
    }
    assert.deepEqual(observedEvents, ['thinking_delta', 'thinking_end', 'done'])

    // Context-window-exhausted length stop (occupied >= 80% of contextWindow) stays stopReason='length'
    const windowFullGuard = createThinkingLoopGuardStreamFn(() => {
      const fullMsg = {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Out of window...' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 110_000,
          output: 8_000,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 118_000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: 'length',
        timestamp: Date.now()
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'done', reason: 'length', message: fullMsg }
        },
        async result() {
          return fullMsg
        }
      } as unknown as ReturnType<GuardStreamFn>
    })
    const fullResult = await windowFullGuard(model, {
      messages: []
    } as Parameters<GuardStreamFn>[1]).result()
    assert.equal(fullResult.stopReason, 'length')
    assert.equal(isThinkingLoopInterruptedMessage(fullResult), false)
  }
)

bunTest(
  'real createAgentSession + configureSessionModelStreams + createExecutionHarnessExtension executes 1-2-stop without OMP empty-stop or length-stop hijack',
  async () => {
    const { createAgentSession, DefaultResourceLoader, SettingsManager, makeSessionManager } =
      await import('../src/main/agent/engine/in-process/session-factory')
    const { createReadOnlyAuthStorage } = await import('../src/kernel/model-access/auth-storage')
    const { MemoryAuthCredentialStore } =
      await import('../src/kernel/model-access/memory-credential-store')
    const { ModelRegistry } = await import('../src/kernel/omp/model-access')
    const { configureSessionModelStreams } =
      await import('../src/main/agent/engine/in-process/session-stream-setup')

    const tempDir = mkdtempSync(join(tmpdir(), 'phi-real-agentsession-12stop-'))
    try {
      const settings = SettingsManager.inMemory()
      const store = new MemoryAuthCredentialStore()
      store.replaceSnapshot([
        {
          id: 1,
          provider: 'local-mlx',
          credential: { type: 'api_key', key: 'test-key' },
          identityKey: null
        }
      ])
      const { authStorage } = createReadOnlyAuthStorage(store, { sourceLabel: 'test' })
      const reg = new ModelRegistry(authStorage, undefined, {
        ignoreLocalModelConfig: true,
        settings
      })
      reg.registerProvider('local-mlx', {
        baseUrl: 'http://127.0.0.1:19999/v1',
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [
          {
            id: 'Qwen4-35B-A3B-MLX',
            name: 'Qwen4 35B A3B MLX',
            reasoning: true,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8_192
          }
        ]
      })
      const model = reg.find('local-mlx', 'Qwen4-35B-A3B-MLX')!
      const loader = new DefaultResourceLoader({
        cwd: tempDir,
        agentDir: tempDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [createExecutionHarnessExtension()]
      })
      await loader.reload()

      const sessionManager = await makeSessionManager({ kind: 'memory' }, tempDir, tempDir)
      const { session } = await createAgentSession({
        cwd: tempDir,
        agentDir: tempDir,
        settings,
        authStorage,
        modelRegistry: reg,
        model,
        thinkingLevel: 'high',
        sessionManager,
        resourceLoader: loader,
        enableMCP: false,
        enableLsp: false,
        toolNames: []
      })

      const runPromptUntilAgentEnd = async (promptText: string): Promise<void> => {
        const settled = new Promise<void>((resolveDone) => {
          const unsub = session.subscribe((ev) => {
            if (ev.type === 'agent_end') {
              unsub()
              resolveDone()
            }
          })
        })
        await session.prompt(promptText)
        await settled
      }

      try {
        type SessionStreamFn = typeof session.agent.streamFn
        const messagePlainText = (entry: unknown): string => {
          if (!entry || typeof entry !== 'object') return ''
          const content = (entry as { content?: unknown }).content
          if (typeof content === 'string') return content
          if (!Array.isArray(content)) return ''
          return content
            .map((part) =>
              part &&
              typeof part === 'object' &&
              typeof (part as { text?: unknown }).text === 'string'
                ? (part as { text: string }).text
                : ''
            )
            .join('\n')
        }
        // Scenario 1: Mid-stream runaway pure thinking hits default 60,000-char cap (and 6,000-char recovery clamp on Turn 3)
        let callCount = 0
        const reasonings: Array<unknown> = []
        const tailTexts: string[] = []
        const leakedEmptyRedacted: boolean[] = []

        session.agent.streamFn = ((m, ctx, opts) => {
          callCount += 1
          reasonings.push((opts as Record<string, unknown> | undefined)?.reasoning)
          leakedEmptyRedacted.push(
            ctx.messages.some(
              (msg) =>
                msg.role === 'assistant' &&
                Array.isArray(msg.content) &&
                msg.content.some((b) => b.type === 'redactedThinking' && b.data === '')
            )
          )
          tailTexts.push(messagePlainText(ctx.messages.at(-1)))
          const partial = {
            role: 'assistant' as const,
            content: [{ type: 'thinking' as const, thinking: '' }],
            api: m.api,
            provider: m.provider,
            model: m.id,
            usage: {
              input: 100,
              output: 500,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 600,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            stopReason: 'stop' as const,
            timestamp: Date.now()
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'thinking_start', contentIndex: 0, partial }
              for (let i = 0; i < 1_400; i += 1) {
                yield {
                  type: 'thinking_delta',
                  contentIndex: 0,
                  delta: `Step ${i}: deliberating unique genomic allele ${i * 97}...\n`,
                  partial
                }
              }
            },
            async result() {
              return partial
            }
          } as unknown as ReturnType<SessionStreamFn>
        }) as SessionStreamFn
        configureSessionModelStreams({ session, agentDir: tempDir })

        await runPromptUntilAgentEnd('Run cis-mQTL analysis')
        assert.equal(
          callCount,
          3,
          'must run exact 1 -> 2 -> stop (3 total calls, never 4 OMP empty-stop retries)'
        )
        assert.deepEqual(reasonings, ['high', 'high', 'low'])
        assert.equal(session.thinkingLevel, 'high', 'session thinkingLevel must remain high')
        assert.deepEqual(leakedEmptyRedacted, [false, false, false])
        assert.ok(tailTexts[1]?.includes('<phi_execution_harness>'))
        assert.ok(!tailTexts[1]?.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
        assert.ok(tailTexts[2]?.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))

        // Scenario 2: Subsequent user prompt on the SAME session hits pure-thinking stopReason='length' (max_tokens)
        callCount = 0
        reasonings.length = 0
        tailTexts.length = 0
        leakedEmptyRedacted.length = 0

        session.agent.streamFn = ((m, ctx, opts) => {
          const turn = ++callCount
          reasonings.push((opts as Record<string, unknown> | undefined)?.reasoning)
          leakedEmptyRedacted.push(
            ctx.messages.some(
              (msg) =>
                msg.role === 'assistant' &&
                Array.isArray(msg.content) &&
                msg.content.some((b) => b.type === 'redactedThinking' && b.data === '')
            )
          )
          tailTexts.push(messagePlainText(ctx.messages.at(-1)))
          const msg = {
            role: 'assistant' as const,
            content: [
              {
                type: 'thinking' as const,
                thinking: `Attempt ${turn}: debating install.packages vs env_request`
              }
            ],
            api: m.api,
            provider: m.provider,
            model: m.id,
            usage: {
              input: 100,
              output: 4_096,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 4_196,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            stopReason: 'length' as const,
            timestamp: Date.now()
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'thinking_start', contentIndex: 0, partial: msg }
              yield {
                type: 'thinking_delta',
                contentIndex: 0,
                delta: `Attempt ${turn}: debating install.packages vs env_request`,
                partial: msg
              }
              yield {
                type: 'thinking_end',
                contentIndex: 0,
                content: `Attempt ${turn}: debating install.packages vs env_request`,
                partial: msg
              }
              yield { type: 'done', reason: 'length', message: msg }
            },
            async result() {
              return msg
            }
          } as unknown as ReturnType<SessionStreamFn>
        }) as SessionStreamFn
        configureSessionModelStreams({ session, agentDir: tempDir })

        await runPromptUntilAgentEnd('Run SPT5 log2FC calculation')
        assert.equal(
          callCount,
          3,
          'pure-thinking length stop must also follow 1 -> 2 -> stop without OMP incomplete-retry hijack'
        )
        assert.deepEqual(reasonings, ['high', 'high', 'low'])
        assert.equal(session.thinkingLevel, 'high')
        assert.deepEqual(leakedEmptyRedacted, [false, false, false])
        assert.ok(tailTexts[1]?.includes('exhausted the model output length limit'))
        assert.ok(tailTexts[1]?.includes('Attempt 1: debating install.packages vs env_request'))
        assert.ok(tailTexts[2]?.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
      } finally {
        await session.dispose()
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
)

bunTest(
  'real AgentSession with active incomplete todo items preserves 1-2-stop thinking-loop escalation and user-denial stop without OMP TodoTracker hijack',
  async () => {
    const { createAgentSession, DefaultResourceLoader, SettingsManager, makeSessionManager } =
      await import('../src/main/agent/engine/in-process/session-factory')
    const { createReadOnlyAuthStorage } = await import('../src/kernel/model-access/auth-storage')
    const { MemoryAuthCredentialStore } =
      await import('../src/kernel/model-access/memory-credential-store')
    const { ModelRegistry } = await import('../src/kernel/omp/model-access')
    const { configureSessionModelStreams } =
      await import('../src/main/agent/engine/in-process/session-stream-setup')

    const tempDir = mkdtempSync(join(tmpdir(), 'phi-real-agentsession-todo-'))
    try {
      const settings = SettingsManager.inMemory()
      const store = new MemoryAuthCredentialStore()
      store.replaceSnapshot([
        {
          id: 1,
          provider: 'local-mlx',
          credential: { type: 'api_key', key: 'test-key' },
          identityKey: null
        }
      ])
      const { authStorage } = createReadOnlyAuthStorage(store, { sourceLabel: 'test' })
      const reg = new ModelRegistry(authStorage, undefined, {
        ignoreLocalModelConfig: true,
        settings
      })
      reg.registerProvider('local-mlx', {
        baseUrl: 'http://127.0.0.1:19999/v1',
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [
          {
            id: 'Qwen4-35B-A3B-MLX',
            name: 'Qwen4 35B A3B MLX',
            reasoning: true,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 8_192
          }
        ]
      })
      const model = reg.find('local-mlx', 'Qwen4-35B-A3B-MLX')!

      let denyBashApproval = false
      const sessionRef: { current?: Awaited<ReturnType<typeof createAgentSession>>['session'] } = {}
      const loader = new DefaultResourceLoader({
        cwd: tempDir,
        agentDir: tempDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          (pi) => {
            pi.on('tool_call', (ev) => {
              if (denyBashApproval && ev.toolName === 'bash') {
                return {
                  block: true,
                  reason:
                    '用户拒绝了该操作。不要重试，也不要改用其他工具或方式完成同一操作；请停下来询问用户希望如何继续。'
                }
              }
              return undefined
            })
          },
          createExecutionHarnessExtension({
            getTodoPhases: () => sessionRef.current?.getTodoPhases?.()
          })
        ]
      })
      await loader.reload()

      const sessionManager = await makeSessionManager({ kind: 'memory' }, tempDir, tempDir)
      const { session } = await createAgentSession({
        cwd: tempDir,
        agentDir: tempDir,
        settings,
        authStorage,
        modelRegistry: reg,
        model,
        thinkingLevel: 'high',
        sessionManager,
        resourceLoader: loader,
        enableMCP: false,
        enableLsp: false,
        toolNames: ['todo', 'bash']
      })
      sessionRef.current = session

      const observedEventTypes: string[] = []
      session.subscribe((ev) => {
        observedEventTypes.push(ev.type)
      })

      const runPromptUntilAgentEnd = async (promptText: string): Promise<void> => {
        const settled = new Promise<void>((resolveDone) => {
          const unsub = session.subscribe((ev) => {
            if (ev.type === 'agent_end') {
              unsub()
              resolveDone()
            }
          })
        })
        await session.prompt(promptText)
        await settled
      }

      try {
        type SessionStreamFn = typeof session.agent.streamFn
        const messagePlainText = (entry: unknown): string => {
          if (!entry || typeof entry !== 'object') return ''
          const content = (entry as { content?: unknown }).content
          if (typeof content === 'string') return content
          if (!Array.isArray(content)) return ''
          return content
            .map((part) =>
              part &&
              typeof part === 'object' &&
              typeof (part as { text?: unknown }).text === 'string'
                ? (part as { text: string }).text
                : ''
            )
            .join('\n')
        }

        // Case 1: Turn 1 creates open todo tasks, then Turn 2..4 enter pure-thinking loop.
        // OMP TodoTracker MUST NOT hijack Turn 2 ahead of Phi's 1->2->stop thinking-loop harness.
        let callCount = 0
        const reasonings: Array<unknown> = []
        const tailTexts: string[] = []

        session.agent.streamFn = ((m, ctx, opts) => {
          const turn = ++callCount
          reasonings.push((opts as Record<string, unknown> | undefined)?.reasoning)
          tailTexts.push(messagePlainText(ctx.messages.at(-1)))

          if (turn === 1) {
            const todoCall = {
              type: 'toolCall' as const,
              id: 'call-todo-1',
              name: 'todo',
              arguments: {
                op: 'init',
                phase: 'QTL Pipeline',
                items: ['Prepare environment', 'Run ctcisQTL']
              }
            }
            const msg = {
              role: 'assistant' as const,
              content: [todoCall],
              api: m.api,
              provider: m.provider,
              model: m.id,
              usage: {
                input: 100,
                output: 80,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 180,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
              },
              stopReason: 'toolUse' as const,
              timestamp: Date.now()
            }
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: 'toolcall_start', contentIndex: 0, partial: msg }
                yield { type: 'toolcall_end', contentIndex: 0, toolCall: todoCall, partial: msg }
                yield { type: 'done', reason: 'toolUse', message: msg }
              },
              async result() {
                return msg
              }
            } as unknown as ReturnType<SessionStreamFn>
          }

          const partial = {
            role: 'assistant' as const,
            content: [{ type: 'thinking' as const, thinking: '' }],
            api: m.api,
            provider: m.provider,
            model: m.id,
            usage: {
              input: 100,
              output: 500,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 600,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            stopReason: 'stop' as const,
            timestamp: Date.now()
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'thinking_start', contentIndex: 0, partial }
              for (let i = 0; i < 1_400; i += 1) {
                yield {
                  type: 'thinking_delta',
                  contentIndex: 0,
                  delta: `Turn ${turn} step ${i}: deliberating open todo locus_${i * 89}...\n`,
                  partial
                }
              }
            },
            async result() {
              return partial
            }
          } as unknown as ReturnType<SessionStreamFn>
        }) as SessionStreamFn
        configureSessionModelStreams({ session, agentDir: tempDir })

        await runPromptUntilAgentEnd('Plan and execute cis-mQTL workflow')
        assert.ok(
          (session.getTodoPhases?.()?.length ?? 0) > 0,
          'todo tool must have populated incomplete phases on the live session'
        )
        assert.equal(
          observedEventTypes.includes('todo_reminder'),
          false,
          'built-in OMP TodoTracker reminder must be disabled on main sessions'
        )
        assert.equal(
          callCount,
          4,
          '1 todo turn + exact 3 thinking turns (high -> high -> low -> stop)'
        )
        assert.deepEqual(reasonings, ['high', 'high', 'high', 'low'])
        assert.ok(tailTexts[2]?.includes('<phi_execution_harness>'))
        assert.ok(!tailTexts[2]?.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))
        assert.ok(tailTexts[3]?.includes(PHI_THINKING_RECOVERY_CLAMP_TAG))

        // Case 2: Open todos exist, user denies bash approval on Turn 1, Turn 2 obeys user denial with closing text.
        // Session MUST settle cleanly without OMP TodoTracker restarting the agent against user refusal.
        denyBashApproval = true
        callCount = 0

        session.agent.streamFn = ((m) => {
          const turn = ++callCount
          if (turn === 1) {
            const todoViewCall = {
              type: 'toolCall' as const,
              id: 'call-todo-view',
              name: 'todo',
              arguments: { op: 'view' }
            }
            const bashCall = {
              type: 'toolCall' as const,
              id: 'call-bash-denied',
              name: 'bash',
              arguments: { command: 'echo test' }
            }
            const msg = {
              role: 'assistant' as const,
              content: [todoViewCall, bashCall],
              api: m.api,
              provider: m.provider,
              model: m.id,
              usage: {
                input: 100,
                output: 40,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 140,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
              },
              stopReason: 'toolUse' as const,
              timestamp: Date.now()
            }
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: 'toolcall_start', contentIndex: 0, partial: msg }
                yield {
                  type: 'toolcall_end',
                  contentIndex: 0,
                  toolCall: todoViewCall,
                  partial: msg
                }
                yield { type: 'toolcall_start', contentIndex: 1, partial: msg }
                yield { type: 'toolcall_end', contentIndex: 1, toolCall: bashCall, partial: msg }
                yield { type: 'done', reason: 'toolUse', message: msg }
              },
              async result() {
                return msg
              }
            } as unknown as ReturnType<SessionStreamFn>
          }

          const closingText = '已按您的拒绝停止执行命令，请问希望如何继续？'
          const msg = {
            role: 'assistant' as const,
            content: [{ type: 'text' as const, text: closingText }],
            api: m.api,
            provider: m.provider,
            model: m.id,
            usage: {
              input: 120,
              output: 30,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 150,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            stopReason: 'stop' as const,
            timestamp: Date.now()
          }
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text_start', contentIndex: 0, partial: msg }
              yield { type: 'text_delta', contentIndex: 0, delta: closingText, partial: msg }
              yield { type: 'text_end', contentIndex: 0, content: closingText, partial: msg }
              yield { type: 'done', reason: 'stop', message: msg }
            },
            async result() {
              return msg
            }
          } as unknown as ReturnType<SessionStreamFn>
        }) as SessionStreamFn
        configureSessionModelStreams({ session, agentDir: tempDir })

        await runPromptUntilAgentEnd('Continue running the shell step')
        assert.equal(
          callCount,
          2,
          'denied bash call + 1 closing reply must settle immediately even when incomplete todos remain'
        )
        assert.equal(observedEventTypes.includes('todo_reminder'), false)
      } finally {
        await session.dispose()
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
)

test('StreamingEventCoalescer compacts O(N) accumulated message.content and partial.content on thinking_delta and text_delta (>80x IPC byte reduction)', () => {
  let clock = 0
  const emitted: Record<string, unknown>[] = []
  let rawSerializedBytes = 0
  let compactedSerializedBytes = 0

  const coalescer = new StreamingEventCoalescer({
    intervalMs: 24,
    now: () => clock,
    onEmit: (payload) => {
      emitted.push(payload)
      compactedSerializedBytes += serialize(payload).byteLength
    }
  })

  const chunk = 'Step deliberating cis-mQTL allele locus_42 and matrix covariate\n'
  let accumulated = ''
  for (let i = 0; i < 900; i += 1) {
    accumulated += chunk
    const content = [{ type: 'thinking', thinking: accumulated }]
    const rawPayload = {
      type: 'message_update',
      phiSessionId: 'phi-ipc-test',
      sessionGeneration: 1,
      runId: 'run-ipc-test',
      createdAt: `2026-12-25T00:00:${String(Math.floor(i / 60)).padStart(2, '0')}.000Z`,
      message: {
        role: 'assistant',
        content,
        timestamp: 1_700_000_000_000 + i
      },
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: chunk,
        partial: {
          role: 'assistant',
          content,
          timestamp: 1_700_000_000_000 + i
        }
      }
    }
    rawSerializedBytes += serialize(rawPayload).byteLength
    clock += 25 // Force every frame to emit so reduction measures pure per-frame compaction
    coalescer.publish(rawPayload, 'phi-ipc-test')
  }
  coalescer.flush()

  assert.equal(emitted.length, 900)
  const reconstructed = emitted
    .map((p) => (p.assistantMessageEvent as { delta?: string }).delta ?? '')
    .join('')
  assert.equal(reconstructed, accumulated)

  for (const frame of [emitted[0]!, emitted[450]!, emitted[899]!]) {
    const msg = frame.message as { role?: string; content?: unknown[]; timestamp?: number }
    const ame = frame.assistantMessageEvent as {
      partial?: unknown
      type?: string
      contentIndex?: number
    }
    assert.equal(msg.role, 'assistant')
    assert.deepEqual(
      msg.content,
      [],
      'accumulated message.content must be stripped from delta IPC frame'
    )
    assert.equal(typeof msg.timestamp, 'number')
    assert.equal(
      ame.partial,
      undefined,
      'accumulated partial snapshot must be stripped from delta IPC frame'
    )
    assert.equal(ame.type, 'thinking_delta')
    assert.equal(ame.contentIndex, 0)
  }

  assert.ok(
    rawSerializedBytes / compactedSerializedBytes > 80,
    `expected >80x structured-clone IPC byte reduction, got ${(rawSerializedBytes / compactedSerializedBytes).toFixed(1)}x (${rawSerializedBytes} -> ${compactedSerializedBytes})`
  )
})

test('live agentEventReducer and persistence maintain exact durationMs parity across thinking_start prefill, 0-delta duration interrupts, and REPLAY_GAP part.duration fallbacks', () => {
  const appended: Array<Record<string, unknown>> = []
  const deps: SessionEventPersistenceDeps = {
    storage: {
      appendSessionEvent: (_sessionId, event) => {
        const stored = {
          ...event,
          eventId: `ev-${appended.length + 1}`,
          sessionId: 'phi-dur',
          createdAt:
            typeof event.createdAt === 'string' ? event.createdAt : '2026-12-25T00:00:00.000Z'
        }
        appended.push(stored)
        return stored as ReturnType<SessionEventPersistenceDeps['storage']['appendSessionEvent']>
      },
      persistToolOutput: () => ({ outputPreview: '', outputBytes: 0, truncated: false }),
      toolOutputInlineLimit: 20_000
    },
    shared: {
      createdAtFromSummary: (s) =>
        typeof s.createdAt === 'string' ? { createdAt: s.createdAt } : {},
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (v) => v
    }
  }
  const makeRun = (): SessionEventPersistenceRun => ({
    phiSessionId: 'phi-dur',
    runId: 'run-dur',
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  })

  // Case 1: thinking_start at t=0s -> silent 95s reasoning -> summary thinking_delta at t=95.0s -> message_end at t=95.1s
  const run1 = makeRun()
  const events1 = [
    {
      type: 'message_start',
      createdAt: '2026-12-25T00:00:00.000Z',
      message: { role: 'assistant', content: [] }
    },
    {
      type: 'message_update',
      createdAt: '2026-12-25T00:00:00.000Z',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 }
    },
    {
      type: 'message_update',
      createdAt: '2026-12-25T00:01:35.000Z',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'Summary after silent reasoning.'
      }
    },
    {
      type: 'message_end',
      createdAt: '2026-12-25T00:01:35.100Z',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: 'Summary after silent reasoning.' },
          { type: 'text', text: 'Done.' }
        ]
      }
    }
  ]
  for (const ev of events1) {
    persistSessionEvent(run1, ev as Parameters<typeof persistSessionEvent>[1], deps)
  }
  const uiState1 = reduceAgentEventBatch(
    createAgentEventReducerState(),
    events1 as Parameters<typeof reduceAgentEventBatch>[1]
  )
  const uiThinking1 = uiState1.messages.find((item) => item.role === 'thinking')
  const persistedThinking1 = appended.find((ev) => ev.type === 'assistant_thinking_completed')
  assert.equal(persistedThinking1?.durationMs, 95_100)
  assert.equal(
    uiThinking1 && 'durationMs' in uiThinking1 ? uiThinking1.durationMs : undefined,
    95_100,
    'live UI must anchor durationMs to thinking_start, matching persisted messages.jsonl'
  )

  // Case 2: 0-delta silent thinking_start interrupted after 120s (or REPLAY_GAP message_end carrying part.duration)
  appended.length = 0
  const run2 = makeRun()
  const silentEndOnly = [
    {
      type: 'message_end',
      createdAt: '2026-12-25T00:02:00.000Z',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true,
        content: [
          {
            type: 'thinking',
            thinking: '[... truncated after 0 chars (excessive thinking duration (120s)) ...]',
            duration: 120_000
          }
        ]
      }
    }
  ]
  for (const ev of silentEndOnly) {
    persistSessionEvent(run2, ev as Parameters<typeof persistSessionEvent>[1], deps)
  }
  const uiState2 = reduceAgentEventBatch(
    createAgentEventReducerState(),
    silentEndOnly as Parameters<typeof reduceAgentEventBatch>[1]
  )
  const uiThinking2 = uiState2.messages.find((item) => item.role === 'thinking')
  const persistedThinking2 = appended.find((ev) => ev.type === 'assistant_thinking_completed')
  assert.equal(persistedThinking2?.durationMs, 120_000)
  assert.equal(
    uiThinking2 && 'durationMs' in uiThinking2 ? uiThinking2.durationMs : undefined,
    120_000,
    'reconciled missing thinking block must preserve authoritative part.duration'
  )
})

test('resolveStreamingThinkingSegments, splitStreamingThinkingChunks, coerceRecoveryReasoningForModel, and compactMessageThinkingOnLoop preserve exactness across adversarial boundaries', () => {
  // 1. Case-normalized effort coercion
  assert.equal(
    coerceRecoveryReasoningForModel(' HIGH ', {
      reasoning: true,
      thinking: { efforts: ['Medium', 'High'] }
    }),
    'high'
  )
  assert.equal(
    coerceRecoveryReasoningForModel(' LOW ', {
      reasoning: true,
      thinking: { efforts: ['Medium', 'High'] }
    }),
    'medium'
  )

  // 2. Zero-join multi-block fallback compaction
  const multiBlockCompacted = compactMessageThinkingOnLoop(
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: `HEAD_ANCHOR_${'a'.repeat(1_500)}` },
        { type: 'thinking', thinking: `${'b'.repeat(1_500)}_TAIL_ANCHOR` }
      ]
    },
    (totalChars) => ({ reason: 'pure_thinking_max_tokens', totalChars }),
    { preservedHeadChars: 120, preservedTailChars: 120 }
  )
  assert.equal(multiBlockCompacted.detection.totalChars, 1_512 + 1 + 1_512)
  assert.match(multiBlockCompacted.compacted, /^HEAD_ANCHOR_a+/)
  assert.match(multiBlockCompacted.compacted, /output token limit reached during reasoning/)
  assert.match(multiBlockCompacted.compacted, /b+_TAIL_ANCHOR$/)

  // 3. Incremental UI protocol & chunking parity with full-pass parser across inline code, fences, tags, surrogates, and compacted replacement
  const deltas = [
    'Inspecting `<phi_capabilities>` and `<phi_execution_harness>` constraints.\n',
    ...Array.from(
      { length: 45 },
      (_, idx) =>
        `Line ${idx}: evaluating matrix QR decomposition and managed R libPath ${idx * 37}...\n`
    ),
    '<phi_task_candidates generation="v2">\n{"candidates":[{"id":"skill:r-qtl"}]}\n</phi_task_candidates>\n',
    '```xml\n<phi_capabilities>\nliteral fenced tag\n</phi_capabilities>\n```\n',
    `Unbroken Emoji Tail ${'🧬'.repeat(2_200)}`
  ]

  let acc = ''
  let protoCache: ReturnType<typeof resolveStreamingThinkingSegments> | null = null
  let chunkCache: ReturnType<typeof splitStreamingThinkingChunks> | null = null
  let frozeFirstChunk: string | undefined

  for (const d of deltas) {
    acc += d
    protoCache = resolveStreamingThinkingSegments(acc, true, protoCache)
    assert.deepEqual(
      protoCache.segments,
      splitPhiProtocolSegments(acc, { settled: false }),
      'incremental streaming protocol cache must match full-pass splitPhiProtocolSegments'
    )
    const firstText = protoCache.segments[0]?.kind === 'text' ? protoCache.segments[0].text : ''
    if (firstText) {
      const nextChunks = splitStreamingThinkingChunks(
        firstText,
        chunkCache,
        512,
        1024,
        chunkCache !== null
      )
      if (nextChunks.frozenChunks.length > 0) {
        if (frozeFirstChunk === undefined) {
          frozeFirstChunk = nextChunks.frozenChunks[0]
        } else {
          assert.equal(
            nextChunks.frozenChunks[0],
            frozeFirstChunk,
            'frozen prefix chunk reference must remain stable across subsequent appends'
          )
        }
      }
      // Verify no lone UTF-16 surrogates in any chunk (including unbroken emoji hard-cuts)
      for (const ch of nextChunks.chunks) {
        assert.equal(
          ch,
          ch.toWellFormed(),
          'hard-cut thinking chunk must never split surrogate pairs'
        )
      }
      chunkCache = nextChunks
    }
  }

  // Settlement transition (`isRunning = false`) and compacted replacement (`message_end`)
  const settled = resolveStreamingThinkingSegments(acc, false, protoCache)
  assert.deepEqual(settled.segments, splitPhiProtocolSegments(acc, { settled: true }))
  const compactedReplacement =
    'HEAD\n\n[... truncated after 60000 chars (excessive thinking) ...]\n\nTAIL'
  const resetChunks = splitStreamingThinkingChunks(
    compactedReplacement,
    chunkCache,
    512,
    1024,
    false
  )
  assert.deepEqual(resetChunks.chunks, [compactedReplacement])
})

test('StreamingWireEncoder preserves compacted thinking_end and interruption flags across Desktop and legacy wire while omitting unmodified content', () => {
  // 1. Normal unmodified stream: thinking_end content matches concatenated deltas -> omitted on compact wire
  const normalEncoder = new StreamingWireEncoder()
  const normalAcc = new StreamingMessageAccumulator()
  const startWire = normalEncoder.encode({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'start',
      partial: { role: 'assistant', content: [], timestamp: 100 }
    }
  })
  normalAcc.projectForDesktop(startWire)
  normalAcc.projectForDesktop(
    normalEncoder.encode({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 }
    })
  )
  normalAcc.projectForDesktop(
    normalEncoder.encode({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'alpha ' }
    })
  )
  normalAcc.projectForDesktop(
    normalEncoder.encode({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'beta' }
    })
  )
  const normalEndWire = normalEncoder.encode({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'alpha beta' }
  }) as { assistantMessageEvent: Record<string, unknown> }
  assert.equal(
    'content' in normalEndWire.assistantMessageEvent,
    false,
    'unmodified thinking_end must still omit redundant content over kernel wire'
  )
  const normalProjected = normalAcc.projectForDesktop(normalEndWire) as {
    assistantMessageEvent: { content: string }
  }
  assert.equal(normalProjected.assistantMessageEvent.content, 'alpha beta')

  // 2. Interrupted runaway thinking stream: compacted thinking_end differs from 60KB deltas
  const loopEncoder = new StreamingWireEncoder()
  const desktopAcc = new StreamingMessageAccumulator()
  const legacyAcc = new StreamingMessageAccumulator()
  const route = (raw: Record<string, unknown>): { desktop: unknown; legacy: unknown } => {
    const wire = loopEncoder.encode(raw as never)
    return {
      desktop: desktopAcc.projectForDesktop(wire),
      legacy: legacyAcc.expandForLegacyWire(wire)
    }
  }

  route({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'start',
      partial: { role: 'assistant', content: [], timestamp: 200 }
    }
  })
  route({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 }
  })
  for (let i = 0; i < 600; i += 1) {
    route({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: `Runaway chunk ${i}: ${'x'.repeat(85)}\n`
      }
    })
  }

  const compacted =
    'Runaway chunk 0...\n\n[... truncated after 60000 chars (excessive thinking) ...]\n\n...tail'
  const finalInterruptedMsg = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: compacted, duration: 120_000 },
      { type: 'redactedThinking', data: '' }
    ],
    stopReason: 'stop',
    timestamp: 300,
    [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true,
    [PHI_THINKING_RECOVERY_CLAMP_FIELD]: true
  }

  const endRouted = route({
    type: 'message_update',
    message: finalInterruptedMsg,
    assistantMessageEvent: {
      type: 'thinking_end',
      contentIndex: 0,
      content: compacted,
      partial: finalInterruptedMsg
    }
  })
  assert.equal(
    (endRouted.desktop as { assistantMessageEvent: { content: string } }).assistantMessageEvent
      .content,
    compacted,
    'Desktop StreamingMessageAccumulator must receive compacted thinking_end content, not 60KB raw deltas'
  )

  const doneRouted = route({
    type: 'message_update',
    message: finalInterruptedMsg,
    assistantMessageEvent: {
      type: 'done',
      reason: 'stop',
      message: finalInterruptedMsg
    }
  })
  const legacyDoneMsg = (
    doneRouted.legacy as {
      message: Record<string, unknown> & { content: Array<{ thinking?: string }> }
    }
  ).message
  assert.equal(legacyDoneMsg.content[0]?.thinking, compacted)
  assert.equal(isThinkingLoopInterruptedMessage(legacyDoneMsg), true)
  assert.equal(isThinkingRecoveryClampApplied(legacyDoneMsg), true)
})

test('recoveryClampApplied survives JSON/shallow-clone boundaries and ThinkingLoopDetector records uniform elapsedMs', () => {
  let clock = 1_000
  const charCapDetector = new ThinkingLoopDetector({
    maxPureThinkingChars: 500,
    now: () => clock
  })
  charCapDetector.markThinkingStarted()
  clock = 4_250
  const charHit = charCapDetector.feed('a'.repeat(520))
  assert.equal(charHit?.reason, 'excessive_thinking')
  assert.equal(charHit?.elapsedMs, 3_250)

  clock = 10_000
  const repDetector = new ThinkingLoopDetector({
    minCharsForRepetitionCheck: 400,
    checkIntervalChars: 100,
    windowChars: 2_000,
    minSegmentChars: 40,
    minSegmentsInWindow: 6,
    maxSegmentRepeats: 4,
    minTailBytesForCompressionCheck: 1_000_000,
    now: () => clock
  })
  repDetector.markThinkingStarted()
  clock = 15_500
  const repeatedSentence =
    'Wait let me reconsider whether omicwas ctcisQTL requires a managed R environment.\n'
  const repHit = repDetector.feed(repeatedSentence.repeat(10))
  assert.equal(repHit?.reason, 'repetitive_loop')
  assert.equal(repHit?.elapsedMs, 5_500)

  // Clone & RPC roundtrip resilience for recoveryClampApplied + WeakMap preservation
  const msg: Record<string, unknown> = {
    role: 'assistant',
    stopReason: 'stop',
    content: [
      { type: 'thinking', thinking: 'compacted excerpt' },
      { type: 'redactedThinking', data: '' }
    ],
    [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
  }
  recordThinkingLoopInterruption(msg, {
    detection: { reason: 'excessive_thinking', totalChars: 6_000, elapsedMs: 12_000 },
    excerpt: 'compacted excerpt'
  })
  recordThinkingRecoveryMeta(msg, {
    recoveryClampApplied: true,
    recoveryDowngraded: true,
    originalReasoning: 'high',
    effectiveReasoning: 'low'
  })

  // 1. stripSyntheticRedactedThinkingFromMessages shallow clone keeps both WeakMaps AND stamp
  const contextMessages = [msg]
  assert.equal(stripSyntheticRedactedThinkingFromMessages(contextMessages), true)
  assert.notEqual(contextMessages[0], msg)
  assert.equal(isThinkingRecoveryClampApplied(contextMessages[0]), true)
  assert.equal(getThinkingRecoveryMeta(contextMessages[0])?.effectiveReasoning, 'low')
  assert.equal(getThinkingLoopInterruption(contextMessages[0])?.detection.totalChars, 6_000)

  // 2. JSON roundtrip (simulating SSH RPC wire) still stops immediately in execution-harness
  const jsonRoundtripped = JSON.parse(JSON.stringify(msg)) as Record<string, unknown>
  assert.equal(getThinkingRecoveryMeta(jsonRoundtripped), undefined)
  assert.equal(isThinkingRecoveryClampApplied(jsonRoundtripped), true)

  let sessionStopHandler: ((event: unknown, ctx?: unknown) => unknown) | undefined
  const harnessFactory = createExecutionHarnessExtension()
  harnessFactory({
    on(eventName: string, handler: (event: unknown, ctx?: unknown) => unknown) {
      if (eventName === 'session_stop') sessionStopHandler = handler
    }
  } as never)
  assert.ok(sessionStopHandler)
  const stopResult = sessionStopHandler(
    {
      last_assistant_message: jsonRoundtripped,
      signal: new AbortController().signal
    },
    { agent: { kind: 'main' } }
  )
  assert.equal(
    stopResult,
    undefined,
    'execution-harness must stop immediately after a JSON-roundtripped recovery-clamped failure'
  )
})

test('live agentEventReducer (standard & segmented), persistSessionEvent, and intervalMs=0 StreamingEventCoalescer handle thinking_end compaction and delta stripping', () => {
  // 1. StreamingEventCoalescer with intervalMs: 0 still strips O(N^2) message/partial content
  const zeroIntervalFrames: Array<Record<string, unknown>> = []
  const coalescer = new StreamingEventCoalescer({
    intervalMs: 0,
    onEmit: (frame) => zeroIntervalFrames.push(frame)
  })
  const giantThinking = 'x'.repeat(50_000)
  const uncompactedPayload: Record<string, unknown> = {
    type: 'message_update',
    phiSessionId: 'phi-zero',
    runId: 'run-zero',
    message: {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: giantThinking }]
    },
    assistantMessageEvent: {
      type: 'thinking_delta',
      contentIndex: 0,
      delta: 'tail',
      partial: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: giantThinking }]
      }
    }
  }
  coalescer.publish(uncompactedPayload, 'phi-zero')
  assert.equal(zeroIntervalFrames.length, 1)
  assert.ok(
    serialize(uncompactedPayload).byteLength / serialize(zeroIntervalFrames[0]).byteLength > 80,
    'intervalMs=0 coalescer must still compact O(accumulated) partial/message content'
  )

  // 2. Standard & 16,384+ segmented reducer immediately replace live uncompacted deltas on compacted thinking_end
  const compactedText = 'HEAD\n\n[... truncated after 60000 chars ...]\n\nTAIL'
  const updateSeq = [
    {
      type: 'message_start',
      createdAt: '2026-12-25T05:00:00.000Z',
      message: { role: 'assistant', content: [] }
    },
    {
      type: 'message_update',
      createdAt: '2026-12-25T05:00:00.000Z',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 }
    },
    {
      type: 'message_update',
      createdAt: '2026-12-25T05:00:10.000Z',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'RAW_UNCOMPACTED_60KB_STREAM'
      }
    },
    {
      type: 'message_update',
      createdAt: '2026-12-25T05:00:30.000Z',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'thinking_end',
        contentIndex: 0,
        content: compactedText
      }
    }
  ] as Parameters<typeof reduceAgentEventBatch>[1]

  const stdReduced = reduceAgentEventBatch(createAgentEventReducerState(), updateSeq)
  const stdThinking = stdReduced.messages.find((m) => m.role === 'thinking')
  assert.equal(stdThinking?.content, compactedText)
  assert.equal(stdThinking && 'durationMs' in stdThinking ? stdThinking.durationMs : 0, 30_000)

  const largeHistory = Array.from({ length: 16_400 }, (_, idx) =>
    idx === 16_399
      ? ({ id: 'u-tail', role: 'user', content: 'Analyze QTL' } as const)
      : ({ id: `u-${idx}`, role: 'assistant', content: `msg ${idx}` } as const)
  )
  const segReduced = reduceAgentEventBatch(
    createAgentEventReducerState(largeHistory as never, 20_000),
    updateSeq
  )
  const segTail = segReduced.messages.at(-1)
  assert.equal(segTail?.role, 'thinking')
  assert.equal(segTail?.content, compactedText)
  assert.equal(segTail && 'durationMs' in segTail ? segTail.durationMs : 0, 30_000)

  // 3. persistSessionEvent updates run.thinkingBlocks on thinking_end even before message_end
  const run: SessionEventPersistenceRun = {
    phiSessionId: 'phi-end-sync',
    runId: 'run-end-sync',
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  }
  const deps: SessionEventPersistenceDeps = {
    storage: {
      appendSessionEvent: (_sid, event) => ({
        ...event,
        id: 'ev-1',
        sessionId: 'phi-end-sync',
        seq: 1,
        createdAt: event.createdAt ?? '2026-12-25T05:00:30.000Z'
      }),
      persistToolOutput: () => ({
        outputPreview: '',
        outputBytes: 0,
        truncated: false
      }),
      toolOutputInlineLimit: 4096
    },
    shared: {
      createdAtFromSummary: (s) =>
        typeof s.createdAt === 'string' ? { createdAt: s.createdAt } : {},
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (v) => v
    }
  }
  for (const ev of updateSeq) {
    persistSessionEvent(run, ev as unknown as Parameters<typeof persistSessionEvent>[1], deps)
  }
  assert.equal(run.thinkingBlocks.get(0), compactedText)
})

test('toJsonSafe fast path, resolveStreamingMarkdownBlocks incremental O(tail), splitStructuredJsonSegments, and remote block path caching preserve exact parity', () => {
  // 1. toJsonSafe parity across edge-case JS types
  const referenceJsonSafe = (v: unknown): unknown =>
    JSON.parse(
      JSON.stringify(v, (_k, item) => {
        if (typeof item === 'bigint') return item.toString()
        if (typeof item === 'function') return undefined
        return item
      })
    )
  const fixtures: unknown[] = [
    null,
    'hello',
    42,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    true,
    99n,
    {
      type: 'message_update',
      streamingWire: 1,
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'abc' }
    },
    {
      keep: 'ok',
      dropUndef: undefined,
      dropFn: () => 1,
      dropSym: Symbol('x'),
      arr: [1, undefined, () => 2, Symbol('y'), Number.NaN, 'z']
    },
    {
      big: 12345678901234567890n,
      err: new Error('boom'),
      when: new Date('2026-12-25T00:00:00.000Z'),
      custom: {
        raw: 1,
        toJSON() {
          return { serialized: true }
        }
      }
    }
  ]
  for (const sample of fixtures) {
    assert.deepEqual(toJsonSafe(sample), referenceJsonSafe(sample))
  }

  // 2. Incremental O(active_tail) Markdown streaming block splitting parity + reference stability
  const streamChunks = [
    '# Differential QTL Report\n\n',
    ...Array.from(
      { length: 30 },
      (_, idx) =>
        `Paragraph ${idx}: analyzing cis-mQTL locus chr${(idx % 22) + 1}:${100_000 + idx * 500} in \`results/qtl_${idx}.tsv\`.\n\n`
    ),
    '```r\nfit <- lm(y ~ genotype + cell_type)\nsummary(fit)\n```\n\n',
    'Final summary with remote file `src/pipeline.nf`.\n\nNext steps: Review `results/qtl_0.tsv`.'
  ]
  let mdAcc = ''
  let mdState: ReturnType<typeof resolveStreamingMarkdownBlocks> | null = null
  let firstFrozenBlockRef: string | undefined
  for (const chunk of streamChunks) {
    mdAcc += chunk
    mdState = resolveStreamingMarkdownBlocks(mdAcc, mdState)
    assert.deepEqual(
      mdState.blocks,
      splitMarkdownStreamingBlocks(mdAcc),
      'incremental resolveStreamingMarkdownBlocks must match full splitMarkdownStreamingBlocks on every frame'
    )
    if (mdState.frozenBlocks.length > 0) {
      if (firstFrozenBlockRef === undefined) {
        firstFrozenBlockRef = mdState.frozenBlocks[0]
      } else {
        assert.equal(
          mdState.frozenBlocks[0],
          firstFrozenBlockRef,
          'committed prefix Markdown block string reference must stay stable'
        )
      }
    }
  }

  // Appending a late reference-link definition must cleanly fall back to single-block [doc]
  const withLateRefDef = `${mdAcc}\n\n[locus]: https://example.org/qtl\n`
  const fallbackState = resolveStreamingMarkdownBlocks(withLateRefDef, mdState)
  assert.deepEqual(fallbackState.blocks, [withLateRefDef])
  assert.equal(fallbackState.hasCrossBlockDep, true)

  // 3. Per-block remote path reference caching & reference stability
  const remoteCtx = {
    hostAlias: 'hpc-gpu',
    canonicalRoot: '/work/qtl',
    existsByPath: new Map<string, 'file' | 'directory'>([['/work/qtl/src/pipeline.nf', 'file']])
  }
  const refs1 = resolveMarkdownPathReferences({
    text: mdAcc,
    blocks: mdState!.blocks,
    cwd: '/work/qtl',
    remoteProject: remoteCtx as never,
    previous: EMPTY_MARKDOWN_PATH_REFERENCES
  })
  const refs2 = resolveMarkdownPathReferences({
    text: `${mdAcc} extra prose`,
    blocks: [...mdState!.blocks.slice(0, -1), `${mdState!.blocks.at(-1)} extra prose`],
    cwd: '/work/qtl',
    remoteProject: remoteCtx as never,
    previous: refs1
  })
  assert.equal(refs2, refs1, 'unchanged path references must preserve exact array reference')

  // 4. Zero-allocation fast paths on structuredJson & stripSuggestedNextActionFromText
  assert.deepEqual(
    splitStructuredJsonSegments('Pure markdown report\n\n```python\nx = {1: 2}\n```'),
    [{ kind: 'markdown', text: 'Pure markdown report\n\n```python\nx = {1: 2}\n```' }]
  )
  assert.equal(
    stripSuggestedNextActionFromText(mdAcc).includes('Next steps:'),
    false,
    'trailing suggested next action must still be stripped when hint keyword is present'
  )
  const plainNoHint = 'Pure scientific output without any suggestion trailer.\n'.repeat(50)
  assert.equal(stripSuggestedNextActionFromText(plainNoHint), plainNoHint)
})

test('resolveAdaptivePureThinkingChars scales with effective output budget, remaining context, and reasoning level', () => {
  assert.equal(DEFAULT_THINKING_LOOP_OPTIONS.maxPureThinkingMs, 900_000)
  assert.equal(DEFAULT_THINKING_LOOP_OPTIONS.maxPureThinkingIdleMs, 120_000)
  assert.equal(RECOVERY_CLAMP_THINKING_LOOP_OPTIONS.maxPureThinkingMs, 300_000)
  assert.equal(RECOVERY_CLAMP_THINKING_LOOP_OPTIONS.maxPureThinkingIdleMs, 60_000)

  const qwenLocalModel = {
    id: 'qwen4-35b-a3b-mlx-imprint',
    contextWindow: 262_144,
    maxTokens: 32_768
  }
  const highBudget = resolveAdaptivePureThinkingChars(
    qwenLocalModel,
    { messages: [{ role: 'user', content: 'Analyze chimeric junctions.' }] },
    { reasoning: 'high' }
  )
  const mediumBudget = resolveAdaptivePureThinkingChars(
    qwenLocalModel,
    { messages: [{ role: 'user', content: 'Analyze chimeric junctions.' }] },
    { reasoning: 'medium' }
  )
  const lowBudget = resolveAdaptivePureThinkingChars(
    qwenLocalModel,
    { messages: [{ role: 'user', content: 'Analyze chimeric junctions.' }] },
    { reasoning: 'low' }
  )
  assert.equal(highBudget, Math.round(32_768 * 0.75 * 3.5))
  assert.ok(highBudget! > mediumBudget! && mediumBudget! > lowBudget!)

  // Near-full context window shrinks thinking budget to remaining context
  const tightBudget = resolveAdaptivePureThinkingChars(
    qwenLocalModel,
    {
      messages: [
        {
          role: 'assistant',
          usage: { input: 250_000, cacheRead: 0, cacheWrite: 0, output: 5_000 },
          content: [{ type: 'text', text: 'prior analysis' }]
        },
        { role: 'user', content: 'Continue' }
      ]
    },
    { reasoning: 'high' }
  )
  assert.ok(tightBudget !== undefined && tightBudget < 25_000 && tightBudget >= 15_000)

  // Very large output cap clamps to MAX_ADAPTIVE_PURE_THINKING_CHARS
  assert.equal(
    resolveAdaptivePureThinkingChars(
      { contextWindow: 1_000_000, maxTokens: 128_000 },
      { messages: [] },
      { reasoning: 'high' }
    ),
    MAX_ADAPTIVE_PURE_THINKING_CHARS
  )

  // Nearly exhausted context clamps to MIN_ADAPTIVE_PURE_THINKING_CHARS
  assert.equal(
    resolveAdaptivePureThinkingChars(
      { contextWindow: 32_000, maxTokens: 16_000 },
      {
        messages: [
          {
            role: 'assistant',
            usage: { input: 31_000, cacheRead: 0, cacheWrite: 0, output: 500 },
            content: [{ type: 'text', text: 'full' }]
          }
        ]
      },
      { reasoning: 'high' }
    ),
    MIN_ADAPTIVE_PURE_THINKING_CHARS
  )

  // Unknown model metadata returns undefined so static fallback applies
  assert.equal(
    resolveAdaptivePureThinkingChars({}, { messages: [] }, { reasoning: 'high' }),
    undefined
  )
})

bunTest(
  'createThinkingLoopGuardStreamFn applies adaptive context budget by default and interrupts stalled delta streams via idle timeout',
  async () => {
    const { createThinkingLoopGuardStreamFn } =
      await import('../src/main/agent/engine/phi-extension/lib/thinking-loop-stream')
    type GuardStreamFn = ReturnType<typeof createThinkingLoopGuardStreamFn>

    const tightModel = {
      id: 'tight-context-model',
      api: 'openai-completions',
      provider: 'custom',
      contextWindow: 32_000,
      maxTokens: 16_000
    } as unknown as Parameters<GuardStreamFn>[0]

    // 1. Default options (no test-only maxPureThinkingChars override): near-full context tightens
    //    adaptive cap to ~13,125 chars instead of waiting for static 60,000 chars.
    const defaultGuarded = createThinkingLoopGuardStreamFn((_m, _ctx, opts) => {
      const partial = {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '' }],
        api: tightModel.api,
        provider: tightModel.provider,
        model: tightModel.id,
        usage: {
          input: 27_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 27_000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: 'stop',
        timestamp: Date.now()
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'thinking_start', contentIndex: 0, partial }
          for (let i = 0; i < 400; i += 1) {
            if (opts?.signal?.aborted) return
            const delta = `Unique analysis step ${i} checking locus chr${(i % 22) + 1}:${10_000 + i * 73} delta=${(i * 19) % 97}.\n`
            yield { type: 'thinking_delta', contentIndex: 0, delta, partial }
          }
          yield { type: 'done', reason: 'stop', message: partial }
        },
        async result() {
          return partial
        }
      } as unknown as ReturnType<GuardStreamFn>
    })

    const tightResult = await defaultGuarded(
      tightModel,
      {
        messages: [
          {
            role: 'assistant',
            usage: { input: 26_000, cacheRead: 0, cacheWrite: 0, output: 1_000 },
            content: [{ type: 'text', text: 'Previous turn' }]
          },
          { role: 'user', content: 'Continue' }
        ]
      } as Parameters<GuardStreamFn>[1],
      { reasoning: 'high' } as Parameters<GuardStreamFn>[2]
    ).result()

    assert.equal(isThinkingLoopInterruptedMessage(tightResult), true)
    const tightMeta = getThinkingLoopInterruption(tightResult)
    assert.equal(tightMeta?.detection.reason, 'excessive_thinking')
    assert.ok(
      tightMeta &&
        tightMeta.detection.totalChars >= 12_000 &&
        tightMeta.detection.totalChars < 16_000,
      `expected adaptive cap near 13,125 chars, got ${tightMeta?.detection.totalChars}`
    )

    // 2. Idle stall timeout interrupts when thinking_delta stops arriving, even while maxPureThinkingMs is large
    const stalledGuard = createThinkingLoopGuardStreamFn(
      (_m, _ctx, opts) => {
        const partial = {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '' }],
          api: tightModel.api,
          provider: tightModel.provider,
          model: tightModel.id,
          usage: {
            input: 100,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 100,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          },
          stopReason: 'stop',
          timestamp: Date.now()
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'thinking_start', contentIndex: 0, partial }
            yield { type: 'thinking_delta', contentIndex: 0, delta: 'Initial thought...', partial }
            await new Promise<void>((resolve) => {
              opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
          async result() {
            return partial
          }
        } as unknown as ReturnType<GuardStreamFn>
      },
      { maxPureThinkingMs: 10_000, maxPureThinkingIdleMs: 40 }
    )
    const stalledResult = await stalledGuard(tightModel, {
      messages: []
    } as Parameters<GuardStreamFn>[1]).result()
    assert.equal(isThinkingLoopInterruptedMessage(stalledResult), true)
    assert.equal(
      getThinkingLoopInterruption(stalledResult)?.detection.reason,
      'thinking_stream_stalled'
    )

    // 3. Steady thinking_delta stream resets idle timer and completes normally beyond idle threshold
    const steadyGuard = createThinkingLoopGuardStreamFn(
      () => {
        const partial = {
          role: 'assistant',
          content: [{ type: 'text', text: 'Completed after steady thinking.' }],
          api: tightModel.api,
          provider: tightModel.provider,
          model: tightModel.id,
          usage: {
            input: 100,
            output: 50,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 150,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          },
          stopReason: 'stop',
          timestamp: Date.now()
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'thinking_start', contentIndex: 0, partial }
            for (let i = 0; i < 4; i += 1) {
              yield {
                type: 'thinking_delta',
                contentIndex: 0,
                delta: `Steady reasoning chunk ${i}.\n`,
                partial
              }
              await new Promise<void>((resolve) => setTimeout(resolve, 25))
            }
            yield { type: 'thinking_end', contentIndex: 0, content: 'done', partial }
            yield {
              type: 'text_delta',
              contentIndex: 1,
              delta: 'Completed after steady thinking.',
              partial
            }
            yield { type: 'done', reason: 'stop', message: partial }
          },
          async result() {
            return partial
          }
        } as unknown as ReturnType<GuardStreamFn>
      },
      { maxPureThinkingMs: 10_000, maxPureThinkingIdleMs: 60 }
    )
    const steadyResult = await steadyGuard(tightModel, {
      messages: []
    } as Parameters<GuardStreamFn>[1]).result()
    assert.equal(isThinkingLoopInterruptedMessage(steadyResult), false)
  }
)
