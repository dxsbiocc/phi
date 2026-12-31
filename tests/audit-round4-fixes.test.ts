import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  getRememberedDirectoryListing,
  invalidateDirectoryCacheForSubtree,
  rememberDirectoryListing
} from '../src/renderer/src/features/file-preview/lib/fileTreeDirectoryCache'
import {
  handleFromRecord,
  resolveEnvironmentPrefix,
  type EnvironmentRecord
} from '../src/main/agent/remote-runtime/environment-record'
import type { RemoteRuntimeWorkspace } from '../src/main/agent/remote-runtime/types'
import {
  computeNextSubagentBinding,
  splitCrossEcosystemSshBinding
} from '../src/main/agent/engine/phi-extension/lib/eval-env-guard'
import { extractNormalizedSpecName, specsSatisfied } from '../src/main/agent/envs/spec-satisfaction'
import { enforceGroupedL0Budget } from '../src/main/agent/engine/phi-extension/lib/capabilities-block-budget'
import {
  CAPABILITY_INDEX_SCHEMA_VERSION,
  capabilityIndexDirectory,
  readPersistedCapabilityIndex
} from '../src/main/agent/packages/capability-index-store'
import { installedEnablementFingerprint } from '../src/main/agent/packages/capability-service-helpers'
import { setEnabled } from '../src/main/agent/enablement'
import {
  liveResourceBlock,
  toCatalogEntriesFromSnapshot
} from '../src/main/agent/engine/in-process/live-resource-prompt'
import { listParsedEnvironmentMarkers } from '../src/main/agent/remote-runtime/superset-reuse'

test('fileTreeDirectoryCache isolates identical paths across remote host scopes', () => {
  const listingA = {
    path: '/',
    entries: [{ name: 'host-a', path: '/host-a', kind: 'directory' as const }]
  }
  const listingB = {
    path: '/',
    entries: [{ name: 'host-b', path: '/host-b', kind: 'directory' as const }]
  }
  rememberDirectoryListing('/', listingA, 'remote-project:host-a')
  rememberDirectoryListing('/', listingB, 'remote-project:host-b')

  assert.equal(
    getRememberedDirectoryListing('/', 'remote-project:host-a')?.listing.entries[0]?.name,
    'host-a'
  )
  assert.equal(
    getRememberedDirectoryListing('/', 'remote-project:host-b')?.listing.entries[0]?.name,
    'host-b'
  )

  invalidateDirectoryCacheForSubtree('/', 'remote-project:host-a')
  assert.equal(getRememberedDirectoryListing('/', 'remote-project:host-a'), undefined)
  assert.equal(
    getRememberedDirectoryListing('/', 'remote-project:host-b')?.listing.entries[0]?.name,
    'host-b'
  )
  invalidateDirectoryCacheForSubtree('/', 'remote-project:host-b')
})

test('resolveEnvironmentPrefix preserves allowlisted sharedEnvRoots prefix and rejects untrusted paths', () => {
  const envId = 'a'.repeat(64)
  const workspace = {
    runtimeRoot: '/home/alice/.phi-runtime',
    projectRoot: '/home/alice/proj',
    sharedEnvRoots: ['/shared/lab/phi-runtime']
  } as unknown as RemoteRuntimeWorkspace

  const sharedRecord: EnvironmentRecord = {
    schemaVersion: 1,
    ref: 'phi:bio-r@1',
    envId,
    name: 'bio-r',
    packages: ['r-base'],
    channels: ['conda-forge'],
    added: [],
    prefix: `/shared/lab/phi-runtime/envs/${envId}`
  }
  assert.equal(
    resolveEnvironmentPrefix(workspace, sharedRecord),
    `/shared/lab/phi-runtime/envs/${envId}`
  )
  assert.equal(
    handleFromRecord(workspace, sharedRecord).prefix,
    `/shared/lab/phi-runtime/envs/${envId}`
  )

  const untrustedRecord: EnvironmentRecord = {
    ...sharedRecord,
    prefix: `/tmp/evil/envs/${envId}`
  }
  assert.equal(
    resolveEnvironmentPrefix(workspace, untrustedRecord),
    `/home/alice/.phi-runtime/envs/${envId}`
  )
})

