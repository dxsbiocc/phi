import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import semver from 'semver'

import type { LocalRegistry, RegistryPackageEntry } from './installer-types'
import type { PackageDependency, PackageRequirements } from './manifest'
import { errorMessage, isRecord, packageVersionKey } from './installer-utils'
import { parseRegistrySignature, verifyRegistryIndex, type TrustedRegistryKey } from './signature'
import { TRUSTED_REGISTRY_KEYS } from './trusted-keys'
import { parseRegistryIconAsset } from './icon-assets'
import { parseRegistryManifestAsset } from './manifest-assets'
import type { CatalogSkillGroup, PackageChangelogEntry } from '../../../shared/packageManagerTypes'
import {
  PACKAGE_CHANGELOG_MAX_SECTIONS,
  PACKAGE_CHANGELOG_NOTES_MAX_LENGTH,
  PACKAGE_CHANGELOG_TOTAL_MAX_LENGTH,
  isValidPackageChangelogDate
} from '../../../shared/packageManagerTypes'
import { MCP_CONNECTOR_OVERVIEW_MAX_LENGTH } from '../../../shared/mcpConnectorCatalog'

export interface ReadRegistryOptions {
  builtin?: boolean
  trustedKeys?: readonly TrustedRegistryKey[]
}

const MAX_CACHED_LOCAL_REGISTRIES = 32
const localRegistryCache = new Map<string, { stamp: string; registry: LocalRegistry }>()

function registryFileStamp(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  } catch {
    return 'missing'
  }
}

export function readRegistry(dir: string, options: ReadRegistryOptions = {}): LocalRegistry {
  const registryDir = resolve(dir)
  const canCache = options.trustedKeys === undefined
  const cacheKey = `${registryDir}\0${options.builtin ? '1' : '0'}`
  const stamp = canCache
    ? `${registryFileStamp(join(registryDir, 'index.json'))}|${registryFileStamp(join(registryDir, 'index.sig.json'))}`
    : ''
  if (canCache && !stamp.startsWith('missing|')) {
    const hit = localRegistryCache.get(cacheKey)
    if (hit && hit.stamp === stamp) {
      return structuredClone(hit.registry)
    }
  }
  let indexBytes: Buffer
  let value: unknown
  try {
    indexBytes = readFileSync(join(registryDir, 'index.json'))
    value = JSON.parse(indexBytes.toString('utf8')) as unknown
  } catch (error) {
    throw new Error(`无法读取本地软件包注册表: ${errorMessage(error)}`)
  }
  const trust = options.builtin
    ? 'builtin'
    : readRegistryTrust(registryDir, indexBytes, options.trustedKeys ?? TRUSTED_REGISTRY_KEYS)
  if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.packages)) {
    throw new Error('本地软件包注册表 index.json 格式无效')
  }
  if (typeof value.generatedAt !== 'string' || !Number.isFinite(Date.parse(value.generatedAt))) {
    throw new Error('本地软件包注册表 generatedAt 无效')
  }
  const packages = value.packages.map((entry, index) => parseRegistryEntry(entry, index))
  const skillGroups =
    value.skillGroups === undefined ? undefined : parseSkillGroups(value.skillGroups)
  const identities = new Set<string>()
  for (const entry of packages) {
    const key = packageVersionKey(entry)
    if (identities.has(key)) throw new Error(`注册表包含重复软件包: ${key}`)
    identities.add(key)
  }
  const built: LocalRegistry = {
    id: registryDir,
    dir: registryDir,
    trust,
    schemaVersion: 1,
    generatedAt: value.generatedAt,
    packages,
    ...(skillGroups ? { skillGroups } : {})
  }
  if (canCache) {
    localRegistryCache.delete(cacheKey)
    if (localRegistryCache.size >= MAX_CACHED_LOCAL_REGISTRIES) {
      const oldest = localRegistryCache.keys().next().value
      if (oldest !== undefined) localRegistryCache.delete(oldest)
    }
    localRegistryCache.set(cacheKey, { stamp, registry: built })
  }
  return structuredClone(built)
}

