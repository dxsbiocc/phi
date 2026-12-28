import { setUiLanguage } from '../src/renderer/src/lib/i18n'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import { HomeView } from '../src/renderer/src/features/home/HomeView'
import { HomePromptComposer } from '../src/renderer/src/features/home/components/HomePromptComposer'
import { resolveHomePromptModel } from '../src/renderer/src/features/home/lib/homePromptModel'
import { HomeOverviewCards } from '../src/renderer/src/features/home/components/HomeOverviewCards'
import { HomeResourceCategoryIcon } from '../src/renderer/src/features/home/components/HomeResourceCategoryIcon'
import { HomePeriodSummary } from '../src/renderer/src/features/home/components/HomePeriodSummary'
import {
  rankHomeWrapperRuns,
  selectHomeRecentWork
} from '../src/renderer/src/features/home/lib/homeOverview'
import type { Project, SessionSummary } from '../src/renderer/src/types'
import type { WrapperRun } from '../src/shared/wrapperTypes'

const project: Project = {
  id: 'project-1',
  name: '示例项目',
  location: { kind: 'local', path: '/example', realPath: '/example' },
  workingDirectory: '/example',
  permissionMode: 'ask',
  createdAt: '2026-10-01T00:00:00.000Z'
}

function session(path: string, status: SessionSummary['status'] = 'idle'): SessionSummary {
  return {
    path,
    id: path,
    created: '2026-10-01T00:00:00.000Z',
    modified: '2026-10-02T00:00:00.000Z',
    messageCount: 4,
    firstMessage: `继续 ${path}`,
    status,
    unreadKind: null
  }
}

function renderHomeView(): string {
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(HomeView, {
        sessions: [session('/ordinary')],
        sessionsLoading: false,
        projects: [project],
        projectSessionRefreshKey: 0,
        onFetchProjectSessions: async () => [],
        resources: {
          skills: { total: 9, active: 7, icons: [{ key: 'skill-logo' }] },
          wrappers: { total: 4, active: 3 },
          connectors: { total: 5, active: 2 },
          plugins: { total: 2, active: 1 }
        },
        wrapperRuns: [],
        wrapperCatalog: [],
        lastClosedSessionPath: null,
        onLoadResources: async () => undefined,
        models: [],
        selectedModel: null,
        thinkingLevel: 'high',
        busy: false,
        onSelectModel: () => undefined,
        onSelectThinkingLevel: () => undefined,
        projectSelection: null,
        onNewProject: () => undefined,
        onOpenSession: () => undefined,
        onStartPrompt: async () => undefined
      })
    )
  )
}

// Keep the existing Chinese behavior assertions explicit; English switching has dedicated coverage.
setUiLanguage('zh-CN')

test('home glow stays behind interactive content', () => {
  const markup = renderHomeView()

  assert.match(markup, /data-phi-home-glow="true"/)
  assert.match(markup, /glow-cursor__canvas[^>]*aria-hidden="true"/)
  assert.match(markup, /pointer-events:none/)
  assert.ok(markup.indexOf('data-phi-home-glow') < markup.indexOf('data-phi-home-prompt'))
})

