import { getUiLocale } from '../../../lib/i18n'
import { jobsCopy } from './jobsCopy'
import { shellCommandSummary } from './shellCommandSummary'
import { resourceUi } from '../../../lib/resourceUi'
import { connectorJobCopy } from './connectorJobCopy'
import { sanitizeAgentTaskText } from '../../../../../shared/agentTaskText'
import type {
  BackgroundAgentJob,
  BackgroundShellJob
} from '../../../../../shared/backgroundJobTypes'
import type {
  RemoteJupyterStartJob,
  RemoteJupyterStartJobTextParams
} from '../../../../../shared/remoteJupyterJobTypes'
import type { NotebookAiGenerationJob } from '../../../../../shared/notebookAiJobTypes'
import type {
  PluginInstallProgress,
  PluginInstallStepCode
} from '../../../../../shared/pluginInstallJobTypes'
import type { RemoteProjectUploadJob } from '../../../../../shared/remoteProjectUploadTypes'
import { formatAgentDuration } from '../../../lib/agentRunsOverview'
import { runProgressLabel, runStateLabel } from '../../wrapper/lib/wrapperView'
import { phiPluginDisplayTitle } from '../../phi-plugin/lib/phiPlugins'
import {
  canStopUnifiedWrapperRun,
  connectorJobDetail,
  isCancelledConnectorJob,
  environmentBuildDetail,
  environmentBuildPercent,
  type LiveBackgroundJob,
  type UnifiedBackgroundJob
} from './backgroundJobs'
import type { JobHistorySnapshot } from './backgroundJobHistory'

export type JobTone = 'running' | 'success' | 'error' | 'neutral'

export const JOB_TONE_COLOR: Record<JobTone, string> = {
  running: 'info.main',
  success: 'success.main',
  error: 'error.main',
  neutral: 'text.disabled'
}

export type JobDetailField = {
  label: string
  value: string
  mono?: boolean
  scroll?: boolean
  scrollX?: boolean
}

export { sanitizeAgentTaskText }

type PluginInstall = Extract<UnifiedBackgroundJob, { kind: 'plugin' }>['install']

/** Name a plugin the same way the plugin list does, so 科研绘图 shows as Visualization. */
function pluginTitle(install: PluginInstall): string {
  return phiPluginDisplayTitle({ id: install.pluginId, title: install.title })
}

/** History saved before display names were applied still holds the raw registry title. */
function historyPluginTitle(key: string, title: string): string {
  return key.startsWith('plugin:')
    ? phiPluginDisplayTitle({ id: key.slice('plugin:'.length), title })
    : title
}

function pluginActionLabel(install: PluginInstall): string {
  if (install.action === 'uninstall') return jobsCopy.pluginUninstallAction
  return install.action === 'upgrade' ? jobsCopy.pluginUpgradeAction : jobsCopy.pluginInstallAction
}

/** A short, understandable sentence; raw failure detail stays in the main-process log. */
export function pluginInstallError(install: PluginInstall): string {
  if (install.action === 'uninstall') return jobsCopy.pluginUninstallFailed
  return install.action === 'upgrade' ? jobsCopy.pluginUpgradeFailed : jobsCopy.pluginInstallFailed
}

const PLUGIN_STEP_LABELS: Record<PluginInstallStepCode, () => string> = {
  preparing: () => jobsCopy.pluginStepPreparing,
  downloading: () => jobsCopy.pluginStepDownloading,
  cached_archive: () => jobsCopy.pluginStepCachedArchive,
  queued: () => jobsCopy.pluginStepQueued,
  unpacking: () => jobsCopy.pluginStepUnpacking,
  building_environment: () => jobsCopy.pluginStepBuildingEnv,
  installing: () => jobsCopy.pluginStepInstalling,
  uninstalling: () => jobsCopy.pluginStepUninstalling,
  cleaning_up: () => jobsCopy.pluginStepCleaningUp,
  activating: () => jobsCopy.pluginStepActivating
}

export function pluginInstallStepLabel(code: PluginInstallStepCode): string {
  return PLUGIN_STEP_LABELS[code]()
}

export function formatPluginInstallProgress(
  progress: PluginInstallProgress | undefined
): string | undefined {
  if (!progress || progress.bytesTotal <= 0) return undefined
  const mb = 1024 ** 2
  const doneMb = (progress.bytesDone / mb).toFixed(1)
  const totalMb = (progress.bytesTotal / mb).toFixed(1)
  const pct = Math.min(
    100,
    Math.max(0, Math.round((progress.bytesDone / progress.bytesTotal) * 100))
  )
  return `${doneMb} / ${totalMb} MB (${pct}%)`
}

export function pluginInstallPercent(
  progress: PluginInstallProgress | undefined
): number | undefined {
  if (!progress || progress.bytesTotal <= 0) return undefined
  return Math.min(100, Math.max(0, (progress.bytesDone / progress.bytesTotal) * 100))
}

type RemoteJupyterPhase = Pick<RemoteJupyterStartJob, 'phase'> & {
  phaseCode?: string
  phaseParams?: RemoteJupyterStartJobTextParams
}

type RemoteJupyterTextParams = RemoteJupyterStartJobTextParams | undefined

