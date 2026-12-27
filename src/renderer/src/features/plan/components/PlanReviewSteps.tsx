import { Box, Stack, Typography } from '@mui/material'
import { memo, useMemo } from 'react'

import {
  LEGACY_PLAN_SPEC_VERSION,
  type PlanCapabilityRef,
  type PlanMethodIntent,
  type PlanMethodRef,
  type PlanSpec,
  type PlanStep,
  type PlanStepInputContract,
  type PlanStepRoute,
  type PlanStepVerificationCheck
} from '../../../../../shared/planRunTypes'
import { planCopy } from '../lib/planCopy'
import { computeMethodIntentDiffForUi } from '../lib/planMethodIntentDiff'
import { legacyPlanStepCapabilities } from '../lib/planReview'
import { useUiLanguage } from '../../../lib/i18n'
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

const PlanStepChecksAndContracts = memo(function PlanStepChecksAndContracts({
  step
}: {
  step: PlanStep
}): React.JSX.Element {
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
})

const PlanStepDetails = memo(function PlanStepDetails({
  step
}: {
  step: PlanStep
}): React.JSX.Element {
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
})

function formatCapabilityOrMethodTarget(target: PlanCapabilityRef | PlanMethodRef): string {
  if (target.kind === 'methodology') {
    const cond = target.conditions?.length ? ` (${target.conditions.join(', ')})` : ''
    return `${target.name}${cond}`
  }
  const sourceSuffix = target.source ? ` [${target.source}]` : ''
  const versionSuffix = target.versionConstraint ? `@${target.versionConstraint}` : ''
  const fpSuffix = target.entryFingerprint ? `#${target.entryFingerprint}` : ''
  if (target.kind === 'mcp') {
    return `mcp:${target.server ?? '*'}/${target.tool ?? '*'}${sourceSuffix}${versionSuffix}`
  }
  return `${target.kind}:${target.id ?? target.packageId ?? '*'}${versionSuffix}${fpSuffix}${sourceSuffix}`
}

function formatStepRoute(route: PlanStepRoute): string {
  const target = formatCapabilityOrMethodTarget(route.capability)
  return route.selection ? `${target} (${planCopy.stepRouteSelection(route.selection)})` : target
}

