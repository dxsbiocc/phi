import { parseFiniteDecimal } from './delimited-records'
import type { InferredColumnType, InspectDatasetMode, ValueDomainHint } from './inspect-dataset'

export const RESERVOIR_CAPACITY = 1024
// Limits apply to the whole call, not once per requested column.
export const MAX_VALUE_COUNTS_UNIQUE_KEYS = 50_000
export const MAX_VALUE_COUNTS_RETAINED_CHARS = 2 * 1024 * 1024
const MAX_VALUE_COUNT_KEY_CHARS = 512
const MISSING_TOKENS = new Set(['', 'na', 'nan', 'null', 'none', 'n/a'])

function deterministicNextSeed(seed: number): number {
  return (Math.imul(seed, 1664525) + 1013904223) >>> 0
}

export function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export interface ColumnAccumulator {
  name: string
  nonNullCount: number
  nullCount: number
  numericCount: number
  stringCount: number
  booleanCount: number
  allIntegers: boolean
  binaryOnly: boolean
  nonZeroCount: number
  sum: number
  min: number
  max: number
  reservoir: number[] | null
  seed: number
  valueCounts: Map<string, number> | null
  valueCountsTruncated: boolean
}

export function createAccumulator(
  name: string,
  trackReservoir: boolean,
  trackValueCounts: boolean,
  index: number
): ColumnAccumulator {
  return {
    name,
    nonNullCount: 0,
    nullCount: 0,
    numericCount: 0,
    stringCount: 0,
    booleanCount: 0,
    allIntegers: true,
    binaryOnly: true,
    nonZeroCount: 0,
    sum: 0,
    min: Number.POSITIVE_INFINITY,
    max: Number.NEGATIVE_INFINITY,
    reservoir: trackReservoir ? [] : null,
    seed: (0x9e3779b9 ^ (index + 1)) >>> 0,
    valueCounts: trackValueCounts ? new Map() : null,
    valueCountsTruncated: false
  }
}

export interface RetainedKeyBudget {
  remainingKeys: number
  remainingChars: number
}

export function updateAccumulator(
  acc: ColumnAccumulator,
  rawCell: string,
  mode: InspectDatasetMode,
  keyBudget: RetainedKeyBudget
): void {
  const trimmed = rawCell.trim()
  const lower = trimmed.toLowerCase()
  if (MISSING_TOKENS.has(lower)) {
    acc.nullCount += 1
    return
  }
  acc.nonNullCount += 1

  if (mode === 'value_counts') {
    if (!acc.valueCounts) return
    const prev = acc.valueCounts.get(trimmed)
    if (prev !== undefined) {
      acc.valueCounts.set(trimmed, prev + 1)
    } else if (
      trimmed.length <= MAX_VALUE_COUNT_KEY_CHARS &&
      keyBudget.remainingKeys > 0 &&
      trimmed.length <= keyBudget.remainingChars
    ) {
      acc.valueCounts.set(trimmed, 1)
      keyBudget.remainingKeys -= 1
      keyBudget.remainingChars -= trimmed.length
    } else {
      // Never conflate shortened labels; retained keys are still counted exactly.
      acc.valueCountsTruncated = true
    }
    return
  }

  if (lower === 'true' || lower === 'false') {
    acc.booleanCount += 1
    return
  }

  const num = parseFiniteDecimal(trimmed)
  if (num !== undefined) {
    acc.numericCount += 1
    if (!Number.isInteger(num)) acc.allIntegers = false
    if (mode === 'schema') return
    if (num !== 0 && num !== 1) acc.binaryOnly = false
    if (num !== 0) acc.nonZeroCount += 1
    acc.sum += num
    if (num < acc.min) acc.min = num
    if (num > acc.max) acc.max = num
    if (acc.reservoir) {
      if (acc.reservoir.length < RESERVOIR_CAPACITY) {
        acc.reservoir.push(num)
      } else {
        acc.seed = deterministicNextSeed(acc.seed)
        const slot = acc.seed % acc.numericCount
        if (slot < RESERVOIR_CAPACITY) acc.reservoir[slot] = num
      }
    }
  } else {
    acc.stringCount += 1
  }
}

export function inferColumnType(acc: ColumnAccumulator): InferredColumnType {
  if (acc.nonNullCount === 0) return 'empty'
  if (acc.booleanCount === acc.nonNullCount) return 'boolean'
  if (acc.numericCount === acc.nonNullCount) {
    return acc.allIntegers ? 'integer' : 'float'
  }
  return 'string'
}

export function inferValueDomainHint(acc: ColumnAccumulator): ValueDomainHint {
  if (acc.nonNullCount === 0) return 'empty'
  if (acc.stringCount > 0) return 'categorical'
  if (acc.booleanCount === acc.nonNullCount) return 'binary'
  if (acc.numericCount === acc.nonNullCount) {
    if (acc.binaryOnly && acc.min >= 0 && acc.max <= 1) return 'binary'
    if (acc.min < 0) return acc.allIntegers ? 'signed_integer' : 'signed_continuous'
    if (acc.allIntegers) return 'non_negative_integer'
    return 'non_negative_fractional'
  }
  return 'categorical'
}