// Built at render time so a language switch relabels existing jobs.
const REMOTE_JUPYTER_TEXT: Record<string, (params: RemoteJupyterTextParams) => string> = {
  preparing: () => jobsCopy.remoteJupyterPreparing,
  connecting: (params) => jobsCopy.remoteJupyterConnecting(params?.serverLabel),
  checking_configured_jupyter: (params) =>
    jobsCopy.remoteJupyterCheckingConfiguredPath(params?.configuredPath),
  checking_server_path_jupyter: () => jobsCopy.remoteJupyterCheckingServerPath,
  missing_jupyter_using_managed: (params) =>
    jobsCopy.remoteJupyterMissingUsingManaged(params?.environmentRef),
  using_existing_jupyter: (params) =>
    jobsCopy.remoteJupyterUsingExisting(params?.jupyterPath, params?.version, params?.pythonPath),
  using_managed_jupyter: (params) => jobsCopy.remoteJupyterUsingManaged(params?.jupyterPath),
  allocating_ports: () => jobsCopy.remoteJupyterAllocatingPorts,
  starting_lease: () => jobsCopy.remoteJupyterStartingLease,
  probing_through_tunnel: () => jobsCopy.remoteJupyterProbingThroughTunnel,
  ready: () => jobsCopy.remoteJupyterReady,
  cleaning: () => jobsCopy.remoteJupyterCleaning,
  reconciling: () => jobsCopy.remoteJupyterReconciling,
  disconnected: () => jobsCopy.remoteJupyterDisconnected
}

const REMOTE_JUPYTER_PHASE_ONLY: Record<string, () => string> = {
  failed: () => jobsCopy.remoteJupyterFailed,
  cancelled: () => jobsCopy.remoteJupyterCancelled
}

const REMOTE_JUPYTER_ENTRY_ONLY: Record<string, () => string> = {
  startup_cancelled: () => jobsCopy.remoteJupyterStartupCancelled
}

export function remoteJupyterPhaseLabel(job: RemoteJupyterPhase): string {
  const code = job.phaseCode ?? ''
  if (Object.hasOwn(REMOTE_JUPYTER_PHASE_ONLY, code)) return REMOTE_JUPYTER_PHASE_ONLY[code]()
  if (Object.hasOwn(REMOTE_JUPYTER_TEXT, code)) return REMOTE_JUPYTER_TEXT[code](job.phaseParams)
  return job.phase
}

export function remoteJupyterEntryLabel(
  entry: Pick<RemoteJupyterStartJob['entries'][number], 'at' | 'kind' | 'text'> & {
    code?: string
    params?: RemoteJupyterStartJobTextParams
  }
): string {
  // Server stdout/stderr is user data, even if a future producer accidentally attaches a code.
  if (entry.kind === 'output') return entry.text
  const code = entry.code ?? ''
  const format = Object.hasOwn(REMOTE_JUPYTER_ENTRY_ONLY, code)
    ? REMOTE_JUPYTER_ENTRY_ONLY[code]
    : code !== 'preparing' && Object.hasOwn(REMOTE_JUPYTER_TEXT, code)
      ? REMOTE_JUPYTER_TEXT[code]
      : undefined
  if (!format) return entry.text
  const label = format(entry.params)
  return entry.params?.detail ? `${label}: ${entry.params.detail}` : label
}

const AGENT_STATE_LABELS = {
  get queued() {
    return jobsCopy.queued
  },
  get running() {
    return jobsCopy.running
  },
  get done() {
    return jobsCopy.completed
  },
  get error() {
    return jobsCopy.failed
  },
  get cancelled() {
    return jobsCopy.stopped
  },
  get interrupted() {
    return jobsCopy.interrupted
  }
} satisfies Record<BackgroundAgentJob['state'], string>

const SHELL_STATE_LABELS = {
  get queued() {
    return jobsCopy.queued
  },
  get running() {
    return jobsCopy.running
  },
  get completed() {
    return jobsCopy.completed
  },
  get failed() {
    return jobsCopy.failed
  },
  get cancelled() {
    return jobsCopy.stopped
  },
  get interrupted() {
    return jobsCopy.interrupted
  }
} satisfies Record<BackgroundShellJob['state'], string>

const UPLOAD_STATE_LABELS: Record<RemoteProjectUploadJob['status'], string> = {
  get queued() {
    return jobsCopy.queue
  },
  get uploading() {
    return jobsCopy.uploading
  },
  get verifying() {
    return jobsCopy.verifying
  },
  get completed() {
    return jobsCopy.done
  },
  get failed() {
    return jobsCopy.failed
  },
  get cancelled() {
    return jobsCopy.cancelled
  }
}

const JUPYTER_STATE_LABELS: Record<RemoteJupyterStartJob['state'], string> = {
  get running() {
    return jobsCopy.starting
  },
  get ready() {
    return jobsCopy.ready
  },
  get failed() {
    return jobsCopy.startupFailed
  },
  get cancelled() {
    return jobsCopy.stopped
  }
}

const NOTEBOOK_AI_PHASE_LABELS: Record<NotebookAiGenerationJob['phase'], string> = {
  get preparing() {
    return jobsCopy.preparingContext
  },
  get waiting() {
    return jobsCopy.awaitingModelResponse
  },
  get generating() {
    return jobsCopy.generatingCode
  },
  get repairing() {
    return jobsCopy.repairingGeneratedOutput
  },
  get completed() {
    return jobsCopy.completed
  },
  get failed() {
    return jobsCopy.generationFailed
  }
}

export function notebookAiPhaseLabel(phase: NotebookAiGenerationJob['phase']): string {
  return NOTEBOOK_AI_PHASE_LABELS[phase]
}

function uploadTitle(upload: RemoteProjectUploadJob): string {
  const first = upload.files[0]?.name ?? jobsCopy.localFile
  return upload.totalFiles > 1
    ? jobsCopy.valueAndValueFilesInTotal(first, upload.totalFiles)
    : first
}

