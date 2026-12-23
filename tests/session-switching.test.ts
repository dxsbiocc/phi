import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const electronMockUrl = 'phi-test:session-switching-electron'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: electronMockUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url !== electronMockUrl) return nextLoad(url, context)
    return {
      format: 'module',
      shortCircuit: true,
      source:
        'export const BrowserWindow = { getFocusedWindow: () => null, getAllWindows: () => [] };'
    }
  }
})

import { PromptRunRegistry } from '../src/main/app-state/prompt-run-registry'
import { SessionKeyRegistry } from '../src/main/app-state/session-key-registry'
import { SessionLifecycleRegistry } from '../src/main/app-state/session-lifecycle-registry'
import { SessionState } from '../src/main/app-state/session-state'
import { StaleSessionError } from '../src/main/agent/session/session-lifecycle'
import {
  cancelAgentUserInteractions,
  hasPendingAgentUserInteractions,
  waitForAgentUserInteraction
} from '../src/main/agent/user-interaction'
import {
  createSessionSwitching,
  type SessionSwitching
} from '../src/main/session-runtime/session-switching'
import { IPC } from '../src/shared/ipcChannels'

const {
  createInFlightSessionWorkProbe,
  createSessionInvalidationControls,
  createSessionWaitCanceller,
  probeEngineAsyncWork
} = await import('../src/main/session-runtime/session-invalidation-guards')

const { ChatShellJobs } = await import('../src/main/agent/jobs/chat-shell-jobs')
const { ContinuationScheduler } = await import('../src/main/agent/agents/continuation-policy')
const { createPromptRunStop } = await import('../src/main/session-runtime/prompt-run-stop')
const { hasOwnedBackgroundProcesses } =
  await import('../src/main/agent/engine/in-process/process-cleanup')

const { cancelToolApprovals, hasPendingToolApprovals, requestRuntimeToolApproval } =
  await import('../src/main/agent/tool-approval')

interface TestPromptRun {
  phiSessionId: string
  runId: string
  cancelled: boolean
}

type SelectedModel = { providerId: string; modelId: string } | null | undefined
type TestBrowserRegistry =
  { setActiveSession: (sessionId: string | null) => Promise<void> } | null | undefined

interface SwitchingHarness {
  switching: SessionSwitching<unknown>
  calls: string[]
  created: unknown[]
  linked: string[]
  permissionModes: Map<string, 'auto' | 'ask' | 'full'>
  loadedSkills: Map<string, string[]>
  setSelectedModel(value: SelectedModel): void
  setNoProjectTaskFolder(value: string): void
  setProjectByCwd(value: Record<string, unknown> | undefined): void
  setProjectById(value: Record<string, unknown> | undefined): void
  setActivePromptRun(value: TestPromptRun | undefined): void
  setActiveBackgroundWork(value: boolean): void
  setInFlightWork(value: boolean): void
  setCleanupStarted(value: boolean): void
  setCurrentRecord(value: Record<string, unknown> | null, isCurrent?: boolean): void
  setBrowserRegistry(value: TestBrowserRegistry): void
}

function createSwitchingHarness(): SwitchingHarness {
  const calls: string[] = []
  const created: unknown[] = []
  const linked: string[] = []
  const permissionModes = new Map<string, 'auto' | 'ask' | 'full'>()
  const loadedSkills = new Map<string, string[]>()
  let selectedModel: SelectedModel
  let currentSessionKey = 'current-key'
  let noProjectTaskFolder = '/ordinary/first'
  let projectByCwd: Record<string, unknown> | undefined
  let projectById: Record<string, unknown> | undefined
  let activePromptRun: TestPromptRun | undefined
  let backgroundWorkActive = false
  let inFlightWorkActive = false
  let cleanupStarted = false
  let currentRecord: Record<string, unknown> | null = null
  let recordIsCurrent = true
  let browserRegistry: TestBrowserRegistry = {
    setActiveSession: async (sessionId) => {
      calls.push(`browser:${String(sessionId)}`)
    }
  }
  let nextSessionId = 1
  const lifecycle = {
    get currentRecord() {
      return currentRecord
    },
    isCurrent: () => recordIsCurrent,
    advance: () => {
      calls.push('lifecycle:advance')
      const previous = currentRecord
      currentRecord = null
      return previous
    }
  }

  const switching = createSessionSwitching<unknown, TestPromptRun>({
    state: {
      sessionState: {
        get sessionKey() {
          return currentSessionKey
        },
        get selectedModel() {
          return selectedModel
        },
        switchTo: (path, cwd, permissionMode) => {
          calls.push(`state:${String(path)}:${cwd}:${permissionMode}`)
          currentSessionKey = `${String(path)}:${cwd}`
        }
      },
      sessionKeys: {
        createKey: (path, cwd) => `${String(path)}:${cwd}`,
        createPhiKey: (sessionId, cwd) => `${sessionId}:${cwd}`,
        canonicalize: (key) => `canonical:${key}`,
        phiSessionIdFor: () => 'phi-current'
      },
      lifecycles: {
        forKey: () => lifecycle as never
      },
      promptRuns: {
        activeRun: () => activePromptRun,
        advanceGeneration: () => {
          calls.push('prompt:generation')
          return 1
        }
      },
      permissionModes
    },
    sessions: {
      linkPhiManagedSessionKey: (key, cwd, sessionId) => {
        linked.push(`${key}:${cwd}:${sessionId}`)
        return `phi-session:${sessionId}`
      },
      resolveSessionPermissionMode: () => 'auto',
      getCurrentSessionPayload: () => {
        calls.push('payload')
        return {
          path: 'phi-session:target',
          phiSessionId: 'target',
          cwd: '/target',
          displayCwd: '/target',
          sessionGeneration: 2,
          permissionMode: 'ask',
          workMode: 'direct',
          status: 'idle',
          unreadKind: null
        }
      },
      getNoProjectTaskFolder: () => {
        calls.push(`default:${noProjectTaskFolder}`)
        return noProjectTaskFolder
      }
    },
    creation: {
      getSelectedThinkingLevel: () => 'high',
      ensureRemoteProjectAnchor: (projectId) => `/anchors/${projectId}`
    },
    invalidation: {
      loadedSkillNamesBySession: loadedSkills,
      cancelBrowserRun: () => calls.push('browser:cancel'),
      cleanupBrowserRunTabs: async () => {
        calls.push('browser:cleanup')
      },
      cancelPendingRunWaits: (scope) => calls.push(`waits:${JSON.stringify(scope)}`),
      hasActiveBackgroundWork: async () => backgroundWorkActive,
      hasInFlightWork: () => inFlightWorkActive,
      isCleanupStarted: () => cleanupStarted,
      cleanupSessionRecord: async (record, options) => {
        calls.push(
          `cleanup:${record ? 'record' : 'null'}:${options?.abort === false ? 'no-abort' : 'abort'}`
        )
      }
    },
    browser: {
      getRegistry: () => browserRegistry
    },
    events: {
      notifySessionChanged: () => calls.push('notify'),
      writeAppLog: (entry) => calls.push(`log:${entry.event}`)
    },
    stores: {
      getProjectByCwd: () => projectByCwd as never,
      getProject: () => projectById as never,
      createPhiSession: (input) => {
        created.push(input)
        return { sessionId: `phi-${nextSessionId++}` } as never
      }
    }
  })

  return {
    switching,
    calls,
    created,
    linked,
    permissionModes,
    loadedSkills,
    setSelectedModel(value: typeof selectedModel) {
      selectedModel = value
    },
    setNoProjectTaskFolder(value: string) {
      noProjectTaskFolder = value
    },
    setProjectByCwd(value: Record<string, unknown> | undefined) {
      projectByCwd = value
    },
    setProjectById(value: Record<string, unknown> | undefined) {
      projectById = value
    },
    setActivePromptRun(value: TestPromptRun | undefined) {
      activePromptRun = value
    },
    setActiveBackgroundWork(value: boolean) {
      backgroundWorkActive = value
    },
    setInFlightWork(value: boolean) {
      inFlightWorkActive = value
    },
    setCleanupStarted(value: boolean) {
      cleanupStarted = value
    },
    setCurrentRecord(value: Record<string, unknown> | null, isCurrent = true) {
      currentRecord = value
      recordIsCurrent = isCurrent
    },
    setBrowserRegistry(value: typeof browserRegistry) {
      browserRegistry = value
    }
  }
}

