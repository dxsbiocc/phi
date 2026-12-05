/** Repeatable local microbenchmark; no real project data or model calls.
 * Run: node --import ./scripts/test-loader.mjs scripts/bench-inspect-dataset.ts
 * CPU and filesystem performance depend on the machine and concurrent load.
 */
import assert from 'node:assert/strict'
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { runInspectDataset } from '../src/main/agent/engine/phi-extension/lib/inspect-dataset'
import {
  createLocalMetricSourceReader,
  verifyScientificReportCrossCheck
} from '../src/main/agent/verification/scientific-verdict-crosscheck'
import type { PlanStep } from '../src/shared/planRunTypes'

async function measure(label: string, run: () => Promise<void>): Promise<void> {
  const samples: number[] = []
  for (let i = 0; i < 4; i += 1) {
    const start = performance.now()
    await run()
    if (i > 0) samples.push(performance.now() - start)
  }
  const median = [...samples].sort((a, b) => a - b)[1]!
  console.log(
    JSON.stringify({ label, samplesMs: samples.map(Math.round), medianMs: Math.round(median) })
  )
}

async function main(): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), 'phi-inspect-benchmark-'))
  try {
    const rows = 100_000
    const numericCols = 40
    const path = 'table.csv'
    const file = join(cwd, path)
    const fd = openSync(file, 'w')
    try {
      writeSync(
        fd,
        ['id', ...Array.from({ length: numericCols }, (_, i) => `v${i}`)].join(',') + '\n'
      )
      for (let r = 0; r < rows; r += 1) {
        writeSync(
          fd,
          [
            String(r),
            ...Array.from({ length: numericCols }, (_, c) => String(r * numericCols + c + 1))
          ].join(',') + '\n'
        )
      }
    } finally {
      closeSync(fd)
    }
    console.log(
      JSON.stringify({
        rows,
        columns: numericCols + 1,
        bytes: statSync(file).size,
        warmupRuns: 1,
        timedRuns: 3
      })
    )
    const step: PlanStep = {
      id: 'verify',
      title: 'Verify',
      instructions: 'inspect',
      acceptance: 'check',
      dependsOn: [],
      agent: 'PlanInspect'
    }
    const reportText = JSON.stringify({
      research: {
        subquestion: 'Stats',
        answer: 'Observed values',
        interpretation: 'Check',
        rationale: 'Verify',
        evidence: [path],
        keyMetrics: [
          { name: 'rows', sourcePath: path, column: '__row_count__', value: rows },
          ...Array.from({ length: 7 }, (_, c) => ({
            name: `v${c}`,
            sourcePath: path,
            column: `v${c}`,
            value: (rows - 1) * numericCols + c + 1
          }))
        ]
      }
    })
    await measure('verify-eight-same-table', async () => {
      assert.equal(
        (
          await verifyScientificReportCrossCheck({
            step,
            reportText,
            readSource: createLocalMetricSourceReader(cwd)
          })
        ).ok,
        true
      )
    })
    await measure('schema-two-of-41', async () => {
      const result = await runInspectDataset({ cwd, path, mode: 'schema', columns: ['v2', 'v39'] })
      assert.equal(result.isError, false, result.text)
      assert.equal(result.details.rowCount, rows)
      assert.deepEqual(
        result.details.schema?.map(({ name }) => name),
        ['v2', 'v39']
      )
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
