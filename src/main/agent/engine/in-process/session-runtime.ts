import { Settings, type CreateAgentSessionResult } from '@oh-my-pi/pi-coding-agent'
import {
  estimateToolSchemaTokens,
  listPlanFiles,
  readPlanFile,
  resolveApprovedPlan
} from '../omp-internals'
import {
  applyAutoCompactionOverrides,
  createPhiSettings,
  assertRpcCompactionPolicySupported,
  readAutoCompactionBaseline,
  syncAutoCompactionPolicyForModel
} from './settings'
import type { ResolvedRuntimeCompactionPolicy } from '../types'
import {
  cancelPlanReviewMode,
  cancelPlanReviewReplanMode,
  enterPlanReviewMode,
  type PlanReviewChoice
} from '../../plan/plan-review-mode'
import { planReviewContent } from '../../plan/plan-review-content'
import { verifyPlanLiteratureCitations } from '../../plan/citation-verifier'
import { compileScientificAuditPlanStep } from '../../plan/model/plan-audit-step'
import { reviewCompiledPlan, type CompiledPlanReview } from '../../plan/plan-structured-review'
import { existsSync } from 'node:fs'
import { validatePlanSpec } from '../../plan/model/plan-spec'
import { hasScripts as skillDirHasScripts } from '../../content/skill'
import { reviewPlanAgainstMethodIntents } from '../phi-extension/lib/method-constraints'
import { unavailablePlanAgents, unavailablePlanStepTools } from '../../plan/model/plan-step-agent'
import type { PlanReplanParallelImpact, PlanSpec } from '../../../../shared/planRunTypes'
import { expandLearnSlashCommand } from '../../../../shared/learnSlashCommand'
import {
  AutoCompactionDefaults,
  AutoCompactionOverrides,
  ContextCompactionSummary,
  ContextUsageSnapshot
} from '../../../../shared/contextUsageTypes'
import { contextUsageSnapshot, partitionMcpTools } from '../context-usage-snapshot'
import { filterPlanRestoredTools } from './capability-activation'
import { extractLiveSkillsPromptSection } from './live-resource-prompt'
import { withBrowserTextVaultCleanup } from '../../browser/browser-text-vault'
import { compactedTokensAfter } from '../events'
import { WorkerPromptOptions, isRecord, stringValue } from './common'
import { requestHost, sendEvent } from './ipc'
import { disconnectLeasedMcpManager } from './mcp-profile'
import { getContext, modelBySelector, runtimeThinkingLevel } from './runtime-context'
import { WorkerAgentSession, mcpUsageCache, sessions, type SessionEntry } from './state'
import { clearSessionPolicySnapshot } from './tool-policy-store'
import { cancelPendingToolApprovals, serializeSessionState } from './tool-support'
import { injectNativeToolAbortSignal } from './native-tool-abort'
import { clearSessionBackgroundJobToolCalls } from '../phi-extension/extensions/process-ownership'
import { snapshotRunningAsyncJobPids, terminateOwnedBackgroundProcesses } from './process-cleanup'
import { releaseSessionClusterReaper } from './cluster-job-reaper'
import {
  cancelShellJobForSession,
  clearOrphanedSessionShellJobState,
  listShellJobsForSession
} from './orphaned-shell-jobs'
import { clearShellJobDescriptions } from './shell-job-descriptions'
import { clearForegroundShellJobs } from './foreground-shell-jobs'
import { promptWithAutomaticModelFallback } from '../../session/automatic-model-fallback'

export function getSession(sessionId: unknown): CreateAgentSessionResult {
  const id = stringValue(sessionId)
  const entry = sessions.get(id)
  if (!entry) throw new Error(`Unknown session: ${id}`)
  return entry.result
}

export function promptOptions(value: unknown): WorkerPromptOptions | undefined {
  if (!isRecord(value)) return undefined
  const options: WorkerPromptOptions = {}
  if (Array.isArray(value.images)) {
    options.images = value.images as WorkerPromptOptions['images']
  }
  if (typeof value.expandPromptTemplates === 'boolean') {
    options.expandPromptTemplates = value.expandPromptTemplates
  }
  if (typeof value.synthetic === 'boolean') {
    options.synthetic = value.synthetic
  }
  if (typeof value.userInitiated === 'boolean') {
    options.userInitiated = value.userInitiated
  }
  if (typeof value.skipCompactionCheck === 'boolean') {
    options.skipCompactionCheck = value.skipCompactionCheck
  }
  return Object.keys(options).length > 0 ? options : undefined
}

/** Reject before touching the admitted prompt's scope, native tools, or run binding. */
function assertPromptAdmission(entry: SessionEntry, sessionId: string): void {
  // An aborted-but-unsettled prompt still owns its cleanup.
  if (entry.disposing) throw new Error(`Session is being disposed: ${sessionId}`)
  if (entry.activePromptAbort)
    throw new Error(`Session is already processing a prompt: ${sessionId}`)
}

