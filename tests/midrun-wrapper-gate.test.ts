import assert from 'node:assert/strict'
import test from 'node:test'

import { extractBashCommandTerms } from '../src/main/agent/engine/phi-extension/lib/midrun-wrapper-gate'

test('extractBashCommandTerms extracts canonical, package, and short wrapper terms from nextflow run bypasses', () => {
  assert.deepEqual(
    extractBashCommandTerms(
      'nextflow run /Users/demo/.phi/wrappers/tree/workflows/nf-core/scrnaseq/main.nf -profile docker --input samplesheet.csv'
    ),
    ['nf-core/workflows/scrnaseq', 'workflow-nf-core-scrnaseq', 'scrnaseq']
  )

  assert.deepEqual(
    extractBashCommandTerms(
      '/opt/nextflow/bin/nextflow -C custom.config run -resume -profile singularity /data/wrappers/workflows/nf-core/scrnaseq/wrapper/main.nf'
    ),
    ['nf-core/workflows/scrnaseq', 'workflow-nf-core-scrnaseq', 'scrnaseq']
  )

  assert.deepEqual(
    extractBashCommandTerms('nextflow run nf-core/scrnaseq -r 2.7.1 -profile docker'),
    ['nf-core/workflows/scrnaseq', 'workflow-nf-core-scrnaseq', 'scrnaseq']
  )

  assert.deepEqual(
    extractBashCommandTerms(
      'nextflow run /data/wrappers/modules/local/reference_genome_fetch/wrapper/main.nf'
    ),
    [
      'local/modules/reference-genome-fetch',
      'module-local-reference-genome-fetch',
      'reference-genome-fetch'
    ]
  )

  assert.deepEqual(
    extractBashCommandTerms(
      'nextflow run /data/wrappers/modules/nf-core/samtools/view/wrapper/main.nf'
    ),
    ['nf-core/modules/samtools-view', 'module-nf-core-samtools-view', 'samtools-view', 'samtools']
  )

  assert.deepEqual(
    extractBashCommandTerms(
      'cd /Users/demo/.phi/wrappers/tree/workflows/nf-core/scrnaseq && nextflow run wrapper/main.nf -profile docker'
    ),
    ['nf-core/workflows/scrnaseq', 'workflow-nf-core-scrnaseq', 'scrnaseq']
  )

  assert.deepEqual(
    extractBashCommandTerms(
      'bash -c "env NXF_OPTS=-Xmx2g timeout 3600 nextflow run nf-core/rnaseq"'
    ),
    ['nf-core/workflows/rnaseq', 'workflow-nf-core-rnaseq', 'rnaseq']
  )

  // Non-run nextflow commands still emit plain 'nextflow' without false workflow extraction
  assert.deepEqual(extractBashCommandTerms('nextflow -version'), ['nextflow'])
})

test('extractBashCommandTerms unwraps docker, apptainer, singularity, and micromamba runners', () => {
  assert.deepEqual(
    extractBashCommandTerms(
      '/usr/bin/time -v docker run --rm --user $(id -u):$(id -g) -v /data:/work -w /work community.wave.seqera.io/library/htslib_samtools_star_gawk:ae438e9a604351a4 STAR --genomeDir /work/idx --soloType CB_UMI_Simple'
    ),
    ['star']
  )

  assert.deepEqual(
    extractBashCommandTerms(
      'apptainer exec --bind /data:/work /opt/images/cellranger.sif cellranger count --id=s1'
    ),
    ['cellranger']
  )

  assert.deepEqual(
    extractBashCommandTerms(
      'singularity exec -B /data:/work /opt/images/samtools.sif samtools sort in.bam -o out.bam'
    ),
    ['samtools']
  )

  assert.deepEqual(
    extractBashCommandTerms('micromamba run -p /opt/envs/rna salmon quant -i idx -l A'),
    ['salmon']
  )
})
