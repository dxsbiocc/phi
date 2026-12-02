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
  '@types',
  'protobufjs',
  'flatbuffers',
  // OMP standalone CLI pre-bundle
  '@oh-my-pi/pi-coding-agent/dist/cli.js'
]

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
  assertNoExcludedLocalModelPackages(unpackedRoot)
  const restored = restoreOmpWorkerAssets(repoRoot, unpackedRoot)
  console.log(`  • restored ${restored.length} OMP worker asset(s) into app.asar.unpacked`)
}
