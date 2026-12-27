import { isRecord } from '../../../shared/guards'
import {
  extractFirstPhiAgentResultEnvelope,
  mayContainPhiAgentResult,
  parsePhiAgentResultPayloads
} from '../../../shared/phiAgentResult'
import {
  HYPOTHESIS_VERDICTS,
  PLAN_MAX_HYPOTHESES,
  PLAN_MAX_REPORT_SUMMARY_BYTES,
  PLAN_MAX_STEP_ID_LENGTH,
  PLAN_STEP_REPORT_STATUSES,
  type HypothesisVerdictRecord,
  type HypothesisVerdictStatus,
  type ScientificKeyMetricRecord
} from '../../../shared/planRunTypes'
import type { AgentRunCancelActor } from '../../../shared/agentRunNotice'
import type { AgentReport, AgentReportStatus } from './report'

export {
  isResearchQuestion,
  MAX_RESEARCH_QUESTION_LENGTH
} from '../../../shared/kernel-protocol/research-question'

// A bound form is safer than truncating free-form output, which could drop a
// negation, the reference group or a critical limitation midway through a claim.
function isSummary(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= limit &&
    !/[\r\n\t\u2028\u2029]|```|<\/?phi_agent_result>/i.test(value) &&
    !value.trim().startsWith('|')
  )
}

function isNarrative(value: unknown, limit: number): value is string {
  return isSummary(value, limit) && !/\\(?:[nrt]|u(?:000[9ad]|202[89]))/i.test(value)
}

function isEvidenceRef(value: unknown): value is string {
  if (!isSummary(value, 256)) return false
  // Allow paths (including spaces), URLs, DOIs and database/run accessions.
  if (/^wrun_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) return true
  if (value.includes('\\')) return /^(?:[a-z]:\\|\\\\)[^/]*$/i.test(value)
  return /\/|\.[\w-]+$|^(?:PMID: *\d+|PMCID: *PMC\d+|run_[\w-]+|[A-Z]{2,}\d+)$/i.test(value)
}

function stringList(
  value: unknown,
  validate: (item: unknown) => item is string
): value is string[] {
  return Array.isArray(value) && value.length <= 4 && value.every(validate)
}

// Bounds and reserved labels mirror the ask_user_question contract. An
// ineligible or invalid question is omitted, never allowed to fail or leak
// into an otherwise valid handoff.
const RESERVED_QUESTION_LABELS = new Set(['Other', 'Type something.', 'Next'])

export type ResearchUserQuestion = {
  header: string
  question: string
  options: Array<{ label: string; description: string }>
}

export function researchUserQuestion(value: unknown): ResearchUserQuestion | undefined {
  if (!isRecord(value) || !isNarrative(value.header, 16) || !isNarrative(value.question, 320))
    return undefined
  if (!Array.isArray(value.options) || value.options.length < 2 || value.options.length > 4)
    return undefined
  const labels = new Set<string>()
  const options: ResearchUserQuestion['options'] = []
  for (const option of value.options) {
    if (
      !isRecord(option) ||
      !isNarrative(option.label, 60) ||
      !isNarrative(option.description, 320) ||
      RESERVED_QUESTION_LABELS.has(option.label) ||
      labels.has(option.label)
    )
      return undefined
    labels.add(option.label)
    options.push({ label: option.label, description: option.description })
  }
  return { header: value.header, question: value.question, options }
}

function unavailableResearchReport(originalQuestion: string): AgentReport {
  return {
    status: 'partial',
    text: JSON.stringify({
      originalQuestion,
      status: 'partial',
      missingInputs: [],
      answer: 'Insufficient evidence: the specialist did not return a valid research handoff.'
    }),
    missingInputs: [],
    structured: false
  }
}

const MAX_RUNTIME_DIAGNOSTIC_LENGTH = 160
const MAX_HOST_DIAGNOSTIC_LENGTH = 320
const RUNTIME_FAILURE_PREFIX = 'Runtime failure before a scientific answer could be returned: '

const TRUSTED_HOST_DIAGNOSTIC_PREFIX_RE =
  /^(?:Post-step verification failed:|Cross-step scientific incompatibility:|Preflight check error:|Environment binding failed:|Phi loop guard blocked\b)/i

const OPERATIONAL_ERROR_PATTERNS: readonly RegExp[] = [
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ERR_SOCKET|fetch failed|socket hang up|network error|connection refused|connection reset|connect timeout|connection timed out|dns lookup failed|unable to connect|failed to fetch)\b/i,
  /\b(?:rate[- ]?limit(?:ed|ing)?|too many requests|quota(?: exceeded)?|insufficient[_ ]quota|insufficient balance|payment required|overloaded|service unavailable|bad gateway|gateway timeout|unauthorized|authentication(?: failed| error)?|invalid[_ ]api[_ ]key|forbidden)\b/i,
  /\b(?:no enabled model|model not found|model unavailable|model is not available|context length(?: exceeded)?|maximum context length|timed out|timeout|aborted|agent stopped with a model error|model request (?:failed|aborted))\b/i,
  /\b(?:remote environment\b[^\n]*\b(?:has not been created|is not ready)|environment\b[^\n]*\bis not ready|environments\.bindSession\b)/i,
  /(?:^|[\s([:])(?:http(?:\/[\d.]+)?|status(?:\s*code)?|api\s+error|provider\s+error|request\s+failed(?:\s+with(?:\s+status(?:\s*code)?)?)?|error)\s*[:=#(]?\s*(?:401|402|403|404|408|413|429|500|502|503|504|529)\b/i,
  /\b(?:401|402|403|404|408|413|429|500|502|503|504|529)\s*(?::|\b(?:unauthorized|payment\s+required|forbidden|not\s+found|request\s+timeout|payload\s+too\s+large|too\s+many\s+requests|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|overloaded|error|rate\s+limit))/i,
  /\((?:401|402|403|404|408|413|429|500|502|503|504|529)\)/,
  /\b(?:401|402|403|404|408|413|429|500|502|503|504|529)\b[^\n]*\b(?:http|status|api|server|gateway|provider|request|upstream|endpoint|proxy)\b/i
]

function firstOperationalErrorMatch(text: string): RegExpExecArray | null {
  for (const pattern of OPERATIONAL_ERROR_PATTERNS) {
    const match = pattern.exec(text)
    if (match) return match
  }
  return null
}

function truncateCodeUnitSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars - 1
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return `${text.slice(0, end).trimEnd()}…`
}

function sanitizeOperationalErrorText(errorMessage: string): string {
  const safeLines = errorMessage
    .split(/[\r\n\u2028\u2029]+/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^at\s+/.test(line) &&
        !line.includes('\t') &&
        !line.startsWith('|') &&
        !line.includes('```') &&
        !/<\/?phi_agent_result>/i.test(line)
    )
  if (safeLines.length === 0) return ''
  return safeLines
    .join(' ')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s"'<>)]*/gi, '$1')
    .replace(/\?[^\s"'<>)]*=[^\s"'<>)]*/g, '')
    .replace(/\b(Bearer|Basic)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{4,}\b/g, '[redacted]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|auth(?:orization)?|token|secret)\s*([=:])\s*(?!\[redacted\])["']?[^\s"',;)}]+["']?/gi,
      '$1$2[redacted]'
    )
    .replace(/\s+/g, ' ')
    .trim()
}

function clampOperationalError(cleaned: string, match: RegExpExecArray): string {
  if (cleaned.length <= MAX_RUNTIME_DIAGNOSTIC_LENGTH) return cleaned
  const head = truncateCodeUnitSafe(cleaned, MAX_RUNTIME_DIAGNOSTIC_LENGTH)
  if (firstOperationalErrorMatch(head)) return head
  const matchEnd = match.index + match[0].length
  const windowBudget = MAX_RUNTIME_DIAGNOSTIC_LENGTH - 2
  const start = Math.max(0, Math.min(match.index, matchEnd - windowBudget))
  const slice = cleaned.slice(start, start + windowBudget).trim()
  const prefix = start > 0 ? '…' : ''
  const suffix = start + windowBudget < cleaned.length ? '…' : ''
  return `${prefix}${slice}${suffix}`.slice(0, MAX_RUNTIME_DIAGNOSTIC_LENGTH)
}

/**
 * Extracts a bounded, redacted operational/transport/runtime or host-authored
 * deterministic verification diagnostic for failed specialist handoffs. Returns
 * undefined for unrecognized text so arbitrary model prose or untrusted stderr
 * never enters failedResearchReport.
 */
export function summarizeSpecialistRuntimeError(errorMessage?: string): string | undefined {
  if (typeof errorMessage !== 'string' || !errorMessage.trim()) return undefined
  const cleaned = sanitizeOperationalErrorText(errorMessage)
  if (!cleaned || cleaned.startsWith('|')) return undefined
  if (TRUSTED_HOST_DIAGNOSTIC_PREFIX_RE.test(cleaned)) {
    const clamped = truncateCodeUnitSafe(cleaned, MAX_HOST_DIAGNOSTIC_LENGTH)
    return TRUSTED_HOST_DIAGNOSTIC_PREFIX_RE.test(clamped) ? clamped : undefined
  }
  const match = firstOperationalErrorMatch(cleaned)
  if (!match) return undefined
  const clamped = clampOperationalError(cleaned, match)
  return firstOperationalErrorMatch(clamped) ? clamped : undefined
}

function cancelledResearchAnswer(cancelActor?: AgentRunCancelActor): string {
  switch (cancelActor) {
    case 'user':
      return 'The specialist was cancelled by the user before a scientific answer could be returned.'
    case 'main_agent':
      return 'The specialist was cancelled by the main agent before a scientific answer could be returned.'
    case 'session_abort':
    case 'session_dispose':
    case 'parent_signal':
      return 'The specialist was cancelled because the parent session stopped before a scientific answer could be returned.'
    default:
      return 'The specialist was cancelled before a scientific answer could be returned.'
  }
}

export function failedResearchReport(
  originalQuestion: string,
  cancelled: boolean,
  diagnosticReason?: string,
  cancelActor?: AgentRunCancelActor
): AgentReport {
  const safeReason = cancelled ? undefined : summarizeSpecialistRuntimeError(diagnosticReason)
  const answer = cancelled
    ? cancelledResearchAnswer(cancelActor)
    : safeReason
      ? `${RUNTIME_FAILURE_PREFIX}${safeReason}`
      : 'The specialist failed before a scientific answer could be returned.'
  return {
    status: 'failed',
    text: JSON.stringify({ originalQuestion, status: 'failed', missingInputs: [], answer }),
    missingInputs: [],
    structured: false
  }
}

const HYPOTHESIS_ID_PATTERN = new RegExp(`^[a-z0-9-]{1,${PLAN_MAX_STEP_ID_LENGTH}}$`)
const ALLOWED_HYPOTHESIS_VERDICTS = new Set<string>(HYPOTHESIS_VERDICTS)
const MAX_KEY_METRICS = 8
const MAX_CONFOUNDERS_CHECKED = 6

export interface StructuredScientificHandoffPayload {
  subquestion: string
  answer: string
  interpretation: string
  rationale: string
  evidence: string[]
  hypothesisVerdicts?: HypothesisVerdictRecord[]
  keyMetrics?: ScientificKeyMetricRecord[]
  confoundersChecked?: string[]
  missingInputs: string[]
}

function isSafeRelativeArtifactPath(value: unknown): value is string {
  if (!isSummary(value, 256)) return false
  const trimmed = value.trim()
  if (trimmed.startsWith('/') || /^[a-z]:/i.test(trimmed)) return false
  return !trimmed.split(/[\\/]+/).includes('..')
}

function isValidVerdictItem(item: unknown, seen: Set<string>): item is HypothesisVerdictRecord {
  return (
    isRecord(item) &&
    typeof item.hypothesisId === 'string' &&
    HYPOTHESIS_ID_PATTERN.test(item.hypothesisId) &&
    typeof item.verdict === 'string' &&
    ALLOWED_HYPOTHESIS_VERDICTS.has(item.verdict) &&
    !seen.has(item.hypothesisId)
  )
}

function parseHypothesisVerdicts(value: unknown): HypothesisVerdictRecord[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > PLAN_MAX_HYPOTHESES) {
    return undefined
  }
  if (value.length === 0) return []
  const seen = new Set<string>()
  const records: HypothesisVerdictRecord[] = []
  for (const item of value) {
    if (!isValidVerdictItem(item, seen)) return undefined
    seen.add(item.hypothesisId)
    records.push({
      hypothesisId: item.hypothesisId,
      verdict: item.verdict as HypothesisVerdictStatus
    })
  }
  return records
}

