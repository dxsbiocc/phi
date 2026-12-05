/** Compare the previous exact overflow merge with the current Home query.
 * node --import ./scripts/test-loader.mjs scripts/bench-home-activity-overflow.ts
 * 2×220,000 terminal records, 5% shared keys, mixed integer/fractional duration.
 * Each before/after measurement runs in its own Node process.
 * To compare production storage across revisions, run this command on each
 * revision with PHI_ACTIVITY_BENCH_CURRENT_ONLY=1, using identical fixture
 * options. PHI_ACTIVITY_BENCH_RUNS_PER_SESSION=500000 and
 * PHI_ACTIVITY_BENCH_UNIQUE_TIMES=1 select the million-record unique-time case.
 * The previousOverflow reference uses the current per-session projection;
 * it does not measure a previous revision's representation. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import type {
  HomeActivityDay,
  HomeActivityPeriodSummary,
  HomeActivitySummary
} from '../src/shared/homeActivityTypes'
import { getHomeActivity } from '../src/main/agent/session/home-activity'
import type { SessionActivityEvent } from '../src/main/agent/session/session-activity-index'
import {
  createPhiSession,
  getMessagesPath,
  listPhiSessions,
  readSessionActivityEvents
} from '../src/main/agent/session/session-store'

function dayOffset(date: Date, days: number): Date {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

function dateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function previousOverflow(now: Date): HomeActivitySummary {
  const unique = new Map<string, SessionActivityEvent>()
  for (const source of readSessionActivityEvents(
    listPhiSessions().map((manifest) => manifest.sessionId)
  )) {
    for (const event of source) {
      const old = unique.get(event.key)
      if (!old || old.createdAt <= event.createdAt) unique.set(event.key, event)
    }
  }
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const end = dayOffset(today, 1)
  end.setMilliseconds(-1)
  const calendarStart = dayOffset(today, -370)
  const days = new Map<string, HomeActivityDay>()
  for (let i = 0; i < 371; i++) {
    const date = dateKey(dayOffset(calendarStart, i))
    days.set(date, { date, durationMs: 0, completedRuns: 0, totalRuns: 0 })
  }
  const period = (
    start: Date
  ): HomeActivityPeriodSummary & { start: Date; active: Set<string> } => ({
    durationMs: 0,
    completedRuns: 0,
    totalRuns: 0,
    activeDays: 0,
    start,
    active: new Set()
  })
  const periods = {
    week: period(dayOffset(today, -((today.getDay() + 6) % 7))),
    month: period(new Date(today.getFullYear(), today.getMonth(), 1)),
    year: period(new Date(today.getFullYear(), 0, 1))
  }
  const add = (
    counts: HomeActivityDay | HomeActivityPeriodSummary,
    event: SessionActivityEvent
  ): void => {
    counts.totalRuns++
    if (event.type === 'run_completed') counts.completedRuns++
    counts.durationMs += event.durationMs
  }
  for (const event of unique.values()) {
    const completedAt = new Date(event.createdAt)
    if (!Number.isFinite(completedAt.getTime()) || completedAt > end) continue
    const key = dateKey(completedAt)
    const day = days.get(key)
    if (day) add(day, event)
    for (const value of Object.values(periods)) {
      if (completedAt < value.start) continue
      add(value, event)
      value.active.add(key)
      value.activeDays = value.active.size
    }
  }
  const strip = ({
    durationMs,
    completedRuns,
    totalRuns,
    activeDays
  }: HomeActivityPeriodSummary): HomeActivityPeriodSummary => ({
    durationMs,
    completedRuns,
    totalRuns,
    activeDays
  })
  return {
    generatedAt: now.toISOString(),
    dayBuckets: [...days.values()],
    periods: { week: strip(periods.week), month: strip(periods.month), year: strip(periods.year) }
  }
}

function generateFixture(): void {
  const dates = Array.from({ length: 371 }, (_, i) =>
    dayOffset(new Date(2026, 9, 9, 12), -i).getTime()
  )
  const runs = Number(process.env.PHI_ACTIVITY_BENCH_RUNS_PER_SESSION ?? 220_000)
  assert(Number.isSafeInteger(runs) && runs > 0, 'Invalid runs per session')
  const uniqueTimes = process.env.PHI_ACTIVITY_BENCH_UNIQUE_TIMES === '1'
  for (let sid = 0; sid < 2; sid++) {
    const { sessionId } = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    for (let start = 0; start < runs; start += 4096) {
      const batch: string[] = []
      for (let i = start; i < Math.min(start + 4096, runs); i++) {
        batch.push(
          JSON.stringify({
            sessionId,
            eventId: `${sid}-evt-${i}`,
            runId: i % 20 === 0 ? `shared-${i}` : `${sid}-run-${i}`,
            type: i % 7 === 0 ? 'run_failed' : 'run_completed',
            createdAt: new Date(
              dates[i % 371] + (uniqueTimes ? Math.floor(i / 371) : 0)
            ).toISOString(),
            durationMs: i % 9 === 0 ? 0.1 : (i % 100) + sid + 1
          })
        )
      }
      appendFileSync(getMessagesPath(sessionId), `${batch.join('\n')}\n`)
    }
  }
}

function measure(mode: 'before' | 'after'): void {
  const read = mode === 'before' ? previousOverflow : getHomeActivity
  const now = new Date(2026, 9, 9, 18)
  const start = performance.now()
  const cold = read(now)
  const coldMs = performance.now() - start
  const coldPeakKiB = process.resourceUsage().maxRSS
  const hotStart = performance.now()
  const hot = read(now)
  const hotMs = performance.now() - hotStart
  const peakKiB = process.resourceUsage().maxRSS
  assert.deepEqual(hot, cold)
  console.log(
    JSON.stringify({
      mode,
      coldMs,
      hotMs,
      coldPeakKiB,
      peakKiB,
      digest: createHash('sha256').update(JSON.stringify(cold)).digest('hex')
    })
  )
}

function run(): void {
  const agentDir = mkdtempSync(joinDir())
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = agentDir
  try {
    generateFixture()
    let digest: string | undefined
    const modes =
      process.env.PHI_ACTIVITY_BENCH_CURRENT_ONLY === '1'
        ? (['after'] as const)
        : (['before', 'after'] as const)
    for (let rep = 0; rep < 3; rep++) {
      for (const mode of modes) {
        const result = spawnSync(
          process.execPath,
          ['--import', resolve('scripts/test-loader.mjs'), fileURLToPath(import.meta.url), mode],
          { encoding: 'utf8', env: process.env }
        )
        assert.equal(result.status, 0, result.stderr)
        const sample = JSON.parse(result.stdout)
        digest ??= sample.digest
        assert.equal(sample.digest, digest)
        console.log(JSON.stringify(sample))
      }
    }
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(agentDir, { recursive: true, force: true })
  }
}
function joinDir(): string {
  return resolve(tmpdir(), 'phi-home-overflow-')
}
const mode = process.argv[2]
if (mode === 'before' || mode === 'after') measure(mode)
else run()
