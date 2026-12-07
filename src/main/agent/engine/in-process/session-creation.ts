import { randomUUID } from 'node:crypto'
import {
  Settings,
  type CreateAgentSessionResult,
  type SessionManager
} from '@oh-my-pi/pi-coding-agent'
import {
  createCheckEnvironmentExtension,
  createMainSessionExtensions,
  createPlanStepRetryExtension,
  createPlanStepsExtension,
  createProcessOwnershipExtension,
  resolveEffectiveMainWorkMode,
  resolveMainPromptActiveTools,
  type PhiExtensionConfig,
  type PreRoutedCapabilityHint
} from '../phi-extension'
import { applyCustomToolConcurrency, toOmpCustomTool } from '../tool-adapter'
import { registerNativeProxyFetchRoute } from './native-wire-stream'
import { createModelAccessStreamFn } from './cursor-stream-reconnect'
import {
  allowApprovalWaits,
  applyAutoCompactionOverrides,
  applyForeignHomeSkillsPolicy,
  createPhiSettings,
  disableBundledSdkPersonality,
  disableNativeTaskTool,
  disableSpeculativeCompactionDeferral
} from './settings'
import { normalizeProjectMemorySettings } from '../../../../shared/projectMemoryTypes'
import { followSessionModelForSubagents } from './subagent-model-role'
import { type EnvironmentLease } from '../../envs/leases'
import { disableFeaturedApiKeyAutoDiscovery } from '../../mcp-connectors'
import {
  BrowserTextVault,
  installBrowserTextPreDispatchRedaction
} from '../../browser/browser-text-vault'
import { isPhiAgentDefinition } from '../../agents/definition'
import { AgentRunRegistry } from '../../agents/registry'
import { PHI_TOOL_LESS_SYSTEM_PROMPT, buildPhiMainSystemPrompt } from '../../main-system-prompt'
import { translateOmpEvent } from '../events'
import { createCursorStreamRecoveryExtension } from '../phi-extension/extensions/cursor-stream-recovery'
import { createSpecialistFallbackExtension } from '../phi-extension/extensions/specialist-fallback'
import {
  filterReadOnlyPlanningToolNames,
  isBlockedPlanningCustomTool,
  type PlanningCustomToolDescriptor
} from '../phi-extension/lib/plan-mode'
import { isRecord, stringValue } from './common'
import { createInProcessExtensionHost, phiExtensionAgents } from './extension-host'
import { requestHost, sendEvent } from './ipc'
import { assertInProcessLocalProject } from './local-project-boundary'
import { disconnectLeasedMcpManager, leasedProfileMcpManager } from './mcp-profile'
import { loadWorkerMcpRuntime } from './worker-subsystems'
import {
  contextForModelAccess,
  getContext,
  modelBySelector,
  runtimeThinkingLevel
} from './runtime-context'
import type { RuntimeContext } from './common'
import {
  createAgentSession,
  makeSessionManager,
  type DefaultResourceLoader
} from './session-factory'
import { autoCompactionOverrides, enterSessionPlanMode } from './session-runtime'
import { sessions } from './state'
import { isPureReadOnlyScriptToolSchema } from '../../content/script-tools'
import { createSessionToolRegistry } from './tool-registry'
import { serializeSessionState } from './tool-support'
import { installAutoWorkModeBatchGuard } from './auto-work-mode-guard'
import { createResearchReadExtension } from './research-read-extension'
import { createLiveResourcePromptExtension, liveResourceBlock } from './live-resource-prompt'
import { matchWrapperCapabilitiesForTerms } from './capability-prerouter'
import {
  bindSessionEnvironment,
  sessionCapabilityCatalog,
  sessionContextFiles,
  sessionMcpServers
} from './session-resource-input'
import { loadDesktopMcpHostTools } from './desktop-mcp-host-tools'
import type { KernelRuntimeServices } from './kernel-services'
import { subscribeToNativeTaskRunNotices } from './agent-run-notices'

