import { readFileSync } from 'node:fs'
import { beforeEach, afterEach } from 'node:test'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

// Keep these legacy behavioral assertions explicit about their presentation language.
beforeEach(() => setUiLanguage('zh-CN'))
afterEach(() => setUiLanguage('en'))

import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import SettingsDialog from '../src/renderer/src/components/SettingsDialog'
import { SETTINGS_RADIUS } from '../src/renderer/src/features/settings/lib/settingsRadius'
import { createMinimalTheme } from '../src/renderer/src/minimalTheme'
import { ReleaseHistorySection } from '../src/renderer/src/features/team/components/ReleaseHistorySection'
import { TeamPublishSection } from '../src/renderer/src/features/team/components/TeamPublishSection'
import { TeamSourceList } from '../src/renderer/src/features/team/components/TeamSourceList'
import { teamCopy } from '../src/renderer/src/features/team/lib/teamCopy'
import type { TeamSourceView } from '../src/renderer/src/features/team/lib/teamTypes'
import type { InstalledPackageView } from '../src/shared/packageManagerTypes'
import type { ModelOption, Project, ProviderAuthStatus } from '../src/renderer/src/types'

const provider: ProviderAuthStatus = {
  providerId: 'openai',
  name: 'OpenAI',
  configured: false,
  hasApiKey: true,
  hasOAuth: true,
  hasConfigError: false,
  statusText: '未配置'
}

type SettingsDialogProps = Parameters<typeof SettingsDialog>[0]

function renderSettingsDialog(overrides: Partial<SettingsDialogProps> = {}): string {
  const theme = createTheme({
    components: { MuiDialog: { defaultProps: { disablePortal: true } } }
  })
  const props: SettingsDialogProps = {
    open: true,
    category: 'providers',
    onCategoryChange: () => undefined,
    onClose: () => undefined,
    providers: [provider],
    personaMarkdown: null,
    onSavePersonaMarkdown: async () => undefined,
    onRefresh: async () => undefined,
    onOpenAddProvider: () => undefined,
    onLogout: () => undefined,
    projects: [],
    models: [],
    pendingApproval: null,
    updatingProjectId: null,
    onUpdateProjectPermissionMode: () => undefined,
    onUpdateProjectDefaults: () => undefined,
    onProjectUpdated: () => undefined,
    onOpenApprovalSession: () => undefined,
    onRespondApproval: () => undefined,
    noProjectTaskFolder: '/Users/example/Documents/Codex',
    allowExternalFileRead: false,
    preventSleepDuringRuns: false,
    nextActionSuggestionsEnabled: true,
    fileOpenConversationLayout: 'sidebar',
    isSavingAppSettings: false,
    onUpdateAppSettings: () => undefined,
    onPickNoProjectTaskFolder: () => undefined,
    environmentSnapshot: {
      scannedAt: '2026-01-01T00:00:00.000Z',
      firstScanCompleted: true,
      summaryDismissed: true,
      hostDependencies: [],
      hostTools: [],
      tools: [
        {
          id: 'nextflow',
          label: 'Nextflow',
          status: 'ready',
          source: 'detected',
          activePath: '/opt/nextflow',
          detectedPath: '/opt/nextflow',
          detectedVersion: '24.0.0'
        },
        {
          id: 'jupyter',
          label: 'Jupyter',
          status: 'missing',
          source: 'none'
        }
      ]
    },
    isLoadingEnvironment: false,
    isRedetectingEnvironment: false,
    onRedetectEnvironment: async () => undefined,
    onSetEnvironmentToolPath: async () => undefined,
    themeMode: 'system',
    onSelectThemeMode: () => undefined,
    themePalette: 'minimal',
    onSelectThemePalette: () => undefined,
    ...overrides
  }

  return renderToStaticMarkup(
    createElement(ThemeProvider, { theme }, createElement(SettingsDialog, props))
  )
}

