import { Box, Stack, Typography } from '@mui/material'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type {
  PlanRunState,
  PlanRunTimelineSnapshot,
  PlanRunTimelineStepSnapshot,
  PlanStepStatus
} from '../../../../../shared/planRunTypes'
import { LabeledIconButton } from '../../../components/LabeledIconButton'
import MarkdownContent from '../../../components/MarkdownContent'
import { PhiProtocolBlock } from '../../../components/chat/PhiProtocolBlock'
import { splitPhiProtocolSegments } from '../../../lib/phiProtocolTags'
import { PhiIcons } from '../../../icons'
import { formatAgentDuration } from '../../../lib/agentRunsOverview'
import { useUiLanguage } from '../../../lib/i18n'
import { useWallClockNow, type WallClockTicker } from '../../../lib/wallClockTicker'
import { planCopy } from '../lib/planCopy'
import {
  canOpenPlanStepSession,
  isLegacyPlanRun,
  isPlanStepExpandable,
  planStepActions,
  planStepDurationMs
} from '../lib/planRunView'
import { legacyPlanStepCapabilities } from '../lib/planReview'
import { PlanFailureActions } from './PlanFailureActions'
import { PlanStepAgentBadge } from './PlanStepAgentBadge'
import { PlanTimelineStep, type PlanTimelineTone } from './PlanTimeline'

type PlanStepRowProps = {
  run: PlanRunTimelineSnapshot
  step: PlanRunTimelineStepSnapshot
  index: number
  details: PlanRunState | null
  disabled: boolean
  cwd: string
  loadDetails: (runId: string, updatedAt: string) => Promise<PlanRunState | null>
  onRetry: (step: PlanRunTimelineStepSnapshot) => void
  onSkip: (stepId: string) => void
  onReplan?: () => void
  onOpenStepSession?: (step: PlanRunTimelineStepSnapshot) => void
  isLast?: boolean
}

function stepTone(status: PlanStepStatus): PlanTimelineTone {
  if (status === 'done') return 'success'
  if (status === 'running' || status === 'launching') return 'active'
  if (status === 'interrupted') return 'warning'
  if (status === 'failed' || status === 'unknown') return 'error'
  if (status === 'cancelled' || status === 'skipped') return 'neutral'
  return 'pending'
}

export function StepHeader({
  step,
  ticker
}: {
  step: PlanRunTimelineStepSnapshot
  ticker?: WallClockTicker
}): React.JSX.Element {
  const nowMs = useWallClockNow(step.status === 'running' || step.status === 'launching', ticker)
  const duration = planStepDurationMs(step, nowMs)
  const durationLabel = duration !== null ? formatAgentDuration(duration) : ''
  const attemptsLabel = step.attempts > 1 ? planCopy.attempts(step.attempts) : ''
  return (
    <Stack
      direction="row"
      sx={{ alignItems: 'center', flex: 'none', gap: 1, position: 'relative' }}
    >
      {attemptsLabel ? (
        <Typography
          variant="caption"
          sx={{ position: 'absolute', right: '100%', mr: 1, whiteSpace: 'nowrap' }}
        >
          {attemptsLabel}
        </Typography>
      ) : null}
      <Typography
        variant="caption"
        component="span"
        sx={{
          display: 'block',
          // A minimum keeps short durations aligned; longer ones ("4 分钟 20 秒") grow leftwards
          // instead of overflowing onto the expand toggle.
          minWidth: '4.75em',
          flex: 'none',
          textAlign: 'right',
          whiteSpace: 'nowrap',
          fontVariantNumeric: 'tabular-nums',
          color: 'text.secondary'
        }}
      >
        {durationLabel}
      </Typography>
    </Stack>
  )
}

const safeMemo: typeof memo =
  typeof memo === 'function' ? memo : (component) => component as unknown as ReturnType<typeof memo>

const MemoStepHeader = safeMemo(StepHeader)

function stepMarker(status: PlanStepStatus): React.JSX.Element | undefined {
  const icon =
    status === 'failed'
      ? PhiIcons.state.failed
      : status === 'launching'
        ? PhiIcons.state.launching
        : status === 'skipped'
          ? PhiIcons.state.skipped
          : status === 'cancelled'
            ? PhiIcons.state.cancelled
            : status === 'unknown'
              ? PhiIcons.state.unverified
              : undefined
  if (!icon) return undefined
  const Icon = icon
  return <Icon size={14} aria-hidden />
}

