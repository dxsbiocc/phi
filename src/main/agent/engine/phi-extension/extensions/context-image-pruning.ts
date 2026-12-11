import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import {
  DEFAULT_MAX_RETAINED_TOOL_IMAGES,
  pruneOldToolResultImages
} from '../lib/context-image-pruning'

export interface ContextImagePruningOptions {
  maxRetainedImages?: number
}

/**
 * Prunes older `toolResult` images from LLM context before each model call
 * while preserving user-attached images and the most recent tool images.
 */
export function createContextImagePruningExtension(
  options: ContextImagePruningOptions = {}
): ExtensionFactory {
  const maxRetainedImages = options.maxRetainedImages ?? DEFAULT_MAX_RETAINED_TOOL_IMAGES
  return (pi) => {
    pi.on('context', (event) => {
      const messages = pruneOldToolResultImages(event.messages, maxRetainedImages)
      return messages ? { messages } : undefined
    })
  }
}
