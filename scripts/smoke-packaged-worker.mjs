#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Packaged-app worker smoke test (macOS, Linux, and Windows), headless. Run after packaging:
//   node scripts/smoke-packaged-worker.mjs --resources <app resources directory>
// e.g. dist/linux-unpacked/resources, dist/win-unpacked/resources, or
// dist/mac-arm64/Phi.app/Contents/Resources.
//
// A clean machine has no system bun, so this verifies the packaged phi-kernel hosts the
// OMP worker (`__phi_omp_worker`) on a clean PATH, checks that bundled bun and micromamba
// execute cleanly, and asserts that no duplicate `@oh-my-pi` runtime was unpacked under
// `app.asar.unpacked/node_modules`. HOME and the agent directory are temporary, so no user
// data is read or written.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { assertBundledWindowsRuntimes } from './build/after-pack.mjs'

export const OMP_WORKER_SELECTOR = '__phi_omp_worker'

const RESPONSE_TIMEOUT_MS = 90_000
const GRACEFUL_EXIT_TIMEOUT_MS = 1_500
const FORCE_KILL_TIMEOUT_MS = 1_000
const UNIX_CLEAN_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

export function bunFileName(platform = process.platform) {
  return platform === 'win32' ? 'bun.exe' : 'bun'
}

export function micromambaFileName(platform = process.platform) {
  return platform === 'win32' ? 'micromamba.exe' : 'micromamba'
}

export function kernelFileName(platform = process.platform) {
  return platform === 'win32' ? 'phi-kernel.exe' : 'phi-kernel'
}

export function cleanPath(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return UNIX_CLEAN_PATH
  const root = env.SystemRoot || 'C:\\Windows'
  return join(root, 'System32')
}

export function parseArgs(argv) {
  const args = { resources: undefined }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--resources') args.resources = resolve(argv[(i += 1)])
  }
  if (!args.resources) throw new Error('usage: smoke-packaged-worker.mjs --resources <dir>')
  return args
}

export function platformId(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`
}

export function requireFile(path, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`)
  return path
}

export function readPhiVersion(packageJsonUrl = new URL('../package.json', import.meta.url)) {
  const raw = JSON.parse(readFileSync(packageJsonUrl, 'utf8'))
  if (typeof raw?.version !== 'string' || raw.version.length === 0) {
    throw new Error('package.json does not declare a valid version')
  }
  return raw.version
}

export function findPackagedKernel(
  resources,
  phiVersion = readPhiVersion(),
  platform = process.platform,
  arch = process.arch
) {
  return requireFile(
    join(resources, 'kernel', phiVersion, platformId(platform, arch), kernelFileName(platform)),
    'packaged kernel'
  )
}

export function assertNoUnpackedOmpPackages(resources) {
  const forbidden = join(resources, 'app.asar.unpacked', 'node_modules', '@oh-my-pi')
  if (existsSync(forbidden)) {
    throw new Error(`unexpected unpacked @oh-my-pi runtime found: ${forbidden}`)
  }
}

export function buildSmokeWorkerEnv({
  resources,
  bunExecutable,
  home,
  agentDir,
  platform = process.platform,
  baseEnv = process.env
}) {
  const pathValue = `${resolve(bunExecutable, '..')}${delimiter}${cleanPath(platform, baseEnv)}`
  // The app adds the bundled bun's directory to the worker's PATH; nothing else.
  // Never pass BUN_BE_BUN so compiled phi-kernel enters its worker selector instead of Bun CLI.
  return {
    HOME: home,
    ...(platform === 'win32'
      ? {
          USERPROFILE: home,
          SystemRoot: baseEnv.SystemRoot || 'C:\\Windows',
          windir: baseEnv.windir || 'C:\\Windows',
          TEMP: baseEnv.TEMP || join(home, 'Temp'),
          TMP: baseEnv.TMP || join(home, 'Temp')
        }
      : {}),
    PATH: pathValue,
    PI_CODING_AGENT_DIR: agentDir,
    OMP_APP_NAME: 'Phi',
    PHI_RESOURCES_PATH: resources,
    LANG: 'C.UTF-8'
  }
}

