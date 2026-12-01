import { normalizeAbsoluteTreePath } from '../../file-preview/lib/fileTreeReveal'
import { projectCopy } from './projectCopy'

function parentAbsolutePath(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf('/')
  return slash <= 0 ? '/' : normalizedPath.slice(0, slash)
}

function leafDirectoryName(normalizedPath: string): string {
  if (normalizedPath === '/') return ''
  const slash = normalizedPath.lastIndexOf('/')
  return normalizedPath.slice(slash + 1)
}

export function resolveRemoteNewFolderDraft(
  selectedPath: string,
  locatedPath: string
): { parentPath: string; initialName: string } {
  const normalizedSelected = normalizeAbsoluteTreePath(selectedPath.trim())
  const normalizedLocated = normalizeAbsoluteTreePath(locatedPath)

  if (normalizedSelected) {
    if (normalizedSelected === normalizedLocated) {
      return { parentPath: normalizedLocated, initialName: '' }
    }
    const selectedParent = parentAbsolutePath(normalizedSelected)
    const selectedLeaf = leafDirectoryName(normalizedSelected)
    if (
      normalizedLocated &&
      selectedLeaf &&
      (normalizedLocated === selectedParent || normalizedLocated.startsWith(`${selectedParent}/`))
    ) {
      return { parentPath: selectedParent, initialName: selectedLeaf }
    }
    return { parentPath: normalizedSelected, initialName: '' }
  }

  return { parentPath: normalizedLocated ?? '/', initialName: '' }
}

export function validateRemoteFolderName(rawName: string): string {
  const name = rawName.trim()
  if (!name) return projectCopy.folderNameRequired
  if (
    name === '.' ||
    name === '..' ||
    /[/\\]/.test(name) ||
    /\uFFFD|[\uD800-\uDFFF]/u.test(name) ||
    [...name].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
  ) {
    return projectCopy.folderNameDisallowed
  }
  if (new TextEncoder().encode(name).length > 255) {
    return projectCopy.folderNameTooLong
  }
  return ''
}
