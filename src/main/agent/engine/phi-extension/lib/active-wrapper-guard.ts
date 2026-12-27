import { escapeRegExp } from '../../../../../shared/textEscaping'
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
  /(?:--?(?:out(?:[_-]?dir|put(?:[_-]?dir)?)?|dest(?:[_-]?dir|ination)?)|\boutdir|\boutput(?:[_-]dir)?|\btarget[_-]dir)\s*(?:=|:|\s+)\s*['"`]?([^\s'"`,;()]+)['"`]?/giu

const WRITE_ACTION_VERBS =
  'write|writing|save|saving|store|storing|put|putting|publish|publishing|outputs?|' +
  'download(?:ing)?|redownload(?:ing)?|re-download(?:ing)?|fetch(?:ing)?|prefetch(?:ing)?|' +
  'extract(?:ing)?|decompress(?:ing)?|unpack(?:ing)?|generate|generating|create|creating|' +
  'produce|producing|export(?:ing)?|place|placing|stage|staging|sync(?:ing)?|' +
  'populate|populating|materialize|materializing|dump(?:ing)?|copy(?:ing)?|move|moving|' +
  'render(?:ing)?|emit(?:ting)?|record(?:ing)?|update|updating|repair(?:ing)?'

const OUTDIR_EN_DEST_RE = new RegExp(
  `\\b(?:${WRITE_ACTION_VERBS})\\b(?:(?!\\.(?:\\s|$))[^\\n;,]){0,100}?\\b(?:to|into|under)\\s+['"\`]?([./~A-Za-z0-9_-]+(?:\\/[A-Za-z0-9._-]+)+)['"\`]?`,
  'giu'
)

const OUTDIR_EN_IN_AT_RE = new RegExp(
  `\\b(?:${WRITE_ACTION_VERBS})\\b((?:(?!\\.(?:\\s|$))[^\\n;,]){0,60}?)\\b(?:in|at)\\s+['"\`]?([./~A-Za-z0-9_-]+(?:\\/[A-Za-z0-9._-]+)+)['"\`]?`,
  'giu'
)

const IN_AT_SOURCE_BRIDGE_RE =
  /\b(?:from|of|for|about|on|using|with|based\s+on|against|listed|specified|defined|described|found|located|referenced|mentioned|present|stored)\b/iu

const OUTDIR_EN_DIRECT_RE =
  /\b(?:write|overwrite|rewrite|create|update|modify|edit|populate|fill|download|fetch|prefetch|redownload|re-download|repair|fix|resume|decompress|extract|delete|remove|clean(?:\s+up)?|replace|regenerate|rebuild)\b\s+(?:(?:the|all|any|missing|truncated|incomplete|remaining|target|output)\s+){0,3}['"`]?([./~A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)+)['"`]?/giu

const OUTDIR_ZH_CLAUSE_RE =
  /(?:输出目录|输出路径|目标目录|保存目录|下载目录|输出到|输出至|保存至|保存到|写入到?|下载到|下载至|拉取到|解压到|导出到|生成到|存放到|放到|更新到)\s*[：:\s]*['"`]?([./~A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)+)['"`]?/giu

const NEGATION_TOKEN_RE =
  /\b(?:do\s+not|don't|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|never|avoid|without|not\s+to|no\s+longer)\b|(?:不要|切勿|禁止|不得|勿|别|不能|不可)/giu

const POSITIVE_CONTRAST_RE = /\b(?:only|instead|rather|but)\b|(?:而是|改为|改而|只需|只)/giu

const WRITABLE_TASK_INTENT_RE =
  /(?:\b(?:download(?:ing)?|redownload(?:ing)?|re-download(?:ing)?|fetch(?:ing)?|prefetch(?:ing)?|write|writing|overwrite|overwriting|create|creating|generate|generating|produce|producing|save|saving|store|storing|populate|populating|materialize|materializing|repair(?:ing)?|fix(?:ing)?|resume|resuming|decompress(?:ing)?|extract(?:ing)?|unpack(?:ing)?|convert(?:ing)?|stage|staging|sync(?:ing)?|update|updating|rebuild(?:ing)?|regenerate|regenerating|build(?:ing)?)\b|\b(?:bring|get|make|ensure|keep)\b[^.\n;]{0,60}\b(?:complete|dense-complete|downloaded|present|intact|ready|valid|populated|materialized|up\s+to\s+date|status)\b|(?:下载|续传|拉取|补齐|补全|写入|保存|生成|创建|更新|修复|恢复|解压|导出|构建|转换|覆盖|整理到|确保[^。\n；]{0,20}(?:完整|下载完成|齐全|就绪)))/iu

const CLAUSE_CUE_RE =
  /(?<neg>(?:\b(?:do\s+not|don't|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|never|avoid|without|not\s+to|no\s+longer)\b|(?:不要|切勿|禁止|不得|勿|别|不能|不可))(?:\s+[a-z_-]+){0,2})|(?<write>\b(?:download(?:ing)?|redownload(?:ing)?|re-download(?:ing)?|fetch(?:ing)?|prefetch(?:ing)?|write|writing|overwrite|overwriting|create|creating|generate|generating|produce|producing|save|saving|store|storing|populate|populating|materialize|materializing|repair(?:ing)?|fix(?:ing)?|resume|resuming|decompress(?:ing)?|extract(?:ing)?|unpack(?:ing)?|stage|staging|sync(?:ing)?|update|updating|outputs?|targets?)\b|(?:下载|续传|拉取|补齐|补全|写入|保存|生成|创建|更新|修复|恢复|解压|导出|输出|目标))|(?<read>\b(?:read-?only|read(?:ing)?|load(?:ing)?|inspect(?:ing)?|check(?:ing)?|verify(?:ing)?|parse|parsing|scan(?:ning)?|open(?:ing)?|view(?:ing)?|compare(?:\s+against)?|refer(?:ence)?s?|using|use|from|inputs?|sources?|metadata|based\s+on|given|existing|against|on|run(?:ning)?|execute|executing|invoke|invoking|call(?:ing)?|listed|specified|defined|described|found|located|referenced|mentioned|ignore|skip)\b|(?:只读|读取|查看|检查|参考|输入|来源|基于|对比|忽略|跳过))/giu

const URL_MASK_RE = /\b(?:https?|ftp|ftps|sftp|s3|gs|ssh|file|xd):\/\/[^\s'"`)\]]+/giu

const CONCRETE_PATH_TOKEN_RE =
  /(?:^|[\s'"`(,;[\]{}:=])([./~A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+){2,})(?=$|[\s'"`),;\]}])/gu

const FILE_EXT_RE =
  /\.(?:(?:fastq|fq|fasta|fa|fna|faa|tar|vcf|bcf|bed|gtf|gff3?|tsv|csv|txt|json|jsonl|ndjson|log|mtx)\.(?:gz|bz2|xz|zst|bgz)|fastq|fq|fasta|fa|fna|faa|bam|sam|cram|bai|csi|sra|vcf|bcf|bed|bigwig|bw|gtf|gff3?|h5|h5ad|hdf5|loom|rds|rda|rdata|csv|tsv|txt|md|json|jsonl|yaml|yml|toml|ini|cfg|conf|xml|html|htm|pdf|png|jpg|jpeg|svg|tiff?|eps|py|r|sh|bash|zsh|pl|js|ts|ipynb|rmd|qmd|log|out|err|zip|tar|gz|bz2|xz|zst|tgz|parquet|feather|arrow|pkl|pickle|xlsx|xls|db|sqlite|sqlite3|mtx|barcodes|features|genes|index|idx|stats|flagstat|counts|matrix|summary|manifest|status|lock|tmp|part|partial)$/iu

const STANDALONE_TASK_TOKEN_RE =
  /(?:^|[\s'"`(,:;[\]{}])([A-Za-z0-9][A-Za-z0-9._+-]*)(?=$|[\s'"`),:;[\]{}])/gu

const READ_ONLY_BASH_SEGMENT_RE =
  /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:ls|ll|dir|cat|zcat|gzcat|bzcat|xzcat|head|tail|wc|stat|file|find|grep|egrep|fgrep|rg|zgrep|du|df|test|\[\[?|echo|printf|pwd|which|type|true|false|pgrep|ps|realpath|readlink|dirname|basename|md5sum|sha256sum|shasum|cksum|sort|uniq|cut|tr|tree|id|whoami|uname|date|env|printenv)\b/u

const MUTATING_FIND_SEGMENT_RE =
  /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?find\b.*\s-(?:delete|exec|execdir|ok|okdir)\b/u

const BASH_REDIRECTION_WRITE_RE = /(?:^|[^0-9&])>>?\s*(?!\/dev\/null\b|&\d)/u

const EVAL_WRITE_OP_RE =
  /\b(?:open\s*\([^)]*,\s*(?:mode\s*=\s*)?['"][^'"]*[wax+]|to_csv|to_parquet|to_excel|to_feather|to_pickle|to_json|savefig|write_text|write_bytes|write\.csv|write\.table|write_tsv|write_csv|ggsave|saveRDS|urlretrieve|download\.file|makedirs|mkdir|remove|unlink|rename|replace|rmtree|file\.remove)\s*\(|\.(?:write|dump)\s*\(|shutil\.(?:copy|copy2|copyfile|copytree|move|rmtree)|subprocess\.(?:run|Popen|check_call|call)\s*\(|os\.system\s*\(/u

export interface ActiveWrapperRunInfo {
  id: string
  task: string
  agentName?: string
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

function isWrapperRun(run: ActiveWrapperRunInfo): boolean {
  return (run.agentName ?? 'Wrapper') === 'Wrapper'
}

export function cleanRawPath(raw: string, stripTrailingPunctuation: boolean): string | undefined {
  const edge = stripTrailingPunctuation ? /^['"`(]+|[`'".,;:!?)]+$/g : /^['"`]+|['"`]+$/g
  const cleaned = raw
    .trim()
    .replace(edge, '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/$/, '')
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned === '/') return undefined
  if (cleaned.includes('://')) return undefined
  return cleaned.toLowerCase()
}

export function normalizeDeclaredOutDir(raw: string): string | undefined {
  const cleaned = cleanRawPath(raw, true)
  if (!cleaned || /[$*?<>{}]/.test(cleaned)) return undefined
  if (/^(?:nf-core|local|phi|bioconda)\//.test(cleaned) || /^\/dev(?:\/|$)/.test(cleaned)) {
    return undefined
  }
  return cleaned.split('/').filter(Boolean).length >= 2 ? cleaned : undefined
}

export function parentDirOfNormalized(normalizedPath: string): string | undefined {
  const leadingSlash = normalizedPath.startsWith('/') ? '/' : ''
  const segments = normalizedPath.split('/').filter(Boolean)
  return segments.length >= 3 ? `${leadingSlash}${segments.slice(0, -1).join('/')}` : undefined
}

export function resolveDeclaredWriteTarget(
  raw: string,
  allowExactTwoSegmentFile: boolean
): string | undefined {
  const normalized = normalizeDeclaredOutDir(raw)
  if (!normalized) return undefined
  const lastSegment = normalized.split('/').filter(Boolean).at(-1)
  if (lastSegment && FILE_EXT_RE.test(lastSegment)) {
    return parentDirOfNormalized(normalized) ?? (allowExactTwoSegmentFile ? normalized : undefined)
  }
  return normalized
}

function isNegatedPrefix(prefix: string): boolean {
  const clause = prefix.split(/[.;!?\n,，。；]/).at(-1) ?? prefix
  let lastNegEnd = -1
  NEGATION_TOKEN_RE.lastIndex = 0
  for (const match of clause.matchAll(NEGATION_TOKEN_RE)) {
    lastNegEnd = (match.index ?? 0) + match[0].length
  }
  if (lastNegEnd < 0) return false
  const afterNeg = clause.slice(lastNegEnd)
  POSITIVE_CONTRAST_RE.lastIndex = 0
  return !POSITIVE_CONTRAST_RE.test(afterNeg)
}

function stripNegatedSpans(text: string): string {
  const kept: string[] = []
  for (const clause of text.split(/[.;!?\n()（）,，。；]/)) {
    NEGATION_TOKEN_RE.lastIndex = 0
    const negMatch = NEGATION_TOKEN_RE.exec(clause)
    if (!negMatch) {
      kept.push(clause)
      continue
    }
    const beforeNeg = clause.slice(0, negMatch.index)
    const afterNeg = clause.slice(negMatch.index + negMatch[0].length)
    POSITIVE_CONTRAST_RE.lastIndex = 0
    const contrastMatch = POSITIVE_CONTRAST_RE.exec(afterNeg)
    if (beforeNeg.trim()) kept.push(beforeNeg)
    if (contrastMatch) kept.push(afterNeg.slice(contrastMatch.index + contrastMatch[0].length))
  }
  return kept.join('\n')
}

type ClauseCue = 'neg' | 'write' | 'read'

function lastClauseCue(prefix: string): ClauseCue | undefined {
  let last: ClauseCue | undefined
  CLAUSE_CUE_RE.lastIndex = 0
  for (const match of prefix.matchAll(CLAUSE_CUE_RE)) {
    const groups = match.groups as { neg?: string; write?: string; read?: string } | undefined
    if (groups?.neg) last = 'neg'
    else if (groups?.write) {
      last = isNegatedPrefix(prefix.slice(0, match.index ?? 0)) ? 'neg' : 'write'
    } else if (groups?.read) last = 'read'
  }
  return last
}

function collectClauseFileParentDirs(
  clause: string,
  sectionCue: ClauseCue | 'neutral',
  out: Set<string>
): void {
  CONCRETE_PATH_TOKEN_RE.lastIndex = 0
  for (const match of clause.matchAll(CONCRETE_PATH_TOKEN_RE)) {
    const rawPath = match[1]
    const normalized = rawPath ? normalizeDeclaredOutDir(rawPath) : undefined
    if (!normalized) continue
    const lastSegment = normalized.split('/').filter(Boolean).at(-1)
    if (!lastSegment || !FILE_EXT_RE.test(lastSegment)) continue
    const parentDir = parentDirOfNormalized(normalized)
    if (!parentDir) continue
    const pathStart = (match.index ?? 0) + match[0].length - rawPath.length
    const prefix = clause.slice(0, Math.max(0, pathStart))
    if (isNegatedPrefix(prefix)) continue
    const cue = lastClauseCue(prefix) ?? sectionCue
    if (cue !== 'neg' && cue !== 'read') out.add(parentDir)
  }
}

function promoteSharedSiblingParents(fileParentDirs: ReadonlySet<string>): string[] {
  const childrenByParent = new Map<string, Set<string>>()
  for (const dir of fileParentDirs) {
    const sharedParent = parentDirOfNormalized(dir)
    if (!sharedParent) continue
    const children = childrenByParent.get(sharedParent) ?? new Set<string>()
    children.add(dir)
    childrenByParent.set(sharedParent, children)
  }
  return [...childrenByParent.entries()]
    .filter(([, children]) => children.size >= 2)
    .map(([sharedParent]) => sharedParent)
}

function extractConcreteFileListOutDirs(task: string): string[] {
  if (!WRITABLE_TASK_INTENT_RE.test(stripNegatedSpans(task))) return []
  const fileParentDirs = new Set<string>()
  let sectionCue: ClauseCue | 'neutral' = 'neutral'

  for (const rawLine of task.split(/\r?\n/)) {
    const maskedLine = rawLine.replace(URL_MASK_RE, ' ')
    const trimmed = maskedLine.trim()
    if (!trimmed) {
      sectionCue = 'neutral'
      continue
    }
    const isHeadingLine =
      /^#+\s/.test(trimmed) || (/[:：]\s*$/.test(trimmed) && !CONCRETE_PATH_TOKEN_RE.test(trimmed))
    CONCRETE_PATH_TOKEN_RE.lastIndex = 0
    if (isHeadingLine) {
      sectionCue = lastClauseCue(trimmed) ?? 'neutral'
      continue
    }
    for (const clause of maskedLine.split(/(?:[.!?。！？](?=\s|$)|[;；()（）])/u)) {
      collectClauseFileParentDirs(clause, sectionCue, fileParentDirs)
    }
  }

  return [...promoteSharedSiblingParents(fileParentDirs), ...fileParentDirs]
}

const MAX_OUTDIR_REGEX_CACHE = 256
const outDirReferenceRegexCache = new Map<string, RegExp>()

function getOutDirReferenceRegex(outDir: string): RegExp {
  let cached = outDirReferenceRegexCache.get(outDir)
  if (!cached) {
    if (outDirReferenceRegexCache.size >= MAX_OUTDIR_REGEX_CACHE) {
      outDirReferenceRegexCache.clear()
    }
    cached = new RegExp(
      `(?:^|[\\s'"\`(=:/,><\\[{;])${escapeRegExp(outDir)}(?=$|[\\s'"\`),;/:&|\\]}])`
    )
    outDirReferenceRegexCache.set(outDir, cached)
  }
  return cached
}

function normalizeOutDirLookupText(text: string): string {
  return (text.includes('\\') ? text.replace(/\\/g, '/') : text).toLowerCase()
}

function normalizedTextReferencesOutDir(normalizedText: string, outDir: string): boolean {
  if (!normalizedText || !outDir || !normalizedText.includes(outDir)) return false
  return getOutDirReferenceRegex(outDir).test(normalizedText)
}

export function textReferencesOutDir(text: string, outDir: string): boolean {
  if (!text || !outDir) return false
  return normalizedTextReferencesOutDir(normalizeOutDirLookupText(text), outDir)
}

export function pathWritesIntoOutDir(candidate: string, outDir: string): boolean {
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

function stripQuotedText(command: string): string {
  if (!command.includes("'") && !command.includes('"')) return command
  return command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""')
}

const MAX_WRITE_CAPABLE_CACHE = 256
let hotWriteCapableCache = new Map<string, boolean>()
let warmWriteCapableCache = new Map<string, boolean>()

export function isWriteCapableBashCommand(command: string): boolean {
  const cacheable = command.length <= 4096
  if (cacheable) {
    const hot = hotWriteCapableCache.get(command)
    if (hot !== undefined) return hot
    const warm = warmWriteCapableCache.get(command)
    if (warm !== undefined) {
      if (hotWriteCapableCache.size >= MAX_WRITE_CAPABLE_CACHE) {
        warmWriteCapableCache = hotWriteCapableCache
        hotWriteCapableCache = new Map()
      }
      hotWriteCapableCache.set(command, warm)
      return warm
    }
  }

  const trimmed = command.trim()
  let result = false
  if (trimmed) {
    const unquoted = stripQuotedText(trimmed)
    if (BASH_REDIRECTION_WRITE_RE.test(unquoted)) {
      result = true
    } else {
      const segments = unquoted
        .split(/(?:&&|\|\||;|\||\r?\n)/)
        .map((segment) => segment.trim())
        .filter(Boolean)
      result =
        segments.length > 0 &&
        segments.some(
          (segment) =>
            MUTATING_FIND_SEGMENT_RE.test(segment) || !READ_ONLY_BASH_SEGMENT_RE.test(segment)
        )
    }
  }

  if (cacheable) {
    if (hotWriteCapableCache.size >= MAX_WRITE_CAPABLE_CACHE) {
      warmWriteCapableCache = hotWriteCapableCache
      hotWriteCapableCache = new Map()
    }
    hotWriteCapableCache.set(command, result)
  }
  return result
}

const WRITE_PATH_KEYS = ['path', 'file_path', 'filePath', 'rename', 'move', 'target'] as const
const DOWNLOAD_PATH_KEYS =
  'outputPath output_path destination dest path file_path filePath output'.split(' ')

function collectMultiEditPaths(
  edits: unknown,
  pushField: (obj: Record<string, unknown>, keys: readonly string[]) => void
): void {
  if (!Array.isArray(edits)) return
  for (const edit of edits) {
    if (edit && typeof edit === 'object') {
      pushField(edit as Record<string, unknown>, WRITE_PATH_KEYS)
    }
  }
}

export function extractWriteToolTargetPaths(toolName: string, args: unknown): string[] {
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
    pushField(record, DOWNLOAD_PATH_KEYS)
  } else {
    pushField(record, WRITE_PATH_KEYS)
    if (toolName === 'edit' || toolName === 'multi_edit' || toolName === 'ast_edit') {
      collectMultiEditPaths(record.edits, pushField)
    }
  }
  const normalized: string[] = []
  for (const raw of rawPaths) {
    const cleaned = cleanRawPath(raw, false)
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

function collectExplicitClauseOutDirs(maskedTask: string, outDirSet: Set<string>): void {
  for (const re of [OUTDIR_FLAG_RE, OUTDIR_EN_DEST_RE, OUTDIR_EN_DIRECT_RE, OUTDIR_ZH_CLAUSE_RE]) {
    re.lastIndex = 0
    for (const match of maskedTask.matchAll(re)) {
      if (isNegatedPrefix(maskedTask.slice(0, match.index ?? 0))) continue
      const resolved = match[1] ? resolveDeclaredWriteTarget(match[1], true) : undefined
      if (resolved) outDirSet.add(resolved)
    }
  }

  OUTDIR_EN_IN_AT_RE.lastIndex = 0
  for (const match of maskedTask.matchAll(OUTDIR_EN_IN_AT_RE)) {
    const prefix = maskedTask.slice(0, match.index ?? 0)
    if (isNegatedPrefix(prefix) || IN_AT_SOURCE_BRIDGE_RE.test(match[1] ?? '')) continue
    const resolved = match[2] ? resolveDeclaredWriteTarget(match[2], true) : undefined
    if (resolved) outDirSet.add(resolved)
  }
}

function collectTaskToolTerms(task: string, toolTermSet: Set<string>): void {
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
}

function canonicalizeWrapperId(rawId: string): string {
  const cleaned = rawId.replace(/[.,;:!?)]+$/, '').toLowerCase()
  const pkg = cleaned.match(/^(module|subworkflow|workflow)-(nf-core|local)-(.+)$/)
  if (pkg) return `${pkg[2]}/${pkg[1]}s/${pkg[3].replace(/[/_]+/g, '-')}`
  const path = cleaned.match(/^(nf-core|local)\/(modules|subworkflows|workflows|pipelines)\/(.+)$/)
  return path ? `${path[1]}/${path[2]}/${path[3].replace(/[/_]+/g, '-')}` : cleaned
}

export function extractExplicitWrapperIds(task: string): string[] {
  const ids = new Set<string>()
  const text = typeof task === 'string' ? task : ''
  const marker = '\nDelegated task:\n'
  const idx = text.indexOf(marker)
  const body = idx >= 0 ? text.slice(idx + marker.length) : text
  for (const re of EXPLICIT_WRAPPER_ID_RES) {
    re.lastIndex = 0
    for (const match of body.matchAll(re)) {
      const id = match[1] ? canonicalizeWrapperId(match[1]) : ''
      if (id) ids.add(id)
    }
  }
  return [...ids]
}

export function extractExplicitOutDirs(task: string): string[] {
  const outDirs = new Set<string>()
  const masked = (typeof task === 'string' ? task : '').replace(URL_MASK_RE, ' ')
  OUTDIR_FLAG_RE.lastIndex = 0
  for (const match of masked.matchAll(OUTDIR_FLAG_RE)) {
    if (isNegatedPrefix(masked.slice(0, match.index ?? 0))) continue
    const resolved = match[1] ? resolveDeclaredWriteTarget(match[1], true) : undefined
    if (resolved) outDirs.add(resolved)
  }
  return [...outDirs]
}

interface CompiledActiveRunTargets {
  readonly id: string
  readonly agentName: string
  readonly task: string
  readonly outDirs: readonly string[]
  readonly toolTerms: readonly string[]
  bashVerdictHot: Map<string, { readonly runId: string; readonly reason: string } | null>
  bashVerdictWarm: Map<string, { readonly runId: string; readonly reason: string } | null>
}

const MAX_TARGET_CACHE_ENTRIES = 64
const MAX_BASH_VERDICT_PER_RUN = 128
const MAX_STRING_CACHE_TASK_LENGTH = 16_384
const RUN_WEAK_CACHE = new WeakMap<ActiveWrapperRunInfo, CompiledActiveRunTargets>()
let hotTargetCache = new Map<string, CompiledActiveRunTargets>()
let warmTargetCache = new Map<string, CompiledActiveRunTargets>()

function cachedActiveWrapperTargets(run: ActiveWrapperRunInfo): CompiledActiveRunTargets {
  const task = typeof run.task === 'string' ? run.task : ''
  const agentName = run.agentName ?? 'Wrapper'
  const weakHit = RUN_WEAK_CACHE.get(run)
  if (
    weakHit &&
    weakHit.id === run.id &&
    weakHit.agentName === agentName &&
    weakHit.task === task
  ) {
    return weakHit
  }

  const cacheable = task.length <= MAX_STRING_CACHE_TASK_LENGTH
  const key = cacheable ? `${run.id}\0${agentName}\0${task}` : ''
  if (cacheable) {
    const hot = hotTargetCache.get(key)
    if (hot !== undefined) {
      RUN_WEAK_CACHE.set(run, hot)
      return hot
    }
    const warm = warmTargetCache.get(key)
    if (warm !== undefined) {
      if (hotTargetCache.size >= MAX_TARGET_CACHE_ENTRIES) {
        warmTargetCache = hotTargetCache
        hotTargetCache = new Map()
      }
      hotTargetCache.set(key, warm)
      RUN_WEAK_CACHE.set(run, warm)
      return warm
    }
  }

  const outDirSet = new Set<string>()
  const toolTermSet = new Set<string>()
  collectExplicitClauseOutDirs(task.replace(URL_MASK_RE, ' '), outDirSet)
  for (const dir of extractConcreteFileListOutDirs(task)) outDirSet.add(dir)
  collectTaskToolTerms(task, toolTermSet)
  const computed: CompiledActiveRunTargets = {
    id: run.id,
    agentName,
    task,
    outDirs: [...outDirSet],
    toolTerms: [...toolTermSet],
    bashVerdictHot: new Map(),
    bashVerdictWarm: new Map()
  }
  RUN_WEAK_CACHE.set(run, computed)
  if (cacheable) {
    if (hotTargetCache.size >= MAX_TARGET_CACHE_ENTRIES) {
      warmTargetCache = hotTargetCache
      hotTargetCache = new Map()
    }
    hotTargetCache.set(key, computed)
  }
  return computed
}

/**
 * Conservatively extract declared writable/output directories and concrete wrapper/tool-family
 * identifiers from an active background run's delegated task. Never extracts generic English
 * words, negated/read-only paths, or broad single-segment directories like `.`, `data`, or `results`.
 */
export function extractActiveWrapperTargets(run: ActiveWrapperRunInfo): ActiveWrapperTargets {
  const cached = cachedActiveWrapperTargets(run)
  return { outDirs: cached.outDirs.slice(), toolTerms: cached.toolTerms.slice() }
}

export interface ParsedOverlapCall {
  toolName: string
  isWriteFileTool: boolean
  isBashOrEnv: boolean
  writePaths: string[]
  bashCommand: string
  evalCode: string
  bashWrites: boolean
  evalWrites: boolean
  normalizedCallTerms: Set<string>
  normalizedBashLookupText?: string
  normalizedEvalLookupText?: string
}

export const WRITE_FILE_TOOLS = new Set([
  'write',
  'edit',
  'multi_edit',
  'ast_edit',
  'download_file'
])

function normalizeCallTerms(rawTerms: readonly string[]): Set<string> {
  const normalized = new Set<string>()
  for (let i = 0; i < rawTerms.length; i += 1) {
    const term = rawTerms[i]!
    normalized.add(term)
    const alias = normalizeToolFamilyAlias(term)
    if (alias) normalized.add(alias)
  }
  return normalized
}

const MAX_PARSED_BASH_CALL_CACHE = 256
let hotParsedBashCallCache = new Map<string, ParsedOverlapCall>()
let warmParsedBashCallCache = new Map<string, ParsedOverlapCall>()

function getCachedBashOverlapCall(bashCommand: string): ParsedOverlapCall {
  const cacheable = bashCommand.length <= 4096
  if (cacheable) {
    const hot = hotParsedBashCallCache.get(bashCommand)
    if (hot !== undefined) return hot
    const warm = warmParsedBashCallCache.get(bashCommand)
    if (warm !== undefined) {
      if (hotParsedBashCallCache.size >= MAX_PARSED_BASH_CALL_CACHE) {
        warmParsedBashCallCache = hotParsedBashCallCache
        hotParsedBashCallCache = new Map()
      }
      hotParsedBashCallCache.set(bashCommand, warm)
      return warm
    }
  }
  const extractedTerms = extractBashCommandTerms(bashCommand)
  const bashWrites = isWriteCapableBashCommand(bashCommand)
  const parsed: ParsedOverlapCall = {
    toolName: 'bash',
    isWriteFileTool: false,
    isBashOrEnv: true,
    writePaths: [],
    bashCommand,
    evalCode: '',
    bashWrites,
    evalWrites: false,
    normalizedCallTerms: normalizeCallTerms(extractedTerms),
    ...(bashWrites ? { normalizedBashLookupText: normalizeOutDirLookupText(bashCommand) } : {})
  }
  if (cacheable) {
    if (hotParsedBashCallCache.size >= MAX_PARSED_BASH_CALL_CACHE) {
      warmParsedBashCallCache = hotParsedBashCallCache
      hotParsedBashCallCache = new Map()
    }
    hotParsedBashCallCache.set(bashCommand, parsed)
  }
  return parsed
}

export function parseOverlapCall(toolName: string, args: unknown): ParsedOverlapCall | undefined {
  if (toolName === 'bash') {
    return getCachedBashOverlapCall(stringField(args, 'command'))
  }
  const isWriteFileTool = WRITE_FILE_TOOLS.has(toolName)
  const isEval = toolName === 'eval'
  const isEnvRequest = toolName === 'env_request'
  if (!isWriteFileTool && !isEval && !isEnvRequest) return undefined

  const evalCode = isEval ? stringField(args, 'code') || stringField(args, 'source') : ''
  const extractedTerms = isEnvRequest ? extractEnvRequestPackageNames(args) : []
  const evalWrites = isEval && evalCode.trim().length > 0 && EVAL_WRITE_OP_RE.test(evalCode)
  return {
    toolName,
    isWriteFileTool,
    isBashOrEnv: isEnvRequest,
    writePaths: isWriteFileTool ? extractWriteToolTargetPaths(toolName, args) : [],
    bashCommand: '',
    evalCode,
    bashWrites: false,
    evalWrites,
    normalizedCallTerms: normalizeCallTerms(extractedTerms),
    ...(evalWrites ? { normalizedEvalLookupText: normalizeOutDirLookupText(evalCode) } : {})
  }
}

export function findOutDirOverlap(
  call: ParsedOverlapCall,
  outDirs: Iterable<string>
): string | undefined {
  const normBash =
    call.bashWrites && call.bashCommand
      ? (call.normalizedBashLookupText ?? normalizeOutDirLookupText(call.bashCommand))
      : ''
  const normEval =
    call.evalWrites && call.evalCode
      ? (call.normalizedEvalLookupText ?? normalizeOutDirLookupText(call.evalCode))
      : ''

  for (const outDir of outDirs) {
    const fileCollision =
      call.isWriteFileTool &&
      call.writePaths.some(
        (candidate) =>
          pathWritesIntoOutDir(candidate, outDir) || pathWritesIntoOutDir(outDir, candidate)
      )
    const bashCollision = call.bashWrites && normalizedTextReferencesOutDir(normBash, outDir)
    const evalCollision = call.evalWrites && normalizedTextReferencesOutDir(normEval, outDir)
    if (fileCollision || bashCollision || evalCollision) return outDir
  }
  return undefined
}

/**
 * One-shot single-writer guard preventing the main agent from concurrently mutating an owned
 * target directory of any active background subagent (Wrapper, General, Agent, or specialist), or
 * running the same Wrapper tool family in parallel, while preserving full parallelism for
 * read-only inspections and unrelated subtasks.
 */
function evaluateRunCallOverlap(
  run: ActiveWrapperRunInfo,
  targets: CompiledActiveRunTargets,
  call: ParsedOverlapCall
): { readonly runId: string; readonly reason: string } | null {
  const wrapperRun = isWrapperRun(run)
  const outDir = targets.outDirs.length > 0 ? findOutDirOverlap(call, targets.outDirs) : undefined
  if (outDir) {
    if (wrapperRun) {
      return {
        runId: run.id,
        reason:
          `Phi paused \`${call.toolName}\` because active Wrapper run \`${run.id}\` already owns output target \`${outDir}\`. ` +
          'Do not run the same subtask or concurrently write to the same directory in parallel with an active Wrapper run: ' +
          `either work on a genuinely independent subtask with different outputs, coordinate via \`agent_steer(id="${run.id}", ...)\`, ` +
          `end your turn to wait for \`${run.id}\` to finish, or call \`agent_stop(id="${run.id}")\` first if switching to a custom script or lighter approach.`
      }
    }
    const agentLabel = run.agentName?.trim() || 'subagent'
    return {
      runId: run.id,
      reason:
        `Phi paused \`${call.toolName}\` because active background ${agentLabel} subagent \`${run.id}\` already owns writable target \`${outDir}\`. ` +
        'Only one agent should mutate a directory at a time: do not concurrently write, download, edit, or delete files there. ' +
        `Either coordinate with \`${run.id}\` via \`agent_steer(id="${run.id}", ...)\`, work on an unrelated directory, ` +
        `end your turn to wait for \`${run.id}\` to finish, or call \`agent_stop(id="${run.id}")\` first before taking over.`
    }
  }

  if (
    wrapperRun &&
    call.isBashOrEnv &&
    call.normalizedCallTerms.size > 0 &&
    targets.toolTerms.length > 0
  ) {
    let matchedTerm: string | undefined
    for (let t = 0; t < targets.toolTerms.length; t += 1) {
      const term = targets.toolTerms[t]!
      if (call.normalizedCallTerms.has(term)) {
        matchedTerm = term
        break
      }
    }
    if (matchedTerm) {
      return {
        runId: run.id,
        reason:
          `Phi paused \`${call.toolName}\` because active Wrapper run \`${run.id}\` already owns the \`${matchedTerm}\` subtask. ` +
          'Do not run the same tool family/subtask in parallel with an active Wrapper run: either work on a genuinely independent subtask, ' +
          `coordinate via \`agent_steer(id="${run.id}", ...)\`, end your turn to wait for \`${run.id}\` to finish, ` +
          `or call \`agent_stop(id="${run.id}")\` first if switching to a custom script or lighter approach.`
      }
    }
  }

  return null
}

export function activeWrapperOverlapBlockReason(
  input: ActiveWrapperOverlapInput
): { runId: string; reason: string } | undefined {
  const runs = input.activeWrapperRuns
  if (runs.length === 0) return undefined

  let hasUnwarned = false
  for (let i = 0; i < runs.length; i += 1) {
    if (!input.alreadyWarnedRunIds.has(runs[i]!.id)) {
      hasUnwarned = true
      break
    }
  }
  if (!hasUnwarned) return undefined

  if (input.toolName === 'bash') {
    const bashCommand = stringField(input.args, 'command')
    const cacheable = bashCommand.length <= 4096
    let call: ParsedOverlapCall | undefined
    for (let i = 0; i < runs.length; i += 1) {
      const run = runs[i]!
      if (input.alreadyWarnedRunIds.has(run.id)) continue
      const targets = cachedActiveWrapperTargets(run)
      if (cacheable) {
        const hot = targets.bashVerdictHot.get(bashCommand)
        if (hot !== undefined) {
          if (hot !== null) return { runId: hot.runId, reason: hot.reason }
          continue
        }
        const warm = targets.bashVerdictWarm.get(bashCommand)
        if (warm !== undefined) {
          if (targets.bashVerdictHot.size >= MAX_BASH_VERDICT_PER_RUN) {
            targets.bashVerdictWarm = targets.bashVerdictHot
            targets.bashVerdictHot = new Map()
          }
          targets.bashVerdictHot.set(bashCommand, warm)
          if (warm !== null) return { runId: warm.runId, reason: warm.reason }
          continue
        }
      }
      call ??= getCachedBashOverlapCall(bashCommand)
      const verdict = evaluateRunCallOverlap(run, targets, call)
      if (cacheable) {
        if (targets.bashVerdictHot.size >= MAX_BASH_VERDICT_PER_RUN) {
          targets.bashVerdictWarm = targets.bashVerdictHot
          targets.bashVerdictHot = new Map()
        }
        targets.bashVerdictHot.set(bashCommand, verdict)
      }
      if (verdict !== null) return { runId: verdict.runId, reason: verdict.reason }
    }
    return undefined
  }

  const call = parseOverlapCall(input.toolName, input.args)
  if (!call) return undefined

  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i]!
    if (input.alreadyWarnedRunIds.has(run.id)) continue
    const targets = cachedActiveWrapperTargets(run)
    const verdict = evaluateRunCallOverlap(run, targets, call)
    if (verdict !== null) return { runId: verdict.runId, reason: verdict.reason }
  }

  return undefined
}

function inspectOrphanRuns(
  input: OrphanWrapperStopInput,
  runs: readonly ActiveWrapperRunInfo[],
  wrapperOnly: boolean
): { continue: false } | { continue: true; additionalContext: string } {
  const skip =
    input.signalAborted ||
    input.hasToolCalls ||
    input.awaitingUserOrBackground ||
    input.orphanWrapperNoticeSent ||
    runs.length === 0 ||
    input.consecutiveContinuations >= input.maxConsecutiveContinuations ||
    input.totalContinuations >= input.maxPromptContinuations
  if (skip) return { continue: false }
  const lower = input.text.toLowerCase()
  const mentionsRun = runs.some((run) => lower.includes(run.id.toLowerCase()))
  if (mentionsRun || WAITING_ON_BACKGROUND_RE.test(input.text)) return { continue: false }
  const formatRun = (run: ActiveWrapperRunInfo): string =>
    !wrapperOnly && run.agentName && run.agentName !== 'Wrapper'
      ? `\`${run.id}\` (${run.agentName})`
      : `\`${run.id}\``
  const runIds = runs.map(formatRun).join(', ')
  const kindLabel = wrapperOnly ? 'Background Wrapper run(s)' : 'Background subagent run(s)'
  return {
    continue: true,
    additionalContext:
      `<phi_execution_harness>\n${kindLabel} ${runIds} are still active. ` +
      'If your answer is already complete without needing them, call `agent_stop` to cancel them so they do not keep burning compute/disk; ' +
      'otherwise explicitly tell the user which background run you are waiting for.\n</phi_execution_harness>'
  }
}

/**
 * One-shot stop check when background Wrapper run(s) remain active as the main agent finishes
 * without indicating it is waiting on them, so orphaned compute/disk runs are either stopped or
 * explicitly awaited.
 */
export function inspectOrphanWrapperOnStop(
  input: OrphanWrapperStopInput
): { continue: false } | { continue: true; additionalContext: string } {
  return inspectOrphanRuns(input, input.activeWrapperRuns.filter(isWrapperRun), true)
}

/**
 * One-shot stop check across all active background subagents (Wrapper, General, and specialists)
 * when the main agent finishes without acknowledging or waiting on them.
 */
export function inspectOrphanBackgroundRunsOnStop(
  input: OrphanWrapperStopInput
): { continue: false } | { continue: true; additionalContext: string } {
  return inspectOrphanRuns(input, input.activeWrapperRuns, false)
}
