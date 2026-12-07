import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_HARD_TARGETS_PER_RUN, WriteLeaseStore } from '../src/main/agent/agents/write-leases'
import {
  activeWrapperOverlapBlockReason,
  inspectOrphanBackgroundRunsOnStop,
  inspectOrphanWrapperOnStop,
  type ActiveWrapperRunInfo
} from '../src/main/agent/engine/phi-extension/lib/active-wrapper-guard'
import {
  createSpecialistExecutionGuardExtension,
  createSpecialistExtensions,
  type PhiExtensionConfig,
  type PhiExtensionHost
} from '../src/main/agent/engine/phi-extension'

type AnyHandler = (
  event: Record<string, unknown>,
  ctx: Record<string, unknown>
) => Promise<unknown> | unknown

function mountSpecialistGuard(
  writeLeases: WriteLeaseStore,
  agentRunId: string
): {
  emit(name: string, event: Record<string, unknown>): Promise<unknown[]>
} {
  const handlers = new Map<string, AnyHandler[]>()
  const piMock = {
    on(name: string, handler: AnyHandler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
    },
    getActiveTools: () => ['read', 'write', 'edit', 'bash', 'eval', 'grep', 'glob']
  }
  createSpecialistExecutionGuardExtension({ writeLeases, agentRunId })(piMock as never)
  const ctx = { agent: { kind: 'sub' as const }, sessionManager: {} }
  return {
    async emit(name, event) {
      const results: unknown[] = []
      for (const handler of handlers.get(name) ?? []) {
        const res = await handler({ type: name, ...event }, ctx)
        if (res !== undefined) results.push(res)
      }
      return results
    }
  }
}

test('Hard Lease persistently blocks Main mutations across repeated attempts until releaseRun', () => {
  const store = new WriteLeaseStore()
  const lease = store.registerRun({
    runId: 'run_1',
    agentName: 'General',
    displayName: 'Psi',
    task: 'Download FASTQ files for cohort A',
    explicitWritePaths: ['data/raw_fastq']
  })
  assert.ok(lease.hardTargets.has('data/raw_fastq'))
  assert.equal(lease.steerEpoch, 0)

  const ack = new Map<string, number>()

  // 1st, 2nd, 3rd mutations are ALL blocked (never one-shot bypassed)
  for (const [toolName, args] of [
    ['write', { path: 'data/raw_fastq/s1.fq.gz', content: 'x' }],
    ['edit', { path: 'data/raw_fastq/manifest.tsv', oldText: 'a', newText: 'b' }],
    ['download_file', { url: 'https://example.org/a.fq.gz', outputPath: 'data/raw_fastq/a.fq.gz' }],
    ['bash', { command: 'curl -sL https://example.org/a.fq.gz > data/raw_fastq/b.fq.gz' }],
    ['eval', { lang: 'py', code: "open('data/raw_fastq/c.txt', 'w').write('hi')" }]
  ] as const) {
    const hit = store.findMainOverlapConflict({ toolName, args, acknowledgedSoftEpochs: ack })
    assert.equal(hit?.runId, 'run_1', `expected ${toolName} to hit Hard Lease`)
    assert.equal(hit?.tier, 'hard')
    assert.equal(hit?.target, 'data/raw_fastq')
    assert.match(hit?.reason ?? '', /agent_stop\(id="run_1"\)/)
  }

  // Even bumping steerEpoch and acknowledging it NEVER bypasses a Hard Lease
  const bumped = store.bumpSteerEpoch('run_1')
  assert.equal(bumped, 1)
  ack.set('run_1', bumped)
  const stillHardBlocked = store.findMainOverlapConflict({
    toolName: 'write',
    args: { path: 'data/raw_fastq/s2.fq.gz', content: 'y' },
    acknowledgedSoftEpochs: ack
  })
  assert.equal(stillHardBlocked?.tier, 'hard')
  assert.equal(stillHardBlocked?.runId, 'run_1')

  // Wrapper --outdir / --output-dir flags automatically become Hard Leases
  const wrapperLease = store.registerRun({
    runId: 'run_wrap',
    agentName: 'Wrapper',
    task: 'Run nf-core/modules/fastqc --output-dir results/fastqc_qc'
  })
  assert.ok(wrapperLease.hardTargets.has('results/fastqc_qc'))
  assert.ok(!wrapperLease.softTargets.has('results/fastqc_qc'))
  assert.equal(
    store.findMainOverlapConflict({
      toolName: 'write',
      args: { path: 'results/fastqc_qc/summary.tsv', content: 'x' },
      acknowledgedSoftEpochs: new Map([['run_wrap', 1]])
    })?.tier,
    'hard'
  )

  // Read-only calls always pass even on Hard Lease paths
  for (const [toolName, args] of [
    ['read', { path: 'data/raw_fastq/manifest.tsv' }],
    ['glob', { pattern: 'data/raw_fastq/*.fq.gz' }],
    ['grep', { pattern: 'SRR', path: 'data/raw_fastq' }],
    ['find', { path: 'data/raw_fastq' }],
    ['bash', { command: 'ls -la data/raw_fastq && stat data/raw_fastq/manifest.tsv' }],
    ['eval', { lang: 'py', code: "import os\nprint(os.listdir('data/raw_fastq'))" }]
  ] as const) {
    assert.equal(
      store.findMainOverlapConflict({ toolName, args, acknowledgedSoftEpochs: ack }),
      undefined,
      `read-only ${toolName} must not be blocked`
    )
  }

  // Once released, Main can immediately write (zero historical lock)
  store.releaseRun('run_1')
  assert.equal(store.get('run_1'), undefined)
  assert.equal(
    store.findMainOverlapConflict({
      toolName: 'write',
      args: { path: 'data/raw_fastq/s1.fq.gz', content: 'ok' }
    }),
    undefined
  )
})

