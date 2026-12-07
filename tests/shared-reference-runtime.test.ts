import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  acquireLocalAssetLock,
  makeTreeWritable,
  saveHostResourceStoreConfig,
  scanLocalSharedAssets
} from '../src/main/agent/resources/index'
import {
  computePayloadRelativePath,
  extractDeclaredLabels,
  formatRemoteStorageRecommendation,
  prepareLocalSharedAssetRun
} from '../src/main/agent/wrappers/composition/shared-assets'
import { findWrapperCompositionEntry } from '../src/main/agent/wrappers/composition/discovery'
import { LOCAL_RESOURCE_HOST_ID } from '../src/shared/sharedReferenceTypes'
import { formatJobStatus } from '../src/main/agent/wrappers/composition/job-format'
import { WrapperJobManager } from '../src/main/agent/wrappers/composition/job-manager'
import type { ResolvedRemoteTarget } from '../src/main/agent/wrappers/remote-connection-resolver'
import { listWrapperRuns, readWrapperRun } from '../src/main/agent/wrappers/store'
import { createLocalShellSession, installSetsidShim } from './helpers/localShellSession'

const SHARED_WRAPPER_ID = 'nf-core/modules/star-genomegenerate'

function writeSharedIndexWrapper(wrappersRoot: string): void {
  const componentDir = join(wrappersRoot, 'modules', 'star', 'genomegenerate')
  const wrapperDir = join(componentDir, 'wrapper')
  mkdirSync(wrapperDir, { recursive: true })
  writeFileSync(
    join(wrapperDir, 'wrapper.yaml'),
    [
      `id: ${SHARED_WRAPPER_ID}`,
      'name: STAR GenomeGenerate',
      'summary: Build a STAR alignment index from reference FASTA.',
      'params:',
      '  fasta:',
      '    kind: input',
      '    type: file',
      '    required: true',
      '  sjdb_overhang:',
      '    kind: option',
      '    type: integer',
      '    minimum: 1',
      '    maximum: 1000',
      '  species:',
      '    kind: option',
      '    type: string',
      '  outdir:',
      '    kind: output',
      '    type: directory',
      '    required: false',
      'outputs:',
      '  index:',
      '    type: directory',
      "    path: '${outdir}/star_index'",
      '    primary: true',
      '    sharedAsset:',
      '      kind: star_index',
      '      keyParams: [fasta, sjdb_overhang]',
      '      labelParams: [species]',
      ''
    ].join('\n')
  )
  writeFileSync(
    join(wrapperDir, 'main.nf'),
    [
      'process STAR_GENOMEGENERATE {',
      "  container 'quay.io/biocontainers/star:2.7.11a--h0033a41_0'",
      '  output: path "star_index"',
      '  script: "echo star"',
      '}',
      ''
    ].join('\n')
  )
  writeFileSync(
    join(wrapperDir, 'params.json'),
    JSON.stringify({ sjdb_overhang: 99, species: 'human', outdir: 'results' }, null, 2)
  )
}

function writeFakeStarNextflow(
  binPath: string,
  invocationsFile: string,
  dockerConfigDumpFile: string
): string {
  const script = `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const args = process.argv.slice(2)
if (args[0] === '-version') {
  console.log('      version 26.04.6 build 12646')
  process.exit(0)
}
const paramsPath = args[args.indexOf('-params-file') + 1]
const params = JSON.parse(fs.readFileSync(paramsPath, 'utf8'))
fs.appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({ outdir: params.outdir, overhang: params.sjdb_overhang }) + '\\n')
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '-c' && args[i + 1] && fs.existsSync(args[i + 1])) {
    const cfg = fs.readFileSync(args[i + 1], 'utf8')
    if (cfg.includes('docker.runOptions')) {
      fs.writeFileSync(${JSON.stringify(dockerConfigDumpFile)}, cfg)
    }
  }
}
console.log('[PROCESS 11/abcdef] STAR_GENOMEGENERATE (ref)')
if (process.env.PHI_TEST_NF_FAIL === '1') {
  const partialDir = path.join(params.outdir, 'star_index')
  fs.mkdirSync(partialDir, { recursive: true })
  fs.writeFileSync(path.join(partialDir, 'partial.tmp'), 'corrupt')
  console.error('simulated build failure')
  process.exit(1)
}
const indexDir = path.join(params.outdir, 'star_index')
fs.mkdirSync(indexDir, { recursive: true })
fs.writeFileSync(path.join(indexDir, 'SAindex'), 'INDEX_' + params.sjdb_overhang)
fs.writeFileSync(path.join(indexDir, 'genomeParameters.txt'), 'sjdbOverhang\\t' + params.sjdb_overhang + '\\n')
console.log('[SUCCESS] completed=1 failed=0 cached=0')
process.exit(0)
`
  writeFileSync(binPath, script)
  chmodSync(binPath, 0o755)
  return binPath
}

