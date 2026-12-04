import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { CodedError } from '../src/shared/errorCodes'
import { saveCapabilityProfile } from '../src/main/agent/workspace-host/capability-profile-store'
import { parseHostCapabilityProbe } from '../src/main/agent/workspace-host/probe'
import { RemoteWorkspaceHostRegistry } from '../src/main/agent/workspace-host/remote-registry'
import { SshHost, SshHostClosedError } from '../src/main/agent/workspace-host/ssh-host'
import type { SshHostConfig } from '../src/main/agent/workspace-host/ssh-host-context'
import type { WorkspaceHost } from '../src/main/agent/workspace-host/types'
import { createLocalShellSession, installSetsidShim } from './helpers/localShellSession'
import { completeProbeOutput } from './helpers/probeFixture'

test('remote workspace host registry keeps one host per Phi session until release', async () => {
  let hostsCreated = 0
  const host = {
    fs: {} as WorkspaceHost['fs'],
    exec: {} as WorkspaceHost['exec'],
    capabilities() {
      throw new Error('not used')
    }
  } satisfies WorkspaceHost
  const registry = new RemoteWorkspaceHostRegistry({
    resolveBinding: (request) => ({
      sessionId: request.sessionId,
      projectId: request.projectId,
      hostAlias: 'cluster-a',
      remoteRoot: '/remote/project',
      canonicalRoot: '/canonical/project',
      cacheKey: 'host-a:/canonical/project',
      config: {
        remoteRoot: '/remote/project',
        canonicalRoot: '/canonical/project',
        connect: async () => {
          throw new Error('not used')
        }
      }
    }),
    createHost: () => {
      hostsCreated += 1
      return host
    }
  })

  await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
  await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
  assert.equal(hostsCreated, 1)

  registry.releaseSession('session-a')
  await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
  assert.equal(hostsCreated, 2)
})

test('confirmed remote commands pin the canonical session root and recheck the binding before dispatch', async () => {
  let cacheKey = 'host-a:/canonical/project'
  let changeBeforeDispatch = false
  let launches = 0
  const command = ['/bin/bash', '-c', 'pwd'] as const
  const registry = new RemoteWorkspaceHostRegistry({
    resolveBinding: (request) => ({
      ...request,
      hostAlias: 'cluster-a',
      remoteRoot: '/remote/project',
      canonicalRoot: '/canonical/project',
      cacheKey,
      config: {
        remoteRoot: '/remote/project',
        canonicalRoot: '/canonical/project',
        connect: async () => {
          throw new Error('not used')
        }
      }
    }),
    createHost: () => ({
      fs: {} as WorkspaceHost['fs'],
      exec: {
        async run(argv, options) {
          assert.deepEqual(argv, command)
          assert.equal(options.cwd, '/canonical/project')
          if (changeBeforeDispatch) cacheKey = 'another-host:/canonical/project'
          options.beforeExec?.()
          launches++
          return { stdout: options.cwd, stderr: '', code: 0, signal: null, truncated: false }
        },
        async spawnBackground() {
          throw new Error('not used')
        }
      },
      capabilities() {
        throw new Error('not used')
      }
    })
  })
  const identity = { sessionId: 'session-a', projectId: 'project-a' }
  const expectedBinding = cacheKey
  const first = await registry.runSessionCommand(identity, expectedBinding, command, {})
  assert.equal(first.stdout, '/canonical/project')
  changeBeforeDispatch = true
  await assert.rejects(
    registry.runSessionCommand(identity, expectedBinding, command, {}),
    /SSH project binding changed/
  )
  assert.equal(launches, 1)
})

test('isolated remote session stays owned across regular session cleanup', async () => {
  let created = 0
  const closed: number[] = []
  const registry = new RemoteWorkspaceHostRegistry({
    resolveBinding: (request) => ({
      sessionId: request.sessionId,
      projectId: request.projectId,
      hostAlias: 'cluster-a',
      remoteRoot: '/remote/project',
      canonicalRoot: '/remote/project',
      cacheKey: 'cluster-a:/remote/project',
      config: {
        remoteRoot: '/remote/project',
        canonicalRoot: '/remote/project',
        connect: async () => {
          throw new Error('not used')
        }
      }
    }),
    createHost: () => {
      const id = ++created
      return {
        fs: {} as WorkspaceHost['fs'],
        exec: {} as WorkspaceHost['exec'],
        capabilities() {
          throw new Error('not used')
        },
        async close() {
          closed.push(id)
        }
      }
    }
  })
  const request = { sessionId: 'session-a', projectId: 'project-a' }
  await registry.connect(request)
  const isolated = await registry.connectIsolated(request)
  assert.equal(created, 2)
  await registry.releaseSession(request.sessionId)
  assert.deepEqual(closed, [1])
  await isolated.close()
  assert.deepEqual(closed, [1, 2])
})

