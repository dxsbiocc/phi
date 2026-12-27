import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import type { Project, ProjectRemoteConnection } from '../src/main/agent/projects'
import { saveRemoteHostProfile } from '../src/main/agent/remote-hosts'
import { saveHostRuntimeRoot } from '../src/main/agent/remote-runtime-root-store'
import { buildRemoteLaunchScript } from '../src/main/agent/wrappers/composition/remote-config'
import { saveHostRemoteEnvironmentPaths } from '../src/main/agent/remote-environment-store'
import {
  resolveProjectRemoteSubmitOptions,
  resolveProjectRemoteTarget,
  resolveRemoteConnectionConfig
} from '../src/main/agent/wrappers/remote-connection-resolver'

function withAgentDir<T>(fn: (agentDir: string) => T): T {
  const agentDir = mkdtempSync(join(tmpdir(), 'phi-host-resolver-'))
  try {
    return fn(agentDir)
  } finally {
    rmSync(agentDir, { recursive: true, force: true })
  }
}

function project(connection: ProjectRemoteConnection): Project {
  return {
    id: 'project-1',
    name: 'Project',
    location: { kind: 'local', path: '/project', realPath: '/project' },
    workingDirectory: '/project',
    workingDirectoryRealPath: '/project',
    permissionMode: 'ask',
    pathAvailable: true,
    createdAt: '2026-09-24T00:00:00.000Z',
    remoteConnections: [connection],
    defaultRemoteConnectionId: connection.id,
    remoteWorkspaceRoot: '/cluster/lab/.phi'
  }
}

test('remote connection carries a saved host profile and its OpenSSH overrides', () => {
  withAgentDir((agentDir) => {
    const host = saveRemoteHostProfile(
      {
        label: 'Cluster',
        hostAlias: 'lab-hpc',
        user: 'scientist',
        port: 22022,
        identityFile: '/tmp/lab-key'
      },
      agentDir
    )
    const connection: ProjectRemoteConnection = {
      id: 'connection-1',
      label: 'Slurm',
      hostProfileId: host.id,
      hpc: { scheduler: 'slurm' }
    }
    assert.deepEqual(resolveRemoteConnectionConfig(connection, agentDir), {
      host: 'lab-hpc',
      user: 'scientist',
      port: 22022,
      identityFile: '/tmp/lab-key'
    })
    const options = resolveProjectRemoteSubmitOptions(project(connection), agentDir)
    assert.deepEqual(options?.connection, {
      host: 'lab-hpc',
      user: 'scientist',
      port: 22022,
      identityFile: '/tmp/lab-key'
    })
    assert.equal(options?.remoteWorkspaceRoot, '/cluster/lab/.phi')
  })
})

test('remote targets inherit server-level Nextflow and Docker overrides', () => {
  withAgentDir((agentDir) => {
    const host = saveRemoteHostProfile({ label: 'GPU', hostAlias: 'gpu' }, agentDir)
    saveHostRemoteEnvironmentPaths(
      host.id,
      {
        nextflow: '/opt/nextflow/bin/nextflow',
        docker: '/opt/docker/bin/docker'
      },
      agentDir
    )
    const connection: ProjectRemoteConnection = {
      id: 'gpu',
      label: 'GPU',
      hostProfileId: host.id,
      hpc: { scheduler: 'local', runtime: 'docker' }
    }

    const submit = resolveProjectRemoteSubmitOptions(project(connection), agentDir)
    assert.equal(submit?.hpc?.nextflowBin, '/opt/nextflow/bin/nextflow')
    assert.equal(submit?.hpc?.containerRuntimeBin, '/opt/docker/bin/docker')

    const target = resolveProjectRemoteTarget(project(connection), undefined, agentDir)
    assert.ok('target' in target)
    assert.equal(target.target.hpc?.nextflowBin, '/opt/nextflow/bin/nextflow')
    assert.equal(target.target.hpc?.containerRuntimeBin, '/opt/docker/bin/docker')
  })
})

