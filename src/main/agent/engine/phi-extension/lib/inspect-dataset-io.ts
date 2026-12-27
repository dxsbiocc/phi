import { lstatSync, realpathSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import { isPathInsideRoot } from '../../../../../shared/pathContainment'

import type {
  CompareIdsOptions,
  InspectDatasetDetails,
  InspectDatasetMode,
  InspectDatasetResult,
  OmicsBinarySummary,
  SafeDatasetPathResult,
  SafeDatasetPathSuccess
} from './inspect-dataset'

import {
  assertRecordWidth,
  assertUniqueHeaders,
  inferDelimiter,
  splitDelimitedLine,
  streamLogicalLines
} from './delimited-records'

export {
  assertRecordWidth,
  assertUniqueHeaders,
  inferDelimiter,
  parseFiniteDecimal,
  splitDelimitedLine,
  streamLogicalLines
} from './delimited-records'

export const MAX_OUTPUT_BYTES = 16 * 1024
export const MAX_ID_SET_SIZE = 250_000
export const MAX_ID_SET_CHARS = 8 * 1024 * 1024
export const MAX_ID_VALUE_CHARS = 4_096

const PARQUET_MAX_FOOTER_SCAN_BYTES = 512 * 1024
const HDF5_HEAD_SCAN_BYTES = 256 * 1024
const HDF5_TAIL_SCAN_BYTES = 128 * 1024

const HDF5_MAGIC = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a])
const PARQUET_MAGIC = Buffer.from('PAR1', 'ascii')
const ANNDATA_SLOT_PATTERNS = (
  ['obs', 'var', 'X', 'raw', 'layers', 'obsm', 'varm', 'obsp', 'uns'] as const
).map((slot) => [slot, new RegExp(`(?:^|[^A-Za-z0-9_])${slot}(?:$|[^A-Za-z0-9_])`)] as const)
function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 31 || code === 127) return true
  }
  return false
}

function withinLocalRoot(candidate: string, root: string): boolean {
  return isPathInsideRoot(root, candidate)
}

export function resolveSafeDatasetPath(cwd: string, rawPath: string): SafeDatasetPathResult {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { ok: false, reason: 'dataset path must be a non-empty string' }
  }
  if (hasControlCharacters(rawPath)) {
    return { ok: false, reason: 'dataset path contains invalid control characters' }
  }
  if (rawPath.split(/[\\/]+/).includes('..')) {
    return { ok: false, reason: 'path escapes project root (".." segment is forbidden)' }
  }

  let realRoot: string
  try {
    realRoot = realpathSync(resolve(cwd))
  } catch {
    return { ok: false, reason: 'project root directory does not exist or is unreadable' }
  }

  let candidateTarget: string
  if (isAbsolute(rawPath)) {
    const resolvedAbs = resolve(rawPath)
    const nominalRoot = resolve(cwd)
    if (!withinLocalRoot(resolvedAbs, realRoot) && !withinLocalRoot(resolvedAbs, nominalRoot)) {
      return { ok: false, reason: 'absolute path escapes project root' }
    }
    const relFromRoot = withinLocalRoot(resolvedAbs, realRoot)
      ? relative(realRoot, resolvedAbs)
      : relative(nominalRoot, resolvedAbs)
    if (relFromRoot.split(/[\\/]+/).includes('..')) {
      return { ok: false, reason: 'absolute path escapes project root' }
    }
    candidateTarget = resolve(realRoot, relFromRoot)
  } else {
    candidateTarget = resolve(realRoot, rawPath)
  }

  if (!withinLocalRoot(candidateTarget, realRoot)) {
    return { ok: false, reason: 'path escapes project root' }
  }

  let linkStats
  try {
    linkStats = lstatSync(candidateTarget)
  } catch {
    return { ok: false, reason: `file does not exist: ${rawPath}` }
  }
  if (linkStats.isDirectory()) {
    return { ok: false, reason: 'path points to a directory, expected a dataset file' }
  }

  let realTarget: string
  try {
    realTarget = realpathSync(candidateTarget)
  } catch {
    return { ok: false, reason: 'broken symbolic link or unreadable dataset path' }
  }
  if (!withinLocalRoot(realTarget, realRoot)) {
    return { ok: false, reason: 'symlink escapes project root' }
  }

  let targetStats
  try {
    targetStats = statSync(realTarget)
  } catch {
    return { ok: false, reason: 'dataset file is unreadable' }
  }
  if (!targetStats.isFile()) {
    return { ok: false, reason: 'not a regular file' }
  }

  const relDisplay = relative(realRoot, realTarget) || rawPath
  return {
    ok: true,
    realRoot,
    realPath: realTarget,
    displayPath: relDisplay.split(sep).join('/'),
    sizeBytes: targetStats.size
  }
}

