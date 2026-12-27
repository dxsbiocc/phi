import type { UiLanguage } from './uiLanguage'
import type { WrapperRun } from './wrapperTypes'
import { isResearchQcGated, type WrapperResearchQc } from './wrapperResearchQcTypes'

/**
 * The timeline event and the wording used when a background wrapper run ends.
 * Shared so the chat (renderer) and the OS notification (main) say the same
 * thing. `wrapperRunId` is deliberately not `runId`: session events already
 * use `runId` for the chat prompt run.
 */

export type WrapperRunEndState = 'completed' | 'failed' | 'cancelled'

export interface WrapperRunFinishedEvent {
  type: 'wrapper_run_finished'
  wrapperRunId: string
  wrapperId: string
  /** Execution profile used for the run (e.g. singularity, docker, conda). */
  profile?: string
  state: WrapperRunEndState
  exitCode?: number
  outDir: string
  elapsedSeconds: number
  missingOutputs?: string[]
  /** Concise human-readable diagnosis when a run failed with a classified blocker. */
  failureSummary?: string
  /** Extracted single-line root cause prioritized ahead of generic Nextflow tail lines. */
  rootCause?: string
  /** Host-verified research QC verdict, when the run was QC-gated and verified locally. */
  researchQc?: WrapperResearchQc
  /** Set when the wrapper declared research QC, even if no local verification happened. */
  researchQcExpected?: true
}

const GENERIC_NEXTFLOW_NOISE_PATTERNS = [
  /^Tip:\s/i,
  /^--\s*Check\s+['"]?\.nextflow\.log/i,
  /^WARN:\s*Got an interrupted exception/i,
  /^\|?\s*java\.lang\.InterruptedException/i,
  /^Command exit status:/i,
  /^Command output:/i,
  /^Command error:/i,
  /^Work dir:/i,
  /^\(empty\)$/i,
  /^[-=]{3,}$/,
  /^(?:docker\.io|quay\.io|ghcr\.io|registry\.|https?:\/\/containers\.)\S+$/i,
  /^INFO:\s+(?:Converting|Using cached|Cleaning up)/i
]

const HIGH_SIGNAL_FAILURE_PATTERNS = [
  /Missing output file\(s\)/i,
  /WARNING:.*nothing to do/i,
  /OutOfMemoryError|Cannot allocate memory|\bOOM\b|exit status 137/i,
  /PackagesNotFoundError|LibMambaUnsatisfiableError|Could not solve for environment/i,
  /Unable to find image|manifest unknown|pull access denied|FATAL:/i,
  /No such file or directory|Permission denied|command not found/i,
  /unrecognized option|unknown option|invalid argument|terminated with an error exit status/i,
  /^ERROR\s*[:~]/i,
  /^Caused by:/i,
  /Error executing process/i
]

/**
 * Extracts a concise, high-signal single-line root cause from diagnostic text,
 * skipping generic Nextflow tail tips and interrupted-agent noise.
 */
export function extractWrapperFailureRootCause(text: string | undefined): string | undefined {
  if (!text) return undefined
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) => line.length > 0 && !GENERIC_NEXTFLOW_NOISE_PATTERNS.some((re) => re.test(line))
    )
  if (lines.length === 0) return undefined
  const prioritized =
    lines.find((line) => HIGH_SIGNAL_FAILURE_PATTERNS.some((re) => re.test(line))) ?? lines[0]
  return prioritized.length > 120 ? `${prioritized.slice(0, 117)}...` : prioritized
}

