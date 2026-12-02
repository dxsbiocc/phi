import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

import { parseNotebook, type NotebookDocument } from '../src/shared/notebookDocument'
import { resolveBunExecutable } from '../src/main/agent/engine/bun-executable'
import {
  DEFAULT_JUPYTER_IDLE_TIMEOUT_MS,
  JupyterServerRegistry,
  type JupyterIdleTimerAdapter,
  type ManagedJupyterProcess
} from '../src/main/agent/notebook/analysis-jupyter-server'
import { JupyterIdleReaper } from '../src/main/agent/notebook/jupyter-idle-reaper'
import { createNotebookServerReadiness } from '../src/main/agent/notebook/notebook-server-readiness'
import {
  AnalysisNotebookSessionRegistry,
  FetchJupyterSessionClient,
  type JupyterFetch,
  type JupyterServerConnection,
  type JupyterSessionClient,
  type JupyterSessionCreateRequest,
  type JupyterSessionRecord
} from '../src/main/agent/notebook/analysis-jupyter-sessions'
import {
  AnalysisNotebookExecutor,
  type JupyterKernelClient,
  type JupyterKernelCompletionResult,
  type JupyterKernelExecuteResult
} from '../src/main/agent/notebook/analysis-jupyter-execution'
import type { AnalysisKernelDiagnostics } from '../src/main/agent/notebook/analysis-kernels'
import {
  DEFAULT_DESKTOP_MCP_SCOPE_IDLE_TIMEOUT_MS,
  DesktopMcpScopeIdleReaper,
  type DesktopMcpIdleTimerAdapter
} from '../src/main/agent/engine/in-process/desktop-mcp-idle-reaper'
import {
  BoundedLruMap,
  BoundedWeakLruCache,
  MAX_CACHED_CONTEXTS,
  MAX_MCP_USAGE_CACHE_ENTRIES,
  type SessionEntry,
  type WorkerAgentSession
} from '../src/main/agent/engine/in-process/state'

const execFileAsync = promisify(execFile)
const testFile = fileURLToPath(import.meta.url)
const MARKER = 'phi-idle-reclamation:ok'

type BunScenario = 'desktop-mcp-stdio' | 'dispose-session'

interface FakeTimerRecord {
  readonly id: number
  readonly delayMs: number
  readonly callback: () => void
  unrefCount: number
  cleared: boolean
  fired: boolean
}

function createFakeTimer(): {
  adapter: JupyterIdleTimerAdapter & DesktopMcpIdleTimerAdapter
  records: FakeTimerRecord[]
  pending: () => FakeTimerRecord[]
  fireNext: () => boolean
} {
  let nextId = 1
  const records: FakeTimerRecord[] = []
  const byHandle = new Map<object, FakeTimerRecord>()

  const adapter: JupyterIdleTimerAdapter & DesktopMcpIdleTimerAdapter = {
    setTimeout(callback, delayMs) {
      const record: FakeTimerRecord = {
        id: nextId++,
        delayMs,
        callback,
        unrefCount: 0,
        cleared: false,
        fired: false
      }
      const handle = {
        unref() {
          record.unrefCount += 1
          return handle
        }
      }
      records.push(record)
      byHandle.set(handle, record)
      return handle as unknown as ReturnType<typeof setTimeout>
    },
    clearTimeout(handle) {
      const record = byHandle.get(handle as unknown as object)
      if (record) record.cleared = true
    }
  }

  const pending = (): FakeTimerRecord[] =>
    records.filter((record) => !record.cleared && !record.fired)

  const fireNext = (): boolean => {
    const next = pending()[0]
    if (!next) return false
    next.fired = true
    next.callback()
    return true
  }

  return { adapter, records, pending, fireNext }
}

class FakeJupyterProcess extends EventEmitter implements ManagedJupyterProcess {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false
  killSignals: Array<NodeJS.Signals | undefined> = []

  constructor(readonly pid: number) {
    super()
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true
    this.killSignals.push(signal)
    this.emit('exit', 0, signal ?? null)
    return true
  }

  emitError(error: Error): void {
    this.emit('error', error)
  }
}

function makeProjectDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'phi-idle-reclaim-')))
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function sampleNotebook(): NotebookDocument {
  return parseNotebook({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' }
    },
    cells: [{ id: 'cell-1', cell_type: 'code', metadata: {}, source: 'print("ok")' }]
  })
}

