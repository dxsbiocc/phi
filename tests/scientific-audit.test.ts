import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { validateAgent } from '../src/main/agent/agents/definition'
import { discoverPhiAgents } from '../src/main/agent/agents/discovery'
import { scientificReport } from '../src/main/agent/agents/research-handoff'
import { planRunContinuationPrompt } from '../src/main/agent/agents/run-continue'
import { createPlanRunState, reducePlanRun } from '../src/main/agent/plan/model/plan-run-state'
import {
  ensureScientificAuditPlanStep,
  SCIENTIFIC_AUDIT_STEP_ID_BASE
} from '../src/main/agent/plan/model/plan-audit-step'
import { planRunTimelineSnapshot } from '../src/main/agent/plan/plan-run-service'
import { writeScientificContextSidecar } from '../src/main/agent/scientific-context/sidecar'
import { captureStepEvidenceFingerprint } from '../src/main/agent/scientific-context/staleness'
import {
  buildScientificAuditDelegationPrompt,
  compileScientificAuditPacket,
  computeSyncPlanRunAuditSummary,
  summarizeScientificAuditFindings
} from '../src/main/agent/verification/scientific-audit-packet'
import type { MetricSourceReader } from '../src/main/agent/verification/scientific-verdict-crosscheck'
import type { PlanRunState, PlanSpec } from '../src/shared/planRunTypes'
import { declaredValue, observedValue } from '../src/shared/scientificContextTypes'

const REPO_AGENTS_DIR = join(import.meta.dirname, '..', 'resources', 'agents')

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> | void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'phi-sci-audit-')))
  const cleanup = (): void => rmSync(dir, { recursive: true, force: true })
  try {
    const res = fn(dir)
    if (res && typeof (res as Promise<void>).then === 'function') {
      return (res as Promise<void>).finally(cleanup)
    }
    cleanup()
    return undefined
  } catch (err) {
    cleanup()
    throw err
  }
}

function makeCompletedSingleStepRun(
  spec: PlanSpec,
  stepId: string,
  research: Record<string, unknown>,
  replans = 0
): PlanRunState {
  let state = createPlanRunState({
    id: 'prun_audit_1',
    sessionId: 'sess_audit_1',
    spec,
    now: '2026-12-01T00:00:00Z'
  })
  state = reducePlanRun(state, {
    type: 'step_launched',
    stepId,
    agentRunId: 'arun_audit_1',
    at: '2026-12-01T00:00:01Z'
  })
  const report = scientificReport(spec.researchQuestion ?? spec.goal, 'completed', { research })
  state = reducePlanRun(state, {
    type: 'step_succeeded',
    stepId,
    report: { status: 'completed', text: report.text, missingInputs: [] },
    at: '2026-12-01T00:01:00Z'
  })
  return replans > 0 ? { ...state, replans } : state
}

test('L1 audit detects metric mismatch against local workspace files', async () => {
  await withTempDir(async (projectRoot) => {
    mkdirSync(join(projectRoot, 'results'), { recursive: true })
    const dePath = join(projectRoot, 'results', 'de.tsv')
    writeFileSync(dePath, 'gene_id\tlog2FoldChange\tpadj\nISG15\t1.25\t0.002\n')

    const spec: PlanSpec = {
      version: 1,
      researchQuestion: 'Does IFN treatment upregulate ISG15?',
      goal: 'Verify ISG15 differential expression',
      hypotheses: [
        {
          id: 'h1',
          statement: 'ISG15 is strongly upregulated',
          selected: true,
          statisticalUnit: 'sample'
        }
      ],
      steps: [
        {
          id: 's1',
          title: 'Check DE table',
          instructions: 'Inspect DE results',
          acceptance: 'Confirmed log2FC',
          dependsOn: [],
          access: 'write',
          writes: ['results/de.tsv'],
          hypothesisIds: ['h1']
        }
      ]
    }

    const state = makeCompletedSingleStepRun(spec, 's1', {
      subquestion: 'What is ISG15 log2FC?',
      answer: 'ISG15 shows log2FC = 4.9.',
      interpretation: 'Supports H1.',
      rationale: 'Done.',
      evidence: ['results/de.tsv'],
      hypothesisVerdicts: [{ hypothesisId: 'h1', verdict: 'supported' }],
      keyMetrics: [
        {
          name: 'ISG15_log2FC',
          value: 4.9,
          sourcePath: 'results/de.tsv',
          column: 'log2FoldChange'
        }
      ]
    })

    const packet = await compileScientificAuditPacket({ state, projectRoot })
    assert.equal(packet.riskLevel, 'high')
    assert.equal(packet.summary.riskLevel, 'high')
    assert.equal(packet.summary.criticalCount, 1)
    const mismatch = packet.findings.find((f) => f.category === 'metric_mismatch')
    assert.ok(mismatch)
    assert.equal(mismatch.severity, 'critical')
    assert.equal(mismatch.stepId, 's1')
    assert.equal(mismatch.evidencePath, 'results/de.tsv')
    assert.match(mismatch.detail, /claimed 4\.9, observed 1\.25/)
    assert.ok(packet.markdownBrief.includes('[CRITICAL] (metric_mismatch)'))
    assert.ok(Buffer.byteLength(packet.markdownBrief, 'utf8') <= 8 * 1024)
  })
})

