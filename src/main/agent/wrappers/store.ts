import { createHash, randomUUID } from 'node:crypto'
import { restoreResearchQc } from './composition/research-qc'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

import { getPhiAgentDir } from '../runtime-paths'
import { appendAuditLine } from './audit'
import type {
  WrapperAuditEvent,
  WrapperEvent,
  WrapperRun,
  WrapperRunPlan,
  WrapperRuntimeProvenance,
  WrapperStepQcSummary
} from './types'

const WRAPPERS_DIR_NAME = 'wrappers'
const GLOBAL_AUDIT_FILE = 'audit.jsonl'

export function getWrappersRootDir(agentDir = getPhiAgentDir()): string {
  return join(agentDir, WRAPPERS_DIR_NAME)
}

export function getInstalledWrappersDir(agentDir = getPhiAgentDir()): string {
  return join(getWrappersRootDir(agentDir), 'installed')
}

export function getWrapperPlansDir(agentDir = getPhiAgentDir()): string {
  return join(getWrappersRootDir(agentDir), 'plans')
}

export function getWrapperRunsDir(agentDir = getPhiAgentDir()): string {
  return join(getWrappersRootDir(agentDir), 'runs')
}

function assertSafePathSegment(value: string, label: string): string {
  if (
    !value ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new Error(`Invalid ${label}: ${value}`)
  }
  return value
}

function resolveContainedPath(baseDir: string, ...segments: string[]): string {
  const resolvedBase = resolve(baseDir)
  const resolvedTarget = resolve(resolvedBase, ...segments)
  const rel = relative(resolvedBase, resolvedTarget)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    throw new Error(`Path escapes storage directory: ${segments.join('/')}`)
  }
  return resolvedTarget
}

function getPlanDir(planId: string, agentDir = getPhiAgentDir()): string {
  const safePlanId = assertSafePathSegment(planId, 'planId')
  return resolveContainedPath(getWrapperPlansDir(agentDir), safePlanId)
}

function getRunDir(runId: string, agentDir = getPhiAgentDir()): string {
  const safeRunId = assertSafePathSegment(runId, 'runId')
  return resolveContainedPath(getWrapperRunsDir(agentDir), safeRunId)
}

function ensureDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true })
  }
}

/** Creates `installed/`, `plans/`, and `runs/` under `~/.phi/wrappers` if they don't exist. */
export function ensureWrapperStorageDirs(agentDir = getPhiAgentDir()): void {
  ensureDir(getInstalledWrappersDir(agentDir))
  ensureDir(getWrapperPlansDir(agentDir))
  ensureDir(getWrapperRunsDir(agentDir))
}

function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as T
  } catch {
    return undefined
  }
}

function writeJson(path: string, value: unknown): void {
  ensureDir(dirname(path))
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
  try {
    renameSync(tmpPath, path)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort temp cleanup.
    }
    throw error
  }
}

// --- Plans ---------------------------------------------------------------

export function writeWrapperPlan(
  plan: WrapperRunPlan,
  agentDir = getPhiAgentDir()
): WrapperRunPlan {
  writeJson(join(getPlanDir(plan.planId, agentDir), 'plan.json'), plan)
  return plan
}

export function readWrapperPlan(
  planId: string,
  agentDir = getPhiAgentDir()
): WrapperRunPlan | undefined {
  return readJson<WrapperRunPlan>(join(getPlanDir(planId, agentDir), 'plan.json'))
}

/** Persists a plan-scoped artifact (e.g. a generated samplesheet CSV) alongside `plan.json`. */
export function writeWrapperPlanArtifact(
  planId: string,
  fileName: string,
  content: string,
  agentDir = getPhiAgentDir()
): void {
  const safeFileName = assertSafePathSegment(fileName, 'fileName')
  const dir = getPlanDir(planId, agentDir)
  const targetPath = resolveContainedPath(dir, safeFileName)
  ensureDir(dir)
  writeFileSync(targetPath, content, 'utf-8')
}

export function readWrapperPlanArtifact(
  planId: string,
  fileName: string,
  agentDir = getPhiAgentDir()
): string | undefined {
  const safeFileName = assertSafePathSegment(fileName, 'fileName')
  const path = resolveContainedPath(getPlanDir(planId, agentDir), safeFileName)
  if (!existsSync(path)) return undefined
  return readFileSync(path, 'utf-8')
}

export function listWrapperPlanIds(agentDir = getPhiAgentDir()): string[] {
  const dir = getWrapperPlansDir(agentDir)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
}

