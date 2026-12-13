import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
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

test('error notices keep the failure in the one-line title and hide the detail', () => {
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
  assert.match(html, /MCP discovery failed/)
  assert.doesNotMatch(html, /Original error/)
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
  assert.match(item.content, /stage-failed \(Skill resource contains an unsafe symlink: <path>\)/)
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
