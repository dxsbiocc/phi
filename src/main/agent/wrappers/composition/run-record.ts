import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

import { getPhiAgentDir } from '../../runtime-paths'
import { emitLocalWrapperOutputSidecars } from '../../scientific-context/producer'
import { collectStructuredQcMetrics } from '../qc-extractors'
import {
  appendWrapperAuditEvent,
  appendWrapperRunEvent,
  getWrapperRunsDir,
  listWrapperRuns,
  writeWrapperManifestSnapshot,
  writeWrapperQcSummary,
  writeWrapperRun
} from '../store'
import type {
  WrapperExecutor,
  WrapperInputResolution,
  WrapperOutputRecord,
  WrapperRun,
  WrapperRunProgress,
  WrapperRunState
} from '../types'
import type { WrapperRunResources } from './resources'
import type { WrapperCompositionEntry } from './discovery'
import type { RemoteJobSnapshot } from './remote-job'
import { resolveRemoteOutputRoot } from '../remote-result-paths'
import { extractWrapperFailureDiagnostic } from '../remote-runtime-guidance'
import { formatWrapperRunLogTail } from './stored-job-status'
import { inspectOutputPaths } from './validate'
import { declaresResearchQc } from './research-qc'
import type { WrapperRunSharedAssetsSummary } from '../../../../shared/sharedReferenceTypes'
import type { WrapperResearchQc } from '../../../../shared/wrapperResearchQcTypes'

/**
 * Persists composition-layer runs (`wrapper_run`) into the same run store the
 * Wrappers view already reads, so an agent-initiated run shows up in that
 * wrapper's 运行记录 with its state, output directory and reproducibility
 * export. These runs have no plan: `planId` is empty and `origin` is
 * 'composition'. Recording is best-effort — callers must not let a store
 * problem block or fail the run itself.
 */

export type CompositionRunOutcome = 'completed' | 'failed' | 'cancelled' | 'lost'

const TERMINAL_STATES: WrapperRunState[] = ['completed', 'failed', 'cancelled', 'lost']

function wrapperIdentity(id: string): WrapperRun['wrapper'] {
  const cut = id.lastIndexOf('/')
  return {
    canonicalId: id,
    namespace: cut >= 0 ? id.slice(0, cut) : '',
    shortId: id.slice(cut + 1),
    // The composition manifest has no version; don't invent a SemVer.
    version: 'unversioned'
  }
}

