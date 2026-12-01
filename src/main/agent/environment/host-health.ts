import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statfsSync } from 'node:fs'
import { cpus, freemem, homedir, totalmem } from 'node:os'
import { dirname, join } from 'node:path'

import type {
  HostDiskSpace,
  HostHardwareResources,
  HostHealthIssue
} from '../../../shared/environmentTypes'
import {
  hasUnsafeWindowsRuntimePath,
  resolveRuntimeRoot,
  suggestSafeWindowsRuntimeRoot
} from '../envs/runtime'
import { getPhiAgentDir } from '../runtime-paths'

const GIB = 1024 ** 3
const MIB = 1024 ** 2

export const RUNTIME_DISK_BLOCKING_BYTES = 5 * GIB
export const RUNTIME_DISK_WARNING_BYTES = 15 * GIB
export const WORKSPACE_DISK_BLOCKING_BYTES = 2 * GIB
export const WORKSPACE_DISK_WARNING_BYTES = 5 * GIB

export interface ProbeHostHealthOptions {
  platform?: NodeJS.Platform
  runtimeRoot?: string
  agentDir?: string
  projectDir?: string
  homeDir?: string
  cpuCount?: number
  totalMemoryBytes?: number
  freeMemoryBytes?: number
  diskSpaceOf?: (targetPath: string) => HostDiskSpace | undefined
  wslConfigText?: string | null
  longPathsEnabled?: boolean
}