function sampleKernels(): AnalysisKernelDiagnostics {
  return {
    jupyterServer: { available: true, command: 'jupyter', version: '2.14.0' },
    kernels: [
      {
        name: 'python3',
        displayName: 'Python 3',
        language: 'python',
        rawLanguage: 'python'
      }
    ],
    preferredKernelName: 'python3',
    hasPythonKernel: true,
    hasRKernel: false,
    messages: []
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function runDesktopMcpStdioScenario(): Promise<void> {
  const {
    closeAllDesktopMcpScopes,
    configureDesktopMcpIdleReclamation,
    desktopMcpIdleReaperStats,
    handleDesktopMcpRequest
  } = await import('../src/main/agent/engine/in-process/desktop-mcp-runtime')
  const { setWorkerOutbound } = await import('../src/main/agent/engine/in-process/ipc')
  setWorkerOutbound({
    send: () => undefined,
    event: () => undefined,
    hostRequest: async () => undefined
  } as never)

  const root = makeProjectDir()
  const agentDir = join(root, 'agent')
  const resourceCwd = join(root, 'anchor')
  await mkdir(agentDir)
  await mkdir(resourceCwd)

  const snapshot = join(root, 'stdio-state.json')
  const releaseFile = join(root, 'release-call')
  const slowServerScript = join(root, 'slow-mcp-server.mjs')
  await writeFile(
    slowServerScript,
    [
      "import { existsSync, writeFileSync } from 'node:fs'",
      "import { createInterface } from 'node:readline'",
      `const snapshotPath = ${JSON.stringify(snapshot)}`,
      `const releasePath = ${JSON.stringify(releaseFile)}`,
      'writeFileSync(snapshotPath, JSON.stringify({ pid: process.pid }))',
      'const rl = createInterface({ input: process.stdin })',
      'const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line)',
      '  if (msg.id === undefined) return',
      '  if (msg.method === "initialize") {',
      '    reply(msg.id, { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "slow-stdio", version: "1" } })',
      '  } else if (msg.method === "tools/list") {',
      '    reply(msg.id, { tools: [{ name: "echo", inputSchema: { type: "object", properties: { mode: { type: "string" } } } }] })',
      '  } else if (msg.method === "tools/call") {',
      '    const mode = msg.params?.arguments?.mode',
      '    if (mode === "hold") {',
      '      const poll = setInterval(() => {',
      '        if (!existsSync(releasePath)) return',
      '        clearInterval(poll)',
      '        reply(msg.id, { content: [{ type: "text", text: "held-complete" }] })',
      '      }, 15)',
      '      return',
      '    }',
      '    reply(msg.id, { content: [{ type: "text", text: "ok" }] })',
      '  }',
      '})',
      'rl.on("close", () => process.exit(0))'
    ].join('\n')
  )

  await writeFile(
    join(agentDir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        stdio: {
          type: 'stdio',
          command: process.execPath,
          args: [slowServerScript],
          cwd: agentDir,
          env: {},
          envPolicy: 'literal'
        }
      }
    }),
    { mode: 0o600 }
  )

  const fakeTimer = createFakeTimer()
  configureDesktopMcpIdleReclamation({ idleTimeoutMs: 5_000, timer: fakeTimer.adapter })
  try {
    const createPayload = (scopeId: string): Record<string, unknown> => ({
      scopeId,
      identity: {
        runtimeSessionId: 'runtime-1',
        sessionId: 'session-1',
        projectId: 'project-1',
        cwd: '/remote/project'
      },
      agentDir,
      resourceCwd,
      serverNames: ['stdio'],
      allowStdio: true,
      remoteProjectMcpServers: []
    })

    const created = (await handleDesktopMcpRequest(
      'mcp.desktopCreate',
      createPayload('scope-stdio-1')
    )) as { tools: Array<{ name: string; signature: string }> }

    assert.equal(created.tools.length, 1)
    assert.equal(desktopMcpIdleReaperStats().trackedScopes, 1)
    assert.equal(desktopMcpIdleReaperStats().armedTimers, 1)
    assert.equal(fakeTimer.pending()[0].unrefCount, 1)

    const { pid } = JSON.parse(await readFile(snapshot, 'utf8')) as { pid: number }
    assert.doesNotThrow(() => process.kill(pid, 0))

    // Start an in-flight call: idle timer MUST pause while call is running.
    const tool = created.tools[0]
    const heldCall = handleDesktopMcpRequest('mcp.desktopCall', {
      scopeId: 'scope-stdio-1',
      requestId: 'req-hold-1',
      toolCallId: 'tool-call-1',
      name: tool.name,
      signature: tool.signature,
      input: { mode: 'hold' }
    })
    assert.equal(desktopMcpIdleReaperStats().armedTimers, 0)
    assert.equal(fakeTimer.pending().length, 0)

    // Release the in-flight call and verify it completes cleanly & re-arms idle timer.
    await writeFile(releaseFile, 'go')
    const callResult = (await heldCall) as { content: Array<{ text: string }> }
    assert.equal(callResult.content[0].text, 'held-complete')
    assert.equal(desktopMcpIdleReaperStats().armedTimers, 1)
    assert.equal(fakeTimer.pending().length, 1)

    // Fire idle timer: scope closes, stdio child terminates, 0 timers remain.
    assert.equal(fakeTimer.fireNext(), true)
    await waitFor(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    })
    await waitFor(() => desktopMcpIdleReaperStats().trackedScopes === 0)
    assert.equal(desktopMcpIdleReaperStats().armedTimers, 0)
    assert.equal(fakeTimer.pending().length, 0)

    // Post-reclamation contracts match closed-scope behavior.
    await assert.rejects(
      handleDesktopMcpRequest('mcp.desktopCall', {
        scopeId: 'scope-stdio-1',
        requestId: 'req-after-reap',
        toolCallId: 'tool-call-2',
        name: tool.name,
        signature: tool.signature,
        input: { mode: 'fast' }
      }),
      /Desktop MCP resource unavailable/
    )
    assert.equal(
      await handleDesktopMcpRequest('mcp.desktopClose', { scopeId: 'scope-stdio-1' }),
      undefined
    )
    assert.equal(
      await handleDesktopMcpRequest('mcp.desktopCancel', { scopeId: 'scope-stdio-1' }),
      undefined
    )

    // Re-creating a fresh scope after idle reclamation succeeds cleanly and explicit close clears timers.
    const recreated = (await handleDesktopMcpRequest(
      'mcp.desktopCreate',
      createPayload('scope-stdio-1')
    )) as { tools: Array<{ name: string; signature: string }> }
    assert.equal(recreated.tools.length, 1)
    assert.equal(desktopMcpIdleReaperStats().armedTimers, 1)

    await handleDesktopMcpRequest('mcp.desktopClose', { scopeId: 'scope-stdio-1' })
    assert.equal(desktopMcpIdleReaperStats().trackedScopes, 0)
    assert.equal(desktopMcpIdleReaperStats().armedTimers, 0)
    assert.equal(fakeTimer.pending().length, 0)
  } finally {
    await closeAllDesktopMcpScopes()
    configureDesktopMcpIdleReclamation({
      idleTimeoutMs: DEFAULT_DESKTOP_MCP_SCOPE_IDLE_TIMEOUT_MS
    })
    await rm(root, { recursive: true, force: true })
  }
}

