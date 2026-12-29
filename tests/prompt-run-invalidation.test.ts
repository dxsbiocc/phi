import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const electronMockUrl = 'phi-test:prompt-run-invalidation-electron'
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
        'export const BrowserWindow = { getFocusedWindow: () => null, getAllWindows: () => [], fromWebContents: () => null }; export const shell = { openExternal: async () => undefined };'
    }
  }
})

import type { JsonValue } from '../src/shared/kernel-protocol'
import { KernelRoutedSessionDriver } from '../src/main/agent/engine/kernel-routed-session-driver'
import { KernelExecutionHost } from '../src/main/agent/engine/kernel-execution-host'
import type { KernelSessionFactory } from '../src/main/agent/engine/kernel-session-factory'
import { createSessionBinding } from '../src/main/agent/engine/kernel-session-support'
import { stopActivePrompt } from '../src/main/agent/session/active-prompt-stop'
import type { PromptRunExecutionDeps } from '../src/main/agent/session/prompt-run-execution'
import { SessionLifecycle, StaleSessionError } from '../src/main/agent/session/session-lifecycle'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import {
  createPhiSession,
  createRunId,
  listPhiSessions,
  readSessionEvents
} from '../src/main/agent/session/session-store'
import { PromptRunRegistry } from '../src/main/app-state/prompt-run-registry'
import type { AdmittedPromptRun } from '../src/main/session-runtime/prompt-run-admission'
import {
  createPromptRunQueue,
  type PromptRunQueueDeps
} from '../src/main/session-runtime/prompt-run-queue'
import {
  createPromptRunStart,
  type PromptRunContext,
  type PromptRunState
} from '../src/main/session-runtime/prompt-run-start'

const { executePromptRun } = await import('../src/main/agent/session/prompt-run-execution')

test('a prompt replays a deferred invalidation before admitting the run', async () => {
  const calls: string[] = []
  const deps = {
    admission: {
      resolve: () => {
        calls.push('admission:resolve')
        throw new Error('stop after the admission boundary')
      },
      admit: () => {
        throw new Error('unreachable')
      }
    },
    invalidation: {
      flushPending: async (sessionKey: string) => {
        calls.push(`invalidation:flush:${sessionKey}`)
      }
    },
    runs: {
      beginSubmission: () => ({ cancelled: false }),
      endSubmission: () => undefined
    }
  } as unknown as PromptRunQueueDeps

  await assert.rejects(
    createPromptRunQueue(deps).submitPromptRun({
      sessionKey: 'session-a',
      snapshot: { path: '/a.jsonl', cwd: '/workspace', permissionMode: 'auto' },
      text: 'continue',
      promptTarget: null
    }),
    /stop after the admission boundary/
  )

  assert.deepEqual(calls, ['invalidation:flush:session-a', 'admission:resolve'])
})

test('a stop during a deferred invalidation replay cancels the submission before admission', async () => {
  const calls: string[] = []
  const runs = new PromptRunRegistry((key) => key)
  let releaseFlush: () => void = () => undefined
  const flushGate = new Promise<void>((resolve) => {
    releaseFlush = resolve
  })
  const deps = {
    admission: {
      resolve: () => {
        calls.push('admission:resolve')
        throw new Error('a cancelled submission must not be admitted')
      },
      admit: () => {
        throw new Error('unreachable')
      }
    },
    invalidation: {
      flushPending: async (sessionKey: string) => {
        calls.push(`invalidation:flush:${sessionKey}`)
        await flushGate
      }
    },
    runs: {
      beginSubmission: (sessionKey: string) => runs.beginPromptSubmission(sessionKey),
      endSubmission: (sessionKey: string, submission: { cancelled: boolean }) =>
        runs.endPromptSubmission(sessionKey, submission)
    }
  } as unknown as PromptRunQueueDeps

  const prompt = createPromptRunQueue(deps).submitPromptRun({
    sessionKey: 'session-a',
    snapshot: { path: '/a.jsonl', cwd: '/workspace', permissionMode: 'auto' },
    text: 'continue',
    promptTarget: null,
    automatic: true,
    onCancelledBeforeStart: () => calls.push('wake:dismissed')
  })

  await stopActivePrompt({
    getCurrentSessionKey: () => 'session-a',
    advancePromptGeneration: (sessionKey) => runs.advanceGeneration(sessionKey),
    cancelPendingPromptSubmissions: (sessionKey) => runs.cancelPendingPromptSubmissions(sessionKey),
    getActivePromptRun: (sessionKey) => runs.activeRun(sessionKey),
    getPhiSessionIdForKey: () => undefined,
    getManualCompactionOperation: () => undefined,
    stopPromptRun: async () => undefined
  })
  releaseFlush()

  assert.equal(await prompt, null)
  assert.deepEqual(calls, ['invalidation:flush:session-a', 'wake:dismissed'])
})

