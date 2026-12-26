import type { BackgroundAgentJob } from '../../../../shared/backgroundJobTypes'
import { jobsCopy } from './lib/jobsCopy'
import { OverlayScroll } from '../../components/OverlayScroll'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../lib/useAnimatedList'
import { useUiLanguage } from '../../lib/i18n'
import { formatUserFacingError } from '../../lib/userFacingError'
import { Box, Typography } from '@mui/material'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { workspacePanelText } from '../../layout'
import { BackgroundJobGroup } from '../../components/BackgroundJobGroup'
import {
  isAppUpdateDownloadActive,
  requestOpenAppUpdateDialog,
  useAppUpdateDownload
} from '../../lib/appUpdateStore'
import { AppUpdateJobRow } from './components/AppUpdateJobRow'
import { CategoryGroupIcon, CategorySummaryBadges } from './components/BackgroundJobCategoryHeader'
import { BackgroundJobDetail } from './components/BackgroundJobDetail'
import { BackgroundJobRow } from './components/BackgroundJobRow'
import {
  useBackgroundJobsClockNowMs,
  useBackgroundJobsListData
} from './hooks/useBackgroundJobsData'
import type { UnifiedBackgroundJob } from './lib/backgroundJobs'
import { cancelOlderKernelWaitJob } from './lib/olderKernelWaitRunner'
import {
  backgroundJobCategoryBreakdown,
  backgroundJobCategoryTitle,
  categorizeBackgroundJobs,
  type BackgroundJobCategoryId
} from './lib/backgroundJobCategories'
import type { BackgroundJobDisplayItem } from './lib/backgroundJobGroups'
import {
  resolveRequestedBackgroundJobKey,
  resolveSelectedBackgroundJob
} from './lib/requestedBackgroundJob'

/* eslint-disable react-refresh/only-export-components -- Re-exported for job category tests and panel consumers. */
export { CategoryGroupIcon, CategorySummaryBadges }
export { LATEST_JUPYTER_JOB_KEY } from './lib/requestedBackgroundJob'
/* eslint-enable react-refresh/only-export-components */

function canRetry(item: UnifiedBackgroundJob): boolean {
  return (
    (item.kind === 'connector' && item.setup.phase === 'failed') ||
    (item.kind === 'upload' && item.upload.status === 'failed')
  )
}

function PinnedAppUpdateSlot({
  loaded,
  appUpdateActive,
  appUpdatePinned,
  row
}: {
  loaded: boolean
  appUpdateActive: boolean
  appUpdatePinned: boolean
  row: React.JSX.Element
}): React.JSX.Element | null {
  if (loaded || (!appUpdatePinned && !appUpdateActive)) return null
  return <Box sx={{ pt: 0.75, px: 0.5 }}>{row}</Box>
}

function LiveBackgroundJobDetail(
  props: Omit<React.ComponentProps<typeof BackgroundJobDetail>, 'nowMs'>
): React.JSX.Element {
  const nowMs = useBackgroundJobsClockNowMs()
  return <BackgroundJobDetail {...props} nowMs={nowMs} />
}

type BackgroundJobsPanelProps = {
  visible?: boolean
  currentSessionPath?: string | null
  onOpenSession: (path: string) => void
  onOpenAgentJobSession?: (job: BackgroundAgentJob) => void
  onOpenWrapper?: (canonicalId: string) => void
  requestedConnectorJobId?: string | null
  onRequestedConnectorJobHandled?: (id: string) => void
  /** A job key, `LATEST_JUPYTER_JOB_KEY`, or a key from `notebookAiJobRequestKey`. */
  requestedJobKey?: string | null
  onRequestedJobHandled?: (key: string) => void
  onOpenSetupAgent?: (prompt: string) => void
  onOpenSetupTerminal?: (command: string) => void
}