export function listWrapperPlans(agentDir = getPhiAgentDir()): WrapperRunPlan[] {
  return listWrapperPlanIds(agentDir)
    .map((id) => readWrapperPlan(id, agentDir))
    .filter((plan): plan is WrapperRunPlan => plan !== undefined)
}

// --- Runs ------------------------------------------------------------------

const MAX_CACHED_WRAPPER_RUNS = 2048
const wrapperRunFileCache = new Map<
  string,
  { ino: number; size: number; mtimeMs: number; ctimeMs: number; normalizedRun: WrapperRun }
>()
const wrapperRunDirIdsCache = new Map<
  string,
  { ino: number; mtimeMs: number; ctimeMs: number; ids: readonly string[] }
>()

const wrapperRunWriteListeners = new Set<(runId: string, agentDir: string) => void>()

/** All desktop Wrapper executors persist here; notify only after a successful write. */
export function onWrapperRunWritten(
  listener: (runId: string, agentDir: string) => void
): () => void {
  wrapperRunWriteListeners.add(listener)
  return () => wrapperRunWriteListeners.delete(listener)
}

function normalizeLoadedWrapperRun(run: WrapperRun | undefined): WrapperRun | undefined {
  if (!run || run.researchQc === undefined) return run
  const researchQc = restoreResearchQc(run.researchQc)
  const state =
    run.state === 'completed' &&
    (researchQc.disposition === 'invalid' || researchQc.disposition === 'needs_input')
      ? 'failed'
      : run.state
  return { ...run, researchQc, state }
}

function cacheNormalizedWrapperRun(filePath: string, rawJson: string): void {
  try {
    const st = statSync(filePath)
    const normalizedRun = normalizeLoadedWrapperRun(JSON.parse(rawJson) as WrapperRun)
    if (!normalizedRun) return
    if (wrapperRunFileCache.size >= MAX_CACHED_WRAPPER_RUNS) {
      const oldest = wrapperRunFileCache.keys().next().value
      if (oldest !== undefined) wrapperRunFileCache.delete(oldest)
    }
    wrapperRunFileCache.set(filePath, {
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      normalizedRun
    })
  } catch {
    wrapperRunFileCache.delete(filePath)
  }
}

export function writeWrapperRun(run: WrapperRun, agentDir = getPhiAgentDir()): WrapperRun {
  const filePath = join(getRunDir(run.runId, agentDir), 'run.json')
  ensureDir(dirname(filePath))
  const rawJson = `${JSON.stringify(run, null, 2)}\n`
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmpPath, rawJson, 'utf-8')
  try {
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort temp cleanup.
    }
    throw error
  }
  cacheNormalizedWrapperRun(filePath, rawJson)
  wrapperRunDirIdsCache.delete(getWrapperRunsDir(agentDir))
  for (const listener of wrapperRunWriteListeners) {
    try {
      listener(run.runId, agentDir)
    } catch {
      // A broken display subscriber cannot affect the already-durable run.
    }
  }
  return run
}

export function readWrapperRun(runId: string, agentDir = getPhiAgentDir()): WrapperRun | undefined {
  const filePath = join(getRunDir(runId, agentDir), 'run.json')
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(filePath)
  } catch {
    wrapperRunFileCache.delete(filePath)
    return undefined
  }
  const cached = wrapperRunFileCache.get(filePath)
  if (
    cached &&
    cached.ino === st.ino &&
    cached.size === st.size &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs
  ) {
    return structuredClone(cached.normalizedRun)
  }
  try {
    const rawJson = readFileSync(filePath, 'utf-8')
    const normalizedRun = normalizeLoadedWrapperRun(JSON.parse(rawJson) as WrapperRun)
    if (!normalizedRun) {
      wrapperRunFileCache.delete(filePath)
      return undefined
    }
    if (wrapperRunFileCache.size >= MAX_CACHED_WRAPPER_RUNS) {
      const oldest = wrapperRunFileCache.keys().next().value
      if (oldest !== undefined) wrapperRunFileCache.delete(oldest)
    }
    wrapperRunFileCache.set(filePath, {
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      normalizedRun
    })
    return structuredClone(normalizedRun)
  } catch {
    wrapperRunFileCache.delete(filePath)
    return undefined
  }
}

export function listWrapperRunIds(agentDir = getPhiAgentDir()): string[] {
  const dir = getWrapperRunsDir(agentDir)
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(dir)
  } catch {
    wrapperRunDirIdsCache.delete(dir)
    return []
  }
  const cached = wrapperRunDirIdsCache.get(dir)
  if (
    cached &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs
  ) {
    return [...cached.ids]
  }
  const ids = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  if (wrapperRunDirIdsCache.size > 32) wrapperRunDirIdsCache.clear()
  wrapperRunDirIdsCache.set(dir, {
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    ids
  })
  return [...ids]
}

