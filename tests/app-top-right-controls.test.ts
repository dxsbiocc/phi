import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material'
import { TopRightControls } from '../src/renderer/src/components/app-shell/TopRightControls'
import type { WorkspaceSidePanelMode } from '../src/renderer/src/lib/workspaceSidePanelMode'
import { workspaceSidebarModeIsExpanded } from '../src/renderer/src/lib/workspaceSidebar'
import { workspaceScopeLabelForCwd } from '../src/renderer/src/lib/workspaceScope'
import { publishEnvSetupState } from '../src/renderer/src/lib/envSetupStore'
import { setUiLanguage } from '../src/renderer/src/lib/i18n'

test.beforeEach(() => setUiLanguage('zh-CN'))
test.afterEach(() => setUiLanguage('en'))

function renderControls(
  options: {
    showSidePanelRefresh?: boolean
    sidePanelRefreshDisabled?: boolean
    showSidePanelButtons?: boolean
    activePanels?: WorkspaceSidePanelMode[]
  } = {}
): string {
  const theme = createTheme()
  return renderToStaticMarkup(
    createElement(
      ThemeProvider,
      { theme },
      createElement(TopRightControls, {
        showSidePanelRefresh: options.showSidePanelRefresh ?? true,
        sidePanelRefreshDisabled: options.sidePanelRefreshDisabled ?? false,
        activePanels: options.activePanels ?? [],
        showSidePanelButtons: options.showSidePanelButtons ?? true,
        onRefreshSidePanel: () => undefined,
        onTogglePanel: () => undefined
      })
    )
  )
}

test('workspace top-right controls place jobs, terminal, and browser side by side', () => {
  const markup = renderControls()
  const refreshIndex = markup.indexOf('aria-label="刷新文件树"')
  const jobsIndex = markup.indexOf('aria-label="后台任务"')
  const terminalIndex = markup.indexOf('aria-label="终端"')
  const browserIndex = markup.indexOf('aria-label="浏览器"')

  assert.ok(refreshIndex >= 0)
  assert.ok(jobsIndex > refreshIndex)
  assert.ok(terminalIndex > jobsIndex)
  assert.ok(browserIndex > terminalIndex)
  assert.match(markup, /data-phi-background-jobs-toggle-button="true"/)
  assert.match(markup, /data-phi-terminal-toggle-button="true"/)
  assert.match(markup, /data-phi-browser-toggle-button="true"/)
  assert.doesNotMatch(markup, /aria-label="最小化"/)
  assert.doesNotMatch(markup, /aria-label="右侧面板全屏"/)
  assert.doesNotMatch(markup, /aria-label="展开右侧栏"/)
  assert.match(markup, /data-phi-top-right-controls="workspace"/)
  assert.match(markup, /data-phi-workspace-side-panel-refresh-button="true"/)
})

test('right-side buttons use Go icons and the left navigation color treatment', () => {
  const controlsSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/app-shell/TopRightControls.tsx'),
    'utf8'
  )

  assert.match(
    controlsSource,
    /import \{ GoGlobe, GoStack, GoSync, GoTerminal \} from 'react-icons\/go'/
  )
  assert.match(controlsSource, /<PhiIcons\.action\.bell aria-hidden size=\{19\}/)
  assert.match(controlsSource, /<GoStack aria-hidden focusable="false" size=\{19\.5\}/)
  assert.match(controlsSource, /<GoTerminal aria-hidden focusable="false" size=\{19\.5\}/)
  assert.match(controlsSource, /<GoGlobe aria-hidden focusable="false" size=\{18\.5\}/)
  assert.match(controlsSource, /color: active \? 'primary\.main' : 'text\.secondary'/)
  assert.match(controlsSource, /bgcolor: 'action\.hover'/)
  assert.doesNotMatch(controlsSource, /bgcolor: activePanel ===/)
})

test('workspace top-right controls mark every open slot as pressed', () => {
  const markup = renderControls({
    activePanels: ['jobs', 'browser'],
    showSidePanelRefresh: false
  })

  assert.match(markup, /aria-label="后台任务"/)
  assert.match(markup, /aria-label="终端"/)
  assert.match(markup, /aria-label="浏览器"/)
  assert.doesNotMatch(markup, /aria-label="刷新文件树"/)
  assert.match(markup, /aria-label="后台任务" aria-pressed="true"/)
  assert.match(markup, /aria-label="终端" aria-pressed="false"/)
  assert.match(markup, /aria-label="浏览器" aria-pressed="true"/)
})