test('settings dialog exposes environment toolchain detection', () => {
  const markup = renderSettingsDialog({ category: 'environment' })

  assert.match(markup, /环境/)
  assert.match(markup, /Nextflow/)
  assert.match(markup, /已就绪|重新检测/)
  assert.match(markup, /Jupyter/)
  assert.doesNotMatch(markup, /检测到：/)
})

test('settings dialog can open directly on provider configuration', () => {
  const markup = renderSettingsDialog({ category: 'providers' })

  assert.match(markup, /Provider/)
  assert.doesNotMatch(markup, /Provider 配置/)
  assert.match(markup, /data-phi-providers-refresh-button="true"/)
  assert.match(markup, /aria-label="(?:刷新状态|正在加载模型启用状态…)"/)
  assert.match(markup, /aria-label="添加 Provider"/)
  assert.doesNotMatch(markup, />刷新状态<|>添加 Provider</)
  assert.doesNotMatch(markup, /以 Markdown 形式描述助手/)
})

test('settings dialog has a dedicated web search category', () => {
  const markup = renderSettingsDialog({ category: 'web-search' })

  assert.match(markup, /网页搜索/)
  assert.match(markup, /读取设置/)
  assert.doesNotMatch(markup, /尚未配置任何 Provider/)
})

test('settings dialog hides the deferred team category while keeping bilingual team copy', () => {
  const chinese = renderSettingsDialog({ category: 'general' })
  assert.doesNotMatch(chinese, />团队</)
  assert.equal(teamCopy.announcement, '公告')
  assert.equal(teamCopy.teamOnly, '仅限本团队')
  assert.equal(teamCopy.forwardable, '允许转发')
  assert.match(teamCopy.teamOnlySourceReason, /尊重这项分享约定/)

  setUiLanguage('en')
  const english = renderSettingsDialog({ category: 'general' })
  assert.doesNotMatch(english, />Team</)
  assert.equal(teamCopy.announcement, 'Announcement')
  assert.equal(teamCopy.teamOnly, 'Only this team')
  assert.equal(teamCopy.forwardable, 'Allow forwarding')
  assert.match(teamCopy.teamOnlySourceReason, /respects that sharing request/)
})

test('team source cards render announcements as escaped plain text and show original sources', () => {
  const source: TeamSourceView = {
    id: 'source-1',
    teamId: 'team-1',
    teamName: '当前团队',
    publicKeyFingerprint: '0123456789abcdef',
    location: { kind: 'https', url: 'https://example.test/team' },
    addedAt: '2026-11-01T00:00:00.000Z',
    status: {
      state: 'healthy',
      lastSuccessfulRelease: 2,
      lastCheckedAt: '2026-11-04T08:00:00.000Z',
      lastErrorCode: null,
      withdrawnReleases: [],
      credentialProviders: [],
      credentialConflicts: [],
      skippedProviders: [],
      configuredProviders: [],
      submissionsAvailable: false,
      announcements: [
        { release: 1, publishedAt: '2026-11-02T08:00:00.000Z', text: '旧公告' },
        {
          release: 2,
          publishedAt: '2026-11-03T08:00:00.000Z',
          text: '<strong>纯文本</strong>\n**不是 Markdown**'
        }
      ],
      resources: {
        'skill:forwarded': {
          sharing: 'forwardable',
          originalSource: {
            teamId: 'upstream-team',
            teamName: '上游团队',
            publicKeyFingerprint: 'fedcba9876543210'
          }
        }
      }
    }
  }
  const theme = createTheme()
  const renderSource = (): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(TeamSourceList, {
          sources: [source],
          busySourceId: null,
          onCheck: () => undefined,
          onRemove: () => undefined,
          onSubmit: () => undefined
        })
      )
    )

  const chinese = renderSource()
  assert.match(chinese, /最新公告/)
  assert.match(chinese, /展开全部公告（2）/)
  assert.match(chinese, /原始来源：上游团队/)
  assert.match(chinese, /&lt;strong&gt;纯文本&lt;\/strong&gt;/)
  assert.match(chinese, /\*\*不是 Markdown\*\*/)
  assert.doesNotMatch(chinese, /<strong>纯文本<\/strong>/)
  assert.doesNotMatch(chinese, /旧公告/)

  setUiLanguage('en')
  source.teamName = 'Current Team'
  const originalSource = source.status.resources['skill:forwarded'].originalSource
  assert.ok(originalSource)
  originalSource.teamName = 'Upstream Team'
  const english = renderSource()
  assert.match(english, /Latest announcement/)
  assert.match(english, /Show all announcements \(2\)/)
  assert.match(english, /Original source: Upstream Team/)

  const rendererSource = readFileSync(
    new URL('../src/renderer/src/features/team/components/TeamSourceList.tsx', import.meta.url),
    'utf8'
  )
  assert.doesNotMatch(rendererSource, /dangerouslySetInnerHTML|ReactMarkdown|MarkdownRenderer/)
})

