import { useCallback, useMemo, useRef, useState } from 'react'

import type { PromptTarget } from '../../../lib/sessionTypes'
import {
  appendQueuedPrompt,
  clearQueuedPrompts as clearQueuedPromptsForKey,
  dropQueuedPrompt,
  reorderQueuedPrompt as reorderQueuedPromptForKey,
  restoreQueuedPrompt as restoreQueuedPromptAtIndex,
  retargetQueuedPrompts,
  shiftQueuedPrompt,
  type QueuedPrompt,
  type QueuedPromptsBySession,
  type SendPromptOptions
} from '../lib/promptQueue'

/**
 * Prompts waiting behind a run, owned per draft key.
 *
 * A prompt typed while the session is busy is not dropped: it is parked under the
 * draft key it was typed in and replayed when the session goes idle. The rules
 * live in `lib/promptQueue`; this hook only holds the state and binds it to the
 * visible draft.
 *
 * The caller drains the queue, because draining means sending and the send
 * pipeline is still the shell's.
 */
export type PromptQueue = {
  activeQueuedPrompts: QueuedPrompt[]
  queuePromptText: (text: string, target: PromptTarget, sendOptions?: SendPromptOptions) => void
  removeQueuedPrompt: (id: string) => void
  clearQueuedPrompts: () => void
  reorderQueuedPrompt: (fromId: string, toId: string) => void
  restoreQueuedPrompt: (prompt: QueuedPrompt, index: number) => void
  /** Removes the head prompt only if it is still `id`; the drain races the session. */
  dequeueQueuedPrompt: (id: string) => void
  moveQueuedPromptsToSession: (targetKey: string, target: PromptTarget) => void
}

export function usePromptQueue(
  activeDraftKey: string,
  setActiveInput: (value: string) => void
): PromptQueue {
  const [queuedPromptsBySession, setQueuedPromptsBySession] = useState<QueuedPromptsBySession>({})
  const nextQueuedIdRef = useRef(0)

  const activeQueuedPrompts = useMemo(
    () => queuedPromptsBySession[activeDraftKey] ?? [],
    [activeDraftKey, queuedPromptsBySession]
  )

  const removeQueuedPrompt = useCallback(
    (id: string): void => {
      setQueuedPromptsBySession((queue) => dropQueuedPrompt(queue, activeDraftKey, id))
    },
    [activeDraftKey]
  )

  const clearQueuedPrompts = useCallback((): void => {
    setQueuedPromptsBySession((queue) => clearQueuedPromptsForKey(queue, activeDraftKey))
  }, [activeDraftKey])

  const reorderQueuedPrompt = useCallback(
    (fromId: string, toId: string): void => {
      setQueuedPromptsBySession((queue) =>
        reorderQueuedPromptForKey(queue, activeDraftKey, fromId, toId)
      )
    },
    [activeDraftKey]
  )

  const restoreQueuedPrompt = useCallback(
    (prompt: QueuedPrompt, index: number): void => {
      setQueuedPromptsBySession((queue) =>
        restoreQueuedPromptAtIndex(queue, activeDraftKey, prompt, index)
      )
    },
    [activeDraftKey]
  )

  const dequeueQueuedPrompt = useCallback(
    (id: string): void => {
      setQueuedPromptsBySession((queue) => shiftQueuedPrompt(queue, activeDraftKey, id))
    },
    [activeDraftKey]
  )

  const queuePromptText = useCallback(
    (text: string, target: PromptTarget, sendOptions?: SendPromptOptions): void => {
      const sequence = nextQueuedIdRef.current
      nextQueuedIdRef.current = sequence + 1
      setQueuedPromptsBySession((queue) =>
        appendQueuedPrompt(queue, activeDraftKey, {
          id: `queued-${Date.now()}-${sequence}`,
          text,
          target,
          sendOptions
        })
      )
      // Retrying a past message must never wipe an unrelated draft sitting in the composer.
      if (!sendOptions?.retryUserMessageId) {
        setActiveInput('')
      }
    },
    [activeDraftKey, setActiveInput]
  )

  const moveQueuedPromptsToSession = useCallback(
    (targetKey: string, target: PromptTarget): void => {
      setQueuedPromptsBySession((queue) =>
        retargetQueuedPrompts(queue, activeDraftKey, targetKey, target)
      )
    },
    [activeDraftKey]
  )

  return {
    activeQueuedPrompts,
    queuePromptText,
    removeQueuedPrompt,
    clearQueuedPrompts,
    reorderQueuedPrompt,
    restoreQueuedPrompt,
    dequeueQueuedPrompt,
    moveQueuedPromptsToSession
  }
}
