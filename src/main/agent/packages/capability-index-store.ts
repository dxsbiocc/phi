import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'

import { listInstalledPlugins } from '../plugins/loader'
import { getPhiAgentDir } from '../runtime-paths'
import { listWrapperCatalog } from '../wrappers/catalog'
import { listWrapperCompositionCatalog } from '../wrappers/composition/discovery'
import { extractWrapperManifestTools } from '../wrappers/composition/manifest'
import { officialConnectorRegistryDirectory } from './official-connector-cache'
import { officialWebsiteRegistryDirectory } from './official-website-cache'

export const CAPABILITY_INDEX_SCHEMA_VERSION = 1

const GENERATION_HASH_RE = /^[a-f0-9]{64}$/
const MAX_INDEX_FILE_BYTES = 8 * 1024 * 1024
const MAX_METADATA_FILE_BYTES = 64 * 1024
const MAX_CATALOG_ENTRIES = 8192
const MAX_INSTALLED_WRAPPERS = 512

const VALID_INDEX_TYPES = new Set(['plugin', 'skill', 'mcp', 'wrapper'])
const VALID_WRAPPER_KINDS = new Set(['module', 'subworkflow', 'workflow'])
const VALID_LOCALITIES = new Set([
  'worker_local',
  'target_bound',
  'desktop_host_bound',
  'desktop_remote_safe',
  'remote_worker_supported'
])

/**
 * Multi-token tool families that must not be split at the first hyphen when
 * deriving `familyId` / `primaryTool` from module IDs (v6 §4.2).
 */
const COMPOUND_TOOL_FAMILIES = [
  'cellranger-arc',
  'cellranger-multi',
  'cellranger-atac',
  'gatk4-spark',
  'picard-tools',
  'bedtools-genomecov',
  'ucsc-bedgraphtobigwig',
  'ucsc-wigtobigwig',
  'ucsc-bedtobigbed',
  'r-seurat',
  'r-deseq2',
  'r-edger'
] as const

export type CapabilityIndexType = 'plugin' | 'skill' | 'mcp' | 'wrapper'
export type WrapperKind = 'module' | 'subworkflow' | 'workflow'

/**
 * Static / quasi-static lightweight capability metadata stored in
 * `<agentDir>/cache/capabilities/index.json`.
 *
 * By contract (v6 §3.3):
 * - NEVER stores API keys, tokens, or auth credentials.
 * - NEVER stores volatile session state (`enabled`, `connected`, `authenticated`, `active`).
 */
export interface CapabilityIndexEntry {
  readonly id: string
  readonly type: CapabilityIndexType
  readonly name: string
  readonly summary: string
  readonly source: string
  readonly version?: string
  readonly installed?: boolean
  readonly entry?: string
  readonly packageId?: string
  readonly category?: string
  readonly wrapperKind?: WrapperKind
  readonly familyId?: string
  readonly primaryTool?: string
  readonly operation?: string
  readonly attachTo?: readonly string[]
  readonly platforms?: readonly string[]
  readonly executionLocality?: string
  readonly aliases?: readonly string[]
  readonly tags?: readonly string[]
  readonly tools?: readonly string[]
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
  readonly authRequired?: boolean
}

export interface CapabilityIndexCounts {
  readonly total: number
  readonly plugin: number
  readonly skill: number
  readonly mcp: number
  readonly wrapper: number
  readonly workflow: number
  readonly subworkflow: number
  readonly module: number
}

export interface CapabilityIndexMetadata {
  readonly schemaVersion: number
  readonly indexGeneration: string
  readonly builtAt: string
  readonly status: 'complete' | 'incomplete'
  readonly sourceFingerprint: string
  readonly counts: CapabilityIndexCounts
  readonly warnings?: readonly string[]
}

export interface CapabilityIndexFile {
  readonly schemaVersion: number
  readonly indexGeneration: string
  readonly entries: readonly CapabilityIndexEntry[]
}

export interface CapabilityIndexSnapshot {
  readonly metadata: CapabilityIndexMetadata
  readonly entries: readonly CapabilityIndexEntry[]
  readonly fromMemoryCache: boolean
  readonly fromDiskCache: boolean
}

