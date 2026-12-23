import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { boundedGatewayStream } from '../src/main/agent/engine/in-process/model-gateway-stream'
import { ChatBubble } from '../src/renderer/src/components/chat/ChatBubble'
import { MarkdownSmilesTokenView } from '../src/renderer/src/components/markdown/MarkdownSmilesToken'
import { PlanRunRecord } from '../src/renderer/src/features/plan/PlanRunPanel'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import { chatItemFromPhiTimelineEvent } from '../src/renderer/src/lib/chatItems'
import type { ChatMessage } from '../src/renderer/src/types'
import { createTheme, ThemeProvider } from '@mui/material'

afterEach(() => setUiLanguage('en'))

function render(message: ChatMessage): string {
  return renderToStaticMarkup(
    createElement(ChatBubble, {
      message,
      onGoSettings: () => undefined,
      onOpenBackgroundJobs: () => undefined
    })
  )
}

test('warning notices render as a collapsed row with a localized title', () => {
  const item = chatItemFromPhiTimelineEvent({
    type: 'mcp_servers_skipped',
    eventId: 'm1',
    skippedMcpServers: [{ name: 'github', reason: 'connect_failed' }]
  })
  assert.ok(item && 'content' in item)
  setUiLanguage('en')
  const en = render(item as ChatMessage)
  assert.match(en, /role="button"/)
  assert.match(en, /aria-expanded="false"/)
  assert.match(en, /data-notice-level="warning"/)
  assert.match(en, /Some connectors are unavailable/)
  assert.doesNotMatch(en, /Connectors not enabled for this conversation/)
  setUiLanguage('zh-CN')
  assert.match(render(item as ChatMessage), /部分连接器未启用/)
})

test('error notices show human-readable guidance in the one-line title and keep raw details hidden', () => {
  const item = chatItemFromPhiTimelineEvent({
    type: 'run_failed',
    eventId: 'f1',
    runId: 'r1',
    errorMessage: 'MCP discovery failed'
  })
  assert.ok(item && 'content' in item)
  setUiLanguage('en')
  const html = render(item as ChatMessage)
  assert.match(html, /data-notice-level="error"/)
  assert.match(html, /Request failed/)
  assert.match(html, /The model request did not complete/)
  assert.doesNotMatch(html, /MCP discovery failed/)
  assert.doesNotMatch(html, /Original error/)
})

test('end-to-end: gateway 402 billing error renders actionable balance guidance instead of raw Model request failed', async () => {
  const encoder = new TextEncoder()
  const upstreamFrame = encoder.encode(
    `data: ${JSON.stringify({
      type: 'error',
      reason: 'error',
      error: {
        errorMessage: '402 Insufficient Balance sk-secret-token-999',
        errorStatus: 402
      }
    })}\n\ndata: [DONE]\n\n`
  )
  const stream = boundedGatewayStream(
    new ReadableStream({
      start(controller) {
        controller.enqueue(upstreamFrame)
        controller.close()
      }
    }),
    new AbortController(),
    { provider: 'deepseek', id: 'deepseek-chat', api: 'openai-completions' },
    () => undefined
  )
  const wireText = await new Response(stream).text()
  const wireEvent = JSON.parse(wireText.split('\n')[0].slice(6)) as {
    error: { errorMessage: string; providerError?: unknown }
  }
  assert.equal(wireEvent.error.errorMessage, 'Model request failed')

  const item = chatItemFromPhiTimelineEvent({
    type: 'run_failed',
    eventId: 'f-billing',
    runId: 'r-billing',
    errorMessage: wireEvent.error.errorMessage,
    providerError: wireEvent.error.providerError as ChatMessage['providerError']
  })
  assert.ok(item && 'content' in item)

  setUiLanguage('zh-CN')
  const zhHtml = render(item as ChatMessage)
  assert.match(zhHtml, /deepseek 账户余额不足/)
  assert.match(zhHtml, /充值/)
  assert.match(zhHtml, /去配置 Provider/)
  assert.doesNotMatch(zhHtml, /Model request failed/)
  assert.doesNotMatch(zhHtml, /原始错误/)
  assert.doesNotMatch(zhHtml, /sk-secret-token-999/)

  setUiLanguage('en')
  const enHtml = render(item as ChatMessage)
  assert.match(enHtml, /Insufficient balance for deepseek/)
  assert.match(enHtml, /Open provider settings/)
  assert.doesNotMatch(enHtml, /Model request failed/)
})

test('model migration is an info-level notice', () => {
  const item = chatItemFromPhiTimelineEvent({ type: 'model_selection_migrated', eventId: 'x' })
  assert.ok(item && 'content' in item)
  assert.match(render(item as ChatMessage), /data-notice-level="info"/)
})

