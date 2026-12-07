import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { IpcMainInvokeEvent } from 'electron'

import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import {
  acquireLocalAssetLock,
  buildDeleteRemoteSharedAssetCommand,
  commitLocalSharedAsset,
  commitRemoteSharedAsset,
  deleteLocalSharedAsset,
  deleteRemoteSharedAsset,
  inspectHostSharedResources,
  listManagedResourceHosts,
  localAssetDir,
  localRegistryPath,
  makeTreeWritable,
  probeHostSharedStorage,
  readRemoteRegistryCache,
  remoteAssetDir,
  remoteRegistryPath,
  removeHostSharedAsset,
  saveHostResourceStoreConfig,
  saveHostSharedResourceConfig,
  writeRemoteRegistryCache
} from '../src/main/agent/resources/index'
import { saveCapabilityProfile } from '../src/main/agent/workspace-host/capability-profile-store'
import {
  parseHostCapabilityProbe,
  type ProbedHostCapabilityProfile
} from '../src/main/agent/workspace-host/probe-parse'
import {
  FAST_PROBE_END_SENTINEL,
  FAST_PROBE_START_SENTINEL,
  SLOW_PROBE_END_SENTINEL,
  SLOW_PROBE_START_SENTINEL
} from '../src/main/agent/workspace-host/probe-script'
import type {
  RemoteExecResult,
  RemoteSshSession
} from '../src/main/agent/wrappers/remote-ssh-session'
import { registerSharedReferencesIpc } from '../src/main/ipc/shared-references-ipc'
import { IPC } from '../src/shared/ipcChannels'
import {
  LOCAL_RESOURCE_HOST_ID,
  type HostResourceStoreConfig,
  type HostSharedResourceSnapshot,
  type HostStorageProbeResult,
  type ManagedResourceHostSummary,
  type SharedAssetRecord,
  type SharedAssetRegistry
} from '../src/shared/sharedReferenceTypes'

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'phi-shared-gov-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      makeTreeWritable(dir)
      rmSync(dir, { recursive: true, force: true })
    })
}

function makeRecord(overrides: Partial<SharedAssetRecord> = {}): SharedAssetRecord {
  const kind = overrides.kind ?? 'reference_genome'
  const fingerprint = overrides.fingerprint ?? '0123456789abcdef01234567'
  return {
    schemaVersion: 1,
    assetId: `${kind}/${fingerprint}`,
    kind,
    fingerprint,
    wrapperId: 'phi/reference-genome-fetch',
    outputId: 'fasta',
    outputType: 'file',
    payloadRelativePath: 'genome.fa',
    toolVersionFingerprint: 'container:abcdef0123456789',
    platform: { os: 'linux', arch: 'x86_64' },
    keyParams: { species: 'homo_sapiens', assembly: 'GRCh38' },
    sizeBytes: 128,
    createdAt: '2026-12-07T00:00:00.000Z',
    ...overrides
  }
}

function createPosixShellSession(options?: {
  onClose?: () => void
  onExec?: (command: string) => void
  env?: NodeJS.ProcessEnv
}): RemoteSshSession {
  return {
    async exec(command: string): Promise<RemoteExecResult> {
      options?.onExec?.(command)
      const res = spawnSync('/bin/sh', ['-c', command], {
        encoding: 'utf8',
        env: options?.env ?? process.env
      })
      return {
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        code: res.status,
        signal: res.signal
      }
    },
    async readTextFile() {
      throw new Error('not implemented in mock')
    },
    async writeTextFile() {
      throw new Error('not implemented in mock')
    },
    async mkdirp() {
      throw new Error('not implemented in mock')
    },
    async exists() {
      return false
    },
    async uploadFile() {
      throw new Error('not implemented in mock')
    },
    async close() {
      options?.onClose?.()
      await Promise.resolve()
    }
  }
}

