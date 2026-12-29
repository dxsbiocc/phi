import type { BackgroundAgentJob } from '../../../../shared/backgroundJobTypes'
import { jobsCopy } from './lib/jobsCopy'
import { OverlayScroll } from '../../components/OverlayScroll'
import { useUiLanguage } from '../../lib/i18n'
import { Box, Typography } from '@mui/material'
import { memo, useCallback, useMemo, useRef } from 'react'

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
import {
  filterSectionBusyKeys,
  useBackgroundJobActions,
  useBackgroundJobCategoryExpansion,
  useBackgroundJobSelection
} from './hooks/useBackgroundJobsPanelState'
import type { UnifiedBackgroundJob } from './lib/backgroundJobs'
import {
  backgroundJobCategoryBreakdown,
  backgroundJobCategoryTitle,
  categorizeLiveAndRecentJobs,
  type BackgroundJobCategoryId,
  type BackgroundJobCategorySection
} from './lib/backgroundJobCategories'
import {
  computeBackgroundJobGroupMaxHeights,
  useBackgroundJobViewportHeight
} from './lib/backgroundJobGroupHeights'

export { CategoryGroupIcon, CategorySummaryBadges }
export { LATEST_JUPYTER_JOB_KEY } from './lib/requestedBackgroundJob'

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

const BackgroundJobCategorySectionView = memo(function BackgroundJobCategorySectionView({
  section,
  divider,
  expanded,
  bodyMaxHeight,
  animatedListDisabled,
  sectionBusyKeys,
  appUpdateRow,
  onToggleCategory,
  onOpenJob,
  onStopJob,
  onRetryJob
}: {
  section: BackgroundJobCategorySection
  divider: boolean
  expanded: boolean
  bodyMaxHeight: number
  animatedListDisabled: boolean
  sectionBusyKeys: ReadonlySet<string>
  appUpdateRow: React.JSX.Element | null
  onToggleCategory: (id: BackgroundJobCategoryId, defaultExpanded: boolean) => void
  onOpenJob: (job: UnifiedBackgroundJob) => void
  onStopJob: (job: UnifiedBackgroundJob) => void
  onRetryJob: (job: UnifiedBackgroundJob) => void
}): React.JSX.Element {
  useUiLanguage()
  const handleToggle = useCallback((): void => {
    onToggleCategory(section.id, section.defaultExpanded)
  }, [onToggleCategory, section.defaultExpanded, section.id])
  const headerIcon = useMemo(() => <CategoryGroupIcon categoryId={section.id} />, [section.id])
  const headerSummary = useMemo(() => <CategorySummaryBadges section={section} />, [section])
  const jobRows = useMemo(
    () =>
      section.items.length > 0
        ? section.items.map((entry) =>
            entry.kind === 'job' ? (
              <Box key={entry.job.key} data-phi-animated-row="true">
                <BackgroundJobRow
                  item={entry.job}
                  busy={sectionBusyKeys.size > 0 && sectionBusyKeys.has(entry.job.key)}
                  compact
                  onOpen={onOpenJob}
                  onStop={onStopJob}
                  {...(canRetry(entry.job) ? { onRetry: onRetryJob } : {})}
                />
              </Box>
            ) : null
          )
        : null,
    [onOpenJob, onRetryJob, onStopJob, section.items, sectionBusyKeys]
  )

  return (
    <BackgroundJobGroup
      id={section.id}
      title={backgroundJobCategoryTitle(section.id)}
      icon={headerIcon}
      count={section.totalCount}
      countTooltip={backgroundJobCategoryBreakdown(section)}
      divider={divider}
      expanded={expanded}
      bodyMaxHeight={bodyMaxHeight}
      animatedList
      animatedListDisabled={animatedListDisabled}
      summary={headerSummary}
      onToggle={handleToggle}
    >
      {section.includeAppUpdate && appUpdateRow}
      {jobRows}
    </BackgroundJobGroup>
  )
})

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

  const appUpdateActive = isAppUpdateDownloadActive(appUpdateDownloadState)
  const appUpdatePinned =
    appUpdateDownloadState.stage === 'downloaded' || appUpdateDownloadState.stage === 'error'
  const sections = useMemo(
    () => categorizeLiveAndRecentJobs(jobs.active, jobs.recent, appUpdateDownloadState.stage),
    [jobs.active, jobs.recent, appUpdateDownloadState.stage]
  )

  const { expandedById, toggleCategory, forceExpandCategory } =
    useBackgroundJobCategoryExpansion(sections)
  const { selected, openJob, backToList } = useBackgroundJobSelection({
    loaded,
    data,
    activeJobs: jobs.active,
    recentJobs: jobs.recent,
    sections,
    requestedConnectorJobId,
    onRequestedConnectorJobHandled,
    requestedJobKey,
    onRequestedJobHandled,
    forceExpandCategory
  })
  const { busyKeys, stopJob, retryJob } = useBackgroundJobActions(refresh, setError)

  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  const listViewActive = visible && !selected
  const viewportHeight = useBackgroundJobViewportHeight(scrollViewportRef, listViewActive)

  const handleCancelAppUpdate = useCallback(() => {
    void cancelAppUpdateDownload()
  }, [cancelAppUpdateDownload])
  const handleInstallAppUpdate = useCallback(() => {
    void installAppUpdate()
  }, [installAppUpdate])
  const handleRetryAppUpdate = useCallback(() => {
    void retryAppUpdateDownload()
  }, [retryAppUpdateDownload])

  const appUpdateRow = useMemo(
    () => (
      <Box data-phi-animated-row="true">
        <AppUpdateJobRow
          downloadState={appUpdateDownloadState}
          onOpenDetails={requestOpenAppUpdateDialog}
          onCancel={handleCancelAppUpdate}
          onInstall={handleInstallAppUpdate}
          onRetry={handleRetryAppUpdate}
        />
      </Box>
    ),
    [appUpdateDownloadState, handleCancelAppUpdate, handleInstallAppUpdate, handleRetryAppUpdate]
  )

  const groupMaxHeights = useMemo(
    () => computeBackgroundJobGroupMaxHeights(sections, expandedById, viewportHeight),
    [expandedById, sections, viewportHeight]
  )

  const busyKeysBySectionId = useMemo(() => {
    const map = new Map<BackgroundJobCategoryId, ReadonlySet<string>>()
    for (const section of sections) {
      map.set(section.id, filterSectionBusyKeys(section, busyKeys))
    }
    return map
  }, [busyKeys, sections])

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
          busy={busyKeys.size > 0 && busyKeys.has(selected.key)}
          currentSessionPath={currentSessionPath}
          onBack={backToList}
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
          viewportRef={scrollViewportRef}
          sx={{ flex: 1 }}
          contentSx={{ pt: 1, pb: 1 }}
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
            <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
              {sections.map((section, index) => (
                <BackgroundJobCategorySectionView
                  key={section.id}
                  section={section}
                  divider={index > 0}
                  expanded={Boolean(expandedById[section.id])}
                  bodyMaxHeight={groupMaxHeights[section.id]}
                  animatedListDisabled={!listViewActive}
                  sectionBusyKeys={busyKeysBySectionId.get(section.id) ?? busyKeys}
                  appUpdateRow={section.includeAppUpdate ? appUpdateRow : null}
                  onToggleCategory={toggleCategory}
                  onOpenJob={openJob}
                  onStopJob={stopJob}
                  onRetryJob={retryJob}
                />
              ))}
            </Box>
          )}
        </OverlayScroll>
      )}
    </Box>
  )
})
