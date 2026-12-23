import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'

import {
  registerProjectSessions,
  resetSessionProjectIndexForTesting,
  resolveProjectIdsForSession
} from '../src/renderer/src/lib/projectSessionRefresh'
import {
  formatRendererPerfSummary,
  getRendererPerfSnapshot,
  installRendererPerfDiagnostics,
  recordAppShellRender,
  recordProjectRowRender,
  resetRendererPerfDiagnostics
} from '../src/renderer/src/lib/rendererPerfDiagnostics'
import {
  loadProjectSessionsCached,
  resetProjectSessionLoadCacheForTesting
} from '../src/renderer/src/components/session-sidebar/projectSessionLoading'
import {
  handleAgentEvent,
  handleAgentEventBatch,
  type SessionEventBridgeDeps
} from '../src/renderer/src/features/chat/lib/sessionEventBridge'
import {
  selectSessionShellState,
  sessionAgentEventStates,
  sessionRuntimeStates,
  useSessionStore
} from '../src/renderer/src/stores/sessionStore'
import type { AgentEventSummary, Project, SessionSummary } from '../src/renderer/src/types'

const localProjectA: Project = {
  id: 'proj-a',
  name: 'Alpha',
  location: { kind: 'local', path: '/work/alpha', realPath: '/work/alpha' },
  workingDirectory: '/work/alpha',
  permissionMode: 'ask',
  createdAt: '2026-12-01T00:00:00.000Z'
}

const remoteProjectB: Project = {
  id: 'proj-b',
  name: 'Remote Beta',
  location: {
    kind: 'ssh',
    hostProfileId: 'gpu-1',
    remoteRoot: '/data/beta',
    canonicalRoot: '/data/beta'
  },
  workingDirectory: '/Users/dev/.phi/remote-projects/proj-b',
  permissionMode: 'ask',
  createdAt: '2026-12-01T00:00:00.000Z'
}

beforeEach(() => {
  resetSessionProjectIndexForTesting()
  resetRendererPerfDiagnostics()
  resetProjectSessionLoadCacheForTesting()
  sessionRuntimeStates.clear()
  sessionAgentEventStates.clear()
  useSessionStore.setState({
    activePhiSessionId: 'phi-active',
    activeSessionPath: '/work/alpha/active.jsonl',
    activeCwd: '/work/alpha',
    activeProjectId: 'proj-a',
    activeSessionGeneration: 1,
    projectSessionRefreshKey: 0,
    projectSessionRefreshVersions: {},
    projectSessionRefreshSequence: 0
  })
})

afterEach(() => {
  useSessionStore.getState().cancelScheduledSessionRefresh()
})

test('resolveProjectIdsForSession matches explicit id, indexed session, local cwd, SSH remoteRoot, and skips non-project chats', () => {
  const projects = [localProjectA, remoteProjectB]

  assert.deepEqual(resolveProjectIdsForSession({ projectId: 'proj-b' }, projects), ['proj-b'])
  assert.deepEqual(resolveProjectIdsForSession({ cwd: '/work/alpha' }, projects), ['proj-a'])
  assert.deepEqual(resolveProjectIdsForSession({ cwd: '/data/beta' }, projects), ['proj-b'])
  assert.deepEqual(resolveProjectIdsForSession({ cwd: '/tmp/no-project-task' }, projects), [])

  registerProjectSessions('proj-b', [
    { phiSessionId: 'phi-remote-1', path: 'phi://phi-remote-1' } as SessionSummary
  ])
  assert.deepEqual(
    resolveProjectIdsForSession({ phiSessionId: 'phi-remote-1', cwd: '/unknown' }, projects),
    ['proj-b']
  )
})

test('bumpProjectSessionRefresh isolates per-project versions and keeps selectSessionShellState stable', () => {
  const beforeShell = selectSessionShellState(useSessionStore.getState())
  assert.equal('projectSessionRefreshKey' in beforeShell, false)
  assert.equal('projectSessionRefreshVersions' in beforeShell, false)
  assert.equal('projectSessionRefreshSequence' in beforeShell, false)

  useSessionStore.getState().bumpProjectSessionRefresh('proj-a')
  const stateAfterA = useSessionStore.getState()
  assert.equal(stateAfterA.projectSessionRefreshKey, 0)
  assert.equal(stateAfterA.projectSessionRefreshVersions['proj-a'], 1)
  assert.equal(stateAfterA.projectSessionRefreshVersions['proj-b'], undefined)
  assert.equal(stateAfterA.projectSessionRefreshSequence, 1)

  // Non-project empty list is a no-op
  useSessionStore.getState().bumpProjectSessionRefresh([])
  const stateAfterSkip = useSessionStore.getState()
  assert.equal(stateAfterSkip.projectSessionRefreshSequence, 1)

  const perf = getRendererPerfSnapshot()
  assert.equal(perf.projectRefresh.targetedBumps, 1)
  assert.equal(perf.projectRefresh.targetedProjectsTouched, 1)
  assert.equal(perf.projectRefresh.skippedNonProjectBumps, 1)
  assert.equal(perf.projectRefresh.globalBumps, 0)
})

