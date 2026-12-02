import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import test from 'node:test'

import packageJson from '../package.json' with { type: 'json' }
import {
  PHI_COMPILED_KERNEL_PATH_ENV,
  PHI_COMPILED_WORKER_SELECTORS,
  PHI_RESOURCES_PATH_ENV
} from '../src/shared/compiled-worker-selectors'
import {
  createAppKernelSessionLaunchers,
  localKernelLaunchEnvironment,
  resolveLocalKernelLaunch
} from '../src/main/agent/app-kernel-session-launchers'
import {
  resolveDesktopWorkerLaunch,
  resolvePackagedKernelExecutable
} from '../src/main/agent/engine/kernel-client/packaged-worker-launch'
import { buildOmpWorkerSpawnConfig } from '../src/main/agent/engine/omp-bridge'
import type {
  AppRemoteSessionRoutingDependencies,
  AppRemoteSessionRoutingOptions
} from '../src/main/agent/remote-session-routing'
import {
  encodeCompiledTerminalTarget,
  parseCompiledTerminalTarget,
  resolveTerminalLaunch,
  resolveTerminalScript,
  terminalChildEnvironment
} from '../src/main/terminal/terminal-host-process'

const TARGET_CASES = [
  {
    platform: 'darwin' as const,
    arch: 'arm64',
    target: 'darwin-arm64',
    fileName: 'phi-kernel',
    resourcesPath: '/Applications/Phi.app/Contents/Resources',
    bundleDir: '/Applications/Phi.app/Contents/Resources/app.asar/out/main'
  },
  {
    platform: 'linux' as const,
    arch: 'x64',
    target: 'linux-x64',
    fileName: 'phi-kernel',
    resourcesPath: '/opt/Phi/resources',
    bundleDir: '/opt/Phi/resources/app.asar/out/main'
  },
  {
    platform: 'win32' as const,
    arch: 'x64',
    target: 'win32-x64',
    fileName: 'phi-kernel.exe',
    resourcesPath: 'C:\\Program Files\\Phi\\resources',
    bundleDir: 'C:\\Program Files\\Phi\\resources\\app.asar\\out\\main'
  }
] as const

test('resolvePackagedKernelExecutable validates real files on disk and handles overrides', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-packaged-kernel-lookup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const version = packageJson.version
  const darwinKernel = join(root, 'kernel', version, 'darwin-arm64', 'phi-kernel')
  const winKernel = join(root, 'kernel', version, 'win32-x64', 'phi-kernel.exe')
  mkdirSync(dirname(darwinKernel), { recursive: true })
  mkdirSync(dirname(winKernel), { recursive: true })
  writeFileSync(darwinKernel, '#!/bin/sh\n')
  chmodSync(darwinKernel, 0o644)
  writeFileSync(winKernel, 'MZ')
  chmodSync(winKernel, 0o644)

  // Non-executable POSIX file is rejected; Windows .exe only needs regular-file check.
  assert.equal(
    resolvePackagedKernelExecutable({
      env: {},
      resourcesPath: root,
      platform: 'darwin',
      arch: 'arm64'
    }),
    undefined
  )
  assert.equal(
    resolvePackagedKernelExecutable({
      env: {},
      resourcesPath: root,
      platform: 'win32',
      arch: 'x64'
    }),
    winKernel
  )

  chmodSync(darwinKernel, 0o755)
  assert.equal(
    resolvePackagedKernelExecutable({
      env: { [PHI_RESOURCES_PATH_ENV]: root },
      platform: 'darwin',
      arch: 'arm64'
    }),
    darwinKernel
  )

  // Explicit kernel override wins when executable and does not silently fall back when invalid.
  assert.equal(
    resolvePackagedKernelExecutable({
      env: { [PHI_COMPILED_KERNEL_PATH_ENV]: darwinKernel },
      resourcesPath: root,
      platform: 'darwin',
      arch: 'arm64'
    }),
    darwinKernel
  )
  assert.equal(
    resolvePackagedKernelExecutable({
      env: { [PHI_COMPILED_KERNEL_PATH_ENV]: join(root, 'missing-kernel') },
      resourcesPath: root,
      platform: 'darwin',
      arch: 'arm64'
    }),
    undefined
  )

  // Unsupported platform/arch returns undefined without throwing.
  assert.equal(
    resolvePackagedKernelExecutable({
      env: {},
      resourcesPath: root,
      platform: 'darwin',
      arch: 'x64'
    }),
    undefined
  )
})