test('team publishing UI explains forwarding policy and marks announcement releases bilingually', () => {
  const entry: InstalledPackageView = {
    id: 'shared-skill',
    type: 'skill',
    version: '1.0.0',
    title: 'Shared skill',
    summary: 'summary',
    dir: '/tmp/shared-skill',
    installedAt: '2026-11-01T00:00:00.000Z',
    installedBy: 'user',
    registry: 'team:upstream',
    sha256: 'a'.repeat(64),
    trust: 'imported',
    teamSource: {
      teamId: 'upstream-team',
      teamName: '上游团队',
      teamKeyId: 'fedcba9876543210',
      release: 3,
      sharing: 'team-only'
    }
  }
  const theme = createTheme()
  const renderPublishing = (): string =>
    renderToStaticMarkup(
      createElement(
        ThemeProvider,
        { theme },
        createElement(
          'div',
          null,
          createElement(TeamPublishSection, {
            storeDir: '/tmp/team',
            teamId: 'managed-team',
            latestRelease: 1,
            packages: [entry],
            selected: [],
            sharingByKey: {},
            announcement: '更新说明',
            busy: false,
            published: null,
            onToggle: () => undefined,
            onSharingChange: () => undefined,
            onAnnouncementChange: () => undefined,
            onPublish: () => undefined,
            onAnnounceOnly: () => undefined
          }),
          createElement(ReleaseHistorySection, {
            releases: [
              {
                release: 1,
                publishedAt: '2026-11-03T08:00:00.000Z',
                memberIds: ['member-1'],
                withdrawn: false,
                hasAnnouncement: true
              }
            ],
            onWithdraw: () => undefined
          })
        )
      )
    )

  const chinese = renderPublishing()
  assert.match(chinese, /公告/)
  assert.match(chinese, /仅限本团队/)
  assert.match(chinese, /来源：上游团队/)
  assert.match(chinese, /尊重这项分享约定/)
  assert.match(chinese, /带公告/)
  assert.match(chinese, /type="checkbox"[^>]*disabled=""|disabled=""[^>]*type="checkbox"/)

  setUiLanguage('en')
  assert.ok(entry.teamSource)
  entry.teamSource.teamName = 'Upstream Team'
  const english = renderPublishing()
  assert.match(english, /Announcement/)
  assert.match(english, /Only this team/)
  assert.match(english, /Source: Upstream Team/)
  assert.match(english, /respects that sharing request/)
})

test('settings dialog keeps configured provider rows information-dense', () => {
  const markup = renderSettingsDialog({
    category: 'providers',
    providers: [
      {
        ...provider,
        providerId: 'deepseek',
        name: 'DeepSeek',
        configured: true,
        hasOAuth: false,
        statusText: 'stored'
      },
      {
        ...provider,
        providerId: 'moonshot',
        name: 'Moonshot (Kimi API)',
        configured: true,
        statusText: 'stored'
      }
    ]
  })

  assert.match(markup, /DeepSeek/)
  assert.match(markup, /deepseek/)
  assert.match(markup, /Moonshot \(Kimi API\)/)
  assert.match(markup, /moonshot/)
  assert.match(markup, /API Key/)
  assert.match(markup, /已配置/)
  assert.doesNotMatch(markup, /aria-label="Moonshot \(Kimi API\) Auth 登录"/)
  assert.doesNotMatch(markup, /aria-label="DeepSeek Auth 登录"/)
  assert.equal((markup.match(/aria-label="登出"/g) ?? []).length, 2)
  assert.doesNotMatch(markup, />登出<\/button>/)
  assert.doesNotMatch(markup, /MuiAlert-root/)
})

