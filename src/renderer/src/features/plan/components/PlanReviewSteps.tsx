import { Box, Stack, Typography } from '@mui/material'

import type {
  PlanSpec,
  PlanStep,
  PlanStepAccess,
  PlanStepCapability,
  PlanStepInputContract,
  PlanStepVerificationCheck
} from '../../../../../shared/planRunTypes'
import { planCopy } from '../lib/planCopy'
import {
  effectivePlanStepCapabilities,
  isStepAccessEditable,
  type PlanCapabilityOverrides
} from '../lib/planReview'
import {
  resolvePlanStepCapabilities,
  planStepAccessFromCapabilities
} from '../../../../../shared/planRunTypes'
import { useUiLanguage } from '../../../lib/i18n'
import { PlanAccessMark } from './PlanAccessMark'
import { PlanStepAgentBadge } from './PlanStepAgentBadge'
import { PlanTimelineStep } from './PlanTimeline'

function formatObjectiveCheck(check: PlanStepVerificationCheck): string {
  switch (check.kind) {
    case 'file_exists':
      return planCopy.checkFileExists(check.path)
    case 'non_empty_file':
      return planCopy.checkNonEmptyFile(check.path)
    case 'json_valid':
      return planCopy.checkJsonValid(check.path)
    case 'table_schema': {
      const parts: string[] = []
      if (check.format) parts.push(check.format.toUpperCase())
      if (check.minDataRows !== undefined) parts.push(`>=${check.minDataRows} rows`)
      if (check.minColumns !== undefined) parts.push(`>=${check.minColumns} cols`)
      if (check.requiredColumns?.length) parts.push(check.requiredColumns.join(', '))
      return planCopy.checkTableSchema(check.path, parts.join('; '))
    }
  }
}

function formatInputContract(contract: PlanStepInputContract): string {
  const rules: string[] = []
  if (contract.expectedReferenceAssembly) {
    rules.push(planCopy.contractExpectedReference(contract.expectedReferenceAssembly))
  }
  if (contract.mustMatchReferenceWith) {
    rules.push(planCopy.contractMatchReference(contract.mustMatchReferenceWith))
  }
  if (contract.requiredMatrixSemantics?.length) {
    rules.push(planCopy.contractMatrixSemantics(contract.requiredMatrixSemantics.join(', ')))
  }
  if (contract.requireSampleMatchWith) {
    rules.push(planCopy.contractMatchSamples(contract.requireSampleMatchWith))
  }
  if (contract.requireDonorMapping) {
    rules.push(planCopy.contractDonorMapping)
  }
  return rules.length > 0 ? `${contract.path} (${rules.join('; ')})` : contract.path
}

function PlanStepChecksAndContracts({ step }: { step: PlanStep }): React.JSX.Element {
  return (
    <>
      {step.checks?.length ? (
        <>
          <Typography variant="caption" sx={{ pt: 0.5, fontWeight: 700 }}>
            {planCopy.objectiveChecks}
          </Typography>
          <Box
            component="ul"
            data-phi-plan-step-checks={step.id}
            sx={{ m: 0, pl: 2, typography: 'body2', minWidth: 0, overflowWrap: 'anywhere' }}
          >
            {step.checks.map((check, checkIndex) => (
              <Box
                component="li"
                key={`${check.kind}:${check.path}:${checkIndex}`}
                sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
              >
                {formatObjectiveCheck(check)}
              </Box>
            ))}
          </Box>
        </>
      ) : null}
      {step.inputContracts?.length ? (
        <>
          <Typography variant="caption" sx={{ pt: 0.5, fontWeight: 700 }}>
            {planCopy.inputContracts}
          </Typography>
          <Box
            component="ul"
            data-phi-plan-step-input-contracts={step.id}
            sx={{ m: 0, pl: 2, typography: 'body2', minWidth: 0, overflowWrap: 'anywhere' }}
          >
            {step.inputContracts.map((contract, contractIndex) => (
              <Box
                component="li"
                key={`${contract.path}:${contractIndex}`}
                sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
              >
                {formatInputContract(contract)}
              </Box>
            ))}
          </Box>
        </>
      ) : null}
    </>
  )
}

