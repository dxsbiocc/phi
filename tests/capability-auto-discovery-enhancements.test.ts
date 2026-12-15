import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildActionableCapabilityPrelude,
  CAPABILITY_PRELUDE_CUSTOM_TYPE
} from '../src/main/agent/engine/phi-extension/lib/capability-discovery'
import {
  discoverTaskCapabilities,
  inspectToolResultGuidance,
  midRunWrapperBlockReason,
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
import { rpcPromptPolicy } from '../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import { skillVersionDir, writeSkillsRegistry } from '../src/main/agent/packages/store'
import type { LocalRegistry } from '../src/main/agent/packages/types'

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

test('Adversarial: midRunWrapperBlockReason supports 1-hop capability_install and PlanStep direct wrapper tools', () => {
  const oneHopReason = midRunWrapperBlockReason({
    source: 'bash',
    matchedCapabilities: [
      {
        id: 'nf-core/modules/fastqc',
        type: 'wrapper',
        title: 'FastQC',
        installed: false,
        action: ''
      }
    ],
    activeTools: new Set(['capability_install', 'capability_search'])
  })
  assert.ok(oneHopReason?.includes('official:wrapper:nf-core/modules/fastqc'))

  const planStepDirectReason = midRunWrapperBlockReason({
    source: 'bash',
    matchedCapabilities: [
      {
        id: 'nf-core/modules/fastqc',
        type: 'wrapper',
        title: 'FastQC',
        installed: true,
        action: ''
      }
    ],
    activeTools: new Set(['wrapper_inspect', 'wrapper_run'])
  })
  assert.ok(planStepDirectReason?.includes('wrapper_inspect(id="nf-core/modules/fastqc")'))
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