test('remote workspace host registry releases a host after its connection fails', async () => {
  let hostsCreated = 0
  const registry = new RemoteWorkspaceHostRegistry({
    resolveBinding: (request) => ({
      sessionId: request.sessionId,
      projectId: request.projectId,
      hostAlias: 'cluster-a',
      remoteRoot: '/remote/project',
      canonicalRoot: '/canonical/project',
      cacheKey: 'host-a:/canonical/project',
      config: {
        remoteRoot: '/remote/project',
        canonicalRoot: '/canonical/project',
        connect: async () => {
          throw new Error('not used')
        }
      }
    }),
    createHost: () => {
      hostsCreated += 1
      return {
        fs: {} as WorkspaceHost['fs'],
        exec: {
          async run() {
            throw new CodedError('TRANSPORT_LOST', 'SSH connection lost')
          },
          async spawnBackground() {
            throw new Error('not used')
          }
        },
        capabilities() {
          throw new Error('not used')
        }
      }
    }
  })

  const first = await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
  await assert.rejects(first.exec('true'), /connection lost/)
  await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })

  assert.equal(hostsCreated, 2)
})

test('remote workspace host registry closes cached helper transports on release', async () => {
  let closes = 0
  const host = {
    fs: {} as WorkspaceHost['fs'],
    exec: {} as WorkspaceHost['exec'],
    capabilities() {
      throw new Error('not used')
    },
    async close() {
      closes += 1
    }
  } satisfies WorkspaceHost
  const registry = new RemoteWorkspaceHostRegistry({
    resolveBinding: (request) => ({
      sessionId: request.sessionId,
      projectId: request.projectId,
      hostAlias: 'cluster-a',
      remoteRoot: '/remote/project',
      canonicalRoot: '/canonical/project',
      cacheKey: 'host-a:/canonical/project',
      config: {
        remoteRoot: '/remote/project',
        canonicalRoot: '/canonical/project',
        connect: async () => {
          throw new Error('not used')
        }
      }
    }),
    createHost: () => host
  })

  await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
  await registry.releaseAll()

  assert.equal(closes, 1)
})

