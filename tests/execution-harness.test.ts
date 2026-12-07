import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPhiMainSystemPrompt } from '../src/main/agent/main-system-prompt'
import {
  createExecutionHarnessExtension,
  createMainSessionExtensions,
  inspectToolPreflight,
  toolPreflightReason,
  type PhiExtensionConfig,
  type PhiExtensionHost
} from '../src/main/agent/engine/phi-extension'
import {
  PollingCircuitBreaker,
  activeWrapperOverlapBlockReason,
  extractActiveWrapperTargets,
  extractBashCommandTerms,
  extractEnvRequestPackageNames,
  extractMissingDependencyTerms,
  inspectOrphanWrapperOnStop,
  inspectToolResultGuidance,
  isPhiCapabilityDiscoveryTool,
  isPhiEcosystemDiscoveryTool,
  isReadOnlyBashProbe,
  midRunWrapperBlockReason,
  preRoutedCapabilityBlockReason,
  type ActiveWrapperRunInfo,
  type PreRoutedCapabilityHint
} from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import { WriteLeaseStore } from '../src/main/agent/agents/write-leases'
import {
  createCursorStreamRecoveryExtension,
  type CursorRecoveryAgent
} from '../src/main/agent/engine/phi-extension/extensions/cursor-stream-recovery'
import type { PhiAgentEvent } from '../src/main/agent/engine/types'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'

function baseExtensionConfig(cwd: string): PhiExtensionConfig {
  return {
    cwd,
    agentDir: cwd,
    projectBound: true,
    enableToolApproval: false,
    sessionId: 'harness-test-session',
    useBrowserTextVault: true,
    workMode: 'auto',
    phiAgents: []
  }
}

function baseExtensionHost(): PhiExtensionHost {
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
    hostEnvironment: () => ({})
  }
}

type AnyHandler = (
  event: Record<string, unknown>,
  ctx: Record<string, unknown>
) => Promise<unknown> | unknown

async function mountMainHarness(
  activeTools: string[] = [
    'bash',
    'eval',
    'read',
    'write',
    'edit',
    'todo',
    'capability_search',
    'capability_install',
    'check_environment',
    'env_diagnose',
    'env_build',
    'env_request'
  ]
): Promise<{
  emit(name: string, event: Record<string, unknown>): Promise<unknown[]>
}> {
  const handlers = new Map<string, AnyHandler[]>()
  const piMock = {
    on(name: string, handler: AnyHandler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
    },
    registerTool: () => undefined,
    getActiveTools() {
      return activeTools
    }
  }
  for (const factory of createMainSessionExtensions(
    baseExtensionConfig(process.cwd()),
    baseExtensionHost()
  )) {
    await factory(piMock as never)
  }
  const ctx = { agent: { kind: 'main' as const } }
  return {
    async emit(name, event) {
      const results: unknown[] = []
      for (const handler of handlers.get(name) ?? []) {
        const res = await handler({ type: name, ...event }, ctx)
        if (res !== undefined) results.push(res)
      }
      return results
    }
  }
}

function makePersistenceDeps(): SessionEventPersistenceDeps {
  let seq = 0
  return {
    storage: {
      appendSessionEvent: (sessionId, event) => ({
        eventId: `ev-${++seq}`,
        sessionId,
        createdAt: new Date().toISOString(),
        ...event
      }),
      persistToolOutput: (_sessionId, input) => ({
        outputPreview: input.output,
        outputBytes: input.output.length,
        truncated: false
      }),
      toolOutputInlineLimit: 4096
    },
    shared: {
      createdAtFromSummary: () => ({}),
      extractAssistantText: () => '',
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (v) => v
    }
  }
}

function makePersistenceRun(): SessionEventPersistenceRun {
  return {
    phiSessionId: 'phi-aborted-check',
    runId: 'run-aborted-check',
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  }
}

test('a mid-task narration-only stop (GSE151309 exact symptom) is blocked from premature completion', async () => {
  const harness = await mountMainHarness()
  await harness.emit('before_agent_start', {
    prompt: '复现 GSE151309 肝癌单细胞矩阵质控并还原有效细胞',
    systemPrompt: []
  })
  await harness.emit('tool_execution_start', {
    toolCallId: 'read-1',
    toolName: 'read',
    args: { path: 'pmc_methods.txt' }
  })
  await harness.emit('tool_result', {
    toolCallId: 'read-1',
    toolName: 'read',
    input: { path: 'pmc_methods.txt' },
    content: [{ type: 'text', text: 'Cell Ranger 3.1.0 filtered matrix' }],
    isError: false
  })

  const message = {
    role: 'assistant',
    stopReason: 'stop',
    content: [
      {
        type: 'text',
        text: 'GEO 矩阵已到齐，但 barcodes 文件体积异常（约 21 MB，远大于 10x 条码表）。我先核对文件头和真实非零列，再决定能否按 Cell Ranger 口径还原细胞。'
      }
    ]
  }
  const stopResults = (await harness.emit('session_stop', {
    messages: [message],
    turn_id: 1,
    last_assistant_message: message,
    session_id: 's1',
    stop_hook_active: false,
    signal: new AbortController().signal
  })) as Array<{
    continue?: boolean
    decision?: string
    additionalContext?: string
    reason?: string
  }>

  const continued = stopResults.find((r) => r.continue === true || r.decision === 'block')
  assert.ok(continued, 'premature narration-only stop must be intercepted and continued')
  assert.match(
    `${continued.additionalContext ?? ''} ${continued.reason ?? ''}`,
    /unfinished|tool|complete|continue/i
  )
})

test('multi-turn Cursor sessions recover from a second stream drop after healthy intermediate turns', async () => {
  const handlers = new Map<string, AnyHandler>()
  const agent: CursorRecoveryAgent = {}
  createCursorStreamRecoveryExtension(() => agent)({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler)
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({}, ctx)

  // Turn 1: Cursor tool turn interrupted -> left intact for OMP native preserved-tool recovery
  const turn1Msg = {
    role: 'assistant',
    api: 'cursor-agent',
    provider: 'cursor',
    stopReason: 'error',
    errorId: 0x21000,
    errorMessage: 'Cursor stream ended before turnEnded',
    content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.txt' } }]
  }
  await agent.transformAssistantMessage?.(turn1Msg as never)
  assert.equal(turn1Msg.errorId, 0x21000)
  assert.equal(turn1Msg.errorMessage, 'Cursor stream ended before turnEnded')

  // Turn 2: Healthy intermediate tool turn succeeds!
  const turn2Msg = {
    role: 'assistant',
    api: 'cursor-agent',
    provider: 'cursor',
    stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'b.txt' } }]
  }
  await agent.transformAssistantMessage?.(turn2Msg as never)
  await handlers.get('message_end')?.({ message: turn2Msg }, ctx)

  // Turn 3: Cursor text stream drops later in the same run!
  const turn3Msg = {
    role: 'assistant',
    api: 'cursor-agent',
    provider: 'cursor',
    stopReason: 'error',
    errorId: 0x21000,
    errorMessage: 'Cursor stream ended before turnEnded',
    content: [{ type: 'text', text: 'GEO 矩阵已到齐，继续输出汇总' }]
  }
  await agent.transformAssistantMessage?.(turn3Msg as never)
  const stopDecision = (await handlers.get('session_stop')?.(
    {
      messages: [turn1Msg, turn2Msg, turn3Msg],
      last_assistant_message: turn3Msg,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined

  assert.equal(stopDecision?.continue, true, 'must recover after healthy intermediate turns')
})

test('non-user assistant aborted stop records a visible failure instead of silent completion', () => {
  const deps = makePersistenceDeps()
  const run = makePersistenceRun()

  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'aborted',
        content: [{ type: 'text', text: '我先核对文件头和真实非零列。' }]
      }
    } as unknown as PhiAgentEvent,
    deps
  )

  assert.ok(
    run.recordedFailureMessage && run.recordedFailureMessage.length > 0,
    'unexpected non-user aborted assistant message must record a failure reason unless later recovered'
  )

  persistSessionEvent(
    run,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: '已完成全部核对。' }]
      }
    } as unknown as PhiAgentEvent,
    deps
  )
  assert.equal(run.recordedFailureMessage, undefined)
})

test('system prompt strips OMP 18.10 coding role and enforces capability-first and background execution', () => {
  const rendered = buildPhiMainSystemPrompt(
    ["§ Role\nYou are omp's trusted coding assistant.\n§ Runtime\nTool inventory here."],
    { workMode: 'auto' }
  ).join('\n\n')

  assert.doesNotMatch(rendered, /You are omp's trusted coding assistant/i)
  assert.match(rendered, /capability_search/)
  assert.match(rendered, /capability_install/)
  assert.match(rendered, /env_build/)
  assert.match(rendered, /env_request/)
  assert.match(rendered, /%pip|pip install|conda install/i)
  assert.match(rendered, /background:\s*true|async:\s*true/)
})

test('main session harness blocks unmanaged pip/conda installs and nudges blind eval/bash coding toward Phi tools', async () => {
  const harness = await mountMainHarness()
  await harness.emit('before_agent_start', {
    prompt: '分析 GSE151309 单细胞数据',
    systemPrompt: []
  })

  const [evalPip] = (await harness.emit('tool_call', {
    toolCallId: 'call-pip-1',
    toolName: 'eval',
    input: { lang: 'py', code: '%pip install scanpy anndata' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(evalPip?.block, true)
  assert.match(evalPip?.reason ?? '', /env_request|env_build|capability_search/)

  const [bashPip] = (await harness.emit('tool_call', {
    toolCallId: 'call-pip-2',
    toolName: 'bash',
    input: { command: 'pip install scanpy' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(bashPip?.block, true)
  assert.match(bashPip?.reason ?? '', /env_request|env_build|capability_search/)

  const [bashConda] = (await harness.emit('tool_call', {
    toolCallId: 'call-conda-1',
    toolName: 'bash',
    input: { command: 'conda install -y bioconda::samtools' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(bashConda?.block, true)
  assert.match(bashConda?.reason ?? '', /env_request|env_build|capability_search/)

  // Blind ad-hoc eval without prior capability_search / check_environment receives guidance
  await harness.emit('tool_execution_start', {
    toolCallId: 'eval-1',
    toolName: 'eval',
    args: { lang: 'py', code: 'import scanpy as sc' }
  })
  const evalImportFail = (await harness.emit('tool_result', {
    toolCallId: 'eval-1',
    toolName: 'eval',
    input: { lang: 'py', code: 'import scanpy as sc' },
    content: [{ type: 'text', text: "ModuleNotFoundError: No module named 'scanpy'" }],
    isError: true
  })) as Array<{ additionalContext?: string }>
  assert.match(
    evalImportFail.map((r) => r.additionalContext ?? '').join('\n'),
    /capability_search[\s\S]*(?:env_build|env_request)/
  )
})

test('harness allows legitimate completions, user questions, next-action footers, and real background jobs while capping continuations', async () => {
  const harness = await mountMainHarness()
  await harness.emit('before_agent_start', {
    prompt: '质控并汇报结果',
    systemPrompt: []
  })
  await harness.emit('tool_execution_start', {
    toolCallId: 'read-ok',
    toolName: 'read',
    args: { path: 'qc.tsv' }
  })
  await harness.emit('tool_result', {
    toolCallId: 'read-ok',
    toolName: 'read',
    input: { path: 'qc.tsv' },
    content: [{ type: 'text', text: 'cells\t12480' }],
    isError: false
  })

  // 1. Completed answer with Phi next-action recommendation line must NOT trigger false continuation
  const completedWithFooter = {
    role: 'assistant',
    stopReason: 'stop',
    content: [
      {
        type: 'text',
        text: '质控已完成，共保留 12,480 个高质量细胞，结果保存在 `results/qc_summary.tsv`。\n\n推荐下一步：我先检查聚类分辨率并绘制 UMAP 图'
      }
    ]
  }
  const completedStop = await harness.emit('session_stop', {
    messages: [completedWithFooter],
    turn_id: 1,
    last_assistant_message: completedWithFooter,
    session_id: 's1',
    stop_hook_active: false,
    signal: new AbortController().signal
  })
  assert.equal(completedStop.length, 0)

  // 2. Explicit blocking question to user must NOT trigger continuation
  const userQuestion = {
    role: 'assistant',
    stopReason: 'stop',
    content: [
      {
        type: 'text',
        text: '检测到样本同时包含原始矩阵与过滤后矩阵，需要我先按 Cell Ranger 默认阈值过滤吗？'
      }
    ]
  }
  const questionStop = await harness.emit('session_stop', {
    messages: [userQuestion],
    turn_id: 2,
    last_assistant_message: userQuestion,
    session_id: 's1',
    stop_hook_active: false,
    signal: new AbortController().signal
  })
  assert.equal(questionStop.length, 0)

  // 3. Unbacked background claim IS intercepted, whereas a real background: true delegation is allowed to stop
  const fakeBackground = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '比对任务已在后台运行，完成后我会汇报结果。' }]
  }
  const fakeBgStop = await harness.emit('session_stop', {
    messages: [fakeBackground],
    turn_id: 3,
    last_assistant_message: fakeBackground,
    session_id: 's1',
    stop_hook_active: false,
    signal: new AbortController().signal
  })
  assert.equal(fakeBgStop.length, 1)

  await harness.emit('tool_execution_start', {
    toolCallId: 'bg-1',
    toolName: 'Wrapper',
    args: { task: 'Run nf-core/scrnaseq', background: true }
  })
  await harness.emit('tool_result', {
    toolCallId: 'bg-1',
    toolName: 'Wrapper',
    input: { task: 'Run nf-core/scrnaseq', background: true },
    content: [{ type: 'text', text: 'Started run γ' }],
    isError: false
  })
  const realBgStop = await harness.emit('session_stop', {
    messages: [fakeBackground],
    turn_id: 4,
    last_assistant_message: fakeBackground,
    session_id: 's1',
    stop_hook_active: false,
    signal: new AbortController().signal
  })
  assert.equal(realBgStop.length, 0)

  // 4. Consecutive continuation cap prevents infinite loops on a stubborn model
  await harness.emit('before_agent_start', { prompt: '继续测试上限', systemPrompt: [] })
  const stubbornMsg = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '我先核对文件头和真实非零列，再决定下一步。' }]
  }
  for (let i = 0; i < 3; i += 1) {
    const res = await harness.emit('session_stop', {
      messages: [stubbornMsg],
      turn_id: i,
      last_assistant_message: stubbornMsg,
      session_id: 's1',
      stop_hook_active: i > 0,
      signal: new AbortController().signal
    })
    assert.equal(res.length, 1)
  }
  const capped = await harness.emit('session_stop', {
    messages: [stubbornMsg],
    turn_id: 4,
    last_assistant_message: stubbornMsg,
    session_id: 's1',
    stop_hook_active: true,
    signal: new AbortController().signal
  })
  assert.equal(capped.length, 0, 'must stop continuing after hitting the consecutive cap')
})

test('long foreground bash/eval calls emit backgrounding guidance and user-cancelled aborts stay clean', async () => {
  const { createExecutionHarnessExtension } = await import('../src/main/agent/engine/phi-extension')
  let clock = 1_000
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ now: () => clock })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'eval', 'capability_search', 'env_build', 'env_request']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({ prompt: '下载并解压数据', systemPrompt: [] }, ctx)

  // Consult capability_search first so only long-running guidance is tested here
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'cap-1', toolName: 'capability_search', args: { query: 'geo' } },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'cap-1',
      toolName: 'capability_search',
      input: { query: 'geo' },
      content: [{ type: 'text', text: '{"candidates":[]}' }],
      isError: false
    },
    ctx
  )

  // Simulate a 45-second foreground bash command
  await handlers.get('tool_execution_start')?.(
    {
      toolCallId: 'bash-slow',
      toolName: 'bash',
      args: { command: 'gzip -dc matrix.mtx.gz | wc -l' }
    },
    ctx
  )
  clock += 45_000
  const slowRes = (await handlers.get('tool_result')?.(
    {
      toolCallId: 'bash-slow',
      toolName: 'bash',
      input: { command: 'gzip -dc matrix.mtx.gz | wc -l' },
      content: [{ type: 'text', text: '98234120' }],
      isError: false
    },
    ctx
  )) as { additionalContext?: string } | undefined
  assert.match(slowRes?.additionalContext ?? '', /45s[\s\S]*background:\s*true[\s\S]*async:\s*true/)

  // User-cancelled run must NOT record unexpected failure on aborted assistant message
  const deps = makePersistenceDeps()
  const cancelledRun = { ...makePersistenceRun(), cancelled: true }
  persistSessionEvent(
    cancelledRun,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'aborted',
        content: [{ type: 'text', text: '已停止' }]
      }
    } as unknown as PhiAgentEvent,
    deps
  )
  assert.equal(cancelledRun.recordedFailureMessage, undefined)
})