test('Soft Lease blocks Main on blind retries and unblocks cleanly only after bumpSteerEpoch coordination', () => {
  const store = new WriteLeaseStore()
  const lease = store.registerRun({
    runId: 'run_soft',
    agentName: 'General',
    displayName: 'Gamma',
    task: 'Download cohort files into data/cohort_fastq and save logs to results/download_logs/run.log'
  })
  assert.equal(lease.hardTargets.size, 0)
  assert.ok(lease.softTargets.has('data/cohort_fastq'))
  assert.ok(lease.softTargets.has('results/download_logs'))

  const ack = new Map<string, number>()

  // 1st attempt blocks with tier 'soft' and steerEpoch 0
  const hit1 = store.findMainOverlapConflict({
    toolName: 'write',
    args: { path: 'data/cohort_fastq/extra.tsv', content: '1' },
    acknowledgedSoftEpochs: ack
  })
  assert.equal(hit1?.runId, 'run_soft')
  assert.equal(hit1?.tier, 'soft')
  assert.equal(hit1?.steerEpoch, 0)

  // Blind retry without agent_steer (even if caller records epoch 0) STILL blocks
  ack.set('run_soft', 0)
  const hit2 = store.findMainOverlapConflict({
    toolName: 'write',
    args: { path: 'data/cohort_fastq/extra.tsv', content: '1' },
    acknowledgedSoftEpochs: ack
  })
  assert.equal(hit2?.runId, 'run_soft')
  assert.equal(hit2?.tier, 'soft')

  // Main coordinates via agent_steer -> bumpSteerEpoch increments to 1, harness records ack[run_soft] = 1
  const epoch1 = store.bumpSteerEpoch('run_soft')
  assert.equal(epoch1, 1)
  ack.set('run_soft', epoch1)
  assert.equal(
    store.findMainOverlapConflict({
      toolName: 'write',
      args: { path: 'data/cohort_fastq/extra.tsv', content: '1' },
      acknowledgedSoftEpochs: ack
    }),
    undefined
  )

  // Another steer bump without fresh acknowledgement re-arms the check
  const epoch2 = store.bumpSteerEpoch('run_soft')
  assert.equal(epoch2, 2)
  assert.equal(
    store.findMainOverlapConflict({
      toolName: 'write',
      args: { path: 'data/cohort_fastq/extra.tsv', content: '1' },
      acknowledgedSoftEpochs: ack
    })?.tier,
    'soft'
  )
})

