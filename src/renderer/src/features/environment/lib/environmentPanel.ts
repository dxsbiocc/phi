import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { environmentUi } from './environmentUi'
import { getUiLocale } from '../../../lib/i18n'
import type {
  EnvironmentHostDependency,
  EnvironmentHostTool,
  EnvironmentSnapshot,
  EnvironmentToolState,
  ManagedEnvironmentConsumerKind,
  ManagedEnvironmentEntry,
  ManagedEnvironmentSource,
  ManagedEnvironmentState
} from '../../../../../shared/environmentTypes'
export { formatBuildEstimate, formatEnvironmentSize } from '../../../lib/environmentFormatting'

export type EnvironmentPanelSection = {
  id: 'managed'
  title: string
  items: ManagedEnvironmentEntry[]
}

export type EnvironmentPanelSections = [Extract<EnvironmentPanelSection, { id: 'managed' }>]

export type ManagedEnvironmentHostResources = {
  dependencies: EnvironmentHostDependency[]
  tools: EnvironmentHostTool[]
}

export type InstalledEnvironmentFilter = 'all' | 'builtin' | 'extensions' | 'issues'

const SOURCE_ORDER: Record<ManagedEnvironmentSource, number> = {
  official: 0,
  plugin: 1,
  skill: 2,
  mcp: 3,
  project: 4,
  orphaned: 5
}

const EXTENSION_SOURCES = new Set<ManagedEnvironmentEntry['source']>([
  'plugin',
  'skill',
  'mcp',
  'project'
])

const collatorByLocale = new Map<string, Intl.Collator>()

function getLocaleCollator(locale: string): Intl.Collator {
  let collator = collatorByLocale.get(locale)
  if (!collator) {
    collator = new Intl.Collator(locale)
    collatorByLocale.set(locale, collator)
  }
  return collator
}

const STATE_LABELS: Record<ManagedEnvironmentState, string> = {
  get absent() {
    return environmentUi.notBuilt
  },
  get building() {
    return environmentUi.building2
  },
  get ready() {
    return environmentUi.ready
  },
  get failed() {
    return environmentUi.buildFailed
  },
  get drifted() {
    return environmentUi.repairNeeded
  },
  get unavailable() {
    return environmentUi.notAvailableOnThisPlatform
  }
}

const SOURCE_LABELS: Record<ManagedEnvironmentSource, string> = {
  get official() {
    return environmentUi.phiOfficial
  },
  get plugin() {
    return environmentUi.plugin
  },
  get skill() {
    return environmentUi.skill
  },
  get mcp() {
    return environmentUi.mcp
  },
  get project() {
    return environmentUi.currentProject
  },
  get orphaned() {
    return environmentUi.orphanedEnvironment
  }
}

const CONSUMER_KIND_LABELS: Record<ManagedEnvironmentConsumerKind, string> = {
  get skill() {
    return environmentUi.skill
  },
  get agent() {
    return environmentUi.agent
  },
  get plugin() {
    return environmentUi.plugin
  },
  get mcp() {
    return environmentUi.mcp
  },
  get wrapper() {
    return environmentUi.workflow
  },
  notebook: 'Notebook',
  kernel: 'Kernel'
}

function legacyHostDependencies(snapshot: EnvironmentSnapshot): EnvironmentHostDependency[] {
  return snapshot.tools
    .filter(
      (tool): tool is EnvironmentToolState & { id: EnvironmentHostDependency['id'] } =>
        tool.id === 'docker' || tool.id === 'singularity'
    )
    .map((tool) => ({
      id: tool.id,
      label: tool.label,
      status:
        tool.status === 'ready' ? 'ready' : tool.status === 'invalid' ? 'unavailable' : 'missing',
      path: tool.activePath ?? tool.detectedPath,
      version: tool.detectedVersion,
      detail: tool.detail,
      messages: tool.messages
    }))
}

export function environmentHostResources(
  snapshot: EnvironmentSnapshot | null
): ManagedEnvironmentHostResources {
  if (!snapshot) return { dependencies: [], tools: [] }
  return {
    dependencies: snapshot.hostDependencies?.length
      ? [...snapshot.hostDependencies]
      : legacyHostDependencies(snapshot),
    tools: snapshot.hostTools?.length ? [...snapshot.hostTools] : legacyHostTools(snapshot)
  }
}