test('SSH subagent preserves both ecosystems and prevents stale R bin shadowing after cross-ecosystem inheritance', () => {
  const inheritedMerged = {
    ref: 'project:py1',
    variables: {
      VIRTUAL_ENV: '/opt/py1/venv',
      CONDA_PREFIX: '/opt/r1',
      PHI_ENV_RUNTIME: 'python',
      PATH: '/opt/py1/venv/bin:/opt/r1/bin:/usr/bin:/bin'
    }
  }

  // Case 1: Subagent extends Python -> R ecosystem must be preserved
  const bindingsForPy = splitCrossEcosystemSshBinding(inheritedMerged)
  const py2 = {
    ref: 'project:py2',
    variables: {
      VIRTUAL_ENV: '/opt/py2/venv',
      PHI_ENV_RUNTIME: 'python',
      PATH: '/opt/py2/venv/bin:/usr/bin:/bin'
    }
  }
  const stepPy = computeNextSubagentBinding({
    next: py2,
    current: inheritedMerged,
    initiallyBound: true,
    owningPluginId: undefined,
    executionHost: 'ssh',
    sshBindings: bindingsForPy
  })
  assert.equal(stepPy.binding?.variables.VIRTUAL_ENV, '/opt/py2/venv')
  assert.equal(stepPy.binding?.variables.CONDA_PREFIX, '/opt/r1')
  assert.ok(stepPy.binding?.variables.PATH.includes('/opt/r1/bin'))

  // Case 2: Subagent extends R -> new r2/bin must NOT be shadowed by stale r1/bin
  const bindingsForR = splitCrossEcosystemSshBinding(inheritedMerged)
  const r2 = {
    ref: 'project:r2',
    variables: {
      CONDA_PREFIX: '/opt/r2',
      PHI_ENV_RUNTIME: 'r',
      PATH: '/opt/r2/bin:/usr/bin:/bin'
    }
  }
  const stepR = computeNextSubagentBinding({
    next: r2,
    current: inheritedMerged,
    initiallyBound: true,
    owningPluginId: undefined,
    executionHost: 'ssh',
    sshBindings: bindingsForR
  })
  assert.equal(stepR.binding?.variables.CONDA_PREFIX, '/opt/r2')
  assert.equal(stepR.binding?.variables.VIRTUAL_ENV, '/opt/py1/venv')
  const bins = (stepR.binding?.variables.PATH ?? '').split(':')
  assert.ok(bins.includes('/opt/r2/bin'))
  assert.ok(!bins.includes('/opt/r1/bin'), `stale r1/bin leaked into PATH: ${bins.join(':')}`)
})

test('spec-satisfaction handles subdir/URL channels consistently on cold and hot paths and rejects NaN neq', () => {
  assert.equal(extractNormalizedSpecName('conda-forge/linux-64::r-dplyr>=1.1'), 'r-dplyr')
  assert.equal(
    extractNormalizedSpecName('https://conda.anaconda.org/conda-forge::r-dplyr=1.1'),
    'r-dplyr'
  )

  const available = ['conda-forge/linux-64::r-dplyr>=1.1']
  // Cold path (1st call) and hot WeakMap path (2nd call) must agree
  assert.equal(specsSatisfied(['r-dplyr'], available), true)
  assert.equal(specsSatisfied(['r-dplyr'], available), true)

  // Non-numeric GitHub ref must not satisfy != version constraint
  assert.equal(
    specsSatisfied(['r-foo!=1.0'], [], {
      installedRPackages: new Set(['foo']),
      installedRPackageVersions: new Map([['foo', 'main']])
    }),
    false
  )
})

test('enforceGroupedL0Budget never inflates tiny foldable sections beyond original byte size', () => {
  const largeLines = Array.from({ length: 40 }, (_, i) => `tool-${i} — ${'x'.repeat(60)}`)
  const tinySection = {
    header: '[Plugins · installable]',
    lines: ['bio — Bio'],
    compactNames: ['bio'],
    foldable: true,
    searchType: 'plugin' as const
  }
  const largeSection = {
    header: '[Skills · installable]',
    lines: largeLines,
    compactNames: largeLines.map((_, i) => `tool-${i}`),
    foldable: true,
    searchType: 'skill' as const
  }
  const rendered = enforceGroupedL0Budget([largeSection, tinySection], 1200)
  assert.ok(
    rendered.includes('[Plugins · installable]\nbio — Bio'),
    `tiny section should not be inflated: ${rendered}`
  )
})