test('L1 audit detects metric mismatch via mock remote MetricSourceReader', async () => {
  const spec: PlanSpec = {
    version: 1,
    researchQuestion: 'Remote QC summary check',
    goal: 'Audit remote JSON metrics',
    hypotheses: [
      { id: 'h1', statement: 'Mapping rate > 80%', selected: true, statisticalUnit: 'sample' }
    ],
    steps: [
      {
        id: 's1',
        title: 'Inspect remote QC JSON',
        instructions: 'Read qc.json',
        acceptance: 'QC checked',
        dependsOn: [],
        access: 'read',
        hypothesisIds: ['h1']
      }
    ]
  }

  const state = makeCompletedSingleStepRun(spec, 's1', {
    subquestion: 'Check mapping rate',
    answer: 'Mapping rate is 95.0%.',
    interpretation: 'Supports H1.',
    rationale: 'Done.',
    evidence: ['results/qc.json'],
    hypothesisVerdicts: [{ hypothesisId: 'h1', verdict: 'supported' }],
    keyMetrics: [
      {
        name: 'mapping_pct',
        value: 95.0,
        sourcePath: 'results/qc.json',
        column: 'alignment.mappedPct'
      }
    ]
  })

  const remoteReader: MetricSourceReader = async (relPath) => {
    if (relPath === 'results/qc.json') {
      return {
        ok: true,
        text: JSON.stringify({ alignment: { mappedPct: 61.2 } }),
        truncated: false
      }
    }
    return { ok: false, reason: 'not found' }
  }

  const packet = await compileScientificAuditPacket({
    state,
    metricSourceReader: remoteReader
  })
  assert.equal(packet.riskLevel, 'high')
  assert.ok(
    packet.findings.some(
      (f) =>
        f.severity === 'critical' &&
        f.category === 'metric_mismatch' &&
        /claimed 95, observed 61\.2/.test(f.detail)
    )
  )
})