export function listWrapperRuns(agentDir = getPhiAgentDir()): WrapperRun[] {
  return listWrapperRunIds(agentDir)
    .map((id) => readWrapperRun(id, agentDir))
    .filter((run): run is WrapperRun => run !== undefined)
}

export interface WrapperManifestSnapshot {
  capturedAt: string
  sha256: string
  manifest: unknown
}

const MANIFEST_SNAPSHOT_FILE = 'manifest.snapshot.json'

/**
 * Freezes the wrapper manifest as it existed when the run was created.
 * Write-once: if a snapshot already exists for this run, it is never overwritten.
 */
export function writeWrapperManifestSnapshot(
  runId: string,
  manifest: unknown,
  agentDir = getPhiAgentDir()
): WrapperManifestSnapshot {
  const path = join(getRunDir(runId, agentDir), MANIFEST_SNAPSHOT_FILE)
  const existing = readJson<WrapperManifestSnapshot>(path)
  if (existing) return existing
  const snapshot: WrapperManifestSnapshot = {
    capturedAt: new Date().toISOString(),
    sha256: createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
    manifest
  }
  ensureDir(dirname(path))
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf-8')
  return snapshot
}

export function readWrapperManifestSnapshot(
  runId: string,
  agentDir = getPhiAgentDir()
): WrapperManifestSnapshot | undefined {
  return readJson<WrapperManifestSnapshot>(join(getRunDir(runId, agentDir), MANIFEST_SNAPSHOT_FILE))
}

const RUNTIME_PROVENANCE_FILE = 'runtime.json'

export function writeWrapperRuntimeProvenance(
  runId: string,
  provenance: WrapperRuntimeProvenance,
  agentDir = getPhiAgentDir()
): WrapperRuntimeProvenance {
  writeJson(join(getRunDir(runId, agentDir), RUNTIME_PROVENANCE_FILE), provenance)
  return provenance
}

export function readWrapperRuntimeProvenance(
  runId: string,
  agentDir = getPhiAgentDir()
): WrapperRuntimeProvenance | undefined {
  return readJson<WrapperRuntimeProvenance>(
    join(getRunDir(runId, agentDir), RUNTIME_PROVENANCE_FILE)
  )
}

const QC_SUMMARY_FILE = 'qc.json'

export function writeWrapperQcSummary(
  runId: string,
  qc: WrapperStepQcSummary,
  agentDir = getPhiAgentDir()
): WrapperStepQcSummary {
  writeJson(join(getRunDir(runId, agentDir), QC_SUMMARY_FILE), qc)
  return qc
}

export function readWrapperQcSummary(
  runId: string,
  agentDir = getPhiAgentDir()
): WrapperStepQcSummary | undefined {
  return readJson<WrapperStepQcSummary>(join(getRunDir(runId, agentDir), QC_SUMMARY_FILE))
}

// --- Append-only run events --------------------------------------------------

/** Appends one event to `runs/<runId>/events.jsonl` without touching prior lines. */
export function appendWrapperRunEvent(
  runId: string,
  event: WrapperEvent,
  agentDir = getPhiAgentDir()
): void {
  const path = join(getRunDir(runId, agentDir), 'events.jsonl')
  ensureDir(getRunDir(runId, agentDir))
  appendFileSync(path, `${JSON.stringify(event)}\n`, 'utf-8')
}

export function readWrapperRunEvents(runId: string, agentDir = getPhiAgentDir()): WrapperEvent[] {
  const path = join(getRunDir(runId, agentDir), 'events.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf-8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as WrapperEvent)
}

// --- Audit -------------------------------------------------------------------

/**
 * Appends a redacted audit event to the global wrapper audit log, and, when
 * the event names a run, also to that run's own `audit.jsonl` so run detail
 * views can show a self-contained trail.
 */
export function appendWrapperAuditEvent(
  event: WrapperAuditEvent,
  agentDir = getPhiAgentDir()
): void {
  appendAuditLine(join(getWrappersRootDir(agentDir), GLOBAL_AUDIT_FILE), event)
  if (event.runId) {
    appendAuditLine(join(getRunDir(event.runId, agentDir), 'audit.jsonl'), event)
  }
}

export function readGlobalWrapperAuditEvents(agentDir = getPhiAgentDir()): WrapperAuditEvent[] {
  const path = join(getWrappersRootDir(agentDir), GLOBAL_AUDIT_FILE)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf-8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as WrapperAuditEvent)
}
