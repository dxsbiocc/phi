import { realpathSync } from 'node:fs'
import type { ExtensionFactory, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import {
  buildPhiRemoteProjectSystemPrompt,
  filterPersonaContextFile
} from '../lib/phi-main-system-prompt'
import type { PhiWorkMode } from '../host'
import { loadRpcPromptPolicy } from '../lib/rpc-prompt-policy-reader'
import type { RpcRuntimeConfig } from '../lib/rpc-runtime-config'
import { rpcWorkModePrompt } from '../lib/rpc-plan-prompt'
import {
  parseMcpToolName,
  projectCatalogPackagesForGroupedBlock,
  renderGroupedCapabilitiesBlock,
  type CapabilityMcpToolSummary
} from '../lib/capabilities-block'
import { resolveExecutionProfile } from '../lib/execution-profile'
import {
  buildDiscoveryContextKey,
  discoverTaskCapabilities,
  type CatalogCapabilityEntry,
  type DiscoveryContext
} from '../lib/capability-discovery'
import { scanWorkspaceFileExtensions } from '../lib/workspace-data-signals'
import type { RpcPromptCapabilities } from '../lib/rpc-prompt-policy'

function buildRemoteCatalogEntries(
  capabilities: RpcPromptCapabilities | undefined,
  remoteMcpTools: readonly CapabilityMcpToolSummary[],
  generation: string
): CatalogCapabilityEntry[] {
  const entries: CatalogCapabilityEntry[] = []
  const installedWrapperIds = new Set<string>()
  const installedSkillIds = new Set<string>()
  const connectedMcpServers = new Set<string>()
  const normMcpAlias = (value: string): string => value.trim().toLowerCase().replaceAll('_', '-')

  for (const w of capabilities?.wrappers ?? []) {
    installedWrapperIds.add(w.id)
    entries.push({
      ref: { kind: 'wrapper', source: 'official_package', id: w.id },
      title: w.title,
      summary: w.summary,
      ...(w.tools && w.tools.length > 0 ? { aliases: w.tools } : {}),
      generation,
      executionLocality: 'target_bound',
      installed: true,
      active: true
    })
  }
  for (const s of capabilities?.skills ?? []) {
    if (s.hide === true) continue
    installedSkillIds.add(s.name)
    entries.push({
      ref: { kind: 'skill', source: 'plugin', id: s.name },
      title: s.name,
      summary: s.description,
      generation,
      executionLocality: 'remote_worker_supported',
      installed: true,
      active: true,
      guidanceOnly: true
    })
  }
  for (const sp of capabilities?.specialists ?? []) {
    if (sp.name === 'General') continue
    entries.push({
      ref: { kind: 'specialist', source: 'plugin', id: sp.name },
      title: sp.name,
      summary: sp.description ?? sp.delegation,
      generation,
      executionLocality: 'remote_worker_supported',
      installed: true,
      active: true
    })
  }
  for (const mcp of remoteMcpTools) {
    const server = mcp.server ?? mcp.name
    const tool = mcp.tool ?? mcp.name
    connectedMcpServers.add(normMcpAlias(server))
    entries.push({
      ref: { kind: 'mcp', source: 'plugin', id: `${server}/${tool}`, server, tool },
      title: `${server}/${tool}`,
      generation,
      executionLocality: 'remote_worker_supported',
      installed: true,
      connected: true,
      active: mcp.active
    })
  }
  for (const pkg of capabilities?.catalogPackages ?? []) {
    if (pkg.type === 'wrapper' && installedWrapperIds.has(pkg.id)) continue
    if (pkg.type === 'skill' && installedSkillIds.has(pkg.id)) continue
    if (pkg.type === 'mcp' && connectedMcpServers.has(normMcpAlias(pkg.id))) continue
    const mergedAliases = [...(pkg.aliases ?? []), ...(pkg.tools ?? [])]
    entries.push({
      ref: { kind: pkg.type, source: 'official_package', packageId: pkg.id, id: pkg.id },
      title: pkg.title,
      summary: pkg.summary,
      ...(pkg.tags && pkg.tags.length > 0 ? { tags: pkg.tags } : {}),
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
      generation,
      executionLocality:
        pkg.type === 'wrapper'
          ? 'target_bound'
          : pkg.type === 'mcp'
            ? 'desktop_host_bound'
            : 'remote_worker_supported',
      installed: pkg.installed === true,
      active: pkg.installed === true
    })
  }
  return entries
}

/** The one trusted main-prompt transform. Persona/context never enables a tool or child. */
export function createRpcPromptExtension(
  runtime: RpcRuntimeConfig,
  signal: AbortSignal,
  options?: { getActiveWorkMode?: () => PhiWorkMode | undefined }
): {
  extension: ExtensionFactory
  assertInstalled(ctx: ExtensionContext): void
} {
  const policy = loadRpcPromptPolicy(runtime)
  const hostTools = runtime.execution.tools
    .filter((tool) => tool.site === 'host')
    .map((tool) => tool.name)
  let installed = false
  let api: Parameters<ExtensionFactory>[0] | undefined
  const current = (ctx: ExtensionContext): void => {
    signal.throwIfAborted()
    const ref = api?.pi.AgentRegistry.global().get(ctx.agent.id)
    if (
      !installed ||
      ctx.agent.kind !== 'main' ||
      ref?.kind !== 'main' ||
      ref.session?.sessionManager !== ctx.sessionManager ||
      realpathSync(ctx.cwd) !== runtime.projectRoot ||
      loadRpcPromptPolicy(runtime) === undefined
    )
      throw new Error('Phi prompt authority is unavailable')
  }
  return {
    assertInstalled: (ctx) => {
      if (policy) current(ctx)
    },
    extension: (pi) => {
      if (!policy) return
      api = pi
      let lastDiscoveryContextKey = ''
      const recommendedKeys = new Set<string>()
      let cachedRenderKey = ''
      let cachedPrefixBlocks: readonly string[] = []
      let cachedCapabilitiesBlock = ''
      let cachedWorkModePrompt: string | undefined
      let cachedRemoteCatalogEntries: CatalogCapabilityEntry[] = []
      pi.on('before_agent_start', async (event, ctx) => {
        if (ctx.agent.kind !== 'main') return
        current(ctx)
        const session = pi.pi.AgentRegistry.global().get(ctx.agent.id)!.session!
        const activeToolNames = pi.getActiveTools()
        const effectiveWorkMode = options?.getActiveWorkMode?.() ?? policy.workMode
        const activeToolSet = new Set(activeToolNames)
        const toMcpSummary = (name: string, active: boolean): CapabilityMcpToolSummary => {
          const { server, tool } = parseMcpToolName(name, session.getToolByName(name)?.label)
          return { name, active, server, tool }
        }
        const remoteMcpTools = [
          ...activeToolNames
            .filter((name) => name.startsWith('mcp__'))
            .map((name) => toMcpSummary(name, true)),
          ...(runtime.hiddenTools ?? [])
            .filter((name) => name.startsWith('mcp__') && !activeToolSet.has(name))
            .map((name) => toMcpSummary(name, false))
        ]
        const renderKey = `${policy.nonce}|${policy.generation}|${effectiveWorkMode ?? ''}|${[...activeToolNames].sort().join(',')}|${[...(runtime.hiddenTools ?? [])].sort().join(',')}`
        if (renderKey !== cachedRenderKey) {
          const files = policy.personaPath
            ? filterPersonaContextFile(
                { agentsFiles: [...policy.contextFiles] },
                policy.personaPath
              ).agentsFiles
            : [...policy.contextFiles]
          const tools = activeToolNames.map((name) => session.getToolByName(name))
          if (tools.some((tool) => !tool))
            throw new Error('Phi prompt tool metadata is unavailable')
          // Explicit empty skills/custom/append sources prevent foreign disk discovery;
          // trusted skills remain described by the already-installed Phi host tools.
          const built = await pi.pi.buildSystemPrompt({
            cwd: runtime.projectRoot,
            tools: tools.filter((tool) => tool !== undefined),
            skills: [],
            contextFiles: files,
            customPrompt: '',
            appendPrompt: '',
            includeWorkspaceTree: false
          })
          current(ctx)
          if (pi.pi.AgentRegistry.global().get(ctx.agent.id)?.session !== session)
            throw new Error('Phi prompt session changed during preparation')
          cachedPrefixBlocks = buildPhiRemoteProjectSystemPrompt(
            built.systemPrompt,
            runtime.projectRoot,
            runtime.projectRoot,
            {
              personaMarkdown: policy.personaMarkdown,
              runtime: policy.runtime,
              memoryBlock: policy.memoryBlock,
              recoverySummary: policy.recoverySummary,
              activeTools: activeToolSet
            }
          )
          cachedCapabilitiesBlock = renderGroupedCapabilitiesBlock({
            executionProfile: resolveExecutionProfile({ platform: 'linux', hostKind: 'ssh' }),
            installedPlugins: policy.capabilities?.specialists,
            installedSkills: policy.capabilities?.skills,
            mcpTools: remoteMcpTools,
            unavailableMcpServers: policy.capabilities?.unavailableMcpServers,
            installedWorkflows: policy.capabilities?.wrappers,
            ...projectCatalogPackagesForGroupedBlock(policy.capabilities?.catalogPackages)
          })
          cachedWorkModePrompt = rpcWorkModePrompt(effectiveWorkMode, activeToolNames, hostTools)
          cachedRemoteCatalogEntries = buildRemoteCatalogEntries(
            policy.capabilities,
            remoteMcpTools,
            policy.nonce
          )
          cachedRenderKey = renderKey
        }
        const capabilitiesBlock = cachedCapabilitiesBlock
        const workModePrompt = cachedWorkModePrompt
        let taskCandidatesBlock: string | undefined
        if (typeof event.prompt === 'string' && event.prompt.trim()) {
          const generation = policy.nonce
          const catalogEntries = cachedRemoteCatalogEntries
          if (catalogEntries.length > 0) {
            const workspaceFileExtensions = scanWorkspaceFileExtensions(runtime.projectRoot)
            const discoveryMode: DiscoveryContext['mode'] =
              effectiveWorkMode === 'plan'
                ? 'plan_review'
                : effectiveWorkMode === 'plan_execute'
                  ? 'plan_execute'
                  : 'direct'
            const discoveryContext: DiscoveryContext = {
              projectId: policy.projectId,
              taskGoal: event.prompt,
              role: 'main',
              mode: discoveryMode,
              executionHost: 'ssh',
              platform: process.platform,
              catalogGeneration: generation,
              permissionVersion: 1,
              envFingerprint: policy.runtime?.rootLabel ?? 'remote',
              registeredTools: activeToolNames,
              ...(workspaceFileExtensions.length > 0 ? { workspaceFileExtensions } : {})
            }
            const nextKey = buildDiscoveryContextKey(discoveryContext)
            if (nextKey !== lastDiscoveryContextKey) {
              recommendedKeys.clear()
              lastDiscoveryContextKey = nextKey
            }
            const delivery = discoverTaskCapabilities({
              catalog: catalogEntries,
              context: discoveryContext,
              mode: 'inject',
              alreadyRecommendedKeys: recommendedKeys
            })
            if (delivery.injectedBlock) {
              taskCandidatesBlock = delivery.injectedBlock
              for (const item of delivery.delivered) {
                recommendedKeys.add(item.canonicalKey)
              }
            }
          }
        }
        return {
          systemPrompt: [
            ...cachedPrefixBlocks,
            ...(capabilitiesBlock ? [capabilitiesBlock] : []),
            ...(taskCandidatesBlock ? [taskCandidatesBlock] : []),
            ...(workModePrompt ? [workModePrompt] : [])
          ]
        }
      })
      installed = true
    }
  }
}
