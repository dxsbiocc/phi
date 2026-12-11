import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  detectEnvironmentBackend,
  ensureModernBackendEnvironment
} from '../src/main/agent/envs/backend-dispatch'
import { describeEnvironment } from '../src/main/agent/content/environment-refs'
import { setEnvSetupBroadcaster } from '../src/main/agent/envs/env-setup-events'
import type { EnvSetupState } from '../src/shared/envSetupTypes'
import {
  getEnvSetupState,
  isEnvSetupActive,
  publishEnvSetupState,
  resetEnvSetupState,
  subscribeEnvSetupCompletion,
  type EnvSetupState
} from '../src/renderer/src/lib/envSetupStore'

test('detectEnvironmentBackend routes unavailable, uv, phi-r, and linux conda fallback accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-dispatch-'))
  try {
    // 1. Empty directory falls back to conda
    assert.deepEqual(detectEnvironmentBackend(dir, 'linux-x64'), { backend: 'conda' })

    // 2. r.lock.json uses phi-r on win32-x64 and darwin-arm64, but falls back to conda on linux-x64
    writeFileSync(join(dir, 'r.lock.json'), '{}', 'utf8')
    assert.equal(detectEnvironmentBackend(dir, 'win32-x64').backend, 'phi-r')
    assert.equal(detectEnvironmentBackend(dir, 'darwin-arm64').backend, 'phi-r')
    assert.equal(detectEnvironmentBackend(dir, 'linux-x64').backend, 'conda')

    // 3. uv.lock takes precedence for Python environments on all platforms
    writeFileSync(join(dir, 'uv.lock'), 'version = 1\n', 'utf8')
    assert.equal(detectEnvironmentBackend(dir, 'win32-x64').backend, 'uv')
    assert.equal(detectEnvironmentBackend(dir, 'linux-x64').backend, 'uv')

    // 4. win-x64.unavailable.json overrides uv.lock on win32-x64 only
    writeFileSync(
      join(dir, 'win-x64.unavailable.json'),
      JSON.stringify({
        platform: 'win-x64',
        modules: ['snapatac2'],
        reason: 'no wheel',
        alternative: 'signac'
      }),
      'utf8'
    )
    const winRes = detectEnvironmentBackend(dir, 'win32-x64')
    assert.equal(winRes.backend, 'unavailable')
    if (winRes.backend === 'unavailable') {
      assert.equal(winRes.record.alternative, 'signac')
    }
    assert.equal(detectEnvironmentBackend(dir, 'darwin-arm64').backend, 'uv')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureModernBackendEnvironment rejects unavailable platform with alternative guidance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-dispatch-unavail-'))
  try {
    writeFileSync(
      join(dir, 'win-x64.unavailable.json'),
      JSON.stringify({
        platform: 'win-x64',
        modules: ['snapatac2'],
        reason: 'no wheel',
        alternative: 'signac'
      }),
      'utf8'
    )
    await assert.rejects(
      ensureModernBackendEnvironment({
        root: dir,
        envId: 'scatac',
        envName: 'single-cell-atac',
        specDir: dir,
        platform: 'win32-x64'
      }),
      /alternative: signac/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureModernBackendEnvironment broadcasts error state to top-bar broadcaster on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-dispatch-bcast-'))
  const seen: EnvSetupState[] = []
  setEnvSetupBroadcaster((state) => seen.push(state))
  try {
    writeFileSync(
      join(dir, 'r.lock.json'),
      JSON.stringify({ lockVersion: 3, platforms: {} })
    )
    await assert.rejects(
      () =>
        ensureModernBackendEnvironment({
          root: dir,
          envId: 'r-broken-1',
          envName: 'visualization',
          specDir: dir,
          platform: 'darwin-arm64'
        }),
      /platform/i
    )
    assert.ok(seen.some((s) => s.envName === 'visualization' && s.stage === 'preparing'))
    assert.ok(seen.some((s) => s.envName === 'visualization' && s.stage === 'error'))
  } finally {
    setEnvSetupBroadcaster(undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('phi:base@1 resolves cleanly for both modern uv dispatch and legacy describeEnvironment fallback', () => {
  const baseDir = join(process.cwd(), 'resources', 'runtime', 'environments', 'phi-base')
  for (const platform of ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64'] as const) {
    const resolved = detectEnvironmentBackend(baseDir, platform)
    assert.equal(resolved.backend, 'uv')
  }
  const legacyDesc = describeEnvironment('phi:base@1', { platform: 'darwin-arm64' })
  assert.equal(legacyDesc.ref, 'phi:base@1')
  assert.equal(legacyDesc.scope, 'phi')
})

test('envSetupStore fires completion callbacks only on preparing -> done/error transitions', () => {
  resetEnvSetupState()
  const completed: EnvSetupState[] = []
  const unsub = subscribeEnvSetupCompletion((s) => completed.push(s))

  try {
    publishEnvSetupState({
      stage: 'preparing',
      envName: 'viz',
      runtime: 'r',
      percent: 30,
      message: 'dl'
    })
    assert.equal(isEnvSetupActive(getEnvSetupState()), true)
    assert.equal(completed.length, 0)

    publishEnvSetupState({
      stage: 'done',
      envName: 'viz',
      runtime: 'r',
      percent: 100,
      message: 'ok'
    })
    assert.equal(completed.length, 1)
    assert.equal(completed[0]?.stage, 'done')

    // Re-publishing done without going through preparing should not fire duplicate toast
    publishEnvSetupState({
      stage: 'done',
      envName: 'viz',
      runtime: 'r',
      percent: 100,
      message: 'ok'
    })
    assert.equal(completed.length, 1)

    // Error transition from preparing fires error completion
    publishEnvSetupState({
      stage: 'preparing',
      envName: 'viz',
      runtime: 'r',
      percent: 10,
      message: 'dl'
    })
    publishEnvSetupState({
      stage: 'error',
      envName: 'viz',
      runtime: 'r',
      percent: 0,
      message: 'net err'
    })
    assert.equal(completed.length, 2)
    assert.equal(completed[1]?.stage, 'error')
  } finally {
    unsub()
    resetEnvSetupState()
  }
})
