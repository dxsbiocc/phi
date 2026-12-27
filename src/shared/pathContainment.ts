import { isAbsolute, relative, resolve, sep } from 'node:path'

/**
 * Shared local filesystem path-containment guards.
 *
 * Uses `path.relative(path.resolve(root), path.resolve(target))` with strict
 * segment boundary checks (`rel !== '..' && !rel.startsWith('..' + sep)`) so:
 * - Legitimate filenames inside `root` starting with `..` (e.g. `..env`, `...`)
 *   are NOT falsely rejected (unlike `!rel.startsWith('..')`).
 * - Trailing path separators and filesystem/drive roots (`/`, `C:\`) are
 *   handled cleanly (unlike `candidate.startsWith(root + sep)`).
 * - Parent escapes (`..`, `../sibling`) and cross-drive paths (`isAbsolute(rel)`)
 *   are always rejected.
 */

/** True when `target` resolves to `root` itself or a descendant path inside `root`. */
export function isPathInsideRoot(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** True when `target` resolves strictly inside `root` (excluding `root` itself). */
export function isStrictSubpathOfRoot(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
