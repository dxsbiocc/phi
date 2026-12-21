/**
 * Static Domain Concepts, Stop-Word Dictionaries & Tool-Family Aliases for Capability Matching.
 *
 * Pure zero-dependency lookup tables shared by `capability-matcher.ts` and `active-wrapper-guard.ts`.
 */

export interface DomainConcept {
  readonly zh: readonly string[]
  readonly en: readonly string[]
}

export const HARD_STOP_WORDS = new Set(
  (
    'the for and with use run make do help please to of in on at by from is are was be this that ' +
    'my me can you want need how about or not no nor only all any as if it its an so up but into ' +
    'out your our their than then also just such must should may will would could have has had ' +
    'using used code standard rule rules task output outputs input inputs result results'
  ).split(' ')
)

export const SOFT_STOP_WORDS = new Set(
  'data file files analysis analyze bioinformatics tool tools package module skill workflow seq'.split(
    ' '
  )
)

/**
 * Generic structural/action/metadata words that frequently appear in both user prompts and
 * compound capability IDs/titles (e.g. `reference-genome-fetch`, `refsolver-identify`,
 * `samplesheetparser-info`). They may add bounded supporting score only when at least one
 * distinctive domain/tool term also matches.
 */
export const GENERIC_SUPPORT_WORDS = new Set(
  (
    'reference references identify info sample samples format formats local module modules fetch ' +
    'split merge filter filters check checks find clean custom query queries lookup convert ' +
    'conversion report reports table tables matrix matrices parse parser name names list lists ' +
    'group groups control controls test tests study studies source sources model models score ' +
    'scores value values type types status summary update create build prepare preprocess ' +
    'upgrade download annotation annotations general primary default cross validation validate ' +
    'method methods feature features selection verify verification evaluate evaluation performance ' +
    'metric metrics multi step'
  ).split(' ')
)

