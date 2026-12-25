import {
  createElement,
  lazy,
  memo,
  Suspense,
  type ComponentProps,
  type ComponentType,
  type ReactElement,
  type ReactNode
} from 'react'
import { warmProjectFileTreeRoot } from '../../features/file-preview/lib/fileTreeDirectoryCache'
import { warmSessionSearchDefaultSnapshot } from '../../features/session-search/hooks/useSessionSearchData'
import { getRendererApi } from '../rendererApi'
import { useSessionStore } from '../../stores/sessionStore'
import { requestSurfaceWarmMount } from '../useMountOnFirstOpen'
import type { WorkspaceSidePanelMode } from '../workspaceSidePanelMode'
import type { WorkspaceSidebarMode } from '../workspaceSidebar'
import { preloadWorkspaceSidebarMode } from './lazyWorkspaceSidebars'

/**
 * Memoized dynamic-import loaders, synchronous component cache, closed-dialog
 * fast-bail guards, and intent/idle preloading for the right-side workspace panel
 * shell, its four sub-panel chunks, all modal dialogs, primary views (ChatView,
 * FilePreviewPanel, AnalysisView), and resource detail views.
 *
 * Caching the resolved components synchronously allows callers to render preloaded
 * surfaces directly without crossing a React.lazy / Suspense microtask boundary,
 * eliminating the 2-hop cold-click waterfall on the first open.
 */

type WorkspaceSidePanelModule = typeof import('../../components/WorkspaceSidePanel')
type MessagesPanelModule = typeof import('../../features/messages/MessagesPanel')
type BackgroundJobsPanelModule = typeof import('../../features/jobs/BackgroundJobsPanel')
type TerminalPanelModule = typeof import('../../features/terminal/TerminalPanel')
type BrowserPanelModule = typeof import('../../features/browser/BrowserPanel')
type SessionSearchPanelModule = typeof import('../../features/session-search/SessionSearchPanel')
type SettingsDialogModule = typeof import('../../components/SettingsDialog')
type ChatViewModule = typeof import('../../features/chat/ChatView')
type NewProjectDialogModule = typeof import('../../features/project/NewProjectPanel')
type FilePreviewPanelModule = typeof import('../../features/file-preview/FilePreviewPanel')
type AnalysisViewModule = typeof import('../../features/analysis/AnalysisView')
type SessionPlanRunPanelModule = typeof import('../../features/plan/PlanRunPanel')
type SubagentSessionTabPanelModule =
  typeof import('../../features/chat/components/SubagentSessionTabPanel')
type PhiPluginsViewModule = typeof import('../../features/phi-plugin/PhiPluginsView')
type SkillDetailModule = typeof import('../../features/skill/components/SkillDetail')
type McpDetailModule = typeof import('../../features/mcp/components/McpDetailPanel')
type WrapperDetailModule = typeof import('../../features/wrapper/WrapperView')
type WorkspaceTitlebarModule = typeof import('../../components/app-shell/WorkspaceTitlebar')
type PhiPluginCatalogDialogModule =
  typeof import('../../features/phi-plugin/components/PhiPluginCatalogDialog')
type SkillCatalogDialogModule = typeof import('../../features/skill/components/SkillCatalogDialog')
type SessionExportDialogModule = typeof import('../../features/chat/components/SessionExportDialog')
type ChatShellConfirmationModule =
  typeof import('../../features/chat/components/ChatShellConfirmation')
type AddProviderDialogModule = typeof import('../../components/AddProviderDialog')
type OnboardingDialogModule = typeof import('../../components/OnboardingDialog')
type EnvironmentSummaryDialogModule =
  typeof import('../../features/environment/components/EnvironmentSummaryDialog')

