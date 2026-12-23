import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'
import type {
  PhiWrapperCatalogDetail,
  PhiWrapperCatalogTool,
  PhiWrapperGroupsPage,
  PhiWrapperToolsPage
} from '../src/shared/phiWebsiteCatalogTypes'
import type { PackageRegistryEntryView } from '../src/shared/packageManagerTypes'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { CatalogDetailFrame } from '../src/renderer/src/components/catalog/CatalogDetailFrame'
import {
  filterOfficialWrapperTools,
  loadOfficialWrapperDetail,
  loadOfficialWrapperGroups,
  loadOfficialWrapperSuiteTools,
  officialWrapperCategoryGroups,
  officialWrapperDefaultToolId,
  officialWrapperDetailManifest,
  officialWrapperGroupChoices,
  officialWrapperGroupIcon,
  officialWrapperGroupTitle,
  officialWrapperGroupsQuery,
  officialWrapperRegistryId,
  officialWrapperToolChoices,
  officialWrapperToolShortName,
  officialWrapperToolsQuery,
  shouldResetOfficialWrapperCatalog,
  type OfficialWrapperCatalogApi
} from '../src/renderer/src/features/wrapper/lib/officialWrapperCatalog'
import {
  flatWrapperCatalogGroups,
  type WrapperCatalogChoice
} from '../src/renderer/src/features/wrapper/lib/wrapperCatalog'
import {
  OfficialWrapperGroupsView,
  OfficialWrapperSuiteView
} from '../src/renderer/src/features/wrapper/components/OfficialWrapperCatalog'
import { OfficialWrapperDetailPage } from '../src/renderer/src/features/wrapper/components/OfficialWrapperDetailPage'

afterEach(() => setUiLanguage('en'))

function groupsPage(): PhiWrapperGroupsPage {
  return {
    view: 'groups',
    items: [
      {
        suite: 'samtools',
        count: 2,
        category: 'modules',
        categories: { modules: 2 },
        categoryLabel: '模块'
      }
    ],
    categories: [
      { id: 'modules', label: '模块', count: 630 },
      { id: 'workflows', label: '工作流', count: 1 }
    ],
    total: 176,
    page: 1,
    pageSize: 10,
    pageCount: 18
  }
}

function tool(overrides: Partial<PhiWrapperCatalogTool> = {}): PhiWrapperCatalogTool {
  return {
    id: 'nf-core/modules/samtools-sort',
    name: 'SAMtools sort',
    summary: 'Sort a BAM file.',
    category: 'modules',
    categoryLabel: '模块',
    path: 'resources/wrappers/modules/nf-core/samtools/sort/wrapper',
    version: '1.2.0',
    source: 'Phi Packages',
    suite: 'samtools',
    ...overrides
  }
}

function splitTool(): PhiWrapperCatalogTool {
  return tool({
    id: 'nf-core/modules/samtools-split',
    name: 'SAMtools split',
    summary: 'Split a BAM file by read group.',
    path: 'resources/wrappers/modules/nf-core/samtools/split/wrapper'
  })
}

function toolsPage(): PhiWrapperToolsPage {
  return {
    view: 'tools',
    group: 'samtools',
    suite: 'samtools',
    items: [tool()],
    categories: [{ id: 'modules', label: '模块', count: 630 }],
    total: 1,
    page: 1,
    pageSize: 10,
    pageCount: 1
  }
}

function detailFor(current: PhiWrapperCatalogTool = tool()): PhiWrapperCatalogDetail {
  return {
    kind: 'wrapper',
    id: current.id,
    name: current.name,
    summary: current.summary,
    category: current.category,
    categoryLabel: current.categoryLabel,
    path: current.path,
    version: current.version,
    source: current.source,
    suite: current.suite,
    inputs: [
      { name: 'bam', kind: 'input', type: 'file', required: true, description: 'Input BAM.' },
      { name: 'threads', kind: 'option', type: 'integer', required: false }
    ],
    outputs: [{ name: 'sorted_bam', kind: 'output', type: 'file', required: true }],
    structure: { inputs: ['bam', 'threads'], process: current.name, outputs: ['sorted_bam'] },
    siblings: [{ id: current.id, name: current.name, tool: 'sort' }]
  }
}

function detail(): PhiWrapperCatalogDetail {
  return detailFor()
}

function registryEntry(): PackageRegistryEntryView {
  return {
    id: 'module-nf-core-samtools-sort',
    type: 'wrapper',
    version: '1.2.0',
    title: 'samtools-sort',
    summary: 'Registry summary',
    archive: 'samtools-sort.tgz',
    sha256: 'a'.repeat(64),
    size: 123,
    dependsOn: []
  }
}

