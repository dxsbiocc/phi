import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'

import {
  createHostJobClient,
  WRAPPER_JOB_HOST_METHODS,
  type ScopedWrapperJobClient,
  type WrapperJobCancelScopeInput,
  type WrapperJobStartInput
} from '../src/main/agent/wrappers/composition/job-host-client'
import {
  createWrapperJobHostScope,
  wrapperJobHostHandlers
} from '../src/main/agent/wrappers/composition/job-host-handlers'
import { WrapperJobManager } from '../src/main/agent/wrappers/composition/job-manager'
import { readWrapperRun } from '../src/main/agent/wrappers/store'
import type { ResolvedRemoteTarget } from '../src/main/agent/wrappers/remote-connection-resolver'
import { registerPlanRunIpc, type KernelPlanRunIpcOperations } from '../src/main/ipc/plan-run-ipc'
import { IPC } from '../src/shared/ipcChannels'
import type { PlanRunState } from '../src/shared/planRunTypes'
import type { WrapperRun } from '../src/main/agent/wrappers/types'
import { createLocalShellSession, installSetsidShim } from './helpers/localShellSession'
import { FIXTURE_GFF, WRAPPER_ID, withSandbox, type Sandbox } from './helpers/wrapperSandbox'

function createRemoteEnv(): {
  remoteRoot: string
  resolved: ResolvedRemoteTarget
  cleanup: () => void
} {
  const restore = installSetsidShim(mkdtempSync(join(tmpdir(), 'phi-stop-shim-')))
  const remoteRoot = mkdtempSync(join(tmpdir(), 'phi-stop-remote-'))
  const session = createLocalShellSession(remoteRoot)
  const resolved: ResolvedRemoteTarget = {
    target: {
      connection: { host: 'login.hpc.test' },
      workspaceRoot: remoteRoot,
      hpc: {
        scheduler: 'local',
        runtime: 'singularity',
        nextflowBin: process.env.NEXTFLOW_BIN,
        remoteCacheRoot: join(remoteRoot, 'cache')
      },
      connectImpl: async () => session,
      pollIntervalMs: 30,
      skipPreflight: true
    },
    connectionId: 'conn-1',
    projectId: 'proj-1',
    hostProfileId: 'host-a'
  }
  return {
    remoteRoot,
    resolved,
    cleanup: () => {
      restore()
      rmSync(remoteRoot, { recursive: true, force: true })
    }
  }
}

function createManager(
  sb: Sandbox,
  extra: ConstructorParameters<typeof WrapperJobManager>[0] = {}
): WrapperJobManager {
  return new WrapperJobManager({
    agentDir: () => sb.agentDir,
    progressThrottleMs: 0,
    killGraceMs: 250,
    maxConcurrent: 6,
    maxRemoteConcurrent: 6,
    ...extra
  })
}

test('WrapperJobManager.cancelScope cancels local and remote jobs for a session while sparing other sessions', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const remote = createRemoteEnv()
    const m = createManager(sb, { resolveRemoteTarget: () => remote.resolved })
    try {
      const localA = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: join(sb.outdir, 'local-a') },
        profile: 'docker',
        originSessionId: 'runtime-a1'
      })
      const remoteA = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: 'tests/data/genome.gff3', outdir: 'results-a' },
        target: 'remote',
        originSessionId: 'runtime-a2'
      })
      const localB = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: join(sb.outdir, 'local-b') },
        profile: 'docker',
        originSessionId: 'runtime-b'
      })
      assert.equal(localA.ok, true)
      assert.equal(remoteA.ok, true)
      assert.equal(localB.ok, true)

      const sessionOwners = new Map([
        ['runtime-a1', 'phi-a'],
        ['runtime-a2', 'phi-a'],
        ['runtime-b', 'phi-b']
      ])
      const { cancelledRunIds } = await m.cancelScope({
        matchesOriginSession: (originId) => sessionOwners.get(originId) === 'phi-a'
      })
      assert.deepEqual(
        [...cancelledRunIds].sort(),
        [localA.status.runId, remoteA.status.runId].sort()
      )

      const [doneLocalA, doneRemoteA] = await Promise.all([
        m.wait(localA.status.runId, 15_000),
        m.wait(remoteA.status.runId, 15_000)
      ])
      assert.equal(doneLocalA?.state, 'cancelled')
      assert.equal(doneRemoteA?.state, 'cancelled')

      // Session B's live wrapper job must remain running.
      assert.equal(m.statusSync(localB.status.runId)?.state, 'running')

      await m.cancel(localB.status.runId)
      await m.wait(localB.status.runId, 10_000)
    } finally {
      m.shutdown()
      remote.cleanup()
    }
  })
})

