/* eslint-disable @typescript-eslint/explicit-function-return-type */
// electron-builder afterPack hook. Restores the import-attribute assets of the
// OMP worker's runtime packages (see collectOmpWorkerPackageAssets) that the
// node_modules copier strips, so bun can load the unpacked worker. Fails the
// build if an asset still cannot be found afterwards.
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileSha256, lookupBunPlatform } from '../runtime/fetch-bun.mjs'
import { lookupMicromambaPlatform, micromambaFileName } from '../runtime/fetch-micromamba.mjs'
import { lookupVcRuntime, sidecarProblems } from '../runtime/windows-micromamba-runtime.mjs'
import { collectOmpWorkerPackageAssets } from './omp-worker-closure.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function packageRootOf(asset) {
  const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(asset)
  if (!match) throw new Error(`afterPack: ${asset} is not inside node_modules`)
  return match[1]
}

export function restoreOmpWorkerAssets(sourceRoot, unpackedRoot) {
  const restored = []
  for (const asset of collectOmpWorkerPackageAssets(sourceRoot)) {
    const target = path.join(unpackedRoot, asset)
    if (existsSync(target)) continue
    if (!existsSync(path.join(unpackedRoot, packageRootOf(asset)))) {
      // The package itself was not packed/unpacked: asarUnpack is out of date.
      throw new Error(`afterPack: ${asset} has no unpacked package; run bun run check:asar-unpack`)
    }
    mkdirSync(path.dirname(target), { recursive: true })
    cpSync(path.join(sourceRoot, asset), target)
    restored.push(asset)
  }
  return restored
}

export function assertBundledBun(resourcesDir, platformId) {
  const bunName = platformId.startsWith('win32-') ? 'bun.exe' : 'bun'
  const bunPath = path.join(resourcesDir, 'runtime', 'bun', platformId, bunName)
  if (!existsSync(bunPath) || !statSync(bunPath).isFile()) {
    throw new Error(`afterPack: missing bundled Bun at ${bunPath}`)
  }
  try {
    accessSync(bunPath, constants.X_OK)
  } catch {
    throw new Error(`afterPack: bundled Bun is not executable at ${bunPath}`)
  }
  return bunPath
}

export function assertBundledWindowsRuntimes(
  resourcesDir,
  manifest = JSON.parse(
    readFileSync(path.join(repoRoot, 'resources/runtime/manifest.json'), 'utf8')
  )
) {
  const bun = assertBundledBun(resourcesDir, 'win32-x64')
  assertBundledDigest(bun, lookupBunPlatform(manifest, 'win32-x64')?.executableSha256)
  for (const platform of ['win32-x64', 'linux-x64']) {
    const micromamba = path.join(
      resourcesDir,
      'runtime',
      'micromamba',
      platform,
      micromambaFileName(platform)
    )
    assertBundledDigest(micromamba, lookupMicromambaPlatform(manifest, platform)?.sha256)
  }
  assertBundledWindowsSidecars(resourcesDir, manifest)
}

// The Windows micromamba imports MSVCP140/VCRUNTIME140/VCRUNTIME140_1, which are
// not OS components. Without them the shipped exe cannot start at all
// (0xC0000135), so packaging fails rather than shipping a dead runtime.
export function assertBundledWindowsSidecars(resourcesDir, manifest) {
  const runtime = lookupVcRuntime(manifest, 'win32-x64')
  if (!runtime) throw new Error('afterPack: manifest has no vcRuntime entry for win32-x64')
  const directory = path.join(resourcesDir, 'runtime', 'micromamba', 'win32-x64')
  const problems = sidecarProblems(directory, runtime)
  if (problems.length > 0) {
    throw new Error(
      `afterPack: Windows micromamba runtime incomplete at ${directory}: ${problems.join(', ')}; ` +
        'run bun run runtime:fetch:win'
    )
  }
}

function assertBundledDigest(file, expected) {
  if (!existsSync(file) || !statSync(file).isFile()) {
    throw new Error(`afterPack: missing bundled runtime at ${file}`)
  }
  if (!expected || fileSha256(file) !== expected) {
    throw new Error(`afterPack: bundled runtime checksum mismatch at ${file}`)
  }
}

