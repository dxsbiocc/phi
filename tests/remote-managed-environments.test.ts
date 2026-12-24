import assert from 'node:assert/strict'
import test from 'node:test'

import { IPC } from '../src/shared/ipcChannels'
import { registerRemoteIpc } from '../src/main/ipc/remote-ipc'
import {
  listRemoteManagedEnvironments,
  parseRemoteManagedEnvironmentListOutput,
  removeRemoteManagedEnvironment,
  trimRemoteManagedEnvironmentCache
} from '../src/main/agent/remote-runtime/remote-managed-environments'
import type { RemoteRuntimeInputExec } from '../src/main/agent/remote-runtime/types'

const UV_ENV_ID = 'a'.repeat(64)
const R_ENV_ID = 'b'.repeat(64)
const INCOMPLETE_ENV_ID = 'c'.repeat(64)

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
}

test('parseRemoteManagedEnvironmentListOutput decodes uv, r.yaml, incomplete envs, aliases, and cache bytes', () => {
  const uvRecord = {
    backend: 'uv',
    ref: 'plugin:single-cell:single-cell',
    baseRef: 'plugin:single-cell:single-cell',
    envId: UV_ENV_ID,
    name: 'single-cell',
    prefix: `/home/user/.phi/runtime/envs/${UV_ENV_ID}`,
    packages: [],
    channels: [],
    added: ['leidenalg'],
    uvLockSha256: 'd'.repeat(64),
    pythonVersion: '3.12'
  }
  const rRecord = {
    ref: 'plugin:bulk-rna-seq:bulk-rna-seq',
    baseRef: 'plugin:bulk-rna-seq:bulk-rna-seq',
    envId: R_ENV_ID,
    name: 'bulk-rna-seq',
    prefix: `/home/user/.phi/runtime/envs/${R_ENV_ID}`,
    packages: ['r-base=4.5.3', 'c-compiler'],
    channels: ['conda-forge'],
    added: [],
    rSpec: {
      specSha256: 'e'.repeat(64),
      rVersion: '4.5.3',
      bioconductor: '3.22',
      repos: ['https://cloud.r-project.org'],
      packages: ['DESeq2', 'tidyestimate'],
      archived: [
        {
          name: 'gelnet',
          url: 'https://cran.r-project.org/src/contrib/Archive/gelnet/gelnet_1.2.2.tar.gz'
        }
      ],
      github: []
    }
  }
  const stdout = [
    'ROOT\t/home/user/.phi/runtime',
    'CACHE\t2048',
    `ALIAS\t${b64({ envId: UV_ENV_ID, ref: 'plugin:single-cell:single-cell' })}`,
    `ALIAS\t${b64({ envId: R_ENV_ID, ref: 'plugin:bulk-rna-seq:bulk-rna-seq' })}`,
    `ENV\t${UV_ENV_ID}\t102400\t1\t${b64(uvRecord)}`,
    `ENV\t${R_ENV_ID}\t512000\t1\t${b64(rRecord)}`,
    `ENV\t${INCOMPLETE_ENV_ID}\t4096\t0\t`
  ].join('\n')

  const snapshot = parseRemoteManagedEnvironmentListOutput(
    'ssh-config:gpu',
    '~/.phi/runtime',
    stdout
  )
  assert.equal(snapshot.hostProfileId, 'ssh-config:gpu')
  assert.equal(snapshot.runtimeRoot, '/home/user/.phi/runtime')
  assert.equal(snapshot.cacheBytes, 2048 * 1024)
  assert.equal(snapshot.environments.length, 3)

  // Sorted: ready first, largest size first
  assert.equal(snapshot.environments[0]?.envId, R_ENV_ID)
  assert.equal(snapshot.environments[0]?.backend, 'r-yaml')
  assert.equal(snapshot.environments[0]?.runtimeKind, 'r')
  assert.equal(snapshot.environments[0]?.state, 'ready')
  assert.deepEqual(snapshot.environments[0]?.rPackages, ['DESeq2', 'gelnet', 'tidyestimate'])
  assert.deepEqual(snapshot.environments[0]?.aliases, ['plugin:bulk-rna-seq:bulk-rna-seq'])

  const rSourceOnlyId = 'd'.repeat(64)
  const rSourceMarker = Buffer.from(
    JSON.stringify({
      ref: 'project:remote-r-src',
      baseRef: 'phi:r@1',
      envId: rSourceOnlyId,
      name: 'remote-r-src',
      prefix: `/home/user/.phi/runtime/envs/${rSourceOnlyId}`,
      packages: ['r-base=4.4.1'],
      added: [],
      channels: ['conda-forge'],
      sourcePackages: [
        { language: 'r', name: 'CustomBioPkg', url: 'https://example.org/pkg.tar.gz' }
      ]
    })
  ).toString('base64')
  const rSourceSnap = parseRemoteManagedEnvironmentListOutput(
    'ssh-config:gpu',
    '~/.phi/runtime',
    `ROOT\t/home/user/.phi/runtime\nCACHE\t0\nENV\t${rSourceOnlyId}\t1024\t1\t${rSourceMarker}\n`
  )
  assert.deepEqual(rSourceSnap.environments[0]?.rPackages, ['CustomBioPkg'])

  assert.equal(snapshot.environments[1]?.envId, UV_ENV_ID)
  assert.equal(snapshot.environments[1]?.backend, 'uv')
  assert.equal(snapshot.environments[1]?.runtimeKind, 'python')
  assert.equal(snapshot.environments[1]?.pythonVersion, '3.12')
  assert.deepEqual(snapshot.environments[1]?.added, ['leidenalg'])
  assert.deepEqual(snapshot.environments[1]?.aliases, ['plugin:single-cell:single-cell'])

  assert.equal(snapshot.environments[2]?.envId, INCOMPLETE_ENV_ID)
  assert.equal(snapshot.environments[2]?.state, 'incomplete')
})

