import assert from 'node:assert/strict'
import test from 'node:test'

import {
  parseWrapperCompositionManifest,
  type WrapperOutputSharedAsset
} from '../src/main/agent/wrappers/composition/manifest'
import type { WrapperRun } from '../src/shared/wrapperTypes'

const PRODUCER_MANIFEST = `
id: nf-core/modules/star-genomegenerate
name: STAR GenomeGenerate
summary: Build a STAR alignment index from reference FASTA and GTF.
params:
  fasta:
    kind: input
    type: file
    required: true
    assetKind: reference_genome
  gtf:
    kind: input
    type: file
    required: false
  sjdb_overhang:
    kind: option
    type: integer
    minimum: 1
    maximum: 1000
  species:
    kind: option
    type: string
  assembly:
    kind: option
    type: string
  outdir:
    kind: output
    type: directory
    required: false
  result_dir:
    kind: output
    type: directory
    required: false
outputs:
  index:
    type: directory
    path: '\${outdir}/star_index'
    primary: true
    sharedAsset:
      kind: star_index
      keyParams: [fasta, gtf, sjdb_overhang]
      labelParams: [species, assembly]
`

const CONSUMER_MANIFEST = `
id: nf-core/modules/star-align
name: STAR Align
summary: Align RNA-seq reads using a STAR genome index.
params:
  reads:
    kind: input
    type: path_glob
    required: true
  index:
    kind: input
    type: directory
    required: true
    assetKind: star-index_v2
  threads:
    kind: option
    type: integer
    minimum: 1
outputs:
  bam:
    type: file
    path: '\${outdir}/*.bam'
    primary: true
`

const LEGACY_MANIFEST = `
id: nf-core/modules/fastqc
name: FastQC
summary: Run FastQC quality checks.
params:
  reads:
    kind: input
    type: path_glob
    required: true
  threads:
    kind: option
    type: integer
    minimum: 1
outputs:
  reports:
    type: directory
    path: '\${outdir}'
    primary: true
`

function replace(source: string, pattern: string | RegExp, replacement: string): string {
  const result = source.replace(pattern, replacement)
  assert.notEqual(result, source, `fixture replacement did not match: ${String(pattern)}`)
  return result
}

test('parses producer manifest with sharedAsset and consumer manifest with assetKind', () => {
  const producer = parseWrapperCompositionManifest(PRODUCER_MANIFEST)
  const expectedSharedAsset: WrapperOutputSharedAsset = {
    kind: 'star_index',
    keyParams: ['fasta', 'gtf', 'sjdb_overhang'],
    labelParams: ['species', 'assembly']
  }
  assert.deepEqual(producer.outputs.index.sharedAsset, expectedSharedAsset)
  assert.equal(producer.params.fasta.assetKind, 'reference_genome')
  assert.equal(producer.params.gtf.assetKind, undefined)

  const withoutLabels = parseWrapperCompositionManifest(
    replace(PRODUCER_MANIFEST, '      labelParams: [species, assembly]\n', '')
  )
  assert.deepEqual(withoutLabels.outputs.index.sharedAsset, {
    kind: 'star_index',
    keyParams: ['fasta', 'gtf', 'sjdb_overhang']
  })
  assert.equal('labelParams' in (withoutLabels.outputs.index.sharedAsset ?? {}), false)

  const consumer = parseWrapperCompositionManifest(CONSUMER_MANIFEST)
  assert.equal(consumer.params.index.assetKind, 'star-index_v2')
  assert.equal(consumer.outputs.bam.sharedAsset, undefined)
})

test('keeps manifests without sharedAsset or assetKind backwards compatible', () => {
  const manifest = parseWrapperCompositionManifest(LEGACY_MANIFEST)
  assert.equal('assetKind' in manifest.params.reads, false)
  assert.equal('sharedAsset' in manifest.outputs.reports, false)

  // Compile-time check that WrapperRun accepts optional sharedAssets summary.
  const sharedAssets: WrapperRun['sharedAssets'] = {
    reused: [{ outputId: 'index', assetId: 'star_index/abc123', kind: 'star_index', path: '/ref' }]
  }
  assert.equal(sharedAssets.reused?.length, 1)
})

