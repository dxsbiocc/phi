import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { setEnabled } from '../src/main/agent/enablement'
import {
  createDetachedHostRunResolver,
  type DetachedHostRun
} from '../src/main/agent/host-requests/detached-host-run'
import { createAppCapabilityWiring } from '../src/main/agent/packages/app-capability-wiring'
import {
  createCapabilitySearchIndex,
  searchCapabilityIndex,
  type CapabilityMatchEntry
} from '../src/main/agent/packages/capability-matcher'
import {
  createCapabilityService,
  type CapabilityServiceDependencies
} from '../src/main/agent/packages/capability-service'
import { resolveCanonicalWrapperId } from '../src/main/agent/packages/capability-tools'
import type {
  LocalRegistry,
  RegistryPackageEntry
} from '../src/main/agent/packages/installer-types'
import { listLocalInstalledCapabilities } from '../src/main/agent/packages/local-installed-capabilities'
import { resetWrapperCompositionCatalogCache } from '../src/main/agent/wrappers/composition/discovery'
import { remoteProjectAnchorPath } from '../src/main/agent/remote-project-anchor'
import { trustRemoteProjectAgent } from '../src/main/agent/agents/remote-agent-trust-store'
import { officialWebsiteRegistryDirectory } from '../src/main/agent/packages/official-website-cache'

const context = { originSessionId: 'session-u', agentRunId: 'run-u', toolCallId: 'call-u' }
const session = { runtimeSessionId: 'session-u' }
const silentLogger = { info: (): void => undefined, warn: (): void => undefined }

function makeRegistryEntry(
  type: RegistryPackageEntry['type'],
  id: string,
  overrides: Partial<RegistryPackageEntry> = {}
): RegistryPackageEntry {
  return {
    type,
    id,
    version: '1.0.0',
    title: `${id} title`,
    summary: `Summary for ${id}`,
    archive: `${id}-1.0.0.tar.gz`,
    sha256: '0'.repeat(64),
    size: 128,
    dependsOn: [],
    ...overrides
  }
}

function makeRegistry(
  dir: string,
  packages: RegistryPackageEntry[] = [],
  overrides: Partial<LocalRegistry> = {}
): LocalRegistry {
  return {
    id: 'phi-official',
    dir,
    trust: 'official',
    label: 'Phi Packages',
    schemaVersion: 1,
    generatedAt: '2026-12-08T00:00:00.000Z',
    packages,
    ...overrides
  }
}

function writeSkill(rootDir: string, name: string, description: string): void {
  const dir = join(rootDir, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
    'utf8'
  )
}

function writeCustomWrapper(agentDir: string, slug: string, name: string, summary: string): void {
  const wrapperDir = join(agentDir, 'wrappers', 'custom', 'modules', 'local', slug, 'wrapper')
  mkdirSync(wrapperDir, { recursive: true })
  writeFileSync(
    join(wrapperDir, 'wrapper.yaml'),
    [
      `id: local/modules/${slug}`,
      `name: ${name}`,
      `summary: ${summary}`,
      'params: {}',
      'outputs:',
      '  report:',
      '    type: file',
      '    path: report.tsv',
      '    primary: true'
    ].join('\n') + '\n',
    'utf8'
  )
}

test('BM25 index indexes CJK 2-grams and compound ASCII sub-tokens and hits inverted postings without full scan', () => {
  const unrelated: CapabilityMatchEntry = {
    id: 'unrelated-sentinel',
    title: 'Completely Unrelated Entry',
    summary: 'Astronomy telescope calibration utility'
  }
  const entries: CapabilityMatchEntry[] = [
    {
      id: 'nf-core/modules/fastqc',
      title: 'FastQC',
      summary: 'Quality control for FASTQ sequencing reads'
    },
    {
      id: 'local/modules/sra-fastq-fetch',
      title: 'SRA FASTQ Fetch',
      summary: 'Download SRA and ENA FASTQ sequencing reads'
    },
    {
      id: 'cn-deg-helper',
      title: '转录组 差异表达分析',
      summary: '自动执行差异表达分析与质谱峰提取'
    },
    {
      id: 'blast-suite',
      title: 'NCBI BLAST',
      summary: 'Sequence homology search',
      tools: ['blastn', 'update_blastdb.pl']
    },
    unrelated
  ]

  const index = createCapabilitySearchIndex(entries)

  // Verify compound ASCII full + sub-tokens and CJK full + 2-grams are in postings.
  assert.ok(index.postings.has('nf-core/modules/fastqc'))
  assert.ok(index.postings.has('nf-core'))
  assert.ok(index.postings.has('fastqc'))
  assert.ok(index.postings.has('sra-fastq-fetch'))
  assert.ok(index.postings.has('sra'))
  assert.ok(index.postings.has('fastq'))
  assert.ok(index.postings.has('fetch'))
  assert.ok(index.postings.has('差异表达分析'))
  assert.ok(index.postings.has('差异'))
  assert.ok(index.postings.has('异表'))
  assert.ok(index.postings.has('表达'))
  assert.ok(index.postings.has('达分'))
  assert.ok(index.postings.has('分析'))
  assert.ok(index.postings.has('质谱'))
  assert.ok(index.postings.has('提取'))

  // Instrument unrelated sentinel after indexing; an O(K) postings hit must never scan it.
  let unrelatedReads = 0
  Object.defineProperty(unrelated, 'summary', {
    get() {
      unrelatedReads += 1
      return 'Astronomy telescope calibration utility'
    }
  })

  assert.equal(searchCapabilityIndex(index, '差异表达', 5)[0]?.entry.id, 'cn-deg-helper')
  assert.equal(searchCapabilityIndex(index, '质谱峰提取', 5)[0]?.entry.id, 'cn-deg-helper')
  assert.equal(searchCapabilityIndex(index, 'fastqc', 5)[0]?.entry.id, 'nf-core/modules/fastqc')
  assert.equal(
    searchCapabilityIndex(index, 'nf-core/modules/fastqc', 5)[0]?.entry.id,
    'nf-core/modules/fastqc'
  )
  assert.equal(
    searchCapabilityIndex(index, 'sra-fastq-fetch', 5)[0]?.entry.id,
    'local/modules/sra-fastq-fetch'
  )
  assert.equal(
    searchCapabilityIndex(index, 'GSE123456', 5)[0]?.entry.id,
    'local/modules/sra-fastq-fetch'
  )
  assert.equal(searchCapabilityIndex(index, 'blastn', 5)[0]?.entry.id, 'blast-suite')
  assert.equal(searchCapabilityIndex(index, 'update_blastdb.pl', 5)[0]?.entry.id, 'blast-suite')

  assert.equal(
    unrelatedReads,
    0,
    'all queries must hit inverted postings in O(K) without falling back to full scan'
  )
})