async function runDisposeSessionScenario(): Promise<void> {
  const { disposeSession, sessionMcpUsage } =
    await import('../src/main/agent/engine/in-process/session-runtime')
  const { mcpUsageCache, sessions } = await import('../src/main/agent/engine/in-process/state')

  const sessionId = 'idle-reclaim-dispose-session'
  let disposed = false
  let desktopMcpClosed = false
  let disconnectedAll = false
  let leaseReleased = false
  let vaultCleared = false

  const fakeSession = {
    agent: {
      state: { tools: [] },
      tokenizer: { countTokens: () => 0 }
    },
    getSelectedMCPToolNames: () => [],
    getToolByName: () => undefined,
    dispose: async () => {
      disposed = true
    }
  } as unknown as WorkerAgentSession

  const vault = {
    clear: () => {
      vaultCleared = true
    }
  } as unknown as SessionEntry['browserTextVault']
  const leases = new Map([
    [
      'mcp-a',
      {
        envId: 'env-1',
        release: () => {
          leaseReleased = true
        }
      }
    ]
  ])
  const transports = new Map([
    [
      'mcp-a',
      {
        stopping: false,
        drain: async () => undefined
      }
    ]
  ])

  const entry: SessionEntry = {
    result: { session: fakeSession } as SessionEntry['result'],
    agentDir: '/tmp/agent',
    browserTextVault: vault,
    mcpLeases: leases as unknown as SessionEntry['mcpLeases'],
    ownedMcpManager: {
      disconnectAll: async () => {
        disconnectedAll = true
      }
    } as unknown as SessionEntry['ownedMcpManager'],
    ownedStdioTransports: transports as unknown as SessionEntry['ownedStdioTransports'],
    closeDesktopMcp: async () => {
      desktopMcpClosed = true
    },
    planStepsProposal: async () => ({ ok: true }) as never
  }

  sessions.set(sessionId, entry)
  try {
    sessionMcpUsage(fakeSession)
    assert.equal(mcpUsageCache.has(fakeSession), true)

    await disposeSession({ sessionId })

    assert.equal(disposed, true)
    assert.equal(sessions.has(sessionId), false)
    assert.equal(mcpUsageCache.has(fakeSession), false)
    assert.equal(desktopMcpClosed, true)
    assert.equal(disconnectedAll, true)
    assert.equal(leaseReleased, true)
    assert.equal(vaultCleared, true)
    assert.equal(leases.size, 0)
    assert.equal(transports.size, 0)
    assert.equal(entry.planStepsProposal, undefined)
    assert.equal(entry.ownedMcpManager, undefined)
    assert.equal(entry.closeDesktopMcp, undefined)
  } finally {
    sessions.delete(sessionId)
    mcpUsageCache.delete(fakeSession)
  }
}

