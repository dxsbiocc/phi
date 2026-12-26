import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'

import {
  CONTAINER_SHIM_BINARIES,
  PHI_CONTAINER_AGENT_RUN_LABEL,
  PHI_CONTAINER_SESSION_LABEL,
  PHI_CONTAINER_TOOL_CALL_LABEL,
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  extractBashOwnerToolCallId,
  lookupBackgroundJobToolCallId,
  stripLeadingBashOwnershipHeaders,
  unwrapBoundBashCommand,
  unwrapOsSandboxBashCommand
} from '../phi-extension'

export interface OwnedProcessCleanupOptions {
  sessionId: string
  agentRunId?: string
  extraPids?: readonly number[]
  graceMs?: number
  /** Internal test seam used when a sandbox blocks executing setuid `/bin/ps` on macOS. */
  macPsSnapshot?: () => Promise<{ stdout: string; childPid?: number } | undefined>
  /** Internal test seam for container CLI binaries (defaults to `['docker', 'podman']`). */
  containerRuntimeBins?: readonly string[]
  /** Internal test seam for container CLI environment (defaults to `process.env`). */
  containerEnv?: NodeJS.ProcessEnv
}

export interface OwnedContainerCleanupOptions {
  sessionId: string
  agentRunId?: string
  toolCallId?: string
  /** When set, skips containers created after this epoch ms so async abort cleanup never kills a newer turn's container. */
  createdBeforeMs?: number
  containerRuntimeBins?: readonly string[]
  env?: NodeJS.ProcessEnv
}

export interface TrackedProcessTreeCleanupOptions {
  pids: readonly number[]
  graceMs?: number
  macPsSnapshot?: () => Promise<{ stdout: string; childPid?: number } | undefined>
}

export interface OwnedProcessCleanupResult {
  matchedPids: number[]
  terminatedPids: number[]
  forceKilledPids: number[]
  terminatedContainers?: string[]
  terminatedClusterJobs?: string[]
}

export interface LinuxProcessStat {
  pid: number
  comm: string
  state: string
  ppid: number
  pgid: number
}

export interface MacProcessEntry {
  pid: number
  pgid: number
  ppid: number
  command: string
}

interface MatchedProcess {
  pid: number
  pgid: number
}

const DEFAULT_GRACE_MS = 350
const POLL_INTERVAL_MS = 35
const POST_SIGKILL_WAIT_MS = 150
const POST_SIGKILL_POLL_MS = 15
const PS_MAX_BUFFER = 16 * 1024 * 1024
const PS_TIMEOUT_MS = 3_000
const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function isSafeOwnershipToken(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return false
    if (/\s/.test(value[index]!)) return false
  }
  return true
}

export function parseLinuxEnviron(raw: Buffer | string): Record<string, string> {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8')
  const env: Record<string, string> = {}
  if (text.length === 0) return env
  for (const entry of text.split('\0')) {
    if (entry.length === 0) continue
    const eq = entry.indexOf('=')
    if (eq <= 0) continue
    const key = entry.slice(0, eq)
    if (FORBIDDEN_ENV_KEYS.has(key)) continue
    env[key] = entry.slice(eq + 1)
  }
  return env
}

export function parseLinuxStat(raw: string): LinuxProcessStat | undefined {
  const openParen = raw.indexOf('(')
  const closeParen = raw.lastIndexOf(')')
  if (openParen <= 0 || closeParen <= openParen) return undefined
  const pid = Number(raw.slice(0, openParen).trim())
  const comm = raw.slice(openParen + 1, closeParen)
  const fields = raw
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/)
  if (fields.length < 3) return undefined
  const state = fields[0]!
  const ppid = Number(fields[1])
  const pgid = Number(fields[2])
  if (
    !Number.isInteger(pid) ||
    pid <= 0 ||
    state.length === 0 ||
    !Number.isInteger(ppid) ||
    ppid < 0 ||
    !Number.isInteger(pgid) ||
    pgid < 0
  ) {
    return undefined
  }
  return { pid, comm, state, ppid, pgid }
}

