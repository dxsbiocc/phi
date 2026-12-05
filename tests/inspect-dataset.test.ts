import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'

import { MAX_ID_SET_SIZE } from '../src/main/agent/engine/phi-extension/lib/inspect-dataset-io'
import { createInspectDatasetExtension } from '../src/main/agent/engine/phi-extension/extensions/inspect-dataset'
import {
  MAX_OUTPUT_BYTES,
  runInspectDataset
} from '../src/main/agent/engine/phi-extension/lib/inspect-dataset'
import {
  createLocalMetricSourceReader,
  createRemoteMetricSourceReader,
  verifyScientificReportCrossCheck,
  type MetricSourceReadResult
} from '../src/main/agent/verification/scientific-verdict-crosscheck'
import type { PlanStep } from '../src/shared/planRunTypes'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'phi-inspect-dataset-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  mkdirSync(join(dir, 'data'), { recursive: true })
  mkdirSync(join(dir, 'results'), { recursive: true })
  return dir
}

test('runInspectDataset computes schema, library size sums, non_zero_count, and value_domain_hint on gzipped RNA-seq counts', async (t) => {
  const cwd = workspace(t)
  const lines = [
    'gene_id,Sample_01,Sample_02,log2FC,tpm_s1',
    'ENSG000001.12,120,0,-1.25,45.5',
    'ENSG000002.8,0,340,2.10,0.0',
    'ENSG000003.4,80,60,0.05,12.25'
  ]
  writeFileSync(join(cwd, 'data/counts.csv.gz'), gzipSync(Buffer.from(lines.join('\n'), 'utf8')))

  const schemaRes = await runInspectDataset({ cwd, path: 'data/counts.csv.gz', mode: 'schema' })
  assert.equal(schemaRes.isError, false)
  assert.equal(schemaRes.details.rowCount, 3)
  assert.equal(schemaRes.details.columnCount, 5)
  assert.equal(schemaRes.details.compressed, true)

  const statsRes = await runInspectDataset({
    cwd,
    path: 'data/counts.csv.gz',
    mode: 'column_stats'
  })
  assert.equal(statsRes.isError, false)
  const byCol = new Map(statsRes.details.columnStats?.map((c) => [c.column, c]))
  assert.equal(byCol.get('Sample_01')?.sum, 200)
  assert.equal(byCol.get('Sample_01')?.non_zero_count, 2)
  assert.equal(byCol.get('Sample_01')?.value_domain_hint, 'non_negative_integer')
  assert.equal(byCol.get('Sample_02')?.sum, 400)
  assert.equal(byCol.get('Sample_02')?.non_zero_count, 2)
  assert.equal(byCol.get('log2FC')?.value_domain_hint, 'signed_continuous')
  assert.equal(byCol.get('tpm_s1')?.value_domain_hint, 'non_negative_fractional')
  assert.match(statsRes.text, /cannot be established from value domains/)
})

test('runInspectDataset supports value_counts and cross-table compareIdsWith diagnosing Ensembl version & separator mismatches', async (t) => {
  const cwd = workspace(t)
  writeFileSync(
    join(cwd, 'data/matrix.tsv'),
    [
      'gene_id\tSample-01\tSample-02\tSample-03',
      'ENSG000001.12\t10\t20\t30',
      'ENSG000002.4\t5\t0\t8'
    ].join('\n')
  )
  writeFileSync(
    join(cwd, 'data/metadata.tsv'),
    [
      'sample_id\tdonor\tcondition',
      'Sample_01\tD1\tControl',
      'Sample_02\tD1\tTreated',
      'Sample_03\tD2\tTreated'
    ].join('\n')
  )
  writeFileSync(
    join(cwd, 'data/gtf_genes.tsv'),
    ['gene_id\tsymbol', 'ENSG000001\tTP53', 'ENSG000002\tEGFR'].join('\n')
  )

  const vc = await runInspectDataset({
    cwd,
    path: 'data/metadata.tsv',
    mode: 'value_counts',
    columns: ['condition', 'donor']
  })
  assert.equal(vc.isError, false)
  const cond = vc.details.valueCounts?.find((c) => c.column === 'condition')
  assert.deepEqual(
    cond?.topValues.map((v) => [v.value, v.count]),
    [
      ['Treated', 2],
      ['Control', 1]
    ]
  )

  const sampleCmp = await runInspectDataset({
    cwd,
    path: 'data/matrix.tsv',
    mode: 'schema',
    compareIdsWith: { path: 'data/metadata.tsv', column: 'sample_id', primarySource: 'columns' }
  })
  assert.equal(sampleCmp.isError, false)
  assert.equal(sampleCmp.details.idComparison?.overlapCount, 0)
  assert.ok(
    sampleCmp.details.idComparison?.diagnostics.some((d) => /Delimiter or case mismatch/i.test(d))
  )

  const geneCmp = await runInspectDataset({
    cwd,
    path: 'data/matrix.tsv',
    mode: 'schema',
    compareIdsWith: { path: 'data/gtf_genes.tsv', column: 'gene_id', primarySource: 'first_column' }
  })
  assert.equal(geneCmp.isError, false)
  assert.equal(geneCmp.details.idComparison?.overlapCount, 0)
  assert.ok(
    geneCmp.details.idComparison?.diagnostics.some((d) =>
      /Ensembl version suffix mismatch/i.test(d)
    )
  )
})

