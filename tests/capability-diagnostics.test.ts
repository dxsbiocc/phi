import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  createCapabilityDiagnosticsCollector,
  getDefaultCapabilityDiagnostics,
  recordCapabilityDiagnostic,
  type CapabilityDiagnosticEvent
} from '../src/main/agent/engine/phi-extension/lib/capability-diagnostics'
import { createLiveResourcePromptExtension } from '../src/main/agent/engine/in-process/live-resource-prompt'
import { createCapabilityActivationController } from '../src/main/agent/engine/in-process/capability-activation'
import {
  createAuditScratchDir,
  createAuditScratchGuardExtension,
  recordAuditBoundaryDiagnostic
} from '../src/main/agent/engine/in-process/audit-scratch-guard'
import { createCapabilityService } from '../src/main/agent/packages/capability-service'
import type {
  LocalRegistry,
  RegistryPackageEntry
} from '../src/main/agent/packages/installer-types'
import type { PhiTool } from '../src/main/agent/engine/types'
import type { CapabilityMcpToolSummary } from '../src/main/agent/engine/phi-extension/lib/capabilities-block'

function makeMcpPhiTool(name: string): PhiTool {
  return {
    name,
    label: name,
    description: `Tool ${name}`,
    parameters: { type: 'object', properties: {} },
    site: 'host',
    loadMode: 'essential',
    approval: 'write',
    async execute() {
      return { content: [{ type: 'text', text: 'ok' }] }
    }
  }
}

function makeLeasedCustomTool(name: string): {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  loadMode: string
  execute: () => Promise<{ content: Array<{ type: 'text'; text: string }> }>
} {
  return {
    name,
    label: name,
    description: `Leased ${name}`,
    parameters: { type: 'object', properties: {} },
    loadMode: 'discoverable',
    async execute() {
      return { content: [{ type: 'text', text: 'ok' }] }
    }
  }
}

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

function makeRegistry(dir: string, packages: RegistryPackageEntry[]): LocalRegistry {
  return {
    id: 'phi-official',
    dir,
    trust: 'official',
    label: 'Phi Packages',
    schemaVersion: 1,
    generatedAt: '2026-12-08T00:00:00.000Z',
    packages
  }
}