test('workspace top-right controls can disable refresh without moving panel buttons', () => {
  const markup = renderControls({ sidePanelRefreshDisabled: true })

  assert.match(markup, /aria-label="刷新文件树"/)
  assert.match(markup, /disabled=""/)
  assert.match(markup, /aria-label="后台任务"/)
  assert.match(markup, /aria-label="终端"/)
  assert.match(markup, /aria-label="浏览器"/)
})

test('workspace top-right controls hide refresh when the side panel is hidden', () => {
  const markup = renderControls({ showSidePanelRefresh: false })

  assert.doesNotMatch(markup, /aria-label="刷新文件树"/)
  assert.match(markup, /aria-label="后台任务"/)
  assert.match(markup, /aria-label="终端"/)
  assert.match(markup, /aria-label="浏览器"/)
})

test('workspace top-right controls stay hidden when not requested', () => {
  assert.equal(renderControls({ showSidePanelRefresh: false, showSidePanelButtons: false }), '')
})

test('analysis workspace skips the blank outer titlebar', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const titlebarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/app-shell/WorkspaceTitlebar.tsx'),
    'utf8'
  )
  const viewSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/workspace/WorkspaceView.tsx'),
    'utf8'
  )

  assert.match(appSource, /const isAnalysisWorkspaceView = activeView === 'analysis'/)
  assert.match(
    appSource,
    /const showWorkspaceTitlebar =\s*!isAnalysisWorkspaceView && !isResourceWorkspaceView && !showWorkspaceTabs/
  )
  assert.doesNotMatch(appSource, /activeView !== 'analysis' \|\| Boolean\(filePreview\)/)
  // The titlebar switch now lives with the workspace layout.
  assert.match(viewSource, /\{showTitlebar \? \(/)
  assert.match(appSource, /showTitlebar=\{showWorkspaceTitlebar\}/)
  assert.match(titlebarSource, /data-phi-workspace-file-header="true"/)
  assert.match(titlebarSource, /data-phi-workspace-file-tabs="true"/)
  assert.match(titlebarSource, /borderRadius: '999px'/)
  assert.match(appSource, /layout="workspace"/)
  assert.match(appSource, /tabs: workspaceFileTabs,/)
})

