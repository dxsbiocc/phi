import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { assertHostsOmpWorker } from '../scripts/check-release-kernel'
import {
  assertNoUnpackedOmpPackages,
  buildSmokeWorkerEnv,
  findPackagedKernel,
  kernelFileName,
  OMP_WORKER_SELECTOR,
  platformId,
  readPhiVersion,
  requestOnce
} from '../scripts/smoke-packaged-worker.mjs'
import { buildTerminalEnv } from '../src/main/terminal/terminal-env'
import {
  TerminalHost,
  type TerminalChildSpawner,
  type TerminalHostEvent
} from '../src/main/terminal/terminal-host'
import {
  PHI_COMPILED_WORKER_SELECTORS,
  PHI_RESOURCES_PATH_ENV,
  stripBunBeBunEnv
} from '../src/shared/compiled-worker-selectors'
import { TERMINAL_CREDIT_WINDOW_BYTES } from '../src/shared/terminalTypes'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const smokeScriptPath = path.join(repoRoot, 'scripts', 'smoke-packaged-worker.mjs')
const compiledKernelExecutable = process.env.PHI_COMPILED_KERNEL_EXECUTABLE?.trim() || undefined

interface IsolatedKernelLayout {
  readonly root: string
  readonly runDir: string
  readonly executable: string
  readonly home: string
  readonly agentDir: string
  readonly resourcesDir: string
  readonly tempDir: string
  readonly env: NodeJS.ProcessEnv
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out`)
    await delay(10)
  }
}

function minimalSystemPath(): string {
  if (process.platform !== 'win32') return '/usr/bin:/bin:/usr/sbin:/sbin'
  const root = process.env.SystemRoot || 'C:\\Windows'
  return path.join(root, 'System32')
}

function prepareIsolatedKernelLayout(
  t: TestContext,
  sourceExecutablePath: string
): IsolatedKernelLayout {
  const resolvedSource = realpathSync(path.resolve(sourceExecutablePath))
  assert.equal(
    existsSync(resolvedSource),
    true,
    `compiled kernel executable not found: ${resolvedSource}`
  )
  const sourceDir = path.dirname(resolvedSource)
  const nativeFiles = readdirSync(sourceDir)
    .filter((entry) => entry.startsWith('pi_natives.') && entry.endsWith('.node'))
    .sort()
  assert.ok(
    nativeFiles.length > 0,
    `expected at least one sibling pi_natives.*.node next to ${resolvedSource}`
  )

  const root = mkdtempSync(path.join(tmpdir(), 'phi-compiled-desktop-workers-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }))

  const runDir = path.join(root, 'isolated')
  const home = path.join(root, 'home')
  const agentDir = path.join(home, '.phi')
  const resourcesDir = path.join(root, 'resources')
  const tempDir = path.join(root, 'tmp')
  for (const directory of [runDir, home, agentDir, resourcesDir, tempDir]) {
    mkdirSync(directory, { recursive: true })
  }

  const executableName = path.basename(resolvedSource)
  const executable = path.join(runDir, executableName)
  copyFileSync(resolvedSource, executable)
  if (process.platform !== 'win32') chmodSync(executable, 0o755)
  for (const nativeFile of nativeFiles) {
    copyFileSync(path.join(sourceDir, nativeFile), path.join(runDir, nativeFile))
  }

  const expectedEntries = [executableName, ...nativeFiles].sort()
  assert.deepEqual(
    readdirSync(runDir).sort(),
    expectedEntries,
    'isolated runtime must contain only phi-kernel and sibling pi_natives.*.node'
  )
  assert.equal(
    existsSync(path.join(runDir, 'node_modules')),
    false,
    'isolated runtime must have zero node_modules alongside phi-kernel'
  )
  assert.equal(
    existsSync(path.join(root, 'node_modules')),
    false,
    'isolated suite root must have zero node_modules'
  )

  const env: NodeJS.ProcessEnv = stripBunBeBunEnv({
    PATH: minimalSystemPath(),
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tempDir,
    TMP: tempDir,
    TEMP: tempDir,
    ...(process.platform === 'win32'
      ? {
          SystemRoot: process.env.SystemRoot || 'C:\\Windows',
          windir: process.env.windir || 'C:\\Windows'
        }
      : {}),
    PI_CODING_AGENT_DIR: agentDir,
    OMP_APP_NAME: 'Phi',
    [PHI_RESOURCES_PATH_ENV]: resourcesDir,
    LANG: 'C.UTF-8'
  })

  return { root, runDir, executable, home, agentDir, resourcesDir, tempDir, env }
}

function runMemoryWorkerWithInvalidPayload(
  executable: string,
  env: NodeJS.ProcessEnv,
  cwd: string
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolveResult, rejectResult) => {
    const child = spawn(executable, [PHI_COMPILED_WORKER_SELECTORS.memoryWorker], {
      cwd,
      env: stripBunBeBunEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      rejectResult(new Error(`memory worker timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    }, 15_000)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.stdin.on('error', () => undefined)
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectResult(error)
    })
    child.once('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveResult({ code, signal, stdout, stderr })
    })

    // Do not close stdin before the worker replies: desktop-project-memory-sdk-worker exits(70)
    // immediately on stdin end, whereas an invalid JSON line replies with MEMORY_PIPELINE_FAILED.
    child.stdin.write('{not-valid-json\n')
  })
}

