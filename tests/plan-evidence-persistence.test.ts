import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { AgentRunCompletion } from '../src/main/agent/plan/execution/agent-run-completions'
import type { RemotePlanWorkspaceTarget } from '../src/main/agent/plan/execution/workspace-step-verifier'
import { createPlanRunState, reducePlanRun } from '../src/main/agent/plan/model/plan-run-state'
import { createPlanRunService, type PlanRunService } from '../src/main/agent/plan/plan-run-service'
import type { StepEvidenceFingerprint } from '../src/main/agent/scientific-context/staleness'
import type { PlanRunState, PlanSpec, PlanStep } from '../src/shared/planRunTypes'

const timestamp = '2026-12-04T00:00:00.000Z'
function step(id: string): PlanStep {
  return {
    id,
    title: id,
    instructions: `Read ${id}.tsv`,
    acceptance: 'Done',
    dependsOn: [],
    agent: 'PlanInspect',
    inputContracts: [{ path: `${id}.tsv`, requiredMatrixSemantics: ['raw_counts'] }]
  }
}
function spec(...steps: PlanStep[]): PlanSpec {
  return { version: 2, goal: 'Check input evidence', steps }
}
function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}
async function until(predicate: () => boolean): Promise<void> {
  for (let n = 0; n < 100; n += 1) {
    if (predicate()) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.fail('Timed out waiting for plan evidence')
}

type EvidenceWriter = (value: Record<string, StepEvidenceFingerprint>) => Promise<void>
interface Fixture {
  states: Map<string, PlanRunState>
  service: PlanRunService
  writes: Record<string, StepEvidenceFingerprint>[]
  errors: string[]
  readonly saved: Record<string, StepEvidenceFingerprint>
  readonly wakes: number
  setWorkspaceRoot(value: string | null): void
  setRemoteWorkspace(value: RemotePlanWorkspaceTarget | null): void
  setWriteEvidence(writer: EvidenceWriter): void
  finishChild(id: string): void
}
function fixture(projectRoot: string): Fixture {
  const states = new Map<string, PlanRunState>()
  const waiters = new Map<string, (completion: AgentRunCompletion) => void>()
  let runSeq = 0
  let wakes = 0
  let workspaceRoot: string | null = projectRoot
  let remoteWorkspace: RemotePlanWorkspaceTarget | null = null
  let saved: Record<string, StepEvidenceFingerprint> = {}
  const writes: Record<string, StepEvidenceFingerprint>[] = []
  const errors: string[] = []
  let writeEvidence: EvidenceWriter = async () => undefined
  const service = createPlanRunService({
    engine: {
      agentRuns: {
        start: async () => ({ runId: `child-${++runSeq}` }),
        stop: async () => undefined
      }
    },
    completions: {
      expect: (_sessionId, runId) => new Promise((resolve) => waiters.set(runId, resolve)),
      deliver: () => false,
      abandonSession: () => undefined
    },
    resolveRuntimeSessionId: () => 'runtime',
    resolveProjectRoot: () => workspaceRoot,
    resolveRemoteWorkspace: () => remoteWorkspace,
    enableCrossStepContextChecks: false,
    store: {
      write: (state) => {
        states.set(state.id, state)
      },
      read: (_sessionId, id) => states.get(id) ?? null,
      list: () => [...states.values()],
      listUnfinished: () =>
        [...states.values()].filter(
          (state) => state.status === 'running' || state.status === 'paused'
        ),
      readEvidenceFingerprints: () => saved,
      writeEvidenceFingerprints: async (_sessionId, _id, value) => {
        writes.push(structuredClone(value))
        await writeEvidence(value)
        saved = value
      }
    },
    timeline: { append: (_sessionId, event) => event, broadcast: () => undefined },
    continueConversation: () => {
      wakes += 1
    },
    logError: (error) => {
      errors.push(String(error))
    },
    clock: () => timestamp,
    ids: () => 'plan'
  })
  return {
    states,
    service,
    writes,
    errors,
    get saved() {
      return saved
    },
    get wakes() {
      return wakes
    },
    setWorkspaceRoot: (value: string | null) => {
      workspaceRoot = value
    },
    setRemoteWorkspace: (value: RemotePlanWorkspaceTarget | null) => {
      remoteWorkspace = value
    },
    setWriteEvidence: (
      writer: (value: Record<string, StepEvidenceFingerprint>) => Promise<void>
    ) => {
      writeEvidence = writer
    },
    finishChild(id: string) {
      const resolve = waiters.get(id)
      assert.ok(resolve)
      waiters.delete(id)
      resolve({ id, state: 'done', origin: 'host', report: 'ok' })
    }
  }
}

test('concurrent completions serialize evidence writes and retry the original snapshot after write failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-evidence-'))
  try {
    writeFileSync(join(root, 'a.tsv'), 'original-a')
    writeFileSync(join(root, 'b.tsv'), 'original-b')
    const app = fixture(root)
    let failFirst!: (error: Error) => void
    const firstWrite = new Promise<void>((_resolve, reject) => {
      failFirst = reject
    })
    app.setWriteEvidence(async () => {
      if (app.writes.length === 1) await firstWrite
    })
    await app.service.startFromApprovedPlan('phi', spec(step('a'), step('b')))
    app.finishChild('child-1')
    await until(() => app.writes.length === 1)
    app.finishChild('child-2')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(app.writes.length, 1, 'second completion cannot race the first write')
    assert.equal(app.wakes, 0)
    writeFileSync(join(root, 'a.tsv'), 'changed-after-settlement')
    failFirst(new Error('injected write failure'))
    await until(() => app.wakes === 1)
    assert.equal(app.writes.length, 2)
    assert.equal(app.errors.length, 1)
    assert.equal(app.saved.a?.inputs[0]?.contentSha256, digest('original-a'))
    assert.equal(app.saved.b?.inputs[0]?.contentSha256, digest('original-b'))
    const staleness = await app.service.inspectStaleness('phi', 'plan')
    assert.deepEqual(Object.keys(staleness?.staleSteps ?? {}), ['a'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a permanently failed final fingerprint write is retried once, then reported as an evidence gap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-evidence-'))
  try {
    writeFileSync(join(root, 'a.tsv'), 'a')
    const app = fixture(root)
    app.setWriteEvidence(async () => {
      throw new Error('injected persistent failure')
    })
    await app.service.startFromApprovedPlan('phi', spec(step('a')))
    app.finishChild('child-1')
    await until(() => app.wakes === 1)
    assert.equal(app.writes.length, 2)
    assert.deepEqual(app.writes[0], app.writes[1], 'retry preserves capture time and digest')
    assert.equal(app.errors.length, 2)
    assert.equal((await app.service.get('phi', 'plan'))?.status, 'completed')
    const report = await app.service.inspectStaleness('phi', 'plan')
    assert.match(
      report?.staleSteps.a?.directReasons.join(' ') ?? '',
      /no recorded evidence fingerprint/
    )
    assert.deepEqual(report?.cleanStepIds, [])
    const packet = await app.service.compileAuditPacket('phi', 'plan')
    assert.ok(
      packet?.findings.some(
        (finding) => finding.category === 'provenance_gap' && finding.stepId === 'a'
      )
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('restart must not fabricate a missing historical fingerprint using the current workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-evidence-'))
  try {
    const app = fixture(root)
    writeFileSync(join(root, 'a.tsv'), 'current-not-historical')
    const initial = createPlanRunState({
      id: 'plan',
      sessionId: 'phi',
      spec: spec(step('a'), { ...step('b'), dependsOn: ['a'] }),
      now: timestamp
    })
    const running = reducePlanRun(initial, {
      type: 'step_launched',
      stepId: 'a',
      agentRunId: 'old-child',
      at: timestamp
    })
    const settled = reducePlanRun(running, {
      type: 'step_succeeded',
      stepId: 'a',
      report: { text: 'ok', status: 'completed', missingInputs: [] },
      at: timestamp
    })
    app.states.set('plan', reducePlanRun(settled, { type: 'pause', at: timestamp }))
    await app.service.recoverSession('phi')
    assert.equal(app.writes.length, 0)
    const report = await app.service.inspectStaleness('phi', 'plan')
    assert.match(
      report?.staleSteps.a?.directReasons.join(' ') ?? '',
      /historical inputs cannot be verified/
    )
    assert.deepEqual(report?.staleSteps.b?.propagatedFrom, ['a'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace lost at completion does not backfill evidence after reconnection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-evidence-'))
  try {
    writeFileSync(join(root, 'a.tsv'), 'input')
    const app = fixture(root)
    await app.service.startFromApprovedPlan('phi', spec(step('a')))
    app.setWorkspaceRoot(null)
    app.finishChild('child-1')
    await until(() => app.wakes === 1)
    app.setWorkspaceRoot(root)
    assert.equal(app.writes.length, 0)
    assert.match(app.errors.join(' '), /Workspace unavailable/)
    const report = await app.service.inspectStaleness('phi', 'plan')
    assert.ok(report?.staleSteps.a)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SSH evidence capture failure remains an explicit audit gap without a local workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-evidence-'))
  try {
    const app = fixture(root)
    app.setWorkspaceRoot(null)
    app.setRemoteWorkspace({
      rootDir: '/remote/workspace',
      host: 'fixture',
      getSshSession: async () => {
        throw new Error('injected SSH disconnect')
      }
    })
    await app.service.startFromApprovedPlan('phi', spec(step('a')))
    app.finishChild('child-1')
    await until(() => app.wakes === 1)
    assert.match(app.errors.join(' '), /SSH disconnect/)
    assert.equal(app.writes.length, 0)
    await assert.rejects(app.service.inspectStaleness('phi', 'plan'), /SSH disconnect/)
    const packet = await app.service.compileAuditPacket('phi', 'plan')
    assert.ok(
      packet?.findings.some(
        (finding) => finding.category === 'provenance_gap' && finding.stepId === 'a'
      )
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