test('workspace sessions and resources share the same tab strip', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const tabSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/WorkspaceResourceTabs.tsx'),
    'utf8'
  )
  const tabTypesSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/lib/workspaceResourceTabs.ts'),
    'utf8'
  )
  const tabNavigationSource = readFileSync(
    resolve(
      process.cwd(),
      'src/renderer/src/features/workspace/hooks/useWorkspaceTabNavigation.ts'
    ),
    'utf8'
  )

  assert.match(appSource, /const \[workspaceTabs, setWorkspaceTabs\] = useState<WorkspaceTab\[\]>/)
  assert.match(appSource, /workspaceSessionTabKey\(activeSessionPath, activeSessionGeneration\)/)
  assert.match(
    appSource,
    /const showWorkspaceTabs =\s*visibleWorkspaceTabs\.length > 0 &&\s*\(activeView === 'chat' \|\| activeView === 'analysis' \|\| isResourceWorkspaceView\)/
  )
  assert.match(appSource, /workspaceFileWorkspaceTabs/)
  assert.match(appSource, /visibleWorkspaceTabsForState\(\{/)
  assert.match(appSource, /sessionTabWasOpened/)
  assert.match(tabTypesSource, /export function visibleWorkspaceTabsForState/)
  assert.match(appSource, /workspaceFileTabKey\(tab\.id\)/)
  assert.match(
    readFileSync(
      resolve(
        process.cwd(),
        'src/renderer/src/features/workspace/hooks/useWorkspaceTabNavigation.ts'
      ),
      'utf8'
    ),
    /isWorkspaceFileWorkspaceTab\(tab\)/
  )
  assert.match(appSource, /tabs: visibleWorkspaceTabs,/)
  assert.match(appSource, /onSelect: onSelectWorkspaceTab,/)
  assert.match(appSource, /onClose: onCloseWorkspaceTab,/)
  assert.doesNotMatch(tabNavigationSource, /selectTabFromChrome/)
  assert.match(
    appSource,
    /activeWorkspaceResourceTab\.kind === 'plugins'[\s\S]{0,500}<(?:Preloaded)?PhiPluginsView/
  )
  assert.match(
    tabNavigationSource,
    /tab\.kind === 'skills' && context\.activeSkillId === tab\.itemId[\s\S]{0,40}setActiveSkillId\(null\)/
  )
  assert.match(
    tabNavigationSource,
    /tab\.kind === 'mcp' && context\.activeMcpServerId === tab\.itemId[\s\S]{0,40}setActiveMcpServerId\(null\)/
  )
  assert.match(
    tabNavigationSource,
    /tab\.kind === 'wrappers' && context\.selectedWrapperId === tab\.itemId[\s\S]{0,40}setSelectedWrapperId\(null\)/
  )
  assert.match(appSource, /activeWorkspaceFileTabContent/)
  assert.match(
    appSource,
    /activeWorkspaceTab\?\.kind === 'subagent'[\s\S]{0,350}<(?:Preloaded)?SubagentSessionTabPanel/
  )
  assert.match(
    appSource,
    /activeWorkspaceTab\?\.kind === 'session'[\s\S]{0,100}\?\s*\(?\s*chatWorkspaceContent[\s\S]{0,150}\?\s*\(?\s*activeWorkspaceFileTabContent[\s\S]{0,150}\?\s*\(?\s*activeWorkspaceResourceContent/
  )
  assert.match(
    tabTypesSource,
    /export type WorkspaceTab =\s*\|?\s*WorkspaceSessionTab\s*\| WorkspaceResourceTab/
  )
  assert.match(tabTypesSource, /WorkspaceFileWorkspaceTab/)
  assert.match(tabSource, /session: PhiIcons\.nav\.chat/)
  assert.match(tabSource, /file: PhiIcons\.file\.document/)
  assert.match(tabSource, /directory: PhiIcons\.file\.directory/)
  assert.match(tabSource, /notebook: PhiIcons\.file\.jupyter/)
})

test('workspace top-right controls are app-level chrome, not notebook-only content', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const chromeSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/app-shell/AppWindowChrome.tsx'),
    'utf8'
  )
  const controlsSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/components/app-shell/TopRightControls.tsx'),
    'utf8'
  )

  assert.match(
    appSource,
    /import \{ WINDOW_TITLEBAR_HEIGHT, windowChromeLayout \} from '\.\/lib\/windowChromeLayout'/
  )
  // The titlebar offsets now live with the chrome that uses them.
  assert.match(chromeSource, /const titlebarChromeHorizontalInsetPx = 14/)
  assert.match(controlsSource, /export const titlebarChromeIconButtonSize = 28/)
  assert.match(
    chromeSource,
    /const titlebarChromeTopOffset = `\$\{\(WINDOW_TITLEBAR_HEIGHT - titlebarChromeIconButtonSize\) \/ 2\}px`/
  )
  assert.match(controlsSource, /width: titlebarChromeIconButtonSize/)
  assert.match(controlsSource, /height: titlebarChromeIconButtonSize/)
  assert.match(chromeSource, /pointerEvents: 'auto'[\s\S]{0,120}WebkitAppRegion: 'no-drag'/)
  assert.match(chromeSource, /data-phi-workspace-top-right-chrome="true"/)

  // Chrome renders as one block after every draggable workspace layer.
  const chromeIndex = appSource.indexOf('<AppWindowChrome')
  const workspaceTitlebarIndex = appSource.indexOf(
    "WebkitAppRegion: 'drag'",
    appSource.indexOf('{showWorkspaceTitlebar ? (')
  )
  const workspaceSidePanelIndex = appSource.indexOf('data-phi-workspace-side-panel-shell="true"')
  assert.ok(chromeIndex >= 0, 'expected App.tsx to render the chrome block')
  assert.ok(
    chromeIndex > workspaceTitlebarIndex,
    'top-right controls must render after workspace drag titlebars so clicks are not swallowed'
  )
  assert.ok(
    chromeIndex > workspaceSidePanelIndex,
    'top-right controls must render after the workspace side panel shell so they stay clickable on top'
  )
  assert.doesNotMatch(appSource, /isChatWorkspaceView \? \([\s\S]{0,400}<TopRightControls/)

  assert.match(chromeSource, /left: `\$\{layout\.topLeftChromeInset\}px`/)
  assert.match(
    chromeSource,
    /data-phi-window-top-left-chrome="true"[\s\S]{0,900}<MacWindowControls/
  )
  assert.match(chromeSource, /position: 'absolute'/)
  assert.match(
    chromeSource,
    /data-phi-workspace-top-right-chrome="true"[\s\S]{0,700}<TopRightControls/
  )
  assert.match(chromeSource, /top: titlebarChromeTopOffset/)
  assert.match(
    chromeSource,
    /const shiftPx = sidePanelOpen \? sidePanelWidth \+ \(sidePanelOverlay \? 0 : 1\) : 0/
  )
  assert.match(
    chromeSource,
    /right: titlebarChromeHorizontalInset,[\s\S]{0,120}translate3d\(-\$\{shiftPx\}px, 0, 0\)/
  )
  assert.match(chromeSource, /sidePanelOverlay \? 0 : 1/)
  assert.match(chromeSource, /showSidePanelRefresh=\{false\}/)
  assert.match(chromeSource, /sidePanelRefreshDisabled=\{false\}/)
  assert.match(appSource, /onRefreshSidePanel=\{onRefreshWorkspaceSidePanel\}/)
  assert.match(appSource, /onTogglePanel=\{onToggleWorkspaceSidePanel\}/)
  assert.match(
    readFileSync(
      resolve(process.cwd(), 'src/renderer/src/lib/app-shell/useWorkspaceSidePanel.ts'),
      'utf8'
    ),
    /toggleWorkspaceSidePanelModeForLayout\(current, mode, canSplit\)/
  )
  assert.doesNotMatch(appSource, /showSidePanelFullscreen/)
  assert.doesNotMatch(appSource, /workspaceSidePanelFullscreen/)
  assert.doesNotMatch(appSource, /onToggleWorkspaceSidePanelFullscreen/)
  assert.doesNotMatch(appSource, /FiMaximize2/)
  assert.doesNotMatch(appSource, /FiMinimize2/)
  assert.match(chromeSource, /<TopRightControls/)
  assert.match(controlsSource, /const RefreshIcon = GoSync/)
  assert.doesNotMatch(appSource, /GoSidebarCollapse/)
  assert.doesNotMatch(appSource, /GoSidebarExpand/)
  assert.doesNotMatch(appSource, /TbLayoutSidebarRight/)
  assert.doesNotMatch(chromeSource, /<TopRightControls[\s\S]{0,400}onMinimize=/)
  assert.doesNotMatch(appSource, /FiMinus/)
  assert.doesNotMatch(appSource, /topRightControls=\{\(chromeState\) =>/)
})

test('workspace file previews and chats can show the shared right side panel', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')

  assert.match(appSource, /data-phi-workspace-side-panel-shell="true"/)
  assert.match(
    appSource,
    /workspaceSidePanelSlots\.length > 0 \? \([\s\S]*?<(?:Preloaded)?WorkspaceSidePanel/
  )
  assert.match(appSource, /slots=\{workspaceSidePanelSlots\}/)
  assert.match(appSource, /if \(mode === 'jobs'\) \{[\s\S]*?<(?:Preloaded)?BackgroundJobsPanel/)
  assert.doesNotMatch(appSource, /<WorkspaceSidePanel[\s\S]{0,180}workspaceRootPath=/)
  assert.doesNotMatch(appSource, /<WorkspaceSidePanel[\s\S]{0,180}activeWorkspacePath=/)
  assert.doesNotMatch(
    appSource,
    /activeWorkspaceFileTab\.kind !== 'notebook'[\s\S]{0,900}<WorkspaceSidePanel/
  )
  assert.doesNotMatch(appSource, /activeChatView[\s\S]{0,900}<WorkspaceSidePanel/)
  assert.match(appSource, /label=\{appCopy\.resizeWorkspace\}/)
  const panelHookSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/lib/app-shell/useWorkspaceSidePanel.ts'),
    'utf8'
  )
  assert.match(
    panelHookSource,
    /const \[width, setWidth\] = useState\(defaultWorkspaceSidePanelWidth\)/
  )
  assert.match(
    panelHookSource,
    /workspaceSidePanelWidthForViewport\(\{[\s\S]{0,200}preferredWidth: width[\s\S]{0,200}maximum: maxWorkspaceSidePanelWidth/
  )
  assert.match(panelHookSource, /beginSidePanelResize\(event, width, setWidth\)/)
  assert.match(
    panelHookSource,
    /Math\.min\(\s*maxWorkspaceSidePanelWidth,\s*Math\.max\(minWorkspaceSidePanelWidth, startWidth - \(clientX - startX\)\)\s*\)/
  )
  assert.doesNotMatch(appSource, /browserSidePanelWidth/)
  assert.doesNotMatch(
    appSource,
    /workspaceSidePanelSlots\.includes\('browser'\)[\s\S]{0,200}(?:EffectiveWidth|SidePanelWidth)/
  )
  assert.match(appSource, /maximized=\{workspaceSidePanelState\.maximized\}/)
  assert.match(appSource, /onCloseSlot=\{onCloseWorkspaceSidePanelSlot\}/)
  assert.match(appSource, /onToggleMaximized=\{toggleWorkspaceSidePanelMaximized\}/)
  assert.match(
    panelHookSource,
    /canSplit = viewport\.width >= splitViewportWidth && viewport\.height >= splitViewportHeight/
  )
  assert.doesNotMatch(appSource, /<WorkspaceSidePanel[\s\S]{0,180}treeRevision=/)
  assert.doesNotMatch(appSource, /<WorkspaceSidePanel[\s\S]{0,180}titlebarInsetEnd=/)
  assert.doesNotMatch(appSource, /position: 'fixed'[\s\S]{0,120}inset: 0/)
})

test('terminal panel renders through its workbench slot with the slot header actions', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')

  assert.match(
    appSource,
    /<(?:Preloaded)?TerminalPanel[\s\S]{0,160}bridge=\{rendererApi\.terminal\}[\s\S]{0,160}headerActions=\{slotContext\.headerActions\}/
  )
  assert.match(
    appSource,
    /useTerminalWorkspaceRestoration\(\s*rendererApi\.terminal,\s*projects,\s*activeProjectId,\s*activePhiSessionId\s*\)/
  )
  // Maximize and close are owned by the workbench, not by terminal-local App state.
  assert.doesNotMatch(appSource, /terminalPanelMaximized/)
})

test('workspace session tabs do not stack stale file previews under chat', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const chatWorkspaceStart = appSource.indexOf('const chatWorkspaceContent =')
  const activeAnalysisViewStart = appSource.indexOf(
    'const activeAnalysisView =',
    chatWorkspaceStart
  )
  const chatWorkspaceSource = appSource.slice(chatWorkspaceStart, activeAnalysisViewStart)

  assert.ok(chatWorkspaceStart >= 0)
  assert.ok(activeAnalysisViewStart > chatWorkspaceStart)
  assert.doesNotMatch(chatWorkspaceSource, /<FilePreviewPanel/)
  assert.match(appSource, /compactComposerControls=\{activeView === 'analysis'\}/)
  assert.doesNotMatch(
    appSource,
    /compactComposerControls=\{activeView === 'analysis' \|\| filePreview !== null\}/
  )
})

test('reselecting an open workspace file preserves the manually chosen sidebar', () => {
  const routingSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/lib/app-shell/useWorkspaceNotebookTabRouting.ts'),
    'utf8'
  )

  const selectFileTabStart = routingSource.indexOf('const onSelectWorkspaceFileTab = useCallback')
  const closeFileTabStart = routingSource.indexOf('const onCloseWorkspaceFileTab = useCallback')
  assert.ok(selectFileTabStart >= 0)
  assert.ok(closeFileTabStart > selectFileTabStart)
  assert.doesNotMatch(
    routingSource.slice(selectFileTabStart, closeFileTabStart),
    /applyFileOpenConversationLayout\(\)|setWorkspaceSidebarMode/
  )
})

test('conversation tab and sidebar expose opposite companion layout actions', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const sidebarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppWorkspaceSidebar.tsx'),
    'utf8'
  )

  assert.match(appSource, /const onDockConversationToSidebar = useCallback/)
  assert.match(appSource, /const onRestoreConversationToMain = useCallback/)
  assert.match(appSource, /onDockSessionTab:[\s\S]{0,160}onDockConversationToSidebar[\s\S]{0,60}/)
  assert.doesNotMatch(appSource, /<CompanionChatToggle[\s\S]{0,100}destination="sidebar"/)
  assert.match(appSource, /onRestoreConversationToMain=\{onRestoreConversationToMain\}/)
  assert.match(sidebarSource, /destination="tab"/)
  assert.match(sidebarSource, /onRestoreConversationToMain/)
})

