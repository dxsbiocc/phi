import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'

import { findReusableEnvironment } from '../src/main/agent/content/env-request-reuse'
import { describeEnvironment } from '../src/main/agent/content/environment-refs'
import { buildSkillRunTool } from '../src/main/agent/content/skill-tools'
import { bm25TermFrequencyScore } from '../src/main/agent/engine/phi-extension/lib/bm25-core'
import { ManagedEnvShimController } from '../src/main/agent/engine/phi-extension/lib/managed-env-shims'
import {
  computeNextSubagentBinding,
  resolveSubagentEcosystemRef
} from '../src/main/agent/engine/phi-extension/lib/eval-env-guard'
import { localCranFallbackTransport } from '../src/main/agent/envs/cran-local-transport'
import {
  buildWithCranFallback,
  type CranFallbackTransport
} from '../src/main/agent/envs/cran-source-fallback'
import { writeProjectEnvironment } from '../src/main/agent/envs/project-environments'
import {
  findCranEntryForCondaName,
  isValidCranPackageName,
  parseCranPackagesIndex,
  type CranPackageEntry
} from '../src/main/agent/envs/r-cran-closure'
import { compileSpecRequirement, specsSatisfied } from '../src/main/agent/envs/spec-satisfaction'
import {
  analyzePreparedCapabilityMatch,
  createCapabilitySearchIndex,
  prepareCapabilityQuery,
  scoreCapabilityMatch,
  searchCapabilityIndex,
  warmCapabilitySearchIndex,
  type CapabilityMatchEntry
} from '../src/main/agent/packages/capability-matcher'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import {
  classifyRemoteBuildFailure,
  RemoteBuildFailureError
} from '../src/main/agent/remote-runtime/build-failure-diagnostics'
import {
  buildCranIndexQueryScript,
  missingCondaSpecsOf
} from '../src/main/agent/remote-runtime/cran-fallback'
import {
  environmentDigest,
  type EnvironmentRecord
} from '../src/main/agent/remote-runtime/environment-record'
import { selectBestSupersetRecord } from '../src/main/agent/remote-runtime/superset-reuse'
import {
  createFileTreeMeasuredVirtualWindowIndex,
  createFileTreeVirtualRowOrder
} from '../src/renderer/src/lib/fileTreeVirtualization'

function missingError(specs: string[]): RemoteBuildFailureError {
  const text = [
    'error    libmamba Could not solve for environment specs',
    ...specs.map(
      (spec) => `    └─ ${spec} =* * does not exist (perhaps a typo or a missing channel).`
    )
  ].join('\n')
  return new RemoteBuildFailureError(text, classifyRemoteBuildFailure(text, 'conda'))
}

