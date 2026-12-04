import {
  MAX_ID_SET_SIZE,
  MAX_ID_SET_CHARS,
  MAX_ID_VALUE_CHARS,
  MAX_OUTPUT_BYTES,
  assertRecordWidth,
  assertUniqueHeaders,
  diagnoseIdMismatch,
  enforceOutputByteCap,
  formatInspectOutput,
  inferDelimiter,
  inspectHdf5File,
  inspectParquetFile,
  readTargetIds,
  resolveSafeDatasetPath,
  roundMetric,
  splitDelimitedLine,
  streamLogicalLines
} from './inspect-dataset-io'
import {
  MAX_VALUE_COUNTS_RETAINED_CHARS,
  MAX_VALUE_COUNTS_UNIQUE_KEYS,
  RESERVOIR_CAPACITY,
  computeMedian,
  createAccumulator,
  inferColumnType,
  inferValueDomainHint,
  updateAccumulator,
  type ColumnAccumulator,
  type RetainedKeyBudget
} from './inspect-dataset-accumulator'

export { MAX_OUTPUT_BYTES, enforceOutputByteCap, resolveSafeDatasetPath, splitDelimitedLine }

export const DEFAULT_INSPECT_TIMEOUT_MS = 15_000
export const MAX_INSPECT_TIMEOUT_MS = 60_000
export const DEFAULT_MAX_ROWS = 500_000
export const MAX_ALLOWED_ROWS = 5_000_000
export const DEFAULT_TOP_K = 20
export const MAX_TOP_K = 100
export { RESERVOIR_CAPACITY, MAX_VALUE_COUNTS_UNIQUE_KEYS, MAX_VALUE_COUNTS_RETAINED_CHARS }
export const MAX_REQUESTED_COLUMNS = 100

const WIDE_NUMERIC_COLUMN_THRESHOLD = 40
const WIDE_DISPLAY_COLUMN_LIMIT = 30
const SCHEMA_DISPLAY_COLUMN_LIMIT = 60
const PREVIEW_ROW_LIMIT = 5
const PREVIEW_COLUMN_LIMIT = 12
const PREVIEW_CELL_MAX_CHARS = 36
const MAX_VALUE_COUNT_OUTPUT_ITEMS = 1_200
const MAX_VALUE_COUNT_OUTPUT_CHARS = 64 * 1024
const MAX_INSPECT_COLUMNS = 50_000
const MAX_HEADER_VALUE_CHARS = 4_096

export type InspectDatasetMode = 'schema' | 'column_stats' | 'value_counts' | 'omics_summary'
export type InferredColumnType = 'integer' | 'float' | 'boolean' | 'string' | 'empty'
export type ValueDomainHint =
  | 'non_negative_integer'
  | 'non_negative_fractional'
  | 'signed_integer'
  | 'signed_continuous'
  | 'empty'
  | 'binary'
  | 'categorical'

export interface CompareIdsOptions {
  path: string
  column?: string
  primarySource?: 'columns' | 'first_column'
}

export interface InspectDatasetOptions {
  cwd: string
  path: string
  mode?: InspectDatasetMode
  columns?: string[]
  delimiter?: ',' | '\t'
  topK?: number
  maxRows?: number
  timeoutMs?: number
  signal?: AbortSignal
  compareIdsWith?: CompareIdsOptions
}

export interface SafeDatasetPathSuccess {
  ok: true
  realRoot: string
  realPath: string
  displayPath: string
  sizeBytes: number
}

export type SafeDatasetPathResult = SafeDatasetPathSuccess | { ok: false; reason: string }

export interface ColumnSchemaSummary {
  name: string
  inferredType: InferredColumnType
  nonNullCount: number
  nullCount: number
  nullRate: number
}

export interface ColumnStatsSummary {
  column: string
  count: number
  null_count: number
  non_zero_count: number | null
  sum: number | null
  min: number | null
  max: number | null
  mean: number | null
  median: number | null
  median_method: 'exact_scanned_values' | 'reservoir_sample' | 'not_computed'
  median_sample_size: number
  value_domain_hint: ValueDomainHint
}

export interface LibrarySizeEntry {
  column: string
  sum: number
  non_zero_count: number
  min: number
  max: number
}

