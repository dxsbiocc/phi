import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  KERNEL_EVENT_CONTROLLER_SUPERSEDED,
  type KernelEventFrame,
  type KernelHelloResult
} from '../src/shared/kernel-protocol'
import type { RemoteProjectConnectionState } from '../src/shared/projectLocation'
import type { Project } from '../src/main/agent/projects'
import { RemoteProjectConnectionTracker } from '../src/main/agent/remote-project-connection'
import { createPhiSession } from '../src/main/agent/session/session-store'
import { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import {
  KernelEngineError,
  type KernelSessionClient,
  type KernelSessionConnection
} from '../src/main/agent/engine/kernel-session-support'
import { SessionRoutingEngine } from '../src/main/agent/engine/session-routing-engine'
import {
  createRuntimeSessionManager,
  RuntimeAgentSessionProxy
} from '../src/main/agent/runtime/runtime-adapter'
import { SessionLifecycle } from '../src/main/agent/session/session-lifecycle'
import { createSessionSwitching } from '../src/main/session-runtime/session-switching'
import { applyRemoteProjectConnectionChange } from '../src/renderer/src/useProjects'
import type { PhiEngine, PhiSessionCreateParams } from '../src/main/agent/engine/types'

function makeRemoteProject(id: string, hostProfileId = 'ssh-config:GPU'): Project {
  return {
    id,
    name: id,
    path: `/remote/${id}`,
    addedAt: '2026-12-25T00:00:00.000Z',
    location: {
      kind: 'ssh',
      hostProfileId,
      canonicalRoot: `/remote/${id}`,
      displayPath: `/remote/${id}`,
      hostLabel: 'GPU'
    }
  }
}

function makeFakeKernelConnection(
  kernelInstanceId: string,
  options: {
    onPrompt?: (sessionId: string, text: string) => void
  } = {}
): {
  connection: KernelSessionConnection
  emitEvent: (event: KernelEventFrame) => void
  emitClose: () => void
  promptCalls: Array<{ sessionId: string; text: string }>
} {
  const eventListeners = new Set<(event: KernelEventFrame) => void>()
  const closeListeners = new Set<() => void>()
  const promptCalls: Array<{ sessionId: string; text: string }> = []
  let seq = 0

  const greeting: KernelHelloResult = {
    protocol: { major: 1, minor: 9 },
    kernelVersion: '0.1.0',
    kernelInstanceId,
    capabilities: ['session.create', 'session.open', 'session.prompt', 'events.subscribe'],
    lastSeq: 0,
    runtime: { home: '/remote/kernel-home', agentDir: '/remote/kernel-home/agent' }
  }

  const client: KernelSessionClient = {
    async subscribe() {
      return { replayed: 0, replayGap: false, lastSeq: seq }
    },
    async request(method, params, scope) {
      if (method === 'events.subscribe') {
        return { replayed: 0, replayGap: false, lastSeq: seq }
      }
      if (method === 'session.create') {
        const sessionId = `ksess-${kernelInstanceId}-${++seq}`
        return {
          sessionId,
          sessionFile: `/remote/kernel-home/agent/phi-kernel/sessions/${sessionId}/journal.jsonl`
        }
      }
      if (method === 'session.open') {
        const sessionId = (params as { sessionId?: string })?.sessionId ?? 'ksess-reopened'
        return { sessionId }
      }
      if (method === 'session.snapshot') {
        return {
          sessionId: scope?.sessionId ?? 'ksess-1',
          cwd: '/remote/proj-a',
          messages: [],
          isStreaming: false
        }
      }
      if (method === 'session.prompt') {
        const sessionId = scope?.sessionId ?? 'ksess-1'
        const text = String((params as { text?: unknown })?.text ?? '')
        const runId = `run-${++seq}`
        promptCalls.push({ sessionId, text })
        options.onPrompt?.(sessionId, text)
        queueMicrotask(() => {
          const done: KernelEventFrame = {
            seq: ++seq,
            type: 'run.completed',
            sessionId,
            runId,
            payload: { runId, status: 'completed' }
          }
          for (const listener of [...eventListeners]) listener(done)
        })
        return { runId }
      }
      if (method === 'session.close') {
        return { closed: true }
      }
      return {}
    },
    registerHostHandler() {
      return () => undefined
    },
    onEvent(listener) {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    }
  }

  const connection: KernelSessionConnection = {
    client,
    greeting,
    runtimeRoot: '/remote/runtime',
    async close() {
      // no-op in test
    }
  }

  return {
    connection,
    emitEvent(event) {
      for (const listener of [...eventListeners]) listener(event)
    },
    emitClose() {
      for (const listener of [...closeListeners]) listener()
    },
    promptCalls
  }
}

function makeDummyLegacyEngine(): PhiEngine {
  return {
    decisions: {} as PhiEngine['decisions'],
    sessions: {
      create: async () => {
        throw new Error('legacy create should not be called')
      },
      prompt: async () => {
        throw new Error('legacy prompt should not be called')
      },
      abort: async () => ({}),
      dispose: async () => undefined,
      setModel: async () => ({}),
      setThinkingLevel: async () => ({}),
      rename: async () => ({}),
      contextUsage: async () => null,
      compact: async () => {
        throw new Error('not used')
      },
      setAutoCompactionSettings: async () => {
        throw new Error('not used')
      },
      enterPlanMode: async () => undefined,
      cancelPlanMode: async () => false,
      has: () => false
    },
    history: {
      list: async () => [],
      open: async () => ({}),
      fork: async () => ({}),
      rename: async () => undefined
    },
    events: {
      onSessionEvent: () => () => undefined,
      onSessionState: () => () => undefined,
      onToolApproval: () => () => undefined,
      respondToolApproval: async () => undefined
    },
    models: {} as PhiEngine['models'],
    resources: { reload: async () => undefined },
    mcp: {} as PhiEngine['mcp'],
    memory: {} as PhiEngine['memory'],
    settings: {} as PhiEngine['settings'],
    agentRuns: {} as PhiEngine['agentRuns'],
    shellJobs: {} as PhiEngine['shellJobs'],
    host: { register: () => () => undefined },
    stop: async () => undefined
  }
}

test('background workspace observe() and non-user check() must NOT clear a NOT_CONTROLLER takeover banner', async () => {
  const projA = makeRemoteProject('proj-a', 'ssh-config:GPU')
  const states = new Map<string, RemoteProjectConnectionState>()
  const tracker = new RemoteProjectConnectionTracker({
    getProject: (id) => (id === projA.id ? projA : undefined),
    getManifest: () =>
      ({
        id: 'sess-1',
        projectId: projA.id,
        projectLocation: projA.location
      }) as never,
    setState: (id, state) => states.set(id, state),
    resolvePath: async () => ({ canonicalPath: '/remote/proj-a' }) as never,
    releaseProjectHosts: () => undefined
  })

  tracker.noteHostDisconnected(
    projA.id,
    new KernelEngineError(
      'NOT_CONTROLLER',
      'Another connection took over this remote kernel instance.'
    )
  )
  assert.equal(states.get(projA.id)?.phase, 'offline')
  assert.match(states.get(projA.id)?.message ?? '', /接管/)

  // Background workspace SSH read succeeds — must NOT hide the kernel takeover banner!
  await tracker.observe(projA.id, async () => ({ files: [] }))
  assert.equal(
    states.get(projA.id)?.phase,
    'offline',
    'background workspace observe() must not erase NOT_CONTROLLER takeover state'
  )

  // Non-user-initiated background check (e.g. switching projects/sessions) must NOT hide it either!
  const bgCheck = await tracker.check('sess-1', projA.id)
  assert.equal(
    bgCheck.phase,
    'offline',
    'background check() without userInitiated must not erase NOT_CONTROLLER takeover state'
  )
})

test('user-initiated Reconnect reclaims superseded remote kernel host and unblocks cached session prompt', async () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const tempAgentDir = mkdtempSync(join(tmpdir(), 'phi-takeover-recovery-'))
  process.env.PI_CODING_AGENT_DIR = tempAgentDir
  try {
    const projA = makeRemoteProject('proj-a', 'ssh-config:GPU')
    const projB = makeRemoteProject('proj-b', 'ssh-config:GPU')
    const projects = new Map<string, Project>([
      [projA.id, projA],
      [projB.id, projB]
    ])
    const states = new Map<string, RemoteProjectConnectionState>()
    const manifestA = createPhiSession({
      kind: 'project',
      cwd: projA.path,
      permissionMode: 'ask',
      projectId: projA.id,
      projectLocation: projA.location
    }).manifest
    const manifestB = createPhiSession({
      kind: 'project',
      cwd: projB.path,
      permissionMode: 'ask',
      projectId: projB.id,
      projectLocation: projB.location
    }).manifest

    let launchCount = 0
    const connections: Array<ReturnType<typeof makeFakeKernelConnection>> = []

    const factory = new KernelSessionFactory({
      launchRemote: async () => {
        launchCount += 1
        const fake = makeFakeKernelConnection(`inst-${launchCount}`)
        connections.push(fake)
        return fake.connection
      },
      onHostDisconnected: ({ projectIds, error }) => {
        for (const id of projectIds) {
          tracker.noteHostDisconnected(id, error)
        }
      }
    })

    const routingEngine = new SessionRoutingEngine(makeDummyLegacyEngine(), () => factory)
    const lifecycles = new Map<string, SessionLifecycle<RuntimeAgentSessionProxy>>([
      [manifestA.sessionId, new SessionLifecycle<RuntimeAgentSessionProxy>()],
      [manifestB.sessionId, new SessionLifecycle<RuntimeAgentSessionProxy>()]
    ])
    let generation = 0
    const getOrCreateSession = async (
      phiSessionId: string,
      project: Project
    ): Promise<RuntimeAgentSessionProxy> => {
      const lifecycle = lifecycles.get(phiSessionId)!
      const record = lifecycle.getOrCreate(
        { path: `phi-session:${phiSessionId}`, cwd: project.path, permissionMode: 'ask' },
        async () => {
          const runtimeSessionId = `runtime-${phiSessionId}-${++generation}`
          const params: PhiSessionCreateParams = {
            sessionId: runtimeSessionId,
            phiSessionId,
            cwd: project.path,
            agentDir: tempAgentDir,
            sessionManager: { kind: 'new', cwd: project.path },
            model: { provider: 'openai', id: 'gpt-5', name: 'GPT-5' },
            remoteProject: {
              phiSessionId,
              projectId: project.id,
              location: project.location as Extract<Project['location'], { kind: 'ssh' }>
            }
          }
          const created = await routingEngine.sessions.create(params)
          return new RuntimeAgentSessionProxy(
            routingEngine,
            params.sessionId,
            createRuntimeSessionManager(project.path),
            created.state,
            [],
            async () => (await routingEngine.sessions.create(params)).state
          )
        }
      )
      return record.promise
    }

    const tracker = new RemoteProjectConnectionTracker({
      getProject: (id) => projects.get(id),
      getManifest: (id) => (id === manifestA.sessionId ? manifestA : manifestB),
      setState: (id, state) => states.set(id, state),
      resolvePath: async () => ({ canonicalPath: '/remote/proj-a' }) as never,
      releaseProjectHosts: () => undefined,
      reclaimRemoteHost: async (hostProfileId) => {
        await factory.reclaimSupersededHost(`ssh:${hostProfileId}`)
        for (const lifecycle of lifecycles.values()) {
          const previous = lifecycle.advance()
          if (previous) {
            const oldProxy = await previous.promise.catch(() => null)
            await oldProxy?.dispose().catch(() => undefined)
          }
        }
      }
    })

    const proxyA1 = await getOrCreateSession(manifestA.sessionId, projA)
    await getOrCreateSession(manifestB.sessionId, projB)

    assert.equal(launchCount, 1)

    // Another app takes over the remote kernel!
    connections[0].emitEvent({
      seq: 10,
      type: KERNEL_EVENT_CONTROLLER_SUPERSEDED,
      payload: { reason: 'takeover' }
    })
    connections[0].emitClose()

    assert.equal(states.get(projA.id)?.phase, 'offline')
    assert.equal(states.get(projB.id)?.phase, 'offline')

    // Invariant 1: plain prompt BEFORE clicking Reconnect must NOT silently steal control.
    await assert.rejects(() => proxyA1.prompt('继续'), /NOT_CONTROLLER|Another connection took over/)
    assert.equal(launchCount, 1, 'prompt before Reconnect must not silently re-launch kernel')

    // User clicks「重连」(userInitiated: true) on project A!
    const reconnectState = await tracker.check(manifestA.sessionId, projA.id, {
      userInitiated: true
    })
    assert.equal(reconnectState.phase, 'reachable')
    assert.equal(
      states.get(projB.id)?.phase,
      'reachable',
      'sibling project sharing the same SSH host should also leave takeover-offline state'
    )

    // Now sending "继续" on BOTH sessions (re-resolved via SessionLifecycle) MUST succeed!
    const proxyA2 = await getOrCreateSession(manifestA.sessionId, projA)
    await proxyA2.prompt('继续')
    assert.equal(launchCount, 2, 'fresh kernel host should be launched after explicit Reconnect')
    assert.equal(connections[1].promptCalls.length, 1)
    assert.equal(connections[1].promptCalls[0].text, '继续')

    const proxyB2 = await getOrCreateSession(manifestB.sessionId, projB)
    await proxyB2.prompt('继续 B')
    assert.equal(connections[1].promptCalls.length, 2)
    assert.equal(connections[1].promptCalls[1].text, '继续 B')

    await factory.stop()
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(tempAgentDir, { recursive: true, force: true })
  }
})

