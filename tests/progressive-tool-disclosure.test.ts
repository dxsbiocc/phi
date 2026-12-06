import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import test from 'node:test'

import { buildBrowserTool } from '../src/main/agent/browser/browser-tool'
import { buildEnvBuildTool } from '../src/main/agent/content/env-build-tool'
import { buildEnvDiagnoseTool } from '../src/main/agent/content/env-diagnose-tool'
import { buildEnvRequestTool } from '../src/main/agent/content/env-request-tool'
import { buildEnvSetupWslTool } from '../src/main/agent/content/env-setup-wsl-tool'
import { buildSkillRunTool } from '../src/main/agent/content/skill-tools'
import { buildDecisionTool } from '../src/main/agent/decisions/tool'
import { buildPresentFilesTool } from '../src/main/agent/deliverables/present-tool'
import { buildRenderBlocksTool } from '../src/main/agent/deliverables/render-blocks-tool'
import { buildProjectDownloadTool } from '../src/main/agent/download/project-download-tool'
import {
  createCheckEnvironmentExtension,
  createExecutionHarnessExtension,
  planModeToolDecision,
  resolveMainPromptActiveTools,
  type PhiExtensionHost
} from '../src/main/agent/engine/phi-extension'
import { toOmpCustomTool } from '../src/main/agent/engine/tool-adapter'
import type { PhiTool, PhiToolContext } from '../src/main/agent/engine/types'
import { buildPhiMainSystemPrompt } from '../src/main/agent/main-system-prompt'
import { buildProjectLearnTool } from '../src/main/agent/memory/learn-tool'
import { buildNotebookCustomTools } from '../src/main/agent/notebook/notebook-tools'
import { buildCapabilityTools } from '../src/main/agent/packages/capability-tools'
import {
  cancelPlanReviewMode,
  enterPlanReviewMode,
  type PlanReviewSession
} from '../src/main/agent/plan/plan-review-mode'
import { buildAskUserQuestionCustomTools } from '../src/main/agent/user-interaction-tools'
import type { WrapperJobClient } from '../src/main/agent/wrappers/composition/job-types'
import { buildWrapperCompositionTools } from '../src/main/agent/wrappers/composition/tools'

const noRequest = async (): Promise<unknown> => ({})

const dummyContext: PhiToolContext = {
  cwd: '/tmp/phi-project',
  recentUserImages: () => [],
  currentUserTurn: () => ({ toolCallIds: new Set() }),
  containsUserQuestion: () => false
}

const dummyExtensionHost: PhiExtensionHost = {
  nextActionSuggestionsEnabled: async () => false,
  planModeActive: () => false,
  planExecuteModeActive: () => false,
  isReadOnlyPlanningTool: () => true,
  proposePlanSteps: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  requestToolApproval: async () => undefined,
  browserApprovalInput: (_id, input) => input,
  markBrowserTextDenied: () => undefined,
  fallbackReadiness: () => ({ allowed: false, failures: 0 }),
  environmentBinding: () => undefined,
  hostEnvironment: () => ({})
}

function buildDiscoverableTools(): PhiTool[] {
  return [
    buildEnvDiagnoseTool(noRequest, { runtimeSessionId: 'sess-1' }),
    buildEnvBuildTool(noRequest, { runtimeSessionId: 'sess-1' }),
    buildEnvSetupWslTool(noRequest, { runtimeSessionId: 'sess-1' }),
    ...buildCapabilityTools(noRequest, { runtimeSessionId: 'sess-1' }).filter(
      (tool) => tool.name === 'find_skills'
    ),
    buildProjectLearnTool(async () => ({ stored: 1 }))
  ]
}

function wireSchemaBytes(tool: PhiTool): number {
  const payload = {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters
  }
  return Buffer.byteLength(JSON.stringify(payload), 'utf8')
}

function catalogEntryBytes(tool: PhiTool): number {
  // Mirrors OMP's xdev catalog presentation (`- xd://<name> — <first 200 bytes of summary>`).
  const firstLine =
    tool.description
      .split('\n')
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ''
  const capped =
    Buffer.byteLength(firstLine, 'utf8') <= 200
      ? firstLine
      : `${Buffer.from(firstLine, 'utf8').subarray(0, 197).toString('utf8').trimEnd()}…`
  return Buffer.byteLength(`- xd://${tool.name} — ${capped}\n`, 'utf8')
}

