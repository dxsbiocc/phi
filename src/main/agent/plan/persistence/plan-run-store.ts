import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { PlanRunState } from '../../../../shared/planRunTypes'
import type { StepEvidenceFingerprint } from '../../scientific-context/staleness'
import type {
  ExecutionEvidenceRecord,
  SubtaskRecoveryBudgetSnapshot
} from '../../engine/phi-extension/lib/execution-evidence'
import type { AuthorizedConstraintChange } from '../../engine/phi-extension/lib/method-constraints'
import type { PlanRunServiceStore } from '../plan-run-service-contract'
import { getPhiAgentDir } from '../../runtime-paths'
import {
  readRecoveryFile,
  recoveryFile,
  writeRecoveryFile
} from '../../session/private-recovery-file'
import { getPhiSessionsDir } from '../../session/session-store'
import { validatePlanRunState } from '../model/plan-run-state'

export const PLAN_RUN_MAX_BYTES = 256 * 1024
// A pending approval temporarily stores a second bounded PlanSpec alongside the original run.
const PLAN_RUN_WITH_APPROVED_REPLACEMENT_MAX_BYTES = 2 * PLAN_RUN_MAX_BYTES
const SAFE_FILENAME_FRAGMENT = /^[A-Za-z0-9_-]+$/
const PLAN_RUNS_DIRECTORY = 'plan-runs'

function assertSafeFragment(value: string, label: 'session' | 'run'): void {
  if (!SAFE_FILENAME_FRAGMENT.test(value)) throw new Error(`Invalid ${label} id`)
}

function assertSafeIdentifiers(sessionId: string, runId: string): void {
  assertSafeFragment(sessionId, 'session')
  assertSafeFragment(runId, 'run')
}

export function planRunPath(sessionId: string, runId: string, agentDir = getPhiAgentDir()): string {
  assertSafeIdentifiers(sessionId, runId)
  return join(getPhiSessionsDir(agentDir), sessionId, PLAN_RUNS_DIRECTORY, `${runId}.json`)
}

function securePlanRunPath(
  sessionId: string,
  runId: string,
  agentDir: string,
  create: boolean
): string {
  return recoveryFile(
    agentDir,
    ['sessions', sessionId, PLAN_RUNS_DIRECTORY, `${runId}.json`],
    create
  )
}

export function writePlanRun(state: PlanRunState, agentDir = getPhiAgentDir()): void {
  assertSafeIdentifiers(state.sessionId, state.id)
  const path = securePlanRunPath(state.sessionId, state.id, agentDir, true)
  writeRecoveryFile(
    path,
    state,
    state.approvedReplacement ? PLAN_RUN_WITH_APPROVED_REPLACEMENT_MAX_BYTES : PLAN_RUN_MAX_BYTES
  )
}

export function readPlanRun(
  sessionId: string,
  runId: string,
  agentDir = getPhiAgentDir()
): PlanRunState | null {
  assertSafeIdentifiers(sessionId, runId)
  try {
    const path = securePlanRunPath(sessionId, runId, agentDir, false)
    const state = readPlanRunSnapshot(path)
    if (state?.sessionId !== sessionId || state.id !== runId) return null
    return state
  } catch {
    return null
  }
}

function readPlanRunSnapshot(path: string): PlanRunState | null {
  try {
    return validatePlanRunState(readRecoveryFile(path, PLAN_RUN_MAX_BYTES))
  } catch {
    const pending = validatePlanRunState(
      readRecoveryFile(path, PLAN_RUN_WITH_APPROVED_REPLACEMENT_MAX_BYTES)
    )
    return pending?.approvedReplacement ? pending : null
  }
}

const PLAN_RUN_EVIDENCE_DIRECTORY = 'plan-run-evidence'

function securePlanRunEvidencePath(
  sessionId: string,
  runId: string,
  agentDir: string,
  create: boolean
): string {
  return recoveryFile(
    agentDir,
    ['sessions', sessionId, PLAN_RUN_EVIDENCE_DIRECTORY, `${runId}.json`],
    create
  )
}

