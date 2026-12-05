/**
 * Local synthetic benchmark for cold/warm history indexes and active witnesses.
 * Run: node --expose-gc --import ./scripts/test-loader.mjs scripts/bench-session-history-active.ts
 * Uses two isolated 100k-record logs, actual app append/manifest commits and a
 * readSync byte counter. This is not an Electron IPC or whole-process benchmark.
 */
import fs, { mkdtempSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import {
  SessionHistoryPager,
  invalidateSessionHistoryFile
} from '../src/main/agent/session/session-history-page'
import {
  digestSessionEventLogPrefix,
  iterateSessionEventLogRecords
} from '../src/main/agent/session/session-event-log'
import {
  appendSessionEvent,
  createPhiSession,
  findPhiSessionById,
  getMessagesPath,
  updateSessionManifest,
  type PhiSessionManifest
} from '../src/main/agent/session/session-store'

const TURNS = 25_000
const BODY_BYTES = 1024
const APPEND_BATCH = 100
const SAMPLES = 3

interface Fixture {
  file: string
  manifest: PhiSessionManifest
  identity: { path: string; sessionGeneration: number }
}

function buildFixture(dir: string): Fixture {
  const session = createPhiSession({
    kind: 'ordinary',
    cwd: dir,
    cwdRealPath: dir,
    permissionMode: 'auto'
  })
  const file = getMessagesPath(session.sessionId)
  const fd = fs.openSync(file, 'w')
  let eventIndex = 0
  let chunk: string[] = []
  try {
    for (let i = 0; i < TURNS; i += 1) {
      const runId = randomUUID()
      for (const [type, content] of [
        ['user_message', 'u'.repeat(BODY_BYTES)],
        ['run_started', undefined],
        ['assistant_message_finalized', 'a'.repeat(BODY_BYTES)],
        ['run_completed', undefined]
      ]) {
        chunk.push(
          JSON.stringify({
            sessionId: session.sessionId,
            runId,
            type,
            eventId: randomUUID(),
            createdAt: new Date(1700000000000 + eventIndex).toISOString(),
            content
          }) + '\n'
        )
        eventIndex += 1
      }
      if (chunk.length >= 400) {
        fs.writeSync(fd, chunk.join(''))
        chunk = []
      }
    }
    if (chunk.length) fs.writeSync(fd, chunk.join(''))
  } finally {
    fs.closeSync(fd)
  }
  const manifest = updateSessionManifest(session.sessionId, { messageCount: eventIndex })
  return {
    file,
    manifest,
    identity: { path: `phi-session:${session.sessionId}`, sessionGeneration: 1 }
  }
}

function startRun(fixture: Fixture): string {
  const runId = randomUUID()
  appendSessionEvent(fixture.manifest.sessionId, { type: 'user_message', runId, content: 'new' })
  appendSessionEvent(
    fixture.manifest.sessionId,
    { type: 'run_started', runId },
    {
      status: 'running',
      currentRunId: runId
    }
  )
  return runId
}

type Measurement = { ms: number; readBytes: number }

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

function benchmark(dir: string): void {
  const observed = buildFixture(dir)
  const baseline = buildFixture(dir)
  const initialFileBytes = statSync(observed.file).size
  const originalRead = fs.readSync
  let readBytes = 0
  // Do not retain call arguments: a spy's call log would keep all read buffers
  // alive and distort retained ArrayBuffer/heap measurements.
  const trackedRead = ((...args: Parameters<typeof originalRead>) => {
    const count = originalRead(...args)
    readBytes += count
    return count
  }) as typeof originalRead
  fs.readSync = trackedRead
  syncBuiltinESMExports()
  const pager = new SessionHistoryPager()
  try {
    const measure = (work: () => void): Measurement => {
      readBytes = 0
      const started = performance.now()
      work()
      return { ms: performance.now() - started, readBytes }
    }
    global.gc?.()
    const memoryBefore = process.memoryUsage()
    const digestOnly: Measurement[] = []
    const parseOnly: Measurement[] = []
    const coldIndex: Measurement[] = []
    const warmReselect: Measurement[] = []
    for (let i = 0; i < SAMPLES; i += 1) {
      digestOnly.push(
        measure(() => {
          digestSessionEventLogPrefix(observed.file, BigInt(initialFileBytes), {
            start: 0n,
            end: 1n
          })
        })
      )
      parseOnly.push(
        measure(() => {
          let count = 0
          for (const record of iterateSessionEventLogRecords(
            observed.file,
            observed.manifest.sessionId
          )) {
            if (record.event.eventId) count += 1
          }
          assert.equal(count, observed.manifest.messageCount)
        })
      )
      // Explicit production invalidation simulates a cold index cache without
      // changing file bytes or including fixture writes in the timing.
      invalidateSessionHistoryFile(observed.file)
      coldIndex.push(
        measure(() => {
          assert.ok(pager.begin(observed.identity, observed.manifest, observed.file))
        })
      )
      assert.ok(pager.begin(baseline.identity, baseline.manifest, baseline.file))
      warmReselect.push(
        measure(() => {
          const page = pager.begin(observed.identity, observed.manifest, observed.file)
          assert.ok(page?.historyPage.before, 'warm snapshot not eligible')
        })
      )
    }
    // Retrieve the last active response separately so the value remains typed
    // across the synchronous measurement callbacks.
    const first = pager.begin(observed.identity, observed.manifest, observed.file)
    assert.ok(first?.historyPage.before)
    global.gc?.()
    const memoryAfter = process.memoryUsage()
    const observedRun = startRun(observed)
    const baselineRun = startRun(baseline)
    const append = (fixture: Fixture, runId: string): Measurement =>
      measure(() => {
        for (let i = 0; i < APPEND_BATCH; i += 1) {
          appendSessionEvent(fixture.manifest.sessionId, {
            type: 'assistant_message_finalized',
            runId,
            content: 'x'.repeat(BODY_BYTES)
          })
        }
      })
    const baselineAppend: Measurement[] = []
    const witnessedAppend: Measurement[] = []
    for (let i = 0; i < SAMPLES; i += 1) {
      if (i % 2) {
        witnessedAppend.push(append(observed, observedRun))
        baselineAppend.push(append(baseline, baselineRun))
      } else {
        baselineAppend.push(append(baseline, baselineRun))
        witnessedAppend.push(append(observed, observedRun))
      }
    }
    const request = {
      ...observed.identity,
      version: first.historyPage.version,
      before: first.historyPage.before
    }
    const manifest = findPhiSessionById(observed.manifest.sessionId)
    assert.ok(manifest)
    const readPage = (): void => {
      assert.ok(pager.page(request, manifest, true), 'active snapshot must retain its cursor')
    }
    console.log(
      JSON.stringify(
        {
          records: observed.manifest.messageCount,
          initialFileBytes,
          firstPageRecords: first.messages.length,
          digestOnly,
          parseOnly,
          coldIndex,
          warmReselect,
          coldIndexMedianMs: median(coldIndex.map((sample) => sample.ms)),
          warmReselectMedianMs: median(warmReselect.map((sample) => sample.ms)),
          twoCachedIndicesAndActiveClone: {
            gcExposed: typeof global.gc === 'function',
            arrayBufferDelta: memoryAfter.arrayBuffers - memoryBefore.arrayBuffers,
            heapUsedDelta: memoryAfter.heapUsed - memoryBefore.heapUsed,
            rssDelta: memoryAfter.rss - memoryBefore.rss
          },
          baselineAppendMedianMs: median(baselineAppend.map((sample) => sample.ms)),
          witnessedAppendMedianMs: median(witnessedAppend.map((sample) => sample.ms)),
          baselineAppend,
          witnessedAppend,
          firstChangedStampPage: measure(readPage),
          secondSameStampPage: measure(readPage)
        },
        null,
        2
      )
    )
  } finally {
    pager.clear()
    fs.readSync = originalRead
    syncBuiltinESMExports()
  }
}

const previousAgentDir = process.env.PI_CODING_AGENT_DIR
const dir = mkdtempSync(join(tmpdir(), 'phi-active-page-benchmark-'))
process.env.PI_CODING_AGENT_DIR = dir
try {
  benchmark(dir)
} finally {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir
  rmSync(dir, { recursive: true, force: true })
}