function uploadDetail(upload: RemoteProjectUploadJob): string {
  const renamed = upload.files.find((file) => file.resolution === 'renamed')
  const totalMiB = upload.totalBytes / 1024 ** 2
  const transferredMiB = upload.bytesTransferred / 1024 ** 2
  return [
    UPLOAD_STATE_LABELS[upload.status],
    `${transferredMiB.toFixed(1)} / ${totalMiB.toFixed(1)} MiB`,
    upload.bytesPerSecond > 0
      ? `${(upload.bytesPerSecond / 1024 ** 2).toFixed(1)} MiB/s`
      : undefined,
    renamed?.destinationPath
      ? jobsCopy.duplicateFilenameRenamedToValue(
          renamed.destinationPath.split('/').pop() ?? renamed.destinationPath
        )
      : undefined,
    upload.error
  ]
    .filter(Boolean)
    .join(' · ')
}

export function uploadPercent(upload: RemoteProjectUploadJob): number | undefined {
  if (upload.totalBytes <= 0) return undefined
  return Math.min(100, Math.max(0, (upload.bytesTransferred / upload.totalBytes) * 100))
}

export function jobPercent(item: UnifiedBackgroundJob): number | undefined {
  if (item.kind === 'environment') return environmentBuildPercent(item.build)
  if (item.kind === 'upload') return uploadPercent(item.upload)
  if (item.kind === 'plugin') return pluginInstallPercent(item.install.progress)
  return undefined
}

/**
 * History saved before the card showed its operation on the second line kept
 * the operation in the title ("启动 Jupyter Server · demo"); drop it so the
 * card does not say it twice.
 */
const LEGACY_TITLE_PREFIXES: Partial<Record<LiveBackgroundJob['kind'], readonly string[]>> = {
  jupyter: ['Start Jupyter Server · ', '启动 Jupyter Server · '],
  'notebook-ai': ['AI generation · ', 'AI 生成 · '],
  environment: ['Build environment ', '构建环境 ']
}

function historyTitle(snapshot: JobHistorySnapshot): string {
  const prefix = LEGACY_TITLE_PREFIXES[snapshot.sourceKind]?.find(
    (candidate) => snapshot.title.startsWith(candidate) && snapshot.title.length > candidate.length
  )
  return prefix
    ? snapshot.title.slice(prefix.length)
    : historyPluginTitle(snapshot.key, snapshot.title)
}

const JOB_TITLE_BY_KIND: Record<
  UnifiedBackgroundJob['kind'],
  (item: UnifiedBackgroundJob) => string
> = {
  history: (item) =>
    historyTitle((item as Extract<UnifiedBackgroundJob, { kind: 'history' }>).snapshot),
  connector: (item) => {
    const { setup } = item as Extract<UnifiedBackgroundJob, { kind: 'connector' }>
    return setup.title ?? setup.id
  },
  environment: (item) => (item as Extract<UnifiedBackgroundJob, { kind: 'environment' }>).build.ref,
  upload: (item) => uploadTitle((item as Extract<UnifiedBackgroundJob, { kind: 'upload' }>).upload),
  jupyter: (item) => (item as Extract<UnifiedBackgroundJob, { kind: 'jupyter' }>).job.projectName,
  'notebook-ai': (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'notebook-ai' }>).job.notebookName,
  plugin: (item) =>
    pluginTitle((item as Extract<UnifiedBackgroundJob, { kind: 'plugin' }>).install),
  uninstall: (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'uninstall' }>).uninstall.title,
  'older-kernel-wait': (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'older-kernel-wait' }>).wait.sessionTitle ||
    '等待旧内核退出',
  agent: (item) => (item as Extract<UnifiedBackgroundJob, { kind: 'agent' }>).run.agentName,
  shell: (item) => {
    const { run } = item as Extract<UnifiedBackgroundJob, { kind: 'shell' }>
    return (
      run.description?.trim() || shellCommandSummary(run.command, run.jobId, jobsCopy.shellScript)
    )
  },
  wrapper: (item) => {
    const { run } = item as Extract<UnifiedBackgroundJob, { kind: 'wrapper' }>
    return run.workflow?.step || run.runName || run.wrapper.shortId || run.wrapper.canonicalId
  }
}

export function jobTitle(item: UnifiedBackgroundJob): string {
  return JOB_TITLE_BY_KIND[item.kind](item)
}

function pluginPackageSource(packageType: string | undefined): string {
  if (packageType === 'mcp') return 'MCP'
  if (packageType === 'wrapper') return 'Wrapper'
  if (packageType === 'skill') return jobsCopy.skill
  return jobsCopy.plugin
}

function uninstallTargetSource(targetKind: string | undefined): string {
  if (targetKind === 'skill') return jobsCopy.skill
  if (targetKind === 'connector') return resourceUi.connector
  return 'Wrapper'
}

const JOB_SOURCE_BY_KIND: Record<
  UnifiedBackgroundJob['kind'],
  (item: UnifiedBackgroundJob) => string
> = {
  history: (item) => (item as Extract<UnifiedBackgroundJob, { kind: 'history' }>).snapshot.source,
  connector: () => resourceUi.connector,
  environment: () => jobsCopy.environment,
  upload: () => jobsCopy.upload,
  wrapper: () => 'Wrapper',
  jupyter: () => jobsCopy.remoteJupyter,
  'notebook-ai': () => 'Notebook AI',
  plugin: (item) =>
    pluginPackageSource(
      (item as Extract<UnifiedBackgroundJob, { kind: 'plugin' }>).install.packageType
    ),
  uninstall: (item) =>
    uninstallTargetSource(
      (item as Extract<UnifiedBackgroundJob, { kind: 'uninstall' }>).uninstall.targetKind
    ),
  'older-kernel-wait': () => '内核接管',
  agent: (item) => (item as Extract<UnifiedBackgroundJob, { kind: 'agent' }>).run.sessionTitle,
  shell: (item) => (item as Extract<UnifiedBackgroundJob, { kind: 'shell' }>).run.sessionTitle
}