export function writePlanRunEvidenceFingerprints(
  sessionId: string,
  runId: string,
  fingerprints: Record<string, StepEvidenceFingerprint>,
  agentDir = getPhiAgentDir()
): void {
  assertSafeIdentifiers(sessionId, runId)
  const path = securePlanRunEvidencePath(sessionId, runId, agentDir, true)
  writeRecoveryFile(path, fingerprints, PLAN_RUN_MAX_BYTES)
}

export function readPlanRunEvidenceFingerprints(
  sessionId: string,
  runId: string,
  agentDir = getPhiAgentDir()
): Record<string, StepEvidenceFingerprint> | null {
  assertSafeIdentifiers(sessionId, runId)
  try {
    const path = securePlanRunEvidencePath(sessionId, runId, agentDir, false)
    const raw = readRecoveryFile(path, PLAN_RUN_MAX_BYTES)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    return raw as Record<string, StepEvidenceFingerprint>
  } catch {
    return null
  }
}

const PLAN_RUN_EXECUTION_EVIDENCE_DIRECTORY = 'plan-run-execution-evidence'
export const PLAN_RUN_EXECUTION_EVIDENCE_MAX_BYTES = 2 * 1024 * 1024
const VALID_EXECUTION_STATUSES = new Set([
  'submitted_only',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'unknown'
])

function isValidArtifactRecord(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false
  const rec = item as Record<string, unknown>
  return (
    typeof rec.artifactId === 'string' &&
    typeof rec.producedByExecutionId === 'string' &&
    typeof rec.host === 'string' &&
    typeof rec.path === 'string' &&
    typeof rec.contentDigest === 'string' &&
    (rec.role === 'primary' || rec.role === 'derived')
  )
}

function isValidInputRef(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false
  const rec = item as Record<string, unknown>
  return (
    typeof rec.host === 'string' &&
    typeof rec.canonicalPath === 'string' &&
    typeof rec.contentDigest === 'string'
  )
}

function isValidPersistedExecutionEvidence(
  item: unknown,
  expectedRunId: string
): item is ExecutionEvidenceRecord {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false
  const rec = item as Record<string, unknown>
  const capabilityOk =
    rec.capability === undefined ||
    (Boolean(rec.capability) &&
      typeof rec.capability === 'object' &&
      !Array.isArray(rec.capability) &&
      typeof (rec.capability as Record<string, unknown>).kind === 'string')
  return (
    typeof rec.executionId === 'string' &&
    rec.executionId.length > 0 &&
    rec.planRunId === expectedRunId &&
    typeof rec.status === 'string' &&
    VALID_EXECUTION_STATUSES.has(rec.status) &&
    typeof rec.terminalReceived === 'boolean' &&
    typeof rec.submitted === 'boolean' &&
    typeof rec.lastSeq === 'number' &&
    Number.isFinite(rec.lastSeq) &&
    capabilityOk &&
    Array.isArray(rec.artifacts) &&
    rec.artifacts.every(isValidArtifactRecord) &&
    Array.isArray(rec.actualInputs) &&
    rec.actualInputs.every(isValidInputRef) &&
    Array.isArray(rec.resultRefs) &&
    rec.resultRefs.every((v) => typeof v === 'string') &&
    Array.isArray(rec.processedEventIds) &&
    rec.processedEventIds.every((v) => typeof v === 'string')
  )
}

function securePlanRunExecutionEvidencePath(
  sessionId: string,
  runId: string,
  agentDir: string,
  create: boolean
): string {
  return recoveryFile(
    agentDir,
    ['sessions', sessionId, PLAN_RUN_EXECUTION_EVIDENCE_DIRECTORY, `${runId}.json`],
    create
  )
}

