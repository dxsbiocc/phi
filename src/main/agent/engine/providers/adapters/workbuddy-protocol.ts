import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FetchImpl, OAuthCredentials } from '@oh-my-pi/pi-ai'

export class WorkBuddyRefreshError extends Error {
  readonly status: number | undefined
  readonly code: number | undefined
  readonly definitive: boolean

  constructor(
    message: string,
    options: { status?: number; code?: number; definitive: boolean; cause?: unknown }
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'WorkBuddyRefreshError'
    this.status = options.status
    this.code = options.code
    this.definitive = options.definitive
  }
}

export {
  FALLBACK_WORKBUDDY_MODELS_CN,
  FALLBACK_WORKBUDDY_MODELS_GLOBAL,
  fetchWorkBuddyCredits,
  fetchWorkBuddyModels,
  selectWorkBuddyCliModels,
  type WorkBuddyCreditPackage,
  type WorkBuddyCredits
} from './workbuddy-catalog'

export type WorkBuddyRegion = 'cn' | 'global'

export interface WorkBuddySessionIdentity {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly domain: string
  readonly uid: string
  readonly enterpriseId?: string
}

export interface WorkBuddyOAuthStartResult {
  readonly base: string
  readonly state: string
  readonly authUrl: string
  readonly expiresInSec: number
}

export interface WorkBuddyOAuthTokenResult {
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiresAtMs: number
  readonly domain: string
  readonly uid: string
  readonly nickname?: string
  readonly uin?: string
  readonly enterpriseId?: string
}

export interface WorkBuddyRefreshOutcome {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly expiresInSec?: number
  readonly domain?: string
}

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

export const WORKBUDDY_CN_CHAT_BASE = 'https://copilot.tencent.com'
export const WORKBUDDY_CN_BILLING_BASE = 'https://www.codebuddy.cn'
export const WORKBUDDY_GLOBAL_BASE = 'https://www.workbuddy.ai'
export const WORKBUDDY_API_PREFIX = '/v2/plugin'
export const WORKBUDDY_CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
export const WORKBUDDY_CN_PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
export const WORKBUDDY_GLOBAL_DESKTOP_UA = 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0'
export const WORKBUDDY_APP_VERSION = '5.8.3'
export const WORKBUDDY_OAUTH_TIMEOUT_SEC = 300
export const WORKBUDDY_CN_BASE_ENV = 'WORKBUDDY_CN_BASE'
export const WORKBUDDY_JSON_TIMEOUT_MS = 30_000
export const WORKBUDDY_FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.'
export const WORKBUDDY_STRUCTURED_KEY_PREFIX = 'wbcred:v1:'

const ALLOWED_CN_SUFFIXES = [
  'copilot.tencent.com',
  'tencentbuddy.com',
  'workbuddy.cn',
  'codebuddy.cn'
] as const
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

export function isWorkBuddyRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function firstWorkBuddyString(
  source: Record<string, unknown>,
  keys: readonly string[]
): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function optionalString(
  source: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  const value = firstWorkBuddyString(source, keys)
  return value === '' ? undefined : value
}

export function workbuddyEnvelopeData(doc: Record<string, unknown>): Record<string, unknown> {
  return isWorkBuddyRecord(doc.data) ? doc.data : {}
}

function parseExpiryMs(
  source: Record<string, unknown>,
  absoluteKeys: readonly string[],
  ttlKeys: readonly string[]
): number | undefined {
  for (const key of absoluteKeys) {
    const value = source[key]
    const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? num : num * 1000
  }
  for (const key of ttlKeys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Date.now() + value * 1000
    }
  }
  return undefined
}

export async function readWorkBuddyJsonObject(
  response: Response
): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await response.text())
    return isWorkBuddyRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function workbuddyRegionOf(domain: string | undefined): WorkBuddyRegion {
  const lowered = (domain ?? '').trim().toLowerCase()
  if (
    lowered === 'workbuddy.ai' ||
    lowered.endsWith('.workbuddy.ai') ||
    lowered === 'codebuddy.ai' ||
    lowered.endsWith('.codebuddy.ai')
  ) {
    return 'global'
  }
  return 'cn'
}

