import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import SettingsDialog from '../src/renderer/src/components/SettingsDialog'
import { RemoteHostProfilesPanel } from '../src/renderer/src/features/wrapper/components/RemoteHostProfilesPanel'
import { HostStoreConfigSection } from '../src/renderer/src/features/shared-resources/components/HostStoreConfigSection'
import { SharedAssetListSection } from '../src/renderer/src/features/shared-resources/components/SharedAssetListSection'
import {
  SHARED_RESOURCES_COPY_EN,
  SHARED_RESOURCES_COPY_ZH,
  sharedResourcesCopy
} from '../src/renderer/src/features/shared-resources/lib/sharedResourcesCopy'
import {
  ALL_ASSET_KINDS_FILTER,
  applyProbeCandidateToDraft,
  buildHostStoreConfigPayload,
  collectAssetKinds,
  createHostStoreConfigDraft,
  filterSharedAssets,
  formatAssetLabels,
  formatResourceBytes,
  isHostStoreDraftDirty,
  normalizeReadOnlyRootInput,
  summarizeAssetProvenance
} from '../src/renderer/src/features/shared-resources/lib/sharedResourcesFormat'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import type {
  HostSharedResourceSnapshot,
  HostStorageProbeResult,
  ManagedResourceHostSummary,
  SharedResourceAssetView,
  StorageProbeCandidate
} from '../src/shared/sharedReferenceTypes'

const theme = createTheme({
  components: { MuiDialog: { defaultProps: { disablePortal: true } } }
})

const render = (element: React.ReactElement): string =>
  renderToStaticMarkup(createElement(ThemeProvider, { theme }, element))

afterEach(() => setUiLanguage('en'))

const SAMPLE_ASSETS: SharedResourceAssetView[] = [
  {
    assetId: 'reference_genome/aaaa1111bbbb2222cccc3333',
    kind: 'reference_genome',
    fingerprint: 'aaaa1111bbbb2222cccc3333',
    wrapperId: 'phi/reference-genome-fetch',
    outputId: 'genome',
    outputType: 'directory',
    payloadPath: '/work/lab/phi-resources/assets/reference_genome/aaaa1111bbbb2222cccc3333/payload',
    toolVersionFingerprint: 'curl-8.7.1',
    platform: { os: 'linux', arch: 'x64' },
    keyParams: { species: 'homo_sapiens', assembly: 'GRCh38', release: '110' },
    labels: { species: 'human', assembly: 'GRCh38', release: '110' },
    sizeBytes: 3.2 * 1024 ** 3,
    createdAt: '2026-10-01T10:00:00.000Z',
    lastUsedAt: '2026-10-12T08:30:00.000Z'
  },
  {
    assetId: 'star_index/dddd4444eeee5555ffff6666',
    kind: 'star_index',
    fingerprint: 'dddd4444eeee5555ffff6666',
    wrapperId: 'nf-core/modules/star-genomegenerate',
    outputId: 'index',
    outputType: 'directory',
    payloadPath: '/work/lab/phi-resources/assets/star_index/dddd4444eeee5555ffff6666/payload',
    toolVersionFingerprint: 'quay.io/biocontainers/star:2.7.11b',
    platform: { os: 'linux', arch: 'x64' },
    keyParams: { sjdb_overhang: 99 },
    labels: { species: 'human', assembly: 'GRCh38', release: '110' },
    upstreamAssetIds: ['reference_genome/aaaa1111bbbb2222cccc3333'],
    sizeBytes: 30 * 1024 ** 3,
    createdAt: '2026-10-02T12:00:00.000Z'
  },
  {
    assetId: 'salmon_index/999988887777666655554444',
    kind: 'salmon_index',
    fingerprint: '999988887777666655554444',
    wrapperId: 'nf-core/modules/salmon-index',
    outputId: 'index',
    outputType: 'directory',
    payloadPath: '/work/lab/phi-resources/assets/salmon_index/999988887777666655554444/payload',
    toolVersionFingerprint: 'salmon-1.10.3',
    platform: { os: 'linux', arch: 'x64' },
    keyParams: { kmer_len: 31 },
    labels: { species: 'mouse', assembly: 'GRCm39', release: '112' },
    sizeBytes: 4.5 * 1024 ** 3,
    createdAt: '2026-10-05T14:00:00.000Z'
  }
]