test('capability_search discovers local user skill, project skill, >40 folded custom wrapper, and custom MCP connector', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-unified-local-'))
  const agentDir = join(root, 'agent')
  const cwd = join(root, 'project')
  const registryDir = join(root, 'registry')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  mkdirSync(registryDir, { recursive: true })

  try {
    // 1) User custom skill & project skill
    writeSkill(join(agentDir, 'skills'), 'lab-qc-notes', 'Custom user single-cell QC SOP')
    writeSkill(
      join(cwd, '.phi', 'skills'),
      'project-proteomics',
      'Project-specific phosphoproteomics normalization guide'
    )

    // 2) >40 custom wrappers (simulating L0 folded >40 wrapper scenario)
    for (let i = 1; i <= 45; i += 1) {
      const slug = `tool-${String(i).padStart(2, '0')}`
      const summary =
        i === 45
          ? 'Custom metabolomics chromatographic peak alignment wrapper'
          : `Generic local pipeline helper ${i}`
      writeCustomWrapper(agentDir, slug, `Local Tool ${i}`, summary)
    }
    resetWrapperCompositionCatalogCache()

    // 3) Custom MCP connectors (one enabled, one disabled)
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            'lab-lims': {
              type: 'http',
              url: 'https://lims.lab.internal/mcp',
              description: 'Internal LIMS sample inventory tracker',
              enabled: true
            },
            'paused-connector': {
              type: 'http',
              url: 'https://paused.lab.internal/mcp',
              description: 'Paused archive connector',
              enabled: false
            }
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const emptyOfficial = makeRegistry(registryDir, [])
    const service = createCapabilityService({
      agentDir,
      appVersion: '0.1.8',
      loadRegistries: async () => ({ registries: [emptyOfficial], errors: [] }),
      listLocalInstalledCapabilities: ({ type }) =>
        listLocalInstalledCapabilities({ agentDir, cwd, ...(type ? { type } : {}) }),
      confirm: async () => true
    })

    // User custom skill
    const userSkillRes = await service.search(
      { ...session, query: 'lab-qc-notes', type: 'skill' },
      context
    )
    assert.equal(userSkillRes.candidates.length, 1)
    assert.equal(userSkillRes.candidates[0]?.id, 'lab-qc-notes')
    assert.equal(userSkillRes.candidates[0]?.candidateId, 'local:skill:lab-qc-notes')
    assert.equal(userSkillRes.candidates[0]?.installed, true)
    assert.equal(userSkillRes.candidates[0]?.enabled, true)
    assert.equal(userSkillRes.candidates[0]?.nextAction, 'ready')
    assert.equal(userSkillRes.candidates[0]?.source, 'user')

    // Project skill
    const projectSkillRes = await service.search(
      { ...session, query: 'phosphoproteomics normalization', type: 'skill' },
      context
    )
    assert.equal(projectSkillRes.candidates[0]?.id, 'project-proteomics')
    assert.equal(projectSkillRes.candidates[0]?.installed, true)
    assert.equal(projectSkillRes.candidates[0]?.nextAction, 'ready')
    assert.equal(projectSkillRes.candidates[0]?.source, 'project')
    assert.equal(
      projectSkillRes.canFindExternal,
      false,
      'local ready skill must suppress canFindExternal'
    )

    // Missing query still allows external search when official catalog is healthy
    const missingRes = await service.search(
      { ...session, query: 'nonexistent-quantum-solver', type: 'skill' },
      context
    )
    assert.equal(missingRes.candidates.length, 0)
    assert.equal(missingRes.canFindExternal, true)

    // Folded wrapper #45
    const wrapperRes = await service.search(
      { ...session, query: 'chromatographic peak alignment', type: 'wrapper' },
      context
    )
    assert.equal(wrapperRes.candidates[0]?.id, 'local/modules/tool-45')
    assert.equal(wrapperRes.candidates[0]?.candidateId, 'local:wrapper:local/modules/tool-45')
    assert.equal(wrapperRes.candidates[0]?.installed, true)
    assert.equal(wrapperRes.candidates[0]?.enabled, true)
    assert.equal(wrapperRes.candidates[0]?.nextAction, 'ready')

    // Custom MCP connectors
    const mcpRes = await service.search(
      { ...session, query: 'LIMS sample inventory', type: 'mcp' },
      context
    )
    assert.equal(mcpRes.candidates[0]?.id, 'lab-lims')
    assert.equal(mcpRes.candidates[0]?.installed, true)
    assert.equal(mcpRes.candidates[0]?.enabled, true)
    assert.equal(mcpRes.candidates[0]?.nextAction, 'ready')

    const disabledMcpRes = await service.search(
      { ...session, query: 'paused-connector', type: 'mcp' },
      context
    )
    assert.equal(disabledMcpRes.candidates[0]?.id, 'paused-connector')
    assert.equal(disabledMcpRes.candidates[0]?.installed, true)
    assert.equal(disabledMcpRes.candidates[0]?.enabled, false)
    assert.equal(disabledMcpRes.candidates[0]?.nextAction, 'enable')
  } finally {
    resetWrapperCompositionCatalogCache()
    rmSync(root, { recursive: true, force: true })
  }
})

