import assert from 'node:assert/strict'
import test from 'node:test'

import { extractStaticNextflowDag } from '../src/main/agent/wrappers/composition/nextflow-static-dag'
import { parseWrapperNextflowDag } from '../src/renderer/src/features/wrapper/lib/wrapperNextflowDag'

function fileReader(files: Record<string, string>) {
  return (name: string): string | undefined => files[name]
}

test('extractStaticNextflowDag resolves root main.nf into ./workflows/*.nf and builds process edges', () => {
  const mmd = extractStaticNextflowDag(
    fileReader({
      'main.nf': `
        include { SCRNASEQ } from './workflows/scrnaseq'
        include { PIPELINE_INITIALISATION } from './subworkflows/local/utils'
        workflow {
          PIPELINE_INITIALISATION(params.input)
          SCRNASEQ(PIPELINE_INITIALISATION.out.samplesheet)
        }
      `,
      'workflows/scrnaseq.nf': `
        include { FASTQC_CHECK } from '../subworkflows/local/fastqc'
        include { PREPARE_GENOME } from '../subworkflows/local/prepare_genome'
        include { STARSOLO } from '../subworkflows/local/starsolo'
        include { KALLISTO_BUSTOOLS } from '../subworkflows/local/kallisto_bustools'
        include { MTX_TO_H5AD } from '../modules/local/mtx_to_h5ad'
        include { MULTIQC } from '../../../../modules/nf-core/multiqc/main'
        include { paramsSummaryMap } from 'plugin/nf-schema'

        workflow SCRNASEQ {
          main:
          ch_multiqc_files = channel.empty()
          ch_versions = channel.empty()
          ch_mtx_matrices = channel.empty()

          FASTQC_CHECK(ch_fastq)
          ch_multiqc_files = ch_multiqc_files.mix(FASTQC_CHECK.out.fastqc_multiqc)

          PREPARE_GENOME(fasta, gtf)
          ch_genome_fasta = PREPARE_GENOME.out.fasta
          ch_versions = ch_versions.mix(PREPARE_GENOME.out.versions)

          if (params.aligner == 'star') {
            STARSOLO(ch_genome_fasta, ch_fastq)
            ch_mtx_matrices = ch_mtx_matrices.mix(STARSOLO.out.counts)
            ch_multiqc_files = ch_multiqc_files.mix(STARSOLO.out.for_multiqc)
          }
          if (params.aligner == 'kallisto') {
            KALLISTO_BUSTOOLS(ch_genome_fasta, ch_fastq)
            ch_mtx_matrices = ch_mtx_matrices.mix(KALLISTO_BUSTOOLS.out.counts)
          }

          MTX_TO_H5AD(ch_mtx_matrices)
          MULTIQC(ch_multiqc_files)
        }
      `
    })
  )

  assert.ok(mmd, 'expected static DAG mermaid output')
  const graph = parseWrapperNextflowDag(mmd)
  assert.ok(graph, 'expected parseWrapperNextflowDag to parse synthesized mermaid')

  const labels = graph.nodes.map((n) => n.data.label).sort()
  assert.deepEqual(labels, [
    'FASTQC_CHECK',
    'KALLISTO_BUSTOOLS',
    'MTX_TO_H5AD',
    'MULTIQC',
    'PREPARE_GENOME',
    'STARSOLO'
  ])

  const labelById = new Map(graph.nodes.map((n) => [n.id, n.data.label]))
  const edges = graph.edges
    .map((e) => `${labelById.get(e.source)}->${labelById.get(e.target)}`)
    .sort()
  assert.deepEqual(edges, [
    'FASTQC_CHECK->MULTIQC',
    'KALLISTO_BUSTOOLS->MTX_TO_H5AD',
    'PREPARE_GENOME->KALLISTO_BUSTOOLS',
    'PREPARE_GENOME->STARSOLO',
    'STARSOLO->MTX_TO_H5AD',
    'STARSOLO->MULTIQC'
  ])
})

test('extractStaticNextflowDag returns undefined for single-process modules', () => {
  const mmd = extractStaticNextflowDag(
    fileReader({
      'main.nf': `
        process FASTQC {
          input:
          tuple val(meta), path(reads)
          output:
          path "*.html"
          script:
          "fastqc $reads"
        }
      `
    })
  )
  assert.equal(mmd, undefined)
})

test('extractStaticNextflowDag tracks leading-dot multiline chains, escaped quotes, and direct call assignments', () => {
  const mmd = extractStaticNextflowDag(
    fileReader({
      'main.nf': `
        include { STEP_A } from './modules/a'
        include { STEP_B } from './modules/b'
        include { STEP_C } from './modules/c'

        workflow {
          def suffix = 'dir\\\\'
          ch_a = STEP_A(params.input)
          ch_a
            .map { meta, x -> [meta, x, suffix] }
            .filter { it != null }
            .set { ch_filtered }
          STEP_B(ch_filtered)
          STEP_C(STEP_B.out.bam)
        }
      `
    })
  )
  assert.ok(mmd)
  const graph = parseWrapperNextflowDag(mmd)
  assert.ok(graph)
  const labelById = new Map(graph.nodes.map((n) => [n.id, n.data.label]))
  const edges = graph.edges
    .map((e) => `${labelById.get(e.source)}->${labelById.get(e.target)}`)
    .sort()
  assert.deepEqual(edges, ['STEP_A->STEP_B', 'STEP_B->STEP_C'])
})
