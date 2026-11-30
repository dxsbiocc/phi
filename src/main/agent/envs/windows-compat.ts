export interface WindowsPackageRewrite {
  from: string
  to: string
  reason: string
}

export interface WindowsPackageAdaptation {
  /** Final Windows-ready specs after rewrites and Linux-shim drops. */
  specs: string[]
  /** Packages rewritten to Windows-compatible conda-forge names. */
  rewrites: WindowsPackageRewrite[]
  /** Linux-only system shims safely omitted on Windows. */
  droppedShims: string[]
  /** Packages that require Linux / bioconda (WSL2 or remote Linux server). */
  linuxOnly: string[]
}

const WINDOWS_CONDA_REWRITES: Readonly<Record<string, { target: string; reason: string }>> = {
  sklearn: {
    target: 'scikit-learn',
    reason: 'conda-forge 下标准包名为 scikit-learn'
  },
  'opencv-python': {
    target: 'opencv',
    reason: 'Windows Conda 原生包名为 opencv'
  },
  'opencv-python-headless': {
    target: 'opencv',
    reason: 'Windows Conda 原生包名为 opencv'
  },
  yaml: {
    target: 'pyyaml',
    reason: 'Python YAML 解析包在 Conda 中名为 pyyaml'
  },
  pil: {
    target: 'pillow',
    reason: 'PIL 的 Windows Conda 维护版本为 pillow'
  },
  biocmanager: {
    target: 'r-biocmanager',
    reason: 'R BiocManager 在 Conda 中包名为 r-biocmanager'
  }
}

const WINDOWS_DROPPED_LINUX_SHIMS = new Set([
  'coreutils',
  'libgcc-ng',
  'libstdcxx-ng',
  '_libgcc_mutex',
  '_openmp_mutex',
  'ncurses',
  'readline'
])

const LINUX_ONLY_BIOCONDA_PACKAGES = new Set([
  'pysam',
  'pybedtools',
  'pybigwig',
  'htseq',
  'samtools',
  'bcftools',
  'htslib',
  'bedtools',
  'bwa',
  'bwa-mem2',
  'bowtie',
  'bowtie2',
  'star',
  'hisat2',
  'salmon',
  'kallisto',
  'fastqc',
  'fastp',
  'trimmomatic',
  'trim-galore',
  'cutadapt',
  'subread',
  'macs2',
  'macs3',
  'deeptools',
  'gatk4',
  'picard',
  'sra-tools',
  'minimap2',
  'seqtk',
  'seqkit',
  'blast',
  'hmmer',
  'mafft',
  'muscle',
  'iqtree',
  'raxml-ng',
  'plink',
  'plink2',
  'vcftools',
  'snpeff',
  'multiqc',
  'nextflow',
  'snakemake',
  'freebayes',
  'delly',
  'manta',
  'cnvkit',
  'stringtie',
  'spades',
  'megahit',
  'prokka',
  'kraken2',
  'bracken',
  'metaphlan',
  'humann',
  'velocyto'
])

const SOLVER_UNSATISFIABLE_RE =
  /nothing provides|could not solve|unsatisfiable|not found in channels|no candidates were found|package .* does not exist/i

export function splitCondaMatchSpec(spec: string): { name: string; constraint: string } {
  const trimmed = spec.trim()
  const match = /^([A-Za-z0-9_.-]+)(.*)$/.exec(trimmed)
  if (!match) return { name: trimmed.toLowerCase(), constraint: '' }
  return {
    name: match[1].toLowerCase(),
    constraint: match[2].trim()
  }
}

export function isBiocondaLinuxPackage(packageName: string): boolean {
  const normalized = packageName.trim().toLowerCase()
  return normalized.startsWith('bioconductor-') || LINUX_ONLY_BIOCONDA_PACKAGES.has(normalized)
}

export function needsBiocondaChannel(packages: readonly string[]): boolean {
  return packages.some((spec) => isBiocondaLinuxPackage(splitCondaMatchSpec(spec).name))
}

export function adaptPackagesForWindowsNative(
  packages: readonly string[]
): WindowsPackageAdaptation {
  const specs: string[] = []
  const rewrites: WindowsPackageRewrite[] = []
  const droppedShims: string[] = []
  const linuxOnly: string[] = []

  for (const raw of packages) {
    const { name, constraint } = splitCondaMatchSpec(raw)
    if (WINDOWS_DROPPED_LINUX_SHIMS.has(name)) {
      droppedShims.push(raw)
      continue
    }

    const rewrite = WINDOWS_CONDA_REWRITES[name]
    if (rewrite) {
      const targetSpec = constraint ? `${rewrite.target}${constraint}` : rewrite.target
      specs.push(targetSpec)
      rewrites.push({ from: raw, to: targetSpec, reason: rewrite.reason })
      continue
    }

    if (isBiocondaLinuxPackage(name)) {
      linuxOnly.push(raw)
    }
    specs.push(raw)
  }

  return { specs, rewrites, droppedShims, linuxOnly }
}

export function isSolverUnsatisfiableError(message: string): boolean {
  return SOLVER_UNSATISFIABLE_RE.test(message)
}