test('L1 audit flags donor pseudoreplication and unspecified statistical units', async () => {
  await withTempDir(async (projectRoot) => {
    mkdirSync(join(projectRoot, 'results'), { recursive: true })
    const unmappedPath = join(projectRoot, 'results', 'unmapped.tsv')
    writeFileSync(unmappedPath, 'gene\tpadj\nG1\t0.01\n')
    writeScientificContextSidecar(unmappedPath, {
      producer: { kind: 'notebook', id: 'nb1' },
      location: 'local',
      path: unmappedPath,
      hashLocalBytes: true,
      reference: declaredValue({ assembly: 'GRCh38' }, 'test'),
      matrix: declaredValue({ valueSemantics: 'de_stats' }, 'test'),
      samples: observedValue({ sampleIds: ['S1', 'S2', 'S3'] }, 'samplesheet')
    })

    const singleDonorPath = join(projectRoot, 'results', 'single_donor.tsv')
    writeFileSync(singleDonorPath, 'gene\tpadj\nG1\t0.01\n')
    writeScientificContextSidecar(singleDonorPath, {
      producer: { kind: 'notebook', id: 'nb1' },
      location: 'local',
      path: singleDonorPath,
      hashLocalBytes: true,
      reference: declaredValue({ assembly: 'GRCh38' }, 'test'),
      matrix: declaredValue({ valueSemantics: 'de_stats' }, 'test'),
      samples: observedValue(
        {
          sampleIds: ['D1_a', 'D1_b'],
          donorBySample: { D1_a: 'D1', D1_b: 'D1' }
        },
        'samplesheet'
      )
    })

    const spec: PlanSpec = {
      version: 1,
      researchQuestion: 'Donor effect check',
      goal: 'Assess donor-level DE',
      hypotheses: [
        { id: 'h1', statement: 'Donor-level shift', selected: true, statisticalUnit: 'donor' },
        { id: 'h2', statement: 'Unassigned unit hypothesis', selected: true }
      ],
      steps: [
        {
          id: 's1',
          title: 'Analyze cohort',
          instructions: 'Run DE',
          acceptance: 'DE outputs',
          dependsOn: [],
          access: 'write',
          writes: ['results/unmapped.tsv', 'results/single_donor.tsv'],
          hypothesisIds: ['h1', 'h2']
        }
      ]
    }

    const state = makeCompletedSingleStepRun(spec, 's1', {
      subquestion: 'Cohort DE',
      answer: 'G1 significant.',
      interpretation: 'Check donor nesting.',
      rationale: 'Done.',
      evidence: ['results/unmapped.tsv', 'results/single_donor.tsv'],
      hypothesisVerdicts: [
        { hypothesisId: 'h1', verdict: 'supported' },
        { hypothesisId: 'h2', verdict: 'supported' }
      ]
    })

    const packet = await compileScientificAuditPacket({ state, projectRoot })
    assert.equal(packet.riskLevel, 'attention')
    assert.ok(
      packet.findings.some(
        (f) =>
          f.severity === 'minor' && f.category === 'pseudoreplication' && f.title.includes('h2')
      )
    )
    assert.ok(
      packet.findings.some(
        (f) =>
          f.severity === 'major' &&
          f.category === 'pseudoreplication' &&
          f.evidencePath === 'results/unmapped.tsv'
      )
    )
    assert.ok(
      packet.findings.some(
        (f) =>
          f.severity === 'major' &&
          f.category === 'pseudoreplication' &&
          f.evidencePath === 'results/single_donor.tsv'
      )
    )
  })
})

test('L1 audit checks notebook hygiene: unexecuted cells, out-of-order counts, and cell errors', async () => {
  await withTempDir(async (projectRoot) => {
    mkdirSync(join(projectRoot, 'notebooks'), { recursive: true })
    const nbPath = join(projectRoot, 'notebooks', 'analysis.ipynb')
    writeFileSync(
      nbPath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { name: 'python3' } },
        cells: [
          { cell_type: 'code', execution_count: 5, source: ['x = 1\n'], outputs: [] },
          {
            cell_type: 'code',
            execution_count: 2,
            source: ['y = x / 0\n'],
            outputs: [
              { output_type: 'error', ename: 'ZeroDivisionError', evalue: 'division by zero' }
            ]
          },
          { cell_type: 'code', execution_count: null, source: ['print(y)\n'], outputs: [] },
          { cell_type: 'markdown', source: ['# Notes'] }
        ]
      })
    )

    const spec: PlanSpec = {
      version: 1,
      researchQuestion: 'Notebook check',
      goal: 'Run exploratory notebook',
      hypotheses: [
        { id: 'h1', statement: 'Signal exists', selected: true, statisticalUnit: 'sample' }
      ],
      steps: [
        {
          id: 's1',
          title: 'Execute notebook',
          instructions: 'Run analysis.ipynb',
          acceptance: 'Saved notebook',
          dependsOn: [],
          access: 'write',
          writes: ['notebooks/analysis.ipynb'],
          hypothesisIds: ['h1']
        }
      ]
    }

    const state = makeCompletedSingleStepRun(spec, 's1', {
      subquestion: 'Notebook output',
      answer: 'Notebook completed.',
      interpretation: 'Check hygiene.',
      rationale: 'Done.',
      evidence: ['notebooks/analysis.ipynb'],
      hypothesisVerdicts: [{ hypothesisId: 'h1', verdict: 'supported' }]
    })

    const packet = await compileScientificAuditPacket({ state, projectRoot })
    assert.equal(packet.riskLevel, 'attention')
    const nbFindings = packet.findings.filter((f) => f.category === 'notebook_hygiene')
    assert.equal(nbFindings.length, 3)
    assert.ok(nbFindings.some((f) => f.severity === 'minor' && /unexecuted/i.test(f.title)))
    assert.ok(nbFindings.some((f) => f.severity === 'major' && /out-of-order/i.test(f.title)))
    assert.ok(nbFindings.some((f) => f.severity === 'major' && /error/i.test(f.title)))
  })
})