test('secondary remediation, external skill fallback, and learn tools declare loadMode discoverable through toOmpCustomTool', () => {
  const tools = buildDiscoverableTools()
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['env_diagnose', 'env_build', 'env_setup_wsl', 'find_skills', 'learn']
  )

  for (const tool of tools) {
    assert.equal(tool.site, 'host', `${tool.name} must remain host-executed`)
    assert.equal(tool.approval, 'read', `${tool.name} must preserve its approval mode`)
    assert.equal(tool.loadMode, 'discoverable', `${tool.name} PhiTool must be discoverable`)
    const adapted = toOmpCustomTool(tool)
    assert.equal(
      adapted.loadMode,
      'discoverable',
      `${tool.name} adapted CustomTool must be discoverable`
    )
    assert.equal(adapted.name, tool.name)
    assert.equal(adapted.description, tool.description)
    assert.deepEqual(adapted.parameters, tool.parameters)
  }
})

test('demoting the 5 secondary tools removes > 2,000 bytes of per-turn top-level tool schemas', () => {
  const tools = buildDiscoverableTools()
  const totalBytes = tools.reduce((sum, tool) => sum + wireSchemaBytes(tool), 0)
  const nonWindowsBytes = tools
    .filter((tool) => tool.name !== 'env_setup_wsl')
    .reduce((sum, tool) => sum + wireSchemaBytes(tool), 0)
  const totalCatalogBytes = tools.reduce((sum, tool) => sum + catalogEntryBytes(tool), 0)

  assert.ok(
    totalBytes > 2000,
    `expected > 2,000 top-level schema bytes removed across 5 tools, got ${totalBytes}`
  )
  assert.ok(
    nonWindowsBytes > 1800,
    `expected > 1,800 top-level schema bytes removed across 4 non-Windows tools, got ${nonWindowsBytes}`
  )
  assert.ok(
    totalBytes - totalCatalogBytes > 1500,
    `expected substantial net savings over compact xd:// catalog lines, got ${totalBytes - totalCatalogBytes}`
  )
})

test('core research, capability, execution, delivery, interaction, and browser tools remain strictly essential', () => {
  const coreCustomTools: PhiTool[] = [
    buildEnvRequestTool(noRequest, { requireEnvironment: false } as never),
    buildSkillRunTool(noRequest),
    ...buildCapabilityTools(noRequest, { runtimeSessionId: 'sess-1' }).filter(
      (tool) => tool.name !== 'find_skills'
    ),
    ...buildNotebookCustomTools(noRequest),
    ...buildWrapperCompositionTools({} as WrapperJobClient),
    buildDecisionTool(async () => ({
      choice: 'a',
      source: 'model',
      model: { providerId: 'test', modelId: 'test-model' }
    })),
    ...buildAskUserQuestionCustomTools('sess-1', async () => ({ answers: {} })),
    buildPresentFilesTool('sess-1', async () => ({ files: [] })),
    buildRenderBlocksTool(),
    buildProjectDownloadTool('/tmp/phi-project', '/tmp/phi-agent'),
    buildBrowserTool('sess-1', async () => ({ ok: true }) as never)
  ]

  const expectedCoreNames = [
    'env_request',
    'skill_run',
    'capability_search',
    'capability_install',
    'notebook_list',
    'notebook_create',
    'notebook_read',
    'notebook_insert_cell',
    'notebook_update_cell',
    'notebook_delete_cell',
    'notebook_run_cell',
    'notebook_save',
    'wrapper_search',
    'wrapper_inspect',
    'wrapper_run',
    'wrapper_status',
    'wrapper_wait',
    'wrapper_cancel',
    'phi_decide',
    'ask_user_question',
    'present_files',
    'render_blocks',
    'download_file',
    'browser'
  ]
  const actualNames = new Set(coreCustomTools.map((tool) => tool.name))
  for (const name of expectedCoreNames) {
    assert.ok(actualNames.has(name), `missing expected core tool ${name}`)
  }

  for (const tool of coreCustomTools) {
    assert.equal(tool.loadMode, 'essential', `${tool.name} PhiTool must remain essential`)
    assert.equal(
      toOmpCustomTool(tool).loadMode,
      'essential',
      `${tool.name} adapted CustomTool must remain essential`
    )
  }

  // Extension-registered check_environment must also stay strictly essential.
  const registered: Array<{ name: string; loadMode?: string }> = []
  createCheckEnvironmentExtension(dummyExtensionHost, { cwd: '/tmp/phi-project' })({
    registerTool: (definition: { name: string; loadMode?: string }) => {
      registered.push(definition)
    }
  } as never)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'check_environment')
  assert.equal(registered[0].loadMode, 'essential')
})

