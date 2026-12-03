import { isAbsolute } from 'node:path'

import {
  HYPOTHESIS_ORIGINS,
  type HypothesisOrigin,
  type PlanRunState,
  type PlanRunTimelineHypothesisSummary,
  type PlanRunTimelineSnapshot,
  type PlanSpec,
  type PlanStep
} from '../../../../shared/planRunTypes'
import { extractStructuredScientificPayload } from '../../agents/research-handoff'
import { compilePlanProvenanceReport, type PlanProvenanceReportBundle } from '../provenance-report'

const MAX_ROUND_IDENTIFIER_LENGTH = 128
const MAX_PARENT_HYPOTHESIS_ID_LENGTH = 64
const MIN_ROUND_INDEX = 1
const MAX_ROUND_INDEX = 99
const MAX_TIMELINE_EVIDENCE_PATHS = 4

const ALLOWED_HYPOTHESIS_ORIGINS = new Set<string>(HYPOTHESIS_ORIGINS)
const WRAPPER_RUN_ID_PATTERN = /^wrun_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const WINDOWS_ABSOLUTE_PATTERN = /^[a-zA-Z]:[\\/]/

export interface PlanRoundMetadata {
  campaignId?: string
  roundIndex?: number
  parentRunId?: string
}

export interface HypothesisLineageFields {
  origin?: HypothesisOrigin
  parentHypothesisId?: string
}

export interface CampaignRoundChainItem {
  runId: string
  roundIndex: number
  parentRunId?: string
  goal: string
  status: PlanRunTimelineSnapshot['status']
  branchLabel?: string
}

export interface CampaignRoundChain {
  campaignId: string
  rounds: CampaignRoundChainItem[]
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function readIdentifierField(
  value: unknown,
  field: string,
  maxLength: number,
  errors: string[]
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    errors.push(`${field} must be a non-empty string.`)
    return undefined
  }
  if (hasControlChar(value)) {
    errors.push(`${field} must not contain control characters.`)
    return undefined
  }
  const trimmed = value.trim()
  if (!trimmed) {
    errors.push(`${field} must be a non-empty string.`)
    return undefined
  }
  if (Array.from(trimmed).length > maxLength) {
    errors.push(`${field} must be at most ${maxLength} characters.`)
    return undefined
  }
  return trimmed
}

function readRoundIndex(value: unknown, errors: string[]): number | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < MIN_ROUND_INDEX ||
    value > MAX_ROUND_INDEX
  ) {
    errors.push(`roundIndex must be an integer between ${MIN_ROUND_INDEX} and ${MAX_ROUND_INDEX}.`)
    return undefined
  }
  return value
}

export function readPlanSpecRoundFields(
  record: Record<string, unknown>,
  errors: string[]
): PlanRoundMetadata {
  const campaignId = readIdentifierField(
    record.campaignId,
    'campaignId',
    MAX_ROUND_IDENTIFIER_LENGTH,
    errors
  )
  const roundIndex = readRoundIndex(record.roundIndex, errors)
  const parentRunId = readIdentifierField(
    record.parentRunId,
    'parentRunId',
    MAX_ROUND_IDENTIFIER_LENGTH,
    errors
  )
  return {
    ...(campaignId ? { campaignId } : {}),
    ...(roundIndex !== undefined ? { roundIndex } : {}),
    ...(parentRunId ? { parentRunId } : {})
  }
}

export function readHypothesisLineageFields(
  record: Record<string, unknown>,
  label: string,
  errors: string[]
): HypothesisLineageFields {
  let origin: HypothesisOrigin | undefined
  if (record.origin !== undefined) {
    if (typeof record.origin !== 'string' || !ALLOWED_HYPOTHESIS_ORIGINS.has(record.origin)) {
      errors.push(`${label}.origin must be one of: ${HYPOTHESIS_ORIGINS.join(', ')}.`)
    } else {
      origin = record.origin as HypothesisOrigin
    }
  }
  const parentHypothesisId = readIdentifierField(
    record.parentHypothesisId,
    `${label}.parentHypothesisId`,
    MAX_PARENT_HYPOTHESIS_ID_LENGTH,
    errors
  )
  return {
    ...(origin ? { origin } : {}),
    ...(parentHypothesisId ? { parentHypothesisId } : {})
  }
}

