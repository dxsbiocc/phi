import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import SessionSidebar from '../src/renderer/src/components/SessionSidebar'
import {
  ProjectRow,
  ProjectSessionList
} from '../src/renderer/src/components/session-sidebar/ProjectRow'
import { SessionRow } from '../src/renderer/src/components/session-sidebar/SessionRow'
import { SidebarDragOverlayCard } from '../src/renderer/src/components/session-sidebar/SortableSidebarRows'
import {
  filterSessionSummaries,
  normalizeSessionQuery
} from '../src/renderer/src/features/session-search/lib/sessionFilter'
import {
  activeCwdBelongsToProject,
  expandActiveProjectId,
  orderProjectsForSessionSelection,
  resolveProjectExpandedIds,
  retainActiveProjectExpansion
} from '../src/renderer/src/lib/projectSidebar'
import {
  sessionBeaconIsAnimated,
  sessionBeaconKind,
  sessionRunningBeaconSlotWidth
} from '../src/renderer/src/lib/sessionBeacon'
import {
  applyPlanRunEventToActiveMap,
  deriveSessionBackgroundActivity,
  lookupSessionBackgroundActivity,
  withSessionBackgroundActivity,
  type ActivePlanRunRecord
} from '../src/renderer/src/features/jobs/lib/sessionBackgroundActivity'
import {
  DRAG_DELETE_OUTSIDE_MARGIN_PX,
  editableSessionTitle,
  isPointOutsideDragDeleteBounds,
  restrictToVerticalAxis,
  sessionTitle
} from '../src/renderer/src/lib/sessionSidebarShared'
import { navigationCopy } from '../src/renderer/src/lib/navigationCopy'
import {
  orderSessionsForDisplay,
  partitionSessionsByPinned,
  prunePinnedSessionKeys,
  reorderPinnedSessionKeys,
  sessionPinKey,
  togglePinnedSessionKey
} from '../src/renderer/src/lib/sessionOrder'
import type { BackgroundAgentJob, BackgroundShellJob } from '../src/shared/backgroundJobTypes'
import type { WrapperRun } from '../src/shared/wrapperTypes'
import type { SessionRuntimeState, SessionSummary } from '../src/renderer/src/types'

const baseSession: SessionSummary = {
  path: 'session-a',
  id: 'session-a',
  created: '2026-09-06T00:00:00.000Z',
  modified: '2026-09-06T00:00:00.000Z',
  messageCount: 1,
  firstMessage: '测试模型是否可用',
  status: 'idle',
  unreadKind: null
}

// Keep the existing Chinese behavior assertions explicit; English switching has dedicated coverage.
setUiLanguage('zh-CN')

test('recent conversations move above older history after a refresh', () => {
  const older = { ...baseSession, path: 'older', modified: '2026-09-18T00:00:00Z' }
  const recent = { ...baseSession, path: 'recent', modified: '2026-10-04T00:00:00Z' }
  const latest = { ...baseSession, path: 'latest', modified: '2026-10-04T01:00:00Z' }

  assert.deepEqual(
    orderSessionsForDisplay([older, recent, latest]).map((s) => s.path),
    ['latest', 'recent', 'older']
  )
})

function renderSidebar(
  sessions: SessionSummary[],
  getSessionRuntimeState?: (
    path: string,
    cwd: string,
    phiSessionId?: string | null
  ) => SessionRuntimeState | null
): string {
  const theme = createTheme()
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(SessionSidebar, {
        mode: 'conversations',
        sessions,
        activeSessionPath: sessions[0]?.path ?? null,
        activeCwd: '/workspace',
        projects: [],
        projectSessionRefreshKey: 0,
        onNewChat: () => undefined,
        onNewProject: () => undefined,
        onSelectSession: () => undefined,
        onRenameSession: () => undefined,
        onDeleteSession: () => undefined,
        onExportSession: () => undefined,
        onStartProjectChat: () => undefined,
        onDeleteProject: () => undefined,
        onFetchProjectSessions: async () => [],
        getSessionRuntimeState
      })
    )
  )
}

test('project sidebar expands the active project by cwd', () => {
  const expanded = expandActiveProjectId(
    new Set<string>(),
    'projects',
    [
      { id: 'alpha', workingDirectory: '/projects/alpha' },
      { id: 'beta', workingDirectory: '/projects/beta' }
    ],
    '/projects/beta'
  )

  assert.deepEqual([...expanded], ['beta'])
})

test('project sidebar treats project membership as a cwd grouping concern', () => {
  const projects = [
    { id: 'alpha', workingDirectory: '/projects/alpha' },
    { id: 'beta', workingDirectory: '/projects/beta' }
  ]

  assert.equal(activeCwdBelongsToProject(projects, '/projects/beta'), true)
  assert.equal(activeCwdBelongsToProject(projects, '/ordinary/workspace'), false)
  assert.deepEqual(
    orderProjectsForSessionSelection(projects, '/projects/beta').map((project) => project.id),
    ['beta', 'alpha']
  )
  assert.deepEqual(
    orderProjectsForSessionSelection(projects, '/ordinary/workspace').map((project) => project.id),
    ['alpha', 'beta']
  )
})

