import type { CustomTool } from '@oh-my-pi/pi-coding-agent'
import type { PhiTool, PhiToolResult } from '../types'
import {
  CAPABILITY_ACTIVATE_TOOL_NAME,
  parseMcpToolName,
  type CapabilityMcpToolSummary
} from '../phi-extension/lib/capabilities-block'
import type { CapabilityDiagnosticsCollector } from '../phi-extension/lib/capability-diagnostics'
import type { DesktopMcpHostTools } from './desktop-mcp-host-tools'
import { isRecord } from './common'

export interface CapabilityActivationController {
  readonly threshold: number
  readonly maxActiveNativeMcp: number
  /** Current revision counter; increments on every state mutation for O(1) prompt caching. */
  getRevision(): number
  /** Bump revision when external capability state (wrappers, skills, agents) changes. */
  markChanged(): void
  /** Stores initial desktop MCP tools before session creation and determines direct exposure. */
  setInitialDesktopMcp(handle: DesktopMcpHostTools | undefined): void
  /** Stores initial leased MCP tools before session creation. */
  setInitialLeasedMcp(tools: readonly CustomTool[]): void
  /** Returns desktop MCP tools that should be included in `createAgentSession`'s initial `customTools`. */
  getInitialActiveDesktopTools(): PhiTool[]
  /** Returns leased MCP tools (wrapped `essential`) to push via `refreshMCPTools` on startup. */
  getInitialActiveLeasedTools(): CustomTool[]
  /** Synchronizes a refreshed desktop MCP binding, optionally auto-promoting specific tools. */
  syncDesktopMcp(
    handle: DesktopMcpHostTools | undefined,
    options?: {
      promoteNewlyAdded?: boolean
      promoteNames?: readonly string[]
      signal?: AbortSignal
    }
  ): Promise<SyncMcpResult>
  /** Synchronizes updated leased MCP tools (e.g. `onToolsChanged` or connector toggle). */
  syncLeasedMcp(
    tools: readonly CustomTool[],
    options?: {
      promoteNewlyAdded?: boolean
      promoteNames?: readonly string[]
      signal?: AbortSignal
    }
  ): Promise<SyncMcpResult>
  /** Records unavailable/failed/backoff MCP server names for `<phi_capabilities>` rendering. */
  setUnavailableMcpServers(servers: readonly string[]): void
  /** Lists unavailable MCP server names in deterministic sorted order. */
  listUnavailableMcpServers(): string[]
  /** Monotonically promotes deferred MCP tools by tool name or server name to top-level native tools. */
  activate(
    request: { tools?: readonly string[]; servers?: readonly string[] },
    signal?: AbortSignal
  ): Promise<CapabilityActivationResult>
  /** Auto-promotes newly installed MCP tools to top-level native tools (subject to `maxActiveNativeMcp`). */
  promoteNewlyInstalled(
    toolNames: readonly string[],
    signal?: AbortSignal
  ): Promise<CapabilityActivationResult>
  /** Current MCP summaries for rendering `<phi_capabilities>`. */
  listMcpSummaries(): CapabilityMcpToolSummary[]
  /** Current desktop MCP tool names (for conflict filtering and diffing). */
  getDesktopToolNames(): Set<string>
  /** Active desktop MCP tools eligible for controlled child-session proxying (§2.3). */
  listActiveDesktopToolsForProxy(): PhiTool[]
  /** Active worker-local (leased) MCP tools eligible for controlled child-session proxying (§2.3). */
  listActiveLeasedToolsForProxy(): PhiTool[]
  /** Closes the currently held desktop MCP binding, if any. */
  closeDesktopMcp(): Promise<void>
  /** Snapshot & restore of monotonically activated MCP tool names (for Plan Mode transitions). */
  snapshotActivatedNames(): string[]
  restoreActivatedNames(names: readonly string[], signal?: AbortSignal): Promise<void>
  /** Builds the first-class native `capability_activate` tool bound to this controller. */
  buildActivateTool(): PhiTool
}

export interface CapabilityActivationResult {
  activated: string[]
  alreadyActive: string[]
  notFound: string[]
  deferredDueToCap?: string[]
  connectErrors?: Record<string, string>
}

export interface SyncMcpResult {
  total: number
  active: string[]
  deferred: string[]
  skipped: string[]
  deferredDueToCap?: string[]
}