function makeSampleCapabilityProfile(helperManagedRoot: string): ProbedHostCapabilityProfile {
  const raw = [
    FAST_PROBE_START_SENTINEL,
    'platform.os=linux',
    'platform.arch=x86_64',
    'probe.fast_complete=1',
    FAST_PROBE_END_SENTINEL,
    SLOW_PROBE_START_SENTINEL,
    'probe.slow_complete=1',
    SLOW_PROBE_END_SENTINEL
  ].join('\n')
  return {
    ...parseHostCapabilityProbe(raw),
    helperManagedRoot
  }
}

describe('deleteLocalSharedAsset', () => {
  it('deletes a read-only asset cleanly, preserves siblings, and rebuilds registry.json', async () => {
    await withTempDir((dir) => {
      const storeRoot = join(dir, 'store')
      const src1 = join(dir, 'src1.fa')
      const src2 = join(dir, 'src2.fa')
      writeFileSync(src1, '>chr1\nACGT\n', 'utf8')
      writeFileSync(src2, '>chr2\nTGCA\n', 'utf8')

      const fp1 = 'aaaaaaaaaaaaaaaaaaaaaaaa'
      const fp2 = 'bbbbbbbbbbbbbbbbbbbbbbbb'
      commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'user',
        record: makeRecord({ kind: 'reference_genome', fingerprint: fp1 }),
        sourcePath: src1
      })
      commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'user',
        record: makeRecord({ kind: 'reference_genome', fingerprint: fp2 }),
        sourcePath: src2
      })

      assert.equal(existsSync(localAssetDir(storeRoot, 'reference_genome', fp1)), true)
      assert.equal(deleteLocalSharedAsset(storeRoot, 'reference_genome', fp1), true)
      assert.equal(existsSync(localAssetDir(storeRoot, 'reference_genome', fp1)), false)
      assert.equal(existsSync(localAssetDir(storeRoot, 'reference_genome', fp2)), true)

      const registry = JSON.parse(
        readFileSync(localRegistryPath(storeRoot), 'utf8')
      ) as SharedAssetRegistry
      assert.deepEqual(Object.keys(registry.assets), [`reference_genome/${fp2}`])

      assert.equal(deleteLocalSharedAsset(storeRoot, 'reference_genome', fp1), false)
    })
  })

  it('rejects path traversal and invalid kind or fingerprint', async () => {
    await withTempDir((dir) => {
      const storeRoot = join(dir, 'store')
      assert.throws(() =>
        deleteLocalSharedAsset(storeRoot, '../escape', 'aaaaaaaaaaaaaaaaaaaaaaaa')
      )
      assert.throws(() => deleteLocalSharedAsset(storeRoot, 'a/b', 'aaaaaaaaaaaaaaaaaaaaaaaa'))
      assert.throws(() => deleteLocalSharedAsset(storeRoot, 'reference_genome', '../aaaaaaaaaaaa'))
      assert.throws(() => deleteLocalSharedAsset(storeRoot, 'reference_genome', 'not-hex'))
      assert.throws(() =>
        deleteLocalSharedAsset('', 'reference_genome', 'aaaaaaaaaaaaaaaaaaaaaaaa')
      )
    })
  })

  it('refuses deletion while the asset build lock is actively held', async () => {
    await withTempDir((dir) => {
      const storeRoot = join(dir, 'store')
      const src = join(dir, 'src.fa')
      writeFileSync(src, '>chr1\nAAAA\n', 'utf8')
      const fp = 'cccccccccccccccccccccccc'

      commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'user',
        record: makeRecord({ kind: 'reference_genome', fingerprint: fp }),
        sourcePath: src
      })

      const lock = acquireLocalAssetLock(storeRoot, fp)
      assert.ok(lock)
      try {
        assert.throws(
          () => deleteLocalSharedAsset(storeRoot, 'reference_genome', fp),
          /currently being built/i
        )
        assert.equal(existsSync(localAssetDir(storeRoot, 'reference_genome', fp)), true)
      } finally {
        lock.release()
      }

      assert.equal(deleteLocalSharedAsset(storeRoot, 'reference_genome', fp), true)
      assert.equal(existsSync(localAssetDir(storeRoot, 'reference_genome', fp)), false)
    })
  })
})

