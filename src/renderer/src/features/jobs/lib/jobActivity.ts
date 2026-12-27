import { jobsCopy } from './jobsCopy'
import {
  environmentBuildDetail,
  environmentPhaseLabel,
  type UnifiedBackgroundJob
} from './backgroundJobs'
import {
  formatPluginInstallProgress,
  jobStatus,
  notebookAiPhaseLabel,
  pluginInstallError,
  pluginInstallStepLabel,
  remoteJupyterEntryLabel,
  remoteJupyterPhaseLabel,
  type JobTone
} from './backgroundJobLabels'
import { runProgressLabel, runStateLabel } from '../../wrapper/lib/wrapperView'
import type { NotebookAiGenerationActivity } from '../../../../../shared/notebookAiJobTypes'

export type JobActivityEntryKind = 'step' | 'output' | 'error' | 'thinking' | 'text' | 'action'
export type JobActivityEntryStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface JobActivityEntry {
  id: string
  at?: string
  kind: JobActivityEntryKind
  label?: string
  text?: string
  status?: JobActivityEntryStatus
  mono?: boolean
}

const NOTEBOOK_AI_KIND_LABEL: Record<NotebookAiGenerationActivity['kind'], () => string> = {
  phase: () => jobsCopy.progress,
  thinking: () => jobsCopy.thinking,
  text: () => jobsCopy.response,
  action: () => jobsCopy.action
}

function terminalStatusFromTone(tone: JobTone): JobActivityEntryStatus {
  if (tone === 'error') return 'failed'
  if (tone === 'neutral') return 'cancelled'
  return 'completed'
}

export const COMPACT_OUTPUT_MAX_LINES = 14

function splitOutputLines(
  output: string | undefined,
  maxLines = COMPACT_OUTPUT_MAX_LINES
): string[] {
  if (!output) return []
  const lines = output.replace(/\r\n/g, '\n').split('\n')
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift()
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  return lines.length > maxLines ? lines.slice(-maxLines) : lines
}

function notebookAiActivity(
  item: Extract<UnifiedBackgroundJob, { kind: 'notebook-ai' }>
): JobActivityEntry[] {
  const entries: JobActivityEntry[] = (item.job.entries ?? []).map((entry) => {
    const prefix = NOTEBOOK_AI_KIND_LABEL[entry.kind]()
    const kind: JobActivityEntryKind =
      entry.kind === 'phase' ? 'step' : (entry.kind as JobActivityEntryKind)
    const status: JobActivityEntryStatus =
      entry.status === 'failed' ? 'failed' : entry.status === 'running' ? 'running' : 'completed'
    return {
      id: entry.id,
      at: entry.at,
      kind,
      label: entry.label ? `${prefix} · ${entry.label}` : prefix,
      text: entry.text,
      status
    }
  })
  if (entries.length === 0) {
    const status: JobActivityEntryStatus = item.active
      ? 'running'
      : item.job.state === 'failed'
        ? 'failed'
        : 'completed'
    entries.push({
      id: 'notebook-ai:phase',
      at: item.job.updatedAt ?? item.job.startedAt,
      kind: item.job.state === 'failed' ? 'error' : 'step',
      text: notebookAiPhaseLabel(item.job.phase),
      status
    })
  }
  if (item.job.error && !entries.some((entry) => entry.text?.includes(item.job.error!))) {
    entries.push({
      id: 'notebook-ai:error',
      at: item.job.completedAt ?? item.job.updatedAt,
      kind: 'error',
      label: jobsCopy.error,
      text: item.job.error,
      status: 'failed',
      mono: true
    })
  }
  return entries
}