type WorkspaceSidePanelComponent = WorkspaceSidePanelModule['WorkspaceSidePanel']
type MessagesPanelComponent = MessagesPanelModule['MessagesPanel']
type BackgroundJobsPanelComponent = BackgroundJobsPanelModule['BackgroundJobsPanel']
type TerminalPanelComponent = TerminalPanelModule['default']
type BrowserPanelComponent = BrowserPanelModule['default']
type SessionSearchPanelComponent = SessionSearchPanelModule['SessionSearchPanel']
type SettingsDialogComponent = SettingsDialogModule['default']
type ChatViewComponent = ChatViewModule['default']
type NewProjectDialogComponent = NewProjectDialogModule['default']
type FilePreviewPanelComponent = FilePreviewPanelModule['default']
type FilePreviewTitleTabComponent = FilePreviewPanelModule['FilePreviewTitleTab']
type AnalysisViewComponent = AnalysisViewModule['default']
type SessionPlanRunPanelComponent = SessionPlanRunPanelModule['SessionPlanRunPanel']
type SubagentSessionTabPanelComponent = SubagentSessionTabPanelModule['SubagentSessionTabPanel']
type PhiPluginsViewComponent = PhiPluginsViewModule['default']
type SkillDetailComponent = SkillDetailModule['SkillDetail']
type McpDetailComponent = McpDetailModule['McpDetailPanel']
type WrapperDetailComponent = WrapperDetailModule['WrapperDetail']
type WorkspaceFileHeaderComponent = WorkspaceTitlebarModule['WorkspaceFileHeader']
type WorkspaceResourceHeaderComponent = WorkspaceTitlebarModule['WorkspaceResourceHeader']
type PhiPluginCatalogDialogComponent = PhiPluginCatalogDialogModule['PhiPluginCatalogDialog']
type SkillCatalogDialogComponent = SkillCatalogDialogModule['SkillCatalogDialog']
type SessionExportDialogComponent = SessionExportDialogModule['SessionExportDialog']
type ChatShellConfirmationComponent = ChatShellConfirmationModule['ChatShellConfirmation']
type AddProviderDialogComponent = AddProviderDialogModule['default']
type OnboardingDialogComponent = OnboardingDialogModule['default']
type EnvironmentSummaryDialogComponent = EnvironmentSummaryDialogModule['EnvironmentSummaryDialog']

let workspaceSidePanelPromise: Promise<{ default: WorkspaceSidePanelComponent }> | null = null
let messagesPanelPromise: Promise<{ default: MessagesPanelComponent }> | null = null
let backgroundJobsPanelPromise: Promise<{ default: BackgroundJobsPanelComponent }> | null = null
let terminalPanelPromise: Promise<TerminalPanelModule> | null = null
let browserPanelPromise: Promise<BrowserPanelModule> | null = null
let sessionSearchPanelPromise: Promise<{ default: SessionSearchPanelComponent }> | null = null
let settingsDialogPromise: Promise<SettingsDialogModule> | null = null
let chatViewPromise: Promise<ChatViewModule> | null = null
let newProjectDialogPromise: Promise<NewProjectDialogModule> | null = null
let filePreviewModulePromise: Promise<FilePreviewPanelModule> | null = null
let filePreviewTitleTabPromise: Promise<{ default: FilePreviewTitleTabComponent }> | null = null
let analysisViewPromise: Promise<AnalysisViewModule> | null = null
let sessionPlanRunPanelPromise: Promise<{ default: SessionPlanRunPanelComponent }> | null = null
let subagentSessionTabPanelPromise: Promise<{ default: SubagentSessionTabPanelComponent }> | null =
  null
let phiPluginsViewPromise: Promise<PhiPluginsViewModule> | null = null
let skillDetailPromise: Promise<{ default: SkillDetailComponent }> | null = null
let mcpDetailPromise: Promise<{ default: McpDetailComponent }> | null = null
let wrapperDetailPromise: Promise<{ default: WrapperDetailComponent }> | null = null
let workspaceTitlebarModulePromise: Promise<WorkspaceTitlebarModule> | null = null
let workspaceFileHeaderPromise: Promise<{ default: WorkspaceFileHeaderComponent }> | null = null
let workspaceResourceHeaderPromise: Promise<{ default: WorkspaceResourceHeaderComponent }> | null =
  null
let phiPluginCatalogDialogPromise: Promise<{ default: PhiPluginCatalogDialogComponent }> | null =
  null
let skillCatalogDialogPromise: Promise<{ default: SkillCatalogDialogComponent }> | null = null
let sessionExportDialogPromise: Promise<{ default: SessionExportDialogComponent }> | null = null
let chatShellConfirmationPromise: Promise<{ default: ChatShellConfirmationComponent }> | null = null
let addProviderDialogPromise: Promise<AddProviderDialogModule> | null = null
let onboardingDialogPromise: Promise<OnboardingDialogModule> | null = null
let environmentSummaryDialogPromise: Promise<{
  default: EnvironmentSummaryDialogComponent
}> | null = null