test('project sidebar leaves expansion unchanged outside project mode', () => {
  const current = new Set<string>(['alpha'])
  const expanded = expandActiveProjectId(
    current,
    'conversations',
    [{ id: 'beta', workingDirectory: '/projects/beta' }],
    '/projects/beta'
  )

  assert.equal(expanded, current)
  assert.deepEqual([...expanded], ['alpha'])
})

test('project sidebar allows the active project to be manually collapsed', () => {
  const expanded = resolveProjectExpandedIds(
    { beta: false },
    'projects',
    [
      { id: 'alpha', workingDirectory: '/projects/alpha' },
      { id: 'beta', workingDirectory: '/projects/beta' }
    ],
    '/projects/beta'
  )

  assert.deepEqual([...expanded], [])
})

test('project sidebar keeps explicit expansion while auto-expanding the active project', () => {
  const expanded = resolveProjectExpandedIds(
    { alpha: true },
    'projects',
    [
      { id: 'alpha', workingDirectory: '/projects/alpha' },
      { id: 'beta', workingDirectory: '/projects/beta' }
    ],
    '/projects/beta'
  )

  assert.deepEqual([...expanded], ['alpha', 'beta'])
})

test('project remains expanded after its active conversation is deleted', () => {
  const project = { id: 'remote', workingDirectory: '/remote/anchor' }
  assert.deepEqual(
    [...resolveProjectExpandedIds({ remote: true }, 'projects', [project], '/ordinary', null)],
    ['remote']
  )
})

test('retainActiveProjectExpansion persists implicit active expansion across project switches', () => {
  const projects = [
    { id: 'remote-a', workingDirectory: '/remote/a' },
    { id: 'remote-b', workingDirectory: '/remote/b' }
  ]
  const afterFirstActive = retainActiveProjectExpansion(
    {},
    'projects',
    projects,
    '/internal/anchor',
    'remote-a'
  )
  assert.deepEqual(afterFirstActive, { 'remote-a': true })
  // Returning the same reference avoids redundant state updates.
  assert.equal(
    retainActiveProjectExpansion(
      afterFirstActive,
      'projects',
      projects,
      '/internal/anchor',
      'remote-a'
    ),
    afterFirstActive
  )
  // Switching to remote-b keeps remote-a expanded instead of auto-collapsing it.
  const expandedAfterSwitch = resolveProjectExpandedIds(
    afterFirstActive,
    'projects',
    projects,
    '/internal/anchor',
    'remote-b'
  )
  assert.deepEqual([...expandedAfterSwitch], ['remote-a', 'remote-b'])
  // Explicit manual collapse is never overridden.
  const collapsed = { 'remote-a': false }
  assert.equal(
    retainActiveProjectExpansion(collapsed, 'projects', projects, '/internal/anchor', 'remote-a'),
    collapsed
  )
})

test('project creation activates, expands, and scrolls to the newly created project while preserving expansion state above sidebar unmounts', () => {
  const read = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8')
  const appSource = read('src/renderer/src/App.tsx')
  const workspaceSidebarSource = read('src/renderer/src/AppWorkspaceSidebar.tsx')
  const sessionSidebarSource = read('src/renderer/src/components/SessionSidebar.tsx')

  const remoteCreateBlock = appSource.slice(
    appSource.indexOf('const onCreateRemoteProject'),
    appSource.indexOf('const onDeleteProjectEntry')
  )
  assert.match(remoteCreateBlock, /setWorkspaceSidebarMode\('projects'\)/)
  assert.match(remoteCreateBlock, /setIsSidebarOpen\(true\)/)
  assert.match(remoteCreateBlock, /setProjectExpansionOverrides/)
  assert.match(remoteCreateBlock, /requestScrollToProject\(targetProject\.id\)/)
  assert.match(remoteCreateBlock, /openHomeForNewConversation\(targetProject\.id\)/)

  assert.match(workspaceSidebarSource, /projectExpansionOverrides=\{projectExpansionOverrides\}/)
  assert.match(
    workspaceSidebarSource,
    /onChangeProjectExpansionOverrides=\{onChangeProjectExpansionOverrides\}/
  )
  assert.match(workspaceSidebarSource, /scrollToProjectTarget=\{scrollToProjectTarget\}/)
  assert.match(sessionSidebarSource, /ref=\{listRef\}/)
  assert.match(sessionSidebarSource, /listElement\.scrollTop = 0/)
})

test('session row does not retain an obsolete delete callback', () => {
  const compare = (
    SessionRow as unknown as {
      compare: (left: Record<string, unknown>, right: Record<string, unknown>) => boolean
    }
  ).compare
  const props = {
    session: baseSession,
    isActive: false,
    nowMs: 0,
    onSelect: () => undefined,
    onRename: () => undefined,
    onDelete: () => undefined
  }
  assert.equal(compare(props, { ...props, onDelete: () => undefined }), false)
})