/** Formats a compact single-line summary for chat notice buttons, with optional retry folding. */
export function formatWrapperNoticeSummaryLine(
  event: WrapperRunFinishedEvent,
  language: UiLanguage = 'zh-CN',
  attemptCount = 1
): string {
  const wrapper = event.wrapperId
  const profileTag = event.profile ? ` (${event.profile})` : ''
  const cause =
    event.rootCause ??
    event.failureSummary ??
    (event.missingOutputs?.length
      ? language === 'en'
        ? `missing ${event.missingOutputs.join(', ')}`
        : `缺少输出 ${event.missingOutputs.join('、')}`
      : undefined)
  if (event.state === 'failed') {
    if (attemptCount > 1) {
      const latestParts = [
        event.profile,
        event.exitCode !== undefined ? `exit ${event.exitCode}` : undefined
      ].filter(Boolean)
      const latestStr = latestParts.length > 0 ? latestParts.join(' · ') : undefined
      if (language === 'en') {
        const meta = latestStr
          ? `${attemptCount} attempts · latest: ${latestStr}`
          : `${attemptCount} attempts`
        return cause ? `${wrapper} failed (${meta}): ${cause}` : `${wrapper} failed (${meta})`
      }
      const meta = latestStr
        ? `已尝试 ${attemptCount} 次 · 最近：${latestStr}`
        : `已尝试 ${attemptCount} 次`
      return cause ? `${wrapper} 运行失败（${meta}）：${cause}` : `${wrapper} 运行失败（${meta}）`
    }
    if (language === 'en') {
      const detail = cause ?? (event.exitCode !== undefined ? `exit ${event.exitCode}` : undefined)
      return detail ? `${wrapper}${profileTag} failed: ${detail}` : `${wrapper}${profileTag} failed`
    }
    const detail = cause ?? (event.exitCode !== undefined ? `退出码 ${event.exitCode}` : undefined)
    return detail
      ? `${wrapper}${profileTag} 运行失败：${detail}`
      : `${wrapper}${profileTag} 运行失败`
  }
  if (event.state === 'cancelled') {
    return language === 'en'
      ? `${wrapper}${profileTag} cancelled`
      : `${wrapper}${profileTag} 运行已取消`
  }
  return language === 'en'
    ? `${wrapper}${profileTag} completed`
    : `${wrapper}${profileTag} 运行已完成`
}

export function isWrapperRunEndState(state: WrapperRun['state']): state is WrapperRunEndState {
  return state === 'completed' || state === 'failed' || state === 'cancelled'
}

