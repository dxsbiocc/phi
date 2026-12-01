import assert from 'node:assert/strict'
import type { spawnSync } from 'node:child_process'
import test from 'node:test'

import { checkLocalDoctor } from '../src/main/agent/wrappers/doctor'
import {
  computeLocalResourceCaps,
  evaluateLocalWrapperPreflight,
  formatNextflowMemoryCap,
  formatWrapperPreflightAgentNote,
  parseResourceMemoryBytes,
  renderLocalResourceLimitsConfig
} from '../src/main/agent/wrappers/local-preflight'

const GIB = 1024 ** 3
const MIB = 1024 ** 2

test('parseResourceMemoryBytes and formatNextflowMemoryCap handle GB/MB/TB cleanly', () => {
  assert.equal(parseResourceMemoryBytes('8 GB'), 8 * GIB)
  assert.equal(parseResourceMemoryBytes('512 MB'), 512 * MIB)
  assert.equal(parseResourceMemoryBytes('1.5 TB'), Math.round(1.5 * 1024 ** 4))
  assert.equal(parseResourceMemoryBytes('bad'), undefined)
  assert.equal(parseResourceMemoryBytes(undefined), undefined)

  assert.equal(formatNextflowMemoryCap(12 * GIB + 500 * MIB), '12 GB')
  assert.equal(formatNextflowMemoryCap(1500 * MIB), '1280 MB')
  assert.equal(formatNextflowMemoryCap(100 * MIB), '512 MB')
})

test('computeLocalResourceCaps clamps heavy/exceeding jobs safely and leaves light jobs uncapped', () => {
  assert.equal(
    computeLocalResourceCaps(
      { cpuCount: 8, effectiveMemoryBytes: 16 * GIB },
      { cpus: 4, memoryBytes: 4 * GIB, resourceClass: 'light' }
    ),
    undefined
  )

  const heavyCaps = computeLocalResourceCaps(
    { cpuCount: 8, effectiveMemoryBytes: 8 * GIB },
    { cpus: 16, memoryBytes: 16 * GIB, resourceClass: 'heavy' }
  )
  assert.deepEqual(heavyCaps, {
    maxCpus: 7,
    maxMemoryBytes: 6 * GIB,
    maxMemoryLabel: '6 GB'
  })

  const config = renderLocalResourceLimitsConfig(heavyCaps!)
  assert.match(config, /cpus: 7/)
  assert.match(config, /memory: '6 GB'/)
  assert.match(config, /\$local/)
})

test('evaluateLocalWrapperPreflight evaluates Windows WSL2 limit, HPC thresholds, and workspace disk', () => {
  const okPlan = evaluateLocalWrapperPreflight({
    resourceClass: 'light',
    resources: { cpus: 2, memory: '4 GB' },
    hostHealth: {
      resources: {
        cpuCount: 8,
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 10 * GIB,
        workspaceDisk: { path: '/work', freeBytes: 80 * GIB, totalBytes: 256 * GIB }
      },
      issues: []
    },
    remoteConfigured: false
  })
  assert.equal(okPlan.verdict, 'ok')
  assert.equal(okPlan.recommendRemote, false)
  assert.equal(okPlan.localCaps, undefined)

  // Windows 16 GB host with default 8 GB WSL2 cap running a 12 GB standard workflow
  const wslBlocked = evaluateLocalWrapperPreflight({
    resourceClass: 'standard',
    resources: { cpus: 4, memory: '12 GB' },
    hostHealth: {
      resources: {
        cpuCount: 8,
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 10 * GIB,
        wslMemoryLimitBytes: 8 * GIB,
        wslMemoryLimitSource: 'default-half-ram'
      },
      issues: []
    },
    remoteConfigured: false,
    availableRemoteHosts: ['Lab Cluster (slurm-01)']
  })
  assert.equal(wslBlocked.verdict, 'exceeds_capacity')
  assert.equal(wslBlocked.recommendRemote, true)
  assert.equal(wslBlocked.host.wslMemoryLimited, true)
  assert.equal(wslBlocked.localCaps?.maxMemoryLabel, '6 GB')
  assert.match(wslBlocked.reasons.join('\n'), /WSL2 内存上限限制/)
  assert.match(formatWrapperPreflightAgentNote(wslBlocked), /slurm-01/)

  // Heavy workflow on 32 GB host -> caution with remote recommendation and safe caps
  const heavyCaution = evaluateLocalWrapperPreflight({
    resourceClass: 'heavy',
    resources: { cpus: 8, memory: '16 GB' },
    hostHealth: {
      resources: {
        cpuCount: 8,
        totalMemoryBytes: 32 * GIB,
        freeMemoryBytes: 24 * GIB
      },
      issues: []
    },
    remoteConfigured: true
  })
  assert.equal(heavyCaution.verdict, 'caution')
  assert.equal(heavyCaution.recommendRemote, true)
  assert.equal(heavyCaution.localCaps?.maxCpus, 7)
  assert.equal(heavyCaution.localCaps?.maxMemoryLabel, '24 GB')
})

test('checkLocalDoctor distinguishes Docker CLI missing vs daemon stopped, and checks disk space', () => {
  const missingDocker = checkLocalDoctor({
    requireDocker: true,
    spawnImpl: (() => ({ status: 1, stdout: '', stderr: '' })) as unknown as typeof spawnSync
  })
  assert.equal(missingDocker.ok, false)
  assert.match(missingDocker.checks[0]?.detail ?? '', /未安装/)
  assert.match(missingDocker.checks[0]?.suggestion ?? '', /Docker Desktop/)

  const stoppedDaemon = checkLocalDoctor({
    requireDocker: true,
    spawnImpl: ((_bin: string, args: string[]) =>
      args[0] === '--version'
        ? { status: 0, stdout: 'Docker version 27.0.0\n', stderr: '' }
        : { status: 1, stdout: '', stderr: 'Cannot connect' }) as unknown as typeof spawnSync
  })
  assert.equal(stoppedDaemon.ok, false)
  assert.match(stoppedDaemon.checks[0]?.detail ?? '', /未启动/)

  const lowDisk = checkLocalDoctor({
    workspaceDir: '/tmp/project',
    diskSpaceOf: () => ({ path: '/tmp', freeBytes: 200 * MIB, totalBytes: 50 * GIB })
  })
  assert.equal(lowDisk.ok, false)
  assert.equal(lowDisk.checks[0]?.id, 'disk')
  assert.match(lowDisk.checks[0]?.suggestion ?? '', /清理磁盘空间/)
})
