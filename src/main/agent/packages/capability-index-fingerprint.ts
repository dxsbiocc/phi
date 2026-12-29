import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { getPhiAgentDir } from '../runtime-paths'
import { listTeamSources, teamSourceRegistryDir } from '../team-pack/team-source'
import { readGithubSources } from './github-source-store'
import { officialConnectorRegistryDirectory } from './official-connector-cache'
import { officialWebsiteRegistryDirectory } from './official-website-cache'

export const CAPABILITY_INDEX_SCHEMA_VERSION = 3

const GENERATION_HASH_RE = /^[a-f0-9]{64}$/

const CHILD_MANIFEST_PROBE_FILES = [
  'SKILL.md',
  'phi-package.yaml',
  'wrapper.yaml',
  'index.json',
  'package.json'
] as const

const MAX_DIR_FINGERPRINT_DEPTH = 3

const pointerGenCache = new Map<string, { mtimeMs: number; size: number; generation: string }>()

const customRegistryPathsCache = new Map<
  string,
  { regFileFp: string; ghFileFp: string; teamDirFp: string; paths: string[] }
>()

interface CachedDirFingerprintEntry {
  readonly ino: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly files: readonly string[]
  readonly subdirs: readonly string[]
}

const dirFingerprintCache = new Map<string, CachedDirFingerprintEntry>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function clearFingerprintCaches(agentDir?: string): void {
  if (!agentDir) {
    pointerGenCache.clear()
    customRegistryPathsCache.clear()
    dirFingerprintCache.clear()
    return
  }
  const resolved = resolve(agentDir)
  customRegistryPathsCache.delete(resolved)
  for (const key of [...pointerGenCache.keys()]) {
    if (key.startsWith(resolved)) pointerGenCache.delete(key)
  }
  for (const key of [...dirFingerprintCache.keys()]) {
    if (key.startsWith(resolved)) dirFingerprintCache.delete(key)
  }
}

