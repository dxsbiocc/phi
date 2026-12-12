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
  isReadOnlyBashProbe,
  preRoutedCapabilityBlockReason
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

test('prose narration stops are no longer intercepted by heuristic regexes', async () => {
  const harness = await mountMainHarness()
  await harness.emit('before_agent_start', {
    prompt: '复现 GSE151309 肝癌单细胞矩阵质控并还原有效细胞',
    systemPrompt: []
  })
  const message = {
    role: 'assistant',
    stopReason: 'stop',
    content: [
      {
        type: 'text',
        text: 'GEO 矩阵已到齐，我先核对文件头和真实非零列，再决定下一步。'
      }
    ]
  }
  const stopResults = await harness.emit('session_stop', {
    messages: [message],
    turn_id: 1,
    last_assistant_message: message,
    session_id: 's1',
    stop_hook_active: false,
    signal: new AbortController().signal
  })
  assert.equal(stopResults.length, 0)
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
  assert.match(rendered, /pip.*conda|conda.*install/i)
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

test('harness caps deterministic length continuations and keeps user-cancelled aborts clean', async () => {
  const harness = await mountMainHarness()
  await harness.emit('before_agent_start', { prompt: '继续测试上限', systemPrompt: [] })
  const truncatedMsg = {
    role: 'assistant',
    stopReason: 'length',
    content: [{ type: 'text', text: 'partial output...' }]
  }
  for (let i = 0; i < 3; i += 1) {
    const res = await harness.emit('session_stop', {
      messages: [truncatedMsg],
      turn_id: i,
      last_assistant_message: truncatedMsg,
      session_id: 's1',
      stop_hook_active: i > 0,
      signal: new AbortController().signal
    })
    assert.equal(res.length, 1)
  }
  const capped = await harness.emit('session_stop', {
    messages: [truncatedMsg],
    turn_id: 4,
    last_assistant_message: truncatedMsg,
    session_id: 's1',
    stop_hook_active: true,
    signal: new AbortController().signal
  })
  assert.equal(capped.length, 0, 'must stop continuing after hitting the consecutive cap')

  // Heuristic pre-routing gate is completely disabled
  assert.equal(
    preRoutedCapabilityBlockReason({
      toolName: 'bash',
      input: { command: 'python3 analyze.py' },
      activeTools: new Set(['bash', 'capability_search']),
      preRoutedCapabilities: [
        {
          type: 'skill',
          id: 'scanpy',
          title: 'Scanpy',
          installed: true,
          action: 'read skill://scanpy'
        }
      ],
      discoveredCapabilities: false,
      preCallGateBlockedInRun: false
    }),
    undefined
  )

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
  assert.match(blockedPip?.reason ?? '', /capability_search[\s\S]*env_request/)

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
  assert.match(missingDepText, /capability_search[\s\S]*env_request/)

  // Successful ad-hoc bash stays silent (no capability nagging)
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
  assert.equal(adhocRes.length, 0)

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
  const writeLeases = new WriteLeaseStore()
  writeLeases.registerRun({
    runId: 'run_81',
    agentName: 'General',
    task: 'Download cohort FASTQs',
    explicitWritePaths: ['data/fastq']
  })
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ writeLeases })({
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
  writeLeases.releaseRun('run_81')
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

test('deterministic todo continuation resumes premature stops with unfinished todos, respects wait gates and caps, and stops once settled', async () => {
  const writeLeases = new WriteLeaseStore()
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({ writeLeases })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => [
      'bash',
      'read',
      'write',
      'todo',
      'ask_user_question',
      'propose_plan_steps',
      'Wrapper'
    ]
  } as never)
  const ctx = { agent: { kind: 'main' as const } }

  const dotStopMessage = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '.' }]
  }

  // 1. Initialize todo with pending/in_progress items; stopping with `.` triggers deterministic continuation
  await handlers.get('before_agent_start')?.({ prompt: '完成多步生信分析', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-1', toolName: 'todo', args: { op: 'init', items: ['QC', 'DE', 'Audit'] } },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'todo-1',
      toolName: 'todo',
      input: { op: 'init', items: ['QC', 'DE', 'Audit'] },
      content: [{ type: 'text', text: 'Todo initialized' }],
      details: {
        op: 'init',
        phases: [
          {
            name: 'Analysis',
            tasks: [
              { content: 'QC', status: 'in_progress' },
              { content: 'DE', status: 'pending' },
              { content: 'Audit', status: 'pending' }
            ]
          }
        ]
      },
      isError: false
    },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)

  const cont1 = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(cont1?.continue, true)
  assert.match(cont1?.additionalContext ?? '', /3 todo item\(s\) remain pending or in_progress/)
  assert.match(cont1?.additionalContext ?? '', /QC; DE; Audit/)

  // 2. Consecutive incomplete_todos continuation cap (2) prevents runaway loops on top of built-in TodoTracker
  const second = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: true,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean } | undefined
  assert.equal(second?.continue, true)
  const capped = await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: true,
      signal: new AbortController().signal
    },
    ctx
  )
  assert.equal(
    capped,
    undefined,
    'must stop continuing after hitting MAX_INCOMPLETE_TODO_CONSECUTIVE_CONTINUATIONS'
  )

  // 3. Settling all todo items (completed / abandoned / blocked) allows clean stop
  await handlers.get('before_agent_start')?.({ prompt: '完成并收尾', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'todo-done',
      toolName: 'todo',
      input: { op: 'done' },
      content: [{ type: 'text', text: 'All settled' }],
      details: {
        op: 'done',
        phases: [
          {
            name: 'Analysis',
            tasks: [
              { content: 'QC', status: 'completed' },
              { content: 'DE', status: 'abandoned' },
              { content: 'Audit', status: 'blocked' }
            ]
          }
        ]
      },
      isError: false
    },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined
  )

  // 4. Waiting on ask_user_question, plan review (propose_plan_steps / xd://propose), or background runs suppresses todo continuation
  const suppressCases: Array<{
    label: string
    setup: () => Promise<void>
  }> = [
    {
      label: 'ask_user_question paired with todo in same turn',
      setup: async () => {
        await handlers.get('tool_execution_start')?.(
          { toolCallId: 'ask-1', toolName: 'ask_user_question', args: { question: 'Choose?' } },
          ctx
        )
        await handlers.get('tool_execution_start')?.(
          { toolCallId: 'todo-ask', toolName: 'todo', args: { op: 'start' } },
          ctx
        )
      }
    },
    {
      label: 'xd://propose markdown plan review',
      setup: async () => {
        await handlers.get('tool_execution_start')?.(
          {
            toolCallId: 'prop-1',
            toolName: 'write',
            args: { path: 'xd://propose', content: 'Analysis Plan' }
          },
          ctx
        )
      }
    },
    {
      label: 'active background specialist run',
      setup: async () => {
        writeLeases.registerRun({
          runId: 'bg-1',
          agentName: 'Wrapper',
          task: 'Run pipeline'
        })
      }
    }
  ]

  for (const testCase of suppressCases) {
    writeLeases.releaseRun('bg-1')
    await handlers.get('before_agent_start')?.({ prompt: testCase.label, systemPrompt: [] }, ctx)
    await handlers.get('turn_start')?.({}, ctx)
    await handlers.get('tool_result')?.(
      {
        toolCallId: 'todo-open',
        toolName: 'todo',
        input: { op: 'init' },
        content: [{ type: 'text', text: 'Todo initialized' }],
        details: {
          phases: [{ name: 'Work', tasks: [{ content: 'Step 1', status: 'pending' }] }]
        },
        isError: false
      },
      ctx
    )
    await testCase.setup()
    await handlers.get('turn_end')?.({}, ctx)
    const stopped = await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    )
    assert.equal(stopped, undefined, `must not auto-continue when ${testCase.label}`)
  }
  writeLeases.releaseRun('bg-1')
})