export function jobSource(item: UnifiedBackgroundJob): string {
  return JOB_SOURCE_BY_KIND[item.kind](item)
}

const OPERATION_LABELS: Record<
  Exclude<LiveBackgroundJob['kind'], 'plugin' | 'uninstall'>,
  () => string
> = {
  agent: () => jobsCopy.operationDispatchSubagent,
  shell: () => jobsCopy.operationRunCommand,
  wrapper: () => jobsCopy.operationRunWrapper,
  environment: () => jobsCopy.operationBuildEnvironment,
  connector: () => jobsCopy.operationSetUpConnector,
  upload: () => jobsCopy.operationUploadFiles,
  jupyter: () => jobsCopy.operationStartJupyter,
  'notebook-ai': () => jobsCopy.operationGenerateNotebookCode,
  'older-kernel-wait': () => '等待旧内核释放会话锁'
}

/** Saved plugin jobs keep the action as a detail field ("操作: 升级"), in either UI language. */
const UPGRADE_ACTION_VALUES = new Set(['Upgrade', '升级'])
const UNINSTALL_ACTION_VALUES = new Set(['Uninstall', '卸载'])
const VERSION_FIELD_LABELS = new Set(['Version', '版本'])
const TASK_FIELD_LABELS = new Set(['Task', '任务'])

function historyField(snapshot: JobHistorySnapshot, labels: Set<string>): string | undefined {
  return snapshot.fields.find((field) => labels.has(field.label))?.value || undefined
}

function pluginOperation(
  action: PluginInstall['action'],
  packageType?: PluginInstall['packageType']
): string {
  if (packageType === 'mcp') {
    return action === 'upgrade' ? jobsCopy.operationUpgradeMcp : jobsCopy.operationInstallMcp
  }
  if (packageType === 'wrapper') {
    return action === 'upgrade'
      ? jobsCopy.operationUpgradeWrapper
      : jobsCopy.operationInstallWrapper
  }
  if (packageType === 'skill') {
    return action === 'upgrade' ? jobsCopy.operationUpgradeSkill : jobsCopy.operationInstallSkill
  }
  if (action === 'uninstall') return jobsCopy.operationUninstallPlugin
  return action === 'upgrade' ? jobsCopy.operationUpgradePlugin : jobsCopy.operationInstallPlugin
}

function uninstallOperation(targetKind: 'skill' | 'wrapper' | 'connector'): string {
  if (targetKind === 'skill') return jobsCopy.operationUninstallSkill
  if (targetKind === 'connector') return jobsCopy.operationRemoveConnector
  return jobsCopy.operationUninstallWrapper
}

function historyUninstallTargetKind(key: string): 'skill' | 'wrapper' | 'connector' {
  if (key.startsWith('uninstall:skill:')) return 'skill'
  if (key.startsWith('uninstall:connector:')) return 'connector'
  return 'wrapper'
}

function historyPluginPackageType(key: string): PluginInstall['packageType'] {
  if (key.startsWith('plugin:mcp:')) return 'mcp'
  if (key.startsWith('plugin:wrapper:')) return 'wrapper'
  if (key.startsWith('plugin:skill:')) return 'skill'
  return 'plugin'
}

/** What the job does, such as 安装插件 or 派发子智能体. */
export function jobOperation(item: UnifiedBackgroundJob): string {
  if (item.kind === 'plugin') return pluginOperation(item.install.action, item.install.packageType)
  if (item.kind === 'uninstall') return uninstallOperation(item.uninstall.targetKind)
  if (item.kind !== 'history') return OPERATION_LABELS[item.kind]()
  const { snapshot } = item
  if (snapshot.sourceKind === 'uninstall') {
    return uninstallOperation(historyUninstallTargetKind(snapshot.key))
  }
  if (snapshot.sourceKind !== 'plugin') return OPERATION_LABELS[snapshot.sourceKind]()
  const packageType = historyPluginPackageType(snapshot.key)
  if (snapshot.fields.some((field) => UNINSTALL_ACTION_VALUES.has(field.value))) {
    return pluginOperation('uninstall', packageType)
  }
  const upgraded = snapshot.fields.some((field) => UPGRADE_ACTION_VALUES.has(field.value))
  return pluginOperation(upgraded ? 'upgrade' : 'install', packageType)
}

function historyOperationTarget(
  snapshot: Extract<UnifiedBackgroundJob, { kind: 'history' }>['snapshot']
): string | undefined {
  if (snapshot.sourceKind === 'plugin' || snapshot.sourceKind === 'uninstall') {
    return historyField(snapshot, VERSION_FIELD_LABELS)
  }
  if (snapshot.sourceKind === 'agent') {
    return sanitizeAgentTaskText(historyField(snapshot, TASK_FIELD_LABELS) ?? '') || undefined
  }
  return undefined
}

const OPERATION_TARGET_BY_KIND: Partial<
  Record<UnifiedBackgroundJob['kind'], (item: UnifiedBackgroundJob) => string | undefined>