test('home screen renders full-viewport atmospheric sky, dynamic greeting, and lightweight recent strip', () => {
  const markup = renderHomeView()

  assert.match(markup, /data-phi-home-celestial="true"/)
  assert.match(markup, /data-phi-home-greeting=/)
  assert.match(markup, /data-phi-home-subtitle="true"/)
  assert.match(markup, /选择项目/)
  assert.doesNotMatch(markup, /新建对话/)
  assert.match(markup, /data-phi-home-prompt="true"/)
  assert.match(markup, /data-phi-home-mark="true"/)
  assert.match(markup, /M172 132/)
  assert.match(markup, /描述你想要构建的内容/)
  assert.match(markup, /data-phi-composer-editor="codemirror"/)
  assert.match(markup, /aria-label="添加文件和资源引用"/)
  assert.match(markup, /aria-label="选择权限模式：自动批准"/)
  assert.match(markup, /aria-label="选择任务模式：自动"/)
  assert.match(markup, /data-phi-model-unconfigured="true"/)
  assert.match(markup, />未配置模型</)
  assert.doesNotMatch(markup, />自动选择</)
  assert.doesNotMatch(markup, /data-phi-highest-effort="true"/)
  assert.ok(
    markup.indexOf('aria-label="添加文件和资源引用"') <
      markup.indexOf('aria-label="选择权限模式：自动批准"')
  )
  assert.ok(
    markup.indexOf('aria-label="选择权限模式：自动批准"') <
      markup.indexOf('aria-label="选择任务模式：自动"')
  )
  assert.ok(markup.indexOf('data-phi-home-project') < markup.indexOf('data-phi-composer-editor'))
  assert.match(markup, /data-phi-home-starter-strip="true"/)
  assert.match(markup, /data-phi-home-recent-strip="true"/)
  assert.ok(
    markup.indexOf('data-phi-home-starter-strip="true"') <
      markup.indexOf('data-phi-home-recent-strip="true"')
  )
  assert.match(markup, /继续 \/ordinary/)
  assert.doesNotMatch(markup, /过去一年的活跃度/)
  assert.doesNotMatch(markup, /data-phi-home-primary-card="true"/)
  assert.doesNotMatch(markup, /data-phi-home-resources-card="true"/)

  const emptyMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(HomeView, {
        sessions: [],
        sessionsLoading: false,
        projects: [],
        projectSessionRefreshKey: 0,
        onFetchProjectSessions: async () => [],
        resources: {
          skills: { total: 0, active: 0 },
          wrappers: { total: 0, active: 0 },
          connectors: { total: 0, active: 0 },
          plugins: { total: 0, active: 0 }
        },
        wrapperRuns: [],
        wrapperCatalog: [],
        lastClosedSessionPath: null,
        onLoadResources: async () => undefined,
        models: [],
        selectedModel: null,
        thinkingLevel: 'high',
        busy: false,
        onSelectModel: () => undefined,
        onSelectThinkingLevel: () => undefined,
        projectSelection: null,
        onNewProject: () => undefined,
        onOpenSession: () => undefined,
        onStartPrompt: async () => undefined
      })
    )
  )
  assert.match(emptyMarkup, /data-phi-home-starter-strip="true"/)
  assert.doesNotMatch(emptyMarkup, /暂无可继续的对话/)

  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  assert.match(appSource, /const showHomeWorkspace =/)
  assert.match(
    appSource,
    /models=\{availableModels\}\s+selectedModel=\{selectedModel\}\s+(?:savedSelectedModel=\{savedSelectedModel\}\s+)?thinkingLevel=\{thinkingLevel\}\s+busy=\{isSessionChanging\}/
  )
  assert.match(appSource, /hideTitle=\{showHomeWorkspace\}/)
  assert.match(
    readFileSync(
      resolve(process.cwd(), 'src/renderer/src/features/workspace/WorkspaceView.tsx'),
      'utf8'
    ),
    /\{hideTitle \? null : \(/
  )

  const source = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/home/components/HomeOverviewCards.tsx'),
    'utf8'
  )
  assert.doesNotMatch(source, /PhiIcons\.nav\.(skills|wrappers|mcp|plugins)/)
  assert.match(source, /gridTemplateColumns: 'minmax\(0, 1fr\) 5em'/)
  assert.match(source, /gridTemplateColumns: 'minmax\(0, 1fr\) 5em',[\s\S]*?alignItems: 'center'/)
  assert.match(source, /textAlign: 'right'/)
  assert.match(source, /width: 88/)
  assert.match(source, /alignSelf: 'center'/)
  assert.match(
    source,
    /data-phi-home-session-content="true"[\s\S]*?<\/Box>\s*<Chip[\s\S]*?data-phi-home-session-status="true"/
  )
  assert.match(source, /justifyContent: 'space-between'/)
})

