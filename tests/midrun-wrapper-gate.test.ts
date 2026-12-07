import assert from 'node:assert/strict'
import test from 'node:test'

import { matchWrapperCapabilitiesForTerms } from '../src/main/agent/engine/in-process/capability-prerouter'
import {
  extractBashCommandTerms,
  extractWriteScriptCommandTerms,
  midRunWrapperBlockReason
} from '../src/main/agent/engine/phi-extension/lib/midrun-wrapper-gate'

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

test('nextflow run bypass terms match installed wrappers and produce an actionable mid-run block reason', () => {
  const terms = extractBashCommandTerms(
    'nextflow run /Users/demo/.phi/wrappers/tree/workflows/nf-core/scrnaseq/main.nf -profile docker'
  )
  const matched = matchWrapperCapabilitiesForTerms(terms, {
    catalogSnapshot: {
      installedWrappers: [
        {
          id: 'nf-core/workflows/scrnaseq',
          packageId: 'workflow-nf-core-scrnaseq',
          title: 'nf-core/scrnaseq'
        },
        {
          id: 'local/modules/reference-genome-fetch',
          packageId: 'module-local-reference-genome-fetch',
          title: 'Reference Genome Fetch'
        }
      ],
      catalogPackages: []
    }
  })

  assert.equal(matched.length, 1)
  assert.equal(matched[0].id, 'nf-core/workflows/scrnaseq')
  assert.equal(matched[0].installed, true)

  const reason = midRunWrapperBlockReason({
    source: 'bash',
    matchedCapabilities: matched,
    activeTools: new Set(['bash', 'Wrapper'])
  })
  assert.ok(reason)
  assert.match(reason, /nf-core\/workflows\/scrnaseq/)
  assert.match(reason, /Wrapper/)

  // Also verify multi-word hyphenated local modules match cleanly
  const refTerms = extractBashCommandTerms(
    'nextflow run /data/wrappers/modules/local/reference_genome_fetch/wrapper/main.nf'
  )
  const refMatched = matchWrapperCapabilitiesForTerms(refTerms, {
    catalogSnapshot: {
      installedWrappers: [
        {
          id: 'local/modules/reference-genome-fetch',
          packageId: 'module-local-reference-genome-fetch',
          title: 'Reference Genome Fetch'
        }
      ],
      catalogPackages: []
    }
  })
  assert.equal(refMatched.length, 1)
  assert.equal(refMatched[0].id, 'local/modules/reference-genome-fetch')
})

test('extractWriteScriptCommandTerms catches shell-script wrapper bypasses without false-gating python or markdown files', () => {
  // Shell script writing a direct `nextflow run` bypass or `STAR --runMode genomeGenerate`
  assert.deepEqual(
    extractWriteScriptCommandTerms({
      path: 'scripts/run_gse151309_scrnaseq.sh',
      content:
        '#!/usr/bin/env bash\nset -euo pipefail\nnextflow run /data/wrappers/workflows/nf-core/scrnaseq/main.nf -profile singularity\n'
    }),
    ['nf-core/workflows/scrnaseq', 'workflow-nf-core-scrnaseq', 'scrnaseq']
  )

  assert.deepEqual(
    extractWriteScriptCommandTerms({
      path: 'scripts/build_star_index.sh',
      content: '#!/bin/bash\nSTAR --runMode genomeGenerate --genomeDir idx\n'
    }),
    ['star']
  )

  // Extensionless file with shell shebang is also caught
  assert.deepEqual(
    extractWriteScriptCommandTerms({
      path: 'scripts/run_align',
      content: '#!/usr/bin/env bash\nsamtools sort in.bam -o out.bam\n'
    }),
    ['samtools']
  )

  // Python scripts and Markdown notes must NOT be gated
  assert.deepEqual(
    extractWriteScriptCommandTerms({
      path: 'scripts/analyze_hepatocytes.py',
      content: '#!/usr/bin/env python3\n# uses STARsolo output\nprint("samtools")\n'
    }),
    []
  )
  assert.deepEqual(
    extractWriteScriptCommandTerms({
      path: 'results/reports/summary.md',
      content: 'STAR --runMode genomeGenerate\nnextflow run nf-core/scrnaseq\n'
    }),
    []
  )

  const writeReason = midRunWrapperBlockReason({
    source: 'write',
    matchedCapabilities: [
      {
        type: 'wrapper',
        id: 'nf-core/workflows/scrnaseq',
        title: 'nf-core/scrnaseq',
        installed: true,
        action: 'delegate to Wrapper (wrapper id: nf-core/workflows/scrnaseq)'
      }
    ],
    activeTools: new Set(['write', 'Wrapper'])
  })
  assert.ok(writeReason)
  assert.match(writeReason, /writing a shell script via `write`/)
  assert.match(writeReason, /nf-core\/workflows\/scrnaseq/)
})
