export const CONTEXT_USAGE_CATEGORY_IDS = [
  'systemPrompt',
  'toolDefinitions',
  'systemTools',
  'mcpTools',
  'systemContext',
  'skills',
  'conversation'
] as const

export type ContextUsageCategoryId = (typeof CONTEXT_USAGE_CATEGORY_IDS)[number]

export interface ContextUsageCategory {
  id: ContextUsageCategoryId
  tokens: number
}

export interface ContextUsageSnapshot {
  tokens: number
  contextWindow: number
  percent: number
  categories?: ContextUsageCategory[]
  /** Full schema estimate for enabled MCP tools not directly sent to the model. */
  deferredMcpTokens?: number
}

const VALID_CONTEXT_USAGE_CATEGORY_IDS: ReadonlySet<string> = new Set(CONTEXT_USAGE_CATEGORY_IDS)

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

function sanitizeContextUsageCategories(value: unknown): ContextUsageCategory[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const categories: ContextUsageCategory[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    const candidate = item as { id?: unknown; tokens?: unknown }
    if (
      typeof candidate.id !== 'string' ||
      !VALID_CONTEXT_USAGE_CATEGORY_IDS.has(candidate.id) ||
      seen.has(candidate.id) ||
      !isNonNegativeFiniteNumber(candidate.tokens)
    ) {
      return undefined
    }
    seen.add(candidate.id)
    categories.push({
      id: candidate.id as ContextUsageCategoryId,
      tokens: normalizeZero(candidate.tokens)
    })
  }
  return categories
}

export function sanitizeContextUsageSnapshot(value: unknown): ContextUsageSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  if (
    !isNonNegativeFiniteNumber(candidate.tokens) ||
    typeof candidate.contextWindow !== 'number' ||
    !Number.isFinite(candidate.contextWindow) ||
    candidate.contextWindow <= 0 ||
    !isNonNegativeFiniteNumber(candidate.percent)
  ) {
    return undefined
  }
  const snapshot: ContextUsageSnapshot = {
    tokens: normalizeZero(candidate.tokens),
    contextWindow: candidate.contextWindow,
    percent: normalizeZero(candidate.percent)
  }
  if (candidate.deferredMcpTokens !== undefined) {
    if (!isNonNegativeFiniteNumber(candidate.deferredMcpTokens)) return undefined
    snapshot.deferredMcpTokens = normalizeZero(candidate.deferredMcpTokens)
  }
  if (candidate.categories !== undefined) {
    const categories = sanitizeContextUsageCategories(candidate.categories)
    if (!categories) return undefined
    snapshot.categories = categories
  }
  return snapshot
}

export interface ContextCompactionDetails {
  action: string
  reason?: string
  tokensBefore?: number
  tokensAfter?: number
  summary?: string
  shortSummary?: string
}

export interface CurrentContextUsage {
  sessionPath: string | null
  phiSessionId: string | null
  sessionGeneration: number
  usage: ContextUsageSnapshot | null
}

export type ManualCompactionTarget = Pick<
  CurrentContextUsage,
  'sessionPath' | 'phiSessionId' | 'sessionGeneration'
>

export const AUTO_COMPACTION_THRESHOLD_PRESETS = [70, 80, 90] as const
export type AutoCompactionThresholdPreset = (typeof AUTO_COMPACTION_THRESHOLD_PRESETS)[number]

export interface AutoCompactionOverrides {
  enabled?: boolean
  thresholdPercent?: AutoCompactionThresholdPreset
}

export interface AutoCompactionSettingsPatch {
  enabled?: boolean | null
  thresholdPercent?: AutoCompactionThresholdPreset | null
}

export interface AutoCompactionDefaults {
  enabled: boolean
  thresholdPercent: number
  thresholdTokens: number
}

export interface CurrentAutoCompactionSettings extends ManualCompactionTarget {
  enabled: boolean
  thresholdPercent: number
  defaults: AutoCompactionDefaults
  overrides: AutoCompactionOverrides
}

export interface AutoCompactionApi {
  getAutoCompactionSettings(target: ManualCompactionTarget): Promise<CurrentAutoCompactionSettings>
  setAutoCompactionSettings(
    target: ManualCompactionTarget,
    patch: AutoCompactionSettingsPatch
  ): Promise<CurrentAutoCompactionSettings>
}

export interface ContextCompactionSummary {
  summary: string
  shortSummary?: string
  tokensBefore: number
  tokensAfter?: number
}

export interface ManualCompactionOutcome {
  sessionPath: string
  phiSessionId: string
  tokensBefore: number
  tokensAfter?: number
  shortSummary?: string
}