interface MemoryCacheBucket {
  readonly sourceFingerprint: string
  readonly metadata: CapabilityIndexMetadata
  readonly entries: readonly CapabilityIndexEntry[]
}

const memoryCache = new Map<string, MemoryCacheBucket>()

export function capabilityIndexDirectory(agentDir = getPhiAgentDir()): string {
  return join(resolve(agentDir), 'cache', 'capabilities')
}

export function capabilityIndexEntryKey(
  entry: Pick<CapabilityIndexEntry, 'type' | 'id' | 'source' | 'installed'>
): string {
  // Installed local entries and official catalog entries with the same type+id
  // are distinguished only when keeping both; canonical key is type:id:scope.
  return `${entry.type}:${entry.id}:${entry.installed ? 'installed' : 'catalog'}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars)
}

function clampStringList(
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

function validLocality(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_LOCALITIES.has(value) ? value : undefined
}

/**
 * Derive wrapper granularity (`module | subworkflow | workflow`) strictly from
 * explicit metadata, registry category, or canonical ID prefix (v6 §3.1).
 */
export function inferWrapperKind(input: {
  id: string
  category?: string
  wrapperKind?: unknown
}): WrapperKind | undefined {
  if (typeof input.wrapperKind === 'string' && VALID_WRAPPER_KINDS.has(input.wrapperKind)) {
    return input.wrapperKind as WrapperKind
  }
  const cat = input.category?.trim().toLowerCase()
  if (cat === 'modules' || cat === 'module') return 'module'
  if (cat === 'subworkflows' || cat === 'subworkflow') return 'subworkflow'
  if (cat === 'workflows' || cat === 'workflow') return 'workflow'

  const lowerId = input.id.trim().toLowerCase()
  if (/^(?:module[-_]|(?:[^/]+\/)?modules\/)/.test(lowerId)) return 'module'
  if (/^(?:subworkflow[-_]|(?:[^/]+\/)?subworkflows\/)/.test(lowerId)) return 'subworkflow'
  if (/^(?:workflow[-_]|(?:[^/]+\/)?workflows\/)/.test(lowerId)) return 'workflow'
  return undefined
}

/**
 * Derive `familyId`, `primaryTool`, and optional `operation` for a module
 * wrapper without truncating meaningful suffixes (`bowtie2`, `cellranger-arc`).
 */
export function inferModuleFamilyAndOperation(
  id: string,
  wrapperKind: WrapperKind | undefined,
  tools?: readonly string[]
): { familyId?: string; primaryTool?: string; operation?: string } {
  if (wrapperKind !== 'module') return {}
  const body = id
    .trim()
    .toLowerCase()
    .replace(/^(?:(?:[^/]+\/)?modules\/|module-nf-core-|module-local-|module-)/, '')
  if (!body) return {}

  // Check declared compound tool families first so e.g. `cellranger-arc-mkfastq`
  // keeps `cellranger-arc` intact rather than splitting into `cellranger`.
  for (const compound of COMPOUND_TOOL_FAMILIES) {
    if (body === compound) {
      return { familyId: compound, primaryTool: compound }
    }
    if (body.startsWith(`${compound}-`)) {
      const op = body.slice(compound.length + 1)
      return { familyId: compound, primaryTool: compound, ...(op ? { operation: op } : {}) }
    }
  }

  // Also check if declared tools contain a multi-segment match at the start of body.
  if (tools && tools.length > 0) {
    const normalizedTools = tools
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.includes('-'))
      .sort((a, b) => b.length - a.length)
    for (const tool of normalizedTools) {
      if (body === tool) return { familyId: tool, primaryTool: tool }
      if (body.startsWith(`${tool}-`)) {
        const op = body.slice(tool.length + 1)
        return { familyId: tool, primaryTool: tool, ...(op ? { operation: op } : {}) }
      }
    }
  }

  const dashIndex = body.indexOf('-')
  if (dashIndex <= 0) {
    return { familyId: body, primaryTool: body }
  }
  const family = body.slice(0, dashIndex)
  const operation = body.slice(dashIndex + 1)
  return {
    familyId: family,
    primaryTool: family,
    ...(operation ? { operation } : {})
  }
}

function readRegistryPointerGeneration(cacheRoot: string): string {
  try {
    const raw = readFileSync(join(cacheRoot, 'current.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (
      isRecord(parsed) &&
      typeof parsed.generation === 'string' &&
      GENERATION_HASH_RE.test(parsed.generation)
    ) {
      return parsed.generation
    }
    return ''
  } catch {
    return ''
  }
}

function statDirFingerprint(dirPath: string): string {
  try {
    const st = lstatSync(dirPath)
    if (!st.isDirectory()) return ''
    const entries = readdirSync(dirPath, { withFileTypes: true })
      .map((entry) => {
        try {
          const childStat = lstatSync(join(dirPath, entry.name))
          return `${entry.name}:${childStat.isDirectory() ? 'd' : 'f'}:${Math.trunc(childStat.mtimeMs)}`
        } catch {
          return `${entry.name}:?`
        }
      })
      .sort()
    return `${Math.trunc(st.mtimeMs)}[${entries.join(',')}]`
  } catch {
    return ''
  }
}

/**
 * Compute a fast, stat-only fingerprint of global capability sources
 * (official registry pointers + installed package directories) without
 * parsing YAML, JSON manifests, or Markdown files.
 */
export function computeGlobalSourceFingerprint(agentDir: string): string {
  const resolved = resolve(agentDir)
  const parts: string[] = [`v:${CAPABILITY_INDEX_SCHEMA_VERSION}`]
  try {
    parts.push(`web:${readRegistryPointerGeneration(officialWebsiteRegistryDirectory(resolved))}`)
  } catch {
    parts.push('web:')
  }
  try {
    parts.push(`conn:${readRegistryPointerGeneration(officialConnectorRegistryDirectory(resolved))}`)
  } catch {
    parts.push('conn:')
  }
  for (const sub of ['wrappers', 'plugins', 'skills', 'mcp', 'packages']) {
    parts.push(`${sub}:${statDirFingerprint(join(resolved, sub))}`)
  }
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)
}

function parseRegistryPackagesForIndex(raw: unknown): {
  entries: CapabilityIndexEntry[]
  incomplete: boolean
  warnings: string[]
} {
  if (!isRecord(raw) || !Array.isArray(raw.packages)) {
    return { entries: [], incomplete: false, warnings: [] }
  }
  const entries: CapabilityIndexEntry[] = []
  const warnings: string[] = []
  let incomplete = false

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

    const category = clampText(item.category, 64) || undefined
    const version = clampText(item.version, 64) || undefined
    const source = clampText(item.source, 64) || 'official_package'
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
    const authRequired = typeof item.authRequired === 'boolean' ? item.authRequired : undefined

    const wrapperKind =
      type === 'wrapper'
        ? inferWrapperKind({ id, category, wrapperKind: item.wrapperKind })
        : undefined
    const moduleMeta =
      type === 'wrapper' ? inferModuleFamilyAndOperation(id, wrapperKind, tools) : {}

    entries.push({
      id,
      type,
      name,
      summary,
      source,
      installed: false,
      ...(version ? { version } : {}),
      ...(entryName ? { entry: entryName } : {}),
      ...(category ? { category } : {}),
      ...(wrapperKind ? { wrapperKind } : {}),
      ...(moduleMeta.familyId ? { familyId: moduleMeta.familyId } : {}),
      ...(moduleMeta.primaryTool ? { primaryTool: moduleMeta.primaryTool } : {}),
      ...(moduleMeta.operation ? { operation: moduleMeta.operation } : {}),
      ...(attachTo ? { attachTo } : {}),
      ...(platforms ? { platforms } : {}),
      ...(executionLocality ? { executionLocality } : {}),
      ...(aliases ? { aliases } : {}),
      ...(tags ? { tags } : {}),
      ...(tools ? { tools } : {}),
      ...(inputs ? { inputs } : {}),
      ...(outputs ? { outputs } : {}),
      ...(authRequired !== undefined ? { authRequired } : {})
    })
  }
  return { entries, incomplete, warnings }
}

function readDiskRegistryEntries(cacheRoot: string): {
  entries: CapabilityIndexEntry[]
  incomplete: boolean
  warnings: string[]
} {
  const generation = readRegistryPointerGeneration(cacheRoot)
  if (!generation) return { entries: [], incomplete: false, warnings: [] }
  try {
    const indexPath = join(cacheRoot, 'generations', generation, 'index.json')
    const raw = readFileSync(indexPath, 'utf8')
    return parseRegistryPackagesForIndex(JSON.parse(raw) as unknown)
  } catch {
    return { entries: [], incomplete: true, warnings: [`failed to read registry ${cacheRoot}`] }
  }
}

function collectInstalledWrapperEntries(
  agentDir: string,
  cwd?: string
): { entries: CapabilityIndexEntry[]; incomplete: boolean } {
  const byId = new Map<string, CapabilityIndexEntry>()
  try {
    for (const entry of listWrapperCompositionCatalog({
      agentDir,
      ...(cwd ? { projectDir: cwd } : {})
    })) {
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
      const inputs = clampStringList(rawManifest.inputs, 64, 256)
      const outputs = clampStringList(rawManifest.outputs, 64, 256)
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
    // Best-effort composition wrapper discovery.
  }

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
      const inputs = clampStringList(rawManifest.inputs, 64, 256)
      const outputs = clampStringList(rawManifest.outputs, 64, 256)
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
  } catch {
    // Best-effort legacy wrapper discovery.
  }

  const all = [...byId.values()]
  return {
    entries: all.slice(0, MAX_INSTALLED_WRAPPERS),
    incomplete: all.length > MAX_INSTALLED_WRAPPERS
  }
}

function collectInstalledPluginEntries(agentDir: string, cwd?: string): CapabilityIndexEntry[] {
  try {
    return listInstalledPlugins({ agentDir, ...(cwd ? { projectDir: cwd } : {}) }).map((plugin) => {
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
    })
  } catch {
    return []
  }
}

function computeCounts(entries: readonly CapabilityIndexEntry[]): CapabilityIndexCounts {
  let plugin = 0
  let skill = 0
  let mcp = 0
  let wrapper = 0
  let workflow = 0
  let subworkflow = 0
  let moduleCount = 0
  for (const item of entries) {
    if (item.type === 'plugin') plugin += 1
    else if (item.type === 'skill') skill += 1
    else if (item.type === 'mcp') mcp += 1
    else if (item.type === 'wrapper') {
      wrapper += 1
      if (item.wrapperKind === 'workflow') workflow += 1
      else if (item.wrapperKind === 'subworkflow') subworkflow += 1
      else if (item.wrapperKind === 'module') moduleCount += 1
    }
  }
  return {
    total: entries.length,
    plugin,
    skill,
    mcp,
    wrapper,
    workflow,
    subworkflow,
    module: moduleCount
  }
}

function computeIndexGeneration(
  sourceFingerprint: string,
  entries: readonly CapabilityIndexEntry[]
): string {
  const hash = createHash('sha256')
  hash.update(sourceFingerprint)
  for (const e of entries) {
    hash.update(
      `|${e.type}:${e.id}:${e.installed ? 1 : 0}:${e.version ?? ''}:${e.wrapperKind ?? ''}:${e.summary}`
    )
  }
  return hash.digest('hex').slice(0, 16)
}

function sanitizePersistedEntry(raw: unknown): CapabilityIndexEntry | undefined {
  if (!isRecord(raw)) return undefined
  const typeRaw = clampText(raw.type, 32)
  if (!VALID_INDEX_TYPES.has(typeRaw)) return undefined
  const id = clampText(raw.id, 256)
  if (!id) return undefined
  const name = clampText(raw.name ?? id, 256) || id
  const summary = clampText(raw.summary, 512)
  const source = clampText(raw.source, 64) || 'official_package'
  const version = clampText(raw.version, 64) || undefined
  const installed = typeof raw.installed === 'boolean' ? raw.installed : false
  const entry = clampText(raw.entry, 128) || undefined
  const packageId = clampText(raw.packageId, 256) || undefined
  const category = clampText(raw.category, 64) || undefined
  const wrapperKind =
    typeRaw === 'wrapper'
      ? inferWrapperKind({ id: packageId ?? id, category, wrapperKind: raw.wrapperKind })
      : undefined
  const familyId = clampText(raw.familyId, 128) || undefined
  const primaryTool = clampText(raw.primaryTool, 128) || (wrapperKind === 'module' ? familyId : undefined)
  const operation = clampText(raw.operation, 128) || undefined
  const attachTo = clampStringList(raw.attachTo, 16, 64)
  const platforms = clampStringList(raw.platforms, 16, 32)
  const executionLocality = validLocality(raw.executionLocality)
  const aliases = clampStringList(raw.aliases, 32, 128)
  const tags = clampStringList(raw.tags, 32, 256)
  const tools = clampStringList(raw.tools, 32, 128)
  const inputs = clampStringList(raw.inputs, 64, 256)
  const outputs = clampStringList(raw.outputs, 64, 256)
  const authRequired = typeof raw.authRequired === 'boolean' ? raw.authRequired : undefined

  return {
    id,
    type: typeRaw as CapabilityIndexType,
    name,
    summary,
    source,
    ...(version ? { version } : {}),
    ...(installed !== undefined ? { installed } : {}),
    ...(entry ? { entry } : {}),
    ...(packageId ? { packageId } : {}),
    ...(category ? { category } : {}),
    ...(wrapperKind ? { wrapperKind } : {}),
    ...(familyId ? { familyId } : {}),
    ...(primaryTool ? { primaryTool } : {}),
    ...(operation ? { operation } : {}),
    ...(attachTo ? { attachTo } : {}),
    ...(platforms ? { platforms } : {}),
    ...(executionLocality ? { executionLocality } : {}),
    ...(aliases ? { aliases } : {}),
    ...(tags ? { tags } : {}),
    ...(tools ? { tools } : {}),
    ...(inputs ? { inputs } : {}),
    ...(outputs ? { outputs } : {}),
    ...(authRequired !== undefined ? { authRequired } : {})
  }
}

/**
 * Read and validate `<agentDir>/cache/capabilities/{metadata.json,index.json}`.
 * Returns `undefined` when missing, corrupt, oversized, or schema-incompatible.
 */
export function readPersistedCapabilityIndex(
  agentDir = getPhiAgentDir()
): { metadata: CapabilityIndexMetadata; entries: readonly CapabilityIndexEntry[] } | undefined {
  const dir = capabilityIndexDirectory(agentDir)
  const metaPath = join(dir, 'metadata.json')
  const indexPath = join(dir, 'index.json')
  try {
    if (!existsSync(metaPath) || !existsSync(indexPath)) return undefined
    if (lstatSync(metaPath).size > MAX_METADATA_FILE_BYTES) return undefined
    if (lstatSync(indexPath).size > MAX_INDEX_FILE_BYTES) return undefined

    const metaRaw: unknown = JSON.parse(readFileSync(metaPath, 'utf8'))
    if (
      !isRecord(metaRaw) ||
      metaRaw.schemaVersion !== CAPABILITY_INDEX_SCHEMA_VERSION ||
      typeof metaRaw.indexGeneration !== 'string' ||
      !metaRaw.indexGeneration ||
      typeof metaRaw.sourceFingerprint !== 'string' ||
      !metaRaw.sourceFingerprint ||
      (metaRaw.status !== 'complete' && metaRaw.status !== 'incomplete')
    ) {
      return undefined
    }

    const indexRaw: unknown = JSON.parse(readFileSync(indexPath, 'utf8'))
    if (
      !isRecord(indexRaw) ||
      indexRaw.schemaVersion !== CAPABILITY_INDEX_SCHEMA_VERSION ||
      indexRaw.indexGeneration !== metaRaw.indexGeneration ||
      !Array.isArray(indexRaw.entries)
    ) {
      return undefined
    }

    const entries: CapabilityIndexEntry[] = []
    for (const item of indexRaw.entries) {
      const sanitized = sanitizePersistedEntry(item)
      if (sanitized) entries.push(sanitized)
    }

    const metadata: CapabilityIndexMetadata = {
      schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION,
      indexGeneration: metaRaw.indexGeneration,
      builtAt: typeof metaRaw.builtAt === 'string' ? metaRaw.builtAt : new Date(0).toISOString(),
      status: metaRaw.status,
      sourceFingerprint: metaRaw.sourceFingerprint,
      counts: computeCounts(entries),
      ...(Array.isArray(metaRaw.warnings)
        ? { warnings: metaRaw.warnings.filter((w): w is string => typeof w === 'string') }
        : {})
    }
    return { metadata, entries }
  } catch {
    return undefined
  }
}

function writeAtomicJson(targetPath: string, payload: unknown, compact = false): void {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`
  try {
    const serialized = compact ? JSON.stringify(payload) : `${JSON.stringify(payload, null, 2)}\n`
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', flag: 'wx' })
    renameSync(tmpPath, targetPath)
  } finally {
    rmSync(tmpPath, { force: true })
  }
}