export const DOMAIN_CONCEPTS: readonly DomainConcept[] = [
  {
    zh: ['差异表达', '差异基因', '差异分析'],
    en: ['deseq2', 'edger', 'differential', 'expression', 'deg']
  },
  {
    zh: ['单细胞'],
    en: [
      'scrnaseq',
      'scrna',
      'single-cell',
      'single cell',
      '10x',
      'cellranger',
      'starsolo',
      'seurat',
      'scanpy',
      'anndata'
    ]
  },
  { zh: ['空间转录组', '空间组学'], en: ['spatial', 'visium', 'squidpy'] },
  { zh: ['转录组'], en: ['rnaseq', 'rna-seq', 'rna', 'transcriptome', 'salmon', 'star', 'hisat2'] },
  { zh: ['富集', '通路'], en: ['enrichment', 'ora', 'gsea', 'pathway', 'go', 'kegg', 'reactome'] },
  { zh: ['质控', '质量控制'], en: ['qc', 'fastqc', 'multiqc', 'trimming', 'fastp'] },
  {
    zh: ['基因组', '全基因组', '外显子', '测序'],
    en: ['genome', 'genomics', 'wgs', 'wes', 'fastq', 'bam']
  },
  { zh: ['变异', '突变', '体细胞'], en: ['variant', 'vcf', 'snv', 'gatk', 'bcftools', 'mutation'] },
  {
    zh: ['比对', '序列比对'],
    en: ['align', 'alignment', 'bwa', 'bowtie', 'star', 'minimap2', 'blast']
  },
  {
    zh: ['蛋白结构', '蛋白质', '蛋白', '结构预测'],
    en: ['protein', 'uniprot', 'pdb', 'alphafold', 'esm']
  },
  { zh: ['蛋白质组'], en: ['proteomics', 'mass-spec', 'maxquant'] },
  {
    zh: ['文献', '论文', '综述'],
    en: ['literature', 'pubmed', 'biorxiv', 'europepmc', 'scholar', 'paper']
  },
  { zh: ['临床试验', '临床', '试验'], en: ['clinical', 'trial', 'clinicaltrials'] },
  { zh: ['代谢组'], en: ['metabolomics', 'metabolite', 'xcms'] },
  { zh: ['火山图'], en: ['volcano', 'plot', 'visualization'] },
  { zh: ['热图'], en: ['heatmap', 'plot', 'visualization'] },
  {
    zh: ['绘图', '可视化', '画图', '图表'],
    en: ['plot', 'visualization', 'volcano', 'heatmap', 'figure']
  },
  { zh: ['药物', '化合物', '小分子'], en: ['drug', 'chembl', 'pubchem', 'compound', 'rdkit'] },
  { zh: ['基因'], en: ['gene', 'ensembl', 'ncbi', 'entrez'] },
  {
    zh: ['测序数据下载', '原始数据下载', '数据下载', '数据获取', '下载'],
    en: [
      'sra-fastq-fetch',
      'sra_fastq_fetch',
      'sra',
      'ena',
      'fastq',
      'download',
      'prefetch',
      'sratools',
      'fasterqdump',
      'fasterq-dump'
    ]
  },
  {
    zh: ['测序元数据', '元数据', '元信息', '样本表', '样本信息'],
    en: ['metadata', 'pysradb', 'accession', 'accessions', 'srx', 'gsm']
  },
  {
    zh: [],
    en: ['geo', 'pysradb', 'gse', 'srp']
  },
  {
    zh: ['参考基因组', '基因组注释', '参考序列'],
    en: [
      'reference-genome-fetch',
      'reference_genome_fetch',
      'gencode',
      'ensembl',
      'hg38',
      'hg19',
      'mm10',
      'mm39',
      'grch38',
      'grcm38',
      'grcm39',
      'gtf',
      'gff3',
      'tx2gene'
    ]
  },
  {
    zh: ['受控访问', '受控数据'],
    en: [
      'dbgap',
      'ngc',
      'cart',
      'jwt',
      'prefetch',
      'fasterq-dump',
      'fasterqdump',
      'fastq-dump',
      'sra-tools',
      'sratools'
    ]
  },
  { zh: ['分子对接', '对接'], en: ['docking', 'vina', 'ligand'] },
  { zh: ['分子动力学'], en: ['gromacs', 'openmm', 'molecular dynamics'] },
  { zh: ['宏基因组', '微生物组'], en: ['metagenomics', 'microbiome', 'kraken', 'qiime'] },
  { zh: ['甲基化'], en: ['methylation', 'bisulfite', 'bismark'] },
  { zh: ['染色质开放性', '开放染色质'], en: ['atacseq', 'atac-seq', 'atac', 'chromatin', 'peaks'] },
  { zh: ['染色质'], en: ['chromatin', 'atac', 'chip', 'peaks', 'macs'] },
  { zh: ['聚类', '降维'], en: ['cluster', 'clustering', 'umap', 'tsne', 'pca'] },
  { zh: ['细胞注释', '注释'], en: ['annotation', 'celltype', 'celltypist'] },
  { zh: ['拟时序', '发育轨迹', '轨迹'], en: ['trajectory', 'pseudotime', 'monocle', 'velocity'] },
  { zh: ['生存分析', '生存曲线'], en: ['survival', 'kaplan', 'cox'] },
  { zh: ['系统发育', '进化树', '进化'], en: ['phylogeny', 'evolution', 'iqtree', 'raxml'] },
  { zh: ['基因组组装', '组装'], en: ['assembly', 'spades', 'megahit'] },
  {
    zh: [
      '细菌',
      '菌种',
      '菌种鉴定',
      '物种鉴定',
      '菌株',
      '微生物鉴定',
      '16s',
      '同源比对',
      '序列检索'
    ],
    en: [
      'bacteria',
      'bacterial',
      'species',
      'taxonomy',
      'taxonomic',
      '16s',
      'rrna',
      'blast',
      'blastn',
      'blastp',
      'makeblastdb',
      'update_blastdb',
      'homology',
      'homolog',
      'kraken',
      'kraken2',
      'ani',
      'fastani',
      'isolate',
      'microbe',
      'microbial'
    ]
  },
  { zh: ['免疫组库', '免疫'], en: ['immune', 'tcr', 'bcr', 'airr'] },
  {
    zh: ['孟德尔随机化', '因果推断'],
    en: ['mendelian', 'randomization', 'mendelian-randomization', 'gwas']
  },
  {
    zh: ['论文润色', '语言润色', '润色', '学术润色'],
    en: ['manuscript-polishing', 'polishing', 'polish', 'proofread', 'editing']
  },
  {
    zh: ['论文写作', '撰写论文', '学术写作'],
    en: ['manuscript-writing', 'manuscript', 'writing', 'drafting']
  },
  {
    zh: ['模拟审稿', '审稿', '同行评审'],
    en: ['manuscript-review', 'peer-review', 'reviewer', 'review']
  },
  {
    zh: ['文献综述', '系统综述', '系统性文献综述'],
    en: ['literature-review', 'systematic', 'literature', 'review']
  },
  { zh: ['基金申请', '标书', '课题申请'], en: ['grant-proposal', 'grant', 'proposal'] },
  {
    zh: ['表观遗传', '表观组'],
    en: ['epigenomics', 'chromatin', 'methylation', 'chipseq', 'atacseq']
  },
  { zh: ['癌症基因组', '肿瘤基因组'], en: ['cbioportal', 'cancer-omics', 'oncology', 'somatic'] },
  { zh: ['基因编辑', '敲除'], en: ['crispr', 'grna', 'sgrna', 'knockout'] },
  {
    zh: ['数字病理', '病理切片', '病理'],
    en: ['computational-pathology', 'pathology', 'wsi', 'histology']
  },
  { zh: ['序列'], en: ['sequence', 'fasta', 'biopython'] }
]

