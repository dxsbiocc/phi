import type {
  SessionHistoryCursor,
  SessionHistoryPage,
  SessionHistoryPageRequest
} from '../../../../shared/sessionHistoryTypes'
import { agentEventTranscript, type AgentEventReducerState } from '../agentEventReducer'
import { chatTranscriptItems } from '../../features/chat/lib/chatTranscriptSource'
import { chatItemsFromSessionMessages } from '../chatItems'
import { sessionRuntimeStateIsBusy } from '../sessionRuntimeState'
import type { ChatItem, CurrentSession, SessionRuntimeState } from '../../types'

export type HistorySelection = {
  phiSessionId?: string | null
  path: string | null
  cwd: string
  sessionGeneration: number
}

export function sameHistorySelection(left: HistorySelection, right: HistorySelection): boolean {
  return (
    (left.phiSessionId ?? null) === (right.phiSessionId ?? null) &&
    left.path === right.path &&
    left.cwd === right.cwd &&
    left.sessionGeneration === right.sessionGeneration
  )
}

/** Callers may pass a full IPC result as the identity. Never retain its raw messages. */
function historyIdentity(selection: HistorySelection): HistorySelection {
  const { phiSessionId, path, cwd, sessionGeneration } = selection
  return { phiSessionId, path, cwd, sessionGeneration }
}

export interface HistoryPagingSnapshot extends HistorySelection {
  state: AgentEventReducerState
  runtime: SessionRuntimeState
  complete: boolean
  blocked: boolean
  /** Switching prevents both page and full reads; live work only prevents full replacement. */
  pageBlocked?: boolean
}

export interface HistoryPagingStatus {
  selection: HistorySelection
  mode: 'paged' | 'invalidated'
  loading: boolean
  loadingMode: 'older' | 'full' | null
  error: boolean
  dirty: boolean
}

type CertifiedPage = {
  cursor: SessionHistoryCursor
  /** Only references to the already loaded, immutable older rows; no raw history. */
  prefix: readonly ChatItem[]
  ids: Set<string>
  state: AgentEventReducerState
  /** Live mutations have not been independently reconciled with full authority. */
  dirty: boolean
}

type ActiveHistory = {
  selection: HistorySelection
  page: CertifiedPage | null
}

interface PagingDeps {
  capture: (includeBlockers?: boolean) => HistoryPagingSnapshot
  readPage: (request: SessionHistoryPageRequest) => Promise<SessionHistoryPage | null>
  readFull: () => Promise<CurrentSession>
  replace: (
    expected: AgentEventReducerState,
    messages: ChatItem[],
    complete: boolean
  ) => AgentEventReducerState | null
  prepend: (
    expected: AgentEventReducerState,
    older: ChatItem[],
    complete: boolean
  ) => AgentEventReducerState | null
  publish: (status: HistoryPagingStatus | null, prepended: boolean) => void
}

function sameHistoryOwner(left: HistorySelection, right: HistorySelection): boolean {
  return (
    Boolean(left.phiSessionId) && left.phiSessionId === right.phiSessionId && left.cwd === right.cwd
  )
}

/** Check historical *item references*, not just IDs or text. A live reducer may
 * have edited an older tool/approval row or retried a user message. This scan is
 * only done on an explicit older-page read, never on streaming notifications. */
function retainedLiveIds(page: CertifiedPage, state: AgentEventReducerState): Set<string> | null {
  if (page.state === state && !page.dirty) return new Set<string>()
  let index = 0
  const ids = new Set<string>()
  for (const item of chatTranscriptItems(agentEventTranscript(state))) {
    if (index < page.prefix.length) {
      if (page.prefix[index] !== item) return null
    } else {
      if (page.ids.has(item.id) || ids.has(item.id)) return null
      ids.add(item.id)
    }
    index++
  }
  return index >= page.prefix.length ? ids : null
}

function disjointPageIds(
  page: CertifiedPage,
  liveIds: ReadonlySet<string>,
  older: readonly ChatItem[]
): Set<string> | null {
  const ids = new Set<string>()
  for (const item of older) {
    if (page.ids.has(item.id) || liveIds.has(item.id) || ids.has(item.id)) return null
    ids.add(item.id)
  }
  return ids
}