function persistCapabilityIndex(
  agentDir: string,
  metadata: CapabilityIndexMetadata,
  entries: readonly CapabilityIndexEntry[]
): void {
  // Never create cache directories inside a non-existent agentDir (e.g. missing-dir probes).
  if (!existsSync(agentDir)) return
  try {
    const dir = capabilityIndexDirectory(agentDir)
    mkdirSync(dir, { recursive: true })
    const compactEntries = entries.map((e) => ({
      id: e.id, type: e.type, name: e.name, summary: clampText(e.summary, 160),
      ...(e.source && e.source !== 'official_package' ? { source: e.source } : {}),
      ...(e.installed ? { installed: true } : {}),
      ...(e.version ? { version: e.version } : {}),
      ...(e.entry ? { entry: e.entry } : {}),
      ...(e.packageId && e.packageId !== e.id ? { packageId: e.packageId } : {}),
      ...(e.category && !e.wrapperKind ? { category: e.category } : {}),
      ...(e.wrapperKind ? { wrapperKind: e.wrapperKind } : {}),
      ...(e.familyId ? { familyId: e.familyId } : {}),
      ...(e.primaryTool && e.primaryTool !== e.familyId ? { primaryTool: e.primaryTool } : {}),
      ...(e.operation ? { operation: e.operation } : {}),
      ...(e.attachTo ? { attachTo: e.attachTo } : {}),
      ...(e.platforms ? { platforms: e.platforms } : {}),
      ...(e.executionLocality ? { executionLocality: e.executionLocality } : {}),
      ...(e.aliases ? { aliases: e.aliases } : {}),
      ...(e.tags ? { tags: e.tags } : {}),
      ...(e.tools ? { tools: e.tools } : {}),
      ...(e.wrapperKind !== 'module' && e.inputs ? { inputs: e.inputs.slice(0, 8) } : {}),
      ...(e.wrapperKind !== 'module' && e.outputs ? { outputs: e.outputs.slice(0, 8) } : {}),
      ...(e.authRequired !== undefined ? { authRequired: e.authRequired } : {})
    }))
    writeAtomicJson(join(dir, 'index.json'), { schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION, indexGeneration: metadata.indexGeneration, entries: compactEntries }, true)
    writeAtomicJson(join(dir, 'metadata.json'), metadata, false)
  } catch {
    // Disk persistence is best-effort; in-memory index remains authoritative.
  }
}