test('tool loop guard warns on repeat #2 of identical failing call and hard-blocks repeat #3+', async () => {
  const harness = await mountMainHarness()
  await harness.emit('before_agent_start', { prompt: '运行分析脚本', systemPrompt: [] })

  // Attempt #1 fails: no loop warning yet
  const pre1 = (await harness.emit('tool_call', {
    toolCallId: 'b-1',
    toolName: 'bash',
    input: { command: 'python run.py', cwd: 'analysis' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(pre1.length, 0)
  const res1 = (await harness.emit('tool_result', {
    toolCallId: 'b-1',
    toolName: 'bash',
    input: { command: 'python run.py', cwd: 'analysis' },
    content: [{ type: 'text', text: "FileNotFoundError: 'counts.csv' not found" }],
    isError: true
  })) as Array<{ additionalContext?: string }>
  assert.doesNotMatch(res1.map((r) => r.additionalContext ?? '').join('\n'), /Loop guard warning/i)

  // Attempt #2 with reordered keys & trailing whitespace: normalized as identical! Allowed to run, warns on failure.
  const pre2 = (await harness.emit('tool_call', {
    toolCallId: 'b-2',
    toolName: 'bash',
    input: { cwd: ' analysis ', command: 'python run.py  \n' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(pre2.length, 0)
  const res2 = (await harness.emit('tool_result', {
    toolCallId: 'b-2',
    toolName: 'bash',
    input: { cwd: ' analysis ', command: 'python run.py  \n' },
    content: [{ type: 'text', text: "FileNotFoundError: 'counts.csv' not found" }],
    isError: true
  })) as Array<{ additionalContext?: string }>
  const warnText = res2.map((r) => r.additionalContext ?? '').join('\n')
  assert.match(warnText, /Loop guard warning[\s\S]*2 times with identical arguments/i)
  assert.match(warnText, /Do NOT retry/i)
  assert.match(warnText, /env_diagnose/)
  assert.match(warnText, /ask_user_question/)

  // Read-only calls in between must NOT clear the failed call streak
  await harness.emit('tool_result', {
    toolCallId: 'r-1',
    toolName: 'read',
    input: { path: 'run.py' },
    content: [{ type: 'text', text: 'import pandas as pd' }],
    isError: false
  })
  await harness.emit('tool_result', {
    toolCallId: 'ls-1',
    toolName: 'bash',
    input: { command: 'ls -la 2>&1' },
    content: [{ type: 'text', text: 'run.py' }],
    isError: false
  })
  for (const [idx, cmd] of [
    'grep foo bar >/dev/null',
    'grep foo bar > /dev/null',
    'cat a >&2',
    'cat a &>/dev/null',
    'ls -la 2>/dev/null 2>&1'
  ].entries()) {
    await harness.emit('tool_result', {
      toolCallId: `ro-redir-${idx}`,
      toolName: 'bash',
      input: { command: cmd },
      content: [{ type: 'text', text: '' }],
      isError: false
    })
  }

  // Attempt #3 of exact same failing call is hard-blocked in pre-tool hook
  const [pre3] = (await harness.emit('tool_call', {
    toolCallId: 'b-3',
    toolName: 'bash',
    input: { command: 'python run.py', cwd: 'analysis' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(pre3?.block, true)
  assert.match(pre3?.reason ?? '', /Phi loop guard blocked[\s\S]*`bash`/i)
  assert.match(pre3?.reason ?? '', /edit[\s\S]*write[\s\S]*env_build/)

  // Real file redirection (e.g. `echo hi > file.txt`) IS state-modifying and clears the loop block
  await harness.emit('tool_result', {
    toolCallId: 'redir-write-1',
    toolName: 'bash',
    input: { command: 'echo hi > file.txt' },
    content: [{ type: 'text', text: '' }],
    isError: false
  })
  const preAfterFileRedirect = await harness.emit('tool_call', {
    toolCallId: 'b-after-redir',
    toolName: 'bash',
    input: { command: 'python run.py', cwd: 'analysis' }
  })
  assert.equal(
    preAfterFileRedirect.length,
    0,
    'real file redirect (`echo hi > file.txt`) must clear loop block'
  )

  // Re-trigger 2 failures so we can also test blocked result echo + changed args
  await harness.emit('tool_result', {
    toolCallId: 'b-re1',
    toolName: 'bash',
    input: { command: 'python run.py', cwd: 'analysis' },
    content: [{ type: 'text', text: "FileNotFoundError: 'counts.csv' not found" }],
    isError: true
  })
  await harness.emit('tool_result', {
    toolCallId: 'b-re2',
    toolName: 'bash',
    input: { command: 'python run.py', cwd: 'analysis' },
    content: [{ type: 'text', text: "FileNotFoundError: 'counts.csv' not found" }],
    isError: true
  })
  const [preBlockedAgain] = (await harness.emit('tool_call', {
    toolCallId: 'b-3b',
    toolName: 'bash',
    input: { command: 'python run.py', cwd: 'analysis' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(preBlockedAgain?.block, true)

  // If the runtime echoes a tool_result for the blocked call, it must not emit duplicate loop warnings
  const blockedResult = (await harness.emit('tool_result', {
    toolCallId: 'b-3b',
    toolName: 'bash',
    input: { command: 'python run.py', cwd: 'analysis' },
    content: [{ type: 'text', text: preBlockedAgain?.reason ?? '' }],
    isError: true
  })) as Array<{ additionalContext?: string }>
  assert.doesNotMatch(
    blockedResult.map((r) => r.additionalContext ?? '').join('\n'),
    /Loop guard warning/i
  )

  // Changed arguments are NOT hard-blocked
  const preChanged = (await harness.emit('tool_call', {
    toolCallId: 'b-4',
    toolName: 'bash',
    input: { command: 'python run.py --input data/counts.csv', cwd: 'analysis' }
  })) as Array<{ block?: boolean }>
  assert.equal(preChanged.length, 0)
})

test('tool loop guard resets after intervening state-modifying fix, on call success, and on new run', async () => {
  const harness = await mountMainHarness()
  await harness.emit('before_agent_start', { prompt: '修复并重跑测试', systemPrompt: [] })

  const failPytest = async (id: string): Promise<void> => {
    await harness.emit('tool_result', {
      toolCallId: id,
      toolName: 'bash',
      input: { command: 'pytest tests/test_qc.py' },
      content: [{ type: 'text', text: 'AssertionError: expected 10 got 0' }],
      isError: true
    })
  }

  await failPytest('p-1')
  await failPytest('p-2')

  // A failed edit does NOT clear the block
  await harness.emit('tool_result', {
    toolCallId: 'e-fail',
    toolName: 'edit',
    input: { path: 'qc.py', old: 'x', new: 'y' },
    content: [{ type: 'text', text: 'Target text not found' }],
    isError: true
  })
  const [stillBlocked] = (await harness.emit('tool_call', {
    toolCallId: 'p-blocked',
    toolName: 'bash',
    input: { command: 'pytest tests/test_qc.py' }
  })) as Array<{ block?: boolean }>
  assert.equal(stillBlocked?.block, true)

  // A successful edit DOES reset the failed call streak
  await harness.emit('tool_result', {
    toolCallId: 'e-ok',
    toolName: 'edit',
    input: { path: 'qc.py', old: 'a', new: 'b' },
    content: [{ type: 'text', text: 'Updated qc.py' }],
    isError: false
  })
  const afterEdit = await harness.emit('tool_call', {
    toolCallId: 'p-after-edit',
    toolName: 'bash',
    input: { command: 'pytest tests/test_qc.py' }
  })
  assert.equal(afterEdit.length, 0, 'successful edit must unblock re-running pytest')

  // Verify env_build and state-modifying bash also reset streaks
  await failPytest('p-3')
  await failPytest('p-4')
  await harness.emit('tool_result', {
    toolCallId: 'env-1',
    toolName: 'env_build',
    input: { id: 'phi:python@1' },
    content: [{ type: 'text', text: 'Built environment' }],
    isError: false
  })
  assert.equal(
    (
      await harness.emit('tool_call', {
        toolCallId: 'p-after-env',
        toolName: 'bash',
        input: { command: 'pytest tests/test_qc.py' }
      })
    ).length,
    0
  )

  // Success on the same call resets its streak
  await failPytest('p-5')
  await harness.emit('tool_result', {
    toolCallId: 'p-6',
    toolName: 'bash',
    input: { command: 'pytest tests/test_qc.py' },
    content: [{ type: 'text', text: '1 passed' }],
    isError: false
  })
  await failPytest('p-7')
  assert.equal(
    (
      await harness.emit('tool_call', {
        toolCallId: 'p-8',
        toolName: 'bash',
        input: { command: 'pytest tests/test_qc.py' }
      })
    ).length,
    0,
    'only 1 failure since success should not block'
  )

  // New run (before_agent_start) clears all accumulated failure state
  await failPytest('p-9')
  const [blockedBeforeReset] = (await harness.emit('tool_call', {
    toolCallId: 'p-10',
    toolName: 'bash',
    input: { command: 'pytest tests/test_qc.py' }
  })) as Array<{ block?: boolean }>
  assert.equal(blockedBeforeReset?.block, true)

  await harness.emit('before_agent_start', { prompt: '下一轮请求', systemPrompt: [] })
  assert.equal(
    (
      await harness.emit('tool_call', {
        toolCallId: 'p-11',
        toolName: 'bash',
        input: { command: 'pytest tests/test_qc.py' }
      })
    ).length,
    0,
    'new run must reset loop guard state'
  )
})

test('tool loop guard detects 3 consecutive same-error thrashing across different args and never blocks polling tools', async () => {
  const harness = await mountMainHarness([
    'bash',
    'read',
    'wait',
    'run_status',
    'env_diagnose',
    'capability_search'
  ])
  await harness.emit('before_agent_start', { prompt: '排查权限与轮询', systemPrompt: [] })

  // 3 consecutive errors with different args and transient timestamps/PIDs/lines
  const errors = [
    '\x1b[31m2026-12-01T10:00:01Z pid=1001 PermissionError: [Errno 13] Permission denied at line 12\x1b[0m',
    '2026-12-01T10:00:05Z pid=2044 PermissionError: [Errno 13] Permission denied at line 48',
    '2026-12-01T10:00:09Z pid=9981 PermissionError: [Errno 13] Permission denied at line 99'
  ]
  for (let i = 0; i < 3; i += 1) {
    const out = (await harness.emit('tool_result', {
      toolCallId: `thrash-${i}`,
      toolName: 'bash',
      input: { command: `python step_${i}.py` },
      content: [{ type: 'text', text: errors[i] }],
      isError: true
    })) as Array<{ additionalContext?: string }>
    const joined = out.map((r) => r.additionalContext ?? '').join('\n')
    if (i < 2) {
      assert.doesNotMatch(joined, /Loop guard warning/i)
    } else {
      assert.match(joined, /Loop guard warning[\s\S]*3 consecutive times with the same error/i)
      assert.match(joined, /`env_diagnose`/)
      assert.doesNotMatch(
        joined,
        /`check_environment`/,
        'must not mention check_environment when inactive'
      )
    }
  }

  // 4th call with new args is STILL allowed (never hard-block changed args)
  const pre4 = await harness.emit('tool_call', {
    toolCallId: 'thrash-4',
    toolName: 'bash',
    input: { command: 'python step_3.py --out ./local' }
  })
  assert.equal(pre4.length, 0)

  // Polling / status tools are NEVER hard-blocked even after repeated identical failures
  for (const pollingTool of ['wait', 'run_status']) {
    for (let i = 0; i < 4; i += 1) {
      const pre = await harness.emit('tool_call', {
        toolCallId: `${pollingTool}-${i}`,
        toolName: pollingTool,
        input: { jobId: 'job-42' }
      })
      assert.equal(pre.length, 0, `${pollingTool} must never be hard-blocked`)
      await harness.emit('tool_result', {
        toolCallId: `${pollingTool}-${i}`,
        toolName: pollingTool,
        input: { jobId: 'job-42' },
        content: [{ type: 'text', text: 'still waiting' }],
        isError: true
      })
    }
  }
})

test('premature stop continues on length/max_tokens truncation and empty turns while allowing image-only replies', async () => {
  const harness = await mountMainHarness()
  await harness.emit('before_agent_start', { prompt: '生成完整分析报告', systemPrompt: [] })

  // 1. stopReason: 'length' must trigger continuation even before any tool call
  const lengthCut = {
    role: 'assistant',
    stopReason: 'length',
    content: [{ type: 'text', text: '以下是完整差异基因表格：\n| gene | log2FC |\n| TP53 | 2.1' }]
  }
  const lengthStop = (await harness.emit('session_stop', {
    messages: [lengthCut],
    turn_id: 1,
    last_assistant_message: lengthCut,
    session_id: 's-len',
    stop_hook_active: false,
    signal: new AbortController().signal
  })) as Array<{ continue?: boolean; additionalContext?: string }>
  assert.equal(lengthStop[0]?.continue, true)
  assert.match(lengthStop[0]?.additionalContext ?? '', /length|max_tokens/i)

  // 2. stopReason: 'max_tokens' also triggers continuation
  const maxTokensCut = {
    role: 'assistant',
    stopReason: 'max_tokens',
    content: [{ type: 'text', text: '继续输出其余结论' }]
  }
  const maxTokensStop = (await harness.emit('session_stop', {
    messages: [maxTokensCut],
    turn_id: 2,
    last_assistant_message: maxTokensCut,
    session_id: 's-len',
    stop_hook_active: true,
    signal: new AbortController().signal
  })) as Array<{ continue?: boolean }>
  assert.equal(maxTokensStop[0]?.continue, true)

  // 3. Empty assistant turn with stopReason: 'stop' triggers continuation
  await harness.emit('before_agent_start', { prompt: '总结结果', systemPrompt: [] })
  const emptyReply = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'thinking', thinking: 'Let me think about this...' }]
  }
  const emptyStop = (await harness.emit('session_stop', {
    messages: [emptyReply],
    turn_id: 1,
    last_assistant_message: emptyReply,
    session_id: 's-empty',
    stop_hook_active: false,
    signal: new AbortController().signal
  })) as Array<{ continue?: boolean }>
  assert.equal(emptyStop[0]?.continue, true)

  // 4. Image-only assistant reply with stopReason: 'stop' is valid output and must NOT continue
  const imageReply = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'image', data: 'base64', mimeType: 'image/png' }]
  }
  const imageStop = await harness.emit('session_stop', {
    messages: [imageReply],
    turn_id: 2,
    last_assistant_message: imageReply,
    session_id: 's-empty',
    stop_hook_active: false,
    signal: new AbortController().signal
  })
  assert.equal(imageStop.length, 0)
})

test('tool preflight blocks unambiguous ssh://, xd://, empty payload, and no-op edit mistakes with zero false positives', () => {
  // 1. Display-only ssh:// URIs on file/search tools
  for (const [toolName, input] of [
    ['read', { path: 'ssh://cluster/data/counts.tsv' }],
    ['write', { file_path: 'ssh://cluster/out/report.md', content: 'ok' }],
    ['edit', { filePath: 'ssh://cluster/src/run.py', old_string: 'a', new_string: 'b' }],
    ['glob', { directory: 'ssh://cluster/data' }],
    ['grep', { pattern: 'TP53', cwd: 'ssh://cluster/data' }],
    ['grep', { pattern: 'TP53', paths: ['src', 'ssh://cluster/data'] }],
    ['multi_edit', { edits: [{ path: 'ssh://cluster/a.py', old_string: 'a', new_string: 'b' }] }]
  ] as const) {
    const decision = inspectToolPreflight(toolName, input)
    assert.equal(decision?.kind, 'ssh_display_uri', `${toolName} ssh:// must be blocked`)
    assert.match(decision?.reason ?? '', /display-only|project-relative|workspace/i)
  }
  // Literal ssh:// inside content or grep pattern must NOT trigger false positives
  assert.equal(
    toolPreflightReason('write', { path: 'notes.md', content: 'ssh://cluster/data' }),
    undefined
  )
  assert.equal(toolPreflightReason('grep', { pattern: 'ssh://', path: 'docs' }), undefined)

  // 2. edit / multi_edit on xd:// virtual devices
  for (const [toolName, input] of [
    ['edit', { path: 'xd://mcp__ncbi_search', old_string: 'a', new_string: 'b' }],
    ['edit', { path: '[xd://mcp__ncbi_search#ABCD]', oldText: 'a', newText: 'b' }],
    ['multi_edit', { edits: [{ file_path: 'xd://wrapper_run', old_string: 'a', new_string: 'b' }] }]
  ] as const) {
    const decision = inspectToolPreflight(toolName, input)
    assert.equal(decision?.kind, 'xdev_edit_disallowed')
    assert.match(decision?.reason ?? '', /read[\s\S]*write[\s\S]*xd:\/\//i)
  }

  // 3. write to xd://<name> with invalid/non-JSON content (while preserving plain-text & help devices)
  for (const badInput of [
    { path: 'xd://mcp__ncbi_search', content: 'term=TP53' },
    { path: 'xd://mcp__ncbi_search', content: '```json\n{"term":"TP53"}\n```' },
    { path: 'xd://mcp__ncbi_search', content: '{"term": "TP53"' },
    { path: 'xd://mcp__ncbi_search', content: '["TP53"]' },
    { path: 'xd://mcp__ncbi_search', content: '123' },
    { path: 'xd://mcp__ncbi_search', content: 'null' },
    { path: 'xd://mcp__ncbi_search', content: { term: 'TP53' } }
  ]) {
    const decision = inspectToolPreflight('write', badInput)
    assert.equal(decision?.kind, 'xdev_invalid_json')
    assert.match(decision?.reason ?? '', /JSON/i)
  }
  // Plain-text resolution/review/QA devices, help shorthand, omitted content, and valid JSON objects stay allowed
  for (const okInput of [
    { path: 'xd://propose', content: 'cohort-analysis' },
    { path: 'xd://resolve', content: 'Apply staged preview.' },
    { path: 'xd://reject', content: 'Discard staged preview.' },
    { path: 'xd://report_issue', content: 'read: unexpected failure' },
    { path: 'xd://mcp__ncbi_search', content: '{"term":"TP53"}' },
    { path: 'xd://mcp__ncbi_search', content: '{}' },
    { path: 'xd://mcp__ncbi_search', content: '?' },
    { path: 'xd://mcp__ncbi_search', content: 'help' },
    { path: 'xd://mcp__ncbi_search', content: '' },
    { path: 'xd://mcp__ncbi_search' }
  ]) {
    assert.equal(toolPreflightReason('write', okInput), undefined)
  }

  // 4. Empty/whitespace-only shell/eval payload
  for (const [toolName, input] of [
    ['bash', {}],
    ['bash', { command: '   \n\t  ' }],
    ['bash', undefined],
    ['powershell', { command: '' }],
    ['eval', { language: 'py', code: '   ' }],
    ['eval', { language: 'py' }],
    ['eval', { source: '\n' }]
  ] as const) {
    const decision = inspectToolPreflight(toolName, input)
    assert.equal(decision?.kind, 'empty_execution_payload')
  }
  assert.equal(toolPreflightReason('bash', { command: 'ls -la' }), undefined)
  assert.equal(toolPreflightReason('eval', { language: 'py', code: 'print(1)' }), undefined)
  assert.equal(toolPreflightReason('eval', { source: '1 + 1' }), undefined)
  assert.equal(
    toolPreflightReason('eval', { language: 'py', code: '', reset: true }),
    undefined,
    'explicit eval kernel reset without code must remain allowed'
  )

  // 5. No-op edit / multi_edit
  for (const [toolName, input] of [
    ['edit', { path: 'a.py', old_string: 'x = 1', new_string: 'x = 1' }],
    ['edit', { path: 'a.py', oldText: 'x = 1', newText: 'x = 1' }],
    ['edit', { path: 'a.py', old_string: '', new_string: '' }],
    [
      'multi_edit',
      {
        path: 'a.py',
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'same', new_string: 'same' }
        ]
      }
    ]
  ] as const) {
    const decision = inspectToolPreflight(toolName, input)
    assert.equal(decision?.kind, 'noop_edit')
    assert.match(decision?.reason ?? '', /identical|no-op/i)
  }
  assert.equal(
    toolPreflightReason('edit', { path: 'a.py', old_string: 'x = 1', new_string: 'x = 2' }),
    undefined
  )
  assert.equal(
    toolPreflightReason('edit', { path: 'a.py', old_string: 'dead_code()', new_string: '' }),
    undefined
  )
  assert.equal(
    toolPreflightReason('edit', { path: 'a.py', edits: [{ op: 'update', diff: '@@ -1 +1 @@' }] }),
    undefined
  )
  assert.equal(toolPreflightReason('edit', { input: '1#AB:x=2' }), undefined)
})

test('execution harness runs preflight after install guard and keeps preflight/install blocks out of loop-guard counts', async () => {
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension()({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'eval', 'edit', 'write', 'capability_search', 'env_diagnose']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({ prompt: '编辑分析脚本', systemPrompt: [] }, ctx)

  // Repeat the same preflight-blocked no-op edit 3 times, echoing tool_result each time
  for (let i = 0; i < 3; i += 1) {
    const pre = (await handlers.get('tool_call')?.(
      {
        toolCallId: `noop-${i}`,
        toolName: 'edit',
        input: { path: 'qc.py', old_string: 'x = 1', new_string: 'x = 1' }
      },
      ctx
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(pre?.block, true)
    assert.match(pre?.reason ?? '', /no-op edit/i)

    const res = (await handlers.get('tool_result')?.(
      {
        toolCallId: `noop-${i}`,
        toolName: 'edit',
        input: { path: 'qc.py', old_string: 'x = 1', new_string: 'x = 1' },
        content: [{ type: 'text', text: pre?.reason ?? '' }],
        isError: true
      },
      ctx
    )) as { additionalContext?: string } | undefined
    assert.doesNotMatch(
      res?.additionalContext ?? '',
      /Loop guard warning/i,
      'preflight-blocked calls must not trigger duplicate loop guard warnings'
    )
  }

  // Repeated unmanaged package install blocks also stay out of loop-guard error streaks
  for (let i = 0; i < 3; i += 1) {
    const pre = (await handlers.get('tool_call')?.(
      {
        toolCallId: `pip-${i}`,
        toolName: 'bash',
        input: { command: 'pip install scanpy' }
      },
      ctx
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(pre?.block, true)
    assert.match(pre?.reason ?? '', /capability_search/)

    const res = (await handlers.get('tool_result')?.(
      {
        toolCallId: `pip-${i}`,
        toolName: 'bash',
        input: { command: 'pip install scanpy' },
        content: [{ type: 'text', text: pre?.reason ?? '' }],
        isError: true
      },
      ctx
    )) as { additionalContext?: string } | undefined
    assert.doesNotMatch(res?.additionalContext ?? '', /Loop guard warning/i)
  }

  // A subsequent real edit error starts cleanly at failure count 1 (no warning, not blocked)
  const realEditRes = (await handlers.get('tool_result')?.(
    {
      toolCallId: 'real-edit-1',
      toolName: 'edit',
      input: { path: 'qc.py', old_string: 'missing', new_string: 'updated' },
      content: [{ type: 'text', text: 'Target text not found' }],
      isError: true
    },
    ctx
  )) as { additionalContext?: string } | undefined
  assert.doesNotMatch(realEditRes?.additionalContext ?? '', /Loop guard warning/i)
})

test('execution harness loop guard matches pre-rewrite tool_call input against rewritten tool_result input', async () => {
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension()({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'read', 'edit', 'env_diagnose']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({ prompt: '运行绑定环境脚本', systemPrompt: [] }, ctx)

  // Simulate environment binding rewriting `python run.py` -> `PATH=/env/bin:$PATH python run.py`
  for (const id of ['rw-1', 'rw-2']) {
    const pre = await handlers.get('tool_call')?.(
      { toolCallId: id, toolName: 'bash', input: { command: 'python run.py' } },
      ctx
    )
    assert.equal(pre, undefined)
    await handlers.get('tool_result')?.(
      {
        toolCallId: id,
        toolName: 'bash',
        input: { command: 'PATH=/env/bin:$PATH python run.py' },
        content: [{ type: 'text', text: 'RuntimeError: failed' }],
        isError: true
      },
      ctx
    )
  }

  const pre3 = (await handlers.get('tool_call')?.(
    { toolCallId: 'rw-3', toolName: 'bash', input: { command: 'python run.py' } },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(pre3?.block, true)
  assert.match(pre3?.reason ?? '', /Phi loop guard blocked/)
})

test('execution harness and loop guard omit env_build when inactive and guide toward env_diagnose / env_request', async () => {
  const harness = await mountMainHarness([
    'bash',
    'eval',
    'read',
    'edit',
    'write',
    'capability_search',
    'capability_install',
    'env_diagnose',
    'env_request'
  ])
  await harness.emit('before_agent_start', { prompt: '在远程会话分析样本', systemPrompt: [] })

  const [blockedPip] = (await harness.emit('tool_call', {
    toolCallId: 'ssh-pip-1',
    toolName: 'bash',
    input: { command: 'pip install pydeseq2' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(blockedPip?.block, true)
  assert.doesNotMatch(blockedPip?.reason ?? '', /env_build/)
  assert.match(blockedPip?.reason ?? '', /env_diagnose[\s\S]*env_request/)

  await harness.emit('tool_execution_start', {
    toolCallId: 'ssh-eval-1',
    toolName: 'eval',
    args: { lang: 'py', code: 'import pydeseq2' }
  })
  const missingDepRes = (await harness.emit('tool_result', {
    toolCallId: 'ssh-eval-1',
    toolName: 'eval',
    input: { lang: 'py', code: 'import pydeseq2' },
    content: [{ type: 'text', text: "ModuleNotFoundError: No module named 'pydeseq2'" }],
    isError: true
  })) as Array<{ additionalContext?: string }>
  const missingDepText = missingDepRes.map((r) => r.additionalContext ?? '').join('\n')
  assert.doesNotMatch(missingDepText, /env_build/)
  assert.match(missingDepText, /env_diagnose[\s\S]*env_request/)

  await harness.emit('tool_execution_start', {
    toolCallId: 'ssh-bash-adhoc',
    toolName: 'bash',
    args: { command: 'python analyze.py' }
  })
  const adhocRes = (await harness.emit('tool_result', {
    toolCallId: 'ssh-bash-adhoc',
    toolName: 'bash',
    input: { command: 'python analyze.py' },
    content: [{ type: 'text', text: 'ok' }],
    isError: false
  })) as Array<{ additionalContext?: string }>
  const adhocText = adhocRes.map((r) => r.additionalContext ?? '').join('\n')
  assert.doesNotMatch(adhocText, /env_build/)
  assert.match(adhocText, /env_diagnose[\s\S]*env_request/)

  for (const id of ['ssh-loop-1', 'ssh-loop-2']) {
    await harness.emit('tool_result', {
      toolCallId: id,
      toolName: 'bash',
      input: { command: 'python broken.py' },
      content: [{ type: 'text', text: 'ImportError: missing pkg' }],
      isError: true
    })
  }
  const [loopBlock] = (await harness.emit('tool_call', {
    toolCallId: 'ssh-loop-3',
    toolName: 'bash',
    input: { command: 'python broken.py' }
  })) as Array<{ block?: boolean; reason?: string }>
  assert.equal(loopBlock?.block, true)
  assert.doesNotMatch(loopBlock?.reason ?? '', /env_build/)
  assert.match(loopBlock?.reason ?? '', /edit[\s\S]*write[\s\S]*env_request/)
  assert.match(loopBlock?.reason ?? '', /env_diagnose/)
})

test('Bug A: check_environment, General, and download_file do not suppress capability discovery nudge or pre-call gate', async () => {
  assert.equal(isPhiCapabilityDiscoveryTool('capability_search'), true)
  assert.equal(isPhiCapabilityDiscoveryTool('capability_install'), true)
  assert.equal(isPhiCapabilityDiscoveryTool('find_skills'), true)
  assert.equal(isPhiCapabilityDiscoveryTool('skill_run'), true)
  assert.equal(isPhiCapabilityDiscoveryTool('Wrapper'), true)
  assert.equal(isPhiCapabilityDiscoveryTool('mcp__ncbi_search'), true)
  assert.equal(isPhiCapabilityDiscoveryTool('SingleCell'), true)

  for (const nonCapabilityTool of [
    'check_environment',
    'env_diagnose',
    'env_build',
    'env_request',
    'env_setup_wsl',
    'download_file',
    'General'
  ]) {
    assert.equal(
      isPhiCapabilityDiscoveryTool(nonCapabilityTool),
      false,
      `${nonCapabilityTool} must NOT count as capability discovery`
    )
    assert.equal(
      isPhiEcosystemDiscoveryTool(nonCapabilityTool),
      true,
      `legacy isPhiEcosystemDiscoveryTool keeps backward compatibility for ${nonCapabilityTool}`
    )
  }

  const preRouted: PreRoutedCapabilityHint[] = [
    {
      type: 'skill',
      id: 'scrnaseq-qc',
      title: 'Single-cell RNA-seq QC skill',
      installed: true,
      action: 'read skill://scrnaseq-qc'
    }
  ]
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ getPreRoutedCapabilities: () => preRouted })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => [
      'bash',
      'eval',
      'capability_search',
      'check_environment',
      'download_file',
      'General',
      'Wrapper'
    ]
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({ prompt: 'Run scRNA-seq QC', systemPrompt: [] }, ctx)

  // Calling check_environment, download_file, and General must NOT set discoveredCapabilities
  for (const [id, name, args] of [
    ['env-1', 'check_environment', {}],
    ['dl-1', 'download_file', { url: 'https://example.org/a.gz' }],
    ['gen-1', 'General', { task: 'list files' }]
  ] as const) {
    await handlers.get('tool_execution_start')?.({ toolCallId: id, toolName: name, args }, ctx)
    await handlers.get('tool_result')?.(
      {
        toolCallId: id,
        toolName: name,
        input: args,
        content: [{ type: 'text', text: 'ok' }],
        isError: false
      },
      ctx
    )
  }

  // Exploratory eval is never blocked by lexical pre-routing
  assert.equal(
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'eval-allowed',
        toolName: 'eval',
        input: { lang: 'py', code: 'import scanpy' }
      },
      ctx
    ),
    undefined
  )

  // Pre-call gate still fires once when agent tries ad-hoc bash script for a pre-routed non-wrapper skill
  const gateBlock = (await handlers.get('tool_call')?.(
    {
      toolCallId: 'bash-gate-1',
      toolName: 'bash',
      input: { command: 'python run_scrna_qc.py' }
    },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(gateBlock?.block, true)
  assert.match(gateBlock?.reason ?? '', /\[installed\] skill: Single-cell RNA-seq QC skill/)

  // And after the one-shot gate, ad-hoc eval still receives the capability nudge in tool_result
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'eval-2', toolName: 'eval', args: { lang: 'py', code: 'print(1)' } },
    ctx
  )
  const nudgeRes = (await handlers.get('tool_result')?.(
    {
      toolCallId: 'eval-2',
      toolName: 'eval',
      input: { lang: 'py', code: 'print(1)' },
      content: [{ type: 'text', text: '1' }],
      isError: false
    },
    ctx
  )) as { additionalContext?: string } | undefined
  assert.match(nudgeRes?.additionalContext ?? '', /Capability & environment check/)
})

test('Bug B & P1 pre-call soft gate: ignores wrapper hints and eval, blocks non-wrapper bash once per run, resets on new run', async () => {
  let preRouted: PreRoutedCapabilityHint[] = [
    {
      type: 'wrapper',
      id: 'nf-core/rnaseq',
      title: 'Bulk RNA-seq',
      installed: true,
      action: 'delegate to Wrapper'
    },
    {
      type: 'skill',
      id: 'deseq2-analysis',
      title: 'DESeq2 Differential Expression',
      installed: false,
      action: 'call capability_search'
    },
    {
      type: 'mcp',
      id: 'ensembl',
      title: 'Ensembl REST',
      installed: true,
      action: 'use mcp__ensembl'
    },
    {
      type: 'plugin',
      id: 'diff-expr',
      title: 'Differential Expression Plugin',
      installed: true,
      action: 'delegate to DifferentialExpression'
    },
    {
      type: 'skill',
      id: 'extra-fourth',
      title: 'Should Not Appear Beyond Cap Of 3',
      installed: false,
      action: ''
    }
  ]

  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ getPreRoutedCapabilities: () => preRouted })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'eval', 'read', 'capability_search', 'Wrapper']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }

  // Run 1: non-ad-hoc bash command and eval are NOT blocked
  await handlers.get('before_agent_start')?.({ prompt: 'Run RNA-seq', systemPrompt: [] }, ctx)
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'ls-1', toolName: 'bash', input: { command: 'ls -la' } },
      ctx
    ),
    undefined
  )
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'eval-r1', toolName: 'eval', input: { lang: 'py', code: 'import pandas' } },
      ctx
    ),
    undefined,
    'eval must never be blocked by lexical pre-routing'
  )

  // First ad-hoc bash python call IS blocked once, excluding wrapper hints and listing at most 3 non-wrapper capabilities
  const block1 = (await handlers.get('tool_call')?.(
    { toolCallId: 'py-1', toolName: 'bash', input: { command: 'python run_de.py' } },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(block1?.block, true)
  assert.doesNotMatch(block1?.reason ?? '', /nf-core\/rnaseq/)
  assert.match(block1?.reason ?? '', /deseq2-analysis/)
  assert.match(block1?.reason ?? '', /ensembl/)
  assert.match(block1?.reason ?? '', /diff-expr/)
  assert.doesNotMatch(block1?.reason ?? '', /extra-fourth/)

  // Second ad-hoc call in the same run is NOT blocked
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'py-2', toolName: 'bash', input: { command: 'python run_de.py' } },
      ctx
    ),
    undefined
  )

  // Calling Wrapper marks discoveredCapabilities = true for Run 1
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'wrap-1', toolName: 'Wrapper', args: { task: 'run nf-core/rnaseq' } },
    ctx
  )

  // Run 2 (before_agent_start): resets BOTH discoveredCapabilities and preCallGateBlockedInRun!
  await handlers.get('before_agent_start')?.({ prompt: 'Second prompt', systemPrompt: [] }, ctx)
  const blockRun2 = (await handlers.get('tool_call')?.(
    { toolCallId: 'bash-r2', toolName: 'bash', input: { command: 'python analyze.py' } },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(blockRun2?.block, true, 'resetRun must reset discoveredCapabilities and gate flag')

  // Run 3: calling capability_search first skips the pre-call gate
  await handlers.get('before_agent_start')?.({ prompt: 'Third prompt', systemPrompt: [] }, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'cap-r3', toolName: 'capability_search', args: { query: 'rnaseq' } },
    ctx
  )
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'bash-r3', toolName: 'bash', input: { command: 'python analyze.py' } },
      ctx
    ),
    undefined,
    'gate must not fire after capability_search'
  )

  // Run 4: wrapper-only preRoutedCapabilities never blocks bash or eval
  preRouted = [
    {
      type: 'wrapper',
      id: 'nf-core/rnaseq',
      title: 'Bulk RNA-seq',
      installed: true,
      action: 'delegate to Wrapper'
    }
  ]
  await handlers.get('before_agent_start')?.({ prompt: 'Fourth prompt', systemPrompt: [] }, ctx)
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'bash-r4', toolName: 'bash', input: { command: 'python script.py' } },
      ctx
    ),
    undefined,
    'wrapper-only pre-routed hints must not block ad-hoc bash'
  )

  // Pure helper edge cases
  const uninstalledSkillOnly: PreRoutedCapabilityHint[] = [
    { type: 'skill', id: 'foo', title: 'Foo', installed: false, action: '' }
  ]
  assert.equal(
    preRoutedCapabilityBlockReason({
      toolName: 'bash',
      input: { command: 'python run.py' },
      activeTools: new Set(['bash', 'eval']),
      preRoutedCapabilities: uninstalledSkillOnly,
      discoveredCapabilities: false,
      preCallGateBlockedInRun: false
    }),
    undefined
  )
  const installedWrapperOnly: PreRoutedCapabilityHint[] = [
    { type: 'wrapper', id: 'bar', title: 'Bar', installed: true, action: 'delegate to Wrapper' }
  ]
  assert.equal(
    preRoutedCapabilityBlockReason({
      toolName: 'bash',
      input: { command: 'python run.py' },
      activeTools: new Set(['bash', 'eval', 'capability_search', 'Wrapper']),
      preRoutedCapabilities: installedWrapperOnly,
      discoveredCapabilities: false,
      preCallGateBlockedInRun: false
    }),
    undefined,
    'preRoutedCapabilityBlockReason must never block for wrapper hints'
  )
  const installedSkillOnly: PreRoutedCapabilityHint[] = [
    {
      type: 'skill',
      id: 'bar-skill',
      title: 'Bar Skill',
      installed: true,
      action: 'read skill://bar-skill'
    }
  ]
  assert.equal(
    preRoutedCapabilityBlockReason({
      toolName: 'eval',
      input: { code: '1+1' },
      activeTools: new Set(['bash', 'eval']),
      preRoutedCapabilities: installedSkillOnly,
      discoveredCapabilities: false,
      preCallGateBlockedInRun: false
    }),
    undefined,
    'preRoutedCapabilityBlockReason must never block eval'
  )
  assert.match(
    preRoutedCapabilityBlockReason({
      toolName: 'bash',
      input: { command: 'python run.py' },
      activeTools: new Set(['bash', 'eval']),
      preRoutedCapabilities: installedSkillOnly,
      discoveredCapabilities: false,
      preCallGateBlockedInRun: false
    }) ?? '',
    /\[installed\] skill: Bar Skill \(bar-skill\) -> read skill:\/\/bar-skill/
  )
})