export interface CapabilityActivationControllerOptions {
  /** Maximum MCP tool count exposed directly as top-level native tools without activation. */
  threshold?: number
  /** Soft cap on active top-level native MCP tools enforced on bulk/auto promotions. */
  maxActiveNativeMcp?: number
  /** Registers desktop/extension PhiTools (already marked `essential`) into the live session. */
  registerDesktopTools?: (tools: readonly PhiTool[], signal?: AbortSignal) => Promise<string[]>
  /** Retires desktop MCP tools that disappeared from the connected catalog. */
  retireDesktopTools?: (names: readonly string[], signal?: AbortSignal) => Promise<void>
  /** Replaces the active leased MCP tools in OMP's session registry. */
  refreshLeasedMcpTools?: (tools: CustomTool[], signal?: AbortSignal) => Promise<void>
  /** Optional on-demand connector invoked by `activate()` for configured but not-yet-connected MCP servers. */
  connectMcpServers?: (
    servers: readonly string[],
    signal?: AbortSignal
  ) => Promise<{
    leasedTools?: readonly CustomTool[]
    errors?: Record<string, string>
  }>
  /** Optional callback invoked whenever the active/available MCP catalog changes. */
  onStateChanged?: () => void
  /** Optional predicate indicating whether Plan Mode is currently active (suppresses live MCP tool pushes). */
  isPlanModeActive?: () => boolean
  /** Optional non-blocking diagnostics collector for capability mutation telemetry. */
  diagnostics?: CapabilityDiagnosticsCollector
}

/**
 * Wraps an OMP `CustomTool` (including class instances like `MCPTool` with
 * prototype methods or ES private fields) so `loadMode` is `'essential'`
 * without mutating upstream objects or losing `this` bindings.
 */
