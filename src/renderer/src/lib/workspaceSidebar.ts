export type WorkspaceSidebarMode =
  'conversations' | 'projects' | 'files' | 'runtime' | 'plugins' | 'skills' | 'mcp' | 'wrappers'

export function workspaceSidebarModeIsExpanded({
  isSidebarOpen,
  workspaceSidebarMode,
  mode
}: {
  isSidebarOpen: boolean
  workspaceSidebarMode: WorkspaceSidebarMode
  mode: WorkspaceSidebarMode
}): boolean {
  return isSidebarOpen && workspaceSidebarMode === mode
}
