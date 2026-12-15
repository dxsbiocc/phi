import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import {
  KERNEL_EVENT_APPROVAL_REQUESTED,
  KERNEL_EVENT_INTERACTION_CANCELLED,
  type JsonValue,
  type KernelEventFrame
} from '../src/shared/kernel-protocol'
import type { ToolPolicyCall, ToolPolicySnapshot } from '../src/shared/tool-policy'
import { KernelProtocolCore, type FrameTransport } from '../src/kernel/protocol'
import { createWorkerKernelAdapter } from '../src/kernel/worker'
import { BrowserTextVault } from '../src/main/agent/browser/browser-text-vault'
import { KernelProtocolClient } from '../src/main/agent/engine/kernel-client'
import { setWorkerOutbound, type WorkerOutbound } from '../src/main/agent/engine/in-process/ipc'
import { pendingToolApprovals } from '../src/main/agent/engine/in-process/state'
import {
  clearSessionPolicySnapshot,
  requestToolApproval,
  setSessionPolicySnapshot
} from '../src/main/agent/engine/in-process/tool-policy-store'
import {
  createBridgeToolApprovalExtension,
  createMainSessionExtensions,
  type PhiExtensionConfig,
  type PhiExtensionHost,
  type PhiExtensionToolPolicyDeniedReport
} from '../src/main/agent/engine/phi-extension'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import {
  appendSessionEvent,
  createPhiSession,
  listPhiSessions,
  readSessionEvents
} from '../src/main/agent/session/session-store'