let loadedWorkspaceSidePanel: WorkspaceSidePanelComponent | null = null
let loadedMessagesPanel: MessagesPanelComponent | null = null
let loadedBackgroundJobsPanel: BackgroundJobsPanelComponent | null = null
let loadedTerminalPanel: TerminalPanelComponent | null = null
let loadedBrowserPanel: BrowserPanelComponent | null = null
let loadedSessionSearchPanel: SessionSearchPanelComponent | null = null
let loadedSettingsDialog: SettingsDialogComponent | null = null
let loadedChatView: ChatViewComponent | null = null
let loadedNewProjectDialog: NewProjectDialogComponent | null = null
let loadedFilePreviewPanel: FilePreviewPanelComponent | null = null
let loadedFilePreviewTitleTab: FilePreviewTitleTabComponent | null = null
let loadedAnalysisView: AnalysisViewComponent | null = null
let loadedSessionPlanRunPanel: SessionPlanRunPanelComponent | null = null
let loadedSubagentSessionTabPanel: SubagentSessionTabPanelComponent | null = null
let loadedPhiPluginsView: PhiPluginsViewComponent | null = null
let loadedSkillDetail: SkillDetailComponent | null = null
let loadedMcpDetail: McpDetailComponent | null = null
let loadedWrapperDetail: WrapperDetailComponent | null = null
let loadedWorkspaceFileHeader: WorkspaceFileHeaderComponent | null = null
let loadedWorkspaceResourceHeader: WorkspaceResourceHeaderComponent | null = null
let loadedPhiPluginCatalogDialog: PhiPluginCatalogDialogComponent | null = null
let loadedSkillCatalogDialog: SkillCatalogDialogComponent | null = null
let loadedSessionExportDialog: SessionExportDialogComponent | null = null
let loadedChatShellConfirmation: ChatShellConfirmationComponent | null = null
let loadedAddProviderDialog: AddProviderDialogComponent | null = null
let loadedOnboardingDialog: OnboardingDialogComponent | null = null
let loadedEnvironmentSummaryDialog: EnvironmentSummaryDialogComponent | null = null

function loadWorkspaceSidePanel(): Promise<{ default: WorkspaceSidePanelComponent }> {
  if (!workspaceSidePanelPromise) {
    workspaceSidePanelPromise = import('../../components/WorkspaceSidePanel').then((module) => {
      loadedWorkspaceSidePanel = module.WorkspaceSidePanel
      return { default: module.WorkspaceSidePanel }
    })
  }
  return workspaceSidePanelPromise
}

function loadMessagesPanel(): Promise<{ default: MessagesPanelComponent }> {
  if (!messagesPanelPromise) {
    messagesPanelPromise = import('../../features/messages/MessagesPanel').then((module) => {
      loadedMessagesPanel = module.MessagesPanel
      return { default: module.MessagesPanel }
    })
  }
  return messagesPanelPromise
}

function loadBackgroundJobsPanel(): Promise<{ default: BackgroundJobsPanelComponent }> {
  if (!backgroundJobsPanelPromise) {
    backgroundJobsPanelPromise = import('../../features/jobs/BackgroundJobsPanel').then(
      (module) => {
        loadedBackgroundJobsPanel = module.BackgroundJobsPanel
        return { default: module.BackgroundJobsPanel }
      }
    )
  }
  return backgroundJobsPanelPromise
}

function loadTerminalPanel(): Promise<TerminalPanelModule> {
  if (!terminalPanelPromise) {
    terminalPanelPromise = import('../../features/terminal/TerminalPanel').then((module) => {
      loadedTerminalPanel = module.default
      return module
    })
  }
  return terminalPanelPromise
}

function loadBrowserPanel(): Promise<BrowserPanelModule> {
  if (!browserPanelPromise) {
    browserPanelPromise = import('../../features/browser/BrowserPanel').then((module) => {
      loadedBrowserPanel = module.default
      return module
    })
  }
  return browserPanelPromise
}

function loadSessionSearchPanel(): Promise<{ default: SessionSearchPanelComponent }> {
  if (!sessionSearchPanelPromise) {
    sessionSearchPanelPromise = import('../../features/session-search/SessionSearchPanel').then(
      (module) => {
        loadedSessionSearchPanel = module.SessionSearchPanel
        return { default: module.SessionSearchPanel }
      }
    )
  }
  return sessionSearchPanelPromise
}

function loadSettingsDialog(): Promise<SettingsDialogModule> {
  if (!settingsDialogPromise) {
    settingsDialogPromise = import('../../components/SettingsDialog').then((module) => {
      loadedSettingsDialog = module.default
      return module
    })
  }
  return settingsDialogPromise
}

function loadChatView(): Promise<ChatViewModule> {
  if (!chatViewPromise) {
    chatViewPromise = import('../../features/chat/ChatView').then((module) => {
      loadedChatView = module.default
      return module
    })
  }
  return chatViewPromise
}

