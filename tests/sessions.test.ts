import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import {
  acknowledgeSession,
  createSessionManager,
  deleteSession,
  renameSession,
  mergePhiSessionState,
  phiOnlySessionPath
} from '../src/main/agent/session/sessions'
import {
  remoteOmpDurableSessionKey,
  remoteOmpJournalPath
} from '../src/main/agent/session/runtime-reference'
import { remoteReference, remoteReferenceScope } from './helpers/sessionRuntimeReferenceFixture'
import type { SessionInfo } from '../src/main/agent/runtime/runtime-adapter'
import {
  appendSessionEvent,
  beginRuntimeReferenceAdoption,
  findPhiSessionById,
  createPhiSession,
  listPhiSessions,
  recordKernelRuntimeReference,
  updateSessionManifest,
  type PhiSessionManifest
} from '../src/main/agent/session/session-store'

function withPhiDir<T>(callback: () => T): T {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-sessions-'))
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

async function withAsyncPhiDir(callback: () => Promise<void>): Promise<void> {
  const previous = process.env.PI_CODING_AGENT_DIR
  const phiDir = mkdtempSync(join(tmpdir(), 'phi-sessions-async-'))
  process.env.PI_CODING_AGENT_DIR = phiDir
  try {
    await callback()
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(phiDir, { recursive: true, force: true })
  }
}

function sessionInfo(
  path: string,
  modified: string,
  overrides: Partial<SessionInfo> = {}
): SessionInfo {
  return {
    path,
    id: path,
    created: new Date('2026-09-05T00:00:00.000Z'),
    modified: new Date(modified),
    messageCount: 1,
    firstMessage: path,
    ...overrides
  }
}

function manifest(
  sessionId: string,
  runtimeSessionPath: string | undefined,
  status: PhiSessionManifest['status'],
  unreadKind: PhiSessionManifest['unreadKind'],
  lastActivityAt: string,
  cwd = '/workspace',
  createdAt = '2026-09-05T00:00:00.000Z'
): PhiSessionManifest {
  return {
    schemaVersion: 1,
    sessionId,
    kind: 'ordinary',
    projectId: null,
    cwd,
    cwdRealPath: cwd,
    ...(runtimeSessionPath ? { runtimeSessionPath } : {}),
    permissionMode: 'auto',
    status,
    unreadKind,
    messageCount: 1,
    createdAt,
    updatedAt: lastActivityAt,
    lastActivityAt
  }
}

function phiOnlyManifest(
  sessionId: string,
  overrides: Partial<PhiSessionManifest> = {}
): PhiSessionManifest {
  return {
    ...manifest(sessionId, undefined, 'idle', null, '2026-09-05T10:00:00.000Z'),
    messageCount: 0,
    ...overrides
  }
}

test('mergePhiSessionState overlays Phi status without auto-sorting by activity', () => {
  const sessions = mergePhiSessionState(
    [
      sessionInfo('/sessions/idle.jsonl', '2026-09-05T10:00:00.000Z'),
      sessionInfo('/sessions/approval.jsonl', '2026-09-05T09:00:00.000Z', {
        created: new Date('2026-09-05T00:00:01.000Z')
      }),
      sessionInfo('/sessions/running.jsonl', '2026-09-05T08:00:00.000Z', {
        created: new Date('2026-09-05T00:00:02.000Z')
      })
    ],
    [
      manifest(
        'phi-approval',
        '/sessions/approval.jsonl',
        'needs_approval',
        'approval',
        '2026-09-05T09:30:00.000Z',
        '/workspace',
        '2026-09-05T00:00:01.000Z'
      ),
      manifest(
        'phi-running',
        '/sessions/running.jsonl',
        'running',
        null,
        '2026-09-05T08:30:00.000Z',
        '/workspace',
        '2026-09-05T00:00:02.000Z'
      )
    ],
    '/workspace'
  )

  assert.deepEqual(
    sessions.map((session) => session.path),
    [phiOnlySessionPath('phi-running'), phiOnlySessionPath('phi-approval'), '/sessions/idle.jsonl']
  )
  assert.equal(sessions[1].phiSessionId, 'phi-approval')
  assert.equal(sessions[1].status, 'needs_approval')
  assert.equal(sessions[1].unreadKind, 'approval')
  assert.equal(sessions[1].modified, '2026-09-05T09:30:00.000Z')
  assert.equal(sessions[2].status, 'idle')
  assert.equal(sessions[2].unreadKind, null)
})

test('deleteSession removes an uncommitted local kernel fork directory by its journal path', () => {
  withPhiDir(() => {
    const directory = join(
      process.env.PI_CODING_AGENT_DIR!,
      'phi-kernel',
      'sessions',
      'kernel-orphan'
    )
    const journal = join(directory, 'journal.jsonl')
    mkdirSync(directory, { recursive: true })
    writeFileSync(journal, 'forked history')

    deleteSession(journal)

    assert.equal(existsSync(directory), false)
  })
})

test('mergePhiSessionState keeps Phi created time stable when runtime metadata changes', () => {
  const sessions = mergePhiSessionState(
    [
      sessionInfo('/sessions/original-first.jsonl', '2026-09-05T11:00:00.000Z', {
        created: new Date('2026-09-05T00:05:00.000Z')
      }),
      sessionInfo('/sessions/original-second.jsonl', '2026-09-05T10:00:00.000Z', {
        created: new Date('2026-09-05T00:10:00.000Z')
      })
    ],
    [
      manifest(
        'phi-original-first',
        '/sessions/original-first.jsonl',
        'idle',
        null,
        '2026-09-05T11:00:00.000Z',
        '/workspace',
        '2026-09-05T00:10:00.000Z'
      ),
      manifest(
        'phi-original-second',
        '/sessions/original-second.jsonl',
        'idle',
        null,
        '2026-09-05T10:00:00.000Z',
        '/workspace',
        '2026-09-05T00:05:00.000Z'
      )
    ],
    '/workspace'
  )

  assert.deepEqual(
    sessions.map((session) => session.path),
    [phiOnlySessionPath('phi-original-first'), phiOnlySessionPath('phi-original-second')]
  )
  assert.equal(sessions[0].created, '2026-09-05T00:10:00.000Z')
})

test('mergePhiSessionState ignores manifests from another cwd', () => {
  const [session] = mergePhiSessionState(
    [sessionInfo('/sessions/a.jsonl', '2026-09-05T10:00:00.000Z')],
    [
      manifest(
        'phi-other',
        '/sessions/a.jsonl',
        'failed',
        'failed',
        '2026-09-05T11:00:00.000Z',
        '/other'
      )
    ],
    '/workspace'
  )

  assert.equal(session.status, 'idle')
  assert.equal(session.phiSessionId, undefined)
})

test('mergePhiSessionState hides empty unnamed idle sessions', () => {
  const sessions = mergePhiSessionState(
    [
      sessionInfo('/sessions/blank.jsonl', '2026-09-05T10:00:00.000Z', {
        messageCount: 0,
        firstMessage: ''
      }),
      sessionInfo('/sessions/named.jsonl', '2026-09-05T09:00:00.000Z', {
        name: '手动标题',
        messageCount: 0,
        firstMessage: ''
      }),
      sessionInfo('/sessions/message.jsonl', '2026-09-05T08:00:00.000Z')
    ],
    [],
    '/workspace'
  )

  assert.deepEqual(
    sessions.map((session) => session.path),
    ['/sessions/named.jsonl', '/sessions/message.jsonl']
  )
})

test('mergePhiSessionState keeps empty sessions with active Phi state visible', () => {
  const sessions = mergePhiSessionState(
    [
      sessionInfo('/sessions/running-empty.jsonl', '2026-09-05T10:00:00.000Z', {
        messageCount: 0,
        firstMessage: ''
      }),
      sessionInfo('/sessions/failed-empty.jsonl', '2026-09-05T09:00:00.000Z', {
        messageCount: 0,
        firstMessage: ''
      })
    ],
    [
      {
        ...manifest(
          'phi-running-empty',
          '/sessions/running-empty.jsonl',
          'running',
          null,
          '2026-09-05T10:05:00.000Z'
        ),
        messageCount: 0,
        currentRunId: 'run-1'
      },
      {
        ...manifest(
          'phi-failed-empty',
          '/sessions/failed-empty.jsonl',
          'failed',
          'failed',
          '2026-09-05T09:05:00.000Z'
        ),
        messageCount: 0
      }
    ],
    '/workspace'
  )

  assert.deepEqual(
    sessions.map((session) => session.path),
    [phiOnlySessionPath('phi-running-empty'), phiOnlySessionPath('phi-failed-empty')]
  )
})

test('mergePhiSessionState hides empty unnamed idle Phi-only manifests', () => {
  const sessions = mergePhiSessionState(
    [],
    [
      phiOnlyManifest('phi-empty-no-runtime'),
      phiOnlyManifest('phi-empty-runtime-ref', {
        runtimeRef: remoteReference('phi-empty-runtime-ref')
      }),
      phiOnlyManifest('phi-empty-kernel', {
        kernelRuntimeRef: {
          kind: 'phi-kernel',
          version: 1,
          kernelSessionId: 'kernel-empty',
          host: { kind: 'local', agentDir: '/tmp/phi-agent' }
        }
      })
    ],
    '/workspace'
  )

  assert.deepEqual(sessions, [])
})

test('mergePhiSessionState keeps non-empty or active Phi-only manifests', () => {
  const kept = [
    phiOnlyManifest('phi-title', { title: '  named  ' }),
    phiOnlyManifest('phi-messages', { messageCount: 1 }),
    phiOnlyManifest('phi-running', { status: 'running' }),
    phiOnlyManifest('phi-failed', { status: 'failed', unreadKind: 'failed' }),
    phiOnlyManifest('phi-unread', { unreadKind: 'completed' }),
    phiOnlyManifest('phi-current-run', { currentRunId: 'run-1' }),
    phiOnlyManifest('phi-last-outcome', { lastRunOutcome: 'interrupted' }),
    phiOnlyManifest('phi-recovery', {
      runtimeRecoveryError: { code: 'REMOTE_OPERATION_REQUIRED', message: 'offline' }
    })
  ]

  const sessions = mergePhiSessionState([], kept, '/workspace')

  assert.deepEqual(
    sessions.map((session) => session.path).sort(),
    kept.map((entry) => phiOnlySessionPath(entry.sessionId)).sort()
  )
})

test('mergePhiSessionState exposes Phi-only conversations without runtime files', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      title: '余额不足前的问题',
      permissionMode: 'auto'
    })
    appendSessionEvent(session.sessionId, {
      type: 'user_message',
      runId: 'run-1',
      content: '为什么聊天记录消失'
    })
    updateSessionManifest(session.sessionId, {
      status: 'failed',
      unreadKind: 'failed',
      lastRunOutcome: 'failed'
    })

    const [summary] = mergePhiSessionState([], listPhiSessions(), '/workspace')

    assert.equal(summary.path, phiOnlySessionPath(session.sessionId))
    assert.equal(summary.phiSessionId, session.sessionId)
    assert.equal(summary.name, '余额不足前的问题')
    assert.equal(summary.firstMessage, '余额不足前的问题')
    assert.equal(summary.status, 'failed')
    assert.equal(summary.unreadKind, 'failed')
  })
})

