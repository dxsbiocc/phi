import { existsSync, readdirSync, type Dirent } from 'node:fs'
import { join } from 'node:path'

import { isRecord } from '../../../shared/guards'
import { isEnabled } from '../enablement'
import { isInjectedMcpServer, readDisabledMcpServerNames } from '../mcp-connectors'
import { readMcpConfig } from '../mcp/package-config'
import { readDirectSkills } from '../runtime/direct-skills'
import { listWrapperCompositionCatalog } from '../wrappers/composition/discovery'
import { extractWrapperManifestTools } from '../wrappers/composition/manifest'
import type { LocalInstalledCapability } from './capability-service-types'
import type { PackageType } from './manifest'

const PROJECT_SKILL_SUBDIRS = [
  ['.phi', 'skills'],
  ['.pi', 'skills'],
  ['.omp', 'skills']
] as const

const silentLogger = { info: (): void => undefined, warn: (): void => undefined }

export interface ListLocalInstalledCapabilitiesOptions {
  agentDir: string
  cwd?: string
  type?: PackageType
}

/**
 * Read-only, fault-tolerant enumeration of locally installed or custom capabilities
 * (project/user skills, cached wrapper catalog, and configured MCP servers).
 */
export function listLocalInstalledCapabilities(
  options: ListLocalInstalledCapabilitiesOptions
): LocalInstalledCapability[] {
  const results: LocalInstalledCapability[] = []
  const { agentDir, cwd, type } = options

  if (!type || type === 'skill') {
    collectLocalSkills(agentDir, cwd, results)
  }
  if (!type || type === 'wrapper') {
    collectLocalWrappers(agentDir, cwd, results)
  }
  if (!type || type === 'mcp') {
    collectLocalMcps(agentDir, results)
  }

  return results
}

function listSkillFilesInRoot(rootDir: string): string[] {
  if (!existsSync(rootDir)) return []
  let entries: Dirent[]
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      const nested = join(full, 'SKILL.md')
      if (existsSync(nested)) files.push(nested)
    } else if (entry.isFile() && entry.name === 'SKILL.md') {
      files.push(full)
    }
  }
  return files
}

function isLocalSkillEnabled(
  id: string,
  source: 'project' | 'user',
  agentDir: string,
  cwd?: string
): boolean {
  try {
    return isEnabled(
      { key: `skill:${id}`, source },
      { agentDir, ...(cwd ? { projectDir: cwd } : {}), logger: silentLogger }
    )
  } catch {
    return true
  }
}

function collectSkillsFromRoot(
  rootDir: string,
  source: 'project' | 'user',
  precedence: number,
  agentDir: string,
  cwd: string | undefined,
  out: LocalInstalledCapability[]
): void {
  try {
    const files = listSkillFilesInRoot(rootDir)
    if (files.length === 0) return
    for (const skill of readDirectSkills(files)) {
      if (skill.hide) continue
      out.push({
        type: 'skill',
        id: skill.name,
        title: skill.name,
        summary: skill.description.trim(),
        enabled: isLocalSkillEnabled(skill.name, source, agentDir, cwd),
        source,
        precedence
      })
    }
  } catch {
    // Fault-tolerant per root: never fail search because one local skill directory is unreadable.
  }
}

function collectLocalSkills(
  agentDir: string,
  cwd: string | undefined,
  out: LocalInstalledCapability[]
): void {
  if (cwd) {
    for (const parts of PROJECT_SKILL_SUBDIRS) {
      collectSkillsFromRoot(join(cwd, ...parts), 'project', 30, agentDir, cwd, out)
    }
  }
  collectSkillsFromRoot(join(agentDir, 'skills'), 'user', 20, agentDir, cwd, out)
}

