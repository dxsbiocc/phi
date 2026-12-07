import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  acquireLocalAssetLock,
  buildCommitRemoteSharedAssetCommand,
  buildLinkRemoteOutputCommand,
  commitLocalSharedAsset,
  commitRemoteSharedAsset,
  computeSharedAssetFingerprint,
  extractWrapperToolVersionFingerprint,
  fingerprintLocalInputValue,
  fingerprintRemoteInputPath,
  getAllowedSharedReadRoots,
  linkLocalOutputToSharedAsset,
  linkRemoteOutputToSharedAsset,
  listHostResourceStoreConfigs,
  listRemoteSharedAssets,
  localAssetDir,
  localAssetManifestPath,
  localAssetsRoot,
  localRegistryPath,
  lookupLocalSharedAsset,
  lookupRemoteSharedAsset,
  makeTreeWritable,
  readHostResourceStoreConfig,
  rebuildLocalRegistry,
  resolveLocalResourceStoreConfig,
  resolveUpstreamAssetIdFromPath,
  resourceConfigStorePath,
  saveHostResourceStoreConfig
} from '../src/main/agent/resources/index'
import type {
  RemoteExecResult,
  RemoteSshSession
} from '../src/main/agent/wrappers/remote-ssh-session'
import { LOCAL_RESOURCE_HOST_ID, type SharedAssetRecord } from '../src/shared/sharedReferenceTypes'

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'phi-shared-ref-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      makeTreeWritable(dir)
      rmSync(dir, { recursive: true, force: true })
    })
}

function makeRecord(overrides: Partial<SharedAssetRecord> = {}): SharedAssetRecord {
  const kind = overrides.kind ?? 'reference_genome'
  const fingerprint = overrides.fingerprint ?? '0123456789abcdef01234567'
  return {
    schemaVersion: 1,
    assetId: `${kind}/${fingerprint}`,
    kind,
    fingerprint,
    wrapperId: 'phi/reference-genome-fetch',
    outputId: 'fasta',
    outputType: 'file',
    payloadRelativePath: 'genome.fa',
    toolVersionFingerprint: 'container:abcdef0123456789',
    platform: { os: 'linux', arch: 'x64' },
    keyParams: { species: 'homo_sapiens', assembly: 'GRCh38' },
    createdAt: '2026-12-07T00:00:00.000Z',
    ...overrides
  }
}

function createMockSshSession(
  execImpl: (command: string) => RemoteExecResult | Promise<RemoteExecResult>
): { session: RemoteSshSession; commands: string[] } {
  const commands: string[] = []
  const session: RemoteSshSession = {
    async exec(command: string) {
      commands.push(command)
      return await execImpl(command)
    },
    async readTextFile() {
      throw new Error('not implemented in mock')
    },
    async writeTextFile() {
      throw new Error('not implemented in mock')
    },
    async mkdirp() {
      throw new Error('not implemented in mock')
    },
    async exists() {
      return false
    },
    async uploadFile() {
      throw new Error('not implemented in mock')
    },
    async close() {
      await Promise.resolve()
    }
  }
  return { session, commands }
}

function createPosixShellSshSession(): { session: RemoteSshSession; commands: string[] } {
  return createMockSshSession((command) => {
    const res = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' })
    return {
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      code: res.status,
      signal: res.signal
    }
  })
}