export async function promptSession(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const entry = sessions.get(sessionId)
  if (!entry) throw new Error(`Unknown session: ${sessionId}`)
  const options = promptOptions(record.options)
  const rawPromptText = stringValue(record.text)
  const promptText =
    options?.synthetic === true ? rawPromptText : expandLearnSlashCommand(rawPromptText).prompt
  if (isRecord(record.options) && record.options.streamingBehavior === 'followUp') {
    if (entry.disposing) throw new Error(`Session is being disposed: ${sessionId}`)
    const expectedHostRunId = stringValue(record.options.hostRunId)
    if (
      !entry.activePromptAbort ||
      entry.activePromptAbort.signal.aborted ||
      (expectedHostRunId && entry.activeHostRunId !== expectedHostRunId)
    ) {
      throw new Error(`Session is not processing prompt run ${expectedHostRunId}: ${sessionId}`)
    }
    await entry.result.session.followUp(promptText, options?.images, options)
    return serializeSessionState(entry.result)
  }
  assertPromptAdmission(entry, sessionId)
  const rawHostRunId = isRecord(record.options) ? stringValue(record.options.hostRunId) : ''
  const hostRunId = rawHostRunId && rawHostRunId.length <= 200 ? rawHostRunId : undefined
  const automatic = isRecord(record.options) && record.options.modelSelection === 'automatic'
  const promptAbort = new AbortController()
  try {
    // One fresh scope per admitted prompt; Cursor omits the tool signal, so this
    // owner scope is what cancels native shell work.
    entry.activePromptAbort = promptAbort
    entry.activeHostRunId = hostRunId
    injectNativeToolAbortSignal(entry.result.session, promptAbort.signal)
    const isCurrent = (): boolean =>
      sessions.get(sessionId) === entry && !entry.disposing && !promptAbort.signal.aborted
    let fallbackFailureBoundary = entry.result.session.messages.length
    const recordedFallbackFailure = (): string | undefined => {
      const messages = entry.result.session.messages.slice(fallbackFailureBoundary)
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (
          isRecord(message) &&
          message.role === 'assistant' &&
          message.stopReason === 'error' &&
          typeof message.errorMessage === 'string'
        ) {
          return message.errorMessage
        }
      }
      return undefined
    }
    const prompt = async (): Promise<void> => {
      if (automatic) {
        await promptWithAutomaticModelFallback({
          session: entry.result.session,
          text: promptText,
          options: options ?? {},
          automatic: true,
          isCurrent,
          recordedFailure: recordedFallbackFailure,
          clearFailure: () => {
            fallbackFailureBoundary = entry.result.session.messages.length
          },
          candidates: async () => entry.context?.modelRegistry.getAvailable() ?? [],
          onSwitch: (from, to) => {
            sendEvent(
              'sessionEvent',
              {
                type: 'model_fallback',
                fromProviderId: from.provider,
                fromModelId: from.id,
                toProviderId: to.provider,
                toModelId: to.id,
                toModelName: to.name,
                errorMessage: 'Model request failed; automatic fallback selected another model.'
              },
              { sessionId }
            )
          }
        })
        return
      }
      await entry.result.session.prompt(promptText, options)
    }
    if (entry.browserTextVault) {
      await withBrowserTextVaultCleanup(entry.browserTextVault, prompt)
    } else {
      await prompt()
    }
    const cancelled = promptAbort.signal.aborted
    const state = serializeSessionState(entry.result)
    return cancelled && isRecord(state) ? { ...state, runStatus: 'cancelled' as const } : state
  } finally {
    if (entry.activePromptAbort === promptAbort) {
      entry.activePromptAbort = undefined
      if (entry.activeHostRunId === hostRunId) entry.activeHostRunId = undefined
    }
  }
}

function streamContextTokens(message: unknown): number {
  if (!isRecord(message) || message.role !== 'assistant' || !isRecord(message.usage)) return 0
  const usage = message.usage
  if (typeof usage.contextTokens === 'number' && usage.contextTokens > 0) return usage.contextTokens
  if (typeof usage.totalTokens === 'number' && usage.totalTokens > 0) return usage.totalTokens
  const sum =
    (typeof usage.input === 'number' ? usage.input : 0) +
    (typeof usage.output === 'number' ? usage.output : 0) +
    (typeof usage.cacheRead === 'number' ? usage.cacheRead : 0) +
    (typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0)
  return sum > 0 ? sum : 0
}