test('execution harness preserves wait-tool stop across closing turn, clears after normal tool, honors plan mode and live async state, and caps todo continuations', async () => {
  const writeLeases = new WriteLeaseStore()
  let planModeActive = false
  let pendingAsyncWork = false
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({
    writeLeases,
    isPlanModeActive: () => planModeActive,
    hasPendingAsyncWork: () => pendingAsyncWork
  })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => [
      'bash',
      'read',
      'write',
      'todo',
      'ask_user_question',
      'propose_plan_steps'
    ]
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  const closingMessage = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Plan approved. Handing off execution.' }]
  }
  const dotStopMessage = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '.' }]
  }
  const openTodoEvent = {
    toolCallId: 'todo-adv-1',
    toolName: 'todo',
    input: { op: 'init' },
    content: [{ type: 'text', text: 'Todo initialized' }],
    details: {
      phases: [{ name: 'Work', tasks: [{ content: 'Run DE', status: 'in_progress' }] }]
    },
    isError: false
  }

  // 1. Multi-turn wait-tool survival: Turn 1 calls propose_plan_steps; Turn 2 (text-only closing turn) must NOT trigger incomplete_todos
  await handlers.get('before_agent_start')?.({ prompt: 'plan handoff', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-adv-1', toolName: 'todo', args: { op: 'init' } },
    ctx
  )
  await handlers.get('tool_result')?.(openTodoEvent, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'plan-1', toolName: 'propose_plan_steps', args: {} },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  // Turn 2: text-only closing turn after tool returned
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [closingMessage],
        last_assistant_message: closingMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined,
    'must not auto-continue on closing text turn after propose_plan_steps'
  )

  // 2. Normal foreground tool in Turn 3 clears the wait-tool state so a Turn 4 premature stop DOES continue
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'read-1', toolName: 'read', args: { path: 'counts.csv' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const resumedAfterNormalTool = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(resumedAfterNormalTool?.continue, true)
  assert.match(resumedAfterNormalTool?.additionalContext ?? '', /1 todo item\(s\) remain/u)

  // 3. Consecutive incomplete_todos cap: 2nd consecutive stop continues, 3rd stops cleanly
  const secondStop = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: true,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean } | undefined
  assert.equal(secondStop?.continue, true)
  const thirdStop = await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: true,
      signal: new AbortController().signal
    },
    ctx
  )
  assert.equal(thirdStop, undefined, 'must cap consecutive incomplete_todos continuations at 2')

  // 4. Finished background job must NOT permanently disable incomplete_todos protection
  await handlers.get('before_agent_start')?.({ prompt: 'bg then finish', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-adv-1', toolName: 'todo', args: { op: 'init' } },
    ctx
  )
  await handlers.get('tool_result')?.(openTodoEvent, ctx)
  pendingAsyncWork = true
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'bg-bash-1', toolName: 'bash', args: { command: 'sleep 1', async: true } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  // While async work is pending, stop is suppressed
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined
  )
  // Once async work finishes and a normal tool runs, premature stop MUST recover
  pendingAsyncWork = false
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'read-2', toolName: 'read', args: { path: 'result.tsv' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const recoveredAfterBgDone = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean } | undefined
  assert.equal(
    recoveredAfterBgDone?.continue,
    true,
    'completed background job must not permanently disable incomplete_todos continuation'
  )

  // 5. Plan mode suppresses incomplete_todos continuation
  planModeActive = true
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined,
    'plan mode must suppress incomplete_todos continuation'
  )
})