test('runInspectDataset inspects Parquet and HDF5/h5ad headers safely, blocks .rds deserialization, and caps wide output <= 16 KiB', async (t) => {
  const cwd = workspace(t)

  const footerPayload = Buffer.from('\x15\x04\x18\x08donor_id\x18\x09cell_type\x00', 'latin1')
  const footerLen = Buffer.alloc(4)
  footerLen.writeUInt32LE(footerPayload.length, 0)
  const parquetBuf = Buffer.concat([
    Buffer.from('PAR1'),
    Buffer.from('DATA'),
    footerPayload,
    footerLen,
    Buffer.from('PAR1')
  ])
  writeFileSync(join(cwd, 'data/cells.parquet'), parquetBuf)

  const pq = await runInspectDataset({ cwd, path: 'data/cells.parquet', mode: 'omics_summary' })
  assert.equal(pq.isError, false)
  assert.equal(pq.details.omics?.format, 'parquet')
  assert.ok(pq.details.omics?.columns?.includes('donor_id'))
  assert.equal(pq.details.omics?.heuristicMetadataOnly, true)
  assert.equal(pq.details.scanComplete, false)
  assert.match(pq.text, /heuristic binary header/)

  const hdf5Buf = Buffer.concat([
    Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]),
    Buffer.from('\0obs\0var\0X\0layers\0obsm\0', 'latin1')
  ])
  writeFileSync(join(cwd, 'data/adata.h5ad'), hdf5Buf)

  const h5 = await runInspectDataset({ cwd, path: 'data/adata.h5ad' })
  assert.equal(h5.isError, false)
  assert.equal(h5.details.omics?.format, 'hdf5')
  assert.equal(h5.details.omics?.heuristicMetadataOnly, true)
  assert.deepEqual(h5.details.omics?.detectedGroups, ['obs', 'var', 'X', 'layers', 'obsm'])

  writeFileSync(join(cwd, 'data/seurat.rds'), 'RDX3\n')
  const rds = await runInspectDataset({ cwd, path: 'data/seurat.rds' })
  assert.equal(rds.isError, true)
  assert.match(rds.text, /refused to deserialize R binary object/)

  const wideHeaders = [
    'gene_id',
    ...Array.from({ length: 120 }, (_, i) => `Sample_LongName_${i + 1}`)
  ]
  const wideRow = ['ENSG1', ...Array.from({ length: 120 }, (_, i) => String((i + 1) * 10))]
  writeFileSync(join(cwd, 'data/wide.tsv'), `${wideHeaders.join('\t')}\n${wideRow.join('\t')}\n`)
  const wide = await runInspectDataset({ cwd, path: 'data/wide.tsv', mode: 'column_stats' })
  assert.equal(wide.isError, false)
  assert.equal(wide.details.librarySizeSummary?.totalNumericColumns, 120)
  assert.equal(wide.details.librarySizeSummary?.maxLibrarySize.sum, 1200)
  assert.ok(Buffer.byteLength(wide.text, 'utf8') <= MAX_OUTPUT_BYTES)
})

