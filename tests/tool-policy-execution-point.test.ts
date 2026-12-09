import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import {
  KERNEL_EVENT_APPROVAL_REQUESTED,
  KERNEL_EVENT_INTERACTION_CANCELLED,
  PHI_KERNEL_PROTOCOL_VERSION,
  TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
  type JsonValue,
  type KernelEventFrame
} from '../src/shared/kernel-protocol'
import {
  BUILTIN_READ_ONLY_TOOL_CLASSIFICATIONS,
  decideToolPolicy,
  isBlockedDirectoryScope,
  matchesOutsideProjectGrants,
  type ToolPermissionMode,
  type ToolPolicyCall,
  type ToolPolicyDecision,
  type ToolPolicySnapshot
} from '../src/shared/tool-policy'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { createWorkerKernelAdapter } from '../src/kernel/worker'
import { BrowserTextVault } from '../src/main/agent/browser/browser-text-vault'
import { KernelProtocolClient } from '../src/main/agent/engine/kernel-client'
import {
  DesktopMcpApprovalGate,
  sharedDesktopMcpApprovalGate,
  type DesktopMcpAuthorizeCallInput
} from '../src/main/agent/engine/kernel-host/desktop-mcp-approval-gate'
import { projectKernelEvent } from '../src/main/agent/engine/kernel-event-projection'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import type {
  KernelSessionClient,
  KernelSessionConnection,
  SessionBinding
} from '../src/main/agent/engine/kernel-session-support'
import { createSkillHost } from '../src/main/agent/content/skill-host'
import { resolveAgentTools } from '../src/main/agent/agents/tool-resolution'
import { buildWrapperCompositionTools } from '../src/main/agent/wrappers/composition/tools'
import { createInProcessExtensionHost } from '../src/main/agent/engine/in-process/extension-host'
import {
  clearSessionDeclaredToolClassifications,
  clearSessionPolicySnapshot,
  getDeclaredToolClassification,
  getSessionPolicySnapshot,
  installInheritedPolicySnapshot,
  recordSessionDeclaredToolClassifications,
  setSessionPolicyFromParams,
  setSessionPolicySnapshot
} from '../src/main/agent/engine/in-process/tool-policy-store'
import { createWorkModeControl } from '../src/main/agent/plan/work-mode-control'
import { SessionKeyRegistry } from '../src/main/app-state/session-key-registry'
import { SessionPreferences } from '../src/main/app-state/session-preferences'
import { SessionState } from '../src/main/app-state/session-state'
import { pendingToolApprovals } from '../src/main/agent/engine/in-process/state'
import {
  createBridgeToolApprovalExtension,
  createMainSessionExtensions,
  createSpecialistExtensions,
  type PhiExtensionConfig
} from '../src/main/agent/engine/phi-extension'
import type { DesktopMcpAdapter } from '../src/main/agent/engine/rpc/desktop-mcp-types'
import type {
  PhiEngine,
  PhiSessionCreateParams,
  ToolApprovalRequest
} from '../src/main/agent/engine/types'
import { RuntimeToolApprovalCoordinator } from '../src/main/agent/runtime/runtime-tool-approval'

const electronMockUrl = 'phi-test:tool-policy-electron'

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

type ElectronMockModule = {
  __electronMock: {
    reset: () => void
    setFocusedWindow: (window: FakeWindow | null) => void
  }
}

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

const { __electronMock } = (await import('electron')) as unknown as ElectronMockModule
const {
  cancelToolApprovals,
  clearSessionOutsideProjectGrants,
  createApprovalExtension,
  resolveToolApproval,
  showPendingApprovals
} = await import('../src/main/agent/tool-approval')
const {
  advancePolicySnapshotVersionFloor,
  buildSessionToolPolicySnapshot,
  currentPolicySnapshotVersion,
  nextPolicySnapshotVersion,
  registerLivePermissionModeResolver,
  registerSkillToolClassificationsProvider
} = await import('../src/main/agent/session/session-policy-snapshot')
const { createPhiSession, deletePhiSession, updateSessionManifest } =
  await import('../src/main/agent/session/session-store')
const { phiOnlySessionPath } = await import('../src/main/agent/session/sessions')
const { registerSessionsIpc } = await import('../src/main/ipc/sessions-ipc')

type ToolCallHook = (
  event: Record<string, unknown>,
  ctx?: { signal?: AbortSignal; markCancelled?: () => void }
) => Promise<unknown>

const tempDirs: string[] = []
const activeSessionIds: string[] = []
const activeCleanups: Array<() => void | Promise<void>> = []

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

