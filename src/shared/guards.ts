/**
 * Shared runtime type and shape guards.
 *
 * `isRecord`, `hasExactKeys`, and `sameElementRefs` existed as dozens of near-identical
 * local copies under `src/` (with subtle duplicate-key and unsorted-array divergences)
 * before they were consolidated here. Keep this module dependency-free so the main
 * process, the kernel, the preload bridge, and the renderer can all import it.
 */

const FROZEN_EXPECTED_SET_CACHE = new WeakMap<readonly string[], ReadonlySet<string> | null>()

/** A JSON-ish object: not null, not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getExpectedKeySet(expected: readonly string[]): ReadonlySet<string> | null {
  const isFrozen = Object.isFrozen(expected)
  if (isFrozen) {
    const cached = FROZEN_EXPECTED_SET_CACHE.get(expected)
    if (cached !== undefined) return cached
  }
  const set = new Set(expected)
  const valid = set.size === expected.length ? set : null
  if (isFrozen) {
    FROZEN_EXPECTED_SET_CACHE.set(expected, valid)
  }
  return valid
}

/**
 * Checks whether `value`'s own enumerable string keys match `expected` in any
 * order with exact cardinality (rejecting duplicate entries in `expected`,
 * extra keys on `value`, or missing keys).
 */
export function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actualKeys = Object.keys(value)
  const len = expected.length
  if (actualKeys.length !== len) return false
  if (len === 0) return true
  if (len <= 12) {
    // Since `actualKeys` from `Object.keys` are pairwise distinct and have
    // cardinality `len === expected.length`, checking `actualKeys ⊆ expected`
    // guarantees exact set equality and rejects duplicate entries in `expected`
    // by the Pigeonhole Principle without sorting or allocating.
    for (let i = 0; i < len; i += 1) {
      if (!expected.includes(actualKeys[i]!)) return false
    }
    return true
  }
  const expectedSet = getExpectedKeySet(expected)
  if (!expectedSet) return false
  for (let i = 0; i < len; i += 1) {
    if (!expectedSet.has(actualKeys[i]!)) return false
  }
  return true
}

/**
 * Fast shallow reference-equality check for two arrays (`left[i] === right[i]`).
 * Short-circuits in O(1) when `left === right` or lengths differ.
 */
export function sameElementRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}
