import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ManagedEnvShimController,
  PersistentProcessEnvGuard,
  activeShimDirRefCount,
  areEnvironmentIdentitiesEquivalent,
  buildPosixShimScript,
  buildWindowsShimScript,
  compareEnvironmentIdentities,
  installProcessOwnershipToolWrapper,
  resolveManagedEcosystems,
  type RuntimeEnvironmentIdentity
} from '../src/main/agent/engine/phi-extension'

function writeExecutable(filePath: string, body: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, body, 'utf8')
  chmodSync(filePath, 0o755)
}

test('P1: active Python environmentBinding preserves managed R shim instead of falling back to host', (t) => {
  if (process.platform === 'win32') return

  const root = mkdtempSync(join(tmpdir(), 'phi-p1-cross-eco-'))
  const projectDir = join(root, 'project')
  const agentDir = join(root, 'agent')
  const runtimeRoot = join(agentDir, 'runtime')
  const pyBoundPrefix = join(runtimeRoot, 'envs', 'phi-python-x2')
  const pyBasePrefix = join(runtimeRoot, 'envs', 'phi-python-base')
  const rBasePrefix = join(runtimeRoot, 'envs', 'phi-r-base')
  const hostBin = join(root, 'host-bin')
  const shimRootDir = join(root, 'shims')

  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(runtimeRoot, 'state'), { recursive: true })
  mkdirSync(hostBin, { recursive: true })

  writeExecutable(join(hostBin, 'Rscript'), '#!/bin/sh\necho "HOST_R"\n')
  writeExecutable(join(hostBin, 'python3'), '#!/bin/sh\necho "HOST_PY"\n')
  writeExecutable(join(pyBasePrefix, 'bin', 'python3'), '#!/bin/sh\necho "PY=base"\n')
  writeExecutable(join(pyBoundPrefix, 'bin', 'python3'), '#!/bin/sh\necho "PY=bound-x2"\n')
  writeExecutable(join(rBasePrefix, 'bin', 'Rscript'), '#!/bin/sh\necho "R=managed-base"\n')

  writeFileSync(
    join(runtimeRoot, 'state', 'environments.json'),
    JSON.stringify({
      version: 1,
      environments: {
        'phi-python-base': {
          name: 'phi-python',
          kind: 'base',
          prefix: pyBasePrefix,
          status: 'ready',
          lockSha256: 'py-base-sha',
          referrers: []
        },
        'phi-r-base': {
          name: 'phi-r',
          kind: 'base',
          prefix: rBasePrefix,
          status: 'ready',
          lockSha256: 'r-base-sha',
          referrers: []
        }
      }
    }),
    'utf8'
  )

  const controller = new ManagedEnvShimController({
    sessionId: 'sess-p1-cross',
    cwd: projectDir,
    agentDir,
    shimRootDir,
    allowHostBypass: false
  })
  t.after(() => {
    controller.dispose()
    rmSync(root, { recursive: true, force: true })
  })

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
    { sessionId: 'sess-p1-cross', agentRunId: 'run-py-x2' },
    {
      environmentBinding: {
        ref: 'project:phi-python-x2',
        variables: {
          PATH: `${join(pyBoundPrefix, 'bin')}:${hostBin}:/usr/bin:/bin`,
          CONDA_PREFIX: pyBoundPrefix
        }
      },
      managedShimDir: () => controller.sync().shimDir,
      allowHostBypass: false
    }
  )

  fakeBash.execute('tc-1', { command: 'python3 && Rscript' })
  const out = execFileSync('bash', ['-c', capturedCommand], {
    env: { ...process.env, PATH: `${hostBin}:/usr/bin:/bin` },
    encoding: 'utf8'
  })
  assert.match(out, /PY=bound-x2/, 'bound Python environment must win for python3')
  assert.match(out, /R=managed-base/, 'managed R shim must stay active when Python is bound')
  assert.doesNotMatch(out, /HOST_R/, 'R must not fall back to host when Python is bound')
})

