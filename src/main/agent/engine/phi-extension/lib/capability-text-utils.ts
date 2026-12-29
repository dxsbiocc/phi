/**
 * Pure, zero-dependency text/JSON/identifier utilities shared across
 * `phi-extension/lib` (local + SSH worker), `in-process`, and `packages`.
 */

export function stableCompare(a: string, b: string): number {
  return a.localeCompare(b, 'en')
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => stableCompare(a, b))
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableJson(entryValue)}`).join(',')}}`
}

export function normalizeServerAlias(server: string): string {
  return server
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}

export function codePointLength(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

/**
 * Joins 2–3 hyphen/underscore-separated segments (e.g. `"dia-nn"` -> `"diann"`,
 * `"rna-seq"` -> `"rnaseq"`) while ignoring slash paths and dotted filenames.
 */
export function joinHyphenatedCompoundToken(
  token: string,
  rawSegs: readonly string[]
): string | undefined {
  if (token.includes('/') || token.includes('.') || rawSegs.length < 2 || rawSegs.length > 3) {
    return undefined
  }
  const joined = rawSegs.join('')
  return joined.length >= 4 && joined !== token ? joined : undefined
}

/** Optimal String Alignment (Damerau-Levenshtein) distance: adjacent transpositions cost 1. */
export function damerauLevenshtein(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev2 = new Array<number>(n + 1).fill(0)
  let prev = new Array<number>(n + 1)
  let curr = new Array<number>(n + 1)
  for (let j = 0; j <= n; j += 1) prev[j] = j
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let d = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, prev2[j - 2]! + 1)
      }
      curr[j] = d
    }
    const tmp = prev2
    prev2 = prev
    prev = curr
    curr = tmp
  }
  return prev[n]!
}