/** Keep the computed JS number; decimal rounding can erase small scientific values. */
export function roundMetric(value: number): number {
  if (!Number.isFinite(value))
    throw new Error('Non-finite numeric summary; values exceed supported numeric range')
  return value
}

function stripEnsemblVersion(id: string): string {
  return id.replace(/^((?:ENS[A-Z]*[GTPR]|FBgn|WBVar)\d+)\.\d+$/i, '$1')
}

function normalizeSeparators(id: string): string {
  return id.replace(/[-_.]/g, '_').toLowerCase()
}

export function diagnoseIdMismatch(primaryIds: Set<string>, targetIds: Set<string>): string[] {
  const hints: string[] = []
  const strippedPrimary = new Set([...primaryIds].map(stripEnsemblVersion))
  const strippedTarget = new Set([...targetIds].map(stripEnsemblVersion))
  let strippedOverlap = 0
  for (const item of strippedPrimary) {
    if (strippedTarget.has(item)) strippedOverlap += 1
  }
  let rawOverlap = 0
  for (const item of primaryIds) {
    if (targetIds.has(item)) rawOverlap += 1
  }
  if (strippedOverlap > rawOverlap) {
    hints.push(
      `Ensembl version suffix mismatch detected: stripping ".version" increases overlap from ${rawOverlap} to ${strippedOverlap}.`
    )
  }

  const sepPrimary = new Set([...primaryIds].map(normalizeSeparators))
  const sepTarget = new Set([...targetIds].map(normalizeSeparators))
  let sepOverlap = 0
  for (const item of sepPrimary) {
    if (sepTarget.has(item)) sepOverlap += 1
  }
  if (sepOverlap > Math.max(rawOverlap, strippedOverlap)) {
    hints.push(
      `Delimiter or case mismatch detected ("-" vs "_" vs "." or casing): normalizing separators/case increases overlap to ${sepOverlap}.`
    )
  }
  return hints
}

export async function readTargetIds(
  cwd: string,
  compare: CompareIdsOptions,
  signal: AbortSignal
): Promise<
  | { ok: true; path: string; columnName: string; ids: Set<string>; truncated: boolean }
  | { ok: false; reason: string }
> {
  const resolved = resolveSafeDatasetPath(cwd, compare.path)
  if (!resolved.ok) return { ok: false, reason: `compareIdsWith: ${resolved.reason}` }
  const compressed = resolved.realPath.toLowerCase().endsWith('.gz')
  const ids = new Set<string>()
  let delimiter: ',' | '\t' = '\t'
  let colIdx = 0
  let columnName = compare.column ?? ''
  let headerWidth = 0
  let truncated = false
  let retainedChars = 0

  await streamLogicalLines(resolved.realPath, compressed, signal, (line, idx) => {
    if (idx === 0) {
      delimiter = inferDelimiter(resolved.realPath, line)
      const headers = splitDelimitedLine(line, delimiter).map((h) => h.trim())
      assertUniqueHeaders(headers)
      headerWidth = headers.length
      if (compare.column) {
        const found = headers.indexOf(compare.column)
        if (found < 0) {
          throw new Error(
            `Column "${compare.column}" not found in "${resolved.displayPath}" (available: ${headers.slice(0, 12).join(', ')})`
          )
        }
        colIdx = found
        columnName = headers[found]!
      } else {
        colIdx = 0
        columnName = headers[0] || 'column_0'
      }
      return true
    }
    const cells = splitDelimitedLine(line, delimiter)
    assertRecordWidth(cells, headerWidth, idx)
    const val = (cells[colIdx] ?? '').trim()
    if (val && !ids.has(val)) {
      if (
        ids.size >= MAX_ID_SET_SIZE ||
        val.length > MAX_ID_VALUE_CHARS ||
        retainedChars + val.length > MAX_ID_SET_CHARS
      ) {
        truncated = true
        return false
      }
      ids.add(val)
      retainedChars += val.length
    }
    return true
  })

  if (headerWidth === 0) return { ok: false, reason: 'comparison table is empty' }
  return { ok: true, path: resolved.displayPath, columnName, ids, truncated }
}