test('sessionEventBridge routes background project events to only the affected project and records active vs background perf metrics', () => {
  const deps: SessionEventBridgeDeps = {
    store: useSessionStore,
    rendererApi: {
      submitAuthInteraction: async () => undefined,
      respondToolApproval: async () => undefined,
      showPendingRequests: async () => undefined,
      respondAgentUserInteraction: async () => undefined,
      onAgentEvent: () => () => undefined,
      onAuthInteraction: () => () => undefined,
      onToolApprovalRequest: () => () => undefined,
      onToolApprovalCancelled: () => () => undefined,
      onAgentUserInteractionRequest: () => () => undefined,
      onAgentUserInteractionCancelled: () => () => undefined,
      onAnalysisNotebookDraftChanged: () => () => undefined,
      onAnalysisNotebookFileChanged: () => () => undefined,
      onSessionChanged: () => () => undefined
    },
    isSendingRef: { current: false },
    projectsRef: { current: [localProjectA, remoteProjectB] },
    refreshProjects: () => undefined,
    enqueueTrustedOverlay: () => undefined,
    cancelTrustedOverlay: () => undefined,
    handleAuthInteractionEvent: () => false,
    showSettings: () => undefined,
    handleNotebookDraftChanged: () => undefined,
    handleNotebookFileChangedEvent: () => undefined,
    resetJupyterRuntimeForCwdChange: () => undefined,
    workspaceSidebarMode: 'projects'
  }

  const bgEvent: AgentEventSummary = {
    type: 'run_started',
    phiSessionId: 'phi-bg-beta',
    sessionPath: 'phi://phi-bg-beta',
    cwd: '/data/beta',
    runId: 'run-1',
    createdAt: '2026-12-18T12:00:00.000Z'
  }
  handleAgentEvent(deps, bgEvent)

  const afterBg = useSessionStore.getState()
  assert.equal(afterBg.projectSessionRefreshKey, 0)
  assert.equal(afterBg.projectSessionRefreshVersions['proj-b'], 1)
  assert.equal(afterBg.projectSessionRefreshVersions['proj-a'], undefined)

  const activeDelta: AgentEventSummary = {
    type: 'message_update',
    phiSessionId: 'phi-active',
    sessionPath: '/work/alpha/active.jsonl',
    cwd: '/work/alpha',
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', delta: 'hello', contentIndex: 0 }
  }
  const bgDelta: AgentEventSummary = {
    type: 'message_update',
    phiSessionId: 'phi-bg-beta',
    sessionPath: 'phi://phi-bg-beta',
    cwd: '/data/beta',
    message: { role: 'assistant' },
    assistantMessageEvent: { type: 'text_delta', delta: 'world', contentIndex: 0 }
  }
  handleAgentEventBatch(deps, [activeDelta, bgDelta])

  const perf = getRendererPerfSnapshot()
  assert.equal(perf.agentEvents.singleEvents, 1)
  assert.equal(perf.agentEvents.batches, 2)
  assert.equal(perf.agentEvents.activeEvents, 1)
  assert.equal(perf.agentEvents.backgroundEvents, 2)
  assert.equal(perf.projectRefresh.globalBumps, 0)
  // 1 targeted bump for proj-b (run_started) + 1 targeted bump for proj-a (idle -> running)
  assert.equal(perf.projectRefresh.targetedBumps, 2)
  assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-a'], 1)
  assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-b'], 1)
})

test('rendererPerfDiagnostics measures sidebar IPC calls, cache hits, renders, and formats summary', async () => {
  const handle = installRendererPerfDiagnostics()
  recordAppShellRender()
  recordProjectRowRender()
  recordProjectRowRender()

  await loadProjectSessionsCached('proj-a', 1, async () => [])
  await loadProjectSessionsCached('proj-a', 1, async () => [])

  const snap = handle.snapshot()
  assert.equal(snap.sidebarIpc.listProjectSessionsCalls, 1)
  assert.equal(snap.sidebarIpc.cacheHits, 1)
  assert.equal(snap.sidebarIpc.inFlight, 0)
  assert.equal(snap.renders.appShellRenders, 1)
  assert.equal(snap.renders.projectRowRenders, 2)

  const summary = formatRendererPerfSummary(snap)
  assert.match(summary, /\[Phi Perf\]/)
  assert.match(summary, /sidebarIPC: calls=1 cacheHits=1/)
  assert.match(summary, /renders: App=1 ProjectRow=2/)

  handle.reset()
  assert.equal(handle.snapshot().sidebarIpc.listProjectSessionsCalls, 0)
})

test('useSessionEventBridge does not tear down IPC subscriptions on workspaceSidebarMode changes', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const hookSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/chat/hooks/useSessionEventBridge.ts'),
    'utf8'
  )
  assert.doesNotMatch(hookSource, /workspaceSidebarMode/)
})

test('sessionStore scoped refreshes isolate ordinary vs project sessions on rename and approval', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const storeSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/stores/sessionStore.ts'),
    'utf8'
  )
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')

  // App.tsx no longer duplicates handleRespondToolApproval
  assert.doesNotMatch(appSource, /const handleRespondToolApproval =/)
  // onRenameSession scopes refresh strictly to either the target project or ordinary sessions
  assert.match(
    storeSource,
    /onRenameSession:[\s\S]{0,600}if \(targetProjectId\) \{\s*get\(\)\.bumpProjectSessionRefresh\(targetProjectId\)\s*\} else \{\s*await get\(\)\.refreshSessions\(\)\s*\}/
  )
})
