import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ExecutionEvidenceStore,
  SubtaskRecoveryBudget,
  planExecutionReconciliation,
  planPartialRedo,
  verifyExecutionEvidence,
  type ExecutionInputRef
} from '../src/main/agent/engine/phi-extension'

const INPUT_A: ExecutionInputRef = {
  host: 'local',
  canonicalPath: '/proj/data/a.tsv',
  contentDigest: 'sha256-input-a-111'
}

const INPUT_WRONG: ExecutionInputRef = {
  host: 'local',
  canonicalPath: '/proj/data/wrong.tsv',
  contentDigest: 'sha256-wrong-999'
}

test('P3 §5.1: async submit stays L1, wait/status cannot claim artifacts, disconnect reconciles without resubmitting, and out-of-order/duplicate receipts are idempotent', () => {
  const store = new ExecutionEvidenceStore()

  // 1. Async wrapper_run submit
  store.ingestReceipt({
    eventId: 'ev-submit-1',
    executionId: 'exec-1',
    seq: 1,
    kind: 'submit',
    timestamp: '2026-12-13T00:00:00Z',
    wrapperRunId: 'wrun-100',
    requestId: 'req-100',
    capability: { kind: 'wrapper', source: 'project', id: 'local/modules/zz-table-audit' },
    status: 'submitted_only',
    actualInputs: [INPUT_A],
    effectiveParamsDigest: 'params-digest-1'
  })

  // Polling receipt attempting to attach artifacts must NOT acquire ownership
  store.ingestReceipt({
    eventId: 'ev-wait-1',
    executionId: 'exec-1',
    seq: 2,
    kind: 'wait',
    timestamp: '2026-12-13T00:00:05Z',
    status: 'running',
    artifacts: [
      {
        artifactId: 'art-bogus',
        producedByExecutionId: 'exec-1',
        host: 'local',
        path: '/proj/out/report.tsv',
        contentDigest: 'sha-bogus',
        role: 'primary'
      }
    ]
  })

  const midCheck = verifyExecutionEvidence({
    record: store.getExecution('exec-1'),
    expectedInputs: [INPUT_A],
    expectedParamsDigest: 'params-digest-1',
    requiresArtifacts: true
  })
  assert.equal(midCheck.level, 'L1')
  assert.equal(midCheck.ok, false)
  assert.equal(store.getExecution('exec-1')?.artifacts.length, 0)

  // Desktop disconnects while running -> reconcile by wrapperRunId, NEVER resubmit
  const recon = planExecutionReconciliation(store.getExecution('exec-1')!)
  assert.equal(recon.action, 'reconcile_by_wrapper_run')
  assert.equal(recon.targetId, 'wrun-100')
  assert.equal(recon.allowResubmit, false)

  // 2. Terminal receipt arrives with primary artifact
  const term1 = store.ingestReceipt({
    eventId: 'ev-term-1',
    executionId: 'exec-1',
    seq: 3,
    kind: 'terminal',
    timestamp: '2026-12-13T00:00:20Z',
    status: 'succeeded',
    artifacts: [
      {
        artifactId: 'art-a',
        producedByExecutionId: 'exec-1',
        host: 'local',
        path: '/proj/out/report-a.tsv',
        contentDigest: 'sha-art-a',
        role: 'primary',
        verified: true
      }
    ]
  })
  assert.equal(term1.applied, true)

  // Duplicate replay is idempotent; late out-of-order submit does not regress terminal status
  const dup = store.ingestReceipt({
    eventId: 'ev-term-1',
    executionId: 'exec-1',
    seq: 3,
    kind: 'terminal',
    timestamp: '2026-12-13T00:00:20Z',
    status: 'succeeded'
  })
  assert.equal(dup.applied, false)
  store.ingestReceipt({
    eventId: 'ev-late-submit',
    executionId: 'exec-1',
    seq: 0,
    kind: 'submit',
    timestamp: '2026-12-13T00:00:00Z',
    status: 'submitted_only'
  })
  assert.equal(store.getExecution('exec-1')?.status, 'succeeded')

  const afterRecon = planExecutionReconciliation(store.getExecution('exec-1')!)
  assert.equal(afterRecon.action, 'verify_from_persisted')

  const finalCheck = verifyExecutionEvidence({
    record: store.getExecution('exec-1'),
    expectedInputs: [INPUT_A],
    expectedParamsDigest: 'params-digest-1',
    requiresArtifacts: true,
    currentArtifactDigests: { 'art-a': 'sha-art-a' }
  })
  assert.equal(finalCheck.level, 'L3')
  assert.equal(finalCheck.ok, true)
})

