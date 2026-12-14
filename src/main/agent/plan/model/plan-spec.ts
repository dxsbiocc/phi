import { posix } from 'node:path'

import { isRecord } from '../../../../shared/guards'
import { normalizePlanDeliverables } from '../../../../shared/kernel-protocol/plan-deliverables'
import { MAX_DELIVERABLE_CANDIDATES } from '../../../../shared/presentedFileTypes'
import {
  isResearchQuestion,
  MAX_RESEARCH_QUESTION_LENGTH
} from '../../../../shared/kernel-protocol/research-question'
import {
  LEGACY_PLAN_SPEC_VERSION,
  LITERATURE_VERIFICATION_STATUSES,
  PLAN_CAPABILITY_KINDS,
  PLAN_CAPABILITY_SOURCES,
  PLAN_METHOD_INTENT_MODES,
  PLAN_ROUTE_SELECTIONS,
  PLAN_STEP_CAPABILITIES,
  isPlanStepCapabilityCombination,
  isSystemReadOnlyPlanAgent,
  PLAN_MAX_HYPOTHESES,
  PLAN_MAX_STEPS,
  PLAN_MAX_STEP_ACCEPTANCE_LENGTH,
  PLAN_MAX_STEP_ID_LENGTH,
  PLAN_MAX_STEP_INSTRUCTIONS_LENGTH,
  PLAN_MAX_STEP_TITLE_LENGTH,
  PLAN_SPEC_VERSION,
  PLAN_STEP_CHECK_KINDS,
  STATISTICAL_UNITS,
  type LiteratureVerificationStatus,
  type PlanAuditDecision,
  type PlanCapabilityKind,
  type PlanCapabilityRef,
  type PlanCapabilitySource,
  type PlanHypothesis,
  type PlanLiteratureReviewDecision,
  type PlanMethodIntent,
  type PlanMethodIntentMode,
  type PlanMethodRef,
  type PlanRouteSelection,
  type PlanSpec,
  type PlanStep,
  type PlanStepAccess,
  type PlanStepRoute,
  type PlanStepVerificationCheck,
  type StatisticalUnit
} from '../../../../shared/planRunTypes'
import { isScientificAuditStep } from './plan-audit-step'
import { readInputContracts } from './plan-input-contracts'
import { readHypothesisLineageFields, readPlanSpecRoundFields } from './plan-round-chain'
import { normalizePlanWritePath } from './plan-write-path'

export type PlanSpecValidationResult =
  { ok: true; spec: PlanSpec } | { ok: false; errors: string[] }

const STEP_ID_PATTERN = /^[a-z0-9-]{1,40}$/
const WINDOWS_ABSOLUTE_PATTERN = /^[a-zA-Z]:[\\/]/

function characterLength(value: string): number {
  return Array.from(value).length
}

function readRequiredString(
  value: unknown,
  field: string,
  maxLength: number | undefined,
  errors: string[]
): string {
  if (typeof value !== 'string' || !value.trim()) {
    errors.push(`${field} must be a non-empty string.`)
    return ''
  }
  const result = value.trim()
  if (maxLength !== undefined && characterLength(result) > maxLength) {
    errors.push(`${field} must be at most ${maxLength} characters.`)
  }
  return result
}

