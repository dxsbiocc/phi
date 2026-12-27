import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement, isValidElement, type ComponentProps } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ButtonBase, IconButton, createTheme, ThemeProvider } from '@mui/material'
import { componentTree } from './helpers/renderComponentTree'
import {
  AnimatedList,
  AnimatedListItem
} from '../src/renderer/src/features/jobs/components/AnimatedList'

import {
  stripDelegatedTaskContext,
  type BackgroundAgentJob,
  type BackgroundShellJob
} from '../src/shared/backgroundJobTypes'
import type { EnvironmentBuild } from '../src/shared/environmentBuildTypes'
import type { RemoteProjectUploadJob } from '../src/shared/remoteProjectUploadTypes'
import type { WrapperRun } from '../src/shared/wrapperTypes'
import {
  BackgroundJobsPanel,
  CategoryGroupIcon,
  CategorySummaryBadges
} from '../src/renderer/src/features/jobs/BackgroundJobsPanel'
import { BackgroundJobDetail } from '../src/renderer/src/features/jobs/components/BackgroundJobDetail'
import { scrollJupyterLogToEnd } from '../src/renderer/src/features/jobs/lib/jupyterLogScroll'
import { BackgroundJobGroup } from '../src/renderer/src/components/BackgroundJobGroup'
import { BackgroundJobRow } from '../src/renderer/src/features/jobs/components/BackgroundJobRow'
import { needsFastPoll } from '../src/renderer/src/features/jobs/lib/backgroundJobSources'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import { BackgroundJobIcon } from '../src/renderer/src/features/jobs/components/BackgroundJobIcon'
import { BackgroundJobArrivalNotice } from '../src/renderer/src/features/jobs/components/BackgroundJobArrivalNotice'
import { ArrivalCard } from '../src/renderer/src/features/jobs/components/BackgroundJobArrivalList'
import { newlyObservedJobs } from '../src/renderer/src/features/jobs/hooks/useBackgroundJobArrivals'
import { jobsCopy } from '../src/renderer/src/features/jobs/lib/jobsCopy'
import {
  backgroundJobCategoryBreakdown,
  backgroundJobCategoryTitle,
  categorizeBackgroundJobs
} from '../src/renderer/src/features/jobs/lib/backgroundJobCategories'
import { groupBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobGroups'
import { BackgroundJobHistory } from '../src/renderer/src/features/jobs/lib/backgroundJobHistory'
import {
  jobDetailFields,
  jobOperation,
  jobSubtitle,
  jobTitle,
  remoteJupyterEntryLabel,
  remoteJupyterPhaseLabel,
  sanitizeAgentTaskText
} from '../src/renderer/src/features/jobs/lib/backgroundJobLabels'
import {
  clearShellJobDescriptions,
  getShellJobDescription,
  recordShellJobDescription
} from '../src/main/agent/engine/in-process/shell-job-descriptions'
import type { RemoteJupyterStartJob } from '../src/shared/remoteJupyterJobTypes'
import {
  canStopUnifiedWrapperRun,
  dismissBackgroundJobs,
  dismissedBackgroundJobKeys,
  resetBackgroundJobTray,
  environmentBuildDetail,
  environmentBuildPercent,
  selectBackgroundJobs
} from '../src/renderer/src/features/jobs/lib/backgroundJobs'

const agent: BackgroundAgentJob = {
  agentSessionId: 'runtime-1',
  agentRunId: 'agent-1',
  sessionId: 'session-1',
  sessionPath: 'phi-session:session-1',
  sessionTitle: 'Analyze samples',
  agentName: 'Wrapper',
  task: 'Run quality control',
  state: 'running',
  background: true,
  startedAt: '2026-09-27T10:00:00.000Z',
  lastStep: 'wrapper_run'
}

function wrapper(overrides: Partial<WrapperRun> = {}): WrapperRun {
  return {
    runId: 'wrun_1',
    planId: 'plan-1',
    revision: 1,
    state: 'running',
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
    createdAt: '2026-09-27T10:00:00.000Z',
    updatedAt: '2026-09-27T10:01:00.000Z',
    ...overrides
  } as WrapperRun
}

// Keep the existing Chinese behavior assertions explicit; English switching has dedicated coverage.
setUiLanguage('zh-CN')

test('arrival detection reports a task only once across status refreshes', () => {
  const first = selectBackgroundJobs([agent], []).active
  const known = new Set(first.map((item) => item.key))
  assert.deepEqual(newlyObservedJobs(first, known), [])

  const next = selectBackgroundJobs(
    [agent, { ...agent, agentRunId: 'agent-2', agentName: 'Researcher' }],
    []
  ).active
  assert.deepEqual(
    newlyObservedJobs(next, known).map((item) => item.key),
    ['agent:runtime-1:agent-2']
  )
  assert.deepEqual(newlyObservedJobs(next, known), [])
})

test('job overview combines live and completed Agent (foreground and background) and Wrapper runs and caps recent results', () => {
  const result = selectBackgroundJobs(
    [
      agent,
      { ...agent, agentRunId: 'agent-2', state: 'done', completedAt: '2026-09-27T10:05:00.000Z' },
      { ...agent, agentRunId: 'foreground-live', background: false, state: 'running' },
      {
        ...agent,
        agentRunId: 'foreground-done',
        background: false,
        state: 'done',
        completedAt: '2026-09-27T10:07:00.000Z'
      }
    ],
    [
      wrapper({ runId: 'wrun_1' }),
      wrapper({ runId: 'wrun_2', state: 'failed', updatedAt: '2026-09-27T10:06:00.000Z' })
    ],
    { maxRecent: 1 }
  )
  assert.deepEqual(
    result.active.map((item) => item.key),
    ['wrapper:wrun_1', 'agent:runtime-1:agent-1', 'agent:runtime-1:foreground-live']
  )
  assert.deepEqual(
    result.recent.map((item) => item.key),
    ['agent:runtime-1:foreground-done']
  )
})

test('job overview keeps a live background shell command with its conversation', () => {
  const shell: BackgroundShellJob = {
    agentSessionId: 'runtime-1',
    jobId: 'bg_1',
    sessionId: 'session-1',
    sessionPath: 'phi-session:session-1',
    sessionTitle: 'Analyze samples',
    command: 'sleep 30',
    state: 'running',
    startedAt: '2026-09-27T10:02:00.000Z'
  }
  const live = selectBackgroundJobs([], [], {}, [shell])
  assert.deepEqual(
    live.active.map((item) => item.key),
    ['shell:runtime-1:bg_1']
  )
  assert.equal(
    live.active[0]?.kind === 'shell' && live.active[0].run.sessionPath,
    'phi-session:session-1'
  )

  const finished = selectBackgroundJobs([], [], { finishedAfter: '2026-09-30T02:00:00.000Z' }, [
    {
      ...shell,
      state: 'completed',
      completedAt: '2026-09-27T10:02:00.000Z'
    }
  ])
  assert.deepEqual(finished.recent, [])
})

test('job tray keeps live runs and only finished runs from this session', () => {
  resetBackgroundJobTray('2026-09-30T02:00:00.000Z')
  try {
    const result = selectBackgroundJobs(
      [
        {
          ...agent,
          agentRunId: 'agent-old',
          state: 'done',
          completedAt: '2026-09-27T10:05:00.000Z'
        },
        {
          ...agent,
          agentRunId: 'agent-new',
          state: 'done',
          completedAt: '2026-09-30T02:05:00.000Z'
        }
      ],
      [
        wrapper({ runId: 'wrun_live', createdAt: '2026-09-29T01:00:00.000Z' }),
        wrapper({
          runId: 'wrun_old',
          state: 'completed',
          completedAt: '2026-09-27T10:06:00.000Z',
          updatedAt: '2026-09-30T03:00:00.000Z'
        }),
        wrapper({
          runId: 'wrun_new',
          state: 'completed',
          completedAt: '2026-09-30T02:06:00.000Z'
        })
      ],
      { finishedAfter: '2026-09-30T02:00:00.000Z' }
    )
    assert.deepEqual(
      result.active.map((item) => item.key),
      ['wrapper:wrun_live']
    )
    assert.deepEqual(
      result.recent.map((item) => item.key),
      ['wrapper:wrun_new', 'agent:runtime-1:agent-new']
    )

    dismissBackgroundJobs(['wrapper:wrun_new'])
    const afterDismiss = selectBackgroundJobs(
      [],
      [
        wrapper({
          runId: 'wrun_new',
          state: 'completed',
          completedAt: '2026-09-30T02:06:00.000Z'
        })
      ],
      {
        finishedAfter: '2026-09-30T02:00:00.000Z',
        dismissedKeys: dismissedBackgroundJobKeys()
      }
    )
    assert.deepEqual(afterDismiss.recent, [])
  } finally {
    resetBackgroundJobTray()
  }
})

test('job overview uses the existing cancellation policy for Wrapper runs', () => {
  assert.equal(canStopUnifiedWrapperRun(wrapper({ origin: 'composition' })), true)
  assert.equal(canStopUnifiedWrapperRun(wrapper({ state: 'queued' })), true)
  assert.equal(canStopUnifiedWrapperRun(wrapper({ executor: 'slurm-controller' })), true)
  assert.equal(canStopUnifiedWrapperRun(wrapper({ state: 'running', executor: 'local' })), false)
  assert.equal(canStopUnifiedWrapperRun(wrapper({ state: 'completed' })), false)
})

test('remote project uploads appear with transfer progress and remain retryable after failure', () => {
  const upload: RemoteProjectUploadJob = {
    id: 'upload-1',
    status: 'uploading',
    sourcePaths: ['/tmp/sample.fastq.gz'],
    destinationDirectory: 'reads',
    totalFiles: 1,
    totalBytes: 1024,
    bytesTransferred: 512,
    bytesPerSecond: 256,
    requiresConfirmation: false,
    confirmed: true,
    files: [
      {
        localPath: '/tmp/sample.fastq.gz',
        relativePath: 'sample.fastq.gz',
        name: 'sample.fastq.gz',
        size: 1024,
        sha256: 'a'.repeat(64),
        resolution: 'pending'
      }
    ],
    createdAt: Date.parse('2026-10-12T00:00:00.000Z'),
    updatedAt: Date.parse('2026-10-12T00:00:01.000Z')
  }
  const active = selectBackgroundJobs([], [], {}, [], [], [], [upload])
  assert.deepEqual(
    active.active.map((item) => item.key),
    ['upload:upload-1']
  )
  assert.equal(active.active[0]?.kind, 'upload')

  const failed = selectBackgroundJobs(
    [],
    [],
    {},
    [],
    [],
    [],
    [{ ...upload, status: 'failed', error: 'connection lost' }]
  )
  assert.deepEqual(failed.active, [])
  assert.equal(failed.recent[0]?.key, 'upload:upload-1')
})

test('right sidebar job panel is available even when no job is running', () => {
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(BackgroundJobsPanel, {
        onOpenSession: () => undefined
      })
    )
  )
  assert.match(markup, /data-phi-background-jobs-panel="true"/)
  assert.doesNotMatch(markup, /后台任务 · 0 个进行中|aria-label="刷新后台任务"/)
  assert.doesNotMatch(markup, /aria-expanded=/)
  const activityBarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppActivityBar.tsx'),
    'utf8'
  )
  assert.doesNotMatch(activityBarSource, /<BackgroundJobsPanel/)
})

