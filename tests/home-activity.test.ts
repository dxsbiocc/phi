import assert from 'node:assert/strict'
import fs, { mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'

import { getHomeActivity } from '../src/main/agent/session/home-activity'
import {
  appendIndexedSessionEvent,
  CompactActivityEvents,
  invalidateSessionActivityFile,
  MAX_ACTIVITY_CACHE_COST,
  MAX_ACTIVITY_PROJECTIONS,
  readSessionActivityIndex,
  SessionActivityProjection
} from '../src/main/agent/session/session-activity-index'
import type { SessionActivityEvent } from '../src/main/agent/session/session-activity-index'
import type { HomeActivitySummary, HomeActivityDay } from '../src/shared/homeActivityTypes'
import {
  appendSessionEvent,
  createPhiSession,
  deletePhiSession,
  forkPhiSession,
  getSessionDir,
  listPhiSessions,
  readSessionEvents,
  updateSessionManifest,
  type StoredSessionEvent
} from '../src/main/agent/session/session-store'

function withPhiDir<T>(callback: () => T): T {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-home-activity-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    return callback()
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previous
    }
    rmSync(phiDir, { recursive: true, force: true })
  }
}

function localDate(year: number, month: number, day: number, hour = 12): Date {
  return new Date(year, month - 1, day, hour)
}

function createSession(kind: 'ordinary' | 'project', projectId?: string): string {
  return createPhiSession({
    kind,
    ...(projectId ? { projectId } : {}),
    cwd: kind === 'project' ? '/project' : '/workspace',
    cwdRealPath: kind === 'project' ? '/project' : '/workspace',
    permissionMode: kind === 'project' ? 'ask' : 'auto'
  }).sessionId
}

test('home activity aggregates terminal runs across ordinary and project sessions', () => {
  withPhiDir(() => {
    const ordinary = createSession('ordinary')
    const project = createSession('project', 'project-1')

    appendSessionEvent(ordinary, {
      type: 'run_completed',
      runId: 'completed-today',
      createdAt: localDate(2026, 10, 9).toISOString(),
      durationMs: 30 * 60_000
    })
    appendSessionEvent(project, {
      type: 'run_failed',
      runId: 'failed-yesterday',
      createdAt: localDate(2026, 10, 8).toISOString(),
      durationMs: 10 * 60_000
    })
    appendSessionEvent(project, {
      type: 'run_completed',
      runId: 'completed-today',
      createdAt: localDate(2026, 10, 9).toISOString(),
      durationMs: 30 * 60_000
    })
    appendSessionEvent(project, {
      type: 'run_interrupted',
      runId: 'interrupted-spring',
      createdAt: localDate(2026, 3, 2).toISOString(),
      durationMs: 5 * 60_000
    })
    appendSessionEvent(project, {
      type: 'assistant_message_finalized',
      runId: 'not-a-run-terminal',
      createdAt: localDate(2026, 10, 9).toISOString(),
      durationMs: 999_999
    })

    const summary = getHomeActivity(localDate(2026, 10, 9, 18))
    assert.equal(summary.dayBuckets.length, 371)
    assert.deepEqual(summary.periods.week, {
      durationMs: 40 * 60_000,
      completedRuns: 1,
      totalRuns: 2,
      activeDays: 2
    })
    assert.deepEqual(summary.periods.month, summary.periods.week)
    assert.deepEqual(summary.periods.year, {
      durationMs: 45 * 60_000,
      completedRuns: 1,
      totalRuns: 3,
      activeDays: 3
    })

    const today = summary.dayBuckets.find((day) => day.date === '2026-10-09')
    assert.deepEqual(today, {
      date: '2026-10-09',
      durationMs: 30 * 60_000,
      completedRuns: 1,
      totalRuns: 1
    })
  })
})