function PlanStepDetails({ step }: { step: PlanStep }): React.JSX.Element {
  return (
    <Box component="details" data-phi-plan-step-details={step.id} sx={{ minWidth: 0 }}>
      <Box
        component="summary"
        aria-label={planCopy.expandStepDetails(step.title)}
        sx={{
          cursor: 'pointer',
          color: 'text.secondary',
          typography: 'caption',
          minWidth: 0,
          overflowWrap: 'anywhere'
        }}
      >
        {planCopy.stepDetails}
      </Box>
      <Box
        data-phi-plan-step-details-scroll={step.id}
        sx={{
          mt: 0.75,
          maxHeight: 'min(30vh, 240px)',
          overflowY: 'auto',
          overflowX: 'hidden',
          overscrollBehaviorY: 'contain',
          pr: 0.5,
          minWidth: 0
        }}
      >
        <Stack spacing={0.5} sx={{ minWidth: 0 }}>
          <Typography variant="caption" sx={{ fontWeight: 700 }}>
            {planCopy.instructions}
          </Typography>
          <Typography
            variant="body2"
            sx={{ whiteSpace: 'pre-wrap', minWidth: 0, overflowWrap: 'anywhere' }}
          >
            {step.instructions}
          </Typography>
          <Typography variant="caption" sx={{ pt: 0.5, fontWeight: 700 }}>
            {planCopy.acceptanceCriteria}
          </Typography>
          <Typography
            variant="body2"
            sx={{ whiteSpace: 'pre-wrap', minWidth: 0, overflowWrap: 'anywhere' }}
          >
            {step.acceptance}
          </Typography>
          <PlanStepChecksAndContracts step={step} />
        </Stack>
      </Box>
    </Box>
  )
}

function PlanReviewStep({
  step,
  index,
  isLast,
  stepNumbers,
  effectiveAccess,
  effectiveCapabilities,
  overridden,
  onToggleAccess,
  onToggleCapability
}: {
  step: PlanStep
  index: number
  isLast: boolean
  stepNumbers: ReadonlyMap<string, number>
  effectiveAccess: PlanStepAccess
  effectiveCapabilities: PlanStepCapability[]
  onToggleCapability?: ((capability: Exclude<PlanStepCapability, 'read'>) => void) | undefined
  overridden: boolean
  onToggleAccess?: (() => void) | undefined
}): React.JSX.Element {
  // Step ids are for the model; people read the plan by its numbering.
  const dependencies = step.dependsOn.map((id) => String(stepNumbers.get(id) ?? id))
  const hasMeta = dependencies.length > 0 || Boolean(step.hypothesisIds?.length)
  return (
    <Box component="li" sx={{ listStyle: 'none', minWidth: 0 }}>
      <PlanTimelineStep
        isLast={isLast}
        tone="pending"
        index={index}
        title={`${index + 1}. ${step.title}`}
        titleEnd={
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            <PlanAccessMark
              access={effectiveAccess}
              capabilities={effectiveCapabilities}
              stepId={onToggleAccess || onToggleCapability ? step.id : undefined}
              overridden={onToggleAccess || onToggleCapability ? overridden : undefined}
              onToggle={onToggleAccess}
              onToggleCapability={onToggleCapability}
            />
            <PlanStepAgentBadge agent={step.agent} />
          </Stack>
        }
        meta={
          hasMeta ? (
            <Stack
              direction="row"
              spacing={0.75}
              useFlexGap
              sx={{ alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}
            >
              {dependencies.length > 0 ? (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
                >
                  {planCopy.dependencies(dependencies.join(', '))}
                </Typography>
              ) : null}
              {step.hypothesisIds?.length ? (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  data-phi-plan-step-hypotheses={step.id}
                  sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
                >
                  {planCopy.testsHypotheses(step.hypothesisIds.join(', '))}
                </Typography>
              ) : null}
            </Stack>
          ) : undefined
        }
      >
        <PlanStepDetails step={step} />
      </PlanTimelineStep>
    </Box>
  )
}

function PlanLiteratureReviewSection({
  review
}: {
  review: NonNullable<PlanSpec['literatureReview']>
}): React.JSX.Element {
  return (
    <Box data-phi-plan-literature-review sx={{ mb: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography
        variant="body2"
        component="p"
        sx={{ m: 0, whiteSpace: 'pre-wrap', minWidth: 0, overflowWrap: 'anywhere' }}
      >
        <strong>
          {review.needed ? planCopy.literatureReviewPerformed : planCopy.literatureReviewSkipped}
        </strong>{' '}
        {review.rationale}
        {review.references?.length ? ` (${review.references.join('; ')})` : ''}
        {review.verificationStatus
          ? ` [${review.verificationStatus === 'verified' ? planCopy.literatureVerified : planCopy.literatureUnverifiedOffline}]`
          : ''}
      </Typography>
      {review.databases?.length ? (
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ display: 'block', minWidth: 0, overflowWrap: 'anywhere' }}
        >
          {planCopy.literatureSources(review.databases.join(', '))}
        </Typography>
      ) : null}
      {review.synthesis ? (
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ display: 'block', whiteSpace: 'pre-wrap', minWidth: 0, overflowWrap: 'anywhere' }}
        >
          {planCopy.literatureSynthesis(review.synthesis)}
        </Typography>
      ) : null}
    </Box>
  )
}

