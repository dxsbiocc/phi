import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import type { WallClockTicker } from '../src/renderer/src/lib/wallClockTicker'
import type { BackgroundAgentJob, BackgroundShellJob } from '../src/shared/backgroundJobTypes'
import type { EnvironmentBuild } from '../src/shared/environmentBuildTypes'
import type { WrapperRun } from '../src/shared/wrapperTypes'
import type { PluginInstallJob } from '../src/shared/pluginInstallJobTypes'

const STARTED = '2026-12-04T12:00:00.000Z'
const SOURCE_METHODS = [
  'listAgentJobs',
  'listShellJobs',
  'listWrapperRuns',
  'listEnvironmentBuilds',
  'listLocalConnectorJobs',
  'listRemoteProjectUploads',
  'listRemoteJupyterJobs',
  'listNotebookAiGenerationJobs',
  'listPluginInstallJobs'
] as const

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function build(state: EnvironmentBuild['state']): EnvironmentBuild {
  return {
    envId: 'env-1',
    ref: 'phi:demo',
    state,
    phase: state === 'ready' ? 'done' : 'create',
    message: state,
    startedAt: STARTED,
    estimate: { packages: 1, cachedPackages: 0 },
    progress: { packagesDone: state === 'ready' ? 1 : 0, packages: 1 }
  }
}

function run(runId: string, state: WrapperRun['state']): WrapperRun {
  return {
    runId,
    planId: 'plan',
    revision: 1,
    state,
    actor: 'user',
    wrapper: { canonicalId: 'phi/demo', namespace: 'phi', shortId: 'demo', version: '1' },
    trustTier: 'bundled',
    executor: 'local',
    profile: 'local',
    cwd: '/project',
    outDir: '/project/out',
    createdAt: STARTED,
    updatedAt: STARTED
  }
}

function agentJob(state: BackgroundAgentJob['state']): BackgroundAgentJob {
  return {
    agentSessionId: 'runtime',
    agentRunId: 'agent',
    sessionId: 'session',
    sessionPath: 'phi-session:session',
    sessionTitle: 'Example',
    agentName: 'Researcher',
    task: 'Analyze data',
    state,
    background: true,
    startedAt: STARTED
  }
}

type JobStoreHarness = {
  store: BackgroundJobsStore
  api: Record<string, unknown>
  count: (name: string) => number
  trigger: (name: string, data: unknown) => void
  captured: (name: string) => ((data: unknown) => void) | undefined
  timerActive: () => boolean
  eventCount: () => number
  poll: () => Promise<void>
  tick: () => void
}

function harness(overrides: Record<string, unknown> = {}): JobStoreHarness {
  let now = Date.parse(STARTED)
  let timer: (() => void) | undefined
  let tick: ((nowMs: number) => void) | undefined
  const events = new Map<string, (data: unknown) => void>()
  const counts = new Map<string, number>()
  const api: Record<string, unknown> = {
    readBackgroundJobHistory: async () => null,
    writeBackgroundJobHistory: async () => undefined
  }
  for (const name of SOURCE_METHODS) {
    api[name] = async () => {
      counts.set(name, (counts.get(name) ?? 0) + 1)
      const fn = overrides[name] as (() => Promise<unknown>) | undefined
      return fn ? fn() : []
    }
  }
  for (const name of [
    'onAgentEvent',
    'onWrapperRunsChanged',
    'onEnvironmentBuildsChanged',
    'onMcpConnectorSetupChanged',
    'onRemoteProjectUploadsChanged',
    'onRemoteJupyterJobsChanged'
  ]) {
    api[name] = (cb: (data: unknown) => void) => {
      events.set(name, cb)
      return () => {
        events.delete(name)
      }
    }
  }
  api.getWrapperRun = async (id: string) => {
    counts.set('getWrapperRun', (counts.get('getWrapperRun') ?? 0) + 1)
    return (
      overrides.getWrapperRun as (id: string) => Promise<WrapperRun | undefined> | undefined
    )?.(id)
  }
  const ticker: WallClockTicker = {
    now: () => now,
    subscribe(cb) {
      tick = cb
      return () => {
        tick = undefined
      }
    },
    subscriberCount: () => (tick ? 1 : 0)
  }
  const store = new BackgroundJobsStore({
    ticker,
    getApi: () => api as unknown as Window['api'],
    setInterval(cb, intervalMs) {
      assert.equal(intervalMs, 2_000)
      timer = cb
      return 1 as unknown as ReturnType<typeof setInterval>
    },
    clearInterval() {
      timer = undefined
    }
  })
  return {
    store,
    api,
    count: (name: string) => counts.get(name) ?? 0,
    trigger: (name: string, data: unknown) => events.get(name)?.(data),
    captured: (name: string) => events.get(name),
    timerActive: () => timer !== undefined,
    eventCount: () => events.size,
    async poll() {
      now += 2_000
      timer?.()
      await flush()
    },
    tick() {
      now += 1_000
      tick?.(now)
    }
  }
}