const FORBIDDEN_UNPACKED_PREFIXES = [
  '@huggingface',
  '@img',
  'fastembed',
  'onnxruntime-common',
  'onnxruntime-node',
  'onnxruntime-web',
  'sharp',
  'sherpa-onnx*',
  // Unused omp-stats browser SPA dependencies
  'lucide-react',
  'react',
  'react-dom',
  'scheduler',
  '@oh-my-pi/omp-stats/node_modules/react',
  '@oh-my-pi/omp-stats/node_modules/react-dom',
  // OMP CLI-only OTLP exporter/SDK packages (@opentelemetry/api is retained)
  '@opentelemetry/api-logs',
  '@opentelemetry/context-async-hooks',
  '@opentelemetry/core',
  '@opentelemetry/exporter-logs-otlp-proto',
  '@opentelemetry/exporter-metrics-otlp-http',
  '@opentelemetry/exporter-metrics-otlp-proto',
  '@opentelemetry/exporter-trace-otlp-proto',
  '@opentelemetry/otlp-exporter-base',
  '@opentelemetry/otlp-transformer',
  '@opentelemetry/resources',
  '@opentelemetry/sdk-logs',
  '@opentelemetry/sdk-metrics',
  '@opentelemetry/sdk-trace',
  '@opentelemetry/sdk-trace-base',
  '@opentelemetry/sdk-trace-node',
  '@opentelemetry/semantic-conventions',
  // Type-only & ONNX-orphaned packages
  '@babel/types',
  'devtools-protocol',
  'typed-query-selector',
  'webdriver-bidi-protocol',
  '@types',
  'protobufjs',
  'flatbuffers',
  'detect-libc',
  'platform',
  // glob@13 already-bundled transitive dependencies & unused CommonJS build
  'lru-cache',
  'minipass',
  'path-scurry',
  'minimatch',
  'glob/dist/commonjs',
  // @puppeteer/browsers CLI-only yargs dependency tree
  'escalade',
  'get-caller-file',
  'get-east-asian-width',
  'y18n',
  '@puppeteer/browsers/node_modules/yargs',
  '@puppeteer/browsers/lib/main-cli.js',
  // Non-runtime build/IDL/source/CLI/server artifacts inside shipped packages
  '@oh-my-pi/pi-coding-agent/dist/cli.js',
  '@oh-my-pi/pi-coding-agent/scripts',
  '@oh-my-pi/pi-coding-agent/src/config/mcp-schema.json',
  '@oh-my-pi/pi-coding-agent/src/debug',
  '@oh-my-pi/pi-coding-agent/src/modes/acp',
  '@oh-my-pi/pi-coding-agent/src/modes/print-mode.ts',
  '@oh-my-pi/pi-coding-agent/src/modes/types.ts',
  '@oh-my-pi/pi-coding-agent/src/modes/rpc/wire',
  '@oh-my-pi/pi-coding-agent/src/modes/rpc/rpc-mode.ts',
  '@oh-my-pi/pi-coding-agent/src/commands/gc.ts',
  '@oh-my-pi/pi-coding-agent/src/cli/gc-cli.ts',
  '@oh-my-pi/pi-coding-agent/src/cli/gallery-fixtures',
  '@oh-my-pi/pi-coding-agent/src/stream/streamer.ts',
  '@oh-my-pi/pi-coding-agent/src/stt/asr-worker.ts',
  '@oh-my-pi/pi-coding-agent/src/tts/tts-worker.ts',
  '@oh-my-pi/pi-coding-agent/src/tiny/worker.ts',
  '@oh-my-pi/omptype/dist',
  '@oh-my-pi/pi-catalog/src/compat/rules',
  '@oh-my-pi/pi-ai/src/providers/cursor/proto',
  '@oh-my-pi/pi-ai/src/providers/devin/proto',
  '@oh-my-pi/pi-ai/src/providers/openai-responses-wire.ts',
  '@oh-my-pi/pi-ai/src/providers/openai-chat-wire.ts',
  '@oh-my-pi/pi-ai/src/providers/mock.ts',
  '@oh-my-pi/pi-utils/src/acp',
  '@oh-my-pi/pi-tui/src/apps/ps-top.ts',
  '@oh-my-pi/pi-tui/src/apps/debug/log-viewer.ts',
  '@oh-my-pi/pi-tui/src/theme/theme-schema.json',
  '@oh-my-pi/pi-mnemopi/src/cli.ts',
  '@oh-my-pi/pi-mnemopi/src/mcp-tools.ts',
  '@oh-my-pi/pi-mnemopi/src/dr',
  '@oh-my-pi/omp-stats/build.ts',
  '@oh-my-pi/omp-stats/dist/client',
  '@oh-my-pi/omp-stats/src/shared-types.ts',
  '@oh-my-pi/omp-stats/src/client/App.tsx',
  '@noble/curves/src',
  '@noble/curves/bls12-381.js',
  '@noble/hashes/src',
  '@noble/hashes/argon2.js',
  '@noble/ciphers/src',
  '@noble/ciphers/aes.js',
  '@noble/post-quantum/slh-dsa.js',
  'ajv/lib',
  'yaml/browser',
  'yaml/dist/cli.mjs',
  '@opentelemetry/api/build/esm',
  '@opentelemetry/api/build/esnext',
  'axe-core/sri-history.json',
  'chromium-bidi/lib/iife',
  'chromium-bidi/lib/bidiServer',
  'chromium-bidi/lib/bidiTab',
  'chromium-bidi/lib/protocol-parser',
  'chromium-bidi/node_modules/zod',
  'zod/v3'
]

