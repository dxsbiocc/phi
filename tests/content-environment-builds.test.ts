import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createEnvironmentBuilds } from '../src/main/agent/content/environment-builds'
import type { EnvironmentDescriptor } from '../src/main/agent/content/environment-refs'
import { computeEnvId, type EnvHandle, type EnvMetadata } from '../src/main/agent/envs'
import { packageArchiveName } from '../src/main/agent/envs/estimate'
import type { EnvironmentBuild } from '../src/shared/environmentBuildTypes'

const MD5 = '0123456789abcdef0123456789abcdef'
const PACKAGE_URL = `https://conda.anaconda.org/conda-forge/osx-arm64/zlib-1.3-h0.conda#${MD5}`
const LOCK = ['# baseline: osx 11.0', '# download-bytes: 100', '@EXPLICIT', PACKAGE_URL, ''].join(
  '\n'
)

function descriptor(name = 'minimal'): EnvironmentDescriptor {
  return {
    ref: 'phi:python@1',
    scope: 'phi',
    kind: 'base',
    spec: { name, channels: ['conda-forge'], dependencies: ['python=3.12'] },
    lockText: LOCK,
    platform: 'darwin-arm64'
  }
}

function envIdFor(name = 'minimal'): string {
  const spec = descriptor(name)
  return computeEnvId({
    scope: spec.scope,
    name: spec.spec.name,
    platform: spec.platform,
    lockText: spec.lockText
  })
}

function fakeHandle(envId: string): EnvHandle {
  const metadata: EnvMetadata = {
    envId,
    name: 'minimal',
    kind: 'base',
    platform: 'darwin-arm64',
    lockSha256: 'a'.repeat(64),
    createdAt: '2026-09-30T00:00:00.000Z',
    micromambaVersion: '2.9.0',
    activation: { set: {}, pathPrepend: [] },
    host: {},
    sourcePackages: [],
    status: 'ready',
    contractVersion: '1.1.0'
  }
  return { envId, prefix: `/tmp/${envId}`, metadata }
}

test('progress events update phase and a second start joins the running build', async () => {
  const events: EnvironmentBuild[] = []
  let calls = 0
  let release: (handle: EnvHandle) => void = () => undefined
  const builds = createEnvironmentBuilds({
    root: '/tmp/phi-builds',
    onChange: (build) => events.push(build),
    build: async (_root, _descriptor, options) => {
      calls += 1
      options?.onProgress?.({ phase: 'check', message: 'checking the lock' })
      options?.onProgress?.({ phase: 'create', message: 'downloading packages' })
      return new Promise<EnvHandle>((resolve) => {
        release = resolve
      })
    }
  })
  const spec = descriptor()
  const envId = envIdFor()
  const first = builds.start(spec, { ref: spec.ref, requestedBy: { skill: 'echo' } })
  const second = builds.start(spec, { ref: spec.ref })
  await Promise.resolve()
  assert.equal(calls, 1)
  assert.equal(builds.list()[0]?.state, 'building')
  assert.equal(builds.list()[0]?.phase, 'create')
  assert.equal(builds.list()[0]?.message, 'downloading packages')
  assert.deepEqual(
    events.map((event) => event.phase),
    ['check', 'check', 'create']
  )

  const handle = fakeHandle(envId)
  release(handle)
  assert.equal(await first, handle)
  assert.equal(await second, handle)
  assert.equal(builds.list()[0]?.state, 'ready')
  assert.equal(builds.list()[0]?.envId, envId)
  assert.equal(events.at(-1)?.state, 'ready')
})

test('cancel aborts the build and failure is recorded', async () => {
  let signal: AbortSignal | undefined
  const builds = createEnvironmentBuilds({
    root: '/tmp/phi-builds',
    build: (_root, _descriptor, options) => {
      signal = options?.signal
      options?.onProgress?.({ phase: 'create', message: 'downloading packages' })
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new Error('environment build aborted'))
        })
      })
    }
  })
  const envId = envIdFor()
  const pending = builds.start(descriptor(), { ref: 'phi:python@1' })
  await Promise.resolve()
  builds.cancel(envId)
  await assert.rejects(pending, /environment build aborted/)
  assert.equal(signal?.aborted, true)
  assert.equal(builds.list()[0]?.state, 'cancelled')
  assert.equal(builds.list()[0]?.error, 'environment build cancelled')
  builds.cancel(envId)
  assert.equal(builds.list()[0]?.state, 'cancelled')

  const failed = createEnvironmentBuilds({
    root: '/tmp/phi-builds',
    build: async (_root, _descriptor, options) => {
      options?.onProgress?.({ phase: 'failed', message: 'solver exploded' })
      throw new Error('solver exploded')
    }
  })
  await assert.rejects(failed.start(descriptor(), { ref: 'phi:python@1' }), /solver exploded/)
  assert.equal(failed.list()[0]?.state, 'failed')
  assert.equal(failed.list()[0]?.error, 'solver exploded')
  assert.equal(failed.list()[0]?.phase, 'failed')
})