test('resolveDesktopWorkerLaunch honors all 6 precedence branches across darwin-arm64, linux-x64, win32-x64', () => {
  const sourceRelativePath = 'src/main/agent/engine/in-process/main.ts'
  const devCwd = '/repo'
  const devBundleDir = '/repo/out/main'
  const expectedDevSource = resolve(devCwd, sourceRelativePath)

  for (const targetCase of TARGET_CASES) {
    const packagedKernel = join(
      targetCase.resourcesPath,
      'kernel',
      '0.2.3',
      targetCase.target,
      targetCase.fileName
    )
    const explicitKernel = join(targetCase.resourcesPath, 'override', targetCase.fileName)
    const packedCandidate = join(targetCase.bundleDir, 'agent', 'engine', 'in-process', 'main.ts')
    const unpackedCandidate = packedCandidate.replace('app.asar', 'app.asar.unpacked')

    // 1. explicitScriptPath wins over everything else.
    assert.deepEqual(
      resolveDesktopWorkerLaunch({
        selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
        sourceRelativePath,
        explicitScriptPath: '/custom/worker.ts',
        unpackedCandidates: [packedCandidate],
        bundleDir: targetCase.bundleDir,
        cwd: devCwd,
        env: { [PHI_COMPILED_KERNEL_PATH_ENV]: explicitKernel },
        resourcesPath: targetCase.resourcesPath,
        platform: targetCase.platform,
        arch: targetCase.arch,
        phiVersion: '0.2.3',
        exists: () => true,
        isExecutable: () => true,
        label: 'OMP worker'
      }),
      { mode: 'bun-script', scriptPath: '/custom/worker.ts' }
    )

    // 2. PHI_COMPILED_KERNEL_PATH wins over source checkout and packaged kernel; throws if non-executable.
    assert.deepEqual(
      resolveDesktopWorkerLaunch({
        selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
        sourceRelativePath,
        bundleDir: devBundleDir,
        cwd: devCwd,
        env: { [PHI_COMPILED_KERNEL_PATH_ENV]: explicitKernel },
        resourcesPath: targetCase.resourcesPath,
        platform: targetCase.platform,
        arch: targetCase.arch,
        phiVersion: '0.2.3',
        exists: () => true,
        isExecutable: (path) => path === explicitKernel,
        label: 'OMP worker'
      }),
      {
        mode: 'compiled-kernel',
        executable: explicitKernel,
        args: [PHI_COMPILED_WORKER_SELECTORS.ompWorker]
      }
    )
    assert.throws(
      () =>
        resolveDesktopWorkerLaunch({
          selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
          sourceRelativePath,
          bundleDir: devBundleDir,
          cwd: devCwd,
          env: { [PHI_COMPILED_KERNEL_PATH_ENV]: explicitKernel },
          resourcesPath: targetCase.resourcesPath,
          platform: targetCase.platform,
          arch: targetCase.arch,
          phiVersion: '0.2.3',
          exists: () => true,
          isExecutable: () => false,
          label: 'OMP worker'
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /OMP worker/)
        assert.match(error.message, new RegExp(PHI_COMPILED_KERNEL_PATH_ENV))
        return true
      }
    )

    // 3. Dev checkout runs source TS under bun even when a packaged kernel also exists.
    assert.deepEqual(
      resolveDesktopWorkerLaunch({
        selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
        sourceRelativePath,
        bundleDir: devBundleDir,
        cwd: devCwd,
        env: {},
        resourcesPath: targetCase.resourcesPath,
        platform: targetCase.platform,
        arch: targetCase.arch,
        phiVersion: '0.2.3',
        exists: (path) => path === expectedDevSource,
        isExecutable: (path) => path === packagedKernel,
        label: 'OMP worker'
      }),
      { mode: 'bun-script', scriptPath: expectedDevSource }
    )

    // 4. Packaged bundle skips source checkout and launches the compiled phi-kernel executable.
    assert.deepEqual(
      resolveDesktopWorkerLaunch({
        selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
        sourceRelativePath,
        unpackedCandidates: [packedCandidate],
        bundleDir: targetCase.bundleDir,
        cwd: devCwd,
        env: {},
        resourcesPath: targetCase.resourcesPath,
        platform: targetCase.platform,
        arch: targetCase.arch,
        phiVersion: '0.2.3',
        exists: (path) => path === expectedDevSource || path === unpackedCandidate,
        isExecutable: (path) => path === packagedKernel,
        label: 'OMP worker'
      }),
      {
        mode: 'compiled-kernel',
        executable: packagedKernel,
        args: [PHI_COMPILED_WORKER_SELECTORS.ompWorker]
      }
    )

    // 5. Packaged bundle without compiled kernel falls back to app.asar.unpacked script.
    assert.deepEqual(
      resolveDesktopWorkerLaunch({
        selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
        sourceRelativePath,
        unpackedCandidates: [packedCandidate],
        bundleDir: targetCase.bundleDir,
        cwd: devCwd,
        env: {},
        resourcesPath: targetCase.resourcesPath,
        platform: targetCase.platform,
        arch: targetCase.arch,
        phiVersion: '0.2.3',
        exists: (path) => path === packedCandidate || path === unpackedCandidate,
        isExecutable: () => false,
        label: 'OMP worker'
      }),
      { mode: 'bun-script', scriptPath: unpackedCandidate }
    )

    // 6. Missing kernel and missing unpacked script throws a diagnostic error with label and expected kernel path.
    assert.throws(
      () =>
        resolveDesktopWorkerLaunch({
          selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
          sourceRelativePath,
          unpackedCandidates: [packedCandidate],
          bundleDir: targetCase.bundleDir,
          cwd: devCwd,
          env: {},
          resourcesPath: targetCase.resourcesPath,
          platform: targetCase.platform,
          arch: targetCase.arch,
          phiVersion: '0.2.3',
          exists: () => false,
          isExecutable: () => false,
          label: 'OMP worker'
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.ok(error.message.includes('OMP worker'))
        assert.ok(error.message.includes(packagedKernel))
        return true
      }
    )
  }
})

test('buildOmpWorkerSpawnConfig configures compiled-kernel mode without requiring Bun', () => {
  const executable = '/Applications/Phi.app/Contents/Resources/kernel/0.2.3/darwin-arm64/phi-kernel'
  const resourcesPath = '/Applications/Phi.app/Contents/Resources'
  const config = buildOmpWorkerSpawnConfig(
    {
      mode: 'compiled-kernel',
      executable,
      args: [PHI_COMPILED_WORKER_SELECTORS.ompWorker]
    },
    '/tmp/phi-agent',
    {
      env: {
        PATH: '/usr/bin:/bin',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        BUN_BE_BUN: '1'
      },
      resourcesPath,
      findBun: () => undefined,
      resolveBun: () => {
        throw new Error('resolveBun must not be called in compiled-kernel mode')
      }
    }
  )

  assert.equal(config.command, executable)
  assert.deepEqual(config.args, [PHI_COMPILED_WORKER_SELECTORS.ompWorker])
  assert.equal('BUN_BE_BUN' in config.env, false)
  assert.equal(config.env[PHI_RESOURCES_PATH_ENV], resourcesPath)
  assert.equal(config.env.PI_CODING_AGENT_DIR, '/tmp/phi-agent')
  assert.equal(config.env.OMP_APP_NAME, 'Phi')
  assert.equal(config.env.PATH, '/usr/bin:/bin')

  // When Bun is available, its directory is prepended onto PATH without changing command/args.
  const withBun = buildOmpWorkerSpawnConfig(
    {
      mode: 'compiled-kernel',
      executable,
      args: [PHI_COMPILED_WORKER_SELECTORS.ompWorker]
    },
    '/tmp/phi-agent',
    {
      env: {
        PATH: '/usr/bin:/bin',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        BUN_BE_BUN: '1'
      },
      resourcesPath,
      findBun: () => '/opt/homebrew/bin/bun'
    }
  )
  assert.equal(withBun.command, executable)
  assert.equal(withBun.env.PATH, ['/opt/homebrew/bin', '/usr/bin:/bin'].join(delimiter))
  assert.equal('BUN_BE_BUN' in withBun.env, false)
})

test('buildOmpWorkerSpawnConfig preserves bun-script mode behavior and strips BUN_BE_BUN', () => {
  const config = buildOmpWorkerSpawnConfig(
    { mode: 'bun-script', scriptPath: '/repo/src/main/agent/engine/in-process/main.ts' },
    '/tmp/phi-agent',
    {
      env: {
        PATH: '/usr/bin:/bin',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        BUN_BE_BUN: '1'
      },
      resourcesPath: '/Applications/Phi.app/Contents/Resources',
      resolveBun: () => '/Users/tester/.bun/bin/bun'
    }
  )

  assert.equal(config.command, '/Users/tester/.bun/bin/bun')
  assert.deepEqual(config.args, ['/repo/src/main/agent/engine/in-process/main.ts'])
  assert.equal(config.env.PATH, ['/Users/tester/.bun/bin', '/usr/bin:/bin'].join(delimiter))
  assert.equal('BUN_BE_BUN' in config.env, false)
  assert.equal(config.env[PHI_RESOURCES_PATH_ENV], '/Applications/Phi.app/Contents/Resources')
  assert.equal(config.env.PI_CODING_AGENT_DIR, '/tmp/phi-agent')
  assert.equal(config.env.OMP_APP_NAME, 'Phi')
})

test('terminal target encoding, resolution, and strict child env allowlist behave consistently', () => {
  const kernel = '/Applications/Phi.app/Contents/Resources/kernel/0.2.3/darwin-arm64/phi-kernel'
  const resourcesPath = '/Applications/Phi.app/Contents/Resources'
  const packagedBundleDir = '/Applications/Phi.app/Contents/Resources/app.asar/out/main'
  const devCwd = '/repo'
  const devBundleDir = '/repo/out/main'
  const devWorker = resolve(devCwd, 'src/main/terminal/terminal-worker.ts')

  // Codec round-trip and validation.
  const encodedWorker = encodeCompiledTerminalTarget(
    kernel,
    PHI_COMPILED_WORKER_SELECTORS.terminalWorker
  )
  assert.deepEqual(parseCompiledTerminalTarget(encodedWorker), {
    executable: kernel,
    selector: PHI_COMPILED_WORKER_SELECTORS.terminalWorker
  })
  assert.equal(parseCompiledTerminalTarget('/repo/src/main/terminal/terminal-worker.ts'), undefined)
  assert.equal(
    parseCompiledTerminalTarget(`\0${PHI_COMPILED_WORKER_SELECTORS.terminalWorker}`),
    undefined
  )
  assert.equal(parseCompiledTerminalTarget(`${kernel}\0__unknown_selector`), undefined)

  // Packaged app resolves both terminal worker and terminal supervisor to compiled-kernel targets.
  const workerTarget = resolveTerminalScript(
    'terminal-worker.ts',
    undefined,
    'PHI_TERMINAL_WORKER_PATH',
    {
      bundleDir: packagedBundleDir,
      cwd: devCwd,
      env: {},
      resourcesPath,
      platform: 'darwin',
      arch: 'arm64',
      phiVersion: '0.2.3',
      exists: () => true,
      isExecutable: (path) => path === kernel
    }
  )
  assert.deepEqual(parseCompiledTerminalTarget(workerTarget), {
    executable: kernel,
    selector: PHI_COMPILED_WORKER_SELECTORS.terminalWorker
  })

  const supervisorLaunch = resolveTerminalLaunch({
    fileName: 'terminal-supervisor.ts',
    envName: 'PHI_TERMINAL_SUPERVISOR_PATH',
    bundleDir: packagedBundleDir,
    cwd: devCwd,
    env: {},
    resourcesPath,
    platform: 'darwin',
    arch: 'arm64',
    phiVersion: '0.2.3',
    exists: () => true,
    isExecutable: (path) => path === kernel
  })
  assert.deepEqual(supervisorLaunch, {
    mode: 'compiled-kernel',
    executable: kernel,
    args: [PHI_COMPILED_WORKER_SELECTORS.terminalSupervisor]
  })

  // Source checkout uses source TS under bun.
  const sourceTarget = resolveTerminalScript(
    'terminal-worker.ts',
    undefined,
    'PHI_TERMINAL_WORKER_PATH',
    {
      bundleDir: devBundleDir,
      cwd: devCwd,
      env: {},
      resourcesPath,
      platform: 'darwin',
      arch: 'arm64',
      phiVersion: '0.2.3',
      exists: (path) => path === devWorker,
      isExecutable: (path) => path === kernel
    }
  )
  assert.equal(sourceTarget, devWorker)
  assert.equal(parseCompiledTerminalTarget(sourceTarget), undefined)

  // Explicit env override beats both packaged kernel and PHI_COMPILED_KERNEL_PATH.
  const overrideTarget = resolveTerminalScript(
    'terminal-worker.ts',
    undefined,
    'PHI_TERMINAL_WORKER_PATH',
    {
      bundleDir: packagedBundleDir,
      env: {
        PHI_TERMINAL_WORKER_PATH: '/custom/terminal-worker.ts',
        [PHI_COMPILED_KERNEL_PATH_ENV]: kernel
      },
      resourcesPath,
      platform: 'darwin',
      arch: 'arm64',
      phiVersion: '0.2.3',
      exists: () => true,
      isExecutable: () => true
    }
  )
  assert.equal(overrideTarget, '/custom/terminal-worker.ts')

  // Terminal child environment keeps strictly PATH, HOME, TMPDIR, LANG.
  const childEnv = terminalChildEnvironment({
    PATH: '/usr/bin:/bin',
    HOME: '/Users/tester',
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    BUN_BE_BUN: '1',
    PI_CODING_AGENT_DIR: '/Users/tester/.phi',
    [PHI_RESOURCES_PATH_ENV]: resourcesPath,
    OPENAI_API_KEY: 'sk-secret'
  })
  assert.deepEqual(childEnv, {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/tester',
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8'
  })
  assert.equal('BUN_BE_BUN' in childEnv, false)
  assert.equal('PI_CODING_AGENT_DIR' in childEnv, false)
})

test('local kernel launch plan and environment strip BUN_BE_BUN and forward packaged PHI_RESOURCES_PATH', async () => {
  assert.deepEqual(
    resolveLocalKernelLaunch(
      {
        appPath: '/repo',
        resourcesPath: '/repo/resources',
        isPackaged: false,
        version: '0.2.3'
      },
      'darwin',
      'arm64'
    ),
    {
      mode: 'source',
      cwd: '/repo',
      entry: join('/repo', 'src', 'kernel', 'main.ts')
    }
  )

  const packagedPlan = resolveLocalKernelLaunch(
    {
      appPath: '/Applications/Phi.app/Contents/Resources/app.asar',
      resourcesPath: '/Applications/Phi.app/Contents/Resources',
      isPackaged: true,
      version: '0.2.3'
    },
    'darwin',
    'arm64'
  )
  assert.deepEqual(packagedPlan, {
    mode: 'package',
    cwd: '/Applications/Phi.app/Contents/Resources/kernel/0.2.3/darwin-arm64',
    package: {
      directory: '/Applications/Phi.app/Contents/Resources/kernel/0.2.3/darwin-arm64',
      target: 'darwin-arm64',
      phiVersion: '0.2.3'
    }
  })

  const packagedEnv = localKernelLaunchEnvironment(
    { isPackaged: true, resourcesPath: '/Applications/Phi.app/Contents/Resources' },
    ['/tmp/agent', '/tmp/sessions', '/tmp/agent'],
    { PATH: '/usr/bin', BUN_BE_BUN: '1' }
  )
  assert.equal('BUN_BE_BUN' in packagedEnv, false)
  assert.equal(packagedEnv[PHI_RESOURCES_PATH_ENV], '/Applications/Phi.app/Contents/Resources')
  assert.equal(packagedEnv.PHI_KERNEL_ADOPT_ROOTS, ['/tmp/agent', '/tmp/sessions'].join(delimiter))

  const devEnv = localKernelLaunchEnvironment(
    { isPackaged: false, resourcesPath: '/repo/resources' },
    ['/tmp/agent'],
    { PATH: '/usr/bin', BUN_BE_BUN: '1' }
  )
  assert.equal('BUN_BE_BUN' in devEnv, false)
  assert.equal(PHI_RESOURCES_PATH_ENV in devEnv, false)
  assert.equal(devEnv.PHI_KERNEL_ADOPT_ROOTS, '/tmp/agent')

  const launchers = createAppKernelSessionLaunchers(
    {
      agentDir: '/tmp/agent',
      runners: {},
      appPaths: () => ({
        appPath: '/repo',
        resourcesPath: '/repo/resources',
        isPackaged: false,
        version: '0.2.3'
      }),
      configuredRoot: () => '/tmp',
      loadAgents: async () => [],
      approval: {
        shouldGate: () => false,
        requestToolApproval: async () => ({ block: false }),
        onEvent: () => undefined
      }
    } as unknown as AppRemoteSessionRoutingOptions,
    {} as AppRemoteSessionRoutingDependencies
  )
  assert.equal(typeof launchers.launchLocal, 'function')
  assert.equal(typeof launchers.launchRemote, 'function')
  await launchers.close()
})
