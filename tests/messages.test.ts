import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import type { AppUpdateCheck, AppUpdateDownloadState } from '../src/shared/appUpdateTypes'
import type { PackageUpdateView } from '../src/shared/packageManagerTypes'
import { MessagesStore } from '../src/renderer/src/features/messages/hooks/useMessages'
import { startBackgroundPackageUpdate } from '../src/renderer/src/features/messages/MessagesPanel'
import {
  getLatestAppUpdateCheck,
  publishAppUpdateCheck,
  resetAppUpdateCheckStateForTests
} from '../src/renderer/src/lib/appUpdateStore'
import {
  appUpdateMessageId,
  buildMessages,
  filterMessagesByTab,
  formatMessageRelativeTime,
  groupMessagesByDay,
  messageIdsForContent,
  orderMessagesByReadState,
  packageUpdateMessageId,
  wrapperUpdatesGroupMessageId
} from '../src/renderer/src/features/messages/lib/messages'
import { messagesCopy } from '../src/renderer/src/features/messages/lib/messagesCopy'
import {
  MESSAGE_READ_STORAGE_KEY,
  markMessageRead,
  readMessageReadIds,
  unreadMessageCount,
  writeMessageReadIds,
  type MessageReadStorage
} from '../src/renderer/src/features/messages/lib/messageReadState'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

class MemoryStorage implements MessageReadStorage {
  readonly values = new Map<string, string>()

  getItem(key: string): string | null {
    return this.values.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value)
  }
}

function update(overrides: Partial<PackageUpdateView> = {}): PackageUpdateView {
  return {
    id: 'demo-skill',
    type: 'skill',
    title: 'Demo Skill',
    currentVersion: '1.0.0',
    newVersion: '1.1.0',
    registryId: 'official',
    registryPath: 'skills/demo-skill',
    trust: 'official',
    ...overrides
  }
}

function appUpdate(overrides: Partial<AppUpdateCheck> = {}): AppUpdateCheck {
  return {
    status: 'available',
    currentVersion: '0.1.6',
    latestVersion: '0.2.0',
    releasesUrl: 'https://github.com/Phi-Science/Phi/releases/tag/v0.2.0',
    checkedAt: '2026-10-24T10:00:00.000Z',
    ...overrides
  }
}

test.afterEach(() => setUiLanguage('en'))

test('each content package update becomes its own localized message', () => {
  const updates = [
    update({
      id: 'visualization',
      type: 'plugin',
      title: '科研绘图',
      currentVersion: '0.6.0',
      newVersion: '0.7.0'
    }),
    update({ id: 'z-skill', type: 'skill', title: 'Zeta', newVersion: '2.0.0' })
  ]

  setUiLanguage('zh-CN')
  const chinese = buildMessages({ updates, appUpdate: null })
  assert.equal(chinese.length, 2)

  const [plugin, skill] = chinese
  assert.ok(plugin)
  assert.equal(plugin.id, 'package:plugin:visualization@0.7.0')
  assert.equal(plugin.kind, 'package-update')
  assert.equal(plugin.title, 'Visualization')
  assert.equal(plugin.subtitle, '0.6.0 → 0.7.0')
  assert.equal(plugin.status, '可更新')
  assert.equal(plugin.packageType, 'plugin')
  assert.equal(plugin.packageUpdate?.id, 'visualization')

  assert.ok(skill)
  assert.equal(skill.id, 'package:skill:z-skill@2.0.0')
  assert.equal(skill.title, 'Zeta')
  assert.equal(skill.subtitle, '1.0.0 → 2.0.0')
  assert.equal(skill.status, '可更新')
  assert.equal(skill.packageType, 'skill')

  setUiLanguage('en')
  const english = buildMessages({ updates, appUpdate: null })
  assert.deepEqual(
    english.map((message) => message.id),
    chinese.map((message) => message.id)
  )
  assert.equal(english[0]?.title, 'Visualization')
  assert.equal(english[0]?.status, 'Update available')
  assert.equal(english[1]?.subtitle, '1.0.0 → 2.0.0')
})

test('package and app message ids stay stable and versioned', () => {
  const first = [update()]
  const second = [update({ newVersion: '1.2.0' })]
  assert.equal(packageUpdateMessageId(first[0]!), 'package:skill:demo-skill@1.1.0')
  assert.notEqual(packageUpdateMessageId(first[0]!), packageUpdateMessageId(second[0]!))
  assert.deepEqual(messageIdsForContent(first, appUpdate()), [
    'package:skill:demo-skill@1.1.0',
    appUpdateMessageId('0.2.0')
  ])
  assert.deepEqual(messageIdsForContent([], appUpdate()), ['app@0.2.0'])
})

