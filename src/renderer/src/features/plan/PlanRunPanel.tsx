import {
  Box,
  Collapse,
  Paper,
  Alert,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Button,
  useMediaQuery
} from '@mui/material'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  PLAN_MAX_REPLANS,
  type PlanRunState,
  type PlanRunTimelineSnapshot,
  type PlanRunTimelineStepSnapshot
} from '../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../shared/projectMemoryTypes'
import { LabeledIconButton } from '../../components/LabeledIconButton'
import { PhiIcons } from '../../icons'
import { useUiLanguage } from '../../lib/i18n'
import type { RendererApi } from '../../types'
import {
  formatPlanRunActionError,
  usePlanRuns,
  type OnReplanPrompt,
  type PlanRunsController
} from './hooks/usePlanRuns'
import { planAuditBannerPlacement } from './lib/planAuditPrompt'
import { canShowHypothesisSteering } from './lib/planSteeringPrompt'
import { planCopy } from './lib/planCopy'
import { stopPlan } from './lib/stopPlan'
import { isLegacyPlanRun, planRunProgress, planStepRetryNeedsConfirmation } from './lib/planRunView'
import { PlanAuditBanner } from './components/PlanAuditBanner'
import { PlanHypothesisSteeringCard } from './components/PlanHypothesisSteeringCard'
import { PlanRunControls } from './components/PlanRunControls'
import { PlanStepRow } from './components/PlanStepRow'
import { PlanTimelineHeader, type PlanTimelineTone } from './components/PlanTimeline'

type Confirmation =
  { kind: 'stop' } | { kind: 'skip'; stepId: string } | { kind: 'retry'; stepId: string }
type PlanRunPanelProps = {
  controller: PlanRunsController
  cwd?: string
  archived?: boolean
  /** Automatically collapses the live panel when another interactive dialog needs the viewport. */
  autoCollapsed?: boolean
  onAuditRun?: (prompt: string) => void
  auditDisabled?: boolean
  onSteerNextRound?: (prompt: string) => void
  steerDisabled?: boolean
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
  onOpenStepSession?: (step: PlanRunTimelineStepSnapshot) => void
}
type PlanPanelState = {
  reduceMotion: boolean
  expanded: boolean
  toggleExpanded: () => void
  confirmation: Confirmation | null
  setConfirmation: React.Dispatch<React.SetStateAction<Confirmation | null>>
  confirm: () => void
  retry: (step: PlanRunTimelineStepSnapshot) => void
}

function runTone(run: PlanRunTimelineSnapshot): PlanTimelineTone {
  if (run.status === 'completed') return 'success'
  if (run.steps.some((step) => step.status === 'running' || step.status === 'launching')) {
    return 'active'
  }
  if (run.pause && run.pause.reason !== 'user') return 'error'
  return 'neutral'
}

/** Stopped and user-paused runs say so with their own symbol, not a generic one. */
function runIcon(run: PlanRunTimelineSnapshot): React.JSX.Element | undefined {
  if (run.status === 'stopped') return <PhiIcons.action.stop size={13} aria-hidden />
  if (run.status === 'paused' && run.pause?.reason === 'user') {
    return <PhiIcons.state.interrupted size={14} aria-hidden />
  }
  return undefined
}

