import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  createExecutionHarnessExtension,
  createSpecialistExecutionGuardExtension,
  createSpecialistExtensions,
  type PhiExtensionConfig,
  type PhiExtensionHost
} from '../src/main/agent/engine/phi-extension'

type AnyHandler = (
  event: Record<string, unknown>,
  ctx: Record<string, unknown>
) => Promise<unknown> | unknown

function specialistConfig(overrides: Partial<PhiExtensionConfig> = {}): PhiExtensionConfig {
  return {
    cwd: process.cwd(),
    agentDir: process.cwd(),
    projectBound: false,
    enableToolApproval: false,
    sessionId: 'specialist-guard-session',
    agentRunId: 'run-specialist-1',
    useBrowserTextVault: false,
    phiAgents: [],
    ...overrides
  }
}

function specialistHost(overrides: Partial<PhiExtensionHost> = {}): PhiExtensionHost {
  return {
    nextActionSuggestionsEnabled: async () => false,
    planModeActive: () => false,
    planExecuteModeActive: () => false,
    isReadOnlyPlanningTool: () => true,
    proposePlanSteps: async () => ({ content: [{ type: 'text', text: 'approved' }] }),
    requestToolApproval: async () => undefined,
    browserApprovalInput: (_id, input) => input,
    markBrowserTextDenied: () => undefined,
    fallbackReadiness: () => ({ allowed: false, failures: 0 }),
    environmentBinding: () => undefined,
    hostEnvironment: () => ({}),
    ...overrides
  }
}

async function mountFactories(
  factories: ReturnType<typeof createSpecialistExtensions>,
  options: { activeTools?: string[]; ctx?: Record<string, unknown> } = {}
): Promise<{
  handlers: Map<string, AnyHandler[]>
  emit(
    name: string,
    event: Record<string, unknown>,
    ctx?: Record<string, unknown>
  ): Promise<unknown[]>
  emitToolCall(
    event: Record<string, unknown>,
    ctx?: Record<string, unknown>
  ): Promise<{ block?: boolean; reason?: string; input?: Record<string, unknown> } | undefined>
}> {
  const handlers = new Map<string, AnyHandler[]>()
  const piMock = {
    on(name: string, handler: AnyHandler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
    },
    registerTool: () => undefined,
    getActiveTools: () => options.activeTools ?? ['bash', 'read', 'write', 'edit', 'env_request']
  }
  for (const factory of factories) {
    await factory(piMock as never)
  }
  const defaultCtx = options.ctx ?? { agent: { kind: 'main' as const } }
  return {
    handlers,
    async emit(name, event, ctx = defaultCtx) {
      const results: unknown[] = []
      for (const handler of handlers.get(name) ?? []) {
        const res = await handler({ type: name, ...event }, ctx)
        if (res !== undefined) results.push(res)
      }
      return results
    },
    async emitToolCall(event, ctx = defaultCtx) {
      let rewrittenInput: Record<string, unknown> | undefined
      for (const handler of handlers.get('tool_call') ?? []) {
        const res = (await handler({ type: 'tool_call', ...event }, ctx)) as
          { block?: boolean; reason?: string; input?: Record<string, unknown> } | undefined
        if (!res) continue
        if (res.block) return res
        if (res.input) rewrittenInput = res.input
      }
      return rewrittenInput ? { input: rewrittenInput } : undefined
    }
  }
}

