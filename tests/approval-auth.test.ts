import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { planModeToolDecision } from '../src/main/agent/engine/phi-extension'

const electronMockUrl = 'phi-test:electron'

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
        const state = {
          focusedWindow: null,
          windows: [],
          openedUrls: []
        };

        export const BrowserWindow = {
          getFocusedWindow() {
            return state.focusedWindow;
          },
          getAllWindows() {
            return state.windows;
          }
        };

        export const shell = {
          openExternal(url) {
            state.openedUrls.push(url);
            return Promise.resolve();
          }
        };

        export const __electronMock = {
          state,
          reset() {
            state.focusedWindow = null;
            state.windows = [];
            state.openedUrls = [];
          },
          setFocusedWindow(window) {
            state.focusedWindow = window;
          },
          setWindows(windows) {
            state.windows = windows;
          }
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

type AuthPromptLike =
  | {
      type: 'text' | 'secret' | 'manual_code'
      message: string
      placeholder?: string
      signal?: AbortSignal
    }
  | {
      type: 'select'
      message: string
      options: ReadonlyArray<{ id: string; label: string; description?: string }>
      signal?: AbortSignal
    }

type AuthInteractionLike = {
  signal?: AbortSignal
  prompt(prompt: AuthPromptLike): Promise<string>
  notify(event: unknown): void
}

type ToolHandler = (
  event: {
    toolName: string
    input: Record<string, unknown>
    toolCallId?: string
    agentRunId?: string
  },
  ctx: { signal?: AbortSignal }
) => Promise<unknown>

class FakeWebContents extends EventEmitter {
  destroyed = false
  sendThrows = false
  readonly sent: Array<{ channel: string; payload: unknown }> = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    if (this.sendThrows) {
      throw new Error('send failed')
    }
    this.sent.push({ channel, payload })
  }

  destroy(): void {
    this.destroyed = true
    this.emit('destroyed')
  }

  renderProcessGone(): void {
    this.emit('render-process-gone')
  }

  navigate(isInPlace = false, isMainFrame = true): void {
    this.emit('did-start-navigation', {}, 'app://renderer', isInPlace, isMainFrame)
  }
}

class FakeWindow extends EventEmitter {
  destroyed = false
  minimized = false
  restoreCount = 0
  showCount = 0
  focusCount = 0
  readonly webContents = new FakeWebContents()

  isDestroyed(): boolean {
    return this.destroyed
  }

  isMinimized(): boolean {
    return this.minimized
  }

  restore(): void {
    this.minimized = false
    this.restoreCount += 1
  }

  show(): void {
    this.showCount += 1
  }

  focus(): void {
    this.focusCount += 1
  }

  close(): void {
    this.destroyed = true
    this.emit('closed')
  }
}

const { __electronMock } = (await import('electron')) as unknown as {
  __electronMock: ElectronMock
}
const { AuthManager } = await import('../src/main/agent/auth-manager')
const {
  bashApprovalDigest,
  editApprovalDigest,
  writeApprovalDigest,
  cancelToolApprovals,
  createApprovalExtension,
  requestToolApproval,
  requestRuntimeToolApproval,
  resolveToolApproval,
  showPendingApprovals,
  TOOL_DENIED_REASON
} = await import('../src/main/agent/tool-approval')