test('kernel cancelled terminal status maps to run_interrupted (not run_completed) in the desktop ledger', async () => {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-kernel-cancelled-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const lifecycle = new SessionLifecycle<{ session: unknown }>()
    const runs = new PromptRunRegistry<PromptRunState>((key) => key)
    const runner = new SessionRunnerRegistry()
    const continuations: Array<{ phiSessionId: string; cancelled: boolean }> = []
    let scheduledTitle = false

    const client = {
      request: async (method: string): Promise<JsonValue> => {
        if (method === 'events.subscribe') return { subscribed: true, lastSeq: 0 }
        if (method === 'session.prompt') return { runId: 'kernel-run-1' }
        if (method === 'session.snapshot') {
          return {
            sessionId: 'kernel-session-1',
            cwd: '/workspace',
            messages: [{ role: 'assistant', content: [], stopReason: 'aborted' }]
          }
        }
        return {}
      },
      subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
      onEvent: () => () => undefined,
      onClose: () => () => undefined,
      registerHostHandler: () => () => undefined
    }
    const factory = {
      rpcTimeoutMs: () => undefined,
      hostCapabilityNames: () => [],
      configureClient: () => () => undefined,
      bindHostHandler: () => () => undefined,
      assertConnectionIdentity: () => undefined,
      reopenHostSessions: async () => undefined,
      hasLiveSessions: () => false,
      removeBinding: () => undefined
    } as unknown as KernelSessionFactory
    const host = new KernelExecutionHost('local:test', factory, async (_params, context) => {
      context.configureClient(client)
      return {
        client,
        greeting: {
          protocol: { major: 1, minor: 5 },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'instance-1',
          controllerGeneration: 1,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/tmp', agentDir: phiDir }
        },
        close: async () => undefined
      }
    })
    const binding = createSessionBinding({
      params: {
        sessionId: session.sessionId,
        phiSessionId: session.sessionId,
        cwd: '/workspace',
        agentDir: phiDir,
        sessionManager: { kind: 'persistent', cwd: '/workspace' },
        enableToolApproval: false
      },
      kernelSessionId: 'kernel-session-1',
      hostKey: 'local:test',
      resources: {},
      sink: { event: () => undefined, state: () => undefined },
      connection: undefined
    })
    const driver = new KernelRoutedSessionDriver(factory, host, binding)
    // Open the host connection before submitting the prompt.
    await host.client(binding.params, new AbortController().signal)
    // Emit a system-initiated kernel run.completed with status='cancelled' without calling stopRun.
    queueMicrotask(() => {
      host.settleRunFromSnapshot(
        {
          sessionId: 'kernel-session-1',
          lastRun: { runId: 'kernel-run-1', status: 'cancelled' }
        },
        { sessionId: 'kernel-session-1' }
      )
    })

    const runtimeSession = {
      runtimeSessionId: session.sessionId,
      sessionManager: {
        kind: 'persistent' as const,
        cwd: '/workspace',
        getCwd: () => '/workspace',
        getSessionFile: () => undefined,
        appendSessionInfo: () => undefined,
        setSessionName: async () => false
      },
      messages: [],
      subscribe: () => () => undefined,
      prompt: async (_text: string, options?: { onCancelled?: () => void }) => {
        const state = await driver.prompt('hello', { hostRunId: 'host-run-1' })
        if (state.runStatus === 'cancelled') options?.onCancelled?.()
      },
      getContextUsage: async () => null,
      compact: async () => ({ summary: '', tokensBefore: 0 }),
      setAutoCompactionSettings: async () => undefined,
      abort: async () => undefined,
      dispose: async () => undefined,
      setModel: async () => undefined,
      setThinkingLevel: async () => undefined
    }

    const start = createPromptRunStart({
      runs: {
        advanceGeneration: (key) => runs.advanceGeneration(key),
        setActiveRun: (key, run) => runs.setActiveRun(key, run)
      },
      continuations: { delete: () => undefined },
      images: { persist: () => [] },
      events: { append: () => ({ eventId: createRunId() }) },
      cleanup: { deleteActiveRun: (key, run) => runs.deleteActiveRunIfCurrent(key, run) }
    })

    const executionDeps: PromptRunExecutionDeps<PromptRunContext> = {
      lifecycle: { getPromptGeneration: (key) => runs.generationFor(key) },
      session: {
        getAgentSession: async () => ({ session: runtimeSession as never }),
        applyNextRunConfiguration: async () => undefined,
        abortSession: async () => undefined,
        abortSessionWithoutCancellingApprovals: async () => undefined,
        linkRuntimeSessionPath: () => undefined,
        recordMaterialization: () => undefined
      },
      models: { selectableRuntimeModels: () => [] },
      timeline: {
        broadcastSessionTimelineEvent: () => undefined,
        logUnexpectedError: () => undefined
      }
    }

    const admission: AdmittedPromptRun<never> = {
      input: {
        sessionKey: 'session-a',
        snapshot: { path: undefined, cwd: '/workspace', permissionMode: 'auto' },
        text: 'hello',
        promptTarget: null
      },
      normalizedText: 'hello',
      promptTarget: null,
      runSessionKey: 'session-a',
      runLifecycle: lifecycle as never,
      runSessionGeneration: lifecycle.currentGeneration,
      runSnapshot: { path: undefined, cwd: '/workspace', permissionMode: 'auto' },
      automaticModelSelection: false,
      project: undefined,
      phiSessionId: session.sessionId,
      stableSessionPath: `phi-session:${session.sessionId}`,
      runId: 'host-run-1',
      workMode: 'direct'
    }

    const queue = createPromptRunQueue({
      admission: {
        resolve: () => admission as never,
        admit: () => admission as never
      },
      start: {
        allocate: start.allocate,
        allocateFollowUp: start.allocateFollowUp,
        prepare: start.prepare,
        prepareFollowUp: start.prepareFollowUp
      },
      runs: {
        activeRun: (key) => runs.activeRun(key),
        queueFor: (key) => runs.queueFor(key),
        generationFor: (key) => runs.generationFor(key),
        setQueue: (key, q) => runs.setQueue(key, q),
        beginSubmission: (key) => runs.beginPromptSubmission(key),
        endSubmission: (key, sub) => runs.endPromptSubmission(key, sub)
      },
      execution: {
        runner,
        execute: (context, signal, setResult) =>
          executePromptRun(context, executionDeps, signal, setResult)
      },
      skills: {
        get: () => [],
        set: () => undefined,
        resolve: async () => []
      },
      timeline: {
        append: () => ({ eventId: 'e1', sessionId: session.sessionId, type: 'x', createdAt: '' }),
        broadcast: () => undefined,
        logUnexpected: () => undefined,
        logSkillLookupFailure: () => undefined
      },
      invalidation: { flushPending: () => undefined },
      events: {
        notifySessionChanged: () => undefined,
        flushContinuations: (phiSessionId, cancelled) =>
          continuations.push({ phiSessionId, cancelled }),
        scheduleTitle: () => {
          scheduledTitle = true
        }
      },
      cleanup: { deleteActiveRun: (key, run) => runs.deleteActiveRunIfCurrent(key, run) },
      sleep: { sync: () => undefined }
    })

    const result = await queue.submitPromptRun(admission.input)
    await runs.queueFor('session-a')

    const events = readSessionEvents(session.sessionId)
    assert.deepEqual(
      events.map((event) => event.type),
      ['run_started', 'run_interrupted'],
      `unexpected events: ${JSON.stringify(events)}`
    )
    assert.equal(result, null)
    assert.equal(scheduledTitle, false)
    assert.deepEqual(continuations, [{ phiSessionId: session.sessionId, cancelled: true }])
    const [manifest] = listPhiSessions()
    assert.equal(manifest.status, 'idle')
    assert.equal(manifest.lastRunOutcome, 'interrupted')
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(phiDir, { recursive: true, force: true })
  }
})

