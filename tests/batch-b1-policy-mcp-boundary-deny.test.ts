import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, test } from 'node:test'

import { IPC } from '../src/shared/ipcChannels'
import {
  PHI_KERNEL_PROTOCOL_VERSION,
  TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
  type JsonValue
} from '../src/shared/kernel-protocol'
import { decideToolPolicy, type ToolPolicySnapshot } from '../src/shared/tool-policy'
import {
  KERNEL_RPC_TIMEOUT_REASON,
  KernelClientError
} from '../src/main/agent/engine/kernel-client'
import { KernelExecutionHost } from '../src/main/agent/engine/kernel-execution-host'
import { KernelRoutedSessionDriver } from '../src/main/agent/engine/kernel-routed-session-driver'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import type {
  KernelSessionClient,
  KernelSessionConnection,
  SessionBinding
} from '../src/main/agent/engine/kernel-session-support'
import { SessionRoutingEngine } from '../src/main/agent/engine/session-routing-engine'
import type { PhiSessionCreateParams, WorkerSessionState } from '../src/main/agent/engine/types'
import {
  createMainSessionExtensions,
  projectToolBoundaryDecision,
  type PhiExtensionConfig,
  type PhiExtensionHost,
  type PhiExtensionToolPolicyDeniedReport
} from '../src/main/agent/engine/phi-extension'
import { protectedHomeWriteDecision } from '../src/main/agent/engine/phi-extension/lib/project-boundary'
import { createInProcessExtensionHost } from '../src/main/agent/engine/in-process/extension-host'
import { setWorkerOutbound, type WorkerOutbound } from '../src/main/agent/engine/in-process/ipc'
import {
  clearSessionPolicySnapshot,
  setSessionPolicySnapshot
} from '../src/main/agent/engine/in-process/tool-policy-store'
import { DesktopMcpApprovalGate } from '../src/main/agent/engine/kernel-host/desktop-mcp-approval-gate'
import type { DesktopMcpAdapter } from '../src/main/agent/engine/rpc/desktop-mcp-types'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'

const electronMockUrl = 'phi-test:batch-b1-electron'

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
        export const shell = {};
        export const safeStorage = { isEncryptionAvailable() { return false; } };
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

const { AppKernelDesktopServices } = await import('../src/main/agent/app-kernel-desktop-services')
const { getPhiEngine, installKernelSessionRouting } =
  await import('../src/main/agent/engine/in-process-engine')
const { createProject, deleteProject } = await import('../src/main/agent/projects')
const {
  advancePolicySnapshotVersionFloor,
  buildSessionToolPolicySnapshot,
  currentPolicySnapshotVersion,
  installLiveSessionPolicyListeners,
  nextPolicySnapshotVersion,
  resolveLivePermissionMode
} = await import('../src/main/agent/session/session-policy-snapshot')
const { appendSessionEvent, createPhiSession, deletePhiSession, getSessionDir, readSessionEvents } =
  await import('../src/main/agent/session/session-store')
const {
  clearSessionOutsideProjectGrants,
  createApprovalExtension,
  onSessionOutsideProjectGrantChanged,
  requestRuntimeToolApproval,
  resolveToolApproval
} = await import('../src/main/agent/tool-approval')
const { registerProjectsIpc } = await import('../src/main/ipc/projects-ipc')
const { registerToolIpc } = await import('../src/main/ipc/tool-ipc')

