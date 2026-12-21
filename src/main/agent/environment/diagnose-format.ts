import { formatBytesGiB } from './host-health'
import type {
  EnvironmentDiagnosticRemoteHostProbe,
  EnvironmentDiagnosticReport,
  EnvironmentIssueGuidance,
  RemoteHostRuntimeToolStatus
} from './diagnose'

export function formatEnvironmentGuidanceText(guidance: EnvironmentIssueGuidance): string {
  const lines = [guidance.detail, '', `建议处理方式（${guidance.summary}）：`]
  for (const [index, option] of guidance.options.entries()) {
    const tag = option.recommended ? '（推荐）' : ''
    lines.push(`${index + 1}. ${option.title}${tag}：${option.summary}`)
    for (const step of option.steps) {
      lines.push(`   - ${step}`)
    }
  }
  return lines.join('\n')
}

function formatHostResourcesLines(report: EnvironmentDiagnosticReport): string[] {
  const lines: string[] = []
  if (report.hostResources) {
    const res = report.hostResources
    const wslMem =
      res.wslMemoryLimitBytes !== undefined
        ? `，WSL2 内存上限 ${formatBytesGiB(res.wslMemoryLimitBytes)}${res.wslMemoryLimitSource === 'default-half-ram' ? '（默认半数内存）' : '（来自 .wslconfig）'}`
        : ''
    lines.push(
      `本机硬件：${res.cpuCount} 核 CPU，内存 ${formatBytesGiB(res.totalMemoryBytes)}（当前可用 ${formatBytesGiB(res.freeMemoryBytes)}）${wslMem}`
    )
    if (report.runtimeRoot) {
      const diskText = res.runtimeDisk
        ? `（所在盘可用 ${formatBytesGiB(res.runtimeDisk.freeBytes)}）`
        : ''
      lines.push(`运行时目录：${report.runtimeRoot}${diskText}`)
    }
  } else if (report.runtimeRoot) {
    lines.push(`运行时目录：${report.runtimeRoot}`)
  }

  if (report.healthIssues && report.healthIssues.length > 0) {
    lines.push('环境健康检查：')
    for (const issue of report.healthIssues) {
      const tag = issue.severity === 'blocking' ? '[阻断]' : '[提醒]'
      lines.push(`- ${tag} ${issue.title}：${issue.summary}`)
      if (issue.suggestedPath) {
        lines.push(`  推荐路径：${issue.suggestedPath}`)
      }
    }
  }
  return lines
}

function formatRemoteSessionLines(report: EnvironmentDiagnosticReport): string[] {
  if (!report.remoteSession) return []
  const remoteTarget = report.remoteSession.hostLabel ?? report.remoteSession.projectId
  const remoteRoot = report.remoteSession.configuredRuntimeRoot
    ? `，远程运行时目录：${report.remoteSession.configuredRuntimeRoot}`
    : ''
  return [
    `当前会话目标：远程 SSH 项目（${remoteTarget}${remoteRoot}）；下方宿主指标反映桌面控制端本机状态，远程计算请优先使用远程主机环境、技能工具或 env_request。`
  ]
}

function formatWslStatusLines(report: EnvironmentDiagnosticReport): string[] {
  if (!report.wsl) return []
  const detail = [
    report.wsl.status,
    report.wsl.distro ? `distro=${report.wsl.distro}` : '',
    report.wsl.version !== undefined ? `v${report.wsl.version}` : ''
  ]
    .filter(Boolean)
    .join(', ')
  return [`WSL2 状态：${detail}${report.wsl.message ? ` — ${report.wsl.message}` : ''}`]
}

function formatRemoteToolItem(tool: RemoteHostRuntimeToolStatus): string {
  if (tool.status !== 'ready') return `${tool.label}=${tool.status}`
  const includePath = (tool.id === 'micromamba' || tool.id === 'nextflow') && tool.path
  if (tool.version && includePath) {
    return `${tool.label}=ready(${tool.version}, ${tool.path})`
  }
  if (tool.version) return `${tool.label}=ready(${tool.version})`
  if (tool.path) return `${tool.label}=ready(${tool.path})`
  return `${tool.label}=ready`
}