> = {
  history: (item) =>
    historyOperationTarget((item as Extract<UnifiedBackgroundJob, { kind: 'history' }>).snapshot),
  plugin: (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'plugin' }>).install.version || undefined,
  uninstall: (item) => {
    const { uninstall } = item as Extract<UnifiedBackgroundJob, { kind: 'uninstall' }>
    return uninstall.version || uninstall.detail || undefined
  },
  agent: (item) =>
    sanitizeAgentTaskText((item as Extract<UnifiedBackgroundJob, { kind: 'agent' }>).run.task) ||
    undefined,
  wrapper: (item) => {
    const wfName = (item as Extract<UnifiedBackgroundJob, { kind: 'wrapper' }>).run.workflow?.name
    return wfName && wfName !== jobTitle(item) ? wfName : undefined
  },
  upload: (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'upload' }>).upload.destinationDirectory ||
    jobsCopy.projectRoot,
  jupyter: (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'jupyter' }>).job.serverLabel || undefined
}

/** The object the operation acted on, when the title does not already name it. */
function operationTarget(item: UnifiedBackgroundJob): string | undefined {
  return OPERATION_TARGET_BY_KIND[item.kind]?.(item)
}

/** Kinds whose category or title already names the action, so a fixed verb prefix is redundant. */
const OMIT_OPERATION_PREFIX_KINDS = new Set<LiveBackgroundJob['kind']>([
  'agent',
  'wrapper',
  'shell'
])

/** Second line of a job card: the operation, then its target, e.g. "安装插件 · 0.7.0". */
export function jobSubtitle(item: UnifiedBackgroundJob): string {
  const sourceKind = item.kind === 'history' ? item.snapshot.sourceKind : item.kind
  if (OMIT_OPERATION_PREFIX_KINDS.has(sourceKind)) {
    return operationTarget(item) ?? ''
  }
  return [jobOperation(item), operationTarget(item)].filter(Boolean).join(' · ')
}

function elapsed(
  startedAt: string | undefined,
  endedAt: string | undefined,
  nowMs: number
): string {
  const startedMs = startedAt ? Date.parse(startedAt) : Number.NaN
  if (!Number.isFinite(startedMs)) return ''
  const endedMs = endedAt ? Date.parse(endedAt) : nowMs
  return formatAgentDuration(Math.max(0, (Number.isFinite(endedMs) ? endedMs : nowMs) - startedMs))
}

function stateText(state: string): string {
  if (state === 'running') return jobsCopy.inProgress
  return state === 'succeeded' ? jobsCopy.completed : jobsCopy.failed
}

function olderKernelWaitDetail(
  wait: Extract<UnifiedBackgroundJob, { kind: 'older-kernel-wait' }>['wait']
): string {
  const statusMap: Record<string, string> = {
    waiting: '后台轮询中',
    resuming: '正在恢复任务',
    succeeded: '已自动恢复',
    cancelled: jobsCopy.cancelled,
    failed: jobsCopy.failed
  }
  return [
    `PID ${wait.holderPid}`,
    wait.pollCount > 0 ? `已轮询 ${wait.pollCount} 次` : undefined,
    statusMap[wait.state] ?? jobsCopy.failed,
    wait.state === 'failed' ? wait.error : undefined
  ]
    .filter(Boolean)
    .join(' · ')
}

const JOB_DETAIL_BY_KIND: Record<
  UnifiedBackgroundJob['kind'],
  (item: UnifiedBackgroundJob, nowMs: number) => string
> = {
  history: (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'history' }>).snapshot.status.label,
  connector: (item, nowMs) =>
    connectorJobDetail((item as Extract<UnifiedBackgroundJob, { kind: 'connector' }>).setup, nowMs),
  environment: (item) =>
    environmentBuildDetail((item as Extract<UnifiedBackgroundJob, { kind: 'environment' }>).build),
  upload: (item) =>
    uploadDetail((item as Extract<UnifiedBackgroundJob, { kind: 'upload' }>).upload),
  plugin: (item) => {
    const { install } = item as Extract<UnifiedBackgroundJob, { kind: 'plugin' }>
    const latestStep =
      install.state === 'running' && install.entries?.length
        ? pluginInstallStepLabel(install.entries[install.entries.length - 1]!.code)
        : undefined
    const progressText =
      install.state === 'running' ? formatPluginInstallProgress(install.progress) : undefined
    return [
      pluginActionLabel(install),
      install.version ? `v${install.version}` : undefined,
      latestStep ?? stateText(install.state),
      progressText,
      install.state === 'failed' ? pluginInstallError(install) : undefined
    ]
      .filter(Boolean)
      .join(' · ')
  },
  uninstall: (item) => {
    const { uninstall } = item as Extract<UnifiedBackgroundJob, { kind: 'uninstall' }>
    return [
      uninstallOperation(uninstall.targetKind),
      uninstall.version ? `v${uninstall.version}` : uninstall.detail,
      stateText(uninstall.state),
      uninstall.state === 'failed' ? uninstall.error : undefined
    ]
      .filter(Boolean)
      .join(' · ')
  },
  'older-kernel-wait': (item) =>
    olderKernelWaitDetail(
      (item as Extract<UnifiedBackgroundJob, { kind: 'older-kernel-wait' }>).wait
    ),
  'notebook-ai': (item, nowMs) => {
    const { job } = item as Extract<UnifiedBackgroundJob, { kind: 'notebook-ai' }>
    return [
      NOTEBOOK_AI_PHASE_LABELS[job.phase],
      elapsed(job.startedAt, job.completedAt, nowMs),
      job.cellCount === undefined ? undefined : jobsCopy.valueCells(job.cellCount),
      job.state === 'failed' ? job.error : undefined
    ]
      .filter(Boolean)
      .join(' · ')
  },
  jupyter: (item) => {
    const { job } = item as Extract<UnifiedBackgroundJob, { kind: 'jupyter' }>
    return [
      JUPYTER_STATE_LABELS[job.state],
      job.state === 'failed' ? job.error : remoteJupyterPhaseLabel(job)
    ]
      .filter(Boolean)
      .join(' · ')
  },
  wrapper: (item) => {
    const { run } = item as Extract<UnifiedBackgroundJob, { kind: 'wrapper' }>
    return [runStateLabel(run.state), runProgressLabel(run)].filter(Boolean).join(' · ')
  },
  shell: (item, nowMs) => {
    const s = item as Extract<UnifiedBackgroundJob, { kind: 'shell' }>
    const duration = s.active ? elapsed(s.run.startedAt, undefined, nowMs) : undefined
    return [SHELL_STATE_LABELS[s.run.state], duration, s.run.output].filter(Boolean).join(' · ')
  },
  agent: (item, nowMs) => {
    const a = item as Extract<UnifiedBackgroundJob, { kind: 'agent' }>
    const duration = a.active ? elapsed(a.run.startedAt, undefined, nowMs) : undefined
    return [
      AGENT_STATE_LABELS[a.run.state],
      a.run.historyAvailable === false
        ? jobsCopy.recordFromAnOldConnectionNotRestartedAutomatically
        : undefined,
      duration,
      a.run.lastStep,
      a.run.toolCalls ? jobsCopy.valueSteps(a.run.toolCalls) : undefined
    ]
      .filter(Boolean)
      .join(' · ')
  }
}