test('a job update serializes retained history once and reuses it for the durable write', async (context) => {
  const h = harness()
  const writes: string[] = []
  h.api.writeBackgroundJobHistory = async (payload: string) => {
    writes.push(payload)
  }
  const release = h.store.retain()
  try {
    await flush()
    writes.length = 0
    const serializedHistory: string[] = []
    const stringify = JSON.stringify
    context.mock.method(JSON, 'stringify', (value: unknown, ...options: unknown[]) => {
      const result = Reflect.apply(stringify, JSON, [value, ...options])
      if (
        typeof value === 'object' &&
        value !== null &&
        'schema' in value &&
        value.schema === 1 &&
        'records' in value &&
        Array.isArray(value.records)
      ) {
        serializedHistory.push(result)
      }
      return result
    })

    h.trigger('onEnvironmentBuildsChanged', build('ready'))
    await flush()

    assert.equal(writes.length, 1)
    assert.equal(JSON.parse(writes[0]!).records[0].key, 'environment:env-1')
    assert.deepEqual(serializedHistory, writes)
  } finally {
    release()
  }
})

test('one hour idle: covered sources query only 13 times, uncovered sources keep discovery', async () => {
  const h = harness()
  const release = h.store.retain()
  try {
    await flush()
    assert.equal(h.store.getSnapshot().loaded, true)
    const initial = h.store.getSnapshot()
    for (let index = 0; index < 1800; index += 1) await h.poll()
    for (const source of [
      'listAgentJobs',
      'listWrapperRuns',
      'listEnvironmentBuilds',
      'listLocalConnectorJobs',
      'listRemoteProjectUploads',
      'listRemoteJupyterJobs'
    ]) {
      assert.equal(h.count(source), 13, source)
      assert.ok(1801 / h.count(source) > 100, source)
    }
    for (const source of [
      'listShellJobs',
      'listNotebookAiGenerationJobs',
      'listPluginInstallJobs'
    ]) {
      assert.equal(h.count(source), 1801, source)
    }
    assert.equal(h.store.getSnapshot(), initial, 'unchanged polls do not publish or rederive jobs')
  } finally {
    release()
  }
  assert.equal(h.timerActive(), false)
  assert.equal(h.eventCount(), 0)
})

test('missing event feed falls back to fast polling even in an idle store', async () => {
  const h = harness()
  delete h.api.onEnvironmentBuildsChanged
  const release = h.store.retain()
  try {
    await flush()
    await h.poll()
    assert.equal(h.count('listEnvironmentBuilds'), 2)
    assert.equal(h.count('listWrapperRuns'), 1)
  } finally {
    release()
  }
})

test('event updates are source-specific; wrapper notices read only the changed run', async () => {
  const records = new Map<string, WrapperRun>([['old', run('old', 'completed')]])
  const h = harness({
    listWrapperRuns: async () => [...records.values()],
    getWrapperRun: async (id: string) => records.get(id),
    listAgentJobs: async () => [agentJob('running')]
  })
  const release = h.store.retain()
  try {
    await flush()
    records.set('new', run('new', 'running'))
    h.trigger('onWrapperRunsChanged', { runId: 'new' })
    await flush()
    assert.equal(h.count('getWrapperRun'), 1)
    assert.equal(h.count('listWrapperRuns'), 1)
    assert.deepEqual(
      h.store.getSnapshot().data.wrapperRuns.map((item) => item.runId),
      ['new', 'old']
    )

    h.trigger('onEnvironmentBuildsChanged', build('building'))
    assert.equal(h.store.getSnapshot().data.environmentBuilds[0]?.state, 'building')
    h.trigger('onEnvironmentBuildsChanged', build('ready'))
    assert.equal(h.store.getSnapshot().data.environmentBuilds[0]?.state, 'ready')
    h.trigger('onAgentEvent', { type: 'agent_execution_background' })
    await flush()
    for (const source of SOURCE_METHODS) {
      assert.equal(h.count(source), source === 'listAgentJobs' ? 2 : 1, source)
    }
    // Agent progress is still queried while a known background agent is active.
    await h.poll()
    assert.equal(h.count('listAgentJobs'), 3)
    assert.equal(h.count('listWrapperRuns'), 1)
  } finally {
    release()
  }
})

