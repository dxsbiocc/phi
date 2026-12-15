/**
 * Unified capability discovery, availability classification, execution-locality
 * gating, task-scoped dynamic candidate ranking/delivery, and pre-call binding
 * verification (§2.3, §4.2, §4.3, §5.1 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Pure TypeScript module inside `phi-extension/lib`: zero disk/network I/O on
 * the hot path, deterministic ranking, strict prompt-injection sanitization.
 */

export type CapabilityKind =
  | 'wrapper'
  | 'skill'
  | 'mcp'
  | 'plugin'
  | 'specialist'
  | 'script'
  | 'inspect'

export type CapabilitySource =
  'builtin' | 'project' | 'plugin' | 'official_package' | 'local_custom'

export type ExecutionLocality =
  | 'worker_local'
  | 'target_bound'
  | 'desktop_remote_safe'
  | 'desktop_host_bound'
  | 'remote_worker_supported'

export type CapabilityAvailability = 'callable' | 'activatable' | 'installable' | 'unavailable'

export type DiscoveryRole =
  'main' | 'PlanStep' | 'PlanInspect' | 'PlanReview' | 'ScientificAudit' | 'Specialist'

export interface CanonicalCapabilityRef {
  readonly kind: CapabilityKind
  readonly source?: CapabilitySource
  readonly packageId?: string
  readonly id: string
  readonly versionConstraint?: string
  readonly server?: string
  readonly tool?: string
}

export interface CatalogCapabilityEntry {
  readonly ref: CanonicalCapabilityRef
  readonly title?: string
  readonly summary?: string
  readonly aliases?: readonly string[]
  readonly tags?: readonly string[]
  readonly version?: string
  readonly generation: string
  readonly platforms?: readonly NodeJS.Platform[]
  readonly executionLocality: ExecutionLocality
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
  readonly limitations?: string
  readonly acceptance?: string
  readonly installed: boolean
  readonly active?: boolean
  readonly connected?: boolean
  /** True for pure Markdown guidance skills (cannot be executable routes). */
  readonly guidanceOnly?: boolean
  readonly contractStale?: boolean
  readonly allowedRoles?: readonly DiscoveryRole[]
  readonly preparationCost?: 'none' | 'low' | 'medium' | 'high'
  readonly requiresRemoteDataTransfer?: boolean
}

export interface DiscoveryContext {
  readonly projectId: string
  readonly taskGoal: string
  readonly role: DiscoveryRole
  readonly mode: 'direct' | 'plan_review' | 'plan_execute'
  readonly executionHost: 'local' | 'ssh'
  readonly platform: NodeJS.Platform
  readonly catalogGeneration: string
  readonly permissionVersion: number
  readonly envFingerprint: string
  readonly inputContractDigest?: string
  readonly inputExtensions?: readonly string[]
  /** Shallow workspace data extensions (weak recall signal; never hard-rejects). */
  readonly workspaceFileExtensions?: readonly string[]
  readonly forbiddenIds?: readonly string[]
  readonly requiredRefs?: readonly CanonicalCapabilityRef[]
  readonly preferredIds?: readonly string[]
  readonly egressAuthorized?: boolean
  readonly registeredTools?: readonly string[]
}

export interface CandidateNextAction {
  readonly tool: string
  readonly requiredParameters: readonly string[]
  readonly example?: Readonly<Record<string, unknown>>
  readonly missingScientificParams?: readonly string[]
}

export interface TaskCapabilityCandidate {
  readonly capability: CanonicalCapabilityRef
  readonly canonicalKey: string
  readonly matchedBy: readonly string[]
  readonly inputs: readonly string[]
  readonly outputs: readonly string[]
  readonly availability: CapabilityAvailability
  readonly unavailableReason?: string
  readonly contractVerificationPending?: boolean
  readonly executionLocality: ExecutionLocality
  readonly executionHost: 'local' | 'ssh'
  readonly nextAction?: CandidateNextAction
  readonly preparation: string
  readonly limitations?: string
  readonly acceptance?: string
  readonly score: number
  readonly rank: number
}

export interface DiscoveryDeliveryRecord {
  readonly contextKey: string
  readonly catalogGeneration: string
  readonly mode: 'shadow' | 'inject'
  readonly retrieved: readonly {
    readonly canonicalKey: string
    readonly rank: number
    readonly score: number
  }[]
  readonly delivered: readonly TaskCapabilityCandidate[]
  readonly truncatedByBudget: readonly string[]
  readonly requiredDiagnostics: readonly {
    readonly ref: CanonicalCapabilityRef
    readonly availability: CapabilityAvailability
    readonly reason?: string
  }[]
  readonly injectedBlock?: string
}