test('findDispatchConflict blocks overlapping Wrapper and General runs while allowing independent parallel runs', () => {
  const store = new WriteLeaseStore()
  store.registerRun({
    runId: 'run_w1',
    agentName: 'Wrapper',
    task: 'Run nf-core/modules/fastqc on data/reads.fq.gz --outdir results/fastqc_a'
  })
  store.registerRun({
    runId: 'run_g1',
    agentName: 'General',
    displayName: 'Alpha',
    task: 'Download cohort A samples into data/cohort_a',
    explicitWritePaths: ['data/cohort_a']
  })

  // Duplicate Wrapper by canonicalized package ID (module-nf-core-fastqc === nf-core/modules/fastqc)
  const dupWrapId = store.findDispatchConflict({
    agentName: 'Wrapper',
    task: 'Run module-nf-core-fastqc --outdir results/fastqc_other'
  })
  assert.equal(dupWrapId?.runId, 'run_w1')
  assert.match(dupWrapId?.reason ?? '', /agent_status\(id="run_w1"\)/)

  // Duplicate Wrapper by overlapping outdir
  const dupWrapOut = store.findDispatchConflict({
    agentName: 'Wrapper',
    task: 'Run nf-core/modules/multiqc --outdir results/fastqc_a/sub'
  })
  assert.equal(dupWrapOut?.runId, 'run_w1')

  // Independent Wrapper on different module + different outdir is allowed
  assert.equal(
    store.findDispatchConflict({
      agentName: 'Wrapper',
      task: 'Run nf-core/modules/samtools/flagstat --outdir results/flagstat_a'
    }),
    undefined
  )

  // Overlapping General via explicitWritePaths (child directory) is blocked
  const dupGenPath = store.findDispatchConflict({
    agentName: 'General',
    task: 'Repair truncated reads for sample 1',
    explicitWritePaths: ['data/cohort_a/srr001']
  })
  assert.equal(dupGenPath?.runId, 'run_g1')
  assert.equal(dupGenPath?.displayName, 'Alpha')

  // Overlapping General via identical task text is blocked
  const dupGenTask = store.findDispatchConflict({
    agentName: 'General',
    task: '  Download cohort A samples into data/cohort_a  '
  })
  assert.equal(dupGenTask?.runId, 'run_g1')

  // Independent General on a different directory is ALLOWED
  assert.equal(
    store.findDispatchConflict({
      agentName: 'General',
      task: 'Download cohort B samples into data/cohort_b',
      explicitWritePaths: ['data/cohort_b']
    }),
    undefined
  )

  // General reading data/cohort_a and writing to results/cohort_a_report is ALLOWED
  assert.equal(
    store.findDispatchConflict({
      agentName: 'General',
      task: 'Read metadata from data/cohort_a/meta.tsv and write summary to results/cohort_a_report',
      explicitWritePaths: ['results/cohort_a_report']
    }),
    undefined
  )
})