function resolveChildRoundMetadata(
  spec: PlanSpec,
  parentRunId: string,
  previousRuns?: readonly Pick<PlanRunState, 'id' | 'campaignId' | 'roundIndex'>[]
): PlanRoundMetadata {
  const parent = previousRuns?.find((candidate) => candidate.id === parentRunId)
  const inheritedCampaign = parent?.campaignId ?? parent?.id ?? parentRunId
  const nextRound = (parent?.roundIndex ?? 1) + 1
  return {
    campaignId: spec.campaignId ?? inheritedCampaign,
    roundIndex: spec.roundIndex ?? nextRound,
    parentRunId
  }
}

export function resolvePlanRoundMetadata(
  spec: PlanSpec,
  runId: string,
  previousRuns?: readonly Pick<PlanRunState, 'id' | 'campaignId' | 'roundIndex'>[]
): PlanRoundMetadata {
  if (spec.parentRunId) {
    return resolveChildRoundMetadata(spec, spec.parentRunId, previousRuns)
  }
  const hasResearchRound =
    Boolean(spec.campaignId) || spec.roundIndex !== undefined || (spec.hypotheses?.length ?? 0) > 0
  if (!hasResearchRound) return {}
  return {
    campaignId: spec.campaignId ?? runId,
    roundIndex: spec.roundIndex ?? 1
  }
}

function isRelativeProjectArtifactPath(candidate: string): boolean {
  if (!candidate || candidate.includes('://') || candidate.startsWith('PMID:')) return false
  if (WRAPPER_RUN_ID_PATTERN.test(candidate)) return false
  if (isAbsolute(candidate) || WINDOWS_ABSOLUTE_PATTERN.test(candidate)) return false
  return !candidate.split(/[\\/]+/).includes('..')
}

function collectStepEvidencePaths(step: PlanStep, reportText: string | undefined): string[] {
  const paths = new Set<string>()
  for (const written of step.writes ?? []) paths.add(written)
  for (const check of step.checks ?? []) paths.add(check.path)
  for (const contract of step.inputContracts ?? []) paths.add(contract.path)
  const payload = extractStructuredScientificPayload(reportText)
  for (const evidence of payload?.evidence ?? []) paths.add(evidence)
  for (const metric of payload?.keyMetrics ?? []) paths.add(metric.sourcePath)
  return [...paths].filter(isRelativeProjectArtifactPath)
}

function collectHypothesisEvidencePaths(
  state: PlanRunState,
  supportingStepIds: readonly string[],
  stepById: ReadonlyMap<string, PlanStep>
): string[] {
  const paths = new Set<string>()
  for (const stepId of supportingStepIds) {
    const step = stepById.get(stepId)
    if (!step) continue
    for (const path of collectStepEvidencePaths(step, state.steps[stepId]?.report?.text)) {
      paths.add(path)
    }
  }
  return [...paths].sort().slice(0, MAX_TIMELINE_EVIDENCE_PATHS)
}

export function summarizeRunHypothesesForTimeline(
  state: PlanRunState,
  precompiledBundle?: PlanProvenanceReportBundle
): PlanRunTimelineHypothesisSummary[] | undefined {
  if (!state.spec.hypotheses?.length) return undefined
  if (state.status !== 'completed' && !precompiledBundle) {
    return state.spec.hypotheses.map((item) => ({
      id: item.id,
      statement: item.statement,
      selected: item.selected,
      ...(item.origin ? { origin: item.origin } : {}),
      ...(item.parentHypothesisId ? { parentHypothesisId: item.parentHypothesisId } : {}),
      ...(item.falsificationCriteria ? { falsificationCriteria: item.falsificationCriteria } : {}),
      verdict: 'untested'
    }))
  }
  const report =
    precompiledBundle ?? compilePlanProvenanceReport({ state, includeWrapperStore: false })
  const stepById = new Map(state.spec.steps.map((step) => [step.id, step]))
  return report.hypotheses.map((item) => {
    const evidencePaths = collectHypothesisEvidencePaths(state, item.supportingStepIds, stepById)
    return {
      id: item.id,
      statement: item.statement,
      selected: item.selected,
      ...(item.origin ? { origin: item.origin } : {}),
      ...(item.parentHypothesisId ? { parentHypothesisId: item.parentHypothesisId } : {}),
      ...(item.falsificationCriteria ? { falsificationCriteria: item.falsificationCriteria } : {}),
      verdict: item.verdict,
      ...(evidencePaths.length > 0 ? { evidencePaths } : {})
    }
  })
}

function truncateText(value: string, maxCharacters: number): string {
  const characters = Array.from(value)
  return characters.length <= maxCharacters ? value : characters.slice(0, maxCharacters).join('')
}

