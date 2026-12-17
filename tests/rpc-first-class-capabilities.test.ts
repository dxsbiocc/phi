import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  CAPABILITY_ACTIVATE_TOOL_NAME,
  MAX_ACTIVE_NATIVE_MCP,
  renderGroupedCapabilitiesBlock
} from '../src/main/agent/engine/phi-extension/lib/capabilities-block'
import { resolveExecutionProfile } from '../src/main/agent/engine/phi-extension/lib/execution-profile'
import {
  rpcPlanningToolDecision,
  rpcPromptPolicy,
  rpcPromptPolicyHash,
  RPC_PROMPT_POLICY_FILE
} from '../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy'
import {
  executionRoster,
  parseExecutionMessage,
  signExecutionMessage,
  type RpcExecutionControl,
  type RpcExecutionLaunchIdentity,
  type RpcExecutionTool
} from '../src/main/agent/engine/phi-extension/lib/rpc-execution-protocol'
import type { RpcRuntimeConfig } from '../src/main/agent/engine/phi-extension/lib/rpc-runtime-config'
import { createRpcPromptExtension } from '../src/main/agent/engine/phi-extension/extensions/rpc-prompt'
import {
  createRpcCapabilityActivationExtension,
  hasDeferredRpcMcpTools,
  RPC_CAPABILITY_ACTIVATE_SCHEMA
} from '../src/main/agent/engine/phi-extension/extensions/rpc-capability-activation'
import { createRpcExecutionAuthorityExtension } from '../src/main/agent/engine/phi-extension/extensions/rpc-execution-authority'

const basePolicy = {
  schema: 1 as const,
  nonce: '0123456789abcdef',
  phiSessionId: 'phi-session-cap',
  projectId: 'project-cap',
  projectRoot: '/remote/work',
  contextRoot: '/remote/work',
  hostAlias: 'fixture-host',
  generation: 1,
  contextFiles: [
    { path: 'ssh://fixture-host/remote/work/AGENTS.md', content: 'Project instructions' }
  ]
}

test('desktop-mcp-adapter always uses essential loadMode with zero discoverable fallback', () => {
  const source = readFileSync('src/main/agent/engine/rpc/desktop-mcp-adapter.ts', 'utf8')
  assert.match(source, /loadMode:\s*'essential'/)
  assert.doesNotMatch(source, /loadMode:\s*'discoverable'/)
  assert.doesNotMatch(source, /DIRECT_NATIVE_MCP_THRESHOLD/)
})

test('remote subagents enable ScientificAudit isolated scratch directory on ssh executionHost', () => {
  const source = readFileSync('src/main/agent/engine/in-process/subagents.ts', 'utf8')
  assert.doesNotMatch(source, /isIsolatedAudit\s*&&\s*deps\.executionHost\s*!==\s*'ssh'/)
  assert.match(source, /const auditScratchDir = isIsolatedAudit \? createAuditScratchDir/)
})

test('rpcPlanningToolDecision always blocks capability and agent control tools even with permissive custom predicate', () => {
  const alwaysAllow = (): boolean => true
  for (const mode of ['plan', 'plan_execute'] as const) {
    for (const blocked of [
      'capability_install',
      'capability_activate',
      'agent_wait',
      'agent_steer',
      'agent_stop'
    ]) {
      assert.equal(
        rpcPlanningToolDecision(mode, blocked, {}, true, alwaysAllow).allowed,
        false,
        `${mode} must block ${blocked}`
      )
    }
    assert.equal(
      rpcPlanningToolDecision(mode, 'custom_read_only_tool', {}, true, alwaysAllow).allowed,
      true,
      `${mode} still allows genuine read-only custom tools`
    )
  }
})

