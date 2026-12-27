import { Box, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { memo, useLayoutEffect, useRef } from 'react'

import { getUiLocale, useUiLanguage } from '../../../lib/i18n'
import { workspacePanelCardBorderColor } from '../../../lib/workspaceAtmosphere'
import { workspacePanelText } from '../../../layout'
import { scrollJupyterLogToEnd } from '../lib/jupyterLogScroll'
import type { JobActivityEntry, JobActivityEntryStatus } from '../lib/jobActivity'

const entryTimeFormatters = new Map<string, Intl.DateTimeFormat>()

function getEntryTimeFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = entryTimeFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
    entryTimeFormatters.set(locale, formatter)
  }
  return formatter
}

function formatEntryTime(at: string | undefined): string {
  if (!at) return ''
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? '' : getEntryTimeFormatter(getUiLocale()).format(date)
}

function StatusDot({ status }: { status?: JobActivityEntryStatus }): React.JSX.Element | null {
  if (!status) return null
  if (status === 'running') {
    return (
      <Box
        component="span"
        aria-hidden
        sx={{
          width: 6,
          height: 6,
          mt: '5px',
          flexShrink: 0,
          borderRadius: '50%',
          bgcolor: 'info.main',
          '@keyframes phiActivityPulse': {
            '0%, 100%': { opacity: 1 },
            '50%': { opacity: 0.3 }
          },
          animation: 'phiActivityPulse 1.4s ease-in-out infinite',
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
        }}
      />
    )
  }
  if (status === 'pending') {
    return (
      <Box
        component="span"
        aria-hidden
        sx={{
          width: 6,
          height: 6,
          mt: '5px',
          flexShrink: 0,
          borderRadius: '50%',
          border: 1.5,
          borderColor: 'text.disabled'
        }}
      />
    )
  }
  const bgcolor =
    status === 'failed' ? 'error.main' : status === 'cancelled' ? 'text.disabled' : 'success.main'
  return (
    <Box
      component="span"
      aria-hidden
      sx={{
        width: 6,
        height: 6,
        mt: '5px',
        flexShrink: 0,
        borderRadius: '50%',
        bgcolor,
        opacity: status === 'failed' ? 1 : 0.75
      }}
    />
  )
}

const ActivityEntryRow = memo(function ActivityEntryRow({
  entry
}: {
  entry: JobActivityEntry
}): React.JSX.Element {
  const stamp = formatEntryTime(entry.at)
  const isOutput = entry.kind === 'output'
  const isError = entry.kind === 'error' || entry.status === 'failed'
  const isThinking = entry.kind === 'thinking'
  const primaryTextColor = isError
    ? 'error.main'
    : isOutput || isThinking
      ? 'text.secondary'
      : 'text.primary'

  if (isOutput && !entry.label) {
    return (
      <Box
        data-phi-job-activity-kind={entry.kind}
        sx={{
          display: 'flex',
          alignItems: 'baseline',
          gap: 0.75,
          pl: 1.5,
          mb: 0.25,
          '&:last-child': { mb: 0 },
          fontFamily: 'var(--font-mono)',
          fontSize: workspacePanelText.body.fontSize,
          lineHeight: workspacePanelText.body.lineHeight,
          color: primaryTextColor,
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere'
        }}
      >
        {stamp && (
          <Box component="span" sx={{ color: 'text.disabled', flexShrink: 0, fontSize: 11 }}>
            {stamp}
          </Box>
        )}
        <Box component="span" sx={{ minWidth: 0, flex: 1 }}>
          {entry.text}
        </Box>
      </Box>
    )
  }

  const labelColor = isError
    ? 'error.main'
    : isThinking
      ? 'text.secondary'
      : entry.kind === 'step'
        ? 'text.primary'
        : 'primary.main'

  return (
    <Box
      data-phi-job-activity-kind={entry.kind}
      data-phi-job-activity-status={entry.status}
      sx={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 0.75,
        mb: 0.75,
        '&:last-child': { mb: 0 },
        minWidth: 0
      }}
    >
      <StatusDot status={entry.status} />
      <Box sx={{ minWidth: 0, flex: 1 }}>
        {(entry.label || stamp) && (
          <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0 }}>
            {entry.label ? (
              <Typography
                variant="caption"
                sx={{ ...workspacePanelText.label, color: labelColor, overflowWrap: 'anywhere' }}
              >
                {entry.label}
              </Typography>
            ) : (
              <Typography
                component="div"
                sx={{
                  ...workspacePanelText.body,
                  fontFamily: entry.mono ? 'var(--font-mono)' : undefined,
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                  color: primaryTextColor,
                  minWidth: 0,
                  flex: 1
                }}
              >
                {entry.text}
              </Typography>
            )}
            {stamp && (
              <Typography
                variant="caption"
                color="text.disabled"
                sx={{ ml: 'auto', flexShrink: 0, fontSize: 11 }}
              >
                {stamp}
              </Typography>
            )}
          </Box>
        )}
        {entry.label && entry.text && (
          <Typography
            component="div"
            sx={{
              ...workspacePanelText.body,
              mt: 0.15,
              fontFamily: entry.mono ? 'var(--font-mono)' : undefined,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              color: primaryTextColor
            }}
          >
            {entry.text}
          </Typography>
        )}
        {!entry.label && !stamp && entry.text && (
          <Typography
            component="div"
            sx={{
              ...workspacePanelText.body,
              fontFamily: entry.mono ? 'var(--font-mono)' : undefined,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              color: primaryTextColor
            }}
          >
            {entry.text}
          </Typography>
        )}
      </Box>
    </Box>
  )
})

