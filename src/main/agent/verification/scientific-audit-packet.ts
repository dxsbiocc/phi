import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { isRecord } from '../../../shared/guards'
import { isPathInsideRoot } from '../../../shared/pathContainment'
import type {
  PlanRunState,
  PlanStepState,
  ScientificKeyMetricRecord
} from '../../../shared/planRunTypes'
import type {
  PlanRunAuditSummary,
  ScientificAuditFinding,
  ScientificAuditPacket,
  ScientificAuditRiskLevel
} from '../../../shared/scientificAuditTypes'
import { extractStructuredScientificPayload } from '../agents/research-handoff'
import {
  assessPlanAuditRisk,
  auditCoversRequiredEvidence,
  isScientificAuditStep,
  type PlanAuditRiskAssessment
} from '../plan/model/plan-audit-step'
import type { ExecutionEvidenceRecord } from '../engine/phi-extension/lib/execution-evidence'
import {
  compilePlanProvenanceReport,
  type PlanProvenanceReportBundle,
  type ProvenanceNotebookRecord
} from '../plan/provenance-report'
import {
  evaluatePlanStaleness,
  requiredEvidenceStepIds,
  type StepEvidenceFingerprint
} from '../scientific-context/staleness'
import {
  AUDIT_SEVERITY_RANK,
  buildScientificAuditDelegationPrompt,
  renderAuditMarkdownBrief,
  truncateChars
} from './scientific-audit-format'
import {
  createLocalMetricSourceReader,
  verifyScientificReportCrossCheck,
  type MetricSourceReader
} from './scientific-verdict-crosscheck'

export { buildScientificAuditDelegationPrompt }

const MAX_NOTEBOOK_AUDIT_BYTES = 2 * 1024 * 1024
const MAX_TOP_WARNINGS = 3
const MAX_TOP_WARNING_CHARS = 160
const ABNORMAL_STEP_STATUSES = new Set(['failed', 'interrupted', 'cancelled', 'unknown'])

export interface CompileScientificAuditPacketInput {
  state: PlanRunState
  projectRoot?: string
  agentDir?: string
  phiVersion?: string
  wrapperRunIds?: readonly string[]
  metricSourceReader?: MetricSourceReader
  fingerprints?: Readonly<Record<string, StepEvidenceFingerprint>>
  executionEvidence?: readonly ExecutionEvidenceRecord[]
}

interface FindingCollector {
  push(finding: Omit<ScientificAuditFinding, 'id'>): void
  list(): ScientificAuditFinding[]
}

function createFindingCollector(): FindingCollector {
  const items: ScientificAuditFinding[] = []
  return {
    push(finding) {
      items.push({ id: `audit_${items.length + 1}`, ...finding })
    },
    list: () => items
  }
}

function withinLocalRoot(candidate: string, root: string): boolean {
  return isPathInsideRoot(root, candidate)
}

function resolveRealRoot(projectRoot: string | undefined): string | undefined {
  if (!projectRoot) return undefined
  try {
    return realpathSync(resolve(projectRoot))
  } catch {
    return undefined
  }
}