test('pushed state wins over a delayed old list snapshot, then source repairs itself', async () => {
  const pending = deferred<EnvironmentBuild[]>()
  let envListReads = 0
  const h = harness({
    listEnvironmentBuilds: async () => (++envListReads === 1 ? pending.promise : [build('ready')])
  })
  const seen: (string | undefined)[] = []
  const release = h.store.subscribe(() =>
    seen.push(h.store.getSnapshot().data.environmentBuilds[0]?.state)
  )
  try {
    await flush()
    h.trigger('onEnvironmentBuildsChanged', build('ready'))
    pending.resolve([build('building')])
    await flush()
    assert.equal(h.count('listEnvironmentBuilds'), 2)
    assert.equal(h.store.getSnapshot().data.environmentBuilds[0]?.state, 'ready')
    assert.ok(!seen.includes('building'))
    assert.equal(h.store.getSnapshot().loaded, true)
    assert.equal(h.count('listAgentJobs'), 1)
  } finally {
    release()
  }
})

test('an in-flight invalidation queues one trailing source refresh and ignores the stale result', async () => {
  const pending = deferred<BackgroundAgentJob[]>()
  let reads = 0
  const h = harness({
    listAgentJobs: async () => {
      reads += 1
      if (reads === 1) return []
      if (reads === 2) return pending.promise
      return [agentJob('done')]
    }
  })
  const seen: (string | undefined)[] = []
  const release = h.store.subscribe(() => seen.push(h.store.getSnapshot().data.agentJobs[0]?.state))
  try {
    await flush()
    h.trigger('onAgentEvent', { type: 'agent_execution_background' })
    await flush()
    for (let index = 0; index < 10; index += 1)
      h.trigger('onAgentEvent', { type: 'agent_execution_completed' })
    await flush()
    assert.equal(h.count('listAgentJobs'), 2)
    pending.resolve([agentJob('running')])
    await flush()
    assert.equal(h.count('listAgentJobs'), 3)
    assert.equal(h.store.getSnapshot().data.agentJobs[0]?.state, 'done')
    assert.ok(!seen.includes('running'))
    assert.equal(h.count('listWrapperRuns'), 1)
  } finally {
    release()
  }
})

test('slow source does not block local source discovery; clock ticks keep job arrays stable', async () => {
  const shell = deferred<BackgroundShellJob[]>()
  let plugins: PluginInstallJob[] = []
  const h = harness({
    listShellJobs: () => shell.promise,
    listPluginInstallJobs: async () => plugins
  })
  const release = h.store.retain()
  try {
    await flush()
    plugins = [
      {
        id: 'plugin-1',
        pluginId: 'demo',
        title: 'demo',
        version: '1',
        action: 'install',
        state: 'running',
        startedAt: STARTED
      }
    ]
    await h.poll()
    assert.equal(h.store.getSnapshot().data.pluginInstallJobs[0]?.state, 'running')
    assert.equal(h.count('listShellJobs'), 1, 'ordinary timer never queues overlapping slow IPC')
    const data = h.store.getSnapshot().data
    const jobs = h.store.getSnapshot().jobs
    h.tick()
    assert.equal(h.store.getSnapshot().data, data)
    assert.equal(h.store.getSnapshot().jobs, jobs)
    shell.resolve([])
    await flush()
    assert.equal(h.store.getSnapshot().loaded, true)
  } finally {
    release()
  }
})