test('extractEnvRequestPackageNames, extractBashCommandTerms, and extractMissingDependencyTerms parse terms accurately', () => {
  assert.deepEqual(
    extractEnvRequestPackageNames({
      packages: [
        'bioconda::blast>=2.15.0',
        'conda-forge::samtools =1.19',
        'fastqc!=0.11.9',
        'BLAST',
        ''
      ]
    }),
    ['blast', 'samtools', 'fastqc']
  )
  assert.deepEqual(extractEnvRequestPackageNames(null), [])

  // Strips heredoc bodies, skips utilities/env assignments/variables, keeps executables and which/command -v/type targets
  const bashScript = [
    'export PATH=/opt/bin:$PATH',
    "cat <<'EOF' > script.sh",
    'prokka --outdir out contigs.fa',
    'EOF',
    'FOO=bar env -u BAR sudo -u root nice -n 5 "/opt/blast/bin/blastn" -query q.fa | sort -u',
    'which update_blastdb.pl && command -v samtools fastqc; type bowtie2',
    '"$BLASTN" -version',
    '# comment mentioning spades',
    'ls -la && python3 analyze.py'
  ].join('\n')
  assert.deepEqual(extractBashCommandTerms(bashScript), [
    'blastn',
    'update_blastdb',
    'samtools',
    'fastqc',
    'bowtie2'
  ])

  assert.deepEqual(
    extractMissingDependencyTerms(
      [
        'bash: line 1: update_blastdb.pl: command not found',
        '/bin/sh: 1: samtools: not found',
        'zsh:1: command not found: blastp',
        "ModuleNotFoundError: No module named 'Bio.Seq'",
        'Error in library(DESeq2) : there is no package called ‘DESeq2’'
      ].join('\n')
    ),
    ['update_blastdb', 'blastp', 'samtools', 'bio.seq', 'bio', 'deseq2']
  )
})