test('an available app update stays one localized message', () => {
  setUiLanguage('zh-CN')
  const [chinese] = buildMessages({ updates: [], appUpdate: appUpdate() })
  assert.ok(chinese)
  assert.equal(chinese.id, 'app@0.2.0')
  assert.equal(chinese.kind, 'app-update')
  assert.equal(chinese.title, 'Phi 0.2.0 可用')
  assert.equal(chinese.subtitle, '当前版本 0.1.6')
  assert.equal(chinese.status, '可用')
  assert.equal(chinese.releasesUrl, appUpdate().releasesUrl)

  setUiLanguage('en')
  const [english] = buildMessages({ updates: [], appUpdate: appUpdate() })
  assert.ok(english)
  assert.equal(english.title, 'Phi 0.2.0 is available')
  assert.equal(english.subtitle, 'Current version 0.1.6')
  assert.equal(english.status, 'Available')
})

test('up-to-date and failed update checks produce no app message', () => {
  for (const status of ['up-to-date', 'error'] as const) {
    assert.deepEqual(
      buildMessages({ updates: [], appUpdate: appUpdate({ status, latestVersion: '0.2.0' }) }),
      []
    )
  }
})

test('unread messages stay first, then read messages in their stable order', () => {
  const messages = buildMessages({
    updates: [update({ id: 'alpha' }), update({ id: 'beta' })],
    appUpdate: appUpdate()
  })
  const read = new Set([messages[1]!.id])
  assert.deepEqual(
    orderMessagesByReadState(messages, read).map((message) => message.id),
    [messages[0]!.id, messages[2]!.id, messages[1]!.id]
  )
})

test('opening the panel does not mark read; reading one leaves the others unread', async () => {
  const messages = buildMessages({
    updates: [update({ id: 'alpha' }), update({ id: 'beta' })],
    appUpdate: appUpdate()
  })
  const ids = messages.map((message) => message.id)

  // Nothing is written just by building the list the panel renders.
  const unopened = new Set<string>()
  assert.equal(unreadMessageCount(ids, unopened), 3)

  const afterOneClick = markMessageRead(unopened, ids, ids[0]!)
  assert.equal(unreadMessageCount(ids, afterOneClick), 2)
  assert.ok(afterOneClick.has(ids[0]!))
  assert.ok(!afterOneClick.has(ids[1]!))

  // Verify real MessagesStore state transitions when opening and reading one item.
  const store = new MessagesStore()
  const previousWindow = (globalThis as { window?: unknown }).window
  try {
    ;(globalThis as { window?: unknown }).window = {
      api: {
        listPackageUpdates: async () => [update({ id: 'alpha' }), update({ id: 'beta' })]
      }
    }
    await store.refreshPackageUpdates()
    store.applyAppUpdateCheck(appUpdate())
    assert.equal(store.getSnapshot().unreadCount, 3)

    store.setActiveTab('unread')
    assert.equal(store.getSnapshot().unreadCount, 3)

    store.markRead(ids[0]!)
    assert.equal(store.getSnapshot().unreadCount, 2)
    assert.ok(store.getSnapshot().readIds.has(ids[0]!))
    assert.ok(!store.getSnapshot().readIds.has(ids[1]!))
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = previousWindow
  }
})

test('tab filtering separates all, unread, and read messages while preserving order', () => {
  const messages = orderMessagesByReadState(
    buildMessages({
      updates: [update({ id: 'alpha' }), update({ id: 'beta' })],
      appUpdate: appUpdate()
    }),
    new Set(['package:skill:beta@1.1.0'])
  )
  const readIds = new Set(['package:skill:beta@1.1.0'])

  assert.deepEqual(
    filterMessagesByTab(messages, readIds, 'all').map((m) => m.id),
    ['package:skill:alpha@1.1.0', 'app@0.2.0', 'package:skill:beta@1.1.0']
  )
  assert.deepEqual(
    filterMessagesByTab(messages, readIds, 'unread').map((m) => m.id),
    ['package:skill:alpha@1.1.0', 'app@0.2.0']
  )
  assert.deepEqual(
    filterMessagesByTab(messages, readIds, 'read').map((m) => m.id),
    ['package:skill:beta@1.1.0']
  )

  setUiLanguage('zh-CN')
  assert.equal(messagesCopy.allTab, '全部')
  assert.equal(messagesCopy.unreadTab, '未读')
  assert.equal(messagesCopy.readTab, '已读')

  setUiLanguage('en')
  assert.equal(messagesCopy.allTab, 'All')
  assert.equal(messagesCopy.unreadTab, 'Unread')
  assert.equal(messagesCopy.readTab, 'Read')
})