describe('host-config-store', () => {
  it('persists, lists, deletes host configs with mode 0600 and normalizes trailing slashes', async () => {
    await withTempDir((agentDir) => {
      assert.equal(readHostResourceStoreConfig('cluster-a', agentDir), undefined)

      saveHostResourceStoreConfig(
        'cluster-a',
        {
          writableRoot: '/work/lab/phi-resources///',
          sharingMode: 'group',
          readOnlyRoots: ['/shared/igenomes/', '/shared/igenomes', '/refdata///'],
          confirmedAt: '2026-12-07T08:00:00Z'
        },
        agentDir
      )

      const storeFile = resourceConfigStorePath(agentDir)
      assert.equal(statSync(storeFile).mode & 0o777, 0o600)

      const loaded = readHostResourceStoreConfig('cluster-a', agentDir)
      assert.deepEqual(loaded, {
        writableRoot: '/work/lab/phi-resources',
        sharingMode: 'group',
        readOnlyRoots: ['/shared/igenomes', '/refdata'],
        confirmedAt: '2026-12-07T08:00:00Z'
      })

      assert.deepEqual(Object.keys(listHostResourceStoreConfigs(agentDir)), ['cluster-a'])

      saveHostResourceStoreConfig('cluster-a', null, agentDir)
      assert.equal(readHostResourceStoreConfig('cluster-a', agentDir), undefined)
      assert.deepEqual(listHostResourceStoreConfigs(agentDir), {})
    })
  })

  it('validates paths, sharingMode, and disabled mode rules', async () => {
    await withTempDir((agentDir) => {
      saveHostResourceStoreConfig(
        'disabled-host',
        { sharingMode: 'disabled', readOnlyRoots: ['/shared/ref'] },
        agentDir
      )
      assert.deepEqual(readHostResourceStoreConfig('disabled-host', agentDir), {
        sharingMode: 'disabled',
        readOnlyRoots: ['/shared/ref']
      })

      assert.throws(() =>
        saveHostResourceStoreConfig(
          'bad-missing-root',
          { sharingMode: 'user', readOnlyRoots: [] },
          agentDir
        )
      )
      assert.throws(() =>
        saveHostResourceStoreConfig(
          'bad-rel',
          { writableRoot: 'relative/path', sharingMode: 'user', readOnlyRoots: [] },
          agentDir
        )
      )
      assert.throws(() =>
        saveHostResourceStoreConfig(
          'bad-dotdot',
          { writableRoot: '/work/../etc', sharingMode: 'user', readOnlyRoots: [] },
          agentDir
        )
      )
      assert.throws(() =>
        saveHostResourceStoreConfig(
          'bad-newline',
          { writableRoot: '/work/ref\nrm -rf /', sharingMode: 'user', readOnlyRoots: [] },
          agentDir
        )
      )
      assert.throws(() =>
        saveHostResourceStoreConfig(
          'bad-mode',
          {
            writableRoot: '/work/ref',
            sharingMode: 'public' as 'user',
            readOnlyRoots: []
          },
          agentDir
        )
      )
    })
  })

  it('resolves default local config and computes allowed read roots', async () => {
    await withTempDir((agentDir) => {
      const defaultLocal = resolveLocalResourceStoreConfig(agentDir)
      assert.deepEqual(defaultLocal, {
        writableRoot: join(agentDir, 'resources'),
        sharingMode: 'user',
        readOnlyRoots: []
      })

      saveHostResourceStoreConfig(
        LOCAL_RESOURCE_HOST_ID,
        {
          writableRoot: '/Volumes/BigDisk/phi-refs/',
          sharingMode: 'user',
          readOnlyRoots: ['/Volumes/Shared/igenomes/']
        },
        agentDir
      )
      const savedLocal = resolveLocalResourceStoreConfig(agentDir)
      assert.equal(savedLocal.writableRoot, '/Volumes/BigDisk/phi-refs')

      assert.deepEqual(
        getAllowedSharedReadRoots(
          {
            writableRoot: '/work/phi',
            sharingMode: 'group',
            readOnlyRoots: ['/work/phi/assets/', '/shared/igenomes/']
          },
          { posixMode: true }
        ),
        ['/work/phi/assets', '/shared/igenomes']
      )

      assert.deepEqual(
        getAllowedSharedReadRoots(
          {
            writableRoot: '/work/phi',
            sharingMode: 'disabled',
            readOnlyRoots: ['/shared/igenomes']
          },
          { posixMode: true }
        ),
        ['/shared/igenomes']
      )
    })
  })
})