function PlanHypothesesSection({
  hypotheses
}: {
  hypotheses: NonNullable<PlanSpec['hypotheses']>
}): React.JSX.Element {
  return (
    <Box data-phi-plan-hypotheses sx={{ mb: 1.25, minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography variant="caption" sx={{ fontWeight: 700, display: 'block', mb: 0.25 }}>
        {planCopy.hypotheses}
      </Typography>
      <Box
        component="ul"
        sx={{ m: 0, pl: 2, typography: 'body2', minWidth: 0, overflowWrap: 'anywhere' }}
      >
        {hypotheses.map((hypothesis) => {
          const details = [
            hypothesis.statisticalUnit
              ? planCopy.hypothesisStatisticalUnit(hypothesis.statisticalUnit)
              : '',
            hypothesis.mechanism ? planCopy.hypothesisMechanism(hypothesis.mechanism) : '',
            hypothesis.prediction ? planCopy.hypothesisPrediction(hypothesis.prediction) : '',
            hypothesis.testCriteria ? planCopy.hypothesisTestCriteria(hypothesis.testCriteria) : '',
            hypothesis.falsificationCriteria
              ? planCopy.hypothesisFalsification(hypothesis.falsificationCriteria)
              : '',
            hypothesis.confounders?.length
              ? planCopy.hypothesisConfounders(hypothesis.confounders.join(', '))
              : ''
          ].filter(Boolean)
          return (
            <Box component="li" key={hypothesis.id} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <strong>
                [{hypothesis.selected ? planCopy.hypothesisSelected : planCopy.hypothesisCandidate}]
              </strong>{' '}
              {hypothesis.id}: {hypothesis.statement}
              {details.length > 0 ? ` — ${details.join('; ')}` : ''}
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}

export type PlanReviewStepsProps = {
  plan: PlanSpec
  accessOverrides?: Readonly<Record<string, PlanStepAccess>> | undefined
  capabilityOverrides?: Readonly<PlanCapabilityOverrides> | undefined
  onToggleStepCapability?:
    | ((step: PlanStep, index: number, capability: Exclude<PlanStepCapability, 'read'>) => void)
    | undefined
  lockedStepIds?: ReadonlySet<string> | undefined
  onToggleStepAccess?: ((step: PlanStep, index: number) => void) | undefined
}

export function PlanReviewSteps({
  plan,
  accessOverrides,
  capabilityOverrides,
  lockedStepIds,
  onToggleStepAccess,
  onToggleStepCapability
}: PlanReviewStepsProps): React.JSX.Element {
  useUiLanguage()
  const stepNumbers = new Map(plan.steps.map((step, index) => [step.id, index + 1]))
  return (
    <Box sx={{ minWidth: 0 }}>
      {plan.researchQuestion ? (
        <Typography
          variant="body2"
          component="p"
          sx={{ mb: 1, whiteSpace: 'pre-wrap', minWidth: 0, overflowWrap: 'anywhere' }}
        >
          <strong>{planCopy.researchQuestion}</strong> {plan.researchQuestion}
        </Typography>
      ) : null}
      {plan.literatureReview ? (
        <PlanLiteratureReviewSection review={plan.literatureReview} />
      ) : null}
      {plan.hypotheses?.length ? <PlanHypothesesSection hypotheses={plan.hypotheses} /> : null}
      {plan.deliverables?.length ? (
        <Box sx={{ mb: 1, minWidth: 0 }}>
          <Typography variant="caption" sx={{ fontWeight: 700 }}>
            {planCopy.finalDeliverables}
          </Typography>
          <Box
            component="ul"
            data-phi-plan-deliverables
            sx={{ m: 0, pl: 2, typography: 'body2', overflowWrap: 'anywhere' }}
          >
            {plan.deliverables.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </Box>
        </Box>
      ) : null}
      <Box component="ol" data-phi-plan-steps sx={{ m: 0, p: 0, listStyle: 'none', minWidth: 0 }}>
        {plan.steps.map((step, index) => {
          const effectiveCapabilities = effectivePlanStepCapabilities(
            step,
            capabilityOverrides,
            accessOverrides
          )
          const effectiveAccess = planStepAccessFromCapabilities(effectiveCapabilities)
          const overridden =
            effectiveCapabilities.join(',') !== resolvePlanStepCapabilities(step).join(',')
          const editable =
            Boolean(onToggleStepAccess || onToggleStepCapability) &&
            isStepAccessEditable(step, lockedStepIds)
          return (
            <PlanReviewStep
              key={step.id}
              step={step}
              index={index}
              isLast={index === plan.steps.length - 1}
              stepNumbers={stepNumbers}
              effectiveAccess={effectiveAccess}
              effectiveCapabilities={effectiveCapabilities}
              overridden={overridden}
              onToggleCapability={
                editable && onToggleStepCapability
                  ? (capability) => onToggleStepCapability(step, index, capability)
                  : undefined
              }
              onToggleAccess={
                editable && onToggleStepAccess ? () => onToggleStepAccess(step, index) : undefined
              }
            />
          )
        })}
      </Box>
    </Box>
  )
}