test('ring buffer evicts oldest events in O(1), preserves oldest-to-newest order, computes summary accurately, and isolates throwing observers', () => {
  let observedCount = 0
  const collector = createCapabilityDiagnosticsCollector({
    maxEvents: 3,
    onEvent() {
      observedCount += 1
      throw new Error('observer boom')
    }
  })

  // Empty collector summary has clean zeros (no NaN divide-by-zero)
  assert.deepEqual(collector.summary(), {
    totalEvents: 0,
    promptRenders: 0,
    promptCacheHits: 0,
    promptCacheHitRate: 0,
    maxPromptRenderMs: 0,
    capabilityMutations: 0,
    mutationRollbacks: 0,
    totalActivatedMcp: 0,
    totalDeferredDueToCap: 0,
    capabilitySearches: 0,
    avgSearchMs: 0,
    maxSearchMs: 0,
    officialTimeouts: 0,
    bm25IndexedSearches: 0,
    auditRuns: 0,
    totalAuditWriteEditBlocked: 0,
    auditWorkspaceDrifts: 0,
    taskDiscoveries: 0,
    avgDiscoveryMs: 0,
    maxDiscoveryMs: 0,
    taskDecisions: 0
  })

  // Record 5 events into capacity-3 ring buffer; throwing onEvent must not abort recording.
  for (let rev = 1; rev <= 5; rev += 1) {
    assert.doesNotThrow(() =>
      collector.record({
        kind: 'prompt_render',
        revision: rev,
        cacheHit: rev % 2 === 0,
        renderMs: rev * 0.5,
        capabilitiesChars: 100 * rev,
        activeMcpCount: rev,
        deferredMcpCount: 0,
        unavailableMcpCount: 0
      })
    )
  }

  assert.equal(observedCount, 5)
  const snap = collector.snapshot()
  assert.equal(snap.length, 3)
  assert.deepEqual(
    snap.map((event) => (event.kind === 'prompt_render' ? event.revision : -1)),
    [3, 4, 5],
    'ring buffer must retain latest 3 events in oldest-to-newest order'
  )
  for (const event of snap) {
    assert.equal(typeof event.timestampMs, 'number')
    assert.ok(event.timestampMs > 0)
  }

  // Summary math across all 4 event kinds
  const full = createCapabilityDiagnosticsCollector({ maxEvents: 20 })
  full.record({
    kind: 'prompt_render',
    revision: 1,
    cacheHit: false,
    renderMs: 1.5,
    capabilitiesChars: 420,
    activeMcpCount: 2,
    deferredMcpCount: 3,
    unavailableMcpCount: 1
  })
  full.record({
    kind: 'prompt_render',
    revision: 1,
    cacheHit: true,
    renderMs: 0.05,
    capabilitiesChars: 420,
    activeMcpCount: 2,
    deferredMcpCount: 3,
    unavailableMcpCount: 1
  })
  full.record({
    kind: 'capability_mutation',
    op: 'activate',
    activatedCount: 4,
    deferredDueToCapCount: 2,
    skippedCount: 1,
    rolledBack: false
  })
  full.record({
    kind: 'capability_mutation',
    op: 'syncDesktop',
    activatedCount: 0,
    deferredDueToCapCount: 1,
    skippedCount: 0,
    rolledBack: true
  })
  full.record({
    kind: 'capability_search',
    queryLen: 6,
    type: 'wrapper',
    totalMs: 4,
    localHitCount: 1,
    catalogHitCount: 2,
    officialTimedOut: false,
    usedBm25Index: true
  })
  full.record({
    kind: 'capability_search',
    queryLen: 10,
    type: 'all',
    totalMs: 12,
    localHitCount: 2,
    catalogHitCount: 0,
    officialTimedOut: true,
    usedBm25Index: false
  })
  full.record({
    kind: 'scientific_audit_boundary',
    agentRunId: 'run-1',
    writeEditBlockedCount: 3,
    scratchDir: '/tmp/audit-1',
    workspaceDriftDetected: false
  })
  full.record({
    kind: 'scientific_audit_boundary',
    agentRunId: 'run-2',
    writeEditBlockedCount: 1,
    scratchDir: '/tmp/audit-2',
    workspaceDriftDetected: true
  })

  assert.deepEqual(full.summary(), {
    totalEvents: 8,
    promptRenders: 2,
    promptCacheHits: 1,
    promptCacheHitRate: 0.5,
    maxPromptRenderMs: 1.5,
    capabilityMutations: 2,
    mutationRollbacks: 1,
    totalActivatedMcp: 4,
    totalDeferredDueToCap: 3,
    capabilitySearches: 2,
    avgSearchMs: 8,
    maxSearchMs: 12,
    officialTimeouts: 1,
    bm25IndexedSearches: 1,
    auditRuns: 2,
    totalAuditWriteEditBlocked: 4,
    auditWorkspaceDrifts: 1,
    taskDiscoveries: 0,
    avgDiscoveryMs: 0,
    maxDiscoveryMs: 0,
    taskDecisions: 0
  })

  full.clear()
  assert.equal(full.snapshot().length, 0)
  assert.equal(full.summary().totalEvents, 0)

  // Fault isolation on custom throwing collector passed to recordCapabilityDiagnostic
  assert.doesNotThrow(() =>
    recordCapabilityDiagnostic(
      {
        kind: 'prompt_render',
        revision: 1,
        cacheHit: true,
        renderMs: 0.1,
        capabilitiesChars: 0,
        activeMcpCount: 0,
        deferredMcpCount: 0,
        unavailableMcpCount: 0
      },
      {
        maxEvents: 1,
        record() {
          throw new Error('collector failure')
        },
        snapshot: () => [],
        clear: () => undefined,
        summary: () => full.summary()
      }
    )
  )

  // Default singleton helper works and stays isolated after clear
  const defaultCollector = getDefaultCapabilityDiagnostics()
  defaultCollector.clear()
  recordCapabilityDiagnostic({
    kind: 'scientific_audit_boundary',
    agentRunId: 'default-check',
    writeEditBlockedCount: 0,
    scratchDir: '/tmp/check',
    workspaceDriftDetected: false
  })
  assert.equal(defaultCollector.snapshot().length, 1)
  defaultCollector.clear()
})