test('L1 audit flags post-hoc replans, untested selected hypotheses, and unverified literature', async () => {
  await withTempDir(async (projectRoot) => {
    mkdirSync(join(projectRoot, 'results'), { recursive: true })
    writeFileSync(join(projectRoot, 'results', 'out.tsv'), 'metric\tval\na\t1\n')

    const spec: PlanSpec = {
      version: 1,
      researchQuestion: 'Compare competing hypotheses',
      goal: 'Test H1 and H2',
      literatureReview: {
        needed: true,
        rationale: 'Prior markers',
        references: ['PMID:123456']
      },
      hypotheses: [
        { id: 'h1', statement: 'Primary hypothesis', selected: true, statisticalUnit: 'donor' },
        { id: 'h2', statement: 'Alternative hypothesis', selected: true, statisticalUnit: 'donor' }
      ],
      steps: [
        {
          id: 's1',
          title: 'Test H1 only',
          instructions: 'Run test',
          acceptance: 'Output written',
          dependsOn: [],
          access: 'write',
          writes: ['results/out.tsv'],
          hypothesisIds: ['h1']
        }
      ]
    }

    const state = makeCompletedSingleStepRun(
      spec,
      's1',
      {
        subquestion: 'Test H1',
        answer: 'H1 supported.',
        interpretation: 'H2 still untested.',
        rationale: 'Done.',
        evidence: ['results/out.tsv'],
        hypothesisVerdicts: [{ hypothesisId: 'h1', verdict: 'supported' }]
      },
      2
    )

    const packet = await compileScientificAuditPacket({ state, projectRoot })
    assert.equal(packet.riskLevel, 'attention')
    assert.equal(packet.provenance.postHocReplanCount, 2)
    assert.ok(
      packet.findings.some(
        (f) =>
          f.severity === 'major' && f.category === 'untested_hypothesis' && f.title.includes('h2')
      )
    )
    assert.ok(
      packet.findings.some(
        (f) => f.severity === 'minor' && f.category === 'overclaim' && /replan/i.test(f.title)
      )
    )
    assert.ok(
      packet.findings.some(
        (f) =>
          f.severity === 'minor' && f.category === 'provenance_gap' && /literature/i.test(f.title)
      )
    )
  })
})

