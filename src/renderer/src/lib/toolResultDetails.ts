/**
 * Extracts structured `details` payload from a tool execution result envelope,
 * optionally falling back to the result object itself for summary renderers that
 * accept either `{ details }` or a pre-unwrapped details record.
 */
export function extractToolResultDetails(
  result: unknown,
  options?: { readonly fallbackToSelf?: boolean }
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined
  const details = (result as { readonly details?: unknown }).details
  if (details !== undefined) return details
  return options?.fallbackToSelf ? result : undefined
}