export interface LibrarySizeSummary {
  totalNumericColumns: number
  minLibrarySize: LibrarySizeEntry
  maxLibrarySize: LibrarySizeEntry
  meanLibrarySize: number
  medianLibrarySize: number
}

export interface ValueCountEntry {
  value: string
  count: number
  rate: number
}

export interface ColumnValueCountsSummary {
  column: string
  totalRows: number
  nullCount: number
  uniqueCount: number
  uniqueCountTruncated: boolean
  topValuesOmittedCount?: number
  topValues: ValueCountEntry[]
}

export interface IdComparisonSummary {
  primarySource: 'columns' | 'first_column'
  targetPath: string
  targetColumn: string
  primaryCount: number
  targetCount: number
  overlapCount: number
  comparisonComplete: boolean
  primaryTruncated: boolean
  targetTruncated: boolean
  excludedPrimaryHeader?: string
  unmatchedPrimarySample: string[]
  unmatchedTargetSample: string[]
  diagnostics: string[]
}

export interface OmicsBinarySummary {
  format: 'parquet' | 'hdf5' | 'r_serialized_blocked'
  sizeBytes: number
  footerBytes?: number
  heuristicMetadataOnly?: true
  columns?: string[]
  hdf5SuperblockVersion?: number
  detectedGroups?: string[]
}

export interface InspectDatasetDetails {
  ok: boolean
  path: string
  mode: InspectDatasetMode
  sizeBytes?: number
  compressed?: boolean
  delimiter?: string
  rowCount?: number
  scanComplete?: boolean
  truncatedByMaxRows?: boolean
  valueDomainNote?: string
  columnCount?: number
  schema?: ColumnSchemaSummary[]
  omittedColumnCount?: number
  previewRows?: string[][]
  previewColumns?: string[]
  columnStats?: ColumnStatsSummary[]
  librarySizeSummary?: LibrarySizeSummary
  missingColumns?: string[]
  valueCounts?: ColumnValueCountsSummary[]
  idComparison?: IdComparisonSummary
  omics?: OmicsBinarySummary
  error?: string
}

export interface InspectDatasetResult {
  text: string
  details: InspectDatasetDetails
  isError: boolean
}

