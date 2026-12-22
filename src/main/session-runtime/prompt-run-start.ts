import type {
  CreateAgentSessionResult,
  RuntimeAgentSession
} from '../agent/runtime/runtime-adapter'
import {
  isOpaqueExecutionTool,
  recordRunArtifactPaths,
  type FinalDeliverableCandidate
} from '../agent/deliverables/run-artifact-ledger'
import type { PromptRunResult } from '../agent/session/prompt-run-execution'
import type { SessionEventInput } from '../agent/session/session-store'
import type { PromptImageInput, StoredPromptImage } from '../../shared/promptImageTypes'
import type { AdmittedPromptRun } from './prompt-run-admission'

export interface PromptRunState {
  sessionKey: string
  phiSessionId: string
  runId: string
  cwd: string
  projectId?: string
  generation: number
  sessionGeneration: number
  cancelled: boolean
  interrupted?: boolean
  recordedFailureMessage?: string
  recordedFailureProviderError?: import('../../shared/providerErrors').ProviderErrorDetail
  policyDeniedFailureMessage?: string
  policyDeniedRecoveryStage?: 'denied_in_current_turn' | 'awaiting_recovery_tool'
  persistedPolicyDenialIds?: Set<string>
  stoppingPermanentProviderError?: boolean
  closingDeliverableSnapshot?: {
    readonly explicitRawPaths: readonly string[]
    readonly replyText: string
  }
  finalDeliverablePaths?: string[]
  finalDeliverableCandidates?: FinalDeliverableCandidate[]
  producedArtifactPaths?: Set<string>
  opaqueExecution?: {
    startedAtMs?: number
    completed?: boolean
  }
  workspaceRoots?: readonly string[]
  toolCallArgsForLedger?: Map<string, { toolName: string; args: unknown }>
  priorPresentedDeliverables?: ReadonlySet<string>
  thinkingBlocks: Map<number, string>
  thinkingBlockStartedAtMs: Map<number, number>
  compactionReasons: Map<string, string>
  agentToolCallIds: Set<string>
  sdkToolCallIds: Set<string>
  browserSdkToolCallIds: Set<string>
  persistedToolCallIds: Set<string>
  pendingProviderToolCalls: Map<string, { toolName: string; args: unknown; createdAt?: string }>
  sessionPath?: string | null
  session?: RuntimeAgentSession
  done?: Promise<PromptRunResult>
}

export interface PromptRunContext extends AdmittedPromptRun<CreateAgentSessionResult> {
  runGeneration: number
  storedImages: StoredPromptImage[]
  otherActiveProjectRuns: number
  promptRun: PromptRunState
  userMessageEventId?: string
}

export interface PromptRunStartDeps {
  runs: {
    advanceGeneration(sessionKey: string): number
    setActiveRun(sessionKey: string, run: PromptRunState): void
    activeRuns(): PromptRunState[]
  }
  continuations: {
    delete(phiSessionId: string): void
  }
  images: {
    persist(phiSessionId: string, images: readonly PromptImageInput[]): StoredPromptImage[]
  }
  events: {
    append(phiSessionId: string, event: SessionEventInput): { eventId: string }
  }
  cleanup: {
    deleteActiveRun(sessionKey: string, run: PromptRunState): void
  }
  notify: {
    parallelRun(
      sessionGeneration: number,
      sessionPath: string | undefined,
      cwd: string,
      activeCount: number
    ): void
  }
}

interface SessionTurnArtifactScope {
  ledger: Set<string>
  opaqueExecution: { startedAtMs?: number; completed?: boolean }
  workspaceRoots: readonly string[]
  pendingChildCalls: Map<string, { toolName: string; args: unknown }>
}

function resolveAdmissionWorkspaceRoots(
  admission: AdmittedPromptRun<CreateAgentSessionResult>
): readonly string[] {
  const roots = new Set<string>()
  const add = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim()
    if (trimmed) roots.add(trimmed)
  }
  const location = admission.project?.location
  if (location?.kind === 'ssh') {
    add(location.remoteRoot)
    add(location.canonicalRoot)
  } else {
    add(admission.runSnapshot.cwd)
    add(admission.project?.workingDirectory)
    add(admission.project?.workingDirectoryRealPath)
  }
  return [...roots]
}

function resolveTurnArtifactScope(
  scopes: Map<string, SessionTurnArtifactScope>,
  admission: AdmittedPromptRun<CreateAgentSessionResult>
): SessionTurnArtifactScope {
  const workspaceRoots = resolveAdmissionWorkspaceRoots(admission)
  const existing = scopes.get(admission.phiSessionId)
  if (admission.input.automatic && existing) {
    const mergedRoots = [...new Set([...existing.workspaceRoots, ...workspaceRoots])]
    const updated: SessionTurnArtifactScope = {
      ledger: existing.ledger,
      opaqueExecution: existing.opaqueExecution,
      workspaceRoots: mergedRoots,
      pendingChildCalls: existing.pendingChildCalls
    }
    scopes.set(admission.phiSessionId, updated)
    return updated
  }
  const fresh: SessionTurnArtifactScope = {
    ledger: new Set<string>(),
    opaqueExecution: {},
    workspaceRoots,
    pendingChildCalls: new Map()
  }
  scopes.set(admission.phiSessionId, fresh)
  return fresh
}

