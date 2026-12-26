export type SearchScope = 'all' | 'current_project' | 'title_only'

export type SearchMessageRole = 'user' | 'assistant' | 'tool'

export interface HighlightRange {
  start: number
  end: number
}

export function mergeHighlightRanges(ranges: HighlightRange[]): HighlightRange[] {
  if (ranges.length <= 1) return ranges
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: HighlightRange[] = [{ start: sorted[0].start, end: sorted[0].end }]
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1]
    const next = sorted[i]
    if (next.start <= prev.end) {
      if (next.end > prev.end) prev.end = next.end
    } else {
      merged.push({ start: next.start, end: next.end })
    }
  }
  return merged
}

export interface SearchSessionsRequest {
  query: string
  scope?: SearchScope
  currentProjectId?: string | null
  limit?: number
  requestId?: number
}

export interface SessionSearchSnippet {
  eventId: string
  role: SearchMessageRole
  text: string
  highlights: HighlightRange[]
  createdAt: string
  extraMatchCount: number
}

export interface SessionSearchHit {
  sessionPath: string
  sessionId: string
  title: string
  titleHighlights: HighlightRange[]
  projectId: string | null
  projectName: string | null
  projectNameHighlights: HighlightRange[]
  lastActivityAt: string
  status: string
  score: number
  snippet?: SessionSearchSnippet
}

export interface SearchIndexStatus {
  state: 'ready' | 'indexing' | 'degraded'
  indexedSessions: number
  totalSessions: number
}

export interface SearchSessionsResponse {
  requestId: number
  hits: SessionSearchHit[]
  totalMatched: number
  indexStatus: SearchIndexStatus
  unavailableProjectCount: number
}

export interface WorkspaceFileSearchRequest {
  query: string
  workingDirectory: string
  limit?: number
  requestId?: number
}

export interface WorkspaceFileSearchHit {
  path: string
  relativePath: string
  name: string
  nameHighlights: HighlightRange[]
  relativePathHighlights: HighlightRange[]
  extension: string
  score: number
}

export interface WorkspaceFileSearchResponse {
  requestId: number
  hits: WorkspaceFileSearchHit[]
  truncated: boolean
}