function jupyterActivity(
  item: Extract<UnifiedBackgroundJob, { kind: 'jupyter' }>
): JobActivityEntry[] {
  const entries: JobActivityEntry[] = item.job.entries.map((entry, index) => {
    const isLastActiveStep =
      entry.kind === 'step' && item.active && index === item.job.entries.length - 1
    const status: JobActivityEntryStatus =
      entry.kind === 'error' ? 'failed' : isLastActiveStep ? 'running' : 'completed'
    return {
      id: `jup:${index}:${entry.at}`,
      at: entry.at,
      kind: entry.kind === 'error' ? 'error' : entry.kind === 'output' ? 'output' : 'step',
      text: remoteJupyterEntryLabel(entry),
      status,
      mono: true
    }
  })
  if (entries.length === 0) {
    const phaseText = remoteJupyterPhaseLabel(item.job)
    if (phaseText) {
      const status: JobActivityEntryStatus = item.active
        ? 'running'
        : item.job.state === 'ready'
          ? 'completed'
          : item.job.state === 'cancelled'
            ? 'cancelled'
            : 'failed'
      entries.push({
        id: 'jup:phase',
        at: item.job.finishedAt ?? item.job.startedAt,
        kind: item.job.state === 'failed' ? 'error' : 'step',
        text: phaseText,
        status,
        mono: true
      })
    }
  }
  if (item.job.error && !entries.some((entry) => entry.text?.includes(item.job.error!))) {
    entries.push({
      id: 'jup:error',
      at: item.job.finishedAt,
      kind: 'error',
      label: jobsCopy.error,
      text: item.job.error,
      status: 'failed',
      mono: true
    })
  }
  return entries
}

function agentActivity(item: Extract<UnifiedBackgroundJob, { kind: 'agent' }>): JobActivityEntry[] {
  const entries: JobActivityEntry[] = []
  if (item.run.recentSteps?.length) {
    for (const [index, step] of item.run.recentSteps.entries()) {
      const fallbackStatus: JobActivityEntryStatus =
        item.active && index === item.run.recentSteps.length - 1 ? 'running' : 'completed'
      entries.push({
        id: `agent-step:${index}:${step.at}`,
        at: step.at,
        kind: step.status === 'failed' ? 'error' : 'step',
        text: step.label,
        status: step.status ?? fallbackStatus
      })
    }
  } else {
    entries.push({
      id: 'agent:started',
      at: item.run.startedAt,
      kind: 'step',
      text: jobsCopy.startedRunning,
      status: item.active && !item.run.lastStep ? 'running' : 'completed'
    })
    if (item.run.lastStep) {
      const stepStatus: JobActivityEntryStatus = item.active
        ? 'running'
        : item.run.state === 'error'
          ? 'failed'
          : item.run.state === 'cancelled' || item.run.state === 'interrupted'
            ? 'cancelled'
            : 'completed'
      entries.push({
        id: 'agent:last-step',
        at: item.run.completedAt ?? item.run.startedAt,
        kind: item.run.state === 'error' ? 'error' : 'step',
        text: item.run.lastStep,
        status: stepStatus
      })
    }
  }
  if (!item.active && item.run.completedAt) {
    const status = jobStatus(item)
    entries.push({
      id: 'agent:terminal',
      at: item.run.completedAt,
      kind: status.tone === 'error' ? 'error' : 'step',
      text: status.label,
      status: terminalStatusFromTone(status.tone)
    })
  }
  return entries
}

function environmentActivity(
  item: Extract<UnifiedBackgroundJob, { kind: 'environment' }>
): JobActivityEntry[] {
  const entries: JobActivityEntry[] = []
  const liveEntries = item.build.entries
  if (liveEntries?.length) {
    for (const [index, entry] of liveEntries.entries()) {
      const isLast = index === liveEntries.length - 1
      const isCancelled = entry.phase === 'cancelled' || entry.status === 'cancelled'
      const isFailed = !isCancelled && (entry.status === 'failed' || entry.phase === 'failed')
      const extra =
        isLast && item.active && entry.phase === 'create'
          ? environmentBuildDetail(item.build)
          : undefined
      const status: JobActivityEntryStatus = isCancelled
        ? 'cancelled'
        : (entry.status ?? (isLast && item.active ? 'running' : isFailed ? 'failed' : 'completed'))
      entries.push({
        id: `env:${index}:${entry.at}`,
        at: entry.at,
        kind: isFailed ? 'error' : 'step',
        label: environmentPhaseLabel(entry.phase),
        text: extra ?? (entry.message && entry.message !== entry.phase ? entry.message : undefined),
        status
      })
    }
  } else {
    const status: JobActivityEntryStatus = item.active
      ? 'running'
      : item.build.state === 'ready'
        ? 'completed'
        : item.build.state === 'cancelled'
          ? 'cancelled'
          : 'failed'
    entries.push({
      id: 'env:current',
      at: item.build.finishedAt ?? item.build.startedAt,
      kind: item.build.state === 'failed' ? 'error' : 'step',
      label: environmentPhaseLabel(item.build.phase),
      text: item.build.message || environmentBuildDetail(item.build),
      status
    })
  }
  if (
    item.build.state === 'failed' &&
    item.build.error &&
    !entries.some((entry) => entry.text?.includes(item.build.error!))
  ) {
    entries.push({
      id: 'env:error',
      at: item.build.finishedAt,
      kind: 'error',
      label: jobsCopy.error,
      text: item.build.error,
      status: 'failed',
      mono: true
    })
  }
  return entries
}

