import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { getUvPath } from './paths'
import type { PhiPlatform } from './platform'

export interface UvProgressEvent {
  phase: 'venv' | 'export' | 'sync' | 'done'
  percent: number
  message: string
}

export interface EnsureUvOptions {
  root: string
  envId: string
  /** Directory containing pyproject.toml and uv.lock. */
  specDir: string
  platform: PhiPlatform
  pythonVersion?: string
  indexUrl?: string
  uvExecutable?: string
  onProgress?: (event: UvProgressEvent) => void
  runUv?: (args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }) => Promise<string>
}

export interface EnsureUvResult {
  envId: string
  venvDir: string
  pythonPath: string
  env: Record<string, string>
  created: boolean
}

const inflightUv = new Map<string, Promise<EnsureUvResult>>()

export function venvBinDir(venvDir: string, platform: PhiPlatform): string {
  return platform === 'win32-x64' ? join(venvDir, 'Scripts') : join(venvDir, 'bin')
}

export function venvPythonPath(venvDir: string, platform: PhiPlatform): string {
  return join(venvBinDir(venvDir, platform), platform === 'win32-x64' ? 'python.exe' : 'python')
}

export function buildIsolatedPythonEnv(venvDir: string): Record<string, string> {
  return {
    VIRTUAL_ENV: venvDir,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1'
  }
}

const OFFICIAL_PYPI_INDEX = 'https://pypi.org/simple'
const DEFAULT_PYPI_MIRRORS = [
  'https://mirrors.aliyun.com/pypi/simple',
  'https://pypi.tuna.tsinghua.edu.cn/simple',
  OFFICIAL_PYPI_INDEX
] as const

/**
 * Selects the fastest reachable PyPI simple index when the caller did not pin
 * an explicit `indexUrl`. SHA-256 verification (`--require-hashes`) stays on
 * regardless of mirror, and sync retries against upstream on mirror errors.
 */
export async function resolveFastestPyPiIndexUrl(
  options: {
    explicitIndexUrl?: string
    fetch?: typeof globalThis.fetch
    timeoutMs?: number
  } = {}
): Promise<{ indexUrl?: string; isMirror: boolean }> {
  if (options.explicitIndexUrl) {
    return { indexUrl: options.explicitIndexUrl, isMirror: false }
  }
  if (process.env.PHI_UV_MIRROR_PROBE === 'off') {
    return { indexUrl: undefined, isMirror: false }
  }
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return { indexUrl: undefined, isMirror: false }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 2500)
  timer.unref?.()
  try {
    const probe = async (base: string): Promise<string> => {
      const res = await fetchImpl(`${base}/pip/`, {
        method: 'HEAD',
        redirect: 'follow',
        signal: controller.signal
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return base
    }
    const fastest = await Promise.any(DEFAULT_PYPI_MIRRORS.map((base) => probe(base)))
    if (fastest === OFFICIAL_PYPI_INDEX) return { indexUrl: undefined, isMirror: false }
    return { indexUrl: fastest, isMirror: true }
  } catch {
    return { indexUrl: undefined, isMirror: false }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export function buildUvToolEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'VIRTUAL_ENV',
    'PYTHONPATH',
    'PYTHONHOME',
    'CONDA_PREFIX',
    'UV_INDEX_URL',
    'UV_DEFAULT_INDEX',
    'UV_SYSTEM_PYTHON'
  ]) {
    delete env[key]
  }
  env.UV_CACHE_DIR = join(root, 'cache', 'uv')
  env.UV_PYTHON_INSTALL_DIR = join(root, 'runtimes', 'python')
  env.UV_NO_BUILD = '1'
  return env
}

function defaultRunUv(uvBin: string): EnsureUvOptions['runUv'] {
  return (args, { cwd, env }) =>
    new Promise((resolvePromise, reject) => {
      const child = spawn(uvBin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk)
      })
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk)
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code === 0) resolvePromise(stdout)
        else reject(new Error(`uv ${args.join(' ')} exited with ${code}\n${stderr}`))
      })
    })
}

/**
 * Materializes a locked Python environment via bundled uv:
 * - Managed standalone Python stored under <root>/runtimes/python
 * - Shared hardlink/CoW package cache under <root>/cache/uv
 * - Enforced --require-hashes --only-binary :all: (never compiles on user machines)
 */
export async function ensureUvEnvironment(options: EnsureUvOptions): Promise<EnsureUvResult> {
  const key = `${options.root}::${options.envId}`
  const existing = inflightUv.get(key)
  if (existing) return existing
  const promise = ensureUvEnvironmentImpl(options).finally(() => {
    inflightUv.delete(key)
  })
  inflightUv.set(key, promise)
  return promise
}

