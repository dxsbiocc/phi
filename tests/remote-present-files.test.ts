import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import {
  validateRemotePresentedFiles,
  type RemotePresentFilesDependencies
} from '../src/main/agent/deliverables/remote-present-files'
import { ensureRemoteProjectAnchor } from '../src/main/agent/remote-project-anchor'
import { RemoteProjectRootChangedError } from '../src/main/agent/remote-workspace-boundary'
import type {
  RemoteExecBoundedOptions,
  RemoteExecBoundedResult,
  RemoteSshSession
} from '../src/main/agent/wrappers/remote-ssh-session'
import { remoteWorkspaceUri } from '../src/shared/remoteWorkspacePath'
import { MAX_DELIVERABLE_CANDIDATES } from '../src/shared/presentedFileTypes'

const identity = { sessionId: 'phi-session-1', projectId: 'project-1' }
const canRunPerl = process.platform !== 'win32' && spawnSync('perl', ['-e', '1']).status === 0

function result(
  stdout: string,
  patch: Partial<RemoteExecBoundedResult> = {}
): RemoteExecBoundedResult {
  return {
    stdout,
    stderr: '',
    code: 0,
    signal: null,
    stdoutTruncated: false,
    stderrTruncated: false,
    ...patch
  }
}

function fixture(
  t: TestContext,
  execute: (command: string, options: RemoteExecBoundedOptions) => Promise<RemoteExecBoundedResult>,
  remoteRoot = '/remote/project',
  canonicalRoot = remoteRoot
): {
  dependencies: RemotePresentFilesDependencies
  sentinel: string
  commands: string[]
  connections: () => number
  closes: () => number
} {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-remote-present-host-'))
  t.after(() => rmSync(agentDir, { recursive: true, force: true }))
  const anchor = ensureRemoteProjectAnchor(identity.projectId, agentDir)
  const sentinel = join(anchor, 'sentinel.txt')
  writeFileSync(sentinel, 'untouched')
  const location = {
    kind: 'ssh' as const,
    hostProfileId: 'profile-1',
    remoteRoot,
    canonicalRoot
  }
  const commands: string[] = []
  let connections = 0
  let closes = 0
  const session = {
    exec: async () => assert.fail('Remote delivery must use one bounded metadata request'),
    execBounded: async (command: string, options: RemoteExecBoundedOptions) => {
      commands.push(command)
      return execute(command, options)
    },
    async close() {
      closes += 1
    }
  } as unknown as RemoteSshSession
  return {
    sentinel,
    commands,
    connections: () => connections,
    closes: () => closes,
    dependencies: {
      agentDir,
      getManifest: () =>
        ({
          kind: 'project',
          projectId: identity.projectId,
          cwd: anchor,
          projectLocation: location
        }) as never,
      getProject: () => ({ id: identity.projectId, location }) as never,
      getHostProfile: () => ({ id: 'profile-1', label: 'Cluster', hostAlias: 'cluster-a' }),
      connectHost: async (request) => {
        assert.equal(request.projectId, identity.projectId)
        assert.equal(request.sessionId, identity.sessionId)
        assert.ok(request.expectedBindingKey?.includes('cluster-a'))
        connections += 1
        return session
      }
    }
  }
}

test('remote delivery inspects only declared candidates in one bounded request', async (t) => {
  const env = fixture(t, async (_command, options) => {
    assert.equal(options.timeoutMs, 30_000)
    assert.ok(options.maxOutputBytes <= 1024)
    return result('ok\t42\nmissing\nok\t17\n')
  })
  const batch = await validateRemotePresentedFiles(
    identity,
    [
      { path: 'reports/result.csv', description: '  Final\n result  ' },
      { path: 'missing.txt' },
      { path: 'reports/second.txt' }
    ],
    env.dependencies
  )
  assert.deepEqual(batch.files, [
    {
      path: 'ssh://cluster-a/remote/project/reports/result.csv',
      displayPath: 'reports/result.csv',
      bytes: 42,
      description: 'Final result'
    },
    {
      path: 'ssh://cluster-a/remote/project/reports/second.txt',
      displayPath: 'reports/second.txt',
      bytes: 17
    }
  ])
  assert.deepEqual(batch.rejected, [
    { path: 'missing.txt', reason: 'File does not exist or cannot be resolved' }
  ])
  assert.equal(env.connections(), 1)
  assert.equal(env.commands.length, 1)
  assert.equal(env.closes(), 1)
  assert.equal(readFileSync(env.sentinel, 'utf8'), 'untouched')
})

