import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { installationSpecSha256 } from '../src/main/agent/envs/applications/artifacts'
import {
  computeEnvId,
  currentPlatform,
  ENVIRONMENT_CONTRACT_VERSION,
  lockSha256
} from '../src/main/agent/envs/contract'
import { checkEnvironment } from '../src/main/agent/envs/doctor'
import { ensureEnvironment, removeTree } from '../src/main/agent/envs/ensure'
import { readEnvironmentIndex, updateEnvironmentEntry } from '../src/main/agent/envs/index-store'
import { ensureMicromambaPath } from '../src/main/agent/envs/micromamba-fetch'
import { createMissingToolPrompt } from '../src/main/agent/host-requests/missing-tool-prompt'
import { saveHostRemoteEnvironmentPaths } from '../src/main/agent/remote-environment-store'
import { installRemoteNextflow } from '../src/main/agent/remote-nextflow-install'
import {
  resolveRemoteHpcToolPaths,
  resolveRemoteMicromambaBin
} from '../src/main/agent/remote-tool-resolution'
import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import { remoteDoctor } from '../src/main/agent/remote-doctor'
import { recoverRemoteWrapperTools } from '../src/main/agent/wrappers/missing-tool-recovery'
import {
  buildRemoteLaunchScript,
  buildRemoteNextflowConfig,
  buildRemotePreflightScript,
  parseRemotePreflightCondaTool,
  remotePreflightRequirements,
  remoteRunLayout,
  stripRemotePreflightMachineLines
} from '../src/main/agent/wrappers/composition/remote-config'
import { buildWrapperCompositionRunTool } from '../src/main/agent/wrappers/composition/tools'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'