const MB = 1024 ** 2
const GB = 1024 ** 3

function environment(overrides: Partial<EnvironmentBuild> = {}): EnvironmentBuild {
  return {
    envId: 'env-1',
    ref: 'phi-python',
    state: 'building',
    phase: 'check',
    message: 'checking env-1',
    startedAt: '2026-09-27T10:00:00.000Z',
    estimate: { packages: 4, cachedPackages: 1 },
    progress: { packagesDone: 1, packages: 4 },
    ...overrides
  }
}

test('environment builds sort with agent and wrapper jobs and stay out of the active list once finished', () => {
  const result = selectBackgroundJobs(
    [
      agent,
      { ...agent, agentRunId: 'agent-2', state: 'done', completedAt: '2026-09-27T10:05:00.000Z' }
    ],
    [
      wrapper({ runId: 'wrun_1', updatedAt: '2026-09-27T10:01:00.000Z' }),
      wrapper({ runId: 'wrun_2', state: 'failed', updatedAt: '2026-09-27T10:02:00.000Z' })
    ],
    { maxRecent: 2 },
    [],
    [
      environment({ envId: 'env-live', startedAt: '2026-09-27T10:03:00.000Z' }),
      environment({
        envId: 'env-done',
        state: 'ready',
        startedAt: '2026-09-27T09:00:00.000Z',
        finishedAt: '2026-09-27T10:04:00.000Z'
      })
    ]
  )
  assert.deepEqual(
    result.active.map((item) => item.key),
    ['environment:env-live', 'wrapper:wrun_1', 'agent:runtime-1:agent-1']
  )
  assert.equal(result.active[0]?.kind, 'environment')
  assert.equal(result.active[0]?.active, true)
  assert.deepEqual(
    result.recent.map((item) => item.key),
    ['agent:runtime-1:agent-2', 'environment:env-done']
  )
  const cancelled = selectBackgroundJobs(
    [],
    [],
    {},
    [],
    [
      environment({
        envId: 'env-stop',
        state: 'cancelled',
        finishedAt: '2026-09-27T10:07:00.000Z'
      })
    ]
  )
  assert.deepEqual(cancelled.active, [])
  assert.equal(cancelled.recent[0]?.key, 'environment:env-stop')
  assert.equal(cancelled.recent[0]?.active, false)
  assert.deepEqual(
    selectBackgroundJobs([agent], []).active.map((item) => item.key),
    ['agent:runtime-1:agent-1']
  )
})

test('environment build copy names the ref, phase, package count, and byte progress', () => {
  const phases: Array<[string, string]> = [
    ['check', '检查'],
    ['wait', '等待包缓存'],
    ['create', '下载安装包'],
    ['source-packages', '安装源码包'],
    ['activation', '激活'],
    ['finalize', '收尾'],
    ['done', '完成'],
    ['failed', '失败'],
    ['cancelled', '已取消']
  ]
  for (const [phase, label] of phases) {
    assert.equal(environmentBuildDetail(environment({ phase })), `构建中 · ${label} · 1/4 个包`)
  }
  assert.equal(
    environmentBuildDetail(environment({ phase: 'compile' })),
    '构建中 · compile · 1/4 个包'
  )
  assert.equal(
    environmentBuildDetail(
      environment({
        state: 'failed',
        phase: 'create',
        error: 'solver failed',
        progress: { packagesDone: 1, packages: 4, bytesDone: 1.5 * MB, bytesTotal: 10 * MB }
      })
    ),
    '失败 · 下载安装包 · 1/4 个包 · 1.5 MB / 10.0 MB · solver failed'
  )
  assert.equal(
    environmentBuildDetail(
      environment({
        state: 'ready',
        phase: 'done',
        progress: { packagesDone: 2, packages: 2, bytesDone: 1.5 * GB, bytesTotal: 2 * GB }
      })
    ),
    '已就绪 · 完成 · 2/2 个包 · 1.5 GB / 2.0 GB'
  )
  assert.equal(
    environmentBuildDetail(
      environment({
        state: 'building',
        phase: 'create',
        progress: { packagesDone: 1, packages: 4, bytesDone: MB, bytesTotal: GB - MB }
      })
    ),
    '构建中 · 下载安装包 · 1/4 个包 · 1.0 MB / 1023.0 MB'
  )
  const cancelled = environmentBuildDetail(
    environment({
      state: 'cancelled',
      phase: 'cancelled',
      error: 'environment build cancelled'
    })
  )
  assert.equal(cancelled, '已取消 · 已取消 · 1/4 个包')
  assert.doesNotMatch(cancelled, /environment build cancelled/)
})

test('environment build percent uses bytes when known, otherwise packages', () => {
  assert.equal(
    environmentBuildPercent(
      environment({
        progress: { packagesDone: 1, packages: 8, bytesDone: MB, bytesTotal: 4 * MB }
      })
    ),
    25
  )
  assert.equal(
    environmentBuildPercent(environment({ progress: { packagesDone: 1, packages: 4 } })),
    25
  )
  assert.equal(
    environmentBuildPercent(environment({ progress: { packagesDone: 0, packages: 0 } })),
    undefined
  )
  assert.equal(
    environmentBuildPercent(
      environment({
        progress: { packagesDone: 3, packages: 4, bytesDone: 5 * GB, bytesTotal: 2 * GB }
      })
    ),
    100
  )
  assert.equal(
    environmentBuildPercent(
      environment({
        progress: { packagesDone: 1, packages: 4, bytesDone: 0, bytesTotal: 0 }
      })
    ),
    25
  )
})

const jupyterJob: RemoteJupyterStartJob = {
  id: 'jup-1',
  projectId: 'project-1',
  projectName: 'GPU',
  serverLabel: 'gpu-login',
  state: 'failed',
  phase: 'Startup failed',
  phaseCode: 'failed',
  startedAt: '2026-09-27T10:00:00.000Z',
  finishedAt: '2026-09-27T10:01:00.000Z',
  error: 'Remote Jupyter was not ready after 3 attempts: the process exited early',
  entries: [
    {
      at: '2026-09-27T10:00:01.000Z',
      kind: 'step',
      text: 'Connecting to gpu-login to prepare remote Jupyter',
      code: 'connecting',
      params: { serverLabel: 'gpu-login' }
    },
    {
      at: '2026-09-27T10:00:30.000Z',
      kind: 'output',
      text: 'ModuleNotFoundError: No module named jupyter_server'
    },
    { at: '2026-09-27T10:01:00.000Z', kind: 'error', text: 'The process exited early' }
  ]
}

