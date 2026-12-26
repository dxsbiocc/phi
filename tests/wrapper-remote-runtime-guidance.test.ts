import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  readHostPreferredWrapperRuntime,
  readHostRemoteEnvironmentPaths,
  saveHostPreferredWrapperRuntime,
  saveHostRemoteEnvironmentPaths
} from '../src/main/agent/remote-environment-store'
import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import type { Project } from '../src/main/agent/projects'
import { resolveProjectRemoteTarget } from '../src/main/agent/wrappers/remote-connection-resolver'
import {
  extractWrapperFailureDiagnostic,
  formatAsyncWrapperRecoveryGuidance,
  formatRuntimeSelectionGuidance,
  isContainerOrEnvironmentFailureLog,
  isRuntimeUnavailableFailureLog,
  selectPreferredRemoteRuntime,
  wrapperRequiresContainerRuntime
} from '../src/main/agent/wrappers/remote-runtime-guidance'
import { WrapperJobManager } from '../src/main/agent/wrappers/composition/job-manager'
import { evaluateProjectWrapperTarget } from '../src/main/agent/wrappers/composition/job-helpers'
import { recoverRemoteWrapperTools } from '../src/main/agent/wrappers/missing-tool-recovery'
import { formatJobStatus } from '../src/main/agent/wrappers/composition/job-format'
import { withAgentEnvironmentRecoveryGuidance } from '../src/main/agent/wrappers/composition/tools'
import {
  finishCompositionRun,
  startCompositionRun
} from '../src/main/agent/wrappers/composition/run-record'
import { readWrapperRun } from '../src/main/agent/wrappers/store'
import type { RemoteDoctorReport } from '../src/shared/remoteDoctorTypes'
import type { WrapperCompositionEntry } from '../src/main/agent/wrappers/composition/discovery'