test('mergePhiSessionState omits composer file reference metadata from titles', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      runtimeSessionPath: '/sessions/referenced.jsonl',
      permissionMode: 'auto'
    })
    appendSessionEvent(session.sessionId, {
      type: 'user_message',
      runId: 'run-1',
      content: '引用文件：\n- `./data.json`\n- `./metadata.csv`\n分析这个数据'
    })

    const [summary] = mergePhiSessionState(
      [sessionInfo('/sessions/referenced.jsonl', '2026-09-05T10:00:00.000Z')],
      listPhiSessions(),
      '/workspace'
    )

    assert.equal(summary.name, undefined)
    assert.equal(summary.firstMessage, '分析这个数据')
  })
})

test('mergePhiSessionState sanitizes legacy manifest titles with file reference metadata', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      title: '引用文件：`./data.json`\n分析这个数据',
      permissionMode: 'auto'
    })
    appendSessionEvent(session.sessionId, {
      type: 'user_message',
      runId: 'run-1',
      content: '备用正文'
    })

    const [summary] = mergePhiSessionState([], listPhiSessions(), '/workspace')

    assert.equal(summary.name, '分析这个数据')
    assert.equal(summary.firstMessage, '分析这个数据')
  })
})

test('acknowledgeSession handles Phi-only conversations', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    appendSessionEvent(session.sessionId, {
      type: 'user_message',
      runId: 'run-1',
      content: '需要恢复的问题'
    })
    updateSessionManifest(session.sessionId, {
      status: 'failed',
      unreadKind: 'failed',
      lastRunOutcome: 'failed'
    })

    const acknowledged = acknowledgeSession(phiOnlySessionPath(session.sessionId), '/workspace')

    assert.equal(acknowledged?.path, phiOnlySessionPath(session.sessionId))
    assert.equal(acknowledged?.firstMessage, '需要恢复的问题')
    assert.equal(acknowledged?.status, 'failed')
    assert.equal(acknowledged?.unreadKind, null)
  })
})