async function registerApprovalHandler(signal?: AbortSignal): Promise<ToolHandler> {
  let handler: ToolHandler | undefined
  const extension = createApprovalExtension({ signal })

  if (typeof extension === 'function') {
    await extension({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  } else {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }

  assert.ok(handler)
  return handler
}

function createRuntime(login: (interaction: AuthInteractionLike) => Promise<unknown>): unknown {
  return {
    async login(
      _providerId: string,
      _type: string,
      interaction: AuthInteractionLike
    ): Promise<unknown> {
      return login(interaction)
    },
    getProviders(): unknown[] {
      return []
    },
    async listCredentials(): Promise<unknown[]> {
      return []
    }
  }
}

afterEach(() => {
  cancelToolApprovals()
  __electronMock.reset()
})

test('tool approval resolves and cleans up accepted requests', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const handler = await registerApprovalHandler()

  const pending = handler({ toolName: 'bash', input: { command: 'npm test' } }, {})
  assert.equal(window.webContents.sent.length, 1)
  assert.equal(window.listenerCount('closed'), 1)

  const request = window.webContents.sent[0].payload as { requestId: string }
  resolveToolApproval(request.requestId, true, window.webContents)

  assert.equal(await pending, undefined)
  assert.equal(window.listenerCount('closed'), 0)
  assert.equal(window.webContents.listenerCount('did-start-navigation'), 0)
  resolveToolApproval(request.requestId, false, window.webContents)
})

test('imperative browser approval binds the trusted renderer and exposes only safe metadata', async () => {
  const window = new FakeWindow()
  const pending = requestToolApproval({
    getWindow: () => window as never,
    context: {
      sessionId: 'phi-1',
      runId: 'run-1',
      cwd: '/project'
    },
    toolCallId: 'tool-1',
    browser: {
      origin: 'https://example.test',
      action: 'typeText',
      consequence: 'write',
      reason: 'external_origin'
    }
  })
  const request = window.webContents.sent[0]?.payload as {
    requestId: string
    summary: string
    browser: Record<string, unknown>
  }
  assert.deepEqual(request.browser, {
    origin: 'https://example.test',
    action: 'typeText',
    consequence: 'write',
    reason: 'external_origin'
  })
  assert.doesNotMatch(JSON.stringify(request), /query|typed|descriptor|fingerprint/i)

  assert.equal(resolveToolApproval(request.requestId, true, new FakeWebContents()), false)
  assert.equal(
    resolveToolApproval(request.requestId, 'false' as unknown as boolean, window.webContents),
    false
  )
  assert.equal(resolveToolApproval(request.requestId, true, window.webContents), true)
  assert.equal(await pending, 'approved')
  assert.equal(resolveToolApproval(request.requestId, true, window.webContents), false)
})

test('imperative approval id collision fails closed without replacing the first request', async () => {
  const window = new FakeWindow()
  const base = {
    getWindow: () => window as never,
    requestId: () => 'fixed-id',
    context: { sessionId: 'phi-1', runId: 'run-1', cwd: '/project' },
    browser: {
      origin: 'https://example.test',
      action: 'scroll' as const,
      consequence: 'read' as const,
      reason: 'external_origin' as const
    }
  }
  const first = requestToolApproval({ ...base, toolCallId: 'tool-1' })
  const second = requestToolApproval({ ...base, toolCallId: 'tool-2' })
  assert.equal(await second, 'cancelled')
  assert.equal(resolveToolApproval('fixed-id', true, window.webContents), true)
  assert.equal(await first, 'approved')
})

test('scoped cancellation stops one run approval without disturbing another session', async () => {
  const window = new FakeWindow()
  const browser = {
    origin: 'https://example.test',
    action: 'scroll' as const,
    consequence: 'read' as const,
    reason: 'external_origin' as const
  }
  const approvalA = requestToolApproval({
    getWindow: () => window as never,
    context: { sessionId: 'phi-a', runId: 'run-a', cwd: '/project-a' },
    toolCallId: 'tool-a',
    browser
  })
  const approvalB = requestToolApproval({
    getWindow: () => window as never,
    context: { sessionId: 'phi-b', runId: 'run-b', cwd: '/project-b' },
    toolCallId: 'tool-b',
    browser
  })
  const [requestA, requestB] = window.webContents.sent.map(
    (entry) => entry.payload as { requestId: string }
  )
  const cancelled = cancelToolApprovals({ sessionId: 'phi-a', runId: 'run-a' })
  assert.deepEqual(
    cancelled.map((request) => request.requestId),
    [requestA.requestId]
  )
  assert.equal(await approvalA, 'cancelled')
  assert.equal(resolveToolApproval(requestB.requestId, true, window.webContents), true)
  assert.equal(await approvalB, 'approved')
})

test('Composio execution needs approval while discovery remains read-only', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const handler = await registerApprovalHandler()

  assert.equal(
    await handler({ toolName: 'mcp__composio_search_tools', input: { query: 'gmail' } }, {}),
    undefined
  )
  assert.equal(window.webContents.sent.length, 0)

  const pending = handler(
    { toolName: 'mcp__composio_multi_execute_tool', input: { tools: ['GMAIL_SEND_EMAIL'] } },
    {}
  )
  const request = window.webContents.sent[0].payload as { requestId: string; toolName: string }
  assert.equal(request.toolName, 'mcp__composio_multi_execute_tool')
  resolveToolApproval(request.requestId, false, window.webContents)
  assert.deepEqual(await pending, { block: true, reason: TOOL_DENIED_REASON })
})

