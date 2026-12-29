import { getAuthManager } from '../auth-manager'
import { getPhiEngine, ownsRemoteRuntimeSession } from '../engine/in-process-engine'
import { redactSensitiveText } from '../redaction'
import type { ModelRuntime, RuntimeAgentSession, RuntimeModel } from '../runtime/runtime-adapter'
import { promptWithAutomaticModelFallback } from './automatic-model-fallback'
import { captureAndPersistSessionContextUsage } from './context-usage-persistence'
import { isStaleSessionError, StaleSessionError, type SessionSnapshot } from './session-lifecycle'
import { appendSessionEvent, findPhiSessionById, type StoredSessionEvent } from './session-store'
import type { WorkMode } from '../../../shared/sessionMode'
import { planModeRequest } from '../plan/work-mode-control'

export type PromptRunResult = {
  path: string | null
  phiSessionId?: string
  sessionGeneration: number
  userMessageEventId?: string
} | null

export interface PromptRunExecutionState {
  runId: string
  generation: number
  sessionGeneration: number
  cancelled: boolean
  interrupted?: boolean
  recordedFailureMessage?: string
  recordedFailureProviderError?: import('../../../shared/providerErrors').ProviderErrorDetail
  policyDeniedFailureMessage?: string
  stoppingPermanentProviderError?: boolean
  closingDeliverableSnapshot?: {
    readonly explicitRawPaths: readonly string[]
    readonly replyText: string
  }
  finalDeliverablePaths?: string[]
  finalDeliverableCandidates?: Array<{
    readonly path: string
    readonly description?: string
    readonly requireModifiedSinceRun?: boolean
  }>
  sessionPath?: string | null
  session?: RuntimeAgentSession
}

export interface PromptRunExecutionContext {
  input: {
    images?: Array<{ data: string; mimeType: string }>
    automatic?: boolean
    planMode?: boolean
    planExecute?: boolean
  }
  normalizedText: string
  runSessionKey: string
  runLifecycle: { isCurrentGeneration(generation: number): boolean }
  runSnapshot: SessionSnapshot
  automaticModelSelection: boolean
  phiSessionId: string
  stableSessionPath: string
  runId: string
  userMessageEventId?: string
  workMode: WorkMode
  promptRun: PromptRunExecutionState
}

export interface PromptRunExecutionDeps<TContext extends PromptRunExecutionContext> {
  lifecycle: {
    getPromptGeneration(sessionKey: string): number
  }
  session: {
    getAgentSession(
      sessionKey: string,
      snapshot: SessionSnapshot
    ): Promise<{ session: RuntimeAgentSession }>
    applyNextRunConfiguration(
      session: RuntimeAgentSession,
      sessionKey: string,
      snapshot: SessionSnapshot
    ): Promise<void>
    abortSession(session: RuntimeAgentSession): Promise<void>
    abortSessionWithoutCancellingApprovals(session: RuntimeAgentSession): Promise<void>
    linkRuntimeSessionPath(context: TContext, session: RuntimeAgentSession): void
    recordMaterialization(context: TContext): void
    hasUnfinishedPlan?(phiSessionId: string): boolean | Promise<boolean>
  }
  models: {
    selectableRuntimeModels(runtime: ModelRuntime): RuntimeModel[]
  }
  timeline: {
    broadcastSessionTimelineEvent(phiSessionId: string, event: StoredSessionEvent): void
    logUnexpectedError(error: unknown): void
  }
  finalizeDeliverables?(
    context: TContext,
    signal: AbortSignal,
    candidates: readonly (
      | string
      | {
          readonly path: string
          readonly description?: string
          readonly requireModifiedSinceRun?: boolean
        }
    )[]
  ): Promise<void> | void
}

interface PromptRunExecution<TContext extends PromptRunExecutionContext> {
  context: TContext
  deps: PromptRunExecutionDeps<TContext>
  signal: AbortSignal
  session: RuntimeAgentSession
  automatic: boolean
  automaticCandidates: () => Promise<RuntimeModel[]>
  setPromptResult: (result: PromptRunResult) => void
}