test('midRunWrapperBlockReason and HarnessTracker enforce one-shot mid-run wrapper routing and missing-dep wrapper hints', async () => {
  const blastCatalogHint: PreRoutedCapabilityHint = {
    type: 'wrapper',
    id: 'blast',
    title: 'NCBI BLAST+',
    installed: false,
    action: 'call capability_search(query="blast") then capability_install'
  }
  const samtoolsInstalledHint: PreRoutedCapabilityHint = {
    type: 'wrapper',
    id: 'samtools',
    title: 'SAMtools',
    installed: true,
    action: 'delegate to Wrapper (wrapper id: samtools)'
  }

  // midRunWrapperBlockReason returns undefined if no discovery/Wrapper tool and nothing installed
  assert.equal(
    midRunWrapperBlockReason({
      source: 'bash',
      matchedCapabilities: [blastCatalogHint],
      activeTools: new Set(['bash', 'eval'])
    }),
    undefined
  )
  assert.match(
    midRunWrapperBlockReason({
      source: 'env_request',
      matchedCapabilities: [blastCatalogHint],
      activeTools: new Set(['env_request', 'capability_search'])
    }) ?? '',
    /capability_search[\s\S]*retry this tool call to proceed/i
  )

  const matchCapabilitiesForTerms = (terms: readonly string[]): PreRoutedCapabilityHint[] => {
    const out: PreRoutedCapabilityHint[] = []
    if (terms.some((t) => ['blast', 'blastn', 'makeblastdb', 'update_blastdb'].includes(t))) {
      out.push(blastCatalogHint)
    }
    if (terms.includes('samtools')) {
      out.push(samtoolsInstalledHint)
    }
    return out
  }

  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ matchCapabilitiesForTerms })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => [
      'bash',
      'eval',
      'env_request',
      'capability_search',
      'capability_install',
      'Wrapper'
    ]
  } as never)
  const mainCtx = { agent: { kind: 'main' as const } }
  const specialistCtx = { agent: { kind: 'specialist' as const } }

  // Run 1: env_request for bioconda::blast is blocked once, then allowed on retry
  await handlers.get('before_agent_start')?.(
    { prompt: 'Identify bacteria', systemPrompt: [] },
    mainCtx
  )
  const envBlock1 = (await handlers.get('tool_call')?.(
    {
      toolCallId: 'env-1',
      toolName: 'env_request',
      input: { packages: ['bioconda::blast>=2.14'] }
    },
    mainCtx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(envBlock1?.block, true)
  assert.match(envBlock1?.reason ?? '', /NCBI BLAST\+ \(blast\)/)

  // Retry succeeds because 'blast' was recorded in nudgedWrapperIds
  assert.equal(
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'env-2',
        toolName: 'env_request',
        input: { packages: ['bioconda::blast>=2.14'] }
      },
      mainCtx
    ),
    undefined
  )

  // Another subcommand of already-nudged 'blast' in bash is also NOT blocked again
  assert.equal(
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'bash-blast-1',
        toolName: 'bash',
        input: { command: 'makeblastdb -in ref.fa' }
      },
      mainCtx
    ),
    undefined
  )

  // Un-nudged wrapper 'samtools' in bash IS blocked once, then allowed on retry
  const samBlock = (await handlers.get('tool_call')?.(
    { toolCallId: 'bash-sam-1', toolName: 'bash', input: { command: 'samtools view a.bam' } },
    mainCtx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(samBlock?.block, true)
  assert.match(samBlock?.reason ?? '', /delegate to Wrapper \(wrapper id: samtools\)/)
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'bash-sam-2', toolName: 'bash', input: { command: 'samtools view a.bam' } },
      mainCtx
    ),
    undefined
  )

  // Missing dependency in tool_result includes matched Phi Wrapper(s)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'bash-miss-1', toolName: 'bash', args: { command: 'blastn -version' } },
    mainCtx
  )
  const missRes = (await handlers.get('tool_result')?.(
    {
      toolCallId: 'bash-miss-1',
      toolName: 'bash',
      input: { command: 'blastn -version' },
      content: [{ type: 'text', text: 'bash: blastn: command not found' }],
      isError: true
    },
    mainCtx
  )) as { additionalContext?: string } | undefined
  assert.match(
    missRes?.additionalContext ?? '',
    /Matched official Phi Wrapper\(s\):[\s\S]*NCBI BLAST\+ \(blast\)/
  )

  // Run 2: before_agent_start resets state; capability_search('blastn') suppresses blast/makeblastdb gating
  await handlers.get('before_agent_start')?.({ prompt: 'Run 2', systemPrompt: [] }, mainCtx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'cs-1', toolName: 'capability_search', args: { query: 'blastn' } },
    mainCtx
  )
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'bash-r2', toolName: 'bash', input: { command: 'makeblastdb -in a.fa' } },
      mainCtx
    ),
    undefined
  )

  // Run 3: unrelated capability_install must NOT suppress blast wrapper gating;
  // Wrapper delegation mentioning blast DOES suppress subsequent blast gating.
  await handlers.get('before_agent_start')?.({ prompt: 'Run 3', systemPrompt: [] }, mainCtx)
  await handlers.get('tool_execution_start')?.(
    {
      toolCallId: 'install-pubmed',
      toolName: 'capability_install',
      args: { candidateId: 'cand-pubmed', reason: 'Need pubmed connector' }
    },
    mainCtx
  )
  const blastAfterUnrelatedInstall = (await handlers.get('tool_call')?.(
    { toolCallId: 'env-r3-blast', toolName: 'env_request', input: { packages: ['blast'] } },
    mainCtx
  )) as { block?: boolean } | undefined
  assert.equal(blastAfterUnrelatedInstall?.block, true)

  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'wrap-r3', toolName: 'Wrapper', args: { task: 'run samtools view on a.bam' } },
    mainCtx
  )
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'env-r3', toolName: 'env_request', input: { packages: ['samtools'] } },
      mainCtx
    ),
    undefined
  )

  // Run 4: specialist context is never blocked
  await handlers.get('before_agent_start')?.({ prompt: 'Run 4', systemPrompt: [] }, mainCtx)
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'spec-bash', toolName: 'bash', input: { command: 'blastn -version' } },
      specialistCtx
    ),
    undefined
  )

  // Direct unit check on inspectToolResultGuidance with matchedMissingCapabilities
  const directGuidance = inspectToolResultGuidance({
    toolName: 'bash',
    args: { command: 'blastn' },
    resultText: 'blastn: command not found',
    isError: true,
    durationMs: 100,
    activeTools: new Set(['bash', 'capability_search', 'env_request']),
    discoveredCapabilitiesOrEnv: true,
    adHocExecutionCount: 1,
    capabilityNudgeCount: 0,
    matchedMissingCapabilities: [blastCatalogHint]
  })
  assert.match(directGuidance.guidance ?? '', /Matched official Phi Wrapper\(s\):[\s\S]*blast/)

  // Adversarial regression: timeout flags before duration, bash -c, and $VAR/bin/<tool> basenames
  assert.deepEqual(
    extractBashCommandTerms(
      [
        'timeout -s KILL 30 blastn -query q.fa',
        'bash -ce "makeblastdb -in ref.fa -dbtype nucl"',
        '"$CONDA_PREFIX/bin/samtools" view a.bam',
        '"$DYNAMIC_TOOL" --version'
      ].join('\n')
    ),
    ['blastn', 'makeblastdb', 'samtools']
  )

  // Adversarial regression: midRunWrapperBlockReason filters to actionable active tools only
  assert.equal(
    midRunWrapperBlockReason({
      source: 'bash',
      matchedCapabilities: [blastCatalogHint],
      activeTools: new Set(['bash', 'Wrapper'])
    }),
    undefined,
    'uninstalled wrapper must not block when capability_search is inactive'
  )
  assert.equal(
    midRunWrapperBlockReason({
      source: 'bash',
      matchedCapabilities: [samtoolsInstalledHint],
      activeTools: new Set(['bash', 'capability_search'])
    }),
    undefined,
    'installed wrapper must not block when Wrapper is inactive'
  )

  // Adversarial regression: /bin/sh: 1: blastn: not found triggers wrapper hint
  await handlers.get('before_agent_start')?.({ prompt: 'Run dash test', systemPrompt: [] }, mainCtx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'dash-miss-1', toolName: 'bash', args: { command: 'blastn -version' } },
    mainCtx
  )
  const dashMiss = (await handlers.get('tool_result')?.(
    {
      toolCallId: 'dash-miss-1',
      toolName: 'bash',
      input: { command: 'blastn -version' },
      content: [{ type: 'text', text: '/bin/sh: 1: blastn: not found' }],
      isError: true
    },
    mainCtx
  )) as { additionalContext?: string } | undefined
  assert.match(dashMiss?.additionalContext ?? '', /Matched official Phi Wrapper\(s\):[\s\S]*blast/)

  // Adversarial regression: CJK capability_search returning candidate id "blast" suppresses later blast gate
  await handlers.get('before_agent_start')?.(
    { prompt: 'Run CJK search', systemPrompt: [] },
    mainCtx
  )
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'cs-cjk', toolName: 'capability_search', args: { query: '菌种鉴定' } },
    mainCtx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'cs-cjk',
      toolName: 'capability_search',
      input: { query: '菌种鉴定' },
      content: [
        { type: 'text', text: JSON.stringify({ candidates: [{ id: 'blast', type: 'wrapper' }] }) }
      ],
      isError: false
    },
    mainCtx
  )
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'env-after-cjk', toolName: 'env_request', input: { packages: ['blast'] } },
      mainCtx
    ),
    undefined
  )

  // Adversarial regression: no double-block when pre-routed capability gate already nudged the same wrapper
  const dualHandlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({
    getPreRoutedCapabilities: () => [blastCatalogHint],
    matchCapabilitiesForTerms
  })({
    on: (name: string, handler: AnyHandler) => dualHandlers.set(name, handler),
    getActiveTools: () => ['bash', 'env_request', 'capability_search', 'Wrapper']
  } as never)
  await dualHandlers.get('before_agent_start')?.({ prompt: '16S', systemPrompt: [] }, mainCtx)
  const firstDual = (await dualHandlers.get('tool_call')?.(
    { toolCallId: 'dual-1', toolName: 'bash', input: { command: 'blastn -version\necho ok' } },
    mainCtx
  )) as { block?: boolean } | undefined
  assert.equal(firstDual?.block, true)
  const secondDual = await dualHandlers.get('tool_call')?.(
    { toolCallId: 'dual-2', toolName: 'bash', input: { command: 'blastn -version\necho ok' } },
    mainCtx
  )
  assert.equal(secondDual, undefined, 'same wrapper must not double-block after pre-routed gate')
})