test('demoted tools preserve parameter schemas, approval modes, and execution behavior identically', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const diagnoseReport = {
    platform: { os: 'darwin', arch: 'arm64', isWindows: false },
    hostDependencies: [],
    managedEnvironments: [],
    remoteHosts: [],
    recommendations: []
  }

  const diagnose = buildEnvDiagnoseTool(
    async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> })
      return diagnoseReport
    },
    { runtimeSessionId: 'sess-exec' }
  )
  assert.equal(diagnose.parameters.additionalProperties, false)
  assert.deepEqual(Object.keys(diagnose.parameters.properties as Record<string, unknown>), [
    'topic',
    'ref',
    'profile'
  ])
  const diagBad = await diagnose.execute('d-bad', { topic: 'bogus' }, undefined, dummyContext)
  assert.equal(diagBad.isError, true)
  const diagOk = await diagnose.execute(
    'd-ok',
    { topic: 'managed', ref: 'phi:python@1' },
    undefined,
    dummyContext
  )
  assert.equal(diagOk.isError, undefined)
  assert.equal(calls.at(-1)?.method, 'environments.diagnose')

  const buildTool = buildEnvBuildTool(
    async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> })
      return {
        status: 'ready',
        ref: (params as { ref: string }).ref,
        envId: 'phi-python-1',
        runtime: 'native',
        message: 'ready'
      }
    },
    { runtimeSessionId: 'sess-exec' }
  )
  assert.equal(buildTool.parameters.additionalProperties, false)
  assert.deepEqual(buildTool.parameters.required, ['ref'])
  assert.deepEqual(Object.keys(buildTool.parameters.properties as Record<string, unknown>), [
    'ref',
    'pluginId',
    'reason'
  ])
  const buildBad = await buildTool.execute('b-bad', {}, undefined, dummyContext)
  assert.equal(buildBad.isError, true)
  const buildOk = await buildTool.execute(
    'b-ok',
    { ref: 'phi:python@1', reason: 'qc' },
    undefined,
    dummyContext
  )
  assert.equal(buildOk.isError, undefined)
  assert.equal(calls.at(-1)?.method, 'environments.build')

  const wslTool = buildEnvSetupWslTool(
    async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> })
      return { status: 'completed', action: 'install_wsl', message: 'ok' }
    },
    { runtimeSessionId: 'sess-exec' }
  )
  assert.equal(wslTool.parameters.additionalProperties, false)
  assert.deepEqual(wslTool.parameters.required, ['action'])
  assert.deepEqual(Object.keys(wslTool.parameters.properties as Record<string, unknown>), [
    'action',
    'distro',
    'reason'
  ])
  const wslBad = await wslTool.execute('w-bad', { action: 'invalid' }, undefined, dummyContext)
  assert.equal(wslBad.isError, true)
  const wslOk = await wslTool.execute('w-ok', { action: 'install_wsl' }, undefined, dummyContext)
  assert.equal(wslOk.isError, undefined)
  assert.equal(calls.at(-1)?.method, 'environments.setupWsl')

  const [capSearch, capInstall, findSkills] = buildCapabilityTools(
    async (method, params) => {
      calls.push({ method, params: params as Record<string, unknown> })
      return { ok: true, candidates: [] }
    },
    { runtimeSessionId: 'sess-exec' }
  )
  assert.deepEqual(capSearch.parameters.required, ['query'])
  assert.deepEqual(capInstall.parameters.required, ['candidateId', 'reason'])
  assert.deepEqual(findSkills.parameters.required, ['query'])
  const searchRes = await capSearch.execute(
    'c-1',
    { query: 'scanpy', type: 'connector' },
    undefined,
    dummyContext
  )
  assert.equal(searchRes.isError, undefined)
  assert.equal(calls.at(-1)?.method, 'capabilities.search')
  assert.equal(calls.at(-1)?.params.type, 'mcp')

  const installRes = await capInstall.execute(
    'c-2',
    { candidateId: 'cand-1', reason: 'single-cell qc' },
    undefined,
    dummyContext
  )
  assert.equal(installRes.isError, undefined)
  assert.equal(calls.at(-1)?.method, 'capabilities.install')

  const extRes = await findSkills.execute('c-3', { query: 'rna-seq' }, undefined, dummyContext)
  assert.equal(extRes.isError, undefined)
  assert.equal(calls.at(-1)?.method, 'capabilities.findSkills')

  const learned: Array<{ content: string; context?: string }> = []
  const learnTool = buildProjectLearnTool(async (input) => {
    learned.push(input)
    return { stored: 1 }
  })
  assert.equal(learnTool.parameters.additionalProperties, false)
  assert.deepEqual(learnTool.parameters.required, ['memory'])
  assert.deepEqual(Object.keys(learnTool.parameters.properties as Record<string, unknown>), [
    'memory',
    'context',
    'category',
    'kind',
    'status',
    'evidencePaths'
  ])
  const learnEmpty = await learnTool.execute('l-bad', { memory: '  ' }, undefined, dummyContext)
  assert.equal(learnEmpty.isError, true)
  const learnOk = await learnTool.execute(
    'l-ok',
    { memory: 'Always keep raw counts immutable.', context: 'qc run' },
    undefined,
    dummyContext
  )
  assert.equal(learnOk.isError, undefined)
  assert.deepEqual(learned, [{ content: 'Always keep raw counts immutable.', context: 'qc run' }])
})

