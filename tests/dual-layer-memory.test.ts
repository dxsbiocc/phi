import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildEmpiricalCandidatesFromProvenance,
  deleteEmpiricalMemory,
  EMPIRICAL_MEMORY_FILE,
  MAX_EMPIRICAL_ENTRIES,
  normalizeEmpiricalEvidencePath,
  readEmpiricalMemory,
  saveEmpiricalMemory
} from '../src/main/agent/memory/empirical-memory'
import { buildProjectLearnTool } from '../src/main/agent/memory/learn-tool'
import {
  buildProjectMemoryPromptBlock,
  PROMPT_BLOCK_MAX_CHARS,
  readProjectMemoryFiles
} from '../src/main/agent/memory/project-memory-files'
import type { SaveEmpiricalMemoryInput } from '../src/shared/projectMemoryTypes'

function withTempDir<T>(callback: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'phi-dual-memory-'))
  return Promise.resolve(callback(root)).finally(() =>
    rmSync(root, { recursive: true, force: true })
  )
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

test('empirical memory saves, deduplicates, caps at 100 entries, reads, and deletes', async () => {
  await withTempDir(async (root) => {
    const memoryRoot = join(root, 'memory')
    assert.deepEqual(await readEmpiricalMemory(memoryRoot), [])

    // Corrupt JSON is tolerated without crashing.
    mkdirSync(memoryRoot, { recursive: true })
    writeFileSync(join(memoryRoot, EMPIRICAL_MEMORY_FILE), '{not valid json', 'utf8')
    assert.deepEqual(await readEmpiricalMemory(memoryRoot), [])

    const first = await saveEmpiricalMemory(memoryRoot, {
      kind: 'finding',
      statement: 'Cohort A median survival is 14.2 months.',
      evidencePaths: ['./results\\survival.csv', 'results/survival.csv'],
      status: 'verified'
    })
    assert.equal(first.stored, 1)
    assert.deepEqual(first.entry.evidencePaths, ['results/survival.csv'])
    assert.equal(first.entry.status, 'verified')

    // Deduplicate on same kind + case-insensitive collapsed statement, updating in place.
    const updated = await saveEmpiricalMemory(memoryRoot, {
      kind: 'finding',
      statement: '  cohort a   median survival is 14.2 months.  ',
      evidencePaths: ['results/survival_v2.csv'],
      status: 'refuted'
    })
    assert.equal(updated.entry.id, first.entry.id)
    assert.equal(updated.entry.status, 'refuted')
    assert.deepEqual(updated.entry.evidencePaths, ['results/survival_v2.csv'])
    assert.equal((await readEmpiricalMemory(memoryRoot)).length, 1)

    // Deduplicate across kinds when planRunId + normalized statement match.
    const planEntry = await saveEmpiricalMemory(memoryRoot, {
      kind: 'finding',
      statement: 'Batch effect removed after ComBat.',
      evidencePaths: ['results/pca.png'],
      planRunId: 'run-42',
      status: 'exploratory'
    })
    const planUpdated = await saveEmpiricalMemory(memoryRoot, {
      kind: 'hypothesis_verdict',
      statement: 'batch effect removed after combat.',
      evidencePaths: ['results/pca.png', 'results/combat_stats.json'],
      planRunId: 'run-42',
      status: 'verified'
    })
    assert.equal(planUpdated.entry.id, planEntry.entry.id)
    assert.equal(planUpdated.entry.kind, 'hypothesis_verdict')
    assert.equal((await readEmpiricalMemory(memoryRoot)).length, 2)

    // Delete works and rejects unknown id.
    await deleteEmpiricalMemory(memoryRoot, first.entry.id)
    const afterDelete = await readEmpiricalMemory(memoryRoot)
    assert.equal(afterDelete.length, 1)
    assert.equal(afterDelete[0].id, planEntry.entry.id)
    await assert.rejects(deleteEmpiricalMemory(memoryRoot, 'missing-id'), /not found/i)

    // Cap to MAX_EMPIRICAL_ENTRIES (100).
    for (let i = 0; i < MAX_EMPIRICAL_ENTRIES + 5; i++) {
      await saveEmpiricalMemory(memoryRoot, {
        kind: 'dataset_fact',
        statement: `Dataset fact #${i}`,
        evidencePaths: [`data/file_${i}.tsv`]
      })
    }
    const capped = await readEmpiricalMemory(memoryRoot)
    assert.equal(capped.length, MAX_EMPIRICAL_ENTRIES)
    assert.equal(capped[0].statement, `Dataset fact #${MAX_EMPIRICAL_ENTRIES + 4}`)
  })
})

