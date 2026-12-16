import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildCapabilityCatalogSnapshot } from '../src/main/agent/engine/in-process/capability-prerouter'
import {
  CAPABILITY_INDEX_SCHEMA_VERSION,
  capabilityIndexDirectory,
  inferModuleFamilyAndOperation,
  inferWrapperKind,
  invalidateCapabilityIndex,
  loadOrBuildCapabilityIndex,
  readPersistedCapabilityIndex,
  removeCapabilityIndexEntries,
  upsertCapabilityIndexEntries
} from '../src/main/agent/packages/capability-index-store'

function writeOfficialWebsiteRegistryFixture(
  agentDir: string,
  generation: string,
  packages: readonly Record<string, unknown>[]
): void {
  const root = join(agentDir, 'cache', 'registries', 'phi-packages-website')
  const genDir = join(root, 'generations', generation)
  mkdirSync(genDir, { recursive: true })
  writeFileSync(
    join(root, 'current.json'),
    JSON.stringify({ version: 2, generation }),
    'utf8'
  )
  writeFileSync(
    join(genDir, 'index.json'),
    JSON.stringify({ schemaVersion: 1, packages }),
    'utf8'
  )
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

test('CapabilityIndexStore supports incremental upsert/remove and preserves compound module families', () => {
  assert.equal(inferWrapperKind({ id: 'module-nf-core-bowtie2-align', category: 'modules' }), 'module')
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
  assert.deepEqual(inferModuleFamilyAndOperation('module-nf-core-cellranger-arc-mkfastq', 'module'), {
    familyId: 'cellranger-arc',
    primaryTool: 'cellranger-arc',
    operation: 'mkfastq'
  })
  assert.deepEqual(inferModuleFamilyAndOperation('module-nf-core-fastqc', 'module'), {
    familyId: 'fastqc',
    primaryTool: 'fastqc'
  })

  const agentDir = mkdtempSync(join(tmpdir(), 'phi-cap-index-inc-'))
  try {
    const initial = loadOrBuildCapabilityIndex(agentDir)
    assert.equal(initial.entries.length, 0)

    const afterUpsert = upsertCapabilityIndexEntries(agentDir, [
      {
        id: 'samtools-sort',
        type: 'wrapper',
        name: 'samtools sort',
        summary: 'Sort BAM by coordinate',
        source: 'official_package',
        installed: true,
        wrapperKind: 'module',
        familyId: 'samtools',
        primaryTool: 'samtools',
        operation: 'sort'
      }
    ])
    assert.equal(afterUpsert.entries.length, 1)
    assert.equal(afterUpsert.metadata.counts.module, 1)

    const snap = buildCapabilityCatalogSnapshot(agentDir)
    assert.equal(snap.installedWrappers.length, 1)
    assert.equal(snap.installedWrappers[0].id, 'samtools-sort')
    assert.equal(snap.installedWrappers[0].wrapperKind, 'module')
    assert.equal(snap.installedWrappers[0].familyId, 'samtools')

    const afterRemove = removeCapabilityIndexEntries(agentDir, [
      { id: 'samtools-sort', type: 'wrapper', source: 'official_package', installed: true }
    ])
    assert.equal(afterRemove.entries.length, 0)
  } finally {
    invalidateCapabilityIndex(agentDir)
    rmSync(agentDir, { recursive: true, force: true })
  }
})
