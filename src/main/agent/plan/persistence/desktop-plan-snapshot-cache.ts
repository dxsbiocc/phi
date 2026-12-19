import { rmSync } from 'node:fs'

import type { PlanRunTimelineSnapshot } from '../../../../shared/planRunTypes'
import { getPhiAgentDir } from '../../runtime-paths'
import {
  readRecoveryFile,
  recoveryFile,
  writeRecoveryFile
} from '../../session/private-recovery-file'

const SNAPSHOT_FILE = 'active-plan-snapshot.json'
const MAX_SNAPSHOT_BYTES = 256 * 1024
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/

function snapshotPath(
  phiSessionId: string,
  create: boolean,
  agentDir = getPhiAgentDir()
): string | null {
  if (!SAFE_SESSION_ID.test(phiSessionId)) return null
  try {
    return recoveryFile(agentDir, ['sessions', phiSessionId, SNAPSHOT_FILE], create)
  } catch {
    return null
  }
}

function isValidSnapshot(value: unknown): value is PlanRunTimelineSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    typeof record.status === 'string' &&
    typeof record.goal === 'string' &&
    typeof record.updatedAt === 'string' &&
    Array.isArray(record.steps)
  )
}

/**
 * Persists the latest unfinished plan-run timeline snapshot under the desktop session
 * directory so remote/reaped sessions still render their paused PlanRunPanel across restarts.
 */
export function saveDesktopPlanSnapshot(
  phiSessionId: string,
  snapshot: PlanRunTimelineSnapshot,
  agentDir = getPhiAgentDir()
): void {
  if (snapshot.status === 'completed' || snapshot.status === 'stopped') {
    clearDesktopPlanSnapshot(phiSessionId, snapshot.id, agentDir)
    return
  }
  const path = snapshotPath(phiSessionId, true, agentDir)
  if (!path) return
  try {
    writeRecoveryFile(path, snapshot, MAX_SNAPSHOT_BYTES)
  } catch {
    // Best-effort UI continuity cache; authoritative state lives on the kernel.
  }
}

export function readDesktopPlanSnapshot(
  phiSessionId: string,
  agentDir = getPhiAgentDir()
): PlanRunTimelineSnapshot | null {
  const path = snapshotPath(phiSessionId, false, agentDir)
  if (!path) return null
  try {
    const parsed = readRecoveryFile(path, MAX_SNAPSHOT_BYTES)
    if (!isValidSnapshot(parsed)) return null
    if (parsed.status === 'completed' || parsed.status === 'stopped') return null
    return parsed
  } catch {
    return null
  }
}

export function clearDesktopPlanSnapshot(
  phiSessionId: string,
  runId?: string,
  agentDir = getPhiAgentDir()
): void {
  const path = snapshotPath(phiSessionId, false, agentDir)
  if (!path) return
  if (runId) {
    const current = readDesktopPlanSnapshot(phiSessionId, agentDir)
    if (current && current.id !== runId) return
  }
  try {
    rmSync(path, { force: true })
  } catch {
    // Ignore missing or already-removed cache files.
  }
}