test('L1 audit detects direct and propagated stale artifacts via fingerprints', async () => {
  await withTempDir(async (projectRoot) => {
    mkdirSync(join(projectRoot, 'data'), { recursive: true })
    mkdirSync(join(projectRoot, 'results'), { recursive: true })
    const rawCounts = join(projectRoot, 'data', 'counts.tsv')
    writeFileSync(rawCounts, 'gene\tS1\tS2\nG1\t10\t20\n')
    writeFileSync(join(projectRoot, 'results', 'de.tsv'), 'gene\tlfc\nG1\t1.0\n')

    const spec: PlanSpec = {
      version: 1,
      researchQuestion: 'Staleness propagation test',
      goal: 'DE then pathway summary',
      hypotheses: [{ id: 'h1', statement: 'G1 up', selected: true, statisticalUnit: 'sample' }],
      steps: [
        {
          id: 's1',
          title: 'Compute DE',
          instructions: 'Run DE',
          acceptance: 'de.tsv exists',
          dependsOn: [],
          access: 'write',
          inputContracts: [{ path: 'data/counts.tsv' }],
          writes: ['results/de.tsv'],
          hypothesisIds: ['h1']
        },
        {
          id: 's2',
          title: 'Summarize DE',
          instructions: 'Summarize',
          acceptance: 'Summary complete',
          dependsOn: ['s1'],
          access: 'read',
          hypothesisIds: ['h1']
        }
      ]
    }

    const fp1 = captureStepEvidenceFingerprint(spec.steps[0], projectRoot)
    const fp2 = captureStepEvidenceFingerprint(spec.steps[1], projectRoot)

    // Replace upstream input in place after s1 and s2 completed.
    writeFileSync(rawCounts, 'gene\tS1\tS2\nG1\t999\t20\n')

    let state = createPlanRunState({
      id: 'prun_stale',
      sessionId: 'sess_stale',
      spec,
      now: '2026-12-01T00:00:00Z'
    })
    for (const stepId of ['s1', 's2']) {
      state = reducePlanRun(state, {
        type: 'step_launched',
        stepId,
        agentRunId: `arun_${stepId}`,
        at: '2026-12-01T00:00:01Z'
      })
      const report = scientificReport(spec.researchQuestion!, 'completed', {
        research: {
          subquestion: `Run ${stepId}`,
          answer: 'Done.',
          interpretation: 'Supported.',
          rationale: 'Complete.',
          evidence: ['results/de.tsv'],
          hypothesisVerdicts: [{ hypothesisId: 'h1', verdict: 'supported' }]
        }
      })
      state = reducePlanRun(state, {
        type: 'step_succeeded',
        stepId,
        report: { status: 'completed', text: report.text, missingInputs: [] },
        at: '2026-12-01T00:00:10Z'
      })
    }

    const packet = await compileScientificAuditPacket({
      state,
      projectRoot,
      fingerprints: { s1: fp1, s2: fp2 }
    })
    assert.equal(packet.riskLevel, 'attention')
    const staleFindings = packet.findings.filter((f) => f.category === 'stale_artifact')
    assert.equal(staleFindings.length, 2)
    assert.ok(staleFindings.some((f) => f.stepId === 's1' && f.severity === 'major'))
    assert.ok(
      staleFindings.some(
        (f) => f.stepId === 's2' && f.severity === 'major' && f.detail.includes('propagated')
      )
    )
  })
})

