/* eslint-disable @typescript-eslint/explicit-function-return-type */
// electron-builder afterPack hook. Validates bundled external runtimes and
// fails the build if excluded packages or duplicate raw worker assets ever leak
// into app.asar.unpacked (all internal Bun workers now execute via the compiled
// Resources/kernel/<version>/<target>/phi-kernel binary).
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileSha256, lookupBunPlatform } from '../runtime/fetch-bun.mjs'
import { lookupMicromambaPlatform, micromambaFileName } from '../runtime/fetch-micromamba.mjs'
import { uvFileName } from '../runtime/fetch-uv.mjs'
import { lookupVcRuntime, sidecarProblems } from '../runtime/windows-micromamba-runtime.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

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

export function assertBundledUv(resourcesDir, platformId) {
  const uvPath = path.join(resourcesDir, 'runtime', 'uv', platformId, uvFileName(platformId))
  if (!existsSync(uvPath) || !statSync(uvPath).isFile()) {
    throw new Error(`afterPack: missing bundled uv at ${uvPath}; run bun run uv:fetch`)
  }
  try {
    accessSync(uvPath, constants.X_OK)
  } catch {
    throw new Error(`afterPack: bundled uv is not executable at ${uvPath}`)
  }
  return uvPath
}

export function assertBundledWindowsRuntimes(
  resourcesDir,
  manifest = JSON.parse(
    readFileSync(path.join(repoRoot, 'resources/runtime/manifest.json'), 'utf8')
  )
) {
  const bun = assertBundledBun(resourcesDir, 'win32-x64')
  assertBundledDigest(bun, lookupBunPlatform(manifest, 'win32-x64')?.executableSha256)
  assertBundledUv(resourcesDir, 'win32-x64')
  const micromamba = path.join(
    resourcesDir,
    'runtime',
    'micromamba',
    'win32-x64',
    micromambaFileName('win32-x64')
  )
  assertBundledDigest(micromamba, lookupMicromambaPlatform(manifest, 'win32-x64')?.sha256)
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

const FORBIDDEN_UNPACKED_NODE_MODULES = [
  // Compiled-kernel-only worker runtime packages (embedded in Resources/kernel/.../phi-kernel)
  '@oh-my-pi',
  'puppeteer-core',
  '@puppeteer',
  'chromium-bidi',
  'axe-core',
  '@babel',
  '@opentelemetry',
  'ws',
  'modern-tar',
  'yauzl',
  'fd-slicer',
  'pend',
  'buffer-crc32',
  'mitt',
  // Optional local ONNX, speech, and image-codec packages
  '@huggingface',
  '@img',
  'fastembed',
  'onnxruntime-common',
  'onnxruntime-node',
  'onnxruntime-web',
  'sharp',
  'sherpa-onnx*',
  // Unused browser SPA dependencies
  'lucide-react',
  'react',
  'react-dom',
  'scheduler',
  // Type-only & ONNX-orphaned packages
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
  // Unused standalone CLI yargs dependency tree
  'yargs',
  'escalade',
  'get-caller-file',
  'get-east-asian-width',
  'y18n',
  // Trimmed non-runtime subtrees inside Electron main runtime packages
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
  'zod/v3'
]

const FORBIDDEN_UNPACKED_WORKER_DIRS = ['out/main/agent', 'out/main/terminal', 'out/shared']

export function assertNoExcludedLocalModelPackages(unpackedRoot) {
  const nodeModulesRoot = path.join(unpackedRoot, 'node_modules')
  const existing = existsSync(nodeModulesRoot) ? readdirSync(nodeModulesRoot) : []
  const leaked = FORBIDDEN_UNPACKED_NODE_MODULES.filter((prefix) => {
    if (prefix.endsWith('*')) {
      const stem = prefix.slice(0, -1)
      return existing.some((entry) => entry.startsWith(stem))
    }
    return existsSync(path.join(nodeModulesRoot, prefix))
  }).map((prefix) => `node_modules/${prefix}`)

  for (const workerDir of FORBIDDEN_UNPACKED_WORKER_DIRS) {
    if (existsSync(path.join(unpackedRoot, workerDir))) {
      leaked.push(workerDir)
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
    const platformId = `${context.electronPlatformName}-${arch}`
    assertBundledBun(resourcesDir, platformId)
    assertBundledUv(resourcesDir, platformId)
  }
  const unpackedRoot = path.join(resourcesDir, 'app.asar.unpacked')
  assertNoExcludedLocalModelPackages(unpackedRoot)
}