async function runToolHooks(
  hooks: readonly ToolCallHook[],
  event: Record<string, unknown>
): Promise<unknown> {
  let current = event
  for (const hook of hooks) {
    const result = await hook(current, {})
    if (result && typeof result === 'object') {
      const record = result as Record<string, unknown>
      if (record.block === true) return record
      if ('input' in record) current = { ...current, input: record.input }
    }
  }
  return current === event ? undefined : { input: current.input }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

afterEach(async () => {
  cancelToolApprovals()
  __electronMock.reset()
  for (const cleanup of activeCleanups.splice(0).reverse()) {
    await Promise.resolve(cleanup()).catch(() => undefined)
  }
  for (const sessionId of activeSessionIds.splice(0)) {
    clearSessionPolicySnapshot(sessionId)
    clearSessionOutsideProjectGrants(sessionId)
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 1. Table-driven decideToolPolicy parity (Local vs SSH)
// ---------------------------------------------------------------------------

test('decideToolPolicy table-driven parity across Local and SSH, permission modes, classifications, plan mode, xd://, outside-project, and fail-closed inputs', () => {
  assert.equal(PHI_KERNEL_PROTOCOL_VERSION.minor, 5)
  assert.equal(TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR, 5)

  interface PolicyCase {
    readonly name: string
    readonly mode: ToolPermissionMode
    readonly call: Omit<ToolPolicyCall, 'cwd'>
    readonly grants?: ToolPolicySnapshot['outsideProjectGrants']
    readonly failClosedUnknownTools?: readonly string[]
    readonly expectedAction: ToolPolicyDecision['action']
    readonly expectedKind?: Extract<ToolPolicyDecision, { action: 'ask' }>['kind']
    readonly expectedReason?: string
  }

  const baseClassifications: ToolPolicySnapshot['toolClassifications'] = {
    ...BUILTIN_READ_ONLY_TOOL_CLASSIFICATIONS,
    script_read: 'read',
    script_write: 'write',
    script_exec: 'exec',
    'skill_run:bio/inspect.py': 'read',
    'skill_run:bio/mutate.py': 'exec',
    mcp__db__query: 'read',
    mcp__db__mutate: 'write'
  }

  const cases: readonly PolicyCase[] = [
    // Native risky tools in ask / auto / full
    {
      name: 'write in ask',
      mode: 'ask',
      call: { toolName: 'write', input: { path: 'a.txt', content: 'hi' } },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'write in auto',
      mode: 'auto',
      call: { toolName: 'write', input: { path: 'a.txt', content: 'hi' } },
      expectedAction: 'allow',
      expectedReason: 'permission_mode_auto'
    },
    {
      name: 'write in full',
      mode: 'full',
      call: { toolName: 'write', input: { path: 'a.txt', content: 'hi' } },
      expectedAction: 'allow',
      expectedReason: 'permission_mode_full'
    },
    {
      name: 'edit in ask',
      mode: 'ask',
      call: { toolName: 'edit', input: { path: 'a.txt', old_string: 'a', new_string: 'b' } },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'bash in ask',
      mode: 'ask',
      call: { toolName: 'bash', input: { command: 'ls' } },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'eval in ask',
      mode: 'ask',
      call: { toolName: 'eval', input: { language: 'python', code: 'print(1)' } },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'powershell in ask',
      mode: 'ask',
      call: { toolName: 'powershell', input: { command: 'Get-ChildItem' } },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'composio execute in ask',
      mode: 'ask',
      call: { toolName: 'mcp__composio_multi_execute_tool', input: {} },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'composio search (explicit read) in ask',
      mode: 'ask',
      call: { toolName: 'mcp__composio_search_tools', input: { query: 'gmail' } },
      expectedAction: 'allow',
      expectedReason: 'read_only_tool'
    },
    // Read-only native tools
    {
      name: 'read in ask',
      mode: 'ask',
      call: { toolName: 'read', input: { path: 'a.txt' } },
      expectedAction: 'allow',
      expectedReason: 'read_only_tool'
    },
    {
      name: 'grep in ask',
      mode: 'ask',
      call: { toolName: 'grep', input: { pattern: 'foo' } },
      expectedAction: 'allow',
      expectedReason: 'read_only_tool'
    },
    {
      name: 'glob in ask',
      mode: 'ask',
      call: { toolName: 'glob', input: { pattern: '*.ts' } },
      expectedAction: 'allow',
      expectedReason: 'read_only_tool'
    },
    // Script tools
    {
      name: 'script read in ask',
      mode: 'ask',
      call: { toolName: 'script_read', input: {} },
      expectedAction: 'allow',
      expectedReason: 'read_only_tool'
    },
    {
      name: 'script write in ask',
      mode: 'ask',
      call: { toolName: 'script_write', input: {} },
      expectedAction: 'ask',
      expectedKind: 'classified'
    },
    {
      name: 'script exec in ask',
      mode: 'ask',
      call: { toolName: 'script_exec', input: {} },
      expectedAction: 'ask',
      expectedKind: 'classified'
    },
    {
      name: 'script write in auto',
      mode: 'auto',
      call: { toolName: 'script_write', input: {} },
      expectedAction: 'allow',
      expectedReason: 'permission_mode_auto'
    },
    // skill_run specific, known, and unknown (fail-closed)
    {
      name: 'skill_run specific read in ask',
      mode: 'ask',
      call: { toolName: 'skill_run', input: { skill: 'bio', script: 'inspect.py' } },
      expectedAction: 'allow',
      expectedReason: 'read_only_tool'
    },
    {
      name: 'skill_run specific exec in ask',
      mode: 'ask',
      call: { toolName: 'skill_run', input: { skill: 'bio', script: 'mutate.py' } },
      expectedAction: 'ask',
      expectedKind: 'classified'
    },
    {
      name: 'skill_run unknown script fails closed in ask',
      mode: 'ask',
      call: { toolName: 'skill_run', input: { skill: 'bio', script: 'unknown.py' } },
      expectedAction: 'ask',
      expectedKind: 'classified'
    },
    // Desktop MCP read, write, unknown (fail-closed)
    {
      name: 'desktop MCP read in ask',
      mode: 'ask',
      call: { toolName: 'mcp__db__query', input: { sql: 'SELECT 1' } },
      expectedAction: 'allow',
      expectedReason: 'read_only_tool'
    },
    {
      name: 'desktop MCP write in ask',
      mode: 'ask',
      call: { toolName: 'mcp__db__mutate', input: { sql: 'DELETE' } },
      expectedAction: 'ask',
      expectedKind: 'classified'
    },
    {
      name: 'desktop MCP write in auto',
      mode: 'auto',
      call: { toolName: 'mcp__db__mutate', input: { sql: 'DELETE' } },
      expectedAction: 'allow',
      expectedReason: 'permission_mode_auto'
    },
    {
      name: 'unknown mcp__* fails closed in ask',
      mode: 'ask',
      call: { toolName: 'mcp__mystery__op', input: {} },
      expectedAction: 'ask',
      expectedKind: 'classified'
    },
    {
      name: 'failClosedUnknownTools gates unclassified tool in ask',
      mode: 'ask',
      call: { toolName: 'custom_unclassified', input: {} },
      failClosedUnknownTools: ['custom_unclassified'],
      expectedAction: 'ask',
      expectedKind: 'classified'
    },
    // Plan mode draft writes (allowed ONLY when planModeActive === true)
    {
      name: 'write local:// draft allowed in ask when planModeActive=true',
      mode: 'ask',
      call: {
        toolName: 'write',
        input: { path: 'local://plan.md', content: '# plan' },
        planModeActive: true
      },
      expectedAction: 'allow',
      expectedReason: 'plan_mode_allowed'
    },
    {
      name: 'edit [local://plan.md#ab12] draft allowed in ask when planModeActive=true',
      mode: 'ask',
      call: {
        toolName: 'edit',
        input: { path: '[local://plan.md#ab12]', old_string: 'a', new_string: 'b' },
        planModeActive: true
      },
      expectedAction: 'allow',
      expectedReason: 'plan_mode_allowed'
    },
    {
      name: 'write xd://propose allowed in ask when planModeActive=true',
      mode: 'ask',
      call: {
        toolName: 'write',
        input: { path: 'xd://propose', content: '{}' },
        planModeActive: true
      },
      expectedAction: 'allow',
      expectedReason: 'plan_mode_allowed'
    },
    {
      name: 'write local:// draft gated in ask when planModeActive=false',
      mode: 'ask',
      call: {
        toolName: 'write',
        input: { path: 'local://plan.md', content: '# plan' },
        planModeActive: false
      },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'edit local:// draft gated in ask when planModeActive=undefined',
      mode: 'ask',
      call: {
        toolName: 'edit',
        input: { path: 'local://plan.md', old_string: 'a', new_string: 'b' }
      },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'write xd://propose gated in ask when planModeActive=false (not xdev passthrough)',
      mode: 'ask',
      call: {
        toolName: 'write',
        input: { path: 'xd://propose', content: '{}' },
        planModeActive: false
      },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    // xd:// transport vs direct devices
    {
      name: 'write xd://bash transport passthrough in ask',
      mode: 'ask',
      call: { toolName: 'write', input: { path: 'xd://bash', content: '{"command":"ls"}' } },
      expectedAction: 'allow',
      expectedReason: 'xdev_transport_passthrough'
    },
    {
      name: 'write xd://resolve direct device gated in ask',
      mode: 'ask',
      call: { toolName: 'write', input: { path: 'xd://resolve', content: 'done' } },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'write xd://reject direct device gated in ask',
      mode: 'ask',
      call: { toolName: 'write', input: { path: 'xd://reject', content: 'no' } },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    {
      name: 'write xd://report_issue direct device gated in ask',
      mode: 'ask',
      call: { toolName: 'write', input: { path: 'xd://report_issue', content: 'bug' } },
      expectedAction: 'ask',
      expectedKind: 'risky'
    },
    // Outside-project in ask / auto / full with and without grants
    {
      name: 'outside-project read without grant asks in auto',
      mode: 'auto',
      call: {
        toolName: 'read',
        input: { path: '/external/data/a.csv' },
        outsideProject: '/external/data/a.csv'
      },
      expectedAction: 'ask',
      expectedKind: 'outside_project'
    },
    {
      name: 'outside-project read without grant asks in full',
      mode: 'full',
      call: {
        toolName: 'read',
        input: { path: '/external/data/a.csv' },
        outsideProject: '/external/data/a.csv'
      },
      expectedAction: 'ask',
      expectedKind: 'outside_project'
    },
    {
      name: 'outside-project read with matching grant allowed in ask',
      mode: 'ask',
      call: {
        toolName: 'read',
        input: { path: '/external/data/a.csv' },
        outsideProject: '/external/data/a.csv'
      },
      grants: [{ toolName: '*', directory: '/external/data', readOnly: true }],
      expectedAction: 'allow',
      expectedReason: 'outside_project_session_grant'
    },
    {
      name: 'outside-project write ignores read-only grant in full',
      mode: 'full',
      call: {
        toolName: 'write',
        input: { path: '/external/data/a.csv', content: 'x' },
        outsideProject: '/external/data/a.csv'
      },
      grants: [{ toolName: '*', directory: '/external/data', readOnly: true }],
      expectedAction: 'ask',
      expectedKind: 'outside_project'
    },
    {
      name: 'outside-project traversal escapes grant and asks',
      mode: 'auto',
      call: {
        toolName: 'read',
        input: { path: '/external/data/../secret/key.pem' },
        outsideProject: '/external/data/../secret/key.pem'
      },
      grants: [{ toolName: '*', directory: '/external/data', readOnly: true }],
      expectedAction: 'ask',
      expectedKind: 'outside_project'
    }
  ]

  const hosts = [
    { label: 'local', projectRoot: '/Users/alice/projects/demo' },
    { label: 'ssh', projectRoot: '/data/cluster/alice/demo' }
  ] as const

  for (const row of cases) {
    const results = hosts.map((host) => {
      const snapshot: ToolPolicySnapshot = {
        version: 1,
        permissionMode: row.mode,
        projectRoot: host.projectRoot,
        toolClassifications: baseClassifications,
        ...(row.failClosedUnknownTools
          ? { failClosedUnknownTools: row.failClosedUnknownTools }
          : {}),
        ...(row.grants ? { outsideProjectGrants: row.grants } : {})
      }
      return decideToolPolicy(snapshot, { ...row.call, cwd: host.projectRoot })
    })

    // Local and SSH must produce byte-for-byte identical decisions.
    assert.deepEqual(results[0], results[1], `Local vs SSH parity failed for "${row.name}"`)
    const decision = results[0]
    assert.equal(decision.action, row.expectedAction, `action mismatch for "${row.name}"`)
    if (row.expectedKind && decision.action === 'ask') {
      assert.equal(decision.kind, row.expectedKind, `kind mismatch for "${row.name}"`)
    }
    if (row.expectedReason) {
      assert.equal(decision.reason, row.expectedReason, `reason mismatch for "${row.name}"`)
    }
  }

  // Fail-closed on missing or invalid snapshots (NEVER allow)
  const invalidSnapshots: Array<unknown> = [
    null,
    undefined,
    { version: 0, permissionMode: 'auto', toolClassifications: {} },
    { version: -2, permissionMode: 'full', toolClassifications: {} },
    { version: 1.5, permissionMode: 'auto', toolClassifications: {} },
    { version: 1, permissionMode: 'yolo', toolClassifications: {} },
    { version: 1, permissionMode: 'auto', toolClassifications: null }
  ]
  for (const invalid of invalidSnapshots) {
    const decision = decideToolPolicy(invalid as ToolPolicySnapshot, {
      toolName: 'read',
      input: { path: 'a.txt' }
    })
    assert.deepEqual(decision, {
      action: 'ask',
      kind: 'unknown_policy',
      reason: 'missing_or_invalid_policy_snapshot'
    })
  }
})

// ---------------------------------------------------------------------------
// 2. Zero silent round-trips in auto and full (+ browserTextVault preserved)
// ---------------------------------------------------------------------------

test('zero silent approval round-trips in auto and full modes while preserving browserTextVault substitution', async () => {
  const projectDir = makeTempDir('phi-policy-zero-rt-')
  const agentDir = makeTempDir('phi-policy-agent-')
  const sessionId = 'ks-zero-rt'
  activeSessionIds.push(sessionId)

  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      if (method === 'session.policy.set') return setSessionPolicyFromParams(params)
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(unbind)

  const pair = createTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(pair.client)
  const receivedApprovals: KernelEventFrame[] = []
  client.onEvent((event) => {
    if (event.type === KERNEL_EVENT_APPROVAL_REQUESTED) receivedApprovals.push(event)
  })
  await client.hello({ takeover: true })
  await client.subscribe(0)

  const browserTextVault = new BrowserTextVault()
  const host = createInProcessExtensionHost({ cwd: projectDir, browserTextVault })
  const config: PhiExtensionConfig = {
    cwd: projectDir,
    agentDir,
    projectBound: true,
    enableToolApproval: true,
    sessionId,
    useBrowserTextVault: true,
    phiAgents: []
  }
  const hooks = await collectToolHooks([createBridgeToolApprovalExtension(config, host)])
  recordSessionDeclaredToolClassifications(sessionId, [
    { name: 'mcp__srv__deploy', approval: 'write' }
  ])

  for (const mode of ['auto', 'full'] as const) {
    const version = mode === 'auto' ? 1 : 2
    setSessionPolicySnapshot(sessionId, {
      version,
      permissionMode: mode,
      projectRoot: projectDir,
      toolClassifications: { mcp__srv__deploy: 'write' }
    })

    let desktopHandlerCalls = 0
    const offEvent = client.onEvent((event) => {
      if (event.type === KERNEL_EVENT_APPROVAL_REQUESTED) desktopHandlerCalls += 1
    })

    // Synchronous execution for in-project write, edit, bash, and writable Desktop MCP.
    assert.equal(
      await runToolHooks(hooks, {
        toolCallId: `write-${mode}`,
        toolName: 'write',
        input: { path: join(projectDir, 'note.txt'), content: 'hello' }
      }),
      undefined
    )
    assert.equal(
      await runToolHooks(hooks, {
        toolCallId: `edit-${mode}`,
        toolName: 'edit',
        input: { path: join(projectDir, 'note.txt'), old_string: 'hello', new_string: 'world' }
      }),
      undefined
    )
    assert.equal(
      await runToolHooks(hooks, {
        toolCallId: `bash-${mode}`,
        toolName: 'bash',
        input: { command: 'echo ok' }
      }),
      undefined
    )
    assert.equal(
      await runToolHooks(hooks, {
        toolCallId: `mcp-${mode}`,
        toolName: 'mcp__srv__deploy',
        input: { target: 'staging' }
      }),
      undefined
    )

    // browser typeText still applies vault substitution even when allowed without round-trip!
    const secret = `super-secret-${mode}`
    const browserCallId = `browser-type-${mode}`
    const sanitized = browserTextVault.sanitize(browserCallId, {
      action: 'typeText',
      tabId: 'tab-1',
      expectedDocumentRevision: 1,
      text: secret,
      consequence: 'write'
    })
    const browserResult = (await runToolHooks(hooks, {
      toolCallId: browserCallId,
      toolName: 'browser',
      input: sanitized
    })) as { input: { text?: string; action?: string } } | undefined
    assert.ok(browserResult && typeof browserResult.input.text === 'string')
    assert.notEqual(browserResult.input.text, secret)
    assert.deepEqual(browserTextVault.take(browserCallId, browserResult.input.text), {
      text: secret
    })

    // Tampered/unregistered browser typeText still fails closed through browserApprovalInput!
    const tampered = (await runToolHooks(hooks, {
      toolCallId: `browser-tampered-${mode}`,
      toolName: 'browser',
      input: {
        action: 'typeText',
        tabId: 'tab-1',
        expectedDocumentRevision: 1,
        text: 'raw',
        consequence: 'write'
      }
    })) as { input: { action: string } } | undefined
    assert.deepEqual(tampered, { input: { action: 'invalid' } })

    await new Promise((resolve) => setTimeout(resolve, 25))
    offEvent()
    assert.equal(desktopHandlerCalls, 0, `expected 0 approval handler calls in ${mode}`)
    assert.equal(receivedApprovals.length, 0, `expected 0 approval.requested frames in ${mode}`)
    assert.equal(pendingToolApprovals.size, 0, `expected 0 pending approval promises in ${mode}`)
  }
})

// ---------------------------------------------------------------------------
// 3. ask always prompts (no silent auto-allow branch + headless window wait)
// ---------------------------------------------------------------------------

test('ask always prompts on Desktop even when local shouldGate is false and stays pending when no window is open', async () => {
  const sessionId = 'phi-ask-always'
  activeSessionIds.push(sessionId)

  const requestedEvents: Array<{
    requestId: string
    policyVersion?: number
    policyReason?: string
  }> = []
  let localShouldGateCalls = 0
  const extension = createApprovalExtension({
    // Deliberately return false to prove kernel-authoritative asks NEVER auto-allow silently!
    shouldGate: () => {
      localShouldGateCalls += 1
      return false
    },
    getWindow: () => null,
    getContext: () => ({
      sessionId,
      runId: 'run-1',
      cwd: '/tmp/project'
    }),
    onApprovalRequested: (request) => {
      requestedEvents.push({
        requestId: request.requestId,
        policyVersion: request.policyVersion,
        policyReason: request.policyReason
      })
    }
  })

  let handler: ToolCallHook | undefined
  if (typeof extension !== 'function') {
    await extension.factory({
      on(name: string, fn: ToolCallHook) {
        if (name === 'tool_call') handler = fn
      }
    } as never)
  }
  assert.ok(handler)

  // With getWindow: () => null and shouldGate: () => false, a policyVersion-stamped ask MUST still wait.
  const pending = handler(
    {
      approvalId: 'apr-ask-headless-1',
      toolCallId: 'tc-1',
      toolName: 'write',
      input: { path: 'trace.md', content: 'data' },
      policyVersion: 2,
      policyReason: 'risky_tool'
    },
    {}
  )

  await waitFor(() => requestedEvents.length === 1)
  assert.equal(requestedEvents[0].requestId, 'apr-ask-headless-1')
  assert.equal(requestedEvents[0].policyVersion, 2)
  assert.equal(requestedEvents[0].policyReason, 'risky_tool')
  assert.equal(localShouldGateCalls, 0)

  // Verify the promise is still pending while no window is open (not dropped or auto-resolved).
  let settledEarly = false
  void pending.then(() => {
    settledEarly = true
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(settledEarly, false)

  // Once a window opens, showPendingApprovals delivers the waiting prompt and user can answer it.
  const lateWindow = new FakeWindow()
  showPendingApprovals(lateWindow as never)
  assert.equal(lateWindow.webContents.sent.length, 1)
  const shown = lateWindow.webContents.sent[0].payload as { requestId: string }
  assert.equal(shown.requestId, 'apr-ask-headless-1')

  assert.equal(resolveToolApproval('apr-ask-headless-1', true, lateWindow.webContents), true)
  assert.equal(await pending, undefined)
})

// ---------------------------------------------------------------------------
// 4. Live policy switch settled by Kernel + stale version rejection + auto->ask
// ---------------------------------------------------------------------------

test('live session.policy.set (ask -> auto -> ask) settles pending approval in Kernel, emits interaction.cancelled, executes tool once, and rejects stale versions and late answers', async () => {
  const projectDir = makeTempDir('phi-policy-live-')
  const agentDir = makeTempDir('phi-policy-live-agent-')

  let createdSessionId = ''
  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      const rec = params as Record<string, unknown>
      if (method === 'session.create') {
        createdSessionId = String(rec.sessionId)
        activeSessionIds.push(createdSessionId)
        if (rec.policySnapshot) setSessionPolicySnapshot(createdSessionId, rec.policySnapshot)
        return { sessionId: createdSessionId, state: { cwd: projectDir, messages: [] } }
      }
      if (method === 'session.policy.set') {
        return setSessionPolicyFromParams(params)
      }
      if (method === 'toolApproval.result') {
        const requestId = String(rec.requestId)
        const resolve = pendingToolApprovals.get(requestId)
        if (!resolve) return false
        pendingToolApprovals.delete(requestId)
        resolve(rec.result ?? null)
        return true
      }
      if (method === 'session.dispose') {
        clearSessionPolicySnapshot(String(rec.sessionId))
        return undefined
      }
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(async () => {
    unbind()
    await adapter.closeAll()
  })

  const pair = createTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(pair.client)
  const greeting = await client.hello({ takeover: true })
  assert.equal(greeting.protocol.minor, TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR)
  await client.subscribe(0)

  // Create session with initial ask policy (version 1)
  const created = (await client.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-4.1' },
    sessionManager: { kind: 'memory' },
    enableToolApproval: true,
    projectBound: true,
    policySnapshot: {
      version: 1,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })) as { sessionId: string }
  const sessionId = created.sessionId
  assert.equal(getSessionPolicySnapshot(sessionId)?.version, 1)

  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const approvalExtension = createApprovalExtension({
    getWindow: () => window as never,
    getContext: () => ({ sessionId, runId: 'run-live', cwd: projectDir })
  })
  let desktopApprovalHandler: ToolCallHook | undefined
  if (typeof approvalExtension !== 'function') {
    await approvalExtension.factory({
      on(name: string, fn: ToolCallHook) {
        if (name === 'tool_call') desktopApprovalHandler = fn
      }
    } as never)
  }
  assert.ok(desktopApprovalHandler)

  const desktopRespondCalls: string[] = []
  const fakeEngine = {
    events: {
      respondToolApproval: async (requestId: string) => {
        desktopRespondCalls.push(requestId)
        await client.request(
          'approval.respond',
          { approvalId: requestId, decision: 'approved' },
          { sessionId }
        )
      }
    }
  } as unknown as PhiEngine
  const coordinator = new RuntimeToolApprovalCoordinator(
    fakeEngine,
    sessionId,
    [desktopApprovalHandler as never],
    new AbortController().signal
  )
  activeCleanups.push(() => coordinator.dispose())

  const projectedApprovals: ToolApprovalRequest[] = []
  const cancelledEvents: Array<{ id?: string; reason?: string }> = []
  const binding: SessionBinding = {
    logicalSessionId: sessionId,
    kernelSessionId: sessionId,
    hostKey: 'local:test',
    params: {
      sessionId,
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    },
    resources: {},
    protocolMinor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
    sink: {
      event(event) {
        coordinator.handleSessionEvent(event)
        if (event.type === 'interaction_cancelled') {
          cancelledEvents.push({
            id: typeof event.id === 'string' ? event.id : undefined,
            reason: typeof event.reason === 'string' ? event.reason : undefined
          })
        }
      },
      state() {
        return undefined
      },
      approval(request) {
        const req = request as ToolApprovalRequest
        projectedApprovals.push(req)
        void coordinator.resolve(req)
      }
    },
    state: {},
    disposed: false,
    activeAgentRuns: 0,
    activeAgentRunOwners: new Map()
  }

  client.onEvent((event) => {
    const payload =
      event.payload !== null && typeof event.payload === 'object' && !Array.isArray(event.payload)
        ? (event.payload as Record<string, JsonValue>)
        : undefined
    projectKernelEvent(binding, event, payload)
  })

  // Trigger a gated write call in the Worker while in ask mode.
  const extHost = createInProcessExtensionHost({ cwd: projectDir })
  const hooks = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        sessionId,
        useBrowserTextVault: false,
        phiAgents: []
      },
      extHost
    )
  ])

  let toolExecutions = 0
  const pendingWrite = runToolHooks(hooks, {
    toolCallId: 'tc-live-write-1',
    toolName: 'write',
    input: { path: join(projectDir, 'output.txt'), content: 'hello' }
  }).then((hookResult) => {
    if (!hookResult || (hookResult as { block?: boolean }).block !== true) {
      toolExecutions += 1
    }
    return hookResult
  })

  await waitFor(() => projectedApprovals.length === 1 && window.webContents.sent.length === 1)
  const approvalId = projectedApprovals[0].requestId
  assert.equal(projectedApprovals[0].policyVersion, 1)
  assert.equal(projectedApprovals[0].policyEnforcedByKernel, true)
  assert.equal(toolExecutions, 0)

  // Live switch ask -> auto (version 2): Kernel settles the pending approval directly!
  const setAutoResult = (await client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 2,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId }
  )) as { accepted: boolean; version: number; resolvedApprovalIds?: string[] }

  assert.deepEqual(setAutoResult, {
    accepted: true,
    version: 2,
    resolvedApprovalIds: [approvalId]
  })

  // Tool unblocks and executes EXACTLY ONCE.
  assert.equal(await pendingWrite, undefined)
  assert.equal(toolExecutions, 1)

  // Kernel emitted interaction.cancelled and Desktop did NOT race with approval.respond.
  await waitFor(() => cancelledEvents.some((e) => e.id === approvalId))
  assert.equal(cancelledEvents.find((e) => e.id === approvalId)?.reason, 'policy_updated_allow')
  assert.equal(desktopRespondCalls.length, 0)

  // Late stale approval.respond from Desktop is rejected with CANCELLED.
  await assert.rejects(
    client.request('approval.respond', { approvalId, decision: 'approved' }, { sessionId }),
    /cancelled/i
  )

  // Switch auto -> ask (version 3): next write MUST emit approval.requested with policyVersion: 3.
  const setAskResult = (await client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 3,
        permissionMode: 'ask',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId }
  )) as { accepted: boolean; version: number }
  assert.deepEqual(setAskResult, { accepted: true, version: 3 })

  // Stale versions (<= 3) are rejected and do NOT overwrite version 3!
  const staleLower = (await client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 2,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId }
  )) as { accepted: boolean; version: number }
  assert.deepEqual(staleLower, { accepted: false, version: 3 })

  const staleEqual = (await client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 3,
        permissionMode: 'full',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId }
  )) as { accepted: boolean; version: number }
  assert.deepEqual(staleEqual, { accepted: false, version: 3 })
  assert.equal(getSessionPolicySnapshot(sessionId)?.permissionMode, 'ask')

  // Next write prompts under version 3.
  const pendingSecondWrite = runToolHooks(hooks, {
    toolCallId: 'tc-live-write-2',
    toolName: 'write',
    input: { path: join(projectDir, 'output2.txt'), content: 'again' }
  })
  await waitFor(() => projectedApprovals.length === 2)
  assert.equal(projectedApprovals[1].policyVersion, 3)

  // Approve the second write through Desktop UI -> completes cleanly.
  await waitFor(() =>
    window.webContents.sent.some(
      (msg) =>
        (msg.payload as { requestId?: string })?.requestId === projectedApprovals[1].requestId
    )
  )
  assert.equal(resolveToolApproval(projectedApprovals[1].requestId, true, window.webContents), true)
  assert.equal(await pendingSecondWrite, undefined)
})