function liveSessionContextUsageAndBreakdown(session: WorkerAgentSession): {
  usage: ReturnType<WorkerAgentSession['getContextUsage']>
  breakdown?: ReturnType<WorkerAgentSession['getContextBreakdown']>
} {
  const state = session.agent?.state as
    { messages?: unknown[]; streamMessage?: unknown } | undefined
  const streamMessage = state?.streamMessage
  const activeMessages = Array.isArray(state?.messages) ? state.messages : []
  type PendingMessages = NonNullable<
    NonNullable<Parameters<WorkerAgentSession['getContextBreakdown']>[0]>['pendingMessages']
  >
  const pendingMessages =
    streamMessage && !activeMessages.includes(streamMessage)
      ? ([streamMessage] as unknown as PendingMessages)
      : undefined
  const baseUsage = session.getContextUsage()
  let breakdown = session.getContextBreakdown(pendingMessages ? { pendingMessages } : undefined)
  if (!pendingMessages || !breakdown) {
    return { usage: baseUsage, breakdown }
  }
  const reportedStreamTokens = streamContextTokens(streamMessage)
  if (reportedStreamTokens > breakdown.usedTokens) {
    const delta = reportedStreamTokens - breakdown.usedTokens
    breakdown = {
      ...breakdown,
      anchored: true,
      usedTokens: reportedStreamTokens,
      messagesTokens: breakdown.messagesTokens + delta
    }
  }
  const usage =
    breakdown.contextWindow > 0 || baseUsage
      ? {
          tokens: breakdown.usedTokens,
          contextWindow: breakdown.contextWindow,
          percent:
            breakdown.contextWindow > 0 ? (breakdown.usedTokens / breakdown.contextWindow) * 100 : 0
        }
      : baseUsage
  return { usage, breakdown }
}

export function sessionContextUsage(params: unknown): ContextUsageSnapshot | null {
  const record = isRecord(params) ? params : {}
  const session = getSession(record.sessionId).session
  try {
    const { usage, breakdown } = liveSessionContextUsageAndBreakdown(session)
    const firstPrompt = session.systemPrompt[0]
    const firstSystemPromptTokens = firstPrompt?.startsWith('§ Phi Role')
      ? session.agent.tokenizer.countTokens(firstPrompt)
      : undefined
    const liveSkillsSection =
      breakdown && breakdown.skillsTokens === 0
        ? extractLiveSkillsPromptSection(session.systemPrompt)
        : undefined
    const liveSkillsTokens = liveSkillsSection
      ? session.agent.tokenizer.countTokens(liveSkillsSection)
      : undefined
    return contextUsageSnapshot(
      usage,
      breakdown,
      firstSystemPromptTokens,
      sessionMcpUsage(session),
      liveSkillsTokens
    )
  } catch {
    return contextUsageSnapshot(session.getContextUsage())
  }
}

export function sessionMcpUsage(session: WorkerAgentSession): {
  directTokens: number
  deferredTokens: number
} {
  const { directTools, deferredTools } = partitionMcpTools(
    session.agent.state.tools,
    session.getSelectedMCPToolNames(),
    (name) => session.getToolByName(name)
  )
  const cached = mcpUsageCache.get(session)
  const tokenizer = session.agent.tokenizer
  if (
    cached &&
    cached.tokenizer === tokenizer &&
    cached.directTools.length === directTools.length &&
    cached.deferredTools.length === deferredTools.length &&
    directTools.every((tool, index) => tool === cached.directTools[index]) &&
    deferredTools.every((tool, index) => tool === cached.deferredTools[index])
  ) {
    return cached
  }
  const result = {
    tokenizer,
    directTools,
    deferredTools,
    directTokens: directTools.length ? estimateToolSchemaTokens(directTools, tokenizer) : 0,
    deferredTokens: deferredTools.length ? estimateToolSchemaTokens(deferredTools, tokenizer) : 0
  }
  mcpUsageCache.set(session, result)
  return result
}

export function autoCompactionOverrides(value: unknown): AutoCompactionOverrides {
  if (!isRecord(value)) return {}
  return {
    ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
    ...(value.thresholdPercent === 70 ||
    value.thresholdPercent === 80 ||
    value.thresholdPercent === 90
      ? { thresholdPercent: value.thresholdPercent }
      : {})
  }
}

export async function readAutoCompactionDefaults(
  params: unknown
): Promise<AutoCompactionDefaults | ResolvedRuntimeCompactionPolicy> {
  const record = isRecord(params) ? params : {}
  const settings = await Settings.loadReadOnly({
    cwd: stringValue(record.cwd, process.cwd()),
    agentDir: stringValue(record.agentDir, process.env.PI_CODING_AGENT_DIR)
  })
  try {
    if (record.includePolicy === true) {
      const baseline = createPhiSettings(settings).compaction.read()
      const modelApi = typeof record.modelApi === 'string' ? record.modelApi : undefined
      applyAutoCompactionOverrides(settings, autoCompactionOverrides(record.overrides), modelApi)
      assertRpcCompactionPolicySupported(settings)
      return {
        policy: createPhiSettings(settings).compaction.read(),
        defaults: {
          enabled: baseline.enabled && baseline.methodOrder.length > 0,
          thresholdPercent: baseline.thresholdPercent,
          thresholdTokens: baseline.thresholdTokens
        }
      }
    }
    const compaction = createPhiSettings(settings).compaction.read()
    return {
      enabled: compaction.enabled && compaction.methodOrder.length > 0,
      thresholdPercent: compaction.thresholdPercent,
      thresholdTokens: compaction.thresholdTokens
    }
  } finally {
    settings.stopWatching()
    settings.cancelPendingSaves()
  }
}