test('main prompt xd:// guidance covers discoverable tools and active-tool tracking preserves enabled xd:// mounts', () => {
  const prompt = buildPhiMainSystemPrompt([]).join('\n\n')
  assert.match(
    prompt,
    /Discoverable and connector tools mounted as devices are documented by `read xd:\/\/<name>` and executed by `write xd:\/\/<name>` with JSON arguments in `content`/
  )

  const enabled = resolveMainPromptActiveTools({
    session: {
      getEnabledToolNames: () => [
        'read',
        'write',
        'bash',
        'env_diagnose',
        'env_build',
        'capability_search',
        'capability_install',
        'find_skills',
        'learn'
      ],
      getActiveToolNames: () => ['read', 'write', 'bash']
    },
    customTools: []
  })
  for (const name of [
    'env_diagnose',
    'env_build',
    'capability_search',
    'capability_install',
    'find_skills',
    'learn'
  ]) {
    assert.equal(enabled.has(name), true, `enabled tool set must retain xd:// mounted ${name}`)
  }
})

function fakeXdevPlanSession(): PlanReviewSession & {
  topLevelTools: string[]
  xdevTools: string[]
  appliedToolSets: string[][]
  handler: ((title: string) => Promise<unknown>) | null
} {
  let state: ReturnType<PlanReviewSession['getPlanModeState']>
  const discoverable = new Set([
    'mcp__pubmed_search',
    'lib_list',
    'palette_suggest',
    'env_diagnose',
    'env_build',
    'capability_search',
    'capability_install',
    'find_skills',
    'learn'
  ])
  return {
    topLevelTools: ['read', 'glob', 'grep', 'bash', 'write', 'edit', 'todo'],
    xdevTools: [...discoverable],
    appliedToolSets: [],
    handler: null,
    getPlanModeState: () => state,
    setPlanModeState(next) {
      state = next
    },
    getActiveToolNames() {
      return [...this.topLevelTools]
    },
    getEnabledToolNames() {
      return [...this.topLevelTools, ...this.xdevTools]
    },
    hasBuiltInTool(name) {
      return name === 'write'
    },
    async setActiveToolsByName(names) {
      this.appliedToolSets.push([...names])
      this.topLevelTools = names.filter((name) => !discoverable.has(name))
      this.xdevTools = names.filter((name) => discoverable.has(name))
    },
    setPlanProposalHandler(handler) {
      this.handler = handler
    },
    setPlanReferencePath() {
      // No-op for tool restoration tests.
    }
  }
}

