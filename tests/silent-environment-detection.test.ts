import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { RemoteDoctorReport } from '../src/shared/remoteDoctorTypes'
import type { SshHostAvailabilityRecord } from '../src/shared/sshHostAvailability'
import { createBackgroundEnvironment } from '../src/main/agent/environment/background'
import { remoteDoctor, waitForPendingRemoteDoctor } from '../src/main/agent/remote-doctor'
import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import { createCheckedRemoteProject } from '../src/main/agent/remote-project-create'
import { getSshHostAvailability } from '../src/main/agent/ssh-host-availability'
import {
  remoteDoctorTargetKey,
  remoteHostCheckPresentation,
  remoteHostDoctorTarget
} from '../src/renderer/src/features/wrapper/lib/remoteDoctorUi'
import { remoteHostProbeTargets } from '../src/renderer/src/features/wrapper/lib/remoteHostRows'
import {
  createRemoteHostProbeStore,
  type RemoteHostProbeApi
} from '../src/renderer/src/features/wrapper/lib/remoteHostProbeStore'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const okReport = (hostProfileId: string): RemoteDoctorReport => ({
  hostProfileId,
  checkedAt: '2026-12-17T00:00:00.000Z',
  ok: true,
  readiness: 'verified',
  checks: [{ id: 'ssh', status: 'ok', message: 'Non-interactive SSH connection succeeded' }]
})

test('remoteDoctorTargetKey ignores userInitiated so silent probes match UI lookups', () => {
  const manual = remoteHostDoctorTarget('ssh-config:gpu', 'gpu')
  const [silent] = remoteHostProbeTargets([], [{ alias: 'gpu', identityFiles: [] }])
  assert.equal(silent.options?.userInitiated, false)
  assert.equal(remoteDoctorTargetKey(silent), remoteDoctorTargetKey(manual))

  const key = remoteDoctorTargetKey(manual)
  const presentation = remoteHostCheckPresentation(
    { phase: 'done', key: remoteDoctorTargetKey(silent), report: okReport('ssh-config:gpu') },
    key
  )
  assert.equal(presentation.tone, 'success')
})

test('remoteHostProbeStore silently probes only uncached SSH hosts on startup and shares live state with Settings', async () => {
  const pendingGpu = deferred<RemoteDoctorReport>()
  const doctorCalls: Array<{ hostProfileId: string; userInitiated?: boolean }> = []
  const savedRecords: SshHostAvailabilityRecord[] = []

  const api: RemoteHostProbeApi = {
    listRemoteHosts: async () => [{ id: 'host-cached', label: 'Cached', hostAlias: 'cached-hpc' }],
    listOpenSshHosts: async () => [{ alias: 'gpu', identityFiles: [] }],
    listSshHostAvailability: async () => [
      {
        hostId: 'host-cached',
        status: 'available',
        checkedAt: '2026-12-16T00:00:00.000Z'
      }
    ],
    saveSshHostAvailability: async (input) => {
      savedRecords.push(input)
      return savedRecords
    },
    remoteDoctor: async (hostProfileId, _remotePath, options) => {
      doctorCalls.push({ hostProfileId, userInitiated: options?.userInitiated })
      return pendingGpu.promise
    }
  }

  const store = createRemoteHostProbeStore(() => api)
  try {
    await store.startSilentBackgroundProbe()
    await Promise.resolve()

    // Cached host is hydrated immediately and NOT re-probed; uncached host probes silently.
    assert.deepEqual(doctorCalls, [{ hostProfileId: 'ssh-config:gpu', userInitiated: false }])
    assert.equal(store.getSnapshot().savedAvailability['host-cached'], 'available')
    assert.equal(store.getSnapshot().hostDoctorStates['ssh-config:gpu']?.phase, 'running')

    // Opening Settings → Remote mid-probe sees the live running state and does not trigger duplicates.
    store.ensureSilentProbe(
      [{ id: 'host-cached', label: 'Cached', hostAlias: 'cached-hpc' }],
      [{ alias: 'gpu', identityFiles: [] }]
    )
    assert.equal(doctorCalls.length, 1)

    pendingGpu.resolve(okReport('ssh-config:gpu'))
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.equal(store.getSnapshot().hostDoctorStates['ssh-config:gpu']?.phase, 'done')
    assert.equal(store.getSnapshot().savedAvailability['ssh-config:gpu'], 'available')
    assert.equal(savedRecords.length, 1)
    assert.equal(savedRecords[0]?.hostId, 'ssh-config:gpu')
    assert.equal(savedRecords[0]?.status, 'available')

    // Explicit Refresh in Settings re-probes all hosts.
    store.probeAllHosts(
      [{ id: 'host-cached', label: 'Cached', hostAlias: 'cached-hpc' }],
      [{ alias: 'gpu', identityFiles: [] }]
    )
    await Promise.resolve()
    assert.equal(doctorCalls.length, 3)
  } finally {
    store.dispose()
  }
})

