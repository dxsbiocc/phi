import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'

import type { PlanRunState, PlanSpec } from '../src/shared/planRunTypes'
import type { JsonValue } from '../src/shared/kernel-protocol'
import { AgentRunRegistry, type AgentRunFn } from '../src/main/agent/agents/registry'
import { startSessionAgentRun } from '../src/main/agent/engine/in-process/agent-run-start'
import { sessions, type SessionEntry } from '../src/main/agent/engine/in-process/state'
import { planRunContinuationPrompt } from '../src/main/agent/agents/run-continue'
import type { KernelProtocolCore } from '../src/kernel/protocol'
import { KernelPlanCoordinator } from '../src/kernel/plans/coordinator'
import { agentRunCompletions } from '../src/main/agent/plan/execution/agent-run-completions'
import { createPlanRunState, reducePlanRun } from '../src/main/agent/plan/model/plan-run-state'
import { readPlanRun, writePlanRun } from '../src/main/agent/plan/persistence/plan-run-store'
import { writeMigrationAtomic } from '../src/kernel/sessions/migration'
import { kernelSessionMigrationPaths } from '../src/kernel/sessions/paths'
import { readEnabledStepProceduralLessons } from '../src/main/agent/memory/step-lessons'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

async function eventually(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return
    await tick()
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function plan(): PlanSpec {
  return {
    version: 2,
    goal: 'Read two inputs before writing the result',
    steps: [
      {
        id: 'read-a',
        title: 'Read A',
        instructions: 'Read A.',
        acceptance: 'A inspected.',
        dependsOn: [],
        agent: 'PlanInspect'
      },
      {
        id: 'read-b',
        title: 'Read B',
        instructions: 'Read B.',
        acceptance: 'B inspected.',
        dependsOn: [],
        agent: 'PlanInspect'
      },
      {
        id: 'write-c',
        title: 'Write C',
        instructions: 'Write C from A and B.',
        acceptance: 'C written.',
        dependsOn: ['read-a', 'read-b'],
        writes: ['C.txt']
      }
    ]
  }
}

const twoReaders = (): PlanSpec => {
  const source = plan()
  return { ...source, steps: [{ ...source.steps[0], id: 'fail' }, ...source.steps.slice(0, 2)] }
}

const readerReplacement = (): PlanSpec => {
  const source = twoReaders()
  return {
    ...source,
    steps: [source.steps[0], source.steps[2], { ...plan().steps[2], dependsOn: ['read-b'] }]
  }
}

for (const approved of [false, true]) {
  test(`Plan Stop retains children and revokes the ${approved ? 'approved' : 'draft'} replan`, async () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-replan-stop-'))
    const sessionId = approved ? 'stop-approved-replan' : 'stop-draft-replan'
    const starts: string[] = []
    const stopped = new Set<string>()
    const draftStops: unknown[] = []
    const coordinator = new KernelPlanCoordinator(
      agentDir,
      async (method, params) => {
        if (method === 'agentRun.start') {
          const childId = 'child-' + (starts.length + 1)
          starts.push(childId)
          return { runId: childId }
        }
        if (method === 'agentRun.stop') {
          stopped.add((params as { runId: string }).runId)
          return { ok: true }
        }
        if (method === 'session.plan.enter') return { enabled: true }
        if (method === 'session.plan.cancel') {
          draftStops.push(params)
          return true
        }
        throw new Error('Unexpected worker method ' + method)
      },
      () => undefined
    )
    try {
      await coordinator.openSession(sessionId)
      const run = await coordinator.approved(sessionId, twoReaders())
      agentRunCompletions.deliver(sessionId, {
        id: starts[0],
        state: 'done',
        reportStatus: 'blocked',
        missingInputs: ['fixture input'],
        report: 'Blocked'
      })
      await eventually(
        () => readPlanRun(sessionId, run.id, agentDir)?.status === 'paused',
        'replan pause'
      )
      const replan = await coordinator.replan(sessionId, run.id)
      const approval = approved
        ? assert.rejects(
            coordinator.approved(sessionId, readerReplacement(), replan.requestId),
            /stop superseded/i
          )
        : undefined
      if (approved)
        await eventually(() => stopped.has(starts[1]), 'affected child cancellation requested')
      const stoppedRun = await coordinator.stop(sessionId, run.id)
      await approval
      assert.deepEqual(draftStops, [
        { sessionId, replanRequestId: replan.requestId, stopDraft: true }
      ])
      assert.equal(stoppedRun.stopRequested, true)
      assert.equal(stoppedRun.approvedReplacement, undefined)
      assert.equal(starts.length, 3)
      await assert.rejects(
        coordinator.approved(sessionId, readerReplacement(), replan.requestId),
        /no longer active/i
      )
      agentRunCompletions.deliver(sessionId, { id: starts[1], state: 'cancelled' })
      await eventually(
        () => readPlanRun(sessionId, run.id, agentDir)?.steps['read-a'].status === 'cancelled',
        'first terminal'
      )
      await assert.rejects(
        coordinator.approved(sessionId, readerReplacement()),
        /previous plan to stop/i
      )
      agentRunCompletions.deliver(sessionId, { id: starts[2], state: 'cancelled' })
      await eventually(
        () => readPlanRun(sessionId, run.id, agentDir)?.status === 'stopped',
        'durable stop'
      )
      assert.equal(readPlanRun(sessionId, run.id, agentDir)?.replans, 0)
      assert.equal(starts.length, 3)
    } finally {
      coordinator.closeSession(sessionId)
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
}

test('reopened approved replan requires both receipts and retains the unchanged reader report', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-reopen-replan-'))
  const sessionId = 'reopen-replan'
  const at = '2026-12-05T00:00:00.000Z'
  let state = createPlanRunState({ id: 'persisted-replan', sessionId, spec: twoReaders(), now: at })
  for (const id of ['fail', 'read-a', 'read-b']) {
    state = reducePlanRun(state, {
      type: 'step_launch_requested',
      stepId: id,
      requestId: 'request-' + id,
      at
    })
    state = reducePlanRun(state, {
      type: 'step_launched',
      stepId: id,
      agentRunId: 'child-' + id,
      at
    })
  }
  state = reducePlanRun(state, {
    type: 'step_needs_input',
    stepId: 'fail',
    report: {
      status: 'blocked',
      text: 'Blocked',
      missingInputs: ['fixture input']
    },
    at
  })
  state = reducePlanRun(state, {
    type: 'replacement_requested',
    spec: readerReplacement(),
    affectedStepIds: ['read-a'],
    at
  })
  writePlanRun(state, agentDir)

  const proved = new Set<string>()
  const starts: string[] = []
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method) => {
      assert.equal(method, 'agentRun.start')
      starts.push('replacement-writer')
      return { runId: starts[0] }
    },
    () => undefined,
    () => true,
    undefined,
    undefined,
    () => false,
    (owner, request, child) => {
      if (
        owner !== sessionId ||
        !proved.has(request) ||
        request.replace('request-', 'child-') !== child
      )
        return
      return request === 'request-read-a'
        ? { id: child, state: 'cancelled' }
        : {
            id: child,
            state: 'done',
            report: 'Verified and preserved from the receipt.'
          }
    }
  )
  try {
    await coordinator.openSession(sessionId)
    agentRunCompletions.abandonSession(sessionId, 'Synthetic transport loss')
    await tick()
    assert.equal(readPlanRun(sessionId, state.id, agentDir)?.steps['read-a'].status, 'running')
    await coordinator.interruptRunningSteps(sessionId)
    assert.equal(readPlanRun(sessionId, state.id, agentDir)?.steps['read-b'].status, 'running')
    await assert.rejects(
      coordinator.approved(sessionId, readerReplacement()),
      /previous plan children/i
    )
    proved.add('request-read-a')
    await coordinator.openSession(sessionId)
    assert.equal(readPlanRun(sessionId, state.id, agentDir)?.steps['read-a'].status, 'cancelled')
    assert.deepEqual(starts, [])
    proved.add('request-read-b')
    await coordinator.openSession(sessionId)
    const applied = readPlanRun(sessionId, state.id, agentDir)!
    assert.equal(applied.approvedReplacement, undefined)
    assert.equal(applied.steps['read-b'].status, 'done')
    assert.equal(applied.steps['read-b'].report?.text, 'Verified and preserved from the receipt.')
    assert.deepEqual(starts, ['replacement-writer'])
  } finally {
    coordinator.closeSession(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('kernel plan dispatch respects session memory policy while forwarding bounded host context', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-memory-'))
  const starts: Array<{ sessionId: string; task: string; runId: string }> = []
  const memoryReads: string[] = []
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method, params) => {
      if (method === 'agentRun.start') {
        const input = params as { sessionId: string; task: string }
        const runId = `agent-${starts.length + 1}`
        starts.push({ ...input, runId })
        return { runId }
      }
      throw new Error(`Unexpected worker method: ${method}`)
    },
    () => undefined,
    () => false,
    () => agentDir,
    (sessionId) =>
      readEnabledStepProceduralLessons({
        memoryPolicy: () => ({ enabled: sessionId === 'memory-on', learn: false }),
        readSnapshot: async () => {
          memoryReads.push(sessionId)
          return {
            snapshot: { lessons: [{ text: 'Verify the current input table before reporting.' }] }
          }
        }
      })
  )
  try {
    for (const sessionId of ['memory-on', 'memory-off']) {
      await coordinator.openSession(sessionId)
      const spec: PlanSpec = { ...plan(), steps: [{ ...plan().steps[0], agent: 'PlanStep' }] }
      const state = await coordinator.approved(sessionId, spec)
      const start = starts.find((s) => s.sessionId === sessionId)
      assert.ok(start)
      if (sessionId === 'memory-on') {
        assert.match(start.task, /Verify the current input table before reporting/)
        assert.match(start.task, /Historical context only/)
      } else {
        assert.doesNotMatch(start.task, /Project procedural lessons/)
      }
      agentRunCompletions.deliver(sessionId, {
        id: start.runId,
        state: 'done',
        report: 'Input inspected',
        reportStatus: 'completed',
        missingInputs: []
      })
      // The completion is delivered asynchronously through the executor queue.
      await eventually(
        () => readPlanRun(sessionId, state.id, agentDir)?.status === 'completed',
        'plan completion'
      )
      coordinator.closeSession(sessionId)
    }
    assert.deepEqual(memoryReads, ['memory-on'])
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('kernel plan coordinator schedules dependencies and broadcasts the full finished run for the host continuation', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-'))
  const sessionId = 'kernel-plan-session'
  const starts: Array<{ runId: string; requestId?: string; task: string }> = []
  const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = []
  let prompts = 0
  let sequence = 0
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method, params) => {
      const input = params as Record<string, unknown>
      if (method === 'agentRun.start') {
        const runId = `child-${++sequence}`
        starts.push({
          runId,
          ...(typeof input.requestId === 'string' ? { requestId: input.requestId } : {}),
          task: String(input.task)
        })
        return { runId }
      }
      if (method === 'session.prompt') {
        prompts += 1
        return {}
      }
      if (method === 'agentRun.stop') return { ok: true }
      if (method === 'session.plan.enter') return { enabled: true }
      if (method === 'session.plan.cancel') return true
      throw new Error(`Unexpected worker method: ${method}`)
    },
    () => undefined
  )
  coordinator.bind({
    emitEvent: (type: string, payload: JsonValue) => {
      broadcasts.push({ type, payload: payload as unknown as Record<string, unknown> })
      return undefined
    }
  } as unknown as KernelProtocolCore)
  try {
    await coordinator.openSession(sessionId)
    await coordinator.approved(sessionId, plan())
    assert.equal(starts.length, 2, 'independent reads start together')
    assert.ok(
      starts.every((start) => start.requestId),
      'each step has a durable request id'
    )

    for (const start of starts.slice(0, 2)) {
      agentRunCompletions.deliver(sessionId, {
        id: start.runId,
        state: 'done',
        report: `${start.runId} complete`,
        reportStatus: 'completed',
        missingInputs: []
      })
    }
    await eventually(() => starts.length === 3, 'dependent write dispatch')
    assert.match(starts[2].task, /Write C/)

    agentRunCompletions.deliver(sessionId, {
      id: starts[2].runId,
      state: 'done',
      report: 'write complete',
      reportStatus: 'completed',
      missingInputs: []
    })
    await eventually(
      () => broadcasts.some((event) => event.payload.event === 'plan_run_finished'),
      'finished plan broadcast'
    )
    const [state] = await coordinator.list(sessionId)
    assert.equal(state.status, 'completed')
    assert.deepEqual(
      state.spec.steps.map((step) => state.steps[step.id]?.status),
      ['done', 'done', 'done']
    )
    const finished = broadcasts.find((event) => event.payload.event === 'plan_run_finished')
    assert.ok(finished)
    const fullState = finished.payload.fullState as unknown as PlanRunState
    assert.equal(fullState.status, 'completed')
    assert.equal(fullState.steps['write-c']?.report?.text, 'write complete')
    assert.equal(prompts, 0, 'the kernel does not start its own summary turn')
  } finally {
    coordinator.closeSession(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('kernel plan retry and replan never repeat a completed step', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-replan-'))
  const sessionId = 'kernel-replan-session'
  const starts: Array<{ runId: string; task: string; requestId?: string }> = []
  let replanRequestId = ''
  let sequence = 0
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method, params) => {
      const input = params as Record<string, unknown>
      if (method === 'agentRun.start') {
        const runId = `replan-child-${++sequence}`
        starts.push({
          runId,
          task: String(input.task),
          ...(typeof input.requestId === 'string' ? { requestId: input.requestId } : {})
        })
        return { runId }
      }
      if (method === 'session.plan.enter') {
        replanRequestId = String(input.replanRequestId)
        return { enabled: true }
      }
      if (method === 'session.plan.cancel') return true
      if (method === 'agentRun.stop') return { ok: true }
      if (method === 'session.prompt') return {}
      throw new Error(`Unexpected worker method: ${method}`)
    },
    () => undefined
  )
  const original: PlanSpec = {
    version: 2,
    goal: 'Read once, then write',
    steps: [
      {
        id: 'read',
        title: 'Read once',
        instructions: 'Read.',
        acceptance: 'Read.',
        dependsOn: [],
        agent: 'PlanInspect'
      },
      {
        id: 'write',
        title: 'Write',
        instructions: 'Write.',
        acceptance: 'Written.',
        dependsOn: ['read']
      }
    ]
  }
  try {
    await coordinator.openSession(sessionId)
    const run = await coordinator.approved(sessionId, original)
    agentRunCompletions.deliver(sessionId, {
      id: starts[0].runId,
      state: 'done',
      report: 'read complete',
      reportStatus: 'completed',
      missingInputs: []
    })
    await eventually(() => starts.length === 2, 'write dispatch')
    agentRunCompletions.deliver(sessionId, {
      id: starts[1].runId,
      state: 'error',
      error: 'injected write failure'
    })
    await eventually(() => starts.length === 3, 'automatic write retry')
    agentRunCompletions.deliver(sessionId, {
      id: starts[2].runId,
      state: 'error',
      error: 'injected write retry failure'
    })
    let paused = await coordinator.get(sessionId, run.id)
    for (let attempt = 0; paused?.status !== 'paused' && attempt < 100; attempt += 1) {
      await tick()
      paused = await coordinator.get(sessionId, run.id)
    }
    assert.equal(paused?.status, 'paused')

    await coordinator.retryStep(sessionId, run.id, 'write')
    await eventually(() => starts.length === 4, 'explicit write retry')
    agentRunCompletions.deliver(sessionId, {
      id: starts[3].runId,
      state: 'error',
      error: 'injected explicit retry failure'
    })
    paused = await coordinator.get(sessionId, run.id)
    for (let attempt = 0; paused?.status !== 'paused' && attempt < 100; attempt += 1) {
      await tick()
      paused = await coordinator.get(sessionId, run.id)
    }
    assert.equal(paused?.status, 'paused')

    const request = await coordinator.replan(sessionId, run.id)
    assert.equal(request.requestId, replanRequestId)
    const replacement: PlanSpec = {
      ...original,
      steps: [
        ...original.steps,
        {
          id: 'verify',
          title: 'Verify instead',
          instructions: 'Verify without another write.',
          acceptance: 'Verified.',
          dependsOn: ['read'],
          agent: 'PlanInspect'
        }
      ]
    }
    await coordinator.approved(sessionId, replacement, request.requestId)
    await eventually(() => starts.length === 5, 'replacement step dispatch')
    assert.match(starts[4].task, /Verify instead/)
    const replaced = await coordinator.get(sessionId, run.id)
    assert.equal(replaced?.steps.read?.attempts, 1)
    assert.notEqual(starts[0].requestId, starts[4].requestId)
  } finally {
    coordinator.closeSession(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('adopted desktop plan records are imported without changing completed work', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-adopt-'))
  const legacySessionId = 'legacy-phi-session'
  const kernelSessionId = 'adopt-kernel-session'
  const at = '2026-10-26T01:00:00.000Z'
  const spec: PlanSpec = {
    version: 2,
    goal: 'Preserve adopted plan state',
    steps: [
      {
        id: 'step',
        title: 'One step',
        instructions: 'Do it.',
        acceptance: 'Done.',
        dependsOn: [],
        agent: 'PlanInspect'
      }
    ]
  }
  let completed = createPlanRunState({
    id: 'completed-plan',
    sessionId: legacySessionId,
    spec,
    now: at
  })
  completed = reducePlanRun(completed, {
    type: 'step_launched',
    stepId: 'step',
    agentRunId: 'legacy-child-1',
    at
  })
  completed = reducePlanRun(completed, {
    type: 'step_succeeded',
    stepId: 'step',
    report: { status: 'completed', text: 'done', missingInputs: [] },
    at
  })
  let interrupted = createPlanRunState({
    id: 'interrupted-plan',
    sessionId: legacySessionId,
    spec,
    now: at
  })
  interrupted = reducePlanRun(interrupted, {
    type: 'step_launched',
    stepId: 'step',
    agentRunId: 'legacy-child-2',
    at
  })
  writePlanRun(completed, agentDir)
  writePlanRun(interrupted, agentDir)

  const paths = kernelSessionMigrationPaths(agentDir, kernelSessionId)
  mkdirSync(paths.directory, { recursive: true })
  await writeMigrationAtomic(paths.migration, {
    schemaVersion: 1,
    migrationVersion: 1,
    source: {
      kind: 'omp-journal',
      path: join(agentDir, 'legacy.jsonl'),
      cwd: join(agentDir, 'project'),
      size: 0,
      mtime: at,
      sha256: 'a'.repeat(64),
      origin: 'desktop-local',
      phiSessionId: legacySessionId,
      ompSessionId: 'omp-legacy',
      headerVersion: 3,
      headerTimestamp: at
    },
    target: {},
    backup: 'source-backup.jsonl',
    state: 'complete',
    startedAt: at,
    copiedAt: at,
    verifiedAt: at,
    completedAt: at
  })
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async () => {
      throw new Error('Recovered interrupted work must not dispatch automatically.')
    },
    () => undefined
  )
  try {
    await coordinator.openSession(kernelSessionId)
    const imported = await coordinator.list(kernelSessionId)
    assert.equal(imported.length, 2)
    assert.equal(
      imported.find((state) => state.id === 'completed-plan')?.steps.step?.status,
      'done'
    )
    assert.equal(
      imported.find((state) => state.id === 'interrupted-plan')?.steps.step?.status,
      'interrupted'
    )
    assert.equal(
      readPlanRun(legacySessionId, 'interrupted-plan', agentDir)?.steps.step?.status,
      'running'
    )
  } finally {
    coordinator.closeSession(kernelSessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('kernel plan skip and stop controls settle only their targeted run', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-controls-'))
  const starts: Array<{ sessionId: string; runId: string }> = []
  let sequence = 0
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method, params) => {
      const input = params as Record<string, unknown>
      if (method === 'agentRun.start') {
        const runId = `control-child-${++sequence}`
        starts.push({ sessionId: String(input.sessionId), runId })
        return { runId }
      }
      if (method === 'agentRun.stop') return { ok: true }
      if (method === 'session.prompt') return {}
      throw new Error(`Unexpected worker method: ${method}`)
    },
    () => undefined
  )
  const spec: PlanSpec = {
    version: 2,
    goal: 'Control one step',
    steps: [
      {
        id: 'only',
        title: 'Only step',
        instructions: 'Run.',
        acceptance: 'Settled.',
        dependsOn: [],
        agent: 'PlanInspect'
      }
    ]
  }
  try {
    await coordinator.openSession('skip-session')
    const skippedRun = await coordinator.approved('skip-session', spec)
    agentRunCompletions.deliver('skip-session', {
      id: starts[0].runId,
      state: 'error',
      error: 'first failure'
    })
    await eventually(() => starts.length === 2, 'automatic retry before skip')
    agentRunCompletions.deliver('skip-session', {
      id: starts[1].runId,
      state: 'error',
      error: 'second failure'
    })
    let skipped = await coordinator.get('skip-session', skippedRun.id)
    for (let attempt = 0; skipped?.status !== 'paused' && attempt < 100; attempt += 1) {
      await tick()
      skipped = await coordinator.get('skip-session', skippedRun.id)
    }
    skipped = await coordinator.skipStep('skip-session', skippedRun.id, 'only')
    assert.equal(skipped.status, 'completed')
    assert.equal(skipped.steps.only?.status, 'skipped')

    await coordinator.openSession('stop-session')
    const stoppedRun = await coordinator.approved('stop-session', spec)
    assert.equal((await coordinator.stop('stop-session', stoppedRun.id)).status, 'paused')
    const stoppedChild = starts.find(({ sessionId }) => sessionId === 'stop-session')!
    agentRunCompletions.deliver('stop-session', { id: stoppedChild.runId, state: 'cancelled' })
    await eventually(
      () => readPlanRun('stop-session', stoppedRun.id, agentDir)?.status === 'stopped',
      'confirmed stop'
    )
    assert.equal(
      (await coordinator.get('stop-session', stoppedRun.id))?.steps.only?.status,
      'cancelled'
    )
    assert.equal((await coordinator.get('skip-session', skippedRun.id))?.status, 'completed')
  } finally {
    coordinator.closeSession('skip-session')
    coordinator.closeSession('stop-session')
    rmSync(agentDir, { recursive: true, force: true })
  }
})

for (const stopFails of [true, false]) {
  test(`plan stop keeps ownership until terminal confirmation when ${stopFails ? 'the worker disconnects' : 'the worker only acknowledges'}`, async () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-stop-'))
    const sessionId = `stop-confirmation-${stopFails ? 'disconnect' : 'ack'}`
    const childIds: string[] = []
    const coordinator = new KernelPlanCoordinator(
      agentDir,
      async (method) => {
        if (method === 'agentRun.start') {
          const runId = `${sessionId}-child-${childIds.length + 1}`
          childIds.push(runId)
          return { runId }
        }
        if (method === 'agentRun.stop') {
          if (stopFails) throw new Error('Worker disconnected before confirming cancellation.')
          return { ok: true }
        }
        throw new Error(`Unexpected worker method: ${method}`)
      },
      () => undefined
    )
    const spec: PlanSpec = { ...plan(), steps: [plan().steps[0]] }
    try {
      await coordinator.openSession(sessionId)
      const run = await coordinator.approved(sessionId, spec)
      const [childId] = childIds
      const stopping = coordinator.stop(sessionId, run.id)
      await assert.rejects(coordinator.approved(sessionId, spec), /stop|reconcil/i)
      const pending = await stopping
      assert.equal(pending.status, 'paused')
      assert.equal(readPlanRun(sessionId, run.id, agentDir)?.steps['read-a'].agentRunId, childId)
      assert.equal(coordinator.hasActiveWork(sessionId), true)
      await assert.rejects(coordinator.approved(sessionId, spec), /stop|reconcil/i)
      assert.deepEqual(childIds, [childId])

      agentRunCompletions.abandonSession(sessionId, 'Synthetic disconnect')
      await tick()
      assert.equal(readPlanRun(sessionId, run.id, agentDir)?.status, 'paused')
      await assert.rejects(coordinator.approved(sessionId, spec), /stop|reconcil/i)

      agentRunCompletions.deliver(sessionId, { id: childId, state: 'cancelled' })
      await eventually(
        () => readPlanRun(sessionId, run.id, agentDir)?.status === 'stopped',
        'stop confirmation'
      )
      assert.equal(coordinator.hasActiveWork(sessionId), false)
      const next = await coordinator.approved(sessionId, spec)
      assert.equal(next.status, 'running')
      assert.equal(childIds.length, 2)
    } finally {
      agentRunCompletions.abandonSession(sessionId, 'Test ended')
      coordinator.closeSession(sessionId)
      await tick()
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
}

test('reopening releases unknown launches whose requests are settled and keeps the rest', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-'))
  const sessionId = 'kernel-plan-restart'
  const at = '2026-11-08T00:00:00.000Z'
  let state = createPlanRunState({ id: 'run-restart', sessionId, spec: plan(), now: at })
  state = reducePlanRun(state, {
    type: 'step_launch_requested',
    stepId: 'read-a',
    requestId: 'settled-request',
    at
  })
  state = reducePlanRun(state, {
    type: 'step_launch_requested',
    stepId: 'read-b',
    requestId: 'live-request',
    at
  })
  writePlanRun(state, agentDir)
  const starts: string[] = []
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method) => {
      if (method === 'agentRun.start') {
        starts.push(method)
        return { runId: `child-${starts.length}` }
      }
      return {}
    },
    () => undefined,
    (session, requestId) => session === sessionId && requestId === 'settled-request'
  )
  try {
    await coordinator.openSession(sessionId)
    const [recovered] = await coordinator.list(sessionId)
    assert.equal(recovered.steps['read-a']?.status, 'interrupted')
    assert.equal(recovered.steps['read-b']?.status, 'unknown')
    assert.equal(recovered.status, 'paused')
    assert.deepEqual(starts, [], 'nothing is relaunched on reopen')
  } finally {
    coordinator.closeSession(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

for (const stopRequested of [true, false]) {
  test(`reopening needs the matching child receipt ${stopRequested ? 'for a pending stop' : 'after a disconnect'}`, async () => {
    const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-reopen-stop-'))
    const sessionId = `reopen-stop-${stopRequested ? 'requested' : 'disconnect'}`
    const requestId = 'persisted-request'
    const childId = 'persisted-child'
    const at = '2026-12-05T00:00:00.000Z'
    let state = createPlanRunState({ id: 'persisted-plan', sessionId, spec: plan(), now: at })
    state = reducePlanRun(state, { type: 'step_launch_requested', stepId: 'read-a', requestId, at })
    state = reducePlanRun(state, {
      type: 'step_launched',
      stepId: 'read-a',
      agentRunId: childId,
      at
    })
    if (stopRequested) state = reducePlanRun(state, { type: 'stop_requested', at })
    writePlanRun(state, agentDir)

    let confirmedChild: string | undefined = 'different-child'
    const coordinator = new KernelPlanCoordinator(
      agentDir,
      async (method) => {
        assert.equal(method, 'agentRun.start')
        return { runId: 'new-child' }
      },
      () => undefined,
      () => true, // The startup journal may consider even an unknown receipt closed.
      undefined,
      undefined,
      (owner, request, child) =>
        owner === sessionId && request === requestId && child === confirmedChild
    )
    try {
      await coordinator.openSession(sessionId)
      const recovered = readPlanRun(sessionId, state.id, agentDir)!
      assert.equal(recovered.status, 'paused')
      assert.equal(recovered.stopRequested, stopRequested ? true : undefined)
      assert.equal(recovered.steps['read-a'].status, stopRequested ? 'running' : 'unknown')
      assert.equal(recovered.steps['read-a'].agentRunId, childId)
      await assert.rejects(coordinator.approved(sessionId, plan()), /stop|reconcile/i)
      if (stopRequested) await coordinator.interruptRunningSteps(sessionId)

      confirmedChild = childId
      coordinator.closeSession(sessionId)
      await coordinator.openSession(sessionId)
      const confirmed = readPlanRun(sessionId, state.id, agentDir)!
      assert.equal(confirmed.status, stopRequested ? 'stopped' : 'paused')
      assert.equal(confirmed.steps['read-a'].status, stopRequested ? 'cancelled' : 'interrupted')
      if (!stopRequested)
        assert.equal((await coordinator.stop(sessionId, state.id)).status, 'stopped')
      assert.equal((await coordinator.approved(sessionId, plan())).status, 'running')
    } finally {
      agentRunCompletions.abandonSession(sessionId, 'Test ended')
      coordinator.closeSession(sessionId)
      await tick()
      rmSync(agentDir, { recursive: true, force: true })
    }
  })
}

test('a session interruption waits for the running child before recording interruption', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-interrupt-'))
  const sessionId = 'kernel-interrupt-session'
  const starts: Array<{ runId: string }> = []
  let sequence = 0
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method) => {
      if (method === 'agentRun.start') {
        const runId = `interrupt-child-${++sequence}`
        starts.push({ runId })
        return { runId }
      }
      if (method === 'agentRun.stop') return { ok: true }
      return {}
    },
    () => undefined
  )
  const single: PlanSpec = {
    version: 2,
    goal: 'Run one step',
    steps: [
      {
        id: 'only',
        title: 'Only step',
        instructions: 'Run.',
        acceptance: 'Done.',
        dependsOn: [],
        agent: 'PlanInspect'
      }
    ]
  }
  try {
    await coordinator.openSession(sessionId)
    const run = await coordinator.approved(sessionId, single)
    assert.equal(starts.length, 1)
    assert.equal(run.steps.only?.status, 'running')

    await coordinator.interruptRunningSteps(sessionId)
    const pending = readPlanRun(sessionId, run.id, agentDir)
    assert.equal(pending?.status, 'paused')
    assert.equal(pending?.steps.only?.status, 'unknown')
    assert.equal(pending?.steps.only?.requestId, run.steps.only?.requestId)
    assert.equal(pending?.steps.only?.agentRunId, starts[0]?.runId)
    await assert.rejects(coordinator.approved(sessionId, single), /reconcile the previous plan/i)

    agentRunCompletions.deliver(sessionId, {
      id: starts[0]!.runId,
      state: 'cancelled',
      error: 'The PlanStep agent was cancelled.'
    })
    await tick()
    await tick()

    const interrupted = await coordinator.get(sessionId, run.id)
    assert.equal(interrupted?.status, 'paused')
    assert.equal(interrupted?.steps.only?.status, 'interrupted')
    assert.equal(interrupted?.steps.only?.attempts, 1)
    assert.deepEqual(interrupted?.pause, { reason: 'interrupted', stepId: 'only' })
    assert.equal(starts.length, 1, 'the cancellation completion must not launch a retry')
  } finally {
    coordinator.closeSession(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('a genuine step failure still retries exactly once', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-failure-'))
  const sessionId = 'kernel-failure-session'
  const starts: Array<{ runId: string }> = []
  let sequence = 0
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method) => {
      if (method === 'agentRun.start') {
        const runId = `failure-child-${++sequence}`
        starts.push({ runId })
        return { runId }
      }
      if (method === 'agentRun.stop') return { ok: true }
      return {}
    },
    () => undefined
  )
  const single: PlanSpec = {
    version: 2,
    goal: 'Run one step',
    steps: [
      {
        id: 'only',
        title: 'Only step',
        instructions: 'Run.',
        acceptance: 'Done.',
        dependsOn: [],
        agent: 'PlanInspect'
      }
    ]
  }
  try {
    await coordinator.openSession(sessionId)
    const run = await coordinator.approved(sessionId, single)
    agentRunCompletions.deliver(sessionId, {
      id: starts[0]!.runId,
      state: 'error',
      error: 'genuine failure'
    })
    await eventually(() => starts.length === 2, 'automatic retry after a real failure')
    agentRunCompletions.deliver(sessionId, {
      id: starts[1]!.runId,
      state: 'error',
      error: 'genuine retry failure'
    })
    let state = await coordinator.get(sessionId, run.id)
    for (let attempt = 0; state?.status !== 'paused' && attempt < 100; attempt += 1) {
      await tick()
      state = await coordinator.get(sessionId, run.id)
    }
    assert.equal(state?.status, 'paused')
    assert.equal(state?.steps.only?.status, 'failed')
    assert.equal(state?.steps.only?.attempts, 2)
    assert.deepEqual(state?.pause, { reason: 'step_failed', stepId: 'only' })
    assert.equal(starts.length, 2)
  } finally {
    coordinator.closeSession(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('a cancelled child is settled as interrupted even when it bypasses session interruption', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-cancel-'))
  const sessionId = 'kernel-cancel-session'
  const starts: Array<{ runId: string }> = []
  let sequence = 0
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method) => {
      if (method === 'agentRun.start') {
        const runId = `cancel-child-${++sequence}`
        starts.push({ runId })
        return { runId }
      }
      if (method === 'agentRun.stop') return { ok: true }
      return {}
    },
    () => undefined
  )
  const single: PlanSpec = {
    version: 2,
    goal: 'Run one step',
    steps: [
      {
        id: 'only',
        title: 'Only step',
        instructions: 'Run.',
        acceptance: 'Done.',
        dependsOn: [],
        agent: 'PlanInspect'
      }
    ]
  }
  try {
    await coordinator.openSession(sessionId)
    const run = await coordinator.approved(sessionId, single)
    assert.equal(starts.length, 1)

    // A cancellation can arrive after its session was cleaned up, without a preceding
    // interruptRunningSteps call. It must still settle the step and pause the plan.
    agentRunCompletions.deliver(sessionId, {
      id: starts[0]!.runId,
      state: 'cancelled',
      error: 'The Visualization agent was cancelled.'
    })

    let state = await coordinator.get(sessionId, run.id)
    for (let attempt = 0; state?.status !== 'paused' && attempt < 100; attempt += 1) {
      await tick()
      state = await coordinator.get(sessionId, run.id)
    }
    assert.equal(state?.status, 'paused')
    assert.equal(state?.steps.only?.status, 'interrupted')
    assert.equal(state?.steps.only?.attempts, 1)
    assert.deepEqual(state?.pause, { reason: 'interrupted', stepId: 'only' })
    assert.equal(starts.length, 1, 'a cancellation must not be retried as a failure')
  } finally {
    coordinator.closeSession(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('abandoning a running child preserves ownership until its terminal event', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-kernel-plan-abandon-'))
  const sessionId = 'kernel-abandon-session'
  const starts: Array<{ runId: string }> = []
  let sequence = 0
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method) => {
      if (method === 'agentRun.start') {
        const runId = `abandon-child-${++sequence}`
        starts.push({ runId })
        return { runId }
      }
      if (method === 'agentRun.stop') return { ok: true }
      return {}
    },
    () => undefined
  )
  const single: PlanSpec = {
    version: 2,
    goal: 'Run one step',
    steps: [
      {
        id: 'only',
        title: 'Only step',
        instructions: 'Run.',
        acceptance: 'Done.',
        dependsOn: [],
        agent: 'PlanInspect'
      }
    ]
  }
  try {
    await coordinator.openSession(sessionId)
    const run = await coordinator.approved(sessionId, single)
    assert.equal(starts.length, 1)

    // Losing the watcher does not establish the child's status.
    agentRunCompletions.abandonSession(sessionId, 'Kernel session closed.')

    let state = await coordinator.get(sessionId, run.id)
    for (let attempt = 0; state?.status !== 'paused' && attempt < 100; attempt += 1) {
      await tick()
      state = await coordinator.get(sessionId, run.id)
    }
    assert.equal(state?.status, 'paused')
    assert.equal(state?.steps.only?.status, 'unknown')
    assert.equal(state?.steps.only?.attempts, 1)
    assert.deepEqual(state?.pause, { reason: 'unknown', stepId: 'only' })
    assert.equal(starts.length, 1, 'an abandoned child must not be retried')
    await assert.rejects(coordinator.approved(sessionId, single), /reconcile/i)
    const stop = await coordinator.stop(sessionId, run.id)
    assert.equal(stop.status, 'paused')
    agentRunCompletions.deliver(sessionId, { id: starts[0].runId, state: 'cancelled' })
    await eventually(
      () => readPlanRun(sessionId, run.id, agentDir)?.status === 'stopped',
      'confirmed stop after abandonment'
    )
  } finally {
    coordinator.closeSession(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('approved research steps retain their original question through dispatch, persistence, and main-agent continuation', async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-research-plan-'))
  const sessionId = 'research-plan-session'
  const question = 'Which genes met our prespecified threshold?'
  const marker = 'PRIVATE-INTERMEDIATE-DE-TABLE'
  const taskPrompts: string[] = []
  let blocked = false
  const specialist: AgentRunFn = async ({ task }) => {
    taskPrompts.push(task)
    const research = {
      subquestion: 'How many genes met the threshold?',
      answer: 'Zero of three evaluable genes met the threshold.',
      interpretation: 'There is no candidate list for ORA.',
      rationale: 'The requested screening is complete.',
      evidence: ['de/results.tsv']
    }
    return {
      text: `<phi_agent_result>${JSON.stringify({ status: blocked ? 'blocked' : 'completed', missingInputs: blocked ? ['donor mapping'] : [], research })}</phi_agent_result>\n${marker}`,
      toolCalls: 1
    }
  }
  const registry = new AgentRunRegistry()
  registry.subscribe({
    onFinish: (run) => {
      agentRunCompletions.deliver(sessionId, run)
    }
  })
  sessions.set(sessionId, {
    agentRuns: registry,
    agentRunners: new Map([['PlanStep', specialist]]),
    agentDir,
    result: {} as SessionEntry['result']
  })
  const coordinator = new KernelPlanCoordinator(
    agentDir,
    async (method, params) => {
      assert.equal(method, 'agentRun.start')
      return startSessionAgentRun(params)
    },
    () => undefined
  )
  const broadcastPauses: Record<string, unknown>[] = []
  coordinator.bind({
    emitEvent: (_type: string, payload: Record<string, unknown>) => {
      if (
        payload.event === 'plan_run_updated' &&
        (payload.fullState as PlanRunState | undefined)?.status === 'paused'
      ) {
        broadcastPauses.push(payload)
      }
    }
  } as unknown as KernelProtocolCore)
  t.after(() => {
    coordinator.closeSession(sessionId)
    sessions.delete(sessionId)
    rmSync(agentDir, { recursive: true, force: true })
  })
  await coordinator.openSession(sessionId)
  const stage: PlanSpec = {
    version: 2,
    researchQuestion: question,
    goal: 'Evaluate the prespecified gene screen',
    steps: [
      {
        id: 'screen',
        title: 'Gene screen',
        instructions: 'Read the DE results.',
        acceptance: 'A count with evidence.',
        dependsOn: []
      }
    ]
  }
  await assert.rejects(
    coordinator.approved(sessionId, {
      ...stage,
      steps: [
        ...stage.steps,
        {
          id: 'ora',
          title: 'Check enrichment',
          instructions: 'Run ORA given a list of significant genes.',
          acceptance: 'Evidence for enriched pathways.',
          dependsOn: ['screen']
        }
      ]
    }),
    /one review stage/
  )
  assert.equal(taskPrompts.length, 0)
  assert.deepEqual(await coordinator.list(sessionId), [])
  const initial = await coordinator.approved(sessionId, stage)
  await eventually(
    () => readPlanRun(sessionId, initial.id, agentDir)?.status === 'completed',
    'stored research plan'
  )
  const saved = readPlanRun(sessionId, initial.id, agentDir)!
  assert.equal(saved.spec.researchQuestion, question)
  assert.equal(taskPrompts.length, 1)
  assert.ok(taskPrompts[0].includes(question))
  assert.match(taskPrompts[0], /waits for parent review/)
  const prompt = planRunContinuationPrompt([
    { type: 'plan_run_finished', runId: saved.id, state: saved }
  ])
  assert.ok(prompt.includes(question))
  assert.match(prompt, /Zero of three evaluable genes/)
  assert.match(prompt, /de\/results\.tsv/)
  assert.ok(!JSON.stringify(saved).includes(marker))
  assert.ok(!prompt.includes(marker))

  blocked = true
  const stalled = await coordinator.approved(sessionId, stage)
  await eventually(() => broadcastPauses.length > 0, 'actionable research pause broadcast')
  const paused = broadcastPauses[0].fullState as PlanRunState
  assert.equal(paused.id, stalled.id)
  assert.deepEqual(paused.pause, { reason: 'needs_input', stepId: 'screen' })
  assert.equal(paused.steps.screen.attempts, 1)
  assert.ok(!JSON.stringify(broadcastPauses).includes(marker))
})