function loadNewProjectDialog(): Promise<NewProjectDialogModule> {
  if (!newProjectDialogPromise) {
    newProjectDialogPromise = import('../../features/project/NewProjectPanel').then((module) => {
      loadedNewProjectDialog = module.default
      return module
    })
  }
  return newProjectDialogPromise
}

function loadFilePreviewPanel(): Promise<FilePreviewPanelModule> {
  if (!filePreviewModulePromise) {
    filePreviewModulePromise = import('../../features/file-preview/FilePreviewPanel').then(
      (module) => {
        loadedFilePreviewPanel = module.default
        loadedFilePreviewTitleTab = module.FilePreviewTitleTab
        return module
      }
    )
  }
  return filePreviewModulePromise
}

function loadFilePreviewTitleTab(): Promise<{ default: FilePreviewTitleTabComponent }> {
  if (!filePreviewTitleTabPromise) {
    filePreviewTitleTabPromise = loadFilePreviewPanel().then((module) => ({
      default: module.FilePreviewTitleTab
    }))
  }
  return filePreviewTitleTabPromise
}

function loadAnalysisView(): Promise<AnalysisViewModule> {
  if (!analysisViewPromise) {
    analysisViewPromise = import('../../features/analysis/AnalysisView').then((module) => {
      loadedAnalysisView = module.default
      return module
    })
  }
  return analysisViewPromise
}

function loadSessionPlanRunPanel(): Promise<{ default: SessionPlanRunPanelComponent }> {
  if (!sessionPlanRunPanelPromise) {
    sessionPlanRunPanelPromise = import('../../features/plan/PlanRunPanel').then((module) => {
      loadedSessionPlanRunPanel = module.SessionPlanRunPanel
      return { default: module.SessionPlanRunPanel }
    })
  }
  return sessionPlanRunPanelPromise
}

function loadSubagentSessionTabPanel(): Promise<{ default: SubagentSessionTabPanelComponent }> {
  if (!subagentSessionTabPanelPromise) {
    subagentSessionTabPanelPromise =
      import('../../features/chat/components/SubagentSessionTabPanel').then((module) => {
        loadedSubagentSessionTabPanel = module.SubagentSessionTabPanel
        return { default: module.SubagentSessionTabPanel }
      })
  }
  return subagentSessionTabPanelPromise
}

function loadPhiPluginsView(): Promise<PhiPluginsViewModule> {
  if (!phiPluginsViewPromise) {
    phiPluginsViewPromise = import('../../features/phi-plugin/PhiPluginsView').then((module) => {
      loadedPhiPluginsView = module.default
      return module
    })
  }
  return phiPluginsViewPromise
}

function loadSkillDetail(): Promise<{ default: SkillDetailComponent }> {
  if (!skillDetailPromise) {
    skillDetailPromise = import('../../features/skill/components/SkillDetail').then((module) => {
      loadedSkillDetail = module.SkillDetail
      return { default: module.SkillDetail }
    })
  }
  return skillDetailPromise
}

function loadMcpDetail(): Promise<{ default: McpDetailComponent }> {
  if (!mcpDetailPromise) {
    mcpDetailPromise = import('../../features/mcp/components/McpDetailPanel').then((module) => {
      loadedMcpDetail = module.McpDetailPanel
      return { default: module.McpDetailPanel }
    })
  }
  return mcpDetailPromise
}

function loadWorkspaceTitlebar(): Promise<WorkspaceTitlebarModule> {
  if (!workspaceTitlebarModulePromise) {
    workspaceTitlebarModulePromise = import('../../components/app-shell/WorkspaceTitlebar').then(
      (module) => {
        loadedWorkspaceFileHeader = module.WorkspaceFileHeader
        loadedWorkspaceResourceHeader = module.WorkspaceResourceHeader
        return module
      }
    )
  }
  return workspaceTitlebarModulePromise
}

function loadWorkspaceFileHeader(): Promise<{ default: WorkspaceFileHeaderComponent }> {
  if (!workspaceFileHeaderPromise) {
    workspaceFileHeaderPromise = loadWorkspaceTitlebar().then((module) => ({
      default: module.WorkspaceFileHeader
    }))
  }
  return workspaceFileHeaderPromise
}

function loadWorkspaceResourceHeader(): Promise<{ default: WorkspaceResourceHeaderComponent }> {
  if (!workspaceResourceHeaderPromise) {
    workspaceResourceHeaderPromise = loadWorkspaceTitlebar().then((module) => ({
      default: module.WorkspaceResourceHeader
    }))
  }
  return workspaceResourceHeaderPromise
}