const CANONICAL_OMP_NOTICE_PKG = 'pi-coding-agent'
const OMP_NOTICE_FILE = 'THIRD-PARTY-NOTICES.txt'

// electron-builder.yml deduplicates sibling `@oh-my-pi/*/THIRD-PARTY-NOTICES.txt`
// copies against the canonical copy in `@oh-my-pi/pi-coding-agent`. Fail loudly if
// an upstream OMP bump ever ships a sibling notice whose bytes differ.
export function assertDeduplicatedOmpNoticesIdentical(sourceRoot) {
  const ompScopeDir = path.join(sourceRoot, 'node_modules', '@oh-my-pi')
  const canonicalNotice = path.join(ompScopeDir, CANONICAL_OMP_NOTICE_PKG, OMP_NOTICE_FILE)
  if (!existsSync(canonicalNotice) || !statSync(canonicalNotice).isFile()) {
    throw new Error(`afterPack: missing canonical notice at ${canonicalNotice}`)
  }
  const canonicalDigest = fileSha256(canonicalNotice)
  const mismatched = []
  for (const entry of readdirSync(ompScopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === CANONICAL_OMP_NOTICE_PKG) continue
    const siblingNotice = path.join(ompScopeDir, entry.name, OMP_NOTICE_FILE)
    if (!existsSync(siblingNotice) || !statSync(siblingNotice).isFile()) continue
    if (fileSha256(siblingNotice) !== canonicalDigest) {
      mismatched.push(`@oh-my-pi/${entry.name}/${OMP_NOTICE_FILE}`)
    }
  }
  if (mismatched.length > 0) {
    throw new Error(
      `afterPack: sibling @oh-my-pi THIRD-PARTY-NOTICES.txt differs from canonical ${CANONICAL_OMP_NOTICE_PKG}: ${mismatched.join(', ')}`
    )
  }
  return canonicalDigest
}

export function assertNoExcludedLocalModelPackages(unpackedRoot) {
  const nodeModulesRoot = path.join(unpackedRoot, 'node_modules')

  const existing = existsSync(nodeModulesRoot) ? readdirSync(nodeModulesRoot) : []
  const leaked = FORBIDDEN_UNPACKED_PREFIXES.filter((prefix) => {
    if (prefix.endsWith('*')) {
      const stem = prefix.slice(0, -1)
      return existing.some((entry) => entry.startsWith(stem))
    }
    return existsSync(path.join(nodeModulesRoot, prefix))
  })
  const ompScopeDir = path.join(nodeModulesRoot, '@oh-my-pi')
  if (existsSync(ompScopeDir)) {
    for (const entry of readdirSync(ompScopeDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === CANONICAL_OMP_NOTICE_PKG) continue
      if (existsSync(path.join(ompScopeDir, entry.name, OMP_NOTICE_FILE))) {
        leaked.push(`@oh-my-pi/${entry.name}/${OMP_NOTICE_FILE}`)
      }
    }
  }
  if (leaked.length > 0) {
    throw new Error(
      `afterPack: excluded packages/artifacts leaked into app.asar.unpacked: ${leaked.join(', ')}`
    )
  }
}

function archName(arch) {
  if (typeof arch === 'string') return arch
  return ['ia32', 'x64', 'armv7l', 'arm64', 'universal'][arch]
}

export async function afterPack(context) {
  const resourcesDir = context.packager.getResourcesDir(context.appOutDir)
  if (context.electronPlatformName === 'win32') {
    if (archName(context.arch) !== 'x64')
      throw new Error('afterPack: Windows packaging requires x64')
    assertBundledWindowsRuntimes(resourcesDir)
  } else if (
    context.electronPlatformName === 'darwin' ||
    context.electronPlatformName === 'linux'
  ) {
    const arch = archName(context.arch)
    if (!arch) throw new Error(`afterPack: unsupported architecture ${context.arch}`)
    assertBundledBun(resourcesDir, `${context.electronPlatformName}-${arch}`)
  }
  const unpackedRoot = path.join(resourcesDir, 'app.asar.unpacked')
  assertDeduplicatedOmpNoticesIdentical(repoRoot)
  assertNoExcludedLocalModelPackages(unpackedRoot)
  const restored = restoreOmpWorkerAssets(repoRoot, unpackedRoot)
  console.log(`  • restored ${restored.length} OMP worker asset(s) into app.asar.unpacked`)
}
