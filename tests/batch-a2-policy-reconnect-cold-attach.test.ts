import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import test from 'node:test'

import {
  PHI_KERNEL_PROTOCOL_VERSION,
  type JsonValue,
  type KernelEventFrame
} from '../src/shared/kernel-protocol'
import {
  RISKY_TOOLS,
  VERIFIED_READ_ONLY_BUILTIN_TOOLS,
  decideToolPolicy,
  type ToolPolicySnapshot
} from '../src/shared/tool-policy'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { createWorkerKernelAdapter } from '../src/kernel/worker'
import { KernelProtocolClient } from '../src/main/agent/engine/kernel-client'
import {
  KernelSessionFactory,
  type KernelSessionClient,
  type KernelSessionConnection
} from '../src/main/agent/engine/kernel-session-factory'
import {
  SessionRoutingEngine,
  type RoutedSessionDriver,
  type RoutedSessionSink
} from '../src/main/agent/engine/session-routing-engine'
import type { PhiEngine, PhiSessionCreateParams } from '../src/main/agent/engine/types'
import { createInProcessExtensionHost } from '../src/main/agent/engine/in-process/extension-host'
import { pendingToolApprovals } from '../src/main/agent/engine/in-process/state'
import {
  clearSessionPolicySnapshot,
  getDeclaredToolClassification,
  recordSessionDeclaredToolClassifications,
  setSessionPolicyFromParams,
  setSessionPolicySnapshot
} from '../src/main/agent/engine/in-process/tool-policy-store'
import {
  createBridgeToolApprovalExtension,
  projectToolBoundaryDecision,
  type PhiExtensionConfig
} from '../src/main/agent/engine/phi-extension'

type ToolCallHook = (event: Record<string, unknown>) => Promise<unknown>

const tempDirs: string[] = []
const trackedSessionIds: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

