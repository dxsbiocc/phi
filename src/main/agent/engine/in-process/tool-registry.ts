import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  type CreateAgentSessionResult,
  type ExtensionFactory,
  type Settings
} from '@oh-my-pi/pi-coding-agent'
import { mainSkillEnablementOptions } from '../main-skill-enablement'
import { buildProjectDownloadTool } from '../../download/project-download-tool'
import { buildPresentFilesToolForHost } from '../../deliverables/remote-present-tool'
import { buildRenderBlocksTool } from '../../deliverables/render-blocks-tool'
import { normalizeProjectMemorySettings } from '../../../../shared/projectMemoryTypes'
import type { PresentedFilesBatchResult } from '../../../../shared/presentedFileTypes'
import { buildHostLibraryCustomTools, buildLibraryCustomTools } from '../../library/library-tools'
import { buildPaletteRecommendationTool } from '../../palettes/tools'
import { buildDesktopProjectLearnTool } from './desktop-learn-tool'
import { buildSessionNotebookTools } from './session-notebook-tools'
import { buildAskUserFormCustomTool } from '../../a2ui-interaction-tool'
import { buildAskUserQuestionCustomTools } from '../../user-interaction-tools'
import { buildBrowserTool } from '../../browser/browser-tool'
import { BrowserTextVault } from '../../browser/browser-text-vault'
import { BrowserOutcome } from '../../../../shared/browserTypes'
import { type PhiAgentDefinition } from '../../agents/definition'
import { type PhiTool } from '../types'
import { AgentRunRegistry, type AgentRunFn } from '../../agents/registry'
import { createAgentRunner } from '../../agents/runner'
import { appendAgentUsageRecord, maybePruneAgentUsageLogs } from '../../agents/usage-log'
import { filterPersonaContextFile } from '../../main-system-prompt'
import { buildEnvBuildTool, shouldRegisterEnvBuildTool } from '../../content/env-build-tool'
import { buildEnvDiagnoseTool } from '../../content/env-diagnose-tool'
import { buildEnvStorageConfigureTool } from '../../content/env-storage-tool'
import { buildEnvRequestTool } from '../../content/env-request-tool'
import { buildEnvSetupWslTool } from '../../content/env-setup-wsl-tool'
import { buildScriptTools, buildSkillRunTool } from '../../content/skill-tools'
import { buildCapabilityTools } from '../../packages/capability-tools'
import { buildCapabilityValidateTool } from '../../packages/capability-validate-tool'
import { buildResourceTools } from '../../resources/resource-tools'
import { readDirectSkills } from '../../runtime/direct-skills'
import { filterEnabledMainSkills, filterMainScriptTools } from '../../enablement'
import { RuntimeContext, UnknownRecord, isRecord } from './common'
import { requestHost } from './ipc'
import { resourceOptions } from './resources'
import { mergeRemoteProjectSkills } from '../remote-project-skills'
import { DefaultResourceLoader } from './session-factory'
import { loadWorkerDecisionRuntime } from './worker-subsystems'
import {
  coreBundledSkillFiles,
  createCapabilityToolRegistrar,
  createLiveSkillSnapshot,
  installedCapabilitySkillFiles,
  isInstalledCapabilitySkillFile
} from './capability-refresh'
import { createSessionCapabilityRefreshHandler } from './session-capability-refresh'
import { createPhiAgentSession } from './subagents'
import { loadSkillScriptTools } from './tool-support'
import { recordSessionDeclaredToolClassifications } from './tool-policy-store'
import { buildDecisionTool } from '../../decisions/tool'
import { bindSessionDecisionEvaluator } from '../decision-evaluator'
import { subscribeToAgentRunNotices } from './agent-run-notices'
import { buildSessionAgentDelegationTools, supportsDelegationTool } from './session-agent-tools'
import { isMainAttachedSkill } from '../phi-extension/lib/capabilities-block'
import { specialistOwnersForMain } from './live-resource-prompt'
import {
  buildInspectDatasetTool,
  PersistentProcessEnvGuard,
  classifyBindingEcosystem,
  resolveBindingPrefix,
  type ExecutionEvidenceRecord,
  type PhiExtensionEnvironmentBinding,
  type RuntimeEnvironmentIdentity,
  type ToolExecutionReceipt
} from '../phi-extension'
import type { SessionResourceSnapshot } from './session-resource-input'
import type { CapabilityActivationController } from './capability-activation'
import type { ChildMcpProxyCandidate } from './child-mcp-proxy'
import type { ClusterExecutionEnvContext } from '../phi-extension/lib/cluster-execution-env'

export { shouldRegisterEnvBuildTool }

export function shouldRegisterWslSetupTool(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
}

