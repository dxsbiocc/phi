import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { loadRemoteWrapperAgent } from '../src/main/agent/agents/remote-wrapper-agent'
import { resolveSessionClusterExecutionEnv } from '../src/main/agent/engine/in-process/cluster-env-helper'
import {
  buildClusterExecutionEnvContext,
  formatClusterExecutionEnvBlock
} from '../src/main/agent/engine/phi-extension/lib/cluster-execution-env'
import {
  buildPhiMainSystemPrompt,
  buildPhiRemoteProjectSystemPrompt,
  buildPhiSpecialistSystemPrompt
} from '../src/main/agent/engine/phi-extension/lib/phi-main-system-prompt'
import { rpcPromptPolicy } from '../src/main/agent/engine/phi-extension/lib/rpc-prompt-policy'
import { formatDiagnosticReportSummary } from '../src/main/agent/environment/diagnose-format'
import {
  parseRemoteHostProbeOutput,
  REMOTE_DIAGNOSE_BEGIN_SENTINEL,
  REMOTE_DIAGNOSE_END_SENTINEL
} from '../src/main/agent/environment/remote-diagnose'
import { resolveRemoteRuntimePromptContext } from '../src/main/agent/remote-runtime-context'
import { saveCapabilityProfile } from '../src/main/agent/workspace-host/capability-profile-store'
import {
  CLUSTER_SLOW_PROBE_SNIPPET,
  detectLocalClusterCapabilities
} from '../src/main/agent/workspace-host/cluster-probe'
import { parseHostCapabilityProbe } from '../src/main/agent/workspace-host/probe-parse'
import {
  FAST_PROBE_END_SENTINEL,
  FAST_PROBE_START_SENTINEL,
  SLOW_PROBE_END_SENTINEL,
  SLOW_PROBE_START_SENTINEL
} from '../src/main/agent/workspace-host/probe-script'
import {
  compositionProfiles,
  remoteExecutorName
} from '../src/main/agent/wrappers/composition/job-helpers'
import {
  buildRemoteBatchControllerScript,
  buildRemoteNextflowConfig,
  buildRemotePreflightScript,
  remotePreflightRequirements,
  remoteRunLayout
} from '../src/main/agent/wrappers/composition/remote-config'
import {
  controllerFor,
  controllerForHandle,
  parseBatchControllerJobId
} from '../src/main/agent/wrappers/composition/remote-controller'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'

function wrapProbe(fastRows: string[], slowRows: string[]): string {
  return [
    FAST_PROBE_START_SENTINEL,
    'platform.os=Linux',
    'platform.arch=x86_64',
    'libc.name=glibc',
    'libc.version=2.31',
    'prerequisite.perl.available=1',
    'prerequisite.python3.available=1',
    'prerequisite.tar.available=1',
    'prerequisite.sha256sum.available=1',
    'storage.home_writable=1',
    'storage.home_executable=1',
    'storage.available_kib=10485760',
    ...fastRows,
    'probe.fast_complete=1',
    FAST_PROBE_END_SENTINEL,
    SLOW_PROBE_START_SENTINEL,
    ...slowRows,
    'probe.slow_complete=1',
    SLOW_PROBE_END_SENTINEL
  ].join('\n')
}

test('parseHostCapabilityProbe detects Slurm HPC login node, queues, and recommended runtime', () => {
  const output = wrapProbe(
    [],
    [
      'storage.shared=1',
      'tool.sbatch.available=1',
      'tool.sbatch.version=23.02.7',
      'tool.container.apptainer.available=1',
      'tool.container.apptainer.version=1.3.2',
      'tool.conda.available=1',
      'tool.conda.version=24.1.0',
      'tool.module.available=1',
      'cluster.scheduler.slurm.available=1',
      'cluster.scheduler.slurm.verified=1',
      'cluster.qsub_compat=slurm',
      'cluster.scheduler.lsf.available=0',
      'cluster.queue.0=cpu|1|64|256000|7-00:00:00',
      'cluster.queue.1=gpu|0|32|512000|2-00:00:00'
    ]
  )
  const profile = parseHostCapabilityProbe(output)
  assert.equal(profile.cluster?.environmentRole, 'hpc-login')
  assert.equal(profile.cluster?.primaryScheduler, 'slurm')
  assert.equal(profile.cluster?.schedulers.slurm.state, 'available')
  assert.equal(profile.cluster?.schedulers.slurm.version, '23.02.7')
  assert.equal(profile.cluster?.schedulers.pbs.state, 'unavailable')
  assert.equal(profile.cluster?.defaultQueue, 'cpu')
  assert.equal(profile.cluster?.queues?.length, 2)
  assert.equal(profile.cluster?.queues?.[0]?.maxCpus, 64)
  assert.equal(profile.cluster?.recommendedScheduler, 'slurm')
  assert.equal(profile.cluster?.recommendedRuntime, 'apptainer')
})