export function managedEnvironmentHostResources(
  environment: ManagedEnvironmentEntry,
  snapshot: EnvironmentSnapshot | null
): ManagedEnvironmentHostResources {
  const resources = environmentHostResources(snapshot)
  const wsl = resources.dependencies.filter((dependency) => dependency.id === 'wsl')
  if (environment.ref.startsWith('phi:jupyter@')) {
    return {
      dependencies: [],
      tools: resources.tools.filter((tool) => tool.id === 'jupyter')
    }
  }
  if (environment.ref.startsWith('phi:nextflow@')) {
    return {
      dependencies: [
        ...(environment.runtime === 'wsl2' ? wsl : []),
        ...resources.dependencies.filter(
          (dependency) => dependency.id === 'docker' || dependency.id === 'singularity'
        )
      ],
      tools: resources.tools.filter((tool) => tool.id === 'nextflow')
    }
  }
  if (environment.runtime === 'wsl2') {
    return { dependencies: wsl, tools: [] }
  }
  return { dependencies: [], tools: [] }
}

export function managedEnvironmentWslBlocker(
  resources: ManagedEnvironmentHostResources
): string | null {
  const wsl = resources.dependencies.find((dependency) => dependency.id === 'wsl')
  if (!wsl || wsl.status === 'ready') return null
  return wsl.status === 'missing' ? environmentUi.installWsl2 : environmentUi.initializeWsl2
}

function legacyHostTools(snapshot: EnvironmentSnapshot): EnvironmentHostTool[] {
  return snapshot.tools
    .filter(
      (tool): tool is EnvironmentToolState & { id: EnvironmentHostTool['id'] } =>
        tool.id === 'nextflow' || tool.id === 'jupyter'
    )
    .map((tool) => ({
      id: tool.id,
      label: tool.label,
      status: tool.status,
      management: 'host-unmanaged',
      selected: tool.id === 'nextflow' && tool.source === 'custom' && tool.status === 'ready',
      path: tool.activePath,
      detectedPath: tool.detectedPath,
      version: tool.detectedVersion,
      detail: tool.detail,
      messages: tool.messages
    }))
}

function sortedManaged(items: readonly ManagedEnvironmentEntry[]): ManagedEnvironmentEntry[] {
  if (items.length <= 1) return [...items]
  const collator = getLocaleCollator(getUiLocale())
  return [...items].sort((left, right) => {
    const sourceDifference = SOURCE_ORDER[left.source] - SOURCE_ORDER[right.source]
    if (sourceDifference !== 0) return sourceDifference
    const wslDifference = Number(left.runtime === 'wsl2') - Number(right.runtime === 'wsl2')
    if (wslDifference !== 0) return wslDifference
    return collator.compare(left.label ?? left.ref, right.label ?? right.ref)
  })
}

/** Keeps the panel's product-level grouping independent from its MUI rendering. */
export function buildEnvironmentSections(
  managed: readonly ManagedEnvironmentEntry[]
): EnvironmentPanelSections {
  return [{ id: 'managed', title: environmentUi.environments, items: sortedManaged(managed) }]
}

export function builtinManagedEnvironments(
  managed: readonly ManagedEnvironmentEntry[]
): ManagedEnvironmentEntry[] {
  return sortedManaged(managed.filter((item) => item.source === 'official'))
}

export function installedManagedEnvironments(
  managed: readonly ManagedEnvironmentEntry[]
): ManagedEnvironmentEntry[] {
  return sortedManaged(
    managed.filter((item) => item.state !== 'absent' && item.state !== 'unavailable')
  )
}

/** Unified list below Built-in Environments: all built environments plus extension-declared ones. */
export function unifiedManagedEnvironmentList(
  managed: readonly ManagedEnvironmentEntry[]
): ManagedEnvironmentEntry[] {
  return sortedManaged(
    managed.filter(
      (item) =>
        (item.state !== 'absent' && item.state !== 'unavailable') || item.source !== 'official'
    )
  )
}

function matchesInstalledEnvironmentFilter(
  entry: ManagedEnvironmentEntry,
  filter: InstalledEnvironmentFilter
): boolean {
  if (filter === 'builtin') return entry.source === 'official'
  if (filter === 'extensions') return EXTENSION_SOURCES.has(entry.source)
  if (filter === 'issues') {
    return entry.source === 'orphaned' || entry.state === 'failed' || entry.state === 'drifted'
  }
  return true
}

