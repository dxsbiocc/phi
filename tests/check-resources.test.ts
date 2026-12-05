import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  checkRemoteHelperResources,
  misplacedPhiResourcePaths,
  offendingResourcePaths,
  runtimeMirrorPrefixErrors,
  staleRemoteHelperErrors
} from '../scripts/check-resources.mjs'

test('runtime manifest assigns ordered mirrors to every micromamba and bun platform', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../resources/runtime/manifest.json', import.meta.url), 'utf8')
  ) as {
    micromamba: {
      platforms: Record<string, { url: string; mirrorPrefixes?: string[] }>
    }
    bun: {
      platforms: Record<string, { url: string; mirrorPrefixes?: string[] }>
    }
  }
  for (const runtime of [manifest.micromamba, manifest.bun]) {
    for (const release of Object.values(runtime.platforms)) {
      assert.equal(new URL(release.url).hostname, 'github.com')
      assert.deepEqual(release.mirrorPrefixes, ['https://gh-proxy.com/', 'https://ghfast.top/'])
    }
  }
})

test('runtime mirror prefixes accept optional ordered HTTPS prefix lists', () => {
  assert.deepEqual(
    runtimeMirrorPrefixErrors({
      micromamba: {
        platforms: {
          'linux-x64': {
            mirrorPrefixes: ['https://gh-proxy.com/', 'https://ghfast.top/']
          },
          'linux-arm64': {}
        }
      }
    }),
    []
  )
})

test('runtime mirror prefixes reject unsafe or non-prefix values', () => {
  assert.deepEqual(
    runtimeMirrorPrefixErrors({
      micromamba: {
        platforms: {
          'linux-x64': {
            mirrorPrefixes: [
              'http://mirror.test/',
              'https://user:secret@mirror.test/',
              'https://mirror.test/no-trailing-slash'
            ]
          },
          'linux-arm64': { mirrorPrefixes: 'https://mirror.test/' }
        }
      }
    }),
    [
      'micromamba.platforms.linux-x64.mirrorPrefixes[0] must be an HTTPS URL without userinfo and ending in /',
      'micromamba.platforms.linux-x64.mirrorPrefixes[1] must be an HTTPS URL without userinfo and ending in /',
      'micromamba.platforms.linux-x64.mirrorPrefixes[2] must be an HTTPS URL without userinfo and ending in /',
      'micromamba.platforms.linux-arm64.mirrorPrefixes must be a string array'
    ]
  )
})

test('Phi resources retain only core assets', () => {
  assert.deepEqual(
    misplacedPhiResourcePaths([
      'resources/README.md',
      'resources/icons/catalog.json',
      'resources/icons/agent/gentle-fox.webp',
      'resources/agents/Wrapper.md',
      'resources/runtime/manifest.json',
      'resources/runtime/micromamba/darwin-arm64/micromamba',
      'resources/remote-helper/0.1.0/linux-amd64/phi-helper',
      'resources/palettes/default.yaml',
      'resources/skills',
      'resources/skills/create-wrapper/SKILL.md',
      'resources/plugins'
    ]),
    []
  )
})

test('Phi resources reject retired and distributable source roots even when empty', () => {
  const misplaced = [
    'resources/db-connectors',
    'resources/connectors/pubmed/phi-package.yaml',
    'resources/wrappers',
    'resources/skills/nextflow/SKILL.md',
    'resources/plugins/visualization',
    'resources/plugins/office',
    'resources/plugins/office/skills/xlsx/SKILL.md',
    'resources/icon.png',
    'resources\\plugins\\future-plugin\\phi-plugin.yaml',
    'resources/unknown'
  ]
  assert.deepEqual(misplacedPhiResourcePaths(misplaced), misplaced)
})

test('the retired Office plugin and its former bundled skills are absent', () => {
  const resources = new URL('../resources/', import.meta.url)
  assert.equal(existsSync(new URL('plugins/office/', resources)), false)
  for (const name of ['docx', 'office-workflow', 'pdf', 'pptx', 'xlsx']) {
    assert.equal(existsSync(new URL(`skills/${name}/`, resources)), false)
  }
})

test('resource check allows .DS_Store but no retired wrapper pack index', () => {
  assert.deepEqual(
    offendingResourcePaths([
      'resources/.DS_Store',
      'resources/README.md',
      'resources/wrappers/modules/local/differential-expression/deseq2/.DS_Store'
    ]),
    []
  )
  assert.deepEqual(offendingResourcePaths(['resources/wrappers/index.json']), [
    'resources/wrappers/index.json'
  ])
})

