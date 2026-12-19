import {
  MAX_DELIVERABLE_CANDIDATES,
  MAX_DELIVERABLE_PATH_BYTES
} from '../../../shared/presentedFileTypes'
import { isRecord } from '../../../shared/guards'

export interface FinalDeliverableCandidate {
  readonly path: string
  readonly description?: string
  readonly requireModifiedSinceRun?: boolean
}

const MAX_DELIVERABLE_DESCRIPTION_CHARS = 160

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'multi_edit',
  'write_file',
  'edit_file',
  'create_file',
  'download_file',
  'skill_run',
  'notebook_create',
  'notebook_save',
  'notebook_exec',
  'notebook_insert_cell',
  'notebook_update_cell',
  'notebook_delete_cell',
  'notebook_run_all',
  'notebook_run_cell'
])

const OPAQUE_EXECUTION_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'sh',
  'exec',
  'eval',
  'terminal',
  'run_command',
  'execute_command',
  'run_terminal_cmd',
  'python',
  'r',
  'rscript',
  'skill_run',
  'notebook_exec',
  'notebook_run_all',
  'notebook_run_cell',
  'wrapper'
])

const EXCLUDED_SEGMENTS = new Set([
  '.git',
  '__pycache__',
  'node_modules',
  '.pytest_cache',
  '.mypy_cache',
  '.phi',
  '.phi-audit-scratch'
])

const DELIVERABLE_EXTENSIONS = new Set([
  '.md',
  '.pdf',
  '.png',
  '.svg',
  '.jpg',
  '.jpeg',
  '.webp',
  '.tsv',
  '.csv',
  '.xlsx',
  '.xls',
  '.docx',
  '.pptx',
  '.html',
  '.htm',
  '.ipynb',
  '.json',
  '.txt',
  '.zip',
  '.gz',
  '.tar',
  '.parquet',
  '.bed',
  '.gff',
  '.gtf',
  '.vcf',
  '.bam',
  '.bw',
  '.bigwig',
  '.fasta',
  '.fa',
  '.pdb',
  '.cif',
  '.h5',
  '.hdf5',
  '.h5ad',
  '.rds',
  '.rdata'
])

const PHI_AGENT_RESULT_RE = /<phi_agent_result>\s*([\s\S]*?)\s*<\/phi_agent_result>/giu
const DELIVERABLES_LABEL_GROUP =
  '(?:final\\s+)?(?:deliverables?|key\\s+outputs?|output\\s+files?|result\\s+files?|generated\\s+files?|交付文件|交付物|最终交付|输出文件|输出结果|结果文件|产物文件|导出文件|生成文件)'