test.after(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  for (const sessionId of trackedSessionIds.splice(0)) {
    clearSessionPolicySnapshot(sessionId)
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createTransportPair(): { server: FrameTransport; client: FrameTransport } {
  let serverLine: ((line: string) => void) | undefined
  let clientLine: ((line: string) => void) | undefined
  let serverClose: (() => void) | undefined
  let clientClose: (() => void) | undefined
  let closed = false

  const closeBoth = (): void => {
    if (closed) return
    closed = true
    serverClose?.()
    clientClose?.()
  }

  return {
    server: {
      send(line) {
        if (!closed) queueMicrotask(() => clientLine?.(line))
      },
      onLine(cb) {
        serverLine = cb
      },
      onClose(cb) {
        serverClose = cb
      },
      close: closeBoth
    },
    client: {
      send(line) {
        if (!closed) queueMicrotask(() => serverLine?.(line))
      },
      onLine(cb) {
        clientLine = cb
      },
      onClose(cb) {
        clientClose = cb
      },
      close: closeBoth
    }
  }
}

async function collectToolHooks(
  factories: ReadonlyArray<ReturnType<typeof createBridgeToolApprovalExtension>>
): Promise<ToolCallHook[]> {
  const hooks: ToolCallHook[] = []
  const pi = {
    on(eventName: string, handler: ToolCallHook) {
      if (eventName === 'tool_call') hooks.push(handler)
    }
  }
  for (const factory of factories) {
    await factory(pi as never)
  }
  return hooks
}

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
        throw new Error('legacy sessions.create should not be called')
      },
      prompt: async () => {
        throw new Error('legacy sessions.prompt should not be called')
      },
      abort: async () => {
        throw new Error('legacy sessions.abort should not be called')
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
  agentDir: string,
  extra?: Partial<PhiSessionCreateParams>
): PhiSessionCreateParams {
  return {
    sessionId,
    cwd,
    agentDir,
    model: { provider: 'openai', id: 'gpt-5', name: 'GPT-5' },
    sessionManager: { kind: 'persistent', cwd },
    enableToolApproval: true,
    projectBound: true,
    ...extra
  }
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

// ============================================================================
// P0 #2: Fail-closed decideToolPolicy + OMP mutating built-ins + ast_edit boundary
// ============================================================================

test('P0 #2: OMP mutating built-ins and arbitrary unknown tools fail closed in ask mode while verified read-only built-ins remain allowed', () => {
  const askSnapshot: ToolPolicySnapshot = {
    version: 1,
    permissionMode: 'ask',
    projectRoot: '/workspace/demo',
    toolClassifications: {}
  }

  // 1. OMP mutating built-ins must all be classified risky -> ask in ask mode
  for (const mutatingTool of [
    'ast_edit',
    'memory_edit',
    'manage_skill',
    'rewind',
    'edit',
    'write',
    'notebook',
    'bash',
    'powershell',
    'eval',
    'new_context',
    'retain',
    'security_scan',
    'task'
  ]) {
    assert.equal(RISKY_TOOLS.has(mutatingTool), true, `${mutatingTool} must be in RISKY_TOOLS`)
    const decision = decideToolPolicy(askSnapshot, {
      toolName: mutatingTool,
      input: {},
      cwd: '/workspace/demo'
    })
    assert.deepEqual(
      decision,
      { action: 'ask', kind: 'risky', reason: 'risky_tool' },
      `${mutatingTool} must return ask/risky in ask mode`
    )
  }

  // 2. Arbitrary unknown tool fails closed (NEVER returns read_only_tool / allow in ask mode)
  const unknownDecision = decideToolPolicy(askSnapshot, {
    toolName: 'future_mutator',
    input: { target: 'important.txt' },
    cwd: '/workspace/demo'
  })
  assert.deepEqual(unknownDecision, {
    action: 'ask',
    kind: 'classified',
    reason: 'unknown_tool_requires_approval'
  })

  // 3. Verified read-only built-in tools still return allow in ask mode
  for (const readOnlyTool of [
    'read',
    'glob',
    'grep',
    'find',
    'ls',
    'search',
    'ast_grep',
    'fetch',
    'web_search',
    'todo',
    'ask',
    'wait',
    'think',
    'yield',
    'recall',
    'reflect'
  ]) {
    assert.equal(
      VERIFIED_READ_ONLY_BUILTIN_TOOLS.has(readOnlyTool),
      true,
      `${readOnlyTool} must be on VERIFIED_READ_ONLY_BUILTIN_TOOLS`
    )
    assert.equal(RISKY_TOOLS.has(readOnlyTool), false, `${readOnlyTool} must NOT be on RISKY_TOOLS`)
    const decision = decideToolPolicy(askSnapshot, {
      toolName: readOnlyTool,
      input: {},
      cwd: '/workspace/demo'
    })
    assert.deepEqual(
      decision,
      { action: 'allow', reason: 'read_only_tool' },
      `${readOnlyTool} must remain allowed in ask mode`
    )
  }

  // 4. Stricter explicit classification still overrides a built-in read-only tool
  const stricterDecision = decideToolPolicy(
    { ...askSnapshot, toolClassifications: { read: 'write' } },
    { toolName: 'read', input: { path: 'a.txt' }, cwd: '/workspace/demo' }
  )
  assert.deepEqual(stricterDecision, {
    action: 'ask',
    kind: 'classified',
    reason: 'classified_write'
  })
})

test('P0 #2: ast_edit targeting outside-project paths fails closed in auto/full policy and projectToolBoundaryDecision', () => {
  const projectDir = makeTempDir('phi-p0-2-ast-project-')
  // Use a non-ephemeral outside path (outside tmpdir) so projectToolBoundaryDecision treats it as non-approvable.
  const outsideDir = join(parse(projectDir).root, 'phi-p0-2-ast-outside')
  const outsideFile = join(outsideDir, 'secret.ts')

  // decideToolPolicy: ast_edit outside project in auto (even with read-only grant) -> ask
  const autoSnapshot: ToolPolicySnapshot = {
    version: 1,
    permissionMode: 'auto',
    projectRoot: projectDir,
    toolClassifications: {},
    outsideProjectGrants: [{ toolName: '*', directory: outsideDir, readOnly: true }]
  }
  const policyDecision = decideToolPolicy(autoSnapshot, {
    toolName: 'ast_edit',
    input: { ops: [{ pat: 'foo', out: 'bar' }], paths: [outsideFile] },
    outsideProject: outsideFile,
    cwd: projectDir
  })
  assert.deepEqual(policyDecision, {
    action: 'ask',
    kind: 'outside_project',
    reason: 'outside_project'
  })

  // projectToolBoundaryDecision: ast_edit with paths[] and path outside project is non-approvable write denial
  const boundaryPaths = projectToolBoundaryDecision(projectDir, 'ast_edit', {
    ops: [{ pat: 'foo', out: 'bar' }],
    paths: [outsideFile]
  })
  assert.equal(boundaryPaths.allowed, false)
  if (!boundaryPaths.allowed) {
    assert.equal(boundaryPaths.approvable, false)
    assert.equal(boundaryPaths.outsidePath, outsideFile)
  }

  const boundarySinglePath = projectToolBoundaryDecision(projectDir, 'ast_edit', {
    path: outsideFile
  })
  assert.equal(boundarySinglePath.allowed, false)
  if (!boundarySinglePath.allowed) {
    assert.equal(boundarySinglePath.approvable, false)
    assert.equal(boundarySinglePath.outsidePath, outsideFile)
  }
})

test('P0 #2: declared read-only Phi tools remain allowed in ask mode while undeclared custom tools fail closed', () => {
  const projectDir = makeTempDir('phi-p0-2-declared-')
  const sessionId = 'sess-p0-2-declared'
  trackedSessionIds.push(sessionId)

  recordSessionDeclaredToolClassifications(sessionId, [
    { name: 'check_environment', approval: 'read' },
    { name: 'propose_plan_steps', approval: 'read' },
    { name: 'retry_plan_step', approval: 'read' },
    { name: 'enter_plan_mode', approval: 'read' },
    { name: 'library_search', approval: 'read' }
  ])
  setSessionPolicySnapshot(sessionId, {
    version: 1,
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {}
  })

  const host = createInProcessExtensionHost({ cwd: projectDir })
  for (const toolName of [
    'check_environment',
    'propose_plan_steps',
    'retry_plan_step',
    'enter_plan_mode',
    'library_search'
  ]) {
    assert.equal(getDeclaredToolClassification(sessionId, toolName), 'read')
    assert.deepEqual(
      host.evaluateToolPolicy?.({
        sessionId,
        toolCallId: `tc-${toolName}`,
        toolName,
        input: {}
      })?.decision,
      { action: 'allow', reason: 'read_only_tool' },
      `${toolName} declared read-only should remain allowed in ask mode`
    )
  }

  // Undeclared custom tool fails closed in ask mode
  assert.deepEqual(
    host.evaluateToolPolicy?.({
      sessionId,
      toolCallId: 'tc-undeclared',
      toolName: 'future_mutator',
      input: {}
    })?.decision,
    { action: 'ask', kind: 'classified', reason: 'unknown_tool_requires_approval' }
  )
})

// ============================================================================
// P0 #3: Same-instance reconnect delivers approval.respond BEFORE session.policy.set
// ============================================================================

test('P0 #3: disconnect while approval pending -> Deny -> mode switches to auto -> same-instance reconnect delivers denied BEFORE session.policy.set and tool executes 0 times', async () => {
  const projectDir = makeTempDir('phi-p0-3-project-')
  const agentDir = makeTempDir('phi-p0-3-agent-')
  const kernelInstanceId = 'inst-p0-3-same'

  let createdKernelSessionId = ''
  const workerSessions = new Map<string, { cwd: string }>()
  let livePermissionMode: 'ask' | 'auto' = 'ask'
  let policyVersion = 0

  const adapter = createWorkerKernelAdapter({
    agentDir,
    kernelInstanceId,
    processStartedAt: 'test-boot',
    acquireSessionLockGuard: () => ({ acquired: true, release: () => undefined }),
    callWorker: async (method, params) => {
      const record = (params ?? {}) as Record<string, unknown>
      if (method === 'session.create') {
        const sid = String(record.sessionId)
        createdKernelSessionId = sid
        trackedSessionIds.push(sid)
        workerSessions.set(sid, { cwd: String(record.cwd ?? projectDir) })
        if (record.policySnapshot) {
          setSessionPolicySnapshot(sid, record.policySnapshot)
        }
        return { sessionId: sid, state: { messages: [], cwd: projectDir } }
      }
      if (method === 'session.policy.set') {
        return setSessionPolicyFromParams(params)
      }
      if (method === 'toolApproval.result') {
        const requestId = String(record.requestId ?? '')
        const resolver = pendingToolApprovals.get(requestId)
        if (!resolver) return false
        pendingToolApprovals.delete(requestId)
        resolver(record.result)
        return true
      }
      if (method === 'session.dispose') {
        clearSessionPolicySnapshot(String(record.sessionId ?? ''))
        return { closed: true }
      }
      return { ok: true }
    },
    readSessionState: (sid) => ({
      messages: [],
      cwd: workerSessions.get(sid)?.cwd ?? projectDir
    })
  })

  const core = new KernelProtocolCore({
    kernelVersion: '1.0.0',
    ompVersion: '18.10.3',
    kernelInstanceId,
    disconnectPolicy: 'wait-for-reconnect',
    runtimeIdentity: { home: homedir(), agentDir },
    handlers: adapter.handlers
  })
  const unbindWorker = adapter.bind(core)
  cleanups.push(async () => {
    unbindWorker()
    await adapter.closeAll()
  })

  let launchCount = 0
  let activeTransportClose: (() => void) | undefined
  const reconnectRpcOrder: Array<{ method: string; params: JsonValue }> = []

  const factory = new KernelSessionFactory({
    reconnectMaxAttempts: 3,
    reconnectBackoffMs: [0],
    buildPolicySnapshot: () => ({
      version: ++policyVersion,
      permissionMode: livePermissionMode,
      projectRoot: projectDir,
      toolClassifications: {}
    }),
    launchLocal: async (_params, context) => {
      launchCount += 1
      const currentLaunch = launchCount
      const pair = createTransportPair()
      activeTransportClose = () => pair.server.close?.()
      core.attachTransport(pair.server, {
        trusted: true,
        connectionId: `conn-p0-3-${currentLaunch}`
      })
      const rawClient = new KernelProtocolClient(pair.client)
      const wrappedClient: KernelSessionClient = {
        request: async (method, params, routing, options) => {
          if (currentLaunch >= 2) {
            reconnectRpcOrder.push({ method, params })
          }
          return rawClient.request(method, params, routing, options)
        },
        subscribe: (afterSeq, options) => rawClient.subscribe(afterSeq, options),
        onEvent: (listener) => rawClient.onEvent(listener),
        onClose: (listener) => rawClient.onClose(listener),
        registerHostHandler: (method, handler) => rawClient.registerHostHandler(method, handler)
      }
      context.configureClient?.(wrappedClient)
      const greeting = await rawClient.hello({
        protocol: PHI_KERNEL_PROTOCOL_VERSION,
        hostCapabilities: context.hostCapabilities,
        takeover: currentLaunch > 1
      })
      return {
        client: wrappedClient,
        greeting,
        close: async () => {
          pair.client.close?.()
        }
      } satisfies KernelSessionConnection
    }
  })
  cleanups.push(() => factory.stop())

  const engine = new SessionRoutingEngine(createLegacyStubEngine(), () => factory)
  const receivedApprovals: Array<{ requestId: string; toolName: string }> = []
  engine.events.onToolApproval('logical-p0-3', (req) => {
    receivedApprovals.push(req as { requestId: string; toolName: string })
  })

  await engine.sessions.create(makeCreateParams('logical-p0-3', projectDir, agentDir))
  assert.ok(createdKernelSessionId)

  // Install execution-point tool approval hook for the worker session
  const extHost = createInProcessExtensionHost({ cwd: projectDir })
  const extConfig: PhiExtensionConfig = {
    cwd: projectDir,
    agentDir,
    projectBound: true,
    enableToolApproval: true,
    sessionId: createdKernelSessionId,
    useBrowserTextVault: false,
    phiAgents: []
  }
  const [hook] = await collectToolHooks([createBridgeToolApprovalExtension(extConfig, extHost)])

  // Trigger a write tool call in ask mode -> blocks waiting for approval
  let toolExecutedCount = 0
  const toolRunPromise = hook({
    toolCallId: 'tc-p0-3-write',
    toolName: 'write',
    input: { path: join(projectDir, 'important.txt'), content: 'should-not-write' }
  }).then((outcome) => {
    if (outcome === undefined || outcome === null) {
      toolExecutedCount += 1
    }
    return outcome
  })

  await waitFor(() => receivedApprovals.length === 1)
  const approvalId = receivedApprovals[0].requestId

  // Disconnect transport while approval is pending
  activeTransportClose?.()
  await flushMicrotasks()

  // While disconnected:
  // 1. User clicks Deny (queued in pendingDecisions)
  // 2. Mode switches to 'auto'
  await engine.events.respondToolApproval(approvalId, {
    block: true,
    reason: 'User denied while offline'
  })
  livePermissionMode = 'auto'

  // Wait for same-instance reconnect + reconciliation + policy sync
  await waitFor(
    () =>
      launchCount >= 2 &&
      reconnectRpcOrder.some((entry) => entry.method === 'approval.respond') &&
      reconnectRpcOrder.some((entry) => entry.method === 'session.policy.set')
  )
  const hookOutcome = await toolRunPromise

  // Verify strict ordering: approval.respond (denied) MUST precede session.policy.set (auto)
  const respondIndex = reconnectRpcOrder.findIndex((entry) => entry.method === 'approval.respond')
  const policySetIndex = reconnectRpcOrder.findIndex(
    (entry) => entry.method === 'session.policy.set'
  )
  assert.ok(respondIndex >= 0, 'approval.respond must be sent on reconnect')
  assert.ok(policySetIndex >= 0, 'session.policy.set must be sent on reconnect')
  assert.ok(
    respondIndex < policySetIndex,
    `approval.respond (idx=${respondIndex}) must run BEFORE session.policy.set (idx=${policySetIndex})`
  )
  assert.deepEqual(reconnectRpcOrder[respondIndex].params, {
    approvalId,
    decision: 'denied',
    reason: 'User denied while offline'
  })
  assert.equal(
    reconnectRpcOrder.filter((entry) => entry.method === 'approval.respond').length,
    1,
    'approval.respond must be sent exactly once without duplicate after commit()'
  )

  // Verify the denied tool NEVER executed (0 times!)
  assert.equal(toolExecutedCount, 0, 'Denied tool must execute 0 times')
  assert.deepEqual(hookOutcome, {
    block: true,
    reason: 'User denied while offline'
  })

  // Subsequent tool call after reconnect sees the updated 'auto' policy and executes immediately
  const nextOutcome = await hook({
    toolCallId: 'tc-p0-3-write-after',
    toolName: 'write',
    input: { path: join(projectDir, 'allowed.txt'), content: 'ok' }
  })
  assert.equal(nextOutcome, undefined)
})

test('P0 #3: transient approval.respond failure on same-instance reconnect blocks session.policy.set until settled', async () => {
  const projectDir = makeTempDir('phi-p0-3-transient-proj-')
  const agentDir = makeTempDir('phi-p0-3-transient-agent-')

  let launchCount = 0
  let closeFirstClient: (() => void) | undefined
  let emitFirstEvent: ((event: KernelEventFrame) => void) | undefined
  const policySetCallsByLaunch: number[] = []
  const approvalRespondCallsByLaunch: number[] = []
  let failSecondLaunchApproval = true

  const factory = new KernelSessionFactory({
    reconnectMaxAttempts: 3,
    reconnectBackoffMs: [5],
    buildPolicySnapshot: () => ({
      version: launchCount + 1,
      permissionMode: launchCount === 1 ? 'ask' : 'auto',
      projectRoot: projectDir,
      toolClassifications: {}
    }),
    launchLocal: async (_params, context) => {
      launchCount += 1
      const currentLaunch = launchCount
      const eventListeners = new Set<(event: KernelEventFrame) => void>()
      const closeListeners = new Set<() => void>()
      const client: KernelSessionClient = {
        request: async (method) => {
          if (method === 'session.create') {
            return { sessionId: 'ks-p0-3-tr', sessionFile: join(agentDir, 'ks-p0-3-tr.jsonl') }
          }
          if (method === 'session.snapshot') {
            return {
              sessionId: 'ks-p0-3-tr',
              cwd: projectDir,
              messages: [],
              pendingApprovalIds: ['appr-tr-1']
            }
          }
          if (method === 'approval.respond') {
            approvalRespondCallsByLaunch.push(currentLaunch)
            if (currentLaunch === 2 && failSecondLaunchApproval) {
              failSecondLaunchApproval = false
              throw new Error('transport closed')
            }
            return { accepted: true }
          }
          if (method === 'session.policy.set') {
            policySetCallsByLaunch.push(currentLaunch)
            return { accepted: true, version: currentLaunch + 1 }
          }
          return { ok: true }
        },
        subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
        onEvent: (listener) => {
          eventListeners.add(listener)
          return () => eventListeners.delete(listener)
        },
        onClose: (listener) => {
          closeListeners.add(listener)
          return () => closeListeners.delete(listener)
        },
        registerHostHandler: () => () => undefined
      }
      if (currentLaunch === 1) {
        emitFirstEvent = (event) => {
          for (const listener of eventListeners) listener(event)
        }
        closeFirstClient = () => {
          for (const listener of closeListeners) listener()
        }
      }
      context.configureClient?.(client)
      return {
        client,
        greeting: {
          protocol: PHI_KERNEL_PROTOCOL_VERSION,
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'inst-p0-3-tr',
          controllerGeneration: currentLaunch,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/home/test', agentDir }
        },
        close: async () => undefined
      }
    }
  })
  cleanups.push(() => factory.stop())

  const engine = new SessionRoutingEngine(createLegacyStubEngine(), () => factory)
  const approvals: unknown[] = []
  engine.events.onToolApproval('logical-tr', (req) => approvals.push(req))
  await engine.sessions.create(makeCreateParams('logical-tr', projectDir, agentDir))

  emitFirstEvent?.({
    kind: 'event',
    seq: 1,
    type: 'approval.requested',
    sessionId: 'ks-p0-3-tr',
    runId: 'run-1',
    payload: { approvalId: 'appr-tr-1', toolCallId: 'tc-1', toolName: 'write', input: {} }
  })
  assert.equal(approvals.length, 1)

  // Drop connection and queue Deny while disconnected
  closeFirstClient?.()
  await engine.events.respondToolApproval('appr-tr-1', { block: true, reason: 'denied' })

  // Launch 2 fails approval.respond transiently -> MUST NOT call session.policy.set on launch 2!
  // Launch 3 succeeds approval.respond -> THEN calls session.policy.set on launch 3!
  await waitFor(() => policySetCallsByLaunch.includes(3))
  assert.deepEqual(approvalRespondCallsByLaunch, [2, 3])
  assert.equal(
    policySetCallsByLaunch.includes(2),
    false,
    'session.policy.set must NOT run on launch 2 when approval.respond failed transiently'
  )
  assert.deepEqual(policySetCallsByLaunch, [3])
})

// ============================================================================
// P0 #4: Cold-attach / reopen pending approval.requested zero-loss delivery
// ============================================================================

test('P0 #4: cold-attach / reopen delivers pending approval.requested exactly once (both before and after onToolApproval registration) and completes to kernel settlement', async () => {
  const projectDir = makeTempDir('phi-p0-4-project-')
  const agentDir = makeTempDir('phi-p0-4-agent-')
  const kernelInstanceId = 'inst-p0-4-cold'

  const workerSessions = new Map<string, { cwd: string }>()
  let kernelSessionIdA = ''
  let kernelSessionIdB = ''

  const adapter = createWorkerKernelAdapter({
    agentDir,
    kernelInstanceId,
    processStartedAt: 'test-boot',
    acquireSessionLockGuard: () => ({ acquired: true, release: () => undefined }),
    callWorker: async (method, params) => {
      const record = (params ?? {}) as Record<string, unknown>
      if (method === 'session.create') {
        const sid = String(record.sessionId)
        trackedSessionIds.push(sid)
        workerSessions.set(sid, { cwd: String(record.cwd ?? projectDir) })
        if (record.policySnapshot) {
          setSessionPolicySnapshot(sid, record.policySnapshot)
        }
        return { sessionId: sid, state: { messages: [], cwd: projectDir } }
      }
      if (method === 'session.policy.set') {
        return setSessionPolicyFromParams(params)
      }
      if (method === 'toolApproval.result') {
        const requestId = String(record.requestId ?? '')
        const resolver = pendingToolApprovals.get(requestId)
        if (!resolver) return false
        pendingToolApprovals.delete(requestId)
        resolver(record.result)
        return true
      }
      if (method === 'session.dispose') {
        clearSessionPolicySnapshot(String(record.sessionId ?? ''))
        return { closed: true }
      }
      return { ok: true }
    },
    readSessionState: (sid) => ({
      messages: [],
      cwd: workerSessions.get(sid)?.cwd ?? projectDir
    })
  })

  // Use tiny replayCapacity=2 so approval.requested can even be evicted from global replay buffer!
  const core = new KernelProtocolCore({
    kernelVersion: '1.0.0',
    ompVersion: '18.10.3',
    kernelInstanceId,
    replayCapacity: 2,
    disconnectPolicy: 'wait-for-reconnect',
    runtimeIdentity: { home: homedir(), agentDir },
    handlers: adapter.handlers
  })
  const unbindWorker = adapter.bind(core)
  cleanups.push(async () => {
    unbindWorker()
    await adapter.closeAll()
  })

  // Step 1: First controller creates two persistent sessions (A and B) on the Kernel
  const firstPair = createTransportPair()
  core.attachTransport(firstPair.server, { trusted: true, connectionId: 'conn-initial' })
  const firstClient = new KernelProtocolClient(firstPair.client)
  await firstClient.hello({ protocol: PHI_KERNEL_PROTOCOL_VERSION, hostCapabilities: [] })
  await firstClient.subscribe(0)

  const createdA = (await firstClient.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-5' },
    sessionManager: { kind: 'persistent' },
    enableToolApproval: true,
    policySnapshot: {
      version: 1,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })) as { sessionId: string; sessionFile: string }
  kernelSessionIdA = createdA.sessionId

  const createdB = (await firstClient.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-5' },
    sessionManager: { kind: 'persistent' },
    enableToolApproval: true,
    policySnapshot: {
      version: 1,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })) as { sessionId: string; sessionFile: string }
  kernelSessionIdB = createdB.sessionId

  // Trigger a pending tool approval in session A AND another in session B
  const extHost = createInProcessExtensionHost({ cwd: projectDir })
  const [hookA] = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        sessionId: kernelSessionIdA,
        useBrowserTextVault: false,
        phiAgents: []
      },
      extHost
    )
  ])
  const [hookB] = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        sessionId: kernelSessionIdB,
        useBrowserTextVault: false,
        phiAgents: []
      },
      extHost
    )
  ])

  const pendingCallA = hookA({
    toolCallId: 'tc-cold-A',
    toolName: 'write',
    input: { path: join(projectDir, 'cold-a.txt'), content: 'hello-a' }
  })
  const pendingCallB = hookB({
    toolCallId: 'tc-cold-B',
    toolName: 'bash',
    input: { command: 'echo cold-b' }
  })
  await waitFor(
    () =>
      core.pendingApprovalIdsForSession(kernelSessionIdA).length === 1 &&
      core.pendingApprovalIdsForSession(kernelSessionIdB).length === 1
  )
  const expectedApprovalIdA = core.pendingApprovalIdsForSession(kernelSessionIdA)[0]
  const expectedApprovalIdB = core.pendingApprovalIdsForSession(kernelSessionIdB)[0]

  // Evict both approval.requested frames from global replay buffer to prove replay comes from live approvals map!
  core.emitEvent('session.event', { type: 'noop-1' }, { sessionId: kernelSessionIdA })
  core.emitEvent('session.event', { type: 'noop-2' }, { sessionId: kernelSessionIdA })
  core.emitEvent('session.event', { type: 'noop-3' }, { sessionId: kernelSessionIdA })
  const lastSeqBeforeAttach = core.emitEvent(
    'session.event',
    { type: 'noop-4' },
    { sessionId: kernelSessionIdA }
  )!.seq

  // Old controller disconnects (simulating app restart / cold detach)
  firstPair.client.close?.()
  await flushMicrotasks()

  // Step 2: Brand-new Desktop SessionRoutingEngine + KernelSessionFactory cold-attaches to session A
  // Mirror RuntimeAgentSessionProxy: engine.sessions.create() runs BEFORE onToolApproval() registers!
  let coldVersion = 1
  const coldFactory = new KernelSessionFactory({
    buildPolicySnapshot: () => ({
      version: ++coldVersion,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }),
    launchLocal: async (_params, context) => {
      const pair = createTransportPair()
      core.attachTransport(pair.server, { trusted: true, connectionId: 'conn-cold-attach' })
      const rawClient = new KernelProtocolClient(pair.client)
      context.configureClient?.(rawClient)
      const greeting = await rawClient.hello({
        protocol: PHI_KERNEL_PROTOCOL_VERSION,
        hostCapabilities: context.hostCapabilities,
        takeover: true
      })
      return {
        client: rawClient,
        greeting,
        close: async () => {
          pair.client.close?.()
        }
      } satisfies KernelSessionConnection
    }
  })
  cleanups.push(() => coldFactory.stop())

  const coldEngine = new SessionRoutingEngine(createLegacyStubEngine(), () => coldFactory)

  // Cold-attach session A (NO onToolApproval listener registered yet!)
  await coldEngine.sessions.create(
    makeCreateParams('logical-cold-A', projectDir, agentDir, {
      sessionManager: { kind: 'open', cwd: projectDir, path: createdA.sessionFile }
    })
  )

  // Verify session.open replay did NOT advance global lastSeq / pollute global replay buffer
  const seqCheck = core.emitEvent(
    'session.event',
    { type: 'noop-5' },
    { sessionId: kernelSessionIdA }
  )!
  assert.equal(seqCheck.seq, lastSeqBeforeAttach + 1)

  // Now register onToolApproval AFTER sessions.create() (just like RuntimeAgentSessionProxy!)
  const receivedA: Array<{ requestId: string; toolName: string }> = []
  coldEngine.events.onToolApproval('logical-cold-A', (req) => {
    receivedA.push(req as { requestId: string; toolName: string })
  })

  // Must IMMEDIATELY flush session A's pending approval (and ONLY session A's, never session B's!)
  assert.equal(receivedA.length, 1)
  assert.equal(receivedA[0].requestId, expectedApprovalIdA)
  assert.equal(receivedA[0].toolName, 'write')

  // Approve session A's pending approval -> settles on Kernel and unblocks hookA!
  await coldEngine.events.respondToolApproval(expectedApprovalIdA, undefined)
  const outcomeA = await pendingCallA
  assert.equal(outcomeA, undefined)

  // Step 3: Cold-attach session B on the ALREADY-CONNECTED host with onToolApproval registered BEFORE create!
  // (This verifies session.open replays pending approvals even when events.subscribe does NOT run again!)
  const receivedB: Array<{ requestId: string; toolName: string }> = []
  coldEngine.events.onToolApproval('logical-cold-B', (req) => {
    receivedB.push(req as { requestId: string; toolName: string })
  })
  await coldEngine.sessions.create(
    makeCreateParams('logical-cold-B', projectDir, agentDir, {
      sessionManager: { kind: 'open', cwd: projectDir, path: createdB.sessionFile }
    })
  )
  assert.equal(receivedB.length, 1)
  assert.equal(receivedB[0].requestId, expectedApprovalIdB)
  assert.equal(receivedB[0].toolName, 'bash')

  // Deny session B's pending approval -> settles on Kernel and blocks hookB!
  await coldEngine.events.respondToolApproval(expectedApprovalIdB, {
    block: true,
    reason: 'User denied after cold attach'
  })
  const outcomeB = await pendingCallB
  assert.deepEqual(outcomeB, { block: true, reason: 'User denied after cold attach' })

  // Step 4: Verify already-settled approval is NOT replayed on another session.open
  assert.equal(core.pendingApprovalIdsForSession(kernelSessionIdA).length, 0)
  assert.equal(core.pendingApprovalIdsForSession(kernelSessionIdB).length, 0)
  assert.equal(core.replayPendingApprovalsForSession(kernelSessionIdA), 0)
  assert.equal(core.replayPendingApprovalsForSession(kernelSessionIdB), 0)
})