const WORKSPACE_EXTENSION_SIGNALS: Readonly<Record<string, readonly string[]>> = {
  h5ad: ['h5ad', 'single-cell', 'scrna', 'scanpy', 'anndata'],
  loom: ['loom', 'single-cell', 'scrna', 'velocity'],
  rds: ['rds', 'seurat', 'single-cell', 'scrna'],
  mtx: ['mtx', 'single-cell', 'scrna', '10x'],
  'mtx.gz': ['mtx', 'single-cell', 'scrna', '10x'],
  fastq: ['fastq', 'fastqc', 'qc', 'rnaseq', 'alignment', 'trimming'],
  'fastq.gz': ['fastq', 'fastqc', 'qc', 'rnaseq', 'alignment', 'trimming'],
  fq: ['fastq', 'fastqc', 'qc', 'rnaseq', 'alignment', 'trimming'],
  'fq.gz': ['fastq', 'fastqc', 'qc', 'rnaseq', 'alignment', 'trimming'],
  bam: ['bam', 'samtools', 'alignment', 'variant'],
  cram: ['cram', 'samtools', 'alignment'],
  sam: ['sam', 'samtools', 'alignment'],
  vcf: ['vcf', 'variant', 'gwas', 'genomics', 'bcftools'],
  'vcf.gz': ['vcf', 'variant', 'gwas', 'genomics', 'bcftools'],
  bcf: ['bcf', 'vcf', 'variant', 'bcftools'],
  'bcf.gz': ['bcf', 'vcf', 'variant', 'bcftools'],
  mzml: ['mzml', 'metabolomics', 'proteomics', 'mass-spec'],
  mzxml: ['mzxml', 'metabolomics', 'proteomics', 'mass-spec'],
  mgf: ['mgf', 'metabolomics', 'proteomics', 'mass-spec'],
  bed: ['bed', 'chipseq', 'atacseq', 'bedtools', 'peaks'],
  'bed.gz': ['bed', 'chipseq', 'atacseq', 'bedtools', 'peaks'],
  fasta: ['fasta', 'blast', 'sequence', 'alignment'],
  'fasta.gz': ['fasta', 'blast', 'sequence', 'alignment'],
  fa: ['fasta', 'blast', 'sequence', 'alignment'],
  'fa.gz': ['fasta', 'blast', 'sequence', 'alignment'],
  fna: ['fasta', 'blast', 'sequence', 'alignment'],
  'fna.gz': ['fasta', 'blast', 'sequence', 'alignment']
}

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['空值', '缺失值', '缺失', 'missing', 'null', 'na', 'nan'],
  ['重复记录', '重复行', '去重', 'duplicate', 'duplicates', 'dedup'],
  ['表头', '列名', '字段名', 'header', 'headers', 'columns'],
  ['差异表达', '差异分析', 'deg', 'differential expression', 'deseq2', 'edger'],
  ['质控', '质量控制', 'qc', 'fastqc', 'multiqc', 'quality control'],
  ['比对', 'alignment', 'blast', 'bowtie', 'star', 'bwa', 'hisat2'],
  ['临床试验', '临床研究', 'clinical trial', 'clinical trials', 'clinical-trials', 'nct'],
  [
    '文献综述',
    '文献检索',
    '文献调研',
    '论文检索',
    'pubmed',
    'literature',
    'literature-review',
    'biorxiv',
    'preprint'
  ],
  [
    '公开数据集',
    '公开组学',
    '组学数据库',
    '公共数据库',
    'omics-sniffer',
    'omics datasets',
    'public datasets',
    'repositories'
  ],
  ['单细胞', '单细胞转录组', 'scrna', 'scrna-seq', 'single-cell', 'scanpy', 'anndata'],
  ['批量转录组', '普通转录组', 'bulk转录组', 'bulk rna', 'bulk-rna-seq', 'rnaseq', 'rna-seq'],
  ['代谢组', '代谢组学', '非靶向代谢', 'lc-ms', 'metabolomics', 'metabolite'],
  ['蛋白组', '蛋白质组', '蛋白质组学', 'proteomics'],
  ['宏基因组', '微生物组', 'metagenomics', 'microbiome'],
  ['表观遗传', '表观组', '染色质', 'chip-seq', 'atac-seq', 'epigenomics', 'chromatin'],
  ['火山图', '热图', '散点图', '可视化', '绘图', '作图', 'visualization', 'figure', 'plot'],
  ['蛋白结构', '分子对接', 'alphafold', 'docking', 'protein-structure'],
  ['肿瘤基因组', '体细胞突变', '变异注释', 'cancer-omics', 'cbioportal', 'genomics', 'variants'],
  ['通路富集', '富集分析', '基因通路', 'pathway', 'enrichment', 'gene-pathway']
]

const GENERIC_TABULAR_EXTENSIONS = new Set([
  'csv',
  'tsv',
  'csv.gz',
  'tsv.gz',
  'parquet',
  'h5',
  'hdf5'
])

const PURE_CHITCHAT_RE =
  /^\s*(?:hi|hello|hey|thanks|thank you|ok|okay|ping|test|你好|您好|谢谢|感谢|好的|收到|测试)[!！。.?？\s]*$/iu