function promptRunFallbackInput<TContext extends PromptRunExecutionContext>(
  execution: PromptRunExecution<TContext>
): Parameters<typeof promptWithAutomaticModelFallback>[0] {
  const { context, deps, signal, session, automatic, automaticCandidates } = execution
  return {
    session,
    text: context.normalizedText,
    automatic,
    isCurrent: () =>
      !signal.aborted &&
      !context.promptRun.cancelled &&
      !context.promptRun.interrupted &&
      context.promptRun.generation === deps.lifecycle.getPromptGeneration(context.runSessionKey) &&
      context.runLifecycle.isCurrentGeneration(context.promptRun.sessionGeneration),
    recordedFailure: () =>
      context.promptRun.policyDeniedFailureMessage
        ? undefined
        : context.promptRun.recordedFailureMessage,
    clearFailure: () => {
      delete context.promptRun.recordedFailureMessage
      delete context.promptRun.recordedFailureProviderError
      delete context.promptRun.stoppingPermanentProviderError
      delete context.promptRun.closingDeliverableSnapshot
      delete context.promptRun.finalDeliverablePaths
      delete context.promptRun.finalDeliverableCandidates
    },
    candidates: automaticCandidates,
    onSwitch: (from, to, error) => {
      const stored = appendSessionEvent(context.phiSessionId, {
        type: 'model_fallback',
        runId: context.runId,
        fromProviderId: from.provider,
        fromModelId: from.id,
        toProviderId: to.provider,
        toModelId: to.id,
        toModelName: to.name,
        errorMessage: redactSensitiveText(error)
      })
      deps.timeline.broadcastSessionTimelineEvent(context.phiSessionId, stored)
    },
    options: {
      hostRunId: context.promptRun.runId,
      ...(context.input.images?.length
        ? {
            images: context.input.images.map((image) => ({
              type: 'image' as const,
              data: image.data,
              mimeType: image.mimeType
            }))
          }
        : {}),
      onCancelled: () => {
        context.promptRun.interrupted = true
      },
      preflightResult: (success) => {
        if (
          success &&
          (signal.aborted ||
            context.promptRun.cancelled ||
            context.promptRun.generation !==
              deps.lifecycle.getPromptGeneration(context.runSessionKey) ||
            !context.runLifecycle.isCurrentGeneration(context.promptRun.sessionGeneration))
        ) {
          void deps.session.abortSessionWithoutCancellingApprovals(session).catch((error) => {
            deps.timeline.logUnexpectedError(error)
            console.error('Failed to abort stale prompt:', error)
          })
          throw new StaleSessionError()
        }
      }
    }
  }
}

function recordPromptRunMaterialization<TContext extends PromptRunExecutionContext>(
  execution: PromptRunExecution<TContext>
): void {
  const { context, deps, setPromptResult } = execution
  // A brand-new chat's first prompt is when it actually becomes a file on disk —
  // hand the stable Phi path back so the renderer can refresh and highlight it.
  deps.session.recordMaterialization(context)
  context.promptRun.sessionPath = context.stableSessionPath
  setPromptResult({
    path: context.stableSessionPath,
    phiSessionId: context.phiSessionId,
    sessionGeneration: context.promptRun.sessionGeneration,
    ...(context.userMessageEventId ? { userMessageEventId: context.userMessageEventId } : {})
  })
}

async function finalizePromptRunDeliverables<TContext extends PromptRunExecutionContext>(
  execution: PromptRunExecution<TContext>
): Promise<void> {
  const { context, deps, signal } = execution
  const candidates =
    context.promptRun.finalDeliverableCandidates ?? context.promptRun.finalDeliverablePaths
  delete context.promptRun.closingDeliverableSnapshot
  delete context.promptRun.finalDeliverablePaths
  delete context.promptRun.finalDeliverableCandidates
  if (
    candidates?.length &&
    !context.promptRun.recordedFailureMessage &&
    !context.promptRun.policyDeniedFailureMessage &&
    !context.promptRun.stoppingPermanentProviderError &&
    deps.finalizeDeliverables
  ) {
    try {
      await deps.finalizeDeliverables(context, signal, candidates)
    } catch (error) {
      // Presentation is ancillary: an inaccessible result must not fail successful research.
      deps.timeline.logUnexpectedError(error)
    }
  }
}