function checkBundledBun(bun, env) {
  const result = spawnSync(bun, ['--version'], { env, encoding: 'utf8', timeout: 30_000 })
  if (result.status !== 0) {
    throw new Error(`bundled bun failed: ${result.stderr || result.error?.message}`)
  }
  console.log(`bun ${result.stdout.trim()}`)
}

function checkMicromamba(resources, env) {
  const micromamba = requireFile(
    join(resources, 'runtime', 'micromamba', platformId(), micromambaFileName()),
    'bundled micromamba'
  )
  const result = spawnSync(micromamba, ['--version'], { env, encoding: 'utf8', timeout: 30_000 })
  if (result.status !== 0) {
    throw new Error(`bundled micromamba failed: ${result.stderr || result.error?.message}`)
  }
  console.log(`micromamba ${result.stdout.trim()}`)
}

export function requestOnce(kernelExecutable, args, env, request, timeoutMs = RESPONSE_TIMEOUT_MS) {
  return new Promise((resolveResponse, reject) => {
    const sanitizedEnv = { ...env }
    delete sanitizedEnv.BUN_BE_BUN
    const child = spawn(kernelExecutable, args, {
      env: sanitizedEnv,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stderr = ''
    let failure
    let response
    let termTimer
    let killTimer
    let settled = false
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const cleanup = () => {
      clearTimeout(timer)
      if (termTimer) clearTimeout(termTimer)
      if (killTimer) clearTimeout(killTimer)
      lines.close()
    }
    const resolveOnce = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolveResponse(value)
    }
    const rejectOnce = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const timer = setTimeout(() => {
      failure ??= new Error(`worker did not exit within ${timeoutMs} ms\n${stderr}`)
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-8000)
    })
    child.on('error', (error) => {
      failure ??= error
      rejectOnce(failure)
    })
    child.stdin.on('error', (error) => {
      if (!response) failure ??= error
    })
    child.on('close', (code, signal) => {
      if (failure) rejectOnce(failure)
      else if (!response) {
        rejectOnce(new Error(`worker exited early (code ${code}, signal ${signal})\n${stderr}`))
      } else if (!response.ok)
        rejectOnce(new Error(`worker request failed: ${response.error}\n${stderr}`))
      else resolveOnce(response.result)
    })
    lines.on('line', (line) => {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        return
      }
      if (response || message?.id !== request.id) return
      response = message
      child.stdin.end()
      termTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM')
          killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          }, FORCE_KILL_TIMEOUT_MS)
        }
      }, GRACEFUL_EXIT_TIMEOUT_MS)
    })
    child.stdin.write(`${JSON.stringify(request)}\n`)
  })
}

async function main() {
  const { resources } = parseArgs(process.argv.slice(2))
  if (process.platform === 'win32') assertBundledWindowsRuntimes(resources)
  assertNoUnpackedOmpPackages(resources)
  const bun = requireFile(
    join(resources, 'runtime', 'bun', platformId(), bunFileName()),
    'bundled bun'
  )
  const phiVersion = readPhiVersion()
  const kernelExecutable = findPackagedKernel(resources, phiVersion)
  const home = mkdtempSync(join(tmpdir(), 'phi-packaged-worker-'))
  const agentDir = join(home, '.phi')
  const env = buildSmokeWorkerEnv({
    resources,
    bunExecutable: bun,
    home,
    agentDir
  })
  try {
    const system =
      process.platform === 'win32'
        ? { status: 1, stdout: '' }
        : spawnSync('sh', ['-c', 'command -v bun'], {
            env: { PATH: UNIX_CLEAN_PATH },
            encoding: 'utf8'
          })
    if (system.status === 0) {
      console.warn(
        `note: ${system.stdout.trim()} is on the clean PATH; the bundled bun is used anyway`
      )
    }
    checkBundledBun(bun, env)
    checkMicromamba(resources, env)
    const result = await requestOnce(kernelExecutable, [OMP_WORKER_SELECTOR], env, {
      id: 'packaged-smoke',
      method: 'settings.autoCompactionDefaults',
      params: { agentDir, cwd: home }
    })
    console.log(`OMP worker answered: ${JSON.stringify(result)}`)
    console.log('packaged worker smoke passed')
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
