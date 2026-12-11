/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Enforces packaged app invariants in electron-builder.yml:
// - `resources/**` stays in `asarUnpack` so compiled `phi-kernel` can read
//   skills, palettes, and agents on disk.
// - Neither legacy raw Bun worker sources (`out/main/agent`, `out/main/terminal`,
//   `out/shared`) nor compiled-kernel-only packages (`@oh-my-pi/*`, Puppeteer,
//   etc.) or disabled local-model packages are unpacked or packed into app.asar.
// - Platform `extraResources` ship compiled kernels, helpers, and runtimes,
//   without retired `phi-extension` mappings.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const REQUIRED_EXTRA_RESOURCE_MAPPINGS = [
  { section: 'extraResources', from: 'resources/remote-helper', to: 'remote-helper' },
  {
    section: 'mac.extraResources',
    from: '.phi-build/kernel/${version}/darwin-${arch}',
    to: 'kernel/${version}/darwin-${arch}'
  },
  {
    section: 'mac.extraResources',
    from: '.phi-build/kernel/${version}/linux-x64',
    to: 'kernel/${version}/linux-x64'
  },
  {
    section: 'mac.extraResources',
    from: 'resources/runtime/micromamba/darwin-${arch}',
    to: 'runtime/micromamba/darwin-${arch}'
  },
  {
    section: 'mac.extraResources',
    from: 'resources/runtime/uv/darwin-${arch}',
    to: 'runtime/uv/darwin-${arch}'
  },
  {
    section: 'mac.extraResources',
    from: 'resources/runtime/bun/darwin-${arch}',
    to: 'runtime/bun/darwin-${arch}'
  },
  {
    section: 'linux.extraResources',
    from: 'resources/runtime/micromamba/linux-${arch}',
    to: 'runtime/micromamba/linux-${arch}'
  },
  {
    section: 'linux.extraResources',
    from: 'resources/runtime/uv/linux-${arch}',
    to: 'runtime/uv/linux-${arch}'
  },
  {
    section: 'linux.extraResources',
    from: 'resources/runtime/bun/linux-${arch}',
    to: 'runtime/bun/linux-${arch}'
  },
  {
    section: 'win.extraResources',
    from: 'resources/runtime/micromamba/win32-${arch}',
    to: 'runtime/micromamba/win32-${arch}'
  },
  {
    section: 'win.extraResources',
    from: 'resources/runtime/uv/win32-${arch}',
    to: 'runtime/uv/win32-${arch}'
  },
  {
    section: 'win.extraResources',
    from: '.phi-build/kernel/${version}/win32-${arch}',
    to: 'kernel/${version}/win32-${arch}'
  },
  {
    section: 'win.extraResources',
    from: 'resources/runtime/bun/win32-${arch}',
    to: 'runtime/bun/win32-${arch}'
  }
]

export const REQUIRED_COMPILED_WORKER_EXCLUSIONS = Object.freeze([
  '!out/main/agent/**',
  '!out/shared/**',
  '!out/main/terminal/**',
  '!**/node_modules/@oh-my-pi/**',
  '!**/node_modules/puppeteer-core{,/**}',
  '!**/node_modules/@puppeteer/**',
  '!**/node_modules/chromium-bidi{,/**}',
  '!**/node_modules/axe-core{,/**}',
  '!**/node_modules/@babel/**',
  '!**/node_modules/@opentelemetry/**',
  '!**/node_modules/ws{,/**}',
  '!**/node_modules/modern-tar{,/**}',
  '!**/node_modules/yauzl{,/**}',
  '!**/node_modules/fd-slicer{,/**}',
  '!**/node_modules/pend{,/**}',
  '!**/node_modules/buffer-crc32{,/**}',
  '!**/node_modules/mitt{,/**}'
])

const REQUIRED_UNPACK_PATHS = Object.freeze([
  'resources/skills',
  'resources/skills/create-wrapper/SKILL.md',
  'resources/agents',
  'resources/palettes'
])