test('singularity profiles inherit a saved Apptainer-compatible runtime path', () => {
  withAgentDir((agentDir) => {
    const host = saveRemoteHostProfile({ label: 'HPC', hostAlias: 'hpc' }, agentDir)
    saveHostRemoteEnvironmentPaths(
      host.id,
      { singularity: '/opt/apptainer/bin/apptainer' },
      agentDir
    )
    const connection: ProjectRemoteConnection = {
      id: 'hpc',
      label: 'HPC',
      hostProfileId: host.id,
      hpc: { scheduler: 'slurm', runtime: 'singularity' }
    }

    const target = resolveProjectRemoteTarget(project(connection), undefined, agentDir)
    assert.ok('target' in target)
    assert.equal(target.target.hpc?.containerRuntimeBin, '/opt/apptainer/bin/apptainer')
  })
})

test('a saved Nextflow conda environment resolves to its nextflow executable', () => {
  withAgentDir((agentDir) => {
    const host = saveRemoteHostProfile({ label: 'GPU', hostAlias: 'gpu' }, agentDir)
    saveHostRemoteEnvironmentPaths(
      host.id,
      { nextflow: '/data/miniconda3/envs/nextflow' },
      agentDir
    )
    const connection: ProjectRemoteConnection = {
      id: 'gpu',
      label: 'GPU',
      hostProfileId: host.id,
      hpc: { scheduler: 'local', runtime: 'docker' }
    }

    const target = resolveProjectRemoteTarget(project(connection), undefined, agentDir)
    assert.ok('target' in target)
    assert.equal(target.target.hpc?.nextflowBin, '/data/miniconda3/envs/nextflow/bin/nextflow')
  })
})

test('SSH project always resolves its bound host and canonical directory', () => {
  withAgentDir((agentDir) => {
    const host = saveRemoteHostProfile(
      { label: 'Cluster', hostAlias: 'cluster-a', user: 'scientist', port: 22022 },
      agentDir
    )
    const other = saveRemoteHostProfile({ label: 'Other', hostAlias: 'cluster-b' }, agentDir)
    const sshProject: Project = {
      ...project({ id: 'unused', label: 'Unused', hostProfileId: host.id }),
      location: {
        kind: 'ssh',
        hostProfileId: host.id,
        remoteRoot: '/home/me/project-link',
        canonicalRoot: '/data/project'
      },
      remoteConnections: [],
      defaultRemoteConnectionId: undefined,
      remoteWorkspaceRoot: undefined
    }
    const selected = resolveProjectRemoteTarget(sshProject, undefined, agentDir)
    assert.ok('target' in selected)
    assert.deepEqual(selected.target.connection, {
      host: 'cluster-a',
      user: 'scientist',
      port: 22022
    })
    assert.equal(selected.target.workspaceRoot, '/data/project')
    assert.equal(selected.target.hpc?.scheduler, 'local')
    assert.equal(selected.connectionId, host.id)
    const runtime: ProjectRemoteConnection = {
      id: 'runtime',
      label: 'Slurm runtime',
      hostProfileId: host.id,
      hpc: { scheduler: 'slurm', controller: 'sbatch', runtime: 'singularity' }
    }
    const configured = resolveProjectRemoteTarget(
      {
        ...sshProject,
        remoteConnections: [runtime],
        defaultRemoteConnectionId: runtime.id,
        remoteWorkspaceRoot: '/different/local-project-value'
      },
      undefined,
      agentDir
    )
    assert.ok('target' in configured)
    assert.equal(configured.target.workspaceRoot, '/data/project')
    assert.equal(configured.target.hpc?.scheduler, 'slurm')
    assert.equal(configured.target.hpc?.controller, 'sbatch')
    const wrongConnection: ProjectRemoteConnection = {
      id: 'other',
      label: 'Other',
      hostProfileId: other.id,
      hpc: { scheduler: 'slurm' }
    }
    const refused = resolveProjectRemoteTarget(
      { ...sshProject, remoteConnections: [wrongConnection], defaultRemoteConnectionId: 'other' },
      undefined,
      agentDir
    )
    assert.ok('reason' in refused)
    assert.match(refused.reason, /another server/)
  })
})

test('removed or old-format host bindings fail with a reconfiguration reason', () => {
  withAgentDir((agentDir) => {
    const connection: ProjectRemoteConnection = {
      id: 'connection-1',
      label: 'Old',
      hostProfileId: 'missing',
      hpc: { scheduler: 'slurm' }
    }
    assert.throws(() => resolveRemoteConnectionConfig(connection, agentDir), /Configure it again/)
    const result = resolveProjectRemoteTarget(project(connection), undefined, agentDir)
    assert.ok('reason' in result)
    assert.match(result.reason, /Configure it again/)
  })
})

