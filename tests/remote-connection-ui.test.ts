import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'

import { ChatComposerNotifications } from '../src/renderer/src/features/chat/components/ChatComposerNotifications'
import { RemoteConnectionNotice } from '../src/renderer/src/features/project/components/RemoteConnectionNotice'
import { shouldRetryRemoteReads } from '../src/renderer/src/features/project/lib/remoteConnectionUi'
import { formatRemoteConnectionDetail } from '../src/renderer/src/lib/remoteConnectionPresentation'
import { applyRemoteProjectConnectionChange } from '../src/renderer/src/useProjects'
import type { Project } from '../src/renderer/src/types'

function markup(
  phase:
    | 'offline'
    | 'identity_failed'
    | 'authentication_failed'
    | 'configuration_failed'
    | 'connecting'
    | 'reachable',
  message = '连接状态消息',
  suggestion = '处理建议',
  compact = false,
  startupProgress?: {
    kind: 'remote-omp-download'
    bytesReceived: number
    totalBytes?: number
    attempt: number
  }
): string {
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(RemoteConnectionNotice, {
        hostAlias: 'cluster',
        connection: { phase, message, suggestion, startupProgress },
        onRetry: () => undefined,
        onOpenRemoteSettings: () => undefined,
        compact
      })
    )
  )
}

setUiLanguage('zh-CN')

test('remote connection notice gives recovery guidance without hiding saved work', () => {
  assert.match(markup('offline'), /cluster · 连接状态消息/)
  assert.match(markup('offline'), /对话历史和草稿仍可查看/)
  assert.match(markup('offline'), /先在服务器核对/)
  assert.match(markup('identity_failed'), /处理建议/)
  assert.match(markup('identity_failed'), /aria-label="重连"/)
  assert.match(markup('identity_failed'), /设置 → 远程/)
  assert.match(markup('authentication_failed'), /设置 → 远程/)
  assert.match(markup('configuration_failed'), /设置 → 远程/)
  assert.match(
    markup(
      'authentication_failed',
      'SSH 认证失败后处于冷却期，剩余约 8 分钟',
      '在设置里点测试连接可立即重试；不要反复连接。',
      true
    ),
    /在设置里点测试连接可立即重试/
  )
  assert.match(markup('connecting'), /role="progressbar"/)
  assert.doesNotMatch(markup('connecting'), /MuiAlert-root|disabled/)
  assert.equal(markup('reachable'), '')
})

test('remote connection notice localizes remote runtime download progress', () => {
  setUiLanguage('en')
  assert.match(markup('connecting', '正在连接服务器'), /Connecting to server/)
  assert.doesNotMatch(markup('connecting', '正在连接服务器'), /正在连接服务器/)
  assert.match(
    markup('connecting', 'ignored', '', false, {
      kind: 'remote-omp-download',
      bytesReceived: 45,
      totalBytes: 100,
      attempt: 2
    }),
    /Downloading remote runtime 45% · attempt 2/
  )
  setUiLanguage('zh-CN')
  assert.match(
    markup('connecting', 'ignored', '', false, {
      kind: 'remote-omp-download',
      bytesReceived: 45,
      totalBytes: 100,
      attempt: 2
    }),
    /正在下载远程运行时 45% · 第 2 次尝试/
  )
})

test('remote connection events update only their SSH project, then retry only reads on recovery', () => {
  const remote = {
    id: 'remote',
    location: { kind: 'ssh', hostProfileId: 'host', remoteRoot: '/work', canonicalRoot: '/work' },
    remoteReachability: 'offline'
  } as Project
  const local = {
    id: 'local',
    location: { kind: 'local', path: '/work', realPath: '/work' }
  } as Project
  const next = applyRemoteProjectConnectionChange([remote, local], {
    projectId: 'remote',
    state: { phase: 'reachable' }
  })
  assert.equal(next[0].remoteConnection?.phase, 'reachable')
  assert.equal(next[0].remoteReachability, 'reachable')
  assert.equal(next[1], local)
  assert.equal(shouldRetryRemoteReads('offline', 'reachable'), true)
  assert.equal(shouldRetryRemoteReads('identity_failed', 'reachable'), true)
  assert.equal(shouldRetryRemoteReads(null, 'reachable'), false)
  assert.equal(shouldRetryRemoteReads('offline', 'connecting'), false)
})

test('composer notifications dock renders remote connection status above composer and stacks with other items', () => {
  setUiLanguage('zh-CN')
  const renderDock = (
    phase: 'offline' | 'identity_failed' | 'connecting' | 'reachable',
    queuedRun?: { runId: string; position: number } | null
  ): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(ChatComposerNotifications, {
          messages: [],
          sessionScopeKey: 'session-remote',
          enabled: false,
          queuedRun: queuedRun ?? null,
          remoteConnection: {
            hostAlias: 'GPU',
            connection: {
              phase,
              message: phase === 'offline' ? '远程内核已被另一个连接接管' : '服务器主机密钥变化',
              suggestion: '点击重连以重新接管远程执行主机。'
            },
            onRetry: () => undefined,
            onOpenRemoteSettings: () => undefined
          },
          onPrefillPrompt: () => undefined
        })
      )
    )

  const offlineHtml = renderDock('offline')
  assert.match(offlineHtml, /data-remote-connection-phase="offline"/)
  assert.match(offlineHtml, /GPU · 远程内核已被另一个连接接管/)
  assert.match(offlineHtml, /aria-label="重连"/)
  assert.match(offlineHtml, /aria-label="关闭远程连接提示"/)

  const blockedHtml = renderDock('identity_failed')
  assert.match(blockedHtml, /data-remote-connection-phase="identity_failed"/)
  assert.match(blockedHtml, /设置 → 远程/)

  const connectingHtml = renderDock('connecting')
  assert.match(connectingHtml, /role="progressbar"/)
  assert.doesNotMatch(connectingHtml, /关闭远程连接提示/)

  assert.equal(renderDock('reachable'), '')

  const stackedHtml = renderDock('offline', { runId: 'run-1', position: 1 })
  assert.match(stackedHtml, /展开全部/)
  assert.match(stackedHtml, /GPU · 远程内核已被另一个连接接管/)
  assert.match(stackedHtml, /排队中/)

  // Icon-only reconnect button has aria-label without visible button text
  assert.doesNotMatch(offlineHtml, /aria-label="重连"[^>]*>[^<]*重连/)
  // CJK detail joins cleanly without stray Latin space after full-width period
  assert.equal(
    formatRemoteConnectionDetail(
      { phase: 'offline', suggestion: '请重新连接。' },
      'offline'
    ),
    '请重新连接。对话历史和草稿仍可查看；写入或命令结果未知时先在服务器核对。'
  )
  setUiLanguage('en')
  assert.equal(
    formatRemoteConnectionDetail(
      { phase: 'offline', suggestion: 'Reconnect to continue.' },
      'offline'
    ),
    'Reconnect to continue. History and drafts remain available. Verify uncertain file changes or command results on the server first.'
  )
  setUiLanguage('zh-CN')
})