if (process.env.PHI_IDLE_RECLAIM_SCENARIO) {
  const scenario = process.env.PHI_IDLE_RECLAIM_SCENARIO as BunScenario
  if (scenario === 'desktop-mcp-stdio') await runDesktopMcpStdioScenario()
  else if (scenario === 'dispose-session') await runDisposeSessionScenario()
  else throw new Error(`Unknown scenario: ${scenario}`)
  console.log(MARKER)
  process.exit(0)
}

test('JupyterServerRegistry defaults to 30m idle timeout, unrefs timers, and disables with 0', async (t) => {
  assert.equal(DEFAULT_JUPYTER_IDLE_TIMEOUT_MS, 30 * 60 * 1000)

  const project = makeProjectDir()
  t.after(() => rm(project, { recursive: true, force: true }))

  const fakeTimer = createFakeTimer()
  const registry = new JupyterServerRegistry({
    readyProbeAttempts: 1,
    readyProbeIntervalMs: 0,
    readyProbe: async () => true,
    idleTimer: fakeTimer.adapter,
    createProcess: () => new FakeJupyterProcess(1001)
  })
  t.after(() => registry.disposeAll())

  registry.start(project)
  await waitFor(() => registry.status(project).state === 'ready')

  assert.equal(fakeTimer.pending().length, 1)
  assert.equal(fakeTimer.pending()[0].delayMs, DEFAULT_JUPYTER_IDLE_TIMEOUT_MS)
  assert.equal(fakeTimer.pending()[0].unrefCount, 1)

  registry.disposeAll()
  assert.equal(fakeTimer.pending().length, 0)

  const disabledTimer = createFakeTimer()
  const disabledRegistry = new JupyterServerRegistry({
    readyProbeAttempts: 1,
    readyProbeIntervalMs: 0,
    readyProbe: async () => true,
    idleTimeoutMs: 0,
    idleTimer: disabledTimer.adapter,
    createProcess: () => new FakeJupyterProcess(1002)
  })
  t.after(() => disabledRegistry.disposeAll())

  disabledRegistry.start(project)
  await waitFor(() => disabledRegistry.status(project).state === 'ready')
  disabledRegistry.beginActivity(project)
  disabledRegistry.endActivity(project)
  disabledRegistry.touchActivity(project)
  assert.equal(disabledTimer.records.length, 0)
})

