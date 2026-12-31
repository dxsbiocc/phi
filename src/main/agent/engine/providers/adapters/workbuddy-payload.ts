export type WorkBuddyErrorKind =
  | 'hard_credit'
  | 'soft_rate'
  | 'model_busy'
  | 'model_tier'
  | 'session_dead'
  | 'channel_reject'
  | 'model_queue'
  | 'account_restricted'
  | 'policy_reject'
  | 'model_not_found'
  | 'gateway_auth'
  | 'client'
  | 'server'

export const WORKBUDDY_FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.'

const MAX_TOOL_SCHEMA_DEPTH = 32
const ZERO_WIDTH_SPACE = '\u200B'

const HARD_CREDIT_MARKERS = [
  'insufficient credit',
  'no credit',
  'credit exhausted',
  'credits exhausted',
  'out of credit',
  'quota exceeded',
  'payment required',
  '积分不足',
  '额度不足',
  '余额不足',
  '积分用完',
  '额度用尽'
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeToolChoice(next: Record<string, unknown>): void {
  const suppress = (): void => {
    delete next.tools
    delete next.functions
  }
  if (!('tool_choice' in next)) return
  const choice = next.tool_choice
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete next.tool_choice
      suppress()
    }
    return
  }
  if (isRecord(choice)) {
    const type = typeof choice.type === 'string' ? choice.type.trim().toLowerCase() : ''
    if (type === 'none') {
      delete next.tool_choice
      suppress()
    } else if (type === 'auto' || type === 'required') {
      next.tool_choice = type
    } else if (type === 'function') {
      const fn = isRecord(choice.function) ? choice.function : undefined
      let name = typeof fn?.name === 'string' ? fn.name : ''
      if (!name && typeof choice.name === 'string') name = choice.name
      name = name.trim()
      next.tool_choice = name || 'auto'
    } else {
      delete next.tool_choice
    }
    return
  }
  delete next.tool_choice
}

function normalizeSchemaNode(node: unknown, depth = 0): void {
  if (!isRecord(node) || depth > MAX_TOOL_SCHEMA_DEPTH) return
  if (typeof node.exclusiveMinimum === 'boolean') {
    if (node.exclusiveMinimum && typeof node.minimum === 'number') {
      node.exclusiveMinimum = node.minimum
      delete node.minimum
    } else {
      delete node.exclusiveMinimum
    }
  }
  if (typeof node.exclusiveMaximum === 'boolean') {
    if (node.exclusiveMaximum && typeof node.maximum === 'number') {
      node.exclusiveMaximum = node.maximum
      delete node.maximum
    } else {
      delete node.exclusiveMaximum
    }
  }
  if (Array.isArray(node.items)) {
    if (node.prefixItems === undefined) {
      node.prefixItems = node.items
    }
    delete node.items
  }
  if ('required' in node && !Array.isArray(node.required)) {
    delete node.required
  } else if (Array.isArray(node.required)) {
    node.required = node.required.filter((item): item is string => typeof item === 'string')
  }
  if (isRecord(node.properties)) {
    for (const prop of Object.values(node.properties)) {
      normalizeSchemaNode(prop, depth + 1)
    }
  }
  if (isRecord(node.additionalProperties)) {
    normalizeSchemaNode(node.additionalProperties, depth + 1)
  }
  if (isRecord(node.items)) {
    normalizeSchemaNode(node.items, depth + 1)
  }
  for (const arrayKey of ['prefixItems', 'anyOf', 'oneOf', 'allOf'] as const) {
    const arr = node[arrayKey]
    if (Array.isArray(arr)) {
      for (const entry of arr) normalizeSchemaNode(entry, depth + 1)
    }
  }
}

function normalizeToolSchemas(next: Record<string, unknown>): void {
  for (const key of ['tools', 'functions'] as const) {
    const list = next[key]
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (!isRecord(entry)) continue
      if (isRecord(entry.function)) {
        normalizeSchemaNode(entry.function.parameters)
      } else {
        normalizeSchemaNode(entry.parameters)
      }
    }
  }
}

