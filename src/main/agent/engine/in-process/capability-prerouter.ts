import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  analyzePreparedCapabilityMatch,
  isSafeToolPrefixMatch,
  normalizeToolFamilyAlias,
  prepareCapabilityQuery,
  scorePreparedCapabilityMatch,
  type CapabilityMatchDetail,
  type CapabilityMatchEntry
} from '../../packages/capability-matcher'
import { officialConnectorRegistryDirectory } from '../../packages/official-connector-cache'
import { officialWebsiteRegistryDirectory } from '../../packages/official-website-cache'
import { listWrapperCatalog } from '../../wrappers/catalog'
import { listWrapperCompositionCatalog } from '../../wrappers/composition/discovery'
import type { PreRoutedCapabilityHint } from '../phi-extension/lib/execution-harness'
import type { SessionResourceSnapshot } from './session-resource-input'

export const MIN_PREROUTE_SCORE = 12
export const WRAPPER_PREROUTE_MIN_SCORE = 16
export const CAPABILITY_HINT_PREFIX = '<phi_capability_hint>'

const GENERIC_INTERNAL_SKILL_MIN_SCORE = 24
const DEFAULT_MAX_RESULTS = 3
const GENERATION_HASH_RE = /^[a-f0-9]{64}$/

const WRAPPER_ID_PREFIX_SEGMENTS = new Set([
  'module',
  'modules',
  'subworkflow',
  'subworkflows',
  'workflow',
  'workflows',
  'pipeline',
  'pipelines',
  'nf',
  'core',
  'local'
])

function extractWrapperIdentitySegments(wrapperId: string): string[] {
  const rawSegments = wrapperId
    .toLowerCase()
    .split(/[-/_]+/)
    .filter(Boolean)
  let start = 0
  while (start < rawSegments.length && WRAPPER_ID_PREFIX_SEGMENTS.has(rawSegments[start])) {
    start += 1
  }
  return rawSegments.slice(start)
}

const NF_CORE_MODULE_ID_RE = /^(?:module-nf-core-|nf-core\/modules\/)/i

function passesWrapperPrerouteThreshold(wrapperId: string, detail: CapabilityMatchDetail): boolean {
  const meetsScore =
    detail.score >= WRAPPER_PREROUTE_MIN_SCORE
      ? detail.matchedId || detail.matchedTitleOrMeta
      : detail.score >= MIN_PREROUTE_SCORE && detail.matchedId
  if (!meetsScore) return false
  if (detail.exactIdMatch) return true

  const segments = extractWrapperIdentitySegments(wrapperId)
  if (segments.length < 2) return true
  const primary = segments[0]

  // nf-core modules follow `<tool>/<subcommand>` (`module-nf-core-<tool>-<subcommand>`):
  // never route on a trailing subcommand + generic summary word unless the tool itself matched.
  if (NF_CORE_MODULE_ID_RE.test(wrapperId)) {
    return detail.matchedIdTerms.some(
      (term) =>
        term === primary ||
        normalizeToolFamilyAlias(term) === primary ||
        (normalizeToolFamilyAlias(primary) !== undefined &&
          normalizeToolFamilyAlias(term) === normalizeToolFamilyAlias(primary))
    )
  }

  if (detail.distinctiveMatchedUnits >= 2) return true
  return detail.matchedIdTerms.some(
    (term) => term === primary || normalizeToolFamilyAlias(term) !== undefined
  )
}

const GENERIC_INTERNAL_SKILLS = new Set(['learn', 'create-wrapper', 'environment-setup'])
const SKIPPED_BUILTIN_AGENTS = new Set([
  'General',
  'PlanInspect',
  'ScientificAudit',
  'PlanStep',
  'Wrapper'
])

export interface PrerouterCatalogPackage {
  type: string
  id: string
  title: string
  summary: string
  category?: string
  version?: string
  source?: string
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
  readonly catalogPackages: readonly PrerouterCatalogPackage[]
}

export interface PrerouterCachedRegistry {
  packages: readonly PrerouterCatalogPackage[]
}

export interface PrerouterMcpTool {
  name: string
  description: string
}

export interface PrerouteCapabilitiesOptions {
  agentDir?: string
  cwd?: string
  snapshot?: SessionResourceSnapshot
  catalogSnapshot?: CapabilityCatalogSnapshot
  cachedRegistries?: readonly PrerouterCachedRegistry[]
  mcpTools?: readonly PrerouterMcpTool[]
  maxResults?: number
}