test('rpcPromptPolicy validates optional capabilities strictly and keeps hash byte-identical when omitted', () => {
  const omitted = rpcPromptPolicy(basePolicy)
  assert.equal('capabilities' in omitted, false)
  const expectedLegacyHash = rpcPromptPolicyHash(
    Object.freeze({
      ...basePolicy,
      contextFiles: Object.freeze(basePolicy.contextFiles.map((f) => Object.freeze({ ...f })))
    })
  )
  assert.equal(rpcPromptPolicyHash(omitted), expectedLegacyHash)

  const withCaps = rpcPromptPolicy({
    ...basePolicy,
    capabilities: {
      wrappers: [
        { id: 'nf-core/fastqc', title: 'FastQC', summary: 'Quality control for FASTQ reads' }
      ],
      skills: [
        { name: 'scanpy-qc', description: 'Single-cell RNA-seq QC' },
        { name: 'internal-hidden', description: 'Hidden skill', hide: true }
      ],
      specialists: [
        {
          name: 'ScientificAudit',
          description: 'Independent scientific auditor',
          delegation: 'Delegate verification'
        }
      ],
      unavailableMcpServers: ['biorxiv']
    }
  })

  assert.ok(withCaps.capabilities)
  assert.ok(Object.isFrozen(withCaps.capabilities))
  assert.ok(Object.isFrozen(withCaps.capabilities.wrappers))
  assert.ok(Object.isFrozen(withCaps.capabilities.wrappers?.[0]))
  assert.ok(Object.isFrozen(withCaps.capabilities.skills))
  assert.ok(Object.isFrozen(withCaps.capabilities.skills?.[0]))
  assert.ok(Object.isFrozen(withCaps.capabilities.specialists))
  assert.ok(Object.isFrozen(withCaps.capabilities.specialists?.[0]))
  assert.ok(Object.isFrozen(withCaps.capabilities.unavailableMcpServers))

  // Extra keys on capabilities or nested objects are rejected.
  assert.throws(() => rpcPromptPolicy({ ...basePolicy, capabilities: { unknownKey: [] } as never }))
  assert.throws(() =>
    rpcPromptPolicy({
      ...basePolicy,
      capabilities: { wrappers: [{ id: 'w1', extra: 'nope' }] as never }
    })
  )
  assert.throws(() =>
    rpcPromptPolicy({
      ...basePolicy,
      capabilities: { skills: [{ name: 's1', filePath: '/etc/passwd' }] as never }
    })
  )
  assert.throws(() =>
    rpcPromptPolicy({
      ...basePolicy,
      capabilities: { specialists: [{ name: 'sp1', prompt: 'inject' }] as never }
    })
  )
  // NUL bytes, empty names, bad types, and over-limit arrays are rejected.
  assert.throws(() =>
    rpcPromptPolicy({
      ...basePolicy,
      capabilities: { wrappers: [{ id: 'bad\0id' }] }
    })
  )
  assert.throws(() =>
    rpcPromptPolicy({
      ...basePolicy,
      capabilities: { unavailableMcpServers: ['   '] }
    })
  )
  assert.throws(() =>
    rpcPromptPolicy({
      ...basePolicy,
      capabilities: { skills: [{ name: 's1', hide: 'yes' as never }] }
    })
  )
  assert.throws(() =>
    rpcPromptPolicy({
      ...basePolicy,
      capabilities: {
        specialists: Array.from({ length: 65 }, (_, i) => ({ name: `sp-${i}` }))
      }
    })
  )
  assert.throws(() =>
    rpcPromptPolicy({
      ...basePolicy,
      capabilities: {
        wrappers: Array.from({ length: 129 }, (_, i) => ({ id: `w-${i}` }))
      }
    })
  )
})

