import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  removeExternalBinding,
  setExternalBinding,
  setOverride
} from '../src/main/agent/envs/project-environments'
import {
  ManagedEnvShimController,
  buildPosixShimScript,
  buildWindowsShimScript,
  resolveManagedEcosystems,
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
  // Passing a cloned string with the same toolCallId (no WeakMap hit) stays byte-identical.
  const second = fakeBash.execute('tc-a', { command: String(first) })
  assert.equal(second, first)
  // Passing a cloned string with a new toolCallId replaces the tag without duplicating headers.
  const third = fakeBash.execute('tc-b', { command: String(first) })
  assert.equal(stripLeadingBashOwnershipHeaders(third), 'python3 -V')
  assert.match(third, /export PHI_OWNER_TOOL_CALL_ID='tc-b'/)
  assert.doesNotMatch(third, /export PHI_OWNER_TOOL_CALL_ID='tc-a'/)
})

test('ManagedEnvShimController supports P1a external conda/CUDA bindings with per-ecosystem LD_LIBRARY_PATH isolation, fallback, recovery, and phi:python@1 overrides', (t) => {
  if (process.platform === 'win32') return

  const root = mkdtempSync(join(tmpdir(), 'phi-ext-shim-test-'))
  const projectDir = join(root, 'project')
  const agentDir = join(root, 'agent')
  const runtimeRoot = join(agentDir, 'runtime')
  const pyGlobalPrefix = join(runtimeRoot, 'envs', 'phi-python')
  const pyProjPrefix = join(runtimeRoot, 'envs', 'phi-python-x1')
  const rGlobalPrefix = join(runtimeRoot, 'envs', 'phi-r')
  const externalCudaPrefix = join(root, 'hpc-conda', 'pytorch-cu121')
  const shimRootDir = join(root, 'shims')

  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(runtimeRoot, 'state'), { recursive: true })

  t.after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  writeExecutable(
    join(pyGlobalPrefix, 'bin', 'python3'),
    '#!/bin/sh\necho "PY=global|CONDA_ENV=$CONDA_DEFAULT_ENV|LD=$LD_LIBRARY_PATH"\n'
  )
  writeExecutable(
    join(pyProjPrefix, 'bin', 'python3'),
    '#!/bin/sh\necho "PY=proj-x1|CONDA_ENV=$CONDA_DEFAULT_ENV|LD=$LD_LIBRARY_PATH"\n'
  )
  writeExecutable(
    join(rGlobalPrefix, 'bin', 'Rscript'),
    '#!/bin/sh\necho "R=global|CONDA_ENV=$CONDA_DEFAULT_ENV|LD=$LD_LIBRARY_PATH|R_LIBS=$R_LIBS_USER"\n'
  )

  writeFileSync(
    join(runtimeRoot, 'state', 'environments.json'),
    JSON.stringify({
      version: 1,
      environments: {
        'phi-python': {
          name: 'phi-python',
          kind: 'base',
          prefix: pyGlobalPrefix,
          status: 'ready'
        },
        'phi-python-x1': {
          name: 'phi-python-x1',
          kind: 'project',
          prefix: pyProjPrefix,
          status: 'ready',
          referrers: [projectOwner(projectDir)]
        },
        'phi-r': {
          name: 'phi-r',
          kind: 'base',
          prefix: rGlobalPrefix,
          status: 'ready'
        }
      }
    }),
    'utf8'
  )

  // 1. Register an external CUDA binding pointing to a not-yet-mounted prefix -> graceful fallback to P1b (`phi:python@1`)
  setOverride(projectDir, 'phi:python@1', 'project:phi-python-x1')
  setExternalBinding(projectDir, 'python', {
    prefix: externalCudaPrefix,
    name: 'pytorch-cu121',
    preserveLdLibraryPath: true
  })

  const controller = new ManagedEnvShimController({
    sessionId: 'hpc-ext-session',
    cwd: projectDir,
    agentDir,
    shimRootDir
  })
  t.after(() => controller.dispose())

  const fallbackSnap = controller.sync()
  const pyFallback = fallbackSnap.resolutions.find((r) => r.ecosystem === 'python')
  assert.equal(pyFallback?.source, 'project')
  assert.equal(pyFallback?.envName, 'phi-python-x1')
  assert.equal(pyFallback?.unavailableExternalBinding?.prefix, externalCudaPrefix)

  const fallbackPrompt = controller.formatPromptBlock()
  assert.match(fallbackPrompt, /project managed \(phi-python-x1\)/)
  assert.match(fallbackPrompt, /unavailable on this host; fell back/)

  // 2. Mount/create the external CUDA conda prefix -> next sync() hot-recovers to P1a `external`
  writeExecutable(
    join(externalCudaPrefix, 'bin', 'python3'),
    [
      '#!/bin/sh',
      'echo "PY=cuda-ext|CONDA_ENV=$CONDA_DEFAULT_ENV|CONDA=$CONDA_PREFIX|PYPATH=$PYTHONPATH|LD=$LD_LIBRARY_PATH|CUDA=$CUDA_VISIBLE_DEVICES|SLURM=$SLURM_JOB_ID"',
      'if [ "$1" = "--call-r" ]; then',
      '  Rscript --from-cuda-py',
      'fi'
    ].join('\n') + '\n'
  )

  const extSnap = controller.sync()
  const pyExt = extSnap.resolutions.find((r) => r.ecosystem === 'python')
  assert.equal(pyExt?.source, 'external')
  assert.equal(pyExt?.envName, 'pytorch-cu121')
  assert.equal(pyExt?.preserveLdLibraryPath, true)
  assert.equal(pyExt?.unavailableExternalBinding, undefined)

  const extPrompt = controller.formatPromptBlock()
  assert.match(
    extPrompt,
    /python3 -> external bound \(pytorch-cu121: .*pytorch-cu121\) \[LD_LIBRARY_PATH preserved\]/
  )
  assert.match(extPrompt, /Rscript -> managed \(phi-r\)/)

  // 3. Execute real shell command: Python preserves LD_LIBRARY_PATH for CUDA, while nested Rscript still strips LD_LIBRARY_PATH!
  const out = execFileSync('/bin/sh', ['-c', 'python3 --call-r'], {
    env: {
      PATH: `${extSnap.shimDir}:/usr/bin:/bin`,
      LD_LIBRARY_PATH: '/usr/local/cuda-12.1/lib64',
      PYTHONPATH: '/host/poison',
      R_LIBS_USER: '/host/r-poison',
      CUDA_VISIBLE_DEVICES: '0,1',
      SLURM_JOB_ID: '424242'
    },
    encoding: 'utf8'
  })

  assert.match(out, /PY=cuda-ext\|CONDA_ENV=pytorch-cu121\|/)
  assert.match(out, /PYPATH=\|/, 'PYTHONPATH must still be stripped for external binding')
  assert.match(
    out,
    /LD=\/usr\/local\/cuda-12\.1\/lib64\|/,
    'LD_LIBRARY_PATH must be preserved when preserveLdLibraryPath=true'
  )
  assert.match(out, /CUDA=0,1\|SLURM=424242/)
  assert.match(
    out,
    /R=global\|CONDA_ENV=phi-r\|LD=\|R_LIBS=\n/,
    'Nested Rscript must still isolate LD_LIBRARY_PATH and R_LIBS_USER'
  )

  // 4. Removing the external binding hot-switches back to P1b (`phi-python-x1`) without restart
  removeExternalBinding(projectDir, 'python')
  const afterRemoveSnap = controller.sync()
  assert.equal(afterRemoveSnap.resolutions.find((r) => r.ecosystem === 'python')?.source, 'project')
  assert.equal(
    afterRemoveSnap.resolutions.find((r) => r.ecosystem === 'python')?.envName,
    'phi-python-x1'
  )
})