test('activeWrapperOverlapBlockReason prevents same-target/same-tool parallelism while preserving independent parallel work', async () => {
  const activeRun: ActiveWrapperRunInfo = {
    id: 'run_7',
    task: 'Run nf-core/modules/fastqc on data/reads.fq.gz and write outputs under results/fastqc_qc'
  }
  const targets = extractActiveWrapperTargets(activeRun)
  assert.deepEqual(targets.outDirs, ['results/fastqc_qc'])
  assert.ok(targets.toolTerms.includes('fastqc'))
  assert.ok(targets.toolTerms.includes('nf-core/modules/fastqc'))

  // Broad single-segment directories like `.` or `results` are NOT extracted
  const broad = extractActiveWrapperTargets({
    id: 'run_broad',
    task: 'Run alignment with --outdir results and save to .'
  })
  assert.deepEqual(broad.outDirs, [])

  // Case 1: output directory collisions are blocked for write, download_file, writing bash, and writing eval
  const writeHit = activeWrapperOverlapBlockReason({
    toolName: 'write',
    args: { path: 'results/fastqc_qc/summary.tsv', content: 'x' },
    activeWrapperRuns: [activeRun],
    alreadyWarnedRunIds: new Set()
  })
  assert.equal(writeHit?.runId, 'run_7')
  assert.match(writeHit?.reason ?? '', /agent_stop\(id="run_7"\)/)

  const downloadHit = activeWrapperOverlapBlockReason({
    toolName: 'download_file',
    args: { url: 'https://example.org/x.gz', outputPath: '/work/proj/results/fastqc_qc/x.gz' },
    activeWrapperRuns: [activeRun],
    alreadyWarnedRunIds: new Set()
  })
  assert.equal(downloadHit?.runId, 'run_7')

  const bashWriteHit = activeWrapperOverlapBlockReason({
    toolName: 'bash',
    args: { command: 'python gen.py --out results/fastqc_qc/report.html' },
    activeWrapperRuns: [activeRun],
    alreadyWarnedRunIds: new Set()
  })
  assert.equal(bashWriteHit?.runId, 'run_7')

  const evalWriteHit = activeWrapperOverlapBlockReason({
    toolName: 'eval',
    args: { lang: 'py', code: "df.to_csv('results/fastqc_qc/metrics.csv')" },
    activeWrapperRuns: [activeRun],
    alreadyWarnedRunIds: new Set()
  })
  assert.equal(evalWriteHit?.runId, 'run_7')

  // Case 2: same tool family in bash / env_request is blocked
  const bashToolHit = activeWrapperOverlapBlockReason({
    toolName: 'bash',
    args: { command: 'fastqc data/reads.fq.gz -o results/other_dir' },
    activeWrapperRuns: [activeRun],
    alreadyWarnedRunIds: new Set()
  })
  assert.equal(bashToolHit?.runId, 'run_7')

  const envToolHit = activeWrapperOverlapBlockReason({
    toolName: 'env_request',
    args: { packages: ['bioconda::fastqc>=0.12'] },
    activeWrapperRuns: [activeRun],
    alreadyWarnedRunIds: new Set()
  })
  assert.equal(envToolHit?.runId, 'run_7')

  // True independent parallelism is ALWAYS preserved: unrelated eval, bash, download_file, write, and read-only checks
  for (const [toolName, args] of [
    ['eval', { lang: 'py', code: "import pandas as pd\ndf = pd.read_csv('data/metadata.csv')" }],
    ['eval', { lang: 'py', code: "df.to_csv('results/clinical_summary/table.csv')" }],
    ['bash', { command: 'samtools flagstat data/sample.bam' }],
    ['bash', { command: 'ls -la results/fastqc_qc' }],
    ['download_file', { url: 'https://example.org/clinical.tsv', outputPath: 'data/clinical.tsv' }],
    ['write', { path: 'results/other_step/notes.md', content: 'independent work' }]
  ] as const) {
    assert.equal(
      activeWrapperOverlapBlockReason({
        toolName,
        args,
        activeWrapperRuns: [activeRun],
        alreadyWarnedRunIds: new Set()
      }),
      undefined,
      `independent ${toolName} call must remain allowed while Wrapper runs`
    )
  }

  // Integration via HarnessTracker: combines research_question snapshot with recorded Wrapper task, blocks once per runId, clears when stopped
  let activeRuns: ActiveWrapperRunInfo[] = []
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ getActiveWrapperRuns: () => activeRuns })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'eval', 'write', 'download_file', 'Wrapper', 'agent_stop']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.(
    { prompt: 'Run QC and analyze metadata', systemPrompt: [] },
    ctx
  )

  await handlers.get('tool_execution_start')?.(
    {
      toolCallId: 'wrap-start-1',
      toolName: 'Wrapper',
      args: {
        task: 'Run nf-core/modules/fastqc with --outdir results/fastqc_out',
        research_question: 'Assess read quality',
        background: true
      }
    },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'wrap-start-1',
      toolName: 'Wrapper',
      input: {
        task: 'Run nf-core/modules/fastqc with --outdir results/fastqc_out',
        research_question: 'Assess read quality',
        background: true
      },
      content: [
        { type: 'text', text: 'Started the Wrapper agent in the background as run run_9.' }
      ],
      details: { kind: 'agent_started', agent: 'Wrapper', runId: 'run_9' },
      isError: false
    },
    ctx
  )
  // Snapshot from AgentRunRegistry only has research_question in `task`
  activeRuns = [{ id: 'run_9', task: 'Assess read quality' }]

  // Independent eval succeeds
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'indep-eval', toolName: 'eval', input: { lang: 'py', code: 'print(42)' } },
      ctx
    ),
    undefined
  )

  // Overlapping write into results/fastqc_out is blocked once, then allowed on retry (no infinite loop)
  const blockedOnce = (await handlers.get('tool_call')?.(
    {
      toolCallId: 'dup-write-1',
      toolName: 'write',
      input: { path: 'results/fastqc_out/manual.tsv', content: 'dup' }
    },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(blockedOnce?.block, true)
  assert.match(blockedOnce?.reason ?? '', /run_9[\s\S]*agent_stop\(id="run_9"\)/)

  assert.equal(
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'dup-write-2',
        toolName: 'write',
        input: { path: 'results/fastqc_out/manual.tsv', content: 'dup' }
      },
      ctx
    ),
    undefined,
    'overlap guard must be one-shot per active runId'
  )

  // Clearing activeRuns immediately stops any further overlap checks on a new turn
  activeRuns = []
  await handlers.get('before_agent_start')?.({ prompt: 'Next turn', systemPrompt: [] }, ctx)
  assert.equal(
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'after-stop',
        toolName: 'write',
        input: { path: 'results/fastqc_out/final.tsv', content: 'ok' }
      },
      ctx
    ),
    undefined
  )
})

