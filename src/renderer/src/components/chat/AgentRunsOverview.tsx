import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import {
  Box,
  ButtonBase,
  CircularProgress,
  ClickAwayListener,
  IconButton,
  Paper,
  Popper,
  Typography
} from '@mui/material'
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { WrapperRun } from '../../../../shared/wrapperTypes'
import { PhiIcons } from '../../icons'
import { isAgentRunGoneError } from '../../lib/agentExecutionControl'
import {
  agentRunLostKey,
  agentRunOverviewLabel,
  formatAgentDuration,
  type AgentRunOverviewEntry
} from '../../lib/agentRunsOverview'
import { runProgressLabel, runStateLabel } from '../../features/wrapper/lib/wrapperView'
import { useLostAgentRunsStore } from '../../stores/lostAgentRunsStore'
import { composerPillGlassStyles, composerPopupPaperSx } from './composerControlStyles'
import { useHoverIntent } from './useHoverIntent'
import { formatUserFacingError } from '../../lib/userFacingError'
import { AgentAvatar } from '../AgentAvatar'
import { agentDisplayLabel } from '../../lib/agentAvatar'
import { useWallClockNow } from '../../lib/wallClockTicker'

const StopIcon = PhiIcons.action.stop
const AGENT_RUNS_PAPER_SX = composerPopupPaperSx({
  width: 'min(420px, calc(100cqw - 32px), calc(100vw - 32px))',
  maxHeight: '60vh',
  overflowX: 'hidden',
  overflowY: 'auto',
  borderRadius: 2
})