export function enforceOutputByteCap(text: string, maxBytes = MAX_OUTPUT_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '\n… [output truncated to 16 KiB; pass specific `columns` to narrow inspection]'
  const target = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let end = Math.min(text.length, target)
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > target) {
    end = Math.floor(end * 0.92)
  }
  const code = end > 0 ? text.charCodeAt(end - 1) : 0
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, end) + suffix
}

export function formatInspectOutput(details: InspectDatasetDetails): string {
  const lines: string[] = [
    `dataset: ${details.path} (mode=${details.mode}${details.sizeBytes !== undefined ? `, bytes=${details.sizeBytes}` : ''}${details.compressed ? ', gzip=true' : ''})`
  ]
  if (details.omics) {
    const o = details.omics
    lines.push(`format: ${o.format}`)
    if (o.heuristicMetadataOnly)
      lines.push(
        'WARNING: heuristic binary header/footer scan only; candidate names may include non-schema tokens or omit actual columns/groups. Matrix contents and full schema were not verified.'
      )
    if (o.footerBytes !== undefined) lines.push(`parquet_footer_bytes: ${o.footerBytes}`)
    if (o.hdf5SuperblockVersion !== undefined) {
      lines.push(`hdf5_superblock_version: ${o.hdf5SuperblockVersion}`)
    }
    if (o.detectedGroups?.length) {
      lines.push(`candidate_anndata_slots: ${o.detectedGroups.join(', ')}`)
    }
    if (o.columns?.length) {
      lines.push(`candidate_column_names (${o.columns.length}): ${o.columns.join(', ')}`)
    }
    return enforceOutputByteCap(lines.join('\n'))
  }

  lines.push(
    `rows: ${details.rowCount ?? 0}${details.truncatedByMaxRows ? ' (capped at maxRows)' : ''}, columns: ${details.columnCount ?? 0}, delimiter: ${details.delimiter === '\t' ? 'TAB' : 'COMMA'}`
  )

  if (details.truncatedByMaxRows)
    lines.push(
      'WARNING: partial scan only. Row count, sums, frequencies and all other statistics describe the scanned prefix; full-table totals are unknown.'
    )
  if (details.valueDomainNote) lines.push(details.valueDomainNote)

  if (details.missingColumns?.length) {
    lines.push(`missing_requested_columns: ${details.missingColumns.join(', ')}`)
  }

  if (details.schema) {
    lines.push('schema:')
    for (const col of details.schema) {
      lines.push(
        `  - ${col.name}: type=${col.inferredType}, non_null=${col.nonNullCount}, null=${col.nullCount} (${(col.nullRate * 100).toFixed(1)}%)`
      )
    }
    if (details.omittedColumnCount) {
      lines.push(
        `  ... (${details.omittedColumnCount} additional columns omitted; pass \`columns\` to inspect specific fields)`
      )
    }
    if (details.previewRows?.length) {
      lines.push(
        `preview_rows${details.previewColumns ? ` (columns=${JSON.stringify(details.previewColumns)})` : ''}:`
      )
      for (const row of details.previewRows) {
        lines.push(`  ${JSON.stringify(row)}`)
      }
    }
  }

  if (details.librarySizeSummary) {
    const lib = details.librarySizeSummary
    lines.push(
      `numeric_matrix_summary (${lib.totalNumericColumns} numeric columns; generic column sums, not necessarily library sizes): min_sum=${roundMetric(lib.minLibrarySize.sum)} (${lib.minLibrarySize.column}), median_sum=${roundMetric(lib.medianLibrarySize)}, mean_sum=${roundMetric(lib.meanLibrarySize)}, max_sum=${roundMetric(lib.maxLibrarySize.sum)} (${lib.maxLibrarySize.column})`
    )
  }

  if (details.columnStats) {
    lines.push('column_stats:')
    for (const st of details.columnStats) {
      const numericPart =
        st.sum !== null
          ? `, sum=${st.sum}, min=${st.min}, median=${st.median}${st.median_method === 'reservoir_sample' ? ` (approximate; reservoir n=${st.median_sample_size})` : st.median_method === 'not_computed' ? ' (not computed)' : ' (scanned values)'}, mean=${st.mean}, max=${st.max}`
          : ''
      lines.push(
        `  - ${st.column}: domain=${st.value_domain_hint}, count=${st.count}, null=${st.null_count}, non_zero=${st.non_zero_count}${numericPart}`
      )
    }
    if (details.omittedColumnCount) {
      lines.push(
        `  ... (${details.omittedColumnCount} additional columns omitted; pass \`columns\` to inspect specific samples/columns)`
      )
    }
  }

  if (details.valueCounts) {
    if (details.valueCounts.some((vc) => vc.uniqueCountTruncated))
      lines.push(
        'WARNING: category retention limits reached. Unique counts are lower bounds; counts for retained values remain exact over scanned rows.'
      )
    if (details.valueCounts.some((vc) => vc.topValuesOmittedCount))
      lines.push(
        'WARNING: some requested top values are omitted by the structured output budget; narrow columns or topK.'
      )
    lines.push('value_counts:')
    for (const vc of details.valueCounts) {
      const top = vc.topValues
        .map((entry) => `${JSON.stringify(entry.value)}:${entry.count}`)
        .join(', ')
      lines.push(
        `  - ${vc.column} (unique=${vc.uniqueCount}${vc.uniqueCountTruncated ? ' + (capped; top values among retained keys only)' : ''}, null=${vc.nullCount}): ${top}${vc.topValuesOmittedCount ? `; ${vc.topValuesOmittedCount} requested top values omitted by output budget` : ''}`
      )
    }
    if (details.omittedColumnCount)
      lines.push(
        `  ... (${details.omittedColumnCount} additional columns omitted; pass columns to inspect specific fields)`
      )
  }

  if (details.idComparison) {
    const cmp = details.idComparison
    lines.push(
      `id_comparison (primary=${cmp.primarySource} [${cmp.primaryCount}] vs ${cmp.targetPath}:${cmp.targetColumn} [${cmp.targetCount}]): overlap=${cmp.overlapCount}`
    )
    if (!cmp.comparisonComplete)
      lines.push(
        `  WARNING: incomplete ID comparison (primaryTruncated=${cmp.primaryTruncated}, targetTruncated=${cmp.targetTruncated}); counts are observed lower bounds; no complete alignment or mismatch diagnosis.`
      )
    if (cmp.excludedPrimaryHeader !== undefined)
      lines.push(
        `  first header excluded heuristically as a row-identifier column: ${JSON.stringify(cmp.excludedPrimaryHeader)}; confirm its role.`
      )
    if (cmp.unmatchedPrimarySample.length) {
      lines.push(`  unmatched_primary_examples: ${cmp.unmatchedPrimarySample.join(', ')}`)
    }
    if (cmp.unmatchedTargetSample.length) {
      lines.push(`  unmatched_target_examples: ${cmp.unmatchedTargetSample.join(', ')}`)
    }
    for (const diag of cmp.diagnostics) {
      lines.push(`  diagnosis: ${diag}`)
    }
  }

  return enforceOutputByteCap(lines.join('\n'))
}

