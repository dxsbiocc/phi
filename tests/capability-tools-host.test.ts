import assert from 'node:assert/strict'
import test from 'node:test'

import type { PhiHostRequestContext, PhiTool, PhiToolContext } from '../src/main/agent/engine/types'
import { planModeToolDecision } from '../src/main/agent/engine/phi-extension'
import { capabilityApprovalSummary } from '../src/main/agent/packages/capability-approval'
import { createCapabilityHost } from '../src/main/agent/packages/capability-host'
import type { CapabilitySearchResult } from '../src/main/agent/packages/capability-service'
import {
  buildCapabilityTools,
  resolveCanonicalWrapperId
} from '../src/main/agent/packages/capability-tools'

const toolContext: PhiToolContext = { cwd: '/workspace', recentUserImages: () => [] }
const empty = (): CapabilitySearchResult => ({
  candidates: [],
  errors: [],
  officialAvailable: true,
  canFindExternal: true
})
const identity = {
  runtimeSessionId: 'runtime-1',
  toolCallId: 'tool-1',
  requestId: 'request-1'
}
const context = { originSessionId: 'runtime-1', toolCallId: 'tool-1' }

function fixture(): {
  host: ReturnType<typeof createCapabilityHost>
  tools: PhiTool[]
  observed: Array<{ params: unknown; context: PhiHostRequestContext }>
  retire(): void
  setResult(value: CapabilitySearchResult): void
  externalSearches(): number
} {
  let current = true
  let result = empty()
  let externalSearches = 0
  const observed: Array<{ params: unknown; context: PhiHostRequestContext }> = []
  const host = createCapabilityHost({
    service: {
      search: async (params, trusted) => {
        observed.push({ params, context: trusted })
        return result
      },
      install: async () => ({
        ok: false,
        installed: false,
        status: 'denied',
        message: 'denied'
      })
    },
    external: {
      findSkills: async () => {
        externalSearches += 1
        return { candidates: ['external'], errors: [] }
      },
      ownsCandidate: () => false,
      install: async () => ({ ok: false })
    },
    resolveRun: (id) => {
      assert.equal(id, identity.runtimeSessionId)
      return {
        assertCurrent() {
          if (!current) throw new Error('retired')
        }
      }
    }
  })
  const tools = buildCapabilityTools(
    (method, params, trusted) => Promise.resolve(host.handlers[method](params, trusted ?? {})),
    { runtimeSessionId: identity.runtimeSessionId }
  )
  return {
    host,
    tools,
    observed,
    retire: () => {
      current = false
    },
    setResult: (value: CapabilitySearchResult) => {
      result = value
    },
    externalSearches: () => externalSearches
  }
}

test('capability builders bind session and call identity and normalize connector discovery', async () => {
  const f = fixture()
  assert.equal(f.tools.length, 2)
  assert.equal(f.tools[0].name, 'capability_search')
  assert.equal(f.tools[0].loadMode, 'essential')
  assert.equal(f.tools[0].concurrency, undefined)
  assert.equal(f.tools[1].name, 'capability_install')
  assert.equal(f.tools[1].loadMode, 'essential')
  assert.equal(f.tools[1].concurrency, 'exclusive')
  const output = await f.tools[0].execute(
    'tool-1',
    {
      query: 'molecular structure',
      type: 'connector',
      runtimeSessionId: 'peer',
      toolCallId: 'peer',
      requestId: 'peer'
    },
    undefined,
    toolContext
  )
  assert.equal(output.isError, undefined)
  const observed = f.observed[0]
  assert.equal((observed.params as Record<string, unknown>).runtimeSessionId, 'runtime-1')
  assert.equal((observed.params as Record<string, unknown>).toolCallId, 'tool-1')
  assert.equal((observed.params as Record<string, unknown>).type, 'mcp')
  assert.equal(observed.context.originSessionId, 'runtime-1')
  assert.equal(observed.context.toolCallId, 'tool-1')
  assert(observed.context.signal)
})

