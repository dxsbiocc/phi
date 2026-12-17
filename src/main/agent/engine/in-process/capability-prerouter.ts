import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { officialConnectorRegistryDirectory } from '../../packages/official-connector-cache'
import { officialWebsiteRegistryDirectory } from '../../packages/official-website-cache'
import { listInstalledPlugins } from '../../plugins/loader'
import { listWrapperCatalog } from '../../wrappers/catalog'
import { listWrapperCompositionCatalog } from '../../wrappers/composition/discovery'
import { extractWrapperManifestTools } from '../../wrappers/composition/manifest'

const GENERATION_HASH_RE = /^[a-f0-9]{64}$/

export interface PrerouterCatalogPackage {
  type: string
  id: string
  title: string
  summary: string
  category?: string
  version?: string
  source?: string
  tags?: readonly string[]
  aliases?: readonly string[]
  tools?: readonly string[]
  platforms?: readonly string[]
  executionLocality?: string
  inputs?: readonly string[]
  outputs?: readonly string[]
}

export interface PrerouterInstalledWrapper {
  id: string
  title: string
  summary: string
  packageId?: string
  tags?: readonly string[]
  tools?: readonly string[]
  version?: string
  source?: string
  platforms?: readonly string[]
  executionLocality?: string
  inputs?: readonly string[]
  outputs?: readonly string[]
}

export interface CapabilityCatalogSnapshot {
  readonly generation?: string
  readonly installedWrappers: readonly PrerouterInstalledWrapper[]
  readonly installedPluginIds?: readonly string[]
  readonly catalogPackages: readonly PrerouterCatalogPackage[]
}

interface DiskCachedRegistry {
  readonly generation?: string
  readonly packages: readonly PrerouterCatalogPackage[]
}

const registryIndexCache = new Map<
  string,
  { generation: string; packages: readonly PrerouterCatalogPackage[] }
>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const VALID_SNAPSHOT_LOCALITIES = new Set([
  'worker_local',
  'target_bound',
  'desktop_host_bound',
  'desktop_remote_safe',
  'remote_worker_supported'
])

function validSnapshotLocality(value: unknown): string | undefined {
  return typeof value === 'string' && VALID_SNAPSHOT_LOCALITIES.has(value) ? value : undefined
}

function clampText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars)
}

function clampStringList(value: unknown, maxItems: number, maxChars: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const clamped = clampText(item, maxChars)
    if (clamped.length > 0) out.push(clamped)
    if (out.length >= maxItems) break
  }
  return out.length > 0 ? out : undefined
}

function nonEmptyStringList(value: unknown): string[] | undefined {
  return clampStringList(value, 64, 256)
}

function parseCatalogPackages(raw: unknown): PrerouterCatalogPackage[] {
  if (!isRecord(raw) || !Array.isArray(raw.packages)) return []
  const packages: PrerouterCatalogPackage[] = []
  for (const item of raw.packages) {
    if (!isRecord(item)) continue
    const { type, id, title, summary, category, version, source, executionLocality } = item
    if (
      typeof type !== 'string' ||
      !type ||
      typeof id !== 'string' ||
      !id ||
      typeof title !== 'string' ||
      !title ||
      typeof summary !== 'string'
    ) {
      continue
    }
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
    const platforms = nonEmptyStringList(item.platforms)
    const inputs = nonEmptyStringList(item.inputs)
    const outputs = nonEmptyStringList(item.outputs)
    packages.push({
      type,
      id,
      title,
      summary,
      ...(typeof category === 'string' && category ? { category } : {}),
      ...(typeof version === 'string' && version ? { version } : {}),
      ...(typeof source === 'string' && source ? { source } : {}),
      ...(tags ? { tags } : {}),
      ...(aliases ? { aliases } : {}),
      ...(tools ? { tools } : {}),
      ...(platforms ? { platforms } : {}),
      ...(typeof executionLocality === 'string' && executionLocality ? { executionLocality } : {}),
      ...(inputs ? { inputs } : {}),
      ...(outputs ? { outputs } : {})
    })
  }
  return packages
}