export function ensureEssentialCustomTool<T extends { loadMode?: string }>(tool: T): T {
  if (tool.loadMode === 'essential') return tool
  return new Proxy(tool, {
    get(target, prop) {
      if (prop === 'loadMode') return 'essential'
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

export function ensureEssentialPhiTool(tool: PhiTool): PhiTool {
  if (tool.loadMode === 'essential') return tool
  return { ...tool, loadMode: 'essential' }
}

/**
 * Filters a Plan Mode `previousTools` snapshot before `setActiveToolsByName`,
 * keeping all non-MCP tools and only MCP tools that are currently live and active.
 */
export function filterPlanRestoredTools(
  tools: readonly string[],
  controller?: { listMcpSummaries(): CapabilityMcpToolSummary[] }
): string[] {
  if (!controller) return [...tools]
  const liveActiveMcp = new Set(
    controller
      .listMcpSummaries()
      .filter((item) => item.active)
      .map((item) => item.name)
  )
  return tools.filter((name) => !name.startsWith('mcp__') || liveActiveMcp.has(name))
}

export function stableCompare(a: string, b: string): number {
  return a.localeCompare(b, 'en')
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => stableCompare(a, b))
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableJson(entryValue)}`).join(',')}}`
}

export function desktopToolSchemaFingerprint(tool: PhiTool): string {
  return stableJson({
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters
  })
}

export function normalizeServerAlias(server: string): string {
  return server
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}

export function resolveMcpToolIdentity(tool: {
  name: string
  label?: string
  mcpServerName?: unknown
  mcpToolName?: unknown
}): { server: string; tool: string } {
  const server = typeof tool.mcpServerName === 'string' ? tool.mcpServerName.trim() : ''
  const shortTool = typeof tool.mcpToolName === 'string' ? tool.mcpToolName.trim() : ''
  if (server && shortTool) {
    return { server, tool: shortTool }
  }
  return parseMcpToolName(tool.name, tool.label)
}

function addIndexedValue(index: Map<string, Set<string>>, key: string, value: string): void {
  if (!key) return
  let bucket = index.get(key)
  if (!bucket) {
    bucket = new Set<string>()
    index.set(key, bucket)
  }
  bucket.add(value)
}

export function sameLeasedSelection(
  nextEntries: readonly (readonly [string, CustomTool])[],
  previous: ReadonlyMap<string, CustomTool>
): boolean {
  if (nextEntries.length !== previous.size) return false
  for (const [name, tool] of nextEntries) {
    if (previous.get(name) !== tool) return false
  }
  return true
}

export function resolveRequestedMcpToolNames(
  desktopTools: ReadonlyMap<string, PhiTool>,
  leasedTools: ReadonlyMap<string, CustomTool>,
  request: {
    tools?: readonly string[]
    servers?: readonly string[]
  }
): { explicitMatched: string[]; serverMatched: string[]; notFound: string[] } {
  const available = new Set<string>([...desktopTools.keys(), ...leasedTools.keys()])
  const byServer = new Map<string, Set<string>>()
  const byShortName = new Map<string, Set<string>>()
  const byAlias = new Map<string, Set<string>>()
  for (const name of available) {
    const toolObj = desktopTools.get(name) ?? leasedTools.get(name)
    const identity = resolveMcpToolIdentity(
      (toolObj as unknown as {
        name: string
        label?: string
        mcpServerName?: unknown
        mcpToolName?: unknown
      }) ?? { name }
    )
    addIndexedValue(byServer, identity.server, name)
    const sanitizedServer = normalizeServerAlias(identity.server)
    if (sanitizedServer && sanitizedServer !== identity.server) {
      addIndexedValue(byServer, sanitizedServer, name)
    }

    addIndexedValue(byShortName, identity.tool, name)

    addIndexedValue(byAlias, `mcp__${identity.server}__${identity.tool}`, name)
    if (sanitizedServer && sanitizedServer !== identity.server) {
      addIndexedValue(byAlias, `mcp__${sanitizedServer}__${identity.tool}`, name)
    }
  }

  const explicitMatched = new Set<string>()
  const serverMatched = new Set<string>()
  const notFound: string[] = []

  for (const rawTool of request.tools ?? []) {
    const candidate = rawTool.trim()
    if (!candidate) continue
    if (available.has(candidate)) {
      explicitMatched.add(candidate)
      continue
    }
    // Allow double-underscore alias (e.g. `mcp__pubmed__search_articles`) to resolve to wire name.
    const aliasMatches = byAlias.get(candidate)
    if (aliasMatches && aliasMatches.size === 1) {
      explicitMatched.add([...aliasMatches][0]!)
      continue
    }
    // Allow activating by unambiguous bare tool suffix (e.g. `search_articles`).
    const shortMatches = byShortName.get(candidate)
    if (shortMatches && shortMatches.size === 1) {
      explicitMatched.add([...shortMatches][0]!)
      continue
    }
    notFound.push(candidate)
  }

  for (const rawServer of request.servers ?? []) {
    const server = rawServer.trim()
    if (!server) continue
    const serverTools = byServer.get(server) ?? byServer.get(normalizeServerAlias(server))
    if (serverTools && serverTools.size > 0) {
      for (const toolName of serverTools) {
        if (!explicitMatched.has(toolName)) serverMatched.add(toolName)
      }
    } else {
      notFound.push(server)
    }
  }

  return {
    explicitMatched: [...explicitMatched].sort(stableCompare),
    serverMatched: [...serverMatched].sort(stableCompare),
    notFound
  }
}

function formatActivationDetails(
  result: CapabilityActivationResult,
  maxActiveNativeMcp: number
): CapabilityActivationResult & { note?: string } {
  const notes: string[] = []
  if (result.deferredDueToCap && result.deferredDueToCap.length > 0) {
    notes.push(
      `Active native MCP tool cap (${maxActiveNativeMcp}) reached; ${result.deferredDueToCap.length} tool(s) remain deferred. Call \`${CAPABILITY_ACTIVATE_TOOL_NAME}\` with explicit \`tools: [...]\` names to activate only the specific tools you need.`
    )
  }
  if (result.connectErrors && Object.keys(result.connectErrors).length > 0) {
    notes.push(
      'On-demand connection failed for the server(s) in `connectErrors`. Do not read `~/.phi/` MCP config files or call MCP endpoints manually via `bash`/`curl`; report the failure and ask the user to check Connector settings or authentication.'
    )
  }
  return notes.length > 0 ? { ...result, note: notes.join(' ') } : result
}

function stringArrayParam(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined
}

export function buildCapabilityActivateTool(params: {
  maxActiveNativeMcp: number
  activate: (
    request: { tools?: readonly string[]; servers?: readonly string[] },
    signal?: AbortSignal
  ) => Promise<CapabilityActivationResult>
}): PhiTool {
  const { maxActiveNativeMcp, activate } = params
  return {
    name: CAPABILITY_ACTIVATE_TOOL_NAME,
    label: '激活已连接能力工具',
    description:
      'Promote deferred connected MCP tools (listed under `[MCP · activate via capability_activate]`, marked `(+more via capability_activate)`, or `[activate]` in `<phi_capabilities>`) into top-level native tools, or connect and activate configured `[unavailable]` MCP servers on demand so you can call them directly with typed JSON arguments on the next turn. Tools already available as native tools can be called directly without activating. Pass `tools` (tool names) and/or `servers` (server names).',
    site: 'runtime',
    loadMode: 'essential',
    approval: 'read',
    concurrency: 'exclusive',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tools: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 200 },
          description:
            'Specific MCP tool names to promote (full `mcp__<server>_<tool>` / `mcp__<server>__<tool>` or unambiguous short name).'
        },
        servers: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 100 },
          description: 'MCP server names whose tools should all be promoted as native tools.'
        }
      }
    },
    async execute(_toolCallId, rawParams, _onUpdate, _ctx, signal): Promise<PhiToolResult> {
      if (signal?.aborted) {
        return { content: [{ type: 'text', text: '操作已取消' }], isError: true }
      }
      const input = isRecord(rawParams) ? rawParams : {}
      const tools = stringArrayParam(input.tools)
      const servers = stringArrayParam(input.servers)
      if (!tools?.length && !servers?.length) {
        return {
          content: [
            {
              type: 'text',
              text: 'Provide at least one tool name in `tools` or server name in `servers`.'
            }
          ],
          isError: true
        }
      }
      try {
        const details = formatActivationDetails(
          await activate({ tools, servers }, signal),
          maxActiveNativeMcp
        )
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text', text: message }], isError: true }
      }
    }
  }
}

