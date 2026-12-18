import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import { MAIN_PROMPT_MODULES } from '../src/main/agent/engine/phi-extension/lib/generated-main-prompts'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from '../src/main/agent/session/session-event-persistence'
import { SessionRunnerRegistry } from '../src/main/agent/session/session-runner-registry'
import {
  appendSessionEvent,
  createPhiSession,
  listPhiSessions,
  readSessionEvents
} from '../src/main/agent/session/session-store'
import { TOOL_POLICY_DENIED_ERROR_CODE } from '../src/shared/errorCodes'
import { ChatBubble } from '../src/renderer/src/components/chat/ChatBubble'
import { chatEventCopy } from '../src/renderer/src/features/chat/lib/chatEventCopy'
import { chatItemFromPhiTimelineEvent } from '../src/renderer/src/features/chat/lib/chatTimelineNotices'
import {
  createAgentEventReducerState,
  reduceAgentEventBatch
} from '../src/renderer/src/lib/agentEventReducer'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import type { AgentEventSummary, ChatItem, ChatMessage } from '../src/renderer/src/types'

function makePersistenceDeps(): SessionEventPersistenceDeps {
  return {
    storage: {
      appendSessionEvent,
      persistToolOutput: () => ({
        outputPreview: '',
        outputBytes: 0,
        truncated: false
      }),
      toolOutputInlineLimit: 4096
    },
    shared: {
      createdAtFromSummary: () => ({}),
      extractAssistantText: (message) => {
        if (!message || typeof message !== 'object') return ''
        const content = (message as { content?: unknown }).content
        if (!Array.isArray(content)) return ''
        return content
          .filter(
            (part): part is { type: string; text: string } =>
              Boolean(part) &&
              typeof part === 'object' &&
              (part as { type?: unknown }).type === 'text' &&
              typeof (part as { text?: unknown }).text === 'string'
          )
          .map((part) => part.text)
          .join('\n')
      },
      persistSdkCompactionNotice: () => null,
      persistSdkShakeEvent: () => null,
      redactStructuredValue: (value) => value
    }
  }
}

