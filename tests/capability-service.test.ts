import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { stringify as stringifyYaml } from 'yaml'

import { isEnabled, setEnabled } from '../src/main/agent/enablement'
import { createDeterministicTarGz } from '../src/main/agent/packages/archive'
import {
  normalizeCapabilityQuery,
  scoreCapabilityMatch
} from '../src/main/agent/packages/capability-matcher'
import {
  createCapabilityService,
  type CapabilityApprovalRequest,
  type CapabilityServiceDependencies
} from '../src/main/agent/packages/capability-service'
import {
  installPackages,
  listInstalledPackages,
  planInstall,
  type LocalRegistry,
  type RegistryPackageEntry
} from '../src/main/agent/packages/installer'
import { runPackageMutation } from '../src/main/agent/packages/mutation-queue'

const context = { originSessionId: 'session-a', agentRunId: 'run-a', toolCallId: 'call-a' }
const session = { runtimeSessionId: 'session-a' }
const silentLogger = { info: (): void => undefined, warn: (): void => undefined }

function fixture(): {
  root: string
  agentDir: string
  registry: LocalRegistry
  deps: CapabilityServiceDependencies
  cleanup: () => void
} {
  const root = mkdtempSync(join(tmpdir(), 'phi-capability-service-'))
  const agentDir = join(root, 'agent')
  const registryDir = join(root, 'registry')
  mkdirSync(registryDir)
  const registry: LocalRegistry = {
    id: registryDir,
    dir: registryDir,
    trust: 'imported',
    schemaVersion: 1,
    generatedAt: '2026-10-16T00:00:00.000Z',
    packages: []
  }
  const deps: CapabilityServiceDependencies = {
    agentDir,
    appVersion: '0.1.0',
    loadRegistries: async () => ({ registries: [registry], errors: [] }),
    confirm: async () => true
  }
  return {
    root,
    agentDir,
    registry,
    deps,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

function metadata(
  type: RegistryPackageEntry['type'],
  id: string,
  version = '1.0.0'
): RegistryPackageEntry {
  return {
    type,
    id,
    version,
    title: `${id} analysis`,
    summary: 'Analyze scientific data',
    archive: `${id}-${version}.tar.gz`,
    sha256: '0'.repeat(64),
    size: 100,
    dependsOn: []
  }
}

function skill(
  registry: LocalRegistry,
  id: string,
  dependsOn: RegistryPackageEntry['dependsOn'] = []
): RegistryPackageEntry {
  const entry = { ...metadata('skill', id), dependsOn }
  const files = new Map([
    [
      'SKILL.md',
      Buffer.from(`---\nname: ${id}\ndescription: Analyze scientific data\n---\n\n# ${id}\n`)
    ],
    [
      'phi-package.yaml',
      Buffer.from(
        stringifyYaml({
          schemaVersion: 1,
          id,
          type: 'skill',
          version: entry.version,
          title: entry.title,
          summary: entry.summary,
          dependsOn,
          files: 'files.json'
        })
      )
    ]
  ])
  const archive = createDeterministicTarGz([
    ...[...files].map(([path, data]) => ({ path, data })),
    {
      path: 'files.json',
      data: Buffer.from(
        JSON.stringify({
          version: 1,
          files: [...files].map(([path, data]) => ({ path, size: data.length, sha256: hash(data) }))
        })
      )
    }
  ])
  entry.sha256 = hash(archive)
  entry.size = archive.length
  writeFileSync(join(registry.dir, entry.archive), archive)
  registry.packages.push(entry)
  return entry
}

function hash(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('search exposes all four package types, prefers official sources and their highest version', async () => {
  const f = fixture()
  try {
    const official: LocalRegistry = {
      ...f.registry,
      id: 'phi-official',
      trust: 'official',
      label: 'Phi Packages',
      packages: []
    }
    for (const type of ['wrapper', 'mcp', 'plugin', 'skill'] as const) {
      f.registry.packages.push(metadata(type, `analysis-${type}`, '9.0.0'))
      official.packages.push(
        metadata(type, `analysis-${type}`, '1.0.0'),
        metadata(type, `analysis-${type}`, '2.0.0')
      )
    }
    const service = createCapabilityService({
      ...f.deps,
      loadRegistries: async () => ({ registries: [f.registry, official], errors: [] })
    })
    const result = await service.search({ ...session, query: 'scientific data' }, context)
    assert.equal(result.candidates.length, 4)
    assert.deepEqual(
      new Set(result.candidates.map((item) => item.type)),
      new Set(['wrapper', 'mcp', 'plugin', 'skill'])
    )
    assert(
      result.candidates.every(
        (item) =>
          item.trust === 'official' && item.version === '2.0.0' && !item.installed && !item.enabled
      )
    )
    assert(!existsSync(f.agentDir), 'search must not create application state')
  } finally {
    f.cleanup()
  }
})

test('search forwards the requested package type so MCP discovery can skip other providers', async () => {
  const f = fixture()
  try {
    const loadedTypes: Array<RegistryPackageEntry['type'] | undefined> = []
    const service = createCapabilityService({
      ...f.deps,
      loadRegistries: async (type) => {
        loadedTypes.push(type)
        return { registries: [], errors: [] }
      }
    })
    await service.search({ ...session, query: 'analysis', type: 'mcp' }, context)
    await service.search({ ...session, query: 'analysis', type: 'skill' }, context)
    await service.search({ ...session, query: 'analysis' }, context)
    assert.deepEqual(loadedTypes, ['mcp', 'skill', undefined])
  } finally {
    f.cleanup()
  }
})

test('official API is consulted first and matches signed grouped wrappers while retaining other app matches', async () => {
  const f = fixture()
  try {
    f.registry.trust = 'official'
    f.registry.packages.push(metadata('wrapper', 'module-local-rnaseq'), {
      ...metadata('skill', 'rna-report'),
      summary: 'rna analysis'
    })
    const calls: string[] = []
    const service = createCapabilityService({
      ...f.deps,
      searchOfficial: async () => {
        calls.push('api')
        return { available: true, matches: [{ type: 'wrapper', id: 'module-local-rnaseq-align' }] }
      },
      loadRegistries: async () => {
        calls.push('registry')
        return { registries: [f.registry], errors: [] }
      }
    })
    const result = await service.search({ ...session, query: 'rna' }, context)
    assert.deepEqual(calls, ['api', 'registry'])
    assert.deepEqual(
      result.candidates.map((item) => item.id),
      ['module-local-rnaseq', 'rna-report']
    )
  } finally {
    f.cleanup()
  }
})

test('the fixed website source wins over user sources and accepts semantic API matches without claiming signed trust', async () => {
  const f = fixture()
  try {
    const website: LocalRegistry = {
      ...f.registry,
      id: 'phi-packages',
      kind: 'official',
      label: 'Phi 官网',
      packages: []
    }
    for (const type of ['wrapper', 'mcp', 'plugin', 'skill'] as const) {
      f.registry.packages.push(metadata(type, `analysis-${type}`, '9.0.0'))
      website.packages.push(
        metadata(type, `analysis-${type}`, '1.2.0'),
        metadata(type, `analysis-${type}`, '1.3.0')
      )
    }
    let approval: CapabilityApprovalRequest | undefined
    const service = createCapabilityService({
      ...f.deps,
      confirm: async (request) => {
        approval = request
        return false
      },
      searchOfficial: async () => ({
        available: true,
        matches: website.packages.map(({ type, id }) => ({ type, id }))
      }),
      loadRegistries: async () => ({ registries: [f.registry, website], errors: [] })
    })
    const result = await service.search({ ...session, query: 'Explain protein evolution' }, context)
    assert.equal(result.candidates.length, 4)
    assert(
      result.candidates.every(
        (candidate) =>
          candidate.version === '1.3.0' &&
          candidate.trust === 'imported' &&
          candidate.source === 'Phi 官网'
      )
    )
    assert.equal(result.canFindExternal, false)
    await service.install(
      {
        ...session,
        candidateId: result.candidates[0].candidateId,
        reason: 'Need the website module'
      },
      context
    )
    assert.equal(approval?.trust, 'imported')
    assert.equal(approval?.source, 'Phi 官网')
    assert(!existsSync(f.agentDir))
  } finally {
    f.cleanup()
  }
})

test('website identity requires both the fixed id and official kind for API matching and external fallback', async () => {
  const f = fixture()
  try {
    f.registry.packages.push(metadata('skill', 'analysis-skill'))
    const service = createCapabilityService({
      ...f.deps,
      searchOfficial: async () => ({
        available: true,
        matches: [{ type: 'skill', id: 'analysis-skill' }]
      })
    })
    for (const identity of [
      { id: f.registry.dir, kind: 'official' },
      { id: 'phi-packages', kind: 'directory' }
    ] as const) {
      Object.assign(f.registry, identity)
      const result = await service.search({ ...session, query: 'Protein evolution' }, context)
      assert.equal(result.candidates.length, 0)
      assert.equal(result.canFindExternal, false)
    }
    Object.assign(f.registry, { id: 'phi-packages', kind: 'official' })
    assert.equal(
      (await service.search({ ...session, query: 'Protein evolution' }, context)).candidates.length,
      1
    )
    f.registry.packages = []
    assert.equal(
      (await service.search({ ...session, query: 'Protein evolution' }, context)).canFindExternal,
      true
    )
    const failed = createCapabilityService({
      ...f.deps,
      loadRegistries: async () => ({ registries: [f.registry], errors: ['Phi 官网：unavailable'] })
    })
    assert.equal(
      (await failed.search({ ...session, query: 'Protein evolution' }, context)).canFindExternal,
      false
    )
  } finally {
    f.cleanup()
  }
})

test('external search is allowed only after an empty working official catalog and preserves API notice', async () => {
  const f = fixture()
  try {
    const service = createCapabilityService({
      ...f.deps,
      searchOfficial: async () => ({
        available: false,
        matches: [],
        notice: 'API temporarily unavailable'
      })
    })
    assert.equal(
      (await service.search({ ...session, query: 'missing' }, context)).canFindExternal,
      false
    )
    f.registry.trust = 'official'
    const result = await service.search({ ...session, query: 'missing' }, context)
    assert.equal(result.canFindExternal, true)
    assert.equal(result.notice, 'API temporarily unavailable')
    const errored = createCapabilityService({
      ...f.deps,
      loadRegistries: async () => ({
        registries: [f.registry],
        errors: ['Phi Packages：unavailable']
      })
    })
    assert.equal(
      (await errored.search({ ...session, query: 'missing' }, context)).canFindExternal,
      false
    )
    f.registry.packages.push(metadata('skill', 'existing-skill'))
    assert.equal(
      (await service.search({ ...session, query: 'scientific' }, context)).canFindExternal,
      false
    )
  } finally {
    f.cleanup()
  }
})

test('approval is mandatory and lists exact dependency versions before any preparation or install', async () => {
  const f = fixture()
  try {
    const dependency = skill(f.registry, 'analysis-core')
    const root = skill(f.registry, 'analysis-report', [
      { type: 'skill', id: dependency.id, version: '^1.0.0' }
    ])
    const decision = deferred<boolean>()
    const requested = deferred<CapabilityApprovalRequest>()
    const calls: string[] = []
    let callerCommitChecks = 0
    const service = createCapabilityService({
      ...f.deps,
      confirm: async (request) => {
        calls.push('approval')
        requested.resolve(request)
        return decision.promise
      },
      prepare: async (registry) => {
        calls.push('prepare')
        return registry
      },
      installerOptions: async () => ({
        beforeCommit: () => {
          callerCommitChecks += 1
        }
      }),
      afterInstall: async () => {
        calls.push('refreshed')
      }
    })
    const { candidates } = await service.search({ ...session, query: root.id }, context)
    const installing = service.install(
      {
        ...session,
        candidateId: candidates[0].candidateId,
        reason: 'Create the requested scientific report'
      },
      context
    )
    const approval = await requested.promise
    assert.equal(approval.action, 'install')
    assert.equal(approval.reason, 'Create the requested scientific report')
    assert.deepEqual(
      approval.packages.map((item) => [item.id, item.version, item.alreadyInstalled]),
      [
        [root.id, '1.0.0', false],
        [dependency.id, '1.0.0', false]
      ]
    )
    assert.equal(approval.totalSize, root.size + dependency.size)
    assert.deepEqual(calls, ['approval'])
    assert(!existsSync(f.agentDir))
    decision.resolve(true)
    const result = await installing
    assert.equal(result.ok, true)
    if (!result.ok || !result.installed) throw new Error('expected installation')
    assert.equal(result.packages.length, 2)
    assert.equal(
      result.usage.find((item) => item.id === root.id)?.path,
      join(result.packages.find((item) => item.id === root.id)!.dir, 'SKILL.md')
    )
    assert(
      result.packages.every((item) =>
        isEnabled(
          { key: `skill:${item.id}`, source: 'installed-package' },
          { agentDir: f.agentDir, logger: silentLogger }
        )
      )
    )
    assert.deepEqual(calls, ['approval', 'prepare', 'refreshed'])
    assert(callerCommitChecks > 0, 'the service must preserve the caller commit guard')
  } finally {
    f.cleanup()
  }
})

test('denied and pre-cancelled requests never prepare, install, enable or refresh', async () => {
  const f = fixture()
  try {
    skill(f.registry, 'analysis-core')
    const calls: string[] = []
    const service = createCapabilityService({
      ...f.deps,
      confirm: async () => false,
      prepare: async (registry) => {
        calls.push('prepare')
        return registry
      },
      installPackages: async () => {
        calls.push('install')
        return []
      },
      afterInstall: async () => {
        calls.push('refresh')
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    const input = { ...session, candidateId: candidates[0].candidateId, reason: 'Need analysis' }
    assert.equal((await service.install(input, context)).ok, false)
    const abort = new AbortController()
    abort.abort()
    assert.deepEqual(await service.install(input, { ...context, signal: abort.signal }), {
      ok: false,
      installed: false,
      status: 'cancelled',
      message: '安装已取消；请继续使用现有功能'
    })
    assert.deepEqual(calls, [])
    assert(!existsSync(f.agentDir))
  } finally {
    f.cleanup()
  }
})

test('cancellation releases a pending approval without waiting for a user decision', async () => {
  const f = fixture()
  try {
    skill(f.registry, 'analysis-core')
    const requested = deferred<void>()
    const service = createCapabilityService({
      ...f.deps,
      confirm: async () => {
        requested.resolve()
        return new Promise<boolean>(() => {})
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    const abort = new AbortController()
    const installing = service.install(
      { ...session, candidateId: candidates[0].candidateId, reason: 'Need analysis' },
      { ...context, signal: abort.signal }
    )
    await requested.promise
    abort.abort()
    const result = await installing
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, 'cancelled')
    assert(!existsSync(f.agentDir))
  } finally {
    f.cleanup()
  }
})

test('unknown, other-session and model supplied installation sources cannot request approval', async () => {
  const f = fixture()
  try {
    skill(f.registry, 'analysis-core')
    let approvals = 0
    const service = createCapabilityService({
      ...f.deps,
      confirm: async () => {
        approvals += 1
        return true
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    const input = { ...session, candidateId: candidates[0].candidateId, reason: 'Need analysis' }
    await assert.rejects(
      service.install({ ...input, runtimeSessionId: 'session-b' }, context),
      /候选无效/
    )
    await assert.rejects(
      service.install({ ...input, candidateId: 'invented' }, context),
      /候选无效/
    )
    await assert.rejects(service.install({ ...input, approved: true }, context), /安装参数无效/)
    await assert.rejects(
      service.install({ ...input, registryDir: f.registry.dir }, context),
      /安装参数无效/
    )
    await assert.rejects(
      service.install({ ...input, url: 'https://example.com/package' }, context),
      /安装参数无效/
    )
    assert.equal(approvals, 0)
    assert(!existsSync(f.agentDir))
  } finally {
    f.cleanup()
  }
})

test('cancellation while waiting for the shared mutation queue prevents preparation and install', async () => {
  const f = fixture()
  const gate = deferred<void>()
  const entered = deferred<void>()
  const held = runPackageMutation(async () => {
    entered.resolve()
    await gate.promise
  })
  try {
    await entered.promise
    skill(f.registry, 'analysis-core')
    const approved = deferred<void>()
    let prepared = false
    const service = createCapabilityService({
      ...f.deps,
      confirm: async () => {
        approved.resolve()
        return true
      },
      prepare: async (registry) => {
        prepared = true
        return registry
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    const abort = new AbortController()
    const installing = service.install(
      { ...session, candidateId: candidates[0].candidateId, reason: 'Need analysis' },
      { ...context, signal: abort.signal }
    )
    await approved.promise
    abort.abort()
    gate.resolve()
    await held
    const result = await installing
    assert.equal(result.ok, false)
    assert.equal(prepared, false)
    assert(!existsSync(f.agentDir))
  } finally {
    gate.resolve()
    await held
    f.cleanup()
  }
})

test('installation rejects an approved plan changed by another package mutation', async () => {
  const f = fixture()
  try {
    const root = skill(f.registry, 'analysis-core')
    let prepared = false
    const service = createCapabilityService({
      ...f.deps,
      confirm: async () => {
        await runPackageMutation(() =>
          installPackages(planInstall(f.registry, root, f.deps), { agentDir: f.agentDir })
        )
        return true
      },
      prepare: async (registry) => {
        prepared = true
        return registry
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    await assert.rejects(
      service.install(
        { ...session, candidateId: candidates[0].candidateId, reason: 'Need analysis' },
        context
      ),
      /审批后发生变化/
    )
    assert.equal(prepared, false)
    assert.equal(listInstalledPackages({ agentDir: f.agentDir }).length, 1)
  } finally {
    f.cleanup()
  }
})

test('an installed same-version skill requires approval and is enabled without reinstalling', async () => {
  const f = fixture()
  try {
    const root = skill(f.registry, 'analysis-core')
    await installPackages(planInstall(f.registry, root, f.deps), { agentDir: f.agentDir })
    setEnabled(`skill:${root.id}`, false, { agentDir: f.agentDir, logger: silentLogger })
    let approval: CapabilityApprovalRequest | undefined
    const service = createCapabilityService({
      ...f.deps,
      confirm: async (request) => {
        approval = request
        return true
      },
      installPackages: async () => {
        throw new Error('must not reinstall')
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    assert.equal(candidates[0].installed, true)
    assert.equal(candidates[0].enabled, false)
    const result = await service.install(
      { ...session, candidateId: candidates[0].candidateId, reason: 'Need analysis' },
      context
    )
    assert.equal(result.ok, true)
    assert.equal(approval?.action, 'enable')
    assert.equal(approval?.totalSize, 0)
    assert(approval?.packages.every((item) => item.alreadyInstalled))
    assert.equal(
      (await service.search({ ...session, query: 'analysis' }, context)).candidates[0].enabled,
      true
    )
  } finally {
    f.cleanup()
  }
})

test('trusted external candidates defer materialization until approval and install through the same service', async () => {
  const f = fixture()
  try {
    skill(f.registry, 'external-analysis')
    const calls: string[] = []
    const service = createCapabilityService({
      ...f.deps,
      confirm: async () => {
        calls.push('approve')
        return true
      }
    })
    const { candidates } = service.rememberExternalCandidates(
      {
        ...session,
        query: 'external',
        registries: [f.registry],
        prepare: async (registry) => {
          calls.push('prepare')
          return registry
        }
      },
      context
    )
    assert.deepEqual(calls, [])
    const result = await service.install(
      {
        ...session,
        candidateId: candidates[0].candidateId,
        reason: 'No app module covers the task'
      },
      context
    )
    assert.equal(result.ok, true)
    assert.deepEqual(calls, ['approve', 'prepare'])
  } finally {
    f.cleanup()
  }
})

test('search handles multi-word partial-match English queries instead of returning zero results', async () => {
  const f = fixture()
  try {
    f.registry.packages.push(
      {
        ...metadata('skill', 'scanpy-deg'),
        title: 'Scanpy Differential Expression',
        summary: 'Single-cell RNA-seq differential expression and volcano plotting',
        category: 'single-cell'
      },
      {
        ...metadata('skill', 'deseq2-bulk'),
        title: 'DESeq2 Differential Expression',
        summary: 'Bulk RNA-seq differential expression testing',
        category: 'transcriptomics'
      },
      {
        ...metadata('mcp', 'pubmed-search'),
        title: 'PubMed Literature',
        summary: 'Search biomedical literature abstracts',
        category: 'literature'
      }
    )
    const service = createCapabilityService(f.deps)
    const result = await service.search(
      { ...session, query: 'scRNA-seq differential expression volcano' },
      context
    )
    assert.deepEqual(
      result.candidates.map((item) => item.id),
      ['scanpy-deg', 'deseq2-bulk']
    )
  } finally {
    f.cleanup()
  }
})

test('search matches continuous Chinese sentences against English metadata and direct Chinese copy', async () => {
  const f = fixture()
  try {
    f.registry.packages.push(
      {
        ...metadata('skill', 'scanpy-deg'),
        title: 'Single-cell differential expression',
        summary: 'Run Scanpy DEG workflow on AnnData objects',
        category: 'single-cell'
      },
      {
        ...metadata('skill', 'deseq2-deg'),
        title: 'DESeq2 DEG',
        summary: 'Bulk differential expression analysis',
        category: 'rnaseq'
      },
      {
        ...metadata('skill', 'pubmed-mcp'),
        title: 'PubMed Literature',
        summary: 'Query PubMed articles',
        category: 'literature'
      },
      {
        ...metadata('skill', 'custom-lab-cn'),
        title: '本地质谱峰提取工具',
        summary: '自定义质谱峰表整理',
        category: 'local'
      }
    )
    const service = createCapabilityService(f.deps)
    const cnResult = await service.search(
      { ...session, query: '帮我做单细胞差异表达分析' },
      context
    )
    assert.deepEqual(
      cnResult.candidates.map((item) => item.id),
      ['scanpy-deg', 'deseq2-deg']
    )
    const normalized = normalizeCapabilityQuery('帮我做单细胞差异表达分析')
    assert.deepEqual(normalized.cjkPhrases, ['差异表达', '单细胞'])
    assert.equal(normalized.expandedConcepts.length, 2)

    const directCn = await service.search({ ...session, query: '质谱峰提取' }, context)
    assert.deepEqual(
      directCn.candidates.map((item) => item.id),
      ['custom-lab-cn']
    )
  } finally {
    f.cleanup()
  }
})

test('search ranks exact id and multi-concept matches above weak single summary matches', async () => {
  const f = fixture()
  try {
    f.registry.packages.push(
      {
        ...metadata('skill', 'weak-summary'),
        title: 'General Helper',
        summary: 'Occasionally mentions deseq2 in passing'
      },
      {
        ...metadata('skill', 'deseq2'),
        title: 'DESeq2',
        summary: 'Differential gene expression'
      },
      {
        ...metadata('skill', 'deseq2-volcano'),
        title: 'DESeq2 Volcano Plot',
        summary: 'Differential expression volcano figure'
      }
    )
    const service = createCapabilityService(f.deps)
    const exact = await service.search({ ...session, query: 'deseq2' }, context)
    assert.equal(exact.candidates[0].id, 'deseq2')
    assert.equal(exact.candidates.at(-1)?.id, 'weak-summary')

    const multi = await service.search({ ...session, query: 'deseq2 volcano' }, context)
    assert.equal(multi.candidates[0].id, 'deseq2-volcano')
  } finally {
    f.cleanup()
  }
})

test('search populates nextAction for install, enable, authenticate, and ready candidates', async () => {
  const f = fixture()
  try {
    const uninstalled = metadata('skill', 'pkg-uninstalled')
    const disabled = skill(f.registry, 'pkg-disabled')
    const readySkill = skill(f.registry, 'pkg-ready')
    const mcpNeedsAuth = metadata('mcp', 'pkg-mcp-auth')
    const mcpReady = metadata('mcp', 'pkg-mcp-ready')
    f.registry.packages.push(uninstalled, mcpNeedsAuth, mcpReady)

    await installPackages(planInstall(f.registry, disabled, f.deps), { agentDir: f.agentDir })
    setEnabled(`skill:${disabled.id}`, false, { agentDir: f.agentDir, logger: silentLogger })
    await installPackages(planInstall(f.registry, readySkill, f.deps), { agentDir: f.agentDir })

    const installedList = [
      ...listInstalledPackages({ agentDir: f.agentDir }),
      {
        id: mcpNeedsAuth.id,
        type: 'mcp' as const,
        version: mcpNeedsAuth.version,
        title: mcpNeedsAuth.title,
        summary: mcpNeedsAuth.summary,
        dir: join(f.agentDir, 'mcp-auth'),
        installedAt: '2026-10-16T00:00:00.000Z',
        installedBy: 'user' as const,
        registry: f.registry.id,
        sha256: mcpNeedsAuth.sha256,
        trust: f.registry.trust,
        enabled: true
      },
      {
        id: mcpReady.id,
        type: 'mcp' as const,
        version: mcpReady.version,
        title: mcpReady.title,
        summary: mcpReady.summary,
        dir: join(f.agentDir, 'mcp-ready'),
        installedAt: '2026-10-16T00:00:00.000Z',
        installedBy: 'user' as const,
        registry: f.registry.id,
        sha256: mcpReady.sha256,
        trust: f.registry.trust,
        enabled: true
      }
    ]

    const service = createCapabilityService({
      ...f.deps,
      listInstalled: () => installedList,
      inspectMcpAuth: async ({ entry }) =>
        entry.id === mcpNeedsAuth.id
          ? { authRequired: 'oauth', authenticated: false }
          : { authRequired: 'api-key', authenticated: true }
    })

    const result = await service.search({ ...session, query: 'pkg' }, context)
    const actions = Object.fromEntries(result.candidates.map((item) => [item.id, item.nextAction]))
    assert.deepEqual(actions, {
      'pkg-uninstalled': 'install',
      'pkg-disabled': 'enable',
      'pkg-ready': 'ready',
      'pkg-mcp-auth': 'authenticate',
      'pkg-mcp-ready': 'ready'
    })
  } finally {
    f.cleanup()
  }
})

test('matcher produces zero false positives for unrelated and pure stop-word queries', async () => {
  const f = fixture()
  try {
    f.registry.packages.push(
      {
        ...metadata('skill', 'scanpy-qc'),
        title: 'Scanpy QC',
        summary: 'Algorithm for single-cell quality control'
      },
      {
        ...metadata('mcp', 'pubmed-search'),
        title: 'PubMed Search',
        summary: 'Search scientific literature'
      }
    )
    const service = createCapabilityService(f.deps)
    for (const query of ['please help me do the', 'kubernetes terraform helm', '帮我请一下做个']) {
      const result = await service.search({ ...session, query }, context)
      assert.equal(result.candidates.length, 0, `expected 0 matches for "${query}"`)
    }
    // Short synonym "go" must not false-match inside "algorithm".
    assert.equal(
      scoreCapabilityMatch('富集通路', {
        id: 'scanpy-qc',
        title: 'Scanpy QC',
        summary: 'Algorithm for single-cell quality control'
      }),
      0
    )
  } finally {
    f.cleanup()
  }
})

test('concurrent unrelated installs both succeed without false plan-change errors', async () => {
  const f = fixture()
  try {
    const first = skill(f.registry, 'analysis-alpha')
    const second = skill(f.registry, 'analysis-beta')
    const decisions = new Map<string, ReturnType<typeof deferred<boolean>>>()
    const requested = new Map<string, ReturnType<typeof deferred<void>>>()
    for (const id of [first.id, second.id]) {
      decisions.set(id, deferred<boolean>())
      requested.set(id, deferred<void>())
    }
    const service = createCapabilityService({
      ...f.deps,
      confirm: async (request) => {
        requested.get(request.root.id)?.resolve()
        return decisions.get(request.root.id)!.promise
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    const firstCandidate = candidates.find((item) => item.id === first.id)!
    const secondCandidate = candidates.find((item) => item.id === second.id)!

    const installFirst = service.install(
      { ...session, candidateId: firstCandidate.candidateId, reason: 'Need alpha' },
      { ...context, toolCallId: 'call-1' }
    )
    const installSecond = service.install(
      { ...session, candidateId: secondCandidate.candidateId, reason: 'Need beta' },
      { ...context, toolCallId: 'call-2' }
    )
    await Promise.all([requested.get(first.id)!.promise, requested.get(second.id)!.promise])

    decisions.get(first.id)!.resolve(true)
    const firstResult = await installFirst
    assert.equal(firstResult.ok, true)

    decisions.get(second.id)!.resolve(true)
    const secondResult = await installSecond
    assert.equal(secondResult.ok, true)
    assert.deepEqual(
      listInstalledPackages({ agentDir: f.agentDir })
        .map((item) => item.id)
        .sort(),
      [first.id, second.id]
    )
  } finally {
    f.cleanup()
  }
})

test('concurrent install does not re-enable an unrelated package installed and disabled during approval', async () => {
  const f = fixture()
  try {
    const unrelated = skill(f.registry, 'analysis-unrelated')
    const target = skill(f.registry, 'analysis-target')
    const targetDecision = deferred<boolean>()
    const targetRequested = deferred<void>()
    const service = createCapabilityService({
      ...f.deps,
      confirm: async (request) => {
        if (request.root.id === target.id) {
          targetRequested.resolve()
          return targetDecision.promise
        }
        return true
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    const targetCandidate = candidates.find((item) => item.id === target.id)!

    const installing = service.install(
      { ...session, candidateId: targetCandidate.candidateId, reason: 'Need target' },
      context
    )
    await targetRequested.promise

    await runPackageMutation(() =>
      installPackages(planInstall(f.registry, unrelated, f.deps), { agentDir: f.agentDir })
    )
    setEnabled(`skill:${unrelated.id}`, false, { agentDir: f.agentDir, logger: silentLogger })

    targetDecision.resolve(true)
    const result = await installing
    assert.equal(result.ok, true)
    assert.equal(
      isEnabled(
        { key: `skill:${unrelated.id}`, source: 'installed-package' },
        { agentDir: f.agentDir, logger: silentLogger }
      ),
      false,
      'an unrelated disabled package must stay disabled'
    )
    assert.equal(
      isEnabled(
        { key: `skill:${target.id}`, source: 'installed-package' },
        { agentDir: f.agentDir, logger: silentLogger }
      ),
      true
    )
  } finally {
    f.cleanup()
  }
})

test('concurrent installs still reject when a shared dependency changes between approval and install', async () => {
  const f = fixture()
  try {
    const shared = skill(f.registry, 'analysis-shared')
    const first = skill(f.registry, 'analysis-first', [
      { type: 'skill', id: shared.id, version: '^1.0.0' }
    ])
    const second = skill(f.registry, 'analysis-second', [
      { type: 'skill', id: shared.id, version: '^1.0.0' }
    ])
    const decisions = new Map<string, ReturnType<typeof deferred<boolean>>>()
    const requested = new Map<string, ReturnType<typeof deferred<void>>>()
    for (const id of [first.id, second.id]) {
      decisions.set(id, deferred<boolean>())
      requested.set(id, deferred<void>())
    }
    const service = createCapabilityService({
      ...f.deps,
      confirm: async (request) => {
        requested.get(request.root.id)?.resolve()
        return decisions.get(request.root.id)!.promise
      }
    })
    const { candidates } = await service.search({ ...session, query: 'analysis' }, context)
    const firstCandidate = candidates.find((item) => item.id === first.id)!
    const secondCandidate = candidates.find((item) => item.id === second.id)!

    const installFirst = service.install(
      { ...session, candidateId: firstCandidate.candidateId, reason: 'Need first' },
      { ...context, toolCallId: 'call-1' }
    )
    const installSecond = service.install(
      { ...session, candidateId: secondCandidate.candidateId, reason: 'Need second' },
      { ...context, toolCallId: 'call-2' }
    )
    await Promise.all([requested.get(first.id)!.promise, requested.get(second.id)!.promise])

    decisions.get(first.id)!.resolve(true)
    assert.equal((await installFirst).ok, true)

    decisions.get(second.id)!.resolve(true)
    await assert.rejects(installSecond, /审批后发生变化/)
  } finally {
    f.cleanup()
  }
})

test('installation rejects when an already-installed dependency is mutated during approval', async () => {
  const f = fixture()
  try {
    const dep = skill(f.registry, 'analysis-dep')
    const root = skill(f.registry, 'analysis-leaf', [
      { type: 'skill', id: dep.id, version: '^1.0.0' }
    ])
    await installPackages(planInstall(f.registry, dep, f.deps), { agentDir: f.agentDir })
    let depSha = listInstalledPackages({ agentDir: f.agentDir }).find(
      (item) => item.id === dep.id
    )!.sha256
    const service = createCapabilityService({
      ...f.deps,
      listInstalled: () =>
        listInstalledPackages({ agentDir: f.agentDir }).map((item) =>
          item.id === dep.id ? { ...item, sha256: depSha } : item
        ),
      confirm: async () => {
        depSha = 'f'.repeat(64)
        return true
      }
    })
    const { candidates } = await service.search({ ...session, query: root.id }, context)
    await assert.rejects(
      service.install(
        { ...session, candidateId: candidates[0].candidateId, reason: 'Need leaf' },
        context
      ),
      /审批后发生变化/
    )
  } finally {
    f.cleanup()
  }
})

test('installing a subcommand wrapper module expands to all sibling subcommands of the tool', async () => {
  const f = fixture()
  try {
    f.registry.packages.push(
      { ...metadata('wrapper', 'module-nf-core-samtools-sort'), title: 'SAMtools sort' },
      { ...metadata('wrapper', 'module-nf-core-samtools-view'), title: 'SAMtools view' },
      { ...metadata('wrapper', 'module-nf-core-samtools-index'), title: 'SAMtools index' },
      { ...metadata('wrapper', 'module-nf-core-abra2'), title: 'ABRA2' },
      { ...metadata('wrapper', 'module-nf-core-abra2fixprefix'), title: 'abra2fixprefix' }
    )
    let approvedRequest: CapabilityApprovalRequest | undefined
    const installedIds: string[] = []
    const service = createCapabilityService({
      ...f.deps,
      confirm: async (request) => {
        approvedRequest = request
        return true
      },
      prepare: async (registry) => registry,
      installPackages: async (plan) => {
        installedIds.push(...plan.packages.map((entry) => entry.id))
        return []
      }
    })
    const { candidates } = await service.search(
      { ...session, query: 'samtools sort', type: 'wrapper' },
      context
    )
    const sortCandidate = candidates.find((item) => item.id === 'module-nf-core-samtools-sort')
    assert.ok(sortCandidate)
    const result = await service.install(
      { ...session, candidateId: sortCandidate.candidateId, reason: 'Sort BAM alignments' },
      context
    )
    assert.equal(result.ok, true)
    assert.deepEqual(
      approvedRequest?.packages.map((item) => item.id),
      [
        'module-nf-core-samtools-sort',
        'module-nf-core-samtools-index',
        'module-nf-core-samtools-view'
      ]
    )
    assert.deepEqual(installedIds, [
      'module-nf-core-samtools-sort',
      'module-nf-core-samtools-index',
      'module-nf-core-samtools-view'
    ])

    // Unrelated prefix-sharing tools (abra2 vs abra2fixprefix) must never merge.
    approvedRequest = undefined
    installedIds.length = 0
    const abraSearch = await service.search(
      { ...session, query: 'abra2', type: 'wrapper' },
      context
    )
    const abraCandidate = abraSearch.candidates.find((item) => item.id === 'module-nf-core-abra2')
    assert.ok(abraCandidate)
    const abraResult = await service.install(
      { ...session, candidateId: abraCandidate.candidateId, reason: 'Run ABRA2' },
      context
    )
    assert.equal(abraResult.ok, true)
    const abraApproved = approvedRequest as CapabilityApprovalRequest | undefined
    assert.deepEqual(
      abraApproved?.packages.map((item) => item.id),
      ['module-nf-core-abra2']
    )
    assert.deepEqual(installedIds, ['module-nf-core-abra2'])
  } finally {
    f.cleanup()
  }
})

test('capability_install tracks plugin install lifecycle in pluginInstallJobs', async () => {
  const { createPluginInstallJobs } = await import('../src/main/agent/plugins/plugin-install-jobs')
  const f = fixture()
  try {
    const pluginPkg = metadata('plugin', 'metabolomics')
    pluginPkg.title = 'Metabolomics'
    f.registry.packages.push(pluginPkg)
    const installJobs = createPluginInstallJobs()
    let seenRunning = false
    const service = createCapabilityService({
      ...f.deps,
      installJobs,
      prepare: async (reg) => {
        const current = installJobs.list()
        seenRunning = current.some(
          (job) =>
            job.pluginId === 'metabolomics' && job.state === 'running' && job.action === 'install'
        )
        return reg
      },
      installPackages: async () => []
    })
    const found = await service.search(
      { ...session, query: 'metabolomics', type: 'plugin' },
      context
    )
    assert.equal(found.candidates.length, 1)
    const res = await service.install(
      { ...session, candidateId: found.candidates[0].candidateId, reason: 'Run LC-MS' },
      context
    )
    assert.equal(res.ok, true)
    assert.equal(seenRunning, true)
    const jobs = installJobs.list()
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].pluginId, 'metabolomics')
    assert.equal(jobs[0].state, 'succeeded')
    assert.equal(jobs[0].action, 'install')
  } finally {
    f.cleanup()
  }
})

test('capability_install tracks MCP install lifecycle in installJobs with packageType=mcp', async () => {
  const { createPluginInstallJobs } = await import('../src/main/agent/plugins/plugin-install-jobs')
  const f = fixture()
  try {
    const mcpPkg = metadata('mcp', 'pubmed')
    mcpPkg.title = 'PubMed'
    f.registry.packages.push(mcpPkg)
    const installJobs = createPluginInstallJobs()
    let seenRunning = false
    const service = createCapabilityService({
      ...f.deps,
      installJobs,
      prepare: async (reg) => {
        const current = installJobs.list()
        seenRunning = current.some(
          (job) =>
            job.pluginId === 'pubmed' &&
            job.packageType === 'mcp' &&
            job.state === 'running' &&
            job.action === 'install'
        )
        return reg
      },
      installPackages: async () => []
    })
    const found = await service.search({ ...session, query: 'pubmed', type: 'mcp' }, context)
    assert.equal(found.candidates.length, 1)
    const res = await service.install(
      { ...session, candidateId: found.candidates[0].candidateId, reason: 'Search PubMed' },
      context
    )
    assert.equal(res.ok, true)
    assert.equal(seenRunning, true)
    const jobs = installJobs.list()
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].pluginId, 'pubmed')
    assert.equal(jobs[0].packageType, 'mcp')
    assert.equal(jobs[0].state, 'succeeded')
    assert.equal(jobs[0].action, 'install')
  } finally {
    f.cleanup()
  }
})

test('capability_search preserves wrapper tools on returned candidates for tool-to-wrapper lookup', async () => {
  const f = fixture()
  try {
    const service = createCapabilityService({
      ...f.deps,
      listLocalInstalledCapabilities: async () => [
        {
          type: 'wrapper',
          id: 'nf-core/workflows/scrnaseq',
          title: 'scRNA-seq',
          summary: 'Single-cell RNA-seq quantification pipeline',
          enabled: true,
          source: 'local',
          tools: ['starsolo', 'alevin', 'kallisto', 'cellranger']
        }
      ]
    })
    const res = await service.search(
      { ...session, query: 'STARsolo', type: 'wrapper' },
      context
    )
    assert.equal(res.candidates.length, 1)
    assert.equal(res.candidates[0].id, 'nf-core/workflows/scrnaseq')
    assert.deepEqual(res.candidates[0].tools, ['starsolo', 'alevin', 'kallisto', 'cellranger'])
  } finally {
    f.cleanup()
  }
})

test('capability_search direct tool queries ("STAR", "salmon") outrank concept-expanded sibling aligners (hisat2)', async () => {
  const { createCapabilitySearchIndex, searchCapabilityIndex } = await import(
    '../src/main/agent/packages/capability-matcher'
  )
  const index = createCapabilitySearchIndex([
    {
      id: 'module-nf-core-hisat2-align',
      title: 'hisat2 align',
      summary: 'Align RNA-seq reads with HISAT2'
    },
    {
      id: 'subworkflow-nf-core-fastq-align-hisat2',
      title: 'HISAT2 align + samtools stats',
      summary: 'Align RNA-seq FASTQ reads with HISAT2'
    },
    {
      id: 'module-nf-core-star-genomegenerate',
      title: 'STAR genomeGenerate',
      summary: 'Build a STAR genome index for a reference genome',
      tools: ['star']
    },
    {
      id: 'workflow-nf-core-scrnaseq',
      title: 'nf-core/scrnaseq',
      summary: 'Pipeline for processing 10x Genomics single cell rnaseq data',
      tools: ['kallisto', 'star', 'simpleaf', 'cellranger', 'starsolo']
    },
    {
      id: 'module-nf-core-salmon-quant',
      title: 'salmon quant',
      summary: 'Quantify transcript expression with Salmon',
      tools: ['salmon']
    }
  ])

  const starHits = searchCapabilityIndex(index, 'STAR', 5)
  assert.ok(
    starHits[0]?.entry.id === 'module-nf-core-star-genomegenerate' ||
      starHits[0]?.entry.id === 'workflow-nf-core-scrnaseq',
    `expected STAR wrapper at #1, got ${starHits[0]?.entry.id}`
  )
  assert.ok(
    starHits.slice(0, 2).every((h) => h.entry.id !== 'module-nf-core-hisat2-align'),
    `hisat2-align must not outrank STAR wrappers: ${starHits.map((h) => h.entry.id).join(', ')}`
  )

  const salmonHits = searchCapabilityIndex(index, 'salmon', 5)
  assert.equal(salmonHits[0]?.entry.id, 'module-nf-core-salmon-quant')
})
