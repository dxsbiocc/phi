import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildEnvDiagnoseTool,
  handleEnvironmentDiagnoseRequest
} from '../src/main/agent/content/env-diagnose-tool'
import {
  isUnmanagedBashPackageInstall,
  unmanagedPackageInstallReason
} from '../src/main/agent/engine/phi-extension/lib/execution-harness'
import { assessToolCallRisk } from '../src/main/agent/engine/phi-extension/lib/risk-classifier'
import {
  buildRemoteHostProbeScript,
  parseRemoteHostProbeOutput
} from '../src/main/agent/environment/remote-diagnose'
import { formatDiagnosticReportSummary } from '../src/main/agent/environment/diagnose-format'
import {
  classifyRemoteBuildFailure,
  formatRemoteBuildFailure
} from '../src/main/agent/remote-runtime/build-failure-diagnostics'
import { RemoteEnvironmentService } from '../src/main/agent/remote-runtime/environment-service'
import {
  buildRemoteRSpecInstallScript,
  installRemoteRSpecPackages
} from '../src/main/agent/remote-runtime/r-yaml-environment'
import {
  bindSessionPayload,
  environmentDigest,
  handleFromRecord,
  resolveRemoteEnvPythonPath,
  uvEnvironmentDigest,
  type EnvironmentRecord
} from '../src/main/agent/remote-runtime/environment-record'
import {
  buildEnvRequestTool,
  type EnvRequestBinding
} from '../src/main/agent/content/env-request-tool'
import { requestProjectEnvironment } from '../src/main/agent/content/env-request'
import { buildSkillRunTool } from '../src/main/agent/content/skill-tools'
import {
  classifyBindingEcosystem,
  deriveManagedEnvExtensionFromBinding,
  mergeCrossEcosystemSshBinding
} from '../src/main/agent/engine/phi-extension/lib/eval-env-guard'
import {
  isCompatibleSupersetRecord,
  selectBestSupersetRecord
} from '../src/main/agent/remote-runtime/superset-reuse'
import { condaMatchSpecToPep508 } from '../src/main/agent/remote-runtime/uv-environment'
import type { RemoteRuntimeWorkspace } from '../src/main/agent/remote-runtime/types'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol/host-capabilities'
import {
  formatInlineRemoteEnvSummary,
  isOrphanedRemoteEnvironment,
  matchesRemoteEnvironmentQuery
} from '../src/renderer/src/features/wrapper/lib/remoteManagedEnvironments'
import type { RemoteManagedEnvironmentEntry } from '../src/shared/remoteEnvironmentTypes'

function runPosixShell(script: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-s'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
    child.stdin.end(script)
  })
}

test('unmanaged package install guard blocks wrapped R/conda/pip installs and aligns with risk-classifier', () => {
  const activeTools = new Set(['env_diagnose', 'env_request', 'env_build', 'capability_search'])
  const blockedCommands = [
    // Exact commands that previously bypassed the guard in a-11-2:
    `cd /tmp/task && mkdir -p logs && nohup Rscript -e 'options(repos="https://cloud.r-project.org"); install.packages("WGCNA", Ncpus=8)' > logs/install.log 2>&1 &`,
    `cd /tmp/task && mkdir -p rlib && nohup Rscript -e '.libPaths("rlib"); install.packages("WGCNA", lib="rlib")' > logs/install.log 2>&1 &`,
    `cd /tmp/task && ls rlib | wc -l && USE_BUNDLED_LIBUV=1 Rscript -e 'install.packages(c("fs","WGCNA"), lib="rlib")'`,
    `cd /tmp/task && Rscript -e 'BiocManager::install(c("impute","preprocessCore"))'`,
    // Additional wrapper & path variants:
    `timeout 60 /usr/bin/Rscript -e 'remotes::install_github("foo/bar")'`,
    `timeout --signal TERM 60 Rscript -e 'install.packages("WGCNA")'`,
    `env -u R_LIBS_USER Rscript -e 'install.packages("WGCNA")'`,
    `nice -n 10 R CMD INSTALL mypkg_1.0.tar.gz`,
    `R --vanilla CMD INSTALL mypkg_1.0.tar.gz`,
    `sudo env PIP_CACHE_DIR=/tmp pip3 install scanpy`,
    `pip3 --no-cache-dir install scanpy`,
    `python3 -u -m pip install scanpy`,
    `uv --directory /tmp pip install scanpy`,
    `conda -n base install r-wgcna -y`,
    `nohup micromamba create -n adhoc r-wgcna -y`,
    `conda env create -f environment.yml`,
    `mamba env update -n bio -f env.yml`,
    `phi-r -e 'install.packages("WGCNA")'`,
    `phi-python -m pip install scanpy`,
    `bash -c 'pip install scanpy'`,
    `sh -lc 'Rscript -e "install.packages(\\"WGCNA\\")"'`,
    `sh -ec 'conda install -y r-wgcna'`
  ]

  for (const command of blockedCommands) {
    assert.equal(
      isUnmanagedBashPackageInstall(command),
      true,
      `Expected guard to detect unmanaged install: ${command}`
    )
    const reason = unmanagedPackageInstallReason('bash', { command }, activeTools)
    assert.ok(reason, `Expected unmanagedPackageInstallReason for: ${command}`)
    assert.match(reason, /env_diagnose\(topic="managed", package="<pkg>"\)/)
    assert.match(reason, /`env_request`/)

    const risk = assessToolCallRisk('bash', { command }, { cwd: '/tmp/task' })
    const expectedRisk =
      risk.reasons.includes('unmanaged_host_pkg_install') ||
      (command.startsWith('sudo ') && risk.reasons.includes('privilege_escalation'))
    assert.ok(
      expectedRisk,
      `Expected risk-classifier to flag unmanaged_host_pkg_install (or privilege_escalation for sudo) for: ${command} (got: ${risk.reasons.join(',')})`
    )
  }

  // Legitimate read-only / execution / dry-run commands must NOT be blocked:
  const allowedCommands = [
    `Rscript wgcna_pipeline.R`,
    `python3 -c "import pandas; print(pandas.__version__)"`,
    `pip install --dry-run scanpy`,
    `pip install --help`,
    `conda list`
  ]
  for (const command of allowedCommands) {
    assert.equal(
      isUnmanagedBashPackageInstall(command),
      false,
      `Expected guard to allow command: ${command}`
    )
  }

  // eval shell-magic installs (!pip / !conda) are also blocked
  assert.ok(unmanagedPackageInstallReason('eval', { code: '!pip install scanpy' }, activeTools))
  assert.ok(
    unmanagedPackageInstallReason('eval', { code: '!mamba install -y r-wgcna' }, activeTools)
  )
})

