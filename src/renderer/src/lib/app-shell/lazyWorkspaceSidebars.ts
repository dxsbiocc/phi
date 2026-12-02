import { lazy } from 'react'

export const WorkspaceFilesPane = lazy(() =>
  import('../../components/WorkspaceSidePanel').then((module) => ({
    default: module.WorkspaceFilesPane
  }))
)

export const RuntimeSidebar = lazy(() =>
  import('../../features/runtime/RuntimeView').then((module) => ({
    default: module.RuntimeSidebar
  }))
)

export const PhiPluginSidebar = lazy(() =>
  import('../../features/phi-plugin/components/PhiPluginSidebar').then((module) => ({
    default: module.PhiPluginSidebar
  }))
)

export const SkillSidebar = lazy(() =>
  import('../../features/skill/components/SkillSidebar').then((module) => ({
    default: module.SkillSidebar
  }))
)

export const McpSidebar = lazy(() =>
  import('../../features/mcp/McpView').then((module) => ({
    default: module.McpSidebar
  }))
)

export const WrapperSidebar = lazy(() =>
  import('../../features/wrapper/components/WrapperSidebar').then((module) => ({
    default: module.WrapperSidebar
  }))
)