test('CRAN fallback rejects invalid non-R names cleanly, preserves multi-bound constraints, and skips baseSourcePackages across promote rounds', async () => {
  assert.equal(isValidCranPackageName('omicwas'), true)
  assert.equal(isValidCranPackageName('data.table'), true)
  assert.equal(isValidCranPackageName('x'), true)
  assert.equal(isValidCranPackageName('umap-learn'), false)
  assert.equal(isValidCranPackageName('foo_bar'), false)
  assert.equal(isValidCranPackageName('trailing.'), false)
  assert.throws(() => buildCranIndexQueryScript('/srv/phi', ['umap-learn']), /invalid CRAN package/)

  let queryCalls = 0
  const transport: CranFallbackTransport = {
    queryIndex: async (names) => {
      queryCalls += 1
      for (const name of names) {
        assert.equal(isValidCranPackageName(name), true, `unexpected invalid CRAN query: ${name}`)
      }
      return [
        'Package: omicwas',
        'Version: 0.8.0',
        'Imports: Rcpp, prevcran',
        'NeedsCompilation: no',
        ''
      ].join('\n')
    },
    fetchArchiveSha256: async () => 'c'.repeat(64)
  }

  // 1. Hyphenated typo (`r-umap-learn`) fails gracefully without crashing transport.queryIndex
  await assert.rejects(
    () =>
      buildWithCranFallback({
        requestedPackages: ['r-umap-learn'],
        transport,
        signal: new AbortController().signal,
        missingSpecsOf: missingCondaSpecsOf,
        confirmExtraSource: async () => true,
        build: async () => {
          throw missingError(['r-umap-learn'])
        }
      }),
    /r-umap-learn is not on conda-forge\/bioconda and not in the current CRAN index/
  )
  assert.equal(queryCalls, 0, 'invalid CRAN syntax must never issue network/SSH index queries')

  // 2. Multi-clause bounds on same package (`r-rcpp>=1.0`, `r-rcpp<2.0`) + baseSourcePackages (`prevcran`)
  const seenAttempts: string[][] = []
  const outcome = await buildWithCranFallback({
    requestedPackages: ['r-rcpp>=1.0', 'r-rcpp<2.0', 'r-prevcran>=1.0', 'r-omicwas'],
    baseSourcePackages: [
      { language: 'r', name: 'prevcran', source: 'cran', ref: '1.2.0', sha256: 'd'.repeat(64) }
    ],
    transport,
    signal: new AbortController().signal,
    missingSpecsOf: missingCondaSpecsOf,
    confirmExtraSource: async () => true,
    build: async (attempt) => {
      seenAttempts.push([...attempt.packages])
      if (attempt.packages.includes('r-omicwas')) throw missingError(['r-omicwas'])
      return attempt
    }
  })

  assert.equal(outcome.kind, 'built')
  assert.deepEqual(seenAttempts[0], ['r-rcpp>=1.0', 'r-rcpp<2.0', 'r-omicwas'])
  assert.deepEqual(seenAttempts[1], ['r-rcpp>=1.0', 'r-rcpp<2.0'])

  // 3. In-place Map replacement at identical size invalidates WeakMap lower-case lookup cache
  const mutableIndex = parseCranPackagesIndex('Package: omicwas\nVersion: 0.7.0\n')
  assert.equal(findCranEntryForCondaName(mutableIndex, 'r-omicwas')?.version, '0.7.0')
  const updatedEntry: CranPackageEntry = {
    name: 'omicwas',
    version: '0.8.1',
    dependencies: [],
    needsCompilation: false
  }
  mutableIndex.set('omicwas', updatedEntry)
  assert.equal(findCranEntryForCondaName(mutableIndex, 'r-omicwas')?.version, '0.8.1')
})

test('classifyRemoteBuildFailure excludes log-level tokens and extracts all multi-line missing specs', () => {
  const diag = classifyRemoteBuildFailure(
    [
      'error libmamba target does not exist in cache metadata',
      'warning libmamba mirror shard does not exist locally',
      'nothing provides requested r-pkg-alpha',
      'nothing provides requested r-pkg-beta',
      'could not find package r-pkg-gamma'
    ].join('\n'),
    'conda'
  )
  assert.equal(diag.category, 'package_not_found')
  assert.deepEqual(diag.offendingSpecs, ['r-pkg-alpha', 'r-pkg-beta', 'r-pkg-gamma'])
})

test('spec-satisfaction enforces sound interval/singleton version entailment without under-constrained false positives', () => {
  assert.equal(specsSatisfied(['r-seurat>=5.0,<6.0'], ['r-seurat==5.1.2']), true)
  assert.equal(specsSatisfied(['r-seurat=5.1.*'], ['r-seurat==5.1.2']), true)
  assert.equal(specsSatisfied(['r-seurat~=5.1.0'], ['r-seurat==5.1.2']), true)
  assert.equal(specsSatisfied(['r-seurat!=5.0.0'], ['r-seurat==5.1.2']), true)
  assert.equal(specsSatisfied(['r-seurat>=5.2.0'], ['r-seurat==5.1.2']), false)

  assert.equal(specsSatisfied(['r-seurat>=5.1,<5.2'], ['r-seurat=5.1.2']), true)
  assert.equal(specsSatisfied(['r-seurat=5.1.*'], ['r-seurat=5.1.2']), true)
  assert.equal(specsSatisfied(['r-seurat~=5.1.0'], ['r-seurat=5.1.2']), true)
  assert.equal(specsSatisfied(['r-seurat!=5.1.0'], ['r-seurat=5.1.2']), true)
  assert.equal(specsSatisfied(['r-seurat==5.1.2'], ['r-seurat=5.1.2']), false)

  // Broader prefix `=5.1` (`[5.1.0, 5.2.0)`) must NEVER falsely entail narrower pins/bounds
  assert.equal(specsSatisfied(['r-seurat>=5.0,<5.2'], ['r-seurat=5.1']), true)
  assert.equal(specsSatisfied(['r-seurat>=5.1.2'], ['r-seurat=5.1']), false)
  assert.equal(specsSatisfied(['r-seurat=5.1.0'], ['r-seurat=5.1']), false)
  assert.equal(specsSatisfied(['r-seurat<5.1.5'], ['r-seurat=5.1']), false)
  assert.equal(specsSatisfied(['r-seurat!=5.1.3'], ['r-seurat=5.1']), false)
})

