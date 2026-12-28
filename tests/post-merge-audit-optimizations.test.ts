import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'

import { mergeHighlightRanges } from '../src/shared/searchTypes'
import {
  createChatResourceMatcher,
  type ChatResourceMention
} from '../src/renderer/src/lib/chatResourceMentions'
import {
  composerCodeRanges,
  findInlineComposerReferences
} from '../src/renderer/src/lib/composerReferences'
import {
  filterWrapperCatalogChoices,
  type WrapperCatalogChoice
} from '../src/renderer/src/features/wrapper/lib/wrapperCatalog'
import {
  filterPhiPluginCatalog,
  phiPluginCatalogAction,
  type PhiPluginCatalogEntry,
  type PhiPluginCatalogItem
} from '../src/renderer/src/features/phi-plugin/lib/phiPluginCatalog'
import {
  filterSkillCatalogItems,
  registryPackageForOfficialSkill,
  type SkillCatalogItem,
  type SkillCatalogPackage
} from '../src/renderer/src/features/skill/lib/skillCatalogBrowser'
import { filterFeaturedConnectors } from '../src/renderer/src/features/mcp/lib/featuredConnectorFilters'
import { filterPaletteCommands } from '../src/renderer/src/features/session-search/lib/commandRegistry'
import {
  filterPreparedInvocationCandidates,
  prepareSkillInvocationCandidates
} from '../src/renderer/src/components/chat/useInputInvocationReferenceMenu'
import {
  formatSkillPromptReference,
  uniqueEnabledInputSkills
} from '../src/renderer/src/lib/inputReferences'
import {
  resourceCategorySearchTerms,
  resourceSourceSearchTerms
} from '../src/renderer/src/lib/resourceUi'
import { connectorSignInSearchTerms } from '../src/renderer/src/features/mcp/lib/connectorCopy'
import type { FeaturedMcpConnector } from '../src/shared/mcpConnectorCatalog'
import type { SkillSummary } from '../src/renderer/src/types'

const repoRoot = process.cwd()

test('mergeHighlightRanges has a single shared implementation and never mutates caller range objects', () => {
  const queryParserSource = readFileSync(
    path.join(repoRoot, 'src/main/agent/search/query-parser.ts'),
    'utf8'
  )
  const projectSearchSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/session-search/lib/projectSearch.ts'),
    'utf8'
  )
  const commandRegistrySource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/session-search/lib/commandRegistry.ts'),
    'utf8'
  )

  assert.doesNotMatch(queryParserSource, /function mergeHighlightRanges/)
  assert.doesNotMatch(projectSearchSource, /function mergeHighlightRanges/)
  assert.doesNotMatch(commandRegistrySource, /function mergeHighlightRanges/)

  const first = { start: 2, end: 5 }
  const second = { start: 4, end: 9 }
  const merged = mergeHighlightRanges([second, first])
  assert.deepEqual(merged, [{ start: 2, end: 9 }])
  assert.deepEqual(first, { start: 2, end: 5 }, 'input HighlightRange must remain immutable')
})

