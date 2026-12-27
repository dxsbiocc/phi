import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'

import { BACKGROUND_SHELL_OUTPUT_TAIL_CHARS } from '../../../../shared/backgroundJobTypes'
import { redactSensitiveText } from '../../redaction'

import {
  CONTAINER_SHIM_BINARIES,
  PHI_CONTAINER_SESSION_LABEL,
  PHI_CONTAINER_TOOL_CALL_LABEL,
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  PHI_OWNER_TOOL_CALL_ENV
} from '../phi-extension'
import { cancelOwnedClusterJob, listOwnedClusterJobs } from './cluster-job-reaper'
import {
  cleanShellCommand,
  cleanupCancelledShellJob,
  collectAncestorPids,
  collectAsyncJobPids,
  collectDescendantPids,
  collectRunningAsyncJobPids,
  containerCliEnv,
  displayShellJobCommand,
  execContainerCli,
  extractAsyncJobToolCallId,
  hasExactWhitespaceBoundedToken,
  isSafeOwnershipToken,
  parseLinuxEnviron,
  parseLinuxStat,
  parseMacPsEwwOutput,
  snapshotMacProcesses,
  snapshotProcessTreePids,
  terminateTrackedProcessTrees,
  type MacProcessEntry
} from './process-cleanup'
import { getShellJobDescription } from './shell-job-descriptions'
import {
  cancelForegroundShellJob,
  FOREGROUND_SHELL_JOB_PREFIX,
  listLongRunningForegroundShellJobs
} from './foreground-shell-jobs'

export interface OrphanedShellJobRecord {
  agentSessionId: string
  jobId: string
  state: 'queued' | 'running' | 'cancelled'
  command: string
  description?: string
  startedAt: number
  completedAt?: number
}

interface OwnedProcessCandidate {
  pid: number
  ppid: number
  command: string
  toolCallId?: string
}

const PROC_JOB_PREFIX = 'proc:'
const CONTAINER_JOB_RE = /^container:(docker|podman):([A-Za-z0-9_.-]{4,128})$/
const MAC_PS_SESSION_RE = /(?:^|\s)PHI_OWNER_SESSION_ID=([^\s]+)/
const MAC_PS_TOOL_CALL_RE = /(?:^|\s)PHI_OWNER_TOOL_CALL_ID=([A-Za-z0-9._:-]{1,128})(?:\s|$)/
const CONTAINER_PS_TIMEOUT_MS = 2_000
const CONTAINER_STOP_TIMEOUT_MS = 6_000
const CONTAINER_RM_TIMEOUT_MS = 4_000
const PROC_READ_CONCURRENCY = 32
const PROCESS_SNAPSHOT_COALESCE_MS = 500
const CONTAINER_BIN_ENOENT_TTL_MS = 60_000
const CANCELLED_TOMBSTONE_TTL_MS = 60_000
const MAX_CANCELLED_TOMBSTONES_PER_SESSION = 16
const firstSeenAt = new Map<string, number>()
const cancelledOrphansBySession = new Map<string, Map<string, OrphanedShellJobRecord>>()
const missingContainerBinUntil = new Map<string, number>()

interface LinuxOwnedProcessEntry {
  readonly pid: number
  readonly ppid: number
  readonly sessionId: string
  readonly command: string
  readonly toolCallId?: string
  readonly hasAgentRunEnv: boolean
}

interface ParsedLinuxSnapshot {
  readonly parentByPid: ReadonlyMap<number, number>
  readonly protectedPids: ReadonlySet<number>
  readonly bySession: ReadonlyMap<string, LinuxOwnedProcessEntry[]>
}

interface ParsedMacSnapshot {
  readonly parentByPid: ReadonlyMap<number, number>
  readonly protectedPids: ReadonlySet<number>
  readonly bySession: ReadonlyMap<string, MacProcessEntry[]>
}

interface DetachedContainerEntry {
  readonly bin: string
  readonly id: string
  readonly image: string
  readonly cmd: string
  readonly sessionId: string
  readonly callId: string
}

let cachedLinuxSnapshot:
  | { readonly expiresAt: number; readonly promise: Promise<ParsedLinuxSnapshot | undefined> }
  | undefined
let cachedMacSnapshot:
  | { readonly expiresAt: number; readonly promise: Promise<ParsedMacSnapshot | undefined> }
  | undefined
let cachedContainerSnapshot:
  | {
      readonly expiresAt: number
      readonly promise: Promise<ReadonlyMap<string, DetachedContainerEntry[]>>
    }
  | undefined