test('specialist execution guard preflight blocks ssh:// paths, xd:// edits, empty bash/eval, and no-op edits', async () => {
  const standalone = await mountFactories([createSpecialistExecutionGuardExtension()])
  await standalone.emit('before_agent_start', { prompt: 'Run specialist task', systemPrompt: [] })

  const sshBlock = await standalone.emitToolCall({
    toolCallId: 'sp-ssh-1',
    toolName: 'read',
    input: { path: 'ssh://cluster/remote/counts.tsv' }
  })
  assert.equal(sshBlock?.block, true)
  assert.match(sshBlock?.reason ?? '', /ssh:\/\/.*display-only metadata/i)

  const xdevEditBlock = await standalone.emitToolCall({
    toolCallId: 'sp-xd-1',
    toolName: 'edit',
    input: { path: 'xd://connector_tool', old_string: 'a', new_string: 'b' }
  })
  assert.equal(xdevEditBlock?.block, true)
  assert.match(xdevEditBlock?.reason ?? '', /cannot invoke `xd:\/\/`/i)

  const emptyBashBlock = await standalone.emitToolCall({
    toolCallId: 'sp-bash-empty',
    toolName: 'bash',
    input: { command: '   ' }
  })
  assert.equal(emptyBashBlock?.block, true)
  assert.match(emptyBashBlock?.reason ?? '', /command.*missing or empty/i)

  const emptyEvalBlock = await standalone.emitToolCall({
    toolCallId: 'sp-eval-empty',
    toolName: 'eval',
    input: { code: '' }
  })
  assert.equal(emptyEvalBlock?.block, true)
  assert.match(emptyEvalBlock?.reason ?? '', /`eval`.*missing or empty/i)

  const noopEditBlock = await standalone.emitToolCall({
    toolCallId: 'sp-edit-noop',
    toolName: 'edit',
    input: { path: 'plot.R', old_string: 'x <- 1', new_string: 'x <- 1' }
  })
  assert.equal(noopEditBlock?.block, true)
  assert.match(noopEditBlock?.reason ?? '', /no-op edit/i)

  // Valid calls pass through
  assert.equal(
    await standalone.emitToolCall({
      toolCallId: 'sp-bash-ok',
      toolName: 'bash',
      input: { command: 'Rscript plot.R' }
    }),
    undefined
  )
  assert.equal(
    await standalone.emitToolCall({
      toolCallId: 'sp-edit-ok',
      toolName: 'edit',
      input: { path: 'plot.R', old_string: 'x <- 1', new_string: 'x <- 2' }
    }),
    undefined
  )

  // Mounted in full createSpecialistExtensions pipeline: preflight blocks before approval prompts
  let approvalCalls = 0
  const mounted = await mountFactories(
    createSpecialistExtensions(
      specialistConfig({ enableToolApproval: true }),
      specialistHost({
        requestToolApproval: async () => {
          approvalCalls += 1
          return undefined
        }
      })
    )
  )
  const mountedEmptyBash = await mounted.emitToolCall({
    toolCallId: 'sp-mounted-empty',
    toolName: 'bash',
    input: { command: '' }
  })
  assert.equal(mountedEmptyBash?.block, true)
  assert.match(mountedEmptyBash?.reason ?? '', /missing or empty/i)
  assert.equal(approvalCalls, 0, 'preflight block must run before requesting user approval')
})

test('specialist loop guard warns on 2nd identical failure, blocks 3rd repeat, and correlates env-rewritten bash calls', async () => {
  const binding = {
    ref: 'phi:r@1',
    variables: { PATH: '/opt/phi-r/bin:/usr/bin' }
  }
  const mounted = await mountFactories(
    createSpecialistExtensions(
      specialistConfig({ environmentBinding: binding }),
      specialistHost({ environmentBinding: () => binding })
    ),
    { activeTools: ['bash', 'read', 'write', 'edit', 'env_request'] }
  )
  await mounted.emit('before_agent_start', { prompt: 'Run DESeq2 script', systemPrompt: [] })

  // Attempt #1: allowed (and rewritten by environment binding), fails
  const pre1 = await mounted.emitToolCall({
    toolCallId: 'sp-loop-1',
    toolName: 'bash',
    input: { command: 'Rscript deseq.R' }
  })
  assert.equal(pre1?.block, undefined)
  assert.ok(pre1?.input && pre1.input.command !== 'Rscript deseq.R', 'env binding rewrote bash')
  const res1 = (await mounted.emit('tool_result', {
    toolCallId: 'sp-loop-1',
    toolName: 'bash',
    input: pre1!.input!,
    content: [{ type: 'text', text: 'Error: object counts_df not found' }],
    isError: true
  })) as Array<{ additionalContext?: string }>
  assert.equal(res1.length, 0)

  // Attempt #2: allowed, rewritten by env binding, fails -> emits <phi_execution_harness> loop warning
  const pre2 = await mounted.emitToolCall({
    toolCallId: 'sp-loop-2',
    toolName: 'bash',
    input: { command: 'Rscript deseq.R  ' }
  })
  assert.equal(pre2?.block, undefined)
  const res2 = (await mounted.emit('tool_result', {
    toolCallId: 'sp-loop-2',
    toolName: 'bash',
    input: pre2!.input!,
    content: [{ type: 'text', text: 'Error: object counts_df not found' }],
    isError: true
  })) as Array<{ additionalContext?: string }>
  const warning = res2.map((entry) => entry.additionalContext ?? '').join('\n')
  assert.match(warning, /<phi_execution_harness>[\s\S]*Loop guard warning[\s\S]*2 times/)

  // Read-only bash (even after env binding rewrite!) must NOT clear the loop block
  const preRo = await mounted.emitToolCall({
    toolCallId: 'sp-ro-1',
    toolName: 'bash',
    input: { command: 'ls -la' }
  })
  await mounted.emit('tool_result', {
    toolCallId: 'sp-ro-1',
    toolName: 'bash',
    input: preRo!.input!,
    content: [{ type: 'text', text: 'deseq.R' }],
    isError: false
  })

  // Attempt #3: hard-blocked BEFORE execution or env rewrite
  const pre3 = await mounted.emitToolCall({
    toolCallId: 'sp-loop-3',
    toolName: 'bash',
    input: { command: 'Rscript deseq.R' }
  })
  assert.equal(pre3?.block, true)
  assert.match(pre3?.reason ?? '', /Phi loop guard blocked[\s\S]*`bash`/)
  assert.doesNotMatch(pre3?.reason ?? '', /ask_user_question/)
  assert.match(pre3?.reason ?? '', /status: "blocked"/)

  // Editing the script clears the loop block so the specialist can re-run cleanly
  await mounted.emit('tool_result', {
    toolCallId: 'sp-edit-fix',
    toolName: 'edit',
    input: { path: 'deseq.R', old_string: 'counts_df', new_string: 'counts_mat' },
    content: [{ type: 'text', text: 'Updated deseq.R' }],
    isError: false
  })
  const preAfterFix = await mounted.emitToolCall({
    toolCallId: 'sp-loop-4',
    toolName: 'bash',
    input: { command: 'Rscript deseq.R' }
  })
  assert.equal(preAfterFix?.block, undefined)
})