function readInvocations(filePath: string): Array<{ outdir: string; overhang: number }> {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { outdir: string; overhang: number })
}

test('local shared asset lifecycle: publish, Docker ro bind mount, 0-second reuse, semantic isolation, failure & disabled safety', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-shared-rt-local-'))
  const agentDir = join(root, 'agent')
  const wrappersRoot = join(root, 'wrappers')
  const invocationsFile = join(root, 'invocations.jsonl')
  const dockerConfigDump = join(root, 'docker.config')
  const fastaPath = join(root, 'genome.fa')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(fastaPath, '>chr1\nACGTACGTACGT\n')
  writeSharedIndexWrapper(wrappersRoot)
  const fakeNf = writeFakeStarNextflow(join(root, 'fake-nf'), invocationsFile, dockerConfigDump)

  const manager = new WrapperJobManager({
    agentDir: () => agentDir,
    discovery: { sourceRoot: wrappersRoot },
    wrappersRoot: () => wrappersRoot,
    progressThrottleMs: 0,
    nextflowLaunch: { hostNextflowPath: () => fakeNf }
  })

  try {
    // Run 1: produces asset, commits to <agentDir>/resources/assets, symlinks outdirA, mounts :ro in Docker
    const outdirA = join(root, 'projectA', 'results')
    const start1 = await manager.start({
      id: SHARED_WRAPPER_ID,
      overrides: { fasta: fastaPath, sjdb_overhang: 99, species: 'human', outdir: outdirA },
      profile: 'docker',
      resources: { cpus: 4, memory: '8 GB' }
    })
    assert.equal(start1.ok, true, JSON.stringify(start1))
    const done1 = await manager.wait(start1.status.runId, 15_000)
    assert.equal(done1?.state, 'completed')
    assert.equal(readInvocations(invocationsFile).length, 1)

    const assetsRoot = join(agentDir, 'resources', 'assets')
    const dockerCfg = readFileSync(dockerConfigDump, 'utf8')
    assert.ok(
      dockerCfg.includes(`-v "${assetsRoot}:${assetsRoot}:ro"`),
      `expected Docker read-only bind mount for shared assets root, got:\n${dockerCfg}`
    )

    const published1 = done1?.sharedAssets?.published
    assert.equal(published1?.length, 1)
    assert.equal(published1?.[0].outputId, 'index')
    assert.equal(published1?.[0].kind, 'star_index')
    assert.match(published1?.[0].assetId ?? '', /^star_index\/[a-f0-9]{24}$/)

    const outLinkA = join(outdirA, 'star_index')
    assert.equal(lstatSync(outLinkA).isSymbolicLink(), true)
    assert.equal(realpathSync(outLinkA), realpathSync(published1![0].path))
    assert.equal(readFileSync(join(outLinkA, 'SAindex'), 'utf8'), 'INDEX_99')
    assert.match(formatJobStatus(done1!), /Published shared assets: star_index\//)

    // Run 2: different project/outdir & different cpus/memory, same semantic keyParams -> 0-second reuse!
    const outdirB = join(root, 'projectB', 'results')
    const start2 = await manager.start({
      id: SHARED_WRAPPER_ID,
      overrides: { fasta: fastaPath, sjdb_overhang: 99, species: 'human', outdir: outdirB },
      profile: 'docker',
      resources: { cpus: 8, memory: '16 GB' }
    })
    assert.equal(start2.ok, true, JSON.stringify(start2))
    assert.equal(start2.status.state, 'completed', 'cache hit must short-circuit synchronously')
    assert.equal(readInvocations(invocationsFile).length, 1, 'Nextflow must NOT run on cache hit')

    const reused2 = start2.status.sharedAssets?.reused
    assert.equal(reused2?.length, 1)
    assert.equal(reused2?.[0].assetId, published1![0].assetId)
    assert.equal(
      readWrapperRun(start2.status.runId, agentDir)?.sharedAssets?.reused?.[0].assetId,
      published1![0].assetId
    )
    const outLinkB = join(outdirB, 'star_index')
    assert.equal(lstatSync(outLinkB).isSymbolicLink(), true)
    assert.equal(realpathSync(outLinkB), realpathSync(published1![0].path))
    assert.match(formatJobStatus(start2.status), /Reused shared assets: star_index\//)

    // Run 3: changed semantic keyParam (sjdb_overhang: 149) -> distinct fingerprint, builds & publishes!
    const outdirC = join(root, 'projectC', 'results')
    const start3 = await manager.start({
      id: SHARED_WRAPPER_ID,
      overrides: { fasta: fastaPath, sjdb_overhang: 149, species: 'human', outdir: outdirC },
      profile: 'docker'
    })
    assert.equal(start3.ok, true, JSON.stringify(start3))
    const done3 = await manager.wait(start3.status.runId, 15_000)
    assert.equal(done3?.state, 'completed')
    assert.equal(readInvocations(invocationsFile).length, 2)
    const published3 = done3?.sharedAssets?.published
    assert.equal(published3?.length, 1)
    assert.notEqual(published3?.[0].assetId, published1![0].assetId)
    assert.equal(scanLocalSharedAssets(join(agentDir, 'resources')).length, 2)

    // Run 4: failing run must NOT commit anything into assets/
    process.env.PHI_TEST_NF_FAIL = '1'
    try {
      const outdirFail = join(root, 'projectFail', 'results')
      const start4 = await manager.start({
        id: SHARED_WRAPPER_ID,
        overrides: { fasta: fastaPath, sjdb_overhang: 200, species: 'human', outdir: outdirFail },
        profile: 'docker'
      })
      assert.equal(start4.ok, true, JSON.stringify(start4))
      const done4 = await manager.wait(start4.status.runId, 15_000)
      assert.equal(done4?.state, 'failed')
      assert.equal(done4?.sharedAssets, undefined)
      assert.equal(scanLocalSharedAssets(join(agentDir, 'resources')).length, 2)
    } finally {
      delete process.env.PHI_TEST_NF_FAIL
    }

    // Run 5: sharingMode === 'disabled' -> neither reuses nor publishes
    saveHostResourceStoreConfig(
      LOCAL_RESOURCE_HOST_ID,
      { sharingMode: 'disabled', readOnlyRoots: [] },
      agentDir
    )
    const outdirDisabled = join(root, 'projectDisabled', 'results')
    const start5 = await manager.start({
      id: SHARED_WRAPPER_ID,
      overrides: { fasta: fastaPath, sjdb_overhang: 99, species: 'human', outdir: outdirDisabled },
      profile: 'docker'
    })
    assert.equal(start5.ok, true, JSON.stringify(start5))
    const done5 = await manager.wait(start5.status.runId, 15_000)
    assert.equal(done5?.state, 'completed')
    assert.equal(readInvocations(invocationsFile).length, 4)
    assert.equal(done5?.sharedAssets, undefined)
    assert.equal(lstatSync(join(outdirDisabled, 'star_index')).isSymbolicLink(), false)
  } finally {
    makeTreeWritable(join(agentDir, 'resources'))
    rmSync(root, { recursive: true, force: true })
  }
})

test('remote shared asset lifecycle: unconfigured host probe, configured publish & ro bind mount, and remote cache reuse', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-shared-rt-remote-'))
  const agentDir = join(root, 'agent')
  const wrappersRoot = join(root, 'wrappers')
  const remoteRoot = join(root, 'remote-workspace')
  const remoteStoreRoot = join(root, 'remote-shared-store')
  const remoteReadOnlyRoot = join(root, 'remote-igenomes')
  const shimDir = join(root, 'shim')
  const invocationsFile = join(root, 'remote-invocations.jsonl')
  const dockerConfigDump = join(root, 'remote-docker.config')
  const remoteFasta = join(remoteRoot, 'inputs', 'genome.fa')

  mkdirSync(agentDir, { recursive: true })
  mkdirSync(join(remoteRoot, 'inputs'), { recursive: true })
  mkdirSync(remoteStoreRoot, { recursive: true })
  mkdirSync(remoteReadOnlyRoot, { recursive: true })
  mkdirSync(shimDir, { recursive: true })
  writeFileSync(remoteFasta, '>chr1\nACGTACGTACGT\n')
  writeSharedIndexWrapper(wrappersRoot)
  const fakeNf = writeFakeStarNextflow(join(root, 'fake-nf'), invocationsFile, dockerConfigDump)
  const restoreSetsid = installSetsidShim(shimDir)
  const session = createLocalShellSession(remoteRoot)
  const hostProfileId = 'hpc-shared-test'

  const resolved: ResolvedRemoteTarget = {
    target: {
      connection: { host: 'login.hpc.test' },
      workspaceRoot: remoteRoot,
      agentDir,
      hpc: { scheduler: 'local', runtime: 'singularity', nextflowBin: fakeNf },
      connectImpl: async () => session,
      pollIntervalMs: 30,
      skipPreflight: true
    },
    connectionId: 'conn-1',
    projectId: 'proj-1',
    hostProfileId
  }

  const manager = new WrapperJobManager({
    agentDir: () => agentDir,
    discovery: { sourceRoot: wrappersRoot },
    wrappersRoot: () => wrappersRoot,
    progressThrottleMs: 0,
    killGraceMs: 500,
    resolveRemoteTarget: () => resolved
  })

  try {
    // 1) Unconfigured remote host -> O(1) storage probe + recommendation, NO junk run record
    const blocked = await manager.start({
      id: SHARED_WRAPPER_ID,
      overrides: { fasta: remoteFasta, sjdb_overhang: 99, species: 'human' },
      target: 'remote'
    })
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /hpc-shared-test/)
    assert.match(blocked.error, /Probed storage candidates:/)
    assert.ok(blocked.error.includes(realpathSync(remoteRoot)), blocked.error)
    assert.match(blocked.error, /"user".*"group".*"disabled"/)
    assert.equal(listWrapperRuns(agentDir).length, 0, 'unconfigured probe must not create a run')

    // 2) Configure host shared resource store (group mode + readOnlyRoots)
    saveHostResourceStoreConfig(
      hostProfileId,
      {
        writableRoot: remoteStoreRoot,
        sharingMode: 'group',
        readOnlyRoots: [remoteReadOnlyRoot],
        confirmedAt: new Date().toISOString()
      },
      agentDir
    )

    // 3) Run 1 on configured remote host -> builds, mounts :ro in Singularity, commits & symlinks
    const remoteOut1 = join(remoteRoot, 'proj1-out')
    const start1 = await manager.start({
      id: SHARED_WRAPPER_ID,
      overrides: { fasta: remoteFasta, sjdb_overhang: 99, species: 'human', outdir: remoteOut1 },
      target: 'remote'
    })
    assert.equal(start1.ok, true, JSON.stringify(start1))
    const done1 = await manager.wait(start1.status.runId, 15_000)
    assert.equal(done1?.state, 'completed', done1?.logTail)
    assert.equal(readInvocations(invocationsFile).length, 1)

    const remoteConfigPath = join(
      remoteRoot,
      'wrappers',
      'runs',
      start1.status.runId,
      'phi_remote.config'
    )
    const remoteConfigText = readFileSync(remoteConfigPath, 'utf8')
    const remoteAssetsRoot = join(remoteStoreRoot, 'assets')
    assert.ok(
      remoteConfigText.includes(`-B "${remoteAssetsRoot}:${remoteAssetsRoot}:ro"`),
      remoteConfigText
    )
    assert.ok(
      remoteConfigText.includes(`-B "${remoteReadOnlyRoot}:${remoteReadOnlyRoot}:ro"`),
      remoteConfigText
    )

    const published1 = done1?.sharedAssets?.published
    assert.equal(published1?.length, 1)
    assert.equal(published1?.[0].kind, 'star_index')
    assert.equal(lstatSync(join(remoteOut1, 'star_index')).isSymbolicLink(), true)
    assert.equal(realpathSync(join(remoteOut1, 'star_index')), realpathSync(published1![0].path))

    // 4) Run 2 on remote host with different outdir & resources -> 0-second remote cache hit!
    const remoteOut2 = join(remoteRoot, 'proj2-out')
    const start2 = await manager.start({
      id: SHARED_WRAPPER_ID,
      overrides: { fasta: remoteFasta, sjdb_overhang: 99, species: 'human', outdir: remoteOut2 },
      target: 'remote',
      resources: { cpus: 12, memory: '32 GB' }
    })
    assert.equal(start2.ok, true, JSON.stringify(start2))
    const done2 = await manager.wait(start2.status.runId, 15_000)
    assert.equal(done2?.state, 'completed', done2?.logTail)
    assert.equal(
      readInvocations(invocationsFile).length,
      1,
      'Remote Nextflow must NOT run on shared asset cache hit'
    )
    const reused2 = done2?.sharedAssets?.reused
    assert.equal(reused2?.length, 1)
    assert.equal(reused2?.[0].assetId, published1![0].assetId)
    assert.equal(lstatSync(join(remoteOut2, 'star_index')).isSymbolicLink(), true)
    assert.equal(realpathSync(join(remoteOut2, 'star_index')), realpathSync(published1![0].path))
    assert.match(formatJobStatus(done2!), /Reused shared assets: star_index\//)
  } finally {
    restoreSetsid()
    makeTreeWritable(remoteStoreRoot)
    rmSync(root, { recursive: true, force: true })
  }
})