export const BackgroundJobsPanel = memo(function BackgroundJobsPanel({
  visible = true,
  currentSessionPath,
  onOpenSession,
  onOpenAgentJobSession,
  onOpenWrapper,
  requestedConnectorJobId,
  onRequestedConnectorJobHandled,
  requestedJobKey,
  onRequestedJobHandled,
  onOpenSetupAgent,
  onOpenSetupTerminal
}: BackgroundJobsPanelProps): React.JSX.Element {
  useUiLanguage()
  const active = visible || Boolean(requestedConnectorJobId) || Boolean(requestedJobKey)
  const { data, jobs, loaded, error, refresh, setError } = useBackgroundJobsListData(active)
  const {
    downloadState: appUpdateDownloadState,
    startDownload: retryAppUpdateDownload,
    cancelDownload: cancelAppUpdateDownload,
    installUpdate: installAppUpdate
  } = useAppUpdateDownload(active)
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set())
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [expandedOverrides, setExpandedOverrides] = useState<
    Partial<Record<BackgroundJobCategoryId, { expanded: boolean; defaultAtOverride: boolean }>>
  >({})
  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  const scrollContentRef = useRef<HTMLDivElement | null>(null)
  const all = useMemo(() => [...jobs.active, ...jobs.recent], [jobs.active, jobs.recent])
  const display = useMemo<BackgroundJobDisplayItem[]>(
    () =>
      all.map((job) => ({
        kind: 'job',
        key: job.key,
        active: job.active,
        timestamp: job.timestamp,
        job
      })),
    [all]
  )
  const appUpdateActive = isAppUpdateDownloadActive(appUpdateDownloadState)
  const appUpdatePinned =
    appUpdateDownloadState.stage === 'downloaded' || appUpdateDownloadState.stage === 'error'
  const sections = useMemo(
    () => categorizeBackgroundJobs(display, appUpdateDownloadState.stage),
    [display, appUpdateDownloadState.stage]
  )

  const selected = resolveSelectedBackgroundJob(selectedKey, all, data.notebookAiJobs)
  useAnimatedList(scrollViewportRef, {
    contentRef: scrollContentRef,
    resetKey: selected ? 'detail' : 'list',
    enabled: visible && !selected
  })

  useEffect(() => {
    if (!requestedConnectorJobId || !loaded) return
    const exists = [...jobs.active, ...jobs.recent].some(
      (item) => item.key === `connector:${requestedConnectorJobId}`
    )
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      if (exists) setSelectedKey(`connector:${requestedConnectorJobId}`)
      onRequestedConnectorJobHandled?.(requestedConnectorJobId)
    })
    return () => {
      cancelled = true
    }
  }, [jobs.active, jobs.recent, loaded, onRequestedConnectorJobHandled, requestedConnectorJobId])

  useEffect(() => {
    if (!requestedJobKey || !loaded) return
    if (requestedJobKey.startsWith('workflow:')) {
      const workflowId = requestedJobKey.slice('workflow:'.length)
      const matching = all
        .filter((job) => job.kind === 'wrapper' && job.run.workflow?.id === workflowId)
        .sort((left, right) => {
          if (left.active !== right.active) return left.active ? -1 : 1
          return right.timestamp > left.timestamp ? 1 : right.timestamp < left.timestamp ? -1 : 0
        })
      const target = matching[0]
      const workflowsDefaultExpanded =
        sections.find((section) => section.id === 'workflows')?.defaultExpanded ?? false
      let cancelled = false
      queueMicrotask(() => {
        if (cancelled) return
        if (target) {
          setExpandedOverrides((current) => ({
            ...current,
            workflows: { expanded: true, defaultAtOverride: workflowsDefaultExpanded }
          }))
          setSelectedKey(target.key)
        }
        onRequestedJobHandled?.(requestedJobKey)
      })
      return () => {
        cancelled = true
      }
    }
    const key = resolveRequestedBackgroundJobKey(requestedJobKey, data, jobs.recent)
    if (!key) return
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
  }, [all, data, jobs.recent, loaded, onRequestedJobHandled, requestedJobKey, sections])

  const run = useCallback(
    async (
      item: UnifiedBackgroundJob,
      action: () => Promise<unknown>,
      failure: string
    ): Promise<void> => {
      setBusyKeys((current) => {
        const next = new Set(current)
        next.add(item.key)
        return next
      })
      setError('')
      try {
        await action()
        await refresh()
      } catch (cause) {
        setError(formatUserFacingError(cause, failure))
      } finally {
        setBusyKeys((current) => {
          if (!current.has(item.key)) return current
          const next = new Set(current)
          next.delete(item.key)
          return next
        })
      }
    },
    [refresh]
  )

  const handleOpenJob = useCallback((job: UnifiedBackgroundJob): void => {
    setSelectedKey(job.key)
  }, [])

  const stopJob = useCallback(
    (item: UnifiedBackgroundJob): void => {
      const api = window.api
      const action = (): Promise<unknown> => {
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
      void run(item, action, jobsCopy.unableToStopTask)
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

  const handleCancelAppUpdate = useCallback(() => {
    void cancelAppUpdateDownload()
  }, [cancelAppUpdateDownload])
  const handleInstallAppUpdate = useCallback(() => {
    void installAppUpdate()
  }, [installAppUpdate])
  const handleRetryAppUpdate = useCallback(() => {
    void retryAppUpdateDownload()
  }, [retryAppUpdateDownload])

  const renderRow = (item: UnifiedBackgroundJob): React.JSX.Element => (
    <Box key={item.key} data-phi-animated-row="true">
      <BackgroundJobRow
        item={item}
        busy={busyKeys.has(item.key)}
        compact
        onOpen={handleOpenJob}
        onStop={stopJob}
        {...(canRetry(item) ? { onRetry: retryJob } : {})}
      />
    </Box>
  )

  const renderDisplayRow = (entry: BackgroundJobDisplayItem): React.JSX.Element | null =>
    entry.kind === 'job' ? renderRow(entry.job) : null

  const appUpdateRow = (
    <Box data-phi-animated-row="true">
      <AppUpdateJobRow
        downloadState={appUpdateDownloadState}
        onOpenDetails={requestOpenAppUpdateDialog}
        onCancel={handleCancelAppUpdate}
        onInstall={handleInstallAppUpdate}
        onRetry={handleRetryAppUpdate}
      />
    </Box>
  )

  let expandedSectionCount = 0
  for (const section of sections) {
    const override = expandedOverrides[section.id]
    const activeOverride =
      override && !(override.defaultAtOverride === false && section.defaultExpanded)
        ? override.expanded
        : undefined
    if (activeOverride ?? section.defaultExpanded) expandedSectionCount += 1
  }
  const groupBodyMaxHeight = expandedSectionCount <= 1 ? null : 320

  return (
    <Box
      role="region"
      aria-label={jobsCopy.backgroundJobs}
      data-phi-background-jobs-panel="true"
      sx={{
        flex: 1,
        width: '100%',
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        bgcolor: 'transparent'
      }}
    >
      {error && (
        <Typography
          variant="caption"
          color="error.main"
          sx={{ ...workspacePanelText.body, px: 1.5, mb: 0.5 }}
        >
          {error}
        </Typography>
      )}
      {selected ? (
        <LiveBackgroundJobDetail
          item={selected}
          busy={busyKeys.has(selected.key)}
          currentSessionPath={currentSessionPath}
          onBack={() => setSelectedKey(null)}
          onStop={stopJob}
          {...(canRetry(selected) ? { onRetry: retryJob } : {})}
          onOpenSession={onOpenSession}
          {...(onOpenAgentJobSession ? { onOpenAgentJobSession } : {})}
          {...(onOpenWrapper ? { onOpenWrapper } : {})}
          {...(onOpenSetupAgent ? { onOpenSetupAgent } : {})}
          {...(onOpenSetupTerminal ? { onOpenSetupTerminal } : {})}
        />
      ) : (
        <OverlayScroll
          data-phi-background-jobs-groups="true"
          data-phi-animated-list="true"
          viewportRef={scrollViewportRef}
          viewportStyle={ANIMATED_LIST_VIEWPORT_STYLE}
          sx={{ flex: 1 }}
          contentSx={{ pt: 1, pb: 1, ...ANIMATED_LIST_VIEWPORT_SX }}
        >
          <PinnedAppUpdateSlot
            loaded={loaded}
            appUpdateActive={appUpdateActive}
            appUpdatePinned={appUpdatePinned}
            row={appUpdateRow}
          />
          {!loaded && (
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{ ...workspacePanelText.body, px: 1, py: 1 }}
            >
              {jobsCopy.loadingJobs}
            </Typography>
          )}
          {loaded && sections.length === 0 && (
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{ ...workspacePanelText.body, px: 1.5, py: 1.5 }}
            >
              {jobsCopy.noBackgroundJobsYet}
            </Typography>
          )}
          {loaded && sections.length > 0 && (
            <Box
              ref={scrollContentRef}
              sx={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}
            >
              {sections.map((section, index) => {
                const override = expandedOverrides[section.id]
                const activeOverride =
                  override && !(override.defaultAtOverride === false && section.defaultExpanded)
                    ? override.expanded
                    : undefined
                const expanded = activeOverride ?? section.defaultExpanded
                return (
                  <BackgroundJobGroup
                    key={section.id}
                    id={section.id}
                    title={backgroundJobCategoryTitle(section.id)}
                    icon={<CategoryGroupIcon categoryId={section.id} />}
                    count={section.totalCount}
                    countTooltip={backgroundJobCategoryBreakdown(section)}
                    divider={index > 0}
                    expanded={expanded}
                    bodyMaxHeight={groupBodyMaxHeight}
                    summary={<CategorySummaryBadges section={section} />}
                    onToggle={() =>
                      setExpandedOverrides((current) => {
                        const currentOverride = current[section.id]
                        const currentExpanded =
                          currentOverride &&
                          !(currentOverride.defaultAtOverride === false && section.defaultExpanded)
                            ? currentOverride.expanded
                            : section.defaultExpanded
                        const nextExpanded = !currentExpanded
                        if (nextExpanded === section.defaultExpanded) {
                          if (!(section.id in current)) return current
                          const next = { ...current }
                          delete next[section.id]
                          return next
                        }
                        return {
                          ...current,
                          [section.id]: {
                            expanded: nextExpanded,
                            defaultAtOverride: section.defaultExpanded
                          }
                        }
                      })
                    }
                  >
                    {section.includeAppUpdate && appUpdateRow}
                    {section.items.length > 0 && section.items.map(renderDisplayRow)}
                  </BackgroundJobGroup>
                )
              })}
            </Box>
          )}
        </OverlayScroll>
      )}
    </Box>
  )
})
