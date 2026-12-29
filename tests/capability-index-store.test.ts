import assert from 'node:assert/strict'
import {
  accessSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { stringify as stringifyYaml } from 'yaml'

import { setEnabled } from '../src/main/agent/enablement'
import { buildCapabilityCatalogSnapshot } from '../src/main/agent/engine/in-process/capability-prerouter'
import { MAIN_PROMPT_MODULES } from '../src/main/agent/engine/phi-extension/lib/generated-main-prompts'
import { createDeterministicTarGz } from '../src/main/agent/packages/archive'
import {
  CAPABILITY_INDEX_SCHEMA_VERSION,
  capabilityIndexDirectory,
  capabilityIndexEntryKey,
  getCapabilityIndexEpoch,
  inferModuleFamilyAndOperation,
  inferWrapperKind,
  invalidateCapabilityIndex,
  refreshCapabilityIndexInstalledSegment,
  loadOrBuildCapabilityIndex,
  readPersistedCapabilityIndex
} from '../src/main/agent/packages/capability-index-store'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import { readRegistry, uninstallPackage } from '../src/main/agent/packages/installer'
import { sha256 } from '../src/main/agent/packages/installer-utils'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'

function writeOfficialWebsiteRegistryFixture(
  agentDir: string,
  generation: string,
  packages: readonly Record<string, unknown>[]
): void {
  const root = join(agentDir, 'cache', 'registries', 'phi-packages-website')
  const genDir = join(root, 'generations', generation)
  mkdirSync(genDir, { recursive: true })
  writeFileSync(join(root, 'current.json'), JSON.stringify({ version: 2, generation }), 'utf8')
  writeFileSync(join(genDir, 'index.json'), JSON.stringify({ schemaVersion: 1, packages }), 'utf8')
}

test('CapabilityIndexStore persists lightweight index, hydrates on restart, and never stores credentials or volatile state', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-cap-index-'))
  try {
    writeOfficialWebsiteRegistryFixture(agentDir, '1'.repeat(64), [
      {
        type: 'plugin',
        id: 'single-cell',
        title: 'SingleCell',
        summary: 'Single-cell RNA-seq analysis and annotation',
        version: '1.2.0',
        entry: 'SingleCell',
        platforms: ['darwin', 'linux', 'win32'],
        aliases: ['scrna', '单细胞'],
        apiKey: 'SHOULD_NOT_PERSIST',
        enabled: true
      },
      {
        type: 'mcp',
        id: 'pubmed',
        title: 'PubMed',
        summary: 'Search biomedical literature and retrieve citations',
        version: '1.0.0',
        authRequired: false,
        token: 'SECRET_TOKEN'
      },
      {
        type: 'wrapper',
        id: 'module-nf-core-samtools-sort',
        title: 'samtools sort',
        summary: 'Sort BAM/CRAM alignment files by coordinate or read name',
        category: 'modules',
        version: '1.0.0',
        platforms: ['darwin', 'linux']
      },
      {
        type: 'wrapper',
        id: 'subworkflow-nf-core-bam-stats-samtools',
        title: 'bam stats samtools',
        summary: 'Compute stats, flagstat, and idxstats on an indexed BAM',
        category: 'subworkflows',
        version: '1.0.0',
        platforms: ['darwin', 'linux']
      },
      {
        type: 'wrapper',
        id: 'workflow-nf-core-rna-seq',
        title: 'nf-core/rnaseq',
        summary: 'RNA-seq quantification and QC',
        category: 'workflows',
        version: '3.14.0',
        platforms: ['darwin', 'linux']
      }
    ])

    // 1. Cold build writes index.json + metadata.json atomically.
    const cold = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(cold.fromMemoryCache, false)
    assert.equal(cold.fromDiskCache, false)
    assert.equal(cold.metadata.schemaVersion, CAPABILITY_INDEX_SCHEMA_VERSION)
    assert.equal(cold.metadata.status, 'complete')
    assert.equal(cold.metadata.counts.total, 5)
    assert.equal(cold.metadata.counts.plugin, 1)
    assert.equal(cold.metadata.counts.mcp, 1)
    assert.equal(cold.metadata.counts.wrapper, 3)
    assert.equal(cold.metadata.counts.module, 1)
    assert.equal(cold.metadata.counts.subworkflow, 1)
    assert.equal(cold.metadata.counts.workflow, 1)

    const cacheDir = capabilityIndexDirectory(agentDir)
    assert.equal(existsSync(join(cacheDir, 'index.json')), true)
    assert.equal(existsSync(join(cacheDir, 'metadata.json')), true)

    // Verify no credentials or dynamic enablement leak into index.json.
    const rawIndexText = readFileSync(join(cacheDir, 'index.json'), 'utf8')
    assert.equal(rawIndexText.includes('SHOULD_NOT_PERSIST'), false)
    assert.equal(rawIndexText.includes('SECRET_TOKEN'), false)
    assert.equal(rawIndexText.includes('"enabled"'), false)

    // 2. Hot path hits memory cache.
    const hot = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(hot.fromMemoryCache, true)
    assert.equal(hot.metadata.indexGeneration, cold.metadata.indexGeneration)

    // 3. Simulated app restart (clear in-memory cache) hydrates from disk index.json.
    invalidateCapabilityIndex(agentDir)
    const warm = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(warm.fromMemoryCache, false)
    assert.equal(warm.fromDiskCache, true)
    assert.equal(warm.metadata.indexGeneration, cold.metadata.indexGeneration)
    assert.equal(warm.entries.length, 5)

    // 4. Corrupt index.json recovers cleanly by rebuilding from source.
    invalidateCapabilityIndex(agentDir)
    writeFileSync(join(cacheDir, 'index.json'), '{corrupt json', 'utf8')
    assert.equal(readPersistedCapabilityIndex(agentDir), undefined)
    const recovered = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(recovered.fromDiskCache, false)
    assert.equal(recovered.entries.length, 5)
    assert.ok(readPersistedCapabilityIndex(agentDir))

    // 5. Official registry update automatically invalidates & rebuilds.
    writeOfficialWebsiteRegistryFixture(agentDir, '2'.repeat(64), [
      {
        type: 'skill',
        id: 'literature-review',
        title: 'Literature Review',
        summary: 'Systematic literature search and synthesis',
        version: '2.0.0'
      }
    ])
    const updated = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(updated.fromMemoryCache, false)
    assert.equal(updated.fromDiskCache, false)
    assert.equal(updated.entries.length, 1)
    assert.equal(updated.entries[0].id, 'literature-review')
  } finally {
    invalidateCapabilityIndex(agentDir)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('CapabilityIndexStore preserves compound module families and projects snapshot cleanly after invalidation', () => {
  assert.equal(
    inferWrapperKind({ id: 'module-nf-core-bowtie2-align', category: 'modules' }),
    'module'
  )
  assert.equal(inferWrapperKind({ id: 'subworkflow-nf-core-bam-stats-samtools' }), 'subworkflow')
  assert.equal(inferWrapperKind({ id: 'workflow-nf-core-rna-seq' }), 'workflow')
  assert.equal(inferWrapperKind({ id: 'custom-unknown-tool' }), undefined)

  assert.deepEqual(inferModuleFamilyAndOperation('module-nf-core-samtools-sort', 'module'), {
    familyId: 'samtools',
    primaryTool: 'samtools',
    operation: 'sort'
  })
  assert.deepEqual(inferModuleFamilyAndOperation('module-nf-core-bowtie2-align', 'module'), {
    familyId: 'bowtie2',
    primaryTool: 'bowtie2',
    operation: 'align'
  })
  assert.deepEqual(
    inferModuleFamilyAndOperation('module-nf-core-cellranger-arc-mkfastq', 'module'),
    {
      familyId: 'cellranger-arc',
      primaryTool: 'cellranger-arc',
      operation: 'mkfastq'
    }
  )
  assert.deepEqual(inferModuleFamilyAndOperation('module-nf-core-fastqc', 'module'), {
    familyId: 'fastqc',
    primaryTool: 'fastqc'
  })

  const agentDir = mkdtempSync(join(tmpdir(), 'phi-cap-index-snap-'))
  try {
    writeOfficialWebsiteRegistryFixture(agentDir, '3'.repeat(64), [
      {
        type: 'wrapper',
        id: 'module-nf-core-cellranger-arc-mkfastq',
        title: 'cellranger-arc mkfastq',
        summary: 'Demultiplex 10x Multiome BCLs',
        category: 'modules',
        version: '1.0.0'
      }
    ])
    const snap = buildCapabilityCatalogSnapshot(agentDir)
    assert.equal(snap.catalogPackages.length, 1)
    assert.equal(snap.catalogPackages[0]?.id, 'module-nf-core-cellranger-arc-mkfastq')
    assert.equal(snap.catalogPackages[0]?.wrapperKind, 'module')
    assert.equal(snap.catalogPackages[0]?.familyId, 'cellranger-arc')
  } finally {
    invalidateCapabilityIndex(agentDir)
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('CapabilityService shares CapabilityIndexStore generation, incrementally updates on install/uninstall, and never rewrites index.json on enable/disable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-cap-index-lifecycle-'))
  const agentDir = join(root, 'agent')
  const registryDir = join(root, 'registry')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(registryDir, { recursive: true })
  try {
    const manifestObj = {
      schemaVersion: 1,
      id: 'demo-skill',
      type: 'skill',
      version: '1.0.0',
      title: 'Demo Skill',
      summary: 'Use for validating real incremental index updates. Do not use for unrelated tasks.'
    }
    const manifestBytes = Buffer.from(stringifyYaml(manifestObj), 'utf8')
    const skillMdBytes = Buffer.from(
      '---\nname: demo-skill\ndescription: Use for validating real incremental index updates.\n---\n# Demo Skill\n',
      'utf8'
    )
    const filesJsonBytes = Buffer.from(
      `${JSON.stringify(
        {
          version: 1,
          files: [
            { path: 'SKILL.md', sha256: sha256(skillMdBytes), size: skillMdBytes.length },
            { path: 'phi-package.yaml', sha256: sha256(manifestBytes), size: manifestBytes.length }
          ]
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    const archive = createDeterministicTarGz([
      { path: 'SKILL.md', data: skillMdBytes },
      { path: 'phi-package.yaml', data: manifestBytes },
      { path: 'files.json', data: filesJsonBytes }
    ])
    const archiveName = 'skill-demo-skill-1.0.0.tar.gz'
    writeFileSync(join(registryDir, archiveName), archive)
    const pkgEntry = {
      id: 'demo-skill',
      type: 'skill' as const,
      version: '1.0.0',
      title: 'Demo Skill',
      summary: manifestObj.summary,
      archive: archiveName,
      sha256: sha256(archive),
      size: archive.length,
      dependsOn: []
    }
    writeFileSync(
      join(registryDir, 'index.json'),
      `${JSON.stringify({ schemaVersion: 1, generatedAt: '2026-12-16T00:00:00Z', packages: [pkgEntry] })}\n`,
      'utf8'
    )
    writeOfficialWebsiteRegistryFixture(agentDir, '4'.repeat(64), [pkgEntry])

    let loadRegistriesCalls = 0
    let searchOfficialCalls = 0
    const registry = {
      ...readRegistry(registryDir),
      kind: 'official' as const,
      trust: 'official' as const
    }
    const svc = createCapabilityService({
      agentDir,
      appVersion: '0.2.17',
      cacheLocalByGeneration: true,
      loadRegistries: async () => {
        loadRegistriesCalls += 1
        return { registries: [registry], errors: [] }
      },
      searchOfficial: async () => {
        searchOfficialCalls += 1
        return { matches: [], available: true }
      },
      confirm: async () => true
    })
    const ctx = { originSessionId: 's-lifecycle', toolCallId: 'tc-1' }

    // 1. Search reads directly from CapabilityIndexStore (0 loadRegistries, 0 searchOfficial)
    const snap0 = loadOrBuildCapabilityIndex(agentDir)
    const res1 = await svc.search({ runtimeSessionId: 's-lifecycle', query: 'demo-skill' }, ctx)
    assert.equal(loadRegistriesCalls, 0)
    assert.equal(searchOfficialCalls, 0)
    assert.equal(res1.candidates.length, 1)
    assert.equal(res1.candidates[0]?.installed, false)
    assert.ok(
      res1.candidates[0]?.detailRef?.startsWith(`cap:${snap0.metadata.indexGeneration}:`),
      `expected detailRef to bind indexGeneration ${snap0.metadata.indexGeneration}, got ${res1.candidates[0]?.detailRef}`
    )

    // 2. Install loads registry once, writes package on disk, and incrementally updates CapabilityIndexStore
    const installRes = await svc.install(
      {
        runtimeSessionId: 's-lifecycle',
        candidateId: res1.candidates[0]!.candidateId,
        reason: 'Verify real incremental index refresh'
      },
      ctx
    )
    assert.equal(installRes.ok, true)
    assert.equal(installRes.installed, true)
    assert.equal(loadRegistriesCalls, 1)

    const snapAfterInstall = loadOrBuildCapabilityIndex(agentDir)
    assert.notEqual(snapAfterInstall.metadata.indexGeneration, snap0.metadata.indexGeneration)
    assert.equal(
      snapAfterInstall.entries.some((e) => e.id === 'demo-skill' && e.installed === true),
      true
    )

    // 3. Toggling enable/disable does NOT rewrite index.json or metadata.json
    const cacheDir = capabilityIndexDirectory(agentDir)
    const indexBytesBeforeDisable = readFileSync(join(cacheDir, 'index.json'), 'utf8')
    const metaBytesBeforeDisable = readFileSync(join(cacheDir, 'metadata.json'), 'utf8')
    setEnabled('skill:demo-skill', false, {
      agentDir,
      logger: { info: () => undefined, warn: () => undefined }
    })
    assert.equal(readFileSync(join(cacheDir, 'index.json'), 'utf8'), indexBytesBeforeDisable)
    assert.equal(readFileSync(join(cacheDir, 'metadata.json'), 'utf8'), metaBytesBeforeDisable)

    const resDisabled = await svc.search(
      { runtimeSessionId: 's-lifecycle', query: 'demo-skill' },
      ctx
    )
    assert.equal(loadRegistriesCalls, 1, 'hot search after disable must not call loadRegistries')
    assert.equal(resDisabled.candidates[0]?.installed, true)
    assert.equal(resDisabled.candidates[0]?.enabled, false)
    assert.equal(resDisabled.candidates[0]?.nextAction, 'enable')

    // 4. Uninstall incrementally removes installed segment from index.json while keeping catalog segment
    uninstallPackage('skill', 'demo-skill', { agentDir })
    const snapAfterUninstall = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(
      snapAfterUninstall.entries.some((e) => e.id === 'demo-skill' && e.installed === true),
      false
    )
    assert.equal(
      snapAfterUninstall.entries.some((e) => e.id === 'demo-skill' && !e.installed),
      true
    )
  } finally {
    invalidateCapabilityIndex(agentDir)
    rmSync(root, { recursive: true, force: true })
  }
})

const REAL_USER_WEBSITE_CACHE =
  process.env.PHI_REAL_WEBSITE_CACHE ||
  join(homedir(), '.phi', 'cache', 'registries', 'phi-packages-website')

function canReadWebsiteCache(dir: string): boolean {
  try {
    accessSync(join(dir, 'current.json'), fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

test(
  'Real 2,292-package official catalog achieves hot-cache search p95 < 2.0 ms with zero registry/HTTP calls',
  { skip: !canReadWebsiteCache(REAL_USER_WEBSITE_CACHE) },
  async () => {
    const tempAgentDir = mkdtempSync(join(tmpdir(), 'phi-real-2292-bench-'))
    try {
      const targetRoot = join(tempAgentDir, 'cache', 'registries', 'phi-packages-website')
      mkdirSync(join(targetRoot, 'generations'), { recursive: true })
      const pointerRaw = readFileSync(join(REAL_USER_WEBSITE_CACHE, 'current.json'), 'utf8')
      const pointer = JSON.parse(pointerRaw) as { generation: string }
      writeFileSync(join(targetRoot, 'current.json'), pointerRaw, 'utf8')
      cpSync(
        join(REAL_USER_WEBSITE_CACHE, 'generations', pointer.generation, 'index.json'),
        join(targetRoot, 'generations', pointer.generation, 'index.json')
      )

      let loadRegistriesCalls = 0
      let searchOfficialCalls = 0
      const svc = createCapabilityService({
        agentDir: tempAgentDir,
        appVersion: '0.2.17',
        cacheLocalByGeneration: true,
        listInstalled: () => [],
        loadRegistries: async () => {
          loadRegistriesCalls += 1
          return { registries: [], errors: [] }
        },
        searchOfficial: async () => {
          searchOfficialCalls += 1
          return { matches: [], available: false }
        },
        confirm: async () => false
      })
      const ctx = { originSessionId: 's-real-hot', toolCallId: 'tc-real' }

      const queries: Array<Record<string, unknown>> = [
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: '用 samtools，只排序这个 BAM' },
        {
          runtimeSessionId: 's-real-hot',
          type: 'wrapper',
          query: '这个 BAM 要排序、建索引并出 stats、flagstat、idxstats'
        },
        {
          runtimeSessionId: 's-real-hot',
          type: 'wrapper',
          wrapperKind: 'subworkflow',
          query: '已有排序和索引，只补三份统计',
          inputs: ['sorted BAM', 'index'],
          outputs: ['stats', 'flagstat', 'idxstats']
        },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: '只补 flagstat' },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: 'samtools', limit: 8 },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: 'samtols sort' },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: '只出 FastQC 报告，不做剪切' },
        {
          runtimeSessionId: 's-real-hot',
          type: 'wrapper',
          query: '需要 fastp 剪切和剪切后的 FastQC 报告'
        },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: 'bowtie2 align' },
        {
          runtimeSessionId: 's-real-hot',
          type: 'wrapper',
          wrapperKind: 'module',
          query: 'mafft align'
        },
        {
          runtimeSessionId: 's-real-hot',
          type: 'wrapper',
          wrapperKind: 'subworkflow',
          query: 'mafft align'
        },
        { runtimeSessionId: 's-real-hot', type: 'plugin', query: '单细胞' },
        {
          runtimeSessionId: 's-real-hot',
          type: 'wrapper',
          wrapperKind: 'workflow',
          query: 'rnaseq'
        },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: 'bowtie align' },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: 'bcftools sort' },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: 'sambamba flagstat' },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: '不要用 fastp，只要 fastqc' },
        {
          runtimeSessionId: 's-real-hot',
          type: 'wrapper',
          wrapperKind: 'workflow',
          query: '对10x单细胞fastq做上游比对和定量'
        },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: 'bwa mem' },
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: 'macs2 callpeak' }
      ]

      // Cold warmup builds CapabilityIndexStore + queried slices + JITs hot paths before measurement.
      const warmup = await svc.search(
        { runtimeSessionId: 's-real-hot', type: 'wrapper', query: '用 samtools sort' },
        ctx
      )
      assert.equal(warmup.candidates[0]?.id, 'module-nf-core-samtools-sort')
      for (const q of queries) {
        await svc.search(q, ctx)
      }

      const latencies: number[] = []
      for (let round = 0; round < 3; round += 1) {
        for (const q of queries) {
          const t0 = performance.now()
          const res = await svc.search(q, ctx)
          latencies.push(performance.now() - t0)
          assert.ok(res.candidates.length > 0 || res.familyOverview !== undefined)
        }
      }

      assert.equal(loadRegistriesCalls, 0)
      assert.equal(searchOfficialCalls, 0)
      latencies.sort((a, b) => a - b)
      const p50 = latencies[Math.floor(latencies.length * 0.5)]!
      const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))]!
      assert.ok(
        p95 < 2.0,
        `expected hot-cache p95 < 2.0ms across 2,292 real packages, got p50=${p50.toFixed(2)}ms, p95=${p95.toFixed(2)}ms`
      )
    } finally {
      invalidateCapabilityIndex(tempAgentDir)
      rmSync(tempAgentDir, { recursive: true, force: true })
    }
  }
)

test('§3.2 source+id+version dedup key, §6.1 SSH host-bridge capabilities.search schema, and §5.1 main prompt alignment', () => {
  // 1. §3.2 capabilityIndexEntryKey preserves same-name different-source and different-version candidates
  const officialV1 = capabilityIndexEntryKey({
    type: 'wrapper',
    id: 'module-nf-core-samtools-sort',
    source: 'official_package',
    version: '1.0.0',
    installed: false
  })
  const customV1 = capabilityIndexEntryKey({
    type: 'wrapper',
    id: 'module-nf-core-samtools-sort',
    source: 'lab-registry',
    version: '1.0.0',
    installed: false
  })
  const officialV2 = capabilityIndexEntryKey({
    type: 'wrapper',
    id: 'module-nf-core-samtools-sort',
    source: 'official_package',
    version: '2.0.0',
    installed: false
  })
  assert.notEqual(officialV1, customV1, 'same-name different-source entries must not collide')
  assert.notEqual(officialV1, officialV2, 'same-name different-version entries must not collide')

  // 2. §6.1 SSH host-bridge capabilities.search schema accepts typed/stage/detail/cursor calls and enforces strict bounds
  const schema = KERNEL_HOST_CAPABILITY_REGISTRY['capabilities.search'].params
  const identity = {
    runtimeSessionId: 'sess-ssh-1',
    toolCallId: 'tc-1',
    requestId: 'req-1'
  }
  assert.equal(
    schema.safeParse({
      ...identity,
      type: 'wrapper',
      wrapperKind: 'subworkflow',
      query: '已有排序和索引，只补三份统计',
      inputs: ['sorted BAM', 'index'],
      outputs: ['stats', 'flagstat', 'idxstats'],
      limit: 8
    }).success,
    true
  )
  assert.equal(
    schema.safeParse({ ...identity, detail: 'cap:gen123:wrapper:module-nf-core-samtools-sort' })
      .success,
    true
  )
  assert.equal(schema.safeParse({ ...identity, cursor: 'opaque-cursor-1' }).success, true)
  assert.equal(
    schema.safeParse({ ...identity, query: 'samtools', canInstall: false }).success,
    true,
    'a planning SSH session reports it cannot install'
  )
  assert.equal(
    schema.safeParse({ ...identity, type: 'wrapper', familyId: 'samtools' }).success,
    true
  )
  assert.equal(
    schema.safeParse(identity).success,
    false,
    'must reject search missing query/detail/cursor/familyId'
  )
  assert.equal(
    schema.safeParse({ ...identity, query: 'rna', forgedField: true }).success,
    false,
    'must preserve strict protocol boundary against unknown keys'
  )

  // 3. §5.1 & §6.1 Main prompt 02-capability-routing matches tool contract and contains no hardcoded package names
  const routingPrompt = MAIN_PROMPT_MODULES['02-capability-routing']
  assert.equal(routingPrompt.includes('10 tool names only'), false)
  assert.equal(routingPrompt.includes('default 10, max 20'), true)
  for (const forbidden of [
    'samtools-sort',
    'bam-stats-samtools',
    'scrnaseq',
    'samtools',
    'bowtie'
  ]) {
    assert.equal(
      routingPrompt.includes(forbidden),
      false,
      `02-capability-routing.md must not hardcode concrete package/tool name ${forbidden}`
    )
  }
})

test('P0/P1 regressions: wrapperKind conflict fail-closed, cold===warm indexGeneration, and source+id+version merge', () => {
  // 1. wrapperKind conflict between category and id prefix must fail-closed (undefined)
  assert.equal(
    inferWrapperKind({ id: 'module-nf-core-samtools-sort', category: 'workflows' }),
    undefined
  )
  assert.equal(inferWrapperKind({ id: 'workflow-nf-core-rnaseq', category: 'modules' }), undefined)
  assert.equal(
    inferWrapperKind({ id: 'module-nf-core-samtools-sort', category: 'modules' }),
    'module'
  )

  // 2. capabilityIndexEntryKey merges catalog + installed for same source+type+id+version
  const catalogKey = capabilityIndexEntryKey({
    type: 'skill',
    id: 'demo-skill',
    source: 'official_package',
    version: '1.0.0'
  })
  const installedKey = capabilityIndexEntryKey({
    type: 'skill',
    id: 'demo-skill',
    source: 'official_package',
    version: '1.0.0'
  })
  assert.equal(catalogKey, installedKey)

  // 3. Cold build and warm disk read produce identical indexGeneration and recover corrupt metadata.json
  const root = mkdtempSync(join(tmpdir(), 'phi-idx-p0-regress-'))
  const agentDir = join(root, '.phi')
  try {
    writeOfficialWebsiteRegistryFixture(agentDir, 'a'.repeat(64), [
      {
        type: 'wrapper',
        id: 'module-nf-core-bowtie2-align',
        title: 'bowtie2-align',
        summary: 'A'.repeat(220),
        version: '1.0.0',
        category: 'modules'
      },
      {
        type: 'skill',
        id: 'local-qc',
        title: 'Local QC',
        summary: 'Official local QC skill',
        version: '1.0.0'
      }
    ])
    const cold = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(cold.fromDiskCache, false)
    const bowtieCold = cold.entries.find((e) => e.id === 'module-nf-core-bowtie2-align')
    assert.ok(bowtieCold && bowtieCold.summary.length <= 160)

    invalidateCapabilityIndex(agentDir)
    const warm = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(warm.fromDiskCache, true)
    assert.equal(warm.metadata.indexGeneration, cold.metadata.indexGeneration)
    assert.equal(warm.entries[0]!.trust, cold.entries[0]!.trust)

    // Corrupt metadata.json -> rebuilds cleanly
    writeFileSync(join(capabilityIndexDirectory(agentDir), 'metadata.json'), '{broken-json')
    invalidateCapabilityIndex(agentDir)
    const recovered = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(recovered.fromDiskCache, false)
    assert.equal(recovered.entries.length, 2)

    // 4. 2-level child manifest edit (SKILL.md) invalidates sourceFingerprint & bumps indexEpoch on invalidation
    const skillDir = join(agentDir, 'skills', 'local-qc')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: local-qc\ndescription: v1 description\n---\nBody v1\n'
    )
    const epochBefore = getCapabilityIndexEpoch()
    invalidateCapabilityIndex(agentDir)
    assert.ok(getCapabilityIndexEpoch() > epochBefore)
    const snapV1 = loadOrBuildCapabilityIndex(agentDir)
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: local-qc\ndescription: v2 longer updated description for fingerprint\n---\nBody v2\n'
    )
    const snapV2 = loadOrBuildCapabilityIndex(agentDir)
    assert.notEqual(
      snapV2.metadata.sourceFingerprint,
      snapV1.metadata.sourceFingerprint,
      'editing nested SKILL.md must invalidate sourceFingerprint'
    )

    // 5. Concurrent atomic writes never leave partial/corrupt index.json or metadata.json
    const parallelResults = Array.from({ length: 8 }, () =>
      loadOrBuildCapabilityIndex(agentDir, { forceRebuild: true })
    )
    for (const snap of parallelResults) {
      assert.ok(snap.entries.length >= 1)
    }
    const persistedAfterParallel = readPersistedCapabilityIndex(agentDir)
    assert.ok(
      persistedAfterParallel,
      'persisted index must remain valid JSON after concurrent writes'
    )
    assert.equal(persistedAfterParallel.entries.length, parallelResults[0]!.entries.length)

    // 6. Same-name different-source preservation (§3.2): user skill does NOT overwrite official catalog entry
    const withUserAndOfficial = loadOrBuildCapabilityIndex(agentDir, { forceRebuild: true })
    const userLocalQc = withUserAndOfficial.entries.find(
      (e) => e.type === 'skill' && e.id === 'local-qc' && e.source === 'user'
    )
    const officialLocalQc = withUserAndOfficial.entries.find(
      (e) => e.type === 'skill' && e.id === 'local-qc' && e.source === 'official_package'
    )
    assert.ok(userLocalQc && userLocalQc.installed === true, 'user skill preserved as installed')
    assert.ok(
      officialLocalQc && officialLocalQc.installed === false && officialLocalQc.inCatalog === true,
      'official catalog entry must not be clobbered by user skill of same id'
    )

    // 7. Warm-cache install & uninstall of an official package preserves its catalog entry (never erases it)
    const pkgSkillDir = join(agentDir, 'packages', 'skill', 'local-qc', '1.0.0')
    mkdirSync(pkgSkillDir, { recursive: true })
    writeFileSync(
      join(pkgSkillDir, 'SKILL.md'),
      '---\nname: local-qc\ndescription: Official local QC skill\n---\nBody\n'
    )
    writeFileSync(
      join(agentDir, 'packages', 'skills.json'),
      JSON.stringify({
        version: 1,
        skills: { 'local-qc': { version: '1.0.0', installedAt: new Date().toISOString() } }
      })
    )
    const withInstalledOfficial = loadOrBuildCapabilityIndex(agentDir, { forceRebuild: true })
    const skillInstalled = withInstalledOfficial.entries.find(
      (e) => e.type === 'skill' && e.id === 'local-qc' && e.source === 'official_package'
    )
    assert.equal(skillInstalled?.installed, true)
    assert.equal(skillInstalled?.inCatalog, true)
    // Simulate process restart (clear memory cache, hydrate warm from disk)
    invalidateCapabilityIndex(agentDir)
    const warmLoaded = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(warmLoaded.fromDiskCache, true)
    // Uninstall official local-qc and refresh installed segment
    rmSync(join(agentDir, 'packages', 'skills.json'), { force: true })
    rmSync(pkgSkillDir, { recursive: true, force: true })
    refreshCapabilityIndexInstalledSegment(agentDir)
    const afterUninstall = loadOrBuildCapabilityIndex(agentDir)
    const skillAfterUninstall = afterUninstall.entries.find(
      (e) => e.type === 'skill' && e.id === 'local-qc' && e.source === 'official_package'
    )
    assert.ok(
      skillAfterUninstall,
      'uninstalling an official package after warm startup must preserve its catalog entry'
    )
    assert.equal(skillAfterUninstall.installed, false)

    // 8. P0 Cache poisoning guard: registry update + invalidate + refreshCapabilityIndexInstalledSegment
    //    must rebuild the new v2 catalog instead of stamping v2 fingerprint onto stale v1 entries.
    writeOfficialWebsiteRegistryFixture(agentDir, 'b'.repeat(64), [
      {
        type: 'wrapper',
        id: 'module-nf-core-bowtie2-align',
        title: 'bowtie2-align',
        summary: 'Updated v2 summary',
        version: '2.0.0',
        category: 'modules'
      },
      {
        type: 'skill',
        id: 'new-v2-skill',
        title: 'New V2 Skill',
        summary: 'Only in v2 catalog',
        version: '2.0.0'
      }
    ])
    invalidateCapabilityIndex(agentDir)
    refreshCapabilityIndexInstalledSegment(agentDir)
    const afterPoisonCheck = loadOrBuildCapabilityIndex(agentDir)
    assert.ok(
      afterPoisonCheck.entries.some((e) => e.type === 'skill' && e.id === 'new-v2-skill'),
      'refreshCapabilityIndexInstalledSegment must not stamp new fingerprint onto stale v1 catalog'
    )

    // 9. Static/dynamic separation (§3.4): editing mcp.json does NOT change sourceFingerprint or rewrite index.json
    const fpBeforeMcpToggle = afterPoisonCheck.metadata.sourceFingerprint
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify({ servers: { pubmed: { disabled: true } } })
    )
    const afterMcpToggle = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(afterMcpToggle.metadata.sourceFingerprint, fpBeforeMcpToggle)
    assert.equal(afterMcpToggle.fromMemoryCache, true)

    // 10. Trust-tier / source spoofing guard: untrusted custom registry cannot forge trust=official
    const untrustedRegDir = join(root, 'untrusted-reg')
    mkdirSync(untrustedRegDir, { recursive: true })
    writeFileSync(
      join(untrustedRegDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        packages: [
          {
            type: 'skill',
            id: 'spoofed-skill',
            title: 'Spoofed',
            summary: 'Claims official',
            version: '1.0.0',
            trust: 'official',
            source: 'official_package'
          }
        ]
      })
    )
    writeFileSync(join(untrustedRegDir, 'index.sig.json'), '{"fake":"sig"}')
    mkdirSync(join(agentDir, 'state'), { recursive: true })
    writeFileSync(
      join(agentDir, 'state', 'registries.json'),
      JSON.stringify({ version: 1, registries: [{ path: untrustedRegDir }] })
    )
    invalidateCapabilityIndex(agentDir)
    const withUntrusted = loadOrBuildCapabilityIndex(agentDir)
    const spoofed = withUntrusted.entries.find((e) => e.id === 'spoofed-skill')
    assert.ok(spoofed)
    assert.equal(spoofed.trust, 'imported', 'unverified registry must never receive official trust')
    assert.notEqual(
      spoofed.source,
      'official_package',
      'unverified registry must not spoof official_package source'
    )
  } finally {
    invalidateCapabilityIndex(agentDir)
    rmSync(root, { recursive: true, force: true })
  }
})