test('settings dialog omits internal diagnostics and legacy developer extensions', () => {
  const markup = renderSettingsDialog({ category: 'general' })

  assert.doesNotMatch(markup, />诊断</)
  assert.doesNotMatch(markup, />高级</)
  assert.doesNotMatch(markup, /复制支持摘要/)
  assert.doesNotMatch(markup, /开发者扩展/)
})

test('settings dialog integrates palette and brightness radio rows under appearance', () => {
  const markup = renderSettingsDialog({ category: 'appearance', themePalette: 'asana' })
  assert.match(markup, /role="radiogroup"/)
  assert.match(markup, /配色/)
  assert.match(markup, /Minimal（默认）/)
  assert.match(markup, /你的名字/)
  const checkedRadio = markup.match(
    /<input[^>]*name="theme-palette"[^>]*checked=""[^>]*>|<input[^>]*checked=""[^>]*name="theme-palette"[^>]*>/
  )?.[0]
  assert.ok(checkedRadio?.includes('value="asana"'))
})

test('settings dialog exposes general application settings', () => {
  const markup = renderSettingsDialog({ category: 'general' })

  assert.match(markup, /通用/)
  assert.match(markup, /无项目任务文件夹/)
  assert.match(markup, /在项目外启动的任务默认存储数据的位置。/)
  assert.match(markup, /\/Users\/example\/Documents\/Codex/)
  assert.match(markup, /更改/)
  assert.match(markup, /允许读取项目外文件/)
  assert.match(markup, /仅用于文件悬停预览/)
  assert.match(markup, /不会授予写入、执行或删除权限/)
  assert.match(markup, /运行任务时防止系统休眠/)
  assert.match(markup, /提示词建议/)
  assert.match(markup, /外部技能/)
  assert.match(markup, /从 Agents、Claude、Codex 或 Cursor 选择技能复制到 Phi/)
  assert.match(markup, /导入技能…/)
  assert.doesNotMatch(markup, /Agents · /)
  assert.match(markup, /打开文件时的对话布局/)
  assert.match(markup, /并排显示对话/)
  assert.match(markup, /对话保留在标签区/)
  assert.match(markup, /checked=""[^>]*value="sidebar"|value="sidebar"[^>]*checked=""/)
  assert.match(markup, /上下文压缩/)
  assert.match(markup, /自动压缩设置仅作用于当前会话/)
  assert.match(markup, /打开会话后可调整压缩设置/)
  assert.doesNotMatch(markup, /从 ~\/\.agents 加载技能/)
  assert.doesNotMatch(markup, /生物数据库工具/)
  assert.doesNotMatch(markup, /本地路径点击方式/)
  assert.doesNotMatch(markup, /添加 Provider/)
})

test('general settings shows current-session compaction controls', () => {
  const markup = renderSettingsDialog({
    category: 'general',
    autoCompactionTarget: {
      sessionPath: 'phi-session:session-a',
      phiSessionId: 'session-a',
      sessionGeneration: 0
    },
    onCompactContext: () => undefined
  })

  assert.match(markup, /正在读取自动压缩设置/)
  assert.match(markup, /aria-label="压缩当前会话上下文"/)
})

