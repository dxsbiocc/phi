import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { createHostJobClient } from '../src/main/agent/wrappers/composition/job-host-client'
import { wrapperJobHostHandlers } from '../src/main/agent/wrappers/composition/job-host-handlers'
import { WrapperJobManager } from '../src/main/agent/wrappers/composition/job-manager'
import {
  WRAPPER_CATALOG_HOST_METHODS,
  WRAPPER_JOB_HOST_METHODS,
  type WrapperJobStatus
} from '../src/main/agent/wrappers/composition/job-types'
import { buildWrapperCompositionTools } from '../src/main/agent/wrappers/composition/tools'
import { selectBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobs'
import { groupBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobGroups'
import {
  newlyObservedJobs,
  workflowPhase
} from '../src/renderer/src/features/jobs/hooks/useBackgroundJobArrivals'
import {
  getWrapperRunsDir,
  listWrapperRuns,
  readWrapperRun,
  writeWrapperRun
} from '../src/main/agent/wrappers/store'
import {
  FAKE_NEXTFLOW,
  WRAPPER_ID,
  FIXTURE_GFF,
  isAlive,
  pidFileReady,
  settlesWithin,
  waitFor,
  withSandbox,
  type Sandbox
} from './helpers/wrapperSandbox'

function manager(
  sb: Sandbox,
  options: ConstructorParameters<typeof WrapperJobManager>[0] = {}
): WrapperJobManager {
  return new WrapperJobManager({ agentDir: () => sb.agentDir, progressThrottleMs: 0, ...options })
}

async function startJob(
  m: WrapperJobManager,
  sb: Sandbox,
  overrides: Record<string, unknown> = {}
): Promise<WrapperJobStatus> {
  const result = await m.start({
    id: WRAPPER_ID,
    overrides: { gff: FIXTURE_GFF, outdir: sb.outdir, ...overrides },
    profile: 'docker'
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.status
}

// ── the manager ───────────────────────────────────────────────────────────

test('start returns at once with a running job while Nextflow is still going', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    // The pipeline cannot finish until the gate opens, so start resolving at all proves it
    // did not wait — no wall-clock bound that a loaded machine could blow.
    sb.holdGate()
    const m = manager(sb)

    const status = await settlesWithin(startJob(m, sb), 'start must not wait for the pipeline')
    assert.equal(existsSync(join(sb.outdir, 'gffread', 'out.gtf')), false)

    assert.equal(status.state, 'running')
    assert.match(status.runId, /^wrun_/)
    assert.equal(status.wrapperId, WRAPPER_ID)
    assert.equal(status.profile, 'docker')
    assert.equal(readWrapperRun(status.runId, sb.agentDir)?.state, 'running')

    sb.releaseGate()
    const done = await m.wait(status.runId, 20_000)
    assert.equal(done?.state, 'completed')
  })
})

test('status reports progress and the log tail while the run is in flight', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb)
    const { runId } = await startJob(m, sb)

    await waitFor(() => (m.statusSync(runId)?.progress.started ?? 0) >= 1)
    const status = await m.status(runId)
    assert.equal(status?.state, 'running')
    assert.equal(status?.progress.started, 1)
    assert.equal(status?.progress.current, 'GFFREAD')
    assert.equal(status?.progress.total, 1)
    assert.match(status?.logTail ?? '', /\[PROCESS 87\/ef5c73\] GFFREAD/)

    // Persisted too, so the Wrappers view can show it without asking the manager.
    await waitFor(() => readWrapperRun(runId, sb.agentDir)?.progress?.started === 1)
    await m.cancel(runId)
    await m.wait(runId, 10_000)
  })
})

test('a finished run keeps its full log, outputs and final progress on disk', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)
    const { runId } = await startJob(m, sb)
    const done = await m.wait(runId, 20_000)

    assert.equal(done?.state, 'completed')
    assert.equal(done?.exitCode, 0)
    assert.equal(
      done?.outputs?.some((o) => o.primary && o.exists),
      true
    )
    assert.deepEqual(done?.missingOutputs, [])
    assert.match(
      readFileSync(join(getWrapperRunsDir(sb.agentDir), runId, 'nextflow.log'), 'utf8'),
      /\[SUCCESS\]/
    )
    assert.equal(readWrapperRun(runId, sb.agentDir)?.progress?.started, 1)

    // A brand-new manager (e.g. after a restart) answers from the store.
    const later = await manager(sb).status(runId)
    assert.equal(later?.state, 'completed')
    assert.match(later?.logTail ?? '', /\[SUCCESS\]/)
    assert.equal(later?.progress.started, 1)
  })
})

test('a failing run ends failed with its exit code and the error in the log', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'fail'
    const m = manager(sb)
    const { runId } = await startJob(m, sb)
    const done = await m.wait(runId, 20_000)

    assert.equal(done?.state, 'failed')
    assert.equal(done?.exitCode, 1)
    assert.match(done?.logTail ?? '', /boom/)
  })
})

test('cancel marks the run cancelling at once, then cancelled once Nextflow is really gone', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb, { killGraceMs: 500 })
    const { runId } = await startJob(m, sb)
    await waitFor(() => pidFileReady(sb))
    const pid = Number(readFileSync(sb.pidFile, 'utf8'))

    const cancelled = await m.cancel(runId)
    assert.equal(cancelled.ok, true)
    assert.equal(readWrapperRun(runId, sb.agentDir)?.state, 'cancelling')

    const done = await m.wait(runId, 10_000)
    assert.equal(done?.state, 'cancelled')
    await waitFor(() => !isAlive(pid))
  })
})

test('cancelling an unknown or already finished run is refused', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)
    const { runId } = await startJob(m, sb)
    await m.wait(runId, 20_000)

    const finished = await m.cancel(runId)
    assert.equal(finished.ok, false)
    const unknown = await m.cancel('wrun_nope')
    assert.equal(unknown.ok, false)
  })
})

test('invalid parameters, an unknown wrapper or an unknown profile are rejected without recording a run', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)

    const badParams = await m.start({ id: WRAPPER_ID, overrides: { nope: 1 }, profile: 'docker' })
    assert.equal(badParams.ok, false)
    assert.match(badParams.ok ? '' : badParams.error, /Unknown parameter: nope/)

    const unknownWrapper = await m.start({
      id: 'nf-core/modules/does-not-exist',
      overrides: {},
      profile: 'docker'
    })
    assert.equal(unknownWrapper.ok, false)
    assert.match(unknownWrapper.ok ? '' : unknownWrapper.error, /not found/i)

    const badProfile = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF },
      profile: 'podman'
    })
    assert.equal(badProfile.ok, false)
    assert.match(badProfile.ok ? '' : badProfile.error, /profile/i)

    assert.deepEqual(listWrapperRuns(sb.agentDir), [])
  })
})

test('local wrapper start pauses for missing host tools and preserves a declined block', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    let seen: { profile: string; runtimeSessionId?: string } | undefined
    const m = manager(sb, {
      checkLocalEnvironment: async (input) => {
        seen = input
        return { blocked: 'Docker is missing and the user declined to choose it.' }
      }
    })

    const result = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'runtime-local'
    })

    assert.deepEqual(seen, { profile: 'docker', runtimeSessionId: 'runtime-local' })
    assert.deepEqual(result, {
      ok: false,
      error: 'Docker is missing and the user declined to choose it.'
    })
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])
  })
})

