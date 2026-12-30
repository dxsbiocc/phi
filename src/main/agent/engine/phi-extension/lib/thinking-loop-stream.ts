import { AssistantMessageEventStream } from '@oh-my-pi/pi-ai/utils/event-stream'
import type { StreamFn } from '@oh-my-pi/pi-agent-core'
import type { AssistantMessage, AssistantMessageEvent } from '@oh-my-pi/pi-ai'
import {
  PHI_THINKING_LOOP_INTERRUPTED_FIELD,
  RECOVERY_CLAMP_THINKING_LOOP_OPTIONS,
  ThinkingLoopDetector,
  compactMessageThinkingOnLoop,
  contextHasThinkingRecoveryClampMarker,
  downgradeReasoningForRecovery,
  isStrictNoThinkingRecoveryDowngradeEnv,
  recordThinkingLoopInterruption,
  recordThinkingRecoveryMeta,
  resolveAdaptivePureThinkingChars,
  type ThinkingLoopDetection,
  type ThinkingLoopDetectorOptions,
  type ThinkingRecoveryMeta
} from './thinking-loop-guard'
import { prepareThinkingLoopWireMessages } from './thinking-loop-distill'

export interface ThinkingLoopStreamOptions extends ThinkingLoopDetectorOptions {
  /**
   * When false (or when `PHI_DISABLE_THINKING_RECOVERY_DOWNGRADE=1`), one-shot
   * recovery turns still clamp thinking duration/chars but never alter `reasoning`.
   */
  readonly allowRecoveryDowngrade?: boolean
}

function hasActionableAssistantContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (!block || typeof block !== 'object') continue
    if (block.type === 'toolCall' || block.type === 'image') return true
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      return true
    }
  }
  return false
}

function isContextWindowNearExhaustion(
  model: Parameters<StreamFn>[0],
  usage: AssistantMessage['usage'] | undefined
): boolean {
  const contextWindow = (model as { contextWindow?: unknown }).contextWindow
  if (typeof contextWindow !== 'number' || contextWindow <= 0 || !usage) return false
  const occupied =
    (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.output ?? 0)
  return occupied >= contextWindow * 0.8
}

function isPureThinkingLengthStopWithoutWindowExhaustion(
  event: Extract<AssistantMessageEvent, { type: 'done' }>,
  model: Parameters<StreamFn>[0],
  hasActionableOutput: boolean
): boolean {
  if (hasActionableOutput) return false
  const stopReason = String(event.message?.stopReason ?? event.reason)
  if (stopReason !== 'length' && stopReason !== 'max_tokens' && String(event.reason) !== 'length') {
    return false
  }
  if (hasActionableAssistantContent(event.message?.content)) return false
  return !isContextWindowNearExhaustion(model, event.message?.usage)
}