function parseSingleKeyMetric(item: unknown): ScientificKeyMetricRecord | undefined {
  if (
    !isRecord(item) ||
    !isNarrative(item.name, 80) ||
    typeof item.value !== 'number' ||
    !Number.isFinite(item.value) ||
    !isSafeRelativeArtifactPath(item.sourcePath)
  ) {
    return undefined
  }
  if (item.column !== undefined && !isNarrative(item.column, 80)) return undefined
  return {
    name: item.name.trim(),
    value: item.value,
    sourcePath: item.sourcePath.trim(),
    ...(typeof item.column === 'string' ? { column: item.column.trim() } : {})
  }
}

function parseKeyMetrics(value: unknown): ScientificKeyMetricRecord[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_KEY_METRICS) {
    return undefined
  }
  if (value.length === 0) return []
  const out: ScientificKeyMetricRecord[] = []
  for (const item of value) {
    const parsed = parseSingleKeyMetric(item)
    if (!parsed) return undefined
    out.push(parsed)
  }
  return out
}

function parseConfoundersChecked(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_CONFOUNDERS_CHECKED) {
    return undefined
  }
  if (value.length === 0) return []
  if (!value.every((item): item is string => isNarrative(item, 160))) return undefined
  return value.map((item) => item.trim())
}

function hasValidCoreResearchFields(
  research: Record<string, unknown>,
  status: AgentReportStatus,
  missing: unknown
): missing is string[] {
  return (
    isNarrative(research.subquestion, 320) &&
    isNarrative(research.answer, 480) &&
    isNarrative(research.interpretation, 320) &&
    isNarrative(research.rationale, 320) &&
    stringList(research.evidence, isEvidenceRef) &&
    (status !== 'completed' || research.evidence.length > 0) &&
    stringList(missing, (item): item is string => isNarrative(item, 160))
  )
}