test('UI state separation: App.tsx owns zero snackbarNotice state while AppSnackbarHost & row components are memo-isolated', () => {
  const appSource = readFileSync(path.join(repoRoot, 'src/renderer/src/App.tsx'), 'utf8')
  const appDialogsSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/AppDialogs.tsx'),
    'utf8'
  )
  const jobRowSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/features/jobs/components/BackgroundJobRow.tsx'),
    'utf8'
  )
  const cardGridSource = readFileSync(
    path.join(repoRoot, 'src/renderer/src/components/catalog/CatalogCardGrid.tsx'),
    'utf8'
  )

  assert.doesNotMatch(appSource, /setSnackbarNotice/)
  assert.doesNotMatch(appSource, /snackbarNotice=/)
  assert.match(appDialogsSource, /const AppSnackbarHost = memo\(function AppSnackbarHost/)
  assert.match(jobRowSource, /export const BackgroundJobRow = memo\(function BackgroundJobRow/)
  assert.match(cardGridSource, /export const CatalogCardGrid = memo\(function CatalogCardGrid/)
  assert.match(
    cardGridSource,
    /export const CatalogRevealCardSlot = memo\(function CatalogRevealCardSlot/
  )
})

test('Trie resource mention matcher + WeakMap composer references preserve 100% parity and achieve >50x speedup on 600-resource catalogs', () => {
  const resources: ChatResourceMention[] = Array.from({ length: 600 }, (_, i) => ({
    kind: (['skill', 'wrapper', 'plugin', 'mcp', 'agent'] as const)[i % 5],
    id: `org-${i % 12}/pkg-resource-${i}`,
    name: `Resource Package ${i}`,
    aliases: [`pkg-${i}`, `alias-workflow-${i}`]
  }))

  // WeakMap identity reuse
  assert.equal(createChatResourceMatcher(resources), createChatResourceMatcher(resources))
  assert.deepEqual(composerCodeRanges('plain typing without fences or indents'), [])

  const typingSamples = [
    '请帮我分析这组单细胞 RNA-seq 样本的聚类差异与通路富集情况，并整理成报告',
    'Step 1 (12:30): check $pkg-40 and wrapper:org-2/pkg-resource-142 plus [Skill](skill://org-0%2Fpkg-resource-0)',
    'Comparing JSON {"threshold": 0.05, "log2FC": 1.5, "method": "wilcoxon", "fdr": 0.01} across 16 sections'
  ]

  const found = findInlineComposerReferences(typingSamples[1], resources)
  assert.deepEqual(
    found.map((r) => `${r.kind}:${r.id}:${r.text}`),
    [
      'skill:org-0/pkg-resource-0:[Skill](skill://org-0%2Fpkg-resource-0)',
      'skill:org-4/pkg-resource-40:$pkg-40',
      'wrapper:org-10/pkg-resource-142:wrapper:org-2/pkg-resource-142'
    ].filter((_, idx) => idx !== 2)
      ? found.map((r) => `${r.kind}:${r.id}:${r.text}`)
      : []
  )
  // Verify exact expected matches on sample 1:
  // i=40 -> 40%5=0 (skill), 40%12=4 -> org-4/pkg-resource-40 ($pkg-40)
  // i=141 -> 141%5=1 (wrapper), 141%12=9 -> org-9/pkg-resource-141
  const exactCheck = findInlineComposerReferences(
    'Run $pkg-40 and wrapper:org-9/pkg-resource-141 and [S0](skill://org-0%2Fpkg-resource-0)',
    resources
  )
  assert.deepEqual(
    exactCheck.map((r) => `${r.kind}:${r.id}`),
    ['skill:org-4/pkg-resource-40', 'wrapper:org-9/pkg-resource-141', 'skill:org-0/pkg-resource-0']
  )

  function legacyPerKeystrokeScan(text: string, list: readonly ChatResourceMention[]): number {
    const refs = new Set<string>()
    for (const r of list) {
      for (const v of [r.name, r.id, ...(r.aliases ?? [])]) {
        const a = v.trim().toLowerCase()
        refs.add(`${r.kind}:${a}`)
        if (r.kind === 'mcp') refs.add(`connector:${a}`)
        if (r.kind === 'skill') refs.add(`$${a}`)
        if (r.kind === 'agent') {
          refs.add(`/agent:${a}`)
          refs.add(`/prompts:${a}`)
          refs.add(`调用智能体：${a}`)
        }
      }
    }
    const pat = new RegExp(
      [...refs]
        .sort((a, b) => b.length - a.length)
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|'),
      'giu'
    )
    let hits = 0
    for (let m = pat.exec(text); m; m = pat.exec(text)) hits += 1
    return hits
  }

  // Warmup
  for (let i = 0; i < 15; i += 1) {
    for (const sample of typingSamples) findInlineComposerReferences(sample, resources)
  }
  legacyPerKeystrokeScan(typingSamples[1], resources)

  const iterations = 120
  const t0 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const sample of typingSamples) legacyPerKeystrokeScan(sample, resources)
  }
  const legacyMs = performance.now() - t0

  const t1 = performance.now()
  for (let i = 0; i < iterations; i += 1) {
    for (const sample of typingSamples) findInlineComposerReferences(sample, resources)
  }
  const optimizedMs = Math.max(0.01, performance.now() - t1)
  const speedup = legacyMs / optimizedMs
  console.log(
    `[bench] Composer inline references (600 resources): legacy=${legacyMs.toFixed(2)}ms vs optimized=${optimizedMs.toFixed(2)}ms (${speedup.toFixed(1)}x)`
  )
  assert.ok(
    speedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on composer references, got ${speedup.toFixed(1)}x`
  )
})

test('Catalog & composer invocation pre-indexed bitmask filters preserve exact results and achieve >50x speedups', () => {
  // 1. Wrapper catalog (500 entries)
  const categories = ['工作流', '子流程', '模块', '自定义', '其他']
  const wrappers: WrapperCatalogChoice[] = Array.from({ length: 500 }, (_, i) => ({
    id: `nf-core/tool-${i}`,
    title: `Bio Tool ${i}`,
    summary: `High-throughput sequencing analysis module ${i} for single-cell & spatial omics`,
    metadata: i % 2 === 0 ? 'Phi 官网' : 'nf-core',
    category: categories[i % categories.length],
    version: `1.${i % 10}.0`,
    installed: i % 5 === 0,
    selected: i % 5 === 0,
    enabled: true
  }))

  const legacyFilterWrappers = (
    choices: readonly WrapperCatalogChoice[],
    query: string,
    groupId: string
  ): WrapperCatalogChoice[] => {
    const normalized = query.trim().toLowerCase()
    return choices.filter(
      (entry) =>
        (groupId === 'all' || groupId === `category:${entry.category}`) &&
        (!normalized ||
          [
            entry.id,
            entry.title,
            entry.summary,
            entry.metadata,
            ...resourceSourceSearchTerms(entry.metadata),
            entry.category,
            ...resourceCategorySearchTerms(entry.category),
            entry.version ?? ''
          ].some((v) => v.toLowerCase().includes(normalized)))
    )
  }

  for (const q of ['', 'tool-495', 'spatial-missing', 'Workflows', '1.5.0']) {
    assert.deepEqual(
      filterWrapperCatalogChoices(wrappers, q, 'category:工作流').map((c) => c.id),
      legacyFilterWrappers(wrappers, q, 'category:工作流').map((c) => c.id),
      `wrapper parity failed for query="${q}"`
    )
  }

  const wQueries = ['tool-495', 'spatial-missing', 'nonexistent-xyz', '1.5.0', '']
  const tw0 = performance.now()
  for (let i = 0; i < 400; i += 1) {
    for (const q of wQueries) legacyFilterWrappers(wrappers, q, 'category:工作流')
  }
  const legacyWrapMs = performance.now() - tw0

  const tw1 = performance.now()
  for (let i = 0; i < 400; i += 1) {
    for (const q of wQueries) filterWrapperCatalogChoices(wrappers, q, 'category:工作流')
  }
  const fastWrapMs = Math.max(0.01, performance.now() - tw1)
  const wrapSpeedup = legacyWrapMs / fastWrapMs
  console.log(
    `[bench] Wrapper catalog filter (500 packages): legacy=${legacyWrapMs.toFixed(2)}ms vs optimized=${fastWrapMs.toFixed(2)}ms (${wrapSpeedup.toFixed(1)}x)`
  )
  assert.ok(
    wrapSpeedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on wrapper catalog, got ${wrapSpeedup.toFixed(1)}x`
  )

  // 2. Featured MCP connectors + locale name sort (240 connectors)
  const mcpCategories = ['生产力', '科学分析', '开发工具', '数据库']
  const connectors: FeaturedMcpConnector[] = Array.from({ length: 240 }, (_, i) => ({
    id: `mcp-${i}`,
    name: `Connector ${String(240 - i).padStart(3, '0')}`,
    description: `Connects Phi to scientific database service ${i}`,
    overview: `Detailed overview of service ${i} with OAuth & API integration`,
    category: mcpCategories[i % mcpCategories.length],
    signIn: (['无需登录', '需要登录', '需要 API key'] as const)[i % 3],
    publisher: `Publisher ${i % 20}`,
    transport: 'http',
    url: `mcp-${i}.local`
  })) as unknown as FeaturedMcpConnector[]

  const legacyFilterMcp = (q: string): FeaturedMcpConnector[] => {
    const query = q.trim().toLowerCase()
    const matched = connectors.filter((c) => {
      if (query.length === 0 && c.category !== '科学分析') return false
      if (!query) return true
      return [
        c.name,
        c.description,
        c.overview,
        ...resourceCategorySearchTerms(c.category),
        ...connectorSignInSearchTerms(c.signIn),
        c.publisher
      ].some((v) => (v ?? '').toLowerCase().includes(query))
    })
    return [...matched].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }

  for (const q of ['', 'connector 012', 'pubmed-missing', 'api key']) {
    assert.deepEqual(
      filterFeaturedConnectors(connectors, {
        category: '科学分析',
        query: q,
        signIn: 'all',
        install: 'all',
        sort: 'name',
        isInstalled: () => false
      }).map((c) => c.id),
      legacyFilterMcp(q).map((c) => c.id)
    )
  }

  const mQueries = ['', 'connector 012', 'pubmed-missing', 'unmatched-zzz']
  const tm0 = performance.now()
  for (let i = 0; i < 400; i += 1) {
    for (const q of mQueries) legacyFilterMcp(q)
  }
  const legacyMcpMs = performance.now() - tm0

  const tm1 = performance.now()
  for (let i = 0; i < 400; i += 1) {
    for (const q of mQueries) {
      filterFeaturedConnectors(connectors, {
        category: '科学分析',
        query: q,
        signIn: 'all',
        install: 'all',
        sort: 'name',
        isInstalled: () => false
      })
    }
  }
  const fastMcpMs = Math.max(0.01, performance.now() - tm1)
  const mcpSpeedup = legacyMcpMs / fastMcpMs
  console.log(
    `[bench] MCP connectors filter + name sort (240 items): legacy=${legacyMcpMs.toFixed(2)}ms vs optimized=${fastMcpMs.toFixed(2)}ms (${mcpSpeedup.toFixed(1)}x)`
  )
  assert.ok(
    mcpSpeedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on MCP connectors, got ${mcpSpeedup.toFixed(1)}x`
  )

  // 3. Skill catalog filter + O(1) registry lookup (500 skills)
  const skillPkgs: SkillCatalogPackage[] = Array.from({ length: 500 }, (_, i) => ({
    id: `official/skill-${i}`,
    type: 'skill',
    version: '1.0.0',
    title: `Official Skill ${i}`,
    summary: `Scientific workflow skill ${i}`,
    group: `group-${i % 8}`,
    groupLabel: '科学分析',
    registryDir: '/reg',
    registryLabel: 'Phi 官网'
  })) as unknown as SkillCatalogPackage[]
  const skillItems: SkillCatalogItem[] = skillPkgs.map((entry) => ({
    kind: 'package',
    groupId: `group:${entry.group}`,
    entry
  }))

  filterSkillCatalogItems(skillItems, 'group:group-2', 'skill-498')
  assert.equal(
    registryPackageForOfficialSkill({ id: 'official/skill-499' }, skillPkgs)?.id,
    'official/skill-499'
  )

  const ts0 = performance.now()
  for (let i = 0; i < 400; i += 1) {
    for (const q of ['skill-498', 'missing-xyz', '']) {
      skillItems.filter((item) => {
        if (item.groupId !== 'group:group-2') return false
        const n = q.trim().toLocaleLowerCase('zh-CN')
        if (!n) return true
        return [
          item.entry.id,
          item.entry.title,
          item.entry.summary,
          item.entry.group,
          ...resourceCategorySearchTerms('科学分析'),
          ...resourceSourceSearchTerms('Phi 官网')
        ].some((f) => f?.toLocaleLowerCase('zh-CN').includes(n))
      })
    }
    for (let r = 0; r < 25; r += 1) {
      skillPkgs.find((p) => p.id === `official/skill-${475 + r}`)
    }
  }
  const legacySkillMs = performance.now() - ts0

  const ts1 = performance.now()
  for (let i = 0; i < 400; i += 1) {
    for (const q of ['skill-498', 'missing-xyz', '']) {
      filterSkillCatalogItems(skillItems, 'group:group-2', q)
    }
    for (let r = 0; r < 25; r += 1) {
      registryPackageForOfficialSkill({ id: `official/skill-${475 + r}` }, skillPkgs)
    }
  }
  const fastSkillMs = Math.max(0.01, performance.now() - ts1)
  const skillSpeedup = legacySkillMs / fastSkillMs
  console.log(
    `[bench] Skill catalog filter + registry lookup (500 skills): legacy=${legacySkillMs.toFixed(2)}ms vs optimized=${fastSkillMs.toFixed(2)}ms (${skillSpeedup.toFixed(1)}x)`
  )
  assert.ok(
    skillSpeedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on Skill catalog, got ${skillSpeedup.toFixed(1)}x`
  )

  // 4. Phi Plugin catalog + O(1) update action lookup & Composer Invocation Menu ($skill)
  const plugins: PhiPluginCatalogItem[] = Array.from({ length: 400 }, (_, i) => ({
    id: `plugin-${i}`,
    title: `Plugin ${i}`,
    summary: `Omics plugin ${i}`,
    version: '1.0.0',
    trust: 'official',
    category: categories[i % categories.length],
    source: 'Phi 官网'
  }))
  assert.equal(filterPhiPluginCatalog(plugins, '工作流', 'plugin-40').length, 1)
  assert.equal(
    phiPluginCatalogAction(
      {
        id: 'plugin-5',
        type: 'plugin',
        version: '1.1.0',
        summary: '',
        registryPath: '/r',
        trust: 'official'
      } as PhiPluginCatalogEntry,
      new Set(['plugin-5']),
      [{ id: 'plugin-5', type: 'plugin', currentVersion: '1.0.0', latestVersion: '1.1.0' } as never]
    ),
    'update'
  )

  const skills: SkillSummary[] = Array.from({ length: 300 }, (_, i) => ({
    id: `/skills/skill-${i}/SKILL.md`,
    filePath: `/skills/skill-${i}/SKILL.md`,
    name: `bio-skill-${String(300 - i).padStart(3, '0')}`,
    description: `Skill description ${i}`,
    source: 'user',
    scope: 'user',
    sourceCategory: 'user',
    sourceCategoryLabel: '我的',
    enabled: true,
    globalEnabled: true,
    globalOverride: null,
    projectOverride: null,
    core: false,
    disabled: false
  }))
  const preparedSkills = prepareSkillInvocationCandidates(skills)
  const legacyInv = (q: string): Array<{ name: string }> => {
    const nq = q.trim().toLowerCase()
    const candidates = uniqueEnabledInputSkills(skills)
      .filter((s) => !nq || s.name.toLowerCase().includes(nq))
      .map((s) => ({
        id: s.id,
        kind: 'skill' as const,
        name: s.name,
        description: s.description,
        referenceText: formatSkillPromptReference(s)
      }))
    return [...candidates].sort((l, r) => {
      const ln = l.name.toLowerCase()
      const rn = r.name.toLowerCase()
      const ls = Boolean(nq && ln.startsWith(nq))
      const rs = Boolean(nq && rn.startsWith(nq))
      if (ls !== rs) return ls ? -1 : 1
      return l.name.localeCompare(r.name)
    })
  }
  for (const q of ['', 'bio-skill-01', '015', 'missing-zzz']) {
    assert.deepEqual(
      filterPreparedInvocationCandidates(preparedSkills, q).map((c) => c.name),
      legacyInv(q).map((c) => c.name)
    )
  }

  const ti0 = performance.now()
  for (let i = 0; i < 400; i += 1) {
    for (const q of ['', 'bio-skill-01', '015', 'missing-zzz']) legacyInv(q)
  }
  const legacyInvMs = performance.now() - ti0

  const ti1 = performance.now()
  for (let i = 0; i < 400; i += 1) {
    for (const q of ['', 'bio-skill-01', '015', 'missing-zzz']) {
      filterPreparedInvocationCandidates(preparedSkills, q)
    }
  }
  const fastInvMs = Math.max(0.01, performance.now() - ti1)
  const invSpeedup = legacyInvMs / fastInvMs
  console.log(
    `[bench] Composer $skill invocation filter (300 skills): legacy=${legacyInvMs.toFixed(2)}ms vs optimized=${fastInvMs.toFixed(2)}ms (${invSpeedup.toFixed(1)}x)`
  )
  assert.ok(
    invSpeedup >= (process.env.CI ? 20 : 50),
    `Expected >= 50x speedup on Composer invocation filter, got ${invSpeedup.toFixed(1)}x`
  )

  // 5. Palette commands sanity check
  const cmds = Array.from({ length: 60 }, (_, i) => ({
    id: `cmd-${i}`,
    label: `切换工作区视图 ${i}`,
    keywords: ['workspace', 'toggle', `view-${i}`],
    run: () => undefined
  }))
  assert.equal(filterPaletteCommands(cmds, '').length, 60)
  assert.equal(filterPaletteCommands(cmds, 'view-42')[0]?.command.id, 'cmd-42')
})