test('WrapperJobManager.cancelScope with agentRunId cancels only that agent run and preserves siblings', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = createManager(sb)
    try {
      const step1 = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: join(sb.outdir, 'step-1') },
        profile: 'docker',
        originSessionId: 'runtime-shared',
        originAgentRunId: 'agent-run-1'
      })
      const step2 = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: join(sb.outdir, 'step-2') },
        profile: 'docker',
        originSessionId: 'runtime-shared',
        originAgentRunId: 'agent-run-2'
      })
      const mainJob = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: join(sb.outdir, 'main') },
        profile: 'docker',
        originSessionId: 'runtime-shared'
      })
      assert.equal(step1.ok, true)
      assert.equal(step2.ok, true)
      assert.equal(mainJob.ok, true)

      assert.equal(readWrapperRun(step1.status.runId, sb.agentDir)?.originAgentRunId, 'agent-run-1')
      assert.equal(readWrapperRun(step2.status.runId, sb.agentDir)?.originAgentRunId, 'agent-run-2')
      assert.equal(readWrapperRun(mainJob.status.runId, sb.agentDir)?.originAgentRunId, undefined)

      const { cancelledRunIds } = await m.cancelScope({
        originSessionId: 'runtime-shared',
        agentRunId: 'agent-run-1'
      })
      assert.deepEqual(cancelledRunIds, [step1.status.runId])

      const doneStep1 = await m.wait(step1.status.runId, 10_000)
      assert.equal(doneStep1?.state, 'cancelled')
      assert.equal(m.statusSync(step2.status.runId)?.state, 'running')
      assert.equal(m.statusSync(mainJob.status.runId)?.state, 'running')

      await m.cancel(step2.status.runId)
      await m.cancel(mainJob.status.runId)
      await Promise.all([m.wait(step2.status.runId, 10_000), m.wait(mainJob.status.runId, 10_000)])
    } finally {
      m.shutdown()
    }
  })
})

test('WrapperJobManager.cancelScope never cancels anything for an empty scope', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = createManager(sb)
    try {
      const started = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: join(sb.outdir, 'empty-scope') },
        profile: 'docker',
        originSessionId: 'runtime-1',
        originAgentRunId: 'agent-1'
      })
      assert.equal(started.ok, true)

      assert.deepEqual(await m.cancelScope({}), { cancelledRunIds: [] })
      assert.deepEqual(await m.cancelScope({ originSessionId: '   ', agentRunId: '' }), {
        cancelledRunIds: []
      })
      assert.equal(m.statusSync(started.status.runId)?.state, 'running')

      await m.cancel(started.status.runId)
      await m.wait(started.status.runId, 10_000)
    } finally {
      m.shutdown()
    }
  })
})

