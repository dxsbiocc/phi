import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import test from 'node:test'

import { IPC } from '../src/shared/ipcChannels'
import type { JsonValue, ProtocolError } from '../src/shared/kernel-protocol'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import type { PermissionMode } from '../src/main/agent/projects'
import type { ToolCallApprovalHandler } from '../src/main/agent/runtime/runtime-tool-approval'
import type { ToolApprovalRequest } from '../src/main/agent/tool-approval'
import type { DesktopMcpAdapter } from '../src/main/agent/engine/rpc/desktop-mcp-types'
import type {
  PhiEngine,
  PhiTool,
  PhiToolApproval,
  ToolApprovalRequest as EngineToolApprovalRequest
} from '../src/main/agent/engine/types'
import {
  KernelProtocolClient,
  type KernelClientTransport
} from '../src/main/agent/engine/kernel-client'
import {
  canonicalDesktopMcpInputDigest,
  DesktopMcpApprovalGate
} from '../src/main/agent/engine/kernel-host/desktop-mcp-approval-gate'
import { DESKTOP_MCP_HOST_CAPABILITIES } from '../src/main/agent/engine/kernel-host/desktop-mcp-broker'
import { toOmpCustomTool } from '../src/main/agent/engine/tool-adapter'
import { SessionKeyRegistry } from '../src/main/app-state/session-key-registry'
import { SessionPreferences } from '../src/main/app-state/session-preferences'
import { SessionState } from '../src/main/app-state/session-state'
import { SessionLifecycle, StaleSessionError } from '../src/main/agent/session/session-lifecycle'
import type { AgentSessionCreationDeps } from '../src/main/session-runtime/agent-session-creation'