export function resolveWorkBuddyCnGateway(rawOverride?: string): string {
  const trimmed = (rawOverride ?? process.env[WORKBUDDY_CN_BASE_ENV] ?? '')
    .trim()
    .replace(/\/+$/, '')
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return ''
    const host = parsed.hostname.toLowerCase()
    const allowed = ALLOWED_CN_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`)
    )
    return allowed ? parsed.origin : ''
  } catch {
    return ''
  }
}

export function workbuddyGlobalBase(domain: string | undefined): string {
  const lowered = (domain ?? '').trim().toLowerCase()
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) {
    return 'https://www.codebuddy.ai'
  }
  return WORKBUDDY_GLOBAL_BASE
}

export function workbuddyChatBase(domain: string | undefined, cnOverride?: string): string {
  if (workbuddyRegionOf(domain) === 'global') return workbuddyGlobalBase(domain)
  return resolveWorkBuddyCnGateway(cnOverride) || WORKBUDDY_CN_CHAT_BASE
}

export function resolveWorkBuddyChatTargetInput(
  input: string | URL | Request,
  domain: string | undefined,
  cnOverride?: string
): string | URL | Request {
  const endpoint = `${workbuddyChatBase(domain, cnOverride)}/v2/chat/completions`
  if (typeof input === 'string') {
    return input.includes('/v2/chat/completions') ? endpoint : input
  }
  if (input instanceof URL) {
    return input.href.includes('/v2/chat/completions') ? endpoint : input
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.url.includes('/v2/chat/completions') ? new Request(endpoint, input) : input
  }
  return input
}

export function workbuddyBillingBase(domain: string | undefined, cnOverride?: string): string {
  if (workbuddyRegionOf(domain) === 'global') return workbuddyGlobalBase(domain)
  return resolveWorkBuddyCnGateway(cnOverride) || WORKBUDDY_CN_BILLING_BASE
}

export function workbuddyOriginReferer(domain: string | undefined): string {
  return workbuddyRegionOf(domain) === 'global'
    ? workbuddyGlobalBase(domain)
    : WORKBUDDY_CN_BILLING_BASE
}

export function encodeWorkBuddyApiKey(credentials: OAuthCredentials): string {
  return (
    WORKBUDDY_STRUCTURED_KEY_PREFIX +
    JSON.stringify({
      t: credentials.access,
      u: credentials.accountId ?? '',
      e: credentials.orgId ?? '',
      d: credentials.enterpriseUrl ?? ''
    })
  )
}

export function decodeWorkBuddyApiKey(
  rawApiKey: string | undefined,
  defaultDomain: string
): WorkBuddySessionIdentity | undefined {
  if (!rawApiKey || !rawApiKey.trim()) return undefined
  if (rawApiKey.startsWith(WORKBUDDY_STRUCTURED_KEY_PREFIX)) {
    try {
      const parsed: unknown = JSON.parse(rawApiKey.slice(WORKBUDDY_STRUCTURED_KEY_PREFIX.length))
      if (isWorkBuddyRecord(parsed) && typeof parsed.t === 'string' && parsed.t.trim() !== '') {
        return {
          accessToken: parsed.t.trim(),
          uid: typeof parsed.u === 'string' ? parsed.u.trim() : '',
          ...(typeof parsed.e === 'string' && parsed.e.trim() !== ''
            ? { enterpriseId: parsed.e.trim() }
            : {}),
          domain:
            typeof parsed.d === 'string' && parsed.d.trim() !== '' ? parsed.d.trim() : defaultDomain
        }
      }
    } catch {
      return undefined
    }
  }
  return { accessToken: rawApiKey.trim(), uid: '', domain: defaultDomain }
}

export function decodeJwtIdentity(token: string): {
  sub: string
  nickname: string
  uin: string
  preferredUsername: string
} {
  const empty = { sub: '', nickname: '', uin: '', preferredUsername: '' }
  const parts = token.split('.')
  if (parts.length < 2) return empty
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'))
    if (!isWorkBuddyRecord(parsed)) return empty
    return {
      sub: firstWorkBuddyString(parsed, ['sub', 'Sub']),
      nickname: firstWorkBuddyString(parsed, ['nickname', 'NickName']),
      uin: firstWorkBuddyString(parsed, ['uin', 'Uin']),
      preferredUsername: firstWorkBuddyString(parsed, [
        'preferred_username',
        'preferredUsername',
        'PreferredUsername'
      ])
    }
  } catch {
    return empty
  }
}

export async function startWorkBuddyOAuth(
  region: WorkBuddyRegion,
  fetchImpl: FetchImpl = fetch,
  signal?: AbortSignal
): Promise<WorkBuddyOAuthStartResult> {
  const base = region === 'global' ? WORKBUDDY_GLOBAL_BASE : workbuddyBillingBase('codebuddy.cn')
  const timeout = AbortSignal.timeout(WORKBUDDY_JSON_TIMEOUT_MS)
  const response = await fetchImpl(`${base}${WORKBUDDY_API_PREFIX}/auth/state?platform=workbuddy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: '{}',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  })
  const doc = await readWorkBuddyJsonObject(response)
  if (!doc) throw new Error(`WorkBuddy 登录服务返回非 JSON 响应 (HTTP ${response.status})`)
  const data = workbuddyEnvelopeData(doc)
  const state = firstWorkBuddyString(data, ['state', 'State'])
  if (!state) throw new Error(`WorkBuddy 登录服务未返回有效 state (HTTP ${response.status})`)
  const authUrl =
    firstWorkBuddyString(data, ['authUrl', 'auth_url', 'url', 'Url']) ||
    `${base}/login?state=${encodeURIComponent(state)}`
  return { base, state, authUrl, expiresInSec: WORKBUDDY_OAUTH_TIMEOUT_SEC }
}