export function parseMacPsEwwOutput(raw: string): MacProcessEntry[] {
  const entries: MacProcessEntry[] = []
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const pgid = Number(match[2])
    const ppid = Number(match[3])
    const command = match[4]!
    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !Number.isInteger(pgid) ||
      pgid < 0 ||
      !Number.isInteger(ppid) ||
      ppid < 0
    ) {
      continue
    }
    entries.push({ pid, pgid, ppid, command })
  }
  return entries
}

export function collectAncestorPids(
  selfPid: number,
  parentByPid: ReadonlyMap<number, number>
): Set<number> {
  const ancestors = new Set<number>()
  let current: number | undefined = selfPid
  while (current !== undefined && Number.isInteger(current) && current > 0) {
    if (ancestors.has(current)) break
    ancestors.add(current)
    const parent = parentByPid.get(current)
    if (parent === undefined || parent <= 1 || parent === current) break
    current = parent
  }
  return ancestors
}

export function collectDescendantPids(
  rootPids: readonly number[],
  parentByPid: ReadonlyMap<number, number>
): Set<number> {
  const roots = new Set<number>()
  for (const pid of rootPids) {
    if (Number.isInteger(pid) && pid > 1) roots.add(pid)
  }
  if (roots.size === 0) return roots
  const childrenByParent = new Map<number, number[]>()
  for (const [pid, ppid] of parentByPid) {
    if (!Number.isInteger(pid) || pid <= 1 || !Number.isInteger(ppid) || ppid <= 0) continue
    let list = childrenByParent.get(ppid)
    if (!list) {
      list = []
      childrenByParent.set(ppid, list)
    }
    list.push(pid)
  }
  const result = new Set<number>(roots)
  const queue = [...roots]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const child of childrenByParent.get(current) ?? []) {
      if (result.has(child)) continue
      result.add(child)
      queue.push(child)
    }
  }
  return result
}

function normalizeExtraPids(pids: readonly number[] | undefined): number[] {
  if (!pids || pids.length === 0) return []
  const unique = new Set<number>()
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) unique.add(pid)
  }
  return [...unique]
}

function readHeldProcessPids(pidsFn: (() => unknown) | undefined): number[] {
  if (typeof pidsFn !== 'function') return []
  try {
    const raw = pidsFn()
    return Array.isArray(raw) ? raw.filter((pid): pid is number => typeof pid === 'number') : []
  } catch {
    return []
  }
}

export function collectAsyncJobPids(job: unknown): number[] {
  if (!job || typeof job !== 'object') return []
  const record = job as {
    pid?: unknown
    process?: { pids?: () => unknown; adoptablePid?: unknown; pid?: unknown }
  }
  const pids: number[] = []
  if (typeof record.pid === 'number') pids.push(record.pid)
  const processInfo = record.process
  if (!processInfo) return normalizeExtraPids(pids)
  if (typeof processInfo.adoptablePid === 'number') pids.push(processInfo.adoptablePid)
  if (typeof processInfo.pid === 'number') pids.push(processInfo.pid)
  pids.push(...readHeldProcessPids(processInfo.pids))
  return normalizeExtraPids(pids)
}

export function collectRunningAsyncJobPids(manager: unknown): number[] {
  if (!manager || typeof manager !== 'object') return []
  const getRunningJobs = (manager as { getRunningJobs?: () => unknown }).getRunningJobs
  if (typeof getRunningJobs !== 'function') return []
  try {
    const jobs = getRunningJobs.call(manager)
    if (!Array.isArray(jobs)) return []
    return normalizeExtraPids(jobs.flatMap((job) => collectAsyncJobPids(job)))
  } catch {
    return []
  }
}

export function cleanShellCommand(raw: string, stripPsEnvTail = false): string {
  // macOS `ps axeww -o pid=,pgid=,ppid=,command=` appends ` KEY=VALUE ...` env pairs after argv;
  // Linux `/proc/<pid>/cmdline` and tool args contain argv only and may include legitimate `KEY=VALUE` args.
  const withoutEnvTail = stripPsEnvTail
    ? raw.replace(/\s+[A-Z_][A-Z0-9_]*=[\s\S]*$/, '').trim()
    : raw.trim()
  const stripped = stripLeadingBashOwnershipHeaders(
    unwrapOsSandboxBashCommand(withoutEnvTail || raw.trim())
  )
  const unwrapped = unwrapBoundBashCommand(stripped)
  const normalized = (unwrapped ?? stripped).replace(/\s+/g, ' ').trim()
  return (normalized || raw.trim()).slice(0, 300)
}