test('acknowledgeSession clears completed and failed unread state', () => {
  withPhiDir(() => {
    const completed = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      runtimeSessionPath: '/sessions/done.jsonl',
      permissionMode: 'auto'
    })
    updateSessionManifest(completed.sessionId, {
      status: 'completed_unread',
      unreadKind: 'completed',
      lastRunOutcome: 'completed'
    })

    const acknowledged = acknowledgeSession('/sessions/done.jsonl', '/workspace')

    assert.equal(acknowledged?.status, 'idle')
    assert.equal(acknowledged?.unreadKind, null)
    assert.equal(listPhiSessions()[0].unreadKind, null)
  })
})

test('acknowledgeSession preserves failed status so opening does not reorder it as idle', () => {
  withPhiDir(() => {
    const failed = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      runtimeSessionPath: '/sessions/failed.jsonl',
      permissionMode: 'auto'
    })
    updateSessionManifest(failed.sessionId, {
      status: 'failed',
      unreadKind: 'failed',
      lastRunOutcome: 'failed'
    })

    const acknowledged = acknowledgeSession('/sessions/failed.jsonl', '/workspace')

    assert.equal(acknowledged?.status, 'failed')
    assert.equal(acknowledged?.unreadKind, null)
    const [manifest] = listPhiSessions()
    assert.equal(manifest.status, 'failed')
    assert.equal(manifest.unreadKind, null)
  })
})

