import type { A2UITableRow } from '../../../../../shared/a2uiTypes'
import { isSafeA2UIDecimalString } from '../../../../../shared/kernel-protocol/a2ui-guards'

const COLLATOR_CACHE = new Map<string, Intl.Collator>()
const SORTED_TABLE_CACHE = new WeakMap<
  readonly A2UITableRow[],
  Map<string, readonly A2UITableRow[]>
>()

let scratchCap = 128
let scratchKinds = new Uint8Array(scratchCap)
let scratchSubs = new Uint8Array(scratchCap)
let scratchNums = new Float64Array(scratchCap)
let scratchOrderA = new Int32Array(scratchCap)
let scratchOrderB = new Int32Array(scratchCap)
let scratchStrs = new Array<string>(scratchCap)

function ensureSortScratchCapacity(len: number): void {
  if (len <= scratchCap) return
  scratchCap = Math.max(len, scratchCap * 2)
  scratchKinds = new Uint8Array(scratchCap)
  scratchSubs = new Uint8Array(scratchCap)
  scratchNums = new Float64Array(scratchCap)
  scratchOrderA = new Int32Array(scratchCap)
  scratchOrderB = new Int32Array(scratchCap)
  scratchStrs = new Array<string>(scratchCap)
}

function getCachedCollator(locale: string | undefined): Intl.Collator {
  const cacheKey = locale ?? '__default__'
  const existing = COLLATOR_CACHE.get(cacheKey)
  if (existing) return existing
  const created = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
  if (COLLATOR_CACHE.size >= 16) {
    const first = COLLATOR_CACHE.keys().next().value
    if (first !== undefined) COLLATOR_CACHE.delete(first)
  }
  COLLATOR_CACHE.set(cacheKey, created)
  return created
}

function parseSortableTableNumberFast(value: string | number | boolean): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value !== 'string' || !isSafeA2UIDecimalString(value)) return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return null
  return Object.is(parsed, -0) ? 0 : parsed
}

function populateSortScratch(rows: readonly A2UITableRow[], key: string, len: number): boolean {
  let hasStringKind = false
  for (let idx = 0; idx < len; idx += 1) {
    scratchOrderA[idx] = idx
    const val = rows[idx]![key]
    if (val === null || val === undefined) {
      scratchKinds[idx] = 3
      continue
    }
    const num = parseSortableTableNumberFast(val)
    if (num !== null) {
      scratchKinds[idx] = 0
      scratchNums[idx] = num
      scratchSubs[idx] = typeof val === 'number' ? 0 : 1
    } else if (typeof val === 'boolean') {
      scratchKinds[idx] = 1
      scratchNums[idx] = val ? 1 : 0
    } else {
      scratchKinds[idx] = 2
      scratchStrs[idx] = String(val)
      hasStringKind = true
    }
  }
  return hasStringKind
}

function compareScratchIndices(
  left: number,
  right: number,
  dirSign: number,
  collator: Intl.Collator | null
): number {
  const lk = scratchKinds[left]!
  const rk = scratchKinds[right]!
  if (lk === 3) return rk === 3 ? 0 : 1
  if (rk === 3) return -1
  if (lk !== rk) return dirSign * (lk - rk)
  if (lk === 0) {
    const ln = scratchNums[left]!
    const rn = scratchNums[right]!
    if (ln !== rn) return ln < rn ? -dirSign : dirSign
    return dirSign * (scratchSubs[left]! - scratchSubs[right]!)
  }
  if (lk === 1) return dirSign * (scratchNums[left]! - scratchNums[right]!)
  const ls = scratchStrs[left]!
  const rs = scratchStrs[right]!
  return ls === rs ? 0 : dirSign * collator!.compare(ls, rs)
}