export function writePlanRunExecutionEvidence(
  sessionId: string,
  runId: string,
  records: readonly ExecutionEvidenceRecord[],
  agentDir = getPhiAgentDir()
): void {
  assertSafeIdentifiers(sessionId, runId)
  const path = securePlanRunExecutionEvidencePath(sessionId, runId, agentDir, true)
  writeRecoveryFile(path, records, PLAN_RUN_EXECUTION_EVIDENCE_MAX_BYTES)
}

export function readPlanRunExecutionEvidence(
  sessionId: string,
  runId: string,
  agentDir = getPhiAgentDir()
): ExecutionEvidenceRecord[] | null {
  assertSafeIdentifiers(sessionId, runId)
  try {
    const path = securePlanRunExecutionEvidencePath(sessionId, runId, agentDir, false)
    const raw = readRecoveryFile(path, PLAN_RUN_EXECUTION_EVIDENCE_MAX_BYTES)
    if (!Array.isArray(raw)) return null
    return raw.filter((item): item is ExecutionEvidenceRecord =>
      isValidPersistedExecutionEvidence(item, runId)
    )
  } catch {
    return null
  }
}

const PLAN_RUN_RECOVERY_BUDGETS_DIRECTORY = 'plan-run-recovery-budgets'
const PLAN_RUN_RECOVERY_BUDGETS_MAX_BYTES = 256 * 1024

function securePlanRunRecoveryBudgetsPath(
  sessionId: string,
  runId: string,
  agentDir: string,
  create: boolean
): string {
  return recoveryFile(
    agentDir,
    ['sessions', sessionId, PLAN_RUN_RECOVERY_BUDGETS_DIRECTORY, `${runId}.json`],
    create
  )
}

export function writePlanRunRecoveryBudgets(
  sessionId: string,
  runId: string,
  snapshot: SubtaskRecoveryBudgetSnapshot,
  agentDir = getPhiAgentDir()
): void {
  assertSafeIdentifiers(sessionId, runId)
  const path = securePlanRunRecoveryBudgetsPath(sessionId, runId, agentDir, true)
  writeRecoveryFile(path, snapshot, PLAN_RUN_RECOVERY_BUDGETS_MAX_BYTES)
}

export function readPlanRunRecoveryBudgets(
  sessionId: string,
  runId: string,
  agentDir = getPhiAgentDir()
): SubtaskRecoveryBudgetSnapshot | null {
  assertSafeIdentifiers(sessionId, runId)
  try {
    const path = securePlanRunRecoveryBudgetsPath(sessionId, runId, agentDir, false)
    const raw = readRecoveryFile(path, PLAN_RUN_RECOVERY_BUDGETS_MAX_BYTES)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const rec = raw as Record<string, unknown>
    if (
      typeof rec.maxTotalRepairs !== 'number' ||
      typeof rec.maxPerCategory !== 'number' ||
      !rec.subtasks ||
      typeof rec.subtasks !== 'object' ||
      Array.isArray(rec.subtasks)
    ) {
      return null
    }
    return rec as unknown as SubtaskRecoveryBudgetSnapshot
  } catch {
    return null
  }
}

function runIdFromEntry(name: string): string | null {
  if (!name.endsWith('.json')) return null
  const runId = name.slice(0, -'.json'.length)
  return SAFE_FILENAME_FRAGMENT.test(runId) ? runId : null
}

function isUnfinished(state: PlanRunState): boolean {
  return state.status === 'running' || state.status === 'paused'
}

export function listPlanRuns(sessionId: string, agentDir = getPhiAgentDir()): PlanRunState[] {
  assertSafeFragment(sessionId, 'session')
  try {
    const directory = dirname(securePlanRunPath(sessionId, 'listing', agentDir, false))
    const runIds = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => runIdFromEntry(entry.name))
      .filter((runId): runId is string => runId !== null)
      .sort()
    return runIds
      .map((runId) => readPlanRun(sessionId, runId, agentDir))
      .filter((state): state is PlanRunState => state !== null)
  } catch {
    return []
  }
}

