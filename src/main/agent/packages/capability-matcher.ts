export interface CapabilityMatchEntry {
  id: string
  title: string
  summary: string
  category?: string
  tags?: readonly string[]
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

const HARD_STOP_WORDS = new Set([
  'the',
  'for',
  'and',
  'with',
  'use',
  'run',
  'make',
  'do',
  'help',
  'please',
  'to',
  'of',
  'in',
  'on',
  'at',
  'by',
  'from',
  'is',
  'are',
  'was',
  'be',
  'this',
  'that',
  'my',
  'me',
  'can',
  'you',
  'want',
  'need',
  'how',
  'about'
])

const SOFT_STOP_WORDS = new Set([
  'data',
  'file',
  'files',
  'analysis',
  'analyze',
  'tool',
  'tools',
  'package',
  'module',
  'skill',
  'workflow',
  'seq'
])

const DOMAIN_CONCEPTS: readonly DomainConcept[] = [
  {
    zh: ['差异表达', '差异基因', '差异分析'],
    en: ['deseq2', 'edger', 'differential', 'expression', 'deg']
  },
  { zh: ['单细胞'], en: ['scrna', 'single-cell', 'single cell', 'seurat', 'scanpy', 'anndata'] },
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
  { zh: ['数据获取', '下载'], en: ['sra', 'geo', 'download', 'prefetch'] },
  { zh: ['分子对接', '对接'], en: ['docking', 'vina', 'ligand'] },
  { zh: ['分子动力学'], en: ['gromacs', 'openmm', 'molecular dynamics'] },
  { zh: ['宏基因组', '微生物组'], en: ['metagenomics', 'microbiome', 'kraken', 'qiime'] },
  { zh: ['甲基化'], en: ['methylation', 'bisulfite', 'bismark'] },
  { zh: ['染色质', '开放染色质'], en: ['atac', 'chip', 'peaks', 'macs'] },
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
  fastani: 'fastani'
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

function extractCjkMatches(query: string): { phrases: string[]; concepts: DomainConcept[] } {
  const phrases: string[] = []
  const concepts: DomainConcept[] = []
  const seenPhrases = new Set<string>()
  const seenConcepts = new Set<DomainConcept>()
  const covered = new Uint8Array(query.length)

  for (const { phrase, concept } of ZH_ENTRIES) {
    let from = 0
    while (from < query.length) {
      const idx = query.indexOf(phrase, from)
      if (idx === -1) break
      let alreadyCovered = true
      for (let i = idx; i < idx + phrase.length; i += 1) {
        if (!covered[i]) {
          alreadyCovered = false
          break
        }
      }
      if (!alreadyCovered) {
        for (let i = idx; i < idx + phrase.length; i += 1) covered[i] = 1
        if (!seenPhrases.has(phrase)) {
          seenPhrases.add(phrase)
          phrases.push(phrase)
        }
        if (!seenConcepts.has(concept)) {
          seenConcepts.add(concept)
          concepts.push(concept)
        }
      }
      from = idx + phrase.length
    }
  }

  for (const match of query.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0]
    const start = match.index ?? 0
    let hasHit = false
    for (let i = start; i < start + run.length; i += 1) {
      if (covered[i]) {
        hasHit = true
        break
      }
    }
    if (hasHit) continue
    for (const chunk of run.split(CJK_FILLER_RE)) {
      if (chunk.length >= 2 && !seenPhrases.has(chunk)) {
        seenPhrases.add(chunk)
        phrases.push(chunk)
      }
    }
  }

  return { phrases, concepts }
}

export interface PreparedCapabilityQuery {
  readonly trimmed: string
  readonly asciiTokens: readonly string[]
  readonly cjkPhrases: readonly string[]
  readonly cjkPhraseToConcept: ReadonlyMap<string, DomainConcept>
}

function extractAsciiTokens(query: string, hasCjkPhrases: boolean): string[] {
  const lower = query.toLowerCase()
  const compoundMatches = lower.match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g) ?? []
  const expandedRaw: string[] = []
  for (const token of compoundMatches) {
    if (token.length >= 2 && !HARD_STOP_WORDS.has(token)) expandedRaw.push(token)
    if (token.includes('-') || token.includes('_')) {
      for (const part of token.split(/[-_]/)) {
        if (part.length >= 2 && !HARD_STOP_WORDS.has(part)) expandedRaw.push(part)
      }
    }
  }
  const substantiveAscii = expandedRaw.filter((token) => !SOFT_STOP_WORDS.has(token))
  const chosenAscii = substantiveAscii.length > 0 || hasCjkPhrases ? substantiveAscii : expandedRaw
  return [...new Set(chosenAscii)]
}