function formatRemoteClusterLines(
  c: NonNullable<EnvironmentDiagnosticRemoteHostProbe['cluster']>
): string[] {
  const lines: string[] = []
  const roleLabel =
    c.environmentRole === 'hpc-login'
      ? 'HPC 登录节点'
      : c.environmentRole === 'hpc-compute'
        ? `HPC 计算节点${c.insideJob ? `（${c.insideJob.scheduler} job ${c.insideJob.jobId}）` : ''}`
        : c.environmentRole === 'workstation'
          ? '独立服务器/工作站'
          : '未知'
  const detected = Object.entries(c.schedulers)
    .filter(([, cap]) => cap.state !== 'unavailable')
    .map(([kind, cap]) => `${kind}=${cap.state}${cap.version ? `(${cap.version})` : ''}`)
  lines.push(
    `集群与调度环境：角色=${roleLabel}，检测到调度器=${detected.length > 0 ? detected.join('，') : '无'}` +
      (c.recommendedScheduler ? `，推荐调度器=${c.recommendedScheduler}` : '') +
      (c.recommendedController ? `，推荐控制节点=${c.recommendedController}` : '') +
      (c.recommendedRuntime ? `，推荐运行时=${c.recommendedRuntime}` : '')
  )
  if (c.recommendedControllerReason) {
    lines.push(`控制节点建议理由：${c.recommendedControllerReason}`)
  }
  if (c.queues && c.queues.length > 0) {
    const queueText = c.queues
      .map((q) => {
        const meta = [
          q.isDefault ? '默认' : '',
          q.maxCpus ? `${q.maxCpus}c` : '',
          q.maxMemoryMiB ? `${Math.round(q.maxMemoryMiB / 1024)}GiB` : '',
          q.timeLimit ?? ''
        ]
          .filter(Boolean)
          .join('/')
        return meta ? `${q.name}(${meta})` : q.name
      })
      .join('，')
    lines.push(`可用队列/分区：${queueText}`)
  }
  return lines
}

function formatRemoteHardwareLine(
  remote: EnvironmentDiagnosticRemoteHostProbe
): string | undefined {
  const parts: string[] = []
  if (remote.cpuCount !== undefined) parts.push(`${remote.cpuCount} 核 CPU`)
  if (remote.totalMemoryBytes !== undefined) {
    const availText =
      remote.availableMemoryBytes !== undefined
        ? `（当前可用 ${formatBytesGiB(remote.availableMemoryBytes)}）`
        : ''
    parts.push(`内存 ${formatBytesGiB(remote.totalMemoryBytes)}${availText}`)
  } else if (remote.availableMemoryBytes !== undefined) {
    parts.push(`当前可用内存 ${formatBytesGiB(remote.availableMemoryBytes)}`)
  }
  return parts.length > 0 ? `远程硬件：${parts.join('，')}` : undefined
}

function formatRemoteManagedEnvLines(
  remote: EnvironmentDiagnosticRemoteHostProbe,
  runtimeRoot: string | undefined
): string[] {
  if (remote.managedEnvironments.length === 0) {
    const envDirHint = runtimeRoot
      ? `（目录 ${runtimeRoot}/envs；如需额外包请调用 env_request）`
      : ''
    return [`远程受管理环境：无${envDirHint}`]
  }
  const lines = [`远程受管理环境（${remote.managedEnvironments.length}）：`]
  for (const env of remote.managedEnvironments) {
    const label =
      env.ref && !env.ref.includes(env.name) ? `${env.ref} (${env.name})` : (env.ref ?? env.name)
    const interpreters = env.interpreters.length > 0 ? ` [${env.interpreters.join(', ')}]` : ''
    lines.push(`- ${label}: ${env.path}${interpreters}`)
  }
  return lines
}

