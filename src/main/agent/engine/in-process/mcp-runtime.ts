import { type CreateAgentSessionResult } from '@oh-my-pi/pi-coding-agent'
import {
  authorizeFeaturedMcp,
  discoverCustomMcpOAuthEndpoints,
  listFeaturedMcpTools
} from '../mcp/featured-mcp-auth'
import {
  cancelConfiguredStdioMcpTools,
  listConfiguredStdioMcpTools
} from '../mcp/configured-stdio-tools'
import { MCPManager } from '../mcp/omp-mcp'
import { acquireEnvironmentLease, type EnvironmentLease } from '../../envs/leases'
import { getRuntimeRoot } from '../../envs/runtime'
import { readMcpConfig } from '../../mcp/package-config'
import { readManagedMarker } from '../../mcp/stdio-environment'
import {
  buildRemoteMcpGuardState,
  buildRemoteMcpProfilePolicy,
  prepareRemoteMcpServerEntry,
  type RemoteMcpProfilePolicy
} from '../../mcp/remote-mcp-policy'
import { mergeRemoteMcpPolicies } from '../../mcp/remote-project-mcp-runtime'
import {
  API_KEY_CONNECTOR_IDS,
  apiKeyConnector,
  featuredApiKeyMcpConfig,
  isFeaturedMcpApiKeyInstalled
} from '../../mcp-key-credentials'
import {
  isMcpConnectorUserDisabled,
  mcpOAuthAuthorizationOrigin,
  readCustomRemoteMcpConnector,
  readRemoteMcpOAuthCredentials,
  readMcpServerEntry
} from '../../mcp-connectors'
import { isRecord, stringValue } from './common'
import { requestHost } from './ipc'
import { getContext } from './runtime-context'
import { handleDesktopMcpRequest } from './desktop-mcp-runtime'
import {
  clearMcpServerBackoff,
  isMcpServerBackedOff,
  mcpConfigFingerprint,
  recordMcpServerFailure,
  recordMcpServerSuccess
} from './mcp-failure-backoff'
import type { CapabilityActivationController } from './capability-activation'
import { normalizeServerAlias, resolveMcpToolIdentity } from './capability-activation-helpers'
import {
  RemoteMcpAccess,
  SessionEntry,
  featuredAuthAbort,
  pendingCustomMcpAuth,
  sessions
} from './state'

function connectResultError(result: unknown, serverName: string): string | undefined {
  if (!isRecord(result)) return undefined
  const errors = result.errors
  if (errors instanceof Map) {
    const msg = errors.get(serverName)
    return typeof msg === 'string' && msg.trim()
      ? msg.trim()
      : errors.has(serverName)
        ? 'unknown error'
        : undefined
  }
  if (isRecord(errors) && typeof errors[serverName] === 'string') {
    const msg = errors[serverName].trim()
    return msg || 'unknown error'
  }
  return undefined
}

export function updateUnavailableMcpServer(
  capabilityController: CapabilityActivationController | undefined,
  serverName: string,
  unavailable: boolean
): void {
  if (!capabilityController) return
  const normalized = serverName.trim()
  if (!normalized) return
  const current = new Set(capabilityController.listUnavailableMcpServers())
  const had = current.has(normalized)
  if (unavailable) {
    if (had) return
    current.add(normalized)
  } else {
    if (!had) return
    current.delete(normalized)
  }
  capabilityController.setUnavailableMcpServers([...current])
}

async function refreshSessionMcpTools(
  result: CreateAgentSessionResult,
  capabilityController: CapabilityActivationController | undefined,
  tools: ReturnType<MCPManager['getTools']>,
  promoteNewlyAdded?: boolean
): Promise<void> {
  if (!capabilityController) {
    await result.session.refreshMCPTools(tools as never)
    return
  }
  await (promoteNewlyAdded === undefined
    ? capabilityController.syncLeasedMcp(tools as never)
    : capabilityController.syncLeasedMcp(tools as never, { promoteNewlyAdded }))
}