test('fallback cannot bypass application matches or an unavailable official source', async () => {
  const f = fixture()
  f.setResult({ ...empty(), canFindExternal: false })
  await f.tools[0].execute(
    'tool-1',
    { query: 'scanpy', includeExternal: true },
    undefined,
    toolContext
  )
  assert.equal(f.externalSearches(), 0)
  assert.equal((f.observed[0]?.params as Record<string, unknown>).type, 'skill')
  f.setResult(empty())
  const result = await f.tools[0].execute(
    'tool-1',
    { query: 'scanpy', includeExternal: true },
    undefined,
    toolContext
  )
  assert.equal(f.externalSearches(), 1)
  assert.equal((f.observed[1]?.params as Record<string, unknown>).type, 'skill')
  assert.deepEqual(result.details, { candidates: ['external'], errors: [] })
})

test('host refuses peer identities, unbound calls and retired runs', async () => {
  const f = fixture()
  const search = f.host.handlers['capabilities.search']
  await assert.rejects(
    Promise.resolve().then(() => search(identity, {})),
    /来源无效/
  )
  await assert.rejects(
    Promise.resolve().then(() => search(identity, { ...context, toolCallId: 'peer' })),
    /来源无效/
  )
  await assert.rejects(
    Promise.resolve().then(() => search(identity, { ...context, agentRunId: '' })),
    /无效/
  )
  await search({ ...identity, requestId: 'req-child' }, { ...context, agentRunId: 'child' })
  f.retire()
  await assert.rejects(
    Promise.resolve().then(() => search(identity, context)),
    /retired/
  )
})

test('host cancellation is bound to the original pending tool call', async () => {
  let trusted: PhiHostRequestContext | undefined
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const host = createCapabilityHost({
    service: {
      search: async (_params, scope) => {
        trusted = scope
        started()
        await new Promise<void>((resolve) =>
          scope.signal!.addEventListener('abort', () => resolve(), { once: true })
        )
        return empty()
      },
      install: async () => ({
        ok: false,
        installed: false,
        status: 'cancelled',
        message: 'cancelled'
      })
    },
    external: { findSkills: async () => [], install: async () => null, ownsCandidate: () => false },
    resolveRun: () => ({ assertCurrent: () => undefined })
  })
  const pending = host.handlers['capabilities.search'](identity, context)
  await ready
  host.handlers['capabilities.cancel'](identity, { ...context, toolCallId: 'peer' })
  assert.equal(trusted?.signal?.aborted, false)
  host.handlers['capabilities.cancel'](identity, context)
  assert.equal(trusted?.signal?.aborted, true)
  await pending
})

test('both approved application and external installs notify resource views while denial does not', async () => {
  const notifications: unknown[] = []
  let denied = false
  const receipt = {
    ok: true as const,
    installed: true as const,
    root: { type: 'skill' as const, id: 'new-skill', version: '1.0.0' },
    packages: [],
    usage: []
  }
  const host = createCapabilityHost({
    service: {
      search: async () => empty(),
      install: async () =>
        denied ? { ok: false, installed: false, status: 'denied', message: 'denied' } : receipt
    },
    external: {
      ownsCandidate: (candidate) => candidate === 'external',
      findSkills: async () => [],
      install: async () => receipt
    },
    resolveRun: () => ({ assertCurrent: () => undefined }),
    onInstalled: (result, trusted) => {
      assert.equal(trusted.originSessionId, identity.runtimeSessionId)
      notifications.push(result)
    }
  })
  for (const candidateId of ['application', 'external'])
    await host.handlers['capabilities.install']({ ...identity, candidateId }, context)
  assert.equal(notifications.length, 2)
  denied = true
  await host.handlers['capabilities.install']({ ...identity, candidateId: 'application' }, context)
  assert.equal(notifications.length, 2)
})