function buildManagedEnvironmentHaystack(
  entry: ManagedEnvironmentEntry,
  remoteReadyHosts?: readonly string[]
): string {
  const parts: string[] = [entry.ref, entry.envId]
  if (entry.label) parts.push(entry.label)
  if (entry.ownerLabel) parts.push(entry.ownerLabel)
  if (entry.pluginId) parts.push(entry.pluginId)
  if (entry.skillId) parts.push(entry.skillId)
  if (entry.mcpId) parts.push(entry.mcpId)
  if (remoteReadyHosts) {
    for (let i = 0; i < remoteReadyHosts.length; i += 1) parts.push(remoteReadyHosts[i]!)
  }
  for (let i = 0; i < entry.consumers.length; i += 1) {
    const consumer = entry.consumers[i]!
    parts.push(consumer.label || consumer.name)
  }
  return parts.join('\n').toLowerCase()
}

interface PreparedInstalledEnvironmentsIndex {
  readonly length: number
  readonly first: ManagedEnvironmentEntry | undefined
  readonly last: ManagedEnvironmentEntry | undefined
  readonly remoteHostsRef: Readonly<Record<string, readonly string[]>> | undefined
  readonly byFilter: Record<
    InstalledEnvironmentFilter,
    BigramPostingCorpus<ManagedEnvironmentEntry>
  >
}

const preparedInstalledEnvsCache = new WeakMap<
  readonly ManagedEnvironmentEntry[],
  PreparedInstalledEnvironmentsIndex
>()

function getPreparedInstalledEnvironmentsIndex(
  items: readonly ManagedEnvironmentEntry[],
  remoteReadyHostsByRef?: Readonly<Record<string, readonly string[]>>
): PreparedInstalledEnvironmentsIndex {
  const len = items.length
  const first = items[0]
  const last = len > 0 ? items[len - 1] : undefined
  const hit = preparedInstalledEnvsCache.get(items)
  if (
    hit &&
    hit.remoteHostsRef === remoteReadyHostsByRef &&
    hit.length === len &&
    hit.first === first &&
    hit.last === last
  ) {
    return hit
  }

  const haystacks = new WeakMap<ManagedEnvironmentEntry, string>()
  const getHaystack = (entry: ManagedEnvironmentEntry): string => {
    let h = haystacks.get(entry)
    if (h === undefined) {
      h = buildManagedEnvironmentHaystack(entry, remoteReadyHostsByRef?.[entry.ref])
      haystacks.set(entry, h)
    }
    return h
  }

  const builtin: ManagedEnvironmentEntry[] = []
  const extensions: ManagedEnvironmentEntry[] = []
  const issues: ManagedEnvironmentEntry[] = []
  for (let i = 0; i < len; i += 1) {
    const entry = items[i]!
    if (matchesInstalledEnvironmentFilter(entry, 'builtin')) builtin.push(entry)
    if (matchesInstalledEnvironmentFilter(entry, 'extensions')) extensions.push(entry)
    if (matchesInstalledEnvironmentFilter(entry, 'issues')) issues.push(entry)
  }

  const prepared: PreparedInstalledEnvironmentsIndex = {
    length: len,
    first,
    last,
    remoteHostsRef: remoteReadyHostsByRef,
    byFilter: {
      all: buildBigramPostingCorpus(items, getHaystack),
      builtin: buildBigramPostingCorpus(builtin, getHaystack),
      extensions: buildBigramPostingCorpus(extensions, getHaystack),
      issues: buildBigramPostingCorpus(issues, getHaystack)
    }
  }
  preparedInstalledEnvsCache.set(items, prepared)
  return prepared
}

export function filterInstalledManagedEnvironments(
  items: readonly ManagedEnvironmentEntry[],
  filter: InstalledEnvironmentFilter,
  query: string,
  remoteReadyHostsByRef?: Readonly<Record<string, readonly string[]>>
): ManagedEnvironmentEntry[] {
  if (items.length === 0) return []
  const index = getPreparedInstalledEnvironmentsIndex(items, remoteReadyHostsByRef)
  const targetCorpus = index.byFilter[filter]
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return targetCorpus.items as ManagedEnvironmentEntry[]
  return queryBigramPostingCorpus(targetCorpus, normalizedQuery)
}

export function managedEnvironmentStateLabel(state: ManagedEnvironmentState): string {
  return STATE_LABELS[state]
}

export function managedEnvironmentSourceLabel(source: ManagedEnvironmentSource): string {
  return SOURCE_LABELS[source]
}

export function managedEnvironmentConsumerKindLabel(kind: ManagedEnvironmentConsumerKind): string {
  return CONSUMER_KIND_LABELS[kind]
}

export {
  indexRemoteReadyHostsByRef,
  type RemoteHostEnvironmentSummaryInput
} from '../../../lib/remoteEnvironmentCache'