function sessionAutoCompactionReceipt(session: WorkerAgentSession): AutoCompactionDefaults & {
  defaults: AutoCompactionDefaults
} {
  const compaction = createPhiSettings(session.settings).compaction.read()
  const baseline = readAutoCompactionBaseline(session.settings)
  return {
    enabled: session.autoCompactionEnabled,
    thresholdPercent: compaction.thresholdPercent,
    thresholdTokens: compaction.thresholdTokens,
    defaults: {
      enabled: baseline.enabled && baseline.methodOrder.length > 0,
      thresholdPercent: baseline.thresholdPercent,
      thresholdTokens: baseline.thresholdTokens
    }
  }
}

export function getSessionAutoCompactionSettings(
  params: unknown
): AutoCompactionDefaults & { defaults: AutoCompactionDefaults } {
  const record = isRecord(params) ? params : {}
  const session = getSession(record.sessionId).session
  return sessionAutoCompactionReceipt(session)
}

export function setSessionAutoCompactionSettings(
  params: unknown
): AutoCompactionDefaults & { defaults: AutoCompactionDefaults } {
  const record = isRecord(params) ? params : {}
  const session = getSession(record.sessionId).session
  applyAutoCompactionOverrides(
    session.settings,
    autoCompactionOverrides(record.overrides),
    session.model?.api
  )
  return sessionAutoCompactionReceipt(session)
}

export async function compactSession(params: unknown): Promise<{
  summary: ContextCompactionSummary
  state: ReturnType<typeof serializeSessionState>
}> {
  const record = isRecord(params) ? params : {}
  const entry = getSession(record.sessionId)
  if (entry.session.isCompacting) throw new Error('上下文压缩正在进行')
  const result = await entry.session.compact()
  const tokensAfter = compactedTokensAfter(entry.session)
  return {
    summary: {
      summary: result.summary,
      ...(result.shortSummary ? { shortSummary: result.shortSummary } : {}),
      tokensBefore: result.tokensBefore,
      ...(tokensAfter === undefined ? {} : { tokensAfter })
    },
    state: serializeSessionState(entry)
  }
}

function reviewTitle(goal: string): string {
  return Array.from(goal).slice(0, 120).join('')
}

function activeReplanRequestId(entry: SessionEntry | undefined): string | undefined {
  return (entry?.result.session.getPlanModeState() as { replanRequestId?: string } | undefined)
    ?.replanRequestId
}

async function previewStructuredReplanImpact(
  entry: SessionEntry | undefined,
  runtimeSessionId: string,
  replanRequestId: string | undefined,
  spec: PlanSpec
): Promise<PlanReplanParallelImpact | null> {
  const runtime = entry?.kernelPlanRuntime
  if (!replanRequestId || !runtime?.previewReplanImpact) return null
  return runtime.previewReplanImpact(runtimeSessionId, replanRequestId, spec)
}

async function applyPlanReviewChoice(
  entry: SessionEntry | undefined,
  runtimeSessionId: string,
  spec: PlanSpec,
  choice: PlanReviewChoice,
  replanRequestId: string | undefined
): Promise<void> {
  const runtime = entry?.kernelPlanRuntime
  if (!runtime) return
  if (choice.decision === 'approve') {
    await runtime.approved(runtimeSessionId, spec, replanRequestId)
  } else if (choice.decision === 'cancel') {
    runtime.cancelled(runtimeSessionId, replanRequestId)
  }
}

async function reviewStructuredPlan(
  runtimeSessionId: string,
  input: unknown
): Promise<
  { ok: false; errors: string[] } | { ok: true; spec: PlanSpec; choice: PlanReviewChoice }