test('the number of concurrent jobs is limited', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb, { maxConcurrent: 1, killGraceMs: 300 })
    const first = await startJob(m, sb)

    const second = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker'
    })
    assert.equal(second.ok, false)
    assert.match(second.ok ? '' : second.error, /already running|too many/i)
    assert.equal(listWrapperRuns(sb.agentDir).length, 1)

    await m.cancel(first.runId)
    await m.wait(first.runId, 10_000)
  })
})

test('wait returns the still-running status when the timeout passes first', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb, { killGraceMs: 300 })
    const { runId } = await startJob(m, sb)

    // The hung pipeline never ends, so wait settling at all proves its timeout fired; load
    // can only delay that, never bring it early, so the lower bound is the real check.
    const began = Date.now()
    const status = await settlesWithin(m.wait(runId, 300), 'wait must give up at its timeout')
    assert.equal(status?.state, 'running')
    assert.ok(Date.now() - began >= 250)

    await m.cancel(runId)
    await m.wait(runId, 10_000)
    assert.equal(await m.wait('wrun_nope', 100), undefined)
  })
})

test('list returns runs newest first, live and stored', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)
    const a = await startJob(m, sb)
    await m.wait(a.runId, 20_000)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const b = await startJob(m, sb)
    await m.wait(b.runId, 20_000)

    const runs = await manager(sb).list()
    assert.deepEqual(
      runs.map((r) => r.runId),
      [b.runId, a.runId]
    )
    assert.equal(runs[0].wrapperId, WRAPPER_ID)
    assert.equal(runs[0].state, 'completed')
    assert.equal((await m.list(1)).length, 1)
  })
})

test('listeners hear about a run starting, progressing and ending', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)
    const heard: string[] = []
    const off = m.onChange((runId) => heard.push(runId))
    const { runId } = await startJob(m, sb)
    await m.wait(runId, 20_000)

    assert.ok(heard.length >= 2)
    assert.ok(heard.every((id) => id === runId))
    off()
    const before = heard.length
    await startJob(m, sb).then((s) => m.wait(s.runId, 20_000))
    assert.equal(heard.length, before)
  })
})

test('shutdown kills live jobs and records them cancelled immediately', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb, { killGraceMs: 300 })
    const { runId } = await startJob(m, sb)
    await waitFor(() => pidFileReady(sb))
    const pid = Number(readFileSync(sb.pidFile, 'utf8'))

    m.shutdown()

    assert.equal(readWrapperRun(runId, sb.agentDir)?.state, 'cancelled')
    await waitFor(() => !isAlive(pid))
    assert.equal(existsSync(join(getWrapperRunsDir(sb.agentDir), runId, 'summary.json')), true)
  })
})

// ── the agent tools ───────────────────────────────────────────────────────

function toolsFor(
  m: WrapperJobManager
): Record<string, ReturnType<typeof buildWrapperCompositionTools>[number]> {
  return Object.fromEntries(buildWrapperCompositionTools(m).map((tool) => [tool.name, tool]))
}

function executeTool(
  tool: ReturnType<typeof buildWrapperCompositionTools>[number],
  toolCallId: string,
  params: Record<string, unknown>,
  signal?: AbortSignal
): ReturnType<ReturnType<typeof buildWrapperCompositionTools>[number]['execute']> {
  return tool.execute(
    toolCallId,
    params,
    undefined,
    { cwd: process.cwd(), recentUserImages: () => [] },
    signal
  )
}

function text(result: { content?: unknown }): string {
  return (result.content as Array<{ text: string }>).map((part) => part.text).join('')
}

test('the composition toolset is search, inspect, run, status, wait and cancel', async () => {
  await withSandbox(async (sb) => {
    assert.deepEqual(
      buildWrapperCompositionTools(manager(sb)).map((tool) => tool.name),
      [
        'wrapper_search',
        'wrapper_inspect',
        'wrapper_run',
        'wrapper_status',
        'wrapper_wait',
        'wrapper_cancel'
      ]
    )
  })
})

test('wrapper_run returns immediately with a run id and leaves the run in the background', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    // Held open until released: the tool returning at all proves it left the run running.
    sb.holdGate()
    const m = manager(sb)
    const tools = toolsFor(m)

    const result = await settlesWithin(
      executeTool(tools.wrapper_run, 'call', {
        id: WRAPPER_ID,
        params: { gff: FIXTURE_GFF, outdir: sb.outdir }
      }),
      'wrapper_run must not wait for the pipeline'
    )

    assert.equal(result.isError, undefined)
    const runId = (result.details as { runId: string }).runId
    assert.equal((result.details as { kind: string }).kind, 'wrapper_run_started')
    assert.match(text(result), new RegExp(runId))
    assert.match(text(result), /background/i)
    assert.equal(readWrapperRun(runId, sb.agentDir)?.state, 'running')

    sb.releaseGate()
    assert.equal((await m.wait(runId, 20_000))?.state, 'completed')
  })
})

test('wrapper_run reports rejected parameters as an error and starts nothing', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const tools = toolsFor(manager(sb))
    const result = await executeTool(tools.wrapper_run, 'call', {
      id: WRAPPER_ID,
      params: { read: 'x' }
    })
    assert.equal(result.isError, true)
    assert.match(text(result), /Unknown parameter: read/)
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])

    const noId = await executeTool(tools.wrapper_run, 'call', {})
    assert.equal(noId.isError, true)
    const badProfile = await executeTool(tools.wrapper_run, 'call', {
      id: WRAPPER_ID,
      profile: 'podman'
    })
    assert.equal(badProfile.isError, true)
  })
})

test('wrapper_status describes a run, or lists recent runs without an id', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)
    const tools = toolsFor(m)
    const { runId } = await startJob(m, sb)
    await m.wait(runId, 20_000)

    const one = await executeTool(tools.wrapper_status, 'call', { run_id: runId })
    assert.equal(one.isError, undefined)
    assert.match(text(one), new RegExp(runId))
    assert.match(text(one), /completed/)
    assert.match(text(one), /Progress: 1 of 1/)
    assert.match(text(one), /gffread/)
    assert.match(text(one), new RegExp(sb.outdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    const list = await executeTool(tools.wrapper_status, 'call', {})
    assert.match(text(list), new RegExp(runId))
    assert.match(text(list), /nf-core\/modules\/gffread/)

    const missing = await executeTool(tools.wrapper_status, 'call', { run_id: 'wrun_nope' })
    assert.equal(missing.isError, true)
  })
})

test('wrapper_wait blocks until the run ends; on timeout it reports still running, not an error', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb, { killGraceMs: 300 })
    const tools = toolsFor(m)
    const { runId } = await startJob(m, sb)

    const waiting = await executeTool(tools.wrapper_wait, 'call', {
      run_id: runId,
      timeout_seconds: 1
    })
    assert.equal(waiting.isError, undefined)
    assert.match(text(waiting), /still running/i)

    await m.cancel(runId)
    const ended = await executeTool(tools.wrapper_wait, 'call', {
      run_id: runId,
      timeout_seconds: 10
    })
    assert.match(text(ended), /cancelled/)
    assert.doesNotMatch(text(ended), /still running/i)

    const missing = await executeTool(tools.wrapper_wait, 'call', { run_id: 'wrun_nope' })
    assert.equal(missing.isError, true)
  })
})