function readBoundedProjectText(
  realRoot: string,
  relPath: string,
  maxBytes: number
): string | undefined {
  if (isAbsolute(relPath) || relPath.split(/[\\/]+/).includes('..')) return undefined
  const target = resolve(realRoot, relPath)
  if (!withinLocalRoot(target, realRoot)) return undefined
  try {
    if (!lstatSync(target).isFile()) return undefined
    const realTarget = realpathSync(target)
    if (!withinLocalRoot(realTarget, realRoot)) return undefined
    const fd = openSync(realTarget, 'r')
    try {
      const { size } = fstatSync(fd)
      if (size > maxBytes) return undefined
      const buf = Buffer.alloc(size)
      const bytesRead = readSync(fd, buf, 0, size, 0)
      return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, bytesRead))
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

function matchFailureMetric(
  failure: string,
  metrics: readonly ScientificKeyMetricRecord[]
): ScientificKeyMetricRecord | undefined {
  return (
    metrics.find((m) => failure.includes(`"${m.name}"`)) ??
    metrics.find((m) => failure.includes(m.sourcePath))
  )
}

async function runMetricCrossChecks(
  state: PlanRunState,
  readSource: MetricSourceReader,
  collector: FindingCollector
): Promise<void> {
  for (const step of state.spec.steps) {
    const stepState = state.steps[step.id]
    if (stepState?.status !== 'done') continue
    const payload = extractStructuredScientificPayload(stepState.report?.text)
    if (!payload?.keyMetrics?.length) continue
    try {
      const result = await verifyScientificReportCrossCheck({
        spec: state.spec,
        step,
        reportText: stepState.report?.text,
        readSource
      })
      for (const failure of result.failures) {
        const matched = matchFailureMetric(failure, payload.keyMetrics)
        collector.push({
          severity: 'critical',
          category: 'metric_mismatch',
          title: matched
            ? `Metric "${matched.name}" disagrees with "${matched.sourcePath}"`
            : `Reported metric failed cross-check in step "${step.id}"`,
          detail: failure,
          ...(matched
            ? { claim: `${matched.name} = ${matched.value}`, evidencePath: matched.sourcePath }
            : {}),
          stepId: step.id,
          recommendation:
            'Verify the reported figure directly against the raw artifact and correct the claim or sourcePath/column reference.'
        })
      }
    } catch (error) {
      collector.push({
        severity: 'critical',
        category: 'metric_mismatch',
        title: `Metric cross-check failed unexpectedly in step "${step.id}"`,
        detail: error instanceof Error ? error.message : String(error),
        stepId: step.id,
        recommendation: 'Inspect the referenced source artifact and re-verify reported numbers.'
      })
    }
  }
}

function runPseudoreplicationChecks(
  bundle: PlanProvenanceReportBundle,
  collector: FindingCollector
): void {
  const selected = bundle.hypotheses.filter((h) => h.selected)
  for (const hyp of selected) {
    if (hyp.statisticalUnit !== 'unspecified') continue
    collector.push({
      severity: 'minor',
      category: 'pseudoreplication',
      title: `Selected hypothesis "${hyp.id}" omits statistical replication unit`,
      detail: `Selected hypothesis "${hyp.id}" has statisticalUnit="unspecified"; declare the independent replication unit to guard against pseudoreplication.`,
      claim: hyp.statement,
      recommendation:
        'Declare statisticalUnit (donor, sample, library, cell, or locus) and verify statistical nesting.'
    })
  }

  const donorHypIds = selected.filter((h) => h.statisticalUnit === 'donor').map((h) => h.id)
  if (donorHypIds.length === 0) return

  for (const art of bundle.artifacts) {
    if ((art.sampleCount ?? 0) <= 1 || (art.donorCount !== undefined && art.donorCount >= 2)) {
      continue
    }
    const donorDesc =
      art.donorCount === undefined
        ? 'no donor mapping (donorCount=undefined)'
        : `donorCount=${art.donorCount}`
    collector.push({
      severity: 'major',
      category: 'pseudoreplication',
      title: `Potential donor-level pseudoreplication in "${art.path}"`,
      detail: `Selected hypothesis(es) (${donorHypIds.join(', ')}) use statisticalUnit="donor", but "${art.path}" reports sampleCount=${art.sampleCount} with ${donorDesc}.`,
      evidencePath: art.path,
      recommendation:
        'Confirm donor-to-sample mapping and verify at least two independent donors before donor-level inference.'
    })
  }
}

function hasNonEmptyCellSource(source: unknown): boolean {
  if (typeof source === 'string') return source.trim().length > 0
  return (
    Array.isArray(source) &&
    source.some((line) => typeof line === 'string' && line.trim().length > 0)
  )
}

function firstCellErrorName(outputs: unknown): string | undefined {
  if (!Array.isArray(outputs)) return undefined
  for (const out of outputs) {
    if (isRecord(out) && out.output_type === 'error') {
      return typeof out.ename === 'string' && out.ename.trim() ? out.ename.trim() : 'Error'
    }
  }
  return undefined
}

function inspectNotebookCells(cells: readonly unknown[]): {
  unexecutedCells: number[]
  outOfOrderTransitions: string[]
  errorCells: string[]
} {
  const unexecutedCells: number[] = []
  const outOfOrderTransitions: string[] = []
  const errorCells: string[] = []
  let prevExecCount: number | undefined

  for (let idx = 0; idx < cells.length; idx += 1) {
    const cell = cells[idx]
    if (!isRecord(cell) || cell.cell_type !== 'code') continue
    const cellNo = idx + 1
    const execCount =
      typeof cell.execution_count === 'number' && Number.isFinite(cell.execution_count)
        ? cell.execution_count
        : null
    if (hasNonEmptyCellSource(cell.source) && execCount === null) unexecutedCells.push(cellNo)
    if (execCount !== null) {
      if (prevExecCount !== undefined && execCount <= prevExecCount) {
        outOfOrderTransitions.push(`cell ${cellNo} (${execCount} after ${prevExecCount})`)
      }
      prevExecCount = execCount
    }
    const errName = firstCellErrorName(cell.outputs)
    if (errName) errorCells.push(`cell ${cellNo} (${errName})`)
  }
  return { unexecutedCells, outOfOrderTransitions, errorCells }
}

function auditSingleNotebook(
  nb: ProvenanceNotebookRecord,
  realRoot: string,
  collector: FindingCollector
): void {
  const rawText = readBoundedProjectText(realRoot, nb.path, MAX_NOTEBOOK_AUDIT_BYTES)
  if (!rawText) return
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.cells)) return
  const { unexecutedCells, outOfOrderTransitions, errorCells } = inspectNotebookCells(parsed.cells)

  if (unexecutedCells.length > 0) {
    const extra = unexecutedCells.length > 8 ? ', …' : ''
    collector.push({
      severity: 'minor',
      category: 'notebook_hygiene',
      title: `Notebook "${nb.path}" has unexecuted code cell(s)`,
      detail: `${unexecutedCells.length} non-empty code cell(s) have execution_count=null (cells: ${unexecutedCells.slice(0, 8).join(', ')}${extra}).`,
      evidencePath: nb.path,
      recommendation: 'Run all cells sequentially in a fresh kernel and save the notebook.'
    })
  }
  if (outOfOrderTransitions.length > 0) {
    collector.push({
      severity: 'major',
      category: 'notebook_hygiene',
      title: `Notebook "${nb.path}" has out-of-order execution counts`,
      detail: `Code cell execution counts are non-monotonic: ${outOfOrderTransitions.slice(0, 5).join('; ')}.`,
      evidencePath: nb.path,
      recommendation:
        'Restart the kernel and execute all cells from top to bottom to eliminate stale state.'
    })
  }
  if (errorCells.length > 0) {
    collector.push({
      severity: 'major',
      category: 'notebook_hygiene',
      title: `Notebook "${nb.path}" contains error output(s)`,
      detail: `Saved notebook outputs include error traceback(s) in ${errorCells.slice(0, 5).join(', ')}.`,
      evidencePath: nb.path,
      recommendation:
        'Resolve the cell error(s) and re-run the notebook cleanly before citing its outputs.'
    })
  }
}