test('invalidateRemoteHostSessions retires current and background sessions on the target SSH host without touching other hosts or local sessions', async () => {
  const gpuProjA = makeRemoteProject('gpu-a', 'ssh-config:GPU')
  const gpuProjB = makeRemoteProject('gpu-b', 'ssh-config:GPU')
  const otherProj = makeRemoteProject('cpu-c', 'ssh-config:CPU')

  const manifests = new Map<string, { projectLocation?: Project['location'] }>([
    ['phi-gpu-a', { projectLocation: gpuProjA.location }],
    ['phi-gpu-b', { projectLocation: gpuProjB.location }],
    ['phi-cpu-c', { projectLocation: otherProj.location }],
    ['phi-local', { projectLocation: { kind: 'local' } }]
  ])

  const lifecyclesMap = new Map<string, SessionLifecycle<{ id: string }>>()
  const ensureLifecycle = (key: string): SessionLifecycle<{ id: string }> => {
    let lc = lifecyclesMap.get(key)
    if (!lc) {
      lc = new SessionLifecycle<{ id: string }>()
      lifecyclesMap.set(key, lc)
    }
    return lc
  }

  for (const key of manifests.keys()) {
    const lc = ensureLifecycle(key)
    await lc.getOrCreate({ path: `phi-session:${key}`, cwd: '/tmp', permissionMode: 'ask' }, async () => ({
      id: key
    })).promise
  }

  const cleaned: string[] = []
  const switching = createSessionSwitching<{ id: string }, { phiSessionId: string; runId: string; cancelled: boolean }>(
    {
      state: {
        sessionState: {
          sessionKey: 'phi-gpu-a',
          cwd: gpuProjA.path,
          permissionMode: 'ask',
          switchTo: () => undefined
        } as never,
        sessionKeys: {
          canonicalize: (key: string) => key,
          createKey: (path?: string) => path ?? 'default',
          phiSessionIdFor: (key: string) => key
        } as never,
        lifecycles: {
          forKey: ensureLifecycle,
          entries: () => lifecyclesMap.entries()
        } as never,
        promptRuns: {
          activeRun: () => undefined,
          activeEntries: () => [],
          advanceGeneration: () => undefined
        } as never,
        permissionModes: new Map()
      },
      sessions: {
        linkPhiManagedSessionKey: () => undefined,
        resolveSessionPermissionMode: () => 'ask',
        getCurrentSessionPayload: () => ({}) as never,
        getNoProjectTaskFolder: () => '/tmp'
      },
      creation: {
        getSelectedThinkingLevel: () => undefined,
        ensureRemoteProjectAnchor: () => undefined
      },
      invalidation: {
        loadedSkillNamesBySession: new Map(),
        cancelBrowserRun: () => undefined,
        cleanupBrowserRunTabs: async () => undefined,
        cancelPendingRunWaits: () => undefined,
        cleanupSessionRecord: async (record) => {
          const resolved = await record?.promise.catch(() => null)
          if (resolved) cleaned.push(resolved.id)
        }
      },
      browser: { getRegistry: () => null },
      events: { notifySessionChanged: () => undefined, writeAppLog: () => undefined },
      stores: {
        findPhiSessionById: (id) => manifests.get(id) as never
      } as never
    }
  )

  await switching.invalidateRemoteHostSessions('ssh-config:GPU')
  // Wait one microtask for fire-and-forget cleanupSessionRecord
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(lifecyclesMap.get('phi-gpu-a')?.currentRecord, null, 'active GPU session retired')
  assert.equal(
    lifecyclesMap.get('phi-gpu-b')?.currentRecord,
    null,
    'background GPU session retired'
  )
  assert.notEqual(
    lifecyclesMap.get('phi-cpu-c')?.currentRecord,
    null,
    'other SSH host session must remain intact'
  )
  assert.notEqual(
    lifecyclesMap.get('phi-local')?.currentRecord,
    null,
    'local session must remain intact'
  )
  assert.deepEqual(cleaned.sort(), ['phi-gpu-a', 'phi-gpu-b'])
})

