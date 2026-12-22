import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { sessionDraftKey, updateSessionDraft } from '../src/renderer/src/lib/sessionDrafts'
import { workspaceSessionTabKey } from '../src/renderer/src/lib/workspaceResourceTabs'
import type { CurrentSession, Project } from '../src/renderer/src/types'

// Execute the actual App callbacks, with only React setters and IPC at the boundary.
const syntax = ts.createSourceFile(
  'App.tsx',
  readFileSync('src/renderer/src/App.tsx', 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
)
function callback<T>(name: string, context: Record<string, unknown>): T {
  let expression: ts.Expression | undefined
  function visit(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      expression = node.initializer.arguments[0]
    }
    ts.forEachChild(node, visit)
  }
  visit(syntax)
  assert.ok(expression, `${name} is wired to App`)
  return runInNewContext(
    ts.transpileModule(`(${expression.getText(syntax)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText,
    context
  ) as T
}

function current(id: string, generation: number): CurrentSession {
  return {
    path: `phi-session:${id}`,
    phiSessionId: id,
    cwd: '/project',
    sessionGeneration: generation,
    permissionMode: 'ask',
    status: 'idle',
    unreadKind: null
  }
}
const project: Project = {
  id: 'project-a',
  name: 'Local',
  workingDirectory: '/project',
  location: { kind: 'local', path: '/project', realPath: '/project' },
  permissionMode: 'ask',
  createdAt: '2026-11-01T00:00:00Z'
}
const remote: Project = {
  ...project,
  id: 'remote-a',
  location: {
    kind: 'ssh',
    hostProfileId: 'fixture',
    remoteRoot: '/remote',
    canonicalRoot: '/remote'
  }
}
function harness(): {
  create: (project: Project | null, initialInput?: string) => Promise<CurrentSession | null>
  pending: Array<{
    kind: string
    args: unknown[]
    resolve: (value: CurrentSession) => void
    reject: (error: Error) => void
  }>
  state: {
    changing: boolean
    mode: string
    opened: boolean
    tab: string | null
    view: string
    closed: Set<string>
    drafts: Record<string, string>
    applied: CurrentSession[]
    refresh: number
    fresh: number
    controls: number[]
  }
} {
  const pending: ReturnType<typeof harness>['pending'] = []
  const state: ReturnType<typeof harness>['state'] = {
    changing: false,
    mode: '',
    opened: false,
    tab: null,
    view: '',
    closed: new Set([workspaceSessionTabKey('phi-session:ordinary', 1)]),
    drafts: {},
    applied: [],
    refresh: 0,
    fresh: 0,
    controls: []
  }
  const request = (kind: string, ...args: unknown[]): Promise<CurrentSession> =>
    new Promise((resolve, reject) => pending.push({ kind, args, resolve, reject }))
  const openSessionTab = callback<(path: string | null, generation: number) => void>(
    'openSessionTab',
    {
      workspaceSessionTabKey,
      setSessionTabWasOpened: (value: boolean) => {
        state.opened = value
      },
      setClosedWorkspaceSessionTabKeys: (update: (keys: Set<string>) => Set<string>) => {
        state.closed = update(state.closed)
      },
      setActiveWorkspaceTabKey: (value: string) => {
        state.tab = value
      },
      navigateToView: (value: string) => {
        state.view = value
      }
    }
  )
  const create = callback<ReturnType<typeof harness>['create']>('createChatSession', {
    projectSidebarSelectionRequestRef: { current: 0 },
    sessionRequestRef: { current: 0 },
    setIsSessionChanging: (value: boolean) => {
      state.changing = value
    },
    rendererApi: {
      createSession: () => request('ordinary'),
      createProjectSession: (...args: unknown[]) => request('local', ...args),
      createRemoteProjectSession: (...args: unknown[]) => request('remote', ...args)
    },
    setWorkspaceSidebarMode: (value: string) => {
      state.mode = value
    },
    applyCurrentSession: (value: CurrentSession) => {
      state.applied.push(value)
    },
    resetAnalysisJupyterRuntimeForCwdChange: () => undefined,
    onResetSending: () => undefined,
    refreshCurrentModelControls: (value: number) => {
      state.controls.push(value)
    },
    startFreshChat: () => {
      state.fresh++
    },
    sessionDraftKey,
    updateSessionDraft,
    setDraftInputs: (update: (drafts: Record<string, string>) => Record<string, string>) => {
      state.drafts = update(state.drafts)
    },
    openSessionTab,
    acknowledgeVisibleActiveConversation: () => undefined,
    bumpProjectSessionRefresh: () => {
      state.refresh += 1
    }
  })
  return { create, pending, state }
}

test('ordinary, local and remote creation share the real tab and session commit path', async () => {
  const { create, pending, state } = harness()
  const ordinary = create(null, 'initial draft')
  const a = current('ordinary', 1)
  pending[0].resolve(a)
  assert.equal(await ordinary, a)
  assert.equal(state.mode, 'conversations')
  assert.equal(state.opened, true)
  assert.equal(state.closed.size, 0)
  assert.equal(state.tab, workspaceSessionTabKey(a.path, a.sessionGeneration))
  assert.equal(state.view, 'chat')
  assert.equal(state.drafts['phi:ordinary'], 'initial draft')
  const local = create(project)
  pending[1].resolve(current('local', 2))
  await local
  assert.equal(state.mode, 'projects')
  assert.deepEqual(pending[1].args, ['/project', 'ask'])
  const distant = create(remote)
  pending[2].resolve(current('remote', 3))
  await distant
  assert.deepEqual(pending[2].args, ['remote-a'])
  assert.deepEqual(
    pending.map((entry) => entry.kind),
    ['ordinary', 'local', 'remote']
  )
  assert.equal(state.refresh, 2)
  assert.equal(state.fresh, 3)
  assert.equal(state.changing, false)
})

test('a stale creation cannot clear a newer admission or reopen its tab; errors release only their own change flag', async () => {
  const { create, pending, state } = harness()
  const old = create(null)
  const newer = create(project)
  pending[0].resolve(current('stale', 1))
  assert.equal(await old, null)
  assert.equal(state.changing, true)
  assert.equal(state.applied.length, 0)
  const latest = current('newer', 2)
  pending[1].resolve(latest)
  assert.equal(await newer, latest)
  assert.deepEqual(state.applied, [latest])
  assert.equal(state.changing, false)
  const error = create(remote)
  pending[2].reject(new Error('fixture denied'))
  await assert.rejects(error, /fixture denied/)
  assert.equal(state.changing, false)
  assert.deepEqual(state.applied, [latest])
})