function errorText(error: unknown): string {
  const message = formatUserFacingError(error)
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function elapsedFromMs(startedAtMs: number, nowMs: number): number {
  return Number.isFinite(startedAtMs) ? Math.max(0, nowMs - startedAtMs) : 0
}

const AgentRunDetailLine = memo(function AgentRunDetailLine({
  startedAt,
  stepCount,
  currentStep,
  active,
  nowMs
}: {
  startedAt?: string
  stepCount: number
  currentStep?: string
  active: boolean
  nowMs?: number
}): ReactNode {
  useUiLanguage()
  const startedAtMs = useMemo(() => (startedAt ? Date.parse(startedAt) : Number.NaN), [startedAt])
  const liveNowMs = useWallClockNow(active && nowMs === undefined)
  const effectiveNowMs = nowMs ?? liveNowMs
  const detail = [
    formatAgentDuration(elapsedFromMs(startedAtMs, effectiveNowMs)),
    chatCopy.stepValue(stepCount),
    ...(currentStep ? [chatCopy.currentValue(currentStep)] : [])
  ].join(' · ')

  return (
    <Typography
      variant="caption"
      component="div"
      noWrap
      sx={{ color: 'text.secondary', fontFamily: 'var(--font-mono)' }}
    >
      {detail}
    </Typography>
  )
})

type AgentRunRowProps = {
  run: AgentRunOverviewEntry
  wrapperRun?: WrapperRun
  active?: boolean
  nowMs?: number
  onOpenSession: (id: string) => void
}

export const AgentRunRow = memo(function AgentRunRow({
  run,
  wrapperRun,
  active = false,
  nowMs,
  onOpenSession
}: AgentRunRowProps): ReactNode {
  const uiLanguage = useUiLanguage()
  const markLost = useLostAgentRunsStore((state) => state.markLost)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')

  const stop = (): void => {
    const { control } = run
    if (!control) return
    setStopping(true)
    setError('')
    window.api
      .stopAgentRun(control.agentSessionId, control.agentRunId)
      .catch((stopError: unknown) => {
        if (isAgentRunGoneError(stopError)) markLost(agentRunLostKey(control))
        else setError(errorText(stopError))
      })
      .finally(() => setStopping(false))
  }
  const wrapperDetail = run.wrapperRunId
    ? [
        uiLanguage === 'en' ? `Nextflow: ${run.wrapperRunId}` : `Nextflow：${run.wrapperRunId}`,
        ...(wrapperRun ? [runStateLabel(wrapperRun.state)] : [chatCopy.checking]),
        ...(wrapperRun ? [runProgressLabel(wrapperRun)].filter(Boolean) : [])
      ].join(' · ')
    : ''
  const displayName = agentDisplayLabel(run.agentName)

  return (
    <Box component="li" sx={{ listStyle: 'none', width: '100%', minWidth: 0 }}>
      <Box
        data-phi-agent-run-row={run.id}
        sx={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          width: '100%',
          minWidth: 0,
          overflow: 'hidden',
          borderRadius: 1,
          transition: 'background-color 120ms ease',
          '&:hover, &:focus-within': {
            bgcolor: 'action.hover',
            '& [data-phi-agent-run-stop]': {
              opacity: 1,
              pointerEvents: 'auto'
            },
            ...(run.control
              ? {
                  '& [data-phi-agent-run-trigger]': {
                    pr: 4.5
                  }
                }
              : {})
          }
        }}
      >
        <ButtonBase
          data-phi-agent-run-trigger="true"
          onClick={() => onOpenSession(run.id)}
          aria-label={chatCopy.openAgentSession(run.agentName)}
          sx={{
            width: '100%',
            maxWidth: '100%',
            minWidth: 0,
            overflow: 'hidden',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-start',
            gap: 1,
            px: 1,
            py: 0.75,
            pr: stopping && run.control ? 4.5 : 1,
            borderRadius: 1,
            textAlign: 'left',
            transition: 'padding-right 120ms ease',
            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
          }}
        >
          <AgentAvatar displayName={run.agentName} decorative />
          <Box sx={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
            <Typography
              variant="body2"
              noWrap
              data-agent-name={run.agentName}
              sx={{ fontWeight: 600, color: 'text.primary', minWidth: 0 }}
            >
              {displayName}
            </Typography>
            <AgentRunDetailLine
              startedAt={run.startedAt}
              stepCount={run.stepCount}
              currentStep={run.currentStep}
              active={active}
              nowMs={nowMs}
            />
            {wrapperDetail ? (
              <Typography
                variant="caption"
                component="div"
                noWrap
                sx={{ color: 'text.secondary', fontFamily: 'var(--font-mono)' }}
              >
                {wrapperDetail}
              </Typography>
            ) : null}
          </Box>
        </ButtonBase>
        {run.control ? (
          <IconButton
            data-phi-agent-run-stop="true"
            size="small"
            aria-label={chatCopy.stopValue(run.agentName)}
            disabled={stopping}
            onClick={stop}
            sx={{
              position: 'absolute',
              right: 6,
              top: '50%',
              transform: 'translateY(-50%)',
              width: 26,
              height: 26,
              color: 'error.main',
              opacity: stopping ? 1 : 0,
              pointerEvents: stopping ? 'auto' : 'none',
              transition: 'opacity 120ms ease, background-color 120ms ease',
              '&:hover': { bgcolor: 'action.selected' }
            }}
          >
            <StopIcon sx={{ fontSize: 14 }} />
          </IconButton>
        ) : null}
      </Box>
      {error ? (
        <Typography
          variant="caption"
          component="div"
          sx={{ px: 1, color: 'error.main', overflowWrap: 'anywhere' }}
        >
          {error}
        </Typography>
      ) : null}
    </Box>
  )
})

type AgentRunsOverviewProps = {
  runs: AgentRunOverviewEntry[]
  /** Opens the temporary conversation for this run. */
  onOpenSession: (id: string) => void
}

// Long enough that sweeping the pointer across the corner does not flash the list open, short
// enough to feel immediate. The close delay lets the pointer cross the gap to the list.
const HOVER_OPEN_DELAY_MS = 120
const HOVER_CLOSE_DELAY_MS = 220
const WRAPPER_RUN_POLL_INTERVAL_MS = 2000

export function AgentRunsPillContent({ count }: { count: number }): ReactNode {
  useUiLanguage()
  return (
    <>
      <CircularProgress
        size={12}
        thickness={5}
        color="inherit"
        aria-hidden="true"
        sx={{
          flexShrink: 0,
          color: 'primary.main',
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
        }}
      />
      <Typography variant="caption" noWrap sx={{ fontWeight: 600, lineHeight: 1.3, minWidth: 0 }}>
        {agentRunOverviewLabel(count)}
      </Typography>
    </>
  )
}

export function AgentRunsListContent({
  runs,
  open,
  onOpenSession
}: {
  runs: AgentRunOverviewEntry[]
  open: boolean
  onOpenSession: (id: string) => void
}): ReactNode {
  useUiLanguage()
  const [wrapperRuns, setWrapperRuns] = useState<ReadonlyMap<string, WrapperRun>>(() => new Map())
  // Key polling by the actual set of wrapper run IDs (not the `runs` array identity) so step
  // updates do not tear down and immediately re-fire IPC polling on every subagent tool call.
  const wrapperRunIdsKey = useMemo(() => {
    const ids = new Set<string>()
    for (const run of runs) {
      if (run.wrapperRunId) ids.add(run.wrapperRunId)
    }
    return [...ids].join('\0')
  }, [runs])

  useEffect(() => {
    if (!open || !wrapperRunIdsKey) {
      return undefined
    }
    const wrapperRunIds = wrapperRunIdsKey.split('\0')

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const poll = (): void => {
      Promise.all(
        wrapperRunIds.map(async (runId) => {
          try {
            return [runId, await window.api.getWrapperRun(runId)] as const
          } catch {
            return [runId, undefined] as const
          }
        })
      )
        .then((results) => {
          if (cancelled) return
          const next = new Map<string, WrapperRun>()
          for (const [runId, run] of results) {
            if (run) next.set(runId, run)
          }
          setWrapperRuns(next)
        })
        .finally(() => {
          if (!cancelled) timer = setTimeout(poll, WRAPPER_RUN_POLL_INTERVAL_MS)
        })
    }
    poll()

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [open, wrapperRunIdsKey])

  return (
    <Box sx={{ p: 0.75, minWidth: 0, overflow: 'hidden', textAlign: 'left' }}>
      <Box
        component="ul"
        sx={{
          m: 0,
          p: 0,
          width: '100%',
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 0.25
        }}
      >
        {runs.map((run) => (
          <AgentRunRow
            key={run.id}
            run={run}
            wrapperRun={run.wrapperRunId ? wrapperRuns.get(run.wrapperRunId) : undefined}
            active={open}
            onOpenSession={onOpenSession}
          />
        ))}
      </Box>
    </Box>
  )
}

/**
 * A small pill docked centered above the composer that says how many agents are running.
 * Resting the pointer on it (or clicking it, which keeps it open) shows a list of them above the
 * pill with what each is doing, a way to stop it, and a way to jump to its session.
 */
function AgentRunsOverview({ runs, onOpenSession }: AgentRunsOverviewProps): ReactNode {
  useUiLanguage()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [pinned, setPinned] = useState(false)
  const hover = useHoverIntent({
    openDelayMs: HOVER_OPEN_DELAY_MS,
    closeDelayMs: HOVER_CLOSE_DELAY_MS
  })
  const open = (hover.hovering || pinned) && runs.length > 0
  const { reset: resetHover } = hover

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setPinned(false)
      resetHover()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, resetHover])

  const close = useCallback((): void => {
    setPinned(false)
    resetHover()
  }, [resetHover])

  const handleOpenFromList = useCallback(
    (id: string): void => {
      close()
      onOpenSession(id)
    },
    [close, onOpenSession]
  )

  if (runs.length === 0) return null

  return (
    <ClickAwayListener onClickAway={close}>
      {/* Wraps the button and its list so a click on either is not "away". */}
      <Box sx={{ display: 'contents' }}>
        <ButtonBase
          ref={setAnchor}
          onMouseEnter={hover.onEnter}
          onMouseLeave={hover.onLeave}
          onClick={() => {
            if (runs.length === 1) {
              close()
              onOpenSession(runs[0].id)
              return
            }
            if (pinned) {
              close()
              return
            }
            setPinned(true)
          }}
          aria-haspopup="true"
          aria-expanded={open}
          aria-label={chatCopy.valueViewDetails(agentRunOverviewLabel(runs.length))}
          sx={(theme) => ({
            ...composerPillGlassStyles(theme),
            pointerEvents: 'auto',
            flexShrink: 0,
            minWidth: 0,
            maxWidth: '100%',
            overflow: 'hidden',
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            height: 28,
            px: 1.25,
            borderRadius: 14,
            color: 'text.primary',
            border: 1,
            borderColor: open ? 'primary.main' : 'divider',
            '&:hover': { borderColor: 'primary.main' },
            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
          })}
        >
          <AgentRunsPillContent count={runs.length} />
        </ButtonBase>
        {/* A Popper, not a Popover: a Popover puts a page-wide backdrop under itself, which
            would take the hover away from the button the moment it opened. Rendered in place
            (not in a portal) so the keyboard reaches the list right after the button. */}
        <Popper
          open={open}
          anchorEl={anchor}
          placement="top"
          disablePortal
          modifiers={[{ name: 'offset', options: { offset: [0, 8] } }]}
          sx={{ zIndex: 4, pointerEvents: 'auto' }}
        >
          <Paper
            elevation={0}
            onMouseEnter={hover.onEnter}
            onMouseLeave={hover.onLeave}
            sx={AGENT_RUNS_PAPER_SX}
          >
            <AgentRunsListContent runs={runs} open={open} onOpenSession={handleOpenFromList} />
          </Paper>
        </Popper>
      </Box>
    </ClickAwayListener>
  )
}

export default memo(AgentRunsOverview)
