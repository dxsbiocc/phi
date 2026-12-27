import type { AppUpdateDownloadState } from '../../../../../shared/appUpdateTypes'
import { getUiLocale } from '../../../lib/i18n'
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

let lastTitleMapCache:
  { locale: string; titles: Record<BackgroundJobCategoryId, string> } | undefined

export function backgroundJobCategoryTitle(id: BackgroundJobCategoryId): string {
  const locale = getUiLocale()
  if (!lastTitleMapCache || lastTitleMapCache.locale !== locale) {
    lastTitleMapCache = {
      locale,
      titles: {
        subagents: jobsCopy.categorySubagents,
        workflows: jobsCopy.categoryWorkflows,
        shell: jobsCopy.categoryShell,
        compute: jobsCopy.categoryCompute,
        system: jobsCopy.categorySystem
      }
    }
  }
  return lastTitleMapCache.titles[id]
}

let lastBreakdownCache:
  | {
      locale: string
      runningCount: number
      errorCount: number
      completedCount: number
      cancelledCount: number
      text: string
    }
  | undefined

export function backgroundJobCategoryBreakdown(section: BackgroundJobCategorySection): string {
  const locale = getUiLocale()
  if (
    lastBreakdownCache &&
    lastBreakdownCache.locale === locale &&
    lastBreakdownCache.runningCount === section.runningCount &&
    lastBreakdownCache.errorCount === section.errorCount &&
    lastBreakdownCache.completedCount === section.completedCount &&
    lastBreakdownCache.cancelledCount === section.cancelledCount
  ) {
    return lastBreakdownCache.text
  }
  const parts: string[] = []
  if (section.runningCount > 0) parts.push(jobsCopy.categoryRunningCount(section.runningCount))
  if (section.errorCount > 0) parts.push(jobsCopy.categoryFailedCount(section.errorCount))
  if (section.completedCount > 0) {
    parts.push(jobsCopy.categoryCompletedCount(section.completedCount))
  }
  if (section.cancelledCount > 0) {
    parts.push(jobsCopy.categoryCancelledCount(section.cancelledCount))
  }
  const text = parts.join(' · ')
  lastBreakdownCache = {
    locale,
    runningCount: section.runningCount,
    errorCount: section.errorCount,
    completedCount: section.completedCount,
    cancelledCount: section.cancelledCount,
    text
  }
  return text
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

function compareCategoryItems(
  left: BackgroundJobDisplayItem,
  right: BackgroundJobDisplayItem
): number {
  if (right.timestamp !== left.timestamp) {
    return right.timestamp > left.timestamp ? 1 : -1
  }
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
}

function isAppUpdateActiveStage(stage: AppUpdateDownloadState['stage'] | undefined): boolean {
  return stage === 'downloading' || stage === 'verifying' || stage === 'installing'
}

interface CategoryCounts {
  runningCount: number
  errorCount: number
  completedCount: number
  cancelledCount: number
}

function countCategoryItems(
  bucket: readonly BackgroundJobDisplayItem[],
  includeAppUpdate: boolean,
  appUpdateStage?: AppUpdateDownloadState['stage']
): CategoryCounts {
  let runningCount = includeAppUpdate && isAppUpdateActiveStage(appUpdateStage) ? 1 : 0
  let errorCount = includeAppUpdate && appUpdateStage === 'error' ? 1 : 0
  let completedCount = includeAppUpdate && appUpdateStage === 'downloaded' ? 1 : 0
  let cancelledCount = 0

  for (let i = 0; i < bucket.length; i += 1) {
    const state = displayItemVisualState(bucket[i]!)
    if (state === 'running') runningCount += 1
    else if (state === 'error') errorCount += 1
    else if (state === 'cancelled') cancelledCount += 1
    else completedCount += 1
  }
  return { runningCount, errorCount, completedCount, cancelledCount }
}

/**
 * Groups display items by task category (Subagents / Workflows & Wrappers / Bash & Scripts /
 * Notebook & Jupyter / System & Updates), sorts each group strictly by recency (newest first),
 * and omits empty groups.
 */
export function categorizeBackgroundJobs(
  items: readonly BackgroundJobDisplayItem[],
  appUpdateStage?: AppUpdateDownloadState['stage']
): BackgroundJobCategorySection[] {
  const buckets = new Map<BackgroundJobCategoryId, BackgroundJobDisplayItem[]>()
  for (let i = 0; i < BACKGROUND_JOB_CATEGORY_ORDER.length; i += 1) {
    buckets.set(BACKGROUND_JOB_CATEGORY_ORDER[i]!, [])
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    buckets.get(backgroundJobCategoryForDisplayItem(item))!.push(item)
  }

  const showAppUpdateInSystem =
    isAppUpdateActiveStage(appUpdateStage) ||
    appUpdateStage === 'error' ||
    appUpdateStage === 'downloaded'

  const sections: BackgroundJobCategorySection[] = []
  for (let i = 0; i < BACKGROUND_JOB_CATEGORY_ORDER.length; i += 1) {
    const id = BACKGROUND_JOB_CATEGORY_ORDER[i]!
    const bucket = buckets.get(id)!
    const includeAppUpdate = id === 'system' && showAppUpdateInSystem
    if (bucket.length === 0 && !includeAppUpdate) continue

    if (bucket.length > 1) bucket.sort(compareCategoryItems)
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

const displayItemByJobCache = new WeakMap<
  UnifiedBackgroundJob,
  Extract<BackgroundJobDisplayItem, { kind: 'job' }>
>()

export function displayItemForJob(
  job: UnifiedBackgroundJob
): Extract<BackgroundJobDisplayItem, { kind: 'job' }> {
  // Active jobs receive a fresh object on every 100ms progress tick (0% WeakMap reuse);
  // returning directly avoids transient WeakMap hash-table insertions.
  if (job.active) {
    return {
      kind: 'job',
      key: job.key,
      active: true,
      timestamp: job.timestamp,
      job
    }
  }
  let cached = displayItemByJobCache.get(job)
  if (!cached || cached.active !== job.active || cached.timestamp !== job.timestamp) {
    cached = {
      kind: 'job',
      key: job.key,
      active: job.active,
      timestamp: job.timestamp,
      job
    }
    displayItemByJobCache.set(job, cached)
  }
  return cached
}

interface PreparedRecentCategorySlice {
  readonly items: BackgroundJobDisplayItem[]
  readonly counts: CategoryCounts
  readonly baseSection: BackgroundJobCategorySection | null
}

interface SingleActiveCategoryTemplate {
  readonly sections: readonly BackgroundJobCategorySection[]
  readonly slotIndex: number
  readonly recentItems: BackgroundJobDisplayItem[]
  readonly totalCount: number
  readonly runningCount: number
  readonly errorCount: number
  readonly completedCount: number
  readonly cancelledCount: number
}

interface PreparedRecentCategories {
  readonly length: number
  readonly first: UnifiedBackgroundJob | undefined
  readonly last: UnifiedBackgroundJob | undefined
  readonly snapshot: readonly UnifiedBackgroundJob[]
  readonly byCategory: Record<BackgroundJobCategoryId, PreparedRecentCategorySlice>
  readonly baseSectionsOnly: BackgroundJobCategorySection[]
  readonly singleRunningTemplates: Record<BackgroundJobCategoryId, SingleActiveCategoryTemplate>
}

const preparedRecentCategoriesCache = new WeakMap<
  readonly UnifiedBackgroundJob[],
  PreparedRecentCategories
>()
let lastPreparedRecent: PreparedRecentCategories | undefined

function sameJobRefs(
  left: readonly UnifiedBackgroundJob[],
  right: readonly UnifiedBackgroundJob[]
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function buildSingleRunningTemplates(
  byCategory: Record<BackgroundJobCategoryId, PreparedRecentCategorySlice>
): Record<BackgroundJobCategoryId, SingleActiveCategoryTemplate> {
  const templates = {} as Record<BackgroundJobCategoryId, SingleActiveCategoryTemplate>
  for (let t = 0; t < BACKGROUND_JOB_CATEGORY_ORDER.length; t += 1) {
    const targetId = BACKGROUND_JOB_CATEGORY_ORDER[t]!
    const targetSlice = byCategory[targetId]
    const placeholderSection: BackgroundJobCategorySection = {
      id: targetId,
      items: targetSlice.items,
      includeAppUpdate: false,
      totalCount: targetSlice.items.length + 1,
      runningCount: targetSlice.counts.runningCount + 1,
      errorCount: targetSlice.counts.errorCount,
      completedCount: targetSlice.counts.completedCount,
      cancelledCount: targetSlice.counts.cancelledCount,
      defaultExpanded: true
    }
    const tplSections: BackgroundJobCategorySection[] = []
    let slotIndex = 0
    for (let i = 0; i < BACKGROUND_JOB_CATEGORY_ORDER.length; i += 1) {
      const id = BACKGROUND_JOB_CATEGORY_ORDER[i]!
      if (id === targetId) {
        slotIndex = tplSections.length
        tplSections.push(placeholderSection)
      } else if (byCategory[id].baseSection) {
        tplSections.push(byCategory[id].baseSection!)
      }
    }
    templates[targetId] = {
      sections: tplSections,
      slotIndex,
      recentItems: targetSlice.items,
      totalCount: targetSlice.items.length + 1,
      runningCount: targetSlice.counts.runningCount + 1,
      errorCount: targetSlice.counts.errorCount,
      completedCount: targetSlice.counts.completedCount,
      cancelledCount: targetSlice.counts.cancelledCount
    }
  }
  return templates
}

function getPreparedRecentCategories(
  recentJobs: readonly UnifiedBackgroundJob[]
): PreparedRecentCategories {
  const len = recentJobs.length
  const first = recentJobs[0]
  const last = len > 0 ? recentJobs[len - 1] : undefined
  const hit = preparedRecentCategoriesCache.get(recentJobs)
  if (hit && hit.length === len && hit.first === first && hit.last === last) {
    return hit
  }
  if (lastPreparedRecent && sameJobRefs(lastPreparedRecent.snapshot, recentJobs)) {
    preparedRecentCategoriesCache.set(recentJobs, lastPreparedRecent)
    return lastPreparedRecent
  }

  const rawBuckets: Record<BackgroundJobCategoryId, BackgroundJobDisplayItem[]> = {
    subagents: [],
    workflows: [],
    shell: [],
    compute: [],
    system: []
  }
  for (let i = 0; i < len; i += 1) {
    const job = recentJobs[i]!
    rawBuckets[backgroundJobCategoryForJob(job)].push(displayItemForJob(job))
  }

  const byCategory = {} as Record<BackgroundJobCategoryId, PreparedRecentCategorySlice>
  const baseSectionsOnly: BackgroundJobCategorySection[] = []
  for (let i = 0; i < BACKGROUND_JOB_CATEGORY_ORDER.length; i += 1) {
    const id = BACKGROUND_JOB_CATEGORY_ORDER[i]!
    const bucket = rawBuckets[id]
    if (bucket.length > 1) bucket.sort(compareCategoryItems)
    const counts = countCategoryItems(bucket, false)
    const baseSection: BackgroundJobCategorySection | null =
      bucket.length === 0
        ? null
        : {
            id,
            items: bucket,
            includeAppUpdate: false,
            totalCount: bucket.length,
            ...counts,
            defaultExpanded: counts.runningCount > 0 || counts.errorCount > 0
          }
    if (baseSection) baseSectionsOnly.push(baseSection)
    byCategory[id] = { items: bucket, counts, baseSection }
  }

  const prepared: PreparedRecentCategories = {
    length: len,
    first,
    last,
    snapshot: recentJobs.slice(),
    byCategory,
    baseSectionsOnly,
    singleRunningTemplates: buildSingleRunningTemplates(byCategory)
  }
  preparedRecentCategoriesCache.set(recentJobs, prepared)
  lastPreparedRecent = prepared
  return prepared
}

function mergeSortedDisplayItems(
  sortedLeft: readonly BackgroundJobDisplayItem[],
  sortedRight: readonly BackgroundJobDisplayItem[]
): BackgroundJobDisplayItem[] {
  if (sortedLeft.length === 0) return sortedRight as BackgroundJobDisplayItem[]
  if (sortedRight.length === 0) return sortedLeft as BackgroundJobDisplayItem[]
  if (sortedLeft.length === 1 && compareCategoryItems(sortedLeft[0]!, sortedRight[0]!) <= 0) {
    return [sortedLeft[0]!, ...sortedRight]
  }
  const out: BackgroundJobDisplayItem[] = new Array(sortedLeft.length + sortedRight.length)
  let l = 0
  let r = 0
  let w = 0
  while (l < sortedLeft.length && r < sortedRight.length) {
    if (compareCategoryItems(sortedLeft[l]!, sortedRight[r]!) <= 0) {
      out[w] = sortedLeft[l]!
      l += 1
    } else {
      out[w] = sortedRight[r]!
      r += 1
    }
    w += 1
  }
  while (l < sortedLeft.length) {
    out[w] = sortedLeft[l]!
    l += 1
    w += 1
  }
  while (r < sortedRight.length) {
    out[w] = sortedRight[r]!
    r += 1
    w += 1
  }
  return out
}

function applySingleRunningTemplate(
  preparedRecent: PreparedRecentCategories,
  job: UnifiedBackgroundJob
): BackgroundJobCategorySection[] {
  const cat = backgroundJobCategoryForJob(job)
  const item = displayItemForJob(job)
  const tpl = preparedRecent.singleRunningTemplates[cat]
  const recentItems = tpl.recentItems
  const isNewest =
    recentItems.length > 0 &&
    (item.timestamp > recentItems[0]!.timestamp ||
      (item.timestamp === recentItems[0]!.timestamp && item.key <= recentItems[0]!.key))
  const mergedItems =
    recentItems.length === 0
      ? [item]
      : isNewest
        ? [item, ...recentItems]
        : mergeSortedDisplayItems([item], recentItems)
  const sections = tpl.sections.slice()
  sections[tpl.slotIndex] = {
    id: cat,
    items: mergedItems,
    includeAppUpdate: false,
    totalCount: tpl.totalCount,
    runningCount: tpl.runningCount,
    errorCount: tpl.errorCount,
    completedCount: tpl.completedCount,
    cancelledCount: tpl.cancelledCount,
    defaultExpanded: true
  }
  return sections
}

function mergeCategorySectionWithActives(
  id: BackgroundJobCategoryId,
  recentSlice: PreparedRecentCategorySlice,
  activeBucket: BackgroundJobDisplayItem[] | undefined,
  includeAppUpdate: boolean,
  appUpdateStage?: AppUpdateDownloadState['stage']
): BackgroundJobCategorySection | null {
  if (activeBucket && activeBucket.length > 1) {
    activeBucket.sort(compareCategoryItems)
  }
  const mergedItems =
    activeBucket && activeBucket.length > 0
      ? mergeSortedDisplayItems(activeBucket, recentSlice.items)
      : recentSlice.items
  if (mergedItems.length === 0 && !includeAppUpdate) return null

  let runningCount =
    recentSlice.counts.runningCount +
    (includeAppUpdate && isAppUpdateActiveStage(appUpdateStage) ? 1 : 0)
  let errorCount =
    recentSlice.counts.errorCount + (includeAppUpdate && appUpdateStage === 'error' ? 1 : 0)
  let completedCount =
    recentSlice.counts.completedCount +
    (includeAppUpdate && appUpdateStage === 'downloaded' ? 1 : 0)
  let cancelledCount = recentSlice.counts.cancelledCount

  if (activeBucket) {
    for (let a = 0; a < activeBucket.length; a += 1) {
      const entry = activeBucket[a]!
      const state = entry.active ? 'running' : displayItemVisualState(entry)
      if (state === 'running') runningCount += 1
      else if (state === 'error') errorCount += 1
      else if (state === 'cancelled') cancelledCount += 1
      else completedCount += 1
    }
  }

  return {
    id,
    items: mergedItems,
    includeAppUpdate,
    totalCount: mergedItems.length + (includeAppUpdate ? 1 : 0),
    runningCount,
    errorCount,
    completedCount,
    cancelledCount,
    defaultExpanded:
      runningCount > 0 || errorCount > 0 || (includeAppUpdate && appUpdateStage === 'downloaded')
  }
}

/**
 * Incremental O(|active|) categorization for BackgroundJobsPanel:
 * caches partitioned, sorted, and counted `recentJobs` slices via WeakMap and
 * reuses exact `BackgroundJobCategorySection` references for categories unaffected
 * by active 100ms progress ticks.
 */
export function categorizeLiveAndRecentJobs(
  activeJobs: readonly UnifiedBackgroundJob[],
  recentJobs: readonly UnifiedBackgroundJob[],
  appUpdateStage?: AppUpdateDownloadState['stage']
): BackgroundJobCategorySection[] {
  const preparedRecent = getPreparedRecentCategories(recentJobs)
  const showAppUpdateInSystem =
    isAppUpdateActiveStage(appUpdateStage) ||
    appUpdateStage === 'error' ||
    appUpdateStage === 'downloaded'

  if (activeJobs.length === 0 && !showAppUpdateInSystem) {
    return preparedRecent.baseSectionsOnly.slice()
  }
  if (activeJobs.length === 1 && !showAppUpdateInSystem && activeJobs[0]!.active) {
    return applySingleRunningTemplate(preparedRecent, activeJobs[0]!)
  }

  const activeBuckets: Partial<Record<BackgroundJobCategoryId, BackgroundJobDisplayItem[]>> = {}
  for (let i = 0; i < activeJobs.length; i += 1) {
    const job = activeJobs[i]!
    const cat = backgroundJobCategoryForJob(job)
    let bucket = activeBuckets[cat]
    if (!bucket) {
      bucket = []
      activeBuckets[cat] = bucket
    }
    bucket.push(displayItemForJob(job))
  }

  const sections: BackgroundJobCategorySection[] = []
  for (let i = 0; i < BACKGROUND_JOB_CATEGORY_ORDER.length; i += 1) {
    const id = BACKGROUND_JOB_CATEGORY_ORDER[i]!
    const recentSlice = preparedRecent.byCategory[id]
    const activeBucket = activeBuckets[id]
    const includeAppUpdate = id === 'system' && showAppUpdateInSystem

    if ((!activeBucket || activeBucket.length === 0) && !includeAppUpdate) {
      if (recentSlice.baseSection) sections.push(recentSlice.baseSection)
      continue
    }
    const merged = mergeCategorySectionWithActives(
      id,
      recentSlice,
      activeBucket,
      includeAppUpdate,
      appUpdateStage
    )
    if (merged) sections.push(merged)
  }

  return sections
}