test('clean research run produces riskLevel clean with zero findings', async () => {
  await withTempDir(async (projectRoot) => {
    mkdirSync(join(projectRoot, 'results'), { recursive: true })
    mkdirSync(join(projectRoot, 'notebooks'), { recursive: true })
    const dePath = join(projectRoot, 'results', 'de.tsv')
    writeFileSync(dePath, 'gene_id\tlog2FoldChange\tpadj\nISG15\t2.4\t0.0001\n')
    writeScientificContextSidecar(dePath, {
      producer: { kind: 'notebook', id: 'nb_clean' },
      location: 'local',
      path: dePath,
      hashLocalBytes: true,
      reference: declaredValue({ assembly: 'GRCh38' }, 'test'),
      matrix: declaredValue({ valueSemantics: 'de_stats' }, 'test'),
      samples: observedValue(
        {
          sampleIds: ['D1_c', 'D1_t', 'D2_c', 'D2_t'],
          donorBySample: { D1_c: 'D1', D1_t: 'D1', D2_c: 'D2', D2_t: 'D2' }
        },
        'samplesheet'
      )
    })

    const nbPath = join(projectRoot, 'notebooks', 'clean.ipynb')
    writeFileSync(
      nbPath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { name: 'python3' } },
        cells: [
          { cell_type: 'code', execution_count: 1, source: ['a = 1\n'], outputs: [] },
          { cell_type: 'code', execution_count: 2, source: ['b = a + 1\n'], outputs: [] }
        ]
      })
    )

    const spec: PlanSpec = {
      version: 1,
      researchQuestion: 'Clean donor-paired ISG15 check',
      goal: 'Verify ISG15 response cleanly',
      literatureReview: {
        needed: true,
        rationale: 'Prior ISG signature',
        references: ['DOI:10.1038/s41592-024-02100-0'],
        verificationStatus: 'verified'
      },
      hypotheses: [
        {
          id: 'h1',
          statement: 'ISG15 increases across donors',
          selected: true,
          statisticalUnit: 'donor'
        }
      ],
      steps: [
        {
          id: 's1',
          title: 'Donor-paired DE',
          instructions: 'Run DE and clean notebook',
          acceptance: 'Outputs verified',
          dependsOn: [],
          access: 'write',
          writes: ['results/de.tsv', 'notebooks/clean.ipynb'],
          hypothesisIds: ['h1']
        }
      ]
    }

    const state = makeCompletedSingleStepRun(spec, 's1', {
      subquestion: 'Donor-paired ISG15 log2FC',
      answer: 'ISG15 log2FC is 2.4 across 2 paired donors.',
      interpretation: 'Supports H1.',
      rationale: 'Done.',
      evidence: ['results/de.tsv', 'notebooks/clean.ipynb'],
      hypothesisVerdicts: [{ hypothesisId: 'h1', verdict: 'supported' }],
      keyMetrics: [
        {
          name: 'ISG15_log2FC',
          value: 2.4,
          sourcePath: 'results/de.tsv',
          column: 'log2FoldChange'
        }
      ]
    })

    const packet = await compileScientificAuditPacket({ state, projectRoot })
    assert.equal(packet.riskLevel, 'clean')
    assert.deepEqual(packet.findings, [])
    assert.deepEqual(packet.summary, {
      riskLevel: 'clean',
      criticalCount: 0,
      warningCount: 0,
      topWarnings: []
    })
    assert.equal(packet.provenance.hypothesisCount, 1)
    assert.equal(packet.provenance.artifactCount, 2)
    assert.equal(packet.provenance.notebookCount, 1)
    assert.equal(packet.provenance.keyMetricCount, 1)
  })
})

test('computeSyncPlanRunAuditSummary returns undefined for non-research or running plans and attaches to completed research snapshots', () => {
  const nonResearchSpec: PlanSpec = {
    version: 1,
    goal: 'Refactor utility module',
    steps: [
      {
        id: 's1',
        title: 'Edit utils',
        instructions: 'Update file',
        acceptance: 'Tests pass',
        dependsOn: [],
        access: 'write'
      }
    ]
  }
  let nonResearch = createPlanRunState({
    id: 'prun_nr',
    sessionId: 'sess_nr',
    spec: nonResearchSpec,
    now: '2026-12-01T00:00:00Z'
  })
  nonResearch = reducePlanRun(nonResearch, {
    type: 'step_launched',
    stepId: 's1',
    agentRunId: 'arun_nr',
    at: '2026-12-01T00:00:01Z'
  })
  nonResearch = reducePlanRun(nonResearch, {
    type: 'step_succeeded',
    stepId: 's1',
    report: { status: 'completed', text: 'Done.', missingInputs: [] },
    at: '2026-12-01T00:00:02Z'
  })
  assert.equal(computeSyncPlanRunAuditSummary(nonResearch), undefined)
  assert.equal(planRunTimelineSnapshot(nonResearch).auditSummary, undefined)

  const researchSpec: PlanSpec = {
    version: 1,
    researchQuestion: 'Does drug X induce pathway Y?',
    goal: 'Evaluate pathway Y',
    hypotheses: [
      { id: 'h1', statement: 'Pathway Y active', selected: true, statisticalUnit: 'donor' },
      { id: 'h2', statement: 'Alternative batch effect', selected: true }
    ],
    steps: [
      {
        id: 's1',
        title: 'Test H1',
        instructions: 'Analyze',
        acceptance: 'Report',
        dependsOn: [],
        access: 'read',
        hypothesisIds: ['h1']
      }
    ]
  }
  const running = createPlanRunState({
    id: 'prun_running',
    sessionId: 'sess_r',
    spec: researchSpec,
    now: '2026-12-01T00:00:00Z'
  })
  assert.equal(computeSyncPlanRunAuditSummary(running), undefined)

  const completed = makeCompletedSingleStepRun(
    researchSpec,
    's1',
    {
      subquestion: 'Pathway Y check',
      answer: 'Activated.',
      interpretation: 'Supports H1.',
      rationale: 'Done.',
      evidence: ['results/y.tsv'],
      hypothesisVerdicts: [{ hypothesisId: 'h1', verdict: 'supported' }]
    },
    1
  )
  const summary = computeSyncPlanRunAuditSummary(completed)
  assert.ok(summary)
  assert.equal(summary.riskLevel, 'attention')
  assert.equal(summary.criticalCount, 0)
  assert.ok(summary.warningCount >= 3)
  assert.ok(summary.topWarnings.length <= 3)
  for (const w of summary.topWarnings) assert.ok(w.length <= 160)

  const snap = planRunTimelineSnapshot(completed)
  assert.deepEqual(snap.auditSummary, summary)

  const wakePrompt = planRunContinuationPrompt([
    { type: 'plan_run_finished', runId: completed.id, state: completed }
  ])
  assert.match(wakePrompt, /ScientificAudit/)

  const nonResearchWake = planRunContinuationPrompt([
    { type: 'plan_run_finished', runId: nonResearch.id, state: nonResearch }
  ])
  assert.doesNotMatch(nonResearchWake, /ScientificAudit/)
})