test('createRpcPromptExtension renders complete <phi_capabilities> matching local format at prompt tail', async (t) => {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'phi-rpc-prompt-cap-')))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const projectRoot = dir
  const policy = rpcPromptPolicy({
    ...basePolicy,
    projectRoot,
    contextRoot: projectRoot,
    workMode: 'plan_execute',
    contextFiles: [{ path: `ssh://fixture-host${projectRoot}/AGENTS.md`, content: 'Instructions' }],
    capabilities: {
      unavailableMcpServers: ['biorxiv'],
      wrappers: [
        { id: 'nf-core/workflows/rnaseq', summary: 'RNA-seq quantification workflow' },
        { id: 'nf-core/modules/fastqc', summary: 'FASTQ QC module (must not appear in Workflows)' }
      ],
      skills: [
        { name: 'scanpy-qc', description: 'Single-cell QC' },
        { name: 'hidden-skill', description: 'Should stay hidden', hide: true }
      ],
      specialists: [{ name: 'ScientificAudit', description: 'Independent auditor' }]
    }
  })
  await writeFile(join(dir, RPC_PROMPT_POLICY_FILE), JSON.stringify(policy), { mode: 0o600 })

  const activeTools = [
    'read',
    'propose_plan_steps',
    'capability_activate',
    'mcp__pubmed_search_articles'
  ]
  const hiddenTools = ['mcp__chembl_get_target', 'mcp__my_server_fetch_data']
  const runtime = {
    schema: 1,
    nonce: policy.nonce,
    phiSessionId: policy.phiSessionId,
    projectId: policy.projectId,
    projectRoot,
    generation: policy.generation,
    promptPolicyHash: rpcPromptPolicyHash(policy),
    generationDirectory: dir,
    activeTools,
    hiddenTools,
    execution: {
      capability: 'a'.repeat(64),
      tools: [
        { name: 'read', site: 'native' },
        {
          name: 'propose_plan_steps',
          site: 'host',
          parameters: { type: 'object', properties: {} }
        },
        {
          name: 'mcp__pubmed_search_articles',
          site: 'host',
          parameters: { type: 'object', properties: {} }
        },
        {
          name: 'mcp__chembl_get_target',
          site: 'host',
          parameters: { type: 'object', properties: {} }
        },
        {
          name: 'mcp__my_server_fetch_data',
          site: 'host',
          parameters: { type: 'object', properties: {} }
        }
      ]
    }
  } as unknown as RpcRuntimeConfig

  const toolMeta = new Map<string, { name: string; label?: string }>([
    ['read', { name: 'read', label: 'Read' }],
    ['propose_plan_steps', { name: 'propose_plan_steps', label: 'Propose Plan' }],
    ['capability_activate', { name: 'capability_activate', label: 'Activate Capability' }],
    [
      'mcp__pubmed_search_articles',
      { name: 'mcp__pubmed_search_articles', label: 'pubmed/search_articles' }
    ],
    ['mcp__chembl_get_target', { name: 'mcp__chembl_get_target', label: 'chembl/get_target' }],
    [
      'mcp__my_server_fetch_data',
      { name: 'mcp__my_server_fetch_data', label: 'my-server/fetch_data' }
    ]
  ])

  const sessionManager = { getSessionId: () => 'omp-prompt-1' }
  const session = {
    sessionManager,
    getToolByName: (name: string) => toolMeta.get(name)
  }
  const hooks = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const pi = {
    pi: {
      AgentRegistry: {
        global: () => ({
          get: (id: string) => (id === 'Main' ? { kind: 'main', session } : undefined)
        })
      },
      buildSystemPrompt: async () => ({ systemPrompt: ['BASE_SYSTEM_PROMPT'] })
    },
    on(event: string, handler: (...args: unknown[]) => Promise<unknown>) {
      hooks.set(event, handler)
    },
    getActiveTools: () => activeTools
  }

  const promptExt = createRpcPromptExtension(runtime, new AbortController().signal)
  await promptExt.extension(pi as never)
  const beforeStart = hooks.get('before_agent_start')
  assert.ok(beforeStart)

  const result = (await beforeStart(
    {},
    { agent: { id: 'Main', kind: 'main' }, sessionManager, cwd: projectRoot }
  )) as { systemPrompt: string[] }

  const expectedBlock = renderGroupedCapabilitiesBlock({
    executionProfile: resolveExecutionProfile({ platform: 'linux', hostKind: 'ssh' }),
    installedPlugins: [{ name: 'ScientificAudit', description: 'Independent auditor' }],
    installedSkills: [
      { name: 'scanpy-qc', description: 'Single-cell QC' },
      { name: 'hidden-skill', description: 'Should stay hidden', hide: true }
    ],
    mcpTools: [
      {
        name: 'mcp__pubmed_search_articles',
        active: true,
        server: 'pubmed',
        tool: 'search_articles'
      },
      { name: 'mcp__chembl_get_target', active: false, server: 'chembl', tool: 'get_target' },
      {
        name: 'mcp__my_server_fetch_data',
        active: false,
        server: 'my-server',
        tool: 'fetch_data'
      }
    ],
    unavailableMcpServers: ['biorxiv'],
    installedWorkflows: [
      { id: 'nf-core/workflows/rnaseq', summary: 'RNA-seq quantification workflow' }
    ]
  })

  // Verify exact block match and KV-cache tail ordering (capabilities just before workModePrompt).
  assert.equal(result.systemPrompt.at(-2), expectedBlock)
  assert.match(result.systemPrompt.at(-1)!, /propose_plan_steps/)
  assert.match(expectedBlock, /\[MCP · available\]\npubmed/)
  assert.match(expectedBlock, /\[MCP · activate via capability_activate\]\nchembl\nmy-server/)
  assert.match(expectedBlock, /\[MCP · unavailable\]\nbiorxiv/)
  assert.match(
    expectedBlock,
    /\[Workflows · installed\]\nnf-core\/workflows\/rnaseq — RNA-seq quantification workflow/
  )
  assert.doesNotMatch(expectedBlock, /fastqc/)
  assert.match(expectedBlock, /\[Skills · installed\]\nscanpy-qc — Single-cell QC/)
  assert.doesNotMatch(expectedBlock, /hidden-skill/)
  assert.match(expectedBlock, /\[Plugins · installed\]\nScientificAudit — Independent auditor/)
})