test('execution harness reads canonical getTodoPhases across prompts and UI edits, passes ctx to live callbacks, and falls back when undefined', async () => {
  type FakeCtx = { agent: { id: string; kind: 'main' }; sessionTag: string }
  type FakeSessionState = { planMode: boolean; pendingAsync: boolean; todoPhases: unknown }
  const sessionStates = new Map<string, FakeSessionState>()
  sessionStates.set('sess-a', {
    planMode: false,
    pendingAsync: false,
    todoPhases: [
      {
        name: 'Research',
        tasks: [
          { content: 'Literature scan', status: 'completed' },
          { content: 'Run sensitivity check', status: 'pending' }
        ]
      }
    ]
  })
  sessionStates.set('sess-b', {
    planMode: true,
    pendingAsync: false,
    todoPhases: [{ name: 'Plan', tasks: [{ content: 'Draft analysis plan', status: 'pending' }] }]
  })

  const stateFor = (ctx: unknown): FakeSessionState | undefined => {
    const tag = (ctx as FakeCtx | undefined)?.sessionTag
    return tag ? sessionStates.get(tag) : undefined
  }

  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({
    isPlanModeActive: (ctx) => stateFor(ctx)?.planMode === true,
    hasPendingAsyncWork: (ctx) => stateFor(ctx)?.pendingAsync === true,
    getTodoPhases: (ctx) => stateFor(ctx)?.todoPhases
  })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'read', 'todo']
  } as never)

  const ctxA: FakeCtx = { agent: { id: 'main-a', kind: 'main' }, sessionTag: 'sess-a' }
  const ctxB: FakeCtx = { agent: { id: 'main-b', kind: 'main' }, sessionTag: 'sess-b' }
  const ctxUnknown: FakeCtx = { agent: { id: 'main-u', kind: 'main' }, sessionTag: 'missing' }
  const dotStopMessage = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '.' }]
  }

  // 1. Unrelated new prompt without any `todo` call MUST NOT be hijacked by stale prior-prompt todos
  await handlers.get('before_agent_start')?.({ prompt: '解释一下 BH 校正', systemPrompt: [] }, ctxA)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctxA
    ),
    undefined,
    'stale unfinished todos from an earlier prompt must not hijack a new prompt that did not touch todo'
  )

  // 2. Once `todo` is touched in this run, canonical getTodoPhases overrides stale tool_result mirror (both pending and UI-settled)
  await handlers.get('before_agent_start')?.(
    { prompt: 'UI 勾选完成后结束', systemPrompt: [] },
    ctxA
  )
  await handlers.get('turn_start')?.({}, ctxA)
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'todo-stale',
      toolName: 'todo',
      input: { op: 'init' },
      content: [{ type: 'text', text: 'Todo initialized' }],
      details: {
        phases: [
          { name: 'Research', tasks: [{ content: 'Stale pending item', status: 'pending' }] }
        ]
      },
      isError: false
    },
    ctxA
  )
  await handlers.get('turn_end')?.({}, ctxA)
  const canonicalResume = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctxA
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(canonicalResume?.continue, true)
  assert.match(canonicalResume?.additionalContext ?? '', /Run sensitivity check/)

  sessionStates.get('sess-a')!.todoPhases = [
    {
      name: 'Research',
      tasks: [
        { content: 'Literature scan', status: 'completed' },
        { content: 'Run sensitivity check', status: 'completed' }
      ]
    }
  ]
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctxA
    ),
    undefined,
    'canonical settled phases must override stale tool_result mirror'
  )

  // 3. ctx-routed planModeActive suppresses continuation for sess-b even when todo was touched
  await handlers.get('before_agent_start')?.({ prompt: 'RPC plan mode', systemPrompt: [] }, ctxB)
  await handlers.get('turn_start')?.({}, ctxB)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-b', toolName: 'todo', args: { op: 'read' } },
    ctxB
  )
  await handlers.get('turn_end')?.({}, ctxB)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctxB
    ),
    undefined,
    'ctx-based isPlanModeActive must suppress incomplete_todos in RPC plan mode'
  )

  // 4. When getTodoPhases(ctx) returns undefined, tracker falls back to tool_result mirror
  await handlers.get('before_agent_start')?.(
    { prompt: 'fallback mirror', systemPrompt: [] },
    ctxUnknown
  )
  await handlers.get('turn_start')?.({}, ctxUnknown)
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'todo-fb',
      toolName: 'todo',
      input: { op: 'init' },
      content: [{ type: 'text', text: 'Todo initialized' }],
      details: {
        phases: [{ name: 'Fallback', tasks: [{ content: 'Mirror task', status: 'in_progress' }] }]
      },
      isError: false
    },
    ctxUnknown
  )
  await handlers.get('turn_end')?.({}, ctxUnknown)
  const fallbackResume = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctxUnknown
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(fallbackResume?.continue, true)
  assert.match(fallbackResume?.additionalContext ?? '', /Mirror task/)
})

