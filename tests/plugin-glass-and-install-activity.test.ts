import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ThemeProvider } from '@mui/material'

import { createAppTheme } from '../src/renderer/src/theme'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { PhiPluginComponentDialog } from '../src/renderer/src/features/phi-plugin/components/PhiPluginComponentDialog'
import type { PhiPluginDisplayItem } from '../src/renderer/src/features/phi-plugin/hooks/usePhiPlugins'
import { phiPluginInspectableComponents } from '../src/renderer/src/features/phi-plugin/lib/phiPluginComponents'
import { VisualizationPanel } from '../src/renderer/src/features/visualization/VisualizationPanel'
import { VisualizationViewSwitch } from '../src/renderer/src/features/visualization/components/VisualizationViewSwitch'
import { VisualizationTemplateDialog } from '../src/renderer/src/features/visualization/components/VisualizationTemplateGrid'
import { createPluginInstallJobs } from '../src/main/agent/plugins/plugin-install-jobs'
import { createAggregateArchiveProgress } from '../src/main/agent/packages/registry-download'
import { selectBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobs'
import { jobActivityEntries } from '../src/renderer/src/features/jobs/lib/jobActivity'
import { jobDetail, jobPercent } from '../src/renderer/src/features/jobs/lib/backgroundJobLabels'
import { BackgroundJobDetail } from '../src/renderer/src/features/jobs/components/BackgroundJobDetail'

const repoRoot = process.cwd()
const noop = (): void => undefined

afterEach(() => setUiLanguage('en'))

const samplePlugin: PhiPluginDisplayItem = {
  id: 'literature-library',
  version: '1.0.0',
  title: 'Literature Library',
  summary: 'Project-level literature library.',
  enabled: true,
  source: 'local',
  distribution: 'local',
  trust: 'official',
  installedAt: '2026-12-26T00:00:00Z',
  directory: '/plugins/literature-library',
  agents: [],
  skills: ['skills/compile-wiki'],
  scriptTools: ['lit_expand'],
  environments: [{ name: 'phi-python', ref: 'phi:python@1' }],
  skillDetails: [
    {
      name: 'compile-wiki',
      description: 'Turn saved papers into a readable wiki.',
      enabled: true,
      environmentRef: 'phi:python@1'
    }
  ],
  scriptToolDetails: [
    {
      name: 'lit_expand',
      description: 'Find papers related to one saved paper.',
      approval: 'write',
      skillName: 'manage-library'
    }
  ],
  environmentStatuses: [
    {
      name: 'phi-python',
      ref: 'phi:python@1',
      scope: 'shared',
      skillNames: ['compile-wiki'],
      agentNames: [],
      warnings: [],
      state: 'ready'
    }
  ]
}

test('PhiPluginComponentDialog renders liquid-glass dialog surface and 2-column atmospheric metadata grid', () => {
  setUiLanguage('zh-CN')
  const theme = createAppTheme('light')
  const skillComponent = phiPluginInspectableComponents(samplePlugin)[0]!

  const html = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(PhiPluginComponentDialog, {
        plugin: samplePlugin,
        component: skillComponent,
        open: true,
        icon: createElement('span', null, 'icon'),
        onClose: noop
        // Render inline in SSR test via portal-disabled theme override check on source + DOM
      })
    )
  )
  void html

  const portalFreeTheme = createAppTheme('light')
  portalFreeTheme.components = {
    ...portalFreeTheme.components,
    MuiDialog: {
      ...portalFreeTheme.components?.MuiDialog,
      defaultProps: { disablePortal: true }
    }
  }

  const dialogHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: portalFreeTheme },
      createElement(PhiPluginComponentDialog, {
        plugin: samplePlugin,
        component: skillComponent,
        open: true,
        icon: createElement('span', null, 'icon'),
        onClose: noop
      })
    )
  )

  assert.match(dialogHtml, /data-phi-plugin-component-dialog="skill"/)
  assert.match(dialogHtml, /data-phi-plugin-component-meta-grid="true"/)
  assert.match(dialogHtml, /var\(--phi-workspace-bg-color/)
  assert.match(dialogHtml, /var\(--phi-workspace-border-color/)
  assert.match(dialogHtml, /compile-wiki/)
  assert.match(dialogHtml, /Literature Library · v1\.0\.0/)
  assert.match(dialogHtml, /phi-python/)
  assert.match(dialogHtml, /phi:python@1/)
})

test('Visualization template gallery, view switch, and lightbox dialog use frosted glass frames while preserving white figure paper', () => {
  setUiLanguage('zh-CN')
  const theme = createAppTheme('light')
  theme.components = {
    ...theme.components,
    MuiDialog: {
      ...theme.components?.MuiDialog,
      defaultProps: { disablePortal: true }
    }
  }

  const switchHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(VisualizationViewSwitch, { segment: 'templates', onChange: noop })
    )
  )
  assert.match(switchHtml, /var\(--phi-workspace-border-color/)

  const galleryHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(VisualizationPanel, {
        catalog: {
          groups: [
            {
              id: 'scatter',
              title: 'Scatter plots',
              templates: [
                {
                  id: 'scatter-basic',
                  title: 'Basic scatter plot',
                  aliases: ['散点图'],
                  previewPath: '/tmp/preview.png'
                }
              ]
            }
          ]
        }
      })
    )
  )
  assert.match(galleryHtml, /var\(--phi-workspace-divider-color/)
  assert.match(galleryHtml, /var\(--phi-workspace-border-color/)
  assert.match(galleryHtml, /#fff/)

  const previewDialogHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(VisualizationTemplateDialog, {
        template: {
          id: 'scatter-basic',
          title: 'Basic scatter plot',
          aliases: ['散点图'],
          previewPath: '/tmp/preview.png'
        },
        hasPrevious: false,
        hasNext: true,
        onPrevious: noop,
        onNext: noop,
        onClose: noop
      })
    )
  )
  assert.match(previewDialogHtml, /var\(--phi-workspace-bg-color/)
  assert.match(previewDialogHtml, /Basic scatter plot/)

  for (const relPath of [
    'src/renderer/src/features/visualization/components/VisualizationViewSwitch.tsx',
    'src/renderer/src/features/visualization/components/VisualizationTemplateGrid.tsx'
  ]) {
    const source = readFileSync(path.join(repoRoot, relPath), 'utf8')
    assert.doesNotMatch(source, /background\.paper/)
    assert.doesNotMatch(source, /background\.default/)
  }
})

