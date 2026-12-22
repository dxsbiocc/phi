import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type {
  PlanRunTimelineSnapshot,
  PlanRunTimelineStepSnapshot,
  PlanStepStatus
} from '../src/shared/planRunTypes'
import { parseInteractionPreviewPages } from '../src/renderer/src/features/chat/lib/interactionPreviewPages'
import { isPlanStepExpandable } from '../src/renderer/src/features/plan/lib/planRunView'
import {
  formatPlanRunActionError,
  type PlanRunsController
} from '../src/renderer/src/features/plan/hooks/usePlanRuns'
import { PlanRunPanel } from '../src/renderer/src/features/plan/PlanRunPanel'
import UserInteractionPanel from '../src/renderer/src/components/UserInteractionPanel'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

function makeStep(
  overrides: Partial<PlanRunTimelineStepSnapshot> = {}
): PlanRunTimelineStepSnapshot {
  return {
    id: 'step-1',
    title: 'Run analysis',
    dependsOn: [],
    status: 'pending',
    attempts: 0,
    missingInputs: [],
    ...overrides
  }
}

function makeRun(steps: PlanRunTimelineStepSnapshot[]): PlanRunTimelineSnapshot {
  return {
    id: 'plan-ux-1',
    specVersion: 2,
    status: 'running',
    replans: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:05.000Z',
    goal: 'Verify plan UI UX fixes',
    steps
  }
}

function makeController(
  run: PlanRunTimelineSnapshot,
  overrides: Partial<PlanRunsController> = {}
): PlanRunsController {
  return {
    run,
    details: null,
    loading: false,
    pendingAction: null,
    error: null,
    loadDetails: async () => null,
    pause: async () => undefined,
    resume: async () => undefined,
    stop: async () => undefined,
    retryStep: async () => undefined,
    skipStep: async () => undefined,
    ...overrides
  }
}

test('parseInteractionPreviewPages splits Chinese multi-section plan preview cleanly', () => {
  const preview = [
    '## 锁定设计',
    '- 分析方法：`scanpy` 差异表达',
    '- 输出目录：`results/deg/`',
    '### 质量门槛',
    '- 过滤低表达基因',
    '',
    '## 步骤',
    '1. 读取 `adata.h5ad`',
    '2. 运行质控并保存图表'
  ].join('\n')

  const pages = parseInteractionPreviewPages(preview)
  assert.equal(pages.length, 2)
  assert.deepEqual(pages[0], {
    title: '锁定设计',
    body: [
      '- 分析方法：`scanpy` 差异表达',
      '- 输出目录：`results/deg/`',
      '### 质量门槛',
      '- 过滤低表达基因'
    ].join('\n'),
    kind: 'markdown'
  })
  assert.deepEqual(pages[1], {
    title: '步骤',
    body: ['1. 读取 `adata.h5ad`', '2. 运行质控并保存图表'].join('\n'),
    kind: 'markdown'
  })
})

test('parseInteractionPreviewPages handles English sections, intro text, and skips empty heading wrappers', () => {
  const withIntro = [
    'Overview before sections.',
    '',
    '## Design',
    'Use modular pipeline.',
    '',
    '## Steps',
    '1. Build',
    '2. Verify'
  ].join('\n')
  const pagesWithIntro = parseInteractionPreviewPages(withIntro)
  assert.equal(pagesWithIntro.length, 3)
  assert.deepEqual(pagesWithIntro[0], {
    title: '',
    body: 'Overview before sections.',
    kind: 'markdown'
  })
  assert.equal(pagesWithIntro[1]?.title, 'Design')
  assert.equal(pagesWithIntro[2]?.title, 'Steps')

  const withEmptyTopTitle = [
    '# Execution Plan',
    '',
    '## Context',
    'Inspect workspace.',
    '',
    '## Empty Section',
    '',
    '## Action',
    'Apply patch.'
  ].join('\n')
  const pagesSkippedEmpty = parseInteractionPreviewPages(withEmptyTopTitle)
  assert.equal(pagesSkippedEmpty.length, 2)
  assert.deepEqual(
    pagesSkippedEmpty.map((page) => page.title),
    ['Context', 'Action']
  )
})