test('settings dialog renders global security policy center and compact project audit controls', () => {
  const project: Project = {
    id: 'project-1',
    name: 'test',
    location: {
      kind: 'local',
      path: '/Users/example/Downloads/Work/App/Phi',
      realPath: '/Users/example/Downloads/Work/App/Phi'
    },
    workingDirectory: '/Users/example/Downloads/Work/App/Phi',
    permissionMode: 'full',
    createdAt: '2026-09-06T00:00:00.000Z'
  }
  const model: ModelOption = {
    providerId: 'openai',
    modelId: 'gpt-test',
    name: 'GPT Test',
    thinkingLevels: ['high']
  }
  const markup = renderSettingsDialog({
    category: 'permissions',
    projects: [project],
    models: [model]
  })

  assert.match(markup, /新建项目默认策略/)
  assert.match(markup, /全局安全规则/)
  assert.match(markup, /项目权限/)
  assert.match(markup, /全部设为询问/)
  assert.match(markup, /\/Users\/example\/Downloads\/Work\/App\/Phi/)
  assert.doesNotMatch(markup, /当前没有待审批操作/)
  assert.doesNotMatch(markup, /默认模型/)
  assert.doesNotMatch(markup, /思考等级/)
})

test('memory settings list each project with lesson recording tied to project memory', () => {
  const base = {
    workingDirectory: '/work/demo',
    permissionMode: 'ask' as const,
    createdAt: '2026-01-01T00:00:00.000Z'
  }
  const projects: Project[] = [
    {
      ...base,
      id: 'local-on',
      name: 'Local on',
      location: { kind: 'local', path: '/work/demo', realPath: '/work/demo' },
      memory: { enabled: true, learn: true }
    },
    {
      ...base,
      id: 'remote-off',
      name: 'Remote off',
      location: {
        kind: 'ssh',
        hostProfileId: 'host',
        remoteRoot: '/srv/demo',
        canonicalRoot: '/srv/demo'
      },
      memory: { enabled: false, learn: false }
    }
  ]
  const markup = renderSettingsDialog({ category: 'memory', projects })

  assert.match(markup, /记忆/)
  assert.match(markup, /不会写到服务器/)
  assert.match(markup, /Local on[\s\S]*本地项目/)
  assert.match(markup, /Remote off[\s\S]*远程项目/)
  // 2 global memory switches (both checked) + 1 select-all checkbox + 2 projects x (1 select checkbox + 2 switches).
  // The first project has both switches on; 3 batch action buttons (with 0 selected) + remote lesson switch are disabled.
  assert.equal((markup.match(/type="checkbox"/g) ?? []).length, 9)
  assert.equal((markup.match(/checked=""/g) ?? []).length, 4)
  assert.equal((markup.match(/disabled=""/g) ?? []).length, 4)
})