function runEpistemicChecks(bundle: PlanProvenanceReportBundle, collector: FindingCollector): void {
  const { epistemicAudit } = bundle
  if (epistemicAudit.untestedSelectedHypothesisIds.length > 0) {
    const ids = epistemicAudit.untestedSelectedHypothesisIds.join(', ')
    collector.push({
      severity: 'major',
      category: 'untested_hypothesis',
      title: `Selected hypothesis(es) remain untested (${ids})`,
      detail: `Selected hypothesis(es) [${ids}] have no recorded verdict from completed steps; competing explanations cannot be excluded.`,
      recommendation: 'Test remaining selected hypotheses or qualify conclusions accordingly.'
    })
  }
  if (epistemicAudit.isExploratoryPostHoc) {
    collector.push({
      severity: 'minor',
      category: 'overclaim',
      title: `Plan underwent ${epistemicAudit.postHocReplanCount} post-hoc replan(s)`,
      detail: `Mid-run replanning (${epistemicAudit.postHocReplanCount}) means revised thresholds, branches, or subgroup analyses must be framed as exploratory/post-hoc rather than pre-registered confirmatory findings.`,
      recommendation:
        'Explicitly label replanned findings as exploratory/post-hoc and avoid confirmatory claims without independent replication.'
    })
  }
  if (epistemicAudit.literatureVerificationStatus === 'unverified') {
    collector.push({
      severity: 'minor',
      category: 'provenance_gap',
      title: 'Literature citations are unverified',
      detail:
        'Literature review was requested for this plan, but its references carry verificationStatus="unverified".',
      recommendation: 'Verify DOIs/PMIDs against primary bibliographic sources before citing them.'
    })
  }
}