test('mergePhiSessionState exposes current run start time for elapsed labels', () => {
  const [session] = mergePhiSessionState(
    [sessionInfo('/sessions/running.jsonl', '2026-09-05T10:00:00.000Z')],
    [
      {
        ...manifest(
          'phi-running',
          '/sessions/running.jsonl',
          'running',
          null,
          '2026-09-05T10:05:00.000Z'
        ),
        currentRunId: 'run-1',
        currentRunStartedAt: '2026-09-05T10:00:30.000Z'
      }
    ],
    '/workspace'
  )

  assert.equal(session.currentRunStartedAt, '2026-09-05T10:00:30.000Z')
})

test('acknowledgeSession keeps active approval attention visible', () => {
  withPhiDir(() => {
    const approval = createPhiSession({
      kind: 'project',
      cwd: '/project',
      cwdRealPath: '/project',
      runtimeSessionPath: '/sessions/approval.jsonl',
      permissionMode: 'ask'
    })
    updateSessionManifest(approval.sessionId, {
      status: 'needs_approval',
      unreadKind: 'approval',
      currentRunId: 'run-1'
    })

    assert.equal(acknowledgeSession('/sessions/approval.jsonl', '/project'), null)

    const [manifest] = listPhiSessions()
    assert.equal(manifest.status, 'needs_approval')
    assert.equal(manifest.unreadKind, 'approval')
  })
})

