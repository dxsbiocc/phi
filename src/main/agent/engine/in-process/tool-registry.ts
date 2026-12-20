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
import { buildProjectLearnTool } from '../../memory/learn-tool'
import { buildSessionNotebookTools } from './session-notebook-tools'
import { buildAskUserQuestionCustomTools } from '../../user-interaction-tools'
import { buildBrowserTool } from '../../browser/browser-tool'
import { BrowserTextVault } from '../../browser/browser-text-vault'
import { BrowserOutcome } from '../../../../shared/browserTypes'
import { type PhiAgentDefinition } from '../../agents/definition'
import { type PhiTool } from '../types'
import { AgentRunRegistry, type AgentRunFn } from '../../agents/registry'
import { createAgentRunner } from '../../agents/runner'
import { appendAgentUsageRecord, pruneAgentUsageLogs } from '../../agents/usage-log'
import { filterPersonaContextFile } from '../../main-system-prompt'
import { buildEnvBuildTool, shouldRegisterEnvBuildTool } from '../../content/env-build-tool'
import { buildEnvDiagnoseTool } from '../../content/env-diagnose-tool'
import { buildEnvStorageConfigureTool } from '../../content/env-storage-tool'
import { buildEnvRequestTool } from '../../content/env-request-tool'
import { buildEnvSetupWslTool } from '../../content/env-setup-wsl-tool'
import { buildScriptTools, buildSkillRunTool } from '../../content/skill-tools'
import { buildCapabilityTools } from '../../packages/capability-tools'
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
  onEnvironmentReady?: (binding: PhiExtensionEnvironmentBinding) => void
}): Promise<{
  resources: DefaultResourceLoader | undefined
  customTools: PhiTool[]
  capabilityRegistrar: ReturnType<typeof createCapabilityToolRegistrar>
  agentRunners: ReadonlyMap<string, AgentRunFn>
  stopAgentRunNotices: () => void
  applyResourceReload(params: unknown): void
  resolveScriptToolSkill(toolName: string): string | undefined
  reloadAgents(
    definitions: PhiAgentDefinition[]
  ): Promise<
    | { applied: true; added: string[] }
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
            const mainReadableSkills = selected.filter(
              (skill) =>
                specialistOwnersForMain(
                  skill as { attachTo?: readonly string[] },
                  delegatableSpecialists
                ).length === 0
            )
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
            return resourceSnapshot.personaMarkdown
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
  if (phiAgents.length > 0) pruneAgentUsageLogs(agentDir)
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
      createSession: ({ runId, signal, planStep, planRunId, stepId }) =>
        createPhiAgentSession(definition, {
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
  const userInteractionCustomTools = buildAskUserQuestionCustomTools(sessionId, async (request) =>
    requestHost('agentInteraction.request', request)
  )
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
      ? [
          buildProjectLearnTool(async (input, signal) => {
            signal?.throwIfAborted()
            const result = await requestHost(
              'memory.learn',
              { runtimeSessionId: sessionId, cwd, input },
              { originSessionId: sessionId }
            )
            signal?.throwIfAborted()
            if (!isRecord(result) || typeof result.stored !== 'number') {
              throw new Error('Project memory host returned an invalid result')
            }
            return { stored: result.stored }
          })
        ]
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
            ...(deps.onEnvironmentReady ? { onEnvironmentReady: deps.onEnvironmentReady } : {})
          }
        : {
            runtimeSessionId: sessionId,
            requireEnvironment: true,
            agent: 'Main',
            ...(deps.onEnvironmentReady ? { onEnvironmentReady: deps.onEnvironmentReady } : {})
          }
    ),
    buildInspectDatasetTool({ cwd, loadMode: 'essential' }),
    ...buildCapabilityTools(requestHost, {
      runtimeSessionId: sessionId,
      onInstalled: onParentCapabilitiesInstalledRef.current,
      ...(capabilityController
        ? {
            inspectMcpRuntime: () => ({
              summaries: capabilityController.listMcpSummaries(),
              unavailableServers: capabilityController.listUnavailableMcpServers()
            })
          }
        : {})
    }),
    ...(capabilityController ? [capabilityController.buildActivateTool()] : []),
    ...buildResourceTools(requestHost, { runtimeSessionId: sessionId }),
    ...(mainSkillTools
      ? [
          buildSkillRunTool(requestHost, {
            runtimeSessionId: sessionId,
            allowedSkills: liveSkills.allowedSkills,
            ...(deps.resolveEcosystemEnvironment
              ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
              : {})
          }),
          ...buildScriptTools(
            mainSkillTools.filter((tool) => tool.attachTo.includes('main')),
            requestHost,
            {
              runtimeSessionId: sessionId,
              ...(deps.resolveEcosystemEnvironment
                ? { resolveEcosystemEnvironment: deps.resolveEcosystemEnvironment }
                : {})
            }
          )
        ]
      : []),
    browserCustomTool
  )

  const reloadAgents = async (
    definitions: PhiAgentDefinition[]
  ): Promise<
    | { applied: true; added: string[] }
    | { applied: false; reason: 'requires_session_refresh'; changed: string[] }
  > => {
    if (inactiveAgents.size > 0) {
      return {
        applied: false,
        reason: 'requires_session_refresh',
        changed: [...inactiveAgents].sort()
      }
    }
    const current = new Map(phiAgents.map((definition) => [definition.name, definition]))
    const next = new Map(definitions.map((definition) => [definition.name, definition]))
    const changed = [
      ...phiAgents.flatMap((definition) => {
        const candidate = next.get(definition.name)
        return !candidate || JSON.stringify(candidate) !== JSON.stringify(definition)
          ? [definition.name]
          : []
      })
    ]
    if (changed.length > 0) {
      for (const name of changed) {
        inactiveAgents.add(name)
        agentRunners.delete(name)
      }
      return {
        applied: false,
        reason: 'requires_session_refresh',
        changed: [...new Set(changed)].sort()
      }
    }

    const additions = definitions.filter((definition) => !current.has(definition.name))
    if (additions.length === 0) return { applied: true, added: [] }
    const session = parentRef.current?.session
    const existing = new Set(session?.getAllToolInfos().map((tool) => tool.name) ?? [])
    const conflicts = additions
      .filter(supportsDelegationTool)
      .map((definition) => definition.name)
      .filter((name) => existing.has(name))
    if (conflicts.length > 0) {
      return {
        applied: false,
        reason: 'requires_session_refresh',
        changed: [...new Set(conflicts)].sort()
      }
    }

    for (const definition of additions) runnerFor(definition)
    const addedTools = buildSessionAgentDelegationTools({
      definitions: additions,
      runnerFor,
      registry: agentRuns,
      toolOptions: { cwd, ...(executionHost === 'ssh' ? { remote: true } : {}) },
      includeRunTools: !phiAgents.some(supportsDelegationTool)
    })
    const registered = new Set(await capabilityRegistrar.register(addedTools))
    const accepted = additions.filter(
      (definition) => definition.invocation === 'host' || registered.has(definition.name)
    )
    const rejected = additions.filter((definition) => !accepted.includes(definition))
    if (rejected.length > 0) {
      for (const definition of additions) {
        inactiveAgents.add(definition.name)
        agentRunners.delete(definition.name)
      }
      return {
        applied: false,
        reason: 'requires_session_refresh',
        changed: rejected.map((definition) => definition.name).sort()
      }
    }
    customTools.push(...addedTools)
    recordSessionDeclaredToolClassifications(sessionId, addedTools)
    phiAgents.push(...accepted)
    onAgentsChanged?.()
    return { applied: true, added: accepted.map((definition) => definition.name).sort() }
  }

  return {
    resources,
    customTools,
    capabilityRegistrar,
    agentRunners,
    stopAgentRunNotices,
    reloadAgents,
    applyResourceReload,
    resolveScriptToolSkill: (toolName: string): string | undefined =>
      skillTools?.find((tool) => tool.name === toolName)?.skill
  }
}
