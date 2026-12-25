import { messageContentTitleText } from '../../../shared/sessionTitle'
import { agentEventTranscript } from '../lib/agentEventReducer'
import { sessionTitleFromTranscript } from '../lib/sessionTitles'
import type { SessionStoreState } from './sessionStore'

export type SessionShellState = Omit<
  SessionStoreState,
  | 'agentEventState'
  | 'draftInputs'
  | 'deletingSessionsByPath'
  | 'projectSessionRefreshKey'
  | 'projectSessionRefreshVersions'
  | 'projectSessionRefreshSequence'
> & {
  hasMessages: boolean
  messageTitle: string | null
}

const IGNORED_SHELL_KEYS = new Set<string>([
  'agentEventState',
  'draftInputs',
  'deletingSessionsByPath',
  'projectSessionRefreshKey',
  'projectSessionRefreshVersions',
  'projectSessionRefreshSequence'
])

let cachedShellEntry: {
  output: SessionShellState
  keys: string[]
} | null = null
let cachedNormalizedSessionNameInput: string | null | undefined
let cachedHasNormalizedSessionName = false

function hasActiveSessionTitle(activeSessionName: string | null): boolean {
  if (activeSessionName !== cachedNormalizedSessionNameInput) {
    cachedNormalizedSessionNameInput = activeSessionName
    cachedHasNormalizedSessionName = Boolean(messageContentTitleText(activeSessionName))
  }
  return cachedHasNormalizedSessionName
}

function shellFieldsMatch(
  cached: { output: SessionShellState; keys: string[] },
  state: SessionStoreState,
  hasMessages: boolean,
  messageTitle: string | null
): boolean {
  const { output, keys } = cached
  if (output.hasMessages !== hasMessages || output.messageTitle !== messageTitle) {
    return false
  }
  const outputRecord = output as unknown as Record<string, unknown>
  const stateRecord = state as unknown as Record<string, unknown>
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]
    if (!Object.is(outputRecord[key], stateRecord[key])) {
      return false
    }
  }
  let stateShellKeyCount = 0
  for (const key in stateRecord) {
    if (Object.prototype.hasOwnProperty.call(stateRecord, key) && !IGNORED_SHELL_KEYS.has(key)) {
      stateShellKeyCount += 1
    }
  }
  return stateShellKeyCount === keys.length
}

/**
 * Reference-stable app-shell selector: returns the exact cached object reference
 * (`===`) whenever only composer keystrokes (`draftInputs`), streaming deltas
 * (`agentEventState` without title/empty-state changes), deletion guards, or
 * project sidebar refresh counters changed, allowing `useShallow` to bail out
 * immediately in O(1) via `Object.is` with zero object/array allocations.
 */
export function selectSessionShellState(state: SessionStoreState): SessionShellState {
  const transcript = agentEventTranscript(state.agentEventState)
  const hasMessages = transcript.length > 0
  const messageTitle = hasActiveSessionTitle(state.activeSessionName)
    ? null
    : sessionTitleFromTranscript(transcript)

  if (cachedShellEntry && shellFieldsMatch(cachedShellEntry, state, hasMessages, messageTitle)) {
    return cachedShellEntry.output
  }

  const {
    agentEventState: _agentEventState,
    draftInputs,
    deletingSessionsByPath,
    projectSessionRefreshKey,
    projectSessionRefreshVersions,
    projectSessionRefreshSequence,
    ...shellState
  } = state
  void _agentEventState
  void draftInputs
  void deletingSessionsByPath
  void projectSessionRefreshKey
  void projectSessionRefreshVersions
  void projectSessionRefreshSequence

  const keys = Object.keys(shellState)
  const output: SessionShellState = {
    ...shellState,
    hasMessages,
    messageTitle
  }
  cachedShellEntry = { output, keys }
  return output
}
