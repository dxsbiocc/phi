import { jobsCopy } from '../lib/jobsCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { alpha, Box, IconButton, LinearProgress, Stack, Tooltip, Typography } from '@mui/material'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { BackgroundAgentJob } from '../../../../../shared/backgroundJobTypes'
import { PhiIcons } from '../../../icons'
import { workspacePanelText } from '../../../layout'
import type { UnifiedBackgroundJob } from '../lib/backgroundJobs'
import { backgroundJobVisualState } from '../lib/backgroundJobCategories'
import {
  canStopJob,
  jobDetailFields,
  jobOperation,
  jobPercent,
  jobStatus,
  jobTitle,
  stopTooltip,
  JOB_TONE_COLOR
} from '../lib/backgroundJobLabels'
import { jobActivityEntries, jobActivityFallbackText, jobActivityHeading } from '../lib/jobActivity'
import { buildConnectorJobDetailText } from '../lib/connectorJobDetails'
import { ConnectorJobDetailBody } from './ConnectorJobDetailDialog'
import { JobActivityStream } from './JobActivityStream'
import { JobDetailField } from './JobDetailField'
import { JobStateIcon } from './BackgroundJobRow'
import { NotebookJobPreview } from './NotebookJobPreview'

/** The detail page stands alone, so its heading names the operation too: "安装插件 · Visualization". */
function detailHeading(item: UnifiedBackgroundJob): string {
  if (item.kind === 'shell' || (item.kind === 'history' && item.snapshot.sourceKind === 'shell')) {
    return jobTitle(item)
  }
  return `${jobOperation(item)} · ${jobTitle(item)}`
}

function detailText(item: UnifiedBackgroundJob, nowMs: number): string {
  if (item.kind === 'connector') return buildConnectorJobDetailText(item.setup, nowMs)
  const status = jobStatus(item).label
  const lines = [
    detailHeading(item),
    `${jobsCopy.status}：${status}`,
    ...jobDetailFields(item, nowMs).map((field) => `${field.label}：${field.value}`)
  ]
  const activity = jobActivityEntries(item)
  if (activity.length > 0) {
    lines.push(
      '',
      item.kind === 'jupyter' ? jobsCopy.startupLog2 : jobsCopy.runActivity,
      ...activity.map((entry) => {
        const prefix = entry.at ? `${entry.at} ` : ''
        const tag = entry.label ? `[${entry.label}] ` : ''
        return `${prefix}${tag}${entry.text ?? ''}`.trimEnd()
      })
    )
  }
  return lines.join('\n')
}

function isConversationFieldLabel(label: string): boolean {
  return label === jobsCopy.conversation || label === 'Conversation' || label === '对话'
}