test('P1: mandatory locks detect conflicts, digest drift, unavailable external env, and isolate wrapper_internal scope', (t) => {
  if (process.platform === 'win32') return

  const root = mkdtempSync(join(tmpdir(), 'phi-p1-locks-'))
  const projectDir = join(root, 'project')
  const agentDir = join(root, 'agent')
  const runtimeRoot = join(agentDir, 'runtime')
  const pyPrefix = join(runtimeRoot, 'envs', 'phi-python-base')
  const extPrefix = join(root, 'ext-py')

  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(runtimeRoot, 'state'), { recursive: true })
  writeExecutable(join(pyPrefix, 'bin', 'python3'), '#!/bin/sh\necho py\n')
  writeExecutable(join(extPrefix, 'bin', 'python3'), '#!/bin/sh\necho ext\n')

  writeFileSync(
    join(runtimeRoot, 'state', 'environments.json'),
    JSON.stringify({
      version: 1,
      environments: {
        'env-py-1': {
          name: 'phi-python',
          kind: 'base',
          prefix: pyPrefix,
          status: 'ready',
          lockSha256: 'sha-actual-111111',
          referrers: []
        }
      }
    }),
    'utf8'
  )

  t.after(() => rmSync(root, { recursive: true, force: true }))

  // 1. Conflicting user lock vs tool lock
  const conflictRes = resolveManagedEcosystems({
    cwd: projectDir,
    agentDir,
    locks: {
      python: [
        { sourceLabel: 'user_lock', envName: 'phi-python', prefix: pyPrefix },
        { sourceLabel: 'tool_lock', envName: 'other-py', prefix: extPrefix }
      ]
    }
  })
  const pyConflict = conflictRes.find((r) => r.ecosystem === 'python')!
  assert.equal(pyConflict.conflict?.kind, 'constraint_conflict')
  assert.deepEqual(pyConflict.conflict?.sources, ['user_lock', 'tool_lock'])

  // 2. Lock digest drift
  const driftRes = resolveManagedEcosystems({
    cwd: projectDir,
    agentDir,
    locks: {
      python: [
        {
          sourceLabel: 'step_requirement',
          envId: 'env-py-1',
          lockSha256: 'sha-expected-999999'
        }
      ]
    }
  })
  assert.equal(driftRes.find((r) => r.ecosystem === 'python')?.conflict?.kind, 'lock_digest_drift')

  // 3. Locked external binding deleted -> fails before launch, never falls back to host
  rmSync(extPrefix, { recursive: true, force: true })
  const missingExtRes = resolveManagedEcosystems({
    cwd: projectDir,
    agentDir,
    locks: {
      python: [
        {
          sourceLabel: 'user_lock',
          envName: 'cuda-ext',
          prefix: extPrefix,
          external: true
        }
      ]
    }
  })
  const pyMissing = missingExtRes.find((r) => r.ecosystem === 'python')!
  assert.equal(pyMissing.conflict?.kind, 'locked_external_unavailable')
  assert.equal(pyMissing.envId, undefined, 'external binding must never fabricate managed envId')

  // 4. wrapper_internal scope does NOT override caller ecosystem
  const wrapperScopedRes = resolveManagedEcosystems({
    cwd: projectDir,
    agentDir,
    locks: {
      python: [
        {
          sourceLabel: 'wrapper_container',
          envName: 'wrapper-only-env',
          prefix: '/nonexistent/wrapper/env',
          scope: 'wrapper_internal'
        }
      ]
    }
  })
  const pyCaller = wrapperScopedRes.find((r) => r.ecosystem === 'python')!
  assert.equal(pyCaller.conflict, undefined)
  assert.equal(pyCaller.source, 'managed')
  assert.equal(pyCaller.envId, 'env-py-1')
  assert.equal(pyCaller.lockSha256, 'sha-actual-111111')
})

