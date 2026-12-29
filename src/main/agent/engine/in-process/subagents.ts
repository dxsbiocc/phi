import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { SessionManager, Settings, type CreateAgentSessionResult } from '@oh-my-pi/pi-coding-agent'
import {
  ManagedEnvShimController,
  classifyBindingEcosystem,
  createEvalEnvGuardPool,
  createEvalEnvIdentityResolver,
  createOsSandboxRuntime,
  type ManagedEcosystemOverride,
  createPendingSandboxOverrideStore,
  createSpecialistExtensions,
  deriveSandboxOverrideFromApproval,
  installAtomicWriteToolWrapper,
  installProcessOwnershipToolWrapper,
  type ExecutionEvidenceRecord,
  type PhiExtensionConfig,
  type PhiExtensionEnvironmentBinding,
  type ToolExecutionReceipt
} from '../phi-extension'
import {
  attachSubagentAbortCleanup,
  bindSpecialistEnvironment,
  buildSubagentPlanStepReceiptExtension,
  computeNextSubagentBinding,
  logAuditWorkspaceDrift,
  registerBindingOnShimController,
  resolveSpecialistEnvironmentBinding,
  resolveSubagentEcosystemRef,
  specialistThinkingLevel,
  stringRecord,
  type SubagentDirectRunContext
} from './subagent-env-helpers'
import { applyCustomToolConcurrency, toOmpCustomTool } from '../tool-adapter'
import { adaptOmpSessionEvents } from '../events'
import { mainSkillEnablementOptions } from '../main-skill-enablement'
import { type PhiAgentDefinition } from '../../agents/definition'
import { selectAgentModel } from '../../agents/model-selection'
import type { WriteLeaseStore } from '../../agents/write-leases'
import { type AgentSessionLike } from '../../agents/runner'
import { filterAgentDeclaredToolsForRole, resolveAgentTools } from '../../agents/tool-resolution'
import {
  isIsolatedAuditComputeAgent,
  isSystemReadOnlyPlanAgent
} from '../../../../shared/planRunTypes'
import {
  buildAuditScratchEnv,
  captureWorkspaceDriftSnapshot,
  createAuditScratchDir,
  createAuditScratchGuardExtension,
  detectWorkspaceDrift,
  recordAuditBoundaryDiagnostic,
  type WorkspaceDriftReport
} from './audit-scratch-guard'
import { createPlanStepCapabilityGuardExtension } from './plan-step-capability-guard'
import { buildControlledChildMcpTools, type ChildMcpProxyCandidate } from './child-mcp-proxy'
import { PlanHostBlockedError, type PlanCapabilityBlock } from '../../agents/plan-host-block'
import { installSpecialistToolCallExtensions } from './specialist-tool-call-extensions'
import { AGENT_REPORT_PROTOCOL } from '../../agents/report'
import { buildPhiSpecialistSystemPrompt, filterPersonaContextFile } from '../../main-system-prompt'
import type { ClusterExecutionEnvContext } from '../phi-extension/lib/cluster-execution-env'
import { formatSpecialistClusterPromptOption } from './cluster-env-helper'
import { buildEnvBuildTool, shouldRegisterEnvBuildTool } from '../../content/env-build-tool'
import { buildEnvDiagnoseTool } from '../../content/env-diagnose-tool'
import { buildEnvRequestTool } from '../../content/env-request-tool'
import { buildScriptTools, buildSkillRunTool } from '../../content/skill-tools'
import {
  buildCapabilityTools,
  type CapabilityMcpRuntimeSummary
} from '../../packages/capability-tools'
import { buildCapabilityValidateTool } from '../../packages/capability-validate-tool'
import { parseMcpToolName } from '../phi-extension/lib/capabilities-block'
import { buildResourceSearchTool, RESOURCE_SEARCH_TOOL_NAME } from '../../resources/resource-tools'
import { readDirectSkills } from '../../runtime/direct-skills'
import { specialistSkillFiles } from './specialist-skills'
import { ScriptToolDescriptor } from '../../content/skill-tool-types'
import { filterEnabledMainSkills, selectDeclaredSpecialistSkills } from '../../enablement'
import { createCapabilityToolRegistrar, isInstalledCapabilitySkillFile } from './capability-refresh'
import { RuntimeContext, isRecord } from './common'
import { createInProcessExtensionHost } from './extension-host'
import { requestHost } from './ipc'
import { assertInProcessLocalProject } from './local-project-boundary'
import { resourceOptions } from './resources'
import { createModelAccessStreamFn } from './cursor-stream-reconnect'
import { resolveCustomModelSampling } from '../../custom-providers'
import { mergeCustomModelSamplingOptions } from '../../../../shared/customProviderTypes'
import {
  allowApprovalWaits,
  applyEvalPythonInterpreterOverride,
  applyForeignHomeSkillsPolicy,
  disableBundledSdkPersonality,
  disableNativeServiceLaunch,
  disableSpeculativeCompactionDeferral,
  syncAutoCompactionPolicyForModel
} from './settings'
import { modelBySelector } from './runtime-context'
import { createAgentSession, DefaultResourceLoader } from './session-factory'
import { createSessionModelAvailability } from './session-model-availability'
import { injectNativeToolAbortSignal } from './native-tool-abort'
import {
  getSessionPolicySnapshot,
  recordSessionDeclaredToolClassifications
} from './tool-policy-store'
import { phiToolFunctions } from './tool-support'
import {
  createPlanStepDiscoveryState,
  resolveCapabilityCatalogWithDiskFallback
} from './session-discovery-helpers'
import type { CapabilityCatalogSnapshot } from './capability-prerouter'