test('resolveSafeDatasetPath and createInspectDatasetExtension block path traversal and outside-project symlinks', async (t) => {
  const cwd = workspace(t)
  const outsideDir = mkdtempSync(join(tmpdir(), 'phi-outside-secret-'))
  t.after(() => rmSync(outsideDir, { force: true, recursive: true }))
  const outsideFile = join(outsideDir, 'secret.csv')
  writeFileSync(outsideFile, 'a,b\n1,2\n')
  symlinkSync(outsideFile, join(cwd, 'data/escape_link.csv'))

  const traversal = await runInspectDataset({ cwd, path: '../secret.csv' })
  assert.equal(traversal.isError, true)
  assert.match(traversal.text, /escapes project root/)

  const symlinkEscape = await runInspectDataset({ cwd, path: 'data/escape_link.csv' })
  assert.equal(symlinkEscape.isError, true)
  assert.match(symlinkEscape.text, /symlink escapes project root/)

  let registeredTool:
    | {
        execute: (
          ...args: unknown[]
        ) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
      }
    | undefined
  createInspectDatasetExtension({} as never, { cwd })({
    registerTool(def: typeof registeredTool) {
      registeredTool = def
    }
  } as never)
  assert.ok(registeredTool)
  const badCall = await registeredTool.execute('t1', { unknownField: 1 })
  assert.equal(badCall.isError, true)
})

test('verifyScientificReportCrossCheck accurately verifies __row_count__ and tail column values on >1.5 MiB local tables and .tsv.gz', async (t) => {
  const cwd = workspace(t)
  const rows: string[] = ['gene_id\tpadj\tlog2FC']
  for (let i = 1; i < 32_000; i += 1) {
    rows.push(`ENSG000000${String(i).padStart(6, '0')}_padding_text_for_size_test\t0.5000\t0.1200`)
  }
  rows.push('ENSG000000999999_target_tail_gene\t0.0001\t42.125')
  const content = rows.join('\n') + '\n'
  assert.ok(Buffer.byteLength(content, 'utf8') > 1.5 * 1024 * 1024)
  writeFileSync(join(cwd, 'results/de_large.tsv'), content)
  writeFileSync(join(cwd, 'results/de_large.tsv.gz'), gzipSync(Buffer.from(content, 'utf8')))

  const dummyStep: PlanStep = {
    id: 'de',
    title: 'DE',
    instructions: 'Run DE',
    acceptance: 'Verify',
    dependsOn: [],
    access: 'write'
  }
  const readSource = createLocalMetricSourceReader(cwd)

  const makeReport = (rowCount: number, tailLogFC: number, sourcePath: string): string =>
    JSON.stringify({
      research: {
        subquestion: 'DE check',
        answer: 'Done',
        interpretation: 'OK',
        rationale: 'OK',
        evidence: [sourcePath],
        keyMetrics: [
          { name: 'tested_genes', value: rowCount, sourcePath, column: '__row_count__' },
          { name: 'top_log2fc', value: tailLogFC, sourcePath, column: 'log2FC' }
        ]
      }
    })

  const validLarge = await verifyScientificReportCrossCheck({
    step: dummyStep,
    reportText: makeReport(32_000, 42.125, 'results/de_large.tsv'),
    readSource
  })
  assert.equal(validLarge.ok, true)

  const fabricatedRows = await verifyScientificReportCrossCheck({
    step: dummyStep,
    reportText: makeReport(19_999, 42.125, 'results/de_large.tsv'),
    readSource
  })
  assert.equal(fabricatedRows.ok, false)
  assert.match(
    fabricatedRows.failures[0] ?? '',
    /row-count mismatch.*claimed 19999, observed 32000/
  )

  const offByOne = await verifyScientificReportCrossCheck({
    step: dummyStep,
    reportText: makeReport(31_999, 42.125, 'results/de_large.tsv'),
    readSource
  })
  assert.equal(offByOne.ok, false)

  const validGz = await verifyScientificReportCrossCheck({
    step: dummyStep,
    reportText: makeReport(32_000, 42.125, 'results/de_large.tsv.gz'),
    readSource
  })
  assert.equal(validGz.ok, true)
})