test('eval runs code, so it needs approval like bash and shows the code', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const handler = await registerApprovalHandler()

  const pending = handler(
    { toolName: 'eval', input: { language: 'py', code: "open('a.txt', 'w').write('hi')" } },
    {}
  )
  const request = window.webContents.sent[0].payload as {
    requestId: string
    toolName: string
    summary: string
  }
  assert.equal(request.toolName, 'eval')
  assert.equal(request.summary, "py\nopen('a.txt', 'w').write('hi')")
  resolveToolApproval(request.requestId, false, window.webContents)
  assert.deepEqual(await pending, { block: true, reason: TOOL_DENIED_REASON })
})

test('plan drafts and proposal writes use the session sandbox without a second approval', async () => {
  const handler = await registerApprovalHandler()
  assert.equal(
    await handler(
      { toolName: 'write', input: { path: 'local://analysis-plan.md', content: '# Plan' } },
      {}
    ),
    undefined
  )
  assert.equal(
    await handler({ toolName: 'edit', input: { path: 'local://analysis-plan.md' } }, {}),
    undefined
  )
  assert.equal(
    await handler({ toolName: 'edit', input: { path: '[local://analysis-plan.md#ABCD]' } }, {}),
    undefined
  )
  assert.equal(
    await handler({ toolName: 'write', input: { path: 'xd://propose', content: 'analysis' } }, {}),
    undefined
  )
  // A project write still asks: it waits for a window and is answered there.
  const projectWrite = handler({ toolName: 'write', input: { path: '/project/result.txt' } }, {})
  const window = new FakeWindow()
  showPendingApprovals(window as never)
  const request = window.webContents.sent[0].payload as { requestId: string }
  resolveToolApproval(request.requestId, false, window.webContents)
  assert.deepEqual(await projectWrite, { block: true, reason: TOOL_DENIED_REASON })
})

test('remote Bash approval shows host, pinned cwd, scope warning and exact command', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  let handler: ToolHandler | undefined
  const extension = createApprovalExtension({
    getContext: () => ({
      sessionId: 'phi-remote',
      runId: 'run-1',
      cwd: 'ssh://cluster-a/data/project',
      projectName: 'Cluster project',
      scopeNote: 'SSH cluster-a · cwd /data/project；Shell 命令可访问项目目录之外。'
    })
  })
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)
  const pending = handler(
    {
      toolName: 'bash',
      toolCallId: 'tool-1',
      input: { command: 'printf marker', env: { TOKEN: 'private-value' }, timeout: 30 }
    },
    {}
  )
  const request = window.webContents.sent[0].payload as {
    requestId: string
    toolCallId: string
    command: string
    approvalDigest: string
    cwd: string
    summary: string
  }
  assert.equal(request.toolCallId, 'tool-1')
  assert.equal(request.command, 'printf marker')
  assert.equal(
    request.approvalDigest,
    bashApprovalDigest({ command: 'printf marker', env: { TOKEN: 'private-value' }, timeout: 30 })
  )
  assert.equal(request.cwd, 'ssh://cluster-a/data/project')
  assert.match(request.summary, /Shell 命令可访问项目目录之外/)
  assert.match(request.summary, /printf marker/)
  assert.match(request.summary, /env keys: TOKEN/)
  assert.doesNotMatch(request.summary, /private-value/)
  resolveToolApproval(request.requestId, false, window.webContents)
  await pending
})

test('Bash approval digest binds environment and timeout independent of env key order', () => {
  const approved = bashApprovalDigest({ command: 'echo ok', env: { B: '2', A: '1' }, timeout: 30 })
  assert.equal(
    approved,
    bashApprovalDigest({ command: 'echo ok', env: { A: '1', B: '2' }, timeout: 30 })
  )
  assert.notEqual(
    approved,
    bashApprovalDigest({ command: 'echo ok', env: { A: 'changed', B: '2' }, timeout: 30 })
  )
  assert.notEqual(
    approved,
    bashApprovalDigest({ command: 'echo ok', env: { A: '1', B: '2' }, timeout: 60 })
  )
})