export function compactTimelineHypotheses(
  hypotheses: readonly PlanRunTimelineHypothesisSummary[],
  maxCharacters: number
): PlanRunTimelineHypothesisSummary[] {
  const maxPaths =
    maxCharacters === 0
      ? 0
      : Math.min(MAX_TIMELINE_EVIDENCE_PATHS, Math.max(1, Math.floor(maxCharacters / 32)))
  return hypotheses.map((item) => {
    const evidencePaths = item.evidencePaths
      ?.slice(0, maxPaths)
      .map((path) => truncateText(path, maxCharacters))
    return {
      ...item,
      statement: truncateText(item.statement, maxCharacters),
      ...(item.falsificationCriteria === undefined
        ? {}
        : { falsificationCriteria: truncateText(item.falsificationCriteria, maxCharacters) }),
      ...(evidencePaths?.length ? { evidencePaths } : {})
    }
  })
}

type CampaignRunInput = Pick<
  PlanRunTimelineSnapshot,
  'id' | 'goal' | 'status' | 'campaignId' | 'roundIndex' | 'parentRunId' | 'createdAt'
>

function branchLabelForIndex(index: number): string {
  let value = index
  let label = ''
  while (value >= 0) {
    label = String.fromCharCode(65 + (value % 26)) + label
    value = Math.floor(value / 26) - 1
  }
  return label
}

function compareCampaignRuns(left: CampaignRunInput, right: CampaignRunInput): number {
  const roundDiff = (left.roundIndex ?? 1) - (right.roundIndex ?? 1)
  if (roundDiff !== 0) return roundDiff
  const timeDiff = left.createdAt.localeCompare(right.createdAt)
  return timeDiff !== 0 ? timeDiff : left.id.localeCompare(right.id)
}

function buildBranchLabelMap(sortedRuns: readonly CampaignRunInput[]): Map<string, string> {
  const childrenByParent = new Map<string, CampaignRunInput[]>()
  for (const run of sortedRuns) {
    if (!run.parentRunId) continue
    const list = childrenByParent.get(run.parentRunId) ?? []
    list.push(run)
    childrenByParent.set(run.parentRunId, list)
  }
  const labels = new Map<string, string>()
  for (const siblings of childrenByParent.values()) {
    if (siblings.length < 2) continue
    siblings.forEach((sibling, index) => {
      labels.set(sibling.id, branchLabelForIndex(index))
    })
  }
  return labels
}

function groupCampaignRuns(runs: readonly CampaignRunInput[]): Map<string, CampaignRunInput[]> {
  const referencedParentIds = new Set(
    runs.map((run) => run.parentRunId).filter((id): id is string => Boolean(id))
  )
  const grouped = new Map<string, CampaignRunInput[]>()
  for (const run of runs) {
    const campaignId =
      run.campaignId ?? run.parentRunId ?? (referencedParentIds.has(run.id) ? run.id : undefined)
    if (!campaignId) continue
    const list = grouped.get(campaignId) ?? []
    list.push(run)
    grouped.set(campaignId, list)
  }
  return grouped
}

export function buildCampaignRoundChain(runs: readonly CampaignRunInput[]): CampaignRoundChain[] {
  const grouped = groupCampaignRuns(runs)
  const chains: Array<{ earliestCreatedAt: string; chain: CampaignRoundChain }> = []
  for (const [campaignId, members] of grouped.entries()) {
    const isMultiRound =
      members.length > 1 ||
      members.some((run) => Boolean(run.parentRunId) || (run.roundIndex ?? 1) > 1)
    if (!isMultiRound) continue
    const sorted = [...members].sort(compareCampaignRuns)
    const branchLabels = buildBranchLabelMap(sorted)
    const earliestCreatedAt = sorted.reduce(
      (earliest, run) => (run.createdAt < earliest ? run.createdAt : earliest),
      sorted[0]!.createdAt
    )
    chains.push({
      earliestCreatedAt,
      chain: {
        campaignId,
        rounds: sorted.map((run) => {
          const branchLabel = branchLabels.get(run.id)
          return {
            runId: run.id,
            roundIndex: run.roundIndex ?? 1,
            ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
            goal: run.goal,
            status: run.status,
            ...(branchLabel ? { branchLabel } : {})
          }
        })
      }
    })
  }
  return chains
    .sort((left, right) => {
      const timeDiff = left.earliestCreatedAt.localeCompare(right.earliestCreatedAt)
      return timeDiff !== 0 ? timeDiff : left.chain.campaignId.localeCompare(right.chain.campaignId)
    })
    .map((entry) => entry.chain)
}
