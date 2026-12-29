import { useCallback, useEffect, useMemo, useState } from 'react'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { UnifiedBackgroundJob } from '../lib/backgroundJobs'
import type {
  BackgroundJobCategoryId,
  BackgroundJobCategorySection
} from '../lib/backgroundJobCategories'
import type { BackgroundJobsData } from '../lib/backgroundJobsStore'
import { jobsCopy } from '../lib/jobsCopy'
import { cancelOlderKernelWaitJob } from '../lib/olderKernelWaitRunner'
import {
  resolveRequestedBackgroundJobKey,
  resolveSelectedBackgroundJob
} from '../lib/requestedBackgroundJob'

export const EMPTY_BUSY_KEYS: ReadonlySet<string> = new Set()

export interface CategoryExpansionOverride {
  readonly expanded: boolean
  readonly defaultAtOverride: boolean
}

export type CategoryExpansionOverrideMap = Partial<
  Record<BackgroundJobCategoryId, CategoryExpansionOverride>
>

/**
 * Ephemeral UI-only expansion snapshot separated from BackgroundJobsStore polling data
 * so switching side panels or remounting `BackgroundJobsPanel` preserves user fold toggles.
 */
let persistedPanelCategoryOverrides: CategoryExpansionOverrideMap = {}

export function resetPersistedBackgroundJobCategoryOverrides(): void {
  persistedPanelCategoryOverrides = {}
}

export function filterSectionBusyKeys(
  section: BackgroundJobCategorySection,
  busyKeys: ReadonlySet<string>
): ReadonlySet<string> {
  if (busyKeys.size === 0 || section.items.length === 0) return EMPTY_BUSY_KEYS
  let matched: Set<string> | null = null
  for (let i = 0; i < section.items.length; i += 1) {
    const entry = section.items[i]!
    if (entry.kind === 'job' && busyKeys.has(entry.job.key)) {
      matched ??= new Set<string>()
      matched.add(entry.job.key)
    }
  }
  return matched ?? EMPTY_BUSY_KEYS
}

export function useBackgroundJobCategoryExpansion(
  sections: readonly BackgroundJobCategorySection[]
): {
  readonly expandedById: Partial<Record<BackgroundJobCategoryId, boolean>>
  readonly toggleCategory: (id: BackgroundJobCategoryId, defaultExpanded: boolean) => void
  readonly forceExpandCategory: (id: BackgroundJobCategoryId, defaultExpanded: boolean) => void
} {
  const [expandedOverrides, setExpandedOverrides] = useState<CategoryExpansionOverrideMap>(
    () => persistedPanelCategoryOverrides
  )

  const updateOverrides = useCallback(
    (updater: (current: CategoryExpansionOverrideMap) => CategoryExpansionOverrideMap): void => {
      setExpandedOverrides((current) => {
        const next = updater(current)
        persistedPanelCategoryOverrides = next
        return next
      })
    },
    []
  )

  const toggleCategory = useCallback(
    (id: BackgroundJobCategoryId, defaultExpanded: boolean): void => {
      updateOverrides((current) => {
        const currentOverride = current[id]
        const currentExpanded =
          currentOverride && !(currentOverride.defaultAtOverride === false && defaultExpanded)
            ? currentOverride.expanded
            : defaultExpanded
        const nextExpanded = !currentExpanded
        if (nextExpanded === defaultExpanded) {
          if (!(id in current)) return current
          const next = { ...current }
          delete next[id]
          return next
        }
        return {
          ...current,
          [id]: {
            expanded: nextExpanded,
            defaultAtOverride: defaultExpanded
          }
        }
      })
    },
    [updateOverrides]
  )

  const forceExpandCategory = useCallback(
    (id: BackgroundJobCategoryId, defaultExpanded: boolean): void => {
      updateOverrides((current) => ({
        ...current,
        [id]: { expanded: true, defaultAtOverride: defaultExpanded }
      }))
    },
    [updateOverrides]
  )

  const expandedById = useMemo(() => {
    const map: Partial<Record<BackgroundJobCategoryId, boolean>> = {}
    for (let i = 0; i < sections.length; i += 1) {
      const section = sections[i]!
      const override = expandedOverrides[section.id]
      const activeOverride =
        override && !(override.defaultAtOverride === false && section.defaultExpanded)
          ? override.expanded
          : undefined
      map[section.id] = activeOverride ?? section.defaultExpanded
    }
    return map
  }, [expandedOverrides, sections])

  return { expandedById, toggleCategory, forceExpandCategory }
}

function resolveWorkflowRequestedTarget(
  workflowId: string,
  all: readonly UnifiedBackgroundJob[],
  sections: readonly BackgroundJobCategorySection[]
): { target: UnifiedBackgroundJob | undefined; defaultExpanded: boolean } {
  const matching = all
    .filter((job) => job.kind === 'wrapper' && job.run.workflow?.id === workflowId)
    .sort((left, right) => {
      if (left.active !== right.active) return left.active ? -1 : 1
      return right.timestamp > left.timestamp ? 1 : right.timestamp < left.timestamp ? -1 : 0
    })
  const defaultExpanded =
    sections.find((section) => section.id === 'workflows')?.defaultExpanded ?? false
  return { target: matching[0], defaultExpanded }
}