function loadWrapperDetail(): Promise<{ default: WrapperDetailComponent }> {
  if (!wrapperDetailPromise) {
    wrapperDetailPromise = import('../../features/wrapper/WrapperView').then((module) => {
      loadedWrapperDetail = module.WrapperDetail
      return { default: module.WrapperDetail }
    })
  }
  return wrapperDetailPromise
}

function loadPhiPluginCatalogDialog(): Promise<{ default: PhiPluginCatalogDialogComponent }> {
  if (!phiPluginCatalogDialogPromise) {
    phiPluginCatalogDialogPromise =
      import('../../features/phi-plugin/components/PhiPluginCatalogDialog').then((module) => {
        loadedPhiPluginCatalogDialog = module.PhiPluginCatalogDialog
        return { default: module.PhiPluginCatalogDialog }
      })
  }
  return phiPluginCatalogDialogPromise
}

function loadSkillCatalogDialog(): Promise<{ default: SkillCatalogDialogComponent }> {
  if (!skillCatalogDialogPromise) {
    skillCatalogDialogPromise = import('../../features/skill/components/SkillCatalogDialog').then(
      (module) => {
        loadedSkillCatalogDialog = module.SkillCatalogDialog
        return { default: module.SkillCatalogDialog }
      }
    )
  }
  return skillCatalogDialogPromise
}

function loadSessionExportDialog(): Promise<{ default: SessionExportDialogComponent }> {
  if (!sessionExportDialogPromise) {
    sessionExportDialogPromise = import('../../features/chat/components/SessionExportDialog').then(
      (module) => {
        loadedSessionExportDialog = module.SessionExportDialog
        return { default: module.SessionExportDialog }
      }
    )
  }
  return sessionExportDialogPromise
}

function loadChatShellConfirmation(): Promise<{ default: ChatShellConfirmationComponent }> {
  if (!chatShellConfirmationPromise) {
    chatShellConfirmationPromise =
      import('../../features/chat/components/ChatShellConfirmation').then((module) => {
        loadedChatShellConfirmation = module.ChatShellConfirmation
        return { default: module.ChatShellConfirmation }
      })
  }
  return chatShellConfirmationPromise
}

function loadAddProviderDialog(): Promise<AddProviderDialogModule> {
  if (!addProviderDialogPromise) {
    addProviderDialogPromise = import('../../components/AddProviderDialog').then((module) => {
      loadedAddProviderDialog = module.default
      return module
    })
  }
  return addProviderDialogPromise
}

function loadOnboardingDialog(): Promise<OnboardingDialogModule> {
  if (!onboardingDialogPromise) {
    onboardingDialogPromise = import('../../components/OnboardingDialog').then((module) => {
      loadedOnboardingDialog = module.default
      return module
    })
  }
  return onboardingDialogPromise
}

function loadEnvironmentSummaryDialog(): Promise<{ default: EnvironmentSummaryDialogComponent }> {
  if (!environmentSummaryDialogPromise) {
    environmentSummaryDialogPromise =
      import('../../features/environment/components/EnvironmentSummaryDialog').then((module) => {
        loadedEnvironmentSummaryDialog = module.EnvironmentSummaryDialog
        return { default: module.EnvironmentSummaryDialog }
      })
  }
  return environmentSummaryDialogPromise
}