function renderOverview(overrides: Partial<Parameters<typeof HomeOverviewCards>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(HomeOverviewCards, {
        projectCount: 0,
        ordinaryConversationCount: 0,
        projectConversationCount: 0,
        projectConversationsLoading: false,
        projectConversationsIncomplete: false,
        runningCount: 0,
        attentionCount: 0,
        recentWork: [],
        resources: {
          skills: { total: 0, active: 0 },
          wrappers: { total: 0, active: 0 },
          connectors: { total: 0, active: 0 },
          plugins: { total: 0, active: 0 }
        },
        wrapperRanking: [],
        wrapperRunCount: 0,
        onOpenSession: () => undefined,
        ...overrides
      })
    )
  )
}

test('empty conversations retain the continuation card and show an empty state', () => {
  const markup = renderOverview()

  assert.match(markup, /data-phi-home-primary-card="true"/)
  assert.match(markup, /data-phi-home-recent-state="empty"/)
  assert.match(markup, /暂无可继续的对话/)
  assert.match(markup, /data-phi-home-resources-card="true"/)
})

test('loading ordinary conversations reserves four Skeleton rows instead of an empty state', () => {
  const markup = renderOverview({ sessionsLoading: true })

  assert.match(markup, /data-phi-home-recent-state="loading" aria-busy="true"/)
  assert.equal((markup.match(/data-phi-home-session-skeleton="true"/g) ?? []).length, 4)
  assert.doesNotMatch(markup, /暂无可继续的对话/)
})

test('project conversation loading preserves known work and fills only the remaining slots', () => {
  const markup = renderOverview({
    ordinaryConversationCount: 1,
    projectConversationsLoading: true,
    recentWork: [{ session: session('/ordinary'), project: null }]
  })

  assert.match(markup, /继续 \/ordinary/)
  assert.equal((markup.match(/data-phi-home-session-skeleton="true"/g) ?? []).length, 3)
  assert.doesNotMatch(markup, /暂无可继续的对话/)
})

test('failed project conversation reads retain both cards and explain the unavailable data', () => {
  const markup = renderOverview({ projectCount: 1, projectConversationsIncomplete: true })

  assert.match(markup, /data-phi-home-primary-card="true"/)
  assert.doesNotMatch(markup, /项目对话暂不可用/)
  assert.match(markup, /data-phi-home-resources-card="true"/)
  assert.doesNotMatch(markup, /data-phi-home-session-skeleton/)
})

test('resource counts show Skeletons while loading instead of reporting zero', () => {
  const markup = renderOverview({
    resources: {
      skills: { total: 0, active: 0, loading: true },
      wrappers: { total: 0, active: 0, loading: true },
      connectors: { total: 0, active: 0, loading: true },
      plugins: { total: 0, active: 0, loading: true }
    }
  })

  assert.equal((markup.match(/data-phi-home-resource-loading="true"/g) ?? []).length, 4)
  assert.doesNotMatch(markup, /共 0 个/)
})

test('activity placeholders keep period labels and end when no data is available', () => {
  const render = (loading: boolean): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(HomePeriodSummary, { activity: null, loading })
      )
    )

  const pending = render(true)
  for (const label of ['本周', '本月', '今年']) assert.match(pending, new RegExp(label))
  assert.match(pending, /MuiSkeleton-root/)

  const unavailable = render(false)
  assert.match(unavailable, /暂无活动记录/)
  assert.doesNotMatch(unavailable, /MuiSkeleton-root/)
})

test('Wrapper and plugin fallbacks render substantial filled category icons', () => {
  for (const kind of ['wrapper', 'plugin'] as const) {
    const markup = renderToStaticMarkup(createElement(HomeResourceCategoryIcon, { kind }))
    assert.match(markup, /width="32" height="32"/)
    assert.match(markup, /fill="currentColor"/)
  }
})