test('remote write approval shows host and path while binding exact content', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  let handler: ToolHandler | undefined
  const extension = createApprovalExtension({
    getContext: () => ({
      sessionId: 'phi-remote',
      runId: 'run-1',
      cwd: 'ssh://cluster-a/data/project',
      writeScopeNote: 'SSH cluster-a · 项目 /data/project；仅创建新文件，不覆盖已有目标。'
    })
  })
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)
  const pending = handler(
    {
      toolName: 'write',
      toolCallId: 'tool-write',
      input: { path: 'new.txt', content: 'private file content' }
    },
    {}
  )
  const request = window.webContents.sent[0].payload as {
    requestId: string
    approvalDigest: string
    summary: string
    cwd: string
  }
  assert.equal(request.cwd, 'ssh://cluster-a/data/project')
  assert.match(request.summary, /cluster-a/)
  assert.match(request.summary, /new\.txt/)
  assert.doesNotMatch(request.summary, /private file content/)
  assert.equal(
    request.approvalDigest,
    writeApprovalDigest({ path: 'new.txt', content: 'private file content' })
  )
  assert.notEqual(
    request.approvalDigest,
    writeApprovalDigest({ path: 'new.txt', content: 'changed' })
  )
  resolveToolApproval(request.requestId, false, window.webContents)
  await pending
})

test('remote edit approval binds old/new text without showing file content', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  let handler: ToolHandler | undefined
  const extension = createApprovalExtension({
    getContext: () => ({
      sessionId: 'phi-remote',
      runId: 'run-1',
      cwd: 'ssh://cluster-a/data/project',
      writeScopeNote: 'SSH cluster-a · 项目 /data/project；修改已读取且未变化的文件。'
    })
  })
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)
  const input = { path: 'existing.txt', old_string: 'private old', new_string: 'private new' }
  const pending = handler(
    { toolName: 'edit', toolCallId: 'tool-edit', agentRunId: 'wrapper-run-1', input },
    {}
  )
  const request = window.webContents.sent[0].payload as {
    requestId: string
    agentRunId?: string
    approvalDigest: string
    summary: string
    cwd: string
  }
  assert.match(request.summary, /cluster-a/)
  assert.equal(request.agentRunId, 'wrapper-run-1')
  assert.match(request.summary, /existing\.txt/)
  assert.doesNotMatch(request.summary, /private old|private new/)
  assert.equal(request.approvalDigest, editApprovalDigest(input))
  assert.notEqual(request.approvalDigest, editApprovalDigest({ ...input, new_string: 'changed' }))
  resolveToolApproval(request.requestId, false, window.webContents)
  await pending
})

test('a remote approval hook follows the current ask/auto/full policy without session recreation', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  let ask = false
  let handler: ToolHandler | undefined
  const extension = createApprovalExtension({ shouldGate: () => ask })
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)
  assert.equal(
    await handler({ toolName: 'write', input: { path: 'note.txt', content: 'safe' } }, {}),
    undefined
  )
  assert.equal(window.webContents.sent.length, 0)
  ask = true
  const pending = handler({ toolName: 'write', input: { path: 'note.txt', content: 'safe' } }, {})
  assert.equal(window.webContents.sent.length, 1)
  const request = window.webContents.sent[0].payload as { requestId: string }
  resolveToolApproval(request.requestId, false, window.webContents)
  assert.deepEqual(await pending, { block: true, reason: TOOL_DENIED_REASON })
})

test('tool approval cancellation denies pending requests and ignores late responses', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const handler = await registerApprovalHandler()

  const pending = handler({ toolName: 'edit', input: { path: '/tmp/file' } }, {})
  const request = window.webContents.sent[0].payload as { requestId: string }

  cancelToolApprovals()
  assert.deepEqual(await pending, { block: true, reason: TOOL_DENIED_REASON })
  assert.equal(window.listenerCount('closed'), 0)

  resolveToolApproval(request.requestId, true, window.webContents)
})

