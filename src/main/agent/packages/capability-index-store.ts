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

import { getPhiAgentDir } from '../runtime-paths'
import {
  MAX_INSTALLED_WRAPPERS,
  VALID_INDEX_TYPES,
  clampStringList,
  clampText,
  collectInstalledPluginEntries,
  collectInstalledSkillAndMcpEntries,
  collectInstalledWrapperEntries,
  extractUseAvoidClauses,
  inferModuleFamilyAndOperation,
  inferSubworkflowStage,
  inferWrapperKind,
  isRecord,
  parseRegistryPackagesForIndex,
  readCustomRegistryEntries,
  validAuthKind,
  validLocality,
  validTrust
} from './capability-index-collectors'
import { officialConnectorRegistryDirectory } from './official-connector-cache'
import { officialWebsiteRegistryDirectory } from './official-website-cache'

export {
  extractUseAvoidClauses,
  inferModuleFamilyAndOperation,
  inferSubworkflowStage,
  inferWrapperKind
}

export const CAPABILITY_INDEX_SCHEMA_VERSION = 2

const GENERATION_HASH_RE = /^[a-f0-9]{64}$/
const MAX_INDEX_FILE_BYTES = 8 * 1024 * 1024
const MAX_METADATA_FILE_BYTES = 64 * 1024

export type CapabilityIndexType = 'plugin' | 'skill' | 'mcp' | 'wrapper'
export type WrapperKind = 'module' | 'subworkflow' | 'workflow'

/**
 * Static / quasi-static lightweight capability metadata stored in
 * `<agentDir>/cache/capabilities/index.json`.
 *
 * By contract:
 * - NEVER stores API keys, tokens, or auth credentials.
 * - NEVER stores volatile session state (`enabled`, `connected`, `authenticated`, `active`).
 */
export interface CapabilityIndexEntry {
  readonly id: string
  readonly type: CapabilityIndexType
  readonly name: string
  readonly summary: string
  readonly source: string
  readonly trust?: 'official' | 'builtin' | 'imported'
  readonly size?: number
  readonly version?: string
  readonly installed?: boolean
  readonly entry?: string
  readonly packageId?: string
  readonly category?: string
  readonly wrapperKind?: WrapperKind
  readonly familyId?: string
  readonly primaryTool?: string
  readonly operation?: string
  readonly stage?: string
  readonly requiredSteps?: readonly string[]
  readonly optionalSteps?: readonly string[]
  readonly includedTools?: readonly string[]
  readonly useWhen?: readonly string[]
  readonly avoidWhen?: readonly string[]
  readonly attachTo?: readonly string[]
  readonly platforms?: readonly string[]
  readonly executionLocality?: string
  readonly aliases?: readonly string[]
  readonly tags?: readonly string[]
  readonly tools?: readonly string[]
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
  readonly authRequired?: boolean
  readonly authKind?: 'oauth' | 'api-key'
  readonly authUrl?: string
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
  readonly catalogEntries: readonly CapabilityIndexEntry[]
}

interface CwdCacheBucket {
  readonly sourceFingerprint: string
  readonly cwdFingerprint: string
  readonly metadata: CapabilityIndexMetadata
  readonly entries: readonly CapabilityIndexEntry[]
}

const memoryCache = new Map<string, MemoryCacheBucket>()
const cwdMemoryCache = new Map<string, CwdCacheBucket>()
const dirStatCache = new Map<string, { mtimeMs: number; fp: string }>()
const pointerGenCache = new Map<string, { mtimeMs: number; size: number; generation: string }>()

export function capabilityIndexDirectory(agentDir = getPhiAgentDir()): string {
  return join(resolve(agentDir), 'cache', 'capabilities')
}

export function capabilityIndexEntryKey(
  entry: Pick<CapabilityIndexEntry, 'type' | 'id' | 'source' | 'version' | 'installed'>
): string {
  const source = entry.source || 'official_package'
  const version = entry.version ?? ''
  return `${source}:${entry.type}:${entry.id}:${version}:${entry.installed ? 'installed' : 'catalog'}`
}