/**
 * Mirror assistant `reasoning_content` onto `reasoning` when absent (dsh #390):
 * CN gateway (`copilot.tencent.com`, e.g. `hy4flash-free` / `hy4.1-flash`)
 * reads `reasoning` for historical thinking recall while ignoring `reasoning_content`.
 */
function mirrorReasoningContentField(next: Record<string, unknown>): void {
  if (!Array.isArray(next.messages)) return
  for (const msg of next.messages) {
    if (!isRecord(msg) || msg.role !== 'assistant') continue
    if (
      typeof msg.reasoning_content === 'string' &&
      msg.reasoning_content.length > 0 &&
      msg.reasoning === undefined
    ) {
      msg.reasoning = msg.reasoning_content
    }
  }
}

export function normalizeWorkBuddyChatPayload(payload: unknown): unknown {
  if (!isRecord(payload)) return payload
  const next: Record<string, unknown> = { ...payload, stream: true }
  if (typeof next.max_completion_tokens === 'number' && next.max_tokens === undefined) {
    next.max_tokens = next.max_completion_tokens
  }
  delete next.max_completion_tokens

  const rawMessages = Array.isArray(next.messages) ? next.messages : []
  const messages = rawMessages.map((msg) =>
    isRecord(msg) && msg.role === 'developer' ? { ...msg, role: 'system' } : msg
  )
  if (messages.length > 0) {
    const first = messages[0]
    const firstRole = isRecord(first) ? first.role : undefined
    if (firstRole !== 'system') {
      messages.unshift({ role: 'system', content: WORKBUDDY_FALLBACK_SYSTEM_PROMPT })
    }
    next.messages = messages
  }
  normalizeToolChoice(next)
  normalizeToolSchemas(next)
  mirrorReasoningContentField(next)
  return next
}

function startsWithNeutralHead(text: string): boolean {
  return text.trimStart().toLowerCase().startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT.toLowerCase())
}

/**
 * Rung 1 of the 11128 channel-gate rescue ladder (dsh #297):
 * Prepend the neutral head in-place on `system` messages without mutating
 * message roles or planting persona lines into `assistant` history.
 */
export function applyWorkBuddyNeutralHead(bodyJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(bodyJson)
    if (!isRecord(parsed) || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
      return undefined
    }
    let changed = false
    const messages = parsed.messages.map((msg) => {
      if (!isRecord(msg) || msg.role !== 'system') return msg
      if (typeof msg.content === 'string') {
        const trimmed = msg.content.trim()
        if (!trimmed || startsWithNeutralHead(trimmed)) return msg
        changed = true
        return { ...msg, content: `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${msg.content}` }
      }
      if (Array.isArray(msg.content)) {
        let partChanged = false
        const parts = msg.content.map((part) => {
          if (
            !isRecord(part) ||
            (part.type !== undefined && part.type !== 'text') ||
            typeof part.text !== 'string'
          ) {
            return part
          }
          const trimmed = part.text.trim()
          if (!trimmed || startsWithNeutralHead(trimmed)) return part
          partChanged = true
          return { ...part, text: `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${part.text}` }
        })
        if (partChanged) {
          changed = true
          return { ...msg, content: parts }
        }
      }
      return msg
    })
    return changed ? JSON.stringify({ ...parsed, messages }) : undefined
  } catch {
    return undefined
  }
}

/**
 * Rung 2 of the 11128 channel-gate rescue ladder:
 * Insert zero-width spaces after sentence/clause punctuation inside scanned
 * `system`/`assistant` text to break exact-substring channel fingerprints
 * without altering any words read by the model.
 */
