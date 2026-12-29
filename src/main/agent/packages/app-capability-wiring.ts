import { readFileSync, statSync } from 'node:fs'

import type { EnvironmentBuilds } from '../content/environment-builds'
import { remoteAgentTrustStorePath } from '../agents/remote-agent-trust-store'
import { ownsRemoteRuntimeSession } from '../engine/in-process-engine'
import { resolveSessionExecutionProfile } from '../engine/in-process/session-resource-input'
import type { PhiHostRequestContext } from '../engine/types'
import { isRemoteProjectAnchorPath } from '../remote-project-anchor'
import type { McpAuthChoice, McpAuthPrompt } from '../../../shared/agentInteractionTypes'
import { mcpOAuthAuthorizationOrigin } from '../mcp-connectors'
import {
  apiKeyConnector,
  featuredMcpApiKeyStatus,
  type ApiKeyConnectorConfig
} from '../mcp-key-credentials'
import { featuredMcpApiKeyVerifiedStatus } from '../mcp/featured-api-key-verification'
import { parseTarGz } from './archive'
import { capabilityApprovalSummary } from './capability-approval'
import {
  createCapabilityHost,
  type CapabilityHost,
  type CapabilityRunBinding
} from './capability-host'
import {
  createCapabilityService,
  type CapabilityAuthKind,
  type CapabilityAuthReceipt,
  type CapabilityInstallResult,
  type CapabilityServiceDependencies
} from './capability-service'
import { listLocalInstalledCapabilities } from './local-installed-capabilities'
import { markUncacheableLocalCapabilities } from './capability-service-helpers'
import type { LocalInstalledCapability } from './capability-service-types'
import { prepareContentPackageInstall } from './content-source'
import { createExternalSkillService } from './external-skills'
import type {
  InstalledPackage,
  InstallerOptions,
  LocalRegistry,
  RegistryPackageEntry
} from './installer-types'
import { localArchivePath, sha256 } from './installer-utils'
import { parsePackageManifestText, readPackageManifest, type McpPackageManifest } from './manifest'
import { readRegistryManifestAsset } from './manifest-assets'
import { searchOfficialCatalog, wrapperPackageIds } from './official-catalog-api'
import { getOfficialWebsiteWrapperTools } from './official-website-catalog'
import type { LoadedKnownRegistries } from './registries'
import type { PluginInstallJobs } from '../plugins/plugin-install-jobs'
import type { ToolApprovalCapabilityMetadata } from '../tool-approval'

export interface AppCapabilityWiringOptions {
  agentDir: string
  appVersion: string
  getRuntimeRoot: () => string
  loadPackageRegistries: (
    type?: 'skill' | 'plugin' | 'wrapper' | 'mcp'
  ) => Promise<LoadedKnownRegistries>
  officialRegistryFetch: typeof fetch
  officialContentSourceOptions: () => InstallerOptions
  installedPluginNamespace: () => Promise<InstallerOptions['names']>
  environmentBuilds: Pick<EnvironmentBuilds, 'start'>
  pluginInstallJobs?: Pick<PluginInstallJobs, 'begin'>
  confirmAgentModuleInstallation: (
    runtimeSessionId: string,
    summary: string,
    context: PhiHostRequestContext,
    capabilityInstall?: ToolApprovalCapabilityMetadata
  ) => Promise<boolean>
  confirmExternalSkillSearch?: (
    runtimeSessionId: string,
    summary: string,
    context: PhiHostRequestContext
  ) => Promise<boolean>
  promptForMcpAuth: (
    prompt: McpAuthPrompt,
    context?: { originSessionId?: string; signal?: AbortSignal }
  ) => Promise<McpAuthChoice>
  featuredAuthStatus: (id: string, url: string) => Promise<boolean>
  cancelFeaturedAuth?: (id: string) => Promise<unknown>
  featuredApiKeyVerifiedStatus?: (id: string) => Promise<boolean>
  resolveRun: (runtimeSessionId: string, context?: PhiHostRequestContext) => CapabilityRunBinding
  onResourcesChanged: (context: PhiHostRequestContext) => void
  createCapabilityService?: typeof createCapabilityService
  prepareContentPackageInstall?: typeof prepareContentPackageInstall
  searchOfficialCatalog?: typeof searchOfficialCatalog
  listLocalInstalledCapabilities?: CapabilityServiceDependencies['listLocalInstalledCapabilities']
  /**
   * Skills of a remote session's server project. A remote session's cwd is the desktop
   * anchor, which never holds server files, so search cannot find them on disk.
   */
  listRemoteProjectSkills?: (
    cwd: string,
    run?: { readonly phiSessionId?: string; readonly projectId?: string }
  ) => Promise<readonly RemoteProjectSkillSummary[]>
  officialSearchTimeoutMs?: number
}