async function promptAgentForRun<TContext extends PromptRunExecutionContext>(
  execution: PromptRunExecution<TContext>
): Promise<void> {
  const { context, deps, signal, session } = execution
  const isCurrentRunGeneration = (): boolean =>
    context.runLifecycle.isCurrentGeneration(context.promptRun.sessionGeneration)
  try {
    await promptWithAutomaticModelFallback(promptRunFallbackInput(execution))
  } catch (error) {
    deps.session.linkRuntimeSessionPath(context, session)
    if (
      signal.aborted ||
      context.promptRun.cancelled ||
      context.promptRun.interrupted ||
      context.promptRun.generation !== deps.lifecycle.getPromptGeneration(context.runSessionKey) ||
      !isCurrentRunGeneration()
    ) {
      if (!signal.aborted && !context.promptRun.cancelled) {
        context.promptRun.interrupted = true
      }
      if (isCurrentRunGeneration()) {
        void captureAndPersistSessionContextUsage(context.phiSessionId, session, {
          shouldPersist: isCurrentRunGeneration
        })
      }
      return
    }
    await captureAndPersistSessionContextUsage(context.phiSessionId, session, {
      shouldPersist: isCurrentRunGeneration
    })
    throw error
  }
  deps.session.linkRuntimeSessionPath(context, session)

  if (
    signal.aborted ||
    context.promptRun.cancelled ||
    context.promptRun.interrupted ||
    context.promptRun.generation !== deps.lifecycle.getPromptGeneration(context.runSessionKey) ||
    !isCurrentRunGeneration()
  ) {
    if (!signal.aborted && !context.promptRun.cancelled) {
      context.promptRun.interrupted = true
    }
    if (isCurrentRunGeneration()) {
      void captureAndPersistSessionContextUsage(context.phiSessionId, session, {
        shouldPersist: isCurrentRunGeneration
      })
    }
    return
  }
  await captureAndPersistSessionContextUsage(context.phiSessionId, session, {
    shouldPersist: isCurrentRunGeneration
  })
  recordPromptRunMaterialization(execution)
  await finalizePromptRunDeliverables(execution)
}

function needsAutomaticPromptImageModel<TContext extends PromptRunExecutionContext>(
  execution: PromptRunExecution<TContext>
): boolean {
  return Boolean(
    execution.automatic &&
    execution.context.input.images?.length &&
    execution.session.model?.supportsImages !== true
  )
}

function promptImagesAreUnsupported<TContext extends PromptRunExecutionContext>(
  execution: PromptRunExecution<TContext>
): boolean {
  return Boolean(
    execution.context.input.images?.length && execution.session.model?.supportsImages !== true
  )
}