test('file opening applies the saved conversation layout preference', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const openersSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/file-preview/lib/pathOpeners.ts'),
    'utf8'
  )

  assert.match(appSource, /const applyFileOpenConversationLayout = useCallback/)
  assert.match(appSource, /sidebarStateForFileOpenConversationLayout/)
  // Path routing lives in its own module now; the layout must still be applied first.
  assert.doesNotMatch(appSource, /const previewFilePathInWorkspaceTab = useCallback/)
  assert.match(
    openersSource,
    /export function previewFileInWorkspaceTab[\s\S]{0,240}targets\.applyLayout\(\)/
  )
  const routingSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/lib/app-shell/useWorkspaceNotebookTabRouting.ts'),
    'utf8'
  )
  assert.match(
    routingSource,
    /const onOpenNotebookWorkspaceFile = useCallback[\s\S]{0,1200}applyFileOpenConversationLayout\(\)/
  )
})

test('workspace files are available from the left sidebar activity item', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const activitySource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppActivityBar.tsx'),
    'utf8'
  )
  const sidebarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppWorkspaceSidebar.tsx'),
    'utf8'
  )
  const sidebarModeSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/lib/workspaceSidebar.ts'),
    'utf8'
  )

  assert.match(sidebarModeSource, /'files'/)
  assert.match(activitySource, /GoFileDirectory/)
  assert.doesNotMatch(activitySource, /GoTerminal/)
  assert.match(activitySource, /const NavChatIcon = createActivityBarReactIcon\(GoComment\)/)
  assert.match(activitySource, /const NavProjectsIcon = createActivityBarReactIcon\(GoProject\)/)
  assert.match(activitySource, /const NavFilesIcon = createActivityBarReactIcon\(GoFileDirectory\)/)
  assert.match(activitySource, /const NavPluginsIcon = createActivityBarReactIcon\(GoPackage\)/)
  assert.match(activitySource, /const NavSkillsIcon = createActivityBarReactIcon\(GoBook\)/)
  assert.match(activitySource, /const NavMcpIcon = createActivityBarReactIcon\(GoWorkflow\)/)
  assert.match(activitySource, /const NavWrappersIcon = createActivityBarReactIcon\(GoContainer\)/)
  assert.match(
    activitySource,
    /const NavRuntimeIcon = createActivityBarPhiIcon\(PhiIcons\.nav\.runtime\)/
  )
  assert.match(activitySource, /const NavSettingsIcon = createActivityBarReactIcon\(GoGear\)/)
  assert.match(activitySource, /mode: 'files', label: navigationCopy\.file, icon: NavFilesIcon/)
  assert.match(activitySource, /navigationItems\.map\(\(\{ mode, label, icon \}\)/)
  assert.match(activitySource, /onSelectWorkspaceSidebarMode\(mode\)/)
  // The renderer now compares the sidebar mode through a `mode` parameter that defaults to the current one.
  assert.match(sidebarSource, /\bmode === 'files'/)
  assert.match(sidebarSource, /data-phi-files-sidebar="true"/)
  assert.match(sidebarSource, /<WorkspaceFilesPane/)
  assert.match(appSource, /workspaceRootPath=\{workspaceFilesRootPath\}/)
  assert.doesNotMatch(sidebarSource, /远程项目文件浏览暂不可用/)
  assert.doesNotMatch(sidebarSource, /Tooltip title="刷新文件树"/)
  assert.doesNotMatch(sidebarSource, /aria-label="刷新文件树"/)
  assert.match(appSource, /onOpenWorkspaceFile=\{onOpenWorkspaceFileFromSidebar\}/)
  assert.doesNotMatch(appSource, /onRefreshWorkspaceFiles=\{onRefreshWorkspaceSidePanel\}/)
})