test('disposeAndSwitchSession preserves state, payload, browser, notify, and return order', async () => {
  const harness = createSwitchingHarness()

  const result = await harness.switching.disposeAndSwitchSession(
    '/runtime.jsonl',
    '/workspace',
    'ask'
  )

  assert.equal(result.phiSessionId, 'target')
  assert.deepEqual(harness.calls, [
    'state:/runtime.jsonl:/workspace:ask',
    'payload',
    'browser:target',
    'notify'
  ])
})

test('disposeAndSwitchSession logs browser failures, does not throw, and honors notify false', async () => {
  const harness = createSwitchingHarness()
  harness.setBrowserRegistry({
    setActiveSession: async () => {
      harness.calls.push('browser:failed')
      throw new Error('presentation failed')
    }
  })

  const result = await harness.switching.disposeAndSwitchSession(
    '/runtime.jsonl',
    '/workspace',
    'ask',
    { notify: false }
  )

  assert.equal(result.path, 'phi-session:target')
  assert.deepEqual(harness.calls, [
    'state:/runtime.jsonl:/workspace:ask',
    'payload',
    'browser:failed',
    'log:browser_presentation_transition_failed'
  ])
})

test('disposeAndSwitchSession evaluates defaults and browser registry at each call', async () => {
  const harness = createSwitchingHarness()
  await harness.switching.disposeAndSwitchSession(undefined)
  harness.setNoProjectTaskFolder('/ordinary/second')
  harness.setBrowserRegistry(null)
  await harness.switching.disposeAndSwitchSession(undefined)

  assert.deepEqual(harness.calls, [
    'default:/ordinary/first',
    'state:undefined:/ordinary/first:auto',
    'payload',
    'browser:target',
    'notify',
    'default:/ordinary/second',
    'state:undefined:/ordinary/second:auto',
    'payload',
    'notify'
  ])
})

test('createPhiManagedSession preserves ordinary and local-project creation fields', () => {
  const harness = createSwitchingHarness()
  harness.setSelectedModel(undefined)
  assert.deepEqual(harness.switching.createPhiManagedSession('/ordinary', 'auto', '  New chat  '), {
    path: 'phi-session:phi-1',
    sessionId: 'phi-1',
    permissionMode: 'auto'
  })
  assert.deepEqual(harness.created[0], {
    kind: 'ordinary',
    projectId: null,
    cwd: '/ordinary',
    cwdRealPath: '/ordinary',
    title: 'New chat',
    permissionMode: 'auto',
    model: null,
    thinkingLevel: 'high'
  })

  harness.setProjectByCwd({
    id: 'project-1',
    workingDirectoryRealPath: '/real/project',
    defaultModel: { providerId: 'project-provider', modelId: 'project-model' },
    defaultThinkingLevel: 'medium'
  })
  harness.setSelectedModel({ providerId: 'global-provider', modelId: 'global-model' })
  assert.deepEqual(harness.switching.createPhiManagedSession('/project', 'ask'), {
    path: 'phi-session:phi-2',
    sessionId: 'phi-2',
    permissionMode: 'ask'
  })
  assert.deepEqual(harness.created[1], {
    kind: 'project',
    projectId: 'project-1',
    cwd: '/project',
    cwdRealPath: '/real/project',
    permissionMode: 'ask',
    model: { providerId: 'global-provider', modelId: 'global-model' },
    thinkingLevel: 'medium'
  })
  assert.deepEqual(harness.linked, [
    'phi-1:/ordinary:/ordinary:phi-1',
    'phi-2:/project:/project:phi-2'
  ])
  assert.equal(harness.permissionModes.get('canonical:phi-1:/ordinary'), 'auto')
  assert.equal(harness.permissionModes.get('canonical:phi-2:/project'), 'ask')
})