function runArtifactProvenanceAndStalenessChecks(
  input: CompileScientificAuditPacketInput,
  bundle: PlanProvenanceReportBundle,
  collector: FindingCollector
): void {
  for (const art of bundle.artifacts) {
    if (art.contentSha256 !== 'unknown') continue
    collector.push({
      severity: 'major',
      category: 'provenance_gap',
      title: `Artifact "${art.path}" has unknown SHA-256 digest`,
      detail: `Referenced artifact "${art.path}" could not be hashed inside the project workspace (contentSha256="unknown").`,
      evidencePath: art.path,
      recommendation: 'Verify the file exists inside the project root and re-capture provenance.'
    })
  }
  if (!input.fingerprints) return
  for (const stepId of requiredEvidenceStepIds(input.state)) {
    if (input.fingerprints[stepId]) continue
    collector.push({
      severity: 'major',
      category: 'provenance_gap',
      title: `Completed step "${stepId}" has no recorded input fingerprint`,
      detail: 'Historical inputs cannot be verified from the current workspace.',
      stepId,
      recommendation:
        'Re-run this step and its affected dependents to obtain a new verified record.'
    })
  }
  if (!input.projectRoot) return
  try {
    const staleness = evaluatePlanStaleness(input.state.spec, input.fingerprints, input.projectRoot)
    for (const stale of Object.values(staleness.staleSteps)) {
      const reasons = [...stale.directReasons]
      if (stale.propagatedFrom.length > 0) {
        reasons.push(`propagated from stale upstream step(s): ${stale.propagatedFrom.join(', ')}`)
      }
      collector.push({
        severity: 'major',
        category: 'stale_artifact',
        title: `Step "${stale.stepId}" relies on stale evidence`,
        detail: reasons.join('; ') || 'Upstream input fingerprint changed after step completion.',
        stepId: stale.stepId,
        recommendation: 'Re-run the affected stale subgraph using a derived rerun plan.'
      })
    }
  } catch {
    // Staleness inspection is best-effort and must not throw on unreadable directories.
  }
}

export function summarizeScientificAuditFindings(
  findings: readonly ScientificAuditFinding[]
): PlanRunAuditSummary {
  let criticalCount = 0
  let warningCount = 0
  for (const f of findings) {
    if (f.severity === 'critical') criticalCount += 1
    else if (f.severity === 'major' || f.severity === 'minor') warningCount += 1
  }
  const riskLevel: ScientificAuditRiskLevel =
    criticalCount > 0 ? 'high' : warningCount > 0 ? 'attention' : 'clean'
  const topWarnings = [...findings]
    .filter((f) => f.severity !== 'note')
    .sort((a, b) => AUDIT_SEVERITY_RANK[a.severity] - AUDIT_SEVERITY_RANK[b.severity])
    .slice(0, MAX_TOP_WARNINGS)
    .map((f) => truncateChars(f.title, MAX_TOP_WARNING_CHARS))
  return { riskLevel, criticalCount, warningCount, topWarnings }
}

function collectSingleSyncStepFinding(
  stepId: string,
  stepState: PlanStepState | undefined,
  collector: FindingCollector
): void {
  const status = stepState?.status
  if (!status || ABNORMAL_STEP_STATUSES.has(status)) {
    const label = status ?? 'missing'
    collector.push({
      severity: 'major',
      category: 'provenance_gap',
      title: `Step "${stepId}" did not complete cleanly (${label})`,
      detail: stepState?.error
        ? `Step "${stepId}" ended with status="${label}": ${stepState.error}`
        : `Step "${stepId}" ended with status="${label}".`,
      stepId
    })
    return
  }
  if (status === 'skipped') {
    collector.push({
      severity: 'minor',
      category: 'provenance_gap',
      title: `Step "${stepId}" was skipped`,
      detail: `Plan step "${stepId}" was skipped; verify conclusions do not assume its outputs.`,
      stepId
    })
    return
  }
  if (status !== 'done') return
  if (!stepState.report) {
    collector.push({
      severity: 'minor',
      category: 'provenance_gap',
      title: `Step "${stepId}" is missing a completion report`,
      detail: `Completed step "${stepId}" has no recorded report payload.`,
      stepId
    })
  } else if (stepState.report.missingInputs.length > 0) {
    collector.push({
      severity: 'minor',
      category: 'provenance_gap',
      title: `Step "${stepId}" reported missing inputs`,
      detail: `Missing inputs: ${stepState.report.missingInputs.slice(0, 4).join(', ')}.`,
      stepId
    })
  }
}

