import { Box, Paper, Typography } from '@mui/material'

import { LEGACY_PLAN_SPEC_VERSION } from '../../../../../shared/planRunTypes'
import type { PlanReviewItem } from '../../../types'
import { useUiLanguage } from '../../../lib/i18n'
import MarkdownContent from '../../../components/MarkdownContent'
import { PhiProtocolBlock } from '../../../components/chat/PhiProtocolBlock'
import { splitPhiProtocolSegments } from '../../../lib/phiProtocolTags'
import { planCopy } from '../lib/planCopy'
import { PlanReviewSteps } from './PlanReviewSteps'
import { PlanTimelineIcon, type PlanTimelineTone } from './PlanTimeline'

function statusLabel(status: PlanReviewItem['status']): string {
  if (status === 'pending') return planCopy.awaitingReview
  if (status === 'approved') return planCopy.approvedToExecute
  if (status === 'approval_requested') return planCopy.approvalRequested
  if (status === 'revise') return planCopy.changesRequested
  return planCopy.cancelled
}

function historyTone(status: PlanReviewItem['status']): PlanTimelineTone {
  if (status === 'approved') return 'success'
  if (status === 'revise' || status === 'cancelled') return 'error'
  return 'neutral'
}

export function PlanReviewCard({
  item,
  cwd
}: {
  item: PlanReviewItem
  cwd: string
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Paper
      variant="outlined"
      aria-label={planCopy.planReviewHistory}
      sx={{ mx: 1, my: 0.75, borderRadius: 2, minWidth: 0, overflow: 'hidden' }}
    >
      <Box
        sx={{ display: 'flex', alignItems: 'center', gap: 1.25, px: 1.75, py: 1.35, minWidth: 0 }}
      >
        <PlanTimelineIcon tone={historyTone(item.status)} />
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>
            {planCopy.plan} {item.title}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {statusLabel(item.status)}
          </Typography>
        </Box>
      </Box>
      {item.steps?.version === LEGACY_PLAN_SPEC_VERSION ? (
        <Typography variant="caption" color="text.secondary" sx={{ px: 1.75, display: 'block' }}>
          {planCopy.legacyPlanArchive}
        </Typography>
      ) : null}
      {item.note && (
        <Typography
          variant="body2"
          sx={{ px: 1.75, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
        >
          {planCopy.revisionNotes}
          {item.note}
        </Typography>
      )}
      <Box component="details" data-phi-plan-review-details sx={{ px: 1.75, pb: 1.5, minWidth: 0 }}>
        <Typography component="summary" variant="body2" sx={{ cursor: 'pointer' }}>
          {planCopy.viewPlanDetails}
        </Typography>
        <Box
          sx={{
            mt: 1,
            maxHeight: 320,
            overflowY: 'auto',
            overflowX: 'hidden',
            minWidth: 0,
            pr: 0.5
          }}
        >
          {item.steps ? (
            <PlanReviewSteps plan={item.steps} previousMethodIntents={item.previousMethodIntents} />
          ) : (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {splitPhiProtocolSegments(item.content, { settled: true }).map((segment, index) =>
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
      </Box>
    </Paper>
  )
}
