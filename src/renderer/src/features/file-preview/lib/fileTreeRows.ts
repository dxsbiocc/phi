import type { DirectoryListing, FileTreeEntry } from '../../../types'
import {
  buildBigramPostingCorpus,
  computeAsciiSearchMask,
  selectNarrowestPosting,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { readableErrorMessage } from '../../../lib/sessionNotifications'
import { fileNameFromPath } from '../../../lib/workspacePaths'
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

export { fileNameFromPath }

const DIR_STATE_NONE = 0
const DIR_STATE_READY = 1
const DIR_STATE_ERROR = 2
const MAX_TREE_QUERY_CACHE = 32

interface PendingTruncatedMarker {
  readonly subtreeEnd: number
  readonly row: FileTreeRowDescriptor
}

interface ExpandedTreeSnapshot {
  readonly expandedSignature: string
  readonly baseDepth: number
  readonly rootStatus: 'missing_or_loading' | 'error' | 'ready'
  readonly rootErrorRow: FileTreeRowDescriptor | null
  readonly rootEmptyUnmatchedRow: FileTreeRowDescriptor | null
  readonly rootTruncatedRow: FileTreeRowDescriptor | null
  readonly unfilteredRows: FileTreeRowDescriptor[]
  readonly entryRows: readonly (FileTreeRowDescriptor & { kind: 'entry' })[]
  readonly corpus: BigramPostingCorpus<FileTreeEntry>
  readonly parentEntryIdx: Int32Array
  readonly subtreeEnd: Int32Array
  readonly dirStateKind: Uint8Array
  readonly dirRawEmpty: Uint8Array
  readonly dirTruncated: Uint8Array
  readonly dirErrorRows: ReadonlyMap<number, FileTreeRowDescriptor>
  readonly directStamp: Int32Array
  readonly includeStamp: Int32Array
  readonly queryCache: Map<string, FileTreeRowDescriptor[]>
  stamp: number
}

const treeSnapshotCache = new WeakMap<
  Record<string, DirectoryLoadState>,
  WeakMap<Set<string>, Map<string, ExpandedTreeSnapshot>>
>()

function computeExpandedPathsSignature(expandedPaths: Set<string>): string {
  if (expandedPaths.size === 0) return ''
  if (expandedPaths.size === 1) {
    for (const only of expandedPaths) return only
  }
  return [...expandedPaths].sort().join('\0')
}

function buildExpandedTreeSnapshot(
  rootPath: string,
  baseDepth: number,
  directories: Record<string, DirectoryLoadState>,
  expandedPaths: Set<string>,
  expandedSignature: string
): ExpandedTreeSnapshot {
  const rootState = directories[rootPath]
  if (!rootState || rootState.status === 'loading') {
    const emptyCorpus = buildBigramPostingCorpus<FileTreeEntry>([], () => '')
    return {
      expandedSignature,
      baseDepth,
      rootStatus: 'missing_or_loading',
      rootErrorRow: null,
      rootEmptyUnmatchedRow: null,
      rootTruncatedRow: null,
      unfilteredRows: [],
      entryRows: [],
      corpus: emptyCorpus,
      parentEntryIdx: new Int32Array(0),
      subtreeEnd: new Int32Array(0),
      dirStateKind: new Uint8Array(0),
      dirRawEmpty: new Uint8Array(0),
      dirTruncated: new Uint8Array(0),
      dirErrorRows: new Map(),
      directStamp: new Int32Array(0),
      includeStamp: new Int32Array(0),
      queryCache: new Map(),
      stamp: 0
    }
  }

  if (rootState.status === 'error') {
    const errRow: FileTreeRowDescriptor = {
      id: `${rootPath}-error`,
      kind: 'error',
      path: rootPath,
      message: rootState.message
    }
    const emptyCorpus = buildBigramPostingCorpus<FileTreeEntry>([], () => '')
    return {
      expandedSignature,
      baseDepth,
      rootStatus: 'error',
      rootErrorRow: errRow,
      rootEmptyUnmatchedRow: null,
      rootTruncatedRow: null,
      unfilteredRows: [errRow],
      entryRows: [],
      corpus: emptyCorpus,
      parentEntryIdx: new Int32Array(0),
      subtreeEnd: new Int32Array(0),
      dirStateKind: new Uint8Array(0),
      dirRawEmpty: new Uint8Array(0),
      dirTruncated: new Uint8Array(0),
      dirErrorRows: new Map(),
      directStamp: new Int32Array(0),
      includeStamp: new Int32Array(0),
      queryCache: new Map(),
      stamp: 0
    }
  }

  const unfilteredRows: FileTreeRowDescriptor[] = []
  const entries: FileTreeEntry[] = []
  const entryRows: Array<FileTreeRowDescriptor & { kind: 'entry' }> = []
  const parentList: number[] = []
  const subtreeEndList: number[] = []
  const dirStateList: number[] = []
  const dirRawEmptyList: number[] = []
  const dirTruncatedList: number[] = []
  const dirErrorRows = new Map<number, FileTreeRowDescriptor>()

  const visitReadyDirectory = (
    dirPath: string,
    listing: DirectoryListing,
    depth: number,
    parentIdx: number
  ): void => {
    const rawEntries = listing.entries
    if (rawEntries.length === 0) {
      unfilteredRows.push({
        id: `${dirPath}-empty`,
        kind: 'empty',
        path: dirPath,
        depth,
        isEmpty: true
      })
      return
    }

    for (let i = 0; i < rawEntries.length; i += 1) {
      const entry = rawEntries[i]
      const nodeIdx = entries.length
      const row: FileTreeRowDescriptor & { kind: 'entry' } = {
        id: entry.path,
        kind: 'entry',
        entry,
        depth
      }
      entries.push(entry)
      entryRows.push(row)
      parentList.push(parentIdx)
      subtreeEndList.push(nodeIdx + 1)
      dirStateList.push(DIR_STATE_NONE)
      dirRawEmptyList.push(0)
      dirTruncatedList.push(0)
      unfilteredRows.push(row)

      if (entry.kind === 'directory' && expandedPaths.has(entry.path)) {
        const subState = directories[entry.path]
        if (subState?.status === 'error') {
          dirStateList[nodeIdx] = DIR_STATE_ERROR
          const errRow: FileTreeRowDescriptor = {
            id: `${entry.path}-error`,
            kind: 'error',
            path: entry.path,
            message: subState.message
          }
          dirErrorRows.set(nodeIdx, errRow)
          unfilteredRows.push(errRow)
        } else if (subState?.status === 'ready') {
          dirStateList[nodeIdx] = DIR_STATE_READY
          dirRawEmptyList[nodeIdx] = subState.listing.entries.length === 0 ? 1 : 0
          dirTruncatedList[nodeIdx] = subState.listing.truncated ? 1 : 0
          visitReadyDirectory(entry.path, subState.listing, depth + 1, nodeIdx)
        }
        subtreeEndList[nodeIdx] = entries.length
      }
    }

    if (listing.truncated) {
      unfilteredRows.push({ id: `${dirPath}-truncated`, kind: 'truncated', path: dirPath })
    }
  }

  visitReadyDirectory(rootPath, rootState.listing, baseDepth, -1)

  const count = entries.length
  const corpus = buildBigramPostingCorpus(entries, (entry) =>
    `${entry.name}\n${entry.displayPath}`.toLowerCase()
  )

  return {
    expandedSignature,
    baseDepth,
    rootStatus: 'ready',
    rootErrorRow: null,
    rootEmptyUnmatchedRow: {
      id: `${rootPath}-empty`,
      kind: 'empty',
      path: rootPath,
      depth: baseDepth,
      isEmpty: rootState.listing.entries.length === 0
    },
    rootTruncatedRow: rootState.listing.truncated
      ? { id: `${rootPath}-truncated`, kind: 'truncated', path: rootPath }
      : null,
    unfilteredRows,
    entryRows,
    corpus,
    parentEntryIdx: Int32Array.from(parentList),
    subtreeEnd: Int32Array.from(subtreeEndList),
    dirStateKind: Uint8Array.from(dirStateList),
    dirRawEmpty: Uint8Array.from(dirRawEmptyList),
    dirTruncated: Uint8Array.from(dirTruncatedList),
    dirErrorRows,
    directStamp: new Int32Array(count),
    includeStamp: new Int32Array(count),
    queryCache: new Map(),
    stamp: 0
  }
}

function getExpandedTreeSnapshot(
  rootPath: string,
  baseDepth: number,
  directories: Record<string, DirectoryLoadState>,
  expandedPaths: Set<string>
): ExpandedTreeSnapshot {
  let byExpanded = treeSnapshotCache.get(directories)
  if (!byExpanded) {
    byExpanded = new WeakMap()
    treeSnapshotCache.set(directories, byExpanded)
  }
  let byKey = byExpanded.get(expandedPaths)
  if (!byKey) {
    byKey = new Map()
    byExpanded.set(expandedPaths, byKey)
  }
  const cacheKey = `${baseDepth}:${rootPath}`
  const expandedSignature = computeExpandedPathsSignature(expandedPaths)
  let snapshot = byKey.get(cacheKey)
  if (!snapshot || snapshot.expandedSignature !== expandedSignature) {
    snapshot = buildExpandedTreeSnapshot(
      rootPath,
      baseDepth,
      directories,
      expandedPaths,
      expandedSignature
    )
    byKey.set(cacheKey, snapshot)
  }
  return snapshot
}

function rememberTreeQuery(
  cache: Map<string, FileTreeRowDescriptor[]>,
  query: string,
  rows: FileTreeRowDescriptor[]
): FileTreeRowDescriptor[] {
  if (cache.size >= MAX_TREE_QUERY_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(query, rows)
  return rows
}

function queryExpandedTreeSnapshot(
  snapshot: ExpandedTreeSnapshot,
  normalizedQuery: string
): FileTreeRowDescriptor[] {
  if (snapshot.rootStatus === 'missing_or_loading') return []
  if (snapshot.rootStatus === 'error') return [snapshot.rootErrorRow!]
  if (!normalizedQuery) return snapshot.unfilteredRows

  const cached = snapshot.queryCache.get(normalizedQuery)
  if (cached !== undefined) return cached

  const { corpus } = snapshot
  if (corpus.items.length === 0) {
    return rememberTreeQuery(snapshot.queryCache, normalizedQuery, [
      snapshot.rootEmptyUnmatchedRow!
    ])
  }

  const candidates = selectNarrowestPosting(corpus, normalizedQuery)
  if (!candidates || candidates.length === 0) {
    return rememberTreeQuery(snapshot.queryCache, normalizedQuery, [
      snapshot.rootEmptyUnmatchedRow!
    ])
  }

  const { haystacks, asciiMasks } = corpus
  const needleMask = computeAsciiSearchMask(normalizedQuery)
  const {
    parentEntryIdx,
    subtreeEnd,
    dirStateKind,
    dirRawEmpty,
    dirTruncated,
    dirErrorRows,
    entryRows,
    directStamp,
    includeStamp
  } = snapshot

  snapshot.stamp = (snapshot.stamp + 1) | 0
  if (snapshot.stamp <= 0) {
    directStamp.fill(0)
    includeStamp.fill(0)
    snapshot.stamp = 1
  }
  const stamp = snapshot.stamp

  // Collect touched DFS indices (ancestors top-down + matched node). Because DFS
  // intervals nest strictly, unvisited ancestors of match m_i always lie strictly
  // between m_{i-1} and m_i, so `touched` is naturally sorted in ascending DFS order!
  const touched: number[] = []
  const ancestorChain: number[] = []

  for (let k = 0; k < candidates.length; k += 1) {
    const idx = candidates[k]
    if ((asciiMasks[idx] & needleMask) !== needleMask) continue
    if (!haystacks[idx].includes(normalizedQuery)) continue

    directStamp[idx] = stamp
    if (includeStamp[idx] === stamp) continue

    ancestorChain.length = 0
    let cur = idx
    while (cur !== -1 && includeStamp[cur] !== stamp) {
      includeStamp[cur] = stamp
      ancestorChain.push(cur)
      cur = parentEntryIdx[cur]
    }
    for (let a = ancestorChain.length - 1; a >= 0; a -= 1) {
      touched.push(ancestorChain[a])
    }
  }

  if (touched.length === 0) {
    return rememberTreeQuery(snapshot.queryCache, normalizedQuery, [
      snapshot.rootEmptyUnmatchedRow!
    ])
  }

  const rows: FileTreeRowDescriptor[] = []
  const pendingTruncated: PendingTruncatedMarker[] = []

  for (let t = 0; t < touched.length; t += 1) {
    const u = touched[t]
    while (
      pendingTruncated.length > 0 &&
      u >= pendingTruncated[pendingTruncated.length - 1].subtreeEnd
    ) {
      rows.push(pendingTruncated.pop()!.row)
    }

    const row = entryRows[u]
    rows.push(row)

    const dKind = dirStateKind[u]
    if (dKind === DIR_STATE_ERROR) {
      if (directStamp[u] === stamp) {
        rows.push(dirErrorRows.get(u)!)
      }
    } else if (dKind === DIR_STATE_READY) {
      const end = subtreeEnd[u]
      const hasIncludedChild = t + 1 < touched.length && touched[t + 1] < end
      if (!hasIncludedChild) {
        if (directStamp[u] === stamp) {
          rows.push({
            id: `${row.entry.path}-empty`,
            kind: 'empty',
            path: row.entry.path,
            depth: row.depth + 1,
            isEmpty: dirRawEmpty[u] === 1
          })
        }
      } else if (dirTruncated[u] === 1) {
        pendingTruncated.push({
          subtreeEnd: end,
          row: { id: `${row.entry.path}-truncated`, kind: 'truncated', path: row.entry.path }
        })
      }
    }
  }

  while (pendingTruncated.length > 0) {
    rows.push(pendingTruncated.pop()!.row)
  }

  if (snapshot.rootTruncatedRow) {
    rows.push(snapshot.rootTruncatedRow)
  }

  return rememberTreeQuery(snapshot.queryCache, normalizedQuery, rows)
}

// Flattens the (recursively expandable) directory tree into a single list of
// row descriptors — data, not JSX — backed by a WeakMap-cached unified DFS
// bigram corpus over `(directories, expandedPaths)`.
export function flattenDirectoryRows(
  path: string,
  depth: number,
  directories: Record<string, DirectoryLoadState>,
  expandedPaths: Set<string>,
  normalizedQuery: string
): FileTreeRowDescriptor[] {
  const snapshot = getExpandedTreeSnapshot(path, depth, directories, expandedPaths)
  return queryExpandedTreeSnapshot(snapshot, normalizedQuery)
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
  const snapshot = getExpandedTreeSnapshot(rootPath, 1, directories, expandedPaths)
  return queryExpandedTreeSnapshot(snapshot, normalizedQuery)
}
