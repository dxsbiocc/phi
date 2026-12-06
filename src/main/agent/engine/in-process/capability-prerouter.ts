import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  prepareCapabilityQuery,
  scorePreparedCapabilityMatch,
  type CapabilityMatchEntry
} from '../../packages/capability-matcher'
import { officialConnectorRegistryDirectory } from '../../packages/official-connector-cache'
import { officialWebsiteRegistryDirectory } from '../../packages/official-website-cache'
import { listWrapperCatalog } from '../../wrappers/catalog'
import { listWrapperCompositionCatalog } from '../../wrappers/composition/discovery'
import type { PreRoutedCapabilityHint } from '../phi-extension/lib/execution-harness'
import type { SessionResourceSnapshot } from './session-resource-input'

export const MIN_PREROUTE_SCORE = 12
export const CAPABILITY_HINT_PREFIX = '<phi_capability_hint>'

const GENERIC_INTERNAL_SKILL_MIN_SCORE = 24
const DEFAULT_MAX_RESULTS = 3
const GENERATION_HASH_RE = /^[a-f0-9]{64}$/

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
}

export interface PrerouterInstalledWrapper {
  id: string
  title: string
  summary: string
  packageId?: string
  tags?: readonly string[]
}

export interface CapabilityCatalogSnapshot {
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

function parseCatalogPackages(raw: unknown): PrerouterCatalogPackage[] {
  if (!isRecord(raw) || !Array.isArray(raw.packages)) return []
  const packages: PrerouterCatalogPackage[] = []
  for (const item of raw.packages) {
    if (!isRecord(item)) continue
    const { type, id, title, summary, category } = item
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
    packages.push({
      type,
      id,
      title,
      summary,
      ...(typeof category === 'string' && category ? { category } : {})
    })
  }
  return packages
}

function readCachedRegistryPackages(cacheRoot: string): readonly PrerouterCatalogPackage[] {
  try {
    const pointerRaw = readFileSync(join(cacheRoot, 'current.json'), 'utf8')
    const pointer: unknown = JSON.parse(pointerRaw)
    if (
      !isRecord(pointer) ||
      typeof pointer.generation !== 'string' ||
      !GENERATION_HASH_RE.test(pointer.generation)
    ) {
      return []
    }
    const { generation } = pointer
    const cached = registryIndexCache.get(cacheRoot)
    if (cached && cached.generation === generation) {
      return cached.packages
    }
    const indexPath = join(cacheRoot, 'generations', generation, 'index.json')
    const indexRaw = readFileSync(indexPath, 'utf8')
    const packages = parseCatalogPackages(JSON.parse(indexRaw) as unknown)
    registryIndexCache.set(cacheRoot, { generation, packages })
    return packages
  } catch {
    return []
  }
}

function readDiskCachedRegistries(agentDir: string): PrerouterCachedRegistry[] {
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
  const registries: PrerouterCachedRegistry[] = []
  for (const root of roots) {
    const packages = readCachedRegistryPackages(root)
    if (packages.length > 0) registries.push({ packages })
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
      const title = clampText(manifest.name || manifest.id, 256) || manifest.id
      const tags = [entry.toolFamily, entry.packageId].filter(
        (value): value is string => typeof value === 'string' && value.length > 0
      )
      wrappers.set(manifest.id, {
        id: manifest.id,
        title,
        summary: clampText(manifest.summary || '', 512),
        ...(entry.packageId ? { packageId: entry.packageId } : {}),
        ...(tags.length > 0 ? { tags } : {})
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
      if (wrappers.has(manifest.id)) continue
      const title = clampText(manifest.name || manifest.id, 256) || manifest.id
      wrappers.set(manifest.id, {
        id: manifest.id,
        title,
        summary: clampText(manifest.summary || '', 512),
        ...(manifest.shortId ? { tags: [manifest.shortId] } : {})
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
  for (const registry of readDiskCachedRegistries(agentDir)) {
    for (const pkg of registry.packages) {
      if (!pkg || !pkg.id || !pkg.type) continue
      const key = `${pkg.type}:${pkg.id}`
      if (packages.has(key)) continue
      packages.set(key, {
        type: clampText(pkg.type, 64),
        id: clampText(pkg.id, 256),
        title: clampText(pkg.title || pkg.id, 256) || pkg.id,
        summary: clampText(pkg.summary || '', 512),
        ...(pkg.category ? { category: clampText(pkg.category, 128) } : {})
      })
      if (packages.size >= MAX_SNAPSHOT_PACKAGES) break
    }
    if (packages.size >= MAX_SNAPSHOT_PACKAGES) break
  }
  return {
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
    const installedWrappers: readonly PrerouterInstalledWrapper[] =
      options.catalogSnapshot !== undefined
        ? options.catalogSnapshot.installedWrappers
        : options.agentDir
          ? collectInstalledWrappersFromDisk(options.agentDir, options.cwd)
          : []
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
      const score = scorePreparedCapabilityMatch(prepared, matchEntry)
      if (score >= MIN_PREROUTE_SCORE) {
        upsertCandidate(
          candidates,
          {
            type: 'wrapper',
            id: wrapper.id,
            title,
            installed: true,
            action: `delegate to Wrapper (wrapper id: ${wrapper.id})`
          },
          score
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
            action: `use xd://${tool.name}`
          },
          score
        )
      }
    }

    // 5. Cached official registries (host-provided snapshot for remote parity, explicit override, or local disk cache)
    const registries: readonly PrerouterCachedRegistry[] =
      options.cachedRegistries !== undefined
        ? options.cachedRegistries
        : options.catalogSnapshot !== undefined
          ? [{ packages: options.catalogSnapshot.catalogPackages }]
          : options.agentDir
            ? readDiskCachedRegistries(options.agentDir)
            : []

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
        const score = scorePreparedCapabilityMatch(prepared, entry)
        if (score >= MIN_PREROUTE_SCORE) {
          upsertCandidate(
            candidates,
            {
              type: pkg.type,
              id: pkg.id,
              title: pkg.title || pkg.id,
              installed: false,
              action: `call capability_search(query="${pkg.id}") then capability_install`
            },
            score
          )
        }
      }
    }

    return [...candidates.values()]
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        if (a.hint.installed !== b.hint.installed) return a.hint.installed ? -1 : 1
        return a.hint.id.localeCompare(b.hint.id)
      })
      .slice(0, maxResults)
      .map((item) => item.hint)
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
    'Pre-matched Phi capabilities for this request (use or verify before writing custom scripts):',
    ...lines,
    '</phi_capability_hint>'
  ].join('\n')
}