test('wrapper_wait stops waiting when the tool call is aborted, without touching the run', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb, { killGraceMs: 300 })
    const tools = toolsFor(m)
    const { runId } = await startJob(m, sb)

    const controller = new AbortController()
    const began = Date.now()
    const pending = executeTool(
      tools.wrapper_wait,
      'call',
      { run_id: runId, timeout_seconds: 60 },
      controller.signal
    )
    setTimeout(() => controller.abort(), 100)
    const result = await pending

    assert.ok(Date.now() - began < 3000)
    assert.match(text(result), /still running/i)
    assert.equal((await m.status(runId))?.state, 'running')
    await m.cancel(runId)
    await m.wait(runId, 10_000)
  })
})

test('wrapper_cancel stops a run; cancelling something that is not running is an error', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb, { killGraceMs: 300 })
    const tools = toolsFor(m)
    const { runId } = await startJob(m, sb)

    const result = await executeTool(tools.wrapper_cancel, 'call', { run_id: runId })
    assert.equal(result.isError, undefined)
    assert.match(text(result), /cancel/i)
    assert.equal((await m.wait(runId, 10_000))?.state, 'cancelled')

    const again = await executeTool(tools.wrapper_cancel, 'call', { run_id: runId })
    assert.equal(again.isError, true)
  })
})

test('status, wait and cancel are read-only or write tiers as appropriate', async () => {
  await withSandbox(async (sb) => {
    const tools = toolsFor(manager(sb))
    assert.equal(tools.wrapper_run.approval, 'write')
    assert.equal(tools.wrapper_cancel.approval, 'write')
    assert.equal(tools.wrapper_status.approval, 'read')
    assert.equal(tools.wrapper_wait.approval, 'read')
  })
})

// ── across the process boundary ───────────────────────────────────────────

test('the host client forwards each call to its host method and returns the result unchanged', async () => {
  const calls: Array<{ method: string; params: unknown }> = []
  const client = createHostJobClient(async (method, params) => {
    calls.push({ method, params })
    return { echoed: method }
  })

  await client.start({ id: 'a', overrides: { x: 1 }, profile: 'docker' })
  await client.status('r1')
  await client.list(3)
  await client.cancel('r1')
  const waited = await client.wait('r1', 5000)
  await client.search('gff annotation')
  const inspected = await client.inspect(WRAPPER_ID)

  assert.deepEqual(
    calls.map((c) => c.method),
    [
      WRAPPER_JOB_HOST_METHODS.start,
      WRAPPER_JOB_HOST_METHODS.status,
      WRAPPER_JOB_HOST_METHODS.list,
      WRAPPER_JOB_HOST_METHODS.cancel,
      WRAPPER_JOB_HOST_METHODS.wait,
      WRAPPER_CATALOG_HOST_METHODS.search,
      WRAPPER_CATALOG_HOST_METHODS.inspect
    ]
  )
  assert.deepEqual(calls[0].params, { id: 'a', overrides: { x: 1 }, profile: 'docker' })
  assert.deepEqual(calls[1].params, { runId: 'r1' })
  assert.deepEqual(calls[2].params, { limit: 3 })
  assert.deepEqual(calls[4].params, { runId: 'r1', timeoutMs: 5000 })
  assert.deepEqual(calls[5].params, { query: 'gff annotation' })
  assert.deepEqual(calls[6].params, { id: WRAPPER_ID })
  assert.deepEqual(waited, { echoed: WRAPPER_JOB_HOST_METHODS.wait })
  assert.deepEqual(inspected, { echoed: WRAPPER_CATALOG_HOST_METHODS.inspect })
})

test('worker Wrapper search and inspect return host catalog results without local discovery', async () => {
  const searchResult = {
    content: [{ type: 'text' as const, text: '[{"id":"desktop/wrapper"}]' }],
    details: {
      kind: 'wrapper_search_results',
      results: [{ id: 'desktop/wrapper', name: 'Desktop Wrapper', summary: 'Desktop only' }]
    }
  }
  const inspectResult = {
    content: [{ type: 'text' as const, text: '{"id":"desktop/wrapper"}' }],
    details: {
      kind: 'wrapper_manifest',
      manifest: { id: 'desktop/wrapper' },
      defaultParams: { outdir: 'results' }
    }
  }
  const calls: Array<{ method: string; params: unknown }> = []
  const client = createHostJobClient(async (method, params) => {
    calls.push({ method, params })
    if (method === WRAPPER_CATALOG_HOST_METHODS.search) return searchResult
    if (method === WRAPPER_CATALOG_HOST_METHODS.inspect) return inspectResult
    throw new Error(`Unexpected host method: ${method}`)
  })
  const tools = Object.fromEntries(
    buildWrapperCompositionTools(client, { agentDir: '/definitely/missing/worker-agent' }).map(
      (tool) => [tool.name, tool]
    )
  )

  assert.deepEqual(
    await executeTool(tools.wrapper_search, 'search', { query: 'desktop' }),
    searchResult
  )
  assert.deepEqual(
    await executeTool(tools.wrapper_inspect, 'inspect', { id: 'desktop/wrapper' }),
    inspectResult
  )
  assert.deepEqual(calls, [
    { method: WRAPPER_CATALOG_HOST_METHODS.search, params: { query: 'desktop' } },
    { method: WRAPPER_CATALOG_HOST_METHODS.inspect, params: { id: 'desktop/wrapper' } }
  ])
})

test('catalog host handlers rank and inspect the desktop catalog and reject invalid input', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const handlers = wrapperJobHostHandlers(manager(sb), {
      discovery: { agentDir: sb.agentDir }
    })

    const searched = (await handlers[WRAPPER_CATALOG_HOST_METHODS.search]({
      query: 'annotation conversion'
    })) as {
      details: { results: Array<{ id: string }> }
    }
    assert.deepEqual(
      searched.details.results.map((entry) => entry.id),
      [WRAPPER_ID]
    )

    const inspected = (await handlers[WRAPPER_CATALOG_HOST_METHODS.inspect]({
      id: WRAPPER_ID
    })) as {
      details: { manifest: { id: string }; defaultParams: Record<string, unknown> }
    }
    assert.equal(inspected.details.manifest.id, WRAPPER_ID)
    // The smoke-test input is not offered as a default; inputs must be passed explicitly.
    assert.deepEqual(inspected.details.defaultParams, { outdir: 'results' })

    const unknown = (await handlers[WRAPPER_CATALOG_HOST_METHODS.inspect]({
      id: 'guessed/missing'
    })) as {
      content: Array<{ text: string }>
      isError?: boolean
    }
    assert.equal(unknown.isError, true)
    assert.match(unknown.content[0].text, /Wrapper not found: guessed\/missing/)

    await assert.rejects(
      () => handlers[WRAPPER_CATALOG_HOST_METHODS.search]({ query: 42 }),
      /query/
    )
    await assert.rejects(
      () => handlers[WRAPPER_CATALOG_HOST_METHODS.search]({ query: 'x'.repeat(501) }),
      /query/
    )
    await assert.rejects(() => handlers[WRAPPER_CATALOG_HOST_METHODS.inspect]({ id: '' }), /id/)
    await assert.rejects(
      () => handlers[WRAPPER_CATALOG_HOST_METHODS.inspect]({ id: 'x'.repeat(513) }),
      /id/
    )

    const started = (await handlers[WRAPPER_JOB_HOST_METHODS.start]({
      id: searched.details.results[0].id,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker'
    })) as { ok: true; status: { runId: string } }
    assert.equal(started.ok, true)
    const done = (await handlers[WRAPPER_JOB_HOST_METHODS.wait]({
      runId: started.status.runId,
      timeoutMs: 20_000
    })) as { state: string }
    assert.equal(done.state, 'completed')
  })
})