test('listRemoteManagedEnvironments handles missing runtimeRoot cleanly', async () => {
  const seenScripts: string[] = []
  const execWithInput: RemoteRuntimeInputExec = async (script) => {
    seenScripts.push(script)
    return { code: 0, stdout: 'ROOT\t/home/user/.phi/runtime\nCACHE\t0\n', stderr: '' }
  }
  const snapshot = await listRemoteManagedEnvironments('ssh-config:gpu', {
    runtimeRoot: '~/.phi/runtime',
    execWithInput
  })
  assert.equal(seenScripts.length, 1)
  assert.match(seenScripts[0] ?? '', /cache\/r-spec/)
  assert.match(seenScripts[0] ?? '', /sources/)
  assert.match(seenScripts[0] ?? '', /\.phi-uv-ready\.json/)
  assert.match(seenScripts[0] ?? '', /conda-meta\/history/)
  assert.equal(snapshot.environments.length, 0)
  assert.equal(snapshot.cacheBytes, 0)
})

test('removeRemoteManagedEnvironment validates envId and parses freed bytes', async () => {
  await assert.rejects(
    () =>
      removeRemoteManagedEnvironment('ssh-config:gpu', '../etc/passwd', {
        runtimeRoot: '~/.phi/runtime',
        execWithInput: async () => ({ code: 0, stdout: '', stderr: '' })
      }),
    /invalid/i
  )

  let capturedScript = ''
  const result = await removeRemoteManagedEnvironment('ssh-config:gpu', UV_ENV_ID, {
    runtimeRoot: '~/.phi/runtime',
    execWithInput: async (script) => {
      capturedScript = script
      return { code: 0, stdout: 'REMOVED\t1\t51200\n', stderr: '' }
    }
  })
  assert.equal(result.removed, true)
  assert.equal(result.envId, UV_ENV_ID)
  assert.equal(result.bytesFreed, 51200 * 1024)
  assert.match(capturedScript, new RegExp(UV_ENV_ID))
  assert.match(capturedScript, /if \[ -L "\$phi_target" \]; then exit 42; fi/)
})

test('removeRemoteManagedEnvironment rejects symlink exit code 42', async () => {
  await assert.rejects(
    () =>
      removeRemoteManagedEnvironment('ssh-config:gpu', UV_ENV_ID, {
        runtimeRoot: '~/.phi/runtime',
        execWithInput: async () => ({ code: 42, stdout: '', stderr: '' })
      }),
    /symlink/i
  )
})

test('trimRemoteManagedEnvironmentCache parses freed bytes', async () => {
  let capturedScript = ''
  const result = await trimRemoteManagedEnvironmentCache('ssh-config:gpu', {
    runtimeRoot: '~/.phi/runtime',
    execWithInput: async (script) => {
      capturedScript = script
      return { code: 0, stdout: 'FREED\t8192\n', stderr: '' }
    }
  })
  assert.equal(result.bytesFreed, 8192 * 1024)
  assert.match(capturedScript, /cache\/uv/)
  assert.match(capturedScript, /cache\/r-spec/)
  assert.match(capturedScript, /sources/)
  assert.match(capturedScript, /pkgs/)
})

test('registerRemoteIpc validates remote managed environment handler arguments', async () => {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  registerRemoteIpc({
    ipcMain: {
      handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, async (...args: unknown[]) => await listener(...args))
      }
    }
  })

  assert.ok(handlers.has(IPC.remote.listManagedEnvironments))
  assert.ok(handlers.has(IPC.remote.removeManagedEnvironment))
  assert.ok(handlers.has(IPC.remote.trimManagedEnvironmentCache))

  await assert.rejects(
    () => handlers.get(IPC.remote.listManagedEnvironments)!(null, ''),
    /SSH 服务器档案 ID 无效/
  )
  await assert.rejects(
    () => handlers.get(IPC.remote.removeManagedEnvironment)!(null, 'ssh-config:gpu', 'not-a-hash'),
    /远程环境 ID 无效/
  )
  await assert.rejects(
    () => handlers.get(IPC.remote.trimManagedEnvironmentCache)!(null, 123),
    /SSH 服务器档案 ID 无效/
  )
})
