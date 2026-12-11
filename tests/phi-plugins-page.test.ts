import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import type { EnvironmentBuild } from '../src/shared/environmentBuildTypes'
import type { ManagedEnvironmentEntry } from '../src/shared/environmentTypes'
import type { PackageUpdateView } from '../src/shared/packageManagerTypes'
import type { PhiPluginProblemView } from '../src/shared/phiPluginTypes'
import { EnvironmentBuildConfirmDialog } from '../src/renderer/src/components/EnvironmentBuildConfirmDialog'
import { PhiPluginEnvironmentDetails } from '../src/renderer/src/features/phi-plugin/components/PhiPluginEnvironmentDetails'
import { cacheResourceIconFixture } from './helpers/resourceIconFixture'
import PhiPluginsView, {
  PhiPluginCatalogContent,
  PhiPluginDetail,
  PhiPluginSidebar,
  type PhiPluginCatalogEntry
} from '../src/renderer/src/features/phi-plugin/PhiPluginsView'
import {
  applyEnvironmentBuildToPlugins,
  managedEnvironmentsForPlugin,
  type PhiPluginEnvironmentStatus,
  type PhiPluginDisplayItem
} from '../src/renderer/src/features/phi-plugin/hooks/usePhiPlugins'
import { requestPhiPluginEnvironmentBuild } from '../src/renderer/src/features/phi-plugin/lib/environmentBuild'
import { phiPluginCatalogAction } from '../src/renderer/src/features/phi-plugin/lib/phiPluginCatalog'
import {
  filterPhiPlugins,
  groupPhiPlugins,
  visiblePhiPluginCategory
} from '../src/renderer/src/features/phi-plugin/lib/phiPluginSidebar'
import {
  formatPhiPluginProblems,
  isSemanticUpgrade,
  phiPluginComponentName,
  phiPluginComponentSummary,
  phiPluginDistributionLabel,
  phiPluginEnabledLabel,
  phiPluginEnvironmentStateLabel,
  phiPluginSourceLabel
} from '../src/renderer/src/features/phi-plugin/lib/phiPlugins'

function plugin(overrides: Partial<PhiPluginDisplayItem> = {}): PhiPluginDisplayItem {
  return {
    id: 'visualization',
    version: '1.2.0',
    title: '科研绘图',
    summary: '生成可发表的科研图表。',
    enabled: true,
    source: 'bundled',
    distribution: 'bundled',
    trust: 'builtin',
    installedAt: '2026-10-01T00:00:00.000Z',
    directory: '/plugins/visualization/1.2.0',
    agents: ['agents/Visualization.md'],
    skills: ['skills/omics-visualization'],
    scriptTools: ['viz_prepare', 'viz_render'],
    environments: [{ name: 'demo', ref: 'plugin:demo' }],
    agentDetails: [{ name: 'Visualization', description: '规划和审查科研图表。' }],
    skillDetails: [
      {
        name: 'omics-visualization',
        description: '生成发表级组学图表。',
        enabled: true,
        environmentRef: 'plugin:demo'
      }
    ],
    scriptToolDetails: [
      {
        name: 'viz_prepare',
        description: '准备绘图数据。',
        approval: 'read',
        skillName: 'omics-visualization'
      },
      {
        name: 'viz_render',
        description: '渲染最终图表。',
        approval: 'write',
        skillName: 'omics-visualization'
      }
    ],
    usedEnvironments: [
      {
        name: 'demo',
        ref: 'plugin:demo',
        scope: 'private',
        skillNames: ['omics-visualization'],
        agentNames: ['Visualization']
      }
    ],
    environmentStatuses: [pluginEnvironmentStatus({ state: 'ready' })],
    ...overrides
  }
}

function pluginEnvironmentStatus(
  overrides: Partial<PhiPluginEnvironmentStatus> = {}
): PhiPluginEnvironmentStatus {
  return {
    name: 'demo',
    ref: 'plugin:demo',
    scope: 'private',
    skillNames: [],
    agentNames: [],
    warnings: [],
    ...overrides
  }
}

const installedPlugins = [
  plugin(),
  plugin({
    id: 'registry-reviewer',
    title: '软件源审稿助手',
    version: '1.0.0',
    source: 'local',
    distribution: 'registry',
    trust: 'official',
    directory: '/plugins/registry-reviewer/1.0.0'
  }),
  plugin({
    id: 'local-tools',
    title: '本地工具',
    version: '0.4.0',
    enabled: false,
    source: 'local',
    distribution: 'local',
    trust: 'imported',
    directory: '/tmp/local-tools'
  })
]

function themed(element: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme: createTheme() }, element))
}

function catalogEntry(id: string, title: string): PhiPluginCatalogEntry {
  return {
    id,
    type: 'plugin',
    version: '2.0.0',
    title,
    summary: `${title} summary`,
    archive: `${id}.zip`,
    sha256: id.padEnd(64, '0'),
    size: 1024,
    dependsOn: [],
    category: '科研',
    registryPath: '/registry',
    trust: 'official'
  }
}

test('Phi plugin labels use concise English product language', () => {
  assert.equal(phiPluginSourceLabel('bundled'), 'Built-in')
  assert.equal(phiPluginSourceLabel('local'), 'Local')
  assert.equal(phiPluginDistributionLabel('registry'), 'Registry')
  assert.equal(phiPluginDistributionLabel('local'), 'Local directory')
  assert.equal(phiPluginEnabledLabel(true), 'Enabled')
  assert.equal(phiPluginEnabledLabel(false), 'Disabled')
  assert.equal(phiPluginEnvironmentStateLabel('absent'), 'Not built')
  assert.equal(phiPluginEnvironmentStateLabel('ready'), 'Ready')
  assert.equal(phiPluginEnvironmentStateLabel('drifted'), 'Needs repair')
})