test('remote rejects invalid and duplicate declarations before SSH and bounds batch size', async (t) => {
  const env = fixture(t, async () => result('ok\t3\n'))
  const batch = await validateRemotePresentedFiles(
    identity,
    [
      { path: 'one.txt' },
      { path: './one.txt' },
      { path: '../outside.txt' },
      { path: '/remote/project-other/one.txt' },
      { path: 'ssh://another/project/file' },
      { path: 'bad', description: 3 }
    ],
    env.dependencies
  )
  assert.equal(batch.files.length, 1)
  assert.equal(batch.rejected.length, 5)
  assert.equal(env.commands.length, 1)
  const invalid = await validateRemotePresentedFiles(
    identity,
    [{ path: '../outside.txt' }],
    env.dependencies
  )
  assert.equal(invalid.files.length, 0)
  assert.equal(invalid.rejected.length, 1)
  assert.equal(env.connections(), 1)
  await assert.rejects(
    validateRemotePresentedFiles(
      identity,
      Array.from({ length: MAX_DELIVERABLE_CANDIDATES + 1 }, () => ({ path: 'one.txt' })),
      env.dependencies
    ),
    /Choose 1 to 16/
  )
  assert.equal(env.connections(), 1)
})

test('remote batch uses one command even at the declaration limit', async (t) => {
  const env = fixture(t, async () => result('ok\t8\n'.repeat(MAX_DELIVERABLE_CANDIDATES)))
  const declarations = Array.from({ length: MAX_DELIVERABLE_CANDIDATES }, (_, index) => ({
    path: `output-${index}.txt`
  }))
  const batch = await validateRemotePresentedFiles(identity, declarations, env.dependencies)
  assert.equal(batch.files.length, MAX_DELIVERABLE_CANDIDATES)
  assert.deepEqual(batch.rejected, [])
  assert.equal(env.connections(), 1)
  assert.equal(env.commands.length, 1)
})

test(
  'remote batch preserves real path boundaries and encoded filenames in the actual metadata command',
  { skip: !canRunPerl },
  async (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'phi-present-server-')))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const root = join(base, 'server project')
    const alias = join(base, 'alias')
    const other = join(base, 'outside')
    mkdirSync(root)
    mkdirSync(other)
    mkdirSync(join(root, 'reports'))
    symlinkSync(root, alias)
    writeFileSync(join(root, 'reports', 'normal.txt'), 'normal')
    const unicodePath = "reports/王 O'Reilly.txt"
    writeFileSync(join(root, unicodePath), 'hello')
    writeFileSync(join(other, 'private.txt'), 'private')
    symlinkSync(join(other, 'private.txt'), join(root, 'file-link'))
    symlinkSync(other, join(root, 'outside-link'))
    symlinkSync(join(root, 'reports', 'normal.txt'), join(root, 'inside-link'))
    const env = fixture(
      t,
      async (command) => {
        const raw = spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 10_000 })
        return result(raw.stdout, { code: raw.status, signal: raw.signal, stderr: raw.stderr })
      },
      alias,
      root
    )
    const batch = await validateRemotePresentedFiles(
      identity,
      [
        { path: 'reports/normal.txt' },
        { path: join(root, unicodePath) },
        { path: join(root, 'reports/normal.txt') },
        { path: 'file-link' },
        { path: 'inside-link' },
        { path: 'outside-link/private.txt' },
        { path: 'reports' },
        { path: 'missing.txt' },
        { path: join(other, 'private.txt') },
        { path: '.' }
      ],
      env.dependencies
    )
    assert.deepEqual(batch.files, [
      {
        path: remoteWorkspaceUri('cluster-a', join(root, 'reports/normal.txt')),
        displayPath: 'reports/normal.txt',
        bytes: 6
      },
      {
        path: remoteWorkspaceUri('cluster-a', join(root, unicodePath)),
        displayPath: unicodePath,
        bytes: 5
      }
    ])
    assert.equal(batch.rejected.length, 8)
    assert.equal(env.commands.length, 1)
    assert.equal(env.closes(), 1)
    assert.equal(readFileSync(env.sentinel, 'utf8'), 'untouched')
  }
)

