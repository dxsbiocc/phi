import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ThemeProvider, createTheme } from '@mui/material'
import test from 'node:test'

import type { BackgroundAgentJob, BackgroundShellJob } from '../src/shared/backgroundJobTypes'
import type { EnvironmentBuild } from '../src/shared/environmentBuildTypes'
import type { McpConnectorSetupProgress } from '../src/shared/mcpConnectorCatalog'
import type { RemoteJupyterStartJob } from '../src/shared/remoteJupyterJobTypes'
import type { RemoteProjectUploadJob } from '../src/shared/remoteProjectUploadTypes'
import type { WrapperRun } from '../src/shared/wrapperTypes'
import {
  BackgroundJobHistory,
  BACKGROUND_JOB_HISTORY_KEY,
  utf8ByteLength
} from '../src/renderer/src/features/jobs/lib/backgroundJobHistory'
import {
  selectBackgroundJobs,
  type LiveBackgroundJob
} from '../src/renderer/src/features/jobs/lib/backgroundJobs'
import { groupBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobGroups'
import { workflowPhase } from '../src/renderer/src/features/jobs/hooks/useBackgroundJobArrivals'
import { canStopJob, jobTitle } from '../src/renderer/src/features/jobs/lib/backgroundJobLabels'
import { BackgroundJobRow } from '../src/renderer/src/features/jobs/components/BackgroundJobRow'
import { BackgroundJobDetail } from '../src/renderer/src/features/jobs/components/BackgroundJobDetail'

class MemoryStorage {
  value: string | null = null
  writes = 0
  getItem(): string | null {
    return this.value
  }
  setItem(key: string, value: string): void {
    assert.equal(key, BACKGROUND_JOB_HISTORY_KEY)
    this.value = value
    this.writes += 1
  }
}
const start = '2026-10-15T10:00:00.000Z'
const end = '2026-10-15T10:01:00.000Z'

function agent(overrides: Partial<BackgroundAgentJob> = {}): BackgroundAgentJob {
  return {
    agentSessionId: 'runtime-1',
    agentRunId: 'run-1',
    sessionId: 'session-1',
    sessionPath: 'phi-session:session-1',
    sessionTitle: 'Sample analysis',
    agentName: 'Analyzer',
    task: 'PRIVATE_TASK_PROMPT',
    lastStep: 'PRIVATE_LAST_STEP',
    background: true,
    state: 'done',
    startedAt: start,
    completedAt: end,
    ...overrides
  }
}
function terminalJobs(): LiveBackgroundJob[] {
  const shell: BackgroundShellJob = {
    agentSessionId: 'runtime-1',
    jobId: 'shell-1',
    sessionId: 'session-1',
    sessionPath: 'phi-session:session-1',
    sessionTitle: 'Sample analysis',
    state: 'failed',
    command: 'colabfold_batch --token PRIVATE_COMMAND_TOKEN --input /secret/fasta',
    output: 'PRIVATE_SHELL_LOG',
    startedAt: start,
    completedAt: end
  }
  const build: EnvironmentBuild = {
    envId: 'env-1',
    ref: 'phi-python',
    state: 'failed',
    phase: 'failed',
    message: 'PRIVATE_BUILD_OUTPUT',
    error: 'PRIVATE_BUILD_ERROR',
    startedAt: start,
    finishedAt: end,
    estimate: { packages: 1, cachedPackages: 0 },
    progress: { packagesDone: 0, packages: 1 }
  }
  const setup: McpConnectorSetupProgress = {
    id: 'mail',
    kind: 'local-stdio',
    title: 'Mail',
    summary: 'PRIVATE_CONNECTOR_COMMAND',
    phase: 'failed',
    revision: 1,
    updatedAt: end,
    startedAt: start,
    error: 'PRIVATE_CONNECTOR_ERROR'
  }
  const upload: RemoteProjectUploadJob = {
    id: 'upload-1',
    status: 'completed',
    sourcePaths: ['PRIVATE_LOCAL_PATH'],
    destinationDirectory: 'reads',
    totalFiles: 1,
    totalBytes: 10,
    bytesTransferred: 10,
    bytesPerSecond: 0,
    requiresConfirmation: false,
    confirmed: true,
    files: [
      {
        name: 'sample.fastq',
        localPath: 'PRIVATE_LOCAL_PATH',
        relativePath: 'sample.fastq',
        size: 10,
        sha256: 'a'.repeat(64),
        resolution: 'pending'
      }
    ],
    createdAt: Date.parse(start),
    updatedAt: Date.parse(end)
  }
  const jupyter: RemoteJupyterStartJob = {
    id: 'jupyter-1',
    projectId: 'project-1',
    projectName: 'GPU',
    serverLabel: 'cluster',
    state: 'ready',
    phase: '就绪',
    startedAt: start,
    finishedAt: end,
    entries: [{ at: end, kind: 'output', text: 'PRIVATE_JUPYTER_TOKEN' }]
  }
  const wrapper = {
    runId: 'wrun_1',
    planId: 'plan-1',
    revision: 1,
    state: 'completed',
    actor: 'user',
    wrapper: {
      canonicalId: 'phi/ngs/fastq-qc',
      namespace: 'phi/ngs',
      shortId: 'fastq-qc',
      version: '1.0.0'
    },
    trustTier: 'bundled',
    executor: 'local',
    profile: 'local',
    cwd: '/project',
    outDir: '/project/results',
    createdAt: start,
    updatedAt: end,
    completedAt: end,
    environmentError: 'PRIVATE_WRAPPER_ERROR',
    inputErrors: ['PRIVATE_INPUT'],
    launchDiagnostic: 'PRIVATE_LAUNCH',
    params: { token: 'PRIVATE_PARAM_TOKEN' }
  } as unknown as WrapperRun
  return selectBackgroundJobs(
    [agent()],
    [wrapper],
    {},
    [shell],
    [build],
    [setup],
    [upload],
    [jupyter]
  ).recent
}
function workflowRun(options: {
  runId: string
  state: WrapperRun['state']
  step?: string
  createdAt: string
  totalSteps?: number | null
}): WrapperRun {
  const totalSteps = options.totalSteps === undefined ? 4 : options.totalSteps
  return {
    runId: options.runId,
    state: options.state,
    actor: 'user',
    planId: '',
    revision: 1,
    wrapper: {
      canonicalId: 'phi/rna/fastp',
      namespace: 'phi/rna',
      shortId: 'fastp',
      version: '1'
    },
    trustTier: 'bundled',
    executor: 'slurm',
    profile: 'slurm',
    cwd: '/project',
    outDir: '/project/results',
    createdAt: options.createdAt,
    updatedAt: options.createdAt,
    ...(options.state === 'completed' ? { completedAt: options.createdAt } : {}),
    workflow: {
      id: 'rna-1',
      name: 'RNA-seq',
      ...(options.step ? { step: options.step } : {}),
      ...(totalSteps === null ? {} : { totalSteps })
    }
  }
}
function empty(): { active: LiveBackgroundJob[]; recent: LiveBackgroundJob[] } {
  return { active: [], recent: [] }
}
function render(element: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme: createTheme() }, element))
}