test('acknowledgeSession repairs zombie completed_unread manifests and clears stale currentRunId', () => {
  withPhiDir(() => {
    const zombie = createPhiSession({
      kind: 'project',
      projectId: 'proj-zombie',
      cwd: '/project',
      cwdRealPath: '/project',
      permissionMode: 'auto'
    })
    updateSessionManifest(zombie.sessionId, {
      status: 'completed_unread',
      unreadKind: null,
      lastRunOutcome: 'completed'
    })

    const repaired = acknowledgeSession(phiOnlySessionPath(zombie.sessionId), '/project')
    assert.equal(repaired?.status, 'idle')
    assert.equal(repaired?.unreadKind, null)
    assert.equal(findPhiSessionById(zombie.sessionId)?.status, 'idle')

    const staleRun = createPhiSession({
      kind: 'project',
      projectId: 'proj-stale',
      cwd: '/project',
      cwdRealPath: '/project',
      permissionMode: 'auto'
    })
    updateSessionManifest(staleRun.sessionId, {
      status: 'completed_unread',
      unreadKind: 'completed',
      currentRunId: 'stale-run-id',
      currentRunStartedAt: '2026-09-05T10:00:00.000Z',
      lastRunOutcome: 'completed'
    })

    const cleared = acknowledgeSession(phiOnlySessionPath(staleRun.sessionId), '/project')
    assert.equal(cleared?.status, 'idle')
    assert.equal(cleared?.unreadKind, null)
    assert.equal(cleared?.currentRunId, undefined)
    const saved = findPhiSessionById(staleRun.sessionId)
    assert.equal(saved?.status, 'idle')
    assert.equal(saved?.unreadKind, null)
    assert.equal(saved?.currentRunId, undefined)
  })
})

test('remote OMP sessions list offline with stable Phi identity, title, model and local anchor', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'project',
      projectId: remoteReferenceScope.projectId,
      projectLocation: {
        kind: 'ssh',
        hostProfileId: remoteReferenceScope.hostProfileId,
        remoteRoot: remoteReferenceScope.projectRoot,
        canonicalRoot: remoteReferenceScope.projectRoot
      },
      cwd: '/desktop/remote-anchor',
      cwdRealPath: '/desktop/remote-anchor',
      title: '离线任务',
      permissionMode: 'ask',
      model: { providerId: 'fixture', modelId: 'selected' }
    })
    appendSessionEvent(session.sessionId, { type: 'user_message', content: '离线内容' })
    beginRuntimeReferenceAdoption(session.sessionId, remoteReferenceScope, 'online-proof').adopt(
      remoteReference(session.sessionId)
    )
    const [summary] = mergePhiSessionState([], listPhiSessions(), '/desktop/remote-anchor')
    assert.equal(summary.path, phiOnlySessionPath(session.sessionId))
    assert.equal(summary.id, session.sessionId)
    assert.equal(summary.name, '离线任务')
    assert.equal(summary.messageCount, 1)
    assert.deepEqual(findPhiSessionById(session.sessionId)?.model, {
      providerId: 'fixture',
      modelId: 'selected'
    })
    assert.throws(() => createSessionManager('/desktop/remote-anchor', summary.path), /服务器操作/)
    assert.throws(() => deleteSession(summary.path), /服务器操作/)
    assert.ok(findPhiSessionById(session.sessionId))
  })
})