test('createLiveResourcePromptExtension records prompt_render miss then cache hit without re-calling listMcpSummaries', () => {
  const diagnostics = createCapabilityDiagnosticsCollector()
  const loader = {
    getAgentsFiles: () => ({
      agentsFiles: [{ path: '/project/AGENTS.md', content: 'Always verify units.' }]
    })
  }

  let revision = 1
  let mcpSummaryCalls = 0
  let mcpSummaries: CapabilityMcpToolSummary[] = [
    { name: 'mcp__pubmed__search', active: true, server: 'pubmed', tool: 'search' },
    { name: 'mcp__pubmed__fetch', active: false, server: 'pubmed', tool: 'fetch' },
    { name: 'mcp__chembl__lookup', active: false, server: 'chembl', tool: 'lookup' }
  ]

  const extension = createLiveResourcePromptExtension({
    snapshot: {
      personaMarkdown: 'Be concise.',
      skills: [{ name: 'scanpy-qc', description: 'Single-cell QC' }],
      phiAgents: []
    },
    loader: () => loader as never,
    includeSkills: true,
    listMcpSummaries: () => {
      mcpSummaryCalls += 1
      return mcpSummaries
    },
    listUnavailableMcpServers: () => ['biorxiv', 'uniprot', 'pubmed'], // 'pubmed' is connected -> 2 unavailable
    getRevision: () => revision,
    diagnostics
  })

  let handler:
    ((event: { systemPrompt: string[] }) => { systemPrompt: string[] } | undefined) | undefined
  extension({
    on(event: string, fn: typeof handler) {
      if (event === 'before_agent_start') handler = fn
    }
  } as never)
  assert.ok(handler)

  // Turn 1: cache miss
  const out1 = handler({ systemPrompt: ['base'] })
  assert.ok(out1)
  assert.equal(mcpSummaryCalls, 1)
  const capMatch = out1.systemPrompt
    .find((block) => block.startsWith('<phi_live_resource_snapshot>'))!
    .match(/<phi_capabilities>[\s\S]*?<\/phi_capabilities>/)
  assert.ok(capMatch)
  const expectedCapChars = capMatch[0].length

  // Turn 2: cache hit — must NOT call listMcpSummaries again
  const out2 = handler({ systemPrompt: ['base'] })
  assert.ok(out2)
  assert.equal(mcpSummaryCalls, 1, 'cache hit must not re-call listMcpSummaries for telemetry')

  // Turn 3: revision bump + promoted tool -> cache miss with updated counts
  revision = 2
  mcpSummaries = [
    { name: 'mcp__pubmed__search', active: true, server: 'pubmed', tool: 'search' },
    { name: 'mcp__pubmed__fetch', active: true, server: 'pubmed', tool: 'fetch' },
    { name: 'mcp__chembl__lookup', active: false, server: 'chembl', tool: 'lookup' }
  ]
  const out3 = handler({ systemPrompt: ['base'] })
  assert.ok(out3)
  assert.equal(mcpSummaryCalls, 2)

  const events = diagnostics.snapshot()
  assert.equal(events.length, 3)

  const [e1, e2, e3] = events
  assert.equal(e1?.kind, 'prompt_render')
  assert.equal(e1.revision, 1)
  assert.equal(e1.cacheHit, false)
  assert.ok(e1.renderMs >= 0)
  assert.equal(e1.capabilitiesChars, expectedCapChars)
  assert.equal(e1.activeMcpCount, 1)
  assert.equal(e1.deferredMcpCount, 2)
  assert.equal(e1.unavailableMcpCount, 2)

  assert.equal(e2?.kind, 'prompt_render')
  assert.equal(e2.revision, 1)
  assert.equal(e2.cacheHit, true)
  assert.ok(e2.renderMs >= 0)
  assert.equal(e2.capabilitiesChars, expectedCapChars)
  assert.equal(e2.activeMcpCount, 1)
  assert.equal(e2.deferredMcpCount, 2)
  assert.equal(e2.unavailableMcpCount, 2)

  assert.equal(e3?.kind, 'prompt_render')
  assert.equal(e3.revision, 2)
  assert.equal(e3.cacheHit, false)
  assert.equal(e3.activeMcpCount, 2)
  assert.equal(e3.deferredMcpCount, 1)
  assert.equal(e3.unavailableMcpCount, 2)

  const summary = diagnostics.summary()
  assert.equal(summary.promptRenders, 3)
  assert.equal(summary.promptCacheHits, 1)
})