test('starting a package update closes the dialog before the background update finishes', async () => {
  const events: string[] = []
  const updatingKeys = new Set<string>()
  const busySnapshots: string[][] = []
  let resolveApply!: () => void
  const applyGate = new Promise<void>((resolve) => {
    resolveApply = resolve
  })

  const target = update({ id: 'alpha' })
  const task = startBackgroundPackageUpdate({
    update: target,
    updatingKeys,
    onCloseDialog: () => events.push('close'),
    onBusyChange: (keys) => busySnapshots.push([...keys]),
    applyPackageUpdate: async () => {
      events.push('apply:start')
      await applyGate
      events.push('apply:done')
    },
    refresh: async () => {
      events.push('refresh')
    }
  })

  assert.ok(task)
  // Dialog closes synchronously before the async IPC finishes, and duplicate clicks are ignored.
  assert.deepEqual(events.slice(0, 2), ['close', 'apply:start'])
  assert.deepEqual(busySnapshots, [['skill:alpha']])
  const duplicate = startBackgroundPackageUpdate({
    update: target,
    updatingKeys,
    onCloseDialog: () => events.push('duplicate-close'),
    onBusyChange: () => undefined,
    applyPackageUpdate: async () => undefined,
    refresh: async () => undefined
  })
  assert.equal(duplicate, null)

  resolveApply()
  await task
  assert.deepEqual(events, ['close', 'apply:start', 'apply:done', 'refresh'])
  assert.deepEqual(busySnapshots, [['skill:alpha'], []])
  assert.equal(updatingKeys.size, 0)

  // Failures still release busy state so the user can retry.
  const failing = startBackgroundPackageUpdate({
    update: target,
    updatingKeys,
    onCloseDialog: () => undefined,
    onBusyChange: () => undefined,
    applyPackageUpdate: async () => {
      throw new Error('network error')
    },
    refresh: async () => {
      events.push('unexpected-refresh')
    }
  })
  await failing
  assert.equal(updatingKeys.size, 0)
  assert.ok(!events.includes('unexpected-refresh'))
})

test('a newer package version makes the message unread again', () => {
  const oldIds = messageIdsForContent([update({ newVersion: '1.1.0' })], null)
  const readIds = markMessageRead(new Set(), oldIds, oldIds[0]!)
  const newerIds = messageIdsForContent([update({ newVersion: '1.2.0' })], null)

  assert.equal(unreadMessageCount(newerIds, readIds), 1)
  const next = markMessageRead(readIds, newerIds, newerIds[0]!)
  assert.deepEqual([...next].sort(), [newerIds[0]!].sort())
})

test('read ids persist under one versioned key and prune vanished messages', () => {
  const storage = new MemoryStorage()
  const ids = messageIdsForContent([update()], appUpdate())
  const stale = 'package:skill:removed@9.9.9'
  const previous = new Set([stale, ids[0]!])

  const readIds = markMessageRead(previous, ids, ids[0]!)
  writeMessageReadIds(readIds, storage)

  assert.equal(MESSAGE_READ_STORAGE_KEY, 'phi.messages-read.v1')
  assert.deepEqual([...readMessageReadIds(storage)].sort(), [ids[0]!].sort())
  assert.ok(!readMessageReadIds(storage).has(stale))
})

test('malformed and throwing storage leaves messages unread without breaking the app', () => {
  const malformed = new MemoryStorage()
  malformed.setItem(MESSAGE_READ_STORAGE_KEY, 'not json')
  assert.deepEqual(readMessageReadIds(malformed), new Set())

  const throwing: MessageReadStorage = {
    getItem() {
      throw new Error('storage denied')
    },
    setItem() {
      throw new Error('storage denied')
    }
  }
  assert.deepEqual(readMessageReadIds(throwing), new Set())
  assert.doesNotThrow(() => writeMessageReadIds(['app@0.2.0'], throwing))
  assert.doesNotThrow(() => markMessageRead(new Set(['app@0.2.0']), ['app@0.2.0'], 'app@0.2.0'))
})

test('app update message reflects live download, verifying, and ready status in both languages', () => {
  const available = appUpdate({ latestVersion: '0.2.4', currentVersion: '0.2.3' })
  const baseDownload: AppUpdateDownloadState = {
    stage: 'downloading',
    version: '0.2.4',
    downloadedBytes: 100,
    totalBytes: 200,
    percent: 45
  }

  setUiLanguage('zh-CN')
  assert.equal(
    buildMessages({ updates: [], appUpdate: available, downloadState: baseDownload })[0]?.status,
    '下载中 45%'
  )
  assert.equal(
    buildMessages({
      updates: [],
      appUpdate: available,
      downloadState: { ...baseDownload, percent: null }
    })[0]?.status,
    '下载中…'
  )
  assert.equal(
    buildMessages({
      updates: [],
      appUpdate: available,
      downloadState: { ...baseDownload, stage: 'verifying' }
    })[0]?.status,
    '校验中…'
  )
  assert.equal(
    buildMessages({
      updates: [],
      appUpdate: available,
      downloadState: { ...baseDownload, stage: 'downloaded', percent: 100 }
    })[0]?.status,
    '可安装'
  )
  // Download state for a different version must not overwrite the current update's status.
  assert.equal(
    buildMessages({
      updates: [],
      appUpdate: available,
      downloadState: { ...baseDownload, version: '0.2.3', stage: 'downloaded' }
    })[0]?.status,
    '可用'
  )

  setUiLanguage('en')
  assert.equal(
    buildMessages({ updates: [], appUpdate: available, downloadState: baseDownload })[0]?.status,
    'Downloading 45%'
  )
  assert.equal(
    buildMessages({
      updates: [],
      appUpdate: available,
      downloadState: { ...baseDownload, stage: 'verifying' }
    })[0]?.status,
    'Verifying…'
  )
  assert.equal(
    buildMessages({
      updates: [],
      appUpdate: available,
      downloadState: { ...baseDownload, stage: 'downloaded', percent: 100 }
    })[0]?.status,
    'Ready to install'
  )
})