test('malformed remote reference exposes recovery error offline and never unlinks a same-text desktop path', async () => {
  await withAsyncPhiDir(async () => {
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'auto'
    })
    const unrelated = join(session.dir, 'unrelated-desktop.jsonl')
    writeFileSync(unrelated, 'must survive')
    writeFileSync(
      join(session.dir, 'manifest.json'),
      JSON.stringify({
        ...session.manifest,
        runtimeSessionPath: unrelated,
        runtimeRef: { kind: 'remote-omp', version: 999 }
      })
    )
    const [summary] = mergePhiSessionState([], listPhiSessions(), '/workspace')
    assert.equal(summary.phiSessionId, session.sessionId)
    assert.equal(summary.runtimeRecoveryError?.code, 'INVALID_RUNTIME_REFERENCE')
    const offlineRename = renameSession(summary.path, 'Visible despite corrupt locator')
    assert.ok(offlineRename instanceof Promise)
    await assert.rejects(offlineRename, {
      code: 'REMOTE_OPERATION_REQUIRED',
      message: 'Remote title requires an exact live attachment'
    })
    assert.equal(findPhiSessionById(session.sessionId)?.title, session.manifest.title)
    assert.throws(() => deleteSession(summary.path), /需要显式恢复/)
    assert.equal(readFileSync(unrelated, 'utf8'), 'must survive')
  })
})

test('a session on the local kernel is deleted locally, kernel history included', () => {
  withPhiDir(() => {
    // The kernel records the canonical agent directory.
    const agentDir = realpathSync(process.env.PI_CODING_AGENT_DIR!)
    process.env.PI_CODING_AGENT_DIR = agentDir
    const session = createPhiSession({
      kind: 'ordinary',
      cwd: '/workspace',
      cwdRealPath: '/workspace',
      permissionMode: 'ask'
    })
    recordKernelRuntimeReference(session.sessionId, {
      kind: 'phi-kernel',
      version: 1,
      kernelSessionId: 'kernel-session-1',
      host: { kind: 'local', agentDir }
    })
    const kernelHistory = join(agentDir, 'phi-kernel', 'sessions', 'kernel-session-1')
    mkdirSync(kernelHistory, { recursive: true })
    writeFileSync(join(kernelHistory, 'journal.jsonl'), '{}\n')

    deleteSession(phiOnlySessionPath(session.sessionId))

    assert.equal(findPhiSessionById(session.sessionId), null)
    assert.equal(existsSync(kernelHistory), false)
  })
})

test('a moved local kernel session is deleted from the current agent directory only', () => {
  withPhiDir(() => {
    const currentAgentDir = realpathSync(process.env.PI_CODING_AGENT_DIR!)
    process.env.PI_CODING_AGENT_DIR = currentAgentDir
    const recordedAgentDir = realpathSync(mkdtempSync(join(tmpdir(), 'phi-recorded-agent-')))
    try {
      const session = createPhiSession({
        kind: 'ordinary',
        cwd: '/workspace',
        cwdRealPath: '/workspace',
        permissionMode: 'ask'
      })
      recordKernelRuntimeReference(session.sessionId, {
        kind: 'phi-kernel',
        version: 1,
        kernelSessionId: 'kernel-session-moved',
        host: { kind: 'local', agentDir: recordedAgentDir }
      })
      const currentKernel = join(currentAgentDir, 'phi-kernel', 'sessions', 'kernel-session-moved')
      const recordedKernel = join(
        recordedAgentDir,
        'phi-kernel',
        'sessions',
        'kernel-session-moved'
      )
      const siblingKernel = join(currentAgentDir, 'phi-kernel', 'sessions', 'kernel-other')
      for (const directory of [currentKernel, recordedKernel, siblingKernel]) {
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'journal.jsonl'), '{}\n')
      }

      deleteSession(phiOnlySessionPath(session.sessionId))

      assert.equal(findPhiSessionById(session.sessionId), null)
      assert.equal(existsSync(currentKernel), false)
      assert.equal(existsSync(recordedKernel), true)
      assert.equal(existsSync(siblingKernel), true)
    } finally {
      rmSync(recordedAgentDir, { recursive: true, force: true })
    }
  })
})