function parseOptionalScientificExtensions(research: Record<string, unknown>):
  | {
      ok: true
      fields: {
        hypothesisVerdicts?: HypothesisVerdictRecord[]
        keyMetrics?: ScientificKeyMetricRecord[]
        confoundersChecked?: string[]
      }
    }
  | { ok: false } {
  const hypothesisVerdicts = parseHypothesisVerdicts(research.hypothesisVerdicts)
  if (research.hypothesisVerdicts !== undefined && !hypothesisVerdicts) return { ok: false }
  const keyMetrics = parseKeyMetrics(research.keyMetrics)
  if (research.keyMetrics !== undefined && !keyMetrics) return { ok: false }
  const confoundersChecked = parseConfoundersChecked(research.confoundersChecked)
  if (research.confoundersChecked !== undefined && !confoundersChecked) return { ok: false }
  return {
    ok: true,
    fields: {
      ...(hypothesisVerdicts?.length ? { hypothesisVerdicts } : {}),
      ...(keyMetrics?.length ? { keyMetrics } : {}),
      ...(confoundersChecked?.length ? { confoundersChecked } : {})
    }
  }
}

function serializeBoundedHandoff(
  handoff: Record<string, unknown>,
  userQuestion: ResearchUserQuestion | undefined
): string | undefined {
  let text = JSON.stringify(userQuestion ? { ...handoff, question: userQuestion } : handoff)
  if (userQuestion && Buffer.byteLength(text, 'utf8') > PLAN_MAX_REPORT_SUMMARY_BYTES) {
    text = JSON.stringify(handoff)
  }
  return Buffer.byteLength(text, 'utf8') <= PLAN_MAX_REPORT_SUMMARY_BYTES ? text : undefined
}