test('work mode and finished plan records show their meaningful text without opening a notice', () => {
  setUiLanguage('zh-CN')
  const mode = chatItemFromPhiTimelineEvent({
    type: 'work_mode_selected',
    execute: true,
    reason: '任务可以并行执行'
  })
  assert.ok(mode && 'content' in mode)
  const modeHtml = render(mode as ChatMessage)
  assert.match(modeHtml, /智能体选择了：规划并执行 — 任务可以并行执行/)
  assert.doesNotMatch(modeHtml, /role="button"/)

  const finished = chatItemFromPhiTimelineEvent({
    type: 'plan_run_finished',
    state: {
      id: 'plan-1',
      status: 'completed',
      replans: 0,
      createdAt: '2026-10-24T00:00:00.000Z',
      updatedAt: '2026-10-24T00:00:01.000Z',
      goal: '完成界面修复',
      steps: []
    }
  })
  assert.ok(finished && finished.role === 'plan_run')
  if (!finished || finished.role !== 'plan_run') return
  const finishedHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunRecord, { run: finished.run })
    )
  )
  assert.match(finishedHtml, /完成界面修复/)
  assert.match(finishedHtml, /已完成/)

  setUiLanguage('en')
  assert.match(render(mode as ChatMessage), /Agent selected: Plan and execute/)
  const englishRecord = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(PlanRunRecord, { run: finished.run })
    )
  )
  assert.match(englishRecord, /完成界面修复/)
  assert.match(englishRecord, /Completed/)
})

test('remote Skill sync warnings show safe resource names and sanitized failure reasons in the current language', () => {
  const item = chatItemFromPhiTimelineEvent({
    type: 'remote_skill_sync_failed',
    eventId: 'skill-sync',
    remoteSkillSyncNotice: {
      failedSkillNames: ['stage-failed', '/private/skill'],
      failureDetails: [
        {
          name: 'stage-failed',
          reason: 'Skill resource contains an unsafe symlink: /Users/alice/secret.key'
        }
      ],
      omittedSkillCount: 1,
      projectScanFailed: true
    }
  })
  assert.ok(item && 'content' in item)
  setUiLanguage('en')
  assert.match(render(item as ChatMessage), /Some remote Skills were not synced/)
  assert.match(item.content, /stage-failed \(Skill resource contains an unsafe symlink\)/)
  assert.match(item.content, /server project/)
  assert.doesNotMatch(item.content, /private/)
  assert.doesNotMatch(item.content, /alice/)
  setUiLanguage('zh-CN')
  assert.match(render(item as ChatMessage), /部分远端 Skill 未同步/)
  assert.match(item.content, /另有 1 个 Skill/)
})

test('visually-hidden labels in NoticeRow and MarkdownSmilesTokenView use 1px sizing instead of 100%', () => {
  const failedItem = chatItemFromPhiTimelineEvent({
    type: 'run_failed',
    eventId: 'f-size',
    runId: 'r-size',
    errorMessage: 'Cursor stream ended before turnEnded'
  })
  assert.ok(failedItem && 'content' in failedItem)
  const noticeHtml = render(failedItem as ChatMessage)
  const noticeClipRule = noticeHtml.match(/\{[^{}]*clip:rect\(0 0 0 0\)[^{}]*\}/)?.[0]
  assert.ok(noticeClipRule, 'expected visually-hidden CSS rule in NoticeRow markup')
  assert.match(noticeClipRule, /width:1px/)
  assert.match(noticeClipRule, /height:1px/)
  assert.match(noticeClipRule, /margin:-1px/)
  assert.doesNotMatch(noticeClipRule, /width:100%/)
  assert.doesNotMatch(noticeClipRule, /height:100%/)

  const smilesHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(MarkdownSmilesTokenView, { smiles: 'CCO' })
    )
  )
  const smilesClipRule = smilesHtml.match(/\{[^{}]*clip:rect\(0, 0, 0, 0\)[^{}]*\}/)?.[0]
  assert.ok(smilesClipRule, 'expected visually-hidden CSS rule in MarkdownSmilesTokenView markup')
  assert.match(smilesClipRule, /width:1px/)
  assert.match(smilesClipRule, /height:1px/)
  assert.match(smilesClipRule, /margin:-1px/)
  assert.doesNotMatch(smilesClipRule, /width:100%/)
  assert.doesNotMatch(smilesClipRule, /height:100%/)
})

