import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

import {
  addPendingApproval,
  addPendingUserInteraction,
  clearPendingApprovals,
  clearPendingUserInteractions,
  deleteCachedA2UIDraft,
  pendingApprovalsBySession,
  pendingUserInteractionsBySession,
  queuedApprovalsBySession,
  queuedUserInteractionsBySession,
  removePendingApproval,
  removePendingUserInteraction,
  restorePendingApprovalFront,
  restorePendingUserInteractionFront
} from '../src/renderer/src/stores/sessionPendingRequests'
import {
  getCachedA2UIFallbackText,
  setCachedA2UIFallbackText
} from '../src/renderer/src/features/chat/lib/a2uiDraftCache'
import { acquireEnvironmentLock, environmentLockPath } from '../src/main/agent/envs/lock'
import { createDeterministicTarGz, parseTarGz } from '../src/main/agent/packages/archive'
import { buildBwrapArgs } from '../src/main/agent/engine/phi-extension/lib/os-sandbox/bwrap'
import { wrapWindowsCommand } from '../src/main/agent/engine/phi-extension/lib/os-sandbox/windows'
import { createOsSandboxRuntime } from '../src/main/agent/engine/phi-extension/lib/os-sandbox'
import { applyOsSandboxToShellExecution } from '../src/main/agent/engine/phi-extension/lib/os-sandbox-tool-wrapper'
import type { OsSandboxPolicy } from '../src/main/agent/engine/phi-extension/lib/os-sandbox/types'
import { SbatchRunner, readSlurmJobStatus } from '../src/main/agent/wrappers/executor-slurm'
import { SshExecRunner, readDetachedStatus } from '../src/main/agent/wrappers/executor-remote'
import {
  pollUntilTerminal,
  readRemoteRunSnapshot,
  writeRemoteRunSnapshot
} from '../src/main/agent/wrappers/executor-remote-run'
import { cleanupSlurmRunJobs } from '../src/main/agent/wrappers/remote-slurm-cleanup'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'
import { ModelProxyReconnectController } from '../src/kernel/model-access/reconnect'
import { MemoryAuthCredentialStore } from '../src/kernel/model-access/memory-credential-store'
import { refreshWorkBuddyToken } from '../src/main/agent/engine/providers/adapters/workbuddy-protocol'

function makeFakeSshSession(
  execImpl: (command: string) => Promise<{ code: number; stdout: string; stderr: string }>
): RemoteSshSession {
  return {
    exec: execImpl,
    exists: async () => false,
    readTextFile: async () => '',
    writeTextFile: async () => undefined,
    mkdir: async () => undefined,
    uploadFile: async () => undefined,
    close: async () => undefined
  } as unknown as RemoteSshSession
}

test('restorePendingApprovalFront preserves promoted queued request on rollback', () => {
  clearPendingApprovals()
  const key = 'session:parallel-rollback'
  const reqA = { requestId: 'req-a', toolName: 'bash' } as never
  const reqB = { requestId: 'req-b', toolName: 'edit' } as never

  addPendingApproval(key, reqA)
  addPendingApproval(key, reqB)
  assert.equal(pendingApprovalsBySession.get(key)?.requestId, 'req-a')
  assert.deepEqual(
    queuedApprovalsBySession.get(key)?.map((r) => r.requestId),
    ['req-b']
  )

  removePendingApproval('req-a')
  assert.equal(pendingApprovalsBySession.get(key)?.requestId, 'req-b')
  assert.equal(queuedApprovalsBySession.get(key), undefined)

  restorePendingApprovalFront(key, reqA)
  assert.equal(pendingApprovalsBySession.get(key)?.requestId, 'req-a')
  assert.deepEqual(
    queuedApprovalsBySession.get(key)?.map((r) => r.requestId),
    ['req-b']
  )
  clearPendingApprovals()
})