test('project conversation delete uses the same confirmation gate as ordinary conversations', () => {
  const sidebarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/SessionSidebar.tsx'),
    'utf8'
  )
  const projectSessionListSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/ProjectSessionList.tsx'),
    'utf8'
  )
  assert.match(
    projectSessionListSource,
    /onDelete: \(\) => onDeleteSession\(session, project\.id\)/
  )
  assert.match(sidebarSource, /onDeleteSession=\{requestSessionDelete\}/)
  assert.match(sidebarSource, /trustedDialogs\.request\(SESSION_DELETE_OVERLAY_KEY/)
  assert.match(
    sidebarSource,
    /onConfirmSessionDelete=\{\(\) => \{\s*if \(deleteTarget\) \{[\s\S]*?onDeleteSession\(deleteTarget\.path, true\)/
  )
  assert.match(
    projectSessionListSource,
    /onSelect: \(\) => onSelectSession\(session\.path, project\.id\)/
  )
  assert.match(sidebarSource, /onSelectSession=\{selectProjectSession\}/)
})

test('session sidebar shows a contained breathing beacon before running conversation titles', () => {
  const markup = renderSidebar([{ ...baseSession, status: 'running' }])

  assert.match(markup, /aria-label="会话运行中"/)
  assert.match(markup, /data-phi-slot="session-attention-beacon-slot"/)
  assert.match(markup, /data-phi-slot="session-attention-beacon"/)
  assert.match(markup, /data-phi-beacon-kind="running"/)
  assert.match(markup, /justify-content:center/)
  assert.match(markup, /width:16px/)
  assert.match(markup, /width:8px/)
  assert.match(markup, /height:8px/)
  assert.doesNotMatch(markup, /::after/)
  assert.doesNotMatch(markup, /inset:-4px/)
  assert.doesNotMatch(markup, /scale\(1\.9\)/)
  assert.match(markup, /测试模型是否可用/)
  assert.match(markup, /运行中/)
})

test('session sidebar keeps a solid beacon for completed unread conversations', () => {
  const markup = renderSidebar([
    { ...baseSession, status: 'completed_unread', unreadKind: 'completed' }
  ])

  assert.match(markup, /aria-label="会话已完成未读"/)
  assert.match(markup, /data-phi-slot="session-attention-beacon-slot"/)
  assert.match(markup, /data-phi-slot="session-attention-beacon"/)
  assert.match(markup, /data-phi-beacon-kind="completed"/)
  assert.match(markup, /animation:none/)
  assert.match(markup, /已完成/)
})

test('session sidebar title ignores composer file reference metadata', () => {
  const markup = renderSidebar([
    { ...baseSession, firstMessage: '引用文件：`./data.json`\n分析这个数据' }
  ])

  assert.match(markup, /分析这个数据/)
  assert.doesNotMatch(markup, /引用文件：/)
})

test('session search matches titles and first messages without changing their order', () => {
  const sessions = [
    { ...baseSession, name: 'Alpha report', firstMessage: '开始分析' },
    {
      ...baseSession,
      path: 'session-b',
      id: 'session-b',
      name: 'Beta',
      firstMessage: '分析 ALPHA 数据'
    },
    { ...baseSession, path: 'session-c', id: 'session-c', name: 'Gamma', firstMessage: '无关内容' }
  ]
  const query = normalizeSessionQuery('  ＡＬＰＨＡ  ')
  assert.equal(query, 'alpha')
  assert.deepEqual(
    filterSessionSummaries(sessions, query).map((session) => session.path),
    ['session-a', 'session-b']
  )
  assert.equal(filterSessionSummaries(sessions, '').length, 3)
  assert.equal(sessions.length, 3)
})

test('session sidebar leaves search to the top-left dialog', () => {
  assert.doesNotMatch(renderSidebar([baseSession]), /aria-label="查找会话"/)
})

test('session sidebar does not show the running beacon for idle conversations', () => {
  const markup = renderSidebar([baseSession])

  assert.doesNotMatch(markup, /aria-label="会话运行中"/)
  assert.doesNotMatch(markup, /data-phi-slot="session-attention-beacon-slot"/)
  assert.doesNotMatch(markup, /data-phi-slot="session-attention-beacon"/)
})

test('session sidebar renders the selected conversation as a pill row', () => {
  const markup = renderSidebar([baseSession])
  const rowSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/SessionRow.tsx'),
    'utf8'
  )
  assert.match(markup, /data-phi-session-row="active"/)
  assert.doesNotMatch(markup, /data-phi-session-active-icon="true"/)
  assert.match(markup, /border-radius:999px/)
  assert.doesNotMatch(markup, /font-weight:800/)
  assert.doesNotMatch(markup, /inset 3px 0 0/)
  assert.doesNotMatch(
    rowSource,
    /className="session-actions"[\s\S]{0,240}bgcolor: 'background\.default'/
  )
  const actionStyles = rowSource
    .split('const sessionActionButtonSx = {')[1]
    ?.split('const sessionMenuItemSx')[0]
  assert.ok(actionStyles)
  assert.doesNotMatch(actionStyles, /border:|borderColor:|background\.paper|action\.selected/)
})

test('session rows keep rename, export, and delete inside one actions menu', () => {
  const markup = renderSidebar([{ ...baseSession, phiSessionId: 'phi-1' }])
  const rowSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/SessionRow.tsx'),
    'utf8'
  )
  const renameSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/session-actions/SessionRenamePanel.tsx'),
    'utf8'
  )

  assert.match(markup, /aria-label="更多会话操作"/)
  assert.doesNotMatch(markup, /aria-label="导出会话"/)
  assert.doesNotMatch(markup, /aria-label="重命名"/)
  const rowEnd = rowSource.indexOf('</ListItemButton>')
  const actions = rowSource.indexOf('className="session-actions"')
  assert.ok(rowEnd >= 0 && actions > rowEnd, 'more button must sit outside the conversation row')
  assert.match(rowSource, /<GoPencil aria-hidden size=\{18\} \/>/)
  assert.match(rowSource, /<GoDownload aria-hidden size=\{18\} \/>/)
  assert.match(rowSource, /<GoTrash aria-hidden size=\{18\} \/>/)
  assert.match(rowSource, /<MenuItem[\s\S]{0,100}disabled=\{exportDisabled\}/)
  assert.match(rowSource, /<SessionRenamePanel[\s\S]{0,80}open=\{renameOpen\}/)
  assert.match(renameSource, /<Dialog[\s\S]{0,100}open=\{open\}/)
  assert.match(renameSource, /navigationCopy.renameConversation/)
})