test('remote Jupyter phase and step codes switch languages and preserve fallback text', () => {
  const adapterProgressCases = [
    [
      'checking_configured_jupyter',
      { configuredPath: '/opt/jupyter/bin/jupyter' },
      "Checking Jupyter path /opt/jupyter/bin/jupyter and the server login shell's PATH…",
      '正在检查 Jupyter 路径 /opt/jupyter/bin/jupyter，以及服务器登录 shell 的 PATH…'
    ],
    [
      'checking_server_path_jupyter',
      undefined,
      "Checking the server login shell's PATH for an existing Jupyter…",
      '正在检测服务器登录 shell 的 PATH 中已有的 Jupyter…'
    ],
    [
      'missing_jupyter_using_managed',
      { environmentRef: 'phi:jupyter@1' },
      'No usable Jupyter Server was found on the server (jupyter server and ipykernel are required). Using Phi managed environment phi:jupyter@1; first-time setup may take a few minutes.',
      '服务器上没有可用的 Jupyter Server（需要 jupyter server 与 ipykernel）；改用 Phi 受管环境 phi:jupyter@1，首次创建可能需要几分钟。'
    ],
    [
      'using_existing_jupyter',
      {
        jupyterPath: '/opt/jupyter/bin/jupyter',
        version: '2.14.2',
        pythonPath: '/opt/jupyter/bin/python'
      },
      'Using existing server Jupyter: /opt/jupyter/bin/jupyter (jupyter_server 2.14.2); kernel Python: /opt/jupyter/bin/python',
      '使用服务器已有的 Jupyter：/opt/jupyter/bin/jupyter（jupyter_server 2.14.2），kernel Python：/opt/jupyter/bin/python'
    ],
    [
      'using_managed_jupyter',
      { jupyterPath: '/runtime/envs/jupyter/bin/jupyter' },
      'Using Jupyter from the managed environment: /runtime/envs/jupyter/bin/jupyter',
      '使用受管环境中的 Jupyter：/runtime/envs/jupyter/bin/jupyter'
    ]
  ] as const
  const phaseCases = [
    ['preparing', undefined, 'Preparing to start', '准备启动'],
    [
      'connecting',
      { serverLabel: 'gpu-login' },
      'Connecting to gpu-login to prepare remote Jupyter',
      '连接 gpu-login，准备启动远程 Jupyter'
    ],
    ...adapterProgressCases,
    ['allocating_ports', undefined, 'Allocating remote ports', '分配远端端口'],
    [
      'starting_lease',
      undefined,
      'Starting Jupyter Server over SSH',
      '通过 SSH 启动 Jupyter Server'
    ],
    [
      'probing_through_tunnel',
      undefined,
      'Waiting for Jupyter over the SSH tunnel',
      '经 SSH 隧道等待 Jupyter 就绪'
    ],
    ['ready', undefined, 'Jupyter Server is ready', 'Jupyter Server 已就绪'],
    [
      'cleaning',
      undefined,
      'Cleaning up remote processes from this startup',
      '清理本次启动留下的远端进程'
    ],
    [
      'reconciling',
      undefined,
      'Checking whether the previous Jupyter process has exited',
      '确认旧 Jupyter 是否已退出'
    ],
    ['disconnected', undefined, 'SSH connection disconnected', 'SSH 连接已断开'],
    ['failed', undefined, 'Startup failed', '启动失败'],
    ['cancelled', undefined, 'Stopped', '已停止']
  ] as const
  const entryCases = [
    [
      'connecting',
      { serverLabel: 'gpu-login' },
      'Connecting to gpu-login to prepare remote Jupyter',
      '连接 gpu-login，准备启动远程 Jupyter'
    ],
    ...adapterProgressCases,
    ['allocating_ports', undefined, 'Allocating remote ports', '分配远端端口'],
    [
      'starting_lease',
      undefined,
      'Starting Jupyter Server over SSH',
      '通过 SSH 启动 Jupyter Server'
    ],
    [
      'probing_through_tunnel',
      undefined,
      'Waiting for Jupyter over the SSH tunnel',
      '经 SSH 隧道等待 Jupyter 就绪'
    ],
    ['ready', undefined, 'Jupyter Server is ready', 'Jupyter Server 已就绪'],
    [
      'cleaning',
      undefined,
      'Cleaning up remote processes from this startup',
      '清理本次启动留下的远端进程'
    ],
    [
      'reconciling',
      undefined,
      'Checking whether the previous Jupyter process has exited',
      '确认旧 Jupyter 是否已退出'
    ],
    ['disconnected', undefined, 'SSH connection disconnected', 'SSH 连接已断开'],
    ['startup_cancelled', undefined, 'Startup stopped', '已停止启动']
  ] as const

  try {
    for (const language of ['en', 'zh-CN'] as const) {
      setUiLanguage(language)
      for (const [phaseCode, phaseParams, english, chinese] of phaseCases) {
        assert.equal(
          remoteJupyterPhaseLabel({ phase: 'PHASE_FALLBACK', phaseCode, phaseParams }),
          language === 'en' ? english : chinese
        )
      }
      for (const [code, params, english, chinese] of entryCases) {
        assert.equal(
          remoteJupyterEntryLabel({
            at: '2026-09-27T10:00:00.000Z',
            kind: 'step',
            text: 'ENTRY_FALLBACK',
            code,
            params
          }),
          language === 'en' ? english : chinese
        )
      }
    }

    assert.equal(
      remoteJupyterPhaseLabel({ phase: 'missing code fallback' }),
      'missing code fallback'
    )
    assert.equal(
      remoteJupyterPhaseLabel({ phase: 'unknown code fallback', phaseCode: 'future_code' }),
      'unknown code fallback'
    )
    assert.equal(
      remoteJupyterEntryLabel({
        at: '2026-09-27T10:00:00.000Z',
        kind: 'step',
        text: 'unknown entry fallback',
        code: 'future_code'
      }),
      'unknown entry fallback'
    )
    assert.equal(
      remoteJupyterEntryLabel({
        at: '2026-09-27T10:00:00.000Z',
        kind: 'step',
        text: 'fallback with detail',
        code: 'starting_lease',
        params: { detail: 'server detail' }
      }),
      '通过 SSH 启动 Jupyter Server: server detail'
    )
    assert.equal(
      remoteJupyterEntryLabel({
        at: '2026-09-27T10:00:00.000Z',
        kind: 'output',
        text: 'RAW_SERVER_OUTPUT',
        code: 'ready'
      }),
      'RAW_SERVER_OUTPUT'
    )
  } finally {
    setUiLanguage('zh-CN')
  }
})

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme: createTheme() }, element))
}

test('remote Jupyter startups are jobs: running ones are active, finished ones are completed', () => {
  const running = { ...jupyterJob, state: 'running' as const, finishedAt: undefined }
  const result = selectBackgroundJobs(
    [],
    [],
    { finishedAfter: '2026-09-27T09:00:00.000Z' },
    [],
    [],
    [],
    [],
    [running, { ...jupyterJob, id: 'jup-0' }]
  )
  assert.deepEqual(
    result.active.map((item) => item.key),
    ['jupyter:jup-1']
  )
  assert.deepEqual(
    result.recent.map((item) => item.key),
    ['jupyter:jup-0']
  )
})

test('job groups collapse and expand with their count', () => {
  const props = {
    id: 'running',
    title: '运行中',
    count: 2,
    onToggle: () => undefined,
    children: 'rows'
  }
  const open = render(createElement(BackgroundJobGroup, { ...props, expanded: true }, 'rows'))
  const closed = render(createElement(BackgroundJobGroup, { ...props, expanded: false }, 'rows'))
  assert.match(open, /aria-expanded="true"/)
  assert.match(open, /运行中/)
  assert.match(open, />2</)
  assert.match(closed, /aria-expanded="false"/)
})

test('a job row opens its detail as a whole and no longer jumps to the conversation', () => {
  const [item] = selectBackgroundJobs([agent], []).active
  assert.ok(item)
  const markup = render(
    createElement(BackgroundJobRow, {
      item,
      busy: false,
      onOpen: () => undefined,
      onStop: () => undefined
    })
  )
  assert.match(markup, /role="button"/)
  assert.match(markup, /data-phi-background-job-icon="agent"/)
  assert.match(markup, /<img[^>]+src=/)
  assert.match(markup, /aria-label="查看 Wrapper 详情"/)
  assert.doesNotMatch(markup, /打开对话/)
  assert.doesNotMatch(markup, /派发子智能体/)
  assert.doesNotMatch(markup, />进行中</)
  assert.match(markup, /class="[^"]*phi-job-status-icon/)
  assert.match(markup, /class="[^"]*phi-job-hover-action/)
  assert.match(markup, /aria-label="停止 Wrapper"/)
  assert.match(markup, /height:40px/)
})