export interface RemoteProjectSkillSummary {
  name: string
  description: string
  source?: string
  available?: boolean
}

/** Add trusted server-project skills, replacing same-named lower-precedence local entries. */
export function withRemoteProjectSkills(
  local: readonly LocalInstalledCapability[],
  remote: readonly RemoteProjectSkillSummary[]
): LocalInstalledCapability[] {
  const project = remote.filter((skill) => skill.source === 'server-project' && skill.available)
  const names = new Set(project.map((skill) => skill.name))
  return [
    ...local.filter((item) => item.type !== 'skill' || !names.has(item.id)),
    ...project.map((skill): LocalInstalledCapability => ({
      type: 'skill',
      id: skill.name,
      title: skill.name,
      summary: skill.description.trim(),
      enabled: true,
      source: 'project',
      precedence: 30
    }))
  ]
}

const REMOTE_PROJECT_SKILLS_TTL_MS = 60_000

/**
 * Changes whenever skill trust is granted or revoked, and at least once a minute so edits
 * on the server (which invalidate trust by content hash) are picked up without SSH per search.
 */
export function remoteProjectSkillsRevision(agentDir: string, now = Date.now()): string {
  const bucket = Math.floor(now / REMOTE_PROJECT_SKILLS_TTL_MS)
  try {
    const stat = statSync(remoteAgentTrustStorePath(agentDir))
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}:${bucket}`
  } catch {
    return `none:${bucket}`
  }
}

function apiKeyConnectorUrl(id: string): string {
  try {
    return apiKeyConnector(id).url
  } catch {
    return ''
  }
}

function tryApiKeyConnector(id: string, url: string): ApiKeyConnectorConfig | undefined {
  try {
    const config = apiKeyConnector(id)
    return config.url === url ? config : undefined
  } catch {
    return undefined
  }
}

function readArchiveMcpManifest(
  registry: LocalRegistry,
  entry: RegistryPackageEntry
): McpPackageManifest | undefined {
  const archive = readFileSync(localArchivePath(registry, entry.archive))
  if (archive.length !== entry.size || sha256(archive) !== entry.sha256) return undefined
  const manifestFile = parseTarGz(archive).find(
    (item) => item.type === 'file' && item.path === 'phi-package.yaml'
  )
  if (!manifestFile) return undefined
  const parsed = parsePackageManifestText(manifestFile.data.toString('utf8'))
  return parsed.type === 'mcp' && parsed.id === entry.id && parsed.version === entry.version
    ? parsed
    : undefined
}

function readConnectorManifest(params: {
  registry: LocalRegistry
  entry: RegistryPackageEntry
  installed?: InstalledPackage
}): McpPackageManifest | undefined {
  if (params.installed) {
    try {
      const manifest = readPackageManifest(params.installed.dir)
      if (manifest.type === 'mcp') return manifest
    } catch {
      // Fall back to verified registry metadata when the local directory cannot be read.
    }
  }
  try {
    const sidecar = readRegistryManifestAsset(params.registry.dir, params.entry)
    return sidecar?.type === 'mcp' ? sidecar : readArchiveMcpManifest(params.registry, params.entry)
  } catch {
    return undefined
  }
}

async function inspectConnectorAuthStatus(
  params: {
    registry: LocalRegistry
    entry: RegistryPackageEntry
    installed?: InstalledPackage
  },
  options: AppCapabilityWiringOptions,
  checkApiKeyVerified: (id: string) => Promise<boolean>
): Promise<{ authRequired?: CapabilityAuthKind; authenticated?: boolean } | undefined> {
  const manifest = readConnectorManifest(params)
  if (!manifest || manifest.connector.transport !== 'http' || manifest.connector.auth === 'none') {
    return undefined
  }
  if (manifest.connector.auth === 'oauth') {
    const origin = mcpOAuthAuthorizationOrigin(manifest.id, manifest.connector.url)
    if (!origin) return { authRequired: 'oauth', authenticated: false }
    const authenticated = await options
      .featuredAuthStatus(manifest.id, manifest.connector.url)
      .catch(() => false)
    return { authRequired: 'oauth', authenticated }
  }
  const apiKey = tryApiKeyConnector(manifest.id, manifest.connector.url)
  if (!apiKey) return { authRequired: 'api-key', authenticated: false }
  const authenticated = params.installed
    ? await checkApiKeyVerified(manifest.id).catch(() => false)
    : featuredMcpApiKeyStatus(manifest.id, options.agentDir)
  return { authRequired: 'api-key', authenticated }
}

async function promptOAuthConnector(
  manifest: McpPackageManifest & {
    connector: {
      transport: 'http'
      url: string
      auth: 'oauth'
      publisher: string
      homepage?: string
    }
  },
  runtimeSessionId: string,
  context: PhiHostRequestContext,
  options: AppCapabilityWiringOptions,
  assertCurrent: (context: PhiHostRequestContext) => void
): Promise<CapabilityAuthReceipt> {
  const homepageUrl = manifest.connector.homepage
  const authorizationOrigin = mcpOAuthAuthorizationOrigin(manifest.id, manifest.connector.url)
  if (!authorizationOrigin) {
    return {
      id: manifest.id,
      kind: 'oauth',
      status: 'unsupported',
      ...(homepageUrl ? { homepageUrl } : {})
    }
  }
  const already = await options
    .featuredAuthStatus(manifest.id, manifest.connector.url)
    .catch(() => false)
  if (already) return { id: manifest.id, kind: 'oauth', status: 'authenticated' }
  assertCurrent(context)
  const choice = await options.promptForMcpAuth(
    {
      runtimeSessionId,
      kind: 'oauth',
      connector: {
        id: manifest.id,
        title: manifest.title,
        publisher: manifest.connector.publisher,
        authorizationOrigin,
        ...(homepageUrl ? { homepageUrl } : {})
      }
    },
    context
  )
  if (choice.action !== 'authenticated' || context.signal?.aborted) {
    await options.cancelFeaturedAuth?.(manifest.id).catch(() => undefined)
  }
  assertCurrent(context)
  const authenticated =
    choice.action === 'authenticated' &&
    (await options.featuredAuthStatus(manifest.id, manifest.connector.url).catch(() => false))
  return {
    id: manifest.id,
    kind: 'oauth',
    status: authenticated ? 'authenticated' : 'cancelled',
    ...(homepageUrl ? { homepageUrl } : {})
  }
}

async function promptApiKeyConnector(
  manifest: McpPackageManifest & {
    connector: {
      transport: 'http'
      url: string
      auth: 'header'
      publisher: string
      homepage?: string
    }
  },
  context: PhiHostRequestContext,
  options: AppCapabilityWiringOptions,
  checkApiKeyVerified: (id: string) => Promise<boolean>,
  assertCurrent: (context: PhiHostRequestContext) => void
): Promise<CapabilityAuthReceipt> {
  const runtimeSessionId = context.originSessionId!
  const homepageUrl = manifest.connector.homepage
  const apiKey = tryApiKeyConnector(manifest.id, manifest.connector.url)
  if (!apiKey) {
    return {
      id: manifest.id,
      kind: 'api-key',
      status: 'unsupported',
      ...(homepageUrl ? { homepageUrl } : {})
    }
  }
  const already = await checkApiKeyVerified(manifest.id).catch(() => false)
  if (already) return { id: manifest.id, kind: 'api-key', status: 'authenticated' }
  assertCurrent(context)
  const choice = await options.promptForMcpAuth(
    {
      runtimeSessionId,
      kind: 'api-key',
      connector: {
        id: manifest.id,
        title: manifest.title,
        publisher: manifest.connector.publisher,
        obtainUrl: apiKey.apiKey.obtainUrl,
        ...(homepageUrl ? { homepageUrl } : {})
      }
    },
    context
  )
  assertCurrent(context)
  const authenticated =
    choice.action === 'authenticated' && (await checkApiKeyVerified(manifest.id).catch(() => false))
  return {
    id: manifest.id,
    kind: 'api-key',
    status: authenticated ? 'authenticated' : 'cancelled',
    ...(homepageUrl ? { homepageUrl } : {})
  }
}

async function promptInstalledMcpAuth(
  result: Extract<CapabilityInstallResult, { ok: true; installed: true }>,
  context: PhiHostRequestContext,
  options: AppCapabilityWiringOptions,
  checkApiKeyVerified: (id: string) => Promise<boolean>,
  assertCurrent: (context: PhiHostRequestContext) => void
): Promise<void> {
  const runtimeSessionId = context.originSessionId
  if (!runtimeSessionId) return
  const targetIds = new Set([
    ...(result.root.type === 'mcp' ? [result.root.id] : []),
    ...result.usage.filter((item) => item.type === 'mcp').map((item) => item.id)
  ])
  if (targetIds.size === 0) return
  const receipts: CapabilityAuthReceipt[] = []
  for (const pkg of result.packages) {
    if (pkg.type !== 'mcp' || !targetIds.has(pkg.id)) continue
    let manifest: ReturnType<typeof readPackageManifest>
    try {
      manifest = readPackageManifest(pkg.dir)
    } catch {
      continue
    }
    if (manifest.type !== 'mcp' || manifest.connector.transport !== 'http') continue
    if (manifest.connector.auth === 'oauth') {
      receipts.push(
        await promptOAuthConnector(
          manifest as McpPackageManifest & {
            connector: {
              transport: 'http'
              url: string
              auth: 'oauth'
              publisher: string
              homepage?: string
            }
          },
          runtimeSessionId,
          context,
          options,
          assertCurrent
        )
      )
    } else if (manifest.connector.auth === 'header') {
      receipts.push(
        await promptApiKeyConnector(
          manifest as McpPackageManifest & {
            connector: {
              transport: 'http'
              url: string
              auth: 'header'
              publisher: string
              homepage?: string
            }
          },
          context,
          options,
          checkApiKeyVerified,
          assertCurrent
        )
      )
    }
  }
  if (receipts.length > 0) result.authentication = receipts
}

async function resolveOfficialWrapperSuiteIds(
  suite: string | undefined,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<readonly string[] | undefined> {
  if (!suite) return undefined
  const ids = new Set<string>()
  const pageSize = 100
  const maxPages = 5
  for (let page = 1; page <= maxPages; page += 1) {
    const result = await getOfficialWebsiteWrapperTools(
      { group: suite, page, pageSize },
      { fetch: fetchImpl, signal, timeoutMs: 2_500 }
    )
    if (result.status !== 'available') return undefined
    for (const tool of result.data.items) {
      for (const id of wrapperPackageIds({ id: tool.id, path: tool.path })) {
        ids.add(id)
      }
    }
    if (page >= result.data.pageCount) return ids.size > 0 ? [...ids] : undefined
  }
  return ids.size > 0 ? [...ids] : undefined
}

function resolveRunBinding(
  options: AppCapabilityWiringOptions,
  runtimeSessionId: string,
  context: PhiHostRequestContext
): CapabilityRunBinding | undefined {
  try {
    return options.resolveRun(runtimeSessionId, context)
  } catch {
    return undefined
  }
}

function resolveRunCwd(
  options: AppCapabilityWiringOptions,
  runtimeSessionId: string,
  context: PhiHostRequestContext
): string | undefined {
  const binding = resolveRunBinding(options, runtimeSessionId, context)
  return typeof binding?.cwd === 'string' && binding.cwd.trim() ? binding.cwd : undefined
}

function buildRunHint(
  binding: CapabilityRunBinding | undefined
): { phiSessionId?: string; projectId?: string } | undefined {
  if (!binding?.phiSessionId && !binding?.projectId) return undefined
  return {
    ...(binding.phiSessionId ? { phiSessionId: binding.phiSessionId } : {}),
    ...(binding.projectId ? { projectId: binding.projectId } : {})
  }
}

async function listDefaultLocalCapabilities(
  options: AppCapabilityWiringOptions,
  params: { runtimeSessionId: string; type?: 'skill' | 'plugin' | 'wrapper' | 'mcp' },
  context: PhiHostRequestContext
): Promise<readonly LocalInstalledCapability[]> {
  const binding = resolveRunBinding(options, params.runtimeSessionId, context)
  const cwd = typeof binding?.cwd === 'string' && binding.cwd.trim() ? binding.cwd : undefined
  const local = listLocalInstalledCapabilities({
    agentDir: options.agentDir,
    cwd,
    ...(params.type !== undefined ? { type: params.type } : {})
  })
  if (!cwd || (params.type !== undefined && params.type !== 'skill')) return local
  if (!options.listRemoteProjectSkills || !isRemoteProjectAnchorPath(cwd, options.agentDir)) {
    return local
  }
  try {
    const remote = await options.listRemoteProjectSkills(cwd, buildRunHint(binding))
    return withRemoteProjectSkills(local, remote)
  } catch {
    return markUncacheableLocalCapabilities([...local])
  }
}

export function createAppCapabilityWiring(options: AppCapabilityWiringOptions): {
  capabilityHost: CapabilityHost
} {
  const checkApiKeyVerified =
    options.featuredApiKeyVerifiedStatus ?? ((id: string) => featuredMcpApiKeyVerifiedStatus(id))
  const assertCurrent = (context: PhiHostRequestContext): void =>
    capabilityHost.assertCurrent(context)

  const buildService = options.createCapabilityService ?? createCapabilityService
  const prepareInstall = options.prepareContentPackageInstall ?? prepareContentPackageInstall
  const searchOfficial = options.searchOfficialCatalog ?? searchOfficialCatalog

  const capabilityService = buildService({
    agentDir: options.agentDir,
    appVersion: options.appVersion,
    loadRegistries: options.loadPackageRegistries,
    resolveCwd: (runtimeSessionId, context) => resolveRunCwd(options, runtimeSessionId, context),
    cacheLocalByGeneration: options.listLocalInstalledCapabilities === undefined,
    localCapabilitiesRevision: (cwd) =>
      options.listRemoteProjectSkills && cwd && isRemoteProjectAnchorPath(cwd, options.agentDir)
        ? remoteProjectSkillsRevision(options.agentDir)
        : '',
    resolveExecutionProfile: (runtimeSessionId, context) => {
      const cwd = resolveRunCwd(options, runtimeSessionId, context)
      const isSshHost =
        ownsRemoteRuntimeSession(runtimeSessionId) ||
        Boolean(cwd && isRemoteProjectAnchorPath(cwd, options.agentDir))
      return resolveSessionExecutionProfile({ isSshHost })
    },
    listLocalInstalledCapabilities:
      options.listLocalInstalledCapabilities ??
      ((params, context) => listDefaultLocalCapabilities(options, params, context)),
    ...(options.officialSearchTimeoutMs !== undefined
      ? { officialSearchTimeoutMs: options.officialSearchTimeoutMs }
      : {}),
    searchOfficial: (query, type, signal) =>
      searchOfficial(query, type, signal, { fetch: options.officialRegistryFetch }),
    resolveWrapperSuite: ({ suite }, signal) =>
      resolveOfficialWrapperSuiteIds(suite, options.officialRegistryFetch, signal),
    inspectMcpAuth: (params) => inspectConnectorAuthStatus(params, options, checkApiKeyVerified),
    checkIndexMcpAuth: async ({ id, authKind, authUrl, installed }) => {
      if (authKind === 'api-key') {
        const effectiveUrl = authUrl ?? apiKeyConnectorUrl(id)
        const apiKey = tryApiKeyConnector(id, effectiveUrl)
        if (!apiKey) return { authRequired: 'api-key', authenticated: false }
        const authenticated = installed
          ? await checkApiKeyVerified(id).catch(() => false)
          : featuredMcpApiKeyStatus(id, options.agentDir)
        return { authRequired: 'api-key', authenticated }
      }
      if (authUrl) {
        const origin = mcpOAuthAuthorizationOrigin(id, authUrl)
        if (!origin) return { authRequired: 'oauth', authenticated: false }
        const authenticated = await options.featuredAuthStatus(id, authUrl).catch(() => false)
        return { authRequired: 'oauth', authenticated }
      }
      return { authRequired: 'oauth', authenticated: false }
    },
    confirm: (request, context) =>
      options.confirmAgentModuleInstallation(
        request.runtimeSessionId,
        capabilityApprovalSummary(request),
        context,
        { kind: request.root.type, action: request.action }
      ),
    prepare: (registry, request, _options, signal) =>
      prepareInstall(registry, request, {
        ...options.officialContentSourceOptions(),
        fetch: (input, init) =>
          options.officialRegistryFetch(input, {
            ...init,
            signal: signal
              ? AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])])
              : init?.signal
          })
      }),
    installerOptions: async () => ({
      ...options.officialContentSourceOptions(),
      runtimeRoot: options.getRuntimeRoot(),
      names: await options.installedPluginNamespace(),
      build: (descriptor, buildOptions) => options.environmentBuilds.start(descriptor, buildOptions)
    }),
    ...(options.pluginInstallJobs ? { installJobs: options.pluginInstallJobs } : {}),
    assertCurrent
  })

  const externalSkillService = createExternalSkillService({
    agentDir: options.agentDir,
    appVersion: options.appVersion,
    fetch: options.officialRegistryFetch,
    ...(options.confirmExternalSkillSearch
      ? {
          confirmSearch: (request, context) =>
            options.confirmExternalSkillSearch!(request.runtimeSessionId, request.question, context)
        }
      : {}),
    confirm: (request, context) =>
      options.confirmAgentModuleInstallation(request.runtimeSessionId, request.question, context, {
        kind: 'external_skill',
        action: 'install'
      }),
    assertCurrent
  })

  const capabilityHost: CapabilityHost = createCapabilityHost({
    service: capabilityService,
    external: externalSkillService,
    onInstalled: async (result, context) => {
      options.onResourcesChanged(context)
      if (
        result &&
        typeof result === 'object' &&
        'ok' in result &&
        result.ok === true &&
        'installed' in result &&
        result.installed === true
      ) {
        await promptInstalledMcpAuth(
          result as Extract<CapabilityInstallResult, { ok: true; installed: true }>,
          context,
          options,
          checkApiKeyVerified,
          assertCurrent
        )
      }
    },
    resolveRun: options.resolveRun
  })

  return { capabilityHost }
}