test('JupyterServerRegistry never reaps while starting or active, resets on touchActivity, and reaps when idle', async (t) => {
  const project = makeProjectDir()
  t.after(() => rm(project, { recursive: true, force: true }))

  let currentMs = Date.UTC(2026, 11, 1, 0, 0, 0)
  const fakeTimer = createFakeTimer()
  let resolveReady!: (ready: boolean) => void
  const readyGate = new Promise<boolean>((resolve) => {
    resolveReady = resolve
  })
  let proc!: FakeJupyterProcess
  const registry = new JupyterServerRegistry({
    readyProbeAttempts: 1,
    readyProbeIntervalMs: 0,
    readyProbe: async () => readyGate,
    idleTimeoutMs: 10_000,
    idleTimer: fakeTimer.adapter,
    now: () => new Date(currentMs),
    createProcess: () => (proc = new FakeJupyterProcess(2001))
  })
  t.after(() => registry.disposeAll())

  registry.start(project)
  assert.equal(registry.status(project).state, 'starting')
  assert.equal(fakeTimer.pending().length, 0)

  resolveReady(true)
  await waitFor(() => registry.status(project).state === 'ready')
  assert.equal(fakeTimer.pending().length, 1)
  const firstTimer = fakeTimer.pending()[0]

  currentMs += 5_000
  registry.touchActivity(project)
  assert.equal(firstTimer.cleared, true)
  assert.equal(fakeTimer.pending().length, 1)

  // Nested active operations suspend idle reaping until the last one completes.
  registry.beginActivity(project)
  registry.beginActivity(project)
  assert.equal(fakeTimer.pending().length, 0)

  registry.endActivity(project)
  assert.equal(fakeTimer.pending().length, 0)

  registry.endActivity(project)
  assert.equal(fakeTimer.pending().length, 1)
  assert.equal(proc.killed, false)

  assert.equal(fakeTimer.fireNext(), true)
  assert.equal(proc.killed, true)
  assert.deepEqual(proc.killSignals, ['SIGTERM'])
  const status = registry.status(project)
  assert.equal(status.state, 'stopped')
  assert.equal(status.hasEndpoint, false)
  assert.equal(status.messageCode, 'stopped')
  assert.equal(registry.connection(project), null)
  assert.deepEqual(registry.activeStatuses(), [])
  assert.equal(fakeTimer.pending().length, 0)
})

test('JupyterServerRegistry clears idle timers on stop, disposeAll, process exit, and process error', async (t) => {
  const project = makeProjectDir()
  t.after(() => rm(project, { recursive: true, force: true }))

  for (const mode of ['stop', 'disposeAll', 'exit', 'error'] as const) {
    const fakeTimer = createFakeTimer()
    let proc!: FakeJupyterProcess
    const registry = new JupyterServerRegistry({
      readyProbeAttempts: 1,
      readyProbeIntervalMs: 0,
      readyProbe: async () => true,
      idleTimeoutMs: 5_000,
      idleTimer: fakeTimer.adapter,
      createProcess: () => (proc = new FakeJupyterProcess(3000))
    })

    registry.start(project)
    await waitFor(() => registry.status(project).state === 'ready')
    assert.equal(fakeTimer.pending().length, 1, `expected armed timer before ${mode}`)

    if (mode === 'stop') registry.stop(project)
    else if (mode === 'disposeAll') registry.disposeAll()
    else if (mode === 'exit') proc.emit('exit', 0, null)
    else proc.emitError(new Error('boom'))

    assert.equal(fakeTimer.pending().length, 0, `timer leaked after ${mode}`)
    assert.equal(registry.connection(project), null)
    registry.disposeAll()
  }
})

test('JupyterIdleReaper defends against reaping while active or not ready', () => {
  const fakeTimer = createFakeTimer()
  let ready = true
  let idleCount = 0
  const reaper = new JupyterIdleReaper({ idleTimeoutMs: 1_000, timer: fakeTimer.adapter })

  reaper.register({
    projectCwd: '/proj',
    runtimeId: 'rt-1',
    isReady: () => ready,
    onIdle: () => {
      idleCount += 1
    }
  })
  reaper.markReady('/proj', 'rt-1')
  assert.equal(reaper.armedTimerCount(), 1)
  const scheduled = fakeTimer.pending()[0]

  // Simulate a timer callback racing with a state transition to not-ready.
  ready = false
  scheduled.fired = true
  scheduled.callback()
  assert.equal(idleCount, 0)

  // Re-arm while ready, then verify active operation prevents reaping.
  ready = true
  reaper.touchActivity('/proj')
  const second = fakeTimer.pending()[0]
  reaper.beginActivity('/proj')
  assert.equal(second.cleared, true)
  second.callback()
  assert.equal(idleCount, 0)
  assert.equal(reaper.activeOperationCount('/proj'), 1)

  reaper.endActivity('/proj')
  assert.equal(reaper.activeOperationCount('/proj'), 0)
  assert.equal(fakeTimer.fireNext(), true)
  assert.equal(idleCount, 1)
  assert.equal(reaper.armedTimerCount(), 0)
})

