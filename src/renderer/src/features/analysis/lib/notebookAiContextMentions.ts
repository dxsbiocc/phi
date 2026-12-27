import {
  buildBigramPostingCorpus,
  computeAsciiSearchMask,
  selectNarrowestPosting,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { getUiLanguage } from '../../../lib/i18n'
import type { AnalysisNotebookContextReference } from '../../../types'
import { notebookContextKindLabel } from './notebookViewModel'

export type NotebookAiContextMention = {
  start: number
  end: number
  query: string
}

export function notebookAiContextMentionAtCursor(
  prompt: string,
  cursorPosition: number
): NotebookAiContextMention | null {
  const cursor = Math.max(0, Math.min(cursorPosition, prompt.length))
  const prefix = prompt.slice(0, cursor)
  const match = /(^|\s)@([^\s@]*)$/.exec(prefix)
  if (!match) return null
  const query = match[2] ?? ''
  const atStart = prefix.length - query.length - 1
  return {
    start: atStart,
    end: cursor,
    query
  }
}

function normalizedMentionQuery(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  return (trimmed.charCodeAt(0) === 64 ? trimmed.slice(1) : trimmed).toLowerCase()
}

type PreparedSingleContextOption = {
  readonly localeSignature: string
  readonly haystack: string
  readonly asciiMask: number
}

const singleOptionCache = new WeakMap<
  AnalysisNotebookContextReference,
  PreparedSingleContextOption
>()

function getPreparedSingleContextOption(
  option: AnalysisNotebookContextReference,
  localeSignature: string
): PreparedSingleContextOption {
  const cached = singleOptionCache.get(option)
  if (cached && cached.localeSignature === localeSignature) return cached

  const rawIdSuffix = option.id.slice(option.id.indexOf(':') + 1)
  const kindLabel = notebookContextKindLabel(option.kind, option.detail)
  const haystack = [
    option.name,
    option.detail ?? '',
    rawIdSuffix,
    kindLabel,
    option.preview?.source ?? '',
    option.preview?.shape ?? '',
    option.preview?.value ?? '',
    option.preview?.output ?? ''
  ]
    .join('\n')
    .toLowerCase()
  const prepared: PreparedSingleContextOption = {
    localeSignature,
    haystack,
    asciiMask: computeAsciiSearchMask(haystack)
  }
  singleOptionCache.set(option, prepared)
  return prepared
}

interface BaseCorpusSnapshot {
  readonly localeSignature: string
  readonly options: readonly AnalysisNotebookContextReference[]
  readonly corpus: BigramPostingCorpus<AnalysisNotebookContextReference>
}

interface OverlayCorpusPlan {
  readonly localeSignature: string
  readonly base: BaseCorpusSnapshot
  readonly prefix: number
  readonly baseEnd: number
  readonly optEnd: number
  readonly indexShift: number
  readonly windowItems: readonly PreparedSingleContextOption[]
}

const MAX_DELTA_OVERLAY_WINDOW = 16
const EMPTY_WINDOW_ITEMS: readonly PreparedSingleContextOption[] = []
const overlayPlanCache = new WeakMap<
  readonly AnalysisNotebookContextReference[],
  OverlayCorpusPlan
>()
let latestBaseCorpus: BaseCorpusSnapshot | null = null

function buildBaseSnapshot(
  options: readonly AnalysisNotebookContextReference[],
  localeSignature: string
): BaseCorpusSnapshot {
  const corpus = buildBigramPostingCorpus(
    options,
    (item) => getPreparedSingleContextOption(item, localeSignature).haystack
  )
  const base: BaseCorpusSnapshot = {
    localeSignature,
    options,
    corpus
  }
  latestBaseCorpus = base
  return base
}

function getOverlayPlan(options: readonly AnalysisNotebookContextReference[]): OverlayCorpusPlan {
  const localeSignature = getUiLanguage()
  const cached = overlayPlanCache.get(options)
  if (cached && cached.localeSignature === localeSignature) {
    return cached
  }

  if (latestBaseCorpus && latestBaseCorpus.localeSignature === localeSignature) {
    const baseOpts = latestBaseCorpus.options
    const baseLen = baseOpts.length
    const optLen = options.length

    if (baseOpts === options) {
      const exactPlan: OverlayCorpusPlan = {
        localeSignature,
        base: latestBaseCorpus,
        prefix: optLen,
        baseEnd: baseLen,
        optEnd: optLen,
        indexShift: 0,
        windowItems: EMPTY_WINDOW_ITEMS
      }
      overlayPlanCache.set(options, exactPlan)
      return exactPlan
    }

    if (Math.abs(optLen - baseLen) <= MAX_DELTA_OVERLAY_WINDOW) {
      const minLen = baseLen < optLen ? baseLen : optLen
      let prefix = 0
      while (prefix < minLen && options[prefix] === baseOpts[prefix]) {
        prefix += 1
      }

      const maxSuffix = minLen - prefix
      let suffix = 0
      while (
        suffix < maxSuffix &&
        options[optLen - 1 - suffix] === baseOpts[baseLen - 1 - suffix]
      ) {
        suffix += 1
      }

      const baseEnd = baseLen - suffix
      const optEnd = optLen - suffix
      const baseWindow = baseEnd - prefix
      const optWindow = optEnd - prefix

      if (baseWindow <= MAX_DELTA_OVERLAY_WINDOW && optWindow <= MAX_DELTA_OVERLAY_WINDOW) {
        const windowItems =
          optWindow === 0
            ? EMPTY_WINDOW_ITEMS
            : Array.from({ length: optWindow }, (_, i) =>
                getPreparedSingleContextOption(options[prefix + i], localeSignature)
              )
        const deltaPlan: OverlayCorpusPlan = {
          localeSignature,
          base: latestBaseCorpus,
          prefix,
          baseEnd,
          optEnd,
          indexShift: optLen - baseLen,
          windowItems
        }
        overlayPlanCache.set(options, deltaPlan)
        return deltaPlan
      }
    }
  }

  const freshBase = buildBaseSnapshot(options, localeSignature)
  const len = options.length
  const freshPlan: OverlayCorpusPlan = {
    localeSignature,
    base: freshBase,
    prefix: len,
    baseEnd: len,
    optEnd: len,
    indexShift: 0,
    windowItems: EMPTY_WINDOW_ITEMS
  }
  overlayPlanCache.set(options, freshPlan)
  return freshPlan
}

export function filterNotebookAiContextOptions(
  options: AnalysisNotebookContextReference[],
  query: string
): AnalysisNotebookContextReference[] {
  const normalized = normalizedMentionQuery(query)
  if (!normalized) return options
  if (options.length === 0) return []

  const plan = getOverlayPlan(options)
  const needleMask = computeAsciiSearchMask(normalized)
  const { corpus } = plan.base
  const { prefix, baseEnd, optEnd, indexShift, windowItems } = plan
  const candidates = selectNarrowestPosting(corpus, normalized)

  if (prefix === baseEnd && prefix === optEnd) {
    if (!candidates || candidates.length === 0) return []
    const matched: AnalysisNotebookContextReference[] = []
    for (let k = 0; k < candidates.length; k += 1) {
      const idx = candidates[k]
      if ((corpus.asciiMasks[idx] & needleMask) !== needleMask) continue
      if (corpus.haystacks[idx].includes(normalized)) {
        matched.push(options[idx])
      }
    }
    return matched
  }

  const candLen = candidates ? candidates.length : 0
  const matched: AnalysisNotebookContextReference[] = []
  let k = 0

  // 1. Prefix matches [0, prefix)
  while (k < candLen) {
    const idx = candidates![k]
    if (idx >= prefix) break
    k += 1
    if ((corpus.asciiMasks[idx] & needleMask) !== needleMask) continue
    if (corpus.haystacks[idx].includes(normalized)) {
      matched.push(options[idx])
    }
  }

  // 2. Replaced middle window matches [prefix, optEnd)
  for (let w = 0; w < windowItems.length; w += 1) {
    const item = windowItems[w]
    if ((item.asciiMask & needleMask) !== needleMask) continue
    if (item.haystack.includes(normalized)) {
      matched.push(options[prefix + w])
    }
  }

  // 3. Skip stale base entries in [prefix, baseEnd)
  while (k < candLen && candidates![k] < baseEnd) {
    k += 1
  }

  // 4. Suffix matches [baseEnd, baseLen) -> options[idx + indexShift]
  while (k < candLen) {
    const idx = candidates![k]
    k += 1
    if ((corpus.asciiMasks[idx] & needleMask) !== needleMask) continue
    if (corpus.haystacks[idx].includes(normalized)) {
      matched.push(options[idx + indexShift])
    }
  }

  return matched
}

export function notebookAiPromptWithContextReference(
  prompt: string,
  mention: NotebookAiContextMention,
  reference: AnalysisNotebookContextReference
): string {
  const token = `@${reference.name}`
  const suffix = prompt.slice(mention.end)
  const needsSpace = suffix.length === 0 || (!/^\s/.test(suffix) && !/^[,.;:!?)]/.test(suffix))
  return `${prompt.slice(0, mention.start)}${token}${needsSpace ? ' ' : ''}${suffix}`
}
