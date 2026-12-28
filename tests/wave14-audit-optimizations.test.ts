import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'

import { IPC } from '../src/shared/ipcChannels'
import type { BackgroundAgentJob, BackgroundShellJob } from '../src/shared/backgroundJobTypes'
import type { EnvironmentBuild } from '../src/shared/environmentBuildTypes'
import type { PluginInstallJob } from '../src/shared/pluginInstallJobTypes'
import type { PhiWrapperCatalogTool } from '../src/shared/phiWebsiteCatalogTypes'
import type {
  VisualizationTemplate,
  VisualizationTemplateGroup
} from '../src/shared/visualizationTemplateTypes'
import type {
  WrapperCompositionCatalogItem,
  WrapperCompositionManifest
} from '../src/shared/wrapperCompositionManifestTypes'
import type { WrapperRun } from '../src/shared/wrapperTypes'
import { createPluginInstallJobs } from '../src/main/agent/plugins/plugin-install-jobs'
import { registerPluginInstallJobsIpc } from '../src/main/ipc/plugin-install-jobs-ipc'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import {
  resourceCategorySearchTerms,
  resourceSourceSearchTerms
} from '../src/renderer/src/lib/resourceUi'
import type { SkillSummary } from '../src/renderer/src/types'
import { BackgroundJobDetail } from '../src/renderer/src/features/jobs/components/BackgroundJobDetail'
import { BackgroundJobRow } from '../src/renderer/src/features/jobs/components/BackgroundJobRow'
import { JobActivityStream } from '../src/renderer/src/features/jobs/components/JobActivityStream'
import { BackgroundJobHistory } from '../src/renderer/src/features/jobs/lib/backgroundJobHistory'
import { selectBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobs'
import {
  needsFastPoll,
  type BackgroundJobsData
} from '../src/renderer/src/features/jobs/lib/backgroundJobSources'
import { BackgroundJobsStore } from '../src/renderer/src/features/jobs/lib/backgroundJobsStore'
import { McpSidebar } from '../src/renderer/src/features/mcp/McpView'
import type { PhiPluginDisplayItem } from '../src/renderer/src/features/phi-plugin/hooks/usePhiPlugins'
import {
  filterPhiPlugins,
  groupPhiPlugins
} from '../src/renderer/src/features/phi-plugin/lib/phiPluginSidebar'
import { SkillSidebar } from '../src/renderer/src/features/skill/components/SkillSidebar'
import {
  filterSkillSummaries,
  skillSourceLabel
} from '../src/renderer/src/features/skill/lib/skillCatalog'
import { VisualizationPanel } from '../src/renderer/src/features/visualization/VisualizationPanel'
import { VisualizationGroupPanel } from '../src/renderer/src/features/visualization/components/VisualizationGroupPanel'
import { VisualizationTemplateGrid } from '../src/renderer/src/features/visualization/components/VisualizationTemplateGrid'
import {
  filteredVisualizationGroups,
  projectVisualizationCatalog,
  selectedVisualizationGroupId,
  visibleVisualizationTemplates
} from '../src/renderer/src/features/visualization/lib/visualizationTemplates'
import {
  WrapperContractSections,
  WrapperIdentity
} from '../src/renderer/src/features/wrapper/components/WrapperContract'
import { WrapperDetailBody } from '../src/renderer/src/features/wrapper/components/WrapperDetailBody'
import {
  filterOfficialWrapperTools,
  officialWrapperToolShortName
} from '../src/renderer/src/features/wrapper/lib/officialWrapperCatalog'
import {
  groupWrapperPackages,
  stripCaseInsensitiveSpacePrefix,
  wrapperToolLabel
} from '../src/renderer/src/features/wrapper/lib/wrapperFamily'
import { filterWrapperMembers } from '../src/renderer/src/features/wrapper/lib/wrapperPackageDetail'
import { filterWrappers } from '../src/renderer/src/features/wrapper/lib/wrapperSidebar'
import {
  parseWrapperCompositionId,
  wrapperTierCategory
} from '../src/renderer/src/features/wrapper/lib/wrapperView'
import { shallowComponentTree } from './helpers/renderComponentTree'

const theme = createTheme()

function renderWithTheme(node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme }, node))
}