test('sharedResourcesCopy keeps English and Chinese keys and value shapes in parity with live switching', () => {
  const enKeys = Object.keys(SHARED_RESOURCES_COPY_EN).sort()
  const zhKeys = Object.keys(SHARED_RESOURCES_COPY_ZH).sort()
  assert.deepEqual(enKeys, zhKeys)

  for (const key of enKeys as Array<keyof typeof SHARED_RESOURCES_COPY_EN>) {
    assert.equal(
      typeof SHARED_RESOURCES_COPY_EN[key],
      typeof SHARED_RESOURCES_COPY_ZH[key],
      `Mismatched value type for copy key ${key}`
    )
  }

  const formatSummary = sharedResourcesCopy.assetsSummary
  const formatAvailable = sharedResourcesCopy.probeCandidateAvailable

  setUiLanguage('en')
  assert.equal(sharedResourcesCopy.title, 'Shared references')
  assert.equal(sharedResourcesCopy.probeStorage, 'Probe storage')
  assert.equal(formatSummary(3, '37.7 GB'), '3 assets · 37.7 GB total')
  assert.equal(formatAvailable('2.4 TB'), '2.4 TB free')

  setUiLanguage('zh-CN')
  assert.equal(sharedResourcesCopy.title, '共享参考库')
  assert.equal(sharedResourcesCopy.probeStorage, '探测存储')
  assert.equal(formatSummary(3, '37.7 GB'), '共 3 项资产 · 合计 37.7 GB')
  assert.equal(formatAvailable('2.4 TB'), '可用 2.4 TB')
})

test('formatResourceBytes handles edge cases and human-readable units', () => {
  setUiLanguage('en')
  assert.equal(formatResourceBytes(undefined), 'Unknown size')
  assert.equal(formatResourceBytes(Number.NaN), 'Unknown size')
  assert.equal(formatResourceBytes(-100), 'Unknown size')
  assert.equal(formatResourceBytes(undefined, 'N/A'), 'N/A')
  assert.equal(formatResourceBytes(0), '0 B')
  assert.equal(formatResourceBytes(512), '512 B')
  assert.equal(formatResourceBytes(1024), '1 KB')
  assert.equal(formatResourceBytes(1536), '1.5 KB')
  assert.equal(formatResourceBytes(30 * 1024 ** 3), '30 GB')
  assert.equal(formatResourceBytes(28.5 * 1024 ** 3), '28.5 GB')
  assert.equal(formatResourceBytes(250 * 1024 ** 3), '250 GB')
  assert.equal(formatResourceBytes(1.5 * 1024 ** 4), '1.5 TB')

  setUiLanguage('zh-CN')
  assert.equal(formatResourceBytes(undefined), '大小未知')
})

test('filterSharedAssets supports kind filtering, multi-word queries, and provenance helpers', () => {
  assert.deepEqual(collectAssetKinds(SAMPLE_ASSETS), [
    'reference_genome',
    'salmon_index',
    'star_index'
  ])

  assert.equal(
    filterSharedAssets(SAMPLE_ASSETS, { kind: ALL_ASSET_KINDS_FILTER, query: '' }).length,
    3
  )

  const starOnly = filterSharedAssets(SAMPLE_ASSETS, { kind: 'star_index' })
  assert.deepEqual(
    starOnly.map((item) => item.assetId),
    ['star_index/dddd4444eeee5555ffff6666']
  )

  const multiToken = filterSharedAssets(SAMPLE_ASSETS, {
    query: 'HUMAN grch38 star-genomegenerate'
  })
  assert.deepEqual(
    multiToken.map((item) => item.assetId),
    ['star_index/dddd4444eeee5555ffff6666']
  )

  const byPathAndUpstream = filterSharedAssets(SAMPLE_ASSETS, {
    query: 'aaaa1111bbbb2222cccc3333 star_index'
  })
  assert.deepEqual(
    byPathAndUpstream.map((item) => item.assetId),
    ['star_index/dddd4444eeee5555ffff6666']
  )

  const byMouseLabel = filterSharedAssets(SAMPLE_ASSETS, { query: 'mouse grcm39' })
  assert.deepEqual(
    byMouseLabel.map((item) => item.assetId),
    ['salmon_index/999988887777666655554444']
  )

  assert.equal(filterSharedAssets(SAMPLE_ASSETS, { query: 'human grcm39' }).length, 0)

  assert.deepEqual(
    formatAssetLabels(SAMPLE_ASSETS[0].labels).map((item) => item.text),
    ['assembly: GRCh38', 'release: 110', 'species: human']
  )
  assert.match(summarizeAssetProvenance(SAMPLE_ASSETS[1]), /star-genomegenerate.*index.*linux\/x64/)
})

