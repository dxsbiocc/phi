#!/usr/bin/env bun

// Verifies the kernels of a finished package exactly as the app does at startup, because
// packaging steps such as signing can rewrite them after their manifest was written.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

import { launchLocalKernel } from '../src/main/agent/engine/kernel-client/local'
import {
  readKernelBuild,
  verifyKernelBuildFile
} from '../src/main/agent/engine/kernel-client/remote/artifact'
import {
  localKernelExecutableName,
  verifyLocalKernelPackage,
  type LocalKernelPackageTarget
} from '../src/main/agent/engine/kernel-client/local-package'
import {
  PHI_COMPILED_WORKER_SELECTORS,
  PHI_RESOURCES_PATH_ENV,
  stripBunBeBunEnv
} from '../src/shared/compiled-worker-selectors'

const BROKER_START_TIMEOUT_MS = 10_000
const OMP_WORKER_TIMEOUT_MS = 10_000
const OMP_WORKER_GRACEFUL_EXIT_MS = 1_500
const OMP_WORKER_TERM_WAIT_MS = 1_000
const OMP_WORKER_REQUEST_ID = 'release-check'

const REQUIRED_TARGETS: Partial<Record<NodeJS.Platform, readonly LocalKernelPackageTarget[]>> = {
  darwin: ['darwin-arm64', 'linux-x64'],
  linux: ['linux-x64'],
  win32: ['win32-x64']
}

export interface AssertHostsOmpWorkerOptions {
  readonly timeoutMs?: number
  readonly gracefulExitMs?: number
  readonly termWaitMs?: number
  readonly argsPrefix?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}

export async function checkReleaseKernels(options: {
  readonly resources: string
  readonly phiVersion: string
  readonly targets: readonly LocalKernelPackageTarget[]
}): Promise<void> {
  const root = join(resolve(options.resources), 'kernel', options.phiVersion)
  const found = await readdir(root)
  for (const target of options.targets) {
    if (!found.includes(target)) throw new Error(`Package has no ${target} kernel in ${root}.`)
    const directory = join(root, target)
    await verifyLocalKernelPackage({
      directory,
      target,
      phiVersion: options.phiVersion
    })
    if (target === 'linux-x64') {
      const remoteBuild = await readKernelBuild(directory)
      await verifyKernelBuildFile(remoteBuild, remoteBuild.kernel)
      await verifyKernelBuildFile(remoteBuild, remoteBuild.native)
    }
  }
}

async function waitForClose(closed: Promise<void>, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController()
  try {
    return await Promise.race([
      closed.then(() => true),
      delay(timeoutMs, false, { signal: controller.signal }).catch(() => false)
    ])
  } finally {
    controller.abort()
  }
}

/**
 * Starts the daemon broker the way OMP does, by re-entering the kernel. This also catches a kernel
 * the system refuses to run, which dies on a signal.
 */
async function assertHostsBroker(executable: string, home: string): Promise<void> {
  const { IpcConnection, ipcEndpoint } = await import('@oh-my-pi/pi-natives')
  const endpoint = ipcEndpoint(home, 'daemon')
  await writeFile(join(home, 'token'), `${randomBytes(32).toString('hex')}\n`, {
    mode: 0o600
  })
  const child = spawn(executable, ['__omp_worker_daemon'], {
    cwd: home,
    env: {
      ...stripBunBeBunEnv(process.env),
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: join(home, '.phi'),
      OMP_DAEMON_DIR: home
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true
  })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk}`.slice(-4000)
  })
  let spawnError: Error | undefined
  child.once('error', (error) => {
    spawnError = error
  })
  const closed = new Promise<void>((done) => {
    child.once('close', () => done())
    child.once('error', () => done())
  })
  try {
    const deadline = Date.now() + BROKER_START_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Packaged kernel could not host its broker: ${executable} ended on ${child.signalCode ?? child.exitCode}.\n${stderr}`
        )
      }
      const connection = await IpcConnection.connect(endpoint, {
        framing: 'lines',
        timeoutMs: 200
      }).catch(() => undefined)
      if (connection) {
        connection.destroy()
        return
      }
      await delay(100)
    }
    throw new Error(`Packaged kernel opened no broker: ${executable}.\n${stderr}`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
}

/**
 * Starts the desktop OMP worker selector (`__phi_omp_worker`) by re-entering the kernel, sends one
 * real JSON-line request, verifies a successful response, and shuts the child down cleanly.
 */