export function invalidateProcessSnapshotCaches(): void {
  cachedLinuxSnapshot = undefined
  cachedMacSnapshot = undefined
  cachedContainerSnapshot = undefined
}

async function readParsedMacSnapshot(): Promise<ParsedMacSnapshot | undefined> {
  const snapshot = await snapshotMacProcesses()
  if (!snapshot) return undefined
  const entries = parseMacPsEwwOutput(snapshot.stdout)
  const parentByPid = new Map<number, number>()
  const bySession = new Map<string, MacProcessEntry[]>()
  for (const entry of entries) {
    parentByPid.set(entry.pid, entry.ppid)
    const sessionMatch = MAC_PS_SESSION_RE.exec(entry.command)
    const sessionId = sessionMatch?.[1]
    if (!sessionId) continue
    let list = bySession.get(sessionId)
    if (!list) {
      list = []
      bySession.set(sessionId, list)
    }
    list.push(entry)
  }
  const protectedPids = collectAncestorPids(process.pid, parentByPid)
  if (snapshot.childPid !== undefined) protectedPids.add(snapshot.childPid)
  return { parentByPid, protectedPids, bySession }
}

function coalesceLinuxSnapshot(fresh = false): Promise<ParsedLinuxSnapshot | undefined> {
  if (fresh) return readParsedLinuxSnapshot()
  const now = Date.now()
  if (cachedLinuxSnapshot && cachedLinuxSnapshot.expiresAt > now) {
    return cachedLinuxSnapshot.promise
  }
  const entry = {
    expiresAt: now + PROCESS_SNAPSHOT_COALESCE_MS,
    promise: readParsedLinuxSnapshot().then((result) => {
      if (!result && cachedLinuxSnapshot === entry) cachedLinuxSnapshot = undefined
      return result
    })
  }
  cachedLinuxSnapshot = entry
  return entry.promise
}

function coalesceMacSnapshot(fresh = false): Promise<ParsedMacSnapshot | undefined> {
  if (fresh) return readParsedMacSnapshot()
  const now = Date.now()
  if (cachedMacSnapshot && cachedMacSnapshot.expiresAt > now) {
    return cachedMacSnapshot.promise
  }
  const entry = {
    expiresAt: now + PROCESS_SNAPSHOT_COALESCE_MS,
    promise: readParsedMacSnapshot().then((result) => {
      if (!result && cachedMacSnapshot === entry) cachedMacSnapshot = undefined
      return result
    })
  }
  cachedMacSnapshot = entry
  return entry.promise
}

export function clearOrphanedSessionShellJobState(sessionId: string): void {
  cancelledOrphansBySession.delete(sessionId)
  const prefix = `${sessionId}:`
  for (const key of firstSeenAt.keys()) {
    if (key.startsWith(prefix)) firstSeenAt.delete(key)
  }
}

function isReparentedOrphan(ppid: number, protectedPids: ReadonlySet<number>): boolean {
  return ppid === 1 || (protectedPids.has(ppid) && ppid !== process.pid)
}

async function forEachConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = items[nextIndex]
      nextIndex += 1
      await worker(current)
    }
  })
  await Promise.all(runners)
}