export function formatWrapperRunDuration(seconds: number, language: UiLanguage = 'zh-CN'): string {
  if (language === 'en') {
    if (seconds < 60) return `${seconds} s`
    const minutes = Math.floor(seconds / 60)
    return minutes < 60
      ? `${minutes} min ${seconds % 60} s`
      : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
  }
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

function resolveFinishedRunRootCause(
  run: WrapperRun,
  hasMissingOutputs: boolean
): string | undefined {
  if (run.state !== 'failed') return undefined
  return (
    run.failureGuidance?.summary ??
    extractWrapperFailureRootCause(run.environmentError) ??
    (hasMissingOutputs ? undefined : extractWrapperFailureRootCause(run.launchDiagnostic))
  )
}

/** `run.state` must already be an end state (see {@link isWrapperRunEndState}). */
export function buildWrapperRunFinishedEvent(
  run: WrapperRun,
  status: { elapsedSeconds: number; missingOutputs?: string[] }
): WrapperRunFinishedEvent {
  const hasMissingOutputs = Boolean(status.missingOutputs?.length)
  const rootCause = resolveFinishedRunRootCause(run, hasMissingOutputs)
  const failureSummary = run.state === 'failed' ? run.failureGuidance?.summary : undefined
  return {
    type: 'wrapper_run_finished',
    wrapperRunId: run.runId,
    wrapperId: run.wrapper.canonicalId,
    ...(run.profile ? { profile: run.profile } : {}),
    state: run.state as WrapperRunEndState,
    ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
    outDir: run.outDir,
    elapsedSeconds: status.elapsedSeconds,
    ...(hasMissingOutputs ? { missingOutputs: status.missingOutputs } : {}),
    ...(failureSummary ? { failureSummary } : {}),
    ...(rootCause ? { rootCause } : {}),
    ...(run.researchQc ? { researchQc: run.researchQc } : {}),
    ...(run.researchQcExpected ? { researchQcExpected: true } : {})
  }
}

const TITLES: Record<WrapperRunEndState, string> = {
  completed: 'Wrapper 运行已完成',
  failed: 'Wrapper 运行失败',
  cancelled: 'Wrapper 运行已取消'
}

/** One compact QC line for the user; fixed wording, never raw file content. */
function researchQcNoticeLine(
  event: WrapperRunFinishedEvent,
  language: UiLanguage
): string | undefined {
  const qc = event.researchQc
  if (qc) {
    if (qc.disposition === 'needs_input') {
      const options = qc.question.options
        .map((option) => `- ${option.label}: ${option.description}`)
        .join('\n')
      return language === 'en'
        ? `Input needed before analysis: ${qc.question.question}\n${options}`
        : `分析前需要您确认：${qc.question.question}\n${options}`
    }
    if (qc.disposition === 'invalid') {
      return language === 'en'
        ? 'Research QC invalid: results failed verification and must not be used.'
        : '科研 QC 无效：结果未通过校验，不得使用。'
    }
    if (language === 'en') {
      return qc.disposition === 'eligible'
        ? `Research QC eligible: ${qc.hits}/${qc.evaluated} genes passed.`
        : `Research QC skip: 0/${qc.evaluated} genes passed the thresholds.`
    }
    return qc.disposition === 'eligible'
      ? `科研 QC 合格：${qc.hits}/${qc.evaluated} 个基因通过阈值。`
      : `科研 QC 跳过：0/${qc.evaluated} 个基因通过阈值。`
  }
  if (event.researchQcExpected) {
    return language === 'en'
      ? 'Research QC was declared but not verified by Phi; do not treat these results as verified.'
      : '科研 QC 未经 Phi 校验，请勿将本次结果视为已验证。'
  }
  return undefined
}

function failureReasonLines(event: WrapperRunFinishedEvent, language: UiLanguage): string[] {
  if (event.state !== 'failed' || event.researchQc?.disposition === 'needs_input') return []
  const lines: string[] = []
  if (language === 'en') {
    lines.push(
      event.missingOutputs?.length
        ? `The workflow finished but expected outputs are missing: ${event.missingOutputs.join(', ')}`
        : `Exit code ${event.exitCode ?? 'Unknown'}`
    )
  } else {
    lines.push(
      event.missingOutputs && event.missingOutputs.length > 0
        ? `流程已结束但缺少预期输出：${event.missingOutputs.join('、')}`
        : `退出码 ${event.exitCode ?? '未知'}`
    )
  }
  if (event.failureSummary) lines.push(event.failureSummary)
  return lines
}

export function wrapperRunNotice(
  event: WrapperRunFinishedEvent,
  language: UiLanguage = 'zh-CN'
): { title: string; body: string } {
  if (language === 'en') {
    const titles = {
      completed: 'Wrapper run completed',
      failed: 'Wrapper run failed',
      cancelled: 'Wrapper run cancelled'
    }
    const lines = [
      `${event.wrapperId} · Elapsed ${formatWrapperRunDuration(event.elapsedSeconds, language)}`,
      ...failureReasonLines(event, language)
    ]
    const qcLine = researchQcNoticeLine(event, language)
    if (qcLine) lines.push(qcLine)
    if (event.outDir) lines.push(`Output directory: ${event.outDir}`)
    lines.push(`Run ID: ${event.wrapperRunId}`)
    if (event.state === 'failed' && !isResearchQcGated(event))
      lines.push('Ask Wrapper to inspect the logs for this run.')
    return { title: titles[event.state], body: lines.join('\n') }
  }
  const lines = [
    `${event.wrapperId} · 用时 ${formatWrapperRunDuration(event.elapsedSeconds)}`,
    ...failureReasonLines(event, language)
  ]
  const qcLine = researchQcNoticeLine(event, language)
  if (qcLine) lines.push(qcLine)
  if (event.outDir) lines.push(`输出目录：${event.outDir}`)
  lines.push(`运行编号：${event.wrapperRunId}`)
  if (event.state === 'failed' && !isResearchQcGated(event))
    lines.push('可以让 Wrapper 查看这次运行的日志。')
  return { title: TITLES[event.state], body: lines.join('\n') }
}