describe('fingerprint engine', () => {
  it('extracts container, conda, and workflow fallback tool version fingerprints', async () => {
    await withTempDir((dir) => {
      const moduleDir = join(dir, 'modules', 'star')
      mkdirSync(moduleDir, { recursive: true })
      const moduleNf = join(moduleDir, 'main.nf')
      const wrapperNf = join(dir, 'main.nf')
      writeFileSync(
        join(moduleDir, 'environment.yml'),
        'dependencies:\n  - bioconda::star=2.7.11b\n',
        'utf8'
      )
      writeFileSync(
        moduleNf,
        [
          'process STAR_GENOMEGENERATE {',
          '  conda "${moduleDir}/environment.yml"',
          "  container 'biocontainers/star:2.7.11b--h43eeafb_0'",
          '  script:',
          '  "STAR --runMode genomeGenerate"',
          '}'
        ].join('\n'),
        'utf8'
      )
      writeFileSync(
        wrapperNf,
        "include { STAR_GENOMEGENERATE } from './modules/star/main.nf'\n",
        'utf8'
      )

      const dockerFp = extractWrapperToolVersionFingerprint(wrapperNf, 'docker')
      const singularityFp = extractWrapperToolVersionFingerprint(wrapperNf, 'singularity')
      const condaFp = extractWrapperToolVersionFingerprint(wrapperNf, 'conda')
      const fallbackFp = extractWrapperToolVersionFingerprint(wrapperNf, 'standard')

      assert.match(dockerFp, /^container:[a-f0-9]{16}$/)
      assert.equal(dockerFp, singularityFp)
      assert.match(condaFp, /^conda:[a-f0-9]{16}$/)
      assert.match(fallbackFp, /^workflow:[a-f0-9]{16}$/)

      // Updating environment.yml changes conda fingerprint but not container fingerprint.
      writeFileSync(
        join(moduleDir, 'environment.yml'),
        'dependencies:\n  - bioconda::star=2.7.11c\n',
        'utf8'
      )
      assert.equal(extractWrapperToolVersionFingerprint(wrapperNf, 'docker'), dockerFp)
      assert.notEqual(extractWrapperToolVersionFingerprint(wrapperNf, 'conda'), condaFp)
    })
  })

  it('ignores runtime-only params and distinguishes keyParams, toolVersion, and platform', () => {
    const base = computeSharedAssetFingerprint({
      wrapperId: 'nf-core/star-genomegenerate',
      outputId: 'index',
      kind: 'star_index',
      keyParams: ['fasta', 'gtf', 'sjdb_overhang', 'cpus', 'outdir'],
      params: {
        fasta: 'asset:reference_genome/0123456789abcdef01234567',
        gtf: 'asset:reference_annotation/fedcba9876543210fedcba98',
        sjdb_overhang: 99,
        cpus: 8,
        memory: '32 GB',
        time: '2h',
        outdir: '/project-a/results'
      },
      toolVersionFingerprint: 'container:1111222233334444',
      platform: { os: 'linux', arch: 'x64' }
    })

    const differentRuntime = computeSharedAssetFingerprint({
      wrapperId: 'nf-core/star-genomegenerate',
      outputId: 'index',
      kind: 'star_index',
      keyParams: ['sjdb_overhang', 'gtf', 'fasta'],
      params: {
        fasta: 'asset:reference_genome/0123456789abcdef01234567',
        gtf: 'asset:reference_annotation/fedcba9876543210fedcba98',
        sjdb_overhang: 99,
        cpus: 32,
        memory: '128 GB',
        time: '24h',
        outdir: '/project-b/other-results',
        unrelatedFlag: true
      },
      toolVersionFingerprint: 'container:1111222233334444',
      platform: { os: 'linux', arch: 'x64' }
    })

    assert.equal(base.fingerprint.length, 24)
    assert.equal(base.fingerprint, differentRuntime.fingerprint)
    assert.equal(base.assetId, `star_index/${base.fingerprint}`)
    assert.equal('cpus' in base.canonicalKeyParams, false)
    assert.equal('outdir' in base.canonicalKeyParams, false)

    const diffParam = computeSharedAssetFingerprint({
      wrapperId: 'nf-core/star-genomegenerate',
      outputId: 'index',
      kind: 'star_index',
      keyParams: ['fasta', 'gtf', 'sjdb_overhang'],
      params: {
        fasta: 'asset:reference_genome/0123456789abcdef01234567',
        gtf: 'asset:reference_annotation/fedcba9876543210fedcba98',
        sjdb_overhang: 149
      },
      toolVersionFingerprint: 'container:1111222233334444',
      platform: { os: 'linux', arch: 'x64' }
    })
    assert.notEqual(diffParam.fingerprint, base.fingerprint)

    const diffTool = computeSharedAssetFingerprint({
      wrapperId: 'nf-core/star-genomegenerate',
      outputId: 'index',
      kind: 'star_index',
      keyParams: ['fasta', 'gtf', 'sjdb_overhang'],
      params: {
        fasta: 'asset:reference_genome/0123456789abcdef01234567',
        gtf: 'asset:reference_annotation/fedcba9876543210fedcba98',
        sjdb_overhang: 99
      },
      toolVersionFingerprint: 'container:9999888877776666',
      platform: { os: 'linux', arch: 'x64' }
    })
    assert.notEqual(diffTool.fingerprint, base.fingerprint)

    const diffPlatform = computeSharedAssetFingerprint({
      wrapperId: 'nf-core/star-genomegenerate',
      outputId: 'index',
      kind: 'star_index',
      keyParams: ['fasta', 'gtf', 'sjdb_overhang'],
      params: {
        fasta: 'asset:reference_genome/0123456789abcdef01234567',
        gtf: 'asset:reference_annotation/fedcba9876543210fedcba98',
        sjdb_overhang: 99
      },
      toolVersionFingerprint: 'container:1111222233334444',
      platform: { os: 'darwin', arch: 'arm64' }
    })
    assert.notEqual(diffPlatform.fingerprint, base.fingerprint)
  })

  it('resolves chained upstream asset IDs (including via symlinks) and hashes local files/dirs', async () => {
    await withTempDir((dir) => {
      const storeRoot = join(dir, 'store')
      const sourceFa = join(dir, 'input-genome.fa')
      writeFileSync(sourceFa, '>chr1\nACGTACGT\n', 'utf8')

      const upstreamRecord = makeRecord({
        kind: 'reference_genome',
        fingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        payloadRelativePath: 'genome.fa'
      })
      const committed = commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'user',
        record: upstreamRecord,
        sourcePath: sourceFa
      })

      const projectLink = join(dir, 'project', 'results', 'genome.fa')
      linkLocalOutputToSharedAsset(projectLink, committed.payloadPath)

      const assetsRoot = localAssetsRoot(storeRoot)
      assert.equal(
        resolveUpstreamAssetIdFromPath(committed.payloadPath, assetsRoot),
        upstreamRecord.assetId
      )
      assert.equal(resolveUpstreamAssetIdFromPath(projectLink, assetsRoot), upstreamRecord.assetId)

      const viaSymlink = fingerprintLocalInputValue(projectLink, assetsRoot)
      assert.deepEqual(viaSymlink, {
        token: `asset:${upstreamRecord.assetId}`,
        upstreamAssetId: upstreamRecord.assetId
      })

      const chained = computeSharedAssetFingerprint({
        wrapperId: 'nf-core/star-genomegenerate',
        outputId: 'index',
        kind: 'star_index',
        keyParams: ['fasta', 'sjdb_overhang'],
        params: { fasta: projectLink, sjdb_overhang: 99 },
        toolVersionFingerprint: 'container:1234567890abcdef',
        platform: { os: 'linux', arch: 'x64' },
        valueResolver: (_name, value) => fingerprintLocalInputValue(value, assetsRoot)
      })
      assert.deepEqual(chained.upstreamAssetIds, [upstreamRecord.assetId])
      assert.equal(chained.canonicalKeyParams.fasta, `asset:${upstreamRecord.assetId}`)

      const rawFileFp = fingerprintLocalInputValue(sourceFa, assetsRoot)
      assert.match(String(rawFileFp.token), /^file:\d+:[a-f0-9]{64}$/)

      const sampleDir = join(dir, 'sample-index')
      mkdirSync(sampleDir, { recursive: true })
      writeFileSync(join(sampleDir, 'SA'), 'binary-index-data', 'utf8')
      const dirFp1 = fingerprintLocalInputValue(sampleDir, assetsRoot)
      assert.match(String(dirFp1.token), /^dir:[a-f0-9]{64}$/)
      writeFileSync(join(sampleDir, 'SA'), 'modified-index-data', 'utf8')
      const dirFp2 = fingerprintLocalInputValue(sampleDir, assetsRoot)
      assert.notEqual(dirFp1.token, dirFp2.token)
    })
  })
})

