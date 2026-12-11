import { isRecord } from '../common'

export const OS_SANDBOX_DENIAL_HINT =
  '[Phi OS Sandbox: blocked write or protected read outside allowed roots]'

const SANDBOX_DENIAL_PATTERNS: readonly RegExp[] = [
  /Operation not permitted/i,
  /Read-only file system/i,
  /PermissionError:\s*\[Errno (?:1|13|30)\]/i,
  /Access is denied/i,
  /sandbox-exec:/i
]

export function detectSandboxDenial(text: string): boolean {
  if (!text || text.includes(OS_SANDBOX_DENIAL_HINT)) return false
  return SANDBOX_DENIAL_PATTERNS.some((pattern) => pattern.test(text))
}

function hasSandboxDenialInBlocks(content: readonly unknown[]): boolean {
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    if (detectSandboxDenial(block.text)) return true
  }
  return false
}

/**
 * Appends a concise one-line diagnostic hint to a failed tool execution result
 * when output matches an OS-level sandbox denial, preventing blind retry loops.
 */
export function appendSandboxDenialHint(result: unknown): unknown {
  if (typeof result === 'string') {
    return detectSandboxDenial(result) ? `${result}\n${OS_SANDBOX_DENIAL_HINT}` : result
  }
  if (!isRecord(result)) return result
  // Never annotate results explicitly marked as successful (e.g. reading a log file
  // that happens to contain the words "Operation not permitted").
  if (result.isError === false) return result

  const content = result.content
  if (Array.isArray(content)) {
    if (!hasSandboxDenialInBlocks(content)) return result
    return {
      ...result,
      content: [...content, { type: 'text', text: `\n${OS_SANDBOX_DENIAL_HINT}` }]
    }
  }

  if (typeof result.output === 'string' && detectSandboxDenial(result.output)) {
    return { ...result, output: `${result.output}\n${OS_SANDBOX_DENIAL_HINT}` }
  }
  return result
}