test('inspect_dataset counts complete quoted records, including escaped quotes, multiline CSV/TSV cells and chunk boundaries', async (t) => {
  const cwd = workspace(t)
  const long = 'a'.repeat(65_535)
  const csv = `id,note,value\r\n1,"${long}\r\nnext, ""quoted"" line",12\r\n2,normal,18\r\n`
  const tsv = 'id\tnote\tvalue\n1\t"first line\nsecond line"\t12\n2\tnormal\t18\n'
  writeFileSync(join(cwd, 'data/multi.csv'), csv)
  writeFileSync(join(cwd, 'data/multi.tsv.gz'), gzipSync(Buffer.from(tsv)))
  for (const path of ['data/multi.csv', 'data/multi.tsv.gz']) {
    const result = await runInspectDataset({ cwd, path, mode: 'column_stats' })
    assert.equal(result.isError, false, result.text)
    assert.equal(result.details.rowCount, 2)
    assert.equal(result.details.scanComplete, true)
    assert.equal(result.details.columnStats?.find((c) => c.column === 'value')?.sum, 30)
  }
  writeFileSync(join(cwd, 'data/empty_cells.tsv'), 'first\tsecond\n\t\n1\t2\n')
  const emptyCells = await runInspectDataset({ cwd, path: 'data/empty_cells.tsv' })
  assert.equal(emptyCells.details.rowCount, 2)
  assert.equal(emptyCells.details.schema?.[0]?.nullCount, 1)
})

test('inspect_dataset rejects malformed widths, duplicate headers and broken quoting instead of guessing', async (t) => {
  const cwd = workspace(t)
  for (const [name, content, expected] of [
    ['extra.csv', 'id,value\n1,2,3\n', /Inconsistent table width/],
    ['missing.tsv', 'id\tvalue\n1\t2\n3\n', /Inconsistent table width/],
    ['duplicate.csv', 'id,id\n1,2\n', /duplicate column names/],
    ['unclosed.csv', 'id,value\n1,"two\n', /Unterminated quoted field/],
    ['badquote.csv', 'id,value\n1,"two"suffix\n', /Unexpected character/]
  ] as const) {
    writeFileSync(join(cwd, 'data', name), content)
    const result = await runInspectDataset({ cwd, path: `data/${name}`, mode: 'column_stats' })
    assert.equal(result.isError, true, result.text)
    assert.match(result.text, expected)
  }
})