test('host handlers validate what the worker sends and drive the manager end to end', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const handlers = wrapperJobHostHandlers(manager(sb))

    await assert.rejects(async () => handlers[WRAPPER_JOB_HOST_METHODS.start]({}), /id/)
    // `profile` is optional now (its default depends on where the run goes); `target: remote`
    // reaches the manager, which here has no remote support and says so.
    const refused = (await handlers[WRAPPER_JOB_HOST_METHODS.start]({
      id: WRAPPER_ID,
      target: 'remote'
    })) as { ok: boolean; error?: string }
    assert.equal(refused.ok, false)
    assert.match(refused.error ?? '', /[Rr]emote/)
    await assert.rejects(async () => handlers[WRAPPER_JOB_HOST_METHODS.status]('nope'), /runId/)

    const started = (await handlers[WRAPPER_JOB_HOST_METHODS.start]({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker'
    })) as { ok: true; status: { runId: string } }
    assert.equal(started.ok, true)
    const { runId } = started.status

    const done = (await handlers[WRAPPER_JOB_HOST_METHODS.wait]({
      runId,
      timeoutMs: 20_000
    })) as { state: string }
    assert.equal(done.state, 'completed')

    const listed = (await handlers[WRAPPER_JOB_HOST_METHODS.list]({ limit: 5 })) as Array<{
      runId: string
    }>
    assert.deepEqual(
      listed.map((r) => r.runId),
      [runId]
    )
    // A junk timeout is clamped rather than trusted.
    const negative = (await handlers[WRAPPER_JOB_HOST_METHODS.wait]({ runId, timeoutMs: -5 })) as {
      state: string
    }
    assert.equal(negative.state, 'completed')
  })
})

// ── finish notifications ──────────────────────────────────────────────────

test('onFinish fires once when a run ends, with the run and its final status', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)
    const finished: Array<{ state: string; runId: string; origin?: string; elapsed: number }> = []
    m.onFinish((run, status) =>
      finished.push({
        state: run.state,
        runId: run.runId,
        origin: run.originSessionId,
        elapsed: status.elapsedSeconds
      })
    )

    const started = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'runtime-42'
    })
    assert.equal(started.ok, true)
    const runId = started.ok ? started.status.runId : ''
    assert.deepEqual([...finished], [])

    await m.wait(runId, 20_000)
    assert.equal(finished.length, 1)
    assert.equal(finished[0].state, 'completed')
    assert.equal(finished[0].runId, runId)
    assert.equal(finished[0].origin, 'runtime-42')
    assert.equal(readWrapperRun(runId, sb.agentDir)?.originSessionId, 'runtime-42')
  })
})

test('onFinish reports failed and cancelled runs too, and stays quiet for rejected starts', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb, { killGraceMs: 300 })
    const states: string[] = []
    m.onFinish((run) => states.push(run.state))

    process.env.FAKE_NF_MODE = 'fail'
    await m.wait((await startJob(m, sb)).runId, 20_000)

    process.env.FAKE_NF_MODE = 'hang'
    const hung = await startJob(m, sb)
    await m.cancel(hung.runId)
    await m.wait(hung.runId, 10_000)

    await m.start({ id: WRAPPER_ID, overrides: { nope: 1 }, profile: 'docker' })
    assert.deepEqual(states, ['failed', 'cancelled'])
  })
})

test('a throwing finish listener never disturbs the run, and shutdown does not notify', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb, { killGraceMs: 300 })
    let calls = 0
    m.onFinish(() => {
      calls += 1
      throw new Error('listener bug')
    })
    const { runId } = await startJob(m, sb)
    assert.equal((await m.wait(runId, 20_000))?.state, 'completed')
    assert.equal(calls, 1)

    process.env.FAKE_NF_MODE = 'hang'
    await startJob(m, sb)
    m.shutdown()
    assert.equal(calls, 1)
  })
})

test('the host client stamps every start with the runtime session that owns the tools', async () => {
  const calls: Array<{ method: string; params: unknown }> = []
  const client = createHostJobClient(
    async (method, params) => {
      calls.push({ method, params })
      return { ok: false, error: 'x' }
    },
    { originSessionId: 'runtime-7' }
  )
  await client.start({ id: 'a', overrides: {}, profile: 'docker' })
  assert.deepEqual(calls[0].params, {
    id: 'a',
    overrides: {},
    profile: 'docker',
    originSessionId: 'runtime-7'
  })
})

test('host handlers pass the origin session through and ignore a non-string one', async () => {
  const seen: unknown[] = []
  const handlers = wrapperJobHostHandlers({
    start: async (input) => {
      seen.push(input)
      return { ok: false, error: 'stub' }
    }
  } as never)
  const start = handlers[WRAPPER_JOB_HOST_METHODS.start]
  await start({ id: 'a', overrides: {}, profile: 'docker', originSessionId: 'runtime-7' })
  await start({ id: 'a', overrides: {}, profile: 'docker', originSessionId: 7 })
  assert.deepEqual(seen, [
    { id: 'a', overrides: {}, profile: 'docker', originSessionId: 'runtime-7' },
    { id: 'a', overrides: {}, profile: 'docker' }
  ])
})

// ── continue when done ────────────────────────────────────────────────────

test('continue_when_done is stored on the run: default yes, and an explicit no is kept', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)
    const start = async (extra: Record<string, unknown>): Promise<string> => {
      const result = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'docker',
        ...extra
      })
      assert.equal(result.ok, true)
      const runId = result.ok ? result.status.runId : ''
      await m.wait(runId, 20_000)
      return runId
    }

    assert.equal(readWrapperRun(await start({}), sb.agentDir)?.continueWhenDone, undefined)
    assert.equal(
      readWrapperRun(await start({ continueWhenDone: false }), sb.agentDir)?.continueWhenDone,
      false
    )
  })
})