function writeRunFile(runId: string, agentDir: string, fileName: string, value: unknown): void {
  const dir = join(getWrapperRunsDir(agentDir), runId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, fileName), `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function recordTransition(
  run: WrapperRun,
  agentDir: string,
  state: WrapperRunState,
  patch: Partial<WrapperRun> = {}
): WrapperRun {
  const updated: WrapperRun = { ...run, ...patch, state, updatedAt: new Date().toISOString() }
  writeWrapperRun(updated, agentDir)
  appendWrapperRunEvent(
    run.runId,
    { type: 'run_state_changed', timestamp: updated.updatedAt, state },
    agentDir
  )
  appendWrapperAuditEvent(
    {
      type: 'run_state_changed',
      timestamp: updated.updatedAt,
      actor: run.actor,
      runId: run.runId,
      wrapperId: run.wrapper.canonicalId,
      wrapperVersion: run.wrapper.version,
      detail: { state }
    },
    agentDir
  )
  return updated
}

function resolveCompositionOutDir(
  entry: WrapperCompositionEntry,
  params: Record<string, unknown>,
  remote: { workspaceRoot: string } | undefined,
  remoteRunDir: string | undefined
): { outDir: string; outputRoot?: string } {
  if (remoteRunDir && remote) {
    const output = resolveRemoteOutputRoot(
      remoteRunDir,
      remote.workspaceRoot,
      params.outdir ?? 'results',
      false
    )
    return { outDir: output.path, outputRoot: output.path }
  }
  const declaredOutdir = typeof params.outdir === 'string' ? params.outdir : ''
  if (!declaredOutdir) return { outDir: '' }
  return {
    outDir: isAbsolute(declaredOutdir)
      ? declaredOutdir
      : resolve(entry.componentDir, declaredOutdir)
  }
}

/** Records a run that is about to start, in state `running`. `params` are the merged (default + override) values. */
export function startCompositionRun(input: {
  entry: WrapperCompositionEntry
  params: Record<string, unknown>
  inputReferences?: WrapperInputResolution[]
  environmentWarnings?: string[]
  profile: string
  originSessionId?: string
  originAgentRunId?: string
  workflow?: WrapperRun['workflow']
  targetReason?: string
  continueWhenDone?: boolean
  /** Resources the run asked for, already validated. */
  resources?: WrapperRunResources
  /** Local runs: which nextflow ran (`nextflowLaunchRecord`), kept in `nextflow.json`. */
  nextflow?: Record<string, string>
  /** Set for a run on a remote host: where it will live and which executor name it gets. */
  remote?: {
    host: string
    workspaceRoot: string
    executor: WrapperExecutor
    connectionId: string
    projectId: string
    hostProfileId: string
  }
  agentDir?: string
}): WrapperRun {
  const { entry, params, profile } = input
  const agentDir = input.agentDir ?? getPhiAgentDir()
  const now = new Date().toISOString()
  const runId = `wrun_${randomUUID()}`
  const remoteRunDir = input.remote
    ? `${input.remote.workspaceRoot.replace(/\/+$/, '')}/wrappers/runs/${runId}`
    : undefined
  const { outDir, outputRoot } = resolveCompositionOutDir(entry, params, input.remote, remoteRunDir)
  const originAgentRunId = input.originAgentRunId?.trim()
  const manifestSnapshot = writeWrapperManifestSnapshot(runId, entry.manifest, agentDir)
  const run: WrapperRun = {
    runId,
    planId: '',
    revision: 1,
    state: 'running',
    actor: 'agent',
    wrapper: wrapperIdentity(entry.manifest.id),
    manifestSha256: manifestSnapshot.sha256,
    trustTier: 'bundled',
    executor: input.remote?.executor ?? 'local',
    profile,
    nextflowProfile: profile,
    cwd: entry.componentDir,
    outDir,
    origin: 'composition',
    ...(input.resources ? { resources: input.resources } : {}),
    ...(input.inputReferences?.length ? { inputReferences: input.inputReferences } : {}),
    ...(input.environmentWarnings?.length
      ? { environmentWarnings: input.environmentWarnings }
      : {}),
    ...(input.targetReason ? { targetReason: input.targetReason } : {}),
    ...(input.remote && remoteRunDir
      ? {
          remote: {
            host: input.remote.host,
            runDir: remoteRunDir,
            connectionId: input.remote.connectionId,
            projectId: input.remote.projectId,
            hostProfileId: input.remote.hostProfileId,
            workspaceRoot: input.remote.workspaceRoot,
            outputRoot
          }
        }
      : {}),
    ...(input.originSessionId ? { originSessionId: input.originSessionId } : {}),
    ...(originAgentRunId ? { originAgentRunId } : {}),
    ...(input.workflow ? { workflow: input.workflow } : {}),
    ...(input.continueWhenDone === false ? { continueWhenDone: false } : {}),
    ...(declaresResearchQc(entry.manifest) ? { researchQcExpected: true as const } : {}),
    createdAt: now,
    updatedAt: now,
    startedAt: now
  }
  writeWrapperRun(run, agentDir)
  writeRunFile(run.runId, agentDir, 'params.json', params)
  if (input.nextflow) writeRunFile(run.runId, agentDir, 'nextflow.json', input.nextflow)
  appendWrapperRunEvent(
    run.runId,
    { type: 'run_created', timestamp: now, wrapperId: run.wrapper.canonicalId, profile },
    agentDir
  )
  appendWrapperAuditEvent(
    {
      type: 'run_state_changed',
      timestamp: now,
      actor: 'agent',
      runId: run.runId,
      wrapperId: run.wrapper.canonicalId,
      wrapperVersion: run.wrapper.version,
      detail: { state: 'running' }
    },
    agentDir
  )
  return run
}

function outputRecords(
  entry: WrapperCompositionEntry,
  params: Record<string, unknown>
): WrapperOutputRecord[] {
  const records: WrapperOutputRecord[] = []
  for (const output of inspectOutputPaths(entry.manifest, params, entry.componentDir)) {
    if (!output.resolved) {
      if (output.primary) {
        records.push({
          id: output.id,
          path: output.path,
          exists: false,
          primary: true,
          location: 'local'
        })
      }
      continue
    }
    const exists = existsSync(output.absolutePath)
    let bytes: number | undefined
    try {
      if (exists && statSync(output.absolutePath).isFile())
        bytes = statSync(output.absolutePath).size
    } catch {
      bytes = undefined
    }
    records.push({
      id: output.id,
      path: output.absolutePath,
      exists,
      ...(bytes !== undefined ? { bytes } : {}),
      primary: output.primary,
      location: 'local'
    })
  }
  return records
}

function nonEmptySharedAssets(
  summary: WrapperRunSharedAssetsSummary | undefined
): WrapperRunSharedAssetsSummary | undefined {
  if (!summary) return undefined
  const reused = summary.reused?.length ? summary.reused : undefined
  const published = summary.published?.length ? summary.published : undefined
  if (!reused && !published) return undefined
  return { ...(reused ? { reused } : {}), ...(published ? { published } : {}) }
}

/** Moves a started run to its terminal state and stores its outputs, summary and log tail. */
export function finishCompositionRun(input: {
  run: WrapperRun
  entry: WrapperCompositionEntry
  params: Record<string, unknown>
  outcome: CompositionRunOutcome
  exitCode: number
  output: string
  missingOutputs: string[]
  progress?: WrapperRunProgress
  /** Outputs already collected elsewhere (a remote run); otherwise they are looked up on the local disk. */
  outputs?: WrapperOutputRecord[]
  /** Host-verified research QC verdict for a QC-gated local run; a small sanitized summary, never rows. */
  researchQc?: WrapperResearchQc
  /** Shared reference assets reused or published by this run. */
  sharedAssets?: WrapperRunSharedAssetsSummary
  agentDir?: string
}): WrapperRun {
  const { run, entry, params, outcome } = input
  const agentDir = input.agentDir ?? getPhiAgentDir()
  const outputs = input.outputs ?? outputRecords(entry, params)
  const completedAt = new Date().toISOString()
  const sharedAssets = nonEmptySharedAssets(input.sharedAssets)
  // A QC-gated run's report is the verified summary; its raw log is not persisted as the report.
  const logTail = run.researchQcExpected || input.researchQc ? '' : input.output
  const launchDiagnostic =
    outcome === 'failed' && logTail ? extractWrapperFailureDiagnostic(logTail) : undefined

  writeRunFile(run.runId, agentDir, 'outputs.json', outputs)
  if (!run.remote && outcome === 'completed') {
    emitLocalWrapperOutputSidecars({
      wrapperId: run.wrapper.canonicalId,
      runId: run.runId,
      outputs,
      declarationsByOutputId: Object.fromEntries(
        Object.entries(entry.manifest.outputs).map(([id, out]) => [id, out.scientificContext])
      ),
      params,
      baseDir: run.cwd || entry.componentDir
    })
  }
  if (!run.remote && outcome === 'completed' && run.outDir) {
    try {
      const qc = collectStructuredQcMetrics(run.outDir)
      if (qc) writeWrapperQcSummary(run.runId, qc, agentDir)
    } catch {
      // Structured QC extraction is best-effort and must never disrupt run completion.
    }
  }
  writeRunFile(run.runId, agentDir, 'summary.json', {
    success: outcome === 'completed',
    state: outcome,
    exitCode: input.exitCode,
    missingOutputs: input.missingOutputs,
    logTail,
    ...(input.researchQc ? { researchQc: input.researchQc } : {}),
    ...(sharedAssets ? { sharedAssets } : {}),
    // The composition manifest as it was when the run started (the legacy
    // export path only knows the older package manifest).
    manifest: entry.manifest,
    finishedAt: completedAt
  })
  const persistedLogTail = formatWrapperRunLogTail(
    { researchQcExpected: run.researchQcExpected, researchQc: input.researchQc },
    logTail
  )
  return recordTransition(run, agentDir, outcome, {
    completedAt,
    exitCode: input.exitCode,
    outputs,
    missingOutputs: input.missingOutputs,
    ...(launchDiagnostic ? { launchDiagnostic } : {}),
    ...(persistedLogTail ? { logTail: persistedLogTail } : {}),
    ...(input.researchQc ? { researchQc: input.researchQc } : {}),
    ...(sharedAssets ? { sharedAssets } : {}),
    ...(input.progress ? { progress: input.progress } : {})
  })
}

/** The run's fate cannot be confirmed (e.g. its remote host is unreachable): `lost`, not `failed`. */
export function markCompositionRunLost(
  run: WrapperRun,
  agentDir?: string,
  reason?: string
): WrapperRun {
  return recordTransition(run, agentDir ?? getPhiAgentDir(), 'lost', {
    completedAt: new Date().toISOString(),
    ...(reason ? { launchDiagnostic: reason } : {})
  })
}

/** A cancel was requested for a live run; Nextflow is being stopped. */
export function markCompositionRunCancelling(run: WrapperRun, agentDir?: string): WrapperRun {
  return recordTransition(run, agentDir ?? getPhiAgentDir(), 'cancelling', {
    completedAt: undefined,
    launchDiagnostic: undefined
  })
}

/** A previously unknown remote run was observed alive again. */
export function markCompositionRunRunning(run: WrapperRun, agentDir?: string): WrapperRun {
  return recordTransition(run, agentDir ?? getPhiAgentDir(), 'running', {
    completedAt: undefined,
    launchUnknown: undefined,
    launchDiagnostic: undefined
  })
}

const REMOTE_SNAPSHOT_FILE = 'remote.json'

/** Persists what is needed to resume watching a remote run after a restart. */
export function writeCompositionRemoteSnapshot(
  runId: string,
  snapshot: RemoteJobSnapshot,
  agentDir: string = getPhiAgentDir()
): void {
  writeRunFile(runId, agentDir, REMOTE_SNAPSHOT_FILE, snapshot)
}

export function readCompositionRemoteSnapshot(
  runId: string,
  agentDir: string = getPhiAgentDir()
): RemoteJobSnapshot | undefined {
  try {
    return JSON.parse(
      readFileSync(join(getWrapperRunsDir(agentDir), runId, REMOTE_SNAPSHOT_FILE), 'utf-8')
    ) as RemoteJobSnapshot
  } catch {
    return undefined
  }
}

/** A non-terminal remote run that left a snapshot can be picked up again, so it is not "interrupted". */
export function isResumableRemoteRun(run: WrapperRun, agentDir: string): boolean {
  return (
    run.origin === 'composition' &&
    run.remote !== undefined &&
    (run.state === 'lost' || !TERMINAL_STATES.includes(run.state)) &&
    readCompositionRemoteSnapshot(run.runId, agentDir) !== undefined
  )
}

/**
 * Startup pass: a composition run still in a non-terminal state belongs to a
 * process that no longer exists (the app or worker quit mid-run), so nobody
 * will ever finish it. (A remote run with a snapshot is left alone: it still runs on the
 * cluster and is resumed by the job manager.) It is marked `lost` — not `failed`, because its real
 * outcome is unknown. Returns how many runs were changed.
 */
export function markInterruptedCompositionRuns(agentDir: string = getPhiAgentDir()): number {
  let changed = 0
  for (const run of listWrapperRuns(agentDir)) {
    if (run.origin !== 'composition' || TERMINAL_STATES.includes(run.state)) continue
    if (isResumableRemoteRun(run, agentDir)) continue
    recordTransition(run, agentDir, 'lost', { completedAt: new Date().toISOString() })
    changed += 1
  }
  return changed
}