function makeRunState(phiSessionId: string, runId: string): SessionEventPersistenceRun {
  return {
    phiSessionId,
    runId,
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

async function withTempPhiDir(run: (cwd: string) => Promise<void>): Promise<void> {
  const prev = process.env.PHI_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-policy-recovery-'))
  const cwd = mkdtempSync(join(tmpdir(), 'phi-policy-cwd-'))
  process.env.PHI_DIR = phiDir
  try {
    await run(cwd)
  } finally {
    if (prev === undefined) delete process.env.PHI_DIR
    else process.env.PHI_DIR = prev
    rmSync(phiDir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
}

test('recoverable tool policy denial does not poison a run once a subsequent turn tool succeeds', async () => {
  await withTempPhiDir(async (cwd) => {
    const session = createPhiSession({
      kind: 'project',
      cwd,
      cwdRealPath: cwd,
      permissionMode: 'auto'
    })
    const registry = new SessionRunnerRegistry()
    const deps = makePersistenceDeps()
    const runState = makeRunState(session.sessionId, 'run-recovered')

    const active = registry.startRun({
      sessionId: session.sessionId,
      runId: runState.runId,
      getRecordedFailure: () =>
        runState.policyDeniedFailureMessage
          ? { message: runState.policyDeniedFailureMessage, errorCode: 'TOOL_POLICY_DENIED' }
          : runState.recordedFailureMessage,
      execute: async () => {
        // Turn 1: agent probes ~/.phi/runtime/testwrite and gets hard-denied.
        persistSessionEvent(
          runState,
          {
            type: 'tool_policy_denied',
            toolCallId: 'tc-deny-1',
            toolName: 'bash',
            reason:
              'The command would change /home/dengxsh/.phi/runtime/testwrite. Phi never lets commands change shell profiles, credentials or tool configuration in the home directory; ask the user to make this change themselves.'
          },
          deps
        )
        assert.ok(runState.policyDeniedFailureMessage)
        assert.equal(runState.policyDeniedRecoveryStage, 'denied_in_current_turn')

        // Same-turn sibling tool completion must NOT clear the denial.
        persistSessionEvent(
          runState,
          {
            type: 'tool_execution_end',
            toolCallId: 'tc-sibling-1',
            toolName: 'read',
            isError: false,
            result: { content: [{ type: 'text', text: 'ok' }] }
          },
          deps
        )
        assert.ok(runState.policyDeniedFailureMessage)

        // Turn 2: model adapts and runs a legitimate tool that succeeds.
        persistSessionEvent(runState, { type: 'turn_start' }, deps)
        assert.equal(runState.policyDeniedRecoveryStage, 'awaiting_recovery_tool')

        persistSessionEvent(
          runState,
          {
            type: 'tool_execution_start',
            toolCallId: 'tc-recover-1',
            toolName: 'write',
            args: { path: 'scripts/run_wgcna.R' }
          },
          deps
        )
        persistSessionEvent(
          runState,
          {
            type: 'tool_execution_end',
            toolCallId: 'tc-recover-1',
            toolName: 'write',
            isError: false,
            result: { content: [{ type: 'text', text: 'wrote scripts/run_wgcna.R' }] }
          },
          deps
        )
        assert.equal(runState.policyDeniedFailureMessage, undefined)
        assert.equal(runState.recordedFailureMessage, undefined)
        assert.equal(runState.policyDeniedRecoveryStage, undefined)

        // Closing assistant message settles cleanly with deliverables intact.
        persistSessionEvent(
          runState,
          {
            type: 'message_end',
            message: {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: 'Done.\n<!-- phi:deliverables ["scripts/run_wgcna.R"] -->'
                }
              ],
              stopReason: 'stop'
            }
          },
          deps
        )
        assert.deepEqual(runState.finalDeliverablePaths, ['scripts/run_wgcna.R'])
      }
    })
    await active.done

    const events = readSessionEvents(session.sessionId).filter((e) => e.runId === runState.runId)
    assert.ok(events.some((e) => e.type === 'approval_denied'))
    assert.equal(events.at(-1)?.type, 'run_completed')
    assert.equal(
      events.some((e) => e.type === 'run_failed'),
      false
    )
    const manifest = listPhiSessions().find((m) => m.sessionId === session.sessionId)
    assert.equal(manifest?.lastRunOutcome, 'completed')
    assert.equal(manifest?.status, 'completed_unread')
  })
})

test('unrecovered tool policy denial settles with TOOL_POLICY_DENIED and renders as policy notice instead of provider error', async () => {
  await withTempPhiDir(async (cwd) => {
    const session = createPhiSession({
      kind: 'project',
      cwd,
      cwdRealPath: cwd,
      permissionMode: 'ask'
    })
    const registry = new SessionRunnerRegistry()
    const deps = makePersistenceDeps()
    const runState = makeRunState(session.sessionId, 'run-unrecovered')

    const active = registry.startRun({
      sessionId: session.sessionId,
      runId: runState.runId,
      getRecordedFailure: () =>
        runState.policyDeniedFailureMessage
          ? { message: runState.policyDeniedFailureMessage, errorCode: 'TOOL_POLICY_DENIED' }
          : runState.recordedFailureMessage,
      execute: async () => {
        persistSessionEvent(
          runState,
          {
            type: 'tool_policy_denied',
            toolCallId: 'tc-deny-only',
            toolName: 'bash',
            reason: 'The command would change /home/dengxsh/.phi/runtime/testwrite.'
          },
          deps
        )
        persistSessionEvent(runState, { type: 'turn_start' }, deps)
        persistSessionEvent(
          runState,
          {
            type: 'message_end',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Understood.' }],
              stopReason: 'stop'
            }
          },
          deps
        )
      }
    })
    await active.done

    const events = readSessionEvents(session.sessionId).filter((e) => e.runId === runState.runId)
    const failedEvent = events.find((e) => e.type === 'run_failed')
    assert.ok(failedEvent)
    assert.equal((failedEvent as { errorCode?: unknown }).errorCode, 'TOOL_POLICY_DENIED')

    const item = chatItemFromPhiTimelineEvent(failedEvent as Record<string, unknown>)
    assert.ok(item && item.role === 'error')
    assert.equal(item.noticeKind, 'tool_policy_denied')

    setUiLanguage('zh-CN')
    assert.equal(chatEventCopy.noticeTitle.tool_policy_denied, '操作被安全策略拦截')
    setUiLanguage('en')
    assert.equal(chatEventCopy.noticeTitle.tool_policy_denied, 'Action blocked by security policy')
  })
})

test('duplicate tool_policy_denied replay does not overwrite reason or re-poison a recovered run', async () => {
  await withTempPhiDir(async (cwd) => {
    const session = createPhiSession({
      kind: 'project',
      cwd,
      cwdRealPath: cwd,
      permissionMode: 'auto'
    })
    const deps = makePersistenceDeps()
    const runState = makeRunState(session.sessionId, 'run-dedupe-replay')

    persistSessionEvent(
      runState,
      {
        type: 'tool_policy_denied',
        toolCallId: 'tc-dup-1',
        toolName: 'bash',
        reason: 'Original denial reason'
      },
      deps
    )
    assert.equal(runState.policyDeniedFailureMessage, 'Original denial reason')

    // Immediate duplicate replay with different reason text must not overwrite the original reason.
    persistSessionEvent(
      runState,
      {
        type: 'tool_policy_denied',
        toolCallId: 'tc-dup-1',
        toolName: 'bash',
        reason: 'Late duplicate reason'
      },
      deps
    )
    assert.equal(runState.policyDeniedFailureMessage, 'Original denial reason')

    // Recover in Turn 2.
    persistSessionEvent(runState, { type: 'turn_start' }, deps)
    persistSessionEvent(
      runState,
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-ok-2',
        toolName: 'read',
        isError: false,
        result: { content: [{ type: 'text', text: 'ok' }] }
      },
      deps
    )
    assert.equal(runState.policyDeniedFailureMessage, undefined)

    // Late duplicate replay of the already-processed denial must NOT re-poison the recovered run.
    persistSessionEvent(
      runState,
      {
        type: 'tool_policy_denied',
        toolCallId: 'tc-dup-1',
        toolName: 'bash',
        reason: 'Late duplicate reason'
      },
      deps
    )
    assert.equal(runState.policyDeniedFailureMessage, undefined)
    assert.equal(runState.recordedFailureMessage, undefined)
    assert.equal(runState.policyDeniedRecoveryStage, undefined)
  })
})