test('createRemoteManagedSession preserves project ownership and RPC automatic-model fallback', () => {
  const harness = createSwitchingHarness()
  harness.setProjectById({
    id: 'remote-1',
    location: {
      kind: 'ssh',
      hostProfileId: 'host-1',
      remoteRoot: '/cluster/project',
      canonicalRoot: '/cluster/project'
    },
    permissionMode: 'ask',
    defaultModel: { providerId: 'project-provider', modelId: 'project-model' },
    defaultThinkingLevel: 'xhigh'
  })
  harness.setSelectedModel(null)

  assert.deepEqual(harness.switching.createRemoteManagedSession('remote-1'), {
    path: 'phi-session:phi-1',
    sessionId: 'phi-1',
    cwd: '/anchors/remote-1',
    permissionMode: 'ask'
  })
  assert.deepEqual(harness.created[0], {
    kind: 'project',
    projectId: 'remote-1',
    projectLocation: {
      kind: 'ssh',
      hostProfileId: 'host-1',
      remoteRoot: '/cluster/project',
      canonicalRoot: '/cluster/project'
    },
    cwd: '/anchors/remote-1',
    cwdRealPath: '/anchors/remote-1',
    remoteRuntime: 'rpc',
    permissionMode: 'ask',
    model: { providerId: 'project-provider', modelId: 'project-model' },
    thinkingLevel: 'xhigh'
  })
})

test('invalidateAgentSession preserves generation, notification, and non-aborting cleanup order on an idle session', async () => {
  const harness = createSwitchingHarness()
  const record = { promise: Promise.resolve({}) }
  harness.loadedSkills.set('phi-current', ['skill'])
  harness.setCurrentRecord(record)

  await harness.switching.invalidateAgentSession()

  assert.equal(harness.loadedSkills.has('phi-current'), false)
  assert.deepEqual(harness.calls, [
    'lifecycle:advance',
    'prompt:generation',
    'notify',
    'cleanup:record:no-abort'
  ])
})

test('invalidateAgentSession still cancels active runs and cleans up during app shutdown', async () => {
  const harness = createSwitchingHarness()
  const record = { promise: Promise.resolve({}) }
  const run = { phiSessionId: 'phi-current', runId: 'run-1', cancelled: false }
  harness.loadedSkills.set('phi-current', ['skill'])
  harness.setCurrentRecord(record)
  harness.setActivePromptRun(run)
  harness.setActiveBackgroundWork(true)
  harness.setInFlightWork(true)
  harness.setCleanupStarted(true)

  await harness.switching.invalidateAgentSession()

  assert.equal(run.cancelled, true)
  assert.equal(harness.loadedSkills.has('phi-current'), false)
  assert.deepEqual(harness.calls, [
    'lifecycle:advance',
    'prompt:generation',
    'browser:cancel',
    'browser:cleanup',
    'waits:{"sessionId":"phi-current","runId":"run-1"}',
    'notify',
    'cleanup:record:abort'
  ])
})

test('invalidateAgentSession leaves a runtime with running background work untouched', async () => {
  const harness = createSwitchingHarness()
  const record = { promise: Promise.resolve({}) }
  const run = { phiSessionId: 'phi-current', runId: 'run-1', cancelled: false }
  harness.loadedSkills.set('phi-current', ['skill'])
  harness.setCurrentRecord(record)
  harness.setActivePromptRun(run)
  harness.setActiveBackgroundWork(true)

  await harness.switching.invalidateAgentSession()

  assert.equal(run.cancelled, false)
  assert.equal(harness.loadedSkills.has('phi-current'), true)
  assert.deepEqual(
    harness.calls,
    ['log:session_invalidation_deferred'],
    'the old record must keep running for plan steps'
  )
})

test('invalidateAgentSession defers while a foreground prompt is running without cancelling it, then flushes once without abort before the next prompt', async () => {
  const harness = createSwitchingHarness()
  const run = { phiSessionId: 'phi-current', runId: 'run-1', cancelled: false }
  harness.loadedSkills.set('phi-current', ['old-skill'])
  harness.setCurrentRecord({ promise: Promise.resolve({}) })
  harness.setActivePromptRun(run)
  harness.setActiveBackgroundWork(false)

  await harness.switching.invalidateAgentSession()

  assert.equal(run.cancelled, false, 'a resource change must not abort the in-flight turn')
  assert.equal(harness.loadedSkills.has('phi-current'), true)
  assert.deepEqual(harness.calls, ['log:session_invalidation_deferred'])

  // Flushing while the foreground prompt is still running keeps deferring without abort.
  await harness.switching.flushPendingInvalidation()
  assert.deepEqual(harness.calls, [
    'log:session_invalidation_deferred',
    'log:session_invalidation_deferred'
  ])

  harness.setActivePromptRun(undefined)
  await harness.switching.flushPendingInvalidation()
  assert.equal(harness.loadedSkills.has('phi-current'), false)
  assert.deepEqual(harness.calls, [
    'log:session_invalidation_deferred',
    'log:session_invalidation_deferred',
    'lifecycle:advance',
    'prompt:generation',
    'notify',
    'cleanup:record:no-abort'
  ])

  // Consumed after the first flush: subsequent prompts must not invalidate again.
  assert.equal(harness.switching.flushPendingInvalidation(), undefined)
  assert.equal(harness.calls.filter((call) => call === 'cleanup:record:no-abort').length, 1)
})