test('remote binding, root, malformed responses, and transport faults fail closed', async (t) => {
  for (const [response, error] of [
    [result('ok\t7\n', { code: 30 }), RemoteProjectRootChangedError],
    [result('ok\t7\nunexpected\n'), /Invalid remote file metadata response/],
    [result('ok\t7'), /Invalid remote file metadata response/],
    [result('ok\t9007199254740992\n'), /Invalid remote file metadata response/],
    [result('ok\t7\n', { stdoutTruncated: true }), /interrupted/],
    [result('ok\t7\n', { code: 79 }), /inspection failed/]
  ] as const) {
    const env = fixture(t, async () => response)
    await assert.rejects(
      validateRemotePresentedFiles(identity, [{ path: 'one.txt' }], env.dependencies),
      error
    )
    assert.equal(env.closes(), 1)
  }
  const env = fixture(t, async () => assert.fail('wrong binding must not use SSH'))
  await assert.rejects(
    validateRemotePresentedFiles(
      { ...identity, projectId: 'other' },
      [{ path: 'one.txt' }],
      env.dependencies
    ),
    /会话与项目不匹配/
  )
  assert.equal(env.connections(), 0)
  const unavailable = fixture(t, async () => {
    throw new Error('transport failure')
  })
  await assert.rejects(
    validateRemotePresentedFiles(identity, [{ path: 'one.txt' }], unavailable.dependencies),
    /transport failure/
  )
  assert.equal(unavailable.closes(), 1)
})

test('remote batch propagates cancellation to the metadata request and closes its lease', async (t) => {
  const controller = new AbortController()
  const env = fixture(t, async (_command, options) => {
    assert.equal(options.signal, controller.signal)
    controller.abort()
    return result('ok\t7\n')
  })
  await assert.rejects(
    validateRemotePresentedFiles(identity, [{ path: 'one.txt' }], {
      ...env.dependencies,
      signal: controller.signal
    }),
    { name: 'AbortError' }
  )
  assert.equal(env.closes(), 1)
})

test('remote metadata inspection rejects a binding replaced during acquisition or verification', async (t) => {
  for (const phase of ['connect', 'inspect'] as const) {
    let hostAlias = 'cluster-a'
    const env = fixture(t, async () => {
      if (phase === 'inspect') hostAlias = 'cluster-b'
      return result('ok\t7\n')
    })
    const connectHost = env.dependencies.connectHost!
    await assert.rejects(
      validateRemotePresentedFiles(identity, [{ path: 'one.txt' }], {
        ...env.dependencies,
        getHostProfile: () => ({ id: 'profile-1', label: 'Cluster', hostAlias }),
        connectHost: async (request) => {
          const session = await connectHost(request)
          if (phase === 'connect') hostAlias = 'cluster-b'
          return session
        }
      }),
      /SSH project binding changed/
    )
    assert.equal(env.commands.length, phase === 'connect' ? 0 : 1)
    assert.equal(env.closes(), 1)
  }
})

