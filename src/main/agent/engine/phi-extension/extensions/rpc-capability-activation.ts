import { realpathSync } from 'node:fs'
import type { ExtensionFactory, ToolDefinition } from '@oh-my-pi/pi-coding-agent'
import type { PhiWorkMode } from '../host'
import {
  CAPABILITY_ACTIVATE_TOOL_NAME,
  MAX_ACTIVE_NATIVE_MCP,
  parseMcpToolName
} from '../lib/capabilities-block'
import type { RpcRuntimeConfig } from '../lib/rpc-runtime-config'

export function hasDeferredRpcMcpTools(runtime: RpcRuntimeConfig): boolean {
  return runtime.hiddenTools.some((name) => name.startsWith('mcp__'))
}

export const RPC_CAPABILITY_ACTIVATE_SCHEMA = {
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
} as const

export interface RpcCapabilityActivateDetails {
  activated: string[]
  alreadyActive: string[]
  notFound: string[]
  deferredDueToCap?: string[]
  note?: string
}

function stableCompare(a: string, b: string): number {
  return a.localeCompare(b, 'en')
}

function normalizeServerAlias(server: string): string {
  return server
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function createRpcCapabilityActivationExtension(options: {
  runtime: RpcRuntimeConfig
  signal: AbortSignal
  getActiveWorkMode?: () => PhiWorkMode | undefined
  isMainRunReady?: () => boolean
  maxActiveNativeMcp?: number
}): ExtensionFactory {
  const allowedMcpNames = new Set(
    options.runtime.execution.tools
      .filter((tool) => tool.site === 'host' && tool.name.startsWith('mcp__'))
      .map((tool) => tool.name)
  )
  const maxActiveNativeMcp = Math.max(1, options.maxActiveNativeMcp ?? MAX_ACTIVE_NATIVE_MCP)

  let mutationQueue: Promise<void> = Promise.resolve()
  const runSerialized = <T>(task: () => Promise<T>): Promise<T> => {
    const next = mutationQueue.then(task, task)
    mutationQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  return (pi) => {
    const definition: ToolDefinition<ToolDefinition['parameters'], RpcCapabilityActivateDetails> & {
      concurrency?: 'shared' | 'exclusive'
    } = {
      name: CAPABILITY_ACTIVATE_TOOL_NAME,
      label: 'Activate connected capability tools',
      description:
        'Promote deferred connected MCP tools (listed under `[MCP · activate via capability_activate]`, marked `(+more via capability_activate)`, or `[activate]` in `<phi_capabilities>`) into top-level native tools so you can call them directly with typed JSON arguments on the next turn. Tools already available as native tools can be called directly without activating. Pass `tools` (tool names) and/or `servers` (server names).',
      loadMode: 'essential',
      concurrency: 'exclusive',
      approval: 'read',
      parameters: RPC_CAPABILITY_ACTIVATE_SCHEMA as unknown as ToolDefinition['parameters'],
      execute: async (_toolCallId, rawParams, callSignal, _onUpdate, ctx) => {
        const assertAuthority = (): void => {
          if (options.signal.aborted || callSignal?.aborted) {
            throw new Error('Capability activation cancelled')
          }
          if (ctx.agent.kind !== 'main') {
            throw new Error('Capability activation is only available to the main agent')
          }
          let canonicalCwd: string
          try {
            canonicalCwd = realpathSync(ctx.cwd)
          } catch {
            throw new Error('Capability activation authority is unavailable')
          }
          if (canonicalCwd !== options.runtime.projectRoot) {
            throw new Error('Capability activation project root mismatch')
          }
          if (options.isMainRunReady && !options.isMainRunReady()) {
            throw new Error('Capability activation requires an active main run')
          }
          const workMode = options.getActiveWorkMode?.()
          if (workMode === 'plan' || workMode === 'plan_execute') {
            throw new Error('Cannot activate MCP tools during plan mode')
          }
        }

        assertAuthority()

        const input = isRecord(rawParams) ? rawParams : {}
        const requestedTools = Array.isArray(input.tools)
          ? input.tools.filter((item): item is string => typeof item === 'string')
          : undefined
        const requestedServers = Array.isArray(input.servers)
          ? input.servers.filter((item): item is string => typeof item === 'string')
          : undefined

        if (
          (!requestedTools || requestedTools.length === 0) &&
          (!requestedServers || requestedServers.length === 0)
        ) {
          return {
            content: [
              {
                type: 'text',
                text: 'Provide at least one tool name in `tools` or server name in `servers`.'
              }
            ],
            details: { activated: [], alreadyActive: [], notFound: [] },
            isError: true
          }
        }

        return runSerialized(async () => {
          assertAuthority()

          const session = pi.pi?.AgentRegistry?.global?.()?.get?.(ctx.agent.id)?.session
          const byServer = new Map<string, Set<string>>()
          const byShortName = new Map<string, Set<string>>()
          const byAlias = new Map<string, Set<string>>()

          for (const name of allowedMcpNames) {
            const label = session?.getToolByName?.(name)?.label
            const identity = parseMcpToolName(name, label)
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

          for (const rawTool of requestedTools ?? []) {
            const candidate = rawTool.trim()
            if (!candidate) continue
            if (allowedMcpNames.has(candidate)) {
              explicitMatched.add(candidate)
              continue
            }
            const aliasMatches = byAlias.get(candidate)
            if (aliasMatches && aliasMatches.size === 1) {
              explicitMatched.add([...aliasMatches][0]!)
              continue
            }
            const shortMatches = byShortName.get(candidate)
            if (shortMatches && shortMatches.size === 1) {
              explicitMatched.add([...shortMatches][0]!)
              continue
            }
            notFound.push(candidate)
          }

          for (const rawServer of requestedServers ?? []) {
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

          const currentActive = [...pi.getActiveTools()]
          const currentActiveSet = new Set(currentActive)
          let activeMcpCount = currentActive.filter((name) => name.startsWith('mcp__')).length

          const alreadyActive: string[] = []
          const newlyActivated: string[] = []
          const deferredDueToCap: string[] = []

          for (const name of [...explicitMatched].sort(stableCompare)) {
            if (currentActiveSet.has(name)) {
              alreadyActive.push(name)
            } else {
              newlyActivated.push(name)
              activeMcpCount += 1
            }
          }

          const pendingServerTools: string[] = []
          for (const name of [...serverMatched].sort(stableCompare)) {
            if (currentActiveSet.has(name)) {
              alreadyActive.push(name)
            } else {
              pendingServerTools.push(name)
            }
          }

          const remainingQuota = Math.max(0, maxActiveNativeMcp - activeMcpCount)
          const promotedFromServers = pendingServerTools.slice(0, remainingQuota)
          deferredDueToCap.push(...pendingServerTools.slice(remainingQuota))
          newlyActivated.push(...promotedFromServers)

          alreadyActive.sort(stableCompare)
          newlyActivated.sort(stableCompare)
          deferredDueToCap.sort(stableCompare)

          // Invariant: never activate any tool outside the signed host MCP roster.
          for (const name of newlyActivated) {
            if (!allowedMcpNames.has(name)) {
              throw new Error('Refused non-roster MCP activation')
            }
          }

          let actuallyActivated = newlyActivated
          if (newlyActivated.length > 0) {
            const nextActive = [...new Set([...currentActive, ...newlyActivated])]
            try {
              await pi.setActiveTools(nextActive)
              if (options.signal.aborted || callSignal?.aborted) {
                throw new Error('Capability activation cancelled')
              }
            } catch (error) {
              await Promise.resolve(pi.setActiveTools(currentActive)).catch(() => undefined)
              throw error instanceof Error ? error : new Error('Capability activation failed')
            }
            // Verify OMP actually enabled every requested tool (OMP silently skips unregistered names).
            const activeAfter = new Set(pi.getActiveTools())
            actuallyActivated = []
            for (const name of newlyActivated) {
              if (activeAfter.has(name)) {
                actuallyActivated.push(name)
              } else {
                notFound.push(name)
              }
            }
          }

          const details: RpcCapabilityActivateDetails = {
            activated: actuallyActivated,
            alreadyActive,
            notFound,
            ...(deferredDueToCap.length > 0
              ? {
                  deferredDueToCap,
                  note: `Active native MCP tool cap (${maxActiveNativeMcp}) reached; ${deferredDueToCap.length} tool(s) remain deferred. Call \`${CAPABILITY_ACTIVATE_TOOL_NAME}\` with explicit \`tools: [...]\` names to activate only the specific tools you need.`
                }
              : {})
          }

          return {
            content: [{ type: 'text', text: JSON.stringify(details) }],
            details
          }
        })
      }
    }

    pi.registerTool(definition)
  }
}