function recordChildTranscriptArtifactEvent(
  scope: SessionTurnArtifactScope,
  childRunKey: string,
  event: Record<string, unknown>
): void {
  const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : ''
  if (!toolCallId) return
  const mapKey = `${childRunKey}\0${toolCallId}`
  if (event.type === 'tool_execution_start') {
    const toolName = typeof event.toolName === 'string' ? event.toolName : ''
    scope.pendingChildCalls.set(mapKey, { toolName, args: event.args })
    if (isOpaqueExecutionTool(toolName)) {
      scope.opaqueExecution.startedAtMs ??= Date.now()
    }
    return
  }
  if (event.type !== 'tool_execution_end') return
  const saved = scope.pendingChildCalls.get(mapKey)
  scope.pendingChildCalls.delete(mapKey)
  if (event.isError === true) return
  const toolName = saved?.toolName || (typeof event.toolName === 'string' ? event.toolName : '')
  if (isOpaqueExecutionTool(toolName)) {
    scope.opaqueExecution.startedAtMs ??= Date.now()
    scope.opaqueExecution.completed = true
  }
  recordRunArtifactPaths(scope.ledger, toolName, saved?.args, undefined, scope.workspaceRoots)
}

function allocatePromptRun(
  deps: PromptRunStartDeps,
  scopes: Map<string, SessionTurnArtifactScope>,
  admission: AdmittedPromptRun<CreateAgentSessionResult>
): PromptRunContext {
  const runGeneration = deps.runs.advanceGeneration(admission.runSessionKey)
  // A real user message starts the automatic wake-up count over only after preflight succeeds.
  if (!admission.input.automatic) deps.continuations.delete(admission.phiSessionId)
  const artifactScope = resolveTurnArtifactScope(scopes, admission)
  const storedImages = admission.input.images?.length
    ? deps.images.persist(admission.phiSessionId, admission.input.images)
    : []
  const projectId = admission.project?.id
  const otherActiveProjectRuns = projectId
    ? deps.runs
        .activeRuns()
        .filter((run) => run.projectId === projectId && run.sessionKey !== admission.runSessionKey)
        .length
    : 0
  const promptRun: PromptRunState = {
    sessionKey: admission.runSessionKey,
    phiSessionId: admission.phiSessionId,
    runId: admission.runId,
    cwd: admission.runSnapshot.cwd,
    ...(projectId ? { projectId } : {}),
    generation: runGeneration,
    sessionGeneration: admission.runSessionGeneration,
    cancelled: false,
    producedArtifactPaths: artifactScope.ledger,
    opaqueExecution: artifactScope.opaqueExecution,
    workspaceRoots: artifactScope.workspaceRoots,
    ...(admission.input.priorPresentedDeliverables
      ? { priorPresentedDeliverables: new Set(admission.input.priorPresentedDeliverables) }
      : {}),
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map(),
    sessionPath: admission.stableSessionPath
  }
  deps.runs.setActiveRun(admission.runSessionKey, promptRun)
  return { ...admission, runGeneration, storedImages, otherActiveProjectRuns, promptRun }
}

function allocateFollowUpPromptRun(
  deps: PromptRunStartDeps,
  admission: AdmittedPromptRun<CreateAgentSessionResult>,
  promptRun: PromptRunState
): PromptRunContext {
  delete promptRun.closingDeliverableSnapshot
  delete promptRun.finalDeliverablePaths
  delete promptRun.finalDeliverableCandidates
  if (!admission.input.automatic) deps.continuations.delete(admission.phiSessionId)
  const storedImages = admission.input.images?.length
    ? deps.images.persist(admission.phiSessionId, admission.input.images)
    : []
  return {
    ...admission,
    runGeneration: promptRun.generation,
    storedImages,
    otherActiveProjectRuns: 0,
    promptRun
  }
}

function recordPromptUserMessage(context: PromptRunContext, deps: PromptRunStartDeps): void {
  const { input, phiSessionId, runId, normalizedText, promptTarget, storedImages } = context
  if (input.automatic) {
    // Phi's own message to the agent, not the user's words: nothing to show as a user bubble.
  } else if (promptTarget?.suppressUserMessageEvent === true) {
    deps.events.append(phiSessionId, {
      type: 'user_message_retry',
      runId,
      content: normalizedText,
      ...(storedImages.length ? { images: storedImages } : {}),
      ...(promptTarget.retryUserMessageId ? { userMessageId: promptTarget.retryUserMessageId } : {})
    })
  } else {
    const stored = deps.events.append(phiSessionId, {
      type: 'user_message',
      runId,
      content: normalizedText,
      ...(storedImages.length ? { images: storedImages } : {})
    })
    context.userMessageEventId = stored.eventId
  }
}

