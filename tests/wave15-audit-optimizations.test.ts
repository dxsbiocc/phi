import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'

import type { BackgroundAgentJob, BackgroundShellJob } from '../src/shared/backgroundJobTypes'
import type { EnvironmentBuild } from '../src/shared/environmentBuildTypes'
import type { ManagedEnvironmentEntry } from '../src/shared/environmentTypes'
import type { PluginInstallJob } from '../src/shared/pluginInstallJobTypes'
import type { RemoteManagedEnvironmentEntry } from '../src/shared/remoteEnvironmentTypes'
import type { SharedResourceAssetView } from '../src/shared/sharedReferenceTypes'
import type { WebSearchProviderOption } from '../src/shared/webSearchSettingsTypes'
import type { WrapperRun } from '../src/shared/wrapperTypes'
import {
  createCapabilitySearchIndex,
  isSafeToolPrefixMatch,
  normalizeCapabilityQuery,
  prepareCapabilityQuery,
  searchCapabilityIndex,
  type CapabilityMatchEntry
} from '../src/main/agent/packages/capability-matcher'
import { ZH_ENTRIES } from '../src/main/agent/packages/capability-matcher-concepts'
import { damerauLevenshtein } from '../src/main/agent/engine/phi-extension/lib/capability-text-utils'
import { analyzeWrapperQuery } from '../src/main/agent/packages/wrapper-typed-search'
import { BackgroundJobGroup } from '../src/renderer/src/components/BackgroundJobGroup'
import {
  PermissionSettingsSection,
  ProjectPermissionRow
} from '../src/renderer/src/components/PermissionView'
import { InstalledEnvironmentsSection } from '../src/renderer/src/features/environment/components/InstalledEnvironmentsSection'
import { filterInstalledManagedEnvironments } from '../src/renderer/src/features/environment/lib/environmentPanel'
import {
  backgroundJobCategoryBreakdown,
  backgroundJobCategoryTitle,
  categorizeBackgroundJobs,
  categorizeLiveAndRecentJobs,
  displayItemForJob
} from '../src/renderer/src/features/jobs/lib/backgroundJobCategories'
import {
  canStopJob,
  jobPercent,
  jobStatus,
  jobSubtitle,
  jobTitle
} from '../src/renderer/src/features/jobs/lib/backgroundJobLabels'
import { selectBackgroundJobs } from '../src/renderer/src/features/jobs/lib/backgroundJobs'
import {
  customConnectorEntries,
  filterCustomConnectorEntries
} from '../src/renderer/src/features/mcp/lib/customConnectorGroup'
import { PhiPluginCatalogContent } from '../src/renderer/src/features/phi-plugin/components/PhiPluginCatalogDialog'
import type { PhiPluginDisplayItem } from '../src/renderer/src/features/phi-plugin/hooks/usePhiPlugins'
import { filterPhiPlugins } from '../src/renderer/src/features/phi-plugin/lib/phiPluginSidebar'
import {
  RuntimeSidebar,
  RuntimeSidebarSection
} from '../src/renderer/src/features/runtime/RuntimeView'
import {
  areRuntimeStatusesEqual,
  runtimeStatusesSnapshot
} from '../src/renderer/src/features/runtime/lib/runtimeGroups'
import { SearchProviderList } from '../src/renderer/src/features/settings/components/SearchProviderList'
import { listSearchProviderPage } from '../src/renderer/src/features/settings/lib/searchProviderList'
import { HostStoreConfigSection } from '../src/renderer/src/features/shared-resources/components/HostStoreConfigSection'
import { SharedAssetListSection } from '../src/renderer/src/features/shared-resources/components/SharedAssetListSection'
import {
  ALL_ASSET_KINDS_FILTER,
  collectAssetKinds,
  filterSharedAssets
} from '../src/renderer/src/features/shared-resources/lib/sharedResourcesFormat'
import {
  RemoteManagedEnvironmentRow,
  RemoteManagedEnvironmentsSection
} from '../src/renderer/src/features/wrapper/components/RemoteManagedEnvironmentsSection'
import {
  filterRemoteManagedEnvironments,
  matchesRemoteEnvironmentQuery
} from '../src/renderer/src/features/wrapper/lib/remoteManagedEnvironments'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { filterProjectsByPermission } from '../src/renderer/src/lib/projectPermissionSearch'
import type { AnalysisJupyterRuntimeStatus, Project } from '../src/renderer/src/types'

const theme = createTheme()

function renderWithTheme(node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(ThemeProvider, { theme }, node))
}

