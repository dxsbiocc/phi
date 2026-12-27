import {
  MAX_DELIVERABLE_CANDIDATES,
  MAX_DELIVERABLE_PATH_BYTES
} from '../../../shared/presentedFileTypes'
import { isRecord } from '../../../shared/guards'
import { parsePhiAgentResultPayloads } from '../../../shared/phiAgentResult'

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
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/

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
  let start = 0
  while (start <= posixPath.length) {
    const slash = posixPath.indexOf('/', start)
    const end = slash === -1 ? posixPath.length : slash
    const part = posixPath.slice(start, end)
    if (!part || part === '.' || part === '..') return false
    if (EXCLUDED_SEGMENTS.has(part.toLowerCase())) return false
    if (slash === -1) break
    start = slash + 1
  }
  return true
}

const WINDOWS_DRIVE_PREFIX_RE = /^[a-z]:[\\/]/i

interface PreparedWorkspaceRoot {
  readonly root: string
  readonly rootWithSlash: string
  readonly lowerWithSlash: string
}

const workspaceRootsCache = new WeakMap<readonly string[], readonly PreparedWorkspaceRoot[]>()

function prepareWorkspaceRoots(
  workspaceRoots: readonly string[] | undefined
): readonly PreparedWorkspaceRoot[] | undefined {
  if (!workspaceRoots || workspaceRoots.length === 0) return undefined
  const cached = workspaceRootsCache.get(workspaceRoots)
  if (cached) return cached
  const prepared: PreparedWorkspaceRoot[] = []
  for (const rawRoot of workspaceRoots) {
    const root = rawRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    if (!root || root === '/') continue
    prepared.push({
      root,
      rootWithSlash: `${root}/`,
      lowerWithSlash: `${root.toLowerCase()}/`
    })
  }
  workspaceRootsCache.set(workspaceRoots, prepared)
  return prepared
}