async function isUvEnvironmentReady(
  markerPath: string,
  venvDir: string,
  pythonPath: string,
  lockDigest: string
): Promise<boolean> {
  if (!existsSync(markerPath) || !existsSync(venvDir) || !existsSync(pythonPath)) return false
  try {
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { lockDigest?: string }
    return marker.lockDigest === lockDigest
  } catch {
    return false
  }
}

async function writeStrippedIndexRequirements(
  sourcePath: string,
  targetPath: string
): Promise<void> {
  if (!existsSync(sourcePath)) return
  const rawReq = await readFile(sourcePath, 'utf8')
  const cleaned = rawReq
    .split(/\r?\n/)
    .filter((line) => !/^\s*--(index-url|extra-index-url)\b/.test(line))
    .join('\n')
  await writeFile(targetPath, cleaned, 'utf8')
}

export interface UvLockRootMetadata {
  name: string
  version: string
  requiresPython?: string
  normalizedLockText: string
}

const DEFAULT_UV_PYTHON_VERSION = '3.14'

/**
 * Extracts the target `major.minor` Python version from a `uv.lock` header's
 * `requires-python` declaration (e.g. `"==3.14.*"` or `">=3.14,<3.15"` -> `"3.14"`).
 */
export function resolvePythonVersionFromLock(lockText: string): string | undefined {
  const firstPkg = lockText.search(/^\[\[package\]\]\s*$/m)
  const headerText = firstPkg >= 0 ? lockText.slice(0, firstPkg) : lockText
  const reqMatch = headerText.match(/^\s*requires-python\s*=\s*"([^"]+)"/m)
  if (!reqMatch) return undefined
  const versionMatch = reqMatch[1].match(/(?:==|>=|~=|===)\s*(\d+\.\d+)/)
  return versionMatch?.[1]
}

/**
 * Extracts the virtual/editable root package metadata from a uv.lock file so
 * `uv export --frozen` can recover when `pyproject.toml` is missing or its
 * `[project].name` drifted from `uv.lock` (which otherwise panics uv 0.8.x with
 * `could not find root`).
 */
export function parseUvLockRootMetadata(lockText: string): UvLockRootMetadata | null {
  const pkgHeaderRe = /^\[\[package\]\]\s*$/gm
  const starts: number[] = []
  let match: RegExpExecArray | null
  while ((match = pkgHeaderRe.exec(lockText)) !== null) {
    starts.push(match.index)
  }

  const headerText = starts.length > 0 ? lockText.slice(0, starts[0]) : lockText
  const requiresPythonMatch = headerText.match(/^\s*requires-python\s*=\s*"([^"]+)"/m)
  const requiresPython = requiresPythonMatch?.[1]

  let fallback: {
    start: number
    end: number
    name: string
    version: string
    sourceLine: string
  } | null = null

  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]
    const end = i + 1 < starts.length ? starts[i + 1] : lockText.length
    const block = lockText.slice(start, end)
    const sourceMatch = block.match(
      /^(\s*source\s*=\s*\{\s*(?:virtual|editable)\s*=\s*"([^"]+)"\s*\}\s*)$/m
    )
    if (!sourceMatch) continue
    const nameMatch = block.match(/^\s*name\s*=\s*"([^"]+)"/m)
    if (!nameMatch) continue
    const versionMatch = block.match(/^\s*version\s*=\s*"([^"]+)"/m)
    const entry = {
      start,
      end,
      name: nameMatch[1],
      version: versionMatch?.[1] ?? '0.0.0',
      sourceLine: sourceMatch[1]
    }
    if (sourceMatch[2] === '.') {
      return {
        name: entry.name,
        version: entry.version,
        requiresPython,
        normalizedLockText: lockText
      }
    }
    if (!fallback) fallback = entry
  }

  if (!fallback) return null
  const updatedBlock = lockText
    .slice(fallback.start, fallback.end)
    .replace(fallback.sourceLine, 'source = { virtual = "." }')
  return {
    name: fallback.name,
    version: fallback.version,
    requiresPython,
    normalizedLockText:
      lockText.slice(0, fallback.start) + updatedBlock + lockText.slice(fallback.end)
  }
}

export function normalizePythonDistName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '-')
}

function stripTomlLineComment(line: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') return line.slice(0, i)
  }
  return line
}

/**
 * Extracts `[project].dependencies` entries from `pyproject.toml` whose normalized
 * PEP 503 distribution name is missing from `uv.lock` (recovering from out-of-sync
 * plugin specs without altering hashes or `envId` for properly locked environments).
 */