test('P0 #4: Desktop buffers pre-attach approvals deduplicated by approvalId and drops any cancelled before onToolApproval registers', async () => {
  const projectDir = makeTempDir('phi-p0-4-buf-proj-')
  const agentDir = makeTempDir('phi-p0-4-buf-agent-')

  let capturedSink!: RoutedSessionSink
  const engine = new SessionRoutingEngine(createLegacyStubEngine(), () => ({
    create: async (_params, _signal, sink): Promise<RoutedSessionDriver> => {
      capturedSink = sink
      // Emit two approvals (with duplicate of the first) BEFORE sessions.create returns & BEFORE onToolApproval registers!
      sink.approval?.({ requestId: 'appr-buf-1', toolName: 'write', input: { path: 'a.txt' } })
      sink.approval?.({ requestId: 'appr-buf-1', toolName: 'write', input: { path: 'a.txt' } })
      sink.approval?.({ requestId: 'appr-buf-2', toolName: 'bash', input: { command: 'rm -rf x' } })
      // Cancel appr-buf-2 BEFORE listener attaches
      sink.event({
        type: 'interaction_cancelled',
        kind: 'approval',
        id: 'appr-buf-2',
        sessionId: 'logical-buf',
        reason: 'policy_updated_allow'
      } as never)
      return {
        isLive: true,
        state: () => ({ messages: [], cwd: projectDir }),
        prompt: async () => ({ messages: [], cwd: projectDir }),
        followUp: async () => ({ messages: [], cwd: projectDir }),
        contextUsage: async () => null,
        rename: async () => ({ messages: [], cwd: projectDir }),
        abort: async () => ({ messages: [], cwd: projectDir }),
        dispose: async () => undefined,
        respondToolApproval: async () => ({ status: 'confirmed' })
      }
    }
  }))

  await engine.sessions.create(makeCreateParams('logical-buf', projectDir, agentDir))

  const received: Array<{ requestId: string }> = []
  engine.events.onToolApproval('logical-buf', (req) => {
    received.push(req as { requestId: string })
  })

  // Exactly 1 approval flushed: appr-buf-1 deduplicated to 1, appr-buf-2 dropped because cancelled
  assert.deepEqual(
    received.map((item) => item.requestId),
    ['appr-buf-1']
  )

  // Another duplicate after listener is attached is also suppressed (no duplicate dialog!)
  capturedSink.approval?.({ requestId: 'appr-buf-1', toolName: 'write', input: { path: 'a.txt' } })
  assert.equal(received.length, 1)
})

