import { jobsCopy } from './jobsCopy'
import { getUiLanguage } from '../../../lib/i18n'
import { isRawTechnicalEnvError, summarizeEnvSetupError } from '../../../lib/envSetupStore'
import type { EnvironmentBuild } from '../../../../../shared/environmentBuildTypes'

export type EnvironmentBuildNotice = {
  message: string
  severity: 'info' | 'success' | 'error'
}

function formatBuildFailureMessage(ref: string, rawError: string): string {
  const trimmed = rawError.trim()
  if (!trimmed || !isRawTechnicalEnvError(trimmed)) {
    return jobsCopy.environmentValueBuildFailedValue(ref, trimmed)
  }
  const runtime = /\b(?:r|phi-r|Rscript|libR)\b/i.test(`${ref} ${trimmed}`) ? 'r' : 'python'
  const summary = summarizeEnvSetupError(trimmed, runtime, getUiLanguage() === 'zh-CN')
  return `${jobsCopy.environmentValueBuildFailedValue(ref, summary)}\n${trimmed}`
}

/** One snackbar per state transition. Repeated updates in the same state stay quiet. */
export function environmentBuildNotice(
  previous: EnvironmentBuild['state'] | undefined,
  build: EnvironmentBuild
): EnvironmentBuildNotice | null {
  if (previous === build.state) return null
  if (build.state === 'building') {
    return {
      message: jobsCopy.buildingEnvironmentValueViewProgressInBackgroundJobs(build.ref),
      severity: 'info'
    }
  }
  if (build.state === 'ready') {
    return { message: jobsCopy.environmentValueIsReady(build.ref), severity: 'success' }
  }
  if (build.state === 'failed') {
    return {
      message: formatBuildFailureMessage(build.ref, build.error ?? ''),
      severity: 'error'
    }
  }
  return null
}