export function extractUnpinnedPyprojectDependencies(
  pyprojectText: string | undefined,
  lockText: string
): string[] {
  if (!pyprojectText) return []
  const lines = pyprojectText.split(/\r?\n/).map(stripTomlLineComment)
  let inProjectSection = false
  const projectLines: string[] = []
  for (const line of lines) {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (sectionMatch) {
      if (inProjectSection) break
      inProjectSection = sectionMatch[1].trim() === 'project'
      continue
    }
    if (inProjectSection) projectLines.push(line)
  }
  if (projectLines.length === 0) return []
  const projectBody = projectLines.join('\n')
  const depsMatch = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(projectBody)
  if (!depsMatch) return []

  const lockedNormalized = new Set<string>()
  const pkgHeaderRe = /^\[\[package\]\]\s*$/gm
  const starts: number[] = []
  let headerMatch: RegExpExecArray | null
  while ((headerMatch = pkgHeaderRe.exec(lockText)) !== null) {
    starts.push(headerMatch.index)
  }
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]
    const end = i + 1 < starts.length ? starts[i + 1] : lockText.length
    const block = lockText.slice(start, end)
    if (/^\s*source\s*=\s*\{\s*(?:virtual|editable)\s*=/m.test(block)) continue
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(block)
    if (nameMatch?.[1]) lockedNormalized.add(normalizePythonDistName(nameMatch[1]))
  }

  const unpinnedByNormalized = new Map<string, string>()
  const itemRe = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g
  let itemMatch: RegExpExecArray | null
  while ((itemMatch = itemRe.exec(depsMatch[1])) !== null) {
    const rawSpec = (itemMatch[1] ?? itemMatch[2] ?? '').trim()
    if (!rawSpec) continue
    const distMatch = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/.exec(rawSpec)
    if (!distMatch?.[1]) continue
    const norm = normalizePythonDistName(distMatch[1])
    if (!lockedNormalized.has(norm) && !unpinnedByNormalized.has(norm)) {
      unpinnedByNormalized.set(norm, rawSpec)
    }
  }
  return [...unpinnedByNormalized.values()].sort((a, b) => a.localeCompare(b))
}

function isUvExportRootMismatchError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /could not find root|No `pyproject\.toml` found|needs to be updated.*--frozen|--locked.*out of date/i.test(
    message
  )
}