test('readPersistedCapabilityIndex preserves authUrl for api-key MCP connectors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-cap-idx-'))
  try {
    const idxDir = capabilityIndexDirectory(dir)
    mkdirSync(idxDir, { recursive: true })
    writeFileSync(
      join(idxDir, 'metadata.json'),
      JSON.stringify({
        schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION,
        indexGeneration: 'gen1',
        sourceFingerprint: 'fp-1',
        status: 'complete',
        builtAt: new Date().toISOString()
      })
    )
    writeFileSync(
      join(idxDir, 'index.json'),
      JSON.stringify({
        schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION,
        indexGeneration: 'gen1',
        entries: [
          {
            id: 'mcp:pubmed',
            type: 'mcp',
            name: 'PubMed',
            summary: 'PubMed search',
            source: 'official_package',
            installed: false,
            authKind: 'api-key',
            authUrl: 'https://mcp.example.com/pubmed'
          }
        ]
      })
    )
    const loaded = readPersistedCapabilityIndex(dir)
    assert.ok(loaded)
    assert.equal(loaded.entries[0]?.authKind, 'api-key')
    assert.equal(loaded.entries[0]?.authUrl, 'https://mcp.example.com/pubmed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('installedEnablementFingerprint changes when a package is disabled via enablement', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-enable-fp-'))
  try {
    const installed = [
      {
        type: 'skill' as const,
        id: 'demo-skill',
        version: '1.0.0',
        dir: join(agentDir, 'skills', 'demo-skill'),
        registry: 'official',
        trust: 'official' as const,
        installedAt: '2026-01-01T00:00:00Z'
      }
    ]
    const before = installedEnablementFingerprint(installed, agentDir)
    setEnabled('skill:demo-skill', false, { agentDir })
    const after = installedEnablementFingerprint(installed, agentDir)
    assert.notEqual(before, after)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('specialist-only attachTo skills do not leak into main live resource prompt or catalog when specialist is unloaded', () => {
  const snapshot = {
    phiAgents: [],
    skills: [
      { name: 'main-skill', description: 'Main skill', attachTo: ['main'] },
      { name: 'viz-only-skill', description: 'Viz skill', attachTo: ['Visualization'] }
    ]
  }
  const loader = { getAgentsFiles: () => ({ agentsFiles: [] }) } as never
  const block = liveResourceBlock(loader, snapshot as never, true)
  assert.match(block, /main-skill/)
  assert.doesNotMatch(block, /viz-only-skill/)

  const entries = toCatalogEntriesFromSnapshot(snapshot, undefined, snapshot.skills)
  const skillIds = entries.filter((e) => e.ref.kind === 'skill').map((e) => e.ref.id)
  assert.deepEqual(skillIds, ['main-skill'])
})

test('listParsedEnvironmentMarkers scans sharedEnvRoots and preserves allowlisted shared prefix', async () => {
  const envId = 'b'.repeat(64)
  const sharedMarker: EnvironmentRecord = {
    ref: `project:remote-${envId.slice(0, 16)}`,
    envId,
    name: `remote-${envId.slice(0, 16)}`,
    prefix: `/shared/phi-runtime/envs/${envId}`,
    baseRef: 'phi/python/base',
    packages: ['python=3.11', 'numpy'],
    channels: ['conda-forge'],
    added: ['numpy']
  }
  let capturedScript = ''
  const workspace = {
    runtimeRoot: '/home/u/.phi/runtime',
    sharedEnvRoots: ['/shared/phi-runtime'],
    execWithInput: async (script: string) => {
      capturedScript = script
      return {
        code: 0,
        stdout: `MARKER:${Buffer.from(JSON.stringify(sharedMarker), 'utf8').toString('base64')}\n`,
        stderr: ''
      }
    }
  } as unknown as RemoteRuntimeWorkspace

  const records = await listParsedEnvironmentMarkers(workspace, new AbortController().signal)
  assert.match(capturedScript, /\/shared\/phi-runtime\/envs/)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.prefix, `/shared/phi-runtime/envs/${envId}`)
})