export async function runInspectDataset(
  options: InspectDatasetOptions
): Promise<InspectDatasetResult> {
  const mode: InspectDatasetMode = options.mode ?? 'schema'
  const safePath = resolveSafeDatasetPath(options.cwd, options.path)
  if (!safePath.ok) {
    return {
      text: `inspect_dataset rejected "${options.path}": ${safePath.reason}`,
      details: { ok: false, path: options.path, mode, error: safePath.reason },
      isError: true
    }
  }

  const lowerPath = safePath.realPath.toLowerCase()
  if (lowerPath.endsWith('.rds') || lowerPath.endsWith('.rda') || lowerPath.endsWith('.rdata')) {
    const msg =
      `inspect_dataset refused to deserialize R binary object "${safePath.displayPath}" in read-only mode ` +
      '(arbitrary R object deserialization is unsafe and memory-unbounded). Use an explicit `access: "write"` plan step in a managed R environment if R object conversion is required.'
    return {
      text: msg,
      details: {
        ok: false,
        path: safePath.displayPath,
        mode: 'omics_summary',
        sizeBytes: safePath.sizeBytes,
        omics: { format: 'r_serialized_blocked', sizeBytes: safePath.sizeBytes },
        error: msg
      },
      isError: true
    }
  }

  if (lowerPath.endsWith('.parquet')) {
    return inspectParquetFile(safePath, mode)
  }
  if (lowerPath.endsWith('.h5ad') || lowerPath.endsWith('.h5') || lowerPath.endsWith('.hdf5')) {
    return inspectHdf5File(safePath, mode)
  }

  const timeoutMs = Math.min(
    MAX_INSPECT_TIMEOUT_MS,
    Math.max(50, Math.floor(options.timeoutMs ?? DEFAULT_INSPECT_TIMEOUT_MS))
  )
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(options.signal?.reason ?? new Error('Aborted'))
  if (options.signal) {
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`Dataset inspection timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()

  try {
    const compressed = lowerPath.endsWith('.gz')
    const maxRows = Math.min(
      MAX_ALLOWED_ROWS,
      Math.max(1, Math.floor(options.maxRows ?? DEFAULT_MAX_ROWS))
    )
    const topK = Math.min(MAX_TOP_K, Math.max(1, Math.floor(options.topK ?? DEFAULT_TOP_K)))
    if (options.columns && options.columns.length > MAX_REQUESTED_COLUMNS) {
      throw new Error(`At most ${MAX_REQUESTED_COLUMNS} columns may be requested per inspection`)
    }
    const requestedCols = options.columns?.length ? new Set(options.columns) : null
    const keyBudget: RetainedKeyBudget = {
      remainingKeys: MAX_VALUE_COUNTS_UNIQUE_KEYS,
      remainingChars: MAX_VALUE_COUNTS_RETAINED_CHARS
    }

    let delimiter: ',' | '\t' = options.delimiter ?? ','
    let headers: string[] = []
    let accumulators: ColumnAccumulator[] = []
    let activeIndices: number[] = []
    let selectedColumnCount = 0
    let rowCount = 0
    let truncatedByMaxRows = false
    let primaryIdLimitExceeded = false
    let primaryIdChars = 0
    const previewRows: string[][] = []
    const primaryFirstColIds =
      options.compareIdsWith?.primarySource === 'first_column' ? new Set<string>() : null

    await streamLogicalLines(safePath.realPath, compressed, controller.signal, (line, idx) => {
      if (idx === 0) {
        delimiter = inferDelimiter(safePath.realPath, line, options.delimiter)
        headers = splitDelimitedLine(line, delimiter).map((col, cIdx) => {
          const cleaned = col.trim()
          return cleaned || `column_${cIdx}`
        })
        if (headers.length > MAX_INSPECT_COLUMNS) {
          throw new Error(`Table exceeds the ${MAX_INSPECT_COLUMNS}-column inspection limit`)
        }
        if (headers.some((header) => header.length > MAX_HEADER_VALUE_CHARS)) {
          throw new Error(
            `A table header exceeds the ${MAX_HEADER_VALUE_CHARS}-character inspection limit`
          )
        }
        assertUniqueHeaders(headers)
        const isWide = headers.length > WIDE_NUMERIC_COLUMN_THRESHOLD
        const selectedIndices = headers
          .map((name, index) => ({ name, index }))
          .filter(({ name }) => !requestedCols || requestedCols.has(name))
          .map(({ index }) => index)
        selectedColumnCount = selectedIndices.length
        // Schema/counts expose only selected summaries. Do not parse numeric cells
        // for undisplayed columns; record-width validation still covers every row.
        // In column_stats, all unfiltered numeric columns support the matrix-wide
        // sum summary, so retain those counters even if individual rows are omitted.
        activeIndices =
          mode === 'schema'
            ? selectedIndices.slice(0, SCHEMA_DISPLAY_COLUMN_LIMIT)
            : mode === 'value_counts' && !requestedCols
              ? selectedIndices.slice(0, PREVIEW_COLUMN_LIMIT)
              : selectedIndices
        if (mode === 'omics_summary') activeIndices = []
        accumulators = activeIndices.map((colIdx) => {
          const trackReservoir =
            mode === 'column_stats' &&
            (!isWide || requestedCols !== null || colIdx < WIDE_DISPLAY_COLUMN_LIMIT)
          return createAccumulator(
            headers[colIdx]!,
            trackReservoir,
            mode === 'value_counts',
            colIdx
          )
        })
        return true
      }

      if (rowCount >= maxRows) {
        truncatedByMaxRows = true
        return false
      }

      const cells = splitDelimitedLine(line, delimiter)
      // Do not guess omitted row-name headers or shift irregular rows: ambiguous
      // shape would assign scientific statistics to the wrong columns.
      assertRecordWidth(cells, headers.length, idx)

      rowCount += 1

      if (mode === 'schema' && previewRows.length < PREVIEW_ROW_LIMIT) {
        previewRows.push(
          cells
            .slice(0, PREVIEW_COLUMN_LIMIT)
            .map((val) =>
              val.length > PREVIEW_CELL_MAX_CHARS ? `${val.slice(0, PREVIEW_CELL_MAX_CHARS)}…` : val
            )
        )
      }

      if (primaryFirstColIds) {
        const idVal = (cells[0] ?? '').trim()
        if (idVal && !primaryFirstColIds.has(idVal)) {
          if (
            primaryFirstColIds.size < MAX_ID_SET_SIZE &&
            idVal.length <= MAX_ID_VALUE_CHARS &&
            primaryIdChars + idVal.length <= MAX_ID_SET_CHARS
          ) {
            primaryFirstColIds.add(idVal)
            primaryIdChars += idVal.length
          } else primaryIdLimitExceeded = true
        }
      }

      for (let i = 0; i < activeIndices.length; i += 1) {
        updateAccumulator(accumulators[i]!, cells[activeIndices[i]!]!, mode, keyBudget)
      }
      return true
    })

    if (headers.length === 0) throw new Error('Dataset table is empty')
    const headerSet = new Set(headers)
    const missingColumns = options.columns?.filter((col) => !headerSet.has(col))
    const details: InspectDatasetDetails = {
      ok: true,
      path: safePath.displayPath,
      mode,
      sizeBytes: safePath.sizeBytes,
      compressed,
      delimiter,
      rowCount,
      scanComplete: !truncatedByMaxRows,
      ...(truncatedByMaxRows ? { truncatedByMaxRows: true } : {}),
      columnCount: headers.length,
      ...(missingColumns?.length ? { missingColumns } : {})
    }

    if (mode === 'schema') {
      details.schema = accumulators.map((acc) => ({
        name: acc.name,
        inferredType: inferColumnType(acc),
        nonNullCount: acc.nonNullCount,
        nullCount: acc.nullCount,
        nullRate: rowCount > 0 ? acc.nullCount / rowCount : 0
      }))
      if (selectedColumnCount > accumulators.length) {
        details.omittedColumnCount = selectedColumnCount - accumulators.length
      }
      details.previewRows = previewRows
      details.previewColumns = headers.slice(0, PREVIEW_COLUMN_LIMIT)
    } else if (mode === 'column_stats') {
      details.valueDomainNote =
        'Observed numeric properties only; raw counts, TPM, FPKM, normalized or transformed data cannot be established from value domains or column sums alone. Numeric summaries use floating-point arithmetic and cover scanned rows only.'
      const numericEntries: LibrarySizeEntry[] = accumulators
        .filter((acc) => acc.nonNullCount > 0 && acc.numericCount === acc.nonNullCount)
        .map((acc) => ({
          column: acc.name,
          sum: roundMetric(acc.sum),
          non_zero_count: acc.nonZeroCount,
          min: roundMetric(acc.min),
          max: roundMetric(acc.max)
        }))

      if (numericEntries.length >= 2) {
        const bySum = [...numericEntries].sort((a, b) => a.sum - b.sum)
        const totalSum = bySum.reduce((acc, item) => acc + item.sum, 0)
        const medianLib = computeMedian(bySum.map((item) => item.sum)) ?? 0
        details.librarySizeSummary = {
          totalNumericColumns: bySum.length,
          minLibrarySize: bySum[0]!,
          maxLibrarySize: bySum[bySum.length - 1]!,
          meanLibrarySize: roundMetric(totalSum / bySum.length),
          medianLibrarySize: roundMetric(medianLib)
        }
      }

      const displayLimit = requestedCols ? accumulators.length : WIDE_DISPLAY_COLUMN_LIMIT
      const shown = accumulators.slice(0, displayLimit)
      details.columnStats = shown.map((acc) => {
        const isNum = acc.nonNullCount > 0 && acc.numericCount === acc.nonNullCount
        const medianVal = isNum && acc.reservoir ? computeMedian(acc.reservoir) : null
        return {
          column: acc.name,
          count: acc.nonNullCount,
          null_count: acc.nullCount,
          non_zero_count: isNum ? acc.nonZeroCount : null,
          sum: isNum ? roundMetric(acc.sum) : null,
          min: isNum ? roundMetric(acc.min) : null,
          max: isNum ? roundMetric(acc.max) : null,
          mean: isNum ? roundMetric(acc.sum / acc.numericCount) : null,
          median: medianVal !== null ? roundMetric(medianVal) : null,
          median_method:
            medianVal === null
              ? 'not_computed'
              : acc.numericCount > RESERVOIR_CAPACITY
                ? 'reservoir_sample'
                : 'exact_scanned_values',
          median_sample_size: medianVal !== null ? acc.reservoir!.length : 0,
          value_domain_hint: inferValueDomainHint(acc)
        }
      })
      if (selectedColumnCount > shown.length) {
        details.omittedColumnCount = selectedColumnCount - shown.length
      }
    } else if (mode === 'value_counts') {
      if (selectedColumnCount > accumulators.length) {
        details.omittedColumnCount = selectedColumnCount - accumulators.length
      }
      // Bound structured details as well as rendered text. Otherwise many columns
      // with long retained labels can allocate far more than the 16 KiB text cap.
      let remainingItems = MAX_VALUE_COUNT_OUTPUT_ITEMS
      let remainingChars = MAX_VALUE_COUNT_OUTPUT_CHARS
      details.valueCounts = accumulators.map((acc) => {
        const desiredTopCount = Math.min(topK, acc.valueCounts?.size ?? 0)
        const entries: ValueCountEntry[] = []
        if (remainingItems > 0 && remainingChars > 0) {
          const ranked = [...(acc.valueCounts?.entries() ?? [])]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, desiredTopCount)
          for (const [value, count] of ranked) {
            if (remainingItems === 0 || value.length > remainingChars) break
            entries.push({
              value,
              count,
              rate: rowCount > 0 ? Number((count / rowCount).toFixed(4)) : 0
            })
            remainingItems -= 1
            remainingChars -= value.length
          }
        }
        const topValuesOmittedCount = desiredTopCount - entries.length
        return {
          column: acc.name,
          totalRows: rowCount,
          nullCount: acc.nullCount,
          uniqueCount: acc.valueCounts?.size ?? 0,
          uniqueCountTruncated: acc.valueCountsTruncated,
          ...(topValuesOmittedCount > 0 ? { topValuesOmittedCount } : {}),
          topValues: entries
        }
      })
    }

    if (options.compareIdsWith) {
      const target = await readTargetIds(options.cwd, options.compareIdsWith, controller.signal)
      if (!target.ok) {
        return {
          text: `inspect_dataset failed on compareIdsWith: ${target.reason}`,
          details: { ...details, ok: false, error: target.reason },
          isError: true
        }
      }
      const primarySource = options.compareIdsWith.primarySource ?? 'columns'
      const primaryTruncated =
        primarySource === 'first_column' && (primaryIdLimitExceeded || truncatedByMaxRows)
      const comparisonComplete = !primaryTruncated && !target.truncated
      const excludedPrimaryHeader =
        primarySource === 'columns' && headers.length > 1 && !target.ids.has(headers[0]!)
          ? headers[0]
          : undefined
      const primaryIds =
        primarySource === 'first_column'
          ? (primaryFirstColIds ?? new Set<string>())
          : new Set(excludedPrimaryHeader !== undefined ? headers.slice(1) : headers)
      let overlapCount = 0
      const unmatchedPrimary: string[] = []
      for (const id of primaryIds) {
        if (target.ids.has(id)) overlapCount += 1
        else if (unmatchedPrimary.length < 5) unmatchedPrimary.push(id)
      }
      const unmatchedTarget: string[] = []
      for (const id of target.ids) {
        if (!primaryIds.has(id) && unmatchedTarget.length < 5) unmatchedTarget.push(id)
      }
      details.idComparison = {
        primarySource,
        targetPath: target.path,
        targetColumn: target.columnName,
        primaryCount: primaryIds.size,
        targetCount: target.ids.size,
        overlapCount,
        comparisonComplete,
        primaryTruncated,
        targetTruncated: target.truncated,
        ...(excludedPrimaryHeader !== undefined ? { excludedPrimaryHeader } : {}),
        unmatchedPrimarySample: target.truncated ? [] : unmatchedPrimary,
        unmatchedTargetSample: primaryTruncated ? [] : unmatchedTarget,
        diagnostics:
          comparisonComplete && overlapCount < Math.min(primaryIds.size, target.ids.size)
            ? diagnoseIdMismatch(primaryIds, target.ids)
            : []
      }
    }

    return {
      text: formatInspectOutput(details),
      details,
      isError: false
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      text: `inspect_dataset failed on "${safePath.displayPath}": ${message}`,
      details: { ok: false, path: safePath.displayPath, mode, error: message },
      isError: true
    }
  } finally {
    clearTimeout(timer)
    if (options.signal) options.signal.removeEventListener('abort', onAbort)
  }
}
