import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  PHI_KERNEL_PROTOCOL_VERSION,
  type JsonValue,
  type KernelEventFrame
} from '../src/shared/kernel-protocol'
import { decideToolPolicy, type ToolPolicySnapshot } from '../src/shared/tool-policy'
import { KernelClientError } from '../src/main/agent/engine/kernel-client'
import {
  KernelSessionFactory,
  type KernelSessionClient,
  type KernelSessionConnection
} from '../src/main/agent/engine/kernel-session-factory'
import { classifyKernelApprovalDeliveryError } from '../src/main/agent/engine/kernel-session-policy'
import { reopenHostSessionsForFactory } from '../src/main/agent/engine/kernel-session-reopen'
import {
  createSessionBinding,
  enqueueEarlySessionEvent
} from '../src/main/agent/engine/kernel-session-support'
import { RoutedApprovalCoordinator } from '../src/main/agent/engine/routed-host-registry'
import {
  SessionRoutingEngine,
  type ApprovalDeliveryOutcome,
  type RoutedSessionDriver,
  type RoutedSessionSink
} from '../src/main/agent/engine/session-routing-engine'
import type { PhiEngine, PhiSessionCreateParams } from '../src/main/agent/engine/types'
import { projectToolBoundaryDecision } from '../src/main/agent/engine/phi-extension'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