test('plan review mode snapshots getEnabledToolNames and restores xd:// discoverable tools on exit', async () => {
  const session = fakeXdevPlanSession()
  const originalEnabled = session.getEnabledToolNames!()
  const readOnlyCustom = new Set(['env_diagnose', 'lib_list', 'palette_suggest'])
  const proposal = {
    title: 'xdev-plan',
    content: '# Plan',
    planFilePath: 'local://xdev-plan.md'
  }

  const entered = await enterPlanReviewMode(
    session,
    async () => proposal,
    async () => ({ decision: 'approve' }),
    { isReadOnlyTool: (name) => readOnlyCustom.has(name) }
  )
  assert.equal(entered, true)

  // During Plan Mode: read-only xd:// tools stay mounted while mutating ones are temporarily removed.
  const duringPlan = new Set(session.getEnabledToolNames!())
  for (const retained of [
    'read',
    'write',
    'capability_search',
    'find_skills',
    'env_diagnose',
    'lib_list',
    'palette_suggest',
    'check_environment'
  ]) {
    assert.equal(duringPlan.has(retained), true, `plan mode should retain ${retained}`)
  }
  for (const dropped of [
    'bash',
    'env_build',
    'capability_install',
    'learn',
    'mcp__pubmed_search'
  ]) {
    assert.equal(duringPlan.has(dropped), false, `plan mode should exclude ${dropped}`)
  }

  assert.ok(session.handler)
  await session.handler('xdev-plan')
  assert.deepEqual(session.getEnabledToolNames!(), originalEnabled)

  // Cancelling an active plan review also restores every xd:// discoverable tool.
  await enterPlanReviewMode(
    session,
    async () => proposal,
    async () => ({ decision: 'revise' }),
    { isReadOnlyTool: (name) => readOnlyCustom.has(name) }
  )
  assert.equal(await cancelPlanReviewMode(session), true)
  assert.deepEqual(session.getEnabledToolNames!(), originalEnabled)
})

test('planModeToolDecision admits canonical read-only xd:// dispatches and blocks mutating or malformed ones', () => {
  const readOnlyCustom = new Set(['env_diagnose', 'lib_list', 'lib_find', 'palette_suggest'])
  const isReadOnlyCustom = (name: string): boolean => readOnlyCustom.has(name)

  // Read-only xd:// dispatches work in both markdown and structured plan mode.
  for (const structured of [false, true]) {
    for (const [device, content] of [
      ['capability_search', '{"query":"scanpy"}'],
      ['find_skills', '{"query":"rna-seq"}'],
      ['env_diagnose', '{"topic":"managed"}'],
      ['lib_list', '{}'],
      ['lib_find', '{"query":"qc"}'],
      ['palette_suggest', '{"n":6}']
    ] as const) {
      assert.equal(
        planModeToolDecision(
          true,
          'write',
          { path: `xd://${device}`, content },
          structured,
          isReadOnlyCustom
        ).allowed,
        true,
        `structured=${String(structured)} should allow xd://${device}`
      )
    }
  }

  // xd://propose keeps working in markdown plan mode and remains blocked in structured mode.
  assert.equal(
    planModeToolDecision(true, 'write', { path: 'xd://propose', content: 'my-plan' }, false)
      .allowed,
    true
  )
  assert.equal(planModeToolDecision(true, 'write', { path: '[xd://propose]' }, false).allowed, true)
  assert.equal(
    planModeToolDecision(true, 'write', { path: 'xd://propose', content: 'my-plan' }, true).allowed,
    false
  )

  // Mutating xd:// devices and non-canonical/malformed xd:// spellings stay blocked in both modes.
  for (const structured of [false, true]) {
    for (const input of [
      { path: 'xd://capability_install', content: '{"candidateId":"c1","reason":"qc"}' },
      { path: 'xd://env_build', content: '{"ref":"phi:python@1"}' },
      { path: 'xd://env_setup_wsl', content: '{"action":"install_wsl"}' },
      { path: 'xd://lib_save', content: '{"name":"qc"}' },
      { path: 'xd://mcp__composio_multi_execute_tool', content: '{"tools":[]}' },
      { path: 'xd://bash', content: '{"command":"ls"}' },
      { path: 'XD://capability_search', content: '{"query":"scanpy"}' },
      { path: ' xd://capability_search', content: '{"query":"scanpy"}' },
      { path: '[xd://capability_search]', content: '{"query":"scanpy"}' },
      { path: 'xd://capability_search/sub', content: '{"query":"scanpy"}' },
      { path: 'xd://capability_search', content: '{}', extra: true },
      { path: 'xd://capability_search', content: 123 }
    ]) {
      assert.equal(
        planModeToolDecision(true, 'write', input, structured, isReadOnlyCustom).allowed,
        false,
        `structured=${String(structured)} should block ${JSON.stringify(input)}`
      )
    }
  }
})

