import type { RuntimePromptOptions } from '../runtime/runtime-adapter'

import { errorMessage as sharedErrorMessage } from '../../../shared/errorCodes'
const CONTINUE_PROMPT =
  '请继续完成用户上一条请求，沿用当前对话和已有工具结果，从中断处继续。不要重复执行已经成功完成的操作。'

type FallbackModel = { provider: string; id: string; name: string }
type FallbackSession<Model, Options> = {
  readonly model?: Model
  readonly messages: readonly unknown[]
  prompt(text: string, options: Options): Promise<unknown>
  setModel(model: Model): Promise<unknown>
}

function modelKey(model: Pick<FallbackModel, 'provider' | 'id'>): string {
  return `${model.provider}/${model.id}`
}

const NON_FALLBACK_CONTROL_RE =
  /\b(?:abort(?:ed|ing)?|AbortError|cancel(?:led|ed|ing)?|NOT_CONTROLLER)\b|\[PHI_KERNEL:NOT_CONTROLLER\]|permission.*(?:tool|command|file)|approval|denied.*(?:tool|command|file)|user\s+(?:rejected|declined|denied)/i

const FALLBACK_HTTP_STATUS_CODES = new Set([401, 402, 403, 404, 408, 409, 413, 429])

const START_HTTP_STATUS_RE = /^\s*(?:error\s*[:=-]?\s*)?(4\d\d|5\d\d)\b/i
const LABELED_HTTP_STATUS_RE =
  /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s*code)?|error(?:\s*code)?|code|returned|failed\s+with)\s*[:=(-]?\s*(4\d\d|5\d\d)\b/gi
const BRACKETED_HTTP_STATUS_RE = /[[(]\s*(4\d\d|5\d\d)\s*[\])]/g
const BARE_FALLBACK_STATUS_RE = /\b(?:401|402|403|404|408|409|413|429|5\d\d)\b/

const MODEL_IDENTIFIER_ERROR_RE = new RegExp(
  [
    String.raw`\bmodel(?:_id|\s+id|\s+name)?\s+(?:is\s+|was\s+|has\s+been\s+)?(?:not\s+found|unavailable|unsupported|deprecated|decommissioned|retired|does\s+not\s+exist|not\s+valid|invalid|unknown)\b`,
    String.raw`\bmodel(?:_id|\s+id|\s+name)?\s+['"\`][^'"\`\n]{1,80}['"\`]\s+(?:is\s+|was\s+|has\s+been\s+)?(?:not\s+found|unavailable|unsupported|deprecated|decommissioned|retired|does\s+not\s+exist|not\s+valid|invalid|unknown)\b`,
    String.raw`\bmodel(?:_id|\s+id|\s+name)?\s+[\w./:@-]+\s+(?:is|was|has\s+been)\s+(?:not\s+found|unavailable|unsupported|deprecated|decommissioned|retired|not\s+valid|invalid|unknown)\b`,
    String.raw`\bmodel(?:_id|\s+id|\s+name)?\s+[\w./:@-]+\s+(?:not\s+found|does\s+not\s+exist)\b`,
    String.raw`\bmodel_(?:not_found|unavailable|unsupported|invalid|unknown|deprecated)\b`,
    String.raw`\b(?:unknown|invalid|unsupported|unavailable|deprecated)[_\s]+model\b`
  ].join('|'),
  'i'
)

const PROVIDER_OR_TRANSPORT_RE =
  /rate.?limit|quota|credit\s+balance|billing|capacity|overload|authentication|unauthorized|api.?key|\bprovider\b[^.\n]{0,40}\b(?:error|fail(?:ed|ure)?|unavailable|overload(?:ed)?|timeout|timed out|down|refused|rejected|limit|restrict(?:ed)?|unsupported|not found|disabled)\b|\b(?:no|missing|unknown|unavailable)\s+provider\b|region|country|territory|network|fetch failed|timeout|timed out|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|stream[^.\n]{0,40}(?:closed|ended|error|interrupted|timeout)/i

const MODEL_CAPABILITY_MISMATCH_RE = new RegExp(
  [
    String.raw`context[_\s-]?(?:length|window)|maximum\s+context|too\s+many\s+tokens|token\s+limit`,
    String.raw`(?:prompt|input|message|request)\s+(?:is\s+)?too\s+(?:long|large)`,
    String.raw`(?:exceeds?|exceeded)\s+(?:the\s+)?(?:model'?s?\s+)?(?:max(?:imum)?\s+)?(?:context|token|input|output|prompt|request)\s*(?:length|window|limit|size)?`,
    String.raw`max(?:_completion)?_tokens[^.\n]{0,40}(?:exceed|limit|too\s+large|unsupported|not\s+supported)`,
    String.raw`payload\s+too\s+large`,
    String.raw`(?:unsupported|not\s+supported|does\s+not\s+support|doesn't\s+support|unrecognized|unknown)\s+(?:model|parameter|param|option|field|feature|modality|format|media\s+type|mime\s+type|image|images|vision|audio|video|pdf|document|tool(?:\s+format|\s+choice|\s+use)?|tools|function(?:\s+calling)?|reasoning(?:_effort)?|thinking(?:_budget)?|effort|budget|cache(?:_control)?|service_tier|response_format|structured\s+output)`,
    String.raw`(?:model|endpoint|api|parameter|param|reasoning(?:_effort)?|thinking(?:_budget)?|budget_tokens|effort|image|images|image_url|vision|multimodal|audio|video|pdf|tool|tools|tool_choice|tool\s+format|function\s+calling|structured\s+output|response_format|json_schema|developer\s+role|system\s+message|prompt\s+caching|cache_control|service_tier|temperature|top_p|top_k|max_tokens|max_completion_tokens)\b[^.\n]{0,80}\b(?:is\s+not\s+supported|are\s+not\s+supported|not\s+supported|unsupported|does\s+not\s+support|doesn't\s+support|cannot\s+(?:process|accept|handle)|not\s+available|unavailable|not\s+allowed|incompatible|only\s+supports|unknown\s+parameter|unrecognized\s+(?:parameter|field|option))`,
    String.raw`(?:unsupported|invalid|unknown|unrecognized)\s+(?:value\s+for\s+)?['"\`]?(?:reasoning(?:_effort)?|thinking(?:_budget)?|budget_tokens|effort|cache_control|service_tier|max_completion_tokens|tool_choice|response_format|model)['"\`]?`,
    String.raw`extra\s+inputs?\s+(?:are\s+)?not\s+permitted[^.\n]{0,80}(?:reasoning|thinking|effort|cache|service_tier|max_completion_tokens)`
  ].join('|'),
  'i'
)

const DETERMINISTIC_CLIENT_VALIDATION_RE =
  /(?:malformed|invalid)\s+(?:json|tool\s+call|request|payload|schema|arguments?|syntax)|schema\s+validation|json\s+schema|invalid_request_error|could\s+not\s+parse\s+json|missing\s+required\s+(?:parameter|field)/i

function isFallbackStatusCode(code: number): boolean {
  return FALLBACK_HTTP_STATUS_CODES.has(code) || (code >= 500 && code <= 599)
}

function extractExplicitHttpStatuses(error: unknown, message: string): number[] {
  const codes = new Set<number>()
  if (error && typeof error === 'object') {
    const record = error as { status?: unknown; statusCode?: unknown; errorStatus?: unknown }
    for (const candidate of [record.status, record.statusCode, record.errorStatus]) {
      if (
        typeof candidate === 'number' &&
        Number.isInteger(candidate) &&
        candidate >= 400 &&
        candidate <= 599
      ) {
        codes.add(candidate)
      }
    }
  }
  const startMatch = START_HTTP_STATUS_RE.exec(message)
  if (startMatch) codes.add(Number(startMatch[1]))
  for (const match of message.matchAll(LABELED_HTTP_STATUS_RE)) codes.add(Number(match[1]))
  for (const match of message.matchAll(BRACKETED_HTTP_STATUS_RE)) codes.add(Number(match[1]))
  return [...codes]
}

/**
 * Classify whether an error justifies automatically switching to another model.
 * Allows fallback on transport/auth/quota/availability/5xx errors and on 400/422
 * model capability mismatches, while refusing deterministic payload/schema bugs
 * and user abort/approval rejections.
 */
export function isModelRequestError(error: unknown): boolean {
  const message = sharedErrorMessage(error)
  if (NON_FALLBACK_CONTROL_RE.test(message)) return false

  const explicitStatuses = extractExplicitHttpStatuses(error, message)
  if (explicitStatuses.some(isFallbackStatusCode)) return true

  if (
    PROVIDER_OR_TRANSPORT_RE.test(message) ||
    MODEL_IDENTIFIER_ERROR_RE.test(message) ||
    MODEL_CAPABILITY_MISMATCH_RE.test(message)
  ) {
    return true
  }

  // An explicit 400/422 without any capability or provider signal is treated as
  // a deterministic client/request validation error rather than a model failure.
  if (explicitStatuses.some((code) => code === 400 || code === 422)) return false

  return BARE_FALLBACK_STATUS_RE.test(message)
}

function shouldFallbackForRecordedFailure(message: string): boolean {
  if (NON_FALLBACK_CONTROL_RE.test(message)) return false
  if (isModelRequestError(message)) return true
  const explicitStatuses = extractExplicitHttpStatuses(undefined, message)
  if (explicitStatuses.some((code) => code === 400 || code === 422)) return false
  if (DETERMINISTIC_CLIENT_VALIDATION_RE.test(message)) return false
  return true
}

async function selectFallbackModel<Model extends FallbackModel, Options>(
  session: FallbackSession<Model, Options>,
  candidate: Model,
  isCurrent: () => boolean
): Promise<'selected' | 'unavailable' | 'cancelled'> {
  if (!isCurrent()) return 'cancelled'
  try {
    await session.setModel(candidate)
  } catch (error) {
    if (!isCurrent()) return 'cancelled'
    if (!isModelRequestError(error)) throw error
    return 'unavailable'
  }
  return isCurrent() ? 'selected' : 'cancelled'
}

function continuationOptions<Options extends RuntimePromptOptions>(options: Options): Options {
  return {
    ...options,
    images: undefined,
    synthetic: true,
    userInitiated: false,
    expandPromptTemplates: false
  }
}

/**
 * Keep the same run and history while trying each configured model at most once.
 * The caller owns automatic selection intent; fallback never saves a manual preference.
 */
export async function promptWithAutomaticModelFallback<
  Model extends FallbackModel,
  Options extends RuntimePromptOptions = RuntimePromptOptions
>(input: {
  session: FallbackSession<Model, Options>
  text: string
  options: Options
  automatic: boolean
  isCurrent(): boolean
  recordedFailure(): string | undefined
  clearFailure(): void
  candidates(): Promise<Model[]>
  onSwitch(from: Model, to: Model, error: string): void
}): Promise<void> {
  const { session } = input
  const attempted = new Set<string>()
  let candidates: Model[] | undefined
  let options = input.options
  let text = input.text

  while (input.isCurrent()) {
    const current = session.model
    if (current) attempted.add(modelKey(current))
    const historyLength = session.messages.length
    let failure: unknown
    let threw = false
    try {
      await session.prompt(text, options)
      failure = input.recordedFailure()
      if (!failure) return
    } catch (error) {
      failure = error
      threw = true
    }
    if (!input.isCurrent()) return
    const recorded = input.recordedFailure()
    const canFallback = recorded
      ? shouldFallbackForRecordedFailure(recorded)
      : isModelRequestError(failure)
    if (!input.automatic || !current || !canFallback) {
      if (threw) throw failure
      return
    }

    const errorMessage = recorded ?? sharedErrorMessage(failure)
    const admitted = !!recorded || session.messages.length > historyLength
    candidates ??= await input.candidates()
    if (!input.isCurrent()) return
    let switched = false
    for (const candidate of candidates) {
      const key = modelKey(candidate)
      if (attempted.has(key)) continue
      attempted.add(key)
      const selection = await selectFallbackModel(session, candidate, input.isCurrent)
      if (selection === 'cancelled') return
      if (selection === 'unavailable') continue
      input.onSwitch(current, candidate, errorMessage)
      input.clearFailure()
      // Before admission there is no user message to continue. Otherwise a hidden
      // developer continuation preserves the original user message and tool results.
      if (admitted) {
        text = CONTINUE_PROMPT
        options = continuationOptions(input.options)
      }
      switched = true
      break
    }
    if (!switched) {
      // Preserve the final provider's diagnostic and the caller's existing failure path.
      if (threw) throw failure
      return
    }
  }
}