async function configurePromptRunSession<TContext extends PromptRunExecutionContext>(
  execution: PromptRunExecution<TContext>
): Promise<void> {
  const { context, deps, signal, session, automaticCandidates } = execution
  await deps.session.applyNextRunConfiguration(session, context.runSessionKey, context.runSnapshot)
  const candidatePlanMode = planModeRequest(session.runtimeSessionId, context.workMode, {
    automatic: context.input.automatic === true
  })
  if (candidatePlanMode) {
    const hasUnfinishedPlan =
      (await deps.session.hasUnfinishedPlan?.(context.phiSessionId)) === true
    const planMode = planModeRequest(session.runtimeSessionId, context.workMode, {
      automatic: context.input.automatic === true,
      hasUnfinishedPlan
    })
    if (planMode) await getPhiEngine().sessions.enterPlanMode(planMode)
  }
  if (needsAutomaticPromptImageModel(execution)) {
    const compatible = (await automaticCandidates())[0]
    if (signal.aborted || context.promptRun.cancelled) return
    if (compatible) await session.setModel(compatible)
  }
  if (promptImagesAreUnsupported(execution)) {
    throw new Error('当前模型不支持图片，请切换到支持图片的模型后重试')
  }

  if (
    signal.aborted ||
    context.promptRun.cancelled ||
    context.promptRun.interrupted ||
    context.promptRun.generation !== deps.lifecycle.getPromptGeneration(context.runSessionKey) ||
    !context.runLifecycle.isCurrentGeneration(context.promptRun.sessionGeneration)
  ) {
    if (!signal.aborted && !context.promptRun.cancelled) {
      context.promptRun.interrupted = true
    }
    await deps.session.abortSession(session)
    return
  }
  return promptAgentForRun(execution)
}

export async function executePromptRun<TContext extends PromptRunExecutionContext>(
  context: TContext,
  deps: PromptRunExecutionDeps<TContext>,
  signal: AbortSignal,
  setPromptResult: (result: PromptRunResult) => void
): Promise<void> {
  if (signal.aborted || context.promptRun.cancelled) return

  const isRunStillCurrent = (): boolean =>
    !signal.aborted &&
    !context.promptRun.cancelled &&
    context.promptRun.generation === deps.lifecycle.getPromptGeneration(context.runSessionKey) &&
    context.runLifecycle.isCurrentGeneration(context.promptRun.sessionGeneration)

  let session: RuntimeAgentSession
  let creationAttempts = 0
  while (true) {
    try {
      const result = await deps.session.getAgentSession(context.runSessionKey, context.runSnapshot)
      session = result.session
      break
    } catch (error) {
      // A background warm-up (e.g. session switch / contextUsage read) can be in flight when a
      // prompt starts and advances promptGeneration; joining its shared lifecycle promise throws
      // StaleSessionError even though *this* prompt run is still current. Retry once so this run
      // creates a fresh session bound to its own promptGeneration instead of aborting itself.
      if (isStaleSessionError(error) && isRunStillCurrent() && creationAttempts < 1) {
        creationAttempts += 1
        continue
      }
      if (
        isStaleSessionError(error) ||
        context.promptRun.cancelled ||
        signal.aborted ||
        !context.runLifecycle.isCurrentGeneration(context.promptRun.sessionGeneration)
      ) {
        if (!signal.aborted && !context.promptRun.cancelled) {
          context.promptRun.interrupted = true
        }
        return
      }
      throw error
    }
  }
  context.promptRun.session = session
  const manifest = findPhiSessionById(context.phiSessionId)
  const isRemoteSsh = manifest?.projectLocation?.kind === 'ssh'
  const hasLegacyRemoteRpc =
    isRemoteSsh &&
    ownsRemoteRuntimeSession(session.runtimeSessionId) &&
    Boolean(manifest?.runtimeRef)
  const automatic = context.automaticModelSelection && !hasLegacyRemoteRpc
  const automaticCandidates = async (): Promise<RuntimeModel[]> => {
    const [runtime, providers] = await Promise.all([
      getAuthManager().getRuntime(),
      getAuthManager().getProviderStatuses()
    ])
    const configured = new Set(
      providers.filter((provider) => provider.configured).map((provider) => provider.providerId)
    )
    const eligible = deps.models
      .selectableRuntimeModels(runtime)
      .filter(
        (model) =>
          configured.has(model.provider) &&
          (!isRemoteSsh || model.cursorRichRoutes !== true) &&
          (!context.input.images?.length || model.supportsImages === true)
      )
    return [
      ...eligible.filter((model) => model.provider !== 'cursor'),
      ...eligible.filter((model) => model.provider === 'cursor')
    ]
  }
  return configurePromptRunSession({
    context,
    deps,
    signal,
    session,
    automatic,
    automaticCandidates,
    setPromptResult
  })
}
