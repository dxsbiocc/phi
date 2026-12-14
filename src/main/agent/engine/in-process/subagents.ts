import { cfgBashAutoBackgroundEnabled } from '@oh-my-pi/pi-coding-agent/exec/settings'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  SessionManager,
  Settings,
  type CreateAgentSessionResult,
  type ExtensionFactory
} from '@oh-my-pi/pi-coding-agent'
import {
  ManagedEnvShimController,
  classifyBindingEcosystem,
  createEvalEnvGuardPool,
  createEvalEnvIdentityResolver,
  deriveManagedEnvExtensionFromBinding,
  managedResolutionToEnvRef,
  createOsSandboxRuntime,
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
import { createPlanStepReceiptExtension } from './plan-step-receipts'
import { applyCustomToolConcurrency, toOmpCustomTool } from '../tool-adapter'
import { adaptOmpSessionEvents } from '../events'
import { mainSkillEnablementOptions } from '../main-skill-enablement'
import { type PhiAgentDefinition } from '../../agents/definition'
import { selectAgentModel } from '../../agents/model-selection'
import { controlAgentRun } from '../../agents/run-control'
import { agentRunDisplayName, type AgentRunSnapshot } from '../../agents/registry'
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
import {
  buildControlledChildMcpTools,
  type ChildMcpProxyCandidate
} from './child-mcp-proxy'
import { PlanHostBlockedError, type PlanCapabilityBlock } from '../../agents/plan-host-block'
import { installSpecialistToolCallExtensions } from './specialist-tool-call-extensions'
import { AGENT_REPORT_PROTOCOL } from '../../agents/report'
import { buildPhiSpecialistSystemPrompt, filterPersonaContextFile } from '../../main-system-prompt'
import { buildEnvBuildTool, shouldRegisterEnvBuildTool } from '../../content/env-build-tool'
import { buildEnvDiagnoseTool } from '../../content/env-diagnose-tool'
import { buildEnvRequestTool } from '../../content/env-request-tool'
import { buildScriptTools, buildSkillRunTool } from '../../content/skill-tools'
import { buildCapabilityTools } from '../../packages/capability-tools'
import { buildResourceSearchTool, RESOURCE_SEARCH_TOOL_NAME } from '../../resources/resource-tools'
import { readDirectSkills } from '../../runtime/direct-skills'
import { specialistSkillFiles } from './specialist-skills'
import { ScriptToolDescriptor } from '../../content/skill-tool-types'
import { filterEnabledMainSkills, selectDeclaredSpecialistSkills } from '../../enablement'
import {
  coreBundledSkillFiles,
  createCapabilityToolRegistrar,
  installedCapabilitySkillFiles,
  isInstalledCapabilitySkillFile
} from './capability-refresh'
import { RuntimeContext, isRecord, stringValue } from './common'
import { createInProcessExtensionHost } from './extension-host'
import { requestHost } from './ipc'
import { assertInProcessLocalProject } from './local-project-boundary'
import { resourceOptions } from './resources'
import { createModelAccessStreamFn } from './cursor-stream-reconnect'
import {
  allowApprovalWaits,
  applyEvalPythonInterpreterOverride,
  applyForeignHomeSkillsPolicy,
  disableBundledSdkPersonality,
  disableSpeculativeCompactionDeferral,
  syncAutoCompactionPolicyForModel
} from './settings'
import { modelBySelector, runtimeThinkingLevel } from './runtime-context'
import { createAgentSession, DefaultResourceLoader } from './session-factory'
import { sessions } from './state'
import type { RuntimeThinkingLevel } from './state'
import { createSessionModelAvailability } from './session-model-availability'
import { injectNativeToolAbortSignal } from './native-tool-abort'
import { terminateOwnedBackgroundProcesses } from './process-cleanup'
import {
  getSessionPolicySnapshot,
  recordSessionDeclaredToolClassifications
} from './tool-policy-store'
import { cancelPendingToolApprovals, phiToolFunctions } from './tool-support'

/** Builds an in-memory session for one scanned Phi agent, inheriting parent approval & model routing. */

export async function bindSpecialistEnvironment(
  definition: PhiAgentDefinition,
  deps: {
    sessionId: string
    cwd: string
    agentRunId?: string
  }
): Promise<{ ref: string; variables: Record<string, string>; pluginId?: string } | undefined> {
  const ref = definition.environment
  if (!ref) return undefined
  const result = await requestHost(
    'environments.bindSession',
    {
      runtimeSessionId: deps.sessionId,
      ref,
      agent: definition.name,
      cwd: deps.cwd,
      ...(definition.pluginId ? { pluginId: definition.pluginId } : {})
    },
    deps.agentRunId ? { agentRunId: deps.agentRunId } : undefined
  )
  if (!isRecord(result)) throw new Error('environments.bindSession returned an unexpected result')
  if (isRecord(result.notReady)) {
    const message = result.notReady.message
    if (typeof message !== 'string' || message.length === 0) {
      throw new Error('environments.bindSession returned an unexpected result')
    }
    throw new Error(message)
  }
  const boundRef = result.ref
  const variables = stringRecord(result.variables)
  if (typeof boundRef !== 'string' || boundRef.length === 0 || !variables) {
    throw new Error('environments.bindSession returned an unexpected result')
  }
  return {
    ref: boundRef,
    variables,
    ...(definition.pluginId ? { pluginId: definition.pluginId } : {})
  }
}

export async function resolveSpecialistEnvironmentBinding(
  definition: PhiAgentDefinition,
  deps: { sessionId: string; cwd: string; agentRunId?: string },
  parent?: PhiExtensionEnvironmentBinding
): Promise<PhiExtensionEnvironmentBinding | undefined> {
  return definition.environment ? bindSpecialistEnvironment(definition, deps) : parent
}

export function specialistThinkingLevel(
  definition: PhiAgentDefinition,
  parent?: RuntimeThinkingLevel
): RuntimeThinkingLevel | undefined {
  return definition.thinkingLevel ? runtimeThinkingLevel(definition.thinkingLevel) : parent
}

export function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const record: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return undefined
    record[key] = item
  }
  return record
}