test('specialist loop guard state is strictly isolated across concurrent specialists and main harness', async () => {
  const specialistA = await mountFactories(
    createSpecialistExtensions(specialistConfig({ agentRunId: 'run-a' }), specialistHost())
  )
  const specialistB = await mountFactories(
    createSpecialistExtensions(specialistConfig({ agentRunId: 'run-b' }), specialistHost())
  )
  const mainHarness = await mountFactories([createExecutionHarnessExtension()], {
    activeTools: ['bash', 'read', 'edit', 'capability_search', 'env_diagnose']
  })

  const failingCall = {
    toolName: 'bash',
    input: { command: 'python qc.py' }
  }
  const failingResult = {
    ...failingCall,
    content: [{ type: 'text', text: 'ValueError: empty matrix' }],
    isError: true
  }

  // Specialist A hits 2 failures and gets blocked on attempt #3
  await specialistA.emitToolCall({ toolCallId: 'a-1', ...failingCall })
  await specialistA.emit('tool_result', { toolCallId: 'a-1', ...failingResult })
  await specialistA.emitToolCall({ toolCallId: 'a-2', ...failingCall })
  await specialistA.emit('tool_result', { toolCallId: 'a-2', ...failingResult })
  const blockedA = await specialistA.emitToolCall({ toolCallId: 'a-3', ...failingCall })
  assert.equal(blockedA?.block, true)

  // Specialist B and the main harness (after orientation) are completely unaffected by Specialist A's loop guard
  assert.equal(await specialistB.emitToolCall({ toolCallId: 'b-1', ...failingCall }), undefined)
  assert.equal(
    await mainHarness.emitToolCall({
      toolCallId: 'm-orient',
      toolName: 'capability_search',
      input: { query: 'qc' }
    }),
    undefined
  )
  assert.equal(await mainHarness.emitToolCall({ toolCallId: 'm-1', ...failingCall }), undefined)

  // Shared multi-agent host mode (subagentOnly: true, as used by rpc-entry.ts):
  // ignores main context and isolates concurrent subagents by ctx.sessionManager
  const shared = await mountFactories([
    createSpecialistExecutionGuardExtension({ subagentOnly: true })
  ])
  const subManager1 = { id: 'sub-1' }
  const subManager2 = { id: 'sub-2' }
  const mainCtx = { agent: { kind: 'main' as const }, sessionManager: { id: 'main' } }
  const sub1Ctx = { agent: { kind: 'sub' as const }, sessionManager: subManager1 }
  const sub2Ctx = { agent: { kind: 'sub' as const }, sessionManager: subManager2 }

  assert.equal(
    await shared.emitToolCall(
      { toolCallId: 'main-empty', toolName: 'bash', input: { command: '' } },
      mainCtx
    ),
    undefined,
    'subagentOnly guard must not intercept main-agent calls'
  )

  await shared.emitToolCall({ toolCallId: 's1-1', ...failingCall }, sub1Ctx)
  await shared.emit('tool_result', { toolCallId: 's1-1', ...failingResult }, sub1Ctx)
  await shared.emitToolCall({ toolCallId: 's1-2', ...failingCall }, sub1Ctx)
  await shared.emit('tool_result', { toolCallId: 's1-2', ...failingResult }, sub1Ctx)
  const blockedSub1 = await shared.emitToolCall({ toolCallId: 's1-3', ...failingCall }, sub1Ctx)
  assert.equal(blockedSub1?.block, true)

  // Concurrent subagent 2 is unaffected
  assert.equal(
    await shared.emitToolCall({ toolCallId: 's2-1', ...failingCall }, sub2Ctx),
    undefined
  )

  // Shutdown cleans up subagent 1's state
  await shared.emit('session_shutdown', {}, sub1Ctx)
  assert.equal(
    await shared.emitToolCall({ toolCallId: 's1-4', ...failingCall }, sub1Ctx),
    undefined
  )
})