test('manual Settings update checks sync into MessagesStore as read while background checks stay unread', () => {
  resetAppUpdateCheckStateForTests()
  try {
    const store = new MessagesStore()
    const unsubscribe = store.subscribe(() => undefined)
    try {
      const manual = appUpdate({ latestVersion: '0.2.4', currentVersion: '0.2.3' })
      publishAppUpdateCheck(manual, { userInitiated: true })

      assert.equal(getLatestAppUpdateCheck()?.latestVersion, '0.2.4')
      assert.equal(store.getSnapshot().appUpdate?.latestVersion, '0.2.4')
      assert.equal(store.getSnapshot().readIds.has(appUpdateMessageId('0.2.4')), true)

      // Transient network error preserves the already-known available update.
      publishAppUpdateCheck({ ...manual, status: 'error', error: 'offline' })
      assert.equal(store.getSnapshot().appUpdate?.latestVersion, '0.2.4')

      // Background check finding a newer version leaves it unread.
      const background = appUpdate({ latestVersion: '0.2.5', currentVersion: '0.2.3' })
      publishAppUpdateCheck(background)
      assert.equal(store.getSnapshot().appUpdate?.latestVersion, '0.2.5')
      assert.equal(store.getSnapshot().readIds.has(appUpdateMessageId('0.2.5')), false)

      // Up-to-date clears the message.
      publishAppUpdateCheck({ ...background, status: 'up-to-date' })
      assert.equal(store.getSnapshot().appUpdate, null)
    } finally {
      unsubscribe()
    }
  } finally {
    resetAppUpdateCheckStateForTests()
  }
})

test('MessagesStore archives dismissed system notices, tracks unread errors, and supports removal', () => {
  const store = new MessagesStore()
  store.archiveSystemNotice({
    id: 'toast:1',
    severity: 'error',
    message: '环境 plugin:single-cell 构建失败：could not find root\nstacktrace line 2'
  })
  store.archiveSystemNotice({
    id: 'toast:2',
    severity: 'success',
    message: '路径配置已保存。',
    markAsRead: true
  })

  const snap = store.getSnapshot()
  assert.equal(snap.systemNotices.length, 2)
  assert.equal(snap.readIds.has('toast:1'), false)
  assert.equal(snap.readIds.has('toast:2'), true)

  const messages = buildMessages({
    updates: [],
    appUpdate: null,
    systemNotices: snap.systemNotices
  })
  assert.equal(messages.length, 2)
  assert.equal(messages[0]?.kind, 'system-notice')
  assert.equal(messages[1]?.title, '环境 plugin:single-cell 构建失败：could not find root')

  store.markRead('toast:1')
  assert.equal(store.getSnapshot().readIds.has('toast:1'), true)

  store.removeMessage('toast:1')
  assert.equal(store.getSnapshot().systemNotices.length, 1)
  assert.equal(store.getSnapshot().readIds.has('toast:1'), false)
  assert.equal(store.getSnapshot().loaded, false)
})

test('jobs and messages panels place their header actions left of fullscreen scoped by active tab', () => {
  const sidePanel = readFileSync('src/renderer/src/components/WorkspaceSidePanel.tsx', 'utf8')
  const jobsClearIdx = sidePanel.indexOf('<JobsClearSlotAction')
  const messagesActionIdx = sidePanel.indexOf('<MessagesHeaderSlotAction')
  const fullscreenIdx = sidePanel.indexOf('{showLayoutAction ? (')

  assert.ok(jobsClearIdx >= 0)
  assert.ok(messagesActionIdx >= 0)
  assert.ok(fullscreenIdx > jobsClearIdx)
  assert.ok(fullscreenIdx > messagesActionIdx)
  assert.match(sidePanel, /data-phi-messages-mark-all-read="true"/)
  assert.match(sidePanel, /data-phi-messages-clear-read="true"/)

  const store = new MessagesStore()
  assert.equal(store.getSnapshot().activeTab, 'all')
  store.setActiveTab('unread')
  assert.equal(store.getSnapshot().activeTab, 'unread')
  store.setActiveTab('read')
  assert.equal(store.getSnapshot().activeTab, 'read')

  const jobsPanel = readFileSync('src/renderer/src/features/jobs/BackgroundJobsPanel.tsx', 'utf8')
  assert.doesNotMatch(jobsPanel, /jobsCopy\.clearCompleted/)
})