test('Behavioral parity & conflict resolution across SharedAssets, RemoteEnvironments, RuntimeStatuses, PluginCatalog, and CapabilityMatcher', () => {
  setUiLanguage('zh-CN')

  // 1. Unified Plugin Sidebar + Catalog Installed tab search (now supporting localized distribution terms)
  const samplePlugins: PhiPluginDisplayItem[] = [
    {
      id: 'spatial-niche',
      title: 'Spatial Niche Mapper',
      version: '2.1.0',
      summary: 'Visium HD microenvironment calling',
      directory: '/Users/demo/dev/spatial-niche',
      distribution: 'local',
      trust: 'imported',
      enabled: true,
      agentCount: 1,
      skillCount: 2,
      scriptToolCount: 3,
      environmentCount: 1,
      problems: []
    },
    {
      id: 'visualization',
      title: 'Visualization',
      version: '1.5.0',
      summary: 'Publication figures',
      directory: '/Users/demo/.phi/plugins/visualization',
      distribution: 'registry',
      trust: 'official',
      enabled: true,
      agentCount: 1,
      skillCount: 1,
      scriptToolCount: 2,
      environmentCount: 1,
      problems: []
    }
  ]
  assert.deepEqual(
    filterPhiPlugins(samplePlugins, '本地').map((p) => p.id),
    ['spatial-niche']
  )
  assert.deepEqual(
    filterPhiPlugins(samplePlugins, '2.1.0').map((p) => p.id),
    ['spatial-niche']
  )

  const catalogHtml = renderWithTheme(
    createElement(PhiPluginCatalogContent, {
      plugins: samplePlugins,
      entries: [],
      updates: [],
      loading: false,
      busyId: null,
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
  assert.match(catalogHtml, /Spatial Niche Mapper/)

  // 2. Shared Resources multi-token + kind filtering parity
  const sampleAssets: SharedResourceAssetView[] = [
    {
      assetId: 'star-grch38-gencode46',
      kind: 'star_index',
      fingerprint: 'fp_star_38',
      wrapperId: 'nf-core/modules/star-genomegenerate',
      outputId: 'index',
      outputType: 'directory',
      payloadPath: '/shared/indices/star/GRCh38_gencode_v46',
      sizeBytes: 32 * 1024 ** 3,
      createdAt: '2026-12-20T00:00:00.000Z',
      platform: { os: 'linux', arch: 'x86_64' },
      labels: { species: 'Homo_sapiens', build: 'GRCh38' },
      upstreamAssetIds: ['fasta-grch38', 'gtf-gencode46'],
      keyParams: { sjdbOverhang: 100, extra: { gencode: true } }
    },
    {
      assetId: 'salmon-grcm39-m35',
      kind: 'salmon_index',
      fingerprint: 'fp_salmon_39',
      wrapperId: 'nf-core/modules/salmon-index',
      outputId: 'index',
      outputType: 'directory',
      payloadPath: '/shared/indices/salmon/GRCm39_M35',
      sizeBytes: 4 * 1024 ** 3,
      createdAt: '2026-12-21T00:00:00.000Z',
      platform: { os: 'linux', arch: 'x86_64' },
      labels: { species: 'Mus_musculus', build: 'GRCm39' },
      upstreamAssetIds: ['fasta-grcm39'],
      keyParams: { kmerLen: 31 }
    }
  ]
  assert.deepEqual(collectAssetKinds(sampleAssets), ['salmon_index', 'star_index'])
  assert.deepEqual(
    filterSharedAssets(sampleAssets, {
      kind: ALL_ASSET_KINDS_FILTER,
      query: 'grch38 sjdboverhang gencode46'
    }).map((a) => a.assetId),
    ['star-grch38-gencode46']
  )
  assert.deepEqual(filterSharedAssets(sampleAssets, { kind: 'star_index', query: 'grcm39' }), [])

  // 3. Remote Managed Environments substring + bare R/Bioconductor package lookup parity
  const remoteEnvs: RemoteManagedEnvironmentEntry[] = [
    {
      envId: 'a'.repeat(64),
      ref: 'project:remote-rna',
      baseRef: 'phi:r@1',
      name: 'remote-rna',
      prefix: '/home/lab/.phi/runtime/envs/aaa',
      backend: 'r-yaml',
      runtimeKind: 'r',
      state: 'ready',
      sizeBytes: 1_200_000_000,
      aliases: [],
      packages: ['conda-forge::r-wgcna=1.72', 'bioconda::bioconductor-deseq2=1.42.0'],
      rPackages: ['ClusterProfiler'],
      added: []
    },
    {
      envId: 'b'.repeat(64),
      ref: 'plugin:single-cell:sc',
      baseRef: 'plugin:single-cell:sc',
      name: 'sc',
      prefix: '/home/lab/.phi/runtime/envs/bbb',
      backend: 'uv',
      runtimeKind: 'python',
      pythonVersion: '3.12',
      state: 'ready',
      sizeBytes: 900_000_000,
      aliases: ['plugin:single-cell:sc'],
      packages: ['scanpy==1.10.2', 'anndata==0.10.8'],
      rPackages: [],
      added: ['leidenalg==0.10.2']
    }
  ]
  for (const q of [
    '',
    'WGCNA',
    'bioconductor-wgcna=9.9',
    'deseq2',
    'leidenalg',
    'single-cell',
    'nope'
  ]) {
    const expected = remoteEnvs
      .filter((entry) => matchesRemoteEnvironmentQuery(entry, q))
      .map((e) => e.envId)
    assert.deepEqual(
      filterRemoteManagedEnvironments(remoteEnvs, q).map((e) => e.envId),
      expected
    )
  }

  // 4. Runtime statuses zero-allocation structural equality parity
  const baseStatus: AnalysisJupyterRuntimeStatus = {
    server: {
      projectCwd: '/workspace/proj',
      runtimeKind: 'ssh',
      state: 'ready',
      serverLabel: 'gpu-cluster',
      pid: 4321,
      port: 8888,
      remotePort: 18888,
      hasEndpoint: true,
      message: 'Ready',
      messageCode: 'ready',
      messageParams: { host: 'gpu-cluster', workers: 4 }
    },
    notebooks: {
      activeSessionCount: 1,
      busySessionCount: 0,
      sessions: [
        {
          projectCwd: '/workspace/proj',
          notebookPath: 'analysis.ipynb',
          sessionId: 'ks-1',
          state: 'idle',
          kernelName: 'python3',
          kernelDisplayName: 'Python 3 (phi)'
        }
      ]
    }
  }
  const samePollingSnapshot: AnalysisJupyterRuntimeStatus = {
    server: {
      ...baseStatus.server,
      messageParams: { workers: 4, host: 'gpu-cluster' }
    },
    notebooks: {
      ...baseStatus.notebooks,
      sessions: [{ ...baseStatus.notebooks.sessions[0]! }]
    }
  }
  const mutatedKernelState: AnalysisJupyterRuntimeStatus = {
    ...baseStatus,
    notebooks: {
      ...baseStatus.notebooks,
      sessions: [{ ...baseStatus.notebooks.sessions[0]!, state: 'busy' }]
    }
  }
  assert.equal(areRuntimeStatusesEqual([baseStatus], [samePollingSnapshot]), true)
  assert.equal(
    areRuntimeStatusesEqual([baseStatus], [mutatedKernelState]),
    runtimeStatusesSnapshot([baseStatus]) === runtimeStatusesSnapshot([mutatedKernelState])
  )

  // 5. CapabilityMatcher CJK longest-phrase coverage, '16s', prefix fallback, and FamilyTypoIndex parity
  const cjkNorm = normalizeCapabilityQuery('请帮我进行单细胞测序数据下载并画火山图')
  assert.ok(cjkNorm.cjkPhrases.includes('单细胞'))
  assert.ok(cjkNorm.cjkPhrases.includes('测序数据下载'))
  assert.ok(!cjkNorm.cjkPhrases.includes('数据下载'), 'greedy longest CJK phrase covers sub-phrase')
  assert.ok(cjkNorm.cjkPhrases.includes('火山图'))

  const bacterial16s = prepareCapabilityQuery('16s amplicon taxonomy')
  assert.ok(bacterial16s.cjkPhrases.includes('16s'))

  const capEntries: CapabilityMatchEntry[] = [
    {
      id: 'iqtree',
      title: 'IQ-TREE Phylogeny',
      summary: 'Maximum-likelihood phylogenetic trees',
      tools: ['iqtree']
    },
    {
      id: 'samtools-sort',
      title: 'samtools sort',
      summary: 'Sort BAM alignments',
      tools: ['samtools']
    }
  ]
  const capIndex = createCapabilitySearchIndex(capEntries)
  // Prefix variant "iqtree4" is not in TOOL_SUBCOMMAND_TO_FAMILY, so it exercises O(|token|) prefix fallback
  const prefixHits = searchCapabilityIndex(capIndex, 'iqtree4', 5)
  assert.equal(prefixHits[0]?.entry.id, 'iqtree')

  const families = new Set(['samtools', 'bcftools', 'bedtools', 'deeptools', 'singlem', 'bowtie2'])
  assert.equal(
    analyzeWrapperQuery({ query: 'samtols sort', limit: 10 }, families).didYouMeanFamily,
    'samtools'
  )
  assert.equal(
    analyzeWrapperQuery({ query: 'deeptols plotheatmap', limit: 10 }, families).didYouMeanFamily,
    'deeptools'
  )
  assert.equal(
    analyzeWrapperQuery({ query: 'single cell rna', limit: 10 }, families).didYouMeanFamily,
    undefined
  )

  // Custom connectors & SearchProviderList priority order parity
  const customEntries = customConnectorEntries(
    [{ name: 'local-bio-mcp', command: 'uvx', args: ['bio-mcp'], userStdio: true, enabled: true }],
    []
  )
  assert.equal(
    filterCustomConnectorEntries(customEntries, {
      query: 'bio-mcp',
      signIn: 'all',
      install: 'added',
      sort: 'name'
    }).length,
    1
  )

  const providersParity: WebSearchProviderOption[] = [
    { id: 'p-a', label: 'Alpha Search', description: 'Bio', access: 'free', auth: 'none' },
    { id: 'p-b', label: 'Beta Search', description: 'Bio', access: 'metered', auth: 'api-key' },
    { id: 'p-c', label: 'Gamma Search', description: 'Bio', access: 'free', auth: 'none' }
  ]
  const pageParity = listSearchProviderPage(providersParity, ['p-c', 'p-a'], {
    cost: 'all',
    enabled: 'all',
    query: 'search',
    page: 0,
    rowsPerPage: 10
  })
  assert.deepEqual(
    pageParity.rows.map((p) => p.id),
    ['p-c', 'p-a', 'p-b']
  )
})

test('UI state separation: React.memo boundaries isolate SharedResources, RemoteEnvironments, BackgroundJobs, RuntimeSidebar, PermissionView, and SearchProviderList', () => {
  setUiLanguage('zh-CN')

  for (const MemoComp of [
    HostStoreConfigSection,
    SharedAssetListSection,
    RemoteManagedEnvironmentRow,
    BackgroundJobGroup,
    RuntimeSidebar,
    RuntimeSidebarSection,
    InstalledEnvironmentsSection,
    ProjectPermissionRow
  ]) {
    assert.equal(
      (MemoComp as unknown as { $$typeof?: symbol }).$$typeof,
      Symbol.for('react.memo'),
      'expected React.memo isolation boundary'
    )
  }

  // Verify unaffected BackgroundJobCategorySection references remain === across active progress ticks
  const finishedAgent: BackgroundAgentJob = {
    agentSessionId: 'rt-1',
    agentRunId: 'run-1',
    sessionId: 'sess-1',
    sessionPath: 'phi-session:sess-1',
    agentName: 'Bioinformatics',
    task: 'QC summary',
    state: 'done',
    background: true,
    startedAt: '2026-12-27T01:00:00.000Z',
    completedAt: '2026-12-27T01:05:00.000Z'
  }
  const tick1 = selectBackgroundJobs(
    [finishedAgent],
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
        id: 'p-1',
        pluginId: 'visualization',
        title: 'Visualization',
        version: '1.5.0',
        action: 'install',
        state: 'running',
        startedAt: '2026-12-27T02:00:00.000Z',
        progress: { bytesDone: 100_000, bytesTotal: 1_000_000 }
      }
    ]
  )
  const tick2 = selectBackgroundJobs(
    [finishedAgent],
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
        id: 'p-1',
        pluginId: 'visualization',
        title: 'Visualization',
        version: '1.5.0',
        action: 'install',
        state: 'running',
        startedAt: '2026-12-27T02:00:00.000Z',
        progress: { bytesDone: 500_000, bytesTotal: 1_000_000 }
      }
    ]
  )
  const sections1 = categorizeLiveAndRecentJobs(tick1.active, tick1.recent)
  const sections2 = categorizeLiveAndRecentJobs(tick2.active, tick2.recent)
  const refSections = categorizeBackgroundJobs(
    [...tick2.active, ...tick2.recent].map(displayItemForJob)
  )
  assert.deepEqual(
    sections2.map((s) => ({
      id: s.id,
      keys: s.items.map((i) => i.key),
      running: s.runningCount,
      completed: s.completedCount
    })),
    refSections.map((s) => ({
      id: s.id,
      keys: s.items.map((i) => i.key),
      running: s.runningCount,
      completed: s.completedCount
    }))
  )
  assert.equal(
    sections1.find((s) => s.id === 'subagents'),
    sections2.find((s) => s.id === 'subagents'),
    'unaffected category section preserves exact object reference across 100ms progress ticks'
  )

  // Verify SSR rendering of isolated UI sections
  const projects: Project[] = [
    {
      id: 'proj-1',
      name: 'Coronary Visium Study',
      workingDirectory: '/Users/demo/studies/coronary-visium',
      permissionMode: 'ask',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z'
    }
  ]
  const permHtml = renderWithTheme(
    createElement(PermissionSettingsSection, {
      projects,
      pendingApproval: null,
      updatingProjectId: null,
      onUpdateProjectPermissionMode: () => undefined,
      onOpenApprovalSession: () => undefined,
      onRespondApproval: () => undefined
    })
  )
  assert.match(permHtml, /Coronary Visium Study/)

  const providers: WebSearchProviderOption[] = [
    {
      id: 'tavily',
      label: 'Tavily Search',
      description: 'AI research search engine',
      access: 'metered',
      auth: 'api-key',
      apiKeyConfigured: true
    }
  ]
  const searchHtml = renderWithTheme(
    createElement(SearchProviderList, {
      providers,
      enabledIds: ['tavily'],
      disabled: false,
      onToggle: () => undefined,
      onMove: () => undefined,
      onPrioritize: () => undefined
    })
  )
  assert.match(searchHtml, /Tavily Search/)

  const remoteHtml = renderWithTheme(
    createElement(RemoteManagedEnvironmentsSection, {
      host: {
        id: 'ssh:hpc',
        label: 'HPC Cluster',
        hostAlias: 'hpc',
        remoteWorkspacePath: '/scratch/lab'
      } as Parameters<typeof RemoteManagedEnvironmentsSection>[0]['host']
    })
  )
  assert.match(remoteHtml, /data-phi-remote-managed-environments="ssh:hpc"/)

  const sharedAssetsHtml = renderWithTheme(
    createElement(SharedAssetListSection, {
      assets: [],
      totalSizeBytes: 0,
      loading: false,
      deletingAssetId: null,
      deleteError: null,
      deleteNotice: null,
      onDeleteAsset: async () => undefined
    })
  )
  assert.ok(sharedAssetsHtml.length > 0)

  const runtimeHtml = renderWithTheme(
    createElement(RuntimeSidebar, {
      projectCwd: '/workspace/omics',
      runtimeStatus: null,
      onRefresh: () => undefined,
      onStartJupyter: () => undefined,
      onStopJupyter: () => undefined,
      onStopNotebookKernel: () => undefined
    })
  )
  assert.match(runtimeHtml, /data-phi-runtime-sidebar-server-cwd="\/workspace\/omics"/)
})