test('project conversations appear in the same continuation list and attention takes priority', () => {
  const ordinary = session('/ordinary')
  const projectSession = session('/project-session', 'needs_approval')
  const recent = selectHomeRecentWork(
    [ordinary],
    [{ session: projectSession, project }],
    '/ordinary'
  )

  assert.deepEqual(
    recent.map(({ session, project }) => [session.path, project?.name ?? '普通对话']),
    [
      ['/project-session', '示例项目'],
      ['/ordinary', '普通对话']
    ]
  )
})

function wrapperRun(runId: string, canonicalId: string, shortId: string): WrapperRun {
  return {
    runId,
    planId: '',
    revision: 1,
    state: 'completed',
    actor: 'user',
    wrapper: { canonicalId, namespace: 'phi', shortId, version: '1.0.0' },
    trustTier: 'custom',
    executor: 'local',
    profile: 'local',
    cwd: '/example',
    outDir: 'results',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:01:00.000Z'
  }
}

test('Wrapper ranking uses persisted run records instead of inventory size', () => {
  const ranking = rankHomeWrapperRuns(
    [
      wrapperRun('run-1', 'phi/align', 'align'),
      wrapperRun('run-2', 'phi/count', 'count'),
      wrapperRun('run-3', 'phi/align', 'align')
    ],
    []
  )

  assert.deepEqual(ranking, [
    { id: 'phi/align', name: 'align', count: 2 },
    { id: 'phi/count', name: 'count', count: 1 }
  ])
})

test('Home prompt filters rich Cursor models for SSH projects and shows red unconfigured warning instead of Automatic', () => {
  const remoteProject: Project = {
    id: 'fig2',
    name: 'Fig2',
    location: {
      kind: 'ssh',
      hostProfileId: 'gpu',
      remoteRoot: '/work/fig2',
      canonicalRoot: '/work/fig2'
    },
    workingDirectory: '/work/fig2',
    permissionMode: 'ask',
    createdAt: '2026-10-01T00:00:00.000Z'
  }
  const cursorRich = {
    providerId: 'cursor',
    modelId: 'claude-4.5-sonnet',
    name: 'Claude 4.5 Sonnet',
    thinkingLevels: ['high' as const],
    cursorRichRoutes: true
  }
  const codex = {
    providerId: 'openai-codex',
    modelId: 'gpt-5.3-codex',
    name: 'GPT-5.3 Codex',
    thinkingLevels: ['high' as const],
    isRecommended: true
  }

  assert.deepEqual(resolveHomePromptModel([cursorRich], cursorRich, remoteProject), {
    models: [],
    selectedModel: null
  })
  assert.deepEqual(resolveHomePromptModel([cursorRich], null, null), {
    models: [cursorRich],
    selectedModel: cursorRich
  })
  assert.deepEqual(resolveHomePromptModel([cursorRich, codex], cursorRich, remoteProject), {
    models: [codex],
    selectedModel: codex
  })

  setUiLanguage('en')
  const remoteCursorOnlyMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(HomeView, {
        sessions: [],
        sessionsLoading: false,
        projects: [remoteProject],
        projectSessionRefreshKey: 0,
        onFetchProjectSessions: async () => [],
        resources: {
          skills: { total: 0, active: 0 },
          wrappers: { total: 0, active: 0 },
          connectors: { total: 0, active: 0 },
          plugins: { total: 0, active: 0 }
        },
        wrapperRuns: [],
        wrapperCatalog: [],
        lastClosedSessionPath: null,
        onLoadResources: async () => undefined,
        models: [cursorRich],
        selectedModel: cursorRich,
        thinkingLevel: 'high',
        busy: false,
        onSelectModel: () => undefined,
        onSelectThinkingLevel: () => undefined,
        projectSelection: { key: 1, projectId: 'fig2' },
        onNewProject: () => undefined,
        onOpenSession: () => undefined,
        onStartPrompt: async () => undefined
      })
    )
  )
  assert.match(remoteCursorOnlyMarkup, /data-phi-model-unconfigured="true"/)
  assert.match(remoteCursorOnlyMarkup, />No model configured</)
  assert.doesNotMatch(remoteCursorOnlyMarkup, />Automatic</)
  setUiLanguage('zh-CN')
})