function insertionSortRun(
  order: Int32Array,
  range: { start: number; end: number },
  dirSign: number,
  collator: Intl.Collator | null
): void {
  for (let i = range.start + 1; i < range.end; i += 1) {
    const keyIdx = order[i]!
    let j = i - 1
    while (j >= range.start && compareScratchIndices(order[j]!, keyIdx, dirSign, collator) > 0) {
      order[j + 1] = order[j]!
      j -= 1
    }
    order[j + 1] = keyIdx
  }
}

function mergeSortedRuns(
  buffers: { src: Int32Array; dst: Int32Array },
  bounds: { left: number; mid: number; right: number },
  dirSign: number,
  collator: Intl.Collator | null
): void {
  const { src, dst } = buffers
  let i = bounds.left
  let j = bounds.mid
  let k = bounds.left
  while (i < bounds.mid && j < bounds.right) {
    if (compareScratchIndices(src[i]!, src[j]!, dirSign, collator) <= 0) {
      dst[k] = src[i]!
      i += 1
    } else {
      dst[k] = src[j]!
      j += 1
    }
    k += 1
  }
  while (i < bounds.mid) {
    dst[k] = src[i]!
    i += 1
    k += 1
  }
  while (j < bounds.right) {
    dst[k] = src[j]!
    j += 1
    k += 1
  }
}

function stableMergeSortScratch(
  len: number,
  dirSign: number,
  collator: Intl.Collator | null
): Int32Array {
  const runSize = 16
  for (let start = 0; start < len; start += runSize) {
    insertionSortRun(
      scratchOrderA,
      { start, end: Math.min(start + runSize, len) },
      dirSign,
      collator
    )
  }
  let src = scratchOrderA
  let dst = scratchOrderB
  for (let width = runSize; width < len; width *= 2) {
    for (let left = 0; left < len; left += width * 2) {
      const mid = Math.min(left + width, len)
      const right = Math.min(left + width * 2, len)
      mergeSortedRuns({ src, dst }, { left, mid, right }, dirSign, collator)
    }
    const tmp = src
    src = dst
    dst = tmp
  }
  return src
}

function computeSortedRows(
  rows: readonly A2UITableRow[],
  key: string,
  direction: 'asc' | 'desc',
  locale?: string
): readonly A2UITableRow[] {
  const len = rows.length
  if (len <= 1) return rows.slice()
  ensureSortScratchCapacity(len)
  const hasStringKind = populateSortScratch(rows, key, len)
  const collator = hasStringKind ? getCachedCollator(locale) : null
  const sortedOrder = stableMergeSortScratch(len, direction === 'asc' ? 1 : -1, collator)
  const out = new Array<A2UITableRow>(len)
  for (let idx = 0; idx < len; idx += 1) {
    out[idx] = rows[sortedOrder[idx]!]!
    if (hasStringKind) scratchStrs[idx] = ''
  }
  return Object.freeze(out)
}

export function sortA2UISelectableRowsReadonly(
  rows: readonly A2UITableRow[],
  key: string,
  direction: 'asc' | 'desc',
  locale?: string
): readonly A2UITableRow[] {
  if (rows.length <= 1) return rows
  const cacheKey = `${locale ?? ''}\0${direction}\0${key}`
  let perRows = SORTED_TABLE_CACHE.get(rows)
  const hit = perRows?.get(cacheKey)
  if (hit) return hit
  const sorted = computeSortedRows(rows, key, direction, locale)
  if (!perRows) {
    perRows = new Map()
    SORTED_TABLE_CACHE.set(rows, perRows)
  } else if (perRows.size >= 24) {
    const oldest = perRows.keys().next().value
    if (oldest !== undefined) perRows.delete(oldest)
  }
  perRows.set(cacheKey, sorted)
  return sorted
}

export function sortA2UISelectableRows(
  rows: readonly A2UITableRow[],
  key: string,
  direction: 'asc' | 'desc',
  locale?: string
): A2UITableRow[] {
  return sortA2UISelectableRowsReadonly(rows, key, direction, locale).slice()
}