test('remote workspace registry carries platform data across helper version invalidation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-helper-registry-'))
  const agentDir = join(root, 'agent')
  const resourceRoot = join(root, 'resources')
  const profileKey = { hostAlias: 'cluster-a', projectRoot: '/remote/project' }
  let captured: SshHostConfig | undefined
  try {
    mkdirSync(resourceRoot)
    writeFileSync(
      join(resourceRoot, 'manifest.json'),
      `${JSON.stringify({ version: '0.2.0', platforms: {} })}\n`
    )
    const detected = parseHostCapabilityProbe(
      completeProbeOutput('platform.os=Darwin\nplatform.arch=arm64')
    )
    saveCapabilityProfile(profileKey, { ...detected, helperVersion: '0.1.0' }, agentDir)
    const registry = new RemoteWorkspaceHostRegistry({
      agentDir,
      helperResourceRoot: resourceRoot,
      resolveBinding: (request) => ({
        sessionId: request.sessionId,
        projectId: request.projectId,
        hostAlias: profileKey.hostAlias,
        remoteRoot: profileKey.projectRoot,
        canonicalRoot: profileKey.projectRoot,
        cacheKey: 'cluster-a:/remote/project',
        config: {
          remoteRoot: profileKey.projectRoot,
          canonicalRoot: profileKey.projectRoot,
          connect: async () => {
            throw new Error('not used')
          }
        }
      }),
      createHost: (config) => {
        captured = config
        return {
          fs: {} as WorkspaceHost['fs'],
          exec: {} as WorkspaceHost['exec'],
          capabilities: () => detected
        }
      }
    })

    await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })

    assert.equal(captured?.helper?.artifact.version, '0.2.0')
    assert.equal(captured?.helper?.profile.helperVersion, undefined)
    assert.equal(captured?.helper?.profile.platform.os, 'darwin')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a host with an installed 0.2.0 helper is reinstalled instead of running 0.3.0 subcommands on it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-helper-registry-old-protocol-'))
  const agentDir = join(root, 'agent')
  const resourceRoot = join(root, 'resources')
  const profileKey = { hostAlias: 'cluster-a', projectRoot: '/remote/project' }
  let captured: SshHostConfig | undefined
  try {
    mkdirSync(resourceRoot)
    // 0.3.0 added the project-plugin-guard and remote-session-preflight subcommands.
    writeFileSync(
      join(resourceRoot, 'manifest.json'),
      `${JSON.stringify({ version: '0.3.0', platforms: {} })}\n`
    )
    const detected = parseHostCapabilityProbe(
      completeProbeOutput('platform.os=Linux\nplatform.arch=x86_64')
    )
    const sha256 = 'a'.repeat(64)
    saveCapabilityProfile(
      profileKey,
      {
        ...detected,
        helperVersion: '0.2.0',
        helperReadyMarker: { schema: 1, kind: 'remote-helper', version: '0.2.0', sha256 },
        helperManagedRoot: '/home/user/.phi/remote',
        helperDirectory: '/home/user/.phi/remote/0.2.0',
        helperStatus: { state: 'available', version: '0.2.0', affectedCapabilities: [] }
      },
      agentDir
    )
    const registry = new RemoteWorkspaceHostRegistry({
      agentDir,
      helperResourceRoot: resourceRoot,
      resolveBinding: (request) => ({
        sessionId: request.sessionId,
        projectId: request.projectId,
        hostAlias: profileKey.hostAlias,
        remoteRoot: profileKey.projectRoot,
        canonicalRoot: profileKey.projectRoot,
        cacheKey: 'cluster-a:/remote/project',
        config: {
          remoteRoot: profileKey.projectRoot,
          canonicalRoot: profileKey.projectRoot,
          connect: async () => {
            throw new Error('not used')
          }
        }
      }),
      createHost: (config) => {
        captured = config
        return {
          fs: {} as WorkspaceHost['fs'],
          exec: {} as WorkspaceHost['exec'],
          capabilities: () => detected
        }
      }
    })

    await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })

    assert.equal(captured?.helper?.artifact.version, '0.3.0')
    const stale = captured?.helper?.profile
    assert.equal(stale?.helperVersion, undefined)
    assert.equal(stale?.helperReadyMarker, undefined)
    assert.equal(stale?.helperManagedRoot, undefined)
    assert.equal(stale?.helperDirectory, undefined)
    // The real host built from that configuration must not hand the 0.2.0
    // installation to startup: it has to install the current helper first.
    const host = new SshHost(captured!)
    assert.equal(host.managedRemoteHelper(), undefined)
    await host.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remote workspace registry keeps a current degraded helper on pure SSH', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-helper-registry-degraded-'))
  const agentDir = join(root, 'agent')
  const resourceRoot = join(root, 'resources')
  const profileKey = { hostAlias: 'cluster-a', projectRoot: '/remote/project' }
  let captured: SshHostConfig | undefined
  try {
    mkdirSync(resourceRoot)
    writeFileSync(
      join(resourceRoot, 'manifest.json'),
      `${JSON.stringify({ version: '0.2.0', platforms: {} })}\n`
    )
    const detected = parseHostCapabilityProbe(
      completeProbeOutput('platform.os=Darwin\nplatform.arch=arm64')
    )
    saveCapabilityProfile(
      profileKey,
      {
        ...detected,
        helperVersion: '0.2.0',
        helperStatus: {
          state: 'degraded',
          reason: 'helper unavailable',
          version: '0.2.0',
          affectedCapabilities: ['fs', 'exec', 'background']
        },
        runtimeRoot: {
          source: 'host',
          checkedAt: '2026-10-10T00:00:00.000Z',
          status: 'checked',
          hasHardError: false,
          warningCodes: [],
          micromamba: { status: 'installed', version: '2.8.0-0' },
          checks: {
            pathResolution: 'ok',
            creation: 'ok',
            ownership: 'ok',
            permissions: 'ok',
            filesystem: 'ok',
            space: 'ok',
            executable: 'ok',
            sharedFilesystem: 'ok'
          }
        }
      },
      agentDir
    )
    const registry = new RemoteWorkspaceHostRegistry({
      agentDir,
      expectedMicromambaVersion: '2.9.0-0',
      helperResourceRoot: resourceRoot,
      resolveBinding: (request) => ({
        sessionId: request.sessionId,
        projectId: request.projectId,
        hostAlias: profileKey.hostAlias,
        remoteRoot: profileKey.projectRoot,
        canonicalRoot: profileKey.projectRoot,
        cacheKey: 'cluster-a:/remote/project',
        config: {
          remoteRoot: profileKey.projectRoot,
          canonicalRoot: profileKey.projectRoot,
          connect: async () => {
            throw new Error('not used')
          }
        }
      }),
      createHost: (config) => {
        captured = config
        return {
          fs: {} as WorkspaceHost['fs'],
          exec: {} as WorkspaceHost['exec'],
          capabilities: () => detected
        }
      }
    })

    await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })

    assert.equal(captured?.helper, undefined)
    assert.equal(captured?.capabilityProfile?.helperStatus?.state, 'degraded')
    assert.deepEqual(captured?.capabilityProfile?.runtimeRoot?.micromamba, {
      status: 'outdated',
      version: '2.8.0-0'
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remote registry configures a cold development helper without compiling or connecting at construction', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-helper-registry-development-'))
  const agentDir = join(root, 'agent')
  const profileKey = { hostAlias: 'cluster-a', projectRoot: '/remote/project' }
  let captured: SshHostConfig | undefined
  try {
    mkdirSync(join(root, 'helper'))
    mkdirSync(join(root, 'scripts'))
    writeFileSync(join(root, 'helper', 'VERSION'), '0.1.0\n')
    writeFileSync(join(root, 'scripts', 'build-helper.mjs'), 'throw new Error("must not compile")')
    const detected = parseHostCapabilityProbe(
      completeProbeOutput('platform.os=Linux\nplatform.arch=aarch64')
    )
    saveCapabilityProfile(profileKey, detected, agentDir)
    const registry = new RemoteWorkspaceHostRegistry({
      agentDir,
      helperDevelopmentRoot: root,
      resolveBinding: (request) => ({
        sessionId: request.sessionId,
        projectId: request.projectId,
        hostAlias: profileKey.hostAlias,
        remoteRoot: profileKey.projectRoot,
        canonicalRoot: profileKey.projectRoot,
        cacheKey: 'cluster-a:/remote/project',
        config: {
          remoteRoot: profileKey.projectRoot,
          canonicalRoot: profileKey.projectRoot,
          connect: async () => {
            throw new Error('must not connect')
          }
        }
      }),
      createHost: (config) => {
        captured = config
        return {
          fs: {} as WorkspaceHost['fs'],
          exec: {} as WorkspaceHost['exec'],
          capabilities: () => detected
        }
      }
    })
    await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
    assert.equal(captured?.helper?.artifact.version, '0.1.0')
    assert.equal(captured?.helper?.artifact.localPath, '')
    assert.equal(typeof captured?.helper?.prepareArtifact, 'function')

    await registry.releaseAll()
    saveCapabilityProfile(
      profileKey,
      {
        ...detected,
        helperVersion: '0.1.0',
        helperStatus: {
          state: 'degraded',
          reason: 'previous development build failed',
          version: '0.1.0',
          affectedCapabilities: ['fs', 'exec', 'background']
        }
      },
      agentDir
    )
    await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
    assert.equal(
      typeof captured?.helper?.prepareArtifact,
      'function',
      'development build failure must permit a later connection to retry'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remote workspace host registry starts the helper when the project host opens and falls back when it fails', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-registry-eager-'))
  let connects = 0
  const shim = mkdtempSync(join(tmpdir(), 'phi-registry-eager-shim-'))
  const restoreSetsid = installSetsidShim(shim)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'phi-registry-eager-root-')))
  const registry = new RemoteWorkspaceHostRegistry({
    agentDir,
    resolveBinding: (request) => ({
      sessionId: request.sessionId,
      projectId: request.projectId,
      hostAlias: 'cluster-a',
      remoteRoot: root,
      canonicalRoot: root,
      cacheKey: 'host-a:eager',
      config: {
        remoteRoot: root,
        canonicalRoot: root,
        connect: async () => {
          connects += 1
          if (connects === 1) throw new Error('helper session refused')
          return createLocalShellSession(root)
        }
      }
    })
  })
  try {
    const session = await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
    // The helper attempt starts on open, before any file operation is requested.
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    assert.equal(connects, 1)
    // Its failure leaves a working pure-SSH host that shares one connection afterwards.
    assert.equal((await session.exec('echo ok')).stdout, 'ok\n')
    await session.exec('echo again')
    assert.equal(connects, 2)
  } finally {
    await registry.releaseAll()
    restoreSetsid()
    rmSync(shim, { recursive: true, force: true })
    rmSync(agentDir, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

function closableRegistry(hosts: WorkspaceHost[]): {
  registry: RemoteWorkspaceHostRegistry
  created: () => number
} {
  let created = 0
  const registry = new RemoteWorkspaceHostRegistry({
    resolveBinding: (request) => ({
      sessionId: request.sessionId,
      projectId: request.projectId,
      hostAlias: 'cluster-a',
      remoteRoot: '/remote/project',
      canonicalRoot: '/canonical/project',
      cacheKey: 'host-a:/canonical/project',
      config: {
        remoteRoot: '/remote/project',
        canonicalRoot: '/canonical/project',
        connect: async () => {
          throw new Error('not used')
        }
      }
    }),
    createHost: () => hosts[Math.min(created++, hosts.length - 1)]!
  })
  return { registry, created: () => created }
}

function fakeHost(run: () => Promise<unknown>): WorkspaceHost {
  return {
    fs: {} as WorkspaceHost['fs'],
    exec: { run, spawnBackground: async () => undefined as never } as WorkspaceHost['exec'],
    capabilities() {
      throw new Error('not used')
    }
  }
}

test('remote workspace connection rejects a replaced pinned binding before creating a host', async () => {
  const { registry, created } = closableRegistry([fakeHost(async () => undefined)])
  const request = { sessionId: 'session-a', projectId: 'project-a' }
  await assert.rejects(
    registry.connect({ ...request, expectedBindingKey: 'different-host:/canonical/project' }),
    /SSH project binding changed/
  )
  assert.equal(created(), 0)
  const session = await registry.connect({
    ...request,
    expectedBindingKey: 'host-a:/canonical/project'
  })
  assert.equal(created(), 1)
  await session.close()
})

test('remote workspace registry retries once on a fresh host when the host closed before dispatch', async () => {
  let closedCalls = 0
  const closed = fakeHost(async () => {
    closedCalls += 1
    throw new SshHostClosedError()
  })
  const ok = fakeHost(async () => ({ code: 0, signal: null, stdout: 'done', stderr: '' }))
  const { registry, created } = closableRegistry([closed, ok])

  const session = await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
  const result = await session.exec('echo done')

  assert.equal(result.stdout, 'done')
  assert.equal(closedCalls, 1)
  assert.equal(created(), 2)
})

test('remote workspace registry reports a lost connection when the fresh host is also closed', async () => {
  let calls = 0
  const closed = fakeHost(async () => {
    calls += 1
    throw new SshHostClosedError()
  })
  const { registry } = closableRegistry([closed])

  const session = await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
  await assert.rejects(session.exec('echo done'), (error: unknown) => {
    assert.ok(error instanceof CodedError)
    assert.equal(error.code, 'TRANSPORT_LOST')
    assert.match(error.message, /SSH 连接中断/)
    assert.doesNotMatch(error.message, /host is closed/)
    return true
  })
  assert.equal(calls, 2)
})

test('remote workspace registry never retries a failure that is not a pre-dispatch close', async () => {
  let calls = 0
  const broken = fakeHost(async () => {
    calls += 1
    throw new Error('connection reset')
  })
  const { registry, created } = closableRegistry([broken])

  const session = await registry.connect({ sessionId: 'session-a', projectId: 'project-a' })
  await assert.rejects(session.exec('echo done'), /connection reset/)
  assert.equal(calls, 1)
  assert.equal(created(), 1)
})