interface ScoredCandidate {
  hint: PreRoutedCapabilityHint
  score: number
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
      ...(platforms ? { platforms } : {}),
      ...(typeof executionLocality === 'string' && executionLocality ? { executionLocality } : {}),
      ...(inputs ? { inputs } : {}),
      ...(outputs ? { outputs } : {})
    })
  }
  return packages
}

function readCachedRegistryPackages(cacheRoot: string): {
  generation?: string
  packages: readonly PrerouterCatalogPackage[]
} {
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

function readDiskCachedRegistries(
  agentDir: string
): Array<PrerouterCachedRegistry & { readonly generation?: string }> {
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
  const registries: Array<PrerouterCachedRegistry & { readonly generation?: string }> = []
  for (const root of roots) {
    const { generation, packages } = readCachedRegistryPackages(root)
    if (packages.length > 0) registries.push({ ...(generation ? { generation } : {}), packages })
  }
  return registries
}

const MAX_SNAPSHOT_WRAPPERS = 512
const MAX_SNAPSHOT_PACKAGES = 4096

function clampText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized.length <= maxChars ? normalized : normalized.slice(0, maxChars)
}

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
 * Build a compact, JSON-serializable snapshot of desktop-installed wrappers and cached
 * official catalogs so remote kernel sessions pre-route identically to local sessions.
 */