test('in-flight notebook session and execution operations pause local Jupyter idle reaping and restart transparently after idle shutdown', async (t) => {
  const project = makeProjectDir()
  t.after(() => rm(project, { recursive: true, force: true }))
  const notebookPath = join(project, 'demo.ipynb')

  const fakeTimer = createFakeTimer()
  const spawned: FakeJupyterProcess[] = []
  const serverRegistry = new JupyterServerRegistry({
    readyProbeAttempts: 1,
    readyProbeIntervalMs: 0,
    readyProbe: async () => true,
    idleTimeoutMs: 5_000,
    idleTimer: fakeTimer.adapter,
    createProcess: () => {
      const proc = new FakeJupyterProcess(4000 + spawned.length)
      spawned.push(proc)
      return proc
    }
  })
  t.after(() => serverRegistry.disposeAll())

  let createGate = deferred<JupyterSessionRecord>()
  let deleteGate = deferred<void>()
  const interruptGate = deferred<void>()
  let executeGate = deferred<JupyterKernelExecuteResult>()
  const completeGate = deferred<JupyterKernelCompletionResult>()
  const deletedSessionIds: string[] = []
  const createdRuntimes: Array<string | undefined> = []

  const sessionClient: JupyterSessionClient = {
    async createSession(connection) {
      createdRuntimes.push(connection.runtimeId)
      return createGate.promise
    },
    async deleteSession(_connection, sessionId) {
      deletedSessionIds.push(sessionId)
      return deleteGate.promise
    },
    async interruptKernel() {
      return interruptGate.promise
    }
  }
  const kernelClient: JupyterKernelClient = {
    async executeCode() {
      return executeGate.promise
    },
    async completeCode() {
      return completeGate.promise
    }
  }

  const sessionsRegistry = new AnalysisNotebookSessionRegistry({
    client: sessionClient,
    getConnection: (cwd) => serverRegistry.connection(cwd)
  })
  const executor = new AnalysisNotebookExecutor({ client: kernelClient })
  const { ensureJupyterServerReady } = createNotebookServerReadiness({
    jupyterServerRegistry: serverRegistry,
    delay: async () => new Promise((resolve) => setTimeout(resolve, 0))
  })

  await ensureJupyterServerReady(project)
  assert.equal(spawned.length, 1)
  assert.equal(fakeTimer.pending().length, 1)
  const firstRuntimeId = serverRegistry.connection(project)?.runtimeId
  assert.ok(firstRuntimeId)

  // 1. In-flight createSession pauses idle timer until resolved.
  const ensurePending = sessionsRegistry.ensureSession({
    projectCwd: project,
    notebookPath,
    document: sampleNotebook(),
    kernels: sampleKernels()
  })
  assert.equal(fakeTimer.pending().length, 0)
  createGate.resolve({
    id: 'session-1',
    kernelId: 'kernel-1',
    kernelName: 'python3',
    executionState: 'idle'
  })
  await ensurePending
  assert.equal(fakeTimer.pending().length, 1)

  const target1 = sessionsRegistry.executionTarget(project, notebookPath)
  assert.ok(target1)

  // 2. In-flight cell execution pauses idle timer until resolved.
  const runPending = executor.executeCell({
    connection: target1.connection,
    sessionId: target1.sessionId,
    kernelId: target1.kernelId,
    cell: sampleNotebook().cells[0]
  })
  assert.equal(fakeTimer.pending().length, 0)
  executeGate.resolve({ executionCount: 1, outputs: [], status: 'ok' })
  await runPending
  assert.equal(fakeTimer.pending().length, 1)

  // 3. In-flight completion pauses idle timer until resolved.
  const completePending = executor.completeCode({
    connection: target1.connection,
    sessionId: target1.sessionId,
    kernelId: target1.kernelId,
    code: 'pr',
    cursorPosition: 2
  })
  assert.equal(fakeTimer.pending().length, 0)
  completeGate.resolve({
    matches: ['print'],
    cursorStart: 0,
    cursorEnd: 2,
    metadata: {},
    status: 'ok'
  })
  await completePending
  assert.equal(fakeTimer.pending().length, 1)

  // 4. In-flight interrupt pauses idle timer until resolved.
  const interruptPending = sessionsRegistry.interruptSession(project, notebookPath)
  assert.equal(fakeTimer.pending().length, 0)
  interruptGate.resolve(undefined)
  await interruptPending
  assert.equal(fakeTimer.pending().length, 1)

  // 5. Idle timeout reaps server #1 cleanly.
  assert.equal(fakeTimer.fireNext(), true)
  assert.equal(spawned[0].killed, true)
  assert.equal(serverRegistry.status(project).state, 'stopped')
  assert.equal(serverRegistry.connection(project), null)
  assert.equal(sessionsRegistry.executionTarget(project, notebookPath), null)

  // 6. Subsequent notebook execution transparently restarts server #2 and recreates the session.
  await ensureJupyterServerReady(project)
  assert.equal(spawned.length, 2)
  const secondRuntimeId = serverRegistry.connection(project)?.runtimeId
  assert.ok(secondRuntimeId)
  assert.notEqual(secondRuntimeId, firstRuntimeId)

  createGate = deferred<JupyterSessionRecord>()
  createGate.resolve({
    id: 'session-2',
    kernelId: 'kernel-2',
    kernelName: 'python3',
    executionState: 'idle'
  })
  const recreated = await sessionsRegistry.ensureSession({
    projectCwd: project,
    notebookPath,
    document: sampleNotebook(),
    kernels: sampleKernels()
  })
  assert.equal(recreated.sessionId, 'session-2')
  assert.deepEqual(createdRuntimes, [firstRuntimeId, secondRuntimeId])
  assert.deepEqual(deletedSessionIds, [])

  const target2 = sessionsRegistry.executionTarget(project, notebookPath)
  assert.ok(target2)
  executeGate = deferred<JupyterKernelExecuteResult>()
  executeGate.resolve({ executionCount: 1, outputs: [], status: 'ok' })
  const secondRun = await executor.executeCell({
    connection: target2.connection,
    sessionId: target2.sessionId,
    kernelId: target2.kernelId,
    cell: sampleNotebook().cells[0]
  })
  assert.equal(secondRun.state, 'idle')

  // 7. In-flight closeSession also pauses idle timer until resolved.
  deleteGate = deferred<void>()
  const closePending = sessionsRegistry.closeSession(project, notebookPath)
  assert.equal(fakeTimer.pending().length, 0)
  deleteGate.resolve(undefined)
  await closePending
  assert.equal(fakeTimer.pending().length, 1)
  assert.deepEqual(deletedSessionIds, ['session-2'])
})