describe('deleteRemoteSharedAsset', () => {
  it('deletes a read-only remote asset via POSIX sh, rebuilds registry.json, and handles absent assets', async () => {
    await withTempDir(async (dir) => {
      const storeRoot = join(dir, 'remote-store')
      const src1 = join(dir, 'r1.fa')
      const src2 = join(dir, 'r2.fa')
      writeFileSync(src1, '>chr1\nACGT\n', 'utf8')
      writeFileSync(src2, '>chr2\nGGGG\n', 'utf8')

      const session = createPosixShellSession()
      const fp1 = '111111111111111111111111'
      const fp2 = '222222222222222222222222'

      await commitRemoteSharedAsset(session, {
        writableRoot: storeRoot,
        sharingMode: 'user',
        record: makeRecord({ kind: 'reference_genome', fingerprint: fp1 }),
        sourceRemotePath: src1,
        linkSourceToAsset: false
      })
      await commitRemoteSharedAsset(session, {
        writableRoot: storeRoot,
        sharingMode: 'user',
        record: makeRecord({ kind: 'reference_genome', fingerprint: fp2 }),
        sourceRemotePath: src2,
        linkSourceToAsset: false
      })

      assert.equal(await deleteRemoteSharedAsset(session, storeRoot, 'reference_genome', fp1), true)
      assert.equal(existsSync(remoteAssetDir(storeRoot, 'reference_genome', fp1)), false)
      assert.equal(existsSync(remoteAssetDir(storeRoot, 'reference_genome', fp2)), true)
      assert.equal(existsSync(join(storeRoot, '.locks', `${fp1}.lock`)), false)

      const registry = JSON.parse(
        readFileSync(remoteRegistryPath(storeRoot), 'utf8')
      ) as SharedAssetRegistry
      assert.deepEqual(Object.keys(registry.assets), [`reference_genome/${fp2}`])

      assert.equal(
        await deleteRemoteSharedAsset(session, storeRoot, 'reference_genome', fp1),
        false
      )
    })
  })

  it('refuses remote deletion when the remote lock is held and validates inputs', async () => {
    await withTempDir(async (dir) => {
      const storeRoot = join(dir, 'remote-store')
      const src = join(dir, 'r1.fa')
      writeFileSync(src, '>chr1\nTTTT\n', 'utf8')
      const session = createPosixShellSession()
      const fp = '333333333333333333333333'

      await commitRemoteSharedAsset(session, {
        writableRoot: storeRoot,
        sharingMode: 'user',
        record: makeRecord({ kind: 'reference_genome', fingerprint: fp }),
        sourceRemotePath: src,
        linkSourceToAsset: false
      })

      const lockDir = join(storeRoot, '.locks', `${fp}.lock`)
      mkdirSync(lockDir, { recursive: true })
      await assert.rejects(
        () => deleteRemoteSharedAsset(session, storeRoot, 'reference_genome', fp),
        /currently being built/i
      )
      assert.equal(existsSync(remoteAssetDir(storeRoot, 'reference_genome', fp)), true)

      assert.throws(() =>
        buildDeleteRemoteSharedAssetCommand('relative/root', 'reference_genome', fp)
      )
      assert.throws(() =>
        buildDeleteRemoteSharedAssetCommand('/tmp/../escape', 'reference_genome', fp)
      )
      assert.throws(() => buildDeleteRemoteSharedAssetCommand(storeRoot, '../bad', fp))
      assert.throws(() =>
        buildDeleteRemoteSharedAssetCommand(storeRoot, 'reference_genome', '../bad')
      )
    })
  })
})

