/**
 * Keeps only the most recent tool-result images in the LLM prompt context so
 * multi-step visual inspection loops do not accumulate dozens of base64 PNGs
 * and stall inference latency.
 *
 * User-attached images (`role === 'user'`) are never pruned.
 */

export const DEFAULT_MAX_RETAINED_TOOL_IMAGES = 4

export const OMITTED_TOOL_IMAGE_PLACEHOLDER =
  '[Previous image omitted from context to keep inference fast; re-read the file if you need to inspect it again.]'

export const OMITTED_CURSOR_SNAPCOMPACT_PLACEHOLDER =
  '[Archived snapcompact image frames omitted for Cursor compatibility; rely on the text summary above and re-read workspace files if earlier details are needed.]'

const CURSOR_AGENT_API = 'cursor-agent'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isImageBlock(block: unknown): boolean {
  return isRecord(block) && block.type === 'image'
}

function toolResultContent(message: unknown): unknown[] | undefined {
  if (!isRecord(message) || message.role !== 'toolResult' || !Array.isArray(message.content)) {
    return undefined
  }
  return message.content
}

function countToolResultImages(messages: readonly unknown[]): number {
  let total = 0
  for (const message of messages) {
    const content = toolResultContent(message)
    if (!content) continue
    for (const block of content) {
      if (isImageBlock(block)) total += 1
    }
  }
  return total
}

function pruneContentImages(
  content: readonly unknown[],
  remainingToKeep: number
): { nextContent: unknown[]; remainingToKeep: number; changed: boolean } {
  let keep = remainingToKeep
  let changed = false
  const nextContent = content.slice()
  for (let j = nextContent.length - 1; j >= 0; j -= 1) {
    if (!isImageBlock(nextContent[j])) continue
    if (keep > 0) {
      keep -= 1
    } else {
      nextContent[j] = { type: 'text', text: OMITTED_TOOL_IMAGE_PLACEHOLDER }
      changed = true
    }
  }
  return { nextContent, remainingToKeep: keep, changed }
}

/**
 * Returns a shallow-cloned message list with older `toolResult` image blocks
 * replaced by a short text placeholder, or `undefined` if no pruning is needed.
 */
export function pruneOldToolResultImages<T>(
  messages: readonly T[],
  maxRetainedImages: number = DEFAULT_MAX_RETAINED_TOOL_IMAGES
): T[] | undefined {
  const limit = Number.isFinite(maxRetainedImages)
    ? Math.max(0, Math.floor(maxRetainedImages))
    : DEFAULT_MAX_RETAINED_TOOL_IMAGES
  if (countToolResultImages(messages) <= limit) return undefined

  let remainingToKeep = limit
  const result = messages.slice()

  for (let i = result.length - 1; i >= 0; i -= 1) {
    const message = result[i]
    const content = toolResultContent(message)
    if (!content) continue
    const pruned = pruneContentImages(content, remainingToKeep)
    remainingToKeep = pruned.remainingToKeep
    if (pruned.changed) {
      result[i] = { ...(message as Record<string, unknown>), content: pruned.nextContent } as T
    }
  }

  return result
}

function stripBlockImages(blocks: readonly unknown[]): unknown[] | undefined {
  if (!blocks.some(isImageBlock)) return undefined
  const filtered: unknown[] = []
  let insertedPlaceholder = false
  for (const block of blocks) {
    if (!isImageBlock(block)) {
      filtered.push(block)
      continue
    }
    if (!insertedPlaceholder) {
      filtered.push({ type: 'text', text: OMITTED_CURSOR_SNAPCOMPACT_PLACEHOLDER })
      insertedPlaceholder = true
    }
  }
  return filtered
}

function stripCompactionSummaryImages(
  message: Record<string, unknown>
): Record<string, unknown> | undefined {
  const nextBlocks = Array.isArray(message.blocks) ? stripBlockImages(message.blocks) : undefined
  const hasLegacyImages = Array.isArray(message.images) && message.images.length > 0
  if (nextBlocks === undefined && !hasLegacyImages) return undefined

  const next: Record<string, unknown> = { ...message }
  if (nextBlocks !== undefined) next.blocks = nextBlocks
  if (hasLegacyImages) {
    delete next.images
    if (nextBlocks === undefined && typeof next.summary === 'string') {
      next.summary = `${next.summary}\n\n${OMITTED_CURSOR_SNAPCOMPACT_PLACEHOLDER}`
    }
  }
  return next
}

/**
 * Strips archived `snapcompact` image frames from `compactionSummary` messages
 * when sending context to Cursor (`cursor-agent`). Cursor's bidirectional HTTP/2
 * stream stalls after tool-result callbacks when multi-page PNG compaction frames
 * are attached to `selectedContext.selectedImages`, so stripping them per request
 * lets already-compacted sessions recover without mutating persisted history.
 */
export function stripCursorSnapcompactImages<T>(
  messages: readonly T[],
  modelApi: string | undefined
): T[] | undefined {
  if (modelApi !== CURSOR_AGENT_API) return undefined

  let result: T[] | undefined
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    if (!isRecord(message) || message.role !== 'compactionSummary') continue
    const stripped = stripCompactionSummaryImages(message)
    if (!stripped) continue
    result ??= messages.slice()
    result[i] = stripped as T
  }
  return result
}