export function collectAutoPromoteCandidates(
  currentNames: ReadonlyMap<string, unknown>,
  previousNames: ReadonlySet<string>,
  syncOptions: { promoteNewlyAdded?: boolean; promoteNames?: readonly string[] },
  excludedNames?: ReadonlyMap<string, unknown>
): string[] {
  const candidates: string[] = []
  if (syncOptions.promoteNewlyAdded) {
    for (const name of currentNames.keys()) {
      if (!previousNames.has(name) && !excludedNames?.has(name)) candidates.push(name)
    }
  }
  for (const name of syncOptions.promoteNames ?? []) {
    if (currentNames.has(name) && !excludedNames?.has(name)) candidates.push(name)
  }
  return candidates
}

export function pruneUnavailableMcpServers(
  unavailableMcpServers: readonly string[],
  desktopTools: ReadonlyMap<string, PhiTool>,
  leasedTools: ReadonlyMap<string, CustomTool>
): string[] {
  if (unavailableMcpServers.length === 0) return []
  const connectedServers = new Set<string>()
  for (const tool of [...desktopTools.values(), ...leasedTools.values()]) {
    const identity = resolveMcpToolIdentity(
      tool as unknown as {
        name: string
        label?: string
        mcpServerName?: unknown
        mcpToolName?: unknown
      }
    )
    connectedServers.add(identity.server)
    const alias = normalizeServerAlias(identity.server)
    if (alias) connectedServers.add(alias)
  }
  return unavailableMcpServers.filter(
    (name) => !connectedServers.has(name) && !connectedServers.has(normalizeServerAlias(name))
  )
}

export function buildMcpToolSummaries(
  desktopTools: ReadonlyMap<string, PhiTool>,
  leasedTools: ReadonlyMap<string, CustomTool>,
  activeNames: ReadonlySet<string>
): CapabilityMcpToolSummary[] {
  const summaries: CapabilityMcpToolSummary[] = []
  const seen = new Set<string>()
  for (const [name, tool] of desktopTools) {
    seen.add(name)
    const identity = resolveMcpToolIdentity(tool)
    summaries.push({
      name,
      active: activeNames.has(name),
      server: identity.server,
      tool: identity.tool
    })
  }
  for (const [name, tool] of leasedTools) {
    if (seen.has(name)) continue
    seen.add(name)
    const identity = resolveMcpToolIdentity(
      tool as unknown as {
        name: string
        label?: string
        mcpServerName?: unknown
        mcpToolName?: unknown
      }
    )
    summaries.push({
      name,
      active: activeNames.has(name),
      server: identity.server,
      tool: identity.tool,
      executionLocality: 'worker_local'
    })
  }
  return summaries.sort((a, b) => stableCompare(a.name, b.name))
}

export function collectUnmatchedServersForConnect(
  request: { tools?: readonly string[]; servers?: readonly string[] },
  notFound: readonly string[]
): string[] {
  const notFoundSet = new Set(notFound)
  const servers = new Set<string>()
  for (const rawServer of request.servers ?? []) {
    const server = rawServer.trim()
    if (server && notFoundSet.has(server)) servers.add(server)
  }
  for (const rawTool of request.tools ?? []) {
    const tool = rawTool.trim()
    if (!tool || !notFoundSet.has(tool)) continue
    const match = /^mcp__([^_][^]*?)__[^_]+/.exec(tool)
    if (match?.[1]) servers.add(match[1])
  }
  return [...servers]
}

