import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, win32 } from 'node:path'

import type {
  DetectedExternalEnvironment,
  EnvironmentStorageConfig,
  EnvironmentStorageConfigPatch,
  EnvironmentStorageProbeResult,
  SharedEnvRootSummary
} from '../../../shared/environmentTypes'
import { isRecord } from '../../../shared/guards'
import { getPhiAgentDir } from '../runtime-paths'
import { getRuntimeRoot, resolveRuntimeRoot } from './runtime'

const MAX_SHARED_ENV_ROOTS = 16

function expandHome(raw: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return raw
  if (raw === '~') return homedir()
  if (raw.startsWith('~/')) return join(homedir(), raw.slice(2))
  return raw
}

export function normalizeLocalStoragePath(
  raw: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('路径不能为空')
  if (/[\0\r\n]/.test(trimmed)) throw new Error('路径不能包含换行符或空字符')
  const expanded = expandHome(trimmed, platform)
  const segments = expanded.split(/[/\\]+/)
  if (segments.includes('..')) throw new Error('路径不能包含 .. 上级目录段')
  const absolute = platform === 'win32' ? win32.isAbsolute(expanded) : isAbsolute(expanded)
  if (!absolute) throw new Error('路径必须是绝对路径（或以 ~/ 开头）')
  return platform === 'win32' ? win32.resolve(expanded) : resolve(expanded)
}