export function scientificReport(
  originalQuestion: string,
  status: AgentReportStatus,
  metadata?: Record<string, unknown>
): AgentReport {
  const research = metadata?.research
  const missing = metadata?.missingInputs ?? []
  if (!isRecord(research) || !hasValidCoreResearchFields(research, status, missing)) {
    return unavailableResearchReport(originalQuestion)
  }
  const extensions = parseOptionalScientificExtensions(research)
  if (!extensions.ok) return unavailableResearchReport(originalQuestion)

  const eligibleForQuestion = (status === 'blocked' || status === 'partial') && missing.length > 0
  const userQuestion = eligibleForQuestion ? researchUserQuestion(research.question) : undefined
  const handoff = {
    originalQuestion,
    status,
    subquestion: research.subquestion,
    answer: research.answer,
    interpretation: research.interpretation,
    rationale: research.rationale,
    evidence: research.evidence as string[],
    ...extensions.fields,
    missingInputs: missing
  }
  const text = serializeBoundedHandoff(handoff, userQuestion)
  return text
    ? { status, text, missingInputs: missing, structured: true }
    : unavailableResearchReport(originalQuestion)
}

function collectResearchFieldIssues(
  research: Record<string, unknown>,
  status: AgentReportStatus,
  missing: unknown
): string[] {
  const issues: string[] = []
  if (!isNarrative(research.subquestion, 320)) {
    issues.push('research.subquestion must be a single-line plain-text string <= 320 chars')
  }
  if (!isNarrative(research.answer, 480)) {
    issues.push('research.answer must be a single-line plain-text string <= 480 chars')
  }
  if (!isNarrative(research.interpretation, 320)) {
    issues.push('research.interpretation must be a single-line plain-text string <= 320 chars')
  }
  if (!isNarrative(research.rationale, 320)) {
    issues.push('research.rationale must be a single-line plain-text string <= 320 chars')
  }
  if (!Array.isArray(research.evidence)) {
    issues.push('research.evidence must be an array of 1-4 file paths or source IDs')
  } else if (research.evidence.length > 4) {
    issues.push(
      `research.evidence has ${research.evidence.length} items (maximum is 4 primary file paths or source IDs)`
    )
  } else if (status === 'completed' && research.evidence.length === 0) {
    issues.push('completed status requires at least 1 evidence reference in research.evidence')
  } else if (!research.evidence.every(isEvidenceRef)) {
    issues.push(
      'every research.evidence entry must be a single-line file path or source ID <= 256 chars'
    )
  }
  if (!stringList(missing, (item): item is string => isNarrative(item, 160))) {
    issues.push('missingInputs must be an array of up to 4 single-line strings <= 160 chars')
  }
  if (!parseOptionalScientificExtensions(research).ok) {
    issues.push(
      'optional fields (hypothesisVerdicts, keyMetrics, confoundersChecked) had invalid entries or relative paths'
    )
  }
  return issues
}