describe('local-store', () => {
  it('commits file and directory assets with read-only permissions and handles concurrent races', async () => {
    await withTempDir((dir) => {
      const storeRoot = join(dir, 'store')
      const sourceFile = join(dir, 'out', 'genome.fa')
      mkdirSync(join(dir, 'out'), { recursive: true })
      writeFileSync(sourceFile, '>chr1\nNNNN\n', 'utf8')

      const fileRecord = makeRecord({
        kind: 'reference_genome',
        fingerprint: '111111111111111111111111',
        payloadRelativePath: 'genome.fa'
      })
      const fileHit = commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'user',
        record: fileRecord,
        sourcePath: sourceFile
      })
      assert.equal(fileHit.record.sizeBytes, Buffer.byteLength('>chr1\nNNNN\n'))
      assert.equal(statSync(fileHit.assetDir).mode & 0o777, 0o500)
      assert.equal(statSync(fileHit.payloadPath).mode & 0o777, 0o400)
      assert.equal(
        statSync(localAssetManifestPath(storeRoot, fileRecord.kind, fileRecord.fingerprint)).mode &
          0o777,
        0o400
      )

      // Group mode directory commit
      const sourceDir = join(dir, 'out', 'star_index')
      mkdirSync(sourceDir, { recursive: true })
      writeFileSync(join(sourceDir, 'Genome'), 'index-bytes', 'utf8')
      const dirRecord = makeRecord({
        kind: 'star_index',
        fingerprint: '222222222222222222222222',
        outputId: 'index',
        outputType: 'directory',
        payloadRelativePath: 'star_index'
      })
      const dirHit = commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'group',
        record: dirRecord,
        sourcePath: sourceDir
      })
      assert.equal(statSync(dirHit.assetDir).mode & 0o777, 0o550)
      assert.equal(statSync(join(dirHit.payloadPath, 'Genome')).mode & 0o777, 0o440)

      // Concurrent/duplicate commit returns existing verified asset without crashing.
      const secondCommit = commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'group',
        record: dirRecord,
        sourcePath: sourceDir
      })
      assert.equal(secondCommit.assetDir, dirHit.assetDir)
      assert.equal(secondCommit.record.assetId, dirRecord.assetId)
    })
  })

  it('rejects missing payload on lookup and rebuilds registry.json after deletion', async () => {
    await withTempDir((dir) => {
      const storeRoot = join(dir, 'store')
      const src = join(dir, 'genome.fa')
      writeFileSync(src, '>chr1\nACGT\n', 'utf8')
      const record = makeRecord({
        kind: 'reference_genome',
        fingerprint: '333333333333333333333333',
        payloadRelativePath: 'genome.fa'
      })
      const hit = commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'user',
        record,
        sourcePath: src
      })

      const regPath = localRegistryPath(storeRoot)
      assert.equal(existsSync(regPath), true)
      rmSync(regPath)
      assert.equal(existsSync(regPath), false)

      const rebuilt = rebuildLocalRegistry(storeRoot)
      assert.equal(existsSync(regPath), true)
      assert.equal(rebuilt.assets[record.assetId]?.assetId, record.assetId)

      // Corrupt by removing payload file -> lookup must return undefined.
      makeTreeWritable(hit.assetDir)
      rmSync(hit.payloadPath)
      assert.equal(lookupLocalSharedAsset(storeRoot, record.kind, record.fingerprint), undefined)
      const afterCorrupt = rebuildLocalRegistry(storeRoot)
      assert.equal(afterCorrupt.assets[record.assetId], undefined)
    })
  })

  it('links local outputs safely and refuses to delete target when asset payload is missing', async () => {
    await withTempDir((dir) => {
      const storeRoot = join(dir, 'store')
      const src = join(dir, 'genome.fa')
      writeFileSync(src, '>chr1\nACGT\n', 'utf8')
      const record = makeRecord({
        kind: 'reference_genome',
        fingerprint: '444444444444444444444444',
        payloadRelativePath: 'genome.fa'
      })
      const hit = commitLocalSharedAsset({
        writableRoot: storeRoot,
        sharingMode: 'user',
        record,
        sourcePath: src
      })

      const projectOut = join(dir, 'proj', 'results', 'genome.fa')
      mkdirSync(join(dir, 'proj', 'results'), { recursive: true })
      writeFileSync(projectOut, 'original-copy', 'utf8')

      // Missing payload must throw and leave projectOut intact.
      assert.throws(() => linkLocalOutputToSharedAsset(projectOut, join(dir, 'does-not-exist')))
      assert.equal(readFileSync(projectOut, 'utf8'), 'original-copy')

      linkLocalOutputToSharedAsset(projectOut, hit.payloadPath)
      assert.equal(lstatSync(projectOut).isSymbolicLink(), true)
      assert.equal(readlinkSync(projectOut), hit.payloadPath)
      assert.equal(readFileSync(projectOut, 'utf8'), '>chr1\nACGT\n')

      // Idempotent when already linked to same payload.
      linkLocalOutputToSharedAsset(projectOut, hit.payloadPath)
      assert.equal(lstatSync(projectOut).isSymbolicLink(), true)
    })
  })

  it('acquires, blocks, releases, and recovers stale local asset locks', async () => {
    await withTempDir((dir) => {
      const storeRoot = join(dir, 'store')
      const fp = '555555555555555555555555'

      const lock1 = acquireLocalAssetLock(storeRoot, fp)
      assert.ok(lock1)
      assert.equal(acquireLocalAssetLock(storeRoot, fp), undefined)
      lock1.release()

      const lock2 = acquireLocalAssetLock(storeRoot, fp)
      assert.ok(lock2)
      lock2.release()

      // Simulate stale lock by expired createdAt timestamp.
      const staleLockDir = join(storeRoot, '.locks', `${fp}.lock`)
      mkdirSync(staleLockDir, { recursive: true })
      writeFileSync(
        join(staleLockDir, 'owner.json'),
        JSON.stringify({
          pid: process.pid,
          createdAt: new Date(Date.now() - 10_000).toISOString()
        }),
        'utf8'
      )
      const oldDate = new Date(Date.now() - 10_000)
      utimesSync(staleLockDir, oldDate, oldDate)

      const recoveredByAge = acquireLocalAssetLock(storeRoot, fp, { staleMs: 1_000 })
      assert.ok(recoveredByAge)
      recoveredByAge.release()

      // Simulate stale lock owned by a dead local PID.
      mkdirSync(staleLockDir, { recursive: true })
      writeFileSync(
        join(staleLockDir, 'owner.json'),
        JSON.stringify({
          pid: 999_999_999,
          createdAt: new Date().toISOString()
        }),
        'utf8'
      )
      const recoveredByDeadPid = acquireLocalAssetLock(storeRoot, fp)
      assert.ok(recoveredByDeadPid)
      recoveredByDeadPid.release()
      assert.equal(existsSync(staleLockDir), false)
    })
  })
})