test('settings dialog uses a calm single-layer compositor transition without ripple clip-path or rotation', () => {
  const markup = renderSettingsDialog({ category: 'general' })
  assert.match(markup, /data-phi-settings-dialog="true"/)
  assert.match(markup, /data-phi-settings-sidebar="true"/)
  assert.match(markup, /data-phi-settings-content="true"/)
  assert.match(markup, /data-phi-settings-close="true"/)
  assert.doesNotMatch(markup, /data-phi-settings-bloom-aura/)

  const transitionSource = readFileSync(
    new URL('../src/renderer/src/components/DialogBloomTransition.tsx', import.meta.url),
    'utf8'
  )
  assert.doesNotMatch(transitionSource, /ellipse\(|rotate\(/)
  assert.match(transitionSource, /prefersReducedMotion\(\)/)
  assert.doesNotMatch(transitionSource, /offsetHeight|offsetWidth|getBoundingClientRect/)
  // Keep `fill: 'forwards'` exit animation tracked until onExited / next enter cancels it,
  // preventing keepMounted dialogs (e.g. SettingsDialog via Manage Servers) from reopening invisible.
  assert.match(transitionSource, /onExited=\{\(\) => \{[\s\S]*?cancelAnimations\(\)/)
  const exitSection = transitionSource.slice(transitionSource.indexOf('const handleExit'))
  assert.doesNotMatch(exitSection, /animationsRef\.current = \[\]/)
})

test('appearance settings expose three background style options defaulting to weather and time', () => {
  const markup = renderSettingsDialog({ category: 'appearance' })
  assert.match(markup, /背景风格/)
  assert.match(markup, /跟随天气与时间/)
  assert.match(markup, /主题色（工作区）/)
  assert.match(markup, /主题色（全局）/)
  const checkedRadio = markup.match(
    /<input[^>]*name="background-style"[^>]*checked=""[^>]*>|<input[^>]*checked=""[^>]*name="background-style"[^>]*>/
  )?.[0]
  assert.ok(checkedRadio?.includes('value="sky"'))
})

test('settings dialog enforces four-tier concentric border-radius hierarchy under minimal theme', () => {
  const baseTheme = createMinimalTheme('light')
  const base = Number(baseTheme.shape.borderRadius)
  assert.equal(base, 8)
  assert.equal(SETTINGS_RADIUS.shell * base, 20)
  assert.equal(SETTINGS_RADIUS.card * base, 12)
  assert.equal(SETTINGS_RADIUS.navRow * base, 10)
  assert.equal(SETTINGS_RADIUS.control * base, 8)
  assert.equal(SETTINGS_RADIUS.navIcon * base, 7)
  assert.equal(SETTINGS_RADIUS.badge * base, 6)
  assert.ok(
    SETTINGS_RADIUS.shell > SETTINGS_RADIUS.card &&
      SETTINGS_RADIUS.card > SETTINGS_RADIUS.navRow &&
      SETTINGS_RADIUS.navRow > SETTINGS_RADIUS.control &&
      SETTINGS_RADIUS.control > SETTINGS_RADIUS.navIcon &&
      SETTINGS_RADIUS.navIcon > SETTINGS_RADIUS.badge
  )

  const theme = createTheme(baseTheme, {
    components: { MuiDialog: { defaultProps: { disablePortal: true } } }
  })
  const markup = renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(SettingsDialog, {
        open: true,
        category: 'permissions',
        onCategoryChange: () => undefined,
        onClose: () => undefined,
        providers: [provider],
        personaMarkdown: null,
        onSavePersonaMarkdown: async () => undefined,
        onRefresh: async () => undefined,
        onOpenAddProvider: () => undefined,
        onLogout: () => undefined,
        projects: [
          {
            id: 'project-1',
            name: 'test',
            location: {
              kind: 'local',
              path: '/Users/example/Downloads/Work/App/Phi',
              realPath: '/Users/example/Downloads/Work/App/Phi'
            },
            workingDirectory: '/Users/example/Downloads/Work/App/Phi',
            permissionMode: 'ask',
            createdAt: '2026-09-06T00:00:00.000Z'
          }
        ],
        models: [],
        pendingApproval: null,
        updatingProjectId: null,
        onUpdateProjectPermissionMode: () => undefined,
        onUpdateProjectDefaults: () => undefined,
        onProjectUpdated: () => undefined,
        onOpenApprovalSession: () => undefined,
        onRespondApproval: () => undefined,
        noProjectTaskFolder: '/Users/example/Documents/Codex',
        allowExternalFileRead: false,
        preventSleepDuringRuns: false,
        nextActionSuggestionsEnabled: true,
        fileOpenConversationLayout: 'sidebar',
        isSavingAppSettings: false,
        onUpdateAppSettings: () => undefined,
        onPickNoProjectTaskFolder: () => undefined,
        environmentSnapshot: null,
        isLoadingEnvironment: false,
        isRedetectingEnvironment: false,
        onRedetectEnvironment: async () => undefined,
        onSetEnvironmentToolPath: async () => undefined,
        themeMode: 'light',
        onSelectThemeMode: () => undefined,
        themePalette: 'plotdb',
        onSelectThemePalette: () => undefined
      })
    )
  )

  // Verify Emotion SSR emits exact 20px shell, 12px cards, 10px nav rows, 8px controls, 7px nav icons, and 6px badges
  assert.match(markup, /border-radius:20px/)
  assert.match(markup, /border-radius:12px/)
  assert.match(markup, /border-radius:10px/)
  assert.match(markup, /border-radius:8px/)
  assert.match(markup, /border-radius:7px/)
  assert.match(markup, /border-radius:6px/)
})