export async function assertHostsOmpWorker(
  executable: string,
  home: string,
  resources: string,
  options: AssertHostsOmpWorkerOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? OMP_WORKER_TIMEOUT_MS
  const gracefulExitMs = options.gracefulExitMs ?? OMP_WORKER_GRACEFUL_EXIT_MS
  const termWaitMs = options.termWaitMs ?? OMP_WORKER_TERM_WAIT_MS
  const agentDir = join(home, '.phi')
  const child = spawn(
    executable,
    [...(options.argsPrefix ?? []), PHI_COMPILED_WORKER_SELECTORS.ompWorker],
    {
      cwd: home,
      env: {
        ...stripBunBeBunEnv(options.env ?? process.env),
        HOME: home,
        USERPROFILE: home,
        PI_CODING_AGENT_DIR: agentDir,
        OMP_APP_NAME: 'Phi',
        [PHI_RESOURCES_PATH_ENV]: resources
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    }
  )
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk}`.slice(-4000)
  })
  child.stdin.on('error', () => undefined)
  const closed = new Promise<void>((done) => {
    child.once('close', () => done())
    child.once('error', () => done())
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  try {
    await new Promise<void>((resolveResponse, rejectResponse) => {
      let settled = false
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) rejectResponse(error)
        else resolveResponse()
      }
      const timer = setTimeout(() => {
        finish(
          new Error(
            `Packaged kernel OMP worker timed out after ${timeoutMs} ms: ${executable}.\n${stderr}`
          )
        )
      }, timeoutMs)

      child.once('error', (error) => finish(error))
      child.once('close', (code, signal) => {
        finish(
          new Error(
            `Packaged kernel OMP worker exited early (${signal ?? code}): ${executable}.\n${stderr}`
          )
        )
      })
      lines.on('line', (line) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        const message = parsed as Record<string, unknown>
        if (message.id !== OMP_WORKER_REQUEST_ID) return
        if (message.ok === true && 'result' in message && message.result !== undefined) {
          finish()
          return
        }
        const reason = typeof message.error === 'string' ? message.error : line
        finish(new Error(`Packaged kernel OMP worker failed: ${reason}\n${stderr}`))
      })

      const request = {
        id: OMP_WORKER_REQUEST_ID,
        method: 'settings.autoCompactionDefaults',
        params: { agentDir, cwd: home }
      }
      child.stdin.write(`${JSON.stringify(request)}\n`)
    })
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      const exitedGracefully = await waitForClose(closed, gracefulExitMs)
      if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        const exitedAfterTerm = await waitForClose(closed, termWaitMs)
        if (!exitedAfterTerm && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }
      }
    }
    await closed
  }
}

async function checkNativeKernel(
  directory: string,
  target: LocalKernelPackageTarget,
  phiVersion: string,
  resources: string
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'phi-release-'))
  try {
    const launched = await launchLocalKernel({
      package: { directory, target, phiVersion },
      cwd: directory,
      agentDir: join(home, '.phi'),
      home,
      onDiagnostic: (line) => process.stderr.write(line)
    })
    const closed = await launched.close()
    if (closed.code !== 0 || closed.signal !== null) {
      throw new Error(`Packaged kernel failed to exit cleanly: ${closed.signal ?? closed.code}.`)
    }
    if (launched.greeting.kernel.version !== phiVersion) {
      throw new Error(`Packaged kernel greeted as Phi ${launched.greeting.kernel.version}.`)
    }
    const executable = join(directory, localKernelExecutableName(target))
    await assertHostsBroker(executable, home)
    await assertHostsOmpWorker(executable, home, resources)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

async function main(): Promise<void> {
  const flag = process.argv.indexOf('--resources')
  const resources = flag === -1 ? undefined : process.argv[flag + 1]
  if (!resources) throw new Error('Usage: check-release-kernel.ts --resources <dir>')
  const targets = REQUIRED_TARGETS[process.platform]
  if (!targets) throw new Error(`No release kernel is defined for ${process.platform}.`)
  const { version: phiVersion } = JSON.parse(await readFile('package.json', 'utf8')) as {
    version: string
  }
  const resolvedResources = resolve(resources)
  await checkReleaseKernels({ resources: resolvedResources, phiVersion, targets })
  await checkNativeKernel(
    join(resolvedResources, 'kernel', phiVersion, targets[0]),
    targets[0],
    phiVersion,
    resolvedResources
  )
  process.stdout.write(`Packaged kernels verified: ${targets.join(', ')}\n`)
}

if (import.meta.main) await main()
