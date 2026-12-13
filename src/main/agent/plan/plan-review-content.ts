import {
  type PlanCapabilityRef,
  type PlanMethodIntent,
  type PlanSpec,
  type PlanStep
} from '../../../shared/planRunTypes'
import { planStepAgent } from './model/plan-step-agent'
import { truncateUtf8 } from './model/utf8-truncate'

const MAX_STEP_REVIEW_BYTES = 2_000
const MAX_GOAL_REVIEW_BYTES = 8_000
const MAX_DELIVERY_REVIEW_BYTES = 4_096

function formatCapabilityRef(ref: PlanCapabilityRef): string {
  if (ref.kind === 'mcp') return `mcp:${ref.server}/${ref.tool}`
  if (ref.kind === 'wrapper' || ref.kind === 'skill') {
    const src = ref.source ? `[${ref.source}] ` : ''
    const ver = ref.versionConstraint ? `@${ref.versionConstraint}` : ''
    return `${ref.kind}:${src}${ref.id}${ver}`
  }
  return ref.id ? `${ref.kind}:${ref.id}` : ref.kind
}

function formatMethodIntentTarget(target: PlanMethodIntent['target']): string {
  if (target.kind === 'methodology') {
    const conds = target.conditions?.length ? ` (${target.conditions.join(', ')})` : ''
    return `methodology:${target.name}${conds}`
  }
  return formatCapabilityRef(target)
}

function methodIntentsSummary(spec: PlanSpec): string[] {
  if (!spec.methodIntents?.length) return []
  const lines = spec.methodIntents.map((intent) => {
    const scopeParts: string[] = []
    if (intent.scope?.stepIds?.length) scopeParts.push(`steps: ${intent.scope.stepIds.join(', ')}`)
    if (intent.scope?.inputPaths?.length) {
      scopeParts.push(`inputs: ${intent.scope.inputPaths.join(', ')}`)
    }
    if (intent.scope?.deliverables?.length) {
      scopeParts.push(`deliverables: ${intent.scope.deliverables.join(', ')}`)
    }
    const scopeText = scopeParts.length > 0 ? ` — ${scopeParts.join('; ')}` : ''
    return `- [${intent.mode}] ${intent.id}: ${formatMethodIntentTarget(intent.target)} (source: ${intent.source})${scopeText}`
  })
  return [`## Method constraints\n\n${lines.join('\n')}`]
}

function stepReview(step: PlanStep, index: number): string {
  const metadata = [
    `depends on: ${step.dependsOn.join(', ') || 'none'}`,
    ...(step.hypothesisIds?.length ? [`hypotheses: ${step.hypothesisIds.join(', ')}`] : []),
    `agent: ${planStepAgent(step)}`,
    ...(step.route
      ? [
          step.route.selection
            ? `route: ${step.route.selection} ${formatCapabilityRef(step.route.capability)}`
            : `route: ${formatCapabilityRef(step.route.capability)}`
        ]
      : []),
    ...(step.guidanceSkills?.length
      ? [`guidance skills: ${step.guidanceSkills.join(', ')}`]
      : [])
  ].join(' · ')
  const body = truncateUtf8(
    `${step.instructions}\n\nAcceptance: ${step.acceptance}`,
    MAX_STEP_REVIEW_BYTES
  )
  return `## ${index + 1}. ${step.title} (${step.id})\n\n${metadata}\n\n${body}`
}

function literatureReviewSummary(spec: PlanSpec): string[] {
  if (!spec.literatureReview) return []
  const status = spec.literatureReview.needed ? 'performed' : 'skipped'
  const parts = [`Literature review (${status}): ${spec.literatureReview.rationale}`]
  if (spec.literatureReview.verificationStatus) {
    parts.push(`Verification: ${spec.literatureReview.verificationStatus}`)
  }
  if (spec.literatureReview.databases?.length) {
    parts.push(`Sources: ${spec.literatureReview.databases.join(', ')}`)
  }
  if (spec.literatureReview.synthesis) {
    parts.push(`Synthesis: ${spec.literatureReview.synthesis}`)
  }
  if (spec.literatureReview.references?.length) {
    parts.push(`References: ${spec.literatureReview.references.join('; ')}`)
  }
  return [parts.join(' | ')]
}

function hypothesesSummary(spec: PlanSpec): string[] {
  if (!spec.hypotheses?.length) return []
  const lines = spec.hypotheses.map((item) => {
    const marker = item.selected ? '[selected]' : '[unselected]'
    const details: string[] = []
    if (item.statisticalUnit) details.push(`unit: ${item.statisticalUnit}`)
    if (item.mechanism) details.push(`mechanism: ${item.mechanism}`)
    if (item.prediction) details.push(`prediction: ${item.prediction}`)
    if (item.testCriteria) details.push(`test: ${item.testCriteria}`)
    if (item.falsificationCriteria) details.push(`falsification: ${item.falsificationCriteria}`)
    if (item.confounders?.length) details.push(`confounders: ${item.confounders.join(', ')}`)
    return details.length > 0
      ? `- ${marker} ${item.id}: ${item.statement} — ${details.join('; ')}`
      : `- ${marker} ${item.id}: ${item.statement}`
  })
  return [`## Hypotheses\n\n${lines.join('\n')}`]
}

function deliverablesSummary(spec: PlanSpec): string[] {
  if (!spec.deliverables?.length) return []
  const listing = spec.deliverables.map((path) => `- ${JSON.stringify(path)}`).join('\n')
  // Structured review always has the complete paths. Avoid letting an unusually
  // long declaration exceed the existing host Markdown payload budget.
  const summary =
    truncateUtf8(listing, MAX_DELIVERY_REVIEW_BYTES) === listing
      ? listing
      : `${spec.deliverables.length} final files (exact paths in the structured plan).`
  return [`## Final deliverables\n\n${summary}`]
}