export function perturbWorkBuddyChannelFingerprints(bodyJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(bodyJson)
    if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return undefined
    let changed = false
    const perturb = (text: string): string => {
      const next = text.replace(/([.!?。！？,;:\n])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`)
      if (next !== text) changed = true
      return next
    }
    const messages = parsed.messages.map((msg) => {
      if (!isRecord(msg) || (msg.role !== 'system' && msg.role !== 'assistant')) return msg
      if (typeof msg.content === 'string') {
        const nextContent = perturb(msg.content)
        return nextContent === msg.content ? msg : { ...msg, content: nextContent }
      }
      if (Array.isArray(msg.content)) {
        const parts = msg.content.map((part) => {
          if (
            !isRecord(part) ||
            (part.type !== undefined && part.type !== 'text') ||
            typeof part.text !== 'string'
          ) {
            return part
          }
          const nextText = perturb(part.text)
          return nextText === part.text ? part : { ...part, text: nextText }
        })
        return { ...msg, content: parts }
      }
      return msg
    })
    return changed ? JSON.stringify({ ...parsed, messages }) : undefined
  } catch {
    return undefined
  }
}

function parseBusinessCode(bodyText: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (!isRecord(parsed)) return undefined
    const nestedError = isRecord(parsed.error) ? parsed.error : undefined
    const nestedData = nestedError && isRecord(nestedError.data) ? nestedError.data : undefined
    for (const candidate of [parsed.code, nestedError?.code, nestedData?.code]) {
      if (typeof candidate === 'number') return candidate
      if (typeof candidate === 'string' && /^\d+$/.test(candidate)) return Number(candidate)
    }
  } catch {
    return undefined
  }
  return undefined
}

export function classifyWorkBuddyError(status: number, bodyText: string): WorkBuddyErrorKind {
  const lower = bodyText.toLowerCase()
  const code = parseBusinessCode(bodyText)
  if (code === 12153 || lower.includes('offline user session not found')) return 'session_dead'
  if (code === 14018 || HARD_CREDIT_MARKERS.some((marker) => lower.includes(marker))) {
    return 'hard_credit'
  }
  if (code === 14003) return 'model_busy'
  if (code === 6004) return 'soft_rate'
  if (code === 6020 || code === 6021 || code === 6022) return 'model_queue'
  if (code === 11128) return 'channel_reject'
  if (code === 11158) return 'model_tier'
  if (code === 11102) return 'model_not_found'
  if (code === 11140) {
    return lower.includes('异常行为') || lower.includes('unusual activity')
      ? 'account_restricted'
      : 'policy_reject'
  }
  if (status === 429) return 'soft_rate'
  if (status === 401 || status === 403) return 'gateway_auth'
  return status >= 500 ? 'server' : 'client'
}

export function formatWorkBuddyUpstreamError(status: number, bodyText: string): string {
  const kind = classifyWorkBuddyError(status, bodyText)
  const prefix: Record<WorkBuddyErrorKind, string> = {
    hard_credit: 'WorkBuddy 积分已耗尽，请充值或切换其他模型/账号',
    soft_rate: 'WorkBuddy 账号触发速率限制，请稍后重试',
    model_busy: 'WorkBuddy 当前模型繁忙 (14003)，请约 1 分钟后重试或切换其他模型',
    model_tier: '当前 WorkBuddy 套餐不包含此模型 (11158)',
    session_dead: 'WorkBuddy 登录会话已失效 (12153)，请在设置中重新登录',
    channel_reject: 'WorkBuddy 网关渠道校验拒绝了该请求 (11128)',
    model_queue: 'WorkBuddy 当前模型排队中，请稍后重试',
    account_restricted: 'WorkBuddy 账号存在异常行为被限制使用',
    policy_reject: 'WorkBuddy 内容安全策略拒绝了该请求',
    model_not_found: 'WorkBuddy 上游已下线该模型 (11102)，请刷新模型目录',
    gateway_auth: 'WorkBuddy 网关鉴权失败，请检查登录状态或重新登录',
    client: `WorkBuddy 请求参数被拒绝 (HTTP ${status})`,
    server: `WorkBuddy 上游服务异常 (HTTP ${status})`
  }
  return `${prefix[kind]}: ${bodyText.slice(0, 300)}`
}
