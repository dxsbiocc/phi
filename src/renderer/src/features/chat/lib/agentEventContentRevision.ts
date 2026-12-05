type ContentRevision = {
  structure: object
  firstChangedIndex: number
}

type TranscriptSnapshot = { readonly length: number }

// All published transcripts are immutable snapshots. Only the reducer's narrow
// existing assistant/thinking and plain tool output delta path may certify a shared structure. The family
// token contains no transcript and thus never keeps discarded snapshots alive.
const revisions = new WeakMap<TranscriptSnapshot, ContentRevision>()

// Unlike the equal-length structure proof, a tail proof permits selected
// append operations. Only the reducer records it after proving that no user,
// assistant fork anchor, failure, todo, or agent membership changed.
type TailRevision = { family: object; tailStart: number; promptKey: object }
const tailRevisions = new WeakMap<TranscriptSnapshot, TailRevision>()

function revision(messages: TranscriptSnapshot): ContentRevision {
  let value = revisions.get(messages)
  if (!value) {
    value = { structure: {}, firstChangedIndex: Number.POSITIVE_INFINITY }
    revisions.set(messages, value)
  }
  return value
}

export function transcriptStructureKey(messages: TranscriptSnapshot): object {
  return revision(messages).structure
}

export function recordTranscriptContentRevision(
  previous: TranscriptSnapshot,
  next: TranscriptSnapshot,
  firstChangedIndex: number
): void {
  if (previous === next || previous.length !== next.length) return
  const base = revision(previous)
  revisions.set(next, {
    structure: base.structure,
    firstChangedIndex: Math.min(base.firstChangedIndex, firstChangedIndex)
  })
  const tail = tailRevisions.get(previous)
  if (tail && firstChangedIndex >= tail.tailStart) tailRevisions.set(next, tail)
}

export function recordTranscriptTailRevision(
  previous: TranscriptSnapshot,
  next: TranscriptSnapshot,
  tailStart: number
): void {
  const existing = tailRevisions.get(previous)
  const tail =
    existing?.tailStart === tailStart
      ? existing
      : { family: {}, tailStart, promptKey: transcriptPromptHistoryKey(previous) }
  tailRevisions.set(previous, tail)
  tailRevisions.set(next, tail)
}

export function sharesTranscriptTailRevision(
  previous: TranscriptSnapshot,
  next: TranscriptSnapshot,
  tailStart: number
): boolean {
  const before = tailRevisions.get(previous)
  const after = tailRevisions.get(next)
  return before?.tailStart === tailStart && before.family === after?.family
}

export function transcriptPromptHistoryKey(messages: TranscriptSnapshot): object {
  return tailRevisions.get(messages)?.promptKey ?? transcriptStructureKey(messages)
}

/** A materialized array and its segmented source represent exactly one snapshot. */
export function recordTranscriptMaterialization(
  source: TranscriptSnapshot,
  array: TranscriptSnapshot
): void {
  revisions.set(array, revision(source))
  const tail = tailRevisions.get(source)
  if (tail) tailRevisions.set(array, tail)
}

/** A conservative common unchanged prefix, including when React skips snapshots.
 * Different structures may have inserted, removed, reordered or replaced any item.
 */
export function firstTranscriptContentChange(
  previous: TranscriptSnapshot,
  next: TranscriptSnapshot
): number | undefined {
  if (previous === next) return Number.POSITIVE_INFINITY
  const before = revisions.get(previous)
  const after = revisions.get(next)
  if (!before || !after || before.structure !== after.structure) return undefined
  return Math.min(before.firstChangedIndex, after.firstChangedIndex)
}