test('env_diagnose probes remote env packages and filters by package name across R/Bioconductor variants', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-remote-diag-pkgs-'))
  try {
    const envWgcna = join(
      root,
      'envs',
      '4558d2cbb0725019685fd81ab5c8370c6c8465636c71f4c8c0caf31d9f8c7881'
    )
    const envPy = join(
      root,
      'envs',
      '0a784d2c7dd400bbcc504b792959420fb199f7117cbc35d2756720a29c8b810b'
    )
    mkdirSync(join(envWgcna, 'bin'), { recursive: true })
    mkdirSync(join(envPy, 'bin'), { recursive: true })
    writeFileSync(join(envWgcna, 'bin', 'R'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(join(envPy, 'bin', 'python3'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    writeFileSync(
      join(envWgcna, '.phi-remote-env.json'),
      JSON.stringify(
        {
          ref: 'project:remote-4558d2cbb0725019',
          baseRef: 'phi:r@1',
          envId: '4558d2cbb0725019685fd81ab5c8370c6c8465636c71f4c8c0caf31d9f8c7881',
          name: 'remote-4558d2cbb0725019',
          prefix: envWgcna,
          packages: ['r-base', 'r-wgcna=1.74.*', 'bioconductor-impute', 'r-ggplot2'],
          added: ['r-wgcna=1.74.*', 'bioconductor-impute'],
          channels: ['conda-forge', 'bioconda']
        },
        null,
        2
      )
    )
    writeFileSync(
      join(envPy, '.phi-remote-env.json'),
      JSON.stringify({
        ref: 'project:remote-0a784d2c7dd400bb',
        baseRef: 'phi:python@1',
        envId: '0a784d2c7dd400bbcc504b792959420fb199f7117cbc35d2756720a29c8b810b',
        name: 'remote-0a784d2c7dd400bb',
        prefix: envPy,
        packages: ['python=3.11', 'scanpy', 'anndata'],
        added: ['scanpy'],
        channels: ['conda-forge']
      })
    )

    const script = buildRemoteHostProbeScript({ configuredRuntimeRoot: root })
    const stdout = execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8' })
    const probe = parseRemoteHostProbeOutput(
      stdout,
      {
        hostProfileId: 'gpu-1',
        hostAlias: 'gpu',
        hostLabel: 'GPU',
        configuredRuntimeRoot: root
      },
      new Date().toISOString()
    )

    assert.equal(probe.managedEnvironments.length, 2)
    const wgcnaEntry = probe.managedEnvironments.find((e) => e.dirName.startsWith('4558d2cb'))
    assert.ok(wgcnaEntry)
    assert.equal(wgcnaEntry.baseRef, 'phi:r@1')
    assert.deepEqual(wgcnaEntry.addedPackages, ['r-wgcna=1.74.*', 'bioconductor-impute'])
    assert.ok(
      script.indexOf('phi_probe_cluster') < script.indexOf('for phi_ed in "$phi_rt"/envs/*'),
      'cluster probe must run before ENV= loop so large env lists cannot truncate cluster info'
    )

    // Validate through RPC handler + kernel protocol schema + tool formatting
    const params = {
      runtimeSessionId: 'rt-1',
      cwd: '/data/tasks/a-11-2',
      topic: 'managed' as const,
      package: 'WGCNA'
    }
    KERNEL_HOST_CAPABILITY_REGISTRY['environments.diagnose'].params.parse(params)
    const report = await handleEnvironmentDiagnoseRequest(params, { remoteHost: probe })
    KERNEL_HOST_CAPABILITY_REGISTRY['environments.diagnose'].result.parse(report)

    const summary = formatDiagnosticReportSummary(report)
    assert.match(summary, /匹配包 "WGCNA"：1\/2/)
    assert.match(summary, /base: phi:r@1; added: r-wgcna=1\.74\.\*, bioconductor-impute/)
    assert.doesNotMatch(summary, /scanpy/)

    // Verify tool wrapper forwards `package` parameter end-to-end
    let receivedParams: Record<string, unknown> | undefined
    const tool = buildEnvDiagnoseTool(
      async (_method, reqParams) => {
        receivedParams = reqParams
        return report
      },
      { runtimeSessionId: 'rt-1' }
    )
    const toolResult = await tool.execute(
      'tc-diag-1',
      { topic: 'managed', package: 'WGCNA' },
      undefined,
      { cwd: '/data/tasks/a-11-2' } as never
    )
    assert.equal(receivedParams?.package, 'WGCNA')
    assert.match(toolResult.content[0]?.text ?? '', /匹配包 "WGCNA"：1\/2/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('RemoteEnvironmentService reuses compatible host superset without running micromamba create', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-superset-reuse-'))
  try {
    const channels = ['conda-forge', 'bioconda']
    const supersetPkgs = ['r-base', 'r-wgcna', 'bioconductor-impute', 'r-ggplot2']
    const supersetEnvId = environmentDigest(supersetPkgs, channels)
    const supersetPrefix = join(root, 'envs', supersetEnvId)
    mkdirSync(join(supersetPrefix, 'conda-meta'), { recursive: true })
    writeFileSync(join(supersetPrefix, 'conda-meta', 'history'), '# ready\n')

    const supersetRecord: EnvironmentRecord = {
      ref: `project:remote-${supersetEnvId.slice(0, 16)}`,
      baseRef: 'phi:r@1',
      envId: supersetEnvId,
      name: `remote-${supersetEnvId.slice(0, 16)}`,
      prefix: supersetPrefix,
      packages: supersetPkgs,
      added: ['r-wgcna', 'bioconductor-impute', 'r-ggplot2'],
      channels
    }
    writeFileSync(join(supersetPrefix, '.phi-remote-env.json'), JSON.stringify(supersetRecord))

    let micromambaCalls = 0
    const workspace: RemoteRuntimeWorkspace = {
      hostId: 'gpu-1',
      projectRoot: join(root, 'project-b'),
      runtimeRoot: root,
      micromambaPath: '/usr/local/bin/micromamba',
      runtimeHost: {
        capabilities: () => ({ platform: { os: 'linux', arch: 'x64' } })
      } as never,
      projectHost: {
        exec: {
          run: async () => {
            micromambaCalls += 1
            throw new Error(
              'micromamba create must not be called when a compatible superset exists'
            )
          }
        }
      } as never,
      execWithInput: async (script) => runPosixShell(script)
    }

    const service = new RemoteEnvironmentService({
      openWorkspace: async () => workspace,
      micromambaVersion: '2.10.0',
      confirm: async () => true,
      resolveBaseEnvironment: async () => ({
        packages: ['r-base'],
        channels
      })
    })

    const result = await service.request({
      runtimeSessionId: 'rt-b',
      environment: 'phi:r@1',
      packages: ['r-wgcna'],
      reason: 'Run WGCNA co-expression analysis'
    })

    assert.equal(micromambaCalls, 0)
    assert.equal('error' in result ? result.error : undefined, undefined)
    assert.ok('envId' in result && result.envId === supersetEnvId, JSON.stringify(result))
    assert.match(result.notice ?? '', /Reused existing compatible remote environment/)

    // Verify safety invariants: mismatched baseRef or version pin must NOT reuse
    const wrongBaseTarget: EnvironmentRecord = {
      ...supersetRecord,
      envId: 'a'.repeat(64),
      baseRef: 'phi:python@1',
      packages: ['r-base', 'r-wgcna']
    }
    assert.equal(isCompatibleSupersetRecord(supersetRecord, wrongBaseTarget), false)

    const pinnedTarget: EnvironmentRecord = {
      ...supersetRecord,
      envId: 'b'.repeat(64),
      packages: ['r-base', 'r-wgcna=1.73']
    }
    assert.equal(isCompatibleSupersetRecord(supersetRecord, pinnedTarget), false)

    // Channel-pinned requirement must not match un-channeled candidate spec
    const channelPinnedTarget: EnvironmentRecord = {
      ...supersetRecord,
      envId: 'e'.repeat(64),
      packages: ['r-base', 'bioconda::r-wgcna']
    }
    assert.equal(isCompatibleSupersetRecord(supersetRecord, channelPinnedTarget), false)

    // Tampered candidate marker (envId mismatch or malformed fields) must be rejected safely
    assert.equal(
      isCompatibleSupersetRecord({ ...supersetRecord, envId: 'f'.repeat(64) }, pinnedTarget),
      false
    )
    assert.equal(
      isCompatibleSupersetRecord(
        { ...supersetRecord, channels: undefined as unknown as string[] },
        pinnedTarget
      ),
      false
    )

    // PEP 503 normalization for uv backend (scikit_learn <-> scikit-learn)
    const uvLockSha256 = '1'.repeat(64)
    const uvCandAdded = ['scikit-learn', 'scanpy']
    const uvCandId = uvEnvironmentDigest(uvLockSha256, '3.12', uvCandAdded)
    const uvCandidate: EnvironmentRecord = {
      backend: 'uv',
      ref: `project:remote-${uvCandId.slice(0, 16)}`,
      baseRef: 'phi:python@1',
      envId: uvCandId,
      name: `remote-${uvCandId.slice(0, 16)}`,
      prefix: join(root, 'envs', uvCandId),
      packages: ['numpy', ...uvCandAdded],
      added: uvCandAdded,
      channels: ['pypi'],
      uvLockSha256,
      pythonVersion: '3.12'
    }
    const uvTargetAdded = ['scikit_learn']
    const uvTarget: EnvironmentRecord = {
      ...uvCandidate,
      envId: uvEnvironmentDigest(uvLockSha256, '3.12', uvTargetAdded),
      added: uvTargetAdded,
      packages: ['numpy', ...uvTargetAdded]
    }
    assert.equal(isCompatibleSupersetRecord(uvCandidate, uvTarget), true)

    // Minimal superset preference: smaller compatible env wins over bloated env
    const bloatedPkgs = [...supersetPkgs, 'r-dplyr', 'r-tidyr']
    const bloatedEnvId = environmentDigest(bloatedPkgs, channels)
    const bloatedRecord: EnvironmentRecord = {
      ...supersetRecord,
      envId: bloatedEnvId,
      packages: bloatedPkgs
    }
    const subsetTarget: EnvironmentRecord = {
      ...supersetRecord,
      envId: 'd'.repeat(64),
      packages: ['r-base', 'r-wgcna']
    }
    const chosen = selectBestSupersetRecord([bloatedRecord, supersetRecord], subsetTarget)
    assert.equal(chosen?.envId, supersetEnvId)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remoteManagedEnvironments helpers identify orphaned envs, match packages, and format inline summaries', () => {
  const baseEntry: RemoteManagedEnvironmentEntry = {
    envId: '4558d2cbb0725019685fd81ab5c8370c6c8465636c71f4c8c0caf31d9f8c7881',
    ref: 'project:remote-4558d2cbb0725019',
    baseRef: 'phi:r@1',
    name: 'remote-4558d2cbb0725019',
    backend: 'conda',
    runtimeKind: 'r',
    prefix: '/home/u/.phi/runtime/envs/4558d2cb',
    state: 'ready',
    sizeBytes: 120 * 1024 * 1024,
    aliases: [],
    packages: ['r-base', 'r-wgcna', 'bioconductor-impute'],
    added: ['r-wgcna', 'bioconductor-impute'],
    rPackages: [],
    sourcePackageCount: 0
  }

  // Unreferenced project:* env is orphaned; aliased or official phi:/plugin: base is NOT
  assert.equal(isOrphanedRemoteEnvironment(baseEntry), true)
  assert.equal(isOrphanedRemoteEnvironment({ ...baseEntry, aliases: ['phi:r@1'] }), false)
  assert.equal(isOrphanedRemoteEnvironment({ ...baseEntry, ref: 'phi:r@1', aliases: [] }), false)
  assert.equal(isOrphanedRemoteEnvironment({ ...baseEntry, ref: 'plugin:viz', aliases: [] }), false)
  // Incomplete env is always orphaned
  assert.equal(
    isOrphanedRemoteEnvironment({ ...baseEntry, ref: 'phi:r@1', state: 'incomplete' }),
    true
  )

  // Package matching handles bare R/Bioconductor names
  assert.equal(matchesRemoteEnvironmentQuery(baseEntry, 'WGCNA'), true)
  assert.equal(matchesRemoteEnvironmentQuery(baseEntry, 'impute'), true)
  assert.equal(matchesRemoteEnvironmentQuery(baseEntry, 'phi:r@1'), true)
  assert.equal(matchesRemoteEnvironmentQuery(baseEntry, 'scanpy'), false)

  // Inline summary surfaces baseRef and added packages
  assert.equal(formatInlineRemoteEnvSummary(baseEntry), 'phi:r@1 · r-wgcna, bioconductor-impute')
})

test('Phase 4: env_diagnose emits reuse-binding hint for matched remote envs and skips plugin bases', () => {
  const summary = formatDiagnosticReportSummary({
    platform: { os: 'darwin', arch: 'arm64' },
    hostDependencies: [],
    managedEnvironments: [],
    packageQuery: 'WGCNA',
    remoteHost: {
      hostId: 'gpu-1',
      hostAlias: 'gpu',
      hostLabel: 'GPU',
      os: 'linux',
      arch: 'x86_64',
      resolvedRuntimeRoot: '/home/u/.phi/runtime',
      tools: [],
      managedEnvironments: [
        {
          name: 'plugin-bio-1111',
          ref: 'plugin:bio',
          path: '/home/u/.phi/runtime/envs/1111',
          interpreters: ['R'],
          packages: ['r-wgcna']
        },
        {
          name: '4558d2cbb0725019',
          ref: 'project:remote-4558d2cbb0725019',
          baseRef: 'phi:r@1',
          path: '/home/u/.phi/runtime/envs/4558d2cb',
          interpreters: ['R', 'Rscript'],
          addedPackages: ['r-wgcna', 'bioconductor-impute'],
          packages: ['r-base', 'r-wgcna', 'bioconductor-impute']
        }
      ]
    }
  })

  assert.match(summary, /复用绑定提示：请勿硬编码上述绝对路径/)
  assert.match(summary, /env_request\(environment="phi:r@1", packages=\["r-wgcna"\]\)/)
})

test('Phase 4: classifyRemoteBuildFailure and RemoteEnvironmentService classify build failures cleanly', async () => {
  const pkgMiss = classifyRemoteBuildFailure(
    'error libmamba Could not solve for environment specs\nThe following package could not be installed\n└─ WGCNA does not exist (perhaps a typo or a missing channel).\nnothing provides requested WGCNA',
    'conda'
  )
  assert.equal(pkgMiss.category, 'package_not_found')
  assert.equal(pkgMiss.retryable, false)
  assert.equal(pkgMiss.offendingSpec, 'WGCNA')
  assert.match(pkgMiss.guidance, /r-<lowercase>/)

  const conflict = classifyRemoteBuildFailure(
    'error libmamba Could not solve for environment specs\n└─ r-base 4.4.* is not installable because it conflicts with r-foo',
    'conda'
  )
  assert.equal(conflict.category, 'solver_conflict')
  assert.equal(conflict.retryable, false)

  const netErr = classifyRemoteBuildFailure(
    'HTTP 503 Service Unavailable while fetching repodata',
    'uv'
  )
  assert.equal(netErr.category, 'transient_network')
  assert.equal(netErr.retryable, true)
  assert.match(netErr.guidance, /shared remote cache/i)

  // Normal openssl / repodata lines in an unrelated error must NOT be misclassified as transient_network
  const opensslErr = classifyRemoteBuildFailure(
    'conda-forge/linux-64 repodata.json loaded\nBuild failed compiling against openssl-3.3.1',
    'conda'
  )
  assert.equal(opensslErr.category, 'unknown')
  assert.equal(opensslErr.retryable, false)

  const diskErr = classifyRemoteBuildFailure('OSError: [Errno 28] No space left on device', 'uv')
  assert.equal(diskErr.category, 'capacity_or_permission')
  assert.equal(diskErr.retryable, false)

  const formattedUv = formatRemoteBuildFailure({
    backend: 'uv',
    label: 'extra package installation',
    detail: 'No matching distribution found for not-a-real-pkg',
    exitCode: 1
  })
  assert.match(formattedUv, /^Remote uv extra package installation failed on the server:/)
  assert.match(formattedUv, /\[package_not_found\]/)

  // End-to-end through RemoteEnvironmentService.request (production entry point)
  // Even when micromamba stderr includes normal repodata.json / openssl lines alongside
  // `nothing provides requested WGCNA`, it must NOT misroute to `--offline` retry and swallow
  // the real `[package_not_found]` diagnosis.
  const root = mkdtempSync(join(tmpdir(), 'phi-p4-fail-'))
  try {
    mkdirSync(join(root, 'envs'), { recursive: true })
    let runCalls = 0
    const workspace: RemoteRuntimeWorkspace = {
      hostId: 'gpu-1',
      projectRoot: join(root, 'proj'),
      runtimeRoot: root,
      micromambaPath: '/usr/local/bin/micromamba',
      runtimeHost: {
        capabilities: () => ({ platform: { os: 'linux', arch: 'x64' } })
      } as never,
      projectHost: {
        exec: {
          run: async () => {
            runCalls += 1
            return {
              code: 1,
              stdout: 'conda-forge/linux-64 repodata.json\nopenssl-3.3.1',
              stderr: 'error libmamba nothing provides requested WGCNA'
            }
          }
        }
      } as never,
      execWithInput: async (script) => runPosixShell(script)
    }
    const service = new RemoteEnvironmentService({
      openWorkspace: async () => workspace,
      micromambaVersion: '2.10.0',
      confirm: async () => true,
      resolveBaseEnvironment: async () => ({
        packages: ['r-base'],
        channels: ['conda-forge', 'bioconda']
      })
    })
    const res = await service.request({
      runtimeSessionId: 'rt-fail',
      environment: 'phi:r@1',
      packages: ['WGCNA'],
      reason: 'Install WGCNA'
    })
    assert.equal(runCalls, 1, 'package_not_found with repodata/openssl text must not retry offline')
    assert.ok('error' in res && typeof res.error === 'string')
    assert.match(res.error, /\[package_not_found\]/)
    assert.match(res.error, /r-wgcna/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Phase 4: buildRemoteRSpecInstallScript caches versioned CRAN archives and sha256-pinned GitHub tarballs', () => {
  const sha = 'a'.repeat(64)
  const script = buildRemoteRSpecInstallScript({
    runtimeRoot: '/srv/phi/runtime',
    binary: '/srv/phi/runtime/bin/micromamba',
    prefix: '/srv/phi/runtime/envs/demo',
    rSpec: {
      specSha256: 'b'.repeat(64),
      rVersion: '4.4',
      repos: ['https://cloud.r-project.org'],
      packages: [],
      archived: [{ name: 'WGCNA', version: '1.72-5' }],
      github: [
        { name: 'PinnedPkg', repo: 'org/pinned', ref: 'v1.0.0', sha256: sha },
        { name: 'MovingPkg', repo: 'org/moving', ref: 'main' }
      ]
    }
  })

  assert.match(script, /phi_cache_dir='\/srv\/phi\/runtime\/cache\/r-spec'/)
  assert.match(script, /archived-WGCNA-1\.72-5\.tar\.gz/)
  assert.match(script, new RegExp(`${sha}\\.tar\\.gz`))
  // Unpinned GitHub ref without sha256 must NOT write to shared cache
  assert.doesNotMatch(script, /gh-MovingPkg\.tar\.gz.*phi_cache_file/)
})

test('Phase 5: remote-diagnose extracts top-level name/ref and merges nested rSpec packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-p5-diag-'))
  try {
    const envDir = join(
      root,
      'envs',
      'df939dfdd8e125304cf57a32b23dab35b1e662faee6e6bab9e4272592b89f3be'
    )
    mkdirSync(join(envDir, 'bin'), { recursive: true })
    writeFileSync(join(envDir, 'bin', 'Rscript'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(
      join(envDir, '.phi-remote-env.json'),
      JSON.stringify(
        {
          baseRef: 'phi:r@1',
          ref: 'project:remote-df939dfdd8e12530',
          envId: 'df939dfdd8e125304cf57a32b23dab35b1e662faee6e6bab9e4272592b89f3be',
          name: 'remote-df939dfdd8e12530',
          packages: ['r-base', 'c-compiler'],
          channels: ['conda-forge', 'bioconda'],
          added: [],
          rSpec: {
            specSha256: 'c'.repeat(64),
            rVersion: '4.4',
            repos: ['https://cloud.r-project.org'],
            packages: ['DESeq2', 'clusterProfiler', 'org.Hs.eg.db'],
            archived: [{ name: 'WGCNA', version: '1.72-5' }],
            github: [{ name: 'tidyestimate', repo: 'kaijieli/tidyestimate', ref: '1.1.1' }]
          }
        },
        null,
        2
      )
    )

    const script = buildRemoteHostProbeScript({ configuredRuntimeRoot: root })
    const stdout = execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8' })
    const parsed = parseRemoteHostProbeOutput(
      stdout,
      { hostProfileId: 'ssh:gpu', hostAlias: 'gpu', hostLabel: 'GPU' },
      '2026-12-24T08:45:00Z'
    )

    assert.equal(parsed.managedEnvironments.length, 1)
    const env = parsed.managedEnvironments[0]
    assert.equal(env.name, 'remote-df939dfdd8e12530')
    assert.equal(env.ref, 'project:remote-df939dfdd8e12530')
    assert.equal(env.baseRef, 'phi:r@1')
    assert.ok(env.packages?.includes('DESeq2'))
    assert.ok(env.packages?.includes('clusterProfiler'))
    assert.ok(env.packages?.includes('org.Hs.eg.db'))
    assert.ok(env.packages?.includes('WGCNA'))
    assert.ok(env.packages?.includes('tidyestimate'))
    const diagSummary = formatDiagnosticReportSummary({
      platform: { os: 'darwin', arch: 'arm64' },
      hostDependencies: [],
      managedEnvironments: [],
      remoteHosts: [],
      packageQuery: 'clusterProfiler, bioconductor-org.hs.eg.db',
      remoteHost: parsed
    })
    assert.match(diagSummary, /命中 2\/2：clusterProfiler, bioconductor-org\.hs\.eg\.db/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Phase 5: env_diagnose ranks multi-package matches by coverage and emits binding hint on full hit', () => {
  const remoteHost = {
    hostId: 'gpu-1',
    hostAlias: 'gpu',
    hostLabel: 'GPU',
    os: 'linux',
    arch: 'x86_64',
    resolvedRuntimeRoot: '/home/u/.phi/runtime',
    tools: [],
    managedEnvironments: [
      {
        name: 'remote-small',
        ref: 'project:remote-small',
        baseRef: 'phi:r@1',
        path: '/home/u/.phi/runtime/envs/small',
        interpreters: ['R'],
        packages: ['r-base', 'bioconductor-deseq2', 'r-readxl']
      },
      {
        name: 'remote-rich',
        ref: 'project:remote-rich',
        baseRef: 'phi:r@1',
        path: '/home/u/.phi/runtime/envs/rich',
        interpreters: ['R'],
        packages: ['r-base', 'DESeq2', 'clusterProfiler', 'org.Hs.eg.db']
      }
    ]
  }

  const partialSummary = formatDiagnosticReportSummary({
    platform: { os: 'darwin', arch: 'arm64' },
    hostDependencies: [],
    managedEnvironments: [],
    packageQuery: 'DESeq2, clusterProfiler, org.Hs.eg.db, readxl',
    remoteHost
  })
  assert.match(partialSummary, /多包匹配/)
  const richIdx = partialSummary.indexOf('remote-rich')
  const smallIdx = partialSummary.indexOf('remote-small')
  assert.ok(richIdx > 0 && smallIdx > richIdx, 'higher coverage env must rank first')
  assert.match(partialSummary, /命中 3\/4：DESeq2, clusterProfiler, org\.Hs\.eg\.db；缺：readxl/)
  assert.match(partialSummary, /覆盖度提示：最高可复用命中 3\/4/)

  // Name-only match must NOT emit a fake env_request(packages=["spatial"]) binding hint
  const nameOnlySummary = formatDiagnosticReportSummary({
    platform: { os: 'darwin', arch: 'arm64' },
    hostDependencies: [],
    managedEnvironments: [],
    remoteHosts: [],
    packageQuery: 'spatial',
    remoteHost: {
      ...remoteHost,
      managedEnvironments: [
        {
          dirName: 'spatial-env',
          name: 'spatial-analysis',
          ref: 'project:spatial-analysis',
          baseRef: 'phi:python@1',
          path: '/home/u/.phi/runtime/envs/spatial-env',
          interpreters: ['python'],
          packages: ['python=3.11', 'scanpy']
        }
      ]
    }
  })
  assert.match(nameOnlySummary, /匹配包 "spatial"：1\/1/)
  assert.doesNotMatch(nameOnlySummary, /复用绑定提示/)

  // Partial multi-package match should skip plugin:* top hit and recommend the reusable phi:* env
  const pluginShadowSummary = formatDiagnosticReportSummary({
    platform: { os: 'darwin', arch: 'arm64' },
    hostDependencies: [],
    managedEnvironments: [],
    remoteHosts: [],
    packageQuery: 'DESeq2, clusterProfiler, readxl',
    remoteHost: {
      ...remoteHost,
      managedEnvironments: [
        {
          dirName: 'plugin-top',
          name: 'bulk-rna-seq',
          ref: 'plugin:bulk-rna-seq',
          path: '/home/u/.phi/runtime/envs/plugin-top',
          interpreters: ['R'],
          packages: ['DESeq2', 'clusterProfiler']
        },
        {
          dirName: 'phi-fallback',
          name: 'remote-r-fallback',
          ref: 'project:remote-r-fallback',
          baseRef: 'phi:r@1',
          path: '/home/u/.phi/runtime/envs/phi-fallback',
          interpreters: ['R'],
          packages: ['r-base', 'bioconductor-deseq2']
        }
      ]
    }
  })
  assert.match(
    pluginShadowSummary,
    /覆盖度提示：最高可复用命中 1\/3（缺：clusterProfiler, readxl）；可优先使用 env_request 基于 phi:r@1/
  )

  const fullSummary = formatDiagnosticReportSummary({
    platform: { os: 'darwin', arch: 'arm64' },
    hostDependencies: [],
    managedEnvironments: [],
    packageQuery: 'DESeq2, clusterProfiler, org.Hs.eg.db',
    remoteHost
  })
  assert.match(fullSummary, /命中 3\/3：DESeq2, clusterProfiler, org\.Hs\.eg\.db/)
  assert.match(
    fullSummary,
    /env_request\(environment="phi:r@1", packages=\["deseq2", "clusterprofiler", "org\.hs\.eg\.db"\]\)/
  )
})

test('Phase 5: Tier-2 superset reuse matches unpinned R/Bioconductor specs against rSpec packages', () => {
  const channels = ['conda-forge', 'bioconda']
  const rSpec = {
    specSha256: 'c'.repeat(64),
    rVersion: '4.4',
    repos: ['https://cloud.r-project.org'],
    packages: ['DESeq2', 'clusterProfiler', 'org.Hs.eg.db'],
    archived: [{ name: 'WGCNA', version: '1.72-5' }],
    github: [{ name: 'tidyestimate', repo: 'kaijieli/tidyestimate', ref: '1.1.1' }]
  }
  const candPkgs = ['r-base', 'c-compiler']
  const candEnvId = environmentDigest(candPkgs, channels, [], rSpec)
  const candidate: EnvironmentRecord = {
    baseRef: 'phi:r@1',
    ref: `project:remote-${candEnvId.slice(0, 16)}`,
    envId: candEnvId,
    name: `remote-${candEnvId.slice(0, 16)}`,
    prefix: `/srv/phi/envs/${candEnvId}`,
    packages: candPkgs,
    channels,
    added: [],
    rSpec
  }

  const makeTarget = (pkgs: string[]): EnvironmentRecord => {
    const id = environmentDigest(pkgs, channels)
    return {
      baseRef: 'phi:r@1',
      ref: `project:remote-${id.slice(0, 16)}`,
      envId: id,
      name: `remote-${id.slice(0, 16)}`,
      prefix: `/srv/phi/envs/${id}`,
      packages: pkgs,
      channels,
      added: pkgs.slice(1)
    }
  }

  assert.equal(
    isCompatibleSupersetRecord(
      candidate,
      makeTarget([
        'r-base',
        'bioconductor-deseq2',
        'bioconductor-clusterprofiler',
        'bioconductor-org.hs.eg.db',
        'r-wgcna'
      ])
    ),
    true
  )
  // Version-pinned or channel-pinned specs must NOT match unversioned rSpec packages
  assert.equal(
    isCompatibleSupersetRecord(candidate, makeTarget(['r-base', 'bioconductor-deseq2=1.42'])),
    false
  )
  assert.equal(
    isCompatibleSupersetRecord(candidate, makeTarget(['r-base', 'bioconda::bioconductor-deseq2'])),
    false
  )
  // Missing package must NOT match
  assert.equal(
    isCompatibleSupersetRecord(
      candidate,
      makeTarget(['r-base', 'bioconductor-deseq2', 'r-readxl'])
    ),
    false
  )

  // selectBestSupersetRecord counts rSpec packages so a lean conda env beats a bloated rSpec env
  const leanCondaPkgs = ['r-base', 'c-compiler', 'bioconductor-deseq2']
  const leanCondaId = environmentDigest(leanCondaPkgs, channels)
  const leanCondaCandidate: EnvironmentRecord = {
    baseRef: 'phi:r@1',
    ref: `project:remote-${leanCondaId.slice(0, 16)}`,
    envId: leanCondaId,
    name: `remote-${leanCondaId.slice(0, 16)}`,
    prefix: `/srv/phi/envs/${leanCondaId}`,
    packages: leanCondaPkgs,
    channels,
    added: ['bioconductor-deseq2']
  }
  const chosen = selectBestSupersetRecord(
    [candidate, leanCondaCandidate],
    makeTarget(['r-base', 'bioconductor-deseq2'])
  )
  assert.equal(chosen?.envId, leanCondaId)
})

test('remote R bindSessionPayload and opaque conda R prefixes classify as r ecosystem for Rscript shim binding', () => {
  const rPayload = bindSessionPayload({
    ref: 'project:remote-4558d2cbb0725019',
    envId: '4558d2cbb0725019685fd81ab5c8370c6c8465636c71f4c8c0caf31d9f8c7881',
    name: 'remote-4558d2cbb0725019',
    prefix: '/srv/phi/envs/4558d2cb',
    packages: ['r-base=4.4.1', 'r-wgcna'],
    channels: ['conda-forge', 'bioconda']
  })
  const rVars = rPayload.variables as Record<string, string>
  assert.equal(rVars.PHI_ENV_RUNTIME, 'r')
  const rExt = deriveManagedEnvExtensionFromBinding({
    ref: rPayload.ref as string,
    variables: rVars
  })
  assert.equal(rExt?.ecosystem, 'r')
  assert.equal(rExt?.prefix, '/srv/phi/envs/4558d2cb')

  const pluginRPayload = bindSessionPayload({
    ref: 'plugin:bulk-rna-seq',
    envId: 'a'.repeat(64),
    name: 'bulk-rna-seq',
    prefix: '/srv/phi/envs/aaaa',
    packages: ['r-base=4.4.1', 'c-compiler'],
    channels: ['conda-forge', 'bioconda']
  })
  assert.equal(
    classifyBindingEcosystem(
      pluginRPayload.ref as string,
      pluginRPayload.variables as Record<string, string>
    ),
    'r'
  )

  const pyPayload = bindSessionPayload({
    backend: 'uv',
    ref: 'project:remote-0a784d2c7dd400bb',
    envId: '0a784d2c7dd400bbcc504b792959420fb199f7117cbc35d2756720a29c8b810b',
    name: 'remote-0a784d2c7dd400bb',
    prefix: '/srv/phi/envs/0a784d2c',
    packages: ['scanpy'],
    channels: ['pypi']
  })
  assert.equal(
    classifyBindingEcosystem(
      pyPayload.ref as string,
      pyPayload.variables as Record<string, string>
    ),
    'python'
  )

  // Fallback on-disk binary probe for legacy opaque R conda prefix without PHI_ENV_RUNTIME
  const root = mkdtempSync(join(tmpdir(), 'phi-r-bind-probe-'))
  try {
    mkdirSync(join(root, 'bin'), { recursive: true })
    writeFileSync(join(root, 'bin', 'Rscript'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    assert.equal(classifyBindingEcosystem('project:remote-legacy1234', { CONDA_PREFIX: root }), 'r')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('unmanaged install guard catches attached -mpip and nested shell flag clusters while ignoring heredoc bodies', () => {
  assert.equal(isUnmanagedBashPackageInstall('python3 -mpip install scanpy'), true)
  assert.equal(isUnmanagedBashPackageInstall('python3 -u -mpip3 install anndata'), true)
  assert.equal(isUnmanagedBashPackageInstall('sh -cx "pip install scanpy"'), true)
  assert.equal(isUnmanagedBashPackageInstall('bash -o pipefail -c "conda install r-wgcna"'), true)
  assert.equal(
    isUnmanagedBashPackageInstall('bash +e -ce "Rscript -e \'install.packages(\\"WGCNA\\")\'"'),
    true
  )
  assert.equal(
    isUnmanagedBashPackageInstall(
      "cat <<'EOF' > README.md\npip install scanpy\nconda install r-wgcna\nEOF"
    ),
    false
  )
  assert.equal(isUnmanagedBashPackageInstall('sh -c -- "pip install scanpy"'), true)
  assert.equal(
    isUnmanagedBashPackageInstall('bash --rcfile /dev/null -c "conda install r-wgcna"'),
    true
  )
  assert.equal(isUnmanagedBashPackageInstall("bash <<'EOF'\npip install scanpy\nEOF"), true)
  assert.equal(
    isUnmanagedBashPackageInstall("Rscript - <<'EOF'\ninstall.packages('WGCNA')\nEOF"),
    true
  )
  assert.equal(isUnmanagedBashPackageInstall("cat <<'EOF' | bash\npip install scanpy\nEOF"), true)
  assert.equal(isUnmanagedBashPackageInstall("bash <<'EOF'\npip install scanpy"), true)
  assert.equal(
    isUnmanagedBashPackageInstall("grep foo <<<bar && bash <<'EOF'\npip install scanpy\nEOF"),
    true
  )
  const pipedRisk = assessToolCallRisk(
    'bash',
    { command: "cat <<'EOF' | bash\npip install scanpy\nEOF" },
    { cwd: '/tmp/project', homeDir: '/tmp/home' }
  )
  assert.equal(pipedRisk.level, 'high')
  assert.ok(pipedRisk.reasons.includes('unmanaged_host_pkg_install'))
})

test('condaMatchSpecToPep508 rejects channel-prefixed R/Bioconductor and conda-channel specs cleanly', () => {
  assert.throws(
    () => condaMatchSpecToPep508('conda-forge::r-wgcna', 'phi:python@1'),
    /Cannot install R\/Bioconductor package/
  )
  assert.throws(
    () => condaMatchSpecToPep508('bioconda::bioconductor-deseq2', 'phi:python@1'),
    /Cannot install R\/Bioconductor package/
  )
  assert.throws(
    () => condaMatchSpecToPep508('conda-forge::scipy=1.13.0', 'phi:python@1'),
    /conda-channel-prefixed package/
  )
})

test('guard and risk classifier catch command substitutions, python/sudo heredocs, and eval R/multi-line installs', () => {
  assert.equal(isUnmanagedBashPackageInstall('echo $(pip install scanpy)'), true)
  assert.equal(isUnmanagedBashPackageInstall('out=`conda install r-wgcna`'), true)
  assert.equal(
    isUnmanagedBashPackageInstall(
      'sudo python3 - <<\'EOF\'\nimport subprocess\nsubprocess.run(["pip", "install", "scanpy"])\nEOF'
    ),
    true
  )

  const ctx = { cwd: '/tmp/project', homeDir: '/tmp/home' }
  const subRisk = assessToolCallRisk('bash', { command: 'echo $(pip install scanpy)' }, ctx)
  assert.equal(subRisk.level, 'high')
  assert.ok(subRisk.reasons.includes('unmanaged_host_pkg_install'))

  const pyHeredocRisk = assessToolCallRisk(
    'bash',
    {
      command:
        'python3 - <<\'EOF\'\nimport subprocess\nsubprocess.run(["pip", "install", "scanpy"])\nEOF'
    },
    ctx
  )
  assert.equal(pyHeredocRisk.level, 'high')
  assert.ok(pyHeredocRisk.reasons.includes('unmanaged_host_pkg_install'))

  const benignSubRisk = assessToolCallRisk('bash', { command: 'echo $(date)' }, ctx)
  assert.equal(benignSubRisk.level, 'moderate')

  const activeTools = new Set(['env_request', 'env_build'])
  assert.ok(
    unmanagedPackageInstallReason('eval', { code: 'install.packages("WGCNA")' }, activeTools)
  )
  assert.ok(
    unmanagedPackageInstallReason(
      'eval',
      { code: '# pass -h for help\n%pip install scanpy\n' },
      activeTools
    )
  )
  assert.equal(
    unmanagedPackageInstallReason('eval', { code: '%pip install --help\n' }, activeTools),
    undefined
  )
  assert.equal(
    unmanagedPackageInstallReason('eval', { code: '%pip list\n%conda list\n' }, activeTools),
    undefined
  )
  assert.ok(
    unmanagedPackageInstallReason(
      'eval',
      { code: 'import os\nos.system("pip install scanpy")\n' },
      activeTools
    )
  )

  // Leading POSIX redirections and bash -O/+O shopt flags cannot bypass guard or risk classifier
  assert.equal(isUnmanagedBashPackageInstall('>/dev/null pip install scanpy'), true)
  assert.equal(isUnmanagedBashPackageInstall('> /tmp/out pip install scanpy'), true)
  assert.equal(isUnmanagedBashPackageInstall('2>&1 conda install r-wgcna'), true)
  assert.equal(isUnmanagedBashPackageInstall("<<'EOF' bash\npip install scanpy\nEOF"), true)
  assert.equal(isUnmanagedBashPackageInstall('bash -O extglob -c "pip install scanpy"'), true)
  assert.equal(isUnmanagedBashPackageInstall('bash +O extglob -c "conda install r-wgcna"'), true)

  const leadingRedirRmRisk = assessToolCallRisk('bash', { command: '</dev/null rm -rf /' }, ctx)
  assert.equal(leadingRedirRmRisk.level, 'high')
  assert.ok(leadingRedirRmRisk.reasons.includes('destructive_delete'))

  const leadingHeredocRisk = assessToolCallRisk(
    'bash',
    { command: "<<'EOF' bash\npip install scanpy\nEOF" },
    ctx
  )
  assert.equal(leadingHeredocRisk.level, 'high')
  assert.ok(leadingHeredocRisk.reasons.includes('unmanaged_host_pkg_install'))
})

test('installRemoteRSpecPackages classifies root cause appearing earlier than the last 10 stderr lines', async () => {
  const trailingNoise = Array.from({ length: 15 }, (_, idx) => `detail line ${idx}`).join('\n')
  const fakeWorkspace = {
    runtimeRoot: '/srv/phi',
    projectRoot: '/srv/proj',
    execWithInput: async () => ({
      code: 34,
      stdout: '',
      stderr: `Error: No space left on device\n${trailingNoise}\nPHI_R_SPEC_ERR: missing packages: WGCNA\n`
    })
  } as unknown as RemoteRuntimeWorkspace

  await assert.rejects(
    () =>
      installRemoteRSpecPackages(fakeWorkspace, {
        binary: '/srv/phi/bin/micromamba',
        prefix: '/srv/phi/envs/abc',
        rSpec: {
          specSha256: 'a'.repeat(64),
          rVersion: '4.4',
          repos: ['https://cloud.r-project.org'],
          packages: ['WGCNA'],
          archived: [],
          github: []
        },
        signal: new AbortController().signal,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024
      }),
    /\[capacity_or_permission\]/
  )
})

test('uv superset reuse recognizes unconstrained packages already present in the shared base lock', () => {
  const uvLockSha256 = 'd'.repeat(64)
  const candidateAdded = ['scipy']
  const candidate: EnvironmentRecord = {
    backend: 'uv',
    baseRef: 'phi:python@1',
    ref: 'project:remote-uv-cand',
    envId: uvEnvironmentDigest(uvLockSha256, '3.12', candidateAdded),
    name: 'remote-uv-cand',
    prefix: '/srv/phi/envs/uv-cand',
    packages: ['numpy', 'pandas', 'scipy'],
    channels: ['pypi'],
    added: candidateAdded,
    uvLockSha256,
    pythonVersion: '3.12'
  }
  const targetAdded = ['numpy', 'scipy']
  const target: EnvironmentRecord = {
    ...candidate,
    ref: 'project:remote-uv-target',
    envId: uvEnvironmentDigest(uvLockSha256, '3.12', targetAdded),
    name: 'remote-uv-target',
    prefix: '/srv/phi/envs/uv-target',
    added: targetAdded
  }
  assert.equal(isCompatibleSupersetRecord(candidate, target), true)

  const pinnedTargetAdded = ['numpy==2.1.0', 'scipy']
  const pinnedTarget: EnvironmentRecord = {
    ...target,
    envId: uvEnvironmentDigest(uvLockSha256, '3.12', pinnedTargetAdded),
    added: pinnedTargetAdded
  }
  assert.equal(isCompatibleSupersetRecord(candidate, pinnedTarget), false)
})

test('channel-prefixed remote R specs still classify as r runtime for Rscript shim binding', () => {
  const payload = bindSessionPayload({
    ref: 'project:remote-channel-r',
    envId: 'b'.repeat(64),
    name: 'remote-channel-r',
    prefix: '/srv/phi/envs/bbbb',
    packages: ['conda-forge::r-base=4.4.1', 'bioconda::bioconductor-deseq2'],
    channels: ['conda-forge', 'bioconda']
  })
  assert.equal((payload.variables as Record<string, string>).PHI_ENV_RUNTIME, 'r')
})

test('build failure diagnostics does not misclassify compiler incompatible warnings as solver_conflict', () => {
  const output = [
    'warning: passing argument 1 from incompatible pointer type',
    'curl: (28) Operation timed out after 30001 milliseconds'
  ].join('\n')
  const diag = classifyRemoteBuildFailure(output, 'conda')
  assert.equal(diag.category, 'transient_network')
  assert.equal(diag.retryable, true)
})

test('handleFromRecord preserves r runtimeKind for rSpec-only remote environments in bindSessionPayload and resolveRemoteEnvPythonPath', () => {
  const handle = handleFromRecord({ runtimeRoot: '/srv/phi/runtime' } as never, {
    baseRef: 'plugin:bio/r-only',
    ref: 'project:remote-abc123',
    envId: 'a'.repeat(64),
    name: 'remote-abc123',
    prefix: '/srv/phi/runtime/envs/' + 'a'.repeat(64),
    packages: ['libuv', 'pkg-config'],
    channels: ['conda-forge'],
    added: [],
    rSpec: { packages: [{ name: 'DESeq2', source: 'bioc' }] }
  })
  assert.equal(handle.runtimeKind, 'r')
  const payload = bindSessionPayload(handle)
  assert.equal((payload.variables as Record<string, string>).PHI_ENV_RUNTIME, 'r')
  assert.equal(
    resolveRemoteEnvPythonPath({
      ref: handle.ref,
      prefix: handle.prefix,
      backend: 'conda',
      runtimeKind: handle.runtimeKind,
      packages: handle.packages
    }),
    undefined
  )
})

test('non-module R env_request routes away from phi:base@1 and uv Python bindings across bound, explicit, and resumed opaque-alias paths', async () => {
  const requestedEnvs: string[] = []
  const readyBindings: EnvRequestBinding[] = []
  const uvBinding: EnvRequestBinding = {
    ref: 'phi:base@1',
    variables: {
      VIRTUAL_ENV: '/srv/phi/base/venv',
      PHI_ENV_RUNTIME: 'python',
      PATH: '/srv/phi/base/venv/bin:/usr/bin:/bin'
    }
  }
  let activeRRef = 'phi:r@1'
  const hostRequest = async (method: string, params: unknown): Promise<unknown> => {
    const rec = params as Record<string, unknown>
    if (method === 'environments.request') {
      const env = String(rec.environment)
      requestedEnvs.push(env)
      if (env === 'project:remote-opaqueuv001') {
        return {
          error:
            "Cannot install R/Bioconductor package 'r-wgcna' into uv Python environment 'remote-opaqueuv001'"
        }
      }
      return {
        ref: 'project:remote-r001',
        envId: 'b'.repeat(64),
        name: 'remote-r001',
        added: rec.packages as string[]
      }
    }
    if (method === 'environments.bindSession') {
      return {
        ref: String(rec.ref),
        envId: 'b'.repeat(64),
        variables: {
          CONDA_PREFIX: '/srv/phi/r001',
          PHI_ENV_RUNTIME: 'r',
          PATH: '/srv/phi/r001/bin:/usr/bin:/bin'
        }
      }
    }
    throw new Error(`unexpected host method: ${method}`)
  }

  const boundTool = buildEnvRequestTool(hostRequest, {
    runtimeSessionId: 'sess-nonmod-1',
    binding: uvBinding,
    agent: 'PlanStep',
    resolveEcosystemEnvironment: (eco) => (eco === 'r' ? activeRRef : uvBinding.ref),
    onEnvironmentReady: (next) => {
      readyBindings.push(next)
      activeRRef = next.ref
    }
  })
  const omittedRes = await boundTool.execute(
    'call-1',
    { packages: ['r-wgcna', 'bioconductor-deseq2'], reason: 'co-expression' } as never,
    undefined,
    { cwd: '/tmp/proj' } as never
  )
  assert.equal(omittedRes.isError, undefined)
  assert.equal(requestedEnvs[0], 'phi:r@1')
  assert.equal(
    uvBinding.ref,
    'phi:base@1',
    'Python uv binding must not be overwritten by R install'
  )
  assert.equal(readyBindings[0]?.ref, 'project:remote-r001')

  // Resumed unbound Main session passing an opaque remote uv alias from earlier history
  const resumedMainTool = buildEnvRequestTool(hostRequest, {
    runtimeSessionId: 'sess-nonmod-1',
    requireEnvironment: true,
    agent: 'Main',
    resolveEcosystemEnvironment: (eco) => (eco === 'r' ? activeRRef : 'phi:python@1'),
    onEnvironmentReady: (next) => readyBindings.push(next)
  })
  const fallbackRes = await resumedMainTool.execute(
    'call-2',
    {
      environment: 'project:remote-opaqueuv001',
      packages: ['r-wgcna'],
      reason: 'resume install R'
    } as never,
    undefined,
    { cwd: '/tmp/proj' } as never
  )
  assert.equal(fallbackRes.isError, undefined)
  assert.deepEqual(requestedEnvs.slice(1), ['project:remote-opaqueuv001', 'project:remote-r001'])
})

test('local project:r-x1 with transitive python, Windows Rscript layout, SSH cross-ecosystem PATH merge, skill_run R isolation, and phi:base@1 R routing', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'phi-r-uv-guard-'))
  try {
    const condaRWithPy = join(tmp, 'r-with-py')
    mkdirSync(join(condaRWithPy, 'bin'), { recursive: true })
    writeFileSync(join(condaRWithPy, 'bin', 'Rscript'), '#!/bin/sh\n')
    writeFileSync(join(condaRWithPy, 'bin', 'python3'), '#!/bin/sh\n')
    assert.equal(
      classifyBindingEcosystem('project:r-x1', { CONDA_PREFIX: condaRWithPy }),
      'r',
      'project:r-x1 must classify as r even when conda pulled transitive bin/python3'
    )

    const winRPrefix = join(tmp, 'win-r')
    mkdirSync(join(winRPrefix, 'lib', 'R', 'bin', 'x64'), { recursive: true })
    writeFileSync(join(winRPrefix, 'lib', 'R', 'bin', 'x64', 'Rscript.exe'), 'MZ')
    assert.equal(
      classifyBindingEcosystem('project:custom-stat', { PHI_ENV_PREFIX: winRPrefix }),
      'r'
    )

    const merged = mergeCrossEcosystemSshBinding(
      {
        ref: 'phi:base@1',
        variables: {
          VIRTUAL_ENV: '/srv/base/venv',
          PHI_ENV_RUNTIME: 'python',
          PATH: '/srv/base/venv/bin:/usr/bin:/bin'
        }
      },
      {
        ref: 'project:remote-r001',
        variables: {
          CONDA_PREFIX: '/srv/r001',
          PHI_ENV_RUNTIME: 'r',
          PATH: '/srv/r001/bin:/usr/bin:/bin'
        }
      }
    )
    assert.equal(merged.variables.PATH, '/srv/base/venv/bin:/srv/r001/bin:/usr/bin:/bin')
    assert.equal(merged.variables.VIRTUAL_ENV, '/srv/base/venv')
    assert.equal(merged.variables.CONDA_PREFIX, '/srv/r001')
    assert.equal(merged.variables.PHI_ENV_RUNTIME, 'python')

    // skill_run must not route .R scripts into phi:base@1 or opaque remote uv Python bindings
    let capturedSessionEnv: unknown
    const skillTool = buildSkillRunTool(
      async (_method, params) => {
        capturedSessionEnv = (params as Record<string, unknown>).sessionEnvironment
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
      {
        runtimeSessionId: 'sess-skill-r',
        environmentBinding: {
          ref: 'project:remote-opaqueuv001',
          variables: { VIRTUAL_ENV: '/srv/uv/venv', PHI_ENV_RUNTIME: 'python' }
        },
        resolveEcosystemEnvironment: (eco) => (eco === 'r' ? 'project:remote-r001' : 'phi:base@1')
      }
    )
    await skillTool.execute(
      'call-skill-r',
      { skill: 'demo', script: 'scripts/run.R', args: [] } as never,
      undefined,
      { cwd: tmp } as never
    )
    assert.equal(capturedSessionEnv, 'project:remote-r001')

    // Local requestProjectEnvironment against real bundled dual-manifest phi:base@1 routes R specs to phi:r@1
    const projDir = join(tmp, 'proj')
    mkdirSync(projDir, { recursive: true })
    let confirmedTarget = ''
    const localRes = await requestProjectEnvironment(
      {
        runtimeSessionId: 'sess-local-r',
        cwd: projDir,
        environment: 'phi:base@1',
        packages: ['r-wgcna'],
        reason: 'local R routing'
      },
      {
        root: join(tmp, 'rt'),
        environmentsDir: join(process.cwd(), 'resources', 'runtime', 'environments'),
        platform: 'darwin-arm64',
        confirm: async (req) => {
          confirmedTarget = req.environment
          return false
        }
      }
    )
    assert.deepEqual(localRes, { declined: true })
    assert.equal(confirmedTarget, 'phi:r@1')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