describe('resource-governance service', () => {
  it('lists local and remote hosts with configuration state', async () => {
    await withTempDir((dir) => {
      const agentDir = join(dir, 'agent')
      const hpc = saveRemoteHostProfile(
        { label: 'HPC Cluster', hostAlias: 'hpc-gov-test' },
        agentDir,
        join(dir, 'empty-ssh-config')
      )

      const before = listManagedResourceHosts(agentDir)
      assert.equal(before[0].hostProfileId, LOCAL_RESOURCE_HOST_ID)
      assert.equal(before[0].remote, false)
      assert.equal(before[0].configured, true)
      const hpcBefore = before.find((h) => h.hostProfileId === hpc.id)
      assert.ok(hpcBefore)
      assert.equal(hpcBefore.label, 'HPC Cluster')
      assert.equal(hpcBefore.remote, true)
      assert.equal(hpcBefore.configured, false)
      assert.equal(hpcBefore.config, undefined)

      saveHostSharedResourceConfig({
        hostProfileId: hpc.id,
        config: {
          writableRoot: '/work/lab/phi-ref',
          sharingMode: 'group',
          readOnlyRoots: ['/shared/igenomes']
        },
        agentDir
      })

      const after = listManagedResourceHosts(agentDir)
      const hpcAfter = after.find((h) => h.hostProfileId === hpc.id)
      assert.ok(hpcAfter)
      assert.equal(hpcAfter.configured, true)
      assert.equal(hpcAfter.config?.writableRoot, '/work/lab/phi-ref')
      assert.equal(hpcAfter.config?.sharingMode, 'group')
      assert.ok(hpcAfter.config?.confirmedAt)
    })
  })

  it('inspects local, unconfigured remote (without SSH), and configured remote hosts with cache + refresh', async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, 'agent')
      const localStore = join(agentDir, 'resources')
      const roRoot = join(dir, 'local-ro')
      mkdirSync(roRoot, { recursive: true })
      writeFileSync(join(roRoot, 'GRCh38.fa'), 'fasta', 'utf8')

      saveHostResourceStoreConfig(
        LOCAL_RESOURCE_HOST_ID,
        { writableRoot: localStore, sharingMode: 'user', readOnlyRoots: [roRoot] },
        agentDir
      )
      const localSrc = join(dir, 'local.fa')
      writeFileSync(localSrc, '>chr1\nACGTACGT\n', 'utf8')
      const localCommit = commitLocalSharedAsset({
        writableRoot: localStore,
        sharingMode: 'user',
        record: makeRecord({ fingerprint: '444444444444444444444444' }),
        sourcePath: localSrc
      })

      const localSnap = await inspectHostSharedResources({
        hostProfileId: LOCAL_RESOURCE_HOST_ID,
        agentDir
      })
      assert.equal(localSnap.remote, false)
      assert.equal(localSnap.configured, true)
      assert.equal(localSnap.assets.length, 1)
      assert.equal(localSnap.totalSizeBytes, localCommit.record.sizeBytes)
      assert.deepEqual(localSnap.readOnlyRoots, [{ root: roRoot, entries: ['GRCh38.fa'] }])

      // Unconfigured remote must return immediately without touching SSH
      const hpc = saveRemoteHostProfile(
        { label: 'Offline HPC', hostAlias: 'offline-hpc-test' },
        agentDir,
        join(dir, 'empty-ssh-config')
      )
      let connectCalls = 0
      const connectImpl = async (): Promise<RemoteSshSession> => {
        connectCalls += 1
        return createPosixShellSession()
      }

      const unconfigured = await inspectHostSharedResources({
        hostProfileId: hpc.id,
        agentDir,
        connectImpl
      })
      assert.equal(connectCalls, 0)
      assert.deepEqual(unconfigured, {
        hostProfileId: hpc.id,
        remote: true,
        configured: false,
        assets: [],
        totalSizeBytes: 0,
        readOnlyRoots: []
      })

      // Configure remote and commit an asset into remoteStore
      const remoteStore = join(dir, 'remote-store')
      const remoteSrc = join(dir, 'remote.fa')
      writeFileSync(remoteSrc, '>chr1\nACGTACGTACGT\n', 'utf8')
      const seedSession = createPosixShellSession()
      await commitRemoteSharedAsset(seedSession, {
        writableRoot: remoteStore,
        sharingMode: 'user',
        record: makeRecord({
          fingerprint: '555555555555555555555555',
          sizeBytes: 512
        }),
        sourceRemotePath: remoteSrc,
        linkSourceToAsset: false
      })

      saveHostResourceStoreConfig(
        hpc.id,
        { writableRoot: remoteStore, sharingMode: 'user', readOnlyRoots: [roRoot] },
        agentDir
      )

      const first = await inspectHostSharedResources({
        hostProfileId: hpc.id,
        agentDir,
        connectImpl
      })
      assert.equal(connectCalls, 1)
      assert.equal(first.configured, true)
      assert.equal(first.fromCache, false)
      assert.equal(first.assets.length, 1)
      assert.equal(first.totalSizeBytes, 512)
      assert.deepEqual(first.readOnlyRoots, [{ root: roRoot, entries: ['GRCh38.fa'] }])

      const second = await inspectHostSharedResources({
        hostProfileId: hpc.id,
        agentDir,
        connectImpl
      })
      assert.equal(connectCalls, 1)
      assert.equal(second.fromCache, true)
      assert.equal(second.totalSizeBytes, 512)

      const refreshed = await inspectHostSharedResources({
        hostProfileId: hpc.id,
        refresh: true,
        agentDir,
        connectImpl
      })
      assert.equal(connectCalls, 2)
      assert.equal(refreshed.fromCache, false)
    })
  })

  it('probes local and remote storage (with runtimeRoot anchor) and closes SSH session', async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, 'agent')
      mkdirSync(agentDir, { recursive: true })

      const localProbe = await probeHostSharedStorage({
        hostProfileId: LOCAL_RESOURCE_HOST_ID,
        agentDir
      })
      assert.equal(localProbe.hostProfileId, LOCAL_RESOURCE_HOST_ID)
      assert.ok(localProbe.candidates.length >= 1)
      assert.equal(localProbe.candidates[0].writable, true)

      const runtimeRoot = join(dir, 'phi-runtime')
      mkdirSync(runtimeRoot, { recursive: true })
      const hpc = saveRemoteHostProfile(
        { label: 'Probe HPC', hostAlias: 'probe-hpc-test' },
        agentDir,
        join(dir, 'empty-ssh-config')
      )
      saveCapabilityProfile(
        { hostAlias: hpc.hostAlias, projectRoot: '/work/project' },
        makeSampleCapabilityProfile(runtimeRoot),
        agentDir
      )

      let closed = false
      const executed: string[] = []
      const remoteProbe = await probeHostSharedStorage({
        hostProfileId: hpc.id,
        agentDir,
        connectImpl: async () =>
          createPosixShellSession({
            onClose: () => {
              closed = true
            },
            onExec: (cmd) => executed.push(cmd),
            env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir }
          })
      })

      assert.equal(closed, true)
      assert.equal(remoteProbe.hostProfileId, hpc.id)
      assert.ok(executed.some((cmd) => cmd.includes('runtimeRoot')))
      assert.ok(remoteProbe.candidates.some((c) => c.source === 'runtimeRoot' && c.writable))
    })
  })

  it('invalidates cache on config save and supports local/remote removeHostSharedAsset', async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, 'agent')
      const localStore = join(agentDir, 'resources')
      const remoteStore = join(dir, 'remote-store')
      const src = join(dir, 'g.fa')
      writeFileSync(src, '>chr1\nCCCC\n', 'utf8')

      const fp = '666666666666666666666666'
      saveHostSharedResourceConfig({
        hostProfileId: LOCAL_RESOURCE_HOST_ID,
        config: { writableRoot: localStore, sharingMode: 'user', readOnlyRoots: [] },
        agentDir
      })
      commitLocalSharedAsset({
        writableRoot: localStore,
        sharingMode: 'user',
        record: makeRecord({ fingerprint: fp }),
        sourcePath: src
      })

      assert.deepEqual(
        await removeHostSharedAsset({
          hostProfileId: LOCAL_RESOURCE_HOST_ID,
          kind: 'reference_genome',
          fingerprint: fp,
          agentDir
        }),
        { deleted: true }
      )
      assert.deepEqual(
        await removeHostSharedAsset({
          hostProfileId: LOCAL_RESOURCE_HOST_ID,
          kind: 'reference_genome',
          fingerprint: fp,
          agentDir
        }),
        { deleted: false }
      )

      // Disabled local store refuses deletion
      saveHostSharedResourceConfig({
        hostProfileId: LOCAL_RESOURCE_HOST_ID,
        config: { sharingMode: 'disabled', readOnlyRoots: [] },
        agentDir
      })
      await assert.rejects(
        () =>
          removeHostSharedAsset({
            hostProfileId: LOCAL_RESOURCE_HOST_ID,
            kind: 'reference_genome',
            fingerprint: fp,
            agentDir
          }),
        /disabled/i
      )

      // Remote save invalidates cache & remote deletion removes asset and invalidates cache
      const hpc = saveRemoteHostProfile(
        { label: 'Delete HPC', hostAlias: 'delete-hpc-test' },
        agentDir,
        join(dir, 'empty-ssh-config')
      )
      const record = makeRecord({ fingerprint: fp })
      writeRemoteRegistryCache(hpc.id, remoteStore, [record], agentDir)
      assert.ok(readRemoteRegistryCache(hpc.id, remoteStore, agentDir))

      const saved = saveHostSharedResourceConfig({
        hostProfileId: hpc.id,
        config: { writableRoot: `${remoteStore}/`, sharingMode: 'user', readOnlyRoots: [] },
        agentDir
      })
      assert.equal(saved.writableRoot, remoteStore)
      assert.ok(saved.confirmedAt)
      assert.equal(readRemoteRegistryCache(hpc.id, remoteStore, agentDir), undefined)

      const seedSession = createPosixShellSession()
      await commitRemoteSharedAsset(seedSession, {
        writableRoot: remoteStore,
        sharingMode: 'user',
        record,
        sourceRemotePath: src,
        linkSourceToAsset: false
      })
      writeRemoteRegistryCache(hpc.id, remoteStore, [record], agentDir)

      let closed = false
      const res = await removeHostSharedAsset({
        hostProfileId: hpc.id,
        kind: 'reference_genome',
        fingerprint: fp,
        agentDir,
        connectImpl: async () =>
          createPosixShellSession({
            onClose: () => {
              closed = true
            }
          })
      })
      assert.deepEqual(res, { deleted: true })
      assert.equal(closed, true)
      assert.equal(existsSync(remoteAssetDir(remoteStore, 'reference_genome', fp)), false)
      assert.equal(readRemoteRegistryCache(hpc.id, remoteStore, agentDir), undefined)
    })
  })
})