export async function createPhiAgentSession(
  definition: PhiAgentDefinition,
  deps: {
    sessionId: string
    cwd: string
    agentDir: string
    ctx: RuntimeContext
    resourceOptions: unknown
    enableToolApproval: boolean
    projectBound: boolean
    executionHost?: 'local' | 'ssh'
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
    directRunContext?: () =>
      | {
          readonly sessionRunId: string
          readonly intents: readonly import('../../../../shared/planRunTypes').PlanMethodIntent[]
          readonly onReceipt: (receipt: ToolExecutionReceipt) => void
          readonly findExecutionByWrapperRunId?: (
            wrapperRunId: string
          ) => ExecutionEvidenceRecord | undefined
        }
      | undefined
    findExecutionByWrapperRunId?: (
      planRunId: string | undefined,
      wrapperRunId: string
    ) => ExecutionEvidenceRecord | undefined
    parentEnvironmentBinding?: PhiExtensionEnvironmentBinding
    skillTools?: ScriptToolDescriptor[]
    getSkillTools?: () => ScriptToolDescriptor[] | undefined
    parentAllowedSkills?: () => readonly string[]
    childMcpProxyCandidates?: () => readonly ChildMcpProxyCandidate[]
    mcpEgressAuthorized?: boolean
    isMcpEgressAuthorized?: () => boolean
    isMcpToolActive?: (toolName: string) => boolean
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
    ...(auditScratchDir ? { extraAllowedWriteRoots: [auditScratchDir] } : {}),
    phiAgents: []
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
    planModeActive: () => deps.parent()?.session.getPlanModeState()?.enabled === true,
    environmentBinding: () => liveBinding
  })
  // Guards and approval run via tool_call hooks against the clean model input;
  // process ownership, active environmentBinding, and audit scratch env are
  // applied non-mutatingly at tool execution time via installProcessOwnershipToolWrapper.
  let lastPlanCapabilityBlock: PlanCapabilityBlock | undefined
  let unresolvedLoopBlock: PlanCapabilityBlock | undefined
  const activeDirectRun = deps.planStep !== true ? deps.directRunContext?.() : undefined
  const planStepReceiptExtension: ExtensionFactory | undefined =
    deps.planStep === true && deps.planRunId && deps.stepId && deps.onPlanStepToolReceipt
      ? createPlanStepReceiptExtension({
          planRunId: deps.planRunId,
          stepId: deps.stepId,
          ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
          ...(deps.planForbiddenIntents?.length
            ? { forbiddenIntents: deps.planForbiddenIntents }
            : {}),
          onReceipt: deps.onPlanStepToolReceipt,
          resolveScriptToolSkill: (toolName) =>
            (deps.getSkillTools?.() ?? deps.skillTools)?.find((tool) => tool.name === toolName)
              ?.skill,
          ...(deps.findExecutionByWrapperRunId
            ? { findExecutionByWrapperRunId: deps.findExecutionByWrapperRunId }
            : {})
        })
      : activeDirectRun
        ? createPlanStepReceiptExtension({
            sessionRunId: activeDirectRun.sessionRunId,
            ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
            forbiddenIntents: activeDirectRun.intents.filter((i) => i.mode === 'forbidden'),
            onReceipt: activeDirectRun.onReceipt,
            resolveScriptToolSkill: (toolName) =>
              (deps.getSkillTools?.() ?? deps.skillTools)?.find((tool) => tool.name === toolName)
                ?.skill,
            ...(activeDirectRun.findExecutionByWrapperRunId
              ? {
                  findExecutionByWrapperRunId: (_planRunId, wrapperRunId) =>
                    activeDirectRun.findExecutionByWrapperRunId?.(wrapperRunId)
                }
              : {})
          })
        : undefined
  const toolCallFactories = [
    ...createSpecialistExtensions(extensionConfig, extensionHost, {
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
    ...(capabilityRegistrar ? [capabilityRegistrar.extension] : [])
  ]
  const skillHost: {
    runtimeSessionId: string
    agentRunId?: string
    environmentBinding?: PhiExtensionEnvironmentBinding
    pluginId?: string
    resolveEcosystemEnvironment?: (ecosystem: 'python' | 'r') => string | undefined
  } = {
    runtimeSessionId: sessionId,
    ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
    ...(liveBinding
      ? { environmentBinding: liveBinding, ...(liveBinding.pluginId ? { pluginId: liveBinding.pluginId } : {}) }
      : {}),
    resolveEcosystemEnvironment: (eco) =>
      managedResolutionToEnvRef(subagentShimController?.sync().resolutions.find((r) => r.ecosystem === eco), eco)
  }
  const settings = (await Settings.init({ cwd: sessionCwd, agentDir })).overlay()
  // Keep persistent shell exports; explicit async remains available.
  cfgBashAutoBackgroundEnabled.override(settings, false)
  disableSpeculativeCompactionDeferral(settings)
  allowApprovalWaits(settings)
  applyForeignHomeSkillsPolicy(settings)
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
                const installed = readDirectSkills([
                  ...installedCapabilitySkillFiles(agentDir, sessionCwd),
                  ...coreBundledSkillFiles()
                ])
                const installedPaths = new Set(installed.map((skill) => skill.filePath))
                const available = resolved.skills.filter(
                  (skill) =>
                    !isInstalledCapabilitySkillFile(skill.filePath, agentDir) &&
                    !installedPaths.has(skill.filePath)
                )
                return { ...resolved, skills: [...available, ...installed] }
              }
            }
          : {}),
        agentsFilesOverride: (base) => filterPersonaContextFile(base, join(agentDir, 'AGENTS.md')),
        settingsManager: settings,
        extensionFactories: toolCallFactories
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

  const currentSkillTools = deps.getSkillTools ? deps.getSkillTools() : deps.skillTools
  const capabilityTools = isPlanStep
    ? buildCapabilityTools(requestHost, {
        runtimeSessionId: sessionId,
        ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
        onInstalled: async (installResult, installSignal) => {
          await deps.onCapabilitiesInstalled?.(installResult, installSignal)
          if (
            !isRecord(installResult) ||
            installResult.ok !== true ||
            installResult.installed !== true
          ) {
            return
          }
          installSignal?.throwIfAborted()
          if (loader) await loader.reload()
          const nextAllowed = resolvePlanStepAllowedSkills()
          planStepAllowedSkills.splice(0, planStepAllowedSkills.length, ...nextAllowed)
          await childSessionRef.current?.refreshSkills()
          if (canExecuteArbitraryTools && capabilityRegistrar) {
            const refreshedSkillTools = deps.getSkillTools?.() ?? currentSkillTools ?? []
            const nextScriptTools = buildScriptTools(
              refreshedSkillTools.filter(
                (tool) =>
                  planStepAllowedSkills.includes(tool.skill) &&
                  (tool.attachTo.includes(runtimeDefinition.name) || tool.attachTo.includes('main'))
              ),
              requestHost,
              skillHost
            )
            await capabilityRegistrar.register(
              [
                buildSkillRunTool(
                  requestHost,
                  Object.create(skillHost, {
                    allowedSkills: { value: planStepAllowedSkills, enumerable: true }
                  })
                ),
                ...nextScriptTools
              ],
              installSignal
            )
            recordSessionDeclaredToolClassifications(sessionId, nextScriptTools)
          }
        }
      })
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
          ...(liveBinding ? { binding: { ...liveBinding, variables: { ...liveBinding.variables } } } : { requireEnvironment: true }),
          agent: runtimeDefinition.name,
          onEnvironmentReady: (next) => applySubagentEnvReady(next)
        })
      ]
    : undefined
  const availableTools = phiToolFunctions(sessionId, agentDir, sessionCwd, runtimeDefinition.name, {
    ...(canExecuteArbitraryTools && currentSkillTools ? { skillRun: buildSkillRunTool(requestHost, Object.create(skillHost, { allowedSkills: { value: allowedSkillNames, enumerable: true } })) } : {}),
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
      ...(liveBinding ? { binding: { ...liveBinding, variables: { ...liveBinding.variables } } } : { requireEnvironment: true }),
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
          allowHostBypass: false
        })
      : undefined
  if (subagentShimController && liveBinding) {
    const initExt = deriveManagedEnvExtensionFromBinding(liveBinding)
    if (initExt) subagentShimController.setLocalExtension(initExt.ecosystem, { envName: initExt.envName, prefix: initExt.prefix, source: initExt.source })
  }
  let subagentShimLease: ReturnType<ManagedEnvShimController['acquireLease']> | undefined =
    subagentShimController?.acquireLease()
  const syncPy = (b?: PhiExtensionEnvironmentBinding): void => { applyEvalPythonInterpreterOverride(settings, b ?? extensionHost.environmentBinding(), () => subagentShimController?.sync() ?? { resolutions: [] }) }
  const applySubagentEnvReady = (next: PhiExtensionEnvironmentBinding): void => {
    if (!liveBinding || classifyBindingEcosystem(liveBinding.ref, liveBinding.variables) === classifyBindingEcosystem(next.ref, next.variables)) {
      liveBinding = next; skillHost.environmentBinding = next
      if (next.pluginId) skillHost.pluginId = next.pluginId; else delete skillHost.pluginId
    }
    const ext = subagentShimController ? deriveManagedEnvExtensionFromBinding(next) : undefined
    if (ext && subagentShimController) {
      subagentShimController.setLocalExtension(ext.ecosystem, { envName: ext.envName, prefix: ext.prefix, source: ext.source })
      const nextLease = subagentShimController.acquireLease()
      subagentShimLease?.release(); subagentShimLease = nextLease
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
          ...(deps.isMcpEgressAuthorized ? { isEgressAuthorized: deps.isMcpEgressAuthorized } : {}),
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
              managedShimDir: () => subagentShimLease?.shimDir ?? subagentShimController?.sync().shimDir,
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
            const sample = [...drift.added, ...drift.modified, ...drift.removed].slice(0, 5)
            console.warn(
              `[ScientificAudit] Detected workspace drift in ${sessionCwd} ` +
                `(added=${drift.added.length}, modified=${drift.modified.length}, removed=${drift.removed.length}` +
                `${drift.truncated ? ', truncated=true' : ''}): ${sample.join(', ')}`
            )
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
      const runId = deps.agentRunId
      const onAbort = (): void => {
        cancelPendingToolApprovals({ sessionId, agentRunId: runId, reason: 'Agent run stopped' })
        const cleanup = cleanupSpecialistRunResources(sessionId, runId)
        sessions.get(sessionId)?.agentRuns?.trackCleanup(runId, cleanup)
      }
      if (deps.signal.aborted) onAbort()
      else deps.signal.addEventListener('abort', onAbort, { once: true })
      const originalDispose = adapted.dispose.bind(adapted)
      adapted.dispose = async (): Promise<void> => {
        deps.signal?.removeEventListener('abort', onAbort)
        await originalDispose()
      }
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

const inFlightRunCleanups = new Map<string, Promise<void>>()

function cleanupSpecialistRunResources(sessionId: string, runId: string): Promise<void> {
  const key = `${sessionId}\0${runId}`
  const existing = inFlightRunCleanups.get(key)
  if (existing) return existing
  const cleanup = Promise.all([
    terminateOwnedBackgroundProcesses({ sessionId, agentRunId: runId }).catch(() => undefined),
    Promise.resolve()
      .then(() =>
        requestHost(
          'wrappers.cancelScope',
          { agentRunId: runId },
          { originSessionId: sessionId, agentRunId: runId }
        )
      )
      .catch(() => undefined)
  ])
    .then(() => undefined)
    .finally(() => {
      if (inFlightRunCleanups.get(key) === cleanup) inFlightRunCleanups.delete(key)
    })
  inFlightRunCleanups.set(key, cleanup)
  return cleanup
}

/** A delegation card steers or stops the agent run it shows (see agent/agents/run-control.ts). */
export async function controlSessionAgentRun(
  action: 'steer' | 'stop',
  params: unknown
): Promise<{ ok: true }> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const runId = stringValue(record.runId).trim()
  const result = await controlAgentRun(sessions.get(sessionId)?.agentRuns, action, record)
  if (action === 'stop' && sessionId && runId) {
    cancelPendingToolApprovals({ sessionId, agentRunId: runId, reason: 'Agent run stopped' })
    await cleanupSpecialistRunResources(sessionId, runId)
  }
  return result
}

export async function listSessionAgentRuns(params?: unknown): Promise<unknown[]> {
  const record = isRecord(params) ? params : {}
  const requestedSessionId = stringValue(record.sessionId)
  if (requestedSessionId) {
    return sessions.get(requestedSessionId)?.agentRuns?.list() ?? []
  }
  return [...sessions.entries()].flatMap(([agentSessionId, entry]) =>
    (entry.agentRuns?.list() ?? [])
      .filter((run) => run.background)
      .map((run) => ({
        agentSessionId,
        agentRunId: run.id,
        agentName: agentRunDisplayName(run),
        task: run.task,
        state: run.state,
        background: run.background,
        origin: run.origin ?? 'tool',
        startedAt: run.startedAt,
        ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
        ...(run.lastStep ? { lastStep: run.lastStep } : {}),
        ...(run.toolCalls !== undefined ? { toolCalls: run.toolCalls } : {}),
        ...(run.toolCallId ? { toolCallId: run.toolCallId } : {})
      }))
  )
}

export async function waitSessionAgentRun(params: unknown): Promise<{
  run: AgentRunSnapshot
  timedOut: boolean
}> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const runId = stringValue(record.runId)
  const entry = sessions.get(sessionId)
  if (!entry?.agentRuns) throw new Error(`Unknown session: ${sessionId}`)
  const timeoutMs =
    typeof record.timeoutMs === 'number' && Number.isFinite(record.timeoutMs)
      ? Math.max(0, Math.min(record.timeoutMs, 10 * 60_000))
      : 120_000
  const result = await entry.agentRuns.wait([runId], { timeoutMs })
  const run = result.runs[0] ?? entry.agentRuns.get(runId)
  if (!run) throw new Error(`Unknown run: ${runId}`)
  return { run, timedOut: result.timedOut }
}