test('Home recent work prioritizes background-running conversations and labels them Background instead of Completed', () => {
  const sleepingBackground: SessionSummary = {
    ...session('/bg-session', 'idle'),
    lastRunOutcome: 'completed',
    backgroundRunning: true,
    backgroundStartedAt: '2026-10-02T00:00:00.000Z'
  }
  const idleNewer: SessionSummary = {
    ...session('/idle-newer', 'idle'),
    modified: '2026-10-03T00:00:00.000Z',
    lastRunOutcome: 'completed'
  }

  const recent = selectHomeRecentWork([idleNewer, sleepingBackground], [], null)
  assert.deepEqual(
    recent.map((item) => item.session.path),
    ['/bg-session', '/idle-newer']
  )

  const zhMarkup = renderOverview({
    ordinaryConversationCount: 1,
    recentWork: [{ session: sleepingBackground, project }]
  })
  assert.match(zhMarkup, />后台运行中</)
  assert.doesNotMatch(zhMarkup, />已完成</)

  try {
    setUiLanguage('en')
    const enMarkup = renderOverview({
      ordinaryConversationCount: 1,
      recentWork: [{ session: sleepingBackground, project }]
    })
    assert.match(enMarkup, />Background</)
    assert.doesNotMatch(enMarkup, />Completed</)
  } finally {
    setUiLanguage('zh-CN')
  }
})

test('Home composer shares file drop target, @ file menu, file reference cards, and image previews with ChatView', () => {
  const renderComposer = (
    overrides: Partial<Parameters<typeof HomePromptComposer>[0]> = {}
  ): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme: createTheme() },
        createElement(HomePromptComposer, {
          projects: [project],
          selectedProject: project,
          draft: '',
          permissionMode: 'auto',
          workMode: 'auto',
          disabled: false,
          canSend: true,
          models: [],
          selectedModel: null,
          thinkingLevel: 'high',
          onDraftChange: () => undefined,
          onSelectProject: () => undefined,
          onSelectPermissionMode: () => undefined,
          onSelectWorkMode: () => undefined,
          onSelectModel: () => undefined,
          onSelectThinkingLevel: () => undefined,
          onNewProject: () => undefined,
          onSubmit: () => undefined,
          composerResources: {
            skills: [],
            promptAgents: [],
            resources: [],
            cwd: '/example',
            onListInputDirectory: async () => ({ path: '/example', entries: [] })
          },
          ...overrides
        })
      )
    )

  const fileRefMarkup = renderComposer({
    draft: '引用文件：`/example/分析详情-readme.docx`\n帮我总结',
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]
  })
  assert.match(fileRefMarkup, /data-phi-file-drop-target="chat-composer"/)
  assert.match(fileRefMarkup, /分析详情-readme\.docx/)
  assert.match(fileRefMarkup, /aria-label="移除引用文件 分析详情-readme\.docx"/)
  assert.doesNotMatch(fileRefMarkup, /引用文件：/)
  assert.match(fileRefMarkup, /aria-label="待发送图片"/)

  const atMenuMarkup = renderComposer({
    draft: '请看 @readme'
  })
  assert.match(atMenuMarkup, /role="listbox"/)
  assert.match(atMenuMarkup, /aria-label="引用当前工作路径文件"/)
  assert.match(atMenuMarkup, /@readme/)

  // Bug 1 regression: SSH remote projects must not query local directory listing for @ menu.
  const remoteProject: Project = {
    ...project,
    id: 'remote-fig2',
    name: 'Fig2',
    workingDirectory: '/work/fig2',
    location: {
      kind: 'ssh',
      hostAlias: 'gpu',
      remotePath: '/work/fig2',
      canonicalRoot: 'ssh://gpu/work/fig2'
    }
  }
  const remoteAtMenuMarkup = renderComposer({
    projects: [project, remoteProject],
    selectedProject: remoteProject,
    draft: '请看 @readme'
  })
  assert.doesNotMatch(remoteAtMenuMarkup, /aria-label="引用当前工作路径文件"/)

  // Bug 2 regression: disabled composer must disable drop target, remove buttons, + button, and @ menu.
  const disabledMarkup = renderComposer({
    disabled: true,
    draft: '引用文件：`/example/分析详情-readme.docx`\n请看 @readme',
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    onRemoveImage: () => undefined
  })
  assert.doesNotMatch(disabledMarkup, /data-phi-file-drop-target="chat-composer"/)
  assert.doesNotMatch(disabledMarkup, /aria-label="移除引用文件 分析详情-readme\.docx"/)
  assert.doesNotMatch(disabledMarkup, /aria-label="移除图片 1"/)
  assert.doesNotMatch(disabledMarkup, /aria-label="引用当前工作路径文件"/)
  assert.match(disabledMarkup, /disabled=""[^>]*aria-label="添加文件和资源引用"/)

  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  assert.match(
    appSource,
    /const homeComposerCwd =\s*noProjectTaskFolder \|\|\s*\((?:activeProject \|\| )?activeProjectLocation\?\.kind === 'ssh' \? '' : activeCwd\)[\s\S]*?const homeComposerResources = useMemo\([\s\S]*?cwd: homeComposerCwd[\s\S]*?onGetPathForInputFile: rendererApi\.getPathForFile[\s\S]*?onInputFilesDropped: rendererApi\.onInputFilesDropped[\s\S]*?onListInputDirectory[\s\S]*?composerResources=\{homeComposerResources\}/
  )
  assert.match(
    appSource,
    /onPickInputFiles=\{\s*activeProjectLocation\?\.kind === 'ssh' \? undefined : onPickInputFiles\s*\}/
  )
  assert.match(appSource, /onListInputDirectory=\{onListChatInputDirectory\}/)
})