test('P3 §5.1: input/param mismatch rejected, overwrite detected, clean A->B derivation accepted, and uncited MCP result rejected', () => {
  const store = new ExecutionEvidenceStore()

  // Wrong input even though output verified -> rejected as methodFailed
  store.ingestReceipt({
    eventId: 'ev-w1',
    executionId: 'exec-wrong-input',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:01:00Z',
    status: 'succeeded',
    actualInputs: [INPUT_WRONG],
    effectiveParamsDigest: 'params-1',
    artifacts: [
      {
        artifactId: 'art-w1',
        producedByExecutionId: 'exec-wrong-input',
        host: 'local',
        path: '/proj/out/w1.tsv',
        contentDigest: 'sha-w1',
        role: 'primary',
        verified: true
      }
    ]
  })
  const wrongRes = verifyExecutionEvidence({
    record: store.getExecution('exec-wrong-input'),
    expectedInputs: [INPUT_A],
    expectedParamsDigest: 'params-1',
    requiresArtifacts: true
  })
  assert.equal(wrongRes.ok, false)
  assert.equal(wrongRes.methodFailed, true)

  // Primary A + derived B chain
  store.ingestReceipt({
    eventId: 'ev-a',
    executionId: 'exec-a',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:01:00Z',
    status: 'succeeded',
    actualInputs: [INPUT_A],
    effectiveParamsDigest: 'params-a',
    artifacts: [
      {
        artifactId: 'primary-A',
        producedByExecutionId: 'exec-a',
        host: 'local',
        path: '/proj/out/A.tsv',
        contentDigest: 'sha-A-orig',
        role: 'primary',
        verified: true
      }
    ]
  })
  store.ingestReceipt({
    eventId: 'ev-b',
    executionId: 'exec-b',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:02:00Z',
    status: 'succeeded',
    actualInputs: [INPUT_A],
    effectiveParamsDigest: 'params-b',
    artifacts: [
      {
        artifactId: 'derived-B',
        producedByExecutionId: 'exec-b',
        host: 'local',
        path: '/proj/out/B.tsv',
        contentDigest: 'sha-B',
        role: 'derived',
        upstreamArtifactIds: ['primary-A'],
        upstreamDigests: { 'primary-A': 'sha-A-orig' },
        verified: true
      }
    ]
  })

  // Both A and B intact -> passes L3
  const cleanDerived = verifyExecutionEvidence({
    record: store.getExecution('exec-b'),
    requiresArtifacts: true,
    store,
    currentArtifactDigests: { 'primary-A': 'sha-A-orig', 'derived-B': 'sha-B' }
  })
  assert.equal(cleanDerived.ok, true)
  assert.equal(cleanDerived.level, 'L3')

  // Primary A overwritten -> fails provenance check
  const overwrittenA = verifyExecutionEvidence({
    record: store.getExecution('exec-b'),
    requiresArtifacts: true,
    store,
    currentArtifactDigests: { 'primary-A': 'sha-A-MUTATED', 'derived-B': 'sha-B' }
  })
  assert.equal(overwrittenA.ok, false)
  assert.equal(overwrittenA.productFailed, true)

  // MCP succeeded (L2), report missing verifiable resultRef -> rejected
  store.ingestReceipt({
    eventId: 'ev-mcp',
    executionId: 'exec-mcp',
    seq: 1,
    kind: 'terminal',
    timestamp: '2026-12-13T00:03:00Z',
    capability: { kind: 'mcp', server: 'pubmed', tool: 'search', id: 'mcp__pubmed__search' },
    status: 'succeeded',
    resultRef: 'mcp-res-42'
  })
  const uncitedMcp = verifyExecutionEvidence({
    record: store.getExecution('exec-mcp'),
    requiresArtifacts: true,
    referencedMcpResultRefs: []
  })
  assert.equal(uncitedMcp.ok, false)
  assert.equal(uncitedMcp.level, 'L2')
})