test('remoteHostProbeStore startup probe swallows API errors silently without throwing', async () => {
  const api: RemoteHostProbeApi = {
    listRemoteHosts: async () => {
      throw new Error('ssh config unreadable')
    },
    listOpenSshHosts: async () => {
      throw new Error('ssh config unreadable')
    },
    listSshHostAvailability: async () => {
      throw new Error('availability unreadable')
    },
    saveSshHostAvailability: async () => [],
    remoteDoctor: async (hostId) => okReport(hostId)
  }
  const store = createRemoteHostProbeStore(() => api)
  try {
    await assert.doesNotReject(() => store.startSilentBackgroundProbe())
    assert.deepEqual(store.getSnapshot().hostDoctorStates, {})
  } finally {
    store.dispose()
  }
})

test('createCheckedRemoteProject records host availability after verified workspace check', async () => {
  const saved: SshHostAvailabilityRecord[] = []
  const project = await createCheckedRemoteProject(
    {
      name: 'remote-proj',
      hostProfileId: 'ssh-config:gpu',
      remoteRoot: '/work/proj',
      permissionMode: 'ask'
    },
    {
      doctorImpl: async () => ({
        hostProfileId: 'ssh-config:gpu',
        checkedAt: '2026-12-17T01:00:00.000Z',
        ok: true,
        checks: [
          { id: 'ssh', status: 'ok', message: 'ok' },
          { id: 'sftp', status: 'ok', message: 'ok' },
          { id: 'path', status: 'ok', message: 'ok' },
          { id: 'path_read', status: 'ok', message: 'ok' },
          { id: 'path_write', status: 'ok', message: 'ok' },
          { id: 'shell', status: 'ok', message: 'ok' }
        ]
      }),
      saveAvailabilityImpl: (record) => {
        saved.push(record)
        return saved
      },
      createImpl: (input) =>
        ({
          id: 'proj-1',
          name: input.name,
          workingDirectory: input.remoteRoot,
          permissionMode: input.permissionMode
        }) as ReturnType<typeof createCheckedRemoteProject> extends Promise<infer T> ? T : never
    }
  )

  assert.equal(project.id, 'proj-1')
  assert.deepEqual(saved, [
    {
      hostId: 'ssh-config:gpu',
      status: 'available',
      checkedAt: '2026-12-17T01:00:00.000Z'
    }
  ])
})

