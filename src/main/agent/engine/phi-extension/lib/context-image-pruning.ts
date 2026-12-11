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
