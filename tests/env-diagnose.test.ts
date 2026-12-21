import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildEnvDiagnoseTool,
  handleEnvironmentDiagnoseRequest
} from '../src/main/agent/content/env-diagnose-tool'
import {
  saveHostPreferredWrapperRuntime,
  saveHostRemoteEnvironmentPaths
} from '../src/main/agent/remote-environment-store'
import { ensureEnvironmentReady } from '../src/main/agent/content/environment-gate'
import { describeEnvironment } from '../src/main/agent/content/environment-refs'
import {
  buildNextflowWindowsProfileGuidance,
  buildWslRemediationGuidance,
  clearRemoteDiagnoseCache,
  diagnoseEnvironmentIssue,
  diagnoseLocalEnvironment,
  formatDiagnosticReportSummary,
  type EnvironmentDiagnosticReport
} from '../src/main/agent/environment/diagnose'
import {
  buildRemoteHostProbeScript,
  extractToolVersion,
  parseRemoteHostProbeOutput,
  probeRemoteHostEnvironment,
  REMOTE_DIAGNOSE_BEGIN_SENTINEL,
  REMOTE_DIAGNOSE_CACHE_MAX_ENTRIES,
  REMOTE_DIAGNOSE_CACHE_TTL_MS,
  REMOTE_DIAGNOSE_END_SENTINEL,
  remoteDiagnoseCacheSize
} from '../src/main/agent/environment/remote-diagnose'
import {
  parseWslConfigMemoryBytes,
  probeHostHealth
} from '../src/main/agent/environment/host-health'
import type { RemoteSshSession } from '../src/main/agent/wrappers/remote-ssh-session'
import { resolveNextflowLaunch } from '../src/main/agent/wrappers/composition/nextflow-launch'
import { CORE_TOOLS } from '../src/main/agent/core-tools'
import { KERNEL_HOST_CAPABILITY_REGISTRY } from '../src/shared/kernel-protocol'

test('CORE_TOOLS includes built-in env_diagnose', () => {
  assert.equal(CORE_TOOLS.has('env_diagnose'), true)
})

test('buildWslRemediationGuidance returns structured dual-path options for each WSL2 failure state', () => {
  const missing = buildWslRemediationGuidance({
    probe: { status: 'missing' },
    ref: 'phi:nextflow@1',
    remoteHosts: []
  })
  assert.equal(missing?.code, 'wsl_missing')
  assert.equal(missing?.options.length, 2)
  assert.equal(missing?.options[0]?.id, 'setup-wsl2')
  assert.deepEqual(missing?.options[0]?.commands, ['wsl --install'])
  assert.equal(missing?.options[0]?.recommended, true)
  assert.equal(missing?.options[1]?.id, 'configure-remote-host')
  assert.equal(missing?.options[1]?.settingsTarget, 'remote-hosts')

  const noDistro = buildWslRemediationGuidance({
    probe: { status: 'no-distro', executable: 'C:\\Windows\\System32\\wsl.exe' },
    ref: 'phi:nextflow@1',
    remoteHosts: [{ label: 'Lab HPC', hostAlias: 'lab-slurm' }]
  })
  assert.equal(noDistro?.code, 'wsl_no_distro')
  assert.deepEqual(noDistro?.options[0]?.commands, ['wsl --install -d Ubuntu'])
  assert.equal(noDistro?.options[1]?.id, 'use-remote-host')
  assert.equal(noDistro?.options[1]?.recommended, true)
  assert.match(noDistro?.options[1]?.steps[0] ?? '', /lab-slurm/u)

  const v1 = buildWslRemediationGuidance({
    probe: {
      status: 'not-version-2',
      executable: 'C:\\Windows\\System32\\wsl.exe',
      distro: 'Ubuntu-22.04',
      version: 1
    },
    ref: 'plugin:viz'
  })
  assert.equal(v1?.code, 'wsl_version_1')
  assert.deepEqual(v1?.options[0]?.commands, ['wsl --set-version Ubuntu-22.04 2'])

  const ready = buildWslRemediationGuidance({
    probe: { status: 'ready', executable: 'C:\\Windows\\System32\\wsl.exe', distro: 'Ubuntu' },
    ref: 'phi:nextflow@1'
  })
  assert.equal(ready, undefined)
})

test('resolveNextflowLaunch on Windows docker profile returns structured guidance alongside error text', async () => {
  const result = await resolveNextflowLaunch({
    platform: 'win32-x64',
    profile: 'docker',
    hostNextflowPath: () => undefined
  })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.error, /WSL2.*docker.*conda/u)
  assert.equal(result.guidance?.code, 'nextflow_windows_profile')
  assert.equal(result.guidance?.ref, 'phi:nextflow@1')
  assert.equal(result.guidance?.options[0]?.id, 'use-conda-profile')
  assert.ok(
    result.guidance?.options[1]?.id === 'use-remote-host' ||
      result.guidance?.options[1]?.id === 'configure-remote-host'
  )
})