function buildGlobalIndexFromSources(
  agentDir: string,
  sourceFingerprint: string
): { metadata: CapabilityIndexMetadata; entries: readonly CapabilityIndexEntry[] } {
  const merged = new Map<string, CapabilityIndexEntry>()
  const warnings: string[] = []
  let incomplete = false

  // 1. Official website + connector registries (catalog entries).
  const roots: string[] = []
  try {
    roots.push(officialWebsiteRegistryDirectory(agentDir))
  } catch {
    // ignore
  }
  try {
    roots.push(officialConnectorRegistryDirectory(agentDir))
  } catch {
    // ignore
  }
  for (const root of roots) {
    const result = readDiskRegistryEntries(root)
    if (result.incomplete) incomplete = true
    warnings.push(...result.warnings)
    for (const entry of result.entries) {
      const key = capabilityIndexEntryKey(entry)
      if (!merged.has(key)) merged.set(key, entry)
    }
  }

  // 2. Globally installed wrappers and plugins.
  const installedWrappers = collectInstalledWrapperEntries(agentDir)
  if (installedWrappers.incomplete) {
    incomplete = true
    warnings.push(`installed wrappers capped at ${MAX_INSTALLED_WRAPPERS}`)
  }
  for (const entry of installedWrappers.entries) {
    merged.set(capabilityIndexEntryKey(entry), entry)
  }
  for (const entry of collectInstalledPluginEntries(agentDir)) {
    merged.set(capabilityIndexEntryKey(entry), entry)
  }

  const entries = [...merged.values()].sort(
    (a, b) =>
      a.type.localeCompare(b.type, 'en') ||
      Number(Boolean(b.installed)) - Number(Boolean(a.installed)) ||
      a.id.localeCompare(b.id, 'en')
  )
  const indexGeneration = computeIndexGeneration(sourceFingerprint, entries)
  const metadata: CapabilityIndexMetadata = {
    schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION,
    indexGeneration,
    builtAt: new Date().toISOString(),
    status: incomplete ? 'incomplete' : 'complete',
    sourceFingerprint,
    counts: computeCounts(entries),
    ...(warnings.length > 0 ? { warnings } : {})
  }
  return { metadata, entries }
}