function readCachedRegistryPackages(cacheRoot: string): DiskCachedRegistry {
  try {
    const pointerRaw = readFileSync(join(cacheRoot, 'current.json'), 'utf8')
    const pointer: unknown = JSON.parse(pointerRaw)
    if (
      !isRecord(pointer) ||
      typeof pointer.generation !== 'string' ||
      !GENERATION_HASH_RE.test(pointer.generation)
    ) {
      return { packages: [] }
    }
    const { generation } = pointer
    const cached = registryIndexCache.get(cacheRoot)
    if (cached && cached.generation === generation) {
      return { generation, packages: cached.packages }
    }
    const indexPath = join(cacheRoot, 'generations', generation, 'index.json')
    const indexRaw = readFileSync(indexPath, 'utf8')
    const packages = parseCatalogPackages(JSON.parse(indexRaw) as unknown)
    registryIndexCache.set(cacheRoot, { generation, packages })
    return { generation, packages }
  } catch {
    return { packages: [] }
  }
}

function readDiskCachedRegistries(agentDir: string): DiskCachedRegistry[] {
  const roots: string[] = []
  try {
    roots.push(officialWebsiteRegistryDirectory(agentDir))
  } catch {
    // Best-effort local cache read.
  }
  try {
    roots.push(officialConnectorRegistryDirectory(agentDir))
  } catch {
    // Best-effort local cache read.
  }
  const registries: DiskCachedRegistry[] = []
  for (const root of roots) {
    const { generation, packages } = readCachedRegistryPackages(root)
    if (packages.length > 0) registries.push({ ...(generation ? { generation } : {}), packages })
  }
  return registries
}

const MAX_SNAPSHOT_WRAPPERS = 512
const MAX_SNAPSHOT_PACKAGES = 4096