test('active and finished task cards retain the same fixed height', () => {
  const [active] = selectBackgroundJobs([agent], []).active
  const [finished] = selectBackgroundJobs(
    [{ ...agent, state: 'done', completedAt: '2026-09-27T10:01:00.000Z' }],
    []
  ).recent
  assert.ok(active && finished)
  for (const item of [active, finished]) {
    const markup = render(
      createElement(BackgroundJobRow, {
        item,
        busy: false,
        onOpen: () => undefined,
        onStop: () => undefined
      })
    )
    assert.match(markup, /height:40px/)
  }
})

test('Jupyter job cards use the current Phi material icon', () => {
  const markup = render(createElement(BackgroundJobIcon, { kind: 'jupyter' }))
  assert.match(markup, /data-phi-material-icon="jupyter"/)
})

test('a flat wrapper step row shows its step title and workflow name subtitle, and busy stop uses aria-disabled', () => {
  const [job] = selectBackgroundJobs(
    [],
    [
      wrapper({
        runId: 'wrun_fastqc',
        origin: 'composition',
        executor: 'slurm',
        remote: { host: 'GPU', runDir: '/remote/run' },
        wrapper: {
          canonicalId: 'nf-core/modules/fastqc',
          namespace: 'nf-core/modules',
          shortId: 'fastqc',
          version: '1.0.0'
        },
        workflow: { id: 'rna-1', name: 'Paired-end RNA-seq', step: '1_fastqc', totalSteps: 4 }
      })
    ]
  ).active
  assert.ok(job)
  const markup = render(
    createElement(BackgroundJobRow, {
      item: job,
      busy: true,
      onOpen: () => undefined,
      onStop: () => undefined
    })
  )
  assert.match(markup, /1_fastqc/)
  assert.match(markup, /Paired-end RNA-seq/)
  assert.doesNotMatch(markup, /运行 Wrapper/)
  assert.match(markup, /aria-disabled="true"/)
  assert.doesNotMatch(markup, /disabled=""/)
  assert.match(markup, /height:40px/)
})

test('needsFastPoll polls agentJobs for active foreground runs as well as background runs', () => {
  const fgAgent: BackgroundAgentJob = {
    ...agent,
    background: false,
    canControl: true,
    state: 'running'
  }
  const fakeApi = { onAgentEvent: () => () => undefined } as unknown as Window['api']
  const emptyData = {
    agentJobs: [fgAgent],
    shellJobs: [],
    wrapperRuns: [],
    environmentBuilds: [],
    connectorJobs: [],
    uploadJobs: [],
    jupyterJobs: [],
    notebookAiJobs: [],
    pluginInstallJobs: [],
    resourceUninstallJobs: []
  }
  assert.equal(needsFastPoll('agentJobs', fakeApi, emptyData), true)
  assert.equal(
    needsFastPoll('agentJobs', fakeApi, {
      ...emptyData,
      agentJobs: [{ ...fgAgent, state: 'done' }]
    }),
    false
  )
})

test('animated list starts new cards at the reference zero scale', () => {
  const markup = render(
    createElement(
      AnimatedList,
      { animateInitial: true } as ComponentProps<typeof AnimatedList>,
      createElement(
        AnimatedListItem,
        { enterDelayMs: 65 } as ComponentProps<typeof AnimatedListItem>,
        'Task'
      )
    )
  )
  assert.match(markup, /opacity:0;transform:scale\(0\)/)
})

function descendants(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(descendants)
  if (!isValidElement(node)) return []
  return [node, ...descendants((node.props as { children?: ReactNode }).children)]
}

test('arrival animation host stays mounted before the first new task', () => {
  const markup = render(
    createElement(BackgroundJobArrivalNotice, {
      onOpen: () => undefined
    })
  )
  assert.match(markup, /data-phi-background-job-arrivals="floating"/)
})

test('an arrival card dismisses from its close button without opening the task', () => {
  const item = groupBackgroundJobs(selectBackgroundJobs([agent], []).active)[0]
  assert.ok(item)
  let opened = 0
  let dismissed = 0
  const tree = componentTree(() =>
    ArrivalCard({
      item,
      phase: 'added',
      onOpen: () => {
        opened += 1
      },
      onDismiss: () => {
        dismissed += 1
      }
    })
  )
  const elements = descendants(tree)
  const close = elements.find(
    (element) =>
      element.type === IconButton &&
      (element.props as { 'aria-label'?: string })['aria-label'] === jobsCopy.close
  )
  const openButton = elements.find((element) => element.type === ButtonBase)
  assert.ok(close)
  assert.ok(openButton)
  // The close action must not be nested inside the card-wide button.
  assert.ok(!descendants(openButton).includes(close))

  ;(close.props as { onClick: () => void }).onClick()
  assert.equal(dismissed, 1)
  assert.equal(opened, 0)
})

test('starting remote Jupyter does not open the jobs panel automatically', () => {
  const appSource = readFileSync(resolve('src/renderer/src/App.tsx'), 'utf8')
  const startRuntime =
    appSource
      .split('const handleStartSidebarRuntime = useCallback(')[1]
      ?.split('const handleStopSidebarRuntime')[0] ??
    appSource.split('onStartRuntime={(cwd) => {')[1]?.split('onOpenRuntimeStartLog=')[0]
  assert.ok(startRuntime)
  assert.doesNotMatch(startRuntime, /onOpenJupyterStartLog|onOpenBackgroundJobs/)
})

test('a failed Jupyter startup shows its error and full startup log inside the panel', () => {
  const [item] = selectBackgroundJobs([], [], {}, [], [], [], [], [jupyterJob]).recent
  assert.ok(item)
  const markup = render(
    createElement(BackgroundJobDetail, {
      item,
      nowMs: Date.parse('2026-09-27T10:02:00.000Z'),
      busy: false,
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined
    })
  )
  assert.match(markup, /aria-label="返回任务列表"/)
  assert.match(markup, /aria-label="复制详情"/)
  assert.match(markup, /data-phi-job-detail-status="error"/)
  assert.match(markup, /aria-label="启动失败"/)
  assert.doesNotMatch(markup, />状态</)
  assert.match(markup, /启动 Jupyter Server · GPU/)
  assert.match(markup, /Remote Jupyter was not ready after 3 attempts: the process exited early/)
  assert.match(markup, /data-phi-jupyter-start-log/)
  assert.match(markup, /max-height:480px/)
  assert.match(markup, /No module named jupyter_server/)
  assert.match(markup, /gpu-login/)
})

test('Jupyter log following scrolls its viewport without invoking ancestor scrolling', () => {
  const viewport = {
    scrollTop: 0,
    scrollHeight: 840,
    scrollIntoView: (): never => {
      throw new Error('scrollIntoView would move the outer pane')
    }
  }
  scrollJupyterLogToEnd(viewport)
  assert.equal(viewport.scrollTop, 840)
})

test('agent job details keep an explicit button to open the conversation', () => {
  const [item] = selectBackgroundJobs([agent], []).active
  assert.ok(item)
  const markup = render(
    createElement(BackgroundJobDetail, {
      item,
      nowMs: Date.parse('2026-09-27T10:00:05.000Z'),
      busy: false,
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined
    })
  )
  assert.match(markup, /Run quality control/)
  assert.match(markup, /打开对话/)
  assert.match(markup, /停止这个 Agent/)
})