test('CapabilityActivationController records capability_mutation for activate, syncDesktop, syncLeased (success with cap + rollback)', async () => {
  const diagnostics = createCapabilityDiagnosticsCollector()
  let failRegister = false
  let failRefreshLeased = false
  const skipNames = new Set<string>()

  const controller = createCapabilityActivationController({
    threshold: 1,
    maxActiveNativeMcp: 2,
    diagnostics,
    registerDesktopTools: async (tools) => {
      if (failRegister) throw new Error('register failed')
      return tools.filter((tool) => !skipNames.has(tool.name)).map((tool) => tool.name)
    },
    retireDesktopTools: async () => undefined,
    refreshLeasedMcpTools: async () => {
      if (failRefreshLeased) throw new Error('leased refresh failed')
    }
  })

  // 1) syncDesktopMcp with promoteNewlyAdded: 3 tools, cap=2 -> 2 activated, 1 deferredDueToCap
  const syncDesk = await controller.syncDesktopMcp(
    {
      tools: [
        makeMcpPhiTool('mcp__pubmed__a'),
        makeMcpPhiTool('mcp__pubmed__b'),
        makeMcpPhiTool('mcp__pubmed__c')
      ],
      skipped: [],
      close: async () => undefined
    },
    { promoteNewlyAdded: true }
  )
  assert.equal(syncDesk.active.length, 2)
  assert.deepEqual(syncDesk.deferredDueToCap, ['mcp__pubmed__c'])

  // 2) syncDesktopMcp commit failure -> rollback recorded (retiring b frees 1 slot so d attempts register and e is cap-deferred)
  failRegister = true
  await assert.rejects(
    controller.syncDesktopMcp(
      {
        tools: [
          makeMcpPhiTool('mcp__pubmed__a'),
          makeMcpPhiTool('mcp__pubmed__c'),
          makeMcpPhiTool('mcp__pubmed__d'),
          makeMcpPhiTool('mcp__pubmed__e')
        ],
        skipped: [],
        close: async () => undefined
      },
      { promoteNewlyAdded: true }
    ),
    /register failed/
  )
  failRegister = false

  // 3) activate explicit tool + server when already at cap=2 -> explicit activates, server deferred
  // First add a leased tool via syncLeasedMcp so we can test leased + activate
  await controller.syncLeasedMcp(
    [
      makeLeasedCustomTool('mcp__chembl__t1') as never,
      makeLeasedCustomTool('mcp__chembl__t2') as never
    ],
    { promoteNewlyAdded: true }
  )

  // 4) syncLeasedMcp commit failure -> rollback recorded
  failRefreshLeased = true
  // First activate one leased tool with failRefreshLeased=true to test activate rollback
  await assert.rejects(controller.activate({ tools: ['mcp__chembl__t1'] }), /leased refresh failed/)
  // Test syncLeasedMcp rollback by syncing when refreshLeasedMcpTools fails after a tool becomes active
  // (raise threshold/controller in a fresh instance for deterministic leased rollback)
  failRefreshLeased = false

  // 5) activate success with skipped conflict tool + deferredDueToCap via server promotion
  skipNames.add('mcp__pubmed__c')
  const actRes = await controller.activate({
    tools: ['mcp__pubmed__c'],
    servers: ['chembl']
  })
  assert.deepEqual(actRes.activated, [])
  assert.deepEqual(actRes.notFound, ['mcp__pubmed__c'])
  assert.deepEqual(actRes.deferredDueToCap, ['mcp__chembl__t1', 'mcp__chembl__t2'])
  skipNames.delete('mcp__pubmed__c')

  // 6) Explicit activate success (bypasses soft cap for explicit tools)
  const actExplicit = await controller.activate({ tools: ['mcp__chembl__t1'] })
  assert.deepEqual(actExplicit.activated, ['mcp__chembl__t1'])

  // 7) Dedicated syncLeasedMcp rollback test
  let failLeasedSync = true
  const leasedController = createCapabilityActivationController({
    threshold: 5,
    maxActiveNativeMcp: 5,
    diagnostics,
    refreshLeasedMcpTools: async () => {
      if (failLeasedSync) throw new Error('leased sync commit failed')
    }
  })
  await assert.rejects(
    leasedController.syncLeasedMcp([makeLeasedCustomTool('mcp__uniprot__search') as never]),
    /leased sync commit failed/
  )
  failLeasedSync = false

  const events = diagnostics
    .snapshot()
    .filter(
      (event): event is Extract<CapabilityDiagnosticEvent, { kind: 'capability_mutation' }> =>
        event.kind === 'capability_mutation'
    )

  assert.equal(events.length, 7)

  // Event 0: syncDesktop success (2 activated, 1 deferredDueToCap)
  assert.deepEqual(
    {
      op: events[0]?.op,
      activatedCount: events[0]?.activatedCount,
      deferredDueToCapCount: events[0]?.deferredDueToCapCount,
      skippedCount: events[0]?.skippedCount,
      rolledBack: events[0]?.rolledBack
    },
    {
      op: 'syncDesktop',
      activatedCount: 2,
      deferredDueToCapCount: 1,
      skippedCount: 0,
      rolledBack: false
    }
  )

  // Event 1: syncDesktop rollback
  assert.equal(events[1]?.op, 'syncDesktop')
  assert.equal(events[1]?.rolledBack, true)
  assert.equal(events[1]?.activatedCount, 0)

  // Event 2: syncLeased success (0 activated because cap=2 already full, 2 deferredDueToCap)
  assert.deepEqual(
    {
      op: events[2]?.op,
      activatedCount: events[2]?.activatedCount,
      deferredDueToCapCount: events[2]?.deferredDueToCapCount,
      skippedCount: events[2]?.skippedCount,
      rolledBack: events[2]?.rolledBack
    },
    {
      op: 'syncLeased',
      activatedCount: 0,
      deferredDueToCapCount: 2,
      skippedCount: 0,
      rolledBack: false
    }
  )

  // Event 3: activate rollback
  assert.equal(events[3]?.op, 'activate')
  assert.equal(events[3]?.rolledBack, true)
  assert.equal(events[3]?.activatedCount, 0)

  // Event 4: activate with 1 skipped + 2 deferredDueToCap
  assert.deepEqual(
    {
      op: events[4]?.op,
      activatedCount: events[4]?.activatedCount,
      deferredDueToCapCount: events[4]?.deferredDueToCapCount,
      skippedCount: events[4]?.skippedCount,
      rolledBack: events[4]?.rolledBack
    },
    {
      op: 'activate',
      activatedCount: 0,
      deferredDueToCapCount: 2,
      skippedCount: 1,
      rolledBack: false
    }
  )

  // Event 5: activate explicit success
  assert.deepEqual(
    {
      op: events[5]?.op,
      activatedCount: events[5]?.activatedCount,
      deferredDueToCapCount: events[5]?.deferredDueToCapCount,
      skippedCount: events[5]?.skippedCount,
      rolledBack: events[5]?.rolledBack
    },
    {
      op: 'activate',
      activatedCount: 1,
      deferredDueToCapCount: 0,
      skippedCount: 0,
      rolledBack: false
    }
  )

  // Event 6: syncLeased rollback
  assert.equal(events[6]?.op, 'syncLeased')
  assert.equal(events[6]?.rolledBack, true)
  assert.equal(events[6]?.activatedCount, 0)

  const summary = diagnostics.summary()
  assert.equal(summary.capabilityMutations, 7)
  assert.equal(summary.mutationRollbacks, 3)
  assert.equal(summary.totalActivatedMcp, 3)
})

