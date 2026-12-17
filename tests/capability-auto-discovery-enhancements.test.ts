import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildActionableCapabilityPrelude,
  CAPABILITY_PRELUDE_CUSTOM_TYPE
} from '../src/main/agent/engine/phi-extension/lib/capability-discovery'
import { buildCatalogBm25Index } from '../src/main/agent/engine/phi-extension/lib/capability-bm25'
import {
  discoverTaskCapabilities,
  inspectToolResultGuidance,
  scanWorkspaceFileExtensions,
  unmanagedPackageInstallReason,
  type CatalogCapabilityEntry,
  type DiscoveryContext
} from '../src/main/agent/engine/phi-extension'
import { remoteAgentSupportedToolNames } from '../src/main/agent/agents/remote-agent-tools'
import {
  buildMainDiscoveryContext,
  extractInstalledPluginIdsFromInstallResult
} from '../src/main/agent/engine/in-process/session-discovery-helpers'
import { toCatalogEntriesFromSnapshot } from '../src/main/agent/engine/in-process/live-resource-prompt'
import { sessionCapabilityCatalog } from '../src/main/agent/engine/in-process/session-resource-input'
import { renderCapabilitiesBlock } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import { rpcPromptPolicy } from '../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy'
import {
  createCapabilitySearchIndex,
  searchCapabilityIndex
} from '../src/main/agent/packages/capability-matcher'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import { skillVersionDir, writeSkillsRegistry } from '../src/main/agent/packages/store'
import type { LocalRegistry } from '../src/main/agent/packages/types'
import { extractWrapperManifestTools } from '../src/main/agent/wrappers/composition/manifest'

test('Step 1: scanWorkspaceFileExtensions discovers compound & single omics extensions and skips hidden/build dirs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-ws-signals-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  mkdirSync(join(dir, 'data', 'raw'), { recursive: true })
  mkdirSync(join(dir, '.git'), { recursive: true })
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })

  writeFileSync(join(dir, 'README.md'), '# Study\n')
  writeFileSync(join(dir, 'data', 'cohort.h5ad'), '')
  writeFileSync(join(dir, 'data', 'raw', 'sample1_R1.fastq.gz'), '')
  writeFileSync(join(dir, 'data', 'variants.vcf.gz'), '')
  writeFileSync(join(dir, '.git', 'hidden.h5ad'), '')
  writeFileSync(join(dir, 'node_modules', 'pkg', 'ignored.bam'), '')

  const exts = scanWorkspaceFileExtensions(dir)
  assert.deepEqual(exts, ['fastq.gz', 'h5ad', 'vcf.gz'])
})

test('Step 1: workspaceFileExtensions surfaces matching official capabilities on generic prompts without affecting pure discussions', () => {
  const catalog: CatalogCapabilityEntry[] = [
    {
      ref: {
        kind: 'plugin',
        source: 'official_package',
        packageId: 'single-cell',
        id: 'single-cell'
      },
      title: 'Single-Cell RNA-seq',
      summary: 'Scanpy and AnnData single-cell analysis workflows',
      generation: 'gen-1',
      executionLocality: 'worker_local',
      installed: false
    },
    {
      ref: {
        kind: 'wrapper',
        source: 'official_package',
        packageId: 'nf-core/modules/fastqc',
        id: 'nf-core/modules/fastqc'
      },
      title: 'FastQC',
      summary: 'Quality control for FASTQ reads',
      inputs: ['fastq.gz', 'fastq'],
      generation: 'gen-1',
      executionLocality: 'target_bound',
      installed: false
    }
  ]

  const baseCtx: DiscoveryContext = {
    projectId: '/tmp/study',
    taskGoal: '帮我分析这个目录里的数据',
    role: 'main',
    mode: 'direct',
    executionHost: 'local',
    platform: process.platform,
    catalogGeneration: 'gen-1',
    permissionVersion: 1,
    envFingerprint: 'unbound',
    registeredTools: ['capability_search', 'capability_install'],
    workspaceFileExtensions: ['h5ad', 'fastq.gz']
  }

  const delivery = discoverTaskCapabilities({ catalog, context: baseCtx, mode: 'inject' })
  const deliveredIds = delivery.delivered.map((d) => d.capability.id)
  assert.ok(deliveredIds.includes('single-cell'), 'h5ad workspace signal should recall single-cell')
  assert.ok(
    deliveredIds.includes('nf-core/modules/fastqc'),
    'fastq.gz workspace signal should recall fastqc wrapper'
  )
  assert.ok(
    delivery.delivered.some((d) => d.matchedBy.includes('workspace:.h5ad')),
    'matchedBy must record workspace:.h5ad provenance'
  )
  assert.ok(delivery.injectedBlock?.includes('<phi_task_candidates'))

  // Pure conceptual discussion must still yield zero candidates
  const discussion = discoverTaskCapabilities({
    catalog,
    context: { ...baseCtx, taskGoal: 'h5ad 和 rds 有什么区别？' },
    mode: 'inject'
  })
  assert.equal(discussion.delivered.length, 0)
})