const electronMockUrl = 'phi-test:tool-policy-deny-electron'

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
        export const BrowserWindow = {
          getFocusedWindow() { return null; },
          getAllWindows() { return []; }
        };
        export const app = {
          getPath() { return ${JSON.stringify(tmpdir())}; }
        };
        export const dialog = {};
      `
    }
  }
})

const { createApprovalExtension } = await import('../src/main/agent/tool-approval')

const tempDirs: string[] = []
const activeSessions: string[] = []
let savedPhiDir: string | undefined

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  setWorkerOutbound(undefined)
  pendingToolApprovals.clear()
  for (const sessionId of activeSessions.splice(0)) {
    clearSessionPolicySnapshot(sessionId)
  }
  if (savedPhiDir !== undefined) {
    if (savedPhiDir === '') delete process.env.PHI_DIR
    else process.env.PHI_DIR = savedPhiDir
    savedPhiDir = undefined
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

type ToolCallHook = (
  event: Record<string, unknown>,
  ctx: Record<string, unknown>
) => Promise<unknown> | unknown

function collectToolCallHooks(
  factories: ReadonlyArray<(pi: { on(name: string, fn: ToolCallHook): void }) => void>
): ToolCallHook[] {
  const hooks: ToolCallHook[] = []
  for (const factory of factories) {
    factory({
      on(name: string, fn: ToolCallHook) {
        if (name === 'tool_call') hooks.push(fn)
      }
    })
  }
  return hooks
}

function makeBaseHost(overrides: Partial<PhiExtensionHost> = {}): PhiExtensionHost {
  return {
    nextActionSuggestionsEnabled: async () => false,
    planModeActive: () => false,
    planExecuteModeActive: () => false,
    proposePlanSteps: async () => ({ content: [{ type: 'text', text: '' }] }),
    requestToolApproval: async () => {
      throw new Error('requestToolApproval should not be called on synchronous deny')
    },
    browserApprovalInput: (_toolCallId, input) => input,
    markBrowserTextDenied: () => undefined,
    fallbackReadiness: () => ({ allowed: true, failures: 0 }),
    environmentBinding: () => undefined,
    hostEnvironment: () => process.env,
    ...overrides
  }
}

function makeMemoryTransportPair(): [FrameTransport, FrameTransport] {
  const aListeners = new Set<(line: string) => void>()
  const bListeners = new Set<(line: string) => void>()
  const aClose = new Set<() => void>()
  const bClose = new Set<() => void>()
  let closed = false

  const closeBoth = (): void => {
    if (closed) return
    closed = true
    for (const fn of aClose) fn()
    for (const fn of bClose) fn()
  }

  const a: FrameTransport = {
    send(line) {
      if (closed) return
      queueMicrotask(() => {
        for (const fn of bListeners) fn(line)
      })
    },
    onLine(fn) {
      aListeners.add(fn)
    },
    onClose(fn) {
      aClose.add(fn)
    },
    close: closeBoth
  }
  const b: FrameTransport = {
    send(line) {
      if (closed) return
      queueMicrotask(() => {
        for (const fn of aListeners) fn(line)
      })
    },
    onLine(fn) {
      bListeners.add(fn)
    },
    onClose(fn) {
      bClose.add(fn)
    },
    close: closeBoth
  }
  return [a, b]
}

test('direct sync deny reports denial, blocks execution, marks browser vault denied, and never bypasses if reporter throws', async () => {
  const reports: PhiExtensionToolPolicyDeniedReport[] = []
  const deniedBrowserCalls: string[] = []
  let throwOnReport = false

  const config: PhiExtensionConfig = {
    sessionId: 'sess-sync-deny',
    cwd: makeTempDir('phi-sync-deny-'),
    useBrowserTextVault: true,
    enableToolApproval: true
  }
  const host = makeBaseHost({
    evaluateToolPolicy: (request) => ({
      decision: { action: 'deny', reason: 'blocked_by_org_policy' },
      policyVersion: 7,
      call: { toolName: request.toolName, input: (request.input as Record<string, unknown>) ?? {} }
    }),
    reportToolPolicyDenied: (report) => {
      reports.push(report)
      if (throwOnReport) throw new Error('telemetry sink exploded')
    },
    markBrowserTextDenied: (toolCallId) => {
      deniedBrowserCalls.push(toolCallId)
    }
  })

  const [hook] = collectToolCallHooks([createBridgeToolApprovalExtension(config, host) as never])
  const bashOutcome = await hook(
    { toolCallId: 'tc-bash-1', toolName: 'bash', input: { command: 'rm -rf /' } },
    {}
  )
  assert.deepEqual(bashOutcome, { block: true, reason: 'blocked_by_org_policy' })
  assert.equal(reports.length, 1)
  assert.equal(reports[0].toolCallId, 'tc-bash-1')
  assert.equal(reports[0].toolName, 'bash')
  assert.equal(reports[0].policyVersion, 7)
  assert.equal(reports[0].reason, 'blocked_by_org_policy')

  // Even when reportToolPolicyDenied throws, browser typeText MUST still block AND clear vault.
  throwOnReport = true
  const browserOutcome = await hook(
    {
      toolCallId: 'tc-browser-1',
      toolName: 'browser',
      input: { action: 'typeText', text: 'token', tabId: 't1' }
    },
    {}
  )
  assert.deepEqual(browserOutcome, { block: true, reason: 'blocked_by_org_policy' })
  assert.deepEqual(deniedBrowserCalls, ['tc-browser-1'])

  // Outside-project boundary synchronous deny also reports outsideProject and blocks even if reporter throws.
  const projectDir = makeTempDir('phi-boundary-deny-')
  const outsideFile = join(makeTempDir('phi-outside-deny-'), 'secret.txt')
  const boundaryReports: PhiExtensionToolPolicyDeniedReport[] = []
  const boundaryFactories = createMainSessionExtensions(
    {
      sessionId: 'sess-boundary-deny',
      cwd: projectDir,
      projectBound: true,
      enableToolApproval: false
    },
    makeBaseHost({
      evaluateToolPolicy: (request) => ({
        decision: { action: 'deny', reason: 'outside_project_forbidden' },
        policyVersion: 3,
        call: {
          toolName: request.toolName,
          input: (request.input as Record<string, unknown>) ?? {},
          ...(request.outsideProject ? { outsideProject: request.outsideProject } : {})
        }
      }),
      reportToolPolicyDenied: (report) => {
        boundaryReports.push(report)
        throw new Error('sink error must not allow outside read')
      }
    })
  )
  const boundaryHooks = collectToolCallHooks(boundaryFactories as never)
  let boundaryOutcome: unknown
  for (const fn of boundaryHooks) {
    const next = await fn(
      { toolCallId: 'tc-outside-1', toolName: 'read', input: { path: outsideFile } },
      {}
    )
    if (next !== undefined) {
      boundaryOutcome = next
      break
    }
  }
  assert.equal((boundaryOutcome as { block?: boolean } | undefined)?.block, true)
  assert.equal(boundaryReports.length, 1)
  assert.equal(boundaryReports[0].reason, 'outside_project_forbidden')
  assert.equal(boundaryReports[0].outsideProject, outsideFile)
  assert.equal(boundaryReports[0].policyVersion, 3)
})

test('live policy ask->deny resolves pending approvals even if outbound throws and emits policy_updated_deny', async () => {
  const sessionId = 'sess-live-deny'
  activeSessions.push(sessionId)

  const emitted: Array<{ name: string; payload: unknown; extra: Record<string, unknown> }> = []
  let throwOnSessionEvent = false
  const outbound: WorkerOutbound = {
    send: () => undefined,
    event: (name, payload, extra) => {
      if (name === 'sessionEvent' && throwOnSessionEvent) {
        throw new Error('outbound write failed')
      }
      emitted.push({ name, payload, extra })
    },
    hostRequest: async () => null
  }
  setWorkerOutbound(outbound)

  const policyCall: ToolPolicyCall = {
    toolName: 'bash',
    input: { command: 'echo sk-ant-secret12345678901234567890' }
  }
  const pending1 = requestToolApproval(
    sessionId,
    { toolCallId: 'tc-live-1', toolName: 'bash', input: policyCall.input },
    undefined,
    new BrowserTextVault(),
    { policyVersion: 1, policyReason: 'risky_tool', policyCall }
  )
  const approvalFrame = emitted.find((e) => e.name === 'toolApproval')
  assert.ok(approvalFrame)
  const approvalId = (approvalFrame.payload as { requestId: string }).requestId

  const snapshot: ToolPolicySnapshot = {
    version: 2,
    permissionMode: 'ask',
    projectRoot: '/tmp/project',
    toolClassifications: {}
  }
  const result = setSessionPolicySnapshot(sessionId, snapshot, {
    evaluateDecision: () => ({ action: 'deny', reason: 'policy_forbids_bash' })
  })

  assert.equal(result.accepted, true)
  assert.deepEqual(result.resolvedApprovalIds, [approvalId])
  assert.deepEqual(result.deniedApprovalIds, [approvalId])
  assert.deepEqual(await pending1, { block: true, reason: 'policy_forbids_bash' })

  const deniedEvent = emitted.find(
    (e) =>
      e.name === 'sessionEvent' && (e.payload as { type?: string }).type === 'tool_policy_denied'
  )
  assert.ok(deniedEvent)
  const payload = deniedEvent.payload as Record<string, unknown>
  assert.equal(payload.approvalId, approvalId)
  assert.equal(payload.toolCallId, 'tc-live-1')
  assert.equal(payload.toolName, 'bash')
  assert.equal(payload.reason, 'policy_forbids_bash')
  assert.equal(payload.policyVersion, 2)
  assert.equal(payload.fromPendingApproval, true)
  // Raw tool input secrets must never be placed on the wire event.
  assert.equal('input' in payload, false)

  // Verify outbound error during emitToolPolicyDenied never wedges pending approval resolution.
  const pending2 = requestToolApproval(
    sessionId,
    { toolCallId: 'tc-live-2', toolName: 'bash', input: { command: 'ls' } },
    undefined,
    undefined,
    { policyVersion: 2, policyReason: 'risky_tool', policyCall }
  )
  throwOnSessionEvent = true
  const result2 = setSessionPolicySnapshot(
    sessionId,
    { ...snapshot, version: 3 },
    { evaluateDecision: () => ({ action: 'deny', reason: 'still_forbidden' }) }
  )
  assert.equal(result2.accepted, true)
  assert.equal(result2.deniedApprovalIds?.length, 1)
  assert.deepEqual(await pending2, { block: true, reason: 'still_forbidden' })
})

test('Kernel adapter cancels pending approval with policy_updated_deny when session.policy.set returns deniedApprovalIds', async () => {
  const kernelSessionId = 'ks-policy-deny-cancel'
  const [clientTransport, serverTransport] = makeMemoryTransportPair()
  let receivedEvents: KernelEventFrame[] = []

  const adapter = createWorkerKernelAdapter({
    agentDir: makeTempDir('phi-agent-dir-'),
    callWorker: async (method) => {
      if (method === 'session.create') {
        return { sessionId: kernelSessionId, sessionFile: '/tmp/s.jsonl', messages: [] }
      }
      if (method === 'session.policy.set') {
        return {
          accepted: true,
          version: 2,
          resolvedApprovalIds: ['apr-deny-1', 'apr-allow-1'],
          deniedApprovalIds: ['apr-deny-1']
        }
      }
      return {}
    },
    readSessionState: async () => ({ sessionFile: '/tmp/s.jsonl', messages: [] }),
    abortSession: async () => undefined
  })

  const core = new KernelProtocolCore({
    kernelVersion: '1.0.0',
    ompVersion: '1.0.0',
    handlers: adapter.handlers
  })
  const unbind = adapter.bind(core)
  try {
    core.attachTransport(serverTransport, { trusted: true, connectionId: 'c1' })
    const client = new KernelProtocolClient(clientTransport)
    client.onEvent((frame) => receivedEvents.push(frame))
    await client.hello({ hostCapabilities: [] })
    const created = (await client.request('session.create', {
      cwd: '/tmp',
      model: { provider: 'openai', id: 'gpt-4.1' },
      sessionManager: { kind: 'memory' },
      enableToolApproval: true
    })) as { sessionId: string }
    const createdSessionId = created.sessionId
    await client.request('events.subscribe', { afterSeq: 0 })

    // Register two pending approvals on the core tracker.
    core.emitEvent(
      KERNEL_EVENT_APPROVAL_REQUESTED,
      { approvalId: 'apr-deny-1', toolCallId: 'tc-1', toolName: 'bash', input: {} },
      { sessionId: createdSessionId }
    )
    core.emitEvent(
      KERNEL_EVENT_APPROVAL_REQUESTED,
      { approvalId: 'apr-allow-1', toolCallId: 'tc-2', toolName: 'write', input: {} },
      { sessionId: createdSessionId }
    )
    receivedEvents = []

    const setResult = (await client.request(
      'session.policy.set',
      {
        snapshot: {
          version: 2,
          permissionMode: 'auto',
          projectRoot: '/tmp',
          toolClassifications: {}
        }
      },
      { sessionId: createdSessionId }
    )) as Record<string, JsonValue>
    assert.equal(setResult.accepted, true)

    await new Promise((resolve) => setTimeout(resolve, 20))
    const cancelled = receivedEvents
      .filter((f) => f.type === KERNEL_EVENT_INTERACTION_CANCELLED)
      .map((f) => f.payload as { id?: string; reason?: string })
    assert.deepEqual(
      cancelled.map((c) => ({ id: c.id, reason: c.reason })),
      [
        { id: 'apr-deny-1', reason: 'policy_updated_deny' },
        { id: 'apr-allow-1', reason: 'policy_updated_allow' }
      ]
    )
  } finally {
    unbind()
  }
})

test('Desktop createApprovalExtension maps policy_updated_deny abort to onApprovalResolved(false) without approval.respond, while user Stop still wins', async () => {
  const calls: string[] = []
  const userStopController = new AbortController()
  const extension = createApprovalExtension({
    signal: userStopController.signal,
    getWindow: () => null,
    getContext: () => ({ sessionId: 'phi-1', runId: 'run-1', cwd: '/tmp' }),
    onApprovalRequested: (req) => calls.push(`requested:${req.requestId}`),
    onApprovalResolved: (req, approved) => calls.push(`resolved:${req.requestId}:${approved}`),
    onApprovalCancelled: (req) => calls.push(`cancelled:${req.requestId}`)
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

  // Case 1: Kernel cancels with policy_updated_deny -> onApprovalResolved(false) + markCancelled()
  const ctxController1 = new AbortController()
  let markedCancelled1 = false
  const p1 = handler(
    {
      approvalId: 'apr-policy-deny-1',
      toolCallId: 'tc-1',
      toolName: 'bash',
      input: { command: 'rm -rf .' },
      policyVersion: 2,
      policyReason: 'risky_tool'
    },
    {
      signal: ctxController1.signal,
      markCancelled: () => {
        markedCancelled1 = true
      }
    }
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  ctxController1.abort(new Error('policy_updated_deny'))
  const r1 = await p1
  assert.equal(markedCancelled1, true)
  assert.deepEqual(r1, { block: true, reason: '操作被策略拒绝' })
  assert.deepEqual(calls, ['requested:apr-policy-deny-1', 'resolved:apr-policy-deny-1:false'])

  // Case 2: Both user Stop (options.signal) and ctx.signal abort -> user Stop wins (onApprovalCancelled)
  calls.length = 0
  const ctxController2 = new AbortController()
  const p2 = handler(
    {
      approvalId: 'apr-policy-deny-2',
      toolCallId: 'tc-2',
      toolName: 'bash',
      input: { command: 'ls' },
      policyVersion: 2,
      policyReason: 'risky_tool'
    },
    { signal: ctxController2.signal }
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  userStopController.abort(new Error('Stopped by user'))
  ctxController2.abort(new Error('policy_updated_deny'))
  const r2 = await p2
  assert.deepEqual(r2, { block: true, reason: '操作已取消' })
  assert.deepEqual(calls, ['requested:apr-policy-deny-2', 'cancelled:apr-policy-deny-2'])
})

test('Desktop persistSessionEvent + SessionRunnerRegistry records redacted approval_denied once and fails the run across retries, while isolating subagents and respecting user stop', async () => {
  savedPhiDir = process.env.PHI_DIR ?? ''
  const phiDir = makeTempDir('phi-deny-persist-')
  process.env.PHI_DIR = phiDir
  const cwd = makeTempDir('phi-deny-cwd-')

  const session = createPhiSession({
    kind: 'project',
    cwd,
    cwdRealPath: cwd,
    permissionMode: 'ask'
  })
  const phiSessionId = session.sessionId
  const registry = new SessionRunnerRegistry()

  const deps: SessionEventPersistenceDeps = {
    storage: {
      appendSessionEvent,
      persistToolOutput: () => ({
        outputPreview: '',
        outputBytes: 0,
        truncated: false
      }),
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

  const makePersistenceRun = (runId: string): SessionEventPersistenceRun => ({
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

  // 1. Direct synchronous deny writes single redacted approval_denied and fails run even after retry + normal assistant stop.
  const run1State = makePersistenceRun('run-sync-deny-1')
  const run1 = registry.startRun({
    sessionId: phiSessionId,
    runId: run1State.runId,
    getRecordedFailure: () =>
      run1State.cancelled
        ? undefined
        : (run1State.policyDeniedFailureMessage ?? run1State.recordedFailureMessage),
    execute: async () => {
      // Subagent denial must NOT pollute parent run or append main-run approval_denied.
      const subagentForwarded = persistSessionEvent(
        run1State,
        {
          type: 'tool_policy_denied',
          agentRunId: 'agent-child-1',
          toolCallId: 'tc-child-1',
          toolName: 'bash',
          reason: 'child denied'
        },
        deps
      )
      assert.equal(subagentForwarded.type, 'tool_policy_denied')
      assert.equal(run1State.policyDeniedFailureMessage, undefined)

      // Main-run direct sync deny with embedded secret token.
      const forwarded1 = persistSessionEvent(
        run1State,
        {
          type: 'tool_policy_denied',
          toolCallId: 'tc-main-1',
          toolName: 'bash',
          policyVersion: 4,
          reason: 'Denied with token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456'
        },
        deps
      )
      assert.equal(forwarded1.source, 'phi')
      assert.equal(forwarded1.type, 'approval_denied')
      assert.equal(forwarded1.approvalId, 'policy-deny:tc-main-1')
      assert.equal(forwarded1.policyDenied, true)
      assert.doesNotMatch(String(forwarded1.summary), /sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456/)

      // Duplicate replay of same toolCallId must NOT append a second approval_denied.
      const forwardedDup = persistSessionEvent(
        run1State,
        {
          type: 'tool_policy_denied',
          toolCallId: 'tc-main-1',
          toolName: 'bash',
          policyVersion: 4,
          reason: 'Denied again'
        },
        deps
      )
      assert.equal(forwardedDup.type, 'tool_policy_denied')

      // Subsequent auto_retry_end(success: true) and normal assistant message_end must NOT clear failure.
      persistSessionEvent(run1State, { type: 'auto_retry_end', success: true }, deps)
      persistSessionEvent(
        run1State,
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Understood.' }],
            stopReason: 'stop'
          }
        },
        deps
      )
      assert.ok(run1State.policyDeniedFailureMessage)
      assert.equal(run1State.recordedFailureMessage, run1State.policyDeniedFailureMessage)
      assert.equal(run1State.finalDeliverablePaths, undefined)
    }
  })
  await run1.done

  const run1Events = readSessionEvents(phiSessionId).filter((e) => e.runId === run1State.runId)
  assert.deepEqual(
    run1Events.map((e) => e.type),
    ['run_started', 'approval_denied', 'assistant_message_finalized', 'run_failed']
  )
  const manifestAfterRun1 = listPhiSessions().find((m) => m.sessionId === phiSessionId)
  assert.equal(manifestAfterRun1?.status, 'failed')
  assert.equal(manifestAfterRun1?.lastRunOutcome, 'failed')

  // 2. Live transition fromPendingApproval: true does NOT double-write approval_denied, but still fails the run.
  const run2State = makePersistenceRun('run-pending-deny-2')
  const run2 = registry.startRun({
    sessionId: phiSessionId,
    runId: run2State.runId,
    getRecordedFailure: () =>
      run2State.cancelled
        ? undefined
        : (run2State.policyDeniedFailureMessage ?? run2State.recordedFailureMessage),
    execute: async () => {
      registry.markNeedsApproval(phiSessionId, 'apr-live-2', {
        toolName: 'write',
        summary: 'write trace.md',
        runId: run2State.runId
      })
      // Simulates tool-approval.ts receiving policy_updated_deny -> onApprovalResolved(false)
      registry.markApprovalDenied(phiSessionId, 'apr-live-2', { runId: run2State.runId })
      // Simulates Worker tool_policy_denied with fromPendingApproval: true
      const forwarded = persistSessionEvent(
        run2State,
        {
          type: 'tool_policy_denied',
          approvalId: 'apr-live-2',
          toolCallId: 'tc-live-2',
          toolName: 'write',
          reason: 'policy_changed_to_deny',
          fromPendingApproval: true
        },
        deps
      )
      assert.equal(forwarded.type, 'tool_policy_denied')
      assert.equal(run2State.policyDeniedFailureMessage, 'policy_changed_to_deny')
    }
  })
  await run2.done

  const run2Events = readSessionEvents(phiSessionId).filter((e) => e.runId === run2State.runId)
  assert.deepEqual(
    run2Events.map((e) => e.type),
    ['run_started', 'approval_requested', 'approval_denied', 'run_failed']
  )

  // 3. Explicit user stop after policy denial still settles as run_interrupted / stopped.
  const run3State = makePersistenceRun('run-stop-after-deny-3')
  const run3 = registry.startRun({
    sessionId: phiSessionId,
    runId: run3State.runId,
    getRecordedFailure: () =>
      run3State.cancelled
        ? undefined
        : (run3State.policyDeniedFailureMessage ?? run3State.recordedFailureMessage),
    wasInterrupted: () => Boolean(run3State.cancelled),
    execute: async () => {
      persistSessionEvent(
        run3State,
        {
          type: 'tool_policy_denied',
          toolCallId: 'tc-stop-3',
          toolName: 'bash',
          reason: 'denied'
        },
        deps
      )
      run3State.cancelled = true
      registry.stopRun(phiSessionId)
    }
  })
  await run3.done
  const run3Events = readSessionEvents(phiSessionId).filter((e) => e.runId === run3State.runId)
  assert.deepEqual(
    run3Events.map((e) => e.type),
    ['run_started', 'approval_denied', 'run_interrupted']
  )
  assert.equal(run3.outcome, 'stopped')
})

test('hard_deny policy rejections propagate risk summary and guidance instead of bare reason codes', async () => {
  const reports: PhiExtensionToolPolicyDeniedReport[] = []
  const projectDir = makeTempDir('phi-hard-deny-diag-')
  const config: PhiExtensionConfig = {
    sessionId: 'sess-hard-deny-diag',
    cwd: projectDir,
    agentDir: makeTempDir('phi-hard-deny-agent-'),
    projectBound: true,
    enableToolApproval: true,
    useBrowserTextVault: false,
    phiAgents: []
  }
  const targetPath = '/etc/hosts'
  const host = makeBaseHost({
    evaluateToolPolicy: (request) => ({
      decision: { action: 'deny', reason: 'protected_write' },
      policyVersion: 3,
      call: {
        toolName: request.toolName,
        input: (request.input as Record<string, unknown>) ?? {},
        risk: {
          level: 'hard_deny',
          reasons: ['protected_write'],
          summary: `Protected path write: ${targetPath}`,
          targetPath
        }
      }
    }),
    reportToolPolicyDenied: (report) => {
      reports.push(report)
    }
  })

  const [bridgeHook] = collectToolCallHooks([
    createBridgeToolApprovalExtension(config, host) as never
  ])
  const bridgeOutcome = (await bridgeHook(
    { toolCallId: 'tc-hd-1', toolName: 'bash', input: { command: `echo x > ${targetPath}` } },
    {}
  )) as { block: boolean; reason: string }
  assert.equal(bridgeOutcome.block, true)
  assert.match(bridgeOutcome.reason, /Policy denied \(protected_write\)/)
  assert.match(bridgeOutcome.reason, /Protected path write: \/etc\/hosts/)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].reason, bridgeOutcome.reason)

  // Also verify outside-project boundary path propagates the formatted reason.
  const mainHooks = collectToolCallHooks(createMainSessionExtensions(config, host) as never[])
  let boundaryOutcome: { block: boolean; reason: string } | undefined
  for (const hook of mainHooks) {
    const res = await hook(
      { toolCallId: 'tc-hd-2', toolName: 'bash', input: { command: `echo x > ${targetPath}` } },
      {}
    )
    if (res && typeof res === 'object' && 'block' in res) {
      boundaryOutcome = res as { block: boolean; reason: string }
      break
    }
  }
  assert.ok(boundaryOutcome?.block)
  assert.match(boundaryOutcome.reason, /Policy denied \(protected_write\)/)
  assert.match(boundaryOutcome.reason, /Protected path write: \/etc\/hosts/)
  assert.equal(reports.length, 2)
  assert.equal(reports[1].reason, boundaryOutcome.reason)
})