export async function createSessionToolRegistry(deps: {
  record: UnknownRecord
  sessionId: string
  cwd: string
  agentDir: string
  settingsCwd: string
  settings: Settings
  resourceSnapshot: SessionResourceSnapshot
  environmentBinding?: PhiExtensionEnvironmentBinding
  getEnvironmentBinding?: () => PhiExtensionEnvironmentBinding | undefined
  extensionFactories: ExtensionFactory[]
  ctx: RuntimeContext
  parentRef: { current?: CreateAgentSessionResult }
  browserTextVault: BrowserTextVault
  memoryPolicy: ReturnType<typeof normalizeProjectMemorySettings>
  memoryTarget?: { agentDir: string; cwd: string }
  agentRuns: AgentRunRegistry
  phiAgents: PhiAgentDefinition[]
  onAgentsChanged?: () => void
  capabilityController?: CapabilityActivationController
  clusterExecutionEnv?: ClusterExecutionEnvContext
  onPlanStepToolReceipt?: (receipt: ToolExecutionReceipt) => void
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
    planRunId: string,
    wrapperRunId: string
  ) => ExecutionEvidenceRecord | undefined
  getStepForbiddenIntents?: (
    planRunId: string,
    stepId: string
  ) => readonly import('../../../../shared/planRunTypes').PlanMethodIntent[]
  resolveDefaultEnvIdentity?: (ecosystem: 'python' | 'r') => RuntimeEnvironmentIdentity | undefined
  resolveEcosystemEnvironment?: (ecosystem: 'python' | 'r') => string | undefined
  getLocalExtensions?: () =>
    Partial<Record<'python' | 'r', import('../phi-extension').ManagedEcosystemOverride>> | undefined
  onEnvironmentReady?: (binding: PhiExtensionEnvironmentBinding) => void
}): Promise<{
  resources: DefaultResourceLoader | undefined
  customTools: PhiTool[]
  capabilityRegistrar: ReturnType<typeof createCapabilityToolRegistrar>
  agentRunners: ReadonlyMap<string, AgentRunFn>
  stopAgentRunNotices: () => void
  applyResourceReload(params: unknown): void
  reloadScriptTools(): Promise<void>
  resolveScriptToolSkill(toolName: string): string | undefined
  reloadAgents(
    definitions: PhiAgentDefinition[]
  ): Promise<
    | { applied: true; added: string[]; updated?: string[]; removed?: string[] }
    | { applied: false; reason: 'requires_session_refresh'; changed: string[] }
  >
}> {
  const {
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
    onAgentsChanged,
    capabilityController
  } = deps
  const liveSkills = createLiveSkillSnapshot<
    ReturnType<DefaultResourceLoader['getSkills']>['skills'][number]
  >((skills) => filterEnabledMainSkills(skills, mainSkillEnablementOptions(cwd, agentDir)))
  const runtimeSkills: ReturnType<DefaultResourceLoader['getSkills']>['skills'] = []
  const capabilityRegistrar = createCapabilityToolRegistrar(() => parentRef.current?.session)
  const sessionExtensionFactories = [...extensionFactories, capabilityRegistrar.extension]
  let sessionResourceOptions = record.resourceOptions
  const initialResourceOptions = resourceOptions({
    ...(isRecord(record.resourceOptions) ? record.resourceOptions : {}),
    cwd: settingsCwd,
    agentDir
  })
  const contentResourceOptions = {
    ...initialResourceOptions,
    additionalExtensionPaths: [...(initialResourceOptions.additionalExtensionPaths ?? [])],
    additionalSkillPaths: [...(initialResourceOptions.additionalSkillPaths ?? [])],
    additionalPromptTemplatePaths: [
      ...(initialResourceOptions.additionalPromptTemplatePaths ?? [])
    ],
    additionalThemePaths: [...(initialResourceOptions.additionalThemePaths ?? [])]
  }
  const applyResourceReload = (params: unknown): void => {
    const record = isRecord(params) ? params : {}
    const next = resourceOptions({ ...record, cwd: settingsCwd, agentDir })
    contentResourceOptions.additionalExtensionPaths.splice(
      0,
      contentResourceOptions.additionalExtensionPaths.length,
      ...(next.additionalExtensionPaths ?? [])
    )
    contentResourceOptions.additionalSkillPaths.splice(
      0,
      contentResourceOptions.additionalSkillPaths.length,
      ...(next.additionalSkillPaths ?? [])
    )
    contentResourceOptions.additionalPromptTemplatePaths.splice(
      0,
      contentResourceOptions.additionalPromptTemplatePaths.length,
      ...(next.additionalPromptTemplatePaths ?? [])
    )
    contentResourceOptions.additionalThemePaths.splice(
      0,
      contentResourceOptions.additionalThemePaths.length,
      ...(next.additionalThemePaths ?? [])
    )
    for (const key of [
      'noSkills',
      'noPromptTemplates',
      'noThemes',
      'noContextFiles',
      'systemPrompt',
      'appendSystemPrompt',
      'skillsOverride'
    ] as const) {
      if (
        (key === 'skillsOverride' &&
          (Object.hasOwn(record, 'additionalSkillFiles') || Object.hasOwn(record, 'noSkills'))) ||
        (key !== 'skillsOverride' && Object.hasOwn(record, key))
      ) {
        contentResourceOptions[key] = next[key] as never
      }
    }
    sessionResourceOptions = {
      ...(isRecord(sessionResourceOptions) ? sessionResourceOptions : {}),
      ...record,
      cwd: settingsCwd,
      agentDir
    }
  }
  const resources =
    isRecord(record.resourceOptions) || sessionExtensionFactories.length > 0
      ? new DefaultResourceLoader({
          ...contentResourceOptions,
          settingsManager: settings,
          skillsOverride: (base) => {
            const resolved = contentResourceOptions.skillsOverride?.(base) ?? base
            const installed = contentResourceOptions.noSkills
              ? []
              : readDirectSkills([
                  ...installedCapabilitySkillFiles(agentDir, cwd),
                  ...coreBundledSkillFiles()
                ])
            const installedPaths = new Set(installed.map((skill) => skill.filePath))
            const available = resolved.skills.filter(
              (skill) => !isInstalledCapabilitySkillFile(skill.filePath, agentDir)
            )
            const merged = mergeRemoteProjectSkills(
              available.filter((skill) => !installedPaths.has(skill.filePath)),
              installed,
              resolved.skills.filter((skill) => skill.source === 'server-project')
            )
            const selected = liveSkills.sync(merged)
            resourceSnapshot.skills = [...selected]
            const delegatableSpecialists = new Set(
              (resourceSnapshot.phiAgents ?? [])
                .filter(supportsDelegationTool)
                .map((agent) => agent.name)
            )
            const mainReadableSkills = selected.filter((skill) => {
              const s = skill as { attachTo?: readonly string[] }
              return isMainAttachedSkill(s.attachTo) && specialistOwnersForMain(s, delegatableSpecialists).length === 0
            })
            runtimeSkills.splice(
              0,
              runtimeSkills.length,
              ...mainReadableSkills.map((skill) => ({ ...skill, hide: true }))
            )
            return {
              ...resolved,
              // Keep the same mutable array in OMP so skill:// resolves after reload;
              // hide only suppresses its stale startup rendering.
              skills: runtimeSkills
            }
          },
          agentsFilesOverride: (base) => {
            const snapshot = resourceSnapshot.contextFiles
              ? { agentsFiles: resourceSnapshot.contextFiles.map((file) => ({ ...file })) }
              : base
            return resourceSnapshot.personaMarkdown && !existsSync(join(agentDir, 'persona.md'))
              ? filterPersonaContextFile(snapshot, join(agentDir, 'AGENTS.md'))
              : snapshot
          },
          extensionFactories: sessionExtensionFactories
        })
      : undefined

  if (resources) {
    await resources.reload()
  }

  // Initial tools use the SDK customTools option. The capability extension above
  // only registers additions after an approved installation while the run continues.
  // Never let a wrapper-catalog problem block an otherwise-ordinary chat
  // session from starting.
  // The main agent leads: it gets one delegation tool per scanned Phi agent,
  // named after the agent (for example `Wrapper`), and none of
  // the specialists' own tool functions, so internal catalogs and query tools
  // stay out of the main conversation. Definitions come from the main process's scan.
  // A failed listing is logged and registers nothing; it must not block the session.
  let skillTools = await loadSkillScriptTools(cwd, undefined, sessionId)
  resourceSnapshot.skillScriptToolsAvailable = skillTools !== undefined
  resourceSnapshot.agentParentEnvironmentBound = Boolean(environmentBinding)
  const mainSkillTools = skillTools
    ? filterMainScriptTools(skillTools, liveSkills.allowedSkills)
    : undefined
  if (phiAgents.length > 0) maybePruneAgentUsageLogs(agentDir)
  const desktopServices = record.desktopServices === true
  const executionHost: 'local' | 'ssh' =
    record.executionHost === 'ssh' || record.remoteProject !== undefined ? 'ssh' : 'local'
  const decide = bindSessionDecisionEvaluator({
    agentDir,
    sessionId,
    currentModel: () => parentRef.current?.session.model,
    // Decisions must stay beside the owning OMP session so the text fallback uses the
    // exact live model, provider identity and injected ModelAccess credential resolver.
    evaluate: async (...args) =>
      (await loadWorkerDecisionRuntime()).evaluateDecisionRequest(...args)
  })
  const agentRunners = new Map<string, AgentRunFn>()
  const inactiveAgents = new Set<string>()
  const customTools: PhiTool[] = []
  const onParentCapabilitiesInstalledRef: {
    current?: (result: unknown, signal?: AbortSignal) => Promise<void>
  } = {}
  const runnerFor = (definition: PhiAgentDefinition): AgentRunFn => {
    const existing = agentRunners.get(definition.name)
    if (existing) return existing
    const implementation = createAgentRunner({
      agent: definition.name,
      cwd,
      // What each delegation cost, for judging prompt and tool changes; see agents/usage.ts.
      onUsage: (record) => appendAgentUsageRecord(agentDir, { ...record, sessionId }),
      createSession: ({ runId, signal, planStep, planRunId, stepId }) => {
        const latestDefinition =
          phiAgents.find((agent) => agent.name === definition.name) ?? definition
        return createPhiAgentSession(latestDefinition, {
          sessionId,
          cwd,
          agentDir,
          ctx,
          resourceOptions: sessionResourceOptions,
          getResourceOptions: () => sessionResourceOptions,
          enableToolApproval: Boolean(record.enableToolApproval),
          projectBound: Boolean(record.projectBound),
          ...(executionHost === 'ssh' ? { executionHost } : {}),
          ...(deps.clusterExecutionEnv ? { clusterExecutionEnv: deps.clusterExecutionEnv } : {}),
          ...(runId ? { agentRunId: runId } : {}),
          writeLeases: agentRuns.writeLeases,
          ...(signal ? { signal } : {}),
          ...(planStep ? { planStep: true as const } : {}),
          ...(planRunId ? { planRunId } : {}),
          ...(stepId ? { stepId } : {}),
          ...(planStep && planRunId && stepId && deps.getStepForbiddenIntents
            ? { planForbiddenIntents: deps.getStepForbiddenIntents(planRunId, stepId) }
            : {}),
          ...(deps.onPlanStepToolReceipt
            ? { onPlanStepToolReceipt: deps.onPlanStepToolReceipt }
            : {}),
          ...(deps.findExecutionByWrapperRunId
            ? {
                findExecutionByWrapperRunId: (
                  targetPlanRunId: string | undefined,
                  wrapperRunId: string
                ) =>
                  targetPlanRunId
                    ? deps.findExecutionByWrapperRunId?.(targetPlanRunId, wrapperRunId)
                    : undefined
              }
            : {}),
          ...((deps.getEnvironmentBinding?.() ?? environmentBinding)
            ? { parentEnvironmentBinding: deps.getEnvironmentBinding?.() ?? environmentBinding }
            : {}),
          ...(deps.getLocalExtensions ? { parentLocalExtensions: deps.getLocalExtensions() } : {}),
          ...(skillTools ? { skillTools } : {}),
          getSkillTools: () => skillTools,
          parentAllowedSkills: () => [...liveSkills.allowedSkills],
          getCapabilityCatalog: () => resourceSnapshot.capabilityCatalog,
          ...(resourceSnapshot.capabilityCatalog
            ? { capabilityCatalog: resourceSnapshot.capabilityCatalog }
            : {}),
          ...(record.dynamicDiscoveryMode === 'shadow'
            ? { dynamicDiscoveryMode: 'shadow' as const }
            : {}),
          ...(capabilityController
            ? {
                childMcpProxyCandidates: (): ChildMcpProxyCandidate[] => {
                  const summaryByName = new Map(
                    capabilityController.listMcpSummaries().map((item) => [item.name, item])
                  )
                  const catalogPackages = resourceSnapshot.capabilityCatalog?.catalogPackages ?? []
                  const normalizeAlias = (value: string): string =>
                    value.trim().toLowerCase().replaceAll('_', '-')
                  const toCandidate = (
                    tool: PhiTool,
                    defaultLocality?: ChildMcpProxyCandidate['locality']
                  ): ChildMcpProxyCandidate => {
                    const summary = summaryByName.get(tool.name)
                    const server = summary?.server
                    const serverNorm = server ? normalizeAlias(server) : undefined
                    const toolNorm = normalizeAlias(tool.name)
                    const catalogPkg = catalogPackages.find((pkg) => {
                      if (pkg.type !== 'mcp') return false
                      const pkgNorm = normalizeAlias(pkg.id)
                      return (
                        (serverNorm !== undefined && pkgNorm === serverNorm) || pkgNorm === toolNorm
                      )
                    })
                    const locality =
                      (catalogPkg?.executionLocality as
                        ChildMcpProxyCandidate['locality'] | undefined) ?? defaultLocality
                    return {
                      name: tool.name,
                      ...(server ? { server } : {}),
                      ...(locality ? { locality } : {}),
                      tool
                    }
                  }
                  const desktopCandidates = capabilityController
                    .listActiveDesktopToolsForProxy()
                    .map((tool) => toCandidate(tool))
                  const seenNames = new Set(desktopCandidates.map((item) => item.name))
                  const leasedCandidates = capabilityController
                    .listActiveLeasedToolsForProxy()
                    .filter((tool) => !seenNames.has(tool.name))
                    .map((tool) => toCandidate(tool, 'worker_local'))
                  return [...desktopCandidates, ...leasedCandidates]
                },
                mcpEgressAuthorized: record.mcpEgressAuthorized === true,
                isMcpEgressAuthorized: () => record.mcpEgressAuthorized === true,
                isMcpToolActive: (toolName: string) =>
                  capabilityController
                    .listMcpSummaries()
                    .some((item) => item.name === toolName && item.active),
                inspectMcpRuntime: () => ({
                  summaries: capabilityController.listMcpSummaries(),
                  unavailableServers: capabilityController.listUnavailableMcpServers()
                })
              }
            : {}),
          ...(deps.directRunContext ? { directRunContext: deps.directRunContext } : {}),
          onCapabilitiesInstalled: (installResult, installSignal) =>
            onParentCapabilitiesInstalledRef.current
              ? onParentCapabilitiesInstalledRef.current(installResult, installSignal)
              : Promise.resolve(),
          parent: () => parentRef.current
        })
      }
    })
    const runner: AgentRunFn = (request) => {
      if (inactiveAgents.has(definition.name)) {
        return Promise.reject(
          new Error(`Agent ${definition.name} changed and requires a session refresh.`)
        )
      }
      return implementation(request)
    }
    agentRunners.set(definition.name, runner)
    return runner
  }
  for (const definition of phiAgents) runnerFor(definition)
  const agentTools = buildSessionAgentDelegationTools({
    definitions: phiAgents,
    runnerFor,
    registry: agentRuns,
    toolOptions: { cwd, ...(executionHost === 'ssh' ? { remote: true } : {}) }
  })
  capabilityRegistrar.claimOwned(agentTools.map((tool) => tool.name))
  const retiredAgentTools = new Set<string>()
  // A background run outlives the tool call that started it, so its end is reported to the
  // main process, which owns the conversation: it notes it in the timeline and can wake the
  // main agent. A run whose report the agent already collected is reported as such, so it
  // is not announced a second time. Foreground runs are never announced: the agent waited.
  const stopAgentRunNotices = subscribeToAgentRunNotices({
    registry: agentRuns,
    sessionId,
    requestHost
  })
  const notebookEnvGuards = new Map<string, PersistentProcessEnvGuard>()
  const getNotebookEnvGuard = (notebookKey: string): PersistentProcessEnvGuard => {
    let guard = notebookEnvGuards.get(notebookKey)
    if (!guard) {
      guard = new PersistentProcessEnvGuard()
      notebookEnvGuards.set(notebookKey, guard)
    }
    return guard
  }
  const resolveNotebookEnvIdentity = (request: unknown): RuntimeEnvironmentIdentity | undefined => {
    const rec = isRecord(request) ? request : undefined
    const params = rec && isRecord(rec.params) ? rec.params : undefined
    const str = (key: string): string | undefined => {
      const direct = rec?.[key]
      if (typeof direct === 'string' && direct.trim()) return direct.trim()
      const nested = params?.[key]
      return typeof nested === 'string' && nested.trim() ? nested.trim() : undefined
    }
    const envId =
      str('envId') ??
      str('env_id') ??
      str('envName') ??
      str('env_name') ??
      str('kernelName') ??
      str('kernel_name') ??
      str('kernel')
    const lockDigest = str('lockDigest') ?? str('lock_digest')
    const rExec = str('rExecutable')
    const pyExec = str('pythonExecutable')
    const interpreterPath = pyExec ?? rExec ?? str('interpreterPath')
    const ecosystemRaw = (str('ecosystem') ?? str('language') ?? '').toLowerCase()
    const isREco =
      ecosystemRaw === 'r' ||
      ecosystemRaw === 'ir' ||
      Boolean(rExec) ||
      (envId !== undefined && /^ir$|phi:r|^r[-_]/i.test(envId))
    const ecosystem: RuntimeEnvironmentIdentity['ecosystem'] = isREco ? 'r' : 'python'
    const hostLabel = executionHost === 'ssh' ? 'ssh' : 'local'
    if (envId || lockDigest || interpreterPath) {
      const entryPath = interpreterPath ?? envId ?? 'default'
      const prefix = envId ?? interpreterPath ?? 'default'
      return {
        ecosystem,
        host: hostLabel,
        source: envId ? 'managed' : 'host',
        entryPath,
        prefix,
        ...(envId ? { envName: envId } : {}),
        ...(lockDigest ? { lockSha256: lockDigest } : {})
      }
    }
    const activeBinding = deps.getEnvironmentBinding?.() ?? environmentBinding
    if (activeBinding?.ref) {
      const boundEco = classifyBindingEcosystem(activeBinding.ref, activeBinding.variables)
      if (boundEco === ecosystem) {
        const prefix = resolveBindingPrefix(boundEco, activeBinding.variables) ?? activeBinding.ref
        return {
          ecosystem: boundEco,
          host: hostLabel,
          source: 'managed',
          entryPath: prefix,
          prefix,
          envName: activeBinding.ref
        }
      }
    }
    return deps.resolveDefaultEnvIdentity?.(ecosystem)
  }
  const notebookCustomTools = buildSessionNotebookTools(requestHost, sessionId, undefined, {
    getEnvGuard: getNotebookEnvGuard,
    resolveRequestedIdentity: resolveNotebookEnvIdentity
  })
  const libraryCustomTools = desktopServices
    ? buildHostLibraryCustomTools(sessionId, (method, params) =>
        requestHost(method, params, { originSessionId: sessionId })
      )
    : buildLibraryCustomTools()
  const userInteractionCustomTools = [
    ...buildAskUserQuestionCustomTools(sessionId, async (request) =>
      requestHost('agentInteraction.request', request)
    ),
    buildAskUserFormCustomTool(sessionId, async (request) =>
      requestHost('agentInteraction.request', request)
    )
  ]
  const browserCustomTool = buildBrowserTool(
    sessionId,
    (request) => requestHost('browser.execute', request) as Promise<BrowserOutcome>,
    {
      cancelHost: (identity) => requestHost('browser.cancel', identity),
      takeText: (toolCallId, placeholder) => browserTextVault.take(toolCallId, placeholder),
      allowTypeText: () => parentRef.current?.session.getPlanModeState()?.enabled !== true
    }
  )
  const memoryTools = memoryPolicy.learn
    ? desktopServices
      ? [buildDesktopProjectLearnTool(sessionId, cwd)]
      : memoryTarget
        ? [
            (await import('../../memory/project-memory-worker')).buildWorkerProjectLearnTool(
              memoryTarget
            )
          ]
        : []
    : []
  onParentCapabilitiesInstalledRef.current = createSessionCapabilityRefreshHandler({
    record,
    sessionId,
    cwd,
    agentDir,
    resources,
    parentRef,
    getSessionResourceOptions: () => sessionResourceOptions,
    setSessionResourceOptions: (next) => {
      sessionResourceOptions = next
    },
    liveSkills,
    phiAgents,
    agentRunners,
    runnerFor,
    agentRuns,
    capabilityRegistrar,
    customTools,
    setSkillTools: (next) => {
      skillTools = next
      resourceSnapshot.skillScriptToolsAvailable = next !== undefined
    },
    onAgentsChanged,
    resourceSnapshot,
    capabilityController,
    ...(deps.resolveEcosystemEnvironment
      ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
      : {})
  })
  customTools.push(
    buildDecisionTool(decide),
    ...agentTools,
    buildPresentFilesToolForHost(
      executionHost,
      sessionId,
      (request) =>
        requestHost('deliverables.present', request) as Promise<PresentedFilesBatchResult>
    ),
    buildRenderBlocksTool(),
    ...memoryTools,
    buildProjectDownloadTool(cwd, agentDir),
    ...notebookCustomTools,
    ...libraryCustomTools,
    buildPaletteRecommendationTool(
      undefined,
      desktopServices
        ? async (request) =>
            (await requestHost(
              'palette.suggest',
              { runtimeSessionId: sessionId, ...request },
              { originSessionId: sessionId }
            )) as { palettes: import('../../palettes/tools').Palette[] }
        : undefined
    ),
    ...userInteractionCustomTools,
    buildEnvDiagnoseTool(requestHost, { runtimeSessionId: sessionId }),
    buildEnvStorageConfigureTool(requestHost, { runtimeSessionId: sessionId }),
    ...(shouldRegisterEnvBuildTool(executionHost)
      ? [buildEnvBuildTool(requestHost, { runtimeSessionId: sessionId })]
      : []),
    ...(executionHost !== 'ssh' && shouldRegisterWslSetupTool()
      ? [buildEnvSetupWslTool(requestHost, { runtimeSessionId: sessionId })]
      : []),
    buildEnvRequestTool(
      requestHost,
      environmentBinding
        ? {
            runtimeSessionId: sessionId,
            binding: { ...environmentBinding, variables: { ...environmentBinding.variables } },
            agent: 'Main',
            ...(deps.resolveEcosystemEnvironment
              ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
              : {}),
            ...(deps.onEnvironmentReady ? { onEnvironmentReady: deps.onEnvironmentReady } : {})
          }
        : {
            runtimeSessionId: sessionId,
            requireEnvironment: true,
            agent: 'Main',
            ...(deps.resolveEcosystemEnvironment
              ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
              : {}),
            ...(deps.onEnvironmentReady ? { onEnvironmentReady: deps.onEnvironmentReady } : {})
          }
    ),
    buildInspectDatasetTool({ cwd, loadMode: 'essential' }),
    ...buildCapabilityTools(requestHost, {
      runtimeSessionId: sessionId,
      onInstalled: onParentCapabilitiesInstalledRef.current,
      isToolActive: (name) => {
        const session = parentRef.current?.session
        const enabled = session?.getEnabledToolNames?.() ?? session?.getActiveToolNames?.()
        return enabled ? enabled.includes(name) : true
      },
      ...(capabilityController
        ? {
            inspectMcpRuntime: () => ({
              summaries: capabilityController.listMcpSummaries(),
              unavailableServers: capabilityController.listUnavailableMcpServers()
            })
          }
        : {})
    }),
    buildCapabilityValidateTool({
      cwd,
      executionHost,
      onReload: async (signal) => {
        await onParentCapabilitiesInstalledRef.current?.({ ok: true, reconciled: true }, signal)
      }
    }),
    ...(capabilityController ? [capabilityController.buildActivateTool()] : []),
    ...buildResourceTools(requestHost, { runtimeSessionId: sessionId })
  )
  const initialMainScriptDescriptors = mainSkillTools
    ? mainSkillTools.filter((tool) => tool.attachTo.includes('main'))
    : []
  const initialMainScriptTools =
    initialMainScriptDescriptors.length > 0
      ? buildScriptTools(initialMainScriptDescriptors, requestHost, {
          runtimeSessionId: sessionId,
          ...(deps.resolveEcosystemEnvironment
            ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
            : {})
        })
      : []
  const ownedMainScriptToolSpecs = new Map<string, string>(
    initialMainScriptDescriptors.map((descriptor) => [descriptor.name, JSON.stringify(descriptor)])
  )
  capabilityRegistrar.claimOwned([...ownedMainScriptToolSpecs.keys()])
  let hasSkillRunTool = Boolean(mainSkillTools)
  customTools.push(
    ...(mainSkillTools
      ? [
          buildSkillRunTool(requestHost, {
            runtimeSessionId: sessionId,
            allowedSkills: liveSkills.allowedSkills,
            ...(deps.resolveEcosystemEnvironment
              ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
              : {})
          }),
          ...initialMainScriptTools
        ]
      : []),
    browserCustomTool
  )

  const upsertCustomTools = (
    tools: readonly PhiTool[],
    removeNames?: ReadonlySet<string>
  ): void => {
    const replacedNames = new Set(tools.map((tool) => tool.name))
    for (let i = customTools.length - 1; i >= 0; i -= 1) {
      const existingName = customTools[i]?.name
      if (existingName && (replacedNames.has(existingName) || removeNames?.has(existingName))) {
        customTools.splice(i, 1)
      }
    }
    customTools.push(...tools)
  }

  const reloadScriptTools = async (): Promise<void> => {
    if (!parentRef.current?.session) return
    const nextAll = await loadSkillScriptTools(cwd, undefined, sessionId)
    if (nextAll === undefined) return
    skillTools = nextAll
    resourceSnapshot.skillScriptToolsAvailable = true
    const nextMainDescriptors = filterMainScriptTools(nextAll, liveSkills.allowedSkills).filter(
      (tool) => tool.attachTo.includes('main')
    )
    const nextMainSpecs = new Map<string, string>(
      nextMainDescriptors.map((descriptor) => [descriptor.name, JSON.stringify(descriptor)])
    )
    const toRetire = [...ownedMainScriptToolSpecs.keys()].filter((name) => !nextMainSpecs.has(name))
    if (toRetire.length > 0) {
      await capabilityRegistrar.retire(toRetire)
      for (const name of toRetire) ownedMainScriptToolSpecs.delete(name)
      upsertCustomTools([], new Set(toRetire))
    }
    const changedDescriptors = nextMainDescriptors.filter(
      (descriptor) =>
        ownedMainScriptToolSpecs.get(descriptor.name) !== nextMainSpecs.get(descriptor.name)
    )
    const nextScriptTools =
      changedDescriptors.length > 0
        ? buildScriptTools(changedDescriptors, requestHost, {
            runtimeSessionId: sessionId,
            ...(deps.resolveEcosystemEnvironment
              ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
              : {})
          })
        : []
    const shouldAddSkillRun =
      !hasSkillRunTool && (liveSkills.allowedSkills.length > 0 || nextMainDescriptors.length > 0)
    const toolsToRegister: PhiTool[] = [
      ...(shouldAddSkillRun
        ? [
            buildSkillRunTool(requestHost, {
              runtimeSessionId: sessionId,
              allowedSkills: liveSkills.allowedSkills,
              ...(deps.resolveEcosystemEnvironment
                ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
                : {})
            })
          ]
        : []),
      ...nextScriptTools
    ]
    if (toolsToRegister.length === 0) return
    const registered = new Set(
      await capabilityRegistrar.register(toolsToRegister, undefined, { replaceOwned: true })
    )
    const acceptedTools = toolsToRegister.filter((tool) => registered.has(tool.name))
    if (acceptedTools.length > 0) {
      for (const descriptor of changedDescriptors) {
        const spec = nextMainSpecs.get(descriptor.name)
        if (registered.has(descriptor.name) && spec !== undefined) {
          ownedMainScriptToolSpecs.set(descriptor.name, spec)
        }
      }
      if (!hasSkillRunTool && registered.has('skill_run')) hasSkillRunTool = true
      upsertCustomTools(acceptedTools)
      recordSessionDeclaredToolClassifications(sessionId, acceptedTools)
    }
  }

  let hasDelegationRunTools = phiAgents.some(supportsDelegationTool)

  const reloadAgents = async (
    definitions: PhiAgentDefinition[]
  ): Promise<
    | { applied: true; added: string[]; updated?: string[]; removed?: string[] }
    | { applied: false; reason: 'requires_session_refresh'; changed: string[] }
  > => {
    const current = new Map(phiAgents.map((definition) => [definition.name, definition]))
    const next = new Map(definitions.map((definition) => [definition.name, definition]))
    const additions = definitions.filter((definition) => !current.has(definition.name))
    const updates = definitions.filter((definition) => {
      const prev = current.get(definition.name)
      return prev !== undefined && JSON.stringify(prev) !== JSON.stringify(definition)
    })
    const removals = phiAgents.filter((definition) => !next.has(definition.name))
    if (additions.length === 0 && updates.length === 0 && removals.length === 0) {
      if (inactiveAgents.size > 0) {
        return {
          applied: false,
          reason: 'requires_session_refresh',
          changed: [...inactiveAgents].sort()
        }
      }
      return { applied: true, added: [] }
    }

    const session = parentRef.current?.session
    const existingToolNames = new Set(session?.getAllToolInfos().map((tool) => tool.name) ?? [])
    const newDelegatables = [
      ...additions.filter(supportsDelegationTool),
      ...updates.filter(
        (definition) =>
          supportsDelegationTool(definition) &&
          !supportsDelegationTool(current.get(definition.name)!)
      )
    ]
    const conflicts = newDelegatables
      .map((definition) => definition.name)
      .filter((name) => existingToolNames.has(name) && !retiredAgentTools.has(name))
    if (conflicts.length > 0) {
      return {
        applied: false,
        reason: 'requires_session_refresh',
        changed: [...new Set(conflicts)].sort()
      }
    }

    const retireNames = [
      ...removals.filter(supportsDelegationTool).map((definition) => definition.name),
      ...updates
        .filter(
          (definition) =>
            !supportsDelegationTool(definition) &&
            supportsDelegationTool(current.get(definition.name)!)
        )
        .map((definition) => definition.name)
    ]

    const previousRunners = new Map(agentRunners)
    const previousInactiveAgents = new Set(inactiveAgents)
    const updatedNamesSet = new Set(updates.map((definition) => definition.name))
    const previousUpdatedTools = customTools.filter((tool) => updatedNamesSet.has(tool.name))
    const mutations = [...additions, ...updates]
    for (const definition of updates) {
      agentRunners.delete(definition.name)
      inactiveAgents.delete(definition.name)
    }
    for (const definition of additions) {
      inactiveAgents.delete(definition.name)
    }
    for (const definition of mutations) runnerFor(definition)

    const willIncludeRunTools = !hasDelegationRunTools && mutations.some(supportsDelegationTool)
    const nextDelegationTools = buildSessionAgentDelegationTools({
      definitions: mutations,
      runnerFor,
      registry: agentRuns,
      toolOptions: { cwd, ...(executionHost === 'ssh' ? { remote: true } : {}) },
      includeRunTools: willIncludeRunTools
    })

    const rollbackAgentReload = async (
      registeredNames: ReadonlySet<string>,
      rejectedToMarkInactive?: readonly PhiAgentDefinition[]
    ): Promise<void> => {
      const orphanAddedNames = additions
        .filter((definition) => registeredNames.has(definition.name))
        .map((definition) => definition.name)
      if (orphanAddedNames.length > 0) {
        await capabilityRegistrar.retire(orphanAddedNames).catch(() => undefined)
      }
      const overwrittenUpdates = previousUpdatedTools.filter((tool) =>
        registeredNames.has(tool.name)
      )
      if (overwrittenUpdates.length > 0) {
        await capabilityRegistrar
          .register(overwrittenUpdates, undefined, { replaceOwned: true })
          .catch(() => undefined)
      }
      agentRunners.clear()
      for (const [name, fn] of previousRunners.entries()) agentRunners.set(name, fn)
      inactiveAgents.clear()
      for (const name of previousInactiveAgents) inactiveAgents.add(name)
      for (const definition of rejectedToMarkInactive ?? []) inactiveAgents.add(definition.name)
    }

    let registeredInThisCall = new Set<string>()
    try {
      registeredInThisCall =
        nextDelegationTools.length > 0
          ? new Set(
              await capabilityRegistrar.register(nextDelegationTools, undefined, {
                replaceOwned: true
              })
            )
          : new Set<string>()
      const acceptedMutations = mutations.filter(
        (definition) =>
          definition.invocation === 'host' || registeredInThisCall.has(definition.name)
      )
      const rejectedMutations = mutations.filter(
        (definition) => !acceptedMutations.includes(definition)
      )
      if (rejectedMutations.length > 0) {
        await rollbackAgentReload(registeredInThisCall, rejectedMutations)
        return {
          applied: false,
          reason: 'requires_session_refresh',
          changed: rejectedMutations.map((definition) => definition.name).sort()
        }
      }

      if (retireNames.length > 0) {
        await capabilityRegistrar.retire(retireNames)
        for (const name of retireNames) retiredAgentTools.add(name)
      }
      for (const definition of mutations) {
        if (supportsDelegationTool(definition)) retiredAgentTools.delete(definition.name)
      }
      for (const definition of removals) {
        agentRunners.delete(definition.name)
        inactiveAgents.delete(definition.name)
      }
      if (willIncludeRunTools) hasDelegationRunTools = true

      upsertCustomTools(nextDelegationTools, new Set(retireNames))
      if (nextDelegationTools.length > 0) {
        recordSessionDeclaredToolClassifications(sessionId, nextDelegationTools)
      }
      phiAgents.splice(0, phiAgents.length, ...definitions)
      onAgentsChanged?.()
      const addedNames = additions.map((definition) => definition.name).sort()
      const updatedNames = updates.map((definition) => definition.name).sort()
      const removedNames = removals.map((definition) => definition.name).sort()
      return {
        applied: true,
        added: addedNames,
        ...(updatedNames.length > 0 ? { updated: updatedNames } : {}),
        ...(removedNames.length > 0 ? { removed: removedNames } : {})
      }
    } catch {
      await rollbackAgentReload(registeredInThisCall)
      const failedNames = [
        ...mutations.map((definition) => definition.name),
        ...removals.map((definition) => definition.name)
      ]
      return {
        applied: false,
        reason: 'requires_session_refresh',
        changed: [...new Set(failedNames)].sort()
      }
    }
  }

  return {
    resources,
    customTools,
    capabilityRegistrar,
    agentRunners,
    stopAgentRunNotices,
    reloadAgents,
    reloadScriptTools,
    applyResourceReload,
    resolveScriptToolSkill: (toolName: string): string | undefined =>
      skillTools?.find((tool) => tool.name === toolName)?.skill
  }
}