> {
  const entry = sessions.get(runtimeSessionId)
  const projectRoot = entry?.result.session.sessionManager.getCwd()
  const replanRequestId = activeReplanRequestId(entry)
  const authority = entry?.kernelPlanRuntime
  if (
    !authority ||
    (replanRequestId && (!authority.validateReplanProposal || !authority.previewReplanImpact))
  ) {
    return { ok: false, errors: ['Plan admission authority is unavailable.'] }
  }
  const validateReplan = replanRequestId
    ? (spec: PlanSpec) => authority.validateReplanProposal!(runtimeSessionId, replanRequestId, spec)
    : undefined
  const validated = validatePlanSpec(input, projectRoot)
  if (!validated.ok) return validated
  const historicalIds = (impact?: PlanReplanParallelImpact | null): string[] => [
    ...(impact?.lockedStepIds ?? []),
    ...(impact?.preservedRunningSteps.map((step) => step.id) ?? [])
  ]
  const methodConstraintErrors = (spec: PlanSpec, skipStepIds: readonly string[]): string[] => {
    const intents = spec.methodIntents ?? []
    const hasRoutes = spec.steps.some((step) => step.route !== undefined)
    if (intents.length === 0 && !hasRoutes) return []
    const guidanceOnlySkillIds = new Set<string>()
    const guidanceOnlyById = new Map<string, Set<string>>()
    const executableSkillIds = new Set<string>()
    const sourcesByKindAndId = new Map<string, Set<string>>()
    const normalizeSource = (source: string | undefined): string | undefined => {
      if (!source) return undefined
      const trimmed = source.trim()
      if (!trimmed) return undefined
      // Installed official Phi content skills use `phi-content` in direct-skills.ts;
      // treat them as the same source as `official_package` catalog entries.
      if (trimmed === 'phi-content') return 'official_package'
      return trimmed
    }
    const recordSource = (
      kind: string,
      id: string | undefined,
      source: string | undefined
    ): void => {
      const normalized = normalizeSource(source)
      if (!id || !normalized) return
      const key = `${kind}:${id}`
      let set = sourcesByKindAndId.get(key)
      if (!set) {
        set = new Set<string>()
        sourcesByKindAndId.set(key, set)
      }
      set.add(normalized)
    }
    const rawSkills = entry?.resourceSnapshot?.skills
    if (Array.isArray(rawSkills)) {
      for (const raw of rawSkills) {
        if (!raw || typeof raw !== 'object') continue
        const rec = raw as Record<string, unknown>
        const id =
          typeof rec.id === 'string' && rec.id.trim()
            ? rec.id.trim()
            : typeof rec.name === 'string' && rec.name.trim()
              ? rec.name.trim()
              : undefined
        if (!id) continue
        const source = typeof rec.source === 'string' ? rec.source : undefined
        recordSource('skill', id, source)
        const declaredHasScripts =
          rec.hasScripts === true ||
          (Array.isArray(rec.scripts) && rec.scripts.length > 0) ||
          (Array.isArray(rec.scriptTools) && rec.scriptTools.length > 0)
        const baseDir =
          typeof rec.baseDir === 'string' && rec.baseDir.trim() ? rec.baseDir.trim() : undefined
        const inspectedGuidanceOnly =
          !declaredHasScripts && rec.hasScripts === undefined && baseDir && existsSync(baseDir)
            ? (() => {
                try {
                  return !skillDirHasScripts(baseDir)
                } catch {
                  return false
                }
              })()
            : false
        if (
          rec.guidanceOnly === true ||
          (rec.hasScripts === false && !declaredHasScripts) ||
          inspectedGuidanceOnly
        ) {
          const normSrc = normalizeSource(source)
          if (normSrc) {
            guidanceOnlySkillIds.add(`${normSrc}:${id}`)
            let set = guidanceOnlyById.get(id)
            if (!set) {
              set = new Set<string>()
              guidanceOnlyById.set(id, set)
            }
            set.add(normSrc)
          } else {
            guidanceOnlySkillIds.add(id)
          }
        } else if (declaredHasScripts || (baseDir && existsSync(baseDir))) {
          executableSkillIds.add(id)
        }
      }
    }
    for (const id of guidanceOnlyById.keys()) {
      if (!executableSkillIds.has(id)) {
        guidanceOnlySkillIds.add(id)
      }
    }
    const catalog = entry?.resourceSnapshot?.capabilityCatalog
    if (catalog) {
      for (const wrapper of catalog.installedWrappers) {
        recordSource('wrapper', wrapper.id, wrapper.source ?? 'official_package')
      }
      for (const pkg of catalog.catalogPackages) {
        recordSource(pkg.type, pkg.id, pkg.source ?? 'official_package')
      }
    }
    const ambiguousCapabilityIds = new Set<string>()
    for (const [key, sources] of sourcesByKindAndId.entries()) {
      if (sources.size > 1) {
        ambiguousCapabilityIds.add(key)
      }
    }
    const hasScopedInputPaths = intents.some(
      (intent) => intent.mode === 'required' && (intent.scope?.inputPaths?.length ?? 0) > 0
    )
    const stepsWithContracts = spec.steps.filter((step) => (step.inputContracts?.length ?? 0) > 0)
    const stepInputCoverage =
      hasScopedInputPaths && stepsWithContracts.length > 0
        ? Object.fromEntries(
            stepsWithContracts.map((step) => [
              step.id,
              step.inputContracts!.map((contract) => contract.path)
            ])
          )
        : undefined
    const review = reviewPlanAgainstMethodIntents({
      spec,
      intents,
      guidanceOnlySkillIds: guidanceOnlySkillIds.size > 0 ? guidanceOnlySkillIds : undefined,
      ambiguousCapabilityIds: ambiguousCapabilityIds.size > 0 ? ambiguousCapabilityIds : undefined,
      ...(stepInputCoverage ? { stepInputCoverage } : {}),
      ...(skipStepIds.length > 0 ? { skipStepIds } : {})
    })
    return review.blockingConflicts.map((conflict) => conflict.message)
  }
  const toolboxErrors = (spec: PlanSpec, impact?: PlanReplanParallelImpact | null): string[] => {
    const skipStepIds = historicalIds(impact)
    return [
      ...unavailablePlanAgents(spec, entry?.agentRunners, { skipStepIds }),
      ...unavailablePlanStepTools(spec, entry?.resourceSnapshot?.phiAgents, {
        skipStepIds,
        skillToolsAvailable: entry?.resourceSnapshot?.skillScriptToolsAvailable === true,
        parentEnvironmentBound: entry?.resourceSnapshot?.agentParentEnvironmentBound === true
      }),
      ...methodConstraintErrors(spec, skipStepIds)
    ]
  }
  // Cheap deterministic admission first; do not spend time verifying literature
  // for a proposal that cannot be executed using the actual session toolbox.
  const preflight = validateReplan ? await validateReplan(validated.spec) : validated
  if (!preflight.ok) return preflight
  const preflightImpact = await previewStructuredReplanImpact(
    entry,
    runtimeSessionId,
    replanRequestId,
    preflight.spec
  )
  const preflightErrors = toolboxErrors(preflight.spec, preflightImpact)
  if (preflightErrors.length) return { ok: false, errors: preflightErrors }
  const cited = await verifyPlanLiteratureCitations(preflight.spec)
  if (!cited.ok) return cited
  // Compile the derived audit graph before approval; settle the exact reviewed graph.
  const compile = async (spec: PlanSpec): Promise<CompiledPlanReview> => {
    if (validateReplan) {
      const historical = await validateReplan(spec)
      if (!historical.ok) return historical
      spec = historical.spec
    }
    const initialImpact = await previewStructuredReplanImpact(
      entry,
      runtimeSessionId,
      replanRequestId,
      spec
    )
    const audited = compileScientificAuditPlanStep(spec, entry?.agentRunners, {
      retainedHistoricalStepIds: historicalIds(initialImpact),
      incompleteAuditStepIds: initialImpact?.incompleteAuditStepIds
    })
    if (!audited.ok) return audited
    const reviewed = validateReplan
      ? await validateReplan(audited.spec)
      : validatePlanSpec(audited.spec, projectRoot)
    if (!reviewed.ok) return reviewed
    const impact = await previewStructuredReplanImpact(
      entry,
      runtimeSessionId,
      replanRequestId,
      reviewed.spec
    )
    const errors = toolboxErrors(reviewed.spec, impact)
    if (errors.length) return { ok: false as const, errors }
    return { ok: true as const, spec: reviewed.spec, impact }
  }
  return reviewCompiledPlan({
    base: cited.spec,
    compile,
    review: async ({ spec, impact }) =>
      (await requestHost(
        'planReview.request',
        {
          runtimeSessionId,
          title: reviewTitle(spec.goal),
          planContent: planReviewContent(
            spec,
            impact?.previousMethodIntents
              ? { previousMethodIntents: impact.previousMethodIntents }
              : undefined
          ),
          planFilePath: 'local://PLAN.md',
          steps: spec,
          ...(replanRequestId ? { replanRequestId } : {}),
          ...(impact ? { replanImpact: impact } : {})
        },
        { originSessionId: runtimeSessionId }
      )) as PlanReviewChoice,
    settle: async ({ spec, impact }, choice) => {
      if (choice.decision === 'approve') {
        // Agent resources and request identity can change during user review.
        if (
          sessions.get(runtimeSessionId) !== entry ||
          activeReplanRequestId(entry) !== replanRequestId
        ) {
          return ['Plan review expired before admission.']
        }
        const errors = toolboxErrors(spec, impact)
        if (errors.length) return errors
      }
      // Admission authority rechecks stale replan state and validates before starting.
      await applyPlanReviewChoice(entry, runtimeSessionId, spec, choice, replanRequestId)
      return []
    }
  })
}

