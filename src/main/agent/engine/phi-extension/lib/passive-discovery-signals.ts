/**
 * Pure passive discovery signal extractors for read documents and managed
 * environment requests/diagnostics.
 *
 * Pure module inside `phi-extension/lib` so it stays free of Node/Electron/SDK
 * dependencies and obeys the kernel boundary contract.
 */

export const MAX_TASK_SPEC_DISCOVERY_CHARS = 2_000
const MIN_TASK_SPEC_DISCOVERY_CHARS = 20
const MAX_RAW_READ_SCAN_EXTRA_CHARS = 1_024

const READABLE_DOCUMENT_EXT_RE = /\.(?:md|markdown|txt|rst|json|ya?ml)$/i
const EXTENSIONLESS_DOC_BASENAME_RE = /^(?:readme|instructions?|prompt|task|spec|protocol|notes?)$/i
const EXCLUDED_TASK_SPEC_PATH_RE = /(?:^|\/)(?:\.phi|\.git|node_modules)(?:\/|$)/i
const EXCLUDED_TASK_SPEC_BASENAME_RE =
  /^(?:skill|agents|claude)\.md$|^(?:package|package-lock|composer|manifest|files|settings)\.json$|^tsconfig(?:\.[^.]+)?\.json$|\.lock\.json$/i
const PURE_VERSION_TOKEN_RE = /^\d[\d.*_-]*$/u
const READ_LINE_PREFIX_RE = /^\s*\d+(?:#[A-Za-z0-9]{2})?[|:\t]\s?/

function normalizeReadPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/\/{2,}/gu, '/')
    .replace(/^\.\//u, '')
}

function looksLikeTabularData(text: string): boolean {
  let nonEmptyLines = 0
  let tabHeavyLines = 0
  let pos = 0
  const len = text.length
  while (pos < len && nonEmptyLines < 6) {
    let end = text.indexOf('\n', pos)
    if (end === -1) end = len
    let lineEnd = end
    if (lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1
    let hasNonSpace = false
    let tabs = 0
    for (let i = pos; i < lineEnd; i += 1) {
      const code = text.charCodeAt(i)
      if (code === 9) {
        tabs += 1
        if (tabs >= 3) break
      } else if (code !== 32) {
        hasNonSpace = true
      }
    }
    if (hasNonSpace || tabs > 0) {
      nonEmptyLines += 1
      if (tabs >= 3) tabHeavyLines += 1
    }
    pos = end + 1
  }
  return tabHeavyLines >= 3
}

function extractBoundedReadText(content: unknown, maxRawChars: number): string {
  if (typeof content === 'string') {
    return content.length <= maxRawChars ? content : content.slice(0, maxRawChars)
  }
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  let collected = 0
  for (let i = 0; i < content.length && collected < maxRawChars; i += 1) {
    const part = content[i] as { type?: unknown; text?: unknown } | null | undefined
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      const remaining = maxRawChars - collected
      const slice = part.text.length <= remaining ? part.text : part.text.slice(0, remaining)
      parts.push(slice)
      collected += slice.length + 1
    }
  }
  return parts.join('\n')
}

/**
 * Strips tool-added line-number / hashline prefixes (e.g. `12#ZQ|`, `12: `, `12\t`)
 * when at least half of non-empty lines carry them, preventing prefix overhead
 * from consuming the discovery character budget or polluting BM25 tokens.
 */
function stripReadLinePrefixes(text: string): string {
  const lines = text.split(/\r?\n/u)
  let nonEmpty = 0
  let prefixed = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (line.trim().length === 0) continue
    nonEmpty += 1
    if (READ_LINE_PREFIX_RE.test(line)) prefixed += 1
  }
  if (nonEmpty === 0 || prefixed * 2 < nonEmpty) return text
  for (let i = 0; i < lines.length; i += 1) {
    lines[i] = lines[i]!.replace(READ_LINE_PREFIX_RE, '')
  }
  return lines.join('\n')
}

export function extractTaskSpecReadPath(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const record = input as { path?: unknown; file_path?: unknown }
  const rawPath = typeof record.path === 'string' ? record.path : record.file_path
  const trimmedPath = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!trimmedPath || trimmedPath.startsWith('skill://')) return undefined
  const cleanedPath = normalizeReadPath(trimmedPath.replace(/:\d+(?:-\d+)?$/, ''))
  if (!cleanedPath || EXCLUDED_TASK_SPEC_PATH_RE.test(cleanedPath)) return undefined
  const base = cleanedPath.split('/').pop() ?? ''
  const isReadableDoc =
    READABLE_DOCUMENT_EXT_RE.test(base) || EXTENSIONLESS_DOC_BASENAME_RE.test(base)
  if (!isReadableDoc || EXCLUDED_TASK_SPEC_BASENAME_RE.test(base)) {
    return undefined
  }
  return cleanedPath
}

/**
 * Returns a deduplication key for a `read` call that distinguishes different
 * slices (`:start-end` or `offset`/`limit`) of the same file so chunked reads
 * of a long specification are not silently dropped after chunk 1.
 */
export function extractTaskSpecReadKey(input: unknown): string | undefined {
  const cleanedPath = extractTaskSpecReadPath(input)
  if (!cleanedPath) return undefined
  const record = input as {
    path?: unknown
    file_path?: unknown
    offset?: unknown
    limit?: unknown
    sel?: unknown
  }
  const rawPath = typeof record.path === 'string' ? record.path : record.file_path
  const inlineRange =
    typeof rawPath === 'string' ? /:(\d+(?:-\d+)?)$/.exec(rawPath.trim())?.[1] : undefined
  if (inlineRange) return `${cleanedPath}@${inlineRange}`
  const offset = typeof record.offset === 'number' && Number.isFinite(record.offset) ? record.offset : undefined
  const limit = typeof record.limit === 'number' && Number.isFinite(record.limit) ? record.limit : undefined
  if (offset !== undefined || limit !== undefined) {
    return `${cleanedPath}@${offset ?? ''}:${limit ?? ''}`
  }
  const sel = typeof record.sel === 'string' && record.sel.trim().length > 0 ? record.sel.trim() : undefined
  return sel ? `${cleanedPath}@${sel}` : cleanedPath
}

export function extractTaskSpecReadGoal(
  input: unknown,
  content: unknown,
  maxChars = MAX_TASK_SPEC_DISCOVERY_CHARS
): string | undefined {
  const cleanedPath = extractTaskSpecReadPath(input)
  if (!cleanedPath) return undefined
  const rawBounded = extractBoundedReadText(content, maxChars + MAX_RAW_READ_SCAN_EXTRA_CHARS)
  if (rawBounded.length < MIN_TASK_SPEC_DISCOVERY_CHARS) return undefined
  const stripped = stripReadLinePrefixes(rawBounded).trim()
  if (stripped.length < MIN_TASK_SPEC_DISCOVERY_CHARS) return undefined
  if (/\.txt$/i.test(cleanedPath) && looksLikeTabularData(stripped)) return undefined
  return stripped.length <= maxChars ? stripped : stripped.slice(0, maxChars)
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