test('workspace titles and tabs reserve the measured controls in docked and floating layouts', () => {
  const view = readFileSync('src/renderer/src/features/workspace/WorkspaceView.tsx', 'utf8')
  const chrome = readFileSync('src/renderer/src/components/app-shell/AppWindowChrome.tsx', 'utf8')
  assert.match(view, /pr: workspaceTitlebarEndInset/)
  assert.doesNotMatch(view, /reserveTrailingChromeSpace=\{sidePanelCollapsed\}/)
  assert.match(chrome, /controls\.getBoundingClientRect\(\)\.width/)
  assert.match(chrome, /sidePanelOpen && sidePanelOverlay \? sidePanelWidth : 0/)
  assert.match(chrome, /observer\.observe\(controls\)/)
})

test('collapsed-sidebar workspace titlebars keep their leading reserve with any workbench layout', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const chromeLayoutSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/lib/windowChromeLayout.ts'),
    'utf8'
  )

  assert.match(chromeLayoutSource, /export const WINDOW_TITLEBAR_HEIGHT = 44/)
  assert.match(
    appSource,
    /import \{ WINDOW_TITLEBAR_HEIGHT, windowChromeLayout \} from '\.\/lib\/windowChromeLayout'/
  )
  assert.match(
    appSource,
    /const chromeLayout =\s*(?:useMemo\(\s*\(\)\s*=>\s*)?windowChromeLayout\(\{\s*isMac,\s*sidebarOpen: isSidebarOpen,\s*fullscreen: isWindowFullscreen\s*\}\)/
  )
  const viewSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/workspace/WorkspaceView.tsx'),
    'utf8'
  )
  assert.match(
    viewSource,
    /data-phi-workspace-titlebar="true"[\s\S]{0,180}height: WINDOW_TITLEBAR_HEIGHT/
  )
  assert.match(
    viewSource,
    /data-phi-workspace-titlebar="true"[\s\S]{0,700}pl: `\$\{chromeLayout\.mainColumnTitlebarInset\}px`/
  )
  assert.equal(
    (viewSource.match(/leadingChromeInset=\{chromeLayout\.mainColumnTitlebarInset\}/g) ?? [])
      .length,
    2,
    'file and resource titlebars must use the same workbench-independent leading inset'
  )
  assert.doesNotMatch(appSource, /reserveLeadingChromeSpace=\{isMac && !isSidebarOpen\}/)
})