export async function enterSessionPlanMode(params: unknown): Promise<{ enabled: true }> {
  const record = isRecord(params) ? params : {}
  const runtimeSessionId = stringValue(record.sessionId)
  const entry = sessions.get(runtimeSessionId)
  const replanRequestId =
    typeof record.replanRequestId === 'string' ? record.replanRequestId.trim() : ''
  if (replanRequestId && (replanRequestId.length > 200 || record.execute !== true)) {
    throw new Error('Invalid replan mode request')
  }
  const { session } = getSession(runtimeSessionId)
  if (replanRequestId && (session.getPlanModeState()?.enabled || session.isStreaming)) {
    throw new Error(
      'Wait for the current conversation turn or plan review to finish before replanning.'
    )
  }
  const hasUnfinishedPlan =
    (entry?.kernelPlanRuntime?.hasUnfinishedPlan?.(runtimeSessionId) ??
      entry?.kernelPlanRuntime?.hasActiveWork?.(runtimeSessionId)) === true
  if (!replanRequestId && hasUnfinishedPlan) {
    throw new Error('An active or paused plan already exists; use replan to propose changes.')
  }
  const sessionManager = session.sessionManager
  const localProtocolOptions = {
    getArtifactsDir: () => sessionManager.getArtifactsDir(),
    getSessionId: () => sessionManager.getSessionId()
  }
  await enterPlanReviewMode(
    session,
    async (title, planFilePath) => {
      const proposal = await resolveApprovedPlan({
        suppliedTitle: title,
        statePlanFilePath: planFilePath,
        readPlan: (path) =>
          readPlanFile(path, { localProtocolOptions, cwd: sessionManager.getCwd() }),
        listPlanFiles: () => listPlanFiles({ localProtocolOptions })
      })
      return {
        title: proposal.title,
        content: proposal.planContent,
        planFilePath: proposal.planFilePath
      }
    },
    async (proposal) =>
      (await requestHost(
        'planReview.request',
        {
          runtimeSessionId,
          title: proposal.title,
          planContent: proposal.content,
          planFilePath: proposal.planFilePath
        },
        { originSessionId: runtimeSessionId }
      )) as PlanReviewChoice,
    {
      execute: record.execute === true,
      autoTriggered: record.autoTriggered === true,
      replanRequestId: replanRequestId || undefined,
      isReadOnlyTool: (name) => entry?.readOnlyToolNames?.has(name) === true,
      reviewSteps: (input) => reviewStructuredPlan(runtimeSessionId, input),
      setProposalHandler: (handler) => {
        if (!entry) return
        if (handler) entry.planStepsProposal = handler
        else delete entry.planStepsProposal
      },
      snapshotActivatedCapabilities: () =>
        entry?.capabilityController?.snapshotActivatedNames() ?? [],
      filterRestoredTools: (tools) => filterPlanRestoredTools(tools, entry?.capabilityController),
      restoreActivatedCapabilities: async (names) => {
        if (!entry || entry.disposing || sessions.get(runtimeSessionId) !== entry) return
        await entry.capabilityController?.restoreActivatedNames(names)
      }
    }
  )
  return { enabled: true }
}