function recordCancelledOrphan(
  sessionId: string,
  jobId: string,
  command: string,
  description?: string
): void {
  const now = Date.now()
  let map = cancelledOrphansBySession.get(sessionId)
  if (!map) {
    map = new Map()
    cancelledOrphansBySession.set(sessionId, map)
  }
  map.delete(jobId)
  map.set(jobId, {
    agentSessionId: sessionId,
    jobId,
    state: 'cancelled',
    command,
    ...(description ? { description } : {}),
    startedAt: firstSeenAt.get(`${sessionId}:${jobId}`) ?? now,
    completedAt: now
  })
  if (map.size > MAX_CANCELLED_TOMBSTONES_PER_SESSION) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function listCancelledOrphans(
  sessionId: string,
  liveJobIds: ReadonlySet<string>
): OrphanedShellJobRecord[] {
  const map = cancelledOrphansBySession.get(sessionId)
  if (!map || map.size === 0) return []
  const now = Date.now()
  const records: OrphanedShellJobRecord[] = []
  for (const [jobId, entry] of map) {
    if (now - (entry.completedAt ?? now) > CANCELLED_TOMBSTONE_TTL_MS) {
      map.delete(jobId)
      continue
    }
    if (!liveJobIds.has(jobId)) records.push(entry)
  }
  if (map.size === 0) cancelledOrphansBySession.delete(sessionId)
  return records
}

function stableStartedAt(key: string): number {
  const existing = firstSeenAt.get(key)
  if (existing !== undefined) return existing
  const now = Date.now()
  firstSeenAt.set(key, now)
  if (firstSeenAt.size > 500) {
    const oldest = firstSeenAt.keys().next().value
    if (oldest) firstSeenAt.delete(oldest)
  }
  return now
}

async function discoverOwnedOrphanCandidates(
  sessionId: string,
  trackedPids: readonly number[],
  trackedToolCallIds: ReadonlySet<string>,
  isStreaming: boolean,
  fresh = false
): Promise<OwnedProcessCandidate[]> {
  if (!isSafeOwnershipToken(sessionId)) return []
  const trackedRoots = trackedPids.filter((pid) => Number.isInteger(pid) && pid > 1)
  if (process.platform === 'linux') {
    return discoverLinuxOrphans(sessionId, trackedRoots, trackedToolCallIds, isStreaming, fresh)
  }
  if (process.platform === 'darwin') {
    return discoverMacOrphans(sessionId, trackedRoots, trackedToolCallIds, isStreaming, fresh)
  }
  return []
}

async function readParsedLinuxSnapshot(): Promise<ParsedLinuxSnapshot | undefined> {
  let procEntries: string[]
  try {
    procEntries = await readdir('/proc')
  } catch {
    return undefined
  }
  const pids = procEntries
    .filter((entry) => /^\d+$/.test(entry))
    .map((entry) => Number(entry))
    .filter((pid) => Number.isInteger(pid) && pid > 1)
  const parentByPid = new Map<number, number>()
  await forEachConcurrent(pids, PROC_READ_CONCURRENCY, async (pid) => {
    try {
      const raw = await readFile(`/proc/${pid}/stat`, 'utf8')
      const stat = parseLinuxStat(raw)
      if (stat) parentByPid.set(stat.pid, stat.ppid)
    } catch {
      // Process exited during scan.
    }
  })
  const protectedPids = collectAncestorPids(process.pid, parentByPid)
  const scanPids: Array<[number, number]> = []
  for (const [pid, ppid] of parentByPid) {
    // Skip kernel threads (kthreadd PID 2 and its children) and protected ancestors.
    if (pid === 2 || ppid === 2 || protectedPids.has(pid)) continue
    scanPids.push([pid, ppid])
  }
  const bySession = new Map<string, LinuxOwnedProcessEntry[]>()
  await forEachConcurrent(scanPids, PROC_READ_CONCURRENCY, async ([pid, ppid]) => {
    try {
      const env = parseLinuxEnviron(await readFile(`/proc/${pid}/environ`))
      const sessionId = env[PHI_OWNER_SESSION_ENV]
      if (!sessionId) return
      const callId = env[PHI_OWNER_TOOL_CALL_ENV]
      const cmdRaw = await readFile(`/proc/${pid}/cmdline`).catch(() => Buffer.alloc(0))
      const cmd = cmdRaw.toString('utf8').split('\0').filter(Boolean).join(' ').trim()
      let list = bySession.get(sessionId)
      if (!list) {
        list = []
        bySession.set(sessionId, list)
      }
      list.push({
        pid,
        ppid,
        sessionId,
        command: cleanShellCommand(cmd || `pid ${pid}`),
        ...(callId ? { toolCallId: callId } : {}),
        hasAgentRunEnv: env[PHI_OWNER_AGENT_RUN_ENV] !== undefined
      })
    } catch {
      // Process exited or unreadable.
    }
  })
  return { parentByPid, protectedPids, bySession }
}

async function discoverLinuxOrphans(
  sessionId: string,
  trackedRoots: readonly number[],
  trackedToolCallIds: ReadonlySet<string>,
  isStreaming: boolean,
  fresh = false
): Promise<OwnedProcessCandidate[]> {
  const snapshot = await coalesceLinuxSnapshot(fresh)
  if (!snapshot) return []
  const sessionEntries = snapshot.bySession.get(sessionId)
  if (!sessionEntries || sessionEntries.length === 0) return []
  const { parentByPid, protectedPids } = snapshot
  const trackedSet = new Set(collectDescendantPids(trackedRoots, parentByPid))
  const matched = new Map<number, OwnedProcessCandidate>()
  for (const entry of sessionEntries) {
    if (protectedPids.has(entry.pid) || trackedSet.has(entry.pid)) continue
    if (isStreaming && !isReparentedOrphan(entry.ppid, protectedPids)) continue
    // Skip active subagent foreground children, but surface detached/reparented subagent orphans (`nohup ... &`).
    if (entry.hasAgentRunEnv && !isReparentedOrphan(entry.ppid, protectedPids)) continue
    if (entry.toolCallId && trackedToolCallIds.has(entry.toolCallId)) continue
    matched.set(entry.pid, {
      pid: entry.pid,
      ppid: entry.ppid,
      command: entry.command,
      ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {})
    })
  }
  return collapseToRootCandidates(matched, parentByPid)
}

