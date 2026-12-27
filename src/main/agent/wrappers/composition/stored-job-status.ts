import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { isResearchQcGated } from '../../../../shared/wrapperResearchQcTypes'
import { WRAPPER_RUN_LOG_TAIL_MAX_CHARS } from '../../../../shared/wrapperTypes'
import { redactSensitiveText } from '../../redaction'
import { getWrapperRunsDir, readWrapperRun } from '../store'
import type { WrapperRun } from '../types'
import { TERMINAL_RUN_STATES, type WrapperJobStatus } from './job-types'

export const LOG_FILE = 'nextflow.log'
export const LOG_TAIL_CHARS = 4000
const BOUNDED_TAIL_MAX_CHARS = 1_000_000

export function elapsedSeconds(run: WrapperRun, now = Date.now()): number {
  const start = Date.parse(run.startedAt ?? run.createdAt)
  const end = run.completedAt ? Date.parse(run.completedAt) : now
  return Math.max(0, Math.round((end - start) / 1000))
}

export function readTail(path: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (!Number.isFinite(maxChars) || maxChars >= BOUNDED_TAIL_MAX_CHARS) {
    try {
      const text = readFileSync(path, 'utf-8')
      return text.length > maxChars ? text.slice(-maxChars) : text
    } catch {
      return ''
    }
  }
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const { size } = fstatSync(fd)
    if (size <= 0) return ''
    const maxBytes = Math.min(size, maxChars * 4)
    const offset = size - maxBytes
    const buf = Buffer.allocUnsafe(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, offset)
    if (bytesRead <= 0) return ''
    let start = 0
    if (offset > 0) {
      while (start < bytesRead && start < 3 && (buf[start]! & 0xc0) === 0x80) {
        start += 1
      }
    }
    const text = buf.toString('utf-8', start, bytesRead)
    return text.length > maxChars ? text.slice(-maxChars) : text
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Closing a read-only descriptor is best-effort.
      }
    }
  }
}

export function formatWrapperRunLogTail(
  run: Pick<WrapperRun, 'researchQcExpected' | 'researchQc'>,
  raw: string | undefined
): string | undefined {
  if (isResearchQcGated(run as WrapperRun) || !raw) return undefined
  const trimmed = redactSensitiveText(raw).trim()
  if (!trimmed) return undefined
  return trimmed.slice(-WRAPPER_RUN_LOG_TAIL_MAX_CHARS)
}

const MAX_TERMINAL_LOG_TAIL_CACHE = 2048
const terminalLogTailCache = new Map<string, string | null>()

export function resolveWrapperRunLogTail(run: WrapperRun, agentDir: string): string | undefined {
  if (isResearchQcGated(run)) return undefined
  const isActive = !TERMINAL_RUN_STATES.includes(run.state)
  const cacheKey = isActive
    ? null
    : `${agentDir}\0${run.runId}\0${run.state}\0${run.completedAt ?? run.startedAt ?? run.createdAt}\0${run.logTail ?? ''}`
  if (cacheKey !== null && terminalLogTailCache.has(cacheKey)) {
    return terminalLogTailCache.get(cacheKey) ?? undefined
  }
  const compute = (): string | undefined => {
    if (!isActive && run.logTail !== undefined) return formatWrapperRunLogTail(run, run.logTail)
    const runDir = join(getWrapperRunsDir(agentDir), run.runId)
    const nextflowTail = readTail(join(runDir, LOG_FILE), WRAPPER_RUN_LOG_TAIL_MAX_CHARS)
    if (nextflowTail.trim()) return formatWrapperRunLogTail(run, nextflowTail)
    const planLogs = [
      readTail(join(runDir, 'logs', 'stdout.log'), WRAPPER_RUN_LOG_TAIL_MAX_CHARS),
      readTail(join(runDir, 'logs', 'stderr.log'), WRAPPER_RUN_LOG_TAIL_MAX_CHARS)
    ]
      .filter((chunk) => chunk.trim().length > 0)
      .join('\n')
    if (planLogs.trim()) return formatWrapperRunLogTail(run, planLogs)
    return run.logTail !== undefined ? formatWrapperRunLogTail(run, run.logTail) : undefined
  }
  const resolved = compute()
  if (cacheKey !== null) {
    if (terminalLogTailCache.size >= MAX_TERMINAL_LOG_TAIL_CACHE) {
      const oldest = terminalLogTailCache.keys().next().value
      if (oldest !== undefined) terminalLogTailCache.delete(oldest)
    }
    terminalLogTailCache.set(cacheKey, resolved ?? null)
  }
  return resolved
}

function readSummary(runsDir: string, runId: string): { missingOutputs?: string[] } {
  try {
    return JSON.parse(readFileSync(join(runsDir, runId, 'summary.json'), 'utf-8')) as {
      missingOutputs?: string[]
    }
  } catch {
    return {}
  }
}

export function remoteField(run: WrapperRun): { remote?: { host: string; runDir: string } } {
  return run.remote ? { remote: { host: run.remote.host, runDir: run.remote.runDir } } : {}
}

export function readStoredJobStatus(runId: string, agentDir: string): WrapperJobStatus | undefined {
  const run = readWrapperRun(runId, agentDir)
  if (!run) return undefined
  const runsDir = getWrapperRunsDir(agentDir)
  return {
    runId: run.runId,
    wrapperId: run.wrapper.canonicalId,
    state: run.state,
    profile: run.profile,
    ...(run.targetReason ? { targetReason: run.targetReason } : {}),
    outDir: run.outDir,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.completedAt ? { completedAt: run.completedAt } : {}),
    elapsedSeconds: elapsedSeconds(run),
    ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
    progress: run.progress ?? { started: 0 },
    logTail: isResearchQcGated(run)
      ? ''
      : redactSensitiveText(readTail(join(runsDir, run.runId, LOG_FILE), LOG_TAIL_CHARS)),
    ...(run.outputs ? { outputs: run.outputs } : {}),
    ...(run.researchQc ? { researchQc: run.researchQc } : {}),
    ...(run.researchQcExpected ? { researchQcExpected: true } : {}),
    ...(run.sharedAssets ? { sharedAssets: run.sharedAssets } : {}),
    ...(TERMINAL_RUN_STATES.includes(run.state)
      ? {
          missingOutputs: run.missingOutputs ?? readSummary(runsDir, run.runId).missingOutputs ?? []
        }
      : {}),
    ...remoteField(run)
  }
}