test('wrapper_run passes continue_when_done to the job client; anything but false means yes', async () => {
  const seen: unknown[] = []
  const client = {
    start: async (input: unknown) => {
      seen.push(input)
      return { ok: false as const, error: 'stub' }
    }
  }
  const tool = buildWrapperCompositionTools(client as never).find((t) => t.name === 'wrapper_run')!
  await executeTool(tool, 'c', { id: WRAPPER_ID, continue_when_done: false })
  await executeTool(tool, 'c', { id: WRAPPER_ID })
  await executeTool(tool, 'c', { id: WRAPPER_ID, continue_when_done: 'no' })
  assert.deepEqual(
    seen.map((s) => (s as { continueWhenDone?: boolean }).continueWhenDone),
    [false, undefined, undefined]
  )
})

test('wrapper_run forwards explicit local and remote targets without silently dropping local', async () => {
  const seen: unknown[] = []
  const client = {
    start: async (input: unknown) => {
      seen.push(input)
      return { ok: false as const, error: 'stub' }
    }
  }
  const tool = buildWrapperCompositionTools(client as never).find(
    (entry) => entry.name === 'wrapper_run'
  )!
  await executeTool(tool, 'local', { id: WRAPPER_ID, target: 'local' })
  await executeTool(tool, 'remote', { id: WRAPPER_ID, target: 'remote' })
  await executeTool(tool, 'auto', { id: WRAPPER_ID })
  assert.deepEqual(
    seen.map((input) => (input as { target?: string }).target),
    ['local', 'remote', undefined]
  )
})

test('the host client and handlers carry continueWhenDone across the process boundary', async () => {
  const calls: unknown[] = []
  const client = createHostJobClient(async (_m, params) => {
    calls.push(params)
    return { ok: false, error: 'x' }
  })
  await client.start({ id: 'a', overrides: {}, profile: 'docker', continueWhenDone: false })
  assert.equal((calls[0] as { continueWhenDone?: boolean }).continueWhenDone, false)

  const seen: unknown[] = []
  const handlers = wrapperJobHostHandlers({
    start: async (input: unknown) => {
      seen.push(input)
      return { ok: false, error: 'stub' }
    }
  } as never)
  const start = handlers[WRAPPER_JOB_HOST_METHODS.start]
  await start({ id: 'a', overrides: {}, profile: 'docker', continueWhenDone: false })
  await start({ id: 'a', overrides: {}, profile: 'docker', continueWhenDone: 'nope' })
  assert.deepEqual(
    seen.map((s) => (s as { continueWhenDone?: boolean }).continueWhenDone),
    [false, undefined]
  )
})

// ── results already handed to an agent ────────────────────────────────────

test('an outcome counts as reported once wait or status has handed it to an agent', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)

    const viaWait = (await startJob(m, sb)).runId
    assert.equal(m.hasBeenReported(viaWait), false)
    await m.wait(viaWait, 20_000)
    assert.equal(m.hasBeenReported(viaWait), true)

    const viaStatus = await startJob(m, sb)
    await waitFor(() => readWrapperRun(viaStatus.runId, sb.agentDir)?.state === 'completed')
    assert.equal(m.hasBeenReported(viaStatus.runId), false, 'finishing alone is not reporting')
    await m.status(viaStatus.runId)
    assert.equal(m.hasBeenReported(viaStatus.runId), true)
  })
})

test('looking at a run that is still going does not mark it reported', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MODE = 'hang'
    const m = manager(sb, { killGraceMs: 300 })
    const { runId } = await startJob(m, sb)

    await m.status(runId)
    await m.wait(runId, 200)
    assert.equal(m.hasBeenReported(runId), false)

    await m.cancel(runId)
    await m.wait(runId, 10_000)
    assert.equal(m.hasBeenReported(runId), true)
  })
})

test('wrapper_run tells the agent whether the conversation will be woken when the run ends', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    process.env.FAKE_NF_MS = '50'
    const m = manager(sb)
    const run = buildWrapperCompositionTools(m).find((t) => t.name === 'wrapper_run')!

    const woken = await executeTool(run, 'c', {
      id: WRAPPER_ID,
      params: { gff: FIXTURE_GFF, outdir: sb.outdir }
    })
    assert.match(text(woken), /wakes the main agent/i)
    assert.match(text(woken), /do not need to wait/i)

    const quiet = await executeTool(run, 'c', {
      id: WRAPPER_ID,
      params: { gff: FIXTURE_GFF, outdir: sb.outdir },
      continue_when_done: false
    })
    assert.match(text(quiet), /will NOT be woken/)
    for (const r of [woken, quiet]) await m.wait((r.details as { runId: string }).runId, 20_000)
  })
})

// ── per-run resources ─────────────────────────────────────────────────────

/** The stand-in nextflow, also recording its argv, all -c configs it got and its env. */
const RECORDING_NEXTFLOW = FAKE_NEXTFLOW.replace(
  'const args = process.argv.slice(2)\n',
  'const args = process.argv.slice(2)\n' +
    'const configs = []\n' +
    "for (let i = 0; i < args.length; i += 1) { if (args[i] === '-c' && args[i + 1]) configs.push({ name: path.basename(args[i + 1]), content: fs.readFileSync(args[i + 1], 'utf8') }) }\n" +
    "const resourceConfig = configs.find((c) => c.name === 'resources.config')?.content ?? null\n" +
    'fs.writeFileSync(process.env.FAKE_NF_RECORD, JSON.stringify({ args, configs, config: resourceConfig, noVersionCheck: process.env.NXF_DISABLE_CHECK_LATEST }))\n'
)

test('wrapper_run resources reach Nextflow as a run config and are kept on the run record', async () => {
  await withSandbox(async (sb) => {
    sb.useFake(RECORDING_NEXTFLOW)
    const recordPath = join(sb.root, 'nextflow-call.json')
    process.env.FAKE_NF_RECORD = recordPath
    try {
      const m = manager(sb)
      const handlers = wrapperJobHostHandlers(m)
      const client = createHostJobClient((method, params) => handlers[method](params))
      const run = Object.fromEntries(
        buildWrapperCompositionTools(client).map((tool) => [tool.name, tool])
      ).wrapper_run

      const result = await executeTool(run, 'call-1', {
        id: WRAPPER_ID,
        params: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'docker',
        resources: { cpus: 8, memory: '40G', time: '4h' }
      })
      assert.equal((result as { isError?: boolean }).isError, undefined, text(result))
      const runId = (result as { details: { runId: string } }).details.runId
      assert.equal((await m.wait(runId, 20_000))?.state, 'completed')

      const call = JSON.parse(readFileSync(recordPath, 'utf-8')) as {
        args: string[]
        config: string | null
        noVersionCheck?: string
      }
      assert.ok(call.args.includes('-c'))
      assert.match(call.config ?? '', /withName: '\.\*'/)
      assert.match(call.config ?? '', /cpus = 8/)
      assert.match(call.config ?? '', /memory = '40 GB'/)
      assert.match(call.config ?? '', /time = '4h'/)
      assert.equal(call.noVersionCheck, 'true')
      assert.deepEqual(readWrapperRun(runId, sb.agentDir)?.resources, {
        cpus: 8,
        memory: '40 GB',
        time: '4h'
      })
    } finally {
      delete process.env.FAKE_NF_RECORD
    }
  })
})