export function readRegistryPointerGeneration(cacheRoot: string): string {
  const pointerPath = join(cacheRoot, 'current.json')
  try {
    const st = lstatSync(pointerPath)
    if (!st.isFile()) {
      pointerGenCache.delete(pointerPath)
      return ''
    }
    const mtimeMs = Math.trunc(st.mtimeMs)
    const cached = pointerGenCache.get(pointerPath)
    if (cached && cached.mtimeMs === mtimeMs && cached.size === st.size) {
      return cached.generation
    }
    const raw = readFileSync(pointerPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const generation =
      isRecord(parsed) &&
      typeof parsed.generation === 'string' &&
      GENERATION_HASH_RE.test(parsed.generation)
        ? parsed.generation
        : ''
    pointerGenCache.set(pointerPath, { mtimeMs, size: st.size, generation })
    return generation
  } catch {
    pointerGenCache.delete(pointerPath)
    return ''
  }
}

export function hasDiskOfficialCapabilityCatalog(agentDir = getPhiAgentDir()): boolean {
  const resolved = resolve(agentDir)
  try {
    if (readRegistryPointerGeneration(officialWebsiteRegistryDirectory(resolved))) return true
  } catch {
    // ignore
  }
  try {
    if (readRegistryPointerGeneration(officialConnectorRegistryDirectory(resolved))) return true
  } catch {
    // ignore
  }
  return false
}

function statFileFingerprint(filePath: string): string {
  try {
    const st = lstatSync(filePath)
    return st.isFile() ? `${Math.trunc(st.mtimeMs)}:${st.size}` : ''
  } catch {
    return ''
  }
}

function probeChildDirectorySig(dirPath: string, subName: string, depth: number): string {
  const childPath = join(dirPath, subName)
  try {
    const childStat = lstatSync(childPath)
    if (!childStat.isDirectory()) {
      return `${subName}:f:${Math.trunc(childStat.mtimeMs)}:${childStat.size}`
    }
    if (depth + 1 < MAX_DIR_FINGERPRINT_DEPTH) {
      const nestedSig = statDirFingerprint(childPath, depth + 1)
      return `${subName}:d:${Math.trunc(childStat.mtimeMs)}${nestedSig ? `|sub=${nestedSig}` : ''}`
    }
    let manifestSig = ''
    for (const fname of CHILD_MANIFEST_PROBE_FILES) {
      const sig = statFileFingerprint(join(childPath, fname))
      if (sig) manifestSig += `|${fname}=${sig}`
    }
    return `${subName}:d:${Math.trunc(childStat.mtimeMs)}${manifestSig}`
  } catch {
    return `${subName}:?`
  }
}

function statDirFingerprint(dirPath: string, depth = 0): string {
  const cacheKey = `${dirPath}#${depth}`
  try {
    const st = lstatSync(dirPath)
    if (!st.isDirectory()) {
      dirFingerprintCache.delete(cacheKey)
      return ''
    }
    const mtimeMs = Math.trunc(st.mtimeMs)
    const ctimeMs = Math.trunc(st.ctimeMs)
    const cached = dirFingerprintCache.get(cacheKey)
    if (
      cached &&
      cached.ino === st.ino &&
      cached.mtimeMs === mtimeMs &&
      cached.ctimeMs === ctimeMs
    ) {
      const fileParts = cached.files.map((fileName) => {
        const sig = statFileFingerprint(join(dirPath, fileName))
        return sig ? `${fileName}:f:${sig}` : `${fileName}:?`
      })
      const directSig = `${mtimeMs}[${fileParts.join(',')}]`
      if (cached.subdirs.length === 0) return directSig
      const subParts = cached.subdirs.map((subName) =>
        probeChildDirectorySig(dirPath, subName, depth)
      )
      return `${directSig}{${subParts.join(',')}}`
    }

    const files: string[] = []
    const fileParts: string[] = []
    const subdirs: string[] = []
    const subParts: string[] = []
    const rawEntries = readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.name !== '.git' && entry.name !== 'node_modules')
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of rawEntries) {
      const childPath = join(dirPath, entry.name)
      try {
        const childStat = lstatSync(childPath)
        if (!childStat.isDirectory()) {
          files.push(entry.name)
          fileParts.push(`${entry.name}:f:${Math.trunc(childStat.mtimeMs)}:${childStat.size}`)
        } else {
          subdirs.push(entry.name)
          subParts.push(probeChildDirectorySig(dirPath, entry.name, depth))
        }
      } catch {
        files.push(entry.name)
        fileParts.push(`${entry.name}:?`)
      }
    }
    const directSig = `${mtimeMs}[${fileParts.join(',')}]`
    if (dirFingerprintCache.size > 2048) dirFingerprintCache.clear()
    dirFingerprintCache.set(cacheKey, {
      ino: st.ino,
      mtimeMs,
      ctimeMs,
      files,
      subdirs
    })
    return subdirs.length === 0 ? directSig : `${directSig}{${subParts.join(',')}}`
  } catch {
    dirFingerprintCache.delete(cacheKey)
    return ''
  }
}

function readRegistriesJsonPaths(regFile: string): string[] {
  const out: string[] = []
  try {
    const parsed: unknown = JSON.parse(readFileSync(regFile, 'utf8'))
    if (!isRecord(parsed) || !Array.isArray(parsed.registries)) return out
    for (const rec of parsed.registries) {
      if (isRecord(rec) && typeof rec.path === 'string') out.push(rec.path)
    }
  } catch {
    // ignore
  }
  return out
}

function readCustomRegistryPaths(
  agentDir: string,
  regFile: string,
  flags: { regFileFp: string; ghFileFp: string; teamDirFp: string }
): string[] {
  const paths: string[] = flags.regFileFp ? readRegistriesJsonPaths(regFile) : []
  if (flags.ghFileFp) {
    try {
      for (const gh of readGithubSources(agentDir).sources) paths.push(gh.registryPath)
    } catch {
      // ignore
    }
  }
  if (flags.teamDirFp) {
    try {
      const teamDirs = listTeamSources(agentDir)
        .map((teamSource) => teamSourceRegistryDir(agentDir, teamSource))
        .filter((dir): dir is string => Boolean(dir))
      paths.push(...teamDirs)
    } catch {
      // ignore
    }
  }
  return paths
}