test('remote target requires project, workspace, connection and HPC settings', () => {
  withAgentDir((agentDir) => {
    const host = saveRemoteHostProfile({ label: 'Server', hostAlias: 'server' }, agentDir)
    const connection: ProjectRemoteConnection = {
      id: 'connection-1',
      label: 'Direct',
      hostProfileId: host.id
    }
    assert.match(
      (resolveProjectRemoteTarget(undefined, undefined, agentDir) as { reason: string }).reason,
      /project/
    )
    assert.match(
      (
        resolveProjectRemoteTarget(
          { ...project(connection), remoteWorkspaceRoot: undefined },
          undefined,
          agentDir
        ) as { reason: string }
      ).reason,
      /server working directory/
    )
    assert.match(
      (resolveProjectRemoteTarget(project(connection), 'other', agentDir) as { reason: string })
        .reason,
      /not found/
    )
    assert.match(
      (resolveProjectRemoteTarget(project(connection), undefined, agentDir) as { reason: string })
        .reason,
      /execution mode/
    )
  })
})

test('a project can select a non-default host binding without leaking credentials', () => {
  withAgentDir((agentDir) => {
    const first = saveRemoteHostProfile({ label: 'A', hostAlias: 'host-a' }, agentDir)
    const second = saveRemoteHostProfile({ label: 'B', hostAlias: 'host-b' }, agentDir)
    const connection: ProjectRemoteConnection = {
      id: 'default',
      label: 'Default',
      hostProfileId: first.id,
      hpc: { scheduler: 'slurm' }
    }
    const alternate: ProjectRemoteConnection = {
      id: 'alternate',
      label: 'Alternate',
      hostProfileId: second.id,
      hpc: { scheduler: 'local' }
    }
    const selected = resolveProjectRemoteTarget(
      { ...project(connection), remoteConnections: [connection, alternate] },
      'alternate',
      agentDir
    )
    assert.ok('target' in selected)
    assert.equal(selected.target.connection.host, 'host-b')
    assert.equal(selected.connectionId, 'alternate')
    assert.deepEqual(Object.keys(selected.target.connection), ['host'])
  })
})

test('migrated absolute host runtimeRoot propagates to hpc.remoteCacheRoot and redirects Nextflow/conda caches out of $HOME', () => {
  withAgentDir((agentDir) => {
    const profile = saveRemoteHostProfile({ label: 'YZhang', hostAlias: 'yzhang' }, agentDir)
    saveHostRuntimeRoot(profile.id, '/cluster/facility/yzhang/.phi/runtime/', agentDir)
    const connection: ProjectRemoteConnection = {
      id: 'default',
      label: 'YZhang Slurm',
      hostProfileId: profile.id,
      hpc: { scheduler: 'slurm', queue: 'cpu', runtime: 'conda' }
    }
    const resolved = resolveProjectRemoteTarget(project(connection), undefined, agentDir)
    assert.ok('target' in resolved)
    assert.equal(resolved.target.hpc?.remoteCacheRoot, '/cluster/facility/yzhang/.phi/runtime')

    const launchScript = buildRemoteLaunchScript({
      layout: {
        runDir: '/cluster/facility/yzhang/ws/wrappers/runs/r1',
        bundleDir: '/cluster/facility/yzhang/.phi/runtime/wrappers/bundles/b1',
        componentDir: '/cluster/facility/yzhang/.phi/runtime/wrappers/bundles/b1/mod',
        paramsFile: '/cluster/facility/yzhang/ws/wrappers/runs/r1/params.json',
        configFile: '/cluster/facility/yzhang/ws/wrappers/runs/r1/phi_remote.config',
        workDir: '/cluster/facility/yzhang/ws/wrappers/runs/r1/work',
        outDir: '/cluster/facility/yzhang/ws/wrappers/runs/r1/results'
      },
      profile: 'conda',
      hpc: {
        ...resolved.target.hpc,
        nextflowBin: '/cluster/facility/yzhang/miniconda3/envs/nextflow/bin/nextflow'
      },
      remoteCacheRoot: resolved.target.hpc?.remoteCacheRoot
    })
    assert.match(
      launchScript,
      /NXF_HOME='\/cluster\/facility\/yzhang\/\.phi\/runtime\/wrappers\/nextflow-home'/
    )
    assert.match(
      launchScript,
      /MAMBA_PKGS_DIRS='\/cluster\/facility\/yzhang\/\.phi\/runtime\/pkgs'/
    )
    assert.match(
      launchScript,
      /CONDA_PKGS_DIRS='\/cluster\/facility\/yzhang\/\.phi\/runtime\/pkgs'/
    )
    assert.match(
      launchScript,
      /unset JAVA_HOME JAVA_CMD; export JAVA_CMD='\/cluster\/facility\/yzhang\/miniconda3\/envs\/nextflow\/bin'\/java/
    )
  })
})

