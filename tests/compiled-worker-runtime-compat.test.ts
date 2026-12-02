import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  PHI_COMPILED_KERNEL_PATH_ENV,
  PHI_COMPILED_WORKER_SELECTORS,
  PHI_RESOURCES_PATH_ENV,
  isCompiledPhiKernelRuntime,
  isPhiCompiledWorkerSelector,
  resolvePhiResourcesPath,
  stripBunBeBunEnv
} from '../src/shared/compiled-worker-selectors'
import {
  getMicromambaPath,
  micromambaCandidates,
  micromambaFileName
} from '../src/main/agent/envs/paths'
import { findPlatform } from '../src/main/agent/envs/platform'
import { resolveMemorySdkWorkerCommand } from '../src/main/agent/engine/rpc/desktop-project-memory-runtime'
import { listConnectorCatalog } from '../src/main/agent/mcp-connectors'
import { readAppVersion } from '../src/main/agent/packages/planning'
import { getBundledResourceDir } from '../src/main/agent/runtime/runtime-adapter'
import {
  remoteHelperDevelopmentRoot,
  resolveRemoteHelperArtifact
} from '../src/main/agent/workspace-host/helper-installer'
import { parseHostCapabilityProbe } from '../src/main/agent/workspace-host/probe'
import { completeProbeOutput } from './helpers/probeFixture'

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'phi-compiled-compat-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function withEnv(overrides: Record<string, string | undefined>, run: () => void): void {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    run()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('compiled worker selector helpers recognize selectors, compiled runtimes, resources path, and strip BUN_BE_BUN', () => {
  for (const selector of Object.values(PHI_COMPILED_WORKER_SELECTORS)) {
    assert.equal(isPhiCompiledWorkerSelector(selector), true)
  }
  assert.equal(isPhiCompiledWorkerSelector('__phi_unknown_worker'), false)
  assert.equal(isPhiCompiledWorkerSelector(''), false)
  assert.equal(isPhiCompiledWorkerSelector(undefined), false)
  assert.equal(isPhiCompiledWorkerSelector(null), false)
  assert.equal(isPhiCompiledWorkerSelector(42), false)

  assert.equal(isCompiledPhiKernelRuntime('file:///$bunfs/root/phi-kernel', {}), true)
  assert.equal(isCompiledPhiKernelRuntime('file:///B:/~BUN/root/phi-kernel.exe', {}), true)
  assert.equal(isCompiledPhiKernelRuntime('file:///B:/%7EBUN/root/phi-kernel.exe', {}), true)
  assert.equal(
    isCompiledPhiKernelRuntime('file:///repo/src/main/index.ts', { PI_COMPILED: 'true' }),
    true
  )
  assert.equal(isCompiledPhiKernelRuntime(undefined, { PI_COMPILED: 'true' }), true)
  assert.equal(isCompiledPhiKernelRuntime('file:///repo/src/main/index.ts', {}), false)
  assert.equal(
    isCompiledPhiKernelRuntime('file:///repo/src/main/index.ts', { PI_COMPILED: 'false' }),
    false
  )

  assert.equal(
    resolvePhiResourcesPath({ [PHI_RESOURCES_PATH_ENV]: '/env/resources' }, '/electron/resources'),
    '/electron/resources'
  )
  assert.equal(
    resolvePhiResourcesPath({ [PHI_RESOURCES_PATH_ENV]: '/env/resources' }, undefined),
    '/env/resources'
  )
  assert.equal(
    resolvePhiResourcesPath({ [PHI_RESOURCES_PATH_ENV]: '/env/resources' }, ''),
    '/env/resources'
  )
  assert.equal(resolvePhiResourcesPath({ [PHI_RESOURCES_PATH_ENV]: '' }, undefined), undefined)
  assert.equal(resolvePhiResourcesPath({}, undefined), undefined)

  const originalEnv: NodeJS.ProcessEnv = {
    BUN_BE_BUN: '1',
    PATH: '/usr/bin',
    PHI_RESOURCES_PATH: '/res'
  }
  const stripped = stripBunBeBunEnv(originalEnv)
  assert.equal('BUN_BE_BUN' in stripped, false)
  assert.equal(stripped.PATH, '/usr/bin')
  assert.equal(stripped.PHI_RESOURCES_PATH, '/res')
  assert.equal(originalEnv.BUN_BE_BUN, '1')

  const cleanEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
  const cleanCopy = stripBunBeBunEnv(cleanEnv)
  assert.notEqual(cleanCopy, cleanEnv)
  assert.deepEqual(cleanCopy, { PATH: '/usr/bin' })
})

