import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'

import { PHI_OWNER_AGENT_RUN_ENV, PHI_OWNER_SESSION_ENV } from '../phi-extension'

export interface OwnedProcessCleanupOptions {
  sessionId: string
  agentRunId?: string
  graceMs?: number
  /** Internal test seam used when a sandbox blocks executing setuid `/bin/ps` on macOS. */
  macPsSnapshot?: () => Promise<{ stdout: string; childPid?: number } | undefined>
}

export interface OwnedProcessCleanupResult {
  matchedPids: number[]
  terminatedPids: number[]
  forceKilledPids: number[]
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

function isSafeOwnershipToken(value: unknown): value is string {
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

function hasExactWhitespaceBoundedToken(haystack: string, key: string, value: string): boolean {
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
  sessionId: string,
  agentRunId: string | undefined
): Promise<{ matched: MatchedProcess[]; protectedPgids: Set<number> }> {
  const { protectedPids, protectedPgids } = await collectLinuxProtectedAncestors()
  let procEntries: string[]
  try {
    procEntries = await readdir('/proc')
  } catch {
    return { matched: [], protectedPgids }
  }

  const matched: MatchedProcess[] = []
  for (const entry of procEntries) {
    const proc = await readLinuxMatchingProcess(entry, protectedPids, sessionId, agentRunId)
    if (proc) matched.push(proc)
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

async function snapshotMacProcesses(): Promise<{ stdout: string; childPid?: number } | undefined> {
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
  sessionId: string,
  agentRunId: string | undefined,
  snapshotter: () => Promise<
    { stdout: string; childPid?: number } | undefined
  > = snapshotMacProcesses
): Promise<{ matched: MatchedProcess[]; protectedPgids: Set<number> }> {
  const protectedPgids = new Set<number>([0, 1])
  const snapshot = await snapshotter()
  if (!snapshot) return { matched: [], protectedPgids }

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
  options: Pick<OwnedProcessCleanupOptions, 'sessionId' | 'agentRunId' | 'macPsSnapshot'>
): Promise<{ matched: MatchedProcess[]; protectedPgids: Set<number> }> {
  if (!isSafeOwnershipToken(options.sessionId)) {
    return { matched: [], protectedPgids: new Set() }
  }
  if (options.agentRunId !== undefined && !isSafeOwnershipToken(options.agentRunId)) {
    return { matched: [], protectedPgids: new Set() }
  }
  if (process.platform === 'linux') {
    return discoverLinuxOwnedProcesses(options.sessionId, options.agentRunId)
  }
  if (process.platform === 'darwin') {
    return discoverMacOwnedProcesses(options.sessionId, options.agentRunId, options.macPsSnapshot)
  }
  return { matched: [], protectedPgids: new Set() }
}

/** True when any live OS child process still carries this session's ownership token. */
export async function hasOwnedBackgroundProcesses(
  options: Pick<OwnedProcessCleanupOptions, 'sessionId' | 'agentRunId' | 'macPsSnapshot'>
): Promise<boolean> {
  const discovered = await discoverOwnedBackgroundProcesses(options)
  return discovered.matched.length > 0
}

export async function terminateOwnedBackgroundProcesses(
  options: OwnedProcessCleanupOptions
): Promise<OwnedProcessCleanupResult> {
  const discovered = await discoverOwnedBackgroundProcesses(options)

  if (discovered.matched.length === 0) {
    return { matchedPids: [], terminatedPids: [], forceKilledPids: [] }
  }

  const matchedByPid = new Map<number, MatchedProcess>()
  for (const proc of discovered.matched) {
    if (!matchedByPid.has(proc.pid)) matchedByPid.set(proc.pid, proc)
  }
  const uniqueMatched = [...matchedByPid.values()]
  const matchedPids = uniqueMatched.map((proc) => proc.pid)

  const terminatedPids = signalMatchedProcesses(uniqueMatched, discovered.protectedPgids, 'SIGTERM')

  const graceMs =
    typeof options.graceMs === 'number' && Number.isFinite(options.graceMs)
      ? Math.max(0, options.graceMs)
      : DEFAULT_GRACE_MS
  const survivingPids = await waitForProcessesToExit(matchedPids, graceMs, POLL_INTERVAL_MS)
  if (survivingPids.length === 0) {
    return { matchedPids, terminatedPids, forceKilledPids: [] }
  }

  const survivingTargets = survivingPids
    .map((pid) => matchedByPid.get(pid))
    .filter((proc): proc is MatchedProcess => proc !== undefined)
  const forceKilledPids = signalMatchedProcesses(
    survivingTargets,
    discovered.protectedPgids,
    'SIGKILL'
  )
  await waitForProcessesToExit(survivingPids, POST_SIGKILL_WAIT_MS, POST_SIGKILL_POLL_MS)

  return { matchedPids, terminatedPids, forceKilledPids }
}