const StepReport = safeMemo(function StepReport({
  step,
  details,
  loading,
  cwd
}: {
  step: PlanRunTimelineStepSnapshot
  details: PlanRunState | null
  loading: boolean
  cwd: string
}): React.JSX.Element {
  const full = details?.steps[step.id]
  const report = full?.report?.text
  const error = full?.error ?? step.error
  const reportSegments = useMemo(
    () => (report ? splitPhiProtocolSegments(report, { settled: true }) : []),
    [report]
  )
  if (step.status === 'unknown') {
    return (
      <Typography variant="body2" color="warning.main">
        {planCopy.unknownStepExplanation}
      </Typography>
    )
  }
  const missing =
    step.missingInputs.length > 0 ? (
      <Typography variant="body2" color="warning.main">
        {planCopy.missingInputs(step.missingInputs.join(planCopy.listSeparator))}
      </Typography>
    ) : null
  const body = loading ? (
    <Typography variant="body2">{planCopy.loading}</Typography>
  ) : reportSegments.length > 0 ? (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      {reportSegments.map((segment, idx) =>
        segment.kind === 'protocol' ? (
          <PhiProtocolBlock
            key={`protocol-${segment.tag}-${idx}`}
            tag={segment.tag}
            body={segment.body}
            attributes={segment.attributes}
          />
        ) : (
          <MarkdownContent key={`md-${idx}`} text={segment.text} cwd={cwd} />
        )
      )}
    </Box>
  ) : error ? (
    <Typography variant="body2" color="error.main" sx={{ whiteSpace: 'pre-wrap' }}>
      {error}
    </Typography>
  ) : null
  if (body || missing)
    return (
      <>
        {body}
        {missing}
      </>
    )
  return (
    <Typography variant="body2" color="text.secondary">
      {planCopy.report}: —
    </Typography>
  )
})

const StepActions = safeMemo(function StepActions({
  visible,
  disabled,
  onRetry,
  onSkip,
  onReplan
}: Pick<PlanStepRowProps, 'disabled' | 'onReplan'> & {
  visible: boolean
  onRetry: () => void
  onSkip: () => void
}): React.JSX.Element | null {
  if (!visible) return null
  return (
    <PlanFailureActions disabled={disabled} onRetry={onRetry} onSkip={onSkip} onReplan={onReplan} />
  )
})

/** The step a run is paused on (failed, needs input, interrupted), not a user pause. */
function blocksRun(run: PlanRunTimelineSnapshot, stepId: string): boolean {
  return run.pause !== undefined && run.pause.reason !== 'user' && run.pause.stepId === stepId
}

function usePlanStepExpansion({
  run,
  step,
  expandable,
  details,
  loadDetails,
  rowRef
}: {
  run: PlanRunTimelineSnapshot
  step: PlanRunTimelineStepSnapshot
  expandable: boolean
  details: PlanRunState | null
  loadDetails: PlanStepRowProps['loadDetails']
  rowRef: React.RefObject<HTMLDivElement | null>
}): {
  expanded: boolean
  loading: boolean
  toggleNext: () => void
} {
  // The step that stopped the run opens on its own, so its error and actions are in view;
  // each new problem (another attempt) opens it again even if the user had closed it.
  const blocking = expandable && blocksRun(run, step.id)
  const focusKey = blocking ? `${run.pause?.reason}:${step.attempts}` : 'idle'
  const [state, setState] = useState({ key: focusKey, expanded: blocking })
  const expanded = expandable && (state.key === focusKey ? state.expanded : blocking)
  const requestKey = `${run.id}:${run.updatedAt}`
  const [settledKey, setSettledKey] = useState<string | null>(null)
  const hasCurrentDetails = details !== null && details.updatedAt >= run.updatedAt
  useEffect(() => {
    if (!blocking) return undefined
    // Wait for the opened details to take their height, or the actions stay below the fold.
    const frame = requestAnimationFrame(() =>
      rowRef.current?.scrollIntoView?.({ block: 'nearest' })
    )
    return () => cancelAnimationFrame(frame)
  }, [blocking, focusKey, rowRef])
  useEffect(() => {
    if (!expanded || step.status === 'unknown' || hasCurrentDetails) return undefined
    let active = true
    void loadDetails(run.id, run.updatedAt).finally(() => {
      if (active) setSettledKey(requestKey)
    })
    return () => {
      active = false
    }
  }, [expanded, hasCurrentDetails, loadDetails, requestKey, run.id, run.updatedAt, step.status])
  const loading = expanded && !hasCurrentDetails && settledKey !== requestKey
  const toggleNext = useCallback(() => {
    if (!expandable) return
    setState((prev) => {
      const currentExpanded = prev.key === focusKey ? prev.expanded : blocking
      return { key: focusKey, expanded: !currentExpanded }
    })
  }, [blocking, expandable, focusKey])
  return {
    expanded,
    loading,
    toggleNext
  }
}