function shallowEqualRecord(prev: Record<string, unknown>, next: Record<string, unknown>): boolean {
  const prevKeys = Object.keys(prev)
  const nextKeys = Object.keys(next)
  if (prevKeys.length !== nextKeys.length) return false
  for (let i = 0; i < prevKeys.length; i += 1) {
    const key = prevKeys[i]
    if (!Object.prototype.hasOwnProperty.call(next, key) || !Object.is(prev[key], next[key])) {
      return false
    }
  }
  return true
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createPreloadedPanel<C extends ComponentType<any>>(
  getLoaded: () => C | null,
  loader: () => Promise<{ default: C }>,
  options?: {
    fallback?: ReactNode
    wrapSuspense?: boolean
    arePropsEqual?: (
      prevProps: Readonly<ComponentProps<C>>,
      nextProps: Readonly<ComponentProps<C>>
    ) => boolean
  }
): C {
  const LazyComponent = lazy(loader)
  const wrapSuspense = options?.wrapSuspense ?? true
  const fallback = options?.fallback ?? null
  return memo<ComponentProps<C>>(function PreloadedPanel(props: ComponentProps<C>): ReactElement {
    const Loaded = getLoaded()
    if (Loaded) {
      return createElement(Loaded, props)
    }
    const lazyElement = createElement(LazyComponent, props)
    return wrapSuspense ? createElement(Suspense, { fallback }, lazyElement) : lazyElement
  }, options?.arePropsEqual) as unknown as C
}

/**
 * Retained modal dialogs stay mounted after their first open (`useMountOnFirstOpen`)
 * so subsequent opens pay 0ms mount cost. While `prev.open === false && next.open === false`,
 * background App shell updates (streaming run state, session lists, theme/immersive flags)
 * do not need to reconcile the hidden dialog subtree; when `next.open` flips to `true`,
 * the dialog renders immediately with all fresh props.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createPreloadedDialog<C extends ComponentType<any>>(
  getLoaded: () => C | null,
  loader: () => Promise<{ default: C }>,
  fallback: ReactNode = null
): C {
  return createPreloadedPanel(getLoaded, loader, {
    fallback,
    arePropsEqual: (prev, next) => {
      const prevRecord = prev as Record<string, unknown>
      const nextRecord = next as Record<string, unknown>
      if (prevRecord.open === false && nextRecord.open === false) {
        return true
      }
      return shallowEqualRecord(prevRecord, nextRecord)
    }
  })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createPreloadedRetainedSlot<C extends ComponentType<any>>(
  getLoaded: () => C | null,
  loader: () => Promise<{ default: C }>
): C {
  return createPreloadedPanel(getLoaded, loader, {
    arePropsEqual: (prev, next) => {
      const prevRecord = prev as Record<string, unknown>
      const nextRecord = next as Record<string, unknown>
      if (
        prevRecord.visible === false &&
        nextRecord.visible === false &&
        !nextRecord.requestedConnectorJobId &&
        !nextRecord.requestedJobKey
      ) {
        return true
      }
      return shallowEqualRecord(prevRecord, nextRecord)
    }
  })
}

export const PreloadedWorkspaceSidePanel = createPreloadedPanel(
  () => loadedWorkspaceSidePanel,
  loadWorkspaceSidePanel
)
export const PreloadedMessagesPanel = createPreloadedRetainedSlot(
  () => loadedMessagesPanel,
  loadMessagesPanel
)
export const PreloadedBackgroundJobsPanel = createPreloadedRetainedSlot(
  () => loadedBackgroundJobsPanel,
  loadBackgroundJobsPanel
)
export const PreloadedTerminalPanel = createPreloadedPanel(
  () => loadedTerminalPanel,
  loadTerminalPanel
)
export const PreloadedBrowserPanel = createPreloadedPanel(
  () => loadedBrowserPanel,
  loadBrowserPanel
)
export const PreloadedSessionSearchPanel = createPreloadedDialog(
  () => loadedSessionSearchPanel,
  loadSessionSearchPanel
)
export const PreloadedSettingsDialog = createPreloadedDialog(
  () => loadedSettingsDialog,
  loadSettingsDialog
)
export const PreloadedChatView = createPreloadedPanel(() => loadedChatView, loadChatView, {
  wrapSuspense: false
})
export const PreloadedNewProjectDialog = createPreloadedDialog(
  () => loadedNewProjectDialog,
  loadNewProjectDialog
)
export const PreloadedFilePreviewPanel = createPreloadedPanel(
  () => loadedFilePreviewPanel,
  loadFilePreviewPanel
)
export const PreloadedFilePreviewTitleTab = createPreloadedPanel(
  () => loadedFilePreviewTitleTab,
  loadFilePreviewTitleTab
)
export const PreloadedAnalysisView = createPreloadedPanel(
  () => loadedAnalysisView,
  loadAnalysisView,
  { wrapSuspense: false }
)
export const PreloadedSessionPlanRunPanel = createPreloadedPanel(
  () => loadedSessionPlanRunPanel,
  loadSessionPlanRunPanel
)
export const PreloadedSubagentSessionTabPanel = createPreloadedPanel(
  () => loadedSubagentSessionTabPanel,
  loadSubagentSessionTabPanel,
  { wrapSuspense: false }
)
export const PreloadedPhiPluginsView = createPreloadedPanel(
  () => loadedPhiPluginsView,
  loadPhiPluginsView
)
export const PreloadedSkillDetail = createPreloadedPanel(() => loadedSkillDetail, loadSkillDetail)
export const PreloadedMcpDetail = createPreloadedPanel(() => loadedMcpDetail, loadMcpDetail)
export const PreloadedWrapperDetail = createPreloadedPanel(
  () => loadedWrapperDetail,
  loadWrapperDetail
)
export const PreloadedWorkspaceFileHeader = createPreloadedPanel(
  () => loadedWorkspaceFileHeader,
  loadWorkspaceFileHeader
)
export const PreloadedWorkspaceResourceHeader = createPreloadedPanel(
  () => loadedWorkspaceResourceHeader,
  loadWorkspaceResourceHeader
)
export const PreloadedPhiPluginCatalogDialog = createPreloadedDialog(
  () => loadedPhiPluginCatalogDialog,
  loadPhiPluginCatalogDialog
)
export const PreloadedSkillCatalogDialog = createPreloadedDialog(
  () => loadedSkillCatalogDialog,
  loadSkillCatalogDialog
)
export const PreloadedSessionExportDialog = createPreloadedPanel(
  () => loadedSessionExportDialog,
  loadSessionExportDialog,
  {
    arePropsEqual: (prev, next) => {
      const prevRecord = prev as Record<string, unknown>
      const nextRecord = next as Record<string, unknown>
      if (prevRecord.session === null && nextRecord.session === null) {
        return true
      }
      return shallowEqualRecord(prevRecord, nextRecord)
    }
  }
)
export const PreloadedChatShellConfirmation = createPreloadedPanel(
  () => loadedChatShellConfirmation,
  loadChatShellConfirmation
)
export const PreloadedAddProviderDialog = createPreloadedDialog(
  () => loadedAddProviderDialog,
  loadAddProviderDialog
)
export const PreloadedOnboardingDialog = createPreloadedDialog(
  () => loadedOnboardingDialog,
  loadOnboardingDialog
)
export const PreloadedEnvironmentSummaryDialog = createPreloadedDialog(
  () => loadedEnvironmentSummaryDialog,
  loadEnvironmentSummaryDialog
)

export function preloadSessionSearchPanel(): void {
  void loadSessionSearchPanel()
    .then(() => requestSurfaceWarmMount('session-search'))
    .catch(() => {})
  warmSessionSearchDefaultSnapshot()
}

export function preloadSettingsDialog(): void {
  void loadSettingsDialog()
    .then(() => requestSurfaceWarmMount('settings'))
    .catch(() => {})
}

export function preloadNewProjectDialog(): void {
  void loadNewProjectDialog()
    .then(() => requestSurfaceWarmMount('new-project'))
    .catch(() => {})
}

export function preloadPhiPluginCatalogDialog(): void {
  void loadPhiPluginCatalogDialog()
    .then(() => requestSurfaceWarmMount('phi-plugin-catalog'))
    .catch(() => {})
}

export function preloadSkillCatalogDialog(): void {
  void loadSkillCatalogDialog()
    .then(() => requestSurfaceWarmMount('skill-catalog'))
    .catch(() => {})
}

export function preloadAddProviderDialog(): void {
  void loadAddProviderDialog()
    .then(() => requestSurfaceWarmMount('add-provider'))
    .catch(() => {})
}

export function warmIdleSidePanelSlots(): Promise<void> {
  return Promise.all([
    loadWorkspaceSidePanel(),
    loadMessagesPanel(),
    loadBackgroundJobsPanel()
  ]).then(() => undefined)
}

function warmLocalWorkspaceRoot(): void {
  const state = useSessionStore.getState()
  if (!state.activeCwd || state.activeProjectLocation?.kind === 'ssh') return
  const rendererApi = getRendererApi()
  if (typeof rendererApi?.listDirectory !== 'function') return
  warmProjectFileTreeRoot(state.activeCwd, rendererApi.listDirectory)
}

const SIDEBAR_DETAIL_LOADERS: Partial<Record<WorkspaceSidebarMode, () => Promise<unknown>>> = {
  files: loadFilePreviewPanel,
  runtime: loadAnalysisView,
  plugins: loadPhiPluginsView,
  skills: loadSkillDetail,
  mcp: loadMcpDetail,
  wrappers: loadWrapperDetail
}

/**
 * Intent preload for left-sidebar activity bar items: warms both the sidebar
 * chunk and its paired main-column detail/preview chunk concurrently.
 */
export function preloadWorkspaceSidebarWithDetail(mode: WorkspaceSidebarMode): void {
  preloadWorkspaceSidebarMode(mode)
  const detailLoader = SIDEBAR_DETAIL_LOADERS[mode]
  if (detailLoader) void detailLoader().catch(() => {})
  if (mode === 'files') warmLocalWorkspaceRoot()
  if (mode === 'plugins') void loadPhiPluginCatalogDialog().catch(() => {})
  if (mode === 'skills') void loadSkillCatalogDialog().catch(() => {})
}

const MODE_LOADERS: Record<WorkspaceSidePanelMode, () => Promise<unknown>> = {
  messages: loadMessagesPanel,
  jobs: loadBackgroundJobsPanel,
  terminal: loadTerminalPanel,
  browser: loadBrowserPanel
}

let genieFontsWarmed = false

/**
 * Pre-warms Skia/CoreText 2D canvas font glyph caches used by the Genie snapshot
 * renderer so the very first panel open does not pay font-lookup latency on frame 1.
 */
function warmGenieCanvasFonts(): void {
  if (genieFontsWarmed || typeof document === 'undefined') return
  genieFontsWarmed = true
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      ctx.fillText('Aa消息', 0, 0)
      ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      ctx.fillText('Aa01', 0, 0)
    }
    canvas.width = 0
    canvas.height = 0
  } catch {
    // Best-effort warmup; ignore in headless/non-canvas environments.
  }
}