async function fetchWorkBuddyAccountProfile(
  base: string,
  accessToken: string,
  domain: string,
  fetchImpl: FetchImpl,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    ...(domain ? { 'X-Domain': domain } : {})
  }
  for (const path of [`${WORKBUDDY_API_PREFIX}/account`, `${WORKBUDDY_API_PREFIX}/login/account`]) {
    try {
      const timeout = AbortSignal.timeout(WORKBUDDY_JSON_TIMEOUT_MS)
      const response = await fetchImpl(`${base}${path}`, {
        method: 'GET',
        headers,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      })
      const doc = await readWorkBuddyJsonObject(response)
      if (!doc) continue
      const candidate = workbuddyEnvelopeData(doc)
      if (firstWorkBuddyString(candidate, ['uid', 'Uid', 'userId', 'UserID']) !== '') {
        return candidate
      }
    } catch {
      // Fall back to legacy endpoint or JWT claims.
    }
  }
  return {}
}

export async function pollWorkBuddyOAuthOnce(
  session: Pick<WorkBuddyOAuthStartResult, 'base' | 'state'>,
  fetchImpl: FetchImpl = fetch,
  signal?: AbortSignal
): Promise<WorkBuddyOAuthTokenResult | null> {
  const timeout = AbortSignal.timeout(WORKBUDDY_JSON_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchImpl(
      `${session.base}${WORKBUDDY_API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`,
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      }
    )
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
  const doc = await readWorkBuddyJsonObject(response)
  if (!doc) return null
  const code = typeof doc.code === 'number' ? doc.code : -1
  if (code !== 0 && code !== 200) return null
  const data = workbuddyEnvelopeData(doc)
  const accessToken = firstWorkBuddyString(data, ['accessToken', 'access_token', 'AccessToken'])
  if (!accessToken) return null

  const tokenDomain = firstWorkBuddyString(data, ['domain', 'Domain'])
  const profile = await fetchWorkBuddyAccountProfile(
    session.base,
    accessToken,
    tokenDomain,
    fetchImpl,
    signal
  )
  const jwt = decodeJwtIdentity(accessToken)
  const uid = firstWorkBuddyString(profile, ['uid', 'Uid', 'userId', 'UserID']) || jwt.sub
  if (!uid) {
    throw new Error('WorkBuddy 登录成功但无法获取账号标识（uid），请稍后重试。')
  }
  const nickname =
    optionalString(profile, ['nickname', 'NickName', 'ScreenName']) ??
    (jwt.nickname || undefined) ??
    (jwt.preferredUsername || undefined)
  const uin = optionalString(profile, ['uin', 'Uin']) ?? (jwt.uin || undefined)
  const enterpriseId = optionalString(profile, ['enterpriseId', 'EnterpriseId'])
  const expiresAtMs =
    parseExpiryMs(data, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']) ??
    Date.now() + 3_600_000
  const refreshToken = firstWorkBuddyString(data, ['refreshToken', 'refresh_token', 'RefreshToken'])
  const resolvedDomain =
    tokenDomain ||
    firstWorkBuddyString(profile, ['domain', 'Domain']) ||
    new URL(session.base).hostname

  return {
    accessToken,
    refreshToken,
    expiresAtMs,
    domain: resolvedDomain,
    uid,
    ...(nickname ? { nickname } : {}),
    ...(uin ? { uin } : {}),
    ...(enterpriseId ? { enterpriseId } : {})
  }
}

export async function refreshWorkBuddyToken(
  identity: WorkBuddySessionIdentity,
  fetchImpl: FetchImpl = fetch,
  signal?: AbortSignal
): Promise<WorkBuddyRefreshOutcome> {
  if (!identity.refreshToken) {
    throw new WorkBuddyRefreshError('WorkBuddy 凭据缺少 refreshToken，请重新登录。', {
      status: 401,
      definitive: true
    })
  }
  const origin = workbuddyOriginReferer(identity.domain)
  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: origin,
    Referer: `${origin}/`,
    'User-Agent': WORKBUDDY_CLIENT_UA,
    'X-Refresh-Token': identity.refreshToken,
    'X-Auth-Refresh-Source': 'workbuddy',
    ...(identity.enterpriseId ? { 'X-Enterprise-Id': identity.enterpriseId } : {})
  }
  const timeout = AbortSignal.timeout(WORKBUDDY_JSON_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchImpl(
      `${workbuddyChatBase(identity.domain)}${WORKBUDDY_API_PREFIX}/auth/token/refresh`,
      {
        method: 'POST',
        headers,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      }
    )
  } catch (error) {
    throw new WorkBuddyRefreshError(
      `WorkBuddy Token 刷新网络异常，请稍后重试 (${error instanceof Error ? error.message : String(error)})`,
      {
        cause: error,
        definitive: false
      }
    )
  }
  const rawText = await response.text().catch(() => '')
  let doc: Record<string, unknown> | undefined
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (isWorkBuddyRecord(parsed)) doc = parsed
  } catch {
    doc = undefined
  }
  if (!doc) {
    // Non-JSON responses (such as APISIX/openresty HTML 401 or 5xx edge pages) are
    // transient gateway rejections rather than proof of credential revocation.
    throw new WorkBuddyRefreshError(
      `WorkBuddy 网关暂时拒绝刷新 (HTTP ${response.status})，请稍后重试。`,
      {
        status: response.status,
        definitive: false
      }
    )
  }
  const code = typeof doc.code === 'number' ? doc.code : -1
  if (!response.ok || (code !== 0 && code !== 200)) {
    const isSessionDead = code === 12153 || /offline user session not found/i.test(rawText)
    const isDefinitive = isSessionDead || response.status === 401 || response.status === 403
    const message = isSessionDead
      ? `WorkBuddy 登录会话已失效 (code ${code})，请重新登录。`
      : `WorkBuddy Token 刷新失败 (HTTP ${response.status}, code ${code})${isDefinitive ? '，请重新登录。' : '，请稍后重试。'}`
    throw new WorkBuddyRefreshError(message, {
      status: response.status,
      ...(code !== -1 ? { code } : {}),
      definitive: isDefinitive
    })
  }
  const data = workbuddyEnvelopeData(doc)
  const accessToken = firstWorkBuddyString(data, ['accessToken', 'access_token'])
  if (!accessToken) {
    throw new WorkBuddyRefreshError('WorkBuddy Token 刷新未返回 accessToken，请稍后重试。', {
      status: response.status,
      definitive: false
    })
  }
  const refreshToken = optionalString(data, ['refreshToken', 'refresh_token'])
  const domain = optionalString(data, ['domain', 'Domain'])
  const now = Date.now()
  const expiresAtMs = parseExpiryMs(data, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in'])
  const expiresInSec =
    expiresAtMs !== undefined && expiresAtMs > now
      ? Math.max(1, Math.round((expiresAtMs - now) / 1000))
      : undefined
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresInSec !== undefined ? { expiresInSec } : {}),
    ...(domain ? { domain } : {})
  }
}