test('summarizeScientificAuditFindings orders topWarnings by severity and caps at 3 items <= 160 chars', () => {
  const longTitle = 'A'.repeat(220)
  const summary = summarizeScientificAuditFindings([
    { id: '1', severity: 'note', category: 'overclaim', title: 'Note item', detail: 'n' },
    { id: '2', severity: 'minor', category: 'overclaim', title: 'Minor item', detail: 'm' },
    { id: '3', severity: 'critical', category: 'metric_mismatch', title: longTitle, detail: 'c' },
    { id: '4', severity: 'major', category: 'pseudoreplication', title: 'Major item', detail: 'j' },
    {
      id: '5',
      severity: 'minor',
      category: 'notebook_hygiene',
      title: 'Second minor',
      detail: 'm2'
    }
  ])
  assert.equal(summary.riskLevel, 'high')
  assert.equal(summary.criticalCount, 1)
  assert.equal(summary.warningCount, 3)
  assert.equal(summary.topWarnings.length, 3)
  assert.ok(summary.topWarnings[0].length <= 160)
  assert.equal(summary.topWarnings[1], 'Major item')
  assert.equal(summary.topWarnings[2], 'Minor item')
})

test('buildScientificAuditDelegationPrompt renders neutral EN and zh-CN audit prompts', () => {
  const en = buildScientificAuditDelegationPrompt({
    runId: 'prun_1',
    goal: 'Validate DE',
    researchQuestion: 'Are ISGs induced?',
    auditSummary: {
      riskLevel: 'high',
      criticalCount: 1,
      warningCount: 2,
      topWarnings: ['Metric mismatch in de.tsv']
    },
    packetBrief: '# L1 Scientific Audit Brief\n- details',
    language: 'en'
  })
  assert.match(en, /independent read-only scientific audit/i)
  assert.match(en, /Metric mismatch in de\.tsv/)

  const zh = buildScientificAuditDelegationPrompt({
    runId: 'prun_1',
    goal: '验证差异表达',
    researchQuestion: 'ISG 是否显著上调？',
    language: 'zh-CN'
  })
  assert.match(zh, /独立的只读科学审计/)
  assert.match(zh, /Critical \/ Major \/ Minor \/ Verified/)
})