/**
 * Load or build the unified Capability Index for `agentDir`.
 *
 * - Hot path (in-memory hit with matching source fingerprint): zero disk parsing.
 * - Warm startup path (valid on-disk `index.json` matching source fingerprint):
 *   hydrates directly from `index.json` with zero YAML/registry/Markdown scanning.
 * - Cold/stale/corrupt path: rebuilds from authoritative sources and atomically
 *   persists `index.json` + `metadata.json`.
 * - Optional `cwd` layers project-scoped custom wrappers/plugins in memory without
 *   mutating the global cache file.
 */
export function loadOrBuildCapabilityIndex(
  agentDir = getPhiAgentDir(),
  options: { cwd?: string; forceRebuild?: boolean } = {}
): CapabilityIndexSnapshot {
  const resolvedAgentDir = resolve(agentDir)
  const sourceFingerprint = computeGlobalSourceFingerprint(resolvedAgentDir)

  let bucket: MemoryCacheBucket | undefined
  let fromMemoryCache = false
  let fromDiskCache = false

  if (!options.forceRebuild) {
    const cached = memoryCache.get(resolvedAgentDir)
    if (cached && cached.sourceFingerprint === sourceFingerprint) {
      bucket = cached
      fromMemoryCache = true
    }
  }

  if (!bucket && !options.forceRebuild) {
    const persisted = readPersistedCapabilityIndex(resolvedAgentDir)
    if (persisted && persisted.metadata.sourceFingerprint === sourceFingerprint) {
      bucket = {
        sourceFingerprint,
        metadata: persisted.metadata,
        entries: persisted.entries
      }
      memoryCache.set(resolvedAgentDir, bucket)
      fromDiskCache = true
    }
  }

  if (!bucket) {
    const rebuilt = buildGlobalIndexFromSources(resolvedAgentDir, sourceFingerprint)
    persistCapabilityIndex(resolvedAgentDir, rebuilt.metadata, rebuilt.entries)
    bucket = {
      sourceFingerprint,
      metadata: rebuilt.metadata,
      entries: rebuilt.entries
    }
    memoryCache.set(resolvedAgentDir, bucket)
  }

  if (!options.cwd) {
    return {
      metadata: bucket.metadata,
      entries: bucket.entries,
      fromMemoryCache,
      fromDiskCache
    }
  }

  // Layer project-scoped custom wrappers and plugins in memory only.
  const projectWrappers = collectInstalledWrapperEntries(resolvedAgentDir, options.cwd)
  const projectPlugins = collectInstalledPluginEntries(resolvedAgentDir, options.cwd)
  const merged = new Map<string, CapabilityIndexEntry>()
  for (const entry of bucket.entries) merged.set(capabilityIndexEntryKey(entry), entry)
  for (const entry of projectWrappers.entries) merged.set(capabilityIndexEntryKey(entry), entry)
  for (const entry of projectPlugins) merged.set(capabilityIndexEntryKey(entry), entry)
  const entries = [...merged.values()]
  const indexGeneration = computeIndexGeneration(
    `${sourceFingerprint}|cwd:${resolve(options.cwd)}`,
    entries
  )
  return {
    metadata: {
      ...bucket.metadata,
      indexGeneration,
      status: projectWrappers.incomplete ? 'incomplete' : bucket.metadata.status,
      counts: computeCounts(entries)
    },
    entries,
    fromMemoryCache,
    fromDiskCache
  }
}

