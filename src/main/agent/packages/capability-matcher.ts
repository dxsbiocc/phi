export interface CapabilityMatchEntry {
  id: string
  title: string
  summary: string
  category?: string
  domain?: string
  tags?: readonly string[]
  keywords?: readonly string[]
  aliases?: readonly string[]
  tools?: readonly string[]
  type?: string
}

export interface NormalizedCapabilityQuery {
  asciiTokens: string[]
  cjkPhrases: string[]
  expandedConcepts: string[][]
}

interface DomainConcept {
  zh: readonly string[]
  en: readonly string[]
}

const HARD_STOP_WORDS = new Set(
  (
    'the for and with use run make do help please to of in on at by from is are was be this that ' +
    'my me can you want need how about or not no nor only all any as if it its an so up but into ' +
    'out your our their than then also just such must should may will would could have has had ' +
    'using used code standard rule rules task output outputs input inputs result results'
  ).split(' ')
)

const SOFT_STOP_WORDS = new Set(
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
const GENERIC_SUPPORT_WORDS = new Set(
  (
    'reference references identify info sample samples format formats local module modules fetch ' +
    'split merge filter filters check checks find clean custom query queries lookup convert ' +
    'conversion report reports table tables matrix matrices parse parser name names list lists ' +
    'group groups control controls test tests study studies source sources model models score ' +
    'scores value values type types status summary update create build prepare preprocess ' +
    'upgrade download annotation annotations general primary default'
  ).split(' ')
)

const DOMAIN_CONCEPTS: readonly DomainConcept[] = [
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

const ZH_ENTRIES: ReadonlyArray<{ phrase: string; concept: DomainConcept }> =
  DOMAIN_CONCEPTS.flatMap((concept) => concept.zh.map((phrase) => ({ phrase, concept }))).sort(
    (a, b) => b.phrase.length - a.phrase.length
  )

const EN_CONCEPT_MAP = new Map<string, DomainConcept[]>()
for (const concept of DOMAIN_CONCEPTS) {
  for (const term of concept.en) {
    const list = EN_CONCEPT_MAP.get(term) ?? []
    list.push(concept)
    EN_CONCEPT_MAP.set(term, list)
  }
}

const CJK_FILLER_RE =
  /帮我|请问|请|一下|做个|做一个|进行|使用|分析|数据|文件|工具|怎么|如何|查找|搜索|安装|一个|这个|那个|我的|的|做|用/g

interface CjkMatchState {
  phrases: string[]
  concepts: DomainConcept[]
  seenPhrases: Set<string>
  seenConcepts: Set<DomainConcept>
  covered: Uint8Array
}

function isRangeCovered(covered: Uint8Array, start: number, length: number): boolean {
  for (let i = start; i < start + length; i += 1) {
    if (!covered[i]) return false
  }
  return true
}

function hasAnyCovered(covered: Uint8Array, start: number, length: number): boolean {
  for (let i = start; i < start + length; i += 1) {
    if (covered[i]) return true
  }
  return false
}

function matchZhEntry(
  query: string,
  phrase: string,
  concept: DomainConcept,
  state: CjkMatchState
): void {
  let from = 0
  while (from < query.length) {
    const idx = query.indexOf(phrase, from)
    if (idx === -1) break
    from = idx + phrase.length
    if (isRangeCovered(state.covered, idx, phrase.length)) continue
    state.covered.fill(1, idx, idx + phrase.length)
    if (!state.seenPhrases.has(phrase)) {
      state.seenPhrases.add(phrase)
      state.phrases.push(phrase)
    }
    if (!state.seenConcepts.has(concept)) {
      state.seenConcepts.add(concept)
      state.concepts.push(concept)
    }
  }
}

function extractCjkMatches(query: string): { phrases: string[]; concepts: DomainConcept[] } {
  const state: CjkMatchState = {
    phrases: [],
    concepts: [],
    seenPhrases: new Set<string>(),
    seenConcepts: new Set<DomainConcept>(),
    covered: new Uint8Array(query.length)
  }

  for (const { phrase, concept } of ZH_ENTRIES) {
    matchZhEntry(query, phrase, concept, state)
  }

  for (const match of query.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0]
    const start = match.index ?? 0
    if (hasAnyCovered(state.covered, start, run.length)) continue
    for (const chunk of run.split(CJK_FILLER_RE)) {
      if (chunk.length >= 2 && !state.seenPhrases.has(chunk)) {
        state.seenPhrases.add(chunk)
        state.phrases.push(chunk)
      }
    }
  }

  return { phrases: state.phrases, concepts: state.concepts }
}

const PARENTHETICAL_EXAMPLE_ASCII_RE =
  /\(\s*(?:such\s+as\b|e\.g\.?(?=\s|,|:|$)|for\s+example\b|for\s+instance\b|例如|比如|如(?!果))(?:\([^()]*\)|[^()])*\)/gi

const PARENTHETICAL_EXAMPLE_CJK_RE =
  /（\s*(?:such\s+as\b|e\.g\.?(?=\s|,|:|$)|for\s+example\b|for\s+instance\b|例如|比如|如(?!果))(?:（[^（）]*）|\([^()]*\)|[^（）])*）/gi

const NEGATED_CLAUSE_RE =
  /(?:\b(?:do\s+not|don['’]t|must\s+not|mustn['’]t|should\s+not|shouldn['’]t|never|avoid|without)\s+|(?:不要重新|不要|禁止|无需|不用|请勿|切勿))[^,.;:!?\n，。；：！？]*(?:\.[a-z0-9][^,.;:!?\n，。；：！？]*)*/gi

/**
 * Strip non-requested illustrative example parentheticals and negated prohibition clauses before
 * tokenizing so prohibitions (e.g. "Don't run STAR") and examples (e.g. "(such as BLAST)") do not
 * trigger capability matches while preserving non-negated clauses and non-example parentheses.
 */
function preprocessCapabilityQuery(query: string): string {
  return query
    .replace(PARENTHETICAL_EXAMPLE_ASCII_RE, ' ')
    .replace(PARENTHETICAL_EXAMPLE_CJK_RE, ' ')
    .replace(NEGATED_CLAUSE_RE, ' ')
}

export interface PreparedCapabilityQuery {
  readonly trimmed: string
  readonly asciiTokens: readonly string[]
  readonly cjkPhrases: readonly string[]
  readonly cjkPhraseToConcept: ReadonlyMap<string, DomainConcept>
}

export interface CapabilityMatchDetail {
  readonly score: number
  readonly distinctiveScore: number
  readonly distinctiveMatchedUnits: number
  readonly matchedId: boolean
  readonly matchedTitleOrMeta: boolean
  readonly exactIdMatch: boolean
  readonly matchedIdTerms: readonly string[]
}

function extractAsciiTokens(query: string, hasCjkPhrases: boolean): string[] {
  const lower = query.toLowerCase()
  const compoundMatches = lower.match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g) ?? []
  const expandedRaw: string[] = []
  const pushValid = (part: string): void => {
    if (part.length >= 2 && !HARD_STOP_WORDS.has(part)) expandedRaw.push(part)
  }
  for (const token of compoundMatches) {
    pushValid(token)
    if (!token.includes('-') && !token.includes('_')) continue
    const parts = token.split(/[-_]/)
    if (parts.length >= 2 && parts.length <= 3) {
      const joined = parts.join('')
      if (joined.length >= 4) pushValid(joined)
    }
    for (const part of parts) pushValid(part)
  }
  const substantiveAscii = expandedRaw.filter((token) => !SOFT_STOP_WORDS.has(token))
  const chosenAscii = substantiveAscii.length > 0 || hasCjkPhrases ? substantiveAscii : expandedRaw
  return [...new Set(chosenAscii)]
}

export function normalizeCapabilityQuery(query: string): NormalizedCapabilityQuery {
  const cleaned = preprocessCapabilityQuery(query)
  const { phrases: cjkPhrases, concepts: cjkConcepts } = extractCjkMatches(cleaned)
  const asciiTokens = extractAsciiTokens(cleaned, cjkPhrases.length > 0)

  const conceptSet = new Set<DomainConcept>(cjkConcepts)
  for (const token of asciiTokens) {
    for (const concept of EN_CONCEPT_MAP.get(token) ?? []) conceptSet.add(concept)
  }
  const expandedConcepts = [...conceptSet].map((concept) => [...concept.en])

  return { asciiTokens, cjkPhrases, expandedConcepts }
}

export function prepareCapabilityQuery(query: string): PreparedCapabilityQuery {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) {
    return { trimmed: '', asciiTokens: [], cjkPhrases: [], cjkPhraseToConcept: new Map() }
  }
  const cleaned = preprocessCapabilityQuery(query)
  const { phrases: cjkPhrases, concepts: cjkConcepts } = extractCjkMatches(cleaned)
  const asciiTokens = extractAsciiTokens(cleaned, cjkPhrases.length > 0)
  const cjkPhraseToConcept = new Map<string, DomainConcept>()
  for (const concept of cjkConcepts) {
    for (const zh of concept.zh) cjkPhraseToConcept.set(zh, concept)
  }
  return { trimmed, asciiTokens, cjkPhrases, cjkPhraseToConcept }
}

function isAsciiWordChar(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
}

function fieldContainsTerm(haystack: string, term: string): boolean {
  if (!haystack || !term) return false
  if (/[\u4e00-\u9fff]/.test(term)) return haystack.includes(term)
  let from = 0
  while (from <= haystack.length - term.length) {
    const idx = haystack.indexOf(term, from)
    if (idx === -1) return false
    const leftOk = idx === 0 || !isAsciiWordChar(haystack.charCodeAt(idx - 1))
    const rightPos = idx + term.length
    const rightOk = rightPos === haystack.length || !isAsciiWordChar(haystack.charCodeAt(rightPos))
    if (leftOk && rightOk) return true
    from = idx + 1
  }
  return false
}

interface TermFieldScore {
  score: number
  matchedId: boolean
  matchedTitleOrMeta: boolean
  matchedIdTerms: readonly string[]
}

function scoreTerms(
  fields: { id: string; meta: string; title: string; summary: string },
  terms: readonly string[]
): TermFieldScore {
  let score = 0
  const matchedIdTerms = terms.filter((term) => fieldContainsTerm(fields.id, term))
  const matchedId = matchedIdTerms.length > 0
  const matchedMeta = terms.some((term) => fieldContainsTerm(fields.meta, term))
  const matchedTitle = terms.some((term) => fieldContainsTerm(fields.title, term))
  const matchedSummary = terms.some((term) => fieldContainsTerm(fields.summary, term))
  if (matchedId) score += 12
  if (matchedMeta) score += 8
  if (matchedTitle) score += 8
  if (matchedSummary) score += 3
  return { score, matchedId, matchedTitleOrMeta: matchedMeta || matchedTitle, matchedIdTerms }
}

const ZERO_MATCH_DETAIL: CapabilityMatchDetail = {
  score: 0,
  distinctiveScore: 0,
  distinctiveMatchedUnits: 0,
  matchedId: false,
  matchedTitleOrMeta: false,
  exactIdMatch: false,
  matchedIdTerms: []
}

const GEO_ACCESSION_RE = /^(?:gse|gsm)\d+$/
const SRA_STUDY_ACCESSION_RE = /^(?:srp|srx|erp|erx|drp|drx|prjna|prjeb|prjdb)\d+$/
const SRA_RUN_ACCESSION_RE = /^(?:srr|err|drr)\d+$/
const NCBI_ASSEMBLY_ACCESSION_RE = /^gc[af]_\d+$/

function resolveAccessionConceptTerms(token: string): readonly string[] | undefined {
  if (GEO_ACCESSION_RE.test(token)) return ['geo', 'sra', 'gse']
  if (SRA_STUDY_ACCESSION_RE.test(token)) return ['sra', 'ena', 'srp']
  if (SRA_RUN_ACCESSION_RE.test(token)) return ['sra', 'ena', 'fastq']
  if (NCBI_ASSEMBLY_ACCESSION_RE.test(token)) return ['reference-genome-fetch', 'ncbi', 'genome']
  return undefined
}

function collectDirectAsciiTerms(token: string, entryId: string): string[] {
  const alias = normalizeToolFamilyAlias(token)
  const directTerms = [token]
  if (alias && alias !== token) directTerms.push(alias)
  if (isSafeToolPrefixMatch(token, entryId) && !directTerms.includes(entryId)) {
    directTerms.push(entryId)
  }
  return directTerms
}

function scoreDistinctiveAsciiToken(
  fields: { id: string; meta: string; title: string; summary: string },
  token: string
): TermFieldScore {
  const direct = scoreTerms(fields, collectDirectAsciiTerms(token, fields.id))
  if (direct.matchedId) return direct

  const conceptSynonyms = EN_CONCEPT_MAP.get(token)?.flatMap((concept) => concept.en)
  if (direct.matchedTitleOrMeta) {
    if (
      conceptSynonyms &&
      conceptSynonyms.length > 0 &&
      scoreTerms(fields, conceptSynonyms).matchedId
    ) {
      return { ...direct, score: direct.score + 6 }
    }
    return direct
  }

  const synonyms =
    conceptSynonyms && conceptSynonyms.length > 0
      ? conceptSynonyms
      : resolveAccessionConceptTerms(token)
  if (!synonyms || synonyms.length === 0) return direct
  const syn = scoreTerms(fields, synonyms)
  const synScore = syn.score * 0.5
  return synScore > direct.score ? { ...syn, score: synScore } : direct
}

function buildEntryMatchFields(entry: CapabilityMatchEntry): {
  id: string
  meta: string
  title: string
  summary: string
} {
  return {
    id: entry.id.toLowerCase(),
    meta: [
      entry.category ?? '',
      entry.domain ?? '',
      ...(entry.tags ?? []),
      ...(entry.keywords ?? []),
      ...(entry.aliases ?? []),
      ...(entry.tools ?? [])
    ]
      .join(' ')
      .toLowerCase(),
    title: entry.title.toLowerCase(),
    summary: entry.summary.toLowerCase()
  }
}

function computeExactMatchBonus(
  entry: CapabilityMatchEntry,
  entryId: string,
  trimmedQuery: string
): number {
  if (entryId === trimmedQuery) return 100
  const exactAliasMatch =
    (entry.aliases ?? []).some((alias) => alias.toLowerCase() === trimmedQuery) ||
    (entry.tools ?? []).some((tool) => tool.toLowerCase() === trimmedQuery)
  return exactAliasMatch ? 80 : 0
}

export function analyzePreparedCapabilityMatch(
  prepared: PreparedCapabilityQuery,
  entry: CapabilityMatchEntry
): CapabilityMatchDetail {
  if (!prepared.trimmed) return ZERO_MATCH_DETAIL

  const fields = buildEntryMatchFields(entry)
  const exactIdBonus = computeExactMatchBonus(entry, fields.id, prepared.trimmed)

  let distinctiveRawScore = 0
  let distinctiveMatchedUnits = 0
  let genericRawScore = 0
  let matchedId = exactIdBonus > 0
  let matchedTitleOrMeta = false
  const matchedIdTermSet = new Set<string>()

  const recordDistinctive = (unit: TermFieldScore): void => {
    if (unit.score <= 0) return
    distinctiveRawScore += unit.score
    distinctiveMatchedUnits += 1
    matchedId ||= unit.matchedId
    matchedTitleOrMeta ||= unit.matchedTitleOrMeta
    for (const term of unit.matchedIdTerms) matchedIdTermSet.add(term)
  }

  for (const token of prepared.asciiTokens) {
    if (GENERIC_SUPPORT_WORDS.has(token)) {
      genericRawScore += scoreTerms(fields, [token]).score
      continue
    }
    recordDistinctive(scoreDistinctiveAsciiToken(fields, token))
  }

  for (const phrase of prepared.cjkPhrases) {
    const concept = prepared.cjkPhraseToConcept.get(phrase)
    recordDistinctive(scoreTerms(fields, concept ? [phrase, ...concept.en] : [phrase]))
  }

  if (exactIdBonus === 0 && distinctiveMatchedUnits === 0) return ZERO_MATCH_DETAIL

  const supportScore =
    distinctiveRawScore > 0
      ? Math.min(genericRawScore * 0.35, distinctiveRawScore * 0.5)
      : genericRawScore * 0.35
  const coverageMultiplier =
    distinctiveMatchedUnits > 1 ? Math.min(2, 1 + 0.2 * (distinctiveMatchedUnits - 1)) : 1
  const score = exactIdBonus + Math.round((distinctiveRawScore + supportScore) * coverageMultiplier)
  return {
    score,
    distinctiveScore: Math.round(distinctiveRawScore),
    distinctiveMatchedUnits,
    matchedId,
    matchedTitleOrMeta,
    exactIdMatch: exactIdBonus > 0,
    matchedIdTerms: [...matchedIdTermSet]
  }
}

export function scorePreparedCapabilityMatch(
  prepared: PreparedCapabilityQuery,
  entry: CapabilityMatchEntry
): number {
  return analyzePreparedCapabilityMatch(prepared, entry).score
}

export function scoreCapabilityMatch(query: string, entry: CapabilityMatchEntry): number {
  return scorePreparedCapabilityMatch(prepareCapabilityQuery(query), entry)
}

export interface CapabilitySearchIndex<T extends CapabilityMatchEntry = CapabilityMatchEntry> {
  readonly entries: readonly T[]
  readonly docCount: number
  readonly avgDocLength: number
  readonly docLengths: readonly number[]
  readonly postings: ReadonlyMap<string, ReadonlyMap<number, number>>
}

const INDEX_TOKEN_RE = /[a-z0-9]+(?:[/._+-][a-z0-9]+)*\+?|[\u4e00-\u9fff]{2,}/gu
const ASCII_COMPOUND_QUERY_RE = /^[a-z0-9]+(?:[/._+-][a-z0-9]+)*\+?$/

function cjkBigrams(run: string): string[] {
  const grams: string[] = []
  for (let i = 0; i <= run.length - 2; i += 1) {
    grams.push(run.slice(i, i + 2))
  }
  return grams
}

function addIndexToken(token: string, out: Set<string>, minLength = 2): void {
  if (token.length >= minLength && !HARD_STOP_WORDS.has(token)) out.add(token)
}

function expandAsciiTokenForIndex(raw: string, out: Set<string>): void {
  addIndexToken(raw, out)
  if (raw.endsWith('+') && raw.length >= 3) addIndexToken(raw.slice(0, -1), out)
  if (raw.includes('/')) {
    for (const seg of raw.split('/')) addIndexToken(seg, out)
  }
  if (/[/\-_.]/.test(raw)) {
    const parts = raw.split(/[/\-_.]+/)
    for (const sub of parts) addIndexToken(sub, out)
    if (!raw.includes('/') && !raw.includes('.') && parts.length >= 2 && parts.length <= 3) {
      addIndexToken(parts.join(''), out, 4)
    }
  }
  const versionedMatch = /^([a-z][a-z0-9_-]*?)\d+$/.exec(raw)
  if (versionedMatch) addIndexToken(versionedMatch[1]!, out, 3)
}

function collectEmittedIndexTokens(raw: string): Set<string> {
  const emitted = new Set<string>()
  if (/^[\u4e00-\u9fff]/.test(raw)) {
    emitted.add(raw)
    if (raw.length > 2) {
      for (const gram of cjkBigrams(raw)) emitted.add(gram)
    }
    return emitted
  }
  expandAsciiTokenForIndex(raw, emitted)
  return emitted
}

function indexTokensForEntry(entry: CapabilityMatchEntry): string[] {
  const weighted: string[] = []
  const addTokens = (text: string | undefined, weight: number): void => {
    if (!text) return
    const normalized = text.toLowerCase()
    const matches = normalized.match(INDEX_TOKEN_RE)
    if (!matches) return
    for (const raw of matches) {
      for (const token of collectEmittedIndexTokens(raw)) {
        for (let i = 0; i < weight; i += 1) weighted.push(token)
      }
    }
  }
  addTokens(entry.id, 3)
  for (const alias of entry.aliases ?? []) addTokens(alias, 3)
  for (const tool of entry.tools ?? []) addTokens(tool, 3)
  for (const kw of entry.keywords ?? []) addTokens(kw, 2)
  for (const tag of entry.tags ?? []) addTokens(tag, 2)
  addTokens(entry.domain, 2)
  addTokens(entry.category, 1)
  addTokens(entry.title, 2)
  addTokens(entry.summary, 1)
  return weighted
}

function expandSearchQueryTerms(prepared: PreparedCapabilityQuery): {
  directTerms: Set<string>
  synonymTerms: Set<string>
} {
  const directTerms = new Set<string>()
  const synonymTerms = new Set<string>()
  const addTermWithParts = (raw: string, target: Set<string>): void => {
    const normalized = raw.trim().toLowerCase()
    if (!normalized) return
    if (/\s/.test(normalized)) {
      for (const word of normalized.split(/\s+/)) {
        expandAsciiTokenForIndex(word, target)
      }
      return
    }
    expandAsciiTokenForIndex(normalized, target)
  }

  if (ASCII_COMPOUND_QUERY_RE.test(prepared.trimmed)) {
    addTermWithParts(prepared.trimmed, directTerms)
    const trimmedAlias = normalizeToolFamilyAlias(prepared.trimmed)
    if (trimmedAlias) addTermWithParts(trimmedAlias, directTerms)
  }

  for (const token of prepared.asciiTokens) {
    addTermWithParts(token, directTerms)
    const alias = normalizeToolFamilyAlias(token)
    if (alias) addTermWithParts(alias, directTerms)
    for (const concept of EN_CONCEPT_MAP.get(token) ?? []) {
      for (const syn of concept.en) addTermWithParts(syn, synonymTerms)
    }
    for (const accTerm of resolveAccessionConceptTerms(token) ?? []) {
      addTermWithParts(accTerm, synonymTerms)
    }
  }

  for (const phrase of prepared.cjkPhrases) {
    directTerms.add(phrase)
    if (phrase.length > 2) {
      for (const gram of cjkBigrams(phrase)) directTerms.add(gram)
    }
    const concept = prepared.cjkPhraseToConcept.get(phrase)
    if (concept) {
      for (const syn of concept.en) addTermWithParts(syn, synonymTerms)
    }
  }

  for (const term of directTerms) synonymTerms.delete(term)
  return { directTerms, synonymTerms }
}

/** Builds an in-memory inverted BM25 index over capability entries for O(K) search. */
export function createCapabilitySearchIndex<T extends CapabilityMatchEntry>(
  entries: readonly T[]
): CapabilitySearchIndex<T> {
  const postings = new Map<string, Map<number, number>>()
  const docLengths: number[] = []
  let totalLength = 0

  for (let docIdx = 0; docIdx < entries.length; docIdx += 1) {
    const tokens = indexTokensForEntry(entries[docIdx]!)
    docLengths.push(tokens.length)
    totalLength += tokens.length
    for (const token of tokens) {
      let docMap = postings.get(token)
      if (!docMap) {
        docMap = new Map()
        postings.set(token, docMap)
      }
      docMap.set(docIdx, (docMap.get(docIdx) ?? 0) + 1)
    }
  }

  return {
    entries,
    docCount: entries.length,
    avgDocLength: entries.length > 0 ? totalLength / entries.length : 1,
    docLengths,
    postings
  }
}

function collectCandidateDocIndices<T extends CapabilityMatchEntry>(
  index: CapabilitySearchIndex<T>,
  directTerms: ReadonlySet<string>,
  synonymTerms: ReadonlySet<string>
): number[] {
  const candidateDocs = new Set<number>()
  for (const terms of [directTerms, synonymTerms]) {
    for (const term of terms) {
      const posting = index.postings.get(term)
      if (!posting) continue
      for (const docIdx of posting.keys()) candidateDocs.add(docIdx)
    }
  }
  return candidateDocs.size > 0 ? [...candidateDocs] : index.entries.map((_entry, idx) => idx)
}

function computeBm25Score<T extends CapabilityMatchEntry>(
  index: CapabilitySearchIndex<T>,
  docIdx: number,
  directTerms: ReadonlySet<string>,
  synonymTerms: ReadonlySet<string>
): number {
  const k1 = 1.2
  const b = 0.75
  let bm25 = 0
  const dl = index.docLengths[docIdx] ?? 1
  const addTerms = (terms: ReadonlySet<string>, weight: number): void => {
    for (const term of terms) {
      const posting = index.postings.get(term)
      const tf = posting?.get(docIdx) ?? 0
      if (tf <= 0 || !posting) continue
      const df = posting.size
      const idf = Math.log(1 + (index.docCount - df + 0.5) / (df + 0.5))
      bm25 +=
        weight *
        idf *
        ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / Math.max(1, index.avgDocLength))))
    }
  }
  addTerms(directTerms, 1)
  // Discount concept-expanded siblings so direct tool queries (e.g. "STAR", "salmon")
  // are never outranked by unrelated sibling aligners (e.g. "hisat2-align").
  addTerms(synonymTerms, 0.2)
  return bm25
}

/**
 * Ranks entries using manifest-driven BM25 inverted lookup combined with exact/domain
 * capability matching. Runs in O(K) over matching posting lists rather than scanning all terms.
 */
export function searchCapabilityIndex<T extends CapabilityMatchEntry>(
  index: CapabilitySearchIndex<T>,
  query: string,
  limit = 10
): Array<{ entry: T; score: number }> {
  const prepared = prepareCapabilityQuery(query)
  if (!prepared.trimmed || index.docCount === 0) return []

  const { directTerms, synonymTerms } = expandSearchQueryTerms(prepared)
  const scored: Array<{ entry: T; score: number }> = []
  const indicesToScore = collectCandidateDocIndices(index, directTerms, synonymTerms)

  for (const docIdx of indicesToScore) {
    const entry = index.entries[docIdx]!
    const detail = analyzePreparedCapabilityMatch(prepared, entry)
    if (detail.score <= 0) continue
    const combined =
      detail.score + Math.round(computeBm25Score(index, docIdx, directTerms, synonymTerms) * 4)
    if (combined > 0) scored.push({ entry, score: combined })
  }

  scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id, 'en'))
  return scored.slice(0, Math.max(1, limit))
}
