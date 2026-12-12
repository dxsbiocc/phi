import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_MIRROR_BASE_URL,
  assertSafeReleaseTag,
  buildVerifiedMirrorManifest,
  parseSha256SumsStrict,
  selectRetentionRemovals
} from '../scripts/build-release-mirror-manifest.mjs'
import { checkForAppUpdate } from '../src/main/app-update-check'

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

test('buildVerifiedMirrorManifest verifies SHA256SUMS strictly and produces client-compatible latest.json', async () => {
  const stageDir = mkdtempSync(path.join(tmpdir(), 'phi-mirror-manifest-ok-'))
  try {
    const macZip = Buffer.from('fake-mac-zip-payload')
    const winExe = Buffer.from('fake-win-exe-payload')
    const macName = 'phi-0.2.17-arm64-mac.zip'
    const winName = 'phi-0.2.17-setup.exe'
    writeFileSync(path.join(stageDir, macName), macZip)
    writeFileSync(path.join(stageDir, winName), winExe)
    writeFileSync(
      path.join(stageDir, 'SHA256SUMS.txt'),
      `${sha256Hex(macZip)}  ${macName}\n${sha256Hex(winExe)} *${winName}\n`
    )

    const { manifest, firstInstallerAsset } = await buildVerifiedMirrorManifest({
      releaseMetadata: {
        tag_name: 'v0.2.17',
        name: 'Phi v0.2.17',
        body: 'Release notes for 0.2.17',
        published_at: '2026-12-12T00:00:00Z'
      },
      stageDir
    })

    assert.equal(manifest.version, '0.2.17')
    assert.equal(manifest.tag, 'v0.2.17')
    assert.equal(manifest.checksumsUrl, `${DEFAULT_MIRROR_BASE_URL}/v0.2.17/SHA256SUMS.txt`)
    assert.equal(firstInstallerAsset, macName)
    const macEntry = manifest.assets.find((item: { name: string }) => item.name === macName)
    assert.ok(macEntry)
    assert.equal(macEntry.sha256, sha256Hex(macZip))
    assert.equal(macEntry.size, macZip.length)

    const check = await checkForAppUpdate(
      '0.2.16',
      async (url) => {
        assert.equal(url, `${DEFAULT_MIRROR_BASE_URL}/latest.json`)
        return {
          ok: true,
          status: 200,
          url,
          json: async () => manifest
        }
      },
      () => new Date('2026-12-12T01:00:00Z'),
      {
        platform: 'darwin',
        arch: 'arm64',
        macAppBundlePath: path.join(stageDir, 'Phi.app'),
        sourceMode: 'official-mirror',
        officialMirrorBaseUrl: DEFAULT_MIRROR_BASE_URL
      }
    )
    assert.equal(check.status, 'available')
    assert.equal(check.latestVersion, '0.2.17')
    assert.equal(check.asset?.name, macName)
    assert.equal(check.asset?.checksumUrl, `${DEFAULT_MIRROR_BASE_URL}/v0.2.17/SHA256SUMS.txt`)
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
})

test('buildVerifiedMirrorManifest fails closed on missing SHA256SUMS, mismatch, missing file, unlisted asset, or unsafe tag', async () => {
  const stageDir = mkdtempSync(path.join(tmpdir(), 'phi-mirror-manifest-fail-'))
  try {
    const assetName = 'phi-0.2.17-arm64.dmg'
    const payload = Buffer.from('dmg-bytes')
    writeFileSync(path.join(stageDir, assetName), payload)

    await assert.rejects(
      () =>
        buildVerifiedMirrorManifest({
          releaseMetadata: { tag_name: 'v0.2.17' },
          stageDir
        }),
      /Missing required SHA256SUMS\.txt/
    )

    writeFileSync(path.join(stageDir, 'SHA256SUMS.txt'), `${'a'.repeat(64)}  ${assetName}\n`)
    await assert.rejects(
      () =>
        buildVerifiedMirrorManifest({
          releaseMetadata: { tag_name: 'v0.2.17' },
          stageDir
        }),
      /SHA-256 mismatch/
    )

    writeFileSync(
      path.join(stageDir, 'SHA256SUMS.txt'),
      `${sha256Hex(payload)}  ${assetName}\n${'b'.repeat(64)}  missing.exe\n`
    )
    await assert.rejects(
      () =>
        buildVerifiedMirrorManifest({
          releaseMetadata: { tag_name: 'v0.2.17' },
          stageDir
        }),
      /missing from stage/
    )

    writeFileSync(path.join(stageDir, 'SHA256SUMS.txt'), `${sha256Hex(payload)}  ${assetName}\n`)
    writeFileSync(path.join(stageDir, 'extra-unverified.bin'), 'oops')
    await assert.rejects(
      () =>
        buildVerifiedMirrorManifest({
          releaseMetadata: { tag_name: 'v0.2.17' },
          stageDir
        }),
      /not covered by SHA256SUMS\.txt/
    )

    rmSync(path.join(stageDir, 'extra-unverified.bin'), { force: true })
    symlinkSync(path.join(stageDir, assetName), path.join(stageDir, 'rogue-link.dmg'))
    await assert.rejects(
      () =>
        buildVerifiedMirrorManifest({
          releaseMetadata: { tag_name: 'v0.2.17' },
          stageDir
        }),
      /Refusing non-regular file/
    )
    rmSync(path.join(stageDir, 'rogue-link.dmg'), { force: true })
    mkdirSync(path.join(stageDir, 'unexpected-subdir'))
    await assert.rejects(
      () =>
        buildVerifiedMirrorManifest({
          releaseMetadata: { tag_name: 'v0.2.17' },
          stageDir
        }),
      /Refusing non-regular file/
    )

    const parentRef = `${'.'.repeat(2)}/v0.2.17`
    assert.throws(() => assertSafeReleaseTag(parentRef), /Unsafe release tag/)
    assert.throws(() => assertSafeReleaseTag('v0.2.17/evil'), /Unsafe release tag/)
    assert.throws(() => parseSha256SumsStrict(`${'a'.repeat(64)}  ${parentRef}`), /Unsafe filename/)
    assert.throws(
      () => parseSha256SumsStrict(`${'a'.repeat(64)}  SHA256SUMS.txt`),
      /Unsafe filename/
    )
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
})

test('selectRetentionRemovals sorts by SemVer and always protects synced and latest tags', () => {
  const dirs = [
    'v0.2.10',
    'v0.2.9',
    'v0.2.16',
    'v0.2.15',
    'v0.2.17',
    'latest.json',
    '.staging-v0.2.17'
  ]
  const removals = selectRetentionRemovals(dirs, {
    keepCount: 3,
    protectedTags: ['v0.2.10', 'v0.2.17']
  })
  assert.deepEqual(removals, ['v0.2.15', 'v0.2.9'])
})

test('selectRetentionRemovals ignores absent protected tags, orders numeric prereleases, and supports --stdin CLI', () => {
  // Absent protected tag v0.2.18 must not consume a keepCount slot.
  const removals = selectRetentionRemovals(['v0.2.15', 'v0.2.16', 'v0.2.17'], {
    keepCount: 3,
    protectedTags: ['v0.2.16', 'v0.2.18']
  })
  assert.deepEqual(removals, [])

  // SemVer numeric prerelease identifiers: rc.10 > rc.2.
  const preRemovals = selectRetentionRemovals(['v0.2.17-rc.2', 'v0.2.17-rc.10', 'v0.2.17-rc.1'], {
    keepCount: 2
  })
  assert.deepEqual(preRemovals, ['v0.2.17-rc.1'])

  // End-to-end CLI verification of prune --stdin (safe against shell globbing / whitespace).
  const scriptPath = path.resolve(process.cwd(), 'scripts/build-release-mirror-manifest.mjs')
  const stdout = execFileSync(
    process.execPath,
    [scriptPath, 'prune', '2', 'v0.2.10', 'v0.2.17', '--stdin'],
    {
      input: 'v0.2.9\nv0.2.10\nv0.2.16\nv0.2.17\n*weird dir*\nlatest.json\n',
      encoding: 'utf8'
    }
  )
  assert.deepEqual(stdout.trim().split('\n'), ['v0.2.16', 'v0.2.9'])
})