test('startRemoteCompositionWithTimeout decouples 60s submitMs from 300s remoteLaunchHandshakeMs', async () => {
  const {
    DEFAULT_MACHINE_PHASE_TIMEOUTS,
    resolveMachinePhaseTimeouts,
    startRemoteCompositionWithTimeout
  } = await import('../src/main/agent/wrappers/composition/job-helpers')
  const resolved = resolveMachinePhaseTimeouts()
  assert.equal(resolved.submitMs, 60_000)
  assert.equal(resolved.remoteLaunchHandshakeMs, 300_000)
  assert.equal(DEFAULT_MACHINE_PHASE_TIMEOUTS.remoteLaunchHandshakeMs, 300_000)

  let observedLaunchTimeoutMs: number | undefined
  await startRemoteCompositionWithTimeout({
    timeoutMs: resolved.submitMs,
    launchTimeoutMs: resolved.remoteLaunchHandshakeMs,
    options: {
      runId: 'wrun_1',
      entry: {} as never,
      params: {},
      profile: 'docker',
      target: { connection: { host: 'gpu' }, workspaceRoot: '/tmp/ws' },
      wrappersRoot: '/tmp/wrappers'
    },
    start: (opts) => {
      observedLaunchTimeoutMs = opts.launchTimeoutMs
      return {
        done: Promise.resolve({ success: true, exitCode: 0, output: '' }),
        cancel: () => {}
      }
    }
  })
  assert.equal(observedLaunchTimeoutMs, 300_000)
})

test('direct method intents and completion verification match hyphenated and server-level MCP calls without binding unrelated CSV inputs', async () => {
  const { extractDirectMethodIntents, buildDirectVerificationSummary } =
    await import('../src/main/agent/engine/phi-extension/lib/direct-method-intents')
  const { extractToolResultReceipt } =
    await import('../src/main/agent/engine/phi-extension/lib/tool-receipt-extractor')
  const { ExecutionEvidenceStore } =
    await import('../src/main/agent/engine/phi-extension/lib/execution-evidence')
  const { findForbiddenIntentViolation } =
    await import('../src/main/agent/engine/phi-extension/lib/tool-receipt-extractor')

  const knownCapabilities = [
    { kind: 'mcp' as const, id: 'omics-sniffer', source: 'official_package' as const },
    {
      kind: 'mcp' as const,
      id: 'omics-sniffer/search_omics_datasets',
      server: 'omics-sniffer',
      tool: 'search_omics_datasets'
    }
  ]

  const extracted = extractDirectMethodIntents({
    prompt:
      'In this remote SSH project: (1) use read to read data/metrics.csv, (2) use bash to run hostname && pwd, and (3) call one read-only tool from the omics-sniffer MCP server (e.g. TP53).',
    sessionRunId: 'direct_1',
    knownCapabilities
  })
  assert.equal(extracted.intents.length, 1)
  assert.deepEqual(extracted.intents[0]?.target, {
    kind: 'mcp',
    server: 'omics-sniffer',
    tool: '*'
  })
  assert.equal(extracted.intents[0]?.scope, undefined)

  const store = new ExecutionEvidenceStore()
  const wrongServerReceipt = extractToolResultReceipt({
    rawToolName: 'mcp__pubmed_search_articles',
    rawArgs: { query: 'TP53' },
    effectiveToolName: 'mcp__pubmed_search_articles',
    effectiveArgs: { query: 'TP53' },
    toolCallId: 'tc_wrong',
    resultText: '{"items":[]}',
    isError: false
  })
  if (wrongServerReceipt) store.ingestReceipt(wrongServerReceipt)
  const beforeRightCall = buildDirectVerificationSummary({
    sessionRunId: 'direct_1',
    intents: extracted.intents,
    executions: store.listExecutions()
  })
  assert.equal(beforeRightCall.canComplete, false)

  const rightReceipt = extractToolResultReceipt({
    rawToolName: 'mcp__omics_sniffer_search_omics_datasets',
    rawArgs: { query: 'TP53', limit: 3 },
    effectiveToolName: 'mcp__omics_sniffer_search_omics_datasets',
    effectiveArgs: { query: 'TP53', limit: 3 },
    toolCallId: 'tc_right',
    resultText: '{"entity_type":"page","items":[{"id":"ORCS:2479"}]}',
    isError: false
  })
  assert.ok(rightReceipt)
  store.ingestReceipt(rightReceipt)
  const afterRightCall = buildDirectVerificationSummary({
    sessionRunId: 'direct_1',
    intents: extracted.intents,
    executions: store.listExecutions()
  })
  assert.equal(afterRightCall.canComplete, true)
  assert.deepEqual(afterRightCall.violations, [])

  const forbidden = extractDirectMethodIntents({
    prompt: 'Do not use omics-sniffer in this run.',
    sessionRunId: 'direct_2',
    knownCapabilities
  })
  const violation = findForbiddenIntentViolation({
    effectiveToolName: 'mcp__omics_sniffer_search_omics_datasets',
    effectiveArgs: { query: 'TP53' },
    intents: forbidden.intents
  })
  assert.ok(violation)
})