test('KernelRoutedSessionDriver protects live async jobs from invalidation and reloads resources in place', async () => {
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-driver-async-'))
  try {
    let hasPendingAsyncWork = true
    const requests: string[] = []
    const client = {
      request: async (method: string): Promise<JsonValue> => {
        requests.push(method)
        if (method === 'session.snapshot') {
          return {
            sessionId: 'kernel-async-1',
            cwd: '/workspace',
            messages: [],
            ...(hasPendingAsyncWork ? { hasPendingAsyncWork: true } : {})
          }
        }
        if (method === 'shellJobs.list') return []
        if (method === 'resources.reload') {
          return {
            skills: { skills: [{ name: 'viz-skill' }], diagnostics: [] },
            agents: { applied: true, added: ['VizAgent'] }
          }
        }
        return {}
      },
      subscribe: async () => ({ subscribed: true, lastSeq: 0 }),
      onEvent: () => () => undefined,
      onClose: () => () => undefined,
      registerHostHandler: () => () => undefined
    }
    const factory = {
      rpcTimeoutMs: () => undefined,
      hostCapabilityNames: () => [],
      configureClient: () => () => undefined,
      bindHostHandler: () => () => undefined,
      assertConnectionIdentity: () => undefined,
      reopenHostSessions: async () => undefined,
      hasLiveSessions: () => false,
      removeBinding: () => undefined
    } as unknown as KernelSessionFactory
    const host = new KernelExecutionHost('local:test', factory, async (_params, context) => {
      context.configureClient(client)
      return {
        client,
        greeting: {
          protocol: { major: 1, minor: 5 },
          kernel: { version: 'test', ompVersion: 'test' },
          kernelInstanceId: 'instance-1',
          controllerGeneration: 1,
          capabilities: [],
          lastSeq: 0,
          runtime: { home: '/tmp', agentDir: phiDir }
        },
        close: async () => undefined
      }
    })
    const binding = createSessionBinding({
      params: {
        sessionId: 'logical-1',
        phiSessionId: 'phi-1',
        cwd: '/workspace',
        agentDir: phiDir,
        sessionManager: { kind: 'persistent', cwd: '/workspace' },
        enableToolApproval: false
      },
      kernelSessionId: 'kernel-async-1',
      hostKey: 'local:test',
      resources: {},
      sink: { event: () => undefined, state: () => undefined },
      connection: undefined
    })
    const driver = new KernelRoutedSessionDriver(factory, host, binding)
    await host.client(binding.params, new AbortController().signal)

    assert.equal(await driver.hasActiveAsyncWork(), true)
    const reloaded = await driver.reloadResourcesInPlace({ personaMarkdown: 'updated' })
    assert.deepEqual(reloaded, { appliedInPlace: true, requiresSessionRefresh: false })
    assert.deepEqual(binding.enabledSkillNames, ['viz-skill'])
    assert.equal(requests.includes('session.abort'), false)
    assert.equal(requests.includes('session.close'), false)

    hasPendingAsyncWork = false
    assert.equal(await driver.hasActiveAsyncWork(), false)
  } finally {
    rmSync(phiDir, { recursive: true, force: true })
  }
})

