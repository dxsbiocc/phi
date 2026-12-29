import type { FetchImpl } from '@oh-my-pi/pi-ai'
import type { SubscriptionModelSpec } from '../subscription-types'
import {
  WORKBUDDY_APP_VERSION,
  WORKBUDDY_CN_PRODUCT_UA,
  WORKBUDDY_GLOBAL_DESKTOP_UA,
  buildWorkBuddyAttributionHeaders,
  buildWorkBuddyDeviceHeaders,
  workbuddyBillingBase,
  workbuddyChatBase,
  workbuddyGlobalBase,
  workbuddyOriginReferer,
  workbuddyRegionOf,
  type WorkBuddySessionIdentity
} from './workbuddy-protocol'

export interface WorkBuddyCreditPackage {
  readonly packageName: string
  readonly remain: number
  readonly size: number
  readonly monthly: boolean
  readonly refreshAtMs?: number
  readonly expiresAtMs?: number
}

export interface WorkBuddyCredits {
  readonly total: number
  readonly packages: readonly WorkBuddyCreditPackage[]
  readonly nearestExpiryMs?: number
}

const JSON_TIMEOUT_MS = 30_000
const MODELS_CATALOG_PATH = '/v2/enterprises/personal/models'
const CONFIG_PATH = '/v3/config'
const ROUTER_MODEL_IDS = new Set(['auto', 'default-model', 'auto-model'])
const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

function fallbackModel(
  id: string,
  name: string,
  contextWindow: number,
  maxTokens: number,
  supportsImages = true
): SubscriptionModelSpec {
  return {
    id,
    name,
    reasoning: true,
    input: supportsImages ? (['text', 'image'] as const) : (['text'] as const),
    cost: ZERO_COST,
    contextWindow,
    maxTokens
  }
}