test('createCapabilityService records capability_search with officialTimedOut, localHitCount, catalogHitCount, and usedBm25Index', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-cap-diag-search-'))
  try {
    const diagnostics = createCapabilityDiagnosticsCollector()
    const fastqcCatalog = makeRegistryEntry('wrapper', 'module-nf-core-fastqc', {
      title: 'FastQC',
      summary: 'Quality control for FASTQ sequencing reads'
    })
    const multiqcCatalog = makeRegistryEntry('wrapper', 'module-nf-core-multiqc', {
      title: 'MultiQC',
      summary: 'Aggregate FASTQ quality control reports'
    })
    const registry = makeRegistry(dir, [fastqcCatalog, multiqcCatalog])

    const service = createCapabilityService({
      agentDir: dir,
      appVersion: '0.1.0',
      diagnostics,
      officialSearchTimeoutMs: 25,
      loadRegistries: async () => ({ registries: [registry], errors: [] }),
      listInstalled: () => [],
      listLocalInstalledCapabilities: async () => [
        // Shadowed local entry matching the catalog entry
        {
          type: 'wrapper',
          id: 'nf-core/modules/fastqc',
          packageId: 'module-nf-core-fastqc',
          title: 'FastQC (Local)',
          summary: 'Local installed FastQC for FASTQ reads',
          enabled: true
        },
        // Pure-local entry not in catalog
        {
          type: 'wrapper',
          id: 'local/modules/fastq-cleaner',
          title: 'FASTQ Cleaner',
          summary: 'Clean noisy FASTQ sequencing reads',
          enabled: true
        }
      ],
      searchOfficial: async (_query, _type, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        }),
      confirm: async () => false
    })

    const result = await service.search(
      { runtimeSessionId: 'session-diag', query: 'FASTQ', type: 'wrapper' },
      { originSessionId: 'session-diag', agentRunId: 'run-diag', toolCallId: 'call-diag' }
    )

    assert.equal(result.officialAvailable, false)
    assert.ok(result.candidates.length >= 2)

    const events = diagnostics.snapshot()
    assert.equal(events.length, 1)
    const searchEvent = events[0]
    assert.equal(searchEvent?.kind, 'capability_search')
    assert.equal(searchEvent.queryLen, 'FASTQ'.length)
    assert.equal(searchEvent.type, 'wrapper')
    assert.ok(searchEvent.totalMs >= 0)
    assert.equal(searchEvent.officialTimedOut, true)
    assert.equal(searchEvent.usedBm25Index, true)
    // Pure-local fastq-cleaner + shadowed fastqc => 2 local hits
    assert.equal(searchEvent.localHitCount, 2)
    // Catalog fastqc + multiqc => 2 catalog hits
    assert.equal(searchEvent.catalogHitCount, 2)

    const summary = diagnostics.summary()
    assert.equal(summary.capabilitySearches, 1)
    assert.equal(summary.officialTimeouts, 1)
    assert.equal(summary.bm25IndexedSearches, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createAuditScratchGuardExtension tracks writeEditBlockedCount via onBlocked and recordAuditBoundaryDiagnostic records scientific_audit_boundary', () => {
  const projectDir = mkdtempSync(join(tmpdir(), 'phi-diag-audit-proj-'))
  const scratchDir = createAuditScratchDir(`diag-${Date.now()}`)
  try {
    const diagnostics = createCapabilityDiagnosticsCollector()
    const observedCounts: number[] = []
    let throwInCallback = false

    const ext = createAuditScratchGuardExtension({
      scratchDir,
      cwd: projectDir,
      agentRunId: 'audit-run-42',
      diagnostics,
      onBlocked: (count) => {
        observedCounts.push(count)
        if (throwInCallback) throw new Error('callback boom')
      }
    })

    let handler:
      ((event: { toolName: string; input: Record<string, unknown> }) => unknown) | undefined
    ext({
      on(eventName: string, fn: typeof handler) {
        if (eventName === 'tool_call') handler = fn
      }
    } as never)
    assert.ok(handler)

    // Allowed write inside scratchDir does not increment blocked count
    assert.equal(
      handler({ toolName: 'write', input: { path: join(scratchDir, 'verify.py'), content: '1' } }),
      undefined
    )
    assert.deepEqual(observedCounts, [])

    // Blocked write inside projectDir increments to 1
    const block1 = handler({
      toolName: 'write',
      input: { path: join(projectDir, 'results.csv'), content: 'tamper' }
    }) as { block?: boolean } | undefined
    assert.equal(block1?.block, true)
    assert.deepEqual(observedCounts, [1])

    // Even if onBlocked throws, the guard still blocks the edit and increments to 2
    throwInCallback = true
    const block2 = handler({
      toolName: 'edit',
      input: { path: join(projectDir, 'results.csv') }
    }) as { block?: boolean } | undefined
    assert.equal(block2?.block, true)
    assert.deepEqual(observedCounts, [1, 2])

    recordAuditBoundaryDiagnostic({
      agentRunId: 'audit-run-42',
      writeEditBlockedCount: observedCounts[observedCounts.length - 1] ?? 0,
      scratchDir,
      workspaceDriftDetected: true,
      diagnostics
    })

    const events = diagnostics.snapshot()
    assert.equal(events.length, 1)
    const auditEvent = events[0]
    assert.equal(auditEvent?.kind, 'scientific_audit_boundary')
    assert.equal(auditEvent.agentRunId, 'audit-run-42')
    assert.equal(auditEvent.writeEditBlockedCount, 2)
    assert.equal(auditEvent.scratchDir, scratchDir)
    assert.equal(auditEvent.workspaceDriftDetected, true)

    const summary = diagnostics.summary()
    assert.equal(summary.auditRuns, 1)
    assert.equal(summary.totalAuditWriteEditBlocked, 2)
    assert.equal(summary.auditWorkspaceDrifts, 1)
  } finally {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(scratchDir, { recursive: true, force: true })
  }
})