test('P3 §4.4 & §5.1: recovery budget deduplicates concurrent callbacks, blocks unchanged retries/user denials, and partial redo isolates changed branches', () => {
  const budget = new SubtaskRecoveryBudget({ maxTotalRepairs: 2, maxPerCategory: 1 })

  // 1st failure: param_error -> allowed
  const r1 = budget.requestRecovery({
    subtaskId: 'sub-1',
    failureCategory: 'param_error',
    conditionFingerprint: 'fp-1',
    failureEventId: 'fe-1',
    conditionChangedSinceLastAttempt: true
  })
  assert.equal(r1.allowed, true)
  assert.equal(r1.totalUsed, 1)

  // Concurrent callback for the same failureEventId -> deduplicated, does NOT consume budget
  const r1Dup = budget.requestRecovery({
    subtaskId: 'sub-1',
    failureCategory: 'param_error',
    conditionFingerprint: 'fp-1',
    failureEventId: 'fe-1',
    conditionChangedSinceLastAttempt: true
  })
  assert.equal(r1Dup.allowed, false)
  assert.equal(r1Dup.deduplicated, true)
  assert.equal(budget.getUsedCount(), 1)

  // Second param_error -> blocked by per-category limit (1/1)
  const r1Again = budget.requestRecovery({
    subtaskId: 'sub-1',
    failureCategory: 'param_error',
    conditionFingerprint: 'fp-2',
    failureEventId: 'fe-2',
    conditionChangedSinceLastAttempt: true
  })
  assert.equal(r1Again.allowed, false)

  // User denial -> NEVER auto-retried
  const denied = budget.requestRecovery({
    subtaskId: 'sub-1',
    failureCategory: 'user_denied_or_cancelled',
    conditionFingerprint: 'fp-3',
    failureEventId: 'fe-3',
    conditionChangedSinceLastAttempt: true
  })
  assert.equal(denied.allowed, false)

  // Different recoverable category -> allowed (2/2), then exhausted
  const r2 = budget.requestRecovery({
    subtaskId: 'sub-1',
    failureCategory: 'env_missing_dep',
    conditionFingerprint: 'fp-4',
    failureEventId: 'fe-4',
    conditionChangedSinceLastAttempt: true
  })
  assert.equal(r2.allowed, true)
  assert.equal(budget.getUsedCount(), 2)

  const r3 = budget.requestRecovery({
    subtaskId: 'sub-1',
    failureCategory: 'not_activated',
    conditionFingerprint: 'fp-5',
    failureEventId: 'fe-5',
    conditionChangedSinceLastAttempt: true
  })
  assert.equal(r3.allowed, false)

  // Partial redo: A & B ok, C failed -> redo only C
  const redoC = planPartialRedo([
    {
      stepId: 'A',
      dependsOn: [],
      inputDigestRecorded: 'dA',
      inputDigestCurrent: 'dA',
      outputVerified: true
    },
    {
      stepId: 'B',
      dependsOn: [],
      inputDigestRecorded: 'dB',
      inputDigestCurrent: 'dB',
      outputVerified: true
    },
    {
      stepId: 'C',
      dependsOn: ['A', 'B'],
      inputDigestRecorded: 'dC',
      inputDigestCurrent: 'dC',
      outputVerified: false
    }
  ])
  assert.deepEqual(redoC.redoStepIds, ['C'])
  assert.deepEqual(redoC.reusedStepIds, ['A', 'B'])

  // A's input changes -> redo A and C, still reuse B!
  const redoAC = planPartialRedo([
    {
      stepId: 'A',
      dependsOn: [],
      inputDigestRecorded: 'dA',
      inputDigestCurrent: 'dA-NEW',
      outputVerified: true
    },
    {
      stepId: 'B',
      dependsOn: [],
      inputDigestRecorded: 'dB',
      inputDigestCurrent: 'dB',
      outputVerified: true
    },
    {
      stepId: 'C',
      dependsOn: ['A', 'B'],
      inputDigestRecorded: 'dC',
      inputDigestCurrent: 'dC',
      outputVerified: true
    }
  ])
  assert.deepEqual(redoAC.redoStepIds, ['A', 'C'])
  assert.deepEqual(redoAC.reusedStepIds, ['B'])
})

test('regression: late out-of-order submit receipt never overwrites authoritative terminal inputs or params', () => {
  const store = new ExecutionEvidenceStore()
  store.ingestReceipt({
    eventId: 'ev-term',
    executionId: 'exec-ooo',
    seq: 2,
    kind: 'terminal',
    timestamp: '2026-12-13T00:01:00Z',
    capability: { kind: 'wrapper', source: 'project', id: 'local/modules/x' },
    status: 'succeeded',
    actualInputs: [{ host: 'local', canonicalPath: '/proj/real.csv', contentDigest: 'sha-real' }],
    effectiveParamsDigest: 'params-real',
    envFingerprint: 'env-real'
  })
  store.ingestReceipt({
    eventId: 'ev-late-submit',
    executionId: 'exec-ooo',
    seq: 1,
    kind: 'submit',
    timestamp: '2026-12-13T00:00:00Z',
    capability: { kind: 'script', id: 'stale.py' },
    status: 'submitted_only',
    requestId: 'req-late-fill',
    actualInputs: [{ host: 'local', canonicalPath: '/proj/stale.csv', contentDigest: 'sha-stale' }],
    effectiveParamsDigest: 'params-stale',
    envFingerprint: 'env-stale'
  })

  const rec = store.getExecution('exec-ooo')!
  assert.equal(rec.status, 'succeeded')
  assert.equal(rec.terminalReceived, true)
  assert.equal(rec.capability?.id, 'local/modules/x')
  assert.equal(rec.actualInputs[0]?.canonicalPath, '/proj/real.csv')
  assert.equal(rec.effectiveParamsDigest, 'params-real')
  assert.equal(rec.envFingerprint, 'env-real')
  assert.equal(rec.requestId, 'req-late-fill')
})