describe('remote-store', () => {
  it('generates distinct POSIX umask/chmod rules for user vs group mode and safe symlink ordering', () => {
    const record = makeRecord({
      kind: 'star_index',
      fingerprint: '666666666666666666666666',
      outputId: 'index',
      outputType: 'directory',
      payloadRelativePath: 'star_index'
    })

    const groupScript = buildCommitRemoteSharedAssetCommand({
      writableRoot: '/work/lab/phi-refs',
      sharingMode: 'group',
      record,
      sourceRemotePath: '/work/proj/results/star_index',
      txId: 'tx-group-1'
    })
    assert.match(groupScript, /^umask 002$/m)
    assert.doesNotMatch(groupScript, /umask 077/)
    assert.match(
      groupScript,
      /chmod -R g\+rX "\$staging_dir" && chmod -R a-w "\$staging_dir\/payload" "\$staging_dir\/asset\.json"/
    )
    assert.match(groupScript, /chmod a-w "\$final_dir"/)
    assert.match(groupScript, /mkdir "\$lock_dir"/)
    assert.ok(
      groupScript.indexOf('if [ ! -f "$final_dir/asset.json" ] || [ ! -e "$final_payload" ]') <
        groupScript.indexOf('ln -s "$final_payload" "$source_path"')
    )

    const userScript = buildCommitRemoteSharedAssetCommand({
      writableRoot: '/home/alice/phi-refs',
      sharingMode: 'user',
      record,
      sourceRemotePath: '/home/alice/proj/results/star_index',
      txId: 'tx-user-1'
    })
    assert.match(userScript, /^umask 077$/m)
    assert.match(
      userScript,
      /chmod -R go-rwx "\$staging_dir" && chmod -R a-w "\$staging_dir\/payload" "\$staging_dir\/asset\.json"/
    )
    assert.match(userScript, /chmod a-w "\$final_dir"/)

    const linkScript = buildLinkRemoteOutputCommand(
      '/work/proj/results/star_index',
      '/work/lab/phi-refs/assets/star_index/666666666666666666666666/payload/star_index'
    )
    assert.ok(linkScript.indexOf('[ ! -e "$payload" ]') < linkScript.indexOf('rm -rf "$target"'))
  })

  it('executes commit, lookup, list, link, and remote input fingerprinting over mock RemoteSshSession', async () => {
    await withTempDir(async (dir) => {
      const { session, commands } = createPosixShellSshSession()
      const remoteRoot = join(dir, 'remote-store')
      const sourceFile = join(dir, 'remote-run', 'results', 'genome.fa')
      mkdirSync(join(dir, 'remote-run', 'results'), { recursive: true })
      writeFileSync(sourceFile, '>chr1\nGGCC\n', 'utf8')

      const record = makeRecord({
        kind: 'reference_genome',
        fingerprint: '777777777777777777777777',
        payloadRelativePath: 'genome.fa'
      })

      const committed = await commitRemoteSharedAsset(session, {
        writableRoot: remoteRoot,
        sharingMode: 'user',
        record,
        sourceRemotePath: sourceFile,
        txId: 'tx-test-1'
      })
      assert.equal(committed.record.assetId, record.assetId)
      assert.equal(lstatSync(sourceFile).isSymbolicLink(), true)
      assert.equal(readlinkSync(sourceFile), committed.payloadPath)

      const lookedUp = await lookupRemoteSharedAsset(
        session,
        remoteRoot,
        record.kind,
        record.fingerprint
      )
      assert.ok(lookedUp)
      assert.equal(lookedUp.payloadPath, committed.payloadPath)

      const listed = await listRemoteSharedAssets(session, remoteRoot)
      assert.deepEqual(
        listed.map((item) => item.assetId),
        [record.assetId]
      )

      const secondOut = join(dir, 'remote-run-2', 'results', 'genome.fa')
      await linkRemoteOutputToSharedAsset(session, secondOut, committed.payloadPath)
      assert.equal(lstatSync(secondOut).isSymbolicLink(), true)
      assert.equal(readlinkSync(secondOut), committed.payloadPath)

      // Zero-SSH shortcut when path is already inside remote assets root.
      const beforeShortcutCalls = commands.length
      const assetShortcut = await fingerprintRemoteInputPath(
        session,
        committed.payloadPath,
        join(remoteRoot, 'assets')
      )
      assert.equal(commands.length, beforeShortcutCalls)
      assert.deepEqual(assetShortcut, {
        token: `asset:${record.assetId}`,
        upstreamAssetId: record.assetId
      })

      // External remote file hashes via SSH command.
      const externalRemoteFile = join(dir, 'external-ref.fa')
      writeFileSync(externalRemoteFile, '>chr2\nATAT\n', 'utf8')
      const externalFp = await fingerprintRemoteInputPath(
        session,
        externalRemoteFile,
        join(remoteRoot, 'assets')
      )
      assert.match(String(externalFp.token), /^file:\d+:[a-f0-9]{64}$/)

      // Clean up read-only assetDir permissions before temp cleanup checks.
      const assetDir = localAssetDir(remoteRoot, record.kind, record.fingerprint)
      assert.equal(existsSync(assetDir), true)
      chmodSync(assetDir, 0o700)
    })
  })
})