function collectCustomRegistryFingerprints(agentDir: string): string {
  const regFile = join(agentDir, 'state', 'registries.json')
  const ghFile = join(agentDir, 'state', 'github-sources.json')
  const teamStateDir = join(agentDir, 'team-pack', 'state')
  const regFileFp = statFileFingerprint(regFile)
  const ghFileFp = statFileFingerprint(ghFile)
  const teamDirFp = statDirFingerprint(teamStateDir, MAX_DIR_FINGERPRINT_DEPTH - 1)
  const cached = customRegistryPathsCache.get(agentDir)
  let paths: string[]
  if (
    cached &&
    cached.regFileFp === regFileFp &&
    cached.ghFileFp === ghFileFp &&
    cached.teamDirFp === teamDirFp
  ) {
    paths = cached.paths
  } else {
    paths = readCustomRegistryPaths(agentDir, regFile, { regFileFp, ghFileFp, teamDirFp })
    customRegistryPathsCache.set(agentDir, { regFileFp, ghFileFp, teamDirFp, paths })
  }
  if (paths.length === 0) return teamDirFp ? `team:${teamDirFp}` : ''
  return [
    ...(teamDirFp ? [`team:${teamDirFp}`] : []),
    ...paths.map((p) => `${p}=${statFileFingerprint(join(p, 'index.json'))}`).sort()
  ].join(',')
}

export function computeCatalogSourceFingerprint(agentDir: string): string {
  const resolved = resolve(agentDir)
  const parts: string[] = [`v:${CAPABILITY_INDEX_SCHEMA_VERSION}`]
  try {
    parts.push(`web:${readRegistryPointerGeneration(officialWebsiteRegistryDirectory(resolved))}`)
  } catch {
    parts.push('web:')
  }
  try {
    parts.push(
      `conn:${readRegistryPointerGeneration(officialConnectorRegistryDirectory(resolved))}`
    )
  } catch {
    parts.push('conn:')
  }
  parts.push(`reg:${statFileFingerprint(join(resolved, 'state', 'registries.json'))}`)
  parts.push(`gh:${statFileFingerprint(join(resolved, 'state', 'github-sources.json'))}`)
  parts.push(`custom:${collectCustomRegistryFingerprints(resolved)}`)
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)
}

export function computeGlobalSourceFingerprint(
  agentDir: string,
  precomputedCatalogFingerprint?: string
): string {
  const resolved = resolve(agentDir)
  const parts: string[] = [
    `cat:${precomputedCatalogFingerprint ?? computeCatalogSourceFingerprint(resolved)}`
  ]
  // Authoritative registry files are atomically replaced whenever packaged wrappers,
  // plugins, skills, or MCP packages change — avoiding O(1000s) recursive lstatSync
  // walks across `wrappers/tree/modules/**` and `packages/plugin/**` on every turn.
  parts.push(`wtree:${statFileFingerprint(join(resolved, 'wrappers', 'tree.json'))}`)
  parts.push(`wcustom:${statDirFingerprint(join(resolved, 'wrappers', 'custom'))}`)
  parts.push(
    `pkgs:${[
      statFileFingerprint(join(resolved, 'packages', 'plugins.json')),
      statFileFingerprint(join(resolved, 'packages', 'skills.json')),
      statFileFingerprint(join(resolved, 'packages', 'mcp-packages.json'))
    ].join(',')}`
  )
  // Intentionally exclude mcp.json (enable/disable state is dynamic per §3.4 and must not rewrite index.json).
  for (const sub of ['plugins', 'skills']) {
    parts.push(`${sub}:${statDirFingerprint(join(resolved, sub))}`)
  }
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)
}

export function computeCwdSourceFingerprint(cwd: string): string {
  const resolved = resolve(cwd)
  return [
    statDirFingerprint(join(resolved, '.phi', 'wrappers')),
    statDirFingerprint(join(resolved, '.phi', 'plugins')),
    statDirFingerprint(join(resolved, '.phi', 'skills')),
    statDirFingerprint(join(resolved, '.pi', 'skills')),
    statDirFingerprint(join(resolved, '.omp', 'skills'))
  ].join('|')
}
