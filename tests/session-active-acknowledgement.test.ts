import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { createAgentEventReducerState } from '../src/renderer/src/lib/agentEventReducer'
import { resolveProjectIdsForSession } from '../src/renderer/src/lib/projectSessionRefresh'
import { idleSessionRuntimeState } from '../src/renderer/src/lib/sessionRuntimeState'
import {
  pendingApprovalsBySession,
  sessionAgentEventStates,
  sessionRuntimeStates,
  sessionStateKey,
  useSessionStore
} from '../src/renderer/src/stores/sessionStore'
import type { RendererApi, SessionRuntimeState, SessionSummary } from '../src/renderer/src/types'

const baseSession: SessionSummary = {
  path: 'session-a',
  id: 'session-a',
  created: '2026-09-14T00:00:00.000Z',
  modified: '2026-09-14T00:00:00.000Z',
  messageCount: 1,
  firstMessage: '完成标记确认',
  status: 'idle',
  unreadKind: null
}

function installRendererApi(api: Partial<RendererApi>): void {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { api: api as RendererApi },
    writable: true
  })
}

function resetSessionStore(): void {
  sessionRuntimeStates.clear()
  pendingApprovalsBySession.clear()
  sessionAgentEventStates.clear()
  useSessionStore.setState({
    sessions: [],
    activeSessionPath: null,
    activePhiSessionId: null,
    activeSessionName: null,
    activeCwd: '',
    activeSessionGeneration: 0,
    activeAgentEventStateKey: null,
    activeChatScrollResetKey: sessionStateKey({
      phiSessionId: null,
      path: null,
      cwd: '',
      sessionGeneration: 0
    }),
    agentEventState: createAgentEventReducerState(),
    pendingApproval: null,
    activeSessionRuntimeState: idleSessionRuntimeState(),
    projectSessionRefreshKey: 0,
    draftInputs: {}
  })
}

beforeEach(() => {
  resetSessionStore()
})

afterEach(() => {
  resetSessionStore()
  Reflect.deleteProperty(globalThis, 'window')
})

test('active session acknowledgement clears terminal unread state without switching sessions', async () => {
  const completedState: SessionRuntimeState = {
    status: 'completed_unread',
    unreadKind: 'completed',
    lastRunOutcome: 'completed',
    lastActivityAt: '2026-09-14T00:01:00.000Z'
  }
  const activeStateKey = sessionStateKey({
    path: baseSession.path,
    phiSessionId: null,
    cwd: '/workspace',
    sessionGeneration: 3
  })
  const calls: string[] = []

  sessionRuntimeStates.set(activeStateKey, completedState)
  useSessionStore.setState({
    sessions: [{ ...baseSession, ...completedState }],
    activeSessionPath: baseSession.path,
    activePhiSessionId: null,
    activeCwd: '/workspace',
    activeSessionGeneration: 3,
    activeAgentEventStateKey: activeStateKey,
    activeSessionRuntimeState: completedState
  })
  installRendererApi({
    acknowledgeSession: async (path) => {
      calls.push(path)
      return {
        ...baseSession,
        status: 'idle',
        unreadKind: null,
        lastRunOutcome: 'completed',
        lastActivityAt: '2026-09-14T00:01:00.000Z'
      }
    }
  })

  assert.equal(await useSessionStore.getState().acknowledgeActiveSession(), true)

  const nextState = useSessionStore.getState()
  assert.deepEqual(calls, [baseSession.path])
  assert.equal(nextState.activeSessionRuntimeState.status, 'idle')
  assert.equal(nextState.activeSessionRuntimeState.unreadKind, null)
  assert.equal(nextState.sessions[0]?.status, 'idle')
  assert.equal(nextState.sessions[0]?.unreadKind, null)
  assert.equal(nextState.projectSessionRefreshKey, 1)
  assert.equal(sessionRuntimeStates.get(activeStateKey)?.unreadKind, null)
})

test('active session acknowledgement does not clear approval attention', async () => {
  const approvalState: SessionRuntimeState = {
    status: 'needs_approval',
    unreadKind: 'approval',
    currentRunId: 'run-approval'
  }
  const calls: string[] = []

  useSessionStore.setState({
    sessions: [{ ...baseSession, ...approvalState }],
    activeSessionPath: baseSession.path,
    activePhiSessionId: null,
    activeCwd: '/workspace',
    activeSessionGeneration: 3,
    activeSessionRuntimeState: approvalState
  })
  installRendererApi({
    acknowledgeSession: async (path) => {
      calls.push(path)
      return null
    }
  })

  assert.equal(await useSessionStore.getState().acknowledgeActiveSession(), false)
  assert.deepEqual(calls, [])
  assert.equal(useSessionStore.getState().activeSessionRuntimeState.unreadKind, 'approval')
})