export function normalizeCapabilityQuery(query: string): NormalizedCapabilityQuery {
  const { phrases: cjkPhrases, concepts: cjkConcepts } = extractCjkMatches(query)
  const asciiTokens = extractAsciiTokens(query, cjkPhrases.length > 0)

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
  const { phrases: cjkPhrases, concepts: cjkConcepts } = extractCjkMatches(query)
  const asciiTokens = extractAsciiTokens(query, cjkPhrases.length > 0)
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
  if (term.length > 3 || /[\u4e00-\u9fff]/.test(term)) return haystack.includes(term)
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

function scoreTerms(
  fields: { id: string; meta: string; title: string; summary: string },
  terms: readonly string[]
): number {
  let score = 0
  if (terms.some((term) => fieldContainsTerm(fields.id, term))) score += 12
  if (terms.some((term) => fieldContainsTerm(fields.meta, term))) score += 8
  if (terms.some((term) => fieldContainsTerm(fields.title, term))) score += 8
  if (terms.some((term) => fieldContainsTerm(fields.summary, term))) score += 3
  return score
}

export function scorePreparedCapabilityMatch(
  prepared: PreparedCapabilityQuery,
  entry: CapabilityMatchEntry
): number {
  if (!prepared.trimmed) return 0

  const fields = {
    id: entry.id.toLowerCase(),
    meta: [entry.category ?? '', ...(entry.tags ?? [])].join(' ').toLowerCase(),
    title: entry.title.toLowerCase(),
    summary: entry.summary.toLowerCase()
  }

  const exactIdBonus = fields.id === prepared.trimmed ? 100 : 0

  let rawScore = 0
  let matchedUnits = 0

  for (const token of prepared.asciiTokens) {
    const alias = normalizeToolFamilyAlias(token)
    const prefixMatch = isSafeToolPrefixMatch(token, fields.id)
    const directTerms = [token]
    if (alias && alias !== token) directTerms.push(alias)
    if (prefixMatch && !directTerms.includes(fields.id)) directTerms.push(fields.id)
    const direct = scoreTerms(fields, directTerms)
    if (direct > 0) {
      rawScore += direct
      matchedUnits += 1
      continue
    }
    const synonyms = EN_CONCEPT_MAP.get(token)?.flatMap((concept) => concept.en)
    if (synonyms && synonyms.length > 0) {
      const synScore = scoreTerms(fields, synonyms) * 0.5
      if (synScore > 0) {
        rawScore += synScore
        matchedUnits += 1
      }
    }
  }

  for (const phrase of prepared.cjkPhrases) {
    const concept = prepared.cjkPhraseToConcept.get(phrase)
    const terms = concept ? [phrase, ...concept.en] : [phrase]
    const unitScore = scoreTerms(fields, terms)
    if (unitScore > 0) {
      rawScore += unitScore
      matchedUnits += 1
    }
  }

  if (exactIdBonus === 0 && matchedUnits === 0) return 0
  const coverageMultiplier = matchedUnits > 1 ? 1 + 0.25 * (matchedUnits - 1) : 1
  return exactIdBonus + Math.round(rawScore * coverageMultiplier)
}

export function scoreCapabilityMatch(query: string, entry: CapabilityMatchEntry): number {
  return scorePreparedCapabilityMatch(prepareCapabilityQuery(query), entry)
}