test('ManagedEnvShimController handles reverse R->CUDA-Python nesting, external unmount, bin population, venvs, non-executable files, and cross-project P1b isolation', (t) => {
  if (process.platform === 'win32') return

  const tmp = mkdtempSync(join(tmpdir(), 'phi-shim-audit-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const agentDir = join(tmp, 'agent')
  const runtimeRoot = join(agentDir, 'runtime')
  const projectA = join(tmp, 'project-a')
  const projectB = join(tmp, 'project-b')
  const shimRootDir = join(tmp, 'shims')
  mkdirSync(join(runtimeRoot, 'state'), { recursive: true })
  mkdirSync(projectA, { recursive: true })
  mkdirSync(projectB, { recursive: true })

  const pyProjAPrefix = join(runtimeRoot, 'envs', 'proj-a-x1')
  const pyProjBPrefix = join(runtimeRoot, 'envs', 'proj-b-x1')
  const pyGlobalPrefix = join(runtimeRoot, 'envs', 'phi-python')
  const rGlobalPrefix = join(runtimeRoot, 'envs', 'phi-r')
  const extCudaPrefix = join(tmp, 'ext', 'scvi-gpu')
  const extVenvPrefix = join(tmp, 'ext', 'py-venv')

  writeExecutable(join(pyProjAPrefix, 'bin', 'python3'), '#!/bin/sh\necho "PY=proj-a"\n')
  writeExecutable(join(pyProjBPrefix, 'bin', 'python3'), '#!/bin/sh\necho "PY=proj-b"\n')
  writeExecutable(join(pyGlobalPrefix, 'bin', 'python3'), '#!/bin/sh\necho "PY=global"\n')
  writeExecutable(
    join(rGlobalPrefix, 'bin', 'Rscript'),
    [
      '#!/bin/sh',
      'echo "R=global|LD=$LD_LIBRARY_PATH"',
      'if [ "$1" = "--call-py" ]; then',
      '  python3 --from-r',
      'fi'
    ].join('\n') + '\n'
  )

  writeFileSync(
    join(runtimeRoot, 'state', 'environments.json'),
    JSON.stringify({
      version: 1,
      environments: {
        'proj-a-x1': {
          name: 'phi-python-x1',
          kind: 'project',
          prefix: pyProjAPrefix,
          status: 'ready',
          referrers: [projectOwner(projectA)]
        },
        'proj-b-x1': {
          name: 'phi-python-x1',
          kind: 'project',
          prefix: pyProjBPrefix,
          status: 'ready',
          referrers: [projectOwner(projectB)]
        },
        'phi-python': {
          name: 'phi-python',
          kind: 'base',
          prefix: pyGlobalPrefix,
          status: 'ready'
        },
        'phi-r': {
          name: 'phi-r',
          kind: 'base',
          prefix: rGlobalPrefix,
          status: 'ready'
        }
      }
    }),
    'utf8'
  )

  // 1. Cross-project P1b isolation: projectB must resolve its OWN phi-python-x1, never projectA's
  setOverride(projectB, 'phi:python@1', 'project:phi-python-x1')
  const resB = resolveManagedEcosystems({ cwd: projectB, agentDir })
  assert.equal(resB.find((r) => r.ecosystem === 'python')?.prefix, pyProjBPrefix)

  // 2. Empty existing prefix/bin + non-executable python3 -> fallback, then populating executable `python` hot-recovers & aliases `python3`
  mkdirSync(join(extCudaPrefix, 'bin'), { recursive: true })
  writeFileSync(join(extCudaPrefix, 'bin', 'python3'), '#!/bin/sh\necho not-exec\n', 'utf8')
  writeExecutable(join(extCudaPrefix, 'bin', 'pytest'), '#!/bin/sh\necho only-pytest\n')

  // Also test tolerant config parsing: legacy override key + valid externalBindings.python + malformed externalBindings.r
  mkdirSync(join(projectB, '.phi'), { recursive: true })
  writeFileSync(
    join(projectB, '.phi', 'environments.json'),
    JSON.stringify({
      version: 1,
      overrides: { 'phi-python': 'project:phi-python-x1' },
      externalBindings: {
        python: { prefix: extCudaPrefix, name: 'scvi-gpu', preserveLdLibraryPath: true },
        r: { prefix: 'relative/invalid/path' }
      }
    }),
    'utf8'
  )

  const controller = new ManagedEnvShimController({
    sessionId: 'audit-session',
    cwd: projectB,
    agentDir,
    shimRootDir
  })
  t.after(() => controller.dispose())

  // Non-executable python3 + pytest-only must NOT activate external binding
  const beforePop = controller.sync()
  assert.equal(beforePop.resolutions.find((r) => r.ecosystem === 'python')?.source, 'project')
  assert.equal(
    beforePop.resolutions.find((r) => r.ecosystem === 'python')?.unavailableExternalBinding?.prefix,
    extCudaPrefix
  )

  // Now install executable `python` (not `python3`) into already-existing `extCudaPrefix/bin` -> hot-recovers AND aliases `python3`
  writeExecutable(
    join(extCudaPrefix, 'bin', 'python'),
    '#!/bin/sh\necho "PY=scvi-gpu|LD=$LD_LIBRARY_PATH|CONDA=$CONDA_PREFIX"\n'
  )
  const afterPop = controller.sync()
  const pyActive = afterPop.resolutions.find((r) => r.ecosystem === 'python')
  assert.equal(pyActive?.source, 'external')
  assert.equal(pyActive?.executables.python3, join(extCudaPrefix, 'bin', 'python'))

  // 3. Reverse nesting: Rscript (strips LD_LIBRARY_PATH) -> python3 (external CUDA, preserveLdLibraryPath=true) restores original LD_LIBRARY_PATH!
  const reverseOut = execFileSync('/bin/sh', ['-c', 'Rscript --call-py'], {
    env: {
      PATH: `${afterPop.shimDir}:/usr/bin:/bin`,
      LD_LIBRARY_PATH: '/opt/cuda-12.4/lib64'
    },
    encoding: 'utf8'
  })
  assert.match(reverseOut, /R=global\|LD=\n/, 'Rscript itself must unset LD_LIBRARY_PATH')
  assert.match(
    reverseOut,
    /PY=scvi-gpu\|LD=\/opt\/cuda-12\.4\/lib64\|/,
    'Nested CUDA python3 invoked from Rscript must restore original LD_LIBRARY_PATH'
  )

  // 4. chmod -x on active external binary (without touching bin/ mtime) triggers immediate fallback, and chmod +x hot-recovers!
  chmodSync(join(extCudaPrefix, 'bin', 'python'), 0o644)
  const afterChmodOff = controller.sync()
  assert.equal(afterChmodOff.resolutions.find((r) => r.ecosystem === 'python')?.source, 'project')
  chmodSync(join(extCudaPrefix, 'bin', 'python'), 0o755)
  const afterChmodOn = controller.sync()
  assert.equal(afterChmodOn.resolutions.find((r) => r.ecosystem === 'python')?.source, 'external')

  // 5. Unmounting/deleting active external prefix triggers immediate fallback on next sync() (no stale broken shim)
  rmSync(extCudaPrefix, { recursive: true, force: true })
  const afterUnmount = controller.sync()
  const pyUnmounted = afterUnmount.resolutions.find((r) => r.ecosystem === 'python')
  assert.equal(pyUnmounted?.source, 'project')
  assert.equal(pyUnmounted?.prefix, pyProjBPrefix)
  assert.equal(pyUnmounted?.unavailableExternalBinding?.prefix, extCudaPrefix)

  // 6. Pure Python venv (`pyvenv.cfg`, no `conda-meta`) exports VIRTUAL_ENV instead of CONDA_PREFIX
  mkdirSync(join(extVenvPrefix, 'bin'), { recursive: true })
  writeFileSync(join(extVenvPrefix, 'pyvenv.cfg'), 'home = /usr/bin\n', 'utf8')
  writeExecutable(
    join(extVenvPrefix, 'bin', 'python3'),
    '#!/bin/sh\necho "VENV=$VIRTUAL_ENV|CONDA=$CONDA_PREFIX"\n'
  )
  setExternalBinding(projectB, 'python', { prefix: extVenvPrefix, name: 'my-venv' })
  const venvSnap = controller.sync()
  const venvOut = execFileSync('/bin/sh', ['-c', 'python3'], {
    env: { PATH: `${venvSnap.shimDir}:/usr/bin:/bin` },
    encoding: 'utf8'
  })
  assert.equal(venvOut.trim(), `VENV=${extVenvPrefix}|CONDA=`)

  // 7. Windows shim uses win32 separators, escapes `%`/strips `"`, and guards empty _PHI_SHIM_BASE_PATH
  const winScript = buildWindowsShimScript({
    shimDir: 'C:\\tmp\\phi-shims\\s1',
    command: 'python3',
    ecosystem: 'python',
    envName: 'gpu%1"env',
    prefix: 'C:\\conda\\envs\\gpu%1',
    executablePath: 'C:\\conda\\envs\\gpu%1\\python.exe'
  })
  assert.match(winScript, /set "CONDA_DEFAULT_ENV=gpu%%1env"/)
  assert.match(winScript, /C:\\conda\\envs\\gpu%%1\\Scripts;/)
  assert.match(winScript, /set "_phi_tmp=%_phi_tmp:;C:\\tmp\\phi-shims\\s1;=;%"/)
  assert.match(
    winScript,
    /if "%_phi_tmp:"=%"==";" set "_PHI_SHIM_BASE_PATH=" & goto :phi_after_base/
  )
})

test('phi-r managed R shim exports R_LIBS after unsetting host R_LIBS (POSIX and Windows)', async (t) => {
  if (process.platform === 'win32') return
  const { deriveManagedEnvExtensionFromBinding } =
    await import('../src/main/agent/engine/phi-extension/lib/eval-env-guard')
  const base = mkdtempSync(join(tmpdir(), 'phi-r-shim-test-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const rHome = join(base, 'runtimes', 'r', '4.5.3')
  const rLib = join(base, 'envs', 'plugin-visualization', 'lib')
  mkdirSync(join(rHome, 'bin'), { recursive: true })
  mkdirSync(rLib, { recursive: true })
  writeExecutable(
    join(rHome, 'bin', 'Rscript'),
    '#!/bin/sh\necho "RLIBS=$R_LIBS|USER=$R_LIBS_USER|SITE=$R_LIBS_SITE"\n'
  )

  const ext = deriveManagedEnvExtensionFromBinding({
    ref: 'plugin:visualization',
    variables: { R_HOME: rHome, R_LIBS: rLib, R_LIBS_USER: '', R_LIBS_SITE: '' }
  })
  assert.ok(ext)
  assert.equal(ext.ecosystem, 'r')
  assert.equal(ext.prefix, rHome)
  assert.equal(ext.rLibs, rLib)

  const controller = new ManagedEnvShimController({
    sessionId: 'phi-r-test',
    cwd: base,
    agentDir: join(base, 'agent'),
    shimRootDir: join(base, 'shims'),
    allowHostBypass: false
  })
  t.after(() => controller.dispose())
  controller.setLocalExtension('r', {
    envName: ext.envName,
    prefix: ext.prefix,
    source: ext.source,
    ...(ext.rLibs ? { rLibs: ext.rLibs } : {})
  })
  const snap = controller.sync()
  assert.ok(snap.shimDir)
  const out = execFileSync('/bin/sh', ['-c', 'Rscript'], {
    env: {
      PATH: `${snap.shimDir}:/usr/bin:/bin`,
      R_LIBS: '/host/bad/rlibs',
      R_LIBS_USER: '/host/bad/user'
    },
    encoding: 'utf8'
  })
  assert.equal(out.trim(), `RLIBS=${rLib}|USER=|SITE=`)

  const winRScript = buildWindowsShimScript({
    shimDir: 'C:\\tmp\\phi-shims\\r1',
    command: 'Rscript',
    ecosystem: 'r',
    envName: 'plugin:visualization',
    prefix: 'C:\\phi\\runtime\\runtimes\\r\\4.5.3',
    executablePath: 'C:\\phi\\runtime\\runtimes\\r\\4.5.3\\bin\\x64\\Rscript.exe',
    rLibs: 'C:\\phi\\runtime\\envs\\plugin-visualization\\lib'
  })
  assert.match(winRScript, /set "R_LIBS=C:\\phi\\runtime\\envs\\plugin-visualization\\lib"/)
})
