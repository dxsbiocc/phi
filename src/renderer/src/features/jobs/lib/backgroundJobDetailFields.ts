import { sanitizeAgentTaskText } from '../../../../../shared/agentTaskText'
import { formatAgentDuration } from '../../../lib/agentRunsOverview'
import { getUiLocale } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import { phiPluginDisplayTitle } from '../../phi-plugin/lib/phiPlugins'
import type { UnifiedBackgroundJob } from './backgroundJobs'
import { jobsCopy } from './jobsCopy'

export type JobDetailField = {
  label: string
  value: string
  mono?: boolean
  scroll?: boolean
  scrollX?: boolean
}

type PluginInstall = Extract<UnifiedBackgroundJob, { kind: 'plugin' }>['install']
type MaybeField = JobDetailField | undefined

const TASK_FIELD_LABELS = new Set(['Task', '任务'])

function pluginTitle(install: PluginInstall): string {
  return phiPluginDisplayTitle({ id: install.pluginId, title: install.title })
}

function historyPluginTitle(key: string, title: string): string {
  return key.startsWith('plugin:')
    ? phiPluginDisplayTitle({ id: key.slice('plugin:'.length), title })
    : title
}

function pluginActionLabel(install: PluginInstall): string {
  if (install.action === 'uninstall') return jobsCopy.pluginUninstallAction
  return install.action === 'upgrade' ? jobsCopy.pluginUpgradeAction : jobsCopy.pluginInstallAction
}

function pluginInstallError(install: PluginInstall): string {
  if (install.action === 'uninstall') return jobsCopy.pluginUninstallFailed
  return install.action === 'upgrade' ? jobsCopy.pluginUpgradeFailed : jobsCopy.pluginInstallFailed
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

function timeLabel(value: string | number | undefined): string {
  if (value === undefined) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(getUiLocale())
}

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
      { label: jobsCopy.olderKernelPid, value: String(wait.holderPid) },
      { label: jobsCopy.pollAttempts, value: String(wait.pollCount) },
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
