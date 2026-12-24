import type { BackgroundAgentJob } from '../../../../shared/backgroundJobTypes'
import { jobsCopy } from './lib/jobsCopy'
import { OverlayScroll } from '../../components/OverlayScroll'
import { useUiLanguage } from '../../lib/i18n'
import { formatUserFacingError } from '../../lib/userFacingError'
import { AnimatedList, AnimatedListItem } from './components/AnimatedList'
import { Box, Tooltip, Typography } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { useEffect, useMemo, useRef, useState } from 'react'

import { PhiIcons } from '../../icons'
import { workspacePanelText } from '../../layout'
import { BackgroundJobGroup } from '../../components/BackgroundJobGroup'
import {
  isAppUpdateDownloadActive,
  requestOpenAppUpdateDialog,
  useAppUpdateDownload
} from '../../lib/appUpdateStore'
import { AppUpdateJobRow } from './components/AppUpdateJobRow'
import { BackgroundJobDetail } from './components/BackgroundJobDetail'
import { BackgroundJobRow } from './components/BackgroundJobRow'
import { useBackgroundJobsData } from './hooks/useBackgroundJobsData'
import type { UnifiedBackgroundJob } from './lib/backgroundJobs'
import { cancelOlderKernelWaitJob } from './lib/olderKernelWaitRunner'
import {
  backgroundJobCategoryBreakdown,
  backgroundJobCategoryTitle,
  categorizeBackgroundJobs,
  type BackgroundJobCategoryId,
  type BackgroundJobCategorySection
} from './lib/backgroundJobCategories'
import type { BackgroundJobDisplayItem } from './lib/backgroundJobGroups'
import {
  resolveRequestedBackgroundJobKey,
  resolveSelectedBackgroundJob
} from './lib/requestedBackgroundJob'

const ErrorBadgeIcon = PhiIcons.state.blocked

const CATEGORY_ICON_CONFIG: Record<
  BackgroundJobCategoryId,
  { Icon: typeof PhiIcons.entity.agent; lightColor: string; darkColor: string }
> = {
  subagents: { Icon: PhiIcons.entity.agent, lightColor: '#3B82F6', darkColor: '#60A5FA' },
  workflows: { Icon: PhiIcons.wrapperTier.workflow, lightColor: '#F59E0B', darkColor: '#FBBF24' },
  shell: { Icon: PhiIcons.tool.command, lightColor: '#14B8A6', darkColor: '#2DD4BF' },
  compute: { Icon: PhiIcons.nav.analysis, lightColor: '#F97316', darkColor: '#FB923C' },
  system: { Icon: PhiIcons.nav.settings, lightColor: '#8B5CF6', darkColor: '#A78BFA' }
}

export function CategoryGroupIcon({
  categoryId
}: {
  categoryId: BackgroundJobCategoryId
}): React.JSX.Element {
  const { Icon, lightColor, darkColor } = CATEGORY_ICON_CONFIG[categoryId]
  return (
    <Box
      component="span"
      aria-hidden
      data-phi-job-group-icon={categoryId}
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        const tint = isDark ? darkColor : lightColor
        return {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 28,
          height: 28,
          borderRadius: '8px',
          flexShrink: 0,
          color: tint,
          bgcolor: alpha(tint, isDark ? 0.18 : 0.11)
        }
      }}
    >
      <Icon size={15} />
    </Box>
  )
}

type StatusPillTone = 'running' | 'error'

const STATUS_PILL_BASE_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 0.35,
  height: 20,
  px: 0.6,
  borderRadius: 999,
  flexShrink: 0,
  fontSize: '0.72rem',
  fontWeight: 600,
  lineHeight: 1,
  fontVariantNumeric: 'tabular-nums'
} as const

const STATUS_PILL_ICON_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  lineHeight: 0
} as const

const STATUS_PILL_COUNT_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  lineHeight: 1,
  textBoxTrim: 'trim-both',
  textBoxEdge: 'cap alphabetic'
} as const

function statusPillColors(theme: Theme, tone: StatusPillTone): { color: string; bgcolor: string } {
  const isDark = theme.palette.mode === 'dark'
  const tintAlpha = isDark ? 0.18 : 0.11
  if (tone === 'running') {
    return {
      color: theme.palette.primary.main,
      bgcolor: alpha(theme.palette.primary.main, tintAlpha)
    }
  }
  return {
    color: theme.palette.error.main,
    bgcolor: alpha(theme.palette.error.main, tintAlpha)
  }
}

