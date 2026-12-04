import { Alert, Box, Button, IconButton, Paper, Stack, TextField, Typography } from '@mui/material'
import { useMemo, useState } from 'react'

import type {
  PlanReplanParallelImpact,
  PlanStep,
  PlanStepCapability
} from '../../../../../shared/planRunTypes'
import type { AgentUserInteractionRequest, AgentUserInteractionResponse } from '../../../types'
import { useUiLanguage } from '../../../lib/i18n'
import MarkdownContent from '../../../components/MarkdownContent'
import { PhiIcons } from '../../../icons'
import { planCopy } from '../lib/planCopy'
import {
  appendPlanRevisionSuggestion,
  collectLockedReplanStepIds,
  formatPlanAccessStepCopy,
  normalizePlanCapabilityOverrides,
  type PlanCapabilityOverrides,
  planReviewResponse,
  toggleStepCapabilityOverride,
  type BlockedDowngradeStep
} from '../lib/planReview'
import { PlanReviewSteps } from './PlanReviewSteps'
import { PlanTimelineIcon } from './PlanTimeline'

type ReviewPlan = NonNullable<AgentUserInteractionRequest['planReview']>
type PlanReviewPanelProps = {
  request: AgentUserInteractionRequest
  onRespond: (
    requestId: string,
    response: AgentUserInteractionResponse,
    cancelled?: boolean
  ) => void
}

type PlanReviewDraft = {
  requestId: string
  note: string
  capabilityOverrides: PlanCapabilityOverrides
  downgradeBlockedStep: BlockedDowngradeStep | null
}

const EMPTY_OVERRIDES: Readonly<PlanCapabilityOverrides> = {}

function ReviewHeading({ title }: { title: string }): React.JSX.Element {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0 }}>
      <PlanTimelineIcon tone="active" spinning />
      <Typography
        variant="subtitle2"
        sx={{ minWidth: 0, fontWeight: 700, overflowWrap: 'anywhere' }}
      >
        {planCopy.planAwaitingReviewTitle} {title}
      </Typography>
    </Box>
  )
}

function ReviewContent({
  plan,
  cwd,
  capabilityOverrides,
  lockedStepIds,
  onToggleStepCapability
}: {
  plan: ReviewPlan
  cwd: string
  capabilityOverrides?: Readonly<PlanCapabilityOverrides> | undefined
  lockedStepIds?: ReadonlySet<string> | undefined
  onToggleStepCapability?:
    | ((step: PlanStep, index: number, capability: Exclude<PlanStepCapability, 'read'>) => void)
    | undefined
}): React.JSX.Element {
  return (
    <Box
      data-testid="gui-e2e-plan-review-content"
      sx={{
        maxHeight: 'min(52vh, 440px)',
        overflowY: 'auto',
        overflowX: 'hidden',
        minWidth: 0,
        pr: 0.5
      }}
    >
      {plan.steps ? (
        <PlanReviewSteps
          plan={plan.steps}
          capabilityOverrides={capabilityOverrides}
          lockedStepIds={lockedStepIds}
          onToggleStepCapability={onToggleStepCapability}
        />
      ) : (
        <MarkdownContent text={plan.content} cwd={cwd} />
      )}
    </Box>
  )
}

function formatImpactSteps(steps: PlanReplanParallelImpact['affectedRunningSteps']): string {
  return steps.map((step) => step.title || step.id).join(planCopy.listSeparator)
}

function ReviewParallelImpactNotice({
  impact
}: {
  impact?: PlanReplanParallelImpact
}): React.JSX.Element | null {
  if (
    !impact ||
    (impact.affectedRunningSteps.length === 0 && impact.preservedRunningSteps.length === 0)
  ) {
    return null
  }
  if (impact.affectedRunningSteps.length > 0) {
    return (
      <Alert
        severity="warning"
        variant="outlined"
        data-phi-replan-impact="warning"
        sx={{ py: 0.75, minWidth: 0 }}
      >
        <Stack spacing={0.25} sx={{ minWidth: 0 }}>
          <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
            {planCopy.replanImpactWarningTitle}
          </Typography>
          <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
            {planCopy.replanImpactAffectedSteps(formatImpactSteps(impact.affectedRunningSteps))}
          </Typography>
          {impact.preservedRunningSteps.length > 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
              {planCopy.replanImpactPreservedSteps(formatImpactSteps(impact.preservedRunningSteps))}
            </Typography>
          ) : null}
        </Stack>
      </Alert>
    )
  }
  return (
    <Alert
      severity="info"
      variant="outlined"
      data-phi-replan-impact="preserved"
      sx={{ py: 0.75, minWidth: 0 }}
    >
      <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
        {planCopy.replanImpactPreservedOnly(formatImpactSteps(impact.preservedRunningSteps))}
      </Typography>
    </Alert>
  )
}

function ReviewActions({
  note,
  onNote,
  onRespond
}: {
  note: string
  onNote: (note: string) => void
  onRespond: (decision: 'approve' | 'revise') => void
}): React.JSX.Element {
  return (
    <>
      <TextField
        size="small"
        multiline
        minRows={1}
        maxRows={4}
        value={note}
        onChange={(event) => onNote(event.target.value)}
        placeholder={planCopy.revisionPlaceholder}
        slotProps={{ htmlInput: { maxLength: 2000, 'aria-label': planCopy.planRevisionNotes } }}
      />
      <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
        <IconButton
          size="small"
          disabled={!note.trim()}
          onClick={() => onRespond('revise')}
          aria-label={planCopy.revisePlan}
          sx={{ border: '1px solid', borderColor: 'divider' }}
        >
          <PhiIcons.action.revise size={16} aria-hidden />
        </IconButton>
        <IconButton
          data-testid="gui-e2e-plan-review-approve"
          size="small"
          color="success"
          onClick={() => onRespond('approve')}
          aria-label={planCopy.approveAndStartExecution}
          sx={{ border: '1px solid', borderColor: 'success.main' }}
        >
          <PhiIcons.action.accept size={16} aria-hidden />
        </IconButton>
      </Stack>
    </>
  )
}

