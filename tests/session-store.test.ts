import assert from 'node:assert/strict'
import fs, {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'
import { persistPromptImages } from '../src/main/agent/session/prompt-images'

import {
  appendSessionEvent,
  clearSessionManifestCache,
  createPhiSession,
  findPhiSessionById,
  forkPhiSession,
  createRunId,
  getSessionDir,
  listPhiSessions,
  persistToolOutput,
  readSessionEvents,
  recordKernelRuntimeReference,
  recoverInterruptedPhiSessions,
  updateSessionManifest
} from '../src/main/agent/session/session-store'

function withPhiDir<T>(callback: (phiDir: string) => T): T {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-session-store-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    return callback(phiDir)
  } finally {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR
    } else {
      process.env.PI_CODING_AGENT_DIR = previous
    }
    rmSync(phiDir, { recursive: true, force: true })
  }
}

test('createPhiSession creates a stable session directory and manifest', () => {
  withPhiDir((phiDir) => {
    const session = createPhiSession({
      kind: 'project',
      projectId: 'project-1',
      cwd: '/display/project',
      cwdRealPath: '/real/project',
      title: 'Project task',
      permissionMode: 'ask',
      model: { providerId: 'openai', modelId: 'gpt-test' },
      thinkingLevel: 'high'
    })

    assert.match(session.sessionId, /^[0-9a-f-]{36}$/)
    assert.equal(session.manifest.schemaVersion, 1)
    assert.equal(session.manifest.status, 'idle')
    assert.equal(session.manifest.unreadKind, null)
    assert.equal(session.manifest.kind, 'project')
    assert.equal(session.manifest.workMode, 'auto')
    assert.equal(session.manifest.projectId, 'project-1')
    assert.equal(session.manifest.cwd, '/display/project')
    assert.equal(session.manifest.cwdRealPath, '/real/project')
    assert.deepEqual(session.manifest.model, { providerId: 'openai', modelId: 'gpt-test' })
    assert.equal(session.manifest.thinkingLevel, 'high')
    assert.equal(getSessionDir(session.sessionId), join(phiDir, 'sessions', session.sessionId))
    assert.equal(existsSync(join(session.dir, 'tool-outputs')), true)
    assert.equal(existsSync(join(session.dir, 'artifacts')), true)

    const rawManifest = JSON.parse(
      readFileSync(join(session.dir, 'manifest.json'), 'utf-8')
    ) as typeof session.manifest
    assert.equal(rawManifest.sessionId, session.sessionId)
  })
})

test('legacy manifests infer workMode in memory and persist it only on the next write', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'full'
    })
    const path = join(session.dir, 'manifest.json')
    const legacy = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
    delete legacy.workMode
    writeFileSync(path, `${JSON.stringify(legacy, null, 2)}\n`)

    const loaded = listPhiSessions().find((entry) => entry.sessionId === session.sessionId)!
    assert.equal(loaded.workMode, 'direct')
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(path, 'utf-8')), 'workMode'), false)

    updateSessionManifest(session.sessionId, { title: 'normal write' })
    const persisted = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
    assert.equal(persisted.workMode, 'direct')
  })
})

test('new and forked sessions preserve explicit plan work modes', () => {
  withPhiDir(() => {
    const source = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto',
      workMode: 'plan_execute'
    })
    assert.equal(source.manifest.workMode, 'plan_execute')
    const turn = appendSessionEvent(source.sessionId, { type: 'user_message', content: 'hello' })
    assert.equal(
      forkPhiSession(source.sessionId, turn.eventId, '/runtime/fork.jsonl').manifest.workMode,
      'plan_execute'
    )
  })
})

test('AI and manual title provenance survives reloading a session manifest', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const activity = session.manifest.lastActivityAt
    updateSessionManifest(session.sessionId, { title: 'AI 生成的标题', titleSource: 'auto' })
    let reloaded = listPhiSessions().find((entry) => entry.sessionId === session.sessionId)!
    assert.equal(reloaded.title, 'AI 生成的标题')
    assert.equal(reloaded.titleSource, 'auto')
    updateSessionManifest(session.sessionId, { title: '用户修改的标题', titleSource: 'user' })
    reloaded = listPhiSessions().find((entry) => entry.sessionId === session.sessionId)!
    assert.equal(reloaded.title, '用户修改的标题')
    assert.equal(reloaded.titleSource, 'user')
    assert.equal(reloaded.lastActivityAt, activity, 'naming alone must not reorder conversations')
  })
})