/** Completion of the plan is not completion of an independent mandatory audit. */
function collectRequiredAuditCompletionFinding(
  state: PlanRunState,
  risk: PlanAuditRiskAssessment,
  collector: FindingCollector
): void {
  if (state.status !== 'completed' || !risk.highRisk) return
  const audits = state.spec.steps.filter(isScientificAuditStep)
  // Legacy records without an audit or the explicit capability contract predate
  // mandatory independent audit. Keep their L1 summary as an L1-only assessment.
  const explicitContract =
    state.spec.steps.every((step) => step.capabilities !== undefined || step.route !== undefined) ||
    (state.spec.methodIntents?.length ?? 0) > 0
  if (audits.length === 0 && !explicitContract) return
  const completed = audits.some((step) => {
    const execution = state.steps[step.id]
    return (
      auditCoversRequiredEvidence(step, risk) &&
      execution?.status === 'done' &&
      execution.report?.status === 'completed' &&
      execution.report.missingInputs.length === 0
    )
  })
  if (!completed) {
    collector.push({
      severity: 'major',
      category: 'provenance_gap',
      title: 'Required independent scientific audit was not completed',
      detail:
        'The plan completed without a recorded bounded ScientificAudit covering every evidence step. Scientific results remain independently unverified.',
      recommendation:
        'Complete the independent scientific audit before relying on the reported conclusions.'
    })
  }
}

/**
 * Fast, synchronous, zero-filesystem audit summary attached to completed research
 * plan timeline snapshots. Returns `undefined` for incomplete or non-research runs.
 */
interface CachedSyncAuditSummary {
  readonly status: PlanRunState['status']
  readonly spec: PlanRunState['spec']
  readonly steps: PlanRunState['steps']
  readonly replans: number
  readonly summary: PlanRunAuditSummary | undefined
}

const syncAuditSummaryCache = new WeakMap<PlanRunState, CachedSyncAuditSummary>()

function cloneAuditSummary(
  summary: PlanRunAuditSummary | undefined
): PlanRunAuditSummary | undefined {
  return summary ? { ...summary, topWarnings: summary.topWarnings.slice() } : undefined
}

export function computeSyncPlanRunAuditSummary(
  state: PlanRunState,
  precompiledBundle?: PlanProvenanceReportBundle
): PlanRunAuditSummary | undefined {
  if (state.status !== 'completed') return undefined
  if (precompiledBundle === undefined) {
    const cached = syncAuditSummaryCache.get(state)
    if (
      cached &&
      cached.status === state.status &&
      cached.spec === state.spec &&
      cached.steps === state.steps &&
      cached.replans === state.replans
    ) {
      return cloneAuditSummary(cached.summary)
    }
  }
  const risk = assessPlanAuditRisk(state.spec)
  const hasScientificContext =
    state.spec.researchQuestion !== undefined ||
    (state.spec.hypotheses?.length ?? 0) > 0 ||
    risk.highRisk ||
    state.spec.steps.some(isScientificAuditStep)
  if (!hasScientificContext) {
    if (precompiledBundle === undefined) {
      syncAuditSummaryCache.set(state, {
        status: state.status,
        spec: state.spec,
        steps: state.steps,
        replans: state.replans,
        summary: undefined
      })
    }
    return undefined
  }

  const bundle =
    precompiledBundle ??
    compilePlanProvenanceReport({ state, includeWrapperStore: false, includeMarkdown: false })
  const collector = createFindingCollector()

  runEpistemicChecks(bundle, collector)
  if (
    bundle.methodConstraints?.completionCheck &&
    !bundle.methodConstraints.completionCheck.canComplete
  ) {
    for (const violation of bundle.methodConstraints.completionCheck.violations) {
      collector.push({
        severity: 'major',
        category: 'provenance_gap',
        title: 'Method constraint violation',
        detail: violation,
        recommendation:
          'Satisfy all approved required/forbidden method constraints or obtain explicit user authorization for a replacement.'
      })
    }
  }
  collectRequiredAuditCompletionFinding(state, risk, collector)
  for (const hyp of bundle.hypotheses) {
    if (!hyp.selected) continue
    if (hyp.statisticalUnit === 'unspecified') {
      collector.push({
        severity: 'minor',
        category: 'pseudoreplication',
        title: `Selected hypothesis "${hyp.id}" omits statistical replication unit`,
        detail: `Hypothesis "${hyp.id}" has statisticalUnit="unspecified".`,
        claim: hyp.statement
      })
    }
    if (hyp.verdict === 'blocked_by_qc') {
      collector.push({
        severity: 'major',
        category: 'untested_hypothesis',
        title: `Selected hypothesis "${hyp.id}" was blocked by QC`,
        detail: `Hypothesis "${hyp.id}" ended with verdict="blocked_by_qc".`,
        claim: hyp.statement
      })
    }
  }
  for (const step of state.spec.steps) {
    collectSingleSyncStepFinding(step.id, state.steps[step.id], collector)
  }

  const summary = summarizeScientificAuditFindings(collector.list())
  if (precompiledBundle === undefined) {
    syncAuditSummaryCache.set(state, {
      status: state.status,
      spec: state.spec,
      steps: state.steps,
      replans: state.replans,
      summary
    })
  }
  return cloneAuditSummary(summary)
}