test('aborted tool approval scopes deny late tool calls without creating requests', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const controller = new AbortController()
  controller.abort()
  const handler = await registerApprovalHandler(controller.signal)

  const result = await handler({ toolName: 'write', input: { path: '/tmp/file' } }, {})

  assert.deepEqual(result, { block: true, reason: '操作已取消' })
  assert.equal(window.webContents.sent.length, 0)
})

test('with no window open, an approval waits and the next window receives it', async () => {
  const fallbackWindow = new FakeWindow()
  __electronMock.setFocusedWindow(fallbackWindow)
  let handler: ToolHandler | undefined
  const extension = createApprovalExtension({ getWindow: () => null })

  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }

  assert.ok(handler)
  const pending = handler({ toolName: 'bash', input: { command: 'date' } }, {})
  assert.equal(fallbackWindow.webContents.sent.length, 0, 'no fallback to another window')

  const reopened = new FakeWindow()
  showPendingApprovals(reopened as never)
  const request = reopened.webContents.sent[0].payload as { requestId: string }
  assert.equal(resolveToolApproval(request.requestId, true, reopened.webContents), true)
  assert.equal(await pending, undefined)
})

test('losing the window keeps an approval for the next window, which alone may answer', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const handler = await registerApprovalHandler()

  let settled = false
  const pending = handler({ toolName: 'bash', input: { command: 'date' } }, {}).finally(() => {
    settled = true
  })
  const request = window.webContents.sent[0].payload as { requestId: string }
  window.webContents.navigate(true, true)
  assert.equal(window.webContents.listenerCount('did-start-navigation'), 1)
  window.close()
  await Promise.resolve()
  assert.equal(settled, false, 'the run keeps waiting')
  assert.equal(window.listenerCount('closed'), 0)
  assert.equal(window.webContents.listenerCount('did-start-navigation'), 0)
  assert.equal(resolveToolApproval(request.requestId, true, window.webContents), false)

  const reopened = new FakeWindow()
  showPendingApprovals(reopened as never)
  assert.equal(resolveToolApproval(request.requestId, false, reopened.webContents), true)
  assert.deepEqual(await pending, { block: true, reason: TOOL_DENIED_REASON })
  assert.equal(reopened.listenerCount('closed'), 0)
})

test('a failed delivery leaves the approval waiting for a window that can show it', async () => {
  const brokenWindow = new FakeWindow()
  brokenWindow.webContents.sendThrows = true
  __electronMock.setFocusedWindow(brokenWindow)
  const handler = await registerApprovalHandler()

  const pending = handler({ toolName: 'bash', input: { command: 'date' } }, {})
  assert.equal(brokenWindow.listenerCount('closed'), 0)

  const working = new FakeWindow()
  showPendingApprovals(working as never)
  const request = working.webContents.sent[0].payload as { requestId: string }
  resolveToolApproval(request.requestId, true, working.webContents)
  assert.equal(await pending, undefined)
})

test('auth prompt resolves normally through the renderer response', async () => {
  const window = new FakeWindow()
  const state: { manager?: InstanceType<typeof AuthManager> } = {}
  __electronMock.setFocusedWindow(window)
  const manager = new AuthManager(
    Promise.resolve(
      createRuntime(async (interaction) => {
        const prompt = interaction.prompt({ type: 'text', message: 'API key' })
        const event = window.webContents.sent[0].payload as {
          requestId: string
          prompt: { signal?: AbortSignal }
        }
        assert.equal('signal' in event.prompt, false)
        await state.manager?.resolveInteraction(event.requestId, 'secret')
        assert.equal(await prompt, 'secret')
        return { type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 60000 }
      })
    ) as ConstructorParameters<typeof AuthManager>[0]
  )
  state.manager = manager

  window.minimized = true
  assert.deepEqual(await manager.loginOAuth('provider'), [])
  assert.equal(window.listenerCount('closed'), 0)
  assert.equal(window.restoreCount, 1)
  assert.equal(window.showCount, 1)
  assert.equal(window.focusCount, 1)
})