export function formatBytesGiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`
  return `${Math.max(1, Math.round(bytes / MIB))} MB`
}

const MEMORY_UNIT_BYTES: Record<string, number> = {
  tb: 1024 ** 4,
  t: 1024 ** 4,
  gb: 1024 ** 3,
  g: 1024 ** 3,
  mb: 1024 ** 2,
  m: 1024 ** 2,
  kb: 1024,
  k: 1024,
  b: 1
}

function parseMemoryValueWithUnit(rawValue: string): number | undefined {
  const cleaned = rawValue.replace(/\s*[#;].*$/, '').trim()
  const match = /^(\d+(?:\.\d+)?)\s*(tb|t|gb|g|mb|m|kb|k|b)?$/i.exec(cleaned)
  if (!match) return undefined
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const multiplier = MEMORY_UNIT_BYTES[(match[2] ?? 'b').toLowerCase()]
  return multiplier ? Math.round(amount * multiplier) : undefined
}

export function parseWslConfigMemoryBytes(content: string): number | undefined {
  let inWsl2Section = false
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line)
    if (sectionMatch) {
      inWsl2Section = sectionMatch[1].trim().toLowerCase() === 'wsl2'
      continue
    }
    if (!inWsl2Section) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    if (line.slice(0, eqIndex).trim().toLowerCase() !== 'memory') continue
    return parseMemoryValueWithUnit(line.slice(eqIndex + 1))
  }
  return undefined
}

function statfsDiskSpace(existingDir: string): HostDiskSpace | undefined {
  try {
    const stats = statfsSync(existingDir)
    const bsize = Number(stats.bsize)
    const bavail = Number(stats.bavail)
    const blocks = Number(stats.blocks)
    if (!Number.isFinite(bsize) || !Number.isFinite(bavail) || !Number.isFinite(blocks)) {
      return undefined
    }
    return {
      path: existingDir,
      freeBytes: Math.max(0, bavail * bsize),
      totalBytes: Math.max(0, blocks * bsize)
    }
  } catch {
    return undefined
  }
}

export function probeDiskSpace(targetPath: string): HostDiskSpace | undefined {
  if (!targetPath || typeof statfsSync !== 'function') return undefined
  let current = targetPath
  for (let depth = 0; depth < 32; depth++) {
    if (existsSync(current)) return statfsDiskSpace(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

export function probeWindowsLongPathsEnabled(
  exec: typeof execFileSync = execFileSync
): boolean | undefined {
  if (process.platform !== 'win32') return undefined
  try {
    const out = exec(
      'reg.exe',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'LongPathsEnabled'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 2_000 }
    )
    const match = /LongPathsEnabled\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i.exec(out)
    if (!match) return undefined
    const value = Number.parseInt(match[1], 16)
    if (value === 1) return true
    if (value === 0) return false
    return undefined
  } catch {
    return undefined
  }
}

function readWslConfigText(home: string): string | undefined {
  const path = join(home, '.wslconfig')
  if (!existsSync(path)) return undefined
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function buildRuntimePathIssues(
  platform: NodeJS.Platform,
  runtimeRoot: string,
  agentDir: string,
  longPathsEnabled: boolean | undefined
): HostHealthIssue[] {
  if (platform !== 'win32') return []
  const issues: HostHealthIssue[] = []
  const { nonAscii, whitespace } = hasUnsafeWindowsRuntimePath(runtimeRoot)
  const suggestedPath = suggestSafeWindowsRuntimeRoot(agentDir)

  if (nonAscii) {
    issues.push({
      code: 'windows_non_ascii_runtime_path',
      severity: 'blocking',
      title: 'Windows 运行时路径包含中文或非 ASCII 字符',
      summary: `当前托管环境目录 "${runtimeRoot}" 包含中文或非英文字符，可能导致 Conda / Python / R 解压与运行失败。`,
      detail: `Runtime root "${runtimeRoot}" contains non-ASCII characters on Windows.`,
      suggestedPath,
      steps: [
        `建议在设置中将运行时目录配置为纯英文短路径（如 "${suggestedPath}"），或把现有环境目录迁移到该路径后在 settings.json 中写入 "runtimeRoot"。`,
        '对于新安装用户，Phi 会自动将后续新环境放置到纯英文公共路径，避免中文用户名踩坑。'
      ]
    })
  } else if (whitespace) {
    issues.push({
      code: 'windows_space_in_runtime_path',
      severity: 'warning',
      title: 'Windows 运行时路径包含空格',
      summary: `当前托管环境目录 "${runtimeRoot}" 包含空格，部分生信工具或脚本解析路径时可能出错。`,
      detail: `Runtime root "${runtimeRoot}" contains whitespace on Windows.`,
      suggestedPath,
      steps: [
        `建议将运行时目录调整为无空格短路径（如 "${suggestedPath}"），可通过 settings.json 的 "runtimeRoot" 指定。`
      ]
    })
  }

  if (longPathsEnabled === false && runtimeRoot.length > 40) {
    issues.push({
      code: 'windows_long_paths_disabled',
      severity: 'warning',
      title: 'Windows 系统尚未开启长路径支持',
      summary: `系统注册表 LongPathsEnabled=0 且当前运行时路径长度为 ${runtimeRoot.length} 个字符，深层 Conda 包解压可能触发 260 字符限制。`,
      detail: 'Windows LongPathsEnabled is disabled while runtime root exceeds 40 characters.',
      suggestedPath,
      steps: [
        `使用更短的纯英文运行时目录（如 "${suggestedPath}"），或在管理员 PowerShell 中开启 Windows 长路径支持。`
      ]
    })
  }

  return issues
}

function buildDiskIssues(
  runtimeRoot: string,
  runtimeDisk: HostDiskSpace | undefined,
  projectDir: string | undefined,
  workspaceDisk: HostDiskSpace | undefined
): HostHealthIssue[] {
  const issues: HostHealthIssue[] = []
  let runtimeFlagged = false

  if (runtimeDisk && runtimeDisk.freeBytes < RUNTIME_DISK_WARNING_BYTES) {
    runtimeFlagged = true
    const blocking = runtimeDisk.freeBytes < RUNTIME_DISK_BLOCKING_BYTES
    const freeLabel = formatBytesGiB(runtimeDisk.freeBytes)
    issues.push({
      code: 'low_runtime_disk_space',
      severity: blocking ? 'blocking' : 'warning',
      title: blocking ? '运行时磁盘剩余空间严重不足' : '运行时磁盘剩余空间偏低',
      summary: `运行时目录 "${runtimeRoot}" 所在磁盘仅剩 ${freeLabel} 可用，构建 Python/R/Nextflow 环境通常需要 5–15 GB 空间。`,
      detail: `Runtime disk at ${runtimeDisk.path} has ${freeLabel} free.`,
      steps: [
        '在「设置 → 环境」中清理不再使用的旧环境或软件包缓存。',
        '或将运行时目录迁移到剩余空间更充足的磁盘分区（例如 D:\\PhiRuntime）。'
      ]
    })
  }

  if (projectDir && workspaceDisk && workspaceDisk.freeBytes < WORKSPACE_DISK_WARNING_BYTES) {
    const sameVolumeAsRuntime =
      runtimeDisk &&
      workspaceDisk.path === runtimeDisk.path &&
      workspaceDisk.freeBytes === runtimeDisk.freeBytes
    if (!sameVolumeAsRuntime || !runtimeFlagged) {
      const blocking = workspaceDisk.freeBytes < WORKSPACE_DISK_BLOCKING_BYTES
      const freeLabel = formatBytesGiB(workspaceDisk.freeBytes)
      issues.push({
        code: 'low_workspace_disk_space',
        severity: blocking ? 'blocking' : 'warning',
        title: blocking ? '项目工作区磁盘空间严重不足' : '项目工作区磁盘空间偏低',
        summary: `项目目录 "${projectDir}" 所在磁盘仅剩 ${freeLabel} 可用，运行分析任务可能因中间结果占满磁盘而中断。`,
        detail: `Workspace disk at ${workspaceDisk.path} has ${freeLabel} free.`,
        steps: [
          '清理工作区历史中间文件，或将数据目录移动到空间更充足的磁盘。',
          '对于大体积测序或组学任务，建议优先切换到远程 Linux / HPC 集群执行。'
        ]
      })
    }
  }

  return issues
}

function resolveWslMemoryLimit(
  platform: NodeJS.Platform,
  home: string,
  totalMemoryBytes: number,
  wslConfigText: string | null | undefined
): {
  wslMemoryLimitBytes?: number
  wslMemoryLimitSource?: HostHardwareResources['wslMemoryLimitSource']
} {
  if (platform !== 'win32') return {}
  const configText = wslConfigText === undefined ? readWslConfigText(home) : wslConfigText
  const configured =
    typeof configText === 'string' ? parseWslConfigMemoryBytes(configText) : undefined
  if (configured !== undefined) {
    return { wslMemoryLimitBytes: configured, wslMemoryLimitSource: 'wslconfig' }
  }
  if (totalMemoryBytes > 0) {
    return {
      wslMemoryLimitBytes: Math.floor(totalMemoryBytes / 2),
      wslMemoryLimitSource: 'default-half-ram'
    }
  }
  return {}
}

export function probeHostHealth(options: ProbeHostHealthOptions = {}): {
  resources: HostHardwareResources
  issues: HostHealthIssue[]
} {
  const platform = options.platform ?? process.platform
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const runtimeRoot = options.runtimeRoot ?? resolveRuntimeRoot(agentDir, { platform })
  const home = options.homeDir ?? homedir()
  const diskOf = options.diskSpaceOf ?? probeDiskSpace

  const cpuCount = options.cpuCount ?? Math.max(1, cpus().length)
  const totalMemoryBytes = options.totalMemoryBytes ?? totalmem()
  const freeMemoryBytes = options.freeMemoryBytes ?? freemem()
  const runtimeDisk = diskOf(runtimeRoot)
  const workspaceDisk = options.projectDir ? diskOf(options.projectDir) : undefined
  const wslMemory = resolveWslMemoryLimit(platform, home, totalMemoryBytes, options.wslConfigText)

  const longPathsEnabled =
    platform === 'win32' ? (options.longPathsEnabled ?? probeWindowsLongPathsEnabled()) : undefined

  const resources: HostHardwareResources = {
    cpuCount,
    totalMemoryBytes,
    freeMemoryBytes,
    ...(runtimeDisk ? { runtimeDisk } : {}),
    ...(workspaceDisk ? { workspaceDisk } : {}),
    ...wslMemory
  }

  const issues: HostHealthIssue[] = [
    ...buildRuntimePathIssues(platform, runtimeRoot, agentDir, longPathsEnabled),
    ...buildDiskIssues(runtimeRoot, runtimeDisk, options.projectDir, workspaceDisk)
  ]

  return { resources, issues }
}
