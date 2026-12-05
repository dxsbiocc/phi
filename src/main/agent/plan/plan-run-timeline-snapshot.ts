import {
  LEGACY_PLAN_SPEC_VERSION,
  type PlanRunState,
  type PlanRunTimelineSnapshot,
  type PlanRunTimelineStepSnapshot,
  type PlanStep
} from '../../../shared/planRunTypes'
import {
  compactTimelineHypotheses,
  summarizeRunHypothesesForTimeline
} from './model/plan-round-chain'
import type { TimelineEvent } from './plan-run-service-contract'
import { compilePlanProvenanceReport, type PlanProvenanceReportBundle } from './provenance-report'
import { computeSyncPlanRunAuditSummary } from '../verification/scientific-audit-packet'

const TIMELINE_MAX_BYTES = 16 * 1024
const TIMELINE_ENVELOPE_RESERVE_BYTES = 512
const TIMELINE_PAYLOAD_MAX_BYTES = TIMELINE_MAX_BYTES - TIMELINE_ENVELOPE_RESERVE_BYTES
const TIMELINE_TEXT_MAX_CHARACTERS = 500
const TIMELINE_STEP_COMPACTION_LIMITS = [256, 128, 64, 32, 16, 8, 4, 1, 0] as const

function truncateCharacters(value: string, maxCharacters: number): string {
  const characters = Array.from(value)
  return characters.length <= maxCharacters ? value : characters.slice(0, maxCharacters).join('')
}

function timelineStepSnapshot(state: PlanRunState, step: PlanStep): PlanRunTimelineStepSnapshot {
  const result = state.steps[step.id]!
  return {
    id: step.id,
    title: step.title,
    ...(state.spec.version === LEGACY_PLAN_SPEC_VERSION
      ? {
          ...(step.access !== undefined ? { access: step.access } : {}),
          ...(step.capabilities ? { capabilities: [...step.capabilities] } : {})
        }
      : {}),
    dependsOn: [...step.dependsOn],
    ...(step.agent ? { agent: step.agent } : {}),
    status: result.status,
    attempts: result.attempts,
    ...(result.agentRunId ? { agentRunId: result.agentRunId } : {}),
    ...(result.startedAt ? { startedAt: result.startedAt } : {}),
    ...(result.finishedAt ? { finishedAt: result.finishedAt } : {}),
    ...(result.report ? { reportStatus: result.report.status } : {}),
    missingInputs: [...(result.report?.missingInputs ?? [])],
    ...(result.error
      ? { error: truncateCharacters(result.error, TIMELINE_TEXT_MAX_CHARACTERS) }
      : {})
  }
}

function timelineRoundMeta(
  state: PlanRunState,
  precompiledBundle?: PlanProvenanceReportBundle
): Pick<
  PlanRunTimelineSnapshot,
  'campaignId' | 'roundIndex' | 'parentRunId' | 'researchQuestion' | 'hypotheses'
> {
  const campaignId = state.campaignId ?? state.spec.campaignId
  const roundIndex = state.roundIndex ?? state.spec.roundIndex
  const parentRunId = state.parentRunId ?? state.spec.parentRunId
  const hypotheses = summarizeRunHypothesesForTimeline(state, precompiledBundle)
  return {
    ...(campaignId ? { campaignId } : {}),
    ...(roundIndex !== undefined ? { roundIndex } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    ...(state.spec.researchQuestion
      ? {
          researchQuestion: truncateCharacters(
            state.spec.researchQuestion,
            TIMELINE_TEXT_MAX_CHARACTERS
          )
        }
      : {}),
    ...(hypotheses ? { hypotheses } : {})
  }
}

export function planRunTimelineSnapshot(state: PlanRunState): PlanRunTimelineSnapshot {
  const isCompletedResearch =
    state.status === 'completed' &&
    (state.spec.researchQuestion !== undefined || (state.spec.hypotheses?.length ?? 0) > 0)
  const provenanceBundle = isCompletedResearch
    ? compilePlanProvenanceReport({ state, includeWrapperStore: false })
    : undefined
  const auditSummary = computeSyncPlanRunAuditSummary(state, provenanceBundle)
  return {
    id: state.id,
    specVersion: state.spec.version,
    status: state.status,
    ...(state.pause ? { pause: { ...state.pause } } : {}),
    replans: state.replans,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    goal: truncateCharacters(state.spec.goal, TIMELINE_TEXT_MAX_CHARACTERS),
    ...timelineRoundMeta(state, provenanceBundle),
    steps: state.spec.steps.map((step) => timelineStepSnapshot(state, step)),
    ...(auditSummary ? { auditSummary } : {})
  }
}

function compactTimelineStep(
  step: PlanRunTimelineStepSnapshot,
  maxCharacters: number
): PlanRunTimelineStepSnapshot {
  const maxMissingInputs = maxCharacters === 0 ? 0 : Math.max(1, Math.floor(maxCharacters / 32))
  return {
    ...step,
    title: truncateCharacters(step.title, maxCharacters),
    ...(step.agent === undefined ? {} : { agent: truncateCharacters(step.agent, maxCharacters) }),
    ...(step.agentRunId === undefined
      ? {}
      : { agentRunId: truncateCharacters(step.agentRunId, maxCharacters) }),
    missingInputs: step.missingInputs
      .slice(0, maxMissingInputs)
      .map((value) => truncateCharacters(value, maxCharacters)),
    ...(step.error === undefined ? {} : { error: truncateCharacters(step.error, maxCharacters) })
  }
}

function eventBytes(event: TimelineEvent): number {
  return Buffer.byteLength(JSON.stringify(event), 'utf8')
}

export function snapshotEvent(type: string, state: PlanRunState): TimelineEvent {
  const snapshot = planRunTimelineSnapshot(state)
  const event = { type, runId: state.id, state: snapshot }
  if (eventBytes(event) <= TIMELINE_PAYLOAD_MAX_BYTES) return event
  for (const limit of TIMELINE_STEP_COMPACTION_LIMITS) {
    const compacted = {
      ...event,
      state: {
        ...snapshot,
        ...(snapshot.hypotheses
          ? { hypotheses: compactTimelineHypotheses(snapshot.hypotheses, limit) }
          : {}),
        steps: snapshot.steps.map((step) => compactTimelineStep(step, limit))
      }
    }
    if (eventBytes(compacted) <= TIMELINE_PAYLOAD_MAX_BYTES) return compacted
  }
  throw new Error(`Plan run ${state.id} exceeds the timeline snapshot limit`)
}

export function deliveryReplaySnapshotEvent(type: string, state: PlanRunState): TimelineEvent {
  // A delivery recovery event is host-only; the full durable state accompanies
  // it. Do not regenerate research provenance or inspect evidence during replay.
  return {
    type,
    runId: state.id,
    deliveryReplay: true,
    state: {
      id: state.id,
      specVersion: state.spec.version,
      status: state.status,
      replans: state.replans,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      goal: truncateCharacters(state.spec.goal, TIMELINE_TEXT_MAX_CHARACTERS),
      steps: []
    } satisfies PlanRunTimelineSnapshot
  }
}