function collectInstalledWrappersFromDisk(
  agentDir: string,
  cwd?: string
): PrerouterInstalledWrapper[] {
  const wrappers = new Map<string, PrerouterInstalledWrapper>()
  try {
    for (const entry of listWrapperCompositionCatalog({
      agentDir,
      ...(cwd ? { projectDir: cwd } : {})
    })) {
      const manifest = entry.manifest
      if (!manifest?.id) continue
      const rawManifest = manifest as unknown as Record<string, unknown>
      const id = clampText(manifest.id, 256)
      if (!id) continue
      const title = clampText(manifest.name || id, 256) || id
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
      const version =
        typeof rawManifest.version === 'string'
          ? clampText(rawManifest.version, 64) || undefined
          : undefined
      const executionLocality = validSnapshotLocality(rawManifest.executionLocality)
      wrappers.set(id, {
        id,
        title,
        summary: clampText(manifest.summary || '', 512),
        ...(packageId ? { packageId } : {}),
        ...(tags ? { tags } : {}),
        ...(tools ? { tools } : {}),
        ...(version ? { version } : {}),
        source: packageId ? 'official_package' : 'local_custom',
        ...(platforms ? { platforms } : {}),
        ...(executionLocality ? { executionLocality } : {}),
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
      if (manifest.registryStatus === 'retired' || manifest.registryStatus === 'blocked') {
        continue
      }
      const id = clampText(manifest.id, 256)
      if (!id || wrappers.has(id)) continue
      const title = clampText(manifest.name || id, 256) || id
      const rawManifest = manifest as unknown as Record<string, unknown>
      const tags = manifest.shortId ? clampStringList([manifest.shortId], 32, 256) : undefined
      const platforms = clampStringList(rawManifest.platforms, 16, 32)
      const inputs = clampStringList(rawManifest.inputs, 64, 256)
      const outputs = clampStringList(rawManifest.outputs, 64, 256)
      const version =
        typeof rawManifest.version === 'string'
          ? clampText(rawManifest.version, 64) || undefined
          : undefined
      const executionLocality = validSnapshotLocality(rawManifest.executionLocality)
      wrappers.set(id, {
        id,
        title,
        summary: clampText(manifest.summary || '', 512),
        ...(tags ? { tags } : {}),
        ...(version ? { version } : {}),
        source: 'local_custom',
        ...(platforms ? { platforms } : {}),
        ...(executionLocality ? { executionLocality } : {}),
        ...(inputs ? { inputs } : {}),
        ...(outputs ? { outputs } : {})
      })
    }
  } catch {
    // Best-effort legacy wrapper discovery.
  }
  return [...wrappers.values()].slice(0, MAX_SNAPSHOT_WRAPPERS)
}

/**
 * Build a compact, JSON-serializable snapshot of installed wrappers, installed plugins,
 * and cached official catalogs for local and remote capability discovery.
 */
export function buildCapabilityCatalogSnapshot(
  agentDir: string,
  cwd?: string
): CapabilityCatalogSnapshot {
  const installedWrappers = collectInstalledWrappersFromDisk(agentDir, cwd)
  const installedPluginIds = (() => {
    try {
      return listInstalledPlugins({ agentDir, ...(cwd ? { projectDir: cwd } : {}) })
        .filter((plugin) => plugin.enabled)
        .map((plugin) => plugin.id)
        .sort()
    } catch {
      return []
    }
  })()
  const packages = new Map<string, PrerouterCatalogPackage>()
  const registryGenerations: string[] = []
  for (const registry of readDiskCachedRegistries(agentDir)) {
    if (registry.generation) registryGenerations.push(registry.generation)
    for (const pkg of registry.packages) {
      if (packages.size >= MAX_SNAPSHOT_PACKAGES) break
      const type = clampText(pkg.type, 32)
      const id = clampText(pkg.id, 256)
      const title = clampText(pkg.title, 256)
      if (!type || !id || !title) continue
      const key = `${type}:${id}`
      if (packages.has(key)) continue
      const category = pkg.category ? clampText(pkg.category, 64) : undefined
      const version = pkg.version ? clampText(pkg.version, 64) : undefined
      const source = pkg.source ? clampText(pkg.source, 64) : undefined
      const tags = clampStringList(pkg.tags, 32, 128)
      const aliases = clampStringList(pkg.aliases, 32, 128)
      const tools = clampStringList(pkg.tools, 32, 128)
      const platforms = clampStringList(pkg.platforms, 16, 32)
      const executionLocality = validSnapshotLocality(pkg.executionLocality)
      const inputs = clampStringList(pkg.inputs, 64, 256)
      const outputs = clampStringList(pkg.outputs, 64, 256)
      packages.set(key, {
        type,
        id,
        title,
        summary: clampText(pkg.summary, 512),
        ...(category ? { category } : {}),
        ...(version ? { version } : {}),
        ...(source ? { source } : {}),
        ...(tags ? { tags } : {}),
        ...(aliases ? { aliases } : {}),
        ...(tools ? { tools } : {}),
        ...(platforms ? { platforms } : {}),
        ...(executionLocality ? { executionLocality } : {}),
        ...(inputs ? { inputs } : {}),
        ...(outputs ? { outputs } : {})
      })
    }
  }
  const generationParts = [
    ...registryGenerations,
    ...(installedPluginIds.length > 0 ? [`p:${installedPluginIds.join(',')}`] : []),
    `w:${installedWrappers
      .map(
        (w) =>
          `${w.id}@${w.version ?? ''}:${w.source ?? ''}:${w.executionLocality ?? ''}:${(w.tools ?? []).join('/')}:${(w.platforms ?? []).join('/')}:${(w.inputs ?? []).join('/')}:${(w.outputs ?? []).join('/')}:${w.summary}`
      )
      .sort()
      .join(',')}`
  ]
  const generation = createHash('sha256')
    .update(generationParts.join('|'))
    .digest('hex')
    .slice(0, 16)
  return {
    generation,
    installedWrappers,
    ...(installedPluginIds.length > 0 ? { installedPluginIds } : {}),
    catalogPackages: [...packages.values()]
  }
}