test('empirical memory rejects path traversal, absolute paths, control chars, and empty evidencePaths', async () => {
  assert.equal(normalizeEmpiricalEvidencePath('results/metrics.json'), 'results/metrics.json')
  assert.equal(normalizeEmpiricalEvidencePath('./results\\sub//a.tsv'), 'results/sub/a.tsv')
  assert.equal(normalizeEmpiricalEvidencePath('../secret.txt'), null)
  assert.equal(normalizeEmpiricalEvidencePath('results/../secret.txt'), null)
  assert.equal(normalizeEmpiricalEvidencePath('/etc/passwd'), null)
  assert.equal(normalizeEmpiricalEvidencePath('C:\\Windows\\System32'), null)
  assert.equal(normalizeEmpiricalEvidencePath('\\\\server\\share\\file'), null)
  assert.equal(normalizeEmpiricalEvidencePath('results/bad\u0000name.csv'), null)
  assert.equal(normalizeEmpiricalEvidencePath('   '), null)
  assert.equal(normalizeEmpiricalEvidencePath('.'), null)

  await withTempDir(async (root) => {
    const memoryRoot = join(root, 'memory')
    await assert.rejects(
      saveEmpiricalMemory(memoryRoot, {
        kind: 'finding',
        statement: 'Valid finding',
        evidencePaths: []
      }),
      /evidencePath/i
    )
    await assert.rejects(
      saveEmpiricalMemory(memoryRoot, {
        kind: 'finding',
        statement: 'Traversal attempt',
        evidencePaths: ['../secret.csv']
      }),
      /evidencePath/i
    )
    await assert.rejects(
      saveEmpiricalMemory(memoryRoot, {
        kind: 'finding',
        statement: 'Absolute path attempt',
        evidencePaths: ['/etc/passwd']
      }),
      /evidencePath/i
    )
  })
})

test('empirical memory redacts secrets in statements and rejects secret-only statements', async () => {
  await withTempDir(async (root) => {
    const memoryRoot = join(root, 'memory')
    const saved = await saveEmpiricalMemory(memoryRoot, {
      kind: 'dataset_fact',
      statement:
        'Downloaded metadata using key sk-1234567890abcdef and Bearer tok_9876543210; cohort has 84 samples.',
      evidencePaths: ['data/metadata.csv']
    })
    assert.doesNotMatch(saved.entry.statement, /sk-1234567890abcdef/)
    assert.doesNotMatch(saved.entry.statement, /tok_9876543210/)
    assert.match(saved.entry.statement, /\[redacted\]/)
    assert.match(saved.entry.statement, /84 samples/)

    await assert.rejects(
      saveEmpiricalMemory(memoryRoot, {
        kind: 'finding',
        statement: 'sk-1234567890abcdef',
        evidencePaths: ['data/metadata.csv']
      }),
      /empty after redaction/i
    )
    await assert.rejects(
      saveEmpiricalMemory(memoryRoot, {
        kind: 'finding',
        statement: '   ',
        evidencePaths: ['data/metadata.csv']
      }),
      /empty after redaction/i
    )
  })
})

test('local SHA-256 staleness guard detects modified and deleted evidence files without escaping workspace', async () => {
  await withTempDir(async (root) => {
    const memoryRoot = join(root, 'phi-memory')
    const workspace = join(root, 'workspace')
    const outside = join(root, 'outside.txt')
    mkdirSync(join(workspace, 'results'), { recursive: true })
    writeFileSync(outside, 'outside-secret-data', 'utf8')

    const metricsPath = join(workspace, 'results', 'metrics.json')
    const tablePath = join(workspace, 'results', 'table.csv')
    const escapeLink = join(workspace, 'results', 'escape.txt')
    writeFileSync(metricsPath, '{"auc": 0.91}', 'utf8')
    writeFileSync(tablePath, 'gene,lfc\nTP53,2.1\n', 'utf8')
    symlinkSync(outside, escapeLink)

    const saved = await saveEmpiricalMemory(
      memoryRoot,
      {
        kind: 'finding',
        statement: 'Validation AUC = 0.91 with TP53 upregulated.',
        evidencePaths: ['results/metrics.json', 'results/table.csv', 'results/escape.txt'],
        status: 'verified'
      },
      workspace
    )

    assert.equal(saved.entry.artifactSha256?.['results/metrics.json'], sha256('{"auc": 0.91}'))
    assert.equal(saved.entry.artifactSha256?.['results/table.csv'], sha256('gene,lfc\nTP53,2.1\n'))
    // Symlink pointing outside workspaceRoot must NOT be hashed.
    assert.equal(saved.entry.artifactSha256?.['results/escape.txt'], undefined)

    // Unchanged files -> no stalePaths.
    const fresh = await readEmpiricalMemory(memoryRoot, workspace)
    assert.equal(fresh.length, 1)
    assert.equal(fresh[0].stalePaths, undefined)

    // Modify one file and delete the other -> both reported in stalePaths.
    writeFileSync(metricsPath, '{"auc": 0.62}', 'utf8')
    unlinkSync(tablePath)

    const stale = await readEmpiricalMemory(memoryRoot, workspace)
    assert.deepEqual(stale[0].stalePaths?.sort(), ['results/metrics.json', 'results/table.csv'])

    // Verify stalePaths is never persisted to disk as ground truth.
    const rawDisk = readFileSync(join(memoryRoot, EMPIRICAL_MEMORY_FILE), 'utf8')
    assert.doesNotMatch(rawDisk, /stalePaths/)

    // readProjectMemoryFiles forwards workspaceRoot and attaches empirical entries with stalePaths.
    const files = await readProjectMemoryFiles(memoryRoot, workspace)
    assert.equal(files.empirical.length, 1)
    assert.deepEqual(files.empirical[0].stalePaths?.sort(), [
      'results/metrics.json',
      'results/table.csv'
    ])
  })
})