export function PlanReviewPanel({
  request,
  onRespond
}: PlanReviewPanelProps): React.JSX.Element | null {
  useUiLanguage()
  const [draft, setDraft] = useState<PlanReviewDraft>({
    requestId: request.requestId,
    note: '',
    capabilityOverrides: {},
    downgradeBlockedStep: null
  })
  const plan = request.planReview
  const lockedStepIds = useMemo(
    () => collectLockedReplanStepIds(plan?.replanImpact),
    [plan?.replanImpact]
  )
  if (!plan) return null
  const isCurrent = draft.requestId === request.requestId
  const note = isCurrent ? draft.note : ''
  const capabilityOverrides = isCurrent ? draft.capabilityOverrides : EMPTY_OVERRIDES
  const downgradeBlockedStep = isCurrent ? draft.downgradeBlockedStep : null

  const updateDraft = (updater: (current: PlanReviewDraft) => PlanReviewDraft): void => {
    setDraft((prev) => {
      const base: PlanReviewDraft =
        prev.requestId === request.requestId
          ? prev
          : {
              requestId: request.requestId,
              note: '',
              capabilityOverrides: {},
              downgradeBlockedStep: null
            }
      return updater(base)
    })
  }

  const handleToggleStepCapability = (
    step: PlanStep,
    index: number,
    capability: Exclude<PlanStepCapability, 'read'>
  ): void => {
    updateDraft((base) => {
      const outcome = toggleStepCapabilityOverride(
        base.capabilityOverrides,
        step,
        capability,
        index,
        lockedStepIds
      )
      if (outcome.kind === 'blocked_downgrade') {
        const suggestion = formatPlanAccessStepCopy(
          planCopy.accessDowngradeRevisionTemplate,
          outcome.blockedStep.index,
          outcome.blockedStep.title
        )
        return {
          ...base,
          downgradeBlockedStep: outcome.blockedStep,
          note: base.note.trim().length === 0 ? suggestion : base.note
        }
      }
      if (outcome.kind === 'updated') {
        return {
          ...base,
          capabilityOverrides: outcome.capabilityOverrides,
          downgradeBlockedStep:
            base.downgradeBlockedStep?.id === step.id ? null : base.downgradeBlockedStep
        }
      }
      return base
    })
  }

  const handleFillDowngradeNote = (): void => {
    if (!downgradeBlockedStep) return
    const suggestion = formatPlanAccessStepCopy(
      planCopy.accessDowngradeRevisionTemplate,
      downgradeBlockedStep.index,
      downgradeBlockedStep.title
    )
    updateDraft((base) => ({
      ...base,
      note: appendPlanRevisionSuggestion(base.note, suggestion),
      downgradeBlockedStep: null
    }))
  }

  const respond = (decision: 'approve' | 'revise'): void => {
    const validatedOverrides =
      decision === 'approve'
        ? normalizePlanCapabilityOverrides(capabilityOverrides, plan.steps)
        : undefined
    onRespond(
      request.requestId,
      planReviewResponse(request.requestId, decision, note, undefined, validatedOverrides)
    )
  }

  return (
    <Paper
      data-testid="gui-e2e-plan-review"
      variant="outlined"
      role="alert"
      aria-label={planCopy.planAwaitingReview}
      sx={{
        width: '100%',
        mb: 1,
        px: 1.75,
        py: 1.5,
        borderRadius: 2,
        minWidth: 0,
        overflow: 'hidden'
      }}
    >
      <Stack spacing={1.25} sx={{ minWidth: 0 }}>
        <ReviewHeading title={plan.title} />
        <ReviewContent
          plan={plan}
          cwd={request.cwd ?? ''}
          capabilityOverrides={capabilityOverrides}
          lockedStepIds={lockedStepIds}
          onToggleStepCapability={handleToggleStepCapability}
        />
        {Object.keys(capabilityOverrides).length > 0 ? (
          <Typography variant="caption" color="text.secondary">
            {planCopy.capabilityAuditNotice}
          </Typography>
        ) : null}
        {plan.replanImpact?.lockedStepIds?.length ? (
          <Typography variant="caption" color="text.secondary">
            {planCopy.completedReplanStepsLocked}
          </Typography>
        ) : null}
        <ReviewParallelImpactNotice impact={plan.replanImpact} />
        {downgradeBlockedStep ? (
          <Alert
            severity="info"
            variant="outlined"
            data-phi-plan-downgrade-guard={downgradeBlockedStep.id}
            onClose={() => updateDraft((base) => ({ ...base, downgradeBlockedStep: null }))}
            action={
              <Button
                size="small"
                color="info"
                data-phi-plan-fill-downgrade-note="true"
                onClick={handleFillDowngradeNote}
              >
                {planCopy.accessDowngradeFillNoteAction}
              </Button>
            }
            sx={{ py: 0.5, minWidth: 0 }}
          >
            {formatPlanAccessStepCopy(
              planCopy.accessDowngradeBlockedAlert,
              downgradeBlockedStep.index,
              downgradeBlockedStep.title
            )}
          </Alert>
        ) : null}
        <ReviewActions
          note={note}
          onNote={(value) => updateDraft((base) => ({ ...base, note: value }))}
          onRespond={respond}
        />
      </Stack>
    </Paper>
  )
}