function decodeUriPathToPosix(trimmed: string): string | undefined {
  if (trimmed.indexOf('://') === -1) return undefined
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

function relativizeWithinPreparedRoots(
  absolutePosixPath: string,
  preparedRoots: readonly PreparedWorkspaceRoot[] | undefined
): string | undefined {
  if (!preparedRoots || preparedRoots.length === 0) return undefined
  const isWinPath = WINDOWS_DRIVE_PREFIX_RE.test(absolutePosixPath)
  const comparablePath = isWinPath ? absolutePosixPath.toLowerCase() : absolutePosixPath
  let bestRelative: string | undefined
  for (const entry of preparedRoots) {
    const prefix = isWinPath ? entry.lowerWithSlash : entry.rootWithSlash
    if (comparablePath.startsWith(prefix)) {
      const candidate = absolutePosixPath.slice(entry.root.length + 1)
      if (bestRelative === undefined || candidate.length < bestRelative.length) {
        bestRelative = candidate
      }
    }
  }
  return bestRelative
}

function normalizePosixCandidateWithRoots(
  unwrapped: string,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): string | undefined {
  const withoutAnchor =
    unwrapped.indexOf('#') !== -1 || unwrapped.indexOf(':') !== -1
      ? unwrapped.replace(LINE_ANCHOR_SUFFIX_RE, '')
      : unwrapped
  const withSlashes =
    withoutAnchor.indexOf('\\') !== -1 ? withoutAnchor.replace(/\\/g, '/') : withoutAnchor
  const posixPath = withSlashes.startsWith('./') ? withSlashes.slice(2) : withSlashes
  if (!posixPath || posixPath.startsWith('~/') || posixPath.endsWith('/')) return undefined
  const isAbs = posixPath.startsWith('/') || WINDOWS_DRIVE_PREFIX_RE.test(posixPath)
  const relative = isAbs ? relativizeWithinPreparedRoots(posixPath, preparedRoots) : posixPath
  if (!relative || Buffer.byteLength(relative) > MAX_DELIVERABLE_PATH_BYTES) return undefined
  return hasAllowedRelativeSegments(relative) ? relative : undefined
}

function normalizeCandidatePathWithPreparedRoots(
  raw: string,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): string | undefined {
  const trimmed = raw.trim().replace(/^['"`(]+|['"`),.;:]+$/g, '')
  if (!trimmed || trimmed.includes('PHI_AUDIT_SCRATCH_DIR')) return undefined
  if (Buffer.byteLength(trimmed) > MAX_DELIVERABLE_PATH_BYTES * 2) return undefined
  const decodedUriPath = decodeUriPathToPosix(trimmed)
  if (
    !decodedUriPath &&
    (trimmed.indexOf(':') !== -1 || trimmed.charCodeAt(0) === 35) &&
    !WINDOWS_DRIVE_PREFIX_RE.test(trimmed) &&
    /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(trimmed)
  ) {
    return undefined
  }
  return normalizePosixCandidateWithRoots(decodedUriPath ?? trimmed, preparedRoots)
}

export function normalizeCandidatePath(
  raw: string,
  workspaceRoots?: readonly string[]
): string | undefined {
  return normalizeCandidatePathWithPreparedRoots(raw, prepareWorkspaceRoots(workspaceRoots))
}

function hasDeliverableExtension(path: string): boolean {
  const dot = path.lastIndexOf('.')
  if (dot <= path.lastIndexOf('/')) return false
  return DELIVERABLE_EXTENSIONS.has(path.slice(dot).toLowerCase())
}

function addNormalizedPath(
  ledger: Set<string>,
  value: unknown,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): void {
  if (typeof value !== 'string') return
  const normalized = normalizeCandidatePathWithPreparedRoots(value, preparedRoots)
  if (normalized) ledger.add(normalized)
}

function extractPathsFromRecord(
  record: Record<string, unknown>,
  ledger: Set<string>,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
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
    addNormalizedPath(ledger, record[key], preparedRoots)
  }
}

function addEvidenceArrayItems(
  items: readonly unknown[],
  ledger: Set<string>,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): void {
  for (const item of items) {
    if (typeof item === 'string') addNormalizedPath(ledger, item, preparedRoots)
    else if (isRecord(item)) extractPathsFromRecord(item, ledger, preparedRoots)
  }
}

function extractStructuredEvidencePaths(
  value: unknown,
  ledger: Set<string>,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): void {
  if (!isRecord(value)) return
  for (const key of ['evidence', 'artifacts', 'deliverables', 'files', 'outputs']) {
    const field = value[key]
    if (Array.isArray(field)) addEvidenceArrayItems(field, ledger, preparedRoots)
  }
  if (isRecord(value.research)) {
    extractStructuredEvidencePaths(value.research, ledger, preparedRoots)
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
  const preparedRoots = prepareWorkspaceRoots(workspaceRoots)
  if (isWriteLikeTool(toolName) && isRecord(args)) {
    extractPathsFromRecord(args, ledger, preparedRoots)
    if (isRecord(args.args)) extractPathsFromRecord(args.args, ledger, preparedRoots)
  }
  for (const payload of parsePhiAgentResultPayloads(outputText)) {
    extractStructuredEvidencePaths(payload, ledger, preparedRoots)
  }
}

interface ExtractedMention {
  path: string
  description?: string
  inDeliverablesSection: boolean
}

function cleanTrailingDescription(raw: string): string | undefined {
  if (!raw) return undefined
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
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): string | undefined {
  const rawCandidate = tokenMatch[2] ?? tokenMatch[3] ?? tokenMatch[4]
  if (!rawCandidate) return undefined
  if (tokenMatch[4] && tokenMatch.index > 0) {
    const prevChar = scanTarget[tokenMatch.index - 1]
    if (!/[\s([{"'：:，,;；*|—–\p{Script=Han}]/u.test(prevChar)) return undefined
  }
  const normalized = normalizeCandidatePathWithPreparedRoots(rawCandidate, preparedRoots)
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

function lineMayContainPathToken(line: string): boolean {
  return line.indexOf('.') !== -1 || line.indexOf('`') !== -1 || line.indexOf('](') !== -1
}

function scanMentionsOnLine(
  rawLine: string,
  inDeliverablesSection: boolean,
  mentions: ExtractedMention[],
  byKey: Map<string, number>,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): void {
  if (!lineMayContainPathToken(rawLine)) return
  const listMatch = LIST_ITEM_PREFIX_RE.exec(rawLine)
  const scanTarget = listMatch ? listMatch[1] : rawLine
  LINE_TOKEN_RE.lastIndex = 0
  let tokenMatch: RegExpExecArray | null
  let tokenCountOnLine = 0
  let firstEndOffset = 0
  let firstKeyOnLine: string | undefined

  while ((tokenMatch = LINE_TOKEN_RE.exec(scanTarget)) !== null) {
    const normalized = candidateFromLineToken(scanTarget, tokenMatch, preparedRoots)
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

function advanceFenceState(
  rawLine: string,
  fenceChar: string,
  fenceLen: number
): { fenceChar: string; fenceLen: number; skipLine: boolean } {
  if (!fenceChar) {
    if (rawLine.indexOf('```') === -1 && rawLine.indexOf('~~~') === -1) {
      return { fenceChar: '', fenceLen: 0, skipLine: false }
    }
    const open = FENCE_LINE_RE.exec(rawLine)
    if (open && (open[1][0] !== '`' || !open[2].includes('`'))) {
      return { fenceChar: open[1][0], fenceLen: open[1].length, skipLine: true }
    }
    return { fenceChar: '', fenceLen: 0, skipLine: false }
  }
  if (rawLine.indexOf(fenceChar) !== -1) {
    const close = FENCE_LINE_RE.exec(rawLine)
    if (close && close[1][0] === fenceChar && close[1].length >= fenceLen && !close[2].trim()) {
      return { fenceChar: '', fenceLen: 0, skipLine: true }
    }
  }
  return { fenceChar, fenceLen, skipLine: true }
}

function processProseLine(
  rawLine: string,
  inDeliverablesSection: boolean,
  mentions: ExtractedMention[],
  byKey: Map<string, number>,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): boolean {
  const trimmed = rawLine.trim()
  if (!trimmed) return inDeliverablesSection
  if (trimmed.length <= 80 && DELIVERABLES_SECTION_HEADING_RE.test(trimmed)) {
    return true
  }
  const hasColon = rawLine.indexOf(':') !== -1 || rawLine.indexOf('：') !== -1
  const inlineDeliverableLine = hasColon && INLINE_DELIVERABLES_LABEL_RE.test(rawLine)
  let nextSectionState = inDeliverablesSection
  if (
    !inlineDeliverableLine &&
    inDeliverablesSection &&
    (trimmed.charCodeAt(0) === 35 || trimmed.startsWith('**')) &&
    OTHER_SECTION_HEADING_RE.test(trimmed)
  ) {
    nextSectionState = false
  }
  scanMentionsOnLine(
    rawLine,
    nextSectionState || inlineDeliverableLine,
    mentions,
    byKey,
    preparedRoots
  )
  return nextSectionState
}

function extractOrderedMentions(
  replyText: string,
  preparedRoots?: readonly PreparedWorkspaceRoot[]
): ExtractedMention[] {
  const mentions: ExtractedMention[] = []
  const byKey = new Map<string, number>()
  let inDeliverablesSection = false
  let fenceChar = ''
  let fenceLen = 0
  let lineStart = 0
  const len = replyText.length

  while (lineStart <= len) {
    const nl = replyText.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? len : nl
    const rawLine =
      lineEnd > lineStart && replyText.charCodeAt(lineEnd - 1) === 13
        ? replyText.slice(lineStart, lineEnd - 1)
        : replyText.slice(lineStart, lineEnd)

    const fence = advanceFenceState(rawLine, fenceChar, fenceLen)
    fenceChar = fence.fenceChar
    fenceLen = fence.fenceLen
    if (!fence.skipLine) {
      inDeliverablesSection = processProseLine(
        rawLine,
        inDeliverablesSection,
        mentions,
        byKey,
        preparedRoots
      )
    }
    if (nl === -1) break
    lineStart = nl + 1
  }
  return mentions
}

interface ProducedPathIndex {
  readonly exactByLower: ReadonlyMap<string, string>
  readonly uniqueSuffixByLower: ReadonlyMap<string, string | null>
}

interface CachedProducedPathIndex {
  readonly size: number
  readonly first: string | undefined
  readonly last: string | undefined
  readonly index: ProducedPathIndex
}

const producedPathIndexCache = new WeakMap<ReadonlySet<string>, CachedProducedPathIndex>()

function buildProducedPathIndex(producedPaths: ReadonlySet<string>): CachedProducedPathIndex {
  const exactByLower = new Map<string, string>()
  const uniqueSuffixByLower = new Map<string, string | null>()
  let first: string | undefined
  let last: string | undefined

  for (const candidate of producedPaths) {
    if (first === undefined) first = candidate
    last = candidate
    const lower = candidate.toLowerCase()
    if (!exactByLower.has(lower)) {
      exactByLower.set(lower, candidate)
    }
    let slash = lower.indexOf('/')
    while (slash !== -1) {
      const suffix = lower.slice(slash + 1)
      if (suffix) {
        if (!uniqueSuffixByLower.has(suffix)) {
          uniqueSuffixByLower.set(suffix, candidate)
        } else if (uniqueSuffixByLower.get(suffix) !== candidate) {
          uniqueSuffixByLower.set(suffix, null)
        }
      }
      slash = lower.indexOf('/', slash + 1)
    }
  }

  return {
    size: producedPaths.size,
    first,
    last,
    index: { exactByLower, uniqueSuffixByLower }
  }
}

function getProducedPathIndex(producedPaths: ReadonlySet<string>): ProducedPathIndex {
  const cached = producedPathIndexCache.get(producedPaths)
  if (
    cached &&
    cached.size === producedPaths.size &&
    (cached.first === undefined || producedPaths.has(cached.first)) &&
    (cached.last === undefined || producedPaths.has(cached.last))
  ) {
    return cached.index
  }
  const built = buildProducedPathIndex(producedPaths)
  producedPathIndexCache.set(producedPaths, built)
  return built.index
}

function resolveUniqueProducedPathIndexed(
  mention: string,
  index: ProducedPathIndex
): string | undefined {
  const mentionLower = mention.toLowerCase()
  const exact = index.exactByLower.get(mentionLower)
  if (exact !== undefined) return exact
  return index.uniqueSuffixByLower.get(mentionLower) ?? undefined
}

export function resolveExplicitDeliverablePath(
  rawPath: string,
  producedPaths: ReadonlySet<string>,
  workspaceRoots?: readonly string[]
): string | undefined {
  const normalized = normalizeCandidatePath(rawPath, workspaceRoots)
  if (!normalized) return undefined
  if (producedPaths.size === 0) return normalized
  return (
    resolveUniqueProducedPathIndexed(normalized, getProducedPathIndex(producedPaths)) ?? normalized
  )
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
  producedIndex: ProducedPathIndex | undefined,
  includeUnverified: boolean
): {
  trusted: Array<{ order: number; candidate: FinalDeliverableCandidate }>
  unverified: Array<{ order: number; candidate: FinalDeliverableCandidate }>
} {
  const trusted: Array<{ order: number; candidate: FinalDeliverableCandidate }> = []
  const unverified: Array<{ order: number; candidate: FinalDeliverableCandidate }> = []
  const seen = new Set<string>()

  for (let order = 0; order < mentions.length; order += 1) {
    const mention = mentions[order]
    const matchedInLedger = producedIndex
      ? resolveUniqueProducedPathIndexed(mention.path, producedIndex)
      : undefined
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
  const preparedRoots = prepareWorkspaceRoots(workspaceRoots)
  const mentions = extractOrderedMentions(replyText, preparedRoots)
  if (mentions.length === 0) return []
  const hasExplicitDeliverablesSection = mentions.some((mention) => mention.inDeliverablesSection)
  const includeUnverified =
    options?.includeUnverifiedMentions === true && !hasExplicitDeliverablesSection
  const producedIndex = producedPaths.size > 0 ? getProducedPathIndex(producedPaths) : undefined
  const { trusted, unverified } = partitionDeliverableCandidates(
    mentions,
    producedIndex,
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