test('agent job details show Open step/agent session, hide redundant Open conversation on active session, and scroll activity stream', () => {
  setUiLanguage('zh-CN')
  const longLastStep = `bash ${'echo sample_qc_line; '.repeat(14)}`
  const planStepJob: BackgroundAgentJob = {
    ...agent,
    agentName: 'PlanStep',
    lastStep: longLastStep
  }
  const [planItem] = selectBackgroundJobs([planStepJob], []).active
  assert.ok(planItem)

  // When already viewing the parent conversation, Open conversation is hidden and Open step session is primary.
  const activeMarkup = render(
    createElement(BackgroundJobDetail, {
      item: planItem,
      nowMs: Date.parse('2026-09-27T10:00:05.000Z'),
      busy: false,
      currentSessionPath: planStepJob.sessionPath,
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined,
      onOpenAgentJobSession: () => undefined
    })
  )
  assert.match(activeMarkup, /aria-label="查看步骤会话"/)
  assert.doesNotMatch(activeMarkup, /打开对话/)
  assert.match(activeMarkup, /data-phi-job-activity-stream="true"/)
  assert.match(activeMarkup, /role="log"/)
  assert.match(activeMarkup, /overflow-y:auto/)
  assert.ok(activeMarkup.includes(longLastStep))

  // Regular subagents use Open agent session; when viewing a different session, Open conversation also appears inline.
  const [regularItem] = selectBackgroundJobs([agent], []).active
  assert.ok(regularItem)
  setUiLanguage('en')
  const otherSessionMarkup = render(
    createElement(BackgroundJobDetail, {
      item: regularItem,
      nowMs: Date.parse('2026-09-27T10:00:05.000Z'),
      busy: false,
      currentSessionPath: 'phi-session:other-session',
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined,
      onOpenAgentJobSession: () => undefined
    })
  )
  assert.match(otherSessionMarkup, /aria-label="Open agent session"/)
  assert.match(otherSessionMarkup, /aria-label="Open conversation"/)

  // Non-agent jobs (e.g. background shell commands) omit redundant disabled Current conversation placeholders when active.
  const shell: BackgroundShellJob = {
    agentSessionId: 'runtime-1',
    jobId: 'bg_9',
    sessionId: 'session-1',
    sessionPath: 'phi-session:session-1',
    sessionTitle: 'Analyze samples',
    command: 'sleep 10',
    state: 'running',
    startedAt: '2026-09-27T10:02:00.000Z'
  }
  const [shellItem] = selectBackgroundJobs([], [], {}, [shell]).active
  assert.ok(shellItem)
  const activeShellMarkup = render(
    createElement(BackgroundJobDetail, {
      item: shellItem,
      nowMs: Date.parse('2026-09-27T10:02:05.000Z'),
      busy: false,
      currentSessionPath: shell.sessionPath,
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined
    })
  )
  assert.doesNotMatch(activeShellMarkup, /Current conversation/)
  assert.doesNotMatch(activeShellMarkup, /Open conversation/)
  assert.match(activeShellMarkup, /data-phi-job-activity-stream="true"/)
  setUiLanguage('zh-CN')
})

test('agent task sanitization strips host execution context and internal phi tags, and detail streams live steps', () => {
  setUiLanguage('zh-CN')
  const injectedAgent: BackgroundAgentJob = {
    ...agent,
    task: 'Phi execution context: - Current project working directory (cwd): /tmp/phi - Treat input/data paths outside cwd as read-only.\n\n<phi_capabilities>hidden</phi_capabilities>Analyze QC report for sample A',
    recentSteps: [
      { at: '2026-09-27T10:00:01.000Z', label: 'read fastqc_data.txt', status: 'completed' },
      { at: '2026-09-27T10:00:04.000Z', label: 'wrapper_wait wrun_1', status: 'running' }
    ]
  }
  const [agentItem] = selectBackgroundJobs([injectedAgent], []).active
  assert.ok(agentItem)
  const agentMarkup = render(
    createElement(BackgroundJobDetail, {
      item: agentItem,
      nowMs: Date.parse('2026-09-27T10:00:05.000Z'),
      busy: false,
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined
    })
  )
  assert.doesNotMatch(agentMarkup, /Phi execution context/)
  assert.doesNotMatch(agentMarkup, /phi_capabilities/)
  assert.match(agentMarkup, /Analyze QC report for sample A/)
  assert.match(agentMarkup, /read fastqc_data\.txt/)
  assert.match(agentMarkup, /wrapper_wait wrun_1/)
  assert.doesNotMatch(agentMarkup, />状态</)

  // Environment build with live entries renders phase timeline in JobActivityStream
  const envBuild = environment({
    phase: 'create',
    entries: [
      {
        at: '2026-09-27T10:00:00.000Z',
        phase: 'check',
        message: 'checking env-1',
        status: 'completed'
      },
      {
        at: '2026-09-27T10:00:05.000Z',
        phase: 'create',
        message: 'downloading packages',
        status: 'running'
      }
    ]
  })
  const [envItem] = selectBackgroundJobs([], [], {}, [], [envBuild]).active
  assert.ok(envItem)
  const envMarkup = render(
    createElement(BackgroundJobDetail, {
      item: envItem,
      nowMs: Date.parse('2026-09-27T10:00:08.000Z'),
      busy: false,
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined
    })
  )
  assert.match(envMarkup, /data-phi-job-activity-stream="true"/)
  assert.match(envMarkup, /检查/)
  assert.match(envMarkup, /下载安装包/)
  assert.match(envMarkup, /role="progressbar"/)

  // Wrapper run renders inline Wrapper link, step list, and header conversation action when conversation field is absent
  const [wrapItem] = selectBackgroundJobs(
    [],
    [
      wrapper({
        sessionPath: 'phi-session:session-1',
        steps: [
          { id: 'qc', label: 'FastQC' },
          { id: 'multiqc', label: 'MultiQC' }
        ],
        stepStates: { qc: 'completed', multiqc: 'running' }
      })
    ]
  ).active
  assert.ok(wrapItem)
  const wrapMarkup = render(
    createElement(BackgroundJobDetail, {
      item: wrapItem,
      nowMs: Date.parse('2026-09-27T10:01:05.000Z'),
      busy: false,
      currentSessionPath: 'phi-session:other',
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined,
      onOpenWrapper: () => undefined
    })
  )
  assert.match(wrapMarkup, /aria-label="打开 Wrapper"/)
  assert.match(wrapMarkup, /aria-label="打开对话"/)
  assert.match(wrapMarkup, /FastQC/)
  assert.match(wrapMarkup, /MultiQC/)
})

test('categorizeBackgroundJobs groups by task type, sorts running -> error -> completed, and sets default expansion', () => {
  const runningAgent: BackgroundAgentJob = {
    ...agent,
    agentSessionId: 'rt-1',
    agentRunId: 'agent-run-1',
    agentName: 'BioInfo',
    task: 'Inspect QC',
    state: 'running',
    background: true,
    startedAt: '2026-09-27T10:01:00.000Z'
  }
  const failedAgent: BackgroundAgentJob = {
    ...runningAgent,
    agentRunId: 'agent-run-2',
    state: 'error',
    startedAt: '2026-09-27T10:02:00.000Z',
    completedAt: '2026-09-27T10:02:30.000Z',
    summary: 'boom'
  }
  const completedAgent: BackgroundAgentJob = {
    ...runningAgent,
    agentRunId: 'agent-run-3',
    state: 'done',
    startedAt: '2026-09-27T10:03:00.000Z',
    completedAt: '2026-09-27T10:03:30.000Z'
  }
  const completedWrapper: WrapperRun = wrapper({
    runId: 'wrap-1',
    state: 'completed',
    createdAt: '2026-09-27T10:00:00.000Z',
    updatedAt: '2026-09-27T10:00:10.000Z',
    completedAt: '2026-09-27T10:00:10.000Z'
  })
  const failedBuild: EnvironmentBuild = {
    envId: 'env-1',
    ref: 'phi:bio@1',
    state: 'failed',
    phase: 'failed',
    progress: { packagesDone: 0, packages: 5 },
    startedAt: '2026-09-27T09:59:00.000Z',
    updatedAt: '2026-09-27T09:59:30.000Z',
    error: 'Network timeout'
  }

  const jobs = selectBackgroundJobs(
    [runningAgent, failedAgent, completedAgent],
    [completedWrapper],
    {},
    [],
    [failedBuild]
  )
  const display = [...jobs.active, ...jobs.recent].map((job) => ({
    kind: 'job' as const,
    key: job.key,
    active: job.active,
    timestamp: job.timestamp,
    job
  }))
  const sections = categorizeBackgroundJobs(display, 'downloading')

  // compute category is omitted because there are no shell/jupyter/notebook jobs
  assert.deepEqual(
    sections.map((s) => s.id),
    ['subagents', 'workflows', 'system']
  )

  const subagents = sections[0]
  assert.equal(subagents.runningCount, 1)
  assert.equal(subagents.errorCount, 1)
  assert.equal(subagents.completedCount, 1)
  assert.equal(subagents.defaultExpanded, true)
  // Running first, then error, then completed despite newer timestamps
  assert.deepEqual(
    subagents.items.map((item) => item.key),
    ['agent:rt-1:agent-run-1', 'agent:rt-1:agent-run-2', 'agent:rt-1:agent-run-3']
  )

  // Purely completed workflows group defaults to collapsed
  const workflows = sections[1]
  assert.equal(workflows.runningCount, 0)
  assert.equal(workflows.errorCount, 0)
  assert.equal(workflows.completedCount, 1)
  assert.equal(workflows.defaultExpanded, false)

  // System group includes both failed environment build and downloading app update
  const system = sections[2]
  assert.equal(system.includeAppUpdate, true)
  assert.equal(system.runningCount, 1)
  assert.equal(system.errorCount, 1)
  assert.equal(system.totalCount, 2)
  assert.equal(system.defaultExpanded, true)

  // Live localization switches category titles cleanly
  setUiLanguage('en')
  assert.equal(backgroundJobCategoryTitle('subagents'), 'Subagents')
  assert.equal(backgroundJobCategoryTitle('workflows'), 'Workflows & Wrappers')
  assert.equal(backgroundJobCategoryTitle('shell'), 'Bash & Scripts')
  assert.equal(backgroundJobCategoryTitle('compute'), 'Notebook & Jupyter')
  assert.equal(backgroundJobCategoryTitle('system'), 'System & Updates')
  setUiLanguage('zh-CN')
  assert.equal(backgroundJobCategoryTitle('subagents'), '子智能体')
  assert.equal(backgroundJobCategoryTitle('workflows'), '流程与工具')
  assert.equal(backgroundJobCategoryTitle('shell'), '后台命令与脚本')
  assert.equal(backgroundJobCategoryTitle('compute'), '笔记本与 Jupyter')
  assert.equal(backgroundJobCategoryTitle('system'), '系统与环境')

  // Distinct visual state attributes render on BackgroundJobRow
  const runningHtml = render(
    createElement(BackgroundJobRow, {
      item: subagents.items[0].kind === 'job' ? subagents.items[0].job : jobs.active[0],
      busy: false,
      onOpen: () => undefined,
      onStop: () => undefined
    })
  )
  const failedHtml = render(
    createElement(BackgroundJobRow, {
      item: subagents.items[1].kind === 'job' ? subagents.items[1].job : jobs.recent[0],
      busy: false,
      onOpen: () => undefined,
      onStop: () => undefined
    })
  )
  const completedHtml = render(
    createElement(BackgroundJobRow, {
      item: subagents.items[2].kind === 'job' ? subagents.items[2].job : jobs.recent[1],
      busy: false,
      onOpen: () => undefined,
      onStop: () => undefined
    })
  )
  assert.match(runningHtml, /data-phi-background-job-state="running"/)
  assert.match(failedHtml, /data-phi-background-job-state="error"/)
  assert.match(failedHtml, /text-decoration:line-through/)
  assert.match(completedHtml, /data-phi-background-job-state="completed"/)
})