test('MessagesStore.markAllRead and clearReadMessages operate strictly on unread/read scopes', () => {
  const store = new MessagesStore()
  store.archiveSystemNotice({ id: 'toast:err-1', severity: 'error', message: 'Build failed' })
  store.archiveSystemNotice({
    id: 'toast:ok-1',
    severity: 'success',
    message: 'Saved',
    markAsRead: true
  })

  // clearReadMessages removes only read items and preserves unread notices.
  store.clearReadMessages()
  assert.deepEqual(
    store.getSnapshot().systemNotices.map((item) => item.id),
    ['toast:err-1']
  )
  assert.equal(store.getSnapshot().readIds.has('toast:err-1'), false)

  // markAllRead marks remaining unread items as read without deleting them.
  store.markAllRead()
  assert.equal(store.getSnapshot().systemNotices.length, 1)
  assert.equal(store.getSnapshot().readIds.has('toast:err-1'), true)

  // Now clearReadMessages clears the newly read notice.
  store.clearReadMessages()
  assert.deepEqual(store.getSnapshot().systemNotices, [])
  assert.equal(store.getSnapshot().readIds.size, 0)
})

test('MessagesStore.hasSystemNoticeContaining prevents duplicate error notices across toast and top-bar pill', () => {
  const store = new MessagesStore()
  const rawStderr =
    'dyld[26835]: Library not loaded: /Library/Frameworks/R.framework/Versions/4.4-arm64/Resources/lib/libR.dylib'
  store.archiveSystemNotice({
    id: 'toast:env-err-1',
    severity: 'error',
    message: `环境 phi:r@1 构建失败：R 运行时动态库加载失败\n${rawStderr}`
  })

  assert.equal(store.hasSystemNoticeContaining('error', rawStderr), true)
  assert.equal(store.hasSystemNoticeContaining('warning', rawStderr), false)
  assert.equal(store.hasSystemNoticeContaining('error', 'unrelated error'), false)
  assert.equal(store.hasSystemNoticeContaining('error', '   '), false)
})

test('MessagesStore.markUnread and removeMessage handle single-item actions across all message kinds', async () => {
  resetAppUpdateCheckStateForTests()
  const originalWindow = (globalThis as { window?: unknown }).window
  const storage = new MemoryStorage()
  const currentPackageUpdates: PackageUpdateView[] = [
    update({ id: 'visualization', type: 'plugin', currentVersion: '1.4.0', newVersion: '1.5.0' })
  ]
  ;(globalThis as { window?: unknown }).window = {
    localStorage: storage,
    setTimeout: () => 0,
    setInterval: () => 0,
    api: {
      listPackageUpdates: async () => currentPackageUpdates
    }
  }
  try {
    const store = new MessagesStore()
    await store.refreshPackageUpdates()
    store.applyAppUpdateCheck(appUpdate({ latestVersion: '0.2.8', currentVersion: '0.2.7' }))
    store.archiveSystemNotice({
      id: 'toast:single-1',
      severity: 'error',
      message: 'Single notice'
    })

    const pkgId = packageUpdateMessageId(currentPackageUpdates[0]!)
    const appId = appUpdateMessageId('0.2.8')

    // Mark read then mark unread again.
    store.markRead('toast:single-1')
    assert.equal(store.getSnapshot().readIds.has('toast:single-1'), true)
    store.markUnread('toast:single-1')
    assert.equal(store.getSnapshot().readIds.has('toast:single-1'), false)

    // Remove system notice, package update, and app update individually.
    store.removeMessage('toast:single-1')
    assert.deepEqual(store.getSnapshot().systemNotices, [])

    store.removeMessage(pkgId)
    assert.deepEqual(store.getSnapshot().packageUpdates, [])
    // Re-fetching the same package update version stays dismissed.
    await store.refreshPackageUpdates()
    assert.deepEqual(store.getSnapshot().packageUpdates, [])

    store.removeMessage(appId)
    assert.equal(store.getSnapshot().appUpdate, null)
    // Re-checking the same app update version stays dismissed.
    store.applyAppUpdateCheck(appUpdate({ latestVersion: '0.2.8', currentVersion: '0.2.7' }))
    assert.equal(store.getSnapshot().appUpdate, null)
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
    resetAppUpdateCheckStateForTests()
  }
})