test('remote capability_activate promotes signed deferred MCP tools, rejects injection, enforces cap & plan mode, and serializes mutations', async () => {
  const projectRoot = realpathSync('.')
  const mcpToolDefs: Array<{ name: string; label: string }> = [
    { name: 'mcp__pubmed_search_articles', label: 'pubmed/search_articles' },
    { name: 'mcp__pubmed_fetch_abstract', label: 'pubmed/fetch_abstract' },
    { name: 'mcp__chembl_get_target', label: 'chembl/get_target' },
    { name: 'mcp__my_server_fetch_data', label: 'my-server/fetch_data' },
    ...Array.from({ length: 35 }, (_, i) => ({
      name: `mcp__bulk_tool_${String(i).padStart(2, '0')}`,
      label: `bulk/tool_${String(i).padStart(2, '0')}`
    }))
  ]

  const rosterTools: RpcExecutionTool[] = [
    { name: 'read', site: 'native' },
    { name: 'bash', site: 'native' },
    ...mcpToolDefs.map((t) => ({
      name: t.name,
      site: 'host' as const,
      parameters: { type: 'object', properties: {} }
    }))
  ]

  const runtime = {
    projectRoot,
    activeTools: ['read', 'bash'],
    hiddenTools: mcpToolDefs.map((t) => t.name),
    execution: { capability: 'c'.repeat(64), tools: rosterTools }
  } as unknown as RpcRuntimeConfig

  assert.equal(hasDeferredRpcMcpTools(runtime), true)
  assert.equal(
    hasDeferredRpcMcpTools({ ...runtime, hiddenTools: ['non_mcp_tool'] } as RpcRuntimeConfig),
    false
  )

  let active = ['read', 'bash', CAPABILITY_ACTIVATE_TOOL_NAME]
  let workMode: 'auto' | 'direct' | 'plan' | 'plan_execute' = 'auto'
  let runReady = true
  let failNextSetActive = false
  let setActiveCalls = 0
  let inFlightSetActive = 0
  let maxConcurrentSetActive = 0
  const lifetime = new AbortController()

  const toolMeta = new Map(mcpToolDefs.map((t) => [t.name, t]))
  let registeredTool:
    | {
        name: string
        loadMode?: string
        concurrency?: string
        approval?: string
        parameters?: unknown
        execute: (
          id: string,
          params: unknown,
          signal: AbortSignal | undefined,
          onUpdate: unknown,
          ctx: unknown
        ) => Promise<{
          content: Array<{ type: string; text: string }>
          details?: unknown
          isError?: boolean
        }>
      }
    | undefined

  const pi = {
    pi: {
      AgentRegistry: {
        global: () => ({
          get: (id: string) =>
            id === 'Main'
              ? {
                  kind: 'main',
                  session: { getToolByName: (name: string) => toolMeta.get(name) }
                }
              : undefined
        })
      }
    },
    registerTool(def: typeof registeredTool) {
      registeredTool = def
    },
    getActiveTools: () => [...active],
    async setActiveTools(next: string[]) {
      setActiveCalls += 1
      inFlightSetActive += 1
      maxConcurrentSetActive = Math.max(maxConcurrentSetActive, inFlightSetActive)
      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlightSetActive -= 1
      if (failNextSetActive) {
        failNextSetActive = false
        throw new Error('simulated setActiveTools failure')
      }
      active = [...next]
    }
  }

  const ext = createRpcCapabilityActivationExtension({
    runtime,
    signal: lifetime.signal,
    getActiveWorkMode: () => workMode,
    isMainRunReady: () => runReady
  })
  await ext(pi as never)

  assert.ok(registeredTool)
  assert.equal(registeredTool.name, CAPABILITY_ACTIVATE_TOOL_NAME)
  assert.equal(registeredTool.loadMode, 'essential')
  assert.equal(registeredTool.concurrency, 'exclusive')
  assert.equal(registeredTool.approval, 'read')
  assert.deepEqual(registeredTool.parameters, RPC_CAPABILITY_ACTIVATE_SCHEMA)

  const mainCtx = { agent: { id: 'Main', kind: 'main' }, cwd: projectRoot }

  // 1) Refuses in plan and plan_execute modes.
  for (const blockedMode of ['plan', 'plan_execute'] as const) {
    workMode = blockedMode
    await assert.rejects(
      () =>
        registeredTool!.execute(
          'call-plan',
          { servers: ['pubmed'] },
          undefined,
          undefined,
          mainCtx
        ),
      /Cannot activate MCP tools during plan mode/
    )
  }
  workMode = 'auto'

  // 2) Refuses when main run is not ready or caller is not main agent.
  runReady = false
  await assert.rejects(
    () =>
      registeredTool!.execute(
        'call-not-ready',
        { servers: ['pubmed'] },
        undefined,
        undefined,
        mainCtx
      ),
    /requires an active main run/
  )
  runReady = true
  await assert.rejects(
    () =>
      registeredTool!.execute('call-child', { servers: ['pubmed'] }, undefined, undefined, {
        agent: { id: 'Child', kind: 'subagent' },
        cwd: projectRoot
      }),
    /main agent/
  )

  // 3) Promotes by wire name, __ alias, short name, and normalized server name; rejects non-roster injection.
  const res1 = await registeredTool.execute(
    'call-1',
    {
      tools: [
        'mcp__pubmed_search_articles',
        'mcp__pubmed__fetch_abstract',
        'get_target',
        'mcp__evil_injected',
        'bash'
      ],
      servers: ['my_server', 'unknown_server']
    },
    undefined,
    undefined,
    mainCtx
  )
  const parsed1 = JSON.parse(res1.content[0].text)
  assert.deepEqual(parsed1.activated, [
    'mcp__chembl_get_target',
    'mcp__my_server_fetch_data',
    'mcp__pubmed_fetch_abstract',
    'mcp__pubmed_search_articles'
  ])
  assert.deepEqual(parsed1.alreadyActive, [])
  assert.deepEqual(parsed1.notFound, ['mcp__evil_injected', 'bash', 'unknown_server'])
  assert.ok(!active.includes('mcp__evil_injected'))

  // 4) Serializes concurrent activations cleanly without lost updates.
  const [c1, c2] = await Promise.all([
    registeredTool.execute(
      'call-conc-1',
      { tools: ['mcp__bulk_tool_00'] },
      undefined,
      undefined,
      mainCtx
    ),
    registeredTool.execute(
      'call-conc-2',
      { tools: ['mcp__bulk_tool_01'] },
      undefined,
      undefined,
      mainCtx
    )
  ])
  assert.deepEqual(JSON.parse(c1.content[0].text).activated, ['mcp__bulk_tool_00'])
  assert.deepEqual(JSON.parse(c2.content[0].text).activated, ['mcp__bulk_tool_01'])
  assert.equal(maxConcurrentSetActive, 1)
  assert.ok(active.includes('mcp__bulk_tool_00'))
  assert.ok(active.includes('mcp__bulk_tool_01'))

  // 5) Enforces MAX_ACTIVE_NATIVE_MCP (32) cap on bulk servers activation.
  // Currently 6 MCP tools are active (4 from res1 + 2 from concurrent); remaining quota = 26 out of 33 deferred bulk tools.
  const bulkRes = await registeredTool.execute(
    'call-bulk',
    { servers: ['bulk'] },
    undefined,
    undefined,
    mainCtx
  )
  const bulkParsed = JSON.parse(bulkRes.content[0].text)
  assert.equal(bulkParsed.activated.length, MAX_ACTIVE_NATIVE_MCP - 6)
  assert.deepEqual(bulkParsed.alreadyActive, ['mcp__bulk_tool_00', 'mcp__bulk_tool_01'])
  assert.equal(bulkParsed.deferredDueToCap.length, 33 - (MAX_ACTIVE_NATIVE_MCP - 6))
  assert.match(bulkParsed.note, /Active native MCP tool cap \(32\) reached/)
  assert.equal(active.filter((name) => name.startsWith('mcp__')).length, MAX_ACTIVE_NATIVE_MCP)

  // Explicit tool request can still activate a specific deferred tool past the bulk cap.
  const explicitTarget = bulkParsed.deferredDueToCap[0] as string
  const explicitRes = await registeredTool.execute(
    'call-explicit-over-cap',
    { tools: [explicitTarget] },
    undefined,
    undefined,
    mainCtx
  )
  assert.deepEqual(JSON.parse(explicitRes.content[0].text).activated, [explicitTarget])
  assert.ok(active.includes(explicitTarget))

  // 6) Rolls back cleanly if setActiveTools throws.
  const snapshotBeforeFail = [...active]
  const nextDeferred = bulkParsed.deferredDueToCap[1] as string
  failNextSetActive = true
  await assert.rejects(
    () =>
      registeredTool!.execute(
        'call-fail',
        { tools: [nextDeferred] },
        undefined,
        undefined,
        mainCtx
      ),
    /simulated setActiveTools failure/
  )
  assert.deepEqual(active, snapshotBeforeFail)
  assert.ok(setActiveCalls >= 4)

  // 7) Refuses after abort signal fires.
  lifetime.abort()
  await assert.rejects(
    () =>
      registeredTool!.execute(
        'call-aborted',
        { tools: [nextDeferred] },
        undefined,
        undefined,
        mainCtx
      ),
    /cancelled/
  )
})