test('rename dialog starts with the full conversation title', () => {
  const longName = '长标题'.repeat(40)
  const session = { ...baseSession, name: longName }

  assert.equal(editableSessionTitle(session), longName)
  assert.notEqual(sessionTitle(session), longName)
})

test('local project menu offers a manual Git status refresh wired to the project list', () => {
  const read = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8')
  const projectRowSource = read('src/renderer/src/components/session-sidebar/ProjectRow.tsx')
  const sidebarSource = read('src/renderer/src/components/SessionSidebar.tsx')
  const workspaceSidebarSource = read('src/renderer/src/AppWorkspaceSidebar.tsx')
  const appSource = read('src/renderer/src/App.tsx')

  assert.match(projectRowSource, /!isRemote && onRefreshGitStatus \?/)
  assert.match(projectRowSource, /navigationCopy\.refreshGitStatus/)
  assert.match(sidebarSource, /onRefreshGitStatus=\{onRefreshProjects\}/)
  assert.match(workspaceSidebarSource, /onRefreshProjects=\{onRefreshProjects\}/)
  assert.match(appSource, /onRefreshProjects=\{refreshProjects\}/)

  setUiLanguage('en')
  assert.equal(navigationCopy.refreshGitStatus, 'Refresh Git status')
  setUiLanguage('zh-CN')
  assert.equal(navigationCopy.refreshGitStatus, '刷新 Git 状态')
})

test('project actions follow pointer hover and hover borders stay even', () => {
  const projectRowSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/session-sidebar/ProjectRow.tsx'),
    'utf8'
  )

  assert.doesNotMatch(projectRowSource, /focus-within \.project-actions/)
  assert.doesNotMatch(
    projectRowSource,
    /:has\(\.project-actions :focus-visible\) \.project-actions/
  )
  assert.doesNotMatch(projectRowSource, /inset 3px 0 0/)
  assert.match(projectRowSource, /className="project-row-meta"/)
  assert.match(projectRowSource, /&:hover \.project-row-meta/)
  assert.match(projectRowSource, /justifyContent: 'flex-end'/)
})

test('session running beacon slot stays centered in ordinary and indented gutters', () => {
  assert.equal(sessionRunningBeaconSlotWidth(false), 16)
  assert.equal(sessionRunningBeaconSlotWidth(true), 32)
})

test('session beacon kind covers durable attention states', () => {
  assert.equal(sessionBeaconKind({ status: 'running' }), 'running')
  assert.equal(sessionBeaconKind({ status: 'idle', unreadKind: 'completed' }), 'completed')
  assert.equal(sessionBeaconKind({ status: 'idle', unreadKind: 'failed' }), 'failed')
  assert.equal(sessionBeaconKind({ status: 'needs_approval', unreadKind: 'approval' }), 'approval')
  assert.equal(sessionBeaconKind({ status: 'needs_input', unreadKind: 'input' }), 'input')
  assert.equal(sessionBeaconKind({ status: 'idle', unreadKind: null }), null)
})

test('session sidebar uses live runtime state before persisted summaries refresh', () => {
  const markup = renderSidebar([baseSession], (path, cwd) => {
    assert.equal(path, 'session-a')
    assert.equal(cwd, '/workspace')
    return {
      status: 'running',
      unreadKind: null,
      currentRunId: 'run-a',
      currentRunStartedAt: '2026-09-07T00:00:00.000Z'
    }
  })

  assert.match(markup, /aria-label="会话运行中"/)
  assert.match(markup, /运行中/)
})