test('P1: sibling run-local extensions stay isolated and immutable shim lease survives parent disposal', (t) => {
  if (process.platform === 'win32') return

  const root = mkdtempSync(join(tmpdir(), 'phi-p1-lease-'))
  const projectDir = join(root, 'project')
  const agentDir = join(root, 'agent')
  const runtimeRoot = join(agentDir, 'runtime')
  const pyBase = join(runtimeRoot, 'envs', 'phi-python-base')
  const pyExtA = join(runtimeRoot, 'envs', 'phi-python-ext-a')
  const shimRootDir = join(root, 'shims')

  mkdirSync(projectDir, { recursive: true })
  mkdirSync(join(runtimeRoot, 'state'), { recursive: true })
  writeExecutable(join(pyBase, 'bin', 'python3'), '#!/bin/sh\necho base\n')
  writeExecutable(join(pyExtA, 'bin', 'python3'), '#!/bin/sh\necho extA\n')
  writeFileSync(
    join(runtimeRoot, 'state', 'environments.json'),
    JSON.stringify({
      version: 1,
      environments: {
        'py-base': {
          name: 'phi-python',
          kind: 'base',
          prefix: pyBase,
          status: 'ready',
          lockSha256: 'base-sha',
          referrers: []
        }
      }
    }),
    'utf8'
  )

  const parent = new ManagedEnvShimController({
    sessionId: 'sess-shared',
    cwd: projectDir,
    agentDir,
    shimRootDir,
    allowHostBypass: false
  })
  const sibling = new ManagedEnvShimController({
    sessionId: 'sess-sibling',
    cwd: projectDir,
    agentDir,
    shimRootDir,
    allowHostBypass: false
  })
  t.after(() => {
    parent.dispose()
    sibling.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  // Child acquires lease on base shim dir before parent switches or disposes
  const lease = parent.acquireLease()
  assert.ok(lease.shimDir && existsSync(lease.shimDir))
  const pinnedDir = lease.shimDir!
  assert.equal(activeShimDirRefCount(pinnedDir), 2)

  // Parent applies run-local extension -> sibling does NOT see it
  parent.setLocalExtension('python', {
    envName: 'phi-python-ext-a',
    prefix: pyExtA,
    lockSha256: 'ext-a-sha'
  })
  const parentSnap = parent.sync()
  const siblingSnap = sibling.sync()
  assert.equal(
    parentSnap.resolutions.find((r) => r.ecosystem === 'python')?.envName,
    'phi-python-ext-a'
  )
  assert.equal(siblingSnap.resolutions.find((r) => r.ecosystem === 'python')?.envName, 'phi-python')
  assert.notEqual(
    parentSnap.shimDir,
    pinnedDir,
    'changing env must allocate a new immutable shim dir'
  )

  // Parent disposes -> child's leased immutable dir stays alive until lease.release()
  parent.dispose()
  assert.equal(existsSync(pinnedDir), true, 'leased shim dir must survive parent disposal')
  assert.equal(activeShimDirRefCount(pinnedDir), 1)
  lease.release()
  assert.equal(existsSync(pinnedDir), false, 'shim dir must be cleaned up once last lease releases')
  assert.equal(activeShimDirRefCount(pinnedDir), 0)
})

test('P1: allowHostBypass=false ignores PHI_BYPASS_MANAGED_SHIMS=1 in both POSIX and Windows shims', () => {
  const posix = buildPosixShimScript({
    shimDir: '/tmp/shims/s1',
    command: 'python3',
    ecosystem: 'python',
    envName: 'phi-python',
    prefix: '/opt/phi-python',
    executablePath: '/opt/phi-python/bin/python3',
    allowHostBypass: false
  })
  assert.match(posix, /unset PHI_BYPASS_MANAGED_SHIMS/)
  assert.doesNotMatch(posix, /exec 'python3'/)

  const win = buildWindowsShimScript({
    shimDir: 'C:\\Temp\\shims\\s1',
    command: 'python3',
    ecosystem: 'python',
    envName: 'phi-python',
    prefix: 'C:\\Phi\\python',
    executablePath: 'C:\\Phi\\python\\python.exe',
    allowHostBypass: false
  })
  assert.match(win, /set "PHI_BYPASS_MANAGED_SHIMS="/)
  assert.doesNotMatch(win, /if "%PHI_BYPASS_MANAGED_SHIMS%"=="1"/)
})

test('P1: venvs sharing interpreter realpath are distinguished by entryPath/prefix and persistent process guard blocks silent switch', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'phi-p1-venv-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const baseBin = join(root, 'base-python')
  writeFileSync(baseBin, '#!/bin/sh\n', 'utf8')
  const venvA = join(root, 'venv-a')
  const venvB = join(root, 'venv-b')
  mkdirSync(join(venvA, 'bin'), { recursive: true })
  mkdirSync(join(venvB, 'bin'), { recursive: true })
  symlinkSync(baseBin, join(venvA, 'bin', 'python3'))
  symlinkSync(baseBin, join(venvB, 'bin', 'python3'))

  const idA: RuntimeEnvironmentIdentity = {
    ecosystem: 'python',
    host: 'local',
    source: 'managed',
    entryPath: join(venvA, 'bin', 'python3'),
    prefix: venvA,
    realpath: baseBin,
    envId: 'venv-a',
    lockSha256: 'aaa'
  }
  const idB: RuntimeEnvironmentIdentity = {
    ecosystem: 'python',
    host: 'local',
    source: 'managed',
    entryPath: join(venvB, 'bin', 'python3'),
    prefix: venvB,
    realpath: baseBin,
    envId: 'venv-b',
    lockSha256: 'bbb'
  }

  assert.equal(areEnvironmentIdentitiesEquivalent(idA, idB), false)
  const diff = compareEnvironmentIdentities(idA, idB)
  assert.ok(diff.differences.some((d) => d.startsWith('prefix:')))
  assert.ok(diff.differences.some((d) => d.startsWith('entryPath:')))

  // Persistent process guard (Notebook / eval)
  const guard = new PersistentProcessEnvGuard()
  assert.equal(guard.checkBeforeExecute(idA).allowed, true)
  guard.recordCellExecution('cell-1', idA)
  assert.equal(guard.hasMixedEnvironments(), false)

  // Requesting idB on running idA process blocks with state-loss warning
  const blocked = guard.checkBeforeExecute(idB)
  assert.equal(blocked.allowed, false)
  if (!blocked.allowed) {
    assert.equal(blocked.reason, 'environment_switch_requires_restart')
    assert.match(blocked.warning, /lose in-memory/i)
    assert.ok(blocked.options.includes('restart_with_new_env'))
    assert.ok(blocked.options.includes('create_new_process'))
  }

  // After explicit switch, old cell record is preserved and mixed environments are flagged
  guard.commitExplicitSwitch(idB)
  assert.equal(guard.checkBeforeExecute(idB).allowed, true)
  guard.recordCellExecution('cell-2', idB)
  assert.equal(guard.hasMixedEnvironments(), true)
  assert.equal(guard.getCellRecords().length, 2)
  assert.equal(guard.getCellRecords()[0]?.identity.prefix, venvA)
  assert.equal(guard.getCellRecords()[1]?.identity.prefix, venvB)
})