function collectLocalWrappers(
  agentDir: string,
  cwd: string | undefined,
  out: LocalInstalledCapability[]
): void {
  try {
    const entries = listWrapperCompositionCatalog({
      agentDir,
      ...(cwd ? { projectDir: cwd } : {})
    })
    for (const entry of entries) {
      const tools = extractWrapperManifestTools(entry.manifest, entry.toolFamily, {
        wrapperDir: entry.wrapperDir,
        componentDir: entry.componentDir
      })
      const aliases = [
        ...(entry.packageId ? [entry.packageId] : []),
        ...(entry.toolFamily && entry.toolFamily !== entry.packageId ? [entry.toolFamily] : [])
      ]
      out.push({
        type: 'wrapper',
        id: entry.manifest.id,
        title: entry.manifest.name,
        summary: entry.manifest.summary,
        enabled: true,
        source: 'local',
        ...(entry.packageId ? { packageId: entry.packageId } : {}),
        ...(aliases.length > 0 ? { aliases } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        precedence: 20
      })
    }
  } catch {
    // Fault-tolerant: unreadable wrapper catalog must not block search.
  }
}

function mcpServerSummary(cfg: Record<string, unknown>): string {
  if (typeof cfg.description === 'string' && cfg.description.trim()) {
    return cfg.description.trim()
  }
  if (typeof cfg.url === 'string' && cfg.url.trim()) {
    return `HTTP MCP server (${cfg.url.trim()})`
  }
  if (typeof cfg.command === 'string' && cfg.command.trim()) {
    return `Stdio MCP server (${cfg.command.trim()})`
  }
  return 'Configured local MCP server'
}

function collectLocalMcps(agentDir: string, out: LocalInstalledCapability[]): void {
  try {
    const config = readMcpConfig(agentDir)
    const servers = config.mcpServers
    if (!isRecord(servers)) return
    const disabled = new Set(readDisabledMcpServerNames(agentDir))
    for (const [name, raw] of Object.entries(servers)) {
      if (!isRecord(raw)) continue
      const hasExplicitDescription =
        typeof raw.description === 'string' && raw.description.trim().length > 0
      out.push({
        type: 'mcp',
        id: name,
        title: name,
        summary: mcpServerSummary(raw),
        ...(hasExplicitDescription ? {} : { fallbackSummary: true }),
        enabled: isInjectedMcpServer(name, raw, disabled.has(name)),
        source: 'local',
        precedence: 20
      })
    }
  } catch {
    // Fault-tolerant: malformed mcp.json must not block search.
  }
}

/** Deduplicates local capabilities by `(type, id)`, keeping the highest precedence (first wins on tie). */
export function deduplicateLocalCapabilities(
  entries: readonly LocalInstalledCapability[],
  type?: PackageType
): Map<string, LocalInstalledCapability> {
  const deduped = new Map<string, LocalInstalledCapability>()
  for (const entry of entries) {
    if (type && type !== entry.type) continue
    const key = `${entry.type}:${entry.id}`
    const prior = deduped.get(key)
    if (!prior || (entry.precedence ?? 0) > (prior.precedence ?? 0)) {
      deduped.set(key, entry)
    }
  }
  return deduped
}

export function fnv1aUpdate(hash: number, value: string): number {
  let h = hash
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h
}

export function localCapabilitiesFingerprint(entries: readonly LocalInstalledCapability[]): string {
  let hash = 0x811c9dc5
  hash = fnv1aUpdate(hash, `${entries.length}`)
  for (const entry of entries) {
    hash = fnv1aUpdate(
      hash,
      `\0${entry.type}:${entry.id}\x1f${entry.packageId ?? ''}\x1f${entry.fallbackSummary ? '1' : '0'}\x1f${entry.title}\x1f${entry.summary}\x1f${entry.enabled ? '1' : '0'}\x1f${entry.source ?? ''}\x1f${entry.precedence ?? 0}\x1f${entry.category ?? ''}\x1f${entry.domain ?? ''}\x1f${(entry.keywords ?? []).join(',')}\x1f${(entry.aliases ?? []).join(',')}\x1f${(entry.tools ?? []).join(',')}\x1f${(entry.tags ?? []).join(',')}`
    )
  }
  return `${entries.length}:${(hash >>> 0).toString(16)}`
}