export const FALLBACK_WORKBUDDY_MODELS_CN: readonly SubscriptionModelSpec[] = [
  fallbackModel('hy4std', 'Hy4', 960_000, 64_000, true),
  fallbackModel('hy4flash-free', 'Hy4 flash', 960_000, 64_000, true),
  fallbackModel('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 1_000_000, 128_000, false),
  fallbackModel('deepseek-v4-pro', 'DeepSeek-V4-Pro', 1_000_000, 128_000, false),
  fallbackModel('glm-5.4', 'GLM-5.4', 1_000_000, 32_768, true),
  fallbackModel('kimi-k3.1-pro', 'Kimi-K3.1-Pro', 1_000_000, 32_000, true),
  fallbackModel('minimax-m4', 'MiniMax-M4', 1_000_000, 128_000, false)
]

export const FALLBACK_WORKBUDDY_MODELS_GLOBAL: readonly SubscriptionModelSpec[] = [
  fallbackModel('hy4std', 'Hy4', 960_000, 64_000, true),
  fallbackModel('hy4flash-free', 'Hy4 flash', 960_000, 64_000, true),
  fallbackModel('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 1_000_000, 128_000, false),
  fallbackModel('glm-5.4', 'GLM-5.4', 1_000_000, 32_768, true),
  fallbackModel('kimi-k3.1-pro', 'Kimi-K3.1-Pro', 1_000_000, 32_000, true),
  fallbackModel('minimax-m4', 'MiniMax-M4', 1_000_000, 128_000, false)
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function envelopeData(doc: Record<string, unknown>): Record<string, unknown> {
  return isRecord(doc.data) ? doc.data : {}
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await response.text())
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

interface ParsedWorkBuddyModel {
  readonly id: string
  readonly baseName: string
  readonly contextWindow: number
  readonly maxTokens: number
  readonly supportsImages: boolean
  readonly reasoning: boolean
  readonly creditMultiplier?: number
  readonly promoLabel?: string
}

function parseCreditMultiplier(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  if (typeof raw === 'string') {
    const match = raw.trim().match(/(\d+(?:\.\d+)?)/)
    if (match) {
      const parsed = Number.parseFloat(match[1]!)
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
  }
  return undefined
}

function parseUpstreamModel(raw: unknown): ParsedWorkBuddyModel | undefined {
  if (!isRecord(raw)) return undefined
  const id = firstString(raw, ['id', 'modelId'])
  if (!id || ROUTER_MODEL_IDS.has(id.toLowerCase())) return undefined
  const baseName = firstString(raw, ['name', 'displayName']) || id
  const maxInput =
    typeof raw.maxInputTokens === 'number' && raw.maxInputTokens > 0 ? raw.maxInputTokens : 200_000
  const maxOutput =
    typeof raw.maxOutputTokens === 'number' && raw.maxOutputTokens > 0
      ? raw.maxOutputTokens
      : 32_768
  const supportsImages = raw.supportsImages === true && raw.disabledMultimodal !== true
  const hasReasoning =
    isRecord(raw.reasoning) || raw.supportsReasoning === true || raw.reasoning === true
  const creditMultiplier = parseCreditMultiplier(raw.credits)
  return {
    id,
    baseName,
    contextWindow: maxInput,
    maxTokens: Math.min(maxOutput, maxInput),
    supportsImages,
    reasoning: hasReasoning,
    ...(creditMultiplier !== undefined ? { creditMultiplier } : {})
  }
}

function extractPromoLabels(data: Record<string, unknown>): Map<string, string> {
  const labels = new Map<string, string>()
  for (const source of [data.modelPromotions, data.modelTiers]) {
    if (!Array.isArray(source)) continue
    for (const item of source) {
      if (!isRecord(item)) continue
      const label =
        firstString(item, ['badgeText', 'labelZh', 'label', 'title', 'name']) ||
        (isRecord(item.label) ? firstString(item.label, ['zh', 'zh-CN', 'en']) : '')
      if (!label || !Array.isArray(item.modelIds)) continue
      for (const id of item.modelIds) {
        if (typeof id === 'string' && id && !labels.has(id)) labels.set(id, label)
      }
    }
  }
  return labels
}

function formatModelDisplayName(model: ParsedWorkBuddyModel): string {
  const tags: string[] = []
  if (model.creditMultiplier === 0) tags.push('免费')
  else if (model.creditMultiplier !== undefined) tags.push(`x${model.creditMultiplier}`)
  if (model.promoLabel) tags.push(model.promoLabel)
  return tags.length > 0 ? `${model.baseName} [${tags.join(' · ')}]` : model.baseName
}

export function selectWorkBuddyCliModels(data: Record<string, unknown>): SubscriptionModelSpec[] {
  const rawModels = Array.isArray(data.models) ? data.models : []
  const byId = new Map<string, ParsedWorkBuddyModel>()
  for (const entry of rawModels) {
    const parsed = parseUpstreamModel(entry)
    if (parsed) byId.set(parsed.id, parsed)
  }
  const agents = Array.isArray(data.agents) ? data.agents : []
  const cliAgent = agents.find(
    (agent): agent is Record<string, unknown> =>
      isRecord(agent) && agent.name === 'cli' && Array.isArray(agent.models)
  )
  const cliIds = cliAgent
    ? (cliAgent.models as unknown[]).filter((id): id is string => typeof id === 'string')
    : undefined

  const promoLabels = extractPromoLabels(data)
  const orderedIds = cliIds && cliIds.length > 0 ? cliIds : [...byId.keys()]
  const groups = new Map<string, ParsedWorkBuddyModel[]>()
  const nameOrder: string[] = []

  for (const id of orderedIds) {
    if (ROUTER_MODEL_IDS.has(id.toLowerCase())) continue
    const base = byId.get(id)
    if (!base) continue
    const promo = promoLabels.get(id)
    const model = promo ? { ...base, promoLabel: promo } : base
    const group = groups.get(model.baseName)
    if (!group) {
      groups.set(model.baseName, [model])
      nameOrder.push(model.baseName)
    } else {
      group.push(model)
    }
  }

  return nameOrder.map((name) => {
    const group = groups.get(name)!
    let best = group[0]!
    for (const candidate of group.slice(1)) {
      const pBest = best.creditMultiplier ?? Number.POSITIVE_INFINITY
      const pCand = candidate.creditMultiplier ?? Number.POSITIVE_INFINITY
      if (pCand < pBest) best = candidate
    }
    return {
      id: best.id,
      name: formatModelDisplayName(best),
      reasoning: best.reasoning,
      input: best.supportsImages ? (['text', 'image'] as const) : (['text'] as const),
      cost: ZERO_COST,
      contextWindow: best.contextWindow,
      maxTokens: best.maxTokens
    }
  })
}

function catalogIdentityHeaders(identity: WorkBuddySessionIdentity): Record<string, string> {
  const hasUser = identity.uid !== ''
  return {
    ...(hasUser ? { 'X-User-Id': identity.uid } : {}),
    ...(hasUser && identity.enterpriseId
      ? { 'X-Enterprise-Id': identity.enterpriseId, 'X-Tenant-Id': identity.enterpriseId }
      : {}),
    ...(identity.domain ? { 'X-Domain': identity.domain } : {})
  }
}

export async function fetchWorkBuddyModels(
  identity: WorkBuddySessionIdentity,
  fetchImpl: FetchImpl = fetch,
  signal?: AbortSignal
): Promise<readonly SubscriptionModelSpec[]> {
  const region = workbuddyRegionOf(identity.domain)
  const origin = workbuddyOriginReferer(identity.domain)
  const readDoc = async (url: string, userAgent: string): Promise<Record<string, unknown>> => {
    const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS)
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${identity.accessToken}`,
        Accept: 'application/json',
        Origin: origin,
        Referer: `${origin}/`,
        'User-Agent': userAgent,
        ...(region === 'global' ? { 'X-Requested-With': 'XMLHttpRequest' } : {}),
        ...catalogIdentityHeaders(identity)
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    const doc = await readJsonObject(response)
    if (!response.ok || doc?.code !== 0) {
      throw new Error(`WorkBuddy 模型目录读取失败 (HTTP ${response.status})`)
    }
    return envelopeData(doc)
  }

  if (region === 'global') {
    const base = workbuddyGlobalBase(identity.domain)
    const models = selectWorkBuddyCliModels(
      await readDoc(`${base}${CONFIG_PATH}`, WORKBUDDY_GLOBAL_DESKTOP_UA)
    )
    if (models.length === 0) throw new Error('WorkBuddy Global 模型目录为空')
    return models
  }

  const base = workbuddyChatBase(identity.domain)
  try {
    const models = selectWorkBuddyCliModels(
      await readDoc(`${base}${CONFIG_PATH}`, WORKBUDDY_CN_PRODUCT_UA)
    )
    if (models.length > 0) return models
  } catch {
    // Fall back to legacy CN endpoint below.
  }
  const legacyModels = selectWorkBuddyCliModels(
    await readDoc(`${base}${MODELS_CATALOG_PATH}`, WORKBUDDY_CN_PRODUCT_UA)
  )
  if (legacyModels.length === 0) throw new Error('WorkBuddy CN 模型目录为空')
  return legacyModels
}

function formatDateTime(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function parseCreditPackage(
  raw: Record<string, unknown>,
  nowMs: number
): WorkBuddyCreditPackage | undefined {
  const unitRaw = typeof raw.CapacityUnit === 'string' ? raw.CapacityUnit.trim().toLowerCase() : ''
  const subProduct =
    typeof raw.SubProductCode === 'string' ? raw.SubProductCode.trim().toLowerCase() : ''
  if (
    unitRaw ? unitRaw !== 'credits' && unitRaw !== 'credit' : subProduct.includes('resource_points')
  ) {
    return undefined
  }
  const precise = (key: string): number => {
    const p = raw[`${key}Precise`]
    if (typeof p === 'string' && p !== '') {
      const parsed = Number.parseFloat(p)
      if (Number.isFinite(parsed)) return parsed
    }
    if (typeof p === 'number' && Number.isFinite(p)) return p
    return typeof raw[key] === 'number' ? (raw[key] as number) : 0
  }
  const monthly = raw.CapacityType === 4
  const size = precise('CycleCapacitySize') || precise('CapacitySize')
  const hasCycle =
    raw.CycleCapacityRemain !== undefined || raw.CycleCapacityRemainPrecise !== undefined
  const remain = Math.max(0, hasCycle ? precise('CycleCapacityRemain') : precise('CapacityRemain'))
  const parseDate = (v: unknown): number | undefined => {
    if (typeof v === 'number' && v > 1e12) return v
    if (typeof v === 'string' && v) {
      const parsed = Date.parse(v)
      return Number.isNaN(parsed) ? undefined : parsed
    }
    return undefined
  }
  const cycleEndMs = parseDate(raw.CycleEndTime)
  const expiresAtMs = monthly ? undefined : (parseDate(raw.ExpiredTime) ?? cycleEndMs)
  const refreshAtMs = monthly && cycleEndMs !== undefined ? cycleEndMs + 1000 : undefined
  if (!monthly && (remain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) {
    return undefined
  }
  return {
    packageName: typeof raw.PackageName === 'string' ? raw.PackageName : '积分包',
    remain,
    size,
    monthly,
    ...(refreshAtMs !== undefined ? { refreshAtMs } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {})
  }
}

export async function fetchWorkBuddyCredits(
  identity: WorkBuddySessionIdentity,
  fetchImpl: FetchImpl = fetch,
  signal?: AbortSignal,
  options: { deviceSalt?: string } = {}
): Promise<WorkBuddyCredits> {
  const base = workbuddyBillingBase(identity.domain)
  const origin = workbuddyOriginReferer(identity.domain)
  const region = workbuddyRegionOf(identity.domain)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${identity.accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': `WorkBuddy/${WORKBUDDY_APP_VERSION}`,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': region === 'global' ? 'en-US' : 'zh-CN',
    Origin: origin,
    Referer: `${origin}/`,
    ...(identity.uid ? { 'X-User-Id': identity.uid } : {}),
    ...(identity.enterpriseId
      ? { 'X-Enterprise-Id': identity.enterpriseId, 'X-Tenant-Id': identity.enterpriseId }
      : {}),
    ...(identity.domain ? { 'X-Domain': identity.domain } : {}),
    ...buildWorkBuddyAttributionHeaders(),
    ...buildWorkBuddyDeviceHeaders(identity, options.deviceSalt)
  }
  const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS)
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout

  if (identity.enterpriseId) {
    const response = await fetchImpl(`${base}/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers,
      body: '{}',
      signal: combinedSignal
    })
    const doc = await readJsonObject(response)
    if (!response.ok || doc?.code !== 0) {
      throw new Error(`WorkBuddy 企业积分查询失败 (HTTP ${response.status})`)
    }
    const wrapper = envelopeData(doc)
    const inner = isRecord(wrapper.Data) ? wrapper.Data : wrapper
    const limit = typeof inner.limitNum === 'number' ? inner.limitNum : undefined
    const used = typeof inner.credit === 'number' ? inner.credit : undefined
    if (limit === undefined || used === undefined) {
      throw new Error('WorkBuddy 企业积分响应缺少有效余额字段')
    }
    const remain = Math.max(0, limit - used)
    return {
      total: remain,
      packages: [{ packageName: '企业积分', remain, size: limit, monthly: true }]
    }
  }

  const now = new Date()
  const response = await fetchImpl(`${base}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      PackageEndTimeRangeBegin: formatDateTime(now),
      PackageEndTimeRangeEnd: formatDateTime(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000))
    }),
    signal: combinedSignal
  })
  const doc = await readJsonObject(response)
  if (!response.ok || doc?.code !== 0) {
    throw new Error(`WorkBuddy 积分查询失败 (HTTP ${response.status})`)
  }
  const wrapper = envelopeData(doc)
  const respObj = isRecord(wrapper.Response) ? wrapper.Response : {}
  const inner = isRecord(respObj.Data) ? respObj.Data : {}
  const rawAccounts = Array.isArray(inner.Accounts) ? inner.Accounts : []
  const nowMs = Date.now()
  let total = 0
  let nearestExpiryMs: number | undefined
  const packages: WorkBuddyCreditPackage[] = []

  for (const raw of rawAccounts) {
    if (!isRecord(raw)) continue
    const pkg = parseCreditPackage(raw, nowMs)
    if (!pkg) continue
    total += pkg.remain
    if (
      pkg.expiresAtMs !== undefined &&
      (nearestExpiryMs === undefined || pkg.expiresAtMs < nearestExpiryMs)
    ) {
      nearestExpiryMs = pkg.expiresAtMs
    }
    packages.push(pkg)
  }

  return {
    total,
    packages,
    ...(nearestExpiryMs !== undefined ? { nearestExpiryMs } : {})
  }
}
