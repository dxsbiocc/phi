import { alpha, type Theme } from '@mui/material/styles'
import { normalizeWorkspacePathForComparison } from '../../../lib/workspacePaths'

export type FileTreeRowVisualState = 'context-target' | 'active' | 'active-muted' | 'idle'

export type FileTreeRowPresentation = {
  visualState: FileTreeRowVisualState
  isSelected: boolean
  selectedAttr: 'true' | undefined
  contextTargetAttr: 'true' | undefined
  currentAttr: 'location' | undefined
  textColor: 'primary.main' | 'text.primary'
  fontWeight: number | undefined
}

function normalizeComparableTreePath(path: string): string {
  if (path.startsWith('ssh://')) {
    const hostEnd = path.indexOf('/', 'ssh://'.length)
    if (hostEnd < 0) return path
    const prefix = path.slice(0, hostEnd)
    const rest = path.slice(hostEnd).replace(/\/+$/, '')
    return `${prefix}${rest || '/'}`
  }
  return normalizeWorkspacePathForComparison(path)
}

export function sameFileTreePath(
  left: string | null | undefined,
  right: string | null | undefined
): boolean {
  if (!left || !right) return false
  if (left === right) return true
  return normalizeComparableTreePath(left) === normalizeComparableTreePath(right)
}

export function resolveFileTreeRowVisualState({
  rowPath,
  rootPath,
  activePath,
  contextTargetPath
}: {
  rowPath: string
  rootPath: string
  activePath?: string | null
  contextTargetPath?: string | null
}): {
  visualState: FileTreeRowVisualState
  isActiveLocation: boolean
  isSelected: boolean
  isContextTarget: boolean
} {
  const isActiveLocation = sameFileTreePath(rowPath, activePath)
  const isContextTarget = sameFileTreePath(rowPath, contextTargetPath)
  if (isContextTarget) {
    return {
      visualState: 'context-target',
      isActiveLocation,
      isSelected: true,
      isContextTarget: true
    }
  }
  if (contextTargetPath) {
    const muteOpenFile = isActiveLocation && !sameFileTreePath(rowPath, rootPath)
    return {
      visualState: muteOpenFile ? 'active-muted' : 'idle',
      isActiveLocation,
      isSelected: false,
      isContextTarget: false
    }
  }
  if (isActiveLocation) {
    return {
      visualState: 'active',
      isActiveLocation: true,
      isSelected: true,
      isContextTarget: false
    }
  }
  return {
    visualState: 'idle',
    isActiveLocation: false,
    isSelected: false,
    isContextTarget: false
  }
}

export function fileTreeRowSelected(visualState: FileTreeRowVisualState): boolean {
  return visualState === 'context-target' || visualState === 'active'
}

export function fileTreeRowBgColor(theme: Theme, visualState: FileTreeRowVisualState): string {
  const dark = theme.palette.mode === 'dark'
  if (visualState === 'context-target') {
    return alpha(theme.palette.primary.main, dark ? 0.2 : 0.12)
  }
  if (visualState === 'active') {
    return alpha(theme.palette.primary.main, dark ? 0.16 : 0.1)
  }
  if (visualState === 'active-muted') {
    return alpha(theme.palette.text.primary, dark ? 0.07 : 0.045)
  }
  return 'transparent'
}

export function fileTreeRowHoverBgColor(theme: Theme, visualState: FileTreeRowVisualState): string {
  const dark = theme.palette.mode === 'dark'
  if (visualState === 'context-target') {
    return alpha(theme.palette.primary.main, dark ? 0.24 : 0.15)
  }
  if (visualState === 'active') {
    return alpha(theme.palette.primary.main, dark ? 0.2 : 0.13)
  }
  if (visualState === 'active-muted') {
    return alpha(theme.palette.text.primary, dark ? 0.1 : 0.065)
  }
  return alpha(theme.palette.text.primary, 0.055)
}

export function fileTreeRowBoxShadow(theme: Theme, visualState: FileTreeRowVisualState): string {
  if (visualState !== 'context-target') return 'none'
  const opacity = theme.palette.mode === 'dark' ? 0.42 : 0.3
  return `inset 0 0 0 1px ${alpha(theme.palette.primary.main, opacity)}`
}

export function fileTreeRowTextColor(
  visualState: FileTreeRowVisualState
): 'primary.main' | 'text.primary' {
  return fileTreeRowSelected(visualState) ? 'primary.main' : 'text.primary'
}

export function fileTreeRowFontWeight(
  visualState: FileTreeRowVisualState,
  isRoot = false
): number | undefined {
  if (isRoot) return fileTreeRowSelected(visualState) ? 700 : 500
  if (visualState === 'context-target') return 600
  if (visualState === 'active') return 500
  return undefined
}

export function fileTreeRowPresentation(
  isActive: boolean,
  visualState?: FileTreeRowVisualState,
  isRoot = false
): FileTreeRowPresentation {
  const resolved: FileTreeRowVisualState = visualState ?? (isActive ? 'active' : 'idle')
  const isSelected = fileTreeRowSelected(resolved)
  return {
    visualState: resolved,
    isSelected,
    selectedAttr: isSelected ? 'true' : undefined,
    contextTargetAttr: resolved === 'context-target' ? 'true' : undefined,
    currentAttr: isActive ? 'location' : undefined,
    textColor: fileTreeRowTextColor(resolved),
    fontWeight: fileTreeRowFontWeight(resolved, isRoot)
  }
}