test('workspace file tabs reuse cached surfaces when switching', () => {
  const routingSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/lib/app-shell/useWorkspaceNotebookTabRouting.ts'),
    'utf8'
  )
  const analysisSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/features/analysis/AnalysisView.tsx'),
    'utf8'
  )

  assert.match(routingSource, /const showCachedOrLoadFilePreview = useCallback/)
  assert.match(routingSource, /filePreviewCache\[tab\.path\]/)
  assert.match(routingSource, /activateCachedAnalysisNotebook\(tab\.path\)/)
  assert.doesNotMatch(analysisSource, /<NotebookCanvas[\s\S]{0,240}key=\{notebookFile/)
})

test('analysis session scope label follows the active session cwd, not the open sidebar mode', () => {
  const projects = [
    { name: '单细胞项目', workingDirectory: '/work/scrna' },
    { name: '质谱项目', workingDirectory: '/work/proteomics' }
  ]

  assert.equal(workspaceScopeLabelForCwd('/work/scrna', projects), '单细胞项目')
  assert.equal(workspaceScopeLabelForCwd('/ordinary/workspace', projects), '普通')
})

test('analysis sidebar shows a static session title instead of a selector button', () => {
  const sidebarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppWorkspaceSidebar.tsx'),
    'utf8'
  )

  assert.match(sidebarSource, /data-phi-analysis-session-header="true"/)
  assert.match(sidebarSource, /activeWorkspaceTitle/)
  assert.match(sidebarSource, /data-phi-analysis-session-scope-label=/)
  assert.doesNotMatch(sidebarSource, /data-phi-analysis-session-select-button/)
  assert.doesNotMatch(sidebarSource, /data-phi-analysis-session-select-menu/)
  assert.doesNotMatch(sidebarSource, /analysisSessionSelectorAnchor/)
})

