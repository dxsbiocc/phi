import { spawnSync } from 'node:child_process'

import type { HostDiskSpace } from '../../../shared/environmentTypes'
import { formatBytesGiB, probeDiskSpace } from '../environment/host-health'

export interface DoctorCheckResult {
  id: string
  label: string
  ok: boolean
  detail?: string
  suggestion?: string
}

export interface LocalDoctorReport {
  ok: boolean
  checks: DoctorCheckResult[]
}

export interface LocalDoctorOptions {
  requireDocker?: boolean
  workspaceDir?: string
  minFreeDiskBytes?: number
  spawnImpl?: typeof spawnSync
  diskSpaceOf?: (targetPath: string) => HostDiskSpace | undefined
}

const DEFAULT_MIN_FREE_DISK_BYTES = 512 * 1024 * 1024

function runSyncVersionProbe(
  spawnImpl: typeof spawnSync,
  binary: string,
  args: string[]
): { ok: boolean; output: string } {
  try {
    const result = spawnImpl(binary, args, { encoding: 'utf-8', timeout: 5000 })
    if (result.error || result.status !== 0) {
      return { ok: false, output: '' }
    }
    const output = (result.stdout || result.stderr || '').toString().trim().split('\n')[0] ?? ''
    return { ok: true, output }
  } catch {
    return { ok: false, output: '' }
  }
}

function checkDockerReady(spawnImpl: typeof spawnSync): DoctorCheckResult {
  const cli = runSyncVersionProbe(spawnImpl, 'docker', ['--version'])
  if (!cli.ok) {
    return {
      id: 'docker',
      label: 'Docker',
      ok: false,
      detail: 'Docker 未安装或不在 PATH 中',
      suggestion: '请安装并启动 Docker Desktop，或改用 conda profile / 远程 Linux 服务器。'
    }
  }
  const daemon = runSyncVersionProbe(spawnImpl, 'docker', [
    'info',
    '--format',
    '{{.ServerVersion}}'
  ])
  if (!daemon.ok) {
    return {
      id: 'docker',
      label: 'Docker',
      ok: false,
      detail: '已检测到 Docker 命令，但 Docker 服务未启动',
      suggestion: '请先启动 Docker Desktop 后重试，或改用 conda profile / 远程服务器。'
    }
  }
  return {
    id: 'docker',
    label: 'Docker',
    ok: true,
    detail: daemon.output || cli.output
  }
}

function checkWorkspaceDiskReady(
  workspaceDir: string,
  minFreeDiskBytes: number,
  diskSpaceOf: (targetPath: string) => HostDiskSpace | undefined
): DoctorCheckResult | undefined {
  const space = diskSpaceOf(workspaceDir)
  if (!space) return undefined
  if (space.freeBytes < minFreeDiskBytes) {
    return {
      id: 'disk',
      label: '磁盘空间',
      ok: false,
      detail: `工作目录所在磁盘剩余空间不足（仅剩 ${formatBytesGiB(space.freeBytes)}）`,
      suggestion: '请清理磁盘空间，或切换到远程 Linux / HPC 服务器执行。'
    }
  }
  return {
    id: 'disk',
    label: '磁盘空间',
    ok: true,
    detail: `可用 ${formatBytesGiB(space.freeBytes)}`
  }
}

/**
 * Local-only host dependency check. Nextflow is resolved separately through
 * Phi's managed-environment gate; Docker daemon reachability and workspace
 * disk headroom are verified here when applicable.
 */
export function checkLocalDoctor(options: LocalDoctorOptions = {}): LocalDoctorReport {
  const spawnImpl = options.spawnImpl ?? spawnSync
  const diskSpaceOf = options.diskSpaceOf ?? probeDiskSpace
  const minFreeDiskBytes = options.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES
  const checks: DoctorCheckResult[] = []

  if (options.requireDocker) {
    checks.push(checkDockerReady(spawnImpl))
  }
  if (options.workspaceDir) {
    const diskCheck = checkWorkspaceDiskReady(options.workspaceDir, minFreeDiskBytes, diskSpaceOf)
    if (diskCheck) checks.push(diskCheck)
  }

  return { ok: checks.every((check) => check.ok), checks }
}
