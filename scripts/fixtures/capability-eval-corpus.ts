/**
 * Natural-language single-step and stage-confusable holdout corpora for
 * `scripts/bench-capability-eval.ts` (extracted to keep the benchmark driver
 * cohesive and well below the 1,000-line ceiling).
 */

export interface SingleStepHoldoutCase {
  readonly query: string
  readonly expectedId: string
}

export interface StageConfusableHoldoutCase {
  readonly query: string
  readonly inputs?: string[]
  readonly outputs?: string[]
  readonly wrapperKind?: 'module' | 'subworkflow' | 'workflow'
  readonly expectedIds: string[]
}

export const SINGLE_STEP_HOLDOUT: readonly SingleStepHoldoutCase[] = [
  {
    query: 'filter mapped reads from BAM with samtools view',
    expectedId: 'module-nf-core-samtools-view'
  },
  {
    query: 'build a .bai index for a sorted BAM using samtools',
    expectedId: 'module-nf-core-samtools-index'
  },
  {
    query: 'merge multiple alignment BAM files with samtools',
    expectedId: 'module-nf-core-samtools-merge'
  },
  {
    query: 'compute alignment metrics summary on BAM via samtools stats',
    expectedId: 'module-nf-core-samtools-stats'
  },
  {
    query: 'per-chromosome mapped read counts only via samtools idxstats',
    expectedId: 'module-nf-core-samtools-idxstats'
  },
  {
    query: 'index a reference FASTA file with samtools faidx',
    expectedId: 'module-nf-core-samtools-faidx'
  },
  {
    query: 'generate base pileup from BAM with samtools mpileup',
    expectedId: 'module-nf-core-samtools-mpileup'
  },
  {
    query: 'group paired reads by name using samtools collate',
    expectedId: 'module-nf-core-samtools-collate'
  },
  {
    query: 'fill in mate coordinates on paired BAM with samtools fixmate',
    expectedId: 'module-nf-core-samtools-fixmate'
  },
  {
    query: 'mark duplicate alignments in BAM using samtools markdup',
    expectedId: 'module-nf-core-samtools-markdup'
  },
  {
    query: 'subset and filter variants in a VCF using bcftools view',
    expectedId: 'module-nf-core-bcftools-view'
  },
  {
    query: 'left-align and normalize indels in VCF with bcftools norm',
    expectedId: 'module-nf-core-bcftools-norm'
  },
  {
    query: 'create CSI/TBI index for compressed VCF via bcftools index',
    expectedId: 'module-nf-core-bcftools-index'
  },
  {
    query: 'summarize variant counts and Ts/Tv ratios with bcftools stats',
    expectedId: 'module-nf-core-bcftools-stats'
  },
  {
    query: 'concatenate split chromosome VCF files using bcftools concat',
    expectedId: 'module-nf-core-bcftools-concat'
  },
  {
    query: 'combine multi-sample VCF files with bcftools merge',
    expectedId: 'module-nf-core-bcftools-merge'
  },
  {
    query: 'extract tabular genotype fields from VCF using bcftools query',
    expectedId: 'module-nf-core-bcftools-query'
  },
  {
    query: 'add INFO annotations to a VCF using bcftools annotate',
    expectedId: 'module-nf-core-bcftools-annotate'
  },
  {
    query: 'find overlapping genomic intervals with bedtools intersect',
    expectedId: 'module-nf-core-bedtools-intersect'
  },
  {
    query: 'collapse overlapping BED regions using bedtools merge',
    expectedId: 'module-nf-core-bedtools-merge'
  },
  {
    query: 'sort genomic intervals in a BED file via bedtools sort',
    expectedId: 'module-nf-core-bedtools-sort'
  },
  {
    query: 'compute per-base genome coverage with bedtools genomecov',
    expectedId: 'module-nf-core-bedtools-genomecov'
  },
  {
    query: 'convert BAM alignments into BED intervals via bedtools bamtobed',
    expectedId: 'module-nf-core-bedtools-bamtobed'
  },
  {
    query: 'extract FASTA sequences for BED intervals with bedtools getfasta',
    expectedId: 'module-nf-core-bedtools-getfasta'
  },
  {
    query: 'align paired-end DNA reads to reference with bwa mem',
    expectedId: 'module-nf-core-bwa-mem'
  },
  {
    query: 'build BWA index for reference genome FASTA via bwa index',
    expectedId: 'module-nf-core-bwa-index'
  },
  {
    query: 'build Bowtie2 genome index from FASTA using bowtie2 build',
    expectedId: 'module-nf-core-bowtie2-build'
  },
  {
    query: 'align short FASTQ reads to reference with bowtie2 align',
    expectedId: 'module-nf-core-bowtie2-align'
  },
  {
    query: 'align short reads with classic bowtie1 aligner',
    expectedId: 'module-nf-core-bowtie-align'
  },
  {
    query: 'splice-aware RNA-seq read alignment using hisat2 align',
    expectedId: 'module-nf-core-hisat2-align'
  },
  {
    query: 'construct HISAT2 genome index via hisat2 build',
    expectedId: 'module-nf-core-hisat2-build'
  },
  {
    query: 'generate STAR genome index directory with star genomegenerate',
    expectedId: 'module-nf-core-star-genomegenerate'
  },
  {
    query: 'align RNA-seq FASTQ reads to genome using star align',
    expectedId: 'module-nf-core-star-align'
  },
  {
    query: 'quantify transcript abundance from FASTQ with salmon quant',
    expectedId: 'module-nf-core-salmon-quant'
  },
  {
    query: 'build Salmon transcriptome index via salmon index',
    expectedId: 'module-nf-core-salmon-index'
  },
  {
    query: 'pseudoalign and quantify RNA reads with kallisto quant',
    expectedId: 'module-nf-core-kallisto-quant'
  },
  {
    query: 'build Kallisto transcriptome index using kallisto index',
    expectedId: 'module-nf-core-kallisto-index'
  },
  {
    query: 'align Nanopore/PacBio long reads with minimap2 align',
    expectedId: 'module-nf-core-minimap2-align'
  },
  {
    query: 'prebuild Minimap2 reference index via minimap2 index',
    expectedId: 'module-nf-core-minimap2-index'
  },
  {
    query: 'count gene-level reads from BAM using subread featurecounts',
    expectedId: 'module-nf-core-subread-featurecounts'
  },
  {
    query: 'call ChIP-seq / ATAC-seq peaks with macs3 callpeak',
    expectedId: 'module-nf-core-macs3-callpeak'
  },
  {
    query: 'flag PCR duplicates in BAM with picard markduplicates',
    expectedId: 'module-nf-core-picard-markduplicates'
  },
  {
    query: 'coordinate-sort alignments using picard sortsam',
    expectedId: 'module-nf-core-picard-sortsam'
  },
  {
    query: 'collect alignment and insert-size QC via picard collectmultiplemetrics',
    expectedId: 'module-nf-core-picard-collectmultiplemetrics'
  },
  {
    query: 'mark duplicates in BAM using gatk4 markduplicates',
    expectedId: 'module-nf-core-gatk4-markduplicates'
  },
  {
    query: 'call germline SNPs and indels with gatk4 haplotypecaller',
    expectedId: 'module-nf-core-gatk4-haplotypecaller'
  },
  {
    query: 'build BQSR recalibration table using gatk4 baserecalibrator',
    expectedId: 'module-nf-core-gatk4-baserecalibrator'
  },
  {
    query: 'apply base quality score recalibration with gatk4 applybqsr',
    expectedId: 'module-nf-core-gatk4-applybqsr'
  },
  {
    query: 'generate normalized BigWig coverage tracks via deeptools bamcoverage',
    expectedId: 'module-nf-core-deeptools-bamcoverage'
  },
  {
    query: 'compute signal matrix around TSS with deeptools computematrix',
    expectedId: 'module-nf-core-deeptools-computematrix'
  },
  {
    query: 'plot ChIP-seq enrichment heatmap using deeptools plotheatmap',
    expectedId: 'module-nf-core-deeptools-plotheatmap'
  },
  {
    query: 'summarize FASTQ/FASTA sequence statistics with seqkit stats',
    expectedId: 'module-nf-core-seqkit-stats'
  },
  {
    query: 'search sequence patterns in FASTA/FASTQ via seqkit grep',
    expectedId: 'module-nf-core-seqkit-grep'
  },
  {
    query: 'calculate fast per-region BAM sequencing depth with mosdepth',
    expectedId: 'module-nf-core-mosdepth'
  },
  {
    query: 'aggregate bioinformatics QC reports into one HTML with multiqc',
    expectedId: 'module-nf-core-multiqc'
  },
  { query: 'trim sequencing adapters only using cutadapt', expectedId: 'module-nf-core-cutadapt' },
  {
    query: 'run single-step adapter trimming and filtering with fastp',
    expectedId: 'module-nf-core-fastp'
  },
  {
    query: 'taxonomic classification of metagenomic reads with kraken2',
    expectedId: 'module-nf-core-kraken2-kraken2'
  },
  { query: 'rapid bacterial genome annotation using prokka', expectedId: 'module-nf-core-prokka' },
  {
    query: 'infer maximum-likelihood phylogenetic tree with iqtree',
    expectedId: 'module-nf-core-iqtree'
  }
]