test('messages panel uses segmented pill tabs, day-grouped notification cards, inline actions, and undo bar', () => {
  const panel = readFileSync('src/renderer/src/features/messages/MessagesPanel.tsx', 'utf8')
  assert.match(panel, /role="tablist"/)
  assert.match(panel, /layoutId=\{pillId\}/)
  assert.match(panel, /onMarkRead=\{markRead\}/)
  assert.match(panel, /onMarkUnread=\{markUnread\}/)
  assert.match(panel, /onRemoveMessage=\{removeMessage\}/)
  assert.match(panel, /<DismissUndoBar/)
  assert.match(panel, /aria-live="polite"/)

  const feed = readFileSync('src/renderer/src/features/messages/components/MessageFeed.tsx', 'utf8')
  assert.match(feed, /groupMessagesByDay/)
  assert.match(feed, /formatMessageRelativeTime/)
  assert.match(feed, /AnimatePresence/)
  assert.match(feed, /data-phi-message-group=\{group\.key\}/)
  assert.match(feed, /data-phi-message-action=\{read \? 'mark-unread' : 'mark-read'\}/)
  assert.match(feed, /data-phi-message-action="delete"/)
  assert.match(feed, /if \(event\.detail > 0\) event\.currentTarget\.blur\(\)/)

  const chrome = readFileSync(
    'src/renderer/src/features/messages/components/MessagesChrome.tsx',
    'utf8'
  )
  assert.match(chrome, /data-phi-messages-undo-bar="true"/)
  assert.match(chrome, /data-phi-messages-undo="true"/)
  assert.match(chrome, /border:\s*'1px dashed'/)
})

test('formatMessageRelativeTime and groupMessagesByDay localize relative timestamps and day sections', () => {
  const now = new Date(2026, 11, 22, 14, 30, 0).getTime()
  const eightMinAgo = new Date(now - 8 * 60_000).toISOString()
  const twoHoursAgo = new Date(now - 2 * 60 * 60_000).toISOString()
  const yesterday = new Date(2026, 11, 21, 10, 0, 0).toISOString()

  setUiLanguage('en')
  assert.equal(formatMessageRelativeTime(eightMinAgo, now), '8m')
  assert.equal(formatMessageRelativeTime(twoHoursAgo, now), '2h')
  assert.equal(formatMessageRelativeTime(yesterday, now), 'Yesterday')

  const messages = buildMessages({
    updates: [update({ id: 'pkg-1' })],
    appUpdate: null,
    systemNotices: [
      { id: 'n1', severity: 'info', message: 'First line\nDetail line', createdAt: eightMinAgo },
      { id: 'n2', severity: 'warning', message: 'Old notice', createdAt: yesterday }
    ]
  })
  assert.equal(messages[0]?.description, 'Detail line')

  const groupsEn = groupMessagesByDay(messages, now)
  assert.deepEqual(
    groupsEn.map((g) => [g.key, g.label, g.items.map((item) => item.id)]),
    [
      ['today', 'Today', ['n1']],
      ['yesterday', 'Yesterday', ['n2']],
      ['updates', 'Updates', ['package:skill:pkg-1@1.1.0']]
    ]
  )

  setUiLanguage('zh-CN')
  assert.equal(formatMessageRelativeTime(eightMinAgo, now), '8分钟前')
  assert.equal(formatMessageRelativeTime(twoHoursAgo, now), '2小时前')
  assert.equal(formatMessageRelativeTime(yesterday, now), '昨天')
  const groupsZh = groupMessagesByDay(messages, now)
  assert.deepEqual(
    groupsZh.map((g) => g.label),
    ['今天', '昨天', '可用更新']
  )

  // Unread yesterday notice + read today notice must still keep Today above Yesterday.
  setUiLanguage('en')
  const orderedWithYesterdayUnread = orderMessagesByReadState(messages, new Set(['n1']))
  assert.deepEqual(
    groupMessagesByDay(orderedWithYesterdayUnread, now).map((g) => g.key),
    ['today', 'yesterday', 'updates']
  )

  // Future / clock-skew timestamp stays consistent across group and relative time.
  const futureTimestamp = new Date(now + 12 * 60 * 60_000).toISOString()
  assert.equal(formatMessageRelativeTime(futureTimestamp, now), 'Now')
  const futureMsg = buildMessages({
    updates: [],
    appUpdate: null,
    systemNotices: [
      { id: 'n-future', severity: 'info', message: 'Skewed', createdAt: futureTimestamp }
    ]
  })
  assert.equal(groupMessagesByDay(futureMsg, now)[0]?.key, 'today')
})

