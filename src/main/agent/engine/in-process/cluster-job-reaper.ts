import { execFile, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  PHI_CLUSTER_LEDGER_DIR_ENV,
  clusterJobLedgerDirPath,
  type ClusterSchedulerKind
} from '../phi-extension'
import { containerCliEnv, isSafeOwnershipToken } from './process-cleanup'

export interface ClusterLedgerEntry {
  scheduler: ClusterSchedulerKind
  jobId: string
  agentRunId?: string
  toolCallId?: string
  submittedAt: number
  command: string
}

export interface ClusterShellJobRecord {
  agentSessionId: string
  jobId: string
  state: 'queued' | 'running'
  command: string
  startedAt: number
}

const CLUSTER_JOB_ID_RE = /^cluster:(slurm|pbs|lsf):([A-Za-z0-9._-]{1,128})$/
const SAFE_JOB_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const SCHEDULER_QUERY_TIMEOUT_MS = 2_500
const SCHEDULER_CANCEL_TIMEOUT_MS = 4_000
const activeReaperSessions = new Set<string>()
let exitHookInstalled = false

function resolveLedgerDir(ledgerDir?: string, env?: NodeJS.ProcessEnv): string {
  if (ledgerDir) return ledgerDir
  const envDir = (env ?? process.env)[PHI_CLUSTER_LEDGER_DIR_ENV]
  if (typeof envDir === 'string' && envDir.trim().length > 0) return envDir.trim()
  return clusterJobLedgerDirPath()
}

function ledgerFilePath(sessionId: string, ledgerDir?: string, env?: NodeJS.ProcessEnv): string {
  return join(resolveLedgerDir(ledgerDir, env), `${sessionId}.tsv`)
}

export function readSessionClusterLedger(
  sessionId: string,
  options: { ledgerDir?: string; env?: NodeJS.ProcessEnv } = {}
): ClusterLedgerEntry[] {
  if (!isSafeOwnershipToken(sessionId)) return []
  const filePath = ledgerFilePath(sessionId, options.ledgerDir, options.env)
  if (!existsSync(filePath)) return []
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch {
    return []
  }
  const byKey = new Map<string, ClusterLedgerEntry>()
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [scheduler, jobId, agentRunId, toolCallId, submittedRaw, ...cmdParts] = line.split('\t')
    if (
      (scheduler !== 'slurm' && scheduler !== 'pbs' && scheduler !== 'lsf') ||
      !jobId ||
      !SAFE_JOB_ID_RE.test(jobId)
    ) {
      continue
    }
    const parsedTime = Number(submittedRaw)
    const submittedAt = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : Date.now()
    const command = cmdParts.join('\t').trim() || `${scheduler} ${jobId}`
    byKey.set(`${scheduler}:${jobId}`, {
      scheduler,
      jobId,
      ...(agentRunId ? { agentRunId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      submittedAt,
      command
    })
  }
  return [...byKey.values()]
}

function writeSessionClusterLedger(
  sessionId: string,
  entries: readonly ClusterLedgerEntry[],
  options: { ledgerDir?: string; env?: NodeJS.ProcessEnv } = {}
): void {
  if (!isSafeOwnershipToken(sessionId)) return
  const filePath = ledgerFilePath(sessionId, options.ledgerDir, options.env)
  if (entries.length === 0) {
    rmSync(filePath, { force: true })
    return
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    const content = entries
      .map((entry) =>
        [
          entry.scheduler,
          entry.jobId,
          entry.agentRunId ?? '',
          entry.toolCallId ?? '',
          String(entry.submittedAt),
          entry.command.replace(/[\t\r\n]+/g, ' ').slice(0, 240)
        ].join('\t')
      )
      .join('\n')
    writeFileSync(tmpPath, `${content}\n`, { mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch {
    rmSync(tmpPath, { force: true })
    // Best-effort ledger pruning.
  }
}

/**
 * Re-reads the ledger and removes only `removedKeys` (`<scheduler>:<jobId>`) so
 * concurrent appends from shims running during async scheduler queries/cancels
 * are never clobbered.
 */
function pruneSessionClusterLedgerKeys(
  sessionId: string,
  removedKeys: ReadonlySet<string>,
  options: { ledgerDir?: string; env?: NodeJS.ProcessEnv } = {}
): void {
  if (removedKeys.size === 0) return
  const latest = readSessionClusterLedger(sessionId, options)
  const remaining = latest.filter((entry) => !removedKeys.has(`${entry.scheduler}:${entry.jobId}`))
  if (remaining.length !== latest.length) {
    writeSessionClusterLedger(sessionId, remaining, options)
  }
}

interface SchedulerCliResult {
  ok: boolean
  stdout: string
  stderr: string
}

function execSchedulerCli(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<SchedulerCliResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        binary,
        [...args],
        { maxBuffer: 512 * 1024, timeout: timeoutMs, encoding: 'utf8', env: containerCliEnv(env) },
        (error, stdout, stderr) =>
          resolve({
            ok: !error,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : ''
          })
      )
    } catch (error) {
      resolve({
        ok: false,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error)
      })
    }
  })
}