async function syncSingleFeaturedApiKey(
  manager: NonNullable<CreateAgentSessionResult['mcpManager']>,
  agentDir: string,
  connectorId: string,
  explicit: boolean,
  capabilityController?: CapabilityActivationController
): Promise<void> {
  const connector = apiKeyConnector(connectorId)
  const existing = manager.getServerConfig(connectorId)
  // Never replace an unrelated project server that happens to use the same name.
  if (existing && (existing.type !== 'http' || existing.url !== connector.url)) return
  if (existing) await manager.disconnectServer(connectorId)
  if (
    !isFeaturedMcpApiKeyInstalled(connectorId, agentDir) ||
    isMcpConnectorUserDisabled(connectorId, agentDir)
  ) {
    updateUnavailableMcpServer(capabilityController, connectorId, false)
    return
  }
  const key = await requestHost('mcp.featuredApiKey', { id: connectorId })
  if (typeof key !== 'string' || !key) {
    updateUnavailableMcpServer(capabilityController, connectorId, false)
    return
  }
  const config = featuredApiKeyMcpConfig(connectorId, key)
  const fingerprint = mcpConfigFingerprint(config)
  // An explicit sync for one connector (key saved, enabled) is a user action: always try it.
  if (!explicit && isMcpServerBackedOff(agentDir, connectorId, fingerprint)) {
    updateUnavailableMcpServer(capabilityController, connectorId, true)
    return
  }
  try {
    const connected = await manager.connectServers({ [connectorId]: config }, {})
    if (connectResultError(connected, connectorId) !== undefined) {
      recordMcpServerFailure(agentDir, connectorId, fingerprint)
      updateUnavailableMcpServer(capabilityController, connectorId, true)
    } else {
      recordMcpServerSuccess(agentDir, connectorId)
      updateUnavailableMcpServer(capabilityController, connectorId, false)
    }
  } catch {
    // A failed connector must not prevent the ordinary chat session from starting.
    recordMcpServerFailure(agentDir, connectorId, fingerprint)
    updateUnavailableMcpServer(capabilityController, connectorId, true)
  }
}

export async function syncFeaturedApiKeysForSession(
  result: CreateAgentSessionResult,
  agentDir: string,
  id?: string,
  remoteMcpAccess?: RemoteMcpAccess,
  capabilityController?: CapabilityActivationController
): Promise<void> {
  const manager = result.mcpManager
  if (!manager) return
  const ids = id ? [id] : API_KEY_CONNECTOR_IDS
  for (const connectorId of ids) {
    await syncSingleFeaturedApiKey(
      manager,
      agentDir,
      connectorId,
      Boolean(id),
      capabilityController
    )
  }
  if (remoteMcpAccess) refreshRemoteMcpAccess(remoteMcpAccess, agentDir, manager.getTools())
  await refreshSessionMcpTools(result, capabilityController, manager.getTools(), Boolean(id))
}

export function refreshRemoteMcpAccess(
  access: RemoteMcpAccess,
  agentDir: string,
  tools: ReturnType<MCPManager['getTools']>
): RemoteMcpProfilePolicy {
  access.state = undefined
  const policy = mergeRemoteMcpPolicies(
    buildRemoteMcpProfilePolicy(readMcpConfig(agentDir), {
      agentDir,
      localProjectAnchor: access.localProjectAnchor
    }),
    access.projectPolicy
  )
  access.state = buildRemoteMcpGuardState(policy, tools, {
    agentDir,
    localProjectAnchor: access.localProjectAnchor
  })
  return policy
}

export type LiveMcpManager = {
  disconnectServer(name: string): Promise<void>
  connectServers(
    configs: Record<string, Record<string, unknown>>,
    sources: Record<string, unknown>,
    onProgress?: unknown,
    startupTimeoutMs?: number
  ): Promise<unknown>
  getTools(): ReturnType<MCPManager['getTools']>
}

export function liveMcpManager(result: CreateAgentSessionResult): LiveMcpManager | undefined {
  const manager = result.mcpManager as Partial<LiveMcpManager> | undefined
  if (
    !manager ||
    typeof manager.disconnectServer !== 'function' ||
    typeof manager.connectServers !== 'function' ||
    typeof manager.getTools !== 'function'
  ) {
    return undefined
  }
  return manager as LiveMcpManager
}