test('session sidebar orders history by activity instead of creation or arrival order', () => {
  const older = {
    ...baseSession,
    path: 'older',
    created: '2026-09-01T00:00:00Z',
    modified: '2026-10-04T00:00:00Z',
    lastActivityAt: '2026-10-04T01:00:00Z'
  }
  const newer = {
    ...baseSession,
    path: 'newer',
    created: '2026-10-03T00:00:00Z',
    modified: '2026-10-03T00:01:00Z'
  }
  const source = [newer, older]

  assert.deepEqual(
    orderSessionsForDisplay(source).map((s) => s.path),
    ['older', 'newer']
  )
  assert.deepEqual(
    source.map((s) => s.path),
    ['newer', 'older']
  )
})

test('session activity order falls back through invalid or missing timestamps', () => {
  const sessions = [
    {
      ...baseSession,
      path: 'invalid',
      lastActivityAt: 'invalid',
      modified: 'invalid',
      created: 'invalid'
    },
    {
      ...baseSession,
      path: 'created',
      lastActivityAt: 'invalid',
      modified: '',
      created: '2026-10-02T00:00:00Z'
    },
    {
      ...baseSession,
      path: 'modified',
      lastActivityAt: 'invalid',
      modified: '2026-10-03T00:00:00Z'
    },
    { ...baseSession, path: 'activity', lastActivityAt: '2026-10-04T00:00:00Z' }
  ]

  assert.deepEqual(
    orderSessionsForDisplay(sessions).map((s) => s.path),
    ['activity', 'modified', 'created', 'invalid']
  )
})

test('equal activity times have a stable order across refreshes', () => {
  const a = { ...baseSession, path: 'session-a' }
  const b = { ...baseSession, path: 'session-b', status: 'failed' as const }

  assert.deepEqual(
    orderSessionsForDisplay([b, a]).map((s) => s.path),
    ['session-a', 'session-b']
  )
  assert.deepEqual(
    orderSessionsForDisplay([a, b]).map((s) => s.path),
    ['session-a', 'session-b']
  )
})

test('session sidebar uses live activity to order a background conversation before refresh', () => {
  const older = {
    ...baseSession,
    path: 'older',
    phiSessionId: 'phi-older',
    firstMessage: '旧会话继续工作'
  }
  const newer = {
    ...baseSession,
    path: 'newer',
    modified: '2026-10-03T00:00:00Z',
    firstMessage: '昨天的会话'
  }
  const markup = renderSidebar([newer, older], (_path, _cwd, phiSessionId) =>
    phiSessionId === 'phi-older'
      ? { status: 'running', unreadKind: null, lastActivityAt: '2026-10-04T00:00:00Z' }
      : null
  )

  assert.ok(markup.indexOf('旧会话继续工作') < markup.indexOf('昨天的会话'))
})

test('session rows give the title all resting space and expose its full accessible name', () => {
  const fullTitle = '一个很长的完整对话标题'.repeat(15)
  const markup = renderSidebar([{ ...baseSession, name: fullTitle }])

  assert.match(markup, new RegExp(`aria-label="${fullTitle}"`))
  assert.doesNotMatch(markup, /session-time|分钟前|小时前|天前|2026\/09\/06/)
})

test('session beacon kind prioritizes foreground attention and shows background breathing light while main agent sleeps', () => {
  assert.equal(
    sessionBeaconKind({ status: 'idle', unreadKind: null, backgroundRunning: true }),
    'background'
  )
  assert.equal(
    sessionBeaconKind({
      status: 'completed_unread',
      unreadKind: 'completed',
      backgroundRunning: true
    }),
    'background'
  )
  assert.equal(
    sessionBeaconKind({ status: 'failed', unreadKind: 'failed', backgroundRunning: true }),
    'background'
  )
  assert.equal(
    sessionBeaconKind({ status: 'running', unreadKind: null, backgroundRunning: true }),
    'running'
  )
  assert.equal(
    sessionBeaconKind({
      status: 'needs_approval',
      unreadKind: 'approval',
      backgroundRunning: true
    }),
    'approval'
  )
  assert.equal(
    sessionBeaconKind({ status: 'needs_input', unreadKind: 'input', backgroundRunning: true }),
    'input'
  )
  assert.equal(sessionBeaconIsAnimated('running'), true)
  assert.equal(sessionBeaconIsAnimated('background'), true)
  assert.equal(sessionBeaconIsAnimated('completed'), false)
})

