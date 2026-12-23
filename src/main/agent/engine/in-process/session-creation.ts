import { randomUUID } from 'node:crypto'
import {
  Settings,
  type CreateAgentSessionResult,
  type SessionManager
} from '@oh-my-pi/pi-coding-agent'
import {
  CHECK_ENVIRONMENT_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  ManagedEnvShimController,
  classifyBindingEcosystem,
  createCheckEnvironmentExtension,
  createEvalEnvIdentityResolver,
  createMainSessionExtensions,
  deriveManagedEnvExtensionFromBinding,
  managedResolutionToEnvRef,
  createOsSandboxRuntime,
  createPendingSandboxOverrideStore,
  createPlanStepRetryExtension,
  createPlanStepsExtension,
  deriveSandboxOverrideFromApproval,
  installAtomicWriteToolWrapper,
  installProcessOwnershipToolWrapper,
  ExecutionEvidenceStore,
  PersistentProcessEnvGuard,
  extractDirectMethodIntents,
  resolveEffectiveMainWorkMode,
  resolveMainPromptActiveTools,
  type PhiExtensionConfig
} from '../phi-extension'
import { applyCustomToolConcurrency, toOmpCustomTool } from '../tool-adapter'
import type { PhiTool } from '../types'
import { registerNativeProxyFetchRoute } from './native-wire-stream'
import { createModelAccessStreamFn } from './cursor-stream-reconnect'
import {
  applyAutoCompactionOverrides,
  applyEvalPythonInterpreterOverride,
  applyMainTodoEagerDefault,
  applyPhiSessionSettingDefaults,
  createPhiSettings,
  syncAutoCompactionPolicyForModel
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
import { discoverPhiAgents } from '../../agents/discovery'
import { AgentRunRegistry } from '../../agents/registry'
import { PHI_TOOL_LESS_SYSTEM_PROMPT, buildPhiMainSystemPrompt } from '../../main-system-prompt'
import { translateOmpEvent } from '../events'
import { createCursorStreamRecoveryExtension } from '../phi-extension/extensions/cursor-stream-recovery'
import { createThinkingLoopGuardStreamFn } from '../phi-extension/lib/thinking-loop-stream'
import { resolveCustomModelSampling } from '../../custom-providers'
import { mergeCustomModelSamplingOptions } from '../../../../shared/customProviderTypes'
import { getSessionPolicySnapshot } from './tool-policy-store'
import {
  isBlockedPlanningCustomTool,
  type PlanningCustomToolDescriptor
} from '../phi-extension/lib/plan-mode'
import { registerSessionClusterReaper } from './cluster-job-reaper'
import { isRecord, sessionHasPendingAsyncWork, stringValue, toOmpTodoPhases } from './common'
import { createInProcessExtensionHost, phiExtensionAgents } from './extension-host'
import { requestHost, sendEvent } from './ipc'
import { assertInProcessLocalProject } from './local-project-boundary'
import {
  disconnectLeasedMcpManager,
  discoverLeasedMcpTools,
  leasedProfileMcpManager,
  syncLeasedMcpOnSession
} from './mcp-profile'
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
import { createSessionToolRegistry } from './tool-registry'
import {
  formatMainClusterPromptOption,
  resolveSessionClusterExecutionEnv
} from './cluster-env-helper'
import {
  clearSessionDeclaredToolClassifications,
  clearSessionPolicySnapshot,
  installInheritedPolicySnapshot,
  recordSessionDeclaredToolClassifications,
  setSessionPolicySnapshot
} from './tool-policy-store'
import { serializeSessionState } from './tool-support'
import { installAutoWorkModeBatchGuard } from './auto-work-mode-guard'
import { createResearchReadExtension } from './research-read-extension'
import {
  buildMainDiscoveryContext,
  collectKnownDirectCapabilities,
  filterDesktopMcpToolsForHost,
  syncReadOnlyToolNames
} from './session-discovery-helpers'
import { createLiveResourcePromptExtension, liveResourceBlock } from './live-resource-prompt'
import {
  buildCapabilityCatalogSnapshot,
  resolveOrientationActiveTools
} from './capability-prerouter'
import { createCapabilityActivationController } from './capability-activation'
import {
  bindSessionEnvironment,
  resolveSessionExecutionProfile,
  sessionCapabilityCatalog,
  sessionContextFiles,
  sessionMcpServers
} from './session-resource-input'
import { loadDesktopMcpHostTools } from './desktop-mcp-host-tools'
import type { KernelRuntimeServices } from './kernel-services'
import { subscribeToNativeTaskRunNotices } from './agent-run-notices'
import { recordShellJobDescriptionFromEvent } from './shell-job-descriptions'

type McpRefreshSession = Pick<
  CreateAgentSessionResult['session'],
  'refreshMCPTools' | 'setPendingMCPDiscovery'
>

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
  if (isRecord(record.policySnapshot)) {
    if (record.policySnapshotInherited === true) {
      installInheritedPolicySnapshot(sessionId, record.policySnapshot)
    } else {
      setSessionPolicySnapshot(sessionId, record.policySnapshot)
    }
  }
  try {
    return await createSessionBody({
      record,
      sessionId,
      cwd,
      agentDir,
      preparedSessionManager,
      dependencies
    })
  } catch (error) {
    clearSessionPolicySnapshot(sessionId)
    throw error
  }
}