function readStringArray(value: unknown, field: string, errors: string[]): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array of strings.`)
    return []
  }
  const strings: string[] = []
  value.forEach((item, index) => {
    if (typeof item !== 'string' || !item.trim()) {
      errors.push(`${field}[${index}] must be a non-empty string.`)
      return
    }
    strings.push(item.trim())
  })
  return [...new Set(strings)]
}

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/')
}

function normalizeAbsolutePath(value: string): string {
  const normalized = posix.normalize(toPosixPath(value))
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
}

function comparableAbsolutePath(value: string): string {
  const normalized = normalizeAbsolutePath(value)
  return WINDOWS_ABSOLUTE_PATTERN.test(normalized) ? normalized.toLowerCase() : normalized
}

/** Return the root-relative form of an absolute path inside the project, or undefined. */
function relativeToProjectRoot(value: string, projectRoot: string): string | undefined {
  const root = normalizeAbsolutePath(projectRoot)
  if (!root.startsWith('/') && !WINDOWS_ABSOLUTE_PATTERN.test(root)) return undefined
  const candidate = normalizeAbsolutePath(value)
  const rootKey = comparableAbsolutePath(root)
  const candidateKey = comparableAbsolutePath(candidate)
  if (candidateKey === rootKey) return undefined
  const rootPrefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return candidateKey.startsWith(rootPrefix) ? candidate.slice(rootPrefix.length) : undefined
}

function isAbsoluteWritePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\') || WINDOWS_ABSOLUTE_PATTERN.test(value)
}

/**
 * Absolute write paths are accepted only when they resolve inside the project and are
 * stored root-relative, so the plan runs correctly on local and SSH projects alike.
 */
function normalizeWritePath(value: string, projectRoot: string | undefined): string | undefined {
  if (value.split(/[\\/]+/).includes('..')) return undefined
  if (!isAbsoluteWritePath(value)) return value
  return projectRoot ? relativeToProjectRoot(value, projectRoot) : undefined
}

function readWrites(
  value: unknown,
  label: string,
  errors: string[],
  projectRoot: string | undefined,
  allowLegacyRootAlias: boolean
): string[] | undefined {
  if (value === undefined) return undefined
  const writes = readStringArray(value, `${label}.writes`, errors)
  const normalized: string[] = []
  for (const path of writes) {
    const relative = normalizePlanWritePath(path, projectRoot, { allowLegacyRootAlias })
    if (relative === undefined) {
      errors.push(
        `${label}.writes must be a path inside the project, relative to the project root ("${path}" is outside it).`
      )
      continue
    }
    normalized.push(relative)
  }
  return [...new Set(normalized)]
}

const ALLOWED_CHECK_KINDS = new Set<string>(PLAN_STEP_CHECK_KINDS)

function readOptionalString(
  value: unknown,
  field: string,
  maxLength: number | undefined,
  errors: string[]
): string | undefined {
  if (value === undefined) return undefined
  return readRequiredString(value, field, maxLength, errors)
}

function readBoundedStringArray(
  value: unknown,
  field: string,
  maxItems: number,
  errors: string[]
): string[] | undefined {
  if (value === undefined) return undefined
  const items = readStringArray(value, field, errors)
  if (items.length > maxItems) {
    errors.push(`${field} must contain at most ${maxItems} items.`)
  }
  return items
}

function readTableSchemaCheck(
  raw: Record<string, unknown>,
  relative: string,
  itemLabel: string,
  errors: string[]
): PlanStepVerificationCheck {
  if (raw.format !== undefined && raw.format !== 'tsv' && raw.format !== 'csv') {
    errors.push(`${itemLabel}.format must be "tsv" or "csv".`)
  }
  for (const countKey of ['minDataRows', 'minColumns'] as const) {
    const count = raw[countKey]
    if (
      count !== undefined &&
      (typeof count !== 'number' || !Number.isInteger(count) || count < 0)
    ) {
      errors.push(`${itemLabel}.${countKey} must be a non-negative integer.`)
    }
  }
  const requiredColumns =
    raw.requiredColumns === undefined
      ? undefined
      : readStringArray(raw.requiredColumns, `${itemLabel}.requiredColumns`, errors)
  return {
    kind: 'table_schema',
    path: relative,
    ...(raw.format === 'tsv' || raw.format === 'csv' ? { format: raw.format } : {}),
    ...(typeof raw.minDataRows === 'number' ? { minDataRows: raw.minDataRows } : {}),
    ...(typeof raw.minColumns === 'number' ? { minColumns: raw.minColumns } : {}),
    ...(requiredColumns ? { requiredColumns } : {})
  }
}

function readSingleCheck(
  raw: unknown,
  itemLabel: string,
  errors: string[],
  projectRoot: string | undefined
): PlanStepVerificationCheck | null {
  if (!isRecord(raw)) {
    errors.push(`${itemLabel} must be an object.`)
    return null
  }
  if (typeof raw.kind !== 'string' || !ALLOWED_CHECK_KINDS.has(raw.kind)) {
    errors.push(`${itemLabel}.kind must be one of: ${PLAN_STEP_CHECK_KINDS.join(', ')}.`)
    return null
  }
  const rawPath = readRequiredString(raw.path, `${itemLabel}.path`, undefined, errors)
  if (!rawPath) return null
  const relative = normalizeWritePath(rawPath, projectRoot)
  if (relative === undefined) {
    errors.push(
      `${itemLabel}.path must be a path inside the project, relative to the project root ("${rawPath}" is outside it).`
    )
    return null
  }
  if (raw.kind === 'table_schema') return readTableSchemaCheck(raw, relative, itemLabel, errors)
  return {
    kind: raw.kind as 'file_exists' | 'non_empty_file' | 'json_valid',
    path: relative
  }
}

function readChecks(
  value: unknown,
  label: string,
  errors: string[],
  projectRoot: string | undefined
): PlanStepVerificationCheck[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    errors.push(`${label}.checks must be an array.`)
    return undefined
  }
  return value
    .map((raw, idx) => readSingleCheck(raw, `${label}.checks[${idx}]`, errors, projectRoot))
    .filter((check): check is PlanStepVerificationCheck => check !== null)
}

function readCapabilityRef(
  value: unknown,
  label: string,
  errors: string[]
): PlanCapabilityRef | undefined {
  if (!isRecord(value)) {
    errors.push(`${label} must be an object.`)
    return undefined
  }
  const kind = value.kind
  if (typeof kind !== 'string' || !(PLAN_CAPABILITY_KINDS as readonly string[]).includes(kind)) {
    errors.push(`${label}.kind must be one of ${PLAN_CAPABILITY_KINDS.join(', ')}.`)
    return undefined
  }
  const typedKind = kind as PlanCapabilityKind
  let source: PlanCapabilitySource | undefined
  if (value.source !== undefined) {
    if (
      typeof value.source !== 'string' ||
      !(PLAN_CAPABILITY_SOURCES as readonly string[]).includes(value.source)
    ) {
      errors.push(`${label}.source must be one of ${PLAN_CAPABILITY_SOURCES.join(', ')}.`)
    } else {
      source = value.source as PlanCapabilitySource
    }
  }
  const id = readOptionalString(value.id, `${label}.id`, 200, errors)
  const packageId = readOptionalString(value.packageId, `${label}.packageId`, 200, errors)
  const versionConstraint = readOptionalString(
    value.versionConstraint,
    `${label}.versionConstraint`,
    120,
    errors
  )
  const server = readOptionalString(value.server, `${label}.server`, 120, errors)
  const tool = readOptionalString(value.tool, `${label}.tool`, 200, errors)
  const entryFingerprint = readOptionalString(
    value.entryFingerprint,
    `${label}.entryFingerprint`,
    200,
    errors
  )

  if ((typedKind === 'wrapper' || typedKind === 'skill' || typedKind === 'plugin') && !id) {
    errors.push(`${label}.id is required for ${typedKind} capability ref.`)
  }
  if (typedKind === 'mcp' && (!server || !tool)) {
    errors.push(`${label} requires both server and tool for mcp capability ref.`)
  }
  return {
    kind: typedKind,
    ...(source ? { source } : {}),
    ...(packageId ? { packageId } : {}),
    ...(id ? { id } : {}),
    ...(versionConstraint ? { versionConstraint } : {}),
    ...(server ? { server } : {}),
    ...(tool ? { tool } : {}),
    ...(entryFingerprint ? { entryFingerprint } : {})
  }
}

function readStepRoute(value: unknown, label: string, errors: string[]): PlanStepRoute | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    errors.push(`${label}.route must be an object.`)
    return undefined
  }
  const capability = readCapabilityRef(value.capability, `${label}.route.capability`, errors)
  let selection: PlanRouteSelection | undefined
  if (value.selection !== undefined) {
    if (
      typeof value.selection !== 'string' ||
      !(PLAN_ROUTE_SELECTIONS as readonly string[]).includes(value.selection)
    ) {
      errors.push(
        `${label}.route.selection must be one of ${PLAN_ROUTE_SELECTIONS.join(', ')} (forbidden belongs in methodIntents).`
      )
    } else {
      selection = value.selection as PlanRouteSelection
    }
  }
  if (!capability) return undefined
  return {
    capability,
    ...(selection ? { selection } : {})
  }
}

function readLengthBoundedStringArray(
  value: unknown,
  label: string,
  maxItems: number,
  maxChars: number,
  errors: string[]
): string[] | undefined {
  const items = readStringArray(value, label, errors)
  if (!items) return undefined
  if (items.length > maxItems) {
    errors.push(`${label} must contain at most ${maxItems} items.`)
  }
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.length > maxChars) {
      errors.push(`${label}[${i}] must be at most ${maxChars} characters.`)
    }
  }
  return items
}

function readMethodIntents(value: unknown, errors: string[]): PlanMethodIntent[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    errors.push('methodIntents must be an array.')
    return undefined
  }
  if (value.length > 50) {
    errors.push('methodIntents must contain at most 50 entries.')
  }
  const seenIds = new Set<string>()
  const result: PlanMethodIntent[] = []
  value.forEach((raw, idx) => {
    const label = `methodIntents[${idx}]`
    if (!isRecord(raw)) {
      errors.push(`${label} must be an object.`)
      return
    }
    const id = readRequiredString(raw.id, `${label}.id`, 200, errors)
    if (id) {
      if (seenIds.has(id)) {
        errors.push(`${label}.id "${id}" is duplicated.`)
      } else {
        seenIds.add(id)
      }
    }
    const mode = raw.mode
    if (
      typeof mode !== 'string' ||
      !(PLAN_METHOD_INTENT_MODES as readonly string[]).includes(mode)
    ) {
      errors.push(`${label}.mode must be one of ${PLAN_METHOD_INTENT_MODES.join(', ')}.`)
      return
    }
    const source = raw.source
    if (source !== 'user' && source !== 'approved_plan') {
      errors.push(`${label}.source must be "user" or "approved_plan".`)
      return
    }
    const sourceRef = readRequiredString(raw.sourceRef, `${label}.sourceRef`, 200, errors)
    if (!isRecord(raw.target)) {
      errors.push(`${label}.target must be an object.`)
      return
    }
    let target: PlanCapabilityRef | PlanMethodRef | undefined
    if (raw.target.kind === 'methodology') {
      const name = readRequiredString(raw.target.name, `${label}.target.name`, 200, errors)
      const conditions =
        raw.target.conditions === undefined
          ? undefined
          : readLengthBoundedStringArray(
              raw.target.conditions,
              `${label}.target.conditions`,
              20,
              200,
              errors
            )
      target = { kind: 'methodology', name, ...(conditions?.length ? { conditions } : {}) }
    } else {
      target = readCapabilityRef(raw.target, `${label}.target`, errors)
    }
    if (!target) return
    let scope: PlanMethodIntent['scope']
    if (raw.scope !== undefined) {
      if (!isRecord(raw.scope)) {
        errors.push(`${label}.scope must be an object.`)
      } else {
        const stepIds =
          raw.scope.stepIds === undefined
            ? undefined
            : readLengthBoundedStringArray(
                raw.scope.stepIds,
                `${label}.scope.stepIds`,
                50,
                100,
                errors
              )
        const inputPaths =
          raw.scope.inputPaths === undefined
            ? undefined
            : readLengthBoundedStringArray(
                raw.scope.inputPaths,
                `${label}.scope.inputPaths`,
                50,
                500,
                errors
              )
        const deliverables =
          raw.scope.deliverables === undefined
            ? undefined
            : readLengthBoundedStringArray(
                raw.scope.deliverables,
                `${label}.scope.deliverables`,
                50,
                500,
                errors
              )
        scope = {
          ...(stepIds?.length ? { stepIds } : {}),
          ...(inputPaths?.length ? { inputPaths } : {}),
          ...(deliverables?.length ? { deliverables } : {})
        }
      }
    }
    result.push({
      id,
      mode: mode as PlanMethodIntentMode,
      target,
      ...(scope && Object.keys(scope).length > 0 ? { scope } : {}),
      source,
      sourceRef
    })
  })
  return result
}

function readStepOptionalFields(
  value: Record<string, unknown>,
  label: string,
  errors: string[],
  projectRoot: string | undefined,
  allowLegacyRootAlias: boolean
): Partial<PlanStep> {
  const writes = readWrites(value.writes, label, errors, projectRoot, allowLegacyRootAlias)
  const checks = readChecks(value.checks, label, errors, projectRoot)
  const inputContracts = readInputContracts(value.inputContracts, label, errors, (rawPath) =>
    normalizeWritePath(rawPath, projectRoot)
  )
  const hypothesisIds =
    value.hypothesisIds === undefined
      ? undefined
      : readStringArray(value.hypothesisIds, `${label}.hypothesisIds`, errors)
  const agent = readOptionalString(value.agent, `${label}.agent`, undefined, errors)
  const route = readStepRoute(value.route, label, errors)
  const guidanceSkills =
    value.guidanceSkills === undefined
      ? undefined
      : readLengthBoundedStringArray(
          value.guidanceSkills,
          `${label}.guidanceSkills`,
          20,
          200,
          errors
        )
  return {
    ...(writes ? { writes } : {}),
    ...(checks?.length ? { checks } : {}),
    ...(inputContracts?.length ? { inputContracts } : {}),
    ...(hypothesisIds?.length ? { hypothesisIds } : {}),
    ...(agent ? { agent } : {}),
    ...(route ? { route } : {}),
    ...(guidanceSkills?.length ? { guidanceSkills } : {})
  }
}

function readStep(
  value: unknown,
  index: number,
  errors: string[],
  projectRoot: string | undefined,
  legacyHistory: boolean
): PlanStep | null {
  const fallback = `steps[${index}]`
  if (!isRecord(value)) {
    errors.push(`${fallback} must be an object.`)
    return null
  }
  const rawId = typeof value.id === 'string' ? value.id.trim() : ''
  const label = rawId ? `step "${rawId}"` : fallback
  const id = readRequiredString(value.id, `${label}.id`, PLAN_MAX_STEP_ID_LENGTH, errors)
  if (id && !STEP_ID_PATTERN.test(id)) {
    errors.push(`${label}.id must match [a-z0-9-]{1,${PLAN_MAX_STEP_ID_LENGTH}}.`)
  }
  const req = (key: string, maxLength: number): string =>
    readRequiredString(value[key], `${label}.${key}`, maxLength, errors)
  const common: PlanStep = {
    id,
    title: req('title', PLAN_MAX_STEP_TITLE_LENGTH),
    instructions: req('instructions', PLAN_MAX_STEP_INSTRUCTIONS_LENGTH),
    acceptance: req('acceptance', PLAN_MAX_STEP_ACCEPTANCE_LENGTH),
    dependsOn: readStringArray(value.dependsOn, `${label}.dependsOn`, errors),
    ...readStepOptionalFields(value, label, errors, projectRoot, legacyHistory)
  }
  if (legacyHistory) {
    // Keep historical metadata exactly separate from V2 proposal admission.
    const access = value.access === 'read' || value.access === 'write' ? value.access : null
    if (!access) errors.push(`${label}.access must be "read" or "write" for V1 history.`)
    const resolvedAccess: PlanStepAccess = access ?? 'read'
    const capabilities = value.capabilities
    if (
      capabilities !== undefined &&
      !isPlanStepCapabilityCombination(capabilities, resolvedAccess)
    ) {
      errors.push(`${label}.capabilities must be a valid V1 combination.`)
    }
    if (value.writes !== undefined && resolvedAccess === 'read') {
      errors.push(`${label}.writes is only allowed when V1 access is "write".`)
    }
    return {
      ...common,
      access: resolvedAccess,
      ...(Array.isArray(capabilities)
        ? { capabilities: PLAN_STEP_CAPABILITIES.filter((cap) => capabilities.includes(cap)) }
        : {})
    }
  }
  if (Object.hasOwn(value, 'access') || Object.hasOwn(value, 'capabilities')) {
    errors.push(
      `${label}: V2 does not accept access or capabilities; use the existing agent field.`
    )
  }
  if (
    isSystemReadOnlyPlanAgent(common.agent) &&
    Array.isArray(value.writes) &&
    value.writes.length > 0
  ) {
    errors.push(`${label}.writes is not allowed for read-only agent "${common.agent}".`)
  }
  return common
}

const MAX_HYPOTHESIS_TEXT_LENGTH = 400
const MAX_LITERATURE_SYNTHESIS_LENGTH = 1_000
const MAX_LITERATURE_REFERENCES = 10
const MAX_LITERATURE_DATABASES = 10
const MAX_HYPOTHESIS_CONFOUNDERS = 8
const HYPOTHESIS_TEXT_FIELDS = [
  'mechanism',
  'rationale',
  'prediction',
  'testCriteria',
  'falsificationCriteria'
] as const

function readOptionalEnum<T extends string>(
  value: unknown,
  field: string,
  values: readonly T[],
  errors: string[]
): T | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && values.includes(value as T)) return value as T
  errors.push(`${field} must be one of: ${values.join(', ')}.`)
  return undefined
}

function readOptionalBoolean(value: unknown, field: string, errors: string[]): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  errors.push(`${field} must be a boolean.`)
  return undefined
}

function readAuditDecision(value: unknown, errors: string[]): PlanAuditDecision | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    errors.push('auditDecision must be an object.')
    return undefined
  }
  const f = 'auditDecision'
  const skip = readOptionalBoolean(value.skip, `${f}.skip`, errors)
  const rationale = readOptionalString(value.rationale, `${f}.rationale`, 300, errors)
  const afterStepIds = readBoundedStringArray(value.afterStepIds, `${f}.afterStepIds`, 4, errors)
  const decision: PlanAuditDecision = {
    ...(skip !== undefined ? { skip } : {}),
    ...(rationale ? { rationale } : {}),
    ...(afterStepIds?.length ? { afterStepIds } : {})
  }
  return Object.keys(decision).length > 0 ? decision : undefined
}

function readLiteratureReview(
  value: unknown,
  errors: string[]
): PlanLiteratureReviewDecision | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    errors.push('literatureReview must be an object.')
    return undefined
  }
  const f = 'literatureReview'
  if (typeof value.needed !== 'boolean') errors.push(`${f}.needed must be a boolean.`)
  const opt = (key: string, max: number): string | undefined =>
    readOptionalString(value[key], `${f}.${key}`, max, errors)
  const list = (key: string, max: number): string[] | undefined =>
    readBoundedStringArray(value[key], `${f}.${key}`, max, errors)
  const rationale = readRequiredString(value.rationale, `${f}.rationale`, 400, errors)
  const scope = opt('scope', MAX_HYPOTHESIS_TEXT_LENGTH)
  const databases = list('databases', MAX_LITERATURE_DATABASES)
  const synthesis = opt('synthesis', MAX_LITERATURE_SYNTHESIS_LENGTH)
  const references = list('references', MAX_LITERATURE_REFERENCES)
  const verificationStatus = readOptionalEnum<LiteratureVerificationStatus>(
    value.verificationStatus,
    `${f}.verificationStatus`,
    LITERATURE_VERIFICATION_STATUSES,
    errors
  )
  return {
    needed: value.needed === true,
    rationale,
    ...(scope ? { scope } : {}),
    ...(databases?.length ? { databases } : {}),
    ...(synthesis ? { synthesis } : {}),
    ...(references?.length ? { references } : {}),
    ...(verificationStatus ? { verificationStatus } : {})
  }
}

function readOptionalHypothesisFields(
  raw: Record<string, unknown>,
  fallback: string,
  errors: string[]
): Partial<PlanHypothesis> {
  const unit = readOptionalEnum<StatisticalUnit>(
    raw.statisticalUnit,
    `${fallback}.statisticalUnit`,
    STATISTICAL_UNITS,
    errors
  )
  const confounders = readBoundedStringArray(
    raw.confounders,
    `${fallback}.confounders`,
    MAX_HYPOTHESIS_CONFOUNDERS,
    errors
  )
  const extra: Partial<PlanHypothesis> = readHypothesisLineageFields(raw, fallback, errors)
  if (unit) extra.statisticalUnit = unit
  for (const field of HYPOTHESIS_TEXT_FIELDS) {
    const val = readOptionalString(
      raw[field],
      `${fallback}.${field}`,
      MAX_HYPOTHESIS_TEXT_LENGTH,
      errors
    )
    if (val) extra[field] = val
  }
  if (confounders?.length) extra.confounders = confounders
  return extra
}

function readHypothesisItem(
  raw: unknown,
  index: number,
  ids: Set<string>,
  errors: string[]
): PlanHypothesis | null {
  const fallback = `hypotheses[${index}]`
  if (!isRecord(raw)) {
    errors.push(`${fallback} must be an object.`)
    return null
  }
  const id = readRequiredString(raw.id, `${fallback}.id`, PLAN_MAX_STEP_ID_LENGTH, errors)
  if (id && !STEP_ID_PATTERN.test(id)) {
    errors.push(`${fallback}.id must match [a-z0-9-]{1,${PLAN_MAX_STEP_ID_LENGTH}}.`)
  }
  if (id && ids.has(id)) errors.push(`hypothesis "${id}".id must be unique within the plan.`)
  if (id) ids.add(id)
  const statement = readRequiredString(
    raw.statement,
    `${fallback}.statement`,
    MAX_HYPOTHESIS_TEXT_LENGTH,
    errors
  )
  if (typeof raw.selected !== 'boolean') errors.push(`${fallback}.selected must be a boolean.`)
  return {
    id,
    statement,
    selected: raw.selected === true,
    ...readOptionalHypothesisFields(raw, fallback, errors)
  }
}

function readHypotheses(value: unknown, errors: string[]): PlanHypothesis[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    errors.push('hypotheses must be an array.')
    return undefined
  }
  if (value.length < 1 || value.length > PLAN_MAX_HYPOTHESES) {
    errors.push(`hypotheses must contain between 1 and ${PLAN_MAX_HYPOTHESES} items.`)
    return undefined
  }
  const ids = new Set<string>()
  const hypotheses = value
    .map((raw, index) => readHypothesisItem(raw, index, ids, errors))
    .filter((item): item is PlanHypothesis => item !== null)
  if (hypotheses.length > 0 && !hypotheses.some((item) => item.selected)) {
    errors.push('hypotheses must mark at least one hypothesis as selected.')
  }
  return hypotheses
}

function validateStepHypothesisReferences(
  steps: PlanStep[],
  hypotheses: PlanHypothesis[] | undefined,
  errors: string[]
): void {
  const knownIds = new Set((hypotheses ?? []).map((item) => item.id))
  for (const step of steps) {
    for (const hid of step.hypothesisIds ?? []) {
      if (!knownIds.has(hid)) {
        errors.push(`step "${step.id}".hypothesisIds references missing hypothesis "${hid}".`)
      }
    }
  }
}

function validateStepReferences(
  steps: PlanStep[],
  errors: string[],
  auditAfterStepIds?: readonly string[]
): void {
  const ids = new Set<string>()
  const missing = (label: string, target: string): void => {
    errors.push(`${label} references missing step "${target}".`)
  }
  for (const step of steps) {
    if (ids.has(step.id)) errors.push(`step "${step.id}".id must be unique within the plan.`)
    ids.add(step.id)
  }
  for (const step of steps) {
    for (const dep of step.dependsOn) if (!ids.has(dep)) missing(`step "${step.id}".dependsOn`, dep)
  }
  for (const id of auditAfterStepIds ?? []) {
    if (!ids.has(id)) missing('auditDecision.afterStepIds', id)
  }
}

function findCycleIds(steps: PlanStep[]): string[] {
  const byId = new Map(steps.map((step) => [step.id, step]))
  const active: string[] = []
  const colors = new Map<string, 0 | 1 | 2>()
  const cycles = new Set<string>()
  const visit = (id: string): void => {
    if (colors.get(id) === 2) return
    if (colors.get(id) === 1) {
      for (const cycleId of active.slice(active.indexOf(id))) cycles.add(cycleId)
      return
    }
    colors.set(id, 1)
    active.push(id)
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dependency)) visit(dependency)
    }
    active.pop()
    colors.set(id, 2)
  }
  for (const step of steps) visit(step.id)
  return [...cycles]
}

function readResearchQuestion(value: unknown, errors: string[]): string | undefined {
  if (value === undefined) return undefined
  if (isResearchQuestion(value)) return value
  errors.push(
    `researchQuestion must be a non-empty question of at most ${MAX_RESEARCH_QUESTION_LENGTH} characters.`
  )
  return undefined
}

function parsePlanSpec(
  value: unknown,
  projectRoot: string | undefined,
  allowLegacyHistory: boolean
): PlanSpecValidationResult {
  const errors: string[] = []
  if (!isRecord(value)) return { ok: false, errors: ['Plan spec must be an object.'] }
  const legacyHistory = allowLegacyHistory && value.version === LEGACY_PLAN_SPEC_VERSION
  if (value.version !== PLAN_SPEC_VERSION && !legacyHistory) {
    errors.push(`version must be ${PLAN_SPEC_VERSION}.`)
  }
  if (
    !legacyHistory &&
    (Object.hasOwn(value, 'accessOverrides') || Object.hasOwn(value, 'capabilityOverrides'))
  ) {
    errors.push('V2 does not accept per-step permission overrides.')
  }
  const goal = readRequiredString(value.goal, 'goal', undefined, errors)
  const researchQuestion = readResearchQuestion(value.researchQuestion, errors)
  const deliverables = normalizePlanDeliverables(value.deliverables)
  if (value.deliverables !== undefined && deliverables === undefined) {
    errors.push(
      `deliverables must be an array of at most ${MAX_DELIVERABLE_CANDIDATES} exact slash-separated project-relative file paths, without surrounding whitespace, absolute paths, parent traversal, directory suffixes, or glob patterns.`
    )
  }
  if (!Array.isArray(value.steps)) {
    errors.push('steps must be an array.')
    return { ok: false, errors }
  }
  if (value.steps.length < 1 || value.steps.length > PLAN_MAX_STEPS) {
    errors.push(`steps must contain between 1 and ${PLAN_MAX_STEPS} steps.`)
  }
  const steps = value.steps
    .map((step, index) => readStep(step, index, errors, projectRoot, legacyHistory))
    .filter((step): step is PlanStep => step !== null)
  if (
    researchQuestion &&
    steps.some((step) => step.dependsOn.length > 0 && !isScientificAuditStep(step))
  ) {
    errors.push(
      'A research plan is one review stage. Each step must be independent with an empty dependsOn. Return the current results to the main agent before proposing an analysis that depends on them.'
    )
  }
  const literatureReview = readLiteratureReview(value.literatureReview, errors)
  const hypotheses = readHypotheses(value.hypotheses, errors)
  const auditDecision = readAuditDecision(value.auditDecision, errors)
  const methodIntents = readMethodIntents(value.methodIntents, errors)
  const roundFields = readPlanSpecRoundFields(value, errors)
  validateStepReferences(steps, errors, auditDecision?.afterStepIds)
  validateStepHypothesisReferences(steps, hypotheses, errors)
  if (methodIntents && methodIntents.length > 0) {
    const validStepIds = new Set(steps.map((s) => s.id))
    for (const intent of methodIntents) {
      for (const sid of intent.scope?.stepIds ?? []) {
        if (!validStepIds.has(sid)) {
          errors.push(
            `methodIntents["${intent.id}"].scope.stepIds references unknown step "${sid}".`
          )
        }
      }
    }
  }
  const cycleIds = findCycleIds(steps)
  if (cycleIds.length > 0) {
    errors.push(`dependsOn contains a cycle involving step ids: ${cycleIds.join(', ')}.`)
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    spec: {
      version: legacyHistory ? LEGACY_PLAN_SPEC_VERSION : PLAN_SPEC_VERSION,
      goal,
      ...(researchQuestion ? { researchQuestion } : {}),
      ...roundFields,
      ...(literatureReview ? { literatureReview } : {}),
      ...(hypotheses ? { hypotheses } : {}),
      ...(auditDecision ? { auditDecision } : {}),
      ...(deliverables !== undefined ? { deliverables } : {}),
      ...(methodIntents?.length ? { methodIntents } : {}),
      steps
    }
  }
}

/** New proposals and every execution/replan admission are V2-only. */
export function validatePlanSpec(value: unknown, projectRoot?: string): PlanSpecValidationResult {
  return parsePlanSpec(value, projectRoot, false)
}

/** Decode persisted V1/V2 records for archive viewing and existing stop/reconciliation only. */
export function validateHistoricalPlanSpec(
  value: unknown,
  projectRoot?: string
): PlanSpecValidationResult {
  return parsePlanSpec(value, projectRoot, true)
}