test('explicit automatic model selection survives saving, reloading, and forking', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'project',
      projectId: 'project-1',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'ask',
      model: null
    })
    assert.equal(session.manifest.model, null)
    updateSessionManifest(session.sessionId, { title: 'Keep auto' })
    assert.equal(
      listPhiSessions().find((item) => item.sessionId === session.sessionId)?.model,
      null
    )
    const turn = appendSessionEvent(session.sessionId, { type: 'user_message', content: 'hello' })
    assert.equal(
      forkPhiSession(session.sessionId, turn.eventId, '/runtime/fork.jsonl').manifest.model,
      null
    )
  })
})

test('automatic compaction overrides persist per session and follow a fork', () => {
  withPhiDir(() => {
    const first = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const second = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    assert.equal(first.manifest.autoCompaction, undefined)
    assert.equal(second.manifest.autoCompaction, undefined)

    updateSessionManifest(first.sessionId, {
      autoCompaction: { enabled: false, thresholdPercent: 70 }
    })
    const stored = listPhiSessions()
    assert.deepEqual(
      stored.find((session) => session.sessionId === first.sessionId)?.autoCompaction,
      { enabled: false, thresholdPercent: 70 }
    )
    assert.equal(
      stored.find((session) => session.sessionId === second.sessionId)?.autoCompaction,
      undefined
    )

    const turn = appendSessionEvent(first.sessionId, { type: 'user_message', content: 'hello' })
    const fork = forkPhiSession(first.sessionId, turn.eventId, '/runtime/fork.jsonl')
    assert.deepEqual(fork.manifest.autoCompaction, { enabled: false, thresholdPercent: 70 })

    updateSessionManifest(first.sessionId, { autoCompaction: undefined })
    assert.equal(
      listPhiSessions().find((session) => session.sessionId === first.sessionId)?.autoCompaction,
      undefined
    )
    assert.deepEqual(fork.manifest.autoCompaction, { enabled: false, thresholdPercent: 70 })
  })
})

test('forkPhiSession copies history through the selected turn and owns its attachments', () => {
  withPhiDir(() => {
    const source = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'ask'
    })
    const [image] = persistPromptImages(source.sessionId, [
      { mimeType: 'image/png', data: 'iVBORw0KGgo=' }
    ])
    const first = appendSessionEvent(source.sessionId, {
      type: 'user_message',
      content: 'first',
      images: [image]
    })
    appendSessionEvent(source.sessionId, {
      type: 'assistant_message_finalized',
      content: 'answer',
      outputPath: join(source.dir, 'tool-outputs', 'result.txt')
    })
    const second = appendSessionEvent(source.sessionId, { type: 'user_message', content: 'second' })
    writeFileSync(join(source.dir, 'tool-outputs', 'result.txt'), 'saved output')

    const fork = forkPhiSession(source.sessionId, first.eventId, '/runtime/fork.jsonl')
    const forkEvents = readSessionEvents(fork.sessionId)
    assert.equal(fork.manifest.title, 'first（分叉）')
    assert.deepEqual(
      forkEvents.map((event) => event.type),
      ['user_message', 'assistant_message_finalized']
    )
    assert.equal(fork.manifest.forkedFrom?.sessionId, source.sessionId)
    assert.equal(fork.manifest.forkedFrom?.eventId, first.eventId)
    assert.equal(fork.manifest.runtimeSessionPath, '/runtime/fork.jsonl')
    assert.equal(forkEvents[0].sessionId, fork.sessionId)
    assert.equal(
      (forkEvents[0].images as Array<{ sessionId: string }>)[0].sessionId,
      fork.sessionId
    )
    assert.equal(existsSync(join(fork.dir, 'artifacts', 'prompt-images', `${image.id}.png`)), true)
    assert.notEqual(forkEvents[0].eventId, first.eventId)
    assert.equal(forkEvents[1].outputPath, join(fork.dir, 'tool-outputs', 'result.txt'))
    assert.equal(
      readFileSync(join(fork.dir, 'tool-outputs', 'result.txt'), 'utf-8'),
      'saved output'
    )
    assert.equal(readSessionEvents(source.sessionId).length, 3)
    const latestFork = forkPhiSession(source.sessionId, second.eventId, '/runtime/latest.jsonl')
    assert.equal(readSessionEvents(latestFork.sessionId).length, 3)
    assert.equal(latestFork.manifest.forkedFrom?.eventId, second.eventId)
  })
})

