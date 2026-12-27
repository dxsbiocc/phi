import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import type { WebSearchProviderOption } from '../../../../../shared/webSearchSettingsTypes'

export type SearchProviderCostFilter = 'all' | WebSearchProviderOption['access']
export type SearchProviderEnabledFilter = 'all' | 'enabled' | 'disabled'

interface PreparedSearchProviderPlan {
  readonly providerLength: number
  readonly firstProvider: WebSearchProviderOption | undefined
  readonly lastProvider: WebSearchProviderOption | undefined
  readonly enabledRef: readonly string[]
  readonly enabledSnapshot: readonly string[]
  readonly providerSnapshot: readonly WebSearchProviderOption[]
  readonly enabledSet: ReadonlySet<string>
  readonly orderedAll: readonly WebSearchProviderOption[]
  readonly slices: Map<string, BigramPostingCorpus<WebSearchProviderOption>>
}

const providerPlanCache = new WeakMap<
  readonly WebSearchProviderOption[],
  PreparedSearchProviderPlan
>()
let lastPreparedPlan: PreparedSearchProviderPlan | undefined

function sameRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function buildProviderHaystack(provider: WebSearchProviderOption): string {
  return `${provider.label}\n${provider.id}\n${provider.description}`.toLowerCase()
}

function getPreparedSearchProviderPlan(
  providers: readonly WebSearchProviderOption[],
  enabledIds: readonly string[]
): PreparedSearchProviderPlan {
  const pLen = providers.length
  const hit = providerPlanCache.get(providers)
  if (
    hit &&
    hit.providerLength === pLen &&
    hit.firstProvider === providers[0] &&
    hit.lastProvider === providers[pLen - 1] &&
    (hit.enabledRef === enabledIds || sameRefs(hit.enabledSnapshot, enabledIds))
  ) {
    return hit
  }
  if (
    lastPreparedPlan &&
    sameRefs(lastPreparedPlan.providerSnapshot, providers) &&
    sameRefs(lastPreparedPlan.enabledSnapshot, enabledIds)
  ) {
    return lastPreparedPlan
  }

  const byId = new Map<string, WebSearchProviderOption>()
  for (let i = 0; i < pLen; i += 1) {
    const provider = providers[i]!
    byId.set(provider.id, provider)
  }

  const enabledSet = new Set<string>()
  const orderedAll: WebSearchProviderOption[] = []
  for (let i = 0; i < enabledIds.length; i += 1) {
    const id = enabledIds[i]!
    if (enabledSet.has(id)) continue
    const provider = byId.get(id)
    if (!provider) continue
    enabledSet.add(id)
    orderedAll.push(provider)
  }
  for (let i = 0; i < pLen; i += 1) {
    const provider = providers[i]!
    if (!enabledSet.has(provider.id)) {
      orderedAll.push(provider)
    }
  }

  const plan: PreparedSearchProviderPlan = {
    providerLength: pLen,
    firstProvider: providers[0],
    lastProvider: providers[pLen - 1],
    enabledRef: enabledIds,
    enabledSnapshot: enabledIds.slice(),
    providerSnapshot: providers.slice(),
    enabledSet,
    orderedAll,
    slices: new Map()
  }
  providerPlanCache.set(providers, plan)
  lastPreparedPlan = plan
  return plan
}

function getSliceCorpus(
  plan: PreparedSearchProviderPlan,
  cost: SearchProviderCostFilter,
  enabled: SearchProviderEnabledFilter
): BigramPostingCorpus<WebSearchProviderOption> {
  const sliceKey = `${cost}:${enabled}`
  const existing = plan.slices.get(sliceKey)
  if (existing) return existing

  const subset =
    cost === 'all' && enabled === 'all'
      ? plan.orderedAll
      : plan.orderedAll.filter((provider) => {
          if (cost !== 'all' && provider.access !== cost) return false
          const isEnabled = plan.enabledSet.has(provider.id)
          if (enabled === 'enabled' && !isEnabled) return false
          if (enabled === 'disabled' && isEnabled) return false
          return true
        })

  const corpus = buildBigramPostingCorpus(subset, buildProviderHaystack)
  plan.slices.set(sliceKey, corpus)
  return corpus
}

export function listSearchProviderPage(
  providers: WebSearchProviderOption[],
  enabledIds: string[],
  options: {
    cost: SearchProviderCostFilter
    enabled: SearchProviderEnabledFilter
    query: string
    page: number
    rowsPerPage: number
  }
): { rows: WebSearchProviderOption[]; total: number; page: number } {
  if (providers.length === 0) {
    return { rows: [], total: 0, page: 0 }
  }
  const plan = getPreparedSearchProviderPlan(providers, enabledIds)
  const sliceCorpus = getSliceCorpus(plan, options.cost, options.enabled)
  const term = options.query.trim().toLowerCase()
  const filtered = term
    ? queryBigramPostingCorpus(sliceCorpus, term)
    : (sliceCorpus.items as WebSearchProviderOption[])

  const rowsPerPage = Math.max(1, options.rowsPerPage)
  const total = filtered.length
  const page = Math.min(Math.max(0, options.page), Math.max(0, Math.ceil(total / rowsPerPage) - 1))
  const start = page * rowsPerPage
  const rows =
    start === 0 && total <= rowsPerPage
      ? term
        ? filtered
        : filtered.slice()
      : filtered.slice(start, start + rowsPerPage)
  return {
    rows,
    total,
    page
  }
}