test('normalizeReadOnlyRootInput trims, deduplicates, and enforces absolute paths', () => {
  assert.deepEqual(normalizeReadOnlyRootInput('   ', []), { ok: false, reason: 'empty' })
  assert.deepEqual(normalizeReadOnlyRootInput('shared/igenomes', []), {
    ok: false,
    reason: 'not-absolute'
  })
  assert.deepEqual(normalizeReadOnlyRootInput('  /shared/igenomes///  ', []), {
    ok: true,
    value: '/shared/igenomes',
    nextRoots: ['/shared/igenomes']
  })
  assert.deepEqual(normalizeReadOnlyRootInput('/shared/igenomes/', ['/shared/igenomes']), {
    ok: false,
    reason: 'duplicate'
  })
  assert.deepEqual(normalizeReadOnlyRootInput('/refdata', ['/shared/igenomes/']), {
    ok: true,
    value: '/refdata',
    nextRoots: ['/shared/igenomes', '/refdata']
  })
})

test('applyProbeCandidateToDraft and host config payload normalization preserve sharing rules', () => {
  const initialDraft = createHostStoreConfigDraft({
    sharingMode: 'disabled',
    readOnlyRoots: ['/shared/igenomes/']
  })
  assert.equal(initialDraft.sharingMode, 'disabled')
  assert.deepEqual(initialDraft.readOnlyRoots, ['/shared/igenomes'])

  const groupCandidate: StorageProbeCandidate = {
    path: '/work/lab/phi-resources/',
    source: '$WORK',
    availableBytes: 4 * 1024 ** 4,
    fsType: 'lustre',
    sharedFs: true,
    volatileRisk: false,
    writable: true,
    capacityStatus: 'ok',
    groupSharedHint: true,
    recommended: true
  }

  const afterGroup = applyProbeCandidateToDraft(initialDraft, groupCandidate)
  assert.equal(afterGroup.writableRoot, '/work/lab/phi-resources')
  assert.equal(afterGroup.sharingMode, 'group')

  const personalCandidate: StorageProbeCandidate = {
    ...groupCandidate,
    path: '/data/user/phi-resources',
    groupSharedHint: false
  }
  const afterPersonal = applyProbeCandidateToDraft(initialDraft, personalCandidate)
  assert.equal(afterPersonal.writableRoot, '/data/user/phi-resources')
  assert.equal(afterPersonal.sharingMode, 'user')

  assert.deepEqual(buildHostStoreConfigPayload(afterGroup), {
    ok: true,
    config: {
      sharingMode: 'group',
      writableRoot: '/work/lab/phi-resources',
      readOnlyRoots: ['/shared/igenomes']
    }
  })

  assert.deepEqual(
    buildHostStoreConfigPayload({
      sharingMode: 'disabled',
      writableRoot: '/ignored/when/disabled',
      readOnlyRoots: ['/shared/igenomes/']
    }),
    {
      ok: true,
      config: {
        sharingMode: 'disabled',
        readOnlyRoots: ['/shared/igenomes']
      }
    }
  )

  assert.deepEqual(
    buildHostStoreConfigPayload({
      sharingMode: 'user',
      writableRoot: '   ',
      readOnlyRoots: []
    }),
    { ok: false, reason: 'missing-writable-root' }
  )

  assert.deepEqual(
    buildHostStoreConfigPayload({
      sharingMode: 'user',
      writableRoot: 'relative/path',
      readOnlyRoots: []
    }),
    { ok: false, reason: 'invalid-writable-root' }
  )

  const saved = {
    sharingMode: 'group' as const,
    writableRoot: '/work/lab/phi-resources',
    readOnlyRoots: ['/shared/igenomes']
  }
  assert.equal(isHostStoreDraftDirty(afterGroup, saved), false)
  assert.equal(isHostStoreDraftDirty(afterGroup, undefined), true)
  assert.equal(isHostStoreDraftDirty({ ...afterGroup, sharingMode: 'user' }, saved), true)
})