test('rejects unknown keys, non-mapping sharedAsset, and invalid kind formats', () => {
  for (const [yaml, expected] of [
    [
      replace(
        PRODUCER_MANIFEST,
        '    sharedAsset:\n      kind: star_index\n      keyParams: [fasta, gtf, sjdb_overhang]\n      labelParams: [species, assembly]',
        '    sharedAsset: star_index'
      ),
      /outputs\.index\.sharedAsset.*mapping/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        '      kind: star_index',
        '      kind: star_index\n      scope: global'
      ),
      /outputs\.index\.sharedAsset\.scope.*unknown/i
    ],
    [
      replace(PRODUCER_MANIFEST, '      kind: star_index', '      kind: STAR_INDEX'),
      /outputs\.index\.sharedAsset\.kind/i
    ],
    [
      replace(PRODUCER_MANIFEST, '      kind: star_index', '      kind: a'),
      /outputs\.index\.sharedAsset\.kind/i
    ],
    [
      replace(PRODUCER_MANIFEST, '      kind: star_index', `      kind: a${'b'.repeat(64)}`),
      /outputs\.index\.sharedAsset\.kind/i
    ],
    [
      replace(PRODUCER_MANIFEST, '      kind: star_index', '      kind: 1star_index'),
      /outputs\.index\.sharedAsset\.kind/i
    ],
    [
      replace(PRODUCER_MANIFEST, '      kind: star_index', '      kind: star.index'),
      /outputs\.index\.sharedAsset\.kind/i
    ],
    [
      replace(PRODUCER_MANIFEST, '      kind: star_index\n', ''),
      /outputs\.index\.sharedAsset\.kind/i
    ]
  ] as const) {
    assert.throws(() => parseWrapperCompositionManifest(yaml), expected)
  }
})

test('rejects empty, duplicate, malformed, outdir, output-kind, and undeclared sharedAsset params', () => {
  for (const [yaml, expected] of [
    [
      replace(PRODUCER_MANIFEST, 'keyParams: [fasta, gtf, sjdb_overhang]', 'keyParams: []'),
      /keyParams.*non-empty/i
    ],
    [
      replace(PRODUCER_MANIFEST, 'keyParams: [fasta, gtf, sjdb_overhang]', 'keyParams: fasta'),
      /keyParams.*list/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'keyParams: [fasta, gtf, sjdb_overhang]',
        'keyParams: [fasta, fasta]'
      ),
      /keyParams.*duplicate.*fasta/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'keyParams: [fasta, gtf, sjdb_overhang]',
        'keyParams: [fasta, Bad-Name]'
      ),
      /keyParams.*invalid.*Bad-Name/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'keyParams: [fasta, gtf, sjdb_overhang]',
        'keyParams: [fasta, outdir]'
      ),
      /keyParams.*outdir/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'keyParams: [fasta, gtf, sjdb_overhang]',
        'keyParams: [fasta, result_dir]'
      ),
      /keyParams.*output parameter.*result_dir/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'keyParams: [fasta, gtf, sjdb_overhang]',
        'keyParams: [fasta, missing_param]'
      ),
      /keyParams.*undeclared parameter.*missing_param/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'keyParams: [fasta, gtf, sjdb_overhang]',
        'keyParams: [fasta, constructor]'
      ),
      /keyParams.*undeclared parameter.*constructor/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'labelParams: [species, assembly]',
        'labelParams: [species, species]'
      ),
      /labelParams.*duplicate.*species/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'labelParams: [species, assembly]',
        'labelParams: [species, unknown_label]'
      ),
      /labelParams.*undeclared parameter.*unknown_label/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        'labelParams: [species, assembly]',
        'labelParams: [species, result_dir]'
      ),
      /labelParams.*output parameter.*result_dir/i
    ]
  ] as const) {
    assert.throws(() => parseWrapperCompositionManifest(yaml), expected)
  }
})

test('rejects assetKind on non-input params and malformed assetKind values', () => {
  for (const [yaml, expected] of [
    [
      replace(
        CONSUMER_MANIFEST,
        '  threads:\n    kind: option\n    type: integer',
        '  threads:\n    kind: option\n    type: integer\n    assetKind: star_index'
      ),
      /params\.threads\.assetKind.*kind: input/i
    ],
    [
      replace(
        PRODUCER_MANIFEST,
        '  result_dir:\n    kind: output\n    type: directory',
        '  result_dir:\n    kind: output\n    type: directory\n    assetKind: star_index'
      ),
      /params\.result_dir\.assetKind.*kind: input/i
    ],
    [
      replace(CONSUMER_MANIFEST, 'assetKind: star-index_v2', 'assetKind: StarIndex'),
      /params\.index\.assetKind/i
    ],
    [
      replace(CONSUMER_MANIFEST, 'assetKind: star-index_v2', 'assetKind: x'),
      /params\.index\.assetKind/i
    ],
    [
      replace(CONSUMER_MANIFEST, 'assetKind: star-index_v2', 'assetKind: 42'),
      /params\.index\.assetKind/i
    ]
  ] as const) {
    assert.throws(() => parseWrapperCompositionManifest(yaml), expected)
  }
})