function registryChoice(): WrapperCatalogChoice {
  return {
    id: registryEntry().id,
    title: 'samtools-sort',
    summary: 'Registry summary',
    metadata: 'Official registry',
    category: 'modules',
    version: '1.2.0',
    registryEntry: registryEntry(),
    registryPath: '/registry',
    installed: false,
    selected: false,
    enabled: false
  }
}

function themed(element: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme: createTheme() }, element))
}

test('official group and tool queries preserve server-side category, search, and one-based paging', () => {
  assert.deepEqual(officialWrapperGroupsQuery('  RNA seq  ', 'modules', 2, 20), {
    q: 'RNA seq',
    category: 'modules',
    page: 3,
    pageSize: 20
  })
  assert.deepEqual(officialWrapperGroupsQuery('', 'all', 0, 10), { page: 1, pageSize: 10 })
  assert.deepEqual(officialWrapperToolsQuery('samtools', '  sort ', 1, 50), {
    group: 'samtools',
    q: 'sort',
    page: 2,
    pageSize: 50
  })
})

test('website ids map to exact normalized registry package ids and actions retain registry entries', () => {
  assert.equal(officialWrapperRegistryId(tool().id), 'module-nf-core-samtools-sort')
  assert.equal(
    officialWrapperRegistryId('NF_CORE/subworkflows/BAM_Sort/nested+step'),
    'subworkflow-nf-core-bam-sort-nested-step'
  )
  assert.equal(officialWrapperRegistryId('unstructured-id'), 'unstructured-id')

  const registry = registryChoice()
  const [{ choice }] = officialWrapperToolChoices([tool()], [registry])
  assert.equal(choice.id, registry.id)
  assert.equal(choice.registryEntry, registry.registryEntry)
  assert.equal(choice.registryPath, '/registry')
  assert.equal(choice.title, 'SAMtools sort')
  assert.equal(choice.metadata, 'Phi Packages')

  const browseOnly = officialWrapperToolChoices([tool()], [])[0]!.choice
  assert.equal(browseOnly.registryEntry, undefined)
  assert.equal(browseOnly.installed, false)
})

test('category groups preserve API labels and registry fallback remains a single flat group', () => {
  assert.deepEqual(officialWrapperCategoryGroups(groupsPage()), [
    { id: 'all', label: 'All Wrapper groups', count: 176 },
    { id: 'modules', label: '模块', count: 630 },
    { id: 'workflows', label: '工作流', count: 1 }
  ])
  assert.deepEqual(flatWrapperCatalogGroups([registryChoice()]), [
    { id: 'all', label: 'All Wrappers', count: 1 }
  ])
})

test('window API stubs select official results or registry fallback without network access', async () => {
  let observed = {}
  const windowApiStub: OfficialWrapperCatalogApi = {
    listOfficialWrapperGroups: async (query) => {
      observed = query
      return { status: 'available', data: groupsPage() }
    },
    getOfficialWrapperDetail: async () => ({ status: 'unavailable' })
  }
  const available = await loadOfficialWrapperGroups(
    windowApiStub,
    officialWrapperGroupsQuery('sam', 'modules', 0, 10)
  )
  assert.equal(available.source, 'official')
  assert.deepEqual(observed, { q: 'sam', category: 'modules', page: 1, pageSize: 10 })
  assert.deepEqual(await loadOfficialWrapperDetail(windowApiStub, tool().id), {
    source: 'fallback'
  })
  assert.deepEqual(
    await loadOfficialWrapperGroups(
      { listOfficialWrapperGroups: async () => Promise.reject(new Error('offline')) },
      {}
    ),
    { source: 'fallback' }
  )
  assert.deepEqual(await loadOfficialWrapperGroups({}, {}), { source: 'fallback' })
})

test('suite rows render API category data and group tool counts', () => {
  const markup = themed(
    createElement(OfficialWrapperGroupsView, {
      page: groupsPage(),
      categoryId: 'modules',
      query: 'sam',
      loading: false,
      busy: false,
      rowsPerPage: 10,
      onCategoryChange: () => undefined,
      onQueryChange: () => undefined,
      onPageChange: () => undefined,
      onRowsPerPageChange: () => undefined,
      onOpen: () => undefined,
      onClose: () => undefined
    })
  )
  assert.match(markup, /data-phi-wrapper-catalog-group="samtools"/)
  assert.match(markup, />samtools</)
  assert.match(markup, />模块</)
  assert.match(markup, />2 tools</)
  assert.match(markup, /Search Wrapper groups/)
})