test('Step 2: rpcPromptPolicy validates capabilities.catalogPackages for remote SSH discovery', () => {
  const validated = rpcPromptPolicy({
    schema: 1,
    nonce: 'a'.repeat(32),
    phiSessionId: 'sess-ssh-1',
    projectId: 'proj-ssh-1',
    projectRoot: '/cluster/study',
    contextRoot: '/cluster/study',
    hostAlias: 'hpc-1',
    generation: 1,
    workMode: 'auto',
    contextFiles: [],
    capabilities: {
      wrappers: [{ id: 'nf-core/modules/fastqc', title: 'FastQC' }],
      catalogPackages: [
        {
          id: 'single-cell',
          type: 'plugin',
          title: 'Single-Cell',
          summary: 'scRNA-seq workflows',
          installed: false
        }
      ]
    }
  })
  assert.equal(validated.capabilities?.catalogPackages?.length, 1)
  assert.equal(validated.capabilities?.catalogPackages?.[0]?.id, 'single-cell')
  assert.equal(validated.capabilities?.catalogPackages?.[0]?.installed, false)
})

test('Step 3: capability_install resolves official:<type>:<id> authoritatively from official registry and requires user approval', async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-cap-official-install-'))
  t.after(() => rmSync(agentDir, { recursive: true, force: true }))

  const officialRegistry: LocalRegistry = {
    schema: 1,
    source: 'official',
    trust: 'official',
    root: agentDir,
    packages: [
      {
        type: 'plugin',
        id: 'spatial-transcriptomics',
        version: '1.0.0',
        title: 'Spatial Transcriptomics',
        summary: 'Visium and spatial omics analysis',
        archive: 'spatial.tar.gz',
        sha256: '0'.repeat(64),
        size: 1024,
        dependsOn: []
      }
    ]
  }

  const approvalCalls: Array<{ candidateId: string; rootId: string }> = []
  const service = createCapabilityService({
    agentDir,
    loadRegistries: async () => ({ registries: [officialRegistry], errors: [] }),
    confirm: async (req) => {
      approvalCalls.push({ candidateId: req.candidateId, rootId: req.root.id })
      return false // User declines -> verifies full authoritative resolution + mandatory approval gate
    }
  })

  const res = await service.install(
    {
      runtimeSessionId: 'rt-1',
      candidateId: 'official:plugin:spatial-transcriptomics',
      reason: 'Need spatial transcriptomics plugin'
    },
    { originSessionId: 'rt-1' }
  )
  assert.equal(res.status, 'denied')
  assert.deepEqual(approvalCalls, [
    { candidateId: 'official:plugin:spatial-transcriptomics', rootId: 'spatial-transcriptomics' }
  ])

  // Unknown official package ID must be rejected
  await assert.rejects(
    () =>
      service.install(
        {
          runtimeSessionId: 'rt-1',
          candidateId: 'official:plugin:nonexistent-pack',
          reason: 'Should fail'
        },
        { originSessionId: 'rt-1' }
      ),
    /安装候选无效或已过期/
  )
})

test('Adversarial: generic .csv/.tsv and pure chitchat do not spam workspace-only candidates', () => {
  const catalog: CatalogCapabilityEntry[] = [
    {
      ref: { kind: 'wrapper', source: 'official_package', packageId: 'deseq2', id: 'deseq2' },
      title: 'DESeq2 Differential Expression',
      summary: 'Differential expression from count matrices',
      inputs: ['csv', 'tsv'],
      generation: 'gen-1',
      executionLocality: 'worker_local',
      installed: false
    },
    {
      ref: {
        kind: 'plugin',
        source: 'official_package',
        packageId: 'single-cell',
        id: 'single-cell'
      },
      title: 'Single-Cell RNA-seq',
      summary: 'Scanpy workflows',
      generation: 'gen-1',
      executionLocality: 'worker_local',
      installed: false
    }
  ]
  const baseCtx: DiscoveryContext = {
    projectId: '/tmp/study',
    taskGoal: '帮我修改一下 README.md 的拼写错误',
    role: 'main',
    mode: 'direct',
    executionHost: 'local',
    platform: process.platform,
    catalogGeneration: 'gen-1',
    permissionVersion: 1,
    envFingerprint: 'unbound',
    registeredTools: ['capability_search', 'capability_install'],
    workspaceFileExtensions: ['csv', 'tsv']
  }

  // Generic tabular extensions must NOT standalone-trigger on unrelated prompts
  const unrelatedCsv = discoverTaskCapabilities({ catalog, context: baseCtx, mode: 'inject' })
  assert.equal(unrelatedCsv.delivered.length, 0)

  // Pure chitchat must NOT trigger workspace-only recall even with .h5ad present
  const chitchat = discoverTaskCapabilities({
    catalog,
    context: { ...baseCtx, taskGoal: '你好！', workspaceFileExtensions: ['h5ad'] },
    mode: 'inject'
  })
  assert.equal(chitchat.delivered.length, 0)

  // Read-only plan_review mode must not tell agent to call capability_install in preparation
  const planReview = discoverTaskCapabilities({
    catalog,
    context: {
      ...baseCtx,
      mode: 'plan_review',
      taskGoal: '帮我分析这个目录里的单细胞数据',
      workspaceFileExtensions: ['h5ad']
    },
    mode: 'inject'
  })
  assert.equal(planReview.delivered.length, 1)
  assert.equal(planReview.delivered[0]?.nextAction?.tool, 'capability_search')
  assert.doesNotMatch(planReview.delivered[0]?.preparation ?? '', /call capability_install/)
})