test('invalidateAgentSession defers while approvals or user input are pending without cancelling them', async () => {
  const harness = createSwitchingHarness()
  harness.loadedSkills.set('phi-current', ['old-skill'])
  harness.setCurrentRecord({ promise: Promise.resolve({}) })
  harness.setInFlightWork(true)

  await harness.switching.invalidateAgentSession()
  assert.deepEqual(harness.calls, ['log:session_invalidation_deferred'])
  assert.equal(harness.loadedSkills.has('phi-current'), true)

  await harness.switching.flushPendingInvalidation()
  assert.deepEqual(harness.calls, [
    'log:session_invalidation_deferred',
    'log:session_invalidation_deferred'
  ])

  harness.setInFlightWork(false)
  await harness.switching.flushPendingInvalidation()
  assert.equal(harness.loadedSkills.has('phi-current'), false)
  assert.equal(harness.calls.filter((call) => call === 'cleanup:record:no-abort').length, 1)
})

test('a skipped invalidation is replayed once before the next prompt', async () => {
  const harness = createSwitchingHarness()
  const record = { promise: Promise.resolve({}) }
  harness.loadedSkills.set('phi-current', ['old-skill'])
  harness.setCurrentRecord(record)
  harness.setActiveBackgroundWork(true)

  await harness.switching.invalidateAgentSession()
  await harness.switching.invalidateAgentSession()
  assert.deepEqual(
    harness.calls,
    ['log:session_invalidation_deferred', 'log:session_invalidation_deferred'],
    'skip must not rebuild the old session'
  )
  assert.equal(harness.loadedSkills.has('phi-current'), true)

  harness.setActiveBackgroundWork(false)
  await harness.switching.flushPendingInvalidation()

  assert.equal(harness.loadedSkills.has('phi-current'), false)
  assert.deepEqual(harness.calls, [
    'log:session_invalidation_deferred',
    'log:session_invalidation_deferred',
    'lifecycle:advance',
    'prompt:generation',
    'notify',
    'cleanup:record:no-abort'
  ])

  // The coalesced skip is consumed: another prompt must not rebuild again.
  assert.equal(harness.switching.flushPendingInvalidation(), undefined)
  assert.equal(harness.calls.filter((call) => call === 'cleanup:record:no-abort').length, 1)
})

test('multi-session invalidation defers a background session with pending approval while invalidating an idle current session', async () => {
  const freshCounter = 0
  const sessionKeys = new SessionKeyRegistry({
    getFreshSessionCounter: () => freshCounter,
    phiOnlySessionPath: (id) => `phi-session:${id}`
  })
  const canonicalize = (key: string): string => sessionKeys.canonicalize(key)
  const lifecycles = new SessionLifecycleRegistry<unknown>(canonicalize)
  const promptRuns = new PromptRunRegistry<TestPromptRun>(canonicalize)
  const permissionModes = new Map<string, 'auto' | 'ask' | 'full'>()
  const sessionState = new SessionState({
    freshSessionCounter: 0,
    cwd: '/workspace',
    selectedModel: null,
    sessionKey: 'path:phi-session:sess-a'
  })
  const loadedSkills = new Map<string, string[]>()
  const cleanedRecords: unknown[] = []

  const keyA = sessionKeys.createPhiKey('sess-a', '/workspace')
  sessionKeys.setPhiSessionId(keyA, 'sess-a')
  const keyB = sessionKeys.createPhiKey('sess-b', '/workspace')
  sessionKeys.setPhiSessionId(keyB, 'sess-b')

  const recordA = { session: { id: 'runtime-a' } }
  const recordB = { session: { id: 'runtime-b' } }
  lifecycles
    .forKey(keyA)
    .getOrCreate(
      { path: 'phi-session:sess-a', cwd: '/workspace', permissionMode: 'ask' },
      async () => recordA
    )
  lifecycles
    .forKey(keyB)
    .getOrCreate(
      { path: 'phi-session:sess-b', cwd: '/workspace', permissionMode: 'auto' },
      async () => recordB
    )
  await lifecycles.forKey(keyA).currentRecord?.promise
  await lifecycles.forKey(keyB).currentRecord?.promise

  const runA: TestPromptRun = { phiSessionId: 'sess-a', runId: 'run-a', cancelled: false }
  promptRuns.setActiveRun(keyA, runA)
  loadedSkills.set('sess-a', ['old-skill'])
  loadedSkills.set('sess-b', ['old-skill'])

  const approvalController = new AbortController()
  const approvalPromise = requestRuntimeToolApproval(
    {
      requestId: 'approval-a-1',
      sessionId: 'sess-a',
      runId: 'run-a',
      toolName: 'read',
      summary: '/tmp/fig2b.png'
    },
    approvalController.signal,
    () => null
  )
  const interactionController = new AbortController()
  const interactionPromise = waitForAgentUserInteraction(
    {
      requestId: 'interaction-a-1',
      sessionId: 'sess-a',
      runId: 'run-a',
      questions: [
        { header: 'Q', question: 'Continue?', options: [{ label: 'Yes', description: 'Yes' }] }
      ]
    },
    null,
    [interactionController.signal]
  )

  const switching = createSessionSwitching<unknown, TestPromptRun>({
    state: {
      sessionState,
      sessionKeys,
      lifecycles,
      promptRuns,
      permissionModes
    },
    sessions: {
      linkPhiManagedSessionKey: () => '',
      resolveSessionPermissionMode: () => 'auto',
      getCurrentSessionPayload: () => ({
        path: sessionState.sessionPath ?? null,
        phiSessionId: sessionKeys.phiSessionIdFor(sessionState.sessionKey),
        cwd: sessionState.cwd,
        displayCwd: sessionState.cwd,
        sessionGeneration: lifecycles.forKey(sessionState.sessionKey).currentGeneration,
        permissionMode: sessionState.permissionMode,
        workMode: 'direct',
        status: 'idle',
        unreadKind: null
      }),
      getNoProjectTaskFolder: () => '/ordinary'
    },
    creation: {
      getSelectedThinkingLevel: () => 'high',
      ensureRemoteProjectAnchor: (id) => `/anchors/${id}`
    },
    invalidation: {
      loadedSkillNamesBySession: loadedSkills,
      cancelBrowserRun: () => undefined,
      cleanupBrowserRunTabs: async () => undefined,
      cancelPendingRunWaits: (scope) => {
        cancelToolApprovals(scope)
        cancelAgentUserInteractions(scope)
      },
      hasInFlightWork: (_key, phiSessionId) =>
        Boolean(
          phiSessionId &&
          (hasPendingToolApprovals(phiSessionId) || hasPendingAgentUserInteractions(phiSessionId))
        ),
      cleanupSessionRecord: async (record) => {
        if (record) cleanedRecords.push(await record.promise)
      }
    },
    browser: { getRegistry: () => null },
    events: { notifySessionChanged: () => undefined, writeAppLog: () => undefined }
  })

  // Switch current view to idle Session B while Session A stays running in the background.
  await switching.disposeAndSwitchSession('phi-session:sess-b', '/workspace', 'auto')
  assert.equal(hasPendingToolApprovals('sess-a'), true)
  assert.equal(hasPendingAgentUserInteractions('sess-a'), true)

  // Plugin install completes while viewing Session B: Session B invalidates immediately,
  // while background Session A (active run + pending approval + pending interaction) is
  // left completely untouched and deferred.
  await switching.invalidateAgentSession()

  assert.equal(runA.cancelled, false)
  assert.equal(hasPendingToolApprovals('sess-a'), true, 'Session A approval must stay pending')
  assert.equal(
    hasPendingAgentUserInteractions('sess-a'),
    true,
    'Session A interaction must stay pending'
  )
  assert.notEqual(lifecycles.forKey(keyA).currentRecord, null, 'Session A runtime stays alive')
  assert.equal(
    lifecycles.forKey(keyB).currentRecord,
    null,
    'Idle Session B is invalidated immediately'
  )
  assert.equal(loadedSkills.has('sess-b'), false)
  assert.equal(loadedSkills.has('sess-a'), true)
  assert.deepEqual(cleanedRecords, [recordB])

  // Prompting Session B does NOT flush Session A's pending invalidation.
  assert.equal(switching.flushPendingInvalidation(keyB), undefined)

  // Session A finishes its run and settles its pending approval/interaction.
  approvalController.abort()
  interactionController.abort()
  assert.equal(await approvalPromise, 'cancelled')
  assert.equal((await interactionPromise).cancelled, true)
  promptRuns.deleteActiveRunIfCurrent(keyA, runA)

  // Switch back to Session A and flush before Session A's next prompt -> flushes exactly once.
  await switching.disposeAndSwitchSession('phi-session:sess-a', '/workspace', 'ask')
  await switching.flushPendingInvalidation(keyA)
  assert.equal(lifecycles.forKey(keyA).currentRecord, null)
  assert.equal(loadedSkills.has('sess-a'), false)
  assert.deepEqual(cleanedRecords, [recordB, recordA])

  // Consumed: second flush is a synchronous no-op.
  assert.equal(switching.flushPendingInvalidation(keyA), undefined)
  assert.equal(cleanedRecords.length, 2)
})

