const FILE_REFERENCE_HEADER_RE = /^[ \t]*(?:引用文件\s*[：:]|Referenced files\s*:)[ \t]*(.*)$/iu
const FILE_REFERENCE_BULLET_RE = /^[ \t]*[-*•][ \t]+`([^`]+)`[ \t]*$/u
const INLINE_BACKTICK_PATH_RE = /`([^`]+)`/g
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/

function isExplicitLocalFilePath(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  if (URL_SCHEME_RE.test(trimmed)) return false
  return (
    trimmed.startsWith('/') ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\') ||
    WINDOWS_ABS_RE.test(trimmed)
  )
}

/**
 * Extracts explicit local file paths from the leading `引用文件：` / `Referenced files:` block
 * of a user message (matching both inline backtick lists and bullet lines).
 */
export function extractReferencedFilePaths(rawInput: string): string[] {
  if (typeof rawInput !== 'string' || rawInput.length === 0) return []
  const lines = rawInput.split(/\r?\n/)
  let lineIndex = 0
  while (lineIndex < lines.length && lines[lineIndex]?.trim() === '') {
    lineIndex += 1
  }
  const firstLine = lines[lineIndex]
  if (firstLine === undefined) return []
  const headerMatch = FILE_REFERENCE_HEADER_RE.exec(firstLine)
  if (!headerMatch) return []

  const results: string[] = []
  const seen = new Set<string>()
  const pushIfValid = (candidate: string | undefined): void => {
    if (!candidate) return
    const trimmed = candidate.trim()
    if (!isExplicitLocalFilePath(trimmed) || seen.has(trimmed)) return
    seen.add(trimmed)
    results.push(trimmed)
  }

  const inlinePart = headerMatch[1] ?? ''
  for (const match of inlinePart.matchAll(INLINE_BACKTICK_PATH_RE)) {
    pushIfValid(match[1])
  }

  lineIndex += 1
  while (lineIndex < lines.length) {
    const line = lines[lineIndex] ?? ''
    const bulletMatch = FILE_REFERENCE_BULLET_RE.exec(line)
    if (!bulletMatch) break
    pushIfValid(bulletMatch[1])
    lineIndex += 1
  }

  return results
}