/** Builds an in-memory session for one scanned Phi agent, inheriting parent approval & model routing. */

export {
  bindSpecialistEnvironment,
  resolveSpecialistEnvironmentBinding,
  specialistThinkingLevel,
  stringRecord
}

export async function createPhiAgentSession(
  definition: PhiAgentDefinition,
  deps: {
    sessionId: string
    cwd: string
    agentDir: string
    ctx: RuntimeContext
    resourceOptions: unknown
    getResourceOptions?: () => unknown
    enableToolApproval: boolean
    projectBound: boolean
    executionHost?: 'local' | 'ssh'
    clusterExecutionEnv?: ClusterExecutionEnvContext
    agentRunId?: string
    writeLeases?: WriteLeaseStore
    signal?: AbortSignal
    planStep?: true
    planRunId?: string
    stepId?: string
    /** Optional forbidden method intents active for this PlanStep child session (§3.1). */
    planForbiddenIntents?: readonly import('../../../../shared/planRunTypes').PlanMethodIntent[]
    onPlanStepToolReceipt?: (receipt: ToolExecutionReceipt) => void
    /** Optional Direct/Auto parent context for child-run constraint enforcement & receipt forwarding (§3.1/§3.4). */
    directRunContext?: () => SubagentDirectRunContext | undefined
    findExecutionByWrapperRunId?: (
      planRunId: string | undefined,
      wrapperRunId: string
    ) => ExecutionEvidenceRecord | undefined
    parentEnvironmentBinding?: PhiExtensionEnvironmentBinding
    parentLocalExtensions?: Partial<Record<'python' | 'r', ManagedEcosystemOverride>>
    skillTools?: ScriptToolDescriptor[]
    getSkillTools?: () => ScriptToolDescriptor[] | undefined
    parentAllowedSkills?: () => readonly string[]
    capabilityCatalog?: CapabilityCatalogSnapshot
    getCapabilityCatalog?: () => CapabilityCatalogSnapshot | undefined
    dynamicDiscoveryMode?: 'shadow' | 'inject'
    childMcpProxyCandidates?: () => readonly ChildMcpProxyCandidate[]
    mcpEgressAuthorized?: boolean
    isMcpEgressAuthorized?: () => boolean
    isMcpToolActive?: (toolName: string) => boolean
    inspectMcpRuntime?: () => {
      summaries: readonly CapabilityMcpRuntimeSummary[]
      unavailableServers: readonly string[]
    }
    onCapabilitiesInstalled?: (result: unknown, signal?: AbortSignal) => Promise<void>
    parent: () => CreateAgentSessionResult | undefined
  }
): Promise<AgentSessionLike> {
  const { sessionId, cwd, agentDir, ctx } = deps
  assertInProcessLocalProject(deps)
  const runtimeDefinition = definition
  const sessionCwd = cwd
  const isPlanStep = runtimeDefinition.name === 'PlanStep'
  const isIsolatedAudit = isIsolatedAuditComputeAgent(runtimeDefinition.name)
  const canExecuteArbitraryTools = !isSystemReadOnlyPlanAgent(runtimeDefinition.name)
  // Remote Kernel SSH sessions execute subagents.ts directly on the remote SSH host,
  // so createAuditScratchDir creates /tmp/phi-audit-runs/<agentRunId> directly on the remote host.
  const auditScratchDir = isIsolatedAudit ? createAuditScratchDir(deps.agentRunId) : undefined
  const preAuditWorkspaceSnapshot = auditScratchDir
    ? captureWorkspaceDriftSnapshot(sessionCwd)
    : undefined
  // PlanInspect never binds environments. ScientificAudit inherits the parent's
  // read-only environment binding so verification scripts can use the same Python/R
  // packages while keeping the project workspace strictly read-only.
  const binding = canExecuteArbitraryTools
    ? await resolveSpecialistEnvironmentBinding(
        runtimeDefinition,
        deps,
        deps.parentEnvironmentBinding
      )
    : isIsolatedAudit
      ? deps.parentEnvironmentBinding
      : undefined
  let liveBinding: PhiExtensionEnvironmentBinding | undefined = binding
    ? {
        ref: binding.ref,
        variables: {
          ...binding.variables,
          ...(auditScratchDir ? buildAuditScratchEnv(auditScratchDir) : {})
        },
        ...(binding.pluginId ? { pluginId: binding.pluginId } : {})
      }
    : undefined
  const childSessionRef: { current?: CreateAgentSessionResult['session'] } = {}
  const capabilityRegistrar =
    isPlanStep && canExecuteArbitraryTools
      ? createCapabilityToolRegistrar(() => childSessionRef.current)
      : undefined
  const extensionConfig: PhiExtensionConfig = {
    cwd: sessionCwd,
    agentDir,
    projectBound: deps.projectBound,
    enableToolApproval: deps.enableToolApproval,
    sessionId,
    ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
    useBrowserTextVault: false,
    // Environment binding + process ownership + audit scratch env are composed
    // at tool execution time via installProcessOwnershipToolWrapper so
    // beforeToolCall never pollutes OMP assistant history.
    ...(auditScratchDir ? { extraAllowedWriteRoots: [auditScratchDir] } : {})
  }
  const osSandbox = (() => {
    if (process.env.PHI_OS_SANDBOX === '0') return undefined
    try {
      return createOsSandboxRuntime({
        cwd: sessionCwd,
        agentDir,
        ...(auditScratchDir ? { extraAllowedWriteRoots: [auditScratchDir] } : {})
      })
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
  const lockedInPlanModeAtStart =
    !isPlanStep && deps.parent()?.session.getPlanModeState?.()?.enabled === true
  const extensionHost = createInProcessExtensionHost({
    cwd: sessionCwd,
    agentDir: deps.agentDir,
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
        cwd: sessionCwd,
        ...(inputCwd ? { inputCwd } : {}),
        outsideProject: request.outsideProject,
        riskReasons:
          request.policyCall?.risk?.reasons ??
          (request.policyReason ? [request.policyReason] : undefined),
        riskTargetPath: request.policyCall?.risk?.targetPath
      })
      if (override) pendingSandboxOverrides.record(request.toolCallId, override)
    },
    ...(auditScratchDir ? { extraAllowedWriteRoots: [auditScratchDir] } : {}),
    planModeActive: () => lockedInPlanModeAtStart,
    environmentBinding: () => liveBinding
  })
  // Guards and approval run via tool_call hooks; ownership/env are applied at execution time.
  let lastPlanCapabilityBlock: PlanCapabilityBlock | undefined
  let unresolvedLoopBlock: PlanCapabilityBlock | undefined
  const planStepReceiptExtension = buildSubagentPlanStepReceiptExtension(deps)
  const planStepDiscovery = isPlanStep
    ? createPlanStepDiscoveryState({
        cwd: sessionCwd,
        agentDir,
        executionHost: deps.executionHost,
        mode: deps.dynamicDiscoveryMode,
        explicitCatalog: deps.capabilityCatalog,
        getCapabilityCatalog: deps.getCapabilityCatalog,
        getEnvironmentRef: () => liveBinding?.ref,
        getEgressAuthorized: () =>
          deps.isMcpEgressAuthorized?.() ?? deps.mcpEgressAuthorized === true,
        planForbiddenIntents: deps.planForbiddenIntents
      })
    : undefined
  const toolCallFactories = [
    ...createSpecialistExtensions(extensionConfig, extensionHost, {
      ...(isPlanStep ? { skipPlanReviewGuard: true } : {}),
      ...(deps.writeLeases ? { writeLeases: deps.writeLeases } : {}),
      ...(deps.planStep === true
        ? {
            onHardBlockChange: (block) => {
              unresolvedLoopBlock = block
                ? { reason: 'loop_exhausted', toolCallId: block.toolCallId }
                : undefined
            }
          }
        : {})
    }),
    ...(planStepReceiptExtension ? [planStepReceiptExtension] : []),
    ...(planStepDiscovery ? [planStepDiscovery.extension] : []),
    ...(capabilityRegistrar ? [capabilityRegistrar.extension] : [])
  ]
  const owningPluginId = liveBinding?.pluginId ?? runtimeDefinition.pluginId
  const skillHost: {
    runtimeSessionId: string
    agentRunId?: string
    environmentBinding?: PhiExtensionEnvironmentBinding
    pluginId?: string
    resolveEcosystemEnvironment?: (ecosystem: 'python' | 'r') => string | undefined
  } = {
    runtimeSessionId: sessionId,
    ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
    ...(liveBinding ? { environmentBinding: liveBinding } : {}),
    ...(owningPluginId ? { pluginId: owningPluginId } : {}),
    resolveEcosystemEnvironment: (eco) =>
      resolveSubagentEcosystemRef(subagentShimController, eco, deps.executionHost)
  }
  const settings = (await Settings.init({ cwd: sessionCwd, agentDir })).overlay()
  disableSpeculativeCompactionDeferral(settings)
  allowApprovalWaits(settings)
  applyForeignHomeSkillsPolicy(settings)
  disableNativeServiceLaunch(settings)
  disableBundledSdkPersonality(settings)
  const baseLoaderOptions =
    isRecord(deps.resourceOptions) || !canExecuteArbitraryTools
      ? resourceOptions({
          ...(isRecord(deps.resourceOptions) ? deps.resourceOptions : {}),
          cwd: sessionCwd,
          agentDir,
          additionalSkillFiles: canExecuteArbitraryTools
            ? specialistSkillFiles(deps.resourceOptions, agentDir, sessionCwd)
            : []
        })
      : undefined
  const initialDynamicSkillPaths = new Set(baseLoaderOptions?.additionalSkillPaths ?? [])
  const loader = baseLoaderOptions
    ? new DefaultResourceLoader({
        ...baseLoaderOptions,
        ...(!canExecuteArbitraryTools
          ? { noExtensions: true, additionalExtensionPaths: [], noSkills: true }
          : {}),
        ...(isPlanStep
          ? {
              skillsOverride: (base) => {
                const resolved = baseLoaderOptions.skillsOverride?.(base) ?? base
                if (baseLoaderOptions.noSkills) return resolved
                const latestOptions = deps.getResourceOptions?.() ?? deps.resourceOptions
                const dynamicFiles = specialistSkillFiles(latestOptions, agentDir, sessionCwd)
                const installed = readDirectSkills(dynamicFiles)
                const installedPaths = new Set(installed.map((skill) => skill.filePath))
                const available = resolved.skills.filter(
                  (skill) =>
                    !isInstalledCapabilitySkillFile(skill.filePath, agentDir) &&
                    !initialDynamicSkillPaths.has(skill.filePath) &&
                    !installedPaths.has(skill.filePath)
                )
                return { ...resolved, skills: [...available, ...installed] }
              }
            }
          : {}),
        agentsFilesOverride: (base) => filterPersonaContextFile(base, join(agentDir, 'AGENTS.md')),
        settingsManager: settings
      })
    : undefined
  if (loader) await loader.reload()
  const resolvePlanStepAllowedSkills = (): string[] => {
    const parentSkills = deps.parentAllowedSkills?.()
    if (parentSkills !== undefined) {
      return [...new Set([...parentSkills, ...runtimeDefinition.skills])]
    }
    if (!loader) return [...runtimeDefinition.skills]
    const enabledMain = filterEnabledMainSkills(
      loader.getSkills().skills,
      mainSkillEnablementOptions(sessionCwd, agentDir)
    ).map((skill) => skill.name)
    return [...new Set([...enabledMain, ...runtimeDefinition.skills])]
  }
  const planStepAllowedSkills = isPlanStep ? resolvePlanStepAllowedSkills() : []
  const allowedSkillNames = !canExecuteArbitraryTools
    ? []
    : isPlanStep
      ? planStepAllowedSkills
      : runtimeDefinition.skills
  const skills = loader
    ? selectDeclaredSpecialistSkills(loader.getSkills().skills, allowedSkillNames)
    : undefined
  if (planStepDiscovery && skills) planStepDiscovery.skills = skills

  const toDiscoveryMcpSummary = (tool: {
    readonly name: string
    readonly description?: string
  }): import('../phi-extension/lib/capabilities-block').CapabilityMcpToolSummary & {
    readonly description?: string
  } => {
    const parsed = parseMcpToolName(tool.name)
    return {
      name: tool.name,
      ...(parsed.server ? { server: parsed.server } : {}),
      ...(parsed.tool ? { tool: parsed.tool } : {}),
      ...(tool.description ? { description: tool.description } : {}),
      // Tools returned by buildControlledChildMcpTools already passed host locality & egress checks.
      executionLocality: 'worker_local',
      active: true
    }
  }

  const currentSkillTools = deps.getSkillTools ? deps.getSkillTools() : deps.skillTools
  let liveAgentSession: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined
  const capabilityTools = isPlanStep
    ? [
        ...buildCapabilityTools(requestHost, {
          runtimeSessionId: sessionId,
          ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
          wrapperInvokeMode: 'direct',
          ...(deps.inspectMcpRuntime ? { inspectMcpRuntime: deps.inspectMcpRuntime } : {}),
          caller: 'planStep',
          isToolActive: (name) =>
            liveAgentSession ? liveAgentSession.getEnabledToolNames().includes(name) : true,
          onInstalled: async (installResult, installSignal) => {
            await deps.onCapabilitiesInstalled?.(installResult, installSignal)
            if (
              !isRecord(installResult) ||
              installResult.ok !== true ||
              (installResult.installed !== true && installResult.reconciled !== true)
            ) {
              return
            }
            installSignal?.throwIfAborted()
            if (loader) await loader.reload()
            const nextAllowed = resolvePlanStepAllowedSkills()
            planStepAllowedSkills.splice(0, planStepAllowedSkills.length, ...nextAllowed)
            if (planStepDiscovery) {
              if (loader) {
                planStepDiscovery.skills = selectDeclaredSpecialistSkills(
                  loader.getSkills().skills,
                  planStepAllowedSkills
                )
              }
              planStepDiscovery.catalog =
                deps.getCapabilityCatalog?.() ??
                resolveCapabilityCatalogWithDiskFallback(undefined, agentDir, sessionCwd)
            }
            await childSessionRef.current?.refreshSkills()
            if (canExecuteArbitraryTools && capabilityRegistrar) {
              const refreshedSkillTools = deps.getSkillTools?.() ?? currentSkillTools ?? []
              const nextScriptTools = buildScriptTools(
                refreshedSkillTools.filter(
                  (tool) =>
                    planStepAllowedSkills.includes(tool.skill) &&
                    (tool.attachTo.includes(runtimeDefinition.name) ||
                      tool.attachTo.includes('main'))
                ),
                requestHost,
                skillHost
              )
              const refreshedProxiedMcpTools = deps.childMcpProxyCandidates
                ? buildControlledChildMcpTools(deps.childMcpProxyCandidates(), {
                    roleName: runtimeDefinition.name,
                    executionHost: deps.executionHost ?? 'local',
                    egressAuthorized: deps.mcpEgressAuthorized === true,
                    ...(deps.isMcpEgressAuthorized
                      ? { isEgressAuthorized: deps.isMcpEgressAuthorized }
                      : {}),
                    ...(deps.isMcpToolActive ? { isToolActive: deps.isMcpToolActive } : {})
                  }).tools
                : []
              const registeredNames = await capabilityRegistrar.register(
                [
                  buildSkillRunTool(
                    requestHost,
                    Object.create(skillHost, {
                      allowedSkills: { value: planStepAllowedSkills, enumerable: true }
                    })
                  ),
                  ...nextScriptTools,
                  ...refreshedProxiedMcpTools
                ],
                installSignal
              )
              if (planStepDiscovery) {
                planStepDiscovery.tools = [
                  ...new Set([...planStepDiscovery.tools, ...registeredNames])
                ]
                if (deps.childMcpProxyCandidates) {
                  planStepDiscovery.mcpTools = refreshedProxiedMcpTools.map(toDiscoveryMcpSummary)
                }
              }
              recordSessionDeclaredToolClassifications(sessionId, [
                ...nextScriptTools,
                ...refreshedProxiedMcpTools
              ])
              if (liveAgentSession) {
                injectNativeToolAbortSignal(
                  liveAgentSession,
                  deps.signal,
                  nextScriptTools.map((tool) => tool.name)
                )
              }
            }
          }
        }),
        buildCapabilityValidateTool({
          cwd: sessionCwd,
          executionHost: deps.executionHost ?? 'local',
          onReload: async (reloadSignal) => {
            await deps.onCapabilitiesInstalled?.({ ok: true, reconciled: true }, reloadSignal)
          }
        })
      ]
    : undefined
  const environmentTools = isPlanStep
    ? [
        buildEnvDiagnoseTool(requestHost, {
          runtimeSessionId: sessionId,
          ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {})
        }),
        ...(shouldRegisterEnvBuildTool(deps.executionHost)
          ? [
              buildEnvBuildTool(requestHost, {
                runtimeSessionId: sessionId,
                ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {})
              })
            ]
          : []),
        buildEnvRequestTool(requestHost, {
          runtimeSessionId: sessionId,
          ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
          ...(owningPluginId ? { pluginId: owningPluginId } : {}),
          ...(liveBinding
            ? { binding: { ...liveBinding, variables: { ...liveBinding.variables } } }
            : { requireEnvironment: true }),
          resolveEcosystemEnvironment: (eco) =>
            skillHost.resolveEcosystemEnvironment?.(eco) ??
            (eco === 'r' ? 'phi:r@1' : 'phi:python@1'),
          agent: runtimeDefinition.name,
          onEnvironmentReady: (next) => applySubagentEnvReady(next)
        })
      ]
    : undefined
  const availableTools = phiToolFunctions(sessionId, agentDir, sessionCwd, runtimeDefinition.name, {
    ...(canExecuteArbitraryTools &&
    (currentSkillTools || isPlanStep || allowedSkillNames.length > 0)
      ? {
          skillRun: buildSkillRunTool(
            requestHost,
            Object.create(skillHost, {
              allowedSkills: { value: allowedSkillNames, enumerable: true }
            })
          )
        }
      : {}),
    ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
    ...(capabilityTools ? { capability: capabilityTools } : {}),
    ...(environmentTools ? { environment: environmentTools } : {})
  })
  const attachedScriptTools = !canExecuteArbitraryTools
    ? []
    : buildScriptTools(
        (currentSkillTools ?? []).filter(
          (tool) =>
            allowedSkillNames.includes(tool.skill) &&
            (tool.attachTo.includes(runtimeDefinition.name) ||
              (isPlanStep && tool.attachTo.includes('main')))
        ),
        requestHost,
        skillHost
      )
  for (const tool of attachedScriptTools) availableTools.set(tool.name, tool)
  recordSessionDeclaredToolClassifications(sessionId, attachedScriptTools)
  if (!isPlanStep && canExecuteArbitraryTools) {
    const envDiagnose = buildEnvDiagnoseTool(requestHost, {
      runtimeSessionId: sessionId,
      ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {})
    })
    availableTools.set(envDiagnose.name, envDiagnose)
    const envRequest = buildEnvRequestTool(requestHost, {
      runtimeSessionId: sessionId,
      ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
      ...(owningPluginId ? { pluginId: owningPluginId } : {}),
      ...(liveBinding
        ? { binding: { ...liveBinding, variables: { ...liveBinding.variables } } }
        : { requireEnvironment: true }),
      resolveEcosystemEnvironment: (eco) =>
        skillHost.resolveEcosystemEnvironment?.(eco) ?? (eco === 'r' ? 'phi:r@1' : 'phi:python@1'),
      agent: runtimeDefinition.name,
      onEnvironmentReady: (next) => applySubagentEnvReady(next)
    })
    availableTools.set(envRequest.name, envRequest)
  }
  // Construct shim controller before createAgentSession so syncPy/eval can resolve
  // managed Python before OMP initializes the session (avoids TDZ & stale defaults).
  const subagentShimController: ManagedEnvShimController | undefined =
    canExecuteArbitraryTools || isIsolatedAudit
      ? new ManagedEnvShimController({
          sessionId: deps.agentRunId ? `${sessionId}-${deps.agentRunId}` : sessionId,
          cwd: sessionCwd,
          agentDir,
          ...(deps.parentLocalExtensions ? { localExtensions: deps.parentLocalExtensions } : {}),
          allowHostBypass: false
        })
      : undefined
  registerBindingOnShimController(subagentShimController, liveBinding, deps.parentLocalExtensions)
  let subagentShimLease: ReturnType<ManagedEnvShimController['acquireLease']> | undefined =
    subagentShimController?.acquireLease()
  const syncPy = (b?: PhiExtensionEnvironmentBinding): void => {
    applyEvalPythonInterpreterOverride(
      settings,
      b ?? extensionHost.environmentBinding(),
      () => subagentShimController?.sync() ?? { resolutions: [] }
    )
  }
  const initiallyBound = Boolean(liveBinding)
  const sshSubagentBindings: Partial<Record<'python' | 'r', PhiExtensionEnvironmentBinding>> = {}
  if (deps.executionHost === 'ssh' && liveBinding) {
    sshSubagentBindings[classifyBindingEcosystem(liveBinding.ref, liveBinding.variables)] =
      liveBinding
  }
  const applySubagentEnvReady = (next: PhiExtensionEnvironmentBinding): void => {
    const step = computeNextSubagentBinding({
      next,
      current: liveBinding,
      initiallyBound,
      owningPluginId,
      executionHost: deps.executionHost,
      sshBindings: sshSubagentBindings
    })
    liveBinding = step.binding
    if (step.updatedSsh || step.adoptedPrimary) {
      if (liveBinding) skillHost.environmentBinding = liveBinding
      if (!step.updatedSsh) {
        const effectiveNextPluginId = next.pluginId ?? owningPluginId
        if (effectiveNextPluginId) skillHost.pluginId = effectiveNextPluginId
        else delete skillHost.pluginId
      }
    }
    if (registerBindingOnShimController(subagentShimController, next) && subagentShimController) {
      const nextLease = subagentShimController.acquireLease()
      subagentShimLease?.release()
      subagentShimLease = nextLease
    }
    syncPy(next)
  }
  let createdSession: CreateAgentSessionResult['session'] | undefined
  let unbindSubagentModelAccess: (() => void) | undefined
  try {
    const getSubagentEvalEnvGuard = createEvalEnvGuardPool()
    syncPy(liveBinding)
    const resolveSubagentEvalIdentity = createEvalEnvIdentityResolver({
      hostLabel: deps.executionHost === 'ssh' ? 'ssh' : 'local',
      getEnvironmentBinding: () => extensionHost.environmentBinding(),
      syncManagedShims: () => subagentShimController?.sync() ?? { resolutions: [] }
    })
    const attachResourceSearch = runtimeDefinition.name === 'Wrapper' || isPlanStep
    if (attachResourceSearch) {
      const resourceSearch = buildResourceSearchTool(requestHost, {
        runtimeSessionId: sessionId,
        ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {})
      })
      availableTools.set(resourceSearch.name, resourceSearch)
    }
    const proxiedMcpTools =
      canExecuteArbitraryTools && deps.childMcpProxyCandidates
        ? buildControlledChildMcpTools(deps.childMcpProxyCandidates(), {
            roleName: runtimeDefinition.name,
            executionHost: deps.executionHost ?? 'local',
            egressAuthorized: deps.mcpEgressAuthorized === true,
            ...(deps.isMcpEgressAuthorized
              ? { isEgressAuthorized: deps.isMcpEgressAuthorized }
              : {}),
            ...(deps.isMcpToolActive ? { isToolActive: deps.isMcpToolActive } : {})
          }).tools
        : []
    const attachedProxiedMcpTools: typeof proxiedMcpTools = []
    for (const mcpTool of proxiedMcpTools) {
      if (!availableTools.has(mcpTool.name)) {
        availableTools.set(mcpTool.name, mcpTool)
        attachedProxiedMcpTools.push(mcpTool)
      }
    }
    const rawDeclaredTools = [...runtimeDefinition.tools]
    for (const tool of attachedScriptTools) {
      if (!rawDeclaredTools.includes(tool.name)) rawDeclaredTools.push(tool.name)
    }
    for (const mcpTool of attachedProxiedMcpTools) {
      if (!rawDeclaredTools.includes(mcpTool.name)) rawDeclaredTools.push(mcpTool.name)
    }
    if (
      canExecuteArbitraryTools &&
      availableTools.has('skill_run') &&
      allowedSkillNames.length > 0 &&
      !rawDeclaredTools.includes('skill_run')
    ) {
      rawDeclaredTools.push('skill_run')
    }
    if (canExecuteArbitraryTools && !rawDeclaredTools.includes('env_diagnose')) {
      rawDeclaredTools.push('env_diagnose')
    }
    if (canExecuteArbitraryTools && !rawDeclaredTools.includes('env_request')) {
      rawDeclaredTools.push('env_request')
    }
    if (attachResourceSearch && !rawDeclaredTools.includes(RESOURCE_SEARCH_TOOL_NAME)) {
      rawDeclaredTools.push(RESOURCE_SEARCH_TOOL_NAME)
    }
    const declaredTools = filterAgentDeclaredToolsForRole(runtimeDefinition.name, rawDeclaredTools)
    const { toolNames, customTools: phiCustomTools } = resolveAgentTools(
      declaredTools,
      availableTools
    )
    if (planStepDiscovery) {
      planStepDiscovery.tools = [
        ...new Set([...toolNames, ...phiCustomTools.map((tool) => tool.name)])
      ]
      planStepDiscovery.mcpTools = attachedProxiedMcpTools.map(toDiscoveryMcpSummary)
    }
    recordSessionDeclaredToolClassifications(sessionId, phiCustomTools)
    const customTools = phiCustomTools.map(toOmpCustomTool)
    const parentSession = deps.parent()?.session
    const modelPolicy = createSessionModelAvailability(ctx.modelRegistry, agentDir)
    const modelContext = { ...ctx, modelRegistry: modelPolicy.registry }
    const liveParentModel = parentSession?.model
      ? ((await modelBySelector(modelContext, {
          provider: parentSession.model.provider,
          id: parentSession.model.id
        }).catch(() => undefined)) ?? parentSession.model)
      : undefined
    const parentModel =
      liveParentModel && modelPolicy.enabled(liveParentModel) ? liveParentModel : undefined
    let model = parentModel
    if (runtimeDefinition.model && runtimeDefinition.model.length > 0) {
      const selection = await selectAgentModel(
        runtimeDefinition.name,
        runtimeDefinition.model,
        async (selector) => {
          const slash = selector.indexOf('/')
          if (slash <= 0 || slash >= selector.length - 1) return undefined
          try {
            return await modelBySelector(modelContext, {
              provider: selector.slice(0, slash),
              id: selector.slice(slash + 1)
            })
          } catch {
            // An unusable selector (for example an unavailable Cursor bridge) falls
            // through to the next one, then to the conversation's model.
            return undefined
          }
        },
        parentModel
      )
      if (selection.warning) process.stderr.write(`${selection.warning}\n`)
      model = selection.model
    }
    if (!model) {
      if (deps.planStep === true) throw new PlanHostBlockedError('model_unavailable')
      throw new Error('No enabled model available for this specialist')
    }
    const thinkingLevel = specialistThinkingLevel(runtimeDefinition, parentSession?.thinkingLevel)
    const result = await createAgentSession({
      agentId: `phi-agent-${sessionId}-${randomUUID()}`,
      agentDisplayName: runtimeDefinition.name,
      cwd: sessionCwd,
      agentDir,
      settings,
      authStorage: ctx.authStorage,
      modelRegistry: ctx.modelRegistry,
      sessionManager: SessionManager.inMemory(sessionCwd),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(loader ? { resourceLoader: loader } : { contextFiles: [] }),
      ...(skills ? { skills } : {}),
      systemPrompt: (defaultPrompt) =>
        buildPhiSpecialistSystemPrompt(
          defaultPrompt,
          auditScratchDir
            ? `${runtimeDefinition.systemPrompt}\n\n# Isolated Audit Scratch Directory\nYour isolated writable scratch directory for verification scripts and recomputed outputs is \`${auditScratchDir}\` (\`$PHI_AUDIT_SCRATCH_DIR\`). You may write and execute Python/R/shell verification scripts there to empirically verify numbers, statistics, and binary files (.h5ad, .rds, .bam, .parquet). Never modify, overwrite, or delete any file in the project workspace (\`${sessionCwd}\`).`
            : runtimeDefinition.systemPrompt,
          {
            ...formatSpecialistClusterPromptOption(
              deps.clusterExecutionEnv,
              runtimeDefinition.name,
              isPlanStep
            ),
            ...(runtimeDefinition.invocation === 'host'
              ? {}
              : { reportProtocol: AGENT_REPORT_PROTOCOL })
          }
        ),
      ...(customTools.length > 0 ? { customTools } : {}),
      toolNames,
      restrictToolNames: true,
      // Without this the restriction also drops our Phi tool functions.
      allowRestrictedCustomTools: true,
      // PlanStep supports dynamic capability hot-loading via capabilityRegistrar.extension.
      ...(isPlanStep ? { allowRestrictedExtensionTools: true } : {}),
      enableMCP: false,
      enableLsp: false
    })
    createdSession = result.session
    childSessionRef.current = result.session
    syncAutoCompactionPolicyForModel(result.session.settings, result.session.model?.api)
    applyCustomToolConcurrency(result.session, phiCustomTools)
    installProcessOwnershipToolWrapper(
      result.session,
      { sessionId, ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}) },
      {
        environmentBinding: extensionHost,
        ...(subagentShimController
          ? {
              managedShimDir: () =>
                subagentShimLease?.shimDir ?? subagentShimController?.sync().shimDir,
              allowHostBypass: false
            }
          : {}),
        osSandbox,
        isOsSandboxEnabled,
        consumeSandboxOverride: (toolCallId) => pendingSandboxOverrides.consume(toolCallId),
        getEvalEnvGuard: getSubagentEvalEnvGuard,
        resolveEvalEnvIdentity: resolveSubagentEvalIdentity,
        ...(auditScratchDir && !liveBinding
          ? { extraEnv: buildAuditScratchEnv(auditScratchDir) }
          : {})
      }
    )
    installAtomicWriteToolWrapper(result.session, {
      cwd: sessionCwd,
      sessionId,
      ...(deps.agentRunId ? { runId: deps.agentRunId } : {})
    })

    liveAgentSession = result.session
    injectNativeToolAbortSignal(
      result.session,
      deps.signal,
      attachedScriptTools.map((tool) => tool.name)
    )
    let auditWriteEditBlockedCount = 0
    // The installer disposes the session and rethrows when the guards cannot be installed.
    try {
      const registeredToolNames = canExecuteArbitraryTools
        ? undefined
        : new Set(result.session.getEnabledToolNames())
      await installSpecialistToolCallExtensions(
        result.session,
        toolCallFactories,
        sessionCwd,
        canExecuteArbitraryTools
          ? []
          : [
              ...(auditScratchDir
                ? [
                    createAuditScratchGuardExtension({
                      scratchDir: auditScratchDir,
                      cwd: sessionCwd,
                      injectBashEnv: false,
                      agentRunId: deps.agentRunId,
                      onBlocked: (count) => {
                        auditWriteEditBlockedCount = count
                      }
                    })
                  ]
                : []),
              createPlanStepCapabilityGuardExtension(
                new Set(declaredTools.filter((name) => registeredToolNames?.has(name))),
                (block) => {
                  if (deps.planStep === true) lastPlanCapabilityBlock = block
                }
              )
            ]
      )
    } catch (error) {
      if (deps.planStep === true) throw new PlanHostBlockedError('guard_unavailable')
      throw error
    }
    if (ctx.requestFetch || ctx.cursorBaseUrl || ctx.waitUntilReady) {
      const upstream = result.session.agent.streamFn
      const syncCursorRoute = (): void => {
        const cursorUrl = ctx.cursorBaseUrl?.()
        const activeModel = result.session.agent.state.model
        if (cursorUrl && activeModel?.provider === 'cursor' && activeModel.baseUrl !== cursorUrl) {
          activeModel.baseUrl = cursorUrl
        }
      }
      syncCursorRoute()
      unbindSubagentModelAccess = ctx.onModelAccessChange?.(syncCursorRoute)
      result.session.agent.streamFn = createModelAccessStreamFn(upstream, {
        ...(ctx.requestFetch ? { requestFetch: ctx.requestFetch } : {}),
        ...(ctx.cursorBaseUrl ? { cursorBaseUrl: ctx.cursorBaseUrl } : {}),
        ...(ctx.waitUntilReady ? { waitUntilReady: ctx.waitUntilReady } : {}),
        ...(ctx.onModelAccessChange ? { onChange: ctx.onModelAccessChange } : {})
      })
    }
    const baseSubagentStreamFn = result.session.agent.streamFn
    result.session.agent.streamFn = (model, context, options) => {
      const savedSampling = resolveCustomModelSampling(model.provider, model.id, agentDir)
      if (!savedSampling) return baseSubagentStreamFn(model, context, options)
      return baseSubagentStreamFn(
        model,
        context,
        mergeCustomModelSamplingOptions(
          savedSampling,
          options as Record<string, unknown> | undefined
        ) as typeof options
      )
    }
    const adapted = adaptOmpSessionEvents(result.session)
    let auditWorkspaceDrift: WorkspaceDriftReport | undefined
    let auditWorkspaceDisposed = false
    let auditWorkspaceDriftWarned = false
    const evaluateAuditWorkspaceDrift = (freeze = false): WorkspaceDriftReport | undefined => {
      if (!preAuditWorkspaceSnapshot) return undefined
      if (auditWorkspaceDisposed && auditWorkspaceDrift) return auditWorkspaceDrift
      const report = detectWorkspaceDrift(preAuditWorkspaceSnapshot, sessionCwd)
      auditWorkspaceDrift = report
      if (freeze) auditWorkspaceDisposed = true
      return report
    }
    // The only source of this fact is the synchronous host guard, never the tool's
    // result text. Expose it to the runner without adding an RPC or report schema.
    const scopedSession = Object.assign(adapted, {
      getUnresolvedPlanHostBlock: () => lastPlanCapabilityBlock ?? unresolvedLoopBlock,
      getAuditWorkspaceDrift: () => evaluateAuditWorkspaceDrift(false)
    })
    if (preAuditWorkspaceSnapshot) {
      let auditDiagnosticRecorded = false
      const disposeBeforeDrift = adapted.dispose.bind(adapted)
      adapted.dispose = async (): Promise<void> => {
        try {
          const drift = evaluateAuditWorkspaceDrift(true)
          if (!auditDiagnosticRecorded && auditScratchDir) {
            auditDiagnosticRecorded = true
            recordAuditBoundaryDiagnostic({
              ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
              writeEditBlockedCount: auditWriteEditBlockedCount,
              scratchDir: auditScratchDir,
              workspaceDriftDetected: Boolean(drift?.drifted)
            })
          }
          if (drift?.drifted && !auditWorkspaceDriftWarned) {
            auditWorkspaceDriftWarned = true
            logAuditWorkspaceDrift(sessionCwd, drift)
          }
        } catch {
          // Best-effort drift check; never fail session disposal.
        }
        await disposeBeforeDrift()
      }
    }
    if (unbindSubagentModelAccess) {
      const disposeAdapted = adapted.dispose.bind(adapted)
      adapted.dispose = async (): Promise<void> => {
        unbindSubagentModelAccess?.()
        unbindSubagentModelAccess = undefined
        await disposeAdapted()
      }
    }
    if (deps.signal && deps.agentRunId) {
      attachSubagentAbortCleanup(adapted, sessionId, deps.agentRunId, deps.signal)
    }
    if (subagentShimController || subagentShimLease) {
      const disposeWithShim = adapted.dispose.bind(adapted)
      adapted.dispose = async (): Promise<void> => {
        try {
          await disposeWithShim()
        } finally {
          subagentShimLease?.release()
          subagentShimController?.dispose()
        }
      }
    }
    return scopedSession
  } catch (error) {
    unbindSubagentModelAccess?.()
    unbindSubagentModelAccess = undefined
    await createdSession?.dispose().catch(() => undefined)
    subagentShimLease?.release()
    subagentShimController?.dispose()
    throw error
  }
}

export {
  controlSessionAgentRun,
  listSessionAgentRuns,
  waitSessionAgentRun
} from './subagent-env-helpers'