// ---------------------------------------------------------------------------
// 5. Backward compatibility: New Desktop -> Old Kernel (minor: 4) & Old Desktop -> New Kernel
// ---------------------------------------------------------------------------

test('backward compat: New Desktop (minor 5) talking to Old Kernel (minor 4) omits policySnapshot, skips session.policy.set, and uses legacy fallback', async () => {
  const projectDir = makeTempDir('phi-compat-old-kernel-')
  const agentDir = makeTempDir('phi-compat-old-agent-')
  const recordedRequests: Array<{ method: string; params: JsonValue }> = []

  const eventListeners = new Set<(event: KernelEventFrame) => void>()
  const fakeClient: KernelSessionClient = {
    async request(method, params): Promise<JsonValue> {
      recordedRequests.push({ method, params })
      const rec = params as Record<string, unknown>
      if (method === 'session.create' || method === 'session.open') {
        // Strict old minor: 4 schema rejects unknown policySnapshot field!
        if ('policySnapshot' in rec) {
          throw new Error('Strict minor:4 schema rejected unexpected policySnapshot field')
        }
        return { sessionId: 'ks-old-4' }
      }
      if (method === 'session.policy.set') {
        throw new Error('Old minor:4 kernel does not support session.policy.set')
      }
      if (method === 'session.snapshot') {
        return { sessionId: 'ks-old-4', cwd: projectDir, messages: [] }
      }
      if (method === 'session.close') return { closed: true }
      return {}
    },
    async subscribe() {
      return { subscribed: true, lastSeq: 0 }
    },
    onEvent(listener) {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onClose() {
      return () => {}
    },
    registerHostHandler() {
      return () => {}
    }
  }

  const fakeConnection: KernelSessionConnection = {
    client: fakeClient,
    greeting: {
      protocol: { major: 1, minor: 4 },
      kernel: { version: 'old', ompVersion: 'old' },
      kernelInstanceId: 'inst-old-4',
      controllerGeneration: 1,
      capabilities: ['session.create', 'session.open', 'session.snapshot', 'session.close'],
      lastSeq: 0,
      runtime: { home: tmpdir(), agentDir }
    },
    async close() {
      return undefined
    }
  }

  const factory = new KernelSessionFactory({
    launchLocal: async () => fakeConnection,
    buildPolicySnapshot: () => ({
      version: 1,
      permissionMode: 'auto',
      projectRoot: projectDir,
      toolClassifications: {}
    })
  })
  activeCleanups.push(() => factory.stop())

  const receivedApprovals: ToolApprovalRequest[] = []
  const params: PhiSessionCreateParams = {
    sessionId: 'logical-old-4',
    cwd: projectDir,
    agentDir,
    model: { provider: 'openai', id: 'gpt-4.1', name: 'gpt-4.1', reasoning: false },
    sessionManager: { kind: 'memory', cwd: projectDir },
    enableToolApproval: true
  }
  const driver = await factory.create(params, new AbortController().signal, {
    event() {
      return undefined
    },
    state() {
      return undefined
    },
    approval(request) {
      receivedApprovals.push(request as ToolApprovalRequest)
    }
  })

  // session.create omitted policySnapshot!
  const createCall = recordedRequests.find((r) => r.method === 'session.create')
  assert.ok(createCall)
  assert.equal('policySnapshot' in (createCall.params as Record<string, unknown>), false)

  // driver.setToolPolicy is a safe no-op on minor: 4!
  const setOutcome = await driver.setToolPolicy!({
    version: 2,
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {}
  })
  assert.deepEqual(setOutcome, { accepted: false, version: 0 })
  assert.equal(
    recordedRequests.some((r) => r.method === 'session.policy.set'),
    false
  )

  // Approval event from minor: 4 kernel has no policyVersion / policyEnforcedByKernel -> legacy auto skips prompt.
  for (const listener of eventListeners) {
    listener({
      kind: 'event',
      seq: 1,
      type: KERNEL_EVENT_APPROVAL_REQUESTED,
      sessionId: 'ks-old-4',
      payload: {
        approvalId: 'apr-legacy-1',
        toolCallId: 'tc-legacy-1',
        toolName: 'write',
        input: { path: 'a.txt', content: 'ok' }
      }
    })
  }
  assert.equal(receivedApprovals.length, 1)
  assert.equal(receivedApprovals[0].policyVersion, undefined)
  assert.equal(receivedApprovals[0].policyEnforcedByKernel, undefined)

  const legacyExt = createApprovalExtension({ shouldGate: () => false })
  let legacyHandler: ToolCallHook | undefined
  if (typeof legacyExt !== 'function') {
    await legacyExt.factory({
      on(name: string, fn: ToolCallHook) {
        if (name === 'tool_call') legacyHandler = fn
      }
    } as never)
  }
  assert.equal(
    await legacyHandler!(
      {
        approvalId: receivedApprovals[0].requestId,
        toolName: receivedApprovals[0].toolName,
        input: receivedApprovals[0].input
      },
      {}
    ),
    undefined
  )
})

test('backward compat: Old Desktop (minor 4) talking to New Kernel (minor 5) without policySnapshot fails closed and emits approval.requested', async () => {
  const projectDir = makeTempDir('phi-compat-old-desktop-')
  const agentDir = makeTempDir('phi-compat-old-desktop-agent-')

  let createdSessionId = ''
  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      const rec = params as Record<string, unknown>
      if (method === 'session.create') {
        createdSessionId = String(rec.sessionId)
        activeSessionIds.push(createdSessionId)
        // Old Desktop sends NO policySnapshot
        return { sessionId: createdSessionId, state: { cwd: projectDir, messages: [] } }
      }
      if (method === 'toolApproval.result') {
        const requestId = String(rec.requestId)
        const resolve = pendingToolApprovals.get(requestId)
        if (!resolve) return false
        pendingToolApprovals.delete(requestId)
        resolve(rec.result ?? null)
        return true
      }
      if (method === 'session.dispose') {
        clearSessionPolicySnapshot(String(rec.sessionId))
        return undefined
      }
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'new',
    ompVersion: 'new',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(async () => {
    unbind()
    await adapter.closeAll()
  })

  const pair = createTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'old-desktop' })

  const frames: Array<Record<string, unknown>> = []
  pair.client.onLine((line) => frames.push(JSON.parse(line) as Record<string, unknown>))

  const send = (frame: Record<string, unknown>): void => {
    pair.client.send(JSON.stringify(frame))
  }

  // Handshake with minor: 4 (old Desktop)
  send({
    kind: 'request',
    id: 'req-hello',
    method: 'kernel.hello',
    generation: 0,
    params: {
      protocol: { major: 1, minor: 4 },
      client: { name: 'old-desktop', version: '0.1.0' },
      takeover: true
    }
  })
  await waitFor(() => frames.some((f) => f.id === 'req-hello'))
  const helloResp = frames.find((f) => f.id === 'req-hello') as {
    ok: boolean
    result: { protocol: { minor: number }; controllerGeneration: number }
  }
  assert.equal(helloResp.ok, true)
  assert.equal(helloResp.result.protocol.minor, 4)
  const gen = helloResp.result.controllerGeneration

  send({
    kind: 'request',
    id: 'req-sub',
    method: 'events.subscribe',
    generation: gen,
    params: { afterSeq: 0 }
  })
  await waitFor(() => frames.some((f) => f.id === 'req-sub'))

  // Create session WITHOUT policySnapshot
  send({
    kind: 'request',
    id: 'req-create',
    method: 'session.create',
    generation: gen,
    params: {
      cwd: projectDir,
      model: { provider: 'openai', id: 'gpt-4.1' },
      sessionManager: { kind: 'memory' },
      enableToolApproval: true
    }
  })
  await waitFor(() => frames.some((f) => f.id === 'req-create'))
  const sessionId = createdSessionId
  assert.equal(getSessionPolicySnapshot(sessionId), undefined)

  // Worker tool call sees missing snapshot -> fails closed -> emits approval.requested!
  const extHost = createInProcessExtensionHost({ cwd: projectDir })
  const hooks = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: false,
        enableToolApproval: true,
        sessionId,
        useBrowserTextVault: false,
        phiAgents: []
      },
      extHost
    )
  ])

  const pending = runToolHooks(hooks, {
    toolCallId: 'tc-old-desktop-1',
    toolName: 'write',
    input: { path: 'a.txt', content: 'hi' }
  })

  await waitFor(() =>
    frames.some((f) => f.kind === 'event' && f.type === KERNEL_EVENT_APPROVAL_REQUESTED)
  )
  const approvalEvent = frames.find(
    (f) => f.kind === 'event' && f.type === KERNEL_EVENT_APPROVAL_REQUESTED
  ) as { payload: { approvalId: string; policyVersion?: number } }
  assert.equal(approvalEvent.payload.policyVersion, undefined)

  // Old Desktop responds -> tool completes!
  send({
    kind: 'request',
    id: 'req-respond',
    method: 'approval.respond',
    generation: gen,
    sessionId,
    params: { approvalId: approvalEvent.payload.approvalId, decision: 'approved' }
  })
  assert.equal(await pending, undefined)
})

// ---------------------------------------------------------------------------
// 6. Outside-project, Subagent inheritance, and Desktop MCP fail-closed ticket invariants
// ---------------------------------------------------------------------------

test('outside-project calls in auto/full still prompt until granted, subagent inherits live policy updates, and Desktop MCP broker enforces fail-closed ticket in ask mode', async () => {
  const projectDir = makeTempDir('phi-invariants-proj-')
  const externalDir = makeTempDir('phi-invariants-ext-')
  const agentDir = makeTempDir('phi-invariants-agent-')
  const sessionId = 'ks-invariants'
  activeSessionIds.push(sessionId)

  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      if (method === 'session.policy.set') return setSessionPolicyFromParams(params)
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(unbind)

  const pair = createTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(pair.client)
  const approvals: KernelEventFrame[] = []
  const cancellations: KernelEventFrame[] = []
  client.onEvent((event) => {
    if (event.type === KERNEL_EVENT_APPROVAL_REQUESTED) approvals.push(event)
    if (event.type === KERNEL_EVENT_INTERACTION_CANCELLED) cancellations.push(event)
  })
  await client.hello({ takeover: true })
  await client.subscribe(0)

  // Start in full mode: in-project tools run silently, outside-project read STILL emits approval.requested!
  setSessionPolicySnapshot(sessionId, {
    version: 1,
    permissionMode: 'full',
    projectRoot: projectDir,
    toolClassifications: {}
  })

  const mainHost = createInProcessExtensionHost({ cwd: projectDir })
  const mainHooks = await collectToolHooks(
    createMainSessionExtensions(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        sessionId,
        useBrowserTextVault: false,
        phiAgents: []
      },
      mainHost
    )
  )

  const externalFile = join(externalDir, 'notes.txt')
  const pendingOutsideRead = runToolHooks(mainHooks, {
    toolCallId: 'tc-out-1',
    toolName: 'read',
    input: { path: externalFile }
  })
  await waitFor(() => approvals.length === 1)
  const outsidePayload = approvals[0].payload as {
    approvalId: string
    outsideProject?: string
    policyVersion?: number
  }
  assert.equal(outsidePayload.outsideProject, externalFile)
  assert.equal(outsidePayload.policyVersion, 1)

  // Granting externalDir via version 2 settles the pending outside-project read directly!
  const grantUpdate = setSessionPolicySnapshot(sessionId, {
    version: 2,
    permissionMode: 'full',
    projectRoot: projectDir,
    toolClassifications: {},
    outsideProjectGrants: [{ toolName: '*', directory: externalDir, readOnly: true }]
  })
  assert.deepEqual(grantUpdate, {
    accepted: true,
    version: 2,
    resolvedApprovalIds: [outsidePayload.approvalId]
  })
  core.cancelApprovalById(outsidePayload.approvalId, 'policy_updated_allow')
  assert.equal(await pendingOutsideRead, undefined)
  await waitFor(() => cancellations.length === 1)

  // Subsequent outside-project read in granted directory causes ZERO round-trips!
  assert.equal(
    await runToolHooks(mainHooks, {
      toolCallId: 'tc-out-2',
      toolName: 'read',
      input: { path: join(externalDir, 'other.txt') }
    }),
    undefined
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(approvals.length, 1)

  // Subagent inherits parent session's policy snapshot and live updates!
  setSessionPolicySnapshot(sessionId, {
    version: 3,
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {}
  })
  const childHost = createInProcessExtensionHost({ cwd: projectDir })
  const childHooks = await collectToolHooks(
    createSpecialistExtensions(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        sessionId,
        agentRunId: 'child-run-1',
        useBrowserTextVault: false,
        phiAgents: []
      },
      childHost
    )
  )

  const pendingChildWrite = runToolHooks(childHooks, {
    toolCallId: 'tc-child-write-1',
    toolName: 'write',
    input: { path: join(projectDir, 'child.txt'), content: 'from child' }
  })
  await waitFor(() => approvals.length === 2)
  const childPayload = approvals[1].payload as {
    approvalId: string
    agentRunId?: string
    policyVersion?: number
  }
  assert.equal(childPayload.agentRunId, 'child-run-1')
  assert.equal(childPayload.policyVersion, 3)

  // Live parent update to auto settles the child's pending approval too!
  const childUpdate = setSessionPolicySnapshot(sessionId, {
    version: 4,
    permissionMode: 'auto',
    projectRoot: projectDir,
    toolClassifications: {}
  })
  assert.deepEqual(childUpdate, {
    accepted: true,
    version: 4,
    resolvedApprovalIds: [childPayload.approvalId]
  })
  assert.equal(await pendingChildWrite, undefined)

  // Desktop MCP broker still enforces fail-closed one-time ticket in ask mode and live mode check in auto!
  let currentMode: ToolPermissionMode = 'ask'
  const gate = new DesktopMcpApprovalGate()
  const sig = 'a'.repeat(64)
  const fakeAdapter: DesktopMcpAdapter = {
    identity: {
      runtimeSessionId: sessionId,
      sessionId: 'phi-mcp-1',
      projectId: 'proj-1',
      cwd: projectDir
    },
    tools: [],
    catalog: [
      {
        name: 'mcp__srv__query',
        label: 'Query',
        description: 'Read query',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        signature: sig
      },
      {
        name: 'mcp__srv__deploy',
        label: 'Deploy',
        description: 'Write deploy',
        parameters: { type: 'object', properties: { target: { type: 'string' } } },
        signature: sig
      }
    ],
    skipped: [],
    approvalFor: (name) => (name === 'mcp__srv__query' ? 'read' : 'write'),
    retire: () => {},
    close: async () => {}
  }

  let catalogChangeNotifications = 0
  gate.onSessionCatalogChanged(() => {
    catalogChangeNotifications += 1
  })
  gate.registerSession({
    kernelSessionId: sessionId,
    bindingId: 'bind-1',
    phiSessionId: 'phi-mcp-1',
    adapter: fakeAdapter,
    resolvePermissionMode: () => currentMode
  })
  assert.equal(catalogChangeNotifications, 1)
  assert.deepEqual(gate.listSessionToolClassifications({ kernelSessionId: sessionId }), {
    mcp__srv__query: 'read',
    mcp__srv__deploy: 'write'
  })

  const callInput: DesktopMcpAuthorizeCallInput = {
    kernelSessionId: sessionId,
    bindingId: 'bind-1',
    toolCallId: 'tc-mcp-1',
    toolName: 'mcp__srv__deploy',
    signature: sig,
    input: { target: 'prod' },
    adapter: fakeAdapter
  }

  // Ask mode without ticket -> fail closed!
  const denied = gate.authorizeCall(callInput)
  assert.equal(denied.allowed, false)
  if (!denied.allowed) assert.equal(denied.reason, 'desktop_mcp_approval_required')

  // Issue one-time ticket -> allowed once, second consumption rejected!
  assert.equal(
    gate.issueTicket({
      session: { kernelSessionId: sessionId },
      toolCallId: 'tc-mcp-1',
      toolName: 'mcp__srv__deploy',
      input: { target: 'prod' }
    }),
    true
  )
  assert.deepEqual(gate.authorizeCall(callInput), { allowed: true })
  assert.equal(gate.authorizeCall(callInput).allowed, false)

  // Live switch to auto -> allowed without ticket!
  currentMode = 'auto'
  assert.deepEqual(gate.authorizeCall({ ...callInput, toolCallId: 'tc-mcp-2' }), { allowed: true })
})

