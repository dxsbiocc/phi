import { getUiLocale } from '../../../lib/i18n'
import type { ProviderUsageSummary } from '../../../types'
import { providerManagementUi as copy } from './providerManagementUi'

const MAX_USAGE_TOOLTIP_NOTES = 6

export interface FormattedProviderUsage {
  readonly balanceLabel: string
  readonly expiryLabel?: string
  readonly accountLine?: string
  readonly detailLines: readonly string[]
  readonly tooltipLines: readonly string[]
  readonly chipColor: 'default' | 'warning' | 'error'
}

function compactUsageNotes(notes: readonly string[] | undefined): string[] {
  if (!notes || notes.length === 0) return []
  const counts = new Map<string, number>()
  for (const raw of notes) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1)
  }
  const collapsed = [...counts.entries()].map(([line, count]) =>
    count > 1 ? `${line} (×${count})` : line
  )
  if (collapsed.length <= MAX_USAGE_TOOLTIP_NOTES) return collapsed
  const remaining = collapsed.length - MAX_USAGE_TOOLTIP_NOTES
  return [...collapsed.slice(0, MAX_USAGE_TOOLTIP_NOTES), copy.usageMoreItems(remaining)]
}

export function formatProviderUsage(
  usage: ProviderUsageSummary | undefined
): FormattedProviderUsage | null {
  if (!usage || typeof usage.remaining !== 'number' || !Number.isFinite(usage.remaining)) {
    return null
  }

  const locale = getUiLocale()
  const numberFmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })
  const remainingText = numberFmt.format(usage.remaining)
  const hasLimit =
    typeof usage.limit === 'number' && Number.isFinite(usage.limit) && usage.limit > 0
  const limitText = hasLimit ? numberFmt.format(usage.limit as number) : undefined

  let balanceLabel: string
  if (usage.unit === 'credits') {
    if (usage.status === 'exhausted' && usage.remaining <= 0) {
      balanceLabel = copy.creditsExhausted
    } else if (limitText) {
      balanceLabel = copy.creditsBalanceWithLimit(remainingText, limitText)
    } else {
      balanceLabel = copy.creditsBalance(remainingText)
    }
  } else {
    balanceLabel = limitText
      ? `${remainingText} / ${limitText} ${usage.unit}`
      : `${remainingText} ${usage.unit}`
  }

  let expiryLabel: string | undefined
  if (typeof usage.resetsAt === 'number' && Number.isFinite(usage.resetsAt) && usage.resetsAt > 0) {
    const dateText = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    }).format(new Date(usage.resetsAt))
    expiryLabel = copy.creditsExpiry(dateText)
  }

  const accountLine = usage.accountLabel ? copy.usageAccount(usage.accountLabel) : undefined
  const detailLines = compactUsageNotes(usage.notes)
  const tooltipLines = [...(accountLine ? [accountLine] : []), ...detailLines]

  const chipColor: FormattedProviderUsage['chipColor'] =
    usage.status === 'exhausted' ? 'error' : usage.status === 'warning' ? 'warning' : 'default'

  return {
    balanceLabel,
    ...(expiryLabel ? { expiryLabel } : {}),
    ...(accountLine ? { accountLine } : {}),
    detailLines,
    tooltipLines,
    chipColor
  }
}