test('inspectOrphanWrapperOnStop emits one-shot reminder when finishing with active Wrapper run and skips when waiting', async () => {
  const activeRuns: ActiveWrapperRunInfo[] = [
    { id: 'run_12', task: 'Run nf-core/modules/star --outdir results/star' }
  ]

  // Unit check: skips when mentioning run id or waiting/background wording
  assert.deepEqual(
    inspectOrphanWrapperOnStop({
      text: 'Wrapper run run_12 is in progress; I will summarize once it finishes.',
      hasToolCalls: false,
      awaitingUserOrBackground: false,
      signalAborted: false,
      orphanWrapperNoticeSent: false,
      consecutiveContinuations: 0,
      totalContinuations: 0,
      activeWrapperRuns: activeRuns
    }),
    { continue: false }
  )
  assert.deepEqual(
    inspectOrphanWrapperOnStop({
      text: '任务正在后台运行，完成后我会继续处理。',
      hasToolCalls: false,
      awaitingUserOrBackground: false,
      signalAborted: false,
      orphanWrapperNoticeSent: false,
      consecutiveContinuations: 0,
      totalContinuations: 0,
      activeWrapperRuns: activeRuns
    }),
    { continue: false }
  )

  // Integration check via HarnessTracker
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ getActiveWrapperRuns: () => activeRuns })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['eval', 'Wrapper', 'agent_stop']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({ prompt: 'Compute summary', systemPrompt: [] }, ctx)

  // Start background Wrapper, then run an eval that clears awaitingUserOrBackground
  await handlers.get('tool_execution_start')?.(
    {
      toolCallId: 'w-1',
      toolName: 'Wrapper',
      args: { task: activeRuns[0].task, background: true }
    },
    ctx
  )
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'e-1', toolName: 'eval', args: { lang: 'py', code: 'print("done")' } },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'e-1',
      toolName: 'eval',
      input: { lang: 'py', code: 'print("done")' },
      content: [{ type: 'text', text: 'done' }],
      isError: false
    },
    ctx
  )

  const completeWithoutMention = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Here is the complete final summary of the dataset.' }]
  }
  const firstStop = (await handlers.get('session_stop')?.(
    {
      messages: [completeWithoutMention],
      last_assistant_message: completeWithoutMention,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(firstStop?.continue, true)
  assert.match(firstStop?.additionalContext ?? '', /run_12[\s\S]*agent_stop/)

  // One-shot: does not loop on second stop
  const secondStop = await handlers.get('session_stop')?.(
    {
      messages: [completeWithoutMention],
      last_assistant_message: completeWithoutMention,
      signal: new AbortController().signal
    },
    ctx
  )
  assert.equal(secondStop, undefined, 'orphan wrapper reminder must not loop')
})

test('activeWrapperOverlapBlockReason catches compound bash writes and package-style wrapper ids, and HarnessTracker falls back to text runId', async () => {
  // Compound bash command starting with ls but writing to outDir must still be caught
  const compoundHit = activeWrapperOverlapBlockReason({
    toolName: 'bash',
    args: { command: 'ls -la && python3 overwrite.py --out results/annotation/gene_map.tsv' },
    activeWrapperRuns: [
      { id: 'run_21', task: 'Run local/modules/reference-genome-fetch --outdir results/annotation' }
    ],
    alreadyWarnedRunIds: new Set()
  })
  assert.equal(compoundHit?.runId, 'run_21')

  // Package-style wrapper ID (module-nf-core-blast-blastn) resolves tool family `blast`
  const pkgIdHit = activeWrapperOverlapBlockReason({
    toolName: 'bash',
    args: { command: 'blastn -query q.fa -db nt' },
    activeWrapperRuns: [{ id: 'run_22', task: 'Run module-nf-core-blast-blastn on q.fa' }],
    alreadyWarnedRunIds: new Set()
  })
  assert.equal(pkgIdHit?.runId, 'run_22')

  // HarnessTracker recovers delegated task from text-only Wrapper result when `details` is omitted
  const activeRuns: ActiveWrapperRunInfo[] = [
    { id: 'run_23', task: 'What bacteria is in sample 1?' }
  ]
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ getActiveWrapperRuns: () => activeRuns })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'Wrapper', 'agent_stop']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({ prompt: 'Identify bacteria', systemPrompt: [] }, ctx)
  await handlers.get('tool_execution_start')?.(
    {
      toolCallId: 'w-text-only',
      toolName: 'Wrapper',
      args: { task: 'Run module-nf-core-blast-blastn --outdir results/blast_out', background: true }
    },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'w-text-only',
      toolName: 'Wrapper',
      input: {
        task: 'Run module-nf-core-blast-blastn --outdir results/blast_out',
        background: true
      },
      content: [
        { type: 'text', text: 'Started the Wrapper agent in the background as run run_23.' }
      ],
      isError: false
    },
    ctx
  )
  const textFallbackBlock = (await handlers.get('tool_call')?.(
    {
      toolCallId: 'b-text-only',
      toolName: 'bash',
      input: { command: 'blastn -query a.fa -db nt' }
    },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(textFallbackBlock?.block, true)
  assert.match(textFallbackBlock?.reason ?? '', /run_23/)
})

