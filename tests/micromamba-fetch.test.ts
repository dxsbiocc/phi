import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  cachedMicromambaPath,
  defaultMicromambaUrls,
  ensureMicromambaPath
} from '../src/main/agent/envs/micromamba-fetch'

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

test('defaultMicromambaUrls prefers dl.omicsagent.cn and falls back to micro.mamba.pm', () => {
  const urls = defaultMicromambaUrls('darwin-arm64', '2.0.5')
  assert.equal(
    urls[0],
    'https://dl.omicsagent.cn/tools/micromamba/2.0.5/micromamba-darwin-arm64.tar.bz2'
  )
  assert.equal(urls[1], 'https://micro.mamba.pm/api/micromamba/osx-arm64/2.0.5')
})

test('ensureMicromambaPath refuses win32-x64 without touching network', async () => {
  await assert.rejects(
    () =>
      ensureMicromambaPath({
        platform: 'win32-x64',
        runtimeRoot: tmpdir(),
        allowBundled: false
      }),
    /not used on win32-x64/
  )
})

test('ensureMicromambaPath falls back to secondary mirror, verifies sha256, caches, and deduplicates concurrent calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-micromamba-test-'))
  try {
    const archiveBytes = Buffer.from('fake-tar-bz2-payload-micromamba')
    const digest = sha256(archiveBytes)
    let fetchCalls = 0

    const fetchFn: typeof globalThis.fetch = async (input) => {
      fetchCalls++
      const url = String(input)
      if (url.startsWith('https://dl.omicsagent.cn/')) {
        return new Response('unavailable', { status: 503, statusText: 'Service Unavailable' })
      }
      return new Response(new Uint8Array(archiveBytes), { status: 200 })
    }

    const extractTarBz2 = async (_archivePath: string, destDir: string): Promise<void> => {
      mkdirSync(join(destDir, 'bin'), { recursive: true })
      writeFileSync(join(destDir, 'bin', 'micromamba'), '#!/bin/sh\necho micromamba\n')
    }

    const options = {
      runtimeRoot: root,
      platform: 'linux-x64' as const,
      version: '2.0.5',
      allowBundled: false,
      artifact: {
        version: '2.0.5',
        urls: defaultMicromambaUrls('linux-x64', '2.0.5'),
        sha256: digest
      },
      fetchFn,
      extractTarBz2
    }

    // Concurrent calls should deduplicate into a single download attempt sequence (2 requests: primary fail + fallback ok)
    const [p1, p2] = await Promise.all([
      ensureMicromambaPath(options),
      ensureMicromambaPath(options)
    ])
    const expectedPath = cachedMicromambaPath(root, 'linux-x64', '2.0.5')
    assert.equal(p1, expectedPath)
    assert.equal(p2, expectedPath)
    assert.equal(fetchCalls, 2)
    assert.equal(existsSync(expectedPath), true)
    if (process.platform !== 'win32') {
      assert.equal(statSync(expectedPath).mode & 0o111, 0o111)
    }

    // Subsequent call must hit local cache with zero network requests
    const p3 = await ensureMicromambaPath(options)
    assert.equal(p3, expectedPath)
    assert.equal(fetchCalls, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ensureMicromambaPath rejects corrupted archive with sha256 mismatch and leaves no cached binary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-micromamba-bad-'))
  try {
    const fetchFn: typeof globalThis.fetch = async () =>
      new Response(new Uint8Array(Buffer.from('corrupted-payload')), { status: 200 })

    await assert.rejects(
      () =>
        ensureMicromambaPath({
          runtimeRoot: root,
          platform: 'darwin-arm64',
          version: '2.0.5',
          allowBundled: false,
          artifact: {
            version: '2.0.5',
            urls: [
              'https://dl.omicsagent.cn/tools/micromamba/2.0.5/micromamba-darwin-arm64.tar.bz2'
            ],
            sha256: '0'.repeat(64)
          },
          fetchFn
        }),
      /sha256 mismatch/
    )
    assert.equal(existsSync(cachedMicromambaPath(root, 'darwin-arm64', '2.0.5')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