// Keep the existing Chinese behavior assertions explicit; English switching has dedicated coverage.
setUiLanguage('zh-CN')

test('terminal metadata from all seven sources survives a real storage round-trip without raw content', () => {
  const storage = new MemoryStorage()
  const live = terminalJobs()
  const history = new BackgroundJobHistory(storage)
  history.observe(live)
  assert.equal(storage.writes, 1)
  history.observe(live)
  assert.equal(storage.writes, 1, 'unchanged polling does not rewrite storage')
  assert.doesNotMatch(storage.value!, /PRIVATE_|command|output|params|entries|task/)
  const restarted = new BackgroundJobHistory(storage)
  const restored = restarted.select(empty())
  assert.equal(restored.active.length, 0)
  assert.equal(restored.recent.length, 7)
  assert.ok(restored.recent.every((item) => item.kind === 'history' && !item.active))
  assert.deepEqual(
    new Set(restored.recent.map((item) => item.kind === 'history' && item.snapshot.sourceKind)),
    new Set(['agent', 'shell', 'wrapper', 'environment', 'connector', 'upload', 'jupyter'])
  )
  assert.equal(
    jobTitle(restored.recent.find((item) => item.key.startsWith('shell:'))!),
    'colabfold_batch'
  )
})

test('a new renderer origin merges durable task history with its own local records', () => {
  const firstStorage = new MemoryStorage()
  const first = new BackgroundJobHistory(firstStorage)
  first.observe(terminalJobs().filter((job) => job.kind === 'jupyter'))

  const secondStorage = new MemoryStorage()
  const second = new BackgroundJobHistory(secondStorage)
  second.observe(terminalJobs().filter((job) => job.kind === 'wrapper'))
  second.mergeSerialized(firstStorage.value!)

  const restored = new BackgroundJobHistory(secondStorage).select(empty()).recent
  assert.deepEqual(
    new Set(restored.map((job) => job.kind === 'history' && job.snapshot.sourceKind)),
    new Set(['jupyter', 'wrapper'])
  )
})

