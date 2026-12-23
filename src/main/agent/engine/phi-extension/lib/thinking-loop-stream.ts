import { AssistantMessageEventStream } from '@oh-my-pi/pi-ai/utils/event-stream'
import type { StreamFn } from '@oh-my-pi/pi-agent-core'
import type { AssistantMessage, AssistantMessageEvent } from '@oh-my-pi/pi-ai'
import {
  PHI_THINKING_LOOP_INTERRUPTED_FIELD,
  ThinkingLoopDetector,
  buildCompactedThinkingOnLoop,
  recordThinkingLoopInterruption,
  type ThinkingLoopDetection,
  type ThinkingLoopDetectorOptions
} from './thinking-loop-guard'

function buildInterruptedAssistantMessage(
  partial: AssistantMessage | undefined,
  model: Parameters<StreamFn>[0],
  compactedThinking: string,
  detection: ThinkingLoopDetection
): AssistantMessage {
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
  const finalMessage: AssistantMessage & { [PHI_THINKING_LOOP_INTERRUPTED_FIELD]?: true } = {
    ...base,
    content: [
      {
        type: 'thinking' as const,
        thinking: compactedThinking
      }
    ],
    stopReason: 'stop',
    [PHI_THINKING_LOOP_INTERRUPTED_FIELD]: true
  }
  recordThinkingLoopInterruption(finalMessage, {
    detection,
    excerpt: compactedThinking
  })
  return finalMessage
}

/**
 * Wraps a StreamFn for main sessions to detect runaway or repetitive pure-thinking
 * loops mid-stream. When triggered (before any text or tool call is emitted), it
 * aborts the upstream model stream, produces an unsigned compacted thinking excerpt,
 * records structured interruption metadata in an out-of-band WeakMap, and completes
 * the turn cleanly so the execution harness can inject the excerpt directly into
 * the next turn's continuation context.
 */
export function createThinkingLoopGuardStreamFn(
  upstream: StreamFn,
  detectorOptions?: ThinkingLoopDetectorOptions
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

    void (async () => {
      let iterator: AsyncIterator<AssistantMessageEvent> | undefined
      const detector = new ThinkingLoopDetector(detectorOptions)
      let latestPartial: AssistantMessage | undefined
      let hasActionableOutput = false
      let openThinkingIndex: number | undefined
      let interrupted = false

      try {
        const inner = await Promise.resolve(
          upstream(model, context, {
            ...options,
            signal: controller.signal
          })
        )
        out.forwardLocalWorkFrom(inner)
        iterator = inner[Symbol.asyncIterator]()

        while (true) {
          const next = await iterator.next()
          if (next.done) break
          const event = next.value

          if ('partial' in event && event.partial) {
            latestPartial = event.partial
          }

          if (event.type === 'text_delta' && event.delta.trim().length > 0) {
            hasActionableOutput = true
          } else if (
            event.type === 'toolcall_start' ||
            event.type === 'toolcall_delta' ||
            event.type === 'toolcall_end'
          ) {
            hasActionableOutput = true
          } else if (event.type === 'thinking_start') {
            openThinkingIndex = event.contentIndex
          } else if (event.type === 'thinking_end') {
            openThinkingIndex = undefined
          }

          if (!hasActionableOutput && event.type === 'thinking_delta') {
            const detection = detector.feed(event.delta)
            if (detection && !callerSignal?.aborted) {
              interrupted = true
              controller.abort(new Error('Phi thinking-loop guard interrupted runaway reasoning'))
              const compacted = buildCompactedThinkingOnLoop(
                detector.text,
                detection,
                detectorOptions
              )
              const finalMessage = buildInterruptedAssistantMessage(
                latestPartial,
                model,
                compacted,
                detection
              )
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
              break
            }
          }

          out.push(event)
          if (event.type === 'done' || event.type === 'error') {
            break
          }
        }

        if (!interrupted) {
          const finalResult = await inner.result().catch(() => undefined)
          if (finalResult) {
            out.end(finalResult)
          }
        }
      } catch (error) {
        if (!interrupted) {
          out.fail(error)
        }
      } finally {
        callerSignal?.removeEventListener('abort', onCallerAbort)
        if (iterator?.return) {
          void Promise.resolve(iterator.return()).catch(() => undefined)
        }
        out.forwardLocalWorkFrom(undefined)
      }
    })()

    return out
  }
}
