import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  detectEnvironmentBackend,
  ensureModernBackendEnvironment
} from '../src/main/agent/envs/backend-dispatch'
import {
  buildEnvironment,
  describeEnvironment,
  type EnvironmentDescriptor
} from '../src/main/agent/content/environment-refs'
import { checkEnvironment } from '../src/main/agent/envs/doctor'
import {
  ENVIRONMENT_CONTRACT_VERSION,
  computeEnvId,
  ensurePhiREnvironmentFromSpec,
  lockSha256,
  parsePhiRSpec,
  resolvePhiRSpecRepos,
  updateEnvironmentEntry
} from '../src/main/agent/envs'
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
    writeFileSync(join(dir, 'r.lock.json'), JSON.stringify({ lockVersion: 3, platforms: {} }))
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
  for (const platform of ['win32-x64', 'darwin-arm64', 'linux-x64'] as const) {
    const resolved = detectEnvironmentBackend(baseDir, platform)
    assert.equal(resolved.backend, 'uv')
  }
  const intelMac = detectEnvironmentBackend(baseDir, 'darwin-x64')
  assert.equal(intelMac.backend, 'unavailable')
  if (intelMac.backend === 'unavailable') {
    assert.equal(intelMac.record.platform, 'darwin-x64')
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

test('buildEnvironment gives clear missing-lock guidance on win32-x64 when only r.yaml exists, and doctor validates uv environments without parseExplicitLock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-r-yaml-fallback-'))
  try {
    const rYaml = '# phi-r\nbackend: phi-r\nid: bulk-rna-seq\n'
    const descriptor: EnvironmentDescriptor = {
      ref: 'plugin:bulk-rna-seq',
      scope: 'plugin',
      kind: 'package',
      owner: 'bulk-rna-seq',
      spec: { name: 'bulk-rna-seq', channels: ['conda-forge'], dependencies: ['r-base=4.5'] },
      lockText: rYaml,
      platform: 'win32-x64',
      sourceDir: dir
    }
    await assert.rejects(() => buildEnvironment(dir, descriptor), /missing a pre-locked manifest/)

    // Verify doctor validates modern uv environments without running conda parseExplicitLock
    const uvLock = 'version = 1\nrequires-python = ">=3.12"\n'
    const envId = computeEnvId({
      scope: 'plugin',
      owner: 'single-cell',
      name: 'single-cell',
      platform: 'darwin-arm64',
      lockText: uvLock
    })
    const prefix = join(dir, 'envs', envId)
    mkdirSync(join(prefix, '.phi'), { recursive: true })
    writeFileSync(join(prefix, '.phi-uv-ready.json'), JSON.stringify({ lockDigest: 'abc' }), 'utf8')
    writeFileSync(
      join(prefix, '.phi', 'env.json'),
      JSON.stringify({
        envId,
        name: 'single-cell',
        kind: 'package',
        platform: 'darwin-arm64',
        lockSha256: lockSha256(uvLock),
        createdAt: new Date().toISOString(),
        runtimeEngine: 'uv',
        activation: { set: {}, pathPrepend: [] },
        host: {},
        sourcePackages: [],
        status: 'ready',
        contractVersion: ENVIRONMENT_CONTRACT_VERSION
      }),
      'utf8'
    )
    updateEnvironmentEntry(dir, envId, {
      name: 'single-cell',
      kind: 'package',
      platform: 'darwin-arm64',
      prefix,
      status: 'ready',
      lockSha256: lockSha256(uvLock)
    })
    const missingVenvCheck = await checkEnvironment(dir, envId, uvLock)
    assert.equal(missingVenvCheck.ok, false)
    assert.ok(missingVenvCheck.problems.some((p) => p.includes('venv')))

    mkdirSync(join(prefix, 'venv', 'bin'), { recursive: true })
    const pythonBin = join(prefix, 'venv', 'bin', 'python')
    writeFileSync(pythonBin, '#!/bin/sh\necho "broken libpython" >&2\nexit 1\n', 'utf8')
    chmodSync(pythonBin, 0o755)
    const brokenCheck = await checkEnvironment(dir, envId, uvLock)
    assert.equal(brokenCheck.ok, false)
    assert.ok(brokenCheck.problems.some((p) => p.includes('uv python runtime probe failed')))

    writeFileSync(pythonBin, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(pythonBin, 0o755)
    const check = await checkEnvironment(dir, envId, uvLock)
    assert.equal(check.ok, true, `expected uv check to pass, got: ${check.problems.join('; ')}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('detectEnvironmentBackend prefers r.lock.json over r.yaml and falls back to r.yaml on macOS/Windows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-r-priority-'))
  try {
    writeFileSync(
      join(dir, 'r.yaml'),
      'backend: phi-r\nid: bulk-rna-seq\nr: "4.5.3"\npackages:\n  - optparse\n',
      'utf8'
    )
    const specOnlyMac = detectEnvironmentBackend(dir, 'darwin-arm64')
    assert.equal(specOnlyMac.backend, 'phi-r')
    assert.equal(specOnlyMac.specPath, join(dir, 'r.yaml'))
    assert.equal(specOnlyMac.lockPath, undefined)

    const specOnlyWin = detectEnvironmentBackend(dir, 'win32-x64')
    assert.equal(specOnlyWin.backend, 'phi-r')
    assert.equal(specOnlyWin.specPath, join(dir, 'r.yaml'))

    // Linux still uses conda even when r.yaml is present
    assert.equal(detectEnvironmentBackend(dir, 'linux-x64').backend, 'conda')

    // Adding r.lock.json takes priority over r.yaml
    writeFileSync(join(dir, 'r.lock.json'), '{}', 'utf8')
    const bothMac = detectEnvironmentBackend(dir, 'darwin-arm64')
    assert.equal(bothMac.backend, 'phi-r')
    assert.equal(bothMac.lockPath, join(dir, 'r.lock.json'))
    assert.equal(bothMac.specPath, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensurePhiREnvironmentFromSpec parses r.yaml, installs CRAN + GitHub packages, and caches ready state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-r-spec-build-'))
  try {
    const specPath = join(root, 'r.yaml')
    const fakeRHome = join(root, 'fake-r-home')
    mkdirSync(join(fakeRHome, 'bin'), { recursive: true })
    writeFileSync(join(fakeRHome, 'bin', 'Rscript'), '#!/bin/sh\n', 'utf8')
    writeFileSync(join(fakeRHome, 'bin', 'R'), '#!/bin/sh\n', 'utf8')

    const yamlText = [
      'backend: phi-r',
      'id: bulk-rna-seq',
      'r: "4.5.3"',
      'bioconductor: "3.22"',
      'platforms: [darwin-arm64, win-x64]',
      'repos:',
      '  cran:',
      '    url: https://packagemanager.posit.co/cran/2026-12-01',
      '    mirrors: []',
      '  bioc:',
      '    url: https://bioconductor.org/packages/3.22/bioc',
      '    mirrors: []',
      'packages:',
      '  - optparse',
      '  - DESeq2',
      'github:',
      '  - { name: EPIC, repo: GfellerLab/EPIC, ref: master }',
      ''
    ].join('\n')
    writeFileSync(specPath, yamlText, 'utf8')

    const parsed = parsePhiRSpec(yamlText)
    assert.equal(parsed.id, 'bulk-rna-seq')
    assert.deepEqual(parsed.packages, ['optparse', 'DESeq2'])
    assert.equal(parsed.github.length, 1)
    const repos = resolvePhiRSpecRepos(parsed.repos)
    assert.equal(repos.cran, 'https://packagemanager.posit.co/cran/2026-12-01')
    assert.equal(repos.bioc, 'https://bioconductor.org/packages/3.22/bioc')

    const commands: Array<{ cmd: string; args: string[] }> = []
    const fakeRunR = async (cmd: string, args: string[]): Promise<string> => {
      commands.push({ cmd, args })
      return ''
    }
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input)
      if (url === 'https://codeload.github.com/GfellerLab/EPIC/tar.gz/master') {
        return new Response('fake-tarball', { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const first = await ensurePhiREnvironmentFromSpec({
      root,
      envId: 'plugin-bulk-rna-seq-test',
      specPath,
      platform: 'darwin-arm64',
      rHome: fakeRHome,
      runRCommand: fakeRunR,
      fetch: fakeFetch
    })
    assert.equal(first.created, true)
    assert.equal(first.rHome, fakeRHome)
    assert.equal(commands.length, 3)
    assert.equal(commands[0]?.args[0], '--vanilla')
    assert.equal(commands[1]?.args[0], '--vanilla')
    assert.equal(commands[2]?.args[0], 'CMD')
    assert.equal(commands[2]?.args[1], 'INSTALL')

    // Second invocation hits ready marker fast path with zero R invocations
    const second = await ensurePhiREnvironmentFromSpec({
      root,
      envId: 'plugin-bulk-rna-seq-test',
      specPath,
      platform: 'darwin-arm64',
      rHome: fakeRHome,
      runRCommand: fakeRunR,
      fetch: fakeFetch
    })
    assert.equal(second.created, false)
    assert.equal(commands.length, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ensurePhiREnvironmentFromSpec rejects incompatible host R minor version and suppresses error broadcast when requested', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-r-mismatch-'))
  const seen: EnvSetupState[] = []
  setEnvSetupBroadcaster((state) => seen.push(state))
  try {
    const specPath = join(root, 'r.yaml')
    const oldRHome = join(root, 'old-r-4.3')
    mkdirSync(join(oldRHome, 'bin'), { recursive: true })
    writeFileSync(join(oldRHome, 'bin', 'Rscript'), '#!/bin/sh\n', 'utf8')
    writeFileSync(
      specPath,
      'backend: phi-r\nid: bulk-rna-seq\nr: "4.5.3"\npackages:\n  - optparse\n',
      'utf8'
    )

    await assert.rejects(
      () =>
        ensurePhiREnvironmentFromSpec({
          root,
          envId: 'plugin-bulk-rna-seq-mismatch',
          specPath,
          platform: 'darwin-arm64',
          fetch: async () => new Response('not found', { status: 404 }),
          runRCommand: async () => `${oldRHome}\n4.3.2\n`
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'PhiRRuntimeUnavailableError' &&
        /4\.3\.2/.test(err.message)
    )

    // Verify suppressError prevents broadcasting stage: 'error'
    writeFileSync(join(root, 'r.lock.json'), JSON.stringify({ lockVersion: 3, platforms: {} }))
    await assert.rejects(
      () =>
        ensureModernBackendEnvironment({
          root,
          envId: 'r-suppressed',
          envName: 'visualization',
          specDir: root,
          platform: 'darwin-arm64',
          suppressError: () => true
        }),
      /platform/i
    )
    assert.equal(
      seen.some((s) => s.envName === 'visualization' && s.stage === 'error'),
      false
    )
  } finally {
    setEnvSetupBroadcaster(undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('checkEnvironment validates phi-r lib directory and recorded rHome executable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-r-doctor-'))
  try {
    const rYaml = 'backend: phi-r\nid: bulk-rna-seq\nr: "4.5.3"\npackages:\n  - optparse\n'
    const fakeRHome = join(dir, 'fake-r')
    mkdirSync(join(fakeRHome, 'bin'), { recursive: true })
    const rscriptPath = join(fakeRHome, 'bin', 'Rscript')
    writeFileSync(
      rscriptPath,
      '#!/bin/sh\necho "dyld: Library not loaded: libR.dylib" >&2\nexit 1\n',
      'utf8'
    )
    chmodSync(rscriptPath, 0o755)

    const envId = computeEnvId({
      scope: 'plugin',
      owner: 'bulk-rna-seq',
      name: 'bulk-rna-seq',
      platform: 'darwin-arm64',
      lockText: rYaml
    })
    const prefix = join(dir, 'envs', envId)
    mkdirSync(join(prefix, '.phi'), { recursive: true })
    writeFileSync(
      join(prefix, '.phi-r-ready.json'),
      JSON.stringify({ lockDigest: 'abc', rHome: fakeRHome }),
      'utf8'
    )
    writeFileSync(
      join(prefix, '.phi', 'env.json'),
      JSON.stringify({
        envId,
        name: 'bulk-rna-seq',
        kind: 'package',
        platform: 'darwin-arm64',
        lockSha256: lockSha256(rYaml),
        createdAt: new Date().toISOString(),
        runtimeEngine: 'phi-r',
        activation: { set: {}, pathPrepend: [join(fakeRHome, 'bin')] },
        host: {},
        sourcePackages: [],
        status: 'ready',
        contractVersion: ENVIRONMENT_CONTRACT_VERSION
      }),
      'utf8'
    )
    updateEnvironmentEntry(dir, envId, {
      name: 'bulk-rna-seq',
      kind: 'package',
      platform: 'darwin-arm64',
      prefix,
      status: 'ready',
      lockSha256: lockSha256(rYaml)
    })

    const missingLib = await checkEnvironment(dir, envId, rYaml)
    assert.equal(missingLib.ok, false)
    assert.ok(missingLib.problems.some((p) => p.includes('lib directory')))

    mkdirSync(join(prefix, 'lib'), { recursive: true })
    const brokenRuntime = await checkEnvironment(dir, envId, rYaml)
    assert.equal(brokenRuntime.ok, false)
    assert.ok(brokenRuntime.problems.some((p) => p.includes('phi-r runtime probe failed')))

    writeFileSync(rscriptPath, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(rscriptPath, 0o755)
    const healthy = await checkEnvironment(dir, envId, rYaml)
    assert.equal(
      healthy.ok,
      true,
      `expected phi-r check to pass, got: ${healthy.problems.join('; ')}`
    )

    rmSync(rscriptPath, { force: true })
    const missingRuntime = await checkEnvironment(dir, envId, rYaml)
    assert.equal(missingRuntime.ok, false)
    assert.ok(missingRuntime.problems.some((p) => p.includes('Rscript is missing')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