test('smoke-packaged-worker.mjs parses and loads in plain Node ESM with zero TypeScript imports', () => {
  const syntaxCheck = spawnSync(process.execPath, ['--check', smokeScriptPath], {
    encoding: 'utf8'
  })
  assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr)

  const source = readFileSync(smokeScriptPath, 'utf8')
  assert.doesNotMatch(source, /omp-worker-closure/u)
  assert.doesNotMatch(source, /['"][^'"]+\.ts['"]/u)

  const scriptUrl = pathToFileURL(smokeScriptPath).href
  const plainNodeLoad = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const mod = await import(${JSON.stringify(scriptUrl)}); console.log(JSON.stringify({ selector: mod.OMP_WORKER_SELECTOR, version: mod.readPhiVersion() }));`
    ],
    { encoding: 'utf8' }
  )
  assert.equal(plainNodeLoad.status, 0, plainNodeLoad.stderr)
  const loaded = JSON.parse(plainNodeLoad.stdout.trim()) as { selector: string; version: string }
  assert.equal(loaded.selector, PHI_COMPILED_WORKER_SELECTORS.ompWorker)
  assert.equal(loaded.selector, OMP_WORKER_SELECTOR)
  assert.equal(loaded.version, readPhiVersion())
})

test('smoke-packaged-worker.mjs locates packaged kernel, guards against unpacked OMP, and strips BUN_BE_BUN', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-smoke-worker-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const resources = path.join(root, 'resources')
  const phiVersion = readPhiVersion()
  const pkgJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    version: string
  }
  assert.equal(phiVersion, pkgJson.version)
  assert.equal(kernelFileName('win32'), 'phi-kernel.exe')
  assert.equal(kernelFileName('darwin'), 'phi-kernel')
  assert.equal(kernelFileName('linux'), 'phi-kernel')

  assert.throws(() => findPackagedKernel(resources, phiVersion), /packaged kernel is missing/)

  const kernelDir = path.join(resources, 'kernel', phiVersion, platformId())
  mkdirSync(kernelDir, { recursive: true })
  const expectedKernel = path.join(kernelDir, kernelFileName())
  writeFileSync(expectedKernel, 'binary')
  assert.equal(findPackagedKernel(resources, phiVersion), expectedKernel)

  assert.doesNotThrow(() => assertNoUnpackedOmpPackages(resources))
  const unpackedOmp = path.join(resources, 'app.asar.unpacked', 'node_modules', '@oh-my-pi')
  mkdirSync(unpackedOmp, { recursive: true })
  assert.throws(
    () => assertNoUnpackedOmpPackages(resources),
    /unexpected unpacked @oh-my-pi runtime found/
  )

  const home = path.join(root, 'home')
  const agentDir = path.join(home, '.phi')
  const bunExecutable = path.join(resources, 'runtime', 'bun', platformId(), 'bun')
  const smokeEnv = buildSmokeWorkerEnv({
    resources,
    bunExecutable,
    home,
    agentDir,
    baseEnv: { ...process.env, BUN_BE_BUN: '1' }
  })
  assert.equal(smokeEnv[PHI_RESOURCES_PATH_ENV], resources)
  assert.equal('BUN_BE_BUN' in smokeEnv, false)
  assert.ok(smokeEnv.PATH.startsWith(`${path.dirname(bunExecutable)}${path.delimiter}`))

  const mockWorker = path.join(root, 'mock-omp-worker.mjs')
  writeFileSync(
    mockWorker,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.once('close', () => process.exit(0))
rl.on('line', (line) => {
  const req = JSON.parse(line)
  process.stdout.write(
    JSON.stringify({
      id: req.id,
      ok: true,
      result: {
        selector: process.argv[2],
        method: req.method,
        resourcesPath: process.env.${PHI_RESOURCES_PATH_ENV},
        hasBunBeBun: 'BUN_BE_BUN' in process.env
      }
    }) + '\\n'
  )
})
`,
    'utf8'
  )

  const response = (await requestOnce(
    process.execPath,
    [mockWorker, OMP_WORKER_SELECTOR],
    { ...smokeEnv, BUN_BE_BUN: '1' },
    {
      id: 'packaged-smoke',
      method: 'settings.autoCompactionDefaults',
      params: { agentDir, cwd: home }
    },
    5_000
  )) as {
    selector: string
    method: string
    resourcesPath: string
    hasBunBeBun: boolean
  }
  assert.deepEqual(response, {
    selector: PHI_COMPILED_WORKER_SELECTORS.ompWorker,
    method: 'settings.autoCompactionDefaults',
    resourcesPath: resources,
    hasBunBeBun: false
  })
})