test('Workstream 1: resolveRemoteMicromambaBin and resolveRemoteHpcToolPaths follow override -> managed -> PATH precedence', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-ws1-'))
  try {
    const profile = saveRemoteHostProfile(
      {
        label: 'HPC WS1',
        hostAlias: 'hpc-ws1',
        hostName: 'hpc.example.org',
        user: 'alice'
      },
      agentDir
    )
    saveHostRemoteEnvironmentPaths(
      profile.id,
      {
        nextflow: '/opt/nf/bin/nextflow',
        singularity: '/opt/apptainer/bin/apptainer',
        micromamba: '/opt/custom/bin/micromamba'
      },
      agentDir
    )

    assert.equal(
      resolveRemoteMicromambaBin({ hostProfileId: profile.id, agentDir }),
      '/opt/custom/bin/micromamba'
    )

    const singularityHpc = resolveRemoteHpcToolPaths(
      { scheduler: 'slurm', runtime: 'singularity' },
      profile.id,
      agentDir
    )
    assert.equal(singularityHpc?.nextflowBin, '/opt/nf/bin/nextflow')
    assert.equal(singularityHpc?.containerRuntimeBin, '/opt/apptainer/bin/apptainer')
    assert.equal(singularityHpc?.micromambaBin, '/opt/custom/bin/micromamba')

    // Singularity containerRuntimeBin is preserved in preflight requirements and launch PATH exports
    const req = remotePreflightRequirements(singularityHpc, 'singularity')
    assert.deepEqual(req.runtimeCandidates, ['/opt/apptainer/bin/apptainer'])
    const layout = remoteRunLayout({
      workspaceRoot: '/work/proj',
      runId: 'run-1',
      bundleHash: 'abc123',
      componentRelPath: 'nf-core/fastqc'
    })
    const launchScript = buildRemoteLaunchScript({
      layout,
      profile: 'singularity',
      hpc: singularityHpc
    })
    assert.match(launchScript, /export PATH='\/opt\/apptainer\/bin':"\$PATH"/)
    assert.match(launchScript, /export PATH='\/opt\/nf\/bin':"\$PATH"/)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('Workstream 2: real bash preflight detects micromamba fallback when conda/mamba are absent and config emits useMicromamba', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-ws2-'))
  try {
    const fakeBin = join(dir, 'fakebin')
    const fakeMambaDir = join(dir, 'mamba-dir')
    const workRoot = join(dir, 'workspace')
    mkdirSync(fakeBin, { recursive: true })
    mkdirSync(fakeMambaDir, { recursive: true })
    mkdirSync(workRoot, { recursive: true })

    // Create stub nextflow (modern version), java, and micromamba — deliberately NO conda or mamba!
    const nfBin = join(fakeBin, 'nextflow')
    writeFileSync(nfBin, '#!/bin/sh\necho "nextflow version 25.04.2.5932"\n', 'utf8')
    chmodSync(nfBin, 0o755)
    const javaBin = join(fakeBin, 'java')
    writeFileSync(javaBin, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(javaBin, 0o755)
    const micromambaBin = join(fakeMambaDir, 'micromamba')
    writeFileSync(micromambaBin, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(micromambaBin, 0o755)

    const script = buildRemotePreflightScript({
      hpc: {
        scheduler: 'local',
        runtime: 'conda',
        nextflowBin: nfBin,
        micromambaBin
      },
      profile: 'conda',
      workspaceRoot: workRoot
    })

    // Run real bash with a clean PATH containing only standard POSIX utilities (no conda/mamba)
    const stdout = execFileSync('bash', ['-c', script], {
      env: {
        HOME: dir,
        PATH: `${fakeBin}:/usr/bin:/bin`
      },
      encoding: 'utf8'
    })

    assert.equal(parseRemotePreflightCondaTool(stdout), 'micromamba')
    assert.equal(stripRemotePreflightMachineLines(stdout).includes('PHI_REMOTE_CONDA_TOOL='), false)

    const nfConfig = buildRemoteNextflowConfig(
      { scheduler: 'local', runtime: 'conda' },
      undefined,
      {
        remoteCondaConfig: {
          useMicromamba: true,
          cacheDir: `${workRoot}/wrappers/nextflow-conda`
        }
      }
    )
    assert.match(nfConfig, /conda\.useMicromamba = true/)
    assert.match(nfConfig, /conda\.cacheDir = '.*\/wrappers\/nextflow-conda'/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Workstream 3A: real destructive local uv python probe catches broken interpreter and marks drifted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phi-ws3-uv-'))
  try {
    let realPython: string | undefined
    try {
      realPython = execFileSync('which', ['python3'], { encoding: 'utf8' }).trim()
    } catch {
      realPython = undefined
    }

    const uvLock = 'version = 1\nrequires-python = ">=3.10"\n'
    const envId = computeEnvId({
      scope: 'plugin',
      owner: 'probe-test',
      name: 'probe-test',
      platform: 'darwin-arm64',
      lockText: uvLock
    })
    const prefix = join(dir, 'envs', envId)
    mkdirSync(join(prefix, '.phi'), { recursive: true })
    mkdirSync(join(prefix, 'venv', 'bin'), { recursive: true })
    writeFileSync(join(prefix, '.phi-uv-ready.json'), JSON.stringify({ lockDigest: 'xyz' }), 'utf8')
    writeFileSync(
      join(prefix, '.phi', 'env.json'),
      JSON.stringify({
        envId,
        name: 'probe-test',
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
      name: 'probe-test',
      kind: 'package',
      platform: 'darwin-arm64',
      prefix,
      status: 'ready',
      lockSha256: lockSha256(uvLock)
    })

    const pythonPath = join(prefix, 'venv', 'bin', 'python')
    if (realPython) {
      symlinkSync(realPython, pythonPath)
    } else {
      writeFileSync(pythonPath, '#!/bin/sh\nexit 0\n', 'utf8')
      chmodSync(pythonPath, 0o755)
    }

    // 1. Healthy real Python passes
    const healthy = await checkEnvironment(dir, envId, uvLock)
    assert.equal(
      healthy.ok,
      true,
      `expected real python probe to pass, got: ${healthy.problems.join('; ')}`
    )

    // 2. Destructive corruption: replace python with failing binary -> must fail and mark index drifted
    rmSync(pythonPath, { force: true })
    writeFileSync(
      pythonPath,
      '#!/bin/sh\necho "ImportError: corrupted stdlib" >&2\nexit 1\n',
      'utf8'
    )
    chmodSync(pythonPath, 0o755)
    const drifted = await checkEnvironment(dir, envId, uvLock)
    assert.equal(drifted.ok, false)
    assert.ok(drifted.problems.some((p) => p.includes('uv python runtime probe failed')))
    assert.equal(readEnvironmentIndex(dir).environments[envId]?.status, 'drifted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Workstream 3B: remoteDoctor reports 3-state readiness (verified vs deferred vs blocked)', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-ws3-doc-'))
  try {
    const profile = saveRemoteHostProfile(
      {
        label: 'HPC Readiness',
        hostAlias: 'hpc-readiness',
        hostName: 'hpc.example.org',
        user: 'alice'
      },
      agentDir
    )

    const makeSession = (hasNextflow: boolean): RemoteSshSession => ({
      exec: async (cmd: string) => {
        if (cmd.includes('phi-doctor-ready'))
          return { code: 0, stdout: 'phi-doctor-ready', stderr: '' }
        if (cmd.includes('nextflow')) return { code: hasNextflow ? 0 : 1, stdout: '', stderr: '' }
        return { code: 0, stdout: '/home/alice/.phi/runtime\n', stderr: '' }
      },
      exists: async () => true,
      mkdirp: async () => undefined,
      readTextFile: async () => '',
      writeTextFile: async () => undefined,
      close: async () => undefined
    })

    // Deferred: deferToolChecksToLaunch produces warnings -> ok: true, readiness: 'deferred'
    const deferredReport = await remoteDoctor(
      profile.id,
      '/work/proj',
      { scope: 'full', scheduler: 'slurm', controller: 'sbatch', runtime: 'singularity' },
      {
        agentDir,
        sftpAvailable: () => true,
        deferToolChecksToLaunch: true,
        connectImpl: async () => makeSession(false)
      }
    )
    assert.equal(deferredReport.ok, true)
    assert.equal(deferredReport.readiness, 'deferred')

    // Blocked: missing Nextflow on login node without defer -> ok: false, readiness: 'blocked'
    const blockedReport = await remoteDoctor(
      profile.id,
      '/work/proj',
      { scope: 'full', scheduler: 'local', controller: 'login', runtime: 'singularity' },
      {
        agentDir,
        sftpAvailable: () => true,
        deferToolChecksToLaunch: false,
        connectImpl: async () => makeSession(false)
      }
    )
    assert.equal(blockedReport.ok, false)
    assert.equal(blockedReport.readiness, 'blocked')
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('Workstream 4: micromamba-fetch gives clear checksum error and tools.ts drops stale WSL2 conda claim', async () => {
  const runtimeRoot = mkdtempSync(join(tmpdir(), 'phi-ws4-'))
  try {
    await assert.rejects(
      ensureMicromambaPath({ platform: 'darwin-arm64', runtimeRoot, allowBundled: false }),
      /No pinned micromamba SHA-256 checksum is configured/
    )
  } finally {
    rmSync(runtimeRoot, { recursive: true, force: true })
  }

  const runTool = buildWrapperCompositionRunTool({} as never)
  assert.equal(runTool.name, 'wrapper_run')
  assert.doesNotMatch(runTool.description, /supported profile for managed Nextflow in Windows WSL2/)
  assert.match(runTool.description, /micromamba/)
})

test('Adversarial Round 1/2: tilde (~/) Phi-managed micromamba and nextflow expand cleanly in real bash', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'phi-adv-tilde-home-'))
  const workDir = join(fakeHome, 'work')
  const nfBinDir = join(fakeHome, '.phi/runtime/envs/nextflow/bin')
  const mambaBinDir = join(fakeHome, '.phi/runtime/bin/micromamba-2.0.5')
  const minimalBin = join(fakeHome, 'sysbin')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(nfBinDir, { recursive: true })
  mkdirSync(mambaBinDir, { recursive: true })
  mkdirSync(minimalBin, { recursive: true })
  try {
    // Only symlink basic POSIX utilities — NO conda, NO mamba, NO nextflow on PATH
    for (const cmd of ['bash', 'sed', 'head', 'sort', 'printf', 'test', 'cat', 'grep', 'tr']) {
      for (const base of ['/bin', '/usr/bin']) {
        const candidate = join(base, cmd)
        try {
          symlinkSync(candidate, join(minimalBin, cmd))
          break
        } catch {
          // try next base
        }
      }
    }
    writeFileSync(join(nfBinDir, 'nextflow'), '#!/bin/sh\necho "version 25.04.0"\n')
    chmodSync(join(nfBinDir, 'nextflow'), 0o755)
    writeFileSync(join(nfBinDir, 'java'), '#!/bin/sh\necho "openjdk 17"\n')
    chmodSync(join(nfBinDir, 'java'), 0o755)
    writeFileSync(join(mambaBinDir, 'micromamba'), '#!/bin/sh\necho "2.0.5"\n')
    chmodSync(join(mambaBinDir, 'micromamba'), 0o755)

    const hpc = {
      scheduler: 'local' as const,
      runtime: 'conda' as const,
      nextflowBin: '~/.phi/runtime/envs/nextflow/bin/nextflow',
      micromambaBin: '~/.phi/runtime/bin/micromamba-2.0.5/micromamba'
    }
    const script = buildRemotePreflightScript({
      profile: 'conda',
      hpc,
      workspaceRoot: workDir
    })
    const stdout = execFileSync('/bin/bash', ['-c', script], {
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: minimalBin }
    })
    assert.equal(parseRemotePreflightCondaTool(stdout), 'micromamba')

    const launch = buildRemoteLaunchScript({
      layout: remoteRunLayout({
        workspaceRoot: workDir,
        runId: 'run-tilde',
        bundleHash: 'hash123',
        componentRelPath: 'modules/fastqc'
      }),
      profile: 'conda',
      hpc
    })
    assert.match(launch, /export PATH="\$HOME"\/'\.phi\/runtime\/bin\/micromamba-2\.0\.5':"\$PATH"/)
    assert.match(launch, /"\$HOME"\/'\.phi\/runtime\/envs\/nextflow\/bin\/nextflow' 'run'/)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('Adversarial Round 1/2: resolveRemoteHpcToolPaths falls back to Phi-managed micromamba for conda profile', () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-adv-managed-mamba-'))
  try {
    const resolved = resolveRemoteHpcToolPaths(
      { scheduler: 'local', runtime: 'conda' },
      'host-no-conda',
      agentDir,
      undefined,
      { runtimeRoot: '~/.phi/runtime', micromambaVersion: '2.0.5' }
    )
    assert.equal(resolved?.micromambaBin, '~/.phi/runtime/bin/micromamba-2.0.5/micromamba')
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('Adversarial Round 1/2: remoteDoctor honors saved host toolPaths and ignores blank overrides', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-adv-doctor-paths-'))
  try {
    const profile = saveRemoteHostProfile(
      {
        label: 'hpc-saved',
        hostAlias: 'hpc-saved',
        hostName: 'hpc.saved.edu',
        user: 'alice',
        port: 22
      },
      agentDir
    )
    saveHostRemoteEnvironmentPaths(
      profile.id,
      {
        nextflow: '/opt/site/nf/bin/nextflow',
        singularity: '/opt/site/apptainer/bin/apptainer'
      },
      agentDir
    )
    const seenCommands: string[] = []
    const session = {
      exec: async (cmd: string) => {
        seenCommands.push(cmd)
        if (
          cmd.includes('/opt/site/nf/bin/nextflow') ||
          cmd.includes('/opt/site/nf/bin/java') ||
          cmd.includes('/opt/site/apptainer/bin/apptainer') ||
          cmd.includes('test -d') ||
          cmd.includes('test -r') ||
          cmd.includes('test -w') ||
          cmd.includes('phi-doctor-ready')
        ) {
          return { code: 0, stdout: 'phi-doctor-ready', stderr: '' }
        }
        return { code: 1, stdout: '', stderr: 'not found' }
      },
      writeTextFile: async () => undefined,
      readTextFile: async () => '',
      close: async () => undefined
    }
    const rep = await remoteDoctor(
      profile.id,
      '/work/proj',
      {
        scope: 'full',
        scheduler: 'local',
        controller: 'login',
        runtime: 'singularity',
        nextflowBin: '   ',
        containerRuntimeBin: ''
      },
      {
        agentDir,
        sftpAvailable: () => true,
        connectImpl: async () => session
      }
    )
    assert.ok(seenCommands.some((c) => c.includes('/opt/site/nf/bin/nextflow')))
    assert.ok(seenCommands.some((c) => c.includes('/opt/site/apptainer/bin/apptainer')))
    assert.equal(rep.checks.find((c) => c.id === 'nextflow')?.status, 'ok')
    assert.equal(rep.checks.find((c) => c.id === 'runtime')?.status, 'ok')
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('Adversarial Round 3: ensureEnvironment rebuilds drifted native env instead of reusing stale env.json', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-adv-drifted-'))
  const sourceDir = join(root, 'source')
  mkdirSync(sourceDir, { recursive: true })
  try {
    const platform = currentPlatform()
    const lockText = '@EXPLICIT\n'
    const installation = {
      backend: 'native' as const,
      executable: 'mock-tool',
      artifacts: {
        [platform]: { url: 'https://example.invalid/mock-tool', sha256: '0'.repeat(64) }
      }
    }
    const spec = { name: 'drifted-app', dependencies: [], installation }
    let installCount = 0
    const installer = async (ctx: {
      prefix: string
    }): Promise<{
      backend: 'native'
      executable: string
      specSha256: string
      artifacts: []
    }> => {
      installCount += 1
      const executable = join(ctx.prefix, 'bin', 'mock-tool')
      writeFileSync(executable, '#!/bin/sh\nexit 0\n', 'utf8')
      chmodSync(executable, 0o755)
      return {
        backend: 'native' as const,
        executable,
        specSha256: installationSpecSha256(installation),
        artifacts: []
      }
    }
    const first = await ensureEnvironment({
      root,
      sourceDir,
      scope: 'plugin',
      owner: 'test',
      kind: 'package',
      platform,
      spec,
      lockText,
      applicationInstaller: installer
    })
    assert.equal(first.created, true)
    assert.equal(installCount, 1)

    // Mark environment drifted in index while stale env.json on disk still says status: ready
    updateEnvironmentEntry(root, first.envId, {
      name: 'drifted-app',
      kind: 'package',
      platform: first.metadata.platform,
      prefix: first.prefix,
      status: 'drifted',
      lockSha256: first.metadata.lockSha256
    })

    const repaired = await ensureEnvironment({
      root,
      sourceDir,
      scope: 'plugin',
      owner: 'test',
      kind: 'package',
      platform,
      spec,
      lockText,
      applicationInstaller: installer
    })
    assert.equal(repaired.created, true)
    assert.equal(installCount, 2)
    assert.equal(readEnvironmentIndex(root).environments[first.envId]?.status, 'ready')
  } finally {
    removeTree(root)
  }
})

test('Adversarial Round 3: installRemoteNextflow expands custom ~/ envParentDir without doubling /envs and ignores non-micromamba override', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-adv-nf-custom-'))
  try {
    const host = saveRemoteHostProfile({ label: 'Cluster', hostAlias: 'cluster-custom' }, agentDir)
    // Simulate a non-micromamba override; installRemoteNextflow must not invoke conda with --no-rc
    saveHostRemoteEnvironmentPaths(host.id, { micromamba: '/opt/miniconda3/bin/conda' }, agentDir)
    const commands: string[] = []
    let readyChecks = 0
    const session: RemoteSshSession = {
      exec: async (cmd) => {
        commands.push(cmd)
        if (cmd.includes('printf "%s" "$HOME"')) {
          return { code: 0, stdout: '/home/alice', stderr: '' }
        }
        if (cmd.includes('test -x') && cmd.includes('nextflow')) {
          readyChecks += 1
          return { code: readyChecks === 1 ? 1 : 0, stdout: '', stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      },
      exists: async () => true,
      mkdirp: async () => undefined,
      readTextFile: async () => '',
      writeTextFile: async () => undefined,
      close: async () => undefined
    }
    const result = await installRemoteNextflow(host.id, {
      agentDir,
      micromambaVersion: '2.9.0-0',
      resolveRuntimeRoot: async () => '/srv/phi/runtime',
      envParentDir: '~/custom-envs/',
      connectImpl: async () => session
    })
    assert.equal(result.path, '/home/alice/custom-envs/phi-nextflow/bin/nextflow')
    const createCmd = commands.find((c) => c.includes('create'))
    assert.ok(createCmd, 'expected micromamba create command')
    assert.match(createCmd, /\/srv\/phi\/runtime\/bin\/micromamba-2\.9\.0-0\/micromamba/)
    assert.match(createCmd, /\/home\/alice\/custom-envs\/phi-nextflow/)
    assert.doesNotMatch(createCmd, /\/envs\/phi-nextflow/)
    assert.doesNotMatch(createCmd, /\/opt\/miniconda3\/bin\/conda/)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
})

test('Adversarial Round 3: missingToolChoice validates install location and remote conda recovery forwards custom location', async () => {
  const validPrompt = createMissingToolPrompt({
    request: async () => ({
      requestId: 'r1',
      answers: [],
      missingToolChoice: { action: 'install', location: '~/phi-custom' }
    })
  })
  assert.deepEqual(
    await validPrompt({
      runtimeSessionId: 's1',
      tool: { id: 'micromamba', label: 'Conda / micromamba' },
      candidates: []
    }),
    { action: 'install', location: '~/phi-custom' }
  )

  const invalidPrompt = createMissingToolPrompt({
    request: async () => ({
      requestId: 'r2',
      answers: [],
      missingToolChoice: { action: 'install', location: 'relative/bad\npath' }
    })
  })
  assert.deepEqual(
    await invalidPrompt({
      runtimeSessionId: 's1',
      tool: { id: 'micromamba', label: 'Conda / micromamba' },
      candidates: []
    }),
    { action: 'cancel' }
  )

  let installedLocation: string | undefined
  const recovered = await recoverRemoteWrapperTools(
    {
      runtimeSessionId: 's1',
      hostProfileId: 'h1',
      profile: 'conda',
      installLocation: '/home/alice/.phi/runtime/envs',
      micromambaInstallLocation: '/home/alice/.phi/runtime',
      report: {
        hostProfileId: 'h1',
        checkedAt: '2026-12-15T00:00:00.000Z',
        ok: false,
        checks: [
          { id: 'nextflow', status: 'ok', message: 'ok' },
          { id: 'java', status: 'ok', message: 'ok' },
          { id: 'runtime', status: 'error', message: 'conda/micromamba missing' }
        ]
      }
    },
    {
      search: async () => [],
      prompt: async (req) => {
        assert.equal(req.tool.id, 'micromamba')
        assert.equal(req.install?.location, '/home/alice/.phi/runtime')
        return { action: 'install', location: '/data/phi-runtime' }
      },
      validate: async () => ({ ok: false, error: 'invalid-path' }),
      save: async () => undefined,
      installNextflow: async () => '/unexpected',
      installMicromamba: async (loc) => {
        installedLocation = loc
        return '/data/phi-runtime/bin/micromamba/2.9.0-0/micromamba'
      },
      rerun: async () => ({
        hostProfileId: 'h1',
        checkedAt: '2026-12-15T00:00:00.000Z',
        ok: true,
        checks: [
          { id: 'nextflow', status: 'ok', message: 'ok' },
          { id: 'java', status: 'ok', message: 'ok' },
          { id: 'runtime', status: 'ok', message: 'ok' }
        ]
      })
    }
  )
  assert.equal(recovered.status, 'ready')
  assert.equal(installedLocation, '/data/phi-runtime')
})
