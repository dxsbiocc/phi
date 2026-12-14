import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'

import {
  buildApprovedPreInstallBatch,
  computePreInstallFingerprint,
  discoverTaskCapabilities,
  verifyPreInstallExecutionBatch,
  type CatalogCapabilityEntry,
  type PreInstallItem
} from '../src/main/agent/engine/phi-extension'

test('P6 §3.6 & §5.1: subset dependency closure, required-item block, dynamic-dep fallback, drift invalidation, and partial-failure resume reuse', () => {
  const pkgDep: PreInstallItem = {
    packageId: 'pkg-core-dep',
    version: '1.0.0',
    source: 'phi-official',
    trustLevel: 'official',
    targetHost: 'local',
    scope: 'project',
    envLockDigest: 'lock-aaa',
    requiredByPlan: true
  }
  const pkgMain: PreInstallItem = {
    packageId: 'pkg-table-audit',
    version: '2.1.0',
    source: 'phi-official',
    trustLevel: 'official',
    targetHost: 'local',
    scope: 'project',
    envLockDigest: 'lock-aaa',
    dependsOn: ['pkg-core-dep'],
    requiredByPlan: true
  }
  const pkgOptional: PreInstallItem = {
    packageId: 'pkg-optional-viz',
    version: '0.5.0',
    source: 'phi-official',
    trustLevel: 'verified',
    targetHost: 'local',
    scope: 'project',
    envLockDigest: 'lock-aaa',
    requiredByPlan: false
  }
  const pkgDynamic: PreInstallItem = {
    packageId: 'pkg-dynamic-plugin',
    version: '1.2.0',
    source: 'community',
    trustLevel: 'community',
    targetHost: 'local',
    scope: 'project',
    envLockDigest: 'lock-aaa',
    dynamicDependencies: true
  }

  // 1. User selects pkg-table-audit + pkg-dynamic-plugin (deselects optional);
  // dependency closure pulls in pkg-core-dep; dynamic item falls back to single approval.
  const batch = buildApprovedPreInstallBatch({
    planRevision: 3,
    allItems: [pkgDep, pkgMain, pkgOptional, pkgDynamic],
    selectedPackageIds: ['pkg-table-audit', 'pkg-dynamic-plugin']
  })
  assert.equal(batch.blockedRequiredIds.length, 0)
  assert.deepEqual(batch.singleApprovalFallbackIds, ['pkg-dynamic-plugin'])
  assert.equal(batch.approvedItemKeys.length, 2) // pkg-table-audit + pkg-core-dep

  // 2. User rejects required item -> blockedRequiredIds preserves block state
  const rejectedBatch = buildApprovedPreInstallBatch({
    planRevision: 3,
    allItems: [pkgDep, pkgMain, pkgOptional],
    selectedPackageIds: ['pkg-optional-viz']
  })
  assert.deepEqual([...rejectedBatch.blockedRequiredIds].sort(), [
    'pkg-core-dep',
    'pkg-table-audit'
  ])

  // 3. Partial failure resume: pkg-core-dep already completed, pkg-table-audit pending -> reuses pkg-core-dep
  const depFp = computePreInstallFingerprint(3, pkgDep)
  const resumePlan = verifyPreInstallExecutionBatch({
    batch,
    currentPlanRevision: 3,
    liveItems: [pkgDep, pkgMain],
    progress: {
      completedFingerprints: new Set([depFp]),
      failedItems: { 'pkg-table-audit': 'network timeout' }
    }
  })
  assert.deepEqual(
    resumePlan.reusedCompleted.map((i) => i.packageId),
    ['pkg-core-dep']
  )
  assert.deepEqual(
    resumePlan.toInstall.map((i) => i.packageId),
    ['pkg-table-audit']
  )
  assert.equal(resumePlan.invalidatedDrift.length, 0)

  // 4. Env lock digest or version or planRevision drift invalidates pre-authorization!
  const driftedMain: PreInstallItem = { ...pkgMain, envLockDigest: 'lock-DRIFTED' }
  const driftPlan = verifyPreInstallExecutionBatch({
    batch,
    currentPlanRevision: 3,
    liveItems: [pkgDep, driftedMain],
    progress: { completedFingerprints: new Set([depFp]), failedItems: {} }
  })
  assert.equal(driftPlan.reusedCompleted.length, 1)
  assert.equal(driftPlan.toInstall.length, 0)
  assert.equal(driftPlan.invalidatedDrift.length, 1)
  assert.equal(driftPlan.invalidatedDrift[0]?.item.packageId, 'pkg-table-audit')
})

