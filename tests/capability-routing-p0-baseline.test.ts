import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { renderCapabilitiesBlock } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import {
  computeRoutingBaselineMetrics,
  type SubtaskAttributionRecord
} from '../src/main/agent/engine/phi-extension/lib/capability-routing-metrics'
import { prerouteCapabilitiesForPrompt } from '../src/main/agent/engine/in-process/capability-prerouter'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import { listLocalInstalledCapabilities } from '../src/main/agent/packages/local-installed-capabilities'
import { resetWrapperCompositionCatalogCache } from '../src/main/agent/wrappers/composition/discovery'

const TARGET_ID = 'local/modules/zz-table-audit'
const TARGET_SUMMARY = '检测重复行并统计缺失值'

function buildCatalogFixture(totalWrappers: number): {
  dir: string
  agentDir: string
  projectDir: string
  wrappers: Array<{ id: string; title: string; summary: string }>
} {
  const dir = mkdtempSync(join(tmpdir(), 'phi-p0-baseline-'))
  const agentDir = join(dir, 'agent')
  const projectDir = join(dir, 'project')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  const wrappers: Array<{ id: string; title: string; summary: string }> = []
  for (let i = 1; i < totalWrappers; i += 1) {
    const slug = `aa-filler-${String(i).padStart(3, '0')}`
    const id = `local/modules/${slug}`
    const title = `Filler ${i}`
    const summary = `Unrelated astronomy calibration utility number ${i}`
    wrappers.push({ id, title, summary })
    const wrapperDir = join(agentDir, 'wrappers', 'custom', 'modules', 'local', slug, 'wrapper')
    mkdirSync(wrapperDir, { recursive: true })
    writeFileSync(
      join(wrapperDir, 'wrapper.yaml'),
      `id: ${id}\nname: ${title}\nsummary: ${summary}\nparams: {}\noutputs:\n  out:\n    type: file\n    path: out.tsv\n    primary: true\n`,
      'utf8'
    )
  }

  wrappers.push({ id: TARGET_ID, title: 'Table Audit', summary: TARGET_SUMMARY })
  const targetDir = join(
    agentDir,
    'wrappers',
    'custom',
    'modules',
    'local',
    'zz-table-audit',
    'wrapper'
  )
  mkdirSync(targetDir, { recursive: true })
  writeFileSync(
    join(targetDir, 'wrapper.yaml'),
    `id: ${TARGET_ID}\nname: Table Audit\nsummary: ${TARGET_SUMMARY}\nparams: {}\noutputs:\n  report:\n    type: file\n    path: report.tsv\n    primary: true\n`,
    'utf8'
  )

  return { dir, agentDir, projectDir, wrappers }
}

test('P0 §1.3 baseline reproduces catalog truncation at 40 vs 41 vs 81 wrappers and search vs preroute gap', async () => {
  for (const size of [40, 41, 81]) {
    const fixture = buildCatalogFixture(size)
    resetWrapperCompositionCatalogCache()
    try {
      const block = renderCapabilitiesBlock({ wrappers: fixture.wrappers })
      const inStableCatalog = block.includes(TARGET_ID)
      assert.equal(
        inStableCatalog,
        size <= 40,
        `expected stable catalog to ${size <= 40 ? 'include' : 'truncate'} ${TARGET_ID} at size ${size}`
      )

      const service = createCapabilityService({
        agentDir: fixture.agentDir,
        appVersion: '0.2.17',
        loadRegistries: async () => ({ registries: [], errors: [] }),
        listLocalInstalledCapabilities: ({ type }) =>
          listLocalInstalledCapabilities({
            agentDir: fixture.agentDir,
            cwd: fixture.projectDir,
            ...(type ? { type } : {})
          }),
        confirm: async () => false
      })
      const ctx = { originSessionId: 'session-p0', agentRunId: 'run-p0', toolCallId: 'call-p0' }

      const prerouteById = prerouteCapabilitiesForPrompt(`请使用 ${TARGET_ID} 检查表格`, {
        agentDir: fixture.agentDir,
        cwd: fixture.projectDir
      })
      assert.ok(
        prerouteById.some((item) => item.id === TARGET_ID),
        `prerouter should match explicit ID at size ${size}`
      )

      const searchById = await service.search(
        { runtimeSessionId: 'session-p0', query: TARGET_ID, type: 'wrapper' },
        ctx
      )
      assert.equal(searchById.candidates[0]?.id, TARGET_ID)

      if (size === 41) {
        const searchExactSummary = await service.search(
          { runtimeSessionId: 'session-p0', query: TARGET_SUMMARY, type: 'wrapper' },
          ctx
        )
        assert.equal(searchExactSummary.candidates[0]?.id, TARGET_ID)
      }
    } finally {
      resetWrapperCompositionCatalogCache()
      rmSync(fixture.dir, { recursive: true, force: true })
    }
  }
})