export function displayShellJobCommand(job: unknown): string {
  if (!job || typeof job !== 'object') return ''
  const record = job as { label?: unknown; process?: { command?: unknown } }
  const raw =
    typeof record.process?.command === 'string' && record.process.command.trim().length > 0
      ? record.process.command
      : typeof record.label === 'string'
        ? record.label
        : ''
  return raw ? cleanShellCommand(raw) : ''
}

export function selectSafeProcessGroups(
  matched: readonly MatchedProcess[],
  protectedPgids: ReadonlySet<number>
): number[] {
  const groups = new Set<number>()
  for (const proc of matched) {
    if (Number.isInteger(proc.pgid) && proc.pgid > 1 && !protectedPgids.has(proc.pgid)) {
      groups.add(proc.pgid)
    }
  }
  return [...groups]
}

export function hasExactWhitespaceBoundedToken(
  haystack: string,
  key: string,
  value: string
): boolean {
  const needle = `${key}=${value}`
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    const beforeOk = index === 0 || /\s/.test(haystack[index - 1]!)
    const afterIndex = index + needle.length
    const afterOk = afterIndex === haystack.length || /\s/.test(haystack[afterIndex]!)
    if (beforeOk && afterOk) return true
    index = haystack.indexOf(needle, index + 1)
  }
  return false
}

async function readLinuxStat(pid: number): Promise<LinuxProcessStat | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8')
    return parseLinuxStat(raw)
  } catch {
    return undefined
  }
}

async function collectLinuxProtectedAncestors(): Promise<{
  protectedPids: Set<number>
  protectedPgids: Set<number>
}> {
  const protectedPids = new Set<number>()
  const protectedPgids = new Set<number>([0, 1])
  let current = process.pid
  while (Number.isInteger(current) && current > 0 && !protectedPids.has(current)) {
    protectedPids.add(current)
    const stat = await readLinuxStat(current)
    if (!stat) break
    if (stat.pgid > 0) protectedPgids.add(stat.pgid)
    if (stat.ppid <= 1 || stat.ppid === current) break
    current = stat.ppid
  }
  return { protectedPids, protectedPgids }
}

async function readLinuxMatchingProcess(
  entry: string,
  protectedPids: ReadonlySet<number>,
  sessionId: string,
  agentRunId: string | undefined
): Promise<MatchedProcess | undefined> {
  if (!/^\d+$/.test(entry)) return undefined
  const pid = Number(entry)
  if (!Number.isInteger(pid) || pid <= 1 || protectedPids.has(pid)) return undefined

  let rawEnv: Buffer
  try {
    rawEnv = await readFile(`/proc/${pid}/environ`)
  } catch {
    return undefined
  }
  const env = parseLinuxEnviron(rawEnv)
  if (env[PHI_OWNER_SESSION_ENV] !== sessionId) return undefined
  if (agentRunId !== undefined && env[PHI_OWNER_AGENT_RUN_ENV] !== agentRunId) return undefined

  const stat = await readLinuxStat(pid)
  return { pid, pgid: stat?.pgid ?? 0 }
}

async function discoverLinuxOwnedProcesses(
  sessionId: string | undefined,
  agentRunId: string | undefined,
  extraPids: readonly number[] = []
): Promise<{ matched: MatchedProcess[]; protectedPgids: Set<number> }> {
  const { protectedPids, protectedPgids } = await collectLinuxProtectedAncestors()
  const normalizedExtra = normalizeExtraPids(extraPids).filter((pid) => !protectedPids.has(pid))
  let procEntries: string[]
  try {
    procEntries = await readdir('/proc')
  } catch {
    return {
      matched: normalizedExtra.map((pid) => ({ pid, pgid: 0 })),
      protectedPgids
    }
  }

  const matched: MatchedProcess[] = []
  if (sessionId !== undefined) {
    for (const entry of procEntries) {
      const proc = await readLinuxMatchingProcess(entry, protectedPids, sessionId, agentRunId)
      if (proc) matched.push(proc)
    }
  }

  const treeRoots = [...normalizedExtra, ...matched.map((proc) => proc.pid)]
  if (treeRoots.length > 0) {
    const parentByPid = new Map<number, number>()
    const pgidByPid = new Map<number, number>()
    for (const entry of procEntries) {
      if (!/^\d+$/.test(entry)) continue
      const pid = Number(entry)
      if (!Number.isInteger(pid) || pid <= 1) continue
      const stat = await readLinuxStat(pid)
      if (!stat) continue
      parentByPid.set(stat.pid, stat.ppid)
      pgidByPid.set(stat.pid, stat.pgid)
    }
    for (const pid of collectDescendantPids(treeRoots, parentByPid)) {
      if (protectedPids.has(pid)) continue
      matched.push({ pid, pgid: pgidByPid.get(pid) ?? 0 })
    }
  }

  return { matched, protectedPgids }
}

