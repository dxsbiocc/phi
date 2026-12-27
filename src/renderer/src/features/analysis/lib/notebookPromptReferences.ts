import { composerCodeRanges, type InlineComposerReference } from '../../../lib/composerReferences'
import type { AnalysisNotebookContextReference } from '../../../types'

function referenceKind(
  reference: AnalysisNotebookContextReference
): InlineComposerReference['kind'] {
  return reference.kind === 'variable' && reference.detail === 'module' ? 'module' : reference.kind
}

const BEFORE_BOUNDARY_RE = /^[\p{L}\p{N}\p{M}_./\\:@-]/u
const AFTER_BOUNDARY_RE = /^[\p{L}\p{N}\p{M}_/\\:@-]/u
const AFTER_DOT_BOUNDARY_RE = /^[\p{L}\p{N}\p{M}_./\\-]/u

function mentionBoundary(text: string, from: number, to: number): boolean {
  // Inspect the adjacent Unicode code point rather than slicing the entire prefix/suffix.
  // Supplementary-plane letters and marks occupy two UTF-16 code units.
  const precedingPair = from >= 2 ? text.codePointAt(from - 2) : undefined
  const before = text.slice(
    Math.max(0, from - (precedingPair !== undefined && precedingPair > 0xffff ? 2 : 1)),
    from
  )
  const after = text.slice(to, to + 4)
  if (BEFORE_BOUNDARY_RE.test(before)) return false
  if (AFTER_BOUNDARY_RE.test(after)) return false
  // A trailing sentence period is allowed; a dotted binding or filename is not a prefix match.
  return !after.startsWith('.') || !AFTER_DOT_BOUNDARY_RE.test(after.slice(1))
}

interface PreparedMentionCandidate {
  readonly candidate: AnalysisNotebookContextReference
  readonly token: string
  readonly kind: InlineComposerReference['kind']
}

interface PreparedNotebookMentionIndex {
  readonly byId: ReadonlyMap<string, AnalysisNotebookContextReference>
  readonly byFirstCodeUnit: ReadonlyMap<number, readonly PreparedMentionCandidate[]>
  readonly cellOutputByCellId: ReadonlyMap<string, AnalysisNotebookContextReference>
}

const preparedMentionIndexCache = new WeakMap<
  readonly AnalysisNotebookContextReference[],
  PreparedNotebookMentionIndex
>()

function getPreparedMentionIndex(
  candidates: readonly AnalysisNotebookContextReference[]
): PreparedNotebookMentionIndex {
  const existing = preparedMentionIndexCache.get(candidates)
  if (existing) return existing

  const byId = new Map<string, AnalysisNotebookContextReference>()
  const cellOutputByCellId = new Map<string, AnalysisNotebookContextReference>()
  const knownByName = new Map<string, AnalysisNotebookContextReference>()

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]
    if (!byId.has(candidate.id)) {
      byId.set(candidate.id, candidate)
    }
    if (
      candidate.kind === 'cell_output' &&
      candidate.cellId &&
      !cellOutputByCellId.has(candidate.cellId)
    ) {
      cellOutputByCellId.set(candidate.cellId, candidate)
    }
    if (candidate.name && !/[\r\n]/u.test(candidate.name) && !knownByName.has(candidate.name)) {
      knownByName.set(candidate.name, candidate)
    }
  }

  const sortedKnown = [...knownByName.values()].sort(
    (left, right) => right.name.length - left.name.length
  )
  const buckets = new Map<number, PreparedMentionCandidate[]>()
  for (let i = 0; i < sortedKnown.length; i += 1) {
    const candidate = sortedKnown[i]
    const firstCode = candidate.name.charCodeAt(0)
    let bucket = buckets.get(firstCode)
    if (!bucket) {
      bucket = []
      buckets.set(firstCode, bucket)
    }
    bucket.push({
      candidate,
      token: `@${candidate.name}`,
      kind: referenceKind(candidate)
    })
  }

  const index: PreparedNotebookMentionIndex = {
    byId,
    byFirstCodeUnit: buckets,
    cellOutputByCellId
  }
  preparedMentionIndexCache.set(candidates, index)
  return index
}

/** Keep the raw prompt intact; decorations only cover complete, known @ references. */
export function notebookPromptReferences(
  text: string,
  candidates: readonly AnalysisNotebookContextReference[]
): InlineComposerReference[] {
  if (!text || candidates.length === 0) return []
  let atIndex = text.indexOf('@')
  if (atIndex === -1) return []

  const index = getPreparedMentionIndex(candidates)
  let protectedRanges: ReturnType<typeof composerCodeRanges> | null = null
  const getProtectedRanges = (): ReturnType<typeof composerCodeRanges> =>
    (protectedRanges ??= composerCodeRanges(text))

  const references: InlineComposerReference[] = []
  let occupiedUntil = 0
  while (atIndex !== -1) {
    if (atIndex >= occupiedUntil && atIndex + 1 < text.length) {
      const bucket = index.byFirstCodeUnit.get(text.charCodeAt(atIndex + 1))
      if (bucket) {
        for (let i = 0; i < bucket.length; i += 1) {
          const entry = bucket[i]
          const to = atIndex + entry.token.length
          if (
            to > text.length ||
            !text.startsWith(entry.token, atIndex) ||
            !mentionBoundary(text, atIndex, to) ||
            getProtectedRanges().some((range) => range.from < to && range.to > atIndex)
          ) {
            continue
          }
          references.push({
            from: atIndex,
            to,
            text: entry.token,
            kind: entry.kind,
            id: entry.candidate.id,
            name: entry.candidate.name
          })
          occupiedUntil = to
          break
        }
      }
    }
    atIndex = text.indexOf('@', atIndex + 1)
  }
  return references
}

/** Resolve current source tokens at submission time so removed chips leave no hidden context. */
export function notebookPromptContextReferences(
  text: string,
  candidates: readonly AnalysisNotebookContextReference[],
  refactorTargetCellId?: string | null
): AnalysisNotebookContextReference[] {
  if (candidates.length === 0) return []
  const index = getPreparedMentionIndex(candidates)
  const selected = new Set<string>()
  const references: AnalysisNotebookContextReference[] = []
  // Selected-cell refactoring still needs its target when no @ token was explicitly typed.
  const target = refactorTargetCellId
    ? index.cellOutputByCellId.get(refactorTargetCellId)
    : undefined
  if (target) {
    selected.add(target.id)
    references.push(target)
  }
  for (const mention of notebookPromptReferences(text, candidates)) {
    const reference = mention.id ? index.byId.get(mention.id) : undefined
    if (reference && !selected.has(reference.id)) {
      selected.add(reference.id)
      references.push(reference)
    }
  }
  return references
}
