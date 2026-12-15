export type CapabilityKind =
  | 'wrapper'
  | 'skill'
  | 'mcp'
  | 'plugin'
  | 'specialist'
  | 'script'
  | 'inspect'

export type CapabilitySource =
  | 'builtin'
  | 'project'
  | 'plugin'
  | 'official_package'
  | 'local_custom'

export type ExecutionLocality =
  | 'worker_local'
  | 'target_bound'
  | 'desktop_remote_safe'
  | 'desktop_host_bound'
  | 'remote_worker_supported'

export type CapabilityAvailability = 'callable' | 'activatable' | 'installable' | 'unavailable'

export type DiscoveryRole =
  | 'main'
  | 'PlanStep'
  | 'PlanInspect'
  | 'PlanReview'
  | 'ScientificAudit'
  | 'Specialist'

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

export const SYNONYM_GROUPS: readonly (readonly string[])[] = [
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

export const GENERIC_TABULAR_EXTENSIONS = new Set([
  'csv',
  'tsv',
  'csv.gz',
  'tsv.gz',
  'parquet',
  'h5',
  'hdf5'
])