test('a cleared list stays cleared when an older renderer profile is merged', () => {
  const olderStorage = new MemoryStorage()
  const older = new BackgroundJobHistory(olderStorage)
  older.observe(terminalJobs().filter((job) => job.kind === 'jupyter'))

  const currentStorage = new MemoryStorage()
  const current = new BackgroundJobHistory(currentStorage)
  current.clearCompleted([], '2026-10-15T10:02:00.000Z')
  current.mergeSerialized(olderStorage.value!)

  assert.deepEqual(new BackgroundJobHistory(currentStorage).select(empty()).recent, [])
})

test('clearing finished jobs clears completed wrapper steps even while another step is running', () => {
  const source = terminalJobs().find((job) => job.kind === 'wrapper')
  assert.ok(source && source.kind === 'wrapper')
  const workflow = { id: 'rna-1', name: 'RNA-seq', totalSteps: 4 }
  const completed = {
    ...source.run,
    runId: 'wrun-qc',
    workflow: { ...workflow, step: 'QC' }
  }
  const running = {
    ...source.run,
    runId: 'wrun-align',
    state: 'running' as const,
    completedAt: undefined,
    workflow: { ...workflow, step: 'Alignment' }
  }
  const live = selectBackgroundJobs([], [completed, running])
  const history = new BackgroundJobHistory(new MemoryStorage())
  history.clearCompleted(live.recent, '2026-10-15T10:02:00.000Z')
  const visible = history.select(live)
  assert.deepEqual(
    visible.active.map((item) => item.key),
    ['wrapper:wrun-align']
  )
  assert.deepEqual(visible.recent, [])
})

test('clearing finished jobs clears completed wrapper steps in an abandoned partial workflow', () => {
  const runs = [
    workflowRun({
      runId: 'wrun_qc_failed',
      state: 'failed',
      step: 'QC',
      createdAt: '2026-10-15T10:00:01.000Z'
    }),
    workflowRun({
      runId: 'wrun_qc_retry',
      state: 'completed',
      step: 'QC',
      createdAt: '2026-10-15T10:00:02.000Z'
    }),
    workflowRun({
      runId: 'wrun_align_failed',
      state: 'failed',
      step: 'Alignment',
      createdAt: '2026-10-15T10:00:03.000Z'
    }),
    workflowRun({
      runId: 'wrun_align_retry',
      state: 'completed',
      step: 'Alignment',
      createdAt: '2026-10-15T10:00:04.000Z'
    })
  ]
  const live = selectBackgroundJobs([], runs)
  assert.deepEqual(live.active, [])
  const history = new BackgroundJobHistory(new MemoryStorage())
  history.clearCompleted(live.recent, '2026-10-15T10:02:00.000Z')
  const visible = history.select(live)
  assert.deepEqual(visible.active, [])
  assert.deepEqual(visible.recent, [])
})

test('clearing hides a fully completed workflow despite superseded failures', () => {
  const runs = [
    workflowRun({
      runId: 'wrun_qc_failed',
      state: 'failed',
      step: 'QC',
      createdAt: '2026-10-15T10:00:01.000Z'
    }),
    workflowRun({
      runId: 'wrun_qc_retry',
      state: 'completed',
      step: 'QC',
      createdAt: '2026-10-15T10:00:02.000Z'
    }),
    workflowRun({
      runId: 'wrun_align',
      state: 'completed',
      step: 'Alignment',
      createdAt: '2026-10-15T10:00:03.000Z'
    }),
    workflowRun({
      runId: 'wrun_quant',
      state: 'completed',
      step: 'Quantification',
      createdAt: '2026-10-15T10:00:04.000Z'
    }),
    workflowRun({
      runId: 'wrun_report',
      state: 'completed',
      step: 'Report',
      createdAt: '2026-10-15T10:00:05.000Z'
    })
  ]
  const live = selectBackgroundJobs([], runs)
  const history = new BackgroundJobHistory(new MemoryStorage())
  history.clearCompleted(live.recent, '2026-10-15T10:02:00.000Z')
  assert.deepEqual(history.select(live).recent, [])
})