test('reconnect pushes session.policy.set on minor >= 5, omits on minor < 5, and buildSessionToolPolicySnapshot merges monotonic version, skill tools, and outside grants', async () => {
  const projectDir = makeTempDir('phi-reopen-policy-')
  const agentDir = makeTempDir('phi-reopen-agent-')

  const v1 = nextPolicySnapshotVersion('phi-mono-1')
  const v2 = nextPolicySnapshotVersion('phi-mono-1')
  assert.ok(v1 >= 1 && v2 === v1 + 1)

  const unregisterSkill = registerSkillToolClassificationsProvider(() => ({
    bio_read: 'read',
    bio_write: 'write'
  }))
  activeCleanups.push(unregisterSkill)

  const built = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-build-1',
    params: {
      sessionId: 'logical-build-1',
      phiSessionId: 'phi-mono-1',
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true,
      policySnapshot: {
        version: 1,
        permissionMode: 'ask',
        projectRoot: projectDir,
        toolClassifications: { mcp__custom__op: 'write' }
      }
    }
  })
  assert.equal(built.version, v2 + 1)
  assert.equal(built.permissionMode, 'ask')
  assert.equal(built.toolClassifications.bio_read, 'read')
  assert.equal(built.toolClassifications.bio_write, 'write')
  assert.equal(built.toolClassifications.skill_run, 'exec')
  assert.equal(built.toolClassifications.mcp__custom__op, 'write')
  assert.equal(built.toolClassifications.mcp__composio_search_tools, 'read')

  // Verify same-instance reconnect pushes session.policy.set on minor 5.
  let closeConn: (() => void) | undefined
  let connectCount = 0
  const policySetVersions: number[] = []
  const makeConnection = (minor: number): KernelSessionConnection => {
    connectCount += 1
    const client: KernelSessionClient = {
      async request(method, params): Promise<JsonValue> {
        if (method === 'session.create') return { sessionId: 'ks-reopen-1' }
        if (method === 'session.snapshot') {
          return { sessionId: 'ks-reopen-1', cwd: projectDir, messages: [] }
        }
        if (method === 'session.policy.set') {
          const snap = (params as { snapshot: { version: number } }).snapshot
          policySetVersions.push(snap.version)
          return { accepted: true, version: snap.version }
        }
        if (method === 'session.close') return { closed: true }
        return {}
      },
      async subscribe() {
        return { subscribed: true, lastSeq: 0 }
      },
      onEvent() {
        return () => {}
      },
      onClose(listener) {
        closeConn = listener
        return () => {}
      },
      registerHostHandler() {
        return () => {}
      }
    }
    return {
      client,
      greeting: {
        protocol: { major: 1, minor },
        kernel: { version: 'test', ompVersion: 'test' },
        kernelInstanceId: 'inst-same-1',
        controllerGeneration: connectCount,
        capabilities: ['session.create', 'session.open', 'session.snapshot', 'session.policy.set'],
        lastSeq: 0,
        runtime: { home: tmpdir(), agentDir }
      },
      async close() {
        return undefined
      }
    }
  }

  let versionSeq = 0
  const factory = new KernelSessionFactory({
    launchLocal: async () => makeConnection(5),
    reconnectBackoffMs: [5],
    buildPolicySnapshot: (input) => ({
      version: input.peekVersion ? Math.max(1, versionSeq) : ++versionSeq,
      permissionMode: 'auto',
      projectRoot: projectDir,
      toolClassifications: {}
    })
  })
  activeCleanups.push(() => factory.stop())

  let reconnected = false
  await factory.create(
    {
      sessionId: 'logical-reopen-1',
      cwd: projectDir,
      agentDir,
      model: { provider: 'openai', id: 'gpt-4.1', name: 'gpt-4.1', reasoning: false },
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    },
    new AbortController().signal,
    {
      event() {
        return undefined
      },
      state() {
        return undefined
      },
      reconnected() {
        reconnected = true
      }
    }
  )
  assert.equal(versionSeq, 1)
  assert.equal(policySetVersions.length, 0)

  // Drop connection -> same-instance reconnect pushes version 2 via session.policy.set!
  closeConn?.()
  await waitFor(() => reconnected)
  assert.deepEqual(policySetVersions, [2])
})

// ---------------------------------------------------------------------------
// 11. Adversarial review regressions (P0-1..P0-7, P1-1..P1-3, P2-1..P2-2)
// ---------------------------------------------------------------------------

test('P0-1: live permission mode resolver takes precedence, fails closed to ask when unresolved, and work-mode-control pushes policy on permission-only switch', async () => {
  const projectDir = makeTempDir('phi-p01-live-mode-')
  const agentDir = makeTempDir('phi-p01-agent-')

  // Unresolved mode with enableToolApproval !== false MUST fail closed to 'ask'.
  const failClosed = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-p01-fail-closed',
    params: {
      sessionId: 'logical-p01-fail-closed',
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    }
  })
  assert.equal(failClosed.permissionMode, 'ask')

  // Unresolved mode with enableToolApproval === false defaults to 'auto'.
  const approvalDisabled = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-p01-no-approval',
    params: {
      sessionId: 'logical-p01-no-approval',
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: false
    }
  })
  assert.equal(approvalDisabled.permissionMode, 'auto')

  // Live in-memory resolver overrides stale params.policySnapshot.permissionMode.
  let liveMode: ToolPermissionMode = 'full'
  const unregisterResolver = registerLivePermissionModeResolver(({ phiSessionId }) =>
    phiSessionId === 'phi-p01-live' ? liveMode : undefined
  )
  activeCleanups.push(unregisterResolver)

  const liveSnapshot = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-p01-live',
    params: {
      sessionId: 'logical-p01-live',
      phiSessionId: 'phi-p01-live',
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true,
      policySnapshot: {
        version: 1,
        permissionMode: 'ask',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    }
  })
  assert.equal(liveSnapshot.permissionMode, 'full')
  liveMode = 'ask'
  const updatedSnapshot = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-p01-live',
    params: {
      sessionId: 'logical-p01-live',
      phiSessionId: 'phi-p01-live',
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    }
  })
  assert.equal(updatedSnapshot.permissionMode, 'ask')

  // createWorkModeControl().update() pushes live policy when permissionMode changes without workMode change.
  const pushedPolicies: Array<{ sessionId: string; cwd: string }> = []
  let currentPermissionMode: ToolPermissionMode = 'ask'
  let cleanupCount = 0
  const sessionModes = new Map<string, ToolPermissionMode>()
  const control = createWorkModeControl({
    state: {
      getCurrentSessionKey: () => 'phi-session:phi-p01-live',
      getCurrentSessionPath: () => 'phi-session:phi-p01-live',
      getCurrentCwd: () => projectDir,
      setCurrentPermissionMode: (mode) => {
        currentPermissionMode = mode
      },
      sessionPermissionModes: {
        set: (key, mode) => {
          sessionModes.set(key, mode)
        }
      }
    },
    reads: {
      getCurrentSessionPayload: () => ({
        path: 'phi-session:phi-p01-live',
        phiSessionId: 'phi-p01-live',
        sessionGeneration: 1,
        permissionMode: currentPermissionMode,
        workMode: 'auto' as const
      })
    },
    identity: {
      resolveSessionKeyAlias: (key) => key,
      getPhiSessionIdForKey: () => 'phi-p01-live',
      findPhiManifestForSession: () => null
    },
    lifecycle: {
      getLifecycleForKey: () => ({ advance: () => ({}) }),
      cleanupSessionRecord: async () => {
        cleanupCount += 1
      }
    },
    status: {
      runnerGetActiveRun: () => undefined,
      activePromptEntries: () => [],
      notifySessionChanged: () => undefined
    },
    activity: {
      hasActivePlanWork: async () => false,
      hasActiveAgentRuns: async () => false
    },
    updateManifest: () => undefined,
    pushSessionPolicy: (sessionId, cwd) => {
      pushedPolicies.push({ sessionId, cwd })
    }
  })

  await control.update('auto', {
    sessionPath: 'phi-session:phi-p01-live',
    phiSessionId: 'phi-p01-live',
    sessionGeneration: 1
  })
  assert.equal(cleanupCount, 0)
  assert.deepEqual(pushedPolicies, [{ sessionId: 'phi-p01-live', cwd: projectDir }])
  assert.equal(sessionModes.get('phi-session:phi-p01-live'), 'auto')
})

test('P0-2: fork-inherited policy baseline is superseded by first explicit Desktop session.policy.set without version lockout', () => {
  const forkedSessionId = 'ks-p02-forked'
  activeSessionIds.push(forkedSessionId)

  // Parent session was at version 5; fork inherits it as an internal baseline.
  installInheritedPolicySnapshot(forkedSessionId, {
    version: 5,
    permissionMode: 'ask',
    projectRoot: '/tmp/project',
    toolClassifications: { mcp__db__write: 'write' }
  })
  assert.equal(getSessionPolicySnapshot(forkedSessionId)?.version, 5)
  assert.equal(getSessionPolicySnapshot(forkedSessionId)?.permissionMode, 'ask')

  // First explicit Desktop policy push for the brand-new forked phiSessionId starts at version 1.
  // It MUST supersede the inherited baseline instead of locking out on 1 <= 5!
  const firstExplicit = setSessionPolicySnapshot(forkedSessionId, {
    version: 1,
    permissionMode: 'auto',
    projectRoot: '/tmp/project',
    toolClassifications: { mcp__db__write: 'write' }
  })
  assert.equal(firstExplicit.accepted, true)
  assert.equal(firstExplicit.version, 1)
  assert.equal(getSessionPolicySnapshot(forkedSessionId)?.permissionMode, 'auto')

  // After the baseline is superseded, normal monotonic protection resumes.
  const stale = setSessionPolicySnapshot(forkedSessionId, {
    version: 1,
    permissionMode: 'ask',
    projectRoot: '/tmp/project',
    toolClassifications: {}
  })
  assert.equal(stale.accepted, false)
  assert.equal(stale.version, 1)
  assert.equal(getSessionPolicySnapshot(forkedSessionId)?.permissionMode, 'auto')
})

test('P0-3 & P0-4: initial session.create reconciles Desktop MCP classifications, reopenSessionFull pushes policy, protocolMinor falls back to binding, and version floor self-heals', async () => {
  const projectDir = makeTempDir('phi-p03-p04-')
  const agentDir = makeTempDir('phi-p03-p04-agent-')
  const phiSessionId = 'phi-p03-p04-1'

  let closeConn: (() => void) | undefined
  let connectCount = 0
  let kernelFloorVersion = 0
  const policyPushes: Array<{ version: number; classifications: Record<string, string> }> = []
  let createCalls = 0
  let openCalls = 0

  const makeConnection = (instanceId: string): KernelSessionConnection => {
    connectCount += 1
    const client: KernelSessionClient = {
      async request(method, params, context): Promise<JsonValue> {
        if (method === 'session.create') {
          createCalls += 1
          const ksId = 'ks-p03-1'
          // Simulate mcp.desktop.list registering a writable Desktop MCP tool during session.create!
          const adapter: DesktopMcpAdapter = {
            identity: {
              runtimeSessionId: ksId,
              sessionId: phiSessionId,
              projectId: 'proj-p03',
              cwd: projectDir
            },
            tools: [],
            catalog: [
              {
                name: 'mcp__srv__mutate',
                label: 'Mutate',
                description: 'Mutate',
                parameters: { type: 'object', properties: {} },
                signature: 'b'.repeat(64)
              }
            ],
            skipped: [],
            approvalFor: () => 'write',
            retire: () => {},
            close: async () => {}
          }
          sharedDesktopMcpApprovalGate.registerSession({
            kernelSessionId: ksId,
            bindingId: 'bind-p03',
            logicalSessionId: 'logical-p03-1',
            adapter,
            resolvePermissionMode: () => 'ask'
          })
          activeCleanups.push(() => sharedDesktopMcpApprovalGate.unregisterSession(ksId))
          return {
            sessionId: ksId,
            sessionFile: join(agentDir, 'phi-kernel', 'sessions', ksId, 'journal.jsonl')
          }
        }
        if (method === 'session.open') {
          openCalls += 1
          // Simulate remote kernel holding a higher version floor (e.g. 7) on new instance / takeover.
          kernelFloorVersion = Math.max(kernelFloorVersion, 7)
          return {
            sessionId:
              context?.sessionId ?? (params as { sessionId?: string }).sessionId ?? 'ks-p03-1'
          }
        }
        if (method === 'session.snapshot') {
          return { sessionId: 'ks-p03-1', cwd: projectDir, messages: [] }
        }
        if (method === 'session.policy.set') {
          const snap = (
            params as { snapshot: { version: number; toolClassifications: Record<string, string> } }
          ).snapshot
          policyPushes.push({
            version: snap.version,
            classifications: { ...snap.toolClassifications }
          })
          if (snap.version <= kernelFloorVersion) {
            return { accepted: false, version: kernelFloorVersion }
          }
          kernelFloorVersion = snap.version
          return { accepted: true, version: snap.version }
        }
        if (method === 'session.close') return { closed: true }
        return {}
      },
      async subscribe() {
        return { subscribed: true, lastSeq: 0 }
      },
      onEvent() {
        return () => {}
      },
      onClose(listener) {
        closeConn = listener
        return () => {}
      },
      registerHostHandler() {
        return () => {}
      }
    }
    return {
      client,
      greeting: {
        protocol: { major: 1, minor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR },
        kernel: { version: 'test', ompVersion: 'test' },
        kernelInstanceId: instanceId,
        controllerGeneration: connectCount,
        capabilities: ['session.create', 'session.open', 'session.snapshot', 'session.policy.set'],
        lastSeq: 0,
        runtime: { home: tmpdir(), agentDir }
      },
      async close() {
        return undefined
      }
    }
  }

  let launchGate: (() => void) | undefined
  const factory = new KernelSessionFactory({
    launchLocal: async () => {
      if (connectCount === 0) return makeConnection('inst-1')
      // Hold reconnect briefly so we can verify driver.protocolMinor() fallback while disconnected.
      await new Promise<void>((resolve) => {
        launchGate = resolve
      })
      return makeConnection('inst-2')
    },
    reconnectBackoffMs: [5],
    buildPolicySnapshot: buildSessionToolPolicySnapshot,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
  })
  activeCleanups.push(() => factory.stop())

  let reconnected = false
  const driver = await factory.create(
    {
      sessionId: 'logical-p03-1',
      cwd: projectDir,
      agentDir,
      model: { provider: 'openai', id: 'gpt-4.1', name: 'gpt-4.1', reasoning: false },
      sessionManager: { kind: 'persistent', cwd: projectDir },
      enableToolApproval: true,
      desktopMcp: { bindingId: 'bind-p03' }
    },
    new AbortController().signal,
    {
      event() {
        return undefined
      },
      state() {
        return undefined
      },
      reconnected() {
        reconnected = true
      }
    }
  )
  assert.equal(createCalls, 1)
  // P0-3: Initial session.create MUST reconcile Desktop MCP classifications via post-create session.policy.set!
  assert.equal(policyPushes.length, 1)
  assert.equal(policyPushes[0]!.classifications.mcp__srv__mutate, 'write')

  // Drop connection -> trigger new-instance reopenSessionFull (inst-1 -> inst-2).
  closeConn?.()
  await waitFor(() => launchGate !== undefined)
  // P0-3: While connection is transiently undefined during reconnect, protocolMinor() falls back to binding.protocolMinor!
  assert.equal(driver.protocolMinor?.(), TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR)

  // Resume reconnect to inst-2 where kernel holds version floor = 7!
  launchGate?.()
  await waitFor(() => reconnected)
  assert.equal(openCalls, 1)
  // P0-3 + P0-4: reopenSessionFull ran syncReconnectedPolicySnapshot, hit rejection against floor 7,
  // advanced the local version floor to 7, and retried with version 8 (accepted)!
  assert.ok(
    policyPushes.length >= 3,
    `expected initial + rejected + retry pushes, got ${policyPushes.length}`
  )
  const lastPush = policyPushes[policyPushes.length - 1]!
  assert.equal(lastPush.version, 8)
  assert.equal(lastPush.classifications.mcp__srv__mutate, 'write')
  assert.equal(kernelFloorVersion, 8)

  // P0-4 on KernelRoutedSessionDriver.setToolPolicy directly: if kernel is bumped externally to 15,
  // a stale push at version 9 self-heals to 16 in one retry!
  kernelFloorVersion = 15
  const driverOutcome = await driver.setToolPolicy?.(
    {
      version: 9,
      permissionMode: 'auto',
      projectRoot: projectDir,
      toolClassifications: { mcp__srv__mutate: 'write' }
    },
    () => ({
      version: nextPolicySnapshotVersion('logical-p03-1'),
      permissionMode: 'auto',
      projectRoot: projectDir,
      toolClassifications: { mcp__srv__mutate: 'write' }
    })
  )
  assert.equal(driverOutcome?.accepted, true)
  assert.equal(driverOutcome?.version, 16)
  assert.equal(kernelFloorVersion, 16)
})

