import type { DirectoryListing, FileTreeEntry } from '../../../types'
import { readableErrorMessage } from '../../../lib/sessionNotifications'
import { filePreviewCopy } from './filePreviewUiCopy'

const AUTH_ERROR_PATTERN =
  /\b(?:authentication_failed|identity_not_loaded|identity_failed)\b|authentication failed|permission denied \(publickey|host key verification|认证失败|身份验证失败/iu
const SSH_TRANSPORT_ERROR_PATTERN =
  /\b(?:RemoteSshConnectionError|TRANSPORT_LOST)\b|ssh connection|ssh_missing/iu
const PERMISSION_ERROR_PATTERN =
  /\b(?:EACCES|EPERM)\b|permission denied|access denied|operation not permitted|没有权限|权限不足/iu
const NOT_FOUND_ERROR_PATTERN =
  /\bENOENT\b|no such file or directory|cannot find the path|目录不存在|文件夹不存在|文件不存在/iu
const CONNECTION_ERROR_PATTERN =
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EPIPE|EAI_AGAIN)\b|timed?\s*out|socket hang up|connection (?:refused|reset|closed|failed|lost|aborted)|network (?:error|is unreachable|unreachable|timeout|down|failed)|host (?:is )?unreachable|server (?:is )?offline|currently offline|disconnected|连接失败|连接断开|无法连接|网络异常|网络错误|网络不可达|超时/iu
const TECHNICAL_ERROR_PATTERN =
  /error invoking remote method|\n\s+at\s+|\bsyscall\b|\berrno\b|remoteWorkspace:|~\/\.ssh\/config/iu
const MAX_FRIENDLY_ERROR_LENGTH = 140

export function formatFileTreeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const combined = raw.trim()
  if (combined) {
    if (AUTH_ERROR_PATTERN.test(combined)) return filePreviewCopy.directoryAuthFailed
    if (SSH_TRANSPORT_ERROR_PATTERN.test(combined)) return filePreviewCopy.directoryConnectionFailed
    if (PERMISSION_ERROR_PATTERN.test(combined)) return filePreviewCopy.directoryPermissionDenied
    if (NOT_FOUND_ERROR_PATTERN.test(combined)) return filePreviewCopy.directoryNotFound
    if (CONNECTION_ERROR_PATTERN.test(combined)) return filePreviewCopy.directoryConnectionFailed
  }
  const cleaned = readableErrorMessage(error, filePreviewCopy.readDirectoryFailed)
  if (
    !cleaned ||
    cleaned.length > MAX_FRIENDLY_ERROR_LENGTH ||
    TECHNICAL_ERROR_PATTERN.test(cleaned)
  ) {
    return filePreviewCopy.readDirectoryFailed
  }
  return cleaned
}

export type DirectoryLoadState =
  | { status: 'loading' }
  | { status: 'ready'; listing: DirectoryListing }
  | { status: 'error'; message: string }

export type FileTreeRowDescriptor =
  | { id: string; kind: 'entry'; entry: FileTreeEntry; depth: number }
  | { id: string; kind: 'error'; path: string; message: string }
  | { id: string; kind: 'empty'; path: string; depth: number; isEmpty: boolean }
  | { id: string; kind: 'truncated'; path: string }

export function fileNameFromPath(path: string): string {
  return (
    path
      .split(/[\\/]+/)
      .filter(Boolean)
      .pop() ?? path
  )
}

function matchesQuery(entry: FileTreeEntry, normalizedQuery: string): boolean {
  return (
    entry.name.toLowerCase().includes(normalizedQuery) ||
    entry.displayPath.toLowerCase().includes(normalizedQuery)
  )
}

// Flattens the (recursively expandable) directory tree into a single list of
// row descriptors — data, not JSX — so the list can be windowed the same way
// the chat and notebook lists are: only rows near the viewport get rendered,
// with spacer boxes preserving the scrollable height for the rest.
export function flattenDirectoryRows(
  path: string,
  depth: number,
  directories: Record<string, DirectoryLoadState>,
  expandedPaths: Set<string>,
  normalizedQuery: string
): FileTreeRowDescriptor[] {
  const state = directories[path]
  if (!state || state.status === 'loading') {
    return []
  }
  if (state.status === 'error') {
    return [{ id: `${path}-error`, kind: 'error', path, message: state.message }]
  }

  const entries = normalizedQuery
    ? state.listing.entries.filter((entry) => matchesQuery(entry, normalizedQuery))
    : state.listing.entries
  if (entries.length === 0) {
    return [
      {
        id: `${path}-empty`,
        kind: 'empty',
        path,
        depth,
        isEmpty: state.listing.entries.length === 0
      }
    ]
  }

  const rows: FileTreeRowDescriptor[] = []
  for (const entry of entries) {
    rows.push({ id: entry.path, kind: 'entry', entry, depth })
    if (entry.kind === 'directory' && expandedPaths.has(entry.path)) {
      rows.push(
        ...flattenDirectoryRows(entry.path, depth + 1, directories, expandedPaths, normalizedQuery)
      )
    }
  }

  if (state.listing.truncated) {
    rows.push({ id: `${path}-truncated`, kind: 'truncated', path })
  }

  return rows
}

export function flattenRootDirectoryRows(
  rootPath: string,
  directories: Record<string, DirectoryLoadState>,
  expandedPaths: Set<string>,
  normalizedQuery: string,
  suppressRootError = false
): FileTreeRowDescriptor[] {
  if (suppressRootError && directories[rootPath]?.status === 'error') {
    return []
  }
  return flattenDirectoryRows(rootPath, 1, directories, expandedPaths, normalizedQuery)
}