test('next prompt through prompt queue while async job runs preserves live session and reloads skills cleanly', async () => {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-queue-async-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    const { createSessionSwitching } = await import('../src/main/session-runtime/session-switching')
    const { SessionKeyRegistry } = await import('../src/main/app-state/session-key-registry')
    const { SessionLifecycleRegistry } =
      await import('../src/main/app-state/session-lifecycle-registry')
    const { SessionState } = await import('../src/main/app-state/session-state')
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const keys = new SessionKeyRegistry({
      getFreshSessionCounter: () => 0,
      phiOnlySessionPath: (id) => `phi-session:${id}`
    })
    const canonicalize = (key: string): string => keys.canonicalize(key)
    const lifecycles = new SessionLifecycleRegistry<{ session: unknown }>(canonicalize)
    const runs = new PromptRunRegistry<PromptRunState>(canonicalize)
    const runner = new SessionRunnerRegistry()
    const key = keys.createPhiKey(session.sessionId, '/workspace')
    keys.setPhiSessionId(key, session.sessionId)
    const sessionState = new SessionState({
      freshSessionCounter: 0,
      cwd: '/workspace',
      selectedModel: null,
      sessionKey: key
    })
    const loadedSkills = new Map<string, string[]>([[session.sessionId, ['old-skill']]])
    let resolvedSkills = ['old-skill']
    let asyncJobAlive = true
    let inPlaceReloads = 0
    const recordEvents: string[] = []
    const liveSession = {
      runtimeSessionId: 'rt-1',
      sessionManager: {
        kind: 'persistent' as const,
        cwd: '/workspace',
        getCwd: () => '/workspace',
        getSessionFile: () => undefined,
        appendSessionInfo: () => undefined,
        setSessionName: async () => false
      },
      messages: [],
      subscribe: () => () => undefined,
      prompt: async () => undefined,
      getContextUsage: async () => null,
      compact: async () => ({ summary: '', tokensBefore: 0 }),
      setAutoCompactionSettings: async () => undefined,
      abort: async () => {
        asyncJobAlive = false
        recordEvents.push('abort')
      },
      dispose: async () => {
        if (asyncJobAlive) recordEvents.push('dispose-killed')
        else recordEvents.push('dispose-idle')
      },
      setModel: async () => undefined,
      setThinkingLevel: async () => undefined
    }
    await lifecycles
      .forKey(key)
      .getOrCreate(
        { path: `phi-session:${session.sessionId}`, cwd: '/workspace', permissionMode: 'auto' },
        async () => ({ session: liveSession })
      ).promise

    const switching = createSessionSwitching({
      state: {
        sessionState,
        sessionKeys: keys,
        lifecycles,
        promptRuns: runs,
        permissionModes: new Map()
      },
      sessions: {
        linkPhiManagedSessionKey: () => '',
        resolveSessionPermissionMode: () => 'auto',
        getCurrentSessionPayload: () => ({
          path: `phi-session:${session.sessionId}`,
          phiSessionId: session.sessionId,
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
        cancelBrowserRun: () => undefined,
        cleanupBrowserRunTabs: async () => undefined,
        cancelPendingRunWaits: () => undefined,
        hasInFlightWork: () => asyncJobAlive,
        reloadSessionResourcesInPlace: async () => {
          inPlaceReloads += 1
          resolvedSkills = ['new-viz-skill']
          return { appliedInPlace: true, requiresSessionRefresh: false }
        },
        cleanupSessionRecord: async (record, opts) => {
          if (!record) return
          const res = (await record.promise) as { session: typeof liveSession }
          if (opts?.abort !== false) await res.session.abort()
          await res.session.dispose()
        }
      },
      browser: { getRegistry: () => null },
      events: { notifySessionChanged: () => undefined, writeAppLog: () => undefined }
    })

    const start = createPromptRunStart({
      runs: {
        advanceGeneration: (k) => runs.advanceGeneration(k),
        setActiveRun: (k, r) => runs.setActiveRun(k, r)
      },
      continuations: { delete: () => undefined },
      images: { persist: () => [] },
      events: { append: () => ({ eventId: createRunId() }) },
      cleanup: { deleteActiveRun: (k, r) => runs.deleteActiveRunIfCurrent(k, r) }
    })
    const executionDeps: PromptRunExecutionDeps<PromptRunContext> = {
      lifecycle: { getPromptGeneration: (k) => runs.generationFor(k) },
      session: {
        getAgentSession: async () => lifecycles.forKey(key).currentRecord!.promise as never,
        applyNextRunConfiguration: async () => undefined,
        abortSession: async () => undefined,
        abortSessionWithoutCancellingApprovals: async () => undefined,
        linkRuntimeSessionPath: () => undefined,
        recordMaterialization: () => undefined
      },
      models: { selectableRuntimeModels: () => [] },
      timeline: {
        broadcastSessionTimelineEvent: () => undefined,
        logUnexpectedError: () => undefined
      }
    }
    const queue = createPromptRunQueue({
      admission: {
        resolve: (input) => ({
          input,
          normalizedText: input.text,
          promptTarget: null,
          runSessionKey: key,
          runLifecycle: lifecycles.forKey(key) as never,
          runSessionGeneration: lifecycles.forKey(key).currentGeneration,
          runSnapshot: input.snapshot,
          automaticModelSelection: false,
          project: undefined,
          phiSessionId: session.sessionId,
          stableSessionPath: `phi-session:${session.sessionId}`,
          runId: createRunId(),
          workMode: 'direct'
        }),
        admit: (target) => target as never
      },
      start: {
        allocate: start.allocate,
        allocateFollowUp: start.allocateFollowUp,
        prepare: start.prepare,
        prepareFollowUp: start.prepareFollowUp
      },
      runs: {
        activeRun: (k) => runs.activeRun(k),
        queueFor: (k) => runs.queueFor(k),
        generationFor: (k) => runs.generationFor(k),
        setQueue: (k, q) => runs.setQueue(k, q),
        beginSubmission: (k) => runs.beginPromptSubmission(k),
        endSubmission: (k, sub) => runs.endPromptSubmission(k, sub)
      },
      execution: {
        runner,
        execute: (context, signal, setResult) =>
          executePromptRun(context, executionDeps, signal, setResult)
      },
      skills: {
        get: (id) => loadedSkills.get(id),
        set: (id, names) => loadedSkills.set(id, names),
        resolve: async () => resolvedSkills.map((name) => ({ name, enabled: true }))
      },
      timeline: {
        append: () => ({ eventId: 'e1', sessionId: session.sessionId, type: 'x', createdAt: '' }),
        broadcast: () => undefined,
        logUnexpected: () => undefined,
        logSkillLookupFailure: () => undefined
      },
      invalidation: { flushPending: (k) => switching.flushPendingInvalidation(k) },
      events: {
        notifySessionChanged: () => undefined,
        flushContinuations: () => undefined,
        scheduleTitle: () => undefined
      },
      cleanup: { deleteActiveRun: (k, r) => runs.deleteActiveRunIfCurrent(k, r) },
      sleep: { sync: () => undefined }
    })

    // Resource changes while async job is running -> deferred & reloaded in place.
    await switching.invalidateAgentSession()
    assert.equal(asyncJobAlive, true)
    assert.equal(inPlaceReloads, 1)
    assert.deepEqual(recordEvents, [])

    // User sends next prompt while async job is STILL running -> job not killed, new skill used.
    await queue.submitPromptRun({
      sessionKey: key,
      snapshot: { path: undefined, cwd: '/workspace', permissionMode: 'auto' },
      text: 'use viz',
      promptTarget: null
    })
    await runs.queueFor(key)
    assert.equal(asyncJobAlive, true, 'next prompt must preserve live async job')
    assert.deepEqual(loadedSkills.get(session.sessionId), ['new-viz-skill'])
    assert.deepEqual(recordEvents, [])

    // Once async job ends, the next prompt finishes the non-aborting idle retirement cleanly.
    asyncJobAlive = false
    await queue.submitPromptRun({
      sessionKey: key,
      snapshot: { path: undefined, cwd: '/workspace', permissionMode: 'auto' },
      text: 'after job finished',
      promptTarget: null
    })
    await runs.queueFor(key)
    assert.deepEqual(recordEvents, ['dispose-idle'])
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(phiDir, { recursive: true, force: true })
  }
})

test('prompt submitted during a slow invalidation probe waits cleanly without interruption or double invalidation', async () => {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-toctou-queue-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    const { createSessionSwitching } = await import('../src/main/session-runtime/session-switching')
    const { SessionKeyRegistry } = await import('../src/main/app-state/session-key-registry')
    const { SessionLifecycleRegistry } =
      await import('../src/main/app-state/session-lifecycle-registry')
    const { SessionState } = await import('../src/main/app-state/session-state')
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const keys = new SessionKeyRegistry({
      getFreshSessionCounter: () => 0,
      phiOnlySessionPath: (id) => `phi-session:${id}`
    })
    const canonicalize = (key: string): string => keys.canonicalize(key)
    const lifecycles = new SessionLifecycleRegistry<{ session: Record<string, unknown> }>(
      canonicalize
    )
    const runs = new PromptRunRegistry<PromptRunState>(canonicalize)
    const runner = new SessionRunnerRegistry()
    const key = keys.createPhiKey(session.sessionId, '/workspace')
    keys.setPhiSessionId(key, session.sessionId)
    const sessionState = new SessionState({
      freshSessionCounter: 0,
      cwd: '/workspace',
      selectedModel: null,
      sessionKey: key
    })
    const disposedIds: string[] = []
    let nextRuntime = 1
    const makeRuntimeSession = (id: string): Record<string, unknown> => ({
      id,
      runtimeSessionId: id,
      sessionManager: {
        kind: 'persistent' as const,
        cwd: '/workspace',
        getCwd: () => '/workspace',
        getSessionFile: () => undefined,
        appendSessionInfo: () => undefined,
        setSessionName: async () => false
      },
      messages: [],
      subscribe: () => () => undefined,
      prompt: async () => undefined,
      getContextUsage: async () => null,
      compact: async () => ({ summary: '', tokensBefore: 0 }),
      setAutoCompactionSettings: async () => undefined,
      abort: async () => undefined,
      dispose: async () => {
        disposedIds.push(id)
      },
      setModel: async () => undefined,
      setThinkingLevel: async () => undefined
    })

    const getOrCreateSession = (): Promise<{ session: Record<string, unknown> }> =>
      lifecycles
        .forKey(key)
        .getOrCreate(
          { path: `phi-session:${session.sessionId}`, cwd: '/workspace', permissionMode: 'auto' },
          async () => ({ session: makeRuntimeSession(`rt-${nextRuntime++}`) })
        ).promise
    await getOrCreateSession()

    let resolveProbe!: (busy: boolean) => void
    const probeGate = new Promise<boolean>((resolve) => {
      resolveProbe = resolve
    })
    let probeCalls = 0
    const switching = createSessionSwitching({
      state: {
        sessionState,
        sessionKeys: keys,
        lifecycles,
        promptRuns: runs,
        permissionModes: new Map()
      },
      sessions: {
        linkPhiManagedSessionKey: () => '',
        resolveSessionPermissionMode: () => 'auto',
        getCurrentSessionPayload: () => ({
          path: `phi-session:${session.sessionId}`,
          phiSessionId: session.sessionId,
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
        loadedSkillNamesBySession: new Map(),
        cancelBrowserRun: () => undefined,
        cleanupBrowserRunTabs: async () => undefined,
        cancelPendingRunWaits: () => undefined,
        hasInFlightWork: () => {
          probeCalls += 1
          return probeCalls === 1 ? probeGate : false
        },
        cleanupSessionRecord: async (record) => {
          if (!record) return
          const res = (await record.promise) as { session: { dispose: () => Promise<void> } }
          await res.session.dispose()
        }
      },
      browser: { getRegistry: () => null },
      events: { notifySessionChanged: () => undefined, writeAppLog: () => undefined }
    })

    const start = createPromptRunStart({
      runs: {
        advanceGeneration: (k) => runs.advanceGeneration(k),
        setActiveRun: (k, r) => runs.setActiveRun(k, r)
      },
      continuations: { delete: () => undefined },
      images: { persist: () => [] },
      events: { append: () => ({ eventId: createRunId() }) },
      cleanup: { deleteActiveRun: (k, r) => runs.deleteActiveRunIfCurrent(k, r) }
    })
    const executionDeps: PromptRunExecutionDeps<PromptRunContext> = {
      lifecycle: { getPromptGeneration: (k) => runs.generationFor(k) },
      session: {
        getAgentSession: async () => getOrCreateSession() as never,
        applyNextRunConfiguration: async () => undefined,
        abortSession: async () => undefined,
        abortSessionWithoutCancellingApprovals: async () => undefined,
        linkRuntimeSessionPath: () => undefined,
        recordMaterialization: () => undefined
      },
      models: { selectableRuntimeModels: () => [] },
      timeline: {
        broadcastSessionTimelineEvent: () => undefined,
        logUnexpectedError: () => undefined
      }
    }
    let resolveCount = 0
    const queue = createPromptRunQueue({
      admission: {
        resolve: (input) => {
          resolveCount += 1
          return {
            input,
            normalizedText: input.text,
            promptTarget: null,
            runSessionKey: key,
            runLifecycle: lifecycles.forKey(key) as never,
            runSessionGeneration: lifecycles.forKey(key).currentGeneration,
            runSnapshot: input.snapshot,
            automaticModelSelection: false,
            project: undefined,
            phiSessionId: session.sessionId,
            stableSessionPath: `phi-session:${session.sessionId}`,
            runId: createRunId(),
            workMode: 'direct'
          }
        },
        admit: (target) => target as never
      },
      start: {
        allocate: start.allocate,
        allocateFollowUp: start.allocateFollowUp,
        prepare: start.prepare,
        prepareFollowUp: start.prepareFollowUp
      },
      runs: {
        activeRun: (k) => runs.activeRun(k),
        queueFor: (k) => runs.queueFor(k),
        generationFor: (k) => runs.generationFor(k),
        setQueue: (k, q) => runs.setQueue(k, q),
        beginSubmission: (k) => runs.beginPromptSubmission(k),
        endSubmission: (k, sub) => runs.endPromptSubmission(k, sub)
      },
      execution: {
        runner,
        execute: (context, signal, setResult) =>
          executePromptRun(context, executionDeps, signal, setResult)
      },
      skills: { get: () => [], set: () => undefined, resolve: async () => [] },
      timeline: {
        append: () => ({ eventId: 'e1', sessionId: session.sessionId, type: 'x', createdAt: '' }),
        broadcast: () => undefined,
        logUnexpected: () => undefined,
        logSkillLookupFailure: () => undefined
      },
      invalidation: { flushPending: (k) => switching.flushPendingInvalidation(k) },
      events: {
        notifySessionChanged: () => undefined,
        flushContinuations: () => undefined,
        scheduleTitle: () => undefined
      },
      cleanup: { deleteActiveRun: (k, r) => runs.deleteActiveRunIfCurrent(k, r) },
      sleep: { sync: () => undefined }
    })

    // 1) Start invalidation with a slow (deferred-promise) probe.
    const invalidation = switching.invalidateAgentSession()
    await Promise.resolve()
    assert.equal(probeCalls, 1)

    // 2) Submit a prompt while the probe is still pending -> admission waits on the probe lock.
    const promptPromise = queue.submitPromptRun({
      sessionKey: key,
      snapshot: { path: undefined, cwd: '/workspace', permissionMode: 'auto' },
      text: 'hello mid-probe',
      promptTarget: null
    })
    await Promise.resolve()
    assert.equal(resolveCount, 0, 'prompt admission must serialize behind in-flight invalidation')

    // 3) Resolve the probe: old rt-1 retires cleanly, then prompt runs on rt-2 without interruption.
    resolveProbe(false)
    await invalidation
    await promptPromise
    await runs.queueFor(key)

    assert.deepEqual(disposedIds, ['rt-1'])
    assert.equal(((await getOrCreateSession()) as { session: { id: string } }).session.id, 'rt-2')
    const events = readSessionEvents(session.sessionId)
    assert.deepEqual(
      events.map((event) => event.type),
      ['run_started', 'run_completed']
    )
    // Invalidation was consumed once; no repeat disposal later.
    assert.equal(switching.flushPendingInvalidation(key), undefined)
    assert.deepEqual(disposedIds, ['rt-1'])
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(phiDir, { recursive: true, force: true })
  }
})

test('concurrent run appearing during slow invalidation probe defers via pre-advance recheck and flushes once later', async () => {
  const { createSessionSwitching } = await import('../src/main/session-runtime/session-switching')
  const { SessionKeyRegistry } = await import('../src/main/app-state/session-key-registry')
  const { SessionLifecycleRegistry } =
    await import('../src/main/app-state/session-lifecycle-registry')
  const { SessionState } = await import('../src/main/app-state/session-state')
  const keys = new SessionKeyRegistry({
    getFreshSessionCounter: () => 0,
    phiOnlySessionPath: (id) => `phi-session:${id}`
  })
  const canonicalize = (key: string): string => keys.canonicalize(key)
  const lifecycles = new SessionLifecycleRegistry<{ session: { id: string } }>(canonicalize)
  const runs = new PromptRunRegistry<{ phiSessionId: string; runId: string; cancelled: boolean }>(
    canonicalize
  )
  const key = keys.createPhiKey('sess-race', '/workspace')
  keys.setPhiSessionId(key, 'sess-race')
  const sessionState = new SessionState({
    freshSessionCounter: 0,
    cwd: '/workspace',
    selectedModel: null,
    sessionKey: key
  })
  const disposed: string[] = []
  await lifecycles
    .forKey(key)
    .getOrCreate(
      { path: 'phi-session:sess-race', cwd: '/workspace', permissionMode: 'auto' },
      async () => ({ session: { id: 'rt-live' } })
    ).promise

  let resolveProbe!: (busy: boolean) => void
  const probeGate = new Promise<boolean>((resolve) => {
    resolveProbe = resolve
  })
  let probeCalls = 0

  const switching = createSessionSwitching({
    state: {
      sessionState,
      sessionKeys: keys,
      lifecycles,
      promptRuns: runs,
      permissionModes: new Map()
    },
    sessions: {
      linkPhiManagedSessionKey: () => '',
      resolveSessionPermissionMode: () => 'auto',
      getCurrentSessionPayload: () => ({
        path: 'phi-session:sess-race',
        phiSessionId: 'sess-race',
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
      loadedSkillNamesBySession: new Map(),
      cancelBrowserRun: () => undefined,
      cleanupBrowserRunTabs: async () => undefined,
      cancelPendingRunWaits: () => undefined,
      hasInFlightWork: () => (++probeCalls === 1 ? probeGate : false),
      hasSyncInFlightWork: (sessionKey) => Boolean(runs.activeRun(sessionKey)),
      cleanupSessionRecord: async (record) => {
        if (record) disposed.push((await record.promise).session.id)
      }
    },
    browser: { getRegistry: () => null },
    events: { notifySessionChanged: () => undefined, writeAppLog: () => undefined }
  })

  // Start slow probe while idle.
  const invPromise = switching.invalidateAgentSession()
  await Promise.resolve()
  assert.equal(probeCalls, 1)

  // A concurrent run starts while the probe is still pending.
  const activeRun = { phiSessionId: 'sess-race', runId: 'run-concurrent', cancelled: false }
  runs.setActiveRun(key, activeRun)

  // Slow probe resolves with stale `false`; synchronous pre-advance guard catches activeRun and defers.
  resolveProbe(false)
  await invPromise

  assert.equal(activeRun.cancelled, false)
  assert.notEqual(lifecycles.forKey(key).currentRecord, null, 'prompt record must stay alive')
  assert.deepEqual(disposed, [])

  // After the concurrent run ends, the deferred invalidation replays once later.
  runs.deleteActiveRunIfCurrent(key, activeRun)
  await switching.flushPendingInvalidation(key)
  assert.deepEqual(disposed, ['rt-live'])
  assert.equal(lifecycles.forKey(key).currentRecord, null)
  assert.equal(switching.flushPendingInvalidation(key), undefined)
  assert.deepEqual(disposed, ['rt-live'])
})

test('wake-up continuation delivered from ContinuationScheduler clears coalescing before flushing invalidation', async () => {
  const { ContinuationScheduler } = await import('../src/main/agent/agents/continuation-policy')
  const { createSessionInvalidationControls } =
    await import('../src/main/session-runtime/session-invalidation-guards')
  const { createSessionSwitching } = await import('../src/main/session-runtime/session-switching')
  const { SessionKeyRegistry } = await import('../src/main/app-state/session-key-registry')
  const { SessionLifecycleRegistry } =
    await import('../src/main/app-state/session-lifecycle-registry')
  const { SessionState } = await import('../src/main/app-state/session-state')

  const keys = new SessionKeyRegistry({
    getFreshSessionCounter: () => 0,
    phiOnlySessionPath: (id) => `phi-session:${id}`
  })
  const canonicalize = (key: string): string => keys.canonicalize(key)
  const lifecycles = new SessionLifecycleRegistry<{ session: { id: string } }>(canonicalize)
  const runs = new PromptRunRegistry<{ phiSessionId: string; runId: string; cancelled: boolean }>(
    canonicalize
  )
  const key = keys.createPhiKey('sess-wake', '/workspace')
  keys.setPhiSessionId(key, 'sess-wake')
  const sessionState = new SessionState({
    freshSessionCounter: 0,
    cwd: '/workspace',
    selectedModel: null,
    sessionKey: key
  })
  const disposed: string[] = []
  await lifecycles
    .forKey(key)
    .getOrCreate(
      { path: 'phi-session:sess-wake', cwd: '/workspace', permissionMode: 'auto' },
      async () => ({ session: { id: 'rt-pre-wake' } })
    ).promise

  let wakeDelivered: Promise<void> | undefined
  let resolveWakeDelivered!: () => void
  const wakeGate = new Promise<void>((resolve) => {
    resolveWakeDelivered = resolve
  })

  const scheduler = new ContinuationScheduler({
    coalesceMs: 10,
    isSessionBusy: () => false,
    deliver: () => {
      wakeDelivered = Promise.resolve(switching.flushPendingInvalidation(key)).then(() => {
        resolveWakeDelivered()
      })
      return true
    }
  })

  const controls = createSessionInvalidationControls({
    agentDir: '/tmp/phi-agent',
    getBundledAgentsDir: () => '/tmp/phi-bundled',
    hasActivePromptRun: (k) => Boolean(runs.activeRun(k)),
    hasActivePromptRunForPhi: () => false,
    hasActiveRunnerRun: () => false,
    hasManualCompaction: () => false,
    hasPendingBackgroundApproval: () => false,
    hasPendingWakeup: (id) => scheduler.hasPendingForSession(id),
    resolveSessionCandidate: () => undefined,
    getEngineSessions: () => ({}),
    notifyResourcesChanged: () => undefined
  })

  const switching = createSessionSwitching({
    state: {
      sessionState,
      sessionKeys: keys,
      lifecycles,
      promptRuns: runs,
      permissionModes: new Map()
    },
    sessions: {
      linkPhiManagedSessionKey: () => '',
      resolveSessionPermissionMode: () => 'auto',
      getCurrentSessionPayload: () => ({
        path: 'phi-session:sess-wake',
        phiSessionId: 'sess-wake',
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
      loadedSkillNamesBySession: new Map(),
      cancelBrowserRun: () => undefined,
      cleanupBrowserRunTabs: async () => undefined,
      cancelPendingRunWaits: () => undefined,
      ...controls,
      cleanupSessionRecord: async (record) => {
        if (record) disposed.push((await record.promise).session.id)
      }
    },
    browser: { getRegistry: () => null },
    events: { notifySessionChanged: () => undefined, writeAppLog: () => undefined }
  })

  // Coalescing wake-up defers invalidation while timer hasn't fired.
  scheduler.schedule('sess-wake', {
    type: 'agent_run_finished',
    agentRunId: 'run-bg',
    agent: 'Specialist',
    state: 'done',
    task: 'work',
    toolCalls: 0,
    elapsedSeconds: 1
  })
  assert.equal(scheduler.hasPendingForSession('sess-wake'), true)
  await switching.invalidateAgentSession()
  assert.deepEqual(disposed, [], 'coalescing wake-up must protect session until delivery')

  // When ContinuationScheduler fires deliver, coalescing is already cleared so flush runs once.
  await wakeGate
  await wakeDelivered
  assert.equal(scheduler.hasPendingForSession('sess-wake'), false)
  assert.deepEqual(disposed, ['rt-pre-wake'])
})

test('executePromptRun retries getAgentSession once when an older in-flight warm-up throws StaleSessionError', async () => {
  const { executePromptRun } = await import('../src/main/agent/session/prompt-run-execution')
  const lifecycle = new SessionLifecycle<unknown>()
  let currentPromptGeneration = 1
  let getAgentSessionCalls = 0
  let promptCalls = 0

  const fakeSession = {
    runtimeSessionId: 'rt-fresh',
    model: { provider: 'workbuddy-global', id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
    messages: [],
    prompt: async () => {
      promptCalls += 1
    },
    getContextUsage: async () => null
  } as unknown as import('../src/main/agent/runtime/runtime-adapter').RuntimeAgentSession

  const promptRun = {
    runId: 'run-1',
    generation: 1,
    sessionGeneration: lifecycle.currentGeneration,
    cancelled: false,
    interrupted: false
  }
  const deps: PromptRunExecutionDeps<{
    input: Record<string, never>
    normalizedText: string
    runSessionKey: string
    runLifecycle: { isCurrentGeneration(generation: number): boolean }
    runSnapshot: { path: string; cwd: string; permissionMode: string }
    automaticModelSelection: boolean
    phiSessionId: string
    stableSessionPath: string
    runId: string
    workMode: 'auto'
    promptRun: typeof promptRun
  }> = {
    lifecycle: { getPromptGeneration: () => currentPromptGeneration },
    session: {
      getAgentSession: async () => {
        getAgentSessionCalls += 1
        if (getAgentSessionCalls === 1) throw new StaleSessionError()
        return { session: fakeSession }
      },
      applyNextRunConfiguration: async () => undefined,
      abortSession: async () => undefined,
      abortSessionWithoutCancellingApprovals: async () => undefined,
      linkRuntimeSessionPath: () => undefined,
      recordMaterialization: () => undefined
    },
    models: { selectableRuntimeModels: () => [] },
    timeline: {
      broadcastSessionTimelineEvent: () => undefined,
      logUnexpectedError: () => undefined
    }
  }

  let materializedResult: unknown = null
  await executePromptRun(
    {
      input: {},
      normalizedText: '你好',
      runSessionKey: 'path:phi-session:test-retry',
      runLifecycle: lifecycle,
      runSnapshot: { path: 'phi-session:test-retry', cwd: '/tmp', permissionMode: 'auto' },
      automaticModelSelection: false,
      phiSessionId: 'test-retry',
      stableSessionPath: 'phi-session:test-retry',
      runId: 'run-1',
      workMode: 'auto',
      promptRun
    },
    deps,
    new AbortController().signal,
    (result) => {
      materializedResult = result
    }
  )

  assert.equal(getAgentSessionCalls, 2, 'must retry once when run is still current')
  assert.equal(promptCalls, 1, 'must proceed to prompt after recovering from stale warm-up')
  assert.equal(promptRun.interrupted, false)
  assert.ok(materializedResult)

  // If the prompt generation actually advanced (superseded/stopped), do NOT retry.
  currentPromptGeneration = 2
  getAgentSessionCalls = 0
  promptCalls = 0
  const staleRun = { ...promptRun, interrupted: false }
  await executePromptRun(
    {
      input: {},
      normalizedText: '你好',
      runSessionKey: 'path:phi-session:test-retry',
      runLifecycle: lifecycle,
      runSnapshot: { path: 'phi-session:test-retry', cwd: '/tmp', permissionMode: 'auto' },
      automaticModelSelection: false,
      phiSessionId: 'test-retry',
      stableSessionPath: 'phi-session:test-retry',
      runId: 'run-1',
      workMode: 'auto',
      promptRun: staleRun
    },
    deps,
    new AbortController().signal,
    () => undefined
  )
  assert.equal(getAgentSessionCalls, 1, 'must not retry when prompt generation was superseded')
  assert.equal(promptCalls, 0)
  assert.equal(staleRun.interrupted, true)
})