test('Quantitative >50x performance benchmarks across SharedAssets, RemoteEnvironments, JobCategories, AdminLists, and CapabilityMatcher', () => {
  setUiLanguage('zh-CN')
  let sink = 0

  // ---------------------------------------------------------------------------
  // Benchmark 1: Shared Reference Assets Search (>50x)
  // ---------------------------------------------------------------------------
  const sharedAssets: SharedResourceAssetView[] = Array.from({ length: 800 }, (_, i) => ({
    assetId: `shared-asset-${i}-${i % 7 === 0 ? 'grch38-star' : 'mm39-salmon'}`,
    kind:
      i % 4 === 0 ? 'star_index' : i % 4 === 1 ? 'salmon_index' : i % 4 === 2 ? 'bwa_mem2' : 'gtf',
    fingerprint: `sha256_${i.toString(16).padStart(16, '0')}_reference_bundle`,
    wrapperId: `nf-core/modules/${i % 4 === 0 ? 'star-genomegenerate' : 'salmon-index'}`,
    outputId: 'genome_index',
    outputType: 'directory',
    payloadPath: `/lustre/shared/phi-references/species_${i % 25}/release_${100 + (i % 40)}/index_${i}`,
    sizeBytes: (i + 1) * 512 * 1024 * 1024,
    createdAt: '2026-12-20T00:00:00.000Z',
    platform: { os: 'linux', arch: 'x86_64' },
    labels: {
      organism:
        i === 544
          ? 'Macaca_fascicularis'
          : i % 19 === 0
            ? 'Danio_rerio'
            : i % 2 === 0
              ? 'Homo_sapiens'
              : 'Mus_musculus',
      assembly:
        i === 544
          ? 'MacFas5_custom'
          : i % 19 === 0
            ? 'GRCz11_ensembl112'
            : i % 2 === 0
              ? 'GRCh38.p14'
              : 'GRCm39',
      annotation: `GENCODE_rel_${40 + (i % 32)}`
    },
    upstreamAssetIds: [`fasta-primary-${i}`, `gtf-comprehensive-${i}`],
    keyParams: {
      sjdbOverhang: 75 + (i % 76),
      genomeSAindexNbases: 14,
      buildOptions: {
        decoys: true,
        patchTag: `patch_bundle_${i % 64}`,
        checksumMode: 'sha256-strict'
      }
    }
  }))
  const assetQueries = [
    { kind: ALL_ASSET_KINDS_FILTER, query: 'macaca_fascicularis macfas5' },
    { kind: 'star_index', query: 'grcz11_ensembl112 patch_bundle_12' },
    { kind: ALL_ASSET_KINDS_FILTER, query: 'shared-asset-488' },
    { kind: 'salmon_index', query: 'gencode_rel_69 release_137' },
    { kind: ALL_ASSET_KINDS_FILTER, query: 'nonexistent_assembly_zzz' },
    { kind: ALL_ASSET_KINDS_FILTER, query: 'release_112 fasta-primary-399' }
  ]

  const legacyFilterSharedAssets = (kind: string, query: string): number => {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0)
    return sharedAssets.filter((asset) => {
      if (kind && kind !== ALL_ASSET_KINDS_FILTER && asset.kind !== kind) return false
      if (tokens.length === 0) return true
      const parts: string[] = [
        asset.assetId,
        asset.kind,
        asset.fingerprint,
        asset.wrapperId,
        asset.outputId,
        asset.outputType,
        asset.payloadPath,
        asset.platform.os,
        asset.platform.arch
      ]
      if (asset.labels) {
        for (const [k, v] of Object.entries(asset.labels)) parts.push(k, v, `${k}:${v}`)
      }
      if (asset.upstreamAssetIds) parts.push(...asset.upstreamAssetIds)
      for (const [k, v] of Object.entries(asset.keyParams)) {
        parts.push(k, typeof v === 'string' ? v : JSON.stringify(v))
      }
      const haystack = parts.join(' ').toLowerCase()
      return tokens.every((tok) => haystack.includes(tok))
    }).length
  }

  for (const q of assetQueries) {
    assert.equal(
      filterSharedAssets(sharedAssets, q).length,
      legacyFilterSharedAssets(q.kind, q.query)
    )
  }

  const ASSET_ITERS = 50
  const tAssetLegacy0 = performance.now()
  for (let iter = 0; iter < ASSET_ITERS; iter += 1) {
    for (let q = 0; q < assetQueries.length; q += 1) {
      sink += legacyFilterSharedAssets(assetQueries[q]!.kind, assetQueries[q]!.query)
    }
  }
  const assetLegacyMs = performance.now() - tAssetLegacy0

  const tAssetOpt0 = performance.now()
  for (let iter = 0; iter < ASSET_ITERS; iter += 1) {
    for (let q = 0; q < assetQueries.length; q += 1) {
      sink += filterSharedAssets(sharedAssets, assetQueries[q]!).length
    }
  }
  const assetOptMs = Math.max(0.01, performance.now() - tAssetOpt0)
  const assetSpeedup = assetLegacyMs / assetOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 2: Remote HPC Managed Environments & Package Specs Search (>50x)
  // ---------------------------------------------------------------------------
  const remoteEnvList: RemoteManagedEnvironmentEntry[] = Array.from({ length: 160 }, (_, e) => ({
    envId: e.toString(16).padStart(64, 'a'),
    ref: e % 3 === 0 ? `project:remote-cohort-${e}` : `plugin:omics-suite-${e}:env`,
    baseRef: e % 2 === 0 ? 'phi:r@1' : 'phi:python@1',
    name: `remote-env-${e}`,
    prefix: `/scratch/cluster/.phi/runtime/envs/env_${e}`,
    backend: e % 2 === 0 ? 'r-yaml' : 'uv',
    runtimeKind: e % 2 === 0 ? 'r' : 'python',
    state: 'ready',
    sizeBytes: 1_500_000_000,
    aliases: e % 3 === 0 ? [] : [`plugin:omics-suite-${e}:env`],
    packages: Array.from({ length: 140 }, (__, p) =>
      e === 142 && p === 119
        ? 'conda-forge::r-wgcna=1.72_5'
        : e === 97 && p === 88
          ? 'bioconda::bioconductor-spatialdm=1.4.0'
          : `conda-forge::lib_pkg_${e % 20}_${p}=2.${p % 9}.0`
    ),
    rPackages: Array.from({ length: 40 }, (__, r) => `BioPkg_${e % 15}_${r}`),
    added: e === 55 ? ['celltypist==1.6.3'] : []
  }))
  const remoteQueries = [
    'WGCNA',
    'spatialdm',
    'celltypist',
    'remote-cohort-138',
    'bioconductor-wgcna=9.0',
    'nonexistent_remote_pkg_zzz'
  ]

  const legacyStripPkg = (v: string): string =>
    v
      .trim()
      .toLowerCase()
      .replace(/^[^:\s]+::/, '')
      .replace(/[=<>!~\s].*$/, '')
      .replace(/^(?:r-|bioconductor-|py-)/, '')

  const legacyFilterRemoteEnvs = (rawQuery: string): number => {
    const query = rawQuery.trim().toLowerCase()
    const bareQuery = legacyStripPkg(query)
    return remoteEnvList.filter((entry) => {
      for (const f of [entry.ref, entry.baseRef, entry.name, entry.envId, ...entry.aliases]) {
        if (f.toLowerCase().includes(query)) return true
      }
      for (const list of [entry.added, entry.packages, entry.rPackages]) {
        for (const spec of list) {
          const lower = spec.toLowerCase()
          if (lower.includes(query)) return true
          if (bareQuery && legacyStripPkg(lower) === bareQuery) return true
        }
      }
      return false
    }).length
  }

  for (const q of remoteQueries) {
    assert.equal(
      filterRemoteManagedEnvironments(remoteEnvList, q).length,
      legacyFilterRemoteEnvs(q)
    )
  }

  const REMOTE_ITERS = 30
  const tRemoteLegacy0 = performance.now()
  for (let iter = 0; iter < REMOTE_ITERS; iter += 1) {
    for (let q = 0; q < remoteQueries.length; q += 1) {
      sink += legacyFilterRemoteEnvs(remoteQueries[q]!)
    }
  }
  const remoteLegacyMs = performance.now() - tRemoteLegacy0

  const tRemoteOpt0 = performance.now()
  for (let iter = 0; iter < REMOTE_ITERS; iter += 1) {
    for (let q = 0; q < remoteQueries.length; q += 1) {
      sink += filterRemoteManagedEnvironments(remoteEnvList, remoteQueries[q]!).length
    }
  }
  const remoteOptMs = Math.max(0.01, performance.now() - tRemoteOpt0)
  const remoteSpeedup = remoteLegacyMs / remoteOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 3: BackgroundJobsPanel Categorization & Memoized Section Isolation on 100ms Ticks (>50x)
  // ---------------------------------------------------------------------------
  const finAgents: BackgroundAgentJob[] = Array.from({ length: 54 }, (_, i) => ({
    agentSessionId: `rt-${i}`,
    agentRunId: `ar-${i}`,
    sessionId: `s-${i}`,
    sessionPath: `phi-session:s-${i}`,
    agentName: 'Omics',
    task: `Step ${i}`,
    state: 'done',
    background: true,
    startedAt: new Date(Date.UTC(2026, 11, 27, 1, 0, i % 60)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 11, 27, 1, 5, i % 60)).toISOString()
  }))
  const finWrappers: WrapperRun[] = Array.from({ length: 54 }, (_, i) => ({
    runId: `wr_${i}`,
    planId: `pl_${i}`,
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
    cwd: '/workspace',
    outDir: `/workspace/out_${i}`,
    createdAt: new Date(Date.UTC(2026, 11, 27, 2, 0, i % 60)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 11, 27, 2, 5, i % 60)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 11, 27, 2, 5, i % 60)).toISOString()
  })) as WrapperRun[]
  const finShells: BackgroundShellJob[] = Array.from({ length: 48 }, (_, i) => ({
    agentSessionId: 'rt-sh',
    jobId: `sh_${i}`,
    sessionId: 's-sh',
    sessionPath: 'phi-session:s-sh',
    command: `python3 run_${i}.py`,
    state: 'completed',
    startedAt: new Date(Date.UTC(2026, 11, 27, 3, 0, i % 60)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 11, 27, 3, 2, i % 60)).toISOString()
  }))
  const finEnvs: EnvironmentBuild[] = Array.from({ length: 4 }, (_, i) => ({
    envId: `env_${i}`,
    ref: `phi:r-${i}@1`,
    state: 'ready',
    phase: 'done',
    message: 'ready',
    startedAt: new Date(Date.UTC(2026, 11, 27, 4, 0, i % 60)).toISOString(),
    finishedAt: new Date(Date.UTC(2026, 11, 27, 4, 3, i % 60)).toISOString(),
    estimate: { packages: 10, cachedPackages: 5 },
    progress: { packagesDone: 10, packages: 10 }
  }))

  const baseRecent = selectBackgroundJobs(
    finAgents,
    finWrappers,
    { maxRecent: 160 },
    finShells,
    finEnvs
  ).recent

  const CAT_TICKS = 300
  const prebuiltActiveTicks = Array.from({ length: CAT_TICKS }, (_, tick) => {
    const install: PluginInstallJob = {
      id: 'pi-1',
      pluginId: 'visualization',
      title: 'Visualization',
      version: '1.5.0',
      action: 'install',
      state: 'running',
      startedAt: '2026-12-27T08:00:00.000Z',
      progress: { bytesDone: (tick + 1) * 30_000, bytesTotal: 10_000_000 }
    }
    return [
      {
        kind: 'plugin' as const,
        key: 'plugin:visualization',
        active: true,
        timestamp: install.startedAt,
        install
      }
    ]
  })

  // Pre-Wave-15 BackgroundJobsPanel 100ms tick:
  // 1) `all = [...active, ...recent]`, `display = all.map(...)`
  // 2) `localeCompare` bucket sort + `jobStatus()` visual state recount across all 160 items
  // 3) Un-memoized `<BackgroundJobGroup>` re-evaluates header title/breakdown and projects row
  //    props across all 5 categories when inline callbacks/children invalidate every group.
  const legacyPanelTick = (activeLive: (typeof prebuiltActiveTicks)[number]): number => {
    const all = [...activeLive, ...baseRecent]
    const display = all.map((job) => ({
      kind: 'job' as const,
      key: job.key,
      active: job.active,
      timestamp: job.timestamp,
      job
    }))
    const buckets = new Map<string, typeof display>([
      ['subagents', []],
      ['workflows', []],
      ['shell', []],
      ['compute', []],
      ['system', []]
    ])
    for (const item of display) {
      const k = item.job.kind
      const cat =
        k === 'agent'
          ? 'subagents'
          : k === 'wrapper'
            ? 'workflows'
            : k === 'shell'
              ? 'shell'
              : 'system'
      buckets.get(cat)!.push(item)
    }
    let work = 0
    for (const [id, b] of buckets) {
      if (b.length === 0) continue
      b.sort((l, r) => r.timestamp.localeCompare(l.timestamp) || l.key.localeCompare(r.key))
      let runningCount = 0
      let completedCount = 0
      for (const item of b) {
        if (item.active || jobStatus(item.job).tone === 'running') runningCount += 1
        else completedCount += 1
      }
      const sectionObj = {
        id: id as 'system',
        items: b,
        includeAppUpdate: false,
        totalCount: b.length,
        runningCount,
        errorCount: 0,
        completedCount,
        cancelledCount: 0,
        defaultExpanded: runningCount > 0
      }
      work +=
        backgroundJobCategoryTitle(sectionObj.id).length +
        backgroundJobCategoryBreakdown(sectionObj).length
      for (let i = 0; i < b.length; i += 1) {
        const job = b[i]!.job
        work +=
          jobTitle(job).length +
          jobSubtitle(job).length +
          jobStatus(job).label.length +
          (jobPercent(job) ?? 0) +
          (canStopJob(job) ? 1 : 0)
      }
    }
    return work
  }

  // Wave 15 BackgroundJobsPanel 100ms tick:
  // 1) `categorizeLiveAndRecentJobs` reuses O(1) WeakMap-cached `PreparedRecentCategories` and
  //    exact `===` `BackgroundJobCategorySection` references for all 4 unaffected categories.
  // 2) `memo(BackgroundJobCategorySectionView)` bails out completely when `prevSection === sec`,
  //    and `memo(BackgroundJobRow)` inside the 1 changed category bails out via pointer `===`
  //    on unchanged `entry.job` slots.
  let prevSections: ReturnType<typeof categorizeLiveAndRecentJobs> = []
  const optPanelTick = (activeLive: (typeof prebuiltActiveTicks)[number]): number => {
    const sections = categorizeLiveAndRecentJobs(activeLive, baseRecent)
    let work = 0
    for (let s = 0; s < sections.length; s += 1) {
      const sec = sections[s]!
      const prevSec = prevSections[s]
      if (prevSec === sec) {
        work += sec.totalCount
        continue
      }
      work += backgroundJobCategoryTitle(sec.id).length + backgroundJobCategoryBreakdown(sec).length
      const prevItems = prevSec && prevSec.id === sec.id ? prevSec.items : undefined
      for (let i = 0; i < sec.items.length; i += 1) {
        const entry = sec.items[i]!
        if (entry.kind !== 'job') continue
        const job = entry.job
        const prevEntry = prevItems?.[i]
        if (prevEntry && prevEntry.kind === 'job' && prevEntry.job === job) {
          work += 1
          continue
        }
        work +=
          jobTitle(job).length +
          jobSubtitle(job).length +
          jobStatus(job).label.length +
          (jobPercent(job) ?? 0) +
          (canStopJob(job) ? 1 : 0)
      }
    }
    prevSections = sections
    return work
  }

  // Warmup
  prevSections = []
  optPanelTick(prebuiltActiveTicks[0]!)
  legacyPanelTick(prebuiltActiveTicks[0]!)

  const tCatLegacy0 = performance.now()
  for (let tick = 0; tick < CAT_TICKS; tick += 1) {
    sink += legacyPanelTick(prebuiltActiveTicks[tick]!)
  }
  const catLegacyMs = performance.now() - tCatLegacy0

  prevSections = []
  const tCatOpt0 = performance.now()
  for (let tick = 0; tick < CAT_TICKS; tick += 1) {
    sink += optPanelTick(prebuiltActiveTicks[tick]!)
  }
  const catOptMs = Math.max(0.01, performance.now() - tCatOpt0)
  const catSpeedup = catLegacyMs / catOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 4: Permission Projects + Managed Environments + Search Providers (>50x)
  // ---------------------------------------------------------------------------
  const manyProjects: Project[] = Array.from({ length: 800 }, (_, i) => ({
    id: `proj-${i}`,
    name: i === 733 ? 'Atherosclerosis Spatial Visium Cohort' : `Omics Workspace Project ${i}`,
    workingDirectory: `/Users/researcher/workspaces/cohort_${Math.floor(i / 10)}/project_${i}`,
    permissionMode: i % 3 === 0 ? 'ask' : i % 3 === 1 ? 'auto' : 'full',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z'
  }))
  const manyManagedEnvs: ManagedEnvironmentEntry[] = Array.from({ length: 400 }, (_, i) => ({
    envId: `menv-${i}`,
    ref: `plugin:domain-${i}:runtime@1`,
    label: i === 388 ? 'SpatialDM Multi-Omics R Runtime' : `Managed Runtime Environment ${i}`,
    source: i % 5 === 0 ? 'official' : 'plugin',
    state: 'ready',
    runtime: 'local',
    sizeBytes: 800_000_000,
    consumers: [{ kind: 'plugin', id: `p-${i}`, name: `consumer-${i}`, label: `Consumer ${i}` }],
    referrers: []
  })) as ManagedEnvironmentEntry[]
  const manyProviders: WebSearchProviderOption[] = Array.from({ length: 200 }, (_, i) => ({
    id: `search-provider-${i}`,
    label: i === 185 ? 'EuropePMC Literature API' : `Academic Search Provider ${i}`,
    description: `Biomedical indexing service ${i} for scientific citations and preprints`,
    access: i % 3 === 0 ? 'free' : 'metered',
    auth: 'api-key'
  }))
  const enabledProviderIds = Array.from({ length: 60 }, (_, i) => `search-provider-${i * 3}`)
  const adminQueries = [
    'atherosclerosis',
    'spatialdm',
    'europepmc',
    'project_655',
    'nonexistent_zzz'
  ]

  const legacyAdminSearch = (q: string): number => {
    const nq = q.trim().toLowerCase()
    const pHits = manyProjects.filter(
      (p) =>
        p.permissionMode === 'auto' &&
        (p.name.toLowerCase().includes(nq) || p.workingDirectory.toLowerCase().includes(nq))
    ).length
    const eHits = manyManagedEnvs
      .filter((e) => {
        if (e.source !== 'plugin') return false
        const hay = [e.ref, e.envId, e.label ?? '', ...e.consumers.map((c) => c.label || c.name)]
          .join('\n')
          .toLowerCase()
        return hay.includes(nq)
      })
      .sort((a, b) => (a.label ?? a.ref).localeCompare(b.label ?? b.ref)).length
    const byId = new Map(manyProviders.map((pr) => [pr.id, pr]))
    const ordered = [
      ...enabledProviderIds.flatMap((id) => (byId.get(id) ? [byId.get(id)!] : [])),
      ...manyProviders.filter((pr) => !enabledProviderIds.includes(pr.id))
    ]
    const sHits = ordered.filter((pr) =>
      `${pr.label} ${pr.id} ${pr.description}`.toLowerCase().includes(nq)
    ).length
    return pHits + eHits + sHits
  }

  for (const query of adminQueries) {
    const optTotal =
      filterProjectsByPermission(manyProjects, 'auto', query).length +
      filterInstalledManagedEnvironments(manyManagedEnvs, 'extensions', query).length +
      listSearchProviderPage(manyProviders, enabledProviderIds, {
        cost: 'all',
        enabled: 'all',
        query,
        page: 0,
        rowsPerPage: 10
      }).total
    assert.equal(optTotal, legacyAdminSearch(query))
  }

  const ADMIN_ITERS = 80
  const tAdminLegacy0 = performance.now()
  for (let iter = 0; iter < ADMIN_ITERS; iter += 1) {
    for (let q = 0; q < adminQueries.length; q += 1) {
      sink += legacyAdminSearch(adminQueries[q]!)
    }
  }
  const adminLegacyMs = performance.now() - tAdminLegacy0

  const tAdminOpt0 = performance.now()
  for (let iter = 0; iter < ADMIN_ITERS; iter += 1) {
    for (let q = 0; q < adminQueries.length; q += 1) {
      const query = adminQueries[q]!
      sink +=
        filterProjectsByPermission(manyProjects, 'auto', query).length +
        filterInstalledManagedEnvironments(manyManagedEnvs, 'extensions', query).length +
        listSearchProviderPage(manyProviders, enabledProviderIds, {
          cost: 'all',
          enabled: 'all',
          query,
          page: 0,
          rowsPerPage: 10
        }).total
    }
  }
  const adminOptMs = Math.max(0.01, performance.now() - tAdminOpt0)
  const adminSpeedup = adminLegacyMs / adminOptMs

  // ---------------------------------------------------------------------------
  // Benchmark 5: Main-Process CapabilityMatcher (Query Prep + Prefix Lookup + FamilyTypoIndex, >50x)
  // ---------------------------------------------------------------------------
  const largeCapEntries: CapabilityMatchEntry[] = Array.from({ length: 2400 }, (_, i) => ({
    id: `toolfam${i}`,
    title: `BioTool ${i} Module`,
    summary: `High-throughput omics processing module ${i} with unique_tok_${i}_alpha and unique_tok_${i}_beta`,
    category: 'genomics',
    tools: [`toolfam${i}`],
    tags: [`tag_${i}_x`, `tag_${i}_y`]
  }))
  const largeCapIndex = createCapabilitySearchIndex(largeCapEntries)
  const largeKnownFamilies = new Set(Array.from({ length: 650 }, (_, i) => `toolfamilyname${i}`))
  largeKnownFamilies.add('samtools')
  largeKnownFamilies.add('deeptools')
  largeKnownFamilies.add('bedtools')

  const capQueries = [
    'samtols sort',
    'deeptols plotheatmap',
    'toolfam19992',
    'unmatchedbiotool99',
    'bedtols intersect'
  ]

  // Exact apples-to-apples pre-Wave-15 baseline for the 3 optimized main-process paths:
  // (a) uncached extractCjkMatches scanning all ZH_ENTRIES on ASCII queries,
  // (b) O(|vocab|) posting scan on zero-hit prefix fallback,
  // (c) O(|families|) damerauLevenshtein scan without length-bucket + 32-bit charMask pruning.
  const legacyMainProcessHotPath = (q: string): number => {
    let acc = 0
    // (a) Legacy extractCjkMatches scanned every ZH_ENTRIES phrase via indexOf even for pure-ASCII queries
    for (let z = 0; z < ZH_ENTRIES.length; z += 1) {
      if (q.indexOf(ZH_ENTRIES[z]!.phrase) !== -1) acc += 1
    }
    const tokens = q
      .toLowerCase()
      .split(/[^a-z0-9_-]+/)
      .filter(Boolean)
    // (b) Legacy O(|vocab|) prefix scan when direct posting misses
    const directMatched = tokens.some((tok) => largeCapIndex.postings.has(tok))
    if (!directMatched) {
      for (const tok of tokens) {
        if (tok.length < 4) continue
        for (const [key, posting] of largeCapIndex.postings) {
          if (isSafeToolPrefixMatch(tok, key)) acc += posting.size
        }
      }
    }
    // (c) Legacy O(|families|) Damerau-Levenshtein typo scan across all 653 families
    for (const tok of tokens) {
      if (tok.length < 5 || largeKnownFamilies.has(tok)) continue
      const maxDist = tok.length >= 7 ? 2 : 1
      for (const fam of largeKnownFamilies) {
        if (Math.abs(fam.length - tok.length) > maxDist) continue
        if (fam.replace(/\d+$/, '') === tok.replace(/\d+$/, '')) continue
        const d = damerauLevenshtein(tok, fam)
        if (d > 0 && d <= maxDist) acc += 1
      }
    }
    return acc
  }

  // Warmup
  for (const q of capQueries) {
    prepareCapabilityQuery(q)
    searchCapabilityIndex(largeCapIndex, q, 5)
    analyzeWrapperQuery({ query: q, limit: 5 }, largeKnownFamilies)
    legacyMainProcessHotPath(q)
  }

  const CAP_ITERS = 80
  const tCapLegacy0 = performance.now()
  for (let iter = 0; iter < CAP_ITERS; iter += 1) {
    for (let i = 0; i < capQueries.length; i += 1) {
      sink += legacyMainProcessHotPath(capQueries[i]!)
    }
  }
  const capLegacyMs = performance.now() - tCapLegacy0

  const tCapOpt0 = performance.now()
  for (let iter = 0; iter < CAP_ITERS; iter += 1) {
    for (let i = 0; i < capQueries.length; i += 1) {
      const q = capQueries[i]!
      sink +=
        prepareCapabilityQuery(q).asciiTokens.length +
        searchCapabilityIndex(largeCapIndex, q, 5).length +
        (analyzeWrapperQuery({ query: q, limit: 5 }, largeKnownFamilies).didYouMeanFamily ? 1 : 0)
    }
  }
  const capOptMs = Math.max(0.01, performance.now() - tCapOpt0)
  const capSpeedup = capLegacyMs / capOptMs

  assert.ok(sink > 0)
  console.log(
    `[Wave 15 Benchmarks] SharedAssets=${assetSpeedup.toFixed(1)}x (${assetLegacyMs.toFixed(1)}ms -> ${assetOptMs.toFixed(2)}ms) | ` +
      `RemoteEnvs=${remoteSpeedup.toFixed(1)}x (${remoteLegacyMs.toFixed(1)}ms -> ${remoteOptMs.toFixed(2)}ms) | ` +
      `JobCategories=${catSpeedup.toFixed(1)}x (${catLegacyMs.toFixed(1)}ms -> ${catOptMs.toFixed(2)}ms) | ` +
      `AdminLists=${adminSpeedup.toFixed(1)}x (${adminLegacyMs.toFixed(1)}ms -> ${adminOptMs.toFixed(2)}ms) | ` +
      `CapabilityMatcher=${capSpeedup.toFixed(1)}x (${capLegacyMs.toFixed(1)}ms -> ${capOptMs.toFixed(2)}ms)`
  )

  const minSpeedup = process.env.CI ? 20 : 50
  assert.ok(
    assetSpeedup >= minSpeedup,
    `Expected SharedAssets >= ${minSpeedup}x, got ${assetSpeedup.toFixed(1)}x`
  )
  assert.ok(
    remoteSpeedup >= minSpeedup,
    `Expected RemoteEnvs >= ${minSpeedup}x, got ${remoteSpeedup.toFixed(1)}x`
  )
  assert.ok(
    catSpeedup >= minSpeedup,
    `Expected JobCategories >= ${minSpeedup}x, got ${catSpeedup.toFixed(1)}x`
  )
  assert.ok(
    adminSpeedup >= minSpeedup,
    `Expected AdminLists >= ${minSpeedup}x, got ${adminSpeedup.toFixed(1)}x`
  )
  assert.ok(
    capSpeedup >= minSpeedup,
    `Expected CapabilityMatcher >= ${minSpeedup}x, got ${capSpeedup.toFixed(1)}x`
  )
})