test('specialist guard skips main-agent package install blocks, capability nudges, and session_stop continuations', async () => {
  const mounted = await mountFactories([createSpecialistExecutionGuardExtension()], {
    activeTools: ['bash', 'eval', 'read', 'capability_search', 'env_build', 'env_diagnose']
  })
  await mounted.emit('before_agent_start', { prompt: 'Install helper and run', systemPrompt: [] })

  // Does NOT register a session_stop continuation hook
  assert.equal(mounted.handlers.get('session_stop'), undefined)

  // Does NOT run main-agent unmanagedPackageInstallReason
  const pipCall = await mounted.emitToolCall({
    toolCallId: 'sp-pip-1',
    toolName: 'bash',
    input: { command: 'pip install scanpy' }
  })
  assert.equal(pipCall, undefined)

  // Does NOT emit main-agent capability or missing-dep nudges on ad-hoc eval/bash
  const missingDepRes = (await mounted.emit('tool_result', {
    toolCallId: 'sp-eval-1',
    toolName: 'eval',
    input: { code: 'import scanpy as sc' },
    content: [{ type: 'text', text: "ModuleNotFoundError: No module named 'scanpy'" }],
    isError: true
  })) as Array<{ additionalContext?: string }>
  assert.equal(missingDepRes.length, 0)

  // Does NOT emit capability nudges on successful ad-hoc bash script
  const adHocRes = (await mounted.emit('tool_result', {
    toolCallId: 'sp-bash-py',
    toolName: 'bash',
    input: { command: 'python script.py' },
    content: [{ type: 'text', text: 'done' }],
    isError: false
  })) as Array<{ additionalContext?: string }>
  assert.equal(adHocRes.length, 0)
})