test('Adversarial: buildMainDiscoveryContext scans workspace extensions on remote SSH worker cwd', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-ssh-worker-cwd-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'sample.fastq.gz'), '')

  const ctx = buildMainDiscoveryContext({
    record: { executionHost: 'ssh', projectId: 'proj-ssh' },
    cwd: dir,
    prompt: '请帮我处理这个数据',
    workMode: 'auto',
    isPlanReview: false,
    hasActivePlanExecution: false,
    snapshot: { personaMarkdown: '' },
    permissionVersion: 1,
    customToolNames: ['capability_search', 'capability_install'],
    sessionToolNames: ['read']
  })
  assert.equal(ctx.executionHost, 'ssh')
  assert.deepEqual(ctx.workspaceFileExtensions, ['fastq.gz'])
})

test('Adversarial: PlanStep capability_install emits direct wrapper_inspect invokeHint on install and refreshOnly', async () => {
  let failOnce = true
  const tools = buildCapabilityTools(
    async (method) => {
      if (method === 'capabilities.install') {
        return {
          ok: true,
          installed: true,
          root: { type: 'wrapper', id: 'module-nf-core-fastqc', version: '1.0.0' }
        }
      }
      return {}
    },
    {
      runtimeSessionId: 'rt-planstep',
      wrapperInvokeMode: 'direct',
      onInstalled: async () => {
        if (failOnce) {
          failOnce = false
          throw new Error('transient refresh failure')
        }
      }
    }
  )
  const installTool = tools.find((tool) => tool.name === 'capability_install')!
  const first = await installTool.execute(
    'tc-1',
    { candidateId: 'official:wrapper:module-nf-core-fastqc', reason: 'Run QC' },
    undefined,
    undefined
  )
  assert.equal(first.isError, true)

  const retried = await installTool.execute(
    'tc-2',
    { candidateId: 'official:wrapper:module-nf-core-fastqc', reason: 'Run QC', refreshOnly: true },
    undefined,
    undefined
  )
  assert.notEqual(retried.isError, true)
  const details = retried.details as { invokeHint?: { tool?: string; wrapperId?: string } }
  assert.equal(details.invokeHint?.tool, 'wrapper_inspect')
  assert.equal(details.invokeHint?.wrapperId, 'nf-core/modules/fastqc')
})

test('Adversarial: extractInstalledPluginIdsFromInstallResult tracks newly installed plugins for SSH dedupe', () => {
  assert.deepEqual(
    extractInstalledPluginIdsFromInstallResult({
      ok: true,
      installed: true,
      root: { type: 'plugin', id: 'single-cell' },
      packages: [
        { type: 'plugin', id: 'single-cell' },
        { type: 'plugin', id: 'spatial-extra' },
        { type: 'wrapper', id: 'nf-core/modules/fastqc' }
      ]
    }),
    ['single-cell', 'spatial-extra']
  )
  assert.deepEqual(
    extractInstalledPluginIdsFromInstallResult({
      ok: false,
      installed: false,
      root: { type: 'plugin', id: 'denied-pack' }
    }),
    []
  )

  // Once merged into snapshot.capabilityCatalog.installedPluginIds, toCatalogEntriesFromSnapshot
  // must stop surfacing the plugin as an uninstalled catalogPackage.
  const entries = toCatalogEntriesFromSnapshot(
    {
      personaMarkdown: '',
      capabilityCatalog: {
        generation: 'gen-2',
        installedWrappers: [],
        installedPluginIds: ['single-cell'],
        catalogPackages: [
          {
            id: 'single-cell',
            type: 'plugin',
            title: 'Single-Cell',
            summary: 'scRNA-seq workflows'
          },
          {
            id: 'proteomics',
            type: 'plugin',
            title: 'Proteomics',
            summary: 'Mass-spec proteomics workflows'
          }
        ]
      }
    },
    []
  )
  assert.equal(
    entries.some((e) => e.ref.kind === 'plugin' && e.ref.id === 'single-cell'),
    false
  )
  assert.equal(
    entries.some((e) => e.ref.kind === 'plugin' && e.ref.id === 'proteomics'),
    true
  )
})