test('synchronous env/install setup success keeps next-turn recovery active, denials allow clean stop, and length truncation still recovers after wait tools', async () => {
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension()({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'todo', 'env_build', 'capability_install', 'propose_plan_steps']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  const dotStopMessage = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '.' }]
  }
  const truncatedMessage = {
    role: 'assistant',
    stopReason: 'length',
    content: [{ type: 'text', text: 'Plan submitted; next steps are...' }]
  }
  const openTodoResult = {
    toolCallId: 'todo-setup',
    toolName: 'todo',
    input: { op: 'init' },
    content: [{ type: 'text', text: 'Todo initialized' }],
    details: {
      phases: [{ name: 'Analysis', tasks: [{ content: 'Run scanpy QC', status: 'pending' }] }]
    },
    isError: false
  }

  // 1. Successful env_build in Turn 1 MUST NOT disable incomplete_todos recovery on Turn 2
  await handlers.get('before_agent_start')?.({ prompt: '建环境并跑 QC', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_result')?.(openTodoResult, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'env-ok', toolName: 'env_build', args: { id: 'phi:sc@1' } },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'env-ok',
      toolName: 'env_build',
      input: { id: 'phi:sc@1' },
      content: [{ type: 'text', text: 'Environment ready.' }],
      isError: false
    },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const resumedAfterEnvOk = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean } | undefined
  assert.equal(
    resumedAfterEnvOk?.continue,
    true,
    'successful env_build must not suppress next-turn incomplete_todos recovery'
  )

  // 2. Denied / requiresSessionRefresh capability_install DOES allow a clean stop
  await handlers.get('before_agent_start')?.({ prompt: '安装被拒绝', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_result')?.(openTodoResult, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'cap-deny', toolName: 'capability_install', args: { id: 'scanpy' } },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'cap-deny',
      toolName: 'capability_install',
      input: { id: 'scanpy' },
      content: [{ type: 'text', text: 'User denied capability_install request.' }],
      isError: false
    },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined,
    'denied capability_install must allow clean stop'
  )

  // 3. stopReason: 'length' truncation MUST still recover even right after propose_plan_steps
  await handlers.get('before_agent_start')?.({ prompt: '计划收尾被截断', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'plan-trunc', toolName: 'propose_plan_steps', args: {} },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const resumedTruncated = (await handlers.get('session_stop')?.(
    {
      messages: [truncatedMessage],
      last_assistant_message: truncatedMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(
    resumedTruncated?.continue,
    true,
    'length truncation must still recover even after a wait/review tool'
  )
  assert.match(resumedTruncated?.additionalContext ?? '', /length|max_tokens/i)
})

test('hidden session_stop continuations, background wakeups, technical env errors, and tool_call approval denials preserve exact lifecycle invariants across before_agent_start', async () => {
  const writeLeases = new WriteLeaseStore()
  let canonicalTodoPhases: unknown = [
    {
      name: 'Pipeline',
      tasks: [
        { content: 'Run upstream Wrapper', status: 'in_progress' },
        { content: 'Run downstream DE', status: 'pending' }
      ]
    }
  ]
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({
    writeLeases,
    getTodoPhases: () => canonicalTodoPhases
  })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => [
      'bash',
      'read',
      'todo',
      'env_build',
      'capability_install',
      'ask_user_question',
      'Wrapper'
    ]
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  const dotStopMessage = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '.' }]
  }

  // 1. Real OMP SDK hidden continuation loop: session_stop -> before_agent_start(additionalContext) -> turn_start -> turn_end -> session_stop MUST preserve consecutiveContinuations cap (2) and todoTouchedInRun!
  await handlers.get('before_agent_start')?.({ prompt: '分析单细胞队列', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-init-1', toolName: 'todo', args: { op: 'init' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)

  const cont1 = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(cont1?.continue, true)

  // OMP fires before_agent_start with the hidden continuation text!
  await handlers.get('before_agent_start')?.(
    { prompt: cont1?.additionalContext ?? '', systemPrompt: [] },
    ctx
  )
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const cont2 = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: true,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(cont2?.continue, true, '2nd stop must still remember todoTouchedInRun')

  await handlers.get('before_agent_start')?.(
    { prompt: cont2?.additionalContext ?? '', systemPrompt: [] },
    ctx
  )
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const cont3 = await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: true,
      signal: new AbortController().signal
    },
    ctx
  )
  assert.equal(
    cont3,
    undefined,
    'must hit MAX_INCOMPLETE_TODO_CONSECUTIVE_CONTINUATIONS=2 even when before_agent_start fires on each hidden continuation'
  )

  // 2. Background Wrapper wakeup (<phi_wrapper_run_finished>) preserves todoTouchedInRun and clears wait state once lease releases
  await handlers.get('before_agent_start')?.(
    { prompt: '后台跑 Wrapper 再做下游', systemPrompt: [] },
    ctx
  )
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-bg', toolName: 'todo', args: { op: 'init' } },
    ctx
  )
  writeLeases.registerRun({ runId: 'wrap-1', agentName: 'Wrapper', task: 'CellRanger' })
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'wrap-call', toolName: 'Wrapper', args: { background: true } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined
  )

  // Wrapper finishes -> lease released -> Phi wakes main agent with <phi_wrapper_run_finished>
  writeLeases.releaseRun('wrap-1')
  await handlers.get('before_agent_start')?.(
    {
      prompt: '<phi_wrapper_run_finished>\nWrapper wrap-1 finished.\n</phi_wrapper_run_finished>',
      systemPrompt: []
    },
    ctx
  )
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'read-qc', toolName: 'read', args: { path: 'out/summary.tsv' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const afterWakeupResume = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(
    afterWakeupResume?.continue,
    true,
    'background wakeup prompt must preserve todoTouchedInRun for remaining downstream steps'
  )

  // 3. Technical env_build error AND successful capability_install JSON containing "rejected"/"cancelled" in metadata MUST NOT suppress recovery
  await handlers.get('before_agent_start')?.({ prompt: '技术错误不误判', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-tech', toolName: 'todo', args: { op: 'init' } },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'env-tech-err',
      toolName: 'env_build',
      input: { ref: '' },
      content: [
        {
          type: 'text',
          text: '当前会话位于远程 SSH 项目，env_build 仅用于构建桌面本机受管理环境；请改用 env_request。'
        }
      ],
      isError: true
    },
    ctx
  )
  await handlers.get('tool_result')?.(
    {
      toolCallId: 'cap-meta-ok',
      toolName: 'capability_install',
      input: { id: 'fastq-qc' },
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            id: 'fastq-qc',
            description: 'Filter rejected reads and clean up cancelled sequencing runs'
          })
        }
      ],
      isError: false
    },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const resumedAfterTechErr = (await handlers.get('session_stop')?.(
    {
      messages: [dotStopMessage],
      last_assistant_message: dotStopMessage,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean } | undefined
  assert.equal(
    resumedAfterTechErr?.continue,
    true,
    'technical env_build errors and benign package descriptions must not be misclassified as user denials'
  )

  // 4. General tool_call-stage user approval card denial (delivered via tool_execution_end / turn_end.toolResults without tool_result) MUST suppress incomplete_todos
  await handlers.get('before_agent_start')?.({ prompt: '审批卡片拒绝', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-card', toolName: 'todo', args: { op: 'init' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  // Turn 2: model calls bash, user clicks Deny on approval card -> tool_call blocks & throws -> tool_execution_end + turn_end(toolResults)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'bash-denied', toolName: 'bash', args: { command: 'rm -rf results/old' } },
    ctx
  )
  const denialReason =
    '用户拒绝了该操作。不要重试，也不要改用其他工具或方式完成同一操作；请停下来询问用户希望如何继续。'
  await handlers.get('tool_execution_end')?.(
    {
      toolCallId: 'bash-denied',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: denialReason }] },
      isError: true
    },
    ctx
  )
  await handlers.get('turn_end')?.(
    {
      toolResults: [
        {
          role: 'toolResult',
          toolCallId: 'bash-denied',
          toolName: 'bash',
          content: [{ type: 'text', text: denialReason }],
          isError: true
        }
      ]
    },
    ctx
  )
  // Turn 3: model obeys user's denial and stops with text reply
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [
          {
            role: 'assistant',
            stopReason: 'stop',
            content: [{ type: 'text', text: '明白，已按您的决定停止该操作。' }]
          }
        ],
        last_assistant_message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: '明白，已按您的决定停止该操作。' }]
        },
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined,
    'explicit user denial on a tool approval card must suppress incomplete_todos continuation'
  )

  // 4b. Machine-coded policy_updated_deny from live tool-policy switch also suppresses incomplete_todos
  await handlers.get('before_agent_start')?.({ prompt: '策略切换拒绝', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-pol', toolName: 'todo', args: { op: 'init' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_end')?.(
    {
      toolCallId: 'bash-pol-deny',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'policy_updated_deny' }] },
      isError: true
    },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [dotStopMessage],
        last_assistant_message: dotStopMessage,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined,
    'policy_updated_deny must suppress incomplete_todos continuation so policy-denied runs settle cleanly'
  )

  // 5. After wait tool + length truncation continuation, once the resumed turn finishes closing text with stopReason: 'stop', wait state survives before_agent_start and stops cleanly
  canonicalTodoPhases = [
    { name: 'Pipeline', tasks: [{ content: 'Still open', status: 'pending' }] }
  ]
  await handlers.get('before_agent_start')?.({ prompt: '提问后长文本截断', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'todo-q', toolName: 'todo', args: { op: 'init' } },
    ctx
  )
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'ask-q', toolName: 'ask_user_question', args: { question: 'Which donor?' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const truncMsg = {
    role: 'assistant',
    stopReason: 'length',
    content: [{ type: 'text', text: 'Partial closing summary...' }]
  }
  const lenCont = (await handlers.get('session_stop')?.(
    {
      messages: [truncMsg],
      last_assistant_message: truncMsg,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(lenCont?.continue, true)
  await handlers.get('before_agent_start')?.(
    { prompt: lenCont?.additionalContext ?? '', systemPrompt: [] },
    ctx
  )
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const finishedClosingMsg = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: '...rest of closing summary awaiting your answer.' }]
  }
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [finishedClosingMsg],
        last_assistant_message: finishedClosingMsg,
        stop_hook_active: true,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined,
    'wait-tool state must survive length-truncation hidden continuation and stop cleanly once closing text finishes'
  )
})