/**
 * Produces a concise, safe diagnostic explaining why a specialist's raw output failed
 * scientific handoff validation. Used only to guide an in-session format-repair turn
 * in the same child session; never forwarded to the parent.
 */
export function diagnoseResearchHandoffFailure(rawText: string, originalQuestion: string): string {
  const trimmed = rawText.trim()
  if (!trimmed) return 'Your previous turn produced no text output.'
  const envelope = extractFirstPhiAgentResultEnvelope(trimmed)
  if (!envelope) return 'Missing the required <phi_agent_result>...</phi_agent_result> JSON block.'
  const body = envelope.innerBody
  if (Buffer.byteLength(body, 'utf8') > PLAN_MAX_REPORT_SUMMARY_BYTES) {
    return `The <phi_agent_result> JSON exceeds the ${PLAN_MAX_REPORT_SUMMARY_BYTES}-byte limit.`
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return 'The <phi_agent_result> block did not contain valid JSON.'
  }
  if (!isRecord(parsed)) return 'The <phi_agent_result> JSON must be an object.'
  const status = parsed.status as AgentReportStatus
  if (!PLAN_STEP_REPORT_STATUSES.includes(status)) {
    return 'The JSON "status" field must be one of completed, partial, not_found, blocked, or failed.'
  }
  if (!isRecord(parsed.research)) return 'The JSON is missing the nested "research" object.'
  const issues = collectResearchFieldIssues(parsed.research, status, parsed.missingInputs ?? [])
  if (issues.length > 0) return `Invalid research handoff: ${issues.join('; ')}.`
  const reparsed = scientificReport(originalQuestion, status, parsed)
  if (!reparsed.structured) {
    return `The complete handoff including originalQuestion exceeded ${PLAN_MAX_REPORT_SUMMARY_BYTES} bytes.`
  }
  return 'The research handoff did not satisfy the required schema.'
}