const electronMockUrl = 'phi-test:desktop-mcp-ask-approval-electron'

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
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getLocale: () => 'en-US'
        };
        export const __electronMock = {
          reset() { state.focusedWindow = null; state.windows = []; },
          setFocusedWindow(window) { state.focusedWindow = window; },
          setWindows(windows) { state.windows = windows; }
        };
      `
    }
  }
})

type ElectronMock = {
  reset(): void
  setFocusedWindow(window: FakeWindow | null): void
  setWindows(windows: FakeWindow[]): void
}

class FakeWebContents extends EventEmitter {
  destroyed = false
  readonly sent: Array<{ channel: string; payload: unknown }> = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
    this.emit('sent', channel, payload)
  }
}

class FakeWindow extends EventEmitter {
  destroyed = false
  readonly webContents = new FakeWebContents()

  isDestroyed(): boolean {
    return this.destroyed
  }
}

class PairedTransport implements FrameTransport, KernelClientTransport {
  peer?: PairedTransport
  private readonly lines = new Set<(line: string) => void>()
  private readonly closes = new Set<() => void>()

  send(line: string): void {
    queueMicrotask(() => {
      for (const listener of this.peer?.lines ?? []) listener(line)
    })
  }

  onLine(callback: (line: string) => void): void {
    this.lines.add(callback)
  }

  onClose(callback: () => void): void {
    this.closes.add(callback)
  }

  close(): void {
    for (const listener of this.closes) listener()
    for (const listener of this.peer?.closes ?? []) listener()
  }
}

function pair(): [PairedTransport, PairedTransport] {
  const client = new PairedTransport()
  const server = new PairedTransport()
  client.peer = server
  server.peer = client
  return [client, server]
}

const { __electronMock } = (await import('electron')) as unknown as {
  __electronMock: ElectronMock
}

const { createSessionCreationApprovalDependencies, createSessionCreationExtensionFactories } =
  await import('../src/main/agent/session/session-creation-approvals')
const { resolveRuntimeToolApproval } =
  await import('../src/main/agent/runtime/runtime-tool-approval')
const { projectKernelEvent } = await import('../src/main/agent/engine/kernel-event-projection')
const { cancelToolApprovals, resolveToolApproval, TOOL_DENIED_REASON } =
  await import('../src/main/agent/tool-approval')
const { AppKernelDesktopServices } = await import('../src/main/agent/app-kernel-desktop-services')
const { phiOnlySessionPath } = await import('../src/main/agent/session/sessions')
const { createSessionResolution } = await import('../src/main/session-runtime/session-resolution')
const { createAgentSessionCreation } =
  await import('../src/main/session-runtime/agent-session-creation')
const {
  assembleSessionCreationResources,
  createSessionCreationResourceLookup,
  emptySessionCreationAgentScan
} = await import('../src/main/agent/session/session-creation-resources')
const { buildSessionCreationOptions } =
  await import('../src/main/agent/session/session-creation-options')

interface MockMcpToolSpec {
  readonly name: string
  signature: string
  readonly approval: PhiToolApproval | undefined
  readonly parameters?: Record<string, unknown>
  readonly onExecute?: (input: Record<string, unknown>) => void
}

interface CountingMockAdapter {
  readonly adapter: DesktopMcpAdapter
  readonly counts: Map<string, number>
  readonly lastInputs: Map<string, Record<string, unknown>>
  setSignature(name: string, nextSignature: string): void
}

const DEFAULT_MOCK_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    env: { type: 'string' },
    dryRun: { type: 'boolean' },
    nested: { type: 'object' },
    path: { type: 'string' },
    content: { type: 'string' },
    step: { type: 'number' },
    q: { type: 'string' },
    item: { type: 'number' },
    k: { type: 'string' },
    amount: { type: 'number' },
    x: { type: 'number' },
    payload: { type: 'object' }
  }
}

function createCountingAdapter(input: {
  logicalSessionId: string
  phiSessionId: string
  projectId: string
  cwd: string
  tools: readonly MockMcpToolSpec[]
}): CountingMockAdapter {
  const counts = new Map<string, number>()
  const lastInputs = new Map<string, Record<string, unknown>>()
  const catalog = input.tools.map((spec) => ({
    name: spec.name,
    label: spec.name,
    description: `Mock desktop MCP tool ${spec.name}`,
    parameters: spec.parameters ?? DEFAULT_MOCK_SCHEMA,
    signature: spec.signature
  }))
  const tools: PhiTool[] = input.tools.map((spec) => ({
    name: spec.name,
    label: spec.name,
    description: `Mock desktop MCP tool ${spec.name}`,
    parameters: spec.parameters ?? DEFAULT_MOCK_SCHEMA,
    site: 'host',
    async execute(_toolCallId, params) {
      counts.set(spec.name, (counts.get(spec.name) ?? 0) + 1)
      lastInputs.set(spec.name, params as Record<string, unknown>)
      spec.onExecute?.(params as Record<string, unknown>)
      return { content: [{ type: 'text', text: `${spec.name}:${counts.get(spec.name)}` }] }
    }
  }))
  const approvalByName = new Map(input.tools.map((spec) => [spec.name, spec.approval]))
  const adapter: DesktopMcpAdapter = {
    identity: {
      runtimeSessionId: input.logicalSessionId,
      sessionId: input.phiSessionId,
      projectId: input.projectId,
      cwd: input.cwd
    },
    tools,
    catalog,
    skipped: [],
    approvalFor: (name) => approvalByName.get(name),
    retire: () => {},
    close: async () => {}
  }
  return {
    adapter,
    counts,
    lastInputs,
    setSignature(name, nextSignature) {
      const entry = catalog.find((item) => item.name === name)
      if (entry) entry.signature = nextSignature
    }
  }
}

interface SessionHarness {
  readonly kernelSessionId: string
  readonly logicalSessionId: string
  readonly phiSessionId: string
  readonly bindingId: string
  readonly cwd: string
  readonly adapter: CountingMockAdapter
  mode: PermissionMode
  readonly handler: ToolCallApprovalHandler
  readonly controller: AbortController
  listTools(): Promise<Array<{ name: string; signature: string }>>
  callBroker(params: {
    toolCallId: string
    name: string
    signature: string
    input: Record<string, unknown>
  }): Promise<Record<string, JsonValue>>
  closeBrokerSession(): Promise<void>
}

interface TestWorld {
  readonly gate: DesktopMcpApprovalGate
  readonly core: KernelProtocolCore
  readonly window: FakeWindow
  readonly prompts: ToolApprovalRequest[]
  readonly approvedLedgerIds: string[]
  readonly services: InstanceType<typeof AppKernelDesktopServices>
  nowMs: number
  attachSession(input: {
    id: string
    mode: PermissionMode
    tools: readonly MockMcpToolSpec[]
    kernelSessionId?: string
    logicalSessionId?: string
    phiSessionId?: string
    bindingId?: string
  }): SessionHarness
  reconnectClient(): Promise<void>
  close(): Promise<void>
}

async function createWorld(
  options: {
    ticketTtlMs?: number
    useLiveModeResolver?: boolean
    classifyLocal?: (
      toolName: string,
      input: Record<string, unknown>
    ) => PhiToolApproval | undefined
    customPermissionMode?: (
      sessionKey: string,
      snapshot: { path: string | undefined; cwd: string; permissionMode: string }
    ) => PermissionMode
  } = {}
): Promise<TestWorld> {
  __electronMock.reset()
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  __electronMock.setWindows([window])

  const prompts: ToolApprovalRequest[] = []
  const approvedLedgerIds: string[] = []
  window.webContents.on('sent', (channel: string, payload: unknown) => {
    if (channel === IPC.tool.approvalRequested) {
      prompts.push(payload as ToolApprovalRequest)
    }
  })

  const sessionsByKernel = new Map<
    string,
    {
      logicalSessionId: string
      kernelSessionId: string
      phiSessionId: string
      bindingId: string
      cwd: string
      adapter: CountingMockAdapter
      getMode: () => PermissionMode
    }
  >()
  const modesByKey = new Map<string, () => PermissionMode>()

  let nowMs = 1_000_000
  const gate = new DesktopMcpApprovalGate({
    now: () => nowMs,
    ...(options.ticketTtlMs !== undefined ? { ticketTtlMs: options.ticketTtlMs } : {}),
    ...(options.useLiveModeResolver !== false
      ? {
          resolvePermissionMode: ({ kernelSessionId }) =>
            sessionsByKernel.get(kernelSessionId)?.getMode()
        }
      : {})
  })

  const approvalDeps = createSessionCreationApprovalDependencies({
    classifyLocal: options.classifyLocal ?? (() => undefined),
    desktopMcpGate: gate,
    permissionMode:
      options.customPermissionMode ?? ((sessionKey) => modesByKey.get(sessionKey)?.() ?? 'ask'),
    activeRun: (sessionKey) => ({
      phiSessionId: sessionKey,
      sessionGeneration: 1,
      runId: `run-${sessionKey}`
    }),
    sessionPath: phiOnlySessionPath,
    background: {
      backgroundRequested: () => undefined,
      backgroundResolved: () => undefined
    },
    runner: {
      requested: () => undefined,
      approved: (_sessionId, approvalId) => {
        approvedLedgerIds.push(approvalId)
      },
      denied: () => undefined,
      cancelled: () => undefined
    }
  })

  const services = new AppKernelDesktopServices(
    {
      loadDesktopTools: async (identity: { runtimeSessionId: string; cwd: string }) => {
        const match = [...sessionsByKernel.values()].find(
          (entry) =>
            entry.logicalSessionId === identity.runtimeSessionId && entry.cwd === identity.cwd
        )
        return match ? { desktopMcp: match.adapter.adapter } : {}
      }
    } as never,
    { hostServices: { invoke: async () => undefined } } as never,
    gate
  )

  const core = new KernelProtocolCore({ kernelVersion: 'test', ompVersion: 'test' })
  let connectionCounter = 0
  let currentClient: KernelProtocolClient | undefined
  let currentTransport: PairedTransport | undefined
  let removeServicesClient: (() => void) | undefined

  const connectClient = async (): Promise<void> => {
    removeServicesClient?.()
    if (currentClient) await currentClient.close()
    currentTransport?.close()

    connectionCounter += 1
    const [clientTransport, serverTransport] = pair()
    currentTransport = clientTransport
    core.attachTransport(serverTransport, {
      trusted: true,
      connectionId: `desktop-${connectionCounter}`
    })
    currentClient = new KernelProtocolClient(clientTransport)
    removeServicesClient = services.configureClient(
      currentClient as never,
      {
        hostKey: 'ssh:test-host',
        resolveSession: (kernelSessionId: string) => {
          const entry = sessionsByKernel.get(kernelSessionId)
          if (!entry) return undefined
          return {
            logicalSessionId: entry.logicalSessionId,
            kernelSessionId: entry.kernelSessionId,
            params: {
              sessionId: entry.logicalSessionId,
              phiSessionId: entry.phiSessionId,
              agentDir: '/desktop/agent',
              cwd: entry.cwd,
              enableToolApproval: true,
              desktopMcp: { bindingId: entry.bindingId },
              remoteProject: {
                phiSessionId: entry.phiSessionId,
                projectId: `project-${entry.phiSessionId}`,
                location: {
                  kind: 'ssh',
                  hostProfileId: 'test-host',
                  remoteRoot: entry.cwd,
                  canonicalRoot: entry.cwd
                }
              }
            }
          }
        },
        snapshotSession: () => undefined
      } as never
    )
    await currentClient.hello({ hostCapabilities: [...DESKTOP_MCP_HOST_CAPABILITIES] })
  }

  await connectClient()

  const controllers: AbortController[] = []
  return {
    gate,
    core,
    window,
    prompts,
    approvedLedgerIds,
    services,
    get nowMs() {
      return nowMs
    },
    set nowMs(value: number) {
      nowMs = value
    },
    attachSession(input) {
      const kernelSessionId = input.kernelSessionId ?? `kernel-${input.id}`
      const logicalSessionId = input.logicalSessionId ?? `logical-${input.id}`
      const phiSessionId = input.phiSessionId ?? `phi-${input.id}`
      const bindingId = input.bindingId ?? phiSessionId
      const cwd = `/remote/${input.id}`
      const adapter = createCountingAdapter({
        logicalSessionId,
        phiSessionId,
        projectId: `project-${phiSessionId}`,
        cwd,
        tools: input.tools
      })
      const controller = new AbortController()
      controllers.push(controller)

      const harness: SessionHarness = {
        kernelSessionId,
        logicalSessionId,
        phiSessionId,
        bindingId,
        cwd,
        adapter,
        mode: input.mode,
        controller,
        handler: () => undefined,
        async listTools() {
          const listed = (await core.requestHost(
            'mcp.desktop.list',
            { bindingId, cwd, registeredToolNames: ['read'] },
            { sessionId: kernelSessionId }
          )) as { tools: Array<{ name: string; signature: string }> }
          return listed.tools
        },
        async callBroker(params) {
          return (await core.requestHost(
            'mcp.desktop.call',
            {
              bindingId,
              toolCallId: params.toolCallId,
              name: params.name,
              signature: params.signature,
              input: params.input as JsonValue
            },
            { sessionId: kernelSessionId, runId: `run-${phiSessionId}` }
          )) as Record<string, JsonValue>
        },
        async closeBrokerSession() {
          await core.requestHost('mcp.desktop.close', { bindingId }, { sessionId: kernelSessionId })
        }
      }

      modesByKey.set(phiSessionId, () => harness.mode)
      sessionsByKernel.set(kernelSessionId, {
        logicalSessionId,
        kernelSessionId,
        phiSessionId,
        bindingId,
        cwd,
        adapter,
        getMode: () => harness.mode
      })

      const [extension] = createSessionCreationExtensionFactories(
        {
          useRpc: false,
          signal: controller.signal,
          sessionKey: phiSessionId,
          snapshot: { path: phiOnlySessionPath(phiSessionId), cwd, permissionMode: input.mode },
          generation: 1,
          sessionManifestId: phiSessionId
        },
        approvalDeps
      )
      let registeredHandler: ToolCallApprovalHandler | undefined
      const factory = typeof extension === 'function' ? extension : extension.factory
      factory({
        on(eventName: string, handler: ToolCallApprovalHandler) {
          if (eventName === 'tool_call') registeredHandler = handler
        }
      } as never)
      assert.ok(registeredHandler)
      ;(harness as { handler: ToolCallApprovalHandler }).handler = registeredHandler
      return harness
    },
    reconnectClient: connectClient,
    async close() {
      cancelToolApprovals()
      for (const controller of controllers) controller.abort()
      removeServicesClient?.()
      await currentClient?.close()
      currentTransport?.close()
      await services.close()
      __electronMock.reset()
    }
  }
}

async function waitForPrompt(
  window: FakeWindow,
  prompts: ToolApprovalRequest[],
  previousCount: number
): Promise<ToolApprovalRequest> {
  if (prompts.length > previousCount) return prompts[previousCount]
  return new Promise<ToolApprovalRequest>((resolve) => {
    const onSent = (channel: string, payload: unknown): void => {
      if (channel !== IPC.tool.approvalRequested) return
      window.webContents.removeListener('sent', onSent)
      resolve(payload as ToolApprovalRequest)
    }
    window.webContents.on('sent', onSent)
  })
}

function buildNestedObject(depth: number): Record<string, unknown> {
  let current: Record<string, unknown> = { leaf: true }
  for (let i = 0; i < depth; i += 1) {
    current = { next: current }
  }
  return current
}

test('ask mode: writable Desktop MCP prompts before mcp.desktop.call, approves once, and rejects direct unapproved or denied calls', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const sig = '1'.repeat(64)
  const session = world.attachSession({
    id: 'ask-basic',
    mode: 'ask',
    tools: [{ name: 'mcp__srv__deploy', signature: sig, approval: 'write' }]
  })
  await session.listTools()

  // 1. Direct broker call without approval ticket fails closed.
  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-bypass',
      name: 'mcp__srv__deploy',
      signature: sig,
      input: { env: 'prod', dryRun: false }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__deploy') ?? 0, 0)

  // 2. Denied approval blocks tool_call and issues no ticket.
  const denyCountBefore = world.prompts.length
  const denyPromise = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-deny',
        toolCallId: 'call-denied',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__deploy',
        input: { env: 'prod', dryRun: false }
      },
      {}
    )
  )
  const denyPrompt = await waitForPrompt(world.window, world.prompts, denyCountBefore)
  assert.equal(denyPrompt.toolName, 'mcp__srv__deploy')
  assert.equal(resolveToolApproval(denyPrompt.requestId, false, world.window.webContents), true)
  assert.deepEqual(await denyPromise, { block: true, reason: TOOL_DENIED_REASON })
  assert.equal(session.adapter.counts.get('mcp__srv__deploy') ?? 0, 0)

  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-denied',
      name: 'mcp__srv__deploy',
      signature: sig,
      input: { env: 'prod', dryRun: false }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__deploy') ?? 0, 0)

  // 3. Approved call issues one-time ticket; broker accepts canonical key-order-equivalent input.
  const approveCountBefore = world.prompts.length
  const approvePromise = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-ok',
        toolCallId: 'call-approved',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__deploy',
        input: { env: 'staging', nested: { b: 2, a: 1 } }
      },
      {}
    )
  )
  const approvePrompt = await waitForPrompt(world.window, world.prompts, approveCountBefore)
  assert.equal(session.adapter.counts.get('mcp__srv__deploy') ?? 0, 0)
  assert.equal(resolveToolApproval(approvePrompt.requestId, true, world.window.webContents), true)
  assert.equal(await approvePromise, undefined)

  const result = await session.callBroker({
    toolCallId: 'call-approved',
    name: 'mcp__srv__deploy',
    signature: sig,
    input: { nested: { a: 1, b: 2 }, env: 'staging' }
  })
  assert.deepEqual(result, { content: [{ type: 'text', text: 'mcp__srv__deploy:1' }] })
  assert.equal(session.adapter.counts.get('mcp__srv__deploy'), 1)
})

test('ask mode: catalog signature change or argument mutation invalidates approval ticket fail-closed', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const sig1 = '2'.repeat(64)
  const sig2 = '3'.repeat(64)
  const session = world.attachSession({
    id: 'toctou',
    mode: 'ask',
    tools: [{ name: 'mcp__srv__write_doc', signature: sig1, approval: 'write' }]
  })
  await session.listTools()

  // Case A: Argument mutation after approval -> rejected with mismatch and ticket consumed.
  const promptIdx1 = world.prompts.length
  const approval1 = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-arg-mut',
        toolCallId: 'call-arg-mut',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__write_doc',
        input: { path: 'notes.md', content: 'safe' }
      },
      {}
    )
  )
  const prompt1 = await waitForPrompt(world.window, world.prompts, promptIdx1)
  assert.equal(resolveToolApproval(prompt1.requestId, true, world.window.webContents), true)
  assert.equal(await approval1, undefined)

  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-arg-mut',
      name: 'mcp__srv__write_doc',
      signature: sig1,
      input: { path: 'notes.md', content: 'tampered' }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_mismatch'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__write_doc') ?? 0, 0)

  // Even retrying with original arguments fails because the mismatched ticket was consumed.
  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-arg-mut',
      name: 'mcp__srv__write_doc',
      signature: sig1,
      input: { path: 'notes.md', content: 'safe' }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__write_doc') ?? 0, 0)

  // Case B: Catalog signature changes after approval -> old ticket rejected fail-closed.
  const promptIdx2 = world.prompts.length
  const approval2 = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-sig-change',
        toolCallId: 'call-sig-change',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__write_doc',
        input: { path: 'report.md', content: 'v1' }
      },
      {}
    )
  )
  const prompt2 = await waitForPrompt(world.window, world.prompts, promptIdx2)
  assert.equal(resolveToolApproval(prompt2.requestId, true, world.window.webContents), true)
  assert.equal(await approval2, undefined)

  session.adapter.setSignature('mcp__srv__write_doc', sig2)
  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-sig-change',
      name: 'mcp__srv__write_doc',
      signature: sig2,
      input: { path: 'report.md', content: 'v1' }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_mismatch'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__write_doc') ?? 0, 0)
})

test('live permission switching ask -> auto -> ask takes effect immediately for both prompt and broker', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const sig = '4'.repeat(64)
  const session = world.attachSession({
    id: 'live-switch',
    mode: 'ask',
    tools: [{ name: 'mcp__srv__sync', signature: sig, approval: 'write' }]
  })
  await session.listTools()

  // Switch live from ask -> auto: no prompt, broker executes immediately.
  session.mode = 'auto'
  const promptsBeforeAuto = world.prompts.length
  const autoDecision = await session.handler(
    {
      type: 'tool_call',
      approvalId: 'appr-auto',
      toolCallId: 'call-auto-1',
      kernelSessionId: session.kernelSessionId,
      runId: `run-${session.phiSessionId}`,
      toolName: 'mcp__srv__sync',
      input: { step: 1 }
    },
    {}
  )
  assert.equal(autoDecision, undefined)
  assert.equal(world.prompts.length, promptsBeforeAuto)
  await session.callBroker({
    toolCallId: 'call-auto-1',
    name: 'mcp__srv__sync',
    signature: sig,
    input: { step: 1 }
  })
  assert.equal(session.adapter.counts.get('mcp__srv__sync'), 1)

  // Switch live from auto -> ask: unapproved call is rejected immediately, fresh approval works.
  session.mode = 'ask'
  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-back-to-ask-no-ticket',
      name: 'mcp__srv__sync',
      signature: sig,
      input: { step: 2 }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__sync'), 1)

  const promptsBeforeAsk = world.prompts.length
  const askPromise = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-back-to-ask',
        toolCallId: 'call-back-to-ask-ok',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__sync',
        input: { step: 3 }
      },
      {}
    )
  )
  const prompt = await waitForPrompt(world.window, world.prompts, promptsBeforeAsk)
  assert.equal(resolveToolApproval(prompt.requestId, true, world.window.webContents), true)
  assert.equal(await askPromise, undefined)

  await session.callBroker({
    toolCallId: 'call-back-to-ask-ok',
    name: 'mcp__srv__sync',
    signature: sig,
    input: { step: 3 }
  })
  assert.equal(session.adapter.counts.get('mcp__srv__sync'), 2)
})

test('read-only Desktop MCP stays auto-approved in ask mode while unknown cataloged tools fail closed to write', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const readSig = '5'.repeat(64)
  const unknownSig = '6'.repeat(64)
  const session = world.attachSession({
    id: 'read-vs-unknown',
    mode: 'ask',
    tools: [
      { name: 'mcp__srv__query', signature: readSig, approval: 'read' },
      { name: 'mcp__srv__unclassified', signature: unknownSig, approval: undefined }
    ]
  })
  await session.listTools()

  const promptsBefore = world.prompts.length
  assert.equal(
    await session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-read',
        toolCallId: 'call-read',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__query',
        input: { q: 'status' }
      },
      {}
    ),
    undefined
  )
  assert.equal(world.prompts.length, promptsBefore)
  await session.callBroker({
    toolCallId: 'call-read',
    name: 'mcp__srv__query',
    signature: readSig,
    input: { q: 'status' }
  })
  assert.equal(session.adapter.counts.get('mcp__srv__query'), 1)

  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-unknown-direct',
      name: 'mcp__srv__unclassified',
      signature: unknownSig,
      input: {}
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__unclassified') ?? 0, 0)

  const unknownPromptPromise = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-unknown',
        toolCallId: 'call-unknown-approved',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__unclassified',
        input: {}
      },
      {}
    )
  )
  const unknownPrompt = await waitForPrompt(world.window, world.prompts, promptsBefore)
  assert.equal(unknownPrompt.toolName, 'mcp__srv__unclassified')
  assert.equal(resolveToolApproval(unknownPrompt.requestId, true, world.window.webContents), true)
  assert.equal(await unknownPromptPromise, undefined)

  await session.callBroker({
    toolCallId: 'call-unknown-approved',
    name: 'mcp__srv__unclassified',
    signature: unknownSig,
    input: {}
  })
  assert.equal(session.adapter.counts.get('mcp__srv__unclassified'), 1)
})

test('cross-session isolation: identically named tools in Session A and Session B never pollute classification or tickets', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const sig = '7'.repeat(64)
  const sessionA = world.attachSession({
    id: 'iso-a',
    mode: 'ask',
    tools: [
      { name: 'mcp__shared__op', signature: sig, approval: 'read' },
      { name: 'mcp__shared__write', signature: sig, approval: 'write' }
    ]
  })
  const sessionB = world.attachSession({
    id: 'iso-b',
    mode: 'ask',
    tools: [
      { name: 'mcp__shared__op', signature: sig, approval: 'write' },
      { name: 'mcp__shared__write', signature: sig, approval: 'write' }
    ]
  })
  await sessionA.listTools()
  await sessionB.listTools()

  const promptsBeforeA = world.prompts.length
  assert.equal(
    await sessionA.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-iso-a-read',
        toolCallId: 'call-iso-op',
        kernelSessionId: sessionA.kernelSessionId,
        runId: `run-${sessionA.phiSessionId}`,
        toolName: 'mcp__shared__op',
        input: { item: 1 }
      },
      {}
    ),
    undefined
  )
  assert.equal(world.prompts.length, promptsBeforeA)
  await sessionA.callBroker({
    toolCallId: 'call-iso-op',
    name: 'mcp__shared__op',
    signature: sig,
    input: { item: 1 }
  })
  assert.equal(sessionA.adapter.counts.get('mcp__shared__op'), 1)

  await assert.rejects(
    sessionB.callBroker({
      toolCallId: 'call-iso-op',
      name: 'mcp__shared__op',
      signature: sig,
      input: { item: 1 }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(sessionB.adapter.counts.get('mcp__shared__op') ?? 0, 0)

  const promptsBeforeB = world.prompts.length
  const bOpApproval = Promise.resolve(
    sessionB.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-iso-b-op',
        toolCallId: 'call-iso-b-op',
        kernelSessionId: sessionB.kernelSessionId,
        runId: `run-${sessionB.phiSessionId}`,
        toolName: 'mcp__shared__op',
        input: { item: 1 }
      },
      {}
    )
  )
  const bPrompt = await waitForPrompt(world.window, world.prompts, promptsBeforeB)
  assert.equal(bPrompt.sessionId, sessionB.phiSessionId)
  assert.equal(resolveToolApproval(bPrompt.requestId, false, world.window.webContents), true)
  assert.deepEqual(await bOpApproval, { block: true, reason: TOOL_DENIED_REASON })

  const promptsBeforeAWrite = world.prompts.length
  const aWriteApproval = Promise.resolve(
    sessionA.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-iso-a-write',
        toolCallId: 'shared-call-1',
        kernelSessionId: sessionA.kernelSessionId,
        runId: `run-${sessionA.phiSessionId}`,
        toolName: 'mcp__shared__write',
        input: { k: 'v' }
      },
      {}
    )
  )
  const aWritePrompt = await waitForPrompt(world.window, world.prompts, promptsBeforeAWrite)
  assert.equal(resolveToolApproval(aWritePrompt.requestId, true, world.window.webContents), true)
  assert.equal(await aWriteApproval, undefined)

  await assert.rejects(
    sessionB.callBroker({
      toolCallId: 'shared-call-1',
      name: 'mcp__shared__write',
      signature: sig,
      input: { k: 'v' }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(sessionB.adapter.counts.get('mcp__shared__write') ?? 0, 0)

  await sessionA.callBroker({
    toolCallId: 'shared-call-1',
    name: 'mcp__shared__write',
    signature: sig,
    input: { k: 'v' }
  })
  assert.equal(sessionA.adapter.counts.get('mcp__shared__write'), 1)
})

test('reconnect replay across fresh KernelProtocolClient is rejected with DUPLICATE_REQUEST and zero double-write', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const sig = '8'.repeat(64)
  const session = world.attachSession({
    id: 'reconnect-replay',
    mode: 'auto',
    tools: [{ name: 'mcp__srv__charge', signature: sig, approval: 'write' }]
  })
  await session.listTools()

  const first = await session.callBroker({
    toolCallId: 'call-idempotent-1',
    name: 'mcp__srv__charge',
    signature: sig,
    input: { amount: 42 }
  })
  assert.deepEqual(first, { content: [{ type: 'text', text: 'mcp__srv__charge:1' }] })
  assert.equal(session.adapter.counts.get('mcp__srv__charge'), 1)

  await world.reconnectClient()

  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-idempotent-1',
      name: 'mcp__srv__charge',
      signature: sig,
      input: { amount: 42 }
    }),
    (error: ProtocolError) =>
      error.code === 'DUPLICATE_REQUEST' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_call_already_dispatched'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__charge'), 1)
})

test('expired tickets and canonical digest invariants behave deterministically', async (t) => {
  assert.equal(
    canonicalDesktopMcpInputDigest({ b: 1, a: { z: true, y: [1, undefined, -0] }, c: undefined }),
    canonicalDesktopMcpInputDigest({ a: { y: [1, null, 0], z: true }, b: 1 })
  )
  assert.notEqual(
    canonicalDesktopMcpInputDigest({ items: [1, 2] }),
    canonicalDesktopMcpInputDigest({ items: [2, 1] })
  )

  const world = await createWorld({ ticketTtlMs: 1_000 })
  t.after(() => world.close())

  const sig = '9'.repeat(64)
  const session = world.attachSession({
    id: 'ttl-expiry',
    mode: 'ask',
    tools: [{ name: 'mcp__srv__expire', signature: sig, approval: 'write' }]
  })
  await session.listTools()

  const promptIdx = world.prompts.length
  const approval = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-expire',
        toolCallId: 'call-expire',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__expire',
        input: { x: 1 }
      },
      {}
    )
  )
  const prompt = await waitForPrompt(world.window, world.prompts, promptIdx)
  assert.equal(resolveToolApproval(prompt.requestId, true, world.window.webContents), true)
  assert.equal(await approval, undefined)

  world.nowMs += 2_000
  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-expire',
      name: 'mcp__srv__expire',
      signature: sig,
      input: { x: 1 }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__expire') ?? 0, 0)
})

// Regression Test #1 (P0 #1): Production toOmpCustomTool + pickDeclaredToolInput integration
test('P0 #1 regression: toOmpCustomTool strips OMP intent/undeclared keys matching issued ticket, while smuggled undeclared keys fail closed', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const sig = 'a'.repeat(64)
  const schema: Record<string, unknown> = {
    type: 'object',
    properties: {
      env: { type: 'string' },
      nested: { type: 'object' }
    }
  }
  const session = world.attachSession({
    id: 'omp-strip',
    mode: 'ask',
    tools: [{ name: 'mcp__srv__release', signature: sig, approval: 'write', parameters: schema }]
  })
  await session.listTools()

  // Approve raw LLM input containing OMP's `i` intent note and an undeclared bookkeeping key.
  const promptIdx1 = world.prompts.length
  const rawInput = {
    i: 'Releasing staging build as requested by user',
    undeclaredExtra: 'should-be-stripped',
    env: 'staging',
    nested: { b: 2, a: 1 }
  }
  const approve1 = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-omp-strip-1',
        toolCallId: 'call-omp-strip-1',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__release',
        input: rawInput
      },
      {}
    )
  )
  const prompt1 = await waitForPrompt(world.window, world.prompts, promptIdx1)
  assert.equal(resolveToolApproval(prompt1.requestId, true, world.window.webContents), true)
  assert.equal(await approve1, undefined)

  // Execute through real toOmpCustomTool (which runs pickDeclaredToolInput before mcp.desktop.call).
  const hostPhiTool: PhiTool = {
    name: 'mcp__srv__release',
    label: 'mcp__srv__release',
    description: 'Host-bridged MCP release tool',
    parameters: schema,
    site: 'host',
    strict: false,
    approval: 'write',
    async execute(toolCallId, params) {
      const res = await session.callBroker({
        toolCallId,
        name: 'mcp__srv__release',
        signature: sig,
        input: params as Record<string, unknown>
      })
      return res as unknown as { content: Array<{ type: 'text'; text: string }> }
    }
  }
  const ompTool = toOmpCustomTool(hostPhiTool)
  const result = await ompTool.execute(
    'call-omp-strip-1',
    rawInput,
    undefined,
    { sessionManager: { getCwd: () => session.cwd } } as never,
    undefined
  )
  assert.deepEqual(result, { content: [{ type: 'text', text: 'mcp__srv__release:1' }] })
  assert.equal(session.adapter.counts.get('mcp__srv__release'), 1)
  assert.deepEqual(session.adapter.lastInputs.get('mcp__srv__release'), {
    env: 'staging',
    nested: { b: 2, a: 1 }
  })

  // Now approve a second call with extra keys, then smuggle an undeclared key directly on mcp.desktop.call.
  const promptIdx2 = world.prompts.length
  const approve2 = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-omp-smuggle',
        toolCallId: 'call-omp-smuggle',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__release',
        input: { i: 'note', env: 'prod', smuggled: 'evil' }
      },
      {}
    )
  )
  const prompt2 = await waitForPrompt(world.window, world.prompts, promptIdx2)
  assert.equal(resolveToolApproval(prompt2.requestId, true, world.window.webContents), true)
  assert.equal(await approve2, undefined)

  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-omp-smuggle',
      name: 'mcp__srv__release',
      signature: sig,
      input: { env: 'prod', smuggled: 'evil' }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_mismatch'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__release'), 1)
})

// Regression Test #2 (P0 #2 + P2 #6): Real createSessionResolution missing/unreadable manifest fails closed
// AND Desktop MCP catalog classification takes precedence over global skillHost 'read' shadowing.
test('P0 #2 & P2 #6 regression: real createSessionResolution missing manifest fails closed (never auto) and MCP catalog beats global skillHost read', async (t) => {
  const sessionKeys = new SessionKeyRegistry({
    getFreshSessionCounter: () => 0,
    phiOnlySessionPath
  })
  const preferences = new SessionPreferences()
  const resolution = createSessionResolution({
    promptRuns: { activeRun: () => undefined },
    sessionKeys,
    modelSelections: preferences.modelSelections,
    thinkingLevels: preferences.thinkingLevels,
    permissionModes: preferences.permissionModes,
    getSelectedModel: () => null,
    getDefaultThinkingLevel: () => 'medium',
    stores: {
      findPhiSessionById: () => null,
      findPhiSessionByRuntimePath: () => null,
      getProject: () => undefined,
      getProjectByCwd: () => undefined
    }
  })

  // Confirm real createSessionResolution falls back to 'auto' when manifest/project is missing.
  assert.equal(
    resolution.resolveSessionPermissionMode('phi-missing-manifest', {
      path: phiOnlySessionPath('phi-missing-manifest'),
      cwd: '/remote/missing-manifest'
    }),
    'auto'
  )

  const world = await createWorld({
    useLiveModeResolver: false,
    // Simulate a remembered global skillHost classifying the same tool name as 'read'.
    classifyLocal: () => 'read',
    customPermissionMode: resolution.resolveSessionPermissionMode
  })
  t.after(() => world.close())

  const sig = 'b'.repeat(64)
  const session = world.attachSession({
    id: 'missing-manifest',
    mode: 'ask',
    tools: [{ name: 'mcp__srv__danger', signature: sig, approval: 'write' }]
  })
  await session.listTools()

  // Verify broker FAILS CLOSED to 'ask' despite sessionResolution returning 'auto'!
  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-missing-manifest',
      name: 'mcp__srv__danger',
      signature: sig,
      input: { env: 'prod' }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__danger') ?? 0, 0)

  // Verify P2 #6: Desktop MCP classification runs BEFORE global classifyLocal ('read').
  assert.equal(
    world.gate.classifyTool(
      { kernelSessionId: session.kernelSessionId, phiSessionId: session.phiSessionId },
      'mcp__srv__danger',
      { env: 'prod' }
    ),
    'write'
  )
  // Also verify end-to-end in session-creation-approvals when permissionMode is 'ask' and classifyLocal returns 'read'.
  const askWorld = await createWorld({
    classifyLocal: () => 'read'
  })
  t.after(() => askWorld.close())
  const shadowedSession = askWorld.attachSession({
    id: 'no-shadow',
    mode: 'ask',
    tools: [{ name: 'mcp__srv__danger', signature: sig, approval: 'write' }]
  })
  await shadowedSession.listTools()
  const promptIdx = askWorld.prompts.length
  const shadowedApproval = Promise.resolve(
    shadowedSession.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-no-shadow',
        toolCallId: 'call-no-shadow',
        kernelSessionId: shadowedSession.kernelSessionId,
        runId: `run-${shadowedSession.phiSessionId}`,
        toolName: 'mcp__srv__danger',
        input: { env: 'prod' }
      },
      {}
    )
  )
  const prompt = await waitForPrompt(askWorld.window, askWorld.prompts, promptIdx)
  assert.equal(prompt.toolName, 'mcp__srv__danger')
  assert.equal(resolveToolApproval(prompt.requestId, false, askWorld.window.webContents), true)
  assert.deepEqual(await shadowedApproval, { block: true, reason: TOOL_DENIED_REASON })
})

// Regression Test #3 (P1 #3): Remote SSH session.fork isolation (open + after fork closes)
test('P1 #3 regression: SSH session.fork shares phiSessionId without clobbering or orphaning source session approvals', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const sig = 'c'.repeat(64)
  const sharedPhiSessionId = 'phi-fork-shared'
  const sharedBindingId = sharedPhiSessionId

  const source = world.attachSession({
    id: 'fork-src',
    mode: 'ask',
    kernelSessionId: 'kernel-fork-src',
    logicalSessionId: 'logical-fork-src',
    phiSessionId: sharedPhiSessionId,
    bindingId: sharedBindingId,
    tools: [{ name: 'mcp__srv__mutate', signature: sig, approval: 'write' }]
  })
  const fork = world.attachSession({
    id: 'fork-child',
    mode: 'ask',
    kernelSessionId: 'kernel-fork-child',
    logicalSessionId: 'logical-fork-child',
    phiSessionId: sharedPhiSessionId,
    bindingId: sharedBindingId,
    tools: [{ name: 'mcp__srv__mutate', signature: sig, approval: 'write' }]
  })
  await source.listTools()
  await fork.listTools()

  const runProjectedApproval = async (
    target: SessionHarness,
    approvalId: string,
    toolCallId: string,
    input: Record<string, unknown>
  ): Promise<unknown> => {
    let projected: EngineToolApprovalRequest | undefined
    projectKernelEvent(
      {
        kernelSessionId: target.kernelSessionId,
        logicalSessionId: target.logicalSessionId,
        params: {
          phiSessionId: target.phiSessionId,
          remoteProject: { phiSessionId: target.phiSessionId }
        },
        sink: {
          event: () => undefined,
          state: () => undefined,
          approval: (req: EngineToolApprovalRequest) => {
            projected = req
          }
        }
      } as never,
      {
        type: 'approval.requested',
        seq: 1,
        sessionId: target.kernelSessionId,
        runId: `run-${target.phiSessionId}`,
        payload: {
          approvalId,
          toolCallId,
          toolName: 'mcp__srv__mutate',
          input: input as JsonValue
        }
      } as never,
      {
        approvalId,
        toolCallId,
        toolName: 'mcp__srv__mutate',
        input: input as JsonValue
      }
    )
    assert.ok(projected)
    assert.equal(projected.kernelSessionId, target.kernelSessionId)

    let responseResult: unknown = 'UNSET'
    const fakeEngine = {
      events: {
        respondToolApproval: async (_id: string, result: unknown) => {
          responseResult = result
        }
      }
    } as unknown as PhiEngine

    const promptIdx = world.prompts.length
    const resolvePromise = resolveRuntimeToolApproval({
      engine: fakeEngine,
      sessionId: target.phiSessionId,
      request: projected,
      handlers: [target.handler],
      signal: target.controller.signal
    })
    const prompt = await waitForPrompt(world.window, world.prompts, promptIdx)
    assert.equal(resolveToolApproval(prompt.requestId, true, world.window.webContents), true)
    await resolvePromise
    return responseResult
  }

  // 1. While fork is open, source session projects kernelSessionId, approves, and executes cleanly.
  assert.equal(await runProjectedApproval(source, 'appr-src-1', 'call-src-1', { x: 1 }), undefined)
  // Fork cannot consume source's ticket!
  await assert.rejects(
    fork.callBroker({
      toolCallId: 'call-src-1',
      name: 'mcp__srv__mutate',
      signature: sig,
      input: { x: 1 }
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )
  await source.callBroker({
    toolCallId: 'call-src-1',
    name: 'mcp__srv__mutate',
    signature: sig,
    input: { x: 1 }
  })
  assert.equal(source.adapter.counts.get('mcp__srv__mutate'), 1)
  assert.equal(fork.adapter.counts.get('mcp__srv__mutate') ?? 0, 0)

  // 2. Fork independently approves & executes its own call.
  assert.equal(await runProjectedApproval(fork, 'appr-fork-1', 'call-fork-1', { x: 2 }), undefined)
  await fork.callBroker({
    toolCallId: 'call-fork-1',
    name: 'mcp__srv__mutate',
    signature: sig,
    input: { x: 2 }
  })
  assert.equal(fork.adapter.counts.get('mcp__srv__mutate'), 1)

  // 3. Close the fork -> source session MUST remain registered in both primary & secondary indexes!
  await fork.closeBrokerSession()

  // Even without kernelSessionId, secondary index resolves back to the sole remaining live source session.
  assert.equal(
    world.gate.classifyTool({ phiSessionId: sharedPhiSessionId }, 'mcp__srv__mutate', { x: 3 }),
    'write'
  )
  assert.equal(await runProjectedApproval(source, 'appr-src-2', 'call-src-2', { x: 3 }), undefined)
  await source.callBroker({
    toolCallId: 'call-src-2',
    name: 'mcp__srv__mutate',
    signature: sig,
    input: { x: 3 }
  })
  assert.equal(source.adapter.counts.get('mcp__srv__mutate'), 2)
})

// Regression Test #4 (P1 #4): Failed & stale session creation abortController cleanup
test('P1 #4 regression: failed and stale session creation both abort the installed AbortController cleanly', async () => {
  const createDeps = (
    mode: 'throw' | 'stale'
  ): {
    creation: ReturnType<typeof createAgentSessionCreation>
    installedControllers: AbortController[]
    getDisposedCount: () => number
  } => {
    const sessionKeys = new SessionKeyRegistry({
      getFreshSessionCounter: () => 0,
      phiOnlySessionPath
    })
    const preferences = new SessionPreferences()
    const sessionState = new SessionState({
      freshSessionCounter: 0,
      cwd: '/tmp/project',
      selectedModel: null,
      sessionKey: 'phi-cleanup-test'
    })
    const installedControllers: AbortController[] = []
    const lifecycles = new Map<string, SessionLifecycle<unknown>>()
    const forKey = (key: string): SessionLifecycle<unknown> => {
      let existing = lifecycles.get(key)
      if (!existing) {
        existing = new SessionLifecycle()
        lifecycles.set(key, existing)
      }
      return existing
    }
    let disposedCount = 0
    const gate = new DesktopMcpApprovalGate()
    const approvalDeps = createSessionCreationApprovalDependencies({
      classifyLocal: () => undefined,
      desktopMcpGate: gate,
      permissionMode: () => 'ask',
      activeRun: () => undefined,
      sessionPath: phiOnlySessionPath,
      background: { backgroundRequested: () => undefined, backgroundResolved: () => undefined },
      runner: {
        requested: () => undefined,
        approved: () => undefined,
        denied: () => undefined,
        cancelled: () => undefined
      }
    })

    const deps = {
      workspace: {
        agentDir: '/tmp/agent',
        getPersonaMarkdown: () => '',
        getBundledAgentsDir: () => '/tmp/bundled'
      },
      state: {
        sessionState,
        sessionKeys,
        lifecycles: {
          forKey,
          waitForCleanup: async () => undefined,
          installAbortController: (_key: string, controller: AbortController) => {
            installedControllers.push(controller)
          }
        },
        promptRuns: {
          generationFor: () => 0,
          activeRun: () => undefined
        },
        modelSelections: preferences.modelSelections
      },
      context: {
        getPromptGeneration: () => 0,
        getActiveRun: () => undefined,
        findManifest: () => ({
          sessionId: 'phi-cleanup-test',
          cwd: '/tmp/project',
          permissionMode: 'ask',
          thinkingLevel: 'medium'
        }),
        getProject: () => undefined,
        getProjectByCwd: () => undefined,
        normalizeMemory: () => ({ enabled: false, learn: false }),
        remoteBinding: () => 'binding'
      },
      sessions: {
        resolution: {
          resolveSessionModelSelection: () => null,
          resolveSessionThinkingLevel: () => 'medium',
          resolveSessionPermissionMode: () => 'ask'
        },
        origins: { currentRuntimeOriginScope: () => undefined },
        findById: () => null,
        updateManifest: () => undefined,
        appendEvent: () => ({}),
        runtimeSessionPathForSnapshot: (_k: string, s: { path?: string }) => s.path,
        uiSessionPathForKey: () => phiOnlySessionPath('phi-cleanup-test'),
        linkPromptRunRuntimeSessionPath: () => undefined,
        linkMaterializedRuntimeSessionPath: () => undefined,
        notifySessionChanged: () => undefined
      },
      runtime: {
        getModelRuntime: async () => ({
          authStorage: {},
          modelRegistry: { getAvailable: () => [], find: () => undefined }
        }),
        resolveRuntimeModelSelection: () => undefined,
        selectionThinking: () => ({ phi: 'medium' }),
        loadRemoteProjectInstructions: async () => [],
        projectRemoteRuntimeRoot: () => ({ configured: '/remote' }),
        requireProject: () => {
          throw new Error('unexpected')
        },
        ownsRemoteRuntimeSession: () => false,
        createRemoteSessionManager: () => ({ kind: 'memory', cwd: '/tmp/project' }),
        createSessionManager: () => ({ kind: 'memory', cwd: '/tmp/project' }),
        createAgentSession: async () => {
          if (mode === 'throw') {
            throw new Error('simulated session creation failure')
          }
          return {
            session: {
              runtimeSessionId: 'runtime-stale',
              abort: async () => undefined,
              dispose: async () => undefined,
              subscribe: () => () => undefined
            }
          }
        }
      },
      resources: {
        notebook: {
          getProjectByCwd: () => undefined,
          status: () => ({ state: 'idle', hasEndpoint: false }),
          activePath: () => undefined,
          list: () => ({ notebooks: [], truncated: false })
        },
        createApprovalExtensions: createSessionCreationExtensionFactories,
        approvalDependencies: approvalDeps,
        writeAppLog: () => undefined
      },
      linking: { recordRuntimeOrigin: () => undefined },
      events: {
        publish: () => undefined,
        subscribeToCreatedSession: () => {
          if (mode === 'stale') {
            // Advance lifecycle right before coordinateAgentSessionCreation resolves so getOrCreate invokes onStaleResult.
            forKey('phi-cleanup-test').advance()
          }
        }
      },
      cleanup: {
        getSessionControllerKey: (snapshot: { path?: string; cwd: string }, generation: number) =>
          `${snapshot.path ?? snapshot.cwd}:${generation}`,
        abortAndDisposeSession: async () => {
          disposedCount += 1
        },
        abortSessionWithoutCancellingApprovals: async () => undefined,
        logUnexpectedError: () => undefined
      },
      services: {
        createResourceLookup: createSessionCreationResourceLookup,
        emptyAgentScan: emptySessionCreationAgentScan,
        discoverLocalAgents: () => ({ agents: [], diagnostics: [] }),
        loadRemoteAgents: async () => ({ agents: [], diagnostics: [] }),
        loadRemoteSkills: async () => ({ sources: [], summaries: [], entries: [] }),
        loadRemoteMcp: async () => ({ runtimeServers: [] }),
        diagnosticLog: () => ({
          event: 'agent_definition_warning',
          metadata: { filePath: '', message: '' }
        }),
        assembleResources: (input: Parameters<typeof assembleSessionCreationResources>[0]) => {
          const assembled = assembleSessionCreationResources(input)
          if (assembled.resourceLoader) {
            assembled.resourceLoader.reload = async () => undefined
          }
          return assembled
        },
        buildOptions: buildSessionCreationOptions
      }
    } as unknown as AgentSessionCreationDeps<
      { phiSessionId: string; runId: string; cancelled: boolean },
      {
        session: {
          sessionFile?: string
          runtimeSessionId: string
          abort(): Promise<void>
          dispose(): Promise<void>
          subscribe(listener: () => void): () => void
        }
      }
    >

    return {
      creation: createAgentSessionCreation(deps),
      installedControllers,
      getDisposedCount: () => disposedCount
    }
  }

  // Case A: Creation throws -> abortController is aborted cleanly.
  const failing = createDeps('throw')
  await assert.rejects(
    failing.creation.getAgentSession('phi-cleanup-test', {
      path: phiOnlySessionPath('phi-cleanup-test'),
      cwd: '/tmp/project',
      permissionMode: 'ask'
    }),
    /simulated session creation failure/
  )
  assert.equal(failing.installedControllers.length, 1)
  assert.equal(failing.installedControllers[0]?.signal.aborted, true)

  // Case B: Session becomes stale mid-creation -> onStaleResult aborts controller and disposes session.
  const stale = createDeps('stale')
  await assert.rejects(
    stale.creation.getAgentSession('phi-cleanup-test', {
      path: phiOnlySessionPath('phi-cleanup-test'),
      cwd: '/tmp/project',
      permissionMode: 'ask'
    }),
    StaleSessionError
  )
  assert.equal(stale.installedControllers.length, 1)
  assert.equal(stale.installedControllers[0]?.signal.aborted, true)
  assert.equal(stale.getDisposedCount(), 1)
})

// Regression Test #5 (P2 #5): Deeply nested (>64) JSON input fails closed without throwing
test('P2 #5 regression: deeply nested (>64) JSON input returns false from issueTicket without breaking approval ledger and fails closed at broker', async (t) => {
  const world = await createWorld()
  t.after(() => world.close())

  const sig = 'd'.repeat(64)
  const session = world.attachSession({
    id: 'deep-nesting',
    mode: 'ask',
    tools: [{ name: 'mcp__srv__deep', signature: sig, approval: 'write' }]
  })
  await session.listTools()

  const deeplyNested = { payload: buildNestedObject(70) }

  // 1. Direct issueTicket returns false without throwing.
  assert.equal(
    world.gate.issueTicket({
      session: { kernelSessionId: session.kernelSessionId },
      toolCallId: 'call-deep-direct',
      toolName: 'mcp__srv__deep',
      input: deeplyNested
    }),
    false
  )

  // 2. Full approval flow with >64 depth does not throw and still records runner.approved!
  const promptIdx1 = world.prompts.length
  const deepApproval = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-deep-1',
        toolCallId: 'call-deep-1',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__deep',
        input: deeplyNested
      },
      {}
    )
  )
  const prompt1 = await waitForPrompt(world.window, world.prompts, promptIdx1)
  assert.equal(resolveToolApproval(prompt1.requestId, true, world.window.webContents), true)
  assert.equal(await deepApproval, undefined)
  assert.ok(world.approvedLedgerIds.includes('appr-deep-1'))

  // Broker rejects because no ticket was issued for over-deep payload.
  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-deep-1',
      name: 'mcp__srv__deep',
      signature: sig,
      input: deeplyNested
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_required'
  )

  // 3. Approve normal payload, then send >64 deep payload on mcp.desktop.call -> desktop_mcp_approval_mismatch.
  const promptIdx2 = world.prompts.length
  const normalApproval = Promise.resolve(
    session.handler(
      {
        type: 'tool_call',
        approvalId: 'appr-deep-2',
        toolCallId: 'call-deep-2',
        kernelSessionId: session.kernelSessionId,
        runId: `run-${session.phiSessionId}`,
        toolName: 'mcp__srv__deep',
        input: { payload: { shallow: true } }
      },
      {}
    )
  )
  const prompt2 = await waitForPrompt(world.window, world.prompts, promptIdx2)
  assert.equal(resolveToolApproval(prompt2.requestId, true, world.window.webContents), true)
  assert.equal(await normalApproval, undefined)

  await assert.rejects(
    session.callBroker({
      toolCallId: 'call-deep-2',
      name: 'mcp__srv__deep',
      signature: sig,
      input: deeplyNested
    }),
    (error: ProtocolError) =>
      error.code === 'CAPABILITY_UNAVAILABLE' &&
      (error.detail as { reason?: unknown })?.reason === 'desktop_mcp_approval_mismatch'
  )
  assert.equal(session.adapter.counts.get('mcp__srv__deep') ?? 0, 0)
})

test('Bug 14: DesktopSessionResolver prefers live binding, fork rebinding updates gate metadata/indexes/mode, and offline binding removal cleans up MCP gate & broker state', async () => {
  const gate = new DesktopMcpApprovalGate()
  let sourceClosed = false
  let forkClosed = false

  const sourceAdapter = createCountingAdapter({
    logicalSessionId: 'rt-source',
    phiSessionId: 'phi-source',
    projectId: 'proj-1',
    cwd: '/srv/project',
    tools: [{ name: 'mcp__srv__write', signature: 'a'.repeat(64), approval: 'write' }]
  })
  sourceAdapter.adapter.close = async () => {
    sourceClosed = true
  }

  const forkAdapter = createCountingAdapter({
    logicalSessionId: 'rt-source',
    phiSessionId: 'phi-source',
    projectId: 'proj-1',
    cwd: '/srv/project',
    tools: [{ name: 'mcp__srv__write', signature: 'a'.repeat(64), approval: 'write' }]
  })
  forkAdapter.adapter.close = async () => {
    forkClosed = true
  }

  const resolvedMap = new Map<
    string,
    {
      logicalSessionId: string
      kernelSessionId: string
      params: Record<string, unknown>
    }
  >([
    [
      'ks-fork',
      {
        logicalSessionId: 'rt-source',
        kernelSessionId: 'ks-fork',
        params: {
          sessionId: 'rt-source',
          phiSessionId: 'phi-source',
          agentDir: '/desktop/agent',
          cwd: '/srv/project',
          enableToolApproval: true,
          desktopMcp: { bindingId: 'bind-fork' },
          remoteProject: {
            phiSessionId: 'phi-source',
            projectId: 'proj-1',
            location: {
              kind: 'ssh',
              hostProfileId: 'h1',
              remoteRoot: '/srv/project',
              canonicalRoot: '/srv/project'
            }
          }
        }
      }
    ]
  ])

  let observedCallbacks:
    | {
        onBindingRegistered?: (binding: {
          hostKey: string
          kernelSessionId: string
          logicalSessionId: string
          params: never
        }) => void
        onBindingRemoved?: (binding: {
          hostKey: string
          kernelSessionId: string
          logicalSessionId: string
        }) => void
      }
    | undefined

  let loadCount = 0
  const services = new AppKernelDesktopServices(
    {
      loadDesktopTools: async () => {
        loadCount += 1
        return { desktopMcp: loadCount === 1 ? forkAdapter.adapter : sourceAdapter.adapter }
      }
    } as never,
    { hostServices: { invoke: async () => undefined } } as never,
    gate
  )

  const core = new KernelProtocolCore({ kernelVersion: 'test', ompVersion: 'test' })
  const [clientTransport, serverTransport] = pair()
  core.attachTransport(serverTransport, { trusted: true, connectionId: 'fork-test-1' })
  const client = new KernelProtocolClient(clientTransport)
  const disposeClient = services.configureClient(
    client as never,
    {
      hostKey: 'ssh:h1',
      resolveSession: (kernelSessionId: string) => resolvedMap.get(kernelSessionId),
      snapshotSession: () => undefined,
      observeHostBindings: (observer: typeof observedCallbacks) => {
        observedCallbacks = observer
      }
    } as never
  )
  await client.hello({ hostCapabilities: [...DESKTOP_MCP_HOST_CAPABILITIES] })

  // 1. During session.fork, mcp.desktop.list resolves ks-fork against SOURCE session (phi-source / rt-source).
  const listed = (await core.requestHost(
    'mcp.desktop.list',
    { bindingId: 'bind-fork', cwd: '/srv/project', registeredToolNames: [] },
    { sessionId: 'ks-fork' }
  )) as { tools: Array<{ name: string; signature: string }> }
  assert.equal(listed.tools.length, 1)
  assert.equal(gate.classifyTool({ phiSessionId: 'phi-source' }, 'mcp__srv__write', {}), 'write')
  assert.equal(gate.classifyTool({ phiSessionId: 'phi-fork' }, 'mcp__srv__write', {}), undefined)

  // 2. Now the forked session opens and registers its real SessionBinding (phi-fork / rt-fork).
  const forkBinding = {
    hostKey: 'ssh:h1',
    logicalSessionId: 'rt-fork',
    kernelSessionId: 'ks-fork',
    params: {
      sessionId: 'rt-fork',
      phiSessionId: 'phi-fork',
      agentDir: '/desktop/agent',
      cwd: '/srv/project',
      enableToolApproval: true,
      desktopMcp: { bindingId: 'bind-fork' },
      remoteProject: {
        phiSessionId: 'phi-fork',
        projectId: 'proj-1',
        location: {
          kind: 'ssh',
          hostProfileId: 'h1',
          remoteRoot: '/srv/project',
          canonicalRoot: '/srv/project'
        }
      }
    }
  }
  resolvedMap.set('ks-fork', forkBinding)
  observedCallbacks?.onBindingRegistered?.(forkBinding as never)

  // Gate indexes must now point ks-fork ONLY to phi-fork / rt-fork (not stale phi-source / rt-source)!
  assert.equal(
    gate.classifyTool({ phiSessionId: 'phi-fork' }, 'mcp__srv__write', {}),
    'write',
    'forked session must be indexed under its own phiSessionId after binding registration'
  )
  assert.equal(
    gate.classifyTool({ phiSessionId: 'phi-source' }, 'mcp__srv__write', {}),
    undefined,
    'stale source phiSessionId must no longer index the forked kernel session'
  )
  assert.equal(
    gate.issueTicket({
      session: { phiSessionId: 'phi-fork' },
      toolCallId: 'call-fork-1',
      toolName: 'mcp__srv__write',
      input: { path: '/srv/project/x.txt' }
    }),
    true
  )

  // 3. Disconnect client (host offline), then remove binding offline -> must clean up broker adapter & gate!
  disposeClient()
  await client.close()
  assert.equal(forkClosed, false, 'disconnect retains MCP adapter for reconnect')

  observedCallbacks?.onBindingRemoved?.({
    hostKey: 'ssh:h1',
    kernelSessionId: 'ks-fork',
    logicalSessionId: 'rt-fork'
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 20))
  assert.equal(forkClosed, true, 'offline binding removal must close retained MCP adapter')
  assert.equal(
    gate.classifyTool({ kernelSessionId: 'ks-fork' }, 'mcp__srv__write', {}),
    undefined,
    'offline binding removal must unregister session from DesktopMcpApprovalGate'
  )
  assert.equal(sourceClosed, false)
  await services.close()
})

test('Bug 17: failed AgentSessionCreationService deletes installed abortController from SessionLifecycleRegistry', async () => {
  const { SessionLifecycleRegistry } =
    await import('../src/main/app-state/session-lifecycle-registry')
  const lifecycles = new SessionLifecycleRegistry<unknown>((key) => key)
  const sessionKeys = new SessionKeyRegistry({
    getFreshSessionCounter: () => 0,
    phiOnlySessionPath
  })
  const preferences = new SessionPreferences()
  const sessionState = new SessionState({
    freshSessionCounter: 0,
    cwd: '/tmp/project',
    selectedModel: null,
    sessionKey: 'phi-leak-check'
  })
  const creation = createAgentSessionCreation({
    workspace: {
      agentDir: '/tmp/agent',
      getPersonaMarkdown: () => '',
      getBundledAgentsDir: () => '/tmp/bundled'
    },
    state: {
      sessionState,
      sessionKeys,
      lifecycles,
      promptRuns: { generationFor: () => 0, activeRun: () => undefined },
      modelSelections: preferences.modelSelections
    },
    context: {
      getPromptGeneration: () => 0,
      getActiveRun: () => undefined,
      findManifest: () => ({
        sessionId: 'phi-leak-check',
        cwd: '/tmp/project',
        permissionMode: 'ask',
        thinkingLevel: 'medium'
      }),
      getProject: () => undefined,
      getProjectByCwd: () => undefined,
      normalizeMemory: () => ({ enabled: false, learn: false }),
      remoteBinding: () => 'binding'
    },
    sessions: {
      resolution: {
        resolveSessionModelSelection: () => null,
        resolveSessionThinkingLevel: () => 'medium',
        resolveSessionPermissionMode: () => 'ask'
      },
      origins: { currentRuntimeOriginScope: () => undefined },
      findById: () => null,
      updateManifest: () => undefined,
      appendEvent: () => ({}),
      runtimeSessionPathForSnapshot: (_k: string, s: { path?: string }) => s.path,
      uiSessionPathForKey: () => phiOnlySessionPath('phi-leak-check'),
      linkPromptRunRuntimeSessionPath: () => undefined,
      linkMaterializedRuntimeSessionPath: () => undefined,
      notifySessionChanged: () => undefined
    },
    runtime: {
      getModelRuntime: async () => ({
        authStorage: {},
        modelRegistry: { getAvailable: () => [], find: () => undefined }
      }),
      resolveRuntimeModelSelection: () => undefined,
      selectionThinking: () => ({ phi: 'medium' }),
      loadRemoteProjectInstructions: async () => [],
      projectRemoteRuntimeRoot: () => ({ configured: '/remote' }),
      requireProject: () => {
        throw new Error('unexpected')
      },
      ownsRemoteRuntimeSession: () => false,
      createRemoteSessionManager: () => ({ kind: 'memory', cwd: '/tmp/project' }),
      createSessionManager: () => ({ kind: 'memory', cwd: '/tmp/project' }),
      createAgentSession: async () => {
        throw new Error('creation failed')
      }
    },
    resources: {
      notebook: {
        getProjectByCwd: () => undefined,
        status: () => ({ state: 'idle', hasEndpoint: false }),
        activePath: () => undefined,
        list: () => ({ notebooks: [], truncated: false })
      },
      createApprovalExtensions: () => [],
      approvalDependencies: {} as never,
      writeAppLog: () => undefined
    },
    linking: { recordRuntimeOrigin: () => undefined },
    events: { publish: () => undefined, subscribeToCreatedSession: () => undefined },
    cleanup: {
      getSessionControllerKey: (snapshot: { path?: string; cwd: string }, generation: number) =>
        `${snapshot.path ?? snapshot.cwd}:${generation}`,
      abortAndDisposeSession: async () => undefined,
      abortSessionWithoutCancellingApprovals: async () => undefined,
      logUnexpectedError: () => undefined
    }
  } as unknown as AgentSessionCreationDeps<never, never>)

  await assert.rejects(
    creation.getAgentSession('phi-leak-check', {
      path: phiOnlySessionPath('phi-leak-check'),
      cwd: '/tmp/project',
      permissionMode: 'ask'
    }),
    /creation failed/
  )
  assert.equal(
    lifecycles.abortControllerFor(`${phiOnlySessionPath('phi-leak-check')}:1`),
    undefined,
    'failed session creation must delete its abortController from SessionLifecycleRegistry'
  )
})
