import { posix } from 'node:path'

const WINDOWS_DRIVE = /^[a-zA-Z]:/
const WINDOWS_ABSOLUTE_PATH = /^[a-zA-Z]:\//

export interface PlanWritePathOptions {
  /** Only for existing historical records. A whole-project claim remains exclusive. */
  allowLegacyRootAlias?: boolean
}

function normalizeAbsolutePath(path: string): string {
  const normalized = posix.normalize(path)
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
}

/**
 * Canonical lexical project-relative output declaration, not a realpath or a filesystem
 * authorization. Write claims are metadata only: symlinks, case sensitivity, reads,
 * and arbitrary scripts prevent these claims from proving disjoint access.
 */
export function normalizePlanWritePath(
  value: string,
  projectRoot?: string,
  options: PlanWritePathOptions = {}
): string | undefined {
  if (value.length === 0 || value.includes('\0')) return undefined
  const path = value.replaceAll('\\', '/')
  if (path.split('/').includes('..')) return undefined
  // A Windows drive-relative path has no well-defined project-relative target.
  if (WINDOWS_DRIVE.test(path) && !WINDOWS_ABSOLUTE_PATH.test(path)) return undefined

  if (!path.startsWith('/') && !WINDOWS_ABSOLUTE_PATH.test(path)) {
    const relative = posix.normalize(path).replace(/\/+$/, '')
    return relative === '.' || relative === ''
      ? options.allowLegacyRootAlias
        ? '.'
        : undefined
      : relative
  }

  if (!projectRoot) return undefined
  const projectPath = projectRoot.replaceAll('\\', '/')
  if (!projectPath.startsWith('/') && !WINDOWS_ABSOLUTE_PATH.test(projectPath)) return undefined
  const root = normalizeAbsolutePath(projectPath)
  const candidate = normalizeAbsolutePath(path)
  const caseInsensitive = WINDOWS_ABSOLUTE_PATH.test(path)
  const rootKey = caseInsensitive ? root.toLowerCase() : root
  const candidateKey = caseInsensitive ? candidate.toLowerCase() : candidate
  if (candidateKey === rootKey) return undefined
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return candidateKey.startsWith(prefix) ? candidate.slice(prefix.length) : undefined
}
