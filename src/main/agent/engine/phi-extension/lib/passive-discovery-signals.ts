/**
 * Pure passive discovery signal extractors for read documents and managed
 * environment requests/diagnostics.
 *
 * Pure module inside `phi-extension/lib` so it stays free of Node/Electron/SDK
 * dependencies and obeys the kernel boundary contract.
 */

export const MAX_TASK_SPEC_DISCOVERY_CHARS = 2_000
const MIN_TASK_SPEC_DISCOVERY_CHARS = 20

const READABLE_DOCUMENT_EXT_RE = /\.(?:md|markdown|txt|rst|json|ya?ml)$/i
const EXCLUDED_TASK_SPEC_PATH_RE = /(?:^|[\\/])(?:\.phi|\.git|node_modules)(?:[\\/]|$)/i
const EXCLUDED_TASK_SPEC_BASENAME_RE =
  /^(?:skill|agents|claude)\.md$|^(?:package|package-lock|composer|manifest|files|settings)\.json$|^tsconfig(?:\.[^.]+)?\.json$|\.lock\.json$/i
const PURE_VERSION_TOKEN_RE = /^\d[\d.*_-]*$/u

function looksLikeTabularData(text: string): boolean {
  let nonEmptyLines = 0
  let tabHeavyLines = 0
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue
    nonEmptyLines += 1
    let tabs = 0
    for (let i = 0; i < line.length; i += 1) {
      if (line.charCodeAt(i) === 9) {
        tabs += 1
        if (tabs >= 3) break
      }
    }
    if (tabs >= 3) tabHeavyLines += 1
    if (nonEmptyLines >= 6) break
  }
  return tabHeavyLines >= 3
}

function extractReadContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (let i = 0; i < content.length; i += 1) {
    const part = content[i] as { type?: unknown; text?: unknown } | null | undefined
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

export function extractTaskSpecReadPath(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const record = input as { path?: unknown; file_path?: unknown }
  const rawPath = typeof record.path === 'string' ? record.path : record.file_path
  const trimmedPath = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!trimmedPath || trimmedPath.startsWith('skill://')) return undefined
  const cleanedPath = trimmedPath.replace(/:\d+(?:-\d+)?$/, '')
  if (EXCLUDED_TASK_SPEC_PATH_RE.test(cleanedPath)) return undefined
  const base = cleanedPath.split(/[\\/]/).pop() ?? ''
  if (!READABLE_DOCUMENT_EXT_RE.test(base) || EXCLUDED_TASK_SPEC_BASENAME_RE.test(base)) {
    return undefined
  }
  return cleanedPath
}

export function extractTaskSpecReadGoal(
  input: unknown,
  content: unknown,
  maxChars = MAX_TASK_SPEC_DISCOVERY_CHARS
): string | undefined {
  const cleanedPath = extractTaskSpecReadPath(input)
  if (!cleanedPath) return undefined
  const trimmed = extractReadContentText(content).trim()
  if (trimmed.length < MIN_TASK_SPEC_DISCOVERY_CHARS) return undefined
  if (/\.txt$/i.test(cleanedPath) && looksLikeTabularData(trimmed)) return undefined
  return trimmed.slice(0, maxChars)
}

function normalizeEnvPackageToken(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/^[a-z0-9_.-]+::/iu, '')
    .replace(/\[.*$/u, '')
    .replace(/[<>=!~\s].*$/u, '')
    .replace(/^(?:bioconductor|r)-/iu, '')
    .trim()
  if (normalized.length < 2 || PURE_VERSION_TOKEN_RE.test(normalized)) return ''
  return normalized
}

export function extractEnvDiscoveryGoal(toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const record = input as { package?: unknown; packages?: unknown; reason?: unknown }
  const tokens: string[] = []
  if (toolName === 'env_diagnose') {
    if (typeof record.package === 'string' && record.package.trim().length > 0) {
      for (const part of record.package.split(/[,\s]+/u)) {
        const normalized = normalizeEnvPackageToken(part)
        if (normalized) tokens.push(normalized)
      }
    }
  } else if (toolName === 'env_request') {
    if (Array.isArray(record.packages)) {
      for (const item of record.packages) {
        if (typeof item !== 'string') continue
        const normalized = normalizeEnvPackageToken(item)
        if (normalized) tokens.push(normalized)
      }
    }
    if (typeof record.reason === 'string' && record.reason.trim().length > 0) {
      tokens.push(record.reason.trim())
    }
  }
  const combined = tokens.join(' ').trim()
  return combined.length > 0 ? combined.slice(0, MAX_TASK_SPEC_DISCOVERY_CHARS) : undefined
}