/** One line for the list row. */
export function jobDetail(item: UnifiedBackgroundJob, nowMs: number): string {
  return JOB_DETAIL_BY_KIND[item.kind](item, nowMs)
}

const statusDone = (label: string): { label: string; tone: JobTone } => ({ label, tone: 'success' })
const statusFailed = (label: string): { label: string; tone: JobTone } => ({ label, tone: 'error' })
const statusStopped = (label: string): { label: string; tone: JobTone } => ({
  label,
  tone: 'neutral'
})

const FINISHED_STATUS_BY_KIND: Record<
  Exclude<UnifiedBackgroundJob['kind'], 'history'>,
  (item: UnifiedBackgroundJob) => { label: string; tone: JobTone }
> = {
  'notebook-ai': (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'notebook-ai' }>).job.state === 'completed'
      ? statusDone(jobsCopy.completed)
      : statusFailed(jobsCopy.generationFailed),
  jupyter: (item) => {
    const { state } = (item as Extract<UnifiedBackgroundJob, { kind: 'jupyter' }>).job
    if (state === 'ready') return statusDone(JUPYTER_STATE_LABELS.ready)
    return state === 'failed'
      ? statusFailed(JUPYTER_STATE_LABELS.failed)
      : statusStopped(JUPYTER_STATE_LABELS.cancelled)
  },
  agent: (item) => {
    const { state } = (item as Extract<UnifiedBackgroundJob, { kind: 'agent' }>).run
    if (state === 'done') return statusDone(AGENT_STATE_LABELS.done)
    return state === 'error'
      ? statusFailed(AGENT_STATE_LABELS.error)
      : statusStopped(AGENT_STATE_LABELS[state])
  },
  shell: (item) => {
    const { state } = (item as Extract<UnifiedBackgroundJob, { kind: 'shell' }>).run
    if (state === 'completed') return statusDone(SHELL_STATE_LABELS.completed)
    return state === 'failed'
      ? statusFailed(SHELL_STATE_LABELS.failed)
      : statusStopped(SHELL_STATE_LABELS[state])
  },
  wrapper: (item) => {
    const { state } = (item as Extract<UnifiedBackgroundJob, { kind: 'wrapper' }>).run
    if (state === 'completed') return statusDone(runStateLabel(state))
    return state === 'failed' || state === 'lost'
      ? statusFailed(runStateLabel(state))
      : statusStopped(runStateLabel(state))
  },
  environment: (item) => {
    const { state } = (item as Extract<UnifiedBackgroundJob, { kind: 'environment' }>).build
    if (state === 'ready') return statusDone(jobsCopy.ready)
    return state === 'failed' ? statusFailed(jobsCopy.failed) : statusStopped(jobsCopy.cancelled)
  },
  upload: (item) => {
    const { status } = (item as Extract<UnifiedBackgroundJob, { kind: 'upload' }>).upload
    if (status === 'completed') return statusDone(UPLOAD_STATE_LABELS.completed)
    return status === 'failed'
      ? statusFailed(UPLOAD_STATE_LABELS.failed)
      : statusStopped(UPLOAD_STATE_LABELS[status])
  },
  connector: (item) => {
    const { setup } = item as Extract<UnifiedBackgroundJob, { kind: 'connector' }>
    if (setup.phase === 'ready') return statusDone(connectorJobCopy.completed)
    if (isCancelledConnectorJob(setup)) return statusStopped(connectorJobCopy.cancelled)
    return statusFailed(
      setup.failureKind === 'needs-setup' ? connectorJobCopy.needsSetup : connectorJobCopy.failed
    )
  },
  plugin: (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'plugin' }>).install.state === 'succeeded'
      ? statusDone(jobsCopy.completed)
      : statusFailed(jobsCopy.failed),
  uninstall: (item) =>
    (item as Extract<UnifiedBackgroundJob, { kind: 'uninstall' }>).uninstall.state === 'succeeded'
      ? statusDone(jobsCopy.completed)
      : statusFailed(jobsCopy.failed),
  'older-kernel-wait': (item) => {
    const { state } = (item as Extract<UnifiedBackgroundJob, { kind: 'older-kernel-wait' }>).wait
    if (state === 'succeeded') return statusDone(jobsCopy.completed)
    if (state === 'cancelled') return statusStopped(jobsCopy.cancelled)
    return statusFailed(jobsCopy.failed)
  }
}