test('local cancelled run and busy-lock best-effort commit safety, plus chained upstream assetId tracking', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-shared-rt-edge-'))
  const agentDir = join(root, 'agent')
  const wrappersRoot = join(root, 'wrappers')
  const invocationsFile = join(root, 'invocations.jsonl')
  const dockerConfigDump = join(root, 'docker.config')
  mkdirSync(agentDir, { recursive: true })
  writeSharedIndexWrapper(wrappersRoot)

  // Add a file-producing reference_genome wrapper to test file payloadRelativePath + upstream chaining
  const fetchWrapperDir = join(wrappersRoot, 'modules', 'ref', 'fetch', 'wrapper')
  mkdirSync(fetchWrapperDir, { recursive: true })
  writeFileSync(
    join(fetchWrapperDir, 'wrapper.yaml'),
    [
      'id: nf-core/modules/reference-fetch',
      'name: Reference Fetch',
      'summary: Fetch a reference FASTA file.',
      'params:',
      '  release:',
      '    kind: option',
      '    type: string',
      '    required: true',
      '  outdir:',
      '    kind: output',
      '    type: directory',
      '    required: false',
      'outputs:',
      '  fasta:',
      '    type: file',
      "    path: '${outdir}/genome.fa'",
      '    primary: true',
      '    sharedAsset:',
      '      kind: reference_genome',
      '      keyParams: [release]',
      '      labelParams: [release]',
      ''
    ].join('\n')
  )
  writeFileSync(
    join(fetchWrapperDir, 'main.nf'),
    "process FETCH { container 'quay.io/biocontainers/curl:8.0'; script: 'true' }\n"
  )
  writeFileSync(join(fetchWrapperDir, 'params.json'), JSON.stringify({ outdir: 'results' }))

  const fakeNfPath = join(root, 'fake-nf-edge')
  writeFileSync(
    fakeNfPath,
    `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const args = process.argv.slice(2)
if (args[0] === '-version') { console.log('      version 26.04.6 build 12646'); process.exit(0) }
const params = JSON.parse(fs.readFileSync(args[args.indexOf('-params-file') + 1], 'utf8'))
fs.appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify(params) + '\\n')
if (process.env.PHI_TEST_HANG === '1') {
  console.log('[PROCESS 11/abcdef] STAR_GENOMEGENERATE (hang)')
  setInterval(() => {}, 1000)
} else if (params.release) {
  fs.mkdirSync(params.outdir, { recursive: true })
  fs.writeFileSync(path.join(params.outdir, 'genome.fa'), '>chr1\\nACGT\\n')
  process.exit(0)
} else {
  const indexDir = path.join(params.outdir, 'star_index')
  fs.mkdirSync(indexDir, { recursive: true })
  fs.writeFileSync(path.join(indexDir, 'SAindex'), 'CHAINED')
  process.exit(0)
}
`
  )
  chmodSync(fakeNfPath, 0o755)
  void dockerConfigDump

  const manager = new WrapperJobManager({
    agentDir: () => agentDir,
    discovery: { sourceRoot: wrappersRoot },
    wrappersRoot: () => wrappersRoot,
    progressThrottleMs: 0,
    killGraceMs: 200,
    nextflowLaunch: { hostNextflowPath: () => fakeNfPath }
  })

  try {
    // 1) Fetch reference FASTA (file asset)
    const fetchOut = join(root, 'fetch-out')
    const fetchStart = await manager.start({
      id: 'nf-core/modules/reference-fetch',
      overrides: { release: 'GRCh38.p14', outdir: fetchOut },
      profile: 'docker'
    })
    assert.equal(fetchStart.ok, true)
    const fetchDone = await manager.wait(fetchStart.status.runId, 15_000)
    assert.equal(fetchDone?.state, 'completed')
    const fastaAsset = fetchDone?.sharedAssets?.published?.[0]
    assert.ok(fastaAsset)
    assert.equal(fastaAsset.kind, 'reference_genome')
    assert.ok(fastaAsset.path.endsWith('/payload/genome.fa'))

    // 2) Build STAR index consuming the symlinked FASTA -> upstreamAssetIds links back to reference_genome!
    const indexOut = join(root, 'index-out')
    const idxStart = await manager.start({
      id: SHARED_WRAPPER_ID,
      overrides: { fasta: join(fetchOut, 'genome.fa'), sjdb_overhang: 99, outdir: indexOut },
      profile: 'docker'
    })
    assert.equal(idxStart.ok, true)
    const idxDone = await manager.wait(idxStart.status.runId, 15_000)
    assert.equal(idxDone?.state, 'completed')
    const starAsset = idxDone?.sharedAssets?.published?.[0]
    assert.ok(starAsset)
    const assets = scanLocalSharedAssets(join(agentDir, 'resources'))
    const starRecord = assets.find((a) => a.assetId === starAsset.assetId)
    assert.deepEqual(starRecord?.upstreamAssetIds, [fastaAsset.assetId])

    // 3) Cancelled run must NOT commit any asset
    process.env.PHI_TEST_HANG = '1'
    try {
      const cancelOut = join(root, 'cancel-out')
      const cancelStart = await manager.start({
        id: SHARED_WRAPPER_ID,
        overrides: { fasta: join(fetchOut, 'genome.fa'), sjdb_overhang: 300, outdir: cancelOut },
        profile: 'docker'
      })
      assert.equal(cancelStart.ok, true)
      await manager.cancel(cancelStart.status.runId)
      const cancelDone = await manager.wait(cancelStart.status.runId, 10_000)
      assert.equal(cancelDone?.state, 'cancelled')
      assert.equal(cancelDone?.sharedAssets, undefined)
      assert.equal(scanLocalSharedAssets(join(agentDir, 'resources')).length, 2)
    } finally {
      delete process.env.PHI_TEST_HANG
    }

    // 4) Busy lock during commit must never fail a completed run (best-effort commit)
    const lockOut = join(root, 'lock-out')
    const entry = findWrapperCompositionEntry(SHARED_WRAPPER_ID, { sourceRoot: wrappersRoot })!
    const prep = prepareLocalSharedAssetRun({
      entry,
      params: { fasta: join(fetchOut, 'genome.fa'), sjdb_overhang: 75, outdir: lockOut },
      profile: 'docker',
      agentDir
    })
    assert.equal(prep.action, 'publish')
    const heldLock = acquireLocalAssetLock(join(agentDir, 'resources'), prep.planned[0].fingerprint)
    assert.ok(heldLock)
    try {
      const lockStart = await manager.start({
        id: SHARED_WRAPPER_ID,
        overrides: { fasta: join(fetchOut, 'genome.fa'), sjdb_overhang: 75, outdir: lockOut },
        profile: 'docker'
      })
      assert.equal(lockStart.ok, true)
      const lockDone = await manager.wait(lockStart.status.runId, 15_000)
      assert.equal(lockDone?.state, 'completed', 'busy lock must not fail a completed run')
      assert.match(lockDone?.logTail ?? '', /lock is held/)
      assert.equal(lockDone?.sharedAssets, undefined)
    } finally {
      heldLock.release()
    }
  } finally {
    makeTreeWritable(join(agentDir, 'resources'))
    rmSync(root, { recursive: true, force: true })
  }
})