test('runtime shadowing lets project skill override catalog metadata while retaining catalog candidateId and auth/install fields', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-unified-shadow-'))
  const agentDir = join(root, 'agent')
  const cwd = join(root, 'project')
  const registryDir = join(root, 'registry')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  mkdirSync(registryDir, { recursive: true })

  try {
    writeSkill(join(agentDir, 'skills'), 'shared-skill', 'User-level generic summary')
    writeSkill(
      join(cwd, '.phi', 'skills'),
      'shared-skill',
      'Project-level spatial proteomics override'
    )

    const catalogEntry = makeRegistryEntry('skill', 'shared-skill', {
      version: '2.1.0',
      title: 'Official Shared Skill',
      summary: 'Old official catalog genomics summary',
      size: 4096
    })
    const official = makeRegistry(registryDir, [catalogEntry])

    const service = createCapabilityService({
      agentDir,
      appVersion: '0.1.8',
      loadRegistries: async () => ({ registries: [official], errors: [] }),
      listLocalInstalledCapabilities: ({ type }) =>
        listLocalInstalledCapabilities({ agentDir, cwd, ...(type ? { type } : {}) }),
      confirm: async () => true
    })

    // Query matching the project-override summary still resolves the merged candidate with catalog candidateId
    const byOverride = await service.search(
      { ...session, query: 'spatial proteomics override', type: 'skill' },
      context
    )
    assert.equal(byOverride.candidates.length, 1)
    const candidate = byOverride.candidates[0]!
    assert.equal(candidate.id, 'shared-skill')
    assert.equal(candidate.title, 'shared-skill')
    assert.equal(candidate.summary, 'Project-level spatial proteomics override')
    assert.equal(candidate.installed, true)
    assert.equal(candidate.enabled, true)
    assert.equal(candidate.nextAction, 'ready')
    assert.equal(candidate.version, '2.1.0')
    assert.equal(candidate.trust, 'official')
    assert.equal(candidate.size, 4096)
    assert.equal(
      candidate.candidateId.startsWith('local:'),
      false,
      'catalog candidateId must be preserved when registry also defines (type, id)'
    )
    assert.equal(byOverride.canFindExternal, false)

    // Query by id also shows project summary (winning over both user and catalog)
    const byId = await service.search({ ...session, query: 'shared-skill', type: 'skill' }, context)
    assert.equal(byId.candidates.length, 1)
    assert.equal(byId.candidates[0]?.summary, 'Project-level spatial proteomics override')

    // Disabling the skill in project scope updates enabled/nextAction while keeping catalog candidateId
    setEnabled('skill:shared-skill', false, { agentDir, projectDir: cwd, logger: silentLogger })
    const disabledRes = await service.search(
      { ...session, query: 'shared-skill', type: 'skill' },
      context
    )
    assert.equal(disabledRes.candidates[0]?.installed, true)
    assert.equal(disabledRes.candidates[0]?.enabled, false)
    assert.equal(disabledRes.candidates[0]?.nextAction, 'enable')
    assert.equal(disabledRes.candidates[0]?.candidateId.startsWith('local:'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installing a local:... candidate handles ready (already_ready), disabled (manual_enable_required), and unknown candidates without prompting or downloading', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-unified-local-install-'))
  const agentDir = join(root, 'agent')
  const registryDir = join(root, 'registry')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(registryDir, { recursive: true })

  try {
    let confirms = 0
    let prepares = 0
    let installs = 0
    let afterInstalls = 0
    const service = createCapabilityService({
      agentDir,
      appVersion: '0.1.8',
      loadRegistries: async () => ({ registries: [makeRegistry(registryDir, [])], errors: [] }),
      listLocalInstalledCapabilities: () => [
        {
          type: 'skill',
          id: 'my-local-skill',
          title: 'My Local Skill',
          summary: 'Custom local skill for cytometry gating',
          enabled: true,
          source: 'user',
          precedence: 20
        },
        {
          type: 'mcp',
          id: 'paused-local-mcp',
          title: 'Paused Local MCP',
          summary: 'Disabled custom local MCP connector',
          enabled: false,
          source: 'local',
          precedence: 20
        }
      ],
      confirm: async () => {
        confirms += 1
        return true
      },
      prepare: async (registry) => {
        prepares += 1
        return registry
      },
      installPackages: async () => {
        installs += 1
        return []
      },
      afterInstall: async () => {
        afterInstalls += 1
      }
    })

    // 1) Local candidate with enabled: true (nextAction: 'ready') -> non-error already_ready
    const readySearch = await service.search({ ...session, query: 'cytometry gating' }, context)
    assert.equal(readySearch.candidates[0]?.candidateId, 'local:skill:my-local-skill')
    assert.equal(readySearch.candidates[0]?.nextAction, 'ready')

    const readyInstall = await service.install(
      {
        ...session,
        candidateId: 'local:skill:my-local-skill',
        reason: 'Use local cytometry skill'
      },
      context
    )
    assert.equal(readyInstall.ok, true)
    assert.equal(readyInstall.installed, false)
    if (readyInstall.ok && !readyInstall.installed) {
      assert.equal(readyInstall.status, 'already_ready')
      assert.match(readyInstall.message, /已就绪/)
    }

    // 2) Local candidate with enabled: false (nextAction: 'enable') -> manual_enable_required
    const disabledSearch = await service.search({ ...session, query: 'paused-local-mcp' }, context)
    assert.equal(disabledSearch.candidates[0]?.candidateId, 'local:mcp:paused-local-mcp')
    assert.equal(disabledSearch.candidates[0]?.nextAction, 'enable')

    const disabledInstall = await service.install(
      {
        ...session,
        candidateId: 'local:mcp:paused-local-mcp',
        reason: 'Enable paused local MCP'
      },
      context
    )
    assert.equal(disabledInstall.ok, false)
    assert.equal(disabledInstall.installed, false)
    if (!disabledInstall.ok) {
      assert.equal(disabledInstall.status, 'manual_enable_required')
      assert.match(disabledInstall.message, /禁用状态/)
      assert.match(disabledInstall.message, /手动启用/)
    }

    // 3) Unknown local candidate -> expired/invalid candidate error
    await assert.rejects(
      service.install(
        {
          ...session,
          candidateId: 'local:skill:nonexistent-local-skill',
          reason: 'Try nonexistent local skill'
        },
        context
      ),
      /无效或已过期/
    )

    assert.equal(confirms, 0)
    assert.equal(prepares, 0)
    assert.equal(installs, 0)
    assert.equal(afterInstalls, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('slow or hanging searchOfficial times out cleanly and runs in parallel with local + cached catalog search', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-unified-timeout-'))
  const agentDir = join(root, 'agent')
  const registryDir = join(root, 'registry')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(registryDir, { recursive: true })

  try {
    let officialSignalAborted = false
    let registriesStartedWhileOfficialPending = false
    let localStartedWhileOfficialPending = false
    let officialSettled = false

    const cachedRegistry = makeRegistry(registryDir, [
      makeRegistryEntry('skill', 'cached-methylation', {
        title: 'Cached Methylation Analysis',
        summary: 'Bisulfite methylation analysis workflow'
      })
    ])

    const deps: CapabilityServiceDependencies = {
      agentDir,
      appVersion: '0.1.8',
      officialSearchTimeoutMs: 60,
      searchOfficial: (_query, _type, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              officialSignalAborted = true
              officialSettled = true
              reject(new Error('aborted'))
            },
            { once: true }
          )
        }),
      loadRegistries: async () => {
        registriesStartedWhileOfficialPending = !officialSettled
        return { registries: [cachedRegistry], errors: [] }
      },
      listLocalInstalledCapabilities: async () => {
        localStartedWhileOfficialPending = !officialSettled
        return [
          {
            type: 'skill',
            id: 'local-methylation',
            title: 'Local Methylation Helper',
            summary: 'Local bisulfite methylation QC helper',
            enabled: true,
            source: 'project',
            precedence: 30
          }
        ]
      },
      confirm: async () => true
    }

    const service = createCapabilityService(deps)
    const startedAt = Date.now()
    const result = await service.search({ ...session, query: 'methylation' }, context)
    const elapsedMs = Date.now() - startedAt

    assert.equal(registriesStartedWhileOfficialPending, true)
    assert.equal(localStartedWhileOfficialPending, true)
    assert.equal(officialSignalAborted, true)
    assert.ok(elapsedMs < 1_000, `expected bounded timeout, took ${elapsedMs}ms`)
    assert.equal(result.officialAvailable, false)
    assert.equal(result.notice, '官网目录响应超时，已展示本地与缓存目录结果')
    assert.deepEqual(result.candidates.map((item) => item.id).sort(), [
      'cached-methylation',
      'local-methylation'
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createAppCapabilityWiring wires local installed capabilities with optional run cwd and resolveCanonicalWrapperId supports refreshCache=false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-unified-wiring-'))
  const agentDir = join(root, 'agent')
  const cwd = join(root, 'project')
  const registryDir = join(root, 'registry')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  mkdirSync(registryDir, { recursive: true })

  try {
    writeSkill(
      join(cwd, '.phi', 'skills'),
      'wired-project-skill',
      'Wired project lipidomics workflow'
    )

    const { capabilityHost } = createAppCapabilityWiring({
      agentDir,
      appVersion: '0.1.8',
      getRuntimeRoot: () => join(root, 'runtime'),
      loadPackageRegistries: async () => ({
        registries: [makeRegistry(registryDir, [])],
        errors: []
      }),
      officialRegistryFetch: (async () => {
        throw new Error('offline')
      }) as typeof fetch,
      officialContentSourceOptions: () => ({ agentDir, appVersion: '0.1.8' }),
      installedPluginNamespace: async () => undefined,
      environmentBuilds: {
        start: async () => {
          throw new Error('unexpected build')
        }
      },
      confirmAgentModuleInstallation: async () => false,
      promptForMcpAuth: async () => ({ action: 'cancel' }),
      featuredAuthStatus: async () => false,
      onResourcesChanged: () => undefined,
      resolveRun: () => ({
        assertCurrent: () => undefined,
        cwd
      })
    })

    const res = (await capabilityHost.handlers['capabilities.search'](
      {
        runtimeSessionId: 'runtime-1',
        toolCallId: 'tool-1',
        requestId: 'req-1',
        query: 'lipidomics',
        type: 'skill'
      },
      { originSessionId: 'runtime-1', toolCallId: 'tool-1' }
    )) as { candidates: Array<{ id: string; nextAction?: string }> }

    assert.equal(res.candidates[0]?.id, 'wired-project-skill')
    assert.equal(res.candidates[0]?.nextAction, 'ready')

    // Verify resolveCanonicalWrapperId accepts { refreshCache: false } cleanly.
    assert.equal(
      resolveCanonicalWrapperId('module-local-reference-genome-fetch', { refreshCache: false }),
      'local/modules/reference-genome-fetch'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createAppCapabilityWiring finds trusted server-project skills for a remote session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-unified-remote-skills-'))
  const agentDir = join(root, 'agent')
  const registryDir = join(root, 'registry')
  const anchor = remoteProjectAnchorPath('remote-project', agentDir)
  mkdirSync(anchor, { recursive: true })
  mkdirSync(registryDir, { recursive: true })
  // A synced official catalog on disk selects the unified index, as in production.
  const catalogRoot = officialWebsiteRegistryDirectory(agentDir)
  const generation = 'b'.repeat(64)
  mkdirSync(join(catalogRoot, 'generations', generation), { recursive: true })
  writeFileSync(join(catalogRoot, 'current.json'), JSON.stringify({ generation }), 'utf8')
  writeFileSync(
    join(catalogRoot, 'generations', generation, 'index.json'),
    JSON.stringify({ packages: [] }),
    'utf8'
  )
  const scanned: string[] = []
  let failScan = false
  let trustedLater = false

  try {
    const { capabilityHost } = createAppCapabilityWiring({
      agentDir,
      appVersion: '0.1.8',
      getRuntimeRoot: () => join(root, 'runtime'),
      loadPackageRegistries: async () => ({
        registries: [makeRegistry(registryDir, [])],
        errors: []
      }),
      officialRegistryFetch: (async () => {
        throw new Error('offline')
      }) as typeof fetch,
      officialContentSourceOptions: () => ({ agentDir, appVersion: '0.1.8' }),
      installedPluginNamespace: async () => undefined,
      environmentBuilds: {
        start: async () => {
          throw new Error('unexpected build')
        }
      },
      confirmAgentModuleInstallation: async () => false,
      promptForMcpAuth: async () => ({ action: 'cancel' }),
      featuredAuthStatus: async () => false,
      onResourcesChanged: () => undefined,
      resolveRun: () => ({ assertCurrent: () => undefined, cwd: anchor }),
      listRemoteProjectSkills: async (cwd) => {
        scanned.push(cwd)
        if (failScan) throw new Error('ssh down')
        return [
          {
            name: 'server-lipidomics',
            description: 'Server lipidomics workflow',
            source: 'server-project',
            available: true
          },
          {
            name: 'untrusted-lipidomics',
            description: 'Untrusted lipidomics workflow',
            source: 'server-project',
            available: false
          },
          {
            name: 'later-lipidomics',
            description: 'Lipidomics workflow trusted after the first search',
            source: 'server-project',
            available: trustedLater
          }
        ]
      }
    })

    const search = async (
      runtimeSessionId: string
    ): Promise<{ candidates: Array<{ id: string; nextAction?: string }> }> =>
      (await capabilityHost.handlers['capabilities.search'](
        {
          runtimeSessionId,
          toolCallId: 'tool-1',
          requestId: `req-${runtimeSessionId}`,
          query: 'lipidomics',
          type: 'skill'
        },
        { originSessionId: runtimeSessionId, toolCallId: 'tool-1' }
      )) as { candidates: Array<{ id: string; nextAction?: string }> }

    const res = await search('runtime-remote')
    assert.deepEqual(scanned, [anchor])
    assert.deepEqual(
      res.candidates.map((item) => item.id),
      ['server-lipidomics'],
      'only trusted server-project skills are offered'
    )
    assert.equal(res.candidates[0]?.nextAction, 'ready')

    await search('runtime-remote')
    assert.equal(scanned.length, 1, 'repeat searches reuse the scan instead of SSH per search')

    // Trusting a skill writes the trust store, which must invalidate the cached scan.
    trustedLater = true
    trustRemoteProjectAgent(
      {
        hostAlias: 'lab',
        projectRoot: '/srv/project',
        relativePath: '.phi/skills/later-lipidomics/SKILL.md',
        contentHash: 'a'.repeat(64)
      },
      agentDir
    )
    const afterTrust = await search('runtime-remote')
    assert.equal(scanned.length, 2)
    assert.deepEqual(afterTrust.candidates.map((item) => item.id).sort(), [
      'later-lipidomics',
      'server-lipidomics'
    ])

    failScan = true
    const offline = await search('runtime-remote-offline')
    assert.deepEqual(offline.candidates, [], 'a failed server scan never fails search')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installed registry wrappers deduplicate via packageId and installed official MCPs preserve rich catalog summary over fallbackSummary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-unified-dedup-'))
  const agentDir = join(root, 'agent')
  const registryDir = join(root, 'registry')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(registryDir, { recursive: true })

  try {
    const official = makeRegistry(registryDir, [
      makeRegistryEntry('wrapper', 'module-nf-core-fastqc', {
        title: 'FastQC',
        summary: 'Quality control checks on raw sequencing reads'
      }),
      makeRegistryEntry('mcp', 'pubmed', {
        title: 'PubMed Literature',
        summary: 'Search peer-reviewed biomedical articles and abstracts in PubMed'
      })
    ])

    const service = createCapabilityService({
      agentDir,
      appVersion: '0.1.8',
      loadRegistries: async () => ({ registries: [official], errors: [] }),
      listLocalInstalledCapabilities: () => [
        {
          type: 'wrapper',
          id: 'nf-core/modules/fastqc',
          packageId: 'module-nf-core-fastqc',
          aliases: ['module-nf-core-fastqc'],
          title: 'FastQC',
          summary: 'Quality control checks on raw sequencing reads',
          enabled: true,
          source: 'local',
          precedence: 20
        },
        {
          type: 'mcp',
          id: 'pubmed',
          title: 'pubmed',
          summary: 'HTTP MCP server (https://pubmed.example/mcp)',
          fallbackSummary: true,
          enabled: true,
          source: 'local',
          precedence: 20
        }
      ],
      confirm: async () => true
    })

    // Wrapper must deduplicate to 1 candidate (whether searched by name or canonical wrapper id)
    const wrapperRes = await service.search(
      { ...session, query: 'nf-core/modules/fastqc', type: 'wrapper' },
      context
    )
    assert.equal(wrapperRes.candidates.length, 1)
    assert.equal(wrapperRes.candidates[0]?.id, 'module-nf-core-fastqc')
    assert.equal(wrapperRes.candidates[0]?.installed, true)
    assert.equal(wrapperRes.candidates[0]?.nextAction, 'ready')

    // Official MCP without custom description in mcp.json keeps catalog title/summary while taking live enabled state
    const mcpRes = await service.search({ ...session, query: 'pubmed', type: 'mcp' }, context)
    assert.equal(mcpRes.candidates.length, 1)
    assert.equal(mcpRes.candidates[0]?.title, 'PubMed Literature')
    assert.equal(
      mcpRes.candidates[0]?.summary,
      'Search peer-reviewed biomedical articles and abstracts in PubMed'
    )
    assert.equal(mcpRes.candidates[0]?.installed, true)
    assert.equal(mcpRes.candidates[0]?.enabled, true)
    assert.equal(mcpRes.candidates[0]?.nextAction, 'ready')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createDetachedHostRunResolver threads cwd for active and detached runs into createAppCapabilityWiring project skill discovery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-detached-cwd-'))
  const agentDir = join(root, 'agent')
  const activeCwd = join(root, 'active-project')
  const detachedCwd = join(root, 'detached-project')
  const registryDir = join(root, 'registry')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(activeCwd, { recursive: true })
  mkdirSync(detachedCwd, { recursive: true })
  mkdirSync(registryDir, { recursive: true })

  try {
    writeSkill(
      join(activeCwd, '.phi', 'skills'),
      'active-run-skill',
      'Active project single-cell trajectory skill'
    )
    writeSkill(
      join(detachedCwd, '.phi', 'skills'),
      'detached-run-skill',
      'Detached project spatial transcriptomics skill'
    )

    const activeRun: DetachedHostRun = {
      phiSessionId: 'phi-active',
      runId: 'run-active',
      cwd: activeCwd,
      sessionGeneration: 1,
      cancelled: false
    }

    const resolver = createDetachedHostRunResolver({
      findActivePromptRunByRuntimeSessionId: (id) => (id === 'runtime-active' ? activeRun : null),
      originFor: (id) =>
        id === 'runtime-detached' ? { sessionKey: 'key-detached', cwd: detachedCwd } : undefined,
      phiSessionIdFor: (key) => (key === 'key-detached' ? 'phi-detached' : undefined),
      findPhiSessionById: (id) =>
        id === 'phi-detached' ? { sessionId: 'phi-detached', currentRunId: 'run-detached' } : null,
      currentGeneration: () => 2,
      isLiveRuntimeSession: () => true
    })

    // Direct binding verification for both active and detached runs
    const activeBinding = resolver.resolveCapabilityRun('runtime-active')
    assert.equal(activeBinding.cwd, activeCwd)

    const detachedBinding = resolver.resolveCapabilityRun('runtime-detached', {
      originSessionId: 'runtime-detached',
      agentRunId: 'subagent-1',
      toolCallId: 'call-detached'
    })
    assert.equal(detachedBinding.cwd, detachedCwd)

    // End-to-end verification through createAppCapabilityWiring with real resolver
    const { capabilityHost } = createAppCapabilityWiring({
      agentDir,
      appVersion: '0.1.8',
      getRuntimeRoot: () => join(root, 'runtime'),
      loadPackageRegistries: async () => ({
        registries: [makeRegistry(registryDir, [])],
        errors: []
      }),
      officialRegistryFetch: (async () => {
        throw new Error('offline')
      }) as typeof fetch,
      officialContentSourceOptions: () => ({ agentDir, appVersion: '0.1.8' }),
      installedPluginNamespace: async () => undefined,
      environmentBuilds: {
        start: async () => {
          throw new Error('unexpected build')
        }
      },
      confirmAgentModuleInstallation: async () => false,
      promptForMcpAuth: async () => ({ action: 'cancel' }),
      featuredAuthStatus: async () => false,
      onResourcesChanged: () => undefined,
      resolveRun: resolver.resolveCapabilityRun
    })

    const activeRes = (await capabilityHost.handlers['capabilities.search'](
      {
        runtimeSessionId: 'runtime-active',
        toolCallId: 'tool-active',
        requestId: 'req-active',
        query: 'single-cell trajectory',
        type: 'skill'
      },
      { originSessionId: 'runtime-active', toolCallId: 'tool-active' }
    )) as { candidates: Array<{ id: string; source: string; nextAction?: string }> }
    assert.equal(activeRes.candidates[0]?.id, 'active-run-skill')
    assert.equal(activeRes.candidates[0]?.source, 'project')
    assert.equal(activeRes.candidates[0]?.nextAction, 'ready')

    const detachedRes = (await capabilityHost.handlers['capabilities.search'](
      {
        runtimeSessionId: 'runtime-detached',
        toolCallId: 'tool-detached',
        requestId: 'req-detached',
        query: 'spatial transcriptomics',
        type: 'skill'
      },
      {
        originSessionId: 'runtime-detached',
        agentRunId: 'subagent-1',
        toolCallId: 'tool-detached'
      }
    )) as { candidates: Array<{ id: string; source: string; nextAction?: string }> }
    assert.equal(detachedRes.candidates[0]?.id, 'detached-run-skill')
    assert.equal(detachedRes.candidates[0]?.source, 'project')
    assert.equal(detachedRes.candidates[0]?.nextAction, 'ready')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('BM25 inverted index recalls versioned tool prefix (e.g. fastp2 -> fastp) even when another doc matches', () => {
  const index = createCapabilitySearchIndex([
    {
      id: 'fastp',
      title: 'fastp',
      summary: 'All-in-one FASTQ preprocessor and trimming tool'
    },
    {
      id: 'other-qc',
      title: 'Trimming Report',
      summary: 'Generate trimming summary charts'
    }
  ])
  const hits = searchCapabilityIndex(index, 'fastp2 trimming', 5)
  assert.equal(hits[0]?.entry.id, 'fastp')
})

test('multi-term ML/statistics queries do not false-match unrelated plugins on generic or single summary words (sessions 56078d28 and 5a5b0bd7)', () => {
  const index = createCapabilitySearchIndex([
    {
      id: 'protein-design',
      title: 'Protein Design',
      summary:
        'Chaperone-aligned protein and small-molecule binder design plugin powered by BioNeMo, ESMFold, RFdiffusion, ProteinMPNN, and AutoDock Vina for de novo design and validation.'
    },
    {
      id: 'chromatin-profiling',
      title: 'Chromatin Profiling',
      summary:
        'R/Bioconductor bulk ChIP-seq/CUT&Tag/CUT&RUN plugin: FRiP and replicate QC, ENCODE blacklist filtering, MACS2/SEACR peak calling, DiffBind differential binding, and cross-condition analysis.'
    },
    {
      id: 'research-provenance',
      title: 'Research Provenance',
      summary:
        'Manage multi-step scientific investigation state, falsifiable hypothesis tracking, end-to-end data-to-claim lineage, cross-literature and cross-modality contradiction detection.'
    },
    {
      id: 'clinical',
      title: 'Clinical Biostatistics',
      summary:
        'R clinical biostatistics plugin: PHI de-identification, KM/Cox PH survival analysis, competing risks, calibration, and ROC validation.'
    }
  ])

  const mlHits = searchCapabilityIndex(
    index,
    'stacked ensemble model sklearn LASSO Random Forest XGBoost Ridge regression cross-validation MAE',
    10
  )
  assert.deepEqual(
    mlHits.map((h) => h.entry.id),
    [],
    'generic ML stacking query must not return unrelated bioinformatics plugins'
  )

  const coxHits = searchCapabilityIndex(
    index,
    'LASSO penalized Cox regression cross-validation survival feature selection lifelines glmnet',
    10
  )
  assert.deepEqual(
    coxHits.map((h) => h.entry.id),
    ['clinical'],
    'Cox survival query must return clinical only, not unrelated protein-design or chromatin-profiling'
  )

  // Single hyphenated query ("rna-seq") must count as 1 root unit, not 3 inflated sub-tokens,
  // so summary-only synonym recall still works cleanly.
  const hyphenIndex = createCapabilitySearchIndex([
    {
      id: 'expression-helper',
      title: 'Expression Helper',
      summary: 'Downstream transcriptome quantification and normalization helper'
    }
  ])
  const rnaHits = searchCapabilityIndex(hyphenIndex, 'rna-seq', 5)
  assert.deepEqual(
    rnaHits.map((h) => h.entry.id),
    ['expression-helper']
  )
})

test('remoteSkillProjectContext isolates background SSH sessions from foreground SSH project skills', async () => {
  const { createRemoteProjectContext } =
    await import('../src/main/agent/remote-runtime/remote-project-context')
  const { ensureRemoteProjectAnchor } = await import('../src/main/agent/remote-project-anchor')
  type Project = import('../src/main/agent/projects').Project

  const agentDir = mkdtempSync(join(tmpdir(), 'phi-remote-ctx-isolation-'))
  try {
    const fgAnchor = ensureRemoteProjectAnchor('proj-fg', agentDir)
    const bgAnchor = ensureRemoteProjectAnchor('proj-bg', agentDir)
    const mkProj = (id: string, root: string): Project => ({
      id,
      name: id,
      location: {
        kind: 'ssh' as const,
        hostProfileId: 'h1',
        remoteRoot: root,
        canonicalRoot: root
      },
      workingDirectory: root,
      workingDirectoryRealPath: root,
      permissionMode: 'ask' as const,
      pathAvailable: true,
      createdAt: '2026-12-28T00:00:00Z'
    })
    const projectsById = new Map([
      ['proj-fg', mkProj('proj-fg', '/srv/fg')],
      ['proj-bg', mkProj('proj-bg', '/srv/bg')]
    ])
    const remoteCtx = createRemoteProjectContext({
      sessionState: { sessionKey: 'fg-key', sessionPath: null, cwd: fgAnchor },
      sessionResolution: {
        findPhiManifestForSession: () =>
          ({ sessionId: 'phi-fg', projectId: 'proj-fg', cwd: fgAnchor }) as never
      },
      agentDir,
      services: {
        getProject: (id) => projectsById.get(id),
        findSshProjectByCwd: (cwd) => (cwd === bgAnchor ? projectsById.get('proj-bg') : undefined),
        isRemoteProjectAnchorPath: (p) => p === fgAnchor || p === bgAnchor
      }
    })
    const bgResolved = remoteCtx.remoteSkillProjectContext(bgAnchor, {
      phiSessionId: 'phi-bg',
      projectId: 'proj-bg'
    })
    assert.equal(bgResolved.projectId, 'proj-bg')
    assert.equal(bgResolved.sessionId, 'phi-bg')
    assert.equal(remoteCtx.remoteSkillProjectContext(bgAnchor).projectId, 'proj-bg')
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('createAppCapabilityWiring skips caching failed SSH skill scans and invalidates detail cache on trust revocation', async () => {
  const { ensureRemoteProjectAnchor } = await import('../src/main/agent/remote-project-anchor')
  const { createAppCapabilityWiring } =
    await import('../src/main/agent/packages/app-capability-wiring')
  const { remoteAgentTrustStorePath } =
    await import('../src/main/agent/agents/remote-agent-trust-store')
  const { CAPABILITY_HOST_METHODS } = await import('../src/main/agent/packages/capability-tools')

  const agentDir = mkdtempSync(join(tmpdir(), 'phi-remote-cap-cache-'))
  try {
    const bgAnchor = ensureRemoteProjectAnchor('proj-bg', agentDir)
    mkdirSync(join(agentDir, 'capability-index'), { recursive: true })
    writeFileSync(
      join(agentDir, 'capability-index', 'official-catalog.json'),
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: '2026-12-28T00:00:00Z',
        indexGeneration: 'gen-iso',
        entries: []
      })
    )
    writeFileSync(remoteAgentTrustStorePath(agentDir), '{"trusted":1}\n')

    let shouldFailSsh = true
    let trustedRemoteAvailable = true
    let remoteCalls = 0
    const seenRunHints: Array<{ phiSessionId?: string; projectId?: string } | undefined> = []
    const { capabilityHost } = createAppCapabilityWiring({
      agentDir,
      appVersion: '0.5.0',
      getRuntimeRoot: () => join(agentDir, 'runtime'),
      loadPackageRegistries: async () => ({ registries: [], errors: [] }),
      officialRegistryFetch: (async () => new Response('{}', { status: 500 })) as typeof fetch,
      officialContentSourceOptions: () => ({ agentDir, appVersion: '0.5.0' }),
      installedPluginNamespace: async () => ({
        skills: new Set(),
        commands: new Set(),
        agents: new Set()
      }),
      environmentBuilds: { start: async () => ({ envId: 'e' }) as never },
      confirmAgentModuleInstallation: async () => false,
      promptForMcpAuth: async () => ({ action: 'cancelled' }),
      featuredAuthStatus: async () => false,
      resolveRun: () => ({
        cwd: bgAnchor,
        phiSessionId: 'phi-bg',
        projectId: 'proj-bg',
        assertCurrent: () => undefined
      }),
      onResourcesChanged: () => undefined,
      listRemoteProjectSkills: async (_cwd, run) => {
        remoteCalls += 1
        seenRunHints.push(run)
        if (shouldFailSsh) throw new Error('temporary SSH disconnect')
        return trustedRemoteAvailable
          ? [
              {
                name: 'bg-secret-skill',
                description: 'Trusted skill on background SSH server',
                source: 'server-project',
                available: true
              }
            ]
          : []
      }
    })

    const invokeSearch = (
      idx: number,
      extra: Record<string, unknown>
    ): Promise<{
      candidates: Array<{ id: string; detailRef?: string }>
      detail?: { id: string }
    }> =>
      capabilityHost.handlers[CAPABILITY_HOST_METHODS.search]!(
        { runtimeSessionId: 'rt-bg', toolCallId: `tc-${idx}`, requestId: `req-${idx}`, ...extra },
        { originSessionId: 'rt-bg', toolCallId: `tc-${idx}` }
      ) as never

    assert.equal(
      (await invokeSearch(1, { query: 'bg-secret-skill', type: 'skill' })).candidates.length,
      0
    )
    assert.deepEqual(seenRunHints[0], { phiSessionId: 'phi-bg', projectId: 'proj-bg' })

    shouldFailSsh = false
    const recoveredRes = await invokeSearch(2, { query: 'bg-secret-skill', type: 'skill' })
    assert.equal(remoteCalls, 2)
    const detailRef = recoveredRes.candidates[0]?.detailRef
    assert.ok(detailRef)
    assert.equal((await invokeSearch(3, { detail: detailRef })).detail?.id, 'bg-secret-skill')

    trustedRemoteAvailable = false
    writeFileSync(remoteAgentTrustStorePath(agentDir), '{"trusted":0,"revoked":true}\n')
    await assert.rejects(() => invokeSearch(4, { detail: detailRef }), /未找到对应的能力详情/)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})