test('only a confirmed successful installation triggers refresh and refresh failures preserve its receipt', async () => {
  let refreshes = 0
  let response: unknown = { ok: false, installed: false, status: 'denied' }
  const tools = buildCapabilityTools(async () => response, {
    runtimeSessionId: 'runtime-1',
    onInstalled: async () => {
      refreshes += 1
      throw new Error('resource unavailable')
    }
  })
  const install = (): ReturnType<PhiTool['execute']> =>
    tools[1].execute(
      'tool-1',
      { candidateId: 'candidate', reason: 'needed' },
      undefined,
      toolContext
    )
  assert.equal((await install()).isError, true)
  assert.equal(refreshes, 0)
  response = { ok: true, installed: true, packages: [] }
  const result = await install()
  assert.equal(refreshes, 1)
  assert.equal(result.isError, true)
  assert.deepEqual(result.details, {
    ok: true,
    installed: true,
    packages: [],
    status: 'installed_pending_refresh',
    requiresSessionRefresh: true,
    retryRefreshWith: {
      candidateId: 'candidate',
      refreshOnly: true
    }
  })
  assert.match(JSON.stringify(result.content), /已安装，当前会话待刷新.*refreshOnly=true/)
})

test('approval presents exact source, dependency versions and task purpose', () => {
  const summary = capabilityApprovalSummary({
    runtimeSessionId: 'runtime-1',
    candidateId: 'candidate',
    root: { type: 'wrapper', id: 'module-local-demo', version: '2.0.0' },
    action: 'install',
    reason: '分析当前样本',
    source: 'Phi Packages',
    trust: 'official',
    totalSize: 2048,
    environments: ['phi:nextflow@1'],
    packages: [
      {
        type: 'wrapper',
        id: 'module-nf-core-dependency',
        version: '1.2.3',
        title: '依赖模块',
        source: 'Phi Packages',
        trust: 'official',
        size: 2048,
        alreadyInstalled: false
      }
    ]
  })
  assert.match(summary, /module-local-demo @ 2.0.0/)
  assert.match(summary, /module-nf-core-dependency @ 1.2.3/)
  assert.match(summary, /official signed source/)
  assert.match(summary, /^Install Wrapper: /)
  assert.match(summary, /Purpose: 分析当前样本/)
  assert.match(summary, /Included packages and dependencies:/)
  assert.match(summary, /Wrapper 依赖模块/)
  assert.match(summary, /Estimated download: 0\.00 MB/)
  assert.match(summary, /分析当前样本/)
  assert.match(summary, /phi:nextflow@1/)
})

test('approval uses English resource types and host source labels while retaining author text', () => {
  for (const [type, label] of [
    ['skill', 'Skill'],
    ['mcp', 'Connector'],
    ['plugin', 'Plugin']
  ] as const) {
    const summary = capabilityApprovalSummary({
      runtimeSessionId: 'runtime-1',
      candidateId: 'candidate',
      root: { type, id: 'test-resource', version: '1.0.0' },
      action: 'enable',
      reason: '分析当前样本',
      source: 'Phi 官网',
      trust: 'imported',
      totalSize: 0,
      environments: [],
      packages: [
        {
          type,
          id: 'test-resource',
          version: '1.0.0',
          title: '作者提供的名称',
          source: '自建目录',
          trust: 'imported',
          size: 0,
          alreadyInstalled: true
        }
      ]
    })
    assert.ok(summary.startsWith(`Enable ${label}: test-resource @ 1.0.0`))
    assert.match(summary, /Source: Phi Website \(configured source\)/)
    assert.ok(summary.includes(`${label} 作者提供的名称`))
    assert.match(summary, /自建目录, already installed/)
    assert.doesNotMatch(summary, /Phi 官网/)
    assert.doesNotMatch(summary, /Required environments:/)
  }
})

test('plan mode can discover modules while installation stays blocked until the plan is approved', () => {
  assert.equal(planModeToolDecision(true, 'capability_search', { query: 'scanpy' }).allowed, true)
  assert.equal(planModeToolDecision(true, 'find_skills', { query: 'scanpy' }).allowed, true)
  assert.equal(
    planModeToolDecision(true, 'capability_install', { candidateId: 'candidate' }).allowed,
    false
  )
})

test('runtimes without live refresh return an explicit installation receipt requiring a new session', async () => {
  const tools = buildCapabilityTools(async () => ({ ok: true, installed: true, packages: [] }), {
    runtimeSessionId: 'runtime-1'
  })
  const result = await tools[1].execute(
    'tool-1',
    { candidateId: 'candidate', reason: 'needed' },
    undefined,
    toolContext
  )
  assert.equal(result.isError, undefined)
  assert.deepEqual(result.details, {
    ok: true,
    installed: true,
    packages: [],
    status: 'installed_pending_refresh',
    requiresSessionRefresh: true,
    notice: '已安装，当前会话待刷新。请重新打开当前会话后使用新模块。'
  })
})