export function injectableServerConfig(
  entry: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (typeof entry.command === 'string') {
    return {
      type: 'stdio',
      command: entry.command,
      ...(Array.isArray(entry.args) ? { args: entry.args } : {}),
      ...(isRecord(entry.env) ? { env: entry.env } : {}),
      ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
      ...(typeof entry.timeout === 'number' ? { timeout: entry.timeout } : {}),
      ...(entry.requestIdFormat === 'number' || entry.requestIdFormat === 'string'
        ? { requestIdFormat: entry.requestIdFormat }
        : {}),
      enabled: true
    }
  }
  if (typeof entry.url !== 'string') return undefined
  return {
    type: entry.type === 'sse' ? 'sse' : 'http',
    url: entry.url,
    enabled: true,
    timeout: typeof entry.timeout === 'number' ? entry.timeout : 10_000
  }
}

async function drainAndDisconnectServer(
  session: SessionEntry,
  name: string,
  manager: LiveMcpManager
): Promise<void> {
  const transports = session.ownedStdioTransports?.get(name)
  if (transports) transports.stopping = true
  try {
    await manager.disconnectServer(name)
  } finally {
    await transports?.drain()
  }
}

export async function disconnectSessionMcpServer(
  session: SessionEntry,
  name: string,
  manager: LiveMcpManager
): Promise<void> {
  await drainAndDisconnectServer(session, name, manager)
  session.mcpLeases?.get(name)?.release()
  session.mcpLeases?.delete(name)
  session.ownedStdioTransports?.delete(name)
}

export function connectorConfigForSession(
  session: SessionEntry,
  entry: Record<string, unknown>,
  manager: LiveMcpManager
): { config?: Record<string, unknown>; reason?: string } {
  const access = session.remoteMcpAccess
  if (!access) return { config: injectableServerConfig(entry) }
  refreshRemoteMcpAccess(access, session.agentDir, manager.getTools())
  const decision = prepareRemoteMcpServerEntry(entry, {
    agentDir: session.agentDir,
    localProjectAnchor: access.localProjectAnchor
  })
  return decision.allowed
    ? { config: injectableServerConfig(decision.entry) }
    : { reason: decision.reason }
}

async function acquireManagedLease(
  agentDir: string,
  marker: ReturnType<typeof readManagedMarker>,
  existing: EnvironmentLease | undefined
): Promise<EnvironmentLease | undefined> {
  if (!marker || existing) return undefined
  if (marker.pending) throw new Error('MCP environment is not ready')
  return acquireEnvironmentLease({ root: getRuntimeRoot(agentDir), envId: marker.envId })
}

function resolveManagedMarker(
  entry: Record<string, unknown>
): ReturnType<typeof readManagedMarker> {
  const marker = readManagedMarker(entry)
  if (!marker && entry.phiManaged !== undefined)
    throw new Error('MCP managed environment metadata is invalid')
  return marker
}

async function reconnectMcpServerFresh(
  session: SessionEntry,
  name: string,
  manager: LiveMcpManager
): Promise<{ disposed: boolean; errorDetail?: string }> {
  const fullManager = session.result.mcpManager
  if (!fullManager) return { disposed: false }
  // Only force a manual restart when connectServers served a cached McpStore snapshot
  // without starting a live upstream; avoid killing and respawning a freshly started server.
  if (fullManager.getServerRuntime(name)?.state === 'running') return { disposed: false }
  const reconnected = await fullManager.reconnectServer(name, { manual: true })
  if (session.disposing) {
    await manager.disconnectServer(name)
    return { disposed: true }
  }
  if (reconnected) return { disposed: false }
  const detail = fullManager.describeServer(name)?.error
  return {
    disposed: false,
    errorDetail: detail || `Failed to reconnect MCP server "${name}"`
  }
}

