import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { assertHostsOmpWorker, checkReleaseKernels } from '../scripts/check-release-kernel'
import {
  PHI_COMPILED_WORKER_SELECTORS,
  PHI_RESOURCES_PATH_ENV
} from '../src/shared/compiled-worker-selectors'

const sha256 = (content: string): string => createHash('sha256').update(content).digest('hex')

function packagedKernel(t: TestContext): { resources: string; kernel: string } {
  const resources = mkdtempSync(join(tmpdir(), 'phi-release-kernel-'))
  t.after(() => rmSync(resources, { recursive: true, force: true }))
  const directory = join(resources, 'kernel', '0.1.0', 'darwin-arm64')
  mkdirSync(directory, { recursive: true })
  const contents = { 'phi-kernel': 'kernel bytes\n', 'pi_natives.darwin-arm64.node': 'native\n' }
  writeFileSync(join(directory, 'phi-kernel'), contents['phi-kernel'], { mode: 0o700 })
  writeFileSync(
    join(directory, 'pi_natives.darwin-arm64.node'),
    contents['pi_natives.darwin-arm64.node']
  )
  writeFileSync(
    join(directory, 'manifest.json'),
    JSON.stringify({
      phiVersion: '0.1.0',
      ompVersion: '19.7.1',
      nativeVersion: '19.7.1',
      bunVersion: '1.3.14',
      target: 'darwin-arm64',
      files: Object.entries(contents).map(([name, content]) => ({
        name,
        role: name === 'phi-kernel' ? 'kernel' : 'native',
        sha256: sha256(content),
        size: Buffer.byteLength(content)
      }))
    })
  )
  return { resources, kernel: join(directory, 'phi-kernel') }
}