test('generalized single-writer guard protects active non-Wrapper background subagent directories with zero false positives', () => {
  // 1. GSE151309-style task listing sibling FASTQ files promotes shared 2-segment root `data/fastq`
  const fastqRun: ActiveWrapperRunInfo = {
    id: 'run_41',
    agentName: 'General',
    task:
      'Bring all 10 FASTQ files to dense-complete status (read accessions from data/meta/accessions.tsv; do NOT touch data/references/hg38.fa).\n' +
      'Files:\n' +
      '- data/fastq/SRR11858773/SRR11858773_1.fastq.gz\n' +
      '- data/fastq/SRR11858773/SRR11858773_2.fastq.gz\n' +
      '- data/fastq/SRR11858774/SRR11858774_1.fastq.gz\n' +
      '- data/fastq/SRR11858774/SRR11858774_2.fastq.gz'
  }
  const fastqTargets = extractActiveWrapperTargets(fastqRun)
  assert.ok(fastqTargets.outDirs.includes('data/fastq'))
  assert.ok(fastqTargets.outDirs.includes('data/fastq/srr11858773'))
  assert.ok(fastqTargets.outDirs.includes('data/fastq/srr11858774'))
  assert.ok(!fastqTargets.outDirs.includes('data/meta'))
  assert.ok(!fastqTargets.outDirs.includes('data/references'))
  assert.ok(!fastqTargets.outDirs.includes('data'))

  // 2. Download + status file clause extracts both directory root and file's parent directory
  const downloadRun: ActiveWrapperRunInfo = {
    id: 'run_42',
    agentName: 'Agent',
    task: 'Download files into data/fastq and write status to results/upstream/prefetch_status.json (do NOT touch data/references; read data/samples.tsv)'
  }
  const downloadTargets = extractActiveWrapperTargets(downloadRun)
  assert.deepEqual(downloadTargets.outDirs, ['data/fastq', 'results/upstream'])

  // 3. Single-subdirectory file list locks that subdirectory without locking unrelated siblings
  const singleSampleTargets = extractActiveWrapperTargets({
    id: 'run_43',
    agentName: 'General',
    task: 'Bring FASTQ files to dense-complete status. Files: - data/fastq/SRR11858773/SRR11858773_1.fastq.gz'
  })
  assert.deepEqual(singleSampleTargets.outDirs, ['data/fastq/srr11858773'])

  // 4. Negated, read-only, URL, source-bridge, and broad single-segment paths are NEVER extracted
  for (const task of [
    'Do NOT touch data/references and do NOT modify data/references/hg38.fa',
    'Read data/samples.tsv and inspect data/fastq/SRR11858773/SRR11858773_1.fastq.gz',
    'Generate a summary of files in data/raw and produce a plot for samples in data/qc',
    'Download files into data and write outputs to results',
    'Check integrity of:\n- data/fastq/SRR11858773/SRR11858773_1.fastq.gz\n- data/fastq/SRR11858774/SRR11858774_1.fastq.gz'
  ]) {
    const res = extractActiveWrapperTargets({ id: 'run_ro', agentName: 'General', task })
    assert.deepEqual(res.outDirs, [], `must not claim owned dirs for task: ${task}`)
  }

  const urlAndSourceTargets = extractActiveWrapperTargets({
    id: 'run_44',
    agentName: 'General',
    task:
      'Download FASTQ files listed in data/meta/manifest.tsv from https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/073/SRR11858773/SRR11858773_1.fastq.gz into data/fastq\n' +
      'Do NOT touch:\n' +
      '- data/references/hg38.fa\n' +
      'Read-only inputs:\n' +
      '- data/raw/existing.fastq.gz'
  })
  assert.deepEqual(urlAndSourceTargets.outDirs, ['data/fastq'])

  // 5. Concurrent main-agent mutations on `data/fastq` are blocked across bash, write, edit, download_file, and eval
  for (const [toolName, args] of [
    ['bash', { command: 'curl -sL https://example.org/a.fq.gz > data/fastq/SRR11858775/a.fq.gz' }],
    ['bash', { command: 'curl -sL https://example.org/a.fq.gz >data/fastq/a.fq.gz' }],
    ['bash', { command: `python3 -c "open('data/fastq/x','w').write('hi')"` }],
    ['bash', { command: 'find data/fastq -name "*.part" -delete' }],
    ['write', { path: 'data/fastq/foo', content: 'conflict' }],
    ['edit', { path: 'data/fastq/foo', oldText: 'a', newText: 'b' }],
    ['edit', { edits: [{ path: 'data/fastq/SRR11858773/status.json' }] }],
    ['download_file', { url: 'https://example.org/a.fq.gz', outputPath: 'data/fastq/a.fq.gz' }],
    ['eval', { lang: 'py', code: "with open('data/fastq/x.txt', 'w') as f: f.write('1')" }],
    ['eval', { lang: 'py', code: "import os\nos.remove('data/fastq/stale.fq.gz')" }]
  ] as const) {
    const blocked = activeWrapperOverlapBlockReason({
      toolName,
      args,
      activeWrapperRuns: [fastqRun],
      alreadyWarnedRunIds: new Set()
    })
    assert.equal(blocked?.runId, 'run_41', `expected ${toolName} mutation on data/fastq to block`)
    assert.match(blocked?.reason ?? '', /General subagent `run_41`/)
    assert.match(blocked?.reason ?? '', /agent_steer\(id="run_41"/)
    assert.match(blocked?.reason ?? '', /agent_stop\(id="run_41"\)/)
    assert.doesNotMatch(blocked?.reason ?? '', /active Wrapper run/)
  }

  // 6. Read-only inspections of `data/fastq` are NEVER blocked
  for (const command of [
    'ls -la data/fastq',
    'stat data/fastq/SRR11858773/SRR11858773_1.fastq.gz',
    'cat data/fastq/status.txt',
    'head -n 5 data/fastq/status.txt',
    'tail -n 20 data/fastq/status.txt',
    'wc -l data/fastq/status.txt',
    'du -sh data/fastq',
    'find data/fastq -name "*.fastq.gz"',
    'grep SRR11858773 data/fastq/status.txt',
    'grep -E "SRR11858773|SRR11858774" data/fastq/status.txt',
    'grep "size > 0" data/fastq/status.txt',
    'pgrep -af data/fastq',
    'ps aux | grep data/fastq'
  ]) {
    assert.equal(
      activeWrapperOverlapBlockReason({
        toolName: 'bash',
        args: { command },
        activeWrapperRuns: [fastqRun],
        alreadyWarnedRunIds: new Set()
      }),
      undefined,
      `read-only bash command must not be blocked: ${command}`
    )
  }

  assert.equal(
    activeWrapperOverlapBlockReason({
      toolName: 'eval',
      args: { lang: 'py', code: "import os\nprint(sorted(os.listdir('data/fastq')))" },
      activeWrapperRuns: [fastqRun],
      alreadyWarnedRunIds: new Set()
    }),
    undefined
  )

  // 7. Non-overlapping writes and unrelated tool-family commands are NEVER blocked for non-Wrapper subagents
  const generalMentioningTool: ActiveWrapperRunInfo = {
    id: 'run_45',
    agentName: 'General',
    task: 'Download FASTQ files into data/fastq (we will run fastqc after download finishes)'
  }
  for (const [toolName, args] of [
    ['write', { path: 'scripts/analyze.py', content: 'print(1)' }],
    ['write', { path: 'results/reports/summary.md', content: '# Summary' }],
    ['edit', { path: 'scripts/analyze.py', oldText: '1', newText: '2' }],
    ['bash', { command: 'python3 scripts/analyze.py --out results/reports/summary.md' }],
    ['bash', { command: 'fastqc data/other/sample.fq.gz -o results/other_qc' }]
  ] as const) {
    assert.equal(
      activeWrapperOverlapBlockReason({
        toolName,
        args,
        activeWrapperRuns: [fastqRun, generalMentioningTool],
        alreadyWarnedRunIds: new Set()
      }),
      undefined,
      `non-overlapping ${toolName} must remain allowed`
    )
  }
})

test('execution harness guards non-Wrapper background subagents once per run and generalizes orphan stop checks to all active subagents', async () => {
  let activeRuns: ActiveWrapperRunInfo[] = []
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ getActiveWrapperRuns: () => activeRuns })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => [
      'bash',
      'edit',
      'write',
      'General',
      'Wrapper',
      'agent_steer',
      'agent_stop'
    ]
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.(
    { prompt: 'Download GSE151309 FASTQs and prepare scripts', systemPrompt: [] },
    ctx
  )

  const delegatedTask =
    'Download files into data/fastq and write status to results/upstream/prefetch_status.json'
  await handlers.get('tool_execution_start')?.(
    {
      toolCallId: 'gen-start-1',
      toolName: 'General',
      args: {
        task: delegatedTask,
        research_question: 'Fetch GSE151309 FASTQ files',
        background: true
      }
    },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'gen-start-1',
      toolName: 'General',
      input: {
        task: delegatedTask,
        research_question: 'Fetch GSE151309 FASTQ files',
        background: true
      },
      content: [
        { type: 'text', text: 'Started ψ (Psi, General) in the background as run run_51.' }
      ],
      details: { kind: 'agent_started', agent: 'Psi', runId: 'run_51' },
      isError: false
    },
    ctx
  )
  // Simulate AgentRunRegistry storing only research_question in `task` while passing `agentName: 'General'`
  activeRuns = [{ id: 'run_51', task: 'Fetch GSE151309 FASTQ files', agentName: 'General' }]

  // Concurrent edit on owned directory is blocked once (legacy mode without writeLeases)
  const firstEditBlock = (await handlers.get('tool_call')?.(
    {
      toolCallId: 'edit-conflict-1',
      toolName: 'edit',
      input: { path: 'results/upstream/prefetch_status.json', oldText: 'a', newText: 'b' }
    },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(firstEditBlock?.block, true)
  assert.match(firstEditBlock?.reason ?? '', /General subagent `run_51`/)
  assert.match(firstEditBlock?.reason ?? '', /results\/upstream/)
  assert.match(firstEditBlock?.reason ?? '', /agent_steer\(id="run_51"/)

  // One-shot per active runId in legacy mode: second attempt is not re-blocked
  assert.equal(
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'edit-conflict-2',
        toolName: 'edit',
        input: { path: 'results/upstream/prefetch_status.json', oldText: 'a', newText: 'b' }
      },
      ctx
    ),
    undefined
  )

  // Clear awaitingUserOrBackground with an unrelated read-only tool call
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'ls-ro', toolName: 'bash', args: { command: 'ls -la data/fastq' } },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'ls-ro',
      toolName: 'bash',
      input: { command: 'ls -la data/fastq' },
      content: [{ type: 'text', text: 'SRR11858773' }],
      isError: false
    },
    ctx
  )

  // Active General run DOES trigger generalized orphan stop reminder when omitted from reply
  const finalMsg = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'I prepared the downstream analysis script.' }]
  }
  const generalOrphanStop = (await handlers.get('session_stop')?.(
    {
      messages: [finalMsg],
      last_assistant_message: finalMsg,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(generalOrphanStop?.continue, true)
  assert.match(generalOrphanStop?.additionalContext ?? '', /run_51[\s\S]*General[\s\S]*agent_stop/)

  // One-shot per prompt: second stop in the same turn does not loop
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [finalMsg],
        last_assistant_message: finalMsg,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined
  )

  // Fresh turn with both active General and Wrapper runs names BOTH in the orphan stop reminder
  await handlers.get('before_agent_start')?.({ prompt: 'Follow-up turn', systemPrompt: [] }, ctx)
  activeRuns = [
    { id: 'run_51', task: 'Fetch GSE151309 FASTQ files', agentName: 'General' },
    {
      id: 'run_52',
      task: 'Run nf-core/modules/fastqc --outdir results/fastqc',
      agentName: 'Wrapper'
    }
  ]
  const combinedOrphanStop = (await handlers.get('session_stop')?.(
    {
      messages: [finalMsg],
      last_assistant_message: finalMsg,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(combinedOrphanStop?.continue, true)
  assert.match(combinedOrphanStop?.additionalContext ?? '', /run_51[\s\S]*General/)
  assert.match(combinedOrphanStop?.additionalContext ?? '', /run_52/)
})

test('cross-turn session_stop honors active background runs without unbacked_background_claim false positive', async () => {
  let activeRuns: ActiveWrapperRunInfo[] = [
    { id: 'run_71', task: 'Download cohort FASTQs', agentName: 'General' }
  ]
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ getActiveWrapperRuns: () => activeRuns })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'General', 'agent_status', 'agent_stop']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }

  // Follow-up turn starts fresh (backgroundJobStarted reset to false), while run_71 is still active
  await handlers.get('before_agent_start')?.({ prompt: '现在进度如何？', systemPrompt: [] }, ctx)
  const zhWaitingMsg = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Ψ（run_71）正在后台运行，完成后会自动汇报。' }]
  }
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [zhWaitingMsg],
        last_assistant_message: zhWaitingMsg,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined,
    'active background run from prior turn must satisfy backgroundJobStarted'
  )

  const enWaitingMsg = {
    role: 'assistant',
    stopReason: 'stop',
    content: [
      { type: 'text', text: 'Run run_71 is running in the background; I will continue when done.' }
    ]
  }
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [enWaitingMsg],
        last_assistant_message: enWaitingMsg,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined
  )

  // Once no background run is active, claiming background execution without launching one still triggers continuation
  activeRuns = []
  await handlers.get('before_agent_start')?.({ prompt: '开始新任务', systemPrompt: [] }, ctx)
  const unbackedStop = (await handlers.get('session_stop')?.(
    {
      messages: [zhWaitingMsg],
      last_assistant_message: zhWaitingMsg,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(unbackedStop?.continue, true)
  assert.match(unbackedStop?.additionalContext ?? '', /no background delegation/i)
})

test('execution harness wired with WriteLeaseStore enforces persistent Hard Leases and steer-coordinated Soft Leases', async () => {
  const writeLeases = new WriteLeaseStore()
  writeLeases.registerRun({
    runId: 'run_hard',
    agentName: 'General',
    displayName: 'Psi',
    task: 'Download cohort A FASTQs',
    explicitWritePaths: ['data/hard_dir']
  })
  writeLeases.registerRun({
    runId: 'run_soft',
    agentName: 'General',
    displayName: 'Gamma',
    task: 'Download cohort B files into data/soft_dir'
  })

  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ writeLeases })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['write', 'edit', 'agent_steer', 'agent_stop']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({ prompt: 'Coordinate work', systemPrompt: [] }, ctx)

  // Hard Lease blocks 1st and 2nd attempts persistently, even after agent_steer
  for (const id of ['hard-1', 'hard-2']) {
    const blocked = (await handlers.get('tool_call')?.(
      { toolCallId: id, toolName: 'write', input: { path: 'data/hard_dir/a.txt', content: 'x' } },
      ctx
    )) as { block?: boolean; reason?: string } | undefined
    assert.equal(blocked?.block, true)
    assert.match(blocked?.reason ?? '', /exclusive write lease[\s\S]*run_hard/)
  }
  writeLeases.bumpSteerEpoch('run_hard')
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'steer-hard',
      toolName: 'agent_steer',
      input: { id: 'run_hard', message: 'pause' },
      content: [{ type: 'text', text: 'Sent to run_hard' }],
      isError: false
    },
    ctx
  )
  const stillHardBlocked = (await handlers.get('tool_call')?.(
    {
      toolCallId: 'hard-3',
      toolName: 'write',
      input: { path: 'data/hard_dir/b.txt', content: 'y' }
    },
    ctx
  )) as { block?: boolean } | undefined
  assert.equal(stillHardBlocked?.block, true)

  // Releasing run_hard immediately allows sequential handoff
  writeLeases.releaseRun('run_hard')
  assert.equal(
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'hard-after',
        toolName: 'write',
        input: { path: 'data/hard_dir/c.txt', content: 'z' }
      },
      ctx
    ),
    undefined
  )

  // Soft Lease blocks blind retry, then unblocks after agent_steer succeeds and bumps steerEpoch
  for (const id of ['soft-1', 'soft-2']) {
    const blocked = (await handlers.get('tool_call')?.(
      {
        toolCallId: id,
        toolName: 'write',
        input: { path: 'data/soft_dir/notes.md', content: 'x' }
      },
      ctx
    )) as { block?: boolean } | undefined
    assert.equal(blocked?.block, true)
  }
  writeLeases.bumpSteerEpoch('run_soft')
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'steer-soft',
      toolName: 'agent_steer',
      input: { id: 'run_soft', message: 'skip notes.md' },
      content: [{ type: 'text', text: 'Sent to run_soft' }],
      isError: false
    },
    ctx
  )
  assert.equal(
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'soft-3',
        toolName: 'write',
        input: { path: 'data/soft_dir/notes.md', content: 'x' }
      },
      ctx
    ),
    undefined
  )
})