test('findReusableEnvironment filters by isEligible before selecting smallest sibling and selectBestSupersetRecord skips tampered top marker', () => {
  const projectDir = mkdtempSync(join(tmpdir(), 'phi-reuse-eligible-'))
  try {
    const lockText = readFileSync(
      join(process.cwd(), 'tests/fixtures/envs/minimal/locks/darwin-arm64.txt'),
      'utf8'
    )

    writeProjectEnvironment(projectDir, {
      name: 'r-base0',
      spec: { name: 'r-base0', channels: ['conda-forge', 'bioconda'], dependencies: ['r-base'] },
      lockText,
      platform: 'darwin-arm64'
    })
    writeProjectEnvironment(projectDir, {
      name: 'r-base0-x1',
      spec: {
        name: 'r-base0-x1',
        channels: ['conda-forge', 'bioconda'],
        dependencies: ['r-base', 'r-wgcna']
      },
      lockText,
      platform: 'darwin-arm64'
    })
    writeProjectEnvironment(projectDir, {
      name: 'r-base0-x2',
      spec: {
        name: 'r-base0-x2',
        channels: ['conda-forge', 'bioconda'],
        dependencies: ['r-base', 'r-wgcna', 'r-ggplot2']
      },
      lockText,
      platform: 'darwin-arm64'
    })

    const baseDesc = describeEnvironment('project:r-base0', {
      projectDir,
      platform: 'darwin-arm64'
    })
    const chosen = findReusableEnvironment(projectDir, baseDesc, ['r-wgcna'], {
      platform: 'darwin-arm64',
      isEligible: (desc) => desc.ref === 'project:r-base0-x2'
    })
    assert.equal(chosen?.ref, 'project:r-base0-x2')
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
  }

  const channels = ['conda-forge', 'bioconda']
  const tamperedSmall: EnvironmentRecord = {
    baseRef: 'phi:r@1',
    ref: 'project:remote-tampered',
    envId: 'f'.repeat(64),
    name: 'remote-tampered',
    prefix: '/srv/phi/envs/tampered',
    packages: ['r-base', 'r-wgcna'],
    channels,
    added: ['r-wgcna']
  }
  const validPkgs = ['r-base', 'r-wgcna', 'r-dplyr']
  const validId = environmentDigest(validPkgs, channels)
  const validLarger: EnvironmentRecord = {
    baseRef: 'phi:r@1',
    ref: `project:remote-${validId.slice(0, 16)}`,
    envId: validId,
    name: `remote-${validId.slice(0, 16)}`,
    prefix: `/srv/phi/envs/${validId}`,
    packages: validPkgs,
    channels,
    added: ['r-wgcna', 'r-dplyr']
  }
  const target: EnvironmentRecord = {
    baseRef: 'phi:r@1',
    ref: 'project:remote-target',
    envId: 'a'.repeat(64),
    name: 'remote-target',
    prefix: '/srv/phi/envs/target',
    packages: ['r-base', 'r-wgcna'],
    channels,
    added: ['r-wgcna']
  }
  assert.equal(selectBestSupersetRecord([tamperedSmall, validLarger], target)?.envId, validId)

  // Warm inverted-catalog CRAN sourcePackages parity + in-place candidate array mutation safety
  const cranSource = [
    {
      language: 'r' as const,
      name: 'omicwas',
      source: 'cran' as const,
      ref: '0.8.0',
      sha256: 'e'.repeat(64)
    }
  ]
  const cranCandId = environmentDigest(['r-base'], channels, cranSource)
  const cranCand: EnvironmentRecord = {
    baseRef: 'phi:r@1',
    ref: `project:remote-${cranCandId.slice(0, 16)}`,
    envId: cranCandId,
    name: `remote-${cranCandId.slice(0, 16)}`,
    prefix: `/srv/phi/envs/${cranCandId}`,
    packages: ['r-base'],
    channels,
    added: [],
    sourcePackages: cranSource
  }
  const cranTarget: EnvironmentRecord = {
    baseRef: 'phi:r@1',
    ref: 'project:remote-cran-target',
    envId: 'b'.repeat(64),
    name: 'remote-cran-target',
    prefix: '/srv/phi/envs/cran-target',
    packages: ['r-base', 'r-omicwas>=0.8.0'],
    channels,
    added: ['r-omicwas>=0.8.0']
  }
  const mutablePool: EnvironmentRecord[] = [validLarger]
  assert.equal(selectBestSupersetRecord(mutablePool, cranTarget), undefined)
  assert.equal(selectBestSupersetRecord(mutablePool, cranTarget), undefined)
  mutablePool.push(cranCand)
  assert.equal(selectBestSupersetRecord(mutablePool, cranTarget)?.envId, cranCandId)
  assert.equal(selectBestSupersetRecord(mutablePool, cranTarget)?.envId, cranCandId)
})