/** A job's full detail, shown in place of the list so the main view stays where it was. */
export function BackgroundJobDetail({
  item,
  nowMs,
  busy,
  currentSessionPath,
  onBack,
  onStop,
  onRetry,
  onOpenSession,
  onOpenAgentJobSession,
  onOpenWrapper,
  onOpenSetupAgent,
  onOpenSetupTerminal
}: {
  item: UnifiedBackgroundJob
  nowMs: number
  busy: boolean
  currentSessionPath?: string | null
  onBack: () => void
  onStop: (item: UnifiedBackgroundJob) => void
  onRetry?: (item: UnifiedBackgroundJob) => void
  onOpenSession: (path: string) => void
  onOpenAgentJobSession?: (job: BackgroundAgentJob) => void
  onOpenWrapper?: (canonicalId: string) => void
  onOpenSetupAgent?: (prompt: string) => void
  onOpenSetupTerminal?: (command: string) => void
}): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copied = copiedKey === item.key
  const copiedTimerRef = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    },
    []
  )
  const status = jobStatus(item)
  const visualState = backgroundJobVisualState(item)
  const statusColor = visualState === 'running' ? 'primary.main' : JOB_TONE_COLOR[status.tone]
  const canStop = canStopJob(item)
  const canRetryJob = Boolean(onRetry && item.kind !== 'connector' && item.kind !== 'history')
  const title = detailHeading(item)
  const percent = jobPercent(item)

  const sessionPath =
    item.kind === 'agent' || item.kind === 'shell' || item.kind === 'wrapper'
      ? item.run.sessionPath
      : item.kind === 'history'
        ? item.snapshot.sessionPath
        : undefined
  const isCurrentConversation = Boolean(
    sessionPath && currentSessionPath && sessionPath === currentSessionPath
  )
  const canOpenConversation = Boolean(sessionPath && !isCurrentConversation)
  const canOpenAgentSession = Boolean(
    item.kind === 'agent' && onOpenAgentJobSession && item.run.historyAvailable !== false
  )
  const openAgentSessionLabel =
    item.kind === 'agent' && item.run.agentName === 'PlanStep'
      ? jobsCopy.openStepSession
      : jobsCopy.openAgentSession

  const wrapperId =
    item.kind === 'wrapper'
      ? item.run.wrapper.canonicalId
      : item.kind === 'history'
        ? item.snapshot.wrapperId
        : undefined
  const canOpenWrapperTarget = Boolean(wrapperId && onOpenWrapper)

  const fields = item.kind === 'connector' ? [] : jobDetailFields(item, nowMs)
  const hasInlineConversationField = fields.some((field) => isConversationFieldLabel(field.label))
  const hasInlineWrapperField = fields.some((field) => field.label === 'Wrapper')

  const showHeaderConversationAction = canOpenConversation && !hasInlineConversationField
  const showHeaderWrapperAction = canOpenWrapperTarget && !hasInlineWrapperField

  const activityEntries = useMemo(() => {
    void uiLanguage
    return item.kind === 'connector' ? [] : jobActivityEntries(item)
  }, [item, uiLanguage])
  const activityViewportAttrs = useMemo(
    () =>
      item.kind === 'jupyter'
        ? { 'data-phi-jupyter-start-log': true }
        : item.kind === 'notebook-ai'
          ? { 'data-phi-notebook-job-activity': true }
          : undefined,
    [item.kind]
  )

  const copy = async (): Promise<void> => {
    const targetKey = item.key
    await navigator.clipboard.writeText(detailText(item, nowMs))
    setCopiedKey(targetKey)
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null
      setCopiedKey((current) => (current === targetKey ? null : current))
    }, 1200)
  }

  return (
    <Box
      data-phi-background-job-detail={item.key}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
        minHeight: 0,
        flex: 1,
        p: 1.25
      }}
    >
      {/* Unified icon-first header: back + status icon on left, all object actions on right */}
      <Stack
        direction="row"
        spacing={0.5}
        sx={{ alignItems: 'center', mb: 0.75, minWidth: 0, flexShrink: 0 }}
      >
        <Tooltip title={jobsCopy.backToJobList}>
          <IconButton
            size="small"
            onClick={onBack}
            aria-label={jobsCopy.backToJobList}
            sx={{ p: 0.4, ml: -0.4, flexShrink: 0 }}
          >
            <PhiIcons.action.arrowLeft size={16} aria-hidden />
          </IconButton>
        </Tooltip>
        <Tooltip title={status.label}>
          <Box
            component="span"
            role="img"
            aria-label={status.label}
            data-phi-job-detail-status={visualState}
            sx={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: statusColor,
              flexShrink: 0,
              px: 0.25
            }}
          >
            <JobStateIcon state={visualState} />
          </Box>
        </Tooltip>

        <Box sx={{ flex: 1, minWidth: 0 }} />

        {item.kind === 'agent' && canOpenAgentSession && onOpenAgentJobSession && (
          <Tooltip title={openAgentSessionLabel}>
            <IconButton
              size="small"
              aria-label={openAgentSessionLabel}
              onClick={() => onOpenAgentJobSession(item.run)}
              sx={(theme) => ({
                p: 0.45,
                color: 'primary.main',
                bgcolor: alpha(theme.palette.primary.main, 0.1),
                '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.18) }
              })}
            >
              <PhiIcons.tool.command size={15} aria-hidden />
            </IconButton>
          </Tooltip>
        )}

        {showHeaderConversationAction && sessionPath && (
          <Tooltip title={jobsCopy.openConversation}>
            <IconButton
              size="small"
              aria-label={jobsCopy.openConversation}
              onClick={() => onOpenSession(sessionPath)}
              sx={{ p: 0.45 }}
            >
              <PhiIcons.nav.chat size={15} aria-hidden />
            </IconButton>
          </Tooltip>
        )}

        {showHeaderWrapperAction && wrapperId && onOpenWrapper && (
          <Tooltip title={jobsCopy.openWrapper}>
            <IconButton
              size="small"
              aria-label={jobsCopy.openWrapper}
              onClick={() => onOpenWrapper(wrapperId)}
              sx={{ p: 0.45 }}
            >
              <PhiIcons.entity.wrapper size={15} aria-hidden />
            </IconButton>
          </Tooltip>
        )}

        {canRetryJob && onRetry && (
          <Tooltip title={jobsCopy.retry}>
            <span>
              <IconButton
                size="small"
                aria-label={jobsCopy.retry}
                disabled={busy}
                onClick={() => onRetry(item)}
                sx={{ p: 0.45 }}
              >
                <PhiIcons.action.refresh size={15} aria-hidden />
              </IconButton>
            </span>
          </Tooltip>
        )}

        {canStop && (
          <Tooltip title={stopTooltip(item)}>
            <span>
              <IconButton
                size="small"
                aria-label={stopTooltip(item)}
                color="error"
                disabled={busy}
                onClick={() => onStop(item)}
                sx={(theme) => ({
                  p: 0.45,
                  '&:hover': { bgcolor: alpha(theme.palette.error.main, 0.1) }
                })}
              >
                <PhiIcons.action.stop size={15} aria-hidden />
              </IconButton>
            </span>
          </Tooltip>
        )}

        <Tooltip title={copied ? jobsCopy.copied : jobsCopy.copyDetails}>
          <IconButton
            size="small"
            aria-label={copied ? jobsCopy.copied : jobsCopy.copyDetails}
            onClick={() => void copy().catch(() => undefined)}
            sx={{ p: 0.45 }}
          >
            {copied ? (
              <PhiIcons.state.check size={15} aria-hidden />
            ) : (
              <PhiIcons.action.copy size={15} aria-hidden />
            )}
          </IconButton>
        </Tooltip>
      </Stack>

      <Typography
        variant="subtitle2"
        sx={{ ...workspacePanelText.heading, overflowWrap: 'anywhere', mb: 0.75, flexShrink: 0 }}
      >
        {title}
      </Typography>

      {(item.kind === 'environment' || item.kind === 'upload' || item.kind === 'plugin') &&
        item.active && (
          <LinearProgress
            variant={percent === undefined ? 'indeterminate' : 'determinate'}
            value={percent ?? 0}
            aria-label={
              item.kind === 'upload'
                ? jobsCopy.fileUploadProgress
                : item.kind === 'plugin'
                  ? jobsCopy.pluginInstallProgress
                  : jobsCopy.environmentBuildProgress
            }
            sx={{ mb: 1, height: 2, borderRadius: 1, flexShrink: 0 }}
          />
        )}

      {item.kind === 'connector' ? (
        <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
          <ConnectorJobDetailBody
            setup={item.setup}
            nowMs={nowMs}
            retrying={busy}
            onRetry={() => onRetry?.(item)}
            onOpenSetupAgent={onOpenSetupAgent}
            onCopySetupCommand={(command) => {
              void navigator.clipboard.writeText(command).catch(() => undefined)
            }}
            onOpenSetupTerminal={onOpenSetupTerminal}
          />
        </Box>
      ) : (
        <Box
          sx={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 1
          }}
        >
          {fields.length > 0 && (
            <Stack
              spacing={0.5}
              sx={{
                flexShrink: 0,
                maxHeight: '42%',
                overflowY: 'auto',
                overflowX: 'hidden',
                pb: 0.75,
                borderBottom: 1,
                borderColor: 'divider'
              }}
            >
              {fields.map((field, index) => {
                const fieldKey = `${field.label}:${index}`
                if (
                  item.kind === 'notebook-ai' &&
                  field.label === jobsCopy.generatedContentPreview
                ) {
                  return <NotebookJobPreview key={fieldKey} job={item.job} />
                }
                const isConv = isConversationFieldLabel(field.label)
                const isWrap = field.label === 'Wrapper'
                return (
                  <JobDetailField
                    key={fieldKey}
                    {...field}
                    actionLabel={
                      isConv && canOpenConversation
                        ? jobsCopy.openConversation
                        : isWrap && canOpenWrapperTarget
                          ? jobsCopy.openWrapper
                          : undefined
                    }
                    onAction={
                      isConv && canOpenConversation && sessionPath
                        ? () => onOpenSession(sessionPath)
                        : isWrap && canOpenWrapperTarget && wrapperId && onOpenWrapper
                          ? () => onOpenWrapper(wrapperId)
                          : undefined
                    }
                  />
                )
              })}
            </Stack>
          )}

          <JobActivityStream
            key={item.key}
            title={jobActivityHeading(item)}
            entries={activityEntries}
            emptyText={jobActivityFallbackText(item)}
            compact={item.kind === 'shell' || item.kind === 'wrapper'}
            ariaLabel={
              item.kind === 'notebook-ai' ? jobsCopy.notebookAIActivity : jobActivityHeading(item)
            }
            viewportAttributes={activityViewportAttrs}
          />
        </Box>
      )}
    </Box>
  )
}