export async function inspectParquetFile(
  safePath: SafeDatasetPathSuccess,
  mode: InspectDatasetMode
): Promise<InspectDatasetResult> {
  if (safePath.sizeBytes < 12) {
    return {
      text: `Invalid Parquet file "${safePath.displayPath}": file size (${safePath.sizeBytes} bytes) is smaller than Parquet header/footer.`,
      details: { ok: false, path: safePath.displayPath, mode, error: 'invalid parquet size' },
      isError: true
    }
  }
  const fh = await open(safePath.realPath, 'r')
  try {
    const head = Buffer.alloc(4)
    await fh.read(head, 0, 4, 0)
    const tail = Buffer.alloc(8)
    await fh.read(tail, 0, 8, safePath.sizeBytes - 8)
    if (!head.equals(PARQUET_MAGIC) || !tail.subarray(4, 8).equals(PARQUET_MAGIC)) {
      return {
        text: `Invalid Parquet file "${safePath.displayPath}": missing PAR1 magic header or footer.`,
        details: { ok: false, path: safePath.displayPath, mode, error: 'missing PAR1 magic' },
        isError: true
      }
    }
    const footerLen = tail.readUInt32LE(0)
    if (footerLen === 0 || footerLen > safePath.sizeBytes - 12) {
      return {
        text: `Invalid Parquet file "${safePath.displayPath}": reported footer size is inconsistent with file size.`,
        details: {
          ok: false,
          path: safePath.displayPath,
          mode,
          error: 'invalid parquet footer length'
        },
        isError: true
      }
    }
    const readLen = Math.min(footerLen, PARQUET_MAX_FOOTER_SCAN_BYTES, safePath.sizeBytes - 12)
    const footerStart = Math.max(4, safePath.sizeBytes - 8 - readLen)
    const footerBuf = Buffer.alloc(Math.max(0, readLen))
    if (readLen > 0) {
      await fh.read(footerBuf, 0, readLen, footerStart)
    }
    const rawTokens = footerBuf.toString('latin1').match(/[A-Za-z_][A-Za-z0-9_.-]{1,63}/g) ?? []
    const ignored = new Set(['schema', 'root', 'parquet', 'list', 'element', 'key_value'])
    const columns = [
      ...new Set(
        rawTokens.filter((tok) => !ignored.has(tok.toLowerCase()) && !tok.startsWith('parquet-'))
      )
    ].slice(0, 80)

    const omics: OmicsBinarySummary = {
      format: 'parquet',
      heuristicMetadataOnly: true,
      sizeBytes: safePath.sizeBytes,
      footerBytes: footerLen,
      columns
    }
    const details: InspectDatasetDetails = {
      ok: true,
      path: safePath.displayPath,
      mode: 'omics_summary',
      scanComplete: false,
      sizeBytes: safePath.sizeBytes,
      omics
    }
    return {
      text: formatInspectOutput(details),
      details,
      isError: false
    }
  } finally {
    await fh.close()
  }
}