function wrapperActivity(
  item: Extract<UnifiedBackgroundJob, { kind: 'wrapper' }>
): JobActivityEntry[] {
  const entries: JobActivityEntry[] = []
  const run = item.run
  entries.push({
    id: 'wrapper:created',
    at: run.startedAt ?? run.createdAt,
    kind: 'step',
    label: jobsCopy.submitted,
    text: run.remote ? `${run.wrapper.canonicalId} · ${run.remote.host}` : run.wrapper.canonicalId,
    status: 'completed'
  })
  for (const step of run.steps ?? []) {
    const stepState = run.stepStates?.[step.id] ?? 'pending'
    entries.push({
      id: `wrapper:step:${step.id}`,
      kind: stepState === 'failed' ? 'error' : 'step',
      label: step.label || step.id,
      status: stepState
    })
  }
  const progressText = runProgressLabel(run)
  if (progressText || item.active) {
    const status: JobActivityEntryStatus = item.active
      ? 'running'
      : run.state === 'completed'
        ? 'completed'
        : run.state === 'cancelled'
          ? 'cancelled'
          : 'failed'
    entries.push({
      id: 'wrapper:progress',
      at: run.updatedAt,
      kind: 'step',
      label: runStateLabel(run.state),
      text: progressText ?? (item.active ? jobsCopy.waitingForUpdates : undefined),
      status
    })
  }
  if (run.environmentWarnings?.length) {
    entries.push({
      id: 'wrapper:env-warnings',
      at: run.updatedAt,
      kind: 'output',
      text: run.environmentWarnings.join('\n'),
      mono: true
    })
  }
  if (run.environmentError) {
    entries.push({
      id: 'wrapper:env-error',
      at: run.completedAt ?? run.updatedAt,
      kind: 'error',
      label: jobsCopy.environmentError,
      text: run.environmentError,
      status: 'failed',
      mono: true
    })
  }
  if (run.inputErrors?.length) {
    entries.push({
      id: 'wrapper:input-errors',
      at: run.completedAt ?? run.updatedAt,
      kind: 'error',
      label: jobsCopy.inputError,
      text: run.inputErrors.join('\n'),
      status: 'failed',
      mono: true
    })
  }
  if (run.launchDiagnostic) {
    const failedDiag = run.state === 'failed' || run.state === 'lost'
    entries.push({
      id: 'wrapper:launch-diag',
      at: run.completedAt ?? run.updatedAt,
      kind: failedDiag ? 'error' : 'output',
      label: jobsCopy.startupDiagnostics,
      text: run.launchDiagnostic,
      status: failedDiag ? 'failed' : undefined,
      mono: true
    })
  }
  const trimmedLogTail =
    !run.researchQcExpected && !run.researchQc ? run.logTail?.trim() : undefined
  if (
    trimmedLogTail &&
    trimmedLogTail !== run.launchDiagnostic?.trim() &&
    trimmedLogTail !== run.environmentError?.trim()
  ) {
    for (const [index, line] of splitOutputLines(trimmedLogTail).entries()) {
      entries.push({
        id: `wrapper:out:${index}`,
        kind: 'output',
        text: line,
        mono: true
      })
    }
  }
  if (!item.active && run.completedAt) {
    const status = jobStatus(item)
    entries.push({
      id: 'wrapper:terminal',
      at: run.completedAt,
      kind: status.tone === 'error' ? 'error' : 'step',
      text:
        run.exitCode !== undefined && run.exitCode !== 0
          ? `${status.label} · ${jobsCopy.exitCodeValue(run.exitCode)}`
          : status.label,
      status: terminalStatusFromTone(status.tone)
    })
  }
  return entries
}

