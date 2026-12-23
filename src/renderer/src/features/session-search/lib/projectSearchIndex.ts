import type { Project } from '../../../types'

export interface CompiledProjectEntry {
  project: Project
  rawName: string
  index: number
  normalized: string
  normToOrigStart: Int32Array | null
  normToOrigEnd: Int32Array | null
  initials: string
  initialPositions: Int32Array
  asciiMask: number
}

export interface CompiledProjectIndex {
  entries: CompiledProjectEntry[]
  charPostings: Map<number, Int32Array> | null
  bigramPostings: Map<number, Int32Array> | null
  firstBigramPostings: Map<number, Int32Array> | null
  exactMap: Map<string, Int32Array> | null
}

const INVERTED_INDEX_MIN_PROJECTS = 32
export const EMPTY_POSTING = new Int32Array(0)
const compiledIndexCache = new WeakMap<readonly Project[], CompiledProjectIndex>()

export function asciiBitForCode(code: number): number {
  if (code >= 97 && code <= 122) return 1 << (code - 97)
  if (code >= 48 && code <= 57) return 1 << (26 + ((code - 48) % 6))
  return 0
}

export function computeAsciiMask(normalized: string): number {
  let mask = 0
  for (let i = 0; i < normalized.length; i += 1) {
    mask |= asciiBitForCode(normalized.charCodeAt(i))
  }
  return mask
}

export function isPrintableAsciiOnly(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code > 126) return false
  }
  return true
}

function isControlCharCode(code: number): boolean {
  return (
    (code >= 0 && code <= 8) ||
    code === 11 ||
    code === 12 ||
    (code >= 14 && code <= 31) ||
    code === 127
  )
}

export function stripControlChars(value: string): string {
  if (isPrintableAsciiOnly(value)) return value
  let hasControl = false
  for (let i = 0; i < value.length; i += 1) {
    if (isControlCharCode(value.charCodeAt(i))) {
      hasControl = true
      break
    }
  }
  if (!hasControl) return value
  const chars = new Array<string>(value.length)
  for (let i = 0; i < value.length; i += 1) {
    chars[i] = isControlCharCode(value.charCodeAt(i)) ? ' ' : value[i]
  }
  return chars.join('')
}

export function normalizeText(value: string): string {
  if (isPrintableAsciiOnly(value)) return value.toLowerCase()
  return stripControlChars(value).normalize('NFKC').toLocaleLowerCase()
}

function isWordCharCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 0x4e00 && code <= 0x9fff)
  )
}

function extractInitials(normalized: string): { initials: string; positions: Int32Array } {
  let initials = ''
  const positions: number[] = []
  let atBoundary = true

  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i)
    const isWord = isWordCharCode(code)
    if (atBoundary && isWord) {
      initials += normalized[i]
      positions.push(i)
      atBoundary = false
      continue
    }
    atBoundary = !isWord
  }

  return { initials, positions: Int32Array.from(positions) }
}

export function compileProjectEntry(project: Project, index: number): CompiledProjectEntry {
  const rawName = project.name ?? ''
  if (!rawName) {
    return {
      project,
      rawName,
      index,
      normalized: '',
      normToOrigStart: null,
      normToOrigEnd: null,
      initials: '',
      initialPositions: EMPTY_POSTING,
      asciiMask: 0
    }
  }

  if (isPrintableAsciiOnly(rawName)) {
    const normalized = rawName.toLowerCase()
    const { initials, positions } = extractInitials(normalized)
    return {
      project,
      rawName,
      index,
      normalized,
      normToOrigStart: null,
      normToOrigEnd: null,
      initials,
      initialPositions: positions,
      asciiMask: computeAsciiMask(normalized)
    }
  }

  const fastNormalized = normalizeText(rawName)
  if (fastNormalized.length === rawName.length) {
    const { initials, positions } = extractInitials(fastNormalized)
    return {
      project,
      rawName,
      index,
      normalized: fastNormalized,
      normToOrigStart: null,
      normToOrigEnd: null,
      initials,
      initialPositions: positions,
      asciiMask: computeAsciiMask(fastNormalized)
    }
  }

  let normalized = ''
  const starts: number[] = []
  const ends: number[] = []
  let origIndex = 0
  for (const ch of rawName) {
    const origEnd = origIndex + ch.length
    const folded = normalizeText(ch)
    for (let k = 0; k < folded.length; k += 1) {
      starts.push(origIndex)
      ends.push(origEnd)
    }
    normalized += folded
    origIndex = origEnd
  }

  const { initials, positions } = extractInitials(normalized)
  return {
    project,
    rawName,
    index,
    normalized,
    normToOrigStart: Int32Array.from(starts),
    normToOrigEnd: Int32Array.from(ends),
    initials,
    initialPositions: positions,
    asciiMask: computeAsciiMask(normalized)
  }
}