export function buildCapabilityCatalogSnapshot(
  agentDir: string,
  cwd?: string
): CapabilityCatalogSnapshot {
  const installedWrappers = collectInstalledWrappersFromDisk(agentDir, cwd)
  const packages = new Map<string, PrerouterCatalogPackage>()
  const registryGenerations: string[] = []
  for (const registry of readDiskCachedRegistries(agentDir)) {
    if (registry.generation) registryGenerations.push(registry.generation)
    for (const pkg of registry.packages) {
      if (!pkg || !pkg.id || !pkg.type) continue
      const type = clampText(pkg.type, 64)
      const id = clampText(pkg.id, 256)
      if (!type || !id) continue
      const key = `${type}:${id}`
      if (packages.has(key)) continue
      const category = pkg.category ? clampText(pkg.category, 128) || undefined : undefined
      const version = pkg.version ? clampText(pkg.version, 64) || undefined : undefined
      const source = pkg.source ? clampText(pkg.source, 64) || undefined : undefined
      const platforms = clampStringList(pkg.platforms, 16, 32)
      const executionLocality = validSnapshotLocality(pkg.executionLocality)
      const inputs = clampStringList(pkg.inputs, 64, 256)
      const outputs = clampStringList(pkg.outputs, 64, 256)
      packages.set(key, {
        type,
        id,
        title: clampText(pkg.title || id, 256) || id,
        summary: clampText(pkg.summary || '', 512),
        ...(category ? { category } : {}),
        ...(version ? { version } : {}),
        ...(source ? { source } : {}),
        ...(platforms ? { platforms } : {}),
        ...(executionLocality ? { executionLocality } : {}),
        ...(inputs ? { inputs } : {}),
        ...(outputs ? { outputs } : {})
      })
      if (packages.size >= MAX_SNAPSHOT_PACKAGES) break
    }
    if (packages.size >= MAX_SNAPSHOT_PACKAGES) break
  }
  const generationParts = [
    ...registryGenerations,
    `w:${installedWrappers
      .map(
        (w) =>
          `${w.id}@${w.version ?? ''}:${w.source ?? ''}:${w.executionLocality ?? ''}:${(w.platforms ?? []).join('/')}:${(w.inputs ?? []).join('/')}:${(w.outputs ?? []).join('/')}:${w.summary}`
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
    catalogPackages: [...packages.values()]
  }
}

function mcpServerFromToolName(toolName: string): string | undefined {
  if (!toolName.startsWith('mcp__')) return undefined
  const parts = toolName.split('__')
  return parts.length >= 3 && parts[1] ? parts[1] : undefined
}

function upsertCandidate(
  candidates: Map<string, ScoredCandidate>,
  hint: PreRoutedCapabilityHint,
  score: number
): void {
  const key = `${hint.type}:${hint.id}`
  const existing = candidates.get(key)
  if (!existing) {
    candidates.set(key, { hint, score })
    return
  }
  if (hint.installed && !existing.hint.installed) {
    candidates.set(key, { hint, score: Math.max(score, existing.score) })
    return
  }
  if (hint.installed === existing.hint.installed && score > existing.score) {
    candidates.set(key, { hint, score })
  }
}

function resolveInstalledWrappers(
  options: PrerouteCapabilitiesOptions
): readonly PrerouterInstalledWrapper[] {
  if (options.catalogSnapshot !== undefined) return options.catalogSnapshot.installedWrappers
  return options.agentDir ? collectInstalledWrappersFromDisk(options.agentDir, options.cwd) : []
}

function resolveRegistries(
  options: PrerouteCapabilitiesOptions
): readonly PrerouterCachedRegistry[] {
  if (options.cachedRegistries !== undefined) return options.cachedRegistries
  if (options.catalogSnapshot !== undefined) {
    return [{ packages: options.catalogSnapshot.catalogPackages }]
  }
  return options.agentDir ? readDiskCachedRegistries(options.agentDir) : []
}

function rankCandidates(
  candidates: Map<string, ScoredCandidate>,
  maxResults: number
): PreRoutedCapabilityHint[] {
  return [...candidates.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (a.hint.installed !== b.hint.installed) return a.hint.installed ? -1 : 1
      return a.hint.id.localeCompare(b.hint.id)
    })
    .slice(0, maxResults)
    .map((item) => item.hint)
}

const CHANNEL_PREFIX_RE = /^[a-z0-9._-]+::/
const CONDA_CONSTRAINT_RE = /[\s=<>!~[].*$/
const SCRIPT_SUFFIX_RE = /\.(?:pl|py|sh)$/

function normalizeWrapperTerm(rawTerm: string): string {
  return rawTerm
    .trim()
    .toLowerCase()
    .replace(CHANNEL_PREFIX_RE, '')
    .replace(CONDA_CONSTRAINT_RE, '')
    .replace(SCRIPT_SUFFIX_RE, '')
}

const GENERIC_WRAPPER_SEGMENTS = new Set(
  (
    'nf core run cli seq app tool tools bio data mod module pipe pipeline workflow wrapper ' +
    'utils util plot stats stat test check view index sort merge filter convert extract build ' +
    'create update export import report summary query search align count counts'
  ).split(' ')
)

function matchesWrapperSegment(id: string, needle: string | undefined): boolean {
  if (!needle || needle.length < 3 || GENERIC_WRAPPER_SEGMENTS.has(needle)) return false
  return id.split(/[-/]/).includes(needle)
}

function scoreWrapperTermMatch(
  term: string,
  alias: string | undefined,
  entry: { id: string; packageId?: string; tags?: readonly string[] }
): number {
  const id = entry.id.toLowerCase()
  const pkgId = entry.packageId?.toLowerCase()
  if (id === term || pkgId === term) return 100
  if (alias && (id === alias || pkgId === alias)) return 90
  if (isSafeToolPrefixMatch(term, id)) return 75
  if (matchesWrapperSegment(id, term)) return 70
  if (matchesWrapperSegment(id, alias)) return 65
  const tags = entry.tags?.map((tag) => tag.toLowerCase())
  if (!tags) return 0
  return tags.includes(term) || (alias !== undefined && tags.includes(alias)) ? 60 : 0
}

function bestWrapperTermScore(
  normalizedTerms: ReadonlyArray<{ term: string; alias?: string }>,
  entry: { id: string; packageId?: string; tags?: readonly string[] }
): number {
  let best = 0
  for (const { term, alias } of normalizedTerms) {
    const score = scoreWrapperTermMatch(term, alias, entry)
    if (score > best) best = score
  }
  return best
}

function prepareWrapperMatchTerms(
  terms: readonly string[]
): Array<{ term: string; alias?: string }> {
  const normalizedTerms: Array<{ term: string; alias?: string }> = []
  const seenTerms = new Set<string>()
  for (const raw of terms) {
    if (typeof raw !== 'string') continue
    const term = normalizeWrapperTerm(raw)
    if (!term || seenTerms.has(term)) continue
    seenTerms.add(term)
    normalizedTerms.push({ term, alias: normalizeToolFamilyAlias(term) })
  }
  return normalizedTerms
}

function collectInstalledWrapperTermMatches(
  options: PrerouteCapabilitiesOptions,
  normalizedTerms: ReadonlyArray<{ term: string; alias?: string }>,
  candidates: Map<string, ScoredCandidate>
): Set<string> {
  const installedWrapperPackageIds = new Set<string>()
  for (const wrapper of resolveInstalledWrappers(options)) {
    if (!wrapper?.id) continue
    if (wrapper.packageId) installedWrapperPackageIds.add(wrapper.packageId)
    const bestScore = bestWrapperTermScore(normalizedTerms, wrapper)
    if (bestScore === 0) continue
    upsertCandidate(
      candidates,
      {
        type: 'wrapper',
        id: wrapper.id,
        title: wrapper.title || wrapper.id,
        installed: true,
        action: `delegate to Wrapper (wrapper id: ${wrapper.id})`
      },
      bestScore
    )
  }
  return installedWrapperPackageIds
}

function collectCatalogWrapperTermMatches(
  options: PrerouteCapabilitiesOptions,
  normalizedTerms: ReadonlyArray<{ term: string; alias?: string }>,
  installedWrapperPackageIds: ReadonlySet<string>,
  candidates: Map<string, ScoredCandidate>
): void {
  const packages = resolveRegistries(options).flatMap((registry) => registry.packages)
  for (const pkg of packages) {
    if (!pkg || pkg.type !== 'wrapper' || !pkg.id || installedWrapperPackageIds.has(pkg.id)) {
      continue
    }
    const bestScore = bestWrapperTermScore(normalizedTerms, { id: pkg.id })
    if (bestScore === 0) continue
    upsertCandidate(
      candidates,
      {
        type: 'wrapper',
        id: pkg.id,
        title: pkg.title || pkg.id,
        installed: false,
        action: `call capability_search(query="${pkg.id}") then capability_install`
      },
      bestScore
    )
  }
}

/**
 * Zero-network wrapper matcher for mid-run package requests, bash commands, and missing-dep errors.
 * Matches only `wrapper` capabilities using installed wrappers and cached catalog registries.
 */
export function matchWrapperCapabilitiesForTerms(
  terms: readonly string[],
  options: PrerouteCapabilitiesOptions = {}
): PreRoutedCapabilityHint[] {
  try {
    const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS
    if (terms.length === 0 || maxResults <= 0) return []
    const normalizedTerms = prepareWrapperMatchTerms(terms)
    if (normalizedTerms.length === 0) return []

    const candidates = new Map<string, ScoredCandidate>()
    const installedIds = collectInstalledWrapperTermMatches(options, normalizedTerms, candidates)
    collectCatalogWrapperTermMatches(options, normalizedTerms, installedIds, candidates)
    return rankCandidates(candidates, maxResults)
  } catch {
    return []
  }
}

export function prerouteCapabilitiesForPrompt(
  prompt: string,
  options: PrerouteCapabilitiesOptions = {}
): PreRoutedCapabilityHint[] {
  try {
    const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS
    if (!prompt || !prompt.trim() || maxResults <= 0) return []

    const prepared = prepareCapabilityQuery(prompt)
    if (!prepared.trimmed) return []

    const candidates = new Map<string, ScoredCandidate>()

    // 1. Installed skills from session snapshot
    for (const skill of options.snapshot?.skills ?? []) {
      if (!isRecord(skill)) continue
      if (skill.hide === true || skill.disableModelInvocation === true) continue
      const id = typeof skill.name === 'string' ? skill.name.trim() : ''
      if (!id) continue
      const summary = typeof skill.description === 'string' ? skill.description : ''
      const entry: CapabilityMatchEntry = { id, title: id, summary, type: 'skill' }
      const score = scorePreparedCapabilityMatch(prepared, entry)
      const threshold = GENERIC_INTERNAL_SKILLS.has(id)
        ? GENERIC_INTERNAL_SKILL_MIN_SCORE
        : MIN_PREROUTE_SCORE
      if (score >= threshold) {
        upsertCandidate(
          candidates,
          {
            type: 'skill',
            id,
            title: id,
            installed: true,
            action: `read skill://${id}`
          },
          score
        )
      }
    }

    // 2. Installed domain specialists from session snapshot
    for (const agent of options.snapshot?.phiAgents ?? []) {
      if (!agent || typeof agent.name !== 'string' || !agent.name) continue
      if (SKIPPED_BUILTIN_AGENTS.has(agent.name) || agent.invocation === 'host') continue
      const summary = [agent.description, agent.delegation ?? ''].filter(Boolean).join(' ')
      const entry: CapabilityMatchEntry = {
        id: agent.name,
        title: agent.name,
        summary,
        ...(Array.isArray(agent.skills) && agent.skills.length > 0 ? { tags: agent.skills } : {}),
        type: 'agent'
      }
      const score = scorePreparedCapabilityMatch(prepared, entry)
      if (score >= MIN_PREROUTE_SCORE) {
        upsertCandidate(
          candidates,
          {
            type: 'agent',
            id: agent.name,
            title: agent.name,
            installed: true,
            action: `delegate to ${agent.name}`
          },
          score
        )
      }
    }

    // 3. Installed wrappers (host-provided snapshot for remote parity, or local disk discovery)
    const installedWrappers = resolveInstalledWrappers(options)
    const installedWrapperPackageIds = new Set<string>()
    for (const wrapper of installedWrappers) {
      if (!wrapper?.id) continue
      if (wrapper.packageId) installedWrapperPackageIds.add(wrapper.packageId)
      const title = wrapper.title || wrapper.id
      const matchEntry: CapabilityMatchEntry = {
        id: wrapper.id,
        title,
        summary: wrapper.summary || '',
        ...(wrapper.tags && wrapper.tags.length > 0 ? { tags: wrapper.tags } : {}),
        type: 'wrapper'
      }
      const detail = analyzePreparedCapabilityMatch(prepared, matchEntry)
      if (passesWrapperPrerouteThreshold(wrapper.id, detail)) {
        upsertCandidate(
          candidates,
          {
            type: 'wrapper',
            id: wrapper.id,
            title,
            installed: true,
            action: `delegate to Wrapper (wrapper id: ${wrapper.id})`
          },
          detail.score
        )
      }
    }

    // 4. Connected MCP tools
    for (const tool of options.mcpTools ?? []) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue
      const server = mcpServerFromToolName(tool.name)
      const entry: CapabilityMatchEntry = {
        id: tool.name,
        title: tool.name,
        summary: typeof tool.description === 'string' ? tool.description : '',
        ...(server ? { category: server } : {}),
        type: 'mcp'
      }
      const score = scorePreparedCapabilityMatch(prepared, entry)
      if (score >= MIN_PREROUTE_SCORE) {
        upsertCandidate(
          candidates,
          {
            type: 'mcp',
            id: tool.name,
            title: tool.name,
            installed: true,
            action: `call ${tool.name} directly (or capability_activate(tools=["${tool.name}"]) if deferred)`
          },
          score
        )
      }
    }

    // 5. Cached official registries (host-provided snapshot for remote parity, explicit override, or local disk cache)
    const registries = resolveRegistries(options)

    for (const registry of registries) {
      for (const pkg of registry.packages) {
        if (!pkg || !pkg.id || !pkg.type) continue
        if (pkg.type === 'wrapper' && installedWrapperPackageIds.has(pkg.id)) continue
        const entry: CapabilityMatchEntry = {
          id: pkg.id,
          title: pkg.title || pkg.id,
          summary: pkg.summary || '',
          ...(pkg.category ? { category: pkg.category } : {}),
          type: pkg.type
        }
        const detail = analyzePreparedCapabilityMatch(prepared, entry)
        const passes =
          pkg.type === 'wrapper'
            ? passesWrapperPrerouteThreshold(pkg.id, detail)
            : detail.score >= MIN_PREROUTE_SCORE
        if (passes) {
          upsertCandidate(
            candidates,
            {
              type: pkg.type,
              id: pkg.id,
              title: pkg.title || pkg.id,
              installed: false,
              action: `call capability_search(query="${pkg.id}") then capability_install`
            },
            detail.score
          )
        }
      }
    }

    return rankCandidates(candidates, maxResults)
  } catch {
    return []
  }
}

export function formatCapabilityHintBlock(
  hints: readonly PreRoutedCapabilityHint[]
): string | undefined {
  if (hints.length === 0) return undefined
  const lines = hints.map((hint) => {
    const status = hint.installed ? 'installed' : 'available'
    return `- [${status}] ${hint.type}: ${hint.title} (${hint.id}) -> ${hint.action}`
  })
  return [
    CAPABILITY_HINT_PREFIX,
    'Optional pre-matched Phi capabilities (heuristic candidates — inspect workspace data first and weigh fixed pipeline cost/rigidity vs. a flexible custom script before choosing any wrapper; ignore candidates that do not fit the exact subtask):',
    ...lines,
    '</phi_capability_hint>'
  ].join('\n')
}