test('categorizeBackgroundJobs separates cancelled count on flat jobs', () => {
  const cancelledShell: BackgroundShellJob = {
    agentSessionId: 'rt-1',
    jobId: 'shell-cancel-1',
    sessionId: 's-1',
    sessionPath: 'phi-session:s-1',
    sessionTitle: 'Shell',
    command: 'sleep 100',
    state: 'cancelled',
    startedAt: '2026-09-27T10:00:00.000Z',
    completedAt: '2026-09-27T10:00:10.000Z'
  }
  const workflowStepDone = wrapper({
    runId: 'wf-step-1',
    workflow: { id: 'wf-1', name: 'RNA-seq', step: 'QC', totalSteps: 2 },
    state: 'completed',
    createdAt: '2026-09-27T10:00:00.000Z',
    updatedAt: '2026-09-27T10:00:10.000Z',
    completedAt: '2026-09-27T10:00:10.000Z'
  })
  const workflowStepCancelled = wrapper({
    runId: 'wf-step-2',
    workflow: { id: 'wf-1', name: 'RNA-seq', step: 'Quant', totalSteps: 2 },
    state: 'cancelled',
    createdAt: '2026-09-27T10:00:00.000Z',
    updatedAt: '2026-09-27T10:00:20.000Z',
    completedAt: '2026-09-27T10:00:20.000Z'
  })

  const jobs = selectBackgroundJobs([], [workflowStepDone, workflowStepCancelled], {}, [
    cancelledShell
  ])
  const display = [...jobs.active, ...jobs.recent].map((job) => ({
    kind: 'job' as const,
    key: job.key,
    active: job.active,
    timestamp: job.timestamp,
    job
  }))
  const sections = categorizeBackgroundJobs(display)

  const workflows = sections.find((section) => section.id === 'workflows')
  assert.ok(workflows)
  assert.equal(workflows.completedCount, 1)
  assert.equal(workflows.cancelledCount, 1)
  assert.equal(workflows.defaultExpanded, false)

  const shell = sections.find((section) => section.id === 'shell')
  assert.ok(shell)
  assert.equal(shell.completedCount, 0)
  assert.equal(shell.cancelledCount, 1)
  assert.equal(shell.defaultExpanded, false)
  assert.equal(
    sections.find((section) => section.id === 'compute'),
    undefined
  )
})

test('persisted MCP install history preserves MCP operation and detail label', () => {
  const mcpJob = {
    id: 'plugin-install-mcp-1',
    pluginId: 'pubmed',
    packageType: 'mcp' as const,
    title: 'PubMed',
    version: '2.0.0',
    action: 'install' as const,
    state: 'succeeded' as const,
    startedAt: '2026-12-15T10:00:00.000Z',
    finishedAt: '2026-12-15T10:00:05.000Z'
  }
  const live = selectBackgroundJobs([], [], {}, [], [], [], [], [], [], [mcpJob])
  const liveItem = live.recent[0]
  assert.ok(liveItem)
  assert.equal(liveItem.key, 'plugin:mcp:pubmed')

  const history = new BackgroundJobHistory(null)
  history.observe([liveItem])
  const restored = history.select({ active: [], recent: [] }).recent[0]
  assert.ok(restored)
  assert.equal(restored.kind, 'history')
  assert.match(jobOperation(restored), /MCP/)
  const fields = jobDetailFields(restored, Date.parse('2026-12-15T10:01:00.000Z'))
  assert.ok(
    fields.some((field) => field.label === 'MCP' && field.value === 'PubMed'),
    `expected MCP field label in restored history, got ${JSON.stringify(fields)}`
  )
})

test('stripDelegatedTaskContext removes Phi execution context prefix from subagent job subtitles and details', () => {
  const wrapped = [
    'Phi execution context:',
    '- Current project working directory (cwd): /tmp/project',
    '- All generated files must stay under this cwd so Phi can preview and open them.',
    '',
    'Delegated task:',
    'Draw a publication-quality volcano plot from ./data/deg_results.csv'
  ].join('\n')
  assert.equal(
    stripDelegatedTaskContext(wrapped),
    'Draw a publication-quality volcano plot from ./data/deg_results.csv'
  )
  assert.equal(
    stripDelegatedTaskContext(
      'Phi execution context:\n- Current project working directory (cwd): /tmp/truncated-only'
    ),
    ''
  )
  assert.equal(stripDelegatedTaskContext('Plain delegated task'), 'Plain delegated task')

  const item = selectBackgroundJobs([{ ...agent, task: wrapped }], []).active[0]
  assert.ok(item)
  assert.equal(
    jobSubtitle(item),
    'Draw a publication-quality volcano plot from ./data/deg_results.csv'
  )
  const fields = jobDetailFields(item, Date.parse('2026-12-15T10:01:00.000Z'))
  assert.ok(
    fields.some(
      (field) =>
        field.value === 'Draw a publication-quality volcano plot from ./data/deg_results.csv'
    )
  )
  assert.ok(!fields.some((field) => field.value.includes('Phi execution context:')))

  // Persisted legacy history snapshot containing an already-truncated Phi execution context prefix
  const legacyHistoryItem = {
    kind: 'history' as const,
    key: 'agent:legacy-1:run-1',
    active: false,
    startedAt: Date.parse('2026-12-15T09:00:00.000Z'),
    finishedAt: Date.parse('2026-12-15T09:01:00.000Z'),
    snapshot: {
      key: 'agent:legacy-1:run-1',
      sourceKind: 'agent' as const,
      title: 'Visualization',
      startedAt: Date.parse('2026-12-15T09:00:00.000Z'),
      finishedAt: Date.parse('2026-12-15T09:01:00.000Z'),
      status: { tone: 'done' as const, label: '已完成' },
      fields: [
        { label: '对话', value: '绘制火山图' },
        {
          label: '任务',
          value: 'Phi execution context:\n- Current project working directory (cwd): /tmp/old'
        }
      ]
    }
  }
  assert.equal(jobSubtitle(legacyHistoryItem), '')
  const legacyFields = jobDetailFields(legacyHistoryItem, Date.parse('2026-12-15T10:01:00.000Z'))
  assert.ok(!legacyFields.some((field) => field.value.includes('Phi execution context:')))
})