const DELIVERABLES_SECTION_HEADING_RE = new RegExp(
  `^(?:#{1,4}\\s*)?(?:\\*{1,2})?${DELIVERABLES_LABEL_GROUP}\\s*[:：]?(?:\\*{1,2})?\\s*[:：]?\\s*$`,
  'iu'
)
const INLINE_DELIVERABLES_LABEL_RE = new RegExp(
  `^(?:\\s*(?:[-*•+]|\\d+[.)])\\s+)?(?:#{1,4}\\s*)?(?:\\*{1,2})?${DELIVERABLES_LABEL_GROUP}(?:(?:\\*{1,2})?\\s*[:：]|[:：]\\s*\\*{1,2})\\s*\\S`,
  'iu'
)
const OTHER_SECTION_HEADING_RE = /^(?:#{1,4}\s+\S|(?:\*{2})[^*\r\n]+(?:\*{2})\s*[:：]?\s*$)/u
const LIST_ITEM_PREFIX_RE = /^\s*(?:[-*•+]|\d+[.)])\s+(.+)$/u
const LINE_ANCHOR_SUFFIX_RE = /(?:#L?\d+(?:[-:]L?\d+)?|:\d+(?:[-:]\d+)?)$/i
const LINE_TOKEN_RE =
  /\[([^\]]*)\]\(([^)\s]+)\)|`([^`\r\n]{1,512})`|((?:\.\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:md|pdf|png|svg|jpe?g|webp|tsv|csv|xlsx?|docx|pptx|html?|ipynb|json|txt|zip|gz|tar|parquet|bed|gff|gtf|vcf|bam|bw|bigwig|fasta|fa|pdb|cif|h5|hdf5|h5ad|rds|rdata))/giu

function stripFencedCodeBlocks(text: string): string {
  const kept: string[] = []
  let fenceChar = ''
  let fenceLen = 0
  for (const line of text.split(/\r?\n/)) {
    const openOrClose = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (!fenceChar) {
      if (openOrClose && (openOrClose[1][0] !== '`' || !openOrClose[2].includes('`'))) {
        fenceChar = openOrClose[1][0]
        fenceLen = openOrClose[1].length
        continue
      }
      kept.push(line)
    } else if (
      openOrClose &&
      openOrClose[1][0] === fenceChar &&
      openOrClose[1].length >= fenceLen &&
      !openOrClose[2].trim()
    ) {
      fenceChar = ''
      fenceLen = 0
    }
  }
  return kept.join('\n')
}

function isWriteLikeTool(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase()
  return WRITE_TOOL_NAMES.has(lower) || lower.startsWith('notebook_')
}

/**
 * Tools that execute external processes, scripts, or delegated work capable of
 * creating/modifying workspace files without declaring output paths in tool args.
 */
export function isOpaqueExecutionTool(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase()
  return (
    OPAQUE_EXECUTION_TOOL_NAMES.has(lower) ||
    lower.startsWith('wrapper_') ||
    lower.startsWith('agent_')
  )
}

function hasAllowedRelativeSegments(posixPath: string): boolean {
  for (const part of posixPath.split('/')) {
    if (!part || part === '.' || part === '..') return false
    if (EXCLUDED_SEGMENTS.has(part.toLowerCase())) return false
  }
  return true
}

const WINDOWS_DRIVE_PREFIX_RE = /^[a-z]:[\\/]/i

function decodeUriPathToPosix(trimmed: string): string | undefined {
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.hostname && parsed.hostname !== 'localhost') return undefined
      const decoded = decodeURIComponent(parsed.pathname)
      return /^\/[a-z]:\//i.test(decoded) ? decoded.slice(1) : decoded
    } catch {
      return undefined
    }
  }
  const sshMatch = /^ssh:\/\/[A-Za-z0-9][A-Za-z0-9._@:-]*(\/[^?#]+)(?:[?#].*)?$/i.exec(trimmed)
  if (!sshMatch) return undefined
  try {
    return sshMatch[1]
      .split('/')
      .map((part) => decodeURIComponent(part))
      .join('/')
  } catch {
    return undefined
  }
}

function relativizeWithinWorkspaceRoots(
  absolutePosixPath: string,
  workspaceRoots: readonly string[] | undefined
): string | undefined {
  if (!workspaceRoots?.length) return undefined
  const isWinPath = WINDOWS_DRIVE_PREFIX_RE.test(absolutePosixPath)
  const comparablePath = isWinPath ? absolutePosixPath.toLowerCase() : absolutePosixPath
  let bestRelative: string | undefined
  for (const rawRoot of workspaceRoots) {
    const root = rawRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    if (!root || root === '/') continue
    const comparableRoot = isWinPath ? root.toLowerCase() : root
    if (comparablePath.startsWith(`${comparableRoot}/`)) {
      const candidate = absolutePosixPath.slice(root.length + 1)
      if (bestRelative === undefined || candidate.length < bestRelative.length) {
        bestRelative = candidate
      }
    }
  }
  return bestRelative
}

function normalizePosixCandidate(
  unwrapped: string,
  workspaceRoots?: readonly string[]
): string | undefined {
  const withoutAnchor = unwrapped.replace(LINE_ANCHOR_SUFFIX_RE, '')
  const posixPath = withoutAnchor.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!posixPath || posixPath.startsWith('~/') || posixPath.endsWith('/')) return undefined
  const isAbs = posixPath.startsWith('/') || WINDOWS_DRIVE_PREFIX_RE.test(posixPath)
  const relative = isAbs ? relativizeWithinWorkspaceRoots(posixPath, workspaceRoots) : posixPath
  if (!relative || Buffer.byteLength(relative) > MAX_DELIVERABLE_PATH_BYTES) return undefined
  return hasAllowedRelativeSegments(relative) ? relative : undefined
}

export function normalizeCandidatePath(
  raw: string,
  workspaceRoots?: readonly string[]
): string | undefined {
  const trimmed = raw.trim().replace(/^['"`(]+|['"`),.;:]+$/g, '')
  if (!trimmed || trimmed.includes('PHI_AUDIT_SCRATCH_DIR')) return undefined
  if (Buffer.byteLength(trimmed) > MAX_DELIVERABLE_PATH_BYTES * 2) return undefined
  const decodedUriPath = decodeUriPathToPosix(trimmed)
  if (
    !decodedUriPath &&
    !WINDOWS_DRIVE_PREFIX_RE.test(trimmed) &&
    /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(trimmed)
  ) {
    return undefined
  }
  return normalizePosixCandidate(decodedUriPath ?? trimmed, workspaceRoots)
}

