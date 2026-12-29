/**
 * Source Collectors & Structured Routing Metadata Derivation for `CapabilityIndexStore`.
 *
 * Extracts static/quasi-static metadata from cached registries, custom/GitHub sources,
 * and installed wrapper/plugin/skill/MCP directories without touching credentials or
 * dynamic session enablement state.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { listTeamSources, teamSourceRegistryDir } from '../team-pack/team-source'
import { listInstalledPlugins } from '../plugins/loader'
import { readDirectSkills } from '../runtime/direct-skills'
import { listWrapperCatalog } from '../wrappers/catalog'
import { listInstalledWrapperCompositionEntries } from '../wrappers/composition/discovery'
import { extractWrapperManifestTools } from '../wrappers/composition/manifest'
import {
  VALID_WRAPPER_KINDS,
  extractIncludedToolsFromDependsOn,
  extractUseAvoidClauses,
  inferModuleFamilyAndOperation,
  inferSubworkflowStage,
  inferWrapperKind
} from '../wrappers/packages/routing-metadata'
import type {
  CapabilityIndexEntry,
  CapabilityIndexType,
  WrapperKind
} from './capability-index-store'
import { readGithubSources } from './github-source-store'
import { listActiveMcpPackages } from './mcp-store'
import { readRegistry } from './registry'
import { listActiveSkillPackages } from './store'

export {
  VALID_WRAPPER_KINDS,
  extractUseAvoidClauses,
  inferModuleFamilyAndOperation,
  inferSubworkflowStage,
  inferWrapperKind
}

export const MAX_CATALOG_ENTRIES = 8192
export const MAX_INSTALLED_WRAPPERS = 512

export const VALID_INDEX_TYPES = new Set(['plugin', 'skill', 'mcp', 'wrapper'])
export const VALID_TRUST_TIERS = new Set(['official', 'builtin', 'imported'])
export const VALID_AUTH_KINDS = new Set(['oauth', 'api-key'])
export const VALID_LOCALITIES = new Set([
  'worker_local',
  'target_bound',
  'desktop_host_bound',
  'desktop_remote_safe',
  'remote_worker_supported'
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function clampText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars)
}

export function clampStringList(
  value: unknown,
  maxItems: number,
  maxChars: number
): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    const text = clampText(item, maxChars)
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= maxItems) break
  }
  return out.length > 0 ? out : undefined
}

export function validLocality(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_LOCALITIES.has(value) ? value : undefined
}

export function validTrust(value: unknown): 'official' | 'builtin' | 'imported' | undefined {
  return typeof value === 'string' && VALID_TRUST_TIERS.has(value)
    ? (value as 'official' | 'builtin' | 'imported')
    : undefined
}

export function validAuthKind(value: unknown): 'oauth' | 'api-key' | undefined {
  return typeof value === 'string' && VALID_AUTH_KINDS.has(value)
    ? (value as 'oauth' | 'api-key')
    : undefined
}

export function deriveCompositeWrapperFields(
  id: string,
  summary: string,
  wrapperKind: WrapperKind | undefined,
  rawItem: Record<string, unknown>
): {
  stage?: string
  requiredSteps?: string[]
  optionalSteps?: string[]
  includedTools?: string[]
} {
  if (wrapperKind !== 'subworkflow' && wrapperKind !== 'workflow') return {}
  const requiredSteps = clampStringList(rawItem.requiredSteps, 48, 128)
  const optionalSteps = clampStringList(rawItem.optionalSteps, 32, 128)
  let includedTools = clampStringList(rawItem.includedTools, 32, 64)

  if (!includedTools && Array.isArray(rawItem.dependsOn)) {
    const depRecords = rawItem.dependsOn.filter(isRecord)
    includedTools = extractIncludedToolsFromDependsOn(depRecords)
  }

  const stage =
    clampText(rawItem.stage, 64) ||
    (wrapperKind === 'subworkflow'
      ? inferSubworkflowStage(id, summary, requiredSteps ?? includedTools ?? [])
      : undefined)

  return {
    ...(stage ? { stage } : {}),
    ...(requiredSteps ? { requiredSteps } : {}),
    ...(optionalSteps ? { optionalSteps } : {}),
    ...(includedTools ? { includedTools } : {})
  }
}

function readMcpSidecarAuth(
  registryDir: string | undefined,
  item: Record<string, unknown>
): { authKind?: 'oauth' | 'api-key'; authUrl?: string } {
  if (
    !registryDir ||
    !isRecord(item.manifestAsset) ||
    typeof item.manifestAsset.path !== 'string'
  ) {
    return {}
  }
  const rel = item.manifestAsset.path
  if (!/^manifests\/[a-zA-Z0-9._-]+$/.test(rel)) return {}
  try {
    const yamlText = readFileSync(join(registryDir, rel), 'utf8')
    if (/\bauth:\s*oauth\b/.test(yamlText)) {
      const urlMatch = /\burl:\s*['"]?(https:\/\/[^\s'"]+)/i.exec(yamlText)
      return { authKind: 'oauth', ...(urlMatch?.[1] ? { authUrl: urlMatch[1] } : {}) }
    }
    if (/\bauth:\s*header\b/.test(yamlText)) {
      const urlMatch = /\burl:\s*['"]?(https:\/\/[^\s'"]+)/i.exec(yamlText)
      return { authKind: 'api-key', ...(urlMatch?.[1] ? { authUrl: urlMatch[1] } : {}) }
    }
    return {}
  } catch {
    return {}
  }
}

export function parseRegistryPackagesForIndex(
  raw: unknown,
  options: {
    sourceLabel?: string
    trust?: 'official' | 'builtin' | 'imported'
    registryDir?: string
  } = {}
): {
  entries: CapabilityIndexEntry[]
  incomplete: boolean
  warnings: string[]
} {
  if (!isRecord(raw) || !Array.isArray(raw.packages)) {
    return { entries: [], incomplete: true, warnings: ['invalid registry index payload'] }
  }
  const entries: CapabilityIndexEntry[] = []
  const warnings: string[] = []
  let incomplete = false
  const defaultSource = options.sourceLabel ?? 'official_package'
  const defaultTrust = options.trust ?? 'official'

  for (const item of raw.packages) {
    if (entries.length >= MAX_CATALOG_ENTRIES) {
      incomplete = true
      warnings.push(`catalog entries capped at ${MAX_CATALOG_ENTRIES}`)
      break
    }
    if (!isRecord(item)) continue
    const typeRaw = clampText(item.type, 32)
    if (!VALID_INDEX_TYPES.has(typeRaw)) continue
    const type = typeRaw as CapabilityIndexType
    const id = clampText(item.id, 256)
    const name = clampText(item.title ?? item.name ?? id, 256) || id
    const summary = clampText(item.summary, 512)
    if (!id) continue
    if (type === 'wrapper' && (item.category === 'support' || id.startsWith('support-'))) continue

    const category = clampText(item.category, 64) || undefined
    const version = clampText(item.version, 64) || undefined
    const source =
      defaultTrust === 'official' ? clampText(item.source, 64) || defaultSource : defaultSource
    const parsedTrust = validTrust(item.trust)
    const trust =
      defaultTrust === 'official'
        ? parsedTrust === 'builtin' || parsedTrust === 'official'
          ? parsedTrust
          : defaultTrust
        : defaultTrust
    const size =
      typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
        ? Math.trunc(item.size)
        : undefined
    const tags = clampStringList(
      [
        ...(Array.isArray(item.tags) ? item.tags : []),
        ...(Array.isArray(item.keywords) ? item.keywords : [])
      ],
      32,
      128
    )
    const aliases = clampStringList(item.aliases, 32, 128)
    const tools = clampStringList(item.tools, 32, 128)
    const platforms = clampStringList(item.platforms, 16, 32)
    const executionLocality = validLocality(item.executionLocality)
    const inputs = clampStringList(item.inputs, 64, 256)
    const outputs = clampStringList(item.outputs, 64, 256)
    const attachTo = clampStringList(item.attachTo, 16, 64)
    const entryName = clampText(item.entry, 128) || undefined
    const clauses = extractUseAvoidClauses(summary)
    const useWhen = clampStringList(item.useWhen, 3, 240) ?? clauses.useWhen
    const avoidWhen = clampStringList(item.avoidWhen, 3, 240) ?? clauses.avoidWhen

    const sidecarAuth = type === 'mcp' ? readMcpSidecarAuth(options.registryDir, item) : {}
    const authKind = validAuthKind(item.authKind) ?? sidecarAuth.authKind
    const rawAuthUrl = typeof item.authUrl === 'string' ? item.authUrl : sidecarAuth.authUrl
    const authUrl =
      (authKind === 'oauth' || authKind === 'api-key') &&
      rawAuthUrl &&
      /^https:\/\//i.test(rawAuthUrl)
        ? clampText(rawAuthUrl, 256)
        : undefined
    const authRequired =
      typeof item.authRequired === 'boolean'
        ? item.authRequired
        : authKind !== undefined
          ? true
          : undefined

    const wrapperKind =
      type === 'wrapper'
        ? inferWrapperKind({ id, category, wrapperKind: item.wrapperKind })
        : undefined
    const moduleMeta =
      type === 'wrapper' ? inferModuleFamilyAndOperation(id, wrapperKind, tools) : {}
    const compositeMeta =
      type === 'wrapper' ? deriveCompositeWrapperFields(id, summary, wrapperKind, item) : {}

    const familyId =
      item.familyId && typeof item.familyId === 'string'
        ? clampText(item.familyId, 128)
        : moduleMeta.familyId
    const primaryTool =
      item.primaryTool && typeof item.primaryTool === 'string'
        ? clampText(item.primaryTool, 128)
        : moduleMeta.primaryTool
    const operation =
      item.operation && typeof item.operation === 'string'
        ? clampText(item.operation, 128)
        : moduleMeta.operation

    entries.push({
      id,
      type,
      name,
      summary,
      source,
      trust,
      installed: false,
      ...(size !== undefined ? { size } : {}),
      ...(version ? { version } : {}),
      ...(entryName ? { entry: entryName } : {}),
      ...(category ? { category } : {}),
      ...(wrapperKind ? { wrapperKind } : {}),
      ...(familyId ? { familyId } : {}),
      ...(primaryTool ? { primaryTool } : {}),
      ...(operation ? { operation } : {}),
      ...compositeMeta,
      ...(useWhen ? { useWhen } : {}),
      ...(avoidWhen ? { avoidWhen } : {}),
      ...(attachTo ? { attachTo } : {}),
      ...(platforms ? { platforms } : {}),
      ...(executionLocality ? { executionLocality } : {}),
      ...(aliases ? { aliases } : {}),
      ...(tags ? { tags } : {}),
      ...(tools ? { tools } : {}),
      ...(inputs ? { inputs } : {}),
      ...(outputs ? { outputs } : {}),
      ...(authRequired !== undefined ? { authRequired } : {}),
      ...(authKind ? { authKind } : {}),
      ...(authUrl ? { authUrl } : {})
    })
  }
  return { entries, incomplete, warnings }
}

function appendRegistryIndexFromDir(
  registryDir: string,
  sourceLabel: string,
  trust: 'official' | 'builtin' | 'imported',
  failureWarning: string,
  acc: { entries: CapabilityIndexEntry[]; incomplete: boolean; warnings: string[] }
): void {
  try {
    const raw = JSON.parse(readFileSync(join(registryDir, 'index.json'), 'utf8')) as unknown
    const res = parseRegistryPackagesForIndex(raw, { sourceLabel, trust, registryDir })
    acc.entries.push(...res.entries)
    if (res.incomplete) acc.incomplete = true
    acc.warnings.push(...res.warnings)
  } catch {
    acc.incomplete = true
    acc.warnings.push(failureWarning)
  }
}

function readLocalCustomRegistries(
  agentDir: string,
  acc: { entries: CapabilityIndexEntry[]; incomplete: boolean; warnings: string[] }
): void {
  const regFile = join(agentDir, 'state', 'registries.json')
  if (!existsSync(regFile)) return
  const parsed: unknown = JSON.parse(readFileSync(regFile, 'utf8'))
  if (!isRecord(parsed) || !Array.isArray(parsed.registries)) return
  for (const rec of parsed.registries) {
    if (!isRecord(rec) || typeof rec.path !== 'string') continue
    let trust: 'official' | 'builtin' | 'imported' = 'imported'
    try {
      trust = readRegistry(rec.path).trust
    } catch {
      trust = 'imported'
    }
    appendRegistryIndexFromDir(
      rec.path,
      rec.path,
      trust,
      `failed to read custom registry ${rec.path}`,
      acc
    )
  }
}

export function readCustomRegistryEntries(agentDir: string): {
  entries: CapabilityIndexEntry[]
  incomplete: boolean
  warnings: string[]
} {
  const acc: { entries: CapabilityIndexEntry[]; incomplete: boolean; warnings: string[] } = {
    entries: [],
    incomplete: false,
    warnings: []
  }
  try {
    readLocalCustomRegistries(agentDir, acc)
  } catch {
    acc.incomplete = true
    acc.warnings.push('failed to read registries.json')
  }
  try {
    for (const gh of readGithubSources(agentDir).sources) {
      appendRegistryIndexFromDir(
        gh.registryPath,
        `GitHub · ${gh.repo}@${gh.sha.slice(0, 7)}`,
        'imported',
        `failed to read GitHub registry ${gh.repo}`,
        acc
      )
    }
  } catch {
    acc.incomplete = true
    acc.warnings.push('failed to read github-sources.json')
  }
  try {
    for (const teamSource of listTeamSources(agentDir)) {
      const registryDir = teamSourceRegistryDir(agentDir, teamSource)
      if (!registryDir) continue
      const label = teamSource.teamName || teamSource.teamId
      appendRegistryIndexFromDir(
        registryDir,
        `Team · ${label}`,
        'imported',
        `failed to read team registry ${label}`,
        acc
      )
    }
  } catch {
    acc.incomplete = true
    acc.warnings.push('failed to read team sources')
  }
  return acc
}

function extractWrapperManifestIoPorts(rawManifest: Record<string, unknown>): {
  inputs?: string[]
  outputs?: string[]
} {
  let inputs = clampStringList(rawManifest.inputs, 64, 256)
  if (!inputs && isRecord(rawManifest.params)) {
    const paramEntries = Object.entries(rawManifest.params)
      .filter(([, val]) => isRecord(val) && val.kind === 'input')
      .sort(([, a], [, b]) => {
        const reqA = isRecord(a) && a.required === true ? 1 : 0
        const reqB = isRecord(b) && b.required === true ? 1 : 0
        return reqB - reqA
      })
      .map(([key, val]) => {
        const assetKind = isRecord(val) ? clampText(val.assetKind, 64) : ''
        return assetKind ? `${key} (${assetKind})` : key
      })
    inputs = clampStringList(paramEntries, 64, 256)
  }

  let outputs = clampStringList(rawManifest.outputs, 64, 256)
  if (!outputs && isRecord(rawManifest.outputs)) {
    const outputEntries = Object.entries(rawManifest.outputs)
      .sort(([, a], [, b]) => {
        const primA = isRecord(a) && a.primary === true ? 1 : 0
        const primB = isRecord(b) && b.primary === true ? 1 : 0
        return primB - primA
      })
      .map(([key, val]) => {
        const outPath = isRecord(val) ? clampText(val.path, 96) : ''
        return outPath ? `${key} (${outPath})` : key
      })
    outputs = clampStringList(outputEntries, 64, 256)
  }

  return {
    ...(inputs ? { inputs } : {}),
    ...(outputs ? { outputs } : {})
  }
}

function collectLocalCatalogWrapperEntries(
  agentDir: string,
  byId: Map<string, CapabilityIndexEntry>
): boolean {
  try {
    for (const wrapper of listWrapperCatalog(agentDir)) {
      const manifest = wrapper.manifest
      if (!manifest?.id) continue
      if (manifest.registryStatus === 'retired' || manifest.registryStatus === 'blocked') continue
      const id = clampText(manifest.id, 256)
      if (!id || byId.has(id)) continue
      const rawManifest = manifest as unknown as Record<string, unknown>
      const name = clampText(manifest.name || id, 256) || id
      const tags = manifest.shortId ? clampStringList([manifest.shortId], 32, 256) : undefined
      const platforms = clampStringList(rawManifest.platforms, 16, 32)
      const { inputs, outputs } = extractWrapperManifestIoPorts(rawManifest)
      const version = clampText(rawManifest.version, 64) || undefined
      const executionLocality = validLocality(rawManifest.executionLocality)
      const wrapperKind = inferWrapperKind({
        id,
        category: typeof rawManifest.category === 'string' ? rawManifest.category : undefined,
        wrapperKind: rawManifest.wrapperKind
      })
      const moduleMeta = inferModuleFamilyAndOperation(id, wrapperKind)
      byId.set(id, {
        id,
        type: 'wrapper',
        name,
        summary: clampText(manifest.summary || '', 512),
        source: 'local_custom',
        installed: true,
        entry: id,
        ...(version ? { version } : {}),
        ...(wrapperKind ? { wrapperKind } : {}),
        ...(moduleMeta.familyId ? { familyId: moduleMeta.familyId } : {}),
        ...(moduleMeta.primaryTool ? { primaryTool: moduleMeta.primaryTool } : {}),
        ...(moduleMeta.operation ? { operation: moduleMeta.operation } : {}),
        ...(platforms ? { platforms } : {}),
        ...(executionLocality ? { executionLocality } : {}),
        ...(tags ? { tags } : {}),
        ...(inputs ? { inputs } : {}),
        ...(outputs ? { outputs } : {})
      })
    }
    return false
  } catch {
    return true
  }
}

export function collectInstalledWrapperEntries(
  agentDir: string,
  cwd?: string,
  options: { projectOnly?: boolean } = {}
): { entries: CapabilityIndexEntry[]; incomplete: boolean } {
  if (options.projectOnly && (!cwd || !existsSync(join(cwd, '.phi', 'wrappers')))) {
    return { entries: [], incomplete: false }
  }
  const byId = new Map<string, CapabilityIndexEntry>()
  let failed = false
  try {
    const compositionEntries =
      options.projectOnly && cwd
        ? listInstalledWrapperCompositionEntries({ sourceRoot: join(cwd, '.phi', 'wrappers') })
        : listInstalledWrapperCompositionEntries({
            agentDir,
            ...(cwd ? { projectDir: cwd } : {})
          })
    for (const entry of compositionEntries) {
      const manifest = entry.manifest
      if (!manifest?.id) continue
      const id = clampText(manifest.id, 256)
      if (!id) continue
      const rawManifest = manifest as unknown as Record<string, unknown>
      const name = clampText(manifest.name || id, 256) || id
      const packageId = entry.packageId ? clampText(entry.packageId, 256) : undefined
      const tags = clampStringList([entry.toolFamily, entry.packageId], 32, 256)
      const tools = clampStringList(
        extractWrapperManifestTools(manifest, entry.toolFamily, {
          wrapperDir: entry.wrapperDir,
          componentDir: entry.componentDir
        }),
        32,
        64
      )
      const platforms = clampStringList(rawManifest.platforms, 16, 32)
      const { inputs, outputs } = extractWrapperManifestIoPorts(rawManifest)
      const version = clampText(rawManifest.version, 64) || undefined
      const executionLocality = validLocality(rawManifest.executionLocality)
      const wrapperKind = inferWrapperKind({
        id: packageId ?? id,
        category: typeof rawManifest.category === 'string' ? rawManifest.category : undefined,
        wrapperKind: rawManifest.wrapperKind
      })
      const moduleMeta = inferModuleFamilyAndOperation(packageId ?? id, wrapperKind, tools)
      byId.set(id, {
        id,
        type: 'wrapper',
        name,
        summary: clampText(manifest.summary || '', 512),
        source: packageId ? 'official_package' : 'local_custom',
        installed: true,
        entry: id,
        ...(packageId ? { packageId } : {}),
        ...(version ? { version } : {}),
        ...(wrapperKind ? { wrapperKind } : {}),
        ...(moduleMeta.familyId ? { familyId: moduleMeta.familyId } : {}),
        ...(moduleMeta.primaryTool ? { primaryTool: moduleMeta.primaryTool } : {}),
        ...(moduleMeta.operation ? { operation: moduleMeta.operation } : {}),
        ...(platforms ? { platforms } : {}),
        ...(executionLocality ? { executionLocality } : {}),
        ...(tags ? { tags } : {}),
        ...(tools ? { tools } : {}),
        ...(inputs ? { inputs } : {}),
        ...(outputs ? { outputs } : {})
      })
    }
  } catch {
    failed = true
  }

  if (!options.projectOnly) {
    if (collectLocalCatalogWrapperEntries(agentDir, byId)) failed = true
  }

  const all = [...byId.values()]
  return {
    entries: all.slice(0, MAX_INSTALLED_WRAPPERS),
    incomplete: failed || all.length > MAX_INSTALLED_WRAPPERS
  }
}

export function collectInstalledPluginEntries(
  agentDir: string,
  cwd?: string,
  options: { projectOnly?: boolean } = {}
): { entries: CapabilityIndexEntry[]; incomplete: boolean } {
  // Plugins are installed exclusively in the global agentDir registry, never project-local.
  if (options.projectOnly) {
    return { entries: [], incomplete: false }
  }
  try {
    return {
      entries: listInstalledPlugins({ agentDir, ...(cwd ? { projectDir: cwd } : {}) }).map(
        (plugin) => {
          const id = clampText(plugin.id, 256)
          const name = clampText(plugin.manifest.title || id, 256) || id
          const summary = clampText(plugin.manifest.summary || '', 512)
          const primaryAgent = plugin.agents[0]?.name
          return {
            id,
            type: 'plugin' as const,
            name,
            summary,
            source: 'installed_plugin',
            installed: true,
            ...(plugin.version ? { version: clampText(plugin.version, 64) } : {}),
            ...(primaryAgent ? { entry: clampText(primaryAgent, 128) } : {})
          }
        }
      ),
      incomplete: false
    }
  } catch {
    return { entries: [], incomplete: true }
  }
}

function collectSkillFilesInDir(rootDir: string): string[] {
  if (!existsSync(rootDir)) return []
  const files: string[] = []
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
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

function scanSkillRootDir(
  rootDir: string,
  source: 'project' | 'user',
  seenSkills: Set<string>,
  out: CapabilityIndexEntry[]
): boolean {
  try {
    for (const skill of readDirectSkills(collectSkillFilesInDir(rootDir))) {
      const dedupKey = `${source}:${skill.name}`
      if (skill.hide || seenSkills.has(dedupKey)) continue
      seenSkills.add(dedupKey)
      const summary = clampText(skill.description, 512)
      out.push({
        id: skill.name,
        type: 'skill',
        name: skill.name,
        summary,
        source,
        installed: true,
        ...extractUseAvoidClauses(summary)
      })
    }
    return false
  } catch {
    return true
  }
}

export function collectInstalledSkillAndMcpEntries(
  agentDir: string,
  cwd?: string,
  options: { projectOnly?: boolean } = {}
): { entries: CapabilityIndexEntry[]; incomplete: boolean } {
  const out: CapabilityIndexEntry[] = []
  const seenSkills = new Set<string>()
  let incomplete = false

  if (cwd) {
    incomplete =
      scanSkillRootDir(join(cwd, '.phi', 'skills'), 'project', seenSkills, out) || incomplete
    incomplete =
      scanSkillRootDir(join(cwd, '.pi', 'skills'), 'project', seenSkills, out) || incomplete
    incomplete =
      scanSkillRootDir(join(cwd, '.omp', 'skills'), 'project', seenSkills, out) || incomplete
  }
  if (options.projectOnly) return { entries: out, incomplete }
  incomplete = scanSkillRootDir(join(agentDir, 'skills'), 'user', seenSkills, out) || incomplete

  try {
    for (const pkg of listActiveSkillPackages(agentDir)) {
      const dedupKey = `official_package:${pkg.id}`
      if (seenSkills.has(dedupKey)) continue
      seenSkills.add(dedupKey)
      const nested = join(pkg.dir, 'SKILL.md')
      const skills = existsSync(nested) ? readDirectSkills([nested]) : []
      const summary = clampText(skills[0]?.description ?? '', 512)
      out.push({
        id: pkg.id,
        type: 'skill',
        name: pkg.id,
        summary,
        source: 'official_package',
        version: pkg.version,
        installed: true,
        ...extractUseAvoidClauses(summary)
      })
    }
  } catch {
    incomplete = true
  }

  try {
    for (const pkg of listActiveMcpPackages(agentDir)) {
      out.push({
        id: pkg.id,
        type: 'mcp',
        name: pkg.id,
        summary: '',
        source: 'official_package',
        version: pkg.version,
        installed: true
      })
    }
  } catch {
    incomplete = true
  }

  return { entries: out, incomplete }
}