test('session sidebar renders contained hollow breathing ring and localized status for sleeping conversation with background tasks', () => {
  const sleepingWithBackground: SessionSummary = {
    ...baseSession,
    phiSessionId: 'phi-bg-1',
    status: 'idle',
    unreadKind: null,
    backgroundRunning: true,
    backgroundStartedAt: '2026-09-06T00:00:00.000Z'
  }
  const zhMarkup = renderSidebar([sleepingWithBackground])

  assert.match(zhMarkup, /data-phi-slot="session-attention-beacon-slot"/)
  assert.match(zhMarkup, /data-phi-slot="session-attention-beacon"/)
  assert.match(zhMarkup, /data-phi-beacon-kind="background"/)
  assert.match(zhMarkup, /aria-label="后台任务运行中"/)
  assert.match(zhMarkup, /box-sizing:border-box/)
  assert.match(zhMarkup, /border:2px solid/)
  assert.match(zhMarkup, /width:8px/)
  assert.match(zhMarkup, /height:8px/)
  assert.match(zhMarkup, /sessionBackgroundBeacon 2\.2s ease-in-out infinite/)
  assert.doesNotMatch(zhMarkup, /::after/)
  assert.doesNotMatch(zhMarkup, /inset:-4px/)
  assert.doesNotMatch(zhMarkup, /scale\(1\.9\)/)
  assert.match(zhMarkup, /title="后台任务运行中"/)

  try {
    setUiLanguage('en')
    const enMarkup = renderSidebar([sleepingWithBackground])
    assert.match(enMarkup, /aria-label="Background tasks running"/)
    assert.match(enMarkup, /title="Background tasks running"/)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('session row memo comparator tracks background activity and live background elapsed ticks', () => {
  const compare = (
    SessionRow as unknown as {
      compare: (left: Record<string, unknown>, right: Record<string, unknown>) => boolean
    }
  ).compare
  const noop = (): void => undefined
  const baseProps = {
    session: baseSession,
    isActive: true,
    nowMs: 1_000,
    onSelect: noop,
    onRename: noop,
    onDelete: noop
  }
  assert.equal(compare(baseProps, { ...baseProps, nowMs: 2_000 }), true)

  const bgProps = {
    ...baseProps,
    session: {
      ...baseSession,
      backgroundRunning: true,
      backgroundStartedAt: '2026-09-06T00:00:00.000Z'
    }
  }
  assert.equal(compare(baseProps, bgProps), false)
  assert.equal(compare(bgProps, { ...bgProps, nowMs: 2_000 }), false)
})

test('deriveSessionBackgroundActivity combines PlanRun, background agents, shell jobs, and session Wrapper runs', () => {
  const planState = {
    id: 'plan-run-1',
    specVersion: 2,
    goal: 'Classify bigWig tracks',
    status: 'running',
    replans: 0,
    createdAt: '2026-09-06T01:00:00.000Z',
    updatedAt: '2026-09-06T01:02:00.000Z',
    steps: [
      {
        id: 'step-1',
        title: 'Extract and inventory tracks',
        dependsOn: [],
        status: 'running',
        attempts: 1,
        missingInputs: []
      }
    ]
  }
  let activePlanRuns: ReadonlyMap<string, ActivePlanRunRecord> = new Map()
  activePlanRuns = applyPlanRunEventToActiveMap(activePlanRuns, {
    type: 'plan_run_updated',
    phiSessionId: 'phi-plan',
    sessionPath: 'phi-session:phi-plan',
    state: planState
  })
  assert.equal(activePlanRuns.size, 1)

  const agentJobs: BackgroundAgentJob[] = [
    {
      agentSessionId: 'rt-1',
      agentRunId: 'run-bg',
      sessionId: 'phi-agent',
      sessionPath: 'phi-session:phi-agent',
      sessionTitle: 'Specialist',
      agentName: 'PlanStep',
      task: 'Step 1',
      state: 'running',
      background: true,
      startedAt: '2026-09-06T01:05:00.000Z'
    },
    {
      agentSessionId: 'rt-2',
      agentRunId: 'run-fg',
      sessionId: 'phi-fg-only',
      sessionPath: 'phi-session:phi-fg-only',
      sessionTitle: 'Foreground child',
      agentName: 'Explorer',
      task: 'Quick check',
      state: 'running',
      background: false,
      startedAt: '2026-09-06T01:06:00.000Z'
    }
  ]
  const shellJobs: BackgroundShellJob[] = [
    {
      agentSessionId: 'rt-3',
      jobId: 'sh-1',
      sessionId: 'phi-agent',
      sessionPath: 'phi-session:phi-agent',
      sessionTitle: 'Specialist',
      command: 'bigWigInfo sample.bw',
      state: 'running',
      startedAt: '2026-09-06T01:03:00.000Z'
    }
  ]
  const wrapperRuns: WrapperRun[] = [
    {
      runId: 'wrun-session',
      planId: 'p1',
      revision: 1,
      state: 'running',
      actor: 'agent',
      wrapper: { canonicalId: 'phi/qc', namespace: 'phi', shortId: 'qc', version: '1.0.0' },
      trustTier: 'bundled',
      executor: 'local',
      profile: 'local',
      cwd: '/work',
      outDir: '/work/out',
      createdAt: '2026-09-06T01:04:00.000Z',
      updatedAt: '2026-09-06T01:04:30.000Z',
      sessionId: 'phi-wrapper',
      sessionPath: 'phi-session:phi-wrapper'
    },
    {
      runId: 'wrun-standalone',
      planId: 'p2',
      revision: 1,
      state: 'running',
      actor: 'user',
      wrapper: { canonicalId: 'phi/qc', namespace: 'phi', shortId: 'qc', version: '1.0.0' },
      trustTier: 'bundled',
      executor: 'local',
      profile: 'local',
      cwd: '/work',
      outDir: '/work/out2',
      createdAt: '2026-09-06T01:04:00.000Z',
      updatedAt: '2026-09-06T01:04:30.000Z'
    }
  ]

  const derived = deriveSessionBackgroundActivity({
    agentJobs,
    shellJobs,
    wrapperRuns,
    activePlanRuns
  })

  assert.equal(
    lookupSessionBackgroundActivity(derived.bySession, { phiSessionId: 'phi-plan' })
      ?.backgroundStartedAt,
    '2026-09-06T01:00:00.000Z'
  )
  // Earliest start time across shell (01:03) and background agent (01:05) wins.
  assert.equal(
    lookupSessionBackgroundActivity(derived.bySession, { path: 'phi-session:phi-agent' })
      ?.backgroundStartedAt,
    '2026-09-06T01:03:00.000Z'
  )
  assert.equal(
    lookupSessionBackgroundActivity(derived.bySession, { phiSessionId: 'phi-wrapper' })
      ?.backgroundRunning,
    true
  )
  assert.equal(
    lookupSessionBackgroundActivity(derived.bySession, { phiSessionId: 'phi-fg-only' }),
    undefined
  )

  const enriched = withSessionBackgroundActivity(
    { ...baseSession, path: 'phi-session:phi-plan', phiSessionId: 'phi-plan' },
    derived.bySession
  )
  assert.equal(enriched.backgroundRunning, true)
  assert.equal(enriched.backgroundStartedAt, '2026-09-06T01:00:00.000Z')

  activePlanRuns = applyPlanRunEventToActiveMap(activePlanRuns, {
    type: 'plan_run_finished',
    phiSessionId: 'phi-plan',
    sessionPath: 'phi-session:phi-plan',
    state: { ...planState, status: 'completed', steps: [{ ...planState.steps[0], status: 'done' }] }
  })
  assert.equal(activePlanRuns.size, 0)
})

test('pinned sessions stay above recent conversations in manual order while unpinned sort by activity', () => {
  const oldest = {
    ...baseSession,
    path: 'oldest',
    phiSessionId: 'phi-oldest',
    modified: '2026-09-01T00:00:00Z'
  }
  const middle = {
    ...baseSession,
    path: 'middle',
    phiSessionId: 'phi-middle',
    modified: '2026-09-10T00:00:00Z'
  }
  const latest = {
    ...baseSession,
    path: 'latest',
    phiSessionId: 'phi-latest',
    modified: '2026-10-05T00:00:00Z'
  }

  let pinnedKeys: string[] = []
  pinnedKeys = togglePinnedSessionKey(pinnedKeys, sessionPinKey(oldest))
  pinnedKeys = togglePinnedSessionKey(pinnedKeys, sessionPinKey(middle))
  assert.deepEqual(pinnedKeys, ['phi-middle', 'phi-oldest'])

  const partitioned = partitionSessionsByPinned([oldest, middle, latest], pinnedKeys)
  assert.deepEqual(
    partitioned.pinned.map((s) => s.path),
    ['middle', 'oldest']
  )
  assert.deepEqual(
    partitioned.unpinned.map((s) => s.path),
    ['latest']
  )

  const reorderedKeys = reorderPinnedSessionKeys(pinnedKeys, 'phi-oldest', 'phi-middle')
  assert.deepEqual(reorderedKeys, ['phi-oldest', 'phi-middle'])
  assert.deepEqual(
    partitionSessionsByPinned([oldest, middle, latest], reorderedKeys).pinned.map((s) => s.path),
    ['oldest', 'middle']
  )

  const unpinnedKeys = togglePinnedSessionKey(reorderedKeys, 'phi-oldest')
  assert.deepEqual(unpinnedKeys, ['phi-middle'])

  const pruned = prunePinnedSessionKeys(
    ['oldest', 'deleted-session', 'phi-middle'],
    [oldest, middle]
  )
  assert.deepEqual(pruned, ['phi-oldest', 'phi-middle'])
})

test('SessionSidebar enables project drag wrappers and shows pinned badge', () => {
  const theme = createTheme()
  const projects = [
    {
      id: 'proj-1',
      name: 'Alpha',
      location: { kind: 'local' as const, path: '/projects/alpha', realPath: '/projects/alpha' },
      workingDirectory: '/projects/alpha',
      permissionMode: 'ask' as const,
      createdAt: '2026-09-01T00:00:00.000Z'
    },
    {
      id: 'proj-2',
      name: 'Beta',
      location: { kind: 'local' as const, path: '/projects/beta', realPath: '/projects/beta' },
      workingDirectory: '/projects/beta',
      permissionMode: 'ask' as const,
      createdAt: '2026-09-02T00:00:00.000Z'
    }
  ]

  const sidebarHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(SessionSidebar, {
        mode: 'projects',
        sessions: [],
        activeSessionPath: null,
        activeCwd: '/workspace',
        projects,
        onNewChat: () => undefined,
        onNewProject: () => undefined,
        onSelectSession: () => undefined,
        onRenameSession: () => undefined,
        onDeleteSession: () => undefined,
        onExportSession: () => undefined,
        onStartProjectChat: () => undefined,
        onDeleteProject: () => undefined,
        onReorderProjects: () => undefined,
        onFetchProjectSessions: async () => []
      })
    )
  )
  assert.match(sidebarHtml, /data-phi-sortable-project="proj-1"/)
  assert.match(sidebarHtml, /data-phi-sortable-project="proj-2"/)

  const pinnedRowHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(SessionRow, {
        session: baseSession,
        isActive: false,
        isPinned: true,
        onSelect: () => undefined,
        onRename: () => undefined,
        onDelete: () => undefined,
        onTogglePin: () => undefined
      })
    )
  )
  assert.match(pinnedRowHtml, /data-phi-session-pinned="true"/)

  const locked = restrictToVerticalAxis({
    transform: { x: 140, y: 36, scaleX: 1, scaleY: 1 }
  } as Parameters<typeof restrictToVerticalAxis>[0])
  assert.deepEqual(locked, { x: 0, y: 36, scaleX: 1, scaleY: 1 })

  const bounds = { left: 40, right: 280, top: 80, bottom: 600 }
  assert.equal(isPointOutsideDragDeleteBounds({ x: 160, y: 200 }, bounds), false)
  assert.equal(
    isPointOutsideDragDeleteBounds(
      { x: bounds.right + DRAG_DELETE_OUTSIDE_MARGIN_PX, y: 200 },
      bounds
    ),
    false
  )
  assert.equal(
    isPointOutsideDragDeleteBounds(
      { x: bounds.right + DRAG_DELETE_OUTSIDE_MARGIN_PX + 1, y: 200 },
      bounds
    ),
    true
  )
  assert.equal(
    isPointOutsideDragDeleteBounds(
      { x: 160, y: bounds.bottom + DRAG_DELETE_OUTSIDE_MARGIN_PX + 1 },
      bounds
    ),
    true
  )

  const overlayHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(SidebarDragOverlayCard, {
        kind: 'project',
        label: 'Alpha',
        deleteArmed: true
      })
    )
  )
  assert.match(overlayHtml, /data-phi-drag-overlay-card="project"/)
  assert.match(overlayHtml, /data-phi-drag-delete-armed="true"/)
  assert.match(overlayHtml, /松手删除/)
})