test('FetchJupyterSessionClient bounds its XSRF cache across many server restarts', async () => {
  const getPaths: string[] = []
  const fetchImpl: JupyterFetch = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/') {
      getPaths.push(url.port)
      return new Response('<html></html>', {
        status: 200,
        headers: { 'set-cookie': '_xsrf=tok; Path=/' }
      })
    }
    return new Response(
      JSON.stringify({
        id: 's1',
        kernel: { id: 'k1', name: 'python3', execution_state: 'idle' }
      }),
      { status: 201, headers: { 'content-type': 'application/json' } }
    )
  }
  const client = new FetchJupyterSessionClient(fetchImpl)
  const req: JupyterSessionCreateRequest = {
    projectCwd: '/p',
    notebookPath: '/p/a.ipynb',
    notebookRelativePath: 'a.ipynb',
    notebookName: 'a.ipynb',
    kernelName: 'python3'
  }

  for (let i = 1; i <= 40; i += 1) {
    const conn: JupyterServerConnection = {
      url: `http://127.0.0.1:${30_000 + i}/`,
      runtimeId: `rt-${i}`
    }
    await client.createSession(conn, req)
  }
  assert.equal(getPaths.length, 40)

  // Most recent runtime hits cache without a new GET /.
  await client.createSession({ url: 'http://127.0.0.1:30040/', runtimeId: 'rt-40' }, req)
  assert.equal(getPaths.length, 40)

  // Oldest runtime was evicted past the 32-entry cap, so it re-fetches GET /.
  await client.createSession({ url: 'http://127.0.0.1:30001/', runtimeId: 'rt-1' }, req)
  assert.equal(getPaths.length, 41)
})

