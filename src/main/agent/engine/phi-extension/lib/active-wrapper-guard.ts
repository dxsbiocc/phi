import { normalizeToolFamilyAlias } from '../../../packages/capability-matcher'
import { extractBashCommandTerms, extractEnvRequestPackageNames } from './midrun-wrapper-gate'

const WAITING_ON_BACKGROUND_RE =
  /(?:\b(?:waiting(?:\s+for)?|awaiting|in the background|background run|running in the background|once it finishes|when it finishes|will notify)\b|等待|后台(?:运行|执行|任务)|完成后(?:通知|汇报|继续)|通知你)/iu

const EXPLICIT_WRAPPER_ID_RES = [
  /(?:^|[\s'"`(,:])((?:nf-core|local)\/(?:modules|subworkflows|workflows|pipelines)\/[a-z0-9][a-z0-9._/-]*)/giu,
  /(?:^|[\s'"`(,:])(nf-core\/(?!modules\b|subworkflows\b|workflows\b|pipelines\b)[a-z0-9][a-z0-9._-]*)(?![A-Za-z0-9._/-])/giu,
  /(?:^|[\s'"`(,:])((?:module|subworkflow|workflow)-(?:nf-core|local)-[a-z0-9][a-z0-9._-]*)/giu,
  /(?:^|[\s'"`(,:])(module-[a-z0-9][a-z0-9._-]*)/giu
] as const

const OUTDIR_FLAG_RE =
  /(?:--?out(?:_?dir|put(?:_?dir)?)?|\boutdir|\boutput(?:_dir)?)\s*(?:=|:|\s+)\s*['"`]?([^\s'"`,;()]+)['"`]?/giu

const OUTDIR_EN_CLAUSE_RE =
  /\b(?:write|save|store|put|publish|outputs?)\b[^.\n;]{0,40}\b(?:to|into|under|in)\s+['"`]?([./~A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)+)['"`]?/giu

const OUTDIR_ZH_CLAUSE_RE =
  /(?:输出目录|输出路径|输出到|保存至|保存到|写入到?)\s*[：:\s]*['"`]?([./~A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)+)['"`]?/giu

const STANDALONE_TASK_TOKEN_RE =
  /(?:^|[\s'"`(,:;[\]{}])([A-Za-z0-9][A-Za-z0-9._+-]*)(?=$|[\s'"`),:;[\]{}])/gu

const READ_ONLY_BASH_SEGMENT_RE =
  /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:ls|ll|dir|cat|head|tail|wc|stat|file|find|grep|egrep|fgrep|rg|du|df|test|\[|echo|printf|pwd|which|type|true|false)\b/u

const BASH_REDIRECTION_WRITE_RE = /(?:^|[^0-9&])>>?\s*(?!\/dev\/null\b|&\d)/u

const EVAL_WRITE_OP_RE =
  /\b(?:open\s*\([^)]*,\s*['"][^'"]*[wax+]|to_csv|to_parquet|to_excel|to_feather|to_pickle|to_json|savefig|write_text|write_bytes|write\.csv|write\.table|write_tsv|write_csv|ggsave|saveRDS|urlretrieve|makedirs|mkdir)\s*\(|\.(?:write|dump)\s*\(|shutil\.(?:copy|move)/u

export interface ActiveWrapperRunInfo {
  id: string
  task: string
}

export interface ActiveWrapperTargets {
  outDirs: string[]
  toolTerms: string[]
}

export interface ActiveWrapperOverlapInput {
  toolName: string
  args: unknown
  activeWrapperRuns: readonly ActiveWrapperRunInfo[]
  alreadyWarnedRunIds: ReadonlySet<string>
}

export interface OrphanWrapperStopInput {
  text: string
  hasToolCalls: boolean
  awaitingUserOrBackground: boolean
  signalAborted: boolean
  orphanWrapperNoticeSent: boolean
  consecutiveContinuations: number
  totalContinuations: number
  maxConsecutiveContinuations: number
  maxPromptContinuations: number
  activeWrapperRuns: readonly ActiveWrapperRunInfo[]
}

function stringField(record: unknown, key: string): string {
  if (!record || typeof record !== 'object') return ''
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function normalizeDeclaredOutDir(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/^['"`(]+|[`'".,;:!?)]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/$/, '')
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned === '/') return undefined
  if (cleaned.includes('://') || /[$*?<>{}]/.test(cleaned)) return undefined
  if (/^(?:nf-core|local|phi|bioconda)\//i.test(cleaned)) return undefined
  const segments = cleaned.split('/').filter(Boolean)
  if (segments.length < 2) return undefined
  return cleaned.toLowerCase()
}

function normalizeCandidatePath(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/$/, '')
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned === '/') return undefined
  if (cleaned.includes('://')) return undefined
  return cleaned.toLowerCase()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textReferencesOutDir(text: string, outDir: string): boolean {
  const normalizedText = text.replace(/\\/g, '/').toLowerCase()
  const pattern = new RegExp(`(?:^|[\\s'"\`(=:/])${escapeRegExp(outDir)}(?=$|[\\s'"\`),;/])`)
  return pattern.test(normalizedText)
}

function pathWritesIntoOutDir(candidate: string, outDir: string): boolean {
  if (!candidate || !outDir) return false
  if (candidate === outDir || candidate.startsWith(`${outDir}/`)) return true
  if (candidate.startsWith('/') && !outDir.startsWith('/')) {
    return candidate.endsWith(`/${outDir}`) || candidate.includes(`/${outDir}/`)
  }
  if (!candidate.startsWith('/') && outDir.startsWith('/')) {
    const segments = candidate.split('/')
    for (let len = 2; len <= segments.length; len += 1) {
      if (outDir.endsWith(`/${segments.slice(0, len).join('/')}`)) return true
    }
  }
  return false
}

function isWriteCapableBashCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  if (BASH_REDIRECTION_WRITE_RE.test(trimmed)) return true
  const segments = trimmed
    .split(/(?:&&|\|\||;|\||\r?\n)/)
    .map((segment) => segment.trim())
    .filter(Boolean)
  if (segments.length === 0) return false
  return segments.some((segment) => !READ_ONLY_BASH_SEGMENT_RE.test(segment))
}

function collectMultiEditPaths(
  edits: unknown,
  pushField: (obj: Record<string, unknown>, keys: readonly string[]) => void
): void {
  if (!Array.isArray(edits)) return
  for (const edit of edits) {
    if (edit && typeof edit === 'object') {
      pushField(edit as Record<string, unknown>, ['path', 'file_path', 'filePath'])
    }
  }
}

function extractWriteToolTargetPaths(toolName: string, args: unknown): string[] {
  if (!args || typeof args !== 'object') return []
  const record = args as Record<string, unknown>
  const rawPaths: string[] = []
  const pushField = (obj: Record<string, unknown>, keys: readonly string[]): void => {
    for (const key of keys) {
      const value = obj[key]
      if (typeof value === 'string' && value.trim()) rawPaths.push(value)
    }
  }
  if (toolName === 'download_file') {
    pushField(record, [
      'outputPath',
      'output_path',
      'destination',
      'dest',
      'path',
      'file_path',
      'filePath',
      'output'
    ])
  } else {
    pushField(record, ['path', 'file_path', 'filePath'])
    if (toolName === 'multi_edit') collectMultiEditPaths(record.edits, pushField)
  }
  const normalized: string[] = []
  for (const raw of rawPaths) {
    const cleaned = normalizeCandidatePath(raw)
    if (cleaned) normalized.push(cleaned)
  }
  return normalized
}

function addExplicitWrapperTerms(rawId: string, toolTermSet: Set<string>): void {
  toolTermSet.add(rawId)
  const tail = rawId
    .replace(/^(?:nf-core|local)\/(?:modules|subworkflows|workflows|pipelines)\//, '')
    .replace(/^nf-core\//, '')
    .replace(/^(?:module|subworkflow|workflow)-(?:nf-core|local)-/, '')
    .replace(/^module-/, '')
  const primary = tail.split('/')[0]
  if (!primary || primary.length < 3) return
  toolTermSet.add(primary)
  const alias = normalizeToolFamilyAlias(primary)
  if (alias) toolTermSet.add(alias)
  for (const seg of primary.split('-')) {
    const segAlias = normalizeToolFamilyAlias(seg)
    if (segAlias) toolTermSet.add(segAlias)
  }
}

/**
 * Conservatively extract declared output directories and concrete wrapper/tool-family identifiers
 * from an active Wrapper run's delegated task. Never extracts generic English words or broad
 * single-segment directories like `.` or `results`.
 */
export function extractActiveWrapperTargets(run: ActiveWrapperRunInfo): ActiveWrapperTargets {
  const outDirSet = new Set<string>()
  const toolTermSet = new Set<string>()
  const task = typeof run.task === 'string' ? run.task : ''

  for (const re of [OUTDIR_FLAG_RE, OUTDIR_EN_CLAUSE_RE, OUTDIR_ZH_CLAUSE_RE]) {
    re.lastIndex = 0
    for (const match of task.matchAll(re)) {
      const normalized = match[1] ? normalizeDeclaredOutDir(match[1]) : undefined
      if (normalized) outDirSet.add(normalized)
    }
  }

  for (const re of EXPLICIT_WRAPPER_ID_RES) {
    re.lastIndex = 0
    for (const match of task.matchAll(re)) {
      const rawId = match[1]?.replace(/[.,;:!?)]+$/, '').toLowerCase()
      if (rawId) addExplicitWrapperTerms(rawId, toolTermSet)
    }
  }

  STANDALONE_TASK_TOKEN_RE.lastIndex = 0
  for (const match of task.matchAll(STANDALONE_TASK_TOKEN_RE)) {
    const alias = match[1] ? normalizeToolFamilyAlias(match[1]) : undefined
    if (alias) toolTermSet.add(alias)
  }

  return { outDirs: [...outDirSet], toolTerms: [...toolTermSet] }
}

interface ParsedOverlapCall {
  toolName: string
  isWriteFileTool: boolean
  isBashOrEnv: boolean
  writePaths: string[]
  bashCommand: string
  evalCode: string
  bashWrites: boolean
  evalWrites: boolean
  normalizedCallTerms: Set<string>
}

function parseOverlapCall(toolName: string, args: unknown): ParsedOverlapCall | undefined {
  const isWriteFileTool =
    toolName === 'write' ||
    toolName === 'edit' ||
    toolName === 'multi_edit' ||
    toolName === 'download_file'
  const isBash = toolName === 'bash'
  const isEval = toolName === 'eval'
  const isEnvRequest = toolName === 'env_request'
  if (!isWriteFileTool && !isBash && !isEval && !isEnvRequest) return undefined

  const bashCommand = isBash ? stringField(args, 'command') : ''
  const evalCode = isEval ? stringField(args, 'code') || stringField(args, 'source') : ''
  const extractedTerms = isBash
    ? extractBashCommandTerms(bashCommand)
    : isEnvRequest
      ? extractEnvRequestPackageNames(args)
      : []
  const normalizedCallTerms = new Set<string>()
  for (const term of extractedTerms) {
    normalizedCallTerms.add(term)
    const alias = normalizeToolFamilyAlias(term)
    if (alias) normalizedCallTerms.add(alias)
  }
  return {
    toolName,
    isWriteFileTool,
    isBashOrEnv: isBash || isEnvRequest,
    writePaths: isWriteFileTool ? extractWriteToolTargetPaths(toolName, args) : [],
    bashCommand,
    evalCode,
    bashWrites: isBash && isWriteCapableBashCommand(bashCommand),
    evalWrites: isEval && evalCode.trim().length > 0 && EVAL_WRITE_OP_RE.test(evalCode),
    normalizedCallTerms
  }
}

function findOutDirOverlap(
  call: ParsedOverlapCall,
  outDirs: readonly string[]
): string | undefined {
  for (const outDir of outDirs) {
    const fileCollision =
      call.isWriteFileTool &&
      call.writePaths.some((candidate) => pathWritesIntoOutDir(candidate, outDir))
    const bashCollision = call.bashWrites && textReferencesOutDir(call.bashCommand, outDir)
    const evalCollision = call.evalWrites && textReferencesOutDir(call.evalCode, outDir)
    if (fileCollision || bashCollision || evalCollision) return outDir
  }
  return undefined
}

/**
 * One-shot guard preventing the main agent from running the same subtask (same output directory
 * write target or same tool family) in parallel with an active background Wrapper run, while
 * preserving full parallelism for unrelated subtasks.
 */
export function activeWrapperOverlapBlockReason(
  input: ActiveWrapperOverlapInput
): { runId: string; reason: string } | undefined {
  const activeRuns = input.activeWrapperRuns.filter((run) => !input.alreadyWarnedRunIds.has(run.id))
  if (activeRuns.length === 0) return undefined

  const call = parseOverlapCall(input.toolName, input.args)
  if (!call) return undefined

  for (const run of activeRuns) {
    const targets = extractActiveWrapperTargets(run)
    const outDir = findOutDirOverlap(call, targets.outDirs)
    if (outDir) {
      return {
        runId: run.id,
        reason:
          `Phi paused \`${call.toolName}\` because active Wrapper run \`${run.id}\` already owns output target \`${outDir}\`. ` +
          'Do not run the same subtask in parallel with an active Wrapper run: either work on a genuinely independent subtask with different outputs, ' +
          `end your turn to wait for \`${run.id}\` to finish, or call \`agent_stop(id="${run.id}")\` first if switching to a custom script or lighter approach.`
      }
    }

    if (call.isBashOrEnv && call.normalizedCallTerms.size > 0 && targets.toolTerms.length > 0) {
      const matchedTerm = targets.toolTerms.find((term) => call.normalizedCallTerms.has(term))
      if (matchedTerm) {
        return {
          runId: run.id,
          reason:
            `Phi paused \`${call.toolName}\` because active Wrapper run \`${run.id}\` already owns the \`${matchedTerm}\` subtask. ` +
            'Do not run the same tool family/subtask in parallel with an active Wrapper run: either work on a genuinely independent subtask, ' +
            `end your turn to wait for \`${run.id}\` to finish, or call \`agent_stop(id="${run.id}")\` first if switching to a custom script or lighter approach.`
        }
      }
    }
  }

  return undefined
}

/**
 * One-shot stop check when background Wrapper run(s) remain active as the main agent finishes
 * without indicating it is waiting on them, so orphaned compute/disk runs are either stopped or
 * explicitly awaited.
 */
export function inspectOrphanWrapperOnStop(
  input: OrphanWrapperStopInput
): { continue: false } | { continue: true; additionalContext: string } {
  if (
    input.signalAborted ||
    input.hasToolCalls ||
    input.awaitingUserOrBackground ||
    input.orphanWrapperNoticeSent ||
    input.activeWrapperRuns.length === 0 ||
    input.consecutiveContinuations >= input.maxConsecutiveContinuations ||
    input.totalContinuations >= input.maxPromptContinuations
  ) {
    return { continue: false }
  }
  const lower = input.text.toLowerCase()
  const mentionsRunId = input.activeWrapperRuns.some((run) => lower.includes(run.id.toLowerCase()))
  if (mentionsRunId || WAITING_ON_BACKGROUND_RE.test(input.text)) {
    return { continue: false }
  }
  const runIds = input.activeWrapperRuns.map((run) => `\`${run.id}\``).join(', ')
  return {
    continue: true,
    additionalContext:
      '<phi_execution_harness>\n' +
      `Background Wrapper run(s) ${runIds} are still active. ` +
      'If your answer is already complete without needing them, call `agent_stop` to cancel them so they do not keep burning compute/disk; ' +
      'otherwise explicitly tell the user which background run you are waiting for.\n' +
      '</phi_execution_harness>'
  }
}