test('workspaceSidebarModeIsExpanded reflects whether the target sidebar mode is open', () => {
  assert.equal(
    workspaceSidebarModeIsExpanded({
      isSidebarOpen: true,
      workspaceSidebarMode: 'conversations',
      mode: 'conversations'
    }),
    true
  )
  assert.equal(
    workspaceSidebarModeIsExpanded({
      isSidebarOpen: true,
      workspaceSidebarMode: 'conversations',
      mode: 'projects'
    }),
    false
  )
  assert.equal(
    workspaceSidebarModeIsExpanded({
      isSidebarOpen: false,
      workspaceSidebarMode: 'projects',
      mode: 'projects'
    }),
    false
  )
  assert.equal(
    workspaceSidebarModeIsExpanded({
      isSidebarOpen: true,
      workspaceSidebarMode: 'projects',
      mode: 'projects'
    }),
    true
  )
})

test('workspace activity bar uses lightweight text tooltips without content hover flyouts', () => {
  const activityBarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppActivityBar.tsx'),
    'utf8'
  )

  assert.match(
    activityBarSource,
    /<Tooltip title=\{label\} placement="right" enterDelay=\{activityBarTooltipDelayMs\}>/
  )
  assert.match(activityBarSource, /aria-pressed=\{active\}/)
  assert.doesNotMatch(activityBarSource, /describeChild/)
  assert.doesNotMatch(activityBarSource, /data-phi-workspace-sidebar-hover-preview/)
  assert.doesNotMatch(activityBarSource, /compactHoverPreview/)
})