function StatusCountPill({
  tone,
  count,
  label,
  icon
}: {
  tone: StatusPillTone
  count: number
  label: string
  icon: React.ReactNode
}): React.JSX.Element {
  return (
    <Tooltip title={label} placement="top">
      <Box
        component="span"
        role="img"
        aria-label={label}
        data-phi-job-group-status={tone}
        sx={(theme) => ({
          ...STATUS_PILL_BASE_SX,
          fontFamily: theme.typography.fontFamily,
          ...(tone === 'running' ? { gap: 0.4 } : null),
          ...statusPillColors(theme, tone)
        })}
      >
        <Box component="span" aria-hidden sx={STATUS_PILL_ICON_SX}>
          {icon}
        </Box>
        <Box component="span" sx={STATUS_PILL_COUNT_SX}>
          {count}
        </Box>
      </Box>
    </Tooltip>
  )
}

export function CategorySummaryBadges({
  section
}: {
  section: BackgroundJobCategorySection
}): React.JSX.Element | null {
  useUiLanguage()
  if (section.runningCount === 0 && section.errorCount === 0) {
    return null
  }
  return (
    <Box
      sx={{
        display: 'inline-flex',
        flexWrap: 'nowrap',
        alignItems: 'center',
        justifyContent: 'flex-end',
        gap: 0.4,
        flexShrink: 0
      }}
    >
      {section.runningCount > 0 && (
        <StatusCountPill
          tone="running"
          count={section.runningCount}
          label={jobsCopy.categoryRunningCount(section.runningCount)}
          icon={
            <Box
              component="span"
              aria-hidden
              sx={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                bgcolor: 'currentColor',
                '@keyframes phiJobPulse': {
                  '0%, 100%': { opacity: 1 },
                  '50%': { opacity: 0.35 }
                },
                animation: 'phiJobPulse 1.6s ease-in-out infinite',
                '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
              }}
            />
          }
        />
      )}
      {section.errorCount > 0 && (
        <StatusCountPill
          tone="error"
          count={section.errorCount}
          label={jobsCopy.categoryFailedCount(section.errorCount)}
          icon={<ErrorBadgeIcon size={12} aria-hidden />}
        />
      )}
    </Box>
  )
}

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