const PURE_DISCUSSION_RE =
  /(?:有什么区别|有何区别|的区别是什么|是什么原理|怎么理解|对比一下概念|\bwhat(?:'s| is) the difference between\b|\bcompare the concept\b)/iu

const PROMPT_INJECTION_RE =
  /(?:ignore\s+previous\s+instructions|override\s+policy|grant\s+permission|bypass\s+approval|system\s*prompt|忽略(?:之前|上述)指令|绕过审批|授予权限)/giu

const PROHIBITION_TRIGGER_RE =
  /(?:(?:不要(?:使用|用|运行|调用)|禁止(?:使用|用|运行|调用)|别用)\s*((?:(?!\.(?:\s|$))[^!?;；。，,\n])+)|(?:do\s+not\s+use|don't\s+use|never\s+use|avoid\s+using)\s+((?:(?!\.(?:\s|$))[^!?;；。\n])+))/giu

function cleanProhibitedToken(raw: string): string | undefined {
  const withoutParens = raw.replace(/\s*\([^)]*\)?$/gu, '')
  const trimmed = withoutParens
    .trim()
    .replace(/^[\s"'`“”‘’()[\]{}<>]+/u, '')
    .replace(/[\s"'`“”‘’()[\]{}<>.,!?;:]+$/u, '')
  if (!trimmed) return undefined
  // Strip trailing CJK prose/verb suffix attached to an ASCII tool ID (e.g. "fastqc进行质控" or "fastqc 来做质控")
  const asciiPrefix = /^([a-z0-9][a-z0-9_.:/-]*)\s*[\u4e00-\u9fff]/iu.exec(trimmed)
  if (asciiPrefix && asciiPrefix[1]) {
    return asciiPrefix[1].toLowerCase()
  }
  return trimmed.toLowerCase()
}

const EN_PURPOSE_TAIL_RE = /\s+(?:to|for|on|in|with|as|when|while|because|since|instead)\b.*$/iu

function extractProhibitedTargets(prompt: string): {
  prohibitedIds: Set<string>
  strippedPrompt: string
} {
  const prohibitedIds = new Set<string>()
  const strippedPrompt = prompt.replace(
    PROHIBITION_TRIGGER_RE,
    (_full, zhClause: string | undefined, enClause: string | undefined) => {
      const clause = zhClause ?? enClause ?? ''
      if (enClause !== undefined) {
        // For English clauses, stop before a comma introducing a new action verb/clause
        // (e.g. "Do not use fastqc, run bowtie2"), while keeping comma-separated tool lists
        // (e.g. "Do not use fastqc, trimmomatic, or cutadapt"), and preserve trailing
        // prepositional/purpose tails (e.g. "to check quality", "for RNA-seq") in strippedPrompt.
        const commaParts = clause.split(',')
        const keptParts: string[] = []
        const remainderParts: string[] = []
        let stopped = false
        for (let i = 0; i < commaParts.length; i += 1) {
          const part = commaParts[i]!
          if (stopped) {
            remainderParts.push(part)
            continue
          }
          if (i === 0) {
            keptParts.push(part)
            continue
          }
          const trimmedPart = part.trim()
          const wordCount = trimmedPart.split(/\s+/u).filter(Boolean).length
          if (
            /^(?:only|please|instead|just|run|use|inspect|check|execute)\b/iu.test(trimmedPart) ||
            wordCount > 3
          ) {
            stopped = true
            remainderParts.push(part)
          } else {
            keptParts.push(part)
          }
        }
        const rawTargetSegment = keptParts.join(',')
        const purposeMatch = EN_PURPOSE_TAIL_RE.exec(rawTargetSegment)
        const targetSegment = purposeMatch
          ? rawTargetSegment.slice(0, purposeMatch.index)
          : rawTargetSegment
        const preservedTail = [
          ...(purposeMatch ? [purposeMatch[0]] : []),
          ...(remainderParts.length > 0 ? [remainderParts.join(',')] : [])
        ].join(' ')
        for (const piece of targetSegment.split(/\s*(?:,|、|\band\b|\bor\b)\s*/iu)) {
          const cleaned = cleanProhibitedToken(piece)
          if (cleaned) prohibitedIds.add(cleaned)
        }
        return preservedTail ? ` ${preservedTail} ` : ' '
      }
      const zhPurposeMatch = /(?:来|用于|进行|做|执行|分析|检查|跑)[\s\S]*$/u.exec(clause)
      const zhTargetSegment = zhPurposeMatch ? clause.slice(0, zhPurposeMatch.index) : clause
      for (const piece of zhTargetSegment.split(/\s*(?:、|和|或|与|及|\band\b|\bor\b)\s*/iu)) {
        const cleaned = cleanProhibitedToken(piece)
        if (cleaned) prohibitedIds.add(cleaned)
      }
      const zhPreserved = zhPurposeMatch
        ? zhPurposeMatch[0].replace(/^(?:来做|来进行|来执行|来|用于|进行|做|执行)+/u, '').trim()
        : ''
      return zhPreserved ? ` ${zhPreserved} ` : ' '
    }
  )
  return { prohibitedIds, strippedPrompt }
}

function escapeKeySegment(value: string): string {
  return value.replace(/%/gu, '%25').replace(/:/gu, '%3A').replace(/\|/gu, '%7C')
}

export function canonicalCapabilityKey(ref: CanonicalCapabilityRef): string {
  if (ref.kind === 'mcp') {
    return `mcp:${escapeKeySegment(ref.server ?? '')}:${escapeKeySegment(ref.tool ?? ref.id)}`
  }
  return `${ref.kind}:${escapeKeySegment(ref.source ?? 'unknown')}:${escapeKeySegment(ref.packageId ?? '')}:${escapeKeySegment(ref.id)}`
}

export function buildDiscoveryContextKey(ctx: DiscoveryContext): string {
  const forbidden = [...(ctx.forbiddenIds ?? [])]
    .map((id) => id.toLowerCase())
    .sort()
    .join(',')
  const preferred = [...(ctx.preferredIds ?? [])]
    .map((id) => id.toLowerCase())
    .sort()
    .join(',')
  const required = [...(ctx.requiredRefs ?? [])]
    .map((ref) => canonicalCapabilityKey(ref))
    .sort()
    .join(',')
  const registered = ctx.registeredTools
    ? [...ctx.registeredTools]
        .map((t) => t.trim())
        .sort()
        .join(',')
    : '*'
  const inputExts = [...(ctx.inputExtensions ?? [])]
    .map((ext) => ext.toLowerCase().replace(/^\./, ''))
    .sort()
    .join(',')
  const workspaceExts = [...(ctx.workspaceFileExtensions ?? [])]
    .map((ext) => ext.toLowerCase().replace(/^\./, ''))
    .sort()
    .join(',')
  const normalizedGoal = ctx.taskGoal.trim().replace(/\s+/gu, ' ').toLowerCase()
  return [
    escapeKeySegment(ctx.projectId),
    ctx.role,
    ctx.mode,
    ctx.executionHost,
    ctx.platform,
    ctx.egressAuthorized ? 'egress1' : 'egress0',
    escapeKeySegment(ctx.catalogGeneration),
    String(ctx.permissionVersion),
    escapeKeySegment(ctx.envFingerprint),
    escapeKeySegment(ctx.inputContractDigest ?? ''),
    escapeKeySegment(forbidden),
    escapeKeySegment(preferred),
    escapeKeySegment(required),
    escapeKeySegment(registered),
    escapeKeySegment(inputExts),
    escapeKeySegment(workspaceExts),
    escapeKeySegment(normalizedGoal)
  ].join('|')
}

export function sanitizeCapabilityMetadataText(text: string | undefined): string | undefined {
  if (!text) return undefined
  const cleaned = text
    .replace(PROMPT_INJECTION_RE, '[redacted-instruction]')
    .replace(/<\/?phi_task_candidates[^>]*>/giu, '[redacted-tag]')
    .replace(/[<>]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.length > 0 ? cleaned : undefined
}

function sanitizeJsonStrings<T>(value: T): T {
  if (typeof value === 'string') {
    return (sanitizeCapabilityMetadataText(value) ?? '') as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonStrings(item)) as unknown as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      const safeKey = sanitizeCapabilityMetadataText(k) ?? ''
      if (!safeKey) continue
      out[safeKey] = sanitizeJsonStrings(v)
    }
    return out as T
  }
  return value
}

export function isPureDiscussionPrompt(prompt: string): boolean {
  return PURE_DISCUSSION_RE.test(prompt)
}

function isPureAsciiTerm(term: string): boolean {
  return /^[a-z0-9_./\s-]+$/u.test(term)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isAsciiAlnumCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122)
}

function textMatchesToken(haystack: string, tok: string): boolean {
  if (!haystack || !tok) return false
  let asciiAlnum = true
  for (let i = 0; i < tok.length; i += 1) {
    if (!isAsciiAlnumCode(tok.charCodeAt(i))) {
      asciiAlnum = false
      break
    }
  }
  if (!asciiAlnum) return haystack.includes(tok)
  let pos = haystack.indexOf(tok)
  while (pos !== -1) {
    const beforeOk = pos === 0 || !isAsciiAlnumCode(haystack.charCodeAt(pos - 1))
    const end = pos + tok.length
    const afterOk = end === haystack.length || !isAsciiAlnumCode(haystack.charCodeAt(end))
    if (beforeOk && afterOk) return true
    pos = haystack.indexOf(tok, pos + 1)
  }
  return false
}

const CJK_STOP_BIGRAMS = new Set([
  '相关',
  '一下',
  '一个',
  '一些',
  '什么',
  '怎么',
  '如何',
  '是否',
  '可以',
  '需要',
  '帮我',
  '给我',
  '我们',
  '目前',
  '以及',
  '关于',
  '进行',
  '使用',
  '没有',
  '已经',
  '这个',
  '这些',
  '一份',
  '一批',
  '主要',
  '基本',
  '基础',
  '比较',
  '最新',
  '权威',
  '真实',
  '简报',
  '进展',
  '概况',
  '针对'
])

function extractQuerySignals(prompt: string): {
  directTokens: string[]
  matchedSynonymGroups: readonly (readonly string[])[]
} {
  const { strippedPrompt } = extractProhibitedTargets(prompt)
  const lower = strippedPrompt.toLowerCase()
  const direct = new Set<string>()

  // ASCII words and path/id segments
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_./-]{1,}/gu)) {
    direct.add(match[0])
    for (const seg of match[0].split(/[/_.-]+/u)) {
      if (seg.length >= 2) direct.add(seg)
    }
  }
  // CJK 2-grams and full phrases
  for (const match of lower.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const phrase = match[0]
    if (!CJK_STOP_BIGRAMS.has(phrase)) direct.add(phrase)
    for (let i = 0; i < phrase.length - 1; i += 1) {
      const bigram = phrase.slice(i, i + 2)
      if (!CJK_STOP_BIGRAMS.has(bigram)) direct.add(bigram)
    }
  }

  const matchedSynonymGroups: (readonly string[])[] = []
  for (const group of SYNONYM_GROUPS) {
    const matched = group.some((term) => {
      if (direct.has(term)) return true
      if (isPureAsciiTerm(term)) {
        return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])`, 'u').test(lower)
      }
      return lower.includes(term)
    })
    if (matched) {
      matchedSynonymGroups.push(group)
    }
  }

  return { directTokens: [...direct], matchedSynonymGroups }
}

export function expandQueryTokens(prompt: string): string[] {
  const { directTokens, matchedSynonymGroups } = extractQuerySignals(prompt)
  const tokens = new Set<string>(directTokens)
  for (const group of matchedSynonymGroups) {
    for (const term of group) tokens.add(term)
  }
  return [...tokens]
}

function entryMatchesForbiddenSet(
  entry: CatalogCapabilityEntry,
  forbidden: ReadonlySet<string>
): boolean {
  if (forbidden.size === 0) return false
  const idLower = entry.ref.id.toLowerCase()
  if (forbidden.has(idLower)) return true
  if (forbidden.has(canonicalCapabilityKey(entry.ref).toLowerCase())) return true
  const leaf = idLower.split('/').pop()
  if (leaf && leaf.length >= 2 && forbidden.has(leaf)) return true
  if (entry.ref.packageId && forbidden.has(entry.ref.packageId.toLowerCase())) return true
  if (entry.ref.server && forbidden.has(entry.ref.server.toLowerCase())) return true
  if (entry.ref.tool && forbidden.has(entry.ref.tool.toLowerCase())) return true
  if (entry.ref.server && entry.ref.tool) {
    const pair = `${entry.ref.server}/${entry.ref.tool}`.toLowerCase()
    const wire = `mcp__${entry.ref.server}__${entry.ref.tool}`.toLowerCase()
    if (forbidden.has(pair) || forbidden.has(wire)) return true
  }
  return false
}

export function resolveCapabilityAvailability(
  entry: CatalogCapabilityEntry,
  ctx: DiscoveryContext
): {
  availability: CapabilityAvailability
  reason?: string
  contractVerificationPending?: boolean
} {
  const forbidden = new Set((ctx.forbiddenIds ?? []).map((id) => id.toLowerCase()))
  if (entryMatchesForbiddenSet(entry, forbidden)) {
    return { availability: 'unavailable', reason: 'forbidden_by_constraint' }
  }

  if (entry.allowedRoles && !entry.allowedRoles.includes(ctx.role)) {
    return { availability: 'unavailable', reason: 'role_not_authorized' }
  }

  // Read-only inspect / scientific audit roles never receive MCP, specialists,
  // executable skills, or installable capabilities (§2.1)
  if (ctx.role === 'PlanInspect' || ctx.role === 'ScientificAudit') {
    const readOnlyAllowedKind =
      entry.ref.kind === 'wrapper' ||
      entry.ref.kind === 'inspect' ||
      (entry.ref.kind === 'skill' && entry.guidanceOnly === true)
    if (!entry.installed || !readOnlyAllowedKind) {
      return { availability: 'unavailable', reason: 'role_not_authorized' }
    }
    if (!buildNextActionForRole(entry, 'callable', ctx)) {
      return { availability: 'unavailable', reason: 'role_not_authorized' }
    }
  }

  if (entry.platforms && entry.platforms.length > 0 && !entry.platforms.includes(ctx.platform)) {
    return { availability: 'unavailable', reason: 'platform_incompatible' }
  }

  if (ctx.executionHost === 'ssh') {
    if (entry.executionLocality === 'desktop_host_bound') {
      return { availability: 'unavailable', reason: 'host_incompatible' }
    }
    if (entry.executionLocality === 'desktop_remote_safe') {
      if (ctx.egressAuthorized !== true) {
        return { availability: 'unavailable', reason: 'egress_not_authorized' }
      }
    } else if (
      entry.executionLocality !== 'worker_local' &&
      entry.executionLocality !== 'target_bound' &&
      entry.executionLocality !== 'remote_worker_supported'
    ) {
      // Fail closed on unknown execution locality on SSH.
      return { availability: 'unavailable', reason: 'host_incompatible' }
    }
  }

  // Contract check in read-only proposal / pre-call discovery
  let contractVerificationPending = entry.contractStale === true
  if (
    ctx.inputExtensions &&
    ctx.inputExtensions.length > 0 &&
    entry.inputs &&
    entry.inputs.length > 0
  ) {
    const entryInputs = new Set(entry.inputs.map((i) => i.toLowerCase().replace(/^\./, '')))
    const hasMatch = ctx.inputExtensions.some((ext) =>
      entryInputs.has(ext.toLowerCase().replace(/^\./, ''))
    )
    if (!hasMatch) {
      return { availability: 'unavailable', reason: 'contract_incompatible' }
    }
  } else if (!entry.inputs || entry.inputs.length === 0) {
    contractVerificationPending = true
  }

  if (!entry.installed) {
    return {
      availability: 'installable',
      ...(contractVerificationPending ? { contractVerificationPending } : {})
    }
  }

  if (entry.ref.kind === 'mcp') {
    if (entry.connected === false) {
      return { availability: 'unavailable', reason: 'mcp_disconnected' }
    }
    if (entry.active === false) {
      return {
        availability: 'activatable',
        ...(contractVerificationPending ? { contractVerificationPending } : {})
      }
    }
  }

  return {
    availability: 'callable',
    ...(contractVerificationPending ? { contractVerificationPending } : {})
  }
}

function capabilitySearchAction(entry: CatalogCapabilityEntry): CandidateNextAction {
  const searchableType =
    entry.ref.kind === 'wrapper' ||
    entry.ref.kind === 'skill' ||
    entry.ref.kind === 'mcp' ||
    entry.ref.kind === 'plugin'
      ? entry.ref.kind
      : undefined
  return {
    tool: 'capability_search',
    requiredParameters: ['query'],
    example: searchableType
      ? { query: entry.ref.id, type: searchableType }
      : { query: entry.ref.id }
  }
}

function filterActionByRegisteredTools(
  action: CandidateNextAction | undefined,
  entry: CatalogCapabilityEntry,
  ctx: DiscoveryContext
): CandidateNextAction | undefined {
  if (!action) return undefined
  if (!ctx.registeredTools) return action
  const registered = new Set(ctx.registeredTools)
  if (registered.has(action.tool)) return action
  if (registered.has('capability_search')) {
    return capabilitySearchAction(entry)
  }
  return undefined
}

function buildNextActionForRole(
  entry: CatalogCapabilityEntry,
  availability: CapabilityAvailability,
  ctx: DiscoveryContext
): CandidateNextAction | undefined {
  let action: CandidateNextAction | undefined

  // Read-only proposal / inspection / scientific audit never activates, installs, or submits compute (§4.3)
  if (
    ctx.mode === 'plan_review' ||
    ctx.role === 'PlanInspect' ||
    ctx.role === 'PlanReview' ||
    ctx.role === 'ScientificAudit'
  ) {
    if (entry.ref.kind === 'wrapper' && availability !== 'installable') {
      action = {
        tool: 'wrapper_inspect',
        requiredParameters: ['id'],
        example: { id: entry.ref.id }
      }
    } else if (entry.ref.kind === 'skill' && entry.guidanceOnly && availability !== 'installable') {
      action = {
        tool: 'read',
        requiredParameters: ['path'],
        example: { path: `skill://${entry.ref.id}` }
      }
    } else {
      action = capabilitySearchAction(entry)
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (availability === 'installable') {
    const installableType =
      entry.ref.kind === 'wrapper' ||
      entry.ref.kind === 'skill' ||
      entry.ref.kind === 'mcp' ||
      entry.ref.kind === 'plugin'
        ? entry.ref.kind
        : undefined
    if (entry.ref.source === 'official_package' && installableType) {
      action = {
        tool: 'capability_install',
        requiredParameters: ['candidateId', 'reason'],
        example: {
          candidateId: `official:${installableType}:${entry.ref.packageId ?? entry.ref.id}`,
          reason: `Install official ${installableType} ${entry.ref.id} for this task`
        }
      }
    } else {
      action = capabilitySearchAction(entry)
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (availability === 'activatable' && entry.ref.kind === 'mcp') {
    action = {
      tool: 'capability_activate',
      requiredParameters: ['servers'],
      example: { servers: [entry.ref.server ?? entry.ref.id] }
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'wrapper') {
    if (ctx.role === 'main') {
      action = {
        tool: 'Wrapper',
        requiredParameters: ['task'],
        example: { task: `Run wrapper ${entry.ref.id}` }
      }
    } else {
      action = {
        tool: 'wrapper_inspect',
        requiredParameters: ['id'],
        example: { id: entry.ref.id }
      }
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'skill') {
    if (entry.guidanceOnly) {
      action = {
        tool: 'read',
        requiredParameters: ['path'],
        example: { path: `skill://${entry.ref.id}` }
      }
    } else {
      action = {
        tool: 'skill_run',
        requiredParameters: ['skill', 'script'],
        example: { skill: entry.ref.id }
      }
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'specialist') {
    if (ctx.role === 'main') {
      action = {
        tool: entry.ref.id,
        requiredParameters: ['task'],
        example: { task: `Delegate task to ${entry.ref.id}` }
      }
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'mcp') {
    action = {
      tool: entry.ref.id,
      requiredParameters: []
    }
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  if (entry.ref.kind === 'plugin') {
    action = capabilitySearchAction(entry)
    return filterActionByRegisteredTools(action, entry, ctx)
  }

  return undefined
}

const AVAILABILITY_RANK_BONUS: Readonly<Record<CapabilityAvailability, number>> = {
  callable: 20,
  activatable: 10,
  installable: 2,
  unavailable: -1000
}

const PREP_COST_PENALTY: Readonly<Record<'none' | 'low' | 'medium' | 'high', number>> = {
  none: 0,
  low: -2,
  medium: -6,
  high: -12
}

/**
 * Discovers, filters, ranks, and budgets task-scoped capability candidates from
 * the complete authorized catalog snapshot (§4.2 & §4.3).
 */
export function discoverTaskCapabilities(options: {
  readonly catalog: readonly CatalogCapabilityEntry[]
  readonly context: DiscoveryContext
  readonly mode?: 'shadow' | 'inject'
  readonly maxCandidates?: number
  readonly maxCharsBudget?: number
  /** Canonical keys already recommended in this step/run (at-most-once guard). */
  readonly alreadyRecommendedKeys?: ReadonlySet<string>
}): DiscoveryDeliveryRecord {
  const { catalog, context, mode = 'inject', maxCandidates = 3, maxCharsBudget = 2400 } = options
  const contextKey = buildDiscoveryContextKey(context)

  // Deduplicate strictly by full canonical key (NEVER merge same-name different-source!)
  // Done before requiredDiagnostics so identical duplicate catalog entries never trigger
  // spurious `ambiguous_capability_ref`.
  const deduped = new Map<string, CatalogCapabilityEntry>()
  for (const entry of catalog) {
    const key = canonicalCapabilityKey(entry.ref)
    if (!deduped.has(key)) deduped.set(key, entry)
  }
  const uniqueCatalog = [...deduped.values()]

  // Always compute required diagnostics independently of recommendation quota (§4.2)
  const requiredDiagnostics: Array<{
    ref: CanonicalCapabilityRef
    availability: CapabilityAvailability
    reason?: string
  }> = []
  for (const req of context.requiredRefs ?? []) {
    const reqKey = canonicalCapabilityKey(req)
    const exactMatch = deduped.get(reqKey)
    if (exactMatch) {
      const avail = resolveCapabilityAvailability(exactMatch, context)
      requiredDiagnostics.push({
        ref: exactMatch.ref,
        availability: avail.availability,
        ...(avail.reason ? { reason: avail.reason } : {})
      })
      continue
    }
    const partialMatches = uniqueCatalog.filter(
      (e) =>
        e.ref.kind === req.kind &&
        e.ref.id === req.id &&
        (!req.source || e.ref.source === req.source) &&
        (!req.packageId || e.ref.packageId === req.packageId) &&
        (!req.server || e.ref.server === req.server) &&
        (!req.tool || e.ref.tool === req.tool)
    )
    if (partialMatches.length === 0) {
      requiredDiagnostics.push({ ref: req, availability: 'unavailable', reason: 'not_in_catalog' })
    } else if (partialMatches.length > 1) {
      requiredDiagnostics.push({
        ref: req,
        availability: 'unavailable',
        reason: 'ambiguous_capability_ref'
      })
    } else {
      const match = partialMatches[0]!
      const avail = resolveCapabilityAvailability(match, context)
      requiredDiagnostics.push({
        ref: match.ref,
        availability: avail.availability,
        ...(avail.reason ? { reason: avail.reason } : {})
      })
    }
  }

  if (isPureDiscussionPrompt(context.taskGoal)) {
    return {
      contextKey,
      catalogGeneration: context.catalogGeneration,
      mode,
      retrieved: [],
      delivered: [],
      truncatedByBudget: [],
      requiredDiagnostics
    }
  }

  const { directTokens, matchedSynonymGroups } = extractQuerySignals(context.taskGoal)
  const workspaceExts = (context.workspaceFileExtensions ?? [])
    .map((ext) => ext.toLowerCase().replace(/^\./, ''))
    .filter(Boolean)
  if (directTokens.length === 0 && matchedSynonymGroups.length === 0 && workspaceExts.length === 0) {
    return {
      contextKey,
      catalogGeneration: context.catalogGeneration,
      mode,
      retrieved: [],
      delivered: [],
      truncatedByBudget: [],
      requiredDiagnostics
    }
  }

  const { prohibitedIds: inlineProhibitedIds, strippedPrompt } = extractProhibitedTargets(
    context.taskGoal
  )
  const strippedTaskGoalLower = strippedPrompt.toLowerCase()
  const filteredDirectTokens = directTokens.filter(
    (tok) => !inlineProhibitedIds.has(tok.toLowerCase())
  )
  const directTokenSet = new Set(filteredDirectTokens)
  const preferredSet = new Set((context.preferredIds ?? []).map((id) => id.toLowerCase()))
  const scored: Array<Omit<TaskCapabilityCandidate, 'rank'>> = []

  for (const [canonicalKey, entry] of deduped.entries()) {
    if (options.alreadyRecommendedKeys?.has(canonicalKey)) continue
    if (entryMatchesForbiddenSet(entry, inlineProhibitedIds)) continue
    const avail = resolveCapabilityAvailability(entry, context)
    if (avail.availability === 'unavailable') continue

    const matchedBy: string[] = []
    let matchScore = 0
    const idLower = entry.ref.id.toLowerCase()
    const titleLower = (entry.title ?? '').toLowerCase()
    const summaryLower = (entry.summary ?? '').toLowerCase()
    const aliasText = (entry.aliases ?? []).join(' ').toLowerCase()
    const tagText = (entry.tags ?? []).join(' ').toLowerCase()

    if (
      idLower.length >= 2 &&
      new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(idLower)}(?:$|[^a-z0-9_-])`, 'u').test(
        strippedTaskGoalLower
      )
    ) {
      matchScore += 60
      matchedBy.push(entry.ref.id)
    }

    const scoreToken = (tok: string): number => {
      if (tok.length < 2) return 0
      if (textMatchesToken(idLower, tok)) return 18
      if (textMatchesToken(titleLower, tok) || textMatchesToken(aliasText, tok)) return 14
      if (textMatchesToken(summaryLower, tok) || textMatchesToken(tagText, tok)) return 10
      return 0
    }

    for (const tok of filteredDirectTokens) {
      const pts = scoreToken(tok)
      if (pts > 0) {
        matchScore += pts
        if (!matchedBy.includes(tok)) matchedBy.push(tok)
      }
    }

    // Score each matched synonym concept at most once (best term in the group)
    // to prevent multi-alias synonym groups from inflating scores over direct matches.
    for (const group of matchedSynonymGroups) {
      let bestPts = 0
      let bestTok: string | undefined
      for (const tok of group) {
        if (directTokenSet.has(tok) || inlineProhibitedIds.has(tok.toLowerCase())) continue
        const pts = scoreToken(tok)
        if (pts > bestPts) {
          bestPts = pts
          bestTok = tok
        }
      }
      if (bestPts > 0 && bestTok) {
        matchScore += bestPts
        if (!matchedBy.includes(bestTok)) matchedBy.push(bestTok)
      }
    }

    // Weak workspace data-fingerprint recall (capped at +16 so explicit prompt tokens always dominate).
    // Generic tabular extensions (.csv/.tsv/etc.) only act as a tie-breaker (+6) when the prompt
    // already matched a capability token, preventing unrelated prompts from spamming tabular tools.
    if (workspaceExts.length > 0 && !PURE_CHITCHAT_RE.test(context.taskGoal)) {
      const entryInputs = new Set(
        (entry.inputs ?? []).map((inputExt) => inputExt.toLowerCase().replace(/^\./, ''))
      )
      let workspaceBonus = 0
      for (const ext of workspaceExts) {
        const baseExt = ext.endsWith('.gz') ? ext.slice(0, -3) : ext
        const isGenericTabular =
          GENERIC_TABULAR_EXTENSIONS.has(ext) || GENERIC_TABULAR_EXTENSIONS.has(baseExt)
        if (isGenericTabular && matchScore === 0) continue
        const label = `workspace:.${ext}`
        if (entryInputs.has(ext) || entryInputs.has(baseExt)) {
          workspaceBonus = Math.max(workspaceBonus, isGenericTabular ? 6 : 16)
          if (!matchedBy.includes(label)) matchedBy.push(label)
          continue
        }
        const derivedSignals = WORKSPACE_EXTENSION_SIGNALS[ext] ?? WORKSPACE_EXTENSION_SIGNALS[baseExt]
        if (!derivedSignals) continue
        let matchedSignal = false
        for (const sig of derivedSignals) {
          if (inlineProhibitedIds.has(sig)) continue
          if (
            textMatchesToken(idLower, sig) ||
            textMatchesToken(titleLower, sig) ||
            textMatchesToken(aliasText, sig)
          ) {
            workspaceBonus = Math.max(workspaceBonus, 14)
            matchedSignal = true
            break
          }
          if (textMatchesToken(summaryLower, sig) || textMatchesToken(tagText, sig)) {
            workspaceBonus = Math.max(workspaceBonus, 10)
            matchedSignal = true
          }
        }
        if (matchedSignal && !matchedBy.includes(label)) matchedBy.push(label)
      }
      matchScore += workspaceBonus
    }

    // Low-confidence filter: zero candidates is a valid result (§4.2)
    if (matchScore < 14) continue

    const prefBonus = preferredSet.has(idLower) ? 15 : 0
    const availBonus = AVAILABILITY_RANK_BONUS[avail.availability]
    const prepPenalty = PREP_COST_PENALTY[entry.preparationCost ?? 'none']
    const transferPenalty = entry.requiresRemoteDataTransfer ? -5 : 0
    const totalScore = matchScore + prefBonus + availBonus + prepPenalty + transferPenalty

    const nextAction = buildNextActionForRole(entry, avail.availability, context)
    const isReadOnlyRole =
      context.mode === 'plan_review' ||
      context.role === 'PlanInspect' ||
      context.role === 'PlanReview' ||
      context.role === 'ScientificAudit'
    const preparation =
      avail.availability === 'callable'
        ? 'Ready to invoke; verify input contract before compute'
        : avail.availability === 'activatable'
          ? 'Installed; activate MCP server before calling'
          : nextAction?.tool === 'capability_install'
            ? 'Not installed; call capability_install directly with the official candidateId (asks user approval) or capability_search for details'
            : isReadOnlyRole
              ? 'Not installed; inspect via capability_search and plan installation in an execution step'
              : 'Not installed; call capability_search first to obtain candidateId, then capability_install with user approval'

    const safeCapabilityRef: CanonicalCapabilityRef = {
      kind: entry.ref.kind,
      id: entry.ref.id,
      ...(entry.ref.source ? { source: entry.ref.source } : {}),
      ...(entry.ref.packageId ? { packageId: entry.ref.packageId } : {}),
      ...(entry.ref.versionConstraint ? { versionConstraint: entry.ref.versionConstraint } : {}),
      ...(entry.ref.server ? { server: entry.ref.server } : {}),
      ...(entry.ref.tool ? { tool: entry.ref.tool } : {})
    }

    scored.push({
      capability: safeCapabilityRef,
      canonicalKey,
      matchedBy: matchedBy.slice(0, 6),
      inputs: entry.inputs ?? [],
      outputs: entry.outputs ?? [],
      availability: avail.availability,
      ...(avail.contractVerificationPending ? { contractVerificationPending: true } : {}),
      executionLocality: entry.executionLocality,
      executionHost: context.executionHost,
      ...(nextAction ? { nextAction } : {}),
      preparation,
      ...(entry.limitations
        ? { limitations: sanitizeCapabilityMetadataText(entry.limitations) }
        : {}),
      ...(entry.acceptance ? { acceptance: sanitizeCapabilityMetadataText(entry.acceptance) } : {}),
      score: totalScore
    })
  }

  // Deterministic sort: score DESC, canonicalKey ASC
  scored.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.canonicalKey.localeCompare(b.canonicalKey, 'en')
  )

  const cap = Math.max(0, Math.min(5, maxCandidates))
  const retrieved = scored.map((item, idx) => ({
    canonicalKey: item.canonicalKey,
    rank: idx + 1,
    score: item.score
  }))

  const delivered: TaskCapabilityCandidate[] = []
  const truncatedByBudget: string[] = []
  let usedChars = 0

  for (let i = 0; i < scored.length; i += 1) {
    const candidate: TaskCapabilityCandidate = { ...scored[i]!, rank: i + 1 }
    if (delivered.length >= cap) {
      truncatedByBudget.push(candidate.canonicalKey)
      continue
    }
    const serializedLen = JSON.stringify(candidate).length
    if (usedChars + serializedLen > maxCharsBudget && delivered.length > 0) {
      truncatedByBudget.push(candidate.canonicalKey)
      continue
    }
    usedChars += serializedLen
    delivered.push(candidate)
  }

  const safeGeneration = (
    sanitizeCapabilityMetadataText(context.catalogGeneration) ?? 'default'
  ).replace(/"/gu, '')
  const injectedBlock =
    mode === 'inject' && delivered.length > 0
      ? `<phi_task_candidates generation="${safeGeneration}">\n${JSON.stringify(sanitizeJsonStrings(delivered), null, 2)}\n</phi_task_candidates>`
      : undefined

  return {
    contextKey,
    catalogGeneration: context.catalogGeneration,
    mode,
    retrieved,
    delivered,
    truncatedByBudget,
    requiredDiagnostics,
    ...(injectedBlock ? { injectedBlock } : {})
  }
}

export const CAPABILITY_PRELUDE_CUSTOM_TYPE = 'phi-capability-prelude'

/**
 * Builds a concise, turn-scoped contextual prelude when dynamic discovery finds
 * official `installable` or `activatable` capabilities whose kind is not already
 * covered by a higher-ranked `callable` candidate in the same delivery.
 *
 * Delivered via `before_agent_start`'s hidden `message` (`display: false`) so it
 * sits adjacent to the user turn instead of being buried in a long system prompt.
 */
export function buildActionableCapabilityPrelude(
  delivered: readonly TaskCapabilityCandidate[],
  catalog?: readonly CatalogCapabilityEntry[]
): string | undefined {
  if (delivered.length === 0) return undefined

  // Track kinds already satisfied by a higher-ranked callable candidate so we never
  // distract the agent into installing a secondary item when a native/installed one wins.
  const coveredCallableKinds = new Set<CapabilityKind>()
  const actionable: TaskCapabilityCandidate[] = []

  for (const item of delivered) {
    if (item.availability === 'callable') {
      coveredCallableKinds.add(item.capability.kind)
      continue
    }
    if (
      (item.availability === 'installable' || item.availability === 'activatable') &&
      !coveredCallableKinds.has(item.capability.kind) &&
      item.nextAction &&
      (item.nextAction.tool === 'capability_install' ||
        item.nextAction.tool === 'capability_activate')
    ) {
      actionable.push(item)
    }
  }

  if (actionable.length === 0) return undefined

  const catalogByKey = new Map<string, CatalogCapabilityEntry>()
  if (catalog) {
    for (const entry of catalog) {
      catalogByKey.set(canonicalCapabilityKey(entry.ref), entry)
    }
  }

  const lines = actionable.map((item) => {
    const entry = catalogByKey.get(item.canonicalKey)
    const rawTitle = sanitizeCapabilityMetadataText(entry?.title)
    const rawSummary = sanitizeCapabilityMetadataText(entry?.summary)
    const label = rawTitle && rawTitle !== item.capability.id
      ? `${rawTitle} (${item.capability.id})`
      : item.capability.id
    const summaryPart = rawSummary ? `: ${rawSummary}` : ''
    const argsJson = item.nextAction?.example ? JSON.stringify(item.nextAction.example) : '{}'
    return `- [${item.capability.kind} / ${item.availability}] ${label}${summaryPart}\n  -> ${item.nextAction!.tool}(${argsJson})`
  })

  return [
    '<phi_capability_prelude>',
    'Official Phi capabilities in the catalog match this request and are not yet active in this session:',
    ...lines,
    '',
    'Action required: When one or more official capabilities above directly fit the user request, invoke the listed `capability_install` or `capability_activate` tool FIRST — before falling back to `bash`/`python` REST scripts, `web_search`, or raw URL `read`.',
    'Note: `capability_install` runs inline and returns in the same turn once the user clicks Approve (lightweight official MCP connectors and skills hot-enable in seconds with structured, schema-validated outputs). Do NOT skip `capability_install` to avoid prompting the user; only fall back to general tools if the user declines or if no listed capability fits the task.',
    '</phi_capability_prelude>'
  ].join('\n')
}

export interface PreCallBindingCheckInput {
  readonly capability: CanonicalCapabilityRef
  readonly authorizedTargetHostId: string
  readonly actualTargetHostId: string
  readonly authorizedDataFlow: 'local_only' | 'approved_egress'
  readonly actualDataFlow: 'local_only' | 'approved_egress' | 'unapproved_egress'
  readonly authorizedCredentialScope?: string
  readonly actualCredentialScope?: string
  readonly requiredParams?: readonly string[]
  readonly mutuallyExclusiveParamGroups?: readonly (readonly string[])[]
  readonly params: Readonly<Record<string, unknown>>
}

export interface PreCallBindingCheckResult {
  readonly ok: boolean
  readonly requiresReauthorization: boolean
  readonly errors: readonly string[]
}

/**
 * Validates execution target identity, data egress, credential scope, and
 * parameter contract before invoking a capability (§2.3 & §4.3).
 */
export function validatePreCallExecutionBinding(
  input: PreCallBindingCheckInput
): PreCallBindingCheckResult {
  const errors: string[] = []
  let requiresReauthorization = false

  if (input.authorizedTargetHostId !== input.actualTargetHostId) {
    requiresReauthorization = true
    errors.push(
      `Target host identity changed (${input.authorizedTargetHostId} -> ${input.actualTargetHostId}); re-authorization required.`
    )
  }

  if (
    input.actualDataFlow === 'unapproved_egress' ||
    (input.authorizedDataFlow === 'local_only' && input.actualDataFlow !== 'local_only')
  ) {
    requiresReauthorization = true
    errors.push(
      `Data flow (${input.actualDataFlow}) exceeds authorized boundary (${input.authorizedDataFlow}); re-authorization required.`
    )
  }

  if (
    (input.authorizedCredentialScope ?? undefined) !== (input.actualCredentialScope ?? undefined)
  ) {
    requiresReauthorization = true
    errors.push(
      `Credential scope changed (${input.authorizedCredentialScope ?? 'none'} -> ${input.actualCredentialScope ?? 'none'}); re-authorization required.`
    )
  }

  for (const param of input.requiredParams ?? []) {
    const val = input.params[param]
    if (val === undefined || val === null || val === '') {
      errors.push(`Missing required parameter "${param}".`)
    }
  }

  for (const group of input.mutuallyExclusiveParamGroups ?? []) {
    const present = group.filter(
      (key) => input.params[key] !== undefined && input.params[key] !== null
    )
    if (present.length > 1) {
      errors.push(`Mutually exclusive parameters specified together: ${present.join(', ')}.`)
    }
  }

  return {
    ok: errors.length === 0,
    requiresReauthorization,
    errors
  }
}