test('P0 #4: retiring a detached logical session does not poison reopening the same running session with its pending approval in the same engine', async () => {
  const projectDir = makeTempDir('phi-p0-4-reopen-proj-')
  const agentDir = makeTempDir('phi-p0-4-reopen-agent-')

  let respondCalls = 0
  const engine = new SessionRoutingEngine(createLegacyStubEngine(), () => ({
    create: async (_params, _signal, sink): Promise<RoutedSessionDriver> => {
      // Simulate Kernel replaying the still-pending approval during session.open
      sink.approval?.({ requestId: 'appr-reopen-1', toolName: 'write', input: { path: 'x.txt' } })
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

  // First attachment receives appr-reopen-1, then disposes/detaches locally without answering
  await engine.sessions.create(makeCreateParams('logical-reopen-1', projectDir, agentDir))
  const received1: Array<{ requestId: string }> = []
  engine.events.onToolApproval('logical-reopen-1', (req) => {
    received1.push(req as { requestId: string })
  })
  assert.deepEqual(
    received1.map((item) => item.requestId),
    ['appr-reopen-1']
  )
  await engine.sessions.dispose({ sessionId: 'logical-reopen-1' })

  // Late response from the retired attachment skips cleanly without throwing
  await engine.events.respondToolApproval('appr-reopen-1', undefined)
  assert.equal(respondCalls, 0)

  // Reopen the same running kernel session under a new logical session in the same engine
  await engine.sessions.create(makeCreateParams('logical-reopen-2', projectDir, agentDir))
  const received2: Array<{ requestId: string }> = []
  engine.events.onToolApproval('logical-reopen-2', (req) => {
    received2.push(req as { requestId: string })
  })
  assert.deepEqual(
    received2.map((item) => item.requestId),
    ['appr-reopen-1']
  )

  // Answering on the reopened session succeeds and delivers to the driver
  await engine.events.respondToolApproval('appr-reopen-1', undefined)
  assert.equal(respondCalls, 1)
})