test(
  'remote project alias nested within its canonical root preserves absolute and relative identities',
  { skip: !canRunPerl },
  async (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'phi-present-alias-overlap-')))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const root = join(base, 'project')
    const alias = join(root, 'alias')
    const other = join(base, 'other')
    mkdirSync(root)
    mkdirSync(other)
    symlinkSync(root, alias)
    writeFileSync(join(root, 'final.txt'), 'hello')
    const env = fixture(
      t,
      async (command) => {
        const raw = spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 10_000 })
        return result(raw.stdout, { code: raw.status, signal: raw.signal, stderr: raw.stderr })
      },
      alias,
      root
    )
    const batch = await validateRemotePresentedFiles(
      identity,
      [
        { path: 'final.txt' },
        { path: join(root, 'final.txt') },
        { path: join(alias, 'final.txt') },
        { path: 'alias/final.txt' },
        { path: 'final.txt/.' }
      ],
      env.dependencies
    )
    assert.deepEqual(batch.files, [
      {
        path: remoteWorkspaceUri('cluster-a', join(root, 'final.txt')),
        displayPath: 'final.txt',
        bytes: 5
      }
    ])
    assert.equal(batch.rejected.length, 4)
    assert.equal(env.commands.length, 1)
    unlinkSync(alias)
    symlinkSync(other, alias)
    await assert.rejects(
      validateRemotePresentedFiles(identity, [{ path: 'final.txt' }], env.dependencies),
      RemoteProjectRootChangedError
    )
    assert.equal(env.closes(), 2)
  }
)

test(
  'remote batch enforces per-path mtime filtering using elapsed duration without clock skew',
  { skip: !canRunPerl },
  async (t) => {
    const { utimesSync } = await import('node:fs')
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'phi-present-mtime-')))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const root = join(base, 'project')
    mkdirSync(root)
    const oldInput = join(root, 'task.json')
    const newOutput = join(root, 'gam_performance.csv')
    const trustedOld = join(root, 'trusted_report.md')
    writeFileSync(oldInput, '{"input":true}')
    writeFileSync(trustedOld, '# Trusted\n')
    const oldTime = new Date(Date.now() - 120_000)
    utimesSync(oldInput, oldTime, oldTime)
    utimesSync(trustedOld, oldTime, oldTime)
    const runStartMs = Date.now()
    writeFileSync(newOutput, 'Metric,Value\nR2,0.89\n')

    const env = fixture(
      t,
      async (command) => {
        const raw = spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 10_000 })
        return result(raw.stdout, { code: raw.status, signal: raw.signal, stderr: raw.stderr })
      },
      root,
      root
    )
    const batch = await validateRemotePresentedFiles(
      identity,
      [{ path: 'task.json' }, { path: 'gam_performance.csv' }, { path: 'trusted_report.md' }],
      {
        ...env.dependencies,
        requireModifiedSinceMsByPath: new Map([
          ['task.json', runStartMs],
          ['gam_performance.csv', runStartMs]
        ])
      }
    )
    assert.deepEqual(
      batch.files.map((f) => f.displayPath),
      ['gam_performance.csv', 'trusted_report.md']
    )
    assert.deepEqual(batch.rejected, [
      { path: 'task.json', reason: 'File was not modified during this run' }
    ])
    assert.equal(env.commands.length, 1)
  }
)

test(
  'remote batch fails closed on non-finite sinceMs and preserves filenames containing colons',
  { skip: !canRunPerl },
  async (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'phi-present-colon-')))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const root = join(base, 'project')
    mkdirSync(root)
    const colonFile = join(root, 'run_12:30.csv')
    const nanTarget = join(root, 'nan_target.csv')
    const runStartMs = Date.now()
    writeFileSync(colonFile, 'a,b\n1,2\n')
    writeFileSync(nanTarget, 'a,b\n3,4\n')

    const env = fixture(
      t,
      async (command) => {
        const raw = spawnSync('sh', ['-c', command], { encoding: 'utf8', timeout: 10_000 })
        return result(raw.stdout, { code: raw.status, signal: raw.signal, stderr: raw.stderr })
      },
      root,
      root
    )
    const batch = await validateRemotePresentedFiles(
      identity,
      [{ path: 'run_12:30.csv' }, { path: 'nan_target.csv' }],
      {
        ...env.dependencies,
        requireModifiedSinceMsByPath: new Map([
          ['run_12:30.csv', runStartMs],
          ['nan_target.csv', Number.NaN]
        ])
      }
    )
    assert.deepEqual(
      batch.files.map((f) => f.displayPath),
      ['run_12:30.csv']
    )
    assert.deepEqual(batch.rejected, [
      { path: 'nan_target.csv', reason: 'File was not modified during this run' }
    ])
  }
)
