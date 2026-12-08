import type { CustomTool } from '@oh-my-pi/pi-coding-agent'
import type { PhiTool, PhiToolResult } from '../types'
import {
  CAPABILITY_ACTIVATE_TOOL_NAME,
  parseMcpToolName,
  type CapabilityMcpToolSummary
} from '../phi-extension/lib/capabilities-block'
import { isRecord } from './common'

export interface CapabilityActivationResult {
  activated: string[]
  alreadyActive: string[]
  notFound: string[]
  deferredDueToCap?: string[]
}

export interface SyncMcpResult {
  total: number
  active: string[]
  deferred: string[]
  skipped: string[]
  deferredDueToCap?: string[]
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
      'Promote deferred connected MCP tools (marked `[activate]` in `<phi_capabilities>`) into top-level native tools so you can call them directly with typed JSON arguments on the next turn. Tools already marked `[native]` can be called directly without activating. Pass `tools` (tool names) and/or `servers` (server names).',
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
      const tools = Array.isArray(input.tools)
        ? input.tools.filter((item): item is string => typeof item === 'string')
        : undefined
      const servers = Array.isArray(input.servers)
        ? input.servers.filter((item): item is string => typeof item === 'string')
        : undefined
      if ((!tools || tools.length === 0) && (!servers || servers.length === 0)) {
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
        const result = await activate({ tools, servers }, signal)
        const details =
          result.deferredDueToCap && result.deferredDueToCap.length > 0
            ? {
                ...result,
                note: `Active native MCP tool cap (${maxActiveNativeMcp}) reached; ${result.deferredDueToCap.length} tool(s) remain deferred. Call \`${CAPABILITY_ACTIVATE_TOOL_NAME}\` with explicit \`tools: [...]\` names to activate only the specific tools you need.`
              }
            : result
        return {
          content: [{ type: 'text', text: JSON.stringify(details) }],
          details
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text', text: message }], isError: true }
      }
    }
  }
}