async function connectConfiguredMcpServer(
  session: SessionEntry,
  name: string,
  spec: {
    entry: Record<string, unknown>
    config: Record<string, unknown>
    updateUnavailable?: boolean
    forceFresh?: boolean
    errorOut?: { message?: string }
  },
  manager: LiveMcpManager
): Promise<boolean> {
  const { entry, config, updateUnavailable = true, forceFresh = false, errorOut } = spec
  const markUnavailable = (failed: boolean): void => {
    if (updateUnavailable && !session.disposing) {
      updateUnavailableMcpServer(session.capabilityController, name, failed)
    }
  }
  const marker = resolveManagedMarker(entry)
  const existing = session.mcpLeases?.get(name)
  // A running session keeps its original installation across package upgrades.
  if (existing && marker && existing.envId !== marker.envId) return false
  let lease: EnvironmentLease | undefined
  try {
    lease = await acquireManagedLease(session.agentDir, marker, existing)
    if (session.disposing) return false
    // OMP's connectServers skips names already in #connections; forceFresh must tear down
    // any live connection first so updated config/env/auth takes effect without a stale reuse.
    if (forceFresh && session.result.mcpManager?.getConnection(name)) {
      await drainAndDisconnectServer(session, name, manager)
      session.ownedStdioTransports?.delete(name)
      if (session.disposing) return false
    }
    const connected = await manager.connectServers({ [name]: config }, {}, undefined, 15_000)
    if (session.disposing) {
      await manager.disconnectServer(name)
      return false
    }
    let errorDetail = connectResultError(connected, name)
    // Explicit connector re-enable must establish a fresh live upstream rather than
    // serving a cached McpStore snapshot without starting the server.
    if (errorDetail === undefined && forceFresh) {
      const refresh = await reconnectMcpServerFresh(session, name, manager)
      if (refresh.disposed) return false
      errorDetail = refresh.errorDetail
    }
    const failed = errorDetail !== undefined
    if (failed && errorOut) errorOut.message = errorDetail
    markUnavailable(failed)
    if (failed) {
      await drainAndDisconnectServer(session, name, manager)
      session.ownedStdioTransports?.delete(name)
    } else if (lease) {
      session.mcpLeases ??= new Map()
      session.mcpLeases.set(name, lease)
      lease = undefined
    }
    return true
  } catch (error) {
    markUnavailable(true)
    await drainAndDisconnectServer(session, name, manager).catch(() => undefined)
    session.ownedStdioTransports?.delete(name)
    throw error
  } finally {
    if (lease) {
      await drainAndDisconnectServer(session, name, manager)
      session.ownedStdioTransports?.delete(name)
      lease.release()
    }
  }
}

async function enableConnectorForSession(
  session: SessionEntry,
  name: string,
  entry: Record<string, unknown>,
  manager: LiveMcpManager
): Promise<boolean> {
  const prepared = connectorConfigForSession(session, entry, manager)
  if (prepared.reason) {
    await disconnectSessionMcpServer(session, name, manager)
    updateUnavailableMcpServer(session.capabilityController, name, true)
    await refreshSessionMcpTools(session.result, session.capabilityController, manager.getTools())
    throw new Error(`${name}：${prepared.reason}`)
  }
  if (!prepared.config) return true
  return connectConfiguredMcpServer(
    session,
    name,
    { entry, config: prepared.config, forceFresh: true },
    manager
  )
}

function resolveConfiguredServerName(
  requestedName: string,
  agentDir: string
): { name: string; entry?: Record<string, unknown> } {
  const direct = readMcpServerEntry(requestedName, agentDir)
  if (direct) return { name: requestedName, entry: direct }
  const target = normalizeServerAlias(requestedName)
  if (!target) return { name: requestedName }
  const servers = readMcpConfig(agentDir).mcpServers
  if (isRecord(servers)) {
    for (const [configuredName, raw] of Object.entries(servers)) {
      if (isRecord(raw) && normalizeServerAlias(configuredName) === target) {
        return { name: configuredName, entry: raw }
      }
    }
  }
  return { name: requestedName }
}

function managerHasToolsForServer(
  tools: ReturnType<MCPManager['getTools']>,
  serverName: string
): boolean {
  const targetAlias = normalizeServerAlias(serverName)
  return tools.some((tool) => {
    const identity = resolveMcpToolIdentity(
      tool as unknown as {
        name: string
        label?: string
        mcpServerName?: unknown
        mcpToolName?: unknown
      }
    )
    return (
      identity.server === serverName ||
      (targetAlias.length > 0 && normalizeServerAlias(identity.server) === targetAlias)
    )
  })
}