test('session-invalidation-guards probe in-flight work and scope wait cancellation per session', async () => {
  let activePromptRun = false
  let activePromptRunForPhi = false
  let activeRunnerRun = false
  let manualCompaction = false
  let backgroundApproval = false
  const probe = createInFlightSessionWorkProbe({
    hasActivePromptRun: () => activePromptRun,
    hasActivePromptRunForPhi: () => activePromptRunForPhi,
    hasActiveRunnerRun: () => activeRunnerRun,
    hasManualCompaction: () => manualCompaction,
    hasPendingBackgroundApproval: () => backgroundApproval
  })

  assert.equal(await probe('key-a', 'sess-a'), false)
  activePromptRun = true
  assert.equal(await probe('key-a', undefined), true)
  activePromptRun = false
  activeRunnerRun = true
  assert.equal(await probe('key-a', 'sess-a'), true)
  activeRunnerRun = false
  activePromptRunForPhi = true
  assert.equal(await probe('key-a', 'sess-a'), true)
  activePromptRunForPhi = false
  manualCompaction = true
  assert.equal(await probe('key-a', 'sess-a'), true)
  manualCompaction = false
  backgroundApproval = true
  assert.equal(await probe('key-a', 'sess-a'), true)
  backgroundApproval = false

  const approvalController = new AbortController()
  const approvalPromise = requestRuntimeToolApproval(
    {
      requestId: 'guard-approval-a',
      sessionId: 'sess-a',
      runId: 'run-a',
      toolName: 'read',
      summary: '/tmp/fig2b.png'
    },
    approvalController.signal,
    () => null
  )
  const interactionController = new AbortController()
  const interactionPromise = waitForAgentUserInteraction(
    {
      requestId: 'guard-interaction-a',
      sessionId: 'sess-a',
      runId: 'run-a',
      questions: [
        { header: 'Q', question: 'Continue?', options: [{ label: 'Yes', description: 'Yes' }] }
      ]
    },
    null,
    [interactionController.signal]
  )

  assert.equal(await probe('key-a', 'sess-a'), true)
  assert.equal(await probe('key-b', 'sess-b'), false)

  const sent: Array<{ channel: string; args: unknown[] }> = []
  const cancelWaits = createSessionWaitCanceller((channel, ...args) => {
    sent.push({ channel, args })
  })

  // Cancelling waits scoped to idle sess-b must never touch sess-a or emit global interactionCancelled.
  cancelWaits({ sessionId: 'sess-b' })
  assert.deepEqual(sent, [])
  assert.equal(hasPendingToolApprovals('sess-a'), true)
  assert.equal(hasPendingAgentUserInteractions('sess-a'), true)

  // Cancelling waits scoped to sess-a cancels only sess-a with its exact requestId.
  cancelWaits({ sessionId: 'sess-a' })
  assert.equal(await approvalPromise, 'cancelled')
  assert.equal((await interactionPromise).cancelled, true)
  assert.deepEqual(sent, [
    { channel: IPC.tool.approvalCancelled, args: ['guard-approval-a'] },
    { channel: IPC.agent.interactionCancelled, args: ['guard-interaction-a'] }
  ])

  // Unscoped cancellation broadcasts global clear without requestId.
  sent.length = 0
  cancelWaits()
  assert.deepEqual(sent, [
    { channel: IPC.tool.approvalCancelled, args: [] },
    { channel: IPC.agent.interactionCancelled, args: [] }
  ])
})