export async function inspectHdf5File(
  safePath: SafeDatasetPathSuccess,
  mode: InspectDatasetMode
): Promise<InspectDatasetResult> {
  if (safePath.sizeBytes < 8) {
    return {
      text: `Invalid HDF5/AnnData file "${safePath.displayPath}": file is too small (${safePath.sizeBytes} bytes).`,
      details: { ok: false, path: safePath.displayPath, mode, error: 'invalid hdf5 size' },
      isError: true
    }
  }
  const fh = await open(safePath.realPath, 'r')
  try {
    const headLen = Math.min(safePath.sizeBytes, HDF5_HEAD_SCAN_BYTES)
    const headBuf = Buffer.alloc(headLen)
    await fh.read(headBuf, 0, headLen, 0)
    if (!headBuf.subarray(0, 8).equals(HDF5_MAGIC)) {
      return {
        text: `Invalid HDF5/AnnData file "${safePath.displayPath}": missing HDF5 superblock signature.`,
        details: { ok: false, path: safePath.displayPath, mode, error: 'missing HDF5 signature' },
        isError: true
      }
    }
    const superblockVersion = headBuf.length > 8 ? headBuf[8] : undefined
    let scanText = headBuf.toString('latin1')
    if (safePath.sizeBytes > headLen) {
      const tailLen = Math.min(HDF5_TAIL_SCAN_BYTES, safePath.sizeBytes - headLen)
      const tailBuf = Buffer.alloc(tailLen)
      await fh.read(tailBuf, 0, tailLen, safePath.sizeBytes - tailLen)
      scanText += '\0' + tailBuf.toString('latin1')
    }
    const detectedGroups = ANNDATA_SLOT_PATTERNS.filter(([, re]) => re.test(scanText)).map(
      ([slot]) => slot
    )
    const omics: OmicsBinarySummary = {
      format: 'hdf5',
      heuristicMetadataOnly: true,
      sizeBytes: safePath.sizeBytes,
      ...(superblockVersion !== undefined ? { hdf5SuperblockVersion: superblockVersion } : {}),
      detectedGroups: [...detectedGroups]
    }
    const details: InspectDatasetDetails = {
      ok: true,
      path: safePath.displayPath,
      mode: 'omics_summary',
      scanComplete: false,
      sizeBytes: safePath.sizeBytes,
      omics
    }
    return {
      text: formatInspectOutput(details),
      details,
      isError: false
    }
  } finally {
    await fh.close()
  }
}