test('resolveCanonicalWrapperId maps workflow, module, and subworkflow package IDs cleanly', () => {
  assert.equal(resolveCanonicalWrapperId('workflow-nf-core-scrnaseq'), 'nf-core/workflows/scrnaseq')
  assert.equal(
    resolveCanonicalWrapperId('module-local-reference-genome-fetch'),
    'local/modules/reference-genome-fetch'
  )
  assert.equal(
    resolveCanonicalWrapperId('subworkflow-nf-core-bam-sort-stats-samtools'),
    'nf-core/subworkflows/bam-sort-stats-samtools'
  )
  assert.equal(
    resolveCanonicalWrapperId('nf-core/workflows/scrnaseq'),
    'nf-core/workflows/scrnaseq'
  )
  assert.equal(resolveCanonicalWrapperId('support-nf-core-assets'), undefined)
})

test('capability_install enriches installed wrapper receipts with invokeHint while preserving legacy fields', async () => {
  const rawReceipt = {
    ok: true,
    installed: true,
    root: { type: 'wrapper', id: 'workflow-nf-core-scrnaseq', version: '1.0.0' },
    packages: [{ type: 'wrapper', id: 'workflow-nf-core-scrnaseq', version: '1.0.0' }],
    usage: [{ type: 'wrapper', id: 'workflow-nf-core-scrnaseq', path: '/tmp/wrappers/tree' }]
  }
  const tools = buildCapabilityTools(async () => rawReceipt, {
    runtimeSessionId: 'runtime-1',
    onInstalled: async () => undefined
  })
  const result = await tools[1].execute(
    'tool-1',
    { candidateId: 'candidate', reason: 'run scRNA-seq pipeline' },
    undefined,
    toolContext
  )
  assert.equal(result.isError, undefined)
  const details = result.details as Record<string, unknown>
  assert.equal(details.ok, true)
  assert.equal(details.installed, true)
  assert.deepEqual(details.root, rawReceipt.root)
  assert.deepEqual(details.packages, rawReceipt.packages)
  assert.deepEqual(details.usage, rawReceipt.usage)
  const invokeHint = details.invokeHint as {
    tool: string
    wrapperId?: string
    nextStep: string
  }
  assert.equal(invokeHint.tool, 'Wrapper')
  assert.equal(invokeHint.wrapperId, 'nf-core/workflows/scrnaseq')
  assert.match(invokeHint.nextStep, /wrapper_inspect[\s\S]*wrapper_run/)
  assert.match(invokeHint.nextStep, /resources[\s\S]*cpus[\s\S]*memory[\s\S]*time/)
  assert.match(invokeHint.nextStep, /nextflow run/)
  assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), details)
})

test('capability_install leaves non-wrapper receipts unchanged without invokeHint', async () => {
  const skillReceipt = {
    ok: true,
    installed: true,
    root: { type: 'skill', id: 'scanpy-qc', version: '1.0.0' },
    packages: []
  }
  const tools = buildCapabilityTools(async () => skillReceipt, {
    runtimeSessionId: 'runtime-1',
    onInstalled: async () => undefined
  })
  const result = await tools[1].execute(
    'tool-1',
    { candidateId: 'candidate', reason: 'qc skill' },
    undefined,
    toolContext
  )
  assert.equal(result.isError, undefined)
  assert.deepEqual(result.details, skillReceipt)
})

