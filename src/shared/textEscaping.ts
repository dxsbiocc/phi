/**
 * Shared dependency-free RegExp and POSIX shell escaping helpers.
 *
 * Unifies 10 local `escapeRegExp` copies and 7 local `shellQuote` copies across
 * `shared`, `main`, `engine`, and `renderer`, while guarding against NUL-byte
 * C-string truncation in POSIX `sh -c` arguments and avoiding unnecessary regex
 * allocations on plain ASCII strings.
 */

const REGEXP_SPECIAL_RE = /[.*+?^${}()|[\]\\]/
const REGEXP_SPECIAL_GLOBAL_RE = /[.*+?^${}()|[\]\\]/g

/**
 * Escapes all ECMAScript RegExp metacharacters in `value` so it matches literally.
 */
export function escapeRegExp(value: string): string {
  if (!value || !REGEXP_SPECIAL_RE.test(value)) return value
  return value.replace(REGEXP_SPECIAL_GLOBAL_RE, '\\$&')
}

/**
 * Quotes `value` as a single literal argument for POSIX `sh`-compatible shells.
 *
 * Throws if `value` contains a NUL (`\0`) byte, which POSIX C-backed shells
 * cannot represent inside command arguments without silently truncating the
 * command string.
 */
export function shellQuote(value: string): string {
  if (value.indexOf('\0') !== -1) {
    throw new Error('POSIX shell arguments must not contain NUL bytes')
  }
  if (value.indexOf("'") === -1) {
    return `'${value}'`
  }
  return `'${value.replaceAll("'", `'\\''`)}'`
}