/**
 * Unified auto-following scrollable status/step/log stream shared by all background job detail views.
 * Follows new entries while the user stays near the bottom and pauses when scrolled up.
 */
export const COMPACT_ACTIVITY_STREAM_MAX_HEIGHT = 176

function buildActivityFollowKey(entries: readonly JobActivityEntry[]): string {
  const lastEntry = entries[entries.length - 1]
  return `${entries.length}:${lastEntry?.id ?? ''}:${lastEntry?.text ?? ''}:${lastEntry?.status ?? ''}`
}

export const JobActivityStream = memo(function JobActivityStream({
  title,
  entries,
  emptyText,
  ariaLabel,
  maxHeight = 480,
  compact = false,
  viewportAttributes
}: {
  title: string
  entries: readonly JobActivityEntry[]
  emptyText: string
  ariaLabel?: string
  maxHeight?: number
  compact?: boolean
  viewportAttributes?: Record<string, string | boolean | undefined>
}): React.JSX.Element {
  useUiLanguage()
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const followRef = useRef(true)
  const followKey = buildActivityFollowKey(entries)

  useLayoutEffect(() => {
    if (followRef.current) scrollJupyterLogToEnd(viewportRef.current)
  }, [followKey])

  const flexStyle = compact ? '0 1 auto' : 1
  return (
    <Box
      data-phi-job-activity-stream="true"
      data-phi-job-activity-compact={compact ? 'true' : undefined}
      sx={{
        minWidth: 0,
        minHeight: compact ? 0 : 140,
        flex: flexStyle,
        display: 'flex',
        flexDirection: 'column'
      }}
    >
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ ...workspacePanelText.label, display: 'block', mb: 0.45, flexShrink: 0 }}
      >
        {title}
      </Typography>
      <Box
        ref={viewportRef}
        role="log"
        aria-label={ariaLabel ?? title}
        aria-live="polite"
        aria-relevant="additions text"
        onScroll={(event) => {
          const vp = event.currentTarget
          followRef.current = vp.scrollHeight - vp.scrollTop - vp.clientHeight <= 24
        }}
        {...viewportAttributes}
        sx={(theme) => ({
          minWidth: 0,
          minHeight: 0,
          maxHeight: compact ? COMPACT_ACTIVITY_STREAM_MAX_HEIGHT : maxHeight,
          flex: flexStyle,
          overflowY: 'auto',
          overflowX: 'hidden',
          px: 1.125,
          py: 0.9,
          borderRadius: 1.5,
          border: '1px solid',
          borderColor: workspacePanelCardBorderColor(theme),
          bgcolor:
            theme.palette.mode === 'dark'
              ? alpha(theme.palette.common.white, 0.028)
              : alpha(theme.palette.text.primary, 0.02),
          userSelect: 'text'
        })}
      >
        {entries.length === 0 ? (
          <Typography variant="caption" color="text.secondary" sx={workspacePanelText.body}>
            {emptyText}
          </Typography>
        ) : (
          entries.map((entry) => <ActivityEntryRow key={entry.id} entry={entry} />)
        )}
      </Box>
    </Box>
  )
})