function isMacEntryTrackedByCall(
  command: string,
  trackedToolCallIds: ReadonlySet<string>
): boolean {
  for (const callId of trackedToolCallIds) {
    if (hasExactWhitespaceBoundedToken(command, PHI_OWNER_TOOL_CALL_ENV, callId)) return true
  }
  return false
}

function toMacOrphanCandidate(
  entry: MacProcessEntry,
  sessionId: string,
  protectedPids: ReadonlySet<number>,
  trackedSet: ReadonlySet<number>,
  trackedToolCallIds: ReadonlySet<string>,
  isStreaming: boolean
): OwnedProcessCandidate | undefined {
  if (entry.pid <= 1 || protectedPids.has(entry.pid) || trackedSet.has(entry.pid)) return undefined
  if (isStreaming && !isReparentedOrphan(entry.ppid, protectedPids)) return undefined
  if (!hasExactWhitespaceBoundedToken(entry.command, PHI_OWNER_SESSION_ENV, sessionId)) {
    return undefined
  }
  // Skip active subagent foreground children, but surface detached/reparented subagent orphans (`nohup ... &`).
  if (
    entry.command.includes(`${PHI_OWNER_AGENT_RUN_ENV}=`) &&
    !isReparentedOrphan(entry.ppid, protectedPids)
  ) {
    return undefined
  }
  if (isMacEntryTrackedByCall(entry.command, trackedToolCallIds)) return undefined
  const callIdMatch = MAC_PS_TOOL_CALL_RE.exec(entry.command)
  return {
    pid: entry.pid,
    ppid: entry.ppid,
    command: cleanShellCommand(entry.command, true),
    ...(callIdMatch?.[1] ? { toolCallId: callIdMatch[1] } : {})
  }
}

async function discoverMacOrphans(
  sessionId: string,
  trackedRoots: readonly number[],
  trackedToolCallIds: ReadonlySet<string>,
  isStreaming: boolean,
  fresh = false
): Promise<OwnedProcessCandidate[]> {
  const snapshot = await coalesceMacSnapshot(fresh)
  if (!snapshot) return []
  const sessionEntries = snapshot.bySession.get(sessionId)
  if (!sessionEntries || sessionEntries.length === 0) return []
  const { parentByPid, protectedPids } = snapshot
  const trackedSet = new Set(collectDescendantPids(trackedRoots, parentByPid))
  const matched = new Map<number, OwnedProcessCandidate>()
  for (const entry of sessionEntries) {
    const candidate = toMacOrphanCandidate(
      entry,
      sessionId,
      protectedPids,
      trackedSet,
      trackedToolCallIds,
      isStreaming
    )
    if (candidate) matched.set(candidate.pid, candidate)
  }
  return collapseToRootCandidates(matched, parentByPid)
}

async function discoverOwnedToolCallPids(sessionId: string, toolCallId: string): Promise<number[]> {
  if (!isSafeOwnershipToken(sessionId) || !isSafeOwnershipToken(toolCallId)) return []
  if (process.platform === 'linux') {
    const snapshot = await coalesceLinuxSnapshot(true)
    const sessionEntries = snapshot?.bySession.get(sessionId)
    if (!sessionEntries || sessionEntries.length === 0) return []
    return sessionEntries
      .filter((entry) => entry.toolCallId === toolCallId)
      .map((entry) => entry.pid)
  }
  if (process.platform === 'darwin') {
    const snapshot = await coalesceMacSnapshot(true)
    const sessionEntries = snapshot?.bySession.get(sessionId)
    if (!snapshot || !sessionEntries || sessionEntries.length === 0) return []
    return sessionEntries
      .filter(
        (entry) =>
          entry.pid > 1 &&
          !snapshot.protectedPids.has(entry.pid) &&
          hasExactWhitespaceBoundedToken(entry.command, PHI_OWNER_SESSION_ENV, sessionId) &&
          hasExactWhitespaceBoundedToken(entry.command, PHI_OWNER_TOOL_CALL_ENV, toolCallId)
      )
      .map((entry) => entry.pid)
  }
  return []
}