test('check-release-kernel assertHostsOmpWorker handles fake compiled worker protocol cleanly', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-release-worker-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const resources = path.join(root, 'resources')
  mkdirSync(home, { recursive: true })
  mkdirSync(resources, { recursive: true })

  const mockKernel = path.join(root, 'fake-phi-kernel.mjs')
  writeFileSync(
    mockKernel,
    `
import { createInterface } from 'node:readline'
if (process.argv[2] !== ${JSON.stringify(PHI_COMPILED_WORKER_SELECTORS.ompWorker)}) {
  process.stderr.write('unexpected selector: ' + String(process.argv[2]))
  process.exit(2)
}
if ('BUN_BE_BUN' in process.env) {
  process.stderr.write('BUN_BE_BUN leaked into worker environment')
  process.exit(3)
}
const rl = createInterface({ input: process.stdin })
rl.once('close', () => process.exit(0))
rl.on('line', (line) => {
  const req = JSON.parse(line)
  if (req.method !== 'settings.autoCompactionDefaults') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: 'unexpected method' }) + '\\n')
    return
  }
  process.stdout.write(
    JSON.stringify({
      id: req.id,
      ok: true,
      result: { enabled: true, reserveTokens: 16384 }
    }) + '\\n'
  )
})
`,
    'utf8'
  )

  await assertHostsOmpWorker(process.execPath, home, resources, {
    argsPrefix: [mockKernel],
    env: { ...process.env, BUN_BE_BUN: '1' }
  })
})

test(
  'compiled phi-kernel runs __phi_omp_worker and strips BUN_BE_BUN=1 without node_modules',
  {
    timeout: 30_000,
    skip: !compiledKernelExecutable
  },
  async (t) => {
    const layout = prepareIsolatedKernelLayout(t, compiledKernelExecutable!)

    const result = await requestOnce(
      layout.executable,
      [PHI_COMPILED_WORKER_SELECTORS.ompWorker],
      { ...layout.env, BUN_BE_BUN: '1' },
      {
        id: 'compiled-omp-smoke',
        method: 'settings.autoCompactionDefaults',
        params: { agentDir: layout.agentDir, cwd: layout.home }
      },
      20_000
    )
    assert.ok(
      result && typeof result === 'object' && !Array.isArray(result),
      `expected object result from __phi_omp_worker, got: ${JSON.stringify(result)}`
    )

    await assertHostsOmpWorker(layout.executable, layout.home, layout.resourcesDir, {
      env: { ...layout.env, BUN_BE_BUN: '1' },
      timeoutMs: 20_000
    })
  }
)