test('describeEnvironment rejects phi:nextflow@1 on win32-x64 without WSL2 fallback, and explicit wsl2 descriptors short-circuit when WSL2 is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-gate-wsl-'))
  try {
    assert.throws(
      () => describeEnvironment('phi:nextflow@1', { platform: 'win32-x64' }),
      /environment lock is missing/u
    )
    const linuxDescriptor = describeEnvironment('phi:nextflow@1', { platform: 'linux-x64' })
    const descriptor = { ...linuxDescriptor, runtime: 'wsl2' as const }
    let confirmCalled = false
    const outcome = await ensureEnvironmentReady({
      root,
      descriptor,
      ref: 'phi:nextflow@1',
      requester: { wrapper: 'nf-core/workflows/rnaseq' },
      runtimeSessionId: 'session-1',
      confirmBuild: async () => {
        confirmCalled = true
        return true
      },
      probeWsl: async () => ({ status: 'missing' }),
      signal: new AbortController().signal
    })
    assert.equal(confirmCalled, false)
    assert.equal(outcome.status, 'notReady')
    if (outcome.status !== 'notReady') return
    assert.equal(outcome.guidance?.code, 'wsl_missing')
    assert.match(outcome.message, /wsl --install/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('diagnoseLocalEnvironment reports Windows WSL2 blocker, managed envs, and saved remote hosts', async () => {
  const report = await diagnoseLocalEnvironment({
    hostPlatform: 'win32',
    arch: 'x64',
    platform: 'win32-x64',
    topic: 'nextflow',
    profile: 'singularity',
    probeWsl: () => ({ status: 'missing' }),
    detectHost: () => [{ id: 'wsl', label: 'WSL2', status: 'missing' }],
    listManaged: async () => [
      {
        ref: 'phi:nextflow@1',
        label: 'phi-nextflow',
        source: 'official',
        state: 'absent',
        runtime: 'wsl2',
        envId: 'phi-nextflow-1234567890ab',
        referrers: [],
        consumers: []
      }
    ],
    listRemoteHosts: () => [{ id: 'h1', label: 'BioHPC', hostAlias: 'biohpc-login' }]
  })
  assert.equal(report.platform.phiPlatform, 'win32-x64')
  assert.equal(report.wsl?.status, 'missing')
  assert.equal(report.remoteHosts.length, 1)
  assert.equal(report.remoteHosts[0]?.hostAlias, 'biohpc-login')
  assert.equal(report.guidance?.code, 'nextflow_windows_profile')
  assert.equal(report.guidance?.options[1]?.recommended, true)

  const wslOnly = diagnoseEnvironmentIssue({
    hostPlatform: 'win32',
    platform: 'win32-x64',
    ref: 'phi:nextflow@1',
    profile: 'conda',
    wslProbe: { status: 'no-distro', executable: 'C:\\Windows\\System32\\wsl.exe' },
    remoteHosts: []
  })
  assert.equal(wslOnly?.code, 'wsl_no_distro')

  const profileGuidance = buildNextflowWindowsProfileGuidance({
    profile: 'docker',
    remoteHosts: []
  })
  assert.equal(profileGuidance.options[0]?.recommended, true)
})

test('buildEnvDiagnoseTool validates parameters and formats host diagnostic report', async () => {
  const fakeReport: EnvironmentDiagnosticReport = {
    platform: { os: 'win32', arch: 'x64', phiPlatform: 'win32-x64' },
    wsl: { status: 'missing', message: 'WSL2 is not installed.' },
    hostDependencies: [{ id: 'wsl', label: 'WSL2', status: 'missing' }],
    managedEnvironments: [
      {
        ref: 'phi:nextflow@1',
        name: 'phi-nextflow',
        source: 'official',
        state: 'absent',
        runtime: 'wsl2'
      }
    ],
    remoteHosts: [{ id: 'h1', label: 'Cluster', hostAlias: 'slurm-01' }],
    guidance: buildWslRemediationGuidance({
      probe: { status: 'missing' },
      ref: 'phi:nextflow@1',
      remoteHosts: [{ label: 'Cluster', hostAlias: 'slurm-01' }]
    })
  }

  let capturedMethod = ''
  let capturedParams: unknown
  const tool = buildEnvDiagnoseTool(
    async (method, params) => {
      capturedMethod = method
      capturedParams = params
      return fakeReport
    },
    { runtimeSessionId: 'sess-diag' }
  )

  assert.equal(tool.name, 'env_diagnose')
  assert.equal(tool.approval, 'read')

  const invalid = await tool.execute(
    'call-1',
    { topic: 'invalid-topic' },
    undefined,
    { cwd: '/tmp' } as never,
    undefined
  )
  assert.equal(invalid.isError, true)

  const ok = await tool.execute(
    'call-2',
    { topic: 'nextflow', ref: 'phi:nextflow@1' },
    undefined,
    { cwd: '/tmp/project' } as never,
    undefined
  )
  assert.equal(ok.isError, undefined)
  assert.equal(capturedMethod, 'environments.diagnose')
  assert.deepEqual(capturedParams, {
    runtimeSessionId: 'sess-diag',
    cwd: '/tmp/project',
    topic: 'nextflow',
    ref: 'phi:nextflow@1'
  })
  const text = ok.content[0]?.type === 'text' ? ok.content[0].text : ''
  assert.match(text, /win32\/x64/u)
  assert.match(text, /wsl --install/u)
  assert.match(text, /slurm-01/u)
  assert.deepEqual(ok.details, fakeReport)

  const rpcResult = await handleEnvironmentDiagnoseRequest(
    { topic: 'wsl' },
    {
      hostPlatform: 'win32',
      arch: 'x64',
      platform: 'win32-x64',
      probeWsl: () => ({ status: 'missing' }),
      detectHost: () => [],
      listManaged: async () => [],
      listRemoteHosts: () => []
    }
  )
  assert.equal(rpcResult.guidance?.code, 'wsl_missing')
})

test('parseWslConfigMemoryBytes reads [wsl2] memory limit and ignores comments or other sections', () => {
  const gib = 1024 ** 3
  const mib = 1024 ** 2
  assert.equal(parseWslConfigMemoryBytes('[wsl2]\nmemory=12GB\n'), 12 * gib)
  assert.equal(parseWslConfigMemoryBytes('[wsl2]\nmemory = 4096MB # cap\n'), 4096 * mib)
  assert.equal(
    parseWslConfigMemoryBytes('[experimental]\nmemory=8GB\n[wsl2]\n# memory=4GB\nswap=2GB\n'),
    undefined
  )
})

test('probeHostHealth detects Windows non-ASCII paths, spaces, disabled long paths, and low disk space', () => {
  const gib = 1024 ** 3

  const badWin = probeHostHealth({
    platform: 'win32',
    agentDir: 'C:\\Users\\张三\\.phi',
    runtimeRoot: 'C:\\Users\\张三\\.phi\\runtime',
    projectDir: 'D:\\work',
    cpuCount: 8,
    totalMemoryBytes: 16 * gib,
    freeMemoryBytes: 10 * gib,
    wslConfigText: null,
    longPathsEnabled: false,
    diskSpaceOf: (targetPath) =>
      targetPath.startsWith('D:')
        ? { path: 'D:\\', freeBytes: 1.5 * gib, totalBytes: 100 * gib }
        : { path: 'C:\\', freeBytes: 4 * gib, totalBytes: 256 * gib }
  })
  assert.equal(badWin.resources.wslMemoryLimitBytes, 8 * gib)
  assert.equal(badWin.resources.wslMemoryLimitSource, 'default-half-ram')
  const codes = badWin.issues.map((issue) => issue.code)
  assert.ok(codes.includes('windows_non_ascii_runtime_path'))
  assert.ok(codes.includes('low_runtime_disk_space'))
  assert.ok(codes.includes('low_workspace_disk_space'))
  assert.equal(
    badWin.issues.find((issue) => issue.code === 'windows_non_ascii_runtime_path')?.severity,
    'blocking'
  )

  const spaceAndLongPath = probeHostHealth({
    platform: 'win32',
    agentDir: 'C:\\Users\\Alice Smith\\.phi',
    runtimeRoot: 'C:\\Users\\Alice Smith\\VeryLongSubdirectoryNameForPhi\\.phi\\runtime',
    cpuCount: 8,
    totalMemoryBytes: 32 * gib,
    freeMemoryBytes: 20 * gib,
    wslConfigText: '[wsl2]\nmemory=24GB\n',
    longPathsEnabled: false,
    diskSpaceOf: () => ({ path: 'C:\\', freeBytes: 100 * gib, totalBytes: 500 * gib })
  })
  assert.equal(spaceAndLongPath.resources.wslMemoryLimitBytes, 24 * gib)
  assert.equal(spaceAndLongPath.resources.wslMemoryLimitSource, 'wslconfig')
  assert.deepEqual(
    spaceAndLongPath.issues.map((i) => i.code),
    ['windows_space_in_runtime_path', 'windows_long_paths_disabled']
  )

  const healthy = probeHostHealth({
    platform: 'win32',
    agentDir: 'C:\\Users\\Alice\\.phi',
    runtimeRoot: 'C:\\Users\\Public\\PhiRuntime\\u-12345678',
    cpuCount: 8,
    totalMemoryBytes: 32 * gib,
    freeMemoryBytes: 24 * gib,
    longPathsEnabled: true,
    diskSpaceOf: () => ({ path: 'C:\\', freeBytes: 120 * gib, totalBytes: 500 * gib })
  })
  assert.deepEqual(healthy.issues, [])
})

test('diagnoseLocalEnvironment surfaces host_health_blocker guidance and formats hardware summary', async () => {
  const gib = 1024 ** 3
  const report = await diagnoseLocalEnvironment({
    hostPlatform: 'win32',
    arch: 'x64',
    platform: 'win32-x64',
    root: 'C:\\Users\\张三\\.phi\\runtime',
    topic: 'managed',
    listManaged: async () => [],
    listRemoteHosts: () => [],
    probeHealth: () => ({
      resources: {
        cpuCount: 8,
        totalMemoryBytes: 16 * gib,
        freeMemoryBytes: 8 * gib,
        runtimeDisk: { path: 'C:\\', freeBytes: 3 * gib, totalBytes: 256 * gib },
        wslMemoryLimitBytes: 8 * gib,
        wslMemoryLimitSource: 'default-half-ram'
      },
      issues: [
        {
          code: 'windows_non_ascii_runtime_path',
          severity: 'blocking',
          title: 'Windows 运行时路径包含中文或非 ASCII 字符',
          summary: '包含中文字符',
          detail: 'non-ascii',
          suggestedPath: 'C:\\Users\\Public\\PhiRuntime\\u-12345678',
          steps: ['迁移到纯英文路径']
        }
      ]
    })
  })
  assert.equal(report.guidance?.code, 'host_health_blocker')
  assert.equal(report.runtimeRoot, 'C:\\Users\\张三\\.phi\\runtime')
  const summary = formatDiagnosticReportSummary(report)
  assert.match(summary, /8 核 CPU/)
  assert.match(summary, /WSL2 内存上限 8\.0 GB/)
  assert.match(summary, /\[阻断\]/)
  assert.match(summary, /C:\\Users\\Public\\PhiRuntime\\u-12345678/)
})

test('remote SSH sessions keep remote cwd out of local probes and block local env_build', async () => {
  const { handleEnvironmentBuildRequest } = await import('../src/main/agent/content/env-build-tool')
  let seenProjectDir: string | undefined
  const report = await handleEnvironmentDiagnoseRequest(
    {
      runtimeSessionId: 'sess-remote',
      cwd: '/data2/dengxsh/Fig2',
      topic: 'all',
      remoteSessionId: 'phi-remote-1',
      projectId: 'proj-remote-1'
    },
    {
      hostPlatform: 'darwin',
      arch: 'arm64',
      platform: 'darwin-arm64',
      detectHost: () => [],
      listManaged: async (opts) => {
        seenProjectDir = opts?.projectDir
        return []
      },
      listRemoteHosts: () => [{ id: 'gpu', label: 'GPU', hostAlias: 'gpu-01' }],
      probeHealth: (opts) => {
        seenProjectDir ??= opts?.projectDir
        return {
          resources: { cpuCount: 8, totalMemoryBytes: 16_000, freeMemoryBytes: 8_000 },
          issues: []
        }
      },
      remoteSession: {
        projectId: 'proj-remote-1',
        hostLabel: 'GPU',
        configuredRuntimeRoot: '~/.phi/remote-runtime'
      }
    }
  )
  assert.equal(seenProjectDir, undefined)
  assert.equal(report.remoteSession?.projectId, 'proj-remote-1')
  assert.match(formatDiagnosticReportSummary(report), /远程 SSH/u)

  const buildResult = await handleEnvironmentBuildRequest({
    runtimeSessionId: 'sess-remote',
    cwd: '/data2/dengxsh/Fig2',
    ref: 'phi:python@1',
    remoteSessionId: 'phi-remote-1',
    projectId: 'proj-remote-1'
  })
  assert.equal(buildResult.status, 'notReady')
  assert.match(buildResult.message, /远程 SSH/u)
})

function makeFakeSshSession(
  execImpl: (
    command: string
  ) => Promise<{ stdout: string; stderr: string; code: number | null; signal: string | null }>
): RemoteSshSession {
  return {
    exec: execImpl,
    readTextFile: async () => '',
    writeTextFile: async () => undefined,
    mkdirp: async () => undefined,
    exists: async () => false,
    uploadFile: async () => undefined,
    close: async () => undefined
  }
}

const SAMPLE_LINUX_PROBE_STDOUT = [
  'Welcome to Ubuntu 22.04 LTS (MOTD banner noise)',
  REMOTE_DIAGNOSE_BEGIN_SENTINEL,
  'OS=Linux',
  'ARCH=x86_64',
  'CPU_COUNT=64',
  'MEM_MemTotal_KB=268435456',
  'MEM_MemAvailable_KB=201326592',
  'MEM_MemFree_KB=16777216',
  'WS_DISK_TOTAL_KB=4294967296',
  'WS_DISK_AVAIL_KB=1073741824',
  'RUNTIME_ROOT=/home/alice/.phi/runtime',
  'TOOL=nextflow\t1\t/usr/local/bin/nextflow\tN E X T F L O W  ~  version 24.10.4 build 5934',
  'TOOL=docker\t0\t\t',
  'TOOL=singularity\t0\t\t',
  'TOOL=apptainer\t1\t/usr/bin/apptainer\tapptainer version 1.3.4-1.el9',
  'TOOL=conda\t1\t/opt/conda/bin/conda\tconda 24.9.2',
  'TOOL=mamba\t0\t\t',
  'TOOL=micromamba\t1\t/home/alice/.phi/runtime/bin/micromamba-2.0.5/micromamba\t2.0.5',
  'ENV=a1b2c3d4e5f60001\tremote-a1b2c3d4e5f60001\tproject:remote-a1b2c3d4e5f60001\t/home/alice/.phi/runtime/envs/a1b2c3d4e5f60001\tpython,R',
  'ENV=phi-nextflow\t\t\t/home/alice/.phi/runtime/envs/phi-nextflow\tnextflow',
  REMOTE_DIAGNOSE_END_SENTINEL,
  'trailing noise ignored'
].join('\n')

test('parseRemoteHostProbeOutput parses normal Linux probe output, tools, and remote managed envs', () => {
  const parsed = parseRemoteHostProbeOutput(
    SAMPLE_LINUX_PROBE_STDOUT,
    {
      hostProfileId: 'ssh:gpu-01',
      hostAlias: 'gpu-01',
      hostLabel: 'Lab GPU',
      workspacePath: '/data2/alice/Fig2',
      configuredRuntimeRoot: '~/.phi/runtime'
    },
    '2026-12-07T07:00:00.000Z'
  )

  assert.equal(parsed.probeError, undefined)
  assert.equal(parsed.os, 'Linux')
  assert.equal(parsed.arch, 'x86_64')
  assert.equal(parsed.cpuCount, 64)
  assert.equal(parsed.totalMemoryBytes, 268435456 * 1024)
  assert.equal(parsed.availableMemoryBytes, 201326592 * 1024)
  assert.deepEqual(parsed.workspaceDisk, {
    path: '/data2/alice/Fig2',
    freeBytes: 1073741824 * 1024,
    totalBytes: 4294967296 * 1024
  })
  assert.equal(parsed.resolvedRuntimeRoot, '/home/alice/.phi/runtime')

  const byId = new Map(parsed.tools.map((t) => [t.id, t]))
  assert.equal(byId.get('nextflow')?.status, 'ready')
  assert.equal(byId.get('nextflow')?.version, '24.10.4')
  assert.equal(byId.get('docker')?.status, 'missing')
  assert.equal(byId.get('apptainer')?.status, 'ready')
  assert.equal(byId.get('apptainer')?.version, '1.3.4-1.el9')
  assert.equal(byId.get('micromamba')?.status, 'ready')
  assert.equal(byId.get('micromamba')?.version, '2.0.5')
  assert.equal(
    byId.get('micromamba')?.path,
    '/home/alice/.phi/runtime/bin/micromamba-2.0.5/micromamba'
  )
  assert.equal(byId.get('conda')?.version, '24.9.2')
  assert.equal(byId.get('mamba')?.status, 'missing')

  assert.equal(parsed.managedEnvironments.length, 2)
  assert.deepEqual(parsed.managedEnvironments[0], {
    dirName: 'a1b2c3d4e5f60001',
    name: 'remote-a1b2c3d4e5f60001',
    ref: 'project:remote-a1b2c3d4e5f60001',
    path: '/home/alice/.phi/runtime/envs/a1b2c3d4e5f60001',
    interpreters: ['python', 'R']
  })
  assert.deepEqual(parsed.managedEnvironments[1], {
    dirName: 'phi-nextflow',
    name: 'phi-nextflow',
    path: '/home/alice/.phi/runtime/envs/phi-nextflow',
    interpreters: ['nextflow']
  })
})

test('parseRemoteHostProbeOutput handles missing tools, partial /proc/meminfo, and malformed output', () => {
  const partialStdout = [
    REMOTE_DIAGNOSE_BEGIN_SENTINEL,
    'OS=Linux',
    'ARCH=aarch64',
    'CPU_COUNT=16',
    'MEM_MemTotal_KB=33554432',
    'MEM_MemFree_KB=8388608',
    'TOOL=nextflow\t0\t\t',
    'TOOL=docker\t0\t\t',
    'TOOL=singularity\t0\t\t',
    'TOOL=apptainer\t0\t\t',
    'TOOL=micromamba\t0\t\t',
    'TOOL=conda\t0\t\t',
    'TOOL=mamba\t0\t\t',
    REMOTE_DIAGNOSE_END_SENTINEL
  ].join('\n')

  const partial = parseRemoteHostProbeOutput(
    partialStdout,
    { hostProfileId: 'h2', hostAlias: 'arm-node' },
    '2026-12-07T07:00:00.000Z'
  )
  assert.equal(partial.probeError, undefined)
  assert.equal(partial.totalMemoryBytes, 33554432 * 1024)
  assert.equal(partial.availableMemoryBytes, 8388608 * 1024)
  assert.equal(partial.workspaceDisk, undefined)
  assert.equal(
    partial.tools.every((tool) => tool.status === 'missing'),
    true
  )
  assert.deepEqual(partial.managedEnvironments, [])

  const memTotalOnly = parseRemoteHostProbeOutput(
    [REMOTE_DIAGNOSE_BEGIN_SENTINEL, 'MEM_MemTotal_KB=16777216', REMOTE_DIAGNOSE_END_SENTINEL].join(
      '\n'
    ),
    { hostProfileId: 'h2', hostAlias: 'arm-node' },
    '2026-12-07T07:00:00.000Z'
  )
  assert.equal(memTotalOnly.totalMemoryBytes, 16777216 * 1024)
  assert.equal(memTotalOnly.availableMemoryBytes, undefined)

  const missingSentinel = parseRemoteHostProbeOutput(
    'Permission denied',
    { hostProfileId: 'h2', hostAlias: 'arm-node' },
    '2026-12-07T07:00:00.000Z'
  )
  assert.match(missingSentinel.probeError ?? '', /sentinel/i)

  assert.equal(extractToolVersion('Docker version 27.3.1, build ce12230'), '27.3.1')
  assert.equal(
    extractToolVersion('dyld: Library not loaded: /opt/homebrew/Cellar/micromamba/2.1.1/bin/mamba'),
    undefined
  )
})

test('probeRemoteHostEnvironment caches successful probes for 30s, expires cleanly, and bounds cache size', async () => {
  clearRemoteDiagnoseCache()
  let nowMs = 1_700_000_000_000
  let connectCount = 0
  let execCount = 0

  const target = {
    hostProfileId: 'ssh:gpu-cache',
    hostAlias: 'gpu-cache',
    hostLabel: 'GPU Cache',
    workspacePath: '/data/proj',
    configuredRuntimeRoot: '~/.phi/runtime',
    connection: { host: 'gpu-cache' }
  }

  const connectImpl = async (): Promise<RemoteSshSession> => {
    connectCount += 1
    return makeFakeSshSession(async () => {
      execCount += 1
      return { stdout: SAMPLE_LINUX_PROBE_STDOUT, stderr: '', code: 0, signal: null }
    })
  }

  const first = await probeRemoteHostEnvironment(target, { now: () => nowMs, connectImpl })
  assert.equal(first.cached, false)
  assert.equal(connectCount, 1)
  assert.equal(execCount, 1)

  // Within 30s TTL: must hit cache with 0 SSH calls.
  nowMs += REMOTE_DIAGNOSE_CACHE_TTL_MS - 1
  const second = await probeRemoteHostEnvironment(target, { now: () => nowMs, connectImpl })
  assert.equal(second.cached, true)
  assert.equal(second.cpuCount, 64)
  assert.equal(connectCount, 1)
  assert.equal(execCount, 1)

  // At/past 30s TTL: cache expires and triggers a fresh probe.
  nowMs += 1
  const third = await probeRemoteHostEnvironment(target, { now: () => nowMs, connectImpl })
  assert.equal(third.cached, false)
  assert.equal(connectCount, 2)
  assert.equal(execCount, 2)

  // Bounded cache size never exceeds REMOTE_DIAGNOSE_CACHE_MAX_ENTRIES.
  clearRemoteDiagnoseCache()
  for (let idx = 0; idx < REMOTE_DIAGNOSE_CACHE_MAX_ENTRIES + 5; idx += 1) {
    await probeRemoteHostEnvironment(
      { ...target, hostProfileId: `ssh:host-${idx}`, hostAlias: `host-${idx}` },
      { now: () => nowMs, connectImpl }
    )
  }
  assert.equal(remoteDiagnoseCacheSize(), REMOTE_DIAGNOSE_CACHE_MAX_ENTRIES)
  clearRemoteDiagnoseCache()
})

test('probeRemoteHostEnvironment falls back gracefully without throwing on SSH error or timeout and never caches failures', async () => {
  clearRemoteDiagnoseCache()
  let attempts = 0
  const target = {
    hostProfileId: 'ssh:flaky',
    hostAlias: 'flaky-host',
    workspacePath: '/data/work',
    configuredRuntimeRoot: '~/.phi/runtime',
    connection: { host: 'flaky-host' }
  }

  const failedConnect = await probeRemoteHostEnvironment(target, {
    connectImpl: async () => {
      attempts += 1
      throw new Error('ssh: connect to host flaky-host port 22: Connection refused')
    }
  })
  assert.match(failedConnect.probeError ?? '', /Connection refused/)
  assert.equal(remoteDiagnoseCacheSize(), 0)

  const timedOut = await probeRemoteHostEnvironment(target, {
    timeoutMs: 500,
    connectImpl: async () => {
      attempts += 1
      return makeFakeSshSession(
        () =>
          new Promise(() => {
            // Never resolves; bounded by probe timeout.
          })
      )
    }
  })
  assert.match(timedOut.probeError ?? '', /timed out/i)
  assert.equal(attempts, 2)
  assert.equal(remoteDiagnoseCacheSize(), 0)

  const missingConnection = await probeRemoteHostEnvironment({
    hostProfileId: 'ssh:no-conn',
    hostAlias: 'no-conn'
  })
  assert.match(missingConnection.probeError ?? '', /unavailable/i)
})

test('handleEnvironmentDiagnoseRequest formats target-aware remote SSH summary and validates against kernel protocol schema', async () => {
  clearRemoteDiagnoseCache()
  const report = await handleEnvironmentDiagnoseRequest(
    {
      runtimeSessionId: 'sess-remote-2',
      cwd: '/data2/alice/Fig2',
      topic: 'all',
      remoteSessionId: 'phi-remote-2',
      projectId: 'proj-remote-2'
    },
    {
      hostPlatform: 'darwin',
      arch: 'arm64',
      platform: 'darwin-arm64',
      detectHost: () => [{ id: 'docker', label: 'Docker', status: 'missing' }],
      listManaged: async () => [
        {
          ref: 'phi:python@1',
          label: 'phi-python',
          source: 'official',
          state: 'absent',
          runtime: 'native',
          envId: 'phi-python-local',
          referrers: [],
          consumers: []
        }
      ],
      listRemoteHosts: () => [{ id: 'ssh:gpu-01', label: 'Lab GPU', hostAlias: 'gpu-01' }],
      probeHealth: () => ({
        resources: {
          cpuCount: 8,
          totalMemoryBytes: 16 * 1024 ** 3,
          freeMemoryBytes: 4 * 1024 ** 3
        },
        issues: []
      }),
      remoteTarget: {
        projectId: 'proj-remote-2',
        hostProfileId: 'ssh:gpu-01',
        hostAlias: 'gpu-01',
        hostLabel: 'Lab GPU',
        workspacePath: '/data2/alice/Fig2',
        configuredRoot: '~/.phi/runtime',
        connection: { host: 'gpu-01' }
      },
      remoteProbeOptions: {
        connectImpl: async () =>
          makeFakeSshSession(async () => ({
            stdout: SAMPLE_LINUX_PROBE_STDOUT,
            stderr: '',
            code: 0,
            signal: null
          }))
      }
    }
  )

  // Strict kernel protocol schema MUST accept the remote-probed diagnostic report cleanly.
  const schemaParsed =
    KERNEL_HOST_CAPABILITY_REGISTRY['environments.diagnose'].result.safeParse(report)
  assert.equal(schemaParsed.success, true)

  const summary = formatDiagnosticReportSummary(report)
  assert.match(summary, /远程 SSH 主机 Lab GPU \(gpu-01\)/u)
  assert.match(summary, /远程平台：Linux\/x86_64/u)
  assert.match(summary, /64 核 CPU/u)
  assert.match(summary, /256\.0 GB.*192\.0 GB/u)
  assert.match(summary, /\/data2\/alice\/Fig2.*1024\.0 GB/u)
  assert.match(summary, /Nextflow=ready\(24\.10\.4/u)
  assert.match(summary, /Apptainer=ready\(1\.3\.4-1\.el9\)/u)
  assert.match(summary, /micromamba=ready\(2\.0\.5/u)
  assert.match(summary, /project:remote-a1b2c3d4e5f60001/u)
  assert.match(summary, /\[python, R\]/u)
  assert.match(summary, /桌面控制端：darwin\/arm64/u)
  // Desktop-only local managed env noise must NOT mislead the model.
  assert.doesNotMatch(summary, /phi:python@1.*absent/u)

  // Failure fallback summary also parses strictly and avoids desktop env noise.
  const errorReport: EnvironmentDiagnosticReport = {
    ...report,
    remoteHost: {
      hostProfileId: 'ssh:gpu-01',
      hostAlias: 'gpu-01',
      hostLabel: 'Lab GPU',
      workspacePath: '/data2/alice/Fig2',
      configuredRuntimeRoot: '~/.phi/runtime',
      tools: [],
      managedEnvironments: [],
      probeError: 'SSH connection timed out',
      probedAt: '2026-12-07T07:05:00.000Z'
    }
  }
  assert.equal(
    KERNEL_HOST_CAPABILITY_REGISTRY['environments.diagnose'].result.safeParse(errorReport).success,
    true
  )
  const errorSummary = formatDiagnosticReportSummary(errorReport)
  assert.match(errorSummary, /远程主机探测失败：SSH connection timed out/u)
  assert.doesNotMatch(errorSummary, /phi:python@1.*absent/u)
  clearRemoteDiagnoseCache()
})

test(
  'buildRemoteHostProbeScript runs cleanly in POSIX /bin/sh and discovers envs while skipping aliases',
  { skip: process.platform === 'win32' },
  () => {
    const tmp = mkdtempSync(join(tmpdir(), 'phi-remote-diag-sh-'))
    try {
      const rt = join(tmp, '.phi', 'runtime')
      mkdirSync(join(rt, 'envs', 'deadbeef1234', 'bin'), { recursive: true })
      writeFileSync(
        join(rt, 'envs', 'deadbeef1234', '.phi-remote-env.json'),
        JSON.stringify({
          baseRef: 'phi:python@1',
          ref: 'project:remote-deadbeef1234',
          envId: 'deadbeef1234',
          name: 'remote-deadbeef1234'
        })
      )
      writeFileSync(join(rt, 'envs', 'deadbeef1234', 'bin', 'python'), '#!/bin/sh\nexit 0\n')
      chmodSync(join(rt, 'envs', 'deadbeef1234', 'bin', 'python'), 0o755)
      writeFileSync(join(rt, 'envs', 'deadbeef1234', 'bin', 'Rscript'), '#!/bin/sh\nexit 0\n')
      chmodSync(join(rt, 'envs', 'deadbeef1234', 'bin', 'Rscript'), 0o755)
      mkdirSync(join(rt, 'envs', 'aliases', 'proj-hash'), { recursive: true })

      const script = buildRemoteHostProbeScript({
        workspacePath: tmp,
        configuredRuntimeRoot: '~/.phi/runtime'
      })
      const stdout = execFileSync('sh', ['-c', script], {
        encoding: 'utf-8',
        env: { ...process.env, HOME: tmp }
      })
      const parsed = parseRemoteHostProbeOutput(
        stdout,
        {
          hostProfileId: 'ssh:local-sh',
          hostAlias: 'local-sh',
          workspacePath: tmp,
          configuredRuntimeRoot: '~/.phi/runtime'
        },
        new Date().toISOString()
      )

      assert.equal(parsed.probeError, undefined)
      assert.ok(parsed.os)
      assert.ok(parsed.arch)
      assert.ok((parsed.cpuCount ?? 0) > 0)
      assert.ok(parsed.workspaceDisk && parsed.workspaceDisk.totalBytes > 0)
      assert.ok(parsed.resolvedRuntimeRoot?.endsWith('/.phi/runtime'))
      assert.equal(parsed.managedEnvironments.length, 1)
      assert.equal(parsed.managedEnvironments[0]?.name, 'remote-deadbeef1234')
      assert.equal(parsed.managedEnvironments[0]?.ref, 'project:remote-deadbeef1234')
      assert.deepEqual(parsed.managedEnvironments[0]?.interpreters, ['python', 'R'])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
)

test(
  'env_diagnose reads saved remote-environment-paths.json and detects non-PATH nextflow/apptainer/docker + preferred runtime',
  { skip: process.platform === 'win32' },
  async () => {
    clearRemoteDiagnoseCache()
    const tmp = mkdtempSync(join(tmpdir(), 'phi-remote-diag-saved-'))
    try {
      const agentDir = join(tmp, 'agent')
      const customBin = join(tmp, 'custom-tools')
      mkdirSync(customBin, { recursive: true })
      const nfBin = join(customBin, 'nextflow')
      const apptainerBin = join(customBin, 'apptainer')
      const dockerBin = join(customBin, 'docker')
      writeFileSync(nfBin, '#!/bin/sh\necho "nextflow version 26.04.6.5920"\n')
      chmodSync(nfBin, 0o755)
      writeFileSync(apptainerBin, '#!/bin/sh\necho "apptainer version 1.3.5"\n')
      chmodSync(apptainerBin, 0o755)
      writeFileSync(dockerBin, '#!/bin/sh\necho "Docker version 28.1.1, build abc"\n')
      chmodSync(dockerBin, 0o755)

      saveHostRemoteEnvironmentPaths(
        'ssh-config:GPU',
        {
          nextflow: nfBin,
          singularity: apptainerBin,
          docker: dockerBin
        },
        agentDir
      )
      saveHostPreferredWrapperRuntime('ssh-config:GPU', 'conda', agentDir)

      const report = await handleEnvironmentDiagnoseRequest(
        { topic: 'nextflow' },
        {
          agentDir,
          remoteTarget: {
            projectId: 'proj-gpu',
            hostProfileId: 'ssh-config:GPU',
            hostAlias: 'GPU',
            hostLabel: 'GPU Server',
            workspacePath: tmp,
            connection: { host: 'GPU' }
          },
          remoteProbeOptions: {
            bypassCache: true,
            connectImpl: async () =>
              makeFakeSshSession(async (command) => {
                // Execute the real POSIX probe script with a minimal PATH that does NOT contain customBin.
                const stdout = execFileSync('/bin/sh', ['-c', command], {
                  encoding: 'utf-8',
                  env: { HOME: tmp, PATH: '/usr/bin:/bin' }
                })
                return { stdout, stderr: '', code: 0, signal: null }
              })
          }
        }
      )

      const parsedSchema =
        KERNEL_HOST_CAPABILITY_REGISTRY['environments.diagnose'].result.safeParse(report)
      assert.equal(parsedSchema.success, true)

      const tools = Object.fromEntries((report.remoteHost?.tools ?? []).map((t) => [t.id, t]))
      assert.equal(tools.nextflow?.status, 'ready')
      assert.equal(tools.nextflow?.path, nfBin)
      assert.equal(tools.nextflow?.version, '26.04.6.5920')
      assert.equal(tools.apptainer?.status, 'ready')
      assert.equal(tools.apptainer?.path, apptainerBin)
      assert.equal(tools.apptainer?.version, '1.3.5')
      assert.equal(tools.docker?.status, 'ready')
      assert.equal(tools.docker?.path, dockerBin)
      assert.equal(tools.docker?.version, '28.1.1')
      assert.equal(report.remoteHost?.preferredWrapperRuntime, 'conda')

      const summary = formatDiagnosticReportSummary(report)
      assert.match(
        summary,
        new RegExp(
          `Nextflow=ready\\(26\\.04\\.6\\.5920, ${nfBin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`
        )
      )
      assert.match(summary, /Apptainer=ready\(1\.3\.5\)/u)
      assert.match(summary, /Docker=ready\(28\.1\.1\)/u)
      assert.match(summary, /Wrapper 默认运行时：conda/u)

      // Adversarial: a saved directory path must NOT be misreported as an executable binary,
      // and partial cluster.schedulers must pass strict kernel schema validation.
      saveHostRemoteEnvironmentPaths('ssh-config:GPU', { nextflow: customBin }, agentDir)
      const dirReport = await handleEnvironmentDiagnoseRequest(
        { topic: 'nextflow' },
        {
          agentDir,
          remoteTarget: {
            projectId: 'proj-gpu',
            hostProfileId: 'ssh-config:GPU',
            hostAlias: 'GPU',
            hostLabel: 'GPU Server',
            workspacePath: tmp,
            connection: { host: 'GPU' }
          },
          remoteProbeOptions: {
            bypassCache: true,
            connectImpl: async () =>
              makeFakeSshSession(async (command) => {
                const stdout = execFileSync('/bin/sh', ['-c', command], {
                  encoding: 'utf-8',
                  env: { HOME: tmp, PATH: '/usr/bin:/bin' }
                })
                return { stdout, stderr: '', code: 0, signal: null }
              })
          }
        }
      )
      const dirNf = dirReport.remoteHost?.tools.find((t) => t.id === 'nextflow')
      assert.equal(dirNf?.status, 'missing')
      const partialClusterValid = KERNEL_HOST_CAPABILITY_REGISTRY[
        'environments.diagnose'
      ].result.safeParse({
        ...dirReport,
        remoteHost: {
          ...dirReport.remoteHost!,
          cluster: {
            environmentRole: 'hpc-login',
            schedulers: { slurm: { state: 'available', version: '23.11' } }
          }
        }
      })
      assert.equal(partialClusterValid.success, true)
    } finally {
      clearRemoteDiagnoseCache()
      rmSync(tmp, { recursive: true, force: true })
    }
  }
)
