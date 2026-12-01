import type {
  EnvironmentIssueGuidance,
  EnvironmentRemediationOption
} from '../../../shared/environmentTypes'
import type { RemoteHostProfile } from '../remote-hosts'

export interface ClassifyRuntimeFailureInput {
  errorText: string
  exitCode?: number
  ref?: string
  platform?: NodeJS.Platform
  remoteHosts?: readonly Pick<RemoteHostProfile, 'label' | 'hostAlias'>[]
}

const OOM_RE =
  /outofmemoryerror|memoryerror|std::bad_alloc|cannot allocate memory|oom-killer|killed.*memory|memory limit exceeded/i
const DISK_FULL_RE = /enospc|no space left on device|disk full|not enough space on the disk/i
const DOCKER_DAEMON_RE =
  /cannot connect to the docker daemon|dockerdesktoplinuxengine|is the docker daemon running|error during connect.*docker|pipe\/docker_engine/i
const WSL_RUNTIME_RE =
  /hcs_e_|wslregisterdistribution|0x80370102|0x800701bc|virtual machine platform|wsl2.*not ready|wsl\.exe.*failed/i
const PATH_PERMISSION_RE =
  /max_path|filename too long|path too long|eacces|eperm|access is denied|being used by another process|被另一进程占用/i
const NETWORK_MIRROR_RE =
  /etimedout|econnreset|econnrefused|enotfound|could not resolve host|certificate_verify_failed|unable to get local issuer certificate|download failed|connection reset|http (502|503|504)/i

function remoteServerOption(
  remoteHosts: readonly Pick<RemoteHostProfile, 'label' | 'hostAlias'>[],
  purpose: string,
  recommended: boolean
): EnvironmentRemediationOption {
  if (remoteHosts.length > 0) {
    const names = remoteHosts.slice(0, 4).map((host) => `${host.label} (${host.hostAlias})`)
    return {
      id: 'use-remote-host',
      title: '切换到已配置的远程 Linux / HPC 服务器',
      recommended,
      summary: `已检测到 ${remoteHosts.length} 个远程主机（${names.join('、')}），可直接将${purpose}调度到集群执行。`,
      steps: ['在项目设置或计划卡片的执行目标中选择远程主机并重新提交。'],
      settingsTarget: 'remote-hosts'
    }
  }
  return {
    id: 'configure-remote-host',
    title: '配置远程 Linux / Slurm 服务器',
    recommended,
    summary: `本机资源或环境受限时，建议将${purpose}交给远程 Linux 服务器或 HPC 集群执行。`,
    steps: [
      '打开「设置 → 远程主机」，添加可免密 SSH 登录的 Linux 服务器或 Slurm 集群。',
      '绑定项目远程目录后重新提交任务。'
    ],
    settingsTarget: 'remote-hosts'
  }
}

function compactDetail(errorText: string): string {
  const lines = errorText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const joined = lines.slice(-3).join(' | ').replace(/\s+/g, ' ').trim()
  if (!joined) return 'Execution failed with a recognized runtime blocker.'
  return joined.length <= 240 ? joined : `${joined.slice(0, 239)}…`
}

function oomGuidance(input: ClassifyRuntimeFailureInput): EnvironmentIssueGuidance {
  const remoteHosts = input.remoteHosts ?? []
  const isWin = (input.platform ?? process.platform) === 'win32'
  const localSteps = [
    '减少单次并发线程数或分批处理样本后重试。',
    ...(isWin
      ? [
          '如需扩大 Windows WSL2 可用内存，可在 `%USERPROFILE%\\.wslconfig` 的 `[wsl2]` 下调大 `memory=`（例如 `memory=16GB`），保存后在 PowerShell 运行 `wsl --shutdown` 生效。'
        ]
      : [])
  ]
  return {
    code: 'out_of_memory',
    ...(input.ref ? { ref: input.ref } : {}),
    summary: '内存不足导致任务被系统中止（OOM）。',
    detail: compactDetail(input.errorText),
    options: [
      remoteServerOption(remoteHosts, '高内存分析任务', true),
      {
        id: 'reduce-local-memory',
        title: '降低本机并发或调高 WSL2 内存上限后重试',
        recommended: false,
        summary: '可通过降低线程/并发数减小峰值内存占用。',
        steps: localSteps,
        ...(isWin ? { commands: ['wsl --shutdown'] } : {}),
        settingsTarget: 'environment'
      }
    ]
  }
}

function diskFullGuidance(input: ClassifyRuntimeFailureInput): EnvironmentIssueGuidance {
  const remoteHosts = input.remoteHosts ?? []
  return {
    code: 'disk_full',
    ...(input.ref ? { ref: input.ref } : {}),
    summary: '磁盘剩余空间不足，文件写入失败。',
    detail: compactDetail(input.errorText),
    options: [
      {
        id: 'clean-local-disk',
        title: '清理未使用的环境和软件包缓存',
        recommended: remoteHosts.length === 0,
        summary: '释放运行时和工作区磁盘空间后即可重新执行（已下载的缓存可自动复用）。',
        steps: [
          '打开「设置 → 环境」，清理不再使用的旧环境或缓存。',
          '删除工作区历史临时目录（如 `work/` 中不再需要的中间文件）后重试。'
        ],
        settingsTarget: 'environment'
      },
      remoteServerOption(remoteHosts, '大体积数据任务', remoteHosts.length > 0)
    ]
  }
}