test('P0-6 & P2-1: outside-project glob escapes fail closed while extension globs stay allowed, read suffix only strips for read, and POSIX blocked roots are case-insensitive', () => {
  const grants = [{ toolName: '*', directory: '/data/granted', readOnly: true as const }]

  // P0-6: Brace/bracket traversal attacks MUST fail closed!
  const attacks = [
    '/data/granted/{a,..}/secret.txt',
    '/data/granted/.[.]/secret.txt',
    '/data/granted/[.]./secret.txt',
    '/data/granted/[.][.]/secret.txt',
    '/data/granted/[,-/][,-/]/secret.txt',
    '/data/granted/{.,a}/../secret.txt',
    '/data/granted/sub/{a,..}/../secret.txt'
  ]
  for (const attack of attacks) {
    assert.equal(
      matchesOutsideProjectGrants(grants, 'glob', attack, { cwd: '/workspace' }),
      false,
      `expected glob escape to be rejected: ${attack}`
    )
    const decision = decideToolPolicy(
      {
        version: 1,
        permissionMode: 'auto',
        projectRoot: '/workspace',
        toolClassifications: {},
        outsideProjectGrants: grants
      },
      {
        toolName: 'glob',
        input: { path: attack },
        outsideProject: attack,
        cwd: '/workspace'
      }
    )
    assert.equal(decision.action, 'ask', `expected decideToolPolicy to ask for ${attack}`)
  }

  // P0-6: Legitimate extension brace globs inside granted dir remain allowed!
  assert.equal(
    matchesOutsideProjectGrants(
      grants,
      'glob',
      '/data/granted/configs/*.{config,json,yml,yaml,md,nf}',
      {
        cwd: '/workspace'
      }
    ),
    true
  )

  // P2-1: Read-range suffix (:raw, :1-50) only strips for `read`, NOT for `grep`/`glob`.
  assert.equal(
    matchesOutsideProjectGrants(grants, 'read', '/data/granted/file.txt:raw', {
      cwd: '/workspace'
    }),
    true
  )
  assert.equal(
    matchesOutsideProjectGrants(grants, 'grep', '/data/granted:raw', { cwd: '/workspace' }),
    false
  )

  // P2-1: POSIX blocked root checks are case-insensitive (macOS APFS/HFS+).
  assert.equal(isBlockedDirectoryScope('/users/alice', 'posix', '/Users/other'), true)
  assert.equal(isBlockedDirectoryScope('/USERS/alice', 'posix', '/Users/other'), true)
  assert.equal(isBlockedDirectoryScope('/system/Library', 'posix', '/Users/other'), true)
  assert.equal(isBlockedDirectoryScope('/PRIVATE/etc', 'posix', '/Users/other'), true)
})

test('P0-7: dynamically registered writable script tools recorded in declared classifications are gated in ask mode for main session and subagent', async () => {
  const projectDir = makeTempDir('phi-p07-dynamic-')
  const agentDir = makeTempDir('phi-p07-agent-')
  const sessionId = 'ks-p07-dynamic'
  activeSessionIds.push(sessionId)

  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async () => true,
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  activeCleanups.push(adapter.bind(core))

  setSessionPolicySnapshot(sessionId, {
    version: 1,
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {}
  })
  // Simulate dynamic capability refresh / subagent tool registration calling recordSessionDeclaredToolClassifications.
  recordSessionDeclaredToolClassifications(sessionId, [
    { name: 'dynamic_script_write', approval: 'write' },
    { name: 'dynamic_script_read', approval: 'read' }
  ])

  const host = createInProcessExtensionHost({ cwd: projectDir })
  const mainHooks = await collectToolHooks(
    createMainSessionExtensions(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        useBrowserTextVault: false,
        sessionId,
        phiAgents: []
      },
      host
    )
  )
  const subHooks = await collectToolHooks(
    createSpecialistExtensions(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        useBrowserTextVault: false,
        sessionId,
        agentRunId: 'agent-run-p07',
        phiAgents: []
      },
      host
    )
  )

  // Read-only dynamic tool executes synchronously without approval.
  assert.equal(
    await runToolHooks(mainHooks, {
      toolCallId: 'tc-p07-read',
      toolName: 'dynamic_script_read',
      input: {}
    }),
    undefined
  )

  // Writable dynamic tool MUST gate in ask mode for main session.
  const mainPending = runToolHooks(mainHooks, {
    toolCallId: 'tc-p07-write-main',
    toolName: 'dynamic_script_write',
    input: { target: 'x' }
  })
  await waitFor(() => pendingToolApprovals.size === 1)
  const [[mainId, mainResolve]] = [...pendingToolApprovals.entries()]
  pendingToolApprovals.delete(mainId)
  mainResolve({ block: true, reason: 'denied-main' })
  assert.deepEqual(await mainPending, { block: true, reason: 'denied-main' })

  // Writable dynamic tool MUST also gate in ask mode for subagent.
  const subPending = runToolHooks(subHooks, {
    toolCallId: 'tc-p07-write-sub',
    toolName: 'dynamic_script_write',
    input: { target: 'y' }
  })
  await waitFor(() => pendingToolApprovals.size === 1)
  const [[subId, subResolve]] = [...pendingToolApprovals.entries()]
  pendingToolApprovals.delete(subId)
  subResolve({ block: true, reason: 'denied-sub' })
  assert.deepEqual(await subPending, { block: true, reason: 'denied-sub' })
})

test('P1-1: concurrent approval.respond (Deny) and session.policy.set (ask -> auto) are serialized so user Deny is never overwritten', async () => {
  const projectDir = makeTempDir('phi-p11-race-')
  const agentDir = makeTempDir('phi-p11-agent-')

  let workerRespondInFlight: (() => void) | undefined
  let releaseWorkerRespond!: () => void
  const workerRespondGate = new Promise<void>((resolve) => {
    releaseWorkerRespond = resolve
  })
  const workerOrder: string[] = []

  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      const rec = params as Record<string, unknown>
      if (method === 'session.create') {
        const sid = String(rec.sessionId)
        activeSessionIds.push(sid)
        if (rec.policySnapshot) {
          setSessionPolicySnapshot(sid, rec.policySnapshot as ToolPolicySnapshot)
        }
        return { sessionId: sid, state: { cwd: projectDir, messages: [] } }
      }
      if (method === 'toolApproval.result') {
        workerOrder.push('toolApproval.result:start')
        workerRespondInFlight?.()
        await workerRespondGate
        const resolve = pendingToolApprovals.get(String(rec.requestId))
        if (!resolve) return false
        pendingToolApprovals.delete(String(rec.requestId))
        resolve(rec.result ?? null)
        workerOrder.push('toolApproval.result:end')
        return true
      }
      if (method === 'session.policy.set') {
        workerOrder.push('session.policy.set')
        return setSessionPolicyFromParams(params)
      }
      if (method === 'session.dispose') return true
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(unbind)

  const pair = createTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(pair.client)
  const receivedApprovals: KernelEventFrame[] = []
  client.onEvent((event) => {
    if (event.type === KERNEL_EVENT_APPROVAL_REQUESTED) receivedApprovals.push(event)
  })
  await client.hello({ takeover: true })
  await client.subscribe(0)

  const created = (await client.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-4.1' },
    sessionManager: { kind: 'memory' },
    enableToolApproval: true,
    projectBound: true,
    policySnapshot: {
      version: 1,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })) as { sessionId: string }
  const createdSessionId = created.sessionId

  const host = createInProcessExtensionHost({ cwd: projectDir })
  const hooks = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        useBrowserTextVault: false,
        sessionId: createdSessionId,
        phiAgents: []
      },
      host
    )
  ])

  const approvalPromise = runToolHooks(hooks, {
    toolCallId: 'tc-p11',
    toolName: 'bash',
    input: { command: 'rm -rf /tmp/x' }
  })
  await waitFor(() => receivedApprovals.length === 1)
  const approvalId = (receivedApprovals[0]!.payload as { approvalId: string }).approvalId

  const respondStarted = new Promise<void>((resolve) => {
    workerRespondInFlight = resolve
  })

  // Start user Deny response first, then immediately fire concurrent session.policy.set (ask -> auto).
  const respondPromise = client.request(
    'approval.respond',
    { approvalId, decision: 'denied', reason: 'User explicitly denied' },
    { sessionId: createdSessionId }
  )
  await respondStarted

  const policySetPromise = client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 2,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId: createdSessionId }
  )
  // Give the event loop a tick: session.policy.set MUST wait behind approval.respond!
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(workerOrder, ['toolApproval.result:start'])

  // Release approval.respond -> user Deny finishes FIRST, then session.policy.set runs!
  releaseWorkerRespond()
  const [respondResult, policySetResult] = await Promise.all([respondPromise, policySetPromise])
  assert.deepEqual(respondResult, { accepted: true })
  assert.deepEqual(policySetResult, { accepted: true, version: 2 })
  assert.deepEqual(await approvalPromise, { block: true, reason: 'User explicitly denied' })
  assert.deepEqual(workerOrder, [
    'toolApproval.result:start',
    'toolApproval.result:end',
    'session.policy.set'
  ])

  // Direct check on skipApprovalIds guard: a pending approval whose ID is in skipApprovalIds is NOT auto-allowed!
  setSessionPolicySnapshot(createdSessionId, {
    version: 3,
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {}
  })
  const secondApproval = runToolHooks(hooks, {
    toolCallId: 'tc-p11-skip',
    toolName: 'bash',
    input: { command: 'echo hi' }
  })
  await waitFor(() => receivedApprovals.length === 2)
  const skipId = (receivedApprovals[1]!.payload as { approvalId: string }).approvalId
  let secondSettled = false
  void secondApproval.then(() => {
    secondSettled = true
  })
  const skippedOutcome = setSessionPolicyFromParams({
    sessionId: createdSessionId,
    snapshot: {
      version: 4,
      permissionMode: 'full',
      projectRoot: projectDir,
      toolClassifications: {}
    },
    skipApprovalIds: [skipId]
  })
  assert.equal(skippedOutcome.accepted, true)
  assert.deepEqual(skippedOutcome.resolvedApprovalIds ?? [], [])
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(secondSettled, false)
  // Clean up second pending approval with user Deny.
  const resolveSkip = pendingToolApprovals.get(skipId)
  pendingToolApprovals.delete(skipId)
  resolveSkip?.({ block: true, reason: 'cleanup' })
  await secondApproval
})

test('P1-2: multi-path outside-project read skips granted paths and still prompts for ungranted paths', async () => {
  const projectDir = makeTempDir('phi-p12-proj-')
  const grantedDir = makeTempDir('phi-p12-granted-')
  const ungrantedDir = makeTempDir('phi-p12-ungranted-')
  const agentDir = makeTempDir('phi-p12-agent-')
  const sessionId = 'ks-p12-multipath'
  activeSessionIds.push(sessionId)

  setSessionPolicySnapshot(sessionId, {
    version: 1,
    permissionMode: 'auto',
    projectRoot: projectDir,
    toolClassifications: {},
    outsideProjectGrants: [{ toolName: '*', directory: grantedDir, readOnly: true }]
  })

  const requestedOutsidePaths: string[] = []
  const host = createInProcessExtensionHost({ cwd: projectDir })
  const originalRequest = host.requestToolApproval.bind(host)
  host.requestToolApproval = async (req) => {
    if (req.outsideProject) requestedOutsidePaths.push(req.outsideProject)
    return { block: true, reason: 'denied-ungranted' }
  }
  void originalRequest

  const hooks = await collectToolHooks(
    createMainSessionExtensions(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        useBrowserTextVault: false,
        sessionId,
        phiAgents: []
      },
      host
    )
  )

  // Both paths inside grantedDir -> zero prompts!
  assert.equal(
    await runToolHooks(hooks, {
      toolCallId: 'tc-p12-all-granted',
      toolName: 'read',
      input: { paths: [join(grantedDir, 'a.txt'), join(grantedDir, 'b.txt')] }
    }),
    undefined
  )
  assert.deepEqual(requestedOutsidePaths, [])

  // First path granted, second path ungranted -> skips granted path and prompts for ungranted path!
  const ungrantedFile = join(ungrantedDir, 'secret.txt')
  const mixedResult = await runToolHooks(hooks, {
    toolCallId: 'tc-p12-mixed',
    toolName: 'read',
    input: { paths: [join(grantedDir, 'a.txt'), ungrantedFile] }
  })
  assert.deepEqual(requestedOutsidePaths, [ungrantedFile])
  assert.deepEqual(mixedResult, {
    block: true,
    reason: expectOutsideReason(mixedResult)
  })
})

function expectOutsideReason(result: unknown): string {
  assert.ok(result && typeof result === 'object' && 'reason' in result)
  return String((result as { reason: unknown }).reason)
}