test('auth prompt abort rejects and cleans up stale renderer responses', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const controller = new AbortController()
  let requestId = ''
  const manager = new AuthManager(
    Promise.resolve(
      createRuntime(async (interaction) => {
        const prompt = interaction.prompt({
          type: 'manual_code',
          message: 'Paste code',
          signal: controller.signal
        })
        requestId = (window.webContents.sent[0].payload as { requestId: string }).requestId
        controller.abort()
        await prompt
      })
    ) as ConstructorParameters<typeof AuthManager>[0]
  )

  await assert.rejects(() => manager.loginOAuth('provider'), /cancelled/)
  assert.equal(window.listenerCount('closed'), 0)
  assert.equal(window.focusCount, 0)
  await manager.resolveInteraction(requestId, 'late')
})

test('auth prompt renderer death rejects and aborts the login interaction signal', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  let requestId = ''
  let loginSignal: AbortSignal | undefined
  const manager = new AuthManager(
    Promise.resolve(
      createRuntime(async (interaction) => {
        loginSignal = interaction.signal
        const prompt = interaction.prompt({ type: 'text', message: 'Code' })
        requestId = (window.webContents.sent[0].payload as { requestId: string }).requestId
        window.webContents.renderProcessGone()
        await prompt
      })
    ) as ConstructorParameters<typeof AuthManager>[0]
  )

  await assert.rejects(() => manager.loginOAuth('provider'), /window was closed/)
  assert.equal(loginSignal?.aborted, true)
  assert.equal(window.listenerCount('closed'), 0)
  assert.equal(window.webContents.listenerCount('render-process-gone'), 0)
  await manager.resolveInteraction(requestId, 'late')
})

test('cancelling a provider login rejects its pending prompt and allows another login', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  const prompted = Promise.withResolvers<void>()
  const manager = new AuthManager(
    Promise.resolve(
      createRuntime(async (interaction) => {
        if (window.webContents.sent.length > 0) return
        const prompt = interaction.prompt({ type: 'manual_code', message: 'Paste code' })
        prompted.resolve()
        await prompt
      })
    ) as ConstructorParameters<typeof AuthManager>[0]
  )

  const login = manager.loginOAuth('provider', 'cancelled-attempt')
  await prompted.promise
  manager.cancelOAuth('cancelled-attempt')
  await assert.rejects(login, /cancelled/)
  assert.equal(window.listenerCount('closed'), 0)
  assert.deepEqual(await manager.loginOAuth('another-provider'), [])
})

test('classifyTool gates exec and write skill tools and leaves read alone', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  let handler: ToolHandler | undefined
  const extension = createApprovalExtension({
    classifyTool: (toolName) => {
      if (toolName === 'skill_run') return 'exec'
      if (toolName === 'plot_save') return 'write'
      if (toolName === 'plot_read') return 'read'
      return undefined
    }
  })
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)

  const readBefore = window.webContents.sent.length
  assert.equal(await handler({ toolName: 'plot_read', input: { src: 'a.txt' } }, {}), undefined)
  assert.equal(await handler({ toolName: 'grep', input: { pattern: 'x' } }, {}), undefined)
  assert.equal(window.webContents.sent.length, readBefore)

  const controller = new AbortController()
  const pending = handler(
    {
      toolName: 'skill_run',
      input: { skill: 'echo', script: 'run.py', args: ['--limit', '2'] }
    },
    { signal: controller.signal }
  )
  const request = window.webContents.sent.at(-1)?.payload as { requestId: string; summary: string }
  assert.equal(request.summary, 'echo/run.py --limit 2')
  controller.abort()
  assert.deepEqual(await pending, { block: true, reason: '操作已取消' })

  const writePending = handler({ toolName: 'plot_save', input: { dest: 'out.txt' } }, {})
  const writeRequest = window.webContents.sent.at(-1)?.payload as {
    requestId: string
    summary: string
  }
  assert.equal(writeRequest.summary, JSON.stringify({ dest: 'out.txt' }))
  resolveToolApproval(writeRequest.requestId, false, window.webContents)
  assert.deepEqual(await writePending, { block: true, reason: TOOL_DENIED_REASON })

  const bashPending = handler({ toolName: 'bash', input: { command: 'date' } }, {})
  const bashRequest = window.webContents.sent.at(-1)?.payload as {
    requestId: string
    summary: string
  }
  assert.match(bashRequest.summary, /date/)
  resolveToolApproval(bashRequest.requestId, true, window.webContents)
  assert.equal(await bashPending, undefined)
})