test('two Wrapper tool calls retain one workflow card and one arrival identity through completion', async () => {
  await withSandbox(async (sb) => {
    sb.useFake(FAKE_NEXTFLOW)
    const m = manager(sb)
    const handlers = wrapperJobHostHandlers(m)
    const client = createHostJobClient((method, params) => handlers[method](params), {
      originSessionId: 'runtime-rna'
    })
    const tool = buildWrapperCompositionTools(client).find((item) => item.name === 'wrapper_run')!
    const workflowId = 'rnaseq_20261023_a8f2'
    const submit = async (step: string, outdir: string): Promise<string> => {
      const result = await executeTool(tool, step, {
        id: WRAPPER_ID,
        params: { gff: FIXTURE_GFF, outdir },
        profile: 'docker',
        workflow: { id: workflowId, name: 'RNA-seq', step, totalSteps: 2 }
      })
      assert.equal((result as { isError?: boolean }).isError, undefined, text(result))
      return (result as { details: { runId: string } }).details.runId
    }

    const firstId = await submit('QC', join(sb.root, 'qc'))
    const display = (): ReturnType<typeof groupBackgroundJobs> => {
      const current = selectBackgroundJobs([], listWrapperRuns(sb.agentDir))
      return groupBackgroundJobs([...current.active, ...current.recent])
    }
    const known = new Set(display().map((item) => item.key))
    const secondId = await submit('Alignment', join(sb.root, 'alignment'))
    assert.notEqual(firstId, secondId)
    assert.deepEqual(newlyObservedJobs(display(), known), [])
    assert.deepEqual(
      [firstId, secondId].map((id) => readWrapperRun(id, sb.agentDir)?.workflow?.id),
      [workflowId, workflowId]
    )

    await Promise.all([m.wait(firstId, 20_000), m.wait(secondId, 20_000)])
    const restored = display()
    assert.equal(restored.length, 1)
    assert.equal(restored[0].kind, 'workflow')
    assert.equal(workflowPhase(restored[0]), 'completed')
  })
})

test('a run without resources passes no extra config, and invalid resources start nothing', async () => {
  await withSandbox(async (sb) => {
    sb.useFake(RECORDING_NEXTFLOW)
    const recordPath = join(sb.root, 'nextflow-call.json')
    process.env.FAKE_NF_RECORD = recordPath
    try {
      const m = manager(sb)
      const { runId } = await startJob(m, sb)
      assert.equal((await m.wait(runId, 20_000))?.state, 'completed')
      const call = JSON.parse(readFileSync(recordPath, 'utf-8')) as {
        args: string[]
        configs: Array<{ name: string; content: string }>
        config: string | null
      }
      assert.equal(call.config, null)
      assert.equal(
        call.configs.some(
          (c) => c.name === 'resources.config' || /withName: '\.\*'/.test(c.content)
        ),
        false
      )
      assert.equal(readWrapperRun(runId, sb.agentDir)?.resources, undefined)

      const before = listWrapperRuns(sb.agentDir).length
      const refused = await m.start({
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'docker',
        resources: { memory: '40' }
      })
      assert.equal(refused.ok, false)
      assert.match(refused.ok ? '' : refused.error, /memory/)
      assert.equal(listWrapperRuns(sb.agentDir).length, before)
    } finally {
      delete process.env.FAKE_NF_RECORD
    }
  })
})

test('a local Nextflow too old for the wrappers is refused before anything starts', async () => {
  await withSandbox(async (sb) => {
    sb.useFake("#!/bin/sh\necho '      version 22.10.6 build 5843'\n")
    const m = manager(sb)
    const result = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker'
    })
    assert.equal(result.ok, false)
    assert.match(result.ok ? '' : result.error, /22\.10\.6/)
    assert.match(result.ok ? '' : result.error, /25\.04\.0/)
    assert.equal(listWrapperRuns(sb.agentDir).length, 0)
  })
})

test('scoped job list filters ownership before limiting newer peer records', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()
    const m = manager(sb)
    const started = await m.start({
      id: WRAPPER_ID,
      overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
      profile: 'docker',
      originSessionId: 'owned-runtime'
    })
    assert.equal(started.ok, true)
    await m.wait(started.status.runId, 10000)
    const owner = readWrapperRun(started.status.runId, sb.agentDir)!
    for (let i = 0; i < 12; i++)
      writeWrapperRun(
        {
          ...owner,
          runId: `wrun_peer_${i}`,
          originSessionId: 'peer-runtime',
          createdAt: `2030-01-01T00:00:${String(i).padStart(2, '0')}.000Z`
        },
        sb.agentDir
      )
    const listed = await m.list(
      1,
      (runId) => readWrapperRun(runId, sb.agentDir)?.originSessionId === 'owned-runtime'
    )
    assert.deepEqual(
      listed.map((run) => run.runId),
      [owner.runId]
    )
    m.shutdown()
  })
})

test('per-delegation failed wrapper_run retry guard blocks automatic retry of a failed wrapper id while allowing other wrappers', async () => {
  const startedIds: string[] = []
  const statuses = new Map<string, WrapperJobStatus>()
  let seq = 0
  const fakeJobs = {
    async start(input: { id: string; overrides: Record<string, unknown> }) {
      startedIds.push(input.id)
      const runId = `wrun_guard_${++seq}`
      const status: WrapperJobStatus = {
        runId,
        wrapperId: input.id,
        state: 'running',
        profile: 'docker',
        outDir: '/tmp/out',
        elapsedSeconds: 1,
        progress: { started: 1, total: 1 },
        logTail: ''
      }
      statuses.set(runId, status)
      return { ok: true as const, status }
    },
    async status(runId: string) {
      return statuses.get(runId)
    },
    async wait(runId: string) {
      return statuses.get(runId)
    },
    async list() {
      return []
    },
    async cancel(runId: string) {
      const st = statuses.get(runId)!
      return { ok: true as const, status: { ...st, state: 'cancelled' as const } }
    }
  }

  const tools = Object.fromEntries(
    buildWrapperCompositionTools(fakeJobs as never).map((tool) => [tool.name, tool])
  )

  // 1. Start wrapper A, observe failure via wrapper_wait -> automatic retry of wrapper A is blocked
  const startA = await executeTool(tools.wrapper_run, 'run-a-1', { id: 'nf-core/modules/fastqc' })
  assert.equal(startA.isError, undefined)
  const runIdA = (startA.details as { runId: string }).runId
  statuses.set(runIdA, { ...statuses.get(runIdA)!, state: 'failed', exitCode: 1, logTail: 'boom' })

  const waitA = await executeTool(tools.wrapper_wait, 'wait-a', { run_id: runIdA })
  assert.equal(waitA.isError, undefined)
  assert.match(text(waitA), /failed/)

  const retryA = await executeTool(tools.wrapper_run, 'run-a-2', { id: 'nf-core/modules/fastqc' })
  assert.equal(retryA.isError, true)
  assert.match(text(retryA), /already failed in this delegation[\s\S]*failed\/blocked/i)
  assert.deepEqual(startedIds, ['nf-core/modules/fastqc'])

  // 2. A DIFFERENT wrapper ID in the same delegation is still allowed; observing failure via wrapper_status also guards it
  const startB = await executeTool(tools.wrapper_run, 'run-b-1', { id: 'nf-core/modules/multiqc' })
  assert.equal(startB.isError, undefined)
  const runIdB = (startB.details as { runId: string }).runId
  statuses.set(runIdB, { ...statuses.get(runIdB)!, state: 'failed', exitCode: 1, logTail: 'err' })

  await executeTool(tools.wrapper_status, 'status-b', { run_id: runIdB })
  const retryB = await executeTool(tools.wrapper_run, 'run-b-2', { id: 'nf-core/modules/multiqc' })
  assert.equal(retryB.isError, true)
  assert.match(text(retryB), new RegExp(runIdB))

  // 3. Direct retry of another failed wrapper is STILL blocked even if wrapper_status/wait was skipped
  const startC = await executeTool(tools.wrapper_run, 'run-c-1', { id: 'nf-core/modules/salmon' })
  assert.equal(startC.isError, undefined)
  const runIdC = (startC.details as { runId: string }).runId
  statuses.set(runIdC, { ...statuses.get(runIdC)!, state: 'failed', exitCode: 1, logTail: 'err' })
  const directRetryC = await executeTool(tools.wrapper_run, 'run-c-2', {
    id: 'nf-core/modules/salmon'
  })
  assert.equal(directRetryC.isError, true)
  assert.match(text(directRetryC), /already failed in this delegation/)

  // 4. A fresh delegation toolset starts with a clean state and may run wrapper A again,
  // even after inspecting a prior delegation's failed run via wrapper_status or wrapper_wait.
  const freshTools = Object.fromEntries(
    buildWrapperCompositionTools(fakeJobs as never).map((tool) => [tool.name, tool])
  )
  const priorStatus = await executeTool(freshTools.wrapper_status, 'fresh-status-a', {
    run_id: runIdA
  })
  assert.equal(priorStatus.isError, undefined)
  assert.match(text(priorStatus), /failed/)
  const priorWait = await executeTool(freshTools.wrapper_wait, 'fresh-wait-a', {
    run_id: runIdA
  })
  assert.equal(priorWait.isError, undefined)
  assert.match(text(priorWait), /failed/)

  const freshA = await executeTool(freshTools.wrapper_run, 'fresh-a', {
    id: 'nf-core/modules/fastqc'
  })
  assert.equal(freshA.isError, undefined)
})