test('forkPhiSession publishes a new local kernel identity without a legacy runtime path', () => {
  withPhiDir((agentDir) => {
    const source = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    recordKernelRuntimeReference(source.sessionId, {
      kind: 'phi-kernel',
      version: 1,
      kernelSessionId: 'kernel-source',
      host: { kind: 'local', agentDir }
    })
    const selected = appendSessionEvent(source.sessionId, {
      type: 'user_message',
      content: 'selected'
    })
    appendSessionEvent(source.sessionId, {
      type: 'assistant_message_finalized',
      content: 'selected answer'
    })
    appendSessionEvent(source.sessionId, { type: 'user_message', content: 'later' })

    const fork = forkPhiSession(source.sessionId, selected.eventId, {
      path: join(agentDir, 'phi-kernel', 'sessions', 'kernel-fork', 'journal.jsonl'),
      kernelRuntimeRef: {
        kind: 'phi-kernel',
        version: 1,
        kernelSessionId: 'kernel-fork',
        host: { kind: 'local', agentDir }
      }
    })

    assert.equal(fork.manifest.runtimeSessionPath, undefined)
    assert.deepEqual(fork.manifest.kernelRuntimeRef, {
      kind: 'phi-kernel',
      version: 1,
      kernelSessionId: 'kernel-fork',
      host: { kind: 'local', agentDir }
    })
    assert.deepEqual(
      readSessionEvents(fork.sessionId).map((event) => event.type),
      ['user_message', 'assistant_message_finalized']
    )
    assert.equal(readSessionEvents(source.sessionId).length, 3)
  })
})

test('persistToolOutput keeps short output inline and stores long output as a local file', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })

    const inline = persistToolOutput(session.sessionId, {
      runId: 'run-1',
      toolCallId: 'tool-1',
      output: 'short',
      inlineLimit: 10
    })
    assert.deepEqual(inline, {
      outputPreview: 'short',
      outputBytes: 5,
      truncated: false
    })

    const long = persistToolOutput(session.sessionId, {
      runId: 'run/1',
      toolCallId: 'tool:1',
      output: 'abcdefghijklmnop',
      inlineLimit: 8
    })

    assert.equal(long.truncated, true)
    assert.equal(long.outputBytes, 16)
    assert.match(long.outputPreview, /^abcdefgh\n\.\.\.（完整输出已保存到 /)
    assert.ok(long.outputPath)
    assert.equal(readFileSync(long.outputPath, 'utf-8'), 'abcdefghijklmnop')
    assert.equal(long.outputPath.endsWith('/tool-outputs/run_1-tool_1.txt'), true)
    assert.deepEqual(long.outputArtifact, {
      kind: 'tool_output',
      path: long.outputPath,
      bytes: 16
    })
  })
})

test('appendSessionEvent appends jsonl and updates manifest activity summary', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/home/user/.phi/workspace',
      cwdRealPath: '/home/user/.phi/workspace',
      permissionMode: 'auto'
    })
    const runId = createRunId()

    const userEvent = appendSessionEvent(session.sessionId, {
      type: 'user_message',
      runId,
      content: 'hello'
    })
    const assistantEvent = appendSessionEvent(session.sessionId, {
      type: 'assistant_message_finalized',
      runId,
      content: 'done'
    })

    assert.equal(userEvent.sessionId, session.sessionId)
    assert.equal(assistantEvent.runId, runId)
    assert.notEqual(userEvent.eventId, assistantEvent.eventId)

    const events = readSessionEvents(session.sessionId)
    assert.deepEqual(
      events.map((event) => event.type),
      ['user_message', 'assistant_message_finalized']
    )

    const [listed] = listPhiSessions()
    assert.equal(listed.sessionId, session.sessionId)
    assert.equal(listed.messageCount, 2)
    assert.equal(listed.lastEventType, 'assistant_message_finalized')
  })
})

test('a clearly torn unterminated final record is recovered without discarding complete events', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const initial = appendSessionEvent(session.sessionId, {
      type: 'user_message',
      content: '完整记录'
    })
    const history = join(session.dir, 'messages.jsonl')
    const tornTail = Buffer.from('{"type":"assistant_message_finalized","content":"未完成')
    appendFileSync(history, tornTail)
    assert.deepEqual(readSessionEvents(session.sessionId), [initial])
    // Reading is non-destructive. The next write first preserves the raw tail.
    assert.ok(readFileSync(history).subarray(-tornTail.length).equals(tornTail))
    const next = appendSessionEvent(session.sessionId, { type: 'user_message', content: '继续' })
    assert.deepEqual(readSessionEvents(session.sessionId), [initial, next])
    const recovered = readdirSync(session.dir).filter((name) =>
      name.startsWith('messages.jsonl.torn-tail-')
    )
    assert.equal(recovered.length, 1)
    assert.deepEqual(readFileSync(join(session.dir, recovered[0])), tornTail)
    assert.equal(listPhiSessions()[0].messageCount, 2)
  })
})