export function ensureWorkBuddyDeviceSalt(agentDir?: string): string {
  if (!agentDir) return createHash('sha256').update('phi-ephemeral-workbuddy-salt').digest('hex')
  const saltPath = join(agentDir, '.workbuddy-device-salt')
  try {
    if (existsSync(saltPath)) {
      const existing = readFileSync(saltPath, 'utf8').trim()
      if (existing.length >= 32) return existing
    }
    mkdirSync(agentDir, { recursive: true })
    const salt = randomBytes(32).toString('hex')
    writeFileSync(saltPath, `${salt}\n`, { encoding: 'utf8', mode: 0o600 })
    return salt
  } catch {
    return createHash('sha256').update(`phi-fallback-${agentDir}`).digest('hex')
  }
}

export function workbuddyUuidv7(nowMs = Date.now()): string {
  const bytes = randomBytes(16)
  const ts = BigInt(Math.max(0, Math.floor(nowMs)))
  bytes[0] = Number((ts >> 40n) & 0xffn)
  bytes[1] = Number((ts >> 32n) & 0xffn)
  bytes[2] = Number((ts >> 24n) & 0xffn)
  bytes[3] = Number((ts >> 16n) & 0xffn)
  bytes[4] = Number((ts >> 8n) & 0xffn)
  bytes[5] = Number(ts & 0xffn)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  return bytes.toString('hex')
}

