import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type {
  PresentedFile,
  PresentedFileRejection,
  PresentedFilesBatchResult
} from '../../../shared/presentedFileTypes'
import {
  parsePresentedFileDeclarations,
  type PresentedFileDeclaration
} from './presented-file-declarations'

function inside(root: string, target: string): boolean {
  const part = relative(root, target)
  return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)
}

function invalidFilePath(path: string): string | undefined {
  const slashes = sep === '\\' ? path.replaceAll('\\', '/') : path
  if (slashes.endsWith('/') || slashes.endsWith('/.')) return 'Not a regular file path'
  if (slashes.split('/').includes('..') || /^ssh:\/\//i.test(path)) {
    return 'Path must identify a file inside the current workspace'
  }
  return undefined
}

export interface ValidatePresentedFilesOptions {
  readonly requireModifiedSinceMsByPath?: ReadonlyMap<string, number>
}

function isModifiedSince(mtimeMs: number, sinceMs: number): boolean {
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(sinceMs) || sinceMs <= 0) return false
  // Coarse 1-second filesystems truncate sub-second precision (mtimeMs % 1000 === 0).
  const adjustedSinceMs = sinceMs - 50
  const threshold =
    mtimeMs % 1000 === 0 ? Math.floor(adjustedSinceMs / 1000) * 1000 : adjustedSinceMs
  return mtimeMs >= threshold
}

async function inspectFile(
  root: string,
  target: string,
  item: PresentedFileDeclaration,
  requireModifiedSinceMs?: number
): Promise<PresentedFile> {
  const info = await lstat(target)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Not a regular file')
  if (!Number.isSafeInteger(info.size) || info.size < 0) throw new Error('Invalid file size')
  if (
    requireModifiedSinceMs !== undefined &&
    !isModifiedSince(info.mtimeMs, requireModifiedSinceMs)
  ) {
    throw new Error('File was not modified during this run')
  }
  const path = await realpath(target)
  if (!inside(root, path)) throw new Error('Outside the current workspace')
  return {
    path,
    displayPath: relative(root, path).split(sep).join('/'),
    bytes: info.size,
    ...(item.description ? { description: item.description } : {})
  }
}

function inspectionFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'File does not exist'
  if (code === 'EACCES' || code === 'EPERM') return 'File is inaccessible'
  // Do not disclose absolute filesystem paths from system errors in the tool output.
  if (code !== undefined) return 'File metadata is unavailable'
  return error instanceof Error ? error.message : 'File metadata is unavailable'
}

function localCandidates(
  workspacePath: string,
  root: string,
  requested: readonly PresentedFileDeclaration[],
  rejected: PresentedFileRejection[]
): Array<{ target: string; item: PresentedFileDeclaration }> {
  const seenTargets = new Set<string>()
  const candidates: Array<{ target: string; item: PresentedFileDeclaration }> = []
  for (const item of requested) {
    const invalid = invalidFilePath(item.path)
    if (invalid) {
      rejected.push({ path: item.path, reason: invalid })
      continue
    }
    const target = resolve(workspacePath, item.path)
    if (!inside(workspacePath, target) && !inside(root, target)) {
      rejected.push({
        path: item.path,
        reason: 'Outside the current workspace or not a regular file'
      })
    } else if (seenTargets.has(target)) {
      rejected.push({ path: item.path, reason: 'Duplicate file declaration' })
    } else {
      seenTargets.add(target)
      candidates.push({ target, item })
    }
  }
  return candidates
}

/** One bounded batch of metadata inspections, independent of workspace size. */
export async function validatePresentedFiles(
  cwd: string,
  value: unknown,
  signal?: AbortSignal,
  expectedRoot?: string,
  options?: ValidatePresentedFilesOptions
): Promise<PresentedFilesBatchResult> {
  signal?.throwIfAborted()
  const { requested, rejected } = parsePresentedFileDeclarations(value)
  if (requested.length === 0) return { files: [], rejected }

  const workspacePath = resolve(cwd)
  const root = await realpath(workspacePath)
  if (expectedRoot !== undefined && relative(expectedRoot, root) !== '') {
    throw new Error('Workspace root changed')
  }
  if (!(await lstat(root)).isDirectory()) throw new Error('Workspace is not a directory')
  signal?.throwIfAborted()

  const candidates = localCandidates(workspacePath, root, requested, rejected)
  const modifiedSinceByPath = options?.requireModifiedSinceMsByPath

  const inspected = await Promise.allSettled(
    candidates.map(({ target, item }) =>
      inspectFile(root, target, item, modifiedSinceByPath?.get(item.path))
    )
  )
  signal?.throwIfAborted()
  // A relocated or retargeted workspace invalidates the entire batch, not one candidate.
  if ((await realpath(workspacePath)) !== root) throw new Error('Workspace root changed')
  signal?.throwIfAborted()

  const files: PresentedFile[] = []
  const seenPaths = new Set<string>()
  for (const [index, result] of inspected.entries()) {
    const { item } = candidates[index]
    if (result.status === 'rejected') {
      rejected.push({ path: item.path, reason: inspectionFailure(result.reason) })
    } else if (seenPaths.has(result.value.path)) {
      rejected.push({ path: item.path, reason: 'Duplicate file declaration' })
    } else {
      seenPaths.add(result.value.path)
      files.push(result.value)
    }
  }
  return { files, rejected }
}
