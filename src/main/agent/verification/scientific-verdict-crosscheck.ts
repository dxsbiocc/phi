import {
  closeSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type Stats
} from 'node:fs'
import { isAbsolute, posix, resolve } from 'node:path'

import { isRecord } from '../../../shared/guards'
import { isPathInsideRoot } from '../../../shared/pathContainment'
import type { PlanSpec, PlanStep, ScientificKeyMetricRecord } from '../../../shared/planRunTypes'
import { extractStructuredScientificPayload } from '../agents/research-handoff'
import {
  assertRecordWidth,
  assertUniqueHeaders,
  inferDelimiter,
  parseFiniteDecimal,
  parseLogicalLines,
  splitDelimitedLine,
  streamLogicalLines
} from '../engine/phi-extension/lib/delimited-records'
import { MAX_REMOTE_LOG_RAW_BYTES, readRemoteFileChunk } from '../wrappers/remote-ssh-log'
import { shellQuote, type RemoteSshSession } from '../wrappers/remote-ssh-session'

const MAX_METRIC_SOURCE_BYTES = 1024 * 1024 // 1 MiB bounded snapshot for remote/JSON
const MAX_METRIC_SCAN_MS = 60_000

export interface BoundedFileSnapshot {
  ok: true
  text: string
  truncated: boolean
  localRealPath?: string
}

export type MetricSourceReadResult = BoundedFileSnapshot | { ok: false; reason: string }
export type MetricSourceReader = (relPath: string) => Promise<MetricSourceReadResult>

function withinLocalRoot(candidate: string, root: string): boolean {
  return isPathInsideRoot(root, candidate)
}

function decodeSnapshotUtf8(buf: Buffer, truncated: boolean): string {
  if (!truncated) return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  // Trim up to 3 trailing continuation/lead bytes if 1 MiB sliced mid-codepoint.
  for (let trim = 0; trim <= 3 && trim <= buf.byteLength; trim += 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(
        buf.subarray(0, buf.byteLength - trim)
      )
    } catch {
      continue
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buf)
}

export function createLocalMetricSourceReader(rootDir: string): MetricSourceReader {
  return async (relPath: string): Promise<MetricSourceReadResult> => {
    if (isAbsolute(relPath) || relPath.split(/[\\/]+/).includes('..')) {
      return { ok: false, reason: 'path escapes project root' }
    }
    try {
      const realRoot = realpathSync(resolve(rootDir))
      const target = resolve(realRoot, relPath)
      if (!withinLocalRoot(target, realRoot)) {
        return { ok: false, reason: 'path escapes project root' }
      }
      const stats = lstatSync(target)
      if (!stats.isFile()) return { ok: false, reason: 'not a regular file' }
      const realTarget = realpathSync(target)
      if (!withinLocalRoot(realTarget, realRoot)) {
        return { ok: false, reason: 'symlink escapes project root' }
      }
      // Local tables are streamed once for all reported metrics; avoid reading a
      // redundant 1 MiB text snapshot first (including small tables).
      if (isTabularSourcePath(relPath.toLowerCase())) {
        return { ok: true, text: '', truncated: true, localRealPath: realTarget }
      }
      const toRead = Math.min(stats.size, MAX_METRIC_SOURCE_BYTES)
      const buf = Buffer.alloc(toRead)
      const fd = openSync(realTarget, 'r')
      let bytesRead = 0
      try {
        bytesRead = readSync(fd, buf, 0, toRead, 0)
      } finally {
        closeSync(fd)
      }
      if (!sameFileVersion(stats, statSync(realTarget))) {
        return {
          ok: false,
          reason: 'source changed while reading; repeat verification after output is stable'
        }
      }
      const truncated = stats.size > MAX_METRIC_SOURCE_BYTES || bytesRead !== toRead
      const text = decodeSnapshotUtf8(buf.subarray(0, bytesRead), truncated)
      return { ok: true, text, truncated, localRealPath: realTarget }
    } catch {
      return { ok: false, reason: 'source file does not exist or is unreadable' }
    }
  }
}