test('current session keeps visible messages when an existing path gains a Phi id', () => {
  const pathStateKey = sessionStateKey({
    phiSessionId: null,
    path: baseSession.path,
    cwd: '/workspace',
    sessionGeneration: 3
  })
  const phiStateKey = sessionStateKey({
    phiSessionId: 'phi-session-1',
    path: baseSession.path,
    cwd: '/workspace',
    sessionGeneration: 3
  })
  const visibleState = createAgentEventReducerState([
    { id: 'user-local', role: 'user', content: 'hello' }
  ])

  sessionAgentEventStates.set(pathStateKey, visibleState)
  useSessionStore.setState({
    activeSessionPath: baseSession.path,
    activePhiSessionId: null,
    activeCwd: '/workspace',
    activeSessionGeneration: 3,
    activeAgentEventStateKey: pathStateKey,
    activeChatScrollResetKey: pathStateKey,
    agentEventState: visibleState
  })

  useSessionStore.getState().applyCurrentSession({
    path: baseSession.path,
    phiSessionId: 'phi-session-1',
    cwd: '/workspace',
    sessionGeneration: 3,
    permissionMode: 'auto',
    status: 'idle',
    unreadKind: null,
    messages: []
  })

  const nextState = useSessionStore.getState()
  assert.equal(nextState.activeAgentEventStateKey, phiStateKey)
  assert.equal(nextState.activeChatScrollResetKey, pathStateKey)
  assert.deepEqual(
    nextState.agentEventState.messages.map((message) => message.id),
    ['user-local']
  )
  assert.deepEqual(
    sessionAgentEventStates.get(phiStateKey)?.messages.map((message) => message.id),
    ['user-local']
  )
})

test('current session keeps visible messages and scroll key when a fresh chat materializes', () => {
  const freshStateKey = sessionStateKey({
    phiSessionId: null,
    path: null,
    cwd: '/workspace',
    sessionGeneration: 4
  })
  const materializedStateKey = sessionStateKey({
    phiSessionId: 'phi-session-2',
    path: 'phi-session:phi-session-2',
    cwd: '/workspace',
    sessionGeneration: 4
  })
  const visibleState = createAgentEventReducerState([
    { id: 'user-local', role: 'user', content: 'first message' }
  ])

  sessionAgentEventStates.set(freshStateKey, visibleState)
  useSessionStore.setState({
    activeSessionPath: null,
    activePhiSessionId: null,
    activeCwd: '/workspace',
    activeSessionGeneration: 4,
    activeAgentEventStateKey: freshStateKey,
    activeChatScrollResetKey: freshStateKey,
    agentEventState: visibleState
  })

  useSessionStore.getState().applyCurrentSession({
    path: 'phi-session:phi-session-2',
    phiSessionId: 'phi-session-2',
    cwd: '/workspace',
    sessionGeneration: 4,
    permissionMode: 'auto',
    status: 'idle',
    unreadKind: null,
    messages: []
  })

  const nextState = useSessionStore.getState()
  assert.equal(nextState.activeAgentEventStateKey, materializedStateKey)
  assert.equal(nextState.activeChatScrollResetKey, freshStateKey)
  assert.deepEqual(
    nextState.agentEventState.messages.map((message) => message.id),
    ['user-local']
  )
  assert.deepEqual(
    sessionAgentEventStates.get(materializedStateKey)?.messages.map((message) => message.id),
    ['user-local']
  )
})

test('applying the current session keeps a generated title for the open tab', () => {
  useSessionStore.setState({
    sessions: [{ ...baseSession, phiSessionId: 'phi-session-1', name: '分三步：读 README' }]
  })

  useSessionStore.getState().applyCurrentSession({
    path: 'phi-session:phi-session-1',
    phiSessionId: 'phi-session-1',
    name: '读README列src目录写总结',
    cwd: '/workspace',
    sessionGeneration: 3,
    permissionMode: 'auto',
    status: 'idle',
    unreadKind: null
  })

  const nextState = useSessionStore.getState()
  assert.equal(nextState.activeSessionName, '读README列src目录写总结')
  assert.equal(nextState.sessions[0]?.name, '读README列src目录写总结')

  useSessionStore.getState().applyCurrentSession({
    path: null,
    cwd: '/workspace',
    sessionGeneration: 4,
    permissionMode: 'auto',
    status: 'idle',
    unreadKind: null
  })
  assert.equal(useSessionStore.getState().activeSessionName, null)
})