test('planning and mcp-connectors read app version from bundled package.json', () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
    version: string
  }
  assert.equal(readAppVersion(), pkg.version)

  withTempDir((agentDir) => {
    const connectors = listConnectorCatalog({ agentDir })
    assert.ok(Array.isArray(connectors))
  })
})

test('getBundledResourceDir prefers PHI_RESOURCES_PATH unpacked and direct resource directories', () => {
  withTempDir((resourcesRoot) => {
    const unpackedSkills = join(resourcesRoot, 'app.asar.unpacked', 'resources', 'skills')
    const directSkills = join(resourcesRoot, 'resources', 'skills')
    mkdirSync(unpackedSkills, { recursive: true })
    mkdirSync(directSkills, { recursive: true })

    withEnv({ [PHI_RESOURCES_PATH_ENV]: resourcesRoot }, () => {
      assert.equal(getBundledResourceDir('skills'), unpackedSkills)
    })

    rmSync(unpackedSkills, { recursive: true, force: true })
    withEnv({ [PHI_RESOURCES_PATH_ENV]: resourcesRoot }, () => {
      assert.equal(getBundledResourceDir('skills'), directSkills)
    })
  })
})

test('micromambaCandidates and getMicromambaPath honor PHI_RESOURCES_PATH', () => {
  const platform = findPlatform() ?? 'darwin-arm64'
  const binaryName = micromambaFileName(platform)

  const candidates = micromambaCandidates(platform, {
    resourcesPath: '/opt/phi/resources',
    bundledRuntimeDir: '/repo/resources/runtime'
  })
  assert.deepEqual(candidates, [
    join('/opt/phi/resources', 'runtime', 'micromamba', platform, binaryName),
    join('/repo/resources/runtime', 'micromamba', platform, binaryName)
  ])

  withTempDir((resourcesRoot) => {
    const expectedBinary = join(resourcesRoot, 'runtime', 'micromamba', platform, binaryName)
    mkdirSync(dirname(expectedBinary), { recursive: true })
    writeFileSync(expectedBinary, '#!/bin/sh\n')

    withEnv({ [PHI_RESOURCES_PATH_ENV]: resourcesRoot }, () => {
      assert.equal(getMicromambaPath(platform), expectedBinary)
    })
  })
})

test('remoteHelperDevelopmentRoot returns undefined under compiled $bunfs and resolves resources via PHI_RESOURCES_PATH', () => {
  assert.equal(
    remoteHelperDevelopmentRoot({ moduleUrl: 'file:///$bunfs/root/phi-kernel' }),
    undefined
  )
  assert.equal(
    remoteHelperDevelopmentRoot({ moduleUrl: 'file:///B:/~BUN/root/phi-kernel.exe' }),
    undefined
  )
  assert.equal(
    remoteHelperDevelopmentRoot({ moduleUrl: 'file:///B:/%7EBUN/root/phi-kernel.exe' }),
    undefined
  )

  withTempDir((resourcesRoot) => {
    const helperRoot = join(resourcesRoot, 'remote-helper')
    const helperPath = join(helperRoot, '0.1.0', 'linux-arm64', 'phi-helper')
    mkdirSync(dirname(helperPath), { recursive: true })
    writeFileSync(helperPath, 'compiled-helper-binary')
    const sha256 = createHash('sha256').update('compiled-helper-binary').digest('hex')
    writeFileSync(
      join(helperRoot, 'manifest.json'),
      JSON.stringify({
        version: '0.1.0',
        platforms: {
          'linux-arm64': { path: '0.1.0/linux-arm64/phi-helper', sha256 }
        }
      })
    )

    const profile = parseHostCapabilityProbe(
      completeProbeOutput(`
platform.os=Linux
platform.arch=aarch64
`)
    )

    withEnv({ PI_COMPILED: 'true', [PHI_RESOURCES_PATH_ENV]: resourcesRoot }, () => {
      const artifact = resolveRemoteHelperArtifact(profile)
      assert.deepEqual(artifact, {
        version: '0.1.0',
        localPath: helperPath,
        sha256
      })
    })
  })
})