export function useBackgroundJobSelection(params: {
  loaded: boolean
  data: BackgroundJobsData
  activeJobs: readonly UnifiedBackgroundJob[]
  recentJobs: readonly UnifiedBackgroundJob[]
  sections: readonly BackgroundJobCategorySection[]
  requestedConnectorJobId?: string | null
  onRequestedConnectorJobHandled?: (id: string) => void
  requestedJobKey?: string | null
  onRequestedJobHandled?: (key: string) => void
  forceExpandCategory: (id: BackgroundJobCategoryId, defaultExpanded: boolean) => void
}): {
  readonly selected: UnifiedBackgroundJob | null
  readonly openJob: (job: UnifiedBackgroundJob) => void
  readonly backToList: () => void
} {
  const {
    loaded,
    data,
    activeJobs,
    recentJobs,
    sections,
    requestedConnectorJobId,
    onRequestedConnectorJobHandled,
    requestedJobKey,
    onRequestedJobHandled,
    forceExpandCategory
  } = params
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const needsCombinedList = selectedKey !== null || Boolean(requestedJobKey)
  const all = useMemo(
    () => (needsCombinedList ? [...activeJobs, ...recentJobs] : []),
    [activeJobs, needsCombinedList, recentJobs]
  )

  useEffect(() => {
    if (!requestedConnectorJobId || !loaded) return undefined
    const targetKey = `connector:${requestedConnectorJobId}`
    const exists =
      activeJobs.some((item) => item.key === targetKey) ||
      recentJobs.some((item) => item.key === targetKey)
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      if (exists) setSelectedKey(targetKey)
      onRequestedConnectorJobHandled?.(requestedConnectorJobId)
    })
    return () => {
      cancelled = true
    }
  }, [activeJobs, loaded, onRequestedConnectorJobHandled, recentJobs, requestedConnectorJobId])

  useEffect(() => {
    if (!requestedJobKey || !loaded) return undefined
    if (requestedJobKey.startsWith('workflow:')) {
      const { target, defaultExpanded } = resolveWorkflowRequestedTarget(
        requestedJobKey.slice('workflow:'.length),
        all,
        sections
      )
      let cancelled = false
      queueMicrotask(() => {
        if (cancelled) return
        if (target) {
          forceExpandCategory('workflows', defaultExpanded)
          setSelectedKey(target.key)
        }
        onRequestedJobHandled?.(requestedJobKey)
      })
      return () => {
        cancelled = true
      }
    }
    const key = resolveRequestedBackgroundJobKey(requestedJobKey, data, recentJobs)
    if (!key) {
      onRequestedJobHandled?.(requestedJobKey)
      return undefined
    }
    const resolved = resolveSelectedBackgroundJob(key, all, data.notebookAiJobs)
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      if (resolved) setSelectedKey(key)
      onRequestedJobHandled?.(requestedJobKey)
    })
    return () => {
      cancelled = true
    }
  }, [
    all,
    data,
    forceExpandCategory,
    loaded,
    onRequestedJobHandled,
    recentJobs,
    requestedJobKey,
    sections
  ])

  const selected = resolveSelectedBackgroundJob(selectedKey, all, data.notebookAiJobs) ?? null
  const openJob = useCallback((job: UnifiedBackgroundJob): void => setSelectedKey(job.key), [])
  const backToList = useCallback((): void => setSelectedKey(null), [])
  return { selected, openJob, backToList }
}

function invokeStopBackgroundJob(item: UnifiedBackgroundJob): Promise<unknown> {
  const api = window.api
  switch (item.kind) {
    case 'agent':
      return api.stopAgentRun(item.run.agentSessionId, item.run.agentRunId)
    case 'shell':
      return api.stopShellJob(item.run.agentSessionId, item.run.jobId)
    case 'wrapper':
      return api.cancelWrapperRun(item.run.runId)
    case 'upload':
      return api.cancelRemoteProjectUpload(item.upload.id)
    case 'environment':
      return api.cancelEnvironmentBuild(item.build.envId)
    case 'connector':
      return api.cancelLocalConnectorAdd(item.setup.id)
    case 'older-kernel-wait':
      cancelOlderKernelWaitJob(item.wait.sessionId)
      return Promise.resolve()
    case 'jupyter':
    case 'notebook-ai':
    case 'plugin':
    case 'uninstall':
    case 'history':
      return Promise.resolve()
  }
}

export function useBackgroundJobActions(
  refresh: () => Promise<void>,
  setError: (error: string) => void
): {
  readonly busyKeys: ReadonlySet<string>
  readonly stopJob: (item: UnifiedBackgroundJob) => void
  readonly retryJob: (item: UnifiedBackgroundJob) => void
} {
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(EMPTY_BUSY_KEYS)

  const run = useCallback(
    async (
      item: UnifiedBackgroundJob,
      action: () => Promise<unknown>,
      failure: string
    ): Promise<void> => {
      setBusyKeys((current) => new Set(current).add(item.key))
      setError('')
      try {
        await action()
        await refresh()
      } catch (cause) {
        setError(formatUserFacingError(cause, failure))
      } finally {
        setBusyKeys((current) => {
          if (!current.has(item.key)) return current
          if (current.size === 1) return EMPTY_BUSY_KEYS
          const next = new Set(current)
          next.delete(item.key)
          return next
        })
      }
    },
    [refresh, setError]
  )

  const stopJob = useCallback(
    (item: UnifiedBackgroundJob): void => {
      void run(item, () => invokeStopBackgroundJob(item), jobsCopy.unableToStopTask)
    },
    [run]
  )

  const retryJob = useCallback(
    (item: UnifiedBackgroundJob): void => {
      if (item.kind === 'connector') {
        void run(item, () => window.api.retryLocalConnectorAdd(item.setup.id), jobsCopy.retryFailed)
      } else if (item.kind === 'upload') {
        void run(
          item,
          () => window.api.retryRemoteProjectUpload(item.upload.id),
          jobsCopy.unableToRetryUpload
        )
      }
    },
    [run]
  )

  return { busyKeys, stopJob, retryJob }
}