test('PluginInstallJobs streams multi-step activity, live MB download percentage, and determinate progress bar in BackgroundJobDetail', () => {
  setUiLanguage('zh-CN')
  let clockMs = Date.parse('2026-12-26T23:43:58.000Z')
  const jobs = createPluginInstallJobs({
    now: () => {
      clockMs += 1000
      return new Date(clockMs)
    }
  })

  const handle = jobs.begin({
    pluginId: 'visualization',
    title: '科研绘图',
    version: '1.5.0',
    action: 'install'
  })
  assert.ok(handle)

  handle.step('preparing', 'plugin-visualization-1.5.0.tar.gz')
  handle.step('downloading', 'plugin-visualization-1.5.0.tar.gz')
  handle.progress(14 * 1024 * 1024, 42 * 1024 * 1024)

  const runningSelection = selectBackgroundJobs([], [], {}, [], [], [], [], [], [], jobs.list())
  const runningItem = runningSelection.active[0]!
  assert.equal(runningItem.kind, 'plugin')
  assert.ok(Math.abs((jobPercent(runningItem) ?? 0) - 33.333) < 0.5)
  assert.match(jobDetail(runningItem, clockMs), /正在下载软件包归档/)
  assert.match(jobDetail(runningItem, clockMs), /14\.0 \/ 42\.0 MB \(33%\)/)

  const runningActivity = jobActivityEntries(runningItem)
  assert.equal(runningActivity.length, 3)
  assert.equal(runningActivity[0]?.status, 'completed')
  assert.equal(runningActivity[1]?.label, '解析软件包清单与安装计划')
  assert.equal(runningActivity[1]?.status, 'completed')
  assert.equal(runningActivity[2]?.label, '正在下载软件包归档')
  assert.equal(runningActivity[2]?.status, 'running')
  assert.match(
    runningActivity[2]?.text ?? '',
    /plugin-visualization-1\.5\.0\.tar\.gz · 14\.0 \/ 42\.0 MB \(33%\)/
  )

  const detailHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createAppTheme('light') },
      createElement(BackgroundJobDetail, {
        item: runningItem,
        nowMs: clockMs + 5000,
        busy: false,
        onBack: noop,
        onStop: noop,
        onOpenSession: noop
      })
    )
  )
  assert.match(detailHtml, /aria-label="软件包安装进度"/)
  assert.match(detailHtml, /正在下载软件包归档/)
  assert.match(detailHtml, /14\.0 \/ 42\.0 MB \(33%\)/)

  handle.step('unpacking', 'plugin-visualization-1.5.0.tar.gz')
  handle.step('installing')
  handle.step('activating')
  handle.succeed()

  const finishedSelection = selectBackgroundJobs([], [], {}, [], [], [], [], [], [], jobs.list())
  const finishedItem = finishedSelection.recent[0]!
  assert.equal(jobPercent(finishedItem), undefined)
  const finishedActivity = jobActivityEntries(finishedItem)
  assert.ok(finishedActivity.every((entry) => entry.status === 'completed'))
  assert.deepEqual(
    finishedActivity.map((entry) => entry.label ?? entry.text),
    [
      '开始运行',
      '解析软件包清单与安装计划',
      '正在下载软件包归档',
      '校验 SHA-256 完整性并解压归档',
      '安装组件并注册运行环境',
      '刷新会话与能力索引',
      '已完成'
    ]
  )
})

test('createAggregateArchiveProgress sums multi-package download bytes and distinguishes cache hits from network streams', () => {
  const events: Array<{ bytesDone: number; bytesTotal: number; cached?: boolean }> = []
  const aggregate = createAggregateArchiveProgress(
    [
      { archive: 'a.tar.gz', size: 100 },
      { archive: 'b.tar.gz', size: 300 }
    ],
    (event) =>
      events.push({
        bytesDone: event.bytesDone,
        bytesTotal: event.bytesTotal,
        cached: event.cached
      })
  )
  assert.ok(aggregate)
  aggregate({ path: 'a.tar.gz', bytesDone: 100, bytesTotal: 100, cached: true })
  aggregate({ path: 'b.tar.gz', bytesDone: 150, bytesTotal: 300 })
  aggregate({ path: 'b.tar.gz', bytesDone: 300, bytesTotal: 300 })

  assert.deepEqual(events, [
    { bytesDone: 100, bytesTotal: 400, cached: false },
    { bytesDone: 250, bytesTotal: 400, cached: false },
    { bytesDone: 400, bytesTotal: 400, cached: false }
  ])
})
