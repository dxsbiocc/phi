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
  if (Array.isArray(event.message?.content)) {
    for (let i = 0; i < event.message.content.length; i += 1) {
      const block = event.message.content[i]
      if (!block || typeof block !== 'object') continue
      if (block.type === 'toolCall' || block.type === 'image') return false
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
        return false
      }
    }
  }
  // Preserve `stopReason: 'length'` when the model's context window itself is near exhaustion
  // so OMP's `SessionMaintenance.checkCompaction` compacts the conversation.
  const contextWindow =
    typeof (model as { contextWindow?: unknown }).contextWindow === 'number'
      ? (model as { contextWindow: number }).contextWindow
      : 0
  if (contextWindow > 0 && event.message?.usage) {
    const usage = event.message.usage
    const occupied =
      (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.output ?? 0)
    if (occupied >= contextWindow * 0.8) {
      return false
    }
  }
  return true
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
  isRecoveryClamp: boolean
): ThinkingLoopDetectorOptions | undefined {
  if (!isRecoveryClamp) return base
  const clamp = RECOVERY_CLAMP_THINKING_LOOP_OPTIONS
  const minOr = (a: number | undefined, b: number): number =>
    typeof a === 'number' && Number.isFinite(a) && a > 0 ? Math.min(a, b) : b
  return {
    ...base,
    minCharsForRepetitionCheck: minOr(
      base?.minCharsForRepetitionCheck,
      clamp.minCharsForRepetitionCheck
    ),
    checkIntervalChars: minOr(base?.checkIntervalChars, clamp.checkIntervalChars),
    windowChars: minOr(base?.windowChars, clamp.windowChars),
    maxPureThinkingChars: minOr(base?.maxPureThinkingChars, clamp.maxPureThinkingChars),
    maxPureThinkingMs: minOr(base?.maxPureThinkingMs, clamp.maxPureThinkingMs)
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

    if (context && typeof context === 'object' && Array.isArray(context.messages)) {
      // Sanitize wire messages BEFORE checking trailing recovery clamp markers so
      // an unpruned pure-thinking assistant turn never masks an active Stage-2 clamp.
      // Mutates `context.messages` in place to preserve OMP's `#promptCacheDispatch` WeakMap key.
      prepareThinkingLoopWireMessages(context.messages)
    }
    const isRecoveryClamp = contextHasThinkingRecoveryClampMarker(context)
    const effectiveDetectorOptions = resolveEffectiveDetectorOptions(
      detectorOptions,
      isRecoveryClamp
    )
    const allowDowngrade =
      detectorOptions?.allowRecoveryDowngrade ?? !isStrictNoThinkingRecoveryDowngradeEnv()

    let recoveryMeta: ThinkingRecoveryMeta | undefined
    let upstreamOptions = options
    if (isRecoveryClamp) {
      const currentReasoning = (options as Record<string, unknown> | undefined)?.reasoning
      const downgrade = allowDowngrade
        ? downgradeReasoningForRecovery(currentReasoning, model)
        : {
            downgraded: false,
            ...(typeof currentReasoning === 'string'
              ? { originalReasoning: currentReasoning, effectiveReasoning: currentReasoning }
              : {})
          }
      recoveryMeta = {
        recoveryClampApplied: true,
        recoveryDowngraded: downgrade.downgraded,
        ...(downgrade.originalReasoning !== undefined
          ? { originalReasoning: downgrade.originalReasoning }
          : {}),
        ...(downgrade.effectiveReasoning !== undefined
          ? { effectiveReasoning: downgrade.effectiveReasoning }
          : {})
      }
      if (downgrade.downgraded && downgrade.effectiveReasoning) {
        upstreamOptions = {
          ...options,
          reasoning: downgrade.effectiveReasoning
        } as typeof options
      }
    }

    void (async () => {
      let iterator: AsyncIterator<AssistantMessageEvent> | undefined
      const detector = new ThinkingLoopDetector(effectiveDetectorOptions)
      let latestPartial: AssistantMessage | undefined
      let hasActionableOutput = false
      let openThinkingIndex: number | undefined
      let interrupted = false
      let durationTimer: ReturnType<typeof setTimeout> | undefined

      const clearDurationTimer = (): void => {
        if (durationTimer !== undefined) {
          clearTimeout(durationTimer)
          durationTimer = undefined
        }
      }

      const releaseUpstreamResources = (): void => {
        clearDurationTimer()
        callerSignal?.removeEventListener('abort', onCallerAbort)
        const iter = iterator
        iterator = undefined
        if (iter?.return) {
          void Promise.resolve(iter.return()).catch(() => undefined)
        }
        out.forwardLocalWorkFrom(undefined)
      }

      const triggerInterruption = (detection: ThinkingLoopDetection): void => {
        if (interrupted || callerSignal?.aborted) return
        interrupted = true
        clearDurationTimer()
        controller.abort(new Error('Phi thinking-loop guard interrupted runaway reasoning'))
        const compacted = detector.buildCompactedExcerpt(detection, effectiveDetectorOptions)
        const finalMessage = buildInterruptedAssistantMessage({
          partial: latestPartial,
          model,
          compactedThinking: compacted,
          detection,
          recoveryMeta,
          elapsedMs: detector.elapsedMs,
          preLoopPrefix: detector.extractPreLoopPrefix()
        })
        if (openThinkingIndex !== undefined) {
          out.push({
            type: 'thinking_end',
            contentIndex: openThinkingIndex,
            content: compacted,
            partial: finalMessage
          })
          openThinkingIndex = undefined
        }
        out.push({
          type: 'done',
          reason: 'stop',
          message: finalMessage
        })
        out.end(finalMessage)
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
          const detection = detector.checkElapsed() ?? {
            reason: 'excessive_thinking_duration' as const,
            totalChars: detector.totalChars,
            elapsedMs: limitMs
          }
          triggerInterruption(detection)
        }, limitMs)
        durationTimer.unref?.()
      }

      try {
        const existingLoopGuard = (
          upstreamOptions as { loopGuard?: Record<string, unknown> } | undefined
        )?.loopGuard
        const inner = await Promise.resolve(
          upstream(model, context, {
            ...upstreamOptions,
            loopGuard: {
              ...(existingLoopGuard ?? {}),
              enabled: false
            },
            signal: controller.signal
          } as typeof options)
        )
        out.forwardLocalWorkFrom(inner)
        iterator = inner[Symbol.asyncIterator]()

        while (true) {
          const next = await iterator.next()
          if (next.done || interrupted) break
          const event = next.value

          if ('partial' in event && event.partial) {
            latestPartial = event.partial
          }

          if (
            (event.type === 'text_delta' && event.delta.trim().length > 0) ||
            (event.type === 'text_end' && event.content.trim().length > 0) ||
            event.type === 'image_end'
          ) {
            hasActionableOutput = true
            clearDurationTimer()
          } else if (
            event.type === 'toolcall_start' ||
            event.type === 'toolcall_delta' ||
            event.type === 'toolcall_end'
          ) {
            hasActionableOutput = true
            clearDurationTimer()
          }

          if (!hasActionableOutput && event.type === 'thinking_start') {
            detector.markThinkingStarted()
            armDurationTimerIfNeeded()
          } else if (!hasActionableOutput && event.type === 'thinking_delta') {
            armDurationTimerIfNeeded()
            const detection = detector.feed(event.delta)
            if (detection && !callerSignal?.aborted) {
              triggerInterruption(detection)
              break
            }
          }

          if (
            event.type === 'done' &&
            !callerSignal?.aborted &&
            isPureThinkingLengthStopWithoutWindowExhaustion(event, model, hasActionableOutput)
          ) {
            const elapsed = detector.elapsedMs
            let detection: ThinkingLoopDetection
            let compacted: string
            if (detector.totalChars > 0) {
              detection = {
                reason: 'pure_thinking_max_tokens',
                totalChars: detector.totalChars,
                ...(elapsed !== undefined ? { elapsedMs: elapsed } : {})
              }
              compacted = detector.buildCompactedExcerpt(detection, effectiveDetectorOptions)
            } else {
              const fallback = compactMessageThinkingOnLoop(
                event.message,
                (totalChars) => ({
                  reason: 'pure_thinking_max_tokens',
                  totalChars,
                  ...(elapsed !== undefined ? { elapsedMs: elapsed } : {})
                }),
                effectiveDetectorOptions
              )
              detection = fallback.detection
              compacted = fallback.compacted
            }
            const finalMessage = buildInterruptedAssistantMessage({
              partial: event.message ?? latestPartial,
              model,
              compactedThinking: compacted,
              detection,
              recoveryMeta,
              elapsedMs: elapsed,
              preLoopPrefix: detector.extractPreLoopPrefix()
            })
            interrupted = true
            clearDurationTimer()
            if (openThinkingIndex !== undefined) {
              out.push({
                type: 'thinking_end',
                contentIndex: openThinkingIndex,
                content: compacted,
                partial: finalMessage
              })
              openThinkingIndex = undefined
            }
            out.push({
              type: 'done',
              reason: 'stop',
              message: finalMessage
            })
            out.end(finalMessage)
            break
          }

          if (event.type === 'done' && recoveryMeta) {
            recordThinkingRecoveryMeta(event.message, recoveryMeta)
          }

          if (event.type === 'thinking_start' || event.type === 'thinking_delta') {
            openThinkingIndex = event.contentIndex
          } else if (event.type === 'thinking_end') {
            openThinkingIndex = undefined
          }

          out.push(event)
          if (event.type === 'done' || event.type === 'error') {
            clearDurationTimer()
            break
          }
        }

        if (!interrupted) {
          let finalResult: AssistantMessage | undefined
          try {
            finalResult = await inner.result()
          } catch (resultError) {
            out.fail(resultError)
            return
          }
          if (finalResult) {
            if (recoveryMeta) {
              recordThinkingRecoveryMeta(finalResult, recoveryMeta)
            }
            out.end(finalResult)
          } else {
            out.end()
          }
        }
      } catch (error) {
        if (!interrupted) {
          out.fail(error)
        }
      } finally {
        releaseUpstreamResources()
      }
    })()

    return out
  }
}