test('P2-2: missing snapshot omits policyReason on approval.requested and autoApproveMatchingOutsideProjectPendings skips policyEnforcedByKernel entries', async () => {
  const projectDir = makeTempDir('phi-p22-proj-')
  const agentDir = makeTempDir('phi-p22-agent-')
  const sessionId = 'ks-p22-no-snap'
  activeSessionIds.push(sessionId)

  // No snapshot installed (simulates minor <= 4 kernel) -> policyVersion and policyReason are omitted!
  const capturedRequests: Array<{ policyVersion?: number; policyReason?: string }> = []
  const host = createInProcessExtensionHost({ cwd: projectDir })
  host.requestToolApproval = async (req) => {
    capturedRequests.push({
      policyVersion: req.policyVersion,
      policyReason: req.policyReason
    })
    return null
  }
  const hooks = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        useBrowserTextVault: false,
        sessionId,
        phiAgents: []
      },
      host
    )
  ])
  await runToolHooks(hooks, {
    toolCallId: 'tc-p22-no-snap',
    toolName: 'bash',
    input: { command: 'ls' }
  })
  assert.equal(capturedRequests.length, 1)
  assert.equal(capturedRequests[0]!.policyVersion, undefined)
  assert.equal(capturedRequests[0]!.policyReason, undefined)

  // autoApproveMatchingOutsideProjectPendings skips policyEnforcedByKernel entries even without policyVersion!
  const win = new FakeWindow()
  __electronMock.setFocusedWindow(win)
  const ext = createApprovalExtension({
    getWindow: () => win as unknown as import('electron').BrowserWindow,
    getContext: () => ({ sessionId: 'phi-p22-grants', runId: 'run-p22', cwd: projectDir })
  })
  const desktopHooks: ToolCallHook[] = []
  if (typeof ext !== 'function') {
    await ext.factory({
      on(event: string, handler: ToolCallHook) {
        if (event === 'tool_call') desktopHooks.push(handler)
      }
    } as never)
  }

  const grantDir = makeTempDir('phi-p22-outside-')
  // First pending approval (legacy, no policyEnforcedByKernel) -> user approves with alwaysAllowInSession.
  const firstPromise = desktopHooks[0]!(
    {
      approvalId: 'appr-p22-first',
      toolCallId: 'tc-1',
      toolName: 'read',
      input: { path: join(grantDir, 'a.txt') },
      outsideProject: join(grantDir, 'a.txt')
    },
    { signal: new AbortController().signal }
  )
  // Second pending approval is kernel-enforced (policyEnforcedByKernel: true, no policyVersion).
  const secondPromise = desktopHooks[0]!(
    {
      approvalId: 'appr-p22-kernel-enforced',
      toolCallId: 'tc-2',
      toolName: 'read',
      input: { path: join(grantDir, 'b.txt') },
      outsideProject: join(grantDir, 'b.txt'),
      policyEnforcedByKernel: true
    },
    { signal: new AbortController().signal }
  )
  await waitFor(() => win.webContents.sent.length >= 2)

  assert.equal(
    resolveToolApproval('appr-p22-first', true, win.webContents, { alwaysAllowInSession: true }),
    true
  )
  assert.equal(await firstPromise, undefined)

  // Give microtasks a chance; the kernel-enforced second approval MUST remain pending (NOT locally auto-approved)!
  let secondSettled = false
  void secondPromise.then(() => {
    secondSettled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(secondSettled, false)

  // Clean up second pending approval.
  cancelToolApprovals({ requestId: 'appr-p22-kernel-enforced' })
  await secondPromise
  clearSessionOutsideProjectGrants('phi-p22-grants')
})

// ---------------------------------------------------------------------------
// 12. Second-pass re-audit regressions (4 bugs: 2 P0, 2 P1)
// ---------------------------------------------------------------------------