export const STAGE_CONFUSABLE_HOLDOUT: readonly StageConfusableHoldoutCase[] = [
  { query: '只用 samtools 排序 BAM，不要统计', expectedIds: ['module-nf-core-samtools-sort'] },
  {
    query: '对未排序 BAM 做排序、建索引并生成 stats、flagstat、idxstats',
    expectedIds: ['subworkflow-nf-core-bam-sort-stats-samtools']
  },
  {
    query: '已有 sorted BAM 和 bai 索引，只跑 stats、flagstat、idxstats',
    wrapperKind: 'subworkflow',
    inputs: ['sorted BAM', 'bai'],
    outputs: ['stats', 'flagstat', 'idxstats'],
    expectedIds: ['subworkflow-nf-core-bam-stats-samtools']
  },
  { query: '只跑 samtools flagstat 单项指标', expectedIds: ['module-nf-core-samtools-flagstat'] },
  { query: '只要 FastQC 质控，不要做接头剪切', expectedIds: ['module-nf-core-fastqc'] },
  {
    query: '使用 fastp 去接头并输出剪切后 FastQC 报告',
    expectedIds: ['subworkflow-nf-core-fastq-trim-fastp-fastqc']
  },
  {
    query: '使用 trimgalore 剪切、umitools 提取 UMI 并做 FastQC',
    expectedIds: ['subworkflow-nf-core-fastq-fastqc-umitools-trimgalore']
  },
  {
    query: '对 10x 单细胞 RNA-seq 原始 FASTQ 做全流程定量',
    expectedIds: ['workflow-nf-core-scrnaseq']
  },
  {
    query: '对 bulk RNA-seq 原始 FASTQ 运行完整转录组定量流程',
    wrapperKind: 'workflow',
    expectedIds: ['workflow-nf-core-rnaseq', 'workflow-nf-core-rna-seq']
  },
  {
    query: 'picard markduplicates 并生成 BAM 统计报告 subworkflow',
    wrapperKind: 'subworkflow',
    expectedIds: [
      'subworkflow-nf-core-bam-markduplicates-picard',
      'subworkflow-nf-core-bam-stats-samtools'
    ]
  },
  { query: '只用 bwa mem 做单步比对，不跑后续去重流程', expectedIds: ['module-nf-core-bwa-mem'] },
  { query: '只用 star align 做单步比对', expectedIds: ['module-nf-core-star-align'] }
]