test('DesktopMcpScopeIdleReaper defaults to 30m, unrefs timers, protects initializing and active calls, and clears cleanly', () => {
  assert.equal(DEFAULT_DESKTOP_MCP_SCOPE_IDLE_TIMEOUT_MS, 30 * 60 * 1000)

  const fakeTimer = createFakeTimer()
  let nowMs = 1_000
  let activeCalls = 0
  let open = true
  const reaped: string[] = []
  const reaper = new DesktopMcpScopeIdleReaper({
    timer: fakeTimer.adapter,
    now: () => nowMs
  })

  reaper.register('scope-1', {
    hasActiveCalls: () => activeCalls > 0,
    isOpen: () => open,
    onIdle: () => reaped.push('scope-1')
  })
  // Never armed while still initializing.
  reaper.touch('scope-1')
  assert.equal(reaper.stats().armedTimers, 0)

  // Armed once ready with default 30m timeout and .unref().
  nowMs = 2_000
  reaper.markReady('scope-1')
  assert.equal(reaper.stats().armedTimers, 1)
  assert.equal(reaper.lastActivityAt('scope-1'), 2_000)
  assert.equal(fakeTimer.pending()[0].delayMs, DEFAULT_DESKTOP_MCP_SCOPE_IDLE_TIMEOUT_MS)
  assert.equal(fakeTimer.pending()[0].unrefCount, 1)

  // Concurrent calls suspend idle timer until ALL calls complete.
  nowMs = 3_000
  activeCalls = 1
  reaper.pause('scope-1')
  assert.equal(reaper.stats().armedTimers, 0)
  activeCalls = 2
  reaper.pause('scope-1')

  nowMs = 4_000
  activeCalls = 1
  reaper.onCallFinished('scope-1')
  assert.equal(reaper.stats().armedTimers, 0)

  nowMs = 5_000
  activeCalls = 0
  reaper.onCallFinished('scope-1')
  assert.equal(reaper.stats().armedTimers, 1)
  assert.equal(reaper.lastActivityAt('scope-1'), 5_000)

  // Idle timer fires and reaps cleanly.
  assert.equal(fakeTimer.fireNext(), true)
  assert.deepEqual(reaped, ['scope-1'])
  assert.equal(reaper.stats().trackedScopes, 0)
  assert.equal(reaper.stats().armedTimers, 0)

  // idleTimeoutMs: 0 disables reclamation.
  reaper.configure({ idleTimeoutMs: 0, timer: fakeTimer.adapter, now: () => nowMs })
  open = true
  reaper.register('scope-2', {
    hasActiveCalls: () => false,
    isOpen: () => open,
    onIdle: () => reaped.push('scope-2')
  })
  reaper.markReady('scope-2')
  assert.equal(reaper.stats().armedTimers, 0)
  reaper.clearAll()
  assert.equal(reaper.stats().trackedScopes, 0)
})

test('BoundedWeakLruCache and BoundedLruMap enforce LRU bounds and refresh recency', () => {
  assert.equal(MAX_CACHED_CONTEXTS, 16)
  assert.equal(MAX_MCP_USAGE_CACHE_ENTRIES, 64)

  const lruMap = new BoundedLruMap<string, number>(3)
  lruMap.set('a', 1).set('b', 2).set('c', 3)
  assert.equal(lruMap.get('a'), 1) // 'a' becomes MRU; 'b' is now LRU.
  lruMap.set('d', 4)
  assert.equal(lruMap.has('b'), false)
  assert.deepEqual([...lruMap.keys()], ['c', 'a', 'd'])

  const k1 = { id: 1 }
  const k2 = { id: 2 }
  const k3 = { id: 3 }
  const k4 = { id: 4 }
  const weakLru = new BoundedWeakLruCache<{ id: number }, string>(3)
  weakLru.set(k1, 'one').set(k2, 'two').set(k3, 'three')
  assert.equal(weakLru.size, 3)
  assert.equal(weakLru.get(k1), 'one') // k1 promoted; k2 is now LRU.
  weakLru.set(k4, 'four')
  assert.equal(weakLru.size, 3)
  assert.equal(weakLru.has(k2), false)
  assert.equal(weakLru.get(k1), 'one')
  assert.equal(weakLru.get(k3), 'three')
  assert.equal(weakLru.get(k4), 'four')
  assert.equal(weakLru.delete(k3), true)
  assert.equal(weakLru.size, 2)
  weakLru.clear()
  assert.equal(weakLru.size, 0)
})

for (const scenario of ['desktop-mcp-stdio', 'dispose-session'] as const) {
  test(`in-process worker idle reclamation: ${scenario}`, async () => {
    const home = await mkdtemp(join(tmpdir(), 'phi-idle-reclaim-bun-'))
    try {
      const result = await execFileAsync(resolveBunExecutable(), ['--no-env-file', testFile], {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: process.env.TMPDIR,
          PI_CODING_AGENT_DIR: home,
          PHI_IDLE_RECLAIM_SCENARIO: scenario
        },
        timeout: 60_000,
        maxBuffer: 1024 * 1024
      })
      assert.match(result.stdout, new RegExp(MARKER))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
}