test('a pending invalidation keeps waiting while background work is still running', async () => {
  const harness = createSwitchingHarness()
  harness.loadedSkills.set('phi-current', ['old-skill'])
  harness.setCurrentRecord({ promise: Promise.resolve({}) })
  harness.setActiveBackgroundWork(true)

  await harness.switching.invalidateAgentSession()
  await harness.switching.flushPendingInvalidation()

  assert.deepEqual(harness.calls, [
    'log:session_invalidation_deferred',
    'log:session_invalidation_deferred'
  ])
  assert.equal(harness.loadedSkills.has('phi-current'), true)

  harness.setActiveBackgroundWork(false)
  await harness.switching.flushPendingInvalidation()
  assert.equal(harness.loadedSkills.has('phi-current'), false)
  assert.equal(
    harness.calls.filter((call) => call === 'cleanup:record:no-abort').length,
    1,
    'the deferred invalidation must be applied exactly once'
  )
})

test('a pending invalidation survives a conversation switch and replays on its next prompt', async () => {
  const harness = createSwitchingHarness()
  harness.setCurrentRecord({ promise: Promise.resolve({}) })
  harness.setActiveBackgroundWork(true)
  await harness.switching.invalidateAgentSession()

  await harness.switching.disposeAndSwitchSession('/other.jsonl', '/other', 'auto')
  harness.setActiveBackgroundWork(false)
  await harness.switching.flushPendingInvalidation()

  assert.equal(
    harness.calls.filter((call) => call === 'cleanup:record:no-abort').length,
    1,
    'switching is navigation; the deferred invalidation must still be applied once'
  )
})

test('getCurrentResolvedSession returns only the current record and suppresses stale errors', async () => {
  const harness = createSwitchingHarness()
  harness.setCurrentRecord({ promise: Promise.resolve({ session: 'current' }) }, true)
  assert.deepEqual(await harness.switching.getCurrentResolvedSession(), { session: 'current' })

  harness.setCurrentRecord({ promise: Promise.resolve({ session: 'old' }) }, false)
  assert.equal(await harness.switching.getCurrentResolvedSession(), null)

  harness.setCurrentRecord({ promise: Promise.reject(new StaleSessionError()) }, true)
  assert.equal(await harness.switching.getCurrentResolvedSession(), null)

  harness.setCurrentRecord({ promise: Promise.reject(new Error('failure')) }, true)
  await assert.rejects(harness.switching.getCurrentResolvedSession(), /failure/)
})