export function createRemoteMetricSourceReader(
  session: RemoteSshSession,
  remoteRootDir: string
): MetricSourceReader {
  return async (relPath: string): Promise<MetricSourceReadResult> => {
    if (relPath.startsWith('/') || relPath.split(/[\\/]+/).includes('..')) {
      return { ok: false, reason: 'path escapes remote project root' }
    }
    const cleanRoot = posix.resolve(remoteRootDir)
    const remotePath = posix.resolve(cleanRoot, relPath)
    const check = await session.exec(
      [
        `root_real=$(realpath ${shellQuote(cleanRoot)} 2>/dev/null) || exit 20`,
        `target_real=$(realpath ${shellQuote(remotePath)} 2>/dev/null) || exit 21`,
        `case "$target_real" in "$root_real"|"$root_real"/*) ;; *) exit 22 ;; esac`,
        `if [ ! -f "$target_real" ]; then exit 23; fi`,
        `printf '%s' "$target_real"`
      ].join('\n')
    )
    if (check.code !== 0) {
      return { ok: false, reason: 'remote source file does not exist or escapes project root' }
    }
    const realTarget = check.stdout.trim()
    const chunks: Buffer[] = []
    let offset = 0
    let totalSize: number | undefined
    let identity: string | undefined
    while (offset < MAX_METRIC_SOURCE_BYTES && (totalSize === undefined || offset < totalSize)) {
      const limit = Math.min(MAX_REMOTE_LOG_RAW_BYTES, MAX_METRIC_SOURCE_BYTES - offset)
      const chunk = await readRemoteFileChunk(session, realTarget, {
        offset,
        maxBytes: limit,
        ...(identity ? { identity } : {})
      })
      if (chunk.missing) return { ok: false, reason: 'remote source file missing' }
      if (
        chunk.reset ||
        (totalSize !== undefined && chunk.size !== totalSize) ||
        (identity !== undefined && chunk.identity !== identity) ||
        chunk.startOffset !== offset ||
        chunk.nextOffset !== offset + chunk.bytes.byteLength ||
        chunk.nextOffset > chunk.size
      ) {
        return {
          ok: false,
          reason: 'remote source changed while reading; repeat verification after output is stable'
        }
      }
      totalSize = chunk.size
      identity = chunk.identity
      if (chunk.bytes.byteLength === 0) break
      chunks.push(chunk.bytes)
      offset = chunk.nextOffset
    }
    const combined = Buffer.concat(chunks)
    const truncated = totalSize === undefined || combined.byteLength !== totalSize
    const text = decodeSnapshotUtf8(combined, truncated)
    return { ok: true, text, truncated }
  }
}

function sameFileVersion(before: Stats, after: Stats): boolean {
  return (
    before.isFile() &&
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  )
}

function numbersMatch(claimed: number, actual: number): boolean {
  const diff = Math.abs(claimed - actual)
  const scale = Math.abs(actual)
  // Absolute tolerance of 1e-4 around zero can falsely validate tiny p-values as zero.
  // Integer-valued claims (including counts) must match exactly.
  if (Number.isInteger(claimed) && Number.isInteger(actual))
    return Number.isSafeInteger(claimed) && Number.isSafeInteger(actual) && claimed === actual
  return diff <= 1e-4 * scale
}

function lookupJsonNumber(root: unknown, dotPath: string): number | undefined {
  let current: unknown = root
  for (const segment of dotPath.split('.')) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined
    current = current[segment]
  }
  return typeof current === 'number' && Number.isFinite(current) ? current : undefined
}

type MetricVerdict = string | null

function metricFailure(metric: ScientificKeyMetricRecord, reason: string): string {
  return `keyMetric "${metric.name}" (${metric.sourcePath}): ${reason}`
}