test('background specialist delegation launch in a subsequent turn recovers an earlier policy denial', async () => {
  await withTempPhiDir(async (cwd) => {
    const session = createPhiSession({
      kind: 'project',
      cwd,
      cwdRealPath: cwd,
      permissionMode: 'auto'
    })
    const deps = makePersistenceDeps()
    const runState = makeRunState(session.sessionId, 'run-bg-recover')

    persistSessionEvent(
      runState,
      {
        type: 'tool_policy_denied',
        toolCallId: 'tc-deny-bg',
        toolName: 'bash',
        reason: 'Blocked probe'
      },
      deps
    )
    persistSessionEvent(runState, { type: 'turn_start' }, deps)
    persistSessionEvent(
      runState,
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-agent-bg',
        toolName: 'agent',
        args: { task: 'run analysis in workspace' }
      },
      deps
    )
    persistSessionEvent(
      runState,
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-agent-bg',
        toolName: 'agent',
        isError: false,
        result: {
          content: [{ type: 'text', text: 'started' }],
          details: { kind: 'agent_started', agent: 'bio-agent', agentRunId: 'child-1' }
        }
      },
      deps
    )

    assert.equal(runState.policyDeniedFailureMessage, undefined)
    assert.equal(runState.recordedFailureMessage, undefined)
    assert.equal(runState.policyDeniedRecoveryStage, undefined)
  })
})

test('a second distinct tool_policy_denied after recovery fails the run with the new denial reason', async () => {
  await withTempPhiDir(async (cwd) => {
    const session = createPhiSession({
      kind: 'project',
      cwd,
      cwdRealPath: cwd,
      permissionMode: 'auto'
    })
    const deps = makePersistenceDeps()
    const runState = makeRunState(session.sessionId, 'run-second-denial')

    persistSessionEvent(
      runState,
      {
        type: 'tool_policy_denied',
        toolCallId: 'tc-deny-first',
        toolName: 'bash',
        reason: 'First blocked probe'
      },
      deps
    )
    persistSessionEvent(runState, { type: 'turn_start' }, deps)
    persistSessionEvent(
      runState,
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-recover-mid',
        toolName: 'write',
        isError: false,
        result: { content: [{ type: 'text', text: 'ok' }] }
      },
      deps
    )
    assert.equal(runState.policyDeniedFailureMessage, undefined)

    persistSessionEvent(
      runState,
      {
        type: 'tool_policy_denied',
        toolCallId: 'tc-deny-second',
        toolName: 'bash',
        reason: 'Second unrecovered block'
      },
      deps
    )
    assert.equal(runState.policyDeniedFailureMessage, 'Second unrecovered block')
    assert.equal(runState.recordedFailureMessage, 'Second unrecovered block')
    assert.equal(runState.policyDeniedRecoveryStage, 'denied_in_current_turn')
  })
})