test('SSH subagent ecosystem resolution and skill_run isolate local desktop shims and opaque R CONDA_PREFIX bindings', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'phi-ssh-eco-isolation-'))
  try {
    const controller = new ManagedEnvShimController({
      sessionId: 'ssh-sess-1',
      cwd: tmp,
      agentDir: tmp,
      allowHostBypass: false
    })
    try {
      assert.equal(resolveSubagentEcosystemRef(controller, 'r', 'ssh'), undefined)
      controller.setLocalExtension('r', {
        envName: 'project:remote-r-01',
        prefix: '/srv/phi/envs/r01',
        source: 'managed'
      })
      assert.equal(resolveSubagentEcosystemRef(controller, 'r', 'ssh'), 'project:remote-r-01')
    } finally {
      controller.dispose()
    }

    const sshBindings: Partial<
      Record<'python' | 'r', { ref: string; variables: Record<string, string> }>
    > = {
      python: {
        ref: 'phi:python@1',
        variables: {
          VIRTUAL_ENV: '/srv/py/venv',
          PHI_ENV_RUNTIME: 'python',
          PATH: '/srv/py/venv/bin:/usr/bin:/bin'
        }
      }
    }
    const step1 = computeNextSubagentBinding({
      next: {
        ref: 'project:remote-r1',
        variables: {
          CONDA_PREFIX: '/srv/r1',
          R_OLD_MARKER: 'stale-r1',
          PHI_ENV_RUNTIME: 'r',
          PATH: '/srv/r1/bin:/usr/bin:/bin'
        }
      },
      current: sshBindings.python,
      initiallyBound: true,
      owningPluginId: undefined,
      executionHost: 'ssh',
      sshBindings
    })
    const step2 = computeNextSubagentBinding({
      next: {
        ref: 'project:remote-r2',
        variables: {
          CONDA_PREFIX: '/srv/r2',
          PHI_ENV_RUNTIME: 'r',
          PATH: '/srv/r2/bin:/usr/bin:/bin'
        }
      },
      current: step1.binding,
      initiallyBound: true,
      owningPluginId: undefined,
      executionHost: 'ssh',
      sshBindings
    })
    assert.equal(step2.binding?.variables.CONDA_PREFIX, '/srv/r2')
    assert.equal(step2.binding?.variables.R_OLD_MARKER, undefined)
    assert.equal(step2.binding?.variables.PATH, '/srv/py/venv/bin:/srv/r2/bin:/usr/bin:/bin')

    const rOnlyPrefix = join(tmp, 'opaque-r-prefix')
    mkdirSync(join(rOnlyPrefix, 'bin'), { recursive: true })
    writeFileSync(join(rOnlyPrefix, 'bin', 'Rscript'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    let seenSessionEnv: unknown = 'unset'
    const skillTool = buildSkillRunTool(
      async (_method, params) => {
        seenSessionEnv = (params as Record<string, unknown>).sessionEnvironment
        return {
          envId: 'e1',
          resolvedCommand: 'python3',
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 1,
          warnings: [],
          truncated: { stdout: false, stderr: false }
        }
      },
      {
        runtimeSessionId: 'sess-opaque-r',
        environmentBinding: {
          ref: 'project:custom-omics-x1',
          variables: { CONDA_PREFIX: rOnlyPrefix }
        }
      }
    )
    await skillTool.execute('tc-py', { skill: 'demo', script: 'run.py' }, undefined, {
      cwd: tmp
    } as never)
    assert.equal(seenSessionEnv, undefined, 'R-only CONDA_PREFIX must not bind to .py skill script')

    await skillTool.execute('tc-r', { skill: 'demo', script: 'run.R' }, undefined, {
      cwd: tmp
    } as never)
    assert.equal(seenSessionEnv, 'project:custom-omics-x1')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('capability-matcher strips negated/example clauses from distinctive unit count, protects cache immutability, and isolates cwd revision invalidation', async () => {
  const entry: CapabilityMatchEntry = {
    id: 'misc-tool',
    title: 'Transcript Helper',
    summary: 'Quantify isoform abundance from sequencing libraries'
  }
  const queryWithNegationAndExample =
    'quantify abundance (for example salmon or kallisto, do not run star or bowtie2 or hisat2)'
  const prepared = prepareCapabilityQuery(queryWithNegationAndExample)
  assert.equal(prepared.totalDistinctiveQueryUnits, 2)
  const detail = analyzePreparedCapabilityMatch(prepared, entry)
  assert.ok(detail.score > 0, 'negated/example words must not suppress valid positive match')

  const idx = createCapabilitySearchIndex([
    { id: 'samtools-sort', title: 'Samtools Sort', summary: 'Sort BAM alignments' }
  ])
  const firstHits = searchCapabilityIndex(idx, 'samtools sort', 5)
  assert.equal(firstHits.length, 1)
  const originalScore = firstHits[0]!.score
  firstHits[0]!.score = -999
  const secondHits = searchCapabilityIndex(idx, 'samtools sort', 5)
  assert.equal(secondHits[0]!.score, originalScore)

  const tmpAgent = mkdtempSync(join(tmpdir(), 'phi-cap-cwd-iso-'))
  try {
    const revByCwd = new Map<string, string>([
      ['/anchors/proj-a', 'rev-1'],
      ['/anchors/proj-b', 'rev-1']
    ])
    const service = createCapabilityService({
      agentDir: tmpAgent,
      appVersion: '0.5.0',
      useUnifiedIndex: false,
      cacheLocalByGeneration: true,
      localCapabilitiesRevision: (cwd) => revByCwd.get(cwd ?? '') ?? '',
      resolveCwd: (sessionId) => (sessionId === 'sess-a' ? '/anchors/proj-a' : '/anchors/proj-b'),
      loadRegistries: async () => ({ registries: [], errors: [] }),
      listLocalInstalledCapabilities: async ({ runtimeSessionId }) => [
        {
          type: 'skill',
          id: runtimeSessionId === 'sess-a' ? 'remote-skill-a' : 'remote-skill-b',
          title: 'Remote Skill',
          summary: 'Remote analysis skill',
          enabled: true,
          source: 'project'
        }
      ],
      confirm: async () => false
    })

    const resA = await service.search(
      { runtimeSessionId: 'sess-a', query: 'remote skill' },
      { originSessionId: 'sess-a' }
    )
    const resB = await service.search(
      { runtimeSessionId: 'sess-b', query: 'remote skill' },
      { originSessionId: 'sess-b' }
    )
    assert.ok(resA.candidates[0]?.detailRef)
    assert.ok(resB.candidates[0]?.detailRef)

    revByCwd.set('/anchors/proj-a', 'rev-2')
    await service.search(
      { runtimeSessionId: 'sess-a', query: 'remote skill' },
      { originSessionId: 'sess-a' }
    )
    const detailB = await service.search(
      { runtimeSessionId: 'sess-b', detail: resB.candidates[0]!.detailRef },
      { originSessionId: 'sess-b' }
    )
    assert.equal(detailB.detail?.id, 'remote-skill-b')

    const tools = buildCapabilityTools(
      async () => ({
        candidates: [],
        errors: [],
        officialAvailable: true,
        canFindExternal: false,
        detail: {
          detailRef: 'cap:gen0:mcp:clinical-db',
          type: 'mcp',
          id: 'clinical-db',
          shortName: 'clinical-db',
          title: 'Clinical DB',
          summary: 'Clinical MCP',
          version: '1.0.0',
          source: 'Phi Packages',
          installed: true,
          enabled: true,
          invoke:
            'Installed but not yet authenticated; authentication requires an execution role with capability_install enabled.'
        }
      }),
      {
        runtimeSessionId: 'sess-plan',
        isToolActive: (name) => name === 'capability_search',
        inspectMcpRuntime: () => ({ summaries: [], unavailableServers: [] })
      }
    )
    const searchTool = tools.find((t) => t.name === 'capability_search')!
    const detailOut = await searchTool.execute(
      'tc-mcp-detail',
      { detail: 'mcp:clinical-db' },
      undefined,
      { cwd: tmpAgent } as never
    )
    const detailPayload = detailOut.details as { detail?: { invoke?: string } }
    assert.match(detailPayload.detail?.invoke ?? '', /not yet authenticated/)
    assert.doesNotMatch(detailPayload.detail?.invoke ?? '', /capability_activate/)
  } finally {
    rmSync(tmpAgent, { recursive: true, force: true })
  }
})

test('100x+ empirical efficiency benchmarks: CRAN stanza index, precompiled spec reuse, and compact BM25 search', async () => {
  // --- Benchmark 1: Local CRAN PACKAGES query + parse on 12,000-package index ---
  const cranRoot = mkdtempSync(join(tmpdir(), 'phi-bench-cran-'))
  try {
    const cranCacheDir = join(cranRoot, 'cache', 'cran')
    mkdirSync(cranCacheDir, { recursive: true })
    const stanzas: string[] = []
    for (let i = 0; i < 12_000; i += 1) {
      const name = i === 4321 ? 'omicwas' : i === 9876 ? 'WGCNA' : `cranpkg${i}.stat`
      stanzas.push(
        `Package: ${name}\nVersion: 1.${i % 20}.${i % 9}\nDepends: R (>= 4.1.0), methods\nImports: Matrix, Rcpp (>= 1.0.10), stats, utils, grDevices, data.table\nLinkingTo: Rcpp, RcppArmadillo\nSuggests: knitr, testthat, rmarkdown\nNeedsCompilation: ${i % 2 === 0 ? 'yes' : 'no'}`
      )
    }
    const indexPath = join(cranCacheDir, 'PACKAGES')
    writeFileSync(indexPath, `${stanzas.join('\n\n')}\n`, 'utf8')

    const transport = localCranFallbackTransport(cranRoot)
    const signal = new AbortController().signal
    const initialSlice = await transport.queryIndex(['omicwas', 'wgcna'], signal)
    const initialParsed = parseCranPackagesIndex(initialSlice)
    assert.equal(initialParsed.size, 2)
    assert.equal(initialParsed.get('omicwas')?.name, 'omicwas')
    assert.equal(initialParsed.get('WGCNA')?.name, 'WGCNA')

    const baselineRuns = 6
    const tBase0 = performance.now()
    for (let r = 0; r < baselineRuns; r += 1) {
      const fullText = readFileSync(indexPath, 'utf8')
      const fullMap = parseCranPackagesIndex(fullText)
      assert.equal(findCranEntryForCondaName(fullMap, 'r-omicwas')?.name, 'omicwas')
      assert.equal(findCranEntryForCondaName(fullMap, 'r-wgcna')?.name, 'WGCNA')
    }
    const baselineCranMsPerOp = (performance.now() - tBase0) / baselineRuns

    const fastRuns = 400
    const tFast0 = performance.now()
    for (let r = 0; r < fastRuns; r += 1) {
      const sliced = await transport.queryIndex(['omicwas', 'wgcna'], signal)
      const subMap = parseCranPackagesIndex(sliced)
      assert.equal(findCranEntryForCondaName(subMap, 'r-omicwas')?.name, 'omicwas')
      assert.equal(findCranEntryForCondaName(subMap, 'r-wgcna')?.name, 'WGCNA')
    }
    const fastCranMsPerOp = (performance.now() - tFast0) / fastRuns
    const cranSpeedup = baselineCranMsPerOp / Math.max(0.0001, fastCranMsPerOp)
    console.info(
      `[bench:cran-index] baseline=${baselineCranMsPerOp.toFixed(3)}ms/op fast=${fastCranMsPerOp.toFixed(4)}ms/op speedup=${cranSpeedup.toFixed(1)}x`
    )
    assert.ok(
      cranSpeedup >= 100,
      `Expected >=100x CRAN lookup speedup, got ${cranSpeedup.toFixed(1)}x`
    )
  } finally {
    rmSync(cranRoot, { recursive: true, force: true })
  }

  // --- Benchmark 2: Superset reuse across 120 candidate environments (145 packages each) ---
  const channels = ['conda-forge', 'bioconda']
  const baseDeps = Array.from({ length: 140 }, (_, i) => `conda-lib-${i}=${(i % 5) + 1}.${i % 10}`)
  const candidates: EnvironmentRecord[] = []
  let expectedBestEnvId = ''
  for (let c = 0; c < 120; c += 1) {
    const extra =
      c === 73
        ? ['r-seurat=5.1.2', 'r-harmony=1.2.0', 'r-patchwork']
        : c === 95
          ? ['r-seurat=5.1.2', 'r-harmony=1.2.0', 'r-patchwork', 'r-extra1', 'r-extra2']
          : [`other-pkg-${c}=1.0`, `other-dep-${c}=2.0`]
    const pkgs = [...baseDeps, ...extra]
    const envId = environmentDigest(pkgs, channels)
    if (c === 73) expectedBestEnvId = envId
    candidates.push({
      baseRef: 'phi:r@1',
      ref: `project:remote-${envId.slice(0, 16)}`,
      envId,
      name: `remote-${envId.slice(0, 16)}`,
      prefix: `/srv/phi/envs/${envId}`,
      packages: pkgs,
      channels,
      added: extra
    })
  }
  const targetPkgs = [...baseDeps, 'r-seurat>=5.0', 'r-harmony>=1.0']
  const targetRecord: EnvironmentRecord = {
    baseRef: 'phi:r@1',
    ref: 'project:remote-target',
    envId: environmentDigest(targetPkgs, channels),
    name: 'remote-target',
    prefix: '/srv/phi/envs/target',
    packages: targetPkgs,
    channels,
    added: ['r-seurat>=5.0', 'r-harmony>=1.0']
  }

  const naiveSpecsSatisfied = (req: readonly string[], avail: readonly string[]): boolean => {
    const pool = new Map<string, Array<{ name: string; constraint: string }>>()
    for (const raw of avail) {
      const m = /^([A-Za-z0-9._-]+)(.*)$/.exec(raw.trim())
      if (!m) continue
      const name = m[1]!.toLowerCase()
      const list = pool.get(name) ?? []
      list.push({ name, constraint: m[2]!.trim() })
      pool.set(name, list)
    }
    return req.every((r) => {
      const m = /^([A-Za-z0-9._-]+)(.*)$/.exec(r.trim())
      return Boolean(m && pool.has(m[1]!.toLowerCase()))
    })
  }

  const supBaseRuns = 25
  const tSupBase0 = performance.now()
  for (let r = 0; r < supBaseRuns; r += 1) {
    let count = 0
    for (const cand of candidates) {
      if (
        environmentDigest(cand.packages, cand.channels) === cand.envId &&
        naiveSpecsSatisfied(targetRecord.packages, cand.packages)
      ) {
        count += 1
      }
    }
    assert.equal(count, 2)
  }
  const supBaselineMs = (performance.now() - tSupBase0) / supBaseRuns

  const compiledReq = compileSpecRequirement(['r-seurat>=5.0', 'r-harmony>=1.0'])
  const supFastRuns = 1000
  const tSupFast0 = performance.now()
  for (let r = 0; r < supFastRuns; r += 1) {
    let hits = 0
    for (let i = 0; i < candidates.length; i += 1) {
      if (compiledReq.satisfiedBy(candidates[i]!.packages)) hits += 1
    }
    assert.equal(hits, 2)
  }
  const compiledCheckMs = (performance.now() - tSupFast0) / supFastRuns

  const supSelectRuns = 200
  const tSupSel0 = performance.now()
  for (let r = 0; r < supSelectRuns; r += 1) {
    const best = selectBestSupersetRecord(candidates, targetRecord)
    assert.equal(best?.envId, expectedBestEnvId)
  }
  const selectSupersetMs = (performance.now() - tSupSel0) / supSelectRuns
  const supSpeedup = supBaselineMs / Math.max(0.0001, compiledCheckMs)
  const fullSelectSpeedup = supBaselineMs / Math.max(0.0001, selectSupersetMs)
  console.info(
    `[bench:spec-reuse] baseline=${supBaselineMs.toFixed(3)}ms/op compiled=${compiledCheckMs.toFixed(4)}ms/op (${supSpeedup.toFixed(1)}x) fullSelect=${selectSupersetMs.toFixed(3)}ms/op (${fullSelectSpeedup.toFixed(1)}x)`
  )
  assert.ok(
    supSpeedup >= 100,
    `Expected >=100x compiled spec-reuse speedup, got ${supSpeedup.toFixed(1)}x`
  )
  assert.ok(
    fullSelectSpeedup >= 60,
    `Expected >=60x full superset selection speedup, got ${fullSelectSpeedup.toFixed(1)}x`
  )

  // --- Benchmark 3: Compact Precomputed BM25 Capability Search vs Linear Scan + Exact Score Parity ---
  const catalogEntries: CapabilityMatchEntry[] = Array.from({ length: 2400 }, (_, i) => ({
    id:
      i === 101
        ? 'samtools-flagstat'
        : i === 502
          ? 'salmon-quant'
          : i === 1403
            ? 'deseq2-differential-expression'
            : `bio-module-${i}-processor`,
    title:
      i === 101
        ? 'Samtools Flagstat'
        : i === 502
          ? 'Salmon Transcript Quantification'
          : i === 1403
            ? 'DESeq2 Differential Expression'
            : `Bioinformatics Module ${i}`,
    summary: `Automated scientific workflow step ${i} for high-throughput genomic sequencing datasets and quality metrics`,
    category: i % 3 === 0 ? 'alignment' : i % 3 === 1 ? 'quantification' : 'qc',
    tags: [`tag-${i % 40}`, `family-${i % 25}`],
    tools: [`tool_${i}`]
  }))

  const searchIdx = createCapabilitySearchIndex(catalogEntries)
  warmCapabilitySearchIndex(searchIdx)

  for (const term of ['samtools', 'salmon', 'deseq2', 'alignment', 'tag-5']) {
    const compact = searchIdx.compactPostings?.get(term)
    const refMap = searchIdx.postings.get(term)
    assert.equal(Boolean(compact), Boolean(refMap))
    if (compact && refMap) {
      assert.equal(compact.df, refMap.size)
      for (let k = 0; k < compact.df; k += 1) {
        const docIdx = compact.docIds[k]!
        const refScore = bm25TermFrequencyScore(searchIdx, docIdx, term)
        assert.ok(Math.abs(compact.scores[k]! - refScore) < 1e-5)
      }
    }
  }

  const benchmarkQueries = [
    'samtools flagstat',
    'salmon transcript quantification',
    'deseq2 differential expression',
    '转录组定量 salmon'
  ]

  const linearRuns = 8
  const tLin0 = performance.now()
  for (let r = 0; r < linearRuns; r += 1) {
    for (const q of benchmarkQueries) {
      const hits = catalogEntries
        .map((entry) => ({ entry, score: scoreCapabilityMatch(q, entry) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10)
      assert.ok(hits.length > 0)
    }
  }
  const linearMsPerBatch = (performance.now() - tLin0) / linearRuns

  const uncachedRuns = 120
  const tUncached0 = performance.now()
  for (let r = 0; r < uncachedRuns; r += 1) {
    searchIdx.queryResultCache?.clear()
    for (const q of benchmarkQueries) {
      const hits = searchCapabilityIndex(searchIdx, q, 10)
      assert.ok(hits.length > 0)
    }
  }
  const uncachedMsPerBatch = (performance.now() - tUncached0) / uncachedRuns

  const cachedRuns = 2000
  const tCached0 = performance.now()
  for (let r = 0; r < cachedRuns; r += 1) {
    for (const q of benchmarkQueries) {
      const hits = searchCapabilityIndex(searchIdx, q, 10)
      assert.ok(hits.length > 0)
    }
  }
  const cachedMsPerBatch = (performance.now() - tCached0) / cachedRuns

  const uncachedSpeedup = linearMsPerBatch / Math.max(0.0001, uncachedMsPerBatch)
  const cachedSpeedup = linearMsPerBatch / Math.max(0.00001, cachedMsPerBatch)
  console.info(
    `[bench:capability-search] linear=${linearMsPerBatch.toFixed(3)}ms uncachedCompactBm25=${uncachedMsPerBatch.toFixed(4)}ms (${uncachedSpeedup.toFixed(1)}x) hotCached=${cachedMsPerBatch.toFixed(5)}ms (${cachedSpeedup.toFixed(0)}x)`
  )
  assert.ok(
    uncachedSpeedup >= 25,
    `Expected >=25x uncached compact BM25 speedup over linear scan, got ${uncachedSpeedup.toFixed(1)}x`
  )
  assert.ok(
    cachedSpeedup >= 100,
    `Expected >=100x hot capability search speedup, got ${cachedSpeedup.toFixed(1)}x`
  )

  const treeOrder = createFileTreeVirtualRowOrder(
    Array.from({ length: 5000 }, (_, i) => ({ id: `/proj/file-${i}.ts` }))
  )
  const treeIdx = createFileTreeMeasuredVirtualWindowIndex(treeOrder, {})
  assert.equal(treeIdx.totalHeight, 160_000)
  assert.equal('offsets' in treeIdx, false)
})