export function jobStatus(item: UnifiedBackgroundJob): { label: string; tone: JobTone } {
  if (item.kind === 'history') return item.snapshot.status
  if (item.active) {
    if (item.kind === 'jupyter') return { label: JUPYTER_STATE_LABELS.running, tone: 'running' }
    if (item.kind === 'connector') return { label: connectorJobCopy.inProgress, tone: 'running' }
    return { label: jobsCopy.inProgress, tone: 'running' }
  }
  return FINISHED_STATUS_BY_KIND[item.kind](item)
}

export function canStopJob(item: UnifiedBackgroundJob): boolean {
  if (item.kind === 'history') return false
  if (item.kind === 'agent' && item.run.canControl === false) return false
  if (item.kind === 'wrapper') return canStopUnifiedWrapperRun(item.run)
  // A Jupyter start is stopped from the runtime card, which owns the project binding.
  if (item.kind === 'jupyter') return false
  if (item.kind === 'notebook-ai') return false
  // Plugin and resource lifecycle operations cannot be cancelled once started.
  if (item.kind === 'plugin' || item.kind === 'uninstall') return false
  return item.active
}

export function stopTooltip(item: UnifiedBackgroundJob): string {
  if (item.kind === 'connector') return connectorJobCopy.cancelAdd
  if (item.kind === 'environment') return jobsCopy.cancelBuild
  if (item.kind === 'upload') return jobsCopy.cancelUpload
  if (item.kind === 'agent') return jobsCopy.stopThisAgent
  if (item.kind === 'shell') return jobsCopy.stopThisBackgroundCommand
  if (item.kind === 'older-kernel-wait') return '取消后台等待'
  return jobsCopy.cancelThisWrapperRun
}

export function stopAriaLabel(item: UnifiedBackgroundJob): string {
  const title = jobTitle(item)
  if (item.kind === 'environment') return jobsCopy.cancelBuild
  if (item.kind === 'upload') return jobsCopy.cancelUploadValue(title)
  if (item.kind === 'connector') return connectorJobCopy.cancelNamed(title)
  return jobsCopy.stopValue(title)
}

function timeLabel(value: string | number | undefined): string {
  if (value === undefined) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(getUiLocale())
}

type MaybeField = JobDetailField | undefined

const DETAIL_FIELDS_BY_KIND: Record<
  Exclude<UnifiedBackgroundJob['kind'], 'history'>,
  (item: UnifiedBackgroundJob, nowMs: number) => MaybeField[]