/** Adopted pages own an immutable historical prefix. Main may certify older
 * ranges across append-only activity; the renderer never trusts unseen history
 * from an evicted partial cache or merges a stale page with mutated older rows. */
export function createSessionHistoryPager(deps: PagingDeps): {
  adopt: (selection: HistorySelection, messages: unknown[], cursor: SessionHistoryCursor) => boolean
  retainIncomplete: (selection: HistorySelection) => void
  clear: () => void
  observe: () => void
  needsFull: (selection: HistorySelection) => boolean
  loadOlder: () => Promise<boolean>
  ensureComplete: (selection: HistorySelection) => Promise<boolean>
} {
  let active: ActiveHistory | null = null
  let olderRead: Promise<boolean> | null = null
  let fullRead: Promise<boolean> | null = null
  let committing = false
  let loadingMode: HistoryPagingStatus['loadingMode'] = null
  let statusError = false

  const publish = (
    loading: HistoryPagingStatus['loadingMode'] = null,
    error = false,
    prepended = false
  ): void => {
    loadingMode = loading
    statusError = error
    deps.publish(
      active
        ? {
            selection: active.selection,
            mode: active.page ? 'paged' : 'invalidated',
            loading: loading !== null,
            loadingMode: loading,
            error,
            dirty: active.page?.dirty ?? true
          }
        : null,
      prepended
    )
  }
  const clear = (prepended = false): void => {
    if (!active) return
    active = null
    olderRead = null
    fullRead = null
    publish(null, false, prepended)
  }
  const invalidate = (entry: ActiveHistory, error = false, prepended = false): void => {
    if (active !== entry) return
    active = { selection: entry.selection, page: null }
    olderRead = null
    publish(null, error, prepended)
  }
  const observe = (): void => {
    if (!active || committing) return
    const current = deps.capture(false)
    if (current.complete) return clear()
    if (!sameHistorySelection(active.selection, current)) {
      if (!sameHistoryOwner(active.selection, current)) return clear()
      // The authority cursor belongs to one generation. Keep the explicit
      // incomplete marker on a materialized/rebound version of the same chat.
      active = { selection: historyIdentity(current), page: null }
      olderRead = null
      fullRead = null
      publish()
      return
    }
    const page = active.page
    if (page && (current.state !== page.state || sessionRuntimeStateIsBusy(current.runtime))) {
      page.state = current.state
      if (!page.dirty) {
        page.dirty = true
        // One live-suffix transition, never a publish for every streamed token.
        publish(loadingMode, statusError)
      }
    }
  }
  const adopt = (
    selection: HistorySelection,
    messages: unknown[],
    cursor: SessionHistoryCursor
  ): boolean => {
    clear()
    const current = deps.capture()
    if (
      !cursor.before ||
      !sameHistorySelection(selection, current) ||
      sessionRuntimeStateIsBusy(current.runtime) ||
      current.complete
    )
      return false
    const items = chatItemsFromSessionMessages(messages)
    const ids = new Set(items.map((item) => item.id))
    if (ids.size !== items.length) return false
    committing = true
    try {
      const state = deps.replace(current.state, items, false)
      if (!state) return false
      active = {
        selection: historyIdentity(selection),
        page: { state, prefix: items, ids, cursor, dirty: false }
      }
    } finally {
      committing = false
    }
    publish()
    return true
  }
  const retainIncomplete = (selection: HistorySelection): void => {
    clear()
    const current = deps.capture()
    if (!sameHistorySelection(selection, current) || current.complete) return
    active = { selection: historyIdentity(selection), page: null }
    publish()
  }

  const ensureComplete = (selection: HistorySelection): Promise<boolean> => {
    observe()
    const current = deps.capture()
    if (!sameHistorySelection(selection, current)) return Promise.resolve(false)
    if (!active) {
      if (current.complete || (!current.path && !current.phiSessionId)) return Promise.resolve(true)
      active = { selection: historyIdentity(current), page: null }
      publish()
    }
    const entry = active
    if (fullRead) return fullRead
    if (current.blocked || sessionRuntimeStateIsBusy(current.runtime)) return Promise.resolve(false)
    // Supersede an older-page read without replacing any live rows. A distinct
    // token rejects its late result, and a full read remains single-flight.
    const token: ActiveHistory = { ...entry }
    active = token
    olderRead = null
    publish('full')
    const run = async (): Promise<boolean> => {
      try {
        const result = await deps.readFull()
        if (active !== token) return false
        const after = deps.capture()
        if (
          !sameHistorySelection(selection, result) ||
          !sameHistorySelection(selection, after) ||
          current.state !== after.state ||
          current.runtime !== after.runtime ||
          after.blocked ||
          sessionRuntimeStateIsBusy(result) ||
          sessionRuntimeStateIsBusy(after.runtime) ||
          !Array.isArray(result.messages)
        ) {
          invalidate(token)
          return false
        }
        committing = true
        let state: AgentEventReducerState | null
        try {
          state = deps.replace(current.state, chatItemsFromSessionMessages(result.messages), true)
        } finally {
          committing = false
        }
        if (!state) {
          invalidate(token)
          return false
        }
        clear(true)
        return true
      } catch {
        invalidate(token, true)
        return false
      }
    }
    const pending = run().finally(() => {
      if (fullRead === pending) fullRead = null
    })
    fullRead = pending
    return pending
  }

  const loadOlder = (): Promise<boolean> => {
    observe()
    const entry = active
    if (!entry) return Promise.resolve(false)
    if (fullRead) return fullRead
    if (olderRead) return olderRead
    const page = entry.page
    if (!page) return ensureComplete(entry.selection)
    const initial = deps.capture()
    const { path } = entry.selection
    const before = page.cursor.before
    if (initial.pageBlocked || !path || !before) return Promise.resolve(false)
    const liveIds = retainedLiveIds(page, initial.state)
    if (!liveIds) {
      invalidate(entry)
      return ensureComplete(entry.selection)
    }
    publish('older')
    const run = async (): Promise<boolean> => {
      try {
        const result = await deps.readPage({
          path,
          sessionGeneration: entry.selection.sessionGeneration,
          version: page.cursor.version,
          before
        })
        if (active !== entry) return false
        const current = deps.capture()
        if (
          !sameHistorySelection(entry.selection, current) ||
          current.state !== initial.state ||
          current.runtime !== initial.runtime ||
          current.pageBlocked
        ) {
          // The result did not witness the same live snapshot. Keep the cursor
          // for an explicit retry; don't repeatedly full-read during tokens.
          publish(null, true)
          return false
        }
        if (
          !result ||
          result.historyPage.version !== page.cursor.version ||
          result.historyPage.before === before ||
          result.messages.length === 0
        ) {
          invalidate(entry)
          return ensureComplete(entry.selection)
        }
        const older = chatItemsFromSessionMessages(result.messages)
        const olderIds = disjointPageIds(page, liveIds, older)
        if (!olderIds) {
          invalidate(entry)
          return ensureComplete(entry.selection)
        }
        const lastPage = result.historyPage.before === null
        const complete = lastPage && !page.dirty && !sessionRuntimeStateIsBusy(current.runtime)
        committing = true
        let state: AgentEventReducerState | null
        try {
          state = deps.prepend(current.state, older, complete)
        } finally {
          committing = false
        }
        if (!state) {
          invalidate(entry)
          return false
        }
        if (complete) clear(true)
        else if (lastPage) invalidate(entry, false, true)
        else {
          // The completed older rows are immutable. Reuse the same row objects,
          // and keep live stream metadata in the reducer's committed state.
          for (const id of olderIds) page.ids.add(id)
          active = {
            ...entry,
            page: {
              ...page,
              state,
              prefix: page.dirty ? [...older, ...page.prefix] : state.messages,
              cursor: result.historyPage
            }
          }
          publish(null, false, true)
        }
        return true
      } catch {
        if (active !== entry) return false
        invalidate(entry, true)
        return ensureComplete(entry.selection)
      }
    }
    const pending = run().finally(() => {
      if (olderRead === pending) olderRead = null
    })
    olderRead = pending
    return pending
  }

  const needsFull = (selection: HistorySelection): boolean => {
    if (active && sameHistorySelection(active.selection, selection)) return true
    const current = deps.capture(false)
    return (
      sameHistorySelection(selection, current) &&
      !current.complete &&
      Boolean(current.path || current.phiSessionId)
    )
  }
  return {
    adopt,
    retainIncomplete,
    clear,
    observe,
    needsFull,
    loadOlder,
    ensureComplete
  }
}