function writeMockWorkerScript(
  t: TestContext,
  body: string
): {
  dir: string
  home: string
  resources: string
  scriptPath: string
} {
  const dir = mkdtempSync(join(tmpdir(), 'phi-release-omp-worker-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, 'home')
  const resources = join(dir, 'resources')
  mkdirSync(home, { recursive: true })
  mkdirSync(resources, { recursive: true })
  const scriptPath = join(dir, 'mock-kernel.mjs')
  writeFileSync(scriptPath, body, 'utf8')
  return { dir, home, resources, scriptPath }
}

test('a package whose kernels match their manifest passes', async (t) => {
  const { resources } = packagedKernel(t)
  await checkReleaseKernels({ resources, phiVersion: '0.1.0', targets: ['darwin-arm64'] })
})

test('a kernel rewritten after its manifest, as signing does, fails', async (t) => {
  const { resources, kernel } = packagedKernel(t)
  appendFileSync(kernel, 'signature\n')
  await assert.rejects(
    checkReleaseKernels({ resources, phiVersion: '0.1.0', targets: ['darwin-arm64'] }),
    /failed verification: phi-kernel/
  )
})

test('a package missing a required kernel fails', async (t) => {
  const { resources } = packagedKernel(t)
  await assert.rejects(
    checkReleaseKernels({ resources, phiVersion: '0.1.0', targets: ['darwin-arm64', 'linux-x64'] }),
    /no linux-x64 kernel/
  )
})

test('checkReleaseKernels validates linux-x64 through both local package and remote deployment readers', async (t) => {
  const { resources } = packagedKernel(t)
  const linuxDir = join(resources, 'kernel', '0.1.0', 'linux-x64')
  mkdirSync(linuxDir, { recursive: true })
  const contents = {
    'phi-kernel': 'linux kernel\n',
    'pi_natives.linux-x64.node': 'linux native\n'
  }
  writeFileSync(join(linuxDir, 'phi-kernel'), contents['phi-kernel'], { mode: 0o700 })
  writeFileSync(join(linuxDir, 'pi_natives.linux-x64.node'), contents['pi_natives.linux-x64.node'])
  writeFileSync(
    join(linuxDir, 'manifest.json'),
    JSON.stringify({
      phiVersion: '0.1.0',
      ompVersion: '19.7.1',
      nativeVersion: '19.7.1',
      bunVersion: '1.4.5',
      target: 'linux-x64',
      files: Object.entries(contents).map(([name, content]) => ({
        name,
        role: name === 'phi-kernel' ? 'kernel' : 'native',
        sha256: sha256(content),
        size: Buffer.byteLength(content)
      }))
    })
  )
  await checkReleaseKernels({
    resources,
    phiVersion: '0.1.0',
    targets: ['darwin-arm64', 'linux-x64']
  })
})

test('assertHostsOmpWorker verifies selector, stripped BUN_BE_BUN, request framing, and graceful exit', async (t) => {
  const { dir, home, resources, scriptPath } = writeMockWorkerScript(
    t,
    `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const capturePath = process.env.PHI_TEST_CAPTURE_PATH
const input = createInterface({ input: process.stdin })
input.once('close', () => process.exit(0))
input.on('line', (line) => {
  const request = JSON.parse(line)
  writeFileSync(
    capturePath,
    JSON.stringify({
      selector: process.argv[2],
      request,
      home: process.env.HOME,
      userProfile: process.env.USERPROFILE,
      agentDir: process.env.PI_CODING_AGENT_DIR,
      appName: process.env.OMP_APP_NAME,
      resourcesPath: process.env.${PHI_RESOURCES_PATH_ENV},
      hasBunBeBun: 'BUN_BE_BUN' in process.env
    })
  )
  process.stdout.write('not-json diagnostic line\\n')
  process.stdout.write(JSON.stringify({ id: 'other-id', ok: true, result: {} }) + '\\n')
  process.stdout.write(JSON.stringify({ id: request.id, ok: true, result: { enabled: true } }) + '\\n')
})
`
  )
  const capturePath = join(dir, 'captured.json')
  await assertHostsOmpWorker(process.execPath, home, resources, {
    argsPrefix: [scriptPath],
    env: {
      ...process.env,
      BUN_BE_BUN: '1',
      PHI_TEST_CAPTURE_PATH: capturePath
    }
  })

  const captured = JSON.parse(readFileSync(capturePath, 'utf8')) as {
    selector: string
    request: { id: string; method: string; params: { agentDir: string; cwd: string } }
    home: string
    userProfile: string
    agentDir: string
    appName: string
    resourcesPath: string
    hasBunBeBun: boolean
  }
  assert.equal(captured.selector, PHI_COMPILED_WORKER_SELECTORS.ompWorker)
  assert.deepEqual(captured.request, {
    id: 'release-check',
    method: 'settings.autoCompactionDefaults',
    params: { agentDir: join(home, '.phi'), cwd: home }
  })
  assert.equal(captured.home, home)
  assert.equal(captured.userProfile, home)
  assert.equal(captured.agentDir, join(home, '.phi'))
  assert.equal(captured.appName, 'Phi')
  assert.equal(captured.resourcesPath, resources)
  assert.equal(captured.hasBunBeBun, false)
})

test('assertHostsOmpWorker rejects when the OMP worker returns an error response', async (t) => {
  const { home, resources, scriptPath } = writeMockWorkerScript(
    t,
    `
import { createInterface } from 'node:readline'
const input = createInterface({ input: process.stdin })
input.once('close', () => process.exit(0))
input.on('line', (line) => {
  const request = JSON.parse(line)
  process.stdout.write(JSON.stringify({ id: request.id, ok: false, error: 'broken config' }) + '\\n')
})
`
  )
  await assert.rejects(
    assertHostsOmpWorker(process.execPath, home, resources, { argsPrefix: [scriptPath] }),
    /Packaged kernel OMP worker failed: broken config/
  )
})

test('assertHostsOmpWorker rejects when the OMP worker exits early without replying', async (t) => {
  const { home, resources, scriptPath } = writeMockWorkerScript(
    t,
    `
process.stderr.write('simulated crash\\n')
process.exit(42)
`
  )
  await assert.rejects(
    assertHostsOmpWorker(process.execPath, home, resources, { argsPrefix: [scriptPath] }),
    /Packaged kernel OMP worker exited early \(42\).*simulated crash/s
  )
})

test('assertHostsOmpWorker times out and kills an unresponsive worker cleanly', async (t) => {
  const { home, resources, scriptPath } = writeMockWorkerScript(
    t,
    `
process.on('SIGTERM', () => {})
setInterval(() => {}, 10_000)
`
  )
  await assert.rejects(
    assertHostsOmpWorker(process.execPath, home, resources, {
      argsPrefix: [scriptPath],
      timeoutMs: 200,
      gracefulExitMs: 100,
      termWaitMs: 100
    }),
    /Packaged kernel OMP worker timed out after 200 ms/
  )
})