test('P6 §5.2 performance: hot-cache task discovery p95 < 2 ms on 81-wrapper catalog', () => {
  const catalog: CatalogCapabilityEntry[] = []
  for (let i = 1; i < 81; i += 1) {
    catalog.push({
      ref: {
        kind: 'wrapper',
        source: 'local_custom',
        id: `local/modules/aa-filler-${String(i).padStart(3, '0')}`
      },
      title: `Filler ${i}`,
      summary: `Unrelated calibration utility ${i}`,
      generation: 'gen-perf',
      executionLocality: 'worker_local',
      inputs: ['fits'],
      installed: true
    })
  }
  catalog.push({
    ref: { kind: 'wrapper', source: 'project', id: 'local/modules/zz-table-audit' },
    title: 'Table Audit',
    summary: '检测重复行并统计缺失值',
    generation: 'gen-perf',
    executionLocality: 'worker_local',
    inputs: ['csv', 'tsv'],
    installed: true
  })

  const ctx = {
    projectId: 'proj-perf',
    taskGoal: '表格里有多少空值和重复记录？',
    role: 'PlanStep' as const,
    mode: 'plan_execute' as const,
    executionHost: 'local' as const,
    platform: 'darwin' as const,
    catalogGeneration: 'gen-perf',
    permissionVersion: 1,
    envFingerprint: 'py:base;r:base'
  }

  // Warmup
  for (let i = 0; i < 10; i += 1) {
    discoverTaskCapabilities({ catalog, context: ctx, mode: 'inject' })
  }

  const samples: number[] = []
  for (let i = 0; i < 100; i += 1) {
    const t0 = performance.now()
    const res = discoverTaskCapabilities({ catalog, context: ctx, mode: 'inject' })
    const dt = performance.now() - t0
    samples.push(dt)
    assert.equal(res.delivered[0]?.capability.id, 'local/modules/zz-table-audit')
  }
  samples.sort((a, b) => a - b)
  const p95 = samples[Math.floor(samples.length * 0.95)]!
  assert.ok(p95 < 2.0, `expected hot-cache discovery p95 < 2 ms, got ${p95.toFixed(3)} ms`)
})

test('regression: pre-install fingerprint detects trustLevel downgrade and rejects dynamicDependencies at verify time', () => {
  const item: PreInstallItem = {
    packageId: 'pkg-a',
    version: '1.0.0',
    source: 'official_package',
    trustLevel: 'official',
    targetHost: 'local',
    scope: 'project',
    envLockDigest: 'lock-1'
  }
  const batch = buildApprovedPreInstallBatch({
    planRevision: 1,
    allItems: [item],
    selectedPackageIds: ['pkg-a']
  })
  const downgraded = verifyPreInstallExecutionBatch({
    batch,
    currentPlanRevision: 1,
    liveItems: [{ ...item, trustLevel: 'community' }]
  })
  assert.equal(downgraded.toInstall.length, 0)
  assert.equal(downgraded.invalidatedDrift.length, 1)

  const dynamicAtVerify = verifyPreInstallExecutionBatch({
    batch,
    currentPlanRevision: 1,
    liveItems: [{ ...item, dynamicDependencies: true }]
  })
  assert.equal(dynamicAtVerify.toInstall.length, 0)
  assert.equal(dynamicAtVerify.invalidatedDrift.length, 1)
  assert.match(dynamicAtVerify.invalidatedDrift[0]!.reason, /dynamic dependencies/i)
})