test('create progress is sampled from the package cache at most once a second', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const root = mkdtempSync(join(tmpdir(), 'phi-build-progress-'))
  try {
    const events: EnvironmentBuild[] = []
    let rejectBuild: (error: Error) => void = () => undefined
    const builds = createEnvironmentBuilds({
      root,
      onChange: (build) => events.push(build),
      build: (_root, _descriptor, options) => {
        options?.onProgress?.({ phase: 'create', message: 'downloading packages' })
        return new Promise((_resolve, reject) => {
          rejectBuild = reject
          options?.signal?.addEventListener('abort', () => {
            reject(new Error('environment build aborted'))
          })
        })
      }
    })
    const pending = builds.start(descriptor(), { ref: 'phi:python@1' })
    await Promise.resolve()
    const before = events.filter((event) => event.progress.packagesDone === 1)
    assert.equal(before.length, 0)
    t.mock.timers.tick(999)
    assert.equal(events.filter((event) => event.progress.packagesDone === 1).length, 0)

    mkdirSync(join(root, 'pkgs'), { recursive: true })
    writeFileSync(join(root, 'pkgs', packageArchiveName(PACKAGE_URL)), Buffer.alloc(40))
    t.mock.timers.tick(1)
    const sampled = events.filter((event) => event.progress.packagesDone === 1)
    assert.equal(sampled.length, 1)
    assert.equal(sampled[0]?.progress.bytesDone, 40)
    assert.equal(sampled[0]?.progress.bytesTotal, 100)
    assert.equal(sampled[0]?.state, 'building')

    t.mock.timers.tick(1000)
    assert.equal(events.filter((event) => event.progress.packagesDone === 1).length, 1)

    builds.cancel(envIdFor())
    await assert.rejects(pending, /aborted/)
    void rejectBuild
  } finally {
    t.mock.timers.reset()
    rmSync(root, { recursive: true, force: true })
  }
})

test('finished builds are kept newest first, at most 20', async () => {
  const builds = createEnvironmentBuilds({
    root: '/tmp/phi-builds',
    build: async (_root, spec) => fakeHandle(`done-${spec.spec.name}`)
  })
  const ids: string[] = []
  for (let index = 0; index < 21; index += 1) {
    const name = `pkg${String(index)}`
    ids.push(envIdFor(name))
    await builds.start(descriptor(name), { ref: 'phi:python@1' })
  }
  const listed = builds.list()
  assert.equal(listed.length, 20)
  assert.equal(listed[0]?.envId, ids[20])
  assert.equal(
    listed.some((entry) => entry.envId === ids[0]),
    false
  )
  assert.equal(
    listed.every((entry) => entry.state === 'ready'),
    true
  )
})

test('create progress tracks linked packages from conda-meta when pkgs/ is empty', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const root = mkdtempSync(join(tmpdir(), 'phi-build-conda-meta-'))
  try {
    const secondUrl = PACKAGE_URL.replace('zlib-1.3-h0', 'bzip2-1.0.8-h0')
    const twoPkgLock = [
      '# baseline: osx 11.0',
      '# download-bytes: 200',
      '@EXPLICIT',
      PACKAGE_URL,
      secondUrl,
      ''
    ].join('\n')
    const spec: EnvironmentDescriptor = { ...descriptor('two-pkg'), lockText: twoPkgLock }
    const envId = computeEnvId({
      scope: spec.scope,
      name: spec.spec.name,
      platform: spec.platform,
      lockText: spec.lockText
    })
    const events: EnvironmentBuild[] = []
    const builds = createEnvironmentBuilds({
      root,
      onChange: (build) => events.push(build),
      build: (_root, _descriptor, options) => {
        options?.onProgress?.({ phase: 'create', message: 'downloading packages' })
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(new Error('environment build aborted'))
          })
        })
      }
    })

    const pending = builds.start(spec, { ref: spec.ref })
    await Promise.resolve()

    const condaMeta = join(root, 'envs', envId, 'conda-meta')
    mkdirSync(condaMeta, { recursive: true })
    writeFileSync(join(condaMeta, 'history'), 'entry\n')
    writeFileSync(join(condaMeta, 'zlib-1.3-h0.json'), '{}')
    t.mock.timers.tick(1000)

    const afterOne = events.at(-1)
    assert.equal(afterOne?.progress.packagesDone, 1)
    assert.equal(afterOne?.progress.packages, 2)
    assert.equal(afterOne?.progress.bytesDone, 100)
    assert.equal(afterOne?.progress.bytesTotal, 200)

    writeFileSync(join(condaMeta, 'bzip2-1.0.8-h0.json'), '{}')
    t.mock.timers.tick(1000)

    const afterTwo = events.at(-1)
    assert.equal(afterTwo?.progress.packagesDone, 2)
    assert.equal(afterTwo?.progress.packages, 2)
    assert.equal(afterTwo?.progress.bytesDone, 200)
    assert.equal(afterTwo?.progress.bytesTotal, 200)

    builds.cancel(envId)
    await assert.rejects(pending, /aborted/)
  } finally {
    t.mock.timers.reset()
    rmSync(root, { recursive: true, force: true })
  }
})