test('onHostConnected clears superseded banner state across all projects sharing the SSH host', () => {
  const projA = makeRemoteProject('proj-a', 'ssh-config:GPU')
  const projB = makeRemoteProject('proj-b', 'ssh-config:GPU')
  const projOther = makeRemoteProject('proj-other', 'ssh-config:CPU')
  const projects = new Map<string, Project>([
    [projA.id, projA],
    [projB.id, projB],
    [projOther.id, projOther]
  ])
  const states = new Map<string, RemoteProjectConnectionState>()
  const tracker = new RemoteProjectConnectionTracker({
    getProject: (id) => projects.get(id),
    setState: (id, state) => states.set(id, state),
    releaseProjectHosts: () => undefined
  })

  const takeoverErr = new KernelEngineError('NOT_CONTROLLER', 'Another connection took over.')
  tracker.noteHostDisconnected(projA.id, takeoverErr)
  tracker.noteHostDisconnected(projB.id, takeoverErr)
  tracker.noteHostDisconnected(projOther.id, takeoverErr)

  assert.equal(states.get(projA.id)?.phase, 'offline')
  assert.equal(states.get(projB.id)?.phase, 'offline')
  assert.equal(states.get(projOther.id)?.phase, 'offline')

  tracker.noteHostConnected('ssh-config:GPU')
  assert.equal(states.get(projA.id)?.phase, 'reachable')
  assert.equal(states.get(projB.id)?.phase, 'reachable')
  assert.equal(
    states.get(projOther.id)?.phase,
    'offline',
    'other SSH host must remain offline'
  )
})

