import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

import { getPhiAgentDir } from '../runtime-paths'
import { invalidateCapabilityIndex } from './capability-index-store'
import type { LocalRegistry } from './installer-types'
import { isRecord, sha256 } from './installer-utils'
import { parsePackageManifestText } from './manifest'
import {
  OFFICIAL_CONNECTOR_ORIGIN,
  normalizeConnectorOverview,
  parseCompleteOfficialConnectorManifest
} from './official-connector-client'
import { OFFICIAL_REGISTRY_ID } from './official-registry'
import { readRegistry } from './registry'
import {
  parseRegistryAsset,
  readRegistryAsset,
  registryAssetPath,
  safeRegistryDirectory,
  verifyRegistryAsset
} from './registry-assets'

const CACHE_REVISION = 2
const MAX_INDEX_BYTES = 4 * 1024 * 1024
const verifiedConnectorIndexRevisionCache = new Map<string, number>()
const verifiedConnectorManifestCache = new Map<string, string>()

export function officialConnectorRegistryDirectory(agentDir = getPhiAgentDir()): string {
  return join(resolve(agentDir), 'cache', 'registries', 'phi-connectors-api')
}

export function isOfficialConnectorRegistryDirectory(
  directory: string,
  agentDir = getPhiAgentDir()
): boolean {
  const suffix = relative(officialConnectorRegistryDirectory(agentDir), resolve(directory))
    .split('\\')
    .join('/')
  return suffix === '' || /^generations\/[a-f0-9]{64}$/.test(suffix)
}

function validateOfficialConnectorEntry(
  target: string,
  entry: LocalRegistry['packages'][number]
): void {
  if (
    entry.size > 512 * 1024 ||
    !entry.manifestAsset ||
    typeof entry.directoryAuthBlocked !== 'boolean' ||
    (entry.overview !== undefined && normalizeConnectorOverview(entry.overview) !== entry.overview)
  ) {
    throw new Error('Invalid Connector API package metadata')
  }
  verifyRegistryAsset(target, { path: entry.archive, size: entry.size, sha256: entry.sha256 })
  if (entry.iconAsset) verifyRegistryAsset(target, entry.iconAsset)
  verifyRegistryAsset(target, entry.manifestAsset)
  const manifestCacheKey = `${entry.id}@${entry.version}\0${entry.manifestAsset.path}\0${entry.manifestAsset.sha256}\0${entry.manifestAsset.size}`
  let category = verifiedConnectorManifestCache.get(manifestCacheKey)
  if (category === undefined) {
    const text = readRegistryAsset(target, entry.manifestAsset).toString('utf8')
    const manifest = parsePackageManifestText(text)
    if (
      manifest.type !== 'mcp' ||
      entry.type !== 'mcp' ||
      manifest.id !== entry.id ||
      manifest.version !== entry.version
    ) {
      throw new Error(
        `registry manifest identity mismatch: ${entry.type}:${entry.id}@${entry.version}`
      )
    }
    parseCompleteOfficialConnectorManifest(text)
    category = manifest.connector.category
    verifiedConnectorManifestCache.set(manifestCacheKey, category)
  }
  if (category !== entry.category || entry.dependsOn.length) {
    throw new Error('Connector API catalog metadata does not match the manifest')
  }
}

function readCachedConnectorRevision(
  target: string,
  index: ReturnType<typeof parseRegistryAsset>
): number {
  const indexCacheKey = `${target}\0${index.sha256}\0${index.size}`
  let cachedRevision = verifiedConnectorIndexRevisionCache.get(indexCacheKey)
  if (cachedRevision === undefined) {
    const indexBytes = readRegistryAsset(target, index)
    const value: unknown = JSON.parse(indexBytes.toString('utf8'))
    cachedRevision =
      isRecord(value) && typeof value.connectorApiRevision === 'number'
        ? value.connectorApiRevision
        : -1
    verifiedConnectorIndexRevisionCache.set(indexCacheKey, cachedRevision)
  }
  return cachedRevision
}