test('a complete final record without LF retains its content when another event is appended', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const initial = appendSessionEvent(session.sessionId, {
      type: 'user_message',
      content: '完整 JSON'
    })
    const history = join(session.dir, 'messages.jsonl')
    writeFileSync(history, JSON.stringify(initial))
    assert.deepEqual(readSessionEvents(session.sessionId), [initial])
    const appended = appendSessionEvent(session.sessionId, {
      type: 'user_message',
      content: '继续'
    })
    assert.deepEqual(readSessionEvents(session.sessionId), [initial, appended])
    assert.equal(
      readdirSync(session.dir).filter((name) => name.startsWith('messages.jsonl.torn-tail-'))
        .length,
      0
    )
  })
})

test('tail recovery never truncates a history changed while quarantining incomplete bytes', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const initial = appendSessionEvent(session.sessionId, {
      type: 'user_message',
      content: 'hello'
    })
    const history = join(session.dir, 'messages.jsonl')
    appendFileSync(history, '{"type":')
    const replacement = `${JSON.stringify(initial)}\n${JSON.stringify({ ...initial, eventId: 'another', content: 'new complete event' })}\n`
    const originalWrite = fs.writeFileSync
    const spy = mock.method(fs, 'writeFileSync', (...args: Parameters<typeof originalWrite>) => {
      originalWrite(...args)
      if (String(args[0]).includes('messages.jsonl.torn-tail-')) originalWrite(history, replacement)
    })
    syncBuiltinESMExports()
    try {
      assert.throws(
        () => appendSessionEvent(session.sessionId, { type: 'user_message', content: 'next' }),
        /history changed while preparing torn-tail recovery/
      )
      assert.equal(readFileSync(history, 'utf-8'), replacement)
    } finally {
      spy.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('malformed complete lines and non-EOF syntax errors are not treated as torn tails', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const initial = appendSessionEvent(session.sessionId, {
      type: 'user_message',
      content: 'hello'
    })
    const history = join(session.dir, 'messages.jsonl')
    writeFileSync(history, `${JSON.stringify(initial)}\n{"type":\n`)
    assert.throws(() => readSessionEvents(session.sessionId), SyntaxError)
    writeFileSync(history, `{"type":\n${JSON.stringify(initial)}\n`)
    assert.throws(() => readSessionEvents(session.sessionId), SyntaxError)
    const invalid = `${JSON.stringify(initial)}\n{"type":x`
    writeFileSync(history, invalid)
    assert.throws(() => readSessionEvents(session.sessionId), SyntaxError)
    assert.throws(
      () => appendSessionEvent(session.sessionId, { type: 'user_message', content: 'next' }),
      SyntaxError
    )
    assert.equal(readFileSync(history, 'utf-8'), invalid)
  })
})

test('appendSessionEvent preserves event timestamps in stored history', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })

    const event = appendSessionEvent(session.sessionId, {
      type: 'tool_call_started',
      runId: 'run-1',
      toolCallId: 'tool-1',
      createdAt: '2026-09-07T00:00:05.000Z'
    })

    assert.equal(event.createdAt, '2026-09-07T00:00:05.000Z')
    assert.equal(readSessionEvents(session.sessionId)[0].createdAt, '2026-09-07T00:00:05.000Z')
    assert.equal(listPhiSessions()[0].lastActivityAt, '2026-09-07T00:00:05.000Z')
  })
})

test('updateSessionManifest stores stable state without rewriting events', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    appendSessionEvent(session.sessionId, { type: 'run_started', runId: createRunId() })
    const before = readFileSync(join(session.dir, 'messages.jsonl'), 'utf-8')

    const updated = updateSessionManifest(session.sessionId, {
      status: 'completed_unread',
      unreadKind: 'completed',
      lastRunOutcome: 'completed'
    })

    assert.equal(updated.status, 'completed_unread')
    assert.equal(updated.unreadKind, 'completed')
    assert.equal(updated.lastRunOutcome, 'completed')
    assert.equal(readFileSync(join(session.dir, 'messages.jsonl'), 'utf-8'), before)
  })
})

