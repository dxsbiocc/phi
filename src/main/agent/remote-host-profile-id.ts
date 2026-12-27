/**
 * Shared host-profile identifier validation across remote environment, runtime-root,
 * micromamba-mirror, and shared-reference host config stores.
 */
export function isValidHostProfileId(value: string): boolean {
  if (value.length === 0) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0 || code === 10 || code === 13) return false
  }
  return true
}

export function assertValidHostProfileId(
  value: string,
  errorMessage = 'Invalid remote host profile ID'
): string {
  if (!isValidHostProfileId(value)) {
    throw new Error(errorMessage)
  }
  return value
}
