/** Repeatable local microbenchmark. No user data or DOM simulation.
 * Run: node --import ./scripts/test-loader.mjs scripts/bench-virtual-window.ts
 *
 * Measures only the window query: one-shot index rebuild + query versus a
 * reused index under stable rows/heights. This is not an end-to-end UI benchmark.
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  computeVirtualWindow,
  createVirtualWindowIndex,
  queryVirtualWindow
} from '../src/renderer/src/lib/virtualWindow'

function medianMs(run: () => number): { elapsedMs: number; checksum: number } {
  const checksum = run()
  const samples: number[] = []
  for (let repeat = 0; repeat < 5; repeat++) {
    const start = performance.now()
    const value = run()
    samples.push(performance.now() - start)
    assert.equal(value, checksum)
  }
  samples.sort((a, b) => a - b)
  return { elapsedMs: samples[2], checksum }
}

for (const size of [100, 1_000, 10_000, 100_000]) {
  const items = Array.from({ length: size }, (_, index) => ({ id: String(index) }))
  const measuredHeights = Object.fromEntries(
    items.filter((_, index) => index % 7 === 0).map(({ id }, index) => [id, 48 + (index % 200)])
  )
  const options = { estimatedRowHeight: 160, overscanPx: 800, minimumRowCount: 40 }
  const start = performance.now()
  const index = createVirtualWindowIndex(items, measuredHeights, options)
  const indexBuildMs = performance.now() - start
  const viewports = Array.from({ length: 500 }, (_, i) => ({
    scrollTop: Math.floor((index.totalHeight * (i % 71)) / 70),
    viewportHeight: 400 + (i % 3) * 100
  }))
  const rebuild = medianMs(() =>
    viewports.reduce((checksum, viewport) => {
      const result = computeVirtualWindow(items, measuredHeights, viewport, options)
      return checksum + result.startIndex + result.endIndex
    }, 0)
  )
  const reuse = medianMs(() =>
    viewports.reduce((checksum, viewport) => {
      const result = queryVirtualWindow(index, viewport)
      return checksum + result.startIndex + result.endIndex
    }, 0)
  )
  assert.equal(rebuild.checksum, reuse.checksum)
  console.log(
    JSON.stringify({
      rows: size,
      queries: viewports.length,
      timedRuns: 5,
      indexBuildMs,
      rebuildMsPerQuery: rebuild.elapsedMs / viewports.length,
      reuseMsPerQuery: reuse.elapsedMs / viewports.length,
      speedup: rebuild.elapsedMs / reuse.elapsedMs
    })
  )
}