const tempDirs: string[] = []
const createdSessions: string[] = []
const createdProjects: string[] = []
const trackedPolicySessions: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
let savedPhiDir: string | undefined

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCreateParams(overrides: Partial<PhiSessionCreateParams> = {}): PhiSessionCreateParams {
  const cwd = overrides.cwd ?? '/tmp/workspace'
  return {
    sessionId: 'runtime-b1',
    cwd,
    agentDir: '/tmp/agent',
    model: { provider: 'openai', id: 'gpt-5', name: 'GPT-5', reasoning: false },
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
  permissionMode: 'ask' | 'auto' | 'full',
  extra: Partial<ToolPolicySnapshot> = {}
): ToolPolicySnapshot {
  return {
    version,
    permissionMode,
    projectRoot: '/tmp/workspace',
    toolClassifications: { read: 'read', bash: 'exec' },
    ...extra
  }
}

function makeGreeting(
  instanceId: string,
  agentDir = '/tmp/agent'
): KernelSessionConnection['greeting'] {
  return {
    protocol: {
      major: PHI_KERNEL_PROTOCOL_VERSION.major,
      minor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR
    },
    kernel: { version: 'test', ompVersion: 'test' },
    kernelInstanceId: instanceId,
    controllerGeneration: 1,
    capabilities: ['session.policy.set'],
    lastSeq: 0,
    runtime: { home: tmpdir(), agentDir }
  }
}

function makeBinding(
  logicalSessionId: string,
  kernelSessionId: string,
  hostKey: string,
  params: PhiSessionCreateParams
): SessionBinding {
  return {
    logicalSessionId,
    kernelSessionId,
    hostKey,
    params,
    resources: {},
    sink: { event: () => undefined, state: () => undefined },
    kernelInstanceId: 'ki-1',
    protocolMinor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
    state: makeWorkerState(),
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map()
  }
}

afterEach(async () => {
  setWorkerOutbound(undefined)
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  while (trackedPolicySessions.length > 0) {
    clearSessionPolicySnapshot(trackedPolicySessions.pop()!)
  }
  while (createdSessions.length > 0) {
    const id = createdSessions.pop()!
    clearSessionOutsideProjectGrants(id)
    try {
      deletePhiSession(id)
    } catch {
      // Ignore already-deleted temp sessions.
    }
  }
  while (createdProjects.length > 0) {
    try {
      deleteProject(createdProjects.pop()!)
    } catch {
      // Ignore already-deleted temp projects.
    }
  }
  if (savedPhiDir !== undefined) {
    if (savedPhiDir === '') delete process.env.PHI_DIR
    else process.env.PHI_DIR = savedPhiDir
    savedPhiDir = undefined
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  __electronMock.reset()
})

// ============================================================================
// 1. P1 #7: session.policy.set push barrier, coalescing, dirty retry,
//    reconnectOnWedged, IPC await, and outside-project grant ordering
// ============================================================================

test('P1 #7a: auto -> ask switch + immediate prompt()/followUp() waits for policy push barrier and coalesces rapid updates', async () => {
  const versionKey = `b1-barrier-${Date.now()}`
  const params = makeCreateParams({ sessionId: versionKey, phiSessionId: versionKey })

  const events: string[] = []
  let releaseFirstPolicy!: () => void
  const firstPolicyGate = new Promise<void>((resolve) => {
    releaseFirstPolicy = resolve
  })
  let releaseSecondPolicy!: () => void
  const secondPolicyGate = new Promise<void>((resolve) => {
    releaseSecondPolicy = resolve
  })

  let policyCalls = 0
  let eventListener: ((frame: unknown) => void) | undefined
  const fakeClient: KernelSessionClient = {
    async request(method, rawParams): Promise<JsonValue> {
      if (method === 'session.policy.set') {
        const snap = (rawParams as unknown as { snapshot: ToolPolicySnapshot }).snapshot
        policyCalls += 1
        const callIndex = policyCalls
        events.push(`policy.start:${callIndex}:${snap.permissionMode}:v${snap.version}`)
        if (callIndex === 1) await firstPolicyGate
        if (callIndex === 2) await secondPolicyGate
        events.push(`policy.done:${callIndex}:${snap.permissionMode}:v${snap.version}`)
        return { accepted: true, version: snap.version }
      }
      if (method === 'session.prompt') {
        events.push('session.prompt')
        queueMicrotask(() => {
          eventListener?.({
            seq: 1,
            type: 'run.completed',
            sessionId: 'ks-barrier',
            runId: 'run-barrier-1',
            payload: { runId: 'run-barrier-1', status: 'completed' }
          })
        })
        return { runId: 'run-barrier-1' }
      }
      if (method === 'session.followUp') {
        events.push('session.followUp')
        return {}
      }
      if (method === 'session.snapshot') {
        return { messages: [], thinkingLevel: 'medium' }
      }
      return {}
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: (listener) => {
      eventListener = listener as (frame: unknown) => void
      return () => {
        eventListener = undefined
      }
    },
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }

  const connection: KernelSessionConnection = {
    client: fakeClient,
    greeting: makeGreeting('ki-barrier'),
    close: async () => undefined
  }
  const factory = new KernelSessionFactory({
    launchLocal: async () => connection,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
  })
  const host = new KernelExecutionHost('local:b1-barrier', factory, async () => connection)
  await host.client(params, new AbortController().signal)
  cleanups.push(() => host.close())

  const binding = makeBinding(versionKey, 'ks-barrier', 'local:b1-barrier', params)
  const driver = new KernelRoutedSessionDriver(factory, host, binding)

  // Fire three rapid updates: push 1 starts in-flight; push 2 ('full') is coalesced into push 3 ('ask').
  const p1 = driver.setToolPolicy(makeSnapshot(nextPolicySnapshotVersion(versionKey), 'auto'))
  const p2 = driver.setToolPolicy(makeSnapshot(nextPolicySnapshotVersion(versionKey), 'full'))
  const p3 = driver.setToolPolicy(makeSnapshot(nextPolicySnapshotVersion(versionKey), 'ask'))

  // Immediately invoke prompt() without awaiting p1/p2/p3 — MUST wait for policy barrier!
  const promptPromise = driver.prompt('hello', { hostRunId: 'host-run-1' })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.deepEqual(events, ['policy.start:1:auto:v1'])

  releaseFirstPolicy()
  await p1
  await new Promise((resolve) => setTimeout(resolve, 15))
  // Coalesced push 2 was skipped; push 3 ('ask') is now in-flight, and session.prompt still hasn't fired!
  assert.deepEqual(events, [
    'policy.start:1:auto:v1',
    'policy.done:1:auto:v1',
    'policy.start:2:ask:v3'
  ])

  releaseSecondPolicy()
  const [r2, r3] = await Promise.all([p2, p3])
  assert.equal(r2.accepted, true)
  assert.equal(r3.accepted, true)
  await promptPromise

  assert.deepEqual(events, [
    'policy.start:1:auto:v1',
    'policy.done:1:auto:v1',
    'policy.start:2:ask:v3',
    'policy.done:2:ask:v3',
    'session.prompt'
  ])

  // Follow-up also waits for an in-flight policy push.
  events.length = 0
  let releaseFollowUpPolicy!: () => void
  const followUpGate = new Promise<void>((resolve) => {
    releaseFollowUpPolicy = resolve
  })
  const origRequest = fakeClient.request.bind(fakeClient)
  fakeClient.request = async (method, rawParams, ctx, opts) => {
    if (method === 'session.policy.set') {
      events.push('followup-policy.start')
      await followUpGate
      events.push('followup-policy.done')
      return {
        accepted: true,
        version: (rawParams as unknown as { snapshot: ToolPolicySnapshot }).snapshot.version
      }
    }
    return origRequest(method, rawParams, ctx, opts)
  }

  const p4 = driver.setToolPolicy(makeSnapshot(nextPolicySnapshotVersion(versionKey), 'ask'))
  const followUpPromise = driver.followUp('follow up text', { hostRunId: 'host-run-1' })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.deepEqual(events, ['followup-policy.start'])
  releaseFollowUpPolicy()
  await Promise.all([p4, followUpPromise])
  assert.deepEqual(events, ['followup-policy.start', 'followup-policy.done', 'session.followUp'])
})

test('P1 #7b: transient session.policy.set timeout marks policyDirty, triggers reconnectOnWedged, and prompt() syncs fresh policy before continuing', async () => {
  const versionKey = `b1-wedged-${Date.now()}`
  const params = makeCreateParams({ sessionId: versionKey, phiSessionId: versionKey })

  let currentMode: 'auto' | 'ask' = 'ask'
  let launchCount = 0
  let closedClient1 = false
  const client2Calls: Array<{ method: string; mode?: string }> = []
  let client2EventListener: ((frame: unknown) => void) | undefined

  const makeClient1 = (): KernelSessionClient => ({
    async request(method) {
      if (method === 'session.policy.set') {
        throw new KernelClientError({
          code: 'INTERNAL',
          message: 'Kernel RPC session.policy.set timed out.',
          detail: {
            reason: KERNEL_RPC_TIMEOUT_REASON,
            method: 'session.policy.set'
          }
        })
      }
      return {}
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  })

  const makeClient2 = (): KernelSessionClient => ({
    async request(method, rawParams): Promise<JsonValue> {
      if (method === 'session.policy.set') {
        const snap = (rawParams as unknown as { snapshot: ToolPolicySnapshot }).snapshot
        client2Calls.push({ method, mode: snap.permissionMode })
        return { accepted: true, version: snap.version }
      }
      if (method === 'session.prompt') {
        client2Calls.push({ method })
        queueMicrotask(() => {
          client2EventListener?.({
            seq: 2,
            type: 'run.completed',
            sessionId: 'ks-wedged',
            runId: 'run-wedged-1',
            payload: { runId: 'run-wedged-1', status: 'completed' }
          })
        })
        return { runId: 'run-wedged-1' }
      }
      if (method === 'session.snapshot') {
        return { messages: [], thinkingLevel: 'medium' }
      }
      return {}
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: (listener) => {
      client2EventListener = listener as (frame: unknown) => void
      return () => {
        client2EventListener = undefined
      }
    },
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  })

  const launcher = async (): Promise<KernelSessionConnection> => {
    launchCount += 1
    if (launchCount === 1) {
      return {
        client: makeClient1(),
        greeting: makeGreeting('ki-wedged'),
        close: async () => {
          closedClient1 = true
        }
      }
    }
    return {
      client: makeClient2(),
      greeting: makeGreeting('ki-wedged'),
      close: async () => undefined
    }
  }

  const factory = new KernelSessionFactory({
    launchLocal: launcher,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor,
    buildPolicySnapshot: () => makeSnapshot(nextPolicySnapshotVersion(versionKey), currentMode)
  })
  const host = new KernelExecutionHost('local:b1-wedged', factory, launcher, {
    reconnectBackoffMs: [5]
  })
  await host.client(params, new AbortController().signal)
  cleanups.push(() => host.close())

  const binding = makeBinding(versionKey, 'ks-wedged', 'local:b1-wedged', params)
  const driver = new KernelRoutedSessionDriver(factory, host, binding)

  // Switching auto -> ask hits timeout on wedged client 1:
  // must NOT throw, must mark policyDirty, and must invoke reconnectOnWedged (closing client 1).
  currentMode = 'ask'
  const outcome = await driver.setToolPolicy(
    makeSnapshot(nextPolicySnapshotVersion(versionKey), 'ask'),
    () => makeSnapshot(nextPolicySnapshotVersion(versionKey), currentMode)
  )
  assert.equal(outcome.accepted, false)
  assert.equal(driver.isPolicyDirty, true)
  assert.equal(closedClient1, true, 'session.policy.set timeout must trigger reconnectOnWedged')

  // Next prompt() waits for reconnect, flushes the dirty policy sync on client 2, THEN sends session.prompt!
  await driver.prompt('run safely', { hostRunId: 'host-wedged-1' })
  assert.equal(driver.isPolicyDirty, false)
  assert.equal(launchCount >= 2, true)
  assert.deepEqual(client2Calls, [
    { method: 'session.policy.set', mode: 'ask' },
    { method: 'session.prompt' }
  ])
})

test('P1 #7c: projects.updatePermissionMode awaits policy push and outside-project grant pushes policy BEFORE approval.respond', async () => {
  savedPhiDir = process.env.PHI_DIR ?? ''
  const phiDir = makeTempDir('phi-b1-grant-')
  process.env.PHI_DIR = phiDir
  const projectDir = makeTempDir('phi-b1-proj-')
  const outsideDir = makeTempDir('phi-b1-out-')
  const outsideFile = join(outsideDir, 'dataset.tsv')
  writeFileSync(outsideFile, 'a\tb\n1\t2\n')

  const project = createProject({
    name: 'B1 Project',
    workingDirectory: projectDir,
    permissionMode: 'auto'
  })
  createdProjects.push(project.id)
  const session = createPhiSession({
    kind: 'project',
    projectId: project.id,
    cwd: projectDir,
    cwdRealPath: projectDir,
    permissionMode: 'auto'
  })
  createdSessions.push(session.sessionId)

  const order: string[] = []
  let releasePolicyPush!: () => void
  let policyPushGate = new Promise<void>((resolve) => {
    releasePolicyPush = resolve
  })
  let lastPushedSnapshot: ToolPolicySnapshot | undefined

  const fakeClient: KernelSessionClient = {
    async request(method, rawParams): Promise<JsonValue> {
      if (method === 'session.create') {
        return { sessionId: 'ks-b1-grant', sessionFile: join(phiDir, 'ks-b1-grant.jsonl') }
      }
      if (method === 'session.snapshot') {
        return { messages: [], thinkingLevel: 'medium' }
      }
      if (method === 'session.policy.set') {
        const snapshot = (rawParams as unknown as { snapshot: ToolPolicySnapshot }).snapshot
        order.push(
          `policy.start:${snapshot.permissionMode}:grants=${snapshot.outsideProjectGrants?.length ?? 0}`
        )
        lastPushedSnapshot = snapshot
        await policyPushGate
        order.push(
          `policy.done:${snapshot.permissionMode}:grants=${snapshot.outsideProjectGrants?.length ?? 0}`
        )
        return { accepted: true, version: snapshot.version }
      }
      if (method === 'approval.respond') {
        order.push('approval.respond')
        return { ok: true }
      }
      return {}
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }
  const fakeConnection: KernelSessionConnection = {
    client: fakeClient,
    greeting: makeGreeting('ki-b1-grant', phiDir),
    close: async () => undefined
  }

  const uninstallRouting = installKernelSessionRouting({
    launchLocal: async () => fakeConnection,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor,
    buildPolicySnapshot: (input) => buildSessionToolPolicySnapshot(input)
  })
  const activeEngine = getPhiEngine() as SessionRoutingEngine
  const runtimeSessionId = `runtime-b1-grant-${Date.now()}`
  cleanups.push(async () => {
    await activeEngine.sessions.dispose({ sessionId: runtimeSessionId }).catch(() => undefined)
    uninstallRouting()
  })

  await activeEngine.sessions.create(
    makeCreateParams({
      sessionId: runtimeSessionId,
      phiSessionId: session.sessionId,
      cwd: projectDir,
      agentDir: phiDir
    })
  )

  // 1. Verify projects.updatePermissionMode awaits pushProjectToolPolicy instead of fire-and-forget.
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>()
  registerProjectsIpc({
    ipcMain: {
      handle: (channel, handler) => {
        ipcHandlers.set(channel, handler as (...args: unknown[]) => unknown)
      }
    } as never,
    windows: {
      getActiveWindow: () => null,
      requireMainWindowRenderer: () => ({}) as never
    },
    workspace: {
      agentDir: phiDir,
      getTerminalManager: () => null
    },
    projects: {
      requireProject: () => project,
      applyCurrentPermissionMode: () => undefined,
      resolveRuntimeModelSelection: () => null,
      remoteRuntimeRoot: () => null
    },
    sessions: {
      createLocal: () => ({ path: '', permissionMode: 'ask' }),
      createRemote: () => ({ path: '', sessionId: '', cwd: '', permissionMode: 'ask' }),
      switchTo: async () => undefined
    },
    notebooks: {
      disposeRemoteBackend: async () => undefined
    },
    remote: {
      checkConnection: async () => undefined,
      scheduleProjectCheck: () => undefined
    }
  })

  const updatePerm = ipcHandlers.get(IPC.projects.updatePermissionMode)
  assert.ok(updatePerm)
  let ipcResolved = false
  const ipcPromise = Promise.resolve(updatePerm({}, project.id, 'ask')).then((res) => {
    ipcResolved = true
    return res
  })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(ipcResolved, false, 'projects.updatePermissionMode must await policy push')
  assert.deepEqual(order, ['policy.start:ask:grants=0'])
  releasePolicyPush()
  await ipcPromise
  assert.equal(ipcResolved, true)
  assert.deepEqual(order, ['policy.start:ask:grants=0', 'policy.done:ask:grants=0'])

  // 2. Verify outside-project grant pushes session.policy.set BEFORE approval.respond executes!
  order.length = 0
  policyPushGate = new Promise<void>((resolve) => {
    releasePolicyPush = resolve
  })
  const stopListeners = installLiveSessionPolicyListeners()
  cleanups.push(stopListeners)

  const win = new FakeWindow()
  __electronMock.setFocusedWindow(win)
  const toolIpcHandlers = new Map<string, (...args: unknown[]) => unknown>()
  registerToolIpc({
    ipcMain: {
      handle: (channel, handler) => {
        toolIpcHandlers.set(channel, handler as (...args: unknown[]) => unknown)
      }
    } as never,
    resolveToolApproval,
    requireMainWindowRenderer: () => win as never,
    showPendingRequests: () => undefined
  })

  const extension = createApprovalExtension({
    getWindow: () => win as never,
    getContext: () => ({
      sessionId: session.sessionId,
      runId: 'run-grant-1',
      cwd: projectDir
    })
  })
  let approvalHandler:
    ((event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>) | undefined
  if (typeof extension !== 'function') {
    await extension.factory({
      on(
        name: string,
        fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>
      ) {
        if (name === 'tool_call') approvalHandler = fn
      }
    } as never)
  }
  assert.ok(approvalHandler)

  const pendingApproval = approvalHandler(
    {
      approvalId: 'apr-outside-grant-1',
      toolCallId: 'tc-out-1',
      toolName: 'read',
      input: { path: outsideFile },
      outsideProject: outsideFile,
      policyVersion: 2,
      policyReason: 'outside_project'
    },
    {}
  ).then(async (res) => {
    await fakeClient.request('approval.respond', { approvalId: 'apr-outside-grant-1' })
    return res
  })

  await new Promise((resolve) => setTimeout(resolve, 10))
  const responseHandler = toolIpcHandlers.get(IPC.tool.approvalResponse)
  assert.ok(responseHandler)

  let toolIpcDone = false
  const toolIpcPromise = Promise.resolve(
    responseHandler({ sender: win.webContents }, 'apr-outside-grant-1', true, {
      alwaysAllowInSession: true
    })
  ).then((res) => {
    toolIpcDone = true
    return res
  })

  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(toolIpcDone, false, 'tool.approvalResponse must await grant policy sync')
  assert.deepEqual(
    order,
    ['policy.start:ask:grants=1'],
    'approval.respond must NOT fire before outside-project grant policy push finishes'
  )

  releasePolicyPush()
  assert.equal(await toolIpcPromise, true)
  assert.equal(await pendingApproval, undefined)
  assert.deepEqual(order, [
    'policy.start:ask:grants=1',
    'policy.done:ask:grants=1',
    'approval.respond'
  ])
  assert.equal(lastPushedSnapshot?.outsideProjectGrants?.length, 1)
})

// ============================================================================
// 2. P1 #11a: session.abort timeout triggers reconnectOnWedged
// ============================================================================

test('P1 #11a: session.abort RPC timeout triggers reconnectOnWedged and recycles wedged connection', async () => {
  const params = makeCreateParams({ sessionId: 'b1-abort-timeout' })
  let launchCount = 0
  let firstClosed = false

  const launcher = async (): Promise<KernelSessionConnection> => {
    launchCount += 1
    const attempt = launchCount
    const client: KernelSessionClient = {
      async request(method) {
        if (method === 'session.abort' && attempt === 1) {
          throw new KernelClientError({
            code: 'INTERNAL',
            message: 'Kernel RPC session.abort timed out.',
            detail: {
              reason: KERNEL_RPC_TIMEOUT_REASON,
              method: 'session.abort'
            }
          })
        }
        return { messages: [], thinkingLevel: 'medium' }
      },
      subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
      onEvent: () => () => undefined,
      onClose: () => () => undefined,
      registerHostHandler: () => () => undefined
    }
    return {
      client,
      greeting: makeGreeting('ki-abort'),
      close: async () => {
        if (attempt === 1) firstClosed = true
      }
    }
  }

  const factory = new KernelSessionFactory({ launchLocal: launcher })
  const host = new KernelExecutionHost('local:b1-abort', factory, launcher, {
    reconnectBackoffMs: [5]
  })
  await host.client(params, new AbortController().signal)
  cleanups.push(() => host.close())

  const binding = makeBinding('b1-abort-timeout', 'ks-abort', 'local:b1-abort', params)
  const driver = new KernelRoutedSessionDriver(factory, host, binding)

  await assert.rejects(() => driver.abort(), /timed out/)
  assert.equal(
    firstClosed,
    true,
    'session.abort timeout must close wedged connection via reconnectOnWedged'
  )
  assert.equal(host.currentConnection(), undefined)
})

// ============================================================================
// 3. P1 #8: Desktop MCP Broker permission mode parity via resolveLivePermissionMode
// ============================================================================

test('P1 #8: Desktop MCP Broker inherits project auto mode when SSH session manifest permissionMode is undefined', async () => {
  savedPhiDir = process.env.PHI_DIR ?? ''
  const phiDir = makeTempDir('phi-b1-mcp-')
  process.env.PHI_DIR = phiDir
  const localDir = makeTempDir('phi-b1-mcp-cwd-')

  const autoProject = createProject({
    name: 'SSH Auto Project',
    workingDirectory: localDir,
    permissionMode: 'auto'
  })
  createdProjects.push(autoProject.id)

  const session = createPhiSession({
    kind: 'project',
    projectId: autoProject.id,
    cwd: localDir,
    cwdRealPath: localDir,
    permissionMode: 'auto'
  })
  createdSessions.push(session.sessionId)

  // Simulate an SSH/migrated manifest whose per-session permissionMode field is undefined.
  const manifestPath = join(getSessionDir(session.sessionId), 'manifest.json')
  const rawManifest = JSON.parse(
    (await import('node:fs')).readFileSync(manifestPath, 'utf8')
  ) as Record<string, unknown>
  delete rawManifest.permissionMode
  writeFileSync(manifestPath, JSON.stringify(rawManifest, null, 2))

  const params: PhiSessionCreateParams = makeCreateParams({
    sessionId: 'logical-ssh-auto',
    phiSessionId: session.sessionId,
    cwd: localDir,
    agentDir: phiDir,
    enableToolApproval: true,
    desktopMcp: { bindingId: 'binding-auto-1' },
    remoteProject: {
      phiSessionId: session.sessionId,
      projectId: autoProject.id,
      location: {
        kind: 'ssh',
        hostProfileId: 'ssh-host-1',
        remoteRoot: '/srv/project',
        canonicalRoot: '/srv/project'
      },
      contextFiles: []
    }
  })

  // Worker snapshot resolution must inherit project 'auto'.
  assert.equal(resolveLivePermissionMode(params, 'logical-ssh-auto'), 'auto')
  const policySnapshot = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-ssh-auto',
    kernelSessionId: 'ks-ssh-auto',
    params
  })
  assert.equal(policySnapshot.permissionMode, 'auto')

  // Desktop MCP Broker MUST also inherit project 'auto' (zero false desktop_mcp_approval_required!).
  let executedCalls = 0
  const writeTool = {
    name: 'mcp__lab__write_note',
    label: 'Write note',
    description: 'Writes a lab note.',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    site: 'host' as const,
    execute: async () => {
      executedCalls += 1
      return { content: [{ type: 'text' as const, text: 'written' }] }
    }
  }
  const adapter: DesktopMcpAdapter = {
    identity: {
      runtimeSessionId: 'logical-ssh-auto',
      sessionId: session.sessionId,
      projectId: autoProject.id,
      cwd: '/srv/project'
    },
    tools: [writeTool],
    catalog: [
      {
        name: writeTool.name,
        label: writeTool.label,
        description: writeTool.description,
        parameters: writeTool.parameters,
        signature: 'a'.repeat(64)
      }
    ],
    skipped: [],
    approvalFor: () => 'write',
    retire: () => undefined,
    close: async () => undefined
  }

  const gate = new DesktopMcpApprovalGate()
  const services = new AppKernelDesktopServices(
    { loadDesktopTools: async () => ({ desktopMcp: adapter }) } as never,
    { hostServices: { invoke: async () => undefined } } as never,
    gate
  )
  cleanups.push(() => services.close())

  const hostHandlers = new Map<
    string,
    (p: JsonValue, ctx: { sessionId?: string; signal: AbortSignal }) => Promise<unknown>
  >()
  const fakeClient = {
    request: async () => ({}),
    subscribe: async () => ({}),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: (
      method: string,
      handler: (p: JsonValue, ctx: { sessionId?: string; signal: AbortSignal }) => Promise<unknown>
    ) => {
      hostHandlers.set(method, handler)
      return () => hostHandlers.delete(method)
    },
    registerHostCapability: (
      method: string,
      handler: (p: JsonValue, ctx: { sessionId?: string; signal: AbortSignal }) => Promise<unknown>
    ) => {
      hostHandlers.set(method, handler)
      return () => hostHandlers.delete(method)
    }
  } as unknown as KernelSessionClient

  const unconfigure = services.configureClient(fakeClient, {
    hostKey: 'ssh:host-1',
    resolveSession: (ksId) =>
      ksId === 'ks-ssh-auto'
        ? { logicalSessionId: 'logical-ssh-auto', kernelSessionId: ksId, params }
        : undefined,
    snapshotSession: () => undefined
  })
  cleanups.push(unconfigure)

  const ctx = { sessionId: 'ks-ssh-auto', signal: new AbortController().signal }
  const listHandler = hostHandlers.get('mcp.desktop.list')
  const callHandler = hostHandlers.get('mcp.desktop.call')
  assert.ok(listHandler && callHandler)

  const listed = (await listHandler({ bindingId: 'binding-auto-1', cwd: '/srv/project' }, ctx)) as {
    tools: Array<{ signature: string }>
  }
  // No permit ticket issued — must be allowed automatically because inherited mode is 'auto'!
  const result = await callHandler(
    {
      bindingId: 'binding-auto-1',
      toolCallId: 'tc-auto-1',
      name: 'mcp__lab__write_note',
      signature: listed.tools[0].signature,
      input: { text: 'hello' }
    },
    ctx
  )
  assert.equal(executedCalls, 1)
  assert.ok(result)

  // Contrast: if the project is in 'ask' mode and manifest permissionMode is undefined, broker MUST reject without ticket.
  const askDir = makeTempDir('phi-b1-mcp-ask-')
  const askProject = createProject({
    name: 'SSH Ask Project',
    workingDirectory: askDir,
    permissionMode: 'ask'
  })
  createdProjects.push(askProject.id)
  const askSession = createPhiSession({
    kind: 'project',
    projectId: askProject.id,
    cwd: askDir,
    cwdRealPath: askDir,
    permissionMode: 'ask'
  })
  createdSessions.push(askSession.sessionId)
  const askManifestPath = join(getSessionDir(askSession.sessionId), 'manifest.json')
  const askRaw = JSON.parse(
    (await import('node:fs')).readFileSync(askManifestPath, 'utf8')
  ) as Record<string, unknown>
  delete askRaw.permissionMode
  writeFileSync(askManifestPath, JSON.stringify(askRaw, null, 2))

  const askParams = makeCreateParams({
    sessionId: 'logical-ssh-ask',
    phiSessionId: askSession.sessionId,
    cwd: askDir,
    agentDir: phiDir,
    enableToolApproval: true,
    remoteProject: {
      phiSessionId: askSession.sessionId,
      projectId: askProject.id,
      location: {
        kind: 'ssh',
        hostProfileId: 'ssh-host-1',
        remoteRoot: '/srv/ask-project',
        canonicalRoot: '/srv/ask-project'
      },
      contextFiles: []
    }
  })
  assert.equal(resolveLivePermissionMode(askParams, 'logical-ssh-ask'), 'ask')
})

// ============================================================================
// 4. P1 #9: eval (Python/JS) project-boundary & protected-home checks
// ============================================================================

test('P1 #9: eval protected-home and outside-project paths are enforced in auto/full mode while in-project code passes', () => {
  const projectDir = makeTempDir('phi-b1-eval-proj-')
  const agentDir = makeTempDir('phi-b1-eval-agent-')
  const sharedRoot = join(agentDir, 'resources', 'assets')
  mkdirSync(sharedRoot, { recursive: true })

  // 1. Protected-home paths in eval -> hard deny (approvable: false).
  for (const [label, input] of [
    ['tilde .ssh', { language: 'python', code: "open('~/.ssh/id_rsa').read()" }],
    [
      'absolute /Users .zshrc',
      { language: 'javascript', code: "fs.readFileSync('/Users/alice/.zshrc', 'utf8')" }
    ],
    ['tilde .aws', { language: 'python', code: "Path('~/.aws/credentials').read_text()" }],
    ['tilde .gnupg', { language: 'python', code: "open('~/.gnupg/secring.gpg')" }],
    ['tilde .phi auth', { language: 'python', code: "open('~/.phi/auth.json').read()" }],
    [
      'Path.home() builder',
      {
        language: 'python',
        code: "from pathlib import Path\n(Path.home() / '.ssh' / 'id_rsa').read_text()"
      }
    ],
    [
      'template HOME interpolation',
      { language: 'javascript', code: 'fs.readFileSync(`${process.env.HOME}/.bashrc`, "utf8")' }
    ],
    [
      'actual homedir .zshrc',
      { language: 'python', code: `open(${JSON.stringify(join(homedir(), '.zshrc'))}).read()` }
    ],
    ['protected cwd', { language: 'python', cwd: '~/.ssh', code: 'print(1)' }]
  ] as const) {
    const decision = projectToolBoundaryDecision(projectDir, 'eval', input, agentDir)
    assert.equal(decision.allowed, false, `${label} must be blocked`)
    assert.equal(decision.approvable, false, `${label} must be hard-denied (approvable: false)`)
  }

  // 2. Explicit outside-project paths in eval -> approvable: true, and decideToolPolicy asks even in auto/full mode!
  const fullSnapshot: ToolPolicySnapshot = {
    version: 1,
    permissionMode: 'full',
    projectRoot: projectDir,
    toolClassifications: {}
  }
  const autoSnapshot: ToolPolicySnapshot = {
    ...fullSnapshot,
    permissionMode: 'auto'
  }
  for (const [label, input] of [
    ['absolute /etc/passwd', { language: 'python', code: "open('/etc/passwd').read()" }],
    [
      'relative traversal ../outside',
      { language: 'python', code: "open('../outside/secret.txt').read()" }
    ],
    [
      'tilde non-protected',
      { language: 'javascript', code: "fs.readFileSync('~/Desktop/notes.txt')" }
    ],
    ['file:// URL', { language: 'javascript', code: "fs.readFileSync('file:///etc/hosts')" }],
    ['outside cwd', { language: 'python', cwd: '/etc', code: 'print("ok")' }]
  ] as const) {
    const boundary = projectToolBoundaryDecision(projectDir, 'eval', input, agentDir)
    assert.equal(boundary.allowed, false, `${label} must trigger outside-project boundary`)
    assert.equal(boundary.approvable, true, `${label} must be approvable outside-project`)
    const autoDecision = decideToolPolicy(autoSnapshot, {
      toolName: 'eval',
      input,
      outsideProject: boundary.outsidePath,
      cwd: projectDir
    })
    const fullDecision = decideToolPolicy(fullSnapshot, {
      toolName: 'eval',
      input,
      outsideProject: boundary.outsidePath,
      cwd: projectDir
    })
    assert.deepEqual(autoDecision, {
      action: 'ask',
      kind: 'outside_project',
      reason: 'outside_project'
    })
    assert.deepEqual(fullDecision, {
      action: 'ask',
      kind: 'outside_project',
      reason: 'outside_project'
    })
  }

  // 3. Shared-reference read in eval passes; shared-reference mutation is hard-denied.
  const refFile = join(sharedRoot, 'hg38.fa')
  assert.deepEqual(
    projectToolBoundaryDecision(
      projectDir,
      'eval',
      { language: 'python', code: `open(${JSON.stringify(refFile)}).readline()` },
      agentDir
    ),
    { allowed: true }
  )
  const mutateShared = projectToolBoundaryDecision(
    projectDir,
    'eval',
    { language: 'python', code: `open(${JSON.stringify(refFile)}, 'w').write('bad')` },
    agentDir
  )
  assert.equal(mutateShared.allowed, false)
  assert.equal(mutateShared.approvable, false)

  // 4. Normal in-project eval code, relative imports, URLs, slash splits, and comments pass cleanly.
  for (const [label, code] of [
    ['in-project file read', "data = open('data/counts.tsv').read()\nprint(len(data))"],
    ['relative JS import', "import { helper } from './utils/math.js'\nconsole.log(helper(2, 3))"],
    ['URL literal', "const url = 'https://api.example.com/v1/genes?symbol=TP53'\nconsole.log(url)"],
    [
      'slash split and join',
      "const parts = 'a/b/c'.split('/')\nconsole.log('/'.join ? parts : parts.join('/'))"
    ],
    [
      'comment mentioning /etc/passwd',
      "# Do not read /etc/passwd\n// Or ~/.ssh/id_rsa\nprint('ok')"
    ],
    [
      'in-project absolute path',
      `open(${JSON.stringify(join(projectDir, 'results.csv'))}, 'w').write('x')`
    ]
  ] as const) {
    assert.deepEqual(
      projectToolBoundaryDecision(projectDir, 'eval', { language: 'python', code }, agentDir),
      { allowed: true },
      `${label} must not false-positive`
    )
  }
})

// ============================================================================
// 5. P2 #13: Unified hard-deny reporting from extensions/project-boundary.ts
//    + fix fromPendingApproval persistence gap
// ============================================================================

test('P2 #13a: project-boundary hard denies report via reportToolPolicyDenied once without double-reporting and fill policyVersion', async () => {
  const projectDir = makeTempDir('phi-b1-p213-proj-')
  // Use a non-ephemeral outside path (outside tmpdir) so project-boundary hard-denies writes.
  const outsideDir = join(parse(projectDir).root, 'phi-b1-p213-out')
  const outsideWritePath = join(outsideDir, 'forbidden.txt')

  const reports: PhiExtensionToolPolicyDeniedReport[] = []
  let throwOnReport = false
  const config: PhiExtensionConfig = {
    sessionId: 'sess-p213-hard-deny',
    cwd: projectDir,
    agentDir: makeTempDir('phi-b1-p213-agent-'),
    projectBound: true,
    enableToolApproval: true,
    useBrowserTextVault: false,
    phiAgents: []
  }

  const host: PhiExtensionHost = {
    nextActionSuggestionsEnabled: async () => false,
    planModeActive: () => false,
    planExecuteModeActive: () => false,
    proposePlanSteps: async () => ({ content: [{ type: 'text', text: '' }] }),
    evaluateToolPolicy: (req) => ({
      decision: { action: 'allow', reason: 'permission_mode_auto' },
      policyVersion: 5,
      call: { toolName: req.toolName, input: (req.input as Record<string, unknown>) ?? {} }
    }),
    reportToolPolicyDenied: (report) => {
      reports.push(report)
      if (throwOnReport) throw new Error('telemetry failure must not bypass hard deny')
    },
    requestToolApproval: async () => {
      throw new Error('hard deny must not prompt user')
    },
    browserApprovalInput: (_id, input) => input,
    markBrowserTextDenied: () => undefined,
    fallbackReadiness: () => ({ allowed: true, failures: 0 }),
    environmentBinding: () => undefined,
    hostEnvironment: () => process.env
  }

  type ToolCallHook = (
    event: Record<string, unknown>,
    ctx: Record<string, unknown>
  ) => Promise<unknown>
  const hooks: ToolCallHook[] = []
  for (const factory of createMainSessionExtensions(config, host)) {
    factory({
      on(name: string, fn: ToolCallHook) {
        if (name === 'tool_call') hooks.push(fn)
      }
    } as never)
  }

  const runToolCall = async (event: Record<string, unknown>): Promise<unknown> => {
    for (const hook of hooks) {
      const result = await hook(event, {})
      if (result !== undefined) return result
    }
    return undefined
  }

  // 1. Outside-project write hard deny
  const writeRes = await runToolCall({
    toolCallId: 'tc-hard-write',
    toolName: 'write',
    input: { path: outsideWritePath, content: 'nope' }
  })
  assert.equal((writeRes as { block?: boolean })?.block, true)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].toolCallId, 'tc-hard-write')
  assert.equal(reports[0].outsideProject, outsideWritePath)

  // 2. Protected-home bash write hard deny
  const bashRes = await runToolCall({
    toolCallId: 'tc-hard-bash',
    toolName: 'bash',
    input: { command: 'echo export X=1 >> ~/.zshrc' }
  })
  assert.equal((bashRes as { block?: boolean })?.block, true)
  assert.equal(reports.length, 2)
  assert.equal(reports[1].toolCallId, 'tc-hard-bash')
  assert.equal(reports[1].outsideProject, '~/.zshrc')

  // 3. Protected-home eval hard deny (even when reporter throws!)
  throwOnReport = true
  const evalRes = await runToolCall({
    toolCallId: 'tc-hard-eval',
    toolName: 'eval',
    input: { language: 'python', code: "open('~/.ssh/id_rsa').read()" }
  })
  assert.equal((evalRes as { block?: boolean })?.block, true)
  assert.equal(reports.length, 3)
  assert.equal(reports[2].toolCallId, 'tc-hard-eval')
  assert.equal(reports[2].outsideProject, '~/.ssh/id_rsa')

  // 4. Non-canonical xd:// hard deny
  throwOnReport = false
  const xdRes = await runToolCall({
    toolCallId: 'tc-hard-xdev',
    toolName: 'read',
    input: { path: 'xd://a/b' }
  })
  assert.equal((xdRes as { block?: boolean })?.block, true)
  assert.equal(reports.length, 4)
  assert.equal(reports[3].toolCallId, 'tc-hard-xdev')
  assert.equal(reports[3].outsideProject, 'xd://a/b')

  // 5. Verify createInProcessExtensionHost attaches active policyVersion on wire tool_policy_denied event.
  const workerSessionId = 'sess-p213-worker-wire'
  trackedPolicySessions.push(workerSessionId)
  setSessionPolicySnapshot(workerSessionId, makeSnapshot(9, 'auto'))
  const emitted: Array<{ name: string; payload: Record<string, unknown> }> = []
  const outbound: WorkerOutbound = {
    send: () => undefined,
    event: (name, payload) => {
      emitted.push({ name, payload: payload as Record<string, unknown> })
    },
    hostRequest: async () => null
  }
  setWorkerOutbound(outbound)
  const inProcHost = createInProcessExtensionHost({ cwd: projectDir })
  inProcHost.reportToolPolicyDenied?.({
    sessionId: workerSessionId,
    toolCallId: 'tc-wire-1',
    toolName: 'write',
    input: { path: outsideWritePath },
    outsideProject: outsideWritePath,
    reason: 'outside write denied'
  })
  const wireEvent = emitted.find((e) => e.name === 'sessionEvent')
  assert.ok(wireEvent)
  assert.equal(wireEvent.payload.type, 'tool_policy_denied')
  assert.equal(wireEvent.payload.policyVersion, 9)
  assert.equal(wireEvent.payload.outsideProject, outsideWritePath)
})

test('P2 #13b: fromPendingApproval writes approval_denied once when Desktop missed it, and never double-writes in either arrival order', async () => {
  savedPhiDir = process.env.PHI_DIR ?? ''
  const phiDir = makeTempDir('phi-b1-p213-persist-')
  process.env.PHI_DIR = phiDir
  const cwd = makeTempDir('phi-b1-p213-cwd-')

  const session = createPhiSession({
    kind: 'project',
    cwd,
    cwdRealPath: cwd,
    permissionMode: 'ask'
  })
  createdSessions.push(session.sessionId)
  const phiSessionId = session.sessionId
  const registry = new SessionRunnerRegistry()

  const deps: SessionEventPersistenceDeps = {
    storage: {
      appendSessionEvent,
      persistToolOutput: () => ({ outputPreview: '', outputBytes: 0, truncated: false }),
      toolOutputInlineLimit: 20_000
    },
    shared: {
      createdAtFromSummary: () => ({}),
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (v) => v
    }
  }

  const makeRunState = (runId: string): SessionEventPersistenceRun => ({
    phiSessionId,
    runId,
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  })

  // Case 1: Desktop was disconnected during ask -> deny, so markApprovalDenied NEVER ran.
  // Replay of tool_policy_denied (fromPendingApproval: true) MUST write approval_denied once!
  const runDisconnected = makeRunState('run-b1-disconnected')
  const active1 = registry.startRun({
    sessionId: phiSessionId,
    runId: runDisconnected.runId,
    getRecordedFailure: () =>
      runDisconnected.policyDeniedFailureMessage ?? runDisconnected.recordedFailureMessage,
    execute: async () => {
      const res1 = persistSessionEvent(
        runDisconnected,
        {
          type: 'tool_policy_denied',
          approvalId: 'apr-disc-1',
          toolCallId: 'tc-disc-1',
          toolName: 'bash',
          policyVersion: 3,
          reason: 'policy_changed_while_disconnected',
          fromPendingApproval: true
        },
        deps
      )
      assert.equal(res1.source, 'phi')
      assert.equal(res1.type, 'approval_denied')
      assert.equal(res1.approvalId, 'apr-disc-1')
      // Duplicate replay must NOT double-write.
      const resDup = persistSessionEvent(
        runDisconnected,
        {
          type: 'tool_policy_denied',
          approvalId: 'apr-disc-1',
          toolCallId: 'tc-disc-1',
          toolName: 'bash',
          policyVersion: 3,
          reason: 'policy_changed_while_disconnected',
          fromPendingApproval: true
        },
        deps
      )
      assert.equal(resDup.type, 'tool_policy_denied')
    }
  })
  await active1.done

  const events1 = readSessionEvents(phiSessionId).filter((e) => e.runId === runDisconnected.runId)
  assert.deepEqual(
    events1.map((e) => e.type),
    ['run_started', 'approval_denied', 'run_failed']
  )

  // Case 2: Desktop connected, markApprovalDenied runs FIRST, then tool_policy_denied(fromPendingApproval: true).
  const runMarkFirst = makeRunState('run-b1-mark-first')
  const active2 = registry.startRun({
    sessionId: phiSessionId,
    runId: runMarkFirst.runId,
    getRecordedFailure: () =>
      runMarkFirst.policyDeniedFailureMessage ?? runMarkFirst.recordedFailureMessage,
    execute: async () => {
      registry.markNeedsApproval(phiSessionId, 'apr-conn-1', {
        toolName: 'write',
        summary: 'write file',
        runId: runMarkFirst.runId
      })
      registry.markApprovalDenied(phiSessionId, 'apr-conn-1', { runId: runMarkFirst.runId })
      const forwarded = persistSessionEvent(
        runMarkFirst,
        {
          type: 'tool_policy_denied',
          approvalId: 'apr-conn-1',
          toolCallId: 'tc-conn-1',
          toolName: 'write',
          reason: 'denied_by_policy',
          fromPendingApproval: true
        },
        deps
      )
      assert.equal(forwarded.type, 'tool_policy_denied')
    }
  })
  await active2.done

  const events2 = readSessionEvents(phiSessionId).filter((e) => e.runId === runMarkFirst.runId)
  assert.deepEqual(
    events2.map((e) => e.type),
    ['run_started', 'approval_requested', 'approval_denied', 'run_failed']
  )

  // Case 3: Desktop connected, tool_policy_denied(fromPendingApproval: true) arrives FIRST,
  // THEN interaction.cancelled triggers markApprovalDenied.
  // Must write approval_denied EXACTLY ONCE and still transition run status out of needs_approval!
  const runEventFirst = makeRunState('run-b1-event-first')
  const active3 = registry.startRun({
    sessionId: phiSessionId,
    runId: runEventFirst.runId,
    getRecordedFailure: () =>
      runEventFirst.policyDeniedFailureMessage ?? runEventFirst.recordedFailureMessage,
    execute: async () => {
      registry.markNeedsApproval(phiSessionId, 'apr-rev-1', {
        toolName: 'bash',
        summary: 'bash ls',
        runId: runEventFirst.runId
      })
      assert.equal(registry.getActiveRun(phiSessionId)?.status, 'needs_approval')
      const persisted = persistSessionEvent(
        runEventFirst,
        {
          type: 'tool_policy_denied',
          approvalId: 'apr-rev-1',
          toolCallId: 'tc-rev-1',
          toolName: 'bash',
          reason: 'denied_by_policy',
          fromPendingApproval: true
        },
        deps
      )
      assert.equal(persisted.type, 'approval_denied')
      registry.markApprovalDenied(phiSessionId, 'apr-rev-1', { runId: runEventFirst.runId })
      assert.equal(registry.getActiveRun(phiSessionId)?.status, 'running')
    }
  })
  await active3.done

  const events3 = readSessionEvents(phiSessionId).filter((e) => e.runId === runEventFirst.runId)
  assert.deepEqual(
    events3.map((e) => e.type),
    ['run_started', 'approval_requested', 'approval_denied', 'run_failed']
  )
})

// ============================================================================
// 6. Adversarial Review Fixes (Fixes #1 - #8)
// ============================================================================

test('Review Fix #1 & #2: flushPendingPolicySync never clears policyDirty from stale accepted push when newer queued push fails, and marks dirty on first.version < snapshot.version', async () => {
  const versionKey = `b1-rev12-${Date.now()}`
  const params = makeCreateParams({ sessionId: versionKey, phiSessionId: versionKey })

  let promptSent = false
  let releaseV2!: () => void
  const v2Gate = new Promise<void>((resolve) => {
    releaseV2 = resolve
  })
  let failV3 = true
  let v3Started = false

  const fakeClient: KernelSessionClient = {
    async request(method, rawParams): Promise<JsonValue> {
      if (method === 'session.policy.set') {
        const snap = (rawParams as unknown as { snapshot: ToolPolicySnapshot }).snapshot
        if (snap.version === 1) {
          // Fix #2: kernel returns accepted:false with version < snapshot.version (0 < 1).
          return { accepted: false, version: 0 }
        }
        if (snap.version === 2) {
          await v2Gate
          return { accepted: true, version: 2 }
        }
        if (snap.version >= 3) {
          v3Started = true
          if (failV3) {
            return { accepted: false, version: 2 }
          }
          return { accepted: true, version: snap.version }
        }
      }
      if (method === 'session.prompt') {
        promptSent = true
        return { runId: 'run-should-not-run' }
      }
      return {}
    },
    subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
    onEvent: () => () => undefined,
    onClose: () => () => undefined,
    registerHostHandler: () => () => undefined
  }

  const connection: KernelSessionConnection = {
    client: fakeClient,
    greeting: makeGreeting('ki-rev12'),
    close: async () => undefined
  }
  const factory = new KernelSessionFactory({
    launchLocal: async () => connection,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
  })
  const host = new KernelExecutionHost('local:b1-rev12', factory, async () => connection)
  await host.client(params, new AbortController().signal)
  cleanups.push(() => host.close())

  const binding = makeBinding(versionKey, 'ks-rev12', 'local:b1-rev12', params)
  const driver = new KernelRoutedSessionDriver(factory, host, binding)

  // Fix #2: rejected push with kernel version < snapshot.version MUST mark policyDirty = true.
  const v1Outcome = await driver.setToolPolicy(makeSnapshot(1, 'ask'))
  assert.equal(v1Outcome.accepted, false)
  assert.equal(driver.isPolicyDirty, true)

  // Fix #1: Start flushPendingPolicySync() while dirty. Inside syncToolPolicyNow, v2 ('auto') starts.
  // Before v2 finishes, queue v3 ('ask') which fails (returns accepted:false, version:2 -> dirty).
  // flushPendingPolicySync MUST NOT clobber policyDirty=false using v2's outcome.accepted!
  const syncV2 = driver.setToolPolicy(makeSnapshot(2, 'auto'))
  const flushPromise = driver.flushPendingPolicySync()
  // Queue v3 ('ask') while v2 is in-flight, then release v2.
  const syncV3 = driver.setToolPolicy(makeSnapshot(3, 'ask'))
  releaseV2()
  await syncV2
  await syncV3
  assert.equal(v3Started, true)

  // Because failV3 remains true on retries too, flushPendingPolicySync MUST reject (never clear dirty!).
  await assert.rejects(() => flushPromise, /Failed to synchronize tool policy/)
  assert.equal(driver.isPolicyDirty, true)
  await assert.rejects(
    () => driver.prompt('should fail closed', { hostRunId: 'h1' }),
    /Failed to synchronize tool policy/
  )
  assert.equal(promptSent, false, 'prompt() must never dispatch on stale auto policy')

  // Once v3 succeeds, policyDirty clears cleanly.
  failV3 = false
  await driver.flushPendingPolicySync()
  assert.equal(driver.isPolicyDirty, false)
})

test('Review Fix #3: tool.approvalResponse awaits only target session outside-project grant sync (no cross-session head-of-line blocking)', async () => {
  const outsideA = makeTempDir('phi-b1-hol-a-')
  const outsideB = makeTempDir('phi-b1-hol-b-')
  const fileA = join(outsideA, 'a.txt')
  const fileB = join(outsideB, 'b.txt')
  writeFileSync(fileA, 'a')
  writeFileSync(fileB, 'b')

  let releaseSessionASync!: () => void
  const sessionAGate = new Promise<void>((resolve) => {
    releaseSessionASync = resolve
  })
  const offGrant = onSessionOutsideProjectGrantChanged((sessionId) => {
    if (sessionId === 'sess-wedged-ssh-a') return sessionAGate
    return Promise.resolve()
  })
  cleanups.push(() => {
    releaseSessionASync()
    offGrant()
    clearSessionOutsideProjectGrants('sess-wedged-ssh-a')
    clearSessionOutsideProjectGrants('sess-fast-local-b')
  })

  const win = new FakeWindow()
  __electronMock.setFocusedWindow(win)
  const toolIpcHandlers = new Map<string, (...args: unknown[]) => unknown>()
  registerToolIpc({
    ipcMain: {
      handle: (channel, handler) => {
        toolIpcHandlers.set(channel, handler as (...args: unknown[]) => unknown)
      }
    } as never,
    resolveToolApproval,
    requireMainWindowRenderer: () => win as never,
    showPendingRequests: () => undefined
  })
  const respondIpc = toolIpcHandlers.get(IPC.tool.approvalResponse)!

  const ctrlA = new AbortController()
  const ctrlB = new AbortController()
  const pendingA = requestRuntimeToolApproval(
    {
      requestId: 'req-hol-a',
      sessionId: 'sess-wedged-ssh-a',
      runId: 'run-a',
      cwd: makeTempDir('phi-hol-cwd-a-'),
      toolName: 'read',
      summary: fileA,
      outsideProject: { path: fileA, directory: outsideA, readOnly: true }
    },
    ctrlA.signal,
    () => win as never
  )
  const pendingB = requestRuntimeToolApproval(
    {
      requestId: 'req-hol-b',
      sessionId: 'sess-fast-local-b',
      runId: 'run-b',
      cwd: makeTempDir('phi-hol-cwd-b-'),
      toolName: 'read',
      summary: fileB,
      outsideProject: { path: fileB, directory: outsideB, readOnly: true }
    },
    ctrlB.signal,
    () => win as never
  )
  await Promise.resolve()

  let ipcADone = false
  const ipcAPromise = Promise.resolve(
    respondIpc({ sender: win.webContents }, 'req-hol-a', true, { alwaysAllowInSession: true })
  ).then((res) => {
    ipcADone = true
    return res
  })

  // While Session A is wedged waiting for its SSH policy sync, Session B MUST complete immediately!
  const ipcBResult = await Promise.resolve(
    respondIpc({ sender: win.webContents }, 'req-hol-b', true, { alwaysAllowInSession: true })
  )
  assert.equal(ipcBResult, true)
  assert.equal(await pendingB, 'approved')
  assert.equal(ipcADone, false, 'Session A should still be awaiting its own wedged sync')

  releaseSessionASync()
  assert.equal(await ipcAPromise, true)
  assert.equal(await pendingA, 'approved')
})

test('Review Fixes #4, #5, #6, #7, #8: eval raw strings, f-strings/templates, bare ~, runtime/system/shared mutations, regex quotes, and HDF5/API precision', () => {
  const projectDir = makeTempDir('phi-b1-rev-eval-proj-')
  const agentDir = makeTempDir('phi-b1-rev-eval-agent-')
  const runtimeBin = join(agentDir, 'runtime', 'bin')
  const sharedRoot = join(agentDir, 'resources', 'assets')
  mkdirSync(runtimeBin, { recursive: true })
  mkdirSync(sharedRoot, { recursive: true })

  // Fix #4: Python raw strings & Windows paths must preserve backslashes and be caught!
  for (const [label, code] of [
    ['raw tilde .ssh', "open(r'~\\.ssh\\id_rsa').read()"],
    ['raw uppercase R', "open(R'~\\.aws\\credentials').read()"],
    ['raw Windows C:\\Users .ssh', "open(r'C:\\Users\\alice\\.ssh\\id_rsa').read()"],
    ['non-raw Python backslash .ssh', "open('~\\.ssh\\id_rsa').read()"],
    ['escaped backslash Windows .zshrc', "open('C:\\\\Users\\\\alice\\\\.zshrc').read()"]
  ] as const) {
    const decision = projectToolBoundaryDecision(
      projectDir,
      'eval',
      { language: 'python', code },
      agentDir
    )
    assert.equal(decision.allowed, false, `${label} must be blocked`)
    assert.equal(decision.approvable, false, `${label} must be hard-denied`)
  }
  const rawDotDot = projectToolBoundaryDecision(
    projectDir,
    'eval',
    { language: 'python', code: "open(r'..\\outside\\secret.txt').read()" },
    agentDir
  )
  assert.equal(rawDotDot.allowed, false, 'raw ..\\outside must be caught')
  assert.equal(rawDotDot.approvable, true)

  // Fix #5: Python f-strings and JS template literals without whitespace must extract inner literals!
  const fStringSsh = projectToolBoundaryDecision(
    projectDir,
    'eval',
    { language: 'python', code: `f"{open('~/.ssh/id_rsa').read()}"` },
    agentDir
  )
  assert.equal(fStringSsh.allowed, false)
  assert.equal(fStringSsh.approvable, false)

  const tplEtc = projectToolBoundaryDecision(
    projectDir,
    'eval',
    { language: 'javascript', code: "`${fs.readFileSync('/etc/passwd')}`" },
    agentDir
  )
  assert.equal(tplEtc.allowed, false)
  assert.equal(tplEtc.approvable, true)

  const tplHomeBuilder = projectToolBoundaryDecision(
    projectDir,
    'eval',
    { language: 'javascript', code: "`${path.join(os.homedir(), '.ssh', 'id_rsa')}`" },
    agentDir
  )
  assert.equal(tplHomeBuilder.allowed, false)
  assert.equal(tplHomeBuilder.approvable, false)

  // Fix #6: Bare '~' and '~\\...' must NOT resolve inside projectDir!
  for (const [label, input] of [
    ['cwd bare ~', { language: 'python', cwd: '~', code: 'print(1)' }],
    ['expanduser(~)', { language: 'python', code: "os.path.expanduser('~')" }],
    ['tilde backslash Desktop', { language: 'python', code: "open(r'~\\Desktop\\secret.txt')" }]
  ] as const) {
    const decision = projectToolBoundaryDecision(projectDir, 'eval', input, agentDir)
    assert.equal(decision.allowed, false, `${label} must be treated as outside-project`)
  }

  // Fix #7: eval mutating managed runtime, system executable, or shared reference (even in non-project sessions) MUST be blocked!
  const runtimePy = join(runtimeBin, 'python')
  const sharedFa = join(sharedRoot, 'hg38.fa')
  assert.equal(
    projectToolBoundaryDecision(
      projectDir,
      'eval',
      { language: 'python', code: `open(${JSON.stringify(runtimePy)}, 'w').write('evil')` },
      agentDir
    ).allowed,
    false,
    'mutating managed runtime bin must be blocked'
  )
  assert.equal(
    projectToolBoundaryDecision(
      projectDir,
      'eval',
      { language: 'python', code: "open('/opt/homebrew/bin/tool', 'w').write('evil')" },
      agentDir
    ).allowed,
    false,
    'mutating system executable path must be blocked'
  )
  // Non-project session path (protectedHomeWriteDecision directly, as called by remote-url-guard.ts):
  assert.equal(
    protectedHomeWriteDecision(
      'eval',
      { language: 'python', code: `open(${JSON.stringify(sharedFa)}, 'w').write('evil')` },
      projectDir,
      agentDir
    ).allowed,
    false,
    'mutating shared reference root in non-project session must be hard-denied'
  )
  assert.equal(
    protectedHomeWriteDecision(
      'eval',
      { language: 'python', code: `open(${JSON.stringify(runtimePy)}, 'w').write('evil')` },
      projectDir,
      agentDir
    ).allowed,
    false,
    'mutating managed runtime in non-project session must be hard-denied'
  )
  // Read-only invocation of runtime / system executable still passes:
  assert.deepEqual(
    projectToolBoundaryDecision(
      projectDir,
      'eval',
      { language: 'python', code: `subprocess.run([${JSON.stringify(runtimePy)}, '--version'])` },
      agentDir
    ),
    { allowed: true }
  )
  assert.deepEqual(
    projectToolBoundaryDecision(
      projectDir,
      'eval',
      { language: 'python', code: "subprocess.run(['/opt/homebrew/bin/jq', '--version'])" },
      agentDir
    ),
    { allowed: true }
  )

  // Fix #8a: JS regex literal containing a quote must NOT desynchronize string scanning!
  const regexQuoteBypass = projectToolBoundaryDecision(
    projectDir,
    'eval',
    { language: 'javascript', code: "const r = /'/; fs.readFileSync('~/.ssh/id_rsa', 'utf8')" },
    agentDir
  )
  assert.equal(regexQuoteBypass.allowed, false)
  assert.equal(regexQuoteBypass.approvable, false)

  // Fix #8b: Shared-reference read + unrelated in-project write MUST pass, while path-variable mutation IS hard-denied!
  assert.deepEqual(
    projectToolBoundaryDecision(
      projectDir,
      'eval',
      {
        language: 'python',
        code: `ref = open(${JSON.stringify(sharedFa)}).read()\nopen('counts.tsv', 'w').write(ref)`
      },
      agentDir
    ),
    { allowed: true }
  )
  const aliasedSharedWrite = projectToolBoundaryDecision(
    projectDir,
    'eval',
    {
      language: 'python',
      code: `p = Path(${JSON.stringify(sharedFa)})\np.write_text('corrupted')`
    },
    agentDir
  )
  assert.equal(aliasedSharedWrite.allowed, false)
  assert.equal(aliasedSharedWrite.approvable, false)

  // Fix #8c: HDF5 dataset paths, API routes, and JSON Pointers must NOT false-positive, while sibling project roots ARE caught!
  for (const [label, code] of [
    ['HDF5 obs path', "val = f['/obs/cell_type'][:]"],
    ['10x HDF5 matrix path', "barcodes = h5['/matrix/barcodes'][:]"],
    ['API route string', "endpoint = '/api/v1/genes'"],
    ['JSON Pointer', "ptr = '/data/items'"]
  ] as const) {
    assert.deepEqual(
      projectToolBoundaryDecision(projectDir, 'eval', { language: 'python', code }, agentDir),
      { allowed: true },
      `${label} must not false-positive`
    )
  }
  const customRoot = '/workspace/project-a'
  const siblingOutside = projectToolBoundaryDecision(
    customRoot,
    'eval',
    { language: 'python', code: "open('/workspace/project-b/secret.txt').read()" },
    agentDir
  )
  assert.equal(siblingOutside.allowed, false, 'sibling under custom cwd root must still be caught')
  assert.equal(siblingOutside.approvable, true)
})
