import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import {
  DEFAULT_MAX_RETAINED_TOOL_IMAGES,
  pruneOldToolResultImages,
  stripCursorSnapcompactImages
} from '../lib/context-image-pruning'

export interface ContextImagePruningOptions {
  maxRetainedImages?: number
}

/**
 * Prunes older `toolResult` images from LLM context before each model call
 * while preserving user-attached images and the most recent tool images.
 * Also strips archived `snapcompact` image frames on `cursor-agent` routes so
 * Cursor's bidirectional tool stream does not stall on compacted sessions.
 */
export function createContextImagePruningExtension(
  options: ContextImagePruningOptions = {}
): ExtensionFactory {
  const maxRetainedImages = options.maxRetainedImages ?? DEFAULT_MAX_RETAINED_TOOL_IMAGES
  return (pi) => {
    pi.on('context', (event, ctx) => {
      const cursorSanitized = stripCursorSnapcompactImages(event.messages, ctx?.model?.api)
      const current = cursorSanitized ?? event.messages
      const pruned = pruneOldToolResultImages(current, maxRetainedImages)
      const next = pruned ?? cursorSanitized
      return next ? { messages: next } : undefined
    })
  }
}