test('restorePendingUserInteractionFront and preserveDraft keep queued requests and draft intact', () => {
  clearPendingUserInteractions()
  const key = 'session:interaction-rollback'
  const reqA = { requestId: 'ui-a' } as never
  const reqB = { requestId: 'ui-b' } as never

  setCachedA2UIFallbackText('ui-a', 'draft text')
  addPendingUserInteraction(key, reqA)
  addPendingUserInteraction(key, reqB)

  removePendingUserInteraction('ui-a', { preserveDraft: true })
  assert.equal(getCachedA2UIFallbackText('ui-a'), 'draft text')
  assert.equal(pendingUserInteractionsBySession.get(key)?.requestId, 'ui-b')

  restorePendingUserInteractionFront(key, reqA)
  assert.equal(pendingUserInteractionsBySession.get(key)?.requestId, 'ui-a')
  assert.deepEqual(
    queuedUserInteractionsBySession.get(key)?.map((r) => r.requestId),
    ['ui-b']
  )
  deleteCachedA2UIDraft('ui-a')
  assert.equal(getCachedA2UIFallbackText('ui-a'), undefined)
  clearPendingUserInteractions()
})

test('envs/lock atomic creation includes token and release does not unlink another holder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-lock-r3-'))
  try {
    const lock = await acquireEnvironmentLock({ root, envId: 'env-1' })
    const lockPath = environmentLockPath(root, 'env-1')
    const content = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: number; token?: string }
    assert.equal(content.pid, process.pid)
    assert.equal(typeof content.token, 'string')
    assert.ok((content.token ?? '').length > 0)

    // Simulate another holder replacing the lock file with a different token
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'other-owner',
        startedAt: new Date().toISOString()
      })
    )
    lock.release()
    const stillThere = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string }
    assert.equal(stillThere.token, 'other-owner')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseTarGz enforces bounded decompression by default', () => {
  const valid = createDeterministicTarGz([
    { path: 'hello.txt', data: Buffer.from('world', 'utf8') }
  ])
  const entries = parseTarGz(valid)
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.path, 'hello.txt')

  // Explicit small limit rejects oversized payload
  const big = gzipSync(Buffer.alloc(4096, 0x41))
  assert.throws(() => parseTarGz(big, 1024), /invalid gzip archive/)
})

test('OS sandbox forwards explicit cwd for bwrap/windows and bypasses bwrap on missing extraWritableRoots', () => {
  const policy: OsSandboxPolicy = {
    cwd: '/workspace/proj',
    writableRoots: ['/workspace/proj', '/tmp'],
    deniedReadDirs: [],
    deniedReadFiles: [],
    deniedWriteRoots: [],
    allowNetwork: true
  }

  const bwrapArgs = buildBwrapArgs(policy, () => 'dir', [], '/workspace/proj/sub')
  const chdirIndex = bwrapArgs.indexOf('--chdir')
  assert.notEqual(chdirIndex, -1)
  assert.equal(bwrapArgs[chdirIndex + 1], '/workspace/proj/sub')

  const winCmd = wrapWindowsCommand(
    'echo hi',
    'powershell',
    'C:\\phi-helper.exe',
    policy,
    'C:\\workspace\\proj\\sub'
  )
  assert.ok(winCmd.command.includes('C:\\workspace\\proj\\sub'))

  const seenWrapOptions: Array<{ cwd?: string } | undefined> = []
  const fakeRuntime = {
    backend: 'bwrap' as const,
    available: true,
    enforcesFilesystemBoundary: true,
    policy,
    wrapBashCommand: (command: string, opts?: { cwd?: string }) => {
      seenWrapOptions.push(opts)
      return { command: `wrapped:${command}`, backend: 'bwrap' as const }
    }
  }
  const applied = applyOsSandboxToShellExecution(
    'bash',
    'tc-1',
    { command: 'pytest', cwd: 'packages/sub' },
    { osSandbox: fakeRuntime }
  )
  assert.equal(applied.sandboxApplied, true)
  assert.equal(seenWrapOptions[0]?.cwd, '/workspace/proj/packages/sub')

  const bwrapRuntime = createOsSandboxRuntime(
    { cwd: tmpdir(), managedRuntimeDir: undefined } as never,
    { platform: 'linux', probeOverride: { backend: 'bwrap', available: true } }
  )
  const missingTarget = join(tmpdir(), `phi-missing-${Date.now()}-${Math.random()}`)
  const wrapped = bwrapRuntime.wrapBashCommand('mkdir -p out', {
    extraWritableRoots: [missingTarget]
  })
  assert.equal(wrapped, undefined)
})