test('host preferred wrapper runtime persists alongside tool paths and is inherited by resolver', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-preferred-runtime-'))
  try {
    const agentDir = join(workDir, 'agent')
    const host = saveRemoteHostProfile(
      { label: 'GPU Server', hostAlias: 'GPU' },
      agentDir,
      join(workDir, 'empty-ssh-config')
    )
    saveHostRemoteEnvironmentPaths(host.id, { nextflow: '/opt/nf/bin/nextflow' }, agentDir)
    assert.equal(readHostPreferredWrapperRuntime(host.id, agentDir), undefined)

    saveHostPreferredWrapperRuntime(host.id, 'conda', agentDir)
    assert.equal(readHostPreferredWrapperRuntime(host.id, agentDir), 'conda')
    assert.deepEqual(readHostRemoteEnvironmentPaths(host.id, agentDir), {
      nextflow: '/opt/nf/bin/nextflow'
    })

    const sshProject = {
      id: 'proj-gpu',
      name: 'GPU Project',
      location: {
        kind: 'ssh',
        hostProfileId: host.id,
        remoteRoot: '/data/proj',
        canonicalRoot: '/data/proj'
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    } as unknown as Project

    const resolved = resolveProjectRemoteTarget(sshProject, undefined, agentDir)
    assert.ok(!('reason' in resolved))
    assert.equal(resolved.target.hpc?.runtime, 'conda')
    assert.equal(resolved.target.hpc?.nextflowBin, '/opt/nf/bin/nextflow')
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('recoverRemoteWrapperTools returns runtime selection guidance when container runtime has 0 candidates, but still prompts for micromamba install', async () => {
  const missingSingularity: RemoteDoctorReport = {
    hostProfileId: 'host-gpu',
    checkedAt: '2026-12-18T00:00:00.000Z',
    ok: false,
    checks: [
      { id: 'nextflow', status: 'ok', message: 'Nextflow found' },
      { id: 'java', status: 'ok', message: 'Java found' },
      { id: 'runtime', status: 'error', message: 'singularity not found' }
    ]
  }
  let prompted = false
  const blocked = await recoverRemoteWrapperTools(
    {
      runtimeSessionId: 'rt-1',
      hostProfileId: 'host-gpu',
      profile: 'singularity',
      report: missingSingularity,
      installLocation: '/data/.phi/runtime/envs',
      micromambaInstallLocation: '/data/.phi/runtime'
    },
    {
      search: async () => [],
      prompt: async () => {
        prompted = true
        return { action: 'cancel' }
      },
      validate: async () => ({ ok: false, error: 'invalid-path' }),
      save: async () => undefined,
      installNextflow: async () => '/unused',
      onUnavailableRuntime: (tool, report) =>
        formatRuntimeSelectionGuidance({
          hostAlias: 'GPU',
          requestedProfile: tool,
          profileExplicit: true,
          capabilityProfile: report.capabilityProfile
        }),
      rerun: async () => missingSingularity
    }
  )
  assert.equal(prompted, false)
  assert.equal(blocked.status, 'blocked')
  if (blocked.status === 'blocked') {
    assert.match(
      blocked.error,
      /Selected Wrapper runtime "singularity" is unavailable on server GPU/
    )
    assert.match(blocked.error, /\[Agent action required\]/)
  }

  // Selecting conda when micromamba is missing still opens MissingToolPrompt with default install path.
  const missingConda: RemoteDoctorReport = {
    ...missingSingularity,
    checks: [
      { id: 'nextflow', status: 'ok', message: 'Nextflow found' },
      { id: 'java', status: 'ok', message: 'Java found' },
      { id: 'runtime', status: 'error', message: 'micromamba not found' }
    ]
  }
  const ready: RemoteDoctorReport = {
    ...missingSingularity,
    ok: true,
    checks: [
      { id: 'nextflow', status: 'ok', message: 'Nextflow found' },
      { id: 'java', status: 'ok', message: 'Java found' },
      { id: 'runtime', status: 'ok', message: 'micromamba found' }
    ]
  }
  let installPromptLocation: string | undefined
  const condaRecovered = await recoverRemoteWrapperTools(
    {
      runtimeSessionId: 'rt-2',
      hostProfileId: 'host-gpu',
      profile: 'conda',
      report: missingConda,
      installLocation: '/data/.phi/runtime/envs',
      micromambaInstallLocation: '/data/.phi/runtime'
    },
    {
      search: async () => [],
      prompt: async (request) => {
        assert.equal(request.tool.id, 'micromamba')
        installPromptLocation = request.install?.location
        return { action: 'install', location: '/custom/phi-runtime' }
      },
      validate: async () => ({ ok: false, error: 'invalid-path' }),
      save: async () => undefined,
      installNextflow: async () => '/unused',
      installMicromamba: async (location) => `${location}/bin/micromamba`,
      rerun: async () => ready
    }
  )
  assert.equal(installPromptLocation, '/data/.phi/runtime')
  assert.equal(condaRecovered.status, 'ready')
})

test('extractWrapperFailureDiagnostic and formatJobStatus surface Docker pull timeout and recovery guidance', () => {
  const dockerTimeoutLog = [
    "ERROR ~ Error executing process > 'DIANN (sample1)'",
    '',
    'Caused by:',
    '  Process `DIANN (sample1)` terminated with an error exit status (125)',
    '',
    'Command error:',
    "  Unable to find image 'biocontainers/diann:v1.8.1_cv1' locally",
    '  docker: Error response from daemon: Get "https://registry-1.docker.io/v2/": context deadline exceeded.',
    "  Run 'docker run --help' for more information",
    '',
    'Work dir:',
    '  /data2/work/ab/cd1234'
  ].join('\n')

  assert.equal(isContainerOrEnvironmentFailureLog(dockerTimeoutLog), true)
  const diagnostic = extractWrapperFailureDiagnostic(dockerTimeoutLog)
  assert.ok(diagnostic)
  assert.match(diagnostic, /Unable to find image 'biocontainers\/diann:v1\.8\.1_cv1'/)
  assert.match(diagnostic, /context deadline exceeded/)
  assert.doesNotMatch(diagnostic, /Run 'docker run --help'/)

  const guidance = formatAsyncWrapperRecoveryGuidance({
    profile: 'docker',
    logTail: dockerTimeoutLog,
    host: 'GPU'
  })
  assert.ok(guidance)
  assert.match(guidance, /profile: "conda"/)

  const formatted = formatJobStatus({
    runId: 'wrun_test_1',
    wrapperId: 'nf-core/modules/diann',
    state: 'failed',
    exitCode: 1,
    profile: 'docker',
    outDir: '/data2/out',
    elapsedSeconds: 35,
    progress: { started: 1, completed: 0, total: 1 },
    logTail: dockerTimeoutLog,
    remote: { host: 'GPU', runDir: '/data2/runs/wrun_test_1', executor: 'remote-background' }
  })
  assert.match(formatted, /\[Agent recovery guidance\]/)

  // Unrelated script error should not emit container recovery guidance.
  assert.equal(
    formatAsyncWrapperRecoveryGuidance({
      profile: 'docker',
      logTail: 'ValueError: column sample_id not found in metadata.csv',
      host: 'GPU'
    }),
    undefined
  )
})

test('finishCompositionRun persists launchDiagnostic on failed runs for Background Jobs detail UI', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-run-diagnostic-'))
  try {
    const agentDir = join(workDir, 'agent')
    const entry = {
      wrapperDir: workDir,
      componentDir: workDir,
      manifest: {
        id: 'nf-core/modules/comet',
        name: 'comet',
        description: 'Comet search',
        inputs: {},
        outputs: {}
      }
    } as unknown as WrapperCompositionEntry

    const run = startCompositionRun({
      entry,
      params: { outdir: 'results' },
      profile: 'singularity',
      agentDir
    })
    finishCompositionRun({
      run,
      entry,
      params: { outdir: 'results' },
      outcome: 'failed',
      exitCode: -1,
      output:
        'The cluster check failed on GPU: singularity / apptainer 在主机上不可用，无法直接运行所选 singularity profile。',
      missingOutputs: [],
      agentDir
    })

    const saved = readWrapperRun(run.runId, agentDir)
    assert.ok(saved)
    assert.equal(saved.state, 'failed')
    assert.match(saved.launchDiagnostic ?? '', /singularity \/ apptainer 在主机上不可用/)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('adversarial regressions: inherited preferred runtime resolves tool paths, guidance is not duplicated, and unprobed states are distinguished', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-adv-reg-'))
  try {
    const agentDir = join(workDir, 'agent')
    const host = saveRemoteHostProfile(
      { label: 'GPU Server', hostAlias: 'GPU' },
      agentDir,
      join(workDir, 'empty-ssh-config')
    )
    saveHostRemoteEnvironmentPaths(host.id, { docker: '/usr/local/bin/docker' }, agentDir)
    saveHostPreferredWrapperRuntime(host.id, 'docker', agentDir)
    const sshProject = {
      id: 'proj-gpu-docker',
      name: 'GPU Docker',
      location: {
        kind: 'ssh',
        hostProfileId: host.id,
        remoteRoot: '/data/proj',
        canonicalRoot: '/data/proj'
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    } as unknown as Project
    const resolved = resolveProjectRemoteTarget(sshProject, undefined, agentDir)
    assert.ok(!('reason' in resolved))
    assert.equal(resolved.target.hpc?.runtime, 'docker')
    assert.equal(resolved.target.hpc?.containerRuntimeBin, '/usr/local/bin/docker')

    const guidance = formatRuntimeSelectionGuidance({
      hostAlias: 'GPU',
      requestedProfile: 'singularity',
      profileExplicit: false
    })
    assert.match(guidance, /singularity \(Singularity \/ Apptainer\): unavailable/)
    assert.match(guidance, /docker \(Docker\): not detected/)
    assert.match(guidance, /conda \(Conda \/ Mamba \/ Micromamba\): not detected/)

    // withAgentEnvironmentRecoveryGuidance must not append conflicting retry advice.
    assert.equal(
      withAgentEnvironmentRecoveryGuidance(guidance, { profile: 'singularity' }),
      guidance
    )

    // Distinguish permanent runtime-missing failure from transient Docker Hub pull timeout.
    assert.equal(
      isRuntimeUnavailableFailureLog(
        'The cluster check failed on GPU: singularity / apptainer 在主机上不可用'
      ),
      true
    )
    assert.equal(
      isRuntimeUnavailableFailureLog(
        'Get "https://registry-1.docker.io/v2/": context deadline exceeded'
      ),
      false
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('selectPreferredRemoteRuntime prioritizes probed available runtimes: singularity -> docker -> conda', () => {
  const mkProfile = (states: {
    singularity: 'available' | 'unavailable'
    docker: 'available' | 'unavailable'
    conda: 'available' | 'unavailable'
  }): Parameters<typeof selectPreferredRemoteRuntime>[0] =>
    ({
      toolchain: {
        conda: { state: states.conda },
        containerRuntimes: {
          singularity: { state: states.singularity },
          apptainer: { state: 'unavailable' },
          docker: { state: states.docker }
        }
      }
    }) as unknown as Parameters<typeof selectPreferredRemoteRuntime>[0]

  assert.equal(
    selectPreferredRemoteRuntime(
      mkProfile({ singularity: 'available', docker: 'available', conda: 'available' })
    ),
    'singularity'
  )
  assert.equal(
    selectPreferredRemoteRuntime(
      mkProfile({ singularity: 'unavailable', docker: 'available', conda: 'available' })
    ),
    'docker'
  )
  assert.equal(
    selectPreferredRemoteRuntime(
      mkProfile({ singularity: 'unavailable', docker: 'unavailable', conda: 'available' })
    ),
    'conda'
  )
  assert.equal(
    selectPreferredRemoteRuntime(
      mkProfile({ singularity: 'unavailable', docker: 'available', conda: 'available' }),
      new Set(['docker'])
    ),
    'conda'
  )
  assert.equal(
    selectPreferredRemoteRuntime(
      mkProfile({ singularity: 'unavailable', docker: 'unavailable', conda: 'unavailable' })
    ),
    undefined
  )
  assert.equal(selectPreferredRemoteRuntime(undefined), undefined)

  // Degraded singularity must not shadow an available apptainer.
  const degradedSingularityAvailableApptainer = {
    toolchain: {
      conda: { state: 'unavailable' },
      containerRuntimes: {
        singularity: { state: 'degraded', reason: 'probe timed out' },
        apptainer: { state: 'available', version: 'apptainer 1.3.0' },
        docker: { state: 'available', version: 'Docker 27.0' }
      }
    }
  } as unknown as Parameters<typeof selectPreferredRemoteRuntime>[0]
  assert.equal(selectPreferredRemoteRuntime(degradedSingularityAvailableApptainer), 'singularity')

  // Phi-managed micromamba counts as available conda when container runtimes are absent.
  const managedMicromambaOnly = {
    toolchain: {
      conda: { state: 'unavailable' },
      containerRuntimes: {
        singularity: { state: 'unavailable' },
        apptainer: { state: 'unavailable' },
        docker: { state: 'unavailable' }
      }
    },
    runtimeRoot: {
      micromamba: { status: 'installed', version: '2.0.5' }
    }
  } as unknown as Parameters<typeof selectPreferredRemoteRuntime>[0]
  assert.equal(selectPreferredRemoteRuntime(managedMicromambaOnly), 'conda')

  // Stale cached "available" status must never override runtimes proven unavailable by doctor.
  const staleCacheGuidance = formatRuntimeSelectionGuidance({
    hostAlias: 'GPU',
    requestedProfile: 'docker',
    failedRuntimes: new Set(['singularity', 'docker']),
    profileExplicit: false,
    capabilityProfile: mkProfile({
      singularity: 'unavailable',
      docker: 'available',
      conda: 'unavailable'
    })
  })
  assert.match(staleCacheGuidance, /docker \(Docker\): unavailable/)
  assert.doesNotMatch(staleCacheGuidance, /docker \(Docker\): available/)
})

test('evaluateProjectWrapperTarget adopts auto-selected remote runtime returned by doctor', async () => {
  const project = {
    id: 'proj-ssh',
    name: 'GPU Project',
    location: {
      kind: 'ssh',
      hostProfileId: 'host-gpu',
      remoteRoot: '/data/proj',
      canonicalRoot: '/data/proj'
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  } as unknown as Project
  const resolved = {
    projectId: 'proj-ssh',
    connectionId: 'host-gpu',
    hostProfileId: 'host-gpu',
    target: {
      connection: { host: 'GPU' },
      workspaceRoot: '/data/proj',
      hpc: { scheduler: 'local' as const }
    }
  }
  const result = await evaluateProjectWrapperTarget({
    project,
    resolved,
    profile: 'singularity',
    profileExplicit: false,
    remote: true,
    envCheckScope: {},
    checkRemoteEnvironment: async () => ({
      report: {
        hostProfileId: 'host-gpu',
        checkedAt: '2026-12-23T00:00:00.000Z',
        ok: true,
        checks: [
          { id: 'ssh', status: 'ok', message: 'SSH ok' },
          { id: 'sftp', status: 'ok', message: 'SFTP ok' },
          { id: 'path', status: 'ok', message: 'Path ok' },
          { id: 'path_read', status: 'ok', message: 'Read ok' },
          { id: 'path_write', status: 'ok', message: 'Write ok' },
          { id: 'shell', status: 'ok', message: 'Shell ok' },
          { id: 'nextflow', status: 'ok', message: 'Nextflow found' },
          { id: 'java', status: 'ok', message: 'Java found' },
          { id: 'runtime', status: 'ok', message: 'docker found' }
        ]
      },
      remotePath: '/data/proj',
      scheduler: 'local',
      controller: 'login',
      runtime: 'docker',
      deferToolChecksToLaunch: false
    })
  })
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.effectiveProfile, 'docker')
  }
})

test('container-only wrappers reject conda pre-flight, suppress conda recovery advice, and distinguish implicit host preference from explicit runtime', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'phi-container-only-'))
  try {
    assert.equal(
      wrapperRequiresContainerRuntime(
        'Quantify DIA proteomics runs with DIA-NN (Requires Docker/Singularity).'
      ),
      true
    )
    assert.equal(wrapperRequiresContainerRuntime('FastQC quality checks.'), false)

    // Guidance for container-only wrappers must never advise switching to conda.
    const runtimeGuidance = formatRuntimeSelectionGuidance({
      hostAlias: 'GPU',
      requestedProfile: 'singularity',
      failedRuntimes: new Set(['singularity', 'docker']),
      profileExplicit: false,
      requiresContainer: true
    })
    assert.match(runtimeGuidance, /conda.*unsupported by this Wrapper/i)
    assert.doesNotMatch(runtimeGuidance, /install managed micromamba/i)

    const toolGuidance = withAgentEnvironmentRecoveryGuidance(
      'The cluster check failed on GPU: singularity / apptainer 在主机上不可用',
      { profile: 'singularity', target: 'remote', requiresContainer: true }
    )
    assert.match(toolGuidance, /cannot run under `conda`/)
    assert.doesNotMatch(toolGuidance, /retry `wrapper_run` with `profile: "conda"`/)

    const asyncGuidance = formatAsyncWrapperRecoveryGuidance({
      profile: 'docker',
      logTail: 'Unable to find image biocontainers/diann:v1.8.1_cv1',
      host: 'GPU',
      requiresContainer: true
    })
    assert.ok(asyncGuidance)
    assert.match(asyncGuidance, /Do not switch to `conda`/)

    // Saved host preference sets runtimeExplicit: false, while explicit connection.hpc.runtime sets runtimeExplicit: true.
    const agentDir = join(workDir, 'agent')
    const host = saveRemoteHostProfile(
      { label: 'GPU Server', hostAlias: 'GPU' },
      agentDir,
      join(workDir, 'empty-ssh-config')
    )
    saveHostPreferredWrapperRuntime(host.id, 'conda', agentDir)
    const sshProjectImplicit = {
      id: 'proj-implicit',
      name: 'GPU Implicit',
      location: {
        kind: 'ssh',
        hostProfileId: host.id,
        remoteRoot: '/data/proj',
        canonicalRoot: '/data/proj'
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    } as unknown as Project
    const resolvedImplicit = resolveProjectRemoteTarget(sshProjectImplicit, undefined, agentDir)
    assert.ok(!('reason' in resolvedImplicit))
    assert.equal(resolvedImplicit.target.hpc?.runtime, 'conda')
    assert.equal(resolvedImplicit.runtimeExplicit, false)

    const sshProjectExplicit = {
      ...sshProjectImplicit,
      defaultRemoteConnectionId: 'conn-1',
      remoteConnections: [
        {
          id: 'conn-1',
          label: 'Explicit Docker',
          hostProfileId: host.id,
          hpc: { scheduler: 'local', runtime: 'docker' }
        }
      ]
    } as unknown as Project
    const resolvedExplicit = resolveProjectRemoteTarget(sshProjectExplicit, undefined, agentDir)
    assert.ok(!('reason' in resolvedExplicit))
    assert.equal(resolvedExplicit.target.hpc?.runtime, 'docker')
    assert.equal(resolvedExplicit.runtimeExplicit, true)

    // WrapperJobManager blocks explicit profile: "conda" on a (Requires Docker/Singularity) wrapper immediately.
    const { mkdirSync: mkdir, writeFileSync: writeFile } = await import('node:fs')
    const sourceRoot = join(workDir, 'wrappers')
    const wrapperDir = join(sourceRoot, 'modules/nf-core/diann/wrapper')
    mkdir(wrapperDir, { recursive: true })
    writeFile(
      join(wrapperDir, 'wrapper.yaml'),
      [
        'id: nf-core/modules/diann',
        'name: DIA-NN',
        'summary: Quantify DIA proteomics runs with DIA-NN (Requires Docker/Singularity).',
        'params:',
        '  outdir:',
        '    kind: output',
        '    type: path',
        '    required: true',
        '    description: Output dir.',
        'outputs:',
        '  output:',
        '    type: directory',
        '    path: ${outdir}/diann',
        '    primary: true',
        ''
      ].join('\n')
    )
    writeFile(join(wrapperDir, 'params.json'), '{"outdir":"results"}\n')
    writeFile(join(wrapperDir, 'main.nf'), 'workflow {}\n')

    const manager = new WrapperJobManager({
      agentDir: () => agentDir,
      discovery: { sourceRoot },
      resolveProjectForRun: () => sshProjectImplicit,
      resolveRemoteTarget: () => resolvedImplicit
    })
    const rejected = await manager.start({
      id: 'nf-core/modules/diann',
      profile: 'conda',
      overrides: {}
    })
    assert.equal(rejected.ok, false)
    if (!rejected.ok) {
      assert.match(rejected.error, /cannot run with profile "conda"/)
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