function readRegistryPointerGeneration(cacheRoot: string): string {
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

function statDirFingerprint(dirPath: string): string {
  try {
    const st = lstatSync(dirPath)
    if (!st.isDirectory()) return ''
    const mtimeMs = Math.trunc(st.mtimeMs)
    const cached = dirStatCache.get(dirPath)
    if (cached && cached.mtimeMs === mtimeMs) return cached.fp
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
    const fp = `${mtimeMs}[${entries.join(',')}]`
    dirStatCache.set(dirPath, { mtimeMs, fp })
    return fp
  } catch {
    dirStatCache.delete(dirPath)
    return ''
  }
}

export function computeGlobalSourceFingerprint(agentDir: string): string {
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
  parts.push(`mcpjson:${statFileFingerprint(join(resolved, 'mcp.json'))}`)
  for (const sub of ['wrappers', 'plugins', 'skills', 'mcp', 'packages']) {
    parts.push(`${sub}:${statDirFingerprint(join(resolved, sub))}`)
  }
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)
}

function computeCwdSourceFingerprint(cwd: string): string {
  const resolved = resolve(cwd)
  return [
    statDirFingerprint(join(resolved, '.phi', 'wrappers')),
    statDirFingerprint(join(resolved, '.phi', 'plugins')),
    statDirFingerprint(join(resolved, '.phi', 'skills')),
    statDirFingerprint(join(resolved, '.pi', 'skills')),
    statDirFingerprint(join(resolved, '.omp', 'skills'))
  ].join('|')
}