test('idle session with running async job or wakeup defers invalidation and next prompt without killing it, while reloading in place cleanly', async () => {
  let asyncJobRunning = true
  let cleanupStarted = false
  let resourcesReloadCount = 0
  let pendingNotifications = 0
  const sessionEvents: string[] = []
  const logs: string[] = []
  const loadedSkills = new Map<string, string[]>([['sess-async', ['old-skill']]])

  const sessionKeys = new SessionKeyRegistry({
    getFreshSessionCounter: () => 0,
    phiOnlySessionPath: (id) => `phi-session:${id}`
  })
  const canonicalize = (key: string): string => sessionKeys.canonicalize(key)
  const lifecycles = new SessionLifecycleRegistry<{
    session: {
      runtimeSessionId: string
      hasPendingAsyncWork: () => boolean
      abort: () => Promise<void>
      dispose: () => Promise<void>
    }
  }>(canonicalize)
  const permissionModes = new Map<string, 'auto' | 'ask' | 'full'>()
  const key = sessionKeys.createPhiKey('sess-async', '/workspace')
  sessionKeys.setPhiSessionId(key, 'sess-async')
  const sessionState = new SessionState({
    freshSessionCounter: 0,
    cwd: '/workspace',
    selectedModel: null,
    sessionKey: key
  })

  const liveSession = {
    runtimeSessionId: 'runtime-async-1',
    hasPendingAsyncWork: () => asyncJobRunning,
    abort: async () => {
      asyncJobRunning = false
      sessionEvents.push('session:abort')
    },
    dispose: async () => {
      if (asyncJobRunning) {
        asyncJobRunning = false
        sessionEvents.push('session:dispose-killed-job')
        return
      }
      sessionEvents.push('session:dispose-idle')
    }
  }
  type AsyncRun = TestPromptRun & { sessionKey: string; session?: typeof liveSession }
  const typedPromptRuns = new PromptRunRegistry<AsyncRun>(canonicalize)
  await lifecycles
    .forKey(key)
    .getOrCreate(
      { path: 'phi-session:sess-async', cwd: '/workspace', permissionMode: 'auto' },
      async () => ({ session: liveSession })
    ).promise

  const controls = createSessionInvalidationControls({
    agentDir: '/tmp/phi-agent',
    getBundledAgentsDir: () => '/tmp/phi-bundled',
    hasActivePromptRun: (k) => Boolean(typedPromptRuns.activeRun(k)),
    hasActivePromptRunForPhi: (id) =>
      typedPromptRuns.activeRuns().some((r) => r.phiSessionId === id),
    hasActiveRunnerRun: () => false,
    hasManualCompaction: () => false,
    hasPendingBackgroundApproval: () => false,
    resolveSessionCandidate: (k) => lifecycles.forKey(k).currentResolvedResult?.(),
    getEngineSessions: () => ({
      hasActiveAsyncWork: async () => asyncJobRunning,
      reloadResourcesInPlace: async () => {
        resourcesReloadCount += 1
        return { appliedInPlace: true, requiresSessionRefresh: false }
      }
    }),
    notifyResourcesChanged: () => {
      pendingNotifications += 1
    }
  })

  const switching = createSessionSwitching({
    state: { sessionState, sessionKeys, lifecycles, promptRuns: typedPromptRuns, permissionModes },
    sessions: {
      linkPhiManagedSessionKey: () => '',
      resolveSessionPermissionMode: () => 'auto',
      getCurrentSessionPayload: () => ({
        path: 'phi-session:sess-async',
        phiSessionId: 'sess-async',
        cwd: '/workspace',
        displayCwd: '/workspace',
        sessionGeneration: lifecycles.forKey(key).currentGeneration,
        permissionMode: 'auto',
        workMode: 'direct',
        status: 'idle',
        unreadKind: null
      }),
      getNoProjectTaskFolder: () => '/ordinary'
    },
    creation: {
      getSelectedThinkingLevel: () => 'high',
      ensureRemoteProjectAnchor: (id) => `/anchors/${id}`
    },
    invalidation: {
      loadedSkillNamesBySession: loadedSkills,
      cancelBrowserRun: () => sessionEvents.push('browser:cancel'),
      cleanupBrowserRunTabs: async () => undefined,
      cancelPendingRunWaits: () => sessionEvents.push('waits:cancel'),
      ...controls,
      isCleanupStarted: () => cleanupStarted,
      cleanupSessionRecord: async (record, options) => {
        if (!record) return
        const resolved = await record.promise
        if (options?.abort !== false) await resolved.session.abort()
        await resolved.session.dispose()
      }
    },
    browser: { getRegistry: () => null },
    events: {
      notifySessionChanged: () => sessionEvents.push('notify'),
      writeAppLog: (entry) => logs.push(entry.event)
    }
  })

  // 1) Idle session owning a running async job + invalidation -> job NOT killed, reloaded in-place cleanly.
  await switching.invalidateAgentSession()
  assert.equal(asyncJobRunning, true, 'async job must keep running across invalidation')
  assert.notEqual(lifecycles.forKey(key).currentRecord, null)
  assert.equal(resourcesReloadCount, 1, 'new resources must reload in-place without aborting')
  assert.equal(loadedSkills.has('sess-async'), false, 'loaded skills refresh immediately')
  assert.equal(pendingNotifications, 1)
  assert.deepEqual(logs, ['session_invalidation_deferred'])
  assert.deepEqual([...sessionEvents], [])

  // 2) Next prompt while async job is STILL running -> no abort/dispose, no job cancellation.
  await switching.flushPendingInvalidation(key)
  assert.equal(asyncJobRunning, true, 'next prompt must not kill running async job')
  assert.equal(resourcesReloadCount, 1, 'same invalidation epoch does not spam reload')
  assert.notEqual(lifecycles.forKey(key).currentRecord, null)
  assert.deepEqual([...sessionEvents], [])

  // 3) New invalidation while job still runs updates resources in-place once more without cancelling job.
  await switching.invalidateAgentSession()
  assert.equal(asyncJobRunning, true)
  assert.equal(resourcesReloadCount, 2)
  assert.deepEqual([...sessionEvents], [])

  // 4) Async job finishes -> next prompt retires idle record cleanly WITHOUT calling abort().
  asyncJobRunning = false
  await switching.flushPendingInvalidation(key)
  assert.equal(lifecycles.forKey(key).currentRecord, null)
  assert.deepEqual([...sessionEvents], ['notify', 'session:dispose-idle'])

  // 5) Explicit user Stop still aborts and cancels running jobs.
  asyncJobRunning = true
  const stoppable = {
    ...liveSession,
    runtimeSessionId: 'runtime-async-2'
  }
  const activeRun: AsyncRun = {
    sessionKey: key,
    phiSessionId: 'sess-async',
    runId: 'run-stop',
    cancelled: false,
    session: stoppable
  }
  typedPromptRuns.setActiveRun(key, activeRun)
  const stop = createPromptRunStop<AsyncRun, typeof stoppable>({
    runs: {
      advanceGeneration: (k) => typedPromptRuns.advanceGeneration(k),
      activeRuns: () => typedPromptRuns.activeRuns(),
      activeEntries: () => typedPromptRuns.activeEntries(),
      cancelPendingSubmissions: (k) => typedPromptRuns.cancelPendingPromptSubmissions(k),
      cancelAllPendingSubmissions: () => typedPromptRuns.cancelAllPendingPromptSubmissions()
    },
    browser: { cancel: () => undefined, cleanup: async () => undefined },
    agents: { stop: () => undefined, stopAll: () => undefined },
    waits: { cancel: () => sessionEvents.push('stop:waits') },
    sessions: { abort: (s) => s.abort() }
  })
  await stop.stopPromptRun(key, activeRun, true)
  assert.equal(activeRun.cancelled, true)
  assert.equal(asyncJobRunning, false, 'user Stop must still abort/cancel jobs')

  // 6) App shutdown still aborts & cancels even while async jobs exist.
  asyncJobRunning = true
  await lifecycles
    .forKey(key)
    .getOrCreate(
      { path: 'phi-session:sess-async', cwd: '/workspace', permissionMode: 'auto' },
      async () => ({ session: liveSession })
    ).promise
  cleanupStarted = true
  await switching.invalidateAgentSession()
  assert.equal(asyncJobRunning, false, 'app shutdown must still cancel async jobs')
  assert.equal(sessionEvents.includes('session:abort'), true)
})