export function BackgroundJobsPanel({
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
}: {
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
}): React.JSX.Element {
  useUiLanguage()
  const { data, jobs, loaded, error, nowMs, refresh, setError } = useBackgroundJobsData()
  const {
    downloadState: appUpdateDownloadState,
    startDownload: retryAppUpdateDownload,
    cancelDownload: cancelAppUpdateDownload,
    installUpdate: installAppUpdate
  } = useAppUpdateDownload()
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set())
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [expandedOverrides, setExpandedOverrides] = useState<
    Partial<Record<BackgroundJobCategoryId, boolean>>
  >({})
  const prevDefaultExpandedRef = useRef<Partial<Record<BackgroundJobCategoryId, boolean>>>({})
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

  // Clear stale manual overrides when a category disappears or transitions from idle to needing
  // attention (e.g. a new running/failed job or ready app update enters a previously collapsed group).
  useEffect(() => {
    const prevDefaults = prevDefaultExpandedRef.current
    const activeIds = new Set(sections.map((section) => section.id))
    const nextDefaults: Partial<Record<BackgroundJobCategoryId, boolean>> = {}
    const idsToClear = new Set<BackgroundJobCategoryId>()

    for (const section of sections) {
      nextDefaults[section.id] = section.defaultExpanded
      if (section.defaultExpanded && prevDefaults[section.id] === false) {
        idsToClear.add(section.id)
      }
    }
    prevDefaultExpandedRef.current = nextDefaults

    const timer = window.setTimeout(() => {
      setExpandedOverrides((current) => {
        let changed = false
        const next = { ...current }
        for (const key of Object.keys(next) as BackgroundJobCategoryId[]) {
          if (!activeIds.has(key) || idsToClear.has(key)) {
            delete next[key]
            changed = true
          }
        }
        return changed ? next : current
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [sections])
  const selected = resolveSelectedBackgroundJob(selectedKey, all, data.notebookAiJobs)

  useEffect(() => {
    if (!loaded || !selectedKey || selected) return
    const timer = window.setTimeout(() => setSelectedKey(null), 0)
    return () => window.clearTimeout(timer)
  }, [loaded, selected, selectedKey])

  useEffect(() => {
    if (!requestedConnectorJobId || !loaded) return
    const exists = [...jobs.active, ...jobs.recent].some(
      (item) => item.key === `connector:${requestedConnectorJobId}`
    )
    const timer = window.setTimeout(() => {
      if (exists) setSelectedKey(`connector:${requestedConnectorJobId}`)
      onRequestedConnectorJobHandled?.(requestedConnectorJobId)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [jobs.active, jobs.recent, loaded, onRequestedConnectorJobHandled, requestedConnectorJobId])

  useEffect(() => {
    if (!requestedJobKey || !loaded) return
    if (requestedJobKey.startsWith('workflow:')) {
      const workflowId = requestedJobKey.slice('workflow:'.length)
      const matching = all
        .filter((job) => job.kind === 'wrapper' && job.run.workflow?.id === workflowId)
        .sort((left, right) => {
          if (left.active !== right.active) return left.active ? -1 : 1
          return right.timestamp.localeCompare(left.timestamp)
        })
      const target = matching[0]
      const timer = window.setTimeout(() => {
        if (target) {
          setExpandedOverrides((current) => ({ ...current, workflows: true }))
          setSelectedKey(target.key)
        }
        onRequestedJobHandled?.(requestedJobKey)
      }, 0)
      return () => window.clearTimeout(timer)
    }
    const key = resolveRequestedBackgroundJobKey(requestedJobKey, data, jobs.recent)
    if (!key) return
    const resolved = resolveSelectedBackgroundJob(key, all, data.notebookAiJobs)
    const timer = window.setTimeout(() => {
      if (resolved) setSelectedKey(key)
      onRequestedJobHandled?.(requestedJobKey)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [all, data, jobs.recent, loaded, onRequestedJobHandled, requestedJobKey])

  const run = async (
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
  }

  const stopJob = (item: UnifiedBackgroundJob): void => {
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
  }

  const retryJob = (item: UnifiedBackgroundJob): void => {
    if (item.kind === 'connector') {
      void run(item, () => window.api.retryLocalConnectorAdd(item.setup.id), jobsCopy.retryFailed)
    } else if (item.kind === 'upload') {
      void run(
        item,
        () => window.api.retryRemoteProjectUpload(item.upload.id),
        jobsCopy.unableToRetryUpload
      )
    }
  }

  const renderRow = (item: UnifiedBackgroundJob, index: number): React.JSX.Element => (
    <AnimatedListItem key={item.key} enterDelayMs={Math.min(index, 4) * 65}>
      <BackgroundJobRow
        item={item}
        busy={busyKeys.has(item.key)}
        compact
        onOpen={(job) => setSelectedKey(job.key)}
        onStop={stopJob}
        {...(canRetry(item) ? { onRetry: retryJob } : {})}
      />
    </AnimatedListItem>
  )

  const renderDisplayRow = (
    entry: BackgroundJobDisplayItem,
    index: number
  ): React.JSX.Element | null => (entry.kind === 'job' ? renderRow(entry.job, index) : null)

  const appUpdateRow = (
    <AppUpdateJobRow
      downloadState={appUpdateDownloadState}
      onOpenDetails={requestOpenAppUpdateDialog}
      onCancel={() => void cancelAppUpdateDownload()}
      onInstall={() => void installAppUpdate()}
      onRetry={() => void retryAppUpdateDownload()}
    />
  )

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
        bgcolor: 'background.paper'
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
        <BackgroundJobDetail
          item={selected}
          nowMs={nowMs}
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
          {loaded &&
            sections.length > 0 &&
            (() => {
              const expandedSectionCount = sections.reduce(
                (total, section) =>
                  total + ((expandedOverrides[section.id] ?? section.defaultExpanded) ? 1 : 0),
                0
              )
              const groupBodyMaxHeight = expandedSectionCount <= 1 ? null : 320
              return (
                <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                  {sections.map((section, index) => {
                    const expanded = expandedOverrides[section.id] ?? section.defaultExpanded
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
                            const nextExpanded = !(current[section.id] ?? section.defaultExpanded)
                            if (nextExpanded === section.defaultExpanded) {
                              if (!(section.id in current)) return current
                              const next = { ...current }
                              delete next[section.id]
                              return next
                            }
                            return { ...current, [section.id]: nextExpanded }
                          })
                        }
                      >
                        {section.includeAppUpdate && appUpdateRow}
                        {section.items.length > 0 && (
                          <AnimatedList animateInitial>
                            {section.items.map(renderDisplayRow)}
                          </AnimatedList>
                        )}
                      </BackgroundJobGroup>
                    )
                  })}
                </Box>
              )
            })()}
        </OverlayScroll>
      )}
    </Box>
  )
}