function buildInterruptedAssistantMessage(params: {
  partial: AssistantMessage | undefined
  model: Parameters<StreamFn>[0]
  compactedThinking: string
  detection: ThinkingLoopDetection
  recoveryMeta?: ThinkingRecoveryMeta
  elapsedMs?: number
  preLoopPrefix?: string
}): AssistantMessage {
  const { partial, model, compactedThinking, detection, recoveryMeta, elapsedMs, preLoopPrefix } =
    params
  const base: AssistantMessage = partial
    ? { ...partial }
    : {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: 'stop',
        timestamp: Date.now()
      }

  // Intentionally construct a fresh, unsigned thinking block (stripping any
  // provider-specific thinkingSignature / itemId / summary) so mutating the
  // text never causes Anthropic/Gemini/Responses 400 signature mismatches on
  // the subsequent turn.
  // An inert `{ type: 'redactedThinking', data: '' }` sentinel prevents OMP's
  // built-in `isEmptyAssistantStop` / `isUnexpectedStopCandidate` from deleting
  // the turn or running 3 unclamped retries ahead of Phi's `session_stop` harness,
  // and is stripped before any provider replay.
  const durationMs =
    elapsedMs !== undefined && Number.isFinite(elapsedMs)
      ? Math.max(0, Math.round(elapsedMs))
      : detection.elapsedMs !== undefined && Number.isFinite(detection.elapsedMs)
        ? Math.max(0, Math.round(detection.elapsedMs))
        : undefined
  const finalMessage: AssistantMessage & { [PHI_THINKING_LOOP_INTERRUPTED_FIELD]?: true } = {
    ...base,
    content: [
      {
        type: 'thinking' as const,
        thinking: compactedThinking,
        ...(durationMs !== undefined ? { duration: durationMs } : {})
      },
      {
        type: 'redactedThinking' as const,
        data: ''
      }
    ],
    stopReason: 'stop',
    [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
  }
  recordThinkingLoopInterruption(finalMessage, {
    detection,
    excerpt: compactedThinking,
    ...(preLoopPrefix ? { preLoopPrefix } : {})
  })
  if (recoveryMeta) {
    recordThinkingRecoveryMeta(finalMessage, recoveryMeta)
  }
  return finalMessage
}

function resolveEffectiveDetectorOptions(
  base: ThinkingLoopStreamOptions | undefined,
  isRecoveryClamp: boolean,
  adaptiveMaxPureThinkingChars: number | undefined
): ThinkingLoopDetectorOptions | undefined {
  const withAdaptive: ThinkingLoopDetectorOptions | undefined =
    base?.maxPureThinkingChars !== undefined || adaptiveMaxPureThinkingChars === undefined
      ? base
      : { ...base, maxPureThinkingChars: adaptiveMaxPureThinkingChars }
  if (!isRecoveryClamp) return withAdaptive
  const clamp = RECOVERY_CLAMP_THINKING_LOOP_OPTIONS
  const minOr = (a: number | undefined, b: number): number =>
    typeof a === 'number' && Number.isFinite(a) && a > 0 ? Math.min(a, b) : b
  return {
    ...withAdaptive,
    minCharsForRepetitionCheck: minOr(
      withAdaptive?.minCharsForRepetitionCheck,
      clamp.minCharsForRepetitionCheck
    ),
    checkIntervalChars: minOr(withAdaptive?.checkIntervalChars, clamp.checkIntervalChars),
    windowChars: minOr(withAdaptive?.windowChars, clamp.windowChars),
    maxPureThinkingChars: minOr(withAdaptive?.maxPureThinkingChars, clamp.maxPureThinkingChars),
    maxPureThinkingMs: minOr(withAdaptive?.maxPureThinkingMs, clamp.maxPureThinkingMs),
    maxPureThinkingIdleMs: minOr(withAdaptive?.maxPureThinkingIdleMs, clamp.maxPureThinkingIdleMs)
  }
}

function resolveRecoveryTurnOptions(
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  detectorOptions: ThinkingLoopStreamOptions | undefined
): {
  effectiveDetectorOptions: ThinkingLoopDetectorOptions | undefined
  recoveryMeta: ThinkingRecoveryMeta | undefined
  upstreamOptions: Parameters<StreamFn>[2]
} {
  if (context && typeof context === 'object' && Array.isArray(context.messages)) {
    // Sanitize wire messages BEFORE checking trailing recovery clamp markers so
    // an unpruned pure-thinking assistant turn never masks an active Stage-2 clamp.
    // Mutates `context.messages` in place to preserve OMP's `#promptCacheDispatch` WeakMap key.
    prepareThinkingLoopWireMessages(context.messages)
  }
  const isRecoveryClamp = contextHasThinkingRecoveryClampMarker(context)
  if (!isRecoveryClamp) {
    const adaptiveMaxChars = resolveAdaptivePureThinkingChars(model, context, options)
    return {
      effectiveDetectorOptions: resolveEffectiveDetectorOptions(
        detectorOptions,
        false,
        adaptiveMaxChars
      ),
      recoveryMeta: undefined,
      upstreamOptions: options
    }
  }
  const allowDowngrade =
    detectorOptions?.allowRecoveryDowngrade ?? !isStrictNoThinkingRecoveryDowngradeEnv()
  const currentReasoning = (options as Record<string, unknown> | undefined)?.reasoning
  const downgrade = allowDowngrade
    ? downgradeReasoningForRecovery(currentReasoning, model)
    : {
        downgraded: false,
        ...(typeof currentReasoning === 'string'
          ? { originalReasoning: currentReasoning, effectiveReasoning: currentReasoning }
          : {})
      }
  const recoveryMeta: ThinkingRecoveryMeta = {
    recoveryClampApplied: true,
    recoveryDowngraded: downgrade.downgraded,
    ...(downgrade.originalReasoning !== undefined
      ? { originalReasoning: downgrade.originalReasoning }
      : {}),
    ...(downgrade.effectiveReasoning !== undefined
      ? { effectiveReasoning: downgrade.effectiveReasoning }
      : {})
  }
  const upstreamOptions =
    downgrade.downgraded && downgrade.effectiveReasoning
      ? ({ ...options, reasoning: downgrade.effectiveReasoning } as typeof options)
      : options
  const adaptiveMaxChars = resolveAdaptivePureThinkingChars(model, context, upstreamOptions)
  const effectiveDetectorOptions = resolveEffectiveDetectorOptions(
    detectorOptions,
    true,
    adaptiveMaxChars
  )
  return { effectiveDetectorOptions, recoveryMeta, upstreamOptions }
}

function isActionableStreamEvent(event: AssistantMessageEvent): boolean {
  return (
    (event.type === 'text_delta' && event.delta.trim().length > 0) ||
    (event.type === 'text_end' && event.content.trim().length > 0) ||
    event.type === 'image_end' ||
    event.type === 'toolcall_start' ||
    event.type === 'toolcall_delta' ||
    event.type === 'toolcall_end'
  )
}

function buildLengthStopCompaction(
  event: Extract<AssistantMessageEvent, { type: 'done' }>,
  detector: ThinkingLoopDetector,
  effectiveDetectorOptions: ThinkingLoopDetectorOptions | undefined
): { detection: ThinkingLoopDetection; compacted: string; elapsed: number | undefined } {
  const elapsed = detector.elapsedMs
  if (detector.totalChars > 0) {
    const detection: ThinkingLoopDetection = {
      reason: 'pure_thinking_max_tokens',
      totalChars: detector.totalChars,
      ...(elapsed !== undefined ? { elapsedMs: elapsed } : {})
    }
    return {
      detection,
      compacted: detector.buildCompactedExcerpt(detection, effectiveDetectorOptions),
      elapsed
    }
  }
  const fallback = compactMessageThinkingOnLoop(
    event.message,
    (totalChars) => ({
      reason: 'pure_thinking_max_tokens',
      totalChars,
      ...(elapsed !== undefined ? { elapsedMs: elapsed } : {})
    }),
    effectiveDetectorOptions
  )
  return { ...fallback, elapsed }
}

function emitInterruptedCompletion(params: {
  out: AssistantMessageEventStream
  openThinkingIndex: number | undefined
  partial: AssistantMessage | undefined
  model: Parameters<StreamFn>[0]
  compactedThinking: string
  detection: ThinkingLoopDetection
  recoveryMeta: ThinkingRecoveryMeta | undefined
  elapsedMs: number | undefined
  preLoopPrefix: string | undefined
}): void {
  const finalMessage = buildInterruptedAssistantMessage(params)
  if (params.openThinkingIndex !== undefined) {
    params.out.push({
      type: 'thinking_end',
      contentIndex: params.openThinkingIndex,
      content: params.compactedThinking,
      partial: finalMessage
    })
  }
  params.out.push({
    type: 'done',
    reason: 'stop',
    message: finalMessage
  })
  params.out.end(finalMessage)
}

function updateOpenThinkingIndex(
  event: AssistantMessageEvent,
  current: number | undefined
): number | undefined {
  if (event.type === 'thinking_start' || event.type === 'thinking_delta') return event.contentIndex
  if (event.type === 'thinking_end') return undefined
  return current
}

async function finalizeUninterruptedStream(
  inner: Awaited<ReturnType<StreamFn>>,
  out: AssistantMessageEventStream,
  recoveryMeta: ThinkingRecoveryMeta | undefined
): Promise<void> {
  let finalResult: AssistantMessage | undefined
  try {
    finalResult = await inner.result()
  } catch (resultError) {
    out.fail(resultError)
    return
  }
  if (finalResult) {
    if (recoveryMeta) recordThinkingRecoveryMeta(finalResult, recoveryMeta)
    out.end(finalResult)
  } else {
    out.end()
  }
}

async function runThinkingLoopGuardPump(params: {
  out: AssistantMessageEventStream
  upstream: StreamFn
  model: Parameters<StreamFn>[0]
  context: Parameters<StreamFn>[1]
  upstreamOptions: Parameters<StreamFn>[2]
  effectiveDetectorOptions: ThinkingLoopDetectorOptions | undefined
  recoveryMeta: ThinkingRecoveryMeta | undefined
  controller: AbortController
  callerSignal: AbortSignal | undefined
  onCallerAbort: () => void
}): Promise<void> {
  const {
    out,
    upstream,
    model,
    context,
    upstreamOptions,
    effectiveDetectorOptions,
    recoveryMeta,
    controller,
    callerSignal,
    onCallerAbort
  } = params
  let iterator: AsyncIterator<AssistantMessageEvent> | undefined
  const detector = new ThinkingLoopDetector(effectiveDetectorOptions)
  let latestPartial: AssistantMessage | undefined
  let hasActionableOutput = false
  let openThinkingIndex: number | undefined
  let interrupted = false
  let durationTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const clearTimers = (): void => {
    if (durationTimer !== undefined) {
      clearTimeout(durationTimer)
      durationTimer = undefined
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const releaseUpstreamResources = (): void => {
    clearTimers()
    callerSignal?.removeEventListener('abort', onCallerAbort)
    const iter = iterator
    iterator = undefined
    if (iter?.return) void Promise.resolve(iter.return()).catch(() => undefined)
    out.forwardLocalWorkFrom(undefined)
  }

  const triggerInterruption = (detection: ThinkingLoopDetection): void => {
    if (interrupted || callerSignal?.aborted) return
    interrupted = true
    clearTimers()
    controller.abort(new Error('Phi thinking-loop guard interrupted runaway reasoning'))
    emitInterruptedCompletion({
      out,
      openThinkingIndex,
      partial: latestPartial,
      model,
      compactedThinking: detector.buildCompactedExcerpt(detection, effectiveDetectorOptions),
      detection,
      recoveryMeta,
      elapsedMs: detector.elapsedMs,
      preLoopPrefix: detector.extractPreLoopPrefix()
    })
    openThinkingIndex = undefined
    releaseUpstreamResources()
  }

  const armDurationTimerIfNeeded = (): void => {
    if (
      durationTimer !== undefined ||
      hasActionableOutput ||
      interrupted ||
      effectiveDetectorOptions?.now !== undefined
    ) {
      return
    }
    const limitMs = detector.maxPureThinkingMs
    if (!Number.isFinite(limitMs) || limitMs <= 0) return
    durationTimer = setTimeout(() => {
      durationTimer = undefined
      if (hasActionableOutput || interrupted || callerSignal?.aborted) return
      triggerInterruption(
        detector.checkElapsed() ?? {
          reason: 'excessive_thinking_duration' as const,
          totalChars: detector.totalChars,
          elapsedMs: limitMs
        }
      )
    }, limitMs)
    durationTimer.unref?.()
  }

  const resetIdleTimerIfNeeded = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    if (hasActionableOutput || interrupted || effectiveDetectorOptions?.now !== undefined) {
      return
    }
    const idleLimitMs = detector.maxPureThinkingIdleMs
    if (!Number.isFinite(idleLimitMs) || idleLimitMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      if (hasActionableOutput || interrupted || callerSignal?.aborted) return
      triggerInterruption({
        reason: 'thinking_stream_stalled',
        totalChars: detector.totalChars,
        elapsedMs: detector.elapsedMs ?? idleLimitMs
      })
    }, idleLimitMs)
    idleTimer.unref?.()
  }

  const handleThinkingEvent = (event: AssistantMessageEvent): boolean => {
    if (hasActionableOutput) return false
    if (event.type === 'thinking_start') {
      detector.markThinkingStarted()
      armDurationTimerIfNeeded()
      return false
    }
    if (event.type !== 'thinking_delta') return false
    armDurationTimerIfNeeded()
    resetIdleTimerIfNeeded()
    const detection = detector.feed(event.delta)
    if (!detection || callerSignal?.aborted) return false
    triggerInterruption(detection)
    return true
  }

  try {
    const existingLoopGuard = (
      upstreamOptions as { loopGuard?: Record<string, unknown> } | undefined
    )?.loopGuard
    const inner = await Promise.resolve(
      upstream(model, context, {
        ...upstreamOptions,
        loopGuard: { ...(existingLoopGuard ?? {}), enabled: false },
        signal: controller.signal
      } as Parameters<StreamFn>[2])
    )
    out.forwardLocalWorkFrom(inner)
    iterator = inner[Symbol.asyncIterator]()

    while (true) {
      const next = await iterator.next()
      if (next.done || interrupted) break
      const event = next.value
      if ('partial' in event && event.partial) latestPartial = event.partial
      if (isActionableStreamEvent(event)) {
        hasActionableOutput = true
        clearTimers()
      } else if (handleThinkingEvent(event)) {
        break
      }

      if (
        event.type === 'done' &&
        !callerSignal?.aborted &&
        isPureThinkingLengthStopWithoutWindowExhaustion(event, model, hasActionableOutput)
      ) {
        const { detection, compacted, elapsed } = buildLengthStopCompaction(
          event,
          detector,
          effectiveDetectorOptions
        )
        interrupted = true
        clearTimers()
        emitInterruptedCompletion({
          out,
          openThinkingIndex,
          partial: event.message ?? latestPartial,
          model,
          compactedThinking: compacted,
          detection,
          recoveryMeta,
          elapsedMs: elapsed,
          preLoopPrefix: detector.extractPreLoopPrefix()
        })
        openThinkingIndex = undefined
        break
      }

      if (event.type === 'done' && recoveryMeta) {
        recordThinkingRecoveryMeta(event.message, recoveryMeta)
      }
      openThinkingIndex = updateOpenThinkingIndex(event, openThinkingIndex)
      out.push(event)
      if (event.type === 'done' || event.type === 'error') {
        clearTimers()
        break
      }
    }

    if (!interrupted) await finalizeUninterruptedStream(inner, out, recoveryMeta)
  } catch (error) {
    if (!interrupted) out.fail(error)
  } finally {
    releaseUpstreamResources()
  }
}

/**
 * Wraps a StreamFn for main sessions to detect runaway or repetitive pure-thinking
 * loops mid-stream. When triggered (before any text or tool call is emitted), it
 * aborts the upstream model stream, produces an unsigned compacted thinking excerpt,
 * records structured interruption metadata in an out-of-band WeakMap, and completes
 * the turn cleanly so the execution harness can inject the excerpt directly into
 * the next turn's continuation context.
 *
 * When the latest user message carries `PHI_THINKING_RECOVERY_CLAMP_TAG`, this
 * wrapper applies a strictly one-shot recovery clamp (tighter char/duration caps
 * and optional single-turn reasoning downgrade) without mutating session state.
 */
export function createThinkingLoopGuardStreamFn(
  upstream: StreamFn,
  detectorOptions?: ThinkingLoopStreamOptions
): StreamFn {
  return (model, context, options) => {
    const out = new AssistantMessageEventStream()
    const controller = new AbortController()
    const callerSignal = options?.signal

    const onCallerAbort = (): void => {
      if (!controller.signal.aborted) controller.abort(callerSignal?.reason)
    }
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason)
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }

    const { effectiveDetectorOptions, recoveryMeta, upstreamOptions } = resolveRecoveryTurnOptions(
      model,
      context,
      options,
      detectorOptions
    )

    void runThinkingLoopGuardPump({
      out,
      upstream,
      model,
      context,
      upstreamOptions,
      effectiveDetectorOptions,
      recoveryMeta,
      controller,
      callerSignal,
      onCallerAbort
    })

    return out
  }
}