test('concurrent NOT_CONTROLLER arriving mid-Reconnect is never clobbered by stale Reconnect completion', async () => {
  const projA = makeRemoteProject('proj-a', 'ssh-config:GPU')
  const states = new Map<string, RemoteProjectConnectionState>()
  let releaseReclaim!: () => void
  const reclaimGate = new Promise<void>((resolve) => {
    releaseReclaim = resolve
  })

  const tracker = new RemoteProjectConnectionTracker({
    getProject: (id) => (id === projA.id ? projA : undefined),
    getManifest: () =>
      ({
        id: 'sess-a',
        projectId: projA.id,
        projectLocation: projA.location
      }) as never,
    setState: (id, state) => states.set(id, state),
    resolvePath: async () => ({ canonicalPath: '/remote/proj-a' }) as never,
    releaseProjectHosts: () => undefined,
    reclaimRemoteHost: () => reclaimGate
  })

  const firstTakeover = new KernelEngineError('NOT_CONTROLLER', 'Takeover 1')
  tracker.noteHostDisconnected(projA.id, firstTakeover)
  assert.equal(states.get(projA.id)?.phase, 'offline')

  const reconnectPromise = tracker.check('sess-a', projA.id, { userInitiated: true })
  // While Reconnect is awaiting reclaimRemoteHost, a NEW takeover arrives!
  await new Promise((resolve) => setTimeout(resolve, 5))
  tracker.noteHostDisconnected(projA.id, new KernelEngineError('NOT_CONTROLLER', 'Takeover 2'))
  releaseReclaim()

  const result = await reconnectPromise
  assert.equal(result.phase, 'offline', 'stale reconnect must preserve newer NOT_CONTROLLER state')
  assert.equal(states.get(projA.id)?.phase, 'offline')
})