test('Adversarial: official capability_install returns already_ready without redundant approval when already installed and enabled', async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-cap-already-ready-'))
  t.after(() => rmSync(agentDir, { recursive: true, force: true }))

  const installedDir = skillVersionDir('scanpy-qc', '1.0.0', agentDir)
  mkdirSync(installedDir, { recursive: true })
  writeFileSync(
    join(installedDir, 'phi-package.yaml'),
    [
      'schemaVersion: 1',
      'type: skill',
      'id: scanpy-qc',
      'version: 1.0.0',
      'title: Scanpy QC',
      'summary: scRNA-seq QC',
      ''
    ].join('\n')
  )
  writeFileSync(
    join(installedDir, 'SKILL.md'),
    '---\nname: scanpy-qc\ndescription: scRNA-seq QC\n---\n'
  )
  writeFileSync(
    join(installedDir, '.source.json'),
    JSON.stringify({
      registry: 'official',
      id: 'scanpy-qc',
      type: 'skill',
      version: '1.0.0',
      trust: 'official',
      sha256: 'a'.repeat(64),
      installedAt: new Date().toISOString(),
      installedBy: 'user'
    })
  )
  writeSkillsRegistry(
    {
      version: 1,
      skills: {
        'scanpy-qc': {
          version: '1.0.0',
          installedAt: new Date().toISOString()
        }
      }
    },
    agentDir
  )

  const officialRegistry: LocalRegistry = {
    schema: 1,
    source: 'official',
    trust: 'official',
    root: agentDir,
    packages: [
      {
        type: 'skill',
        id: 'scanpy-qc',
        version: '1.0.0',
        title: 'Scanpy QC',
        summary: 'scRNA-seq QC',
        archive: 'scanpy-qc.tar.gz',
        sha256: 'a'.repeat(64),
        size: 1024,
        dependsOn: []
      }
    ]
  }

  let confirmCalls = 0
  const service = createCapabilityService({
    agentDir,
    loadRegistries: async () => ({ registries: [officialRegistry], errors: [] }),
    confirm: async () => {
      confirmCalls += 1
      return true
    }
  })

  const result = await service.install(
    {
      runtimeSessionId: 'rt-already',
      candidateId: 'official:skill:scanpy-qc',
      reason: 'Need Scanpy QC skill'
    },
    { originSessionId: 'rt-already' }
  )
  assert.equal(result.ok, true)
  assert.equal(result.status, 'already_ready')
  assert.equal(confirmCalls, 0)
})

test('Adversarial: execution-harness omits phantom capability_search for General and remoteAgentSupportedToolNames includes resource_search', () => {
  const generalTools = new Set(['bash', 'read', 'env_request'])
  const blockReason = unmanagedPackageInstallReason(
    'bash',
    { command: 'pip install scanpy' },
    generalTools
  )
  assert.ok(blockReason?.includes('`env_request`'))
  assert.doesNotMatch(blockReason ?? '', /capability_search/)

  const guidance = inspectToolResultGuidance({
    toolName: 'bash',
    resultText: 'ModuleNotFoundError: No module named scanpy',
    activeTools: generalTools
  }).guidance
  assert.ok(guidance?.includes('`env_request`'))
  assert.doesNotMatch(guidance ?? '', /capability_search/)

  assert.equal(remoteAgentSupportedToolNames().has('resource_search'), true)
})