const PlanRunHeader = memo(function PlanRunHeader({
  run,
  expanded,
  disabled,
  stopDisabled,
  replanPending,
  onToggle,
  onPause,
  onResume,
  onStop
}: {
  run: PlanRunTimelineSnapshot
  expanded: boolean
  disabled: boolean
  stopDisabled: boolean
  replanPending: boolean
  onToggle: () => void
  onPause: () => void
  onResume: () => void
  onStop: () => void
}): React.JSX.Element {
  const progress = planRunProgress(run)
  // Run-level controls only exist for live runs, and wait for unconfirmed launches to resolve.
  const controlsHidden =
    (run.status !== 'running' && run.status !== 'paused') ||
    run.steps.some((step) => step.status === 'unknown' || step.status === 'launching')
  const subtitleParts = [
    ...(run.roundIndex !== undefined ? [planCopy.roundBadge(run.roundIndex)] : []),
    planCopy.progress(progress.completed, progress.total),
    planCopy.runStatus(run.status)
  ]
  return (
    <PlanTimelineHeader
      tone={runTone(run)}
      icon={runIcon(run)}
      title={run.goal}
      subtitle={subtitleParts.join(' · ')}
      expanded={expanded}
      expandLabel={expanded ? planCopy.collapseSummary : planCopy.expandSummary}
      onToggle={onToggle}
      trailing={
        controlsHidden ? null : (
          <PlanRunControls
            run={run}
            disabled={disabled}
            stopDisabled={stopDisabled}
            pauseResumeHidden={replanPending}
            onPause={onPause}
            onResume={onResume}
            onStop={onStop}
          />
        )
      }
    />
  )
})