function execPsCommand(
  binary: string,
  args: readonly string[]
): Promise<{ stdout: string; childPid?: number }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      [...args],
      { maxBuffer: PS_MAX_BUFFER, timeout: PS_TIMEOUT_MS, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve({ stdout, childPid: child.pid })
      }
    )
  })
}

export async function snapshotMacProcesses(): Promise<
  { stdout: string; childPid?: number } | undefined
> {
  // BSD `axeww` includes processes without a controlling terminal (`x`, required for
  // detached/setsid background scripts), all users for full ppid ancestor walks (`a`),
  // process environments (`e`), and unlimited width (`ww`).
  const args = ['axeww', '-o', 'pid=,pgid=,ppid=,command=']
  try {
    return await execPsCommand('/bin/ps', args)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      try {
        return await execPsCommand('ps', args)
      } catch {
        return undefined
      }
    }
    return undefined
  }
}

async function discoverMacOwnedProcesses(
  sessionId: string | undefined,
  agentRunId: string | undefined,
  snapshotter: () => Promise<
    { stdout: string; childPid?: number } | undefined
  > = snapshotMacProcesses,
  extraPids: readonly number[] = []
): Promise<{ matched: MatchedProcess[]; protectedPgids: Set<number> }> {
  const protectedPgids = new Set<number>([0, 1])
  const normalizedExtra = normalizeExtraPids(extraPids)
  const snapshot = await snapshotter()
  if (!snapshot) {
    return {
      matched: normalizedExtra.map((pid) => ({ pid, pgid: 0 })),
      protectedPgids
    }
  }

  const entries = parseMacPsEwwOutput(snapshot.stdout)
  const parentByPid = new Map<number, number>()
  const pgidByPid = new Map<number, number>()
  for (const entry of entries) {
    parentByPid.set(entry.pid, entry.ppid)
    pgidByPid.set(entry.pid, entry.pgid)
  }

  const protectedPids = collectAncestorPids(process.pid, parentByPid)
  if (snapshot.childPid !== undefined) protectedPids.add(snapshot.childPid)
  for (const pid of protectedPids) {
    const pgid = pgidByPid.get(pid)
    if (pgid !== undefined && pgid > 0) protectedPgids.add(pgid)
  }

  const matched: MatchedProcess[] = []
  if (sessionId !== undefined) {
    for (const entry of entries) {
      if (entry.pid <= 1 || protectedPids.has(entry.pid)) continue
      if (!hasExactWhitespaceBoundedToken(entry.command, PHI_OWNER_SESSION_ENV, sessionId)) continue
      if (
        agentRunId !== undefined &&
        !hasExactWhitespaceBoundedToken(entry.command, PHI_OWNER_AGENT_RUN_ENV, agentRunId)
      ) {
        continue
      }
      matched.push({ pid: entry.pid, pgid: entry.pgid })
    }
  }

  const treeRoots = [...normalizedExtra, ...matched.map((proc) => proc.pid)]
  if (treeRoots.length > 0) {
    const safeRoots = treeRoots.filter((pid) => !protectedPids.has(pid))
    for (const pid of collectDescendantPids(safeRoots, parentByPid)) {
      if (protectedPids.has(pid)) continue
      matched.push({ pid, pgid: pgidByPid.get(pid) ?? 0 })
    }
  }

  return { matched, protectedPgids }
}