/**
 * Parallel intent preload on pointerenter/focus/pointerdown: warms both the shell
 * and the target sub-panel chunk concurrently, then pre-mounts the hidden shell
 * during the hover/press window before click-up fires.
 */
export function preloadSidePanelMode(mode: WorkspaceSidePanelMode): void {
  void Promise.all([loadWorkspaceSidePanel(), MODE_LOADERS[mode]()])
    .then(() => requestSurfaceWarmMount('side-panel'))
    .catch(() => {})
}

/**
 * Staggers idle preloading across three tight phases so primary panels and
 * dialogs warm within ~0.7–1.8s without blocking startup paint.
 */
export function scheduleIdleSidePanelPreload(): () => void {
  if (typeof window === 'undefined') return () => {}
  let cancelled = false
  const cancels: Array<() => void> = []
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    cancelIdleCallback?: (id: number) => void
  }

  const schedulePhase = (cb: () => void, idleTimeoutMs: number, fallbackMs: number): void => {
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(
        () => {
          if (!cancelled) cb()
        },
        { timeout: idleTimeoutMs }
      )
      cancels.push(() => win.cancelIdleCallback?.(id))
      return
    }
    const timer = window.setTimeout(() => {
      if (!cancelled) cb()
    }, fallbackMs)
    cancels.push(() => window.clearTimeout(timer))
  }

  schedulePhase(
    () => {
      warmGenieCanvasFonts()
      void loadChatView().catch(() => {})
      void loadSessionPlanRunPanel().catch(() => {})
      void loadWorkspaceSidePanel().catch(() => {})
      void loadMessagesPanel().catch(() => {})
      void loadBackgroundJobsPanel().catch(() => {})
      void loadSessionSearchPanel().catch(() => {})
      warmSessionSearchDefaultSnapshot()
      void loadFilePreviewPanel().catch(() => {})
      void loadWorkspaceTitlebar().catch(() => {})
      schedulePhase(
        () => {
          void loadSettingsDialog().catch(() => {})
          void loadTerminalPanel().catch(() => {})
          void loadBrowserPanel().catch(() => {})
          void loadNewProjectDialog().catch(() => {})
          void loadAddProviderDialog().catch(() => {})
          void loadAnalysisView().catch(() => {})
          preloadWorkspaceSidebarMode('files')
          warmLocalWorkspaceRoot()
          preloadWorkspaceSidebarMode('runtime')
          schedulePhase(
            () => {
              void loadSubagentSessionTabPanel().catch(() => {})
              void loadPhiPluginCatalogDialog().catch(() => {})
              void loadSkillCatalogDialog().catch(() => {})
              void loadSessionExportDialog().catch(() => {})
              void loadChatShellConfirmation().catch(() => {})
              void loadOnboardingDialog().catch(() => {})
              void loadEnvironmentSummaryDialog().catch(() => {})
              preloadWorkspaceSidebarWithDetail('plugins')
              preloadWorkspaceSidebarWithDetail('skills')
              preloadWorkspaceSidebarWithDetail('mcp')
              preloadWorkspaceSidebarWithDetail('wrappers')
            },
            2800,
            1600
          )
        },
        1400,
        750
      )
    },
    550,
    180
  )

  return () => {
    cancelled = true
    for (const cancel of cancels) cancel()
  }
}