test('leaving create for source-packages and finishing ready converge progress to 100%', async () => {
  const events: EnvironmentBuild[] = []
  let release: (handle: EnvHandle) => void = () => undefined
  const builds = createEnvironmentBuilds({
    root: join(tmpdir(), 'phi-builds-converge'),
    onChange: (build) => events.push(build),
    build: (_root, _descriptor, options) => {
      options?.onProgress?.({ phase: 'create', message: 'creating environment' })
      options?.onProgress?.({ phase: 'source-packages', message: 'fetching pkg' })
      return new Promise<EnvHandle>((resolve) => {
        release = resolve
      })
    }
  })

  const spec = descriptor('converge')
  const envId = envIdFor('converge')
  const pending = builds.start(spec, { ref: spec.ref })
  await Promise.resolve()

  const sourceEvent = events.find((event) => event.phase === 'source-packages')
  assert.ok(sourceEvent)
  assert.equal(sourceEvent.progress.packagesDone, 1)
  assert.equal(sourceEvent.progress.packages, 1)
  assert.equal(sourceEvent.progress.bytesDone, 100)
  assert.equal(sourceEvent.progress.bytesTotal, 100)

  release(fakeHandle(envId))
  await pending

  const finalRecord = builds.list()[0]
  assert.equal(finalRecord?.state, 'ready')
  assert.equal(finalRecord?.phase, 'done')
  assert.equal(finalRecord?.progress.packagesDone, 1)
  assert.equal(finalRecord?.progress.packages, 1)
  assert.equal(finalRecord?.progress.bytesDone, 100)
  assert.equal(finalRecord?.progress.bytesTotal, 100)
})

test('ready converges progress even on fast-path builds; failed does not', async () => {
  const fastBuilds = createEnvironmentBuilds({
    root: join(tmpdir(), 'phi-builds-fast'),
    build: async () => fakeHandle(envIdFor('fast'))
  })
  await fastBuilds.start(descriptor('fast'), { ref: 'phi:python@1' })
  const ready = fastBuilds.list()[0]
  assert.equal(ready?.state, 'ready')
  assert.equal(ready?.phase, 'done')
  assert.equal(ready?.progress.packagesDone, 1)
  assert.equal(ready?.progress.bytesDone, 100)

  const failedBuilds = createEnvironmentBuilds({
    root: join(tmpdir(), 'phi-builds-fail'),
    build: async () => {
      throw new Error('network failed')
    }
  })
  await assert.rejects(
    failedBuilds.start(descriptor('fail'), { ref: 'phi:python@1' }),
    /network failed/
  )
  const failed = failedBuilds.list()[0]
  assert.equal(failed?.state, 'failed')
  assert.equal(failed?.progress.packagesDone, 0)
  assert.equal(failed?.progress.bytesDone, 0)
})

test('environment builds record bounded cloned entries across start, progress, and finish', async () => {
  const builds = createEnvironmentBuilds({
    root: join(tmpdir(), 'phi-builds-entries'),
    build: async (_root, _desc, options) => {
      options?.onProgress?.({ phase: 'check', message: 'checking lockfile' })
      options?.onProgress?.({ phase: 'check', message: 'checking lockfile' }) // duplicate consecutive
      options?.onProgress?.({ phase: 'create', message: 'installing packages' })
      options?.onProgress?.({ phase: 'finalize', message: 'writing manifest' })
      return fakeHandle(envIdFor('entries'))
    }
  })
  await builds.start(descriptor('entries'), { ref: 'phi:viz@1' })
  const listed = builds.list()[0]
  assert.ok(listed?.entries && listed.entries.length >= 4)
  assert.deepEqual(
    listed.entries.map((entry) => entry.phase),
    ['check', 'check', 'create', 'finalize', 'done']
  )
  // All entries settled on completion; none left running.
  assert.ok(listed.entries.every((entry) => entry.status === 'completed'))
  // Returned entries are deep-cloned and cannot mutate internal store.
  listed.entries[0]!.message = 'mutated'
  assert.notEqual(builds.list()[0]?.entries?.[0]?.message, 'mutated')
})

test('cancelling an active environment build settles running entries and terminal entry as cancelled', async () => {
  const builds = createEnvironmentBuilds({
    root: join(tmpdir(), 'phi-builds-cancel-entries'),
    build: (_root, _desc, options) => {
      options?.onProgress?.({ phase: 'create', message: 'downloading packages' })
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new Error('environment build aborted'))
        })
      })
    }
  })
  const envId = envIdFor('cancel-entries')
  const pending = builds.start(descriptor('cancel-entries'), { ref: 'phi:viz@1' })
  await Promise.resolve()
  builds.cancel(envId)
  await assert.rejects(pending, /aborted/)

  const listed = builds.list()[0]
  assert.equal(listed?.state, 'cancelled')
  assert.ok(listed?.entries && listed.entries.length === 3)
  assert.deepEqual(
    listed.entries.map((entry) => [entry.phase, entry.status]),
    [
      ['check', 'completed'],
      ['create', 'cancelled'],
      ['cancelled', 'cancelled']
    ]
  )
})