test('bidirectional sibling guard blocks Hard Lease collisions, warns once on Soft Lease, and preserves read-only + sequential handoff', async () => {
  const store = new WriteLeaseStore()
  store.registerRun({
    runId: 'run_a',
    agentName: 'General',
    displayName: 'Alpha',
    task: 'Write sample A outputs into data/sample_a',
    explicitWritePaths: ['data/sample_a']
  })
  store.registerRun({
    runId: 'run_b',
    agentName: 'General',
    displayName: 'Beta',
    task: 'Prepare cohort B outputs into data/sample_b'
  })

  const guardA = mountSpecialistGuard(store, 'run_a')
  const guardB = mountSpecialistGuard(store, 'run_b')

  // Subagent B attempting to mutate Subagent A's Hard Lease is BLOCKED
  const [hardBlock] = (await guardB.emit('tool_call', {
    toolCallId: 'b-write-a',
    toolName: 'write',
    input: { path: 'data/sample_a/conflict.txt', content: 'oops' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(hardBlock?.block, true)
  assert.match(hardBlock?.reason ?? '', /run_a/)
  assert.match(hardBlock?.reason ?? '', /status: "blocked"/)

  // Read-only calls by Subagent B on Subagent A's Hard Lease ALWAYS pass
  assert.equal(
    (
      await guardB.emit('tool_call', {
        toolCallId: 'b-read-a',
        toolName: 'read',
        input: { path: 'data/sample_a/status.json' }
      })
    ).length,
    0
  )
  assert.equal(
    (
      await guardB.emit('tool_call', {
        toolCallId: 'b-ls-a',
        toolName: 'bash',
        input: { command: 'ls -la data/sample_a' }
      })
    ).length,
    0
  )

  // Subagent A tool_call alone does NOT acquire a phantom Hard Lease (downstream approval may deny)
  assert.equal(
    (
      await guardA.emit('tool_call', {
        toolCallId: 'a-own',
        toolName: 'write',
        input: { path: 'results/shared_stage/alpha_out.tsv', content: 'ok' }
      })
    ).length,
    0
  )
  assert.equal(store.get('run_a')?.hardTargets.has('results/shared_stage/alpha_out.tsv'), false)

  // Once approved and execution starts, Subagent A dynamically claims the observed file path
  await guardA.emit('tool_execution_start', {
    toolCallId: 'a-own',
    toolName: 'write',
    args: { path: 'results/shared_stage/alpha_out.tsv', content: 'ok' }
  })
  assert.ok(store.get('run_a')?.hardTargets.has('results/shared_stage/alpha_out.tsv'))

  // Subagent B is now immediately blocked from mutating Subagent A's dynamically observed file
  const [observedBlock] = (await guardB.emit('tool_call', {
    toolCallId: 'b-hit-observed',
    toolName: 'edit',
    input: { path: 'results/shared_stage/alpha_out.tsv', oldText: 'ok', newText: 'bad' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(observedBlock?.block, true)
  assert.match(observedBlock?.reason ?? '', /alpha_out\.tsv/)

  // Subagent A writing into Subagent B's Soft Lease is NOT blocked, emits additionalContext ONCE
  assert.equal(
    (
      await guardA.emit('tool_call', {
        toolCallId: 'a-soft-1',
        toolName: 'write',
        input: { path: 'data/sample_b/helper.txt', content: '1' }
      })
    ).length,
    0
  )
  const [softRes1] = (await guardA.emit('tool_result', {
    toolCallId: 'a-soft-1',
    toolName: 'write',
    input: { path: 'data/sample_b/helper.txt', content: '1' },
    content: [{ type: 'text', text: 'wrote file' }],
    isError: false
  })) as Array<{ additionalContext?: string }>
  assert.match(softRes1?.additionalContext ?? '', /Heads up[\s\S]*run_b[\s\S]*data\/sample_b/)

  // 2nd Soft Lease write to same sibling does NOT repeat the warning
  await guardA.emit('tool_call', {
    toolCallId: 'a-soft-2',
    toolName: 'write',
    input: { path: 'data/sample_b/helper2.txt', content: '2' }
  })
  const softRes2 = await guardA.emit('tool_result', {
    toolCallId: 'a-soft-2',
    toolName: 'write',
    input: { path: 'data/sample_b/helper2.txt', content: '2' },
    content: [{ type: 'text', text: 'wrote file' }],
    isError: false
  })
  assert.equal(softRes2.length, 0)

  // Historical sequential handoff: once run_a releases, run_b can immediately write to data/sample_a
  store.releaseRun('run_a')
  assert.equal(
    (
      await guardB.emit('tool_call', {
        toolCallId: 'b-after-release',
        toolName: 'write',
        input: { path: 'data/sample_a/next_stage.txt', content: 'handoff ok' }
      })
    ).length,
    0
  )
})

test('createSpecialistExtensions defaults agentRunId from PhiExtensionConfig when writeLeases is provided', async () => {
  const store = new WriteLeaseStore()
  store.registerRun({
    runId: 'run_owner',
    agentName: 'General',
    task: 'Own results/qc',
    explicitWritePaths: ['results/qc']
  })
  store.registerRun({
    runId: 'run_child',
    agentName: 'General',
    task: 'Other work'
  })

  const handlers = new Map<string, AnyHandler[]>()
  const piMock = {
    on(name: string, handler: AnyHandler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
    },
    getActiveTools: () => ['write']
  }
  const config: PhiExtensionConfig = {
    cwd: process.cwd(),
    agentDir: process.cwd(),
    projectBound: false,
    enableToolApproval: false,
    sessionId: 's-spec',
    agentRunId: 'run_child',
    useBrowserTextVault: false,
    workMode: 'auto',
    phiAgents: []
  }
  const host: PhiExtensionHost = {
    nextActionSuggestionsEnabled: async () => false,
    planModeActive: () => false,
    planExecuteModeActive: () => false,
    isReadOnlyPlanningTool: () => true,
    proposePlanSteps: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    requestToolApproval: async () => undefined,
    browserApprovalInput: (_id, input) => input,
    markBrowserTextDenied: () => undefined,
    fallbackReadiness: () => ({ allowed: false, failures: 0 }),
    environmentBinding: () => undefined,
    hostEnvironment: () => ({})
  }
  for (const factory of createSpecialistExtensions(config, host, { writeLeases: store })) {
    await factory(piMock as never)
  }
  const results: Array<{ block?: boolean }> = []
  for (const handler of handlers.get('tool_call') ?? []) {
    const res = (await handler(
      {
        type: 'tool_call',
        toolCallId: 'c1',
        toolName: 'write',
        input: { path: 'results/qc/a.tsv', content: 'x' }
      },
      { agent: { kind: 'sub' } }
    )) as { block?: boolean } | undefined
    if (res) results.push(res)
  }
  assert.equal(
    results.some((r) => r.block === true),
    true
  )
})

test('observeWritePaths enforces bounded MAX_HARD_TARGETS_PER_RUN with sibling directory compaction', () => {
  const store = new WriteLeaseStore()
  store.registerRun({ runId: 'run_flat', agentName: 'General', task: 'Batch write' })

  for (let i = 0; i < 100; i += 1) {
    store.observeWritePaths('run_flat', 'write', { path: `data/batch_out/file_${i}.tsv` })
  }
  const flatLease = store.get('run_flat')!
  assert.ok(flatLease.hardTargets.size <= MAX_HARD_TARGETS_PER_RUN)
  assert.ok(flatLease.hardTargets.has('data/batch_out'))
  assert.equal(flatLease.hardTargets.size, 1)

  // Nested per-sample subdirectories compact to shared 2-segment root without over-broadening to `data`
  store.registerRun({ runId: 'run_nested', agentName: 'General', task: 'Nested write' })
  for (let i = 0; i < 80; i += 1) {
    store.observeWritePaths('run_nested', 'download_file', {
      outputPath: `data/fastq/srr_${i}/read_1.fastq.gz`
    })
  }
  const nestedLease = store.get('run_nested')!
  assert.ok(nestedLease.hardTargets.size <= MAX_HARD_TARGETS_PER_RUN)
  assert.ok(nestedLease.hardTargets.has('data/fastq'))
  assert.ok(!nestedLease.hardTargets.has('data'))

  // Completely unrelated 2-segment files stay strictly capped at 64 without compacting to `.`
  store.registerRun({ runId: 'run_disjoint', agentName: 'General', task: 'Disjoint write' })
  for (let i = 0; i < 90; i += 1) {
    store.observeWritePaths('run_disjoint', 'write', { path: `dir_${i}/out.txt` })
  }
  const disjointLease = store.get('run_disjoint')!
  assert.equal(disjointLease.hardTargets.size, MAX_HARD_TARGETS_PER_RUN)
  assert.ok(!disjointLease.hardTargets.has('.'))
})

test('inspectOrphanBackgroundRunsOnStop covers non-Wrapper runs while inspectOrphanWrapperOnStop stays Wrapper-only', () => {
  const activeRuns: ActiveWrapperRunInfo[] = [
    { id: 'run_g', agentName: 'General', task: 'Download FASTQs' }
  ]
  const base = {
    text: 'Here is the final report.',
    hasToolCalls: false,
    awaitingUserOrBackground: false,
    signalAborted: false,
    orphanWrapperNoticeSent: false,
    consecutiveContinuations: 0,
    totalContinuations: 0,
    maxConsecutiveContinuations: 3,
    maxPromptContinuations: 6,
    activeWrapperRuns: activeRuns
  }
  assert.deepEqual(inspectOrphanWrapperOnStop(base), { continue: false })
  const allDecision = inspectOrphanBackgroundRunsOnStop(base)
  assert.equal(allDecision.continue, true)
  if (allDecision.continue) {
    assert.match(allDecision.additionalContext, /run_g[\s\S]*General[\s\S]*agent_stop/)
  }
})

test('20 KB task checked 1000 times executes fast via cached targets (< 50 ms)', () => {
  const padding = 'Inspecting sample metadata line with benign prose and metrics.\n'.repeat(320)
  const bigTask =
    `${padding}\nRun nf-core/modules/fastqc --outdir results/fastqc_bench\n` +
    'Write summary table to results/bench_summary/report.tsv'
  assert.ok(bigTask.length >= 20_000, `expected >= 20KB task, got ${bigTask.length}`)

  // 1. WriteLeaseStore hot path
  const store = new WriteLeaseStore()
  store.registerRun({ runId: 'run_perf', agentName: 'Wrapper', task: bigTask })
  const t0 = performance.now()
  for (let i = 0; i < 1000; i += 1) {
    const hit = store.findMainOverlapConflict({
      toolName: 'write',
      args: { path: 'results/fastqc_bench/out.txt', content: 'x' }
    })
    assert.equal(hit?.runId, 'run_perf')
  }
  const leaseElapsedMs = performance.now() - t0
  assert.ok(
    leaseElapsedMs < 50,
    `expected 1000 WriteLeaseStore checks to take < 50ms, took ${leaseElapsedMs.toFixed(2)}ms`
  )

  // 2. Legacy activeWrapperOverlapBlockReason LRU target cache hot path
  const activeRun: ActiveWrapperRunInfo = { id: 'run_perf_legacy', task: bigTask }
  // Warm up cache once
  assert.equal(
    activeWrapperOverlapBlockReason({
      toolName: 'write',
      args: { path: 'results/fastqc_bench/out.txt', content: 'x' },
      activeWrapperRuns: [activeRun],
      alreadyWarnedRunIds: new Set()
    })?.runId,
    'run_perf_legacy'
  )
  const t1 = performance.now()
  for (let i = 0; i < 1000; i += 1) {
    const hit = activeWrapperOverlapBlockReason({
      toolName: 'write',
      args: { path: 'results/fastqc_bench/out.txt', content: 'x' },
      activeWrapperRuns: [activeRun],
      alreadyWarnedRunIds: new Set()
    })
    assert.equal(hit?.runId, 'run_perf_legacy')
  }
  const legacyElapsedMs = performance.now() - t1
  assert.ok(
    legacyElapsedMs < 50,
    `expected 1000 cached legacy checks to take < 50ms, took ${legacyElapsedMs.toFixed(2)}ms`
  )
})

test('WriteLeaseStore strips Phi execution context header so forwarded image paths never lease the project root', () => {
  const store = new WriteLeaseStore()
  const delegatedTask = [
    'Phi execution context:',
    '- Current project working directory (cwd): /users/alice/proj',
    '- Image file paths: /users/alice/proj/fig1.png',
    '',
    'Delegated task:',
    'Generate updated plot into results/figures/replot.png'
  ].join('\n')
  const lease = store.registerRun({
    runId: 'run_img',
    agentName: 'General',
    task: delegatedTask
  })
  assert.equal(lease.softTargets.has('/users/alice/proj'), false)
  assert.ok(lease.softTargets.has('results/figures'))
  assert.equal(
    store.findMainOverlapConflict({
      toolName: 'write',
      args: { path: '/users/alice/proj/scripts/helper.py', content: 'print(1)' }
    }),
    undefined
  )
})