const REPORT_SCROLL_SX = {
  minWidth: 0,
  maxWidth: '100%',
  maxHeight: 'min(20vh, 180px)',
  overflow: 'auto'
} as const

function StepOpenSessionButton({
  step,
  onOpenStepSession
}: {
  step: PlanRunTimelineStepSnapshot
  onOpenStepSession?: (step: PlanRunTimelineStepSnapshot) => void
}): React.JSX.Element | undefined {
  if (!onOpenStepSession || !canOpenPlanStepSession(step)) return undefined
  return (
    <LabeledIconButton
      label={planCopy.openStepSession}
      size="small"
      data-phi-open-step-session={step.id}
      onClick={() => onOpenStepSession(step)}
      sx={{ width: 24, height: 24, color: 'text.secondary' }}
    >
      <PhiIcons.action.openDefault size={14} aria-hidden />
    </LabeledIconButton>
  )
}

export const PlanStepRow = safeMemo(function PlanStepRow({
  run,
  step,
  index,
  details,
  disabled,
  cwd,
  loadDetails,
  onRetry,
  onSkip,
  onReplan,
  onOpenStepSession,
  isLast = false
}: PlanStepRowProps): React.JSX.Element {
  useUiLanguage()
  const rowRef = useRef<HTMLDivElement | null>(null)
  const expandable = isPlanStepExpandable(run, step)
  const expansion = usePlanStepExpansion({ run, step, expandable, details, loadDetails, rowRef })
  const actions = planStepActions(run, step.id)
  const tone = stepTone(step.status)
  const handleRetry = useCallback(() => onRetry(step), [onRetry, step])
  const handleSkip = useCallback(() => onSkip(step.id), [onSkip, step.id])
  return (
    <Box ref={rowRef}>
      <PlanTimelineStep
        isLast={isLast}
        tone={tone}
        index={index}
        dimmed={tone === 'pending'}
        icon={stepMarker(step.status)}
        iconLabel={planCopy.stepStatus(step.status)}
        mark={step.status}
        title={`${index + 1}. ${step.title}`}
        titleEnd={step.agent ? <PlanStepAgentBadge agent={step.agent} /> : undefined}
        meta={<MemoStepHeader step={step} />}
        trailingAction={StepOpenSessionButton({ step, onOpenStepSession })}
        expanded={expandable && expansion.expanded}
        toggleLabel={
          expandable
            ? expansion.expanded
              ? planCopy.collapseStep(step.title)
              : planCopy.expandStep(step.title)
            : undefined
        }
        onToggle={expandable ? expansion.toggleNext : undefined}
      >
        {expandable ? (
          <>
            <Box sx={REPORT_SCROLL_SX}>
              {isLegacyPlanRun(run) && step.access ? (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  data-phi-legacy-plan-step={step.id}
                >
                  {planCopy.legacyStepCapabilities(legacyPlanStepCapabilities(step))}
                </Typography>
              ) : null}
              <StepReport step={step} details={details} loading={expansion.loading} cwd={cwd} />
            </Box>
            <StepActions
              visible={actions.length > 0}
              disabled={disabled}
              onRetry={handleRetry}
              onSkip={handleSkip}
              onReplan={onReplan}
            />
          </>
        ) : null}
      </PlanTimelineStep>
    </Box>
  )
})