function trySignal(target: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(target, signal)
    return true
  } catch {
    return false
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM'
  }
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function waitForProcessesToExit(
  pids: readonly number[],
  timeoutMs: number,
  pollIntervalMs: number
): Promise<number[]> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let alive = pids.filter(isPidAlive)
  while (alive.length > 0 && Date.now() < deadline) {
    const remaining = deadline - Date.now()
    await sleepUnref(Math.min(pollIntervalMs, Math.max(1, remaining)))
    alive = alive.filter(isPidAlive)
  }
  return alive
}

function signalMatchedProcesses(
  targets: readonly MatchedProcess[],
  protectedPgids: ReadonlySet<number>,
  signal: NodeJS.Signals
): number[] {
  const signalled = new Set<number>()
  for (const pgid of selectSafeProcessGroups(targets, protectedPgids)) {
    if (!trySignal(-pgid, signal)) continue
    for (const proc of targets) {
      if (proc.pgid === pgid) signalled.add(proc.pid)
    }
  }
  for (const proc of targets) {
    if (trySignal(proc.pid, signal)) signalled.add(proc.pid)
  }
  return [...signalled]
}

async function discoverOwnedBackgroundProcesses(
  options: Pick<
    OwnedProcessCleanupOptions,
    'sessionId' | 'agentRunId' | 'extraPids' | 'macPsSnapshot'
  >
): Promise<{ matched: MatchedProcess[]; protectedPgids: Set<number> }> {
  if (!isSafeOwnershipToken(options.sessionId)) {
    return { matched: [], protectedPgids: new Set() }
  }
  if (options.agentRunId !== undefined && !isSafeOwnershipToken(options.agentRunId)) {
    return { matched: [], protectedPgids: new Set() }
  }
  if (process.platform === 'linux') {
    return discoverLinuxOwnedProcesses(options.sessionId, options.agentRunId, options.extraPids)
  }
  if (process.platform === 'darwin') {
    return discoverMacOwnedProcesses(
      options.sessionId,
      options.agentRunId,
      options.macPsSnapshot,
      options.extraPids
    )
  }
  return { matched: [], protectedPgids: new Set() }
}

interface PreparedProcessTermination {
  readonly uniqueMatched: readonly MatchedProcess[]
  readonly matchedByPid: ReadonlyMap<number, MatchedProcess>
  readonly matchedPids: number[]
  readonly terminatedPids: number[]
  readonly protectedPgids: ReadonlySet<number>
}

function prepareAndSignalDiscoveredProcesses(discovered: {
  matched: MatchedProcess[]
  protectedPgids: Set<number>
}): PreparedProcessTermination {
  const matchedByPid = new Map<number, MatchedProcess>()
  for (const proc of discovered.matched) {
    if (!matchedByPid.has(proc.pid)) matchedByPid.set(proc.pid, proc)
  }
  const uniqueMatched = [...matchedByPid.values()]
  const matchedPids = uniqueMatched.map((proc) => proc.pid)
  const terminatedPids =
    uniqueMatched.length > 0
      ? signalMatchedProcesses(uniqueMatched, discovered.protectedPgids, 'SIGTERM')
      : []
  return {
    uniqueMatched,
    matchedByPid,
    matchedPids,
    terminatedPids,
    protectedPgids: discovered.protectedPgids
  }
}

async function finishPreparedProcessTermination(
  prepared: PreparedProcessTermination,
  graceMsInput?: number
): Promise<OwnedProcessCleanupResult> {
  if (prepared.uniqueMatched.length === 0) {
    return { matchedPids: [], terminatedPids: [], forceKilledPids: [] }
  }
  const graceMs =
    typeof graceMsInput === 'number' && Number.isFinite(graceMsInput)
      ? Math.max(0, graceMsInput)
      : DEFAULT_GRACE_MS
  const survivingPids = await waitForProcessesToExit(
    prepared.matchedPids,
    graceMs,
    POLL_INTERVAL_MS
  )
  if (survivingPids.length === 0) {
    return {
      matchedPids: prepared.matchedPids,
      terminatedPids: prepared.terminatedPids,
      forceKilledPids: []
    }
  }

  const survivingTargets = survivingPids
    .map((pid) => prepared.matchedByPid.get(pid))
    .filter((proc): proc is MatchedProcess => proc !== undefined)
  const forceKilledPids = signalMatchedProcesses(
    survivingTargets,
    prepared.protectedPgids,
    'SIGKILL'
  )
  await waitForProcessesToExit(survivingPids, POST_SIGKILL_WAIT_MS, POST_SIGKILL_POLL_MS)

  return {
    matchedPids: prepared.matchedPids,
    terminatedPids: prepared.terminatedPids,
    forceKilledPids
  }
}