test('inspect_dataset flags partial scans, reservoir median estimates and incomplete ID overlap', async (t) => {
  const cwd = workspace(t)
  const rows = ['id,value', ...Array.from({ length: 2_000 }, (_, i) => `row${i},${i + 1}`)]
  writeFileSync(join(cwd, 'data/source.csv'), rows.join('\n'))
  writeFileSync(join(cwd, 'data/ids.csv'), rows.join('\n'))
  const result = await runInspectDataset({
    cwd,
    path: 'data/source.csv',
    mode: 'column_stats',
    maxRows: 1_500,
    compareIdsWith: { path: 'data/ids.csv', column: 'id', primarySource: 'first_column' }
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.details.rowCount, 1_500)
  assert.equal(result.details.scanComplete, false)
  assert.equal(result.details.truncatedByMaxRows, true)
  const stats = result.details.columnStats?.find((c) => c.column === 'value')
  assert.equal(stats?.median_method, 'reservoir_sample')
  assert.equal(stats?.median_sample_size, 1_024)
  assert.equal(result.details.idComparison?.comparisonComplete, false)
  assert.equal(result.details.idComparison?.primaryTruncated, true)
  assert.equal(result.details.idComparison?.overlapCount, 1_500)
  assert.deepEqual(result.details.idComparison?.unmatchedTargetSample, [])
  assert.match(result.text, /partial scan only/)
  assert.match(result.text, /approximate; reservoir n=1024/)
  assert.match(result.text, /incomplete ID comparison/)

  const exact = await runInspectDataset({
    cwd,
    path: 'data/source.csv',
    mode: 'schema',
    maxRows: 2_000
  })
  assert.equal(exact.details.scanComplete, true)
  assert.equal(exact.details.truncatedByMaxRows, undefined)
})

test('inspect_dataset numeric summaries preserve tiny numbers and do not interpret missing or mixed values as numeric', async (t) => {
  const cwd = workspace(t)
  writeFileSync(join(cwd, 'data/metrics.csv'), 'p,mixed,integer_values\n1e-8,5,2\n2e-8,true,6\n')
  const result = await runInspectDataset({ cwd, path: 'data/metrics.csv', mode: 'column_stats' })
  assert.equal(result.isError, false, result.text)
  const byCol = new Map(result.details.columnStats?.map((c) => [c.column, c]))
  assert.ok(Math.abs(byCol.get('p')!.sum! - 3e-8) < 1e-18)
  assert.equal(byCol.get('mixed')?.sum, null)
  assert.equal(byCol.get('mixed')?.non_zero_count, null)
  assert.equal(byCol.get('integer_values')?.value_domain_hint, 'non_negative_integer')
  assert.match(result.text, /cannot be established/)
})

test('scientific metric verification uses logical records, refuses malformed or truncated sources and does not treat missing values as zero', async (t) => {
  const cwd = workspace(t)
  const file = 'results/metrics.csv'
  const dummyStep: PlanStep = {
    id: 'metric',
    title: 'Metric',
    instructions: 'Inspect',
    acceptance: 'Verify',
    dependsOn: [],
    access: 'write'
  }
  const readSource = createLocalMetricSourceReader(cwd)
  const verify = (
    value: number,
    column: string,
    reader = readSource
  ): ReturnType<typeof verifyScientificReportCrossCheck> =>
    verifyScientificReportCrossCheck({
      step: dummyStep,
      reportText: JSON.stringify({
        research: {
          subquestion: 'Metrics',
          answer: 'Done',
          rationale: 'OK',
          interpretation: 'OK',
          evidence: [file],
          keyMetrics: [{ name: 'metric', value, sourcePath: file, column }]
        }
      }),
      readSource: reader
    })
  writeFileSync(join(cwd, file), 'id,note,value\n1,"first\nsecond",12\n2,ordinary,18\n')
  assert.equal((await verify(2, '__row_count__')).ok, true)
  assert.equal((await verify(12, 'value')).ok, true)
  assert.equal((await verify(3, '__row_count__')).ok, false)
  writeFileSync(join(cwd, file), 'id,value\n1,12\n2\n')
  assert.match((await verify(12, 'value')).failures[0]!, /Inconsistent table width/)
  writeFileSync(join(cwd, file), 'id,value\n1,\n')
  assert.match((await verify(0, 'value')).failures[0]!, /not numeric/)
  writeFileSync(join(cwd, file), 'id,value\n1,1e-8\n')
  assert.equal((await verify(0, 'value')).ok, false)
  assert.equal((await verify(1e-8, 'value')).ok, true)
  const truncated = await verify(12, 'value', async () => ({
    ok: true,
    text: 'id,value\n1,12\n',
    truncated: true
  }))
  assert.equal(truncated.ok, false)
  assert.match(truncated.failures[0]!, /cannot verify from a truncated snapshot/)
  const snapshot = await verify(2, '__row_count__', async () => ({
    ok: true,
    text: 'id,note,value\n1,"first\nsecond",12\n2,ordinary,18\n',
    truncated: false
  }))
  assert.equal(snapshot.ok, true)
})

test('cross-table ID overlap explicitly marks ID set capacity limits and suppresses unsupported unmatched diagnosis', async (t) => {
  const cwd = workspace(t)
  const ids = ['id', ...Array.from({ length: MAX_ID_SET_SIZE + 1 }, (_, i) => `id${i}`)].join('\n')
  writeFileSync(join(cwd, 'data/source.csv'), `id\nid0\nid${MAX_ID_SET_SIZE}\n`)
  writeFileSync(join(cwd, 'data/target.csv'), ids)
  const result = await runInspectDataset({
    cwd,
    path: 'data/source.csv',
    compareIdsWith: { path: 'data/target.csv', primarySource: 'first_column', column: 'id' }
  })
  assert.equal(result.isError, false, result.text)
  const comparison = result.details.idComparison!
  assert.equal(comparison.targetTruncated, true)
  assert.equal(comparison.comparisonComplete, false)
  assert.equal(comparison.targetCount, MAX_ID_SET_SIZE)
  assert.equal(comparison.overlapCount, 1)
  assert.deepEqual(comparison.unmatchedPrimarySample, [])
  assert.deepEqual(comparison.diagnostics, [])
})

test('selected schema and category inspection skip undisplayed cell summaries but still validate complete records', async (t) => {
  const cwd = workspace(t)
  const headers = Array.from({ length: 70 }, (_, i) => `col${i}`)
  const rows = [
    headers.join(','),
    ...Array.from({ length: 3 }, (_, i) => headers.map((_, j) => String(i * 70 + j)).join(','))
  ]
  writeFileSync(join(cwd, 'data/wide.csv'), rows.join('\n'))
  const selected = await runInspectDataset({
    cwd,
    path: 'data/wide.csv',
    columns: ['col2', 'col69']
  })
  assert.equal(selected.isError, false, selected.text)
  assert.equal(selected.details.rowCount, 3)
  assert.equal(selected.details.columnCount, 70)
  assert.deepEqual(
    selected.details.schema?.map(({ name }) => name),
    ['col2', 'col69']
  )
  assert.equal(selected.details.schema?.[1]?.nonNullCount, 3)
  assert.deepEqual(selected.details.previewColumns, headers.slice(0, 12))
  const defaultResult = await runInspectDataset({ cwd, path: 'data/wide.csv' })
  assert.equal(defaultResult.details.schema?.length, 60)
  assert.equal(defaultResult.details.omittedColumnCount, 10)
  writeFileSync(join(cwd, 'data/wide.csv'), [...rows, 'too,short'].join('\n'))
  const malformed = await runInspectDataset({ cwd, path: 'data/wide.csv', columns: ['col2'] })
  assert.match(malformed.text, /Inconsistent table width/)
  assert.equal(malformed.isError, true)
  const oversizedSelection = await runInspectDataset({
    cwd,
    path: 'data/wide.csv',
    columns: Array.from({ length: 101 }, (_, i) => `col${i}`)
  })
  assert.equal(oversizedSelection.isError, true)
  assert.match(oversizedSelection.text, /At most 100 columns/)
})

test('category retention and structured output budgets are global, explicitly incomplete, and preserve retained counts', async (t) => {
  const cwd = workspace(t)
  const cols = Array.from({ length: 12 }, (_, c) => `c${c}`)
  const row = (i: number): string => cols.map((c) => `${c}-${i}`).join(',')
  const rows = [cols.join(','), ...Array.from({ length: 5000 }, (_, i) => row(i)), row(0)]
  writeFileSync(join(cwd, 'data/categories.csv'), rows.join('\n'))
  const result = await runInspectDataset({ cwd, path: 'data/categories.csv', mode: 'value_counts' })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.details.scanComplete, true)
  assert.equal(result.details.rowCount, 5001)
  const summaries = result.details.valueCounts!
  assert.equal(
    summaries.reduce((n, summary) => n + summary.uniqueCount, 0),
    50_000
  )
  assert.ok(summaries.some((summary) => summary.uniqueCountTruncated))
  assert.ok(summaries.every((summary) => summary.topValues[0]?.count === 2))
  // Do not truncate an individual value into a different category. Long labels are omitted.
  writeFileSync(join(cwd, 'data/long.csv'), `col\n${'x'.repeat(513)}\nshort\nshort\n`)
  const long = await runInspectDataset({ cwd, path: 'data/long.csv', mode: 'value_counts' })
  assert.equal(long.details.valueCounts?.[0]?.uniqueCountTruncated, true)
  assert.deepEqual(
    long.details.valueCounts?.[0]?.topValues.map(({ value, count }) => ({ value, count })),
    [{ value: 'short', count: 2 }]
  )
  // Top-K values fitting the retention budget must still be omitted explicitly
  // when the separate structured-output budget would be exceeded.
  const wide = [
    cols.join(','),
    ...Array.from({ length: 100 }, (_, i) =>
      cols.map((c) => `${c}-${i}-${'a'.repeat(100)}`).join(',')
    )
  ]
  writeFileSync(join(cwd, 'data/long-labels.csv'), wide.join('\n'))
  const bounded = await runInspectDataset({
    cwd,
    path: 'data/long-labels.csv',
    mode: 'value_counts',
    topK: 100
  })
  assert.equal(bounded.isError, false, bounded.text)
  assert.ok(
    bounded.details.valueCounts?.every(
      (summary) => summary.uniqueCount === 100 && !summary.uniqueCountTruncated
    )
  )
  assert.ok(
    bounded.details.valueCounts?.some((summary) => (summary.topValuesOmittedCount ?? 0) > 0)
  )
  assert.ok(Buffer.byteLength(bounded.text, 'utf8') <= MAX_OUTPUT_BYTES)
  assert.ok(
    bounded.details
      .valueCounts!.flatMap((summary) => summary.topValues)
      .reduce((n, value) => n + value.value.length, 0) <=
      64 * 1024
  )
})

