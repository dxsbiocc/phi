import { createContext } from 'react'
import { canStatLocalPaths } from '../../lib/markdownLocalPathPreview'
import {
  localPathKindForReference,
  matchedRemoteProjectPathReference,
  type LocalPathKind
} from '../../lib/markdownLocalPathReferences'
import type { RemoteProjectFileContextValue } from '../../lib/remoteProjectFileContext'

/**
 * Visible text of the paragraph or list item currently being rendered. A local image path is only
 * expanded into a block preview when it is the whole content of that block; a path mentioned inside
 * a sentence stays an inline file chip so its name and the surrounding text remain readable.
 */
export const MarkdownBlockTextContext = createContext<string | null>(null)

const EMPTY_LOCAL_PATH_KINDS: ReadonlyMap<string, LocalPathKind> = new Map()

export const MarkdownLocalPathKindsContext =
  createContext<ReadonlyMap<string, LocalPathKind>>(EMPTY_LOCAL_PATH_KINDS)

function normalizeDirectoryPath(path: string): string {
  return path.replace(/\/+$/, '')
}

function isPathInsideDirectory(path: string, directory: string): boolean {
  const normalizedDirectory = normalizeDirectoryPath(directory)
  if (!normalizedDirectory) return false
  return path === normalizedDirectory || path.startsWith(`${normalizedDirectory}/`)
}

export function renderableLocalPath(
  text: string,
  absolutePath: string,
  cwd: string,
  localPathKinds: ReadonlyMap<string, LocalPathKind>,
  remoteProject?: RemoteProjectFileContextValue | null
): { absolutePath: string; pathKind: LocalPathKind } | null {
  if (remoteProject) {
    return matchedRemoteProjectPathReference(text, absolutePath, cwd, remoteProject, localPathKinds)
  }
  const confirmedKind = localPathKinds.get(absolutePath)
  if (confirmedKind) return { absolutePath, pathKind: confirmedKind }
  if (canStatLocalPaths()) return null
  const pathKind = isPathInsideDirectory(absolutePath, cwd)
    ? localPathKindForReference(text, absolutePath, cwd, true)
    : localPathKindForReference(text, absolutePath, cwd, false)
  return { absolutePath, pathKind }
}