test('Discovery ranking: synonym-group dedup keeps installed FastQC above uninstalled subworkflow, recalls ZH clinical/literature MCPs, and enriches connected MCP & plugin specialist metadata', () => {
  const catalog: CatalogCapabilityEntry[] = [
    {
      ref: {
        kind: 'wrapper',
        id: 'module-nf-core-fastqc',
        source: 'official_package',
        packageId: 'module-nf-core-fastqc'
      },
      title: 'FastQC',
      summary: 'Run FastQC quality checks on FASTQ files.',
      generation: 'g1',
      executionLocality: 'worker_local',
      installed: true,
      active: true
    },
    {
      ref: {
        kind: 'wrapper',
        id: 'subworkflow-nf-core-fastq-fastqc-umitools-fastp',
        source: 'official_package',
        packageId: 'subworkflow-nf-core-fastq-fastqc-umitools-fastp'
      },
      title: 'FASTQ QC + UMI + fastp',
      summary: 'Run FastQC, UMI-tools, and fastp quality control on FASTQ files.',
      generation: 'g1',
      executionLocality: 'worker_local',
      installed: false
    },
    {
      ref: {
        kind: 'mcp',
        id: 'clinical-trials',
        source: 'official_package',
        packageId: 'clinical-trials',
        server: 'clinical-trials'
      },
      title: 'Clinical Trials',
      summary: 'Search ClinicalTrials.gov studies by NCT ID, phase, and condition.',
      generation: 'g1',
      executionLocality: 'desktop_remote_safe',
      installed: false
    },
    {
      ref: {
        kind: 'skill',
        id: 'literature-review',
        source: 'official_package',
        packageId: 'literature-review'
      },
      title: 'literature-review',
      summary: 'Systematic biomedical literature search and synthesis.',
      generation: 'g1',
      executionLocality: 'worker_local',
      installed: false
    },
    {
      ref: {
        kind: 'plugin',
        id: 'single-cell',
        source: 'official_package',
        packageId: 'single-cell'
      },
      title: 'Single-Cell',
      summary: 'Single-cell RNA-seq analysis workflows.',
      generation: 'g1',
      executionLocality: 'worker_local',
      installed: true,
      active: true
    }
  ]

  // 1. Installed FastQC must rank above uninstalled multi-tool subworkflow on FASTQ QC prompt
  const qcDelivery = discoverTaskCapabilities({
    catalog,
    context: {
      projectId: 'p1',
      taskGoal:
        '我目录里有 data/sample_R1.fastq 和 data/sample_R2.fastq，帮我检查测序碱基质量分布并给出质控摘要。',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: process.platform,
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'env1',
      workspaceFileExtensions: ['fastq']
    },
    mode: 'inject'
  })
  assert.equal(qcDelivery.delivered[0]?.capability.id, 'module-nf-core-fastqc')
  assert.equal(qcDelivery.delivered[0]?.availability, 'callable')
  assert.equal(qcDelivery.delivered[0]?.nextAction?.tool, 'Wrapper')

  // 2. Pure Chinese zero-hint clinical trials & literature review prompt recalls official MCP & skill
  const clinicalDelivery = discoverTaskCapabilities({
    catalog,
    context: {
      projectId: 'p2',
      taskGoal:
        '帮我查一下 2024 年以来针对 KRAS G12C 突变非小细胞肺癌的 III 期临床试验进展，以及相关的权威文献综述。',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: process.platform,
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'env1'
    },
    mode: 'inject'
  })
  const recalledIds = clinicalDelivery.delivered.map((c) => c.capability.id)
  assert.ok(
    recalledIds.includes('clinical-trials'),
    `expected clinical-trials in ${recalledIds.join(', ')}`
  )
  assert.ok(
    recalledIds.includes('literature-review'),
    `expected literature-review in ${recalledIds.join(', ')}`
  )

  // 3. Installed plugin candidate carries a non-empty nextAction fallback
  const pluginDelivery = discoverTaskCapabilities({
    catalog,
    context: {
      projectId: 'p3',
      taskGoal: '帮我做单细胞转录组质控分析',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: process.platform,
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'env1'
    },
    mode: 'inject'
  })
  const scPlugin = pluginDelivery.delivered.find(
    (c) => c.capability.kind === 'plugin' && c.capability.id === 'single-cell'
  )
  assert.equal(scPlugin?.nextAction?.tool, 'capability_search')

  // 4. toCatalogEntriesFromSnapshot enriches connected MCP summaries/aliases and specialist plugin aliases
  const snapshotEntries = toCatalogEntriesFromSnapshot(
    {
      personaMarkdown: '',
      phiAgents: [
        {
          name: 'SingleCell',
          description: 'Single-cell specialist',
          pluginId: 'single-cell',
          invocation: 'tool'
        } as never
      ],
      capabilityCatalog: {
        generation: 'g1',
        installedWrappers: [],
        installedPluginIds: ['single-cell'],
        catalogPackages: [
          {
            id: 'omics-sniffer',
            type: 'mcp',
            title: 'Omics Sniffer',
            summary: 'Search harmonized public multi-omics datasets across 30+ repositories',
            executionLocality: 'desktop_remote_safe'
          }
        ]
      }
    },
    [
      {
        name: 'mcp__omics_sniffer_search_omics_datasets',
        server: 'omics-sniffer',
        tool: 'search_omics_datasets',
        active: true
      }
    ]
  )
  const mcpEntry = snapshotEntries.find((e) => e.ref.kind === 'mcp')
  assert.ok(mcpEntry?.summary?.includes('public multi-omics datasets'))
  assert.ok(mcpEntry?.aliases?.includes('omics-sniffer'))
  const specialistEntry = snapshotEntries.find(
    (e) => e.ref.kind === 'specialist' && e.ref.id === 'SingleCell'
  )
  assert.ok(specialistEntry?.aliases?.includes('single-cell'))
})