function readDiskRegistryEntries(
  cacheRoot: string,
  sourceLabel = 'official_package'
): {
  entries: CapabilityIndexEntry[]
  incomplete: boolean
  warnings: string[]
} {
  const generation = readRegistryPointerGeneration(cacheRoot)
  if (!generation) return { entries: [], incomplete: false, warnings: [] }
  try {
    const genDir = join(cacheRoot, 'generations', generation)
    const raw = readFileSync(join(genDir, 'index.json'), 'utf8')
    return parseRegistryPackagesForIndex(JSON.parse(raw) as unknown, {
      sourceLabel,
      trust: 'official',
      registryDir: genDir
    })
  } catch {
    return { entries: [], incomplete: true, warnings: [`failed to read registry ${cacheRoot}`] }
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
  const trust = validTrust(raw.trust)
  const size =
    typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0
      ? Math.trunc(raw.size)
      : undefined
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
  const primaryTool =
    clampText(raw.primaryTool, 128) || (wrapperKind === 'module' ? familyId : undefined)
  const operation = clampText(raw.operation, 128) || undefined
  const stage = clampText(raw.stage, 64) || undefined
  const requiredSteps = clampStringList(raw.requiredSteps, 48, 128)
  const optionalSteps = clampStringList(raw.optionalSteps, 32, 128)
  const includedTools = clampStringList(raw.includedTools, 32, 64)
  const useWhen = clampStringList(raw.useWhen, 3, 240)
  const avoidWhen = clampStringList(raw.avoidWhen, 3, 240)
  const attachTo = clampStringList(raw.attachTo, 16, 64)
  const platforms = clampStringList(raw.platforms, 16, 32)
  const executionLocality = validLocality(raw.executionLocality)
  const aliases = clampStringList(raw.aliases, 32, 128)
  const tags = clampStringList(raw.tags, 32, 256)
  const tools = clampStringList(raw.tools, 32, 128)
  const inputs = clampStringList(raw.inputs, 64, 256)
  const outputs = clampStringList(raw.outputs, 64, 256)
  const authKind = validAuthKind(raw.authKind)
  const authUrl =
    authKind === 'oauth' && typeof raw.authUrl === 'string' && /^https:\/\//i.test(raw.authUrl)
      ? clampText(raw.authUrl, 256)
      : undefined
  const authRequired =
    typeof raw.authRequired === 'boolean'
      ? raw.authRequired
      : authKind !== undefined
        ? true
        : undefined

  return {
    id,
    type: typeRaw as CapabilityIndexType,
    name,
    summary,
    source,
    ...(trust ? { trust } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(version ? { version } : {}),
    ...(installed !== undefined ? { installed } : {}),
    ...(entry ? { entry } : {}),
    ...(packageId ? { packageId } : {}),
    ...(category ? { category } : {}),
    ...(wrapperKind ? { wrapperKind } : {}),
    ...(familyId ? { familyId } : {}),
    ...(primaryTool ? { primaryTool } : {}),
    ...(operation ? { operation } : {}),
    ...(stage ? { stage } : {}),
    ...(requiredSteps ? { requiredSteps } : {}),
    ...(optionalSteps ? { optionalSteps } : {}),
    ...(includedTools ? { includedTools } : {}),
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
  }
}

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
  if (!existsSync(agentDir)) return
  try {
    const dir = capabilityIndexDirectory(agentDir)
    mkdirSync(dir, { recursive: true })
    const compactEntries = entries.map((e) => ({
      id: e.id,
      type: e.type,
      name: e.name,
      summary: clampText(e.summary, 160),
      ...(e.source && e.source !== 'official_package' ? { source: e.source } : {}),
      ...(e.trust && e.trust !== 'official' ? { trust: e.trust } : {}),
      ...(e.size !== undefined ? { size: e.size } : {}),
      ...(e.installed ? { installed: true } : {}),
      ...(e.version ? { version: e.version } : {}),
      ...(e.entry ? { entry: e.entry } : {}),
      ...(e.packageId && e.packageId !== e.id ? { packageId: e.packageId } : {}),
      ...(e.category && !e.wrapperKind ? { category: e.category } : {}),
      ...(e.wrapperKind ? { wrapperKind: e.wrapperKind } : {}),
      ...(e.familyId ? { familyId: e.familyId } : {}),
      ...(e.primaryTool && e.primaryTool !== e.familyId ? { primaryTool: e.primaryTool } : {}),
      ...(e.operation ? { operation: e.operation } : {}),
      ...(e.stage ? { stage: e.stage } : {}),
      ...(e.requiredSteps ? { requiredSteps: e.requiredSteps } : {}),
      ...(e.optionalSteps ? { optionalSteps: e.optionalSteps } : {}),
      ...(e.includedTools ? { includedTools: e.includedTools } : {}),
      ...(e.useWhen ? { useWhen: e.useWhen } : {}),
      ...(e.avoidWhen ? { avoidWhen: e.avoidWhen } : {}),
      ...(e.attachTo ? { attachTo: e.attachTo } : {}),
      ...(e.platforms ? { platforms: e.platforms } : {}),
      ...(e.executionLocality ? { executionLocality: e.executionLocality } : {}),
      ...(e.aliases ? { aliases: e.aliases } : {}),
      ...(e.tags ? { tags: e.tags } : {}),
      ...(e.tools ? { tools: e.tools } : {}),
      ...(e.wrapperKind !== 'module' && e.inputs ? { inputs: e.inputs.slice(0, 8) } : {}),
      ...(e.wrapperKind !== 'module' && e.outputs ? { outputs: e.outputs.slice(0, 8) } : {}),
      ...(e.authRequired !== undefined ? { authRequired: e.authRequired } : {}),
      ...(e.authKind ? { authKind: e.authKind } : {}),
      ...(e.authUrl ? { authUrl: e.authUrl } : {})
    }))
    writeAtomicJson(
      join(dir, 'index.json'),
      {
        schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION,
        indexGeneration: metadata.indexGeneration,
        entries: compactEntries
      },
      true
    )
    writeAtomicJson(join(dir, 'metadata.json'), metadata, false)
  } catch {
    // Disk persistence is best-effort; in-memory index remains authoritative.
  }
}

function collectGlobalInstalledSegment(agentDir: string): {
  entries: CapabilityIndexEntry[]
  incomplete: boolean
  warnings: string[]
} {
  const merged = new Map<string, CapabilityIndexEntry>()
  const warnings: string[] = []
  const installedWrappers = collectInstalledWrapperEntries(agentDir)
  if (installedWrappers.incomplete) {
    warnings.push(`installed wrappers capped at ${MAX_INSTALLED_WRAPPERS}`)
  }
  for (const entry of installedWrappers.entries) merged.set(capabilityIndexEntryKey(entry), entry)
  for (const entry of collectInstalledPluginEntries(agentDir)) {
    merged.set(capabilityIndexEntryKey(entry), entry)
  }
  for (const entry of collectInstalledSkillAndMcpEntries(agentDir)) {
    merged.set(capabilityIndexEntryKey(entry), entry)
  }
  return {
    entries: [...merged.values()],
    incomplete: installedWrappers.incomplete,
    warnings
  }
}

function sortIndexEntries(entries: Iterable<CapabilityIndexEntry>): CapabilityIndexEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.type.localeCompare(b.type, 'en') ||
      Number(Boolean(b.installed)) - Number(Boolean(a.installed)) ||
      a.id.localeCompare(b.id, 'en')
  )
}