test('remoteDoctor deduplicates concurrent probes, joins via waitForPendingRemoteDoctor, and persists availability', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-remote-doctor-dedupe-'))
  try {
    const host = saveRemoteHostProfile({ label: 'GPU', hostAlias: 'gpu-box' }, agentDir)
    const gate = deferred<void>()
    let connectCalls = 0
    const connectImpl = async (): Promise<{
      exec: (cmd: string) => Promise<{ code: number; stdout: string; stderr: string }>
      close: () => Promise<void>
    }> => {
      connectCalls += 1
      await gate.promise
      return {
        exec: async () => ({ code: 0, stdout: '/home/u/.phi/runtime\n', stderr: '' }),
        close: async () => undefined
      }
    }

    const userProbe = remoteDoctor(
      host.id,
      undefined,
      { scope: 'connection' },
      {
        agentDir,
        userInitiated: true,
        connectImpl: connectImpl as never,
        micromambaProfile: async () => undefined,
        now: () => new Date('2026-12-17T02:00:00.000Z')
      }
    )
    const silentProbe = remoteDoctor(
      host.id,
      undefined,
      { scope: 'connection' },
      {
        agentDir,
        userInitiated: false,
        connectImpl: connectImpl as never,
        micromambaProfile: async () => undefined,
        now: () => new Date('2026-12-17T02:00:00.000Z')
      }
    )
    const joined = waitForPendingRemoteDoctor(host.id, agentDir)

    gate.resolve()
    const [first, second, waited] = await Promise.all([userProbe, silentProbe, joined])
    assert.equal(connectCalls, 1)
    assert.deepEqual(second, first)
    assert.deepEqual(waited, first)
    assert.deepEqual(getSshHostAvailability(host.id, agentDir), {
      hostId: host.id,
      status: 'available',
      checkedAt: '2026-12-17T02:00:00.000Z'
    })
    assert.equal(await waitForPendingRemoteDoctor(host.id, agentDir), null)

    const secondGate = deferred<void>()
    let secondConnectCalls = 0
    const gatedConnect = async (): Promise<{
      exec: (cmd: string) => Promise<{ code: number; stdout: string; stderr: string }>
      close: () => Promise<void>
    }> => {
      secondConnectCalls += 1
      await secondGate.promise
      return {
        exec: async () => ({ code: 0, stdout: '/home/u/.phi/runtime\\n', stderr: '' }),
        close: async () => undefined
      }
    }
    const silentFirst = remoteDoctor(
      host.id,
      undefined,
      { scope: 'connection' },
      {
        agentDir,
        userInitiated: false,
        connectImpl: gatedConnect as never,
        micromambaProfile: async () => undefined
      }
    )
    const userOverride = remoteDoctor(
      host.id,
      undefined,
      { scope: 'connection' },
      {
        agentDir,
        userInitiated: true,
        connectImpl: gatedConnect as never,
        micromambaProfile: async () => undefined
      }
    )
    secondGate.resolve()
    await Promise.all([silentFirst, userOverride])
    assert.equal(secondConnectCalls, 2)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('backgroundEnvironment.waitUntilReady joins an in-flight cold-start scan and resolves immediately once cached', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-env-ready-'))
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir)
  const workerUrl = new URL('../src/main/agent/environment/scan-worker.ts', import.meta.url)
  const environment = createBackgroundEnvironment({ agentDir, workerUrl })
  try {
    const initialScan = environment.get()
    await environment.waitUntilReady()
    assert.equal(existsSync(join(agentDir, 'environment.json')), true)
    const result = await initialScan
    assert.equal(result.snapshot.firstScanCompleted, true)
    await environment.waitUntilReady()
  } finally {
    await environment.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('out-of-order background remoteDoctor does not overwrite newer user-initiated availability', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-doctor-order-'))
  const agentDir = join(root, 'agent')
  mkdirSync(agentDir)
  try {
    const host = saveRemoteHostProfile({ label: 'GPU Order', hostAlias: 'gpu-order' }, agentDir)
    let releaseBackground!: () => void
    const bgGate = new Promise<void>((resolve) => {
      releaseBackground = resolve
    })
    const backgroundRun = remoteDoctor(
      host.id,
      undefined,
      { probeHardware: false },
      {
        agentDir,
        userInitiated: false,
        connectImpl: async () => {
          await bgGate
          throw new Error('stale background timeout')
        }
      }
    )
    const userRun = remoteDoctor(
      host.id,
      undefined,
      { probeHardware: false },
      {
        agentDir,
        userInitiated: true,
        connectImpl: async () => ({
          exec: async () => ({ code: 0, stdout: '', stderr: '' }),
          close: async () => undefined
        })
      }
    )
    const userReport = await userRun
    assert.equal(userReport.ok, true)
    assert.equal(getSshHostAvailability(host.id, agentDir)?.status, 'available')

    releaseBackground()
    const bgReport = await backgroundRun
    assert.equal(bgReport.ok, false)
    assert.equal(getSshHostAvailability(host.id, agentDir)?.status, 'available')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remoteHostProbeStore.hydrateAvailability never overwrites fresher live status or invalidated hosts', async () => {
  let resolveSaved!: (
    records: { hostId: string; status: 'available' | 'unavailable'; checkedAt: string }[]
  ) => void
  const savedPromise = new Promise<
    { hostId: string; status: 'available' | 'unavailable'; checkedAt: string }[]
  >((resolve) => {
    resolveSaved = resolve
  })
  const store = createRemoteHostProbeStore(() => ({
    listRemoteHosts: async () => [],
    listOpenSshHosts: async () => [],
    listSshHostAvailability: () => savedPromise,
    saveSshHostAvailability: async () => [],
    remoteDoctor: async () => {
      throw new Error('unexpected doctor call')
    }
  }))
  const bg = store.startSilentBackgroundProbe()
  store.recordAvailability('gpu-1', 'available')
  store.invalidateHost('gpu-2')
  resolveSaved([
    { hostId: 'gpu-1', status: 'unavailable', checkedAt: '2026-01-01T00:00:00.000Z' },
    { hostId: 'gpu-2', status: 'unavailable', checkedAt: '2026-01-01T00:00:00.000Z' },
    { hostId: 'gpu-3', status: 'available', checkedAt: '2026-01-01T00:00:00.000Z' }
  ])
  await bg
  assert.equal(store.getSnapshot().savedAvailability['gpu-1'], 'available')
  assert.equal(store.getSnapshot().savedAvailability['gpu-2'], undefined)
  assert.equal(store.getSnapshot().savedAvailability['gpu-3'], 'available')
  store.dispose()
})
