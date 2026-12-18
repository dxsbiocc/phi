import { agentEventTranscript, type AgentEventReducerState } from '../agentEventReducer'
import {
  sessionAgentEventStateHasForegroundWork,
  sessionAgentEventStateHasLiveWork
} from '../sessionAgentEventCache'
import { sessionRuntimeStateIsBusy } from '../sessionRuntimeState'
import { chatItemsFromSessionMessages } from '../chatItems'
import type { ChatItem, CurrentSession, SessionRuntimeState } from '../../types'

/** When persisted and live foreground runtimes are both idle, any still-running
 * foreground tool/plan or terminal unclosed stream in cache is stale. */
export function cachedSessionHistoryHasStaleForegroundWork(
  state: AgentEventReducerState,
  input: {
    persistedRuntime: SessionRuntimeState
    liveRuntime?: SessionRuntimeState | null
    pendingInteraction: boolean
  }
): boolean {
  if (
    input.pendingInteraction ||
    sessionRuntimeStateIsBusy(input.persistedRuntime) ||
    sessionRuntimeStateIsBusy(input.liveRuntime)
  ) {
    return false
  }
  return sessionAgentEventStateHasForegroundWork(
    state,
    Boolean(input.persistedRuntime.lastRunOutcome || input.liveRuntime?.lastRunOutcome)
  )
}

/** An idle, partial cache must not replace complete persisted history. A live partial
 * transcript has no shared event watermark with storage, so retain it rather than
 * discarding an in-flight stream. Keeping it does not make it complete. */
export function shouldRestoreCachedSessionHistory(
  state: AgentEventReducerState,
  input: {
    historyComplete: boolean
    persistedRuntime: SessionRuntimeState
    liveRuntime?: SessionRuntimeState | null
    pendingInteraction: boolean
  }
): boolean {
  if (agentEventTranscript(state).length === 0) return false
  if (input.historyComplete) {
    if (!cachedSessionHistoryHasStaleForegroundWork(state, input)) return true
    // Protect live background child/shell rows even when a foreground tool row
    // went stale; the caller downgrades completeness so authority reconciles once idle.
    return sessionAgentEventStateHasLiveWork(state, false)
  }
  if (
    input.pendingInteraction ||
    sessionRuntimeStateIsBusy(input.persistedRuntime) ||
    sessionRuntimeStateIsBusy(input.liveRuntime)
  ) {
    return true
  }
  // An interrupted assistant can leave streaming block IDs in the reducer without
  // a message_end. A confirmed terminal run is not evidence of live text work.
  return sessionAgentEventStateHasLiveWork(
    state,
    !input.persistedRuntime.lastRunOutcome && !input.liveRuntime?.lastRunOutcome
  )
}

export type IncompleteSessionHistorySnapshot = {
  phiSessionId: string | null
  path: string | null
  cwd: string
  sessionGeneration: number
  state: AgentEventReducerState
  runtime: SessionRuntimeState
}

function sameSessionIdentity(
  left: {
    phiSessionId?: string | null
    path: string | null
    cwd: string
    sessionGeneration: number
  },
  right: {
    phiSessionId?: string | null
    path: string | null
    cwd: string
    sessionGeneration: number
  }
): boolean {
  return (
    (left.phiSessionId ?? null) === (right.phiSessionId ?? null) &&
    left.path === right.path &&
    left.cwd === right.cwd &&
    left.sessionGeneration === right.sessionGeneration
  )
}

/** At a stable idle edge, an authoritative read can complete a partial transcript.
 * A concurrent switch, run, event or pending interaction invalidates the read. */
export async function restoreIncompleteSessionHistoryIfIdle(input: {
  capture: () => IncompleteSessionHistorySnapshot | null
  read: () => Promise<CurrentSession>
  replace: (messages: ChatItem[]) => void
}): Promise<boolean> {
  const before = input.capture()
  if (!before) return false
  try {
    const current = await input.read()
    if (
      !Array.isArray(current.messages) ||
      !sameSessionIdentity(before, current) ||
      sessionRuntimeStateIsBusy(current)
    ) {
      return false
    }
    const after = input.capture()
    if (
      !after ||
      !sameSessionIdentity(before, after) ||
      before.state !== after.state ||
      before.runtime !== after.runtime
    ) {
      return false
    }
    input.replace(chatItemsFromSessionMessages(current.messages))
    return true
  } catch {
    // Keep the live cache; a future settled selection or run can restore history.
    return false
  }
}

/** A partial idle cache can become restorable after a child/shell terminal event
 * without changing the foreground RuntimeState. Listen to this key only until a
 * single authority read starts; coalesce the bridge's pre-commit notifications. */
export function deferIncompleteSessionHistoryRestore(input: {
  isComplete: () => boolean
  subscribe: (listener: () => void) => () => void
  capture: () => IncompleteSessionHistorySnapshot | null
  read: () => Promise<CurrentSession>
  replace: (messages: ChatItem[]) => void
  /** Intentionally paged histories share the controller's single-flight read. */
  recover?: (snapshot: IncompleteSessionHistorySnapshot) => Promise<boolean> | undefined
}): () => void {
  let cancelled = false
  let reading = false
  let scheduled = false
  let unsubscribe: (() => void) | undefined
  let lastAttempt: IncompleteSessionHistorySnapshot | null = null
  const capture = (): IncompleteSessionHistorySnapshot | null =>
    cancelled ? null : input.capture()
  const release = (): void => {
    unsubscribe?.()
    unsubscribe = undefined
  }
  const sameAttempt = (candidate: IncompleteSessionHistorySnapshot): boolean =>
    Boolean(
      lastAttempt &&
      sameSessionIdentity(lastAttempt, candidate) &&
      lastAttempt.state === candidate.state &&
      lastAttempt.runtime === candidate.runtime
    )
  const schedule = (): void => {
    if (scheduled || cancelled || reading) return
    scheduled = true
    queueMicrotask(tryRestore)
  }
  const listen = (): void => {
    if (!unsubscribe && !cancelled && !input.isComplete()) unsubscribe = input.subscribe(schedule)
  }
  const tryRestore = (): void => {
    scheduled = false
    if (cancelled || reading) return
    if (input.isComplete()) {
      release()
      return
    }
    const snapshot = capture()
    if (!snapshot || sameAttempt(snapshot)) return listen()
    lastAttempt = snapshot
    reading = true
    release()
    const request =
      input.recover?.(snapshot) ?? restoreIncompleteSessionHistoryIfIdle({ ...input, capture })
    void request.then((restored) => {
      reading = false
      if (cancelled || restored || input.isComplete()) return
      // The cache listener is deliberately released during the read. A terminal
      // event can still commit in that interval; rearm after a discarded old
      // snapshot, but never loop on an unchanged failing authority request.
      listen()
      const after = capture()
      if (after && !sameAttempt(after)) schedule()
    })
  }
  tryRestore()
  return () => {
    cancelled = true
    release()
  }
}