/**
 * On-demand connection attempt invoked from `capability_activate` when a configured
 * MCP server is not yet connected in the live session (e.g. startup timeout, backoff,
 * or enabled after session creation). Does NOT call `refreshSessionMcpTools` because
 * the caller (`CapabilityActivationController.activate`) commits promotions atomically.
 */
async function connectFeaturedApiKeyOnDemand(
  session: SessionEntry,
  manager: LiveMcpManager,
  requested: string,
  apiKeyMatch: string,
  errors: Record<string, string>
): Promise<boolean> {
  clearMcpServerBackoff(apiKeyMatch)
  const fullManager = session.result.mcpManager
  if (!fullManager) {
    errors[requested] = `MCP manager is unavailable for featured connector "${apiKeyMatch}".`
    return false
  }
  await syncSingleFeaturedApiKey(fullManager, session.agentDir, apiKeyMatch, true)
  if (!managerHasToolsForServer(manager.getTools(), apiKeyMatch)) {
    errors[requested] = `Failed to connect featured API-key connector "${apiKeyMatch}".`
  }
  return true
}

async function connectConfiguredEntryOnDemand(
  session: SessionEntry,
  manager: LiveMcpManager,
  target: { requested: string; name: string; entry: Record<string, unknown> },
  errors: Record<string, string>
): Promise<boolean> {
  const { requested, name, entry } = target
  if (isMcpConnectorUserDisabled(name, session.agentDir) || entry.enabled === false) {
    errors[requested] = `Connector "${name}" is disabled in Phi settings.`
    return false
  }
  const prepared = connectorConfigForSession(session, entry, manager)
  if (prepared.reason || !prepared.config) {
    errors[requested] = prepared.reason ?? `Connector "${name}" configuration is incomplete.`
    return false
  }
  try {
    const errorOut: { message?: string } = {}
    const connected = await connectConfiguredMcpServer(
      session,
      name,
      {
        entry,
        config: prepared.config,
        updateUnavailable: false,
        forceFresh: !managerHasToolsForServer(manager.getTools(), name),
        errorOut
      },
      manager
    )
    if (!connected && !session.disposing) {
      errors[requested] =
        `Connector "${name}" was upgraded in a newer environment; reopen the session to use it.`
    } else if (!managerHasToolsForServer(manager.getTools(), name)) {
      errors[requested] = errorOut.message
        ? `Failed to connect MCP server "${name}": ${errorOut.message}`
        : `Failed to connect MCP server "${name}" or it exposed no tools.`
    }
  } catch (error) {
    errors[requested] = error instanceof Error ? error.message : String(error)
  }
  return true
}

async function connectSingleRequestedServerOnDemand(
  session: SessionEntry,
  manager: LiveMcpManager,
  rawName: string,
  state: { seenTargets: Set<string>; errors: Record<string, string> }
): Promise<boolean> {
  const requested = rawName.trim()
  if (!requested) return false
  clearMcpServerBackoff(requested)
  const requestedAlias = normalizeServerAlias(requested)
  const apiKeyMatch = API_KEY_CONNECTOR_IDS.find(
    (id) =>
      id === requested || (requestedAlias.length > 0 && normalizeServerAlias(id) === requestedAlias)
  )
  if (apiKeyMatch) {
    if (state.seenTargets.has(`api:${apiKeyMatch}`)) return false
    state.seenTargets.add(`api:${apiKeyMatch}`)
    return connectFeaturedApiKeyOnDemand(session, manager, requested, apiKeyMatch, state.errors)
  }
  const { name, entry } = resolveConfiguredServerName(requested, session.agentDir)
  const targetKey = `mcp:${normalizeServerAlias(name) || name}`
  if (state.seenTargets.has(targetKey)) return false
  state.seenTargets.add(targetKey)
  clearMcpServerBackoff(name)
  if (session.remoteMcpAccess?.projectPolicy?.allowedServerNames.has(name)) {
    if (!managerHasToolsForServer(manager.getTools(), name)) {
      state.errors[requested] =
        `Remote project MCP server "${name}" is not currently connected in this session.`
    }
    return false
  }
  return entry
    ? connectConfiguredEntryOnDemand(session, manager, { requested, name, entry }, state.errors)
    : false
}