test('chat interactions are wired to acknowledge the active session marker', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const chatViewSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/chat/ChatView.tsx'),
    'utf8'
  )

  assert.match(appSource, /acknowledgeActiveSessionInteraction/)
  assert.match(appSource, /acknowledgeVisibleActiveConversation/)
  assert.match(appSource, /onAcknowledgeActiveSession=\{acknowledgeActiveSessionInteraction\}/)
  assert.match(chatViewSource, /onAcknowledgeActiveSession\?: \(\) => void/)
  assert.match(chatViewSource, /onPointerDownCapture=\{onAcknowledgeActiveSession\}/)
  assert.match(chatViewSource, /onFocusCapture=\{onAcknowledgeActiveSession\}/)
  assert.match(chatViewSource, /onWheelCapture=\{onAcknowledgeActiveSession\}/)
  assert.match(chatViewSource, /onKeyDownCapture=\{onAcknowledgeActiveSession\}/)
})

test('applyCurrentSession bumps targeted project refresh version when a project session clears completed_unread', () => {
  const completedState: SessionRuntimeState = {
    status: 'completed_unread',
    unreadKind: 'completed',
    lastRunOutcome: 'completed',
    lastActivityAt: '2026-09-14T00:01:00.000Z'
  }
  const projectSessionKey = sessionStateKey({
    phiSessionId: 'phi-proj-1',
    path: 'phi-session:phi-proj-1',
    cwd: '/workspace/b-9-4',
    sessionGeneration: 1
  })
  sessionRuntimeStates.set(projectSessionKey, completedState)
  useSessionStore.setState({
    projectSessionRefreshVersions: {},
    projectSessionRefreshSequence: 0
  })

  // Opening the project session returns acknowledged idle state from main.
  useSessionStore.getState().applyCurrentSession({
    path: 'phi-session:phi-proj-1',
    phiSessionId: 'phi-proj-1',
    projectId: 'proj-b-9-4',
    cwd: '/workspace/b-9-4',
    sessionGeneration: 1,
    permissionMode: 'auto',
    status: 'idle',
    unreadKind: null,
    lastRunOutcome: 'completed',
    lastActivityAt: '2026-09-14T00:01:00.000Z'
  })

  const afterOpen = useSessionStore.getState()
  assert.equal(afterOpen.projectSessionRefreshVersions['proj-b-9-4'], 1)
  assert.equal(afterOpen.projectSessionRefreshSequence, 1)
  assert.equal(sessionRuntimeStates.get(projectSessionKey)?.unreadKind, null)

  // Re-applying the same idle state must NOT trigger redundant project refreshes.
  useSessionStore.getState().applyCurrentSession({
    path: 'phi-session:phi-proj-1',
    phiSessionId: 'phi-proj-1',
    projectId: 'proj-b-9-4',
    cwd: '/workspace/b-9-4',
    sessionGeneration: 1,
    permissionMode: 'auto',
    status: 'idle',
    unreadKind: null,
    lastRunOutcome: 'completed',
    lastActivityAt: '2026-09-14T00:01:00.000Z'
  })
  assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-b-9-4'], 1)
})

test('acknowledgeActiveSession refreshes stale project sidebar state even when main already cleared unreadKind on disk', async () => {
  const activeKey = sessionStateKey({
    phiSessionId: 'phi-proj-2',
    path: 'phi-session:phi-proj-2',
    cwd: '/workspace/b-7-10',
    sessionGeneration: 2
  })
  sessionRuntimeStates.set(activeKey, {
    status: 'idle',
    unreadKind: null,
    lastRunOutcome: 'completed',
    lastActivityAt: '2026-09-14T00:02:00.000Z'
  })
  useSessionStore.setState({
    activeSessionPath: 'phi-session:phi-proj-2',
    activePhiSessionId: 'phi-proj-2',
    activeProjectId: 'proj-b-7-10',
    activeCwd: '/workspace/b-7-10',
    activeSessionGeneration: 2,
    activeAgentEventStateKey: activeKey,
    activeSessionRuntimeState: {
      status: 'idle',
      unreadKind: null,
      lastRunOutcome: 'completed',
      lastActivityAt: '2026-09-14T00:02:00.000Z'
    },
    projectSessionRefreshVersions: {},
    projectSessionRefreshSequence: 0
  })
  installRendererApi({
    // Main returns null because switchSession already cleared unreadKind on disk.
    acknowledgeSession: async () => null
  })

  assert.equal(await useSessionStore.getState().acknowledgeActiveSession({ force: true }), true)
  const next = useSessionStore.getState()
  assert.equal(next.projectSessionRefreshVersions['proj-b-7-10'], 1)
  assert.equal(next.activeSessionRuntimeState.status, 'idle')
  assert.equal(next.activeSessionRuntimeState.unreadKind, null)
})