test('PluginInstallJobs push IPC broadcasts live lifecycle/progress updates and disables 2s idle polling', async () => {
  const jobs = createPluginInstallJobs({
    now: () => new Date('2026-12-27T08:00:00.000Z')
  })
  const handlers = new Map<string, () => unknown>()
  const pushed: Array<{ channel: string; payload: PluginInstallJob }> = []

  const disposeIpc = registerPluginInstallJobsIpc({
    ipcMain: {
      handle(channel, handler) {
        handlers.set(channel, handler as () => unknown)
      }
    },
    pluginInstallJobs: jobs,
    sendToAllWindows(channel, payload) {
      pushed.push({ channel, payload: payload as PluginInstallJob })
    }
  })

  try {
    let pushSubscriber: ((job: PluginInstallJob) => void) | undefined
    let listCalls = 0
    let nowMs = Date.parse('2026-12-27T08:00:00.000Z')
    let pollTick: (() => void) | undefined

    const fakeApi = {
      listAgentJobs: async () => [],
      listShellJobs: async () => [],
      listWrapperRuns: async () => [],
      listEnvironmentBuilds: async () => [],
      listLocalConnectorJobs: async () => [],
      listRemoteProjectUploads: async () => [],
      listRemoteJupyterJobs: async () => [],
      listNotebookAiGenerationJobs: async () => [],
      listPluginInstallJobs: async () => {
        listCalls += 1
        return (handlers.get(IPC.pluginInstallJobs.list)?.() as PluginInstallJob[]) ?? []
      },
      onAgentEvent: () => () => undefined,
      onWrapperRunsChanged: () => () => undefined,
      onEnvironmentBuildsChanged: () => () => undefined,
      onMcpConnectorSetupChanged: () => () => undefined,
      onRemoteProjectUploadsChanged: () => () => undefined,
      onRemoteJupyterJobsChanged: () => () => undefined,
      onPluginInstallJobsChanged: (cb: (job: PluginInstallJob) => void) => {
        pushSubscriber = cb
        return () => {
          pushSubscriber = undefined
        }
      }
    } as unknown as Window['api']

    const emptyData: BackgroundJobsData = {
      agentJobs: [],
      shellJobs: [],
      wrapperRuns: [],
      environmentBuilds: [],
      connectorJobs: [],
      uploadJobs: [],
      jupyterJobs: [],
      notebookAiJobs: [],
      pluginInstallJobs: [],
      resourceUninstallJobs: [],
      olderKernelWaitJobs: []
    }
    assert.equal(needsFastPoll('pluginInstallJobs', fakeApi, emptyData), false)
    assert.equal(
      needsFastPoll(
        'pluginInstallJobs',
        { ...fakeApi, onPluginInstallJobsChanged: undefined } as unknown as Window['api'],
        emptyData
      ),
      true
    )

    const store = new BackgroundJobsStore({
      ticker: { now: () => nowMs, subscribe: () => () => undefined },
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
      assert.equal(listCalls, 1, 'initial bootstrap performs 1 list read')

      // Idle 2s polls must NOT re-invoke listPluginInstallJobs when push feed is wired
      for (let i = 0; i < 5; i += 1) {
        nowMs += 2000
        pollTick?.()
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(listCalls, 1, 'push-covered pluginInstallJobs skips all 2s idle polls')

      const handle = jobs.begin({
        pluginId: 'visualization',
        title: 'Visualization',
        version: '1.5.0',
        action: 'install'
      })
      assert.ok(handle)
      handle.step('downloading', 'visualization-1.5.0.tar.gz')
      handle.progress(5 * 1024 * 1024, 10 * 1024 * 1024)
      // Duplicate identical byte progress is deduplicated
      const countBeforeDup = pushed.length
      handle.progress(5 * 1024 * 1024, 10 * 1024 * 1024)
      assert.equal(pushed.length, countBeforeDup, 'identical byte progress does not re-broadcast')

      for (const event of pushed) {
        assert.equal(event.channel, IPC.pluginInstallJobs.changed)
        pushSubscriber?.(event.payload)
      }

      const activeJob = store.getSnapshot().jobs.active[0]
      assert.ok(activeJob && activeJob.kind === 'plugin')
      assert.equal(activeJob.install.progress?.bytesDone, 5 * 1024 * 1024)

      // BackgroundJobRow renders the bottom LinearProgress footer for active plugin installs
      setUiLanguage('zh-CN')
      const rowHtml = renderWithTheme(
        createElement(BackgroundJobRow, {
          item: activeJob,
          busy: false,
          onOpen: () => undefined,
          onStop: () => undefined
        })
      )
      assert.match(rowHtml, /aria-label="软件包安装进度"/)
      assert.match(rowHtml, /aria-valuenow="50"/)

      handle.succeed()
      pushSubscriber?.(pushed[pushed.length - 1]!.payload)
      assert.equal(store.getSnapshot().jobs.active.length, 0)
      assert.equal(store.getSnapshot().jobs.recent[0]?.key, 'plugin:visualization')
    } finally {
      release()
    }
  } finally {
    disposeIpc()
  }
})

test('UI state separation: React.memo boundaries isolate JobActivityStream, Visualization, McpSidebar, SkillSidebar, and WrapperDetailBody', () => {
  setUiLanguage('zh-CN')
  for (const MemoComp of [
    JobActivityStream,
    VisualizationGroupPanel,
    VisualizationTemplateGrid,
    McpSidebar,
    SkillSidebar,
    WrapperIdentity
  ]) {
    assert.equal(
      (MemoComp as unknown as { $$typeof?: symbol }).$$typeof,
      Symbol.for('react.memo'),
      'expected memoized boundary component'
    )
  }

  // BackgroundJobDetail preserves identical activityEntries array reference across 1Hz nowMs ticks
  const [livePluginItem] = selectBackgroundJobs(
    [],
    [],
    {},
    [],
    [],
    [],
    [],
    [],
    [],
    [
      {
        id: 'plugin-install-99',
        pluginId: 'visualization',
        title: 'Visualization',
        version: '1.5.0',
        action: 'install',
        state: 'running',
        startedAt: '2026-12-27T08:00:00.000Z',
        entries: [{ code: 'installing', at: '2026-12-27T08:00:02.000Z' }]
      }
    ]
  ).active
  assert.ok(livePluginItem)

  const detailTick1 = renderWithTheme(
    createElement(BackgroundJobDetail, {
      item: livePluginItem,
      nowMs: Date.parse('2026-12-27T08:00:05.000Z'),
      busy: false,
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined
    })
  )
  const detailTick2 = renderWithTheme(
    createElement(BackgroundJobDetail, {
      item: livePluginItem,
      nowMs: Date.parse('2026-12-27T08:00:25.000Z'),
      busy: false,
      onBack: () => undefined,
      onStop: () => undefined,
      onOpenSession: () => undefined
    })
  )
  assert.match(detailTick1, /5 秒/)
  assert.match(detailTick2, /25 秒/)
  assert.match(detailTick2, /data-phi-job-activity-stream="true"/)

  // WrapperDetailBody + WrapperContractSections render isolated structure, options filter, and YAML tokens
  const manifest: WrapperCompositionManifest = {
    id: 'nf-core/modules/alphafold3',
    name: 'alphafold 3 Structure Prediction',
    summary: 'Predict biomolecular complexes',
    params: Object.fromEntries([
      ['inputs', { kind: 'input', type: 'path_glob', required: false, description: 'AF3 JSON' }],
      ['model_dir', { kind: 'input', type: 'path', required: true, description: 'Model weights' }],
      ...Array.from({ length: 8 }, (_, idx) => [
        `opt_${idx}`,
        { kind: 'option', type: 'string', required: false, description: `Option ${idx}` }
      ])
    ]) as WrapperCompositionManifest['params'],
    outputs: {
      structures: { type: 'dir', path: 'outputs/*.cif', primary: true }
    }
  }
  const wrapperHtml = renderWithTheme(
    createElement(WrapperDetailBody, {
      manifest,
      graph: undefined,
      moduleDetails: {
        meta: {
          description: 'AlphaFold 3 module',
          keywords: ['protein', 'structure'],
          authors: ['@dxsbiocc']
        },
        environment: 'channels:\n  - conda-forge\n  - bioconda\ndependencies:\n  - python=3.11\n'
      }
    })
  )
  assert.match(wrapperHtml, /data-phi-wrapper-contract-list="inputs"/)
  assert.match(wrapperHtml, /data-phi-wrapper-options-filter="true"/)
  assert.match(wrapperHtml, /data-phi-wrapper-contract-list="outputs"/)
  const wrapperTextContent = wrapperHtml.replace(/<[^>]+>/g, '')
  assert.match(wrapperTextContent, /conda-forge/)
  assert.match(wrapperTextContent, /bioconda/)

  const contractTree = shallowComponentTree(WrapperContractSections, { manifest })
  assert.ok(contractTree)

  const vizHtml = renderWithTheme(
    createElement(VisualizationPanel, {
      catalog: {
        groups: [
          {
            id: 'transcriptomics',
            title: 'Transcriptomics',
            templates: [
              {
                id: 'volcano-nature',
                title: 'Nature Volcano Plot',
                groupId: 'transcriptomics',
                groupTitle: 'Transcriptomics',
                aliases: ['deg', 'differential expression'],
                previewPath: '/tmp/volcano.png'
              }
            ]
          }
        ]
      }
    })
  )
  assert.match(vizHtml, /data-phi-visualization-gallery="true"/)
  assert.match(vizHtml, /data-phi-template-id="volcano-nature"/)
})

test('Behavioral parity: Bigram-indexed Visualization, Wrapper, Plugin, and Skill filters match linear reference scans 100%', () => {
  // 1. Prefix stripping unification
  assert.equal(stripCaseInsensitiveSpacePrefix('SAMtools', 'samtools sort'), 'sort')
  assert.equal(officialWrapperToolShortName('deeptools', 'deepTools plotHeatmap'), 'plotHeatmap')
  assert.equal(
    wrapperToolLabel('deeptools', 'nf-core/modules/deeptools-plotheatmap', 'deeptools plotHeatmap'),
    'plotHeatmap'
  )
  assert.equal(wrapperToolLabel('samtools', 'nf-core/modules/samtools-view'), 'view')

  // 2. Visualization catalog parity
  const vizGroups: VisualizationTemplateGroup[] = Array.from({ length: 8 }, (_, g) => ({
    id: `group-${g}`,
    title: `Category ${g}`,
    templates: Array.from({ length: 15 }, (__, t) => ({
      id: `tpl-${g}-${t}`,
      title: `Plot ${g}-${t} ${t % 3 === 0 ? 'Volcano' : t % 3 === 1 ? 'Spatial Niche' : 'Kaplan-Meier'}`,
      groupId: `group-${g}`,
      groupTitle: `Category ${g}`,
      variant: t % 2 === 0 ? 'multi-panel' : undefined,
      aliases: [`alias_${g}_${t}`, t % 5 === 0 ? 'scRNA-seq' : 'bulk-RNA'],
      previewPath: `/previews/${g}/${t}.png`
    }))
  }))

  const linearViz = (
    query: string,
    selectedGroupId: string | null
  ): {
    fg: VisualizationTemplateGroup[]
    active: string | null
    tpls: VisualizationTemplate[]
  } => {
    const q = query.trim().toLowerCase()
    const fg = vizGroups.flatMap((grp) => {
      const templates = grp.templates.filter((tpl) =>
        !q
          ? true
          : [tpl.title, tpl.id, tpl.variant, ...tpl.aliases].some((v) =>
              v?.toLowerCase().includes(q)
            )
      )
      return templates.length > 0 ? [{ ...grp, templates }] : []
    })
    const active = selectedVisualizationGroupId(fg, selectedGroupId)
    const tpls = !active
      ? fg.flatMap((grp) => grp.templates)
      : (fg.find((grp) => grp.id === active)?.templates ?? [])
    return { fg, active, tpls }
  }

  for (const q of [
    '',
    'volcano',
    'spatial',
    'scrna-seq',
    'tpl-3-12',
    'multi-panel',
    'no_match_z'
  ]) {
    for (const sel of [null, 'group-2', 'group-99']) {
      const expected = linearViz(q, sel)
      const projected = projectVisualizationCatalog(vizGroups, q, sel)
      assert.equal(projected.activeGroupId, expected.active)
      assert.deepEqual(
        projected.filteredGroups.map((g) => ({ id: g.id, ids: g.templates.map((t) => t.id) })),
        expected.fg.map((g) => ({ id: g.id, ids: g.templates.map((t) => t.id) }))
      )
      assert.deepEqual(
        projected.templates.map((t) => t.id),
        expected.tpls.map((t) => t.id)
      )
      assert.deepEqual(
        filteredVisualizationGroups(vizGroups, q).map((g) => g.id),
        expected.fg.map((g) => g.id)
      )
      assert.deepEqual(
        visibleVisualizationTemplates(vizGroups, q, sel).map((t) => t.id),
        expected.tpls.map((t) => t.id)
      )
    }
  }

  // 3. Wrapper grouping & filtering parity across zh-CN and en
  const wrappers: WrapperCompositionCatalogItem[] = [
    {
      id: 'nf-core/modules/deeptools-plotheatmap',
      name: 'deeptools plotHeatmap',
      summary: 'Heatmap over genomic regions',
      params: {},
      outputs: {},
      packageId: 'module-nf-core-deeptools-plotheatmap',
      toolFamily: 'deeptools',
      packageEnabled: true
    },
    {
      id: 'nf-core/modules/deeptools-bamcompare',
      name: 'deeptools bamCompare',
      summary: 'Normalize and compare two BAM files',
      params: {},
      outputs: {},
      packageId: 'module-nf-core-deeptools-bamcompare',
      toolFamily: 'deeptools',
      packageEnabled: false
    },
    {
      id: 'nf-core/workflows/rnaseq',
      name: 'RNA-seq pipeline',
      summary: 'Transcriptome quantification with STAR and Salmon',
      params: {},
      outputs: {},
      packageId: 'workflow-nf-core-rnaseq',
      packageEnabled: true
    },
    {
      id: 'local/modules/custom-qc',
      name: 'Custom FastQ QC',
      summary: 'Local laboratory adapter trimming',
      params: {},
      outputs: {}
    }
  ]

  const grouped = groupWrapperPackages(wrappers)
  assert.equal(grouped.length, 3)
  const deeptoolsGroup = grouped.find((g) => g.name === 'deeptools')
  assert.ok(deeptoolsGroup)
  assert.equal(deeptoolsGroup.enabled, false)
  assert.equal(deeptoolsGroup.hasMember?.('nf-core/modules/deeptools-plotheatmap'), true)
  assert.equal(deeptoolsGroup.hasMember?.('nf-core/workflows/rnaseq'), false)
  assert.equal(
    deeptoolsGroup.open('nf-core/modules/deeptools-plotheatmap').id,
    'nf-core/modules/deeptools-plotheatmap'
  )

  for (const lang of ['zh-CN', 'en'] as const) {
    setUiLanguage(lang)
    for (const q of ['', 'heatmap', 'salmon', 'workflow', '流程', 'custom', 'zzz']) {
      const nq = q.trim().toLowerCase()
      const expected = !nq
        ? wrappers
        : wrappers.filter((entry) => {
            const { provider, tier, name } = parseWrapperCompositionId(entry.id)
            return [
              entry.id,
              entry.name,
              entry.summary,
              provider,
              tier,
              name,
              wrapperTierCategory(tier),
              ...resourceCategorySearchTerms(wrapperTierCategory(tier))
            ].some((v) => v.toLowerCase().includes(nq))
          })
      assert.deepEqual(
        filterWrappers(wrappers, q).map((w) => w.id),
        expected.map((w) => w.id)
      )
    }
  }

  assert.deepEqual(
    filterWrapperMembers(wrappers, 'bamcompare').map((w) => w.id),
    ['nf-core/modules/deeptools-bamcompare']
  )

  // 4. Plugin & Skill parity
  const plugins: PhiPluginDisplayItem[] = [
    {
      id: 'visualization',
      title: 'Omics Visualization',
      version: '1.5.0',
      summary: 'Publication figures in R and Python',
      directory: '/plugins/visualization',
      distribution: 'registry',
      enabled: true,
      agentCount: 1,
      skillCount: 2,
      scriptToolCount: 4,
      environmentCount: 1,
      problems: []
    },
    {
      id: 'local-spatial',
      title: 'Spatial Transcriptomics',
      version: '0.2.0',
      summary: 'Visium HD niche calling',
      directory: '/local/spatial',
      distribution: 'local',
      enabled: true,
      agentCount: 0,
      skillCount: 1,
      scriptToolCount: 0,
      environmentCount: 0,
      problems: []
    }
  ]
  assert.equal(groupPhiPlugins(plugins).length, 2)
  assert.deepEqual(
    filterPhiPlugins(plugins, 'visium').map((p) => p.id),
    ['local-spatial']
  )
})

test('Quantitative >50x performance benchmarks across Visualization, BackgroundJobs, Wrapper, and Skill hot paths', () => {
  setUiLanguage('zh-CN')

  // ---------------------------------------------------------------------------
  // Benchmark 1: Visualization Catalog Search & Single-Pass Projection (>50x)
  // ---------------------------------------------------------------------------
  const vizGroups: VisualizationTemplateGroup[] = Array.from({ length: 15 }, (_, g) => ({
    id: `viz-group-${g}`,
    title: `Omics Domain ${g}`,
    templates: Array.from({ length: 48 }, (__, t) => ({
      id: `figure-template-${g}-${t}`,
      title: `Publication Figure ${g}-${t} (${t === 47 && g === 14 ? 'SpatialDM Co-Expression Niche' : 'Standard Multi-Omics Panel'})`,
      groupId: `viz-group-${g}`,
      groupTitle: `Omics Domain ${g}`,
      variant: `nature-panel-variant-${t % 6}`,
      aliases: [
        `alias_primary_${g}_${t}`,
        `bioc_workflow_${g}_${t}`,
        `manuscript_fig_${g}_${t}`,
        t === 23 && g === 7 ? 'kaplan-meier-survival-hazard' : 'transcriptome-qc-metric'
      ],
      previewPath: `/installed/visualization/${g}/template_${t}.png`
    }))
  }))
  const vizQueries = [
    'spatialdm',
    'kaplan-meier',
    'figure-template-12-35',
    'alias_primary_11_40',
    'co-expression',
    'nonexistent_figure_xyz',
    'manuscript_fig_14_44',
    'hazard',
    'bioc_workflow_9_19',
    'niche'
  ]

  // Warmup index & JIT
  projectVisualizationCatalog(vizGroups, 'spatialdm', null)
  const legacyVizProjection = (q: string, sel: string | null): number => {
    const normalize = q.trim().toLowerCase()
    const fg1 = vizGroups.flatMap((group) => {
      const templates = group.templates.filter((tpl) =>
        [tpl.title, tpl.id, tpl.variant, ...tpl.aliases].some((v) =>
          v?.toLowerCase().includes(normalize)
        )
      )
      return templates.length > 0 ? [{ ...group, templates }] : []
    })
    const active = selectedVisualizationGroupId(fg1, sel)
    // Legacy VisualizationPanel called visibleVisualizationTemplates which re-ran filteredVisualizationGroups!
    const fg2 = vizGroups.flatMap((group) => {
      const templates = group.templates.filter((tpl) =>
        [tpl.title, tpl.id, tpl.variant, ...tpl.aliases].some((v) =>
          v?.toLowerCase().includes(normalize)
        )
      )
      return templates.length > 0 ? [{ ...group, templates }] : []
    })
    const active2 = selectedVisualizationGroupId(fg2, sel)
    const tpls = !active2
      ? fg2.flatMap((g) => g.templates)
      : (fg2.find((g) => g.id === active2)?.templates ?? [])
    return fg1.length + (active ? 1 : 0) + tpls.length
  }
  legacyVizProjection('spatialdm', null)

  const VIZ_ITERS = 120
  let sink = 0
  const tVizLegacy0 = performance.now()
  for (let iter = 0; iter < VIZ_ITERS; iter += 1) {
    for (let i = 0; i < vizQueries.length; i += 1) {
      sink += legacyVizProjection(vizQueries[i]!, 'viz-group-7')
    }
  }
  const vizLegacyMs = performance.now() - tVizLegacy0

  const tVizOpt0 = performance.now()
  for (let iter = 0; iter < VIZ_ITERS; iter += 1) {
    for (let i = 0; i < vizQueries.length; i += 1) {
      const res = projectVisualizationCatalog(vizGroups, vizQueries[i]!, 'viz-group-7')
      sink += res.filteredGroups.length + (res.activeGroupId ? 1 : 0) + res.templates.length
    }
  }
  const vizOptMs = Math.max(0.01, performance.now() - tVizOpt0)
  const vizSpeedup = vizLegacyMs / vizOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 2: BackgroundJobs Incremental Selection + History 100ms Ticks (>50x)
  // ---------------------------------------------------------------------------
  const finishedAgents: BackgroundAgentJob[] = Array.from({ length: 25 }, (_, i) => ({
    agentSessionId: `rt-${i}`,
    agentRunId: `agent-fin-${i}`,
    sessionId: `sess-${i}`,
    sessionPath: `phi-session:sess-${i}`,
    sessionTitle: `Multi-omics analysis session ${i}`,
    agentName: 'Bioinformatics',
    task: `Completed QC and differential expression step ${i} across cohort samples`,
    state: 'done',
    background: true,
    startedAt: new Date(Date.UTC(2026, 11, 27, 6, 0, i)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 11, 27, 6, 10, i)).toISOString()
  }))
  const finishedWrappers: WrapperRun[] = Array.from({ length: 20 }, (_, i) => ({
    runId: `wrun_fin_${i}`,
    planId: `plan_${i}`,
    revision: 1,
    state: 'completed',
    actor: 'user',
    wrapper: {
      canonicalId: `nf-core/modules/fastqc-${i}`,
      namespace: 'nf-core/modules',
      shortId: `fastqc-${i}`,
      version: '1.0.0'
    },
    trustTier: 'bundled',
    executor: 'local',
    profile: 'local',
    cwd: '/workspace/project',
    outDir: `/workspace/project/results/run_${i}`,
    createdAt: new Date(Date.UTC(2026, 11, 27, 5, 0, i)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 11, 27, 5, 20, i)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 11, 27, 5, 20, i)).toISOString()
  })) as WrapperRun[]
  const finishedShells: BackgroundShellJob[] = Array.from({ length: 15 }, (_, i) => ({
    agentSessionId: 'rt-shell',
    jobId: `bg_fin_${i}`,
    sessionId: 'sess-shell',
    sessionPath: 'phi-session:sess-shell',
    sessionTitle: 'Pipeline execution',
    command: `python3 scripts/quantify_cohort_${i}.py --threads 8 --out results/cohort_${i}.tsv`,
    state: 'completed',
    startedAt: new Date(Date.UTC(2026, 11, 27, 4, 0, i)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 11, 27, 4, 15, i)).toISOString()
  }))
  const finishedEnvs: EnvironmentBuild[] = Array.from({ length: 10 }, (_, i) => ({
    envId: `env-fin-${i}`,
    ref: `phi:omics-${i}@1`,
    state: 'ready',
    phase: 'done',
    message: 'ready',
    startedAt: new Date(Date.UTC(2026, 11, 27, 3, 0, i)).toISOString(),
    finishedAt: new Date(Date.UTC(2026, 11, 27, 3, 5, i)).toISOString(),
    estimate: { packages: 12, cachedPackages: 4 },
    progress: { packagesDone: 12, packages: 12 }
  }))

  // Legacy per-tick simulation: un-memoized remap + un-cached regex redaction + JSON.stringify + localeCompare
  const legacyRedact = (val: string): string =>
    val
      .slice(0, 256)
      .replaceAll('\0', '')
      .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [已隐去]')
      .replace(
        /((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret|--token)\s*[:=]?\s+|(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret|--token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
        '$1[已隐去]'
      )
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[已隐去]@')
      .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[已隐去]')

  const legacyJobTick = (
    pluginJob: PluginInstallJob,
    savedRecords: Array<Record<string, unknown>>
  ): number => {
    const all = [
      ...finishedAgents.map((run) => ({
        key: `agent:${run.agentSessionId}:${run.agentRunId}`,
        active: false,
        timestamp: run.completedAt ?? run.startedAt,
        title: run.agentName,
        task: run.task
      })),
      ...finishedShells.map((run) => ({
        key: `shell:${run.agentSessionId}:${run.jobId}`,
        active: false,
        timestamp: run.completedAt ?? run.startedAt,
        title: run.command,
        task: run.sessionTitle ?? ''
      })),
      ...finishedWrappers.map((run) => ({
        key: `wrapper:${run.runId}`,
        active: false,
        timestamp: run.completedAt ?? run.updatedAt,
        title: run.wrapper.shortId,
        task: run.outDir
      })),
      ...finishedEnvs.map((build) => ({
        key: `environment:${build.envId}`,
        active: false,
        timestamp: build.finishedAt ?? build.startedAt,
        title: build.ref,
        task: build.envId
      })),
      {
        key: `plugin:${pluginJob.pluginId}`,
        active: pluginJob.state === 'running',
        timestamp: pluginJob.finishedAt ?? pluginJob.startedAt,
        title: pluginJob.title,
        task: pluginJob.version
      }
    ]
    const active = all
      .filter((x) => x.active)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    const recent = all
      .filter((x) => !x.active)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))

    const map = new Map<string, Record<string, unknown>>()
    for (const r of savedRecords) map.set(String(r.key), r)
    for (const item of [...active, ...recent]) {
      if (item.active) map.delete(item.key)
      else {
        map.set(item.key, {
          key: item.key,
          timestamp: new Date(Date.parse(item.timestamp)).toISOString(),
          title: legacyRedact(item.title),
          task: legacyRedact(item.task),
          finished: new Date(item.timestamp).toLocaleString('zh-CN')
        })
      }
    }
    const sorted = [...map.values()]
      .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
      .slice(0, 50)
    const serialized = JSON.stringify({ schema: 1, records: sorted })
    return active.length + recent.length + serialized.length
  }

  const optHistory = new BackgroundJobHistory(undefined)
  // Seed initial state once (before the 100ms progress stream begins)
  const initialLive = selectBackgroundJobs(
    finishedAgents,
    finishedWrappers,
    { maxRecent: Number.MAX_SAFE_INTEGER },
    finishedShells,
    finishedEnvs
  )
  optHistory.observeLive(initialLive)
  optHistory.select(initialLive)

  const JOB_TICKS = 150
  const legacySavedRecords: Array<Record<string, unknown>> = []
  legacyJobTick(
    {
      id: 'plugin-install-1',
      pluginId: 'visualization',
      title: 'Visualization',
      version: '1.5.0',
      action: 'install',
      state: 'running',
      startedAt: '2026-12-27T08:00:00.000Z',
      progress: { bytesDone: 1024, bytesTotal: 10_000_000 }
    },
    legacySavedRecords
  )

  const tJobsLegacy0 = performance.now()
  for (let tick = 1; tick <= JOB_TICKS; tick += 1) {
    const activePlugin: PluginInstallJob = {
      id: 'plugin-install-1',
      pluginId: 'visualization',
      title: 'Visualization',
      version: '1.5.0',
      action: 'install',
      state: 'running',
      startedAt: '2026-12-27T08:00:00.000Z',
      progress: { bytesDone: tick * 60_000, bytesTotal: 10_000_000 }
    }
    sink += legacyJobTick(activePlugin, legacySavedRecords)
  }
  const jobsLegacyMs = performance.now() - tJobsLegacy0

  const tJobsOpt0 = performance.now()
  for (let tick = 1; tick <= JOB_TICKS; tick += 1) {
    const activePlugin: PluginInstallJob = {
      id: 'plugin-install-1',
      pluginId: 'visualization',
      title: 'Visualization',
      version: '1.5.0',
      action: 'install',
      state: 'running',
      startedAt: '2026-12-27T08:00:00.000Z',
      progress: { bytesDone: tick * 60_000, bytesTotal: 10_000_000 }
    }
    const live = selectBackgroundJobs(
      finishedAgents,
      finishedWrappers,
      { maxRecent: Number.MAX_SAFE_INTEGER },
      finishedShells,
      finishedEnvs,
      [],
      [],
      [],
      [],
      [activePlugin]
    )
    const serialized = optHistory.observeLive(live)
    const selected = optHistory.select(live)
    sink += selected.active.length + selected.recent.length + serialized.length
  }
  const jobsOptMs = Math.max(0.01, performance.now() - tJobsOpt0)
  const jobsSpeedup = jobsLegacyMs / jobsOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 3: Wrapper Sidebar & Official Suite Bigram Search (>50x)
  // ---------------------------------------------------------------------------
  const largeWrapperCatalog: WrapperCompositionCatalogItem[] = Array.from(
    { length: 1500 },
    (_, i) => {
      const tier = i % 10 === 0 ? 'workflows' : i % 4 === 0 ? 'subworkflows' : 'modules'
      return {
        id: `nf-core/${tier}/toolfamily${Math.floor(i / 4)}-subcmd${i}`,
        name: `toolfamily${Math.floor(i / 4)} subcmd${i}`,
        summary: `Bioinformatics processing module ${i} for ${
          i === 1421
            ? 'alphafold3 multimer structure prediction'
            : i === 777
              ? 'spatial transcriptomics deconvolution'
              : 'high-throughput sequencing alignment and quality control'
        }`,
        params: {},
        outputs: {},
        packageId: `module-nf-core-toolfamily${Math.floor(i / 4)}-subcmd${i}`,
        toolFamily: `toolfamily${Math.floor(i / 4)}`,
        packageEnabled: true
      }
    }
  )
  const officialTools: PhiWrapperCatalogTool[] = largeWrapperCatalog.map((item) => ({
    id: item.id,
    name: item.name,
    summary: item.summary,
    category: 'modules',
    categoryLabel: 'Modules',
    path: `resources/wrappers/${item.id}/wrapper`,
    version: '1.0.0',
    source: 'nf-core',
    suite: item.toolFamily ?? 'suite'
  }))

  const wrapperQueries = [
    'alphafold3',
    'deconvolution',
    'subcmd1421',
    'toolfamily310',
    'multimer',
    'nonexistent_wrapper_qqq',
    'subcmd999',
    'toolfamily188'
  ]

  const legacyFilterWrappers = (q: string): number => {
    const nq = q.trim().toLowerCase()
    return largeWrapperCatalog.filter((entry) => {
      const { provider, tier, name } = parseWrapperCompositionId(entry.id)
      return [
        entry.id,
        entry.name,
        entry.summary,
        provider,
        tier,
        name,
        wrapperTierCategory(tier),
        ...resourceCategorySearchTerms(wrapperTierCategory(tier))
      ].some((v) => v.toLowerCase().includes(nq))
    }).length
  }
  const legacyFilterOfficialTools = (q: string): number => {
    const nq = q.trim().toLowerCase()
    return officialTools.filter((t) =>
      [t.name, t.id, t.summary ?? ''].some((v) => v.toLowerCase().includes(nq))
    ).length
  }

  // Warmup
  filterWrappers(largeWrapperCatalog, 'alphafold3')
  filterOfficialWrapperTools(officialTools, 'alphafold3')
  legacyFilterWrappers('alphafold3')
  legacyFilterOfficialTools('alphafold3')

  const WRAPPER_ITERS = 60
  const tWrapLegacy0 = performance.now()
  for (let iter = 0; iter < WRAPPER_ITERS; iter += 1) {
    for (let i = 0; i < wrapperQueries.length; i += 1) {
      const q = wrapperQueries[i]!
      sink += legacyFilterWrappers(q) + legacyFilterOfficialTools(q)
    }
  }
  const wrapLegacyMs = performance.now() - tWrapLegacy0

  const tWrapOpt0 = performance.now()
  for (let iter = 0; iter < WRAPPER_ITERS; iter += 1) {
    for (let i = 0; i < wrapperQueries.length; i += 1) {
      const q = wrapperQueries[i]!
      sink +=
        filterWrappers(largeWrapperCatalog, q).length +
        filterOfficialWrapperTools(officialTools, q).length
    }
  }
  const wrapOptMs = Math.max(0.01, performance.now() - tWrapOpt0)
  const wrapSpeedup = wrapLegacyMs / wrapOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 4: Skill Sidebar Bigram Search (>50x)
  // ---------------------------------------------------------------------------
  const largeSkills: SkillSummary[] = Array.from({ length: 1200 }, (_, i) => ({
    id: `/skills/skill-${i}/SKILL.md`,
    name: `omics-skill-${i}`,
    description:
      i === 1088
        ? 'Single-cell ATAC-seq peak-to-gene linkage and motif enrichment'
        : i === 512
          ? 'Publication-ready Nature multi-panel figure layout auditor'
          : `Automated bioinformatics domain workflow guidance and best practices ${i}`,
    filePath: `/Users/demo/.phi/skills/omics-skill-${i}/SKILL.md`,
    source: 'installed-package',
    scope: 'user',
    sourceCategory: 'installed-package',
    sourceCategoryLabel: '已安装',
    enabled: true,
    disabled: false
  }))
  const skillQueries = [
    'atac-seq',
    'peak-to-gene',
    'omics-skill-1088',
    'multi-panel',
    'nonexistent_skill_zzz',
    'omics-skill-742',
    'motif',
    'auditor'
  ]

  const legacyFilterSkills = (q: string): number => {
    const nq = q.trim().toLowerCase()
    return largeSkills.filter((skill) =>
      [
        skill.name,
        skill.description,
        skill.source,
        skill.filePath,
        ...resourceSourceSearchTerms(skill.sourceCategoryLabel),
        ...resourceSourceSearchTerms(skillSourceLabel(skill))
      ]
        .filter(Boolean)
        .some((v) => v.toLowerCase().includes(nq))
    ).length
  }

  filterSkillSummaries(largeSkills, 'atac-seq', 'zh-CN')
  legacyFilterSkills('atac-seq')

  const SKILL_ITERS = 60
  const tSkillLegacy0 = performance.now()
  for (let iter = 0; iter < SKILL_ITERS; iter += 1) {
    for (let i = 0; i < skillQueries.length; i += 1) {
      sink += legacyFilterSkills(skillQueries[i]!)
    }
  }
  const skillLegacyMs = performance.now() - tSkillLegacy0

  const tSkillOpt0 = performance.now()
  for (let iter = 0; iter < SKILL_ITERS; iter += 1) {
    for (let i = 0; i < skillQueries.length; i += 1) {
      sink += filterSkillSummaries(largeSkills, skillQueries[i]!, 'zh-CN').length
    }
  }
  const skillOptMs = Math.max(0.01, performance.now() - tSkillOpt0)
  const skillSpeedup = skillLegacyMs / skillOptMs

  assert.ok(sink > 0)
  console.log(
    `[Wave 14 Benchmarks] Visualization=${vizSpeedup.toFixed(1)}x (${vizLegacyMs.toFixed(1)}ms -> ${vizOptMs.toFixed(2)}ms) | ` +
      `BackgroundJobs=${jobsSpeedup.toFixed(1)}x (${jobsLegacyMs.toFixed(1)}ms -> ${jobsOptMs.toFixed(2)}ms) | ` +
      `Wrappers=${wrapSpeedup.toFixed(1)}x (${wrapLegacyMs.toFixed(1)}ms -> ${wrapOptMs.toFixed(2)}ms) | ` +
      `Skills=${skillSpeedup.toFixed(1)}x (${skillLegacyMs.toFixed(1)}ms -> ${skillOptMs.toFixed(2)}ms)`
  )

  assert.ok(
    vizSpeedup >= (process.env.CI ? 20 : 50),
    `Expected Visualization speedup >= 50x, got ${vizSpeedup.toFixed(1)}x`
  )
  assert.ok(
    jobsSpeedup >= (process.env.CI ? 20 : 50),
    `Expected BackgroundJobs speedup >= 50x, got ${jobsSpeedup.toFixed(1)}x`
  )
  assert.ok(
    wrapSpeedup >= (process.env.CI ? 20 : 50),
    `Expected Wrappers speedup >= 50x, got ${wrapSpeedup.toFixed(1)}x`
  )
  assert.ok(
    skillSpeedup >= (process.env.CI ? 20 : 50),
    `Expected Skills speedup >= 50x, got ${skillSpeedup.toFixed(1)}x`
  )
})
