import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import { getUiLocale } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import { connectorCopy } from './connectorCopy'
import type { McpConnectorSetupProgress } from '../../../../../shared/mcpConnectorCatalog'
import type { McpServerSummary } from '../../../types'
import type {
  ConnectorInstallFilter,
  ConnectorSignInFilter,
  ConnectorSort
} from './featuredConnectorFilters'

export const CUSTOM_CONNECTOR_GROUP = '自建' as const

export interface CustomConnectorServerEntry {
  kind: 'server'
  name: string
  subtitle: string
  origin: typeof connectorCopy.customLocal | typeof connectorCopy.customRemote
  status: typeof resourceUi.enabled | typeof resourceUi.disabled
  enabled: boolean
  server: McpServerSummary
}

export interface CustomConnectorJobEntry {
  kind: 'job'
  name: string
  subtitle: string
  origin: typeof connectorCopy.customLocal
  status:
    typeof connectorCopy.adding | typeof connectorCopy.needsSetup | typeof connectorCopy.addFailed
  job: McpConnectorSetupProgress
}

export type CustomConnectorEntry = CustomConnectorServerEntry | CustomConnectorJobEntry

const collatorByLocale = new Map<string, Intl.Collator>()

function getLocaleCollator(locale: string): Intl.Collator {
  let collator = collatorByLocale.get(locale)
  if (!collator) {
    collator = new Intl.Collator(locale)
    collatorByLocale.set(locale, collator)
  }
  return collator
}

function commandLine(server: McpServerSummary): string {
  return [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')
}

export function mergeCustomConnectorJobs(
  current: readonly McpConnectorSetupProgress[],
  incoming: readonly McpConnectorSetupProgress[]
): McpConnectorSetupProgress[] {
  const byId = new Map(current.map((job) => [job.id, job]))
  for (const job of incoming) {
    if (job.kind !== 'local-stdio') continue
    const existing = byId.get(job.id)
    if (!existing || job.revision >= existing.revision) byId.set(job.id, job)
  }
  return [...byId.values()]
}

export function customConnectorReadySwitchKey(
  progress: McpConnectorSetupProgress,
  page: 'list' | 'detail'
): string | null {
  return progress.kind === 'local-stdio' && progress.phase === 'ready' && page === 'list'
    ? `${progress.id}:${progress.revision}`
    : null
}

export function customConnectorEntries(
  servers: readonly McpServerSummary[],
  jobs: readonly McpConnectorSetupProgress[]
): CustomConnectorEntry[] {
  const collator = getLocaleCollator(getUiLocale())
  const serverEntries: CustomConnectorServerEntry[] = []
  const serverNames = new Set<string>()

  for (let i = 0; i < servers.length; i += 1) {
    const server = servers[i]!
    serverNames.add(server.name)
    if (
      server.userStdio === true ||
      (Boolean(server.url) && !server.packageId && !server.connectorId)
    ) {
      serverEntries.push({
        kind: 'server',
        name: server.name,
        subtitle: server.userStdio ? commandLine(server) : server.url!,
        origin: server.userStdio ? connectorCopy.customLocal : connectorCopy.customRemote,
        status: server.enabled === false ? resourceUi.disabled : resourceUi.enabled,
        enabled: server.enabled !== false,
        server
      })
    }
  }
  if (serverEntries.length > 1) {
    serverEntries.sort((left, right) => collator.compare(left.name, right.name))
  }

  const jobEntries: CustomConnectorJobEntry[] = []
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i]!
    if (
      job.kind !== 'local-stdio' ||
      (job.phase !== 'starting' && job.phase !== 'failed') ||
      serverNames.has(job.id)
    ) {
      continue
    }
    jobEntries.push({
      kind: 'job',
      name: job.title?.trim() || job.id,
      subtitle: job.summary?.trim() || job.id,
      origin: connectorCopy.customLocal,
      status:
        job.phase === 'starting'
          ? connectorCopy.adding
          : job.failureKind === 'needs-setup'
            ? connectorCopy.needsSetup
            : connectorCopy.addFailed,
      job
    })
  }
  if (jobEntries.length > 1) {
    jobEntries.sort((left, right) => {
      const timeDifference = Date.parse(right.job.updatedAt) - Date.parse(left.job.updatedAt)
      if (Number.isFinite(timeDifference) && timeDifference !== 0) return timeDifference
      const revisionDifference = right.job.revision - left.job.revision
      return revisionDifference || collator.compare(left.name, right.name)
    })
  }

  return [...jobEntries, ...serverEntries]
}

interface CachedCustomConnectorCorpus {
  readonly snapshot: readonly CustomConnectorEntry[]
  readonly corpus: BigramPostingCorpus<CustomConnectorEntry>
}

const customConnectorCorpusCache = new WeakMap<
  readonly CustomConnectorEntry[],
  CachedCustomConnectorCorpus
>()

function sameEntryRefs(
  left: readonly CustomConnectorEntry[],
  right: readonly CustomConnectorEntry[]
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function getCustomConnectorCorpus(
  entries: readonly CustomConnectorEntry[]
): BigramPostingCorpus<CustomConnectorEntry> {
  const hit = customConnectorCorpusCache.get(entries)
  if (hit && sameEntryRefs(hit.snapshot, entries)) return hit.corpus
  const corpus = buildBigramPostingCorpus(entries, (entry) =>
    `${entry.name}\n${entry.subtitle}\n${entry.origin}\n${entry.status}`.toLowerCase()
  )
  customConnectorCorpusCache.set(entries, {
    snapshot: entries.slice(),
    corpus
  })
  return corpus
}

export function filterCustomConnectorEntries(
  entries: readonly CustomConnectorEntry[],
  options: {
    query: string
    signIn: ConnectorSignInFilter
    install: ConnectorInstallFilter
    sort: ConnectorSort
  }
): CustomConnectorEntry[] {
  if (entries.length === 0) return []
  if (options.signIn !== 'all' && options.signIn !== '无需登录') return []

  const query = options.query.trim().toLowerCase()
  const predicate =
    options.install === 'all'
      ? undefined
      : (entry: CustomConnectorEntry): boolean => {
          const configured = entry.kind === 'server'
          return options.install === 'added' ? configured : !configured
        }

  const matched = queryBigramPostingCorpus(getCustomConnectorCorpus(entries), query, predicate)
  if (matched.length <= 1) return matched
  if (options.sort === 'name') {
    const collator = getLocaleCollator(getUiLocale())
    return [...matched].sort((left, right) => collator.compare(left.name, right.name))
  }
  if (options.sort === 'added') {
    return [...matched].sort(
      (left, right) => Number(right.kind === 'server') - Number(left.kind === 'server')
    )
  }
  return matched
}