export function deriveWorkBuddyDeviceId(
  uid: string,
  kind: 'machine' | 'session',
  salt: string
): string {
  return createHash('sha256').update(`workbuddy:${kind}:${salt}:${uid}`).digest('hex').slice(0, 32)
}

export function buildWorkBuddyAttributionHeaders(): Record<string, string> {
  return {
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': WORKBUDDY_APP_VERSION,
    'X-Product': 'WorkBuddy'
  }
}

export function buildWorkBuddyDeviceHeaders(
  identity: Pick<WorkBuddySessionIdentity, 'uid'>,
  deviceSalt?: string
): Record<string, string> {
  if (!deviceSalt || !identity.uid) return {}
  return {
    'X-Machine-ID': deriveWorkBuddyDeviceId(identity.uid, 'machine', deviceSalt),
    'X-Session-ID': deriveWorkBuddyDeviceId(identity.uid, 'session', deviceSalt)
  }
}

function formatDashedUuid(hex32: string): string {
  return `${hex32.slice(0, 8)}-${hex32.slice(8, 12)}-${hex32.slice(12, 16)}-${hex32.slice(16, 20)}-${hex32.slice(20, 32)}`
}

function skipJsonWhitespace(text: string, from: number): number {
  let i = from
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13) i += 1
    else break
  }
  return i
}

function skipJsonStringLiteral(text: string, openQuoteIdx: number): number {
  let i = openQuoteIdx + 1
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (c === 34) return i + 1
    if (c === 92) i += 2
    else i += 1
  }
  return -1
}

function skipJsonValueSlice(text: string, startIdx: number): number {
  const first = text.charCodeAt(startIdx)
  if (first === 34) return skipJsonStringLiteral(text, startIdx)
  if (first !== 123 && first !== 91) {
    let i = startIdx
    while (i < text.length) {
      const c = text.charCodeAt(i)
      if (c === 44 || c === 93 || c === 125 || c === 32 || c === 9 || c === 10 || c === 13) break
      i += 1
    }
    return i > startIdx ? i : -1
  }
  let depth = 0
  let i = startIdx
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (c === 34) {
      i = skipJsonStringLiteral(text, i)
      if (i < 0) return -1
      continue
    }
    if (c === 123 || c === 91) depth += 1
    else if (c === 125 || c === 93) {
      depth -= 1
      if (depth === 0) return i + 1
    }
    i += 1
  }
  return -1
}

function endsWithClosingObjectBrace(text: string): boolean {
  let i = text.length - 1
  while (i >= 0) {
    const c = text.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i -= 1
      continue
    }
    return c === 125
  }
  return false
}

/**
 * O(prefix) top-level scanner extracting `parsed.messages.slice(0, 2)` without
 * `JSON.parse`-ing multi-megabyte conversation histories on every turn.
 */