function collapseToRootCandidates(
  matched: ReadonlyMap<number, OwnedProcessCandidate>,
  parentByPid: ReadonlyMap<number, number>
): OwnedProcessCandidate[] {
  const roots: OwnedProcessCandidate[] = []
  for (const candidate of matched.values()) {
    let cur = candidate.ppid
    let hasMatchedAncestor = false
    const seen = new Set<number>([candidate.pid])
    while (cur > 1 && !seen.has(cur)) {
      if (matched.has(cur)) {
        hasMatchedAncestor = true
        break
      }
      seen.add(cur)
      cur = parentByPid.get(cur) ?? 0
    }
    if (!hasMatchedAncestor) roots.push(candidate)
  }
  return roots
}

function execContainerPs(
  binary: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
): Promise<string | undefined> {
  const useCache = env === undefined
  if (useCache) {
    const blockedUntil = missingContainerBinUntil.get(binary)
    if (blockedUntil !== undefined && blockedUntil > Date.now()) return Promise.resolve(undefined)
  }
  return new Promise((resolve) => {
    try {
      execFile(
        binary,
        [...args],
        {
          maxBuffer: 512 * 1024,
          timeout: CONTAINER_PS_TIMEOUT_MS,
          encoding: 'utf8',
          env: containerCliEnv(env)
        },
        (error, stdout) => {
          if (error) {
            if (useCache && (error as NodeJS.ErrnoException).code === 'ENOENT') {
              missingContainerBinUntil.set(binary, Date.now() + CONTAINER_BIN_ENOENT_TTL_MS)
            }
            resolve(undefined)
            return
          }
          if (useCache) missingContainerBinUntil.delete(binary)
          resolve(stdout)
        }
      )
    } catch {
      resolve(undefined)
    }
  })
}

async function readAllOwnedContainers(
  bins: readonly string[],
  env?: NodeJS.ProcessEnv
): Promise<ReadonlyMap<string, DetachedContainerEntry[]>> {
  const bySession = new Map<string, DetachedContainerEntry[]>()
  await Promise.all(
    bins.map(async (bin) => {
      // Keep {{.Command}} as the final column so literal tabs inside container commands cannot shift labels.
      const out = await execContainerPs(
        bin,
        [
          'ps',
          '--filter',
          'status=running',
          '--filter',
          `label=${PHI_CONTAINER_SESSION_LABEL}`,
          '--format',
          `{{.ID}}\t{{.Label "${PHI_CONTAINER_SESSION_LABEL}"}}\t{{.Label "${PHI_CONTAINER_TOOL_CALL_LABEL}"}}\t{{.Image}}\t{{.Command}}`
        ],
        env
      )
      if (!out) return
      for (const line of out.split(/\r?\n/)) {
        const parts = line.split('\t')
        const id = parts[0]?.trim() ?? ''
        const sessionId = parts[1]?.trim() ?? ''
        const callId = parts[2]?.trim() ?? ''
        const image = parts[3]?.trim() ?? ''
        const cmd = parts.slice(4).join('\t').trim()
        if (!id || !sessionId || !/^[A-Za-z0-9_.-]{4,128}$/.test(id)) continue
        let list = bySession.get(sessionId)
        if (!list) {
          list = []
          bySession.set(sessionId, list)
        }
        list.push({ bin, id, image, cmd, sessionId, callId })
      }
    })
  )
  return bySession
}

function coalesceAllOwnedContainers(): Promise<ReadonlyMap<string, DetachedContainerEntry[]>> {
  const now = Date.now()
  if (cachedContainerSnapshot && cachedContainerSnapshot.expiresAt > now) {
    return cachedContainerSnapshot.promise
  }
  const promise = readAllOwnedContainers(CONTAINER_SHIM_BINARIES)
  cachedContainerSnapshot = { expiresAt: now + PROCESS_SNAPSHOT_COALESCE_MS, promise }
  return promise
}

function toDetachedContainerRecords(
  sessionId: string,
  entries: readonly DetachedContainerEntry[],
  trackedToolCallIds: ReadonlySet<string>
): OrphanedShellJobRecord[] {
  const records: OrphanedShellJobRecord[] = []
  for (const entry of entries) {
    // Deduplicate foreground containers already represented by a running async bash job.
    if (entry.callId && trackedToolCallIds.has(entry.callId)) continue
    const jobId = `container:${entry.bin}:${entry.id}`
    const summary = [entry.bin, 'run', entry.image, entry.cmd]
      .filter(Boolean)
      .join(' ')
      .slice(0, 300)
    const description = entry.callId ? getShellJobDescription(sessionId, entry.callId) : undefined
    records.push({
      agentSessionId: sessionId,
      jobId,
      state: 'running',
      command: summary,
      ...(description ? { description } : {}),
      startedAt: stableStartedAt(`${sessionId}:${jobId}`)
    })
  }
  return records
}