> = {
  'notebook-ai': (item, nowMs) => {
    const { job } = item as Extract<UnifiedBackgroundJob, { kind: 'notebook-ai' }>
    return [
      { label: 'Notebook', value: job.notebookPath || job.notebookName },
      { label: jobsCopy.project, value: job.projectCwd },
      { label: jobsCopy.model, value: job.model },
      job.cellCount === undefined
        ? undefined
        : { label: jobsCopy.generatedCells, value: jobsCopy.valueCells(job.cellCount) },
      { label: jobsCopy.started, value: timeLabel(job.startedAt) },
      { label: jobsCopy.duration, value: elapsed(job.startedAt, job.completedAt, nowMs) },
      job.completedAt ? { label: jobsCopy.finished, value: timeLabel(job.completedAt) } : undefined,
      { label: jobsCopy.request, value: job.prompt },
      job.sourcePreview
        ? {
            label: jobsCopy.generatedContentPreview,
            value: job.sourcePreview,
            mono: true,
            scroll: true
          }
        : undefined,
      job.error ? { label: jobsCopy.error, value: job.error, mono: true } : undefined
    ]
  },
  agent: (item, nowMs) => {
    const { run } = item as Extract<UnifiedBackgroundJob, { kind: 'agent' }>
    const cleanTask = sanitizeAgentTaskText(run.task)
    return [
      { label: jobsCopy.conversation, value: run.sessionTitle },
      cleanTask ? { label: jobsCopy.task, value: cleanTask } : undefined,
      run.historyAvailable === false
        ? {
            label: jobsCopy.description,
            value: jobsCopy.taskRecordFromAnOldConnectionExecutionHistoryIsUnavailable
          }
        : undefined,
      { label: jobsCopy.started, value: timeLabel(run.startedAt) },
      { label: jobsCopy.duration, value: elapsed(run.startedAt, run.completedAt, nowMs) },
      run.toolCalls
        ? { label: jobsCopy.toolCall, value: jobsCopy.valueSteps(run.toolCalls) }
        : undefined
    ]
  },
  shell: (item, nowMs) => {
    const { run } = item as Extract<UnifiedBackgroundJob, { kind: 'shell' }>
    return [
      { label: jobsCopy.conversation, value: run.sessionTitle },
      { label: jobsCopy.command, value: run.command, mono: true, scrollX: true },
      { label: jobsCopy.started, value: timeLabel(run.startedAt) },
      { label: jobsCopy.duration, value: elapsed(run.startedAt, run.completedAt, nowMs) }
    ]
  },
  wrapper: (item, nowMs) => {
    const { run } = item as Extract<UnifiedBackgroundJob, { kind: 'wrapper' }>
    return [
      { label: 'Wrapper', value: run.wrapper.canonicalId },
      { label: jobsCopy.runID, value: run.runId, mono: true },
      run.remote ? { label: jobsCopy.server, value: run.remote.host } : undefined,
      ['slurm', 'slurm-controller'].includes(run.executor)
        ? { label: jobsCopy.scheduler, value: 'Slurm' }
        : undefined,
      { label: jobsCopy.started, value: timeLabel(run.startedAt ?? run.createdAt) },
      {
        label: jobsCopy.duration,
        value: elapsed(run.startedAt ?? run.createdAt, run.completedAt, nowMs)
      },
      { label: jobsCopy.outputDirectory, value: run.outDir }
    ]
  },
  environment: (item, nowMs) => {
    const { build } = item as Extract<UnifiedBackgroundJob, { kind: 'environment' }>
    return [
      { label: jobsCopy.environment, value: build.ref },
      { label: jobsCopy.environmentID, value: build.envId, mono: true },
      { label: jobsCopy.started, value: timeLabel(build.startedAt) },
      { label: jobsCopy.duration, value: elapsed(build.startedAt, build.finishedAt, nowMs) }
    ]
  },
  upload: (item) => {
    const { upload } = item as Extract<UnifiedBackgroundJob, { kind: 'upload' }>
    return [
      { label: jobsCopy.file, value: upload.files.map((file) => file.name).join('\n') },
      {
        label: jobsCopy.destinationDirectory,
        value: upload.destinationDirectory || jobsCopy.projectRoot
      },
      { label: jobsCopy.started, value: timeLabel(upload.createdAt) }
    ]
  },
  plugin: (item, nowMs) => {
    const { install } = item as Extract<UnifiedBackgroundJob, { kind: 'plugin' }>
    return [
      { label: pluginPackageSource(install.packageType), value: pluginTitle(install) },
      { label: jobsCopy.pluginVersion, value: install.version },
      { label: jobsCopy.pluginJobAction, value: pluginActionLabel(install) },
      { label: jobsCopy.started, value: timeLabel(install.startedAt) },
      { label: jobsCopy.duration, value: elapsed(install.startedAt, install.finishedAt, nowMs) },
      install.finishedAt
        ? { label: jobsCopy.finished, value: timeLabel(install.finishedAt) }
        : undefined,
      install.state === 'failed'
        ? { label: jobsCopy.pluginFailureLabel, value: pluginInstallError(install) }
        : undefined
    ]
  },
  uninstall: (item, nowMs) => {
    const { uninstall } = item as Extract<UnifiedBackgroundJob, { kind: 'uninstall' }>
    return [
      { label: uninstallTargetSource(uninstall.targetKind), value: uninstall.title },
      uninstall.version ? { label: jobsCopy.pluginVersion, value: uninstall.version } : undefined,
      uninstall.detail ? { label: jobsCopy.description, value: uninstall.detail } : undefined,
      { label: jobsCopy.pluginJobAction, value: jobsCopy.pluginUninstallAction },
      { label: jobsCopy.started, value: timeLabel(uninstall.startedAt) },
      {
        label: jobsCopy.duration,
        value: elapsed(uninstall.startedAt, uninstall.finishedAt, nowMs)
      },
      uninstall.finishedAt
        ? { label: jobsCopy.finished, value: timeLabel(uninstall.finishedAt) }
        : undefined
    ]
  },
  jupyter: (item, nowMs) => {
    const { job } = item as Extract<UnifiedBackgroundJob, { kind: 'jupyter' }>
    return [
      { label: jobsCopy.project, value: job.projectName },
      { label: jobsCopy.server, value: job.serverLabel },
      { label: jobsCopy.started, value: timeLabel(job.startedAt) },
      { label: jobsCopy.duration, value: elapsed(job.startedAt, job.finishedAt, nowMs) }
    ]
  },
  'older-kernel-wait': (item, nowMs) => {
    const { wait } = item as Extract<UnifiedBackgroundJob, { kind: 'older-kernel-wait' }>
    return [
      { label: jobsCopy.conversation, value: wait.sessionTitle || wait.sessionId },
      { label: '旧内核 PID', value: String(wait.holderPid) },
      { label: '轮询次数', value: String(wait.pollCount) },
      { label: jobsCopy.started, value: timeLabel(wait.startedAt) },
      { label: jobsCopy.duration, value: elapsed(wait.startedAt, wait.finishedAt, nowMs) },
      wait.finishedAt ? { label: jobsCopy.finished, value: timeLabel(wait.finishedAt) } : undefined,
      wait.error ? { label: jobsCopy.pluginFailureLabel, value: wait.error } : undefined
    ]
  },
  connector: () => []
}

/** Fields of the in-panel detail view. Status lives in the header icon; live steps live in JobActivityStream. */
export function jobDetailFields(item: UnifiedBackgroundJob, nowMs: number): JobDetailField[] {
  if (item.kind === 'history') {
    return item.snapshot.fields
      .filter(
        (field) =>
          field.label !== jobsCopy.status && field.label !== 'Status' && field.label !== '状态'
      )
      .flatMap((field) => {
        if (item.snapshot.sourceKind === 'agent' && TASK_FIELD_LABELS.has(field.label)) {
          const cleanTask = sanitizeAgentTaskText(field.value)
          return cleanTask ? [{ ...field, value: cleanTask }] : []
        }
        return [{ ...field, value: historyPluginTitle(item.snapshot.key, field.value) }]
      })
  }
  return DETAIL_FIELDS_BY_KIND[item.kind](item, nowMs).filter(
    (field): field is JobDetailField => field !== undefined && field.value !== ''
  )
}