function renderChatBubblesMarkup(items: readonly ChatItem[]): string {
  const messages = items.filter(
    (item): item is ChatMessage =>
      item.role === 'user' ||
      item.role === 'assistant' ||
      item.role === 'thinking' ||
      item.role === 'error' ||
      item.role === 'warning'
  )
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      ...messages.map((message) =>
        createElement(ChatBubble, {
          key: message.id,
          message,
          onGoSettings: () => undefined,
          onOpenBackgroundJobs: () => undefined
        })
      )
    )
  )
}

test('real UI E2E: recovered policy denial renders clean completed ChatBubble markup with zero error notices across live stream and history restore', async () => {
  await withTempPhiDir(async (cwd) => {
    const session = createPhiSession({
      kind: 'project',
      cwd,
      cwdRealPath: cwd,
      permissionMode: 'auto'
    })
    const deps = makePersistenceDeps()
    const runState = makeRunState(session.sessionId, 'run-ui-e2e-recovered')
    const liveEvents: AgentEventSummary[] = []
    const registry = new SessionRunnerRegistry({
      onSessionEvent: (_sessionId, event) => {
        liveEvents.push(event as unknown as AgentEventSummary)
      }
    })

    const active = registry.startRun({
      sessionId: session.sessionId,
      runId: runState.runId,
      getRecordedFailure: () =>
        runState.policyDeniedFailureMessage
          ? {
              message: runState.policyDeniedFailureMessage,
              errorCode: TOOL_POLICY_DENIED_ERROR_CODE
            }
          : runState.recordedFailureMessage,
      execute: async () => {
        const denied = persistSessionEvent(
          runState,
          {
            type: 'tool_policy_denied',
            toolCallId: 'tc-deny-ui-1',
            toolName: 'bash',
            reason:
              'The command would change /home/dengxsh/.phi/runtime/testwrite. Phi never lets commands change shell profiles, credentials or tool configuration in the home directory; ask the user to make this change themselves.'
          },
          deps
        )
        liveEvents.push(denied as unknown as AgentEventSummary)
        persistSessionEvent(runState, { type: 'turn_start' }, deps)
        persistSessionEvent(
          runState,
          {
            type: 'tool_execution_start',
            toolCallId: 'tc-write-ui-1',
            toolName: 'write',
            args: { path: 'scripts/run_wgcna.R' }
          },
          deps
        )
        persistSessionEvent(
          runState,
          {
            type: 'tool_execution_end',
            toolCallId: 'tc-write-ui-1',
            toolName: 'write',
            isError: false,
            result: { content: [{ type: 'text', text: 'wrote scripts/run_wgcna.R' }] }
          },
          deps
        )
        const closing = persistSessionEvent(
          runState,
          {
            type: 'message_end',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'WGCNA analysis finished cleanly.' }],
              stopReason: 'stop'
            }
          },
          deps
        )
        liveEvents.push(closing as unknown as AgentEventSummary)
      }
    })
    await active.done

    setUiLanguage('zh-CN')
    const restoredItems = chatItemsFromSessionMessages(
      readSessionEvents(session.sessionId).map((event) => ({ source: 'phi', ...event }))
    )
    const liveItems = reduceAgentEventBatch(createAgentEventReducerState(), liveEvents).messages

    for (const [label, items] of [
      ['restored', restoredItems],
      ['live', liveItems]
    ] as const) {
      const markup = renderChatBubblesMarkup(items)
      assert.equal(
        markup.includes('data-notice-level="error"'),
        false,
        `${label} UI must not render any error notice row`
      )
      assert.equal(
        markup.includes('模型请求没有完成'),
        false,
        `${label} UI must not render provider failure text`
      )
      assert.equal(markup.includes('请求失败'), false, `${label} UI must not render 请求失败`)
      assert.equal(
        markup.includes('WGCNA analysis finished cleanly.'),
        true,
        `${label} UI must render the completed assistant reply`
      )
    }
  })
})