/**
 * Compiles a bounded, read-only L1 deterministic scientific audit packet from persisted
 * `PlanRunState`, provenance sidecars, notebook files, keyMetric sources, and evidence fingerprints.
 */
export async function compileScientificAuditPacket(
  input: CompileScientificAuditPacketInput
): Promise<ScientificAuditPacket> {
  const bundle = compilePlanProvenanceReport({
    state: input.state,
    ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
    ...(input.agentDir ? { agentDir: input.agentDir } : {}),
    ...(input.phiVersion ? { phiVersion: input.phiVersion } : {}),
    ...(input.wrapperRunIds ? { wrapperRunIds: input.wrapperRunIds } : {}),
    ...(input.executionEvidence !== undefined ? { executionEvidence: input.executionEvidence } : {})
  })
  const collector = createFindingCollector()
  const readSource =
    input.metricSourceReader ??
    (input.projectRoot ? createLocalMetricSourceReader(input.projectRoot) : undefined)
  if (readSource) await runMetricCrossChecks(input.state, readSource, collector)
  runPseudoreplicationChecks(bundle, collector)
  const realRoot = resolveRealRoot(input.projectRoot)
  if (realRoot) {
    for (const nb of bundle.notebooks) auditSingleNotebook(nb, realRoot, collector)
  }
  runEpistemicChecks(bundle, collector)
  if (
    bundle.methodConstraints?.completionCheck &&
    !bundle.methodConstraints.completionCheck.canComplete
  ) {
    for (const violation of bundle.methodConstraints.completionCheck.violations) {
      collector.push({
        severity: 'major',
        category: 'provenance_gap',
        title: 'Method constraint violation',
        detail: violation,
        recommendation:
          'Satisfy all approved required/forbidden method constraints or obtain explicit user authorization for a replacement.'
      })
    }
  }
  collectRequiredAuditCompletionFinding(
    input.state,
    assessPlanAuditRisk(input.state.spec),
    collector
  )
  runArtifactProvenanceAndStalenessChecks(input, bundle, collector)

  const findings = collector.list()
  const summary = summarizeScientificAuditFindings(findings)
  const markdownBrief = renderAuditMarkdownBrief(bundle, findings, summary)
  return {
    compiledAt: bundle.compiledAt,
    runId: bundle.runId,
    sessionId: bundle.sessionId,
    goal: bundle.goal,
    ...(bundle.researchQuestion ? { researchQuestion: bundle.researchQuestion } : {}),
    riskLevel: summary.riskLevel,
    findings,
    summary,
    provenance: {
      hypothesisCount: bundle.hypotheses.length,
      artifactCount: bundle.artifacts.length,
      wrapperRunCount: bundle.wrapperRuns.length,
      notebookCount: bundle.notebooks.length,
      keyMetricCount: bundle.keyMetrics.length,
      postHocReplanCount: bundle.epistemicAudit.postHocReplanCount
    },
    markdownBrief
  }
}