test('legacy SSH-project desktop SDK history keeps local listing and deletion behavior', () => {
  withPhiDir(() => {
    const session = createPhiSession({
      kind: 'project',
      projectId: 'legacy-project',
      projectLocation: {
        kind: 'ssh',
        hostProfileId: 'legacy-host',
        remoteRoot: '/srv/legacy',
        canonicalRoot: '/srv/legacy'
      },
      cwd: '/desktop/legacy-anchor',
      cwdRealPath: '/desktop/legacy-anchor',
      permissionMode: 'ask'
    })
    const localHistory = join(session.dir, 'legacy-local.jsonl')
    writeFileSync(localHistory, 'local SDK history')
    updateSessionManifest(session.sessionId, { runtimeSessionPath: localHistory })
    assert.equal(mergePhiSessionState([], listPhiSessions(), '/desktop/legacy-anchor').length, 0)
    const [summary] = mergePhiSessionState(
      [sessionInfo(localHistory, '2026-10-13T12:00:00.000Z')],
      listPhiSessions(),
      '/desktop/legacy-anchor'
    )
    assert.equal(summary.phiSessionId, session.sessionId)
    assert.equal(summary.legacyRemoteSession, true)
    deleteSession(summary.path)
    assert.equal(existsSync(localHistory), false)
    assert.equal(findPhiSessionById(session.sessionId), null)
  })
})

test('valid remote locator paths cannot reach legacy local delete, rename or manager APIs', async () => {
  await withAsyncPhiDir(async () => {
    const session = createPhiSession({
      kind: 'project',
      projectId: remoteReferenceScope.projectId,
      projectLocation: {
        kind: 'ssh',
        hostProfileId: remoteReferenceScope.hostProfileId,
        remoteRoot: remoteReferenceScope.projectRoot,
        canonicalRoot: remoteReferenceScope.projectRoot
      },
      cwd: '/desktop/anchor',
      cwdRealPath: '/desktop/anchor',
      permissionMode: 'ask'
    })
    // Identical textual paths on desktop/server must not make a remote reference locally actionable.
    const scope = {
      ...remoteReferenceScope,
      runtimeRoot: join(session.dir, 'server-looking-runtime')
    }
    const ref = {
      ...remoteReference(session.sessionId),
      ...scope,
      durableSessionKey: remoteOmpDurableSessionKey(scope, session.sessionId)
    }
    beginRuntimeReferenceAdoption(session.sessionId, scope, 'proof').adopt(ref)
    const unrelatedDesktopFile = remoteOmpJournalPath(ref)
    mkdirSync(dirname(unrelatedDesktopFile), { recursive: true })
    writeFileSync(unrelatedDesktopFile, 'unrelated desktop file with same server path')
    assert.throws(() => deleteSession(unrelatedDesktopFile), /服务器操作/)
    assert.throws(() => createSessionManager('/desktop/anchor', unrelatedDesktopFile), /服务器操作/)
    await assert.rejects(renameSession(unrelatedDesktopFile, 'must not reach SDK'), /服务器操作/)
    await assert.rejects(renameSession(phiOnlySessionPath(session.sessionId), 'offline rename'), {
      code: 'REMOTE_OPERATION_REQUIRED',
      message: 'Remote title requires an exact live attachment'
    })
    assert.equal(findPhiSessionById(session.sessionId)?.title, session.manifest.title)
    assert.equal(
      readFileSync(unrelatedDesktopFile, 'utf8'),
      'unrelated desktop file with same server path'
    )
  })
})