async function terminateDiscoveredProcesses(
  discovered: { matched: MatchedProcess[]; protectedPgids: Set<number> },
  graceMsInput?: number
): Promise<OwnedProcessCleanupResult> {
  const prepared = prepareAndSignalDiscoveredProcesses(discovered)
  return finishPreparedProcessTermination(prepared, graceMsInput)
}

/** True when any live OS child process still carries this session's ownership token. */
export async function hasOwnedBackgroundProcesses(
  options: Pick<OwnedProcessCleanupOptions, 'sessionId' | 'agentRunId' | 'macPsSnapshot'>
): Promise<boolean> {
  const discovered = await discoverOwnedBackgroundProcesses(options)
  return discovered.matched.length > 0
}

/**
 * Captures the full descendant PID tree of `rootPids` BEFORE a manager cancels/kills
 * the root PID (which would otherwise reparent surviving children to PID 1).
 */
export async function snapshotProcessTreePids(rootPids: readonly number[]): Promise<number[]> {
  const normalized = normalizeExtraPids(rootPids)
  if (normalized.length === 0) return []
  if (process.platform === 'linux') {
    const discovered = await discoverLinuxOwnedProcesses(undefined, undefined, normalized)
    return [...new Set([...normalized, ...discovered.matched.map((proc) => proc.pid)])]
  }
  if (process.platform === 'darwin') {
    const discovered = await discoverMacOwnedProcesses(undefined, undefined, undefined, normalized)
    return [...new Set([...normalized, ...discovered.matched.map((proc) => proc.pid)])]
  }
  return normalized
}

export async function snapshotRunningAsyncJobPids(
  manager: Parameters<typeof collectRunningAsyncJobPids>[0]
): Promise<number[]> {
  return snapshotProcessTreePids(collectRunningAsyncJobPids(manager))
}

export function extractAsyncJobToolCallId(
  job: { id?: string; process?: { command?: string } } | undefined,
  sessionId?: string
): string | undefined {
  const raw = job?.process?.command
  const fromCommand =
    typeof raw === 'string' && raw.length > 0 ? extractBashOwnerToolCallId(raw) : undefined
  if (fromCommand) return fromCommand
  if (sessionId && typeof job?.id === 'string' && job.id.length > 0) {
    return lookupBackgroundJobToolCallId(sessionId, job.id)
  }
  return undefined
}

export async function cleanupCancelledShellJob(options: {
  sessionId: string
  pids: readonly number[]
  toolCallId?: string
  noOtherRunningJobs: boolean
  isStreaming: boolean
}): Promise<void> {
  if (options.noOtherRunningJobs && !options.isStreaming) {
    await terminateOwnedBackgroundProcesses({
      sessionId: options.sessionId,
      extraPids: options.pids
    }).catch(() => undefined)
    return
  }
  if (options.pids.length > 0) {
    await terminateTrackedProcessTrees({ pids: options.pids }).catch(() => undefined)
  }
  if (options.toolCallId) {
    await Promise.all([
      terminateOwnedContainers({
        sessionId: options.sessionId,
        toolCallId: options.toolCallId
      }).catch(() => undefined),
      import('./cluster-job-reaper')
        .then(({ terminateOwnedClusterJobs }) =>
          terminateOwnedClusterJobs({
            sessionId: options.sessionId,
            toolCallId: options.toolCallId
          })
        )
        .catch(() => undefined)
    ])
  } else if (options.noOtherRunningJobs) {
    await Promise.all([
      terminateOwnedContainers({ sessionId: options.sessionId }).catch(() => undefined),
      import('./cluster-job-reaper')
        .then(({ terminateOwnedClusterJobs }) =>
          terminateOwnedClusterJobs({ sessionId: options.sessionId })
        )
        .catch(() => undefined)
    ])
  }
}