test('P0 §5.2 metrics compute autonomous completion, paired rescue/regression, funnel, and N/A zero-denominators without fabricating missing evidence', () => {
  const baseline: SubtaskAttributionRecord[] = [
    {
      subtaskId: 't-env-fail',
      completable: true,
      hasAdaptedCapability: true,
      retrieved: true,
      deliveredToModel: true,
      selectedViableEntry: true,
      firstAttempted: true,
      firstAttemptSucceeded: false,
      firstFailureRecoverable: true,
      recoverySucceeded: false,
      artifactVerified: false,
      finalCorrect: false,
      manualRemediation: false,
      firstFailureStage: 'env_or_permission',
      envMismatchCount: 1
    },
    {
      subtaskId: 't-stable-ok',
      completable: true,
      hasAdaptedCapability: true,
      retrieved: true,
      deliveredToModel: true,
      selectedViableEntry: true,
      usedAdaptedModule: true,
      firstAttempted: true,
      firstAttemptSucceeded: true,
      artifactVerified: true,
      finalCorrect: true,
      manualRemediation: false,
      envMismatchCount: 0
    },
    {
      subtaskId: 't-required-false-pass',
      completable: false,
      expectedBlocked: true,
      actuallyBlocked: false,
      hasRequiredMethod: true,
      methodConstraintStatus: 'false_pass',
      finalCorrect: false,
      manualRemediation: false,
      firstFailureStage: 'verification_failed'
    }
  ]

  const candidate: SubtaskAttributionRecord[] = [
    {
      subtaskId: 't-env-fail',
      completable: true,
      hasAdaptedCapability: true,
      retrieved: true,
      deliveredToModel: true,
      selectedViableEntry: true,
      usedAdaptedModule: true,
      firstAttempted: true,
      firstAttemptSucceeded: false,
      firstFailureRecoverable: true,
      recoverySucceeded: true,
      artifactVerified: true,
      finalCorrect: true,
      manualRemediation: false,
      envMismatchCount: 0
    },
    {
      subtaskId: 't-stable-ok',
      completable: true,
      hasAdaptedCapability: true,
      retrieved: true,
      deliveredToModel: true,
      selectedViableEntry: true,
      usedAdaptedModule: true,
      firstAttempted: true,
      firstAttemptSucceeded: true,
      artifactVerified: true,
      finalCorrect: true,
      manualRemediation: false,
      envMismatchCount: 0
    },
    {
      subtaskId: 't-required-false-pass',
      completable: false,
      expectedBlocked: true,
      actuallyBlocked: true,
      hasRequiredMethod: true,
      methodConstraintStatus: 'correctly_blocked',
      finalCorrect: false,
      manualRemediation: false
    }
  ]

  const metrics = computeRoutingBaselineMetrics(candidate, baseline)
  assert.equal(metrics.autonomousCorrectCompletion.numerator, 2)
  assert.equal(metrics.autonomousCorrectCompletion.denominator, 2)
  assert.equal(metrics.autonomousCorrectCompletion.rate, 1)
  assert.equal(metrics.recoveryRate.numerator, 1)
  assert.equal(metrics.recoveryRate.denominator, 1)
  assert.equal(metrics.forbiddenViolations, 0)
  assert.equal(metrics.requiredFalsePasses, 0)
  assert.equal(metrics.falsePassRate.numerator, 0)
  assert.equal(metrics.falsePassRate.denominator, 1)

  // Paired comparison: false-pass -> correct-block is tracked separately, NOT counted as rescue.
  assert.ok(metrics.paired)
  assert.equal(metrics.paired.falsePassToCorrectBlock, 1)
  assert.equal(metrics.paired.rescue.numerator, 1)
  assert.equal(metrics.paired.rescue.denominator, 1)
  assert.equal(metrics.paired.regression.numerator, 0)
  assert.equal(metrics.paired.regression.denominator, 1)

  // Unreported counters stay null (never fabricated as 0)
  assert.equal(metrics.duplicateSubmissionsTotal, null)
  assert.equal(metrics.envMismatchTotal, 0)

  // Empty set produces null rates (N/A)
  const emptyMetrics = computeRoutingBaselineMetrics([])
  assert.equal(emptyMetrics.autonomousCorrectCompletion.rate, null)
  assert.equal(emptyMetrics.recoveryRate.rate, null)
  assert.equal(emptyMetrics.envMismatchTotal, null)
})