function extractLeadingWorkBuddyMessagesPrefix(bodyJson: string): unknown[] | null {
  if (!endsWithClosingObjectBrace(bodyJson)) return null
  let i = skipJsonWhitespace(bodyJson, 0)
  if (i >= bodyJson.length || bodyJson.charCodeAt(i) !== 123) return null
  i += 1
  while (i < bodyJson.length) {
    i = skipJsonWhitespace(bodyJson, i)
    if (i >= bodyJson.length) return null
    const ch = bodyJson.charCodeAt(i)
    if (ch === 125) return []
    if (ch !== 34) return null
    const keyEnd = skipJsonStringLiteral(bodyJson, i)
    if (keyEnd < 0) return null
    const isMessagesKey = keyEnd - i === 10 && bodyJson.startsWith('"messages"', i)
    i = skipJsonWhitespace(bodyJson, keyEnd)
    if (i >= bodyJson.length || bodyJson.charCodeAt(i) !== 58) return null
    i = skipJsonWhitespace(bodyJson, i + 1)
    if (i >= bodyJson.length) return null
    if (!isMessagesKey) {
      i = skipJsonValueSlice(bodyJson, i)
      if (i < 0) return null
      i = skipJsonWhitespace(bodyJson, i)
      if (i < bodyJson.length && bodyJson.charCodeAt(i) === 44) {
        i += 1
        continue
      }
      if (i < bodyJson.length && bodyJson.charCodeAt(i) === 125) return []
      return null
    }
    if (bodyJson.charCodeAt(i) !== 91) return null
    i = skipJsonWhitespace(bodyJson, i + 1)
    if (i >= bodyJson.length) return null
    if (bodyJson.charCodeAt(i) === 93) return []
    const elem0Start = i
    const elem0End = skipJsonValueSlice(bodyJson, elem0Start)
    if (elem0End < 0) return null
    let after0 = skipJsonWhitespace(bodyJson, elem0End)
    let rawArraySlice: string
    if (after0 < bodyJson.length && bodyJson.charCodeAt(after0) === 44) {
      after0 = skipJsonWhitespace(bodyJson, after0 + 1)
      const elem1End = skipJsonValueSlice(bodyJson, after0)
      if (elem1End < 0) return null
      const after1 = skipJsonWhitespace(bodyJson, elem1End)
      const nextCode = after1 < bodyJson.length ? bodyJson.charCodeAt(after1) : -1
      if (nextCode !== 44 && nextCode !== 93) return null
      rawArraySlice = `[${bodyJson.slice(elem0Start, elem0End)},${bodyJson.slice(after0, elem1End)}]`
    } else if (after0 < bodyJson.length && bodyJson.charCodeAt(after0) === 93) {
      rawArraySlice = `[${bodyJson.slice(elem0Start, elem0End)}]`
    } else {
      return null
    }
    const parsedSlice: unknown = JSON.parse(rawArraySlice)
    return Array.isArray(parsedSlice) ? parsedSlice : null
  }
  return null
}

function hashWorkBuddyConversationPrefix(prefix: readonly unknown[]): string {
  const hex = createHash('sha256')
    .update(`phi-wb-conv/v1:${JSON.stringify(prefix)}`)
    .digest('hex')
  const chars = hex.slice(0, 32).split('')
  chars[12] = '4'
  chars[16] = ['8', '9', 'a', 'b'][Number.parseInt(chars[16]!, 16) % 4]!
  return formatDashedUuid(chars.join(''))
}

export function deriveWorkBuddyStableConversationId(bodyJson: string): string {
  try {
    const fastPrefix = extractLeadingWorkBuddyMessagesPrefix(bodyJson)
    if (fastPrefix !== null) {
      if (fastPrefix.length === 0) return formatDashedUuid(workbuddyUuidv7())
      return hashWorkBuddyConversationPrefix(fastPrefix)
    }
    const parsed: unknown = JSON.parse(bodyJson)
    if (
      !isWorkBuddyRecord(parsed) ||
      !Array.isArray(parsed.messages) ||
      parsed.messages.length === 0
    ) {
      return formatDashedUuid(workbuddyUuidv7())
    }
    return hashWorkBuddyConversationPrefix(parsed.messages.slice(0, 2))
  } catch {
    return formatDashedUuid(workbuddyUuidv7())
  }
}

export function buildWorkBuddyChatHeaders(
  identity: WorkBuddySessionIdentity,
  options: { deviceSalt?: string; bodyJson?: string } = {}
): Record<string, string> {
  const origin = workbuddyOriginReferer(identity.domain)
  const region = workbuddyRegionOf(identity.domain)
  const requestId = workbuddyUuidv7()
  const messageId = workbuddyUuidv7()
  const conversationId = options.bodyJson
    ? deriveWorkBuddyStableConversationId(options.bodyJson)
    : formatDashedUuid(workbuddyUuidv7())
  return {
    Authorization: `Bearer ${identity.accessToken}`,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': region === 'global' ? 'en-US' : 'zh-CN',
    'X-Private-Data': 'false',
    Origin: origin,
    Referer: `${origin}/`,
    'User-Agent': WORKBUDDY_CLIENT_UA,
    ...buildWorkBuddyAttributionHeaders(),
    ...buildWorkBuddyDeviceHeaders(identity, options.deviceSalt),
    'X-Conversation-ID': conversationId,
    'X-Conversation-Request-ID': requestId,
    'X-Root-Request-ID': requestId,
    'X-Conversation-Message-ID': messageId,
    'X-Request-ID': messageId,
    ...(identity.uid ? { 'X-User-Id': identity.uid } : { 'X-No-User-Id': '1' }),
    ...(identity.enterpriseId
      ? { 'X-Enterprise-Id': identity.enterpriseId }
      : { 'X-No-Enterprise-Id': '1' }),
    ...(identity.domain ? { 'X-Domain': identity.domain } : { 'X-No-Department-Info': '1' })
  }
}