test(
  'compiled phi-kernel runs __phi_memory_worker and reports MEMORY_PIPELINE_FAILED on invalid JSON without node_modules',
  {
    timeout: 30_000,
    skip: !compiledKernelExecutable
  },
  async (t) => {
    const layout = prepareIsolatedKernelLayout(t, compiledKernelExecutable!)
    const outcome = await runMemoryWorkerWithInvalidPayload(
      layout.executable,
      { ...layout.env, BUN_BE_BUN: '1' },
      layout.home
    )
    assert.equal(
      outcome.code,
      1,
      `expected exit code 1, got code=${outcome.code} signal=${outcome.signal}\nstdout=${outcome.stdout}\nstderr=${outcome.stderr}`
    )
    const lines = outcome.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    assert.ok(lines.length > 0, `expected JSON line on stdout; stderr:\n${outcome.stderr}`)
    const payload = JSON.parse(lines.at(-1)!) as { ok?: unknown; code?: unknown }
    assert.deepEqual(payload, { ok: false, code: 'MEMORY_PIPELINE_FAILED' })
  }
)

test(
  'compiled phi-kernel runs __phi_terminal_worker and __phi_terminal_supervisor over a real PTY without node_modules',
  {
    timeout: 30_000,
    skip: !compiledKernelExecutable || process.platform === 'win32'
  },
  async (t) => {
    const layout = prepareIsolatedKernelLayout(t, compiledKernelExecutable!)
    const children: ChildProcessWithoutNullStreams[] = []
    const spawnCompiledChild: TerminalChildSpawner = (selector) => {
      const child = spawn(layout.executable, [selector], {
        cwd: layout.home,
        env: stripBunBeBunEnv({ ...layout.env, BUN_BE_BUN: '1' }),
        stdio: ['pipe', 'pipe', 'pipe']
      })
      children.push(child)
      return child
    }

    const host = new TerminalHost({
      spawnWorker: spawnCompiledChild,
      spawnSupervisor: spawnCompiledChild,
      workerPath: PHI_COMPILED_WORKER_SELECTORS.terminalWorker,
      supervisorPath: PHI_COMPILED_WORKER_SELECTORS.terminalSupervisor
    })

    const terminalId = 'compiled_kernel_pty_smoke'
    let output = ''
    const stopListening = host.subscribe((event: TerminalHostEvent) => {
      if (event.type === 'data' && event.terminalId === terminalId) output += event.data
    })

    try {
      const started = await host.createTerminal({
        terminalId,
        application: '/bin/sh',
        args: [],
        cwd: layout.home,
        env: buildTerminalEnv(layout.env),
        cols: 80,
        rows: 24
      })
      assert.ok(started.pid > 0, 'expected positive PTY shell PID')
      await host.credit(terminalId, TERMINAL_CREDIT_WINDOW_BYTES)

      // Split the token in the command so only actual shell execution prints PHI_COMPILED_PTY_OK.
      await host.input(terminalId, "echo PHI_COMPILED''_PTY_OK\n")
      await waitFor(() => output.includes('PHI_COMPILED_PTY_OK'), 'compiled PTY echo')

      await host.resize(terminalId, 113, 37)
      await host.input(terminalId, "printf 'PHI_SIZE:'; stty size\n")
      await waitFor(() => output.includes('PHI_SIZE:37 113'), 'compiled PTY resize')

      await host.close(terminalId, 'user')
    } finally {
      stopListening()
      await host.dispose()
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null && !child.killed) {
          child.kill('SIGKILL')
        }
      }
    }
  }
)