function shellActivity(item: Extract<UnifiedBackgroundJob, { kind: 'shell' }>): JobActivityEntry[] {
  const entries: JobActivityEntry[] = []
  for (const [index, line] of splitOutputLines(item.run.output).entries()) {
    entries.push({ id: `shell:out:${index}`, kind: 'output', text: line, mono: true })
  }
  if (!item.active && item.run.completedAt) {
    const status = jobStatus(item)
    entries.push({
      id: 'shell:terminal',
      at: item.run.completedAt,
      kind: status.tone === 'error' ? 'error' : 'step',
      text:
        item.run.exitCode !== undefined
          ? `${status.label} · ${jobsCopy.exitCodeValue(item.run.exitCode)}`
          : status.label,
      status: terminalStatusFromTone(status.tone)
    })
  }
  return entries
}

function uploadActivity(
  item: Extract<UnifiedBackgroundJob, { kind: 'upload' }>
): JobActivityEntry[] {
  const status = jobStatus(item)
  const at = new Date(item.upload.updatedAt).toISOString()
  const entries: JobActivityEntry[] = [
    {
      id: 'upload:status',
      at,
      kind: status.tone === 'error' ? 'error' : 'step',
      label: status.label,
      text: `${(item.upload.bytesTransferred / 1024 ** 2).toFixed(1)} / ${(item.upload.totalBytes / 1024 ** 2).toFixed(1)} MiB`,
      status: item.active ? 'running' : terminalStatusFromTone(status.tone)
    }
  ]
  if (item.upload.error) {
    entries.push({
      id: 'upload:error',
      at,
      kind: 'error',
      label: jobsCopy.error,
      text: item.upload.error,
      status: 'failed',
      mono: true
    })
  }
  return entries
}

function pluginActivity(
  item: Extract<UnifiedBackgroundJob, { kind: 'plugin' }>
): JobActivityEntry[] {
  const status = jobStatus(item)
  const stepEntries = item.install.entries ?? []
  const hasSteps = stepEntries.length > 0
  const targetLabel = `${item.install.title}${item.install.version ? ` v${item.install.version}` : ''}`
  const entries: JobActivityEntry[] = [
    {
      id: 'plugin:start',
      at: item.install.startedAt,
      kind: 'step',
      ...(hasSteps ? { label: jobsCopy.startedRunning } : {}),
      text: targetLabel,
      status: hasSteps
        ? 'completed'
        : item.active
          ? 'running'
          : item.install.state === 'succeeded'
            ? 'completed'
            : 'failed'
    }
  ]

  for (const [index, step] of stepEntries.entries()) {
    const isLast = index === stepEntries.length - 1
    const stepStatus: JobActivityEntryStatus = !isLast
      ? 'completed'
      : item.active
        ? 'running'
        : item.install.state === 'failed'
          ? 'failed'
          : 'completed'
    const liveBytes =
      isLast && item.active && step.code === 'downloading'
        ? formatPluginInstallProgress(item.install.progress)
        : undefined
    const detailParts = [step.detail, liveBytes].filter(Boolean)
    entries.push({
      id: `plugin:step:${index}:${step.code}`,
      at: step.at,
      kind: stepStatus === 'failed' ? 'error' : 'step',
      label: pluginInstallStepLabel(step.code),
      ...(detailParts.length > 0
        ? {
            text: detailParts.join(' · '),
            mono: Boolean(step.detail)
          }
        : {}),
      status: stepStatus
    })
  }

  if (item.install.state === 'failed') {
    entries.push({
      id: 'plugin:error',
      at: item.install.finishedAt,
      kind: 'error',
      text: pluginInstallError(item.install),
      status: 'failed'
    })
  } else if (!item.active && item.install.finishedAt) {
    entries.push({
      id: 'plugin:done',
      at: item.install.finishedAt,
      kind: 'step',
      text: status.label,
      status: 'completed'
    })
  }
  return entries
}