test('capability_search enriches ready MCP candidates with live runtimeStatus and invokeHint', async () => {
  const searchResult = {
    candidates: [
      {
        candidateId: 'c-active',
        type: 'mcp',
        id: 'pubmed',
        installed: true,
        enabled: true,
        nextAction: 'ready'
      },
      {
        candidateId: 'c-deferred',
        type: 'mcp',
        id: 'chembl',
        installed: true,
        enabled: true,
        nextAction: 'ready'
      },
      {
        candidateId: 'c-disconnected',
        type: 'mcp',
        id: 'omics-sniffer',
        installed: true,
        enabled: true,
        nextAction: 'ready'
      },
      {
        candidateId: 'c-bio-prefix',
        type: 'mcp',
        id: 'bio',
        installed: true,
        enabled: true,
        nextAction: 'ready'
      },
      {
        candidateId: 'c-uninstalled',
        type: 'mcp',
        id: 'biorxiv',
        installed: false,
        enabled: false,
        nextAction: 'install'
      }
    ],
    errors: [],
    officialAvailable: true,
    canFindExternal: false
  }
  const [capSearch] = buildCapabilityTools(async () => searchResult, {
    runtimeSessionId: 'runtime-1',
    inspectMcpRuntime: () => ({
      summaries: [
        { name: 'mcp__pubmed_search', active: true, server: 'pubmed', tool: 'search' },
        { name: 'mcp__chembl_query', active: false, server: 'chembl', tool: 'query' },
        { name: 'mcp__bio_tools_search', active: true, server: 'bio_tools', tool: 'search' }
      ],
      unavailableServers: ['omics-sniffer']
    })
  })
  const res = await capSearch!.execute(
    'tool-1',
    { query: 'omics', type: 'mcp' },
    undefined,
    toolContext
  )
  const details = res.details as { candidates: Array<Record<string, unknown>> }
  const byId = new Map(details.candidates.map((c) => [c.id as string, c]))

  assert.equal(byId.get('pubmed')?.runtimeStatus, 'active')
  assert.deepEqual(byId.get('pubmed')?.activeTools, ['mcp__pubmed_search'])
  assert.equal((byId.get('pubmed')?.invokeHint as { tool?: string })?.tool, 'mcp__pubmed_search')

  assert.equal(byId.get('chembl')?.runtimeStatus, 'deferred')
  assert.deepEqual(byId.get('chembl')?.deferredTools, ['mcp__chembl_query'])
  assert.equal((byId.get('chembl')?.invokeHint as { tool?: string })?.tool, 'capability_activate')

  assert.equal(byId.get('omics-sniffer')?.runtimeStatus, 'disconnected')
  assert.equal(
    (byId.get('omics-sniffer')?.invokeHint as { tool?: string })?.tool,
    'capability_activate'
  )
  assert.match(
    (byId.get('omics-sniffer')?.invokeHint as { nextStep?: string })?.nextStep ?? '',
    /unavailable at session startup/
  )

  // Prefix collision guard: `bio` must not falsely match `bio_tools`
  assert.equal(byId.get('bio')?.runtimeStatus, 'disconnected')
  assert.equal(byId.get('bio')?.activeTools, undefined)

  assert.equal(byId.get('biorxiv')?.runtimeStatus, undefined)
  assert.equal(byId.get('biorxiv')?.invokeHint, undefined)

  // A surface without capability_activate (PlanStep) is never told to call it.
  const [childSearch] = buildCapabilityTools(async () => searchResult, {
    runtimeSessionId: 'runtime-1',
    caller: 'planStep',
    inspectMcpRuntime: () => ({
      summaries: [
        { name: 'mcp__pubmed_search', active: true, server: 'pubmed', tool: 'search' },
        { name: 'mcp__chembl_query', active: false, server: 'chembl', tool: 'query' }
      ],
      unavailableServers: ['omics-sniffer']
    })
  })
  const childRes = await childSearch!.execute(
    'tool-2',
    { query: 'omics', type: 'mcp' },
    undefined,
    toolContext
  )
  const childText = childRes.content.map((part) => ('text' in part ? part.text : '')).join('\n')
  assert.doesNotMatch(childText, /capability_activate\(/)
  const childById = new Map(
    (childRes.details as { candidates: Array<Record<string, unknown>> }).candidates.map((c) => [
      c.id as string,
      c
    ])
  )
  assert.equal(childById.get('pubmed')?.runtimeStatus, 'active')
  assert.equal(childById.get('chembl')?.runtimeStatus, 'unavailable')
  assert.equal((childById.get('chembl')?.invokeHint as { tool?: string })?.tool, undefined)
  assert.match(
    (childById.get('omics-sniffer')?.invokeHint as { nextStep?: string })?.nextStep ?? '',
    /main agent should activate "omics-sniffer"/
  )

  // The main session while planning: activation and installs are disabled, not role-forbidden.
  const forwarded: unknown[] = []
  const [planSearch] = buildCapabilityTools(
    async (_method, params) => {
      forwarded.push(params)
      return searchResult
    },
    {
      runtimeSessionId: 'runtime-1',
      isToolActive: (name) => name !== 'capability_install' && name !== 'capability_activate',
      inspectMcpRuntime: () => ({ summaries: [], unavailableServers: ['omics-sniffer'] })
    }
  )
  const planRes = await planSearch!.execute(
    'tool-3',
    { query: 'omics', type: 'mcp' },
    undefined,
    toolContext
  )
  assert.equal((forwarded[0] as { canInstall?: boolean }).canInstall, false)
  const planText = planRes.content.map((part) => ('text' in part ? part.text : '')).join('\n')
  assert.doesNotMatch(planText, /capability_activate\(/)
  assert.match(planText, /disabled while planning; plan to activate \\"omics-sniffer\\"/)
})

test('capability_search tells PlanStep that plugin specialists are delegated by the main agent', async () => {
  const detail = {
    detailRef: 'cap:g:plugin:lipidomics',
    type: 'plugin',
    id: 'lipidomics',
    title: 'Lipidomics',
    installed: true,
    enabled: true,
    invoke: 'Delegate to the installed Lipidomics specialist directly.'
  }
  const host = async (): Promise<unknown> => ({ ...empty(), detail })
  const search = async (caller?: 'planStep'): Promise<string> => {
    const [tool] = buildCapabilityTools(host, {
      runtimeSessionId: 'runtime-1',
      ...(caller ? { caller } : {})
    })
    const res = await tool!.execute(
      'tool-1',
      { detail: 'cap:g:plugin:lipidomics' },
      undefined,
      toolContext
    )
    return (res.details as { detail: { invoke: string } }).detail.invoke
  }
  assert.equal(await search(), detail.invoke, 'the main agent keeps the delegation hint')
  const planStepInvoke = await search('planStep')
  assert.doesNotMatch(planStepInvoke, /^Delegate to/)
  assert.match(planStepInvoke, /main agent should delegate to "Lipidomics"/)
})

test('canInstall=false gates unauthenticated MCPs and disabled wrappers in direct invoke mode', async () => {
  const { sanitizeDetailForRole } =
    await import('../src/main/agent/packages/capability-service-helpers')

  const unauthMcp = sanitizeDetailForRole(
    {
      detailRef: 'cap:g:mcp:clinical-trials',
      candidateId: 'cand-unauth-mcp',
      type: 'mcp',
      id: 'clinical-trials',
      shortName: 'clinical-trials',
      title: 'ClinicalTrials',
      summary: 'Trials connector',
      version: '1.0.0',
      source: 'Phi Packages',
      installed: true,
      enabled: true,
      nextAction: 'authenticate',
      invoke:
        'Authenticate via capability_install({ candidateId: "cand-unauth-mcp", reason: "..." }), then call capability_activate({ servers: ["clinical-trials"] }).'
    },
    false
  )
  assert.equal(unauthMcp.candidateId, undefined)
  assert.equal(unauthMcp.nextAction, undefined)
  assert.doesNotMatch(unauthMcp.invoke, /capability_install\s*\(/)
  assert.match(unauthMcp.invoke, /not yet authenticated/)

  // Passing the sanitized unauthenticated MCP through buildCapabilityTools must NOT re-enrich it as ready
  const [unauthMcpSearch] = buildCapabilityTools(async () => ({ ...empty(), detail: unauthMcp }), {
    runtimeSessionId: 'runtime-1',
    isToolActive: (name) => name !== 'capability_install',
    getMcpRuntimeStatus: () => ({
      summaries: [{ name: 'mcp__clinical-trials__search', active: false }],
      unavailableServers: []
    })
  })
  const unauthMcpRes = await unauthMcpSearch!.execute(
    'tool-unauth-mcp-1',
    { detail: 'cap:g:mcp:clinical-trials' },
    undefined,
    toolContext
  )
  const unauthMcpInvoke = (unauthMcpRes.details as { detail: { invoke: string } }).detail.invoke
  assert.match(unauthMcpInvoke, /not yet authenticated/)
  assert.doesNotMatch(unauthMcpInvoke, /capability_activate/)

  const disabledWrapper = sanitizeDetailForRole(
    {
      detailRef: 'cap:g:wrapper:nf-core-fastqc',
      candidateId: 'cand-disabled-wrap',
      type: 'wrapper',
      id: 'nf-core-fastqc',
      shortName: 'fastqc',
      title: 'FastQC',
      summary: 'QC',
      version: '1.0.0',
      source: 'Phi Packages',
      installed: true,
      enabled: false,
      nextAction: 'enable',
      invoke: 'Enable via capability_install({ candidateId: "cand-disabled-wrap", reason: "..." })'
    },
    false
  )
  const [directPlanSearch] = buildCapabilityTools(
    async () => ({ ...empty(), detail: disabledWrapper }),
    {
      runtimeSessionId: 'runtime-1',
      wrapperInvokeMode: 'direct',
      isToolActive: (name) => name !== 'capability_install'
    }
  )
  const directRes = await directPlanSearch!.execute(
    'tool-direct-1',
    { detail: 'cap:g:wrapper:nf-core-fastqc' },
    undefined,
    toolContext
  )
  const directInvoke = (directRes.details as { detail: { invoke: string } }).detail.invoke
  assert.doesNotMatch(directInvoke, /Call wrapper_inspect/)
  assert.doesNotMatch(directInvoke, /capability_install\s*\(/)
  assert.match(directInvoke, /currently disabled/)
})

test('canInstall=false preserves ungated cursor items across mode transitions and satisfies strict findSkills schema', async () => {
  const { paginateGatedSearchCandidates } =
    await import('../src/main/agent/packages/capability-service-helpers')
  const { createCapabilitySearchSessionState } =
    await import('../src/main/agent/packages/capability-search-state')
  const { CAPABILITY_HOST_METHODS } = await import('../src/main/agent/packages/capability-tools')
  const { KERNEL_HOST_CAPABILITY_REGISTRY } =
    await import('../src/shared/kernel-protocol/host-capabilities')

  const searchState = createCapabilitySearchSessionState(() => 'g1')
  const mkItem = (id: string): CapabilitySearchResult['candidates'][number] => ({
    candidateId: `cand-${id}`,
    type: 'skill' as const,
    id,
    version: '1.0.0',
    title: id,
    summary: id,
    source: 'Phi Packages',
    trust: 'official' as const,
    installed: false,
    enabled: false,
    size: 10,
    nextAction: 'install' as const
  })
  const page1 = paginateGatedSearchCandidates({
    allCandidates: [mkItem('s1'), mkItem('s2')],
    canInstall: false,
    limit: 1,
    runtimeSessionId: 'rt-cursor',
    searchState
  })
  assert.equal(page1.candidates[0]?.candidateId, '')
  assert.ok(page1.nextCursor)
  const rawPage2 = searchState.consumeCursor('rt-cursor', page1.nextCursor!)
  assert.equal(rawPage2?.candidates[0]?.candidateId, 'cand-s2')

  let findSkillsMethod = ''
  let findSkillsParams: unknown
  const [extPlanSearch] = buildCapabilityTools(
    async (method, params) => {
      findSkillsMethod = method
      findSkillsParams = params
      return empty()
    },
    {
      runtimeSessionId: 'runtime-1',
      isToolActive: (name) => name !== 'capability_install'
    }
  )
  await extPlanSearch!.execute(
    'tool-ext-1',
    { query: 'spatial', type: 'skill', includeExternal: true },
    undefined,
    toolContext
  )
  assert.equal(findSkillsMethod, CAPABILITY_HOST_METHODS.findSkills)
  assert.equal((findSkillsParams as { canInstall?: boolean }).canInstall, false)
  const parsedFindSkills =
    KERNEL_HOST_CAPABILITY_REGISTRY['capabilities.findSkills'].params.safeParse(findSkillsParams)
  assert.equal(parsedFindSkills.success, true, JSON.stringify(parsedFindSkills))
})