async function createSessionBody(input: {
  record: Record<string, unknown>
  sessionId: string
  cwd: string
  agentDir: string
  preparedSessionManager?: SessionManager
  dependencies: {
    preparedSessionManager?: SessionManager
    modelAccess?: Pick<RuntimeContext, 'authStorage' | 'modelRegistry'> & {
      requestFetch?: typeof globalThis.fetch
      cursorBaseUrl?: () => string | undefined
      waitUntilReady?: (signal?: AbortSignal) => Promise<unknown>
      onChange?: (listener: () => void) => () => void
    }
    kernelServices?: KernelRuntimeServices
  }
}): Promise<unknown> {
  const { record, sessionId, cwd, agentDir, preparedSessionManager, dependencies } = input
  const ctx = dependencies.modelAccess
    ? contextForModelAccess(agentDir, dependencies.modelAccess)
    : await getContext(agentDir)
  const settingsCwd = cwd
  const baseSettings = await Settings.init({ cwd: settingsCwd, agentDir })
  const settings = await baseSettings.cloneForCwd(settingsCwd)
  applyAutoCompactionOverrides(settings, autoCompactionOverrides(record.autoCompaction))
  applyPhiSessionSettingDefaults(settings)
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
  if (!noTools) {
    applyMainTodoEagerDefault(settings)
    disableFeaturedApiKeyAutoDiscovery(agentDir)
  }
  const mcpServers = sessionMcpServers(record.mcpServers)
  const desktopMcpBinding = isRecord(record.desktopMcp)
    ? stringValue(record.desktopMcp.bindingId)
    : ''
  let liveEnvironmentBinding = await bindSessionEnvironment(record.environment, {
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
  const isSshHost = record.executionHost === 'ssh' || record.remoteProject != null
  const executionProfile = resolveSessionExecutionProfile({ isSshHost, workMode })
  const clusterExecutionEnv = resolveSessionClusterExecutionEnv({ record, agentDir, isSshHost })
  const phiAgents = Array.isArray(record.phiAgents)
    ? record.phiAgents.filter(isPhiAgentDefinition)
    : !noTools
      ? (() => {
          try {
            return discoverPhiAgents({
              cwd,
              agentDir,
              scope: isSshHost ? 'remote-local' : 'local'
            }).agents
          } catch {
            return []
          }
        })()
      : []
  const explicitCapabilityCatalog = sessionCapabilityCatalog(record.capabilityCatalog)
  const capabilityCatalog =
    explicitCapabilityCatalog ??
    (!noTools
      ? (() => {
          try {
            return buildCapabilityCatalogSnapshot(agentDir, isSshHost ? undefined : cwd)
          } catch {
            return undefined
          }
        })()
      : undefined)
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
    ? agentRuns.subscribe(
        dependencies.kernelServices.agentRuns.listener(sessionId, {
          awaitFinishBarriers: (runId) => agentRuns.awaitFinishBarriers(runId)
        })
      )
    : undefined
  const parentRef: { current?: CreateAgentSessionResult } = {}
  const browserTextVault = new BrowserTextVault()
  const managedShimController = !noTools
    ? new ManagedEnvShimController({ sessionId, cwd, agentDir, allowHostBypass: false })
    : undefined
  if (managedShimController && liveEnvironmentBinding) {
    const initialExt = deriveManagedEnvExtensionFromBinding(liveEnvironmentBinding)
    if (initialExt) {
      managedShimController.setLocalExtension(initialExt.ecosystem, {
        envName: initialExt.envName,
        prefix: initialExt.prefix,
        source: initialExt.source,
        ...(initialExt.rLibs ? { rLibs: initialExt.rLibs } : {})
      })
    }
  }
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
    // Environment binding + process ownership are injected at tool execution time
    // via installProcessOwnershipToolWrapper so beforeToolCall never writes
    // injected shell headers back into OMP assistant history.
    phiAgents: agentPolicies
  }
  const readOnlyToolNames = new Set<string>()
  let registeredCustomTools: readonly PlanningCustomToolDescriptor[] = []
  const osSandbox = (() => {
    if (noTools || process.env.PHI_OS_SANDBOX === '0') return undefined
    try {
      return createOsSandboxRuntime({ cwd, agentDir })
    } catch {
      return undefined
    }
  })()
  const pendingSandboxOverrides = createPendingSandboxOverrideStore()
  const isOsSandboxEnabled = (): boolean =>
    osSandbox?.available === true && getSessionPolicySnapshot(sessionId)?.permissionMode !== 'full'
  const isOsSandboxFilesystemActive = (): boolean =>
    osSandbox?.enforcesFilesystemBoundary === true &&
    getSessionPolicySnapshot(sessionId)?.permissionMode !== 'full'
  const extensionHost = createInProcessExtensionHost({
    cwd,
    agentDir,
    osSandboxActive: isOsSandboxFilesystemActive,
    onToolApprovalGranted: (request) => {
      if (!isOsSandboxEnabled()) return
      const inputCwd =
        request.input &&
        typeof request.input === 'object' &&
        typeof (request.input as Record<string, unknown>).cwd === 'string'
          ? ((request.input as Record<string, unknown>).cwd as string)
          : undefined
      const override = deriveSandboxOverrideFromApproval({
        toolName: request.toolName,
        cwd,
        ...(inputCwd ? { inputCwd } : {}),
        outsideProject: request.outsideProject,
        riskReasons:
          request.policyCall?.risk?.reasons ??
          (request.policyReason ? [request.policyReason] : undefined),
        riskTargetPath: request.policyCall?.risk?.targetPath
      })
      if (override) pendingSandboxOverrides.record(request.toolCallId, override)
    },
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
    environmentBinding: () => liveEnvironmentBinding
  })
  const capabilityRegistrarRef: {
    current?: {
      register(
        tools: readonly PhiTool[],
        signal?: AbortSignal,
        options?: { replaceOwned?: boolean }
      ): Promise<string[]>
      retire(names: readonly string[], signal?: AbortSignal): Promise<void>
    }
  } = {}
  const customToolsRef: { current: PhiTool[] } = { current: [] }
  const capabilityController = createCapabilityActivationController({
    isPlanModeActive: () => parentRef.current?.session.getPlanModeState()?.enabled === true,
    registerDesktopTools: async (tools, signal) => {
      const registrar = capabilityRegistrarRef.current
      if (!registrar) return []
      const added = await registrar.register(tools, signal, { replaceOwned: true })
      const addedSet = new Set(added)
      if (addedSet.size > 0) {
        const deduped = customToolsRef.current.filter((tool) => !addedSet.has(tool.name))
        customToolsRef.current.splice(
          0,
          customToolsRef.current.length,
          ...deduped,
          ...tools.filter((tool) => addedSet.has(tool.name))
        )
        recordSessionDeclaredToolClassifications(sessionId, customToolsRef.current)
        syncReadOnlyToolNames(readOnlyToolNames, customToolsRef.current, resourceSnapshot.phiAgents)
      }
      return added
    },
    retireDesktopTools: async (names, signal) => {
      const retireSet = new Set(names)
      if (retireSet.size === 0) return
      const registrar = capabilityRegistrarRef.current
      if (registrar) await registrar.retire(names, signal)
      clearSessionDeclaredToolClassifications(sessionId, retireSet)
      const remaining = customToolsRef.current.filter((tool) => !retireSet.has(tool.name))
      customToolsRef.current.splice(0, customToolsRef.current.length, ...remaining)
      syncReadOnlyToolNames(readOnlyToolNames, customToolsRef.current, resourceSnapshot.phiAgents)
    },
    refreshLeasedMcpTools: async (tools, signal) => {
      signal?.throwIfAborted()
      const session = parentRef.current?.session
      if (!session) throw new Error('Session is not initialized for MCP tool refresh')
      await scheduleMcpToolRefresh(session, tools)
    },
    connectMcpServers: async (serverNames, signal) => {
      signal?.throwIfAborted()
      const entry = sessions.get(sessionId)
      if (!entry || entry.disposing) return { errors: {} }
      const { connectMcpServersOnDemand } = await loadWorkerMcpRuntime()
      return connectMcpServersOnDemand(entry, serverNames, signal)
    }
  })
  const directEvidenceStore = new ExecutionEvidenceStore()
  const resolveScriptToolSkillRef: { current?: (toolName: string) => string | undefined } = {}
  const directContextRef: {
    sessionRunId: string
    intents: readonly import('../../../../shared/planRunTypes').PlanMethodIntent[]
  } = { sessionRunId: 'direct_0', intents: [] }
  const getLiveSessionToolNames = (): string[] =>
    parentRef.current?.session.getEnabledToolNames?.() ??
    parentRef.current?.session.getActiveToolNames?.() ??
    []
  const extensionFactories = noTools
    ? [createCursorStreamRecoveryExtension(() => parentRef.current?.session.agent)]
    : [
        ...createMainSessionExtensions(extensionConfig, extensionHost, {
          executionHarness: {
            writeLeases: agentRuns.writeLeases,
            isPlanModeActive: () => parentRef.current?.session.getPlanModeState()?.enabled === true,
            hasPendingAsyncWork: () => sessionHasPendingAsyncWork(parentRef.current?.session),
            getTodoPhases: () => parentRef.current?.session.getTodoPhases(),
            getActivePlanSummary: () =>
              dependencies.kernelServices?.plans?.getUnfinishedPlanSummary?.(sessionId),
            evidenceStore: directEvidenceStore,
            extractDirectIntents: (prompt, sessionRunId) =>
              extractDirectMethodIntents({
                prompt,
                sessionRunId,
                knownCapabilities: collectKnownDirectCapabilities({
                  snapshot: resourceSnapshot,
                  mcpSummaries: capabilityController.listMcpSummaries(),
                  skillNames: sessionResourceLoader.current
                    ?.getSkills()
                    .skills.map((skill) => skill.name)
                })
              }),
            onDirectContextChanged: (ctx) => {
              directContextRef.sessionRunId = ctx.sessionRunId
              directContextRef.intents = ctx.intents
            },
            onVerificationSummary: (summary) => {
              sessionManager.appendCustomEntry('phi_direct_method_verification', summary)
            },
            resolveScriptToolSkill: (toolName) => resolveScriptToolSkillRef.current?.(toolName),
            wrapperSupported: executionProfile.wrapperSupported,
            getActiveTools: () =>
              resolveOrientationActiveTools(
                getLiveSessionToolNames(),
                record.desktopHostCapabilities
              )
          },
          todoCompat: {
            getTodoPhases: () => parentRef.current?.session.getTodoPhases(),
            setTodoPhases: (phases) =>
              parentRef.current?.session.setTodoPhases(toOmpTodoPhases(phases)),
            persistTodoPhases: (phases) => {
              sessionManager.appendCustomEntry('user_todo_edit', { phases })
            }
          }
        }),
        createLiveResourcePromptExtension({
          snapshot: resourceSnapshot,
          loader: () => sessionResourceLoader.current,
          includeSkills: true,
          executionProfile,
          getActiveTools: () => new Set(getLiveSessionToolNames()),
          listMcpSummaries: () => capabilityController.listMcpSummaries(),
          listUnavailableMcpServers: () => capabilityController.listUnavailableMcpServers(),
          getRevision: () => capabilityController.getRevision(),
          dynamicDiscovery: {
            mode: record.dynamicDiscoveryMode === 'shadow' ? 'shadow' : 'inject',
            getContext: (prompt) =>
              buildMainDiscoveryContext({
                record,
                cwd,
                prompt,
                workMode,
                isPlanReview: parentRef.current?.session.getPlanModeState()?.enabled === true,
                hasActivePlanExecution: Boolean(sessions.get(sessionId)?.planStepsProposal),
                snapshot: resourceSnapshot,
                permissionVersion: capabilityController.getRevision(),
                wslAvailable: executionProfile.hostKind === 'wsl2',
                environmentBinding: liveEnvironmentBinding,
                customToolNames: customToolsRef.current.map((tool) => tool.name),
                sessionToolNames: getLiveSessionToolNames(),
                activeIntents: directContextRef.intents
              })
          }
        }),
        createPlanStepsExtension(extensionHost, { availableAgents: phiAgents.map((a) => a.name) }),
        createPlanStepRetryExtension(extensionHost),
        createCheckEnvironmentExtension(extensionHost, { cwd }),
        createResearchReadExtension(agentRuns),
        createCursorStreamRecoveryExtension(() => parentRef.current?.session.agent)
      ]
  const registry = await createSessionToolRegistry({
    record,
    sessionId,
    cwd,
    agentDir,
    settingsCwd,
    settings,
    resourceSnapshot,
    environmentBinding: liveEnvironmentBinding,
    getEnvironmentBinding: () => liveEnvironmentBinding,
    extensionFactories,
    ctx,
    parentRef,
    browserTextVault,
    memoryPolicy,
    memoryTarget,
    agentRuns,
    phiAgents,
    capabilityController,
    ...(clusterExecutionEnv ? { clusterExecutionEnv } : {}),
    directRunContext: () => ({
      sessionRunId: directContextRef.sessionRunId,
      intents: directContextRef.intents,
      onReceipt: (receipt) => {
        directEvidenceStore.ingestReceipt(receipt)
      },
      findExecutionByWrapperRunId: (wrapperRunId) =>
        directEvidenceStore.listExecutions().find((rec) => rec.wrapperRunId === wrapperRunId)
    }),
    ...(dependencies.kernelServices?.plans?.getStepForbiddenIntents
      ? {
          getStepForbiddenIntents: (planRunId, stepId) =>
            dependencies.kernelServices!.plans!.getStepForbiddenIntents!(
              sessionId,
              planRunId,
              stepId
            )
        }
      : {}),
    ...(dependencies.kernelServices?.plans?.recordToolReceipt
      ? {
          onPlanStepToolReceipt: (receipt) => {
            dependencies.kernelServices?.plans?.recordToolReceipt?.(sessionId, receipt)
          }
        }
      : {}),
    ...(dependencies.kernelServices?.plans?.findExecutionByWrapperRunId
      ? {
          findExecutionByWrapperRunId: (planRunId, wrapperRunId) =>
            dependencies.kernelServices?.plans?.findExecutionByWrapperRunId?.(
              sessionId,
              planRunId,
              wrapperRunId
            )
        }
      : {}),
    resolveDefaultEnvIdentity: (ecosystem) => {
      const hostLabel = record.executionHost === 'ssh' ? 'ssh' : 'local'
      const synced = managedShimController?.sync()
      const eco = synced?.resolutions.find((item) => item.ecosystem === ecosystem)
      if (!eco) return undefined
      const entryPath =
        ecosystem === 'r'
          ? (eco.executables.Rscript ?? eco.executables.R ?? eco.prefix ?? eco.envName)
          : (eco.executables.python3 ?? eco.executables.python ?? eco.prefix ?? eco.envName)
      const prefix = eco.prefix ?? entryPath
      if (!entryPath || !prefix) return undefined
      return {
        ecosystem,
        host: hostLabel,
        source: eco.source,
        entryPath,
        prefix,
        ...(eco.envId ? { envId: eco.envId } : {}),
        ...(eco.envName ? { envName: eco.envName } : {}),
        ...(eco.lockSha256 ? { lockSha256: eco.lockSha256 } : {})
      }
    },
    resolveEcosystemEnvironment: (ecosystem) => {
      const synced = managedShimController?.sync()
      const eco = synced?.resolutions.find((item) => item.ecosystem === ecosystem)
      return (
        managedResolutionToEnvRef(eco, ecosystem) ??
        (ecosystem === 'r' ? 'phi:r@1' : 'phi:python@1')
      )
    },
    onEnvironmentReady: (next) => {
      if (
        !liveEnvironmentBinding ||
        classifyBindingEcosystem(liveEnvironmentBinding.ref, liveEnvironmentBinding.variables) ===
          classifyBindingEcosystem(next.ref, next.variables)
      ) {
        liveEnvironmentBinding = next
      }
      const ext = managedShimController ? deriveManagedEnvExtensionFromBinding(next) : undefined
      if (ext && managedShimController) {
        managedShimController.setLocalExtension(ext.ecosystem, {
          envName: ext.envName,
          prefix: ext.prefix,
          source: ext.source,
          ...(ext.rLibs ? { rLibs: ext.rLibs } : {})
        })
      }
      applyEvalPythonInterpreterOverride(settings, next, () =>
        managedShimController ? managedShimController.sync() : { resolutions: [] }
      )
    },
    onAgentsChanged: () => {
      agentPolicies.splice(0, agentPolicies.length, ...phiExtensionAgents(phiAgents))
      syncReadOnlyToolNames(readOnlyToolNames, registeredCustomTools, resourceSnapshot.phiAgents)
      capabilityController.markChanged()
    }
  })
  sessionResourceLoader.current = registry.resources
  resolveScriptToolSkillRef.current = registry.resolveScriptToolSkill
  const {
    resources,
    customTools,
    capabilityRegistrar,
    agentRunners,
    stopAgentRunNotices,
    reloadAgents,
    reloadScriptTools,
    applyResourceReload
  } = registry
  capabilityRegistrarRef.current = capabilityRegistrar
  customToolsRef.current = customTools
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
    const { mcpTools, initialUnavailableMcpServers } = await discoverLeasedMcpTools(
      leasedMcp,
      Boolean(mcpServers)
    )
    if (mcpTools) capabilityController.setInitialLeasedMcp(mcpTools)
    if (!noTools && desktopMcpBinding) {
      const desktopMcp = await loadDesktopMcpHostTools({
        sessionId,
        cwd,
        bindingId: desktopMcpBinding,
        registeredToolNames: [
          ...customTools.map((tool) => tool.name),
          ...(mcpTools ?? []).map((tool) => tool.name)
        ]
      })
      filterDesktopMcpToolsForHost(desktopMcp.tools, record, resourceSnapshot)
      capabilityController.setInitialDesktopMcp(desktopMcp)
      const initialDesktopTools = capabilityController.getInitialActiveDesktopTools()
      capabilityRegistrar.claimOwned(initialDesktopTools.map((tool) => tool.name))
      customTools.push(...initialDesktopTools)
    }
    const extensionDeclaredTools: ReadonlyArray<{
      readonly name: string
      readonly approval: 'read'
    }> = noTools
      ? []
      : [
          ...(workMode === 'auto'
            ? [{ name: ENTER_PLAN_MODE_TOOL_NAME, approval: 'read' as const }]
            : []),
          { name: 'propose_plan_steps', approval: 'read' as const },
          { name: 'retry_plan_step', approval: 'read' as const },
          { name: CHECK_ENVIRONMENT_TOOL_NAME, approval: 'read' as const }
        ]
    recordSessionDeclaredToolClassifications(sessionId, [...extensionDeclaredTools, ...customTools])
    if (initialUnavailableMcpServers.length > 0) {
      capabilityController.setUnavailableMcpServers(initialUnavailableMcpServers)
    }
    if (!noTools) {
      applyEvalPythonInterpreterOverride(settings, extensionHost.environmentBinding(), () =>
        managedShimController ? managedShimController.sync() : { resolutions: [] }
      )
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
                executionProfile,
                ...formatMainClusterPromptOption(clusterExecutionEnv),
                allowMemoryUrl: Boolean(memoryTarget && !desktopServices),
                ...(managedShimController
                  ? { runtimeEnvironmentsBlock: managedShimController.formatPromptBlock() }
                  : {}),
                activeTools: resolveMainPromptActiveTools({
                  session: liveSession,
                  customTools,
                  resources
                })
              }),
              ...(memoryBlock ? [memoryBlock] : []),
              ...(resources
                ? [
                    liveResourceBlock(resources, resourceSnapshot, true, {
                      mcpTools: capabilityController.listMcpSummaries(),
                      unavailableMcpServers: capabilityController.listUnavailableMcpServers(),
                      executionProfile
                    })
                  ]
                : [])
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
    parentRef.current = result
    applyCustomToolConcurrency(result.session, customTools)
    if (!noTools) {
      const evalEnvGuards = new Map<string, PersistentProcessEnvGuard>()
      const getEvalEnvGuard = (ecosystem: string): PersistentProcessEnvGuard => {
        let guard = evalEnvGuards.get(ecosystem)
        if (!guard) {
          guard = new PersistentProcessEnvGuard()
          evalEnvGuards.set(ecosystem, guard)
        }
        return guard
      }
      const resolveEvalEnvIdentity = createEvalEnvIdentityResolver({
        hostLabel: record.executionHost === 'ssh' ? 'ssh' : 'local',
        getEnvironmentBinding: () => extensionHost.environmentBinding(),
        ...(managedShimController ? { syncManagedShims: () => managedShimController.sync() } : {})
      })
      installProcessOwnershipToolWrapper(
        result.session,
        { sessionId },
        {
          environmentBinding: extensionHost,
          ...(managedShimController
            ? { managedShimDir: () => managedShimController.sync().shimDir }
            : {}),
          allowHostBypass: false,
          ...(osSandbox ? { osSandbox } : {}),
          isOsSandboxEnabled,
          consumeSandboxOverride: (toolCallId) => pendingSandboxOverrides.consume(toolCallId),
          getEvalEnvGuard,
          resolveEvalEnvIdentity
        }
      )
      installAtomicWriteToolWrapper(result.session, { cwd: settingsCwd, sessionId })
    }
    const access = dependencies.modelAccess
    syncAutoCompactionPolicyForModel(result.session.settings, result.session.model?.api)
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
    const baseStreamFn = result.session.agent.streamFn
    const samplingAwareStreamFn: typeof baseStreamFn = (model, context, options) => {
      const savedSampling = resolveCustomModelSampling(model.provider, model.id, agentDir)
      if (!savedSampling) return baseStreamFn(model, context, options)
      return baseStreamFn(
        model,
        context,
        mergeCustomModelSamplingOptions(
          savedSampling,
          options as Record<string, unknown> | undefined
        ) as typeof options
      )
    }
    result.session.agent.streamFn = createThinkingLoopGuardStreamFn(samplingAwareStreamFn)
    installAutoWorkModeBatchGuard(result.session.agent, workMode === 'auto')
    if (leasedMcp) {
      await syncLeasedMcpOnSession(leasedMcp.manager, mcpTools, capabilityController, (tools) =>
        result.session.refreshMCPTools(tools)
      )
    }

    if (!noTools) {
      const { syncFeaturedApiKeysForSession } = await loadWorkerMcpRuntime()
      await syncFeaturedApiKeysForSession(
        result,
        agentDir,
        undefined,
        undefined,
        capabilityController
      )
    }

    installBrowserTextPreDispatchRedaction(result.session, browserTextVault)

    followSessionModelForSubagents(result.session, settings)

    stopNativeTaskRunNotices = subscribeToNativeTaskRunNotices({
      eventBus: result.subagentEventBus ?? result.eventBus,
      sessionId,
      requestHost
    })

    result.session.subscribe((event) => {
      recordShellJobDescriptionFromEvent(sessionId, event)
      sendEvent('sessionEvent', translateOmpEvent(event, result.session), { sessionId })
      if (event.type !== 'message_update') {
        sendEvent('sessionState', serializeSessionState(result), { sessionId })
      }
    })
    syncReadOnlyToolNames(readOnlyToolNames, customTools, resourceSnapshot.phiAgents)
    registerSessionClusterReaper(sessionId)
    sessions.set(sessionId, {
      result,
      agentDir,
      context: ctx,
      agentRuns,
      agentRunners,
      readOnlyToolNames,
      reloadAgents,
      reloadScriptTools,
      applyResourceReload,
      stopAgentRunNotices,
      stopNativeTaskRunNotices,
      ...(stopModelAccessSync ? { stopModelAccessSync } : {}),
      ...(managedShimController
        ? { disposeManagedShims: () => managedShimController.dispose() }
        : {}),
      ...(stopKernelAgentRunNotices ? { stopKernelAgentRunNotices } : {}),
      ...(dependencies.kernelServices?.plans
        ? { kernelPlanRuntime: dependencies.kernelServices.plans }
        : {}),
      browserTextVault,
      mcpLeases,
      closeDesktopMcp: () => capabilityController.closeDesktopMcp(),
      capabilityController,
      ...(resources ? { resourceLoader: resources } : {}),
      resourceSnapshot,
      executionHost: record.executionHost === 'ssh' ? 'ssh' : 'local',
      mcpEgressAuthorized: record.mcpEgressAuthorized === true,
      ...(typeof record.remoteTargetHostId === 'string' && record.remoteTargetHostId.trim()
        ? { remoteTargetHostId: record.remoteTargetHostId.trim() }
        : {}),
      ...(leasedMcp
        ? { ownedMcpManager: leasedMcp.manager, ownedStdioTransports: leasedMcp.transports }
        : {})
    })
    return { sessionId, state: serializeSessionState(result) }
  } catch (error) {
    clearSessionPolicySnapshot(sessionId)
    stopNativeTaskRunNotices?.()
    stopModelAccessSync?.()
    managedShimController?.dispose()
    stopKernelAgentRunNotices?.()
    try {
      await created?.session.dispose()
    } catch {
      /* Preserve the original creation error while completing owned cleanup. */
    } finally {
      await capabilityController.closeDesktopMcp().catch(() => undefined)
      await disconnectLeasedMcpManager(leasedMcp?.manager, leasedMcp?.transports)
      for (const lease of mcpLeases.values()) lease.release()
      if (!created && preparedSessionManager)
        await preparedSessionManager.close().catch(() => undefined)
    }
    throw error
  }
}