test('Contextual capability prelude emits for installable MCP/Plugin and suppresses when higher-ranked callable of same kind exists', () => {
  const catalog: CatalogCapabilityEntry[] = [
    {
      ref: {
        kind: 'mcp',
        source: 'official_package',
        packageId: 'clinical-trials',
        id: 'clinical-trials'
      },
      title: 'Clinical Trials',
      summary: 'Search ClinicalTrials.gov studies, status, and results',
      generation: 'g1',
      executionLocality: 'desktop_remote_safe',
      installed: false
    },
    {
      ref: {
        kind: 'mcp',
        source: 'official_package',
        packageId: 'omics-sniffer',
        id: 'omics-sniffer',
        server: 'omics-sniffer'
      },
      title: 'Omics Sniffer',
      summary: 'Search public multi-omics datasets across 30+ repositories',
      generation: 'g1',
      executionLocality: 'desktop_remote_safe',
      installed: true,
      enabled: true,
      active: true
    }
  ]

  // 1. Installable MCP with no higher-ranked callable MCP -> emits contextual prelude
  const installableDelivery = discoverTaskCapabilities({
    catalog,
    context: {
      projectId: 'p-prelude-1',
      taskGoal: '帮我查一下 KRAS G12C 突变非小细胞肺癌的 III 期临床试验进展',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: process.platform,
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'env1',
      registeredTools: ['capability_search', 'capability_install']
    },
    mode: 'inject'
  })
  const prelude = buildActionableCapabilityPrelude(installableDelivery.delivered, catalog)
  assert.ok(prelude, 'expected contextual prelude for installable clinical-trials MCP')
  assert.match(prelude, /<phi_capability_prelude>/)
  assert.match(prelude, /official:mcp:clinical-trials/)
  assert.match(prelude, /capability_install/)

  // 2. When a higher-ranked callable MCP covers the task, lower-ranked installable MCPs are suppressed
  const callableDelivery = discoverTaskCapabilities({
    catalog: [
      catalog[1]!,
      {
        ref: { kind: 'mcp', source: 'official_package', packageId: 'geo-extra', id: 'geo-extra' },
        title: 'GEO Extra',
        summary: 'Extra public multi-omics datasets search',
        generation: 'g1',
        executionLocality: 'desktop_remote_safe',
        installed: false
      }
    ],
    context: {
      projectId: 'p-prelude-2',
      taskGoal: '检索公开组学数据库中的肝细胞癌单细胞转录组公开数据集',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: process.platform,
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'env1',
      registeredTools: ['capability_search', 'capability_install']
    },
    mode: 'inject'
  })
  assert.equal(callableDelivery.delivered[0]?.capability.id, 'omics-sniffer')
  assert.equal(callableDelivery.delivered[0]?.availability, 'callable')
  const suppressedPrelude = buildActionableCapabilityPrelude(callableDelivery.delivered, catalog)
  assert.equal(suppressedPrelude, undefined)
  assert.equal(CAPABILITY_PRELUDE_CUSTOM_TYPE, 'phi-capability-prelude')
})