test('shared-assets helpers: payloadRelativePath, extractDeclaredLabels, and formatRemoteStorageRecommendation', () => {
  assert.equal(computePayloadRelativePath({ type: 'directory' }, '/tmp/out/star_index'), '.')
  assert.equal(computePayloadRelativePath({ type: 'file' }, '/tmp/out/genome.fa'), 'genome.fa')
  assert.throws(() => computePayloadRelativePath({ type: 'file' }, '/tmp/out/..'))

  assert.deepEqual(
    extractDeclaredLabels(['species', 'release', 'empty', 'enabled', 'missing'], {
      species: ' Homo sapiens ',
      release: 112,
      empty: '   ',
      enabled: true
    }),
    { species: 'Homo sapiens', release: '112', enabled: 'true' }
  )
  assert.equal(extractDeclaredLabels(undefined, { species: 'human' }), undefined)

  const rec = formatRemoteStorageRecommendation('hpc-cluster-1', {
    hostProfileId: 'hpc-cluster-1',
    probedAt: '2026-12-07T00:00:00Z',
    candidates: [
      {
        path: '/work/lab/phi',
        source: '$WORK',
        availableBytes: 2.5 * 1024 ** 4,
        fsType: 'lustre',
        sharedFs: true,
        volatileRisk: false,
        writable: true,
        capacityStatus: 'ok',
        groupSharedHint: true,
        recommended: true
      },
      {
        path: '/home/alice',
        source: '$HOME',
        availableBytes: 12 * 1024 ** 3,
        fsType: 'nfs',
        sharedFs: true,
        volatileRisk: false,
        writable: true,
        capacityStatus: 'ok',
        groupSharedHint: false,
        warning: 'Home directory has less than 50 GiB available.'
      }
    ],
    readOnlyRoots: [{ path: '/shared/igenomes', source: 'well-known', readable: true }]
  })
  assert.match(rec, /\/work\/lab\/phi \[recommended\]/)
  assert.match(rec, /2\.5 TiB free/)
  assert.match(rec, /shared fs/)
  assert.match(rec, /group-shared/)
  assert.match(rec, /12\.0 GiB free/)
  assert.match(rec, /Warning: Home directory has less than 50 GiB available\./)
  assert.match(rec, /\/shared\/igenomes \(source: well-known, readable\)/)
})