function ConfirmationDialog({
  confirmation,
  disabled,
  onCancel,
  onConfirm
}: {
  confirmation: Confirmation | null
  disabled: boolean
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const stopping = confirmation?.kind === 'stop'
  const retrying = confirmation?.kind === 'retry'
  return (
    <Dialog open={confirmation !== null} onClose={onCancel} fullWidth maxWidth="xs">
      <DialogTitle>
        {stopping
          ? planCopy.confirmStopTitle
          : retrying
            ? planCopy.confirmRetryTitle
            : planCopy.confirmSkipTitle}
      </DialogTitle>
      <DialogContent>
        {stopping
          ? planCopy.confirmStopBody
          : retrying
            ? planCopy.confirmRetryBody
            : planCopy.confirmSkipBody}
      </DialogContent>
      <DialogActions>
        <Button size="small" variant="text" onClick={onCancel} aria-label={planCopy.cancel}>
          {planCopy.cancel}
        </Button>
        <Button
          size="small"
          color={stopping ? 'error' : retrying ? 'primary' : 'warning'}
          variant="contained"
          disabled={disabled}
          onClick={onConfirm}
          aria-label={planCopy.confirm}
        >
          {planCopy.confirm}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

const PlanRunBody = memo(function PlanRunBody({
  controller,
  cwd,
  contained,
  onRetry,
  onSkip,
  onOpenStepSession
}: {
  controller: PlanRunsController
  cwd: string
  contained: boolean
  onRetry: (step: PlanRunTimelineStepSnapshot) => void
  onSkip: (stepId: string) => void
  onOpenStepSession?: (step: PlanRunTimelineStepSnapshot) => void
}): React.JSX.Element | null {
  const run = controller.run
  const controllerReplan = controller.replan
  const handleReplan = useCallback(() => {
    void controllerReplan?.()
  }, [controllerReplan])
  if (!run) return null
  const replanning = Boolean(controller.replanPending)
  const canReplan =
    !isLegacyPlanRun(run) &&
    run.replans < PLAN_MAX_REPLANS &&
    !run.steps.some((candidate) => ['launching', 'unknown'].includes(candidate.status)) &&
    !controller.rollbackPending &&
    !controller.replanPending &&
    Boolean(controllerReplan)
  return (
    <Box
      sx={{
        minWidth: 0,
        px: 2,
        py: 1.75,
        // Live panel above the composer stays bounded. A finished record in the
        // transcript does not: each expanded step scrolls inside itself.
        ...(contained
          ? {
              maxHeight: 'min(28vh, 260px)',
              overflowY: 'auto'
            }
          : null)
      }}
    >
      <Box>
        {run.steps.map((step, index) => (
          <PlanStepRow
            key={step.id}
            run={run}
            step={step}
            index={index}
            isLast={index === run.steps.length - 1}
            details={controller.details}
            disabled={controller.pendingAction !== null || replanning}
            cwd={cwd}
            loadDetails={controller.loadDetails}
            onRetry={onRetry}
            onSkip={onSkip}
            onReplan={canReplan ? handleReplan : undefined}
            onOpenStepSession={onOpenStepSession}
          />
        ))}
      </Box>
    </Box>
  )
})

function usePlanPanelState(
  run: PlanRunTimelineSnapshot | null,
  controller: PlanRunsController,
  archived: boolean,
  autoCollapsed: boolean
): PlanPanelState {
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const expansionKey = run
    ? `${run.id}:${run.status}:${autoCollapsed ? 'collapsed' : 'open'}`
    : 'none'
  const defaultExpanded =
    !autoCollapsed && !archived && (run?.status === 'running' || run?.status === 'paused')
  const [expansion, setExpansion] = useState({ key: expansionKey, expanded: defaultExpanded })
  const expanded = expansion.key === expansionKey ? expansion.expanded : defaultExpanded
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const controllerRef = useRef(controller)
  const runRef = useRef(run)
  useLayoutEffect(() => {
    controllerRef.current = controller
    runRef.current = run
  }, [controller, run])

  const confirm = useCallback((): void => {
    const currentController = controllerRef.current
    const currentRun = runRef.current
    setConfirmation((activeConfirmation) => {
      if (activeConfirmation?.kind === 'stop') {
        void stopPlan(currentController)
        return null
      }
      if (
        !currentRun ||
        isLegacyPlanRun(currentRun) ||
        currentController.replanPending ||
        currentRun.steps.some((step) => step.status === 'unknown')
      ) {
        return null
      }
      if (activeConfirmation?.kind === 'skip') {
        void currentController.skipStep(activeConfirmation.stepId)
      }
      if (activeConfirmation?.kind === 'retry') {
        void currentController.retryStep(activeConfirmation.stepId)
      }
      return null
    })
  }, [])

  const toggleExpanded = useCallback((): void => {
    setExpansion((prev) => {
      const currentExpanded = prev.key === expansionKey ? prev.expanded : defaultExpanded
      return { key: expansionKey, expanded: !currentExpanded }
    })
  }, [defaultExpanded, expansionKey])

  const retry = useCallback((step: PlanRunTimelineStepSnapshot): void => {
    const currentRun = runRef.current
    const currentController = controllerRef.current
    if (!currentRun || isLegacyPlanRun(currentRun) || currentController.replanPending) return
    if (planStepRetryNeedsConfirmation(step)) setConfirmation({ kind: 'retry', stepId: step.id })
    else void currentController.retryStep(step.id)
  }, [])

  return { reduceMotion, expanded, toggleExpanded, confirmation, setConfirmation, confirm, retry }
}

function RollbackPendingAlert({
  controller
}: {
  controller: PlanRunsController
}): React.JSX.Element | null {
  if (!controller.rollbackPending) return null
  return (
    <Alert
      severity="error"
      sx={{ mx: 2, mt: 1 }}
      action={
        <LabeledIconButton
          label={planCopy.retryCancellation}
          size="small"
          disabled={controller.pendingAction !== null}
          onClick={() => void controller.retryCancellation?.()}
        >
          <PhiIcons.action.refresh size={16} aria-hidden />
        </LabeledIconButton>
      }
    >
      {planCopy.replanCancelFailed}
    </Alert>
  )
}

function isPlanPanelHidden(run: PlanRunTimelineSnapshot | null, archived: boolean): boolean {
  return !run || (!archived && (run.status === 'completed' || run.status === 'stopped'))
}

function isConfirmationDisabled(
  run: PlanRunTimelineSnapshot,
  controller: PlanRunsController,
  confirmation: Confirmation | null
): boolean {
  if (confirmation?.kind === 'stop') return false
  return (
    isLegacyPlanRun(run) ||
    Boolean(controller.replanPending) ||
    run.steps.some((step) => step.status === 'unknown')
  )
}

export const PlanRunPanel = memo(function PlanRunPanel({
  controller,
  cwd = '',
  archived = false,
  autoCollapsed = false,
  onAuditRun,
  auditDisabled = false,
  onSteerNextRound,
  steerDisabled = false,
  onArchiveFindings,
  onOpenStepSession
}: PlanRunPanelProps): React.JSX.Element | null {
  useUiLanguage()
  const run = controller.run
  const panel = usePlanPanelState(run, controller, archived, autoCollapsed)
  const setConfirmation = panel.setConfirmation
  const controllerPause = controller.pause
  const controllerResume = controller.resume
  const handlePause = useCallback(() => {
    void controllerPause()
  }, [controllerPause])
  const handleResume = useCallback(() => {
    void controllerResume()
  }, [controllerResume])
  const handleStop = useCallback(() => {
    setConfirmation({ kind: 'stop' })
  }, [setConfirmation])
  const handleSkipStep = useCallback(
    (stepId: string) => {
      setConfirmation({ kind: 'skip', stepId })
    },
    [setConfirmation]
  )
  const handleCancelConfirmation = useCallback(() => {
    setConfirmation(null)
  }, [setConfirmation])

  if (isPlanPanelHidden(run, archived) || !run) return null
  const auditPlacement = planAuditBannerPlacement(run, Boolean(onAuditRun))
  const auditBanner = auditPlacement ? (
    <PlanAuditBanner run={run} onAuditRun={onAuditRun} auditDisabled={auditDisabled} />
  ) : null
  const confirmationDisabled = isConfirmationDisabled(run, controller, panel.confirmation)
  return (
    <Paper
      variant="outlined"
      aria-label={run.goal}
      sx={{ width: '100%', mb: 1, borderRadius: 2, minWidth: 0, overflow: 'hidden' }}
    >
      <PlanRunHeader
        run={run}
        expanded={panel.expanded}
        disabled={controller.pendingAction !== null}
        stopDisabled={
          controller.pendingAction !== null &&
          !(Boolean(controller.replanPending) && controller.pendingAction.startsWith('replan:'))
        }
        replanPending={Boolean(controller.replanPending)}
        onToggle={panel.toggleExpanded}
        onPause={handlePause}
        onResume={handleResume}
        onStop={handleStop}
      />
      {auditPlacement === 'elevated' ? auditBanner : null}
      {isLegacyPlanRun(run) ? (
        <Alert severity="info" sx={{ mx: 2, my: 1 }} data-phi-legacy-plan>
          {planCopy.legacyPlanArchive}
        </Alert>
      ) : (
        <RollbackPendingAlert controller={controller} />
      )}
      <Collapse in={panel.expanded} timeout={panel.reduceMotion ? 0 : 'auto'}>
        <PlanRunBody
          controller={controller}
          cwd={cwd}
          contained={!archived}
          onRetry={panel.retry}
          onSkip={handleSkipStep}
          onOpenStepSession={onOpenStepSession}
        />
        {auditPlacement === 'body' ? auditBanner : null}
        {canShowHypothesisSteering(run) ? (
          <PlanHypothesisSteeringCard
            run={run}
            onSteerNextRound={onSteerNextRound}
            steerDisabled={steerDisabled}
            onArchiveFindings={onArchiveFindings}
          />
        ) : null}
        {controller.error && !controller.rollbackPending ? (
          <Alert severity="error" sx={{ mx: 2, mb: 1 }}>
            {formatPlanRunActionError(controller.error)}
          </Alert>
        ) : null}
      </Collapse>
      <ConfirmationDialog
        confirmation={panel.confirmation}
        disabled={confirmationDisabled}
        onCancel={handleCancelConfirmation}
        onConfirm={panel.confirm}
      />
    </Paper>
  )
})

export function SessionPlanRunPanel({
  api,
  sessionId,
  cwd,
  autoCollapsed = false,
  onReplanPrompt,
  onAuditRun,
  auditDisabled = false,
  onSteerNextRound,
  steerDisabled = false,
  onArchiveFindings,
  onOpenStepSession
}: {
  api: RendererApi
  sessionId: string | null
  cwd: string
  autoCollapsed?: boolean
  onReplanPrompt?: OnReplanPrompt
  onAuditRun?: (prompt: string) => void
  auditDisabled?: boolean
  onSteerNextRound?: (prompt: string) => void
  steerDisabled?: boolean
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
  onOpenStepSession?: (step: PlanRunTimelineStepSnapshot, details: PlanRunState | null) => void
}): React.JSX.Element | null {
  const controller = usePlanRuns(api, sessionId, onReplanPrompt)
  const detailsRef = useRef(controller.details)
  useLayoutEffect(() => {
    detailsRef.current = controller.details
  }, [controller.details])
  const handleOpenStepSession = useCallback(
    (step: PlanRunTimelineStepSnapshot) => {
      onOpenStepSession?.(step, detailsRef.current)
    },
    [onOpenStepSession]
  )
  return (
    <PlanRunPanel
      key={controller.run?.id ?? 'no-plan-run'}
      controller={controller}
      cwd={cwd}
      autoCollapsed={autoCollapsed}
      onAuditRun={onAuditRun}
      auditDisabled={auditDisabled}
      onSteerNextRound={onSteerNextRound}
      steerDisabled={steerDisabled}
      onArchiveFindings={onArchiveFindings}
      onOpenStepSession={onOpenStepSession ? handleOpenStepSession : undefined}
    />
  )
}

function archivedController(run: PlanRunTimelineSnapshot): PlanRunsController {
  return {
    run,
    details: null,
    loading: false,
    pendingAction: null,
    error: null,
    loadDetails: async () => null,
    pause: async () => undefined,
    resume: async () => undefined,
    stop: async () => undefined,
    retryStep: async () => undefined,
    skipStep: async () => undefined
  }
}

/** The execution timeline kept in the conversation after the live panel closes. */
export const PlanRunRecord = memo(function PlanRunRecord({
  run,
  cwd = '',
  loadRun,
  onAuditRun,
  auditDisabled = false,
  onSteerNextRound,
  steerDisabled = false,
  onArchiveFindings,
  onOpenStepSession
}: {
  run: PlanRunTimelineSnapshot
  cwd?: string
  loadRun?: (runId: string) => Promise<PlanRunState | null>
  onAuditRun?: (prompt: string) => void
  auditDisabled?: boolean
  onSteerNextRound?: (prompt: string) => void
  steerDisabled?: boolean
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
  onOpenStepSession?: (step: PlanRunTimelineStepSnapshot, details: PlanRunState | null) => void
}): React.JSX.Element {
  const loadRunRef = useRef(loadRun)
  useLayoutEffect(() => {
    loadRunRef.current = loadRun
  }, [loadRun])
  const [details, setDetails] = useState<PlanRunState | null>(null)
  const detailsRef = useRef(details)
  useLayoutEffect(() => {
    detailsRef.current = details
  }, [details])
  const loadDetails = useCallback(async (runId: string, updatedAt: string) => {
    const load = loadRunRef.current
    if (!load) return null
    const state = await load(runId)
    if (!state || state.id !== runId || state.updatedAt < updatedAt) return null
    setDetails(state)
    return state
  }, [])
  const handleOpenStepSession = useCallback(
    (step: PlanRunTimelineStepSnapshot) => {
      onOpenStepSession?.(step, detailsRef.current)
    },
    [onOpenStepSession]
  )
  const controller = useMemo(() => {
    const archived = archivedController(run)
    return { ...archived, details, loadDetails }
  }, [details, loadDetails, run])
  return (
    <PlanRunPanel
      controller={controller}
      cwd={cwd}
      archived
      onAuditRun={onAuditRun}
      auditDisabled={auditDisabled}
      onSteerNextRound={onSteerNextRound}
      steerDisabled={steerDisabled}
      onArchiveFindings={onArchiveFindings}
      onOpenStepSession={onOpenStepSession ? handleOpenStepSession : undefined}
    />
  )
})