function hasDeliverableExtension(path: string): boolean {
  const dot = path.lastIndexOf('.')
  if (dot <= path.lastIndexOf('/')) return false
  return DELIVERABLE_EXTENSIONS.has(path.slice(dot).toLowerCase())
}

function addNormalizedPath(
  ledger: Set<string>,
  value: unknown,
  workspaceRoots?: readonly string[]
): void {
  if (typeof value !== 'string') return
  const normalized = normalizeCandidatePath(value, workspaceRoots)
  if (normalized) ledger.add(normalized)
}

function extractPathsFromRecord(
  record: Record<string, unknown>,
  ledger: Set<string>,
  workspaceRoots?: readonly string[]
): void {
  for (const key of [
    'path',
    'file_path',
    'filePath',
    'target_file',
    'notebook_path',
    'out_path',
    'output_path',
    'outputPath',
    'destination'
  ]) {
    addNormalizedPath(ledger, record[key], workspaceRoots)
  }
}

function addEvidenceArrayItems(
  items: readonly unknown[],
  ledger: Set<string>,
  workspaceRoots?: readonly string[]
): void {
  for (const item of items) {
    if (typeof item === 'string') addNormalizedPath(ledger, item, workspaceRoots)
    else if (isRecord(item)) extractPathsFromRecord(item, ledger, workspaceRoots)
  }
}

function extractStructuredEvidencePaths(
  value: unknown,
  ledger: Set<string>,
  workspaceRoots?: readonly string[]
): void {
  if (!isRecord(value)) return
  for (const key of ['evidence', 'artifacts', 'deliverables', 'files', 'outputs']) {
    const field = value[key]
    if (Array.isArray(field)) addEvidenceArrayItems(field, ledger, workspaceRoots)
  }
  if (isRecord(value.research)) {
    extractStructuredEvidencePaths(value.research, ledger, workspaceRoots)
  }
}

/**
 * Records workspace-relative paths explicitly written or reported as structured evidence
 * during the current run (only when the tool call succeeded).
 */
export function recordRunArtifactPaths(
  ledger: Set<string>,
  toolName: string,
  args: unknown,
  outputText?: string,
  workspaceRoots?: readonly string[]
): void {
  if (isWriteLikeTool(toolName) && isRecord(args)) {
    extractPathsFromRecord(args, ledger, workspaceRoots)
    if (isRecord(args.args)) extractPathsFromRecord(args.args, ledger, workspaceRoots)
  }
  if (!outputText || !outputText.toLowerCase().includes('<phi_agent_result>')) return
  PHI_AGENT_RESULT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PHI_AGENT_RESULT_RE.exec(outputText)) !== null) {
    try {
      const parsed: unknown = JSON.parse(match[1])
      extractStructuredEvidencePaths(parsed, ledger, workspaceRoots)
    } catch {
      // Ignore malformed JSON inside agent result envelope.
    }
  }
}

interface ExtractedMention {
  path: string
  description?: string
  inDeliverablesSection: boolean
}

function cleanTrailingDescription(raw: string): string | undefined {
  const match = /^\s*(?:\*{0,2})\s*(?:—|–|--|-|:|：)\s*(.+)$/u.exec(raw)
  if (!match) return undefined
  const text = match[1].trim().replace(/\s+/g, ' ')
  if (!text) return undefined
  return text.length > MAX_DELIVERABLE_DESCRIPTION_CHARS
    ? `${text.slice(0, MAX_DELIVERABLE_DESCRIPTION_CHARS - 1)}…`
    : text
}