test('O(1) PollingCircuitBreaker warns and soft-blocks repeated wait timeouts, unchanged status polls, and bash liveness probes, resetting on progress or intervention', async () => {
  assert.equal(isReadOnlyBashProbe('bash', { command: 'sleep 10 && echo "=== LIVE ==="' }), true)
  assert.equal(isReadOnlyBashProbe('bash', { command: 'ps aux | grep python' }), true)
  assert.equal(isReadOnlyBashProbe('bash', { command: 'ls -la data/fastq' }), true)
  assert.equal(isReadOnlyBashProbe('bash', { command: 'rm -rf data/tmp' }), false)
  assert.equal(isReadOnlyBashProbe('bash', { command: 'python3 analyze.py' }), false)

  // Unit check: PollingCircuitBreaker resets on finished agent_wait and changed status step
  const breaker = new PollingCircuitBreaker()
  assert.equal(
    breaker.afterToolResult({
      toolName: 'agent_wait',
      args: { ids: ['run_1'] },
      resultText: 'Timed out while run_1 is still running.',
      isError: false,
      hasActiveBackgroundRuns: true
    }),
    undefined
  )
  const waitWarn = breaker.afterToolResult({
    toolName: 'agent_wait',
    args: { ids: ['run_1'] },
    resultText: 'Timed out while run_1 is still running.',
    isError: false,
    hasActiveBackgroundRuns: true
  })
  assert.match(waitWarn ?? '', /<phi_agent_run_finished>/)
  assert.equal(
    breaker.beforeToolCall({
      toolName: 'agent_wait',
      args: { ids: ['run_1'] },
      hasActiveBackgroundRuns: true
    })?.block,
    true
  )
  // A finished agent_wait result resets the wait counter
  breaker.afterToolResult({
    toolName: 'agent_wait',
    args: { ids: ['run_1'] },
    resultText: 'run_1 (General): done — completed.',
    isError: false,
    hasActiveBackgroundRuns: false
  })
  assert.equal(
    breaker.beforeToolCall({
      toolName: 'agent_wait',
      args: { ids: ['run_2'] },
      hasActiveBackgroundRuns: true
    }),
    undefined
  )

  // Full HarnessTracker integration test
  let activeRuns: ActiveWrapperRunInfo[] = [
    { id: 'run_81', task: 'Download cohort FASTQs', agentName: 'General' }
  ]
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ getActiveWrapperRuns: () => activeRuns })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => [
      'bash',
      'write',
      'agent_wait',
      'agent_status',
      'agent_steer',
      'agent_stop'
    ]
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  await handlers.get('before_agent_start')?.({ prompt: 'Monitor download', systemPrompt: [] }, ctx)

  // 1. Consecutive agent_wait timeouts: warn at 2, block at 3
  for (let i = 1; i <= 2; i += 1) {
    assert.equal(
      await handlers.get('tool_call')?.(
        { toolCallId: `w-${i}`, toolName: 'agent_wait', input: { ids: ['run_81'] } },
        ctx
      ),
      undefined
    )
    const res = (await handlers.get('tool_result')?.(
      {
        toolCallId: `w-${i}`,
        toolName: 'agent_wait',
        input: { ids: ['run_81'] },
        content: [
          { type: 'text', text: 'run_81 is still running; do not call agent_wait in a loop.' }
        ],
        isError: false
      },
      ctx
    )) as { additionalContext?: string } | undefined
    if (i === 1) assert.equal(res, undefined)
    else assert.match(res?.additionalContext ?? '', /Polling guard[\s\S]*<phi_agent_run_finished>/)
  }
  const waitBlock = (await handlers.get('tool_call')?.(
    { toolCallId: 'w-3', toolName: 'agent_wait', input: { ids: ['run_81'] } },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(waitBlock?.block, true)
  assert.match(waitBlock?.reason ?? '', /<phi_agent_run_finished>/)

  // Intervening agent_steer resets polling breaker
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'steer-reset',
      toolName: 'agent_steer',
      input: { id: 'run_81', message: 'prioritize sample 1' },
      content: [{ type: 'text', text: 'Sent to run_81' }],
      isError: false
    },
    ctx
  )
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'w-after-steer', toolName: 'agent_wait', input: { ids: ['run_81'] } },
      ctx
    ),
    undefined
  )

  // 2. Unchanged agent_status polls (only elapsed timer changes): warn at 4, block at 7th call
  const elapsedSamples = ['1m10s', '1m40s', '2m10s', '2m40s', '3m10s', '3m40s']
  for (let i = 0; i < elapsedSamples.length; i += 1) {
    assert.equal(
      await handlers.get('tool_call')?.(
        { toolCallId: `st-${i}`, toolName: 'agent_status', input: { id: 'run_81' } },
        ctx
      ),
      undefined
    )
    const res = (await handlers.get('tool_result')?.(
      {
        toolCallId: `st-${i}`,
        toolName: 'agent_status',
        input: { id: 'run_81' },
        content: [
          {
            type: 'text',
            text: `run_81 (Psi) running — doing: bash curl -O s1.fq.gz (running ${elapsedSamples[i]})`
          }
        ],
        isError: false
      },
      ctx
    )) as { additionalContext?: string } | undefined
    if (i === 3) assert.match(res?.additionalContext ?? '', /4 consecutive status\/liveness probes/)
    else assert.equal(res, undefined)
  }
  const statusBlock = (await handlers.get('tool_call')?.(
    { toolCallId: 'st-block', toolName: 'agent_status', input: { id: 'run_81' } },
    ctx
  )) as { block?: boolean; reason?: string } | undefined
  assert.equal(statusBlock?.block, true)
  assert.match(statusBlock?.reason ?? '', /<phi_agent_run_finished>/)

  // 3. New turn resets breaker; read-only bash sleep/echo liveness probes warn at 4 and block at 7th
  await handlers.get('before_agent_start')?.({ prompt: 'Check live loop', systemPrompt: [] }, ctx)
  for (let i = 0; i < 6; i += 1) {
    assert.equal(
      await handlers.get('tool_call')?.(
        {
          toolCallId: `live-${i}`,
          toolName: 'bash',
          input: { command: `sleep 5 && echo "=== LIVE ${i} ==="` }
        },
        ctx
      ),
      undefined
    )
    const res = (await handlers.get('tool_result')?.(
      {
        toolCallId: `live-${i}`,
        toolName: 'bash',
        input: { command: `sleep 5 && echo "=== LIVE ${i} ==="` },
        content: [{ type: 'text', text: `=== LIVE ${i} ===` }],
        isError: false
      },
      ctx
    )) as { additionalContext?: string } | undefined
    if (i === 3) assert.match(res?.additionalContext ?? '', /Polling guard/)
  }
  const bashProbeBlock = (await handlers.get('tool_call')?.(
    { toolCallId: 'live-7', toolName: 'bash', input: { command: 'ls -la data/fastq' } },
    ctx
  )) as { block?: boolean } | undefined
  assert.equal(bashProbeBlock?.block, true)

  // State-modifying write resets the probe streak
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'write-reset',
      toolName: 'write',
      input: { path: 'scripts/downstream.py', content: 'print(1)' },
      content: [{ type: 'text', text: 'Wrote scripts/downstream.py' }],
      isError: false
    },
    ctx
  )
  assert.equal(
    await handlers.get('tool_call')?.(
      { toolCallId: 'ls-after-write', toolName: 'bash', input: { command: 'ls -la data/fastq' } },
      ctx
    ),
    undefined
  )

  // 4. When no background runs are active, read-only bash never triggers polling breaker
  activeRuns = []
  for (let i = 0; i < 8; i += 1) {
    assert.equal(
      await handlers.get('tool_call')?.(
        { toolCallId: `idle-ls-${i}`, toolName: 'bash', input: { command: 'ls -la results' } },
        ctx
      ),
      undefined
    )
    const res = await handlers.get('tool_result')?.(
      {
        toolCallId: `idle-ls-${i}`,
        toolName: 'bash',
        input: { command: 'ls -la results' },
        content: [{ type: 'text', text: 'report.md' }],
        isError: false
      },
      ctx
    )
    assert.equal(res, undefined)
  }
})