test('home activity ignores future events and sanitizes invalid durations', () => {
  withPhiDir(() => {
    const sessionId = createSession('ordinary')
    appendSessionEvent(sessionId, {
      type: 'run_completed',
      runId: 'invalid-duration',
      createdAt: localDate(2026, 10, 9).toISOString(),
      durationMs: -1
    })
    appendSessionEvent(sessionId, {
      type: 'run_completed',
      runId: 'future-run',
      createdAt: localDate(2026, 10, 10).toISOString(),
      durationMs: 60_000
    })

    const summary = getHomeActivity(localDate(2026, 10, 9, 18))
    assert.deepEqual(summary.periods.week, {
      durationMs: 0,
      completedRuns: 1,
      totalRuns: 1,
      activeDays: 1
    })
  })
})

test('home activity does not reread unchanged or internally appended histories', () => {
  withPhiDir(() => {
    const sessionId = createSession('ordinary')
    const now = localDate(2026, 10, 9, 18)
    const at = localDate(2026, 10, 9).toISOString()
    appendSessionEvent(sessionId, {
      type: 'run_completed',
      runId: 'first',
      createdAt: at,
      durationMs: 10
    })
    let historyReads = 0
    const originalRead = fs.openSync
    const spy = mock.method(fs, 'openSync', (...args: Parameters<typeof originalRead>) => {
      if (String(args[0]).endsWith('messages.jsonl') && args[1] === 'r') historyReads += 1
      return originalRead(...args)
    })
    syncBuiltinESMExports()
    try {
      assert.equal(getHomeActivity(now).periods.week.durationMs, 10)
      assert.equal(historyReads, 1)
      assert.equal(getHomeActivity(now).periods.week.durationMs, 10)
      assert.equal(historyReads, 1)
      appendSessionEvent(sessionId, {
        type: 'assistant_message_finalized',
        content: 'irrelevant',
        createdAt: at
      })
      appendSessionEvent(sessionId, {
        type: 'run_failed',
        runId: 'second',
        createdAt: at,
        durationMs: 20
      })
      assert.deepEqual(getHomeActivity(now).periods.week, {
        durationMs: 30,
        completedRuns: 1,
        totalRuns: 2,
        activeDays: 1
      })
      assert.equal(historyReads, 1)
      // A later record replaces the existing run, rather than double counting it.
      appendSessionEvent(sessionId, {
        type: 'run_completed',
        runId: 'second',
        createdAt: at,
        durationMs: 40
      })
      assert.equal(getHomeActivity(now).periods.week.durationMs, 50)
      assert.equal(getHomeActivity(now).periods.week.completedRuns, 2)
      assert.equal(historyReads, 1)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('home activity rebuilds on external rewrite, replacement, truncation and missing histories', () => {
  withPhiDir(() => {
    const sessionId = createSession('ordinary')
    const now = localDate(2026, 10, 9, 18)
    const original = appendSessionEvent(sessionId, {
      type: 'run_completed',
      runId: 'run',
      createdAt: localDate(2026, 10, 9).toISOString(),
      durationMs: 10
    })
    const path = join(getSessionDir(sessionId), 'messages.jsonl')
    assert.equal(getHomeActivity(now).periods.week.durationMs, 10)
    writeFileSync(path, `${JSON.stringify({ ...original, durationMs: 20 })}\n`)
    assert.equal(getHomeActivity(now).periods.week.durationMs, 20)
    writeFileSync(`${path}.new`, `${JSON.stringify({ ...original, durationMs: 30 })}\n`)
    renameSync(`${path}.new`, path)
    assert.equal(getHomeActivity(now).periods.week.durationMs, 30)
    writeFileSync(path, '')
    assert.equal(getHomeActivity(now).periods.week.totalRuns, 0)
    rmSync(path)
    assert.equal(getHomeActivity(now).periods.week.totalRuns, 0)
  })
})

test('home activity deduplicates forks and follows deletion of the latest duplicate run', () => {
  withPhiDir(() => {
    const sessionId = createSession('ordinary')
    const now = localDate(2026, 10, 9, 18)
    const at = localDate(2026, 10, 9).toISOString()
    const user = appendSessionEvent(sessionId, {
      type: 'user_message',
      content: 'test',
      createdAt: at
    })
    appendSessionEvent(sessionId, {
      type: 'run_completed',
      runId: 'source',
      createdAt: at,
      durationMs: 10
    })
    assert.equal(getHomeActivity(now).periods.week.durationMs, 10)
    const fork = forkPhiSession(sessionId, user.eventId, '/runtime/fork.jsonl')
    assert.equal(getHomeActivity(now).periods.week.totalRuns, 1)
    appendSessionEvent(fork.sessionId, {
      type: 'run_failed',
      runId: 'source',
      createdAt: localDate(2026, 10, 9, 13).toISOString(),
      durationMs: 20
    })
    assert.deepEqual(getHomeActivity(now).periods.week, {
      durationMs: 20,
      completedRuns: 0,
      totalRuns: 1,
      activeDays: 1
    })
    deletePhiSession(fork.sessionId)
    assert.equal(getHomeActivity(now).periods.week.durationMs, 10)
    deletePhiSession(sessionId)
    assert.equal(getHomeActivity(now).periods.week.totalRuns, 0)
  })
})

// The original full-history algorithm is the oracle. Deliberately do not use
// the incremental index or re-associate its floating-point additions.
function referenceHome(now: Date): HomeActivitySummary {
  const terminal = new Set(['run_completed', 'run_failed', 'run_interrupted'])
  const unique = new Map<string, StoredSessionEvent>()
  for (const { sessionId } of listPhiSessions()) {
    const sessionRuns = new Map<string, StoredSessionEvent>()
    for (const event of readSessionEvents(sessionId)) {
      if (!terminal.has(event.type)) continue
      const key =
        typeof event.runId === 'string' ? event.runId : `${event.sessionId}:${event.eventId}`
      const previous = sessionRuns.get(key)
      if (!previous || previous.createdAt <= event.createdAt) sessionRuns.set(key, event)
    }
    for (const [key, event] of sessionRuns) {
      const previous = unique.get(key)
      if (!previous || previous.createdAt <= event.createdAt) unique.set(key, event)
    }
  }
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const addDays = (date: Date, days: number): Date => {
    const next = new Date(date)
    next.setDate(next.getDate() + days)
    return next
  }
  const key = (date: Date): string =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const end = addDays(today, 1)
  end.setMilliseconds(-1)
  const byDate = new Map<string, HomeActivityDay>()
  for (let day = 0; day < 371; day++) {
    const date = key(addDays(addDays(today, -370), day))
    byDate.set(date, { date, durationMs: 0, totalRuns: 0, completedRuns: 0 })
  }
  const events = Array.from(unique.values()).flatMap((event) => {
    const completedAt = new Date(event.createdAt)
    const duration = event.durationMs
    const durationMs =
      typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0
    return Number.isFinite(completedAt.getTime())
      ? [{ completedAt, durationMs, type: event.type }]
      : []
  })
  for (const { completedAt, durationMs, type } of events) {
    const bucket = byDate.get(key(completedAt))
    if (!bucket || completedAt > end) continue
    bucket.totalRuns++
    if (type === 'run_completed') bucket.completedRuns++
    bucket.durationMs += durationMs
  }
  const period = (start: Date): HomeActivitySummary['periods']['week'] => {
    const summary = { durationMs: 0, completedRuns: 0, totalRuns: 0, activeDays: 0 }
    const dates = new Set<string>()
    for (const { completedAt, durationMs, type } of events) {
      if (completedAt < start || completedAt > end) continue
      summary.totalRuns++
      if (type === 'run_completed') summary.completedRuns++
      summary.durationMs += durationMs
      dates.add(key(completedAt))
    }
    summary.activeDays = dates.size
    return summary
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

test('home activity hot queries and changed run keys never enumerate the terminal history', () => {
  withPhiDir(() => {
    const sessionId = createSession('ordinary')
    const other = createSession('ordinary')
    const now = localDate(2026, 10, 9, 18)
    const at = localDate(2026, 10, 9).toISOString()
    const path = join(getSessionDir(sessionId), 'messages.jsonl')
    const events = Array.from({ length: 10_000 }, (_, index) => ({
      sessionId,
      eventId: `event-${index}`,
      runId: `run-${index}`,
      type: 'run_completed',
      createdAt: at,
      durationMs: 1
    }))
    writeFileSync(path, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`)
    appendSessionEvent(other, {
      type: 'run_completed',
      runId: 'run-0',
      createdAt: at,
      durationMs: 1
    })
    assert.equal(getHomeActivity(now).periods.week.durationMs, 10_000)
    const original = SessionActivityProjection.prototype[Symbol.iterator]
    let enumerations = 0
    SessionActivityProjection.prototype[Symbol.iterator] = function (
      this: SessionActivityProjection
    ) {
      enumerations++
      return original.call(this)
    }
    try {
      assert.deepEqual(getHomeActivity(now), referenceHome(now))
      appendSessionEvent(sessionId, {
        type: 'assistant_message_finalized',
        content: 'only activity order changes',
        createdAt: localDate(2026, 10, 9, 13).toISOString()
      })
      assert.deepEqual(getHomeActivity(now), referenceHome(now))
      appendSessionEvent(sessionId, {
        type: 'run_failed',
        runId: 'run-0',
        createdAt: localDate(2026, 10, 9, 14).toISOString(),
        durationMs: 43
      })
      appendSessionEvent(other, {
        type: 'run_completed',
        runId: 'run-1',
        createdAt: localDate(2026, 10, 9, 14).toISOString(),
        durationMs: 54
      })
      assert.deepEqual(getHomeActivity(now), referenceHome(now))
      assert.equal(enumerations, 0)
    } finally {
      SessionActivityProjection.prototype[Symbol.iterator] = original
    }
  })
})

test('one projection aggregates directly without changing duplicate ordering or fractional durations', () => {
  withPhiDir(() => {
    const sessionId = createSession('ordinary')
    const now = localDate(2026, 10, 9, 18)
    const at = localDate(2026, 10, 9, 13).toISOString()
    for (const [runId, durationMs] of [
      ['first', 0.1],
      ['second', 0.2],
      ['first', 0.3],
      ['third', 0.4]
    ] as const) {
      appendSessionEvent(sessionId, { type: 'run_completed', runId, createdAt: at, durationMs })
    }
    assert.deepEqual(getHomeActivity(now), referenceHome(now))
    appendSessionEvent(sessionId, {
      type: 'run_failed',
      runId: 'second',
      createdAt: localDate(2026, 10, 9, 14).toISOString(),
      durationMs: 0.125
    })
    assert.deepEqual(getHomeActivity(now), referenceHome(now))
  })
})

test('home activity follows tie ordering changes and a future replacement across sessions', () => {
  withPhiDir(() => {
    const first = createSession('ordinary')
    const second = createSession('ordinary')
    const now = localDate(2026, 1, 2, 18)
    const at = localDate(2026, 1, 1).toISOString()
    appendSessionEvent(first, {
      type: 'run_completed',
      runId: 'same',
      createdAt: at,
      durationMs: 10
    })
    appendSessionEvent(second, { type: 'run_failed', runId: 'same', createdAt: at, durationMs: 20 })
    const before = getHomeActivity(now)
    const loser = before.periods.year.durationMs === 10 ? second : first
    const winner = loser === second ? first : second
    appendSessionEvent(winner, {
      type: 'assistant_message_finalized',
      createdAt: localDate(2026, 1, 2).toISOString(),
      content: 'move front'
    })
    assert.deepEqual(getHomeActivity(now), referenceHome(now))
    assert.notEqual(getHomeActivity(now).periods.year.durationMs, before.periods.year.durationMs)
    appendSessionEvent(loser, {
      type: 'run_completed',
      runId: 'same',
      createdAt: localDate(2026, 2, 1).toISOString(),
      durationMs: 30
    })
    assert.equal(getHomeActivity(now).periods.year.totalRuns, 0)
    deletePhiSession(loser)
    assert.deepEqual(getHomeActivity(now), referenceHome(now))
    assert.equal(getHomeActivity(now).periods.year.totalRuns, 1)
  })
})

test('home activity fixed-seed differential covers append, replace, deletion, reorder and clock boundaries', () => {
  for (const durations of [
    [1, 7, 120, 0],
    [0.1, 0.2, 1e16, Number.MAX_SAFE_INTEGER, 1]
  ]) {
    withPhiDir(() => {
      let state = 0x9e3779b9
      const next = (max: number): number => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return (state >>> 8) % max
      }
      const sessions = Array.from({ length: 5 }, () => createSession('ordinary'))
      const timestamps = [
        localDate(2025, 1, 1),
        localDate(2025, 12, 31),
        localDate(2026, 1, 1),
        localDate(2026, 10, 8),
        localDate(2026, 10, 9),
        localDate(2026, 10, 10),
        localDate(2027, 1, 1)
      ]
      const types = [
        'run_completed',
        'run_failed',
        'run_interrupted',
        'assistant_message_finalized'
      ] as const
      for (let step = 0; step < 150; step++) {
        const index = next(sessions.length)
        const sessionId = sessions[index]
        const path = join(getSessionDir(sessionId), 'messages.jsonl')
        const operation = next(10)
        if (operation === 0) {
          deletePhiSession(sessionId)
          sessions[index] = createSession('ordinary')
        } else if (operation < 3) {
          const events = readSessionEvents(sessionId)
          if (events.length && operation === 1) {
            events[next(events.length)].durationMs = durations[next(durations.length)]
          } else events.splice(next(events.length + 1))
          writeFileSync(
            path,
            events.length ? `${events.map((event) => JSON.stringify(event)).join('\n')}\n` : ''
          )
        } else {
          appendSessionEvent(sessionId, {
            type: types[next(types.length)],
            runId: `shared-${next(17)}`,
            createdAt: timestamps[next(timestamps.length)].toISOString(),
            durationMs: durations[next(durations.length)]
          })
        }
        const now =
          step % 9 === 0 ? timestamps[next(timestamps.length)] : localDate(2026, 10, 9, 18)
        assert.deepEqual(
          getHomeActivity(now),
          referenceHome(now),
          `step ${step} durations ${durations}`
        )
      }
    })
  }
})

test('home activity reprojects local dates when the timezone changes and exposes no mutable cached result', () => {
  withPhiDir(() => {
    const previous = process.env.TZ
    try {
      process.env.TZ = 'UTC'
      const now = new Date('2026-10-09T18:00:00Z')
      const sessionId = createSession('ordinary')
      appendSessionEvent(sessionId, {
        type: 'run_completed',
        runId: 'midnight',
        createdAt: '2026-10-09T02:00:00Z',
        durationMs: 13
      })
      const first = getHomeActivity(now)
      assert.deepEqual(first, referenceHome(now))
      first.dayBuckets.at(-1)!.totalRuns = 999
      first.periods.year.durationMs = 999
      assert.deepEqual(getHomeActivity(now), referenceHome(now))
      process.env.TZ = 'America/Los_Angeles'
      const second = getHomeActivity(now)
      assert.deepEqual(second, referenceHome(now))
      assert.equal(second.dayBuckets.at(-1)!.totalRuns, 0)
      assert.equal(second.dayBuckets.at(-2)!.totalRuns, 1)
    } finally {
      if (previous === undefined) delete process.env.TZ
      else process.env.TZ = previous
    }
  })
})

test('numeric day identity matches the date-string oracle across year and DST boundaries', () => {
  withPhiDir(() => {
    const previous = process.env.TZ
    try {
      process.env.TZ = 'America/Los_Angeles'
      const session = createSession('ordinary')
      const now = new Date('2026-11-02T18:00:00Z')
      // Year change, missing local hour in spring, and repeated local hour in
      // autumn must retain the same bucket and summation order as the oracle.
      const times = [
        '2025-12-31T23:59:59.999-08:00',
        '2026-01-01T00:00:00.000-08:00',
        '2026-03-08T01:59:59.999-08:00',
        '2026-03-08T03:00:00.000-07:00',
        '2026-11-01T01:30:00.000-07:00',
        '2026-11-01T01:30:00.000-08:00'
      ]
      for (const [index, at] of times.entries()) {
        appendSessionEvent(session, {
          type: index % 2 === 0 ? 'run_completed' : 'run_failed',
          runId: `boundary-${index}`,
          createdAt: new Date(at).toISOString(),
          durationMs: index + 1
        })
        assert.deepEqual(getHomeActivity(now), referenceHome(now))
      }
    } finally {
      if (previous === undefined) delete process.env.TZ
      else process.env.TZ = previous
    }
  })
})

test('home activity journal overflow rebuilds exact facts without dropping history', () => {
  withPhiDir(() => {
    const sessionId = createSession('ordinary')
    const path = join(getSessionDir(sessionId), 'messages.jsonl')
    const now = localDate(2026, 10, 9, 18)
    assert.equal(getHomeActivity(now).periods.week.totalRuns, 0)
    for (let i = 0; i < 1025; i++) {
      appendIndexedSessionEvent(path, {
        sessionId,
        eventId: `${i}`,
        runId: `event-${i}`,
        type: 'run_completed',
        createdAt: now.toISOString(),
        durationMs: 1
      })
    }
    assert.deepEqual(getHomeActivity(now), referenceHome(now))
    assert.equal(getHomeActivity(now).periods.week.totalRuns, 1025)
  })
})

test('activity projection never caches an oversized or concurrently changed source', () => {
  withPhiDir(() => {
    const sessionId = createSession('ordinary')
    const path = join(getSessionDir(sessionId), 'messages.jsonl')
    const at = localDate(2026, 10, 9).toISOString()
    const event: StoredSessionEvent = {
      sessionId,
      eventId: 'event',
      runId: 'run',
      type: 'run_completed',
      createdAt: at,
      durationMs: 1
    }
    let reads = 0
    const oversized = { ...event, runId: 'x'.repeat(MAX_ACTIVITY_CACHE_COST / 2) }
    const readLarge = (): StoredSessionEvent[] => {
      reads++
      return [oversized]
    }
    assert.equal([...readSessionActivityIndex(path, readLarge)].length, 1)
    assert.equal([...readSessionActivityIndex(path, readLarge)].length, 1)
    assert.equal(reads, 2)
    const changed = readSessionActivityIndex(path, () => {
      writeFileSync(path, `${JSON.stringify(event)}\n`)
      return []
    })
    const stable = readSessionActivityIndex(path, () => [event])
    assert.notEqual(stable.id, changed.id)
    assert.equal(
      stable,
      readSessionActivityIndex(path, () => assert.fail('must reuse unchanged source'))
    )
    assert.equal(
      stable.takeUnretainedEvents(),
      undefined,
      'cache-owned projections are not consumed'
    )
    assert.equal(stable.get('run')?.durationMs, 1)
    invalidateSessionActivityFile(path)
  })
})

test('over-budget sessions reuse only a witnessed ordered summary and consume an evicted first map', () => {
  withPhiDir(() => {
    const first = createSession('ordinary')
    const second = createSession('ordinary')
    // Overflow the real projection-count budget without a massive fixture.
    const others = Array.from({ length: MAX_ACTIVITY_PROJECTIONS - 1 }, () =>
      createSession('ordinary')
    )
    const now = localDate(2040, 10, 9, 18)
    const at = localDate(2040, 10, 9, 12).toISOString()
    const later = localDate(2040, 10, 9, 13).toISOString()
    for (const [sessionId, runId, durationMs, createdAt] of [
      [first, 'first', 0.1, later],
      [first, 'tie', 1e16, later],
      [second, 'second', 0.2, at],
      [second, 'tie', 0.3, later]
    ] as const) {
      appendSessionEvent(sessionId, { type: 'run_completed', runId, createdAt, durationMs })
    }
    // Establish registry order with an irrelevant later event; the shared key and
    // fractional durations make both winner selection and summation order matter.
    appendSessionEvent(first, {
      type: 'assistant_message_finalized',
      createdAt: localDate(2040, 10, 9, 14).toISOString(),
      content: 'front'
    })
    const originalTake = SessionActivityProjection.prototype.takeUnretainedEvents
    let adoptedSize = 0
    const take = mock.method(
      SessionActivityProjection.prototype,
      'takeUnretainedEvents',
      function (this: SessionActivityProjection) {
        const result = originalTake.call(this)
        if (result) adoptedSize = result.size
        return result
      }
    )
    let reads = 0
    const originalOpen = fs.openSync
    let corruptReads = 0
    const corruptPath = join(getSessionDir(others[0]), 'messages.jsonl')
    const firstPath = join(getSessionDir(first), 'messages.jsonl')
    let rewriteDuringRead = false
    const spy = mock.method(fs, 'openSync', (...args: Parameters<typeof originalOpen>) => {
      if (String(args[0]).endsWith('messages.jsonl') && args[1] === 'r') {
        reads++
        if (String(args[0]) === corruptPath) corruptReads++
        if (String(args[0]) === firstPath && rewriteDuringRead) {
          rewriteDuringRead = false
          writeFileSync(
            firstPath,
            `${JSON.stringify({
              sessionId: first,
              eventId: 'concurrent',
              runId: 'concurrent',
              type: 'run_completed',
              createdAt: at,
              durationMs: 5
            })}\n`
          )
        }
      }
      return originalOpen(...args)
    })
    syncBuiltinESMExports()
    try {
      const expected = referenceHome(now)
      assert.deepEqual(getHomeActivity(now), expected)
      assert.equal(
        adoptedSize,
        2,
        'the first projection is already evicted and can lend its actual map'
      )
      const afterCold = reads
      assert.deepEqual(getHomeActivity(now), expected)
      assert.equal(reads, afterCold, 'unchanged overflow metadata reads no logs')

      const raw = fs.readFileSync(firstPath, 'utf8')
      const replacement = raw.replace('"durationMs":0.1', '"durationMs":0.4')
      assert.notEqual(replacement, raw)
      assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(raw))
      writeFileSync(firstPath, replacement)
      const rewritten = getHomeActivity(now)
      assert.ok(reads > afterCold, 'same-length history rewrite invalidates the metadata witness')
      assert.deepEqual(rewritten, referenceHome(now))

      // An order change confined to the manifest, without changing any logs,
      // still changes the equal-time winner and therefore invalidates the witness.
      const beforeReorder = reads
      updateSessionManifest(second, {
        lastActivityAt: localDate(2040, 10, 9, 15).toISOString()
      })
      const reordered = getHomeActivity(now)
      assert.ok(reads > beforeReorder)
      assert.notDeepEqual(reordered, rewritten)
      assert.deepEqual(reordered, referenceHome(now))

      // A rewrite during a full read can produce an ordinary result but must
      // never establish a cache witness for the whole set of source files.
      invalidateSessionActivityFile(firstPath)
      rewriteDuringRead = true
      const laterNow = localDate(2040, 10, 11, 18)
      getHomeActivity(laterNow)
      assert.equal(rewriteDuringRead, false)
      const afterConcurrent = reads
      const afterConcurrentSummary = getHomeActivity(laterNow)
      assert.ok(reads > afterConcurrent, 'changed read must not establish a witness')
      assert.deepEqual(afterConcurrentSummary, referenceHome(laterNow))

      const beforeClock = reads
      const newNow = localDate(2040, 10, 10, 18)
      const shifted = getHomeActivity(newNow)
      assert.ok(reads > beforeClock, 'clock-window change rebuilds')
      assert.deepEqual(shifted, referenceHome(newNow))

      // A corrupted source may be temporarily skipped, never used to establish an
      // overflow result witness. Keeping every other file unchanged must still retry it.
      writeFileSync(corruptPath, '{not json}\n')
      getHomeActivity(now)
      const failed = corruptReads
      getHomeActivity(now)
      assert.ok(corruptReads > failed, 'failed history is not hidden by the summary cache')
      writeFileSync(corruptPath, '')
      assert.deepEqual(getHomeActivity(now), referenceHome(now))

      deletePhiSession(others.at(-1)!)
      assert.deepEqual(getHomeActivity(now), referenceHome(now))
    } finally {
      take.mock.restore()
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('packed activity blocks preserve insertion order, exact values and replacement slots', () => {
  const compact = new CompactActivityEvents()
  const oracle = new Map<string, SessionActivityEvent>()
  for (let i = 0; i < 8194; i++) {
    const event: SessionActivityEvent = {
      key: `key-${i}`,
      type: i % 3 === 0 ? 'run_completed' : i % 3 === 1 ? 'run_failed' : 'run_interrupted',
      createdAt: new Date(Date.UTC(2026, 9, 9, 12, 0, 0, i)).toISOString(),
      durationMs: i % 7 === 0 ? 0.1 : i % 11 === 0 ? 1e100 : i
    }
    compact.set(event)
    oracle.set(event.key, event)
  }
  for (const slot of [0, 15, 16, 31, 32, 4095, 4096, 8191, 8192]) {
    const key = `key-${slot}`
    const old = compact.get(key)!
    const next: SessionActivityEvent = {
      ...old,
      createdAt: '2026-10-10T12:00:00.000Z',
      durationMs: 0.125,
      type: 'run_failed'
    }
    compact.set(next)
    oracle.set(key, next)
    assert.notEqual(old.createdAt, next.createdAt, 'published previous value is not mutated')
    assert.deepEqual(compact.get(key), oracle.get(key))
  }
  assert.equal(compact.size, oracle.size)
  assert.deepEqual([...compact.values()], [...oracle.values()])
  assert.equal(compact.get('absent'), undefined)
})

test('packed multi-session cold fallback retains malformed timestamp comparisons and fractional sum order', () => {
  withPhiDir(() => {
    const first = createSession('ordinary')
    const second = createSession('ordinary')
    const now = localDate(2026, 10, 9, 18)
    const at = localDate(2026, 10, 9).toISOString()
    // Non-string timestamps already force overflow in the cache estimator.
    // Keep the raw value; coercing them to strings or numeric epoch changes <=.
    const times: unknown[] = [at, Date.parse(at), null, ['2026-10-09'], 'invalid-date', undefined]
    for (const [source, sid] of [first, second].entries()) {
      const records = Array.from({ length: 4102 }, (_, i) => ({
        sessionId: sid,
        eventId: `${source}-${i}`,
        runId: `shared-${i % 4098}`,
        createdAt: times[(i + source) % times.length],
        type: i % 3 === 0 ? 'run_completed' : 'run_failed',
        durationMs: i % 5 === 0 ? 1e16 : i % 2 === 0 ? 0.1 : 0.125
      }))
      writeFileSync(
        join(getSessionDir(sid), 'messages.jsonl'),
        `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
      )
    }
    assert.deepEqual(getHomeActivity(now), referenceHome(now))
    assert.deepEqual(getHomeActivity(now), referenceHome(now))
  })
})