test('failed event-covered source retries quickly, preserving prior records until success', async () => {
  let shouldFail = false
  const records = [run('old', 'running')]
  const h = harness({
    listWrapperRuns: async () => records,
    getWrapperRun: async () => {
      if (shouldFail) throw new Error('temporary')
      return records[0]
    }
  })
  const release = h.store.retain()
  try {
    await flush()
    shouldFail = true
    h.trigger('onWrapperRunsChanged', { runId: 'old' })
    await flush()
    assert.ok(h.store.getSnapshot().error)
    assert.equal(h.store.getSnapshot().data.wrapperRuns[0]?.state, 'running')
    records[0] = run('old', 'completed')
    await h.poll()
    assert.equal(h.count('listWrapperRuns'), 2)
    assert.equal(h.store.getSnapshot().data.wrapperRuns[0]?.state, 'completed')
    assert.equal(h.store.getSnapshot().error, '')
  } finally {
    release()
  }
})

test('release/re-retain discards prior unresolved queries and stale subscription callbacks', async () => {
  const pending = deferred<EnvironmentBuild[]>()
  let reads = 0
  const h = harness({
    listEnvironmentBuilds: async () => (++reads === 1 ? pending.promise : [build('ready')])
  })
  const release = h.store.retain()
  await flush()
  const stale = h.captured('onEnvironmentBuildsChanged')
  release()
  const releaseAgain = h.store.retain()
  try {
    await flush()
    assert.equal(h.store.getSnapshot().data.environmentBuilds[0]?.state, 'ready')
    stale?.(build('building'))
    pending.resolve([build('building')])
    await flush()
    assert.equal(h.store.getSnapshot().data.environmentBuilds[0]?.state, 'ready')
    assert.equal(h.store.getSnapshot().loaded, true)
  } finally {
    releaseAgain()
  }
})

