import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { afterEach, test } from 'node:test'

import {
  clearSessionOutsideProjectGrants,
  grantReferencedFilesReadAccess,
  inferOutsideProjectDirectoryScope,
  isPathCoveredByOutsideDirectoryGrant,
  isReadOnlyOutsideProjectTool,
  listSessionOutsideProjectGrants,
  SessionOutsideProjectGrantStore
} from '../src/main/agent/outside-project-session-grants'
import { extractReferencedFilePaths } from '../src/shared/inputFileReferences'
import { registerToolIpc } from '../src/main/ipc/tool-ipc'
import { IPC } from '../src/shared/ipcChannels'

const electronMockUrl = 'phi-test:outside-grants-electron'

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
          windows: []
        };

        export const BrowserWindow = {
          getFocusedWindow() {
            return state.focusedWindow;
          },
          getAllWindows() {
            return state.windows;
          }
        };

        export const __electronMock = {
          reset() {
            state.focusedWindow = null;
            state.windows = [];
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

type ToolHandler = (
  event: {
    toolName: string
    input: Record<string, unknown>
    toolCallId?: string
    agentRunId?: string
    outsideProject?: string
  },
  ctx: { signal?: AbortSignal }
) => Promise<unknown>

class FakeWebContents extends EventEmitter {
  destroyed = false
  sent: Array<{ channel: string; payload: unknown }> = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
}

class FakeWindow extends EventEmitter {
  destroyed = false
  webContents = new FakeWebContents()

  isDestroyed(): boolean {
    return this.destroyed
  }
}

const { __electronMock } = (await import('electron')) as unknown as {
  __electronMock: ElectronMock
}

const {
  cancelToolApprovals,
  clearSessionOutsideProjectGrants,
  createApprovalExtension,
  hasSessionOutsideProjectGrant,
  resolveToolApproval
} = await import('../src/main/agent/tool-approval')

const createdSessions = new Set<string>()

afterEach(() => {
  cancelToolApprovals()
  for (const sessionId of createdSessions) {
    clearSessionOutsideProjectGrants(sessionId)
  }
  createdSessions.clear()
  __electronMock.reset()
})

async function extractToolHandler(
  extension: ReturnType<typeof createApprovalExtension>
): Promise<ToolHandler> {
  let handler: ToolHandler | undefined
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)
  return handler
}

test('inferOutsideProjectDirectoryScope handles glob, file, :raw, line-range, and directory paths', () => {
  const noFs = {
    homeDir: '/home/alice',
    isExistingDirectory: () => false,
    isExistingFile: () => false
  }

  assert.equal(
    inferOutsideProjectDirectoryScope(
      '/data2/dengxsh/phi-verify/wrappers/workflows/nf-core/**/nextflow.config',
      noFs
    ),
    '/data2/dengxsh/phi-verify/wrappers/workflows/nf-core'
  )
  assert.equal(
    inferOutsideProjectDirectoryScope(
      '/data2/dengxsh/phi-verify/wrappers/workflows/nf-core/*.{config,json,yml,yaml,md,nf}',
      noFs
    ),
    '/data2/dengxsh/phi-verify/wrappers/workflows/nf-core'
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('/data2/dengxsh/phi-verify/scrnaseq.log', noFs),
    '/data2/dengxsh/phi-verify'
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('/data2/dengxsh/phi-verify/scrnaseq.log:10-40', noFs),
    '/data2/dengxsh/phi-verify'
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('/data2/dengxsh/phi-test/wrappers/bundles:raw', noFs),
    '/data2/dengxsh/phi-test/wrappers'
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('/data2/dengxsh/phi-verify', noFs),
    '/data2/dengxsh/phi-verify'
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('/data2/dengxsh/phi-verify/apptainer-env', noFs),
    '/data2/dengxsh/phi-verify/apptainer-env'
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('../phi-verify/scrnaseq.log', {
      ...noFs,
      cwd: '/data2/dengxsh/project'
    }),
    '/data2/dengxsh/phi-verify'
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('/home/alice/datasets/sample.tsv', noFs),
    '/home/alice/datasets'
  )
  // An existing directory with a dot or `:raw` stays as that directory.
  assert.equal(
    inferOutsideProjectDirectoryScope('/data2/dengxsh/phi-verify/env.v1', {
      ...noFs,
      isExistingDirectory: (p) => p === '/data2/dengxsh/phi-verify/env.v1'
    }),
    '/data2/dengxsh/phi-verify/env.v1'
  )
})

test('inferOutsideProjectDirectoryScope rejects overly broad root, system, and home scopes', () => {
  const noFs = {
    homeDir: '/home/user',
    isExistingDirectory: () => false,
    isExistingFile: () => false
  }

  for (const broadPath of [
    '/',
    '/etc',
    '/etc/passwd',
    '/var',
    '/tmp',
    '/private/tmp',
    '/usr',
    '/data2',
    '/home',
    '/home/user',
    '/Users',
    '/Users/user',
    '~/secret.txt',
    '/*.log',
    '/data2/dengxsh/phi-verify/*/../../etc/passwd'
  ]) {
    assert.equal(
      inferOutsideProjectDirectoryScope(broadPath, noFs),
      undefined,
      `expected ${broadPath} to be rejected`
    )
  }

  // Windows broad roots are also rejected while nested folders are allowed.
  const winNoFs = {
    homeDir: 'C:\\Users\\alice',
    isExistingDirectory: () => false,
    isExistingFile: () => false
  }
  assert.equal(inferOutsideProjectDirectoryScope('C:\\', winNoFs), undefined)
  assert.equal(
    inferOutsideProjectDirectoryScope('C:\\Users\\alice\\secret.txt', winNoFs),
    undefined
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('C:\\Windows\\System32\\drivers', winNoFs),
    undefined
  )
  assert.equal(
    inferOutsideProjectDirectoryScope('C:\\Users\\alice\\data\\run.log', winNoFs),
    'C:\\Users\\alice\\data'
  )
})

test('isPathCoveredByOutsideDirectoryGrant enforces segment boundaries and blocks traversal', () => {
  const grant = '/data2/dengxsh/phi-verify'
  const opts = { cwd: '/data2/dengxsh/project', homeDir: '/home/user' }

  assert.equal(isPathCoveredByOutsideDirectoryGrant('/data2/dengxsh/phi-verify', grant, opts), true)
  assert.equal(
    isPathCoveredByOutsideDirectoryGrant('/data2/dengxsh/phi-verify/scrnaseq.log', grant, opts),
    true
  )
  assert.equal(
    isPathCoveredByOutsideDirectoryGrant(
      '/data2/dengxsh/phi-verify/wrappers/workflows/nf-core/**/nextflow.config',
      grant,
      opts
    ),
    true
  )
  assert.equal(
    isPathCoveredByOutsideDirectoryGrant('/data2/dengxsh/phi-verify/bundles:raw', grant, opts),
    true
  )
  assert.equal(
    isPathCoveredByOutsideDirectoryGrant('../phi-verify/scrnaseq.log', grant, opts),
    true
  )

  // Sibling prefix traps MUST NOT match.
  assert.equal(
    isPathCoveredByOutsideDirectoryGrant('/data2/dengxsh/phi-verify2', grant, opts),
    false
  )
  assert.equal(
    isPathCoveredByOutsideDirectoryGrant('/data2/dengxsh/phi-verify2/scrnaseq.log', grant, opts),
    false
  )
  // Traversal escapes MUST NOT match.
  assert.equal(
    isPathCoveredByOutsideDirectoryGrant('/data2/dengxsh/phi-verify/../other/a.txt', grant, opts),
    false
  )
  assert.equal(
    isPathCoveredByOutsideDirectoryGrant(
      '/data2/dengxsh/phi-verify/*/../../etc/passwd',
      grant,
      opts
    ),
    false
  )
  // Blocked directories never act as valid grants.
  assert.equal(isPathCoveredByOutsideDirectoryGrant('/data2/dengxsh/a.txt', '/', opts), false)
  assert.equal(isPathCoveredByOutsideDirectoryGrant('/home/user/a.txt', '/home/user', opts), false)
})

test('SessionOutsideProjectGrantStore only allows read-only tools and isolates sessions', () => {
  const store = new SessionOutsideProjectGrantStore()
  store.grant('session-a', '/data2/dengxsh/phi-verify')

  for (const tool of ['read', 'glob', 'grep', 'ast_grep']) {
    assert.equal(isReadOnlyOutsideProjectTool(tool), true)
    assert.equal(
      store.isAllowed('session-a', tool, '/data2/dengxsh/phi-verify/scrnaseq.log'),
      true,
      `expected ${tool} to be allowed`
    )
  }

  for (const tool of ['write', 'edit', 'ast_edit', 'bash', 'powershell', 'eval']) {
    assert.equal(isReadOnlyOutsideProjectTool(tool), false)
    assert.equal(
      store.isAllowed('session-a', tool, '/data2/dengxsh/phi-verify/scrnaseq.log'),
      false,
      `expected ${tool} to be rejected`
    )
  }

  // Different session is isolated.
  assert.equal(
    store.isAllowed('session-b', 'read', '/data2/dengxsh/phi-verify/scrnaseq.log'),
    false
  )
  assert.deepEqual(store.list('session-a'), ['/data2/dengxsh/phi-verify'])

  store.clearSession('session-a')
  assert.equal(
    store.isAllowed('session-a', 'read', '/data2/dengxsh/phi-verify/scrnaseq.log'),
    false
  )
  assert.deepEqual(store.list('session-a'), [])
})

test('alwaysAllowInSession auto-approves queued sibling read-only prompts and future calls only in that session and directory', async () => {
  const window = new FakeWindow()
  __electronMock.setFocusedWindow(window)

  const sessionA = 'session-outside-grant-a'
  const sessionB = 'session-outside-grant-b'
  createdSessions.add(sessionA)
  createdSessions.add(sessionB)

  const resolvedIds: string[] = []
  const handlerA = await extractToolHandler(
    createApprovalExtension({
      classifyTool: (tool) => (tool === 'bash' || tool === 'write' ? 'write' : 'read'),
      shouldGate: () => true,
      getContext: () => ({
        sessionId: sessionA,
        runId: 'run-a',
        cwd: '/data2/dengxsh/project'
      }),
      onApprovalResolved: (req, approved) => {
        if (approved) resolvedIds.push(req.requestId)
      }
    })
  )
  const handlerB = await extractToolHandler(
    createApprovalExtension({
      classifyTool: () => 'read',
      shouldGate: () => true,
      getContext: () => ({
        sessionId: sessionB,
        runId: 'run-b',
        cwd: '/data2/dengxsh/project'
      })
    })
  )

  // Fire a burst of 4 outside-project read-only calls under `/data2/dengxsh/phi-verify` in session A,
  // plus 1 unrelated directory in session A, 1 bash call in session A, and 1 call in session B.
  const p1 = handlerA(
    {
      toolName: 'grep',
      toolCallId: 'c1',
      input: { path: '/data2/dengxsh/phi-verify/scrnaseq.log', pattern: 'ERROR' },
      outsideProject: '/data2/dengxsh/phi-verify/scrnaseq.log'
    },
    {}
  )
  const p2 = handlerA(
    {
      toolName: 'read',
      toolCallId: 'c2',
      input: { path: '/data2/dengxsh/phi-verify/wrappers/run.nf' },
      outsideProject: '/data2/dengxsh/phi-verify/wrappers/run.nf'
    },
    {}
  )
  const p3 = handlerA(
    {
      toolName: 'glob',
      toolCallId: 'c3',
      input: { path: '/data2/dengxsh/phi-verify/wrappers/**/nextflow.config' },
      outsideProject: '/data2/dengxsh/phi-verify/wrappers/**/nextflow.config'
    },
    {}
  )
  const p4 = handlerA(
    {
      toolName: 'grep',
      toolCallId: 'c4',
      input: { path: '/data2/dengxsh/phi-verify/bundles:raw', pattern: 'foo' },
      outsideProject: '/data2/dengxsh/phi-verify/bundles:raw'
    },
    {}
  )
  const pOtherDir = handlerA(
    {
      toolName: 'read',
      toolCallId: 'c-other-dir',
      input: { path: '/data2/dengxsh/phi-verify2/notes.txt' },
      outsideProject: '/data2/dengxsh/phi-verify2/notes.txt'
    },
    {}
  )
  const pBash = handlerA(
    {
      toolName: 'bash',
      toolCallId: 'c-bash',
      input: { command: 'cat /data2/dengxsh/phi-verify/scrnaseq.log' },
      outsideProject: '/data2/dengxsh/phi-verify/scrnaseq.log'
    },
    {}
  )
  const pOtherSession = handlerB(
    {
      toolName: 'read',
      toolCallId: 'c-session-b',
      input: { path: '/data2/dengxsh/phi-verify/scrnaseq.log' },
      outsideProject: '/data2/dengxsh/phi-verify/scrnaseq.log'
    },
    {}
  )

  const requested = window.webContents.sent
    .filter((item) => item.channel === IPC.tool.approvalRequested)
    .map(
      (item) =>
        item.payload as {
          requestId: string
          toolName: string
          outsideProject?: { path: string; directory?: string; readOnly: boolean }
        }
    )
  assert.equal(requested.length, 7)
  assert.deepEqual(requested[0]?.outsideProject, {
    path: '/data2/dengxsh/phi-verify/scrnaseq.log',
    directory: '/data2/dengxsh/phi-verify',
    readOnly: true
  })
  // Bash outside-project request is marked readOnly: false and has no directory grant target.
  assert.deepEqual(requested[5]?.outsideProject, {
    path: '/data2/dengxsh/phi-verify/scrnaseq.log',
    readOnly: false
  })

  // Approve request #1 with alwaysAllowInSession: true.
  const ok = resolveToolApproval(requested[0].requestId, true, window.webContents, {
    alwaysAllowInSession: true
  })
  assert.equal(ok, true)
  assert.equal(
    hasSessionOutsideProjectGrant(sessionA, 'read', '/data2/dengxsh/phi-verify/any.log'),
    true
  )

  // All 4 read-only calls under `/data2/dengxsh/phi-verify` in session A settle immediately!
  assert.deepEqual(await Promise.all([p1, p2, p3, p4]), [
    undefined,
    undefined,
    undefined,
    undefined
  ])
  assert.deepEqual(
    resolvedIds.sort(),
    [
      requested[0].requestId,
      requested[1].requestId,
      requested[2].requestId,
      requested[3].requestId
    ].sort()
  )

  // The renderer receives dismissal notifications for the 3 auto-approved sibling requests.
  const dismissedIds = window.webContents.sent
    .filter((item) => item.channel === IPC.tool.approvalCancelled)
    .map((item) => item.payload as string)
    .sort()
  assert.deepEqual(
    dismissedIds,
    [requested[1].requestId, requested[2].requestId, requested[3].requestId].sort()
  )

  // Unrelated directory, bash call, and other session MUST still be pending.
  assert.equal(resolveToolApproval(requested[4].requestId, false, window.webContents), true)
  assert.equal(resolveToolApproval(requested[5].requestId, false, window.webContents), true)
  assert.equal(resolveToolApproval(requested[6].requestId, false, window.webContents), true)
  assert.equal(((await pOtherDir) as { block: boolean }).block, true)
  assert.equal(((await pBash) as { block: boolean }).block, true)
  assert.equal(((await pOtherSession) as { block: boolean }).block, true)

  // Subsequent read/grep/glob/ast_grep calls under `/data2/dengxsh/phi-verify` in session A
  // auto-approve with zero new approval prompts!
  const sentBefore = window.webContents.sent.length
  for (const [toolName, outsidePath] of [
    ['read', '/data2/dengxsh/phi-verify/another.log'],
    ['grep', '/data2/dengxsh/phi-verify/wrappers/workflows/nf-core/main.nf'],
    ['glob', '/data2/dengxsh/phi-verify/wrappers/*.{config,json}'],
    ['ast_grep', '/data2/dengxsh/phi-verify/scripts/check.py']
  ] as const) {
    assert.equal(
      await handlerA(
        {
          toolName,
          toolCallId: `future-${toolName}`,
          input: { path: outsidePath },
          outsideProject: outsidePath
        },
        {}
      ),
      undefined
    )
  }
  assert.equal(window.webContents.sent.length, sentBefore)

  // Subsequent bash/write in session A or read in session B STILL prompts.
  const pFutureWrite = handlerA(
    {
      toolName: 'write',
      toolCallId: 'future-write',
      input: { path: '/data2/dengxsh/phi-verify/out.txt', content: 'x' },
      outsideProject: '/data2/dengxsh/phi-verify/out.txt'
    },
    {}
  )
  const pFutureOtherSession = handlerB(
    {
      toolName: 'read',
      toolCallId: 'future-session-b',
      input: { path: '/data2/dengxsh/phi-verify/another.log' },
      outsideProject: '/data2/dengxsh/phi-verify/another.log'
    },
    {}
  )
  const newRequests = window.webContents.sent
    .slice(sentBefore)
    .filter((item) => item.channel === IPC.tool.approvalRequested)
    .map((item) => item.payload as { requestId: string })
  assert.equal(newRequests.length, 2)
  resolveToolApproval(newRequests[0].requestId, false, window.webContents)
  resolveToolApproval(newRequests[1].requestId, false, window.webContents)
  assert.equal(((await pFutureWrite) as { block: boolean }).block, true)
  assert.equal(((await pFutureOtherSession) as { block: boolean }).block, true)
})

test('registerToolIpc preserves 2-arg compatibility and validates alwaysAllowInSession options', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const calls: unknown[][] = []
  const fakeSender = { id: 'sender-1' } as never

  registerToolIpc({
    ipcMain: {
      handle(channel: string, listener: (...args: unknown[]) => unknown) {
        handlers.set(channel, listener)
      }
    } as never,
    resolveToolApproval: (...args: unknown[]) => {
      calls.push(args)
      return true
    },
    requireMainWindowRenderer: () => ({}) as never,
    showPendingRequests: () => undefined
  })

  const respond = handlers.get(IPC.tool.approvalResponse)
  assert.ok(respond)

  assert.equal(await respond({ sender: fakeSender }, 'req-1', true), true)
  assert.equal(
    await respond({ sender: fakeSender }, 'req-2', true, { alwaysAllowInSession: true }),
    true
  )
  assert.equal(
    await respond({ sender: fakeSender }, 'req-3', true, { alwaysAllowInSession: 'yes' }),
    true
  )
  assert.equal(await respond({ sender: fakeSender }, 'req-4', true, 'invalid'), true)
  assert.equal(await respond({ sender: fakeSender }, '', true), false)

  assert.deepEqual(calls, [
    ['req-1', true, fakeSender],
    ['req-2', true, fakeSender, { alwaysAllowInSession: true }],
    ['req-3', true, fakeSender],
    ['req-4', true, fakeSender]
  ])
})

