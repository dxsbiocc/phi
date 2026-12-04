import { MAX_DELIVERABLE_CANDIDATES, MAX_DELIVERABLE_PATH_BYTES } from './deliverable-limits'

const encoder = new TextEncoder()

/** Lexical declaration only. The host verifies that this is an authorized regular file
 * when the plan completes; there is no directory or glob expansion. */
export function normalizePlanDeliverablePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_DELIVERABLE_PATH_BYTES) return undefined
  const path = value
  if (
    !path ||
    path !== path.trim() ||
    path.startsWith('/') ||
    path.endsWith('/') ||
    /[*?[\]{}:\\\n\r]/.test(path) ||
    path.includes('\0') ||
    !path.isWellFormed() ||
    encoder.encode(path).byteLength > MAX_DELIVERABLE_PATH_BYTES
  ) {
    return undefined
  }
  const parts = path.split('/')
  if (parts.includes('..') || parts.at(-1) === '.') return undefined
  const normalized = parts.filter((part) => part && part !== '.').join('/')
  return normalized && !normalized.startsWith('~/') ? normalized : undefined
}

/** A missing declaration and an explicit empty declaration are distinct (replan semantics). */
export function normalizePlanDeliverables(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_DELIVERABLE_CANDIDATES) return undefined
  const paths = new Set<string>()
  for (const item of value) {
    const path = normalizePlanDeliverablePath(item)
    if (!path) return undefined
    paths.add(path)
  }
  return [...paths]
}
