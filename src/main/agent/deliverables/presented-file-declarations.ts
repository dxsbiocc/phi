import {
  MAX_DELIVERABLE_CANDIDATES,
  MAX_DELIVERABLE_PATH_BYTES,
  type PresentedFileRejection
} from '../../../shared/presentedFileTypes'
import { isRecord } from '../../../shared/guards'

const MAX_DESCRIPTION_LENGTH = 160

export interface PresentedFileDeclaration {
  path: string
  description?: string
}

function parseDeclaration(
  item: unknown,
  index: number
): PresentedFileDeclaration | PresentedFileRejection {
  const label = `Item ${index + 1}`
  if (!isRecord(item)) return { path: label, reason: 'Each presented file needs a path' }
  // A declaration is a file identity, not prose; trimming can select a different file.
  const path = typeof item.path === 'string' ? item.path : ''
  if (
    !path.trim() ||
    Buffer.byteLength(path, 'utf8') > MAX_DELIVERABLE_PATH_BYTES ||
    !path.isWellFormed() ||
    path.includes('\0')
  ) {
    return { path: label, reason: 'Presented file path is missing, invalid or too long' }
  }
  const raw = item.description
  if (raw !== undefined && typeof raw !== 'string') {
    return { path, reason: 'Presented file description must be text' }
  }
  const description = raw?.replace(/\s+/g, ' ').trim()
  if (description && description.length > MAX_DESCRIPTION_LENGTH) {
    return {
      path,
      reason: `Presented file description exceeds ${MAX_DESCRIPTION_LENGTH} characters`
    }
  }
  return { path, ...(description ? { description } : {}) }
}

/** Parse only explicit declarations; never enumerate the workspace to find candidates. */
export function parsePresentedFileDeclarations(value: unknown): {
  requested: PresentedFileDeclaration[]
  rejected: PresentedFileRejection[]
} {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_DELIVERABLE_CANDIDATES) {
    throw new Error(`Choose 1 to ${MAX_DELIVERABLE_CANDIDATES} existing files to present`)
  }
  const requested: PresentedFileDeclaration[] = []
  const rejected: PresentedFileRejection[] = []
  for (const [index, item] of value.entries()) {
    const declaration = parseDeclaration(item, index)
    if ('reason' in declaration) rejected.push(declaration)
    else requested.push(declaration)
  }
  return { requested, rejected }
}