test('wrapperJobHostHandlers forwards originAgentRunId on start and enforces scope on cancelScope', async () => {
  const startedInputs: WrapperJobStartInput[] = []
  const cancelScopeCalls: WrapperJobCancelScopeInput[] = []
  const client: ScopedWrapperJobClient = {
    start: async (input) => {
      startedInputs.push(input)
      return { ok: false, error: 'stub' }
    },
    status: async () => undefined,
    list: async () => [],
    cancel: async () => ({ ok: false, error: 'stub' }),
    wait: async () => undefined,
    cancelScope: async (scope) => {
      cancelScopeCalls.push(scope)
      return { cancelledRunIds: ['wrun_scoped'] }
    }
  }

  const controller = new AbortController()
  const handlers = wrapperJobHostHandlers(client, {
    scopeFor: (context) => {
      assert.equal(context?.originSessionId, 'trusted-runtime')
      return createWrapperJobHostScope({
        originSessionId: 'trusted-runtime',
        phiSessionId: 'phi-1',
        projectId: 'proj-1',
        hostProfileId: 'host-1',
        host: 'hpc',
        workspaceRoot: '/work',
        signal: controller.signal,
        assertCurrent: () => undefined,
        readRun: () => null as WrapperRun | null,
        resolveOrigin: () => ({ phiSessionId: 'phi-1' })
      })
    }
  })

  await handlers[WRAPPER_JOB_HOST_METHODS.start](
    { id: 'wrapper-1', overrides: {} },
    { originSessionId: 'trusted-runtime', agentRunId: 'agent-42' }
  )
  assert.equal(startedInputs[0]?.originSessionId, 'trusted-runtime')
  assert.equal(startedInputs[0]?.originAgentRunId, 'agent-42')

  const cancelled = await handlers[WRAPPER_JOB_HOST_METHODS.cancelScope](
    { agentRunId: 'agent-42' },
    { originSessionId: 'trusted-runtime' }
  )
  assert.deepEqual(cancelled, { cancelledRunIds: ['wrun_scoped'] })
  assert.deepEqual(cancelScopeCalls, [
    { originSessionId: 'trusted-runtime', agentRunId: 'agent-42' }
  ])

  await assert.rejects(
    async () =>
      handlers[WRAPPER_JOB_HOST_METHODS.cancelScope](
        { agentRunId: '   ' },
        { originSessionId: 'trusted-runtime' }
      ),
    /Invalid required parameter: agentRunId/
  )

  controller.abort(new Error('scope aborted'))
  await assert.rejects(
    async () =>
      handlers[WRAPPER_JOB_HOST_METHODS.cancelScope](
        { agentRunId: 'agent-42' },
        { originSessionId: 'trusted-runtime' }
      ),
    /scope aborted/
  )

  // Host client forwards cancelScope to wrappers.cancelScope with context.
  const hostRequests: Array<{ method: string; params: unknown; context: unknown }> = []
  const hostClient = createHostJobClient(
    async (method, params, context) => {
      hostRequests.push({ method, params, context })
      return { cancelledRunIds: ['wrun_1'] }
    },
    { originSessionId: 'runtime-x', agentRunId: 'agent-x' }
  )
  assert.deepEqual(await hostClient.cancelScope({ agentRunId: 'agent-x' }), {
    cancelledRunIds: ['wrun_1']
  })
  assert.deepEqual(hostRequests, [
    {
      method: 'wrappers.cancelScope',
      params: { agentRunId: 'agent-x' },
      context: { originSessionId: 'runtime-x', agentRunId: 'agent-x' }
    }
  ])
})

test('registerPlanRunIpc invokes onStopPlan when stopping a plan and isolates cleanup failures', async () => {
  type RegisteredHandler = Parameters<IpcMain['handle']>[1]
  const handlers = new Map<string, RegisteredHandler>()
  const stopPlanCalls: string[] = []
  const stoppedSessions: string[] = []
  let failCleanup = false

  const planRun: PlanRunState = {
    id: 'plan-run-1',
    sessionId: 'phi-plan-1',
    spec: { version: 2, goal: 'Run pipeline', steps: [] },
    status: 'stopped',
    steps: {},
    replans: 0,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z'
  }
  const operations = {
    list: async () => [],
    get: async () => null,
    stop: async (runId: string) => {
      stopPlanCalls.push(runId)
      return planRun
    },
    retryStep: async () => planRun,
    skipStep: async () => planRun,
    requestReplan: async () => ({ requestId: 'req-1', runId: 'plan-run-1', prompt: '' }),
    cancelReplan: async () => true
  } as KernelPlanRunIpcOperations

  registerPlanRunIpc({
    ipcMain: { handle: (channel, listener) => void handlers.set(channel, listener) },
    kernelPlanRuns: (sessionId) => (sessionId === 'phi-plan-1' ? operations : undefined),
    onStopPlan: async (phiSessionId) => {
      stoppedSessions.push(phiSessionId)
      if (failCleanup) throw new Error('cleanup failed')
    }
  })

  const stopHandler = handlers.get(IPC.planRuns.stop)
  assert.ok(stopHandler)

  const stopped = await stopHandler({} as IpcMainInvokeEvent, {
    phiSessionId: 'phi-plan-1',
    runId: 'plan-run-1'
  })
  assert.deepEqual(stopped, planRun)
  assert.deepEqual(stopPlanCalls, ['plan-run-1'])
  assert.deepEqual(stoppedSessions, ['phi-plan-1'])

  // A failure inside onStopPlan must not prevent IPC.planRuns.stop from completing.
  failCleanup = true
  const stoppedAgain = await stopHandler({} as IpcMainInvokeEvent, {
    phiSessionId: 'phi-plan-1',
    runId: 'plan-run-1'
  })
  assert.deepEqual(stoppedAgain, planRun)
  assert.deepEqual(stoppedSessions, ['phi-plan-1', 'phi-plan-1'])

  // Unloaded session rejects without invoking onStopPlan.
  await assert.rejects(
    async () =>
      stopHandler({} as IpcMainInvokeEvent, {
        phiSessionId: 'unloaded-session',
        runId: 'plan-run-1'
      }),
    /内核计划会话当前未加载/u
  )
  assert.deepEqual(stoppedSessions, ['phi-plan-1', 'phi-plan-1'])
})