test('remote runtime HTTP 403 run_failed stays a runtime_failure notice and is not hijacked as a model provider error', async () => {
  const { chatItemFromPhiTimelineEvent } =
    await import('../src/renderer/src/features/chat/lib/chatTimelineNotices')
  setUiLanguage('zh-CN')
  const item = chatItemFromPhiTimelineEvent({
    type: 'run_failed',
    eventId: 'evt-remote-omp-403',
    runId: 'run-remote-omp-403',
    errorCode: 'REMOTE_OMP_DOWNLOAD_FAILED',
    errorDetail: { cause: 'http', httpStatus: 403, attempts: 3 },
    errorMessage: 'HTTP 403 Forbidden',
    providerError: { kind: 'rate_limit', provider: 'openai' }
  })
  assert.ok(item)
  assert.equal(item.role, 'error')
  assert.equal(item.noticeKind, 'runtime_failure')
  assert.equal(item.providerError, undefined)

  const html = renderToStaticMarkup(createElement(ChatBubble, { message: item }))
  assert.match(html, /运行时错误/)
  assert.match(html, /远程运行时下载失败（HTTP 403）/)
  assert.match(html, /remote-omp-preseed\.md/)
  assert.doesNotMatch(html, /打开模型设置|Provider 需要处理|请求过于频繁/)
})

test('ChatBubble redacts secrets in historical context compaction failure messages', () => {
  setUiLanguage('zh-CN')
  const html = renderToStaticMarkup(
    createElement(ChatBubble, {
      message: {
        id: 'compact-err-1',
        role: 'error',
        content: '上下文压缩失败：Request failed with sk-historicalsecret1234567890',
        contextCompaction: { action: 'compact' }
      }
    })
  )
  assert.doesNotMatch(html, /sk-historicalsecret1234567890/)
  assert.match(html, /\[redacted\]/)
})

test('context_maintenance_notice redacts inline secrets from historical noticeText', () => {
  setUiLanguage('en')
  const item = chatItemFromPhiTimelineEvent({
    type: 'context_maintenance_notice',
    eventId: 'maint-1',
    noticeLevel: 'warning',
    noticeText: 'Shake failed with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'
  })
  assert.ok(item)
  assert.doesNotMatch(item.content, /eyJhbGciOiJIUzI1NiJ9/)
  assert.match(item.content, /Bearer \[redacted\]/)
})

test('equivalent error deduplication does not swallow a plain provider error into a noticeKind or olderKernelBusy card', async () => {
  const { findEquivalentErrorMessageIndex, mergeEquivalentErrorDetail } =
    await import('../src/renderer/src/lib/chatErrorDeduplication')
  const items: ChatItem[] = [
    {
      id: 'notice-1',
      role: 'error',
      runId: 'run-dedup-1',
      noticeKind: 'runtime_failure',
      content: 'Model request failed'
    },
    {
      id: 'busy-1',
      role: 'error',
      runId: 'run-dedup-1',
      olderKernelBusy: { pid: 123, startedAt: '2026-01-01T00:00:00Z' } as never,
      content: 'Model request failed'
    }
  ]

  assert.equal(
    findEquivalentErrorMessageIndex(items, 'Model request failed', { runId: 'run-dedup-1' }),
    -1
  )
  assert.equal(
    mergeEquivalentErrorDetail(
      items,
      'Model request failed',
      { kind: 'billing', provider: 'deepseek', httpStatus: 402 },
      { runId: 'run-dedup-1' }
    ),
    false
  )
  assert.equal('providerError' in items[0], false)
  assert.equal('providerError' in items[1], false)
})

test('run_interrupted renders as a flat status line without a redundant nested collapsible notice', () => {
  setUiLanguage('zh-CN')
  const interrupted = chatItemFromPhiTimelineEvent({
    type: 'run_interrupted',
    eventId: 'int-1'
  })
  assert.ok(interrupted && 'content' in interrupted)
  assert.equal((interrupted as ChatMessage).interruptedReason, undefined)
  const html = render(interrupted as ChatMessage)
  assert.match(html, /role="status"/)
  assert.match(html, /align-items:flex-start/)
  assert.match(html, /运行已中断。/)
  assert.doesNotMatch(html, /role="button"/)
  assert.doesNotMatch(html, /aria-expanded/)

  const restarted = chatItemFromPhiTimelineEvent({
    type: 'run_interrupted',
    eventId: 'int-2',
    reason: 'app_restarted'
  })
  assert.ok(restarted && 'content' in restarted)
  assert.equal((restarted as ChatMessage).interruptedReason, 'app_restarted')
  const restartedHtml = render(restarted as ChatMessage)
  assert.match(restartedHtml, /role="status"/)
  assert.match(restartedHtml, /align-items:flex-start/)
  assert.match(restartedHtml, /应用重启/)
  assert.doesNotMatch(restartedHtml, /role="button"/)
})