function appendUniqueIndex(buckets: Map<number, number[]>, key: number, index: number): void {
  const bucket = buckets.get(key)
  if (!bucket) {
    buckets.set(key, [index])
  } else if (bucket[bucket.length - 1] !== index) {
    bucket.push(index)
  }
}

function finalizePostingMap(buckets: Map<number, number[]>): Map<number, Int32Array> {
  const postings = new Map<number, Int32Array>()
  for (const [key, indices] of buckets) {
    postings.set(key, Int32Array.from(indices))
  }
  return postings
}

function buildInvertedStructures(entries: readonly CompiledProjectEntry[]): {
  charPostings: Map<number, Int32Array>
  bigramPostings: Map<number, Int32Array>
  firstBigramPostings: Map<number, Int32Array>
  exactMap: Map<string, Int32Array>
} {
  const charBuckets = new Map<number, number[]>()
  const bigramBuckets = new Map<number, number[]>()
  const firstBigramBuckets = new Map<number, number[]>()
  const exactBuckets = new Map<string, number[]>()

  for (let i = 0; i < entries.length; i += 1) {
    const { normalized } = entries[i]
    if (!normalized) continue

    const exact = exactBuckets.get(normalized)
    if (exact) exact.push(i)
    else exactBuckets.set(normalized, [i])

    let prevCode = normalized.charCodeAt(0)
    appendUniqueIndex(charBuckets, prevCode, i)
    if (normalized.length >= 2) {
      const firstKey = (prevCode << 16) | normalized.charCodeAt(1)
      appendUniqueIndex(firstBigramBuckets, firstKey, i)
    }
    for (let j = 1; j < normalized.length; j += 1) {
      const code = normalized.charCodeAt(j)
      appendUniqueIndex(charBuckets, code, i)
      appendUniqueIndex(bigramBuckets, (prevCode << 16) | code, i)
      prevCode = code
    }
  }

  const exactMap = new Map<string, Int32Array>()
  for (const [name, indices] of exactBuckets) {
    exactMap.set(name, Int32Array.from(indices))
  }

  return {
    charPostings: finalizePostingMap(charBuckets),
    bigramPostings: finalizePostingMap(bigramBuckets),
    firstBigramPostings: finalizePostingMap(firstBigramBuckets),
    exactMap
  }
}

function isCachedIndexValid(cached: CompiledProjectIndex, projects: readonly Project[]): boolean {
  if (cached.entries.length !== projects.length) return false
  if (projects.length < INVERTED_INDEX_MIN_PROJECTS) return true
  const midIdx = projects.length >> 1
  const lastIdx = projects.length - 1
  return (
    cached.entries[0].project === projects[0] &&
    cached.entries[0].rawName === projects[0].name &&
    cached.entries[midIdx].project === projects[midIdx] &&
    cached.entries[midIdx].rawName === projects[midIdx].name &&
    cached.entries[lastIdx].project === projects[lastIdx] &&
    cached.entries[lastIdx].rawName === projects[lastIdx].name
  )
}

export function getCompiledProjectIndex(projects: readonly Project[]): CompiledProjectIndex {
  const cached = compiledIndexCache.get(projects)
  if (cached && isCachedIndexValid(cached, projects)) {
    return cached
  }
  const entries = new Array<CompiledProjectEntry>(projects.length)
  for (let i = 0; i < projects.length; i += 1) {
    entries[i] = compileProjectEntry(projects[i], i)
  }
  const inverted =
    projects.length >= INVERTED_INDEX_MIN_PROJECTS ? buildInvertedStructures(entries) : null
  const index: CompiledProjectIndex = {
    entries,
    charPostings: inverted?.charPostings ?? null,
    bigramPostings: inverted?.bigramPostings ?? null,
    firstBigramPostings: inverted?.firstBigramPostings ?? null,
    exactMap: inverted?.exactMap ?? null
  }
  compiledIndexCache.set(projects, index)
  return index
}