function uninstallActivity(
  item: Extract<UnifiedBackgroundJob, { kind: 'uninstall' }>
): JobActivityEntry[] {
  const status = jobStatus(item)
  const entries: JobActivityEntry[] = [
    {
      id: 'uninstall:start',
      at: item.uninstall.startedAt,
      kind: 'step',
      text: item.uninstall.title,
      status: item.active
        ? 'running'
        : item.uninstall.state === 'succeeded'
          ? 'completed'
          : 'failed'
    }
  ]
  if (item.uninstall.error) {
    entries.push({
      id: 'uninstall:error',
      at: item.uninstall.finishedAt,
      kind: 'error',
      text: item.uninstall.error,
      status: 'failed',
      mono: true
    })
  } else if (!item.active && item.uninstall.finishedAt) {
    entries.push({
      id: 'uninstall:done',
      at: item.uninstall.finishedAt,
      kind: 'step',
      text: status.label,
      status: 'completed'
    })
  }
  return entries
}

function olderKernelWaitActivity(
  item: Extract<UnifiedBackgroundJob, { kind: 'older-kernel-wait' }>
): JobActivityEntry[] {
  const { wait } = item
  const entries: JobActivityEntry[] = [
    {
      id: 'older-kernel-wait:start',
      at: wait.startedAt,
      kind: 'step',
      text: jobsCopy.olderKernelWaitStart(wait.holderPid),
      status: wait.state === 'waiting' ? 'running' : 'completed'
    }
  ]
  if (wait.pollCount > 0) {
    entries.push({
      id: 'older-kernel-wait:poll',
      at: wait.lastPolledAt,
      kind: 'step',
      text:
        wait.state === 'resuming'
          ? jobsCopy.olderKernelWaitResuming(wait.pollCount)
          : jobsCopy.olderKernelWaitPolled(wait.pollCount),
      status: wait.state === 'resuming' ? 'running' : 'completed'
    })
  }
  if (wait.error) {
    entries.push({
      id: 'older-kernel-wait:error',
      at: wait.finishedAt,
      kind: 'error',
      text: wait.error,
      status: 'failed',
      mono: true
    })
  } else if (wait.state === 'cancelled' && wait.finishedAt) {
    entries.push({
      id: 'older-kernel-wait:cancelled',
      at: wait.finishedAt,
      kind: 'step',
      text: jobsCopy.cancelled,
      status: 'cancelled'
    })
  } else if (wait.state === 'succeeded' && wait.finishedAt) {
    entries.push({
      id: 'older-kernel-wait:done',
      at: wait.finishedAt,
      kind: 'step',
      text: jobsCopy.olderKernelWaitDone,
      status: 'completed'
    })
  }
  return entries
}

export function jobActivityEntries(item: UnifiedBackgroundJob): JobActivityEntry[] {
  switch (item.kind) {
    case 'notebook-ai':
      return notebookAiActivity(item)
    case 'jupyter':
      return jupyterActivity(item)
    case 'agent':
      return agentActivity(item)
    case 'environment':
      return environmentActivity(item)
    case 'wrapper':
      return wrapperActivity(item)
    case 'shell':
      return shellActivity(item)
    case 'upload':
      return uploadActivity(item)
    case 'plugin':
      return pluginActivity(item)
    case 'uninstall':
      return uninstallActivity(item)
    case 'older-kernel-wait':
      return olderKernelWaitActivity(item)
    case 'history':
      return [
        {
          id: 'history:terminal',
          at: item.timestamp,
          kind: item.snapshot.status.tone === 'error' ? 'error' : 'step',
          text: item.snapshot.status.label,
          status: terminalStatusFromTone(item.snapshot.status.tone)
        }
      ]
    case 'connector':
      return []
  }
}

export function jobActivityHeading(item: UnifiedBackgroundJob): string {
  if (item.kind === 'jupyter') return jobsCopy.startupLog
  return jobsCopy.runActivity2
}

export function jobActivityFallbackText(item: UnifiedBackgroundJob): string {
  if (item.kind === 'jupyter') return jobsCopy.noLogsYet
  if (item.kind === 'shell') return jobsCopy.noOutput
  return item.active ? jobsCopy.waitingForUpdates : jobsCopy.noLogsYet
}