test('wrapper delegation guard allows switching profile after container/environment failures but still blocks same-profile or non-environment retries', async () => {
  let seq = 0
  const started: Array<{ id: string; profile?: string }> = []
  const statuses = new Map<string, WrapperJobStatus>()
  const fakeJobs = {
    async start(input: { id: string; profile?: string }) {
      seq += 1
      started.push({ id: input.id, profile: input.profile })
      const runId = `wrun_env_${seq}`
      const effectiveProfile = input.profile ?? 'singularity'
      const status: WrapperJobStatus = {
        runId,
        wrapperId: input.id,
        state: 'running',
        profile: effectiveProfile,
        outDir: `/tmp/${runId}`,
        elapsedSeconds: 1,
        progress: { started: 0, total: 1 },
        logTail: ''
      }
      statuses.set(runId, status)
      return { ok: true as const, status }
    },
    async status(runId: string) {
      return statuses.get(runId)
    },
    async wait(runId: string) {
      return statuses.get(runId)
    },
    async list() {
      return [...statuses.values()].map((s) => ({
        runId: s.runId,
        wrapperId: s.wrapperId,
        state: s.state,
        elapsedSeconds: s.elapsedSeconds
      }))
    },
    async cancel(runId: string) {
      const st = statuses.get(runId)!
      return { ok: true as const, status: { ...st, state: 'cancelled' as const } }
    }
  }

  const tools = Object.fromEntries(
    buildWrapperCompositionTools(fakeJobs as never).map((tool) => [tool.name, tool])
  )

  // 1. Default singularity profile fails preflight -> retrying default or singularity is blocked,
  //    but switching to docker is allowed.
  const run1 = await executeTool(tools.wrapper_run, 'env-1', { id: 'nf-core/modules/trinity' })
  assert.equal(run1.isError, undefined)
  const runId1 = (run1.details as { runId: string }).runId
  statuses.set(runId1, {
    ...statuses.get(runId1)!,
    state: 'failed',
    exitCode: -1,
    logTail:
      'The cluster check failed on GPU: singularity / apptainer 在主机上不可用，无法直接运行所选 singularity profile。'
  })
  await executeTool(tools.wrapper_wait, 'env-wait-1', { run_id: runId1 })

  const retryDefault = await executeTool(tools.wrapper_run, 'env-2', {
    id: 'nf-core/modules/trinity'
  })
  assert.equal(retryDefault.isError, true)
  assert.match(text(retryDefault), /already failed in this delegation/)

  const retrySame = await executeTool(tools.wrapper_run, 'env-3', {
    id: 'nf-core/modules/trinity',
    profile: 'singularity'
  })
  assert.equal(retrySame.isError, true)
  assert.match(text(retrySame), /already failed in this delegation/)

  const switchDocker = await executeTool(tools.wrapper_run, 'env-4', {
    id: 'nf-core/modules/trinity',
    profile: 'docker'
  })
  assert.equal(switchDocker.isError, undefined)
  const runId2 = (switchDocker.details as { runId: string }).runId

  // 2. Docker pull times out (exit 125) -> retrying docker is blocked, switching to conda is allowed.
  statuses.set(runId2, {
    ...statuses.get(runId2)!,
    state: 'failed',
    exitCode: 1,
    logTail:
      'Command exit status:\n  125\nCommand error:\n  Unable to find image \'biocontainers/trinity:2.8.5\' locally\n  docker: Error response from daemon: Get "https://registry-1.docker.io/v2/": context deadline exceeded'
  })
  await executeTool(tools.wrapper_wait, 'env-wait-2', { run_id: runId2 })

  const retryDocker = await executeTool(tools.wrapper_run, 'env-5', {
    id: 'nf-core/modules/trinity',
    profile: 'docker'
  })
  assert.equal(retryDocker.isError, true)
  assert.match(text(retryDocker), new RegExp(runId2))

  const switchConda = await executeTool(tools.wrapper_run, 'env-6', {
    id: 'nf-core/modules/trinity',
    profile: 'conda'
  })
  assert.equal(switchConda.isError, undefined)
  const runId3 = (switchConda.details as { runId: string }).runId

  // 2b. Environment profile switches did NOT consume the 2 parameter-fix retries:
  //     if conda now fails with a tool CLI error, fixing params is still allowed!
  statuses.set(runId3, {
    ...statuses.get(runId3)!,
    state: 'failed',
    exitCode: 1,
    logTail: 'ERROR ~ Invalid --max_memory option'
  })
  await executeTool(tools.wrapper_wait, 'env-wait-3', { run_id: runId3 })

  const trinityParamFix = await executeTool(tools.wrapper_run, 'env-7', {
    id: 'nf-core/modules/trinity',
    profile: 'conda',
    params: { args: '--max_memory 8G' }
  })
  assert.equal(trinityParamFix.isError, undefined)

  // 3. Non-environment tool failure: identical params (even on a different profile) are blocked,
  //    but changing params/args allows up to 2 retries (3 total attempts), then blocks the 4th.
  const nonEnvStart = await executeTool(tools.wrapper_run, 'nonenv-1', {
    id: 'nf-core/modules/diann',
    profile: 'docker',
    params: { args: '--qvalue 0.01' }
  })
  assert.equal(nonEnvStart.isError, undefined)
  const nonEnvRunId1 = (nonEnvStart.details as { runId: string }).runId
  statuses.set(nonEnvRunId1, {
    ...statuses.get(nonEnvRunId1)!,
    state: 'failed',
    exitCode: 1,
    logTail: 'ERROR ~ Missing --fasta-search flag'
  })
  await executeTool(tools.wrapper_wait, 'nonenv-wait-1', { run_id: nonEnvRunId1 })

  // Switching profile alone with identical params is blocked.
  const nonEnvSameParams = await executeTool(tools.wrapper_run, 'nonenv-2', {
    id: 'nf-core/modules/diann',
    profile: 'conda',
    params: { args: '--qvalue 0.01' }
  })
  assert.equal(nonEnvSameParams.isError, true)
  assert.match(text(nonEnvSameParams), /already failed in this delegation[\s\S]*same parameters/i)

  // Retry 1 with corrected params is allowed.
  const nonEnvRetry1 = await executeTool(tools.wrapper_run, 'nonenv-3', {
    id: 'nf-core/modules/diann',
    profile: 'docker',
    params: { args: '--fasta-search --qvalue 0.01' }
  })
  assert.equal(nonEnvRetry1.isError, undefined)
  const nonEnvRunId2 = (nonEnvRetry1.details as { runId: string }).runId
  statuses.set(nonEnvRunId2, {
    ...statuses.get(nonEnvRunId2)!,
    state: 'failed',
    exitCode: 1,
    logTail: 'ERROR ~ Missing --cut flag'
  })
  await executeTool(tools.wrapper_wait, 'nonenv-wait-2', { run_id: nonEnvRunId2 })

  // Retry 2 with another parameter fix is allowed (3rd total attempt).
  const nonEnvRetry2 = await executeTool(tools.wrapper_run, 'nonenv-4', {
    id: 'nf-core/modules/diann',
    profile: 'docker',
    params: { args: '--fasta-search --cut K*,R* --qvalue 0.01' }
  })
  assert.equal(nonEnvRetry2.isError, undefined)
  const nonEnvRunId3 = (nonEnvRetry2.details as { runId: string }).runId
  statuses.set(nonEnvRunId3, {
    ...statuses.get(nonEnvRunId3)!,
    state: 'failed',
    exitCode: 1,
    logTail: 'ERROR ~ Still failing after 3 attempts'
  })
  await executeTool(tools.wrapper_wait, 'nonenv-wait-3', { run_id: nonEnvRunId3 })

  // Attempt 4 is blocked even with new params (retry limit reached).
  const nonEnvRetry3Blocked = await executeTool(tools.wrapper_run, 'nonenv-5', {
    id: 'nf-core/modules/diann',
    profile: 'docker',
    params: { args: '--fasta-search --cut K*,R* --predictor --qvalue 0.01' }
  })
  assert.equal(nonEnvRetry3Blocked.isError, true)
  assert.match(text(nonEnvRetry3Blocked), /already failed in this delegation[\s\S]*3 attempts/i)

  // 4. Multi-run tracking: if an earlier run fails while a newer run is still running,
  //    retrying the earlier run's params is still caught and blocked; whitespace around profile is trimmed.
  const multi1 = await executeTool(tools.wrapper_run, 'multi-1', {
    id: 'nf-core/modules/comet',
    profile: 'docker',
    params: { args: '--scan 1' }
  })
  assert.equal(multi1.isError, undefined)
  const multiRunId1 = (multi1.details as { runId: string }).runId
  const multi2 = await executeTool(tools.wrapper_run, 'multi-2', {
    id: 'nf-core/modules/comet',
    profile: 'docker',
    params: { args: '--scan 2' }
  })
  assert.equal(multi2.isError, undefined)
  statuses.set(multiRunId1, {
    ...statuses.get(multiRunId1)!,
    state: 'failed',
    exitCode: 1,
    logTail: 'ERROR ~ Invalid --scan 1'
  })
  const multiDup = await executeTool(tools.wrapper_run, 'multi-3', {
    id: 'nf-core/modules/comet',
    profile: ' docker ',
    params: { args: '--scan 1' }
  })
  assert.equal(multiDup.isError, true)
  assert.match(text(multiDup), new RegExp(multiRunId1))

  assert.deepEqual(started, [
    { id: 'nf-core/modules/trinity', profile: undefined },
    { id: 'nf-core/modules/trinity', profile: 'docker' },
    { id: 'nf-core/modules/trinity', profile: 'conda' },
    { id: 'nf-core/modules/trinity', profile: 'conda' },
    { id: 'nf-core/modules/diann', profile: 'docker' },
    { id: 'nf-core/modules/diann', profile: 'docker' },
    { id: 'nf-core/modules/diann', profile: 'docker' },
    { id: 'nf-core/modules/comet', profile: 'docker' },
    { id: 'nf-core/modules/comet', profile: 'docker' }
  ])
})