interface SchedulerQueryResult {
  /** False when the scheduler CLI timed out or errored transiently (do NOT prune ledger). */
  authoritative: boolean
  states: Map<string, 'queued' | 'running'>
}

const SLURM_NOT_FOUND_RE = /invalid job id/i
const PBS_NOT_FOUND_RE = /unknown job id|job has finished/i
const LSF_NOT_FOUND_RE = /is not found/i

async function querySlurmStates(
  ids: readonly string[],
  env?: NodeJS.ProcessEnv
): Promise<SchedulerQueryResult> {
  const states = new Map<string, 'queued' | 'running'>()
  if (ids.length === 0) return { authoritative: true, states }
  const res = await execSchedulerCli(
    'squeue',
    ['-h', '-j', ids.join(','), '-o', '%i\t%T'],
    SCHEDULER_QUERY_TIMEOUT_MS,
    env
  )
  if (!res.ok) {
    // Slurm exits non-zero with "Invalid job id specified" when all queried IDs have left the queue.
    const confirmedGone = SLURM_NOT_FOUND_RE.test(res.stderr) && res.stdout.trim().length === 0
    return { authoritative: confirmedGone, states }
  }
  const idSet = new Set(ids)
  for (const line of res.stdout.split(/\r?\n/)) {
    const [rawId, rawState] = line.split('\t').map((part) => part?.trim() ?? '')
    if (!rawId || !rawState) continue
    // Normalize Slurm array job task IDs (`220961_1`, `220961_[1-10]`) back to base job ID.
    const underscoreIdx = rawId.indexOf('_')
    const baseId = underscoreIdx > 0 ? rawId.slice(0, underscoreIdx) : rawId
    const targetId = idSet.has(rawId) ? rawId : idSet.has(baseId) ? baseId : rawId
    const upper = rawState.toUpperCase()
    if (upper === 'RUNNING' || upper === 'R' || upper === 'COMPLETING' || upper === 'CG') {
      states.set(targetId, 'running')
    } else if (upper === 'PENDING' || upper === 'PD' || upper === 'CONFIGURING' || upper === 'CF') {
      if (states.get(targetId) !== 'running') states.set(targetId, 'queued')
    }
  }
  return { authoritative: true, states }
}

async function queryPbsStates(
  ids: readonly string[],
  env?: NodeJS.ProcessEnv
): Promise<SchedulerQueryResult> {
  const states = new Map<string, 'queued' | 'running'>()
  if (ids.length === 0) return { authoritative: true, states }
  const res = await execSchedulerCli('qstat', [...ids], SCHEDULER_QUERY_TIMEOUT_MS, env)
  if (!res.ok) {
    const confirmedGone = PBS_NOT_FOUND_RE.test(res.stderr) && res.stdout.trim().length === 0
    return { authoritative: confirmedGone, states }
  }
  for (const line of res.stdout.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 5) continue
    const id = cols[0]
    if (!id) continue
    const matched = ids.find((candidate) => candidate === id || candidate.startsWith(`${id}.`))
    if (!matched) continue
    const stateToken = (cols[4] ?? '').toUpperCase()
    if (stateToken === 'Q' || stateToken === 'QW' || stateToken === 'H' || stateToken === 'W') {
      states.set(matched, 'queued')
    } else if (stateToken === 'R' || stateToken === 'E' || stateToken === 'T') {
      states.set(matched, 'running')
    }
  }
  return { authoritative: true, states }
}

