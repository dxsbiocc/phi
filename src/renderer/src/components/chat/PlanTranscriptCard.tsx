import type { PlanRunState, PlanRunTimelineStepSnapshot } from '../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../shared/projectMemoryTypes'
import { PlanReviewCard } from '../../features/plan/components/PlanReviewCard'
import { PlanRunRecord } from '../../features/plan/PlanRunPanel'
import type { ChatItem } from '../../types'

export type PlanTranscriptItem = Extract<ChatItem, { role: 'plan_review' | 'plan_run' }>

export type PlanTranscriptCardProps = {
  item: PlanTranscriptItem
  cwd: string
  onOpenStepSession?: (step: PlanRunTimelineStepSnapshot, details: PlanRunState | null) => void
  loadPlanRun?: (runId: string) => Promise<PlanRunState | null>
  onAuditPlanRun?: (prompt: string) => void
  auditPlanRunDisabled?: boolean
  onSteerNextRound?: (prompt: string) => void
  steerDisabled?: boolean
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
}

/** Plan review and finished plan-run records render as their own cards in the transcript. */
export function PlanTranscriptCard({
  item,
  cwd,
  loadPlanRun,
  onAuditPlanRun,
  auditPlanRunDisabled = false,
  onSteerNextRound,
  steerDisabled = false,
  onArchiveFindings,
  onOpenStepSession
}: PlanTranscriptCardProps): React.JSX.Element {
  return item.role === 'plan_review' ? (
    <PlanReviewCard item={item} cwd={cwd} />
  ) : (
    <PlanRunRecord
      run={item.run}
      cwd={cwd}
      loadRun={loadPlanRun}
      onAuditRun={onAuditPlanRun}
      auditDisabled={auditPlanRunDisabled}
      onSteerNextRound={onSteerNextRound}
      steerDisabled={steerDisabled}
      onArchiveFindings={onArchiveFindings}
      onOpenStepSession={onOpenStepSession}
    />
  )
}