test('start() captures runtime provenance before final assertJobControlActive and never launches a dangling job on abort', async () => {
  await withSandbox(async (sb) => {
    sb.useFake()

    // 1. Abort while captureRuntimeProvenance is in flight -> rejects promptly without recording or launching.
    let notifyCaptureStarted!: () => void
    const captureStarted = new Promise<void>((resolve) => {
      notifyCaptureStarted = resolve
    })
    const m1 = manager(sb, {
      captureRuntimeProvenance: () => {
        notifyCaptureStarted()
        return new Promise(() => undefined)
      }
    })
    const abortController = new AbortController()
    const startPromise = m1.start(
      {
        id: WRAPPER_ID,
        overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
        profile: 'docker'
      },
      { signal: abortController.signal }
    )
    await captureStarted
    abortController.abort(new Error('aborted during provenance capture'))
    await assert.rejects(startPromise, /aborted during provenance capture/)
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])
    assert.equal(existsSync(sb.pidFile), false)

    // 2. Stale control (assertCurrent throws) after captureRuntimeProvenance completes -> never launches.
    let stale = false
    const m2 = manager(sb, {
      captureRuntimeProvenance: async () => {
        stale = true
        return {
          capturedAt: '2026-01-01T00:00:00.000Z',
          host: { platform: process.platform, arch: process.arch, release: 'test' },
          nextflow: { source: 'host', version: '25.04.0', resolvedCommand: FAKE_NEXTFLOW },
          containerRuntime: { engine: 'docker', images: [] }
        }
      }
    })
    await assert.rejects(
      m2.start(
        {
          id: WRAPPER_ID,
          overrides: { gff: FIXTURE_GFF, outdir: sb.outdir },
          profile: 'docker'
        },
        {
          assertCurrent: () => {
            if (stale) throw new Error('controller generation became stale')
          }
        }
      ),
      /controller generation became stale/
    )
    assert.deepEqual(listWrapperRuns(sb.agentDir), [])
    assert.equal(existsSync(sb.pidFile), false)
  })
})