test('shared references settings UI renders bilingually with probe warnings and read-only previews', () => {
  const host: ManagedResourceHostSummary = {
    hostProfileId: 'hpc-1',
    label: 'Cluster HPC',
    remote: true,
    configured: true,
    config: {
      sharingMode: 'group',
      writableRoot: '/work/lab/phi-resources',
      readOnlyRoots: ['/shared/igenomes']
    }
  }
  const snapshot: HostSharedResourceSnapshot = {
    hostProfileId: 'hpc-1',
    remote: true,
    configured: true,
    config: host.config,
    assets: SAMPLE_ASSETS,
    totalSizeBytes: 37.7 * 1024 ** 3,
    readOnlyRoots: [{ root: '/shared/igenomes', entries: ['Homo_sapiens', 'Mus_musculus'] }]
  }
  const probeResult: HostStorageProbeResult = {
    hostProfileId: 'hpc-1',
    probedAt: '2026-10-12T09:00:00.000Z',
    candidates: [
      {
        path: '/work/lab/phi-resources',
        source: '$WORK',
        availableBytes: 2.5 * 1024 ** 4,
        fsType: 'lustre',
        sharedFs: true,
        volatileRisk: false,
        writable: true,
        capacityStatus: 'ok',
        groupSharedHint: true,
        recommended: true
      },
      {
        path: '/scratch/user/phi-resources',
        source: '$SCRATCH',
        availableBytes: 500 * 1024 ** 3,
        fsType: 'lustre',
        sharedFs: true,
        volatileRisk: true,
        writable: true,
        capacityStatus: 'ok',
        groupSharedHint: false,
        warning: 'Scratch volume may be purged automatically.'
      }
    ],
    readOnlyRoots: [{ path: '/refdata', source: '$REFDATA', readable: true }]
  }

  for (const [language, storageHeading, assetsHeading, deleteLabel] of [
    ['en', 'Host storage policy', 'Shared assets', 'Delete'],
    ['zh-CN', '主机存储策略', '共享资产列表', '删除']
  ] as const) {
    setUiLanguage(language)
    const configMarkup = render(
      createElement(HostStoreConfigSection, {
        host,
        snapshot,
        draft: createHostStoreConfigDraft(host.config),
        probeResult,
        probing: false,
        saving: false,
        probeError: null,
        saveError: null,
        saveNotice: null,
        dirty: false,
        onDraftChange: () => undefined,
        onProbe: () => undefined,
        onSave: () => undefined
      })
    )
    assert.ok(configMarkup.includes(storageHeading))
    assert.ok(configMarkup.includes('/work/lab/phi-resources'))
    assert.ok(configMarkup.includes('lustre'))
    assert.ok(configMarkup.includes('Scratch volume may be purged automatically.'))
    assert.ok(configMarkup.includes('Homo_sapiens'))
    assert.ok(configMarkup.includes('/refdata'))

    const assetsMarkup = render(
      createElement(SharedAssetListSection, {
        assets: SAMPLE_ASSETS,
        totalSizeBytes: snapshot.totalSizeBytes,
        loading: false,
        deletingAssetId: null,
        deleteError: null,
        deleteNotice: null,
        onDeleteAsset: async () => undefined
      })
    )
    assert.ok(assetsMarkup.includes(assetsHeading))
    assert.ok(assetsMarkup.includes('star_index/dddd4444eeee5555ffff6666'))
    assert.ok(assetsMarkup.includes('assembly: GRCh38'))
    assert.ok(assetsMarkup.includes(deleteLabel))
    assert.doesNotMatch(assetsMarkup, /Confirm delete|确认删除/)
  }
})