test('Wrapper catalogue joins the shared initial load and explicit refresh touches only Wrapper', async () => {
  const snapshot = deferred<WrapperRun[]>()
  let reads = 0
  const h = harness({
    listWrapperRuns: async () => (++reads === 1 ? snapshot.promise : [run('new', 'running')])
  })
  const releaseJobs = h.store.retain()
  const releaseCatalog = h.store.subscribe(() => undefined)
  try {
    const catalog = h.store.refreshWrapperRuns(false)
    await flush()
    assert.equal(h.count('listWrapperRuns'), 1)
    snapshot.resolve([run('old', 'completed')])
    await catalog
    await flush()
    await h.store.refreshWrapperRuns(false)
    assert.equal(h.count('listWrapperRuns'), 1)
    await h.store.refreshWrapperRuns()
    assert.equal(h.count('listWrapperRuns'), 2)
    assert.equal(h.count('listAgentJobs'), 1)
    assert.equal(h.store.getSnapshot().data.wrapperRuns[0]?.runId, 'new')
    const hook = readFileSync(
      'src/renderer/src/features/wrapper/hooks/useWrapperCatalog.ts',
      'utf8'
    )
    assert.match(hook, /useBackgroundWrapperRuns\(\)/)
    assert.doesNotMatch(hook, /listWrapperRuns\(|onWrapperRunsChanged\(/)
  } finally {
    releaseCatalog()
    releaseJobs()
  }
})

test('a new write to one Wrapper cannot invalidate another Wrapper result in the same batch', async () => {
  const delayed = deferred<WrapperRun>()
  let firstRead = true
  const h = harness({
    getWrapperRun: async (id: string) => {
      if (id === 'a' && firstRead) {
        firstRead = false
        return delayed.promise
      }
      return run(id, 'completed')
    }
  })
  const release = h.store.retain()
  try {
    await flush()
    h.trigger('onWrapperRunsChanged', { runId: 'a' })
    await flush()
    h.trigger('onWrapperRunsChanged', { runId: 'b' })
    delayed.resolve(run('a', 'running'))
    await flush()
    assert.equal(h.count('getWrapperRun'), 2, 'unrelated id did not repeat earlier read')
    assert.equal(h.count('listWrapperRuns'), 1)
    assert.deepEqual(
      h.store.getSnapshot().data.wrapperRuns.map(({ runId, state }) => [runId, state]),
      [
        ['b', 'completed'],
        ['a', 'running']
      ]
    )

    // The same run updated twice while its read was pending must keep only the newest.
    const same = deferred<WrapperRun>()
    let sameReads = 0
    h.api.getWrapperRun = async () => (++sameReads === 1 ? same.promise : run('a', 'completed'))
    h.trigger('onWrapperRunsChanged', { runId: 'a' })
    await flush()
    h.trigger('onWrapperRunsChanged', { runId: 'a' })
    same.resolve(run('a', 'queued'))
    await flush()
    assert.equal(sameReads, 2)
    assert.equal(
      h.store.getSnapshot().data.wrapperRuns.find(({ runId }) => runId === 'a')?.state,
      'completed'
    )
  } finally {
    release()
  }
})

test('connector, upload and Jupyter feeds publish complete records without polling', async () => {
  const h = harness()
  const release = h.store.retain()
  try {
    await flush()
    const connector = {
      id: 'connector',
      kind: 'local-stdio',
      phase: 'starting',
      revision: 1,
      startedAt: STARTED,
      updatedAt: STARTED,
      title: 'Demo'
    }
    h.trigger('onMcpConnectorSetupChanged', connector)
    h.trigger('onMcpConnectorSetupChanged', { ...connector, revision: 2, phase: 'ready' })
    const upload = {
      id: 'upload',
      status: 'uploading',
      sourcePaths: [],
      destinationDirectory: 'data',
      totalFiles: 1,
      totalBytes: 100,
      bytesTransferred: 25,
      bytesPerSecond: 10,
      requiresConfirmation: false,
      confirmed: true,
      files: [],
      createdAt: Date.parse(STARTED),
      updatedAt: Date.parse(STARTED)
    }
    h.trigger('onRemoteProjectUploadsChanged', upload)
    h.trigger('onRemoteProjectUploadsChanged', {
      ...upload,
      bytesTransferred: 100,
      status: 'completed'
    })
    const jupyter = {
      id: 'jupyter',
      projectId: 'project',
      projectName: 'Test',
      serverLabel: 'Server',
      state: 'running',
      phase: 'connecting',
      startedAt: STARTED,
      entries: []
    }
    h.trigger('onRemoteJupyterJobsChanged', jupyter)
    h.trigger('onRemoteJupyterJobsChanged', {
      ...jupyter,
      state: 'ready',
      phase: 'ready',
      finishedAt: STARTED
    })
    assert.equal(h.store.getSnapshot().data.connectorJobs[0]?.phase, 'ready')
    assert.equal(h.store.getSnapshot().data.uploadJobs[0]?.status, 'completed')
    assert.equal(h.store.getSnapshot().data.jupyterJobs[0]?.state, 'ready')
    for (const source of SOURCE_METHODS) assert.equal(h.count(source), 1, source)
  } finally {
    release()
  }
})

test('uncovered sources discover their new tasks promptly despite zero initially active jobs', async () => {
  let shellJobs: unknown[] = []
  let notebookJobs: unknown[] = []
  let pluginJobs: unknown[] = []
  const h = harness({
    listShellJobs: async () => shellJobs,
    listNotebookAiGenerationJobs: async () => notebookJobs,
    listPluginInstallJobs: async () => pluginJobs
  })
  const release = h.store.retain()
  try {
    await flush()
    assert.equal(h.store.getSnapshot().jobs.active.length, 0)
    shellJobs = [
      {
        agentSessionId: 'runtime',
        jobId: 'shell-1',
        sessionId: 'session',
        sessionPath: 'phi-session:session',
        sessionTitle: 'Example',
        command: 'example',
        state: 'running',
        startedAt: STARTED
      }
    ]
    notebookJobs = [
      {
        id: 'notebook-1',
        requestId: 'req',
        projectCwd: '/project',
        notebookPath: '/project/demo.ipynb',
        notebookName: 'demo',
        model: 'model',
        prompt: 'inspect data',
        state: 'running',
        phase: 'preparing',
        updatedAt: STARTED,
        startedAt: STARTED
      }
    ]
    pluginJobs = [
      {
        id: 'plugin-1',
        pluginId: 'demo',
        title: 'demo',
        version: '1',
        action: 'install',
        state: 'running',
        startedAt: STARTED
      }
    ]
    await h.poll()
    assert.equal(h.store.getSnapshot().data.shellJobs[0]?.state, 'running')
    assert.equal(h.store.getSnapshot().data.notebookAiJobs[0]?.state, 'running')
    assert.equal(h.store.getSnapshot().data.pluginInstallJobs[0]?.state, 'running')
    assert.equal(h.store.getSnapshot().jobs.active.length, 3)
    assert.equal(h.count('listWrapperRuns'), 1)
  } finally {
    release()
  }
})