test('resource check allows fetched runtime binaries and nothing else under resources/runtime', () => {
  assert.deepEqual(
    offendingResourcePaths([
      'resources/runtime/micromamba/darwin-arm64/micromamba',
      'resources/runtime/micromamba/darwin-x64/micromamba',
      'resources/runtime/micromamba/linux-x64/micromamba',
      'resources\\runtime\\micromamba\\linux-x64\\micromamba',
      'resources/runtime/bun/darwin-arm64/bun',
      'resources\\runtime\\bun\\darwin-arm64\\bun',
      'resources/runtime/bun/win32-x64/bun.exe'
    ]),
    []
  )
  assert.deepEqual(
    offendingResourcePaths([
      'resources/runtime/manifest.json',
      'resources/runtime/micromamba',
      'resources/runtime/micromamba-extra',
      'resources/runtime/bun',
      'resources/runtime/bun-extra'
    ]),
    [
      'resources/runtime/manifest.json',
      'resources/runtime/micromamba',
      'resources/runtime/micromamba-extra',
      'resources/runtime/bun',
      'resources/runtime/bun-extra'
    ]
  )
})

test('resource check allows cross-compiled remote helper artifacts', () => {
  assert.deepEqual(
    offendingResourcePaths([
      'resources/remote-helper/manifest.json',
      'resources/remote-helper/0.1.0/linux-amd64/phi-helper',
      'resources/remote-helper/0.1.0/linux-arm64/phi-helper'
    ]),
    []
  )
})

test('the retired OfficeCLI runtime is no longer an allowed resource', () => {
  assert.deepEqual(offendingResourcePaths(['resources/office/officecli/darwin-arm64/officecli']), [
    'resources/office/officecli/darwin-arm64/officecli'
  ])
  assert.deepEqual(misplacedPhiResourcePaths(['resources/office/manifest.json']), [
    'resources/office/manifest.json'
  ])
})

test('resource check rejects Nextflow leftovers and other untracked files', () => {
  const untracked = [
    'resources/wrappers/modules/local/differential-expression/deseq2/.nextflow/x',
    'resources/wrappers/modules/local/differential-expression/deseq2/.nextflow.log',
    'resources/wrappers/notes.txt'
  ]
  assert.deepEqual(offendingResourcePaths(untracked), untracked)
})

test('resource check requires curated icon files to be tracked', () => {
  const paths = [
    'resources/icons/catalog.json',
    'resources/icons/NOTICE.md',
    'resources/icons/agent/gentle-fox.webp',
    'resources\\icons\\skill\\petri-dish.webp',
    'resources/icons/private-key.pem'
  ]
  assert.deepEqual(offendingResourcePaths(paths), paths)
})

test('remote helper resource check accepts active version only and rejects stale directories or manifest mismatch', () => {
  const validManifest = {
    version: '0.4.0',
    platforms: {
      'linux-amd64': { path: '0.4.0/linux-amd64/phi-helper' },
      'linux-arm64': { path: '0.4.0/linux-arm64/phi-helper' }
    }
  }
  assert.deepEqual(
    staleRemoteHelperErrors(
      [
        { name: '0.4.0', isDirectory: true },
        { name: 'manifest.json', isDirectory: false }
      ],
      validManifest
    ),
    []
  )
  assert.deepEqual(
    staleRemoteHelperErrors(
      [
        { name: '0.2.0', isDirectory: true },
        { name: '0.3.0', isDirectory: true },
        { name: '0.4.0', isDirectory: true },
        { name: 'manifest.json', isDirectory: false }
      ],
      validManifest
    ),
    [
      'resources/remote-helper/0.2.0 (stale version directory; manifest.json references 0.4.0)',
      'resources/remote-helper/0.3.0 (stale version directory; manifest.json references 0.4.0)'
    ]
  )
  assert.deepEqual(staleRemoteHelperErrors([{ name: '0.3.0', isDirectory: true }], undefined), [
    'resources/remote-helper/0.3.0 (stale version directory without manifest.json)'
  ])
  assert.deepEqual(
    staleRemoteHelperErrors(
      [
        { name: '0.4.0', isDirectory: true },
        { name: 'manifest.json', isDirectory: false }
      ],
      {
        version: '0.4.0',
        platforms: {
          'linux-amd64': { path: '0.3.0/linux-amd64/phi-helper' }
        }
      }
    ),
    ['resources/remote-helper/manifest.json platform linux-amd64 path must start with 0.4.0/']
  )

  const tempRoot = mkdtempSync(path.join(tmpdir(), 'phi-helper-resource-check-'))
  try {
    assert.deepEqual(checkRemoteHelperResources(tempRoot), [])
    const helperDir = path.join(tempRoot, 'resources', 'remote-helper')
    mkdirSync(path.join(helperDir, '0.4.0'), { recursive: true })
    writeFileSync(path.join(helperDir, 'manifest.json'), JSON.stringify(validManifest))
    assert.deepEqual(checkRemoteHelperResources(tempRoot), [])
    mkdirSync(path.join(helperDir, '0.3.0'), { recursive: true })
    assert.deepEqual(checkRemoteHelperResources(tempRoot), [
      'resources/remote-helper/0.3.0 (stale version directory; manifest.json references 0.4.0)'
    ])
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