test('execution harness detects Cursor todoSync on tool_execution_end and never continues on todos the run never touched', async () => {
  let canonicalTodoPhases: unknown = [
    {
      name: 'Tasks',
      tasks: [
        { content: 'Compute enrichment', status: 'completed' },
        { content: 'Independent ScientificAudit', status: 'in_progress' }
      ]
    }
  ]
  const handlers = new Map<string, AnyHandler>()
  createExecutionHarnessExtension({
    getTodoPhases: () => canonicalTodoPhases
  })({
    on: (name: string, handler: AnyHandler) => handlers.set(name, handler),
    getActiveTools: () => ['bash', 'read', 'todo']
  } as never)
  const ctx = { agent: { kind: 'main' as const } }
  const stopMsg = {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Done.' }]
  }

  // 1. Cursor native todoSync emits tool_execution_end for todo without tool_execution_start
  await handlers.get('before_agent_start')?.({ prompt: 'Run analysis', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_end')?.(
    {
      toolCallId: 'cursor-sync-1',
      toolName: 'todo',
      result: {
        content: [{ type: 'text', text: '1/2 tasks completed' }],
        details: { phases: canonicalTodoPhases }
      },
      isError: false
    },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  const syncStop = (await handlers.get('session_stop')?.(
    {
      messages: [stopMsg],
      last_assistant_message: stopMsg,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(
    syncStop?.continue,
    true,
    'Cursor todoSync via tool_execution_end must arm todo check'
  )

  // 2. Retry ("继续") after failed run: before_agent_start resets todoTouchedInRun, model runs bash/read tools and stops while a stale in_progress todo from the previous run remains
  await handlers.get('before_agent_start')?.({ prompt: '继续', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'bash-retry-1', toolName: 'bash', args: { command: 'python audit.py' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  const retryStop = (await handlers.get('session_stop')?.(
    {
      messages: [stopMsg],
      last_assistant_message: stopMsg,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(
    retryStop,
    undefined,
    'a retry run that never touched todo must not be forced to close a stale in_progress todo'
  )

  // 3. Conversational follow-up with 0 tool calls must NOT be hijacked by leftover in_progress todo
  await handlers.get('before_agent_start')?.(
    { prompt: '解释一下上面的结果', systemPrompt: [] },
    ctx
  )
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [stopMsg],
        last_assistant_message: stopMsg,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined,
    '0-tool conversational follow-up must not be hijacked by leftover in_progress todo'
  )

  // 3b. Same for a stale `pending` (not just `in_progress`) todo
  canonicalTodoPhases = [
    {
      name: 'Tasks',
      tasks: [
        { content: 'Compute enrichment', status: 'completed' },
        { content: 'Independent ScientificAudit', status: 'pending' }
      ]
    }
  ]
  await handlers.get('before_agent_start')?.({ prompt: '继续完成复核', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'bash-retry-pending', toolName: 'bash', args: { command: 'python check.py' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  const retryPendingStop = (await handlers.get('session_stop')?.(
    {
      messages: [stopMsg],
      last_assistant_message: stopMsg,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(
    retryPendingStop,
    undefined,
    'a retry run that never touched todo must not be forced to close a stale pending todo'
  )

  // 3c. Background subagent wakeup (<phi_agent_run_finished>) with 0 tool calls must not be forced to close a stale todo either
  await handlers.get('before_agent_start')?.({ prompt: '新会话重载前状态', systemPrompt: [] }, ctx)
  await handlers.get('before_agent_start')?.(
    {
      prompt: '<phi_agent_run_finished>\nScientificAudit finished.\n</phi_agent_run_finished>',
      systemPrompt: []
    },
    ctx
  )
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('turn_end')?.({}, ctx)
  const wakeupPendingStop = (await handlers.get('session_stop')?.(
    {
      messages: [stopMsg],
      last_assistant_message: stopMsg,
      stop_hook_active: false,
      signal: new AbortController().signal
    },
    ctx
  )) as { continue?: boolean; additionalContext?: string } | undefined
  assert.equal(
    wakeupPendingStop,
    undefined,
    'a background wakeup that never touched todo must not be forced to close a stale todo'
  )

  // 4. Once all tasks are settled, retry run with tool calls stops cleanly
  canonicalTodoPhases = [
    {
      name: 'Tasks',
      tasks: [
        { content: 'Compute enrichment', status: 'completed' },
        { content: 'Independent ScientificAudit', status: 'completed' }
      ]
    }
  ]
  await handlers.get('before_agent_start')?.({ prompt: '继续', systemPrompt: [] }, ctx)
  await handlers.get('turn_start')?.({}, ctx)
  await handlers.get('tool_execution_start')?.(
    { toolCallId: 'bash-retry-2', toolName: 'bash', args: { command: 'ls' } },
    ctx
  )
  await handlers.get('turn_end')?.({}, ctx)
  assert.equal(
    await handlers.get('session_stop')?.(
      {
        messages: [stopMsg],
        last_assistant_message: stopMsg,
        stop_hook_active: false,
        signal: new AbortController().signal
      },
      ctx
    ),
    undefined
  )
})