const MAX_TOOL_SCHEMA_DEPTH = 32
const ZERO_WIDTH_SPACE = '\u200B'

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
  if (isWorkBuddyRecord(choice)) {
    const type = typeof choice.type === 'string' ? choice.type.trim().toLowerCase() : ''
    if (type === 'none') {
      delete next.tool_choice
      suppress()
    } else if (type === 'auto' || type === 'required') {
      next.tool_choice = type
    } else if (type === 'function') {
      const fn = isWorkBuddyRecord(choice.function) ? choice.function : undefined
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
  if (!isWorkBuddyRecord(node) || depth > MAX_TOOL_SCHEMA_DEPTH) return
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
  if (isWorkBuddyRecord(node.properties)) {
    for (const prop of Object.values(node.properties)) {
      normalizeSchemaNode(prop, depth + 1)
    }
  }
  if (isWorkBuddyRecord(node.additionalProperties)) {
    normalizeSchemaNode(node.additionalProperties, depth + 1)
  }
  if (isWorkBuddyRecord(node.items)) {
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
      if (!isWorkBuddyRecord(entry)) continue
      if (isWorkBuddyRecord(entry.function)) {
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
    if (!isWorkBuddyRecord(msg) || msg.role !== 'assistant') continue
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0 && msg.reasoning === undefined) {
      msg.reasoning = msg.reasoning_content
    }
  }
}

export function normalizeWorkBuddyChatPayload(payload: unknown): unknown {
  if (!isWorkBuddyRecord(payload)) return payload
  const next: Record<string, unknown> = { ...payload, stream: true }
  if (typeof next.max_completion_tokens === 'number' && next.max_tokens === undefined) {
    next.max_tokens = next.max_completion_tokens
  }
  delete next.max_completion_tokens

  const rawMessages = Array.isArray(next.messages) ? next.messages : []
  const messages = rawMessages.map((msg) =>
    isWorkBuddyRecord(msg) && msg.role === 'developer' ? { ...msg, role: 'system' } : msg
  )
  if (messages.length > 0) {
    const first = messages[0]
    const firstRole = isWorkBuddyRecord(first) ? first.role : undefined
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
    if (
      !isWorkBuddyRecord(parsed) ||
      !Array.isArray(parsed.messages) ||
      parsed.messages.length === 0
    ) {
      return undefined
    }
    let changed = false
    const messages = parsed.messages.map((msg) => {
      if (!isWorkBuddyRecord(msg) || msg.role !== 'system') return msg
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
            !isWorkBuddyRecord(part) ||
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
    if (!isWorkBuddyRecord(parsed) || !Array.isArray(parsed.messages)) return undefined
    let changed = false
    const perturb = (text: string): string => {
      const next = text.replace(/([.!?。！？,;:\n])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`)
      if (next !== text) changed = true
      return next
    }
    const messages = parsed.messages.map((msg) => {
      if (!isWorkBuddyRecord(msg) || (msg.role !== 'system' && msg.role !== 'assistant')) return msg
      if (typeof msg.content === 'string') {
        const nextContent = perturb(msg.content)
        return nextContent === msg.content ? msg : { ...msg, content: nextContent }
      }
      if (Array.isArray(msg.content)) {
        const parts = msg.content.map((part) => {
          if (
            !isWorkBuddyRecord(part) ||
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
    if (!isWorkBuddyRecord(parsed)) return undefined
    const nestedError = isWorkBuddyRecord(parsed.error) ? parsed.error : undefined
    const nestedData =
      nestedError && isWorkBuddyRecord(nestedError.data) ? nestedError.data : undefined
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