const MAX_PAYLOAD_CACHE_ENTRIES = 256
const MAX_PAYLOAD_CACHE_TEXT_CHARS = 16_384
const EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE = new Map<
  string,
  Partial<StructuredScientificHandoffPayload> | null
>()

function cloneScientificPayload(
  payload: Partial<StructuredScientificHandoffPayload>
): Partial<StructuredScientificHandoffPayload> {
  const cloned: Partial<StructuredScientificHandoffPayload> = {}
  if (payload.subquestion !== undefined) cloned.subquestion = payload.subquestion
  if (payload.answer !== undefined) cloned.answer = payload.answer
  if (payload.interpretation !== undefined) cloned.interpretation = payload.interpretation
  if (payload.rationale !== undefined) cloned.rationale = payload.rationale
  if (payload.evidence !== undefined) cloned.evidence = payload.evidence.slice()
  if (payload.hypothesisVerdicts !== undefined) {
    const src = payload.hypothesisVerdicts
    const copy = new Array<HypothesisVerdictRecord>(src.length)
    for (let i = 0; i < src.length; i += 1) {
      const v = src[i]!
      copy[i] = { hypothesisId: v.hypothesisId, verdict: v.verdict }
    }
    cloned.hypothesisVerdicts = copy
  }
  if (payload.keyMetrics !== undefined) {
    const src = payload.keyMetrics
    const copy = new Array<ScientificKeyMetricRecord>(src.length)
    for (let i = 0; i < src.length; i += 1) {
      const m = src[i]!
      copy[i] =
        m.column !== undefined
          ? { name: m.name, value: m.value, sourcePath: m.sourcePath, column: m.column }
          : { name: m.name, value: m.value, sourcePath: m.sourcePath }
    }
    cloned.keyMetrics = copy
  }
  if (payload.confoundersChecked !== undefined) {
    cloned.confoundersChecked = payload.confoundersChecked.slice()
  }
  if (payload.missingInputs !== undefined) {
    cloned.missingInputs = payload.missingInputs.slice()
  }
  return cloned
}