test('collapsing an expanded project keeps session rows during Collapse exit instead of flashing noConversationsYet', () => {
  const theme = createTheme()
  const project = {
    id: 'proj-collapse',
    name: 'a-7-8',
    location: { kind: 'local' as const, path: '/projects/a-7-8', realPath: '/projects/a-7-8' },
    workingDirectory: '/projects/a-7-8',
    permissionMode: 'ask' as const,
    createdAt: '2026-12-01T00:00:00.000Z'
  }
  const emptyDeleting = new Map<string, 'local' | 'remote'>()
  const boundsRef = { current: null }

  // Simulates frame 0 of <Collapse in={false} unmountOnExit> exit transition:
  // ProjectSessionList is still mounted while expanded has flipped to false.
  const exitingHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(ProjectSessionList, {
        project,
        expanded: false,
        sessionsReady: true,
        loadFailed: false,
        rawProjectSessions: [baseSession],
        deletingSessionsByPath: emptyDeleting,
        effectiveRefreshKey: 0,
        activeSessionPath: baseSession.path,
        deleteTargetSessionPath: null,
        boundsRef,
        onSelectSession: () => undefined,
        onRenameSession: () => undefined,
        onDeleteSession: () => undefined,
        onExportSession: () => undefined,
        onRetryLoad: () => undefined
      })
    )
  )
  assert.match(exitingHtml, /测试模型是否可用/)
  assert.doesNotMatch(exitingHtml, /暂无对话/)

  // A genuinely empty expanded project still renders the empty-state copy.
  const emptyExpandedHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(ProjectSessionList, {
        project,
        expanded: true,
        sessionsReady: true,
        loadFailed: false,
        rawProjectSessions: [],
        deletingSessionsByPath: emptyDeleting,
        effectiveRefreshKey: 0,
        activeSessionPath: null,
        deleteTargetSessionPath: null,
        boundsRef,
        onSelectSession: () => undefined,
        onRenameSession: () => undefined,
        onDeleteSession: () => undefined,
        onExportSession: () => undefined,
        onRetryLoad: () => undefined
      })
    )
  )
  assert.match(emptyExpandedHtml, /暂无对话/)

  // A collapsed ProjectRow does not mount ProjectSessionList at all (zero collapsed cost).
  const collapsedProjectHtml = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(ProjectRow, {
        project,
        expanded: false,
        searchSessions: [baseSession],
        onToggleExpanded: () => undefined,
        activeSessionPath: null,
        onStartChat: () => undefined,
        onSelectSession: () => undefined,
        onRenameSession: () => undefined,
        onDeleteSession: () => undefined,
        onExportSession: () => undefined,
        onDeleteProject: () => undefined,
        onFetchSessions: async () => [baseSession]
      })
    )
  )
  assert.doesNotMatch(collapsedProjectHtml, /测试模型是否可用/)
  assert.doesNotMatch(collapsedProjectHtml, /暂无对话/)
})
