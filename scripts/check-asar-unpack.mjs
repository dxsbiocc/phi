/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Fails when electron-builder.yml's `asarUnpack` misses anything the OMP worker
// needs on disk at runtime (see scripts/build/omp-worker-closure.mjs). bun
// runs the worker and cannot read inside app.asar, so a miss means the
// packaged app cannot start a chat turn.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import {
  collectOmpWorkerPackageDirs,
  EXCLUDED_OPTIONAL_WORKER_PACKAGES,
  ompWorkerOutputFiles
} from './build/omp-worker-closure.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Directories the OMP copy plugin writes into, checked as built when present.
const BUILT_WORKER_DIRS = ['out/main/agent', 'out/shared']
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
    from: 'resources/runtime/micromamba/linux-x64',
    to: 'runtime/micromamba/linux-x64'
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

function listFiles(root, dir) {
  const absolute = path.join(root, dir)
  if (!existsSync(absolute)) return []
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')
    )
}

/** Paths that must land in app.asar.unpacked for the worker to run. */
export function requiredUnpackPaths(root = repoRoot) {
  return [
    // readAppVersion() resolves ../../../package.json from out/main/agent/.
    'package.json',
    ...ompWorkerOutputFiles(root),
    ...BUILT_WORKER_DIRS.flatMap((dir) => listFiles(root, dir)),
    ...collectOmpWorkerPackageDirs(root).map((dir) => `${dir}/package.json`)
  ]
}

export function checkAsarUnpack(root = repoRoot) {
  return [...new Set(uncoveredPaths(readAsarUnpackGlobs(root), requiredUnpackPaths(root)))]
}

const EXTRA_EXCLUDED_UNPACK_PACKAGES = [
  'sharp',
  '@img/colour',
  'sherpa-onnx-darwin-arm64',
  'sherpa-onnx-linux-x64',
  'sherpa-onnx-win-x64',
  '@types/node',
  'protobufjs',
  'flatbuffers',
  'brace-expansion',
  'balanced-match',
  'detect-libc',
  'platform'
]

export function forbiddenAsarUnpackGlobs(root = repoRoot) {
  const globs = readAsarUnpackGlobs(root)
  const forbiddenPaths = [
    ...EXCLUDED_OPTIONAL_WORKER_PACKAGES,
    ...EXTRA_EXCLUDED_UNPACK_PACKAGES
  ].map((name) => `node_modules/${name}/package.json`)
  return globs.filter((glob) => {
    const matcher = globToRegExp(glob)
    return forbiddenPaths.some((filePath) => matcher.test(filePath))
  })
}

const CANONICAL_OMP_NOTICE_PKG = 'pi-coding-agent'
const OMP_NOTICE_FILE = 'THIRD-PARTY-NOTICES.txt'

function sha256Of(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function mismatchedOmpNotices(root = repoRoot) {
  const ompScopeDir = path.join(root, 'node_modules', '@oh-my-pi')
  const canonicalNotice = path.join(ompScopeDir, CANONICAL_OMP_NOTICE_PKG, OMP_NOTICE_FILE)
  if (!existsSync(canonicalNotice) || !statSync(canonicalNotice).isFile()) {
    return [`@oh-my-pi/${CANONICAL_OMP_NOTICE_PKG}/${OMP_NOTICE_FILE} (missing canonical copy)`]
  }
  const canonicalDigest = sha256Of(canonicalNotice)
  const mismatched = []
  for (const entry of readdirSync(ompScopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === CANONICAL_OMP_NOTICE_PKG) continue
    const siblingNotice = path.join(ompScopeDir, entry.name, OMP_NOTICE_FILE)
    if (!existsSync(siblingNotice) || !statSync(siblingNotice).isFile()) continue
    if (sha256Of(siblingNotice) !== canonicalDigest) {
      mismatched.push(`@oh-my-pi/${entry.name}/${OMP_NOTICE_FILE}`)
    }
  }
  return mismatched.sort()
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const missing = checkAsarUnpack()
  const missingResources = missingExtraResourceMappings()
  const forbiddenResources = forbiddenExtraResourceMappings()
  const forbiddenUnpacks = forbiddenAsarUnpackGlobs()
  const mismatchedNotices = mismatchedOmpNotices()
  if (
    missing.length > 0 ||
    missingResources.length > 0 ||
    forbiddenResources.length > 0 ||
    forbiddenUnpacks.length > 0 ||
    mismatchedNotices.length > 0
  ) {
    if (missing.length > 0) {
      console.error('electron-builder.yml asarUnpack misses files the OMP worker needs at runtime:')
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
      console.error('electron-builder.yml asarUnpack matches excluded packages:')
      for (const glob of forbiddenUnpacks) console.error(`  - ${glob}`)
    }
    if (mismatchedNotices.length > 0) {
      console.error(
        'electron-builder.yml deduplicates @oh-my-pi THIRD-PARTY-NOTICES.txt but copies differ:'
      )
      for (const notice of mismatchedNotices) console.error(`  - ${notice}`)
    }
    process.exit(1)
  }
  console.log('asarUnpack covers the OMP worker closure and packaged helper resources.')
}
