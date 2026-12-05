import assert from 'node:assert/strict'
import fs, { mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'
import { readPhiTimelineMessages } from '../src/main/agent/session/phi-timeline-messages'
import { phiOnlySessionPath } from '../src/main/agent/session/session-path'
import {
  appendSessionEvent,
  createPhiSession,
  getSessionDir
} from '../src/main/agent/session/session-store'

function withPhiDir(callback: () => void): void {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-timeline-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    callback()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(phiDir, { recursive: true, force: true })
  }
}

function createSession(cwd: string, runtimeSessionPath?: string): string {
  return createPhiSession({
    kind: 'ordinary',
    cwd,
    cwdRealPath: cwd,
    permissionMode: 'auto',
    runtimeSessionPath
  }).sessionId
}

test('canonical timeline lookup does not enumerate the session registry', () => {
  withPhiDir(() => {
    const sessionId = createSession('/workspace')
    const message = appendSessionEvent(sessionId, { type: 'user_message', content: 'hello' })
    const spy = mock.method(fs, 'readdirSync', () => {
      throw new Error('canonical lookup must not enumerate session directories')
    })
    syncBuiltinESMExports()
    try {
      assert.deepEqual(readPhiTimelineMessages(null, '/workspace', sessionId), [
        { ...message, source: 'phi', preferPhiTimeline: true }
      ])
      assert.deepEqual(readPhiTimelineMessages(null, '/workspace', 'missing-session'), [])
      assert.equal(spy.mock.callCount(), 0)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('kernel logical paths use the canonical identity and never merge legacy aliases', () => {
  withPhiDir(() => {
    const sessionId = createSession('/workspace')
    const path = phiOnlySessionPath(sessionId)
    const alias = createSession('/workspace', path)
    const message = appendSessionEvent(sessionId, { type: 'user_message', content: 'canonical' })
    appendSessionEvent(alias, { type: 'user_message', content: 'unrelated' })
    const spy = mock.method(fs, 'readdirSync', () => {
      throw new Error('logical path lookup must not enumerate session directories')
    })
    syncBuiltinESMExports()
    try {
      const expected = [{ ...message, source: 'phi', preferPhiTimeline: true }]
      assert.deepEqual(readPhiTimelineMessages(path, '/workspace', sessionId), expected)
      assert.deepEqual(readPhiTimelineMessages(path, '/workspace'), expected)
      assert.deepEqual(readPhiTimelineMessages(phiOnlySessionPath('missing'), '/workspace'), [])
      assert.equal(spy.mock.callCount(), 0)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test(
  'direct timeline lookup preserves the registry directory boundary',
  { skip: process.platform === 'win32' },
  () => {
    withPhiDir(() => {
      const sessionId = createSession('/workspace')
      appendSessionEvent(sessionId, { type: 'user_message', content: 'moved' })
      const path = getSessionDir(sessionId)
      const moved = join(path, '..', '..', 'moved-session')
      renameSync(path, moved)
      symlinkSync(moved, path)
      assert.deepEqual(readPhiTimelineMessages(null, '/workspace', sessionId), [])
    })
  }
)

test('legacy runtime matches and explicit canonical session are unioned with one registry scan', () => {
  withPhiDir(() => {
    const runtime = '/runtime/session.jsonl'
    const first = createSession('/workspace', runtime)
    const second = createSession('/workspace', runtime)
    const explicit = createSession('/workspace')
    const unrelated = createSession('/other', runtime)
    const firstMessage = appendSessionEvent(first, {
      type: 'user_message',
      content: 'first',
      createdAt: '2026-10-01T08:00:00Z'
    })
    const secondMessage = appendSessionEvent(second, {
      type: 'user_message',
      content: 'second',
      createdAt: '2026-10-01T09:00:00Z'
    })
    const explicitMessage = appendSessionEvent(explicit, {
      type: 'assistant_message_finalized',
      content: 'explicit',
      createdAt: '2026-10-01T10:00:00Z'
    })
    appendSessionEvent(unrelated, { type: 'user_message', content: 'unrelated' })
    const original = fs.readdirSync
    const spy = mock.method(fs, 'readdirSync', original)
    syncBuiltinESMExports()
    try {
      assert.deepEqual(
        readPhiTimelineMessages(runtime, '/workspace', explicit),
        [firstMessage, secondMessage, explicitMessage].map((message) => ({
          ...message,
          source: 'phi',
          preferPhiTimeline: true
        }))
      )
      assert.equal(spy.mock.callCount(), 1)
      assert.equal(readPhiTimelineMessages(runtime, '/workspace', first).length, 2)
      assert.equal(spy.mock.callCount(), 2)
      assert.deepEqual(readPhiTimelineMessages('/missing', '/workspace'), [])
      assert.equal(spy.mock.callCount(), 3)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})