export function globToRegExp(glob) {
  let pattern = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*' && glob[index + 1] === '*') {
      const slashFollows = glob[index + 2] === '/'
      pattern += slashFollows ? '(?:.*/)?' : '.*'
      index += slashFollows ? 2 : 1
    } else if (char === '*') {
      pattern += '[^/]*'
    } else if (char === '?') {
      pattern += '[^/]'
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${pattern}$`)
}

export function uncoveredPaths(globs, paths) {
  const matchers = globs.map(globToRegExp)
  return paths.filter((filePath) => !matchers.some((matcher) => matcher.test(filePath)))
}

export function readAsarUnpackGlobs(root = repoRoot) {
  const config = parse(readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'))
  const globs = config?.asarUnpack
  if (!Array.isArray(globs)) throw new Error('electron-builder.yml has no asarUnpack list')
  return globs
}

export function readFileGlobs(root = repoRoot) {
  const config = parse(readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'))
  const files = config?.files
  if (!Array.isArray(files)) throw new Error('electron-builder.yml has no files list')
  return files
}

const EXTRA_RESOURCE_SECTIONS = [
  'extraResources',
  'mac.extraResources',
  'linux.extraResources',
  'win.extraResources'
]

const FORBIDDEN_EXTRA_RESOURCE_RULES = [
  {
    label: 'retired remote OMP phi-extension source',
    matches: (from, to) =>
      from === 'src/main/agent/engine/phi-extension' ||
      from.startsWith('src/main/agent/engine/phi-extension/') ||
      to === 'phi-extension' ||
      to.startsWith('phi-extension/')
  }
]

function normalizedPath(value) {
  return value.split('\\').join('/').replace(/\/$/, '')
}

function extraResourceEntries(config, section) {
  const value = section.split('.').reduce((current, key) => current?.[key], config)
  return Array.isArray(value) ? value : []
}

export function missingExtraResourceMappings(root = repoRoot) {
  const config = parse(readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'))
  return REQUIRED_EXTRA_RESOURCE_MAPPINGS.filter((required) => {
    const entries = extraResourceEntries(config, required.section)
    return entries.every((entry) => {
      if (typeof entry !== 'object' || entry === null) return true
      return (
        normalizedPath(String(entry.from ?? '')) !== required.from ||
        normalizedPath(String(entry.to ?? '')) !== required.to
      )
    })
  }).map(({ section, from, to }) => `${section}: ${from} -> ${to}`)
}

export function forbiddenExtraResourceMappings(root = repoRoot) {
  const config = parse(readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'))
  const violations = []
  for (const section of EXTRA_RESOURCE_SECTIONS) {
    for (const entry of extraResourceEntries(config, section)) {
      const from =
        typeof entry === 'string'
          ? normalizedPath(entry)
          : entry && typeof entry === 'object'
            ? normalizedPath(String(entry.from ?? ''))
            : ''
      const to =
        entry && typeof entry === 'object' && entry.to !== undefined
          ? normalizedPath(String(entry.to))
          : ''
      for (const rule of FORBIDDEN_EXTRA_RESOURCE_RULES) {
        if (!rule.matches(from, to)) continue
        const mapping = to ? `${from} -> ${to}` : from
        violations.push(`${section}: ${mapping} (${rule.label})`)
      }
    }
  }
  return violations
}

/** Paths that must land in app.asar.unpacked so phi-kernel can read them on disk. */
export function requiredUnpackPaths() {
  return [...REQUIRED_UNPACK_PATHS]
}

export function checkAsarUnpack(root = repoRoot) {
  return [...new Set(uncoveredPaths(readAsarUnpackGlobs(root), requiredUnpackPaths()))]
}

const FORBIDDEN_UNPACK_PACKAGES = [
  // Compiled-kernel-only packages (embedded inside Resources/kernel/.../phi-kernel)
  '@oh-my-pi/pi-coding-agent',
  '@oh-my-pi/pi-natives',
  '@oh-my-pi/pi-catalog',
  '@oh-my-pi/pi-ai',
  '@oh-my-pi/pi-tui',
  '@oh-my-pi/pi-utils',
  '@oh-my-pi/pi-agent-core',
  '@oh-my-pi/pi-mnemopi',
  '@oh-my-pi/omp-stats',
  '@oh-my-pi/omptype',
  '@oh-my-pi/pi-wire',
  '@oh-my-pi/snapcompact',
  'puppeteer-core',
  '@puppeteer/browsers',
  'chromium-bidi',
  'axe-core',
  '@babel/parser',
  'ws',
  '@opentelemetry/api',
  'modern-tar',
  'yauzl',
  'fd-slicer',
  'pend',
  'buffer-crc32',
  'mitt',
  // Disabled local ONNX, speech, and image-codec packages
  '@huggingface/transformers',
  'fastembed',
  'onnxruntime-common',
  'onnxruntime-node',
  'onnxruntime-web',
  'sherpa-onnx-node',
  'sherpa-onnx-darwin-arm64',
  'sherpa-onnx-linux-x64',
  'sherpa-onnx-win-x64',
  'sharp',
  '@img/colour',
  // Unused browser SPA, OTLP, type-only, glob-transitive, and CLI packages
  'lucide-react',
  'react',
  'react-dom',
  'scheduler',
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
  '@babel/types',
  'devtools-protocol',
  'typed-query-selector',
  'webdriver-bidi-protocol',
  '@types/node',
  'protobufjs',
  'flatbuffers',
  'lru-cache',
  'minipass',
  'path-scurry',
  'minimatch',
  'brace-expansion',
  'balanced-match',
  'detect-libc',
  'platform',
  'yargs',
  'escalade',
  'get-caller-file',
  'get-east-asian-width',
  'y18n'
]

const FORBIDDEN_UNPACK_WORKER_PATHS = [
  'out/main/agent/engine/in-process/main.ts',
  'out/main/agent/engine/rpc/desktop-project-memory-sdk-worker.ts',
  'out/main/terminal/terminal-worker.ts',
  'out/main/terminal/terminal-supervisor.ts',
  'out/shared/terminalTypes.ts',
  'out/main/file-preview-media.ts',
  'out/main/source-checkout-path.ts'
]

export function forbiddenAsarUnpackGlobs(root = repoRoot) {
  const globs = readAsarUnpackGlobs(root)
  const forbiddenPaths = [
    ...FORBIDDEN_UNPACK_PACKAGES.map((name) => `node_modules/${name}/package.json`),
    ...FORBIDDEN_UNPACK_WORKER_PATHS
  ]
  return globs.filter((glob) => {
    const matcher = globToRegExp(glob)
    return forbiddenPaths.some((filePath) => matcher.test(filePath))
  })
}

export function missingCompiledWorkerExclusions(root = repoRoot) {
  const files = readFileGlobs(root)
  return REQUIRED_COMPILED_WORKER_EXCLUSIONS.filter((exclusion) => !files.includes(exclusion))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const missing = checkAsarUnpack()
  const missingResources = missingExtraResourceMappings()
  const forbiddenResources = forbiddenExtraResourceMappings()
  const forbiddenUnpacks = forbiddenAsarUnpackGlobs()
  const missingWorkerExclusions = missingCompiledWorkerExclusions()
  if (
    missing.length > 0 ||
    missingResources.length > 0 ||
    forbiddenResources.length > 0 ||
    forbiddenUnpacks.length > 0 ||
    missingWorkerExclusions.length > 0
  ) {
    if (missing.length > 0) {
      console.error('electron-builder.yml asarUnpack misses required runtime resources:')
      for (const filePath of missing) console.error(`  - ${filePath}`)
    }
    if (missingResources.length > 0) {
      console.error('electron-builder.yml extraResources misses required mappings:')
      for (const mapping of missingResources) console.error(`  - ${mapping}`)
    }
    if (forbiddenResources.length > 0) {
      console.error('electron-builder.yml extraResources ships retired/forbidden mappings:')
      for (const mapping of forbiddenResources) console.error(`  - ${mapping}`)
    }
    if (forbiddenUnpacks.length > 0) {
      console.error(
        'electron-builder.yml asarUnpack matches excluded packages or legacy raw workers:'
      )
      for (const glob of forbiddenUnpacks) console.error(`  - ${glob}`)
    }
    if (missingWorkerExclusions.length > 0) {
      console.error('electron-builder.yml files misses compiled-worker exclusions:')
      for (const exclusion of missingWorkerExclusions) console.error(`  - ${exclusion}`)
    }
    process.exit(1)
  }
  console.log('asarUnpack and files match the compiled-kernel packaging layout.')
}