const PlanMethodIntentsSection = memo(function PlanMethodIntentsSection({
  intents,
  stepNumbers
}: {
  intents: readonly PlanMethodIntent[]
  stepNumbers: ReadonlyMap<string, number>
}): React.JSX.Element {
  return (
    <Box data-phi-plan-method-intents sx={{ mb: 1.25, minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography variant="caption" sx={{ fontWeight: 700, display: 'block', mb: 0.25 }}>
        {planCopy.methodConstraints}
      </Typography>
      <Box
        component="ul"
        sx={{ m: 0, pl: 2, typography: 'body2', minWidth: 0, overflowWrap: 'anywhere' }}
      >
        {intents.map((intent) => {
          const scopeParts = [
            intent.scope?.stepIds?.length
              ? planCopy.methodConstraintScopeSteps(
                  intent.scope.stepIds.map((id) => String(stepNumbers.get(id) ?? id)).join(', ')
                )
              : '',
            intent.scope?.inputPaths?.length
              ? planCopy.methodConstraintScopeInputs(intent.scope.inputPaths.join(', '))
              : '',
            intent.scope?.deliverables?.length
              ? planCopy.methodConstraintScopeDeliverables(intent.scope.deliverables.join(', '))
              : ''
          ].filter(Boolean)
          return (
            <Box
              component="li"
              key={intent.id}
              data-phi-plan-method-intent={intent.id}
              data-phi-plan-method-intent-mode={intent.mode}
              sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
            >
              <strong>[{planCopy.methodConstraintMode(intent.mode)}]</strong>{' '}
              {formatCapabilityOrMethodTarget(intent.target)}
              {scopeParts.length > 0 ? ` — ${scopeParts.join('; ')}` : ''}
            </Box>
          )
        })}
      </Box>
    </Box>
  )
})

const PlanReviewStepMeta = memo(function PlanReviewStepMeta({
  step,
  dependencies,
  legacy
}: {
  step: PlanStep
  dependencies: readonly string[]
  legacy: boolean
}): React.JSX.Element {
  return (
    <Stack
      direction="row"
      spacing={0.75}
      useFlexGap
      sx={{ alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}
    >
      {legacy ? (
        <Typography variant="caption" color="text.secondary" data-phi-legacy-plan-step={step.id}>
          {planCopy.legacyStepCapabilities(legacyPlanStepCapabilities(step))}
        </Typography>
      ) : null}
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
      {step.route ? (
        <Typography
          variant="caption"
          color="text.secondary"
          data-phi-plan-step-route={step.id}
          sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
        >
          {planCopy.stepRoute(formatStepRoute(step.route))}
        </Typography>
      ) : null}
      {step.guidanceSkills?.length ? (
        <Typography
          variant="caption"
          color="text.secondary"
          data-phi-plan-step-guidance-skills={step.id}
          sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
        >
          {planCopy.stepGuidanceSkills(step.guidanceSkills.join(', '))}
        </Typography>
      ) : null}
    </Stack>
  )
})

const PlanReviewStep = memo(function PlanReviewStep({
  step,
  index,
  isLast,
  stepNumbers,
  legacy
}: {
  step: PlanStep
  index: number
  isLast: boolean
  stepNumbers: ReadonlyMap<string, number>
  legacy: boolean
}): React.JSX.Element {
  const dependencies = useMemo(
    () => step.dependsOn.map((id) => String(stepNumbers.get(id) ?? id)),
    [step.dependsOn, stepNumbers]
  )
  const hasMeta =
    legacy ||
    dependencies.length > 0 ||
    Boolean(step.hypothesisIds?.length) ||
    Boolean(step.route) ||
    Boolean(step.guidanceSkills?.length)
  return (
    <Box component="li" sx={{ listStyle: 'none', minWidth: 0 }}>
      <PlanTimelineStep
        isLast={isLast}
        tone="pending"
        index={index}
        title={`${index + 1}. ${step.title}`}
        titleEnd={<PlanStepAgentBadge agent={step.agent} />}
        meta={
          hasMeta ? (
            <PlanReviewStepMeta step={step} dependencies={dependencies} legacy={legacy} />
          ) : undefined
        }
      >
        <PlanStepDetails step={step} />
      </PlanTimelineStep>
    </Box>
  )
})

const PlanLiteratureReviewSection = memo(function PlanLiteratureReviewSection({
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
})

const PlanHypothesesSection = memo(function PlanHypothesesSection({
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
})

function formatDiffIntentSummary(
  intent: PlanMethodIntent,
  stepNumbers: ReadonlyMap<string, number>
): string {
  const targetLabel = formatCapabilityOrMethodTarget(intent.target)
  const scopeParts: string[] = []
  if (intent.scope?.stepIds?.length) {
    const labels = intent.scope.stepIds.map((id) =>
      stepNumbers.has(id) ? `#${stepNumbers.get(id)}` : id
    )
    scopeParts.push(planCopy.methodConstraintScopeSteps(labels.join(', ')))
  }
  if (intent.scope?.inputPaths?.length) {
    scopeParts.push(planCopy.methodConstraintScopeInputs(intent.scope.inputPaths.join(', ')))
  }
  if (intent.scope?.deliverables?.length) {
    scopeParts.push(
      planCopy.methodConstraintScopeDeliverables(intent.scope.deliverables.join(', '))
    )
  }
  const base = `${planCopy.methodConstraintMode(intent.mode)} ${targetLabel}`
  return scopeParts.length > 0 ? `${base} (${scopeParts.join('; ')})` : base
}

const PlanMethodIntentDiffSection = memo(function PlanMethodIntentDiffSection({
  previous,
  next,
  stepNumbers
}: {
  previous: readonly PlanMethodIntent[]
  next: readonly PlanMethodIntent[]
  stepNumbers: ReadonlyMap<string, number>
}): React.JSX.Element | null {
  const entries = useMemo(() => computeMethodIntentDiffForUi(previous, next), [next, previous])
  if (entries.length === 0) return null
  return (
    <Box data-phi-plan-method-intent-diff sx={{ mb: 1.25, minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography variant="caption" sx={{ fontWeight: 700, display: 'block', mb: 0.25 }}>
        {planCopy.methodConstraintChanges}
      </Typography>
      <Box component="ul" sx={{ m: 0, pl: 2, typography: 'body2', minWidth: 0 }}>
        {entries.map((entry) => {
          const label =
            entry.kind === 'added'
              ? planCopy.methodConstraintDiffAdded
              : entry.kind === 'changed'
                ? planCopy.methodConstraintDiffChanged
                : planCopy.methodConstraintDiffRemoved
          const text =
            entry.kind === 'changed' && entry.previous && entry.next
              ? `${entry.id}: ${formatDiffIntentSummary(entry.previous, stepNumbers)} → ${formatDiffIntentSummary(entry.next, stepNumbers)}`
              : `${entry.id}: ${formatDiffIntentSummary((entry.next ?? entry.previous)!, stepNumbers)}`
          return (
            <Box
              component="li"
              key={`${entry.kind}:${entry.id}`}
              sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
            >
              <strong>[{label}]</strong> {text}
            </Box>
          )
        })}
      </Box>
    </Box>
  )
})

export type PlanReviewStepsProps = {
  plan: PlanSpec
  previousMethodIntents?: readonly PlanMethodIntent[]
}

const EMPTY_METHOD_INTENTS: readonly PlanMethodIntent[] = []

const PlanReviewOverview = memo(function PlanReviewOverview({
  plan,
  previousMethodIntents,
  stepNumbers
}: {
  plan: PlanReviewStepsProps['plan']
  previousMethodIntents: PlanReviewStepsProps['previousMethodIntents']
  stepNumbers: ReadonlyMap<string, number>
}): React.JSX.Element {
  return (
    <Box
      data-phi-plan-overview-scroll
      sx={{
        mb: 1.25,
        pb: plan.steps.length > 0 ? 1 : 0,
        borderBottom: plan.steps.length > 0 ? '1px solid' : 'none',
        borderColor: 'divider',
        maxHeight: 'min(24vh, 180px)',
        overflowY: 'auto',
        overflowX: 'hidden',
        pr: 0.5,
        minWidth: 0
      }}
    >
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
      {plan.methodIntents?.length ? (
        <PlanMethodIntentsSection intents={plan.methodIntents} stepNumbers={stepNumbers} />
      ) : null}
      {previousMethodIntents ? (
        <PlanMethodIntentDiffSection
          previous={previousMethodIntents}
          next={plan.methodIntents ?? EMPTY_METHOD_INTENTS}
          stepNumbers={stepNumbers}
        />
      ) : null}
      {plan.deliverables?.length ? (
        <Box sx={{ mb: 0.25, minWidth: 0 }}>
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
    </Box>
  )
})

function hasPlanOverview(
  plan: PlanReviewStepsProps['plan'],
  previousMethodIntents: PlanReviewStepsProps['previousMethodIntents']
): boolean {
  return Boolean(
    plan.researchQuestion ||
    plan.literatureReview ||
    plan.hypotheses?.length ||
    plan.methodIntents?.length ||
    previousMethodIntents?.length ||
    plan.deliverables?.length
  )
}

export const PlanReviewSteps = memo(function PlanReviewSteps({
  plan,
  previousMethodIntents
}: PlanReviewStepsProps): React.JSX.Element {
  useUiLanguage()
  const stepNumbers = useMemo(
    () => new Map(plan.steps.map((step, index) => [step.id, index + 1])),
    [plan.steps]
  )
  const showOverview = hasPlanOverview(plan, previousMethodIntents)
  const isLegacy = plan.version === LEGACY_PLAN_SPEC_VERSION
  return (
    <Box sx={{ minWidth: 0 }}>
      {showOverview ? (
        <PlanReviewOverview
          plan={plan}
          previousMethodIntents={previousMethodIntents}
          stepNumbers={stepNumbers}
        />
      ) : null}
      <Box component="ol" data-phi-plan-steps sx={{ m: 0, p: 0, listStyle: 'none', minWidth: 0 }}>
        {plan.steps.map((step, index) => (
          <PlanReviewStep
            key={step.id}
            step={step}
            index={index}
            isLast={index === plan.steps.length - 1}
            stepNumbers={stepNumbers}
            legacy={isLegacy}
          />
        ))}
      </Box>
    </Box>
  )
})