function formatRemoteHostReportSummary(
  report: EnvironmentDiagnosticReport,
  remote: EnvironmentDiagnosticRemoteHostProbe
): string {
  const targetLabel =
    remote.hostLabel && remote.hostLabel !== remote.hostAlias
      ? `${remote.hostLabel} (${remote.hostAlias})`
      : remote.hostAlias
  const runtimeRoot = remote.resolvedRuntimeRoot ?? remote.configuredRuntimeRoot
  const lines: string[] = [`当前执行目标：远程 SSH 主机 ${targetLabel}`]

  if (remote.probeError) {
    lines.push(`远程主机探测失败：${remote.probeError}（请检查 SSH 连接状态或稍后重试）`)
    if (remote.workspacePath) lines.push(`远程工作区：${remote.workspacePath}`)
    if (runtimeRoot) lines.push(`远程运行时目录：${runtimeRoot}`)
    lines.push(
      `桌面控制端：${report.platform.os}/${report.platform.arch}（仅本地控制平面，已省略桌面本机指标与受管理环境）`
    )
    return lines.join('\n')
  }

  if (remote.os || remote.arch) {
    lines.push(`远程平台：${[remote.os, remote.arch].filter(Boolean).join('/')}`)
  }
  const hardwareLine = formatRemoteHardwareLine(remote)
  if (hardwareLine) lines.push(hardwareLine)
  if (remote.workspacePath) {
    const diskText = remote.workspaceDisk
      ? `（所在盘可用 ${formatBytesGiB(remote.workspaceDisk.freeBytes)} / 共 ${formatBytesGiB(remote.workspaceDisk.totalBytes)}）`
      : ''
    lines.push(`远程工作区：${remote.workspacePath}${diskText}`)
  }
  if (runtimeRoot) lines.push(`远程运行时目录：${runtimeRoot}`)
  if (remote.tools.length > 0) {
    lines.push(
      `远程运行时工具：${remote.tools.map((tool) => formatRemoteToolItem(tool)).join('，')}`
    )
  }
  if (remote.preferredWrapperRuntime) {
    lines.push(`Wrapper 默认运行时：${remote.preferredWrapperRuntime}`)
  }
  if (remote.cluster) lines.push(...formatRemoteClusterLines(remote.cluster))
  lines.push(...formatRemoteManagedEnvLines(remote, runtimeRoot))
  lines.push(
    `桌面控制端：${report.platform.os}/${report.platform.arch}（仅本地控制平面，计算与受管理环境均在上方远程 SSH 主机执行）`
  )
  return lines.join('\n')
}

export function formatDiagnosticReportSummary(report: EnvironmentDiagnosticReport): string {
  if (report.remoteHost) {
    return formatRemoteHostReportSummary(report, report.remoteHost)
  }
  const lines: string[] = [
    ...formatRemoteSessionLines(report),
    `运行平台：${report.platform.os}/${report.platform.arch}` +
      (report.platform.phiPlatform ? ` (${report.platform.phiPlatform})` : ''),
    ...formatHostResourcesLines(report),
    ...formatWslStatusLines(report)
  ]

  if (report.hostDependencies.length > 0) {
    lines.push(
      '宿主机依赖：' +
        report.hostDependencies
          .map((dep) => `${dep.label}=${dep.status}${dep.version ? `(${dep.version})` : ''}`)
          .join('，')
    )
  }

  if (report.managedEnvironments.length > 0) {
    lines.push('受管理环境：')
    for (const env of report.managedEnvironments) {
      const runtime = env.runtime ? ` [${env.runtime}]` : ''
      const reason = env.unavailableReason ? ` (${env.unavailableReason})` : ''
      lines.push(`- ${env.ref}${runtime}: ${env.state}${reason}`)
    }
  }

  lines.push(
    report.remoteHosts.length > 0
      ? `已配置远程主机（${report.remoteHosts.length}）：` +
          report.remoteHosts.map((host) => `${host.label} (${host.hostAlias})`).join('、')
      : '已配置远程主机：无'
  )

  if (report.guidance) {
    lines.push('', formatEnvironmentGuidanceText(report.guidance))
  }

  return lines.join('\n')
}
