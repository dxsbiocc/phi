import { MAX_PRESENTED_FILES, type PresentedFile } from '../../../../../shared/presentedFileTypes'
import type { PresentedFilesItem, WorkspaceChangeSummaryItem } from '../../../types'

function presentedFileDedupKey(file: PresentedFile): string {
  const normalizedDisplay = file.displayPath.replaceAll('\\', '/').replace(/^(\.\/)+/, '')
  return normalizedDisplay || file.path
}

function mergePresentedFile(
  existing: PresentedFile | undefined,
  incoming: PresentedFile
): PresentedFile {
  if (!existing) return incoming
  const description = incoming.description || existing.description
  const artifact = incoming.artifact ?? existing.artifact
  return {
    ...existing,
    ...incoming,
    ...(description ? { description } : {}),
    ...(artifact ? { artifact } : {})
  }
}

/** Merge delivery receipts for one turn without changing the stored timeline. */
export function mergeTurnFileItems(
  items: (PresentedFilesItem | WorkspaceChangeSummaryItem)[]
): (PresentedFilesItem | WorkspaceChangeSummaryItem)[] {
  let deliveryIndex = -1
  let delivery: PresentedFilesItem | null = null
  let cloned = false
  const filesByKey = new Map<string, PresentedFile>()
  const keyByPath = new Map<string, string>()
  const merged: (PresentedFilesItem | WorkspaceChangeSummaryItem)[] = []
  for (const item of items) {
    if (item.role === 'workspace_changes') {
      merged.push(item)
      continue
    }
    const beforeSize = filesByKey.size
    // A later receipt (including from a continuation run in the same turn)
    // can carry a newer description or file size; preserve prior metadata when
    // the later receipt omits optional fields such as description or artifact.
    for (const file of item.files) {
      const existingKey = keyByPath.get(file.path)
      const key = existingKey ?? presentedFileDedupKey(file)
      const previous = filesByKey.get(key)
      if (previous && previous.path !== file.path) {
        keyByPath.delete(previous.path)
      }
      filesByKey.set(key, mergePresentedFile(previous, file))
      keyByPath.set(file.path, key)
    }
    if (delivery === null) {
      const hasInternalDup = filesByKey.size !== beforeSize + item.files.length
      delivery = hasInternalDup ? { ...item, files: [...filesByKey.values()] } : item
      cloned = hasInternalDup
      deliveryIndex = merged.length
      merged.push(delivery)
    } else {
      const current: PresentedFilesItem = delivery
      if (!cloned) {
        delivery = { ...current, files: [...filesByKey.values()] }
        merged[deliveryIndex] = delivery
        cloned = true
      } else {
        current.files = [...filesByKey.values()]
      }
    }
  }
  return merged
}

export function presentedFilesItemFromPhiTimelineEvent(event: {
  type?: string
  eventId?: string
  runId?: string
  createdAt?: string
  files?: unknown
}): PresentedFilesItem | null {
  if (event.type !== 'files_presented' || !Array.isArray(event.files)) return null
  if (event.files.length < 1 || event.files.length > MAX_PRESENTED_FILES) return null
  const files = event.files.flatMap((value): PresentedFile[] => {
    if (!value || typeof value !== 'object') return []
    const file = value as Record<string, unknown>
    if (
      typeof file.path !== 'string' ||
      !file.path ||
      typeof file.displayPath !== 'string' ||
      !file.displayPath ||
      typeof file.bytes !== 'number' ||
      !Number.isFinite(file.bytes) ||
      file.bytes < 0
    ) {
      return []
    }
    const artifact = presentedArtifact(file.artifact)
    return [
      {
        path: file.path,
        displayPath: file.displayPath,
        bytes: file.bytes,
        ...(typeof file.description === 'string' && file.description
          ? { description: file.description }
          : {}),
        ...(artifact ? { artifact } : {})
      }
    ]
  })
  if (files.length !== event.files.length) return null
  return {
    id: event.eventId ?? `presented-files-${event.runId ?? 'event'}`,
    role: 'presented_files',
    ...(event.runId ? { runId: event.runId } : {}),
    ...(event.createdAt ? { createdAt: event.createdAt } : {}),
    files
  }
}

/** Unknown or invalid artifact metadata is dropped; it does not reject the file. */
function presentedArtifact(value: unknown): PresentedFile['artifact'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.kind !== 'string' || record.kind.length === 0) return undefined
  if (typeof record.title !== 'string' || record.title.length === 0) return undefined
  return {
    kind: record.kind,
    title: record.title,
    ...(typeof record.envId === 'string' && record.envId.length > 0 ? { envId: record.envId } : {})
  }
}