test('clearing hides a cancelled workflow without a failure or completion notice', () => {
  const runs = [
    workflowRun({
      runId: 'wrun_qc',
      state: 'completed',
      step: 'QC',
      createdAt: '2026-10-15T10:00:01.000Z'
    }),
    workflowRun({
      runId: 'wrun_cancelled',
      state: 'cancelled',
      step: 'Alignment',
      createdAt: '2026-10-15T10:00:02.000Z'
    })
  ]
  const live = selectBackgroundJobs([], runs)
  const [workflow] = groupBackgroundJobs(live.recent)
  assert.equal(workflow?.kind, 'workflow')
  if (workflow?.kind !== 'workflow') return
  assert.equal(workflow.active, false)
  assert.equal(workflowPhase(workflow), 'running')

  const history = new BackgroundJobHistory(new MemoryStorage())
  history.clearCompleted(live.recent, '2026-10-15T10:02:00.000Z')
  assert.deepEqual(history.select(live).recent, [])
})

test('clearing keeps an actually active earlier attempt while the latest attempt is terminal', () => {
  const runs = [
    workflowRun({
      runId: 'wrun_qc_active',
      state: 'running',
      step: 'QC',
      createdAt: '2026-10-15T10:00:01.000Z'
    }),
    workflowRun({
      runId: 'wrun_qc_failed',
      state: 'failed',
      step: 'QC',
      createdAt: '2026-10-15T10:00:02.000Z'
    }),
    workflowRun({
      runId: 'wrun_align',
      state: 'completed',
      step: 'Alignment',
      createdAt: '2026-10-15T10:00:03.000Z'
    })
  ]
  const live = selectBackgroundJobs([], runs)
  const [workflow] = groupBackgroundJobs([...live.active, ...live.recent])
  assert.equal(workflow?.kind, 'workflow')
  if (workflow?.kind !== 'workflow') return
  assert.equal(workflow.active, true)
  assert.equal(workflowPhase(workflow), 'failed')

  const history = new BackgroundJobHistory(new MemoryStorage())
  history.clearCompleted(live.recent, '2026-10-15T10:02:00.000Z')
  const visible = history.select(live)
  assert.deepEqual(
    visible.active.map((item) => item.key),
    ['wrapper:wrun_qc_active']
  )
  assert.ok(!visible.recent.some((item) => item.key === 'wrapper:wrun_qc_active'))
})

test('live source jobs replace retained snapshots and running attempts are never restored', () => {
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)
  const [finished] = selectBackgroundJobs([agent()], []).recent
  history.observe([finished])
  const active = selectBackgroundJobs([agent({ state: 'running', completedAt: undefined })], [])
  assert.deepEqual(history.select(active).recent, [])
  assert.equal(history.select(active).active[0], active.active[0])
  history.observe(active.active)
  assert.deepEqual(new BackgroundJobHistory(storage).select(empty()), empty())
  const live = selectBackgroundJobs([agent({ agentName: 'Updated source', state: 'error' })], [])
  history.observe(live.recent)
  assert.equal(history.select(live).recent.length, 1)
  assert.equal(history.select(live).recent[0], live.recent[0])
  assert.equal(
    jobTitle(new BackgroundJobHistory(storage).select(empty()).recent[0]),
    'Updated source'
  )
})

test('clear persists across restart, suppresses old authoritative records, and allows later attempts', () => {
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)
  const live = terminalJobs()
  history.observe(live)
  history.clearCompleted(live, '2026-10-15T10:02:00.000Z')
  const restarted = new BackgroundJobHistory(storage)
  restarted.observe(live)
  assert.deepEqual(restarted.select({ active: [], recent: live }).recent, [])
  assert.deepEqual(new BackgroundJobHistory(storage).select(empty()).recent, [])
  const next = selectBackgroundJobs([agent({ completedAt: '2026-10-15T10:03:00.000Z' })], [])
  restarted.observe(next.recent)
  assert.equal(restarted.select(next).recent.length, 1)
  const active = selectBackgroundJobs(
    [agent({ agentRunId: 'active', state: 'running', completedAt: undefined })],
    []
  )
  restarted.clearCompleted(active.active, '2026-10-15T10:04:00.000Z')
  assert.equal(restarted.select(active).active.length, 1)
})