function projectTextFields(
  research: Record<string, unknown>
): Partial<StructuredScientificHandoffPayload> {
  const out: Partial<StructuredScientificHandoffPayload> = {}
  if (typeof research.subquestion === 'string') out.subquestion = research.subquestion
  if (typeof research.answer === 'string') out.answer = research.answer
  if (typeof research.interpretation === 'string') out.interpretation = research.interpretation
  if (typeof research.rationale === 'string') out.rationale = research.rationale
  if (Array.isArray(research.evidence)) {
    out.evidence = research.evidence.filter((e): e is string => typeof e === 'string')
  }
  return out
}

function tryExtractScientificPayloadFromObject(
  parsed: Record<string, unknown>
): Partial<StructuredScientificHandoffPayload> | undefined {
  const research = isRecord(parsed.research) ? parsed.research : parsed
  const extensions = parseOptionalScientificExtensions(research)
  if (!extensions.ok) return undefined
  const baseFields = projectTextFields(research)
  if (
    !baseFields.subquestion &&
    extensions.fields.hypothesisVerdicts === undefined &&
    extensions.fields.keyMetrics === undefined &&
    extensions.fields.confoundersChecked === undefined
  ) {
    return undefined
  }
  return { ...baseFields, ...extensions.fields }
}

function parseStructuredScientificPayloadUncached(
  rawText: string
): Partial<StructuredScientificHandoffPayload> | undefined {
  if (mayContainPhiAgentResult(rawText)) {
    const payloads = parsePhiAgentResultPayloads(rawText)
    for (let i = payloads.length - 1; i >= 0; i -= 1) {
      const candidate = payloads[i]
      if (!isRecord(candidate)) continue
      const extracted = tryExtractScientificPayloadFromObject(candidate)
      if (extracted) return extracted
    }
    return undefined
  }
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? tryExtractScientificPayloadFromObject(parsed) : undefined
  } catch {
    return undefined
  }
}

/**
 * Extracts validated structured scientific fields from a serialized step or specialist report,
 * supporting both stored scientific handoff JSON and `<phi_agent_result>` blocks (including
 * fenced JSON bodies).
 */
export function extractStructuredScientificPayload(
  rawText: string | undefined
): Partial<StructuredScientificHandoffPayload> | undefined {
  if (typeof rawText !== 'string' || rawText.length === 0) return undefined
  const cacheable = rawText.length <= MAX_PAYLOAD_CACHE_TEXT_CHARS
  if (cacheable && EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE.has(rawText)) {
    const hit = EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE.get(rawText) ?? null
    EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE.delete(rawText)
    EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE.set(rawText, hit)
    return hit ? cloneScientificPayload(hit) : undefined
  }
  const extracted = parseStructuredScientificPayloadUncached(rawText)
  if (cacheable) {
    if (EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE.size >= MAX_PAYLOAD_CACHE_ENTRIES) {
      const oldest = EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE.keys().next().value
      if (oldest !== undefined) EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE.delete(oldest)
    }
    EXTRACTED_SCIENTIFIC_PAYLOAD_CACHE.set(rawText, extracted ?? null)
  }
  return extracted ? cloneScientificPayload(extracted) : undefined
}

const CANCELLED_REPLAY_ACTORS: ReadonlyArray<AgentRunCancelActor | undefined> = [
  undefined,
  'user',
  'main_agent',
  'session_abort'
]

function replayFailedResearchReport(
  text: string,
  question: string,
  answer: unknown
): AgentReport | undefined {
  for (const actor of CANCELLED_REPLAY_ACTORS) {
    const cancelled = failedResearchReport(question, true, undefined, actor)
    if (cancelled.text === text) return cancelled
  }
  const failed = failedResearchReport(question, false)
  if (failed.text === text) return failed
  if (typeof answer === 'string' && answer.startsWith(RUNTIME_FAILURE_PREFIX)) {
    const reason = answer.slice(RUNTIME_FAILURE_PREFIX.length)
    const runtimeFailed = failedResearchReport(question, false, reason)
    if (runtimeFailed.text === text) return runtimeFailed
  }
  return undefined
}