test('P2-1: restoreActivatedNames does not emit spurious no-op telemetry on Plan Mode exit and records rollback on deferred flush failure', async () => {
  const diagnostics = createCapabilityDiagnosticsCollector()
  let inPlanMode = false
  let failRefresh = false
  const controller = createCapabilityActivationController({
    threshold: 12,
    diagnostics,
    isPlanModeActive: () => inPlanMode,
    refreshLeasedMcpTools: async () => {
      if (failRefresh) throw new Error('flush failed')
    }
  })

  controller.setInitialLeasedMcp([makeLeasedCustomTool('mcp__bio_a') as never])
  controller.getInitialActiveLeasedTools()

  // No-op Plan Mode exit (all tools already active, no uncommitted diffs) -> zero telemetry events.
  await controller.restoreActivatedNames(['mcp__bio_a'])
  assert.equal(diagnostics.snapshot().length, 0)

  // New tool synced during Plan Mode -> uncommitted diff; failing flush on exit records rollback.
  inPlanMode = true
  await controller.syncLeasedMcp([
    makeLeasedCustomTool('mcp__bio_a') as never,
    makeLeasedCustomTool('mcp__bio_b') as never
  ])
  diagnostics.clear()

  inPlanMode = false
  failRefresh = true
  await assert.rejects(controller.restoreActivatedNames(['mcp__bio_a']), /flush failed/)
  const rollbackEvents = diagnostics.snapshot()
  assert.equal(rollbackEvents.length, 1)
  assert.equal(rollbackEvents[0]?.kind, 'capability_mutation')
  assert.equal(rollbackEvents[0].rolledBack, true)
})