test('plan mode blocks skill_run and script tools', () => {
  const skillRun = planModeToolDecision(true, 'skill_run', { skill: 'echo', script: 'run.py' })
  const scriptTool = planModeToolDecision(true, 'plot_save', { dest: 'out.txt' })
  assert.equal(skillRun.allowed, false)
  assert.equal(scriptTool.allowed, false)
  assert.match(skillRun.reason ?? '', /计划评审前/)
  assert.equal(
    planModeToolDecision(false, 'skill_run', { skill: 'echo', script: 'run.py' }).allowed,
    true
  )
})

test('RPC approval preserves the background session identity and rejects foreign or late responses', async () => {
  const window = new FakeWindow()
  const focused = new FakeWindow()
  __electronMock.setFocusedWindow(focused)
  const controller = new AbortController()
  const request = {
    requestId: 'rpc-native-1',
    sessionId: 'background-session',
    runId: 'background-run',
    toolCallId: 'native-call',
    toolName: 'bash',
    command: 'echo bounded',
    cwd: '/server/project',
    summary: 'echo bounded'
  }
  const pending = requestRuntimeToolApproval(request, controller.signal, () => window as never)
  assert.equal(focused.webContents.sent.length, 0)
  assert.deepEqual(window.webContents.sent[0].payload, request)
  assert.equal(resolveToolApproval(request.requestId, true, focused.webContents), false)
  controller.abort()
  assert.equal(await pending, 'cancelled')
  assert.equal(resolveToolApproval(request.requestId, true, window.webContents), false)
  assert.equal(window.listenerCount('closed'), 0)
  assert.equal(window.webContents.listenerCount('destroyed'), 0)
})

test('RPC approval uses the existing native decision UI and survives window loss', async () => {
  const window = new FakeWindow()
  const request = {
    requestId: 'rpc-native-2',
    sessionId: 'session',
    runId: 'run',
    toolName: 'write',
    summary: 'write /server/project/result.txt'
  }
  const pending = requestRuntimeToolApproval(
    request,
    new AbortController().signal,
    () => window as never
  )
  assert.equal(resolveToolApproval(request.requestId, true, window.webContents), true)
  assert.equal(await pending, 'approved')
  const lost = requestRuntimeToolApproval(
    { ...request, requestId: 'rpc-native-3' },
    new AbortController().signal,
    () => window as never
  )
  window.close()
  assert.equal(resolveToolApproval('rpc-native-3', true, window.webContents), false)
  const reopened = new FakeWindow()
  showPendingApprovals(reopened as never)
  assert.equal(resolveToolApproval('rpc-native-3', true, reopened.webContents), true)
  assert.equal(await lost, 'approved')
})

test('a read outside the project asks in every permission mode and shows the path', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)
  let handler: ToolHandler | undefined
  const extension = createApprovalExtension({
    classifyTool: () => 'read',
    shouldGate: () => false,
    getContext: () => ({ sessionId: 'phi-remote', runId: 'run-1', cwd: '/data/project' })
  })
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)
  assert.equal(await handler({ toolName: 'read', input: { path: 'notes.md' } }, {}), undefined)
  assert.equal(window.webContents.sent.length, 0)

  const pending = handler(
    {
      toolName: 'read',
      toolCallId: 'tool-outside',
      input: { path: '/data/shared/refs.txt' },
      outsideProject: '/data/shared/refs.txt'
    } as never,
    {}
  )
  const request = window.webContents.sent[0].payload as {
    requestId: string
    summary: string
    outsideProject?: { path: string; directory?: string; readOnly: boolean }
  }
  assert.equal(request.outsideProject?.path, '/data/shared/refs.txt')
  assert.doesNotMatch(request.summary, /访问项目外路径/)
  assert.match(request.summary, /\/data\/shared\/refs\.txt/)
  resolveToolApproval(request.requestId, true, window.webContents)
  assert.equal(await pending, undefined)
})