/**
 * Incrementally upsert entries into the global Capability Index (e.g. after
 * install or upgrade) and atomically persist without rescanning all sources.
 */
export function upsertCapabilityIndexEntries(
  agentDir: string,
  updates: readonly CapabilityIndexEntry[]
): CapabilityIndexSnapshot {
  const resolvedAgentDir = resolve(agentDir)
  const base = loadOrBuildCapabilityIndex(resolvedAgentDir)
  const merged = new Map<string, CapabilityIndexEntry>()
  for (const entry of base.entries) merged.set(capabilityIndexEntryKey(entry), entry)
  for (const update of updates) {
    const sanitized = sanitizePersistedEntry(update)
    if (sanitized) merged.set(capabilityIndexEntryKey(sanitized), sanitized)
  }
  const sourceFingerprint = computeGlobalSourceFingerprint(resolvedAgentDir)
  const entries = [...merged.values()].sort(
    (a, b) =>
      a.type.localeCompare(b.type, 'en') ||
      Number(Boolean(b.installed)) - Number(Boolean(a.installed)) ||
      a.id.localeCompare(b.id, 'en')
  )
  const metadata: CapabilityIndexMetadata = {
    schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION,
    indexGeneration: computeIndexGeneration(sourceFingerprint, entries),
    builtAt: new Date().toISOString(),
    status: base.metadata.status,
    sourceFingerprint,
    counts: computeCounts(entries)
  }
  persistCapabilityIndex(resolvedAgentDir, metadata, entries)
  memoryCache.set(resolvedAgentDir, { sourceFingerprint, metadata, entries })
  return { metadata, entries, fromMemoryCache: false, fromDiskCache: false }
}

