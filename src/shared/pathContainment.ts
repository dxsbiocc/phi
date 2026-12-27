import { isAbsolute, posix, relative, resolve, sep, win32 } from 'node:path'

/**
 * Shared local & remote filesystem path-containment guards.
 *
 * Uses `path.relative(path.resolve(root), path.resolve(target))` with strict
 * segment boundary checks (`rel !== '..' && !rel.startsWith('..' + sep)`) so:
 * - Legitimate filenames inside `root` starting with `..` (e.g. `..env`, `...`)
 *   are NOT falsely rejected (unlike `!rel.startsWith('..')`).
 * - Trailing path separators and filesystem/drive roots (`/`, `C:\`) are
 *   handled cleanly (unlike `candidate.startsWith(root + sep)`).
 * - Parent escapes (`..`, `../sibling`, `..\sibling` on Windows) and cross-drive
 *   paths (`isAbsolute(rel)`) are always rejected.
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

/**
 * Returns the forward-slash-normalized relative path when `target` resolves
 * strictly inside `root`, or `undefined` if `target` equals or escapes `root`
 * (including cross-drive escapes on Windows).
 */
export function relativeStrictSubpath(root: string, target: string): string | undefined {
  const rel = relative(resolve(root), resolve(target))
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  return sep === '\\' ? rel.replaceAll('\\', '/') : rel
}

/** POSIX-explicit containment check for remote SSH / container paths regardless of host OS. */
export function isPosixPathInsideRoot(root: string, target: string): boolean {
  const rel = posix.relative(posix.resolve(root), posix.resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel))
}

/** Win32-explicit containment check for cross-platform path validation tests & policies. */
export function isWin32PathInsideRoot(root: string, target: string): boolean {
  const resolvedRoot = win32.resolve(root).toLowerCase()
  const resolvedTarget = win32.resolve(target).toLowerCase()
  const rel = win32.relative(resolvedRoot, resolvedTarget)
  return rel === '' || (rel !== '..' && !rel.startsWith('..\\') && !win32.isAbsolute(rel))
}