async function listDetachedSessionContainersDirect(
  sessionId: string,
  bins: readonly string[],
  trackedToolCallIds: ReadonlySet<string>,
  env?: NodeJS.ProcessEnv
): Promise<OrphanedShellJobRecord[]> {
  const entries: DetachedContainerEntry[] = []
  await Promise.all(
    bins.map(async (bin) => {
      const out = await execContainerPs(
        bin,
        [
          'ps',
          '--filter',
          'status=running',
          '--filter',
          `label=${PHI_CONTAINER_SESSION_LABEL}=${sessionId}`,
          '--format',
          `{{.ID}}\t{{.Image}}\t{{.Command}}\t{{.Label "${PHI_CONTAINER_TOOL_CALL_LABEL}"}}`
        ],
        env
      )
      if (!out) return
      for (const line of out.split(/\r?\n/)) {
        const [id, image, cmd, callId] = line.split('\t').map((part) => part?.trim() ?? '')
        if (!id || !/^[A-Za-z0-9_.-]{4,128}$/.test(id)) continue
        entries.push({ bin, id, image, cmd, sessionId, callId })
      }
    })
  )
  return toDetachedContainerRecords(sessionId, entries, trackedToolCallIds)
}

async function listDetachedSessionContainers(
  sessionId: string,
  bins: readonly string[],
  trackedToolCallIds: ReadonlySet<string>,
  env?: NodeJS.ProcessEnv
): Promise<OrphanedShellJobRecord[]> {
  if (!isSafeOwnershipToken(sessionId)) return []
  if (env !== undefined || bins !== CONTAINER_SHIM_BINARIES) {
    return listDetachedSessionContainersDirect(sessionId, bins, trackedToolCallIds, env)
  }
  const bySession = await coalesceAllOwnedContainers()
  const entries = bySession.get(sessionId)
  return entries && entries.length > 0
    ? toDetachedContainerRecords(sessionId, entries, trackedToolCallIds)
    : []
}

/**
 * Surfaces detached background processes (`nohup ... &`, `cmd &`) and detached
 * `docker run -d` containers owned by this session that are not tracked by
 * `asyncJobManager`, so users can monitor and kill them from the UI.
 */
export async function listOrphanedSessionShellJobs(options: {
  sessionId: string
  isStreaming: boolean
  trackedPids: readonly number[]
  trackedToolCallIds?: ReadonlySet<string>
  containerRuntimeBins?: readonly string[]
  env?: NodeJS.ProcessEnv
}): Promise<OrphanedShellJobRecord[]> {
  const bins = options.containerRuntimeBins ?? CONTAINER_SHIM_BINARIES
  const trackedCalls = options.trackedToolCallIds ?? new Set<string>()
  const [orphans, containers, clusterJobs] = await Promise.all([
    discoverOwnedOrphanCandidates(
      options.sessionId,
      options.trackedPids,
      trackedCalls,
      options.isStreaming
    ),
    listDetachedSessionContainers(options.sessionId, bins, trackedCalls, options.env),
    listOwnedClusterJobs({ sessionId: options.sessionId, env: options.env }).catch(() => [])
  ])
  const procRecords: OrphanedShellJobRecord[] = orphans.map((proc) => {
    const jobId = `${PROC_JOB_PREFIX}${proc.pid}`
    const description = proc.toolCallId
      ? getShellJobDescription(options.sessionId, proc.toolCallId)
      : undefined
    return {
      agentSessionId: options.sessionId,
      jobId,
      state: 'running',
      command: proc.command,
      ...(description ? { description } : {}),
      startedAt: stableStartedAt(`${options.sessionId}:${jobId}`)
    }
  })
  const liveRecords = [...procRecords, ...containers, ...clusterJobs]
  const liveJobIds = new Set(liveRecords.map((record) => record.jobId))
  const cancelledTombstones = listCancelledOrphans(options.sessionId, liveJobIds)
  return [...liveRecords, ...cancelledTombstones]
}

/**
 * Cancels a synthetic orphaned process (`proc:<pid>`) or container
 * (`container:<bin>:<id>`) job after verifying ownership by `sessionId`.
 * Returns `undefined` when `jobId` is not a synthetic orphaned job id.
 */
