import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ManagedEnvShimController,
  buildPosixShimScript,
  buildWindowsShimScript,
  installProcessOwnershipToolWrapper,
  stripLeadingBashOwnershipHeaders
} from '../src/main/agent/engine/phi-extension'

function writeExecutable(filePath: string, body: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, body, 'utf8')
  chmodSync(filePath, 0o755)
}

function projectOwner(cwd: string): string {
  return `p${createHash('sha256').update(realpathSync(cwd)).digest('hex').slice(0, 10)}`
}

test('ManagedEnvShimController routes python3 + Rscript + host CLI in one bash call with env isolation, compute-var preservation, nested calls, bypass, and hot-switching', (t) => {
  if (process.platform === 'win32') return

  const root = mkdtempSync(join(tmpdir(), 'phi-shim-test-'))
  const projectDir = join(root, 'project')
  const agentDir = join(root, 'agent')
  const runtimeRoot = join(agentDir, 'runtime')
  const hostBinDir = join(root, 'host-bin')
  const pyPrefix = join(runtimeRoot, 'envs', 'phi-python-base')
  const pyProjectPrefix = join(runtimeRoot, 'envs', 'phi-python-x1')
  const rPrefix = join(runtimeRoot, 'envs', 'phi-r-base')
  const shimRootDir = join(root, 'shims')

  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(runtimeRoot, 'state'), { recursive: true })
  mkdirSync(hostBinDir, { recursive: true })

  // Mock host python3 (to verify bypass falls back cleanly without recursion)
  writeExecutable(join(hostBinDir, 'python3'), '#!/bin/sh\necho "HOST_PYTHON"\n')

  // Mock managed phi-python (also invokes Rscript to test nested cross-ecosystem isolation!)
  writeExecutable(
    join(pyPrefix, 'bin', 'python3'),
    [
      '#!/bin/sh',
      'echo "PY=base|CONDA=$CONDA_PREFIX|PYPATH=$PYTHONPATH|NOUSER=$PYTHONNOUSERSITE|DYLD=$DYLD_LIBRARY_PATH|CUDA=$CUDA_VISIBLE_DEVICES|SLURM=$SLURM_JOB_ID|OMP=$OMP_NUM_THREADS"',
      'if [ "$1" = "--call-r" ]; then',
      '  Rscript --from-py',
      'fi'
    ].join('\n') + '\n'
  )

  // Mock project-upgraded phi-python-x1
  writeExecutable(
    join(pyProjectPrefix, 'bin', 'python3'),
    '#!/bin/sh\necho "PY=project-x1|CONDA=$CONDA_PREFIX"\n'
  )

  // Mock managed phi-r
  writeExecutable(
    join(rPrefix, 'bin', 'Rscript'),
    [
      '#!/bin/sh',
      'case ":$PATH:" in *:"' + join(pyPrefix, 'bin') + '":*) LEAK=YES ;; *) LEAK=NO ;; esac',
      'echo "R=base|CONDA=$CONDA_PREFIX|RLIBS=$R_LIBS_USER|PYLEAK=$LEAK|CUDA=$CUDA_VISIBLE_DEVICES|ARG=$1"'
    ].join('\n') + '\n'
  )

  const indexFile = join(runtimeRoot, 'state', 'environments.json')
  writeFileSync(
    indexFile,
    JSON.stringify(
      {
        version: 1,
        environments: {
          'phi-python-base': {
            name: 'phi-python',
            kind: 'base',
            platform: 'darwin-arm64',
            prefix: pyPrefix,
            status: 'ready',
            lockSha256: 'aaa',
            referrers: [],
            updatedAt: '2026-12-10T00:00:00.000Z'
          },
          'phi-r-base': {
            name: 'phi-r',
            kind: 'base',
            platform: 'darwin-arm64',
            prefix: rPrefix,
            status: 'ready',
            lockSha256: 'bbb',
            referrers: [],
            updatedAt: '2026-12-10T00:00:00.000Z'
          }
        }
      },
      null,
      2
    ),
    'utf8'
  )

  const controller = new ManagedEnvShimController({
    sessionId: 'sess-shim-1',
    cwd: projectDir,
    agentDir,
    shimRootDir
  })
  t.after(() => {
    controller.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  // Wrap a mock bash tool using installProcessOwnershipToolWrapper
  let capturedCommand = ''
  const fakeBash = {
    name: 'bash',
    execute: (_id: string, args: { command: string }) => {
      capturedCommand = args.command
      return 'ok'
    }
  }
  installProcessOwnershipToolWrapper(
    { getToolByName: (name) => (name === 'bash' ? fakeBash : undefined) },
    { sessionId: 'sess-shim-1' },
    { managedShimDir: () => controller.sync().shimDir }
  )

  fakeBash.execute('tc-1', { command: 'python3 --call-r && uname -s' })
  assert.ok(capturedCommand.includes(controller.sync().shimDir!))

  const env = {
    ...process.env,
    PATH: `${hostBinDir}:/usr/bin:/bin`,
    PYTHONPATH: '/evil/host/python',
    R_LIBS_USER: '/evil/host/rlibs',
    DYLD_LIBRARY_PATH: '/evil/host/dyld',
    CUDA_VISIBLE_DEVICES: '0,1',
    SLURM_JOB_ID: '98765',
    OMP_NUM_THREADS: '4'
  }
  const out = execFileSync('/bin/sh', ['-c', capturedCommand], { env, encoding: 'utf8' })
  assert.match(
    out,
    new RegExp(
      `PY=base\\|CONDA=${pyPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\|PYPATH=\\|NOUSER=1\\|DYLD=\\|CUDA=0,1\\|SLURM=98765\\|OMP=4`
    )
  )
  assert.match(
    out,
    new RegExp(
      `R=base\\|CONDA=${rPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\|RLIBS=\\|PYLEAK=NO\\|CUDA=0,1\\|ARG=--from-py`
    )
  )

  // Explicit bypass falls back cleanly to host python3 without recursion.
  const bypassOut = execFileSync('/bin/sh', ['-c', capturedCommand], {
    env: { ...env, PHI_BYPASS_MANAGED_SHIMS: '1' },
    encoding: 'utf8'
  })
  assert.match(bypassOut, /HOST_PYTHON/)

  // Hot-switch: simulate env_request creating project env phi-python-x1 + override.
  mkdirSync(join(projectDir, '.phi'), { recursive: true })
  writeFileSync(
    join(projectDir, '.phi', 'environments.json'),
    JSON.stringify({ version: 1, overrides: { 'phi-python': 'project:phi-python-x1' } }),
    'utf8'
  )
  writeFileSync(
    indexFile,
    JSON.stringify({
      version: 1,
      environments: {
        'phi-python-base': {
          name: 'phi-python',
          kind: 'base',
          platform: 'darwin-arm64',
          prefix: pyPrefix,
          status: 'ready',
          lockSha256: 'aaa',
          referrers: [],
          updatedAt: '2026-12-10T00:00:00.000Z'
        },
        'phi-python-x1': {
          name: 'phi-python-x1',
          kind: 'project',
          platform: 'darwin-arm64',
          prefix: pyProjectPrefix,
          status: 'ready',
          lockSha256: 'ccc',
          referrers: [projectOwner(projectDir)],
          updatedAt: '2026-12-10T01:00:00.000Z'
        }
      }
    }),
    'utf8'
  )

  fakeBash.execute('tc-2', { command: 'python3' })
  const hotOut = execFileSync('/bin/sh', ['-c', capturedCommand], { env, encoding: 'utf8' })
  assert.match(hotOut, /PY=project-x1/)

  // Prompt block reflects project-managed python and host-fallback R (since phi-r was removed).
  const promptBlock = controller.formatPromptBlock()
  assert.match(promptBlock, /<phi_runtime_environments>/)
  assert.match(promptBlock, /python3 -> project managed \(phi-python-x1\)/)
  assert.match(promptBlock, /Rscript -> host \(managed phi-r not installed\)/)
  // Stale Rscript shim must have been removed on sync.
  assert.equal(existsSync(join(controller.sync().shimDir!, 'Rscript')), false)

  // Dispose removes shim directory completely.
  const dirBeforeDispose = controller.sync().shimDir!
  controller.dispose()
  assert.equal(existsSync(dirBeforeDispose), false)
})

test('buildWindowsShimScript emits valid cmd wrapper with env sanitization and bypass', () => {
  const script = buildWindowsShimScript({
    shimDir: 'C:\\Temp\\phi-shims\\s1',
    command: 'python3',
    ecosystem: 'python',
    envName: 'phi-python',
    prefix: 'C:\\Users\\u\\.phi\\runtime\\envs\\phi-python',
    executablePath: 'C:\\Users\\u\\.phi\\runtime\\envs\\phi-python\\python.exe'
  })
  assert.match(script, /@echo off/)
  assert.match(script, /PHI_BYPASS_MANAGED_SHIMS/)
  assert.match(script, /set "PYTHONPATH="/)
  assert.match(script, /set "PYTHONNOUSERSITE=1"/)
  assert.match(script, /"C:\\Users\\u\\\.phi\\runtime\\envs\\phi-python\\python\.exe" %\*/)
})

test('POSIX shim avoids trailing colon on empty base PATH and ownership header stripping is statelessly idempotent', () => {
  const posix = buildPosixShimScript({
    shimDir: '/tmp/phi-shims/s1',
    command: 'python3',
    ecosystem: 'python',
    envName: 'phi-python',
    prefix: '/opt/phi/envs/phi-python',
    executablePath: '/opt/phi/envs/phi-python/bin/python3'
  })
  assert.match(posix, /\$\{_PHI_SHIM_BASE_PATH:\+:\$_PHI_SHIM_BASE_PATH\}/)
  assert.match(posix, /set -f/)

  const fakeBash = {
    name: 'bash',
    execute: (_id: string, args: { command: string }) => args.command
  }
  installProcessOwnershipToolWrapper(
    { getToolByName: (name) => (name === 'bash' ? fakeBash : undefined) },
    { sessionId: 'sess-idem' },
    { managedShimDir: () => '/tmp/phi-shims/s1' }
  )
  const first = fakeBash.execute('tc-a', { command: 'python3 -V' })
  assert.equal(stripLeadingBashOwnershipHeaders(first), 'python3 -V')
  // Passing a cloned string (no WeakMap hit) stays byte-identical.
  const second = fakeBash.execute('tc-b', { command: String(first) })
  assert.equal(second, first)
})
