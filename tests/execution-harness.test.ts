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
