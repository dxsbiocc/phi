import { formatBytesGiB } from './host-health'
import type {
  EnvironmentDiagnosticManagedEntry,
  EnvironmentDiagnosticRemoteHostProbe,
  EnvironmentDiagnosticReport,
  EnvironmentIssueGuidance,
  RemoteHostManagedEnvironmentEntry,
  RemoteHostRuntimeToolStatus
} from './diagnose'

function normalizePackageToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[^:\s]+::/, '')
    .replace(/[=<>!~\s].*$/, '')
}

function stripEcosystemPrefix(name: string): string {
  return name.replace(/^(?:r-|bioconductor-|py-)/, '')
}

export function parsePackageQueries(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const token of raw.split(/[,;\s]+/)) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

function remoteEnvMatchesSinglePackage(
  env: RemoteHostManagedEnvironmentEntry,
  packageQuery: string
): boolean {
  const queryNorm = normalizePackageToken(packageQuery)
  if (!queryNorm) return true
  if (resolveMatchedPackageSpec(env, packageQuery) !== undefined) return true
  const queryBare = stripEcosystemPrefix(queryNorm)
  if (queryBare.length < 2) return false
  const identityTokens = `${env.name} ${env.ref ?? ''}`
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  return identityTokens.includes(queryBare)
}

function formatRemoteEnvPackageMeta(env: RemoteHostManagedEnvironmentEntry): string {
  const parts: string[] = []
  if (env.baseRef && env.baseRef !== env.ref) {
    parts.push(`base: ${env.baseRef}`)
  }
  if (env.addedPackages && env.addedPackages.length > 0) {
    const shown = env.addedPackages.slice(0, 8)
    const extra =
      env.addedPackages.length > shown.length ? ` +${env.addedPackages.length - shown.length}` : ''
    parts.push(`added: ${shown.join(', ')}${extra}`)
  } else if (env.packages && env.packages.length > 0) {
    const shown = env.packages.slice(0, 8)
    const extra =
      env.packages.length > shown.length ? ` +${env.packages.length - shown.length}` : ''
    parts.push(`packages: ${shown.join(', ')}${extra}`)
  }
  return parts.length > 0 ? ` (${parts.join('; ')})` : ''
}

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

function resolveMatchedPackageSpec(
  env: { readonly packages?: readonly string[]; readonly addedPackages?: readonly string[] },
  packageQuery: string
): string | undefined {
  const queryNorm = normalizePackageToken(packageQuery)
  if (!queryNorm) return undefined
  const queryBare = stripEcosystemPrefix(queryNorm)
  const lists = [env.addedPackages, env.packages]
  for (const list of lists) {
    if (!list) continue
    for (const spec of list) {
      const specNorm = normalizePackageToken(spec)
      if (!specNorm) continue
      if (specNorm === queryNorm || stripEcosystemPrefix(specNorm) === queryBare) {
        return specNorm
      }
    }
  }
  return undefined
}

const NON_R_BUILD_PACKAGES = new Set([
  'compilers',
  'make',
  'cmake',
  'pkg-config',
  'git',
  'curl',
  'wget',
  'nextflow',
  'openjdk'
])

function isROnlyEnvironment(env: {
  readonly ref?: string
  readonly baseRef?: string
  readonly packages?: readonly string[]
  readonly addedPackages?: readonly string[]
  readonly interpreters?: readonly string[]
}): boolean {
  const interpreters = env.interpreters ?? []
  if (interpreters.includes('python')) return false
  const allPkgs = [...(env.packages ?? []), ...(env.addedPackages ?? [])].map(normalizePackageToken)
  if (allPkgs.includes('python')) return false
  if (interpreters.includes('R') || allPkgs.includes('r-base')) return true
  const ref = env.baseRef ?? env.ref ?? ''
  return /^(?:phi:r@|project:(?:phi-)?r(?:-|$))/i.test(ref)
}

function formatHintRequestSpec(
  env: {
    readonly ref?: string
    readonly baseRef?: string
    readonly packages?: readonly string[]
    readonly addedPackages?: readonly string[]
    readonly interpreters?: readonly string[]
  },
  packageQuery: string
): string | undefined {
  const matched = resolveMatchedPackageSpec(env, packageQuery)
  if (matched && (matched.startsWith('r-') || matched.startsWith('bioconductor-'))) {
    return matched
  }
  const queryNorm = normalizePackageToken(packageQuery)
  if (queryNorm.startsWith('r-') || queryNorm.startsWith('bioconductor-')) {
    return matched ? queryNorm : undefined
  }
  if (!matched) return undefined
  if (isROnlyEnvironment(env) && !NON_R_BUILD_PACKAGES.has(matched)) {
    return `r-${matched}`
  }
  return matched
}