const TOOL_SCRIPT_SUFFIX_RE = /\.(?:pl|py|sh)$/

const TOOL_SUBCOMMAND_TO_FAMILY: Readonly<Record<string, string>> = {
  blast: 'blast',
  blastn: 'blast',
  blastp: 'blast',
  blastx: 'blast',
  tblastn: 'blast',
  tblastx: 'blast',
  makeblastdb: 'blast',
  blastdbcmd: 'blast',
  update_blastdb: 'blast',
  rpsblast: 'blast',
  rpstblastn: 'blast',
  psiblast: 'blast',
  deltablast: 'blast',
  blast_formatter: 'blast',
  'blast-plus': 'blast',
  'blast+': 'blast',
  samtools: 'samtools',
  bcftools: 'bcftools',
  plot_vcfstats: 'bcftools',
  'plot-vcfstats': 'bcftools',
  vcfutils: 'bcftools',
  bedtools: 'bedtools',
  intersectbed: 'bedtools',
  mergebed: 'bedtools',
  coveragebed: 'bedtools',
  bamtobed: 'bedtools',
  bedtobam: 'bedtools',
  bamtofastq: 'bedtools',
  fastafrombed: 'bedtools',
  genomecoveragebed: 'bedtools',
  bowtie2: 'bowtie2',
  'bowtie2-build': 'bowtie2',
  'bowtie2-align': 'bowtie2',
  'bowtie2-align-s': 'bowtie2',
  'bowtie2-align-l': 'bowtie2',
  'bowtie2-inspect': 'bowtie2',
  fastqc: 'fastqc',
  multiqc: 'multiqc',
  minimap2: 'minimap2',
  paftools: 'minimap2',
  kraken2: 'kraken2',
  'kraken2-build': 'kraken2',
  'kraken2-inspect': 'kraken2',
  spades: 'spades',
  metaspades: 'spades',
  rnaspades: 'spades',
  plasmidspades: 'spades',
  coronaspades: 'spades',
  prokka: 'prokka',
  fastp: 'fastp',
  bwa: 'bwa',
  'bwa-mem2': 'bwa',
  salmon: 'salmon',
  star: 'star',
  'star-fusion': 'star',
  hisat2: 'hisat2',
  'hisat2-build': 'hisat2',
  'hisat2-inspect': 'hisat2',
  hisat2_extract_splice_sites: 'hisat2',
  hisat2_extract_exons: 'hisat2',
  iqtree: 'iqtree',
  iqtree2: 'iqtree',
  iqtree3: 'iqtree',
  featurecounts: 'subread',
  'subread-align': 'subread',
  fastani: 'fastani',
  'fasterq-dump': 'sratools',
  fasterqdump: 'sratools',
  'fastq-dump': 'sratools',
  fastqdump: 'sratools',
  prefetch: 'sratools',
  'sra-tools': 'sratools',
  sratools: 'sratools',
  'sra-fastq-fetch': 'sra-fastq-fetch',
  sra_fastq_fetch: 'sra-fastq-fetch',
  'reference-genome-fetch': 'reference-genome-fetch',
  reference_genome_fetch: 'reference-genome-fetch',
  pysradb: 'pysradb'
}

/**
 * Return true only when `token` extends `id` as a delimited or versioned tool variant rather than
 * an unrelated English word (for example `star-fusion`, `iqtree2`, `blast+` match, while `start`
 * and `learning` do not).
 */
export function isSafeToolPrefixMatch(token: string, id: string): boolean {
  if (token.length <= id.length || !token.startsWith(id)) return false
  return id.length >= 3 && /^[-_+\d]/.test(token.slice(id.length))
}

/**
 * Resolve a bioinformatics tool/subcommand token (e.g. `blastn`, `update_blastdb.pl`)
 * to its canonical wrapper family ID when known.
 */
export function normalizeToolFamilyAlias(token: string): string | undefined {
  const cleaned = token.trim().toLowerCase().replace(TOOL_SCRIPT_SUFFIX_RE, '')
  if (!cleaned) return undefined
  return Object.hasOwn(TOOL_SUBCOMMAND_TO_FAMILY, cleaned)
    ? TOOL_SUBCOMMAND_TO_FAMILY[cleaned]
    : undefined
}

export const ZH_ENTRIES: ReadonlyArray<{ phrase: string; concept: DomainConcept }> =
  DOMAIN_CONCEPTS.flatMap((concept) => concept.zh.map((phrase) => ({ phrase, concept }))).sort(
    (a, b) => b.phrase.length - a.phrase.length
  )

export const EN_CONCEPT_MAP = new Map<string, DomainConcept[]>()
for (const concept of DOMAIN_CONCEPTS) {
  for (const term of concept.en) {
    const list = EN_CONCEPT_MAP.get(term) ?? []
    list.push(concept)
    EN_CONCEPT_MAP.set(term, list)
  }
}
