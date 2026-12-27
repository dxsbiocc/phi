import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ENVIRONMENT_CONTRACT_VERSION,
  getEnvironmentStorageConfig,
  loadEnvironmentFromRoots,
  saveEnvironmentStorageConfig,
  scanSharedEnvRoot,
  type EnvMetadata
} from '../src/main/agent/envs'
import { tryEstimateBuild } from '../src/main/agent/envs/estimate'
import {
  readHostRuntimeRoot,
  readHostSharedEnvRoots,
  saveHostRuntimeRoot,
  saveHostSharedEnvRoots
} from '../src/main/agent/remote-runtime-root-store'

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'phi-env-storage-test-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeReadyEnv(prefix: string, envId: string): void {
  const metaDir = join(prefix, '.phi')
  mkdirSync(metaDir, { recursive: true })
  mkdirSync(join(prefix, 'lib'), { recursive: true })
  mkdirSync(join(prefix, 'bin'), { recursive: true })
  writeFileSync(join(prefix, 'bin', 'Rscript'), '#!/bin/sh\n', 'utf8')
  const metadata: EnvMetadata = {
    envId,
    name: 'bulk-rna-seq',
    kind: 'package',
    platform: 'darwin-arm64',
    lockSha256: 'a'.repeat(64),
    createdAt: '2026-01-01T00:00:00.000Z',
    runtimeEngine: 'phi-r',
    activation: {
      set: { R_LIBS_USER: join(prefix, 'lib') },
      pathPrepend: [join(prefix, 'bin')]
    },
    host: {},
    sourcePackages: [],
    status: 'ready',
    contractVersion: ENVIRONMENT_CONTRACT_VERSION
  }
  writeFileSync(join(metaDir, 'env.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
}

test('saveEnvironmentStorageConfig persists runtimeRoot and sharedEnvRoots and supports reset', () => {
  withTempDir((dir) => {
    const agentDir = join(dir, 'agent')
    const customRoot = join(dir, 'custom-runtime')
    const sharedA = join(dir, 'shared-a')
    const sharedB = join(dir, 'shared-b')
    mkdirSync(sharedA, { recursive: true })
    writeReadyEnv(join(sharedA, 'envs', 'bulk-rna-seq-0123456789ab'), 'bulk-rna-seq-0123456789ab')

    const saved = saveEnvironmentStorageConfig(
      { runtimeRoot: customRoot, sharedEnvRoots: [sharedA, sharedB, customRoot, sharedA] },
      agentDir
    )
    assert.equal(saved.runtimeRoot, customRoot)
    assert.equal(saved.configuredRuntimeRoot, customRoot)
    assert.deepEqual(saved.sharedEnvRoots, [sharedA, sharedB])
    assert.equal(saved.sharedRootSummaries?.[0]?.phiEnvCount, 1)

    const loaded = getEnvironmentStorageConfig(agentDir)
    assert.equal(loaded.runtimeRoot, customRoot)
    assert.deepEqual(loaded.sharedEnvRoots, [sharedA, sharedB])

    const reset = saveEnvironmentStorageConfig({ runtimeRoot: null }, agentDir)
    assert.equal(reset.configuredRuntimeRoot, undefined)
    assert.equal(reset.runtimeRoot, reset.defaultRuntimeRoot)
    assert.deepEqual(reset.sharedEnvRoots, [sharedA, sharedB])
  })
})

test('saveEnvironmentStorageConfig rejects relative and traversal paths', () => {
  withTempDir((dir) => {
    const agentDir = join(dir, 'agent')
    assert.throws(
      () => saveEnvironmentStorageConfig({ runtimeRoot: 'relative/path' }, agentDir),
      /绝对路径/
    )
    assert.throws(
      () => saveEnvironmentStorageConfig({ sharedEnvRoots: ['/tmp/../etc'] }, agentDir),
      /\.\./
    )
  })
})

test('loadEnvironmentFromRoots reuses ready env from shared root without rebuilding', () => {
  withTempDir((dir) => {
    const primary = join(dir, 'primary')
    const shared = join(dir, 'shared')
    const envId = 'bulk-rna-seq-0123456789ab'
    writeReadyEnv(join(shared, 'envs', envId), envId)

    const handle = loadEnvironmentFromRoots(primary, [shared], envId)
    assert.equal(handle.envId, envId)
    assert.equal(handle.shared, true)
    assert.equal(handle.sourceRoot, shared)
    assert.equal(handle.prefix, join(shared, 'envs', envId))

    const summary = scanSharedEnvRoot(shared)
    assert.equal(summary.exists, true)
    assert.equal(summary.readable, true)
    assert.equal(summary.phiEnvCount, 1)
    assert.deepEqual(summary.envIds, [envId])
  })
})

test('tryEstimateBuild handles modern uv.lock and r.yaml without throwing', () => {
  assert.deepEqual(tryEstimateBuild('/tmp', 'version = 1\nrevision = 3\n'), {
    packages: 0,
    cachedPackages: 0
  })
  assert.deepEqual(tryEstimateBuild('/tmp', 'id: bulk-rna-seq\nr: "4.5.3"\n'), {
    packages: 0,
    cachedPackages: 0
  })
})

test('remote host store persists sharedEnvRoots alongside runtimeRoot', () => {
  withTempDir((dir) => {
    const agentDir = join(dir, 'agent')
    saveHostRuntimeRoot('hpc-1', '/home/alice/.phi-remote', agentDir)
    saveHostSharedEnvRoots('hpc-1', ['/shared/lab/phi-envs', '/opt/phi-envs'], agentDir)

    assert.equal(readHostRuntimeRoot('hpc-1', agentDir), '/home/alice/.phi-remote')
    assert.deepEqual(readHostSharedEnvRoots('hpc-1', agentDir), [
      '/shared/lab/phi-envs',
      '/opt/phi-envs'
    ])

    // Updating runtimeRoot must preserve sharedEnvRoots
    saveHostRuntimeRoot('hpc-1', '/work/alice/phi', agentDir)
    assert.equal(readHostRuntimeRoot('hpc-1', agentDir), '/work/alice/phi')
    assert.deepEqual(readHostSharedEnvRoots('hpc-1', agentDir), [
      '/shared/lab/phi-envs',
      '/opt/phi-envs'
    ])
  })
})