const PLAN_RUN_CONSTRAINT_CHANGES_DIRECTORY = 'plan-run-constraint-changes'
const PLAN_RUN_CONSTRAINT_CHANGES_MAX_BYTES = 128 * 1024

function securePlanRunConstraintChangesPath(
  sessionId: string,
  runId: string,
  agentDir: string,
  create: boolean
): string {
  return recoveryFile(
    agentDir,
    ['sessions', sessionId, PLAN_RUN_CONSTRAINT_CHANGES_DIRECTORY, `${runId}.json`],
    create
  )
}

function isValidAuthorizedConstraintChange(value: unknown): value is AuthorizedConstraintChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.originalIntentId === 'string' &&
    rec.originalIntentId.trim().length > 0 &&
    typeof rec.approvedReplacementSummary === 'string' &&
    rec.approvedReplacementSummary.trim().length > 0 &&
    typeof rec.approvedByUserRef === 'string' &&
    rec.approvedByUserRef.trim().length > 0
  )
}

export function writePlanRunAuthorizedConstraintChanges(
  sessionId: string,
  runId: string,
  changes: readonly AuthorizedConstraintChange[],
  agentDir = getPhiAgentDir()
): void {
  assertSafeIdentifiers(sessionId, runId)
  const path = securePlanRunConstraintChangesPath(sessionId, runId, agentDir, true)
  writeRecoveryFile(path, changes, PLAN_RUN_CONSTRAINT_CHANGES_MAX_BYTES)
}

export function readPlanRunAuthorizedConstraintChanges(
  sessionId: string,
  runId: string,
  agentDir = getPhiAgentDir()
): AuthorizedConstraintChange[] | null {
  assertSafeIdentifiers(sessionId, runId)
  try {
    const path = securePlanRunConstraintChangesPath(sessionId, runId, agentDir, false)
    const raw = readRecoveryFile(path, PLAN_RUN_CONSTRAINT_CHANGES_MAX_BYTES)
    if (!Array.isArray(raw)) return null
    return raw.filter(isValidAuthorizedConstraintChange)
  } catch {
    return null
  }
}

export function createDefaultPlanRunStore(agentDir?: string): PlanRunServiceStore {
  return {
    write: (state) => writePlanRun(state, agentDir),
    read: (sessionId, runId) => readPlanRun(sessionId, runId, agentDir),
    list: (sessionId) => listPlanRuns(sessionId, agentDir),
    listUnfinished: (sessionId) => listUnfinishedPlanRuns(sessionId, agentDir),
    writeEvidenceFingerprints: (sessionId, runId, fingerprints) =>
      writePlanRunEvidenceFingerprints(sessionId, runId, fingerprints, agentDir),
    readEvidenceFingerprints: (sessionId, runId) =>
      readPlanRunEvidenceFingerprints(sessionId, runId, agentDir),
    writeExecutionEvidence: (sessionId, runId, records) =>
      writePlanRunExecutionEvidence(sessionId, runId, records, agentDir),
    readExecutionEvidence: (sessionId, runId) =>
      readPlanRunExecutionEvidence(sessionId, runId, agentDir),
    writeRecoveryBudgets: (sessionId, runId, snapshot) =>
      writePlanRunRecoveryBudgets(sessionId, runId, snapshot, agentDir),
    readRecoveryBudgets: (sessionId, runId) =>
      readPlanRunRecoveryBudgets(sessionId, runId, agentDir),
    writeAuthorizedConstraintChanges: (sessionId, runId, changes) =>
      writePlanRunAuthorizedConstraintChanges(sessionId, runId, changes, agentDir),
    readAuthorizedConstraintChanges: (sessionId, runId) =>
      readPlanRunAuthorizedConstraintChanges(sessionId, runId, agentDir)
  }
}

export function listUnfinishedPlanRuns(
  sessionId: string,
  agentDir = getPhiAgentDir()
): PlanRunState[] {
  return listPlanRuns(sessionId, agentDir).filter(isUnfinished)
}