function checkJsonMetrics(
  metrics: readonly ScientificKeyMetricRecord[],
  snapshot: BoundedFileSnapshot
): MetricVerdict[] {
  if (snapshot.truncated) {
    return metrics.map((metric) =>
      metricFailure(metric, 'complete JSON unavailable; cannot verify from a truncated snapshot')
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(snapshot.text)
  } catch {
    return metrics.map(
      (metric) => `keyMetric "${metric.name}": "${metric.sourcePath}" is not valid JSON`
    )
  }
  return metrics.map((metric) => {
    const actual = metric.column ? lookupJsonNumber(parsed, metric.column) : undefined
    if (!metric.column) return metricFailure(metric, 'missing JSON field path; specify column')
    if (actual === undefined) {
      return `keyMetric "${metric.name}": JSON field "${metric.column}" not found or non-numeric in "${metric.sourcePath}"`
    }
    return numbersMatch(metric.value, actual)
      ? null
      : `keyMetric "${metric.name}" mismatch in "${metric.sourcePath}" (${metric.column}): claimed ${metric.value}, observed ${actual}`
  })
}

interface TableMetricState {
  metric: ScientificKeyMetricRecord
  error?: string
  firstRawValue: string
  matchedInColumn: boolean
}

/**
 * One complete table scan for all metrics from the source. Parse each record and
 * inspected column only once. Continue validating record shape even after a
 * value matches; a malformed tail must not silently validate a prior claim.
 */
function createTableMetricVerifier(metrics: readonly ScientificKeyMetricRecord[]): {
  consume(record: string, logicalIndex: number): void
  verdicts(): MetricVerdict[]
} {
  const sourcePath = metrics[0]!.sourcePath
  let delimiter: ',' | '\t' = ','
  let header: string[] | undefined
  let dataRows = 0
  const states: TableMetricState[] = metrics.map((metric) => ({
    metric,
    firstRawValue: '',
    matchedInColumn: false
  }))
  const pendingByColumn = new Map<number, TableMetricState[]>()
  return {
    consume(record: string, logicalIndex: number): void {
      if (!header) {
        delimiter = inferDelimiter(sourcePath, record)
        header = splitDelimitedLine(record, delimiter).map((col) => col.trim())
        assertUniqueHeaders(header)
        for (const state of states) {
          const metric = state.metric
          if (metric.column === '__row_count__') continue
          if (!metric.column) {
            state.error = metricFailure(
              metric,
              'missing table column; specify column or __row_count__'
            )
            continue
          }
          const colIdx = header.indexOf(metric.column)
          if (colIdx < 0) {
            state.error = metricFailure(metric, `column "${metric.column}" not found`)
            continue
          }
          const pending = pendingByColumn.get(colIdx)
          if (pending) pending.push(state)
          else pendingByColumn.set(colIdx, [state])
        }
        return
      }
      const cells = splitDelimitedLine(record, delimiter)
      assertRecordWidth(cells, header.length, logicalIndex)
      dataRows += 1
      for (const [colIdx, pending] of pendingByColumn) {
        const rawValue = cells[colIdx]!.trim()
        const num = parseFiniteDecimal(rawValue)
        let unmatched = 0
        for (const state of pending) {
          if (dataRows === 1) state.firstRawValue = rawValue
          if (num !== undefined && numbersMatch(state.metric.value, num)) {
            state.matchedInColumn = true
          } else {
            pending[unmatched++] = state
          }
        }
        pending.length = unmatched
        if (unmatched === 0) pendingByColumn.delete(colIdx)
      }
    },
    verdicts(): MetricVerdict[] {
      return states.map(({ metric, error, firstRawValue, matchedInColumn }) => {
        if (!header) return `keyMetric "${metric.name}": table "${metric.sourcePath}" is empty`
        if (error) return error
        if (metric.column === '__row_count__') {
          return metric.value === dataRows
            ? null
            : `keyMetric "${metric.name}" row-count mismatch in "${metric.sourcePath}": claimed ${metric.value}, observed ${dataRows}`
        }
        if (dataRows === 0)
          return `keyMetric "${metric.name}": table "${metric.sourcePath}" contains no data rows`
        if (matchedInColumn) return null
        if (dataRows === 1) {
          const actual = parseFiniteDecimal(firstRawValue)
          return actual === undefined
            ? `keyMetric "${metric.name}": value "${firstRawValue}" in "${metric.sourcePath}" (${metric.column}) is not numeric`
            : `keyMetric "${metric.name}" mismatch in "${metric.sourcePath}" (${metric.column}): claimed ${metric.value}, observed ${actual}`
        }
        return `keyMetric "${metric.name}": claimed value ${metric.value} does not appear in column "${metric.column}" of "${metric.sourcePath}"`
      })
    }
  }
}

async function checkTableMetrics(
  metrics: readonly ScientificKeyMetricRecord[],
  snapshot: BoundedFileSnapshot
): Promise<MetricVerdict[]> {
  if (!snapshot.localRealPath && snapshot.truncated) {
    return metrics.map((metric) =>
      metricFailure(metric, 'complete table unavailable; cannot verify from a truncated snapshot')
    )
  }
  const verifier = createTableMetricVerifier(metrics)
  try {
    if (snapshot.localRealPath) {
      const before = statSync(snapshot.localRealPath)
      await streamLogicalLines(
        snapshot.localRealPath,
        metrics[0]!.sourcePath.toLowerCase().endsWith('.gz'),
        AbortSignal.timeout(MAX_METRIC_SCAN_MS),
        verifier.consume
      )
      if (!sameFileVersion(before, statSync(snapshot.localRealPath))) {
        throw new Error('source changed while scanning; repeat verification after output is stable')
      }
    } else {
      parseLogicalLines(snapshot.text).forEach(verifier.consume)
    }
    return verifier.verdicts()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return metrics.map((metric) => metricFailure(metric, reason))
  }
}

function isTabularSourcePath(lower: string): boolean {
  const base = lower.endsWith('.gz') ? lower.slice(0, -3) : lower
  return base.endsWith('.tsv') || base.endsWith('.csv') || base.endsWith('.txt')
}

async function verifySourceMetrics(
  metrics: readonly ScientificKeyMetricRecord[],
  readSource: MetricSourceReader
): Promise<MetricVerdict[]> {
  const path = metrics[0]!.sourcePath
  const lower = path.toLowerCase()
  if (!lower.endsWith('.json') && !isTabularSourcePath(lower)) {
    // Existence alone cannot substantiate a numeric claim.
    return metrics.map((metric) =>
      metricFailure(metric, 'unsupported numeric evidence source; use JSON or a delimited table')
    )
  }
  const fetched = await readSource(path)
  if (!fetched.ok) return metrics.map((metric) => metricFailure(metric, fetched.reason))
  return lower.endsWith('.json')
    ? checkJsonMetrics(metrics, fetched)
    : checkTableMetrics(metrics, fetched)
}

/**
 * Verifies structured `hypothesisVerdicts` and `keyMetrics` reported by a step or specialist
 * against the plan's pre-registered hypothesis IDs and actual workspace artifact values.
 */
export async function verifyScientificReportCrossCheck(input: {
  spec?: PlanSpec
  step: PlanStep
  reportText: string | undefined
  readSource: MetricSourceReader
}): Promise<{ ok: boolean; failures: string[] }> {
  const payload = extractStructuredScientificPayload(input.reportText)
  if (!payload) return { ok: true, failures: [] }

  const failures: string[] = []
  if (payload.hypothesisVerdicts && input.spec?.hypotheses) {
    const knownIds = new Set(input.spec.hypotheses.map((h) => h.id))
    for (const item of payload.hypothesisVerdicts) {
      if (!knownIds.has(item.hypothesisId)) {
        failures.push(`hypothesisVerdict references undeclared hypothesisId "${item.hypothesisId}"`)
      }
    }
  }

  const metrics = payload.keyMetrics ?? []
  const groups = new Map<string, { metric: ScientificKeyMetricRecord; index: number }[]>()
  for (const [index, metric] of metrics.entries()) {
    const group = groups.get(metric.sourcePath)
    if (group) group.push({ metric, index })
    else groups.set(metric.sourcePath, [{ metric, index }])
  }
  const metricFailures: MetricVerdict[] = Array.from({ length: metrics.length }, () => null)
  // Grouping is local to this verification; never cache results across mutable files.
  for (const group of groups.values()) {
    const verdicts = await verifySourceMetrics(
      group.map(({ metric }) => metric),
      input.readSource
    )
    for (const [i, verdict] of verdicts.entries()) metricFailures[group[i]!.index] = verdict
  }
  for (const failure of metricFailures) {
    if (failure) failures.push(failure)
  }

  return { ok: failures.length === 0, failures }
}