function readRegistryTrust(
  registryDir: string,
  indexBytes: Buffer,
  trustedKeys: readonly TrustedRegistryKey[]
): 'official' | 'imported' {
  let text: string
  try {
    text = readFileSync(join(registryDir, 'index.sig.json'), 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'imported'
    throw new Error(`无法读取注册表签名文件 index.sig.json: ${errorMessage(error)}`)
  }

  let signature: ReturnType<typeof parseRegistrySignature>
  try {
    signature = parseRegistrySignature(JSON.parse(text) as unknown)
  } catch (error) {
    throw new Error(`注册表签名文件被拒绝: ${errorMessage(error)}`)
  }
  return verifyRegistryIndex(indexBytes, signature, trustedKeys)
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined
}

export function parseRegistryEntry(value: unknown, index: number): RegistryPackageEntry {
  if (!isRecord(value)) throw new Error(`注册表 packages[${index}] 无效`)
  const entry = value as Record<string, unknown>
  if (
    typeof entry.id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,63}$/.test(entry.id) ||
    (entry.type !== 'skill' &&
      entry.type !== 'plugin' &&
      entry.type !== 'wrapper' &&
      entry.type !== 'mcp') ||
    typeof entry.version !== 'string' ||
    !semver.valid(entry.version) ||
    typeof entry.title !== 'string' ||
    entry.title.length < 1 ||
    entry.title.length > 80 ||
    typeof entry.summary !== 'string' ||
    entry.summary.length < 1 ||
    entry.summary.length > 300 ||
    typeof entry.archive !== 'string' ||
    typeof entry.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(entry.sha256) ||
    typeof entry.size !== 'number' ||
    !Number.isSafeInteger(entry.size) ||
    entry.size < 0
  ) {
    throw new Error(`注册表 packages[${index}] 字段无效`)
  }
  if (entry.minAppVersion !== undefined && !semver.valid(String(entry.minAppVersion))) {
    throw new Error(`注册表 packages[${index}].minAppVersion 无效`)
  }
  const dependsOn = parseDependencies(entry.dependsOn, index)
  if (
    entry.directoryAuthBlocked !== undefined &&
    (entry.type !== 'mcp' || typeof entry.directoryAuthBlocked !== 'boolean')
  ) {
    throw new Error(`注册表 packages[${index}].directoryAuthBlocked 无效`)
  }
  const requires = parseRequirements(entry.requires, index)
  let iconAsset: RegistryPackageEntry['iconAsset']
  if (entry.iconAsset !== undefined) {
    try {
      iconAsset = parseRegistryIconAsset(entry.iconAsset)
    } catch {
      throw new Error(`注册表 packages[${index}].iconAsset 无效`)
    }
  }
  const manifestAsset =
    entry.manifestAsset === undefined ? undefined : parseRegistryManifestAsset(entry.manifestAsset)
  if (manifestAsset && entry.type !== 'mcp') {
    throw new Error(`注册表 packages[${index}].manifestAsset 只适用于 connector`)
  }
  const group = parseSkillGroupEntry(entry)
  const overview = parseConnectorOverview(entry, index)
  const changelog = parseChangelog(entry.changelog)
  const routingMeta = parseOptionalRoutingMetadata(entry)
  return {
    id: entry.id,
    type: entry.type,
    version: entry.version,
    title: entry.title,
    summary: entry.summary,
    archive: entry.archive,
    sha256: entry.sha256,
    size: entry.size,
    dependsOn,
    ...(typeof entry.minAppVersion === 'string' ? { minAppVersion: entry.minAppVersion } : {}),
    ...(requires ? { requires } : {}),
    ...(typeof entry.category === 'string' ? { category: entry.category } : {}),
    ...(overview ? { overview } : {}),
    ...(typeof entry.directoryAuthBlocked === 'boolean'
      ? { directoryAuthBlocked: entry.directoryAuthBlocked }
      : {}),
    ...group,
    ...(typeof entry.preview === 'string' ? { preview: entry.preview } : {}),
    ...(iconAsset ? { iconAsset } : {}),
    ...(manifestAsset ? { manifestAsset } : {}),
    ...(changelog ? { changelog } : {}),
    ...routingMeta
  }
}

function sanitizeOptionalStringList(
  value: unknown,
  maxItems: number,
  maxLen: number
): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > maxLen || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= maxItems) break
  }
  return out.length > 0 ? out : undefined
}

const ROUTING_WRAPPER_KINDS = new Set(['module', 'subworkflow', 'workflow'])

function parseOptionalRoutingMetadata(
  entry: Record<string, unknown>
): Partial<RegistryPackageEntry> {
  const out: Partial<RegistryPackageEntry> = {}
  if (typeof entry.wrapperKind === 'string' && ROUTING_WRAPPER_KINDS.has(entry.wrapperKind)) {
    out.wrapperKind = entry.wrapperKind as RegistryPackageEntry['wrapperKind']
  }
  for (const key of [
    'entry',
    'familyId',
    'primaryTool',
    'operation',
    'stage',
    'executionLocality'
  ] as const) {
    const val = entry[key]
    if (typeof val === 'string' && val.trim() && val.length <= 128) {
      out[key] = val.trim()
    }
  }
  for (const key of [
    'requiredSteps',
    'optionalSteps',
    'includedTools',
    'inputs',
    'outputs',
    'aliases',
    'tags',
    'tools',
    'attachTo',
    'platforms'
  ] as const) {
    const list = sanitizeOptionalStringList(entry[key], 64, 160)
    if (list) out[key] = list
  }
  for (const key of ['useWhen', 'avoidWhen'] as const) {
    const list = sanitizeOptionalStringList(entry[key], 3, 240)
    if (list) out[key] = list
  }
  if (typeof entry.authRequired === 'boolean') {
    out.authRequired = entry.authRequired
  }
  return out
}