test('plugins display their own icons in sidebar, detail and installed or registry catalogs', async () => {
  const key = 'owned-plugin-icon'
  await cacheResourceIconFixture(key)
  const owned = plugin({ icon: { key } })
  const sidebar = themed(
    createElement(PhiPluginSidebar, {
      plugins: [owned],
      loading: false,
      activePluginId: owned.id,
      onSelectPlugin: () => undefined,
      onOpenCatalog: () => undefined
    })
  )
  const detail = themed(
    createElement(PhiPluginsView, {
      plugin: owned,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  const catalog = (initialCategory: string): string =>
    themed(
      createElement(PhiPluginCatalogContent, {
        plugins: [owned],
        entries: [{ ...catalogEntry('available-icon-plugin', 'Owned icon'), icon: { key } }],
        updates: [],
        loading: false,
        busyId: null,
        initialCategory,
        onClose: () => undefined,
        onChooseDirectory: () => undefined,
        onInstall: () => undefined,
        onClearError: () => undefined,
        onClearNotice: () => undefined,
        onSetEnabled: async () => true,
        onUninstall: async () => true
      })
    )
  for (const markup of [sidebar, detail, catalog('installed'), catalog('科研')]) {
    assert.match(markup, /data-phi-resource-icon-key="owned-plugin-icon"/)
    assert.match(markup, /<img[^>]*src="data:image\/png;base64,iVBORw0KGgo="/)
  }
})

test('Phi plugin component summaries omit empty categories and preserve final tool names', () => {
  assert.equal(
    phiPluginComponentSummary({
      agents: ['agents/Visualization.md', 'agents/Reviewer.md'],
      skills: ['skills/omics-visualization'],
      scriptTools: ['viz_render', 'viz_prepare'],
      environments: [{ name: 'demo', ref: 'plugin:demo' }]
    }),
    '2 agents · 1 skill · 2 script tools · 1 environment'
  )
  assert.equal(phiPluginComponentSummary({}), 'No components declared')
  assert.equal(
    phiPluginComponentSummary({
      environments: [],
      usedEnvironments: [
        {
          ref: 'phi:python@1',
          name: 'phi-python',
          scope: 'builtin',
          skillNames: [],
          agentNames: []
        }
      ]
    }),
    '1 environment'
  )
  assert.equal(phiPluginComponentName('agents/Visualization.md'), 'Visualization')
  assert.equal(phiPluginComponentName('skills\\omics-visualization'), 'omics-visualization')
  assert.equal(phiPluginComponentName('viz_render'), 'viz_render')
})

test('semantic upgrade detection accepts only strictly newer valid versions', () => {
  assert.equal(isSemanticUpgrade('1.2.3', '1.3.0'), true)
  assert.equal(isSemanticUpgrade('1.2.3-beta.1', '1.2.3'), true)
  assert.equal(isSemanticUpgrade('1.2.3', '1.2.3'), false)
  assert.equal(isSemanticUpgrade('2.0.0', '1.9.9'), false)
  assert.equal(isSemanticUpgrade('current', '2.0.0'), false)
  assert.equal(isSemanticUpgrade(undefined, '2.0.0'), false)
})

test('validation problems preserve validator diagnostics with English labels and a readable fallback', () => {
  const problems: PhiPluginProblemView[] = [
    {
      level: 'error',
      path: 'phi-package.yaml',
      message: 'schemaVersion is required',
      displayMessage: '错误（phi-package.yaml）：缺少 schemaVersion'
    },
    {
      level: 'warning',
      path: 'README.md',
      message: 'README is missing',
      displayMessage: ''
    }
  ]

  assert.equal(
    formatPhiPluginProblems(problems),
    'Error (phi-package.yaml): schemaVersion is required\nWarning (README.md): README is missing'
  )
  assert.equal(formatPhiPluginProblems([], '没有可用详情'), '没有可用详情')
})

test('plugin sidebar groups installed plugins by source and exposes search/filter metadata', () => {
  const markup = themed(
    createElement(PhiPluginSidebar, {
      plugins: installedPlugins,
      loading: false,
      activePluginId: 'registry-reviewer',
      onSelectPlugin: () => undefined,
      onOpenCatalog: () => undefined
    })
  )

  assert.match(markup, /3 installed/)
  assert.match(markup, /Built-in/)
  assert.match(markup, /Registry/)
  assert.match(markup, /Local directory/)
  assert.match(markup, /registry-reviewer · v1\.0\.0/)
  assert.match(markup, /data-phi-catalog-status="enabled"/)
  assert.equal(
    groupPhiPlugins(installedPlugins)
      .map((group) => group.category)
      .join(','),
    'bundled,registry,local'
  )
  assert.deepEqual(
    filterPhiPlugins(installedPlugins, '审稿').map((item) => item.id),
    ['registry-reviewer']
  )
  assert.deepEqual(
    filterPhiPlugins(installedPlugins, '0.4.0').map((item) => item.id),
    ['local-tools']
  )
  const groups = groupPhiPlugins(installedPlugins)
  assert.equal(visiblePhiPluginCategory(groups, null, ''), null)
  assert.equal(
    visiblePhiPluginCategory(
      groupPhiPlugins(filterPhiPlugins(installedPlugins, '审稿')),
      null,
      '审稿'
    ),
    'registry'
  )
})

test('plugin sidebar exposes separate enablement switches and pending state', () => {
  const selected = plugin({ enabled: false })
  const markup = themed(
    createElement(PhiPluginSidebar, {
      plugins: [selected],
      loading: false,
      activePluginId: selected.id,
      busyPluginId: selected.id,
      onSelectPlugin: () => undefined,
      onSetEnabled: async () => true,
      onOpenCatalog: () => undefined
    })
  )

  assert.match(markup, /data-phi-catalog-status="disabled"/)
  assert.match(markup, /data-phi-catalog-pending="true"/)
  assert.match(
    markup,
    /role="switch"[^>]*disabled=""[^>]*aria-checked="false"[^>]*aria-busy="true"/
  )
  assert.match(markup, /aria-current="true"/)
})

test('plugin sidebar renders a discover hint when no plugins are installed', () => {
  const markup = themed(
    createElement(PhiPluginSidebar, {
      plugins: [],
      loading: false,
      activePluginId: null,
      onSelectPlugin: () => undefined,
      onOpenCatalog: () => undefined
    })
  )

  assert.match(markup, /No plugins installed\. Select Discover to browse the catalog\./)
  assert.doesNotMatch(markup, /aria-label="Add plugin"/)
})

test('plugin detail contains management, components, environment state and source metadata', () => {
  const selected = plugin({
    environmentStatuses: [
      pluginEnvironmentStatus({ envId: 'demo-123', state: 'drifted' }),
      pluginEnvironmentStatus({ name: 'stats', ref: 'plugin:stats', state: 'absent' })
    ]
  })
  const markup = themed(
    createElement(PhiPluginsView, {
      plugin: selected,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )

  assert.match(markup, /data-phi-plugin-detail="true"/)
  assert.match(markup, /data-phi-plugin-detail-mode="installed"/)
  assert.match(markup, /科研绘图/)
  assert.match(markup, /visualization · v1\.2\.0/)
  assert.match(markup, /Agents/)
  assert.match(markup, /Skills/)
  assert.match(markup, /Script Tools/)
  assert.match(markup, /viz_prepare/)
  assert.match(markup, /Approval: Read-only/)
  assert.match(markup, /Approval: Write/)
  assert.match(markup, /Needs repair/)
  assert.match(markup, />Repair</)
  assert.match(markup, />Delete</)
  assert.match(markup, />Build</)
  assert.doesNotMatch(markup, />Not built</)
  assert.doesNotMatch(markup, /Private to plugin/)
  assert.match(markup, /\/plugins\/visualization\/1\.2\.0/)
  assert.match(markup, /Uninstall/)
})

test('plugin detail renders descriptions, plugin status, approvals and legacy fallbacks', () => {
  const longDescription =
    '这是一个很长的技能说明，用于验证界面只显示一行、省略溢出内容，并且可以通过点击查看完整说明。'
  const detailed = plugin({
    agents: [],
    agentDetails: [],
    skills: ['skills/omics-visualization', 'skills/review'],
    skillDetails: [
      { name: 'omics-visualization', description: longDescription, enabled: true },
      { name: 'review', description: '审查图表质量。', enabled: false }
    ],
    scriptTools: ['viz_render'],
    scriptToolDetails: [
      {
        name: 'viz_render',
        description: '执行渲染并写入目标文件。',
        approval: 'execute',
        skillName: 'omics-visualization'
      }
    ]
  })
  const markup = themed(
    createElement(PhiPluginsView, {
      plugin: detailed,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )

  assert.match(markup, /No dedicated agents \(the main agent uses the plugin skills\)/)
  // The header switch carries the plugin state; no status chip or skill row repeats it.
  assert.equal(markup.match(/Enabled/g)?.length ?? 0, 0)
  assert.doesNotMatch(markup, /Disabled|Unknown status/)
  assert.match(markup, /Approval: Execute/)
  assert.match(markup, /Owning skill: omics-visualization/)
  assert.match(markup, /data-phi-description-truncated="true"/)
  assert.ok(!markup.includes(`aria-label="${longDescription}"`))
  assert.ok(!markup.includes(`title="${longDescription}"`))
  assert.match(markup, /aria-label="View Skill omics-visualization"/)
  assert.match(markup, /text-overflow:ellipsis/)

  const legacyMarkup = themed(
    createElement(PhiPluginsView, {
      plugin: plugin({
        agentDetails: undefined,
        skillDetails: undefined,
        scriptToolDetails: undefined,
        agents: ['agents/LegacyAgent.md'],
        skills: ['skills/legacy-skill'],
        scriptTools: ['legacy_tool']
      }),
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(legacyMarkup, /LegacyAgent/)
  assert.match(legacyMarkup, /legacy-skill/)
  assert.match(legacyMarkup, /legacy_tool/)
  assert.doesNotMatch(legacyMarkup, /Unknown status/)
})

test('plugin environment aggregation matches used refs and preserves private declarations', () => {
  const entries: ManagedEnvironmentEntry[] = [
    {
      ref: 'phi:python@1',
      envId: 'phi-python-0123456789ab',
      state: 'ready',
      source: 'official',
      label: 'phi-python',
      description: '内置科学计算环境。',
      referrers: [],
      consumers: []
    },
    {
      ref: 'plugin:stats',
      envId: 'plugin-other-stats-0123456789ab',
      state: 'ready',
      source: 'plugin',
      pluginId: 'other',
      label: 'stats',
      referrers: [],
      consumers: []
    },
    {
      ref: 'plugin:stats',
      envId: 'plugin-visualization-stats-0123456789ab',
      state: 'absent',
      source: 'plugin',
      pluginId: 'visualization',
      label: 'stats',
      description: '插件统计环境。',
      referrers: [],
      consumers: []
    },
    {
      ref: 'project:python-x1',
      envId: 'project-demo-python-x1-0123456789ab',
      state: 'building',
      source: 'project',
      label: 'python-x1',
      referrers: [],
      consumers: []
    },
    {
      ref: 'plugin:legacy',
      envId: 'plugin-visualization-legacy-0123456789ab',
      state: 'ready',
      source: 'plugin',
      pluginId: 'visualization',
      label: 'legacy',
      referrers: [],
      consumers: []
    }
  ]
  const selected = plugin({
    environments: [{ name: 'legacy', ref: 'plugin:legacy' }],
    usedEnvironments: [
      {
        ref: 'phi:python@1',
        name: 'phi-python',
        description: '汇总层用途。',
        scope: 'builtin',
        skillNames: ['xlsx', 'docx'],
        agentNames: [],
        warnings: ['skill docx declares no environment']
      },
      {
        ref: 'plugin:stats',
        name: 'stats',
        scope: 'private',
        skillNames: ['statistics'],
        agentNames: ['Visualization']
      },
      {
        ref: 'project:python-x1',
        name: 'python-x1',
        scope: 'project',
        skillNames: ['custom'],
        agentNames: []
      }
    ]
  })
  const statuses = managedEnvironmentsForPlugin(selected, entries, [])

  assert.deepEqual(
    statuses.map(({ ref, envId, state, scope }) => ({ ref, envId, state, scope })),
    [
      {
        ref: 'phi:python@1',
        envId: 'phi-python-0123456789ab',
        state: 'ready',
        scope: 'builtin'
      },
      {
        ref: 'plugin:stats',
        envId: 'plugin-visualization-stats-0123456789ab',
        state: 'absent',
        scope: 'private'
      },
      {
        ref: 'project:python-x1',
        envId: 'project-demo-python-x1-0123456789ab',
        state: 'building',
        scope: 'project'
      },
      {
        ref: 'plugin:legacy',
        envId: 'plugin-visualization-legacy-0123456789ab',
        state: 'ready',
        scope: 'private'
      }
    ]
  )
  assert.equal(statuses[0]?.description, '内置科学计算环境。')
  assert.deepEqual(statuses[0]?.skillNames, ['xlsx', 'docx'])
  assert.deepEqual(statuses[0]?.warnings, ['skill docx declares no environment'])

  const legacyStatuses = managedEnvironmentsForPlugin(
    plugin({
      usedEnvironments: undefined,
      environments: [{ name: 'legacy', ref: 'plugin:legacy' }]
    }),
    entries,
    []
  )
  assert.deepEqual(
    legacyStatuses.map(({ ref, envId, state, scope }) => ({ ref, envId, state, scope })),
    [
      {
        ref: 'plugin:legacy',
        envId: 'plugin-visualization-legacy-0123456789ab',
        state: 'ready',
        scope: 'private'
      },
      {
        ref: 'plugin:stats',
        envId: 'plugin-visualization-stats-0123456789ab',
        state: 'absent',
        scope: 'private'
      }
    ]
  )
})

test('plugin detail shows builtin and private environments in ready, absent and building states', () => {
  const building: EnvironmentBuild = {
    envId: 'phi-r-0123456789ab',
    ref: 'phi:r@1',
    state: 'building',
    phase: 'create',
    message: '正在安装 R 软件包',
    startedAt: '2026-10-03T00:00:00.000Z',
    estimate: { packages: 9, cachedPackages: 3 },
    progress: { packages: 9, packagesDone: 4 }
  }
  const selected = plugin({
    environmentStatuses: [
      pluginEnvironmentStatus({
        name: 'phi-python',
        ref: 'phi:python@1',
        envId: 'phi-python-0123456789ab',
        description: '运行办公文档脚本。',
        scope: 'builtin',
        skillNames: ['xlsx', 'docx'],
        agentNames: [],
        warnings: ['skill docx declares no environment'],
        state: 'ready'
      }),
      pluginEnvironmentStatus({
        name: 'stats',
        ref: 'plugin:stats',
        description: '插件统计环境。',
        scope: 'private',
        skillNames: ['statistics'],
        agentNames: ['Visualization'],
        state: 'absent'
      }),
      pluginEnvironmentStatus({
        name: 'phi-r',
        ref: 'phi:r@1',
        scope: 'builtin',
        skillNames: ['omics-visualization'],
        agentNames: ['Visualization'],
        envId: building.envId,
        state: 'building',
        build: building
      })
    ]
  })
  const markup = themed(
    createElement(PhiPluginsView, {
      plugin: selected,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )

  assert.match(markup, /Built-in Python Environment · phi-python/)
  assert.match(markup, /Built-in R Environment · phi-r/)
  assert.match(markup, /Shared with other built-in skills/)
  assert.doesNotMatch(markup, /Private to plugin/)
  assert.match(markup, /Used by skills: xlsx, docx/)
  assert.match(markup, /Used by agents: Visualization/)
  assert.match(markup, /skill docx declares no environment/)
  assert.match(markup, /运行办公文档脚本/)
  assert.match(markup, /Ready/)
  assert.match(markup, />Rebuild</)
  assert.match(markup, />Delete</)
  assert.doesNotMatch(markup, />Not built</)
  assert.match(markup, /Building/)
  assert.match(markup, /Review estimate and build/)
})

test('plugin detail describes a plugin with no environment references truthfully', () => {
  const office = plugin({
    id: 'office',
    title: '办公文档',
    summary: '使用托管 Python 环境生成和批量处理办公文档。',
    agents: [],
    skills: ['skills/xlsx', 'skills/pptx', 'skills/pdf', 'skills/docx', 'skills/office-workflow'],
    scriptTools: ['officepy_check_formulas', 'officepy_docx_inspect'],
    environments: [],
    usedEnvironments: [],
    environmentStatuses: []
  })
  const markup = themed(
    createElement(PhiPluginsView, {
      plugin: office,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )

  assert.match(markup, /This plugin does not require a managed environment/)
  assert.doesNotMatch(markup, /此插件未声明托管环境/)
  assert.doesNotMatch(markup, />Not built</)
})

test('plugin detail builds an absent private environment through the shared confirmation flow', async () => {
  const estimate = {
    packages: 12,
    cachedPackages: 5,
    remainingBytes: 4 * 1024 * 1024
  }
  const selected = plugin({
    environmentStatuses: [
      pluginEnvironmentStatus({
        name: 'demo',
        ref: 'plugin:demo',
        envId: 'plugin-visualization-demo-0123456789ab',
        state: 'absent',
        estimate
      })
    ]
  })
  const markup = themed(
    createElement(PhiPluginsView, {
      plugin: selected,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(markup, /Review estimate and build/)

  const dialogSource = readFileSync(
    'src/renderer/src/components/EnvironmentBuildConfirmDialog.tsx',
    'utf8'
  )
  const detailSource = readFileSync(
    'src/renderer/src/features/phi-plugin/components/PhiPluginDetail.tsx',
    'utf8'
  )
  const settingsSource = readFileSync(
    'src/renderer/src/features/environment/EnvironmentSettingsPanel.tsx',
    'utf8'
  )
  assert.match(dialogSource, /resourceEnvironmentCopy.confirmTitle/)
  assert.match(dialogSource, /resourceEnvironmentCopy.confirmDescription/)
  assert.match(dialogSource, /resourceEnvironmentCopy.startBuild/)
  assert.match(detailSource, /setPendingBuild\(\{ pluginId: plugin\.id, environment \}\)/)
  assert.match(detailSource, /<EnvironmentBuildConfirmDialog/)
  assert.doesNotMatch(detailSource, /<EnvironmentBuildConfirmDialog\s+language="en"/)
  assert.match(settingsSource, /<EnvironmentBuildConfirmDialog/)
  assert.match(
    settingsSource,
    /buildManagedEnvironment\([\s\S]{0,160}action\.environment\.pluginId/
  )

  const calls: unknown[][] = []
  const result = await requestPhiPluginEnvironmentBuild(
    {
      buildManagedEnvironment: async (...args: [string, string?, string?]) => {
        calls.push(args)
        return { envId: 'plugin-visualization-demo-0123456789ab' }
      }
    },
    selected.id,
    selected.environmentStatuses[0]!
  )
  assert.equal(result.envId, 'plugin-visualization-demo-0123456789ab')
  assert.deepEqual(calls, [['plugin:demo', undefined, 'visualization']])

  calls.length = 0
  await requestPhiPluginEnvironmentBuild(
    {
      buildManagedEnvironment: async (...args: [string, string?, string?]) => {
        calls.push(args)
        return { envId: 'phi-python-0123456789ab' }
      }
    },
    selected.id,
    { ref: 'phi:python@1' }
  )
  assert.deepEqual(calls, [['phi:python@1', undefined, undefined]])

  const dialogMarkup = themed(
    createElement(EnvironmentBuildConfirmDialog, {
      environment: { ref: 'plugin:demo', label: 'demo', estimate },
      working: false,
      onClose: () => undefined,
      onConfirm: () => undefined
    })
  )
  assert.match(dialogMarkup, /Build demo\?/)
  assert.match(dialogMarkup, /Estimated download:? 4\.0 MB · 12 packages \(5 cached\)/)
  assert.match(dialogMarkup, /Start build/)
  try {
    setUiLanguage('zh-CN')
    const chinese = themed(
      createElement(EnvironmentBuildConfirmDialog, {
        environment: { ref: 'plugin:demo', label: 'demo', estimate },
        working: false,
        onClose: () => undefined,
        onConfirm: () => undefined
      })
    )
    assert.match(chinese, /构建 demo？/)
    assert.match(chinese, /开始构建/)
    assert.match(chinese, /plugin:demo/)
  } finally {
    setUiLanguage('en')
  }
})

test('plugin environment build events drive building progress and ready state', () => {
  const selected = plugin({
    environmentStatuses: [
      pluginEnvironmentStatus({
        name: 'demo',
        ref: 'plugin:demo',
        envId: 'plugin-visualization-demo-0123456789ab',
        state: 'absent',
        estimate: { packages: 12, cachedPackages: 5 }
      })
    ]
  })
  const building: EnvironmentBuild = {
    envId: 'plugin-visualization-demo-0123456789ab',
    ref: 'plugin:demo',
    state: 'building',
    phase: 'create',
    message: '正在下载软件包',
    startedAt: '2026-10-03T00:00:00.000Z',
    estimate: { packages: 12, cachedPackages: 5 },
    progress: { packages: 12, packagesDone: 8 }
  }

  const active = applyEnvironmentBuildToPlugins([selected], building)[0]!
  assert.equal(active.environmentStatuses[0]?.state, 'building')
  assert.equal(active.environmentStatuses[0]?.build?.progress.packagesDone, 8)
  const activeMarkup = themed(
    createElement(PhiPluginsView, {
      plugin: active,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(activeMarkup, /正在下载软件包/)
  assert.match(activeMarkup, /8 \/ 12 packages/)
  assert.match(activeMarkup, /disabled=""/)

  const ready = applyEnvironmentBuildToPlugins([active], {
    ...building,
    state: 'ready',
    phase: 'ready',
    message: 'ready',
    finishedAt: '2026-10-03T00:01:00.000Z',
    progress: { packages: 12, packagesDone: 12 }
  })[0]!
  assert.equal(ready.environmentStatuses[0]?.state, 'ready')
  assert.equal(ready.environmentStatuses[0]?.error, undefined)
})

test('legacy plugin resource tabs render a safe empty-selection detail', () => {
  const markup = themed(
    createElement(PhiPluginsView, {
      plugin: null,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )

  assert.match(markup, /Select a plugin from the sidebar to view details/)
  assert.match(markup, /Legacy plugin tabs are retained/)
})

test('catalog shows installed, update and install states plus local-directory action', () => {
  const entries = [
    catalogEntry('registry-reviewer', '软件源审稿助手'),
    catalogEntry('local-tools', '本地工具'),
    catalogEntry('new-plugin', '新插件')
  ]
  const updates: PackageUpdateView[] = [
    {
      id: 'local-tools',
      type: 'plugin',
      title: '本地工具',
      currentVersion: '0.4.0',
      newVersion: '2.0.0',
      registryId: 'official',
      registryPath: '/registry',
      trust: 'official'
    }
  ]
  const markup = themed(
    createElement(PhiPluginCatalogContent, {
      plugins: installedPlugins,
      entries,
      updates,
      loading: false,
      busyId: null,
      initialCategory: '科研',
      onClose: () => undefined,
      onChooseDirectory: () => undefined,
      onInstall: () => undefined,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )

  assert.match(markup, /data-phi-catalog-browser="Plugins"/)
  assert.match(markup, /Installed/)
  assert.match(markup, /Research/)
  assert.match(markup, /aria-label="Install from local directory"/)
  assert.match(markup, /Search plugin catalog/)
  assert.match(markup, /role="button"/)
  assert.match(markup, /aria-label="Installed 软件源审稿助手"/)
  assert.match(markup, /aria-label="Update 本地工具"/)
  assert.match(markup, /aria-label="Install 新插件"/)
  assert.match(markup, /data-phi-plugin-state="added"/)
  assert.doesNotMatch(markup, />Install</)
  assert.doesNotMatch(markup, />Update</)
  assert.match(markup, /Official/)
  const installedIds = new Set(installedPlugins.map((item) => item.id))
  assert.equal(phiPluginCatalogAction(entries[0], installedIds, updates), 'installed')
  assert.equal(phiPluginCatalogAction(entries[1], installedIds, updates), 'update')
  assert.equal(phiPluginCatalogAction(entries[2], installedIds, updates), 'install')

  const catalogSource = readFileSync(
    'src/renderer/src/features/phi-plugin/components/PhiPluginCatalogDialog.tsx',
    'utf8'
  )
  assert.match(catalogSource, /CatalogBrowseLayout/)
  assert.match(catalogSource, /onOpen=\{\(\) => openDetail\(/)
  assert.match(catalogSource, /event\.stopPropagation\(\)/)
  assert.match(catalogSource, /setPage\('list'\)|setPage\('detail'\)/)
  assert.match(catalogSource, /pluginCopy\.backToCatalog/)

  const busyMarkup = themed(
    createElement(PhiPluginCatalogContent, {
      plugins: installedPlugins,
      entries,
      updates,
      loading: false,
      busyId: 'local-tools',
      installingIds: new Set(['local-tools']),
      initialCategory: '科研',
      onClose: () => undefined,
      onChooseDirectory: () => undefined,
      onInstall: () => undefined,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(busyMarkup, /aria-label="Installing…"/)
  assert.match(busyMarkup, />Installing…</)
  // Installing one plugin must never disable other plugins or local directory installation.
  assert.match(busyMarkup, /aria-label="Install 新插件"/)
  assert.doesNotMatch(busyMarkup, /disabled=""[^>]*aria-label="Install 新插件"/)
  assert.doesNotMatch(busyMarkup, /aria-label="Install 新插件"[^>]*disabled=""/)
  assert.doesNotMatch(busyMarkup, /disabled=""[^>]*aria-label="Install from local directory"/)
  assert.doesNotMatch(busyMarkup, /aria-label="Install from local directory"[^>]*disabled=""/)

  const refreshingMarkup = themed(
    createElement(PhiPluginCatalogContent, {
      plugins: installedPlugins,
      entries,
      updates,
      loading: true,
      busyId: null,
      initialCategory: '科研',
      onClose: () => undefined,
      onChooseDirectory: () => undefined,
      onInstall: () => undefined,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefreshCatalog: () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(refreshingMarkup, /data-phi-catalog-refresh-button="true"/)
  assert.match(refreshingMarkup, /data-phi-catalog-refresh-spinning="true"/)
  assert.match(refreshingMarkup, /新插件/)
  assert.doesNotMatch(refreshingMarkup, />Loading plugin catalog…</)
})

test('catalog and installed plugin details reuse PhiPluginDetail with mode markers', () => {
  const entry = catalogEntry('new-plugin', '新插件')
  const catalogDetail = themed(
    createElement(PhiPluginDetail, {
      plugin: null,
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true,
      catalogEntry: entry,
      catalogAction: 'install',
      onInstall: () => undefined
    })
  )
  assert.match(catalogDetail, /data-phi-plugin-detail="true"/)
  assert.match(catalogDetail, /data-phi-plugin-detail-mode="catalog"/)
  assert.match(catalogDetail, /aria-label="Install 新插件"/)
  assert.match(catalogDetail, /aria-label="Loading plugin details…"/)
  assert.doesNotMatch(
    catalogDetail,
    /Install the plugin to view its agents, skills, and script tools\./
  )
  assert.doesNotMatch(catalogDetail, /Uninstall/)

  const catalogSource = readFileSync(
    'src/renderer/src/features/phi-plugin/components/PhiPluginCatalogDialog.tsx',
    'utf8'
  )
  assert.match(catalogSource, /error=\{error \?\? null\}/)
  assert.match(catalogSource, /notice=\{notice \?\? null\}/)
  assert.match(catalogSource, /onClearError=\{onClearError\}/)
  assert.match(catalogSource, /onClearNotice=\{onClearNotice\}/)

  const installedDetail = themed(
    createElement(PhiPluginDetail, {
      plugin: plugin(),
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(installedDetail, /data-phi-plugin-detail="true"/)
  assert.match(installedDetail, /data-phi-plugin-detail-mode="installed"/)
  assert.match(installedDetail, /Uninstall/)
})

test('plugin selection uses resource tabs, preserves sidebar visibility, and uninstall stays confirmed', () => {
  const appSource = readFileSync('src/renderer/src/App.tsx', 'utf8')
  const detailSource = readFileSync(
    'src/renderer/src/features/phi-plugin/components/PhiPluginDetail.tsx',
    'utf8'
  )
  const sidebarHostSource = readFileSync('src/renderer/src/AppWorkspaceSidebar.tsx', 'utf8')

  const tabNavigationSource = readFileSync(
    'src/renderer/src/features/workspace/hooks/useWorkspaceTabNavigation.ts',
    'utf8'
  )
  assert.match(tabNavigationSource, /const openPluginTab = useCallback/)
  assert.match(tabNavigationSource, /kind: 'plugins',[\s\S]{0,80}itemId: plugin\.id/)
  assert.match(
    tabNavigationSource,
    /const openPluginsTab = useCallback[\s\S]{0,160}itemId: 'installed'/
  )
  assert.match(appSource, /activeResourcePhiPlugin[\s\S]{0,700}<PhiPluginsView/)
  const selectionStart = tabNavigationSource.indexOf('function applySelectTab(')
  const selectionEnd = tabNavigationSource.indexOf('type ClosingContext =', selectionStart)
  assert.ok(selectionStart >= 0 && selectionEnd > selectionStart)
  const tabSelectionSource = tabNavigationSource.slice(selectionStart, selectionEnd)
  assert.match(
    tabSelectionSource,
    /setWorkspaceSidebarMode\(workspaceResourceKindToSidebarMode\(tab\.kind\)\)/
  )
  assert.doesNotMatch(tabSelectionSource, /setIsSidebarOpen/)
  assert.match(sidebarHostSource, /mode === 'plugins'[\s\S]{0,180}<PhiPluginSidebar/)
  assert.match(detailSource, /onClick=\{\(\) => setPendingUninstall\(plugin\)\}/)
  assert.match(detailSource, /open=\{pendingUninstall !== null\}/)
  assert.match(detailSource, /pluginCopy.confirmUninstall/)
})

test('plugin environment remove state does not flicker as building and detail dialogs scope busy flags', () => {
  const removingAbsentMarkup = themed(
    createElement(PhiPluginEnvironmentDetails, {
      environments: [
        pluginEnvironmentStatus({
          envId: 'env-1',
          state: 'absent'
        })
      ],
      busyEnvironment: { envId: 'env-1', kind: 'remove' },
      busyPluginId: null,
      actionError: null,
      onDismissError: () => undefined,
      onBuild: () => undefined,
      onRebuild: () => undefined,
      onRemove: () => undefined
    })
  )
  assert.doesNotMatch(removingAbsentMarkup, /Starting environment build/)
  assert.doesNotMatch(removingAbsentMarkup, />Building</)

  // Absent env keeps building state during refresh window even after envId updates before refresh finishes
  const absentRefMatchMarkup = themed(
    createElement(PhiPluginEnvironmentDetails, {
      environments: [
        pluginEnvironmentStatus({
          envId: undefined,
          ref: 'plugin:demo',
          state: 'absent'
        })
      ],
      busyEnvironment: null,
      busyEnvironments: [{ envId: 'env-created-1', ref: 'plugin:demo', kind: 'build' }],
      busyPluginId: null,
      actionError: null,
      onDismissError: () => undefined,
      onBuild: () => undefined,
      onRebuild: () => undefined,
      onRemove: () => undefined
    })
  )
  assert.match(absentRefMatchMarkup, />Building</)

  const detailSource = readFileSync(
    'src/renderer/src/features/phi-plugin/components/PhiPluginDetail.tsx',
    'utf8'
  )
  const confirmBuildBlock = detailSource.slice(
    detailSource.indexOf('async function confirmBuild()'),
    detailSource.indexOf('async function rebuildEnvironment(')
  )
  assert.match(
    confirmBuildBlock,
    /finally\s*\{\s*setBusyEnvironments\(\(list\) => list\.filter\(\(entry\) => entry\.token !== token\)\)\s*\}/
  )
  assert.match(detailSource, /working=\{isBuildingPending\}/)
  assert.match(
    detailSource,
    /onClose=\{isRemovingPending \? undefined : \(\) => setPendingRemove\(null\)\}/
  )
  assert.match(detailSource, /disabled=\{isRemovingPending\}/)
})

test('installed plugin detail header wraps actions cleanly in narrow center panes', () => {
  const visualizationDetail = themed(
    createElement(PhiPluginDetail, {
      plugin: plugin({
        id: 'visualization',
        title: 'Visualization',
        version: '1.3.2'
      }),
      busyPluginId: null,
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(visualizationDetail, /data-phi-plugin-header="true"/)
  assert.match(visualizationDetail, /data-phi-plugin-header-identity="true"/)
  assert.match(visualizationDetail, /data-phi-plugin-header-actions="true"/)
  assert.match(visualizationDetail, /data-phi-visualization-segment="overview"/)

  const detailSource = readFileSync(
    'src/renderer/src/features/phi-plugin/components/PhiPluginDetail.tsx',
    'utf8'
  )
  const headerStart = detailSource.indexOf('data-phi-plugin-header="true"')
  const headerEnd = detailSource.indexOf('<PluginSummary text={plugin.summary} />', headerStart)
  assert.ok(headerStart >= 0 && headerEnd > headerStart)
  const headerSource = detailSource.slice(headerStart, headerEnd)
  assert.match(headerSource, /flexWrap:\s*'wrap'/)
  assert.match(headerSource, /flex:\s*'1 1 280px'/)
  assert.match(headerSource, /overflowWrap:\s*'break-word'/)
  assert.doesNotMatch(headerSource, /direction=\{\{\s*xs:\s*'column',\s*md:\s*'row'\s*\}\}/)
})

test('installing or mutating one plugin isolates UI controls and serializes main-process writes safely', () => {
  const entries = [
    catalogEntry('plugin-a', 'Plugin A'),
    catalogEntry('plugin-b', 'Plugin B'),
    catalogEntry('plugin-c', 'Plugin C')
  ]
  const concurrentCatalogMarkup = themed(
    createElement(PhiPluginCatalogContent, {
      plugins: [],
      entries,
      updates: [],
      loading: false,
      busyId: null,
      busyIds: new Set(['plugin-a']),
      installingIds: new Set(['plugin-b']),
      initialCategory: '科研',
      onClose: () => undefined,
      onChooseDirectory: () => undefined,
      onInstall: () => undefined,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  // Plugin A and Plugin B both show installing status, while Plugin C remains actionable.
  assert.equal(concurrentCatalogMarkup.match(/>Installing…</g)?.length ?? 0, 2)
  assert.match(concurrentCatalogMarkup, /aria-label="Install Plugin C"/)
  assert.doesNotMatch(concurrentCatalogMarkup, /disabled=""[^>]*aria-label="Install Plugin C"/)
  assert.doesNotMatch(concurrentCatalogMarkup, /aria-label="Install Plugin C"[^>]*disabled=""/)

  // Detail view for visualization stays interactive when another plugin is busy.
  const unaffectedDetailMarkup = themed(
    createElement(PhiPluginDetail, {
      plugin: plugin({ id: 'visualization' }),
      busyPluginId: 'other-plugin',
      busyPluginIds: new Set(['other-plugin']),
      error: null,
      notice: null,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onRefresh: async () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true,
      catalogAction: 'update',
      installBusy: false,
      onInstall: () => undefined
    })
  )
  assert.doesNotMatch(unaffectedDetailMarkup, /disabled=""/)

  // Sidebar marks only the busy plugin rows as pending.
  const sidebarMarkup = themed(
    createElement(PhiPluginSidebar, {
      plugins: installedPlugins,
      loading: false,
      activePluginId: 'visualization',
      busyPluginIds: new Set(['registry-reviewer']),
      onSelectPlugin: () => undefined,
      onSetEnabled: async () => true,
      onOpenCatalog: () => undefined
    })
  )
  assert.equal(sidebarMarkup.match(/aria-busy="true"/g)?.length ?? 0, 1)

  // Installed view distinguishes background uninstall ('Uninstalling…') from install ('Installing…').
  const uninstallingCatalogMarkup = themed(
    createElement(PhiPluginCatalogContent, {
      plugins: installedPlugins,
      entries,
      updates: [],
      loading: false,
      busyId: null,
      activeJobs: new Map([
        [
          'local-tools',
          {
            id: 'plugin-install-9',
            pluginId: 'local-tools',
            title: '本地工具',
            version: '0.4.0',
            action: 'uninstall',
            state: 'running',
            startedAt: '2026-10-15T10:00:01.000Z'
          }
        ]
      ]),
      initialCategory: 'installed',
      onClose: () => undefined,
      onChooseDirectory: () => undefined,
      onInstall: () => undefined,
      onClearError: () => undefined,
      onClearNotice: () => undefined,
      onSetEnabled: async () => true,
      onUninstall: async () => true
    })
  )
  assert.match(uninstallingCatalogMarkup, /aria-label="Uninstalling…"/)
  assert.match(uninstallingCatalogMarkup, />Uninstalling…</)
  assert.doesNotMatch(uninstallingCatalogMarkup, />Installing…</)
})