test('readSlurmJobStatus and readDetachedStatus validate jobId/pid and runners recover from transient SSH failure', async () => {
  const executed: string[] = []
  const session = makeFakeSshSession(async (cmd) => {
    executed.push(cmd)
    return { code: 0, stdout: 'RUNNING\n', stderr: '' }
  })

  const badSlurm = await readSlurmJobStatus(session, '--all')
  assert.deepEqual(badSlurm, { outcome: 'lost' })
  assert.equal(executed.length, 0)

  const okSlurm = await readSlurmJobStatus(session, '4242')
  assert.deepEqual(okSlurm, { outcome: 'running' })
  assert.ok(executed[0]?.includes('4242'))

  const badDetached = await readDetachedStatus(session, {
    runId: 'r1',
    remoteRunDir: '/tmp/run',
    pid: 1
  })
  assert.deepEqual(badDetached, { outcome: 'lost' })

  // SbatchRunner and SshExecRunner clear rejected sessionPromise and recover
  let sbatchConnectCalls = 0
  const sbatchRunner = new SbatchRunner({
    connection: { host: 'h' } as never,
    connectImpl: async () => {
      sbatchConnectCalls += 1
      if (sbatchConnectCalls === 1) throw new Error('transient ssh error')
      return session
    }
  })
  await assert.rejects(() =>
    sbatchRunner.status({ runId: 'r1', remoteRunDir: '/tmp', jobId: '42' })
  )
  const recovered = await sbatchRunner.status({ runId: 'r1', remoteRunDir: '/tmp', jobId: '42' })
  assert.deepEqual(recovered, { outcome: 'running' })
  await sbatchRunner.close()

  let sshConnectCalls = 0
  const sshRunner = new SshExecRunner({
    connection: { host: 'h' } as never,
    connectImpl: async () => {
      sshConnectCalls += 1
      if (sshConnectCalls === 1) throw new Error('transient ssh error')
      return makeFakeSshSession(async () => ({ code: 0, stdout: 'alive\n', stderr: '' }))
    }
  })
  await assert.rejects(() => sshRunner.status({ runId: 'r1', remoteRunDir: '/tmp', pid: 999 }))
  const recoveredDetached = await sshRunner.status({ runId: 'r1', remoteRunDir: '/tmp', pid: 999 })
  assert.deepEqual(recoveredDetached, { outcome: 'running' })
  await sshRunner.close()

  // pollUntilTerminal survives transient status error
  let polls = 0
  const finalStatus = await pollUntilTerminal(
    {
      submit: async () => ({ runId: 'r1', remoteRunDir: '/tmp' }),
      status: async () => {
        polls += 1
        if (polls === 1) throw new Error('ssh blip')
        return { outcome: 'completed', exitCode: 0 }
      },
      tailLog: async () => '',
      cancel: async () => undefined,
      close: async () => undefined
    },
    { runId: 'r1', remoteRunDir: '/tmp', jobId: '42' },
    1
  )
  assert.deepEqual(finalStatus, { outcome: 'completed', exitCode: 0 })

  // readRemoteRunSnapshot strips invalid jobId / pid
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-snap-r3-'))
  try {
    writeRemoteRunSnapshot('run-invalid', agentDir, {
      remoteRunDir: '/remote/run',
      jobId: '--inject',
      pid: -5
    })
    const snap = readRemoteRunSnapshot('run-invalid', agentDir)
    assert.equal(snap?.remoteRunDir, '/remote/run')
    assert.equal(snap?.jobId, undefined)
    assert.equal(snap?.pid, undefined)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('cleanupSlurmRunJobs accepts pending Slurm array notation in squeue output', async () => {
  const session = makeFakeSshSession(async (cmd) => {
    if (cmd.startsWith('squeue')) {
      return {
        code: 0,
        stdout: '12345_[1-10%4]|PENDING|/other/dir\n',
        stderr: ''
      }
    }
    return { code: 0, stdout: '', stderr: '' }
  })
  const res = await cleanupSlurmRunJobs(session, '/remote/runs/run-1', {
    attempts: 1,
    intervalMs: 1
  })
  assert.equal(res.confirmed, true)
  assert.deepEqual(res.remainingJobIds, [])
})

test('ModelProxyReconnectController retries stale-route connection failure even after fast re-attach', async () => {
  let calls = 0
  const seenAuth: Array<string | null> = []
  const controller = new ModelProxyReconnectController({
    fetch: async (_input, init) => {
      calls += 1
      const headers = new Headers(init?.headers)
      seenAuth.push(headers.get('authorization'))
      if (calls === 1) {
        // Fast detach + re-attach + reconfigure happens before old socket errors out
        controller.controllerDetached()
        controller.controllerAttached()
        controller.configured('http://127.0.0.1:2222/v1/messages', 'token-2')
        const err = new Error('socket hang up') as Error & { code?: string }
        err.code = 'ECONNRESET'
        throw err
      }
      return new Response('ok', { status: 200 })
    }
  })
  controller.controllerAttached()
  controller.configured('http://127.0.0.1:1111/v1/messages', 'token-1')

  const response = await controller.fetch('http://127.0.0.1:1111/v1/messages')
  assert.equal(response.status, 200)
  assert.equal(calls, 2)
  assert.deepEqual(seenAuth, ['Bearer token-1', 'Bearer token-2'])
})

test('MemoryAuthCredentialStore.close aborts in-flight refresh and prevents late writes', async () => {
  let refreshAborted = false
  let resolveRefresh!: (entry: {
    id: number
    provider: string
    credential: { type: 'oauth'; access: string; refresh: string; expires: number }
    identityKey: null
  }) => void
  let snapshotChangedCount = 0

  const store = new MemoryAuthCredentialStore({
    onSnapshotChanged: () => {
      snapshotChangedCount += 1
    },
    refreshCredential: (_provider, _id, _cred, signal) => {
      signal.addEventListener('abort', () => {
        refreshAborted = true
      })
      return new Promise((resolve) => {
        resolveRefresh = resolve
      })
    }
  })

  const refreshPromise = store.refreshOAuthCredential('openai' as never, 7, {
    type: 'oauth',
    access: 'old',
    refresh: 'r1',
    expires: 0
  })

  store.close()
  assert.equal(refreshAborted, true)

  resolveRefresh({
    id: 7,
    provider: 'openai',
    credential: { type: 'oauth', access: 'new', refresh: 'r2', expires: Date.now() + 60_000 },
    identityKey: null
  })

  await assert.rejects(() => refreshPromise, /closed/i)
  assert.equal(snapshotChangedCount, 0)
})

test('refreshWorkBuddyToken accepts code 200 and snake_case expires_in', async () => {
  const outcome = await refreshWorkBuddyToken(
    {
      accessToken: 'old',
      refreshToken: 'ref',
      domain: 'www.workbuddy.cn',
      uid: 'u1'
    },
    (async () =>
      new Response(
        JSON.stringify({
          code: 200,
          data: {
            access_token: 'fresh-token',
            refresh_token: 'fresh-ref',
            expires_in: 7200
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as unknown as typeof fetch
  )
  assert.equal(outcome.accessToken, 'fresh-token')
  assert.equal(outcome.refreshToken, 'fresh-ref')
  assert.ok((outcome.expiresInSec ?? 0) >= 7190 && (outcome.expiresInSec ?? 0) <= 7205)
})