test('history keeps at most 50 newest records and clear also hides source records beyond the visible cap', () => {
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)
  const live = selectBackgroundJobs(
    Array.from({ length: 70 }, (_, index) =>
      agent({
        agentRunId: `run-${index}`,
        completedAt: new Date(Date.parse(end) + index * 1000).toISOString()
      })
    ),
    [],
    { maxRecent: 100 }
  )
  history.observe(live.recent)
  const restarted = new BackgroundJobHistory(storage)
  assert.equal(restarted.select(empty()).recent.length, 50)
  assert.equal(restarted.select(empty()).recent[0].key, 'agent:runtime-1:run-69')
  restarted.clearCompleted(live.recent, '2026-10-15T10:05:00.000Z')
  assert.deepEqual(new BackgroundJobHistory(storage).select(live).recent, [])
})

test('future-clock dismissal remains durable through another clear without the source present', () => {
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)
  const live = selectBackgroundJobs([agent({ completedAt: '2026-10-15T11:00:00.000Z' })], [])
  history.observe(live.recent)
  history.clearCompleted(live.recent, '2026-10-15T10:02:00.000Z')
  new BackgroundJobHistory(storage).clearCompleted([], '2026-10-15T10:03:00.000Z')
  assert.deepEqual(new BackgroundJobHistory(storage).select(live).recent, [])
})

test('corrupt, disabled or oversized storage is tolerated and metadata has strict size and navigation bounds', () => {
  for (const value of [
    '{broken',
    JSON.stringify({ schema: 9, records: [] }),
    'x'.repeat(128 * 1024 + 1)
  ]) {
    const storage = new MemoryStorage()
    storage.value = value
    assert.deepEqual(new BackgroundJobHistory(storage).select(empty()), empty())
  }
  const disabled = new BackgroundJobHistory({
    getItem: () => {
      throw new Error('disabled')
    },
    setItem: () => {
      throw new Error('quota')
    }
  })
  disabled.observe(terminalJobs())
  assert.equal(disabled.select(empty()).recent.length, 7)
  disabled.clearCompleted([], '2026-10-15T10:02:00.000Z')
  assert.equal(disabled.select(empty()).recent.length, 0)
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)
  history.observe(
    selectBackgroundJobs(
      [
        agent({
          agentName: 'n'.repeat(10000),
          sessionTitle: 's'.repeat(10000),
          sessionPath: 'javascript:alert(1)'
        })
      ],
      []
    ).recent
  )
  const [item] = new BackgroundJobHistory(storage).select(empty()).recent
  assert.equal(jobTitle(item).length, 160)
  assert.ok(item.kind === 'history')
  assert.equal(item.snapshot.sessionPath, undefined)
  assert.ok(item.snapshot.fields.every((field) => field.value.length <= 256))
  assert.ok(storage.value!.length <= 128 * 1024)
})

test('retained rows and details never offer stale retry or stop operations, but preserve safe navigation', () => {
  const history = new BackgroundJobHistory()
  history.observe(terminalJobs())
  const restored = history.select(empty()).recent
  for (const item of restored) {
    assert.equal(canStopJob(item), false)
    const common = {
      item,
      nowMs: Date.parse(end),
      busy: false,
      onStop: () => undefined,
      onRetry: () => undefined
    }
    const row = render(createElement(BackgroundJobRow, { ...common, onOpen: () => undefined }))
    const detail = render(
      createElement(BackgroundJobDetail, {
        ...common,
        onBack: () => undefined,
        onOpenSession: () => undefined,
        onOpenWrapper: () => undefined
      })
    )
    assert.doesNotMatch(row + detail, />重试<|aria-label="停止|取消构建|取消添加|取消上传/)
    assert.doesNotMatch(detail, /PRIVATE_/)
    if (item.kind === 'history' && item.snapshot.sessionPath) assert.match(detail, /打开对话/)
    if (item.kind === 'history' && item.snapshot.wrapperId) assert.match(detail, /打开 Wrapper/)
  }
})

test('display metadata redacts credential-like title and path fragments before persistence', () => {
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)
  const live = selectBackgroundJobs(
    [
      agent({
        agentName: 'api_key=private-title-token',
        sessionTitle: 'Authorization: Bearer private-bearer-value'
      })
    ],
    []
  )
  history.observe(live.recent)
  assert.doesNotMatch(storage.value!, /private-title-token|private-bearer-value/)
  assert.match(storage.value!, /已隐藏/)
})