test('installSpecialistToolCallExtensions attaches both tool_call and tool_result handlers and exposes active tools', () => {
  const phiExtUrl = pathToFileURL(
    join(process.cwd(), 'src', 'main', 'agent', 'engine', 'phi-extension', 'index.ts')
  ).href
  const installerUrl = pathToFileURL(
    join(
      process.cwd(),
      'src',
      'main',
      'agent',
      'engine',
      'in-process',
      'specialist-tool-call-extensions.ts'
    )
  ).href
  const script = `
import assert from 'node:assert/strict'
import { createSpecialistExtensions } from ${JSON.stringify(phiExtUrl)}
import { installSpecialistToolCallExtensions } from ${JSON.stringify(installerUrl)}

const loadedExtensions = []
let activeToolsObserved = []
const fakeSession = {
  getEnabledToolNames: () => ['bash', 'read', 'edit', 'check_environment'],
  extensionRunner: {
    extensions: loadedExtensions,
    hasHandlers(eventType) {
      return loadedExtensions.some((ext) => (ext.handlers.get(eventType)?.length ?? 0) > 0)
    }
  },
  async dispose() {
    throw new Error('dispose should not be called on successful install')
  }
}

const config = {
  cwd: process.cwd(),
  agentDir: process.cwd(),
  projectBound: false,
  enableToolApproval: false,
  sessionId: 'specialist-guard-session',
  agentRunId: 'run-specialist-1',
  useBrowserTextVault: false,
  phiAgents: []
}
const host = {
  nextActionSuggestionsEnabled: async () => false,
  planModeActive: () => false,
  planExecuteModeActive: () => false,
  isReadOnlyPlanningTool: () => true,
  proposePlanSteps: async () => ({ content: [{ type: 'text', text: 'approved' }] }),
  requestToolApproval: async () => undefined,
  browserApprovalInput: (_id, input) => input,
  markBrowserTextDenied: () => undefined,
  fallbackReadiness: () => ({ allowed: false, failures: 0 }),
  environmentBinding: () => undefined,
  hostEnvironment: () => ({})
}

const factories = [
  ...createSpecialistExtensions(config, host),
  (pi) => {
    pi.on('tool_call', () => {
      activeToolsObserved = pi.getActiveTools()
      return undefined
    })
  }
]

await installSpecialistToolCallExtensions(fakeSession, factories, process.cwd())

assert.equal(fakeSession.extensionRunner.hasHandlers('tool_call'), true)
assert.equal(fakeSession.extensionRunner.hasHandlers('tool_result'), true)
assert.equal(fakeSession.extensionRunner.hasHandlers('before_agent_start'), true)

const ctx = { agent: { kind: 'main' } }
const callHandlers = loadedExtensions.flatMap((ext) => ext.handlers.get('tool_call') ?? [])
const resultHandlers = loadedExtensions.flatMap((ext) => ext.handlers.get('tool_result') ?? [])

const runToolCall = async (event) => {
  for (const handler of callHandlers) {
    const res = await handler({ type: 'tool_call', ...event }, ctx)
    if (res?.block) return res
  }
  return undefined
}
const runToolResult = async (event) => {
  const out = []
  for (const handler of resultHandlers) {
    const res = await handler({ type: 'tool_result', ...event }, ctx)
    if (res !== undefined) out.push(res)
  }
  return out
}

const emptyBash = await runToolCall({
  toolCallId: 'inst-empty',
  toolName: 'bash',
  input: { command: '' }
})
assert.equal(emptyBash?.block, true)
assert.match(emptyBash?.reason ?? '', /missing or empty/i)

assert.equal(
  await runToolCall({
    toolCallId: 'inst-fail-1',
    toolName: 'bash',
    input: { command: 'python fail.py' }
  }),
  undefined
)
assert.deepEqual(activeToolsObserved, ['bash', 'read', 'edit', 'check_environment'])
await runToolResult({
  toolCallId: 'inst-fail-1',
  toolName: 'bash',
  input: { command: 'python fail.py' },
  content: [{ type: 'text', text: 'RuntimeError: boom' }],
  isError: true
})

await runToolCall({
  toolCallId: 'inst-fail-2',
  toolName: 'bash',
  input: { command: 'python fail.py' }
})
const warnResults = await runToolResult({
  toolCallId: 'inst-fail-2',
  toolName: 'bash',
  input: { command: 'python fail.py' },
  content: [{ type: 'text', text: 'RuntimeError: boom' }],
  isError: true
})
const warnText = warnResults.map((r) => r.additionalContext ?? '').join('\\n')
assert.match(warnText, /Loop guard warning[\\s\\S]*\\\`check_environment\\\` \\/ \\\`env_diagnose\\\`/)

const blocked3 = await runToolCall({
  toolCallId: 'inst-fail-3',
  toolName: 'bash',
  input: { command: 'python fail.py' }
})
assert.equal(blocked3?.block, true)
assert.match(blocked3?.reason ?? '', /Phi loop guard blocked[\\s\\S]*\\\`check_environment\\\`/)
// Step-specific security policy remains mandatory even if an SDK session
// already has loaded tool-call handlers; do not re-register ordinary guards.
const priorExtensions = loadedExtensions.length
let mandatoryCalls = 0
await installSpecialistToolCallExtensions(fakeSession, factories, process.cwd(), [
  (pi) => {
    pi.on('tool_call', () => {
      mandatoryCalls++
      return { block: true, reason: 'mandatory step policy' }
    })
  }
])
assert.equal(loadedExtensions.length, priorExtensions + 1)
const policyHandler = loadedExtensions.at(-1).handlers.get('tool_call')[0]
const policyDecision = await policyHandler({ type: 'tool_call', toolName: 'read', input: {} }, ctx)
assert.equal(policyDecision?.block, true)
assert.equal(policyDecision?.reason, 'mandatory step policy')
assert.equal(mandatoryCalls, 1)

`
  const run = spawnSync('bun', ['-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8'
  })
  assert.equal(run.status, 0, run.stderr || run.stdout)
})