export async function connectMcpServersOnDemand(
  session: SessionEntry,
  serverNames: readonly string[],
  signal?: AbortSignal
): Promise<{
  leasedTools?: ReturnType<MCPManager['getTools']>
  errors: Record<string, string>
}> {
  const manager = liveMcpManager(session.result)
  const errors: Record<string, string> = {}
  if (!manager || session.disposing || signal?.aborted) return { errors }
  let attemptedConnection = false
  const seenTargets = new Set<string>()
  for (const rawName of serverNames) {
    if (session.disposing || signal?.aborted) break
    if (
      await connectSingleRequestedServerOnDemand(session, manager, rawName, {
        seenTargets,
        errors
      })
    ) {
      attemptedConnection = true
    }
  }
  if (session.disposing || signal?.aborted || !attemptedConnection) return { errors }
  if (session.remoteMcpAccess) {
    refreshRemoteMcpAccess(session.remoteMcpAccess, session.agentDir, manager.getTools())
  }
  return { leasedTools: manager.getTools(), errors }
}

export async function applyConnectorEnabledForSession(
  session: SessionEntry,
  name: string
): Promise<void> {
  const { result, agentDir } = session
  if (session.disposing) return
  if (API_KEY_CONNECTOR_IDS.includes(name as (typeof API_KEY_CONNECTOR_IDS)[number])) {
    await syncFeaturedApiKeysForSession(
      result,
      agentDir,
      name,
      session.remoteMcpAccess,
      session.capabilityController
    )
    return
  }
  const manager = liveMcpManager(result)
  if (!manager) return
  if (session.remoteMcpAccess?.projectPolicy?.allowedServerNames.has(name)) {
    refreshRemoteMcpAccess(session.remoteMcpAccess, agentDir, manager.getTools())
    await refreshSessionMcpTools(result, session.capabilityController, manager.getTools())
    return
  }
  const entry = readMcpServerEntry(name, agentDir)
  const disabled = isMcpConnectorUserDisabled(name, agentDir) || entry?.enabled === false
  if (disabled || !entry) {
    await disconnectSessionMcpServer(session, name, manager)
    updateUnavailableMcpServer(session.capabilityController, name, false)
  } else if (!(await enableConnectorForSession(session, name, entry, manager))) {
    return
  }
  if (session.remoteMcpAccess) {
    refreshRemoteMcpAccess(session.remoteMcpAccess, agentDir, manager.getTools())
  }
  await refreshSessionMcpTools(
    result,
    session.capabilityController,
    manager.getTools(),
    !disabled && Boolean(entry)
  )
}

export async function applyConnectorEnabled(name: string): Promise<void> {
  await Promise.all(
    [...sessions.values()].map((entry) => applyConnectorEnabledForSession(entry, name))
  )
}

export async function syncFeaturedApiKeys(id?: string): Promise<void> {
  if (id && !API_KEY_CONNECTOR_IDS.includes(id as (typeof API_KEY_CONNECTOR_IDS)[number])) return
  await Promise.all(
    [...sessions.values()].map((entry) =>
      syncFeaturedApiKeysForSession(
        entry.result,
        entry.agentDir,
        id,
        entry.remoteMcpAccess,
        entry.capabilityController
      )
    )
  )
}

const BACKOFF_CLEAR_METHODS = new Set([
  'mcp.syncFeaturedApiKeys',
  'mcp.applyConnectorEnabled',
  'mcp.featuredTools',
  'mcp.authorizeFeatured',
  'mcp.authorizeRemote'
])

/** User-initiated connector actions retry a server at once instead of waiting out its back-off. */
function clearBackoffForRequest(method: string, params: unknown): void {
  if (!isRecord(params) || !BACKOFF_CLEAR_METHODS.has(method)) return
  const name = stringValue(params.name) || stringValue(params.id)
  if (name) clearMcpServerBackoff(name)
}