test('Re-audit #1 [P0]: sessions-ipc path: prefix + originForRuntimeSession lookup, manifest-first precedence over stale in-memory cache, and applyProjectPermissionMode syncs background sessions', () => {
  const projectDir = makeTempDir('phi-reaudit1-proj-')
  const otherDir = makeTempDir('phi-reaudit1-other-')
  const agentDir = makeTempDir('phi-reaudit1-agent-')

  // 1. Persisted session manifest takes precedence over stale livePermissionModeResolver entry
  //    (for example when projects.updatePermissionMode updates a background session's manifest).
  const created = createPhiSession({
    kind: 'project',
    projectId: 'proj-reaudit1',
    cwd: projectDir,
    cwdRealPath: projectDir,
    permissionMode: 'ask'
  })
  activeCleanups.push(() => deletePhiSession(created.manifest.sessionId))
  const phiSessionId = created.manifest.sessionId

  const staleInMemoryMode: ToolPermissionMode = 'full'
  const unregisterStale = registerLivePermissionModeResolver(() => staleInMemoryMode)
  activeCleanups.push(unregisterStale)

  const fromManifestAsk = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-bg-1',
    params: {
      sessionId: 'logical-bg-1',
      phiSessionId,
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    }
  })
  assert.equal(fromManifestAsk.permissionMode, 'ask')

  // Simulate projects.updatePermissionMode updating the background session's manifest to 'auto'.
  updateSessionManifest(phiSessionId, { permissionMode: 'auto' })
  const fromManifestAuto = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-bg-1',
    params: {
      sessionId: 'logical-bg-1',
      phiSessionId,
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    }
  })
  assert.equal(fromManifestAuto.permissionMode, 'auto')
  unregisterStale()

  // 2. registerSessionsIpc registers live resolver with canonical `path:` prefix AND
  //    resolves unmaterialized sessions via originForRuntimeSession even after switching tabs.
  const preferences = new SessionPreferences()
  const sessionKeys = new SessionKeyRegistry({
    getFreshSessionCounter: () => 1,
    phiOnlySessionPath
  })
  const unmaterializedKey = sessionKeys.createKey(undefined, projectDir, 7)
  sessionKeys.recordOrigin('runtime-unmat-1', { sessionKey: unmaterializedKey, cwd: projectDir })
  preferences.permissionModes.set(unmaterializedKey, 'ask')

  const phantomPhiKey = sessionKeys.createPhiKey('phi-unwritten-manifest', projectDir)
  preferences.permissionModes.set(phantomPhiKey, 'full')

  // Active tab has switched away to another session/cwd (`otherDir`).
  const activeOtherKey = sessionKeys.createKey(undefined, otherDir, 9)
  preferences.permissionModes.set(activeOtherKey, 'auto')

  const noop = (): undefined => undefined
  registerSessionsIpc({
    ipcMain: { handle: noop },
    state: {
      getCurrentSessionKey: () => activeOtherKey,
      getCurrentSessionPath: () => undefined,
      getCurrentCwd: () => otherDir,
      getCurrentPermissionMode: () => 'auto',
      setCurrentPermissionMode: noop,
      nextSessionSwitchRequest: () => 1,
      getSessionSwitchRequest: () => 1,
      sessionPermissionModes: preferences.permissionModes,
      loadedSkillNamesBySession: new Map()
    },
    reads: {
      getNoProjectTaskFolder: () => otherDir,
      getCurrentSessionPayload: () => ({
        path: null,
        cwd: otherDir,
        displayCwd: otherDir,
        sessionGeneration: 1,
        permissionMode: 'auto',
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
      runtimeSessionPath: () => undefined,
      originForRuntimeSession: sessionKeys.originFor.bind(sessionKeys)
    },
    lifecycle: {
      createPhiManagedSession: () => ({ path: '', permissionMode: 'auto' }),
      disposeAndSwitchSession: async () => ({
        path: null,
        cwd: otherDir,
        sessionGeneration: 1,
        permissionMode: 'auto',
        workMode: 'auto'
      }),
      openRuntimeSessionManager: async () => ({ getCwd: () => otherDir }),
      resolveSessionPermissionMode: () => 'auto',
      getLifecycleForKey: () => ({}) as never,
      cleanupSessionRecord: async () => undefined,
      getAgentSession: async () => ({}) as never,
      waitForSessionCleanup: async () => undefined
    },
    status: {
      runnerGetActiveRun: () => undefined,
      activePromptEntries: () => [],
      stopPromptRun: async () => undefined,
      getSessionStatusPayload: () => ({}),
      notifySessionChanged: noop
    },
    remote: {
      scheduleRemoteProjectCheck: noop,
      observeRemote: async (_projectId, op) => op()
    },
    browser: { getRegistry: () => null },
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

  // Unmaterialized background session resolves its own `ask` mode via originForRuntimeSession!
  const unmatSnap = buildSessionToolPolicySnapshot({
    logicalSessionId: 'runtime-unmat-1',
    params: {
      sessionId: 'runtime-unmat-1',
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    }
  })
  assert.equal(unmatSnap.permissionMode, 'ask')

  // Phi session without an on-disk manifest resolves `path:phi-session:...` prefix cleanly!
  const phantomSnap = buildSessionToolPolicySnapshot({
    logicalSessionId: 'logical-phantom-1',
    params: {
      sessionId: 'logical-phantom-1',
      phiSessionId: 'phi-unwritten-manifest',
      cwd: projectDir,
      agentDir,
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    }
  })
  assert.equal(phantomSnap.permissionMode, 'full')

  // 3. SessionState.applyProjectPermissionMode updates sessionPermissionModes for every background
  //    session key in the project even when the user is viewing a different project!
  const sessionState = new SessionState({
    freshSessionCounter: 1,
    cwd: otherDir,
    selectedModel: null,
    sessionKey: activeOtherKey
  })
  const bgKey = sessionKeys.createPhiKey('phi-bg-sync-1', projectDir)
  preferences.permissionModes.set(bgKey, 'auto')
  sessionState.applyProjectPermissionMode('proj-1', { workingDirectory: projectDir }, 'ask', {
    findPhiManifestForSession: () => null,
    resolveSessionKeyAlias: sessionKeys.canonicalize.bind(sessionKeys),
    sessionPermissionModes: preferences.permissionModes,
    notifySessionChanged: noop,
    updatedSessionKeys: [bgKey]
  })
  assert.equal(preferences.permissionModes.get(bgKey), 'ask')
  assert.equal(preferences.permissionModes.get(activeOtherKey), 'auto')
})

test('Re-audit #2 [P0]: extglobs, mixed brace+bracket segments, nested braces, and backslash escapes fail closed while legitimate globs stay allowed', () => {
  const posixGrants = [{ toolName: '*', directory: '/data/granted', readOnly: true as const }]
  const posixAttacks = [
    '/data/granted/{a,[+-0][+-0]}/secret.txt',
    '/data/granted/{a,[!a][!a]}/secret.txt',
    '/data/granted/{a,{b,c}}/secret.txt',
    '/data/granted/\\.[.]/secret.txt',
    '/data/granted/+(.)/secret.txt',
    '/data/granted/!(*a)/secret.txt',
    '/data/granted/+(..)/secret.txt',
    '/data/granted/@(..)/secret.txt',
    '/data/granted/?(.)/secret.txt',
    '/data/granted/*(..)/secret.txt'
  ]
  for (const attack of posixAttacks) {
    assert.equal(
      matchesOutsideProjectGrants(posixGrants, 'glob', attack, { cwd: '/workspace' }),
      false,
      `expected POSIX glob attack to fail closed: ${attack}`
    )
  }

  // Legitimate globs MUST continue to pass!
  const posixAllowed = [
    '/data/granted/*.{ts,tsx}',
    '/data/granted/configs/*.{config,json,yml,yaml,md,nf}',
    '/data/granted/{src,lib}/**/*.ts',
    '/data/granted/report_[0-9].csv'
  ]
  for (const safe of posixAllowed) {
    assert.equal(
      matchesOutsideProjectGrants(posixGrants, 'glob', safe, { cwd: '/workspace' }),
      true,
      `expected legitimate POSIX glob to remain allowed: ${safe}`
    )
  }

  // Win32 extglob & mixed brace/bracket attacks also fail closed.
  const winGrants = [{ toolName: '*', directory: 'C:\\data\\granted', readOnly: true as const }]
  for (const attack of [
    'C:\\data\\granted\\{a,[+-0][+-0]}\\secret.txt',
    'C:\\data\\granted\\+(.)\\secret.txt',
    'C:\\data\\granted\\!(*a)\\secret.txt'
  ]) {
    assert.equal(
      matchesOutsideProjectGrants(winGrants, 'glob', attack, { cwd: 'C:\\workspace' }),
      false,
      `expected Win32 glob attack to fail closed: ${attack}`
    )
  }
  assert.equal(
    matchesOutsideProjectGrants(winGrants, 'glob', 'C:\\data\\granted\\*.{ts,tsx}', {
      cwd: 'C:\\workspace'
    }),
    true
  )
})

test('Re-audit #3 [P1]: out-of-order stale policy push (v1 auto after v2 ask) does NOT retry or overwrite v2 ask', async () => {
  const projectDir = makeTempDir('phi-reaudit3-proj-')
  const agentDir = makeTempDir('phi-reaudit3-agent-')
  const logicalSessionId = 'logical-reaudit3-ooo'

  let kernelSnapshot: ToolPolicySnapshot = {
    version: 1,
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {}
  }
  const receivedPolicySets: ToolPolicySnapshot[] = []

  const connection: KernelSessionConnection = {
    client: {
      async request(method, params): Promise<JsonValue> {
        if (method === 'session.create') return { sessionId: 'ks-reaudit3-1' }
        if (method === 'session.snapshot') {
          return { sessionId: 'ks-reaudit3-1', cwd: projectDir, messages: [] }
        }
        if (method === 'session.policy.set') {
          const snap = (params as unknown as { snapshot: ToolPolicySnapshot }).snapshot
          receivedPolicySets.push(structuredClone(snap))
          if (snap.version <= kernelSnapshot.version) {
            return { accepted: false, version: kernelSnapshot.version }
          }
          kernelSnapshot = structuredClone(snap)
          return { accepted: true, version: snap.version }
        }
        if (method === 'session.close') return { closed: true }
        return {}
      },
      async subscribe() {
        return { subscribed: true, lastSeq: 0 }
      },
      onEvent() {
        return () => {}
      },
      onClose() {
        return () => {}
      },
      registerHostHandler() {
        return () => {}
      }
    },
    greeting: {
      protocol: { major: 1, minor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR },
      kernel: { version: 'test', ompVersion: 'test' },
      kernelInstanceId: 'inst-reaudit3',
      controllerGeneration: 1,
      capabilities: ['session.create', 'session.open', 'session.snapshot', 'session.policy.set'],
      lastSeq: 0,
      runtime: { home: tmpdir(), agentDir }
    },
    async close() {
      return undefined
    }
  }

  const factory = new KernelSessionFactory({
    launchLocal: async () => connection,
    buildPolicySnapshot: buildSessionToolPolicySnapshot,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
  })
  activeCleanups.push(() => factory.stop())

  const driver = await factory.create(
    {
      sessionId: logicalSessionId,
      cwd: projectDir,
      agentDir,
      model: { provider: 'openai', id: 'gpt-4.1', name: 'gpt-4.1', reasoning: false },
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    },
    new AbortController().signal,
    {
      event() {
        return undefined
      },
      state() {
        return undefined
      }
    }
  )

  // Desktop issues v2 (auto) and then v3 (ask). Local floor is now 3.
  const v2Auto: ToolPolicySnapshot = {
    version: nextPolicySnapshotVersion(logicalSessionId),
    permissionMode: 'auto',
    projectRoot: projectDir,
    toolClassifications: {}
  }
  const v3Ask: ToolPolicySnapshot = {
    version: nextPolicySnapshotVersion(logicalSessionId),
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {}
  }
  assert.equal(v2Auto.version, 2)
  assert.equal(v3Ask.version, 3)

  // v3 (ask) arrives at Kernel FIRST.
  const newerOutcome = await driver.setToolPolicy?.(v3Ask)
  assert.deepEqual(newerOutcome, { accepted: true, version: 3 })
  assert.equal(kernelSnapshot.permissionMode, 'ask')

  // Stale v2 (auto) arrives SECOND (out of order) — MUST NOT retry or bump to v4 (auto)!
  const staleOutcome = await driver.setToolPolicy?.(v2Auto, () => ({
    version: nextPolicySnapshotVersion(logicalSessionId),
    permissionMode: 'auto',
    projectRoot: projectDir,
    toolClassifications: {}
  }))
  assert.deepEqual(staleOutcome, { accepted: false, version: 3 })
  assert.equal(kernelSnapshot.version, 3)
  assert.equal(kernelSnapshot.permissionMode, 'ask')
  // Exactly 2 policy.set RPCs total (v3 accepted + v2 rejected, ZERO retry!).
  assert.equal(receivedPolicySets.length, 2)

  // Also verify: without `rebuild`, a stale v2 (auto) refuses to re-stamp even if Kernel jumped to v10!
  kernelSnapshot = { ...kernelSnapshot, version: 10, permissionMode: 'ask' }
  const staleWithoutRebuild = await driver.setToolPolicy?.(v2Auto)
  assert.deepEqual(staleWithoutRebuild, { accepted: false, version: 10 })
  assert.equal(kernelSnapshot.version, 10)
  assert.equal(kernelSnapshot.permissionMode, 'ask')
})

test('Re-audit #4 [P1]: mid-session.create permission switch on a non-MCP session reconciles via session.policy.set without wasting versions when unchanged', async () => {
  const projectDir = makeTempDir('phi-reaudit4-proj-')
  const agentDir = makeTempDir('phi-reaudit4-agent-')

  let liveMode: ToolPermissionMode = 'ask'
  const unregisterMode = registerLivePermissionModeResolver(({ logicalSessionId }) =>
    logicalSessionId.startsWith('logical-reaudit4-') ? liveMode : undefined
  )
  activeCleanups.push(unregisterMode)

  const policySets: ToolPolicySnapshot[] = []
  let switchDuringSync = false

  const makeConnection = (): KernelSessionConnection => ({
    client: {
      async request(method, params): Promise<JsonValue> {
        if (method === 'session.create') {
          return { sessionId: `ks-reaudit4-${switchDuringSync ? 'changed' : 'unchanged'}` }
        }
        if (method === 'session.snapshot') {
          return {
            sessionId: `ks-reaudit4-${switchDuringSync ? 'changed' : 'unchanged'}`,
            cwd: projectDir,
            messages: []
          }
        }
        if (method === 'session.policy.set') {
          const snap = (params as unknown as { snapshot: ToolPolicySnapshot }).snapshot
          policySets.push(structuredClone(snap))
          return { accepted: true, version: snap.version }
        }
        if (method === 'session.close') return { closed: true }
        return {}
      },
      async subscribe() {
        return { subscribed: true, lastSeq: 0 }
      },
      onEvent() {
        return () => {}
      },
      onClose() {
        return () => {}
      },
      registerHostHandler() {
        return () => {}
      }
    },
    greeting: {
      protocol: { major: 1, minor: TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR },
      kernel: { version: 'test', ompVersion: 'test' },
      kernelInstanceId: 'inst-reaudit4',
      controllerGeneration: 1,
      capabilities: ['session.create', 'session.open', 'session.snapshot', 'session.policy.set'],
      lastSeq: 0,
      runtime: { home: tmpdir(), agentDir }
    },
    async syncSessionResources() {
      if (switchDuringSync) {
        // User switches permission mode mid-session.create / syncSessionResources!
        liveMode = 'auto'
      }
      return {}
    },
    async close() {
      return undefined
    }
  })

  const factory = new KernelSessionFactory({
    launchLocal: async () => makeConnection(),
    buildPolicySnapshot: buildSessionToolPolicySnapshot,
    currentPolicyVersion: currentPolicySnapshotVersion,
    advancePolicyVersionFloor: advancePolicySnapshotVersionFloor
  })
  activeCleanups.push(() => factory.stop())

  // Case A: Unchanged non-MCP session -> ZERO extra session.policy.set RPC, version stays at 1!
  switchDuringSync = false
  liveMode = 'ask'
  await factory.create(
    {
      sessionId: 'logical-reaudit4-unchanged',
      cwd: projectDir,
      agentDir,
      model: { provider: 'openai', id: 'gpt-4.1', name: 'gpt-4.1', reasoning: false },
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    },
    new AbortController().signal,
    {
      event() {
        return undefined
      },
      state() {
        return undefined
      }
    }
  )
  assert.equal(policySets.length, 0)
  assert.equal(currentPolicySnapshotVersion('logical-reaudit4-unchanged'), 1)

  // Case B: Non-MCP session whose permission mode switches ask -> auto during syncSessionResources
  //         -> reconciled automatically via session.policy.set (version 2, permissionMode: 'auto')!
  switchDuringSync = true
  liveMode = 'ask'
  await factory.create(
    {
      sessionId: 'logical-reaudit4-changed',
      cwd: projectDir,
      agentDir,
      model: { provider: 'openai', id: 'gpt-4.1', name: 'gpt-4.1', reasoning: false },
      sessionManager: { kind: 'memory', cwd: projectDir },
      enableToolApproval: true
    },
    new AbortController().signal,
    {
      event() {
        return undefined
      },
      state() {
        return undefined
      }
    }
  )
  assert.equal(policySets.length, 1)
  assert.equal(policySets[0]!.version, 2)
  assert.equal(policySets[0]!.permissionMode, 'auto')
  assert.equal(currentPolicySnapshotVersion('logical-reaudit4-changed'), 2)
})

// ---------------------------------------------------------------------------
// Wave 2A regression tests (Bugs 1-8)
// ---------------------------------------------------------------------------

test('Wave 2A #1 [P1]: symlink escape out of granted outside-project directory fails closed in evaluateToolPolicy, boundary extension, and pending-approval re-evaluation', async () => {
  const projectDir = makeTempDir('phi-w2a1-proj-')
  const agentDir = makeTempDir('phi-w2a1-agent-')
  const grantedDir = makeTempDir('phi-w2a1-granted-')
  const secretDir = makeTempDir('phi-w2a1-secret-')

  const allowedFile = join(grantedDir, 'ok.csv')
  const secretFile = join(secretDir, 'id_rsa')
  writeFileSync(allowedFile, 'a,b\n1,2\n')
  writeFileSync(secretFile, 'PRIVATE KEY')

  const symlinkFile = join(grantedDir, 'leak')
  symlinkSync(secretFile, symlinkFile)

  const symlinkSubdir = join(grantedDir, 'sublink')
  symlinkSync(secretDir, symlinkSubdir)

  const danglingSymlink = join(grantedDir, 'dangling')
  symlinkSync(join(secretDir, 'future.key'), danglingSymlink)

  const sessionId = 'ks-w2a1-symlink'
  activeSessionIds.push(sessionId)

  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      if (method === 'session.policy.set') return setSessionPolicyFromParams(params)
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(unbind)

  const host = createInProcessExtensionHost({ cwd: projectDir })
  const hooks = await collectToolHooks(
    createMainSessionExtensions(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        useBrowserTextVault: false,
        sessionId,
        phiAgents: []
      },
      host
    )
  )

  setSessionPolicySnapshot(sessionId, {
    version: 1,
    permissionMode: 'auto',
    projectRoot: projectDir,
    toolClassifications: {},
    outsideProjectGrants: [{ toolName: '*', directory: grantedDir, readOnly: true }]
  })

  // Legitimate file inside grantedDir is allowed without prompting.
  assert.equal(
    await runToolHooks(hooks, {
      toolCallId: 'tc-w2a1-ok',
      toolName: 'read',
      input: { path: allowedFile }
    }),
    undefined
  )

  // Symlinked file escaping grantedDir MUST NOT be allowed (nor with :raw suffix).
  assert.deepEqual(
    host.evaluateToolPolicy?.({
      sessionId,
      toolCallId: 'tc-w2a1-leak',
      toolName: 'read',
      input: { path: symlinkFile },
      outsideProject: symlinkFile
    })?.decision,
    { action: 'ask', kind: 'outside_project', reason: 'outside_project' }
  )
  assert.deepEqual(
    host.evaluateToolPolicy?.({
      sessionId,
      toolCallId: 'tc-w2a1-leak-raw',
      toolName: 'read',
      input: { path: `${symlinkFile}:raw` },
      outsideProject: `${symlinkFile}:raw`
    })?.decision,
    { action: 'ask', kind: 'outside_project', reason: 'outside_project' }
  )

  // Glob whose static prefix is a symlink directory escaping grantedDir MUST fail closed.
  assert.deepEqual(
    host.evaluateToolPolicy?.({
      sessionId,
      toolCallId: 'tc-w2a1-glob',
      toolName: 'glob',
      input: { path: join(symlinkSubdir, '*.pem') },
      outsideProject: join(symlinkSubdir, '*.pem')
    })?.decision,
    { action: 'ask', kind: 'outside_project', reason: 'outside_project' }
  )

  // Dangling symlink MUST fail closed.
  assert.deepEqual(
    host.evaluateToolPolicy?.({
      sessionId,
      toolCallId: 'tc-w2a1-dangling',
      toolName: 'read',
      input: { path: danglingSymlink },
      outsideProject: danglingSymlink
    })?.decision,
    { action: 'ask', kind: 'outside_project', reason: 'outside_project' }
  )

  // Symlink-then-.. traversal (`<grant>/sub/../secret.txt`, `<grant>/sub/../*`, `<grant>/dangling/../ok`)
  // MUST fail closed instead of lexically collapsing `sub/..` before realpathSync!
  const symlinkDotDot = `${symlinkSubdir}/../secret.txt`
  const symlinkDotDotGlob = `${symlinkSubdir}/../*`
  const danglingDotDot = `${danglingSymlink}/../safe.txt`
  for (const [id, toolName, targetPath] of [
    ['tc-w2a1-symlink-dotdot', 'read', symlinkDotDot],
    ['tc-w2a1-symlink-dotdot-glob', 'glob', symlinkDotDotGlob],
    ['tc-w2a1-dangling-dotdot', 'read', danglingDotDot]
  ] as const) {
    assert.deepEqual(
      host.evaluateToolPolicy?.({
        sessionId,
        toolCallId: id,
        toolName,
        input: { path: targetPath },
        outsideProject: targetPath
      })?.decision,
      { action: 'ask', kind: 'outside_project', reason: 'outside_project' },
      `expected ${id} (${targetPath}) to fail closed`
    )
  }

  // Boundary hook must still prompt for symlink escape instead of letting it pass via isOutsidePathGranted.
  const pendingSymlink = runToolHooks(hooks, {
    toolCallId: 'tc-w2a1-hook-leak',
    toolName: 'read',
    input: { path: symlinkFile }
  })
  await waitFor(() => pendingToolApprovals.size === 1)

  // Re-evaluating pending approvals via session.policy.set with a grant for grantedDir MUST NOT auto-approve the symlink!
  const settleResult = setSessionPolicySnapshot(sessionId, {
    version: 2,
    permissionMode: 'full',
    projectRoot: projectDir,
    toolClassifications: {},
    outsideProjectGrants: [{ toolName: '*', directory: grantedDir, readOnly: true }]
  })
  assert.deepEqual(settleResult.resolvedApprovalIds, [])
  assert.equal(pendingToolApprovals.size, 1)

  const [[reqId, resolveReq]] = [...pendingToolApprovals.entries()]
  pendingToolApprovals.delete(reqId)
  resolveReq({ block: true, reason: 'denied-symlink' })
  const outcome = await pendingSymlink
  assert.equal((outcome as { block?: boolean }).block, true)
})

test('Wave 2A #2 [P1]: Windows root-relative, drive-relative, UNC, and NUL paths fail closed against outside-project grants', () => {
  const winGrant = [{ toolName: '*', directory: 'C:\\Users\\alice\\data', readOnly: true as const }]
  const posixGrant = [{ toolName: '*', directory: '/external/data', readOnly: true as const }]
  const winOpts = { cwd: 'C:\\Users\\alice\\data', homeDir: 'C:\\Users\\alice' }

  // Legitimate Windows paths still match.
  assert.equal(
    matchesOutsideProjectGrants(winGrant, 'read', 'C:\\Users\\alice\\data\\ok.csv', winOpts),
    true
  )
  assert.equal(matchesOutsideProjectGrants(winGrant, 'read', 'sub\\ok.csv', winOpts), true)

  // Root-relative (`\...`), drive-relative (`D:foo`), UNC (`\\server\share`, bare `\\`, `\\server`), and NUL (`\0`) fail closed.
  for (const unsafe of [
    '\\Users\\alice\\.ssh\\id_rsa',
    '\\Windows\\System32\\drivers\\etc\\hosts',
    'D:secret.txt',
    'c:relative.txt',
    '\\\\server\\share\\file.txt',
    '\\\\server',
    '\\\\',
    'C:\\Users\\alice\\data\\ok.csv\0',
    'sub\\ok.csv\0'
  ]) {
    assert.equal(
      matchesOutsideProjectGrants(winGrant, 'read', unsafe, winOpts),
      false,
      `expected Windows path ${JSON.stringify(unsafe)} to fail closed`
    )
  }

  assert.equal(
    matchesOutsideProjectGrants(posixGrant, 'read', '/external/data/ok.csv\0/etc/passwd', {
      cwd: '/external/data',
      homeDir: '/Users/alice'
    }),
    false
  )
})

test('Wave 2A #3 [P1]: non-script phiCustomTools (wrapper_run, wrapper_cancel) resolved for subagents are recorded in sessionDeclaredToolClassifications and gated in ask mode', () => {
  const projectDir = makeTempDir('phi-w2a3-proj-')
  const agentDir = makeTempDir('phi-w2a3-agent-')
  const sessionId = 'ks-w2a3-subagent-tools'
  activeSessionIds.push(sessionId)

  const wrapperTools = buildWrapperCompositionTools(
    { agentDir, projectDir },
    {
      start: async () => ({ ok: false, error: 'stub' }),
      status: async () => ({ ok: false, error: 'stub' }),
      list: async () => ({ ok: true, runs: [] }),
      wait: async () => ({ ok: false, error: 'stub' }),
      cancel: async () => ({ ok: false, error: 'stub' })
    }
  )
  const availableTools = new Map(wrapperTools.map((tool) => [tool.name, tool]))
  const { customTools: phiCustomTools } = resolveAgentTools(
    ['wrapper_search', 'wrapper_run', 'wrapper_cancel'],
    availableTools
  )
  recordSessionDeclaredToolClassifications(sessionId, phiCustomTools)

  assert.equal(getDeclaredToolClassification(sessionId, 'wrapper_run'), 'write')
  assert.equal(getDeclaredToolClassification(sessionId, 'wrapper_cancel'), 'write')

  setSessionPolicySnapshot(sessionId, {
    version: 1,
    permissionMode: 'ask',
    projectRoot: projectDir,
    toolClassifications: {}
  })
  const host = createInProcessExtensionHost({ cwd: projectDir })
  assert.equal(
    host.evaluateToolPolicy?.({
      sessionId,
      agentRunId: 'run-w2a3',
      toolCallId: 'tc-w2a3-run',
      toolName: 'wrapper_run',
      input: { id: 'nf-core/modules/fastqc' }
    })?.decision.action,
    'ask'
  )
  assert.equal(
    host.evaluateToolPolicy?.({
      sessionId,
      agentRunId: 'run-w2a3',
      toolCallId: 'tc-w2a3-cancel',
      toolName: 'wrapper_cancel',
      input: { run_id: 'wrun_1' }
    })?.decision.action,
    'ask'
  )
})

test('Wave 2A #4 [P1]: retirement/unclassified refresh clears stale declaredClassification, stale snapshot cannot downgrade non-MCP declared write/exec, and skillHost merges strictest across cwds', async () => {
  const sessionId = 'ks-w2a4-classifications'
  activeSessionIds.push(sessionId)

  // 4a. Unclassified refresh deletes stale declared classification; explicit clear removes retired tools.
  recordSessionDeclaredToolClassifications(sessionId, [
    { name: 'bio_tool', approval: 'write' },
    { name: 'retired_tool', approval: 'exec' }
  ])
  assert.equal(getDeclaredToolClassification(sessionId, 'bio_tool'), 'write')
  assert.equal(getDeclaredToolClassification(sessionId, 'retired_tool'), 'exec')

  recordSessionDeclaredToolClassifications(sessionId, [{ name: 'bio_tool', approval: undefined }])
  assert.equal(getDeclaredToolClassification(sessionId, 'bio_tool'), undefined)

  clearSessionDeclaredToolClassifications(sessionId, ['retired_tool'])
  assert.equal(getDeclaredToolClassification(sessionId, 'retired_tool'), undefined)

  // 4b. Stale snapshot `'read'` MUST NOT downgrade freshly declared `'write'`/`'exec'` for non-MCP tools.
  const staleSnapshot: ToolPolicySnapshot = {
    version: 1,
    permissionMode: 'ask',
    projectRoot: '/tmp/proj',
    toolClassifications: {
      bio_script: 'read',
      mcp__db__query: 'read'
    }
  }
  assert.deepEqual(
    decideToolPolicy(staleSnapshot, {
      toolName: 'bio_script',
      input: {},
      declaredClassification: 'write'
    }),
    { action: 'ask', kind: 'classified', reason: 'classified_write' }
  )
  assert.deepEqual(
    decideToolPolicy(staleSnapshot, {
      toolName: 'bio_script',
      input: {},
      declaredClassification: 'exec'
    }),
    { action: 'ask', kind: 'classified', reason: 'classified_exec' }
  )
  // Desktop MCP catalog remains authoritative for `mcp__*`.
  assert.deepEqual(
    decideToolPolicy(staleSnapshot, {
      toolName: 'mcp__db__query',
      input: {},
      declaredClassification: 'write'
    }),
    { action: 'allow', reason: 'read_only_tool' }
  )

  // 4c. skill-host tracks per-cwd tools and merges strictest classification in listToolClassifications().
  const cwdA = makeTempDir('phi-w2a4-cwda-')
  const cwdB = makeTempDir('phi-w2a4-cwdb-')
  const agentDir = makeTempDir('phi-w2a4-agent-')

  const makeSkill = (root: string, approval: 'read' | 'write'): string => {
    const dir = join(root, 'bio-skill')
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'scripts', 'run.py'), 'print(1)\n')
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---
name: bio-skill
description: Bio skill
phi:
  environment: phi:python@1
  toolPrefix: bio
  scripts:
    - name: analyze
      description: Analyze data
      run: [python, ./scripts/run.py]
      args:
        type: object
        additionalProperties: false
        properties:
          note:
            type: string
      approval: ${approval}
---
Bio skill
`
    )
    return dir
  }

  const skillDirA = makeSkill(cwdA, 'read')
  const skillDirB = makeSkill(cwdB, 'write')
  const skillHost = createSkillHost({
    agentDir,
    listSkillDirs: async (cwd) => (cwd === cwdB ? [skillDirB] : [skillDirA])
  })

  // Scan Project B ('write') first, then Project A ('read'): merged classification MUST stay 'write'!
  await skillHost.scriptTools({ cwd: cwdB })
  await skillHost.scriptTools({ cwd: cwdA })
  assert.equal(skillHost.listToolClassifications().bio_analyze, 'write')
  assert.equal(skillHost.listToolClassifications(cwdB).bio_analyze, 'write')
  assert.equal(skillHost.listToolClassifications(cwdA).bio_analyze, 'read')
  assert.equal(skillHost.approvalFor('bio_analyze', {}), 'write')
})

test('Wave 2A #5 [P1]: reverse TOCTOU where approval.respond (Deny) arrives while session.policy.set is awaiting inside callWorker still preserves user Deny', async () => {
  const projectDir = makeTempDir('phi-w2a5-proj-')
  const agentDir = makeTempDir('phi-w2a5-agent-')

  let policySetEntered!: () => void
  const policySetInFlight = new Promise<void>((resolve) => {
    policySetEntered = resolve
  })
  let releasePolicySet!: () => void
  const policySetGate = new Promise<void>((resolve) => {
    releasePolicySet = resolve
  })

  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      const rec = params as Record<string, unknown>
      if (method === 'session.create') {
        const sid = String(rec.sessionId)
        activeSessionIds.push(sid)
        if (rec.policySnapshot) {
          setSessionPolicySnapshot(sid, rec.policySnapshot as ToolPolicySnapshot)
        }
        return { sessionId: sid, state: { cwd: projectDir, messages: [] } }
      }
      if (method === 'session.policy.set') {
        // Simulate `await import(...)` microtask yield inside callKernelRuntime.
        policySetEntered()
        await policySetGate
        return setSessionPolicyFromParams(params)
      }
      if (method === 'toolApproval.result') {
        const resolve = pendingToolApprovals.get(String(rec.requestId))
        if (!resolve) return false
        pendingToolApprovals.delete(String(rec.requestId))
        resolve(rec.result ?? null)
        return true
      }
      if (method === 'session.dispose') {
        clearSessionPolicySnapshot(String(rec.sessionId))
        return true
      }
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(unbind)

  const pair = createTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(pair.client)
  const receivedApprovals: KernelEventFrame[] = []
  client.onEvent((event) => {
    if (event.type === KERNEL_EVENT_APPROVAL_REQUESTED) receivedApprovals.push(event)
  })
  await client.hello({ takeover: true })
  await client.subscribe(0)

  const created = (await client.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-4.1' },
    sessionManager: { kind: 'memory' },
    enableToolApproval: true,
    projectBound: true,
    policySnapshot: {
      version: 1,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })) as { sessionId: string }
  const sessionId = created.sessionId

  const host = createInProcessExtensionHost({ cwd: projectDir })
  const hooks = await collectToolHooks([
    createBridgeToolApprovalExtension(
      {
        cwd: projectDir,
        agentDir,
        projectBound: true,
        enableToolApproval: true,
        useBrowserTextVault: false,
        sessionId,
        phiAgents: []
      },
      host
    )
  ])

  const approvalPromise = runToolHooks(hooks, {
    toolCallId: 'tc-w2a5',
    toolName: 'bash',
    input: { command: 'rm -rf /tmp/danger' }
  })
  await waitFor(() => receivedApprovals.length === 1)
  const approvalId = (receivedApprovals[0]!.payload as { approvalId: string }).approvalId

  // Start session.policy.set (ask -> auto) FIRST; it pauses inside callWorker before settling.
  const policySetPromise = client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 2,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId }
  )
  await policySetInFlight

  // While session.policy.set is paused mid-flight, user sends approval.respond (Deny)!
  const respondPromise = client.request(
    'approval.respond',
    { approvalId, decision: 'denied', reason: 'User denied during policy import gap' },
    { sessionId }
  )
  await waitFor(() => core.deliveringApprovalIdsForSession(sessionId).includes(approvalId))

  // Resume session.policy.set: it MUST query delivering IDs synchronously and skip this approval!
  releasePolicySet()
  const [policySetResult, respondResult] = await Promise.all([policySetPromise, respondPromise])
  assert.deepEqual(policySetResult, { accepted: true, version: 2 })
  assert.deepEqual(respondResult, { accepted: true })
  assert.deepEqual(await approvalPromise, {
    block: true,
    reason: 'User denied during policy import gap'
  })
})

test('Wave 2A #6 [P2]: concurrent session.close and session.policy.set cannot resurrect or leak a ToolPolicySnapshot', async () => {
  const projectDir = makeTempDir('phi-w2a6-proj-')
  const agentDir = makeTempDir('phi-w2a6-agent-')

  let disposeEntered: (() => void) | undefined
  let disposeGate: Promise<void> | undefined
  let policyEntered: (() => void) | undefined
  let gatePolicy = false
  let releasePolicy!: () => void
  const policyGate = new Promise<void>((resolve) => {
    releasePolicy = resolve
  })

  const adapter = createWorkerKernelAdapter({
    agentDir,
    callWorker: async (method, params) => {
      const rec = params as Record<string, unknown>
      if (method === 'session.create') {
        const sid = String(rec.sessionId)
        activeSessionIds.push(sid)
        if (rec.policySnapshot) {
          setSessionPolicySnapshot(sid, rec.policySnapshot as ToolPolicySnapshot)
        }
        return { sessionId: sid, state: { cwd: projectDir, messages: [] } }
      }
      if (method === 'session.dispose') {
        disposeEntered?.()
        if (disposeGate) await disposeGate
        clearSessionPolicySnapshot(String(rec.sessionId))
        return true
      }
      if (method === 'session.policy.set') {
        policyEntered?.()
        if (gatePolicy) await policyGate
        return setSessionPolicyFromParams(params)
      }
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(unbind)

  const pair = createTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(pair.client)
  await client.hello({ takeover: true })

  // Ordering A: session.close enters first, concurrent session.policy.set queues behind it and fails with SESSION_NOT_FOUND.
  const createdA = (await client.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-4.1' },
    sessionManager: { kind: 'memory' },
    policySnapshot: {
      version: 1,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })) as { sessionId: string }

  let releaseDispose!: () => void
  disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve
  })
  const disposeStarted = new Promise<void>((resolve) => {
    disposeEntered = resolve
  })

  const closePromiseA = client.request('session.close', {}, { sessionId: createdA.sessionId })
  await disposeStarted
  const policyPromiseA = client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 2,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId: createdA.sessionId }
  )
  await new Promise((resolve) => setTimeout(resolve, 15))
  releaseDispose()

  assert.deepEqual(await closePromiseA, { closed: true })
  await assert.rejects(policyPromiseA, { code: 'SESSION_NOT_FOUND' })
  assert.equal(getSessionPolicySnapshot(createdA.sessionId), undefined)

  // Ordering B: session.policy.set enters first, concurrent session.close waits behind it and clears snapshot cleanly.
  disposeEntered = undefined
  disposeGate = undefined
  const createdB = (await client.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-4.1' },
    sessionManager: { kind: 'memory' },
    policySnapshot: {
      version: 1,
      permissionMode: 'ask',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })) as { sessionId: string }

  gatePolicy = true
  const policyStarted = new Promise<void>((resolve) => {
    policyEntered = resolve
  })

  const policyPromiseB = client.request(
    'session.policy.set',
    {
      snapshot: {
        version: 2,
        permissionMode: 'auto',
        projectRoot: projectDir,
        toolClassifications: {}
      }
    },
    { sessionId: createdB.sessionId }
  )
  await policyStarted
  const closePromiseB = client.request('session.close', {}, { sessionId: createdB.sessionId })
  await new Promise((resolve) => setTimeout(resolve, 15))
  releasePolicy()

  assert.deepEqual(await policyPromiseB, { accepted: true, version: 2 })
  assert.deepEqual(await closePromiseB, { closed: true })
  assert.equal(getSessionPolicySnapshot(createdB.sessionId), undefined)
})

test('Wave 2A #7 [P2]: concurrent session.open while opening applies the second caller policySnapshot', async () => {
  const projectDir = makeTempDir('phi-w2a7-proj-')
  const agentDir = makeTempDir('phi-w2a7-agent-')

  let reopenEntered: (() => void) | undefined
  let releaseReopen!: () => void
  const reopenGate = new Promise<void>((resolve) => {
    releaseReopen = resolve
  })
  let createCalls = 0

  const adapter = createWorkerKernelAdapter({
    agentDir,
    processStartedAt: 'darwin:test-process',
    acquireSessionLockGuard: () => ({ acquired: true as const, release: () => undefined }),
    callWorker: async (method, params) => {
      const rec = params as Record<string, unknown>
      if (method === 'session.create') {
        createCalls += 1
        const sid = String(rec.sessionId)
        activeSessionIds.push(sid)
        if (createCalls === 2) {
          reopenEntered?.()
          if (reopenGate) await reopenGate
        }
        if (rec.policySnapshot) {
          setSessionPolicySnapshot(sid, rec.policySnapshot as ToolPolicySnapshot)
        }
        return { sessionId: sid, state: { cwd: projectDir, messages: [] } }
      }
      if (method === 'session.policy.set') {
        return setSessionPolicyFromParams(params)
      }
      if (method === 'session.dispose') {
        clearSessionPolicySnapshot(String(rec.sessionId))
        return true
      }
      return true
    },
    readSessionState: () => ({ cwd: projectDir, messages: [] })
  })
  const core = new KernelProtocolCore({
    kernelVersion: 'test',
    ompVersion: 'test',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  activeCleanups.push(unbind)

  const pair = createTransportPair()
  core.attachTransport(pair.server, { trusted: true, connectionId: 'desktop' })
  const client = new KernelProtocolClient(pair.client)
  await client.hello({ takeover: true })

  // Create a persistent session, then close it so we can test cold concurrent session.open.
  const created = (await client.request('session.create', {
    cwd: projectDir,
    model: { provider: 'openai', id: 'gpt-4.1' },
    sessionManager: { kind: 'persistent' }
  })) as { sessionId: string }
  await client.request('session.close', {}, { sessionId: created.sessionId })
  assert.equal(getSessionPolicySnapshot(created.sessionId), undefined)

  const reopenStarted = new Promise<void>((resolve) => {
    reopenEntered = resolve
  })

  // Caller 1 opens WITHOUT policySnapshot; Caller 2 opens concurrently WITH policySnapshot v2 (auto).
  const open1 = client.request('session.open', { sessionId: created.sessionId })
  await reopenStarted
  const open2 = client.request('session.open', {
    sessionId: created.sessionId,
    policySnapshot: {
      version: 2,
      permissionMode: 'auto',
      projectRoot: projectDir,
      toolClassifications: {}
    }
  })
  await new Promise((resolve) => setTimeout(resolve, 15))
  releaseReopen()

  const [res1, res2] = await Promise.all([open1, open2])
  assert.deepEqual(res1, { sessionId: created.sessionId })
  assert.deepEqual(res2, { sessionId: created.sessionId })
  const applied = getSessionPolicySnapshot(created.sessionId)
  assert.equal(applied?.version, 2)
  assert.equal(applied?.permissionMode, 'auto')
})

test('Wave 2A #8 [P2]: malformed optional snapshot fields fail closed to unknown_policy instead of throwing TypeError', () => {
  const sessionId = 'ks-w2a8-malformed'
  activeSessionIds.push(sessionId)

  const malformedSnapshots: unknown[] = [
    { version: 1, permissionMode: 'auto', projectRoot: 123, toolClassifications: {} },
    { version: 1, permissionMode: 'auto', failClosedUnknownTools: 'bash', toolClassifications: {} },
    { version: 1, permissionMode: 'auto', failClosedUnknownTools: {}, toolClassifications: {} },
    { version: 1, permissionMode: 'auto', failClosedUnknownTools: [123], toolClassifications: {} },
    { version: 1, permissionMode: 'auto', outsideProjectGrants: {}, toolClassifications: {} },
    { version: 1, permissionMode: 'auto', outsideProjectGrants: [null], toolClassifications: {} },
    {
      version: 1,
      permissionMode: 'auto',
      outsideProjectGrants: [{ toolName: '*', directory: 42, readOnly: true }],
      toolClassifications: {}
    },
    {
      version: 1,
      permissionMode: 'auto',
      outsideProjectGrants: [{ toolName: '*', directory: '/external/data', readOnly: false }],
      toolClassifications: {}
    }
  ]

  for (const malformed of malformedSnapshots) {
    assert.deepEqual(
      decideToolPolicy(malformed as ToolPolicySnapshot, {
        toolName: 'read',
        input: { path: '/external/data/a.csv' },
        outsideProject: '/external/data/a.csv'
      }),
      {
        action: 'ask',
        kind: 'unknown_policy',
        reason: 'missing_or_invalid_policy_snapshot'
      }
    )
    assert.deepEqual(setSessionPolicySnapshot(sessionId, malformed), {
      accepted: false,
      version: 0,
      resolvedApprovalIds: []
    })
    assert.equal(installInheritedPolicySnapshot(sessionId, malformed), false)
  }
})