export function hasLeasedOrUnavailableChanged(
  next: {
    leasedTools: ReadonlyMap<string, CustomTool>
    unavailableMcpServers: readonly string[]
    activeNames?: ReadonlySet<string>
  },
  prev: {
    leasedTools: ReadonlyMap<string, CustomTool>
    unavailableMcpServers: readonly string[]
    activeNames?: ReadonlySet<string>
  }
): boolean {
  if (next.leasedTools.size !== prev.leasedTools.size) return true
  for (const [name, tool] of next.leasedTools) {
    if (prev.leasedTools.get(name) !== tool) return true
  }
  if (next.unavailableMcpServers.length !== prev.unavailableMcpServers.length) return true
  if (
    next.unavailableMcpServers.some((name, index) => name !== prev.unavailableMcpServers[index])
  ) {
    return true
  }
  if (next.activeNames && prev.activeNames) {
    if (next.activeNames.size !== prev.activeNames.size) return true
    for (const name of next.activeNames) {
      if (!prev.activeNames.has(name)) return true
    }
  }
  return false
}

export function pruneDisconnectedNames(
  desktopTools: ReadonlyMap<string, PhiTool>,
  leasedTools: ReadonlyMap<string, CustomTool>,
  activeNames: Set<string>,
  pinnedActiveNames: Set<string>
): void {
  for (const name of [...activeNames]) {
    if (!desktopTools.has(name) && !leasedTools.has(name)) activeNames.delete(name)
  }
  for (const name of [...pinnedActiveNames]) {
    if (!desktopTools.has(name) && !leasedTools.has(name)) pinnedActiveNames.delete(name)
  }
}

export function buildSyncMcpResult(
  desktopTools: ReadonlyMap<string, PhiTool>,
  leasedTools: ReadonlyMap<string, CustomTool>,
  activeNames: ReadonlySet<string>,
  skipped: string[] = [],
  deferredDueToCap: string[] = []
): SyncMcpResult {
  const available = [...new Set([...desktopTools.keys(), ...leasedTools.keys()])].sort(
    stableCompare
  )
  return {
    total: available.length,
    active: available.filter((name) => activeNames.has(name)),
    deferred: available.filter((name) => !activeNames.has(name)),
    skipped,
    ...(deferredDueToCap.length > 0 ? { deferredDueToCap } : {})
  }
}

export function selectMcpActivationCandidates(
  state: { activeNames: Set<string>; pinnedActiveNames: Set<string>; maxActiveNativeMcp: number },
  explicitMatched: readonly string[],
  serverMatched: readonly string[],
  enforceCapForTools: boolean
): { alreadyActive: string[]; newlyActivated: string[]; deferredDueToCap: string[] } {
  const promoteCapped = (
    candidates: readonly string[]
  ): { promoted: string[]; deferredDueToCap: string[] } => {
    const pending = [...new Set(candidates)]
      .filter((name) => !state.activeNames.has(name))
      .sort(stableCompare)
    const quota = Math.max(0, state.maxActiveNativeMcp - state.activeNames.size)
    const promoted = pending.slice(0, quota)
    for (const name of promoted) {
      state.pinnedActiveNames.add(name)
      state.activeNames.add(name)
    }
    return { promoted, deferredDueToCap: pending.slice(quota) }
  }
  const partition = (names: readonly string[]): { alreadyActive: string[]; pending: string[] } => ({
    alreadyActive: names.filter((name) => state.activeNames.has(name)),
    pending: names.filter((name) => !state.activeNames.has(name))
  })
  if (enforceCapForTools) {
    const all = [...new Set([...explicitMatched, ...serverMatched])].sort(stableCompare)
    const { alreadyActive, pending } = partition(all)
    const capped = promoteCapped(pending)
    return {
      alreadyActive: alreadyActive.sort(stableCompare),
      newlyActivated: capped.promoted,
      deferredDueToCap: capped.deferredDueToCap
    }
  }
  const explicit = partition(explicitMatched)
  for (const name of explicit.pending) {
    state.pinnedActiveNames.add(name)
    state.activeNames.add(name)
  }
  const server = partition(serverMatched)
  const capped = promoteCapped(server.pending)
  return {
    alreadyActive: [...explicit.alreadyActive, ...server.alreadyActive].sort(stableCompare),
    newlyActivated: [...explicit.pending, ...capped.promoted],
    deferredDueToCap: capped.deferredDueToCap
  }
}