test('remote preflight rejects mamba 0.x/1.x for conda.useMamba, discovers managed micromamba under remoteCacheRoot, and classifies conda env errors', async () => {
  const { execFileSync } = await import('node:child_process')
  const { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { buildRemotePreflightScript, parseRemotePreflightCondaTool } =
    await import('../src/main/agent/wrappers/composition/remote-config')
  const { isContainerOrEnvironmentFailureLog } =
    await import('../src/main/agent/wrappers/remote-runtime-guidance')

  assert.equal(
    isContainerOrEnvironmentFailureLog(
      'Failed to create Conda environment\n  command: mamba env create --yes --prefix /tmp/env\n  mamba: error: unrecognized arguments: --yes'
    ),
    true
  )

  const dir = mkdtempSync(join(tmpdir(), 'phi-mamba0-'))
  try {
    const hostBin = join(dir, 'host-bin')
    const cacheRoot = join(dir, 'facility-runtime')
    const mmDir = join(cacheRoot, 'bin', 'micromamba-2.9.0-0')
    mkdirSync(hostBin, { recursive: true })
    mkdirSync(mmDir, { recursive: true })
    writeFileSync(
      join(hostBin, 'nextflow'),
      '#!/bin/sh\nif [ "$1" = "-version" ]; then echo "version 25.10.4"; fi\n'
    )
    chmodSync(join(hostBin, 'nextflow'), 0o755)
    writeFileSync(join(hostBin, 'java'), '#!/bin/sh\necho "openjdk 21"\n')
    chmodSync(join(hostBin, 'java'), 0o755)
    writeFileSync(join(hostBin, 'mamba'), '#!/bin/sh\necho "mamba 0.26.0"\necho "conda 23.3.1"\n')
    chmodSync(join(hostBin, 'mamba'), 0o755)
    writeFileSync(join(hostBin, 'conda'), '#!/bin/sh\necho "conda 23.3.1"\n')
    chmodSync(join(hostBin, 'conda'), 0o755)
    writeFileSync(join(mmDir, 'micromamba'), '#!/bin/sh\necho "2.9.0"\n')
    chmodSync(join(mmDir, 'micromamba'), 0o755)

    const script = buildRemotePreflightScript({
      hpc: {
        scheduler: 'local',
        runtime: 'conda',
        nextflowBin: join(hostBin, 'nextflow'),
        remoteCacheRoot: cacheRoot
      },
      profile: 'conda',
      workspaceRoot: dir
    })
    const out = execFileSync('/bin/bash', ['-c', script], {
      env: { HOME: dir, PATH: `${hostBin}:/usr/bin:/bin` },
      encoding: 'utf8'
    })
    assert.equal(parseRemotePreflightCondaTool(out), 'micromamba')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