test('scientific metric cross-check reads each source once per report, preserves failure order and never reuses stale evidence', async () => {
  const step: PlanStep = {
    id: 'metrics',
    title: 'Verify metrics',
    instructions: 'Read',
    acceptance: 'Verified',
    dependsOn: [],
    access: 'read'
  }
  const sources: Record<string, string> = {
    'results/a.csv': 'id,x,y\n1,10,20\n2,30,40\n',
    'results/b.json': '{"n":2,"v":99}'
  }
  const reads = new Map<string, number>()
  const readSource = async (path: string): Promise<MetricSourceReadResult> => {
    reads.set(path, (reads.get(path) ?? 0) + 1)
    return { ok: true as const, truncated: false, text: sources[path]! }
  }
  const keyMetrics = [
    { name: 'missing', sourcePath: 'results/a.csv', column: 'missing', value: 1 },
    { name: 'bad_json', sourcePath: 'results/b.json', column: 'n', value: 3 },
    { name: 'match', sourcePath: 'results/a.csv', column: 'x', value: 10 },
    { name: 'rows', sourcePath: 'results/a.csv', column: '__row_count__', value: 2 },
    { name: 'bad_table', sourcePath: 'results/a.csv', column: 'y', value: 50 },
    { name: 'second_json', sourcePath: 'results/b.json', column: 'v', value: 99 },
    { name: 'missing_field', sourcePath: 'results/b.json', value: 1 },
    { name: 'unsupported', sourcePath: 'results/source.bin', value: 1, column: 'value' }
  ]
  const reportText = JSON.stringify({
    research: {
      subquestion: 'Metrics',
      answer: 'Observed',
      interpretation: 'Verify',
      rationale: 'Compare',
      evidence: ['results/a.csv'],
      keyMetrics
    }
  })
  const first = await verifyScientificReportCrossCheck({ step, reportText, readSource })
  assert.equal(first.ok, false)
  assert.deepEqual(
    first.failures.map((failure) => /keyMetric "([^"]+)"/.exec(failure)?.[1]),
    ['missing', 'bad_json', 'bad_table', 'missing_field', 'unsupported']
  )
  assert.deepEqual(
    [...reads],
    [
      ['results/a.csv', 1],
      ['results/b.json', 1]
    ]
  )
  assert.match(first.failures[3]!, /missing JSON field path/)
  assert.match(first.failures[4]!, /unsupported numeric evidence source/)
  sources['results/a.csv'] = 'id,x,y\n1,10,20\n2,30\n'
  const second = await verifyScientificReportCrossCheck({ step, reportText, readSource })
  assert.deepEqual(
    [...reads],
    [
      ['results/a.csv', 2],
      ['results/b.json', 2]
    ]
  )
  assert.ok(
    second.failures.some(
      (failure) => failure.includes('"match"') && /Inconsistent table width/.test(failure)
    )
  )
  assert.ok(
    second.failures.some(
      (failure) => failure.includes('"rows"') && /Inconsistent table width/.test(failure)
    )
  )
})

test('remote metric snapshot refuses evidence that changes between paged reads', async () => {
  const source = Buffer.from('value\n' + '1\n'.repeat(100_000))
  let page = 0
  const session: RemoteSshSession = {
    async exec() {
      return { stdout: '/project/results/file.csv', stderr: '', code: 0, signal: null }
    },
    async readFileChunk(_path, options) {
      const start = options.offset
      const bytes = source.subarray(start, start + options.maxBytes)
      page += 1
      return {
        missing: false,
        bytes,
        size: source.length + (page === 2 ? 1 : 0),
        identity: '1:9',
        startOffset: start,
        nextOffset: start + bytes.length
      }
    },
    async readTextFile() {
      throw new Error('unexpected read')
    },
    async writeTextFile() {
      throw new Error('unexpected write')
    },
    async mkdirp() {
      throw new Error('unexpected mkdir')
    },
    async exists() {
      return true
    },
    async uploadFile() {
      throw new Error('unexpected upload')
    },
    async close() {
      return
    }
  }
  const read = createRemoteMetricSourceReader(session, '/project')
  const result = await read('results/file.csv')
  assert.equal(result.ok, false)
  assert.match(result.ok ? '' : result.reason, /source changed while reading/)
})
