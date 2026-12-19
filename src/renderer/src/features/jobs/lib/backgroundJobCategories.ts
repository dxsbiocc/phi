import type { AppUpdateDownloadState } from '../../../../../shared/appUpdateTypes'
import type { LiveBackgroundJob, UnifiedBackgroundJob } from './backgroundJobs'
import { workflowStepSummary, type BackgroundJobDisplayItem } from './backgroundJobGroups'
import { jobStatus } from './backgroundJobLabels'
import { jobsCopy } from './jobsCopy'

export type BackgroundJobCategoryId = 'subagents' | 'workflows' | 'shell' | 'compute' | 'system'

export type BackgroundJobVisualState = 'running' | 'error' | 'completed' | 'cancelled'

export interface BackgroundJobCategorySection {
  readonly id: BackgroundJobCategoryId
  readonly items: BackgroundJobDisplayItem[]
  readonly includeAppUpdate: boolean
  readonly totalCount: number
  readonly runningCount: number
  readonly errorCount: number
  readonly completedCount: number
  readonly cancelledCount: number
  readonly defaultExpanded: boolean
}

export const BACKGROUND_JOB_CATEGORY_ORDER: readonly BackgroundJobCategoryId[] = [
  'subagents',
  'workflows',
  'shell',
  'compute',
  'system'
]

export function backgroundJobCategoryTitle(id: BackgroundJobCategoryId): string {
  switch (id) {
    case 'subagents':
      return jobsCopy.categorySubagents
    case 'workflows':
      return jobsCopy.categoryWorkflows
    case 'shell':
      return jobsCopy.categoryShell
    case 'compute':
      return jobsCopy.categoryCompute
    case 'system':
      return jobsCopy.categorySystem
  }
}

export function backgroundJobCategoryBreakdown(section: BackgroundJobCategorySection): string {
  const parts: string[] = []
  if (section.runningCount > 0) parts.push(jobsCopy.categoryRunningCount(section.runningCount))
  if (section.errorCount > 0) parts.push(jobsCopy.categoryFailedCount(section.errorCount))
  if (section.completedCount > 0) {
    parts.push(jobsCopy.categoryCompletedCount(section.completedCount))
  }
  if (section.cancelledCount > 0) {
    parts.push(jobsCopy.categoryCancelledCount(section.cancelledCount))
  }
  return parts.join(' · ')
}

export function jobKindToCategory(kind: LiveBackgroundJob['kind']): BackgroundJobCategoryId {
  switch (kind) {
    case 'agent':
      return 'subagents'
    case 'wrapper':
      return 'workflows'
    case 'shell':
      return 'shell'
    case 'jupyter':
    case 'notebook-ai':
      return 'compute'
    case 'environment':
    case 'plugin':
    case 'connector':
    case 'uninstall':
    case 'older-kernel-wait':
    case 'upload':
      return 'system'
  }
}

export function backgroundJobCategoryForJob(job: UnifiedBackgroundJob): BackgroundJobCategoryId {
  const sourceKind = job.kind === 'history' ? job.snapshot.sourceKind : job.kind
  return jobKindToCategory(sourceKind)
}

export function backgroundJobCategoryForDisplayItem(
  item: BackgroundJobDisplayItem
): BackgroundJobCategoryId {
  return item.kind === 'workflow' ? 'workflows' : backgroundJobCategoryForJob(item.job)
}

export function backgroundJobVisualState(job: UnifiedBackgroundJob): BackgroundJobVisualState {
  if (job.active) return 'running'
  const tone = jobStatus(job).tone
  if (tone === 'error') return 'error'
  if (tone === 'running') return 'running'
  if (tone === 'neutral') return 'cancelled'
  return 'completed'
}

export function displayItemVisualState(item: BackgroundJobDisplayItem): BackgroundJobVisualState {
  if (item.kind === 'job') return backgroundJobVisualState(item.job)
  if (item.active) return 'running'
  const summary = workflowStepSummary(item.jobs)
  if (summary.failed > 0) return 'error'
  if (summary.cancelled > 0) return 'cancelled'
  return 'completed'
}

const STATE_SORT_PRIORITY: Record<BackgroundJobVisualState, number> = {
  running: 0,
  error: 1,
  completed: 2,
  cancelled: 3
}

function compareCategoryItems(
  left: BackgroundJobDisplayItem,
  right: BackgroundJobDisplayItem
): number {
  const priorityDiff =
    STATE_SORT_PRIORITY[displayItemVisualState(left)] -
    STATE_SORT_PRIORITY[displayItemVisualState(right)]
  if (priorityDiff !== 0) return priorityDiff
  return right.timestamp.localeCompare(left.timestamp)
}

function isAppUpdateActiveStage(stage: AppUpdateDownloadState['stage'] | undefined): boolean {
  return stage === 'downloading' || stage === 'verifying' || stage === 'installing'
}

/**
 * Groups display items by task category (Subagents / Workflows & Wrappers / Bash & Scripts /
 * Notebook & Jupyter / System & Updates), sorts each group by running -> error ->
 * completed/cancelled then recency, and omits empty groups.
 */
function countCategoryItems(
  bucket: readonly BackgroundJobDisplayItem[],
  includeAppUpdate: boolean,
  appUpdateStage?: AppUpdateDownloadState['stage']
): {
  runningCount: number
  errorCount: number
  completedCount: number
  cancelledCount: number
} {
  let runningCount = includeAppUpdate && isAppUpdateActiveStage(appUpdateStage) ? 1 : 0
  let errorCount = includeAppUpdate && appUpdateStage === 'error' ? 1 : 0
  let completedCount = includeAppUpdate && appUpdateStage === 'downloaded' ? 1 : 0
  let cancelledCount = 0

  for (const item of bucket) {
    const state = displayItemVisualState(item)
    if (state === 'running') runningCount += 1
    else if (state === 'error') errorCount += 1
    else if (state === 'cancelled') cancelledCount += 1
    else completedCount += 1
  }
  return { runningCount, errorCount, completedCount, cancelledCount }
}

export function categorizeBackgroundJobs(
  items: readonly BackgroundJobDisplayItem[],
  appUpdateStage?: AppUpdateDownloadState['stage']
): BackgroundJobCategorySection[] {
  const buckets = new Map<BackgroundJobCategoryId, BackgroundJobDisplayItem[]>()
  for (const id of BACKGROUND_JOB_CATEGORY_ORDER) buckets.set(id, [])
  for (const item of items) {
    buckets.get(backgroundJobCategoryForDisplayItem(item))!.push(item)
  }

  const showAppUpdateInSystem =
    isAppUpdateActiveStage(appUpdateStage) ||
    appUpdateStage === 'error' ||
    appUpdateStage === 'downloaded'

  const sections: BackgroundJobCategorySection[] = []
  for (const id of BACKGROUND_JOB_CATEGORY_ORDER) {
    const bucket = buckets.get(id)!
    const includeAppUpdate = id === 'system' && showAppUpdateInSystem
    if (bucket.length === 0 && !includeAppUpdate) continue

    bucket.sort(compareCategoryItems)
    const counts = countCategoryItems(bucket, includeAppUpdate, appUpdateStage)
    const totalCount = bucket.length + (includeAppUpdate ? 1 : 0)
    const defaultExpanded =
      counts.runningCount > 0 ||
      counts.errorCount > 0 ||
      (includeAppUpdate && appUpdateStage === 'downloaded')

    sections.push({ id, items: bucket, includeAppUpdate, totalCount, ...counts, defaultExpanded })
  }

  return sections
}