let electronMockInstalled = false
function ensureElectronMock(): void {
  if (electronMockInstalled) return
  electronMockInstalled = true
  const electronMockUrl = 'phi-test:progressive-electron'
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') return { url: electronMockUrl, shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url !== electronMockUrl) return nextLoad(url, context)
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const BrowserWindow = {
            getFocusedWindow: () => null,
            getAllWindows: () => []
          };
        `
      }
    }
  })
}

class FakeApprovalWebContents extends EventEmitter {
  sent: Array<{ channel: string; payload: unknown }> = []
  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }
  isDestroyed(): boolean {
    return false
  }
}

class FakeApprovalWindow extends EventEmitter {
  webContents = new FakeApprovalWebContents()
  isDestroyed(): boolean {
    return false
  }
}

test('createApprovalExtension skips outer write prompts for canonical xd:// tool transport while gating risky nested calls, direct devices, and filesystem writes', async () => {
  ensureElectronMock()
  const { createApprovalExtension, resolveToolApproval } =
    await import('../src/main/agent/tool-approval')

  const window = new FakeApprovalWindow()
  type ToolCallHandler = (
    event: {
      toolName: string
      toolCallId?: string
      input: Record<string, unknown>
      outsideProject?: string
    },
    ctx: { signal?: AbortSignal }
  ) => Promise<unknown>
  let handler: ToolCallHandler | undefined

  const extension = createApprovalExtension({
    shouldGate: () => true,
    getWindow: () => window as never,
    classifyTool: (toolName) => {
      if (toolName === 'skill_run') return 'exec'
      if (toolName === 'plot_save') return 'write'
      if (toolName === 'plot_read') return 'read'
      return undefined
    }
  })
  if (typeof extension !== 'function') {
    await extension.factory({
      on(eventName: string, candidate: ToolCallHandler): void {
        if (eventName === 'tool_call') handler = candidate
      }
    } as never)
  }
  assert.ok(handler)

  // 1. Read-tier xd:// dispatches (both outer write transport and nested inner call) never prompt.
  for (const [name, content, innerInput] of [
    ['env_diagnose', '{"topic":"managed"}', { topic: 'managed' }],
    ['capability_search', '{"query":"scanpy"}', { query: 'scanpy' }],
    ['find_skills', '{"query":"rna"}', { query: 'rna' }],
    ['learn', '{"memory":"keep raw counts"}', { memory: 'keep raw counts' }],
    ['env_build', '{"ref":"phi:python@1"}', { ref: 'phi:python@1' }],
    [
      'capability_install',
      '{"candidateId":"c1","reason":"qc"}',
      { candidateId: 'c1', reason: 'qc' }
    ],
    ['lib_list', '{}', {}],
    ['palette_suggest', '{"n":5}', { n: 5 }],
    ['plot_read', '{"src":"a.tsv"}', { src: 'a.tsv' }]
  ] as const) {
    assert.equal(
      await handler(
        { toolName: 'write', toolCallId: `xd-${name}`, input: { path: `xd://${name}`, content } },
        {}
      ),
      undefined,
      `outer write xd://${name} should not prompt`
    )
    assert.equal(
      await handler({ toolName: name, toolCallId: `xd-${name}`, input: innerInput }, {}),
      undefined,
      `nested ${name} should not prompt`
    )
  }
  assert.equal(window.webContents.sent.length, 0)

  // 2. Risky / write / exec xd:// tools skip the outer write transport and prompt ONCE on the
  //    nested ExtensionToolWrapper tool_call with the real inner tool name and summary.
  for (const [name, content, innerInput, expectedSummary] of [
    [
      'mcp__composio_multi_execute_tool',
      '{"tools":["GMAIL_SEND"]}',
      { tools: ['GMAIL_SEND'] },
      '{"tools":["GMAIL_SEND"]}'
    ],
    ['bash', '{"command":"rm -rf tmp"}', { command: 'rm -rf tmp' }, 'rm -rf tmp'],
    ['plot_save', '{"dest":"out.png"}', { dest: 'out.png' }, '{"dest":"out.png"}'],
    [
      'skill_run',
      '{"skill":"qc","script":"run.py","args":["--strict"]}',
      { skill: 'qc', script: 'run.py', args: ['--strict'] },
      'qc/run.py --strict'
    ]
  ] as const) {
    const beforeCount = window.webContents.sent.length
    assert.equal(
      await handler(
        { toolName: 'write', toolCallId: `xd-${name}`, input: { path: `xd://${name}`, content } },
        {}
      ),
      undefined,
      `outer write xd://${name} should defer to nested tool_call without double-prompting`
    )
    assert.equal(window.webContents.sent.length, beforeCount)

    const nestedPending = handler(
      { toolName: name, toolCallId: `xd-${name}`, input: innerInput },
      {}
    )
    assert.equal(window.webContents.sent.length, beforeCount + 1)
    const request = window.webContents.sent.at(-1)?.payload as {
      requestId: string
      toolName: string
      summary: string
      approvalDigest?: string
    }
    assert.equal(request.toolName, name)
    assert.equal(request.summary, expectedSummary)
    if (name === 'bash') assert.ok(request.approvalDigest)
    assert.equal(resolveToolApproval(request.requestId, true, window.webContents), true)
    assert.equal(await nestedPending, undefined)
  }

  // 3. Direct OMP xd:// devices without ExtensionToolWrapper, malformed xd:// spellings, and
  //    real filesystem writes stay strictly gated on outer write.
  for (const [label, input] of [
    ['xd://resolve', { path: 'xd://resolve', content: 'apply staged edit' }],
    ['xd://report_issue', { path: 'xd://report_issue', content: 'bash: bug' }],
    ['uppercase XD://', { path: 'XD://env_diagnose', content: '{}' }],
    ['bracketed [xd://...]', { path: '[xd://env_diagnose]', content: '{}' }],
    ['extra key', { path: 'xd://env_diagnose', content: '{}', extra: true }],
    ['filesystem write', { path: 'src/analysis.py', content: 'print(1)\n' }]
  ] as const) {
    const beforeCount = window.webContents.sent.length
    const pending = handler({ toolName: 'write', input: { ...input } }, {})
    assert.equal(window.webContents.sent.length, beforeCount + 1, `${label} must require approval`)
    const request = window.webContents.sent.at(-1)?.payload as {
      requestId: string
      toolName: string
      approvalDigest?: string
    }
    assert.equal(request.toolName, 'write')
    if (label === 'filesystem write') assert.ok(request.approvalDigest)
    assert.equal(resolveToolApproval(request.requestId, false, window.webContents), true)
    assert.deepEqual(await pending, {
      block: true,
      reason:
        '用户拒绝了该操作。不要重试，也不要改用其他工具或方式完成同一操作；请停下来询问用户希望如何继续。'
    })
  }
})