function candidateFromLineToken(
  scanTarget: string,
  tokenMatch: RegExpExecArray,
  workspaceRoots?: readonly string[]
): string | undefined {
  const rawCandidate = tokenMatch[2] ?? tokenMatch[3] ?? tokenMatch[4]
  if (!rawCandidate) return undefined
  if (tokenMatch[4] && tokenMatch.index > 0) {
    const prevChar = scanTarget[tokenMatch.index - 1]
    if (!/[\s([{"'：:，,;；*|—–\p{Script=Han}]/u.test(prevChar)) return undefined
  }
  const normalized = normalizeCandidatePath(rawCandidate, workspaceRoots)
  return normalized && hasDeliverableExtension(normalized) ? normalized : undefined
}

function upsertMention(
  mentions: ExtractedMention[],
  byKey: Map<string, number>,
  normalized: string,
  inDeliverablesSection: boolean
): string {
  const key = normalized.toLowerCase()
  const existingIdx = byKey.get(key)
  if (existingIdx !== undefined) {
    if (inDeliverablesSection) mentions[existingIdx].inDeliverablesSection = true
  } else {
    byKey.set(key, mentions.length)
    mentions.push({ path: normalized, inDeliverablesSection })
  }
  return key
}

function scanMentionsOnLine(
  rawLine: string,
  inDeliverablesSection: boolean,
  mentions: ExtractedMention[],
  byKey: Map<string, number>,
  workspaceRoots?: readonly string[]
): void {
  const listMatch = LIST_ITEM_PREFIX_RE.exec(rawLine)
  const scanTarget = listMatch ? listMatch[1] : rawLine
  LINE_TOKEN_RE.lastIndex = 0
  let tokenMatch: RegExpExecArray | null
  let tokenCountOnLine = 0
  let firstEndOffset = 0
  let firstKeyOnLine: string | undefined

  while ((tokenMatch = LINE_TOKEN_RE.exec(scanTarget)) !== null) {
    const normalized = candidateFromLineToken(scanTarget, tokenMatch, workspaceRoots)
    if (!normalized) continue
    tokenCountOnLine += 1
    const key = upsertMention(mentions, byKey, normalized, inDeliverablesSection)
    if (tokenCountOnLine === 1) {
      firstEndOffset = tokenMatch.index + tokenMatch[0].length
      firstKeyOnLine = key
    }
  }

  if (!listMatch || tokenCountOnLine !== 1 || firstKeyOnLine === undefined) return
  const desc = cleanTrailingDescription(scanTarget.slice(firstEndOffset))
  const idx = byKey.get(firstKeyOnLine)
  if (desc && idx !== undefined && !mentions[idx].description) {
    mentions[idx].description = desc
  }
}

function extractOrderedMentions(
  replyText: string,
  workspaceRoots?: readonly string[]
): ExtractedMention[] {
  const stripped = stripFencedCodeBlocks(replyText)
  const mentions: ExtractedMention[] = []
  const byKey = new Map<string, number>()
  let inDeliverablesSection = false

  for (const rawLine of stripped.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (DELIVERABLES_SECTION_HEADING_RE.test(trimmed)) {
      inDeliverablesSection = true
      continue
    }
    const inlineDeliverableLine = INLINE_DELIVERABLES_LABEL_RE.test(rawLine)
    if (!inlineDeliverableLine && inDeliverablesSection && OTHER_SECTION_HEADING_RE.test(trimmed)) {
      inDeliverablesSection = false
    }
    scanMentionsOnLine(
      rawLine,
      inDeliverablesSection || inlineDeliverableLine,
      mentions,
      byKey,
      workspaceRoots
    )
  }
  return mentions
}

function resolveUniqueProducedPath(
  mention: string,
  producedPaths: readonly string[]
): string | undefined {
  const mentionLower = mention.toLowerCase()
  const exact = producedPaths.find((candidate) => candidate.toLowerCase() === mentionLower)
  if (exact) return exact

  const suffix = `/${mentionLower}`
  const suffixMatches = producedPaths.filter((candidate) =>
    candidate.toLowerCase().endsWith(suffix)
  )
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined
}

export function resolveExplicitDeliverablePath(
  rawPath: string,
  producedPaths: ReadonlySet<string>,
  workspaceRoots?: readonly string[]
): string | undefined {
  const normalized = normalizeCandidatePath(rawPath, workspaceRoots)
  if (!normalized) return undefined
  if (producedPaths.size === 0) return normalized
  return resolveUniqueProducedPath(normalized, [...producedPaths]) ?? normalized
}

export interface ExtractFinalReplyDeliverablesOptions {
  /**
   * When true (an opaque execution tool like bash/Wrapper/subagent completed during the run),
   * deliverable-extension mentions outside the explicit write ledger or Deliverables sections
   * are emitted with `requireModifiedSinceRun: true` so host filesystem validation can verify
   * they were actually created/modified during this run while filtering out read-only inputs.
   */
  readonly includeUnverifiedMentions?: boolean
}

function partitionDeliverableCandidates(
  mentions: readonly ExtractedMention[],
  producedList: readonly string[],
  includeUnverified: boolean
): {
  trusted: Array<{ order: number; candidate: FinalDeliverableCandidate }>
  unverified: Array<{ order: number; candidate: FinalDeliverableCandidate }>
} {
  const trusted: Array<{ order: number; candidate: FinalDeliverableCandidate }> = []
  const unverified: Array<{ order: number; candidate: FinalDeliverableCandidate }> = []
  const seen = new Set<string>()

  for (const [order, mention] of mentions.entries()) {
    const matchedInLedger =
      producedList.length > 0 ? resolveUniqueProducedPath(mention.path, producedList) : undefined
    const trustedPath =
      matchedInLedger ?? (mention.inDeliverablesSection ? mention.path : undefined)
    const targetPath = trustedPath ?? (includeUnverified ? mention.path : undefined)
    if (!targetPath) continue
    const key = targetPath.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const candidate: FinalDeliverableCandidate = {
      path: targetPath,
      ...(mention.description ? { description: mention.description } : {}),
      ...(trustedPath ? {} : { requireModifiedSinceRun: true })
    }
    ;(trustedPath ? trusted : unverified).push({ order, candidate })
  }
  return { trusted, unverified }
}

/**
 * Aligns explicit deliverable references in the closing assistant reply against
 * the run-scoped produced-artifact ledger (`W_run`), explicit `Deliverables:` /
 * inline output-file declarations, and (when opaque execution occurred) mtime-verified
 * closing-reply mentions, preserving document order, descriptions, and unique
 * subdirectory case-insensitive basename disambiguation.
 */
export function extractFinalReplyDeliverableItems(
  replyText: string,
  producedPaths: ReadonlySet<string>,
  workspaceRoots?: readonly string[],
  options?: ExtractFinalReplyDeliverablesOptions
): FinalDeliverableCandidate[] {
  if (!replyText) return []
  const mentions = extractOrderedMentions(replyText, workspaceRoots)
  if (mentions.length === 0) return []
  const hasExplicitDeliverablesSection = mentions.some((mention) => mention.inDeliverablesSection)
  const includeUnverified =
    options?.includeUnverifiedMentions === true && !hasExplicitDeliverablesSection
  const { trusted, unverified } = partitionDeliverableCandidates(
    mentions,
    [...producedPaths],
    includeUnverified
  )
  const keptTrusted = trusted.slice(0, MAX_DELIVERABLE_CANDIDATES)
  const remainingSlots = MAX_DELIVERABLE_CANDIDATES - keptTrusted.length
  const keptUnverified = remainingSlots > 0 ? unverified.slice(0, remainingSlots) : []
  return [...keptTrusted, ...keptUnverified]
    .sort((a, b) => a.order - b.order)
    .map((entry) => entry.candidate)
}

export function extractFinalReplyDeliverableCandidates(
  replyText: string,
  producedPaths: ReadonlySet<string>,
  workspaceRoots?: readonly string[],
  options?: ExtractFinalReplyDeliverablesOptions
): string[] {
  return extractFinalReplyDeliverableItems(replyText, producedPaths, workspaceRoots, options).map(
    (item) => item.path
  )
}