test('acknowledgeActiveSession with force does not clear a busy or approval-pending session when main returns null', async () => {
  const approvalState: SessionRuntimeState = {
    status: 'needs_approval',
    unreadKind: 'approval',
    currentRunId: 'run-approval-2'
  }
  const activeKey = sessionStateKey({
    phiSessionId: 'phi-proj-3',
    path: 'phi-session:phi-proj-3',
    cwd: '/workspace/b-7-10',
    sessionGeneration: 2
  })
  sessionRuntimeStates.set(activeKey, approvalState)
  useSessionStore.setState({
    activeSessionPath: 'phi-session:phi-proj-3',
    activePhiSessionId: 'phi-proj-3',
    activeProjectId: 'proj-b-7-10',
    activeCwd: '/workspace/b-7-10',
    activeSessionGeneration: 2,
    activeAgentEventStateKey: activeKey,
    activeSessionRuntimeState: approvalState,
    projectSessionRefreshVersions: {}
  })
  installRendererApi({
    acknowledgeSession: async () => null
  })

  assert.equal(await useSessionStore.getState().acknowledgeActiveSession({ force: true }), false)
  assert.equal(useSessionStore.getState().activeSessionRuntimeState.status, 'needs_approval')
  assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-b-7-10'], undefined)
})

test('acknowledgeActiveSession clears zombie completed_unread and preserves failed status when main returns null', async () => {
  const zombieKey = sessionStateKey({
    phiSessionId: 'phi-proj-4',
    path: 'phi-session:phi-proj-4',
    cwd: '/workspace/b-7-10',
    sessionGeneration: 2
  })
  const zombieState: SessionRuntimeState = {
    status: 'completed_unread',
    unreadKind: null,
    lastRunOutcome: 'completed'
  }
  sessionRuntimeStates.set(zombieKey, zombieState)
  useSessionStore.setState({
    activeSessionPath: 'phi-session:phi-proj-4',
    activePhiSessionId: 'phi-proj-4',
    activeProjectId: 'proj-b-7-10',
    activeCwd: '/workspace/b-7-10',
    activeSessionGeneration: 2,
    activeAgentEventStateKey: zombieKey,
    activeSessionRuntimeState: zombieState,
    projectSessionRefreshVersions: {},
    projectSessionRefreshSequence: 0
  })
  installRendererApi({
    acknowledgeSession: async () => null
  })

  // Without force, completed_unread with null unreadKind must still trigger acknowledgement.
  assert.equal(await useSessionStore.getState().acknowledgeActiveSession(), true)
  assert.equal(useSessionStore.getState().activeSessionRuntimeState.status, 'idle')

  const failedKey = sessionStateKey({
    phiSessionId: 'phi-proj-5',
    path: 'phi-session:phi-proj-5',
    cwd: '/workspace/b-7-10',
    sessionGeneration: 2
  })
  const failedState: SessionRuntimeState = {
    status: 'failed',
    unreadKind: null,
    lastRunOutcome: 'failed'
  }
  sessionRuntimeStates.set(failedKey, failedState)
  useSessionStore.setState({
    activeSessionPath: 'phi-session:phi-proj-5',
    activePhiSessionId: 'phi-proj-5',
    activeProjectId: 'proj-b-7-10',
    activeCwd: '/workspace/b-7-10',
    activeSessionGeneration: 2,
    activeAgentEventStateKey: failedKey,
    activeSessionRuntimeState: failedState
  })

  assert.equal(await useSessionStore.getState().acknowledgeActiveSession({ force: true }), true)
  assert.equal(useSessionStore.getState().activeSessionRuntimeState.status, 'failed')
  assert.equal(useSessionStore.getState().activeSessionRuntimeState.unreadKind, null)
})