test.after(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const electronMockUrl = 'phi-test:batch-a2-adversarial-electron'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: electronMockUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url !== electronMockUrl) {
      return nextLoad(url, context)
    }
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        const state = { focusedWindow: null, windows: [] };
        export const BrowserWindow = {
          getFocusedWindow() { return state.focusedWindow; },
          getAllWindows() { return state.windows; }
        };
        export const app = {
          getPath() { return ${JSON.stringify(tmpdir())}; }
        };
        export const dialog = {};
      `
    }
  }
})

class FakeWebContents extends EventEmitter {
  readonly sent: Array<{ channel: string; payload: unknown }> = []
  isDestroyed(): boolean {
    return false
  }
  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
}

class FakeWindow extends EventEmitter {
  readonly webContents = new FakeWebContents()
  isDestroyed(): boolean {
    return false
  }
}

const { createApprovalExtension, resolveToolApproval } =
  await import('../src/main/agent/tool-approval')

function createLegacyStubEngine(): PhiEngine {
  return {
    models: {} as PhiEngine['models'],
    decisions: {} as PhiEngine['decisions'],
    resources: {} as PhiEngine['resources'],
    mcp: {} as PhiEngine['mcp'],
    memory: {} as PhiEngine['memory'],
    settings: {} as PhiEngine['settings'],
    host: { register: () => () => undefined },
    sessions: {
      create: async () => {
        throw new Error('unused')
      },
      prompt: async () => {
        throw new Error('unused')
      },
      abort: async () => {
        throw new Error('unused')
      },
      dispose: async () => undefined,
      has: () => false,
      setModel: async () => {
        throw new Error('unused')
      },
      setThinkingLevel: async () => {
        throw new Error('unused')
      },
      rename: async () => {
        throw new Error('unused')
      },
      contextUsage: async () => null,
      compact: async () => {
        throw new Error('unused')
      },
      setAutoCompactionSettings: async () => {
        throw new Error('unused')
      },
      enterPlanMode: async () => undefined,
      cancelPlanMode: async () => false
    },
    history: {
      list: async () => [],
      open: async () => ({}),
      fork: async () => {
        throw new Error('unused')
      },
      discardFork: async () => undefined,
      rename: async () => undefined
    },
    events: {
      onSessionEvent: () => () => undefined,
      onSessionState: () => () => undefined,
      onToolApproval: () => () => undefined,
      respondToolApproval: async () => undefined
    },
    agentRuns: {} as PhiEngine['agentRuns'],
    planRuns: {} as PhiEngine['planRuns'],
    shellJobs: {} as PhiEngine['shellJobs']
  }
}

function makeCreateParams(
  sessionId: string,
  cwd: string,
  agentDir: string
): PhiSessionCreateParams {
  return {
    sessionId,
    cwd,
    agentDir,
    model: { provider: 'openai', id: 'gpt-5', name: 'GPT-5' },
    sessionManager: { kind: 'persistent', cwd },
    enableToolApproval: true,
    projectBound: true
  }
}

function makeFakeHost(
  client: KernelSessionClient,
  kernelInstanceId: string
): {
  isCurrent: (candidate: KernelSessionClient) => boolean
  currentConnection: () => KernelSessionConnection
  currentWaiterSeq: () => number
  settleRunFromSnapshot: () => void
  settleSessionWaiters: () => void
} {
  return {
    isCurrent: (candidate: KernelSessionClient) => candidate === client,
    currentConnection: () => ({
      client,
      greeting: {
        protocol: PHI_KERNEL_PROTOCOL_VERSION,
        kernel: { version: 'test', ompVersion: 'test' },
        kernelInstanceId,
        controllerGeneration: 2,
        capabilities: [],
        lastSeq: 0,
        runtime: { home: '/home/test', agentDir: '/agent' }
      },
      close: async () => undefined
    }),
    currentWaiterSeq: () => 0,
    settleRunFromSnapshot: () => undefined,
    settleSessionWaiters: () => undefined
  }
}

// ============================================================================
// #1 [P0]: reopenSessionFull omits policySnapshot on sameInstance fallback
// ============================================================================

test('Fix #1 [P0]: reopenSessionFull omits policySnapshot when sameInstance falls back, so approval.respond runs BEFORE session.policy.set (while !sameInstance still attaches it)', async () => {
  const projectDir = makeTempDir('phi-fix1-proj-')
  const agentDir = makeTempDir('phi-fix1-agent-')

  // Part A: sameInstance === true, snapshot fails once with SESSION_NOT_FOUND -> reopenSessionFull fallback
  {
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = []
    let snapshotAttempts = 0
    const client: KernelSessionClient = {
      request: async (method, params) => {
        const rec = (params ?? {}) as Record<string, unknown>
        rpcLog.push({ method, params: rec })
        if (method === 'session.snapshot') {
          snapshotAttempts += 1
          if (snapshotAttempts === 1) {
            throw new KernelClientError({ code: 'SESSION_NOT_FOUND', message: 'not loaded' })
          }
          return {
            sessionId: 'ks-fix1-same',
            cwd: projectDir,
            messages: [],
            pendingApprovalIds: ['appr-fix1']
          }
        }
        if (method === 'session.open') {
          return { sessionId: 'ks-fix1-same' }
        }
        if (method === 'approval.respond') {
          return { accepted: true }
        }
        if (method === 'session.policy.set') {
          return { accepted: true, version: 2 }
        }
        return { ok: true }
      },
      subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
      onEvent: () => () => undefined,
      onClose: () => () => undefined,
      registerHostHandler: () => () => undefined
    }

    const host = makeFakeHost(client, 'inst-same')
    const binding = createSessionBinding({
      params: makeCreateParams('logical-fix1-same', projectDir, agentDir),
      kernelSessionId: 'ks-fix1-same',
      hostKey: `local:${agentDir}`,
      resources: {},
      sink: {
        event: () => undefined,
        state: () => undefined,
        reconcileApprovals: async (_info, deliver) => {
          assert.ok(deliver)
          const outcome = await deliver('appr-fix1', { block: true, reason: 'denied offline' })
          assert.equal(outcome.status, 'confirmed')
          return true
        }
      },
      connection: host.currentConnection()
    })

    await reopenHostSessionsForFactory({
      host: host as never,
      client,
      bindings: [binding],
      factoryOptions: {
        buildPolicySnapshot: () => ({
          version: 2,
          permissionMode: 'auto',
          projectRoot: projectDir,
          toolClassifications: {}
        })
      },
      options: { sameInstance: true, connection: host.currentConnection() }
    })

    const openCall = rpcLog.find((entry) => entry.method === 'session.open')
    assert.ok(openCall, 'session.open fallback must run')
    assert.equal(
      'policySnapshot' in openCall.params,
      false,
      'sameInstance fallback session.open MUST NOT carry policySnapshot before approval reconciliation'
    )
    const respondIdx = rpcLog.findIndex((entry) => entry.method === 'approval.respond')
    const policySetIdx = rpcLog.findIndex((entry) => entry.method === 'session.policy.set')
    assert.ok(respondIdx >= 0 && policySetIdx >= 0 && respondIdx < policySetIdx)
  }

  // Part B: sameInstance === false (restarted kernel) STILL attaches policySnapshot on session.open
  {
    const openCalls: Array<Record<string, unknown>> = []
    const client: KernelSessionClient = {
      request: async (method, params) => {
        if (method === 'session.open') {
          openCalls.push((params ?? {}) as Record<string, unknown>)
          return { sessionId: 'ks-fix1-fresh' }
        }
        if (method === 'session.snapshot') {
          return { sessionId: 'ks-fix1-fresh', cwd: projectDir, messages: [] }
        }
        if (method === 'session.policy.set') {
          return { accepted: true, version: 3 }
        }
        return { ok: true }
      },
      subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
      onEvent: () => () => undefined,
      onClose: () => () => undefined,
      registerHostHandler: () => () => undefined
    }
    const host = makeFakeHost(client, 'inst-fresh')
    const binding = createSessionBinding({
      params: makeCreateParams('logical-fix1-fresh', projectDir, agentDir),
      kernelSessionId: 'ks-fix1-fresh',
      hostKey: `local:${agentDir}`,
      resources: {},
      sink: { event: () => undefined, state: () => undefined },
      connection: host.currentConnection()
    })
    await reopenHostSessionsForFactory({
      host: host as never,
      client,
      bindings: [binding],
      factoryOptions: {
        buildPolicySnapshot: () => ({
          version: 2,
          permissionMode: 'auto',
          projectRoot: projectDir,
          toolClassifications: {}
        })
      },
      options: { sameInstance: false, connection: host.currentConnection() }
    })
    assert.equal(openCalls.length, 1)
    assert.equal(
      (openCalls[0].policySnapshot as { permissionMode?: string } | undefined)?.permissionMode,
      'auto'
    )
  }
})

// ============================================================================
// #2 [P0]: host_interrupted retires locally without poisoning reopen
// ============================================================================

test('Fix #2 [P0]: host_interrupted does not poison cancelledApprovals, so reopening the running kernel session surfaces its pending approval cleanly', async () => {
  const projectDir = makeTempDir('phi-fix2-proj-')
  const agentDir = makeTempDir('phi-fix2-agent-')

  let firstSink!: RoutedSessionSink
  let respondCalls = 0
  const engine = new SessionRoutingEngine(createLegacyStubEngine(), () => ({
    create: async (params, _signal, sink): Promise<RoutedSessionDriver> => {
      if (params.sessionId === 'logical-int-1') firstSink = sink
      sink.approval?.({ requestId: 'appr-int-1', toolName: 'write', input: { path: 'a.txt' } })
      return {
        isLive: true,
        state: () => ({ messages: [], cwd: projectDir }),
        prompt: async () => ({ messages: [], cwd: projectDir }),
        followUp: async () => ({ messages: [], cwd: projectDir }),
        contextUsage: async () => null,
        rename: async () => ({ messages: [], cwd: projectDir }),
        abort: async () => ({ messages: [], cwd: projectDir }),
        dispose: async () => undefined,
        respondToolApproval: async () => {
          respondCalls += 1
          return { status: 'confirmed' }
        }
      }
    }
  }))

  const cancelledEvents: unknown[] = []
  engine.events.onSessionEvent('logical-int-1', (event) => {
    if (event.type === 'interaction_cancelled') cancelledEvents.push(event)
  })
  await engine.sessions.create(makeCreateParams('logical-int-1', projectDir, agentDir))
  const received1: unknown[] = []
  engine.events.onToolApproval('logical-int-1', (req) => received1.push(req))
  assert.equal(received1.length, 1)

  // Host connection is interrupted (kernel unreachable, NOT confirmed cancelled on kernel)
  firstSink.interrupted?.(new Error('SSH tunnel dropped'))
  assert.equal(cancelledEvents.length, 1)

  // Late response from interrupted attachment skips safely
  await engine.events.respondToolApproval('appr-int-1', undefined)
  assert.equal(respondCalls, 0)

  // User reopens the still-running kernel session under a new logical session in the same engine
  await engine.sessions.create(makeCreateParams('logical-int-2', projectDir, agentDir))
  const received2: Array<{ requestId: string }> = []
  engine.events.onToolApproval('logical-int-2', (req) => {
    received2.push(req as { requestId: string })
  })
  assert.deepEqual(
    received2.map((entry) => entry.requestId),
    ['appr-int-1']
  )

  await engine.events.respondToolApproval('appr-int-1', undefined)
  assert.equal(respondCalls, 1)
})

// ============================================================================
// #3 [P1]: Deny clicked during syncReconnectedPolicySnapshot stale-version retry
// ============================================================================

test('Fix #3 [P1]: Deny queued during stale-version session.policy.set retry is reconciled BEFORE the retry policy push', async () => {
  const projectDir = makeTempDir('phi-fix3-proj-')
  const agentDir = makeTempDir('phi-fix3-agent-')

  let pendingDenyQueued = false
  let pendingDenyDelivered = false
  let policyVersion = 1
  const rpcOrder: Array<{ method: string; version?: number; decision?: string }> = []

  const client: KernelSessionClient = {
    request: async (method, params) => {
      const rec = (params ?? {}) as Record<string, unknown>
      if (method === 'session.snapshot') {
        return {
          sessionId: 'ks-fix3',
          cwd: projectDir,
          messages: [],
          pendingApprovalIds: ['appr-mid-sync']
        }
      }
      if (method === 'session.policy.set') {
        const snapshot = rec.snapshot as { version: number }
        rpcOrder.push({ method, version: snapshot.version })
        if (snapshot.version === 1) {
          // Simulate user clicking Deny while the first session.policy.set RTT is in flight!
          pendingDenyQueued = true
          // Kernel rejects stale version 1 (kernel is at version 5) -> triggers retry with v6!
          return { accepted: false, version: 5 }
        }
        return { accepted: true, version: snapshot.version }
      }
      if (method === 'approval.respond') {
        rpcOrder.push({ method, decision: String(rec.decision) })
        return { accepted: true }
      }
      return { ok: true }
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }

  const host = makeFakeHost(client, 'inst-fix3')
  const binding = createSessionBinding({
    params: makeCreateParams('logical-fix3', projectDir, agentDir),
    kernelSessionId: 'ks-fix3',
    hostKey: `local:${agentDir}`,
    resources: {},
    sink: {
      event: () => undefined,
      state: () => undefined,
      reconcileApprovals: async (_info, deliver) => {
        if (pendingDenyQueued && !pendingDenyDelivered) {
          pendingDenyDelivered = true
          assert.ok(deliver)
          const outcome = await deliver('appr-mid-sync', {
            block: true,
            reason: 'denied mid-sync'
          })
          assert.equal(outcome.status, 'confirmed')
        }
        return true
      }
    },
    connection: host.currentConnection()
  })

  await reopenHostSessionsForFactory({
    host: host as never,
    client,
    bindings: [binding],
    factoryOptions: {
      buildPolicySnapshot: () => ({
        version: policyVersion,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      }),
      currentPolicyVersion: () => policyVersion,
      advancePolicyVersionFloor: (_key, floor) => {
        if (floor > policyVersion) {
          policyVersion = floor
          return true
        }
        return false
      }
    },
    options: { sameInstance: true, connection: host.currentConnection() }
  })

  assert.deepEqual(rpcOrder, [
    { method: 'session.policy.set', version: 1 },
    { method: 'approval.respond', decision: 'denied' },
    { method: 'session.policy.set', version: 6 }
  ])
})

// ============================================================================
// #4 [P1]: applyDeliveryOutcome must not poison settledApprovals on transient / local detach
// ============================================================================

test('Fix #4 [P1]: transient or local-detach outcome settling after retireSession does NOT poison settledApprovals on reopen', async () => {
  const projectDir = makeTempDir('phi-fix4-proj-')
  const agentDir = makeTempDir('phi-fix4-agent-')

  for (const lateOutcome of [
    { status: 'transient', reason: 'transport closed' } satisfies ApprovalDeliveryOutcome,
    {
      status: 'terminal',
      code: 'CANCELLED',
      reason: 'session_disposed_or_interrupted'
    } satisfies ApprovalDeliveryOutcome
  ]) {
    let releaseFirstRespond!: (outcome: ApprovalDeliveryOutcome) => void
    let secondRespondCalls = 0

    const engine = new SessionRoutingEngine(createLegacyStubEngine(), () => ({
      create: async (params, _signal, sink): Promise<RoutedSessionDriver> => {
        sink.approval?.({ requestId: 'appr-ret-late', toolName: 'write', input: {} })
        return {
          isLive: true,
          state: () => ({ messages: [], cwd: projectDir }),
          prompt: async () => ({ messages: [], cwd: projectDir }),
          followUp: async () => ({ messages: [], cwd: projectDir }),
          contextUsage: async () => null,
          rename: async () => ({ messages: [], cwd: projectDir }),
          abort: async () => ({ messages: [], cwd: projectDir }),
          dispose: async () => undefined,
          respondToolApproval: async () => {
            if (params.sessionId === 'logical-ret-1') {
              return new Promise<ApprovalDeliveryOutcome>((resolve) => {
                releaseFirstRespond = resolve
              })
            }
            secondRespondCalls += 1
            return { status: 'confirmed' }
          }
        }
      }
    }))

    await engine.sessions.create(makeCreateParams('logical-ret-1', projectDir, agentDir))
    engine.events.onToolApproval('logical-ret-1', () => undefined)

    // Start in-flight respond(), then retire/dispose L1 BEFORE respond() settles
    const respondPromise = engine.events.respondToolApproval('appr-ret-late', undefined)
    await engine.sessions.dispose({ sessionId: 'logical-ret-1' })

    // Now the stale in-flight respond() resolves with transient / local-detach outcome
    releaseFirstRespond(lateOutcome)
    await respondPromise

    // Reopen the same running kernel session under L2 -> MUST still receive appr-ret-late!
    await engine.sessions.create(makeCreateParams('logical-ret-2', projectDir, agentDir))
    const received2: Array<{ requestId: string }> = []
    engine.events.onToolApproval('logical-ret-2', (req) => {
      received2.push(req as { requestId: string })
    })
    assert.deepEqual(
      received2.map((entry) => entry.requestId),
      ['appr-ret-late']
    )

    await engine.events.respondToolApproval('appr-ret-late', undefined)
    assert.equal(secondRespondCalls, 1)
  }
})

// ============================================================================
// #5 [P1]: Cross-session buffer theft prevented when L2 takes over approvalId
// ============================================================================

test('Fix #5 [P1]: onApproval evicts stale buffer from previous owner L1 and flushBufferedApprovals verifies ownerRecord.sessionId', () => {
  const coordinator = new RoutedApprovalCoordinator(
    () => ({ retired: false }),
    () => undefined,
    () => new Error('unknown'),
    () => new Error('missing')
  )

  // L1 receives appr-steal before any listener registers on L1 -> buffered on L1
  coordinator.deliverOrBufferApproval(
    'L1',
    'appr-steal',
    { requestId: 'appr-steal', from: 'L1' },
    undefined
  )

  // L2 takes over appr-steal before L1 attaches a listener -> L1 buffer must be cleared!
  coordinator.deliverOrBufferApproval(
    'L2',
    'appr-steal',
    { requestId: 'appr-steal', from: 'L2' },
    undefined
  )

  // L1 attaches listener -> must receive 0 (cannot steal L2's approval or flip delivered=true!)
  const l1Received: unknown[] = []
  coordinator.flushBufferedApprovals('L1', (req) => l1Received.push(req))
  assert.equal(l1Received.length, 0)

  // L2 attaches listener -> receives appr-steal exactly once!
  const l2Received: unknown[] = []
  coordinator.flushBufferedApprovals('L2', (req) => l2Received.push(req))
  assert.deepEqual(l2Received, [{ requestId: 'appr-steal', from: 'L2' }])
})

// ============================================================================
// #6 [P1]: Legacy protocolMinor < 5 allows known read-only Phi tools & gates unknown/mutating
// ============================================================================

test('Fix #6 [P1]: legacy createApprovalExtension allows known read-only Phi custom tools and still fails closed on mutating/unknown tools', async () => {
  const window = new FakeWindow()
  const extension = createApprovalExtension({
    shouldGate: () => true,
    getWindow: () => window as never,
    getContext: () => ({ sessionId: 'sess-legacy', runId: 'run-legacy', cwd: '/workspace/demo' })
  })

  let handler!: (
    event: { toolName: string; input: Record<string, unknown> },
    ctx: object
  ) => Promise<unknown>
  const factory = typeof extension === 'function' ? extension : extension.factory
  await factory({
    on(eventName: string, fn: unknown) {
      if (eventName === 'tool_call') handler = fn as typeof handler
    }
  })

  // Known read-only Phi custom tools must NOT spuriously prompt on legacy kernels
  for (const readOnlyPhiTool of [
    'ask_user_question',
    'capability_search',
    'propose_plan_steps',
    'retry_plan_step',
    'check_environment',
    'enter_plan_mode',
    'inspect_dataset',
    'present_files',
    'render_blocks',
    'lib_list',
    'lib_find',
    'agent_status',
    'env_diagnose',
    'palette_suggest',
    'resource_search',
    'notebook_read',
    'wrapper_search'
  ]) {
    const result = await handler({ toolName: readOnlyPhiTool, input: {} }, {})
    assert.equal(result, undefined, `${readOnlyPhiTool} should not prompt on legacy minor < 5`)
  }
  assert.equal(window.webContents.sent.length, 0)

  // Mutating and unknown tools MUST still prompt (fail closed) on legacy kernels
  for (const gatedTool of [
    'ast_edit',
    'lib_save',
    'notebook_run_cell',
    'notebook_exec',
    'notebook_run_all',
    'wrapper_run',
    'future_mutator'
  ]) {
    const beforeCount = window.webContents.sent.length
    const pending = handler({ toolName: gatedTool, input: {} }, {})
    assert.equal(
      window.webContents.sent.length,
      beforeCount + 1,
      `${gatedTool} must prompt on legacy minor < 5`
    )
    const sent = window.webContents.sent.at(-1)!.payload as { requestId: string }
    assert.equal(resolveToolApproval(sent.requestId, false, window.webContents), true)
    const outcome = (await pending) as { block?: boolean }
    assert.equal(outcome?.block, true)
  }
})

// ============================================================================
// #7 [P1]: `find` outside-project boundary in project-boundary.ts & outside-project.ts
// ============================================================================

test('Fix #7 [P1]: find targeting outside-project path is gated by projectToolBoundaryDecision and respects read-only outside-project grants', () => {
  const projectDir = makeTempDir('phi-fix7-proj-')
  const outsideDir = makeTempDir('phi-fix7-outside-')

  // Inside project -> allowed
  assert.deepEqual(
    projectToolBoundaryDecision(projectDir, 'find', {
      query: 'foo',
      path: join(projectDir, 'src')
    }),
    { allowed: true }
  )

  // Outside project (/etc) -> approvable denial
  const etcDecision = projectToolBoundaryDecision(projectDir, 'find', {
    query: 'root',
    path: '/etc'
  })
  assert.equal(etcDecision.allowed, false)
  if (!etcDecision.allowed) {
    assert.equal(etcDecision.approvable, true)
    assert.equal(etcDecision.outsidePath, '/etc')
  }

  // decideToolPolicy: outside-project find asks in auto without grant, allows with matching read-only grant
  const snapshotNoGrant: ToolPolicySnapshot = {
    version: 1,
    permissionMode: 'auto',
    projectRoot: projectDir,
    toolClassifications: {}
  }
  assert.deepEqual(
    decideToolPolicy(snapshotNoGrant, {
      toolName: 'find',
      input: { query: 'foo', path: outsideDir },
      outsideProject: outsideDir,
      cwd: projectDir
    }),
    { action: 'ask', kind: 'outside_project', reason: 'outside_project' }
  )

  const snapshotWithGrant: ToolPolicySnapshot = {
    ...snapshotNoGrant,
    outsideProjectGrants: [{ toolName: '*', directory: outsideDir, readOnly: true }]
  }
  assert.deepEqual(
    decideToolPolicy(snapshotWithGrant, {
      toolName: 'find',
      input: { query: 'foo', path: outsideDir },
      outsideProject: outsideDir,
      cwd: projectDir
    }),
    { action: 'allow', reason: 'outside_project_session_grant' }
  )
})

// ============================================================================
// #8 [P2]: reconcilingPromise await + raw socket error transient classification
// ============================================================================

test('Fix #8 [P2]: raw socket errors classify as transient and reconcileBeforePolicySync awaits in-progress reconcilingPromise', async () => {
  // Part A: raw socket error codes and messages classify as transient
  for (const error of [
    Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
    Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    Object.assign(new Error('IPC closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' }),
    Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    new Error('socket hang up')
  ]) {
    const outcome = classifyKernelApprovalDeliveryError(error, {
      isSessionInactive: false,
      isClientCurrent: true
    })
    assert.equal(outcome?.status, 'transient', `expected transient for ${error.message}`)
  }

  // Part B: reconcileBeforePolicySync awaits an already-running reconcilePendingDecision via reconcilingPromise
  let releaseReconcile!: (outcome: ApprovalDeliveryOutcome) => void
  let driverDeliverCalls = 0
  let isLive = false
  const driver: RoutedSessionDriver = {
    get isLive() {
      return isLive
    },
    state: () => ({ messages: [], cwd: '/proj' }),
    prompt: async () => ({ messages: [], cwd: '/proj' }),
    followUp: async () => ({ messages: [], cwd: '/proj' }),
    contextUsage: async () => null,
    rename: async () => ({ messages: [], cwd: '/proj' }),
    abort: async () => ({ messages: [], cwd: '/proj' }),
    dispose: async () => undefined,
    respondToolApproval: async () => {
      driverDeliverCalls += 1
      return new Promise<ApprovalDeliveryOutcome>((resolve) => {
        releaseReconcile = resolve
      })
    }
  }
  const coordinator = new RoutedApprovalCoordinator(
    () => ({ retired: false, driver }),
    () => undefined,
    () => new Error('unknown'),
    () => new Error('missing')
  )

  coordinator.onApproval('s1', 'appr-rec-1')
  // Deferred while driver is offline
  await coordinator.respond('appr-rec-1', { block: true, reason: 'denied' })

  // Trigger an in-progress reconcile via onReconnected
  isLive = true
  coordinator.onReconnected('s1', { sameInstance: true, protocolMinor: 5 })
  assert.equal(driverDeliverCalls, 1)

  // Now reconcileBeforePolicySync runs while pending.reconciling === true!
  let directDeliverCalls = 0
  const syncPromise = coordinator.reconcileBeforePolicySync(
    's1',
    { sameInstance: true, protocolMinor: 5 },
    async () => {
      directDeliverCalls += 1
      return { status: 'confirmed' }
    }
  )

  // Release the in-progress reconcile as confirmed
  releaseReconcile({ status: 'confirmed' })
  const settled = await syncPromise
  assert.equal(settled, true)
  assert.equal(directDeliverCalls, 0)
})

// ============================================================================
// #9 [P2]: earlyEvents 128-entry cap never drops approval lifecycle frames
// ============================================================================

test('Fix #9 [P2]: earlyEvents 128-entry cap preserves approval.requested and interaction.cancelled frames under high event volume', async () => {
  const projectDir = makeTempDir('phi-fix9-proj-')
  const agentDir = makeTempDir('phi-fix9-agent-')

  // Unit check on enqueueEarlySessionEvent
  const queue: Array<{ event: KernelEventFrame }> = []
  for (let i = 1; i <= 130; i += 1) {
    enqueueEarlySessionEvent(queue, {
      event: { kind: 'event', seq: i, type: 'session.event', sessionId: 'ks-cap', payload: {} }
    })
  }
  assert.equal(queue.length, 128)
  enqueueEarlySessionEvent(queue, {
    event: {
      kind: 'event',
      seq: 131,
      type: 'approval.requested',
      sessionId: 'ks-cap',
      payload: { approvalId: 'appr-cap-1', toolCallId: 'tc-1', toolName: 'write', input: {} }
    }
  })
  enqueueEarlySessionEvent(queue, {
    event: {
      kind: 'event',
      seq: 132,
      type: 'interaction.cancelled',
      sessionId: 'ks-cap',
      payload: { kind: 'approval', id: 'appr-cap-2', sessionId: 'ks-cap', reason: 'cancelled' }
    }
  })
  assert.equal(queue.length, 128)
  assert.equal(
    queue.some((entry) => entry.event.type === 'approval.requested'),
    true
  )
  assert.equal(
    queue.some((entry) => entry.event.type === 'interaction.cancelled'),
    true
  )

  // End-to-end check through KernelSessionFactory.create with >128 early events before session.open resolves
  let emitEvent!: (event: KernelEventFrame) => void
  let resolveOpen!: (value: JsonValue) => void

  const factory = new KernelSessionFactory({
    launchLocal: async (_params, context) => {
      const listeners = new Set<(event: KernelEventFrame) => void>()
      emitEvent = (event) => {
        for (const listener of listeners) listener(event)
      }
      const client: KernelSessionClient = {
        request: async (method) => {
          if (method === 'session.open') {
            return new Promise<JsonValue>((resolve) => {
              resolveOpen = resolve
            })
          }
          if (method === 'session.snapshot') {
            return { sessionId: 'ks-cap-e2e', cwd: projectDir, messages: [] }
          }
          if (method === 'session.policy.set') {
            return { accepted: true, version: 1 }
          }
          return { ok: true }
        },
        subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        onClose: () => () => undefined,
        registerHostHandler: () => () => undefined
      }
      context.configureClient?.(client)
      return {
        client,
        greeting: {
          protocol: PHI_KERNEL_PROTOCOL_VERSION,
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-cap',
          controllerGeneration: 1,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir }
        },
        close: async () => undefined
      }
    }
  })

  const receivedApprovals: Array<{ requestId: string }> = []
  const sessionJournal = join(agentDir, 'phi-kernel', 'sessions', 'ks-cap-e2e', 'journal.jsonl')
  const createPromise = factory.create(
    {
      ...makeCreateParams('logical-cap', projectDir, agentDir),
      sessionManager: { kind: 'open', cwd: projectDir, path: sessionJournal }
    },
    new AbortController().signal,
    {
      event: () => undefined,
      state: () => undefined,
      approval: (req) => receivedApprovals.push(req as { requestId: string })
    }
  )

  // Wait until session.open is in flight (pendingByHost is active, binding not yet registered)
  for (let i = 0; i < 40 && !resolveOpen; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(resolveOpen, 'session.open should be in flight')

  // Flood 135 noisy session.event frames before the approval.requested frame arrives!
  for (let i = 1; i <= 135; i += 1) {
    emitEvent({
      kind: 'event',
      seq: i,
      type: 'session.event',
      sessionId: 'ks-cap-e2e',
      payload: { type: 'noop', index: i }
    })
  }
  emitEvent({
    kind: 'event',
    seq: 136,
    type: 'approval.requested',
    sessionId: 'ks-cap-e2e',
    payload: {
      approvalId: 'appr-after-flood',
      toolCallId: 'tc-flood',
      toolName: 'write',
      input: {}
    }
  })

  resolveOpen({ sessionId: 'ks-cap-e2e' })
  await createPromise
  await factory.stop()

  assert.deepEqual(
    receivedApprovals.map((entry) => entry.requestId),
    ['appr-after-flood']
  )
})