test('parseHostCapabilityProbe detects compute node inside Slurm job and degraded scheduler states', () => {
  const output = wrapProbe(
    ['cluster.inside_job.scheduler=slurm', 'cluster.inside_job.id=424242'],
    [
      'storage.shared=1',
      'tool.sbatch.available=1',
      'cluster.scheduler.slurm.available=1',
      'cluster.scheduler.slurm.verified=0',
      'cluster.scheduler.lsf.available=0'
    ]
  )
  const profile = parseHostCapabilityProbe(output)
  assert.equal(profile.cluster?.environmentRole, 'hpc-compute')
  assert.deepEqual(profile.cluster?.insideJob, { scheduler: 'slurm', jobId: '424242' })
  assert.equal(profile.cluster?.schedulers.slurm.state, 'degraded')
})

test('parseHostCapabilityProbe distinguishes PBSPro, LSF, SGE, and unloaded-module HPC login nodes', () => {
  const pbsPro = parseHostCapabilityProbe(
    wrapProbe(
      [],
      [
        'storage.shared=1',
        'cluster.scheduler.slurm.available=0',
        'cluster.scheduler.pbspro.available=1',
        'cluster.scheduler.pbspro.verified=1',
        'cluster.queue.0=workq|0|||',
        'cluster.scheduler.lsf.available=0'
      ]
    )
  )
  assert.equal(pbsPro.cluster?.primaryScheduler, 'pbspro')
  assert.equal(pbsPro.cluster?.environmentRole, 'hpc-login')
  assert.equal(pbsPro.cluster?.defaultQueue, 'workq')

  const lsf = parseHostCapabilityProbe(
    wrapProbe(
      [],
      [
        'cluster.scheduler.slurm.available=0',
        'cluster.scheduler.lsf.available=1',
        'cluster.scheduler.lsf.verified=1',
        'cluster.queue.0=normal|0|||'
      ]
    )
  )
  assert.equal(lsf.cluster?.primaryScheduler, 'lsf')
  assert.equal(lsf.cluster?.recommendedScheduler, 'lsf')

  const unloadedModuleHpc = parseHostCapabilityProbe(
    wrapProbe(
      [],
      [
        'storage.shared=1',
        'tool.module.available=1',
        'cluster.scheduler.slurm.available=0',
        'cluster.scheduler.lsf.available=0'
      ]
    )
  )
  assert.equal(unloadedModuleHpc.cluster?.environmentRole, 'hpc-login')
  assert.equal(unloadedModuleHpc.cluster?.primaryScheduler, undefined)
  assert.match(unloadedModuleHpc.cluster?.schedulers.slurm.reason ?? '', /module load/i)
})