test('Discovery ranking: BM25F ranks 10x workflow and SingleCell specialist in top-2 without magic bonuses, and exact tool declarations resolve STARsolo to #1', () => {
  const extractedTools = extractWrapperManifestTools({
    params: {
      aligner: {
        kind: 'option',
        type: 'string',
        required: false,
        enum: ['alevin', 'cellranger', 'kallisto', 'simpleaf', 'star', 'starsolo', 'none']
      },
      star_index: {
        kind: 'input',
        type: 'directory',
        required: false,
        assetKind: 'star_index'
      }
    },
    outputs: {
      counts: { type: 'directory', path: 'counts', primary: true }
    }
  })
  assert.deepEqual(extractedTools, [
    'alevin',
    'cellranger',
    'kallisto',
    'simpleaf',
    'star',
    'starsolo'
  ])

  const parsedCatalog = sessionCapabilityCatalog({
    generation: 'g1',
    installedWrappers: [
      {
        id: 'nf-core/workflows/scrnaseq',
        title: 'nf-core/scrnaseq',
        summary: 'Pipeline for processing 10x Genomics single cell rnaseq data',
        packageId: 'workflow-nf-core-scrnaseq',
        source: 'official_package',
        executionLocality: 'worker_local',
        tools: extractedTools
      },
      {
        id: 'nf-core/modules/simpleaf-quant',
        title: 'simpleaf quant',
        summary: 'Quantify single-cell RNA-seq reads with alevin-fry via simpleaf',
        packageId: 'module-nf-core-simpleaf-quant',
        source: 'official_package',
        executionLocality: 'worker_local',
        tools: ['simpleaf']
      },
      {
        id: 'nf-core/modules/simpleaf-index',
        title: 'simpleaf index',
        summary: 'Build a single-cell RNA-seq reference index for simpleaf',
        packageId: 'module-nf-core-simpleaf-index',
        source: 'official_package',
        executionLocality: 'worker_local',
        tools: ['simpleaf']
      }
    ],
    catalogPackages: [
      {
        type: 'plugin',
        id: 'genomics',
        title: 'Genomics',
        summary: 'Variant calling and genomics analysis with pathways and data reports',
        source: 'official_package',
        executionLocality: 'worker_local'
      }
    ]
  })
  assert.ok(parsedCatalog)
  assert.deepEqual(parsedCatalog.installedWrappers[0]?.tools, extractedTools)

  // 1. <phi_capabilities> exposes declared tools inline so LLM sees STARsolo without 80-char truncation hiding it
  const capBlock = renderCapabilitiesBlock({ wrappers: parsedCatalog.installedWrappers })
  assert.match(capBlock, /nf-core\/workflows\/scrnaseq.*\[tools:.*starsolo/)

  // 2. capability_search BM25 index resolves concrete tool name "starsolo" directly to nf-core/workflows/scrnaseq
  const searchIndex = createCapabilitySearchIndex(
    parsedCatalog.installedWrappers.map((w) => ({
      id: w.id,
      title: w.title,
      summary: w.summary,
      tools: w.tools
    }))
  )
  const starsoloHits = searchCapabilityIndex(searchIndex, 'starsolo', 5)
  assert.equal(starsoloHits[0]?.entry.id, 'nf-core/workflows/scrnaseq')

  // 3. Task-scoped discovery: generic 10x prompt puts workflow + SingleCell in top-2 via BM25F
  const catalog = toCatalogEntriesFromSnapshot(
    {
      personaMarkdown: '',
      phiAgents: [
        {
          name: 'SingleCell',
          description:
            'Single-cell RNA-seq analysis specialist for 10x datasets and cell-cycle/pathway scoring',
          pluginId: 'single-cell',
          invocation: 'tool'
        } as never
      ],
      capabilityCatalog: parsedCatalog
    },
    []
  )

  const genericDelivery = discoverTaskCapabilities({
    catalog,
    context: {
      projectId: 'p-fig2a',
      taskGoal:
        'Workspace directory data/ contains raw 10x Genomics single-cell RNA-seq FASTQ files and data/samples.tsv. Quantify raw gene expression from the FASTQ reads, isolate hepatocytes, and characterize metabolic pathways vs cell-cycle reactivation.',
      role: 'main',
      mode: 'direct',
      executionHost: 'ssh',
      platform: 'linux',
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'unbound',
      registeredTools: ['bash', 'read', 'write', 'Wrapper', 'SingleCell', 'capability_install']
    },
    mode: 'inject'
  })
  const genericTop2 = genericDelivery.delivered.slice(0, 2).map((item) => item.capability.id)
  assert.ok(
    genericTop2.includes('nf-core/workflows/scrnaseq'),
    `expected workflow in top-2, got ${genericTop2}`
  )
  assert.ok(genericTop2.includes('SingleCell'), `expected SingleCell in top-2, got ${genericTop2}`)

  // 4. Concrete tool mention ("STARsolo") resolves nf-core/workflows/scrnaseq to #1 deterministically
  const exactToolDelivery = discoverTaskCapabilities({
    catalog,
    context: {
      projectId: 'p-fig2a-exact',
      taskGoal: 'Run STARsolo alignment and UMI quantification on our 10x v3 FASTQ samples',
      role: 'main',
      mode: 'direct',
      executionHost: 'ssh',
      platform: 'linux',
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'unbound',
      registeredTools: ['bash', 'read', 'write', 'Wrapper', 'SingleCell', 'capability_install']
    },
    mode: 'inject'
  })
  assert.equal(exactToolDelivery.delivered[0]?.capability.id, 'nf-core/workflows/scrnaseq')
  assert.equal(exactToolDelivery.delivered[0]?.nextAction?.tool, 'Wrapper')
  assert.ok(exactToolDelivery.delivered[0]?.matchedBy.includes('starsolo'))
})

test('scanWorkspaceFileExtensions detects FASTQ files nested at depth 3 (data/fastq/<sample>/*.fastq.gz)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-depth3-scan-'))
  try {
    mkdirSync(join(dir, 'data', 'fastq', 'SRR11858774'), { recursive: true })
    writeFileSync(join(dir, 'data', 'fastq', 'SRR11858774', 'SRR11858774_1.fastq.gz'), '')
    const exts = scanWorkspaceFileExtensions(dir)
    assert.deepEqual(exts, ['fastq.gz'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Adversarial: BM25 cache hits on stable catalog reference, invalidates on mutation, ignores 2-letter ASCII alias hijack, and rpcPromptPolicy validates wrapper tools', () => {
  const catalog: CatalogCapabilityEntry[] = [
    {
      ref: { kind: 'wrapper', id: 'local/modules/go-enrichment', source: 'official_package' },
      title: 'GO Enrichment',
      summary: 'Gene Ontology enrichment analysis',
      aliases: ['go'],
      generation: 'g1',
      executionLocality: 'worker_local',
      installed: true
    },
    {
      ref: { kind: 'wrapper', id: 'nf-core/modules/samtools-sort', source: 'official_package' },
      title: 'samtools sort',
      summary: 'Sort BAM alignment files with samtools',
      aliases: ['samtools'],
      generation: 'g1',
      executionLocality: 'worker_local',
      installed: true
    }
  ]

  // 1. WeakMap cache hits on same catalog reference and rebuilds if mutated in place
  const idx1 = buildCatalogBm25Index(catalog, catalog)
  const idx2 = buildCatalogBm25Index(catalog, catalog)
  assert.equal(idx1, idx2)
  catalog.push({
    ref: { kind: 'wrapper', id: 'nf-core/modules/fastqc', source: 'official_package' },
    title: 'FastQC',
    summary: 'Quality control for raw sequencing reads',
    aliases: ['fastqc'],
    generation: 'g1',
    executionLocality: 'worker_local',
    installed: true
  })
  const idx3 = buildCatalogBm25Index(catalog, catalog)
  assert.notEqual(idx3, idx1)
  assert.equal(idx3.docCount, 3)

  // 2. 2-letter ASCII alias ("go") must not hijack unrelated prompts with +40 exact-alias boost
  const delivery = discoverTaskCapabilities({
    catalog,
    context: {
      projectId: 'p-adv-alias',
      taskGoal: 'Please go sort the BAM alignments with samtools',
      role: 'main',
      mode: 'direct',
      executionHost: 'local',
      platform: process.platform,
      catalogGeneration: 'g1',
      permissionVersion: 1,
      envFingerprint: 'unbound',
      registeredTools: ['bash', 'Wrapper']
    },
    mode: 'inject'
  })
  assert.equal(delivery.delivered[0]?.capability.id, 'nf-core/modules/samtools-sort')
  assert.ok(!delivery.delivered[0]?.matchedBy.includes('go'))

  // 3. rpcPromptPolicy accepts and freezes capabilities.wrappers[].tools and rejects malformed tools
  const rpcBase = {
    schema: 1,
    nonce: 'b'.repeat(32),
    phiSessionId: 'sess-ssh-adv',
    projectId: 'proj-ssh-adv',
    projectRoot: '/cluster/study',
    contextRoot: '/cluster/study',
    hostAlias: 'hpc-1',
    generation: 1,
    workMode: 'auto',
    contextFiles: []
  }
  const validPolicy = rpcPromptPolicy({
    ...rpcBase,
    capabilities: {
      wrappers: [
        {
          id: 'nf-core/workflows/scrnaseq',
          title: 'nf-core/scrnaseq',
          summary: '10x single-cell workflow',
          tools: ['starsolo', 'cellranger']
        }
      ],
      catalogPackages: [
        {
          id: 'workflow-nf-core-scrnaseq',
          type: 'wrapper',
          title: 'scRNA-seq',
          summary: 'Single-cell quantification pipeline',
          installed: false,
          tags: ['scrnaseq'],
          aliases: ['nf-core/scrnaseq'],
          tools: ['starsolo', 'salmon']
        }
      ]
    }
  })
  assert.deepEqual(validPolicy.capabilities?.wrappers?.[0]?.tools, ['starsolo', 'cellranger'])
  assert.deepEqual(validPolicy.capabilities?.catalogPackages?.[0]?.tools, ['starsolo', 'salmon'])
  assert.deepEqual(validPolicy.capabilities?.catalogPackages?.[0]?.tags, ['scrnaseq'])
  assert.deepEqual(validPolicy.capabilities?.catalogPackages?.[0]?.aliases, ['nf-core/scrnaseq'])
  assert.throws(
    () =>
      rpcPromptPolicy({
        ...rpcBase,
        capabilities: {
          wrappers: [
            {
              id: 'nf-core/workflows/scrnaseq',
              tools: ['']
            }
          ]
        }
      }),
    /Invalid trusted Phi prompt capabilities/
  )
})

test('extractWrapperManifestTools reads sibling nextflow_schema.json enums and tool *_options sections', async () => {
  const { extractWrapperManifestTools } =
    await import('../src/main/agent/wrappers/composition/manifest')
  const dir = mkdtempSync(join(tmpdir(), 'phi-nf-schema-'))
  try {
    writeFileSync(
      join(dir, 'nextflow_schema.json'),
      JSON.stringify({
        $defs: {
          mandatory_arguments: {
            properties: {
              aligner: {
                type: 'string',
                enum: ['kallisto', 'star', 'simpleaf', 'cellranger']
              }
            }
          },
          starsolo_options: { properties: { star_feature: { type: 'string' } } },
          generic_options: { properties: { publish_dir_mode: { type: 'string' } } }
        }
      })
    )
    const tools = extractWrapperManifestTools(
      {
        params: {
          aligner: { kind: 'option', type: 'string', required: false }
        },
        outputs: {}
      },
      undefined,
      { wrapperDir: dir }
    )
    assert.ok(tools.includes('starsolo'))
    assert.ok(tools.includes('star'))
    assert.ok(tools.includes('kallisto'))
    assert.ok(tools.includes('simpleaf'))
    assert.ok(tools.includes('cellranger'))
    assert.ok(!tools.includes('generic'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