test('MessagesStore.restoreMessage undoes dismissal and restores read state across message kinds', async () => {
  resetAppUpdateCheckStateForTests()
  const originalWindow = (globalThis as { window?: unknown }).window
  const storage = new MemoryStorage()
  const currentPackageUpdates: PackageUpdateView[] = [
    update({ id: 'visualization', type: 'plugin', currentVersion: '1.4.0', newVersion: '1.5.0' })
  ]
  ;(globalThis as { window?: unknown }).window = {
    localStorage: storage,
    setTimeout: () => 0,
    setInterval: () => 0,
    api: {
      listPackageUpdates: async () => currentPackageUpdates
    }
  }
  try {
    const store = new MessagesStore()
    await store.refreshPackageUpdates()
    store.applyAppUpdateCheck(appUpdate({ latestVersion: '0.2.9', currentVersion: '0.2.8' }))
    store.archiveSystemNotice({
      id: 'toast:undo-1',
      severity: 'info',
      message: 'Restorable notice',
      markAsRead: true
    })

    const initialMessages = buildMessages({
      updates: store.getSnapshot().packageUpdates,
      appUpdate: store.getSnapshot().appUpdate,
      systemNotices: store.getSnapshot().systemNotices
    })
    const noticeMsg = initialMessages.find((item) => item.id === 'toast:undo-1')!
    const pkgMsg = initialMessages.find((item) => item.kind === 'package-update')!
    const appMsg = initialMessages.find((item) => item.kind === 'app-update')!

    store.removeMessage(noticeMsg.id)
    assert.equal(store.getSnapshot().systemNotices.length, 0)
    assert.equal(store.restoreMessage({ message: noticeMsg, wasRead: true, index: 0 }), true)
    assert.equal(store.restoreMessage({ message: noticeMsg, wasRead: true, index: 0 }), false)
    assert.equal(store.getSnapshot().systemNotices.length, 1)
    assert.equal(store.getSnapshot().readIds.has(noticeMsg.id), true)

    store.removeMessage(pkgMsg.id)
    assert.equal(store.getSnapshot().packageUpdates.length, 0)
    assert.equal(store.restoreMessage({ message: pkgMsg, wasRead: false, index: 0 }), true)
    assert.equal(store.getSnapshot().packageUpdates.length, 1)
    await store.refreshPackageUpdates()
    assert.equal(store.getSnapshot().packageUpdates.length, 1)

    store.removeMessage(appMsg.id)
    assert.equal(store.getSnapshot().appUpdate, null)
    assert.equal(store.restoreMessage({ message: appMsg, wasRead: false, index: 0 }), true)
    assert.equal(store.getSnapshot().appUpdate?.latestVersion, '0.2.9')

    // Rejected restore (newer app update already active) must not clear dismissed state.
    store.removeMessage(appMsg.id)
    store.applyAppUpdateCheck(appUpdate({ latestVersion: '0.3.0', currentVersion: '0.2.8' }))
    assert.equal(store.restoreMessage({ message: appMsg, wasRead: false, index: 0 }), false)
    assert.equal(store.getSnapshot().appUpdate?.latestVersion, '0.3.0')
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
    resetAppUpdateCheckStateForTests()
  }
})

test('MessagesStore precomputes O(1) hasMessages and unreadCount across state transitions', () => {
  const store = new MessagesStore()
  assert.equal(store.getSnapshot().hasMessages, false)
  assert.equal(store.getSnapshot().unreadCount, 0)

  store.archiveSystemNotice({ id: 'n-1', severity: 'error', message: 'First error' })
  store.archiveSystemNotice({
    id: 'n-2',
    severity: 'info',
    message: 'Already read info',
    markAsRead: true
  })
  assert.equal(store.getSnapshot().hasMessages, true)
  assert.equal(store.getSnapshot().unreadCount, 1)

  store.markUnread('n-2')
  assert.equal(store.getSnapshot().unreadCount, 2)

  store.markRead('n-1')
  assert.equal(store.getSnapshot().unreadCount, 1)

  store.markAllRead()
  assert.equal(store.getSnapshot().hasMessages, true)
  assert.equal(store.getSnapshot().unreadCount, 0)

  store.clearReadMessages()
  assert.equal(store.getSnapshot().hasMessages, false)
  assert.equal(store.getSnapshot().unreadCount, 0)
})

