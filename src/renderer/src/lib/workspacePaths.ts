import type { FilePreviewPanelState } from '../features/file-preview/FilePreviewPanel'

export function isWindowsAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(path) || /^\\\\[^\\]+\\[^\\]+/u.test(path)
}

export function isAbsoluteWorkspacePath(path: string): boolean {
  return path.startsWith('/') || isWindowsAbsolutePath(path) || /^ssh:\/\//i.test(path)
}

export function fileNameFromPath(path: string): string {
  let end = path.length
  while (end > 0) {
    const ch = path.charCodeAt(end - 1)
    if (ch !== 47 && ch !== 92) break
    end -= 1
  }
  if (end === 0) return path
  let start = end
  while (start > 0) {
    const ch = path.charCodeAt(start - 1)
    if (ch === 47 || ch === 92) break
    start -= 1
  }
  return start === 0 && end === path.length ? path : path.slice(start, end)
}

export function parentDirectoryFromPath(path: string): string {
  if (path.startsWith('ssh://')) {
    const slash = path.lastIndexOf('/')
    if (slash === path.indexOf('/', 'ssh://'.length)) {
      return path.slice(0, slash + 1)
    }
    return slash <= 0 ? '/' : path.slice(0, slash)
  }
  const trimmed = path.replace(/[/\\]+$/, '')
  if (/^[A-Za-z]:$/u.test(trimmed)) return `${trimmed}\\`
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (slash < 0) return ''
  if (slash === 0) return trimmed[0] ?? '/'
  const prefix = trimmed.slice(0, slash)
  if (/^[A-Za-z]:$/u.test(prefix)) return `${prefix}${trimmed[slash]}`
  return prefix
}

export function normalizeWorkspacePathForComparison(path: string): string {
  if (!path) return path
  if (isWindowsAbsolutePath(path)) {
    const isUnc = path.startsWith('\\\\')
    const normalized = path.replace(/\\/g, '/')
    if (isUnc) {
      const segments = normalized
        .slice(2)
        .split('/')
        .reduce<string[]>((resolved, segment) => {
          if (segment === '..') {
            if (resolved.length > 2) resolved.pop()
          } else if (segment && segment !== '.') {
            resolved.push(segment)
          }
          return resolved
        }, [])
      return `//${segments.join('/')}`
    }
    const drive = normalized.slice(0, 2).toLowerCase()
    const segments = normalized
      .slice(2)
      .split('/')
      .reduce<string[]>((resolved, segment) => {
        if (segment === '..') resolved.pop()
        else if (segment && segment !== '.') resolved.push(segment)
        return resolved
      }, [])
    return `${drive}/${segments.join('/')}`
  }
  if (!path.startsWith('/')) return path.replace(/\\/g, '/')
  const segments = path.split('/').reduce<string[]>((resolved, segment) => {
    if (segment === '..') resolved.pop()
    else if (segment && segment !== '.') resolved.push(segment)
    return resolved
  }, [])
  return `/${segments.join('/')}`
}

export function absoluteWorkspacePath(cwd: string, path: string): string {
  if (!path || isAbsoluteWorkspacePath(path)) return path
  if (!cwd) return path
  if (isWindowsAbsolutePath(cwd) || (cwd.includes('\\') && !cwd.includes('/'))) {
    const base = cwd.replace(/[/\\]+$/, '')
    const rel = path.replace(/^[/\\]+/, '').replace(/\//g, '\\')
    return `${base}\\${rel}`
  }
  return `${cwd.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}

export function filePreviewStatePath(state: FilePreviewPanelState): string {
  if (state.status === 'ready') return state.file.path
  if (state.status === 'directory') return state.directory.path
  return state.path
}

export function shouldClearWorkspaceFilesForRemoteSwitch(
  previous: string | null,
  next: string | null
): boolean {
  return previous !== next && (previous !== null || next !== null)
}