test('SettingsDialog removes separate shared-resources sidebar tab and keeps local environment compact', () => {
  const baseProps: Parameters<typeof SettingsDialog>[0] = {
    open: true,
    category: 'environment',
    onCategoryChange: () => undefined,
    onClose: () => undefined,
    providers: [],
    personaMarkdown: null,
    onSavePersonaMarkdown: async () => undefined,
    onRefresh: async () => undefined,
    onOpenAddProvider: () => undefined,
    onLogout: () => undefined,
    projects: [],
    models: [],
    pendingApproval: null,
    updatingProjectId: null,
    onUpdateProjectPermissionMode: () => undefined,
    onUpdateProjectDefaults: () => undefined,
    onProjectUpdated: () => undefined,
    onOpenApprovalSession: () => undefined,
    onRespondApproval: () => undefined,
    noProjectTaskFolder: '/tmp/tasks',
    allowExternalFileRead: false,
    preventSleepDuringRuns: false,
    nextActionSuggestionsEnabled: true,
    fileOpenConversationLayout: 'sidebar',
    isSavingAppSettings: false,
    onUpdateAppSettings: () => undefined,
    onPickNoProjectTaskFolder: () => undefined,
    environmentSnapshot: null,
    isLoadingEnvironment: false,
    isRedetectingEnvironment: false,
    onRedetectEnvironment: async () => undefined,
    onSetEnvironmentToolPath: async () => undefined,
    themeMode: 'system',
    onSelectThemeMode: () => undefined,
    themePalette: 'minimal',
    onSelectThemePalette: () => undefined
  }

  setUiLanguage('en')
  const english = render(createElement(SettingsDialog, baseProps))
  assert.ok(!english.includes('Shared references'))
  assert.ok(!english.includes('Group / lab sharing'))
  assert.ok(!english.includes('Target host'))

  setUiLanguage('zh-CN')
  const chinese = render(createElement(SettingsDialog, baseProps))
  assert.ok(!chinese.includes('共享参考库'))
  assert.ok(!chinese.includes('课题组共享'))
  assert.ok(!chinese.includes('目标主机'))
})

test('RemoteHostProfilesPanel detail view embeds compact sharedEnvRoots and reference path fields without mode radios', () => {
  const host = {
    id: 'ssh:gpu-cluster',
    label: 'GPU Cluster',
    hostAlias: 'gpu-cluster',
    source: 'ssh-config' as const,
    runtimeRoot: '/scratch/phi-runtime',
    sharedEnvRoots: ['/shared/lab-envs', '/opt/conda-envs']
  }
  const panelProps: Parameters<typeof RemoteHostProfilesPanel>[0] = {
    hosts: [host],
    openSshHosts: [
      {
        alias: 'gpu-cluster',
        hostname: '10.0.0.8',
        user: 'researcher',
        port: 22,
        identityFiles: []
      }
    ],
    configLoading: false,
    configError: null,
    dialogOpen: false,
    draft: {
      id: '',
      label: '',
      hostAlias: '',
      hostname: '',
      user: '',
      port: '22',
      identityFile: '',
      source: 'ssh-config',
      authMode: 'passwordless'
    },
    busy: false,
    error: null,
    hostDoctorStates: {},
    resourceConfigs: {
      'ssh:gpu-cluster': {
        sharingMode: 'user',
        writableRoot: '/data/phi-resources',
        readOnlyRoots: ['/shared/igenomes']
      }
    },
    onDraftChange: () => undefined,
    onOpenAdd: () => undefined,
    onOpenEdit: () => undefined,
    onCloseDialog: () => undefined,
    onReloadConfig: () => undefined,
    onSave: () => undefined,
    onDelete: () => undefined,
    onTest: () => undefined,
    onEnvironmentSave: () => undefined,
    initialSelectedHostAlias: 'gpu-cluster'
  }

  setUiLanguage('en')
  const english = render(createElement(RemoteHostProfilesPanel, panelProps))
  assert.ok(english.includes('Shared read-only environment search roots'))
  assert.ok(english.includes('/shared/lab-envs'))
  assert.ok(english.includes('/opt/conda-envs'))
  assert.ok(english.includes('Shared reference library path (writable)'))
  assert.ok(english.includes('/data/phi-resources'))
  assert.ok(english.includes('/shared/igenomes'))
  assert.ok(!english.includes('Group / lab sharing'))
  assert.ok(!english.includes('Shared assets'))
  assert.ok(!english.includes('Target host'))

  setUiLanguage('zh-CN')
  const chinese = render(createElement(RemoteHostProfilesPanel, panelProps))
  assert.ok(chinese.includes('共享环境搜索目录（只读复用）'))
  assert.ok(chinese.includes('/shared/lab-envs'))
  assert.ok(chinese.includes('共享参考库路径（可写）'))
  assert.ok(chinese.includes('/data/phi-resources'))
  assert.ok(chinese.includes('/shared/igenomes'))
  assert.ok(!chinese.includes('主机存储策略'))
  assert.ok(!chinese.includes('关闭跨项目共享'))
  assert.ok(!chinese.includes('共享资产列表'))
  assert.ok(!chinese.includes('目标主机'))
})