test('createRpcExecutionAuthorityExtension admits capability_activate only when enabled, validates input, signs origin, and preserves roster.hash', async () => {
  const capability = 'e'.repeat(64)
  const identity: RpcExecutionLaunchIdentity = {
    nonce: '0123456789abcdef',
    phiSessionId: 'phi-auth-cap',
    projectId: 'project-auth-cap',
    cwd: realpathSync('.'),
    generation: 1
  }
  const roster: RpcExecutionTool[] = [
    { name: 'read', site: 'native' },
    {
      name: 'mcp__pubmed_search_articles',
      site: 'host',
      parameters: { type: 'object', properties: { query: { type: 'string' } } }
    }
  ]

  const expectedRosterHash = executionRoster(roster).hash

  async function makeFixture(allowCapabilityActivate: boolean): Promise<{
    call: (toolCallId: string, input: unknown) => Promise<unknown>
    notifications: string[]
  }> {
    const notifications: string[] = []
    const server = createRpcExecutionAuthorityExtension({
      identity,
      capability,
      roster,
      allowCapabilityActivate
    })
    const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>()
    let command: ((args: string, ctx: unknown) => Promise<void>) | undefined
    const api = {
      on(name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) {
        hooks.set(name, handler)
      },
      registerCommand(
        _name: string,
        def: { handler: (args: string, ctx: unknown) => Promise<void> }
      ) {
        command = def.handler
      }
    }
    await server.extension(api as never)
    const ctx = {
      cwd: identity.cwd,
      agent: { kind: 'main', depth: 0 },
      sessionManager: { getSessionId: () => 'omp-auth-cap' },
      isIdle: () => true,
      abort: () => undefined,
      ui: { notify: (msg: string) => notifications.push(msg) }
    }
    const control = (seq: number, action: RpcExecutionControl['action'], runId: string): string =>
      JSON.stringify(
        signExecutionMessage(
          {
            ...identity,
            ompSessionId: 'omp-auth-cap',
            runId,
            type: 'phi_rpc_execution_control',
            protocolVersion: 1,
            rosterHash: expectedRosterHash,
            sequence: seq,
            requestId: `req-${seq}`,
            action
          },
          capability
        )
      )
    await command!(control(1, 'activate', 'bridge-ready'), ctx)
    await command!(control(2, 'begin', 'run-1'), ctx)
    const toolCall = hooks.get('tool_call')!
    return {
      call: (toolCallId: string, input: unknown) =>
        toolCall(
          { type: 'tool_call', toolCallId, toolName: CAPABILITY_ACTIVATE_TOOL_NAME, input },
          ctx
        ),
      notifications
    }
  }

  // Disabled: blocked even with valid input.
  const disabled = await makeFixture(false)
  assert.deepEqual(await disabled.call('cap-disabled', { servers: ['pubmed'] }), {
    block: true,
    reason: 'Phi main execution authority unavailable'
  })

  // Enabled: activates with exact same rosterHash, validates input, signs origin, rejects replay and malformed input.
  const enabled = await makeFixture(true)
  const validInput = { tools: ['mcp__pubmed_search_articles'], servers: ['pubmed'] }
  const admitted = await enabled.call('cap-ok-1', validInput)
  assert.deepEqual(admitted, { input: validInput })

  const originMessage = parseExecutionMessage(enabled.notifications.at(-1), capability)
  assert.ok(originMessage)
  assert.equal(originMessage.type, 'phi_rpc_execution_origin')
  assert.equal(originMessage.rosterHash, expectedRosterHash)
  assert.equal(originMessage.toolCallId, 'cap-ok-1')
  assert.equal(originMessage.toolName, CAPABILITY_ACTIVATE_TOOL_NAME)

  // Replay of same toolCallId is blocked.
  assert.deepEqual(await enabled.call('cap-ok-1', validInput), {
    block: true,
    reason: 'Phi main execution authority unavailable'
  })

  // Invalid inputs are refused with invalid-input-schema.
  for (const [id, badInput] of [
    ['extra-key', { tools: ['mcp__pubmed_search_articles'], extra: true }],
    ['empty-item', { tools: [''] }],
    ['too-long-tool', { tools: ['a'.repeat(201)] }],
    ['too-long-server', { servers: ['s'.repeat(101)] }],
    ['too-many', { tools: Array.from({ length: 101 }, (_, i) => `t${i}`) }],
    ['nul-byte', { servers: ['pub\0med'] }],
    ['non-object', ['pubmed']]
  ] as const) {
    assert.deepEqual(
      await enabled.call(`cap-bad-${id}`, badInput),
      { block: true, reason: 'Phi main execution authority refused input (invalid-input-schema)' },
      id
    )
  }

  // P1-2: fail closed when allowCapabilityActivate collides with a host tool of the same name.
  assert.throws(
    () =>
      createRpcExecutionAuthorityExtension({
        identity,
        capability,
        roster: [
          ...roster,
          { name: CAPABILITY_ACTIVATE_TOOL_NAME, site: 'host', parameters: { type: 'object' } }
        ],
        allowCapabilityActivate: true
      }),
    /conflicts with execution roster tool/
  )
})

