import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import {
  PHI_KERNEL_PROTOCOL_VERSION,
  TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR
} from '../src/shared/kernel-protocol'
import { IPC } from '../src/shared/ipcChannels'
import type { ToolPolicySnapshot } from '../src/shared/tool-policy'
import { KernelExecutionHost } from '../src/main/agent/engine/kernel-execution-host'
import { KernelRoutedSessionDriver } from '../src/main/agent/engine/kernel-routed-session-driver'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import { pushPolicySnapshotWithRetry } from '../src/main/agent/engine/kernel-session-policy'
import type {
  KernelSessionClient,
  KernelSessionConnection,
  SessionBinding
} from '../src/main/agent/engine/kernel-session-support'
import {
  SessionRoutingEngine,
  type RoutedSessionDriver,
  type RoutedSessionFactory
} from '../src/main/agent/engine/session-routing-engine'
import type {
  PhiEngine,
  PhiSessionCreateParams,
  WorkerSessionState
} from '../src/main/agent/engine/types'
import { SessionKeyRegistry } from '../src/main/app-state/session-key-registry'
import { SessionPreferences } from '../src/main/app-state/session-preferences'
import { SessionState } from '../src/main/app-state/session-state'

const electronMockUrl = 'phi-test:session-policy-sync-electron'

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
        export const __electronMock = {
          reset() { state.focusedWindow = null; state.windows = []; },
          setFocusedWindow(win) { state.focusedWindow = win; }
        };
      `
    }
  }
})

class FakeWebContents extends EventEmitter {
  destroyed = false
  readonly sent: Array<{ channel: string; payload: unknown }> = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
}

class FakeWindow extends EventEmitter {
  destroyed = false
  readonly webContents = new FakeWebContents()

  isDestroyed(): boolean {
    return this.destroyed
  }
}

const { __electronMock } = (await import('electron')) as unknown as {
  __electronMock: {
    reset: () => void
    setFocusedWindow: (window: FakeWindow | null) => void
  }
}

const {
  advancePolicySnapshotVersionFloor,
  buildSessionToolPolicySnapshot,
  currentPolicySnapshotVersion,
  nextPolicySnapshotVersion,
  pushProjectToolPolicy,
  pushSessionToolPolicy,
  registerLivePermissionModeResolver,
  registerLiveSessionIdentityResolver
} = await import('../src/main/agent/session/session-policy-snapshot')
const { getPhiEngine, installKernelSessionRouting } =
  await import('../src/main/agent/engine/in-process-engine')
const { clearSessionOutsideProjectGrants, requestRuntimeToolApproval, resolveToolApproval } =
  await import('../src/main/agent/tool-approval')
const { createPhiSession, deletePhiSession, updateSessionManifest } =
  await import('../src/main/agent/session/session-store')
const { phiOnlySessionPath } = await import('../src/main/agent/session/sessions')
const { registerSessionsIpc } = await import('../src/main/ipc/sessions-ipc')

const tempDirs: string[] = []
const createdPhiSessions: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCreateParams(overrides: Partial<PhiSessionCreateParams> = {}): PhiSessionCreateParams {
  const cwd = overrides.cwd ?? '/tmp/workspace'
  return {
    sessionId: 'runtime-default',
    cwd,
    agentDir: '/tmp/agent',
    model: { provider: 'openai', id: 'gpt-4o', api: 'openai-responses' },
    sessionManager: { kind: 'memory', cwd },
    enableToolApproval: true,
    ...overrides
  }
}

function makeWorkerState(overrides: Partial<WorkerSessionState> = {}): WorkerSessionState {
  return {
    thinkingLevel: 'medium',
    messages: [],
    ...overrides
  }
}

function makeSnapshot(
  version: number,
  permissionMode: 'ask' | 'auto' | 'full'
): ToolPolicySnapshot {
  return {
    version,
    permissionMode,
    projectRoot: '/tmp/workspace',
    toolClassifications: { read: 'read', bash: 'exec' }
  }
}

function makeStubLegacyEngine(): PhiEngine {
  return {
    sessions: {} as PhiEngine['sessions'],
    history: {} as PhiEngine['history'],
    events: {
      onSessionEvent: () => () => undefined,
      onSessionState: () => () => undefined,
      onToolApproval: () => () => undefined,
      respondToolApproval: async () => undefined
    },
    models: {} as PhiEngine['models'],
    decisions: {} as PhiEngine['decisions'],
    resources: {} as PhiEngine['resources'],
    mcp: {} as PhiEngine['mcp'],
    memory: {} as PhiEngine['memory'],
    settings: {} as PhiEngine['settings'],
    host: {
      registerHandler: () => () => undefined
    },
    stop: async () => undefined
  }
}

async function recordOutsideProjectGrant(
  sessionId: string,
  cwd: string,
  outsideFilePath: string
): Promise<void> {
  const win = new FakeWindow()
  __electronMock.setFocusedWindow(win)
  const controller = new AbortController()
  const requestId = `grant-${sessionId}-${Math.random().toString(36).slice(2)}`
  const pending = requestRuntimeToolApproval(
    {
      requestId,
      sessionId,
      runId: 'run-1',
      cwd,
      toolName: 'read',
      summary: `read ${outsideFilePath}`,
      outsideProject: {
        path: outsideFilePath,
        readOnly: true
      }
    },
    controller.signal,
    () => win as never
  )
  await Promise.resolve()
  const resolved = resolveToolApproval(requestId, true, win.webContents as never, {
    alwaysAllowInSession: true
  })
  assert.equal(resolved, true)
  assert.equal(await pending, 'approved')
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  while (createdPhiSessions.length > 0) {
    const id = createdPhiSessions.pop()!
    clearSessionOutsideProjectGrants(id)
    try {
      deletePhiSession(id)
    } catch {
      // Ignore already-deleted temp sessions.
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  __electronMock.reset()
})

test('Bug 1a: pushPolicySnapshotWithRetry retries exact-version collision, advances floor, and skips stale out-of-order pushes', async () => {
  const versionKey = `bug1a-${Date.now()}`
  const params = makeCreateParams({ sessionId: versionKey, phiSessionId: versionKey })

  // Simulate Desktop restart where Kernel is already at v2 ('auto') and Desktop has just issued v1 then v2 ('ask').
  assert.equal(nextPolicySnapshotVersion(versionKey), 1)
  assert.equal(nextPolicySnapshotVersion(versionKey), 2)
  assert.equal(currentPolicySnapshotVersion(versionKey), 2)

  const sentSnapshots: ToolPolicySnapshot[] = []
  let kernelVersion = 2
  const client: KernelSessionClient = {
    async request(method, rawParams) {
      assert.equal(method, 'session.policy.set')
      const snapshot = (rawParams as { snapshot: ToolPolicySnapshot }).snapshot
      sentSnapshots.push(snapshot)
      if (snapshot.version <= kernelVersion) {
        return { accepted: false, version: kernelVersion }
      }
      kernelVersion = snapshot.version
      return { accepted: true, version: kernelVersion }
    },
    subscribe: async () => ({}),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }

  // rebuildSnapshot returns a snapshot with version <= 2 so fallback `{ ...rebuilt, version: firstOutcome.version + 1 }` is exercised.
  const outcome = await pushPolicySnapshotWithRetry({
    client,
    kernelSessionId: 'ks-bug1a',
    logicalSessionId: versionKey,
    params,
    protocolMinor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
    factoryOptions: {
      currentPolicyVersion: currentPolicySnapshotVersion,
      advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
    },
    initialSnapshot: makeSnapshot(2, 'ask'),
    rebuildSnapshot: () => makeSnapshot(2, 'ask')
  })

  assert.deepEqual(outcome, { accepted: true, version: 3 })
  assert.deepEqual(
    sentSnapshots.map((s) => s.version),
    [2, 3]
  )
  // Desktop's floor MUST have been advanced to 3 so the next push does not collide with v3.
  assert.equal(currentPolicySnapshotVersion(versionKey), 3)
  assert.equal(nextPolicySnapshotVersion(versionKey), 4)

  // Now simulate an out-of-order stale push (v1) when Desktop floor is already 4 and Kernel is at v1 or v3.
  sentSnapshots.length = 0
  kernelVersion = 3
  const staleOutcome = await pushPolicySnapshotWithRetry({
    client,
    kernelSessionId: 'ks-bug1a',
    logicalSessionId: versionKey,
    params,
    protocolMinor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
    factoryOptions: {
      currentPolicyVersion: currentPolicySnapshotVersion,
      advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
    },
    initialSnapshot: makeSnapshot(1, 'auto'),
    rebuildSnapshot: () => makeSnapshot(5, 'ask')
  })

  assert.deepEqual(staleOutcome, { accepted: false, version: 3 })
  assert.equal(sentSnapshots.length, 1, 'stale out-of-order push must not retry')

  // Exact collision on a stale snapshot (firstSnapshot.version === firstOutcome.version === 1 < previousFloor 4) must also NOT retry.
  sentSnapshots.length = 0
  kernelVersion = 1
  const staleExactOutcome = await pushPolicySnapshotWithRetry({
    client,
    kernelSessionId: 'ks-bug1a',
    logicalSessionId: versionKey,
    params,
    protocolMinor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
    factoryOptions: {
      currentPolicyVersion: currentPolicySnapshotVersion,
      advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
    },
    initialSnapshot: makeSnapshot(1, 'auto'),
    rebuildSnapshot: () => makeSnapshot(5, 'ask')
  })

  assert.deepEqual(staleExactOutcome, { accepted: false, version: 1 })
  assert.equal(sentSnapshots.length, 1, 'stale exact-version push below local floor must not retry')
})

test('Bug 1b: KernelRoutedSessionDriver.setToolPolicy retries exact-version collision, advances floor, and ignores stale pushes', async () => {
  const versionKey = `bug1b-${Date.now()}`
  const params = makeCreateParams({ sessionId: versionKey, phiSessionId: versionKey })

  const sentSnapshots: ToolPolicySnapshot[] = []
  let kernelVersion = 2
  const fakeClient: KernelSessionClient = {
    async request(method, rawParams) {
      assert.equal(method, 'session.policy.set')
      const snapshot = (rawParams as { snapshot: ToolPolicySnapshot }).snapshot
      sentSnapshots.push(snapshot)
      if (snapshot.version <= kernelVersion) {
        return { accepted: false, version: kernelVersion }
      }
      kernelVersion = snapshot.version
      return { accepted: true, version: kernelVersion }
    },
    subscribe: async () => ({}),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }
  const connection: KernelSessionConnection = {
    client: fakeClient,
    greeting: {
      protocol: {
        major: PHI_KERNEL_PROTOCOL_VERSION.major,
        minor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR
      },
      kernelInstanceId: 'ki-bug1b',
      runtime: { agentDir: params.agentDir }
    } as KernelSessionConnection['greeting'],
    close: async () => undefined
  }

  const factory = new KernelSessionFactory({
    launchLocal: async () => connection,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
  })
  const host = new KernelExecutionHost('local:bug1b', factory, async () => connection)
  await host.client(params, new AbortController().signal)
  cleanups.push(() => host.close())

  const binding: SessionBinding = {
    logicalSessionId: versionKey,
    kernelSessionId: 'ks-bug1b',
    hostKey: 'local:bug1b',
    params,
    resources: {},
    sink: { event: () => undefined, state: () => undefined },
    protocolMinor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
    state: makeWorkerState(),
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map()
  }
  const driver = new KernelRoutedSessionDriver(factory, host, binding)

  // Advance Desktop floor to v2 to match Kernel's v2.
  assert.equal(nextPolicySnapshotVersion(versionKey), 1)
  assert.equal(nextPolicySnapshotVersion(versionKey), 2)

  // Exact-version collision (v2 === v2) without rebuild callback should retry as v3 and advance Desktop floor to v3.
  const collisionResult = await driver.setToolPolicy(makeSnapshot(2, 'ask'))
  assert.deepEqual(collisionResult, { accepted: true, version: 3 })
  assert.deepEqual(
    sentSnapshots.map((s) => s.version),
    [2, 3]
  )
  assert.equal(currentPolicySnapshotVersion(versionKey), 3)
  assert.equal(nextPolicySnapshotVersion(versionKey), 4)

  // Stale v1 push when Desktop floor is 4 and Kernel is at 3 (or 1) must NOT retry.
  sentSnapshots.length = 0
  kernelVersion = 3
  const staleResult = await driver.setToolPolicy(makeSnapshot(1, 'auto'))
  assert.deepEqual(staleResult, { accepted: false, version: 3 })
  assert.equal(sentSnapshots.length, 1)

  sentSnapshots.length = 0
  kernelVersion = 1
  const staleExactResult = await driver.setToolPolicy(makeSnapshot(1, 'auto'))
  assert.deepEqual(staleExactResult, { accepted: false, version: 1 })
  assert.equal(sentSnapshots.length, 1)
})

test('Bug 2: late-materialized phiSessionId resolves manifest mode, merges outside-project grants monotonically, and fixes pushSessionToolPolicy matching', async () => {
  const cwd = makeTempDir('phi-bug2-cwd-')
  const outsideA = makeTempDir('phi-bug2-out-a-')
  const outsideB = makeTempDir('phi-bug2-out-b-')
  const outsideShared = makeTempDir('phi-bug2-out-shared-')

  const logicalUnmaterialized = `runtime-unmat-${Date.now()}`
  const logicalMaterialized = `runtime-mat-${Date.now()}`

  const phiLate = createPhiSession({
    kind: 'project',
    projectId: 'proj-bug2-late',
    cwd,
    cwdRealPath: cwd,
    permissionMode: 'ask'
  }).manifest
  createdPhiSessions.push(phiLate.sessionId)
  const phiBound = createPhiSession({
    kind: 'project',
    projectId: 'proj-bug2-bound',
    cwd,
    cwdRealPath: cwd,
    permissionMode: 'ask'
  }).manifest
  createdPhiSessions.push(phiBound.sessionId)

  // Set up fake kernel client routed via SessionRoutingEngine so pushSessionToolPolicy / pushProjectToolPolicy exercise the real engine.
  const pushedByKernelSession = new Map<string, ToolPolicySnapshot[]>()
  let nextKernelIdx = 0
  const fakeClient: KernelSessionClient = {
    async request(method, rawParams, context) {
      if (method === 'session.create') {
        nextKernelIdx += 1
        return { sessionId: `ks-bug2-${nextKernelIdx}` }
      }
      if (method === 'session.snapshot') {
        return { isStreaming: false, thinkingLevel: 'medium', messages: [] }
      }
      if (method === 'session.policy.set') {
        const snapshot = (rawParams as { snapshot: ToolPolicySnapshot }).snapshot
        const ks = context?.sessionId ?? 'unknown'
        const list = pushedByKernelSession.get(ks) ?? []
        list.push(snapshot)
        pushedByKernelSession.set(ks, list)
        return { accepted: true, version: snapshot.version }
      }
      if (method === 'session.close') return {}
      return {}
    },
    subscribe: async () => ({}),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }
  const connection: KernelSessionConnection = {
    client: fakeClient,
    greeting: {
      protocol: {
        major: PHI_KERNEL_PROTOCOL_VERSION.major,
        minor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR
      },
      kernelInstanceId: 'ki-bug2',
      runtime: { agentDir: cwd }
    } as KernelSessionConnection['greeting'],
    close: async () => undefined
  }
  const uninstallRouting = installKernelSessionRouting({
    launchLocal: async () => connection,
    buildPolicySnapshot: buildSessionToolPolicySnapshot,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
  })
  cleanups.push(uninstallRouting)

  let identityStage: 'none' | 'fresh' | 'materialized' = 'none'
  const offIdentity = registerLiveSessionIdentityResolver((logicalSessionId) => {
    if (logicalSessionId === logicalUnmaterialized) {
      if (identityStage === 'none') return undefined
      if (identityStage === 'fresh') return { sessionKey: `fresh:${cwd}:0` }
      return {
        sessionKey: `path:${phiOnlySessionPath(phiLate.sessionId)}`,
        phiSessionId: phiLate.sessionId
      }
    }
    return undefined
  })
  cleanups.push(offIdentity)
  cleanups.push(() => clearSessionOutsideProjectGrants(logicalUnmaterialized))
  cleanups.push(() => clearSessionOutsideProjectGrants(phiLate.sessionId))

  const engine = getPhiEngine()
  await engine.sessions.create(
    makeCreateParams({ sessionId: logicalUnmaterialized, cwd, agentDir: cwd })
  )
  await engine.sessions.create(
    makeCreateParams({
      sessionId: logicalMaterialized,
      phiSessionId: phiBound.sessionId,
      cwd,
      agentDir: cwd
    })
  )
  cleanups.push(async () => {
    await engine.sessions.dispose({ sessionId: logicalUnmaterialized }).catch(() => undefined)
    await engine.sessions.dispose({ sessionId: logicalMaterialized }).catch(() => undefined)
  })

  // Before origin registration: fallback cwd push must match ONLY the unmaterialized session, NOT the bound Phi session sharing cwd!
  pushedByKernelSession.clear()
  await pushSessionToolPolicy('unmatched-fresh-key', { cwd })
  assert.equal(
    pushedByKernelSession.get('ks-bug2-1')?.length ?? 0,
    1,
    'unmaterialized session without origin should match fallback cwd'
  )
  assert.equal(
    pushedByKernelSession.get('ks-bug2-2')?.length ?? 0,
    0,
    'bound Phi session sharing cwd must not match fallback cwd'
  )

  // Once origin sessionKey is known, exact sessionKey matches while an unrelated sessionKey must NOT match via cwd fallback!
  identityStage = 'fresh'
  pushedByKernelSession.clear()
  await pushSessionToolPolicy('unmatched-fresh-key', { cwd })
  assert.equal(
    pushedByKernelSession.get('ks-bug2-1')?.length ?? 0,
    0,
    'session with known distinct sessionKey must not match unrelated key via cwd fallback'
  )
  await pushSessionToolPolicy(`fresh:${cwd}:0`, { cwd })
  assert.equal(
    pushedByKernelSession.get('ks-bug2-1')?.length ?? 0,
    1,
    'session with known sessionKey should match directly'
  )

  // Version before materialization
  const versionBefore = currentPolicySnapshotVersion(logicalUnmaterialized)
  assert.ok(versionBefore >= 2)

  // Now late-materialize the unmaterialized session and update its manifest + grants on BOTH logical and phi IDs.
  identityStage = 'materialized'
  updateSessionManifest(phiLate.sessionId, { permissionMode: 'full' })
  await recordOutsideProjectGrant(logicalUnmaterialized, cwd, join(outsideA, 'a.txt'))
  await recordOutsideProjectGrant(logicalUnmaterialized, cwd, join(outsideShared, 's1.txt'))
  await recordOutsideProjectGrant(phiLate.sessionId, cwd, join(outsideB, 'b.txt'))
  await recordOutsideProjectGrant(phiLate.sessionId, cwd, join(outsideShared, 's2.txt'))

  pushedByKernelSession.clear()
  await pushSessionToolPolicy(phiLate.sessionId)
  const latePushes = pushedByKernelSession.get('ks-bug2-1') ?? []
  assert.equal(
    latePushes.length,
    1,
    'pushSessionToolPolicy(phiId) must match late-materialized session'
  )
  const pushed = latePushes[0]
  assert.equal(
    pushed.permissionMode,
    'full',
    'manifest mode must be resolved via late-materialized phiSessionId'
  )
  assert.equal(
    pushed.version,
    versionBefore + 1,
    'versionKey must remain monotonic across late materialization'
  )
  const grantDirs = (pushed.outsideProjectGrants ?? []).map((g) => g.directory).sort()
  assert.equal(
    grantDirs.length,
    3,
    'outside-project grants from logical + phi IDs must merge and deduplicate'
  )
  assert.ok(grantDirs.some((d) => d.includes('phi-bug2-out-a-')))
  assert.ok(grantDirs.some((d) => d.includes('phi-bug2-out-b-')))
  assert.ok(grantDirs.some((d) => d.includes('phi-bug2-out-shared-')))

  // After late materialization, fallback cwd push with an unrelated ID must NOT match it anymore.
  pushedByKernelSession.clear()
  await pushSessionToolPolicy('unrelated-id', { cwd })
  assert.equal(pushedByKernelSession.get('ks-bug2-1')?.length ?? 0, 0)

  // pushProjectToolPolicy must also match the late-materialized session via its manifest projectId!
  pushedByKernelSession.clear()
  await pushProjectToolPolicy('proj-bug2-late')
  assert.equal(pushedByKernelSession.get('ks-bug2-1')?.length ?? 0, 1)
  assert.equal(pushedByKernelSession.get('ks-bug2-2')?.length ?? 0, 0)
})

test('Bug 3: policy update arriving while createRoutedSession is pending is queued and flushed right after owner.driver is installed', async () => {
  let resolveDriver!: (driver: RoutedSessionDriver) => void
  let signalCreateStarted!: () => void
  const createStarted = new Promise<void>((resolve) => {
    signalCreateStarted = resolve
  })

  const factory: RoutedSessionFactory = {
    create: async () => {
      signalCreateStarted()
      return new Promise<RoutedSessionDriver>((resolve) => {
        resolveDriver = resolve
      })
    }
  }
  const engine = new SessionRoutingEngine(makeStubLegacyEngine(), () => factory)
  const sessionId = `pending-race-${Date.now()}`
  const createPromise = engine.sessions.create(
    makeCreateParams({ sessionId, phiSessionId: 'phi-pending-race' })
  )

  await createStarted

  // Push a policy update while createRoutedSession is still awaiting factory.create (owner.pending active, owner.driver undefined).
  const capturedTargets: Array<{ logicalSessionId: string; kernelSessionId?: string }> = []
  const pushedSnapshots: ToolPolicySnapshot[] = []
  let liveMode: 'ask' | 'auto' = 'auto'

  await engine.pushToolPolicyForMatchingSessions(
    (target) => target.phiSessionId === 'phi-pending-race',
    (target) => {
      capturedTargets.push({
        logicalSessionId: target.logicalSessionId,
        kernelSessionId: target.kernelSessionId
      })
      return makeSnapshot(2, liveMode)
    }
  )

  // Nothing built yet because driver was not ready, only queued.
  assert.equal(capturedTargets.length, 0)

  // Change liveMode again before driver finishes to confirm rebuild runs freshly after driver install.
  liveMode = 'auto'
  const fakeDriver: RoutedSessionDriver = {
    isLive: true,
    kernelSessionId: () => 'ks-pending-race',
    state: () => makeWorkerState(),
    prompt: async () => makeWorkerState(),
    followUp: async () => makeWorkerState(),
    contextUsage: async () => null,
    rename: async () => makeWorkerState(),
    setToolPolicy: async (snapshot) => {
      pushedSnapshots.push(snapshot)
      return { accepted: true, version: snapshot.version }
    },
    abort: async () => makeWorkerState(),
    dispose: async () => undefined
  }
  resolveDriver(fakeDriver)

  const created = await createPromise
  assert.equal(created.sessionId, sessionId)
  assert.equal(capturedTargets.length, 1)
  assert.deepEqual(capturedTargets[0], {
    logicalSessionId: sessionId,
    kernelSessionId: 'ks-pending-race'
  })
  assert.equal(pushedSnapshots.length, 1)
  assert.equal(pushedSnapshots[0].permissionMode, 'auto')
  assert.equal(pushedSnapshots[0].version, 2)
})

test('Bug 4: initial fresh ordinary and legacy ordinary sessions default to auto while project sessions default to ask', async () => {
  const ordinaryCwd = makeTempDir('phi-bug4-ordinary-')
  const projectCwd = makeTempDir('phi-bug4-project-')
  const legacyOrdinaryPath = join(ordinaryCwd, 'legacy-ordinary.jsonl')
  const legacyProjectPath = join(projectCwd, 'legacy-project.jsonl')

  let freshCounter = 0
  const sessionKeys = new SessionKeyRegistry({
    getFreshSessionCounter: () => freshCounter,
    phiOnlySessionPath
  })
  const sessionState = new SessionState({
    freshSessionCounter: 0,
    cwd: ordinaryCwd,
    selectedModel: null,
    sessionKey: sessionKeys.createKey(undefined, ordinaryCwd, 0)
  })
  const preferences = new SessionPreferences()
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const fakeIpcMain = {
    handle(channel: string, listener: (...args: unknown[]) => Promise<unknown>) {
      handlers.set(channel, listener)
    }
  }

  registerSessionsIpc({
    ipcMain: fakeIpcMain as never,
    state: {
      getCurrentSessionKey: () => sessionState.sessionKey,
      getCurrentSessionPath: () => sessionState.sessionPath,
      getCurrentCwd: () => sessionState.cwd,
      getCurrentPermissionMode: () => sessionState.permissionMode,
      setCurrentPermissionMode: (mode) => sessionState.setPermissionMode(mode),
      nextSessionSwitchRequest: () => sessionState.nextSessionSwitchRequest(),
      getSessionSwitchRequest: () => sessionState.sessionSwitchRequest,
      sessionPermissionModes: preferences.permissionModes,
      loadedSkillNamesBySession: new Map()
    },
    reads: {
      getNoProjectTaskFolder: () => ordinaryCwd,
      getCurrentSessionPayload: () => ({
        path: sessionState.sessionPath ?? null,
        cwd: sessionState.cwd,
        displayCwd: sessionState.cwd,
        sessionGeneration: 1,
        permissionMode: sessionState.permissionMode,
        workMode: 'auto'
      }),
      getCurrentSessionPayloadWithMessages: async () => ({}),
      getCurrentContextUsage: async () => null
    },
    compaction: {
      getSettings: async () => ({}) as never,
      setSettings: async () => ({}) as never,
      compact: async () => ({}) as never
    },
    workModeActivity: {
      hasActivePlanWork: async () => false,
      hasActiveAgentRuns: async () => false
    },
    identity: {
      createSessionKey: sessionKeys.createKey.bind(sessionKeys),
      resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
      setPhiSessionIdForKey: sessionKeys.setPhiSessionId.bind(sessionKeys),
      getPhiSessionIdForKey: sessionKeys.phiSessionIdFor.bind(sessionKeys),
      findPhiManifestForSession: () => null,
      runtimeSessionPath: (p) => p,
      originForRuntimeSession: sessionKeys.originFor.bind(sessionKeys)
    },
    lifecycle: {
      createPhiManagedSession: (cwd, permissionMode) => ({
        path: phiOnlySessionPath(`created-${Date.now()}`),
        permissionMode: permissionMode ?? 'auto'
      }),
      disposeAndSwitchSession: async (path, cwd, permissionMode) => {
        const nextCwd = cwd ?? ordinaryCwd
        const nextMode = permissionMode ?? (nextCwd === projectCwd ? 'ask' : 'auto')
        freshCounter += 1
        sessionState.switchTo(path, nextCwd, nextMode, {
          createSessionKey: sessionKeys.createKey.bind(sessionKeys),
          resolveSessionPermissionMode: () => nextMode,
          resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
          sessionPermissionModes: preferences.permissionModes
        })
        return {
          path: path ?? null,
          cwd: nextCwd,
          sessionGeneration: 1,
          permissionMode: nextMode,
          workMode: 'auto'
        }
      },
      openRuntimeSessionManager: async (path) => ({
        getCwd: () => (path === legacyProjectPath ? projectCwd : ordinaryCwd)
      }),
      resolveSessionPermissionMode: (_key, snapshot) =>
        snapshot.cwd === projectCwd ? 'ask' : 'auto',
      getLifecycleForKey: () =>
        ({
          currentGeneration: 1,
          isCurrentGeneration: () => true,
          advance: () => null
        }) as never,
      cleanupSessionRecord: async () => undefined,
      getAgentSession: async (_key, snapshot) =>
        ({
          session: {
            sessionFile: snapshot.path,
            messages: []
          }
        }) as never,
      waitForSessionCleanup: async () => undefined
    },
    status: {
      runnerGetActiveRun: () => undefined,
      activePromptEntries: () => [],
      stopPromptRun: async () => undefined,
      getSessionStatusPayload: () => ({}),
      notifySessionChanged: () => undefined
    },
    remote: {
      scheduleRemoteProjectCheck: () => undefined,
      observeRemote: async (_projectId, op) => op()
    },
    browser: {
      getRegistry: () => null
    },
    titles: {
      getGenerator: () => ({}) as never,
      getGeneratorIfCreated: () => null,
      context: () => ({}) as never,
      manualRequests: new Set(),
      enqueueWrite: async (_path, write) => write(),
      renameConversation: async () => undefined
    },
    windows: {
      getActiveWindow: () => null,
      requireMainWindowRenderer: () => ({}) as never
    }
  })

  // Unregister the resolvers installed by registerSessionsIpc after this test finishes.
  cleanups.push(() => {
    registerLivePermissionModeResolver(() => undefined)()
    registerLiveSessionIdentityResolver(() => undefined)()
  })

  // 1. Initial fresh ordinary session (no phiSessionId, sessionPermissionModes is empty) resolves to 'auto'.
  const freshSnapshot = buildSessionToolPolicySnapshot({
    logicalSessionId: `fresh-ordinary-${Date.now()}`,
    params: makeCreateParams({
      sessionId: `fresh-ordinary-${Date.now()}`,
      cwd: ordinaryCwd,
      agentDir: ordinaryCwd
    })
  })
  assert.equal(freshSnapshot.permissionMode, 'auto')

  // 2. Switching to a legacy ordinary .jsonl session persists 'auto' into sessionPermissionModes.
  const switchHandler = handlers.get(IPC.sessions.switch)
  assert.ok(switchHandler)
  const ordinarySwitchResult = (await switchHandler({}, legacyOrdinaryPath)) as {
    permissionMode: string
  }
  assert.equal(ordinarySwitchResult.permissionMode, 'auto')
  const legacyOrdinaryKey = sessionKeys.createKey(legacyOrdinaryPath, ordinaryCwd)
  assert.equal(preferences.permissionModes.get(legacyOrdinaryKey), 'auto')
  const runtimeLegacyOrdinary = `runtime-legacy-ordinary-${Date.now()}`
  sessionKeys.recordOrigin(runtimeLegacyOrdinary, {
    sessionKey: legacyOrdinaryKey,
    cwd: ordinaryCwd
  })

  // 3. Switching to a legacy project .jsonl session persists 'ask' and switches current cwd to projectCwd.
  const projectSwitchResult = (await switchHandler({}, legacyProjectPath)) as {
    permissionMode: string
  }
  assert.equal(projectSwitchResult.permissionMode, 'ask')
  const legacyProjectKey = sessionKeys.createKey(legacyProjectPath, projectCwd)
  assert.equal(preferences.permissionModes.get(legacyProjectKey), 'ask')
  const runtimeLegacyProject = `runtime-legacy-project-${Date.now()}`
  sessionKeys.recordOrigin(runtimeLegacyProject, {
    sessionKey: legacyProjectKey,
    cwd: projectCwd
  })

  // Even after current session moved to projectCwd, the background legacy ordinary session still resolves 'auto'
  // and the project session resolves 'ask'!
  const bgOrdinarySnapshot = buildSessionToolPolicySnapshot({
    logicalSessionId: runtimeLegacyOrdinary,
    params: makeCreateParams({
      sessionId: runtimeLegacyOrdinary,
      cwd: ordinaryCwd,
      agentDir: ordinaryCwd
    })
  })
  assert.equal(bgOrdinarySnapshot.permissionMode, 'auto')

  const projectSnapshot = buildSessionToolPolicySnapshot({
    logicalSessionId: runtimeLegacyProject,
    params: makeCreateParams({
      sessionId: runtimeLegacyProject,
      cwd: projectCwd,
      agentDir: projectCwd
    })
  })
  assert.equal(projectSnapshot.permissionMode, 'ask')

  // 4. Late-materialized identity wired by registerSessionsIpc resolves phiSessionId from SessionKeyRegistry.
  const latePhi = createPhiSession({
    kind: 'ordinary',
    cwd: ordinaryCwd,
    cwdRealPath: ordinaryCwd,
    permissionMode: 'full'
  }).manifest
  createdPhiSessions.push(latePhi.sessionId)
  sessionKeys.setPhiSessionId(legacyOrdinaryKey, latePhi.sessionId)
  const materializedSnapshot = buildSessionToolPolicySnapshot({
    logicalSessionId: runtimeLegacyOrdinary,
    params: makeCreateParams({
      sessionId: runtimeLegacyOrdinary,
      cwd: ordinaryCwd,
      agentDir: ordinaryCwd
    })
  })
  assert.equal(materializedSnapshot.permissionMode, 'full')
})

test('Re-review #2: Phi session permission update does not escalate unrelated background non-Phi session in same cwd', async () => {
  const sharedCwd = makeTempDir('phi-rereview2-shared-')
  const phiSession = createPhiSession({
    kind: 'ordinary',
    cwd: sharedCwd,
    cwdRealPath: sharedCwd,
    permissionMode: 'ask'
  }).manifest
  createdPhiSessions.push(phiSession.sessionId)

  const sessionKeys = new SessionKeyRegistry({
    getFreshSessionCounter: () => 0,
    phiOnlySessionPath
  })
  const phiKey = sessionKeys.createKey(phiOnlySessionPath(phiSession.sessionId), sharedCwd)
  sessionKeys.setPhiSessionId(phiKey, phiSession.sessionId)

  const sessionState = new SessionState({
    freshSessionCounter: 0,
    cwd: sharedCwd,
    selectedModel: null,
    sessionKey: phiKey
  })
  sessionState.setPermissionMode('full')
  const preferences = new SessionPreferences()
  preferences.permissionModes.set(phiKey, 'full')
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const fakeIpcMain = {
    handle(channel: string, listener: (...args: unknown[]) => Promise<unknown>) {
      handlers.set(channel, listener)
    }
  }

  registerSessionsIpc({
    ipcMain: fakeIpcMain as never,
    state: {
      getCurrentSessionKey: () => sessionState.sessionKey,
      getCurrentSessionPath: () => sessionState.sessionPath,
      getCurrentCwd: () => sessionState.cwd,
      getCurrentPermissionMode: () => sessionState.permissionMode,
      setCurrentPermissionMode: (mode) => sessionState.setPermissionMode(mode),
      nextSessionSwitchRequest: () => sessionState.nextSessionSwitchRequest(),
      getSessionSwitchRequest: () => sessionState.sessionSwitchRequest,
      sessionPermissionModes: preferences.permissionModes,
      loadedSkillNamesBySession: new Map()
    },
    reads: {
      getNoProjectTaskFolder: () => sharedCwd,
      getCurrentSessionPayload: () => ({
        path: sessionState.sessionPath ?? null,
        cwd: sessionState.cwd,
        displayCwd: sessionState.cwd,
        sessionGeneration: 1,
        permissionMode: sessionState.permissionMode,
        workMode: 'auto',
        phiSessionId: phiSession.sessionId
      }),
      getCurrentSessionPayloadWithMessages: async () => ({}),
      getCurrentContextUsage: async () => null
    },
    compaction: {
      getSettings: async () => ({}) as never,
      setSettings: async () => ({}) as never,
      compact: async () => ({}) as never
    },
    workModeActivity: {
      hasActivePlanWork: async () => false,
      hasActiveAgentRuns: async () => false
    },
    identity: {
      createSessionKey: sessionKeys.createKey.bind(sessionKeys),
      resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
      setPhiSessionIdForKey: sessionKeys.setPhiSessionId.bind(sessionKeys),
      getPhiSessionIdForKey: sessionKeys.phiSessionIdFor.bind(sessionKeys),
      originForRuntimeSession: sessionKeys.originFor.bind(sessionKeys),
      findPhiManifestForSession: () => phiSession
    },
    lifecycle: {
      createPhiManagedSession: () => {
        throw new Error('unused')
      },
      disposeAndSwitchSession: async () => ({}),
      getLifecycleForKey: () => ({ advance: () => null }) as never,
      cleanupSessionRecord: async () => undefined
    },
    status: {
      getSessionStatus: () => 'idle',
      notifySessionChanged: () => undefined,
      notifySessionListChanged: () => undefined
    },
    windows: {
      requireMainWindowRenderer: () => undefined
    }
  })

  // Unrelated background non-Phi session S1 in the exact same cwd with no origin registered yet.
  const bgLogicalId = `bg-nonphi-${Date.now()}`
  const bgSnapshot = buildSessionToolPolicySnapshot({
    logicalSessionId: bgLogicalId,
    params: makeCreateParams({
      sessionId: bgLogicalId,
      cwd: sharedCwd,
      agentDir: sharedCwd
    })
  })
  // Must NOT inherit the active Phi session's 'full' mode; fails closed to 'ask'.
  assert.equal(bgSnapshot.permissionMode, 'ask')

  // Pushing permission update for phiSession MUST NOT match bgLogicalId via cwd fallback.
  const pushedByKernelSession = new Map<string, ToolPolicySnapshot[]>()
  let nextKs = 0
  const kernelIdByLogical = new Map<string, string>()
  const fakeClient: KernelSessionClient = {
    async request(method, rawParams, context) {
      if (method === 'session.create') {
        nextKs += 1
        return { sessionId: `ks-r2-${nextKs}` }
      }
      if (method === 'session.snapshot') {
        return { sessionId: context?.sessionId ?? 'ks-r2', cwd: sharedCwd, messages: [] }
      }
      if (method === 'session.policy.set') {
        const snapshot = (rawParams as { snapshot: ToolPolicySnapshot }).snapshot
        const ksId = context?.sessionId ?? 'unknown'
        const list = pushedByKernelSession.get(ksId) ?? []
        list.push(snapshot)
        pushedByKernelSession.set(ksId, list)
        return { accepted: true, version: snapshot.version }
      }
      if (method === 'session.close') return { closed: true }
      return {}
    },
    async subscribe() {
      return { subscribed: true, lastSeq: 0 }
    },
    onEvent() {
      return () => undefined
    },
    onClose() {
      return () => undefined
    },
    registerHostHandler() {
      return () => undefined
    }
  }
  const fakeConn: KernelSessionConnection = {
    client: fakeClient,
    greeting: {
      protocol: { major: 1, minor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR },
      kernel: { version: 'test', ompVersion: 'test' },
      kernelInstanceId: 'inst-rereview2',
      controllerGeneration: 1,
      capabilities: ['session.create', 'session.snapshot', 'session.policy.set', 'session.close'],
      lastSeq: 0,
      runtime: { home: tmpdir(), agentDir: sharedCwd }
    },
    async close() {
      return undefined
    }
  }
  const uninstallRouting = installKernelSessionRouting({
    launchLocal: async () => fakeConn,
    buildPolicySnapshot: buildSessionToolPolicySnapshot,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
  })
  cleanups.push(uninstallRouting)

  const engine = getPhiEngine()
  const phiLogicalId = `phi-rt-${Date.now()}`
  await engine.sessions.create(
    makeCreateParams({ sessionId: bgLogicalId, cwd: sharedCwd, agentDir: sharedCwd })
  )
  kernelIdByLogical.set(bgLogicalId, 'ks-r2-1')
  await engine.sessions.create(
    makeCreateParams({
      sessionId: phiLogicalId,
      phiSessionId: phiSession.sessionId,
      cwd: sharedCwd,
      agentDir: sharedCwd
    })
  )
  kernelIdByLogical.set(phiLogicalId, 'ks-r2-2')
  cleanups.push(async () => {
    await engine.sessions.dispose({ sessionId: bgLogicalId }).catch(() => undefined)
    await engine.sessions.dispose({ sessionId: phiLogicalId }).catch(() => undefined)
  })
  pushedByKernelSession.clear()

  const updateHandler = handlers.get(IPC.sessions.updatePermissionMode)
  assert.ok(updateHandler)
  await updateHandler({}, 'full', {
    sessionPath: sessionState.sessionPath ?? null,
    phiSessionId: phiSession.sessionId,
    sessionGeneration: 1
  })
  await new Promise((resolve) => setTimeout(resolve, 25))

  const phiPushed = pushedByKernelSession.get(kernelIdByLogical.get(phiLogicalId)!) ?? []
  const bgPushed = pushedByKernelSession.get(kernelIdByLogical.get(bgLogicalId)!) ?? []
  assert.equal(phiPushed.length, 1)
  assert.equal(phiPushed[0]?.permissionMode, 'full')
  assert.equal(
    bgPushed.length,
    0,
    'unrelated background non-Phi session must NOT be matched/escalated'
  )
})

test('Re-review #3: stale concurrent setToolPolicy without rebuild does not poison floor for newer concurrent push', async () => {
  const cwd = makeTempDir('phi-rereview3-floor-')
  const logicalSessionId = `logical-rereview3-${Date.now()}`
  const sentSnapshots: ToolPolicySnapshot[] = []
  let kernelVersion = 10
  let releaseFirst!: () => void
  let releaseSecond!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve
  })

  const fakeClient: KernelSessionClient = {
    async request(method, params) {
      if (method === 'session.policy.set') {
        const snapshot = (params as { snapshot: ToolPolicySnapshot }).snapshot
        sentSnapshots.push(snapshot)
        if (snapshot.version === 1) await firstGate
        if (snapshot.version === 2) await secondGate
        if (snapshot.version > kernelVersion) {
          kernelVersion = snapshot.version
          return { accepted: true, version: kernelVersion }
        }
        return { accepted: false, version: kernelVersion }
      }
      return {}
    },
    async subscribe() {
      return { subscribed: true, lastSeq: 0 }
    },
    onEvent() {
      return () => undefined
    },
    onClose() {
      return () => undefined
    },
    registerHostHandler() {
      return () => undefined
    }
  }

  const fakeConnection: KernelSessionConnection = {
    client: fakeClient,
    greeting: {
      protocol: { major: 1, minor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR },
      kernel: { version: 'test', ompVersion: 'test' },
      kernelInstanceId: 'inst-rereview3',
      controllerGeneration: 1,
      capabilities: ['session.policy.set'],
      lastSeq: 0,
      runtime: { home: tmpdir(), agentDir: cwd }
    },
    async close() {
      return undefined
    }
  }

  const factory = new KernelSessionFactory({
    launchLocal: async () => fakeConnection,
    currentPolicyVersion: (key) => currentPolicySnapshotVersion(key),
    advancePolicyVersionFloor: (key, floor) => advancePolicySnapshotVersionFloor(key, floor)
  })
  cleanups.push(() => factory.stop())

  const params = makeCreateParams({ sessionId: logicalSessionId, cwd, agentDir: cwd })
  const host = new KernelExecutionHost('local:rereview3', factory, async () => fakeConnection)
  await host.client(params, new AbortController().signal)
  cleanups.push(() => host.close())

  const binding: SessionBinding = {
    logicalSessionId,
    kernelSessionId: 'ks-rereview3',
    hostKey: 'local:rereview3',
    params,
    resources: {},
    sink: { event: () => undefined, state: () => undefined },
    protocolMinor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
    state: makeWorkerState(),
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map()
  }
  const driver = new KernelRoutedSessionDriver(factory, host, binding)

  // Issue Push A (v1, 'ask') and Push B (v2, 'auto') concurrently with NO rebuild callback.
  const snapA = buildSessionToolPolicySnapshot({
    logicalSessionId,
    params: {
      ...params,
      policySnapshot: {
        version: 1,
        permissionMode: 'ask',
        projectRoot: cwd,
        toolClassifications: {}
      }
    }
  })
  const snapB = buildSessionToolPolicySnapshot({
    logicalSessionId,
    params: {
      ...params,
      policySnapshot: {
        version: 2,
        permissionMode: 'auto',
        projectRoot: cwd,
        toolClassifications: {}
      }
    }
  })
  assert.equal(snapA.version, 1)
  assert.equal(snapB.version, 2)

  const pushA = driver.setToolPolicy(snapA)
  const pushB = driver.setToolPolicy(snapB)
  // Stale Push A finishes first and is rejected (1 <= 10), then Push B finishes (2 <= 10).
  releaseFirst()
  const outcomeA = await pushA
  assert.equal(outcomeA.accepted, false)
  assert.equal(outcomeA.version, 10)
  // Stale Push A MUST NOT have poisoned the floor to 10!
  assert.equal(currentPolicySnapshotVersion(logicalSessionId), 2)

  releaseSecond()
  const outcomeB = await pushB
  assert.equal(outcomeB.accepted, true)
  assert.equal(outcomeB.version, 11)
  assert.equal(kernelVersion, 11)
  assert.equal(sentSnapshots.at(-1)?.permissionMode, 'auto')
  assert.equal(sentSnapshots.at(-1)?.version, 11)
})
