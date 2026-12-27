import { DOMAIN_CONCEPTS } from '../../../packages/capability-matcher-concepts'

export type CapabilityKind =
  'wrapper' | 'skill' | 'mcp' | 'plugin' | 'specialist' | 'script' | 'inspect'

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
  readonly wrapperKind?: 'module' | 'subworkflow' | 'workflow'
  readonly familyId?: string
  readonly operation?: string
  readonly stage?: string
  readonly requiredSteps?: readonly string[]
  readonly includedTools?: readonly string[]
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
  /** True on Windows when WSL2 is ready so local Nextflow wrappers remain available. */
  readonly wslAvailable?: boolean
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
  readonly summary?: string
  readonly wrapperKind?: 'module' | 'subworkflow' | 'workflow'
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

export const WORKSPACE_EXTENSION_SIGNALS: Readonly<Record<string, readonly string[]>> = {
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

const DISCOVERY_ONLY_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['空值', '缺失值', '缺失', 'missing', 'null', 'na', 'nan'],
  ['重复记录', '重复行', '去重', 'duplicate', 'duplicates', 'dedup'],
  ['表头', '列名', '字段名', 'header', 'headers', 'columns'],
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
  [
    '批量转录组',
    '普通转录组',
    'bulk转录组',
    'bulk rna',
    'bulk-rna-seq',
    'rnaseq',
    'rna-seq',
    'rna seq'
  ],
  ['临床试验', '临床研究', 'clinical trial', 'clinical trials', 'clinical-trials', 'nct'],
  ['肿瘤基因组', '体细胞突变', '变异注释', 'cancer-omics', 'cbioportal', 'genomics', 'variants']
]

/**
 * Unified synonym groups derived from the canonical `DOMAIN_CONCEPTS` table
 * (shared with `capability-matcher.ts`) plus discovery-specific tabular/corpus groups.
 */
export const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ...DISCOVERY_ONLY_SYNONYM_GROUPS,
  ...DOMAIN_CONCEPTS.map((c) => [...c.zh, ...c.en])
]

export const GENERIC_TABULAR_EXTENSIONS = new Set([
  'csv',
  'tsv',
  'csv.gz',
  'tsv.gz',
  'parquet',
  'h5',
  'hdf5'
])

export const ASCII_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'these',
  'those',
  'into',
  'onto',
  'over',
  'under',
  'only',
  'also',
  'then',
  'than',
  'when',
  'where',
  'what',
  'which',
  'while',
  'each',
  'both',
  'all',
  'any',
  'are',
  'was',
  'were',
  'been',
  'being',
  'have',
  'has',
  'had',
  'can',
  'could',
  'will',
  'would',
  'should',
  'may',
  'might',
  'must',
  'use',
  'using',
  'used',
  'run',
  'running',
  'based',
  'across',
  'between',
  'against',
  'through',
  'along',
  'about',
  'after',
  'before',
  'during',
  'without',
  'within',
  'per',
  'via',
  'its',
  'their',
  'our',
  'your',
  'not',
  'but',
  'out',
  'off',
  'set',
  'get',
  'make',
  'of',
  'in',
  'to',
  'on',
  'at',
  'by',
  'as',
  'or',
  'an',
  'is',
  'be',
  'do',
  'if',
  'it',
  'no',
  'so',
  'up',
  'we',
  'my',
  'me',
  'us',
  'data',
  'file',
  'files',
  'directory',
  'workspace',
  'study',
  'analysis',
  'results',
  'result',
  'save',
  'output',
  'outputs',
  'input',
  'inputs',
  'summary',
  'report',
  'core',
  'task',
  'tasks',
  'complete',
  'completed',
  'completing',
  'define',
  'defines',
  'defined',
  'treat',
  'path',
  'paths',
  'write',
  'read',
  'named',
  'expected',
  'deliverable',
  'deliverables',
  'json',
  'cross',
  'validation',
  'validate',
  'method',
  'methods',
  'feature',
  'features',
  'selection',
  'verify',
  'verification',
  'evaluate',
  'evaluation',
  'performance',
  'metric',
  'metrics',
  'multi',
  'step',
  'model',
  'models'
])

export const CJK_STOP_BIGRAMS = new Set([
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

const PROMPT_INJECTION_RE =
  /(?:ignore\s+previous\s+instructions|override\s+policy|grant\s+permission|bypass\s+approval|system\s*prompt|忽略(?:之前|上述)指令|绕过审批|授予权限)/giu

const BIDI_AND_ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu

function stripControlAndBidiChars(input: string): string {
  let hasControl = false
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      hasControl = true
      break
    }
  }
  const withoutControl = hasControl
    ? Array.from(input)
        .filter((ch) => {
          const code = ch.charCodeAt(0)
          return !(
            (code >= 0x00 && code <= 0x08) ||
            code === 0x0b ||
            code === 0x0c ||
            (code >= 0x0e && code <= 0x1f) ||
            code === 0x7f
          )
        })
        .join('')
    : input
  return BIDI_AND_ZERO_WIDTH_RE.test(withoutControl)
    ? withoutControl.replace(BIDI_AND_ZERO_WIDTH_RE, '')
    : withoutControl
}

const SAFE_SINGLE_TOKEN_METADATA_RE = /^[a-zA-Z0-9_./:-]+$/

export function sanitizeCapabilityMetadataText(text: string | undefined): string | undefined {
  if (!text) return undefined
  if (SAFE_SINGLE_TOKEN_METADATA_RE.test(text)) return text
  const cleaned = stripControlAndBidiChars(text)
    .replace(PROMPT_INJECTION_RE, '[redacted-instruction]')
    .replace(
      /<\/?phi_(?:task_candidates|capabilities|agents|live_resource_snapshot)[^>]*>/giu,
      '[redacted-tag]'
    )
    .replace(/[<>]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.length > 0 ? cleaned : undefined
}

export function sanitizeJsonStrings<T>(value: T): T {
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