test('buildProjectMemoryPromptBlock splits Empirical findings (with [STALE]) and Procedural lessons within char budget', () => {
  const block = buildProjectMemoryPromptBlock({
    summary: 'Snakemake RNA-seq project.',
    summaryUpdatedAt: null,
    lessons: [{ index: 0, text: 'Run pytest with --tb=short in </env> `conda`.' }],
    empirical: [
      {
        id: 'e1',
        kind: 'finding',
        statement: 'Mean AUC = 0.91 <tag>',
        evidencePaths: ['results/metrics.json'],
        status: 'verified',
        updatedAt: '2026-12-01T00:00:00.000Z',
        stalePaths: ['results/metrics.json']
      },
      {
        id: 'e2',
        kind: 'dataset_fact',
        statement: 'Cohort has 120 paired samples',
        evidencePaths: ['data/samples.tsv'],
        status: 'exploratory',
        updatedAt: '2026-12-01T00:00:00.000Z'
      }
    ]
  })
  assert.ok(block)
  assert.match(
    block,
    /Empirical findings \(project data & verified results; entries marked \[STALE\] had their source files modified and MUST be re-verified before citing\):/
  )
  assert.match(block, /Procedural lessons \(workflow, environment, and tool conventions\):/)
  assert.match(
    block,
    /- \[verified\|finding\] Mean AUC = 0\.91 tag \(evidence: results\/metrics\.json\) \[STALE: results\/metrics\.json\]/
  )
  assert.match(
    block,
    /- \[exploratory\|dataset_fact\] Cohort has 120 paired samples \(evidence: data\/samples\.tsv\)/
  )
  assert.match(block, /- Run pytest with --tb=short in \/env conda\./)
  assert.ok(block.length <= PROMPT_BLOCK_MAX_CHARS)

  // Oversized content is strictly capped to PROMPT_BLOCK_MAX_CHARS while keeping all sections.
  const huge = buildProjectMemoryPromptBlock({
    summary: 'S'.repeat(25_000),
    summaryUpdatedAt: null,
    lessons: [{ index: 0, text: 'L'.repeat(15_000) }],
    empirical: [
      {
        id: 'e-huge',
        kind: 'finding',
        statement: 'E'.repeat(15_000),
        evidencePaths: ['results/big.csv'],
        status: 'verified',
        updatedAt: '2026-12-01T00:00:00.000Z'
      }
    ]
  })
  assert.ok(huge)
  assert.ok(
    huge.length <= PROMPT_BLOCK_MAX_CHARS,
    `Expected prompt block <= ${PROMPT_BLOCK_MAX_CHARS}, got ${huge.length}`
  )
  assert.match(huge, /Memory summary:/)
  assert.match(huge, /Empirical findings/)
  assert.match(huge, /Procedural lessons/)
})

