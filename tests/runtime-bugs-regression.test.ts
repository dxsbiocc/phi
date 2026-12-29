import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ThemeProvider, createTheme } from '@mui/material'
import { afterEach, test } from 'node:test'

import type { BackgroundShellJob } from '../src/shared/backgroundJobTypes'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { BackgroundJobGroup } from '../src/renderer/src/components/BackgroundJobGroup'
import { BackgroundJobRow } from '../src/renderer/src/features/jobs/components/BackgroundJobRow'
import { BackgroundJobHistory } from '../src/renderer/src/features/jobs/lib/backgroundJobHistory'
import { selectBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobs'
import { jobTitle } from '../src/renderer/src/features/jobs/lib/backgroundJobLabels'
import { FileTreeErrorRow } from '../src/renderer/src/features/file-preview/components/FileTreeStatusRows'
import UserInteractionPanel from '../src/renderer/src/components/UserInteractionPanel'

afterEach(() => setUiLanguage('zh-CN'))

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme: createTheme() }, element))
}

test('Bug 1A: finished shell jobs retain safe command/script summary titles in history without leaking args or secrets', () => {
  setUiLanguage('zh-CN')
  const stored: Record<string, string> = {}
  const storage = {
    getItem: (key: string) => stored[key] ?? null,
    setItem: (key: string, value: string) => {
      stored[key] = value
    }
  }
  const jobs: BackgroundShellJob[] = [
    {
      agentSessionId: 'rt-1',
      jobId: 'job-colabfold',
      sessionId: 's-1',
      sessionPath: 'phi-session:s-1',
      sessionTitle: 'Structure prediction',
      state: 'completed',
      command: 'colabfold_batch --api-key SECRET_ABC input.fasta out_dir',
      output: 'SECRET_STDOUT_LINE',
      startedAt: '2026-12-17T10:00:00.000Z',
      completedAt: '2026-12-17T10:05:00.000Z'
    },
    {
      agentSessionId: 'rt-1',
      jobId: 'job-python',
      sessionId: 's-1',
      sessionPath: 'phi-session:s-1',
      sessionTitle: 'WGCNA',
      state: 'cancelled',
      command: 'cd /work && python3 scripts/run_wgcna.py --token SECRET_XYZ',
      output: 'cancelled',
      startedAt: '2026-12-17T10:06:00.000Z',
      completedAt: '2026-12-17T10:07:00.000Z'
    },
    {
      agentSessionId: 'rt-1',
      jobId: 'cluster:slurm:9102',
      sessionId: 's-1',
      sessionPath: 'phi-session:s-1',
      sessionTitle: 'Cluster job',
      state: 'completed',
      command: 'sbatch -p gpu submit_fold.sh --secret SECRET_SLURM',
      output: 'done',
      startedAt: '2026-12-17T10:08:00.000Z',
      completedAt: '2026-12-17T10:09:00.000Z'
    }
  ]

  const live = selectBackgroundJobs([], [], {}, jobs)
  const history = new BackgroundJobHistory(storage)
  history.observe(live.recent)

  const serialized = Object.values(stored)[0] ?? ''
  assert.doesNotMatch(serialized, /SECRET_/)

  const restored = new BackgroundJobHistory(storage).select({ active: [], recent: [] }).recent
  const titlesByKey = new Map(restored.map((item) => [item.key, jobTitle(item)]))
  assert.equal(titlesByKey.get('shell:rt-1:job-colabfold'), 'colabfold_batch')
  assert.equal(titlesByKey.get('shell:rt-1:job-python'), 'python3 · run_wgcna.py')
  assert.equal(titlesByKey.get('shell:rt-1:cluster:slurm:9102'), 'SLURM #9102 · submit_fold.sh')
})

test('Bug 1B: BackgroundJobGroup keeps non-shrinking compact headers and bounded per-group scroll without compressing siblings', () => {
  const html = render(
    createElement(
      BackgroundJobGroup,
      {
        id: 'shell',
        title: '后台命令与脚本',
        count: 12,
        expanded: true,
        onToggle: () => undefined
      },
      createElement('div', null, 'item-1')
    )
  )
  assert.match(html, /data-phi-background-job-group="shell"/)
  assert.match(html, /data-phi-background-job-group-scroll="shell"/)
  assert.match(html, /data-phi-overlay-scroll="true"/)
  assert.match(html, /max-height:220px/)
  assert.match(html, /min-height:44px/)

  const source = readFileSync(
    join(process.cwd(), 'src/renderer/src/components/BackgroundJobGroup.tsx'),
    'utf-8'
  )
  assert.match(source, /flexShrink:\s*0/)
  assert.doesNotMatch(source, /flex:\s*expanded\s*\?\s*'0 1 auto'/)
})