test('English history fields survive storage without retaining private job evidence', () => {
  setUiLanguage('en')
  try {
    const storage = new MemoryStorage()
    const history = new BackgroundJobHistory(storage)
    history.observe(terminalJobs())
    assert.doesNotMatch(storage.value ?? '', /PRIVATE_/)
    const restored = new BackgroundJobHistory(storage).select({ active: [], recent: [] })
    assert.ok(restored.recent.length > 0)
    const labels = restored.recent.flatMap((item) =>
      item.kind === 'history' ? item.snapshot.fields.map((field) => field.label) : []
    )
    assert.ok(labels.includes('Status'))
    assert.ok(labels.includes('Finished'))
    assert.ok(labels.includes('Project'))
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('new background export metadata uses localized titles and redaction markers', () => {
  for (const language of ['en', 'zh-CN', 'en'] as const) {
    setUiLanguage(language)
    const storage = new MemoryStorage()
    const history = new BackgroundJobHistory(storage)
    const live = selectBackgroundJobs(
      [
        agent({
          agentName: 'api_key=private-title-token',
          sessionTitle: 'Authorization: Bearer private-bearer-value'
        })
      ],
      []
    )
    history.observe([...live.recent, ...terminalJobs().filter((item) => item.kind === 'shell')])
    assert.doesNotMatch(storage.value!, /private-title-token|private-bearer-value|PRIVATE_/)
    assert.ok(storage.value!.includes(language === 'en' ? '[redacted]' : '[已隐藏]'))
    assert.ok(storage.value!.includes('colabfold_batch'))
  }
  setUiLanguage('zh-CN')
})

test('high-frequency shell commands never evict older subagent, workflow, compute, or system records', () => {
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)

  const earlier = '2026-10-15T09:00:00.000Z'
  const earlierJobs = terminalJobs().map((item) =>
    item.kind === 'agent'
      ? { ...item, timestamp: earlier, run: { ...item.run, completedAt: earlier } }
      : item.kind === 'wrapper'
        ? { ...item, timestamp: earlier, run: { ...item.run, updatedAt: earlier } }
        : item.kind === 'environment'
          ? { ...item, timestamp: earlier, build: { ...item.build, finishedAt: earlier } }
          : item.kind === 'jupyter'
            ? { ...item, timestamp: earlier, job: { ...item.job, finishedAt: earlier } }
            : item
  )
  const nonShellEarlier = earlierJobs.filter((item) => item.kind !== 'shell')

  const shellFlood = selectBackgroundJobs(
    [],
    [],
    { maxRecent: Number.MAX_SAFE_INTEGER },
    Array.from({ length: 65 }, (_, index): BackgroundShellJob => {
      const completedAt = new Date(Date.parse(end) + index * 1000).toISOString()
      return {
        agentSessionId: 'runtime-1',
        jobId: `shell-flood-${index}`,
        sessionId: 'session-1',
        sessionPath: 'phi-session:session-1',
        sessionTitle: 'Sample analysis',
        state: 'completed',
        command: index % 2 === 0 ? 'python3 script.py' : 'cat output.txt',
        output: '',
        startedAt: end,
        completedAt
      }
    })
  )

  const combinedLive = {
    active: [] as LiveBackgroundJob[],
    recent: [...nonShellEarlier, ...shellFlood.recent]
  }
  history.observeLive(combinedLive)

  const selected = history.select(combinedLive).recent
  const selectedShells = selected.filter(
    (item) => (item.kind === 'history' ? item.snapshot.sourceKind : item.kind) === 'shell'
  )
  assert.equal(selectedShells.length, 50)
  for (const preserved of nonShellEarlier) {
    assert.ok(
      selected.some((item) => item.key === preserved.key),
      `expected ${preserved.key} to remain visible despite 65 newer shell jobs`
    )
  }

  // Also verify persisted history restores all non-shell categories after restart.
  const restored = new BackgroundJobHistory(storage).select(empty()).recent
  const restoredShells = restored.filter(
    (item) => item.kind === 'history' && item.snapshot.sourceKind === 'shell'
  )
  assert.equal(restoredShells.length, 50)
  for (const preserved of nonShellEarlier) {
    assert.ok(
      restored.some((item) => item.key === preserved.key),
      `expected ${preserved.key} to survive persistence alongside 50 newer shell jobs`
    )
  }
})

test('observeLive evicts a superseded retained snapshot even when live.recent reference is unchanged', () => {
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)
  const completedAgent = selectBackgroundJobs([agent()], []).recent
  const emptyRecent: LiveBackgroundJob[] = []

  // Seed history with a completed agent, then observe with an empty recent list (reference captured).
  history.observeLive({ active: [], recent: completedAgent })
  history.observeLive({ active: [], recent: emptyRecent })
  assert.equal(history.select({ active: [], recent: emptyRecent }).recent.length, 1)

  // Now the same job key becomes active again while `live.recent` keeps the exact same array ref.
  const restartedAgent = selectBackgroundJobs(
    [agent({ state: 'running', completedAt: undefined })],
    []
  ).active
  history.observeLive({ active: restartedAgent, recent: emptyRecent })

  // Both in-memory state and persisted storage must drop the superseded snapshot.
  assert.equal(history.select({ active: [], recent: emptyRecent }).recent.length, 0)
  const persisted = JSON.parse(storage.value!) as { records: Array<{ key: string }> }
  assert.equal(persisted.records.length, 0)
})

test('utf8ByteLength matches Buffer.byteLength across ASCII, CJK, and surrogate-pair emoji', () => {
  const samples = ['', 'hello', '后台命令与脚本', '🚀🔬🧬', 'mix 中A😀\u07ff\u0800']
  for (const sample of samples) {
    assert.equal(utf8ByteLength(sample), Buffer.byteLength(sample, 'utf8'))
  }
})

test('byte-budget overflow evicts oldest records from largest categories in a single pass and stays <= 128 KB', () => {
  const storage = new MemoryStorage()
  const history = new BackgroundJobHistory(storage)

  const bigTitle = '中'.repeat(50)
  const shells = Array.from({ length: 50 }, (_, index): BackgroundShellJob => {
    const completedAt = new Date(Date.parse(end) + index * 1000).toISOString()
    return {
      agentSessionId: 'runtime-1',
      jobId: `shell-big-${index}-${'x'.repeat(240)}`,
      sessionId: 'session-1',
      sessionPath: 'phi-session:session-1',
      sessionTitle: `${bigTitle}-${index}`,
      state: 'completed',
      command: `python3 ${'a'.repeat(120)}`,
      output: '',
      startedAt: end,
      completedAt
    }
  })
  const agents = Array.from({ length: 50 }, (_, index): BackgroundAgentJob => {
    const completedAt = new Date(Date.parse(end) + index * 1000).toISOString()
    return agent({
      agentRunId: `run-big-${index}-${'y'.repeat(240)}`,
      sessionTitle: `${bigTitle}-${index}`,
      agentName: `Agent-${'z'.repeat(80)}`,
      completedAt
    })
  })
  const envs = Array.from({ length: 50 }, (_, index): EnvironmentBuild => {
    const finishedAt = new Date(Date.parse(end) + index * 1000).toISOString()
    return {
      envId: `env-big-${index}-${'e'.repeat(240)}`,
      ref: `phi-env-${'r'.repeat(80)}`,
      state: 'ready',
      phase: 'done',
      message: '',
      startedAt: end,
      finishedAt,
      estimate: { packages: 1, cachedPackages: 1 },
      progress: { packagesDone: 1, packages: 1 }
    }
  })
  const live = selectBackgroundJobs(
    agents,
    [],
    { maxRecent: Number.MAX_SAFE_INTEGER },
    shells,
    envs
  )
  const serialized = history.observeLive(live)
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= 128 * 1024)
  const parsed = JSON.parse(serialized) as { records: Array<{ sourceKind: string }> }
  // All three categories should remain represented rather than one category being wiped out.
  assert.ok(parsed.records.some((r) => r.sourceKind === 'shell'))
  assert.ok(parsed.records.some((r) => r.sourceKind === 'agent'))
  assert.ok(parsed.records.some((r) => r.sourceKind === 'environment'))
})