export async function cancelOrphanedSessionShellJob(options: {
  sessionId: string
  jobId: string
  env?: NodeJS.ProcessEnv
}): Promise<{ ok: boolean } | undefined> {
  const clusterResult = await cancelOwnedClusterJob(options)
  if (clusterResult !== undefined) return clusterResult
  if (options.jobId.startsWith(PROC_JOB_PREFIX)) {
    const pid = Number(options.jobId.slice(PROC_JOB_PREFIX.length))
    if (!Number.isInteger(pid) || pid <= 1) return { ok: false }
    const candidates = await discoverOwnedOrphanCandidates(
      options.sessionId,
      [],
      new Set(),
      false,
      true
    )
    const matched = candidates.find((item) => item.pid === pid)
    if (!matched) return { ok: false }
    const pids = await snapshotProcessTreePids([pid])
    await terminateTrackedProcessTrees({ pids })
    invalidateProcessSnapshotCaches()
    const description = matched.toolCallId
      ? getShellJobDescription(options.sessionId, matched.toolCallId)
      : undefined
    recordCancelledOrphan(options.sessionId, options.jobId, matched.command, description)
    return { ok: true }
  }
  const match = CONTAINER_JOB_RE.exec(options.jobId)
  if (!match) return undefined
  const [, bin, id] = match
  if (!bin || !id || !isSafeOwnershipToken(options.sessionId)) return { ok: false }
  const verified = await execContainerCli(
    bin,
    [
      'ps',
      '-aq',
      '--filter',
      `id=${id}`,
      '--filter',
      `label=${PHI_CONTAINER_SESSION_LABEL}=${options.sessionId}`
    ],
    CONTAINER_PS_TIMEOUT_MS,
    options.env,
    512 * 1024
  )
  const matchedIds = (verified ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[A-Za-z0-9_.-]{4,128}$/.test(line))
  if (matchedIds.length === 0) return { ok: false }
  await execContainerCli(
    bin,
    ['stop', '-t', '2', ...matchedIds],
    CONTAINER_STOP_TIMEOUT_MS,
    options.env,
    512 * 1024
  )
  await execContainerCli(
    bin,
    ['rm', '-f', ...matchedIds],
    CONTAINER_RM_TIMEOUT_MS,
    options.env,
    512 * 1024
  )
  invalidateProcessSnapshotCaches()
  recordCancelledOrphan(options.sessionId, options.jobId, `${bin} run ${id}`)
  return { ok: true }
}

interface SessionAsyncJobOutputStreamLike {
  readonly id: number
  readonly lines: number
  readonly binary?: boolean
}

interface SessionAsyncJobOutputSetLike {
  list(): Promise<readonly SessionAsyncJobOutputStreamLike[]>
  readLines(
    streamId: number,
    request: { from: number; max: number; newest?: boolean }
  ): Promise<{ readonly lines: readonly string[] } | undefined>
}

interface SessionAsyncJobLike {
  id: string
  type: string
  status: string
  queued?: boolean
  startTime: number
  endTime?: number
  label?: string
  progressText?: string
  errorText?: string
  resultText?: string
  resultTail?: { readonly lines?: readonly string[] }
  outputs?: SessionAsyncJobOutputSetLike
  process?: { pid?: number; command?: string }
  pid?: number
}

const LIVE_SHELL_STREAM_TAIL_LINES = 20

async function resolveManagedBashJobOutput(job: SessionAsyncJobLike): Promise<string> {
  let raw = ''
  if (job.resultTail?.lines?.length) {
    raw = job.resultTail.lines.join('\n')
    if (job.status === 'failed' && job.errorText?.trim() && !raw.includes(job.errorText.trim())) {
      raw = `${raw}\n${job.errorText.trim()}`
    }
  } else if (job.status === 'running' && job.progressText?.trim()) {
    raw = job.progressText
  } else if (
    job.outputs &&
    typeof job.outputs.list === 'function' &&
    typeof job.outputs.readLines === 'function'
  ) {
    try {
      const streams = await job.outputs.list()
      const primary =
        streams.find((stream) => stream.id === 0 && !stream.binary && stream.lines > 0) ??
        streams.find((stream) => !stream.binary && stream.lines > 0)
      if (primary) {
        const tail = await job.outputs.readLines(primary.id, {
          from: 1,
          max: LIVE_SHELL_STREAM_TAIL_LINES,
          newest: true
        })
        if (tail?.lines?.length) raw = tail.lines.join('\n')
      }
    } catch {
      // Output stream inspection is best-effort; fall back to scalar job text.
    }
  }
  if (!raw.trim()) {
    raw = job.errorText || job.resultText || job.progressText || ''
  }
  const redacted = redactSensitiveText(raw).trim()
  return redacted ? redacted.slice(-BACKGROUND_SHELL_OUTPUT_TAIL_CHARS) : ''
}

export interface SessionShellJobManagerLike {
  getAllJobs(): readonly SessionAsyncJobLike[]
  getJob?(jobId: string): SessionAsyncJobLike | undefined
  getRunningJobs?(): readonly SessionAsyncJobLike[]
  cancel(jobId: string): boolean
}