export function readOfficialConnectorRegistry(
  directory: string,
  options: { agentDir?: string } = {}
): LocalRegistry {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const root = officialConnectorRegistryDirectory(agentDir)
  if (!isOfficialConnectorRegistryDirectory(directory, agentDir))
    throw new Error('The Connector API directory is outside the managed cache')
  safeRegistryDirectory(agentDir, root)
  let target = resolve(directory)
  if (target === root) {
    const pointer = readSmallJson(root, 'current.json', 1024)
    if (
      !isRecord(pointer) ||
      pointer.version !== 1 ||
      typeof pointer.generation !== 'string' ||
      !/^[a-f0-9]{64}$/.test(pointer.generation)
    )
      throw new Error('Invalid Connector API cache pointer')
    target = join(root, 'generations', pointer.generation)
  }
  safeRegistryDirectory(root, target)
  const metadata = readSmallJson(target, 'connector-source.json', 4096)
  if (
    !isRecord(metadata) ||
    metadata.version !== CACHE_REVISION ||
    metadata.origin !== OFFICIAL_CONNECTOR_ORIGIN
  )
    throw new Error('Invalid Connector API cache origin')
  const index = parseRegistryAsset(metadata.index, MAX_INDEX_BYTES)
  const generation = relative(join(root, 'generations'), target)
  if (index.path !== 'index.json' || index.sha256 !== generation)
    throw new Error('Invalid Connector API cache index identity')
  verifyRegistryAsset(target, index)
  if (readCachedConnectorRevision(target, index) !== CACHE_REVISION)
    throw new Error('Invalid Connector API cache revision')
  const registry = readRegistry(target)
  if (
    registry.packages.length < 1 ||
    registry.packages.length > 500 ||
    registry.packages.some((entry) => entry.type !== 'mcp')
  )
    throw new Error('The Connector API cache does not contain the complete MCP catalog')
  for (const entry of registry.packages) validateOfficialConnectorEntry(target, entry)
  return {
    ...registry,
    id: OFFICIAL_REGISTRY_ID,
    kind: 'official',
    label: 'Phi 官网',
    trust: 'imported',
    status: 'cached',
    source: undefined
  }
}

export function publishOfficialConnectorRegistry(
  registry: LocalRegistry,
  options: { agentDir?: string } = {}
): LocalRegistry {
  const agentDir = options.agentDir ?? getPhiAgentDir()
  const root = officialConnectorRegistryDirectory(agentDir)
  safeRegistryDirectory(root, registry.dir)
  const indexBytes = Buffer.from(
    `${JSON.stringify({ connectorApiRevision: CACHE_REVISION, schemaVersion: 1, generatedAt: registry.generatedAt, packages: registry.packages }, null, 2)}\n`
  )
  if (indexBytes.length > MAX_INDEX_BYTES)
    throw new Error('The Connector API index exceeds the size limit')
  writeFileSync(registryAssetPath(registry.dir, 'index.json'), indexBytes)
  const generation = sha256(indexBytes)
  writeFileSync(
    registryAssetPath(registry.dir, 'connector-source.json'),
    JSON.stringify({
      version: CACHE_REVISION,
      origin: OFFICIAL_CONNECTOR_ORIGIN,
      index: { path: 'index.json', size: indexBytes.length, sha256: generation }
    }),
    { flag: 'wx' }
  )
  safeRegistryDirectory(root, join(root, 'generations'), true)
  const destination = join(root, 'generations', generation)
  if (existsSync(destination)) {
    try {
      readOfficialConnectorRegistry(destination, { agentDir })
    } catch {
      safeRegistryDirectory(root, destination)
      renameSync(destination, join(root, `corrupt-${randomUUID()}`))
      renameSync(registry.dir, destination)
    }
  } else renameSync(registry.dir, destination)
  const verified = readOfficialConnectorRegistry(destination, { agentDir })
  const pointer = registryAssetPath(root, 'current.json')
  const temporary = registryAssetPath(root, `current-${randomUUID()}.json`)
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, generation }), { flag: 'wx' })
    renameSync(temporary, pointer)
  } finally {
    rmSync(temporary, { force: true })
  }
  invalidateCapabilityIndex(agentDir)
  return verified
}

function readSmallJson(root: string, path: string, maxBytes: number): unknown {
  const file = registryAssetPath(root, path)
  if (lstatSync(file).size > maxBytes)
    throw new Error('Connector API cache metadata exceeds the size limit')
  return JSON.parse(readFileSync(file, 'utf8')) as unknown
}