function buildGlobalIndexFromSources(
  agentDir: string,
  sourceFingerprint: string
): {
  metadata: CapabilityIndexMetadata
  entries: readonly CapabilityIndexEntry[]
  catalogEntries: readonly CapabilityIndexEntry[]
} {
  const catalogMap = new Map<string, CapabilityIndexEntry>()
  const warnings: string[] = []
  let incomplete = false

  try {
    const conn = readDiskRegistryEntries(officialConnectorRegistryDirectory(agentDir))
    if (conn.incomplete) incomplete = true
    warnings.push(...conn.warnings)
    for (const entry of conn.entries) catalogMap.set(capabilityIndexEntryKey(entry), entry)
  } catch {
    // ignore
  }
  try {
    const web = readDiskRegistryEntries(officialWebsiteRegistryDirectory(agentDir))
    if (web.incomplete) incomplete = true
    warnings.push(...web.warnings)
    for (const entry of web.entries) {
      const key = capabilityIndexEntryKey(entry)
      if (!catalogMap.has(key)) catalogMap.set(key, entry)
    }
  } catch {
    // ignore
  }
  for (const customEntry of readCustomRegistryEntries(agentDir)) {
    const key = capabilityIndexEntryKey(customEntry)
    if (!catalogMap.has(key)) catalogMap.set(key, customEntry)
  }

  const catalogEntries = [...catalogMap.values()]
  const merged = new Map<string, CapabilityIndexEntry>(catalogMap)
  const installedSeg = collectGlobalInstalledSegment(agentDir)
  if (installedSeg.incomplete) incomplete = true
  warnings.push(...installedSeg.warnings)
  for (const entry of installedSeg.entries) merged.set(capabilityIndexEntryKey(entry), entry)

  const entries = sortIndexEntries(merged.values())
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
  return { metadata, entries, catalogEntries }
}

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
    if (
      persisted &&
      persisted.metadata.sourceFingerprint === sourceFingerprint &&
      persisted.metadata.status === 'complete'
    ) {
      bucket = {
        sourceFingerprint,
        metadata: persisted.metadata,
        entries: persisted.entries,
        catalogEntries: persisted.entries.filter((e) => !e.installed)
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
      entries: rebuilt.entries,
      catalogEntries: rebuilt.catalogEntries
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

  const resolvedCwd = resolve(options.cwd)
  const cwdKey = `${resolvedAgentDir}\0${resolvedCwd}`
  const cwdFingerprint = computeCwdSourceFingerprint(resolvedCwd)
  if (!options.forceRebuild) {
    const cachedCwd = cwdMemoryCache.get(cwdKey)
    if (
      cachedCwd &&
      cachedCwd.sourceFingerprint === sourceFingerprint &&
      cachedCwd.cwdFingerprint === cwdFingerprint
    ) {
      return {
        metadata: cachedCwd.metadata,
        entries: cachedCwd.entries,
        fromMemoryCache: true,
        fromDiskCache: false
      }
    }
  }

  const projectWrappers = collectInstalledWrapperEntries(resolvedAgentDir, resolvedCwd)
  const projectPlugins = collectInstalledPluginEntries(resolvedAgentDir, resolvedCwd)
  const projectSkills = collectInstalledSkillAndMcpEntries(resolvedAgentDir, resolvedCwd)
  const merged = new Map<string, CapabilityIndexEntry>()
  for (const entry of bucket.entries) merged.set(capabilityIndexEntryKey(entry), entry)
  for (const entry of projectWrappers.entries) merged.set(capabilityIndexEntryKey(entry), entry)
  for (const entry of projectPlugins) merged.set(capabilityIndexEntryKey(entry), entry)
  for (const entry of projectSkills) merged.set(capabilityIndexEntryKey(entry), entry)
  const entries = [...merged.values()]
  const indexGeneration = computeIndexGeneration(`${sourceFingerprint}|cwd:${resolvedCwd}`, entries)
  const metadata: CapabilityIndexMetadata = {
    ...bucket.metadata,
    indexGeneration,
    status: projectWrappers.incomplete ? 'incomplete' : bucket.metadata.status,
    counts: computeCounts(entries)
  }
  cwdMemoryCache.set(cwdKey, { sourceFingerprint, cwdFingerprint, metadata, entries })
  return { metadata, entries, fromMemoryCache, fromDiskCache }
}

export function refreshCapabilityIndexInstalledSegment(agentDir = getPhiAgentDir()): void {
  const resolvedAgentDir = resolve(agentDir)
  for (const key of [...dirStatCache.keys()]) {
    if (key.startsWith(resolvedAgentDir)) dirStatCache.delete(key)
  }
  for (const key of [...cwdMemoryCache.keys()]) {
    if (key.startsWith(`${resolvedAgentDir}\0`)) cwdMemoryCache.delete(key)
  }
  const existing =
    memoryCache.get(resolvedAgentDir)?.catalogEntries ??
    readPersistedCapabilityIndex(resolvedAgentDir)?.entries.filter((e) => !e.installed)
  if (!existing) {
    memoryCache.delete(resolvedAgentDir)
    return
  }
  const sourceFingerprint = computeGlobalSourceFingerprint(resolvedAgentDir)
  const merged = new Map<string, CapabilityIndexEntry>()
  for (const e of existing) merged.set(capabilityIndexEntryKey(e), e)
  const installedSeg = collectGlobalInstalledSegment(resolvedAgentDir)
  for (const e of installedSeg.entries) merged.set(capabilityIndexEntryKey(e), e)
  const entries = sortIndexEntries(merged.values())
  const indexGeneration = computeIndexGeneration(sourceFingerprint, entries)
  const metadata: CapabilityIndexMetadata = {
    schemaVersion: CAPABILITY_INDEX_SCHEMA_VERSION,
    indexGeneration,
    builtAt: new Date().toISOString(),
    status: installedSeg.incomplete ? 'incomplete' : 'complete',
    sourceFingerprint,
    counts: computeCounts(entries),
    ...(installedSeg.warnings.length > 0 ? { warnings: installedSeg.warnings } : {})
  }
  persistCapabilityIndex(resolvedAgentDir, metadata, entries)
  memoryCache.set(resolvedAgentDir, {
    sourceFingerprint,
    metadata,
    entries,
    catalogEntries: existing
  })
}

export function invalidateCapabilityIndex(agentDir?: string): void {
  if (!agentDir) {
    memoryCache.clear()
    cwdMemoryCache.clear()
    dirStatCache.clear()
    pointerGenCache.clear()
    return
  }
  const resolved = resolve(agentDir)
  memoryCache.delete(resolved)
  for (const key of [...cwdMemoryCache.keys()]) {
    if (key.startsWith(`${resolved}\0`)) cwdMemoryCache.delete(key)
  }
  for (const key of [...dirStatCache.keys()]) {
    if (key.startsWith(resolved)) dirStatCache.delete(key)
  }
  for (const key of [...pointerGenCache.keys()]) {
    if (key.startsWith(resolved)) pointerGenCache.delete(key)
  }
}
