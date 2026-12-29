import { realpathSync } from 'node:fs'
import type { ExtensionFactory, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { asLocalAgentSession } from '../lib/common'
import {
  buildPhiRemoteProjectSystemPrompt,
  filterPersonaContextFile,
  renderDelegationProtocolModule
} from '../lib/phi-main-system-prompt'
import type { PhiWorkMode } from '../host'
import { loadRpcPromptPolicy } from '../lib/rpc-prompt-policy-reader'
import type { RpcRuntimeConfig } from '../lib/rpc-runtime-config'
import { rpcWorkModePrompt } from '../lib/rpc-plan-prompt'
import {
  extractTaskSpecReadGoal,
  isWorkflowWrapperSummary,
  parseMcpToolName,
  projectCatalogPackagesForGroupedBlock,
  renderCapabilitiesBlock,
  renderGroupedCapabilitiesBlock,
  type CapabilityMcpToolSummary
} from '../lib/capabilities-block'
import { resolveExecutionProfile } from '../lib/execution-profile'
import {
  buildDiscoveryContextKey,
  buildDiscoveryDeliveryDedupKey,
  discoverTaskCapabilities,
  type CatalogCapabilityEntry,
  type DiscoveryContext
} from '../lib/capability-discovery'
import { buildRemoteCatalogEntriesFromProjection } from '../lib/catalog-projection'
import { scanWorkspaceFileExtensions } from '../lib/workspace-data-signals'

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
      asLocalAgentSession(ref.session)?.sessionManager !== ctx.sessionManager ||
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
      let cachedAgentsProtocolBlock = ''
      let cachedCapabilitiesBlock = ''
      let cachedWorkModePrompt: string | undefined
      let cachedRemoteCatalogEntries: CatalogCapabilityEntry[] = []
      pi.on('before_agent_start', async (event, ctx) => {
        if (ctx.agent.kind !== 'main') return
        current(ctx)
        const session = asLocalAgentSession(
          pi.pi.AgentRegistry.global().get(ctx.agent.id)?.session
        )!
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
          const hasSpecialists = (policy.capabilities?.specialists?.length ?? 0) > 0
          cachedAgentsProtocolBlock = hasSpecialists
            ? `<phi_agents>\n${renderDelegationProtocolModule({ wrapperSupported: true })}\n</phi_agents>`
            : ''
          const useGroupedLayout = process.env.PHI_GROUPED_CAPABILITIES !== '0'
          const remoteWrappers = policy.capabilities?.wrappers ?? []
          cachedCapabilitiesBlock = useGroupedLayout
            ? renderGroupedCapabilitiesBlock({
                executionProfile: resolveExecutionProfile({
                  platform: 'linux',
                  hostKind: 'ssh',
                  activeTools: activeToolSet
                }),
                installedPlugins: policy.capabilities?.specialists,
                installedSkills: policy.capabilities?.skills,
                mcpTools: remoteMcpTools,
                unavailableMcpServers: policy.capabilities?.unavailableMcpServers,
                installedWrappers: remoteWrappers.filter((w) => !isWorkflowWrapperSummary(w)),
                installedWorkflows: remoteWrappers.filter(isWorkflowWrapperSummary),
                ...projectCatalogPackagesForGroupedBlock(policy.capabilities?.catalogPackages)
              })
            : renderCapabilitiesBlock({
                mcpTools: remoteMcpTools,
                unavailableMcpServers: policy.capabilities?.unavailableMcpServers,
                wrappers: remoteWrappers,
                skills: policy.capabilities?.skills,
                specialists: policy.capabilities?.specialists
              })
          cachedWorkModePrompt = rpcWorkModePrompt(effectiveWorkMode, activeToolNames, hostTools)
          cachedRemoteCatalogEntries = buildRemoteCatalogEntriesFromProjection(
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
              ...(policy.egressAuthorized === true ? { egressAuthorized: true } : {}),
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
              delivery.delivered.forEach((item) => {
                recommendedKeys.add(
                  buildDiscoveryDeliveryDedupKey(
                    item.canonicalKey,
                    discoveryContext,
                    item.contractVerificationPending ? 'pending' : 'verified'
                  )
                )
              })
            }
          }
        }
        return {
          systemPrompt: [
            ...cachedPrefixBlocks,
            ...(cachedAgentsProtocolBlock ? [cachedAgentsProtocolBlock] : []),
            ...(capabilitiesBlock ? [capabilitiesBlock] : []),
            ...(taskCandidatesBlock ? [taskCandidatesBlock] : []),
            ...(workModePrompt ? [workModePrompt] : [])
          ]
        }
      })

      pi.on('tool_result', (event, ctx) => {
        if (ctx.agent.kind !== 'main') return undefined
        if (event.toolName !== 'read' || event.isError === true) return undefined
        if (cachedRemoteCatalogEntries.length === 0) return undefined
        const taskGoal = extractTaskSpecReadGoal(event.input, event.content)
        if (!taskGoal) return undefined
        const effectiveWorkMode = options?.getActiveWorkMode?.() ?? policy.workMode
        const discoveryMode: DiscoveryContext['mode'] =
          effectiveWorkMode === 'plan'
            ? 'plan_review'
            : effectiveWorkMode === 'plan_execute'
              ? 'plan_execute'
              : 'direct'
        const workspaceFileExtensions = scanWorkspaceFileExtensions(runtime.projectRoot)
        const discoveryContext: DiscoveryContext = {
          projectId: policy.projectId,
          taskGoal,
          role: 'main',
          mode: discoveryMode,
          executionHost: 'ssh',
          platform: process.platform,
          catalogGeneration: policy.nonce,
          permissionVersion: 1,
          envFingerprint: policy.runtime?.rootLabel ?? 'remote',
          registeredTools: pi.getActiveTools(),
          ...(policy.egressAuthorized === true ? { egressAuthorized: true } : {}),
          ...(workspaceFileExtensions.length > 0 ? { workspaceFileExtensions } : {})
        }
        const delivery = discoverTaskCapabilities({
          catalog: cachedRemoteCatalogEntries,
          context: discoveryContext,
          mode: 'inject',
          alreadyRecommendedKeys: recommendedKeys
        })
        if (!delivery.injectedBlock) return undefined
        delivery.delivered.forEach((item) => {
          recommendedKeys.add(
            buildDiscoveryDeliveryDedupKey(
              item.canonicalKey,
              discoveryContext,
              item.contractVerificationPending ? 'pending' : 'verified'
            )
          )
        })
        return { additionalContext: delivery.injectedBlock }
      })

      installed = true
    }
  }
}