function dockerGuidance(input: ClassifyRuntimeFailureInput): EnvironmentIssueGuidance {
  const remoteHosts = input.remoteHosts ?? []
  return {
    code: 'docker_daemon_unavailable',
    ...(input.ref ? { ref: input.ref } : {}),
    summary: 'Docker 服务未启动或无法连接。',
    detail: compactDetail(input.errorText),
    options: [
      {
        id: 'start-docker-desktop',
        title: '启动 Docker Desktop 后重试',
        recommended: remoteHosts.length === 0,
        summary: '本机当前选择的是容器执行方式，需确保 Docker Desktop 处于运行状态。',
        steps: [
          '打开 Docker Desktop 并等待状态变为 Running，然后重新提交。',
          '若不想安装 Docker，可在支持 conda 的流程中改用 `conda` profile。'
        ],
        settingsTarget: 'environment'
      },
      remoteServerOption(remoteHosts, '容器流程任务', remoteHosts.length > 0)
    ]
  }
}

function wslGuidance(input: ClassifyRuntimeFailureInput): EnvironmentIssueGuidance {
  const remoteHosts = input.remoteHosts ?? []
  return {
    code: 'wsl_runtime_failure',
    ...(input.ref ? { ref: input.ref } : {}),
    summary: 'Windows WSL2 子系统启动或运行异常。',
    detail: compactDetail(input.errorText),
    options: [
      {
        id: 'repair-wsl2',
        title: '使用 Phi 一键修复或检查 WSL2 状态',
        recommended: remoteHosts.length === 0,
        summary: '可通过 Phi 的环境诊断与修复工具自动检查并升级 WSL2。',
        steps: [
          '若报错含 `0x80370102`，请在电脑 BIOS/UEFI 中开启虚拟化（Intel VT-x / AMD-V）。',
          '若报错含 `0x800701bc`，请在管理员 PowerShell 运行 `wsl --update` 后回到 Phi 点击「重新检测」。'
        ],
        commands: ['wsl --update'],
        settingsTarget: 'environment'
      },
      remoteServerOption(remoteHosts, '依赖 Linux 的任务', remoteHosts.length > 0)
    ]
  }
}

function pathOrPermissionGuidance(input: ClassifyRuntimeFailureInput): EnvironmentIssueGuidance {
  const remoteHosts = input.remoteHosts ?? []
  return {
    code: 'windows_path_or_permission',
    ...(input.ref ? { ref: input.ref } : {}),
    summary: '文件路径过长、权限受限或文件被其他程序占用。',
    detail: compactDetail(input.errorText),
    options: [
      {
        id: 'close-locks-and-shorten-path',
        title: '关闭占用程序并改用纯英文短路径',
        recommended: true,
        summary: '常见原因是文件正被 Excel/杀毒软件占用，或 Windows 目录过深/含中文空格。',
        steps: [
          '关闭可能正在打开结果或输入文件的软件（如 Excel、Word），随后重试。',
          '若在 Windows 上构建环境失败，建议将运行时目录设置到纯英文短路径（例如 `C:\\Users\\Public\\PhiRuntime`）。'
        ],
        settingsTarget: 'environment'
      },
      remoteServerOption(remoteHosts, '计算任务', false)
    ]
  }
}

function networkGuidance(input: ClassifyRuntimeFailureInput): EnvironmentIssueGuidance {
  const remoteHosts = input.remoteHosts ?? []
  return {
    code: 'network_or_mirror_failure',
    ...(input.ref ? { ref: input.ref } : {}),
    summary: '网络下载超时或镜像源连接受阻。',
    detail: compactDetail(input.errorText),
    options: [
      {
        id: 'configure-mirror-or-retry',
        title: '检查网络/代理或切换国内镜像源后重试',
        recommended: true,
        summary: 'Phi 会复用已下载的软件包缓存，切换稳定网络或镜像后可直接续传完成。',
        steps: [
          '检查当前网络连接或系统代理设置，然后点击重试。',
          '如在国内网络环境，可在「设置 → 环境」中检查或调整镜像源与代理配置。'
        ],
        settingsTarget: 'environment'
      },
      remoteServerOption(remoteHosts, '分析任务', false)
    ]
  }
}

export function classifyRuntimeFailure(
  input: ClassifyRuntimeFailureInput
): EnvironmentIssueGuidance | undefined {
  const text = input.errorText
  if (input.exitCode === 137 || OOM_RE.test(text)) return oomGuidance(input)
  if (DISK_FULL_RE.test(text)) return diskFullGuidance(input)
  if (DOCKER_DAEMON_RE.test(text)) return dockerGuidance(input)
  if (WSL_RUNTIME_RE.test(text)) return wslGuidance(input)
  if (PATH_PERMISSION_RE.test(text)) return pathOrPermissionGuidance(input)
  if (NETWORK_MIRROR_RE.test(text)) return networkGuidance(input)
  return undefined
}