function paramsRecord(params: unknown): Record<string, unknown> {
  return isRecord(params) ? params : {}
}

async function handleFeaturedToolsRequest(params: unknown): Promise<unknown> {
  const record = paramsRecord(params)
  const id = stringValue(record.id)
  const url = stringValue(record.url)
  const auth = stringValue(record.auth)
  if (!id || !url.startsWith('https://') || !['none', 'oauth', 'header'].includes(auth)) {
    throw new Error('This Connector requires authorization before its tools can be read')
  }
  if (auth === 'oauth' && !mcpOAuthAuthorizationOrigin(id, url)) {
    throw new Error('This Connector does not support sign-in status checks')
  }
  const context = auth === 'oauth' ? await getContext() : undefined
  if (context && !context.auth.hasMcpOAuth(url)) throw new Error(`Sign in to ${id} first`)
  const apiKey = auth === 'header' ? await requestHost('mcp.featuredApiKey', { id }) : undefined
  if (auth === 'header' && (typeof apiKey !== 'string' || !apiKey)) {
    throw new Error(`Save the ${id} API key and add the Connector first`)
  }
  return listFeaturedMcpTools(
    id,
    url,
    context?.authStorage,
    typeof apiKey === 'string' ? apiKey : undefined
  )
}

async function handleFeaturedAuthStatus(params: unknown): Promise<boolean> {
  const record = paramsRecord(params)
  const id = stringValue(record.id)
  const url = stringValue(record.url)
  if (!mcpOAuthAuthorizationOrigin(id, url)) {
    throw new Error('This Connector does not support sign-in status checks')
  }
  const { auth } = await getContext()
  return auth.hasMcpOAuthToken(url)
}

async function handleAuthorizeFeatured(params: unknown): Promise<undefined> {
  const record = paramsRecord(params)
  const id = stringValue(record.id)
  const url = stringValue(record.url)
  if (!mcpOAuthAuthorizationOrigin(id, url)) {
    throw new Error('This Connector does not support OAuth authorization')
  }
  const ctx = await getContext()
  const cancel = new AbortController()
  featuredAuthAbort.set(id, cancel)
  try {
    await authorizeFeaturedMcp(
      url,
      ctx.auth,
      (authUrl) => requestHost('mcp.openAuthUrl', { id, url: authUrl }) as Promise<void>,
      cancel.signal,
      readRemoteMcpOAuthCredentials(id, url, ctx.agentDir || undefined)
    )
  } finally {
    featuredAuthAbort.delete(id)
  }
  return undefined
}

const MCP_REQUEST_HANDLERS: Record<string, (params: unknown) => Promise<unknown> | unknown> = {
  'mcp.configuredStdioTools': (params) => listConfiguredStdioMcpTools(params),
  'mcp.cancelConfiguredStdioTools': (params) => cancelConfiguredStdioMcpTools(params),
  'mcp.featuredTools': handleFeaturedToolsRequest,
  'mcp.syncFeaturedApiKeys': async (params) => {
    const id = stringValue(paramsRecord(params).id)
    await syncFeaturedApiKeys(id || undefined)
    return undefined
  },
  'mcp.applyConnectorEnabled': async (params) => {
    const name = stringValue(paramsRecord(params).name)
    if (name) await applyConnectorEnabled(name)
    return undefined
  },
  'mcp.featuredAuthStatus': handleFeaturedAuthStatus,
  'mcp.cancelFeaturedAuth': (params) => {
    featuredAuthAbort.get(stringValue(paramsRecord(params).id))?.abort('Authorization cancelled')
    return undefined
  },
  'mcp.authorizeFeatured': handleAuthorizeFeatured
}

const DESKTOP_MCP_METHODS = new Set([
  'mcp.desktopCreate',
  'mcp.desktopCall',
  'mcp.desktopCancel',
  'mcp.desktopClose'
])