/**
 * Incrementally remove entries by key from the global Capability Index
 * (e.g. after uninstall) and atomically persist.
 */
export function removeCapabilityIndexEntries(
  agentDir: string,
  keys: readonly Pick<CapabilityIndexEntry, 'type' | 'id' | 'source' | 'installed'>[]
): CapabilityIndexSnapshot {
  const resolvedAgentDir = resolve(agentDir)
  const base = loadOrBuildCapabilityIndex(resolvedAgentDir)
  const removeSet = new Set(keys.map(capabilityIndexEntryKey))
  const entries = base.entries.filter((entry) => !removeSet.has(capabilityIndexEntryKey(entry)))
  const sourceFingerprint = computeGlobalSourceFingerprint(resolvedAgentDir)
  const metadata: CapabilityIndexMetadata = {
    schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION,
    indexGeneration: computeIndexGeneration(sourceFingerprint, entries),
    builtAt: new Date().toISOString(),
    status: base.metadata.status,
    sourceFingerprint,
    counts: computeCounts(entries)
  }
  persistCapabilityIndex(resolvedAgentDir, metadata, entries)
  memoryCache.set(resolvedAgentDir, { sourceFingerprint, metadata, entries })
  return { metadata, entries, fromMemoryCache: false, fromDiskCache: false }
}

/** Invalidate the in-memory Capability Index for `agentDir` (or all dirs when omitted). */
export function invalidateCapabilityIndex(agentDir?: string): void {
  if (!agentDir) {
    memoryCache.clear()
    return
  }
  memoryCache.delete(resolve(agentDir))
}