test('real UI E2E: unrecovered policy denial renders policy title + collapsed detail preview in ChatBubble without misclassifying as provider failure', async () => {
  await withTempPhiDir(async (cwd) => {
    const session = createPhiSession({
      kind: 'project',
      cwd,
      cwdRealPath: cwd,
      permissionMode: 'ask'
    })
    const deps = makePersistenceDeps()
    const runState = makeRunState(session.sessionId, 'run-ui-e2e-unrecovered')
    const liveEvents: AgentEventSummary[] = []
    const registry = new SessionRunnerRegistry({
      onSessionEvent: (_sessionId, event) => {
        liveEvents.push(event as unknown as AgentEventSummary)
      }
    })

    const active = registry.startRun({
      sessionId: session.sessionId,
      runId: runState.runId,
      getRecordedFailure: () =>
        runState.policyDeniedFailureMessage
          ? {
              message: runState.policyDeniedFailureMessage,
              errorCode: TOOL_POLICY_DENIED_ERROR_CODE
            }
          : runState.recordedFailureMessage,
      execute: async () => {
        const denied = persistSessionEvent(
          runState,
          {
            type: 'tool_policy_denied',
            toolCallId: 'tc-deny-ui-2',
            toolName: 'bash',
            reason:
              'The command would change /home/dengxsh/.phi/runtime/testwrite. Phi never lets commands change shell profiles, credentials or tool configuration in the home directory; ask the user to make this change themselves.'
          },
          deps
        )
        liveEvents.push(denied as unknown as AgentEventSummary)
        persistSessionEvent(runState, { type: 'turn_start' }, deps)
      }
    })
    await active.done

    const restoredItems = chatItemsFromSessionMessages(
      readSessionEvents(session.sessionId).map((event) => ({ source: 'phi', ...event }))
    )
    const liveItems = reduceAgentEventBatch(createAgentEventReducerState(), liveEvents).messages

    for (const [lang, expectedTitle] of [
      ['zh-CN', '操作被安全策略拦截'],
      ['en', 'Action blocked by security policy']
    ] as const) {
      setUiLanguage(lang)
      for (const [label, items] of [
        ['restored', restoredItems],
        ['live', liveItems]
      ] as const) {
        const markup = renderChatBubblesMarkup(items)
        assert.equal(
          markup.includes('data-notice-level="error"'),
          true,
          `${label} (${lang}) UI must render an error NoticeRow`
        )
        assert.equal(
          markup.includes(expectedTitle),
          true,
          `${label} (${lang}) UI must show policy-denial title`
        )
        assert.equal(
          markup.includes('The command would change /home/dengxsh/.phi/runtime/testwrite.'),
          true,
          `${label} (${lang}) collapsed NoticeRow must preview the blocked-command reason`
        )
        assert.equal(
          markup.includes('模型请求没有完成'),
          false,
          `${label} (${lang}) UI must never show provider failure copy`
        )
        assert.equal(
          markup.includes('请求失败'),
          false,
          `${label} (${lang}) UI must never show 请求失败`
        )
      }
    }

    // Contrast: a real provider failure (no TOOL_POLICY_DENIED) still renders as Request failed.
    setUiLanguage('zh-CN')
    const providerFailed = chatItemFromPhiTimelineEvent({
      type: 'run_failed',
      runId: 'run-provider-err',
      errorMessage: '429 rate limit exceeded'
    })
    assert.ok(providerFailed)
    const providerMarkup = renderChatBubblesMarkup([providerFailed])
    assert.equal(providerMarkup.includes('data-notice-level="error"'), true)
    assert.equal(providerMarkup.includes('操作被安全策略拦截'), false)
  })
})

test('remote ssh runtime prompt marks ~/.phi/runtime as protected read-only for shell commands', () => {
  assert.match(
    MAIN_PROMPT_MODULES['env/remote-ssh-runtime'],
    /protected read-only managed directories for shell commands/
  )
})