function dispatchMcpRequest(method: string, params: unknown): Promise<unknown> | unknown {
  if (DESKTOP_MCP_METHODS.has(method)) return handleDesktopMcpRequest(method, params)
  if (Object.hasOwn(MCP_REQUEST_HANDLERS, method)) return MCP_REQUEST_HANDLERS[method](params)
  throw new Error(`Unknown OMP worker method: ${method}`)
}

type CustomOAuthEndpoints = Awaited<ReturnType<typeof discoverCustomMcpOAuthEndpoints>>

export async function handleMcpRequest(method: string, params: unknown): Promise<unknown> {
  clearBackoffForRequest(method, params)
  switch (method) {
    case 'mcp.prepareRemoteAuth':
      return (async () => {
        const rec = isRecord(params) ? params : {}
        const connector = readCustomRemoteMcpConnector(stringValue(rec.name))
        const attemptId = stringValue(rec.attemptId)
        if (!attemptId || attemptId.length > 100)
          throw new Error('Invalid Connector authorization request')
        if (pendingCustomMcpAuth.has(connector.name))
          throw new Error('Authorization for this Connector is already in progress')
        const cancel = new AbortController()
        let endpoints: CustomOAuthEndpoints | undefined
        const pending = { attemptId, connector, cancel, endpoints }
        pendingCustomMcpAuth.set(connector.name, pending)
        try {
          endpoints = await discoverCustomMcpOAuthEndpoints(connector.url, cancel.signal)
          pending.endpoints = endpoints
          return { serverUrl: connector.url, authorizationUrl: endpoints.authorizationUrl }
        } catch (error) {
          const key = connector.name
          if (pendingCustomMcpAuth.get(key) === pending) pendingCustomMcpAuth.delete(key)
          throw error
        }
      })()
    case 'mcp.cancelRemoteAuth': {
      const rec = isRecord(params) ? params : {}
      const name = stringValue(rec.name)
      const pending = pendingCustomMcpAuth.get(name)
      if (pending?.attemptId === stringValue(rec.attemptId)) {
        pending.cancel.abort('Authorization cancelled')
        pendingCustomMcpAuth.delete(name)
      }
      return undefined
    }
    case 'mcp.authorizeRemote':
      return (async () => {
        const rec = isRecord(params) ? params : {}
        const name = stringValue(rec.name)
        const pending = pendingCustomMcpAuth.get(name)
        if (!pending?.endpoints || pending.attemptId !== stringValue(rec.attemptId))
          throw new Error('Connector authorization preparation expired. Try again.')
        const CHANGED = 'Connector configuration changed. Authorize again.'
        const FAIL = 'Connector authorization failed. Check the client details and try again.'
        const prev = JSON.stringify(pending.connector)
        const { attemptId, endpoints } = pending
        const sig = pending.cancel.signal
        const mapError = (error: unknown): Error => {
          const m = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
          if (sig.aborted || /Authorization cancelled|授权已取消/.test(m))
            return new Error('Authorization cancelled')
          if (/Authorization timed out|授权已超时/.test(m))
            return new Error('Authorization timed out')
          if (m === CHANGED || m === '连接器配置已变化，请重新授权') return new Error(CHANGED)
          // Provider errors can echo submitted client credentials. Keep those in neither IPC nor logs.
          return new Error(FAIL)
        }
        try {
          const c = readCustomRemoteMcpConnector(name)
          if (JSON.stringify(c) !== prev || c.url !== rec.serverUrl) throw new Error(CHANGED)
          if (sig.aborted) throw new Error('Authorization cancelled')
          const { auth } = await getContext()
          const open = (url: string): Promise<void> =>
            requestHost('mcp.openCustomAuthUrl', { name, attemptId, url }) as Promise<void>
          const onStore = (): void => {
            if (JSON.stringify(readCustomRemoteMcpConnector(name)) !== prev)
              throw new Error(CHANGED)
          }
          await authorizeFeaturedMcp(c.url, auth, open, sig, c.oauth, endpoints, onStore)
        } catch (error) {
          throw mapError(error)
        } finally {
          if (pendingCustomMcpAuth.get(name) === pending) pendingCustomMcpAuth.delete(name)
        }
        return undefined
      })()
    default:
      return dispatchMcpRequest(method, params)
  }
}