export async function listShellJobsForSession(options: {
  sessionId: string
  manager: SessionShellJobManagerLike | undefined
  isStreaming: boolean
}): Promise<unknown[]> {
  const managed = options.manager
    ? (
        await Promise.all(
          options.manager.getAllJobs().map(async (job) => {
            if (job.type !== 'bash') return []
            const output = await resolveManagedBashJobOutput(job)
            const toolCallId = extractAsyncJobToolCallId(job)
            const description = toolCallId
              ? getShellJobDescription(options.sessionId, toolCallId)
              : undefined
            return [
              {
                agentSessionId: options.sessionId,
                jobId: job.id,
                state: job.queued && job.status === 'running' ? 'queued' : job.status,
                command: displayShellJobCommand(job),
                ...(description ? { description } : {}),
                startedAt: job.startTime,
                ...(typeof job.endTime === 'number' && Number.isFinite(job.endTime)
                  ? { completedAt: job.endTime }
                  : {}),
                ...(output ? { output } : {})
              }
            ]
          })
        )
      ).flat()
    : []
  const allManagedJobs = options.manager?.getAllJobs() ?? []
  const trackedToolCallIds = new Set<string>()
  for (const job of allManagedJobs) {
    const callId = extractAsyncJobToolCallId(job, options.sessionId)
    if (callId) trackedToolCallIds.add(callId)
  }
  const { jobs: foreground, toolCallIds: foregroundCallIds } = listLongRunningForegroundShellJobs({
    sessionId: options.sessionId,
    trackedToolCallIds
  })
  for (const callId of foregroundCallIds) trackedToolCallIds.add(callId)
  const orphans = await listOrphanedSessionShellJobs({
    sessionId: options.sessionId,
    isStreaming: options.isStreaming,
    trackedPids: collectRunningAsyncJobPids(options.manager),
    trackedToolCallIds
  }).catch(() => [])
  return [...managed, ...foreground, ...orphans]
}

async function cancelForegroundShellJobForSession(options: {
  sessionId: string
  toolCallId: string
  manager: SessionShellJobManagerLike | undefined
  isStreaming: boolean
  discoverToolCallPids?: (sessionId: string, toolCallId: string) => Promise<number[]>
}): Promise<{ ok: boolean }> {
  const wasActive = cancelForegroundShellJob(options.sessionId, options.toolCallId)
  const discover = options.discoverToolCallPids ?? discoverOwnedToolCallPids
  const matchedPids = await discover(options.sessionId, options.toolCallId)
  const pids = matchedPids.length > 0 ? await snapshotProcessTreePids(matchedPids) : []
  if (!wasActive && pids.length === 0) return { ok: false }
  await cleanupCancelledShellJob({
    sessionId: options.sessionId,
    pids,
    toolCallId: options.toolCallId,
    noOtherRunningJobs: (options.manager?.getRunningJobs?.() ?? []).length === 0,
    isStreaming: options.isStreaming
  })
  invalidateProcessSnapshotCaches()
  return { ok: true }
}

export async function cancelShellJobForSession(options: {
  sessionId: string
  jobId: string
  manager: SessionShellJobManagerLike | undefined
  isStreaming: boolean
  /** Test seam for environments where `/bin/ps` is sandbox-restricted; production uses `discoverOwnedToolCallPids`. */
  discoverToolCallPids?: (sessionId: string, toolCallId: string) => Promise<number[]>
}): Promise<{ ok: boolean }> {
  if (options.jobId.startsWith(FOREGROUND_SHELL_JOB_PREFIX)) {
    const toolCallId = options.jobId.slice(FOREGROUND_SHELL_JOB_PREFIX.length).trim()
    if (!toolCallId) return { ok: false }
    return cancelForegroundShellJobForSession({ ...options, toolCallId })
  }
  const orphanResult = await cancelOrphanedSessionShellJob({
    sessionId: options.sessionId,
    jobId: options.jobId
  })
  if (orphanResult !== undefined) return orphanResult
  if (!options.manager) return { ok: false }
  const job = options.manager.getJob?.(options.jobId)
  const pids = await snapshotProcessTreePids(collectAsyncJobPids(job))
  const ok = options.manager.cancel(options.jobId)
  if (ok) {
    await cleanupCancelledShellJob({
      sessionId: options.sessionId,
      pids,
      toolCallId: extractAsyncJobToolCallId(job, options.sessionId),
      noOtherRunningJobs: (options.manager.getRunningJobs?.() ?? []).length === 0,
      isStreaming: options.isStreaming
    })
    invalidateProcessSnapshotCaches()
  }
  return { ok }
}
