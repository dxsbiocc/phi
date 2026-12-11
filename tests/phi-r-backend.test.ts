import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { PHI_ARTIFACTS_BASE_URL, uvCandidates, uvFileName } from '../src/main/agent/envs/paths'
import {
  buildIsolatedREnv,
  ensurePhiREnvironment,
  resolveRepoUrls,
  toPhiRLockPlatform,
  topoSortPackages,
  type PhiRLock,
  type PhiRProgressEvent
} from '../src/main/agent/envs/phi-r'

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

test('uv path helpers resolve bundled binary per platform', () => {
  assert.equal(PHI_ARTIFACTS_BASE_URL, 'https://dl.omicsagent.cn')
  assert.equal(uvFileName('win32-x64'), 'uv.exe')
  assert.equal(uvFileName('darwin-arm64'), 'uv')
  const candidates = uvCandidates('darwin-arm64', {
    resourcesPath: '/app/resources',
    bundledRuntimeDir: '/repo/resources/runtime'
  })
  assert.deepEqual(candidates, [
    '/app/resources/runtime/uv/darwin-arm64/uv',
    '/repo/resources/runtime/uv/darwin-arm64/uv'
  ])
})

test('phi-r platform mapping and isolated env enforce strict isolation', () => {
  assert.equal(toPhiRLockPlatform('win32-x64'), 'win-x64')
  assert.equal(toPhiRLockPlatform('darwin-arm64'), 'darwin-arm64')
  assert.throws(() => toPhiRLockPlatform('linux-x64'), /conda backend/)

  const macEnv = buildIsolatedREnv('/r/home', '/envs/viz/lib', 'darwin-arm64')
  assert.equal(macEnv.R_LIBS, '/envs/viz/lib')
  assert.equal(macEnv.R_LIBS_USER, '')
  assert.equal(macEnv.R_LIBS_SITE, '')
  assert.equal(macEnv.R_PROFILE_USER, '')
  assert.equal(macEnv.R_ENVIRON_USER, '')
  assert.equal(macEnv.LC_CTYPE, 'en_US.UTF-8')

  const winEnv = buildIsolatedREnv('C:\\r\\home', 'C:\\envs\\viz\\lib', 'win32-x64')
  assert.equal(winEnv.LC_CTYPE, undefined)
})

test('phi-r topoSortPackages orders dependencies before dependents and detects cycles', () => {
  const pkgs: PhiRLock['platforms']['darwin-arm64']['packages'] = {
    a: {
      version: '1.0',
      kind: 'source',
      repo: 'github',
      path: 'a',
      sha256: '0'.repeat(64),
      needsCompilation: false,
      depends: ['b']
    },
    b: {
      version: '1.0',
      kind: 'source',
      repo: 'github',
      path: 'b',
      sha256: '1'.repeat(64),
      needsCompilation: false,
      depends: []
    }
  }
  assert.deepEqual(topoSortPackages(pkgs, ['a', 'b']), ['b', 'a'])

  pkgs.b.depends = ['a']
  assert.throws(() => topoSortPackages(pkgs, ['a', 'b']), /circular/)
})