export async function cancelSessionPlanMode(params: unknown): Promise<boolean> {
  const record = isRecord(params) ? params : {}
  const runtimeSessionId = stringValue(record.sessionId)
  const replanRequestId = stringValue(record.replanRequestId)
  const entry = sessions.get(runtimeSessionId)
  if (!entry) return false
  const session = entry.result.session
  if (session.isStreaming) {
    if (
      record.stopDraft !== true ||
      !replanRequestId ||
      activeReplanRequestId(entry) !== replanRequestId
    )
      return false
    // Abort only this exact foreground draft. Generic session abort also cancels
    // child registries and marks their steps interrupted without terminal proof.
    entry.activePromptAbort?.abort()
    await awaitWithGraceTimeout(
      Promise.resolve().then(() => session.abort()),
      ABORT_SESSION_WAIT_TIMEOUT_MS
    ).catch(() => undefined)
    if (sessions.get(runtimeSessionId) !== entry) return false
  }
  if (!replanRequestId) return cancelPlanReviewMode(session)
  // A review interrupted by stopping the turn reaches neither approve nor cancel, so the
  // plan service still holds the request; clearing it is idempotent.
  await cancelPlanReviewReplanMode(session, replanRequestId)
  entry.kernelPlanRuntime?.cancelled(runtimeSessionId, replanRequestId)
  return true
}

export async function listSessionShellJobs(): Promise<unknown[]> {
  const perSession = await Promise.all(
    [...sessions.entries()].map(([sessionId, entry]) =>
      listShellJobsForSession({
        sessionId,
        manager: entry.result.session.asyncJobManager,
        isStreaming: Boolean(entry.result.session.isStreaming)
      })
    )
  )
  return perSession.flat()
}

export async function cancelSessionShellJob(params: unknown): Promise<{ ok: boolean }> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const entry = sessions.get(sessionId)
  const jobId = stringValue(record.jobId)
  if (!entry || !jobId) return { ok: false }
  return cancelShellJobForSession({
    sessionId,
    jobId,
    manager: entry.result.session.asyncJobManager,
    isStreaming: Boolean(entry.result.session.isStreaming)
  })
}

export const ABORT_SESSION_WAIT_TIMEOUT_MS = 3_000

async function awaitWithGraceTimeout(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const settled = work.catch((error) => {
    if (!timedOut) throw error
  })
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve()
        }, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function cancelSessionAsyncJobs(entry: SessionEntry, reason: string): void {
  try {
    entry.result?.session?.asyncJobManager?.cancelAll?.(undefined, reason)
  } catch {
    // Failing async job cancellation must not prevent session abort or disposal.
  }
}