export async function terminateTrackedProcessTrees(
  options: TrackedProcessTreeCleanupOptions
): Promise<OwnedProcessCleanupResult> {
  const normalized = normalizeExtraPids(options.pids)
  if (normalized.length === 0) {
    return { matchedPids: [], terminatedPids: [], forceKilledPids: [] }
  }
  const discovered =
    process.platform === 'linux'
      ? await discoverLinuxOwnedProcesses(undefined, undefined, normalized)
      : process.platform === 'darwin'
        ? await discoverMacOwnedProcesses(undefined, undefined, options.macPsSnapshot, normalized)
        : { matched: normalized.map((pid) => ({ pid, pgid: 0 })), protectedPgids: new Set([0, 1]) }
  return terminateDiscoveredProcesses(discovered, options.graceMs)
}

const CONTAINER_LIST_TIMEOUT_MS = 3_000
const CONTAINER_STOP_TIMEOUT_MS = 6_000
const CONTAINER_RM_TIMEOUT_MS = 4_000
const FALLBACK_CONTAINER_PATH_DIRS = [
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/Applications/Docker.app/Contents/Resources/bin',
  '/usr/bin',
  '/bin'
]

export function containerCliEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) }
  if (process.platform === 'win32') return env
  const rawPath = env.PATH ?? ''
  const parts = rawPath
    .split(':')
    .filter((dir) => dir.length > 0 && !/\/phi-container-shims-[^/]+$/.test(dir))
  const seen = new Set(parts)
  for (const dir of FALLBACK_CONTAINER_PATH_DIRS) {
    if (!seen.has(dir)) {
      parts.push(dir)
      seen.add(dir)
    }
  }
  env.PATH = parts.join(':')
  return env
}

export function execContainerCli(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  maxBuffer = 1024 * 1024
): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        binary,
        [...args],
        { maxBuffer, timeout: timeoutMs, encoding: 'utf8', env: containerCliEnv(env) },
        (error, stdout) => {
          if (error) {
            resolve(undefined)
            return
          }
          resolve(stdout)
        }
      )
    } catch {
      resolve(undefined)
    }
  })
}

async function filterContainerIdsCreatedBefore(
  bin: string,
  ids: readonly string[],
  createdBeforeMs: number,
  env?: NodeJS.ProcessEnv
): Promise<string[]> {
  if (ids.length === 0) return []
  const inspected = await execContainerCli(
    bin,
    ['inspect', '--format', '{{.Id}}\t{{.Created}}', ...ids],
    CONTAINER_LIST_TIMEOUT_MS,
    env
  )
  if (!inspected) return [...ids]
  const eligible: string[] = []
  for (const line of inspected.split(/\r?\n/)) {
    const [fullId, created] = line.split('\t')
    const id = fullId?.trim() ?? ''
    if (!id || !/^[A-Za-z0-9_.-]{4,128}$/.test(id)) continue
    const createdMs = Date.parse(created?.trim() ?? '')
    // Only skip containers proven to have been created after the abort cutoff.
    if (Number.isFinite(createdMs) && createdMs > createdBeforeMs) continue
    eligible.push(id)
  }
  return eligible
}

/**
 * Stops and force-removes any live Docker/Podman containers labeled with this
 * session's (and optional agent run's) Phi ownership labels.
 */
