/** Repeatable synthetic benchmark of the Home query (not Electron rendering).
 * Run: node --import ./scripts/test-loader.mjs scripts/bench-home-activity.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { HomeActivitySummary } from '../src/shared/homeActivityTypes'
import { getHomeActivity } from '../src/main/agent/session/home-activity'
import type { SessionActivityEvent } from '../src/main/agent/session/session-activity-index'
import {
  appendSessionEvent,
  createPhiSession,
  getSessionDir,
  listPhiSessions,
  readSessionActivityEvents
} from '../src/main/agent/session/session-store'

// Previous warm-query algorithm: reuse per-file projections, deduplicate the
// entire terminal history, then calculate each period independently.
function previousHomeActivity(now: Date): HomeActivitySummary {
  const unique = new Map<string, SessionActivityEvent>()
  for (const source of readSessionActivityEvents(listPhiSessions().map((item) => item.sessionId))) {
    for (const event of source) {
      const old = unique.get(event.key)
      if (!old || old.createdAt <= event.createdAt) unique.set(event.key, event)
    }
  }
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const addDays = (date: Date, days: number): Date => {
    const next = new Date(date)
    next.setDate(next.getDate() + days)
    return next
  }
  const dateKey = (date: Date): string =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const end = addDays(today, 1)
  end.setMilliseconds(-1)
  const byDate = new Map<string, HomeActivitySummary['dayBuckets'][number]>()
  for (let i = 0; i < 371; i++) {
    const date = dateKey(addDays(addDays(today, -370), i))
    byDate.set(date, { date, durationMs: 0, completedRuns: 0, totalRuns: 0 })
  }
  const events = Array.from(unique.values()).flatMap((event) => {
    const completedAt = new Date(event.createdAt)
    return Number.isFinite(completedAt.getTime()) ? [{ event, completedAt }] : []
  })
  for (const { event, completedAt } of events) {
    const bucket = byDate.get(dateKey(completedAt))
    if (!bucket || completedAt > end) continue
    bucket.totalRuns++
    if (event.type === 'run_completed') bucket.completedRuns++
    bucket.durationMs += event.durationMs
  }
  const period = (start: Date): HomeActivitySummary['periods']['week'] => {
    const result = { durationMs: 0, completedRuns: 0, totalRuns: 0, activeDays: 0 }
    const days = new Set<string>()
    for (const { event, completedAt } of events) {
      if (completedAt < start || completedAt > end) continue
      result.totalRuns++
      if (event.type === 'run_completed') result.completedRuns++
      result.durationMs += event.durationMs
      days.add(dateKey(completedAt))
    }
    result.activeDays = days.size
    return result
  }
  return {
    generatedAt: now.toISOString(),
    dayBuckets: Array.from(byDate.values()),
    periods: {
      week: period(addDays(today, -((today.getDay() + 6) % 7))),
      month: period(new Date(today.getFullYear(), today.getMonth(), 1)),
      year: period(new Date(today.getFullYear(), 0, 1))
    }
  }
}

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

const previousDir = process.env.PI_CODING_AGENT_DIR
const phiDir = mkdtempSync(join(tmpdir(), 'phi-home-benchmark-'))
process.env.PI_CODING_AGENT_DIR = phiDir
try {
  const now = new Date(2026, 9, 9, 18)
  const dates = Array.from({ length: 371 }, (_, index) => {
    const date = new Date(now)
    date.setDate(date.getDate() - index)
    return date.toISOString()
  })
  const sessionIds: string[] = []
  const sessions = 5
  const runsPerSession = 20_000
  for (let i = 0; i < sessions; i++) {
    const { sessionId } = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    sessionIds.push(sessionId)
    const raw = Array.from({ length: runsPerSession }, (_, j) =>
      JSON.stringify({
        sessionId,
        runId: `${i}-run-${j}`,
        eventId: `${i}-event-${j}`,
        type: j % 7 === 0 ? 'run_failed' : 'run_completed',
        createdAt: dates[j % dates.length],
        durationMs: (j % 100) + 1
      })
    )
    writeFileSync(join(getSessionDir(sessionId), 'messages.jsonl'), `${raw.join('\n')}\n`)
  }
  let start = performance.now()
  const cold = getHomeActivity(now)
  const coldMs = performance.now() - start
  assert.deepEqual(cold, previousHomeActivity(now))
  const previousMs: number[] = []
  const unchangedMs: number[] = []
  const incrementalMs: number[] = []
  for (let i = 0; i < 11; i++) {
    start = performance.now()
    const unchanged = getHomeActivity(now)
    unchangedMs.push(performance.now() - start)
    assert.deepEqual(unchanged, previousHomeActivity(now))
    appendSessionEvent(sessionIds[i % sessions], {
      type: 'run_completed',
      runId: `new-run-${i}`,
      createdAt: now.toISOString(),
      durationMs: i + 1
    })
    start = performance.now()
    const incremental = getHomeActivity(now)
    incrementalMs.push(performance.now() - start)
    start = performance.now()
    const full = previousHomeActivity(now)
    previousMs.push(performance.now() - start)
    assert.deepEqual(incremental, full)
  }
  const fullScanMedianMs = median(previousMs)
  const unchangedMedianMs = median(unchangedMs)
  const changedMedianMs = median(incrementalMs)
  console.log(
    JSON.stringify(
      {
        sessions,
        terminalRuns: runsPerSession * sessions,
        samples: 11,
        coldMs,
        fullScanMedianMs,
        unchangedMedianMs,
        changedMedianMs,
        unchangedSpeedup: fullScanMedianMs / unchangedMedianMs,
        changedSpeedup: fullScanMedianMs / changedMedianMs
      },
      null,
      2
    )
  )
} finally {
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR
  else process.env.PI_CODING_AGENT_DIR = previousDir
  rmSync(phiDir, { recursive: true, force: true })
}