test('in-flight acknowledgeActiveSession does not leak a newly selected failed session state onto the departing session', async () => {
  const departingKey = sessionStateKey({
    phiSessionId: 'phi-departing',
    path: 'phi-session:phi-departing',
    cwd: '/workspace/proj-a',
    sessionGeneration: 1
  })
  const departingState: SessionRuntimeState = {
    status: 'completed_unread',
    unreadKind: 'completed',
    lastRunOutcome: 'completed',
    lastActivityAt: '2026-09-14T00:05:00.000Z'
  }
  const failedOtherKey = sessionStateKey({
    phiSessionId: 'phi-other-failed',
    path: 'phi-session:phi-other-failed',
    cwd: '/workspace/proj-b',
    sessionGeneration: 2
  })
  const failedOtherState: SessionRuntimeState = {
    status: 'failed',
    unreadKind: null,
    lastRunOutcome: 'failed',
    lastActivityAt: '2026-09-14T00:06:00.000Z'
  }

  sessionRuntimeStates.set(departingKey, departingState)
  sessionRuntimeStates.set(failedOtherKey, failedOtherState)
  useSessionStore.setState({
    activeSessionPath: 'phi-session:phi-departing',
    activePhiSessionId: 'phi-departing',
    activeProjectId: 'proj-a',
    activeCwd: '/workspace/proj-a',
    activeSessionGeneration: 1,
    activeAgentEventStateKey: departingKey,
    activeSessionRuntimeState: departingState,
    projectSessionRefreshVersions: {},
    projectSessionRefreshSequence: 0
  })

  let resolveAck!: (value: SessionSummary | null) => void
  installRendererApi({
    acknowledgeSession: () =>
      new Promise<SessionSummary | null>((done) => {
        resolveAck = done
      })
  })

  const pendingAck = useSessionStore.getState().acknowledgeActiveSession()

  // User switches to another session (which is failed) and evicts departingKey before IPC resolves.
  sessionRuntimeStates.delete(departingKey)
  useSessionStore.setState({
    activeSessionPath: 'phi-session:phi-other-failed',
    activePhiSessionId: 'phi-other-failed',
    activeProjectId: 'proj-b',
    activeCwd: '/workspace/proj-b',
    activeSessionGeneration: 2,
    activeAgentEventStateKey: failedOtherKey,
    activeSessionRuntimeState: failedOtherState
  })

  // Main returns null (e.g. manifest already acknowledged on disk).
  resolveAck(null)
  assert.equal(await pendingAck, true)

  // Departing session must settle as completed idle (NOT contaminated by failedOtherState), and proj-a must refresh.
  assert.deepEqual(sessionRuntimeStates.get(departingKey), {
    status: 'idle',
    unreadKind: null,
    lastRunOutcome: 'completed',
    lastActivityAt: '2026-09-14T00:05:00.000Z'
  })
  assert.equal(useSessionStore.getState().activeSessionRuntimeState.status, 'failed')
  assert.equal(useSessionStore.getState().projectSessionRefreshVersions['proj-a'], 1)
})

test('resolveProjectIdsForSession matches symlink realPath, SSH canonicalRoot, and remote-project-anchors cwd', () => {
  const projects = [
    {
      id: 'proj-local-symlink',
      name: 'Local Symlink',
      workingDirectory: '/Users/dev/link-proj',
      location: {
        kind: 'local' as const,
        path: '/Users/dev/link-proj',
        realPath: '/Volumes/Data/real-proj'
      },
      permissionMode: 'auto' as const,
      createdAt: '2026-09-14T00:00:00.000Z',
      updatedAt: '2026-09-14T00:00:00.000Z'
    },
    {
      id: 'proj-ssh-1',
      name: 'Remote Cluster',
      workingDirectory: '~/work/rnaseq',
      location: {
        kind: 'ssh' as const,
        hostId: 'host-1',
        remoteRoot: '~/work/rnaseq',
        canonicalRoot: '/home/ubuntu/work/rnaseq'
      },
      permissionMode: 'auto' as const,
      createdAt: '2026-09-14T00:00:00.000Z',
      updatedAt: '2026-09-14T00:00:00.000Z'
    }
  ]

  assert.deepEqual(resolveProjectIdsForSession({ cwd: '/Volumes/Data/real-proj/' }, projects), [
    'proj-local-symlink'
  ])
  assert.deepEqual(resolveProjectIdsForSession({ cwd: '/home/ubuntu/work/rnaseq/' }, projects), [
    'proj-ssh-1'
  ])
  assert.deepEqual(
    resolveProjectIdsForSession(
      { cwd: '/Users/dev/.phi/agent/remote-project-anchors/proj-ssh-1' },
      projects
    ),
    ['proj-ssh-1']
  )
})