export async function terminateOwnedContainers(
  options: OwnedContainerCleanupOptions
): Promise<string[]> {
  if (!isSafeOwnershipToken(options.sessionId)) return []
  if (options.agentRunId !== undefined && !isSafeOwnershipToken(options.agentRunId)) return []
  if (options.toolCallId !== undefined && !isSafeOwnershipToken(options.toolCallId)) return []
  const bins = options.containerRuntimeBins ?? CONTAINER_SHIM_BINARIES
  const filterArgs = ['--filter', `label=${PHI_CONTAINER_SESSION_LABEL}=${options.sessionId}`]
  if (options.agentRunId !== undefined) {
    filterArgs.push('--filter', `label=${PHI_CONTAINER_AGENT_RUN_LABEL}=${options.agentRunId}`)
  }
  if (options.toolCallId !== undefined) {
    filterArgs.push('--filter', `label=${PHI_CONTAINER_TOOL_CALL_LABEL}=${options.toolCallId}`)
  }
  const terminated: string[] = []
  await Promise.all(
    bins.map(async (bin) => {
      const raw = await execContainerCli(
        bin,
        ['ps', '-aq', ...filterArgs],
        CONTAINER_LIST_TIMEOUT_MS,
        options.env
      )
      if (!raw) return
      const listedIds = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^[A-Za-z0-9_.-]{4,128}$/.test(line))
      const ids =
        options.createdBeforeMs !== undefined
          ? await filterContainerIdsCreatedBefore(
              bin,
              listedIds,
              options.createdBeforeMs,
              options.env
            )
          : listedIds
      if (ids.length === 0) return
      await execContainerCli(
        bin,
        ['stop', '-t', '2', ...ids],
        CONTAINER_STOP_TIMEOUT_MS,
        options.env
      )
      await execContainerCli(bin, ['rm', '-f', ...ids], CONTAINER_RM_TIMEOUT_MS, options.env)
      for (const id of ids) terminated.push(`${bin}:${id}`)
    })
  )
  return terminated
}

/**
 * Two-phase session abort cleanup:
 * 1. Immediately snapshots owned OS processes and delivers SIGTERM without waiting for graceMs.
 * 2. Returns a detached `finish()` promise that performs grace-wait -> SIGKILL and container/cluster
 *    reclamation scoped to the abort cutoff so `session.abort` can release the UI immediately
 *    without killing work started by a subsequent turn.
 */
export async function startOwnedBackgroundProcessCleanup(
  options: OwnedProcessCleanupOptions
): Promise<{ finish: () => Promise<OwnedProcessCleanupResult> }> {
  const abortCutoffMs = Date.now()
  const discovered = await discoverOwnedBackgroundProcesses(options)
  const prepared = prepareAndSignalDiscoveredProcesses(discovered)
  return {
    finish: async (): Promise<OwnedProcessCleanupResult> => {
      const result = await finishPreparedProcessTermination(prepared, options.graceMs)
      const [terminatedContainers, terminatedClusterJobs] = await Promise.all([
        terminateOwnedContainers({
          sessionId: options.sessionId,
          agentRunId: options.agentRunId,
          createdBeforeMs: abortCutoffMs,
          containerRuntimeBins: options.containerRuntimeBins,
          env: options.containerEnv
        }).catch(() => []),
        import('./cluster-job-reaper')
          .then(({ terminateOwnedClusterJobs }) =>
            terminateOwnedClusterJobs({
              sessionId: options.sessionId,
              agentRunId: options.agentRunId,
              env: options.containerEnv
            })
          )
          .catch(() => [])
      ])
      return {
        ...result,
        ...(terminatedContainers.length > 0 ? { terminatedContainers } : {}),
        ...(terminatedClusterJobs.length > 0 ? { terminatedClusterJobs } : {})
      }
    }
  }
}

export async function terminateOwnedBackgroundProcesses(
  options: OwnedProcessCleanupOptions
): Promise<OwnedProcessCleanupResult> {
  // Kill OS processes FIRST so shell loops (e.g. `while true; do docker run/sbatch ...; done`)
  // cannot respawn containers or cluster jobs after cleanup runs.
  const discovered = await discoverOwnedBackgroundProcesses(options)
  const result = await terminateDiscoveredProcesses(discovered, options.graceMs)
  const [terminatedContainers, terminatedClusterJobs] = await Promise.all([
    terminateOwnedContainers({
      sessionId: options.sessionId,
      agentRunId: options.agentRunId,
      containerRuntimeBins: options.containerRuntimeBins,
      env: options.containerEnv
    }).catch(() => []),
    import('./cluster-job-reaper')
      .then(({ terminateOwnedClusterJobs }) =>
        terminateOwnedClusterJobs({
          sessionId: options.sessionId,
          agentRunId: options.agentRunId,
          env: options.containerEnv
        })
      )
      .catch(() => [])
  ])
  return {
    ...result,
    ...(terminatedContainers.length > 0 ? { terminatedContainers } : {}),
    ...(terminatedClusterJobs.length > 0 ? { terminatedClusterJobs } : {})
  }
}