test('invalidateRemoteHostSessions with onlyMatching retires dead NOT_CONTROLLER sessions while keeping newly-connected live sessions', async () => {
  const gpuProj = makeRemoteProject('gpu-a', 'ssh-config:GPU')
  const manifests = new Map<string, { projectLocation?: Project['location'] }>([
    ['phi-dead', { projectLocation: gpuProj.location }],
    ['phi-live', { projectLocation: gpuProj.location }]
  ])

  const lifecyclesMap = new Map<string, SessionLifecycle<{ id: string; dead: boolean }>>()
  const ensureLifecycle = (key: string): SessionLifecycle<{ id: string; dead: boolean }> => {
    let lc = lifecyclesMap.get(key)
    if (!lc) {
      lc = new SessionLifecycle<{ id: string; dead: boolean }>()
      lifecyclesMap.set(key, lc)
    }
    return lc
  }

  await ensureLifecycle('phi-dead').getOrCreate(
    { path: 'phi-session:phi-dead', cwd: '/tmp', permissionMode: 'ask' },
    async () => ({ id: 'phi-dead', dead: true })
  ).promise
  await ensureLifecycle('phi-live').getOrCreate(
    { path: 'phi-session:phi-live', cwd: '/tmp', permissionMode: 'ask' },
    async () => ({ id: 'phi-live', dead: false })
  ).promise

  const switching = createSessionSwitching<
    { id: string; dead: boolean },
    { phiSessionId: string; runId: string; cancelled: boolean }
  >({
    state: {
      sessionState: {
        sessionKey: 'phi-live',
        cwd: gpuProj.path,
        permissionMode: 'ask',
        switchTo: () => undefined
      } as never,
      sessionKeys: {
        canonicalize: (key: string) => key,
        createKey: (path?: string) => path ?? 'default',
        phiSessionIdFor: (key: string) => key
      } as never,
      lifecycles: {
        forKey: ensureLifecycle,
        entries: () => lifecyclesMap.entries()
      } as never,
      promptRuns: {
        activeRun: () => undefined,
        activeEntries: () => [],
        advanceGeneration: () => undefined
      } as never,
      permissionModes: new Map()
    },
    sessions: {
      linkPhiManagedSessionKey: () => undefined,
      resolveSessionPermissionMode: () => 'ask',
      getCurrentSessionPayload: () => ({}) as never,
      getNoProjectTaskFolder: () => '/tmp'
    },
    creation: {
      getSelectedThinkingLevel: () => undefined,
      ensureRemoteProjectAnchor: () => undefined
    },
    invalidation: {
      loadedSkillNamesBySession: new Map(),
      cancelBrowserRun: () => undefined,
      cleanupBrowserRunTabs: async () => undefined,
      cancelPendingRunWaits: () => undefined,
      cleanupSessionRecord: async () => undefined
    },
    browser: { getRegistry: () => null },
    events: { notifySessionChanged: () => undefined, writeAppLog: () => undefined },
    stores: {
      findPhiSessionById: (id) => manifests.get(id) as never,
      getProject: () => undefined
    } as never
  })

  await switching.invalidateRemoteHostSessions('ssh-config:GPU', {
    onlyMatching: (result) => result.dead
  })

  assert.equal(lifecyclesMap.get('phi-dead')?.currentRecord, null, 'dead session retired')
  assert.notEqual(
    lifecyclesMap.get('phi-live')?.currentRecord,
    null,
    'newly-connected live session must stay intact'
  )
})

test('applyRemoteProjectConnectionChange preserves array reference on semantically identical reachable updates', () => {
  const initial = [
    {
      ...makeRemoteProject('proj-a', 'ssh-config:GPU'),
      remoteReachability: 'reachable' as const,
      remoteConnection: { phase: 'reachable' as const, checkedAt: '2026-12-25T10:00:00.000Z' }
    }
  ] as never[]

  const unchanged = applyRemoteProjectConnectionChange(initial as never, {
    projectId: 'proj-a',
    state: { phase: 'reachable', checkedAt: '2026-12-25T10:00:01.000Z' }
  })
  assert.equal(unchanged, initial, 'identical reachable tick must preserve array identity')

  const changed = applyRemoteProjectConnectionChange(initial as never, {
    projectId: 'proj-a',
    state: {
      phase: 'offline',
      message: '远程内核已被另一个连接接管',
      checkedAt: '2026-12-25T10:00:02.000Z'
    }
  })
  assert.notEqual(changed, initial)
  assert.equal(changed[0].remoteConnection?.phase, 'offline')
})
