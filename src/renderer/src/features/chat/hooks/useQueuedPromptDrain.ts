import { useEffect, useState } from 'react'

import { getPromptReadiness } from '../../../lib/promptReadiness'
import type { PromptTarget } from '../../../lib/sessionTypes'
import type { ModelOption, ProviderAuthStatus } from '../../../types'
import type { QueuedPrompt, SendPromptOptions } from '../lib/promptQueue'

/**
 * Drains the prompt backlog when the session goes idle.
 *
 * Draining means sending, so this lives beside the send pipeline. The guards are
 * the subject: a paused runtime, a changing session, a compaction, or an in-flight
 * send must all keep the queue parked. Admission may await authoritative history;
 * dequeue only when the send starts, and recheck that the same queued action is
 * still selected before dispatching it.
 */
export type QueuedPromptDrainInput = {
  queue: {
    activeQueuedPrompts: QueuedPrompt[]
    dequeueQueuedPrompt: (id: string) => void
    isCurrentQueuedPrompt: (prompt: QueuedPrompt) => boolean
  }
  session: {
    currentSessionIsBusy: boolean
    currentSessionIsCompacting: boolean
    queuedPromptsPaused: boolean
    isSessionChanging: boolean
    isBusy: boolean
  }
  readiness: {
    modelStateReady: boolean
    providers: ProviderAuthStatus[]
    availableModels: ModelOption[]
  }
  isSendingRef: { current: boolean }
  /** Shared with manual queue sends so only one path can claim a prompt. */
  queuedPromptSendRef: { current: string | null }
  sendPromptText: (
    text: string,
    target: PromptTarget,
    options?: SendPromptOptions
  ) => Promise<boolean>
}

/** Claim one prompt but remove it only at the sender's admission boundary.
 * A delayed history guard may fail, or the reader may delete/edit it meanwhile. */
export async function dispatchQueuedHead(
  prompt: QueuedPrompt,
  input: Pick<QueuedPromptDrainInput, 'isSendingRef' | 'queuedPromptSendRef' | 'sendPromptText'> &
    Pick<QueuedPromptDrainInput['queue'], 'dequeueQueuedPrompt' | 'isCurrentQueuedPrompt'>
): Promise<boolean> {
  const {
    isSendingRef,
    queuedPromptSendRef,
    sendPromptText,
    dequeueQueuedPrompt,
    isCurrentQueuedPrompt
  } = input
  if (
    isSendingRef.current ||
    queuedPromptSendRef.current !== null ||
    !isCurrentQueuedPrompt(prompt)
  )
    return false
  queuedPromptSendRef.current = prompt.id
  let started = false
  try {
    await sendPromptText(prompt.text, prompt.target, {
      ...prompt.sendOptions,
      shouldDispatch: () =>
        queuedPromptSendRef.current === prompt.id &&
        isCurrentQueuedPrompt(prompt) &&
        (prompt.sendOptions?.shouldDispatch?.() ?? true),
      onSendStarted: () => {
        started = true
        dequeueQueuedPrompt(prompt.id)
        prompt.sendOptions?.onSendStarted?.()
      }
    })
  } finally {
    if (queuedPromptSendRef.current === prompt.id) queuedPromptSendRef.current = null
  }
  // A changed head may have been rendered while this claim was pending, so
  // revisit that head once. An unchanged refused prompt must not spin.
  return !started && !isCurrentQueuedPrompt(prompt)
}

export function useQueuedPromptDrain(input: QueuedPromptDrainInput): void {
  const { activeQueuedPrompts, dequeueQueuedPrompt, isCurrentQueuedPrompt } = input.queue
  const {
    currentSessionIsBusy,
    currentSessionIsCompacting,
    queuedPromptsPaused,
    isSessionChanging,
    isBusy
  } = input.session
  const { modelStateReady, providers, availableModels } = input.readiness
  const { isSendingRef, queuedPromptSendRef, sendPromptText } = input
  const [headRevision, setHeadRevision] = useState(0)

  useEffect(() => {
    if (
      currentSessionIsBusy ||
      queuedPromptsPaused ||
      currentSessionIsCompacting ||
      isSessionChanging ||
      isBusy ||
      isSendingRef.current ||
      queuedPromptSendRef.current !== null
    ) {
      return
    }
    const nextPrompt = activeQueuedPrompts[0]
    if (!nextPrompt) return
    const readiness = getPromptReadiness({
      modelStateReady,
      providers,
      availableModels
    })
    if (!readiness.ready) return

    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      void dispatchQueuedHead(nextPrompt, {
        isSendingRef,
        queuedPromptSendRef,
        sendPromptText,
        dequeueQueuedPrompt,
        isCurrentQueuedPrompt
      }).then((changedHead) => {
        if (changedHead) setHeadRevision((revision) => revision + 1)
      })
    })
    return () => {
      cancelled = true
    }
  }, [
    activeQueuedPrompts,
    availableModels,
    currentSessionIsBusy,
    currentSessionIsCompacting,
    dequeueQueuedPrompt,
    headRevision,
    isBusy,
    isCurrentQueuedPrompt,
    isSendingRef,
    isSessionChanging,
    modelStateReady,
    providers,
    queuedPromptSendRef,
    queuedPromptsPaused,
    sendPromptText
  ])
}