test('Bug 2: SourceTextEditor occludes .cm-gutters with frosted paper background when horizontally scrolled while staying transparent at rest', () => {
  const source = readFileSync(
    join(process.cwd(), 'src/renderer/src/features/file-preview/components/SourceTextEditor.tsx'),
    'utf-8'
  )
  const scrolledGutterBlock = source.match(
    /'&\[data-phi-scrolled-x="true"\] \.cm-gutters'\s*:\s*\{[^}]*\}/s
  )?.[0]
  assert.ok(
    scrolledGutterBlock,
    'expected &[data-phi-scrolled-x="true"] .cm-gutters occlusion rule in SourceTextEditor.tsx'
  )
  assert.match(scrolledGutterBlock, /theme\.palette\.background\.paper/)
  assert.match(scrolledGutterBlock, /backdropFilter:\s*'blur\(/)
  assert.match(source, /view\.scrollDOM\.scrollLeft > 0/)
})

test('Bug 3: FileTreeErrorRow renders an actionable retry button, ProjectFileTree avoids duplicate root loads, and remote-directory-browser uses shared SSH sessions', () => {
  setUiLanguage('zh-CN')
  const zhHtml = render(
    createElement(FileTreeErrorRow, {
      path: '/data2/dengxsh/Bench',
      message: '网络或远程连接异常，请检查网络后重试。',
      onRetry: () => undefined
    })
  )
  assert.match(zhHtml, />重试</)

  setUiLanguage('en')
  const enHtml = render(
    createElement(FileTreeErrorRow, {
      path: '/data2/dengxsh/Bench',
      message: 'Network or remote connection issue. Check your connection and try again.',
      onRetry: () => undefined
    })
  )
  assert.match(enHtml, />Retry</)

  const treeDataSource = readFileSync(
    join(
      process.cwd(),
      'src/renderer/src/features/file-preview/hooks/useProjectFileTreeData.ts'
    ),
    'utf-8'
  )
  assert.match(treeDataSource, /if \(path !== rootPath\) ensureDirectoryLoaded\(path\)/)

  const browserSource = readFileSync(
    join(process.cwd(), 'src/main/agent/remote-directory-browser.ts'),
    'utf-8'
  )
  assert.match(browserSource, /connectSharedSshSession/)
})

test('Bug 4: compact BackgroundJobRow renders 32px height and preserves subtitle in title tooltip', () => {
  const [item] = selectBackgroundJobs(
    [
      {
        agentSessionId: 'rt-1',
        agentRunId: 'agent-1',
        sessionId: 's-1',
        sessionPath: 'phi-session:s-1',
        sessionTitle: 'Audit',
        agentName: 'ScientificAudit',
        task: 'Verify differential expression table',
        state: 'done',
        background: true,
        startedAt: '2026-12-17T10:00:00.000Z',
        completedAt: '2026-12-17T10:01:00.000Z'
      }
    ],
    []
  ).recent
  assert.ok(item)
  const html = render(
    createElement(BackgroundJobRow, {
      item,
      busy: false,
      compact: true,
      onOpen: () => undefined,
      onStop: () => undefined
    })
  )
  assert.match(html, /height:32px/)
  assert.match(html, /title="ScientificAudit · Verify differential expression table"/)
})

test('Bug 5: UserInteractionPanel custom input uses placeholder without floating label and clears option selection conflict', () => {
  setUiLanguage('zh-CN')
  const html = render(
    createElement(UserInteractionPanel, {
      request: {
        requestId: 'req-custom-1',
        questions: [
          {
            header: '环境',
            question: '是否安装依赖包？',
            multiSelect: false,
            options: [
              { label: '添加', description: '求解并安装这些包' },
              { label: '取消', description: '不添加这些包' }
            ]
          }
        ]
      },
      onRespond: () => undefined
    })
  )
  assert.match(html, /placeholder="自定义答案"/)
  assert.match(html, /aria-label="自定义答案"/)
  assert.match(html, /min-height:48px/)
  assert.doesNotMatch(html, /<label[^>]*>自定义答案<\/label>/)

  const stepperSource = readFileSync(
    join(
      process.cwd(),
      'src/renderer/src/features/chat/components/QuestionStepperInteractionCard.tsx'
    ),
    'utf-8'
  )
  const modelSource = readFileSync(
    join(process.cwd(), 'src/renderer/src/features/chat/lib/questionStepperModel.ts'),
    'utf-8'
  )
  assert.match(stepperSource, /hasCustomAnswer:\s*customValue\.trim\(\)\.length > 0/)
  assert.match(stepperSource, /!hasCustomAnswer &&/)
  assert.match(stepperSource, /reduceQuestionStepperCustomAnswer/)
  assert.match(modelSource, /const hadCustom = Boolean\(trimmedStepperTextOrUndefined/)
})
