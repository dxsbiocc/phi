import { createElement, lazy, memo, Suspense, type ComponentType, type ReactElement } from 'react'
import type { WorkspaceSidebarMode } from '../workspaceSidebar'

type WorkspaceFilesPaneModule = typeof import('../../components/WorkspaceFilesPane')
type RuntimeSidebarModule = typeof import('../../features/runtime/RuntimeView')
type PhiPluginSidebarModule = typeof import('../../features/phi-plugin/components/PhiPluginSidebar')
type SkillSidebarModule = typeof import('../../features/skill/components/SkillSidebar')
type McpSidebarModule = typeof import('../../features/mcp/McpView')
type WrapperSidebarModule = typeof import('../../features/wrapper/components/WrapperSidebar')

type WorkspaceFilesPaneComponent = WorkspaceFilesPaneModule['WorkspaceFilesPane']
type RuntimeSidebarComponent = RuntimeSidebarModule['RuntimeSidebar']
type PhiPluginSidebarComponent = PhiPluginSidebarModule['PhiPluginSidebar']
type SkillSidebarComponent = SkillSidebarModule['SkillSidebar']
type McpSidebarComponent = McpSidebarModule['McpSidebar']
type WrapperSidebarComponent = WrapperSidebarModule['WrapperSidebar']

let workspaceFilesPanePromise: Promise<{ default: WorkspaceFilesPaneComponent }> | null = null
let runtimeSidebarPromise: Promise<{ default: RuntimeSidebarComponent }> | null = null
let phiPluginSidebarPromise: Promise<{ default: PhiPluginSidebarComponent }> | null = null
let skillSidebarPromise: Promise<{ default: SkillSidebarComponent }> | null = null
let mcpSidebarPromise: Promise<{ default: McpSidebarComponent }> | null = null
let wrapperSidebarPromise: Promise<{ default: WrapperSidebarComponent }> | null = null

let loadedWorkspaceFilesPane: WorkspaceFilesPaneComponent | null = null
let loadedRuntimeSidebar: RuntimeSidebarComponent | null = null
let loadedPhiPluginSidebar: PhiPluginSidebarComponent | null = null
let loadedSkillSidebar: SkillSidebarComponent | null = null
let loadedMcpSidebar: McpSidebarComponent | null = null
let loadedWrapperSidebar: WrapperSidebarComponent | null = null

function loadWorkspaceFilesPane(): Promise<{ default: WorkspaceFilesPaneComponent }> {
  if (!workspaceFilesPanePromise) {
    workspaceFilesPanePromise = import('../../components/WorkspaceFilesPane').then((module) => {
      loadedWorkspaceFilesPane = module.WorkspaceFilesPane
      return { default: module.WorkspaceFilesPane }
    })
  }
  return workspaceFilesPanePromise
}

function loadRuntimeSidebar(): Promise<{ default: RuntimeSidebarComponent }> {
  if (!runtimeSidebarPromise) {
    runtimeSidebarPromise = import('../../features/runtime/RuntimeView').then((module) => {
      loadedRuntimeSidebar = module.RuntimeSidebar
      return { default: module.RuntimeSidebar }
    })
  }
  return runtimeSidebarPromise
}

function loadPhiPluginSidebar(): Promise<{ default: PhiPluginSidebarComponent }> {
  if (!phiPluginSidebarPromise) {
    phiPluginSidebarPromise = import('../../features/phi-plugin/components/PhiPluginSidebar').then(
      (module) => {
        loadedPhiPluginSidebar = module.PhiPluginSidebar
        return { default: module.PhiPluginSidebar }
      }
    )
  }
  return phiPluginSidebarPromise
}

function loadSkillSidebar(): Promise<{ default: SkillSidebarComponent }> {
  if (!skillSidebarPromise) {
    skillSidebarPromise = import('../../features/skill/components/SkillSidebar').then((module) => {
      loadedSkillSidebar = module.SkillSidebar
      return { default: module.SkillSidebar }
    })
  }
  return skillSidebarPromise
}

function loadMcpSidebar(): Promise<{ default: McpSidebarComponent }> {
  if (!mcpSidebarPromise) {
    mcpSidebarPromise = import('../../features/mcp/McpView').then((module) => {
      loadedMcpSidebar = module.McpSidebar
      return { default: module.McpSidebar }
    })
  }
  return mcpSidebarPromise
}

function loadWrapperSidebar(): Promise<{ default: WrapperSidebarComponent }> {
  if (!wrapperSidebarPromise) {
    wrapperSidebarPromise = import('../../features/wrapper/components/WrapperSidebar').then(
      (module) => {
        loadedWrapperSidebar = module.WrapperSidebar
        return { default: module.WrapperSidebar }
      }
    )
  }
  return wrapperSidebarPromise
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

function createPreloadedSidebar<P extends object>(
  getLoaded: () => ComponentType<P> | null,
  loader: () => Promise<{ default: ComponentType<P> }>
): ComponentType<P> {
  const LazyComponent = lazy(loader)
  return memo(
    function PreloadedSidebar(props: P): ReactElement {
      const Loaded = getLoaded()
      if (Loaded) {
        return createElement(Loaded, props)
      }
      return createElement(Suspense, { fallback: null }, createElement(LazyComponent, props))
    },
    (prev, next) => {
      const prevRecord = prev as unknown as Record<string, unknown>
      const nextRecord = next as unknown as Record<string, unknown>
      if (prevRecord.visible === false && nextRecord.visible === false) {
        return true
      }
      return shallowEqualRecord(prevRecord, nextRecord)
    }
  ) as unknown as ComponentType<P>
}

export const WorkspaceFilesPane = createPreloadedSidebar(
  () => loadedWorkspaceFilesPane,
  loadWorkspaceFilesPane
)
export const RuntimeSidebar = createPreloadedSidebar(() => loadedRuntimeSidebar, loadRuntimeSidebar)
export const PhiPluginSidebar = createPreloadedSidebar(
  () => loadedPhiPluginSidebar,
  loadPhiPluginSidebar
)
export const SkillSidebar = createPreloadedSidebar(() => loadedSkillSidebar, loadSkillSidebar)
export const McpSidebar = createPreloadedSidebar(() => loadedMcpSidebar, loadMcpSidebar)
export const WrapperSidebar = createPreloadedSidebar(() => loadedWrapperSidebar, loadWrapperSidebar)

const SIDEBAR_MODE_LOADERS: Partial<Record<WorkspaceSidebarMode, () => Promise<unknown>>> = {
  files: loadWorkspaceFilesPane,
  runtime: loadRuntimeSidebar,
  plugins: loadPhiPluginSidebar,
  skills: loadSkillSidebar,
  mcp: loadMcpSidebar,
  wrappers: loadWrapperSidebar
}

/**
 * Intent preload for left-sidebar activity bar items on pointerenter/focus.
 * Warms the target chunk during the ~80–200ms hover-to-click gap so first open
 * renders synchronously on frame 0 without crossing a Suspense boundary.
 */
export function preloadWorkspaceSidebarMode(mode: WorkspaceSidebarMode): void {
  const loader = SIDEBAR_MODE_LOADERS[mode]
  if (loader) void loader().catch(() => {})
}
