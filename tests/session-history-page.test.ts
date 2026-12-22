import assert from 'node:assert/strict'
import fs, {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'
import { SessionHistoryPager } from '../src/main/agent/session/session-history-page'
import { readPhiTimelineMessages } from '../src/main/agent/session/phi-timeline-messages'
import {
  appendSessionEvent,
  createPhiSession,
  findPhiSessionById,
  getMessagesPath,
  updateSessionManifest
} from '../src/main/agent/session/session-store'
import type {
  PhiSessionManifest,
  StoredSessionEvent
} from '../src/main/agent/session/session-store'
import { chatItemsFromSessionMessages } from '../src/renderer/src/lib/chatItems'

type Fixture = {
  file: string
  manifest: PhiSessionManifest
  events: StoredSessionEvent[]
  identity: { path: string; sessionGeneration: number }
}

function withFixture(callback: (fixture: Fixture) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'phi-history-page-'))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = dir
  try {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: dir,
      cwdRealPath: dir,
      permissionMode: 'auto'
    })
    const file = getMessagesPath(session.sessionId)
    const events: StoredSessionEvent[] = []
    const push = (runId: string, value: Record<string, unknown> & { type: string }): void => {
      events.push({
        ...value,
        runId,
        sessionId: session.sessionId,
        eventId: `event-${events.length}`,
        createdAt: new Date(1700000000000 + events.length).toISOString()
      })
    }
    for (let i = 0; i < 45; i += 1) {
      const runId = `run-${i}`
      const toolCallId = `tool-${i}`
      const approvalId = `approval-${i}`
      push(runId, { type: 'user_message', content: `问 ${i}` })
      push(runId, { type: 'run_started' })
      push(runId, { type: 'assistant_thinking_completed', content: 'thinking' })
      push(runId, { type: 'approval_requested', toolCallId, approvalId, toolName: 'bash' })
      push(runId, { type: 'approval_approved', toolCallId, approvalId })
      push(runId, { type: 'tool_call_started', toolCallId, toolName: 'bash' })
      push(runId, {
        type: 'tool_call_completed',
        toolCallId,
        output: '输出'.repeat(120),
        details: { kind: 'ui_blocks' }
      })
      push(runId, { type: 'context_compacted', action: 'compact' })
      push(runId, { type: 'assistant_message_finalized', content: `Reply ${i}` })
      push(runId, {
        type: 'files_presented',
        files: [{ path: 'result.csv', displayPath: 'result.csv', bytes: 10 }]
      })
      push(runId, { type: 'run_completed', durationMs: 1 })
      push(runId, {
        type: 'workspace_changes',
        files: [{ path: 'result.csv', displayPath: 'result.csv', status: 'added' }]
      })
    }
    writeFileSync(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n')
    const manifest = updateSessionManifest(session.sessionId, { messageCount: events.length })
    callback({
      file,
      manifest,
      events,
      identity: { path: `phi-session:${session.sessionId}`, sessionGeneration: 7 }
    })
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeEvents(fixture: Fixture): void {
  writeFileSync(
    fixture.file,
    fixture.events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  )
}

function siblingFixture(fixture: Fixture): Fixture {
  const session = createPhiSession({
    kind: 'ordinary',
    cwd: fixture.manifest.cwd,
    cwdRealPath: fixture.manifest.cwd,
    permissionMode: 'auto'
  })
  const events = fixture.events.map((event) => ({ ...event, sessionId: session.sessionId }))
  const file = getMessagesPath(session.sessionId)
  writeFileSync(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n')
  return {
    file,
    events,
    manifest: updateSessionManifest(session.sessionId, { messageCount: events.length }),
    identity: { path: `phi-session:${session.sessionId}`, sessionGeneration: 7 }
  }
}

function withReadCounter(callback: (takeBytes: () => number) => void): void {
  const original = fs.readSync
  let bytes = 0
  const spy = mock.method(fs, 'readSync', (...args: Parameters<typeof original>) => {
    const count = original(...args)
    bytes += count
    return count
  })
  syncBuiltinESMExports()
  try {
    callback(() => {
      const result = bytes
      bytes = 0
      return result
    })
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
  }
}

test('repeated cross-session selection reuses only the exact immutable index and issues a fresh cursor', () => {
  withFixture((first) => {
    const second = siblingFixture(first)
    const pager = new SessionHistoryPager()
    withReadCounter((takeBytes) => {
      const firstPage = pager.begin(first.identity, first.manifest, first.file)
      assert.ok(firstPage?.historyPage.before)
      assert.ok(takeBytes() > statSync(first.file).size)
      assert.ok(pager.begin(second.identity, second.manifest, second.file))
      assert.ok(takeBytes() > statSync(second.file).size)
      const selected = { ...first.identity, sessionGeneration: 8 }
      const warmed = pager.begin(selected, first.manifest, first.file)
      assert.ok(warmed?.historyPage.before)
      const warmBytes = takeBytes()
      assert.ok(
        warmBytes > 0 && warmBytes < statSync(first.file).size / 2,
        `warm read ${warmBytes}`
      )
      assert.deepEqual(warmed.messages, firstPage.messages)
      assert.notEqual(warmed.historyPage.version, firstPage.historyPage.version)
      assert.equal(
        pager.page(
          { ...first.identity, ...firstPage.historyPage, before: firstPage.historyPage.before },
          first.manifest
        ),
        null
      )
      assert.ok(
        pager.page(
          { ...selected, ...warmed.historyPage, before: warmed.historyPage.before },
          first.manifest
        )
      )
      pager.clear()
    })
  })
})

test('deterministic ineligible histories are cached but I/O failures never are', () => {
  withFixture((fixture) => {
    const pager = new SessionHistoryPager()
    const original = fixture.events[fixture.events.length - 1].type
    fixture.events[fixture.events.length - 1].type = 'unfamiliar-event'
    writeEvents(fixture)
    withReadCounter((takeBytes) => {
      assert.equal(pager.begin(fixture.identity, fixture.manifest, fixture.file), null)
      assert.ok(takeBytes() >= statSync(fixture.file).size)
      assert.equal(pager.begin(fixture.identity, fixture.manifest, fixture.file), null)
      assert.equal(
        takeBytes(),
        0,
        'stable semantic negative skips scan; caller still reads full authority'
      )
    })
    fixture.events[fixture.events.length - 1].type = original
    writeEvents(fixture)
    const originalOpen = fs.openSync
    const spy = mock.method(fs, 'openSync', (...args: Parameters<typeof originalOpen>) => {
      if (args[0] === fixture.file) throw new Error('read temporarily unavailable')
      return originalOpen(...args)
    })
    syncBuiltinESMExports()
    try {
      assert.equal(pager.begin(fixture.identity, fixture.manifest, fixture.file), null)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
    withReadCounter((takeBytes) => {
      assert.ok(pager.begin(fixture.identity, fixture.manifest, fixture.file))
      assert.ok(takeBytes() > statSync(fixture.file).size)
    })
    pager.clear()
  })
})

test('same-size rewrite (even restoring mtime), rotation and owner writes force a fresh full proof', () => {
  withFixture((fixture) => {
    const { file, manifest, identity } = fixture
    const pager = new SessionHistoryPager()
    assert.ok(pager.begin(identity, manifest, file))
    pager.clear()
    const stamp = statSync(file)
    const raw = readFileSync(file, 'utf-8')
    const rewritten = raw.replace('Reply 0', 'Other 0')
    assert.equal(Buffer.byteLength(raw), Buffer.byteLength(rewritten))
    writeFileSync(file, rewritten)
    utimesSync(file, stamp.atime, stamp.mtime)
    withReadCounter((takeBytes) => {
      assert.ok(pager.begin(identity, manifest, file))
      assert.ok(takeBytes() > statSync(file).size)
      pager.clear()
      renameSync(file, `${file}.old`)
      writeFileSync(file, readFileSync(`${file}.old`))
      assert.ok(pager.begin(identity, manifest, file))
      assert.ok(takeBytes() > statSync(file).size)
      pager.clear()
      appendNewRun(fixture)
      appendSessionEvent(manifest.sessionId, {
        type: 'assistant_message_finalized',
        runId: 'new-active-run',
        content: 'new answer'
      })
      appendSessionEvent(
        manifest.sessionId,
        { type: 'run_completed', runId: 'new-active-run' },
        { status: 'idle', currentRunId: undefined }
      )
      const latest = findPhiSessionById(manifest.sessionId)!
      takeBytes()
      const page = pager.begin(identity, latest, file)
      assert.ok(page)
      assert.ok(takeBytes() > statSync(file).size)
      assert.ok(
        page.messages.some((message) => (message as { content?: string }).content === 'new answer')
      )
      pager.clear()
    })
  })
})

test('positive index cache is byte-bounded and promotes recently selected entries', () => {
  withFixture((template) => {
    const fixtures = Array.from({ length: 9 }, () => siblingFixture(template))
    const pager = new SessionHistoryPager()
    for (const fixture of fixtures)
      assert.ok(pager.begin(fixture.identity, fixture.manifest, fixture.file))
    const newest = fixtures[fixtures.length - 1]
    const oldest = fixtures[0]
    withReadCounter((takeBytes) => {
      assert.ok(pager.begin(newest.identity, newest.manifest, newest.file))
      assert.ok(takeBytes() < statSync(newest.file).size / 2)
      assert.ok(pager.begin(oldest.identity, oldest.manifest, oldest.file))
      assert.ok(
        takeBytes() > statSync(oldest.file).size,
        'old positive index exceeded retained byte budget'
      )
    })
    pager.clear()
  })
})

function appendNewRun(fixture: Fixture, runId = 'new-active-run'): PhiSessionManifest {
  appendSessionEvent(fixture.manifest.sessionId, {
    type: 'user_message',
    runId,
    content: 'new prompt'
  })
  appendSessionEvent(
    fixture.manifest.sessionId,
    { type: 'run_started', runId },
    {
      status: 'running',
      currentRunId: runId
    }
  )
  const current = findPhiSessionById(fixture.manifest.sessionId)
  assert.ok(current)
  return current
}

test('trusted app append preserves old pages during only the witnessed active run', () => {
  withFixture((fixture) => {
    const { identity, manifest, file } = fixture
    const pager = new SessionHistoryPager()
    const first = pager.begin(identity, manifest, file)
    assert.ok(first?.historyPage.before)
    const request = {
      ...identity,
      version: first.historyPage.version,
      before: first.historyPage.before
    }
    const oldPage = pager.page(request, manifest)
    assert.ok(oldPage)
    assert.equal(pager.page(request, manifest, true), null, 'no persisted new run witness yet')
    const active = appendNewRun(fixture)
    assert.equal(pager.page(request, { ...active, currentRunId: 'other' }, true), null)
    assert.equal(pager.page(request, manifest, true), null, 'stale manifest count')
    const original = fs.readSync
    let readBytes = 0
    const spy = mock.method(fs, 'readSync', (...args: Parameters<typeof original>) => {
      const count = original(...args)
      readBytes += count
      return count
    })
    syncBuiltinESMExports()
    try {
      const fileBytes = readFileSync(file).byteLength
      readBytes = 0
      assert.deepEqual(pager.page(request, active, true), oldPage)
      assert.ok(readBytes > fileBytes, 'first page on a changed stamp verifies witnessed bytes')
      readBytes = 0
      assert.deepEqual(pager.page(request, active, true), oldPage)
      assert.ok(readBytes > 0 && readBytes < fileBytes / 2, 'same stamp reads page only')
      readBytes = 0
      appendSessionEvent(manifest.sessionId, {
        type: 'assistant_message_finalized',
        runId: 'new-active-run',
        content: 'live answer'
      })
      assert.equal(readBytes, 0, 'normal witnessed appends never reread the historical prefix')
      const latest = findPhiSessionById(manifest.sessionId)!
      assert.deepEqual(pager.page(request, latest, true), oldPage)
      appendSessionEvent(
        manifest.sessionId,
        { type: 'run_completed', runId: 'new-active-run' },
        {
          status: 'idle',
          currentRunId: undefined
        }
      )
      assert.deepEqual(pager.page(request, findPhiSessionById(manifest.sessionId)!), oldPage)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
      pager.clear()
    }
  })
})

test('app append witness rejects old run/tool/approval identity, retry and non-monotonic history', () => {
  const invalid: Array<{ type: string; [key: string]: unknown }> = [
    { type: 'tool_call_started', toolCallId: 'tool-0', toolName: 'bash' },
    { type: 'approval_requested', approvalId: 'approval-0' },
    { type: 'user_message_retry', content: 'old turn' },
    { type: 'agent_execution_started', toolCallId: 'child' },
    {
      type: 'assistant_message_finalized',
      content: 'out of order',
      createdAt: '2020-01-01T00:00:00.000Z'
    },
    { type: 'files_presented', runId: 'run-0', files: [] }
  ]
  for (const event of invalid) {
    withFixture((fixture) => {
      const { identity, manifest, file } = fixture
      const pager = new SessionHistoryPager()
      const first = pager.begin(identity, manifest, file)
      assert.ok(first?.historyPage.before)
      appendNewRun(fixture)
      appendSessionEvent(manifest.sessionId, { runId: 'new-active-run', ...event })
      assert.equal(
        pager.page(
          { ...identity, version: first.historyPage.version, before: first.historyPage.before },
          findPhiSessionById(manifest.sessionId)!,
          true
        ),
        null,
        event.type
      )
      pager.clear()
    })
  }
  withFixture((fixture) => {
    const { identity, manifest, file } = fixture
    const pager = new SessionHistoryPager()
    const first = pager.begin(identity, manifest, file)
    assert.ok(first?.historyPage.before)
    const active = appendNewRun(fixture, 'run-0')
    assert.equal(
      pager.page(
        { ...identity, version: first.historyPage.version, before: first.historyPage.before },
        active,
        true
      ),
      null
    )
  })
})

test('same-length rewrite during app append is detected even when owner size and inode checks pass', () => {
  for (const overwriteTail of [false, true]) {
    withFixture((fixture) => {
      const { identity, manifest, file } = fixture
      const pager = new SessionHistoryPager()
      const first = pager.begin(identity, manifest, file)
      assert.ok(first?.historyPage.before)
      const original = fs.appendFileSync
      const spy = mock.method(fs, 'appendFileSync', (...args: Parameters<typeof original>) => {
        original(...args)
        if (args[0] !== file) return
        const raw = readFileSync(file, 'utf-8')
        const rewritten = overwriteTail
          ? raw.replace('new prompt', 'bad prompt')
          : raw.replace('Reply 0', 'False 0')
        assert.equal(Buffer.byteLength(raw), Buffer.byteLength(rewritten))
        assert.notEqual(raw, rewritten)
        writeFileSync(file, rewritten)
      })
      syncBuiltinESMExports()
      try {
        appendSessionEvent(manifest.sessionId, {
          type: 'user_message',
          runId: 'new-active-run',
          content: 'new prompt'
        })
      } finally {
        spy.mock.restore()
        syncBuiltinESMExports()
      }
      // The manifest count is correct and the rewritten file has precisely the
      // expected size; the recorded append digest is what rejects corruption.
      const latest = findPhiSessionById(manifest.sessionId)!
      assert.equal(latest.messageCount, manifest.messageCount + 1)
      assert.equal(
        pager.page(
          { ...identity, version: first.historyPage.version, before: first.historyPage.before },
          latest,
          true
        ),
        null
      )
    })
  }
})

test('file rotation and torn-tail recovery invalidate even a subsequent app-owned append', () => {
  for (const rotate of [false, true]) {
    withFixture((fixture) => {
      const { identity, manifest, file } = fixture
      const pager = new SessionHistoryPager()
      const first = pager.begin(identity, manifest, file)
      assert.ok(first?.historyPage.before)
      if (rotate) {
        renameSync(file, `${file}.old`)
        writeFileSync(file, readFileSync(`${file}.old`))
      } else {
        appendFileSync(file, '{"type":')
      }
      const active = appendNewRun(fixture)
      assert.equal(
        pager.page(
          { ...identity, version: first.historyPage.version, before: first.historyPage.before },
          active,
          true
        ),
        null
      )
    })
  }
})

test('file append without successful manifest commit never certifies a continuation', () => {
  withFixture(({ identity, manifest, file }) => {
    const pager = new SessionHistoryPager()
    const first = pager.begin(identity, manifest, file)
    assert.ok(first?.historyPage.before)
    const original = fs.renameSync
    const spy = mock.method(fs, 'renameSync', (...args: Parameters<typeof original>) => {
      if (String(args[1]).endsWith('manifest.json')) throw new Error('manifest commit failed')
      original(...args)
    })
    syncBuiltinESMExports()
    try {
      assert.throws(
        () =>
          appendSessionEvent(manifest.sessionId, {
            type: 'user_message',
            runId: 'new-active-run',
            content: 'not committed'
          }),
        /manifest commit failed/
      )
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
    const latest = findPhiSessionById(manifest.sessionId)!
    assert.equal(latest.messageCount, manifest.messageCount)
    assert.match(readFileSync(file, 'utf-8'), /not committed/)
    assert.equal(
      pager.page(
        { ...identity, version: first.historyPage.version, before: first.historyPage.before },
        latest,
        true
      ),
      null
    )
    pager.clear()
  })
})

test('all independently converted chronological pages are identical to the old full timeline', () => {
  withFixture(({ file, manifest, identity }) => {
    const pager = new SessionHistoryPager()
    let page = pager.begin(identity, manifest, file)
    assert.ok(page)
    const expected = readPhiTimelineMessages(null, manifest.cwd, manifest.sessionId)
    const chunks: unknown[][] = [page.messages]
    const version = page.historyPage.version
    assert.ok(page.messages.length < expected.length)
    while (page.historyPage.before !== null) {
      const next = pager.page({ ...identity, version, before: page.historyPage.before }, manifest)
      assert.ok(next)
      chunks.unshift(next.messages)
      page = next
    }
    assert.ok(chunks.length > 2)
    assert.deepEqual(chunks.flat(), expected)
    assert.deepEqual(
      chunks.flatMap(chatItemsFromSessionMessages),
      chatItemsFromSessionMessages(expected)
    )
  })
})

test('continuation reads only the indexed byte range and never scans unrelated history', () => {
  withFixture(({ file, manifest, identity }) => {
    const pager = new SessionHistoryPager()
    const first = pager.begin(identity, manifest, file)
    assert.ok(first?.historyPage.before)
    const fileBytes = readFileSync(file).byteLength
    const original = fs.readSync
    let readBytes = 0
    const spy = mock.method(fs, 'readSync', (...args: Parameters<typeof original>) => {
      const count = original(...args)
      readBytes += count
      return count
    })
    syncBuiltinESMExports()
    try {
      assert.ok(
        pager.page(
          { ...identity, version: first.historyPage.version, before: first.historyPage.before },
          manifest
        )
      )
      assert.ok(readBytes > 0 && readBytes < fileBytes / 2, `read ${readBytes} of ${fileBytes}`)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('snapshot identity, generation, cursor and file mutation fail closed', () => {
  withFixture(({ file, manifest, identity }) => {
    const pager = new SessionHistoryPager()
    const first = pager.begin(identity, manifest, file)
    assert.ok(first?.historyPage.before)
    const request = {
      ...identity,
      version: first.historyPage.version,
      before: first.historyPage.before
    }
    assert.equal(pager.page({ ...request, path: 'phi-session:other' }, manifest), null)
    assert.equal(pager.page({ ...request, sessionGeneration: 8 }, manifest), null)
    assert.equal(pager.page({ ...request, before: '900' }, manifest), null)
    assert.equal(pager.page({ ...request, version: 'stale' }, manifest), null)
    assert.equal(pager.page(request, { ...manifest, status: 'running' }), null)
    assert.equal(
      pager.page(request, { ...manifest, messageCount: manifest.messageCount + 1 }),
      null
    )
    appendFileSync(file, '\n')
    assert.equal(pager.page(request, manifest), null)
    const replacement = pager.begin(identity, manifest, file)
    assert.ok(replacement)
    assert.notEqual(replacement.historyPage.version, first.historyPage.version)
    assert.equal(pager.page(request, manifest), null)
    pager.clear()
    assert.equal(
      pager.page({ ...request, version: replacement.historyPage.version }, manifest),
      null
    )
  })
})

test('noncanonical and busy history always uses the complete protocol', () => {
  withFixture(({ file, manifest, identity }) => {
    const pager = new SessionHistoryPager()
    for (const patch of [
      { runtimeSessionPath: 'legacy.jsonl' },
      { status: 'running' },
      { currentRunId: 'active' },
      { remoteRuntime: 'rpc' },
      { openAgentExecutions: ['child'] },
      { messageCount: 10 }
    ] as Partial<PhiSessionManifest>[]) {
      assert.equal(pager.begin(identity, { ...manifest, ...patch }, file), null)
    }
  })
})

test('cross-turn references, duplicate IDs, out-of-order timestamps, incomplete turns and unfamiliar events fall back', () => {
  withFixture((fixture) => {
    const { identity, manifest, file } = fixture
    const pager = new SessionHistoryPager()
    const original = fixture.events.map((event) => ({ ...event }))
    const mutations: Array<(events: StoredSessionEvent[]) => void> = [
      (events) => {
        events[6].toolCallId = 'tool-1'
      },
      (events) => {
        events[12].eventId = events[0].eventId
      },
      (events) => {
        events[12].runId = events[0].runId
      },
      (events) => {
        events[12].createdAt = events[0].createdAt
      },
      (events) => {
        events[3].approvalId = 'approval-1'
        events[4].approvalId = 'approval-1'
      },
      (events) => {
        events[0].eventId = 'ui-blocks-tool-0'
      },
      (events) => {
        events[3].type = 'user_message_retry'
      },
      (events) => {
        events[10].type = 'agent_execution_completed'
      },
      (events) => {
        events[events.length - 2].type = 'run_started'
      }
    ]
    for (const mutate of mutations) {
      fixture.events = original.map((event) => ({ ...event }))
      mutate(fixture.events)
      writeEvents(fixture)
      assert.equal(pager.begin(identity, manifest, file), null)
    }
  })
})

test('history pager accepts queued then dequeued turns and blocks paging while status is queued', () => {
  withFixture((fixture) => {
    const { identity, manifest, file } = fixture
    const pager = new SessionHistoryPager()
    assert.equal(pager.begin(identity, { ...manifest, status: 'queued' }, file), null)

    appendSessionEvent(manifest.sessionId, {
      type: 'user_message',
      runId: 'queued-turn',
      content: 'queued prompt'
    })
    appendSessionEvent(
      manifest.sessionId,
      { type: 'run_started', runId: 'queued-turn', queued: true, queuePosition: 1 },
      { status: 'queued', currentRunId: 'queued-turn' }
    )
    appendSessionEvent(
      manifest.sessionId,
      { type: 'run_dequeued', runId: 'queued-turn' },
      { status: 'running', currentRunId: 'queued-turn' }
    )
    appendSessionEvent(manifest.sessionId, {
      type: 'assistant_message_finalized',
      runId: 'queued-turn',
      content: 'queued answer'
    })
    appendSessionEvent(
      manifest.sessionId,
      { type: 'run_completed', runId: 'queued-turn', durationMs: 5000 },
      { status: 'idle', currentRunId: undefined }
    )

    const latest = findPhiSessionById(manifest.sessionId)!
    const page = pager.begin(identity, latest, file)
    assert.ok(page)
    assert.ok(
      page.messages.some((message) => (message as { type?: string }).type === 'run_dequeued')
    )
    pager.clear()
  })
})