test('resolveMemorySdkWorkerCommand uses compiled kernel selector without invoking resolveBun', () => {
  const kernelExecPath =
    '/Applications/Phi.app/Contents/Resources/runtime/kernel/darwin-arm64/phi-kernel'
  const resourcesPath = '/Applications/Phi.app/Contents/Resources'
  let resolveBunCalled = false
  const failResolveBun = (): string => {
    resolveBunCalled = true
    throw new Error('resolveBun must not be called in compiled mode')
  }

  const fromBunfs = resolveMemorySdkWorkerCommand({
    agentDir: '/tmp/phi-agent',
    importMetaUrl: 'file:///$bunfs/root/phi-kernel',
    execPath: kernelExecPath,
    env: {
      HOME: '/tmp/home',
      PATH: '/usr/bin:/bin',
      HTTPS_PROXY: 'http://127.0.0.1:8080',
      BUN_BE_BUN: '1',
      [PHI_RESOURCES_PATH_ENV]: resourcesPath
    },
    resolveBun: failResolveBun
  })

  assert.equal(resolveBunCalled, false)
  assert.equal(fromBunfs.command, kernelExecPath)
  assert.deepEqual(fromBunfs.args, [PHI_COMPILED_WORKER_SELECTORS.memoryWorker])
  assert.equal('BUN_BE_BUN' in fromBunfs.env, false)
  assert.equal(fromBunfs.env[PHI_RESOURCES_PATH_ENV], resourcesPath)
  assert.equal(fromBunfs.env.HOME, '/tmp/home')
  assert.equal(fromBunfs.env.PI_CODING_AGENT_DIR, '/tmp/phi-agent')
  assert.equal(fromBunfs.env.OMP_APP_NAME, 'Phi')
  assert.equal(fromBunfs.env.PATH, '/usr/bin:/bin')

  const explicitKernelPath = '/opt/phi/phi-kernel'
  const fromExplicitEnv = resolveMemorySdkWorkerCommand({
    agentDir: '/tmp/phi-agent-2',
    importMetaUrl: pathToFileURL(
      join(process.cwd(), 'src/main/agent/engine/rpc/desktop-project-memory-runtime.ts')
    ).href,
    execPath: '/usr/local/bin/node',
    resourcesPath,
    env: {
      HOME: '/tmp/home',
      HTTPS_PROXY: 'http://127.0.0.1:8080',
      BUN_BE_BUN: '1',
      [PHI_COMPILED_KERNEL_PATH_ENV]: explicitKernelPath
    },
    resolveBun: failResolveBun
  })

  assert.equal(resolveBunCalled, false)
  assert.equal(fromExplicitEnv.command, explicitKernelPath)
  assert.deepEqual(fromExplicitEnv.args, [PHI_COMPILED_WORKER_SELECTORS.memoryWorker])
  assert.equal('BUN_BE_BUN' in fromExplicitEnv.env, false)
  assert.equal(fromExplicitEnv.env[PHI_RESOURCES_PATH_ENV], resourcesPath)
  assert.equal(fromExplicitEnv.env.PI_CODING_AGENT_DIR, '/tmp/phi-agent-2')
  assert.equal(fromExplicitEnv.env.OMP_APP_NAME, 'Phi')
})

test('resolveMemorySdkWorkerCommand preserves source-mode bun launch, strips BUN_BE_BUN, and forwards PHI_RESOURCES_PATH', () => {
  const runtimeUrl = pathToFileURL(
    join('/workspace/app.asar/out/main/agent/engine/rpc/desktop-project-memory-runtime.ts')
  ).href
  const bunBinary = '/opt/homebrew/bin/bun'

  const resolved = resolveMemorySdkWorkerCommand({
    agentDir: '/tmp/dev-agent',
    importMetaUrl: runtimeUrl,
    env: {
      HOME: '/tmp/dev-home',
      PATH: `/usr/bin${delimiter}/bin`,
      HTTPS_PROXY: 'http://127.0.0.1:8080',
      BUN_BE_BUN: '1',
      [PHI_RESOURCES_PATH_ENV]: '/tmp/dev-resources'
    },
    resolveBun: () => bunBinary
  })

  const expectedWorkerPath = fileURLToPath(
    new URL('./desktop-project-memory-sdk-worker.ts', runtimeUrl)
  ).replace('app.asar', 'app.asar.unpacked')

  assert.equal(resolved.command, bunBinary)
  assert.deepEqual(resolved.args, ['--no-env-file', expectedWorkerPath])
  assert.equal('BUN_BE_BUN' in resolved.env, false)
  assert.equal(resolved.env[PHI_RESOURCES_PATH_ENV], '/tmp/dev-resources')
  assert.equal(resolved.env.PI_CODING_AGENT_DIR, '/tmp/dev-agent')
  assert.equal(resolved.env.OMP_APP_NAME, 'Phi')
  assert.equal(resolved.env.HOME, '/tmp/dev-home')
  assert.equal(resolved.env.PATH, `${dirname(bunBinary)}${delimiter}/usr/bin${delimiter}/bin`)
})