function formatLocalQueryRequestSpec(
  env: EnvironmentDiagnosticManagedEntry,
  allEnvironments: readonly EnvironmentDiagnosticManagedEntry[],
  packageQuery: string
): string {
  const direct = formatHintRequestSpec(env, packageQuery)
  if (direct) return direct
  for (const peer of allEnvironments) {
    const peerMatch = resolveMatchedPackageSpec(peer, packageQuery)
    if (peerMatch && (peerMatch.startsWith('r-') || peerMatch.startsWith('bioconductor-'))) {
      return peerMatch
    }
  }
  const trimmed = packageQuery.trim()
  const queryNorm = normalizePackageToken(trimmed)
  if (
    queryNorm &&
    !queryNorm.startsWith('r-') &&
    !queryNorm.startsWith('bioconductor-') &&
    isROnlyEnvironment(env) &&
    !NON_R_BUILD_PACKAGES.has(queryNorm)
  ) {
    const suffix = trimmed.replace(/^[^:\s]+::/, '').slice(queryNorm.length)
    return `r-${queryNorm}${suffix}`
  }
  return trimmed
}

function formatRemoteReuseBindingHint(
  entries: readonly RemoteHostManagedEnvironmentEntry[],
  queries: readonly string[]
): string | undefined {
  const candidates = entries
    .map((env) => {
      const baseRef = env.baseRef ?? env.ref
      if (!baseRef || !/^(?:phi|project):/.test(baseRef)) return undefined
      const specs: string[] = []
      for (const query of queries) {
        const matched = resolveMatchedPackageSpec(env, query)
        if (!matched) return undefined
        specs.push(matched)
      }
      return { env, baseRef, specs }
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined)
    .sort((left, right) => {
      const leftLen = (left.env.packages ?? left.env.addedPackages ?? []).length
      const rightLen = (right.env.packages ?? right.env.addedPackages ?? []).length
      return leftLen - rightLen
    })
  const best = candidates[0]
  if (!best) return undefined
  const specList = best.specs.map((spec) => `"${spec}"`).join(', ')
  return `复用绑定提示：请勿硬编码上述绝对路径；直接调用 env_request(environment="${best.baseRef}", packages=[${specList}])，Phi 会自动复用上述兼容超集并绑定到当前项目（零重建、零重下载，并自动通过 Rscript / python3 shim 生效）。`
}

function formatRemoteManagedEnvEntryLine(
  env: RemoteHostManagedEnvironmentEntry,
  coverageTag = ''
): string {
  const label =
    env.ref && !env.ref.includes(env.name) ? `${env.ref} (${env.name})` : (env.ref ?? env.name)
  const pkgMeta = formatRemoteEnvPackageMeta(env)
  const interpreters = env.interpreters.length > 0 ? ` [${env.interpreters.join(', ')}]` : ''
  return `- ${label}${coverageTag}${pkgMeta}: ${env.path}${interpreters}`
}

function formatMultiPackageRemoteEnvs(
  remote: EnvironmentDiagnosticRemoteHostProbe,
  queries: readonly string[]
): string[] {
  const scored = remote.managedEnvironments
    .map((env) => {
      const matched: string[] = []
      const missing: string[] = []
      for (const q of queries) {
        if (remoteEnvMatchesSinglePackage(env, q)) matched.push(q)
        else missing.push(q)
      }
      return { env, matched, missing }
    })
    .filter((item) => item.matched.length > 0)
    .sort((left, right) => {
      const matchDiff = right.matched.length - left.matched.length
      if (matchDiff !== 0) return matchDiff
      const leftLen = (left.env.packages ?? left.env.addedPackages ?? []).length
      const rightLen = (right.env.packages ?? right.env.addedPackages ?? []).length
      return leftLen - rightLen
    })
  const queryLabel = queries.join(', ')
  if (scored.length === 0) {
    return [
      `远程受管理环境（匹配包 "${queryLabel}"：0/${remote.managedEnvironments.length}；可调用 env_request 一次性打包安装预编译包，R/Bioconductor 包请使用 r-<小写> 或 bioconductor-<小写> 命名；仅 CRAN 提供的 R 包同样按 r-<小写> 请求，Phi 会自动改为 CRAN 源码安装）`
    ]
  }
  const lines = [
    `远程受管理环境（多包匹配 "${queryLabel}"：${scored.length}/${remote.managedEnvironments.length}，按命中度排序）：`
  ]
  for (const item of scored) {
    const missingText = item.missing.length > 0 ? `；缺：${item.missing.join(', ')}` : ''
    const tag = ` [命中 ${item.matched.length}/${queries.length}：${item.matched.join(', ')}${missingText}]`
    lines.push(formatRemoteManagedEnvEntryLine(item.env, tag))
  }
  const fullMatches = scored.filter((item) => item.missing.length === 0).map((item) => item.env)
  if (fullMatches.length > 0) {
    const hint = formatRemoteReuseBindingHint(fullMatches, queries)
    if (hint) lines.push(hint)
  } else {
    const reusableTop = scored.find((item) => {
      const ref = item.env.baseRef ?? item.env.ref
      return Boolean(ref && /^(?:phi|project):/.test(ref))
    })
    const topRef = reusableTop?.env.baseRef ?? reusableTop?.env.ref
    if (reusableTop && topRef) {
      lines.push(
        `覆盖度提示：最高可复用命中 ${reusableTop.matched.length}/${queries.length}（缺：${reusableTop.missing.join(', ')}）；可优先使用 env_request 基于 ${topRef} 补齐缺失包，避免手写脚本循环扫描。`
      )
    }
  }
  return lines
}

function formatRemoteManagedEnvLines(
  remote: EnvironmentDiagnosticRemoteHostProbe,
  runtimeRoot: string | undefined,
  packageQuery?: string
): string[] {
  if (remote.managedEnvironments.length === 0) {
    const envDirHint = runtimeRoot
      ? `（目录 ${runtimeRoot}/envs；如需额外包请调用 env_request）`
      : ''
    return [`远程受管理环境：无${envDirHint}`]
  }
  const queries = packageQuery ? parsePackageQueries(packageQuery) : []
  if (queries.length > 1) {
    return formatMultiPackageRemoteEnvs(remote, queries)
  }
  const singleQuery = queries[0]
  const entries = singleQuery
    ? remote.managedEnvironments.filter((env) => remoteEnvMatchesSinglePackage(env, singleQuery))
    : remote.managedEnvironments
  if (singleQuery && entries.length === 0) {
    return [
      `远程受管理环境（匹配包 "${singleQuery}"：0/${remote.managedEnvironments.length}；可调用 env_request 安装预编译包，R/Bioconductor 包请使用 r-<小写> 或 bioconductor-<小写> 命名，仅 CRAN 提供的 R 包同样按 r-<小写> 请求（Phi 会自动改为 CRAN 源码安装），Phi 会自动复用兼容环境）`
    ]
  }
  const header = singleQuery
    ? `远程受管理环境（匹配包 "${singleQuery}"：${entries.length}/${remote.managedEnvironments.length}）：`
    : `远程受管理环境（${entries.length}）：`
  const lines = [header]
  for (const env of entries) {
    lines.push(formatRemoteManagedEnvEntryLine(env))
  }
  if (singleQuery) {
    const bindingHint = formatRemoteReuseBindingHint(entries, [singleQuery])
    if (bindingHint) lines.push(bindingHint)
  }
  return lines
}

function formatRemoteProbeErrorReport(
  headerLine: string,
  report: EnvironmentDiagnosticReport,
  remote: EnvironmentDiagnosticRemoteHostProbe,
  runtimeRoot: string | undefined
): string {
  const lines = [
    headerLine,
    `远程主机探测失败：${remote.probeError}（请检查 SSH 连接状态或稍后重试）`
  ]
  if (remote.workspacePath) lines.push(`远程工作区：${remote.workspacePath}`)
  if (runtimeRoot) lines.push(`远程运行时目录：${runtimeRoot}`)
  lines.push(
    `桌面控制端：${report.platform.os}/${report.platform.arch}（仅本地控制平面，已省略桌面本机指标与受管理环境）`
  )
  return lines.join('\n')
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
  const headerLine = `当前执行目标：远程 SSH 主机 ${targetLabel}`

  if (remote.probeError) {
    return formatRemoteProbeErrorReport(headerLine, report, remote, runtimeRoot)
  }

  const lines: string[] = [headerLine]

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
  lines.push(...formatRemoteManagedEnvLines(remote, runtimeRoot, report.packageQuery))
  lines.push(
    `桌面控制端：${report.platform.os}/${report.platform.arch}（仅本地控制平面，计算与受管理环境均在上方远程 SSH 主机执行）`
  )
  return lines.join('\n')
}

function formatLocalManagedEnvLine(env: EnvironmentDiagnosticManagedEntry, tag = ''): string {
  const runtime = env.runtime ? ` [${env.runtime}]` : ''
  const reason = env.unavailableReason ? ` (${env.unavailableReason})` : ''
  const overrides = env.overrideFrom?.length ? `（替代 ${env.overrideFrom.join(', ')}）` : ''
  return `- ${env.ref}${runtime}${overrides}${tag}: ${env.state}${reason}`
}

function isExtendableLocalEnvironmentRef(ref: string): boolean {
  return /^(?:phi|project|plugin):/.test(ref)
}

/**
 * Rank local managed environments by how many queried packages they already declare,
 * mirroring the remote report, so the agent can reuse one before requesting a new build.
 */
function formatLocalManagedEnvCoverage(
  environments: readonly EnvironmentDiagnosticManagedEntry[],
  queries: readonly string[]
): string[] {
  const queryLabel = queries.join(', ')
  const scored = environments
    .map((env) => {
      const matched: string[] = []
      const missing: string[] = []
      for (const query of queries) {
        if (resolveMatchedPackageSpec(env, query)) matched.push(query)
        else missing.push(query)
      }
      return { env, matched, missing }
    })
    .filter((item) => item.matched.length > 0 && item.env.state !== 'unavailable')
    .sort(
      (left, right) =>
        right.matched.length - left.matched.length ||
        (left.env.packages?.length ?? 0) - (right.env.packages?.length ?? 0)
    )
  if (scored.length === 0) {
    return [
      `本机受管理环境（匹配包 "${queryLabel}"：0/${environments.length}；可调用 env_request 一次性打包安装，R/Bioconductor 包请使用 r-<小写> 或 bioconductor-<小写> 命名；仅 CRAN 提供的 R 包同样按 r-<小写> 请求，Phi 会自动改为 CRAN 源码安装）`
    ]
  }
  const lines = [
    `本机受管理环境（匹配包 "${queryLabel}"：${scored.length}/${environments.length}，按命中度排序）：`
  ]
  for (const item of scored) {
    const missingText = item.missing.length > 0 ? `；缺：${item.missing.join(', ')}` : ''
    lines.push(
      formatLocalManagedEnvLine(
        item.env,
        ` [命中 ${item.matched.length}/${queries.length}：${item.matched.join(', ')}${missingText}]`
      )
    )
  }
  const extendable = scored.filter((item) => isExtendableLocalEnvironmentRef(item.env.ref))
  const full = extendable.find((item) => item.missing.length === 0)
  const best = full ?? extendable[0]
  if (best) {
    const packages = queries
      .map((query) => `"${formatLocalQueryRequestSpec(best.env, environments, query)}"`)
      .join(', ')
    lines.push(
      full
        ? `复用提示：${full.env.ref} 已包含全部所需包；直接调用 env_request(environment="${full.env.ref}", packages=[${packages}])，Phi 会直接复用该环境并绑定，不会重新求解、下载或编译。`
        : `覆盖度提示：${best.env.ref} 命中最多（缺：${best.missing.join(', ')}）；可调用 env_request(environment="${best.env.ref}", packages=[${packages}]) 基于它补齐缺失包。`
    )
  }
  return lines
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

  const queries = report.packageQuery ? parsePackageQueries(report.packageQuery) : []
  if (queries.length > 0) {
    lines.push(...formatLocalManagedEnvCoverage(report.managedEnvironments, queries))
  } else if (report.managedEnvironments.length > 0) {
    lines.push('受管理环境：')
    for (const env of report.managedEnvironments) lines.push(formatLocalManagedEnvLine(env))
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