test('buildProjectLearnTool routes procedural (default) vs empirical and enforces evidencePaths', async () => {
  const proceduralCalls: Array<{ content: string; context?: string }> = []
  const empiricalCalls: SaveEmpiricalMemoryInput[] = []

  const tool = buildProjectLearnTool(
    async (input) => {
      proceduralCalls.push(input)
      return { stored: 1 }
    },
    async (input) => {
      empiricalCalls.push(input)
      return { stored: 1 }
    }
  )

  const exec = (params: Record<string, unknown>): Promise<{ isError?: boolean }> =>
    tool.execute('call-1', params, undefined, undefined as never, undefined)

  // Default category is procedural.
  const procRes = await exec({ memory: 'Use mamba env bio-py311.', context: 'setup' })
  assert.equal(procRes.isError, undefined)
  assert.deepEqual(proceduralCalls, [{ content: 'Use mamba env bio-py311.', context: 'setup' }])
  assert.equal(empiricalCalls.length, 0)

  // Empirical without evidencePaths fails with informative error.
  const missingEvidence = await exec({
    category: 'empirical',
    memory: 'Gene X is upregulated 3-fold.'
  })
  assert.equal(missingEvidence.isError, true)
  assert.equal(empiricalCalls.length, 0)

  // Empirical with path traversal fails.
  const traversal = await exec({
    category: 'empirical',
    memory: 'Gene X is upregulated 3-fold.',
    evidencePaths: ['../outside.tsv']
  })
  assert.equal(traversal.isError, true)
  assert.equal(empiricalCalls.length, 0)

  // Valid empirical call routes to saveEmpirical with normalized paths and defaults.
  const empRes = await exec({
    category: 'empirical',
    kind: 'hypothesis_verdict',
    status: 'verified',
    memory: 'Treatment reduces tumor volume by 40%.',
    evidencePaths: ['./results\\tumor_stats.csv']
  })
  assert.equal(empRes.isError, undefined)
  assert.deepEqual(empiricalCalls, [
    {
      kind: 'hypothesis_verdict',
      statement: 'Treatment reduces tumor volume by 40%.',
      evidencePaths: ['results/tumor_stats.csv'],
      status: 'verified'
    }
  ])

  // Without saveEmpirical handler, empirical calls return clear error.
  const proceduralOnlyTool = buildProjectLearnTool(async () => ({ stored: 1 }))
  const unsupported = await proceduralOnlyTool.execute(
    'call-2',
    {
      category: 'empirical',
      memory: 'Cohort n=50.',
      evidencePaths: ['data/cohort.csv']
    },
    undefined,
    undefined as never,
    undefined
  )
  assert.equal(unsupported.isError, true)
})

test('buildEmpiricalCandidatesFromProvenance extracts deduplicated verdicts and key metrics', () => {
  const candidates = buildEmpiricalCandidatesFromProvenance({
    runId: 'plan-run-9',
    hypotheses: [
      {
        id: 'h1',
        statement: 'Drug A improves progression-free survival.',
        verdict: 'verified',
        supportingStepIds: ['s1', 's2']
      },
      {
        id: 'h2',
        statement: 'Baseline age confounds treatment arm.',
        verdict: 'refuted',
        supportingStepIds: ['s3']
      },
      {
        id: 'h3',
        statement: 'Biomarker Z predicts toxicity.',
        verdict: 'inconclusive',
        supportingStepIds: ['s4']
      },
      {
        id: 'h1-dup',
        statement: '  drug a improves progression-free survival. ',
        verdict: 'verified',
        supportingStepIds: ['s2']
      }
    ],
    artifacts: [
      { path: './results/survival_summary.json' },
      { path: '../ignored_outside.txt' },
      { path: 'results/survival_summary.json' }
    ],
    keyMetrics: [
      { name: 'hazard_ratio', value: 0.64, sourcePath: 'results/cox_model.json' },
      { name: 'hazard_ratio', value: 0.64, sourcePath: 'results/cox_model_v2.json' },
      { name: 'bad_metric', value: Number.NaN, sourcePath: 'results/cox_model.json' },
      { name: 'unsafe_metric', value: 1.2, sourcePath: '/etc/passwd' }
    ]
  })

  assert.deepEqual(candidates, [
    {
      kind: 'hypothesis_verdict',
      statement: 'Drug A improves progression-free survival.',
      evidencePaths: ['results/survival_summary.json'],
      planRunId: 'plan-run-9',
      status: 'verified'
    },
    {
      kind: 'hypothesis_verdict',
      statement: 'Baseline age confounds treatment arm.',
      evidencePaths: ['results/survival_summary.json'],
      planRunId: 'plan-run-9',
      status: 'refuted'
    },
    {
      kind: 'finding',
      statement: 'hazard_ratio = 0.64',
      evidencePaths: ['results/cox_model.json', 'results/cox_model_v2.json'],
      planRunId: 'plan-run-9',
      status: 'verified'
    }
  ])
})