test('docked conversation state is decoupled from the conversations list and sidebar refreshes gate on open state', () => {
  const appSource = readFileSync(resolve(process.cwd(), 'src/renderer/src/App.tsx'), 'utf8')
  const sidebarSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/src/AppWorkspaceSidebar.tsx'),
    'utf8'
  )

  assert.match(
    appSource,
    /const isConversationDockedInSidebar =\s*activeView === 'analysis' &&\s*isSidebarOpen &&\s*workspaceSidebarMode === 'conversations' &&\s*isConversationDocked &&\s*Boolean\(activeSessionPath\) &&\s*sessionTabWasOpened &&\s*!closedWorkspaceSessionTabKeys\.has\(currentSessionTab\.key\)/
  )
  assert.match(
    appSource,
    /if \(activeView !== 'analysis'\) \{\s*setIsConversationDocked\(false\)\s*\}/
  )
  assert.match(appSource, /const shouldShowSessionWorkspaceTab = !isConversationDockedInSidebar/)
  assert.match(appSource, /placement=\{isConversationDockedInSidebar \? 'sidebar' : 'tab'\}/)
  assert.match(appSource, /isConversationDocked=\{isConversationDockedInSidebar\}/)
  assert.match(appSource, /onShowConversationList=\{onShowConversationListInSidebar\}/)
  assert.match(
    appSource,
    /if \(\s*!isSidebarOpen \|\|\s*workspaceSidebarMode === 'conversations' \|\|\s*workspaceSidebarMode === 'files'\s*\)/
  )
  assert.doesNotMatch(appSource, /projectSidebarSelectionRequestRef/)
  assert.match(sidebarSource, /data-phi-show-conversation-list="true"/)
  assert.match(sidebarSource, /memo\((?:AppWorkspaceSidebarImpl|function AppWorkspaceSidebar\()/)
})

test('active env setup telemetry shows top-bar indicator without inflating background job badge count', () => {
  publishEnvSetupState({
    stage: 'preparing',
    runtime: 'r',
    envName: 'visualization',
    percent: 30,
    message: 'Preparing R environment...'
  })
  try {
    const markup = renderControls({ showSidePanelRefresh: false })
    assert.match(markup, /data-phi-env-setup-indicator="preparing"/)
    assert.match(markup, /准备 R 环境 30%/)
    assert.match(markup, /data-phi-background-jobs-running-count="0"/)
  } finally {
    publishEnvSetupState({ stage: 'idle' })
  }
})

test('env setup error indicator summarizes raw dyld/Rscript stderr instead of dumping it into tooltip', () => {
  publishEnvSetupState({
    stage: 'error',
    runtime: 'r',
    envName: 'visualization',
    percent: 0,
    message:
      '/Users/demo/.phi/runtimes/r/Rscript --vanilla /tmp/plan.R exited with 1\ndyld[987]: Library not loaded: @rpath/libR.dylib'
  })
  try {
    const markup = renderControls({ showSidePanelRefresh: false })
    assert.match(markup, /data-phi-env-setup-indicator="error"/)
    assert.match(markup, /R 环境失败/)
    assert.match(markup, /R 运行时动态库加载失败，点击在消息中查看详情/)
    assert.doesNotMatch(markup, /dyld\[|Library not loaded|exited with 1/)
  } finally {
    publishEnvSetupState({ stage: 'idle' })
  }
})