function preparePromptRunForQueue(deps: PromptRunStartDeps, context: PromptRunContext): void {
  try {
    recordPromptUserMessage(context, deps)
  } catch (error) {
    deps.cleanup.deleteActiveRun(context.runSessionKey, context.promptRun)
    throw error
  }
  if (context.otherActiveProjectRuns > 0 && !context.input.automatic) {
    deps.notify.parallelRun(
      context.runSessionGeneration,
      context.stableSessionPath,
      context.runSnapshot.cwd,
      context.otherActiveProjectRuns
    )
  }
}

export interface PromptRunStart {
  allocate(admission: AdmittedPromptRun<CreateAgentSessionResult>): PromptRunContext
  allocateFollowUp(
    admission: AdmittedPromptRun<CreateAgentSessionResult>,
    promptRun: PromptRunState
  ): PromptRunContext
  prepare(context: PromptRunContext): void
  prepareFollowUp(context: PromptRunContext): void
  recordAgentReportArtifacts(phiSessionId: string, reportText: string): void
  observeHostEvent<T extends Record<string, unknown>>(phiSessionId: string, event: T): T
  recordSubagentEvent(
    phiSessionId: string,
    childRunKey: string,
    event: Record<string, unknown>
  ): void
  clearSubagentRun(phiSessionId: string, childRunKey: string): void
}

function observeHostAgentEvent(
  recordReport: (phiSessionId: string, reportText: string) => void,
  phiSessionId: string,
  event: Record<string, unknown>
): void {
  if (
    event.type === 'agent_execution_completed' &&
    event.isError !== true &&
    event.cancelled !== true
  ) {
    recordReport(phiSessionId, typeof event.finalReport === 'string' ? event.finalReport : '')
  } else if (
    (event.type === 'agent_run_finished' || event.type === 'agent_run_finished_host') &&
    event.state === 'done'
  ) {
    recordReport(phiSessionId, typeof event.report === 'string' ? event.report : '')
  }
}

export function wrapTranscriptWithArtifactRecorder<
  T extends {
    hasActiveRun?: (parentSessionId: string, childRunKey: string) => boolean
    recordStart: (
      parentSessionId: string,
      childRunKey: string,
      input: { task: string; runId?: string; createdAt?: string }
    ) => void
    recordEvent: (parentSessionId: string, childRunKey: string, event: never) => void
    recordSteer?: (
      parentSessionId: string,
      childRunKey: string,
      text: string,
      createdAt?: string
    ) => void
    recordFinish: (
      parentSessionId: string,
      childRunKey: string,
      input: {
        state: 'done' | 'error' | 'cancelled'
        error?: string
        durationMs?: number
        createdAt?: string
      }
    ) => void
  }
>(store: T, getRecorder: () => PromptRunStart): T {
  return {
    ...store,
    ...(store.hasActiveRun ? { hasActiveRun: store.hasActiveRun.bind(store) } : {}),
    recordStart: store.recordStart.bind(store),
    recordEvent: (parentSessionId: string, childRunKey: string, event: never) => {
      getRecorder().recordSubagentEvent(
        parentSessionId,
        childRunKey,
        event as unknown as Record<string, unknown>
      )
      store.recordEvent(parentSessionId, childRunKey, event)
    },
    ...(store.recordSteer ? { recordSteer: store.recordSteer.bind(store) } : {}),
    recordFinish: (parentSessionId, childRunKey, input) => {
      getRecorder().clearSubagentRun(parentSessionId, childRunKey)
      store.recordFinish(parentSessionId, childRunKey, input)
    }
  }
}

export function createPromptRunStart(deps: PromptRunStartDeps): PromptRunStart {
  const scopes = new Map<string, SessionTurnArtifactScope>()
  const recordAgentReportArtifacts = (phiSessionId: string, reportText: string): void => {
    const scope = scopes.get(phiSessionId)
    if (!scope) return
    scope.opaqueExecution.startedAtMs ??= Date.now()
    scope.opaqueExecution.completed = true
    if (!reportText) return
    recordRunArtifactPaths(scope.ledger, 'agent', undefined, reportText, scope.workspaceRoots)
  }
  return {
    allocate: (admission) => allocatePromptRun(deps, scopes, admission),
    allocateFollowUp: (admission, promptRun) =>
      allocateFollowUpPromptRun(deps, admission, promptRun),
    prepare: (context) => preparePromptRunForQueue(deps, context),
    prepareFollowUp: (context) => recordPromptUserMessage(context, deps),
    recordAgentReportArtifacts,
    observeHostEvent: (phiSessionId, event) => {
      observeHostAgentEvent(recordAgentReportArtifacts, phiSessionId, event)
      return event
    },
    recordSubagentEvent: (phiSessionId, childRunKey, event) => {
      const scope = scopes.get(phiSessionId)
      if (!scope) return
      recordChildTranscriptArtifactEvent(scope, childRunKey, event)
    },
    clearSubagentRun: (phiSessionId, childRunKey) => {
      const scope = scopes.get(phiSessionId)
      if (!scope) return
      const prefix = `${childRunKey}\0`
      for (const key of scope.pendingChildCalls.keys()) {
        if (key.startsWith(prefix)) scope.pendingChildCalls.delete(key)
      }
    }
  }
}