type McpRefreshSession = Pick<
  CreateAgentSessionResult['session'],
  'refreshMCPTools' | 'setPendingMCPDiscovery'
>

function syncReadOnlyToolNames(
  target: Set<string>,
  customTools: readonly PlanningCustomToolDescriptor[],
  agents: readonly { name: string }[]
): void {
  target.clear()
  for (const name of filterReadOnlyPlanningToolNames(
    customTools,
    agents,
    isPureReadOnlyScriptToolSchema
  )) {
    target.add(name)
  }
}

/** Make a live MCP schema refresh part of next-turn prompt admission. */
export function scheduleMcpToolRefresh(
  session: McpRefreshSession,
  tools: Parameters<McpRefreshSession['refreshMCPTools']>[0]
): ReturnType<McpRefreshSession['refreshMCPTools']> {
  const refresh = session.refreshMCPTools(tools)
  session.setPendingMCPDiscovery(refresh)
  return refresh
}

export async function createSession(
  params: unknown,
  dependencies: {
    preparedSessionManager?: SessionManager
    modelAccess?: Pick<RuntimeContext, 'authStorage' | 'modelRegistry'> & {
      requestFetch?: typeof globalThis.fetch
      cursorBaseUrl?: () => string | undefined
      waitUntilReady?: (signal?: AbortSignal) => Promise<unknown>
      onChange?: (listener: () => void) => () => void
    }
    kernelServices?: KernelRuntimeServices
  } = {}
): Promise<unknown> {
  const preparedSessionManager = dependencies.preparedSessionManager
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId, randomUUID())
  const cwd = stringValue(record.cwd, process.cwd())
  const agentDir = stringValue(record.agentDir, process.env.PI_CODING_AGENT_DIR)
  assertInProcessLocalProject({ ...record, cwd, agentDir })
  const ctx = dependencies.modelAccess
    ? contextForModelAccess(agentDir, dependencies.modelAccess)
    : await getContext(agentDir)
  const settingsCwd = cwd
  const baseSettings = await Settings.init({ cwd: settingsCwd, agentDir })
  const settings = await baseSettings.cloneForCwd(settingsCwd)
  applyAutoCompactionOverrides(settings, autoCompactionOverrides(record.autoCompaction))
  disableSpeculativeCompactionDeferral(settings)
  allowApprovalWaits(settings)
  applyForeignHomeSkillsPolicy(settings)
  disableNativeTaskTool(settings)
  disableBundledSdkPersonality(settings)
  const memoryPolicy = normalizeProjectMemorySettings(record.memory)
  const memoryTarget = memoryPolicy.enabled ? { agentDir, cwd } : undefined
  const desktopServices = record.desktopServices === true
  if (memoryTarget && !desktopServices) createPhiSettings(settings).memory.useLocalBackend()
  const desktopMemory =
    memoryTarget && desktopServices
      ? await requestHost(
          'memory.read',
          { runtimeSessionId: sessionId, cwd },
          { originSessionId: sessionId }
        )
      : undefined
  const memoryBlock =
    isRecord(desktopMemory) && typeof desktopMemory.memoryBlock === 'string'
      ? desktopMemory.memoryBlock
      : undefined
  const noTools = record.noTools === 'all' || record.noTools === true
  if (!noTools) disableFeaturedApiKeyAutoDiscovery(agentDir)
  const mcpServers = sessionMcpServers(record.mcpServers)
  const desktopMcpBinding = isRecord(record.desktopMcp)
    ? stringValue(record.desktopMcp.bindingId)
    : ''
  const environmentBinding = await bindSessionEnvironment(record.environment, {
    sessionId,
    cwd,
    request: requestHost
  })
  const sessionManager =
    preparedSessionManager ?? (await makeSessionManager(record.sessionManager, cwd, agentDir))
  const workMode =
    record.workMode === 'auto' ||
    record.workMode === 'direct' ||
    record.workMode === 'plan' ||
    record.workMode === 'plan_execute'
      ? record.workMode
      : 'direct'
  const phiAgents = Array.isArray(record.phiAgents)
    ? record.phiAgents.filter(isPhiAgentDefinition)
    : []
  const capabilityCatalog = sessionCapabilityCatalog(record.capabilityCatalog)
  const resourceSnapshot = {
    personaMarkdown: stringValue(record.personaMarkdown).trim(),
    contextFiles: sessionContextFiles(record.contextFiles),
    phiAgents,
    ...(capabilityCatalog ? { capabilityCatalog } : {})
  }
  // One registry per conversation: parallel and background delegations share its limits,
  // and the run tools and controlled-fallback policy below act on it.
  const agentRuns = new AgentRunRegistry({
    ...(dependencies.kernelServices?.agentRuns
      ? { admission: dependencies.kernelServices.agentRuns.admission(sessionId) }
      : {})
  })
  const stopKernelAgentRunNotices = dependencies.kernelServices?.agentRuns
    ? agentRuns.subscribe(dependencies.kernelServices.agentRuns.listener(sessionId))
    : undefined
  const parentRef: { current?: CreateAgentSessionResult } = {}
  const browserTextVault = new BrowserTextVault()
  const sessionResourceLoader: { current?: DefaultResourceLoader } = {}
  const agentPolicies = phiExtensionAgents(phiAgents)
  const extensionConfig: PhiExtensionConfig = {
    cwd,
    agentDir,
    projectBound: Boolean(record.projectBound),
    enableToolApproval: Boolean(record.enableToolApproval),
    sessionId,
    useBrowserTextVault: true,
    workMode,
    ...(environmentBinding ? { environmentBinding } : {}),
    phiAgents: agentPolicies
  }
  const readOnlyToolNames = new Set<string>()
  let registeredCustomTools: readonly PlanningCustomToolDescriptor[] = []
  const extensionHost = createInProcessExtensionHost({
    cwd,
    nextActionSuggestionsEnabled: async () =>
      (await requestHost('settings.nextActionSuggestionsEnabled', {})) === true,
    planModeActive: () => parentRef.current?.session.getPlanModeState()?.enabled === true,
    planExecuteModeActive: () => Boolean(sessions.get(sessionId)?.planStepsProposal),
    activePlanReadOnly: () =>
      (dependencies.kernelServices?.plans?.hasUnfinishedPlan?.(sessionId) ??
        dependencies.kernelServices?.plans?.hasActiveWork?.(sessionId)) === true,
    isReadOnlyPlanningTool: (toolName) =>
      !isBlockedPlanningCustomTool(toolName, resourceSnapshot.phiAgents) &&
      sessions.get(sessionId)?.readOnlyToolNames?.has(toolName) === true,
    proposePlanSteps: async (input) => {
      const handler = sessions.get(sessionId)?.planStepsProposal
      if (!handler) throw new Error('Plan execution mode is not active')
      return handler(input)
    },
    retryPlanStep: async ({ runId, stepId, guidance }) => {
      const plans = dependencies.kernelServices?.plans
      if (!plans?.retryStep) {
        return {
          content: [{ type: 'text', text: 'Plan retry is not available in this session.' }],
          isError: true
        }
      }
      try {
        const next = await plans.retryStep(sessionId, runId, stepId, guidance, 'agent')
        const step = next.steps[stepId]
        const used = step?.agentRetries ?? 1
        return {
          content: [
            {
              type: 'text',
              text: `Retried plan step "${stepId}" (run ${runId}) with failure guidance (agent retries used: ${used}/2). Wait for the retried step to complete.`
            }
          ]
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          content: [{ type: 'text', text: `Cannot retry step "${stepId}": ${message}` }],
          isError: true
        }
      }
    },
    enterAutoPlanMode: async (input) => {
      if (workMode !== 'auto') throw new Error('Automatic work mode is not active')
      await enterSessionPlanMode({ sessionId, execute: input.execute, autoTriggered: true })
      await requestHost('workMode.selected', input, { originSessionId: sessionId })
    },
    browserTextVault,
    agentRuns,
    environmentBinding: () => environmentBinding
  })
  let desktopMcp: Awaited<ReturnType<typeof loadDesktopMcpHostTools>> | undefined
  let leasedMcpTools: readonly { name: string; description: string }[] = []
  let latestPreRoutedCapabilities: readonly PreRoutedCapabilityHint[] = []
  const extensionFactories = noTools
    ? [createCursorStreamRecoveryExtension(() => parentRef.current?.session.agent)]
    : [
        createLiveResourcePromptExtension({
          snapshot: resourceSnapshot,
          loader: () => sessionResourceLoader.current,
          includeSkills: true,
          agentDir,
          cwd,
          getMcpTools: () => [...(desktopMcp?.tools ?? []), ...leasedMcpTools],
          onPreRoutedCapabilities: (hints) => {
            latestPreRoutedCapabilities = hints
          }
        }),
        ...createMainSessionExtensions(extensionConfig, extensionHost, {
          executionHarness: {
            getPreRoutedCapabilities: () => latestPreRoutedCapabilities,
            matchCapabilitiesForTerms: (terms) =>
              matchWrapperCapabilitiesForTerms(terms, {
                agentDir,
                cwd,
                snapshot: resourceSnapshot,
                catalogSnapshot: resourceSnapshot.capabilityCatalog
              }),
            getActiveWrapperRuns: () =>
              agentRuns
                .list()
                .filter(
                  (run) =>
                    run.origin !== 'host' && (run.state === 'running' || run.state === 'queued')
                )
                .map((run) => ({ id: run.id, task: run.task, agentName: run.agent })),
            writeLeases: agentRuns.writeLeases
          }
        }),
        createResearchReadExtension(agentRuns),
        createPlanStepsExtension(extensionHost, {
          availableAgents: phiAgents.map((agent) => agent.name)
        }),
        createPlanStepRetryExtension(extensionHost),
        createCheckEnvironmentExtension(extensionHost, { cwd }),
        // Keep a policy guard even when a later approved plugin supplies the first specialist.
        ...(agentPolicies.length === 0
          ? [createSpecialistFallbackExtension(agentPolicies, extensionHost)]
          : []),
        createCursorStreamRecoveryExtension(() => parentRef.current?.session.agent),
        createProcessOwnershipExtension({ sessionId }, { environmentBinding: extensionHost })
      ]
  const registry = await createSessionToolRegistry({
    record,
    sessionId,
    cwd,
    agentDir,
    settingsCwd,
    settings,
    resourceSnapshot,
    environmentBinding,
    extensionFactories,
    ctx,
    parentRef,
    browserTextVault,
    memoryPolicy,
    memoryTarget,
    agentRuns,
    phiAgents,
    onAgentsChanged: () => {
      agentPolicies.splice(0, agentPolicies.length, ...phiExtensionAgents(phiAgents))
      syncReadOnlyToolNames(readOnlyToolNames, registeredCustomTools, resourceSnapshot.phiAgents)
    }
  })
  sessionResourceLoader.current = registry.resources
  const {
    resources,
    customTools,
    agentRunners,
    stopAgentRunNotices,
    reloadAgents,
    applyResourceReload
  } = registry
  registeredCustomTools = customTools

  const selectedModel = await modelBySelector(ctx, record.model)
  const leasedMcp = !noTools
    ? await leasedProfileMcpManager(
        agentDir,
        cwd,
        settings,
        ctx.authStorage,
        undefined,
        [],
        mcpServers
          ? {
              serverNames: new Set(mcpServers.map((server) => server.name)),
              allowStdio: true,
              overrides: Object.fromEntries(
                mcpServers.map((server) => [server.name, server.config])
              )
            }
          : undefined
      )
    : undefined
  const mcpLeases = leasedMcp?.leases ?? new Map<string, EnvironmentLease>()
  let created: CreateAgentSessionResult | undefined
  let stopNativeTaskRunNotices: (() => void) | undefined
  let stopModelAccessSync: (() => void) | undefined
  try {
    const mcpTools = leasedMcp ? (await leasedMcp.manager.discoverAndConnect()).tools : undefined
    leasedMcpTools = (mcpTools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description ?? ''
    }))
    if (!noTools && desktopMcpBinding) {
      desktopMcp = await loadDesktopMcpHostTools({
        sessionId,
        cwd,
        bindingId: desktopMcpBinding,
        registeredToolNames: [
          ...customTools.map((tool) => tool.name),
          ...(mcpTools ?? []).map((tool) => tool.name)
        ]
      })
      customTools.push(...desktopMcp.tools)
    }
    const result = await createAgentSession({
      agentId: `phi-main-${sessionId}`,
      agentDisplayName: 'Main',
      // The session manager retains the private history anchor. SDK discovery uses
      // Phi's global directory so it never treats that anchor as a project root.
      cwd: settingsCwd,
      agentDir,
      settings,
      authStorage: ctx.authStorage,
      modelRegistry: ctx.modelRegistry,
      sessionManager,
      ...(leasedMcp ? { mcpManager: leasedMcp.manager } : {}),
      thinkingLevel: runtimeThinkingLevel(record.thinkingLevel),
      systemPrompt: noTools
        ? () => [PHI_TOOL_LESS_SYSTEM_PROMPT]
        : (defaultPrompt) => {
            const liveSession = created?.session ?? parentRef.current?.session
            const effectiveWorkMode = resolveEffectiveMainWorkMode(
              workMode,
              liveSession?.getPlanModeState?.(),
              liveSession !== undefined
            )
            return [
              ...buildPhiMainSystemPrompt(defaultPrompt, {
                workMode: effectiveWorkMode,
                allowMemoryUrl: Boolean(memoryTarget && !desktopServices),
                activeTools: resolveMainPromptActiveTools({
                  session: liveSession,
                  customTools,
                  resources
                })
              }),
              ...(memoryBlock ? [memoryBlock] : []),
              ...(resources ? [liveResourceBlock(resources, resourceSnapshot, true)] : [])
            ]
          },
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(resources ? { resourceLoader: resources } : {}),
      // Snapshot-owned skills/context are injected by the live resource extension so a
      // reload can replace them without leaving revoked instructions in the base prompt.
      contextFiles: [],
      enableLsp: false,
      ...(customTools.length > 0 ? { customTools: customTools.map(toOmpCustomTool) } : {}),
      ...(noTools
        ? {
            enableMCP: false,
            disableExtensionDiscovery: true,
            toolNames: [],
            restrictToolNames: true,
            skills: [],
            contextFiles: [],
            promptTemplates: [],
            slashCommands: []
          }
        : {})
    })
    created = result
    applyCustomToolConcurrency(result.session, customTools)
    const access = dependencies.modelAccess
    if (access?.requestFetch || access?.cursorBaseUrl || access?.waitUntilReady) {
      const upstream = result.session.agent.streamFn
      const requestFetch = access.requestFetch
      const proxyRoute = requestFetch ? registerNativeProxyFetchRoute(requestFetch) : undefined
      const syncModelRoutes = (): void => {
        if (proxyRoute) {
          for (const candidate of access.modelRegistry.getAll()) {
            if (candidate.transport === 'pi-native' && candidate.baseUrl) {
              proxyRoute.addEndpoint(`${candidate.baseUrl.replace(/\/+$/, '')}/v1/pi/stream`)
            }
          }
        }
        const cursorUrl = access.cursorBaseUrl?.()
        const activeModel = result.session.agent.state.model
        if (cursorUrl && activeModel?.provider === 'cursor' && activeModel.baseUrl !== cursorUrl) {
          activeModel.baseUrl = cursorUrl
        }
      }
      syncModelRoutes()
      const unbindAccessChange = access.onChange?.(syncModelRoutes)
      stopModelAccessSync = () => {
        unbindAccessChange?.()
        proxyRoute?.dispose()
      }
      result.session.agent.streamFn = createModelAccessStreamFn(upstream, {
        ...(requestFetch ? { requestFetch } : {}),
        ...(access.cursorBaseUrl ? { cursorBaseUrl: () => access.cursorBaseUrl?.() } : {}),
        ...(access.waitUntilReady
          ? { waitUntilReady: (signal) => access.waitUntilReady!(signal) }
          : {}),
        ...(access.onChange ? { onChange: (listener) => access.onChange!(listener) } : {})
      })
    }
    installAutoWorkModeBatchGuard(result.session.agent, workMode === 'auto')
    if (leasedMcp) {
      const desktopToolNames = new Set(desktopMcp?.tools.map((tool) => tool.name) ?? [])
      const withoutDesktopConflicts = <T extends { name: string }>(tools: readonly T[]): T[] =>
        tools.filter((tool) => !desktopToolNames.has(tool.name))
      const activeLeased = withoutDesktopConflicts(mcpTools ?? [])
      leasedMcpTools = activeLeased.map((tool) => ({
        name: tool.name,
        description: tool.description ?? ''
      }))
      await result.session.refreshMCPTools(activeLeased)
      leasedMcp.manager.setOnToolsChanged((tools) => {
        const nextLeased = withoutDesktopConflicts(tools)
        leasedMcpTools = nextLeased.map((tool) => ({
          name: tool.name,
          description: tool.description ?? ''
        }))
        return scheduleMcpToolRefresh(result.session, nextLeased)
      })
    }

    if (!noTools) {
      const { syncFeaturedApiKeysForSession } = await loadWorkerMcpRuntime()
      await syncFeaturedApiKeysForSession(result, agentDir)
    }

    installBrowserTextPreDispatchRedaction(result.session, browserTextVault)

    parentRef.current = result
    followSessionModelForSubagents(result.session, settings)

    stopNativeTaskRunNotices = subscribeToNativeTaskRunNotices({
      eventBus: result.subagentEventBus ?? result.eventBus,
      sessionId,
      requestHost
    })

    result.session.subscribe((event) => {
      sendEvent('sessionEvent', translateOmpEvent(event, result.session), { sessionId })
      sendEvent('sessionState', serializeSessionState(result), { sessionId })
    })
    syncReadOnlyToolNames(readOnlyToolNames, customTools, resourceSnapshot.phiAgents)
    sessions.set(sessionId, {
      result,
      agentDir,
      context: ctx,
      agentRuns,
      agentRunners,
      readOnlyToolNames,
      reloadAgents,
      applyResourceReload,
      stopAgentRunNotices,
      stopNativeTaskRunNotices,
      ...(stopModelAccessSync ? { stopModelAccessSync } : {}),
      ...(stopKernelAgentRunNotices ? { stopKernelAgentRunNotices } : {}),
      ...(dependencies.kernelServices?.plans
        ? { kernelPlanRuntime: dependencies.kernelServices.plans }
        : {}),
      browserTextVault,
      mcpLeases,
      ...(desktopMcp ? { closeDesktopMcp: () => desktopMcp!.close() } : {}),
      ...(resources ? { resourceLoader: resources } : {}),
      resourceSnapshot,
      ...(leasedMcp
        ? { ownedMcpManager: leasedMcp.manager, ownedStdioTransports: leasedMcp.transports }
        : {})
    })
    return {
      sessionId,
      state: serializeSessionState(result)
    }
  } catch (error) {
    stopNativeTaskRunNotices?.()
    stopModelAccessSync?.()
    stopKernelAgentRunNotices?.()
    try {
      await created?.session.dispose()
    } catch {
      /* Preserve the original creation error while completing owned cleanup. */
    } finally {
      await desktopMcp?.close().catch(() => undefined)
      await disconnectLeasedMcpManager(leasedMcp?.manager, leasedMcp?.transports)
      for (const lease of mcpLeases.values()) lease.release()
      if (!created && preparedSessionManager) {
        await preparedSessionManager.close().catch(() => undefined)
      }
    }
    throw error
  }
}