test('extractReferencedFilePaths parses Chinese/English headers and rejects URLs and relative paths', () => {
  assert.deepEqual(
    extractReferencedFilePaths(
      '引用文件：`/Users/me/data/scores.csv`、`/Users/me/data/map.csv`、`https://example.com/a.csv`、`relative/file.csv`\n请分析'
    ),
    ['/Users/me/data/scores.csv', '/Users/me/data/map.csv']
  )
  assert.deepEqual(
    extractReferencedFilePaths(
      'Referenced files:\n- `/data/a.tsv`\n- `~/notes/b.md`\n- `/data/a.tsv`\n\nSummarize'
    ),
    ['/data/a.tsv', '~/notes/b.md']
  )
  assert.deepEqual(extractReferencedFilePaths('普通消息 `/data/not-header.csv`'), [])
})

test('grantReferencedFilesReadAccess grants exact file paths and only widens when a directory is attached', () => {
  const sessionId = 'ref-grant-session'
  const tempRoot = mkdtempSync(join(tmpdir(), 'phi-ref-grants-'))
  clearSessionOutsideProjectGrants(sessionId)
  try {
    const homeDir = realpathSync(tempRoot)
    const cwd = join(homeDir, 'Phi', 'workspace')
    const externalDir = join(homeDir, 'Downloads', 'benchmark')
    const attachedDir = join(homeDir, 'Downloads', 'notes')
    const scoresFile = join(externalDir, 'scores.csv')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    mkdirSync(attachedDir, { recursive: true })
    mkdirSync(join(homeDir, '.ssh'), { recursive: true })
    mkdirSync(join(homeDir, '.phi'), { recursive: true })

    const granted = grantReferencedFilesReadAccess({
      sessionId,
      cwd,
      agentDir: join(homeDir, '.phi'),
      homeDir,
      message: [
        '引用文件：',
        `- \`${scoresFile}\``,
        `- \`${attachedDir}\``,
        `- \`${join(cwd, 'local.csv')}\``,
        `- \`${join(homeDir, '.ssh', 'id_rsa')}\``,
        `- \`${join(homeDir, '.phi', 'auth.json')}\``
      ].join('\n')
    })

    assert.deepEqual(granted, [scoresFile, attachedDir])
    assert.deepEqual(listSessionOutsideProjectGrants(sessionId), [scoresFile, attachedDir])
  } finally {
    clearSessionOutsideProjectGrants(sessionId)
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('requestRuntimeToolApproval reuses explicit session write grant for file edits without widening shell or other dirs', async () => {
  const { requestRuntimeToolApproval, resolveToolApproval } =
    await import('../src/main/agent/tool-approval')
  const sessionId = 'write-grant-reuse-session'
  clearSessionOutsideProjectGrants(sessionId)
  try {
    const window = new FakeWindow()
    const abort = new AbortController()
    const cwd = '/Users/example/Phi/workspace'
    const externalDir = '/Users/example/Downloads/benchmark/out'
    const scriptPath = `${externalDir}/plot.py`

    const firstWrite = requestRuntimeToolApproval(
      {
        requestId: 'wg-1',
        toolCallId: 'tc-1',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'write',
        summary: scriptPath,
        policyReason: 'external_user_write',
        outsideProject: { path: scriptPath, readOnly: false }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )

    assert.equal(window.webContents.sent.length, 1)
    assert.equal(resolveToolApproval('wg-1', true, window.webContents), true)
    assert.equal(await firstWrite, 'approved')

    // Subsequent edit on the exact same external directory auto-approves without prompting again.
    const secondEdit = await requestRuntimeToolApproval(
      {
        requestId: 'wg-2',
        toolCallId: 'tc-2',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'edit',
        summary: scriptPath,
        policyReason: 'external_user_write',
        outsideProject: { path: scriptPath, readOnly: false }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(secondEdit, 'approved')
    assert.equal(window.webContents.sent.length, 1)

    // Sibling file in the same directory MUST still prompt (no parent-dir widening).
    const siblingPending = requestRuntimeToolApproval(
      {
        requestId: 'wg-sibling',
        toolCallId: 'tc-sibling',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'edit',
        summary: `${externalDir}/raw_data.csv`,
        policyReason: 'external_user_write',
        outsideProject: { path: `${externalDir}/raw_data.csv`, readOnly: false }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(window.webContents.sent.length, 2)
    assert.equal(resolveToolApproval('wg-sibling', false, window.webContents), true)
    assert.equal(await siblingPending, 'denied')

    // Shell commands remain strictly one-shot and MUST still prompt.
    const bashPending = requestRuntimeToolApproval(
      {
        requestId: 'wg-bash',
        toolCallId: 'tc-3',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'bash',
        summary: `rm -rf "${externalDir}"`,
        policyReason: 'external_user_write',
        outsideProject: { path: externalDir, readOnly: false }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(window.webContents.sent.length, 3)
    assert.equal(resolveToolApproval('wg-bash', false, window.webContents), true)
    assert.equal(await bashPending, 'denied')

    // Different directory MUST still prompt.
    const otherPending = requestRuntimeToolApproval(
      {
        requestId: 'wg-other',
        toolCallId: 'tc-4',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'edit',
        summary: '/Users/example/Downloads/other/file.py',
        policyReason: 'external_user_write',
        outsideProject: { path: '/Users/example/Downloads/other/file.py', readOnly: false }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(window.webContents.sent.length, 4)
    assert.equal(resolveToolApproval('wg-other', false, window.webContents), true)
    assert.equal(await otherPending, 'denied')

    // Higher-risk policyReason on the exact same previously granted path MUST still prompt.
    const escalatedPending = requestRuntimeToolApproval(
      {
        requestId: 'wg-escalated',
        toolCallId: 'tc-5',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'edit',
        summary: scriptPath,
        policyReason: 'raw_data_destructive_op',
        outsideProject: { path: scriptPath, readOnly: false }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(window.webContents.sent.length, 5)
    assert.equal(resolveToolApproval('wg-escalated', false, window.webContents), true)
    assert.equal(await escalatedPending, 'denied')
  } finally {
    clearSessionOutsideProjectGrants(sessionId)
  }
})

test('normalizeGrantedDirectory collapses dot-dot traversal before checking blocked roots', async () => {
  const { normalizeGrantedDirectory } = await import('../src/shared/tool-policy')
  assert.equal(
    normalizeGrantedDirectory('/Users/alice/Downloads/safe/../..', '/Users/alice'),
    undefined
  )
  assert.equal(
    normalizeGrantedDirectory('/Users/alice/Downloads/safe/../../../../etc/passwd', '/Users/alice'),
    undefined
  )
  assert.deepEqual(
    normalizeGrantedDirectory('/Users/alice/Downloads/safe/../sub/file.csv', '/Users/alice'),
    {
      style: 'posix',
      normalized: '/Users/alice/Downloads/sub/file.csv'
    }
  )
})

test('SessionOutsideProjectGrantStore.isWriteAllowed enforces exact normalized path equality without prefix widening', () => {
  const store = new SessionOutsideProjectGrantStore()
  const sessionId = 'exact-write-only'
  const cwd = '/Users/alice/Phi/workspace'
  const homeDir = '/Users/alice'

  assert.equal(store.grantWrite(sessionId, '/Users/alice/Downloads/out', { cwd, homeDir }), true)
  assert.equal(
    store.isWriteAllowed(sessionId, 'write', '/Users/alice/Downloads/out', cwd, homeDir),
    true
  )
  assert.equal(
    store.isWriteAllowed(sessionId, 'edit', '/Users/alice/Downloads/out/../out', cwd, homeDir),
    true
  )
  // Descendant files MUST NOT be covered by a write grant for the parent path.
  assert.equal(
    store.isWriteAllowed(sessionId, 'write', '/Users/alice/Downloads/out/evil.sh', cwd, homeDir),
    false
  )
  assert.equal(
    store.isWriteAllowed(sessionId, 'edit', '/Users/alice/Downloads/out/nested/a.py', cwd, homeDir),
    false
  )
  // Glob-truncated paths MUST NOT match.
  assert.equal(
    store.isWriteAllowed(sessionId, 'write', '/Users/alice/Downloads/out/*', cwd, homeDir),
    false
  )
})

test('requestRuntimeToolApproval fails closed when policyReason is omitted', async () => {
  const { requestRuntimeToolApproval, resolveToolApproval } =
    await import('../src/main/agent/tool-approval')
  const sessionId = 'write-grant-undefined-reason'
  clearSessionOutsideProjectGrants(sessionId)
  try {
    const window = new FakeWindow()
    const abort = new AbortController()
    const cwd = '/Users/example/Phi/workspace'
    const scriptPath = '/Users/example/Downloads/benchmark/out/plot.py'

    const first = requestRuntimeToolApproval(
      {
        requestId: 'wg-undef-1',
        toolCallId: 'tc-u1',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'write',
        summary: scriptPath,
        outsideProject: { path: scriptPath, readOnly: false }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(window.webContents.sent.length, 1)
    assert.equal(resolveToolApproval('wg-undef-1', true, window.webContents), true)
    assert.equal(await first, 'approved')

    // A second request with omitted policyReason MUST still prompt (no silent grant reuse).
    const second = requestRuntimeToolApproval(
      {
        requestId: 'wg-undef-2',
        toolCallId: 'tc-u2',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'edit',
        summary: scriptPath,
        outsideProject: { path: scriptPath, readOnly: false }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(window.webContents.sent.length, 2)
    assert.equal(resolveToolApproval('wg-undef-2', false, window.webContents), true)
    assert.equal(await second, 'denied')
  } finally {
    clearSessionOutsideProjectGrants(sessionId)
  }
})

test('grantReferencedFilesReadAccess respects PI_CODING_AGENT_DIR when agentDir is omitted', () => {
  const sessionId = 'ref-grant-custom-agent-dir'
  const tempRoot = mkdtempSync(join(tmpdir(), 'phi-ref-agentdir-'))
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  clearSessionOutsideProjectGrants(sessionId)
  try {
    const homeDir = realpathSync(tempRoot)
    const customAgentDir = join(homeDir, 'custom-phi-config')
    const cwd = join(homeDir, 'Phi', 'workspace')
    const externalFile = join(homeDir, 'Downloads', 'data.csv')
    mkdirSync(customAgentDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    mkdirSync(join(homeDir, 'Downloads'), { recursive: true })
    process.env.PI_CODING_AGENT_DIR = customAgentDir

    const granted = grantReferencedFilesReadAccess({
      sessionId,
      cwd,
      homeDir,
      message: [
        '引用文件：',
        `- \`${join(customAgentDir, 'auth.json')}\``,
        `- \`${externalFile}\``
      ].join('\n')
    })

    assert.deepEqual(granted, [externalFile])
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    clearSessionOutsideProjectGrants(sessionId)
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('grantReferencedFilesReadAccess expands tilde paths before checking project boundary', () => {
  const sessionId = 'ref-grant-tilde-expansion'
  const tempRoot = mkdtempSync(join(tmpdir(), 'phi-ref-tilde-'))
  clearSessionOutsideProjectGrants(sessionId)
  try {
    const homeDir = realpathSync(tempRoot)
    const cwd = join(homeDir, 'Phi', 'workspace')
    const externalDir = join(homeDir, 'Downloads', 'benchmark')
    const externalFile = join(externalDir, 'scores.csv')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(externalDir, { recursive: true })

    const granted = grantReferencedFilesReadAccess({
      sessionId,
      cwd,
      agentDir: join(homeDir, '.phi'),
      homeDir,
      message: [
        'Referenced files:',
        '- `~/Downloads/benchmark/scores.csv`',
        '- `~/Phi/workspace/local.csv`',
        '- `~/.ssh/id_rsa`'
      ].join('\n')
    })

    // External `~/...` file MUST be granted (not misclassified as relative inside `cwd`).
    // In-project `~/Phi/workspace/local.csv` and protected `~/.ssh/id_rsa` MUST stay skipped.
    assert.deepEqual(granted, [externalFile])
  } finally {
    clearSessionOutsideProjectGrants(sessionId)
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('requestRuntimeToolApproval never falls back to summary when outsideProject.readOnly is true', async () => {
  const { requestRuntimeToolApproval, resolveToolApproval } =
    await import('../src/main/agent/tool-approval')
  const sessionId = 'write-grant-readonly-guard'
  clearSessionOutsideProjectGrants(sessionId)
  try {
    const window = new FakeWindow()
    const abort = new AbortController()
    const cwd = '/Users/example/Phi/workspace'
    const targetPath = '/Users/example/Downloads/benchmark/out/plot.py'

    const first = requestRuntimeToolApproval(
      {
        requestId: 'wg-ro-1',
        toolCallId: 'tc-ro1',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'edit',
        summary: targetPath,
        policyReason: 'external_user_write',
        outsideProject: { path: targetPath, readOnly: true }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(window.webContents.sent.length, 1)
    assert.equal(resolveToolApproval('wg-ro-1', true, window.webContents), true)
    assert.equal(await first, 'approved')

    const second = requestRuntimeToolApproval(
      {
        requestId: 'wg-ro-2',
        toolCallId: 'tc-ro2',
        sessionId,
        runId: 'run-1',
        cwd,
        toolName: 'edit',
        summary: targetPath,
        policyReason: 'external_user_write',
        outsideProject: { path: targetPath, readOnly: true }
      },
      abort.signal,
      () => window as unknown as import('electron').BrowserWindow
    )
    assert.equal(window.webContents.sent.length, 2)
    assert.equal(resolveToolApproval('wg-ro-2', false, window.webContents), true)
    assert.equal(await second, 'denied')
  } finally {
    clearSessionOutsideProjectGrants(sessionId)
  }
})