test('aggregates multiple wrapper updates into one release-level notification', () => {
  const wrapperUpdates = [
    update({
      id: 'module-nf-core-diann',
      type: 'wrapper',
      title: 'DIA-NN',
      currentVersion: '1.0.0',
      newVersion: '1.1.0'
    }),
    update({
      id: 'module-nf-core-fastqc',
      type: 'wrapper',
      title: 'FastQC',
      currentVersion: '1.0.0',
      newVersion: '1.1.0'
    })
  ]

  assert.equal(wrapperUpdatesGroupMessageId(wrapperUpdates), 'package-group:wrapper@1.1.0')
  assert.deepEqual(messageIdsForContent(wrapperUpdates, null), ['package-group:wrapper@1.1.0'])

  // SemVer precedence: final release 1.1.0 must outrank pre-release 1.1.0-rc.1
  const mixedPreRelease = [
    update({ id: 'module-nf-core-diann', type: 'wrapper', newVersion: '1.1.0-rc.1' }),
    update({ id: 'module-nf-core-fastqc', type: 'wrapper', newVersion: '1.1.0' })
  ]
  assert.equal(wrapperUpdatesGroupMessageId(mixedPreRelease), 'package-group:wrapper@1.1.0')

  try {
    setUiLanguage('zh-CN')
    const zhMessages = buildMessages({ updates: wrapperUpdates, appUpdate: null })
    assert.equal(zhMessages.length, 1)
    assert.equal(zhMessages[0]?.id, 'package-group:wrapper@1.1.0')
    assert.equal(zhMessages[0]?.title, '2 个 Wrapper 有可用更新')
    assert.equal(zhMessages[0]?.subtitle, '最新版本 1.1.0 · 点击前往管理')
    assert.equal(zhMessages[0]?.packageUpdates?.length, 2)

    setUiLanguage('en')
    const enMessages = buildMessages({ updates: wrapperUpdates, appUpdate: null })
    assert.equal(enMessages.length, 1)
    assert.equal(enMessages[0]?.title, '2 Wrapper updates available')
    assert.equal(enMessages[0]?.subtitle, 'Latest 1.1.0 · Open Wrappers')
  } finally {
    setUiLanguage('zh-CN')
  }

  const nextRelease = [update({ id: 'module-nf-core-diann', type: 'wrapper', newVersion: '1.1.1' })]
  assert.notEqual(
    wrapperUpdatesGroupMessageId(wrapperUpdates),
    wrapperUpdatesGroupMessageId(nextRelease)
  )

  // Multi-hyphen pre-release comparison must not truncate after the first hyphen.
  const multiHyphenPre = [
    update({ id: 'a', type: 'wrapper', newVersion: '1.1.0-beta-1' }),
    update({ id: 'b', type: 'wrapper', newVersion: '1.1.0-beta-2' })
  ]
  assert.equal(wrapperUpdatesGroupMessageId(multiHyphenPre), 'package-group:wrapper@1.1.0-beta-2')
})

test('MessagesStore dismiss, undo, clear-read, and resurface work for aggregated wrapper updates without hiding availableWrapperUpdates', async () => {
  const storage = new MemoryStorage()
  const originalWindow = (globalThis as { window?: unknown }).window
  let currentUpdates: PackageUpdateView[] = [
    update({ id: 'module-a', type: 'wrapper', newVersion: '1.1.0' }),
    update({ id: 'module-b', type: 'wrapper', newVersion: '1.1.0' })
  ]
  ;(globalThis as { window?: unknown }).window = {
    localStorage: storage,
    setTimeout: () => 0,
    setInterval: () => 0,
    api: {
      listPackageUpdates: async () => currentUpdates
    }
  }
  resetAppUpdateCheckStateForTests()

  try {
    const store = new MessagesStore()
    await store.refreshPackageUpdates()
    const groupId = wrapperUpdatesGroupMessageId(currentUpdates)
    assert.equal(store.getSnapshot().packageUpdates.length, 2)
    assert.equal(store.getSnapshot().availableWrapperUpdates.length, 2)

    // Redundant identical refresh must not notify listeners.
    let emits = 0
    const unsub = store.subscribe(() => {
      emits += 1
    })
    await store.refreshPackageUpdates()
    assert.equal(emits, 0)
    unsub()

    // Dismissing the aggregated notification hides it from Messages but keeps availableWrapperUpdates intact.
    const groupedMsg = buildMessages({
      updates: store.getSnapshot().packageUpdates,
      appUpdate: null
    })[0]!
    store.removeMessage(groupId)
    assert.equal(store.getSnapshot().packageUpdates.length, 0)
    assert.equal(store.getSnapshot().availableWrapperUpdates.length, 2)
    await store.refreshPackageUpdates()
    assert.equal(store.getSnapshot().packageUpdates.length, 0)
    assert.equal(store.getSnapshot().availableWrapperUpdates.length, 2)

    // Undo restores the aggregated notification and clears dismissed state.
    assert.equal(store.restoreMessage({ message: groupedMsg, wasRead: false, index: 0 }), true)
    assert.equal(store.getSnapshot().packageUpdates.length, 2)

    // Mark read + clearReadMessages removes and dismisses the aggregated wrapper group.
    store.markRead(groupId)
    store.clearReadMessages()
    assert.equal(store.getSnapshot().packageUpdates.length, 0)
    assert.equal(store.getSnapshot().availableWrapperUpdates.length, 2)

    // A newer release version resurfaces the notification automatically.
    currentUpdates = [update({ id: 'module-a', type: 'wrapper', newVersion: '1.2.0' })]
    await store.refreshPackageUpdates()
    assert.equal(store.getSnapshot().packageUpdates.length, 1)
    assert.equal(store.getSnapshot().availableWrapperUpdates.length, 1)
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
    resetAppUpdateCheckStateForTests()
  }
})