test('remote-diagnose parses cluster probe rows and formats HPC scheduler summary for env_diagnose', () => {
  const stdout = [
    REMOTE_DIAGNOSE_BEGIN_SENTINEL,
    'OS=Linux',
    'ARCH=x86_64',
    'CPU_COUNT=32',
    'MEM_MemTotal_KB=131072000',
    'TOOL=nextflow\t1\t/usr/local/bin/nextflow\tversion 24.04.2',
    'TOOL=apptainer\t1\t/usr/bin/apptainer\tapptainer version 1.3.0',
    'storage.shared=1',
    'cluster.scheduler.slurm.available=1',
    'cluster.scheduler.slurm.verified=1',
    'cluster.queue.0=cpu|1|64|262144|3-00:00:00',
    'cluster.queue.1=gpu|0|16|131072|1-00:00:00',
    REMOTE_DIAGNOSE_END_SENTINEL
  ].join('\n')
  const parsed = parseRemoteHostProbeOutput(
    stdout,
    { hostProfileId: 'hpc-1', hostAlias: 'hpc-login', workspacePath: '/scratch/proj' },
    '2026-12-19T00:00:00.000Z'
  )
  assert.equal(parsed.cluster?.environmentRole, 'hpc-login')
  assert.equal(parsed.cluster?.primaryScheduler, 'slurm')
  const summary = formatDiagnosticReportSummary({
    platform: { os: 'darwin', arch: 'arm64' },
    hostDependencies: [],
    managedEnvironments: [],
    remoteHosts: [],
    remoteHost: parsed
  })
  assert.match(summary, /HPC 登录节点/)
  assert.match(summary, /slurm=available/)
  assert.match(summary, /cpu\(默认/)
})

test('buildRemoteNextflowConfig and preflight support pbspro, pbs, lsf, and sge natively', () => {
  const pbsConfig = buildRemoteNextflowConfig({
    scheduler: 'pbspro',
    queue: 'workq',
    account: 'bio123',
    queueSize: 20
  })
  assert.match(pbsConfig, /process\.executor = 'pbspro'/)
  assert.match(pbsConfig, /process\.queue = 'workq'/)
  assert.match(pbsConfig, /process\.clusterOptions = '-A bio123'/)
  assert.match(pbsConfig, /executor\.queueSize = 20/)

  const lsfConfig = buildRemoteNextflowConfig({
    scheduler: 'lsf',
    queue: 'normal',
    account: 'projA'
  })
  assert.match(lsfConfig, /process\.executor = 'lsf'/)
  assert.match(lsfConfig, /process\.clusterOptions = '-P projA'/)

  const reqs = remotePreflightRequirements({ scheduler: 'lsf' }, 'singularity')
  assert.deepEqual(reqs.requiredSchedulerCommands, ['bsub', 'bjobs', 'bkill'])

  const preflight = buildRemotePreflightScript({
    workRoot: '/scratch/lab',
    hpc: { scheduler: 'pbspro', runtime: 'singularity' },
    profile: 'singularity'
  })
  assert.match(preflight, /command -v qsub/)
  assert.match(preflight, /command -v qstat/)
  assert.match(preflight, /command -v qdel/)
})

test('production-default wiring injects <phi_execution_env> into Main, Remote RPC Main, Wrapper, General, and PlanStep', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'phi-cluster-wiring-'))
  try {
    const probed = parseHostCapabilityProbe(
      wrapProbe(
        [],
        [
          'storage.shared=1',
          'tool.sbatch.available=1',
          'tool.sbatch.version=23.11.0',
          'tool.container.singularity.available=1',
          'tool.container.singularity.version=4.1.0',
          'cluster.scheduler.slurm.available=1',
          'cluster.scheduler.slurm.verified=1',
          'cluster.queue.0=cpu|1|64|256000|7-00:00:00',
          'cluster.queue.1=gpu|0|32|512000|2-00:00:00'
        ]
      )
    )
    saveCapabilityProfile(
      { hostAlias: 'hpc-cluster', projectRoot: '/scratch/lab/proj' },
      probed,
      tempDir
    )

    // 1. Main session (remote SSH with local-configured scheduler on HPC login node)
    const remoteContext = buildClusterExecutionEnvContext({
      target: 'remote',
      capabilityProfile: probed,
      hpcSettings: { scheduler: 'local', controller: 'login', runtime: 'singularity' }
    })
    assert.ok(remoteContext)
    const mainPrompt = buildPhiMainSystemPrompt(['base runtime'], {
      clusterExecutionEnvBlock: formatClusterExecutionEnvBlock(remoteContext, 'main')
    }).join('\n\n')
    assert.match(
      mainPrompt,
      /<phi_execution_env [^>]*target="remote"[^>]*role="hpc-login"[^>]*detected_scheduler="slurm"/
    )
    assert.match(mainPrompt, /Do not run heavy CPU\/memory computation directly in shell/)

    // 2. Remote RPC Main session (resolveRemoteRuntimePromptContext -> rpcPromptPolicy -> buildPhiRemoteProjectSystemPrompt)
    const runtimeCtx = resolveRemoteRuntimePromptContext(
      {
        hostProfileId: 'host-hpc',
        canonicalRoot: '/scratch/lab/proj',
        hpcSettings: {
          scheduler: 'slurm',
          controller: 'login',
          runtime: 'singularity',
          queue: 'cpu'
        }
      },
      tempDir,
      {
        getHostProfile: () => ({
          id: 'host-hpc',
          label: 'HPC',
          hostAlias: 'hpc-cluster',
          createdAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z'
        })
      }
    )
    assert.ok(runtimeCtx.clusterExecutionEnvBlock)
    const validatedPolicy = rpcPromptPolicy({
      schema: 1,
      nonce: 'nonce123',
      phiSessionId: 'sess-1',
      projectId: 'proj-1',
      projectRoot: '/scratch/lab/proj',
      contextRoot: '/scratch/lab/proj',
      hostAlias: 'hpc-cluster',
      generation: 1,
      contextFiles: [],
      runtime: runtimeCtx
    })
    const remoteMainPrompt = buildPhiRemoteProjectSystemPrompt(
      ['base'],
      '/local/anchor',
      '/scratch/lab/proj',
      { runtime: validatedPolicy.runtime }
    ).join('\n\n')
    assert.match(
      remoteMainPrompt,
      /<phi_execution_env [^>]*detected_scheduler="slurm"[^>]*configured_scheduler="slurm"/
    )

    // 3. Wrapper subagent (remote loadRemoteWrapperAgent + local Wrapper.md)
    const remoteWrapper = loadRemoteWrapperAgent(join(process.cwd(), 'resources', 'agents'))
    assert.ok(remoteWrapper)
    const wrapperPrompt = buildPhiSpecialistSystemPrompt(['base'], remoteWrapper.systemPrompt, {
      clusterExecutionEnvBlock: formatClusterExecutionEnvBlock(remoteContext, 'wrapper')
    }).join('\n\n')
    assert.match(
      wrapperPrompt,
      /<phi_execution_env [^>]*detected_scheduler="slurm"[^>]*configured_scheduler="local"/
    )
    assert.match(wrapperPrompt, /Do not hard-block lightweight test runs, but warn the caller/)
    const localWrapperMd = readFileSync(
      join(process.cwd(), 'resources', 'agents', 'Wrapper.md'),
      'utf8'
    )
    assert.match(localWrapperMd, /<phi_execution_env>/)

    // 4. General & PlanStep subagents
    const generalPrompt = buildPhiSpecialistSystemPrompt(['base'], 'You are General.', {
      clusterExecutionEnvBlock: formatClusterExecutionEnvBlock(remoteContext, 'general')
    }).join('\n\n')
    assert.match(generalPrompt, /<phi_execution_env [^>]*role="hpc-login"/)
    assert.match(generalPrompt, /Restrict direct shell commands to lightweight inspection/)

    const planStepPrompt = buildPhiSpecialistSystemPrompt(['base'], 'You are PlanStep.', {
      clusterExecutionEnvBlock: formatClusterExecutionEnvBlock(remoteContext, 'plan-step')
    }).join('\n\n')
    assert.match(planStepPrompt, /<phi_execution_env [^>]*role="hpc-login"/)

    // 5. Local workstation omits noisy HPC block by default, while local HPC node emits it
    const localWorkstation = resolveSessionClusterExecutionEnv({
      record: {},
      agentDir: tempDir,
      isSshHost: false,
      platform: 'darwin',
      env: {},
      hasCommand: () => false
    })
    assert.equal(localWorkstation, undefined)

    const localHpcNode = resolveSessionClusterExecutionEnv({
      record: {},
      agentDir: tempDir,
      isSshHost: false,
      platform: 'linux',
      env: { SLURM_JOB_ID: '777' },
      hasCommand: (cmd) => cmd === 'sbatch'
    })
    assert.equal(localHpcNode?.role, 'hpc-compute')
    assert.equal(localHpcNode?.detectedScheduler, 'slurm')

    const localCluster = detectLocalClusterCapabilities((cmd) => cmd === 'bsub', {})
    assert.equal(localCluster.primaryScheduler, 'lsf')
    assert.equal(localCluster.environmentRole, 'hpc-login')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('cluster probe recommends batch controller under strict login-node memory limit or long Slurm queue, and login otherwise', () => {
  const constrainedPbs = parseHostCapabilityProbe(
    wrapProbe(
      [],
      [
        'storage.shared=1',
        'cluster.scheduler.slurm.available=0',
        'cluster.scheduler.pbspro.available=1',
        'cluster.scheduler.pbspro.verified=1',
        'cluster.queue.0=workq|0|||',
        'cluster.login_mem_limit_mib=2048'
      ]
    )
  )
  assert.equal(constrainedPbs.cluster?.loginMemoryLimitMiB, 2048)
  assert.equal(constrainedPbs.cluster?.recommendedController, 'batch')
  assert.match(constrainedPbs.cluster?.recommendedControllerReason ?? '', /2048 MiB/)

  const unconstrainedPbs = parseHostCapabilityProbe(
    wrapProbe(
      [],
      [
        'storage.shared=1',
        'cluster.scheduler.slurm.available=0',
        'cluster.scheduler.pbspro.available=1',
        'cluster.scheduler.pbspro.verified=1',
        'cluster.queue.0=workq|0|||'
      ]
    )
  )
  assert.equal(unconstrainedPbs.cluster?.recommendedController, 'login')

  const envContext = buildClusterExecutionEnvContext({
    target: 'remote',
    capabilityProfile: constrainedPbs,
    hpcSettings: { scheduler: 'pbspro', controller: 'login', runtime: 'singularity' }
  })
  assert.ok(envContext)
  const wrapperBlock = formatClusterExecutionEnvBlock(envContext, 'wrapper')
  assert.match(wrapperBlock, /recommended_controller="batch"/)
  assert.match(wrapperBlock, /controller="batch"/)
})

test('multi-scheduler batch controller generates native PBS/LSF/SGE scripts and parses job IDs', () => {
  const layout = remoteRunLayout({
    workspaceRoot: '/scratch/lab',
    runId: 'run_42',
    bundleHash: 'abc123',
    componentRelPath: 'comp'
  })

  const pbs = buildRemoteBatchControllerScript({
    layout,
    runId: 'run_42',
    hpc: {
      scheduler: 'pbspro',
      controller: 'batch',
      queue: 'workq',
      account: 'bio01',
      controllerOptions: '-l walltime=72:00:00'
    },
    scheduler: 'pbspro'
  })
  assert.equal(pbs.fileName, 'job.pbs')
  assert.match(pbs.script, /#PBS -q workq/)
  assert.match(pbs.script, /#PBS -A bio01/)
  assert.match(pbs.script, /#PBS -l walltime=72:00:00/)

  const lsf = buildRemoteBatchControllerScript({
    layout,
    runId: 'run_42',
    hpc: { scheduler: 'lsf', controller: 'batch', queue: 'normal', account: 'projX' },
    scheduler: 'lsf'
  })
  assert.equal(lsf.fileName, 'job.lsf')
  assert.match(lsf.script, /#BSUB -q normal/)
  assert.match(lsf.script, /#BSUB -P projX/)

  const sge = buildRemoteBatchControllerScript({
    layout,
    runId: 'run_42',
    hpc: { scheduler: 'sge', controller: 'batch', queue: 'all.q', account: 'acc1' },
    scheduler: 'sge'
  })
  assert.equal(sge.fileName, 'job.sge')
  assert.match(sge.script, /#\$ -q all\.q/)
  assert.match(sge.script, /#\$ -A acc1/)

  assert.equal(parseBatchControllerJobId('pbspro', '12345.pbs-server\n'), '12345.pbs-server')
  assert.equal(
    parseBatchControllerJobId('lsf', 'Job <98765> is submitted to queue <normal>.\n'),
    '98765'
  )
  assert.equal(
    parseBatchControllerJobId('sge', 'Your job 54321 ("phi-run_42") has been submitted\n'),
    '54321'
  )

  assert.throws(
    () => controllerFor({ scheduler: 'local', controller: 'batch' }),
    /集群作业控制方式必须使用集群调度器/
  )
  assert.ok(controllerFor({ scheduler: 'pbspro', controller: 'batch' }))
  assert.ok(controllerFor({ scheduler: 'lsf', controller: 'batch' }))
  assert.ok(controllerFor({ scheduler: 'sge', controller: 'batch' }))
})

test('regression: non-Slurm batch controller uses batch executor, SGE qstat -j, PBS qstat -f, and scoped queue keys', async () => {
  // 1. remoteExecutorName & compositionProfiles align batch controllers with job_id-based lifecycle
  assert.equal(remoteExecutorName({ scheduler: 'pbspro', controller: 'batch' }), 'slurm-controller')
  assert.equal(remoteExecutorName({ scheduler: 'lsf', controller: 'login' }), 'slurm')
  assert.equal(remoteExecutorName({ scheduler: 'local', controller: 'login' }), 'remote-background')
  const pbsBatchProfiles = compositionProfiles(true, { scheduler: 'pbspro', controller: 'batch' })
  assert.equal(pbsBatchProfiles[0]?.scheduler, 'slurm')
  assert.equal(pbsBatchProfiles[0]?.controller, 'sbatch')

  // 2. SGE uses `qstat -j <jobId>` and PBS uses `qstat -f <jobId>` job_state parsing
  const commands: string[] = []
  const fakeSession = {
    exec: async (command: string) => {
      commands.push(command)
      if (command.startsWith('qstat -j '))
        return { code: 0, stdout: 'job_number: 54321\n', stderr: '' }
      if (command.startsWith('qstat -f ')) {
        return { code: 0, stdout: 'Job Id: 12345.pbs\n    job_state = R\n', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    },
    exists: async () => false,
    readTextFile: async () => ''
  } as unknown as RemoteSshSession

  const sgeStatus = await controllerForHandle({
    runId: 'run-sge',
    remoteRunDir: '/scratch/run-sge',
    jobId: '54321',
    scheduler: 'sge'
  }).status(fakeSession, {
    runId: 'run-sge',
    remoteRunDir: '/scratch/run-sge',
    jobId: '54321',
    scheduler: 'sge'
  })
  assert.equal(sgeStatus.outcome, 'running')
  assert.ok(commands.some((cmd) => cmd.includes('qstat -j ')))

  const pbsStatus = await controllerForHandle({
    runId: 'run-pbs',
    remoteRunDir: '/scratch/run-pbs',
    jobId: '12345.pbs',
    scheduler: 'pbspro'
  }).status(fakeSession, {
    runId: 'run-pbs',
    remoteRunDir: '/scratch/run-pbs',
    jobId: '12345.pbs',
    scheduler: 'pbspro'
  })
  assert.equal(pbsStatus.outcome, 'running')
  assert.ok(commands.some((cmd) => cmd.includes('qstat -f ')))

  // 3. Multi-scheduler queue keys do not overwrite primaryScheduler's queues
  const multi = parseHostCapabilityProbe(
    wrapProbe(
      [],
      [
        'cluster.scheduler.slurm.available=1',
        'cluster.scheduler.slurm.verified=1',
        'cluster.queue.slurm.0=compute|1|64|256000|3-00:00:00',
        'cluster.scheduler.lsf.available=1',
        'cluster.scheduler.lsf.verified=1',
        'cluster.queue.lsf.0=lsf_short|0|||'
      ]
    )
  )
  assert.equal(multi.cluster?.primaryScheduler, 'slurm')
  assert.deepEqual(
    multi.cluster?.queues?.map((q) => q.name),
    ['compute']
  )
})

test('regression: CLUSTER_SLOW_PROBE_SNIPPET ignores slurm-torque qsub and slurm-openlava bsub wrappers', () => {
  if (process.platform === 'win32') return
  const binDir = mkdtempSync(join(tmpdir(), 'phi-slurm-compat-'))
  try {
    const writeExe = (name: string, body: string): void => {
      const target = join(binDir, name)
      writeFileSync(target, body, 'utf8')
      chmodSync(target, 0o755)
    }
    writeExe('sbatch', '#!/bin/sh\necho "slurm 17.11.9-2"\n')
    writeExe('sinfo', '#!/bin/sh\necho "cpu*|up|48|515177|infinite"\n')
    writeExe(
      'qsub',
      '#!/usr/bin/perl -w\n# qsub - submit a batch job in familar pbs/Grid Engine format.\n'
    )
    writeExe('bsub', '#!/usr/bin/perl -w\n# bsub - submit jobs in familar openlava format.\n')

    const script = [
      '#!/bin/sh',
      'phi_emit() { printf "%s=%s\\n" "$1" "$2"; }',
      `phi_tmp_dir="${binDir}"`,
      CLUSTER_SLOW_PROBE_SNIPPET,
      'phi_probe_cluster'
    ].join('\n')

    const res = spawnSync('/bin/sh', [], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin` }
    })
    assert.equal(res.status, 0, res.stderr)
    const lines = res.stdout.trim().split(/\r?\n/)
    assert.ok(lines.includes('cluster.qsub_compat=slurm'))
    assert.ok(lines.includes('cluster.bsub_compat=slurm'))
    assert.ok(lines.includes('cluster.scheduler.lsf.available=0'))

    const parsed = parseHostCapabilityProbe(wrapProbe([], lines))
    assert.equal(parsed.cluster?.primaryScheduler, 'slurm')
    assert.equal(parsed.cluster?.schedulers.slurm.state, 'available')
    assert.equal(parsed.cluster?.schedulers.pbs.state, 'unavailable')
    assert.equal(parsed.cluster?.schedulers.pbspro.state, 'unavailable')
    assert.equal(parsed.cluster?.schedulers.lsf.state, 'unavailable')
    assert.equal(parsed.cluster?.schedulers.sge.state, 'unavailable')
    assert.equal(parsed.cluster?.defaultQueue, 'cpu')
    assert.equal(parsed.cluster?.recommendedController, 'batch')
  } finally {
    rmSync(binDir, { recursive: true, force: true })
  }
})
