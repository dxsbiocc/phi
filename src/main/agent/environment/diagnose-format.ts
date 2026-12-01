import { formatBytesGiB } from './host-health'
import type { EnvironmentDiagnosticReport, EnvironmentIssueGuidance } from './diagnose'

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

export function formatDiagnosticReportSummary(report: EnvironmentDiagnosticReport): string {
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