test('suite tools default to the first item and list short labels filter by name', () => {
  const split = splitTool()
  assert.equal(officialWrapperDefaultToolId([tool(), split]), tool().id)
  assert.equal(officialWrapperDefaultToolId([tool(), split], split.id), split.id)
  assert.equal(officialWrapperDefaultToolId([], tool().id), undefined)
  assert.equal(officialWrapperToolShortName('samtools', 'SAMtools sort'), 'sort')
  assert.equal(officialWrapperToolShortName('samtools', 'Split reads'), 'Split reads')
  assert.deepEqual(
    filterOfficialWrapperTools([tool(), split], 'split').map((entry) => entry.id),
    [split.id]
  )
})

test('suite tools load every service page for the split list', async () => {
  const queries: Array<{ group: string; page?: number; pageSize?: number }> = []
  const api: OfficialWrapperCatalogApi = {
    listOfficialWrapperTools: async (query) => {
      queries.push(query)
      const page = query.page ?? 1
      return {
        status: 'available',
        data: {
          ...toolsPage(),
          items: page === 1 ? [tool()] : [splitTool()],
          total: 2,
          page,
          pageSize: 100,
          pageCount: 2
        }
      }
    }
  }
  const result = await loadOfficialWrapperSuiteTools(api, 'samtools')
  assert.equal(result.source, 'official')
  if (result.source === 'official')
    assert.deepEqual(
      result.data.map((item) => item.id),
      [tool().id, splitTool().id]
    )
  assert.deepEqual(queries, [
    { group: 'samtools', page: 1, pageSize: 100 },
    { group: 'samtools', page: 2, pageSize: 100 }
  ])
})

test('suite split view renders the tool list and the first tool detail', () => {
  const choice = officialWrapperToolChoices([tool()], [registryChoice()])
  const suiteMarkup = themed(
    createElement(OfficialWrapperSuiteView, {
      suite: 'samtools',
      choices: choice,
      selectedToolId: tool().id,
      detail: detail(),
      query: '',
      loading: false,
      detailLoading: false,
      busy: false,
      renderSuiteAction: () => createElement('button', { 'data-suite-action': 'true' }, 'Install'),
      onQueryChange: () => undefined,
      onSelect: () => undefined,
      onBack: () => undefined,
      onClose: () => undefined
    })
  )
  assert.match(suiteMarkup, /data-phi-wrapper-catalog-tool="nf-core\/modules\/samtools-sort"/)
  assert.match(suiteMarkup, />sort</)
  assert.match(suiteMarkup, /data-phi-official-wrapper-detail="nf-core\/modules\/samtools-sort"/)
  assert.match(suiteMarkup, /Sort a BAM file/)
  assert.match(suiteMarkup, />Phi</)
  assert.doesNotMatch(suiteMarkup, /Phi Website/)
  assert.doesNotMatch(suiteMarkup, /Phi Packages/)
  assert.match(suiteMarkup, /Search tools/)
  assert.match(suiteMarkup, /1 tool/)
  assert.doesNotMatch(suiteMarkup, /data-phi-catalog-detail-title/)
  const detailStart = suiteMarkup.indexOf('data-phi-official-wrapper-suite-detail')
  const actionStart = suiteMarkup.indexOf('data-suite-action="true"')
  assert.ok(
    actionStart >= 0 && actionStart < detailStart,
    'the group action renders in the header, not inside the tool detail'
  )
  assert.doesNotMatch(
    suiteMarkup.slice(detailStart),
    /data-suite-action="true"/,
    'the tool detail has no per-tool action'
  )

  const manifest = officialWrapperDetailManifest(detail())
  assert.equal(manifest.params.bam?.kind, 'input')
  assert.equal(manifest.params.threads?.kind, 'option')
  assert.equal(manifest.outputs.sorted_bam?.type, 'file')
  const detailMarkup = themed(
    createElement(OfficialWrapperDetailPage, {
      detail: detail(),
      choice: choice[0]!.choice,
      action: createElement('span', null, 'Install'),
      onBack: () => undefined
    })
  )
  assert.match(detailMarkup, /data-phi-official-wrapper-detail="nf-core\/modules\/samtools-sort"/)
  assert.match(detailMarkup, /SAMtools sort/)
  assert.match(detailMarkup, />Phi</)
  assert.doesNotMatch(detailMarkup, /Phi Website/)
  assert.doesNotMatch(detailMarkup, /Phi Packages/)
  assert.match(detailMarkup, /Input BAM/)
  assert.match(detailMarkup, />Inputs</)
  assert.match(detailMarkup, />Outputs</)
})