test('BackgroundJobsStore keeps fast-polling agentJobs when agent_execution_started arrives before registry.start()', async () => {
  let nowMs = Date.parse('2026-12-15T10:00:00.000Z')
  const ticker = {
    now: () => nowMs,
    subscribe: () => () => undefined
  }
  let agentEventHandler: ((event: Record<string, unknown>) => void) | undefined
  let pollTick: (() => void) | undefined
  let listAgentJobsCalls = 0
  let currentAgentJobs: BackgroundAgentJob[] = []

  const fakeApi = {
    listAgentJobs: async () => {
      listAgentJobsCalls += 1
      return currentAgentJobs
    },
    listBackgroundShellJobs: async () => [],
    listWrapperRuns: async () => [],
    listEnvironmentBuilds: async () => [],
    listMcpConnectorSetups: async () => [],
    listRemoteProjectUploads: async () => [],
    listRemoteJupyterJobs: async () => [],
    listNotebookAiJobs: async () => [],
    listPluginInstallJobs: async () => [],
    onAgentEvent: (handler: (event: Record<string, unknown>) => void) => {
      agentEventHandler = handler
      return () => {
        agentEventHandler = undefined
      }
    }
  } as unknown as Window['api']

  const store = new BackgroundJobsStore({
    ticker,
    getApi: () => fakeApi,
    setInterval: (cb) => {
      pollTick = cb
      return 1 as unknown as ReturnType<typeof globalThis.setInterval>
    },
    clearInterval: () => {
      pollTick = undefined
    }
  })

  const release = store.retain()
  try {
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(listAgentJobsCalls, 1)
    assert.equal(store.getSnapshot().jobs.active.length, 0)

    // 1. agent_execution_started fires before registry.start() populates listAgentJobs().
    agentEventHandler?.({ type: 'agent_execution_started', toolCallId: 'call-viz-1' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(listAgentJobsCalls, 2)
    assert.equal(store.getSnapshot().jobs.active.length, 0)

    // 2. Registry finishes starting the subagent; the next 2s poll must still run and pick it up.
    nowMs += 2000
    currentAgentJobs = [
      {
        ...agent,
        agentRunId: 'viz-run-1',
        agentName: 'Visualization',
        toolCallId: 'call-viz-1',
        background: false,
        state: 'running'
      }
    ]
    pollTick?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(listAgentJobsCalls, 3)
    assert.deepEqual(
      store.getSnapshot().jobs.active.map((item) => item.key),
      ['agent:runtime-1:viz-run-1']
    )

    // 3. Once the subagent completes, polling stops.
    currentAgentJobs = [
      {
        ...currentAgentJobs[0]!,
        state: 'done',
        completedAt: '2026-12-15T10:00:10.000Z'
      }
    ]
    agentEventHandler?.({ type: 'agent_execution_completed', toolCallId: 'call-viz-1' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const callsAfterComplete = listAgentJobsCalls
    nowMs += 2000
    pollTick?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(listAgentJobsCalls, callsAfterComplete)
  } finally {
    release()
  }
})

test('sanitizeAgentTaskText strips tool.ts Delegated task heading, single-line fallback, and truncated boilerplate', () => {
  assert.equal(
    sanitizeAgentTaskText(
      'Phi execution context:\n- Current project working directory (cwd): /tmp/phi\n- Treat input/data paths outside cwd as read-only.\n\nDelegated task:\nRun fastqc on sample_A.fastq.gz'
    ),
    'Run fastqc on sample_A.fastq.gz'
  )
  assert.equal(
    sanitizeAgentTaskText(
      'Phi execution context: - cwd: /tmp/phi Delegated task: Inspect MultiQC summary'
    ),
    'Inspect MultiQC summary'
  )
  assert.equal(
    sanitizeAgentTaskText(
      'Phi execution context: - Current project working directory (cwd): /tmp/phi - Treat input/data paths outside cwd as read-only. Do not create sibling'
    ),
    ''
  )
})

test('detail view uses locale-aware label widths and cancelled status for cancelled agent and environment entries', () => {
  try {
    const cancelledAgent: BackgroundAgentJob = {
      ...agent,
      state: 'cancelled',
      completedAt: '2026-09-27T10:01:00.000Z',
      recentSteps: [
        { at: '2026-09-27T10:00:01.000Z', label: 'read sample.csv', status: 'completed' },
        { at: '2026-09-27T10:00:10.000Z', label: 'wrapper_wait wrun_1', status: 'cancelled' }
      ]
    }
    const [agentItem] = selectBackgroundJobs([cancelledAgent], []).recent
    assert.ok(agentItem)
    setUiLanguage('en')
    const enMarkup = render(
      createElement(BackgroundJobDetail, {
        item: agentItem,
        nowMs: Date.parse('2026-09-27T10:02:00.000Z'),
        busy: false,
        onBack: () => undefined,
        onStop: () => undefined,
        onOpenSession: () => undefined
      })
    )
    assert.match(enMarkup, /grid-template-columns:96px minmax\(0, 1fr\)/)
    assert.match(enMarkup, /title="Conversation"/)
    assert.match(enMarkup, /data-phi-job-activity-status="cancelled"/)

    const cancelledBuild = environment({
      state: 'cancelled',
      phase: 'cancelled',
      finishedAt: '2026-09-27T10:01:00.000Z',
      entries: [
        {
          at: '2026-09-27T10:00:00.000Z',
          phase: 'check',
          message: 'preparing',
          status: 'completed'
        },
        {
          at: '2026-09-27T10:00:05.000Z',
          phase: 'create',
          message: 'downloading',
          status: 'cancelled'
        },
        {
          at: '2026-09-27T10:01:00.000Z',
          phase: 'cancelled',
          message: 'environment build cancelled',
          status: 'cancelled'
        }
      ]
    })
    const [envItem] = selectBackgroundJobs([], [], {}, [], [cancelledBuild]).recent
    assert.ok(envItem)
    setUiLanguage('zh-CN')
    const zhMarkup = render(
      createElement(BackgroundJobDetail, {
        item: envItem,
        nowMs: Date.parse('2026-09-27T10:02:00.000Z'),
        busy: false,
        onBack: () => undefined,
        onStop: () => undefined,
        onOpenSession: () => undefined
      })
    )
    assert.match(zhMarkup, /grid-template-columns:68px minmax\(0, 1fr\)/)
    assert.match(zhMarkup, /data-phi-job-activity-status="cancelled"/)
    assert.doesNotMatch(zhMarkup, /data-phi-job-activity-status="failed"/)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('job group header shows total breakdown in tooltip and only renders running/error pills inline', () => {
  try {
    const mixedSection = {
      id: 'system' as const,
      items: [],
      includeAppUpdate: false,
      totalCount: 5,
      runningCount: 1,
      errorCount: 1,
      completedCount: 2,
      cancelledCount: 1,
      defaultExpanded: true
    }
    setUiLanguage('zh-CN')
    const markup = render(
      createElement(
        BackgroundJobGroup,
        {
          id: 'system',
          title: '系统与环境',
          icon: createElement(CategoryGroupIcon, { categoryId: 'system' }),
          count: 5,
          countTooltip: backgroundJobCategoryBreakdown(mixedSection),
          expanded: true,
          onToggle: () => undefined,
          summary: createElement(CategorySummaryBadges, { section: mixedSection })
        },
        'rows'
      )
    )
    assert.match(markup, /min-height:44px/)
    assert.match(markup, /data-phi-job-group-icon="system"/)
    assert.match(markup, /data-phi-job-group-total="5"[\s\S]*?>5</)
    assert.match(markup, /aria-label="1 运行中 · 1 失败 · 2 完成 · 1 已取消"/)
    assert.match(markup, /data-phi-job-group-status="running"/)
    assert.match(markup, /data-phi-job-group-status="error"/)
    assert.doesNotMatch(markup, /data-phi-job-group-status="completed"/)
    assert.doesNotMatch(markup, /data-phi-job-group-status="cancelled"/)
    assert.match(markup, /aria-label="1 运行中"/)
    assert.match(markup, /aria-label="1 失败"/)
    assert.doesNotMatch(markup, />1 失败</)

    const finishedOnlyMarkup = render(
      createElement(CategorySummaryBadges, {
        section: { ...mixedSection, runningCount: 0, errorCount: 0 }
      })
    )
    assert.equal(finishedOnlyMarkup, '')

    setUiLanguage('en')
    const enSection = { ...mixedSection, id: 'workflows' as const, defaultExpanded: false }
    const enMarkup = render(
      createElement(
        BackgroundJobGroup,
        {
          id: 'workflows',
          title: 'Workflows & Wrappers',
          count: 5,
          countTooltip: backgroundJobCategoryBreakdown(enSection),
          expanded: false,
          onToggle: () => undefined,
          summary: createElement(CategorySummaryBadges, { section: enSection })
        },
        'rows'
      )
    )
    assert.match(enMarkup, /title="Workflows &amp; Wrappers"/)
    assert.match(enMarkup, /aria-label="1 running · 1 failed · 2 done · 1 cancelled"/)
    assert.match(enMarkup, /aria-label="1 running"/)
    assert.match(enMarkup, /aria-label="1 failed"/)
    assert.doesNotMatch(enMarkup, /data-phi-job-group-status="completed"/)
    assert.doesNotMatch(enMarkup, /data-phi-job-group-status="cancelled"/)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('BackgroundJobDetail renders shell title by script/command name, scrolls command horizontally, and shows only output in activity', () => {
  try {
    setUiLanguage('zh-CN')
    const longCommand = 'for f in data/fastq/*/*.fastq.gz; do gzip -t "$f"; done'
    const [shellItem] = selectBackgroundJobs([], [], {}, [
      {
        agentSessionId: 'agent-1',
        jobId: 'bg_1',
        sessionId: 'sess-1',
        sessionPath: 'phi-session:sess-1',
        sessionTitle: '新对话',
        command: longCommand,
        state: 'running',
        startedAt: '2026-12-16T07:20:51.000Z'
      }
    ]).active
    assert.ok(shellItem)
    const markup = render(
      createElement(BackgroundJobDetail, {
        item: shellItem,
        nowMs: Date.parse('2026-12-16T07:21:20.000Z'),
        busy: false,
        onBack: () => undefined,
        onStop: () => undefined,
        onOpenSession: () => undefined
      })
    )
    const occurrences = markup.split('data/fastq/*/*.fastq.gz').length - 1
    assert.equal(occurrences, 1, `Expected shell command once in detail view, got ${occurrences}`)
    assert.match(markup, />Shell 脚本</)
    assert.doesNotMatch(markup, /运行后台命令/)
    assert.doesNotMatch(markup, /开始运行/)
    assert.match(markup, /overflow-x:auto/)
    assert.match(markup, /white-space:pre/)

    const [pyItem] = selectBackgroundJobs([], [], {}, [
      {
        agentSessionId: 'agent-1',
        jobId: 'bg_2',
        sessionId: 'sess-1',
        sessionPath: 'phi-session:sess-1',
        sessionTitle: '新对话',
        command: '/cluster/facility/yzhang/miniconda3/bin/python3 /work/run_py_pipeline.py',
        state: 'running',
        startedAt: '2026-12-16T07:20:51.000Z',
        output: 'Epoch 1/10 loss=0.42\nEpoch 2/10 loss=0.31'
      }
    ]).active
    assert.ok(pyItem)
    const pyMarkup = render(
      createElement(BackgroundJobDetail, {
        item: pyItem,
        nowMs: Date.parse('2026-12-16T07:21:20.000Z'),
        busy: false,
        onBack: () => undefined,
        onStop: () => undefined,
        onOpenSession: () => undefined
      })
    )
    assert.match(pyMarkup, /python3 · run_py_pipeline\.py/)
    assert.match(pyMarkup, /Epoch 1\/10 loss=0\.42/)
    assert.doesNotMatch(pyMarkup, /开始运行/)

    const [clusterItem] = selectBackgroundJobs([], [], {}, [
      {
        agentSessionId: 'agent-1',
        jobId: 'cluster:slurm:220961',
        sessionId: 'sess-1',
        sessionPath: 'phi-session:sess-1',
        sessionTitle: '新对话',
        command: 'sbatch --parsable /work/submit_slurm.sh',
        state: 'running',
        startedAt: '2026-12-16T07:20:51.000Z'
      }
    ]).active
    assert.ok(clusterItem)
    const clusterMarkup = render(
      createElement(BackgroundJobDetail, {
        item: clusterItem,
        nowMs: Date.parse('2026-12-16T07:21:20.000Z'),
        busy: false,
        onBack: () => undefined,
        onStop: () => undefined,
        onOpenSession: () => undefined
      })
    )
    assert.match(clusterMarkup, /SLURM #220961 · submit_slurm\.sh/)
    assert.doesNotMatch(clusterMarkup, /运行后台命令/)
    assert.equal(clusterMarkup.split('sbatch --parsable /work/submit_slurm.sh').length - 1, 1)

    // Preamble stripping, combined short flags, wrapper value flags, and scheduler value flags.
    const edgeCases: Array<{ command: string; jobId?: string; expected: string }> = [
      {
        command: 'cd /work/proj && python3 -u train.py --epochs 10',
        expected: 'python3 · train.py'
      },
      {
        command: 'set -euo pipefail\nmkdir -p logs\n/opt/conda/bin/STAR --genomeDir /ref',
        expected: 'STAR'
      },
      {
        command: 'timeout -s KILL 30 stdbuf -o L python3 -W ignore run.py',
        expected: 'python3 · run.py'
      },
      { command: 'bash -lc "while true; do sleep 1; done"', expected: 'bash -c' },
      {
        command: 'cd /work && sbatch -p gpu -c 4 --time 1:00:00 /work/submit_slurm.sh',
        jobId: 'cluster:slurm:9981',
        expected: 'SLURM #9981 · submit_slurm.sh'
      }
    ]
    for (const tc of edgeCases) {
      const [item] = selectBackgroundJobs([], [], {}, [
        {
          agentSessionId: 'agent-1',
          jobId: tc.jobId ?? 'bg_edge',
          sessionId: 'sess-1',
          sessionPath: 'phi-session:sess-1',
          sessionTitle: '新对话',
          command: tc.command,
          state: 'running',
          startedAt: '2026-12-16T07:20:51.000Z'
        }
      ]).active
      assert.ok(item)
      const rowMarkup = render(
        createElement(BackgroundJobRow, {
          item,
          busy: false,
          onOpen: () => undefined,
          onStop: () => undefined
        })
      )
      assert.ok(
        rowMarkup.includes(tc.expected),
        `Expected list row for "${tc.command}" to include "${tc.expected}", got: ${rowMarkup}`
      )
    }
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('shell job description cache normalizes, truncates, caps entries, and clears per session', () => {
  const sessionA = 'shell-desc-test-a'
  const sessionB = 'shell-desc-test-b'
  clearShellJobDescriptions(sessionA)
  clearShellJobDescriptions(sessionB)

  recordShellJobDescription(sessionA, 'call-1', '  Run   full\nTypeScript   typecheck  ')
  assert.equal(getShellJobDescription(sessionA, 'call-1'), 'Run full TypeScript typecheck')
  assert.equal(getShellJobDescription(sessionB, 'call-1'), undefined)

  // Blank intent is ignored.
  recordShellJobDescription(sessionA, 'call-blank', '   \n\t  ')
  assert.equal(getShellJobDescription(sessionA, 'call-blank'), undefined)

  // Long intent is truncated by Unicode code points without splitting surrogate pairs.
  const longIntent = 'x'.repeat(220)
  recordShellJobDescription(sessionA, 'call-long', longIntent)
  assert.equal(getShellJobDescription(sessionA, 'call-long')?.length, 160)
  const emojiBoundary = 'a'.repeat(159) + '🚀tail'
  recordShellJobDescription(sessionA, 'call-emoji', emojiBoundary)
  assert.equal(getShellJobDescription(sessionA, 'call-emoji'), 'a'.repeat(159) + '🚀')

  // Bounded LRU cache refreshes recency on lookup so polled active jobs are not evicted.
  recordShellJobDescription(sessionB, 'call-0', 'Long running job')
  for (let i = 1; i <= 199; i += 1) {
    recordShellJobDescription(sessionB, `call-${i}`, `Step ${i}`)
  }
  assert.equal(getShellJobDescription(sessionB, 'call-0'), 'Long running job')
  recordShellJobDescription(sessionB, 'call-200', 'Step 200')
  assert.equal(getShellJobDescription(sessionB, 'call-0'), 'Long running job')
  assert.equal(getShellJobDescription(sessionB, 'call-1'), undefined)
  assert.equal(getShellJobDescription(sessionB, 'call-200'), 'Step 200')

  clearShellJobDescriptions(sessionA)
  clearShellJobDescriptions(sessionB)
  assert.equal(getShellJobDescription(sessionA, 'call-1'), undefined)
  assert.equal(getShellJobDescription(sessionB, 'call-204'), undefined)
})

test('background shell row prefers description as title and suppresses native title tooltip when command tooltip wraps it', () => {
  const [described] = selectBackgroundJobs([], [], {}, [
    {
      agentSessionId: 'agent-1',
      jobId: 'bg_desc',
      sessionId: 'sess-1',
      sessionPath: 'phi-session:sess-1',
      sessionTitle: '新对话',
      command: 'bun run e2e:gui -- --app dist/mac-arm64/Phi.app --dry-run',
      description: 'Run packaged Electron GUI E2E dry-run',
      state: 'running',
      startedAt: '2026-12-16T07:20:51.000Z'
    }
  ]).active
  assert.ok(described)
  assert.equal(jobTitle(described), 'Run packaged Electron GUI E2E dry-run')

  const describedMarkup = render(
    createElement(BackgroundJobRow, {
      item: described,
      busy: false,
      onOpen: () => undefined,
      onStop: () => undefined
    })
  )
  assert.match(describedMarkup, /Run packaged Electron GUI E2E dry-run/)
  assert.doesNotMatch(describedMarkup, /title="Run packaged Electron GUI E2E dry-run"/)

  const [undescribed] = selectBackgroundJobs([], [], {}, [
    {
      agentSessionId: 'agent-1',
      jobId: 'bg_fallback',
      sessionId: 'sess-1',
      sessionPath: 'phi-session:sess-1',
      sessionTitle: '新对话',
      command: 'python3 train.py --epochs 10',
      state: 'running',
      startedAt: '2026-12-16T07:20:51.000Z'
    }
  ]).active
  assert.ok(undescribed)
  assert.equal(jobTitle(undescribed), 'python3 · train.py')
})
