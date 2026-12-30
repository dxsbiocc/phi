import { Alert, Box, Button, IconButton, Paper, Stack, TextField, Typography } from '@mui/material'
import { useState } from 'react'

import {
  LEGACY_PLAN_SPEC_VERSION,
  type PlanReplanParallelImpact
} from '../../../../../shared/planRunTypes'
import type { AgentUserInteractionRequest, AgentUserInteractionResponse } from '../../../types'
import { useUiLanguage } from '../../../lib/i18n'
import MarkdownContent from '../../../components/MarkdownContent'
import { composerPopupGlassStyles } from '../../../components/chat/composerControlStyles'
import { PhiProtocolBlock } from '../../../components/chat/PhiProtocolBlock'
import { splitPhiProtocolSegments } from '../../../lib/phiProtocolTags'
import { PhiIcons } from '../../../icons'
import { planCopy } from '../lib/planCopy'
import { planReviewResponse } from '../lib/planReview'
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
}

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

function ReviewContent({ plan, cwd }: { plan: ReviewPlan; cwd: string }): React.JSX.Element {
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
          previousMethodIntents={plan.replanImpact?.previousMethodIntents}
        />
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {splitPhiProtocolSegments(plan.content, { settled: true }).map((segment, index) =>
            segment.kind === 'protocol' ? (
              <PhiProtocolBlock
                key={`protocol-${segment.tag}-${index}`}
                tag={segment.tag}
                body={segment.body}
                attributes={segment.attributes}
              />
            ) : (
              <MarkdownContent key={`md-${index}`} text={segment.text} cwd={cwd} />
            )
          )}
        </Box>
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
    note: ''
  })
  const plan = request.planReview
  if (!plan) return null
  const legacy = plan.steps?.version === LEGACY_PLAN_SPEC_VERSION
  const note = draft.requestId === request.requestId ? draft.note : ''

  const respond = (decision: 'approve' | 'revise'): void => {
    if (legacy) return
    onRespond(request.requestId, planReviewResponse(request.requestId, decision, note))
  }

  return (
    <Paper
      data-testid="gui-e2e-plan-review"
      variant="outlined"
      role="alert"
      aria-label={planCopy.planAwaitingReview}
      sx={(theme) => ({
        ...composerPopupGlassStyles(theme),
        width: '100%',
        mb: 1,
        px: 1.75,
        py: 1.5,
        borderRadius: 2,
        minWidth: 0,
        overflow: 'hidden'
      })}
    >
      <Stack spacing={1.25} sx={{ minWidth: 0 }}>
        <ReviewHeading title={plan.title} />
        <ReviewContent plan={plan} cwd={request.cwd ?? ''} />
        {plan.replanImpact?.lockedStepIds?.length ? (
          <Typography variant="caption" color="text.secondary">
            {planCopy.completedReplanStepsLocked}
          </Typography>
        ) : null}
        <ReviewParallelImpactNotice impact={plan.replanImpact} />
        {legacy ? (
          <Alert severity="info">
            {planCopy.legacyPlanArchive}
            <Button
              size="small"
              onClick={() =>
                onRespond(request.requestId, { requestId: request.requestId, answers: [] }, true)
              }
            >
              {planCopy.cancel}
            </Button>
          </Alert>
        ) : (
          <ReviewActions
            note={note}
            onNote={(value) => setDraft({ requestId: request.requestId, note: value })}
            onRespond={respond}
          />
        )}
      </Stack>
    </Paper>
  )
}