async function swapStagingEnv(stagingEnv: string, envDir: string): Promise<void> {
  await mkdir(dirname(envDir), { recursive: true })
  const oldEnv = existsSync(envDir)
    ? `${envDir}.old-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    : undefined
  if (oldEnv) await rename(envDir, oldEnv)
  try {
    await rename(stagingEnv, envDir)
  } catch (swapErr) {
    if (oldEnv && existsSync(oldEnv) && !existsSync(envDir)) {
      await rename(oldEnv, envDir).catch(() => undefined)
    }
    throw swapErr
  }
  if (oldEnv) await rm(oldEnv, { recursive: true, force: true }).catch(() => undefined)
}

async function ensureUvEnvironmentImpl(options: EnsureUvOptions): Promise<EnsureUvResult> {
  const emit = options.onProgress ?? (() => undefined)
  const lockPath = join(options.specDir, 'uv.lock')
  if (!existsSync(lockPath)) {
    throw new Error(`missing uv.lock at ${lockPath}`)
  }

  const lockText = await readFile(lockPath, 'utf8')
  const pyprojectPath = join(options.specDir, 'pyproject.toml')
  const pyprojectText = existsSync(pyprojectPath) ? await readFile(pyprojectPath, 'utf8') : undefined
  const unpinnedDeps = extractUnpinnedPyprojectDependencies(pyprojectText, lockText)
  const pythonVersion =
    options.pythonVersion ?? resolvePythonVersionFromLock(lockText) ?? DEFAULT_UV_PYTHON_VERSION
  const lockDigest =
    unpinnedDeps.length > 0
      ? createHash('sha256')
          .update(lockText)
          .update('\0')
          .update(unpinnedDeps.join('\n'))
          .digest('hex')
      : createHash('sha256').update(lockText).digest('hex')
  const envDir = join(options.root, 'envs', options.envId)
  const venvDir = join(envDir, 'venv')
  const markerPath = join(envDir, '.phi-uv-ready.json')
  const pythonPath = venvPythonPath(venvDir, options.platform)
  const isolatedEnv = buildIsolatedPythonEnv(venvDir)

  // Fast path: already materialized for this lock digest
  if (await isUvEnvironmentReady(markerPath, venvDir, pythonPath, lockDigest)) {
    emit({ phase: 'done', percent: 100, message: `Python ${pythonVersion} environment ready` })
    return { envId: options.envId, venvDir, pythonPath, env: isolatedEnv, created: false }
  }

  const runUv = options.runUv ?? defaultRunUv(options.uvExecutable ?? getUvPath(options.platform))!
  const toolEnv = buildUvToolEnv(options.root)

  const stagingEnv = `${envDir}.staging-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
  const stagingVenv = join(stagingEnv, 'venv')
  const exportedReq = join(stagingEnv, 'requirements.txt')
  await rm(stagingEnv, { recursive: true, force: true })
  await mkdir(stagingEnv, { recursive: true })

  try {
    emit({ phase: 'venv', percent: 15, message: `Preparing Python ${pythonVersion} runtime` })
    await runUv(
      ['venv', '--python', pythonVersion, '--managed-python', '--relocatable', stagingVenv],
      { env: toolEnv }
    )

    emit({
      phase: 'export',
      percent: 35,
      message: 'Exporting hash-pinned requirements from uv.lock'
    })
    const exportArgs = [
      'export',
      '--frozen',
      '--no-emit-project',
      '--no-header',
      '--emit-find-links',
      '--output-file',
      exportedReq
    ]
    try {
      await runUv(exportArgs, { cwd: options.specDir, env: toolEnv })
    } catch (exportErr) {
      if (!isUvExportRootMismatchError(exportErr)) throw exportErr
      const rootMeta = parseUvLockRootMetadata(lockText)
      if (!rootMeta) throw exportErr
      const exportSpecDir = join(stagingEnv, 'export-spec')
      await mkdir(exportSpecDir, { recursive: true })
      try {
        const syntheticPyproject = [
          '[project]',
          `name = ${JSON.stringify(rootMeta.name)}`,
          `version = ${JSON.stringify(rootMeta.version)}`,
          ...(rootMeta.requiresPython
            ? [`requires-python = ${JSON.stringify(rootMeta.requiresPython)}`]
            : [])
        ].join('\n')
        await writeFile(join(exportSpecDir, 'pyproject.toml'), `${syntheticPyproject}\n`, 'utf8')
        await writeFile(join(exportSpecDir, 'uv.lock'), rootMeta.normalizedLockText, 'utf8')
        await runUv(exportArgs, { cwd: exportSpecDir, env: toolEnv })
      } finally {
        await rm(exportSpecDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    const resolvedIndex = options.runUv
      ? { indexUrl: options.indexUrl, isMirror: false }
      : await resolveFastestPyPiIndexUrl({ explicitIndexUrl: options.indexUrl })
    const effectiveIndexUrl = resolvedIndex.indexUrl

    // Strip embedded index directives into a separate file when using an auto-selected
    // mirror so fallback to the original lock's indexes (including --extra-index-url)
    // stays intact if the mirror misses a wheel.
    const mirrorReq = join(stagingEnv, 'requirements.mirror.txt')
    const primaryReq = effectiveIndexUrl ? mirrorReq : exportedReq
    if (effectiveIndexUrl) {
      await writeStrippedIndexRequirements(exportedReq, mirrorReq)
    }

    emit({ phase: 'sync', percent: 55, message: 'Installing verified Python wheels' })
    const buildSyncArgs = (reqPath: string, indexUrl?: string): string[] => {
      const args = [
        'pip',
        'sync',
        '--python',
        venvPythonPath(stagingVenv, options.platform),
        '--require-hashes',
        '--only-binary',
        ':all:'
      ]
      if (indexUrl) args.push('--default-index', indexUrl)
      args.push(reqPath)
      return args
    }
    try {
      await runUv(buildSyncArgs(primaryReq, effectiveIndexUrl), { env: toolEnv })
    } catch (syncErr) {
      if (!resolvedIndex.isMirror) throw syncErr
      await runUv(buildSyncArgs(exportedReq, undefined), { env: toolEnv })
    }

    if (unpinnedDeps.length > 0) {
      emit({
        phase: 'sync',
        percent: 80,
        message: `Installing additional pyproject dependencies (${unpinnedDeps.join(', ')})`
      })
      const buildInstallArgs = (indexUrl?: string): string[] => {
        const args = [
          'pip',
          'install',
          '--python',
          venvPythonPath(stagingVenv, options.platform),
          '--only-binary',
          ':all:'
        ]
        if (indexUrl) args.push('--default-index', indexUrl)
        args.push(...unpinnedDeps)
        return args
      }
      try {
        await runUv(buildInstallArgs(effectiveIndexUrl), { env: toolEnv })
      } catch (installErr) {
        if (!resolvedIndex.isMirror) throw installErr
        await runUv(buildInstallArgs(undefined), { env: toolEnv })
      }
    }

    await writeFile(
      join(stagingEnv, '.phi-uv-ready.json'),
      JSON.stringify({ lockDigest, pythonVersion }, null, 2) + '\n',
      'utf8'
    )

    await swapStagingEnv(stagingEnv, envDir)
  } catch (err) {
    await rm(stagingEnv, { recursive: true, force: true }).catch(() => undefined)
    throw err
  }

  emit({ phase: 'done', percent: 100, message: `Python ${pythonVersion} environment ready` })
  return { envId: options.envId, venvDir, pythonPath, env: isolatedEnv, created: true }
}
