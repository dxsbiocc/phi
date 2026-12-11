import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FileMatcher } from 'app-builder-lib/out/fileMatcher.js'
import { parse } from 'yaml'

import {
  collectOmpWorkerPackageAssets,
  collectOmpWorkerPackageDirs,
  collectOmpWorkerSources,
  copyOmpWorkerClosure,
  EXCLUDED_OPTIONAL_WORKER_PACKAGES,
  ompWorkerOutputFiles
} from '../scripts/build/omp-worker-closure.mjs'
import {
  afterPack,
  assertBundledBun,
  assertBundledWindowsRuntimes,
  assertNoExcludedLocalModelPackages
} from '../scripts/build/after-pack.mjs'
import {
  checkAsarUnpack,
  forbiddenAsarUnpackGlobs,
  forbiddenExtraResourceMappings,
  globToRegExp,
  missingCompiledWorkerExclusions,
  missingExtraResourceMappings,
  REQUIRED_COMPILED_WORKER_EXCLUSIONS,
  uncoveredPaths
} from '../scripts/check-asar-unpack.mjs'

const repoRoot = process.cwd()

test('asarUnpack and files enforce the compiled-kernel packaging layout', () => {
  assert.deepEqual(checkAsarUnpack(repoRoot), [])
  assert.deepEqual(forbiddenAsarUnpackGlobs(repoRoot), [])
  assert.deepEqual(missingCompiledWorkerExclusions(repoRoot), [])

  const config = parse(readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')) as {
    asarUnpack: string[]
  }
  assert.deepEqual(config.asarUnpack, ['resources/**'])

  const root = mkdtempSync(path.join(tmpdir(), 'phi-asar-guards-'))
  try {
    writeFileSync(
      path.join(root, 'electron-builder.yml'),
      [
        'files:',
        '  - out/**',
        '  - resources/**',
        'asarUnpack:',
        '  - resources/*',
        '  - node_modules/@oh-my-pi/**',
        '  - node_modules/puppeteer-core/**',
        '  - node_modules/ws/**',
        '  - out/main/agent/**',
        '  - out/main/terminal/**',
        '  - out/shared/**',
        ''
      ].join('\n')
    )
    assert.deepEqual(checkAsarUnpack(root), ['resources/skills/create-wrapper/SKILL.md'])
    assert.deepEqual(forbiddenAsarUnpackGlobs(root), [
      'node_modules/@oh-my-pi/**',
      'node_modules/puppeteer-core/**',
      'node_modules/ws/**',
      'out/main/agent/**',
      'out/main/terminal/**',
      'out/shared/**'
    ])
    assert.deepEqual(missingCompiledWorkerExclusions(root), [
      ...REQUIRED_COMPILED_WORKER_EXCLUSIONS
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('packaged bundle excludes optional local ONNX, speech, and image-codec subtrees', () => {
  const closureDirs = collectOmpWorkerPackageDirs(repoRoot)
  for (const forbidden of [
    ...EXCLUDED_OPTIONAL_WORKER_PACKAGES,
    'sharp',
    '@img/colour',
    'sherpa-onnx-darwin-arm64',
    'sherpa-onnx-linux-x64',
    'sherpa-onnx-win-x64'
  ]) {
    assert.ok(
      !closureDirs.includes(`node_modules/${forbidden}`),
      `${forbidden} should not enter the OMP worker runtime closure`
    )
  }

  const config = parse(readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')) as {
    files: string[]
    asarUnpack: string[]
  }
  for (const exclusion of [
    '!**/node_modules/@huggingface/**',
    '!**/node_modules/onnxruntime-common{,/**}',
    '!**/node_modules/onnxruntime-node{,/**}',
    '!**/node_modules/onnxruntime-web{,/**}',
    '!**/node_modules/sherpa-onnx*{,/**}',
    '!**/node_modules/fastembed{,/**}',
    '!**/node_modules/sharp{,/**}',
    '!**/node_modules/@img/**'
  ]) {
    assert.ok(config.files.includes(exclusion), `electron-builder.yml files missing ${exclusion}`)
  }
  for (const unpackGlob of config.asarUnpack) {
    assert.doesNotMatch(
      unpackGlob,
      /huggingface|onnxruntime|sherpa-onnx|\/sharp\/|\/@img\//u,
      `asarUnpack still references excluded local-model package: ${unpackGlob}`
    )
  }

  const fakeUnpacked = mkdtempSync(path.join(tmpdir(), 'phi-unpacked-guard-'))
  try {
    mkdirSync(path.join(fakeUnpacked, 'resources', 'skills'), { recursive: true })
    assert.doesNotThrow(() => assertNoExcludedLocalModelPackages(fakeUnpacked))
    mkdirSync(path.join(fakeUnpacked, 'node_modules', 'onnxruntime-node'), { recursive: true })
    assert.throws(() => assertNoExcludedLocalModelPackages(fakeUnpacked), /onnxruntime-node/u)
  } finally {
    rmSync(fakeUnpacked, { recursive: true, force: true })
  }
})

test('FileMatcher excludes compiled-kernel packages and legacy workers while preserving Electron main runtime dependencies', () => {
  assert.deepEqual(forbiddenAsarUnpackGlobs(repoRoot), [])
  assert.deepEqual(missingCompiledWorkerExclusions(repoRoot), [])

  const config = parse(readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')) as {
    files: string[]
    asarUnpack: string[]
  }
  const negations = config.files.filter(
    (entry) => typeof entry === 'string' && entry.startsWith('!')
  )
  const nodeModulesMatcher = new FileMatcher(
    repoRoot,
    path.join(repoRoot, 'dest'),
    (p: string) => p,
    ['**/*', ...negations]
  )
  const nodeModulesFilter = nodeModulesMatcher.createFilter()
  const matchesNodeModule = (relative: string, isDir = false): boolean =>
    nodeModulesFilter(path.join(repoRoot, relative), {
      isDirectory: () => isDir,
      moduleFullFilePath: relative
    } as unknown as import('node:fs').Stats)

  const appFilesMatcher = new FileMatcher(
    repoRoot,
    path.join(repoRoot, 'dest'),
    (p: string) => p,
    config.files
  )
  const appFilesFilter = appFilesMatcher.createFilter()
  const matchesAppFile = (relative: string, isDir = false): boolean =>
    appFilesFilter(path.join(repoRoot, relative), {
      isDirectory: () => isDir
    } as unknown as import('node:fs').Stats)

  for (const [relative, expected] of [
    ['out/main/index.mjs', true],
    ['out/main/environment-worker.mjs', true],
    ['out/preload/index.mjs', true],
    ['out/renderer/index.html', true],
    ['resources/skills/create-wrapper/SKILL.md', true],
    ['out/main/agent/engine/in-process/main.ts', false],
    ['out/main/agent/engine/rpc/desktop-project-memory-sdk-worker.ts', false],
    ['out/main/terminal/terminal-worker.ts', false],
    ['out/main/terminal/terminal-supervisor.ts', false],
    ['out/shared/terminalTypes.ts', false]
  ] as const) {
    assert.equal(matchesAppFile(relative), expected, `app file ${relative} expected=${expected}`)
  }

  for (const [relative, expected] of [
    // Compiled-kernel-only packages MUST be excluded from app.asar
    ['node_modules/@oh-my-pi/pi-natives-darwin-arm64/pi_natives.darwin-arm64.node', false],
    ['node_modules/@oh-my-pi/pi-natives/package.json', false],
    ['node_modules/@oh-my-pi/pi-coding-agent/src/index.ts', false],
    ['node_modules/@oh-my-pi/pi-catalog/src/models.json', false],
    ['node_modules/@oh-my-pi/pi-tui/src/index.ts', false],
    ['node_modules/@oh-my-pi/pi-ai/src/index.ts', false],
    ['node_modules/@oh-my-pi/pi-utils/src/index.ts', false],
    ['node_modules/@oh-my-pi/pi-agent-core/src/index.ts', false],
    ['node_modules/@oh-my-pi/pi-mnemopi/src/index.ts', false],
    ['node_modules/@oh-my-pi/omp-stats/src/index.ts', false],
    ['node_modules/@oh-my-pi/omptype/src/index.ts', false],
    ['node_modules/@oh-my-pi/pi-wire/src/index.ts', false],
    ['node_modules/@oh-my-pi/snapcompact/src/index.ts', false],
    ['node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js', false],
    ['node_modules/@puppeteer/browsers/lib/main.js', false],
    ['node_modules/chromium-bidi/lib/index.js', false],
    ['node_modules/axe-core/axe.min.js', false],
    ['node_modules/@babel/parser/lib/index.js', false],
    ['node_modules/@babel/types/lib/index.js', false],
    ['node_modules/@opentelemetry/api/build/src/index.js', false],
    ['node_modules/@opentelemetry/semantic-conventions/build/src/index.js', false],
    ['node_modules/ws/index.js', false],
    ['node_modules/modern-tar/dist/index.js', false],
    ['node_modules/yauzl/index.js', false],
    ['node_modules/fd-slicer/index.js', false],
    ['node_modules/pend/index.js', false],
    ['node_modules/buffer-crc32/index.js', false],
    ['node_modules/mitt/dist/mitt.mjs', false],
    // Legacy raw worker paths MUST also be excluded
    ['out/main/agent/engine/in-process/main.ts', false],
    ['out/main/terminal/terminal-worker.ts', false],
    ['out/shared/terminalTypes.ts', false],
    // Local ONNX, sharp, React, type-only, glob-transitive, and yargs packages MUST stay excluded
    ['node_modules/onnxruntime-node/bin/napi-v3/darwin/arm64/onnxruntime_binding.node', false],
    ['node_modules/sharp/lib/index.js', false],
    ['node_modules/lucide-react/dist/esm/lucide-react.js', false],
    ['node_modules/react/index.js', false],
    ['node_modules/react-dom/index.js', false],
    ['node_modules/scheduler/index.js', false],
    ['node_modules/devtools-protocol/json/browser_protocol.json', false],
    ['node_modules/webdriver-bidi-protocol/out/index.js', false],
    ['node_modules/@types/node/index.d.ts', false],
    ['node_modules/protobufjs/index.js', false],
    ['node_modules/detect-libc/lib/detect-libc.js', false],
    ['node_modules/platform/platform.js', false],
    ['node_modules/lru-cache/dist/esm/node/index.min.js', false],
    ['node_modules/minipass/dist/esm/index.js', false],
    ['node_modules/path-scurry/dist/esm/index.js', false],
    ['node_modules/glob/node_modules/minimatch/dist/esm/index.js', false],
    ['node_modules/yargs/index.cjs', false],
    ['node_modules/escalade/dist/index.mjs', false],
    ['node_modules/get-caller-file/index.js', false],
    ['node_modules/get-east-asian-width/index.js', false],
    ['node_modules/y18n/build/index.cjs', false],
    // Electron main runtime packages MUST stay included (with Phase 3 trims preserved)
    ['node_modules/@electron-toolkit/utils/dist/index.mjs', true],
    ['node_modules/@electron-toolkit/utils/dist/index.d.mts', false],
    ['node_modules/@rdkit/rdkit/dist/RDKit_minimal.wasm', true],
    ['node_modules/@rdkit/rdkit/dist/RDKit_minimal.js', true],
    ['node_modules/age-encryption/dist/index.js', true],
    ['node_modules/@noble/ciphers/chacha.js', true],
    ['node_modules/@noble/ciphers/aes.js', false],
    ['node_modules/@noble/curves/ed25519.js', true],
    ['node_modules/@noble/curves/nist.js', true],
    ['node_modules/@noble/curves/bls12-381.js', false],
    ['node_modules/@noble/curves/abstract/tower.js', false],
    ['node_modules/@noble/curves/src/index.ts', false],
    ['node_modules/@noble/hashes/sha2.js', true],
    ['node_modules/@noble/hashes/scrypt.js', true],
    ['node_modules/@noble/hashes/argon2.js', false],
    ['node_modules/@noble/post-quantum/hybrid.js', true],
    ['node_modules/@noble/post-quantum/ml-kem.js', true],
    ['node_modules/@noble/post-quantum/slh-dsa.js', false],
    ['node_modules/@noble/post-quantum/node_modules/@noble/curves/ed25519.js', true],
    ['node_modules/@noble/post-quantum/node_modules/@noble/curves/bls12-381.js', false],
    ['node_modules/@noble/post-quantum/node_modules/@noble/curves/src/index.ts', false],
    ['node_modules/@noble/post-quantum/node_modules/@noble/hashes/sha3.js', true],
    ['node_modules/@noble/post-quantum/node_modules/@noble/hashes/blake1.js', false],
    ['node_modules/@scure/base/index.js', true],
    ['node_modules/@scure/base/index.ts', false],
    ['node_modules/ajv/dist/2020.js', true],
    ['node_modules/ajv/lib/ajv.ts', false],
    ['node_modules/fast-deep-equal/index.js', true],
    ['node_modules/fast-uri/index.js', true],
    ['node_modules/json-schema-traverse/index.js', true],
    ['node_modules/json-schema-traverse/.eslintrc.yml', false],
    ['node_modules/require-from-string/index.js', true],
    ['node_modules/glob/dist/esm/index.min.js', true],
    ['node_modules/glob/dist/esm/package.json', true],
    ['node_modules/glob/dist/commonjs/index.min.js', false],
    ['node_modules/glob/dist/esm/glob.js', false],
    ['node_modules/semver/index.js', true],
    ['node_modules/semver/bin/semver.js', false],
    ['node_modules/semver/range.bnf', false],
    ['node_modules/yaml/dist/index.js', true],
    ['node_modules/yaml/dist/cli.mjs', false],
    ['node_modules/yaml/browser/index.js', false],
    ['node_modules/zod/v4/index.js', true],
    ['node_modules/zod/v4/index.cjs', false],
    ['node_modules/zod/v4/index.d.cts', false],
    ['node_modules/zod/v3/index.js', false],
    ['node_modules/zod/v4/mini/index.js', false],
    ['node_modules/zod/src/v4/index.ts', false]
  ] as const) {
    assert.equal(matchesNodeModule(relative), expected, `${relative} expected included=${expected}`)
  }

  // Verify the real production dependency tree in node_modules ships ONLY Electron main runtime deps.
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
  }
  const visitedPkgs = new Set<string>()
  const prodTopLevel = new Set<string>()
  const findPkg = (name: string, fromDir: string): string | null => {
    let dir = fromDir
    for (;;) {
      const candidate = path.join(dir, 'node_modules', name)
      try {
        if (statSync(path.join(candidate, 'package.json')).isFile()) return candidate
      } catch {
        // continue walking upward
      }
      const parent = path.dirname(dir)
      if (parent === dir) return null
      dir = parent
    }
  }
  const visitPkg = (name: string, fromDir: string): void => {
    const dir = findPkg(name, fromDir)
    if (!dir || visitedPkgs.has(dir)) return
    visitedPkgs.add(dir)
    const rel = path.relative(repoRoot, dir).split(path.sep).join('/')
    if (!rel.slice('node_modules/'.length).includes('/node_modules/')) prodTopLevel.add(rel)
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    for (const dep of Object.keys(manifest.dependencies ?? {})) visitPkg(dep, dir)
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) visitPkg(dep, dir)
  }
  for (const dep of Object.keys(pkg.dependencies ?? {})) visitPkg(dep, repoRoot)

  const matchedPackages = new Map<string, { files: number; bytes: number }>()
  const walkMatched = (dir: string, pkgKey: string): void => {
    const relDir = path.relative(repoRoot, dir).split(path.sep).join('/')
    if (!matchesNodeModule(relDir, true)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(repoRoot, full).split(path.sep).join('/')
      if (entry.isDirectory()) {
        walkMatched(full, pkgKey)
      } else if (entry.isFile() && matchesNodeModule(rel, false)) {
        const current = matchedPackages.get(pkgKey) ?? { files: 0, bytes: 0 }
        current.files += 1
        current.bytes += statSync(full).size
        matchedPackages.set(pkgKey, current)
      }
    }
  }
  for (const relPkg of [...prodTopLevel].sort()) {
    walkMatched(path.join(repoRoot, relPkg), relPkg)
  }

  for (const expectedMainPkg of [
    'node_modules/@electron-toolkit/utils',
    'node_modules/@rdkit/rdkit',
    'node_modules/age-encryption',
    'node_modules/@noble/ciphers',
    'node_modules/@noble/curves',
    'node_modules/@noble/hashes',
    'node_modules/@noble/post-quantum',
    'node_modules/@scure/base',
    'node_modules/ajv',
    'node_modules/fast-deep-equal',
    'node_modules/fast-uri',
    'node_modules/json-schema-traverse',
    'node_modules/require-from-string',
    'node_modules/glob',
    'node_modules/semver',
    'node_modules/yaml',
    'node_modules/zod'
  ]) {
    assert.ok(
      (matchedPackages.get(expectedMainPkg)?.files ?? 0) > 0,
      `Electron main runtime package ${expectedMainPkg} must remain included`
    )
  }

  for (const matchedPkg of matchedPackages.keys()) {
    assert.ok(
      !matchedPkg.startsWith('node_modules/@oh-my-pi/') &&
        !matchedPkg.startsWith('node_modules/@puppeteer/') &&
        !matchedPkg.startsWith('node_modules/@babel/') &&
        !matchedPkg.startsWith('node_modules/@opentelemetry/') &&
        ![
          'node_modules/puppeteer-core',
          'node_modules/chromium-bidi',
          'node_modules/axe-core',
          'node_modules/ws',
          'node_modules/modern-tar',
          'node_modules/yauzl',
          'node_modules/fd-slicer',
          'node_modules/pend',
          'node_modules/buffer-crc32',
          'node_modules/mitt'
        ].includes(matchedPkg),
      `Compiled-kernel-only package ${matchedPkg} must not be selected into app.asar`
    )
  }
})

test('afterPack rejects leaked kernel packages, raw worker directories, and excluded artifacts in app.asar.unpacked', () => {
  for (const leakedPath of [
    'node_modules/@oh-my-pi',
    'node_modules/@oh-my-pi/pi-coding-agent',
    'node_modules/@oh-my-pi/pi-natives-darwin-arm64',
    'out/main/agent',
    'out/main/terminal',
    'out/shared',
    'node_modules/puppeteer-core',
    'node_modules/@puppeteer/browsers',
    'node_modules/chromium-bidi',
    'node_modules/axe-core',
    'node_modules/@babel/parser',
    'node_modules/@opentelemetry/api',
    'node_modules/ws',
    'node_modules/modern-tar',
    'node_modules/yauzl',
    'node_modules/fd-slicer',
    'node_modules/pend',
    'node_modules/buffer-crc32',
    'node_modules/mitt',
    'node_modules/onnxruntime-node',
    'node_modules/sharp',
    'node_modules/lucide-react',
    'node_modules/react',
    'node_modules/devtools-protocol',
    'node_modules/webdriver-bidi-protocol',
    'node_modules/lru-cache',
    'node_modules/minipass',
    'node_modules/path-scurry',
    'node_modules/glob/dist/commonjs',
    'node_modules/yargs',
    'node_modules/escalade',
    'node_modules/get-caller-file',
    'node_modules/get-east-asian-width',
    'node_modules/y18n',
    'node_modules/@noble/curves/src',
    'node_modules/@noble/curves/bls12-381.js',
    'node_modules/@noble/ciphers/aes.js',
    'node_modules/@noble/hashes/argon2.js',
    'node_modules/@noble/post-quantum/slh-dsa.js',
    'node_modules/ajv/lib',
    'node_modules/yaml/browser',
    'node_modules/yaml/dist/cli.mjs',
    'node_modules/zod/v3'
  ]) {
    const fakeUnpacked = mkdtempSync(path.join(tmpdir(), 'phi-unpacked-guard-'))
    try {
      const fullPath = path.join(fakeUnpacked, leakedPath)
      if (/\.(?:js|mjs|ts|txt|json)$/u.test(leakedPath)) {
        mkdirSync(path.dirname(fullPath), { recursive: true })
        writeFileSync(fullPath, '')
      } else {
        mkdirSync(fullPath, { recursive: true })
      }
      assert.throws(() => assertNoExcludedLocalModelPackages(fakeUnpacked), /leaked/u)
    } finally {
      rmSync(fakeUnpacked, { recursive: true, force: true })
    }
  }
})

test('electron-builder distributes the remote helper outside the asar', () => {
  assert.deepEqual(missingExtraResourceMappings(repoRoot), [])
  assert.deepEqual(forbiddenExtraResourceMappings(repoRoot), [])
})

test('electron-builder does not ship retired phi-extension extraResources or unpack raw worker sources', () => {
  const config = parse(readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')) as {
    asarUnpack: string[]
    extraResources?: Array<string | { from?: string; to?: string }>
  }
  assert.deepEqual(forbiddenExtraResourceMappings(repoRoot), [])
  assert.deepEqual(
    uncoveredPaths(config.asarUnpack, ['out/main/agent/engine/phi-extension/index.ts']),
    ['out/main/agent/engine/phi-extension/index.ts']
  )
  assert.deepEqual(
    uncoveredPaths(config.asarUnpack, ['resources/skills/create-wrapper/SKILL.md']),
    []
  )

  const root = mkdtempSync(path.join(tmpdir(), 'phi-forbidden-extra-resources-'))
  try {
    writeFileSync(
      path.join(root, 'electron-builder.yml'),
      [
        'extraResources:',
        '  - from: src/main/agent/engine/phi-extension',
        '    to: phi-extension',
        '  - from: resources/remote-helper',
        '    to: remote-helper',
        'mac:',
        '  extraResources:',
        '    - src/main/agent/engine/phi-extension/index.ts',
        'win:',
        '  extraResources:',
        '    - from: custom/source',
        '      to: phi-extension/nested',
        ''
      ].join('\n')
    )
    assert.deepEqual(forbiddenExtraResourceMappings(root), [
      'extraResources: src/main/agent/engine/phi-extension -> phi-extension (retired remote OMP phi-extension source)',
      'mac.extraResources: src/main/agent/engine/phi-extension/index.ts (retired remote OMP phi-extension source)',
      'win.extraResources: custom/source -> phi-extension/nested (retired remote OMP phi-extension source)'
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('asar check reports missing kernel and arch-specific Bun resource mappings', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-bun-mapping-'))
  try {
    writeFileSync(
      path.join(root, 'electron-builder.yml'),
      [
        'extraResources:',
        '  - from: resources/remote-helper',
        '    to: remote-helper',
        'mac:',
        '  extraResources: []',
        ''
      ].join('\n')
    )
    assert.deepEqual(missingExtraResourceMappings(root), [
      'mac.extraResources: .phi-build/kernel/${version}/darwin-${arch} -> kernel/${version}/darwin-${arch}',
      'mac.extraResources: .phi-build/kernel/${version}/linux-x64 -> kernel/${version}/linux-x64',
      'mac.extraResources: resources/runtime/micromamba/darwin-${arch} -> runtime/micromamba/darwin-${arch}',
      'mac.extraResources: resources/runtime/uv/darwin-${arch} -> runtime/uv/darwin-${arch}',
      'mac.extraResources: resources/runtime/bun/darwin-${arch} -> runtime/bun/darwin-${arch}',
      'linux.extraResources: resources/runtime/micromamba/linux-${arch} -> runtime/micromamba/linux-${arch}',
      'linux.extraResources: resources/runtime/uv/linux-${arch} -> runtime/uv/linux-${arch}',
      'linux.extraResources: resources/runtime/bun/linux-${arch} -> runtime/bun/linux-${arch}',
      'win.extraResources: resources/runtime/micromamba/win32-${arch} -> runtime/micromamba/win32-${arch}',
      'win.extraResources: resources/runtime/uv/win32-${arch} -> runtime/uv/win32-${arch}',
      'win.extraResources: .phi-build/kernel/${version}/win32-${arch} -> kernel/${version}/win32-${arch}',
      'win.extraResources: resources/runtime/bun/win32-${arch} -> runtime/bun/win32-${arch}'
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('electron-builder packages Bun as arch-specific external resources', () => {
  const config = parse(readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8'))
  assert.ok(config.files.includes('!resources/runtime/bun/**'))
  assert.ok(
    config.mac.extraResources.some(
      (entry: { from?: string; to?: string }) =>
        entry.from === 'resources/runtime/bun/darwin-${arch}' &&
        entry.to === 'runtime/bun/darwin-${arch}'
    )
  )
  assert.ok(
    config.linux.extraResources.some(
      (entry: { from?: string; to?: string }) =>
        entry.from === 'resources/runtime/bun/linux-${arch}' &&
        entry.to === 'runtime/bun/linux-${arch}'
    )
  )
  assert.ok(
    config.win.extraResources.some(
      (entry: { from?: string; to?: string }) =>
        entry.from === 'resources/runtime/bun/win32-${arch}' &&
        entry.to === 'runtime/bun/win32-${arch}'
    )
  )
  assert.ok(
    config.win.extraResources.some(
      (entry: { from?: string; to?: string }) =>
        entry.from === 'resources/runtime/micromamba/win32-${arch}' &&
        entry.to === 'runtime/micromamba/win32-${arch}'
    )
  )
  assert.ok(
    config.win.extraResources.some(
      (entry: { from?: string; to?: string }) =>
        entry.from === 'resources/runtime/uv/win32-${arch}' &&
        entry.to === 'runtime/uv/win32-${arch}'
    )
  )
  assert.ok(config.files.includes('!resources/runtime/uv/**'))
  assert.equal(config.win.icon, 'build/icon.ico')
  assert.match(
    readFileSync(path.join(repoRoot, '.gitignore'), 'utf8'),
    /resources\/runtime\/bun\//u
  )
  assert.match(
    readFileSync(path.join(repoRoot, '.gitignore'), 'utf8'),
    /resources\/runtime\/uv\//u
  )
})

test('afterPack rejects a packaged app with a missing or non-executable Bun', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-packaged-bun-'))
  const bunPath = path.join(root, 'runtime', 'bun', 'darwin-arm64', 'bun')
  try {
    assert.throws(() => assertBundledBun(root, 'darwin-arm64'), /missing bundled Bun/u)
    mkdirSync(path.dirname(bunPath), { recursive: true })
    writeFileSync(bunPath, '#!/bin/sh\n')
    assert.throws(() => assertBundledBun(root, 'darwin-arm64'), /not executable/u)
    chmodSync(bunPath, 0o755)
    assert.equal(assertBundledBun(root, 'darwin-arm64'), bunPath)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Windows afterPack rejects a missing or changed x64 Bun', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-win-packaged-bun-'))
  const bunPath = path.join(root, 'runtime', 'bun', 'win32-x64', 'bun.exe')
  const context = {
    appOutDir: root,
    // electron-builder passes its Arch enum; x64 is index 1.
    arch: 1,
    electronPlatformName: 'win32',
    packager: { getResourcesDir: () => root }
  }
  try {
    await assert.rejects(() => afterPack(context), /missing bundled Bun.*win32-x64/u)
    mkdirSync(path.dirname(bunPath), { recursive: true })
    writeFileSync(bunPath, 'MZ', { mode: 0o755 })
    await assert.rejects(() => afterPack(context), /checksum mismatch.*win32-x64/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Windows packaging requires unchanged native and WSL runtime binaries', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-win-packaged-runtime-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const digest = createHash('sha256').update('verified').digest('hex')
  const manifest = {
    bun: {
      platforms: {
        'win32-x64': { url: '', sha256: '', executableSha256: digest, archivePath: '' }
      }
    },
    micromamba: {
      platforms: {
        'win32-x64': {
          url: '',
          sha256: digest,
          vcRuntime: {
            archive: { url: 'https://example.test/vc.conda', sha256: digest },
            files: ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'].map((name) => ({
              name,
              member: `Library/bin/${name}`,
              sha256: digest
            })),
            licenses: ['LICENSE.TXT', 'LICENSE.RTF', 'LICENSE.DOCX'].map((name) => ({
              name,
              member: `info/licenses/${name}`,
              sha256: digest
            }))
          }
        },
        'linux-x64': { url: '', sha256: digest }
      }
    }
  }
  const uvExe = path.join(root, 'runtime', 'uv', 'win32-x64', 'uv.exe')
  for (const file of [
    path.join(root, 'runtime', 'bun', 'win32-x64', 'bun.exe'),
    path.join(root, 'runtime', 'micromamba', 'win32-x64', 'micromamba.exe')
  ]) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'verified', { mode: 0o755 })
  }
  assert.throws(
    () => assertBundledWindowsRuntimes(root, manifest),
    /missing bundled uv.*win32-x64/u
  )
  mkdirSync(path.dirname(uvExe), { recursive: true })
  writeFileSync(uvExe, 'verified', { mode: 0o755 })
  assert.throws(() => assertBundledWindowsRuntimes(root, manifest), /runtime incomplete.*msvcp140/u)
  const vcRuntime = manifest.micromamba.platforms['win32-x64'].vcRuntime
  for (const file of [...vcRuntime.files, ...vcRuntime.licenses]) {
    writeFileSync(path.join(root, 'runtime', 'micromamba', 'win32-x64', file.name), 'verified')
  }
  assert.doesNotThrow(() => assertBundledWindowsRuntimes(root, manifest))
  writeFileSync(path.join(root, 'runtime', 'micromamba', 'win32-x64', 'micromamba.exe'), 'changed')
  assert.throws(() => assertBundledWindowsRuntimes(root, manifest), /checksum mismatch.*win32-x64/u)
})

test('Linux afterPack rejects a missing or non-executable x64 Bun and leaked unpacked worker assets', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-linux-packaged-bun-'))
  const bunPath = path.join(root, 'runtime', 'bun', 'linux-x64', 'bun')
  const context = {
    appOutDir: root,
    // electron-builder passes its Arch enum; x64 is index 1.
    arch: 1,
    electronPlatformName: 'linux',
    packager: { getResourcesDir: () => root }
  }
  try {
    await assert.rejects(() => afterPack(context), /missing bundled Bun.*linux-x64/u)
    mkdirSync(path.dirname(bunPath), { recursive: true })
    writeFileSync(bunPath, '#!/bin/sh\n')
    await assert.rejects(() => afterPack(context), /not executable.*linux-x64/u)
    chmodSync(bunPath, 0o755)
    await assert.rejects(() => afterPack(context), /missing bundled uv.*linux-x64/u)
    const uvPath = path.join(root, 'runtime', 'uv', 'linux-x64', 'uv')
    mkdirSync(path.dirname(uvPath), { recursive: true })
    writeFileSync(uvPath, '#!/bin/sh\n', { mode: 0o755 })
    mkdirSync(path.join(root, 'app.asar.unpacked', 'resources', 'skills'), { recursive: true })
    await assert.doesNotReject(() => afterPack(context))
    mkdirSync(path.join(root, 'app.asar.unpacked', 'node_modules', '@oh-my-pi'), {
      recursive: true
    })
    await assert.rejects(() => afterPack(context), /leaked.*@oh-my-pi/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runtime worker closure follows value imports beyond the old hand-maintained list', () => {
  const { files, packages } = collectOmpWorkerSources(repoRoot)
  for (const expected of [
    'src/main/agent/engine/in-process/main.ts',
    'src/main/agent/engine/rpc/desktop-project-memory-sdk-worker.ts',
    'src/main/agent/engine/phi-extension/index.ts',
    'src/main/agent/engine/phi-extension/extensions/next-action.ts',
    'src/main/agent/engine/tool-adapter.ts',
    'src/main/agent/runtime-paths.ts'
  ]) {
    assert.ok(files.includes(expected), `${expected} missing from worker closure`)
  }
  assert.ok(packages.includes('@oh-my-pi/pi-coding-agent'))
  assert.ok(!packages.some((name) => name.startsWith('node:')))
  assert.ok(
    collectOmpWorkerPackageDirs(repoRoot).includes('node_modules/@oh-my-pi/pi-coding-agent')
  )
})

test('copy plugin emits exactly the closure files under out/', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-omp-closure-'))
  try {
    const write = (relative: string, body: string): void => {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
      writeFileSync(path.join(root, relative), body)
    }
    write(
      'src/main/agent/engine/in-process/main.ts',
      "import { a } from '../../a'\nimport type { T } from '../../../../shared/t'\nimport 'yaml'\n"
    )
    write(
      'src/main/agent/engine/rpc/desktop-project-memory-sdk-worker.ts',
      "import { memory } from './desktop-memory-owned'\nimport 'node:crypto'\n"
    )
    write('src/main/agent/engine/rpc/desktop-memory-owned.ts', 'export const memory = 1\n')
    write('src/main/agent/a.ts', "export { b } from './nested/b'\nexport const a = 1\n")
    write('src/main/agent/nested/b.ts', "const c = await import('./c')\nexport const b = c\n")
    write('src/main/agent/nested/c.ts', 'export {}\n')
    write('src/shared/t.ts', 'export type T = 1\n')
    write('src/main/agent/unrelated.ts', 'export {}\n')

    copyOmpWorkerClosure(root)

    const emitted = readdirSync(path.join(root, 'out'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')
      )
      .sort()
    assert.deepEqual(emitted, ompWorkerOutputFiles(root))
    assert.deepEqual(emitted, [
      'out/main/agent/a.ts',
      'out/main/agent/engine/in-process/main.ts',
      'out/main/agent/engine/rpc/desktop-memory-owned.ts',
      'out/main/agent/engine/rpc/desktop-project-memory-sdk-worker.ts',
      'out/main/agent/nested/b.ts',
      'out/main/agent/nested/c.ts'
    ])
    assert.deepEqual(collectOmpWorkerSources(root).packages, ['yaml'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('glob matching flags the old single-file worker glob as insufficient', () => {
  assert.ok(globToRegExp('node_modules/@scope/**').test('node_modules/@scope/pkg/package.json'))
  assert.ok(!globToRegExp('out/*.ts').test('out/main/x.ts'))
  assert.deepEqual(
    uncoveredPaths(
      ['out/main/worker.ts'],
      ['out/main/agent/engine/in-process/main.ts', 'out/main/agent/runtime-paths.ts']
    ),
    ['out/main/agent/engine/in-process/main.ts', 'out/main/agent/runtime-paths.ts']
  )
})

test('worker package assets include files electron-builder strips from node_modules', () => {
  const assets = collectOmpWorkerPackageAssets(repoRoot)
  for (const expected of [
    'node_modules/@oh-my-pi/pi-coding-agent/CHANGELOG.md',
    'node_modules/@oh-my-pi/pi-coding-agent/src/tools/computer/declarations.d.ts'
  ]) {
    assert.ok(assets.includes(expected), `${expected} missing from worker assets`)
  }
})

test('every worker entry is mandatory and second-entry dependencies/assets share the same closure', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-search-closure-'))
  const write = (relative: string, body: string): void => {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
    writeFileSync(path.join(root, relative), body)
  }
  try {
    write('src/main/agent/engine/in-process/main.ts', 'export {}')
    assert.throws(() => collectOmpWorkerSources(root), /desktop-project-memory-sdk-worker/u)
    write(
      'src/main/agent/engine/rpc/desktop-project-memory-sdk-worker.ts',
      "import 'search-package'"
    )
    assert.throws(() => collectOmpWorkerPackageDirs(root), /search-package/u)
    write(
      'node_modules/search-package/package.json',
      JSON.stringify({ dependencies: { 'search-dependency': '1' } })
    )
    assert.throws(() => collectOmpWorkerPackageDirs(root), /search-dependency/u)
    write('node_modules/search-dependency/package.json', '{}')
    write(
      'node_modules/search-package/index.ts',
      "import prompt from './prompt.md' with { type: 'text' }"
    )
    write(
      'node_modules/search-package/multiline.ts',
      `const n = 1; import asset from './prompt.md' with\n{ type: 'text' };`
    )
    write('node_modules/search-package/prompt.md', 'owned search prompt')
    write(
      'node_modules/search-package/comment.ts',
      '/**\n * import example from "./missing-example.json" with { type: "json" }\n */'
    )
    assert.deepEqual(collectOmpWorkerPackageAssets(root), ['node_modules/search-package/prompt.md'])
    assert.deepEqual(collectOmpWorkerPackageDirs(root), [
      'node_modules/search-dependency',
      'node_modules/search-package'
    ])
    rmSync(path.join(root, 'node_modules/search-package/prompt.md'))
    assert.throws(() => collectOmpWorkerPackageAssets(root), /prompt.md/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runtime closure erases only explicit type edges and keeps value, mixed, side-effect and dynamic imports', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'phi-runtime-closure-'))
  const write = (relative: string, source: string): void => {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
    writeFileSync(path.join(root, relative), source)
  }
  try {
    write(
      'src/main/agent/engine/in-process/main.ts',
      `
      import type { Approval } from './missing-types'
      import type from 'default-type-value'
      import { type A, type B } from 'erased-named'
      import { type A, live } from 'mixed-value'
      import Default, { type A } from 'default-plus-types'
      import {} from 'empty-side-effect'
      import 'side-effect'
      import {
 live
} from 'multiline-value'
      export type { Type } from 'erased-export'
      export { type Type } from 'erased-export-named'
      export { type Type, live } from 'mixed-export'
      export * from 'export-star'
      type T = typeof import('erased-import-type')
      const dynamic = import('dynamic-runtime')
      const template = import(\`dynamic-template-runtime\`)
      import required = require('required-runtime')
      import type ErasedRequired = require('erased-required')
      /* import bad from './missing-comment' */
      // import 'missing-comment-sideeffect'
    `
    )
    write(
      'src/main/agent/engine/rpc/desktop-project-memory-sdk-worker.ts',
      `import './runtime-value'`
    )
    write('src/main/agent/engine/rpc/runtime-value.ts', 'export const live = true')
    const closure = collectOmpWorkerSources(root)
    assert.deepEqual(closure.packages, [
      'default-plus-types',
      'default-type-value',
      'dynamic-runtime',
      'dynamic-template-runtime',
      'empty-side-effect',
      'export-star',
      'mixed-export',
      'mixed-value',
      'multiline-value',
      'required-runtime',
      'side-effect'
    ])
    assert.equal(closure.files.includes('src/main/agent/engine/rpc/runtime-value.ts'), true)
    assert.throws(() => collectOmpWorkerPackageDirs(root), /default-type-value/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
