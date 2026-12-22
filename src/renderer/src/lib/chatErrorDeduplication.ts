import { mergeProviderErrorDetails, type ProviderErrorDetail } from '../../../shared/providerErrors'
import type { ChatItem } from '../types'

function normalizedErrorText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

export function findEquivalentErrorMessageIndex(
  items: ChatItem[],
  content: string,
  options: { runId?: string; exceptId?: string } = {}
): number {
  const normalized = normalizedErrorText(content)
  if (!normalized || !options.runId) return -1

  return items.findIndex(
    (item) =>
      item.id !== options.exceptId &&
      item.role === 'error' &&
      !item.noticeKind &&
      !item.olderKernelBusy &&
      item.runId === options.runId &&
      normalizedErrorText(item.content) === normalized
  )
}

export function hasEquivalentErrorMessage(
  items: ChatItem[],
  content: string,
  options: { runId?: string; exceptId?: string } = {}
): boolean {
  return findEquivalentErrorMessageIndex(items, content, options) >= 0
}

/**
 * Checks whether `items` already contains an equivalent error message for the same run.
 * If so, upgrades the existing item's `providerError` in place when `incomingProviderError`
 * is more specific, and returns `true` so the caller can skip pushing a duplicate item.
 */
export function mergeEquivalentErrorDetail(
  items: ChatItem[],
  content: string,
  incomingProviderError: ProviderErrorDetail | undefined,
  options: { runId?: string; exceptId?: string } = {}
): boolean {
  const existingIndex = findEquivalentErrorMessageIndex(items, content, options)
  if (existingIndex < 0) return false
  const existing = items[existingIndex]
  if (existing && existing.role === 'error' && incomingProviderError) {
    const merged = mergeProviderErrorDetails(existing.providerError, incomingProviderError)
    if (merged && merged !== existing.providerError) {
      // Preserve property descriptors (such as `get content()` localization getters)
      // while creating a new immutable object reference.
      items[existingIndex] = Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(existing),
          providerError: {
            value: merged,
            enumerable: true,
            writable: true,
            configurable: true
          }
        }
      ) as ChatItem
    }
  }
  return true
}