/**
 * Release notes are optional and versioned data, so a malformed item is dropped instead of
 * rejecting the whole registry entry. A changelog with no valid sections is omitted entirely.
 */
function parseChangelog(value: unknown): PackageChangelogEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: PackageChangelogEntry[] = []
  let total = 0
  for (const item of value) {
    if (entries.length >= PACKAGE_CHANGELOG_MAX_SECTIONS) break
    if (!isRecord(item)) continue
    if (typeof item.version !== 'string' || !semver.valid(item.version)) continue
    if (typeof item.notes !== 'string' || item.notes.trim().length === 0) continue
    if (item.notes.length > PACKAGE_CHANGELOG_NOTES_MAX_LENGTH) continue
    if (total + item.notes.length > PACKAGE_CHANGELOG_TOTAL_MAX_LENGTH) continue
    entries.push({
      version: item.version,
      notes: item.notes,
      ...(typeof item.date === 'string' && isValidPackageChangelogDate(item.date)
        ? { date: item.date }
        : {})
    })
    total += item.notes.length
  }
  return entries.length > 0 ? entries : undefined
}

function parseConnectorOverview(entry: Record<string, unknown>, index: number): string | undefined {
  if (entry.overview === undefined) return undefined
  if (
    entry.type !== 'mcp' ||
    typeof entry.overview !== 'string' ||
    entry.overview.length < 1 ||
    entry.overview.length > MCP_CONNECTOR_OVERVIEW_MAX_LENGTH ||
    entry.overview.trim() !== entry.overview
  ) {
    throw new Error(`注册表 packages[${index}].overview 无效`)
  }
  return entry.overview
}

function validGroupLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 200 &&
    ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
}

function parseSkillGroups(value: unknown): CatalogSkillGroup[] {
  if (!Array.isArray(value) || value.length > 501) throw new Error('注册表 skillGroups 无效')
  const ids = new Set<string>()
  return value.map((group) => {
    if (
      !isRecord(group) ||
      typeof group.id !== 'string' ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(group.id) ||
      ids.has(group.id) ||
      !validGroupLabel(group.label) ||
      !Number.isSafeInteger(group.count) ||
      (group.count as number) < 0
    )
      throw new Error('注册表 skillGroups 字段无效')
    ids.add(group.id)
    return { id: group.id, label: group.label, count: group.count as number }
  })
}

function parseSkillGroupEntry(
  entry: Record<string, unknown>
): Pick<RegistryPackageEntry, 'group' | 'groupLabel' | 'groupOrder'> {
  if (entry.group === undefined && entry.groupLabel === undefined && entry.groupOrder === undefined)
    return {}
  if (
    entry.type !== 'skill' ||
    typeof entry.group !== 'string' ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(entry.group) ||
    !validGroupLabel(entry.groupLabel) ||
    (entry.groupOrder !== undefined &&
      (!Number.isSafeInteger(entry.groupOrder) ||
        (entry.groupOrder as number) < 0 ||
        (entry.groupOrder as number) > 500))
  ) {
    throw new Error('注册表技能 group/groupLabel/groupOrder 无效')
  }
  return {
    group: entry.group,
    groupLabel: entry.groupLabel,
    ...(typeof entry.groupOrder === 'number' ? { groupOrder: entry.groupOrder } : {})
  }
}

function parseDependencies(value: unknown, packageIndex: number): PackageDependency[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`注册表 packages[${packageIndex}].dependsOn 无效`)
  return value.map((dependency, index) => {
    if (
      !isRecord(dependency) ||
      typeof dependency.id !== 'string' ||
      !/^[a-z][a-z0-9-]{1,63}$/.test(dependency.id) ||
      (dependency.type !== 'skill' &&
        dependency.type !== 'plugin' &&
        dependency.type !== 'wrapper' &&
        dependency.type !== 'mcp') ||
      typeof dependency.version !== 'string' ||
      !semver.validRange(dependency.version)
    ) {
      throw new Error(`注册表 packages[${packageIndex}].dependsOn[${index}] 依赖或版本范围无效`)
    }
    return {
      id: dependency.id,
      type: dependency.type,
      version: dependency.version
    }
  })
}

function parseRequirements(value: unknown, packageIndex: number): PackageRequirements | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'coreTools')) {
    throw new Error(`注册表 packages[${packageIndex}].requires 无效`)
  }
  if (value.coreTools === undefined) return {}
  if (
    !Array.isArray(value.coreTools) ||
    value.coreTools.some((tool) => typeof tool !== 'string' || !/^[a-z][a-z0-9_]*$/.test(tool)) ||
    new Set(value.coreTools).size !== value.coreTools.length
  ) {
    throw new Error(`注册表 packages[${packageIndex}].requires.coreTools 无效`)
  }
  return { coreTools: value.coreTools as string[] }
}