test('bundled ScientificAudit specialist validates cleanly and is discovered in local and remote-local scopes with strictly read-only tools', () => {
  const validation = validateAgent(join(REPO_AGENTS_DIR, 'ScientificAudit.md'))
  assert.equal(
    validation.ok,
    true,
    validation.errors.map((e) => `${e.path}: ${e.message}`).join('\n')
  )
  assert.deepEqual(validation.errors, [])
  assert.deepEqual(validation.warnings, [])

  const forbidden = new Set(['bash', 'write', 'edit', 'eval', 'powershell', 'todo'])

  for (const scope of ['local', 'remote-local'] as const) {
    const { agents, diagnostics } = discoverPhiAgents({
      cwd: '/nonexistent/cwd',
      agentDir: '/nonexistent/agentdir',
      bundledDir: REPO_AGENTS_DIR,
      homeDir: '/nonexistent/home',
      pluginAgentDirs: [],
      scope
    })
    assert.deepEqual(diagnostics, [], `scope=${scope}`)
    const auditor = agents.find((a) => a.name === 'ScientificAudit')
    assert.ok(auditor, `ScientificAudit should be discovered in scope=${scope}`)
    assert.equal(auditor.source, 'phi')
    assert.deepEqual(auditor.tools, ['read', 'glob', 'grep', 'find', 'inspect_dataset'])
    for (const tool of auditor.tools) {
      assert.equal(forbidden.has(tool), false, `Forbidden tool ${tool} in scope=${scope}`)
    }
    assert.ok(auditor.delegation && auditor.delegation.length > 0)
    assert.match(auditor.systemPrompt, /<phi_agent_result>/)
    assert.match(auditor.systemPrompt, /Critical/)
    assert.match(auditor.systemPrompt, /Major/)
    assert.match(auditor.systemPrompt, /Minor/)
    assert.match(auditor.systemPrompt, /Verified/)
  }
})

test('completed contract-only plan with skipped mandatory audit remains independently unverified', async () => {
  const spec = ensureScientificAuditPlanStep({
    version: 1,
    goal: 'Check artifact context',
    steps: [
      {
        id: 'check',
        title: 'Check',
        instructions: 'Read artifact context',
        acceptance: 'Report context',
        access: 'read',
        capabilities: ['read', 'compute'],
        dependsOn: [],
        inputContracts: [{ path: 'input.tsv', requireDonorMapping: true }]
      }
    ]
  })
  let state = createPlanRunState({
    id: 'risk-run',
    sessionId: 'risk-session',
    spec,
    now: '2026-12-01T00:00:00.000Z'
  })
  state = reducePlanRun(state, {
    type: 'step_launched',
    stepId: 'check',
    agentRunId: 'r1',
    at: '2026-12-01T00:00:01.000Z'
  })
  state = reducePlanRun(state, {
    type: 'step_succeeded',
    stepId: 'check',
    report: { status: 'completed', text: 'Reported context.', missingInputs: [] },
    at: '2026-12-01T00:00:02.000Z'
  })
  state = reducePlanRun(state, {
    type: 'step_launched',
    stepId: SCIENTIFIC_AUDIT_STEP_ID_BASE,
    agentRunId: 'r2',
    at: '2026-12-01T00:00:03.000Z'
  })
  state = reducePlanRun(state, {
    type: 'step_failed',
    stepId: SCIENTIFIC_AUDIT_STEP_ID_BASE,
    report: { status: 'blocked', text: 'Audit unavailable.', missingInputs: [] },
    at: '2026-12-01T00:00:04.000Z'
  })
  state = reducePlanRun(state, {
    type: 'skip_step',
    stepId: SCIENTIFIC_AUDIT_STEP_ID_BASE,
    at: '2026-12-01T00:00:05.000Z'
  })
  assert.equal(state.status, 'completed')
  const summary = computeSyncPlanRunAuditSummary(state)
  assert.ok(summary)
  assert.notEqual(summary.riskLevel, 'clean')
  assert.ok(
    summary.topWarnings.some((warning) =>
      warning.includes('Required independent scientific audit was not completed')
    )
  )
  const packet = await compileScientificAuditPacket({ state })
  assert.ok(
    packet.findings.some(
      (finding) =>
        finding.severity === 'major' &&
        finding.title.includes('Required independent scientific audit was not completed')
    )
  )
  assert.deepEqual(planRunTimelineSnapshot(state).auditSummary, summary)
})