function readSettingsObject(agentDir: string): Record<string, unknown> {
  const settingsPath = join(agentDir, 'settings.json')
  if (!existsSync(settingsPath)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeSettingsObject(agentDir: string, settings: Record<string, unknown>): void {
  mkdirSync(agentDir, { recursive: true })
  const settingsPath = join(agentDir, 'settings.json')
  const tmpPath = `${settingsPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, settingsPath)
}

export function readConfiguredSharedEnvRoots(
  agentDir = getPhiAgentDir(),
  platform: NodeJS.Platform = process.platform
): string[] {
  const settings = readSettingsObject(agentDir)
  const raw = settings.sharedEnvRoots
  if (!Array.isArray(raw)) return []
  const primary = resolveRuntimeRoot(agentDir, { platform })
  const seen = new Set<string>([primary])
  const roots: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    try {
      const normalized = normalizeLocalStoragePath(item, platform)
      if (!seen.has(normalized)) {
        seen.add(normalized)
        roots.push(normalized)
      }
    } catch {
      // Ignore malformed legacy entries when reading.
    }
  }
  return roots.slice(0, MAX_SHARED_ENV_ROOTS)
}

export function getSharedEnvRoots(agentDir = getPhiAgentDir()): string[] {
  return readConfiguredSharedEnvRoots(agentDir)
}

function readReadyPhiEnvId(
  dir: string
): { envId: string; runtimeEngine?: 'conda' | 'uv' | 'phi-r' } | undefined {
  const metaPath = join(dir, '.phi', 'env.json')
  if (!existsSync(metaPath)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(metaPath, 'utf8'))
    if (!isRecord(parsed)) return undefined
    if (parsed.status !== 'ready' || typeof parsed.envId !== 'string' || !parsed.envId)
      return undefined
    const engine =
      parsed.runtimeEngine === 'uv' ||
      parsed.runtimeEngine === 'phi-r' ||
      parsed.runtimeEngine === 'conda'
        ? parsed.runtimeEngine
        : undefined
    return { envId: parsed.envId, ...(engine ? { runtimeEngine: engine } : {}) }
  } catch {
    return undefined
  }
}

function collectPhiEnvIdsInDir(containerDir: string): Array<{
  envId: string
  path: string
  runtimeEngine?: 'conda' | 'uv' | 'phi-r'
}> {
  if (!existsSync(containerDir)) return []
  try {
    const entries = readdirSync(containerDir, { withFileTypes: true })
    const found: Array<{ envId: string; path: string; runtimeEngine?: 'conda' | 'uv' | 'phi-r' }> =
      []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = join(containerDir, entry.name)
      const meta = readReadyPhiEnvId(candidate)
      if (meta) found.push({ ...meta, path: candidate })
    }
    return found
  } catch {
    return []
  }
}

export function scanSharedEnvRoot(rootPath: string): SharedEnvRootSummary {
  let exists = false
  let readable = false
  try {
    exists = statSync(rootPath).isDirectory()
    if (exists) {
      accessSync(rootPath, constants.R_OK)
      readable = true
    }
  } catch {
    readable = false
  }
  if (!exists || !readable) {
    return { path: rootPath, exists, readable, phiEnvCount: 0, envIds: [] }
  }
  const seen = new Set<string>()
  const envIds: string[] = []
  for (const dir of [join(rootPath, 'envs'), rootPath]) {
    for (const item of collectPhiEnvIdsInDir(dir)) {
      if (!seen.has(item.envId)) {
        seen.add(item.envId)
        envIds.push(item.envId)
      }
    }
  }
  envIds.sort()
  return {
    path: rootPath,
    exists,
    readable,
    phiEnvCount: envIds.length,
    envIds
  }
}

export function getEnvironmentStorageConfig(
  agentDir = getPhiAgentDir(),
  platform: NodeJS.Platform = process.platform
): EnvironmentStorageConfig {
  const settings = readSettingsObject(agentDir)
  let configuredRuntimeRoot: string | undefined
  if (typeof settings.runtimeRoot === 'string' && settings.runtimeRoot.trim()) {
    try {
      configuredRuntimeRoot = normalizeLocalStoragePath(settings.runtimeRoot, platform)
    } catch {
      configuredRuntimeRoot = undefined
    }
  }
  const defaultRuntimeRoot = join(agentDir, 'runtime')
  const runtimeRoot = resolveRuntimeRoot(agentDir, { platform })
  const sharedEnvRoots = readConfiguredSharedEnvRoots(agentDir, platform)
  return {
    runtimeRoot,
    defaultRuntimeRoot,
    ...(configuredRuntimeRoot ? { configuredRuntimeRoot } : {}),
    sharedEnvRoots,
    sharedRootSummaries: sharedEnvRoots.map((root) => scanSharedEnvRoot(root))
  }
}

export function saveEnvironmentStorageConfig(
  patch: EnvironmentStorageConfigPatch,
  agentDir = getPhiAgentDir(),
  platform: NodeJS.Platform = process.platform
): EnvironmentStorageConfig {
  const settings = readSettingsObject(agentDir)

  if (patch.runtimeRoot !== undefined) {
    if (patch.runtimeRoot === null || patch.runtimeRoot.trim() === '') {
      delete settings.runtimeRoot
    } else {
      settings.runtimeRoot = normalizeLocalStoragePath(patch.runtimeRoot, platform)
    }
  }

  if (patch.sharedEnvRoots !== undefined) {
    if (!Array.isArray(patch.sharedEnvRoots)) {
      throw new Error('sharedEnvRoots 必须是路径数组')
    }
    const nextPrimary =
      typeof settings.runtimeRoot === 'string'
        ? settings.runtimeRoot
        : resolveRuntimeRoot(agentDir, { platform })
    const seen = new Set<string>([nextPrimary])
    const normalized: string[] = []
    for (const entry of patch.sharedEnvRoots) {
      if (typeof entry !== 'string' || !entry.trim()) continue
      const clean = normalizeLocalStoragePath(entry, platform)
      if (!seen.has(clean)) {
        seen.add(clean)
        normalized.push(clean)
      }
    }
    if (normalized.length > MAX_SHARED_ENV_ROOTS) {
      throw new Error(`最多只能配置 ${MAX_SHARED_ENV_ROOTS} 个共享环境目录`)
    }
    if (normalized.length === 0) {
      delete settings.sharedEnvRoots
    } else {
      settings.sharedEnvRoots = normalized
    }
  }

  writeSettingsObject(agentDir, settings)
  return getEnvironmentStorageConfig(agentDir, platform)
}

function detectExternalEnvsInCondaDir(
  envsDir: string,
  source: string,
  seen: Set<string>
): DetectedExternalEnvironment[] {
  if (!existsSync(envsDir)) return []
  try {
    const entries = readdirSync(envsDir, { withFileTypes: true })
    const results: DetectedExternalEnvironment[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const envPath = join(envsDir, entry.name)
      if (seen.has(envPath)) continue
      const phiMeta = readReadyPhiEnvId(envPath)
      if (phiMeta) {
        seen.add(envPath)
        results.push({
          name: entry.name,
          path: envPath,
          kind: 'phi-env',
          envId: phiMeta.envId,
          ...(phiMeta.runtimeEngine ? { runtimeEngine: phiMeta.runtimeEngine } : {}),
          source
        })
        continue
      }
      if (existsSync(join(envPath, 'conda-meta'))) {
        seen.add(envPath)
        results.push({
          name: entry.name,
          path: envPath,
          kind: 'conda',
          source
        })
        continue
      }
      if (existsSync(join(envPath, 'pyvenv.cfg'))) {
        seen.add(envPath)
        results.push({
          name: entry.name,
          path: envPath,
          kind: 'venv',
          source
        })
      }
    }
    return results
  } catch {
    return []
  }
}

export function probeLocalEnvironmentStorage(
  agentDir = getPhiAgentDir(),
  platform: NodeJS.Platform = process.platform
): EnvironmentStorageProbeResult {
  const config = getEnvironmentStorageConfig(agentDir, platform)
  const home = homedir()
  const seen = new Set<string>()
  const externalEnvironments: DetectedExternalEnvironment[] = []

  const candidateDirs: Array<{ dir: string; source: string }> = [
    ...config.sharedEnvRoots.flatMap((root) => [
      { dir: join(root, 'envs'), source: `shared:${root}` },
      { dir: root, source: `shared:${root}` }
    ]),
    { dir: join(home, 'miniforge3', 'envs'), source: 'miniforge3' },
    { dir: join(home, 'mambaforge', 'envs'), source: 'mambaforge' },
    { dir: join(home, 'miniconda3', 'envs'), source: 'miniconda3' },
    { dir: join(home, 'anaconda3', 'envs'), source: 'anaconda3' },
    { dir: join(home, 'micromamba', 'envs'), source: 'micromamba' },
    { dir: '/opt/conda/envs', source: '/opt/conda' },
    { dir: '/opt/homebrew/Caskroom/miniforge/base/envs', source: 'homebrew-miniforge' },
    { dir: '/opt/homebrew/Caskroom/miniconda/base/envs', source: 'homebrew-miniconda' }
  ]

  if (process.env.MAMBA_ROOT_PREFIX) {
    candidateDirs.unshift({
      dir: join(process.env.MAMBA_ROOT_PREFIX, 'envs'),
      source: '$MAMBA_ROOT_PREFIX'
    })
  }

  for (const { dir, source } of candidateDirs) {
    const resolvedDir = resolve(dir)
    if (resolvedDir === resolve(join(config.runtimeRoot, 'envs'))) continue
    externalEnvironments.push(...detectExternalEnvsInCondaDir(resolvedDir, source, seen))
  }

  return {
    runtimeRoot: config.runtimeRoot,
    defaultRuntimeRoot: config.defaultRuntimeRoot,
    sharedEnvRoots: config.sharedRootSummaries ?? [],
    externalEnvironments: externalEnvironments.slice(0, 64)
  }
}

export function getAllSearchableEnvRoots(agentDir = getPhiAgentDir()): string[] {
  const primary = getRuntimeRoot(agentDir)
  const shared = getSharedEnvRoots(agentDir)
  return [primary, ...shared.filter((root) => root !== primary)]
}