async function queryLsfStates(
  ids: readonly string[],
  env?: NodeJS.ProcessEnv
): Promise<SchedulerQueryResult> {
  const states = new Map<string, 'queued' | 'running'>()
  if (ids.length === 0) return { authoritative: true, states }
  const res = await execSchedulerCli(
    'bjobs',
    ['-noheader', '-o', 'jobid stat', ...ids],
    SCHEDULER_QUERY_TIMEOUT_MS,
    env
  )
  if (!res.ok) {
    const confirmedGone = LSF_NOT_FOUND_RE.test(res.stderr) && res.stdout.trim().length === 0
    return { authoritative: confirmedGone, states }
  }
  for (const line of res.stdout.split(/\r?\n/)) {
    const [id, rawState] = line.trim().split(/\s+/)
    if (!id || !rawState) continue
    const upper = rawState.toUpperCase()
    if (upper === 'PEND' || upper === 'WAIT' || upper === 'PSUSP') {
      states.set(id, 'queued')
    } else if (upper === 'RUN' || upper === 'USUSP' || upper === 'SSUSP') {
      states.set(id, 'running')
    }
  }
  return { authoritative: true, states }
}

function cancelCommandForScheduler(
  scheduler: ClusterSchedulerKind,
  ids: readonly string[]
): { binary: string; args: string[] } {
  if (scheduler === 'slurm') return { binary: 'scancel', args: [...ids] }
  if (scheduler === 'pbs') return { binary: 'qdel', args: [...ids] }
  return { binary: 'bkill', args: [...ids] }
}

/**
 * Queries live scheduler status for all cluster jobs registered in this session's
 * ledger, auto-prunes completed/vanished jobs, and returns active UI records.
 */
export async function listOwnedClusterJobs(options: {
  sessionId: string
  ledgerDir?: string
  env?: NodeJS.ProcessEnv
}): Promise<ClusterShellJobRecord[]> {
  const entries = readSessionClusterLedger(options.sessionId, options)
  if (entries.length === 0) return []
  const slurmIds = entries.filter((e) => e.scheduler === 'slurm').map((e) => e.jobId)
  const pbsIds = entries.filter((e) => e.scheduler === 'pbs').map((e) => e.jobId)
  const lsfIds = entries.filter((e) => e.scheduler === 'lsf').map((e) => e.jobId)

  const [slurmRes, pbsRes, lsfRes] = await Promise.all([
    querySlurmStates(slurmIds, options.env),
    queryPbsStates(pbsIds, options.env),
    queryLsfStates(lsfIds, options.env)
  ])

  const removedKeys = new Set<string>()
  const records: ClusterShellJobRecord[] = []
  for (const entry of entries) {
    const query =
      entry.scheduler === 'slurm' ? slurmRes : entry.scheduler === 'pbs' ? pbsRes : lsfRes
    const state = query.states.get(entry.jobId)
    if (!state) {
      if (query.authoritative) {
        removedKeys.add(`${entry.scheduler}:${entry.jobId}`)
      }
      continue
    }
    records.push({
      agentSessionId: options.sessionId,
      jobId: `cluster:${entry.scheduler}:${entry.jobId}`,
      state,
      command: entry.command,
      startedAt: entry.submittedAt
    })
  }
  if (removedKeys.size > 0) {
    pruneSessionClusterLedgerKeys(options.sessionId, removedKeys, options)
  }
  return records
}

/**
 * Cancels a single cluster job (`cluster:<scheduler>:<jobId>`) after verifying
 * ownership in the session's ledger. Returns `undefined` if `jobId` is not a
 * cluster job identifier.
 */
export async function cancelOwnedClusterJob(options: {
  sessionId: string
  jobId: string
  ledgerDir?: string
  env?: NodeJS.ProcessEnv
}): Promise<{ ok: boolean } | undefined> {
  const match = CLUSTER_JOB_ID_RE.exec(options.jobId)
  if (!match) return undefined
  const [, scheduler, rawId] = match as unknown as [string, ClusterSchedulerKind, string]
  const entries = readSessionClusterLedger(options.sessionId, options)
  const owned = entries.find((e) => e.scheduler === scheduler && e.jobId === rawId)
  if (!owned) return { ok: false }
  const cmd = cancelCommandForScheduler(scheduler, [rawId])
  await execSchedulerCli(cmd.binary, cmd.args, SCHEDULER_CANCEL_TIMEOUT_MS, options.env)
  pruneSessionClusterLedgerKeys(options.sessionId, new Set([`${scheduler}:${rawId}`]), options)
  return { ok: true }
}