test('ExecutionHarness onToolStart unwraps xd:// capability discovery and user-wait tools', async () => {
  type AnyHandler = (
    event: Record<string, unknown>,
    ctx: Record<string, unknown>
  ) => Promise<unknown> | unknown

  const mountHarness = async (): Promise<{
    emit(name: string, event: Record<string, unknown>): Promise<unknown>
  }> => {
    const handlers = new Map<string, AnyHandler>()
    await createExecutionHarnessExtension({ now: () => 1_000 })({
      on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
      getActiveTools: () => ['bash', 'eval', 'write', 'read', 'env_request']
    } as never)
    const ctx = { agent: { kind: 'main' as const } }
    return {
      emit: (name, event) => Promise.resolve(handlers.get(name)?.({ type: name, ...event }, ctx))
    }
  }

  // 1. write xd://capability_search and xd://find_skills set discoveredCapabilitiesOrEnv so
  //    subsequent ad-hoc bash is not nudged.
  for (const [device, content] of [
    ['capability_search', '{"query":"scanpy"}'],
    ['find_skills', '{"query":"single-cell"}']
  ] as const) {
    const discoveryHarness = await mountHarness()
    await discoveryHarness.emit('before_agent_start', { prompt: 'Run QC', systemPrompt: [] })
    await discoveryHarness.emit('tool_execution_start', {
      toolCallId: `xd-${device}`,
      toolName: 'write',
      args: { path: `xd://${device}`, content }
    })
    await discoveryHarness.emit('tool_execution_start', {
      toolCallId: `bash-${device}`,
      toolName: 'bash',
      args: { command: 'python3 qc.py' }
    })
    const afterDiscovery = (await discoveryHarness.emit('tool_result', {
      toolCallId: `bash-${device}`,
      toolName: 'bash',
      input: { command: 'python3 qc.py' },
      content: [{ type: 'text', text: 'ok' }],
      isError: false
    })) as { additionalContext?: string } | undefined
    assert.equal(afterDiscovery, undefined, `xd://${device} must mark discoveredCapabilitiesOrEnv`)
  }

  // Contrast: malformed XD:// does NOT set discoveredCapabilitiesOrEnv, so the capability nudge fires.
  const baselineHarness = await mountHarness()
  await baselineHarness.emit('before_agent_start', { prompt: 'Run QC', systemPrompt: [] })
  await baselineHarness.emit('tool_execution_start', {
    toolCallId: 'xd-bad-1',
    toolName: 'write',
    args: { path: 'XD://capability_search', content: '{"query":"scanpy"}' }
  })
  await baselineHarness.emit('tool_execution_start', {
    toolCallId: 'bash-2',
    toolName: 'bash',
    args: { command: 'python3 qc.py' }
  })
  const withoutDiscovery = (await baselineHarness.emit('tool_result', {
    toolCallId: 'bash-2',
    toolName: 'bash',
    input: { command: 'python3 qc.py' },
    content: [{ type: 'text', text: 'ok' }],
    isError: false
  })) as { additionalContext?: string } | undefined
  assert.match(withoutDiscovery?.additionalContext ?? '', /Capability & environment check/)

  // 2. write xd://env_build, xd://env_setup_wsl, and xd://capability_install mark awaitingUserOrBackground,
  //    preventing premature-stop continuation when pausing for user confirmation.
  const narrationMsg = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '我先构建所需环境，再继续分析数据。' }]
  }
  for (const [device, content] of [
    ['env_build', '{"ref":"phi:python@1"}'],
    ['env_setup_wsl', '{"action":"install_wsl"}'],
    ['capability_install', '{"candidateId":"c1","reason":"qc"}']
  ] as const) {
    const waitHarness = await mountHarness()
    await waitHarness.emit('before_agent_start', { prompt: 'Prepare env', systemPrompt: [] })
    await waitHarness.emit('tool_execution_start', {
      toolCallId: `xd-${device}`,
      toolName: 'write',
      args: { path: `xd://${device}`, content }
    })
    const stopWhileWaiting = await waitHarness.emit('session_stop', {
      messages: [narrationMsg],
      turn_id: 1,
      last_assistant_message: narrationMsg,
      session_id: 's1',
      stop_hook_active: false,
      signal: new AbortController().signal
    })
    assert.equal(stopWhileWaiting, undefined, `xd://${device} must mark awaitingUserOrBackground`)

    // A normal filesystem write clears awaitingUserOrBackground again.
    await waitHarness.emit('tool_execution_start', {
      toolCallId: `fs-write-${device}`,
      toolName: 'write',
      args: { path: 'notes.md', content: 'draft' }
    })
    const stopAfterPlainWrite = (await waitHarness.emit('session_stop', {
      messages: [narrationMsg],
      turn_id: 2,
      last_assistant_message: narrationMsg,
      session_id: 's1',
      stop_hook_active: false,
      signal: new AbortController().signal
    })) as { continue?: boolean } | undefined
    assert.equal(stopAfterPlainWrite?.continue, true)
  }
})