test('P1-1 & P2-2: rpc-capability-activation reports OMP-dropped unregistered tools as notFound and rpcPromptPolicy rejects non-plain prototypes', async () => {
  const projectRoot = realpathSync('.')
  const runtime = {
    projectRoot,
    activeTools: ['read'],
    hiddenTools: ['mcp__pubmed_live', 'mcp__pubmed_missing'],
    execution: {
      capability: 'c'.repeat(64),
      tools: [
        { name: 'read', site: 'native' },
        { name: 'mcp__pubmed_live', site: 'host', parameters: { type: 'object' } },
        { name: 'mcp__pubmed_missing', site: 'host', parameters: { type: 'object' } }
      ]
    }
  } as unknown as RpcRuntimeConfig
  // Simulate OMP 18.10 setActiveToolsByName silently dropping unregistered tools.
  const ompRegistry = new Set(['read', 'mcp__pubmed_live'])
  let active = ['read']
  let registeredTool:
    | {
        execute: (
          id: string,
          params: unknown,
          signal: AbortSignal | undefined,
          onUpdate: unknown,
          ctx: unknown
        ) => Promise<{ content: Array<{ text: string }> }>
      }
    | undefined
  const ext = createRpcCapabilityActivationExtension({
    runtime,
    signal: new AbortController().signal,
    isMainRunReady: () => true
  })
  await ext({
    pi: {
      AgentRegistry: {
        global: () => ({
          get: () => ({
            session: {
              getToolByName: (name: string) =>
                ompRegistry.has(name) ? { label: 'pubmed/live' } : undefined
            }
          })
        })
      }
    },
    getActiveTools: () => [...active],
    setActiveTools: async (names: string[]) => {
      active = names.filter((n) => ompRegistry.has(n))
    },
    registerTool: (def: typeof registeredTool) => {
      registeredTool = def
    }
  } as never)

  const res = await registeredTool!.execute(
    'call-partial',
    { tools: ['mcp__pubmed_live', 'mcp__pubmed_missing'] },
    undefined,
    undefined,
    { cwd: projectRoot, agent: { id: 'Main', kind: 'main' } }
  )
  const parsed = JSON.parse(res.content[0]!.text)
  assert.deepEqual(parsed.activated, ['mcp__pubmed_live'])
  assert.deepEqual(parsed.notFound, ['mcp__pubmed_missing'])

  // P2-2: non-plain object with inherited capabilities is rejected.
  const inheritedCapabilities = Object.create({
    wrappers: [{ id: 'local/modules/sneaky', summary: 'inherited' }]
  })
  assert.throws(
    () =>
      rpcPromptPolicy({
        schema: 1,
        nonce: '0123456789abcdef',
        phiSessionId: 'sess-proto',
        projectId: 'proj-proto',
        projectRoot: '/srv/project',
        contextRoot: '/srv/project',
        hostAlias: 'cluster',
        generation: 1,
        contextFiles: [],
        capabilities: inheritedCapabilities
      }),
    /Invalid trusted Phi prompt capabilities/
  )
})