test('parseInteractionPreviewPages ignores # headings inside fenced code blocks', () => {
  const preview = [
    '## Script',
    '```bash',
    '# This is a shell comment, not a page split',
    '## Neither is this',
    'echo "ok"',
    '```',
    '',
    '~~~python',
    '# Python comment',
    'print(1)',
    '~~~',
    '',
    '## Verification',
    'Run unit tests.'
  ].join('\n')

  const pages = parseInteractionPreviewPages(preview)
  assert.equal(pages.length, 2)
  assert.equal(pages[0]?.title, 'Script')
  assert.match(pages[0]!.body, /# This is a shell comment/)
  assert.match(pages[0]!.body, /# Python comment/)
  assert.equal(pages[1]?.title, 'Verification')
  assert.equal(pages[1]?.body, 'Run unit tests.')
})

test('parseInteractionPreviewPages classifies raw diffs as code and single markdown blocks as markdown', () => {
  const gitDiff = [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new'
  ].join('\n')
  assert.deepEqual(parseInteractionPreviewPages(gitDiff), [
    { title: '', body: gitDiff, kind: 'code' }
  ])

  const unifiedDiff = ['--- a/foo.txt', '+++ b/foo.txt', '@@ -1 +1 @@', '-a', '+b'].join('\n')
  assert.deepEqual(parseInteractionPreviewPages(unifiedDiff), [
    { title: '', body: unifiedDiff, kind: 'code' }
  ])

  const singleMarkdown = 'Plain **markdown** preview\n\n---\n\nSecond paragraph.'
  assert.deepEqual(parseInteractionPreviewPages(singleMarkdown), [
    { title: '', body: singleMarkdown, kind: 'markdown' }
  ])

  assert.deepEqual(parseInteractionPreviewPages('   \n\t  '), [])
  assert.deepEqual(parseInteractionPreviewPages('## Only Heading'), [
    { title: 'Only Heading', body: '', kind: 'markdown' }
  ])
})

test('isPlanStepExpandable disables incomplete steps without diagnostics and allows completed/problem steps', () => {
  const nonExpandableStatuses: PlanStepStatus[] = ['pending', 'launching', 'running']
  for (const status of nonExpandableStatuses) {
    const step = makeStep({ status })
    const run = makeRun([step])
    assert.equal(isPlanStepExpandable(run, step), false, `expected ${status} to be non-expandable`)
  }

  const expandableStatuses: PlanStepStatus[] = [
    'done',
    'failed',
    'interrupted',
    'unknown',
    'skipped',
    'cancelled'
  ]
  for (const status of expandableStatuses) {
    const step = makeStep({ status })
    const run = makeRun([step])
    assert.equal(isPlanStepExpandable(run, step), true, `expected ${status} to be expandable`)
  }

  const runningWithError = makeStep({ status: 'running', error: 'Subprocess failed' })
  assert.equal(isPlanStepExpandable(makeRun([runningWithError]), runningWithError), true)

  const runningWithBlankError = makeStep({ status: 'running', error: '   ' })
  assert.equal(isPlanStepExpandable(makeRun([runningWithBlankError]), runningWithBlankError), false)

  const runningWithMissingInputs = makeStep({ status: 'running', missingInputs: ['sample_sheet'] })
  assert.equal(
    isPlanStepExpandable(makeRun([runningWithMissingInputs]), runningWithMissingInputs),
    true
  )
})

test('formatPlanRunActionError strips Electron IPC and kernel prefixes and localizes known errors', () => {
  const ipcInternal = new Error(
    "Error invoking remote method 'planRuns:replan': KernelEngineError: [PHI_KERNEL:INTERNAL] Kernel method failed internally."
  )
  const ipcWaitTurn = new Error(
    "Error invoking remote method 'planRuns:replan': Error: Wait for the current conversation turn or plan review to finish before replanning."
  )
  const ipcStreaming = new Error(
    "Error invoking remote method 'planRuns:replan': KernelEngineError: [PHI_KERNEL:SESSION_BUSY] conversation_streaming"
  )
  const ipcPaused = new Error(
    "Error invoking remote method 'planRuns:replan': Error: The plan must be fully paused before replanning."
  )
  const ipcInProgress = new Error(
    "Error invoking remote method 'planRuns:replan': Error: A replan is already in progress."
  )
  const ipcOpInProgress = new Error(
    "Error invoking remote method 'planRuns:pause': Error: A plan run operation is already in progress."
  )
  const ipcLimit = new Error(
    "Error invoking remote method 'planRuns:replan': PlanRunTransitionError: Plan replan limit has been reached."
  )
  const ipcCustom = new Error(
    "Error invoking remote method 'planRuns:retryStep': Error: Step output directory is missing."
  )

  setUiLanguage('zh-CN')
  assert.equal(
    formatPlanRunActionError(ipcInternal),
    '当前状态暂不支持该计划操作，请等待运行停止或刷新后重试。'
  )
  assert.equal(
    formatPlanRunActionError(ipcWaitTurn),
    '当前对话仍在运行或审阅中，请等待完成或先点击停止后再重新规划。'
  )
  assert.equal(
    formatPlanRunActionError(ipcStreaming),
    '当前对话仍在运行或审阅中，请等待完成或先点击停止后再重新规划。'
  )
  assert.equal(formatPlanRunActionError(ipcPaused), '计划必须完全暂停后才能重新规划。')
  assert.equal(
    formatPlanRunActionError(ipcInProgress),
    '当前已有计划操作正在进行中，请等待完成后再试。'
  )
  assert.equal(
    formatPlanRunActionError(ipcOpInProgress),
    '当前已有计划操作正在进行中，请等待完成后再试。'
  )
  assert.equal(formatPlanRunActionError(ipcLimit), '已达到该计划的最大重新规划次数上限。')
  assert.equal(formatPlanRunActionError(ipcCustom), 'Step output directory is missing.')
  assert.equal(
    formatPlanRunActionError(formatPlanRunActionError(ipcWaitTurn)),
    '当前对话仍在运行或审阅中，请等待完成或先点击停止后再重新规划。'
  )

  setUiLanguage('en')
  assert.equal(
    formatPlanRunActionError(ipcInternal),
    'This plan action could not be completed in the current state. Wait for active work to stop and try again.'
  )
  assert.equal(
    formatPlanRunActionError(ipcWaitTurn),
    'Wait for the current conversation turn or plan review to finish before replanning.'
  )
  assert.equal(
    formatPlanRunActionError(ipcStreaming),
    'Wait for the current conversation turn or plan review to finish before replanning.'
  )
  assert.equal(
    formatPlanRunActionError(ipcPaused),
    'The plan must be fully paused before replanning.'
  )
  assert.equal(
    formatPlanRunActionError(ipcInProgress),
    'A plan operation is already in progress. Wait for it to finish and try again.'
  )
  assert.equal(formatPlanRunActionError(ipcLimit), 'Plan replan limit has been reached.')
  assert.equal(formatPlanRunActionError(ipcCustom), 'Step output directory is missing.')

  setUiLanguage('zh-CN')
  const sqliteErr = formatPlanRunActionError(
    new Error(
      'Error invoking remote method \'planRuns:list\': SQLiteError: Database "/Users/me/.phi/agent.db": no such table: main.cache\n    at db.ts:12:3'
    )
  )
  assert.doesNotMatch(sqliteErr, /SQLiteError|agent\.db|no such table|at db\.ts/)
  assert.match(sqliteErr, /本地数据缓存/)

  const secretErr = formatPlanRunActionError(
    new Error('Replan failed: access_token=tok_secret99999')
  )
  assert.doesNotMatch(secretErr, /tok_secret99999/)
  assert.match(secretErr, /\[redacted\]/)
})

test('PlanRunPanel disables expansion toggle for pending/launching/running steps and renders clean localized errors', () => {
  setUiLanguage('zh-CN')
  const run = makeRun([
    makeStep({ id: 's1', title: 'Completed step', status: 'done', attempts: 1 }),
    makeStep({ id: 's2', title: 'Running step', status: 'running', attempts: 1 }),
    makeStep({ id: 's3', title: 'Launching step', status: 'launching', attempts: 1 }),
    makeStep({ id: 's4', title: 'Pending step', status: 'pending', attempts: 0 })
  ])
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunPanel, {
        controller: makeController(run, {
          error:
            "Error invoking remote method 'planRuns:replan': KernelEngineError: [PHI_KERNEL:INTERNAL] Kernel method failed internally."
        }),
        cwd: '/workspace'
      })
    )
  )

  assert.match(markup, /aria-label="展开步骤“Completed step”"/)
  assert.doesNotMatch(markup, /aria-label="展开步骤“Running step”"/)
  assert.doesNotMatch(markup, /aria-label="展开步骤“Launching step”"/)
  assert.doesNotMatch(markup, /aria-label="展开步骤“Pending step”"/)
  assert.doesNotMatch(markup, /Error invoking remote method/)
  assert.doesNotMatch(markup, /PHI_KERNEL/)
  assert.match(markup, /当前状态暂不支持该计划操作，请等待运行停止或刷新后重试。/)
})

test('UserInteractionPanel renders stepped InteractionPreviewCard instead of raw markdown pre block', () => {
  setUiLanguage('zh-CN')
  const preview = [
    '## 锁定设计',
    '- 方法：`scanpy`',
    '',
    '## 步骤',
    '1. 加载数据',
    '2. 输出报告'
  ].join('\n')

  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(UserInteractionPanel, {
        request: {
          requestId: 'req-1',
          questions: [
            {
              header: '方案确认',
              question: '请确认以下执行方案',
              multiSelect: false,
              options: [
                {
                  label: '按方案执行',
                  description: '使用锁定设计并按步骤执行',
                  preview
                }
              ]
            }
          ]
        },
        onRespond: () => undefined
      })
    )
  )

  assert.match(markup, /data-phi-interaction-preview="true"/)
  assert.match(markup, /1\. 锁定设计/)
  assert.match(markup, /2\. 步骤/)
  assert.match(markup, /1 \/ 2/)
  assert.match(markup, /提交/)
  assert.doesNotMatch(markup, /## 锁定设计/)
  assert.doesNotMatch(markup, /## 步骤/)
})