export interface PlanMethodIntentDiff {
  readonly added: readonly PlanMethodIntent[]
  readonly removed: readonly PlanMethodIntent[]
  readonly changed: readonly { readonly previous: PlanMethodIntent; readonly next: PlanMethodIntent }[]
}

function formatMethodIntentScope(scope: PlanMethodIntent['scope']): string {
  if (!scope) return ''
  const parts: string[] = []
  if (scope.stepIds?.length) parts.push(`steps: ${scope.stepIds.join(', ')}`)
  if (scope.inputPaths?.length) parts.push(`inputs: ${scope.inputPaths.join(', ')}`)
  if (scope.deliverables?.length) parts.push(`deliverables: ${scope.deliverables.join(', ')}`)
  return parts.join('; ')
}

function canonicalizeMethodIntent(intent: PlanMethodIntent): string {
  const dedupSort = (items: readonly string[]): string[] => [...new Set(items)].sort()
  const scope = intent.scope
    ? {
        ...(intent.scope.stepIds?.length ? { stepIds: dedupSort(intent.scope.stepIds) } : {}),
        ...(intent.scope.inputPaths?.length
          ? { inputPaths: dedupSort(intent.scope.inputPaths) }
          : {}),
        ...(intent.scope.deliverables?.length
          ? { deliverables: dedupSort(intent.scope.deliverables) }
          : {})
      }
    : {}
  const target =
    intent.target.kind === 'methodology'
      ? {
          kind: 'methodology',
          name: intent.target.name,
          ...(intent.target.conditions?.length
            ? { conditions: dedupSort(intent.target.conditions) }
            : {})
        }
      : intent.target.kind === 'mcp'
        ? {
            kind: 'mcp',
            server: intent.target.server,
            tool: intent.target.tool,
            ...(intent.target.source ? { source: intent.target.source } : {}),
            ...(intent.target.packageId ? { packageId: intent.target.packageId } : {}),
            ...(intent.target.versionConstraint
              ? { versionConstraint: intent.target.versionConstraint }
              : {}),
            ...(intent.target.entryFingerprint
              ? { entryFingerprint: intent.target.entryFingerprint }
              : {})
          }
        : {
            kind: intent.target.kind,
            id: intent.target.id ?? '',
            ...(intent.target.source ? { source: intent.target.source } : {}),
            ...(intent.target.packageId ? { packageId: intent.target.packageId } : {}),
            ...(intent.target.versionConstraint
              ? { versionConstraint: intent.target.versionConstraint }
              : {}),
            ...(intent.target.entryFingerprint
              ? { entryFingerprint: intent.target.entryFingerprint }
              : {})
          }
  return JSON.stringify({
    id: intent.id,
    mode: intent.mode,
    target,
    scope
  })
}

export function diffPlanMethodIntents(
  previous: readonly PlanMethodIntent[] | undefined,
  next: readonly PlanMethodIntent[] | undefined
): PlanMethodIntentDiff {
  const prevMap = new Map((previous ?? []).map((item) => [item.id, item]))
  const nextMap = new Map((next ?? []).map((item) => [item.id, item]))
  const added: PlanMethodIntent[] = []
  const removed: PlanMethodIntent[] = []
  const changed: { previous: PlanMethodIntent; next: PlanMethodIntent }[] = []
  for (const [id, item] of nextMap) {
    const prev = prevMap.get(id)
    if (!prev) {
      added.push(item)
    } else if (canonicalizeMethodIntent(prev) !== canonicalizeMethodIntent(item)) {
      changed.push({ previous: prev, next: item })
    }
  }
  for (const [id, item] of prevMap) {
    if (!nextMap.has(id)) removed.push(item)
  }
  return { added, removed, changed }
}

export function planReviewContent(
  spec: PlanSpec,
  options?: { readonly previousMethodIntents?: readonly PlanMethodIntent[] }
): string {
  const diffSection: string[] = []
  if (options?.previousMethodIntents) {
    const diff = diffPlanMethodIntents(options.previousMethodIntents, spec.methodIntents)
    const fmt = (i: PlanMethodIntent): string => {
      const scope = formatMethodIntentScope(i.scope)
      return scope
        ? `${i.mode} ${formatMethodIntentTarget(i.target)} [${scope}]`
        : `${i.mode} ${formatMethodIntentTarget(i.target)}`
    }
    const lines = [
      ...diff.added.map((i) => `- [added] ${i.id}: ${fmt(i)}`),
      ...diff.changed.map(
        ({ previous, next }) => `- [changed] ${next.id}: ${fmt(previous)} -> ${fmt(next)}`
      ),
      ...diff.removed.map((i) => `- [removed] ${i.id}: ${fmt(i)}`)
    ]
    if (lines.length > 0) {
      diffSection.push(`## Method constraint changes\n\n${lines.join('\n')}`)
    }
  }
  return [
    `# ${truncateUtf8(spec.goal, MAX_GOAL_REVIEW_BYTES)}`,
    ...(spec.researchQuestion ? [`Research question: ${spec.researchQuestion}`] : []),
    ...literatureReviewSummary(spec),
    ...hypothesesSummary(spec),
    ...methodIntentsSummary(spec),
    ...diffSection,
    ...deliverablesSummary(spec),
    ...spec.steps.map(stepReview)
  ].join('\n\n')
}