/** Revalidate stored evidence at the parent boundary, including restored/replayed runs. */
export function readScientificHandoff(
  text: string | undefined,
  question: string,
  expectedStatus?: unknown
): AgentReport {
  const unavailable = unavailableResearchReport(question)
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > PLAN_MAX_REPORT_SUMMARY_BYTES)
    return unavailable
  let stored: unknown
  try {
    stored = JSON.parse(text)
  } catch {
    return unavailable
  }
  if (!isRecord(stored) || stored.originalQuestion !== question) return unavailable
  const status = stored.status as AgentReportStatus
  if (
    !PLAN_STEP_REPORT_STATUSES.includes(status) ||
    (expectedStatus !== undefined && status !== expectedStatus)
  )
    return unavailable
  // Error and cancellation summaries carry no domain payload. Only replay our
  // own exact terminal forms; a bare "failed" plus arbitrary stderr is untrusted.
  if (status === 'failed' && stored.subquestion === undefined) {
    return replayFailedResearchReport(text, question, stored.answer) ?? unavailable
  }
  if (!Array.isArray(stored.missingInputs)) return unavailable
  return scientificReport(question, status, {
    research: stored,
    missingInputs: stored.missingInputs
  })
}

export const RESEARCH_HANDOFF_PROTOCOL = `First carry out the delegated task using the authorized tools and inputs. New measurements, fitted results and computational conclusions require actual tool results. For conceptual synthesis you may reason from evidence already supplied. Only after the work or a verified blocker, format the final report by including "research" inside the existing <phi_agent_result> JSON:
{"status":"completed|partial|not_found|blocked|failed","missingInputs":[],"research":{"subquestion":"the specific question you investigated","answer":"the direct finding, including a valid zero or missing evidence","interpretation":"what it supports and where the evidence stops","rationale":"why this branch can end or what an additional analysis could resolve","evidence":["exact result file path or source identifier"],"hypothesisVerdicts":[{"hypothesisId":"h1","verdict":"supported|refuted|inconclusive|blocked_by_qc"}],"keyMetrics":[{"name":"significant_genes","value":42,"sourcePath":"results/de.deseq2.qc.tsv","column":"hits"}],"confoundersChecked":["batch","donor"]}}.
Use one short plain-text line per field (subquestion, interpretation and rationale up to 320 characters each; answer up to 480). Cite up to four evidence references (256 characters each); a completed finding requires a reference. Include "hypothesisVerdicts" when testing explicit hypothesis IDs, "keyMetrics" (up to 8 host-verifiable numbers bound to JSON field paths or CSV/TSV/TXT table columns via "column"; use "__row_count__" for a table row count; table column checks establish value membership, not row identity) when reporting quantitative counts or effect sizes, and "confoundersChecked" when controlling covariates; omit them otherwise. Cite exact existing workspace files (use ./ for an extensionless file), or the actual run receipt for an accepted background job. Pending jobs do not yet support a result claim. List only necessary missing inputs (up to four, 160 characters each). When status is "blocked" or "partial" and missingInputs is non-empty, you may add "question" inside research: {"header":"chip up to 16 characters","question":"the single user decision needed, up to 320 characters","options":[{"label":"choice up to 60 characters","description":"its consequence or trade-off, up to 320 characters"}]}. Offer 2-4 distinct choices in the user's language, one plain-text line per field, and never the reserved labels "Other", "Type something." or "Next" because a custom answer is always available. Request only inputs the user must supply, such as donor identity or experimental design; the parent relays this question with ask_user_question before dependent analysis. Invalid or ineligible questions are ignored. Keep the complete handoff including the original question within 8 KiB. Keep tables, logs and full data in the workspace and give references so the parent can inspect them. Distinguish the result of this subtask from the whole research question. The main agent decides the next action from the original user request, approved scope and these findings.`