test('recoverInterruptedPhiSessions recovers stale active sessions after restart once', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'project',
      projectId: 'project-1',
      cwd: '/workspace/project',
      cwdRealPath: '/workspace/project',
      permissionMode: 'ask'
    })
    const runId = createRunId()
    updateSessionManifest(session.sessionId, {
      status: 'needs_approval',
      unreadKind: 'approval',
      currentRunId: runId,
      currentRunStartedAt: '2026-09-05T10:00:00.000Z',
      lastActivityAt: '2026-09-05T10:02:00.000Z'
    })

    const [recovered] = recoverInterruptedPhiSessions()

    assert.equal(recovered.status, 'idle')
    assert.equal(recovered.unreadKind, null)
    assert.equal(recovered.currentRunId, undefined)
    assert.equal(recovered.currentRunStartedAt, undefined)
    assert.equal(recovered.lastRunOutcome, 'interrupted')
    assert.equal(recovered.lastActivityAt, '2026-09-05T10:02:00.000Z')
    assert.deepEqual(
      readSessionEvents(session.sessionId).map((event) => ({
        type: event.type,
        runId: event.runId,
        reason: event.reason,
        createdAt: event.createdAt
      })),
      [
        {
          type: 'run_interrupted',
          runId,
          reason: 'app_restarted',
          createdAt: '2026-09-05T10:02:00.000Z'
        }
      ]
    )

    recoverInterruptedPhiSessions()
    assert.equal(readSessionEvents(session.sessionId).length, 1)
  })
})

test('recoverInterruptedPhiSessions clamps recovery timestamp to currentRunStartedAt when lastActivityAt lags behind', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const runId = createRunId()
    updateSessionManifest(session.sessionId, {
      status: 'running',
      currentRunId: runId,
      currentRunStartedAt: '2026-09-05T10:05:00.000Z',
      lastActivityAt: '2026-09-05T10:02:00.000Z'
    })

    const [recovered] = recoverInterruptedPhiSessions()
    assert.equal(recovered.lastActivityAt, '2026-09-05T10:05:00.000Z')
    assert.equal(readSessionEvents(session.sessionId)[0]?.createdAt, '2026-09-05T10:05:00.000Z')
  })
})

test('recovery closes an unanswered plan review instead of leaving its card pending', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    appendSessionEvent(session.sessionId, {
      type: 'plan_review_submitted',
      runId: 'run-1',
      reviewId: 'review-1',
      title: 'Analysis',
      content: '# Analysis',
      planFilePath: 'local://analysis-plan.md'
    })
    updateSessionManifest(session.sessionId, { status: 'needs_input', currentRunId: 'run-1' })
    recoverInterruptedPhiSessions()
    assert.deepEqual(
      readSessionEvents(session.sessionId).map((event) => event.type),
      ['plan_review_submitted', 'plan_review_decided', 'run_interrupted']
    )
    assert.equal(readSessionEvents(session.sessionId)[1].decision, 'cancel')
    recoverInterruptedPhiSessions()
    assert.equal(readSessionEvents(session.sessionId).length, 3)
  })
})

test('persisted contextUsage survives manifest reload, strips corrupt data, and is not copied on fork', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const snapshot = {
      tokens: 91_000,
      contextWindow: 256_000,
      percent: 35.5,
      deferredMcpTokens: 1200,
      categories: [
        { id: 'conversation' as const, tokens: 80_000 },
        { id: 'systemTools' as const, tokens: 11_000 }
      ]
    }
    updateSessionManifest(session.sessionId, { contextUsage: snapshot })
    clearSessionManifestCache()
    assert.deepEqual(findPhiSessionById(session.sessionId)?.contextUsage, snapshot)

    const turn = appendSessionEvent(session.sessionId, { type: 'user_message', content: 'hi' })
    const forked = forkPhiSession(session.sessionId, turn.eventId, '/runtime/fork-usage.jsonl')
    assert.equal(forked.manifest.contextUsage, undefined)

    const manifestPath = join(session.dir, 'manifest.json')
    const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>
    raw.contextUsage = { tokens: -5, contextWindow: 0, percent: Number.NaN }
    writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`)
    clearSessionManifestCache()
    assert.equal(findPhiSessionById(session.sessionId)?.contextUsage, undefined)

    updateSessionManifest(session.sessionId, {
      contextUsage: {
        tokens: 1000,
        contextWindow: 10_000,
        percent: 10,
        categories: [
          { id: 'conversation', tokens: 500 },
          { id: 'conversation', tokens: 500 }
        ]
      }
    })
    clearSessionManifestCache()
    assert.equal(findPhiSessionById(session.sessionId)?.contextUsage, undefined)
  })
})