test('lazy non-current invalidation leaves idle non-current session alive until its own next prompt', async () => {
  const sessionKeys = new SessionKeyRegistry({
    getFreshSessionCounter: () => 0,
    phiOnlySessionPath: (id) => `phi-session:${id}`
  })
  const canonicalize = (key: string): string => sessionKeys.canonicalize(key)
  const lifecycles = new SessionLifecycleRegistry<{ session: { id: string } }>(canonicalize)
  const promptRuns = new PromptRunRegistry<TestPromptRun>(canonicalize)
  const permissionModes = new Map<string, 'auto' | 'ask' | 'full'>()
  const keyA = sessionKeys.createPhiKey('sess-a', '/workspace')
  sessionKeys.setPhiSessionId(keyA, 'sess-a')
  const keyB = sessionKeys.createPhiKey('sess-b', '/workspace')
  sessionKeys.setPhiSessionId(keyB, 'sess-b')
  const sessionState = new SessionState({
    freshSessionCounter: 0,
    cwd: '/workspace',
    selectedModel: null,
    sessionKey: keyA
  })
  const loadedSkills = new Map<string, string[]>([
    ['sess-a', ['skill-a']],
    ['sess-b', ['skill-b']]
  ])
  const cleaned: string[] = []
  await lifecycles
    .forKey(keyA)
    .getOrCreate(
      { path: 'phi-session:sess-a', cwd: '/workspace', permissionMode: 'auto' },
      async () => ({ session: { id: 'runtime-a' } })
    ).promise
  await lifecycles
    .forKey(keyB)
    .getOrCreate(
      { path: 'phi-session:sess-b', cwd: '/workspace', permissionMode: 'auto' },
      async () => ({ session: { id: 'runtime-b' } })
    ).promise

  const switching = createSessionSwitching({
    state: { sessionState, sessionKeys, lifecycles, promptRuns, permissionModes },
    sessions: {
      linkPhiManagedSessionKey: () => '',
      resolveSessionPermissionMode: () => 'auto',
      getCurrentSessionPayload: () => ({
        path: 'phi-session:sess-a',
        phiSessionId: 'sess-a',
        cwd: '/workspace',
        displayCwd: '/workspace',
        sessionGeneration: 1,
        permissionMode: 'auto',
        workMode: 'direct',
        status: 'idle',
        unreadKind: null
      }),
      getNoProjectTaskFolder: () => '/ordinary'
    },
    creation: {
      getSelectedThinkingLevel: () => 'high',
      ensureRemoteProjectAnchor: (id) => `/anchors/${id}`
    },
    invalidation: {
      loadedSkillNamesBySession: loadedSkills,
      cancelBrowserRun: () => undefined,
      cleanupBrowserRunTabs: async () => undefined,
      cancelPendingRunWaits: () => undefined,
      cleanupSessionRecord: async (record, options) => {
        if (!record) return
        const resolved = await record.promise
        cleaned.push(`${resolved.session.id}:${options?.abort === false ? 'no-abort' : 'abort'}`)
      }
    },
    browser: { getRegistry: () => null },
    events: { notifySessionChanged: () => undefined, writeAppLog: () => undefined }
  })

  await switching.invalidateAgentSession()
  // Only idle current Session A retires; non-current idle Session B stays alive & lazy.
  assert.deepEqual(cleaned, ['runtime-a:no-abort'])
  assert.notEqual(lifecycles.forKey(keyB).currentRecord, null)
  assert.equal(loadedSkills.has('sess-b'), true)

  await switching.flushPendingInvalidation(keyB)
  assert.deepEqual(cleaned, ['runtime-a:no-abort', 'runtime-b:no-abort'])
  assert.equal(lifecycles.forKey(keyB).currentRecord, null)
  assert.equal(loadedSkills.has('sess-b'), false)
  assert.equal(switching.flushPendingInvalidation(keyB), undefined)
})

test('desktop shell jobs, wake-up scheduler, and engine async probes block premature invalidation', async () => {
  let resolveShell!: () => void
  const shellDone = new Promise<void>((resolve) => {
    resolveShell = resolve
  })
  const chatShell = new ChatShellJobs({
    resolveOrigin: () => ({
      sessionPath: 'phi-session:sess-shell',
      sessionTitle: 'Shell',
      run: async () => {
        await shellDone
        return { code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false }
      }
    }),
    publish: () => undefined,
    storeOutput: () => undefined,
    onError: () => undefined
  })
  chatShell.start({ sessionId: 'sess-shell', command: 'sleep 10' })
  assert.equal(chatShell.hasActiveForSession('sess-shell'), true)
  assert.equal(chatShell.hasActiveForSession('sess-other'), false)
  resolveShell()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(chatShell.hasActiveForSession('sess-shell'), false)

  const scheduler = new ContinuationScheduler({
    isSessionBusy: () => true,
    deliver: () => true
  })
  assert.equal(scheduler.hasPendingForSession('sess-wake'), false)
  scheduler.schedule('sess-wake', {
    type: 'agent_run_finished',
    agentRunId: 'run-1',
    agent: 'Specialist',
    state: 'done',
    task: 'work',
    toolCalls: 0,
    elapsedSeconds: 1
  })
  assert.equal(scheduler.hasPendingForSession('sess-wake'), true)
  scheduler.clearSession('sess-wake')
  assert.equal(scheduler.hasPendingForSession('sess-wake'), false)

  assert.equal(
    await probeEngineAsyncWork({
      phiSessionId: 'sess-engine',
      resolvedResult: { session: { runtimeSessionId: 'rt-1', hasPendingAsyncWork: () => true } },
      hasActiveAsyncWork: async () => false
    }),
    true
  )
  assert.equal(
    await probeEngineAsyncWork({
      phiSessionId: 'sess-engine',
      resolvedResult: { session: { runtimeSessionId: 'rt-1', hasPendingAsyncWork: () => false } },
      hasActiveAsyncWork: async (id) => id === 'rt-1'
    }),
    true
  )
  assert.equal(
    await hasOwnedBackgroundProcesses({
      sessionId: 'sess-proc',
      macPsSnapshot: async () => ({
        stdout: '99999 99999 1 /bin/bash -c PHI_OWNER_SESSION_ID=sess-proc sleep 60\n'
      })
    }),
    process.platform === 'darwin'
  )
})