test('phi-r materializes shared runtime + shared store + isolated libPaths with mirror fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-r-test-'))
  try {
    const payloads: Record<string, string> = {
      'https://dl.omicsagent.cn/runtimes/r/4.5.3/r-4.5.3-darwin-arm64.tar.gz': 'fake-r-runtime',
      'https://packagemanager.posit.co/cran/2026-12-01/bin/pkgA.tgz': 'fake-pkgA-binary',
      'https://codeload.github.com/org/pkgB/tar.gz/abc': 'fake-pkgB-source'
    }

    const fetchCalls: string[] = []
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input)
      fetchCalls.push(url)
      if (url.startsWith('https://broken-mirror.example/')) {
        return new Response('unavailable', { status: 503 })
      }
      const body = payloads[url]
      if (!body) return new Response('not found', { status: 404 })
      return new Response(body, { status: 200 })
    }

    const lock: PhiRLock = {
      lockVersion: 3,
      id: 'viz',
      r: '4.5.3',
      bioconductor: '3.22',
      roots: ['pkgA', 'pkgB'],
      repos: {
        dl: { url: 'https://dl.omicsagent.cn', mirrors: ['https://broken-mirror.example'] },
        cran: { url: 'https://packagemanager.posit.co/cran/2026-12-01', mirrors: [] },
        github: { url: 'https://codeload.github.com', mirrors: [] }
      },
      platforms: {
        'darwin-arm64': {
          runtime: {
            version: '4.5.3',
            kind: 'portable-tar-gz',
            repo: 'dl',
            path: 'runtimes/r/4.5.3/r-4.5.3-darwin-arm64.tar.gz',
            sha256: sha256(
              payloads['https://dl.omicsagent.cn/runtimes/r/4.5.3/r-4.5.3-darwin-arm64.tar.gz']
            ),
            rHome: 'R.framework/Versions/4.5-arm64/Resources'
          },
          provided: {},
          packages: {
            pkgA: {
              version: '1.2.0',
              kind: 'binary',
              repo: 'cran',
              path: 'bin/pkgA.tgz',
              sha256: sha256(
                payloads['https://packagemanager.posit.co/cran/2026-12-01/bin/pkgA.tgz']
              ),
              needsCompilation: true,
              depends: []
            },
            pkgB: {
              version: '0.5.0',
              kind: 'source',
              repo: 'github',
              path: 'org/pkgB/tar.gz/abc',
              sha256: sha256(payloads['https://codeload.github.com/org/pkgB/tar.gz/abc']),
              needsCompilation: false,
              depends: ['pkgA']
            }
          }
        }
      }
    }

    assert.equal(
      resolveRepoUrls(lock.repos, 'dl', 'runtimes/r/4.5.3/r-4.5.3-darwin-arm64.tar.gz')[0],
      'https://broken-mirror.example/runtimes/r/4.5.3/r-4.5.3-darwin-arm64.tar.gz'
    )

    const extracted: string[] = []
    const installedSources: string[] = []
    const progress: PhiRProgressEvent[] = []

    const fakeExtract = async (archivePath: string, destDir: string): Promise<void> => {
      extracted.push(archivePath)
      if (archivePath.endsWith(lock.platforms['darwin-arm64']!.runtime.sha256)) {
        await mkdir(join(destDir, 'R.framework/Versions/4.5-arm64/Resources/bin'), {
          recursive: true
        })
      } else {
        await mkdir(join(destDir, 'pkgA'), { recursive: true })
        await writeFile(join(destDir, 'pkgA', 'DESCRIPTION'), 'Package: pkgA\nVersion: 1.2.0\n')
      }
    }

    const fakeInstallSource = async ({ tarballPath }: { tarballPath: string }): Promise<void> => {
      installedSources.push(tarballPath)
    }

    // First environment materialization
    const res1 = await ensurePhiREnvironment({
      root,
      envId: 'viz-env',
      lock,
      platform: 'darwin-arm64',
      fetch: fakeFetch,
      onProgress: (e) => progress.push(e),
      extractArchive: fakeExtract,
      installSourcePackage: fakeInstallSource
    })

    assert.equal(res1.created, true)
    assert.ok(existsSync(res1.rHome))
    assert.ok(lstatSync(join(res1.libPath, 'pkgA')).isSymbolicLink())
    assert.equal(installedSources.length, 1)
    assert.equal(progress[progress.length - 1]?.phase, 'done')

    // Fast path on same envId
    const res1Again = await ensurePhiREnvironment({
      root,
      envId: 'viz-env',
      lock,
      platform: 'darwin-arm64',
      fetch: fakeFetch,
      extractArchive: fakeExtract,
      installSourcePackage: fakeInstallSource
    })
    assert.equal(res1Again.created, false)

    // Second independent envId reuses shared runtime & shared store with zero new downloads/extractions
    const prevFetchCount = fetchCalls.length
    const prevExtractCount = extracted.length
    const res2 = await ensurePhiREnvironment({
      root,
      envId: 'seurat-env',
      lock,
      platform: 'darwin-arm64',
      fetch: fakeFetch,
      extractArchive: fakeExtract,
      installSourcePackage: fakeInstallSource
    })
    assert.equal(res2.created, true)
    assert.equal(res2.rHome, res1.rHome)
    assert.notEqual(res2.libPath, res1.libPath)
    assert.equal(fetchCalls.length, prevFetchCount)
    assert.equal(extracted.length, prevExtractCount)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('phi-r rejects corrupted artifact with sha256 mismatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'phi-r-bad-'))
  try {
    const lock: PhiRLock = {
      lockVersion: 3,
      id: 'bad',
      r: '4.5.3',
      bioconductor: '3.22',
      roots: [],
      repos: { dl: { url: 'https://dl.omicsagent.cn', mirrors: [] } },
      platforms: {
        'darwin-arm64': {
          runtime: {
            version: '4.5.3',
            kind: 'portable-tar-gz',
            repo: 'dl',
            path: 'r.tar.gz',
            sha256: 'a'.repeat(64),
            rHome: '.'
          },
          provided: {},
          packages: {}
        }
      }
    }
    await assert.rejects(
      ensurePhiREnvironment({
        root,
        envId: 'bad-env',
        lock,
        platform: 'darwin-arm64',
        fetch: async () => new Response('tampered-bytes', { status: 200 })
      }),
      /sha256 mismatch/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