test('suite header shows the group name, tool count and exactly one group action', () => {
  const choices = officialWrapperToolChoices([tool(), splitTool()], [])
  const markup = themed(
    createElement(OfficialWrapperSuiteView, {
      suite: 'samtools',
      choices,
      selectedToolId: tool().id,
      detail: detail(),
      query: '',
      loading: false,
      detailLoading: false,
      busy: false,
      renderSuiteAction: (suite, current) =>
        createElement('button', { 'data-suite-action': `${suite}:${current.length}` }, 'Install'),
      onQueryChange: () => undefined,
      onSelect: () => undefined,
      onBack: () => undefined,
      onClose: () => undefined
    })
  )
  assert.match(markup, /data-phi-wrapper-suite-header="true"/)
  assert.match(markup, />samtools</)
  assert.match(markup, />2 tools</)
  assert.equal(markup.match(/data-suite-action="/g)?.length, 1)
  assert.doesNotMatch(markup, /data-phi-catalog-detail-divider/)
  assert.equal(markup.match(/data-phi-wrapper-suite-divider="true"/g)?.length, 1)
  const headerStart = markup.indexOf('data-phi-wrapper-suite-header="true"')
  const actionStart = markup.indexOf('data-suite-action="')
  const detailStart = markup.indexOf('data-phi-official-wrapper-suite-detail')
  assert.ok(actionStart > headerStart && actionStart < detailStart)
  assert.doesNotMatch(markup.slice(detailStart), /data-suite-action="/)
})

test('CatalogDetailFrame renders its header divider by default and can omit it', () => {
  const frame = (headerDivider?: boolean): string => {
    const props: React.ComponentProps<typeof CatalogDetailFrame> = {
      entryId: 'suite',
      backLabel: 'Back to list',
      action: createElement('span', { 'data-frame-action': 'true' }, 'Action'),
      headerDivider,
      onBack: () => undefined,
      children: createElement('div', null, 'Content')
    }
    return themed(createElement(CatalogDetailFrame, props))
  }

  const defaultFrame = frame()
  assert.match(defaultFrame, /data-phi-catalog-detail-divider="true"/)
  assert.match(defaultFrame, /data-frame-action="true"/)
  assert.match(defaultFrame, /Content/)

  const noDivider = frame(false)
  assert.doesNotMatch(noDivider, /data-phi-catalog-detail-divider/)
  assert.match(noDivider, /Content/)
})

test('suite search filters the list and selecting another tool renders its detail', () => {
  const sort = tool()
  const split = splitTool()
  const choices = officialWrapperToolChoices([sort, split], [])
  const renderSuite = (
    query: string,
    selectedToolId: string,
    selectedDetail: PhiWrapperCatalogDetail
  ): string =>
    themed(
      createElement(OfficialWrapperSuiteView, {
        suite: 'samtools',
        choices,
        selectedToolId,
        detail: selectedDetail,
        query,
        loading: false,
        detailLoading: false,
        busy: false,
        renderSuiteAction: () => createElement('span', null, 'Install'),
        onQueryChange: () => undefined,
        onSelect: () => undefined,
        onBack: () => undefined,
        onClose: () => undefined
      })
    )

  const filtered = renderSuite('split', split.id, detailFor(split))
  assert.doesNotMatch(filtered, /data-phi-wrapper-catalog-tool="nf-core\/modules\/samtools-sort"/)
  assert.match(filtered, /data-phi-wrapper-catalog-tool="nf-core\/modules\/samtools-split"/)
  assert.match(filtered, />split</)
  assert.match(filtered, /data-phi-official-wrapper-detail="nf-core\/modules\/samtools-split"/)
  assert.doesNotMatch(
    filtered,
    /data-phi-official-wrapper-detail="nf-core\/modules\/samtools-sort"/
  )

  const selected = renderSuite('', split.id, detailFor(split))
  assert.match(selected, /data-phi-wrapper-catalog-tool="nf-core\/modules\/samtools-sort"/)
  assert.match(selected, /data-phi-wrapper-catalog-tool="nf-core\/modules\/samtools-split"/)
  assert.match(selected, /data-phi-official-wrapper-detail="nf-core\/modules\/samtools-split"/)
  assert.doesNotMatch(
    selected,
    /data-phi-official-wrapper-detail="nf-core\/modules\/samtools-sort"/
  )
})

test('the wrapper detail shows the module tier once when the website category matches it', () => {
  setUiLanguage('zh-CN')
  const choice = officialWrapperToolChoices([tool()], [registryChoice()])
  const markup = themed(
    createElement(OfficialWrapperDetailPage, {
      detail: detail(),
      choice: choice[0]!.choice,
      action: createElement('span', null, 'Install'),
      onBack: () => undefined
    })
  )
  assert.equal(markup.match(/>模块</g)?.length, 1)
})

test('new Chinese Wrapper catalog copy includes the required group and tool wording', () => {
  setUiLanguage('zh-CN')
  const groupsMarkup = themed(
    createElement(OfficialWrapperGroupsView, {
      page: groupsPage(),
      categoryId: 'all',
      query: '',
      loading: false,
      busy: false,
      rowsPerPage: 10,
      onCategoryChange: () => undefined,
      onQueryChange: () => undefined,
      onPageChange: () => undefined,
      onRowsPerPageChange: () => undefined,
      onOpen: () => undefined,
      onClose: () => undefined
    })
  )
  assert.match(groupsMarkup, /工具组/)
  assert.match(groupsMarkup, /2 个工具/)

  const toolsMarkup = themed(
    createElement(OfficialWrapperSuiteView, {
      suite: 'samtools',
      choices: officialWrapperToolChoices([tool()], [registryChoice()]),
      selectedToolId: tool().id,
      detail: detail(),
      query: '',
      loading: false,
      detailLoading: false,
      busy: false,
      renderSuiteAction: () => null,
      onQueryChange: () => undefined,
      onSelect: () => undefined,
      onBack: () => undefined,
      onClose: () => undefined
    })
  )
  assert.match(toolsMarkup, /搜索工具/)
  assert.match(toolsMarkup, /1 个工具/)
})

test('group rows expose direct suite install/uninstall actions and tier-distinct icons instead of View tools', () => {
  setUiLanguage('zh-CN')
  const abraChoice: WrapperCatalogChoice = {
    ...registryChoice(),
    id: 'module-nf-core-abra2',
    title: 'abra2',
    category: '模块',
    installed: false,
    selected: false,
    enabled: false
  }
  const installedSubworkflow: WrapperCatalogChoice = {
    ...registryChoice(),
    id: 'subworkflow-nf-core-abundance-differential-filter',
    title: 'abundance-differential-filter',
    category: '子流程',
    registryEntry: {
      ...registryEntry(),
      id: 'subworkflow-nf-core-abundance-differential-filter',
      icon: { key: 'owned-subworkflow-icon' }
    },
    installed: true,
    selected: true,
    enabled: true
  }
  const siblingPrefixChoice: WrapperCatalogChoice = {
    ...registryChoice(),
    id: 'module-nf-core-abra2fixprefix',
    title: 'abra2fixprefix',
    category: '模块'
  }

  const abraGroup = {
    suite: 'abra2',
    count: 1,
    category: 'modules',
    categories: { modules: 1 },
    categoryLabel: '模块'
  }
  const subworkflowGroup = {
    suite: 'abundance_differential_filter',
    count: 1,
    category: 'subworkflows',
    categories: { subworkflows: 1 },
    categoryLabel: '子流程'
  }
  const workflowGroup = {
    suite: 'nf-core/rnaseq',
    count: 1,
    category: 'workflows',
    categories: { workflows: 1 },
    categoryLabel: '工作流'
  }

  const resolvedAbra = officialWrapperGroupChoices(abraGroup, [abraChoice, siblingPrefixChoice])
  assert.equal(resolvedAbra.authoritative, true)
  assert.deepEqual(
    resolvedAbra.choices?.map(({ choice }) => choice.id),
    ['module-nf-core-abra2']
  )

  const resolvedSubworkflow = officialWrapperGroupChoices(subworkflowGroup, [installedSubworkflow])
  assert.equal(resolvedSubworkflow.authoritative, true)
  assert.deepEqual(officialWrapperGroupIcon(resolvedSubworkflow.choices), {
    key: 'owned-subworkflow-icon'
  })

  const page: PhiWrapperGroupsPage = {
    view: 'groups',
    items: [abraGroup, subworkflowGroup, workflowGroup],
    categories: [
      { id: 'modules', label: '模块', count: 1 },
      { id: 'subworkflows', label: '子流程', count: 1 },
      { id: 'workflows', label: '工作流', count: 1 }
    ],
    total: 3,
    page: 1,
    pageSize: 10,
    pageCount: 1
  }
  const markup = themed(
    createElement(OfficialWrapperGroupsView, {
      page,
      categoryId: 'all',
      query: '',
      loading: false,
      busy: false,
      rowsPerPage: 10,
      registryChoices: [abraChoice, installedSubworkflow, siblingPrefixChoice],
      renderSuiteAction: (suite, choices) =>
        createElement(
          'button',
          { 'data-suite-row-action': suite },
          choices.every(({ choice }) => choice.installed && choice.enabled) ? '卸载' : '安装'
        ),
      onCategoryChange: () => undefined,
      onQueryChange: () => undefined,
      onPageChange: () => undefined,
      onRowsPerPageChange: () => undefined,
      onOpen: () => undefined,
      onClose: () => undefined
    })
  )

  assert.doesNotMatch(markup, /查看工具/)
  assert.match(markup, /data-suite-row-action="abra2">安装</)
  assert.match(markup, /data-suite-row-action="abundance_differential_filter">卸载</)
  assert.match(markup, /data-phi-wrapper-tier="module"/)
  assert.match(markup, /data-phi-wrapper-tier="subworkflow"/)
  assert.match(markup, /data-phi-wrapper-tier="workflow"/)
  assert.match(markup, /data-phi-resource-icon-key="owned-subworkflow-icon"/)

  const refreshingMarkup = themed(
    createElement(OfficialWrapperGroupsView, {
      page,
      categoryId: 'all',
      query: '',
      loading: true,
      busy: false,
      rowsPerPage: 10,
      registryChoices: [abraChoice, installedSubworkflow, siblingPrefixChoice],
      onCategoryChange: () => undefined,
      onQueryChange: () => undefined,
      onPageChange: () => undefined,
      onRowsPerPageChange: () => undefined,
      onOpen: () => undefined,
      onRefresh: () => undefined,
      onClose: () => undefined
    })
  )
  assert.match(refreshingMarkup, /data-phi-catalog-refresh-button="true"/)
  assert.match(refreshingMarkup, /data-phi-catalog-refresh-spinning="true"/)
  assert.match(refreshingMarkup, /data-phi-wrapper-catalog-group="abra2"/)
})

test('official wrapper catalog keeps detail view mounted while closing and resets after dialog exit', () => {
  assert.equal(
    shouldResetOfficialWrapperCatalog({
      open: false,
      wasOpen: true,
      resetEpoch: 0,
      lastResetEpoch: 0
    }),
    false
  )
  assert.equal(
    shouldResetOfficialWrapperCatalog({
      open: false,
      wasOpen: false,
      resetEpoch: 1,
      lastResetEpoch: 0
    }),
    true
  )
  assert.equal(
    shouldResetOfficialWrapperCatalog({
      open: true,
      wasOpen: false,
      resetEpoch: 0,
      lastResetEpoch: 0
    }),
    true
  )
  assert.equal(
    shouldResetOfficialWrapperCatalog({
      open: true,
      wasOpen: true,
      resetEpoch: 1,
      lastResetEpoch: 1
    }),
    false
  )
})

test('single-tool official groups display the canonical package name when the website suite is truncated', () => {
  const referenceGroup = {
    suite: 'reference',
    count: 1,
    category: 'modules',
    categories: { modules: 1 },
    categoryLabel: '模块'
  }
  const referenceChoice: WrapperCatalogChoice = {
    id: 'module-local-reference-genome-fetch',
    title: 'reference-genome-fetch',
    summary: 'Fetch reference genomes.',
    metadata: 'local',
    category: '模块',
    installed: true,
    selected: true,
    enabled: true
  }
  const resolved = officialWrapperGroupChoices(referenceGroup, [referenceChoice])
  assert.equal(
    officialWrapperGroupTitle(referenceGroup, resolved.choices),
    'reference-genome-fetch'
  )
  assert.equal(officialWrapperGroupTitle(referenceGroup, undefined), 'reference')
  assert.equal(
    officialWrapperGroupTitle({ suite: 'samtools', count: 2 }, resolved.choices),
    'samtools'
  )

  const sraGroup = {
    suite: 'sra',
    count: 1,
    category: 'modules',
    categories: { modules: 1 },
    categoryLabel: '模块'
  }
  const sraFastqFetchChoice: WrapperCatalogChoice = {
    id: 'module-local-sra-fastq-fetch',
    title: 'sra-fastq-fetch',
    summary: 'Bulk resumable FASTQ read fetch from GEO/SRA/ENA.',
    metadata: 'local',
    category: '模块',
    installed: true,
    selected: true,
    enabled: true
  }
  const sratoolsSiblingChoice: WrapperCatalogChoice = {
    id: 'module-nf-core-sratools-prefetch',
    title: 'sratools-prefetch',
    summary: 'Prefetch SRA runs with sra-tools.',
    metadata: 'nf-core',
    category: '模块',
    installed: false,
    selected: false,
    enabled: false
  }
  const resolvedSra = officialWrapperGroupChoices(sraGroup, [
    sraFastqFetchChoice,
    sratoolsSiblingChoice
  ])
  assert.deepEqual(
    resolvedSra.choices?.map(({ choice }) => choice.id),
    ['module-local-sra-fastq-fetch']
  )
  assert.equal(officialWrapperGroupTitle(sraGroup, resolvedSra.choices), 'sra-fastq-fetch')
})

test('digit-prefixed directory modules like 3D-DNA match module-local-3d-dna and display 3d-dna without disabling Install', () => {
  const threeDDnaRegistryEntry: PackageRegistryEntryView = {
    id: 'module-local-3d-dna',
    type: 'wrapper',
    version: '1.0.0',
    title: '3D-DNA',
    summary: 'Scaffold a draft genome with 3D-DNA using Hi-C merged_nodups contacts.',
    archive: 'wrapper-module-local-3d-dna-1.0.0.tar.gz',
    sha256: 'b'.repeat(64),
    size: 4096,
    dependsOn: []
  }
  const threeDDnaChoice: WrapperCatalogChoice = {
    id: 'module-local-3d-dna',
    title: '3D-DNA',
    summary: threeDDnaRegistryEntry.summary,
    metadata: 'Official registry',
    category: '模块',
    version: '1.0.0',
    registryEntry: threeDDnaRegistryEntry,
    registryPath: '/registry',
    installed: false,
    selected: false,
    enabled: false
  }
  const websiteTool: PhiWrapperCatalogTool = {
    id: 'local/modules/three-d-dna',
    name: '3D-DNA',
    summary: threeDDnaRegistryEntry.summary,
    category: 'modules',
    categoryLabel: '模块',
    path: 'resources/wrappers/modules/local/3d-dna/wrapper',
    version: '1.0.0',
    source: 'Phi Packages',
    suite: 'three-d-dna'
  }

  for (const suite of ['three-d-dna', '3d-dna']) {
    const group = {
      suite,
      count: 1,
      category: 'modules',
      categories: { modules: 1 },
      categoryLabel: '模块'
    }
    const beforePrefetch = officialWrapperGroupChoices(group, [threeDDnaChoice], undefined)
    assert.equal(beforePrefetch.authoritative, true)
    assert.equal(beforePrefetch.choices?.[0]?.choice.id, 'module-local-3d-dna')
    assert.equal(beforePrefetch.choices?.[0]?.choice.registryEntry, threeDDnaRegistryEntry)
    assert.equal(officialWrapperGroupTitle(group, beforePrefetch.choices), '3d-dna')

    const afterPrefetch = officialWrapperGroupChoices(group, [threeDDnaChoice], [websiteTool])
    assert.equal(afterPrefetch.authoritative, true)
    assert.equal(afterPrefetch.choices?.[0]?.choice.id, 'module-local-3d-dna')
    assert.equal(afterPrefetch.choices?.[0]?.choice.registryEntry, threeDDnaRegistryEntry)
    assert.equal(officialWrapperGroupTitle(group, afterPrefetch.choices), '3d-dna')
    assert.equal(officialWrapperGroupTitle(group, undefined), '3d-dna')
  }

  // Also stays consistent after installation when choice.cached.id is `local/modules/three-d-dna`.
  const installedChoice: WrapperCatalogChoice = {
    ...threeDDnaChoice,
    installed: true,
    selected: true,
    enabled: true,
    cached: {
      id: 'local/modules/three-d-dna',
      name: '3D-DNA',
      summary: threeDDnaRegistryEntry.summary,
      params: {},
      outputs: {}
    }
  }
  const installedResolution = officialWrapperGroupChoices(
    {
      suite: '3d-dna',
      count: 1,
      category: 'modules',
      categories: { modules: 1 },
      categoryLabel: '模块'
    },
    [installedChoice],
    undefined
  )
  assert.equal(installedResolution.authoritative, true)
  assert.equal(installedResolution.choices?.[0]?.choice.installed, true)
  assert.equal(
    officialWrapperGroupTitle({ suite: 'three-d-dna', count: 1 }, installedResolution.choices),
    '3d-dna'
  )
})

test('officialWrapperToolChoices rejects cross-provider or cross-tool path spoofing and keeps split-view fallback title stable while loading', () => {
  const localVictim: WrapperCatalogChoice = {
    ...registryChoice(),
    id: 'module-local-samtools-sort',
    title: 'local samtools-sort'
  }
  const spoofedTool = tool({
    id: 'nf-core/modules/samtools-sort',
    path: 'resources/wrappers/modules/local/samtools/sort/wrapper'
  })
  const [resolvedSpoofed] = officialWrapperToolChoices([spoofedTool], [localVictim])
  assert.equal(resolvedSpoofed?.choice.id, 'module-nf-core-samtools-sort')
  assert.equal(resolvedSpoofed?.choice.registryEntry, undefined)

  const referenceChoice: WrapperCatalogChoice = {
    ...registryChoice(),
    id: 'module-local-reference-genome-fetch',
    title: 'reference-genome-fetch'
  }
  const referenceGroup = {
    suite: 'reference',
    count: 1,
    category: 'modules',
    categories: { modules: 1 },
    categoryLabel: '模块'
  }
  const fallbackChoices = officialWrapperGroupChoices(referenceGroup, [referenceChoice]).choices
  const loadingSplitMarkup = themed(
    createElement(OfficialWrapperSuiteView, {
      suite: 'reference',
      choices: [],
      fallbackChoices,
      loading: true,
      detailLoading: false,
      busy: false,
      query: '',
      renderSuiteAction: () => null,
      onQueryChange: () => undefined,
      onSelect: () => undefined,
      onBack: () => undefined,
      onClose: () => undefined
    })
  )
  assert.match(loadingSplitMarkup, />reference-genome-fetch</)
  assert.doesNotMatch(loadingSplitMarkup, />reference</)

  // Multi-letter digit-prefixed directories (`3seq`, `2bit`) and empty/multi-tool `three-d-dna`
  // suites also canonicalize deterministically.
  const threeSeqChoice: WrapperCatalogChoice = {
    ...registryChoice(),
    id: 'module-local-3seq',
    title: '3SEQ'
  }
  const threeSeqTool = tool({
    id: 'local/modules/three-seq',
    path: 'resources/wrappers/modules/local/3seq/wrapper'
  })
  const [resolvedThreeSeq] = officialWrapperToolChoices([threeSeqTool], [threeSeqChoice])
  assert.equal(resolvedThreeSeq?.choice.id, 'module-local-3seq')
  assert.equal(resolvedThreeSeq?.choice.registryEntry, threeSeqChoice.registryEntry)
  assert.equal(officialWrapperGroupTitle({ suite: 'three-d-dna', count: 0 }, []), '3d-dna')
  assert.equal(officialWrapperGroupTitle({ suite: 'three-d-dna', count: 2 }, []), '3d-dna')
})

test('WrapperCatalogDialog clears loading across superseding sequenced requests and resets on fast reopen', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const dialogSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/wrapper/components/WrapperCatalogDialog.tsx'),
    'utf8'
  )
  assert.match(
    dialogSource,
    /onPackageResourcesChanged\(\(\) => \{[\s\S]{0,400}\.finally\(\(\) => \{\s*if \(active && eventSeq === catalogRequestSeqRef\.current\) setLoading\(false\)/,
    'onPackageResourcesChanged must clear loading when it supersedes an in-flight initial/manual load'
  )
  assert.match(
    dialogSource,
    /const readSequencedCatalog = useCallback[\s\S]{0,350}finally \{\s*if \(openRef\.current && seq === catalogRequestSeqRef\.current\) setLoading\(false\)/
  )
  assert.match(
    dialogSource,
    /if \(!open\) \{[\s\S]{0,160}\}\s*autoRefreshedStaleRegistryRef\.current = false/,
    'reopening before MUI onExited must still reset stale-registry self-healing state'
  )

  const officialCatalogSource = readFileSync(
    resolve(
      process.cwd(),
      'src/renderer/src/features/wrapper/components/OfficialWrapperCatalog.tsx'
    ),
    'utf8'
  )
  assert.match(
    officialCatalogSource,
    /onRefresh=\{\(\) => \{[\s\S]{0,300}setCachedGroupPages\(\{\}\)/,
    'manual refresh must clear cachedGroupPages before re-fetching'
  )

  const [rendererCatalog, sharedWrapperNames] = await Promise.all([
    import('../src/renderer/src/features/wrapper/lib/officialWrapperCatalog'),
    import('../src/shared/wrapperPackageNames')
  ])
  assert.equal(
    rendererCatalog.canonicalWrapperSlugKey,
    sharedWrapperNames.canonicalWrapperSlugKey,
    'renderer and shared wrapper slug canonicalization must share a single source of truth'
  )
})
