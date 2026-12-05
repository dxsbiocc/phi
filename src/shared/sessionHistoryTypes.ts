/** Opt-in only: callers that omit this option continue to receive complete history. */
export interface SessionHistoryOptions {
  history: 'paged'
}

/** Version and opaque continuation cursor for a single immutable history snapshot. */
export interface SessionHistoryCursor {
  version: string
  before: string | null
}

export interface SessionHistoryPageRequest {
  path: string
  sessionGeneration: number
  version: string
  before: string
}

export interface SessionHistoryPage {
  messages: unknown[]
  historyPage: SessionHistoryCursor
}