export async function abortSession(
  params: unknown,
  options?: { abortTimeoutMs?: number }
): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const entry = sessions.get(sessionId)
  if (!entry) throw new Error(`Unknown session: ${sessionId}`)
  const timeoutMs = options?.abortTimeoutMs ?? ABORT_SESSION_WAIT_TIMEOUT_MS
  const extraPids = await snapshotRunningAsyncJobPids(entry.result?.session?.asyncJobManager)
  try {
    // Kill owner-scoped native work and local specialist children immediately; the SDK
    // abort below cannot reach Cursor's signal-less exec bridge or stuck child shells.
    entry.activePromptAbort?.abort()
    const cancelActor =
      record.cancelActor === 'session_dispose' ? 'session_dispose' : 'session_abort'
    entry.agentRuns?.stopAll({ actor: cancelActor })
    cancelPendingToolApprovals({ sessionId, reason: 'Session aborted' })
    cancelSessionAsyncJobs(entry, 'Session aborted')
    await awaitWithGraceTimeout(
      Promise.resolve().then(() => entry.result.session.abort()),
      timeoutMs
    )
    return serializeSessionState(entry.result)
  } finally {
    await terminateOwnedBackgroundProcesses({ sessionId, extraPids }).catch(() => undefined)
    entry.browserTextVault?.clear()
  }
}

function stopSessionOwnedWork(sessionId: string, entry: SessionEntry | undefined): void {
  if (!entry) return
  entry.disposing = true
  entry.activePromptAbort?.abort()
  entry.stopAgentRunNotices?.()
  entry.stopNativeTaskRunNotices?.()
  entry.stopKernelAgentRunNotices?.()
  entry.agentRuns?.stopAll({ actor: 'session_dispose' })
  cancelPendingToolApprovals({ sessionId, reason: 'Session disposed' })
  cancelSessionAsyncJobs(entry, 'Session disposed')
  entry.browserTextVault?.clear()
}

async function releaseSessionResources(entry: SessionEntry | undefined): Promise<void> {
  if (!entry) return
  try {
    entry.stopModelAccessSync?.()
    entry.disposeManagedShims?.()
    await entry.closeDesktopMcp?.().catch(() => undefined)
    await disconnectLeasedMcpManager(entry.ownedMcpManager, entry.ownedStdioTransports)
    for (const lease of entry.mcpLeases?.values() ?? []) lease.release()
  } finally {
    entry.stopModelAccessSync = undefined
    entry.disposeManagedShims = undefined
    entry.mcpLeases?.clear()
    entry.ownedStdioTransports?.clear()
    entry.browserTextVault?.clear()
    entry.planStepsProposal = undefined
    entry.ownedMcpManager = undefined
    entry.closeDesktopMcp = undefined
    entry.resourceLoader = undefined
    entry.resourceSnapshot = undefined
    entry.applyResourceReload = undefined
    entry.reloadAgents = undefined
    entry.agentRunners = undefined
    entry.remoteMcpAccess = undefined
    entry.context = undefined
  }
}

export async function disposeSession(params: unknown): Promise<void> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const result = getSession(sessionId)
  // Background runs outlive their tool call, not their conversation. Stopping them is the
  // session going away, not news, so it is not announced.
  const entry = sessions.get(sessionId)
  const extraPids = await snapshotRunningAsyncJobPids(entry?.result?.session?.asyncJobManager)
  clearSessionPolicySnapshot(sessionId)
  clearShellJobDescriptions(sessionId)
  clearForegroundShellJobs(sessionId)
  clearOrphanedSessionShellJobState(sessionId)
  stopSessionOwnedWork(sessionId, entry)
  sessions.delete(sessionId)
  mcpUsageCache.delete(result.session)
  try {
    await result.session.dispose()
  } finally {
    mcpUsageCache.delete(result.session)
    await terminateOwnedBackgroundProcesses({ sessionId, extraPids }).catch(() => undefined)
    clearSessionBackgroundJobToolCalls(sessionId)
    releaseSessionClusterReaper(sessionId)
    await releaseSessionResources(entry)
  }
}

export async function setSessionModel(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const result = getSession(record.sessionId)
  const agentDir = stringValue(record.agentDir, process.env.PI_CODING_AGENT_DIR)
  // A kernel session's own registry routes Cursor through the host's tunnel; a fresh one would
  // point a remote kernel at the desktop's loopback bridge.
  const ctx = sessions.get(stringValue(record.sessionId))?.context ?? (await getContext(agentDir))
  const model = await modelBySelector(ctx, record.model)
  if (!model) throw new Error('Unknown model')
  await result.session.setModel(model)
  if (result.session.settings) {
    syncAutoCompactionPolicyForModel(result.session.settings, model.api)
  }
  return serializeSessionState(result)
}

export async function setSessionThinkingLevel(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const result = getSession(record.sessionId)
  const level = stringValue(record.level)
  result.session.setThinkingLevel(runtimeThinkingLevel(level))
  return serializeSessionState(result)
}

export async function renameLiveSession(params: unknown): Promise<unknown> {
  const record = isRecord(params) ? params : {}
  const result = getSession(record.sessionId)
  await result.session.sessionManager.setSessionName(stringValue(record.name), 'user')
  return serializeSessionState(result)
}