describe('registerSharedReferencesIpc', () => {
  it('wires all 5 IPC handlers and rejects malformed inputs', async () => {
    await withTempDir(async (dir) => {
      const agentDir = join(dir, 'agent')
      const localStore = join(agentDir, 'resources')
      const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
      const fakeIpcMain = {
        handle(
          channel: string,
          listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
        ) {
          handlers.set(channel, listener)
        }
      }
      registerSharedReferencesIpc(fakeIpcMain, agentDir)

      const invoke = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
        const handler = handlers.get(channel)
        assert.ok(handler, `Missing handler for ${channel}`)
        return (await handler({} as IpcMainInvokeEvent, ...args)) as T
      }

      // 1. listHosts
      const hosts = await invoke<ManagedResourceHostSummary[]>(IPC.resources.listHosts)
      assert.equal(hosts[0].hostProfileId, LOCAL_RESOURCE_HOST_ID)

      // 2. saveHostConfig
      const saved = await invoke<HostResourceStoreConfig>(
        IPC.resources.saveHostConfig,
        LOCAL_RESOURCE_HOST_ID,
        { writableRoot: localStore, sharingMode: 'user', readOnlyRoots: [] }
      )
      assert.equal(saved.writableRoot, localStore)
      assert.ok(saved.confirmedAt)

      // 3. probeHostStorage
      const probe = await invoke<HostStorageProbeResult>(
        IPC.resources.probeHostStorage,
        LOCAL_RESOURCE_HOST_ID
      )
      assert.equal(probe.hostProfileId, LOCAL_RESOURCE_HOST_ID)
      assert.ok(probe.candidates.length >= 1)

      // 4. inspectHost & 5. deleteAsset
      const src = join(dir, 'ipc.fa')
      writeFileSync(src, '>chr1\nATCG\n', 'utf8')
      const fp = '777777777777777777777777'
      commitLocalSharedAsset({
        writableRoot: localStore,
        sharingMode: 'user',
        record: makeRecord({ fingerprint: fp }),
        sourcePath: src
      })

      const snap = await invoke<HostSharedResourceSnapshot>(
        IPC.resources.inspectHost,
        LOCAL_RESOURCE_HOST_ID,
        { refresh: true }
      )
      assert.equal(snap.assets.length, 1)
      assert.equal(snap.assets[0].fingerprint, fp)

      const del1 = await invoke<{ deleted: boolean }>(
        IPC.resources.deleteAsset,
        LOCAL_RESOURCE_HOST_ID,
        'reference_genome',
        fp
      )
      assert.deepEqual(del1, { deleted: true })

      const del2 = await invoke<{ deleted: boolean }>(
        IPC.resources.deleteAsset,
        LOCAL_RESOURCE_HOST_ID,
        'reference_genome',
        fp
      )
      assert.deepEqual(del2, { deleted: false })

      // Malformed input rejections
      await assert.rejects(() => invoke(IPC.resources.inspectHost, ''))
      await assert.rejects(() => invoke(IPC.resources.inspectHost, 123))
      await assert.rejects(() => invoke(IPC.resources.inspectHost, 'local\n', {}))
      await assert.rejects(() => invoke(IPC.resources.inspectHost, 'local', 'bad-options'))
      await assert.rejects(() => invoke(IPC.resources.inspectHost, 'local', { refresh: 'yes' }))
      await assert.rejects(() => invoke(IPC.resources.probeHostStorage, ''))
      await assert.rejects(() => invoke(IPC.resources.saveHostConfig, 'local', null))
      await assert.rejects(() =>
        invoke(IPC.resources.saveHostConfig, 'local', {
          sharingMode: 'invalid',
          readOnlyRoots: []
        })
      )
      await assert.rejects(() =>
        invoke(IPC.resources.saveHostConfig, 'local', {
          sharingMode: 'user',
          writableRoot: 'relative/path',
          readOnlyRoots: []
        })
      )
      await assert.rejects(() =>
        invoke(IPC.resources.saveHostConfig, 'local', {
          sharingMode: 'user',
          writableRoot: localStore,
          readOnlyRoots: 'not-array'
        })
      )
      await assert.rejects(() => invoke(IPC.resources.deleteAsset, 'local', '../escape', fp))
      await assert.rejects(() =>
        invoke(IPC.resources.deleteAsset, 'local', 'reference_genome', '../escape')
      )
    })
  })
})