/**
 * RAII reaper: cancels all cluster jobs owned by `sessionId` (optionally scoped
 * to `agentRunId` or `toolCallId`) and prunes/removes the ledger file.
 */
export async function terminateOwnedClusterJobs(options: {
  sessionId: string
  agentRunId?: string
  toolCallId?: string
  removeLedger?: boolean
  ledgerDir?: string
  env?: NodeJS.ProcessEnv
}): Promise<string[]> {
  if (!isSafeOwnershipToken(options.sessionId)) return []
  const entries = readSessionClusterLedger(options.sessionId, options)
  if (entries.length === 0) {
    if (options.removeLedger) writeSessionClusterLedger(options.sessionId, [], options)
    return []
  }
  const toCancel: ClusterLedgerEntry[] = []
  const toKeep: ClusterLedgerEntry[] = []
  for (const entry of entries) {
    const matchRun = options.agentRunId === undefined || entry.agentRunId === options.agentRunId
    const matchCall = options.toolCallId === undefined || entry.toolCallId === options.toolCallId
    if (matchRun && matchCall) toCancel.push(entry)
    else toKeep.push(entry)
  }
  if (toCancel.length === 0) {
    if (options.removeLedger && toKeep.length === 0) {
      writeSessionClusterLedger(options.sessionId, [], options)
    }
    return []
  }
  const grouped = new Map<ClusterSchedulerKind, string[]>()
  for (const entry of toCancel) {
    const list = grouped.get(entry.scheduler) ?? []
    list.push(entry.jobId)
    grouped.set(entry.scheduler, list)
  }
  const terminated: string[] = []
  await Promise.all(
    [...grouped.entries()].map(async ([scheduler, ids]) => {
      const cmd = cancelCommandForScheduler(scheduler, ids)
      await execSchedulerCli(cmd.binary, cmd.args, SCHEDULER_CANCEL_TIMEOUT_MS, options.env)
      for (const id of ids) terminated.push(`${scheduler}:${id}`)
    })
  )
  if (options.removeLedger) {
    writeSessionClusterLedger(options.sessionId, [], options)
  } else {
    pruneSessionClusterLedgerKeys(options.sessionId, new Set(terminated), options)
  }
  return terminated
}

function reapAllActiveClusterJobsSync(): void {
  const env = containerCliEnv()
  for (const sessionId of [...activeReaperSessions]) {
    const entries = readSessionClusterLedger(sessionId, { env })
    const grouped = new Map<ClusterSchedulerKind, string[]>()
    for (const entry of entries) {
      const list = grouped.get(entry.scheduler) ?? []
      list.push(entry.jobId)
      grouped.set(entry.scheduler, list)
    }
    for (const [scheduler, ids] of grouped) {
      const cmd = cancelCommandForScheduler(scheduler, ids)
      try {
        spawnSync(cmd.binary, cmd.args, { timeout: 2_000, stdio: 'ignore', env })
      } catch {
        // Best-effort synchronous RAII cleanup on abrupt exit.
      }
    }
    writeSessionClusterLedger(sessionId, [], { env })
    activeReaperSessions.delete(sessionId)
  }
}

/**
 * Registers a session with the process-level RAII cluster job destructor so
 * submitted HPC jobs are still reaped even on abrupt kernel exit.
 */
export function registerSessionClusterReaper(sessionId: string): void {
  if (!isSafeOwnershipToken(sessionId)) return
  activeReaperSessions.add(sessionId)
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', reapAllActiveClusterJobsSync)
  }
}

export function releaseSessionClusterReaper(sessionId: string): void {
  activeReaperSessions.delete(sessionId)
  if (isSafeOwnershipToken(sessionId)) {
    rmSync(ledgerFilePath(sessionId), { force: true })
  }
}