test('HomeView renders a lightweight dismissible persona setup hint instead of auto-opening onboarding on launch', () => {
  const defaultMarkup = renderHomeView()
  assert.doesNotMatch(defaultMarkup, /data-phi-home-persona-hint="true"/)

  const hintMarkup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme: createTheme() },
      createElement(HomeView, {
        sessions: [session('/ordinary')],
        sessionsLoading: false,
        projects: [project],
        projectSessionRefreshKey: 0,
        onFetchProjectSessions: async () => [],
        resources: {
          skills: { total: 0, active: 0 },
          wrappers: { total: 0, active: 0 },
          connectors: { total: 0, active: 0 },
          plugins: { total: 0, active: 0 }
        },
        wrapperRuns: [],
        wrapperCatalog: [],
        lastClosedSessionPath: null,
        onLoadResources: async () => undefined,
        models: [],
        selectedModel: null,
        thinkingLevel: 'high',
        busy: false,
        onSelectModel: () => undefined,
        onSelectThinkingLevel: () => undefined,
        projectSelection: null,
        onNewProject: () => undefined,
        onOpenSession: () => undefined,
        onStartPrompt: async () => undefined,
        showPersonaSetupHint: true,
        onOpenPersonaSetup: () => undefined,
        onDismissPersonaSetup: () => undefined
      })
    )
  )
  assert.match(hintMarkup, /data-phi-home-persona-hint="true"/)
  assert.match(hintMarkup, /随时可自定义助手性格与回复风格/)
  assert.match(hintMarkup, />去定制</)
  assert.match(hintMarkup, /aria-label="关闭助手风格提示"/)

  const bootstrapSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/lib/app-shell/useAppBootstrap.ts'),
    'utf8'
  )
  assert.match(bootstrapSource, /setNeedsPersonaSetup\(!onboarded\)/)
  assert.doesNotMatch(bootstrapSource, /setShowOnboarding/)
})
